import asyncio
import hmac
import os
from contextlib import asynccontextmanager
from uuid import UUID

import asyncpg
from fastapi import FastAPI, HTTPException, Request

from . import store
from .contracts import capture_body, prepare
from .core.orchestrator import completed_documents


def secret(name, optional=False):
    token = os.getenv(name, "")
    if not token and optional:
        return ""
    if len(token) < 32 or any(not 33 <= ord(char) <= 126 for char in token):
        raise RuntimeError(f"{name} must be an independent printable secret of at least 32 characters")
    return token


@asynccontextmanager
async def lifespan(app):
    app.state.token = secret("INTERNAL_API_TOKEN")
    app.state.gateway_token = secret("GATEWAY_API_TOKEN", optional=True)
    if app.state.token == app.state.gateway_token:
        raise RuntimeError("Gateway and personal tokens must differ")
    async with (await store.connect()) as pool, store.redis_client() as redis:
        await store.initialize(pool)
        app.state.pool = pool
        app.state.redis = redis
        yield


app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)


def scope(request: Request):
    token = request.headers.get("x-internal-token", "").encode("utf-8")
    if hmac.compare_digest(token, app.state.token.encode()):
        return "personal"
    if app.state.gateway_token and hmac.compare_digest(token, app.state.gateway_token.encode()):
        return "gateway"
    raise HTTPException(401, "invalid token")


@app.get("/healthz")
async def health():
    try:
        await app.state.pool.fetchval("SELECT 1")
    except (asyncpg.PostgresError, OSError, TimeoutError):
        raise HTTPException(503, "storage unavailable") from None
    return {"status": "ok"}


@app.get("/dashboard")
async def dashboard(request: Request, limit: int = 20):
    scope(request)
    limit = max(1, min(limit, 100))
    rows = await app.state.pool.fetch("""SELECT id,state,document_id,document_title,document_path,
        document_tags,group_count,warning,error,created_at FROM capture_jobs
        ORDER BY created_at DESC LIMIT $1""", limit)
    return {"items": [dict(row) for row in rows]}


@app.get("/setup")
async def setup():
    return {"configured": bool(os.getenv("INTERNAL_API_TOKEN")),
            "route": "full", "sink": os.getenv("NOTE_SINK", "siyuan"),
            "siyuan_base_url": os.getenv("SIYUAN_BASE_URL") or "http://siyuan:6806"}


@app.post("/setup/check")
async def setup_check():
    try:
        await app.state.pool.fetchval("SELECT 1")
    except (asyncpg.PostgresError, OSError, TimeoutError):
        raise HTTPException(503, "storage unavailable") from None
    return {"ok": True, "storage": "postgres"}


@app.post("/api/v1/ingest", status_code=202)
async def ingest(request: Request):
    gateway = scope(request) == "gateway"
    capture = prepare(await capture_body(request), gateway=gateway)
    try:
        row, duplicate = await store.submit(app.state.pool, capture)
    except (asyncpg.PostgresError, OSError, TimeoutError):
        raise HTTPException(503, "storage unavailable; retry later") from None
    if not duplicate:
        try:
            async with asyncio.timeout(0.25):
                await store.wake(app.state.redis)
        except TimeoutError:
            pass  # The committed job is also picked up by the database poller.
    result = {"id": str(row["id"]), "state": row["state"], "duplicate": duplicate}
    if "batched" in row:
        result["batched"] = row["batched"]
    return result


@app.get("/api/v1/jobs/{job_id}")
async def status(job_id: UUID, request: Request):
    gateway = scope(request) == "gateway"
    row = await app.state.pool.fetchrow(
        """SELECT id, state, attempts, document_id, document_title, document_path,
                  document_tags, group_count, group_reason, warning, error FROM capture_jobs
           WHERE id=$1 AND (reply_to <> '')=$2""", job_id, gateway,
    )
    if not row:
        raise HTTPException(404, "job not found")
    result = dict(row)
    groups = await store.list_notes(app.state.pool, job_id)
    if len(groups) > 1:
        result["documents"] = completed_documents(groups)
    return result


@app.post("/api/v1/jobs/{job_id}/command", status_code=202)
async def command(job_id: UUID, request: Request):
    gateway = scope(request) == "gateway"
    try:
        payload = await request.json()
        command_name = str(payload.get("command", "")).lower()
        path = str(payload.get("path", "")).strip() or None
    except (ValueError, AttributeError, TypeError):
        raise HTTPException(422, "invalid command payload") from None
    if command_name not in {"split", "merge", "move"}:
        raise HTTPException(422, "unsupported command")
    if command_name != "move":
        raise HTTPException(501, "manual split and merge are not available")
    if command_name == "move" and (not path or len(path) > 256 or ".." in path):
        raise HTTPException(422, "invalid destination path")
    owner = await app.state.pool.fetchval("SELECT (reply_to <> '') FROM capture_jobs WHERE id=$1", job_id)
    if owner is None or bool(owner) != gateway:
        raise HTTPException(404, "job not found")
    row = await store.command(app.state.pool, job_id, command_name, path)
    if not row:
        raise HTTPException(409, "job is no longer editable")
    return {"id": str(row["id"]), "state": row["state"], "command": command_name}
