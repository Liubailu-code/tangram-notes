"""Exercise first-run commands against disposable configuration and directories."""

import contextlib
import io
import os
import runpy
import shutil
import subprocess
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

import yaml

from app.local_config import load_env, update_env_file

ROOT = Path(__file__).resolve().parents[2]


class LocalStartupTests(unittest.TestCase):
    def setUp(self):
        temporary = TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.config = Path(temporary.name) / "custom profile.env"

    def configure(self, *options, answers="", check=True):
        return subprocess.run(
            [sys.executable, str(ROOT / "scripts/configure.py"), "--path", str(self.config), *options],
            input=answers, text=True, capture_output=True, check=check,
        )

    def test_noninteractive_preserves_explicit_settings_even_with_legacy_provider(self):
        existing = (
            "# Custom profile\nCONSOLE_AUTH_MODE=token\nNOTE_SINK=memos\n"
            "AI_PROVIDER=2\nAI_BASE_URL=https://models.example/v1\n"
            "AI_MODEL=custom\nAI_API_KEY=fixture-value\nINTERNAL_API_TOKEN=CHANGE_ME\n"
        )
        self.config.write_text(existing, encoding="utf-8")
        result = self.configure("--non-interactive")
        first = load_env(self.config)
        self.assertEqual(first["CONSOLE_AUTH_MODE"], "token")
        self.assertEqual(first["NOTE_SINK"], "memos")
        self.assertEqual(first["AI_BASE_URL"], "https://models.example/v1")
        self.assertEqual(first["AI_API_KEY"], "fixture-value")
        self.assertEqual(first["AI_MODEL"], "custom")
        self.assertNotIn("fixture-value", result.stdout)
        self.assertIn("CONFIG_FILE=", result.stdout)
        self.assertNotEqual(first["INTERNAL_API_TOKEN"], "CHANGE_ME")
        self.configure("--non-interactive")
        self.assertEqual(load_env(self.config), first)

    def test_interactive_preserves_existing_token_without_printing_it(self):
        self.config.write_text(
            "NOTE_SINK=memos\nMEMOS_BASE_URL=https://notes.example\nMEMOS_API_TOKEN=fixture-value\n",
            encoding="utf-8",
        )
        result = self.configure(answers="9\n\n\n\n\n\n")
        self.assertNotIn("fixture-value", result.stdout + result.stderr)
        self.assertEqual(load_env(self.config)["MEMOS_API_TOKEN"], "fixture-value")
        self.assertEqual(load_env(self.config)["NOTE_SINK"], "memos")

    def test_invalid_ai_url_is_rejected_before_saving_or_checking(self):
        existing = "NOTE_SINK=markdown_vault\n"
        self.config.write_text(existing, encoding="utf-8")
        result = self.configure(answers="\n\n\n5\ninvalid\n", check=False)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("AI 地址无效", result.stderr)
        self.assertEqual(self.config.read_text(encoding="utf-8"), existing)

    def test_nonportable_env_values_are_rejected_before_file_creation(self):
        for value in ("first\u2028second", "first\x00second"):
            with self.subTest(value=value), self.assertRaises(ValueError):
                update_env_file(self.config, {"AI_MODEL": value})
            self.assertFalse(self.config.exists())

    def test_changing_custom_endpoint_does_not_reuse_previous_key(self):
        existing = {"AI_BASE_URL": "https://old.example/v1", "AI_API_KEY": "fixture-value", "AI_MODEL": "old"}
        with patch.object(sys, "path", sys.path.copy()):
            wizard = runpy.run_path(str(ROOT / "scripts/configure.py"))
        with patch("builtins.input", side_effect=["5", "https://new.example/v1", "new-model"]), \
                patch.object(sys.stdin, "isatty", return_value=True), \
                patch("getpass.getpass", return_value="") as read:
            with self.assertRaises(SystemExit):
                wizard["_configure_ai"](existing)
        self.assertNotIn("fixture-value", read.call_args.args[0])

    def test_relative_config_file_is_stable_after_chdir(self):
        self.config.write_text("INTERNAL_API_TOKEN=fixture\nNOTE_SINK=memos\n", encoding="utf-8")
        with patch.object(sys, "path", sys.path.copy()), contextlib.chdir(self.config.parent), \
                patch.dict(os.environ, {"CONFIG_FILE": self.config.name}, clear=True), \
                patch("uvicorn.run") as start, contextlib.redirect_stdout(io.StringIO()):
            runpy.run_path(str(ROOT / "scripts/run_local.py"), run_name="__main__")
            start.assert_called_once()
            self.assertEqual(os.environ["NOTE_SINK"], "memos")
            self.assertEqual(Path(os.environ["CONFIG_FILE"]), self.config.resolve())


