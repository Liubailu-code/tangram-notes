import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import AsyncMock

from app.processing import ProcessingError, SiYuan
from app.sinks.base import Note, NoteSinkError
from app.sinks.markdown_vault import MarkdownVaultSink


class MarkdownMoveTests(unittest.IsolatedAsyncioTestCase):
    async def test_collision_preserves_both_files(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            sink = MarkdownVaultSink(root)
            source = root / await sink.upsert_note(Note("Fixture", "original note", "fixture"))
            folder = root / "Archive"
            folder.mkdir()
            unrelated = folder / source.name
            unrelated.write_text("existing note", encoding="utf-8")
            with self.assertRaisesRegex(NoteSinkError, "move_destination_conflict"):
                await sink.reorganize("fixture", path="Archive")
            self.assertIn("original note", source.read_text(encoding="utf-8"))
            self.assertEqual(unrelated.read_text(encoding="utf-8"), "existing note")

    async def test_recovers_move_after_file_moved_before_index_commit(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            sink = MarkdownVaultSink(root)
            source = root / await sink.upsert_note(Note("Fixture", "unchanged", "fixture"))
            folder = root / "Archive"
            folder.mkdir()
            target = source.rename(folder / source.name)
            relative = target.relative_to(root).as_posix()
            self.assertEqual(await sink.reorganize("fixture", path="Archive"), relative)
            self.assertEqual(await sink.find_capture("fixture"), relative)
            self.assertEqual(await sink.reorganize("fixture", path="Archive"), relative)
            self.assertIn("unchanged", target.read_text(encoding="utf-8"))


class SiYuanMoveTests(unittest.IsolatedAsyncioTestCase):
    async def test_move_uses_document_ids_and_confirms_destination(self):
        notes = SiYuan(None, "fixture", "20261112090001-abcdefg")
        source = "20261112090002-abcdefg"
        target = "20261112090003-abcdefg"
        notes.call = AsyncMock(side_effect=["/Inbox/Example", [target], None, "/Archive/Example",
                                          "/Archive/Example"])
        self.assertEqual(await notes.move_note("fixture", source, "Archive"), source)
        self.assertEqual(await notes.move_note("fixture", source, "Archive"), source)
        self.assertEqual(notes.call.await_args_list[2].args, ("filetree/moveDocsByID",))
        self.assertEqual(notes.call.await_args_list[2].kwargs, {"json": {"fromIDs": [source], "toID": target}})
        self.assertEqual(notes.call.await_count, 5)

    async def test_ambiguous_destination_does_not_mutate(self):
        notes = SiYuan(None, "fixture", "20261112090001-abcdefg")
        notes.call = AsyncMock(side_effect=["/Inbox/Example", ["20261112090003-abcdefg",
                                                               "20261112090004-abcdefg"]])
        with self.assertRaisesRegex(ProcessingError, "move_destination_ambiguous"):
            await notes.move_note("fixture", "20261112090002-abcdefg", "Archive")
        self.assertEqual(notes.call.await_count, 2)
