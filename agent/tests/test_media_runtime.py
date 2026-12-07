"""Media-image checks requiring PyAV but not a downloaded model."""

import os
import unittest
import wave
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch


@unittest.skipUnless(os.getenv("TEST_MEDIA_RUNTIME") == "1", "requires media-image dependencies")
class MediaRuntimeTests(unittest.TestCase):
    def test_native_wav_decoder_resamples_and_enforces_duration(self):
        from app.transcribe import audio_samples, main

        with TemporaryDirectory() as directory:
            path = Path(directory) / "synthetic.wav"
            with wave.open(str(path), "wb") as recording:
                recording.setparams((1, 2, 8000, 0, "NONE", "not compressed"))
                recording.writeframes(b"\x00\x10" * 8000)
            audio = audio_samples(str(path), 1, container_format="wav", strict=True)
            self.assertEqual(len(audio), 16000)
            self.assertAlmostEqual(float(audio[8000]), 0.125, places=3)
            with wave.open(str(path), "wb") as recording:
                recording.setparams((1, 2, 8000, 0, "NONE", "not compressed"))
                recording.writeframes(b"\x00\x10" * 12000)
            with patch("app.transcribe.cached_model") as model:
                self.assertEqual(main([str(path), "tiny", "1", "--offline-format", "wav"]), 64)
                model.assert_not_called()

    def test_read_only_offline_lookup_reports_missing_cache(self):
        from app.transcribe import main

        with TemporaryDirectory() as directory, patch.dict("os.environ", {"WHISPER_MODEL_SIZE": "tiny"}), patch(
                "app.transcribe.MODEL_CACHE", directory):
            self.assertEqual(main(["--check-cache"]), 78)

    def test_cache_check_requires_all_files_without_loading_weights(self):
        from app.transcribe import main

        with TemporaryDirectory() as directory, patch.dict("os.environ", {"WHISPER_MODEL_SIZE": "tiny"}):
            root = Path(directory)
            with patch("app.transcribe.download_model", return_value=directory) as download, patch(
                    "app.transcribe.WhisperModel") as load:
                self.assertEqual(main(["--check-cache"]), 78)
                for name in ("config.json", "model.bin", "tokenizer.json"):
                    (root / name).write_bytes(b"x")
                self.assertEqual(main(["--check-cache"]), 0)
                download.assert_called_with("tiny", cache_dir="/models", local_files_only=True)
                load.assert_not_called()
