"""Contracts shared by the Lite and Full state backends.

The contracts intentionally deal in plain dictionaries so the existing HTTP
and worker code can adopt them without a large model migration.
"""

from __future__ import annotations

import asyncio
import hashlib
import os
import re
import stat
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Protocol, Sequence
from uuid import UUID, uuid4


ASSET_SWEEP_INTERVAL = 60
_ASSET_FILE = re.compile(r"([0-9a-f]{64})\.bin")
_TEMP_FILE = re.compile(r"\.[0-9a-f]{64}\.bin\.[0-9a-f]{32}\.tmp")


async def run_locked_thread(operation, *args, **kwargs):
    """Keep the caller's lock until the blocking transaction or sweep has finished."""
    task = asyncio.create_task(asyncio.to_thread(operation, *args, **kwargs))
    try:
        return await asyncio.shield(task)
    except asyncio.CancelledError:
        await asyncio.gather(task, return_exceptions=True)
        raise


run_asset_sweep = run_locked_thread


@dataclass(frozen=True)
class AssetRef:
    """A durable reference to an asset kept outside the state database."""

    digest: str
    path: Path
    size: int


@dataclass(frozen=True)
class AssetSweep:
    stale: set[str]
    changed: list[AssetRef]
    files_removed: int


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

    async def load_assets(self, job: dict, image_refs: list[str]) -> None:
        """Resolve a claimed job without letting a single bad file stop the queue."""
        if not isinstance(image_refs, list):
            job["asset_error"] = "invalid_asset_reference"
            return
        try:
            job["images"] = (await asyncio.to_thread(lambda: [self.get(ref) for ref in image_refs])
                             if image_refs else [])
            if job.get("audio_ref"):
                job["audio"] = await asyncio.to_thread(self.get, job["audio_ref"])
        except (TypeError, ValueError):
            job["asset_error"] = "invalid_asset_reference"
        except (OSError, RuntimeError):
            job["asset_error"] = "asset_read_error"

    def reconcile(self, protected: set[str], catalog: dict[str, tuple[str, int]],
                  *, now: float | None = None) -> AssetSweep:
        """Sweep known spool files and compare surviving files with the catalog."""
        now = time.time() if now is None else now
        cutoff = now - self.ttl_seconds
        temp_cutoff = now - max(self.ttl_seconds, 3600)
        seen: set[str] = set()
        changed = []
        files_removed = 0
        for path in self.root.iterdir():
            asset = _ASSET_FILE.fullmatch(path.name)
            if not asset and not _TEMP_FILE.fullmatch(path.name):
                continue
            try:
                info = path.lstat()
                if not stat.S_ISREG(info.st_mode):
                    continue
                digest = asset[1] if asset else None
                expiry = cutoff if digest else temp_cutoff
                if info.st_mtime < expiry and digest not in protected:
                    path.unlink()
                    files_removed += 1
                elif digest:
                    seen.add(digest)
                    if catalog.get(digest) != (str(path), info.st_size):
                        changed.append(AssetRef(digest, path, info.st_size))
            except FileNotFoundError:
                continue
        return AssetSweep(catalog.keys() - seen, changed, files_removed)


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
