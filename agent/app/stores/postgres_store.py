"""Protocol adapter for the existing PostgreSQL/Redis full deployment."""

from __future__ import annotations

from typing import Any, Sequence



def _legacy():
    from .. import store
    return store


class PostgresJobStore:
    """Expose the legacy implementation through the shared ``JobStore`` shape.

    Keeping this adapter thin lets the Full route retain its proven lease and
    notification behavior while Lite uses SQLite without importing asyncpg.
    """

    def __init__(self, pool, redis=None):
        self.pool = pool
        self.redis = redis

    async def submit(self, capture: Sequence[Any]):
        legacy = _legacy()
        result = await legacy.submit(self.pool, capture)
        if not result[1] and self.redis is not None:
            await legacy.wake(self.redis)
        return result

    async def claim(self):
        return await _legacy().claim(self.pool)

    async def finish(self, job, **kwargs):
        return await _legacy().finish(self.pool, job, **kwargs)

    async def claim_notice(self):
        return await _legacy().claim_notice(self.pool)

    async def list_notes(self, batch_id, revision=""):
        return await _legacy().list_notes(self.pool, batch_id, revision)

    async def save_plan(self, job, groups):
        return await _legacy().save_plan(self.pool, job, groups)

    async def save_note(self, job, note_id, **fields):
        return await _legacy().save_note(self.pool, job, note_id, **fields)

    async def list_recent(self, limit: int = 20):
        limit = max(1, min(int(limit), 100))
        return await self.pool.fetch("""SELECT id,state,document_id,document_title,document_path,
            document_tags,group_count,warning,error,created_at FROM capture_jobs
            ORDER BY created_at DESC LIMIT $1""", limit)

    async def wake(self):
        if self.redis is not None:
            await _legacy().wake(self.redis)


async def connect():
    return await _legacy().connect()


async def initialize(pool):
    return await _legacy().initialize(pool)
