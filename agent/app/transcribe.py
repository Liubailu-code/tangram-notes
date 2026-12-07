import os
import sys
from pathlib import Path

import av
import numpy as np
from faster_whisper import WhisperModel
from faster_whisper.utils import download_model
from huggingface_hub.errors import LocalEntryNotFoundError

from .extractors.audio import WHISPER_MODELS

MODEL_CACHE = "/models"
REQUIRED_MODEL_FILES = ("config.json", "model.bin", "tokenizer.json")


def audio_samples(path, limit, *, container_format="mov", strict=False):
    resampler = av.AudioResampler(format="s16", layout="mono", rate=16000)
    output = np.empty(limit * 16000, dtype=np.int16)
    end = 0
    options = {"protocol_whitelist": "file"} if strict else None

    def append(frames):
        nonlocal end
        for converted in frames:
            samples = converted.to_ndarray().reshape(-1)
            available = len(output) - end
            if strict and len(samples) > available:
                raise ValueError("audio duration exceeds limit")
            size = min(len(samples), available)
            output[end:end + size] = samples[:size]
            end += size

    with av.open(path, format=container_format, options=options) as container:
        if not container.streams.audio:
            raise ValueError("no audio stream")
        has_frames = False
        for frame in container.decode(audio=0):
            has_frames = True
            append(resampler.resample(frame))
            if not strict and end == len(output):
                return output.astype(np.float32) / 32768
        if strict and has_frames:
            append(resampler.resample(None))
    if strict and not end:
        raise ValueError("empty audio stream")
    return output[:end].astype(np.float32) / 32768


def model_snapshot(size, *, offline):
    snapshot = Path(download_model(size, cache_dir=MODEL_CACHE, local_files_only=offline))
    for name in REQUIRED_MODEL_FILES:
        file = snapshot / name
        if not file.is_file() or file.stat().st_size == 0:
            raise FileNotFoundError(f"model cache is missing {name}")
    return str(snapshot)


def cached_model(size):
    return WhisperModel(model_snapshot(size, offline=True), device="cpu", compute_type="int8",
                        cpu_threads=2, local_files_only=True)


def main(args):
    if args in (["--prefetch"], ["--check-cache"]):
        size = os.getenv("WHISPER_MODEL_SIZE", "small")
        if size not in WHISPER_MODELS:
            return 78
        try:
            model_snapshot(size, offline=args == ["--check-cache"])
        except (ValueError, OSError, LocalEntryNotFoundError) as error:
            if args == ["--prefetch"]:
                print(f"Model cache preparation failed: {type(error).__name__}", file=sys.stderr)
            return 78
        return 0
    path, size, limit, *flags = args
    if flags:
        if len(flags) != 2 or flags[0] != "--offline-format" or flags[1] not in {"wav", "ogg", "mp3"}:
            return 64
        try:
            clips = audio_samples(path, int(limit), container_format=flags[1], strict=True)
        except (ValueError, OSError, av.error.FFmpegError):
            return 64
        try:
            model = cached_model(size)
        except (ValueError, OSError, RuntimeError, LocalEntryNotFoundError):
            return 78
    else:
        clips = audio_samples(path, int(limit))
        model = WhisperModel(size, device="cpu", compute_type="int8", cpu_threads=2, download_root=MODEL_CACHE)
    segments, _ = model.transcribe(clips, beam_size=1, vad_filter=True)
    length = 0
    for segment in segments:
        print(segment.text)
        length += len(segment.text)
        if length >= 24000:
            break
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
