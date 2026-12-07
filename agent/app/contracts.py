import base64
import binascii
import hashlib
import json
import re
from typing import Annotated
from urllib.parse import urlsplit

from fastapi import HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from .core.models import PreparedCapture
from .extractors.audio import MAX_AUDIO_BYTES, audio_file_type

MAX_IMAGE = 5 * 1024 * 1024
MAX_BODY = 7 * 1024 * 1024
VIDEO_LINK = re.compile(
    r"https://(?:(?:www\.)?bilibili\.com/video/(?:BV[A-Za-z0-9]{10}|av[0-9]+)"
    r"|b23\.tv/[A-Za-z0-9]+)[^\s<>\x00-\x20]*", re.I
)


def video_url(raw: str) -> str:
    parts = urlsplit(raw)
    host = parts.netloc.lower()
    if parts.scheme == "https" and host in {"bilibili.com", "www.bilibili.com"}:
        if match := re.fullmatch(r"/video/(BV[A-Za-z0-9]{10}|av[0-9]{1,20})/?", parts.path):
            return f"https://www.bilibili.com/video/{match[1]}"
    if parts.scheme == "https" and host == "b23.tv" and re.fullmatch(r"/[A-Za-z0-9]{1,24}/?", parts.path):
        return f"https://b23.tv{parts.path.rstrip('/')}"
    raise ValueError("unsupported video URL")


class Capture(BaseModel):
    model_config = ConfigDict(extra="forbid")
    text: Annotated[str, Field(max_length=20000)] = ""
    url: Annotated[str, Field(max_length=2048)] = ""
    images: Annotated[list[str], Field(max_length=3)] = Field(default_factory=list)
    audio: str = ""
    reply_to: Annotated[str, Field(max_length=512)] = ""


class Correction(BaseModel):
    model_config = ConfigDict(extra="forbid")
    command: Annotated[str, Field(max_length=16)]
    path: Annotated[str | None, Field(max_length=256)] = None
    note_index: Annotated[int | None, Field(strict=True, ge=1, le=9)] = None
    reply_to: Annotated[str, Field(max_length=512)] = ""


def prepare_correction(correction: Correction, gateway: bool) -> str | None:
    if correction.command not in {"move", "split", "merge"}:
        raise HTTPException(422, "unsupported command")
    if gateway != bool(correction.reply_to) or (
        gateway and not re.fullmatch(r"[^:\s]+:FriendMessage:[^\s\x00-\x1f]+", correction.reply_to)
    ):
        raise HTTPException(422, "invalid reply target")
    if correction.command != "move":
        if correction.path is not None or correction.note_index is not None:
            raise HTTPException(422, "split and merge apply to the whole batch")
        return None
    path = (correction.path or "").strip().removeprefix("/").removesuffix("/")
    if not path or any(
        not part or part != part.strip() or part.startswith(".") or part.endswith(".")
        or re.search(r'[\\:*?"<>|\x00-\x1f\x7f]', part)
        for part in path.split("/")
    ):
        raise HTTPException(422, "invalid destination path")
    return path


def prepare(capture: Capture, gateway: bool) -> PreparedCapture:
    if capture.reply_to and (
        not gateway or not re.fullmatch(r"[^:\s]+:FriendMessage:[^\s\x00-\x1f]+", capture.reply_to)
    ):
        raise HTTPException(422, "invalid reply target")
    if gateway and not capture.reply_to:
        raise HTTPException(422, "reply target required")

    text = capture.text.replace("\x00", "\ufffd").strip()
    url = capture.url.strip()
    if not url and (found := VIDEO_LINK.search(text)):
        url = found[0].rstrip(".,);]}，。！？）")
    try:
        if url:
            url = video_url(url)
    except ValueError:
        raise HTTPException(422, "unsupported video URL") from None
    if not (text or url or capture.images or capture.audio):
        raise HTTPException(422, "empty capture")
    audio = None
    if capture.audio:
        if url or capture.images:
            raise HTTPException(422, "audio cannot be combined with pictures or video")
        try:
            audio = base64.b64decode(capture.audio, validate=True)
        except (ValueError, binascii.Error):
            raise HTTPException(422, "invalid audio encoding") from None
        if len(audio) > MAX_AUDIO_BYTES:
            raise HTTPException(413, "audio size limit")
        if not audio_file_type(audio):
            raise HTTPException(422, "only WAV, Ogg and MP3 audio are accepted")

    images = []
    remaining = MAX_IMAGE
    for encoded in capture.images:
        try:
            image = base64.b64decode(encoded, validate=True)
        except (ValueError, binascii.Error):
            raise HTTPException(422, "invalid image encoding") from None
        if not image or len(image) > remaining:
            raise HTTPException(413, "image size limit")
        if not (image.startswith((b"\xff\xd8\xff", b"\x89PNG\r\n\x1a\n"))
                or (image.startswith(b"RIFF") and image[8:12] == b"WEBP")):
            raise HTTPException(422, "only JPEG, PNG and WebP are accepted")
        images.append(image)
        remaining -= len(image)
    canonical = [text, url, capture.reply_to, [hashlib.sha256(image).hexdigest() for image in images]]
    if audio:
        canonical.append(hashlib.sha256(audio).hexdigest())
    digest = hashlib.sha256(json.dumps(canonical, ensure_ascii=True).encode()).hexdigest()
    return PreparedCapture(text, url, capture.reply_to, images, digest, audio)


async def capture_body(request: Request) -> Capture:
    if request.headers.get("content-type", "").split(";")[0].lower() != "application/json":
        raise HTTPException(415, "use application/json")
    body = bytearray()
    async for chunk in request.stream():
        if len(chunk) + len(body) > MAX_BODY:
            raise HTTPException(413, "body size limit")
        body.extend(chunk)
    try:
        return Capture.model_validate_json(body)
    except ValidationError:
        raise HTTPException(422, "invalid capture payload") from None
