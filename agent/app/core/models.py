from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any


@dataclass(frozen=True)
class RawCaptureItem:
    text: str = ""
    links: tuple[str, ...] = ()
    images: tuple[bytes, ...] = ()
    audio: bytes | None = None
    session_key: str = ""
    reply_to: str = ""


@dataclass
class CaptureBatch:
    items: list[RawCaptureItem] = field(default_factory=list)
    session_key: str = ""
    batch_id: str = ""


@dataclass(frozen=True)
class GroupPlan:
    groups: tuple[tuple[int, ...], ...]
    reason: str = ""


@dataclass(frozen=True)
class StructuredNote:
    title: str
    markdown: str
    path: str = "Inbox"
    tags: tuple[str, ...] = ()
    summary: str = ""
    related: tuple[str, ...] = ()
    metadata: dict[str, Any] = field(default_factory=dict)
