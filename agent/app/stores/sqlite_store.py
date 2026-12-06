"""SQLite WAL implementation for the zero-dependency Lite route."""

from __future__ import annotations

import asyncio
import json
import sqlite3
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Sequence
from uuid import uuid4

from .base import AssetSpool, InMemoryWakeupBus


SCHEMA = """
CREATE TABLE IF NOT EXISTS capture_batches (
    id TEXT PRIMARY KEY,
    digest TEXT NOT NULL UNIQUE,
    original_text TEXT NOT NULL DEFAULT '',
    video_url TEXT NOT NULL DEFAULT '',
    reply_to TEXT NOT NULL DEFAULT '',
    image_refs TEXT NOT NULL DEFAULT '[]',
    state TEXT NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','running','succeeded','failed')),
    attempts INTEGER NOT NULL DEFAULT 0,
    available_at REAL NOT NULL,
    lease_until REAL,
    lease_id TEXT,
    document_id TEXT,
    document_title TEXT,
    document_path TEXT,
    document_tags TEXT NOT NULL DEFAULT '[]',
    group_count INTEGER NOT NULL DEFAULT 1,
    group_reason TEXT,
    control_command TEXT,
    control_path TEXT,
    control_requested_at REAL,
    warning TEXT,
    error TEXT,
    notify_attempts INTEGER NOT NULL DEFAULT 0,
    notify_after REAL,
    notified_at REAL,
    created_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS capture_work_idx ON capture_batches (available_at, created_at)
    WHERE state IN ('queued', 'running');
CREATE INDEX IF NOT EXISTS capture_notify_idx ON capture_batches (notify_after)
    WHERE notify_after IS NOT NULL AND notified_at IS NULL;
CREATE TABLE IF NOT EXISTS capture_notes (
    id TEXT PRIMARY KEY,
    batch_id TEXT NOT NULL REFERENCES capture_batches(id) ON DELETE CASCADE,
    note_key TEXT NOT NULL,
    document_id TEXT,
    title TEXT,
    state TEXT NOT NULL DEFAULT 'pending',
    UNIQUE(batch_id, note_key)
);
"""


