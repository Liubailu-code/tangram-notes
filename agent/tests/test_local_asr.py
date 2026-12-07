import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

import httpx

from app.extractors.audio import MAX_AUDIO_BYTES, TranscriptionError
from app.extractors.voice_asr import transcribe
from app.media import MediaToolError, voice_app
from test_audio import PROVIDER, wav


class LocalAudioTests(unittest.IsolatedAsyncioTestCase):
    async def test_readiness_reports_missing_cache_and_ready_without_audio(self):
        transport = httpx.ASGITransport(app=voice_app)
        async with httpx.AsyncClient(transport=transport, base_url="http://fixture.test") as client:
            with patch.dict("os.environ", {}, clear=True), patch("app.media.command", new_callable=AsyncMock) as check:
                check.side_effect = [MediaToolError(78), None]
                missing = await client.get("/readyz")
                self.assertEqual(missing.status_code, 503)
                self.assertEqual(missing.json()["detail"], "offline model is not available")
                ready = await client.get("/readyz")
                self.assertEqual(ready.json(), {"status": "ready"})
                self.assertEqual(check.await_args.args[0], ["app.transcribe", "--check-cache"])
                self.assertFalse(check.await_args.args[1].exists())
                with patch.dict("os.environ", {"VOICE_MAX_DURATION_SEC": "bad"}):
                    invalid = await client.get("/readyz")
                self.assertEqual(invalid.status_code, 503)
                self.assertEqual(invalid.json()["detail"], "invalid voice configuration")
                self.assertEqual(check.await_count, 2)

    async def test_local_route_uses_offline_child_and_cleans_up(self):
        source = wav()
        staged = []

        async def run(args, directory, name, timeout, max_bytes):
            self.assertEqual(args[0], "app.transcribe")
            self.assertEqual(args[2:], ["tiny", "30", "--offline-format", "wav"])
            self.assertEqual(Path(args[1]).read_bytes(), source)
            self.assertEqual(timeout, 300)
            staged.append(directory)
            result = directory / name
            result.write_text("Local synthetic transcript", encoding="utf-8")
            return result

        with patch.dict("os.environ", {**PROVIDER, "ASR_MODE": "local",
                                       "WHISPER_MODEL_SIZE": "tiny", "VOICE_MAX_DURATION_SEC": "30"}, clear=True):
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=voice_app)) as client:
                with patch("app.media.command", side_effect=run) as command:
                    self.assertEqual(await transcribe(client, source), "Local synthetic transcript")
                    command.assert_awaited_once()
        self.assertFalse(staged[0].exists())

    async def test_offline_failure_does_not_fall_back_to_cloud(self):
        seen = []

        async def stop(request):
            seen.append(str(request.url))
            self.assertNotIn("authorization", request.headers)
            self.assertEqual(await request.aread(), wav())
            return httpx.Response(424)

        with patch.dict("os.environ", {**PROVIDER, "ASR_MODE": "local"}, clear=True):
            async with httpx.AsyncClient(transport=httpx.MockTransport(stop)) as client:
                with self.assertRaisesRegex(TranscriptionError, "local_audio_model_unavailable") as error:
                    await transcribe(client, wav())
        self.assertFalse(error.exception.retry)
        self.assertEqual(seen, ["http://voice-media:8010/transcribe-audio"])

    async def test_voice_rejects_bad_input_and_maps_child_exit(self):
        transport = httpx.ASGITransport(app=voice_app)
        async with httpx.AsyncClient(transport=transport, base_url="http://fixture.test") as client:
            headers = {"Content-Type": "application/octet-stream"}
            with patch.dict("os.environ", {}, clear=True), patch("app.media.command", new_callable=AsyncMock) as command:
                for raw, status in ((b"bad data", 422), (bytes(MAX_AUDIO_BYTES + 1), 413)):
                    reply = await client.post("/transcribe-audio", content=raw, headers=headers)
                    self.assertEqual(reply.status_code, status)
                command.assert_not_awaited()
                for code, status in ((64, 422), (78, 424), (1, 502)):
                    command.side_effect = MediaToolError(code)
                    reply = await client.post("/transcribe-audio", content=wav(), headers=headers)
                    self.assertEqual(reply.status_code, status)
            self.assertEqual((await client.post("/transcribe", json={"url": "https://b23.tv/fixture"})).status_code, 404)
