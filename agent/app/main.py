import hmac
import os
from contextlib import asynccontextmanager
from uuid import UUID

import asyncpg
from fastapi import FastAPI, HTTPException, Request, Response
from fastapi.responses import RedirectResponse

from . import store
from .contracts import Correction, capture_body, prepare, prepare_correction
from .core.orchestrator import completed_documents
from .full_config import FullConfigError, api_config
from .stores.postgres_store import PostgresJobStore
from .web import PRIVATE_HEADERS, console_routes, require_personal


@asynccontextmanager
async def lifespan(app):
    app.state.token, app.state.gateway_token = api_config()
    try:
        store.asset_spool()
    except (OSError, RuntimeError):
        raise FullConfigError("api", [("ASSET_SPOOL_PATH", "unavailable")]) from None
    async with (await store.connect()) as pool, store.redis_client() as redis:
        await store.initialize(pool)
        app.state.pool = pool
        app.state.redis = redis
        yield


app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)


@app.get("/", include_in_schema=False)
async def home():
    return RedirectResponse("/console", status_code=307)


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


app.include_router(console_routes(scope, lambda request: PostgresJobStore(
    request.app.state.pool, request.app.state.redis)))


@app.get("/setup")
async def setup(request: Request, response: Response):
    require_personal(request, scope)
    response.headers.update(PRIVATE_HEADERS)
    sink = os.getenv("NOTE_SINK", "siyuan").strip().lower()
    model = os.getenv("LLM_MODEL") or os.getenv("AI_MODEL", "")
    asr_mode = os.getenv("ASR_MODE", "cloud").strip().lower()
    if asr_mode != "local" and (asr_mode != "cloud" or os.getenv("ASR_CONFIGURED") != "111"):
        asr_mode = "disabled"
    return {"configured": bool(os.getenv("INTERNAL_API_TOKEN")),
            "route": "full", "sink": sink,
            "settings_editable": False,
            "sink_supports_move": sink not in {"joplin", "memos"},
            "check_target": "postgres",
            "ai_enabled": bool(model), "ai_model": model,
            "asr_mode": asr_mode,
            "media_enabled": os.getenv("MEDIA_ENABLED", "0") == "1",
            "callback_ready": os.getenv("ASTRBOT_CALLBACK_CONFIGURED") == "1"
                              or bool(os.getenv("ASTRBOT_CALLBACK_TOKEN"))}


@app.post("/setup/check")
async def setup_check(request: Request, response: Response):
    require_personal(request, scope)
    response.headers.update(PRIVATE_HEADERS)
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
        row, duplicate = await PostgresJobStore(app.state.pool, app.state.redis).submit(capture)
    except (asyncpg.PostgresError, OSError, TimeoutError):
        raise HTTPException(503, "storage unavailable; retry later") from None
    result = {"id": str(row["id"]), "state": row["state"], "duplicate": duplicate}
    if "batched" in row:
        result["batched"] = row["batched"]
    return result


@app.get("/api/v1/jobs/{job_id}")
async def status(job_id: UUID, request: Request):
    gateway = scope(request) == "gateway"
    row = await app.state.pool.fetchrow(
        """SELECT id, state, attempts, document_id, document_title, document_path,
                  document_tags, group_count, group_reason, warning, error, control_error,
                  active_revision FROM capture_jobs
           WHERE id=$1 AND (reply_to <> '')=$2""", job_id, gateway,
    )
    if not row:
        raise HTTPException(404, "job not found")
    result = dict(row)
    groups = await store.list_notes(app.state.pool, job_id, result.pop("active_revision"))
    if len(groups) > 1:
        result["documents"] = completed_documents(groups)
    return result


@app.post("/api/v1/jobs/{job_id}/command", status_code=202)
async def command(job_id: UUID, request: Request, payload: Correction):
    gateway = scope(request) == "gateway"
    path = prepare_correction(payload, gateway)
    owner = await app.state.pool.fetchval("SELECT reply_to FROM capture_jobs WHERE id=$1", job_id)
    if owner != payload.reply_to:
        raise HTTPException(404, "job not found")
    if payload.command == "move":
        row = await store.move(app.state.pool, job_id, path, payload.note_index, payload.reply_to)
    else:
        row = await store.regroup(app.state.pool, job_id, payload.command, payload.reply_to)
    if not row:
        raise HTTPException(409, "batch does not allow this correction")
    return {"id": str(row["id"]), "state": row["state"], "command": payload.command}
