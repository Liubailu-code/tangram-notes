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

from ..core.aggregator import append_text, available_at, fits_batch
from ..core.revisions import note_key, output_revision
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
    control_note INTEGER,
    control_error TEXT,
    active_revision TEXT NOT NULL DEFAULT '',
    control_revision TEXT,
    warning TEXT,
    error TEXT,
    notify_attempts INTEGER NOT NULL DEFAULT 0,
    notify_after REAL,
    notified_at REAL,
    image_batch INTEGER NOT NULL DEFAULT 0,
    created_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS capture_work_idx ON capture_batches (available_at, created_at)
    WHERE state IN ('queued', 'running');
CREATE INDEX IF NOT EXISTS capture_notify_idx ON capture_batches (notify_after)
    WHERE notify_after IS NOT NULL AND notified_at IS NULL;
CREATE TABLE IF NOT EXISTS capture_receipts (
    digest TEXT PRIMARY KEY,
    batch_id TEXT NOT NULL REFERENCES capture_batches(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS capture_notes (
    id TEXT PRIMARY KEY,
    batch_id TEXT NOT NULL REFERENCES capture_batches(id) ON DELETE CASCADE,
    note_key TEXT NOT NULL,
    document_id TEXT,
    title TEXT,
    image_indexes TEXT NOT NULL DEFAULT '[]',
    path TEXT,
    tags TEXT NOT NULL DEFAULT '[]',
    warning TEXT,
    revision TEXT NOT NULL DEFAULT '',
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
                "control_note": "ALTER TABLE capture_batches ADD COLUMN control_note INTEGER",
                "control_error": "ALTER TABLE capture_batches ADD COLUMN control_error TEXT",
                "active_revision": "ALTER TABLE capture_batches ADD COLUMN active_revision TEXT NOT NULL DEFAULT ''",
                "control_revision": "ALTER TABLE capture_batches ADD COLUMN control_revision TEXT",
                "image_batch": "ALTER TABLE capture_batches ADD COLUMN image_batch INTEGER NOT NULL DEFAULT 0",
            }
            for name, statement in migrations.items():
                if name not in columns:
                    self._connection.execute(statement)
            note_columns = {row[1] for row in self._connection.execute("PRAGMA table_info(capture_notes)")}
            for name, definition in (("image_indexes", "TEXT NOT NULL DEFAULT '[]'"), ("path", "TEXT"),
                                     ("tags", "TEXT NOT NULL DEFAULT '[]'"), ("warning", "TEXT"),
                                     ("revision", "TEXT NOT NULL DEFAULT ''")):
                if name not in note_columns:
                    self._connection.execute(f"ALTER TABLE capture_notes ADD COLUMN {name} {definition}")
            self._connection.execute("UPDATE capture_batches SET state='queued' WHERE state IS NULL")
            self._connection.execute("UPDATE capture_batches SET attempts=0 WHERE attempts IS NULL")
            self._connection.execute("""CREATE INDEX IF NOT EXISTS capture_image_window_idx
                ON capture_batches (reply_to, created_at DESC)
                WHERE image_batch=1 AND state='queued' AND attempts=0""")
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
        conn.execute("BEGIN IMMEDIATE")
        try:
            result = self._submit_transaction(conn, text, url, reply_to, images, digest)
            conn.execute("COMMIT")
            return result
        except Exception:
            conn.execute("ROLLBACK")
            raise

    def _submit_transaction(self, conn, text, url, reply_to, images, digest):
        row = conn.execute("""SELECT id,state FROM capture_batches WHERE digest=?
            UNION ALL SELECT b.id,b.state FROM capture_receipts r
            JOIN capture_batches b ON b.id=r.batch_id WHERE r.digest=? LIMIT 1""", (digest, digest)).fetchone()
        if row:
            return dict(row), True

        refs = [self.spool.put(image).digest for image in images]
        now = time.time()
        image_batch = bool(reply_to and not url and refs)
        if reply_to and not url:
            pending = conn.execute("""SELECT id,original_text,image_refs,created_at FROM capture_batches
                WHERE reply_to=? AND image_batch=1 AND state='queued' AND attempts=0
                AND control_command IS NULL AND available_at>?
                ORDER BY created_at DESC LIMIT 1""", (reply_to, now)).fetchone()
            if pending:
                combined = append_text(pending["original_text"], text)
                combined_refs = json.loads(pending["image_refs"]) + refs
                if fits_batch(combined, len(combined_refs)):
                    job_id = pending["id"]
                    conn.execute("""UPDATE capture_batches SET original_text=?,image_refs=?,available_at=?
                        WHERE id=?""", (combined, json.dumps(combined_refs),
                                        available_at(now, pending["created_at"]), job_id))
                    conn.execute("INSERT INTO capture_receipts VALUES (?,?)", (digest, job_id))
                    return {"id": job_id, "state": "queued", "batched": True}, False
                if image_batch:
                    conn.execute("UPDATE capture_batches SET available_at=? WHERE id=?", (now, pending["id"]))

        job_id = str(uuid4())
        conn.execute(
            """INSERT INTO capture_batches
               (id,digest,original_text,video_url,reply_to,image_refs,state,attempts,
                available_at,notify_attempts,image_batch,created_at)
               VALUES (?,?,?,?,?,?, 'queued', 0, ?, 0, ?, ?)""",
            (job_id, digest, text, url, reply_to, json.dumps(refs),
             available_at(now, now) if image_batch else now, image_batch, now),
        )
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
            conn.execute("""UPDATE capture_batches SET
                          state=CASE WHEN control_command IS NOT NULL THEN 'succeeded' ELSE 'failed' END,
                          error=CASE WHEN control_command IS NOT NULL THEN error ELSE 'lease_expired' END,
                          control_error=CASE WHEN control_command IS NOT NULL THEN 'lease_expired' ELSE control_error END,
                          control_command=NULL, lease_id=NULL, lease_until=NULL,
                          notify_after=CASE WHEN control_command IS NULL AND reply_to<>'' THEN ?
                                            ELSE notify_after END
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

    def _list_notes_sync(self, batch_id, revision):
        return [dict(row) for row in self._open().execute(
            "SELECT * FROM capture_notes WHERE batch_id=? AND revision=? ORDER BY note_key", (str(batch_id), revision))]

    async def list_notes(self, batch_id, revision=""):
        async with self._lock:
            return await asyncio.to_thread(self._list_notes_sync, batch_id, revision)

    def _save_plan_sync(self, job, groups):
        conn = self._open()
        # Hold the write lock while checking the lease and saving the entire plan.
        conn.execute("BEGIN IMMEDIATE")
        try:
            active = conn.execute("SELECT 1 FROM capture_batches WHERE id=? AND lease_id=? AND lease_until>?",
                                  (job["id"], job["lease_id"], time.time())).fetchone()
            if active:
                revision = output_revision(job)
                conn.executemany("""INSERT INTO capture_notes (batch_id,id,note_key,image_indexes,revision)
                    VALUES (?,?,?,?,?) ON CONFLICT(batch_id,note_key) DO NOTHING""",
                                 [(job["id"], str(note_id), note_key(revision, i), json.dumps(indexes), revision)
                                  for i, (note_id, indexes) in enumerate(groups)])
            conn.execute("COMMIT")
            return bool(active)
        except Exception:
            conn.execute("ROLLBACK")
            raise

    async def save_plan(self, job, groups):
        async with self._lock:
            return await asyncio.to_thread(self._save_plan_sync, job, groups)

    def _save_note_sync(self, job, note_id, title, path, tags, warning, document):
        result = self._open().execute("""UPDATE capture_notes
            SET title=?,path=?,tags=?,warning=?,document_id=?,state=?
            WHERE batch_id=? AND id=? AND state='pending' AND EXISTS (
                SELECT 1 FROM capture_batches WHERE id=? AND lease_id=? AND lease_until>?)""",
            (title, path, json.dumps(list(tags)), warning, document, "succeeded" if document else "pending",
             job["id"], str(note_id), job["id"], job["lease_id"], time.time()))
        return result.rowcount == 1

    async def save_note(self, job, note_id, *, title, path, tags, warning, document=None):
        async with self._lock:
            return await asyncio.to_thread(self._save_note_sync, job, note_id, title, path, tags, warning, document)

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
            AND state IN ('succeeded','failed')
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

    def _mark_notified_sync(self, job_id: str) -> None:
        self._open().execute("UPDATE capture_batches SET notified_at=? WHERE id=?", (time.time(), job_id))

    async def mark_notified(self, job_id: str) -> None:
        async with self._lock:
            await asyncio.to_thread(self._mark_notified_sync, job_id)

    def _get_sync(self, job_id: str) -> dict[str, Any] | None:
        row = self._open().execute("SELECT * FROM capture_batches WHERE id=?", (str(job_id),)).fetchone()
        return self._row(row) if row else None

    async def get(self, job_id: str) -> dict[str, Any] | None:
        async with self._lock:
            return await asyncio.to_thread(self._get_sync, job_id)

    def _recent_sync(self, limit: int, state: str | None) -> list[dict[str, Any]]:
        rows = self._open().execute("""SELECT id,state,attempts,document_id,document_title,document_path,
            document_tags,group_count,group_reason,warning,error,control_error,created_at FROM capture_batches
            WHERE (?1 IS NULL OR state=?1) ORDER BY created_at DESC LIMIT ?2""", (state, limit)).fetchall()
        return [dict(row) for row in rows]

    async def list_recent(self, limit: int = 20, state: str | None = None) -> list[dict[str, Any]]:
        limit = max(1, min(int(limit), 100))
        async with self._lock:
            return await asyncio.to_thread(self._recent_sync, limit, state)

    def _retry_failed_sync(self, batch_id):
        return self._open().execute("""UPDATE capture_batches SET state='queued',attempts=0,
            available_at=?,error=NULL,lease_id=NULL,lease_until=NULL,notify_after=NULL
            WHERE id=? AND state='failed' AND control_command IS NULL""", (time.time(), str(batch_id))).rowcount == 1

    async def retry_failed(self, batch_id):
        async with self._lock:
            updated = await asyncio.to_thread(self._retry_failed_sync, batch_id)
        if updated:
            await self.wakeup.wake()
        return updated

    def _move_sync(self, job_id, path, note_index, reply_to):
        now = time.time()
        return self._open().execute("""UPDATE capture_batches
            SET control_command='move', control_path=?, control_note=?2, control_error=NULL, control_revision=NULL,
                control_requested_at=?3, state='queued', attempts=0, available_at=?3
            WHERE id=?4 AND reply_to=?5 AND state='succeeded' AND document_id IS NOT NULL
              AND (group_count=1 AND COALESCE(?2,1)=1 OR group_count>1 AND ?2 BETWEEN 1 AND group_count)
            RETURNING id,state""", (path, note_index, now, str(job_id), reply_to)).fetchone()

    async def move(self, job_id, path, note_index, reply_to):
        async with self._lock:
            row = await asyncio.to_thread(self._move_sync, job_id, path, note_index, reply_to)
        if row:
            await self.wakeup.wake()
        return dict(row) if row else None

    def _regroup_sync(self, job_id, command, reply_to):
        now = time.time()
        return self._open().execute("""UPDATE capture_batches
            SET control_command=?1, control_revision=?2, control_error=NULL,
                control_note=NULL, control_path=NULL, control_requested_at=?3,
                state='queued', attempts=0, available_at=?3
            WHERE id=?4 AND reply_to=?5 AND state='succeeded' AND document_id IS NOT NULL
              AND created_at>?6 AND video_url='' AND json_array_length(image_refs)>=2
              AND (?1='split' AND group_count<json_array_length(image_refs) OR ?1='merge' AND group_count>1)
            RETURNING id,state""", (command, uuid4().hex, now, str(job_id), reply_to, now - 48 * 3600)).fetchone()

    async def regroup(self, job_id, command, reply_to):
        async with self._lock:
            row = await asyncio.to_thread(self._regroup_sync, job_id, command, reply_to)
        if row:
            await self.wakeup.wake()
        return dict(row) if row else None

    def _finish_move_sync(self, job, document, error, retry):
        conn = self._open()
        index = job["control_note"] or 1
        pending = error is not None and retry and job["attempts"] < 3
        conn.execute("BEGIN IMMEDIATE")
        try:
            now = time.time()
            active = conn.execute("SELECT 1 FROM capture_batches WHERE id=? AND lease_id=? AND lease_until>?",
                                  (job["id"], job["lease_id"], now)).fetchone()
            if active:
                if error is None:
                    conn.execute("""UPDATE capture_notes SET document_id=?,path=?
                        WHERE batch_id=? AND note_key=? AND state='succeeded'""",
                                 (document, job["control_path"], job["id"],
                                  note_key(job["active_revision"], index - 1)))
                primary = error is None and index == 1
                conn.execute("""UPDATE capture_batches SET state=?,control_command=?,control_error=?,
                    document_id=CASE WHEN ?4 THEN ?5 ELSE document_id END,
                    document_path=CASE WHEN ?4 THEN control_path ELSE document_path END,
                    lease_id=NULL,lease_until=NULL,available_at=? WHERE id=? AND lease_id=?""",
                             ("queued" if pending else "succeeded", "move" if pending else None, error,
                              primary, document, now + job["attempts"] * 30, job["id"], job["lease_id"]))
            conn.execute("COMMIT")
        except Exception:
            conn.execute("ROLLBACK")
            raise

    async def finish_move(self, job, *, document=None, error=None, retry=True):
        async with self._lock:
            await asyncio.to_thread(self._finish_move_sync, job, document, error, retry)

    def _finish_regroup_sync(self, job, document, warning, error, retry):
        now = time.time()
        pending = error is not None and retry and job["attempts"] < 3
        self._open().execute("""UPDATE capture_batches SET
            state=?1,control_command=CASE WHEN ?2 THEN control_command END,control_error=?3,
            active_revision=CASE WHEN ?4 THEN control_revision ELSE active_revision END,
            document_id=CASE WHEN ?4 THEN ?5 ELSE document_id END,
            document_title=CASE WHEN ?4 THEN ?6 ELSE document_title END,
            document_path=CASE WHEN ?4 THEN ?7 ELSE document_path END,
            document_tags=CASE WHEN ?4 THEN ?8 ELSE document_tags END,
            group_count=CASE WHEN ?4 THEN ?9 ELSE group_count END,
            group_reason=CASE WHEN ?4 THEN ?10 ELSE group_reason END,
            warning=CASE WHEN ?4 THEN ?11 ELSE warning END, lease_id=NULL, lease_until=NULL, available_at=?12
            WHERE id=?13 AND lease_id=?14 AND lease_until>?15""",
            ("queued" if pending else "succeeded", pending, error, error is None, document,
             job.get("note_title"), job.get("note_path"), json.dumps(list(job.get("note_tags", ()))),
             job["group_count"], job["group_reason"], warning, now + job["attempts"] * 30,
             job["id"], job["lease_id"], now))

    async def finish_regroup(self, job, *, document=None, warning=None, error=None, retry=True):
        async with self._lock:
            await asyncio.to_thread(self._finish_regroup_sync, job, document, warning, error, retry)


SQLiteStore = SQLiteJobStore


async def connect(path: str | Path = "data/agent/agent.sqlite3", **kwargs) -> SQLiteJobStore:
    store = SQLiteJobStore(path, **kwargs)
    await store.initialize()
    return store
