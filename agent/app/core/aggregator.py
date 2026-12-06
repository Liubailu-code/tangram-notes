"""Session debounce helper shared by IM adapters and HTTP clients."""

from __future__ import annotations

import asyncio
from dataclasses import dataclass

from .models import CaptureBatch, RawCaptureItem


@dataclass
class _Pending:
    items: list[RawCaptureItem]
    task: asyncio.Task
    started_at: float


class DebounceAggregator:
    def __init__(self, window_seconds: float = 6, max_wait_seconds: float = 20,
                 max_items: int = 9):
        self.window_seconds = window_seconds
        self.max_wait_seconds = max_wait_seconds
        self.max_items = max_items
        self._pending: dict[str, _Pending] = {}
        self._ready: dict[str, CaptureBatch] = {}
        self._lock = asyncio.Lock()

    async def add(self, item: RawCaptureItem) -> list[CaptureBatch]:
        """Add an item; return completed batches (usually an empty list)."""
        async with self._lock:
            pending = self._pending.get(item.session_key)
            if pending is None:
                pending = _Pending([], asyncio.create_task(self._expire(item.session_key, self.window_seconds)),
                                   asyncio.get_running_loop().time())
                self._pending[item.session_key] = pending
            else:
                pending.task.cancel()
                elapsed = asyncio.get_running_loop().time() - pending.started_at
                delay = min(self.window_seconds, max(0, self.max_wait_seconds - elapsed))
                pending.task = asyncio.create_task(self._expire(item.session_key, delay))
            pending.items.append(item)
            if len(pending.items) >= self.max_items:
                return [self._flush_locked(item.session_key)]
        return []

    async def _expire(self, session_key: str, delay: float) -> None:
        await asyncio.sleep(delay)
        async with self._lock:
            if session_key in self._pending:
                self._ready[session_key] = self._flush_locked(session_key)

    async def flush(self, session_key: str) -> CaptureBatch | None:
        async with self._lock:
            if session_key in self._ready:
                return self._ready.pop(session_key)
            return self._flush_locked(session_key) if session_key in self._pending else None

    def _flush_locked(self, session_key: str) -> CaptureBatch:
        pending = self._pending.pop(session_key)
        if pending.task is not asyncio.current_task():
            pending.task.cancel()
        return CaptureBatch(items=pending.items, session_key=session_key)
