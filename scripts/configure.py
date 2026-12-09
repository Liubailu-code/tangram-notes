"""Interactive local configuration for Windows, macOS and Linux."""

from __future__ import annotations

import secrets
import sys
import argparse
import json
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "agent"))

from app.local_config import load_env, update_env_file  # noqa: E402

PROVIDERS = {
    "1": ("DeepSeek", "https://api.deepseek.com", "deepseek-chat"),
    "2": ("OpenAI", "https://api.openai.com/v1", "gpt-4o-mini"),
    "3": ("硅基流动", "https://api.siliconflow.cn/v1", "deepseek-ai/DeepSeek-V3"),
    "4": ("Ollama", "http://127.0.0.1:11434/v1", "qwen2.5:7b"),
}


def ask(prompt: str, default: str = "") -> str:
    suffix = f" [{default}]" if default else ""
    value = input(f"{prompt}{suffix}: ").strip()
    return value or default


def _secret(existing: dict[str, str], name: str) -> str:
    value = existing.get(name, "").strip()
    return value if value and value != "CHANGE_ME" else secrets.token_urlsafe(32)


def _detect_provider(existing: dict[str, str]) -> str:
    base_url = existing.get("AI_BASE_URL", "").strip().rstrip("/")
    if not base_url:
        return "0"
    for key, (_, preset_url, _) in PROVIDERS.items():
        if base_url == preset_url.rstrip("/"):
            return key
    return "5"


