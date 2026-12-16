"""Protocol adapter for the existing PostgreSQL/Redis full deployment."""

from __future__ import annotations

import asyncio
from typing import Any, Sequence

from .history import history_queries, history_response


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
        if not result[1]:
            await self.wake()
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

    async def get(self, batch_id):
        return await self.pool.fetchrow("""SELECT id,state,attempts,document_id,document_title,document_path,
            document_tags,group_count,group_reason,warning,error,control_error,created_at,active_revision,
            reply_to, jsonb_array_length(image_refs) AS image_count, (audio_ref IS NOT NULL) AS has_audio,
            (video_url <> '') AS has_video
            FROM capture_jobs WHERE id=$1""", batch_id)

    async def list_recent(self, limit: int = 20, state: str | None = None):
        limit = max(1, min(int(limit), 100))
        return await self.pool.fetch("""SELECT id,state,attempts,document_id,document_title,document_path,
            document_tags,group_count,group_reason,warning,error,control_error,created_at FROM capture_jobs
            WHERE ($1::text IS NULL OR state=$1) ORDER BY created_at DESC LIMIT $2""", state, limit)

    async def history(self, query):
        async with self.pool.acquire() as connection, connection.transaction(
                isolation="repeatable_read", readonly=True):
            return history_response(query, {name: await connection.fetch(sql, *params)
                                            for name, sql, params in history_queries(query, postgres=True)})

    async def retry_failed(self, batch_id):
        async with self.pool.acquire() as connection, connection.transaction():
            await _legacy().retain_spool(connection)
            updated = await connection.fetchval("""UPDATE capture_jobs SET state='queued',attempts=0,
                available_at=now(),error=NULL,lease_id=NULL,lease_until=NULL,
                notify_after=NULL,notified_at=NULL,notify_attempts=0
                WHERE id=$1 AND state='failed' AND control_command IS NULL RETURNING id""", batch_id)
        if updated:
            await self.wake()
        return bool(updated)

    async def move(self, batch_id, path, note_index, reply_to):
        updated = await _legacy().move(self.pool, batch_id, path, note_index, reply_to)
        if updated:
            await self.wake()
        return dict(updated) if updated else None

    async def regroup(self, batch_id, command, reply_to):
        updated = await _legacy().regroup(self.pool, batch_id, command, reply_to)
        if updated:
            await self.wake()
        return dict(updated) if updated else None

    async def wake(self):
        if self.redis is not None:
            try:
                async with asyncio.timeout(0.25):
                    await _legacy().wake(self.redis)
            except TimeoutError:
                pass  # A committed job is still picked up by database polling.


async def connect():
    return await _legacy().connect()


async def initialize(pool):
    return await _legacy().initialize(pool)
