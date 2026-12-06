"""One OpenAI-compatible configuration for text and multimodal tasks."""

from __future__ import annotations

import os
from dataclasses import dataclass
from urllib.parse import urlsplit

import httpx


@dataclass(frozen=True)
class ModelConfig:
    base_url: str = ""
    api_key: str = ""
    model: str = ""

    @property
    def enabled(self) -> bool:
        return bool(self.base_url and self.api_key and self.model)


def model_config(prefix: str = "MODEL") -> ModelConfig:
    values = ModelConfig(os.getenv(f"{prefix}_BASE_URL", os.getenv("LLM_BASE_URL", "")),
                         os.getenv(f"{prefix}_API_KEY", os.getenv("LLM_API_KEY", "")),
                         os.getenv(f"{prefix}_MODEL", os.getenv("LLM_MODEL", "")))
    if values.base_url:
        parts = urlsplit(values.base_url)
        if parts.scheme not in {"http", "https"} or not parts.hostname or parts.username or parts.password:
            raise ValueError(f"invalid {prefix} base URL")
    return values


class OpenAICompatibleClient:
    def __init__(self, client: httpx.AsyncClient, config: ModelConfig):
        self.client, self.config = client, config

    async def complete(self, messages, *, max_tokens: int = 1024):
        if not self.config.enabled:
            return None
        response = await self.client.post(f"{self.config.base_url.rstrip('/')}/chat/completions",
            headers={"Authorization": f"Bearer {self.config.api_key}"},
            json={"model": self.config.model, "max_tokens": max_tokens, "messages": messages})
        response.raise_for_status()
        return response.json()["choices"][0]["message"]["content"]
