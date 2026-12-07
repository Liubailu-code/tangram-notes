import asyncio
import base64
import json
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch
from uuid import UUID, uuid4

import httpx
import yaml

from app.entrypoints import lite_app
from app.sinks.base import Note, NoteSinkError
from app.sinks.memos import MemosSink
from test_stack import ROOT, png

BASE_URL = "https://memos.example.test"
PAT = "fixture-memos-token"


class MemosFixture:
    def __init__(self):
        self.memos = {}
        self.attachments = {}
        self.drop_responses = set()

    def __call__(self, request):
        assert request.url.host == "memos.example.test"
        assert request.headers["Authorization"] == f"Bearer {PAT}"
        path = request.url.path
        if request.method == "GET":
            if path == "/api/auth/me":
                return httpx.Response(200, json={"user": {"name": "users/fixture"}})
            for records, prefix in ((self.memos, "/api/memos/"), (self.attachments, "/api/attachments/")):
                if path.startswith(prefix):
                    resource = path.removeprefix("/api/")
                    if resource in records:
                        return httpx.Response(200, json=records[resource])
                    return httpx.Response(404)
        if request.method == "POST":
            body = json.loads(request.content)
            if path == "/api/attachments":
                resource = f"attachments/{UUID(request.url.params['attachmentId']).hex}"
                assert resource not in self.attachments
                assert body["type"] == "image/jpeg"
                assert base64.b64decode(body.pop("content"), validate=True).startswith(b"\xff\xd8")
                self.attachments[resource] = result = {"name": resource, **body}
            elif path == "/api/memos":
                resource = f"memos/{UUID(request.url.params['memoId']).hex}"
                assert resource not in self.memos and body["visibility"] == "PRIVATE"
                assert body["content"] and "space" not in body
                for attachment in body["attachments"]:
                    stored = self.attachments[attachment["name"]]
                    assert "memo" not in stored
                    stored["memo"] = resource
                self.memos[resource] = result = {"name": resource, **body}
            else:
                raise AssertionError(f"Unexpected POST path: {path}")
            if path in self.drop_responses:
                raise httpx.ReadTimeout(PAT, request=request)
            return httpx.Response(200, json=result)
        raise AssertionError(f"Unexpected Memos request: {request.method} {path}")


