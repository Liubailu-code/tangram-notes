"""The two console routes must present the same paged view of archived metadata."""

import os
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch
from uuid import uuid4

import httpx

from postgres_fixture import isolated_pool
from app import store
from app.entrypoints import lite_app
from app.main import app as full_app
from app.stores.base import AssetSpool
from app.stores.history import HistoryQuery
from app.stores.postgres_store import PostgresJobStore
from app.stores.sqlite_store import SQLiteJobStore


HISTORY = "/api/v1/admin/history"
PERSONAL = "p" * 40
GATEWAY = "g" * 40


class HistoryCases:
    async def connect_api(self, app):
        self.client = await self.enterAsyncContext(httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://fixture.test"))

    async def history(self, **query):
        response = await self.client.post(HISTORY, json=query, headers={"X-Internal-Token": PERSONAL})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.headers["cache-control"], "no-store")
        self.assertNotIn("private original text", response.text)
        return response.json()

    async def submit(self, images=()):
        row, _ = await self.jobs.submit(("private original text", "", "", images, uuid4().hex))
        return row["id"]

    async def test_access_empty_results_and_bounds(self):
        self.assertEqual((await self.client.post(HISTORY, json={})).status_code, 401)
        denied = await self.client.post(HISTORY, json={}, headers={"X-Internal-Token": GATEWAY})
        self.assertEqual(denied.status_code, 403)
        self.assertEqual(await self.history(view="notes"), {
            "items": [], "total": 0, "folders": [], "tags": [],
            "counts": {"succeeded": 0, "queued": 0, "running": 0, "failed": 0, "notes": 0},
        })
        for query in ({"limit": 0}, {"limit": 101}, {"offset": -1}, {"search": "x" * 257},
                      {"tag": "bad\x00tag"}, {"sort": "unknown"}, {"state": "pending"}, {"other": 1}):
            with self.subTest(query=query):
                response = await self.client.post(HISTORY, json=query, headers={"X-Internal-Token": PERSONAL})
                self.assertEqual(response.status_code, 422)

    async def test_job_counts_order_filter_and_literal_search(self):
        failed = await self.submit()
        await self.jobs.finish(await self.jobs.claim(), error="sink_unavailable", retry=False)
        archived = await self.submit()
        await self.jobs.finish(await self.jobs.claim(), document="Doc.md", title="Metric 50%_Paid",
                               path="Research", tags=("中文标签",))
        await self.submit()
        await self.jobs.claim()
        await self.submit()

        result = await self.history(sort="failed_first", limit=3)
        self.assertEqual(result["total"], 4)
        self.assertEqual(result["counts"], {"succeeded": 1, "running": 1, "queued": 1, "failed": 1, "notes": 1})
        self.assertEqual([item["state"] for item in result["items"]], ["failed", "running", "queued"])
        self.assertEqual((await self.history(state="active"))["total"], 2)
        self.assertEqual((await self.history(search="UNAVAILABLE"))["items"][0]["id"], str(failed))
        self.assertEqual((await self.history(search="private original text"))["total"], 0)
        for term in ("  pAiD ", "中文", "research", "Doc.md", str(archived), "%_"):
            with self.subTest(term=term):
                filtered = await self.history(search=term)
                self.assertEqual(filtered["total"], 1)
                self.assertEqual(filtered["items"][0]["id"], str(archived))
                self.assertEqual(filtered["items"][0]["document_tags"], ["中文标签"])
                self.assertNotIn("matches", filtered["items"][0])
        self.assertEqual((await self.history(state="failed", search="中文"))["total"], 0)

    async def test_empty_page_preserves_filtered_total(self):
        await self.submit()
        await self.jobs.finish(await self.jobs.claim(), error="unavailable", retry=False)
        await self.submit()
        for search in ("", "unavailable"):
            page = await self.jobs.history(HistoryQuery(state="failed", search=search, limit=1, offset=1))
            self.assertEqual(page["items"], [])
            self.assertEqual(page["total"], 1)

    async def test_note_facets_and_search_follow_active_revision_and_single_notes(self):
        await self.submit()
        await self.jobs.finish(await self.jobs.claim(), document="solo", title="Solo", tags=("共同",))

        batch = await self.submit([b"first", b"second"])
        job = await self.jobs.claim()
        previous = uuid4()
        await self.jobs.save_plan(job, [(previous, [0, 1])])
        await self.jobs.save_note(job, previous, title="Previous", path="Old", tags=("旧",),
                                  warning=None, document="previous")
        await self.jobs.finish(job, document="previous", title="Previous", path="Old", tags=("旧",))
        self.assertIsNotNone(await self.jobs.regroup(batch, "split", ""))
        split = await self.jobs.claim()
        first, second = uuid4(), uuid4()
        await self.jobs.save_plan(split, [(first, [0]), (second, [1])])
        await self.jobs.save_note(split, first, title="第一篇", path="Inbox", tags=("共同",),
                                  warning=None, document="one")
        await self.jobs.save_note(split, second, title="第二篇", path="Archive", tags=("技术", "共同"),
                                  warning=None, document="two")
        split.update(group_count=2, group_reason="manual_split", note_title="第一篇",
                     note_path="Inbox", note_tags=("共同",))
        await self.finish_split(split)

        result = await self.history(view="notes", sort="oldest")
        self.assertEqual((result["total"], result["counts"]["succeeded"], result["counts"]["notes"]), (3, 2, 3))
        self.assertEqual([(row["document_id"], row["note_index"]) for row in result["items"]],
                         [("solo", 1), ("one", 1), ("two", 2)])
        self.assertEqual(dict(result["folders"]), {"Inbox": 2, "Archive": 1})
        self.assertEqual(dict(result["tags"]), {"共同": 3, "技术": 1})
        previous_page = await self.history(view="notes", folder="Inbox", offset=2)
        self.assertEqual((previous_page["items"], previous_page["total"]), ([], 2))
        self.assertEqual((await self.history(view="notes", search="Previous"))["total"], 0)
        self.assertEqual((await self.history(view="notes", tag="技"))["total"], 0)
        self.assertEqual((await self.history(view="notes", tag="技术", folder="Inbox"))["total"], 0)
        filtered = await self.history(view="notes", folder="Archive", tag="技术", search="第二")
        self.assertEqual(filtered["total"], 1)
        self.assertEqual(filtered["items"][0]["id"], str(batch))
        self.assertEqual(filtered["items"][0]["note_index"], 2)
        self.assertEqual(filtered["items"][0]["document_tags"], ["技术", "共同"])


