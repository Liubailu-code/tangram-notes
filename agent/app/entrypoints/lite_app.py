"""Single-process SQLite + worker entrypoint for Lite BYO-Notes."""

from __future__ import annotations

import asyncio
import base64
import hmac
import os
from contextlib import asynccontextmanager
from datetime import UTC, datetime
from pathlib import Path
from uuid import UUID

import httpx
from fastapi import FastAPI, HTTPException, Request

from ..contracts import capture_body, prepare
from ..processing import Model, ProcessingError, SiYuan, process
from ..sinks import MarkdownVaultSink, Note
from ..stores import AssetSpool, SQLiteJobStore


def _path(name: str, default: str) -> Path:
    return Path(os.getenv(name, default)).expanduser()


class _MarkdownNotes:
    def __init__(self, sink: MarkdownVaultSink):
        self.sink = sink

    async def existing(self, job):
        return await self.sink.find_capture(str(job["id"]))

    async def asset(self, image):
        digest = __import__("hashlib").sha256(image).hexdigest()
        return await self.sink.upload_asset(image, f"capture-{digest}.jpg")

    async def create(self, job, markdown):
        note = Note(title=f"Capture {job['created_at']:%Y-%m-%d %H%M}", markdown=markdown,
                    capture_id=str(job["id"]), path="Inbox")
        return await self.sink.upsert_note(note, str(job["id"]))


class _LiteRuntime:
    def __init__(self):
        database = _path("SQLITE_PATH", "data/agent/agent.sqlite3")
        spool = AssetSpool(_path("ASSET_SPOOL_PATH", str(database.parent / "spool")),
                           int(os.getenv("ASSET_TTL_SECONDS", str(48 * 3600))))
        self.store = SQLiteJobStore(database, spool=spool)
        self.client: httpx.AsyncClient | None = None
        self.task: asyncio.Task | None = None
        self.configured = False

    async def start(self):
        await self.store.initialize()
        self.client = httpx.AsyncClient(timeout=15, trust_env=False, follow_redirects=False)
        self.configured = bool(os.getenv("NOTE_SINK", "markdown_vault"))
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
        else:
            notes = _MarkdownNotes(MarkdownVaultSink(_path("MARKDOWN_VAULT_PATH", "data/vault")))
        llm, vlm = Model(self.client, "LLM"), Model(self.client, "VLM")
        media_enabled = os.getenv("MEDIA_ENABLED", "0") == "1"
        while True:
            job = await self.store.claim()
            if not job:
                await self.store.wakeup.wait(1)
                self.store.spool.cleanup()
                continue
            resolved = dict(job)
            resolved["images"] = [self.store.spool.get(digest) for digest in job.get("images", [])]
            resolved["images"] = [image for image in resolved["images"] if image is not None]
            resolved["pool"] = None
            try:
                async with asyncio.timeout(1740):
                    document, warning = await process(resolved, self.client, notes, llm, vlm, media_enabled)
            except ProcessingError as error:
                await self.store.finish(job, error=str(error), retry=error.retry)
            except Exception:
                await self.store.finish(job, error="processing_error")
            else:
                await self.store.finish(job, document=document, warning=warning)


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


@app.get("/setup")
async def setup():
    return {"configured": bool(_token("INTERNAL_API_TOKEN")),
            "sink": os.getenv("NOTE_SINK", "markdown_vault"),
            "vault": os.getenv("MARKDOWN_VAULT_PATH", "data/vault")}


@app.post("/api/v1/ingest", status_code=202)
async def ingest(request: Request):
    gateway = _scope(request) == "gateway"
    capture = prepare(await capture_body(request), gateway=gateway)
    row, duplicate = await runtime.store.submit(capture)
    return {"id": str(row["id"]), "state": row["state"], "duplicate": duplicate}


@app.get("/api/v1/jobs/{job_id}")
async def status(job_id: UUID, request: Request):
    gateway = _scope(request) == "gateway"
    row = await runtime.store.get(str(job_id))
    if not row or bool(row.get("reply_to")) != gateway:
        raise HTTPException(404, "job not found")
    return {key: row.get(key) for key in ("id", "state", "attempts", "document_id", "warning", "error")}
