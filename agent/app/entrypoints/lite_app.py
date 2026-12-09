"""Single-process SQLite + worker entrypoint for Lite BYO-Notes."""

from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import logging
import os
import sqlite3
import time
from contextlib import asynccontextmanager
from datetime import UTC, datetime
from pathlib import Path
from urllib.parse import urlsplit
from uuid import UUID

import httpx
from fastapi import FastAPI, HTTPException, Request, Response
from fastapi.responses import RedirectResponse
from pydantic import BaseModel, ConfigDict, Field

from ..contracts import Correction, capture_body, prepare, prepare_correction
from ..core.orchestrator import apply_move, apply_regroup, completed_documents, process_capture
from ..notifications import deliver_notice
from ..processing import ProcessingError
from ..ai.client import OpenAICompatibleClient, model_config
from ..sinks import create_sink
from ..stores import AssetSpool, SQLiteJobStore
from ..stores.base import ASSET_SWEEP_INTERVAL
from ..web import PRIVATE_HEADERS, console_routes, require_personal
from ..local_config import load_env, update_env_file

for _name, _value in load_env(os.getenv("CONFIG_FILE", ".env")).items():
    os.environ.setdefault(_name, _value)

LOG = logging.getLogger(__name__)


def _path(name: str, default: str) -> Path:
    return Path(os.getenv(name, default)).expanduser()


class _LiteRuntime:
    def __init__(self):
        database = _path("SQLITE_PATH", "data/agent/agent.sqlite3")
        spool = AssetSpool(_path("ASSET_SPOOL_PATH", str(database.parent / "spool")),
                           int(os.getenv("ASSET_TTL_SECONDS", str(48 * 3600))))
        self.store = SQLiteJobStore(database, spool=spool)
        self.client: httpx.AsyncClient | None = None
        self.task: asyncio.Task | None = None
        self.notes = None
        self.notes_config_error = False

    async def start(self):
        await self.store.initialize()
        self.client = httpx.AsyncClient(timeout=15, trust_env=False, follow_redirects=False)
        self.task = asyncio.create_task(self.worker(), name="lite-note-worker")

    async def stop(self):
        if self.task:
            self.task.cancel()
            await asyncio.gather(self.task, return_exceptions=True)
        if self.client:
            await self.client.aclose()
        await self.store.close()

    async def worker(self):
        assert self.client is not None
        try:
            notes = create_sink(self.client)
            llm = OpenAICompatibleClient(self.client, model_config("LLM"))
            vlm = OpenAICompatibleClient(self.client, model_config("VLM"))
        except ValueError:
            self.notes_config_error = True
            return
        self.notes = notes
        media_enabled = os.getenv("MEDIA_ENABLED", "0") == "1"
        callback = os.getenv("ASTRBOT_CALLBACK_TOKEN", "")
        sweep_at = time.monotonic() + ASSET_SWEEP_INTERVAL
        while True:
            if len(callback) >= 32 and (notice := await self.store.claim_notice()):
                if await deliver_notice(self.client, callback, notice):
                    await self.store.mark_notified(notice["id"])
            if time.monotonic() >= sweep_at:
                sweep_at = time.monotonic() + ASSET_SWEEP_INTERVAL
                try:
                    await self.store.sweep_assets()
                except (OSError, ValueError, sqlite3.Error) as error:
                    LOG.warning("Asset sweep failed: %s", type(error).__name__)
            job = await self.store.claim()
            if not job:
                await self.store.wakeup.wait(1)
                continue
            if job.get("control_command") == "move":
                await apply_move(job, notes, self.store.list_notes, self.store.finish_move)
                continue
            resolved = dict(job)
            resolved["images"] = [self.store.spool.get(digest) for digest in job.get("images", [])]
            if job["audio_ref"]:
                resolved["audio"] = await asyncio.to_thread(self.store.spool.get, job["audio_ref"])
            resolved["pool"] = None
            if resolved.get("control_command") in {"split", "merge"}:
                await apply_regroup(resolved, self.client, notes, llm, vlm, self.store, self.store.finish_regroup)
                continue
            try:
                async with asyncio.timeout(1740):
                    document, warning = await process_capture(
                        resolved, self.client, notes, llm, vlm, media_enabled, self.store)
            except ProcessingError as error:
                await self.store.finish(job, error=str(error), retry=error.retry)
            except Exception:
                await self.store.finish(job, error="processing_error")
            else:
                await self.store.finish(job, document=document, warning=warning,
                                        title=resolved.get("note_title"), path=resolved.get("note_path"),
                                        tags=resolved.get("note_tags"), group_count=resolved.get("group_count", 1),
                                        group_reason=resolved.get("group_reason"))


runtime = _LiteRuntime()


@asynccontextmanager
async def lifespan(app: FastAPI):
    await runtime.start()
    try:
        yield
    finally:
        await runtime.stop()


app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)


