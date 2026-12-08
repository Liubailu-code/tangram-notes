import asyncio
import os
import sqlite3
import time
import unittest
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Event
from unittest.mock import patch
from uuid import uuid4

import asyncpg

from app import store
from app.core.revisions import REGROUP_WINDOW_SECONDS
from app.stores.base import AssetSpool, run_asset_sweep
from app.stores.migrations import migrate_sqlite
from app.stores.sqlite_store import SQLiteJobStore


MIGRATIONS = Path(__file__).resolve().parents[1] / "app" / "migrations"


class AssetSweepTests(unittest.IsolatedAsyncioTestCase):
    async def test_cancelled_sweep_drains_thread_before_releasing_caller(self):
        loop = asyncio.get_running_loop()
        started = asyncio.Event()
        release = Event()
        finished = Event()

        def scan():
            loop.call_soon_threadsafe(started.set)
            if release.wait(timeout=5):
                finished.set()

        task = asyncio.create_task(run_asset_sweep(scan))
        try:
            await asyncio.wait_for(started.wait(), timeout=3)
            task.cancel()
            await asyncio.sleep(0)
            self.assertFalse(task.done())
        finally:
            release.set()
        with self.assertRaises(asyncio.CancelledError):
            await task
        self.assertTrue(finished.is_set())


