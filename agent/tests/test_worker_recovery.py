import asyncio
import os
import sqlite3
import unittest
from contextlib import nullcontext
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Event
from unittest.mock import AsyncMock, Mock, patch

import httpx

from app import store
from app.core.orchestrator import apply_move, process_capture
from app.entrypoints import lite_app
from app.processing import ProcessingError
from app.stores.base import AssetSpool


class LiteWorkerRecoveryTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.root = Path(self.enterContext(TemporaryDirectory()))
        self.vault = self.root / "vault"
        self.config = self.root / "settings.env"
        self.enterContext(patch.dict(os.environ, {
            "CONFIG_FILE": str(self.config),
            "SQLITE_PATH": str(self.root / "capture.sqlite3"),
            "MARKDOWN_VAULT_PATH": str(self.vault),
            "INTERNAL_API_TOKEN": "p" * 40,
        }, clear=True))
        self.runtime = lite_app._LiteRuntime()
        self.enterContext(patch.object(lite_app, "runtime", self.runtime))
        self.api = await self.enterAsyncContext(httpx.AsyncClient(
            transport=httpx.ASGITransport(app=lite_app.app), base_url="http://fixture.test",
            headers={"X-Internal-Token": os.environ["INTERNAL_API_TOKEN"]}))

    async def start(self):
        await self.runtime.start()
        self.addAsyncCleanup(self.runtime.stop)
        async with asyncio.timeout(3):
            while not (self.runtime.notes or self.runtime.notes_config_error):
                await asyncio.sleep(0.01)

    async def submit(self, text):
        response = await self.api.post("/api/v1/ingest", json={"text": text})
        self.assertEqual(response.status_code, 202, response.text)
        return response.json()["id"]

    async def archived(self, batch):
        async with asyncio.timeout(3):
            while True:
                job = await self.runtime.store.get(batch)
                if job["state"] in {"succeeded", "failed"}:
                    self.assertEqual(job["state"], "succeeded", job)
                    return job
                await asyncio.sleep(0.01)

    async def test_save_keeps_inflight_capture_in_previous_vault(self):
        await self.start()
        worker = self.runtime.task
        started = asyncio.Event()
        resume = asyncio.Event()
        process = lite_app.process_capture

        async def pause(job, *args):
            started.set()
            await resume.wait()
            return await process(job, *args)

        new_vault = self.root / "new-vault"
        with patch.object(lite_app, "process_capture", pause):
            first = await self.submit("Already processing")
            await asyncio.wait_for(started.wait(), 3)
            try:
                saved = await self.api.post("/setup/config", json={"vault_path": str(new_vault)})
                self.assertEqual(saved.status_code, 200, saved.text)
                self.assertIs(self.runtime.task, worker)
                second = await self.submit("After saving")
            finally:
                resume.set()
            original, changed = await self.archived(first), await self.archived(second)
        self.assertEqual(original["attempts"], 1)
        self.assertTrue((self.vault / original["document_id"]).is_file())
        self.assertTrue((new_vault / changed["document_id"]).is_file())
        self.assertIn(str(new_vault), self.config.read_text(encoding="utf-8"))

    async def test_invalid_or_unsaved_settings_preserve_running_pipeline(self):
        await self.start()
        original = self.runtime.notes
        self.config.write_text("TZ=UTC\n", encoding="utf-8")
        invalid = (
            {"ai_base_url": "invalid-url", "ai_model": "demo", "ai_api_key": "private-fixture"},
            {"ai_base_url": "https://fixture.invalid", "ai_model": "demo"},
            {"vault_path": str(self.config)},
            {"vault_path": "invalid\x00path"},
            {"note_sink": "joplin", "joplin_api_token": "private-fixture"},
            {"note_sink": "memos", "memos_base_url": "https://fixture.invalid"},
            {"note_sink": "siyuan", "siyuan_base_url": "https://fixture.invalid",
             "siyuan_api_token": "private-fixture", "siyuan_default_notebook_id": "invalid"},
        )
        for payload in invalid:
            with self.subTest(fields=tuple(payload)):
                response = await self.api.post("/setup/config", json=payload)
                self.assertEqual(response.status_code, 422, response.text)
                self.assertNotIn("private-fixture", response.text)
        with patch.object(lite_app, "update_env_file", side_effect=OSError):
            failed = await self.api.post("/setup/config", json={"vault_path": str(self.root / "other")})
            self.assertEqual(failed.status_code, 500)
        self.assertEqual(self.config.read_text(encoding="utf-8"), "TZ=UTC\n")
        self.assertIs(self.runtime.notes, original)
        self.assertEqual(os.environ["MARKDOWN_VAULT_PATH"], str(self.vault))
        self.assertNotIn("AI_API_KEY", os.environ)
        note = await self.archived(await self.submit("Still working"))
        self.assertTrue((self.vault / note["document_id"]).is_file())

    async def test_invalid_startup_resumes_queued_work_after_correction(self):
        os.environ["NOTE_SINK"] = "joplin"
        await self.start()
        self.assertTrue(self.runtime.notes_config_error)
        batch = await self.submit("Recover after configuration")
        self.assertEqual((await self.runtime.store.get(batch))["state"], "queued")
        saved = await self.api.post("/setup/config", json={"note_sink": "markdown_vault",
                                                         "vault_path": str(self.vault)})
        self.assertEqual(saved.status_code, 200)
        self.assertEqual((await self.api.post("/setup/check")).status_code, 200)
        await self.archived(batch)

    async def test_read_only_settings_and_placeholder_token(self):
        os.environ["CONSOLE_SETTINGS_READ_ONLY"] = "1"
        rejected = await self.api.post("/setup/config", json={"vault_path": str(self.vault)})
        self.assertEqual(rejected.status_code, 403)
        self.assertFalse(self.config.exists())
        os.environ["INTERNAL_API_TOKEN"] = "CHANGE_ME"
        self.assertFalse((await self.api.get("/healthz")).json()["configured"])

    async def test_unreadable_asset_retries_without_stopping_worker(self):
        await self.start()
        with patch.object(self.runtime.store.spool, "get", side_effect=PermissionError):
            failed, _ = await self.runtime.store.submit(("", "", "", [b"image"], "unreadable"))
            await self.archived(await self.submit("Continue after unreadable asset"))
        job = await self.runtime.store.get(failed["id"])
        self.assertEqual((job["state"], job["error"]), ("queued", "asset_read_error"))
        self.assertEqual(job["attempts"], 1)
        self.assertIsNone(job["lease_id"])

    async def test_graceful_restart_reclaims_interrupted_work_immediately(self):
        started = asyncio.Event()

        async def pause(*args):
            started.set()
            await asyncio.Event().wait()

        with patch.object(lite_app, "process_capture", pause):
            await self.start()
            job_id = await self.submit("Interrupted by application shutdown")
            await asyncio.wait_for(started.wait(), 3)
            await self.runtime.stop()
        await self.runtime.start()
        completed = await self.archived(job_id)
        self.assertEqual(completed["attempts"], 1)
        self.assertEqual(len(list(self.vault.rglob("*.md"))), 1)

    async def test_cancellation_during_claim_releases_only_owned_lease(self):
        jobs = self.runtime.store
        self.addAsyncCleanup(jobs.close)
        await jobs.initialize()
        first = await self.submit("Other worker")
        other = await jobs.claim()
        second = await self.submit("Interrupted claim")
        started = asyncio.Event()
        release = Event()
        loop = asyncio.get_running_loop()
        claim = jobs._claim_sync

        def blocked(lease_id):
            loop.call_soon_threadsafe(started.set)
            release.wait(timeout=3)
            return claim(lease_id)

        async def worker():
            async with jobs.claimed_job():
                self.fail("Cancelled worker should not process the batch")

        with patch.object(jobs, "_claim_sync", blocked):
            task = asyncio.create_task(worker())
            try:
                await asyncio.wait_for(started.wait(), 3)
                task.cancel()
                await asyncio.sleep(0)
                self.assertFalse(task.done())
            finally:
                release.set()
            with self.assertRaises(asyncio.CancelledError):
                await task
        self.assertEqual((await jobs.get(first))["lease_id"], other["lease_id"])
        self.assertEqual((await jobs.claim())["id"], second)


class SharedWorkerRecoveryTests(unittest.IsolatedAsyncioTestCase):
    async def test_full_claim_preserves_job_with_invalid_asset_for_error_reporting(self):
        connection = Mock()
        connection.transaction.return_value = nullcontext()
        connection.execute = AsyncMock()
        connection.fetchrow = AsyncMock(return_value={
            "control_command": None, "image_refs": '["invalid"]', "audio_ref": None})
        pool = Mock()
        pool.acquire.return_value = nullcontext(connection)
        with TemporaryDirectory() as directory, patch.object(store, "asset_spool", return_value=AssetSpool(directory)):
            job = await store.claim(pool)
        with self.assertRaisesRegex(ProcessingError, "invalid_asset_reference") as error:
            await process_capture(job, None, None, None, None, False, None)
        self.assertFalse(error.exception.retry)

    async def test_move_index_error_uses_control_retry(self):
        job = {"id": "example", "document_id": "original", "control_path": "Archive"}
        finish = AsyncMock()
        notes = Mock(move_note=AsyncMock(side_effect=sqlite3.OperationalError))
        await apply_move(job, notes, AsyncMock(return_value=[]), finish)
        finish.assert_awaited_once_with(job, error="move_unavailable")
