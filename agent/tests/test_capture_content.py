import io
import unittest
from datetime import UTC, datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import UUID, uuid4

from PIL import Image

from app.processing import normalize_image, process
from app.sinks.base import Taxonomy
from app.sinks.factory import PipelineSink


class CaptureContentTests(unittest.IsolatedAsyncioTestCase):
    async def test_heading_names_the_note_without_copying_body_text_to_metadata(self):
        sink = PipelineSink(SimpleNamespace(upsert_note=AsyncMock(return_value="note")))
        job = {"id": uuid4(), "created_at": datetime.now(UTC), "original_text": "## 设计复盘\nPRIVATE"}
        await sink.create(job, "body")
        self.assertEqual(job["note_title"], "设计复盘")
        unnamed = []
        for prefix in ("aaaaaa", "bbbbbb"):
            other = {"id": UUID(prefix + "0" * 26), "created_at": job["created_at"], "original_text": "PRIVATE"}
            await sink.create(other, "body")
            self.assertNotIn("PRIVATE", other["note_title"])
            unnamed.append(other["note_title"])
        self.assertNotEqual(*unnamed)

    async def test_structured_note_keeps_video_url_separate_from_caption(self):
        notes = SimpleNamespace(existing=AsyncMock(return_value=None), create=AsyncMock(return_value="note"),
                                list_taxonomy=AsyncMock(return_value=Taxonomy()))
        llm = SimpleNamespace(url="fixture", run_json=AsyncMock(return_value={"title": "Clip", "markdown": "Summary"}))
        job = {"id": uuid4(), "images": [], "original_text": "Caption", "video_url": "https://b23.tv/test"}
        document, warning = await process(job, None, notes, llm, None, False)
        self.assertEqual((document, warning), ("note", "video_processing_disabled"))
        body = notes.create.await_args.args[1]
        for snippet in ("Summary", "Caption", "<https://b23.tv/test>"):
            self.assertIn(snippet, body)

    def test_screenshot_alpha_and_phone_orientation_survive_conversion_to_jpeg(self):
        image = Image.new("RGBA", (32, 16), (0, 0, 0, 0))
        image.paste((0, 0, 0, 255), (16, 0, 32, 16))
        data = io.BytesIO()
        image.save(data, format="PNG")
        with Image.open(io.BytesIO(normalize_image(data.getvalue()))) as saved:
            self.assertGreater(min(saved.getpixel((4, 8))), 240)
            self.assertLess(max(saved.getpixel((20, 8))), 15)

        data = io.BytesIO()
        exif = Image.Exif()
        exif[274] = 6
        image.convert("RGB").save(data, "JPEG", exif=exif)
        with Image.open(io.BytesIO(normalize_image(data.getvalue()))) as saved:
            self.assertEqual(saved.size, (16, 32))