class MemosTests(unittest.IsolatedAsyncioTestCase):
    def test_compose_limits_token_to_lite_agent(self):
        for filename, consumers in (("compose.lite.yml", {"note-agent"}), ("compose.full.yml", set())):
            compose = yaml.safe_load((ROOT / "deploy" / filename).read_text(encoding="utf-8"))
            self.assertEqual({name for name, service in compose["services"].items()
                              if "MEMOS_API_TOKEN" in service.get("environment", {})}, consumers)

    async def test_retries_use_existing_resources_without_editing(self):
        fixture = MemosFixture()
        fixture.drop_responses = {"/api/memos", "/api/attachments"}
        capture = str(uuid4())
        async with httpx.AsyncClient(transport=httpx.MockTransport(fixture)) as client:
            sink = MemosSink(client, BASE_URL, PAT)
            image = b"\xff\xd8fixture"
            with self.assertRaisesRegex(NoteSinkError, "^memos_unavailable$") as error:
                await sink.upload_asset(image, "fixture.jpg")
            self.assertTrue(error.exception.retry)
            asset = await sink.upload_asset(image, "fixture.jpg")
            note = Note("Example", "Original", capture, tags=("research/history", "bad tag"),
                        metadata={"attachments": (asset, asset)})
            with self.assertRaisesRegex(NoteSinkError, "^memos_unavailable$") as error:
                await sink.upsert_note(note)
            self.assertTrue(error.exception.retry)
            memo, = fixture.memos.values()
            self.assertEqual(memo["attachments"], [{"name": asset}])
            self.assertEqual(memo["content"], "Original\n\n#research/history")
            memo["content"] = "Edited by the user"
            self.assertEqual(await sink.upsert_note(note), memo["name"])
            self.assertEqual(memo["content"], "Edited by the user")
        self.assertEqual((len(fixture.memos), len(fixture.attachments)), (1, 1))

    async def test_health_check_is_authenticated_and_does_not_follow_redirect(self):
        requests = []

        def redirect(request):
            requests.append((request.method, request.url.path, request.headers.get("Authorization")))
            return httpx.Response(307, headers={"Location": "https://memos.example.test/redirect"})

        async with httpx.AsyncClient(transport=httpx.MockTransport(redirect), follow_redirects=True) as client:
            sink = MemosSink(client, BASE_URL, PAT)
            with self.assertRaisesRegex(NoteSinkError, "^memos_request_rejected$"):
                await sink.health_check()
        self.assertEqual(requests, [("GET", "/api/auth/me", f"Bearer {PAT}")])

    async def test_health_check_does_not_accept_anonymous_response(self):
        for status, code in ((200, "memos_invalid_response"), (401, "memos_auth_failed")):
            transport = httpx.MockTransport(lambda request: httpx.Response(status, json={}))
            async with httpx.AsyncClient(transport=transport) as client:
                sink = MemosSink(client, BASE_URL, PAT)
                with self.assertRaisesRegex(NoteSinkError, f"^{code}$"):
                    await sink.health_check()

    async def test_lite_archives_private_memos_and_scopes_identical_images(self):
        fixture = MemosFixture()
        with TemporaryDirectory() as directory:
            settings = {
                "SQLITE_PATH": str(Path(directory) / "capture.sqlite3"),
                "NOTE_SINK": "memos",
                "MEMOS_BASE_URL": BASE_URL,
                "MEMOS_API_TOKEN": PAT,
                "INTERNAL_API_TOKEN": "internal-fixture",
            }
            with patch.dict("os.environ", settings, clear=True):
                runtime = lite_app._LiteRuntime()
                runtime.client = httpx.AsyncClient(transport=httpx.MockTransport(fixture))
                await runtime.store.initialize()
                runtime.task = asyncio.create_task(runtime.worker())
                try:
                    with patch.object(lite_app, "runtime", runtime):
                        transport = httpx.ASGITransport(app=lite_app.app)
                        headers = {"X-Internal-Token": settings["INTERNAL_API_TOKEN"]}
                        async with httpx.AsyncClient(transport=transport, base_url="http://fixture.test",
                                                     headers=headers) as api:
                            await asyncio.sleep(0)
                            self.assertEqual((await api.post("/setup/check")).json(), {"ok": True})
                            self.assertEqual(fixture.memos, {})
                            image = base64.b64encode(png()).decode()
                            for text in ("Example caption", ""):
                                response = await api.post("/api/v1/ingest", json={"text": text, "images": [image]})
                                self.assertEqual(response.status_code, 202)
                                capture_id = response.json()["id"]
                                job_url = f"/api/v1/jobs/{capture_id}"
                                for _ in range(150):
                                    status = (await api.get(job_url)).json()
                                    if status["state"] in {"succeeded", "failed"}:
                                        break
                                    await asyncio.sleep(0.02)
                                self.assertEqual(status["state"], "succeeded", status)
                                self.assertEqual(status["document_id"], f"memos/{UUID(capture_id).hex}")
                                memo = fixture.memos[status["document_id"]]
                                self.assertIn(text or "# Capture ", memo["content"])
                                move = await api.post(f"{job_url}/command", json={"command": "move", "path": "Other"})
                                self.assertEqual(move.status_code, 501)
                finally:
                    await runtime.stop()
        self.assertEqual(len(fixture.memos), 2)
        self.assertEqual(len(fixture.attachments), 2)
        self.assertEqual({asset["memo"] for asset in fixture.attachments.values()}, set(fixture.memos))

    async def test_invalid_config_never_sends_a_request(self):
        async with httpx.AsyncClient(transport=httpx.MockTransport(self.fail)) as client:
            for url, token in (("http://memos.example.test", PAT), (BASE_URL, ""),
                               (BASE_URL + "?other=value", PAT), (BASE_URL, "line\nbreak")):
                with self.subTest(url=url), self.assertRaises(ValueError):
                    MemosSink(client, url, token)
