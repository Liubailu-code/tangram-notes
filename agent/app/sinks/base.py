"""Common contract for note software adapters."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Mapping, Protocol, Sequence


@dataclass(frozen=True)
class Note:
    title: str
    markdown: str
    capture_id: str
    path: str = "Inbox"
    tags: tuple[str, ...] = ()
    metadata: dict[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class Taxonomy:
    paths: tuple[str, ...] = ()
    tags: tuple[str, ...] = ()


class NoteSinkError(RuntimeError):
    """A destination rejected or could not persist a note."""

    def __init__(self, code: str, *, retry: bool = False):
        super().__init__(code)
        self.retry = retry


class NoteSink(Protocol):
    async def health_check(self) -> dict[str, Any]: ...

    async def list_taxonomy(self) -> Taxonomy: ...

    async def upload_asset(self, data: bytes, name: str) -> str: ...

    async def find_capture(self, capture_id: str) -> str | None: ...

    async def search_related(self, query: str, k: int = 3) -> Sequence[dict[str, str]]: ...

    async def upsert_note(self, note: Note, key: str | None = None) -> str: ...

    async def reorganize(self, key: str, *, path: str | None = None,
                         merge_into: str | None = None) -> str: ...

    def format_link(self, item: Mapping[str, str] | str) -> str: ...
