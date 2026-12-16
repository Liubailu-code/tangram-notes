"""Single-process SQLite + worker entrypoint for Lite BYO-Notes."""

from __future__ import annotations

import asyncio
import hmac
import logging
import os
import sqlite3
import time
from contextlib import asynccontextmanager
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
from ..extractors import cloud_asr
from ..processing import ProcessingError
from ..ai.client import OpenAICompatibleClient, model_config
from ..sinks import PipelineSink, create_sink
from ..sinks.siyuan import ID_PATTERN as SIYUAN_ID
from ..stores import AssetSpool, SQLiteJobStore
from ..stores.base import ASSET_SWEEP_INTERVAL
from ..web import PRIVATE_HEADERS, console_routes, require_personal
from ..local_config import load_env, update_env_file, validate_env_values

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
        self._pipeline: tuple[PipelineSink, OpenAICompatibleClient, OpenAICompatibleClient] | None = None
        self._settings_lock = asyncio.Lock()
        self.notes_config_error = False

    @property
    def notes(self):
        return self._pipeline[0] if self._pipeline else None

    async def start(self):
        await self.store.initialize()
        self.client = httpx.AsyncClient(timeout=15, trust_env=False, follow_redirects=False)
        await self.ensure_pipeline()
        self.task = asyncio.create_task(self.worker(), name="lite-note-worker")

    async def stop(self):
        if self.task:
            self.task.cancel()
            await asyncio.gather(self.task, return_exceptions=True)
        if self.client:
            await self.client.aclose()
        self.client = None
        self._pipeline = None
        self.notes_config_error = False
        await self.store.close()

    async def _prepare_pipeline(self, env):
        try:
            llm = model_config("LLM", env=env)
            vlm = model_config("VLM", env=env)
        except ValueError:
            raise ValueError("invalid AI configuration") from None
        try:
            notes = await asyncio.to_thread(create_sink, self.client, env=env)
        except ValueError:
            raise ValueError("invalid sink configuration") from None
        except (OSError, RuntimeError, sqlite3.Error):
            raise ValueError("vault unavailable") from None
        return notes, OpenAICompatibleClient(self.client, llm), OpenAICompatibleClient(self.client, vlm)

    async def save_settings(self, values):
        async with self._settings_lock:
            env = {**os.environ, **values}
            _validate_settings(env, values)
            pipeline = await self._prepare_pipeline(env) if self.client else None
            # Publish the complete configuration only after the file was replaced.
            update_env_file(Path(env.get("CONFIG_FILE", ".env")), values)
            os.environ.update(values)
            self._pipeline = pipeline
            self.notes_config_error = False
            await self.store.wakeup.wake()

    async def ensure_pipeline(self):
        async with self._settings_lock:
            if self._pipeline is None and self.client is not None and not self.notes_config_error:
                try:
                    self._pipeline = await self._prepare_pipeline(dict(os.environ))
                except ValueError as error:
                    self.notes_config_error = True
                    LOG.warning("Worker waiting for valid settings: %s", error)

    async def worker(self):
        assert self.client is not None
        await self.ensure_pipeline()
        media_enabled = os.getenv("MEDIA_ENABLED", "0") == "1"
        callback = os.getenv("ASTRBOT_CALLBACK_TOKEN", "")
        sweep_at = time.monotonic() + ASSET_SWEEP_INTERVAL
        while True:
            if self._pipeline is None:
                await self.store.wakeup.wait()
                continue
            if len(callback) >= 32 and (notice := await self.store.claim_notice()):
                if await deliver_notice(self.client, callback, notice):
                    await self.store.mark_notified(notice["id"])
            if time.monotonic() >= sweep_at:
                sweep_at = time.monotonic() + ASSET_SWEEP_INTERVAL
                try:
                    await self.store.sweep_assets()
                except (OSError, ValueError, sqlite3.Error) as error:
                    LOG.warning("Asset sweep failed: %s", type(error).__name__)
            async with self.store.claimed_job() as job:
                if not job:
                    await self.store.wakeup.wait(1)
                    continue
                # Keep one destination and model pair throughout a batch, even during a settings update.
                notes, llm, vlm = self._pipeline
                if job.get("control_command") == "move":
                    await apply_move(job, notes, self.store.list_notes, self.store.finish_move)
                    continue
                resolved = {**job, "pool": None}
                await self.store.spool.load_assets(resolved, job["images"])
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
    value = os.getenv(name, "").strip()
    return "" if value.casefold() == "change_me" else value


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


