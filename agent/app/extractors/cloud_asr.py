"""OpenAI Audio-compatible cloud transcription adapter."""

from __future__ import annotations

import os
from urllib.parse import urlsplit

import httpx


MAX_AUDIO_BYTES = 25 * 1024 * 1024


def configured() -> bool:
    return all(os.getenv(name, "") for name in ("ASR_BASE_URL", "ASR_API_KEY", "ASR_MODEL"))


async def transcribe(client: httpx.AsyncClient, audio: bytes, *, filename: str = "audio.bin") -> str | None:
    if len(audio) > MAX_AUDIO_BYTES or not configured():
        return None
    base_url = os.getenv("ASR_BASE_URL", "").rstrip("/")
    parts = urlsplit(base_url)
    if parts.scheme != "https" or not parts.hostname or parts.username or parts.password:
        return None
    response = await client.post(
        f"{base_url}/audio/transcriptions",
        headers={"Authorization": f"Bearer {os.environ['ASR_API_KEY']}"},
        data={"model": os.environ["ASR_MODEL"]},
        files={"file": (filename, audio, "application/octet-stream")},
        timeout=120,
    )
    response.raise_for_status()
    payload = response.json()
    text = payload.get("text") if isinstance(payload, dict) else None
    return str(text).strip()[:120000] if text else None
