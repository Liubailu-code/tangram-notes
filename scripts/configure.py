"""Interactive local configuration for macOS and Linux."""

from __future__ import annotations

import argparse
import getpass
import http.client
import json
import secrets
import shlex
import sys
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "agent"))

from app.local_config import load_env, update_env_file, validate_ai_base_url  # noqa: E402

PROVIDERS = {
    "1": ("DeepSeek", "https://api.deepseek.com", "deepseek-chat"),
    "2": ("OpenAI", "https://api.openai.com/v1", "gpt-4o-mini"),
    "3": ("硅基流动", "https://api.siliconflow.cn/v1", "deepseek-ai/DeepSeek-V3"),
    "4": ("Ollama", "http://127.0.0.1:11434/v1", "qwen2.5:7b"),
}
SINKS = {"1": "markdown_vault", "2": "joplin", "3": "memos", "4": "siyuan"}


def ask(prompt: str, default: str = "") -> str:
    suffix = f" [{default}]" if default else ""
    value = input(f"{prompt}{suffix}: ").strip()
    return value or default


def ask_choice(prompt: str, default: str, choices: str) -> str:
    while True:
        value = ask(prompt, default)
        if len(value) == 1 and value in choices:
            return value
        print("请输入选项中的数字。")


def ask_secret(prompt: str, default: str = "") -> str:
    suffix = "（回车保留）" if default else ""
    read = getpass.getpass if sys.stdin.isatty() else input
    return read(f"{prompt}{suffix}: ").strip() or default


def _defaults(existing: dict[str, str]) -> dict[str, str]:
    vault = existing.get("MARKDOWN_VAULT_PATH") or str(ROOT / "data" / "vault")
    defaults = {
        "CONSOLE_AUTH_MODE": "local",
        "NOTE_SINK": "markdown_vault",
        "MARKDOWN_VAULT_PATH": vault,
        "MARKDOWN_VAULT_HOST_PATH": vault,
        "SQLITE_PATH": str(ROOT / "data" / "agent-lite" / "agent.sqlite3"),
        "ASSET_SPOOL_PATH": str(ROOT / "data" / "agent-lite" / "spool"),
        "ASTRBOT_ENABLED": "0",
    }
    updates = {name: value for name, value in defaults.items() if not existing.get(name)}
    for name in ("INTERNAL_API_TOKEN", "GATEWAY_API_TOKEN", "ASTRBOT_CALLBACK_TOKEN"):
        if existing.get(name, "").strip().casefold() in {"", "change_me"}:
            updates[name] = secrets.token_urlsafe(32)
    return updates


def _configure_sink(existing: dict[str, str]) -> dict[str, str]:
    default = next((key for key, value in SINKS.items() if value == existing.get("NOTE_SINK")), "1")
    choice = ask_choice("笔记后端 1=Markdown/Obsidian 2=Joplin 3=Memos 4=思源", default, "1234")
    sink = SINKS[choice]
    updates = {"NOTE_SINK": sink}
    if sink == "markdown_vault":
        vault = ask("Markdown 目录", existing["MARKDOWN_VAULT_PATH"])
        updates.update(MARKDOWN_VAULT_PATH=vault, MARKDOWN_VAULT_HOST_PATH=vault)
        return updates

    label, default_url = {
        "joplin": ("Joplin", "http://127.0.0.1:41184"),
        "memos": ("Memos", ""),
        "siyuan": ("思源", "http://127.0.0.1:6806"),
    }[sink]
    base_key = f"{sink.upper()}_BASE_URL"
    token_key = f"{sink.upper()}_API_TOKEN"
    previous_url = existing.get(base_key) or default_url
    url = ask(f"{label} 地址", previous_url)
    previous_key = existing.get(token_key, "") if previous_url.rstrip("/") == url.rstrip("/") else ""
    token = ask_secret(f"{label} API Token", previous_key)
    if not url or not token:
        raise SystemExit(f"{label} 地址和 API Token 均为必填项，未修改配置。")
    updates.update({base_key: url, token_key: token})
    if sink == "joplin":
        notebook = ask("Joplin 笔记本 ID", existing.get("JOPLIN_NOTEBOOK_ID", ""))
        if len(notebook) != 32 or any(char not in "0123456789abcdef" for char in notebook.lower()):
            raise SystemExit("Joplin 笔记本 ID 应为 32 位十六进制字符，未修改配置。")
        updates["JOPLIN_NOTEBOOK_ID"] = notebook
    elif sink == "siyuan":
        updates["SIYUAN_DEFAULT_NOTEBOOK_ID"] = ask(
            "思源笔记本 ID（可留空）", existing.get("SIYUAN_DEFAULT_NOTEBOOK_ID", ""))
    return updates