def _validate_settings(env, values):
    validate_env_values(values)
    for service in ("AI", "SIYUAN", "JOPLIN", "MEMOS"):
        field = f"{service}_BASE_URL"
        secret = "AI_API_KEY" if service == "AI" else f"{service}_API_TOKEN"
        previous = os.getenv(field, "").rstrip("/")
        incoming = values.get(field, "").rstrip("/")
        if (incoming and previous and incoming != previous and os.getenv(secret) and not values.get(secret)):
            raise ValueError("new service key required")
    try:
        ai = model_config("AI", env=env)
        if ai.base_url and (not ai.enabled or any(not 33 <= ord(c) <= 126 for c in ai.api_key)):
            raise ValueError
    except ValueError:
        raise ValueError("invalid AI configuration") from None
    if env.get("NOTE_SINK") == "siyuan":
        token = env.get("SIYUAN_API_TOKEN", "")
        notebook = env.get("SIYUAN_DEFAULT_NOTEBOOK_ID", "")
        if (not env.get("SIYUAN_BASE_URL") or not token or any(not 33 <= ord(c) <= 126 for c in token)
                or notebook and not SIYUAN_ID.fullmatch(notebook)):
            raise ValueError("invalid sink configuration")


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
    sink = os.getenv("NOTE_SINK", "markdown_vault").strip().lower()
    asr_mode = os.getenv("ASR_MODE", "cloud").strip().lower()
    try:
        llm = model_config("LLM")
    except ValueError:
        llm = None
    return {"configured": bool(_token("INTERNAL_API_TOKEN")),
            "route": "lite", "sink": sink, "check_target": "sink",
            "settings_editable": os.getenv("CONSOLE_SETTINGS_READ_ONLY") != "1",
            "configuration_error": runtime.notes_config_error,
            "sink_supports_move": sink not in {"joplin", "memos"},
            "vault_path": os.getenv("MARKDOWN_VAULT_PATH", "data/vault"),
            "ai_enabled": bool(llm and llm.enabled),
            "ai_model": llm.model if llm else "",
            "asr_mode": "cloud" if asr_mode == "cloud" and cloud_asr.configured() else "disabled",
            "media_enabled": os.getenv("MEDIA_ENABLED", "0") == "1",
            "astrbot_enabled": os.getenv("ASTRBOT_ENABLED", "0") == "1",
            "callback_ready": len(_token("ASTRBOT_CALLBACK_TOKEN")) >= 32,
            "auth_mode": "token" if request.headers.get("x-internal-token") else "local",
            "settings": _settings()}


@app.post("/setup/config")
async def setup_config(request: Request, response: Response, payload: LocalSettings):
    require_personal(request, _scope)
    if os.getenv("CONSOLE_SETTINGS_READ_ONLY") == "1":
        raise HTTPException(403, "settings are read-only", headers=PRIVATE_HEADERS)
    # Hidden backend fields are omitted by the console. Retain them so that
    # switching back to a previously configured notebook does not lose its ID.
    values = {}
    for field, raw in payload.model_dump(exclude_unset=True).items():
        value = (raw or "").strip()
        if field == "note_sink":
            value = value.lower()
            if value not in {"markdown_vault", "joplin", "memos", "siyuan"}:
                raise HTTPException(422, "unsupported note sink", headers=PRIVATE_HEADERS)
        if field == "vault_path":
            try:
                values["MARKDOWN_VAULT_PATH"] = str(Path(value or "data/vault").expanduser())
            except (RuntimeError, ValueError):
                raise HTTPException(422, "vault unavailable", headers=PRIVATE_HEADERS) from None
        elif value or not field.endswith(("_key", "_token")):
            values[field.upper()] = value
    try:
        await runtime.save_settings(values)
    except ValueError as error:
        detail = str(error)
        if detail not in {"invalid AI configuration", "invalid sink configuration", "vault unavailable",
                          "new service key required"}:
            detail = "invalid configuration value"
        raise HTTPException(422, detail, headers=PRIVATE_HEADERS) from None
    except OSError:
        raise HTTPException(500, "could not save local configuration", headers=PRIVATE_HEADERS) from None
    response.headers.update(PRIVATE_HEADERS)
    return {"ok": True, "settings": _settings()}


@app.post("/setup/check")
async def setup_check(request: Request, response: Response):
    require_personal(request, _scope)
    response.headers.update(PRIVATE_HEADERS)
    await runtime.ensure_pipeline()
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


@app.post("/setup/check-ai")
async def setup_check_ai(request: Request, response: Response):
    require_personal(request, _scope)
    response.headers.update(PRIVATE_HEADERS)
    try:
        cfg = model_config("LLM")
    except ValueError:
        raise HTTPException(422, "invalid AI configuration", headers=PRIVATE_HEADERS) from None
    if not cfg.enabled:
        raise HTTPException(400, "AI is not fully configured", headers=PRIVATE_HEADERS)
    started = time.monotonic()
    client = runtime.client
    owned = client is None
    if owned:
        client = httpx.AsyncClient(timeout=15, trust_env=False, follow_redirects=False)
    try:
        async with asyncio.timeout(15):
            await OpenAICompatibleClient(client, cfg).complete(
                [{"role": "user", "content": "ping"}], max_tokens=1,
            )
    except (httpx.HTTPError, TimeoutError, KeyError, IndexError, TypeError, ValueError):
        raise HTTPException(503, "AI endpoint unavailable", headers=PRIVATE_HEADERS) from None
    finally:
        if owned:
            await client.aclose()
    return {"ok": True, "model": cfg.model, "latency_ms": int((time.monotonic() - started) * 1000)}


@app.get("/api/v1/admin/taxonomy")
async def admin_taxonomy(request: Request, response: Response):
    require_personal(request, _scope)
    response.headers.update(PRIVATE_HEADERS)
    if runtime.notes is None or runtime.notes_config_error:
        return {"paths": [], "tags": []}
    try:
        async with asyncio.timeout(5):
            taxonomy = await runtime.notes.list_taxonomy()
    except Exception:
        return {"paths": [], "tags": []}
    return {"paths": list(taxonomy.paths)[:200], "tags": list(taxonomy.tags)[:200]}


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
