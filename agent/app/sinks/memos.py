"""Memos/compatible REST note sink."""

from __future__ import annotations

import os
from typing import Any, Sequence
from urllib.parse import urlsplit

import httpx

from .base import Note, NoteSinkError, Taxonomy


class MemosSink:
    def __init__(self, client: httpx.AsyncClient, base_url: str | None = None,
                 token: str | None = None):
        self.client = client
        self.base_url = (base_url or os.getenv("MEMOS_BASE_URL", "")).rstrip("/")
        self.token = token if token is not None else os.getenv("MEMOS_API_TOKEN", "")
        parts = urlsplit(self.base_url)
        if parts.scheme not in {"http", "https"} or not parts.hostname or parts.username or parts.password:
            raise ValueError("MEMOS_BASE_URL must be an absolute HTTP URL")

    async def _request(self, method: str, path: str, **kwargs):
        try:
            response = await self.client.request(method, f"{self.base_url}{path}",
                                                 headers={"Authorization": f"Bearer {self.token}"}, **kwargs)
            response.raise_for_status()
            return response.json() if response.content else {}
        except (httpx.HTTPError, ValueError, TypeError) as error:
            raise NoteSinkError("memos_unavailable") from error

    async def health_check(self):
        await self._request("GET", "/api/v1/system/status")
        return {"ok": True, "type": "memos", "base_url": self.base_url}

    async def list_taxonomy(self) -> Taxonomy:
        return Taxonomy(paths=("Inbox",), tags=())

    async def upload_asset(self, data: bytes, name: str) -> str:
        raise NoteSinkError("memos_asset_api_not_configured")

    async def search_related(self, query: str, k: int = 3) -> Sequence[dict[str, str]]:
        payload = await self._request("GET", "/api/v1/memo", params={"content": query, "pageSize": k})
        memos = payload.get("memos", payload) if isinstance(payload, dict) else payload
        return [{"id": str(item.get("id", "")), "title": item.get("content", "")[:120],
                 "link": str(item.get("id", ""))} for item in (memos or []) if isinstance(item, dict)]

    async def upsert_note(self, note: Note, key: str | None = None) -> str:
        remote_id = note.metadata.get("remote_id") if note.metadata else None
        payload = {"content": note.markdown, "visibility": "PRIVATE"}
        if remote_id or key:
            item_id = str(remote_id or key)
            await self._request("PATCH", f"/api/v1/memo/{item_id}", json=payload)
            return item_id
        result = await self._request("POST", "/api/v1/memo", json=payload)
        return str(result.get("id", note.capture_id))

    async def reorganize(self, key: str, *, path: str | None = None,
                         merge_into: str | None = None) -> str:
        if merge_into:
            raise NoteSinkError("memos_merge_requires_reprocess")
        return key
