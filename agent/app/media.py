import asyncio
import ipaddress
import json
import math
import os
import re
import socket
import sys
from contextlib import asynccontextmanager
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.parse import urljoin, urlsplit

import httpx
from fastapi import FastAPI, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field

from .contracts import video_url
from .extractors.audio import MAX_AUDIO_BYTES, WHISPER_MODELS, audio_file_type

PROXY = "http://127.0.0.1:8011"
VIDEO_HOSTS = ("bilibili.com", "b23.tv", "bilivideo.com", "bilivideo.cn", "hdslb.com", "biliapi.net")
MAX_DOCUMENT = 2 * 1024 * 1024
MAX_TRANSCRIPT = 24000
LOCK = asyncio.Lock()


def allowed_host(host):
    return any(host == root or host.endswith("." + root) for root in VIDEO_HOSTS)


def public_address(address):
    parsed = ipaddress.ip_address(address)
    return parsed.is_global and not parsed.is_multicast and not parsed.is_reserved


async def tunnel(reader, writer):
    upstream = None

    async def copy(source, destination):
        while chunk := await source.read(65536):
            destination.write(chunk)
            await destination.drain()

    try:
        async with asyncio.timeout(10):
            request = await reader.readuntil(b"\r\n\r\n")
            line = request.split(b"\r\n", 1)[0]
            match = re.fullmatch(rb"CONNECT ([a-z0-9.-]+):443 HTTP/1\.[01]", line, re.I)
            host = match[1].decode("ascii").lower() if match else ""
            if not allowed_host(host):
                writer.write(b"HTTP/1.1 403 Forbidden\r\n\r\n")
                await writer.drain()
                return
            addresses = await asyncio.get_running_loop().getaddrinfo(
                host, 443, family=socket.AF_INET, type=socket.SOCK_STREAM,
            )
            addresses = list(dict.fromkeys(a[4][0] for a in addresses))
            if not addresses or not all(map(public_address, addresses)):
                return
            for ip in addresses[:4]:
                try:
                    remote, upstream = await asyncio.wait_for(asyncio.open_connection(ip, 443), 2)
                    break
                except (OSError, TimeoutError):
                    continue
            if upstream is None:
                return
            writer.write(b"HTTP/1.1 200 Connection Established\r\n\r\n")
            await writer.drain()
        transfers = [asyncio.create_task(copy(reader, upstream)), asyncio.create_task(copy(remote, writer))]
        try:
            await asyncio.wait(transfers, timeout=210, return_when=asyncio.FIRST_COMPLETED)
        finally:
            for transfer in transfers:
                transfer.cancel()
            await asyncio.gather(*transfers, return_exceptions=True)
    except (OSError, TimeoutError, EOFError, ValueError, asyncio.LimitOverrunError):
        pass
    finally:
        writer.close()
        if upstream:
            upstream.close()


@asynccontextmanager
async def lifespan(_):
    async with await asyncio.start_server(tunnel, "127.0.0.1", 8011, limit=8192):
        yield


app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)
voice_app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)


class Video(BaseModel):
    model_config = ConfigDict(extra="forbid")
    url: str = Field(max_length=2048)


class MediaToolError(ValueError):
    def __init__(self, code):
        super().__init__("media tool failed")
        self.code = code


async def command(args, directory, name, timeout, max_bytes):
    out = directory / name
    with out.open("wb") as sink:
        proc = await asyncio.create_subprocess_exec(
            sys.executable, "-m", "app.media_child", str(max_bytes), *args,
            stdout=sink, stderr=asyncio.subprocess.DEVNULL,
        )
        try:
            result = await asyncio.wait_for(proc.wait(), timeout)
        finally:
            if proc.returncode is None:
                proc.kill()
                await proc.wait()
    if result:
        raise MediaToolError(result)
    return out


YTDLP = [
    "yt_dlp", "--ignore-config", "--no-plugin-dirs", "--proxy", PROXY,
    "--use-extractors", "BiliBili", "--socket-timeout", "10",
    "--retries", "1", "--extractor-retries", "1", "--no-playlist",
]


async def resolve_short(client, url):
    for _ in range(4):
        if not url.startswith("https://b23.tv/"):
            return url
        async with client.stream("GET", url) as reply:
            if not reply.is_redirect:
                raise ValueError("invalid video redirect")
            url = video_url(urljoin(url, reply.headers["location"]))
    raise ValueError("too many video redirects")


async def subtitle(client, metadata):
    subtitles = metadata.get("subtitles") or {}
    languages = sorted(subtitles, key=lambda lang: (not lang.startswith("zh"), not lang.startswith("en"), lang))
    for lang in languages[:3]:
        for track in subtitles[lang][:4]:
            url = track.get("url", "")
            parts = urlsplit(url)
            if (track.get("ext") != "json" or parts.scheme != "https" or not allowed_host(parts.hostname or "")
                    or parts.username or parts.password or parts.port not in (None, 443)):
                continue
            try:
                body = bytearray()
                async with client.stream("GET", url) as reply:
                    reply.raise_for_status()
                    async for chunk in reply.aiter_bytes(chunk_size=16384):
                        body.extend(chunk)
                        if len(body) > MAX_DOCUMENT:
                            raise ValueError("subtitle too large")
                lines = json.loads(body)["body"]
                text = "\n".join(row["content"] for row in lines if isinstance(row.get("content"), str))
                if text.strip():
                    return text[:MAX_TRANSCRIPT]
            except (httpx.HTTPError, ValueError, KeyError, AttributeError, TypeError):
                continue
    return None


