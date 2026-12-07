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
        await self.check_capture(split=False)

    async def test_worker_splits_multimodal_batch_and_lists_both_notes(self):
        await self.check_capture(split=True)

    async def check_capture(self, *, split):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            settings = {
                "SQLITE_PATH": str(root / "capture.sqlite3"),
                "ASSET_SPOOL_PATH": str(root / "spool"),
                "MARKDOWN_VAULT_PATH": str(root / "vault"),
                "GATEWAY_API_TOKEN": "g" * 40,
                "ASTRBOT_CALLBACK_TOKEN": "c" * 40,
            }
            if split:
                for prefix in ("VLM", "LLM"):
                    settings.update({f"{prefix}_BASE_URL": f"https://{prefix.lower()}.example",
                                     f"{prefix}_API_KEY": "fixture", f"{prefix}_MODEL": "fixture"})
            now = 1000.0
            with patch.dict("os.environ", settings, clear=True), patch(
                    "app.stores.sqlite_store.time", SimpleNamespace(time=lambda: now)):
                runtime = lite_app._LiteRuntime()
                delivered = asyncio.Event()
                notices = []
                titles = iter(("First topic", "Second topic"))

                async def callback(request):
                    if request.url.host in {"vlm.example", "llm.example"}:
                        body = json.loads(await request.aread())
                        instruction = body["messages"][0]["content"]
                        if request.url.host == "vlm.example":
                            result = {"ocr_excerpt": "Screenshot contents"}
                        elif '"groups"' in instruction:
                            result = {"groups": [[1], [0]]}
                        else:
                            title = next(titles)
                            result = {"title": title, "markdown": title}
                        return httpx.Response(200, json={"choices": [{"message": {"content": json.dumps(result)}}]})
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
                                    **capture, "images": [base64.b64encode(png()).decode()] * (2 if split else 1),
                                })
                                second = await api.post("/api/v1/ingest", headers=headers, json={
                                    **capture, "text": "Caption for the screenshot.",
                                })
                                self.assertEqual((first.status_code, second.status_code), (202, 202))
                                job_id = first.json()["id"]
                                self.assertEqual(job_id, second.json()["id"])
                                self.assertTrue(second.json()["batched"])
                                self.assertFalse(delivered.is_set())
                                now += 6
                                await runtime.store.wakeup.wake()
                                await asyncio.wait_for(delivered.wait(), timeout=3)
                                self.assertEqual(len(notices), 1)
                                self.assertEqual(notices[0]["id"], job_id)
                                self.assertEqual(notices[0]["state"], "succeeded")
                                notes = list((root / "vault").rglob("*.md"))
                                if split:
                                    status = await api.get(f"/api/v1/jobs/{job_id}", headers=headers)
                                    self.assertEqual(status.status_code, 200)
                                    self.assertEqual(notices[0]["group_count"], 2)
                                    self.assertEqual([note["title"] for note in status.json()["documents"]],
                                                     ["First topic", "Second topic"])
                                self.assertEqual(len(notes), 2 if split else 1)
                                for note in notes:
                                    self.assertIn("Caption for the screenshot.", note.read_text(encoding="utf-8"))
                    finally:
                        await runtime.stop()
