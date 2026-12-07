"""Joplin Desktop Web Clipper note sink."""

from __future__ import annotations

import hashlib
import json
import logging
import os
import re
from urllib.parse import urlsplit
from uuid import UUID

import httpx

from .base import Note, NoteSinkError, Taxonomy

ID_PATTERN = re.compile(r"[0-9a-f]{32}")


class JoplinError(NoteSinkError):
    """A Joplin API operation failed."""


class _HideTokenRequests(logging.Filter):
    def filter(self, record: logging.LogRecord) -> bool:
        # HTTPX logs the complete URL at INFO; Joplin requires a query token.
        args = record.args if isinstance(record.args, tuple) else ()
        return not any(isinstance(arg, httpx.URL) and "token" in arg.params for arg in args)


_HIDE_TOKEN_REQUESTS = _HideTokenRequests()


class JoplinSink:
    def __init__(self, client: httpx.AsyncClient, base_url: str | None = None,
                 token: str | None = None, notebook_id: str | None = None):
        self.client = client
        self.base_url = (base_url if base_url is not None else
                         os.getenv("JOPLIN_BASE_URL", "http://127.0.0.1:41184")).rstrip("/")
        self.token = token if token is not None else os.getenv("JOPLIN_API_TOKEN", "")
        self.notebook_id = (notebook_id if notebook_id is not None else
                            os.getenv("JOPLIN_NOTEBOOK_ID", "")).lower()
        try:
            parts = urlsplit(self.base_url)
            if (parts.scheme not in {"http", "https"} or not parts.hostname
                    or "@" in parts.netloc or "?" in self.base_url or "#" in self.base_url
                    or "\\" in self.base_url or any(ord(c) <= 32 for c in self.base_url)
                    or parts.port == 0):
                raise ValueError
        except ValueError:
            raise ValueError("invalid JOPLIN_BASE_URL") from None
        if parts.scheme == "http" and parts.hostname not in {"127.0.0.1", "::1", "localhost"}:
            raise ValueError("JOPLIN_BASE_URL must use HTTPS outside loopback")
        if not self.token.strip():
            raise ValueError("JOPLIN_API_TOKEN is required")
        if not ID_PATTERN.fullmatch(self.notebook_id):
            raise ValueError("JOPLIN_NOTEBOOK_ID must be a 32-digit hexadecimal ID")
        logging.getLogger("httpx").addFilter(_HIDE_TOKEN_REQUESTS)

    async def _request(self, method, path, *, fields=None, allow_missing=False, **kwargs):
        params = {"token": self.token}
        if fields is not None:
            params["fields"] = fields
        try:
            response = await self.client.request(method, f"{self.base_url}{path}", params=params,
                                                 follow_redirects=False, **kwargs)
        except (httpx.RequestError, httpx.InvalidURL):
            raise JoplinError("joplin_unavailable", retry=True) from None
        status = response.status_code
        if status == 404 and allow_missing:
            return None
        if status in {401, 403}:
            raise JoplinError("joplin_auth_failed")
        if status in {408, 429} or status >= 500:
            raise JoplinError("joplin_unavailable", retry=True)
        if not response.is_success:
            raise JoplinError("joplin_request_rejected")
        try:
            result = response.json()
        except ValueError:
            raise JoplinError("joplin_invalid_response") from None
        if not isinstance(result, dict):
            raise JoplinError("joplin_invalid_response")
        return result

    @staticmethod
    def _confirm_id(result, expected):
        if result.get("id") != expected:
            raise JoplinError("joplin_invalid_response")
        return expected

    async def health_check(self):
        folder = await self._request("GET", f"/folders/{self.notebook_id}", fields="id", allow_missing=True)
        if folder is None:
            raise JoplinError("joplin_notebook_missing")
        self._confirm_id(folder, self.notebook_id)
        return {"ok": True, "type": "joplin"}

    async def list_taxonomy(self) -> Taxonomy:
        return Taxonomy()

    def format_link(self, item):
        title = item.get("title", "") if isinstance(item, dict) else str(item)
        title = re.sub(r"[\r\n\[\]]+", " ", str(title)).strip() or "Untitled"
        return f"[[{title}]]"

    async def search_related(self, query: str, k: int = 3) -> tuple[dict[str, str], ...]:
        return ()

    async def upload_asset(self, data: bytes, name: str) -> str:
        remote_id = hashlib.sha256(b"tangram-joplin-resource-v1\0" + data).hexdigest()[:32]
        result = await self._request("GET", f"/resources/{remote_id}", fields="id", allow_missing=True)
        if result is None:
            await self.health_check()
            result = await self._request("POST", "/resources", files={"data": (name, data, "image/jpeg")},
                                         data={"props": json.dumps({"id": remote_id, "title": name})})
        return f":/{self._confirm_id(result, remote_id)}"

    async def find_capture(self, capture_id: str) -> str | None:
        remote_id = UUID(capture_id).hex
        result = await self._request("GET", f"/notes/{remote_id}", fields="id,deleted_time", allow_missing=True)
        if result is None:
            return None
        if result.get("deleted_time"):
            raise JoplinError("joplin_note_trashed")
        return self._confirm_id(result, remote_id)

    async def upsert_note(self, note: Note, key: str | None = None) -> str:
        capture_id = key or note.capture_id
        if existing := await self.find_capture(capture_id):
            return existing
        await self.health_check()
        remote_id = UUID(capture_id).hex
        result = await self._request("POST", "/notes", json={
            "id": remote_id, "parent_id": self.notebook_id, "title": note.title, "body": note.markdown,
        })
        return self._confirm_id(result, remote_id)

    async def reorganize(self, key: str, *, path: str | None = None,
                         merge_into: str | None = None) -> str:
        raise JoplinError("joplin_move_unsupported")
