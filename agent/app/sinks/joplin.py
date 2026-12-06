"""Joplin Data API note sink."""

from __future__ import annotations

import os
from typing import Sequence
from urllib.parse import urlsplit

import httpx

from .base import Note, NoteSinkError, Taxonomy


class JoplinSink:
    def __init__(self, client: httpx.AsyncClient, base_url: str | None = None,
                 token: str | None = None):
        self.client = client
        self.base_url = (base_url or os.getenv("JOPLIN_BASE_URL", "http://127.0.0.1:41184")).rstrip("/")
        self.token = token if token is not None else os.getenv("JOPLIN_API_TOKEN", "")
        parts = urlsplit(self.base_url)
        if parts.scheme not in {"http", "https"} or not parts.hostname or parts.username or parts.password:
            raise ValueError("JOPLIN_BASE_URL must be an absolute HTTP URL")

    async def _request(self, method: str, path: str, **kwargs):
        params = dict(kwargs.pop("params", {}))
        params["token"] = self.token
        try:
            response = await self.client.request(method, f"{self.base_url}{path}", params=params, **kwargs)
            response.raise_for_status()
            return response.json() if response.content else {}
        except (httpx.HTTPError, ValueError, TypeError) as error:
            raise NoteSinkError("joplin_unavailable") from error

    async def health_check(self):
        await self._request("GET", "/ping")
        return {"ok": True, "type": "joplin", "base_url": self.base_url}

    async def list_taxonomy(self) -> Taxonomy:
        payload = await self._request("GET", "/folders", params={"fields": "id,title"})
        items = payload.get("items", []) if isinstance(payload, dict) else []
        return Taxonomy(paths=tuple(item.get("title", "") for item in items if item.get("title")))

    async def upload_asset(self, data: bytes, name: str) -> str:
        result = await self._request("POST", "/resources", files={"data": (name, data)})
        return str(result.get("id", name))

    async def search_related(self, query: str, k: int = 3) -> Sequence[dict[str, str]]:
        payload = await self._request("GET", "/search", params={"query": query, "limit": k})
        items = payload.get("items", []) if isinstance(payload, dict) else []
        return [{"id": str(item.get("id", "")), "title": item.get("title", ""),
                 "link": str(item.get("id", ""))} for item in items]

    async def upsert_note(self, note: Note, key: str | None = None) -> str:
        remote_id = str((note.metadata or {}).get("remote_id") or key or "")
        payload = {"title": note.title, "body": note.markdown}
        if remote_id:
            await self._request("PUT", f"/notes/{remote_id}", json=payload)
            return remote_id
        result = await self._request("POST", "/notes", json=payload)
        return str(result.get("id", note.capture_id))

    async def reorganize(self, key: str, *, path: str | None = None,
                         merge_into: str | None = None) -> str:
        if merge_into:
            raise NoteSinkError("joplin_merge_requires_reprocess")
        if path:
            await self._request("PUT", f"/notes/{key}", json={"parent_id": path})
        return key