def _configure_ai(existing: dict[str, str]) -> dict[str, str]:
    previous = existing.get("AI_BASE_URL", "").rstrip("/")
    default = next((key for key, (_, url, _) in PROVIDERS.items() if previous == url),
                   "5" if previous else "0")
    provider = ask_choice("AI 提供商 0=跳过 1=DeepSeek 2=OpenAI 3=硅基流动 4=Ollama 5=自定义",
                          default, "012345")
    if provider == "0":
        return {"AI_BASE_URL": "", "AI_MODEL": ""}
    if provider == "5":
        base_url = ask("AI Base URL", previous)
        default_model = ""
    else:
        _, base_url, default_model = PROVIDERS[provider]
    try:
        validate_ai_base_url(base_url)
    except ValueError:
        raise SystemExit("AI 地址无效。请填写 HTTPS 地址或本机 HTTP 地址，未修改配置。") from None
    if not base_url:
        raise SystemExit("请填写 AI Base URL，或选择 0 跳过 AI。未修改配置。")

    same_provider = previous == base_url.rstrip("/")
    default_key = existing.get("AI_API_KEY", "") if same_provider else ""
    if provider == "4" and not default_key:
        default_key = "ollama"
    if same_provider:
        default_model = existing.get("AI_MODEL") or default_model
    api_key = ask_secret("AI API Key", default_key)
    model = ask("AI 模型", default_model)
    if not api_key or not model:
        raise SystemExit("请填写 AI API Key 和模型，或选择 0 跳过 AI。未修改配置。")
    if any(not 33 <= ord(char) <= 126 for char in api_key):
        raise SystemExit("AI API Key 应只含可打印的英文字符且不包含空格。未修改配置。")
    return {"AI_BASE_URL": base_url, "AI_API_KEY": api_key, "AI_MODEL": model}


def main() -> None:
    parser = argparse.ArgumentParser(description="Configure local Tangram Notes without Docker")
    parser.add_argument("--path", type=Path, default=ROOT / ".env", help="environment file to write")
    parser.add_argument("--non-interactive", action="store_true", help="keep existing values and skip prompts")
    args = parser.parse_args()
    path = args.path.expanduser().resolve()
    existing = load_env(path)
    updates = _defaults(existing)
    print("Tangram Notes 本机配置（免 Docker）")
    if not args.non_interactive:
        values = existing | updates
        updates.update(_configure_sink(values))
        updates["ASTRBOT_ENABLED"] = ask_choice("开启聊天机器人 0=否 1=是", values["ASTRBOT_ENABLED"], "01")
        updates.update(_configure_ai(values))
    if updates:
        try:
            update_env_file(path, updates)
        except ValueError:
            raise SystemExit("配置项不能包含换行符或空字符。未修改配置。") from None
    if updates.get("AI_BASE_URL"):
        _check_ai(updates["AI_BASE_URL"], updates["AI_API_KEY"], updates["AI_MODEL"])
    print(f"配置文件：{path}")
    prefix = "" if path == ROOT / ".env" else f"CONFIG_FILE={shlex.quote(str(path))} "
    print(f"启动：{prefix}{shlex.quote(sys.executable)} scripts/run_local.py")
    print("控制台：http://127.0.0.1:8000/")


def _check_ai(base_url: str, api_key: str, model: str) -> None:
    try:
        request = urllib.request.Request(f"{base_url.rstrip('/')}/chat/completions",
            data=json.dumps({"model": model, "messages": [{"role": "user", "content": "ping"}], "max_tokens": 1}).encode(),
            headers={"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"}, method="POST")
        with urllib.request.urlopen(request, timeout=10) as response:
            print(f"AI 连通性检查：HTTP {response.status}")
    except (OSError, ValueError, http.client.HTTPException) as error:
        status = getattr(error, "code", "不可用")
        print(f"AI 连通性检查：{status}（配置已保存，可稍后重试）")


if __name__ == "__main__":
    main()
