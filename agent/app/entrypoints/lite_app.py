"""Single-process SQLite + worker entrypoint for Lite BYO-Notes."""

from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import os
import sqlite3
from contextlib import asynccontextmanager
from datetime import UTC, datetime
from pathlib import Path
from uuid import UUID

import httpx
from fastapi import FastAPI, HTTPException, Request, Response

from ..contracts import Correction, capture_body, prepare, prepare_correction
from ..core.orchestrator import apply_move, apply_regroup, completed_documents, process_capture
from ..notifications import deliver_notice
from ..processing import Model, ProcessingError, SiYuan
from ..sinks import MarkdownVaultSink, Note, NoteSinkError
from ..sinks.joplin import JoplinSink
from ..sinks.memos import MemosSink
from ..stores import AssetSpool, SQLiteJobStore
from ..web import PRIVATE_HEADERS, console_routes, require_personal


def _path(name: str, default: str) -> Path:
    return Path(os.getenv(name, default)).expanduser()


async def _sink_operation(operation):
    try:
        return await operation
    except NoteSinkError as error:
        raise ProcessingError(str(error), retry=error.retry) from None


class _SinkNotes:
    def __init__(self, sink: MarkdownVaultSink | JoplinSink | MemosSink):
        self.sink = sink

    async def existing(self, job):
        return await _sink_operation(self.sink.find_capture(str(job["id"])))

    async def list_taxonomy(self):
        return await self.sink.list_taxonomy()

    async def search_related(self, query, k=2):
        return await self.sink.search_related(query, k)

    async def move_note(self, capture_id, _document, path):
        try:
            return await self.sink.reorganize(capture_id, path=path)
        except NoteSinkError as error:
            raise ProcessingError(str(error), retry=False) from error
        except sqlite3.Error as error:
            raise ProcessingError("move_index_unavailable") from error

    async def health_check(self):
        return await self.sink.health_check()

    async def asset(self, image, _job):
        digest = hashlib.sha256(image).hexdigest()
        return await _sink_operation(self.sink.upload_asset(image, f"capture-{digest}.jpg"))

    async def create(self, job, markdown):
        note = Note(title=job.get("note_title") or f"Capture {job['created_at']:%Y-%m-%d %H%M}",
                    markdown=markdown, capture_id=str(job["id"]),
                    path=job.get("note_path") or "Inbox", tags=tuple(job.get("note_tags") or ()),
                    metadata={"attachments": tuple(job.get("native_attachments", ()))})
        return await _sink_operation(self.sink.upsert_note(note, str(job["id"])))


class _MemosNotes(_SinkNotes):
    async def asset(self, image, job):
        digest = hashlib.sha256(image).hexdigest()
        filename = f"capture-{UUID(str(job['id'])).hex}-{digest}.jpg"
        name = await _sink_operation(self.sink.upload_asset(image, filename))
        job.setdefault("native_attachments", []).append(name)
        return None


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
        sink_name = os.getenv("NOTE_SINK", "markdown_vault").lower()
        if sink_name == "siyuan":
            notes = SiYuan(self.client, os.getenv("SIYUAN_API_TOKEN", ""),
                           os.getenv("SIYUAN_DEFAULT_NOTEBOOK_ID", ""))
        elif sink_name in {"joplin", "memos"}:
            try:
                notes = (_SinkNotes(JoplinSink(self.client)) if sink_name == "joplin"
                         else _MemosNotes(MemosSink(self.client)))
            except ValueError:
                self.notes_config_error = True
                return
        else:
            notes = _SinkNotes(MarkdownVaultSink(_path("MARKDOWN_VAULT_PATH", "data/vault")))
        self.notes = notes
        llm, vlm = Model(self.client, "LLM"), Model(self.client, "VLM")
        media_enabled = os.getenv("MEDIA_ENABLED", "0") == "1"
        callback = os.getenv("ASTRBOT_CALLBACK_TOKEN", "")
        while True:
            if len(callback) >= 32 and (notice := await self.store.claim_notice()):
                if await deliver_notice(self.client, callback, notice):
                    await self.store.mark_notified(notice["id"])
            job = await self.store.claim()
            if not job:
                await self.store.wakeup.wait(1)
                self.store.spool.cleanup()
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


def _scope(request: Request) -> str:
    personal = _token("INTERNAL_API_TOKEN")
    gateway = _token("GATEWAY_API_TOKEN")
    provided = request.headers.get("x-internal-token", "").encode()
    if personal and hmac.compare_digest(provided, personal.encode()):
        return "personal"
    if gateway and hmac.compare_digest(provided, gateway.encode()):
        return "gateway"
    if not personal and not gateway:
        raise HTTPException(503, "configure INTERNAL_API_TOKEN before ingesting")
    raise HTTPException(401, "invalid token")


@app.get("/healthz")
async def health():
    return {"status": "ok", "configured": bool(_token("INTERNAL_API_TOKEN")), "store": "sqlite"}


app.include_router(console_routes(_scope, lambda _: runtime.store))


@app.get("/setup")
async def setup(request: Request, response: Response):
    require_personal(request, _scope)
    response.headers.update(PRIVATE_HEADERS)
    return {"configured": bool(_token("INTERNAL_API_TOKEN")),
            "route": "lite", "sink": os.getenv("NOTE_SINK", "markdown_vault"), "check_target": "sink"}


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
