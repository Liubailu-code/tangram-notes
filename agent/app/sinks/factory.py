"""Assemble the canonical NoteSink used by Lite and Full workers."""

from __future__ import annotations

import hashlib
import os
from pathlib import Path
from typing import Any
from uuid import UUID

import httpx

from .base import Note, NoteSinkError
from .joplin import JoplinSink
from .markdown_vault import MarkdownVaultSink
from .memos import MemosSink
from .siyuan import SiyuanSink


def _processing_error(error: NoteSinkError):
    from ..processing import ProcessingError
    return ProcessingError(str(error), retry=error.retry)


class PipelineSink:
    """Job-facing adapter shared by both entrypoints."""

    def __init__(self, sink: Any):
        self.sink = sink

    async def _run(self, operation):
        try:
            return await operation
        except NoteSinkError as error:
            raise _processing_error(error) from None

    async def existing(self, job):
        if hasattr(self.sink, "existing") and isinstance(self.sink, SiyuanSink):
            return await self._run(self.sink.existing(job))
        return await self._run(self.sink.find_capture(str(job["id"])))

    async def list_taxonomy(self):
        return await self._run(self.sink.list_taxonomy())

    async def search_related(self, query, k=2):
        return await self._run(self.sink.search_related(query, k))

    async def health_check(self):
        return await self._run(self.sink.health_check())

    async def asset(self, image: bytes, job):
        digest = hashlib.sha256(image).hexdigest()
        if isinstance(self.sink, MemosSink):
            filename = f"capture-{UUID(str(job['id'])).hex}-{digest}.jpg"
            name = await self._run(self.sink.upload_asset(image, filename))
            job.setdefault("native_attachments", []).append(name)
            return None
        return await self._run(self.sink.upload_asset(image, f"capture-{digest}.jpg"))

    async def create(self, job, markdown):
        note = Note(
            title=job.get("note_title") or f"Capture {job['created_at']:%Y-%m-%d %H%M}",
            markdown=markdown,
            capture_id=str(job["id"]),
            path=job.get("note_path") or "Inbox",
            tags=tuple(job.get("note_tags") or ()),
            metadata={
                "attachments": tuple(job.get("native_attachments", ())),
                "created_at": job.get("created_at"),
                "document_id": self._document_id(job),
            },
        )
        return await self._run(self.sink.upsert_note(note, str(job["id"])))

    async def move_note(self, capture_id, document, path):
        if isinstance(self.sink, SiyuanSink):
            return await self._run(self.sink.move_note(capture_id, document, path))
        return await self._run(self.sink.reorganize(capture_id, path=path))

    def format_link(self, item):
        formatter = getattr(self.sink, "format_link", None)
        return formatter(item) if formatter else str(item.get("title") if isinstance(item, dict) else item)

    def _document_id(self, job):
        if isinstance(self.sink, SiyuanSink):
            return self.sink.document_id(job)
        return None


def create_sink(client: httpx.AsyncClient, *, name: str | None = None) -> PipelineSink:
    sink_name = (name if name is not None else os.getenv("NOTE_SINK") or "markdown_vault").strip().lower()
    if sink_name == "siyuan":
        sink = SiyuanSink(client)
    elif sink_name == "joplin":
        sink = JoplinSink(client)
    elif sink_name == "memos":
        sink = MemosSink(client)
    elif sink_name == "markdown_vault":
        sink = MarkdownVaultSink(Path(os.getenv("MARKDOWN_VAULT_PATH", "data/vault")).expanduser())
    else:
        raise ValueError("unsupported NOTE_SINK")
    return PipelineSink(sink)
