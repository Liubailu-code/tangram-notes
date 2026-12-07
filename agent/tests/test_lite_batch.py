import asyncio
import base64
import json
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import patch

import httpx

from app.entrypoints import lite_app
from test_stack import png


class LiteBatchTests(unittest.IsolatedAsyncioTestCase):
    async def test_worker_writes_one_note_and_sends_one_notice(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            settings = {
                "SQLITE_PATH": str(root / "capture.sqlite3"),
                "ASSET_SPOOL_PATH": str(root / "spool"),
                "MARKDOWN_VAULT_PATH": str(root / "vault"),
                "GATEWAY_API_TOKEN": "g" * 40,
                "ASTRBOT_CALLBACK_TOKEN": "c" * 40,
            }
            now = 1000.0
            with patch.dict("os.environ", settings, clear=True), patch(
                    "app.stores.sqlite_store.time", SimpleNamespace(time=lambda: now)):
                runtime = lite_app._LiteRuntime()
                delivered = asyncio.Event()
                notices = []

                async def callback(request):
                    self.assertEqual(request.url, "http://astrbot:8129/note-capture/result")
                    self.assertEqual(request.headers["X-Callback-Token"], settings["ASTRBOT_CALLBACK_TOKEN"])
                    notices.append(json.loads(await request.aread()))
                    delivered.set()
                    return httpx.Response(200)

                async with httpx.AsyncClient(transport=httpx.MockTransport(callback)) as worker_client:
                    runtime.client = worker_client
                    await runtime.store.initialize()
                    runtime.task = asyncio.create_task(runtime.worker())
                    try:
                        with patch.object(lite_app, "runtime", runtime):
                            transport = httpx.ASGITransport(app=lite_app.app)
                            async with httpx.AsyncClient(transport=transport, base_url="http://fixture.test") as api:
                                headers = {"X-Internal-Token": settings["GATEWAY_API_TOKEN"]}
                                capture = {"reply_to": "qq:FriendMessage:fixture"}
                                first = await api.post("/api/v1/ingest", headers=headers, json={
                                    **capture, "images": [base64.b64encode(png()).decode()],
                                })
                                second = await api.post("/api/v1/ingest", headers=headers, json={
                                    **capture, "text": "Caption for the screenshot.",
                                })
                            self.assertEqual((first.status_code, second.status_code), (202, 202))
                            self.assertEqual(first.json()["id"], second.json()["id"])
                            self.assertTrue(second.json()["batched"])
                            self.assertFalse(delivered.is_set())
                            now += 6
                            await runtime.store.wakeup.wake()
                            await asyncio.wait_for(delivered.wait(), timeout=3)
                            self.assertEqual(len(notices), 1)
                            self.assertEqual(notices[0]["id"], first.json()["id"])
                            self.assertEqual(notices[0]["state"], "succeeded")
                            notes = list((root / "vault").rglob("*.md"))
                            self.assertEqual(len(notes), 1)
                            self.assertIn("Caption for the screenshot.", notes[0].read_text(encoding="utf-8"))
                    finally:
                        await runtime.stop()
