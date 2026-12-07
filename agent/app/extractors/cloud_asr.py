"""OpenAI Audio-compatible cloud transcription adapter."""

from __future__ import annotations

import asyncio
import json
import os
from urllib.parse import urlsplit

import httpx

from .audio import MAX_AUDIO_BYTES, audio_file_type


class TranscriptionError(Exception):
    def __init__(self, code, *, retry=False):
        super().__init__(code)
        self.retry = retry


def configured() -> bool:
    return all(os.getenv(name, "") for name in ("ASR_BASE_URL", "ASR_API_KEY", "ASR_MODEL"))


async def transcribe(client: httpx.AsyncClient, audio: bytes) -> str:
    if not configured():
        raise TranscriptionError("audio_transcription_disabled")
    media_type = audio_file_type(audio)
    if len(audio) > MAX_AUDIO_BYTES or not media_type:
        raise TranscriptionError("invalid_audio_asset")
    extension, content_type = media_type
    base_url = os.getenv("ASR_BASE_URL", "").rstrip("/")
    try:
        parts = urlsplit(base_url)
        if (parts.scheme != "https" or not parts.hostname or parts.username or parts.password
                or parts.query or parts.fragment):
            raise ValueError
        _ = parts.port
    except ValueError:
        raise TranscriptionError("invalid_audio_provider") from None
    try:
        async with asyncio.timeout(120), client.stream(
            "POST", f"{base_url}/audio/transcriptions", follow_redirects=False,
            headers={"Authorization": f"Bearer {os.environ['ASR_API_KEY']}"},
            data={"model": os.environ["ASR_MODEL"], "response_format": "json"},
            files={"file": (f"capture.{extension}", audio, content_type)},
            timeout=120,
        ) as response:
            response.raise_for_status()
            body = bytearray()
            async for chunk in response.aiter_bytes(chunk_size=65536):
                if len(body) + len(chunk) > 1024 * 1024:
                    raise TranscriptionError("audio_response_too_large")
                body.extend(chunk)
    except httpx.HTTPStatusError as error:
        code = error.response.status_code
        raise TranscriptionError("audio_provider_rejected", retry=code >= 500 or code in {408, 429}) from None
    except httpx.InvalidURL:
        raise TranscriptionError("invalid_audio_provider") from None
    except (httpx.RequestError, TimeoutError):
        raise TranscriptionError("audio_provider_unavailable", retry=True) from None
    try:
        payload = json.loads(body)
    except (ValueError, UnicodeError):
        raise TranscriptionError("invalid_audio_response", retry=True) from None
    text = payload.get("text") if isinstance(payload, dict) else None
    if not isinstance(text, str):
        raise TranscriptionError("invalid_audio_response", retry=True)
    if not text.strip():
        raise TranscriptionError("audio_no_transcript")
    return text.strip()[:120000]
