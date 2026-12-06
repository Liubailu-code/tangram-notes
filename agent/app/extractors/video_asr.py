"""Routing contract for cloud or local video/audio transcription."""

from __future__ import annotations

import os


def transcription_mode() -> str:
    return os.getenv("ASR_MODE", "cloud" if os.getenv("ASR_BASE_URL") else "disabled")
