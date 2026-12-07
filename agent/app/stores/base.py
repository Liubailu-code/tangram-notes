"""Contracts shared by the Lite and Full state backends.

The contracts intentionally deal in plain dictionaries so the existing HTTP
and worker code can adopt them without a large model migration.
"""

from __future__ import annotations

import asyncio
import hashlib
import os
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Protocol, Sequence
from uuid import UUID, uuid4


@dataclass(frozen=True)
class AssetRef:
    """A durable reference to an asset kept outside the state database."""

    digest: str
    path: Path
    size: int


class AssetSpool:
    """Content-addressed local asset storage with conservative TTL cleanup."""

    def __init__(self, root: str | os.PathLike[str], ttl_seconds: int = 48 * 3600):
        if ttl_seconds < 0:
            raise ValueError("ttl_seconds must be non-negative")
        self.root = Path(root).expanduser().resolve()
        self.ttl_seconds = ttl_seconds
        self.root.mkdir(parents=True, exist_ok=True)

    def _safe_path(self, digest: str, suffix: str = ".bin") -> Path:
        if len(digest) != 64 or any(char not in "0123456789abcdef" for char in digest):
            raise ValueError("invalid asset digest")
        suffix = suffix if suffix.startswith(".") else f".{suffix}"
        path = (self.root / f"{digest}{suffix}").resolve()
        if path.parent != self.root:
            raise ValueError("asset path escaped spool")
        return path

    def put(self, data: bytes, *, suffix: str = ".bin") -> AssetRef:
        if not isinstance(data, bytes):
            raise TypeError("asset data must be bytes")
        digest = hashlib.sha256(data).hexdigest()
        target = self._safe_path(digest, suffix)
        try:
            os.utime(target, None)
        except FileNotFoundError:
            temporary = target.with_name(f".{target.name}.{uuid4().hex}.tmp")
            try:
                temporary.write_bytes(data)
                os.replace(temporary, target)
            finally:
                temporary.unlink(missing_ok=True)
        return AssetRef(digest=digest, path=target, size=len(data))

    def get(self, digest: str, *, suffix: str = ".bin") -> bytes | None:
        path = self._safe_path(digest, suffix)
        try:
            return path.read_bytes()
        except FileNotFoundError:
            return None

    def cleanup(self, *, now: float | None = None) -> int:
        """Remove expired spool files and return the number removed."""
        cutoff = (time.time() if now is None else now) - self.ttl_seconds
        removed = 0
        for path in self.root.iterdir():
            if not path.is_file() or path.name.startswith("."):
                continue
            try:
                if path.stat().st_mtime < cutoff:
                    path.unlink()
                    removed += 1
            except FileNotFoundError:
                continue
        return removed


class JobStore(Protocol):
    """Minimal async state machine used by both deployment routes."""

    async def submit(self, capture: Sequence[Any]) -> tuple[dict[str, Any], bool]: ...

    async def claim(self) -> dict[str, Any] | None: ...

    async def finish(self, job: dict[str, Any], *, document: str | None = None,
                     warning: str | None = None, error: str | None = None,
                     retry: bool = True) -> None: ...

    async def claim_notice(self) -> dict[str, Any] | None: ...


class WakeupBus(Protocol):
    async def wake(self) -> None: ...

    async def wait(self, timeout: float | None = None) -> None: ...


class InMemoryWakeupBus:
    """Process-local wakeup bus used by Lite mode."""

    def __init__(self):
        self._event = asyncio.Event()

    async def wake(self) -> None:
        self._event.set()

    async def wait(self, timeout: float | None = None) -> None:
        try:
            if timeout is None:
                await self._event.wait()
            else:
                await asyncio.wait_for(self._event.wait(), timeout)
        except asyncio.TimeoutError:
            return
        finally:
            self._event.clear()


def as_uuid(value: str | UUID) -> UUID:
    return value if isinstance(value, UUID) else UUID(str(value))
