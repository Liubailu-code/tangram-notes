import asyncio
import base64
import json
import unittest
from email import policy
from email.parser import BytesParser
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch
from uuid import UUID, uuid4

import httpx

from app.entrypoints import lite_app
from app.sinks.base import Note
from app.sinks.joplin import JoplinError, JoplinSink
from test_stack import png

NOTEBOOK = "a" * 32
CLIPPER_TOKEN = "clipper-fixture"


class JoplinFixture:
    def __init__(self):
        self.notes = {}
        self.images = {}
        self.note_writes = 0
        self.image_writes = 0
        self.folder_status = 200
        self.drop_note_response = False
        self.drop_image_response = False

    def __call__(self, request):
        assert request.url.host == "127.0.0.1"
        assert request.url.params.get("token") == CLIPPER_TOKEN
        path = request.url.path
        if request.method == "GET":
            if path == f"/folders/{NOTEBOOK}":
                return httpx.Response(self.folder_status, json={"id": NOTEBOOK})
            for collection, records in (("notes", self.notes), ("resources", self.images)):
                if path.startswith(f"/{collection}/"):
                    identifier = path.rsplit("/", 1)[-1]
                    return (httpx.Response(200, json=records[identifier]) if identifier in records
                            else httpx.Response(404))
        if request.method == "POST" and path == "/notes":
            note = json.loads(request.content)
            assert note["parent_id"] == NOTEBOOK and note["id"] not in self.notes
            self.note_writes += 1
            self.notes[note["id"]] = note
            if self.drop_note_response:
                raise httpx.ReadTimeout(str(request.url), request=request)
            return httpx.Response(200, json=note)
        if request.method == "POST" and path == "/resources":
            headers = f"Content-Type: {request.headers['content-type']}\r\n\r\n"
            form = BytesParser(policy=policy.default).parsebytes(headers.encode("ascii") + request.content)
            parts = {part.get_param("name", header="content-disposition"): part for part in form.iter_parts()}
            assert parts["data"].get_content_type() == "image/jpeg"
            props = json.loads(parts["props"].get_payload(decode=True))
            assert props["id"] not in self.images
            self.image_writes += 1
            self.images[props["id"]] = props
            if self.drop_image_response:
                raise httpx.ReadTimeout(str(request.url), request=request)
            return httpx.Response(200, json=props)
        raise AssertionError(f"Unexpected Joplin request: {request.method} {path}")


