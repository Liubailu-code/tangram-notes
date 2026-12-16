"""Re-sending failed captures replenishes the spool without initiating a retry."""

import hashlib
import os
import sqlite3
import unittest
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from app import store
from app.core.models import PreparedCapture
from app.stores.base import AssetSpool
from app.stores.postgres_store import PostgresJobStore
from app.stores.sqlite_store import SQLiteJobStore
from postgres_fixture import isolated_pool


class AssetRecoveryCases:
    async def test_retried_message_gets_its_own_completion_notice(self):
        receipt, _ = await self.jobs.submit(("note", "", "qq:FriendMessage:fixture", [], "notice"))
        await self.jobs.finish(await self.jobs.claim(), error="sink_error", retry=False)
        failure = await self.jobs.claim_notice()
        self.assertEqual(failure["state"], "failed")
        await self.mark_notified(receipt["id"])
        self.assertTrue(await self.jobs.retry_failed(receipt["id"]))
        self.assertIsNone(await self.jobs.claim_notice())
        await self.jobs.finish(await self.jobs.claim(), document="note")
        success = await self.jobs.claim_notice()
        self.assertEqual((success["id"], success["state"]), (receipt["id"], "succeeded"))

    async def expire(self):
        for path in self.spool.root.glob("*.bin"):
            os.utime(path, (1, 1))
        await self.sweep()
        self.assertEqual(list(self.spool.root.glob("*.bin")), [])
        self.assertEqual(await self.catalog(), [])

    async def recover(self, batch, capture):
        receipt, duplicate = await self.jobs.submit(capture)
        self.assertTrue(duplicate)
        self.assertEqual(dict(receipt), {"id": batch, "state": "failed"})
        row = await self.jobs.get(batch)
        self.assertEqual((row["state"], row["attempts"], row["error"]), ("failed", 1, "sink_error"))
        self.assertIsNone(await self.jobs.claim())

    async def check_assets(self, *inputs):
        expected = {hashlib.sha256(data).hexdigest(): data for data in inputs}
        rows = await self.catalog()
        self.assertEqual(len(rows), len(expected))
        for digest, path, size in rows:
            self.assertEqual(Path(path), self.spool.root / f"{digest}.bin")
            self.assertEqual(size, len(expected[digest]))
            self.assertEqual(self.spool.get(digest), expected[digest])

    async def test_expired_audio_can_be_retried_after_resubmission(self):
        capture = PreparedCapture("caption", "", "", [], "voice", b"audio")
        receipt, _ = await self.jobs.submit(capture)
        await self.jobs.finish(await self.jobs.claim(), error="sink_error", retry=False)
        await self.expire()
        await self.recover(receipt["id"], capture)
        await self.check_assets(b"audio")
        self.assertTrue(await self.jobs.retry_failed(receipt["id"]))
        job = await self.claim_with_assets()
        self.assertEqual((job["id"], job["audio"]), (receipt["id"], b"audio"))

    async def test_batch_receipts_restore_only_resubmitted_assets(self):
        session = "qq:FriendMessage:fixture"
        first = PreparedCapture("", "", session, [b"first"], "first")
        second = PreparedCapture("", "", session, [b"second", b"third"], "second")
        caption = PreparedCapture("caption", "", session, [], "caption")
        receipt, _ = await self.jobs.submit(first)
        batch = receipt["id"]
        for capture in (second, caption):
            appended, _ = await self.jobs.submit(capture)
            self.assertTrue(appended["batched"])
            self.assertEqual(appended["id"], batch)
        await self.make_due(batch)
        await self.jobs.finish(await self.jobs.claim(), error="sink_error", retry=False)
        await self.expire()
        await self.recover(batch, caption)
        await self.check_assets()
        await self.recover(batch, second)
        await self.check_assets(b"second", b"third")
        await self.recover(batch, first)
        await self.check_assets(b"first", b"second", b"third")
        self.assertTrue(await self.jobs.retry_failed(batch))
        job = await self.claim_with_assets()
        self.assertEqual((job["id"], job["original_text"]), (batch, "caption"))
        self.assertEqual(job["images"], [b"first", b"second", b"third"])

    async def test_archived_duplicate_does_not_restore_expired_media(self):
        capture = PreparedCapture("", "", "", [b"finished"], "finished")
        receipt, _ = await self.jobs.submit(capture)
        await self.jobs.finish(await self.jobs.claim(), document="saved")
        await self.expire()
        repeated, duplicate = await self.jobs.submit(capture)
        self.assertTrue(duplicate)
        self.assertEqual(dict(repeated), {"id": receipt["id"], "state": "succeeded"})
        self.assertEqual(list(self.spool.root.glob("*.bin")), [])
        self.assertEqual(await self.catalog(), [])


class SQLiteAssetRecoveryTests(AssetRecoveryCases, unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        root = Path(self.enterContext(TemporaryDirectory()))
        self.jobs = SQLiteJobStore(root / "recovery.sqlite3")
        self.addAsyncCleanup(self.jobs.close)
        await self.jobs.initialize()
        self.spool = self.jobs.spool
        self.mark_notified = self.jobs.mark_notified
        self.sweep = self.jobs.sweep_assets

    async def make_due(self, batch):
        with closing(sqlite3.connect(self.jobs.path)) as db, db:
            db.execute("UPDATE capture_batches SET available_at=0 WHERE id=?", (batch,))

    async def catalog(self):
        with closing(sqlite3.connect(self.jobs.path)) as db:
            return db.execute("SELECT digest, spool_path, size_bytes FROM capture_assets").fetchall()

    async def claim_with_assets(self):
        job = await self.jobs.claim()
        await self.spool.load_assets(job, job["images"])
        return job


@unittest.skipUnless(os.getenv("TEST_POSTGRES") == "1", "requires isolated test PostgreSQL")
class PostgresAssetRecoveryTests(AssetRecoveryCases, unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        pool = await self.enterAsyncContext(isolated_pool())
        await store.initialize(pool)
        self.jobs = PostgresJobStore(pool)
        self.spool = AssetSpool(self.enterContext(TemporaryDirectory()))
        self.enterContext(patch.object(store, "asset_spool", return_value=self.spool))
        self.claim_with_assets = self.jobs.claim

    async def mark_notified(self, batch):
        await self.jobs.pool.execute("UPDATE capture_jobs SET notified_at=now() WHERE id=$1", batch)

    async def make_due(self, batch):
        await self.jobs.pool.execute("UPDATE capture_jobs SET available_at=now() WHERE id=$1", batch)

    async def sweep(self):
        await store.sweep_assets(self.jobs.pool, self.spool)

    async def catalog(self):
        return await self.jobs.pool.fetch("SELECT digest, spool_path, size_bytes FROM capture_assets")
