"""Small web-facing payload helpers used by Lite's setup/status endpoints."""

from __future__ import annotations

import os


def setup_payload() -> dict[str, str | bool]:
    return {
        "configured": bool(os.getenv("INTERNAL_API_TOKEN")),
        "sink": os.getenv("NOTE_SINK", "markdown_vault"),
        "vault": os.getenv("MARKDOWN_VAULT_PATH", "data/vault"),
    }


def dashboard_payload(*, state: str = "all") -> dict[str, str]:
    return {"state": state, "route": os.getenv("DEPLOYMENT_ROUTE", "lite")}