class SQLiteJobStore:
    """A small transactional store whose database contains metadata only."""

    def __init__(self, path: str | Path, *, spool: AssetSpool | None = None,
                 lease_seconds: int = 31 * 60):
        self.path = Path(path).expanduser()
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.spool = spool or AssetSpool(self.path.parent / "spool")
        self.lease_seconds = lease_seconds
        self.wakeup = InMemoryWakeupBus()
        self._connection: sqlite3.Connection | None = None
        self._lock = asyncio.Lock()

    def _open(self) -> sqlite3.Connection:
        if self._connection is None:
            self._connection = sqlite3.connect(self.path, check_same_thread=False,
                                               isolation_level=None)
            self._connection.row_factory = sqlite3.Row
            self._connection.execute("PRAGMA journal_mode=WAL")
            self._connection.execute("PRAGMA foreign_keys=ON")
            self._connection.executescript(SCHEMA)
            columns = {row[1] for row in self._connection.execute("PRAGMA table_info(capture_batches)")}
            migrations = {
                "document_title": "ALTER TABLE capture_batches ADD COLUMN document_title TEXT",
                "document_path": "ALTER TABLE capture_batches ADD COLUMN document_path TEXT",
                "document_tags": "ALTER TABLE capture_batches ADD COLUMN document_tags TEXT NOT NULL DEFAULT '[]'",
                "group_count": "ALTER TABLE capture_batches ADD COLUMN group_count INTEGER NOT NULL DEFAULT 1",
                "group_reason": "ALTER TABLE capture_batches ADD COLUMN group_reason TEXT",
                "control_command": "ALTER TABLE capture_batches ADD COLUMN control_command TEXT",
                "control_path": "ALTER TABLE capture_batches ADD COLUMN control_path TEXT",
                "control_requested_at": "ALTER TABLE capture_batches ADD COLUMN control_requested_at REAL",
            }
            for name, statement in migrations.items():
                if name not in columns:
                    self._connection.execute(statement)
            self._connection.execute("UPDATE capture_batches SET state='queued' WHERE state IS NULL")
            self._connection.execute("UPDATE capture_batches SET attempts=0 WHERE attempts IS NULL")
        return self._connection

    async def initialize(self) -> None:
        async with self._lock:
            await asyncio.to_thread(self._open)

    async def close(self) -> None:
        async with self._lock:
            if self._connection is not None:
                await asyncio.to_thread(self._connection.close)
                self._connection = None

    @staticmethod
    def _capture(capture: Sequence[Any]) -> tuple[str, str, str, list[bytes], str]:
        if len(capture) != 5:
            raise ValueError("capture must contain text, url, reply_to, images, digest")
        text, url, reply_to, images, digest = capture
        return str(text or ""), str(url or ""), str(reply_to or ""), list(images or []), str(digest)

    def _submit_sync(self, capture: Sequence[Any]) -> tuple[dict[str, Any], bool]:
        conn = self._open()
        text, url, reply_to, images, digest = self._capture(capture)
        refs = [self.spool.put(image, suffix=".bin").digest for image in images]
        now = time.time()
        job_id = str(uuid4())
        conn.execute("BEGIN IMMEDIATE")
        try:
            row = conn.execute("SELECT id,state FROM capture_batches WHERE digest=?", (digest,)).fetchone()
            if row:
                conn.execute("COMMIT")
                return dict(row), True
            conn.execute(
                """INSERT INTO capture_batches
                   (id,digest,original_text,video_url,reply_to,image_refs,state,attempts,
                    available_at,notify_attempts,created_at)
                   VALUES (?,?,?,?,?,?, 'queued', 0, ?, 0, ?)""",
                (job_id, digest, text, url, reply_to, json.dumps(refs), now, now),
            )
            conn.execute("COMMIT")
        except Exception:
            conn.execute("ROLLBACK")
            raise
        return {"id": job_id, "state": "queued"}, False

    async def submit(self, capture: Sequence[Any]) -> tuple[dict[str, Any], bool]:
        async with self._lock:
            result = await asyncio.to_thread(self._submit_sync, capture)
        if not result[1]:
            await self.wakeup.wake()
        return result

    @staticmethod
    def _row(row: sqlite3.Row) -> dict[str, Any]:
        result = dict(row)
        result["images"] = result.pop("image_refs", "[]")
        try:
            result["images"] = json.loads(result["images"])
        except (TypeError, json.JSONDecodeError):
            result["images"] = []
        result["created_at"] = datetime.fromtimestamp(result["created_at"], timezone.utc)
        return result

    def _claim_sync(self) -> dict[str, Any] | None:
        conn = self._open()
        now = time.time()
        conn.execute("BEGIN IMMEDIATE")
        try:
            conn.execute("""UPDATE capture_batches SET state='failed', error='lease_expired',
                          lease_id=NULL, lease_until=NULL,
                          notify_after=CASE WHEN reply_to<>'' THEN ? END
                          WHERE state='running' AND lease_until<=? AND attempts>=3""", (now, now))
            row = conn.execute("""SELECT * FROM capture_batches WHERE
                (state='queued' AND available_at<=?) OR
                (state='running' AND lease_until<=? AND attempts<3)
                ORDER BY created_at LIMIT 1""", (now, now)).fetchone()
            if row is None:
                conn.execute("COMMIT")
                return None
            lease_id = str(uuid4())
            conn.execute("""UPDATE capture_batches SET state='running', attempts=attempts+1,
                lease_until=?, lease_id=? WHERE id=?""", (now + self.lease_seconds, lease_id, row["id"]))
            updated = conn.execute("SELECT * FROM capture_batches WHERE id=?", (row["id"],)).fetchone()
            conn.execute("COMMIT")
            return self._row(updated)
        except Exception:
            conn.execute("ROLLBACK")
            raise

    async def claim(self) -> dict[str, Any] | None:
        async with self._lock:
            return await asyncio.to_thread(self._claim_sync)

    def _finish_sync(self, job: dict[str, Any], document: str | None,
                     warning: str | None, error: str | None, retry: bool,
                     title: str | None, path: str | None, tags: Sequence[str] | None,
                     group_count: int, group_reason: str | None) -> None:
        conn = self._open()
        current = conn.execute("SELECT attempts FROM capture_batches WHERE id=? AND lease_id=?",
                               (str(job["id"]), str(job["lease_id"]))).fetchone()
        if current is None:
            return
        attempts = int(current["attempts"])
        state = "succeeded" if error is None else ("queued" if retry and attempts < 3 else "failed")
        notify_after = time.time() if state in {"succeeded", "failed"} and job.get("reply_to") else None
        conn.execute("""UPDATE capture_batches SET state=?,document_id=?,document_title=?,document_path=?,
            document_tags=?,group_count=?,group_reason=?,warning=?,error=?,lease_until=NULL,lease_id=NULL,
            available_at=?,notify_after=? WHERE id=? AND lease_id=?""",
                     (state, document, title, path, json.dumps(list(tags or ())), group_count, group_reason,
                      warning, error, time.time() + attempts * 30, notify_after,
                      str(job["id"]), str(job["lease_id"])))

    async def finish(self, job: dict[str, Any], *, document: str | None = None,
                     warning: str | None = None, error: str | None = None,
                     retry: bool = True, title: str | None = None,
                     path: str | None = None, tags: Sequence[str] | None = None,
                     group_count: int = 1, group_reason: str | None = None) -> None:
        async with self._lock:
            await asyncio.to_thread(self._finish_sync, job, document, warning, error, retry,
                                    title, path, tags, group_count, group_reason)

    def _notice_sync(self) -> dict[str, Any] | None:
        conn = self._open()
        now = time.time()
        row = conn.execute("""SELECT * FROM capture_batches WHERE notified_at IS NULL
            AND notify_after IS NOT NULL AND notify_after<=? AND notify_attempts<5
            ORDER BY notify_after LIMIT 1""", (now,)).fetchone()
        if row is None:
            return None
        conn.execute("""UPDATE capture_batches SET notify_attempts=notify_attempts+1,
            notify_after=? WHERE id=?""", (now + 120, row["id"]))
        return {"id": row["id"], "state": row["state"], "reply_to": row["reply_to"],
                "warning": row["warning"], "document_title": row["document_title"],
                "document_path": row["document_path"], "document_tags": row["document_tags"],
                "group_count": row["group_count"], "group_reason": row["group_reason"]}

    async def claim_notice(self) -> dict[str, Any] | None:
        async with self._lock:
            return await asyncio.to_thread(self._notice_sync)

    def _get_sync(self, job_id: str) -> dict[str, Any] | None:
        row = self._open().execute("SELECT * FROM capture_batches WHERE id=?", (str(job_id),)).fetchone()
        return self._row(row) if row else None

    async def get(self, job_id: str) -> dict[str, Any] | None:
        async with self._lock:
            return await asyncio.to_thread(self._get_sync, job_id)

    def _recent_sync(self, limit: int) -> list[dict[str, Any]]:
        rows = self._open().execute("""SELECT id,state,document_id,document_title,document_path,
            document_tags,group_count,warning,error,created_at FROM capture_batches
            ORDER BY created_at DESC LIMIT ?""", (limit,)).fetchall()
        return [dict(row) for row in rows]

    async def list_recent(self, limit: int = 20) -> list[dict[str, Any]]:
        limit = max(1, min(int(limit), 100))
        async with self._lock:
            return await asyncio.to_thread(self._recent_sync, limit)

    def _command_sync(self, job_id: str, command_name: str, path: str | None):
        if command_name not in {"split", "merge", "move"}:
            raise ValueError("unsupported command")
        conn = self._open()
        row = conn.execute("""UPDATE capture_batches SET control_command=?,control_path=?,
            control_requested_at=?,state=CASE WHEN state='succeeded' THEN 'queued' ELSE state END,
            available_at=? WHERE id=? AND state IN ('queued','running','succeeded')""",
                           (command_name, path, time.time(), time.time(), str(job_id)))
        if not row.rowcount:
            return None
        return conn.execute("SELECT id,state,reply_to FROM capture_batches WHERE id=?", (str(job_id),)).fetchone()

    async def command(self, job_id: str, command_name: str, path: str | None = None):
        async with self._lock:
            row = await asyncio.to_thread(self._command_sync, job_id, command_name, path)
        if row:
            await self.wakeup.wake()
        return dict(row) if row else None


SQLiteStore = SQLiteJobStore


async def connect(path: str | Path = "data/agent/agent.sqlite3", **kwargs) -> SQLiteJobStore:
    store = SQLiteJobStore(path, **kwargs)
    await store.initialize()
    return store
