"""One OpenAI-compatible configuration for text and multimodal tasks."""

from __future__ import annotations

import os
import asyncio
from dataclasses import dataclass
from urllib.parse import urlsplit

import httpx

_LOCAL_HTTP_HOSTS = {"127.0.0.1", "localhost", "::1", "host.docker.internal"}


@dataclass(frozen=True)
class ModelConfig:
    base_url: str = ""
    api_key: str = ""
    model: str = ""

    @property
    def enabled(self) -> bool:
        return bool(self.base_url and self.api_key and self.model)


def model_config(prefix: str = "MODEL") -> ModelConfig:
    # A single AI_* profile is the default. LLM_*/VLM_* remain explicit
    # per-capability overrides for deployments that need separate models.
    fallback = {
        "base_url": os.getenv("AI_BASE_URL", ""),
        "api_key": os.getenv("AI_API_KEY", ""),
        "model": os.getenv("AI_MODEL", ""),
    }
    legacy = {"base_url": os.getenv(f"{prefix}_BASE_URL", ""),
              "api_key": os.getenv(f"{prefix}_API_KEY", ""),
              "model": os.getenv(f"{prefix}_MODEL", "")}
    values = ModelConfig(*(legacy[key] or fallback[key] for key in ("base_url", "api_key", "model")))
    if values.base_url:
        parts = urlsplit(values.base_url)
        if (parts.scheme not in {"http", "https"} or not parts.hostname or parts.username is not None
                or parts.password is not None or parts.query or parts.fragment or parts.port == 0
                or "\\" in values.base_url or any(ord(char) <= 32 for char in values.base_url)):
            raise ValueError(f"invalid {prefix} base URL")
        if parts.scheme == "http" and parts.hostname.lower() not in _LOCAL_HTTP_HOSTS:
            raise ValueError(f"invalid {prefix} base URL: HTTPS is required outside loopback")
    return values


class OpenAICompatibleClient:
    def __init__(self, client: httpx.AsyncClient, config: ModelConfig | str):
        self.client = client
        self.config = model_config(config) if isinstance(config, str) else config

    async def complete(self, messages, *, max_tokens: int = 1024):
        if not self.config.enabled:
            return None
        response = await self.client.post(f"{self.config.base_url.rstrip('/')}/chat/completions",
            headers={"Authorization": f"Bearer {self.config.api_key}"},
            json={"model": self.config.model, "max_tokens": max_tokens, "messages": messages})
        response.raise_for_status()
        return response.json()["choices"][0]["message"]["content"]

    @property
    def url(self) -> str:
        return self.config.base_url.rstrip("/")

    async def run(self, instruction, content):
        if not self.config.enabled:
            return None
        try:
            async with asyncio.timeout(45):
                value = await self.complete([
                    {"role": "system", "content": instruction},
                    {"role": "user", "content": content},
                ], max_tokens=1024)
            return str(value or "").strip()[:6000] or None
        except (httpx.HTTPError, TimeoutError, KeyError, IndexError, TypeError, ValueError):
            return None

    async def run_json(self, instruction, content):
        import json
        import re
        text = await self.run(instruction, content)
        if not text:
            return None
        text = re.sub(r"^```(?:json)?\s*|\s*```$", "", text.strip(), flags=re.I | re.S)
        try:
            value = json.loads(text)
        except (TypeError, ValueError, json.JSONDecodeError):
            return None
        return value if isinstance(value, dict) else None
