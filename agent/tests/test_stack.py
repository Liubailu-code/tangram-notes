import asyncio
import base64
import io
import json
import os
import unittest
from datetime import UTC, datetime
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch
from uuid import uuid4

import httpx
import yaml
from PIL import Image

from postgres_fixture import isolated_pool
from app import store
from app.contracts import MAX_BODY, Capture, prepare, video_url
from app.main import app
from app.media import allowed_host, public_address, transcribe_video
from app.processing import Model, ProcessingError, SiYuan, literal, process
from app.stores.sqlite_store import SQLiteJobStore

ROOT = Path(__file__).resolve().parents[2]


def png():
    with io.BytesIO() as out:
        Image.new("RGB", (12, 8)).save(out, "PNG")
        return out.getvalue()


class ComposeTests(unittest.TestCase):
    def test_lite_entrypoints_share_the_same_services_and_data_paths(self):
        lite = yaml.safe_load((ROOT / "docker-compose.yml").read_text(encoding="utf-8"))
        self.assertEqual(lite["name"], "note-agent-lite")
        self.assertEqual(set(lite["services"]), {"note-agent", "astrbot"})
        self.assertEqual(lite["services"]["astrbot"]["profiles"], ["im"])
        agent = lite["services"]["note-agent"]
        self.assertTrue(agent["image"].startswith("${NOTE_AGENT_IMAGE:-ghcr.io/"))
        self.assertNotIn("build", agent)
        self.assertIn("./data/agent-lite:/data", agent["volumes"])
        self.assertIn("${MARKDOWN_VAULT_HOST_PATH:-./data/vault}:/notes", agent["volumes"])
        self.assertEqual(agent["ports"], ["127.0.0.1:8000:8000"])

        for route, target, name in (("lite", "docker-compose.yml", "note-agent-lite"),
                                    ("full", "docker-compose.full.yml", "note-agent-stack")):
            entry = ROOT / "deploy" / f"compose.{route}.yml"
            alias = yaml.safe_load(entry.read_text(encoding="utf-8"))
            self.assertEqual(alias["name"], name)
            self.assertEqual([(entry.parent / path).resolve() for path in alias["include"]],
                             [(ROOT / target).resolve()])

        development = yaml.safe_load((ROOT / "compose.dev.yml").read_text(encoding="utf-8"))
        self.assertEqual(development["services"]["note-agent"]["build"],
                         {"context": "./agent", "target": "base"})

    def test_network_members_and_published_ports(self):
        compose = yaml.safe_load((ROOT / "docker-compose.full.yml").read_text(encoding="utf-8"))
        services = compose["services"]
        self.assertNotIn("siyuan", services["agent-worker"]["depends_on"])
        self.assertEqual(services["agent-worker"]["environment"]["MARKDOWN_VAULT_PATH"], "/notes")
        self.assertIn("full_vault:/notes", services["agent-worker"]["volumes"])
        self.assertNotIn("full_vault:/notes", services["agent-api"]["volumes"])
        networks = {name: set(item["networks"]) for name, item in services.items()}
        ports = {name: item["ports"] for name, item in services.items() if "ports" in item}
        self.assertEqual(ports, {
            "napcat": ["127.0.0.1:6099:6099"], "astrbot": ["127.0.0.1:6185:6185"],
            "local-ingress": ["127.0.0.1:8000:8000", "127.0.0.1:6806:6806"],
        })
        self.assertEqual(networks["napcat"] & networks["astrbot"], {"im_bus_net"})
        self.assertEqual(services["napcat"]["pull_policy"], "never")
        for isolated in ("napcat", "astrbot", "media"):
            for protected in ("postgres", "redis", "siyuan"):
                self.assertFalse(networks[isolated] & networks[protected])
        self.assertEqual(networks["media"] & networks["agent-worker"], {"media_rpc_net"})
        voice = services["voice-media"]
        self.assertEqual(voice["profiles"], ["local-asr"])
        self.assertEqual(voice["networks"], ["voice_rpc_net"])
        self.assertTrue(compose["networks"]["voice_rpc_net"]["internal"])
        self.assertEqual({name for name, values in networks.items() if "voice_rpc_net" in values},
                         {"voice-media", "agent-worker"})
        self.assertEqual(voice["volumes"], ["media_models:/models:ro"])
        self.assertEqual(voice["environment"]["HF_HUB_OFFLINE"], "1")
        self.assertIn("http://127.0.0.1:8010/readyz", voice["healthcheck"]["test"][-1])
        self.assertNotIn("voice-media", services["agent-worker"]["depends_on"])
        self.assertEqual(networks["local-ingress"] & networks["siyuan"], {"siyuan_ingress_net"})
        self.assertEqual(networks["local-ingress"] & networks["agent-api"], {"api_ingress_net"})
        self.assertFalse(networks["local-ingress"] & networks["postgres"])
        for service in ("agent-api", "postgres", "redis", "siyuan"):
            self.assertTrue(all(compose["networks"][n]["internal"] for n in networks[service]))
        for network, config in compose["networks"].items():
            if not config.get("internal"):
                self.assertEqual(sum(network in values for values in networks.values()), 1)
        self.assertNotIn("SIYUAN_API_TOKEN", services["agent-api"]["environment"])
        self.assertNotIn("POSTGRES_PASSWORD", services["media"]["environment"])
        for name in ("local-ingress", "media"):
            self.assertEqual(len(services[name]["tmpfs"]), 1)
            self.assertTrue(services[name]["tmpfs"][0].startswith("/tmp:size="))


class ApiTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        app.state.token = "p" * 40
        app.state.gateway_token = "g" * 40
        app.state.pool = AsyncMock()
        app.state.redis = AsyncMock()
        self.client = httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://example.test")
        self.headers = {"X-Internal-Token": app.state.token}
        self.path = "/api/v1/ingest"
        self.addAsyncCleanup(self.client.aclose)

    async def test_auth_and_callback_scoping(self):
        bad = await self.client.post(self.path, json={"text": "test"})
        self.assertEqual(bad.status_code, 401)
        bad = await self.client.post(
            self.path, json={"text": "test", "reply_to": "qq:FriendMessage:id"}, headers=self.headers,
        )
        self.assertEqual(bad.status_code, 422)
        for fields in ({}, {"reply_to": "qq:GroupMessage:id"}):
            bad = await self.client.post(
                self.path, json={"text": "test", **fields}, headers={"X-Internal-Token": "g" * 40},
            )
            self.assertEqual(bad.status_code, 422)

    async def test_accept_image_and_canonicalize_video(self):
        job_id = uuid4()
        with patch("app.store.submit", return_value=({"id": job_id, "state": "queued"}, False)) as submit, \
                patch("app.store.wake") as wake:
            result = await self.client.post(self.path, headers=self.headers, json={
                "text": "plain text", "url": "https://bilibili.com/video/BV1xx411c7mD/?utm_source=chat",
                "images": [base64.b64encode(png()).decode()],
            })
            self.assertEqual(result.status_code, 202, result.text)
            self.assertEqual(result.json(), {"id": str(job_id), "state": "queued", "duplicate": False})
            _, url, reply_to, images, digest, _ = submit.call_args[0][1]
            self.assertEqual((url, reply_to, images), ("https://www.bilibili.com/video/BV1xx411c7mD", "", [png()]))
            self.assertEqual(len(digest), 64)
            wake.assert_awaited_once()

    async def test_deduplicated_receipt_does_not_signal(self):
        with patch("app.store.submit", return_value=({"id": uuid4(), "state": "succeeded"}, True)), \
                patch("app.store.wake") as wake:
            result = await self.client.post(self.path, json={"text": "test"}, headers=self.headers)
            self.assertTrue(result.json()["duplicate"])
            wake.assert_not_awaited()

    async def test_gateway_receives_batch_marker_for_appended_capture(self):
        job = {"id": uuid4(), "state": "queued", "batched": True}
        with patch("app.store.submit", return_value=(job, False)), patch("app.store.wake"):
            result = await self.client.post(
                self.path, headers={"X-Internal-Token": app.state.gateway_token},
                json={"text": "caption", "reply_to": "qq:FriendMessage:fixture"},
            )
        self.assertEqual(result.status_code, 202)
        self.assertEqual(result.json(), {**job, "id": str(job["id"]), "duplicate": False})

    async def test_slow_redis_does_not_prevent_receipt(self):
        async def slow(_):
            await asyncio.sleep(60)

        with patch("app.store.submit", return_value=({"id": uuid4(), "state": "queued"}, False)), \
                patch("app.store.wake", side_effect=slow):
            result = await asyncio.wait_for(
                self.client.post(self.path, json={"text": "note"}, headers=self.headers), timeout=1,
            )
            self.assertEqual(result.status_code, 202)

    async def test_invalid_body_and_streaming_limit(self):
        async def stream():
            for _ in range(8):
                yield b"x" * (MAX_BODY // 7 + 1)

        big = await self.client.post(self.path, content=stream(),
                                     headers={**self.headers, "Content-Type": "application/json"})
        self.assertEqual(big.status_code, 413)
        for body in ({"images": ["?"]}, {"url": "https://example.com/video/x"}, {"extra": "x"}, {}):
            with self.subTest(body=body):
                bad = await self.client.post(self.path, json=body, headers=self.headers)
                self.assertEqual(bad.status_code, 422)


class ProcessingTests(unittest.IsolatedAsyncioTestCase):
    async def test_archive_image_and_resume_document(self):
        job = {"id": uuid4(), "created_at": datetime.now(UTC), "pool": AsyncMock(),
               "lease_id": uuid4(), "images": [png()], "original_text": "[untrusted](https://example.test)",
               "video_url": "https://b23.tv/example", "warning": None}
        calls = []

        async def reply(request):
            self.assertTrue(request.url.host == "siyuan")
            self.assertTrue(request.headers["Authorization"].startswith("Token "))
            calls.append(request.url.path)
            if request.url.path.endswith("/putFile"):
                self.assertIn(b"/data/assets/capture-", await request.aread())
                data = None
            elif request.url.path.endswith("/createDocWithMd"):
                payload = json.loads(await request.aread())
                self.assertIn(literal(job["original_text"]), payload["markdown"])
                self.assertIn("assets/capture-", payload["markdown"])
                self.assertIn("video_processing_disabled", payload["markdown"])
                data = payload["id"]
            else:
                data = [notes.document_id(job)] if len(calls) > 3 else []
            return httpx.Response(200, json={"code": 0, "data": data})

        async with httpx.AsyncClient(transport=httpx.MockTransport(reply)) as client:
            notes = SiYuan(client, "fixture", "20261112090001-abcdefg")
            with patch.dict(os.environ, clear=True):
                llm, vlm = Model(client, "LLM"), Model(client, "VLM")
            first = await process(job, client, notes, llm, vlm, False)
            self.assertEqual(first, (notes.document_id(job), "video_processing_disabled"))
            again = await process(job, client, notes, llm, vlm, False)
            self.assertEqual(first[0], again[0])
            self.assertEqual(sum(path.endswith("/createDocWithMd") for path in calls), 1)
            job["pool"].execute.assert_awaited_once()

    async def test_invalid_image_never_uploaded(self):
        notes = AsyncMock()
        notes.existing.return_value = None
        job = {"original_text": "", "video_url": "", "images": [b"not an image"]}
        with self.assertRaises(ProcessingError) as error:
            await process(job, None, notes, None, None, False)
        self.assertFalse(error.exception.retry)
        notes.asset.assert_not_awaited()

    async def test_media_rejects_duration_before_download(self):
        from fastapi import HTTPException

        fixture = AsyncMock()
        fixture.return_value.read_bytes = lambda: b'{"duration":3601}'
        with patch("app.media.command", fixture):
            with self.assertRaises(HTTPException) as error:
                await transcribe_video("https://www.bilibili.com/video/BV1xx411c7mD", Path("."), 3600, "small")
        self.assertEqual(error.exception.status_code, 422)
        fixture.assert_awaited_once()

    def test_egress_policy(self):
        self.assertEqual(video_url("https://b23.tv/xYz?from=app"), "https://b23.tv/xYz")
        for candidate in ("http://b23.tv/a", "https://b23.tv.evil.test/a", "https://x@b23.tv/a",
                          "https://b23.tv:443/a", "https://bilibili.com/other"):
            with self.subTest(candidate=candidate), self.assertRaises(ValueError):
                video_url(candidate)
        self.assertTrue(allowed_host("cdn.bilivideo.com"))
        self.assertFalse(allowed_host("evilbilivideo.com"))
        for address in ("127.0.0.1", "10.0.0.1", "169.254.169.254", "100.64.0.1", "224.1.2.3"):
            self.assertFalse(public_address(address))


class SQLiteBatchTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / "capture.sqlite3"
        self.store = SQLiteJobStore(self.path)
        self.addAsyncCleanup(self.store.close)
        await self.store.initialize()
        self.now = 1000.0
        clock = patch("app.stores.sqlite_store.time", SimpleNamespace(time=lambda: self.now))
        clock.start()
        self.addCleanup(clock.stop)

    async def test_window_survives_restart_and_duplicate_does_not_extend_it(self):
        session = "qq:FriendMessage:fixture"
        image, duplicate = await self.store.submit(("", "", session, [png()], "image"))
        self.assertFalse(duplicate)
        self.assertIsNone(await self.store.claim())
        self.assertIsNone(await self.store.move(image["id"], "Archive", None, session))
        self.now += 4
        await self.store.close()
        caption = ("caption", "", session, [], "caption")
        appended, duplicate = await self.store.submit(caption)
        self.assertEqual(appended, {**image, "batched": True})
        self.assertFalse(duplicate)
        self.now += 5
        self.assertEqual(await self.store.submit(caption), (image, True))
        self.assertIsNone(await self.store.claim())
        self.now += 1
        claimed = await self.store.claim()
        self.assertEqual((claimed["id"], claimed["original_text"]), (image["id"], "caption"))
        self.assertEqual([self.store.spool.get(ref) for ref in claimed["images"]], [png()])
        await self.store.finish(claimed, document="notes/test.md")
        self.assertEqual((await self.store.claim_notice())["id"], image["id"])
        await self.store.mark_notified(image["id"])
        self.now += 121
        self.assertIsNone(await self.store.claim_notice())
        self.assertEqual(await self.store.submit(caption), ({**image, "state": "succeeded"}, True))

    async def test_window_cap_and_session_isolation(self):
        session = "qq:FriendMessage:fixture"
        first, _ = await self.store.submit(("", "", session, [b"image"], "first"))
        for _ in range(4):
            self.now += 4
            caption, _ = await self.store.submit((str(self.now), "", session, [], str(self.now)))
            self.assertEqual(caption["id"], first["id"])
        other, _ = await self.store.submit(("separate", "", "qq:FriendMessage:other", [], "other"))
        video, _ = await self.store.submit(("", "https://b23.tv/example", session, [], "video"))
        claimed = [await self.store.claim(), await self.store.claim()]
        self.assertEqual({job["id"] for job in claimed}, {other["id"], video["id"]})
        self.now += 3
        self.assertIsNone(await self.store.claim())
        self.now += 1
        self.assertEqual((await self.store.claim())["id"], first["id"])

    async def test_tenth_image_opens_a_new_batch(self):
        session = "qq:FriendMessage:fixture"
        receipts = [(await self.store.submit(("", "", session, [bytes([i])], str(i))))[0]
                    for i in range(10)]
        self.assertEqual(len({row["id"] for row in receipts[:9]}), 1)
        self.assertNotEqual(receipts[0]["id"], receipts[9]["id"])
        self.assertEqual(len((await self.store.claim())["images"]), 9)
        self.assertIsNone(await self.store.claim())


@unittest.skipUnless(os.getenv("TEST_POSTGRES") == "1", "requires isolated test PostgreSQL")
class PostgresTests(unittest.IsolatedAsyncioTestCase):
    async def test_regroup_keeps_old_revision_until_completion(self):
        session = f"qq:FriendMessage:{uuid4()}"
        async with isolated_pool() as pool:
            await store.initialize(pool)
            image = base64.b64encode(png()).decode()
            capture = prepare(Capture(images=[image, image], reply_to=session), gateway=True)
            row, _ = await store.submit(pool, capture)
            job_id = row["id"]
            try:
                await pool.execute("UPDATE capture_jobs SET available_at=now() WHERE id=$1", job_id)
                job = await store.claim(pool)
                self.assertEqual(job["id"], job_id)
                self.assertTrue(await store.save_plan(pool, job, [(job_id, [0, 1])]))
                fields = {"title": "Fixture", "path": "Inbox", "tags": (), "warning": None}
                await store.save_note(pool, job, job_id, **fields, document="original")
                await store.finish(pool, job, document="original", path="Inbox")

                self.assertIsNotNone(await store.regroup(pool, job_id, "split", session))
                correction = await store.claim(pool)
                revision = correction["control_revision"]
                targets = [(uuid4(), [0]), (uuid4(), [1])]
                self.assertTrue(await store.save_plan(pool, correction, targets))
                self.assertEqual(await pool.fetchval("SELECT active_revision FROM capture_jobs WHERE id=$1", job_id), "")
                for index, (note, _) in enumerate(targets):
                    self.assertTrue(await store.save_note(pool, correction, note, **fields, document=f"copy-{index}"))
                correction.update(group_count=2, group_reason="manual_split")
                await store.finish_regroup(pool, correction, document="copy-0")
                self.assertEqual(await pool.fetchval("SELECT active_revision FROM capture_jobs WHERE id=$1", job_id),
                                 revision)
                self.assertEqual([r["document_id"] for r in await store.list_notes(pool, job_id, revision)],
                                 ["copy-0", "copy-1"])
                self.assertEqual((await store.list_notes(pool, job_id))[0]["document_id"], "original")
            finally:
                await pool.execute("DELETE FROM capture_jobs WHERE id=$1", job_id)

    async def test_move_targets_one_note_and_preserves_archive_on_error(self):
        session = f"qq:FriendMessage:{uuid4()}"
        async with isolated_pool() as pool:
            await store.initialize(pool)
            row, _ = await store.submit(pool, prepare(Capture(text="fixture", reply_to=session), gateway=True))
            job_id = row["id"]
            try:
                job = await store.claim(pool)
                first, second = uuid4(), uuid4()
                self.assertEqual(job["id"], job_id)
                self.assertTrue(await store.save_plan(pool, job, [(first, [0]), (second, [1])]))
                for index, note in enumerate((first, second), 1):
                    await store.save_note(pool, job, note, title=f"Note {index}", path="Inbox",
                                          tags=(), warning=None, document=f"doc-{index}")
                await store.finish(pool, job, document="doc-1", path="Inbox", group_count=2)
                self.assertIsNone(await store.move(pool, job_id, "Archive", None, session))
                self.assertIsNone(await store.move(pool, job_id, "Archive", 2, "qq:FriendMessage:other"))
                self.assertIsNotNone(await store.move(pool, job_id, "Archive", 2, session))
                await store.finish_move(pool, await store.claim(pool), document="moved-2")
                self.assertIsNotNone(await store.move(pool, job_id, "Missing", 1, session))
                await store.finish_move(pool, await store.claim(pool), error="move_destination_not_found", retry=False)
                batch = await pool.fetchrow("SELECT * FROM capture_jobs WHERE id=$1", job_id)
                self.assertEqual((batch["state"], batch["document_id"], batch["document_path"]),
                                 ("succeeded", "doc-1", "Inbox"))
                self.assertEqual(batch["control_error"], "move_destination_not_found")
                notes = await store.list_notes(pool, job_id)
                self.assertEqual([(note["document_id"], note["path"]) for note in notes],
                                 [("doc-1", "Inbox"), ("moved-2", "Archive")])
            finally:
                await pool.execute("DELETE FROM capture_jobs WHERE id=$1", job_id)

    async def test_archive_plan_survives_lease_replacement(self):
        async with isolated_pool() as pool:
            await store.initialize(pool)
            capture = prepare(Capture(text=str(uuid4())), gateway=False)
            row, _ = await store.submit(pool, capture)
            job = await store.claim(pool)
            self.assertEqual(job["id"], row["id"])
            note = uuid4()
            try:
                self.assertTrue(await store.save_plan(pool, job, [(note, [0])]))
                await pool.execute("UPDATE capture_jobs SET lease_until=now() WHERE id=$1", job["id"])
                current = await store.claim(pool)
                self.assertEqual(current["id"], job["id"])
                fields = {"title": "Fixture", "path": "Inbox", "tags": (), "warning": None, "document": "fixture"}
                self.assertFalse(await store.save_note(pool, job, note, **fields))
                self.assertTrue(await store.save_note(pool, current, note, **fields))
                records = await store.list_notes(pool, job["id"])
                self.assertEqual([(item["id"], item["state"]) for item in records], [(note, "succeeded")])
            finally:
                await pool.execute("DELETE FROM capture_jobs WHERE id=$1", job["id"])

    async def test_batch_concurrent_caption_receipts(self):
        session = f"qq:FriendMessage:{uuid4()}"
        async with isolated_pool() as pool:
            await store.initialize(pool)
            image = prepare(Capture(images=[base64.b64encode(png()).decode()], reply_to=session), gateway=True)
            first, _ = await store.submit(pool, image)
            caption = prepare(Capture(text="caption", reply_to=session), gateway=True)
            receipts = await asyncio.gather(*(store.submit(pool, caption) for _ in range(5)))
            self.assertEqual(sum(not duplicate for _, duplicate in receipts), 1)
            self.assertEqual({row["id"] for row, _ in receipts}, {first["id"]})
            self.assertIsNone(await store.claim(pool))
            await pool.execute("UPDATE capture_jobs SET available_at=now() WHERE id=$1", first["id"])
            job = await store.claim(pool)
            self.assertEqual((job["id"], job["original_text"], job["images"]), (first["id"], "caption", [png()]))
            await pool.execute("DELETE FROM capture_jobs WHERE id=$1", first["id"])

    async def test_concurrent_submission_expired_lease_and_callback(self):
        async with isolated_pool() as pool:
            await store.initialize(pool)
            capture = prepare(Capture(text=str(uuid4()), reply_to="qq:FriendMessage:fixture"), gateway=True)
            receipts = await asyncio.gather(*(store.submit(pool, capture) for _ in range(6)))
            job_id = receipts[0][0]["id"]
            self.assertEqual({row["id"] for row, _ in receipts}, {job_id})
            self.assertEqual(sum(not duplicate for _, duplicate in receipts), 1)
            active = await store.claim(pool)
            self.assertEqual(active["id"], job_id)
            self.assertIsNone(await store.claim(pool))
            await pool.execute("UPDATE capture_jobs SET lease_until=now() WHERE id=$1", job_id)
            reclaimed = await store.claim(pool)
            self.assertEqual(reclaimed["id"], job_id)
            self.assertNotEqual(reclaimed["lease_id"], active["lease_id"])
            await store.finish(pool, active, document="stale")
            await store.finish(pool, reclaimed, document="valid", warning="partial")
            row = await pool.fetchrow("SELECT * FROM capture_jobs WHERE id=$1", job_id)
            self.assertEqual((row["state"], row["document_id"], row["attempts"]), ("succeeded", "valid", 2))
            notice = await store.claim_notice(pool)
            self.assertEqual((notice["id"], notice["warning"]), (job_id, "partial"))
            self.assertIsNone(await store.claim_notice(pool))
