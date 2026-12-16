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
    async def test_console_capture_reaches_local_vault_without_ai_or_im(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            settings = {"SQLITE_PATH": str(root / "capture.sqlite3"),
                        "MARKDOWN_VAULT_PATH": str(root / "vault"),
                        "INTERNAL_API_TOKEN": "p" * 40}
            with patch.dict("os.environ", settings, clear=True):
                runtime = lite_app._LiteRuntime()
                with patch.object(lite_app, "runtime", runtime):
                    transport = httpx.ASGITransport(app=lite_app.app)
                    async with lite_app.lifespan(lite_app.app), httpx.AsyncClient(
                            transport=transport, base_url="http://fixture.test",
                            headers={"X-Internal-Token": settings["INTERNAL_API_TOKEN"]}) as api:
                        message = "First capture from the local console."
                        receipt = await api.post("/api/v1/admin/capture", json={"text": message})
                        self.assertEqual(receipt.status_code, 202, receipt.text)
                        job_id = receipt.json()["id"]
                        async with asyncio.timeout(5):
                            while True:
                                response = await api.get(f"/api/v1/admin/jobs/{job_id}")
                                self.assertEqual(response.status_code, 200, response.text)
                                job = response.json()
                                if job["state"] in {"succeeded", "failed"}:
                                    break
                                await asyncio.sleep(0.02)
                        self.assertEqual(job["state"], "succeeded", job)
                        note = root / "vault" / job["document_id"]
                        self.assertEqual(note.parent.name, "Inbox")
                        contents = note.read_text(encoding="utf-8")
                        self.assertIn(message, contents)
                        self.assertEqual(job["document_path"], "Inbox")
                        self.assertTrue(job["document_title"], job)
                        self.assertIn(f"\ntitle: {job['document_title']}\n", contents)
                        self.assertEqual(job["documents"][0]["title"], job["document_title"])
                        self.assertEqual(job["documents"][0]["path"], job["document_path"])

    async def test_worker_writes_one_note_and_sends_one_notice(self):
        await self.check_capture(split=False)

    async def test_worker_splits_multimodal_batch_and_lists_both_notes(self):
        await self.check_capture(split=True)

    async def test_manual_split_and_merge_preserve_old_notes(self):
        await self.check_capture(split=False, regroup=True)

    async def check_capture(self, *, split, regroup=False):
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
                                    **capture, "images": [base64.b64encode(png()).decode()] * (2 if split or regroup else 1),
                                })
                                second = await api.post("/api/v1/ingest", headers=headers, json={
                                    **capture, "text": ("# 项目复盘\n" if regroup else "") + "Caption for the screenshot.",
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
                                if split:
                                    status = await api.get(f"/api/v1/jobs/{job_id}", headers=headers)
                                    self.assertEqual(status.status_code, 200)
                                    self.assertEqual(notices[0]["group_count"], 2)
                                    self.assertEqual([note["title"] for note in status.json()["documents"]],
                                                     ["First topic", "Second topic"])
                                    await self.check_move(api, root, job_id, headers, capture)
                                notes = list((root / "vault").rglob("*.md"))
                                self.assertEqual(len(notes), 2 if split else 1)
                                for note in notes:
                                    self.assertIn("Caption for the screenshot.", note.read_text(encoding="utf-8"))
                                if regroup:
                                    await self.check_regroup(api, root, job_id, headers, capture, notes[0], runtime)
                    finally:
                        await runtime.stop()

    async def check_regroup(self, api, root, job_id, headers, capture, original, runtime):
        url = f"/api/v1/jobs/{job_id}"
        original.write_text(original.read_text(encoding="utf-8") + "\nEdited by user.\n", encoding="utf-8")

        async def correct(command):
            accepted = await api.post(url + "/command", headers=headers, json={**capture, "command": command})
            self.assertEqual(accepted.status_code, 202, accepted.text)
            async with asyncio.timeout(3):
                while True:
                    status = (await api.get(url, headers=headers)).json()
                    if status["state"] == "succeeded":
                        return status
                    await asyncio.sleep(0.01)

        status = await correct("split")
        self.assertEqual(status["group_reason"], "manual_split")
        self.assertEqual([note["title"] for note in status["documents"]],
                         ["项目复盘 - 第 1 篇", "项目复盘 - 第 2 篇"])
        self.assertEqual([note["note_index"] for note in status["documents"]], [1, 2])
        first_revision = [root / "vault" / note["document_id"] for note in status["documents"]]
        self.assertTrue(all(note.is_file() for note in first_revision))
        status = await correct("merge")
        self.assertEqual(status["group_reason"], "manual_merge")
        self.assertEqual(status["document_title"], "项目复盘 - 合并版")
        self.assertEqual(status["group_count"], 1)
        self.assertTrue(all(note.is_file() for note in first_revision))
        self.assertIn("Edited by user.", original.read_text(encoding="utf-8"))
        self.assertEqual(len(list((root / "vault").rglob("*.md"))), 4)

        archived = status["document_id"]
        for asset in runtime.store.spool.root.glob("*.bin"):
            asset.unlink()
        failed = await correct("split")
        self.assertEqual(failed["document_id"], archived)
        self.assertEqual(failed["group_count"], 1)
        self.assertEqual(failed["control_error"], "regroup_assets_unavailable")
        self.assertEqual(len(list((root / "vault").rglob("*.md"))), 4)

    async def check_move(self, api, root, job_id, headers, capture):
        archive = root / "vault" / "Archive"
        archive.mkdir()
        url = f"/api/v1/jobs/{job_id}/command"
        move = {**capture, "command": "move", "path": "/Archive", "note_index": 2}
        other_session = await api.post(url, headers=headers, json={**move, "reply_to": "qq:FriendMessage:other"})
        self.assertEqual(other_session.status_code, 404)
        unselected = await api.post(url, headers=headers, json={**move, "note_index": None})
        self.assertEqual(unselected.status_code, 409)
        unsafe = await api.post(url, headers=headers, json={**move, "path": "Archive/../Inbox"})
        self.assertEqual(unsafe.status_code, 422)
        self.assertEqual((await api.post(url, headers=headers, json=move)).status_code, 202)
        async with asyncio.timeout(3):
            while True:
                status = (await api.get(f"/api/v1/jobs/{job_id}", headers=headers)).json()
                if status["state"] == "succeeded":
                    break
                await asyncio.sleep(0.01)
        self.assertEqual([note["path"] for note in status["documents"]], ["Inbox", "Archive"])
        self.assertEqual(status["document_path"], "Inbox")
        self.assertEqual(len(list(archive.glob("*.md"))), 1)
        self.assertEqual(len(list((root / "vault" / "Inbox").glob("*.md"))), 1)
        self.assertEqual((await api.post(url, headers=headers, json={**move, "path": "Missing"})).status_code, 202)
        async with asyncio.timeout(3):
            while True:
                status = (await api.get(f"/api/v1/jobs/{job_id}", headers=headers)).json()
                if status["state"] == "succeeded":
                    break
                await asyncio.sleep(0.01)
        self.assertEqual(status["control_error"], "move_destination_not_found")
        self.assertEqual([note["path"] for note in status["documents"]], ["Inbox", "Archive"])