class SQLiteHistoryTests(HistoryCases, unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        root = Path(self.enterContext(TemporaryDirectory()))
        self.jobs = SQLiteJobStore(root / "history.sqlite3")
        self.addAsyncCleanup(self.jobs.close)
        await self.jobs.initialize()
        self.enterContext(patch.dict(os.environ, {
            "INTERNAL_API_TOKEN": PERSONAL, "GATEWAY_API_TOKEN": GATEWAY, "CONSOLE_AUTH_MODE": "token"}))
        self.enterContext(patch.object(lite_app.runtime, "store", self.jobs))
        await self.connect_api(lite_app.app)

    async def finish_split(self, job):
        await self.jobs.finish_regroup(job, document="one")

    async def test_can_reach_older_entries_outside_the_first_hundred(self):
        oldest = await self.submit()
        await self.jobs.finish(await self.jobs.claim(), title="Oldest", document="archived")
        for _ in range(100):
            await self.submit()
        page = await self.history(limit=100, offset=100)
        self.assertEqual(page["total"], 101)
        self.assertEqual([item["id"] for item in page["items"]], [oldest])
        self.assertEqual((await self.history(search="Oldest"))["total"], 1)


@unittest.skipUnless(os.getenv("TEST_POSTGRES") == "1", "requires isolated test PostgreSQL")
class PostgresHistoryTests(HistoryCases, unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        pool = await self.enterAsyncContext(isolated_pool())
        await store.initialize(pool)
        self.jobs = PostgresJobStore(pool)
        spool = AssetSpool(self.enterContext(TemporaryDirectory()))
        self.enterContext(patch.object(store, "asset_spool", return_value=spool))
        for name, value in (("token", PERSONAL), ("gateway_token", GATEWAY), ("pool", pool), ("redis", None)):
            self.enterContext(patch.object(full_app.state, name, value, create=True))
        await self.connect_api(full_app)

    async def finish_split(self, job):
        await store.finish_regroup(self.jobs.pool, job, document="one")
