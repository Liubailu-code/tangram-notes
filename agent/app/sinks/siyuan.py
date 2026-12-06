"""HTTP NoteSink for an existing or self-hosted SiYuan instance."""

from __future__ import annotations

import hashlib
import os
from typing import Any, Sequence
from urllib.parse import urlsplit

import httpx

from .base import Note, NoteSinkError, Taxonomy


class SiyuanSink:
    def __init__(self, client: httpx.AsyncClient, token: str | None = None,
                 notebook: str | None = None, base_url: str | None = None):
        self.client = client
        self.token = token if token is not None else os.getenv("SIYUAN_API_TOKEN", "")
        self.notebook = notebook if notebook is not None else os.getenv("SIYUAN_DEFAULT_NOTEBOOK_ID", "")
        self.base_url = (base_url or os.getenv("SIYUAN_BASE_URL") or "http://siyuan:6806").rstrip("/")
        parts = urlsplit(self.base_url)
        if parts.scheme not in {"http", "https"} or not parts.hostname or parts.username or parts.password:
            raise ValueError("SIYUAN_BASE_URL must be an absolute HTTP URL")

    async def _call(self, endpoint: str, **kwargs):
        try:
            response = await self.client.post(f"{self.base_url}/api/{endpoint}",
                                              headers={"Authorization": f"Token {self.token}"}, **kwargs)
            response.raise_for_status()
            payload = response.json()
            if payload.get("code") != 0:
                raise NoteSinkError("siyuan_rejected")
            return payload.get("data")
        except NoteSinkError:
            raise
        except (httpx.HTTPError, ValueError, TypeError, KeyError) as error:
            raise NoteSinkError("siyuan_unavailable") from error

    async def health_check(self):
        await self._call("system/version", json={})
        return {"ok": True, "type": "siyuan", "base_url": self.base_url}

    async def list_taxonomy(self) -> Taxonomy:
        notebooks = await self._call("notebook/lsNotebooks", json={}) or {}
        paths = tuple(item.get("name", "") for item in notebooks.get("notebooks", []) if item.get("name"))
        return Taxonomy(paths=paths)

    async def upload_asset(self, data: bytes, name: str) -> str:
        safe_name = os.path.basename(name) or f"capture-{hashlib.sha256(data).hexdigest()}.bin"
        await self._call("file/putFile", data={"path": f"/data/assets/{safe_name}", "isDir": "false"},
                         files={"file": (safe_name, data, "application/octet-stream")})
        return f"assets/{safe_name}"

    async def search_related(self, query: str, k: int = 3) -> Sequence[dict[str, str]]:
        if not query.strip():
            return []
        result = await self._call("block/searchBlock", json={"query": query, "method": 0, "page": 1, "pageSize": k})
        blocks = result.get("blocks", []) if isinstance(result, dict) else (result or [])
        return [{"id": str(item.get("id", "")), "title": item.get("content", ""),
                 "link": f"(({item.get('id', '')} \"{item.get('content', '')}\"))"} for item in blocks]

    async def upsert_note(self, note: Note, key: str | None = None) -> str:
        capture_id = key or note.capture_id
        path = f"/{note.path.strip('/') or 'Inbox'}/{note.title}"
        existing = await self._call("filetree/getIDsByHPath", json={"notebook": self.notebook, "path": path}) or []
        document_id = existing[0] if existing else capture_id
        if existing:
            await self._call("block/updateBlock", json={"id": document_id, "dataType": "markdown",
                                                        "data": note.markdown, "type": "markdown"})
        else:
            document_id = await self._call("filetree/createDocWithMd", json={"notebook": self.notebook,
                "path": path, "markdown": note.markdown, "id": capture_id})
        return str(document_id)

    async def reorganize(self, key: str, *, path: str | None = None,
                         merge_into: str | None = None) -> str:
        if not path:
            return key
        await self._call("filetree/moveDoc", json={"fromID": key, "toID": path})
        return key


# Accept the product's canonical capitalization in integrations.
SiYuanSink = SiyuanSink
