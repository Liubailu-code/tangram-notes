"""Local administration console for Lite and Full."""

import json
import os
from datetime import UTC, datetime
from pathlib import Path
from typing import Literal
from uuid import UUID

from fastapi import APIRouter, HTTPException, Request, Response
from fastapi.responses import FileResponse
from pydantic import ValidationError

from ..contracts import Correction, capture_body, prepare, prepare_correction
from ..core.orchestrator import completed_documents
from ..core.revisions import REGROUP_WINDOW_SECONDS
from ..stores.history import HistoryQuery

ASSETS = Path(__file__).with_name("static")
PRIVATE_HEADERS = {"Cache-Control": "no-store", "Referrer-Policy": "no-referrer"}
PAGE_HEADERS = {
    **PRIVATE_HEADERS,
    "Content-Security-Policy": (
        "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob:; "
        "media-src 'self' blob:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
    ),
    "X-Content-Type-Options": "nosniff",
}
JOB_FIELDS = ("id", "state", "attempts", "document_id", "document_title", "document_path",
              "document_tags", "group_count", "group_reason", "warning", "error", "control_error", "created_at")
State = Literal["queued", "running", "succeeded", "failed"]


def require_personal(request, scope):
    if scope(request) != "personal":
        raise HTTPException(403, "personal token required", headers=PRIVATE_HEADERS)


def console_routes(scope, get_store):
    router = APIRouter()

    @router.get("/console")
    async def console():
        return FileResponse(ASSETS / "console.html", media_type="text/html", headers=PAGE_HEADERS)

    @router.get("/console-assets/{name}")
    async def assets(name: Literal["console.css", "console.js", "mark.svg"]):
        return FileResponse(ASSETS / name, headers=PAGE_HEADERS)

    @router.get("/dashboard")
    async def dashboard(request: Request, response: Response, limit: int = 20, state: State | None = None):
        require_personal(request, scope)
        response.headers.update(PRIVATE_HEADERS)
        rows = await get_store(request).list_recent(limit, state)
        return {"items": [{key: row.get(key) for key in JOB_FIELDS} for row in rows]}

    @router.post("/api/v1/admin/history")
    async def history(request: Request, response: Response, query: HistoryQuery):
        """Keep search terms in the request body and out of URL logs."""
        require_personal(request, scope)
        response.headers.update(PRIVATE_HEADERS)
        return await get_store(request).history(query)

    @router.post("/api/v1/admin/capture", status_code=202)
    async def quick_capture(request: Request, response: Response):
        """Submit a personal console capture without configuring an IM bot."""
        require_personal(request, scope)
        payload = await capture_body(request)
        row, duplicate = await get_store(request).submit(prepare(payload, gateway=False))
        response.headers.update(PRIVATE_HEADERS)
        result = {"id": str(row["id"]), "state": row["state"], "duplicate": duplicate}
        if "batched" in row:
            result["batched"] = row["batched"]
        return result

    @router.get("/api/v1/admin/jobs/{job_id}")
    async def detail(job_id: UUID, request: Request, response: Response):
        require_personal(request, scope)
        jobs = get_store(request)
        row = await jobs.get(job_id)
        if not row:
            raise HTTPException(404, "job not found", headers=PRIVATE_HEADERS)
        response.headers.update(PRIVATE_HEADERS)
        output = {key: row.get(key) for key in JOB_FIELDS}
        images = row.get("images")
        output["image_count"] = len(images) if isinstance(images, (list, tuple)) else int(row.get("image_count") or 0)
        output["has_audio"] = bool(row.get("audio_ref") or row.get("has_audio"))
        output["can_regroup"] = (
            row["state"] == "succeeded" and output["image_count"] >= 2
            and not (row.get("video_url") or row.get("has_video"))
            and (datetime.now(UTC) - row["created_at"]).total_seconds() < REGROUP_WINDOW_SECONDS
        )
        notes = await jobs.list_notes(job_id, row["active_revision"])
        output["documents"] = completed_documents(notes)
        if not output["documents"] and row["document_id"]:
            tags = row["document_tags"] or []
            output["documents"] = [{"note_index": 1, "document_id": row["document_id"],
                                    "title": row["document_title"], "path": row["document_path"],
                                    "tags": json.loads(tags) if isinstance(tags, str) else tags}]
        return output

    @router.post("/api/v1/admin/jobs/{job_id}/retry", status_code=202)
    async def retry(job_id: UUID, request: Request, response: Response):
        require_personal(request, scope)
        if not await get_store(request).retry_failed(job_id):
            raise HTTPException(409, "only failed captures can be retried", headers=PRIVATE_HEADERS)
        response.headers.update(PRIVATE_HEADERS)
        return {"id": job_id, "state": "queued"}

    @router.post("/api/v1/admin/jobs/{job_id}/command", status_code=202)
    async def admin_command(job_id: UUID, request: Request, response: Response):
        require_personal(request, scope)
        try:
            body = await request.body()
            payload = Correction.model_validate_json(body)
        except (ValidationError, ValueError, TypeError):
            raise HTTPException(422, "invalid correction payload", headers=PRIVATE_HEADERS) from None
        path = prepare_correction(payload, gateway=False)
        jobs = get_store(request)
        row = await jobs.get(job_id)
        if not row:
            raise HTTPException(404, "job not found", headers=PRIVATE_HEADERS)
        owner = row.get("reply_to") or ""
        if payload.command == "move":
            sink_name = os.getenv("NOTE_SINK", "markdown_vault").strip().lower()
            if sink_name in {"joplin", "memos"}:
                raise HTTPException(501, f"note move is not supported by the {sink_name} sink", headers=PRIVATE_HEADERS)
            updated = await jobs.move(job_id, path, payload.note_index, owner)
        else:
            updated = await jobs.regroup(job_id, payload.command, owner)
        if not updated:
            raise HTTPException(409, "batch does not allow this correction", headers=PRIVATE_HEADERS)
        response.headers.update(PRIVATE_HEADERS)
        return {"id": str(updated["id"]), "state": updated["state"], "command": payload.command}

    return router