class SQLiteMaintenanceTests(unittest.IsolatedAsyncioTestCase):
    async def test_upgrade_keeps_existing_batch_and_note_then_reopens(self):
        with TemporaryDirectory() as directory:
            db = Path(directory) / "capture.sqlite3"
            with closing(sqlite3.connect(db)) as connection:
                connection.executescript((MIGRATIONS / "sqlite" / "0001_capture_schema.sql").read_text())
                for name in ("audio_ref", "active_revision", "image_batch"):
                    connection.execute(f"ALTER TABLE capture_batches DROP COLUMN {name}")
                connection.execute("ALTER TABLE capture_notes DROP COLUMN revision")
                connection.execute("""INSERT INTO capture_batches (id,digest,original_text,created_at,available_at)
                    VALUES ('old','fixture','Preserve this',0,0)""")
                connection.execute("""INSERT INTO capture_notes (id,batch_id,note_key,title)
                    VALUES ('note','old','0','Existing title')""")
                connection.commit()
            for _ in range(2):
                jobs = SQLiteJobStore(db)
                try:
                    await jobs.initialize()
                    batch = await jobs.get("old")
                    self.assertEqual(batch["original_text"], "Preserve this")
                    self.assertEqual(batch["active_revision"], "")
                    self.assertEqual((await jobs.list_notes("old"))[0]["title"], "Existing title")
                finally:
                    await jobs.close()
            with closing(sqlite3.connect(db)) as connection:
                self.assertEqual(connection.execute("SELECT version FROM schema_migrations ORDER BY version").fetchall(),
                                 [(1,), (2,)])
                self.assertFalse(connection.execute("PRAGMA foreign_key_check").fetchall())

    def test_failed_migration_rolls_back_schema_and_history(self):
        with TemporaryDirectory() as directory, closing(sqlite3.connect(":memory:", isolation_level=None)) as connection:
            root = Path(directory)
            (root / "sqlite").mkdir()
            (root / "sqlite" / "0001_fixture.sql").write_text(
                "CREATE TABLE first_step (id INTEGER); CREATE INDEX broken ON missing_table(id);",
                encoding="utf-8")
            with patch("app.stores.migrations._MIGRATIONS", root):
                with self.assertRaises(sqlite3.OperationalError):
                    migrate_sqlite(connection)
            self.assertEqual(connection.execute("SELECT name FROM sqlite_master").fetchall(), [])

    async def test_sweep_preserves_active_assets_and_regroup_window(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            spool = AssetSpool(root / "spool", ttl_seconds=1)
            jobs = SQLiteJobStore(root / "capture.sqlite3", spool=spool)
            await jobs.initialize()
            try:
                _, _ = await jobs.submit(("", "", "", [], "voice", b"queued audio"))
                recent, _ = await jobs.submit(("", "", "", [b"first", b"second"], "recent"))
                stale, _ = await jobs.submit(("", "", "", [b"old asset"], "old"))
                now = time.time()
                orphan = spool.put(b"aborted write")
                lost = spool.put(b"lost file")
                with closing(sqlite3.connect(jobs.path)) as connection, connection:
                    connection.execute("UPDATE capture_batches SET state='succeeded' WHERE id=?", (recent["id"],))
                    connection.execute("UPDATE capture_batches SET state='succeeded', created_at=? WHERE id=?",
                                       (now - REGROUP_WINDOW_SECONDS - 60, stale["id"]))
                    connection.execute("DELETE FROM capture_assets WHERE digest=?", (spool.put(b"first").digest,))
                    connection.execute("INSERT INTO capture_assets(digest,spool_path,size_bytes) VALUES (?, ?, ?)",
                                       (lost.digest, str(lost.path), lost.size))
                lost.path.unlink()
                for path in spool.root.iterdir():
                    os.utime(path, (now - 60, now - 60))
                temp = spool.root / f".{orphan.digest}.bin.{uuid4().hex}.tmp"
                temp.touch()
                os.utime(temp, (now - 7200, now - 7200))
                other = spool.root / "unmanaged.txt"
                other.touch()
                self.assertEqual(await jobs.sweep_assets(), 3)
                self.assertFalse(temp.exists())
                self.assertTrue(other.exists())
                with closing(sqlite3.connect(jobs.path)) as connection:
                    assets = connection.execute("SELECT digest FROM capture_assets").fetchall()
                self.assertEqual(len(assets), 3)
                self.assertTrue(all(spool.get(row[0]) is not None for row in assets))
                self.assertFalse(orphan.path.exists())
                self.assertEqual(await jobs.sweep_assets(), 0)
            finally:
                await jobs.close()


@unittest.skipUnless(os.getenv("TEST_POSTGRES") == "1", "requires isolated test PostgreSQL")
class PostgresMaintenanceTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        config = dict(host=os.getenv("POSTGRES_HOST", "postgres"), port=int(os.getenv("POSTGRES_PORT", "5432")),
                      user=os.environ["POSTGRES_USER"], password=os.environ["POSTGRES_PASSWORD"],
                      database=os.environ["POSTGRES_DB"])
        self.admin = await asyncpg.connect(**config)
        self.addAsyncCleanup(self.admin.close)
        schema = f"fixture_{uuid4().hex}"
        await self.admin.execute(f"CREATE SCHEMA {schema}")
        self.addAsyncCleanup(self.admin.execute, f"DROP SCHEMA {schema} CASCADE")
        self.pool = await asyncpg.create_pool(**config, min_size=1, max_size=2,
                                             server_settings={"search_path": schema})
        self.addAsyncCleanup(self.pool.close)

    async def test_upgrade_preserves_legacy_images_and_allows_new_ingest(self):
        await self.pool.execute((MIGRATIONS / "postgres" / "0001_capture_schema.sql").read_text())
        await self.pool.execute("""ALTER TABLE capture_jobs DROP COLUMN image_refs,
                                   ADD COLUMN images bytea[] NOT NULL""")
        job_id = uuid4()
        await self.pool.execute("""INSERT INTO capture_jobs(id,digest,original_text,video_url,reply_to,images)
            VALUES ($1,'legacy','Untouched','','',$2)""", job_id, [b"legacy image"])
        await store.initialize(self.pool)
        await store.initialize(self.pool)
        versions = await self.pool.fetch("SELECT version FROM schema_migrations ORDER BY version")
        self.assertEqual([row["version"] for row in versions], [1, 2])
        job = await store.claim(self.pool)
        self.assertEqual(job["id"], job_id)
        self.assertEqual(job["images"], [b"legacy image"])
        _, duplicate = await store.submit(self.pool, ("new", "", "", [], "new"))
        self.assertFalse(duplicate)

    async def test_sweep_respects_shared_lock_and_repairs_catalog(self):
        await store.initialize(self.pool)
        with TemporaryDirectory() as directory:
            spool = AssetSpool(directory, ttl_seconds=1)
            with patch.object(store, "asset_spool", return_value=spool):
                await store.submit(self.pool, ("", "", "", [b"queued file"], "active"))
            live = spool.put(b"queued file")
            expired = spool.put(b"expired orphan")
            old = time.time() - 60
            os.utime(live.path, (old, old))
            os.utime(expired.path, (old, old))
            await self.pool.execute("DELETE FROM capture_assets WHERE digest=$1", live.digest)
            async with self.pool.acquire() as connection, connection.transaction():
                await store.retain_spool(connection)
                self.assertEqual(await store.sweep_assets(self.pool, spool), 0)
                self.assertTrue(expired.path.exists())
            self.assertEqual(await store.sweep_assets(self.pool, spool), 1)
            self.assertFalse(expired.path.exists())
            self.assertTrue(live.path.exists())
            self.assertEqual(await self.pool.fetchval("SELECT digest FROM capture_assets"), live.digest)
            await self.pool.execute("UPDATE capture_jobs SET state='succeeded'")
            self.assertEqual(await store.sweep_assets(self.pool, spool), 1)
            self.assertEqual(await self.pool.fetchval("SELECT count(*) FROM capture_assets"), 0)
