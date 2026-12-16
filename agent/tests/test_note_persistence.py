import asyncio
import errno
import hashlib
import re
import unittest
from datetime import UTC, datetime
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import AsyncMock, patch
from uuid import uuid4

import yaml

from app.processing import literal
from app.sinks.base import Note, NoteSinkError
from app.sinks.factory import PipelineSink
from app.sinks.markdown_vault import MarkdownVaultSink
from app.sinks.siyuan import SiyuanSink


class MarkdownPersistenceTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        temporary = TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.sink = MarkdownVaultSink(self.root)

    async def test_generated_images_resolve_after_move_without_changing_original_text(self):
        notes = PipelineSink(self.sink)
        job = {"id": uuid4(), "note_title": "Screenshot", "note_path": "Inbox",
               "created_at": datetime.now(UTC)}
        data = b"image bytes"
        asset = await notes.asset(data, job)
        self.assertEqual(asset, f"assets/capture-{hashlib.sha256(data).hexdigest()}.jpg")
        line = f"![截图]({asset})"
        original = literal(f"sample\n{line}")
        document = await notes.create(job, f"{original}\n\n{line}")
        for folder in ("Inbox", "Archive/June/Notes", "assets", "Archive"):
            (self.root / folder).mkdir(parents=True, exist_ok=True)
            if folder != "Inbox":
                document = await notes.move_note(str(job["id"]), document, folder)
            path = self.root / document
            text = path.read_text(encoding="utf-8")
            self.assertIn(original, text)
            link = re.fullmatch(r"!\[截图\]\((.+)\)", text.splitlines()[-1])[1]
            self.assertEqual((path.parent / link).read_bytes(), data)
            self.assertEqual(path.parent, self.root / folder)
            self.assertEqual(await notes.existing(job), document)
        self.assertEqual(len(list(self.root.rglob("*.md"))), 1)

    async def test_duplicate_asset_or_note_cannot_overwrite_user_data(self):
        self.assertEqual(await self.sink.upload_asset(b"first", "example.jpg"), "assets/example.jpg")
        self.assertEqual(await self.sink.upload_asset(b"first", "example.jpg"), "assets/example.jpg")
        with self.assertRaisesRegex(NoteSinkError, "markdown_asset_conflict"):
            await self.sink.upload_asset(b"second", "example.jpg")
        self.assertEqual((self.root / "assets/example.jpg").read_bytes(), b"first")

        first_key, second_key = "abc123456789-first", "abc123456789-second"
        note = Note("Name", "first body", first_key)
        path = self.root / await self.sink.upsert_note(note)
        edited = path.read_bytes() + b"\nEdited by user."
        path.write_bytes(edited)
        await self.sink.upsert_note(note)
        with self.assertRaisesRegex(NoteSinkError, "markdown_note_conflict"):
            await self.sink.upsert_note(Note("Name", "other body", second_key))
        self.assertEqual(path.read_bytes(), edited)
        self.assertIsNone(await self.sink.find_capture(second_key))

    async def test_plain_note_can_move_on_volumes_without_hard_links(self):
        (self.root / "Archive").mkdir()
        with patch("app.sinks.markdown_vault.os.link", side_effect=OSError(errno.ENOTSUP, "no links")):
            source = self.root / await self.sink.upsert_note(Note("Note", "body", "capture"))
            content = source.read_bytes() + b"\nLocal edits.\n"
            source.write_bytes(content)
            moved = await self.sink.reorganize("capture", path="Archive")
            self.assertFalse(source.exists())
            self.assertEqual((self.root / moved).read_bytes(), content)
            self.assertEqual(await self.sink.find_capture("capture"), moved)

    async def test_deleted_or_replaced_file_is_never_treated_as_already_archived(self):
        note = Note("Name", "saved", "capture")
        path = self.root / await self.sink.upsert_note(note)
        path.unlink()
        self.assertIsNone(await self.sink.find_capture("capture"))
        self.assertEqual(await self.sink.search_related("saved"), [])
        self.assertEqual(self.root / await self.sink.upsert_note(note), path)
        path.write_bytes(b"new file created by the user")
        with self.assertRaisesRegex(NoteSinkError, "markdown_note_conflict"):
            await self.sink.find_capture("capture")
        with self.assertRaisesRegex(NoteSinkError, "markdown_note_conflict"):
            await self.sink.upsert_note(note)
        self.assertEqual(path.read_bytes(), b"new file created by the user")

    async def test_concurrent_retries_from_two_workers_publish_only_one_note(self):
        second_worker = MarkdownVaultSink(self.root)
        first, second = await asyncio.gather(
            self.sink.upsert_note(Note("First", "Body 1", "job-id")),
            second_worker.upsert_note(Note("Second", "Body 2", "job-id")),
        )
        self.assertEqual(first, second)
        self.assertEqual(list(self.root.rglob("*.md")), [self.root / first])
        self.assertEqual(await self.sink.find_capture("job-id"), first)

    async def test_long_multibyte_title_preserves_metadata_and_links(self):
        title = "# 项目: " + "收录" * 60
        note = Note(title, "specificword", "job-id", tags=("yes", "资料/文章"))
        path = self.root / await self.sink.upsert_note(note)
        self.assertLessEqual(len(path.name.encode("utf-8")), 255)
        metadata = yaml.safe_load(path.read_text(encoding="utf-8").split("---\n")[1])
        self.assertEqual(metadata["title"], title)
        self.assertEqual(metadata["tags"], list(note.tags))
        self.assertEqual(set((await self.sink.list_taxonomy()).tags), set(note.tags))
        result, = await self.sink.search_related("specificword: https://example.org/")
        self.assertEqual(self.sink.format_link(result), f"[[{path.stem}|{title}]]")


class SiyuanPersistenceTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.sink = SiyuanSink(None, token="fixture", notebook="20261201000000-abcdefg")
        self.key = str(uuid4())
        self.created = datetime(2026, 12, 16, tzinfo=UTC)
        self.note = Note("Same title", "Body", self.key, metadata={"created_at": self.created})
        self.job = {"id": self.key, "created_at": self.created, "note_title": self.note.title}
        self.expected = self.sink.document_id(self.job)

    async def test_same_title_keeps_existing_and_uses_stable_alternative(self):
        other = "20261201000000-1234567"
        self.sink.call = AsyncMock(side_effect=[[other], [], self.expected, None, [other], [self.expected]])
        self.assertEqual(await self.sink.upsert_note(self.note), self.expected)
        calls = self.sink.call.await_args_list
        self.assertEqual(calls[2].args, ("filetree/createDocWithMd",))
        path = calls[2].kwargs["json"]["path"]
        self.assertEqual(path, f"{self.sink.path_for(self.job)} - {self.expected}")
        self.assertEqual(await self.sink.upsert_note(self.note), self.expected)
        self.assertEqual(calls[-1].kwargs["json"]["path"], path)
        self.assertNotIn("block/updateBlock", [call.args[0] for call in calls])

    async def test_retry_never_rewrites_existing_document(self):
        self.sink.call = AsyncMock(return_value=[self.expected])
        self.assertEqual(await self.sink.upsert_note(self.note), self.expected)
        self.sink.call.assert_awaited_once()

    async def test_malformed_create_response_is_not_a_success(self):
        self.sink.call = AsyncMock(side_effect=[[], None])
        with self.assertRaisesRegex(NoteSinkError, "siyuan_invalid_response"):
            await self.sink.upsert_note(self.note)
        self.assertEqual(self.sink.call.await_count, 2)

    async def test_ambiguous_alternative_path_returns_error_without_modification(self):
        self.sink.call = AsyncMock(return_value=["20261201000000-1234567"])
        with self.assertRaisesRegex(NoteSinkError, "siyuan_path_conflict"):
            await self.sink.upsert_note(self.note)
        self.assertEqual([call.args[0] for call in self.sink.call.await_args_list],
                         ["filetree/getIDsByHPath", "filetree/getIDsByHPath"])
