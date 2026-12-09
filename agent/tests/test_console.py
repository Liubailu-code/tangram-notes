import asyncio
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import AsyncMock, patch
from uuid import UUID

import httpx

from app.entrypoints import lite_app
from app.main import app as full_app
from app.stores.sqlite_store import SQLiteJobStore


class ConsoleTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.store = SQLiteJobStore(Path(directory.name) / "console.sqlite3")
        self.addAsyncCleanup(self.store.close)
        await self.store.initialize()
        config = patch.dict("os.environ", {"INTERNAL_API_TOKEN": "p" * 40, "GATEWAY_API_TOKEN": "g" * 40,
                                           "CONSOLE_AUTH_MODE": "token"})
        config.start()
        self.addCleanup(config.stop)
        runtime = patch.object(lite_app.runtime, "store", self.store)
        runtime.start()
        self.addCleanup(runtime.stop)
        self.personal = {"X-Internal-Token": "p" * 40}
        self.gateway = {"X-Internal-Token": "g" * 40}
        self.client = httpx.AsyncClient(transport=httpx.ASGITransport(app=lite_app.app),
                                        base_url="http://fixture.test")
        self.addAsyncCleanup(self.client.aclose)

    async def test_console_is_static_and_admin_routes_reject_gateway(self):
        response = await self.client.get("/console")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers["cache-control"], "no-store")
        self.assertIn("frame-ancestors 'none'", response.headers["content-security-policy"])
        for asset in ("console.js", "console.css", "mark.svg"):
            self.assertEqual((await self.client.get(f"/console-assets/{asset}")).status_code, 200)
        self.assertEqual((await self.client.get("/console-assets/other.js")).status_code, 422)
        for method, path in (("GET", "/dashboard"), ("GET", "/setup"), ("POST", "/setup/check"),
                             ("POST", "/api/v1/admin/jobs/00000000-0000-0000-0000-000000000001/retry"),
                             ("GET", "/api/v1/admin/jobs/00000000-0000-0000-0000-000000000001")):
            self.assertEqual((await self.client.request(method, path)).status_code, 401)
            self.assertEqual((await self.client.request(method, path, headers=self.gateway)).status_code, 403)

    async def test_filter_detail_and_single_retry_preserve_notes(self):
        job, _ = await self.store.submit(("private source", "", "", [], "fixture"))
        job_id = job["id"]
        lease = await self.store.claim()
        await self.store.save_plan(lease, [(UUID(job_id), [0])])
        await self.store.save_note(lease, job_id, title="Saved part", path="Inbox", tags=(),
                                   warning=None, document="fixture")
        await self.store.finish(lease, error="processing_error", retry=False)
        failed = await self.client.get("/dashboard?state=failed", headers=self.personal)
        self.assertEqual(failed.json()["items"][0]["id"], job_id)
        self.assertNotIn("private source", failed.text)
        detail = await self.client.get(f"/api/v1/admin/jobs/{job_id}", headers=self.personal)
        self.assertEqual(detail.json()["documents"][0]["title"], "Saved part")
        self.assertNotIn("private source", detail.text)
        results = await asyncio.gather(*(self.client.post(f"/api/v1/admin/jobs/{job_id}/retry",
                                                           headers=self.personal) for _ in range(2)))
        self.assertEqual(sorted(result.status_code for result in results), [202, 409])
        row = await self.store.get(job_id)
        self.assertEqual((row["state"], row["attempts"], row["error"]), ("queued", 0, None))
        self.assertEqual((await self.store.list_notes(job_id))[0]["document_id"], "fixture")
        self.assertEqual((await self.client.get("/dashboard?state=failed", headers=self.personal)).json(),
                         {"items": []})

    async def test_full_console_keeps_setup_and_queries_personal_only(self):
        pool = AsyncMock()
        pool.fetch.return_value = []
        state = full_app.state
        with patch.object(state, "token", "p" * 40, create=True), patch.object(
                state, "gateway_token", "g" * 40, create=True), patch.object(
                state, "pool", pool, create=True), patch.object(state, "redis", None, create=True):
            transport = httpx.ASGITransport(app=full_app)
            async with httpx.AsyncClient(transport=transport, base_url="http://fixture.test") as client:
                self.assertEqual((await client.get("/dashboard", headers=self.gateway)).status_code, 403)
                pool.fetch.assert_not_awaited()
                dashboard = await client.get("/dashboard?state=running&limit=500", headers=self.personal)
                self.assertEqual(dashboard.json(), {"items": []})
                self.assertEqual(pool.fetch.await_args.args[1:], ("running", 100))
                response = await client.get("/setup", headers=self.personal)
                self.assertEqual(response.json()["check_target"], "postgres")
                self.assertNotIn("siyuan_base_url", response.json())
