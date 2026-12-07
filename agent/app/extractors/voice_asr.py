"""Dispatch captured audio to the configured transcription backend."""

import asyncio
import os

import httpx

from . import cloud_asr
from .audio import TranscriptionError


async def transcribe(client, audio):
    mode = os.getenv("ASR_MODE", "cloud").strip().lower()
    if mode == "cloud":
        return await cloud_asr.transcribe(client, audio)
    if mode == "disabled":
        raise TranscriptionError("audio_transcription_disabled")
    if mode != "local":
        raise TranscriptionError("invalid_audio_mode")
    try:
        async with asyncio.timeout(340):
            response = await client.post(
                "http://voice-media:8010/transcribe-audio", content=audio,
                headers={"Content-Type": "application/octet-stream"},
                follow_redirects=False, timeout=330,
            )
        response.raise_for_status()
        body = response.json()
    except httpx.HTTPStatusError as error:
        status = error.response.status_code
        if status == 422:
            raise TranscriptionError("local_audio_invalid_or_too_long") from None
        if status == 424:
            raise TranscriptionError("local_audio_model_unavailable") from None
        raise TranscriptionError("local_audio_unavailable", retry=status >= 500) from None
    except (httpx.RequestError, TimeoutError, ValueError):
        raise TranscriptionError("local_audio_unavailable", retry=True) from None
    text = body.get("text") if isinstance(body, dict) else None
    if not isinstance(text, str):
        raise TranscriptionError("invalid_audio_response", retry=True)
    if not text.strip():
        raise TranscriptionError("audio_no_transcript")
    return text.strip()[:24000]