def main() -> None:
    parser = argparse.ArgumentParser(description="Configure local Tangram Notes without Docker")
    parser.add_argument("--path", type=Path, default=ROOT / ".env", help="environment file to write")
    parser.add_argument("--non-interactive", action="store_true", help="keep existing values and skip prompts")
    args = parser.parse_args()
    path = args.path.expanduser()
    existing = load_env(path)
    print("Tangram Notes 本机配置（免 Docker，控制台默认免密）")
    sink = {"markdown_vault": "1", "joplin": "2", "memos": "3", "siyuan": "4"}.get(existing.get("NOTE_SINK", ""), "1")
    if not args.non_interactive:
        sink = ask("笔记后端 1=Markdown/Obsidian 2=Joplin 3=Memos 4=思源", sink)
    sink = {"1": "markdown_vault", "2": "joplin", "3": "memos", "4": "siyuan"}.get(sink, "markdown_vault")
    vault_path = existing.get("MARKDOWN_VAULT_PATH") or str(ROOT / "data" / "vault")
    updates = {"CONSOLE_AUTH_MODE": "local", "NOTE_SINK": sink,
               "MARKDOWN_VAULT_PATH": vault_path,
               "MARKDOWN_VAULT_HOST_PATH": existing.get("MARKDOWN_VAULT_HOST_PATH") or vault_path,
               "INTERNAL_API_TOKEN": _secret(existing, "INTERNAL_API_TOKEN"),
               "GATEWAY_API_TOKEN": _secret(existing, "GATEWAY_API_TOKEN"),
               "ASTRBOT_CALLBACK_TOKEN": _secret(existing, "ASTRBOT_CALLBACK_TOKEN"),
               "SQLITE_PATH": existing.get("SQLITE_PATH") or str(ROOT / "data" / "agent-lite" / "agent.sqlite3"),
               "ASSET_SPOOL_PATH": existing.get("ASSET_SPOOL_PATH") or str(ROOT / "data" / "agent-lite" / "spool")}
    if sink == "joplin":
        updates.update({"JOPLIN_BASE_URL": existing.get("JOPLIN_BASE_URL", "http://127.0.0.1:41184"),
                        "JOPLIN_API_TOKEN": existing.get("JOPLIN_API_TOKEN", ""),
                        "JOPLIN_NOTEBOOK_ID": existing.get("JOPLIN_NOTEBOOK_ID", "")})
    elif sink == "memos":
        updates.update({"MEMOS_BASE_URL": existing.get("MEMOS_BASE_URL", ""), "MEMOS_API_TOKEN": existing.get("MEMOS_API_TOKEN", "")})
    elif sink == "siyuan":
        updates.update({"SIYUAN_BASE_URL": existing.get("SIYUAN_BASE_URL", "http://127.0.0.1:6806"),
                        "SIYUAN_API_TOKEN": existing.get("SIYUAN_API_TOKEN", ""),
                        "SIYUAN_DEFAULT_NOTEBOOK_ID": existing.get("SIYUAN_DEFAULT_NOTEBOOK_ID", "")})
    if not args.non_interactive:
        if sink == "markdown_vault":
            chosen_vault = ask("Markdown 目录", updates["MARKDOWN_VAULT_PATH"])
            updates["MARKDOWN_VAULT_PATH"] = chosen_vault
            updates["MARKDOWN_VAULT_HOST_PATH"] = chosen_vault
        elif sink == "joplin":
            updates.update({"JOPLIN_BASE_URL": ask("Joplin 地址", updates["JOPLIN_BASE_URL"]),
                            "JOPLIN_API_TOKEN": ask("Joplin API Token", updates["JOPLIN_API_TOKEN"]),
                            "JOPLIN_NOTEBOOK_ID": ask("Joplin 笔记本 ID", updates["JOPLIN_NOTEBOOK_ID"])})
        elif sink == "memos":
            updates.update({"MEMOS_BASE_URL": ask("Memos 地址", updates["MEMOS_BASE_URL"]),
                            "MEMOS_API_TOKEN": ask("Memos API Token", updates["MEMOS_API_TOKEN"])})
        elif sink == "siyuan":
            updates.update({"SIYUAN_BASE_URL": ask("思源地址", updates["SIYUAN_BASE_URL"]),
                            "SIYUAN_API_TOKEN": ask("思源 API Token", updates["SIYUAN_API_TOKEN"]),
                            "SIYUAN_DEFAULT_NOTEBOOK_ID": ask("思源笔记本 ID（可留空）", updates["SIYUAN_DEFAULT_NOTEBOOK_ID"])})
    im_enabled = existing.get("ASTRBOT_ENABLED", "0") if args.non_interactive else ask("开启聊天机器人 0=否 1=是", existing.get("ASTRBOT_ENABLED", "0"))
    updates["ASTRBOT_ENABLED"] = "1" if im_enabled == "1" else "0"
    default_provider = _detect_provider(existing)
    provider = existing.get("AI_PROVIDER", "") if args.non_interactive else ask("AI 提供商 0=跳过 1=DeepSeek 2=OpenAI 3=硅基流动 4=Ollama 5=自定义", default_provider)
    if args.non_interactive and not provider and existing.get("AI_BASE_URL"):
        updates.update({"AI_BASE_URL": existing.get("AI_BASE_URL", ""),
                        "AI_API_KEY": existing.get("AI_API_KEY", ""),
                        "AI_MODEL": existing.get("AI_MODEL", "")})
    if provider in PROVIDERS:
        _, base_url, model = PROVIDERS[provider]
        same_provider = existing.get("AI_BASE_URL", "").strip().rstrip("/") == base_url.rstrip("/")
        default_key = existing.get("AI_API_KEY", "") if same_provider else ("ollama" if provider == "4" else "")
        default_model = existing.get("AI_MODEL") or model if same_provider else model
        updates.update({"AI_BASE_URL": base_url,
                        "AI_API_KEY": default_key if args.non_interactive else ask("AI API Key", default_key),
                        "AI_MODEL": default_model if args.non_interactive else ask("AI 模型", default_model)})
    elif provider == "5" and not args.non_interactive:
        updates.update({"AI_BASE_URL": ask("AI Base URL", existing.get("AI_BASE_URL", "")),
                        "AI_API_KEY": ask("AI API Key", existing.get("AI_API_KEY", "")),
                        "AI_MODEL": ask("AI 模型", existing.get("AI_MODEL", ""))})
    elif not (args.non_interactive and existing.get("AI_BASE_URL")):
        updates.update({"AI_BASE_URL": "", "AI_MODEL": ""})
    update_env_file(path, updates)
    if not args.non_interactive and updates.get("AI_BASE_URL") and updates.get("AI_API_KEY") and updates.get("AI_MODEL"):
        _check_ai(updates["AI_BASE_URL"], updates["AI_API_KEY"], updates["AI_MODEL"])
    print(f"已写入 {path}")
    print("启动：python scripts/run_local.py")
    print("控制台：http://127.0.0.1:8000/")


def _check_ai(base_url: str, api_key: str, model: str) -> None:
    request = urllib.request.Request(f"{base_url.rstrip('/')}/chat/completions",
        data=json.dumps({"model": model, "messages": [{"role": "user", "content": "ping"}], "max_tokens": 1}).encode(),
        headers={"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"}, method="POST")
    try:
        with urllib.request.urlopen(request, timeout=10) as response:
            print(f"AI 连通性检查：HTTP {response.status}")
    except (OSError, ValueError, urllib.error.HTTPError) as error:
        status = getattr(error, "code", "不可用")
        print(f"AI 连通性检查：{status}（配置已保存，可稍后重试）")


if __name__ == "__main__":
    main()
