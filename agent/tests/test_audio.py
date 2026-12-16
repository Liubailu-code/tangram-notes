import asyncio
import base64
import io
import os
import unittest
import wave
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch
from uuid import uuid4

import httpx
from fastapi import HTTPException

from postgres_fixture import isolated_pool
from app import store as postgres
from app.contracts import Capture, prepare
from app.entrypoints import lite_app
from app.extractors.cloud_asr import TranscriptionError, transcribe
from app.stores.sqlite_store import SQLiteJobStore
from test_stack import png

PROVIDER = {
    "ASR_BASE_URL": "https://transcription.example/v1",
    "ASR_API_KEY": "fixture",
    "ASR_MODEL": "fixture-model",
}


def wav():
    with io.BytesIO() as data:
        with wave.open(data, "wb") as recording:
            recording.setparams((1, 2, 8000, 0, "NONE", "not compressed"))
            recording.writeframes(b"\x00\x00" * 100)
        return data.getvalue()


def encoded(data):
    return base64.b64encode(data).decode("ascii")


class AudioTests(unittest.IsolatedAsyncioTestCase):
    def test_audio_validation_and_digest(self):
        audio = encoded(wav())
        caption = "voice capture"
        clip = prepare(Capture(text=caption, audio=audio), gateway=False)
        self.assertEqual(clip.audio, wav())
        self.assertNotEqual(clip.digest, prepare(Capture(text=caption), gateway=False).digest)
        for payload, status in (
            ({"audio": "not base64"}, 422),
            ({"audio": encoded(b"not an audio file")}, 422),
            ({"audio": audio, "images": [encoded(png())]}, 422),
            ({"audio": audio, "url": "https://b23.tv/example"}, 422),
            ({"audio": encoded(wav() + bytes(5 * 1024 * 1024))}, 413),
        ):
            with self.subTest(status=status, fields=list(payload)):
                with self.assertRaises(HTTPException) as error:
                    prepare(Capture(**payload), gateway=False)
                self.assertEqual(error.exception.status_code, status)

    async def test_audio_uses_spool_without_joining_pending_image_batch(self):
        with TemporaryDirectory() as directory:
            store = SQLiteJobStore(Path(directory) / "test.sqlite3")
            try:
                session = "qq:FriendMessage:fixture"
                image = prepare(Capture(images=[encoded(png())], reply_to=session), gateway=True)
                voice = prepare(Capture(audio=encoded(wav()), reply_to=session), gateway=True)
                screenshot, _ = await store.submit(image)
                recording, duplicate = await store.submit(voice)
                self.assertFalse(duplicate)
                self.assertNotEqual(screenshot["id"], recording["id"])
                self.assertEqual(await store.submit(voice), (recording, True))
                job = await store.claim()
                self.assertEqual(job["id"], recording["id"])
                self.assertEqual(store.spool.get(job["audio_ref"]), wav())
                self.assertNotIn("audio", job)
                self.assertEqual(job["images"], [])
            finally:
                await store.close()

    async def test_transcription_redirect_does_not_forward_audio(self):
        seen = []

        def redirect(request):
            seen.append(str(request.url))
            return httpx.Response(307, headers={"location": "https://other.example/transcriptions"})

        with patch.dict("os.environ", PROVIDER, clear=True):
            async with httpx.AsyncClient(transport=httpx.MockTransport(redirect), follow_redirects=True) as client:
                with self.assertRaisesRegex(TranscriptionError, "audio_provider_rejected"):
                    await transcribe(client, wav())
        self.assertEqual(seen, ["https://transcription.example/v1/audio/transcriptions"])

    async def test_provider_errors_distinguish_rate_limit_from_auth_failure(self):
        with patch.dict("os.environ", PROVIDER, clear=True):
            for status, retry in ((429, True), (401, False)):
                with self.subTest(status=status):
                    async with httpx.AsyncClient(transport=httpx.MockTransport(
                            lambda _: httpx.Response(status, text="provider error detail"))) as client:
                        with self.assertRaisesRegex(TranscriptionError, "^audio_provider_rejected$") as error:
                            await transcribe(client, wav())
                        self.assertEqual(error.exception.retry, retry)

    async def test_worker_archives_transcript_without_archiving_audio_bytes(self):
        await self.check_worker(use_provider=True)

    async def test_worker_does_not_archive_empty_note_when_provider_disabled(self):
        await self.check_worker(use_provider=False)

    async def check_worker(self, *, use_provider):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            settings = {
                "SQLITE_PATH": str(root / "capture.sqlite3"),
                "ASSET_SPOOL_PATH": str(root / "spool"),
                "MARKDOWN_VAULT_PATH": str(root / "vault"),
                "INTERNAL_API_TOKEN": "p" * 40,
                **(PROVIDER if use_provider else {}),
            }
            with patch.dict("os.environ", settings, clear=True):
                runtime = lite_app._LiteRuntime()
                calls = []

                async def provider(request):
                    calls.append(str(request.url))
                    body = await request.aread()
                    self.assertIn(b'filename="capture.wav"', body)
                    self.assertIn(b"audio/wav", body)
                    self.assertIn(wav(), body)
                    return httpx.Response(200, json={"text": "Synthetic voice transcript."})

                runtime.client = httpx.AsyncClient(transport=httpx.MockTransport(provider))
                await runtime.store.initialize()
                runtime.task = asyncio.create_task(runtime.worker())
                try:
                    with patch.object(lite_app, "runtime", runtime):
                        transport = httpx.ASGITransport(app=lite_app.app)
                        async with httpx.AsyncClient(transport=transport, base_url="http://fixture.test") as api:
                            headers = {"X-Internal-Token": settings["INTERNAL_API_TOKEN"]}
                            result = await api.post("/api/v1/ingest", headers=headers,
                                                    json={"audio": encoded(wav()), "text": "Caption"})
                            self.assertEqual(result.status_code, 202, result.text)
                            url = f"/api/v1/jobs/{result.json()['id']}"
                            async with asyncio.timeout(3):
                                while True:
                                    status = (await api.get(url, headers=headers)).json()
                                    if status["state"] in {"succeeded", "failed"}:
                                        break
                                    await asyncio.sleep(0.01)
                    notes = list((root / "vault").rglob("*.md"))
                    if use_provider:
                        self.assertEqual(status["state"], "succeeded")
                        self.assertEqual(len(calls), 1)
                        self.assertEqual(len(notes), 1)
                        content = notes[0].read_text(encoding="utf-8")
                        self.assertIn("Caption", content)
                        self.assertIn("Synthetic voice transcript.", content)
                        self.assertNotIn(encoded(wav()), content)
                    else:
                        self.assertEqual(status["error"], "audio_transcription_disabled")
                        self.assertEqual(calls, [])
                        self.assertEqual(notes, [])
                finally:
                    await runtime.stop()


@unittest.skipUnless(os.getenv("TEST_POSTGRES") == "1", "requires isolated test PostgreSQL")
class PostgresVoiceTests(unittest.IsolatedAsyncioTestCase):
    async def test_voice_capture_hydrates_spooled_asset(self):
        capture = prepare(Capture(audio=encoded(wav()), text=str(uuid4())), gateway=False)
        async with isolated_pool() as pool:
            await postgres.initialize(pool)
            row, duplicate = await postgres.submit(pool, capture)
            self.assertFalse(duplicate)
            job_id = row["id"]
            try:
                receipt, duplicate = await postgres.submit(pool, capture)
                self.assertTrue(duplicate)
                self.assertEqual(receipt["id"], job_id)
                job = await postgres.claim(pool)
                self.assertEqual(job["id"], job_id)
                self.assertEqual(job["audio"], wav())
                self.assertEqual(job["images"], [])
                self.assertTrue(job["audio_ref"])
            finally:
                await pool.execute("DELETE FROM capture_jobs WHERE id=$1", job_id)
