"""Local administration console for Lite and Full."""

from pathlib import Path
from typing import Literal
from uuid import UUID

from fastapi import APIRouter, HTTPException, Request, Response
from fastapi.responses import FileResponse
from pydantic import ValidationError

from ..contracts import MAX_BODY, Capture, prepare
from ..core.orchestrator import completed_documents

ASSETS = Path(__file__).with_name("static")
PRIVATE_HEADERS = {"Cache-Control": "no-store", "Referrer-Policy": "no-referrer"}
PAGE_HEADERS = {
    **PRIVATE_HEADERS,
    "Content-Security-Policy": (
        "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; "
        "connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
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

    @router.post("/api/v1/admin/capture", status_code=202)
    async def quick_capture(request: Request, response: Response):
        """Submit a personal console capture without configuring an IM bot."""
        require_personal(request, scope)
        try:
            body = await request.body()
            if len(body) > MAX_BODY:
                raise HTTPException(413, "capture body too large", headers=PRIVATE_HEADERS)
            payload = Capture.model_validate_json(body)
        except HTTPException:
            raise
        except (ValidationError, ValueError, TypeError):
            raise HTTPException(422, "invalid capture payload", headers=PRIVATE_HEADERS) from None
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
        notes = await jobs.list_notes(job_id, row["active_revision"])
        output["documents"] = completed_documents(notes)
        if not output["documents"] and row["document_id"]:
            output["documents"] = [{"note_index": 1, "document_id": row["document_id"],
                                    "title": row["document_title"], "path": row["document_path"], "tags": []}]
        return output

    @router.post("/api/v1/admin/jobs/{job_id}/retry", status_code=202)
    async def retry(job_id: UUID, request: Request, response: Response):
        require_personal(request, scope)
        if not await get_store(request).retry_failed(job_id):
            raise HTTPException(409, "only failed captures can be retried", headers=PRIVATE_HEADERS)
        response.headers.update(PRIVATE_HEADERS)
        return {"id": job_id, "state": "queued"}

    return router
