"""Private capture sink for the Memos 26.11 REST API."""

from __future__ import annotations

import base64
import hashlib
import os
import re
from urllib.parse import urlsplit
from uuid import UUID

import httpx

from .base import Note, NoteSinkError, Taxonomy


class MemosSink:
    def __init__(self, client: httpx.AsyncClient, base_url: str | None = None,
                 token: str | None = None):
        self.client = client
        self.base_url = (base_url if base_url is not None else os.getenv("MEMOS_BASE_URL", "")).rstrip("/")
        self.token = token if token is not None else os.getenv("MEMOS_API_TOKEN", "")
        try:
            parts = urlsplit(self.base_url)
            if (parts.scheme not in {"http", "https"} or not parts.hostname
                    or "@" in parts.netloc or "?" in self.base_url or "#" in self.base_url
                    or "\\" in self.base_url or any(ord(char) <= 32 for char in self.base_url)
                    or parts.port == 0):
                raise ValueError
        except ValueError:
            raise ValueError("invalid MEMOS_BASE_URL") from None
        if parts.scheme == "http" and parts.hostname not in {"127.0.0.1", "::1", "localhost"}:
            raise ValueError("MEMOS_BASE_URL must use HTTPS outside loopback")
        if not self.token or any(not 33 <= ord(char) <= 126 for char in self.token):
            raise ValueError("invalid MEMOS_API_TOKEN")

    async def _request(self, method, path, *, allow_missing=False, **kwargs):
        try:
            response = await self.client.request(
                method, f"{self.base_url}/api/{path}", headers={"Authorization": f"Bearer {self.token}"},
                follow_redirects=False, **kwargs,
            )
        except (httpx.RequestError, httpx.InvalidURL):
            raise NoteSinkError("memos_unavailable", retry=True) from None
        status = response.status_code
        if status == 404 and allow_missing:
            return None
        if status in {401, 403}:
            raise NoteSinkError("memos_auth_failed")
        if status in {408, 429} or status >= 500 or (method == "POST" and status == 409):
            raise NoteSinkError("memos_unavailable", retry=True)
        if not response.is_success:
            raise NoteSinkError("memos_request_rejected")
        try:
            result = response.json()
        except ValueError:
            raise NoteSinkError("memos_invalid_response") from None
        if not isinstance(result, dict):
            raise NoteSinkError("memos_invalid_response")
        return result

    @staticmethod
    def _confirm_name(result, expected):
        if result.get("name") != expected:
            raise NoteSinkError("memos_invalid_response")
        return expected

    async def health_check(self):
        result = await self._request("GET", "auth/me")
        user = result.get("user")
        name = user.get("name") if isinstance(user, dict) else None
        if not isinstance(name, str) or not re.fullmatch(r"users/[^/\s]+", name):
            raise NoteSinkError("memos_invalid_response")
        return {"ok": True, "type": "memos"}

    async def list_taxonomy(self) -> Taxonomy:
        return Taxonomy()

    def format_link(self, item):
        title = item.get("title", "") if isinstance(item, dict) else str(item)
        title = re.sub(r"[\r\n\[\]]+", " ", str(title)).strip() or "Untitled"
        return f"[[{title}]]"

    async def search_related(self, query: str, k: int = 3) -> tuple[dict[str, str], ...]:
        return ()

    async def upload_asset(self, data: bytes, name: str) -> str:
        # The caller includes the memo's capture ID in the attachment name.
        asset_id = hashlib.sha256(b"tangram-memos-attachment-v1\0" + name.encode() + b"\0" + data).hexdigest()[:32]
        resource = f"attachments/{asset_id}"
        result = await self._request("GET", resource, allow_missing=True)
        if result is None:
            result = await self._request("POST", "attachments", params={"attachmentId": asset_id}, json={
                "filename": name, "type": "image/jpeg", "content": base64.b64encode(data).decode("ascii"),
            })
        return self._confirm_name(result, resource)

    async def find_capture(self, capture_id: str) -> str | None:
        resource = f"memos/{UUID(capture_id).hex}"
        result = await self._request("GET", resource, allow_missing=True)
        return None if result is None else self._confirm_name(result, resource)

    async def upsert_note(self, note: Note, key: str | None = None) -> str:
        capture_id = key or note.capture_id
        if existing := await self.find_capture(capture_id):
            return existing
        memo_id = UUID(capture_id).hex
        tags = " ".join(f"#{tag}" for tag in note.tags if re.fullmatch(r"[\w-]+(?:/[\w-]+)*", tag))
        body = note.markdown or f"# {note.title}"
        attachments = [{"name": name} for name in dict.fromkeys(note.metadata.get("attachments", ()))]
        result = await self._request("POST", "memos", params={"memoId": memo_id}, json={
            "content": f"{body}\n\n{tags}" if tags else body,
            "visibility": "PRIVATE",
            "attachments": attachments,
        })
        if result.get("visibility") != "PRIVATE":
            raise NoteSinkError("memos_invalid_response")
        return self._confirm_name(result, f"memos/{memo_id}")

    async def reorganize(self, key: str, *, path: str | None = None,
                         merge_into: str | None = None) -> str:
        raise NoteSinkError("memos_move_unsupported")