class JoplinTests(unittest.IsolatedAsyncioTestCase):
    async def test_retry_reuses_resources_and_preserves_note_edits(self):
        clipper = JoplinFixture()
        clipper.drop_note_response = clipper.drop_image_response = True
        async with httpx.AsyncClient(transport=httpx.MockTransport(clipper)) as client:
            sink = JoplinSink(client, "http://127.0.0.1:41184", CLIPPER_TOKEN, NOTEBOOK)
            capture_id = uuid4()
            payload = Note("Example", "Original", str(capture_id))
            for write in (lambda: sink.upload_asset(b"fixture-image", "test.jpg"),
                          lambda: sink.upsert_note(payload)):
                with self.assertRaisesRegex(JoplinError, "^joplin_unavailable$") as raised:
                    await write()
                self.assertTrue(raised.exception.retry)
            clipper.notes[capture_id.hex]["body"] = "Manual edit"
            self.assertEqual(await sink.upsert_note(payload), capture_id.hex)
            image_id, = clipper.images
            self.assertEqual(await sink.upload_asset(b"fixture-image", "test.jpg"), f":/{image_id}")
            self.assertEqual((clipper.note_writes, clipper.image_writes), (1, 1))
            self.assertEqual(clipper.notes[capture_id.hex]["body"], "Manual edit")
            clipper.notes[capture_id.hex]["deleted_time"] = 1
            with self.assertRaisesRegex(JoplinError, "^joplin_note_trashed$"):
                await sink.upsert_note(payload)

    async def test_notebook_check_blocks_writes(self):
        clipper = JoplinFixture()
        async with httpx.AsyncClient(transport=httpx.MockTransport(clipper)) as client:
            sink = JoplinSink(client, "http://127.0.0.1:41184", CLIPPER_TOKEN, NOTEBOOK)
            clipper.folder_status = 401
            with self.assertRaisesRegex(JoplinError, "^joplin_auth_failed$"):
                await sink.health_check()
            clipper.folder_status = 404
            with self.assertRaisesRegex(JoplinError, "^joplin_notebook_missing$"):
                await sink.upload_asset(b"fixture-image", "test.jpg")
            with self.assertRaisesRegex(JoplinError, "^joplin_notebook_missing$"):
                await sink.upsert_note(Note("Example", "Original", str(uuid4())))
        self.assertEqual((clipper.image_writes, clipper.note_writes), (0, 0))

    async def test_redirect_and_request_logging_do_not_expose_token(self):
        hosts = []

        def respond(request):
            hosts.append(request.url.host)
            if request.url.host == "fixture.example":
                return httpx.Response(200)
            return httpx.Response(302, headers={"Location": "https://redirect.example/"})

        async with httpx.AsyncClient(transport=httpx.MockTransport(respond), follow_redirects=True) as client:
            sink = JoplinSink(client, "http://127.0.0.1:41184", CLIPPER_TOKEN, NOTEBOOK)
            with self.assertLogs("httpx") as logs:
                await client.get("https://fixture.example/")
                with self.assertRaisesRegex(JoplinError, "^joplin_request_rejected$"):
                    await sink.health_check()
        self.assertEqual(hosts, ["fixture.example", "127.0.0.1"])
        self.assertEqual(len(logs.output), 1)
        self.assertIn("fixture.example", logs.output[0])
        self.assertNotIn(CLIPPER_TOKEN, logs.output[0])

    async def test_configuration_rejects_cleartext_remote_and_embedded_credentials(self):
        async with httpx.AsyncClient() as client:
            for url in ("http://fixture.example:41184", "https://user@fixture.example",
                        "https://fixture.example?token=fixture", "https://fixture.example:bogus"):
                with self.subTest(url=url), self.assertRaisesRegex(ValueError, "JOPLIN_BASE_URL"):
                    JoplinSink(client, url, CLIPPER_TOKEN, NOTEBOOK)
            with self.assertRaisesRegex(ValueError, "JOPLIN_API_TOKEN"):
                JoplinSink(client, "http://127.0.0.1:41184", "", NOTEBOOK)

    async def test_lite_writes_screenshot_and_reports_document_id(self):
        await self.check_lite(configured=True)

    async def test_lite_missing_configuration_does_not_write_to_vault(self):
        await self.check_lite(configured=False)

    async def check_lite(self, *, configured):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            vault = root / "vault"
            settings = {
                "NOTE_SINK": "joplin",
                "INTERNAL_API_TOKEN": "internal-fixture",
                "JOPLIN_API_TOKEN": CLIPPER_TOKEN,
                "JOPLIN_NOTEBOOK_ID": NOTEBOOK if configured else "",
                "SQLITE_PATH": str(root / "capture.sqlite3"),
                "MARKDOWN_VAULT_PATH": str(vault),
            }
            with patch.dict("os.environ", settings, clear=True):
                clipper = JoplinFixture()
                runtime = lite_app._LiteRuntime()
                runtime.client = httpx.AsyncClient(transport=httpx.MockTransport(clipper))
                await runtime.store.initialize()
                runtime.task = asyncio.create_task(runtime.worker())
                try:
                    with patch.object(lite_app, "runtime", runtime):
                        transport = httpx.ASGITransport(app=lite_app.app)
                        headers = {"X-Internal-Token": settings["INTERNAL_API_TOKEN"]}
                        async with httpx.AsyncClient(transport=transport, base_url="http://fixture.test",
                                                     headers=headers) as api:
                            for _ in range(150):
                                if runtime.notes or runtime.notes_config_error:
                                    break
                                await asyncio.sleep(0.02)
                            check = await api.post("/setup/check")
                            if not configured:
                                self.assertEqual(check.status_code, 503)
                                self.assertEqual(check.json()["detail"], "sink configuration invalid")
                                self.assertFalse(vault.exists())
                                self.assertEqual(clipper.note_writes, 0)
                                return
                            self.assertEqual(check.json(), {"ok": True})
                            response = await api.post("/api/v1/ingest", json={
                                "text": "Example caption", "images": [base64.b64encode(png()).decode()],
                            })
                            self.assertEqual(response.status_code, 202)
                            job_path = f"/api/v1/jobs/{response.json()['id']}"
                            for _ in range(150):
                                status = (await api.get(job_path)).json()
                                if status["state"] in {"succeeded", "failed"}:
                                    break
                                await asyncio.sleep(0.02)
                            self.assertEqual(status["state"], "succeeded", status)
                            self.assertEqual(status["document_id"], UUID(response.json()["id"]).hex)
                            note = clipper.notes[status["document_id"]]
                            image_id, = clipper.images
                            self.assertIn("Example caption", note["body"])
                            self.assertIn(f"(:/{image_id})", note["body"])
                            move = await api.post(f"{job_path}/command", json={"command": "move", "path": "Other"})
                            self.assertEqual(move.status_code, 501)
                finally:
                    await runtime.stop()
