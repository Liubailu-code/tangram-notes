import json
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch
from uuid import UUID

from app.core.orchestrator import completed_documents, process_capture
from app.core.splitter import parse_group_plan
from app.processing import ProcessingError
from app.sinks.base import Taxonomy
from app.stores.sqlite_store import SQLiteJobStore
from test_stack import png


class SemanticBatchTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.store = SQLiteJobStore(Path(directory.name) / "captures.sqlite3", lease_seconds=10)
        self.addAsyncCleanup(self.store.close)
        self.now = 1000.0
        clock = patch("app.stores.sqlite_store.time", SimpleNamespace(time=lambda: self.now))
        clock.start()
        self.addCleanup(clock.stop)
        await self.store.initialize()
        self.vlm = SimpleNamespace(url="https://vision.example", run_json=AsyncMock(
            return_value={"ocr_excerpt": "Two different topics."}), run=AsyncMock())
        self.notes = SimpleNamespace(
            existing=AsyncMock(return_value=None), asset=AsyncMock(return_value="assets/image.jpg"),
            create=AsyncMock(side_effect=lambda job, body: f"note-{job['id']}"),
            list_taxonomy=AsyncMock(return_value=Taxonomy(paths=("Research",))),
            search_related=AsyncMock(return_value=[]),
        )

    async def capture(self, caption=""):
        row, _ = await self.store.submit((caption, "", "", [png(), png()], "fixture"))
        return row["id"], await self.claim()

    async def claim(self):
        job = await self.store.claim()
        job["images"] = [self.store.spool.get(ref) for ref in job["images"]]
        return job

    async def test_resume_after_lost_sink_response(self):
        batch_id, job = await self.capture("Filed together from chat")
        llm = SimpleNamespace(url="https://language.example", run_json=AsyncMock(side_effect=[
            {"groups": [[1], [0]]},
            {"title": "First", "path": "Research", "confidence": 1, "markdown": "First body"},
            {"title": "Second", "path": "Research", "confidence": 1, "markdown": "Second body"},
        ]), run=AsyncMock())
        written = {}

        async def create(child, body):
            key = (child["note_path"], str(child["id"]))
            written[key] = body
            if len(written) == 2:
                raise ProcessingError("lost_write_response")
            return str(child["id"])

        self.notes.create.side_effect = create
        self.notes.existing.side_effect = lambda child: (
            str(child["id"]) if (child.get("note_path"), str(child["id"])) in written else None)
        with self.assertRaisesRegex(ProcessingError, "lost_write_response"):
            await process_capture(job, None, self.notes, llm, self.vlm, False, self.store)
        groups = await self.store.list_notes(batch_id)
        self.assertEqual([json.loads(group["image_indexes"]) for group in groups], [[0], [1]])
        self.assertEqual([group["state"] for group in groups], ["succeeded", "pending"])
        self.assertEqual(groups[1]["path"], "Research")

        self.now += 11
        await self.store.close()
        retried = await self.claim()
        self.assertFalse(await self.store.save_note(job, groups[1]["id"], title=None, path=None,
                                                    tags=(), warning=None, document="stale"))
        # Reconciliation requires no retained image for the group already present in the sink.
        retried["images"] = [None, None]
        primary, warning = await process_capture(retried, None, self.notes, llm, self.vlm, False, self.store)
        self.assertIsNone(warning)
        self.assertEqual(retried["group_count"], 2)
        self.assertEqual(primary, groups[0]["id"])
        self.assertNotEqual(UUID(batch_id), UUID(primary))
        self.assertEqual(self.notes.create.await_count, 2)
        self.assertEqual(llm.run_json.await_count, 3)
        self.vlm.run.assert_not_awaited()
        self.assertEqual([note["title"] for note in completed_documents(await self.store.list_notes(batch_id))],
                         ["First", "Second"])

    async def test_incomplete_vision_result_falls_back_to_single_note(self):
        batch_id, job = await self.capture()
        self.vlm.run_json.side_effect = [{"topic": "One"}, None]
        llm = SimpleNamespace(url="https://language.example", run_json=AsyncMock(
            return_value={"title": "Archive", "markdown": "Kept together"}))
        document, warning = await process_capture(job, None, self.notes, llm, self.vlm, False, self.store)
        self.assertEqual(document, f"note-{batch_id}")
        self.assertEqual(warning, "image_analysis_unavailable")
        self.assertEqual(job["group_count"], 1)
        self.assertEqual(self.notes.asset.await_count, 2)
        self.assertEqual(llm.run_json.await_count, 1)  # Organization only; grouping is skipped.

    def test_group_plan_rejects_invalid_partitions(self):
        for groups in ([[0, 0, 1]], [[0], [1.0]], [[0], [True]], [[0]], [[0, 2]], [[0], []]):
            with self.subTest(groups=groups):
                self.assertIsNone(parse_group_plan({"groups": groups}, 2))
        self.assertEqual(parse_group_plan({"groups": [[2], [1, 0]]}, 3).groups, ((0, 1), (2,)))
