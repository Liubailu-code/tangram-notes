"""Run Tangram Notes directly on the host without Docker."""

from __future__ import annotations

import os
import shlex
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "agent"))

from app.local_config import load_env  # noqa: E402


def main() -> None:
    # Resolve relative to the caller before changing to the project directory.
    # The Lite settings endpoint must write back to the same file we loaded.
    config = Path(os.getenv("CONFIG_FILE") or ROOT / ".env").expanduser().resolve()
    os.environ["CONFIG_FILE"] = str(config)
    for name, value in load_env(config).items():
        os.environ.setdefault(name, value)
    if os.getenv("INTERNAL_API_TOKEN", "").strip().casefold() in {"", "change_me"}:
        command = shlex.join([sys.executable, str(ROOT / "scripts" / "configure.py"),
                              "--path", str(config), "--non-interactive"])
        print(f"尚未设置收录令牌。请运行 {command} 后重启服务，以使用外部收录接口。")
    os.environ.setdefault("CONSOLE_AUTH_MODE", "local")
    if not os.environ.get("AGENT_API_BASE_URL"):
        os.environ["AGENT_API_BASE_URL"] = "http://127.0.0.1:8000"
    if not os.environ.get("ASTRBOT_CALLBACK_URL"):
        os.environ["ASTRBOT_CALLBACK_URL"] = "http://127.0.0.1:8129/note-capture/result"
    os.environ.setdefault("MARKDOWN_VAULT_PATH", str(ROOT / "data" / "vault"))
    os.environ.setdefault("SQLITE_PATH", str(ROOT / "data" / "agent-lite" / "agent.sqlite3"))
    os.environ.setdefault("ASSET_SPOOL_PATH", str(ROOT / "data" / "agent-lite" / "spool"))
    os.chdir(ROOT)
    import uvicorn
    if os.getenv("ASTRBOT_ENABLED") == "1":
        print("已启用 IM 配置。请在本机单独启动 AstrBot，并确保插件使用 AGENT_API_BASE_URL 和 ASTRBOT_CALLBACK_URL。")
    uvicorn.run("app.entrypoints.lite_app:app", host="127.0.0.1", port=8000, reload=False)


if __name__ == "__main__":
    main()