class ComposeStartupTests(unittest.TestCase):
    def setUp(self):
        temporary = TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        scripts = self.root / "scripts"
        scripts.mkdir()
        shutil.copy(ROOT / "scripts/setup.sh", scripts)
        for name in (".env.lite.example", ".env.full.example"):
            shutil.copy(ROOT / name, self.root)
        # No Docker daemon or changes to host directory ownership in this test.
        for name, body in {
            "docker": 'test "$1" = compose',
            "id": 'if [ "$1" = -u ]; then echo 1501; else echo 1502; fi',
            "uname": 'echo "$TEST_SYSTEM"',
        }.items():
            stub = scripts / name
            stub.write_text(f"#!/bin/sh\n{body}\n", encoding="utf-8")
            stub.chmod(0o755)
        self.config = self.root / ".env"

    def setup_route(self, route):
        result = subprocess.run(
            ["bash", "scripts/setup.sh", route], cwd=self.root,
            env={**os.environ, "PATH": f"{self.root / 'scripts'}:{os.environ['PATH']}",
                 "TEST_SYSTEM": "Linux" if route == "lite" else "Darwin"},
            stdin=subprocess.DEVNULL, check=True, capture_output=True, text=True,
        )
        return result.stdout

    @unittest.skipUnless(os.name == "posix" and shutil.which("bash"), "requires POSIX and Bash")
    def test_linux_lite_prepares_bind_mounts_after_existing_local_configuration(self):
        self.config.write_text("MARKDOWN_VAULT_HOST_PATH=./custom vault\nNOTE_AGENT_GID=4200\n", encoding="utf-8")
        self.assertIn("docker compose up -d", self.setup_route("lite"))
        values = load_env(self.config)
        self.assertEqual(values["NOTE_AGENT_UID"], "1501")
        self.assertEqual(values["NOTE_AGENT_GID"], "4200")
        self.assertTrue((self.root / "custom vault").is_dir())
        self.assertTrue((self.root / "data/agent-lite").is_dir())

    @unittest.skipUnless(os.name == "posix" and shutil.which("bash"), "requires POSIX and Bash")
    def test_full_bootstraps_managed_siyuan_before_worker(self):
        first = self.setup_route("full")
        self.assertIn("postgres redis siyuan local-ingress", first)
        self.assertNotIn("agent-worker", first)
        self.config.write_text(self.config.read_text().replace("SIYUAN_API_TOKEN=", "SIYUAN_API_TOKEN=demo"))
        self.assertIn("local-ingress agent-worker siyuan", self.setup_route("full"))
        self.config.write_text(self.config.read_text().replace("NOTE_SINK=siyuan", "NOTE_SINK=markdown_vault"))
        markdown = self.setup_route("full")
        self.assertIn("local-ingress agent-worker", markdown)
        self.assertNotIn("siyuan", markdown)

    def test_compose_exposes_status_without_forwarding_worker_credentials(self):
        full = yaml.safe_load((ROOT / "docker-compose.full.yml").read_text())["services"]
        api, worker = full["agent-api"]["environment"], full["agent-worker"]["environment"]
        for key in ("NOTE_SINK", "AI_MODEL", "LLM_MODEL", "MEDIA_ENABLED", "ASR_MODE"):
            self.assertEqual(api[key], worker[key])
        for key in ("AI_API_KEY", "LLM_API_KEY", "ASR_API_KEY", "ASTRBOT_CALLBACK_TOKEN"):
            self.assertNotIn(key, api)
        self.assertIn("ASR_CONFIGURED", api)
        lite = yaml.safe_load((ROOT / "docker-compose.yml").read_text())["services"]
        env = lite["note-agent"]["environment"]
        self.assertEqual(env["CONSOLE_AUTH_MODE"], "token")
        self.assertEqual(env["CONSOLE_SETTINGS_READ_ONLY"], "1")
