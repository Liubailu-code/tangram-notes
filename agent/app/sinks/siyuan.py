"""HTTP NoteSink for an existing or self-hosted SiYuan instance."""

from __future__ import annotations

import hashlib
import os
import re
import time
from collections.abc import Mapping, Sequence
from datetime import UTC, datetime
from urllib.parse import urlsplit
from uuid import UUID

import httpx

from .base import Note, NoteSinkError, Taxonomy


ID_PATTERN = re.compile(r"[0-9]{14}-[0-9a-z]{7}")
_SAFE_TITLE = re.compile(r"[^\w .-]+", re.UNICODE)
_LOCAL_HTTP_HOSTS = {"localhost", "host.docker.internal", "siyuan", "127.0.0.1", "::1"}


def _safe_title(value: str) -> str:
    return _SAFE_TITLE.sub("", str(value or "")).strip(" .")[:120] or "Untitled"


class SiyuanSink:
    def __init__(self, client: httpx.AsyncClient | None, token: str | None = None,
                 notebook: str | None = None, base_url: str | None = None):
        self.client = client
        self.token = token if token is not None else os.getenv("SIYUAN_API_TOKEN", "")
        self.notebook = notebook if notebook is not None else os.getenv("SIYUAN_DEFAULT_NOTEBOOK_ID", "")
        self.base_url = (base_url or os.getenv("SIYUAN_BASE_URL") or "http://siyuan:6806").rstrip("/")
        parts = urlsplit(self.base_url)
        if (parts.scheme not in {"http", "https"} or not parts.hostname or parts.username is not None
                or parts.password is not None or parts.query or parts.fragment or parts.port == 0
                or "\\" in self.base_url or any(ord(char) <= 32 for char in self.base_url)):
            raise ValueError("SIYUAN_BASE_URL must be an absolute HTTP URL")
        if parts.scheme == "http" and parts.hostname.lower() not in _LOCAL_HTTP_HOSTS:
            raise ValueError("SIYUAN_BASE_URL must use HTTPS outside the local network")

    async def call(self, endpoint: str, **kwargs):
        if self.client is None:
            raise NoteSinkError("siyuan_unavailable", retry=True)
        try:
            response = await self.client.post(
                f"{self.base_url}/api/{endpoint}",
                headers={"Authorization": f"Token {self.token}"}, **kwargs,
            )
            response.raise_for_status()
            payload = response.json()
            if not isinstance(payload, dict):
                raise NoteSinkError("siyuan_invalid_response")
            if payload.get("code") != 0:
                raise NoteSinkError("siyuan_rejected")
            return payload.get("data")
        except NoteSinkError:
            raise
        except (httpx.HTTPError, ValueError, TypeError, KeyError) as error:
            raise NoteSinkError("siyuan_unavailable", retry=True) from error

    async def _call(self, endpoint: str, **kwargs):
        return await self.call(endpoint, **kwargs)

    async def health_check(self):
        await self.call("system/version", json={})
        return {"ok": True, "type": "siyuan", "base_url": self.base_url}

    async def _resolve_notebook(self):
        if self.notebook:
            return self.notebook
        data = await self.call("notebook/lsNotebooks", json={}) or {}
        notebooks = data.get("notebooks", []) if isinstance(data, dict) else []
        first = next((item for item in notebooks if isinstance(item, dict) and item.get("id")), None)
        if not first:
            raise NoteSinkError("siyuan_notebook_missing")
        self.notebook = str(first["id"])
        return self.notebook

    def path_for(self, job: Mapping[str, object]) -> str:
        note_path = str(job.get("note_path") or "Inbox").replace("\\", "/").strip("/") or "Inbox"
        title = _safe_title(str(job.get("note_title") or "Capture"))
        created = job.get("created_at")
        if not isinstance(created, datetime):
            created = datetime.now(UTC)
        return f"/{note_path}/{created:%Y-%m-%d} {title}"

    def document_id(self, job: Mapping[str, object]) -> str:
        raw_id = str(job.get("id", ""))
        try:
            digest = hashlib.sha256(UUID(raw_id).bytes).hexdigest()[:7]
        except (ValueError, AttributeError):
            digest = hashlib.sha256(raw_id.encode()).hexdigest()[:7]
        created = job.get("created_at")
        if not isinstance(created, datetime):
            created = datetime.now(UTC)
        return f"{created:%Y%m%d%H%M%S}-{digest}"

    async def existing(self, job: Mapping[str, object]) -> str | None:
        await self._resolve_notebook()
        if marker := await self.find_capture(str(job.get("id", ""))):
            return marker
        expected = self.document_id(job)
        _, existing = await self._capture_path(self.path_for(job), expected)
        return existing

    async def _capture_path(self, path: str, expected: str) -> tuple[str, str | None]:
        # Titles can repeat, including on the same day. Never treat someone
        # else's document at the requested path as the target of an update.
        for candidate in (path, f"{path} - {expected}"):
            ids = await self.call("filetree/getIDsByHPath", json={
                "notebook": self.notebook, "path": candidate,
            })
            if ids is None or ids == []:
                return candidate, None
            if not isinstance(ids, list):
                raise NoteSinkError("siyuan_invalid_response")
            if expected in ids:
                return candidate, expected
        raise NoteSinkError("siyuan_path_conflict")

    async def find_capture(self, capture_id: str) -> str | None:
        try:
            result = await self.call("block/searchBlock", json={
                "query": capture_id, "method": 0, "page": 1, "pageSize": 10,
            })
        except NoteSinkError:
            return None
        blocks = result.get("blocks", []) if isinstance(result, dict) else (result or [])
        for block in blocks:
            if isinstance(block, dict) and block.get("custom-capture-job-id") == capture_id:
                document_id = block.get("id")
                if not isinstance(document_id, str) or not ID_PATTERN.fullmatch(document_id):
                    raise NoteSinkError("siyuan_invalid_response")
                return document_id
        return None

    async def upload_asset(self, data: bytes, name: str) -> str:
        safe_name = os.path.basename(name) or f"capture-{hashlib.sha256(data).hexdigest()}.bin"
        await self.call("file/putFile", data={"path": f"/data/assets/{safe_name}", "isDir": "false",
                                               "modTime": str(int(time.time()))},
                        files={"file": (safe_name, data, "image/jpeg")})
        return f"assets/{safe_name}"

    async def list_taxonomy(self) -> Taxonomy:
        """Return document folders in the selected notebook.

        SiYuan versions differ in their tree endpoint, so fall back to the
        notebook name when the tree cannot be queried yet.
        """
        paths: set[str] = set()
        await self._resolve_notebook()
        try:
            result = await self.call("filetree/listDocsByPath", json={
                "notebook": self.notebook, "path": "/", "maxListCount": 1024,
            }) or []
            items = result.get("files", result) if isinstance(result, dict) else result
            for item in items if isinstance(items, list) else ():
                if not isinstance(item, dict):
                    continue
                value = item.get("path") or item.get("hPath") or item.get("name")
                if value:
                    paths.add(str(value).strip("/"))
        except NoteSinkError:
            pass
        if not paths:
            try:
                data = await self.call("notebook/lsNotebooks", json={}) or {}
                notebooks = data.get("notebooks", []) if isinstance(data, dict) else []
                paths.update(str(item.get("name")) for item in notebooks if item.get("name"))
            except NoteSinkError:
                pass
        return Taxonomy(tuple(sorted(paths)))

    async def asset(self, image: bytes, _job: Mapping[str, object]) -> str:
        digest = hashlib.sha256(image).hexdigest()
        return await self.upload_asset(image, f"capture-{digest}.jpg")

    async def search_related(self, query: str, k: int = 3) -> Sequence[dict[str, str]]:
        if not query.strip() or k <= 0:
            return []
        result = await self.call("block/searchBlock", json={"query": query, "method": 0,
                                                              "page": 1, "pageSize": k})
        blocks = result.get("blocks", []) if isinstance(result, dict) else (result or [])
        return [{"id": str(item.get("id", "")), "title": str(item.get("content", "")),
                 "link": self.format_link(item)} for item in blocks if isinstance(item, dict)]

    def format_link(self, item: Mapping[str, str] | str) -> str:
        if isinstance(item, Mapping):
            block_id = str(item.get("id", "")).strip()
            title = re.sub(r"[\r\n\"]+", " ", str(item.get("title") or item.get("content") or "")).strip()
            if block_id:
                return f'(({block_id} "{title}"))'
            return title or "Untitled"
        return str(item)

    @staticmethod
    def _created_at(note: Note) -> datetime:
        value = note.metadata.get("created_at")
        return value if isinstance(value, datetime) else datetime.now(UTC)

    async def upsert_note(self, note: Note, key: str | None = None) -> str:
        await self._resolve_notebook()
        capture_id = key or note.capture_id
        created = self._created_at(note)
        path = f"/{note.path.strip('/') or 'Inbox'}/{created:%Y-%m-%d} {_safe_title(note.title)}"
        expected = note.metadata.get("document_id") or self.document_id({"id": capture_id, "created_at": created})
        path, existing = await self._capture_path(path, expected)
        if existing:
            return existing
        document_id = await self.call("filetree/createDocWithMd", json={
            "notebook": self.notebook, "path": path, "markdown": note.markdown, "id": expected,
        })
        if not isinstance(document_id, str) or not ID_PATTERN.fullmatch(document_id):
            raise NoteSinkError("siyuan_invalid_response")
        try:
            await self.call("block/setBlockAttrs", json={"id": document_id,
                                                          "attrs": {"custom-capture-job-id": capture_id}})
        except NoteSinkError:
            pass
        return document_id

    async def create(self, job: Mapping[str, object], markdown: str) -> str:
        note = Note(title=str(job.get("note_title") or "Capture"), markdown=markdown,
                    capture_id=str(job["id"]), path=str(job.get("note_path") or "Inbox"),
                    tags=tuple(job.get("note_tags") or ()),
                    metadata={"created_at": job.get("created_at"), "document_id": self.document_id(job)})
        result = await self.upsert_note(note, str(job["id"]))
        if result != self.document_id(job):
            raise NoteSinkError("siyuan_document_id_mismatch")
        return result

    async def move_note(self, _capture_id: str, document: str, path: str) -> str:
        await self._resolve_notebook()
        destination = f"/{path.strip('/') or 'Inbox'}"
        source = await self.call("filetree/getHPathByID", json={"id": document})
        if not isinstance(source, str) or not source.startswith("/"):
            raise NoteSinkError("move_note_not_found")
        if source.rsplit("/", 1)[0] == destination:
            return document
        if destination == source or destination.startswith(source + "/"):
            raise NoteSinkError("move_invalid_destination")
        ids = await self.call("filetree/getIDsByHPath", json={"notebook": self.notebook, "path": destination})
        if not ids:
            raise NoteSinkError("move_destination_not_found")
        if not isinstance(ids, list) or len(ids) != 1 or not ID_PATTERN.fullmatch(str(ids[0])):
            raise NoteSinkError("move_destination_ambiguous")
        await self.call("filetree/moveDocsByID", json={"fromIDs": [document], "toID": ids[0]})
        actual = await self.call("filetree/getHPathByID", json={"id": document})
        if not isinstance(actual, str) or actual.rsplit("/", 1)[0] != destination:
            raise NoteSinkError("move_unconfirmed", retry=True)
        return document

    async def reorganize(self, key: str, *, path: str | None = None,
                         merge_into: str | None = None) -> str:
        if merge_into:
            raise NoteSinkError("siyuan_merge_unsupported")
        if not path:
            return key
        return await self.move_note(key, key, path)


SiYuanSink = SiyuanSink
