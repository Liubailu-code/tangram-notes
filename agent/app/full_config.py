"""Startup validation for the Full API and worker, without logging values."""

from __future__ import annotations

import json
import os
from dataclasses import dataclass
from pathlib import Path
from typing import Literal

from .ai.client import ModelConfig, model_config
from .sinks.siyuan import ID_PATTERN, SiyuanSink

FULL_SINKS = {"siyuan", "markdown_vault"}
Issue = tuple[str, str]


class FullConfigError(RuntimeError):
    def __init__(self, role: str, issues: list[Issue]):
        super().__init__(json.dumps({
            "event": "invalid_configuration",
            "service": f"agent-{role}",
            "issues": [{"field": field, "code": code} for field, code in issues],
        }))


def _placeholder(value: str) -> bool:
    return value.strip().casefold() == "change_me"


def _storage_issues() -> list[Issue]:
    issues = []
    for key in ("POSTGRES_DB", "POSTGRES_USER", "POSTGRES_PASSWORD", "REDIS_PASSWORD"):
        value = os.getenv(key, "")
        if not value.strip() or _placeholder(value):
            issues.append((key, "required"))
    for key in ("POSTGRES_PORT", "REDIS_PORT"):
        if key in os.environ:
            try:
                if not 1 <= int(os.environ[key]) <= 65535:
                    raise ValueError
            except ValueError:
                issues.append((key, "invalid_port"))
    try:
        if int(os.getenv("ASSET_TTL_SECONDS", "172800")) < 0:
            raise ValueError
    except ValueError:
        issues.append(("ASSET_TTL_SECONDS", "invalid_nonnegative_integer"))
    return issues


def _secret(key: str, issues: list[Issue], *, optional: bool = False) -> str:
    value = os.getenv(key, "")
    if optional and not value:
        return ""
    if len(value) < 32 or any(not 33 <= ord(char) <= 126 for char in value):
        issues.append((key, "invalid_secret"))
    return value


def _sink_name(issues: list[Issue]) -> str:
    name = os.getenv("NOTE_SINK", "siyuan").strip().lower()
    if name not in FULL_SINKS:
        issues.append(("NOTE_SINK", "unsupported_full_sink"))
    return name


def api_config() -> tuple[str, str]:
    issues = _storage_issues()
    personal = _secret("INTERNAL_API_TOKEN", issues)
    gateway = _secret("GATEWAY_API_TOKEN", issues, optional=True)
    if gateway and gateway == personal:
        issues.append(("GATEWAY_API_TOKEN", "must_differ_from_personal_token"))
    _sink_name(issues)
    if issues:
        raise FullConfigError("api", issues)
    return personal, gateway


@dataclass(frozen=True)
class WorkerConfig:
    sink_name: str
    callback: str
    llm: ModelConfig
    vlm: ModelConfig


def _model(prefix: Literal["LLM", "VLM"], issues: list[Issue]) -> ModelConfig:
    try:
        config = model_config(prefix)
    except ValueError:
        issues.append((f"{prefix}_BASE_URL", "invalid_url"))
        return ModelConfig()
    values = (config.base_url, config.api_key, config.model)
    if any(values) and (not all(value.strip() for value in values)
                        or any(_placeholder(value) for value in values)):
        issues.append((prefix, "incomplete_model"))
    return config


def worker_config() -> WorkerConfig:
    issues = _storage_issues()
    name = _sink_name(issues)
    callback = _secret("ASTRBOT_CALLBACK_TOKEN", issues, optional=True)
    if name == "siyuan":
        token = os.getenv("SIYUAN_API_TOKEN", "")
        if not token or _placeholder(token) or any(not 33 <= ord(char) <= 126 for char in token):
            issues.append(("SIYUAN_API_TOKEN", "required_valid_token"))
        notebook = os.getenv("SIYUAN_DEFAULT_NOTEBOOK_ID", "")
        if notebook and not ID_PATTERN.fullmatch(notebook):
            issues.append(("SIYUAN_DEFAULT_NOTEBOOK_ID", "invalid_notebook_id"))
        try:
            SiyuanSink(None)
        except ValueError:
            issues.append(("SIYUAN_BASE_URL", "invalid_url"))
    elif name == "markdown_vault":
        path = os.getenv("MARKDOWN_VAULT_PATH", "")
        if not path or not Path(path).is_absolute():
            issues.append(("MARKDOWN_VAULT_PATH", "absolute_path_required"))
    llm, vlm = _model("LLM", issues), _model("VLM", issues)
    if issues:
        raise FullConfigError("worker", issues)
    return WorkerConfig(name, callback, llm, vlm)