def _token(name: str) -> str:
    return os.getenv(name, "")


def _same_local_origin(request: Request) -> bool:
    sec_fetch_site = request.headers.get("sec-fetch-site", "").strip().lower()
    if sec_fetch_site and sec_fetch_site not in {"same-origin", "none"}:
        return False
    origin = request.headers.get("origin", "").strip()
    if not origin:
        return True
    parsed = urlsplit(origin)
    return parsed.scheme == "http" and parsed.hostname in {"127.0.0.1", "::1", "localhost"}


def _scope(request: Request) -> str:
    personal = _token("INTERNAL_API_TOKEN")
    gateway = _token("GATEWAY_API_TOKEN")
    provided = request.headers.get("x-internal-token", "").encode()
    if personal and hmac.compare_digest(provided, personal.encode()):
        return "personal"
    if gateway and hmac.compare_digest(provided, gateway.encode()):
        return "gateway"
    local_mode = os.getenv("CONSOLE_AUTH_MODE", "token").strip().lower() == "local"
    loopback = request.client is not None and request.client.host in {"127.0.0.1", "::1", "localhost"}
    console_path = request.url.path.startswith(("/console", "/console-assets", "/dashboard", "/setup", "/api/v1/admin"))
    if local_mode and loopback and console_path and _same_local_origin(request):
        return "personal"
    if not personal and not gateway:
        raise HTTPException(503, "configure INTERNAL_API_TOKEN before ingesting")
    raise HTTPException(401, "invalid token")


@app.get("/healthz")
async def health():
    return {"status": "ok", "configured": bool(_token("INTERNAL_API_TOKEN")), "store": "sqlite"}


app.include_router(console_routes(_scope, lambda _: runtime.store))


@app.get("/", include_in_schema=False)
async def home():
    return RedirectResponse("/console", status_code=307)


class LocalSettings(BaseModel):
    model_config = ConfigDict(extra="forbid")
    note_sink: str = Field(default="markdown_vault", max_length=32)
    vault_path: str = Field(default="data/vault", max_length=1024)
    ai_base_url: str = Field(default="", max_length=2048)
    ai_api_key: str | None = Field(default=None, max_length=512)
    ai_model: str = Field(default="", max_length=256)
    siyuan_base_url: str = Field(default="", max_length=2048)
    siyuan_api_token: str | None = Field(default=None, max_length=512)
    siyuan_default_notebook_id: str = Field(default="", max_length=64)
    joplin_base_url: str = Field(default="http://127.0.0.1:41184", max_length=2048)
    joplin_api_token: str | None = Field(default=None, max_length=512)
    joplin_notebook_id: str = Field(default="", max_length=128)
    memos_base_url: str = Field(default="", max_length=2048)
    memos_api_token: str | None = Field(default=None, max_length=512)


def _settings() -> dict[str, str | bool]:
    return {"note_sink": os.getenv("NOTE_SINK", "markdown_vault"),
            "vault_path": os.getenv("MARKDOWN_VAULT_PATH", "data/vault"),
            "ai_base_url": os.getenv("AI_BASE_URL", ""),
            "ai_api_key_configured": bool(os.getenv("AI_API_KEY", "")),
            "ai_model": os.getenv("AI_MODEL", ""),
            "siyuan_base_url": os.getenv("SIYUAN_BASE_URL", ""),
            "siyuan_api_token_configured": bool(os.getenv("SIYUAN_API_TOKEN", "")),
            "siyuan_default_notebook_id": os.getenv("SIYUAN_DEFAULT_NOTEBOOK_ID", ""),
            "joplin_base_url": os.getenv("JOPLIN_BASE_URL", "http://127.0.0.1:41184"),
            "joplin_api_token_configured": bool(os.getenv("JOPLIN_API_TOKEN", "")),
            "joplin_notebook_id": os.getenv("JOPLIN_NOTEBOOK_ID", ""),
            "memos_base_url": os.getenv("MEMOS_BASE_URL", ""),
            "memos_api_token_configured": bool(os.getenv("MEMOS_API_TOKEN", ""))}


@app.get("/setup")
async def setup(request: Request, response: Response):
    require_personal(request, _scope)
    response.headers.update(PRIVATE_HEADERS)
    return {"configured": bool(_token("INTERNAL_API_TOKEN")),
            "route": "lite", "sink": os.getenv("NOTE_SINK", "markdown_vault"), "check_target": "sink",
            "vault_path": os.getenv("MARKDOWN_VAULT_PATH", "data/vault"),
            "ai_enabled": bool(os.getenv("AI_BASE_URL") or os.getenv("LLM_BASE_URL")),
            "callback_ready": bool(os.getenv("ASTRBOT_CALLBACK_TOKEN")),
            "auth_mode": os.getenv("CONSOLE_AUTH_MODE", "token"), "settings": _settings()}