async def transcribe_video(url, directory, limit, model):
    async with httpx.AsyncClient(proxy=PROXY, trust_env=False, follow_redirects=False, timeout=12) as client:
        url = await resolve_short(client, url)
        metadata = json.loads((await command(
            [*YTDLP, "--dump-single-json", "--skip-download", "--", url],
            directory, "metadata.json", 60, MAX_DOCUMENT,
        )).read_bytes())
        duration = metadata.get("duration")
        if (metadata.get("live_status") not in (None, "not_live", "was_live")
                or metadata.get("_type") in ("playlist", "multi_video")
                or not isinstance(duration, (int, float)) or not math.isfinite(duration)
                or not 0 < duration <= limit):
            raise HTTPException(422, "video exceeds duration limit or duration unknown")
        if text := await subtitle(client, metadata):
            return {"text": text, "source": "subtitle"}
    await command(
        [*YTDLP, "--match-filters", f"duration <= {limit} & !is_live",
         "--format", "bestaudio[protocol=https][ext=m4a]", "--max-filesize", "80M",
         "--output", str(directory / "audio.m4a"), "--", url],
        directory, "download.log", 180, 80 * 1024 * 1024,
    )
    audio = directory / "audio.m4a"
    if not audio.is_file():
        raise ValueError("audio unavailable")
    result = await command(["app.transcribe", str(audio), model, str(limit)], directory, "transcript.txt", 850,
                           128 * 1024 * 1024)
    return {"text": result.read_text(encoding="utf-8")[:MAX_TRANSCRIPT], "source": "whisper"}


@app.post("/transcribe")
async def transcribe(request: Video):
    try:
        url = video_url(request.url)
    except ValueError:
        raise HTTPException(422, "unsupported video URL") from None
    if LOCK.locked():
        raise HTTPException(503, "media service busy")
    try:
        async with LOCK, asyncio.timeout(1200):
            with TemporaryDirectory(prefix="note-video-") as tmp:
                limit = int(os.getenv("VIDEO_MAX_DURATION_SEC", "3600"))
                model = os.getenv("WHISPER_MODEL_SIZE", "small")
                if not 1 <= limit <= 3600 or model not in WHISPER_MODELS:
                    raise HTTPException(503, "invalid media configuration")
                return await transcribe_video(url, Path(tmp), limit, model)
    except (httpx.HTTPError, OSError, TimeoutError, ValueError, KeyError, TypeError):
        raise HTTPException(502, "video processing unavailable") from None


def voice_config():
    try:
        limit = int(os.getenv("VOICE_MAX_DURATION_SEC", "180"))
    except ValueError:
        limit = 0
    model = os.getenv("WHISPER_MODEL_SIZE", "small")
    if not 1 <= limit <= 600 or model not in WHISPER_MODELS:
        raise HTTPException(503, "invalid voice configuration")
    return model, limit


@voice_app.get("/readyz")
async def voice_ready():
    voice_config()
    try:
        with TemporaryDirectory(prefix="note-voice-check-") as tmp:
            await command(["app.transcribe", "--check-cache"], Path(tmp), "check.txt", 15, 65536)
    except MediaToolError as error:
        detail = "offline model is not available" if error.code == 78 else "model cache check failed"
        raise HTTPException(503, detail) from None
    except (OSError, TimeoutError):
        raise HTTPException(503, "model cache check failed") from None
    return {"status": "ready"}


@voice_app.post("/transcribe-audio")
async def transcribe_audio(request: Request):
    if request.headers.get("content-type", "").split(";", 1)[0].lower() != "application/octet-stream":
        raise HTTPException(415, "use application/octet-stream")
    model, limit = voice_config()
    if LOCK.locked():
        raise HTTPException(503, "media service busy")
    try:
        async with LOCK:
            data = bytearray()
            async with asyncio.timeout(15):
                async for chunk in request.stream():
                    if len(data) + len(chunk) > MAX_AUDIO_BYTES:
                        raise HTTPException(413, "audio size limit")
                    data.extend(chunk)
            kind = audio_file_type(data)
            if not kind:
                raise HTTPException(422, "unsupported audio format")
            with TemporaryDirectory(prefix="note-voice-") as tmp:
                directory = Path(tmp)
                path = directory / f"capture.{kind[0]}"
                path.write_bytes(data)
                result = await command(
                    ["app.transcribe", str(path), model, str(limit), "--offline-format", kind[0]],
                    directory, "transcript.txt", 300, MAX_DOCUMENT,
                )
                return {"text": result.read_text(encoding="utf-8")[:MAX_TRANSCRIPT], "source": "whisper"}
    except MediaToolError as error:
        if error.code == 64:
            raise HTTPException(422, "invalid audio or duration exceeds limit") from None
        if error.code == 78:
            raise HTTPException(424, "offline model is not available") from None
        raise HTTPException(502, "audio processing unavailable") from None
    except (OSError, TimeoutError, ValueError):
        raise HTTPException(502, "audio processing unavailable") from None