@app.post("/setup/config")
async def setup_config(request: Request, response: Response, payload: LocalSettings):
    require_personal(request, _scope)
    if payload.note_sink.strip().lower() not in {"markdown_vault", "joplin", "memos", "siyuan"}:
        raise HTTPException(422, "unsupported note sink", headers=PRIVATE_HEADERS)
    vault_raw = payload.vault_path.strip() or "data/vault"
    values = {"NOTE_SINK": payload.note_sink.strip().lower(),
              "MARKDOWN_VAULT_PATH": str(Path(vault_raw).expanduser()),
              "AI_MODEL": payload.ai_model.strip()}
    values["AI_BASE_URL"] = payload.ai_base_url.strip()
    if payload.ai_api_key is not None and payload.ai_api_key.strip():
        values["AI_API_KEY"] = payload.ai_api_key.strip()
    values.update({"SIYUAN_BASE_URL": payload.siyuan_base_url.strip(),
                   "SIYUAN_DEFAULT_NOTEBOOK_ID": payload.siyuan_default_notebook_id.strip(),
                   "JOPLIN_BASE_URL": payload.joplin_base_url.strip(),
                   "JOPLIN_NOTEBOOK_ID": payload.joplin_notebook_id.strip(),
                   "MEMOS_BASE_URL": payload.memos_base_url.strip()})
    for name, value in (("SIYUAN_API_TOKEN", payload.siyuan_api_token),
                        ("JOPLIN_API_TOKEN", payload.joplin_api_token),
                        ("MEMOS_API_TOKEN", payload.memos_api_token)):
        if value is not None and value.strip():
            values[name] = value.strip()
    try:
        update_env_file(Path(os.getenv("CONFIG_FILE", ".env")), values)
    except ValueError:
        raise HTTPException(422, "invalid configuration value", headers=PRIVATE_HEADERS) from None
    except OSError:
        raise HTTPException(500, "could not save local configuration", headers=PRIVATE_HEADERS) from None
    os.environ.update(values)
    runtime.notes = None
    runtime.notes_config_error = False
    if runtime.task:
        runtime.task.cancel()
        await asyncio.gather(runtime.task, return_exceptions=True)
        runtime.task = asyncio.create_task(runtime.worker(), name="lite-note-worker")
    response.headers.update(PRIVATE_HEADERS)
    return {"ok": True, "settings": _settings()}


@app.post("/setup/check")
async def setup_check(request: Request, response: Response):
    require_personal(request, _scope)
    response.headers.update(PRIVATE_HEADERS)
    if runtime.notes_config_error:
        raise HTTPException(503, "sink configuration invalid")
    if runtime.notes is None:
        raise HTTPException(503, "worker is starting")
    try:
        result = await runtime.notes.health_check()
    except Exception:
        raise HTTPException(503, "sink unavailable") from None
    if not result.get("ok"):
        raise HTTPException(503, "sink unavailable")
    return {"ok": True}


@app.post("/api/v1/ingest", status_code=202)
async def ingest(request: Request):
    gateway = _scope(request) == "gateway"
    capture = prepare(await capture_body(request), gateway=gateway)
    row, duplicate = await runtime.store.submit(capture)
    result = {"id": str(row["id"]), "state": row["state"], "duplicate": duplicate}
    if "batched" in row:
        result["batched"] = row["batched"]
    return result


@app.get("/api/v1/jobs/{job_id}")
async def status(job_id: UUID, request: Request):
    gateway = _scope(request) == "gateway"
    row = await runtime.store.get(str(job_id))
    if not row or bool(row.get("reply_to")) != gateway:
        raise HTTPException(404, "job not found")
    result = {key: row.get(key) for key in ("id", "state", "attempts", "document_id", "document_title",
                                           "document_path", "document_tags", "group_count", "group_reason",
                                           "warning", "error", "control_error")}
    groups = await runtime.store.list_notes(job_id, row["active_revision"])
    if len(groups) > 1:
        result["documents"] = completed_documents(groups)
    return result


@app.post("/api/v1/jobs/{job_id}/command", status_code=202)
async def command(job_id: UUID, request: Request, payload: Correction):
    gateway = _scope(request) == "gateway"
    path = prepare_correction(payload, gateway)
    row = await runtime.store.get(str(job_id))
    if not row or row["reply_to"] != payload.reply_to:
        raise HTTPException(404, "job not found")
    if payload.command == "move":
        sink_name = os.getenv("NOTE_SINK", "markdown_vault").lower()
        if sink_name in {"joplin", "memos"}:
            raise HTTPException(501, f"note move is not supported by the {sink_name} sink")
        updated = await runtime.store.move(str(job_id), path, payload.note_index, payload.reply_to)
    else:
        updated = await runtime.store.regroup(str(job_id), payload.command, payload.reply_to)
    if not updated:
        raise HTTPException(409, "batch does not allow this correction")
    return {"id": str(updated["id"]), "state": updated["state"], "command": payload.command}
