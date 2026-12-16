import subprocess
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

import httpx

from app.entrypoints import lite_app
from app.local_config import load_env, update_env_file
from app.stores.sqlite_store import SQLiteJobStore

ROOT = Path(__file__).resolve().parents[2]


class LocalConfigTests(unittest.TestCase):
    def test_load_env_handles_utf8_bom_and_update_preserves_formatting(self):
        with TemporaryDirectory() as directory:
            env_file = Path(directory) / ".env"
            env_file.write_text("\ufeffTZ=Asia/Shanghai\nNOTE_SINK=markdown_vault\n", encoding="utf-8")
            self.assertEqual(load_env(env_file), {"TZ": "Asia/Shanghai", "NOTE_SINK": "markdown_vault"})
            update_env_file(env_file, {"NOTE_SINK": "siyuan"})
            update_env_file(env_file, {"NOTE_SINK": "markdown_vault"})
            self.assertEqual(env_file.read_text(encoding="utf-8"), "TZ=Asia/Shanghai\nNOTE_SINK=markdown_vault\n")

    def test_update_env_file_rejects_newline_injection(self):
        with TemporaryDirectory() as directory:
            env_file = Path(directory) / ".env"
            with self.assertRaises(ValueError):
                update_env_file(env_file, {"AI_MODEL": "ok\nINTERNAL_API_TOKEN=hacked"})
            self.assertFalse(env_file.exists())

    def test_configure_non_interactive_replaces_placeholder_and_keeps_ai(self):
        with TemporaryDirectory() as directory:
            env_file = Path(directory) / ".env"
            env_file.write_text(
                "INTERNAL_API_TOKEN=CHANGE_ME\nAI_BASE_URL=https://ai.example/v1\nAI_API_KEY=demo\nAI_MODEL=demo-model\n",
                encoding="utf-8",
            )
            subprocess.run(
                [sys.executable, str(ROOT / "scripts" / "configure.py"), "--path", str(env_file), "--non-interactive"],
                check=True,
                capture_output=True,
                text=True,
            )
            values = load_env(env_file)
            self.assertEqual(values["CONSOLE_AUTH_MODE"], "local")
            self.assertNotEqual(values["INTERNAL_API_TOKEN"], "CHANGE_ME")
            self.assertGreaterEqual(len(values["INTERNAL_API_TOKEN"]), 32)
            self.assertEqual(values["AI_BASE_URL"], "https://ai.example/v1")
            self.assertEqual(values["AI_MODEL"], "demo-model")
            self.assertEqual(values["MARKDOWN_VAULT_HOST_PATH"], values["MARKDOWN_VAULT_PATH"])
            self.assertNotIn("AGENT_API_BASE_URL", values)
            self.assertNotIn("ASTRBOT_CALLBACK_URL", values)


class LocalModeConsoleTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.directory = Path(directory.name)
        self.env_file = self.directory / ".env"
        self.store = SQLiteJobStore(self.directory / "local.sqlite3")
        self.addAsyncCleanup(self.store.close)
        await self.store.initialize()
        config = patch.dict(
            "os.environ",
            {
                "CONFIG_FILE": str(self.env_file),
                "CONSOLE_AUTH_MODE": "local",
                "INTERNAL_API_TOKEN": "p" * 40,
                "GATEWAY_API_TOKEN": "g" * 40,
                "NOTE_SINK": "markdown_vault",
                "MARKDOWN_VAULT_PATH": str(self.directory / "vault"),
                "AI_BASE_URL": "",
                "AI_API_KEY": "existing-secret",
                "AI_MODEL": "",
            },
        )
        config.start()
        self.addCleanup(config.stop)
        runtime = patch.object(lite_app.runtime, "store", self.store)
        runtime.start()
        self.addCleanup(runtime.stop)
        self.client = httpx.AsyncClient(
            transport=httpx.ASGITransport(app=lite_app.app),
            base_url="http://127.0.0.1:8000",
        )
        self.addAsyncCleanup(self.client.aclose)

    async def test_root_redirects_and_local_console_allows_loopback_only(self):
        root = await self.client.get("/", follow_redirects=False)
        self.assertEqual(root.status_code, 307)
        self.assertEqual(root.headers["location"], "/console")

        setup = await self.client.get("/setup")
        self.assertEqual(setup.status_code, 200)
        self.assertEqual(setup.json()["auth_mode"], "local")
        self.assertTrue(setup.json()["settings"]["ai_api_key_configured"])

        # Cross-origin requests must not inherit loopback passwordless access.
        cross = await self.client.post("/setup/check", headers={"Origin": "https://evil.example"})
        self.assertEqual(cross.status_code, 401)

        # Ingest API still requires an explicit token even in local console mode.
        ingest = await self.client.post("/api/v1/ingest", json={"text": "hello"})
        self.assertEqual(ingest.status_code, 401)

        # Gateway token is still rejected from admin routes.
        gateway = await self.client.get("/setup", headers={"X-Internal-Token": "g" * 40})
        self.assertEqual(gateway.status_code, 403)

    async def test_setup_config_persists_settings_and_preserves_blank_secrets(self):
        response = await self.client.post(
            "/setup/config",
            json={
                "note_sink": "markdown_vault",
                "vault_path": "",
                "ai_base_url": "https://api.deepseek.com",
                "ai_api_key": "",
                "ai_model": "deepseek-chat",
            },
        )
        self.assertEqual(response.status_code, 200)
        body = response.json()
        self.assertEqual(body["settings"]["vault_path"], str(Path("data/vault")))
        self.assertEqual(body["settings"]["ai_base_url"], "https://api.deepseek.com")
        self.assertTrue(body["settings"]["ai_api_key_configured"])
        saved = load_env(self.env_file)
        self.assertEqual(saved["AI_BASE_URL"], "https://api.deepseek.com")
        self.assertNotIn("AI_API_KEY", saved)

        bad = await self.client.post(
            "/setup/config",
            json={"note_sink": "markdown_vault", "ai_model": "bad\nKEY=1"},
        )
        self.assertEqual(bad.status_code, 422)

    async def test_changing_active_service_url_requires_a_new_key(self):
        with patch.dict("os.environ", {"AI_BASE_URL": "https://old.example/v1", "AI_MODEL": "model",
                                      "MEMOS_BASE_URL": "https://notes.example", "MEMOS_API_TOKEN": "fixture"}):
            for field in ("ai_base_url", "memos_base_url"):
                changed = await self.client.post("/setup/config", json={field: "https://new.example/v1"})
                self.assertEqual(changed.status_code, 422)
                self.assertEqual(changed.json()["detail"], "new service key required")
            self.assertFalse(self.env_file.exists())
            same = await self.client.post("/setup/config", json={"ai_base_url": "https://old.example/v1/"})
            self.assertEqual(same.status_code, 200)
            updated = await self.client.post("/setup/config", json={
                "ai_base_url": "https://new.example/v1", "ai_api_key": "new-fixture",
            })
            self.assertEqual(updated.status_code, 200)
            self.assertNotIn("new-fixture", updated.text)
            self.assertEqual(load_env(self.env_file)["AI_API_KEY"], "new-fixture")

    async def test_local_taxonomy_and_ai_check_endpoints(self):
        taxonomy = await self.client.get("/api/v1/admin/taxonomy")
        self.assertEqual(taxonomy.status_code, 200)
        self.assertEqual(taxonomy.json(), {"paths": [], "tags": []})

        ai_unconfigured = await self.client.post("/setup/check-ai")
        self.assertEqual(ai_unconfigured.status_code, 400)

    async def test_partial_settings_keep_other_backends_and_report_effective_capabilities(self):
        with patch.dict("os.environ", {
            "MEMOS_BASE_URL": "https://memo.example",
            "JOPLIN_NOTEBOOK_ID": "a" * 32,
            "LLM_BASE_URL": "https://model.example", "LLM_MODEL": "override",
            "ASR_MODE": "cloud", "ASR_MODEL": "transcriber", "ASR_API_KEY": "asr-fixture", "ASR_BASE_URL": "",
        }):
            result = await self.client.post("/setup/config", json={"ai_model": "fallback"})
            self.assertEqual(result.status_code, 200, result.text)
            settings = result.json()["settings"]
            self.assertEqual(settings["vault_path"], str(self.directory / "vault"))
            self.assertEqual(settings["memos_base_url"], "https://memo.example")
            self.assertEqual(settings["joplin_notebook_id"], "a" * 32)
            self.assertEqual(load_env(self.env_file), {"AI_MODEL": "fallback"})
            setup = (await self.client.get("/setup")).json()
            self.assertTrue(setup["settings_editable"])
            self.assertTrue(setup["ai_enabled"])
            self.assertEqual(setup["ai_model"], "override")
            self.assertEqual(setup["asr_mode"], "disabled")
            with patch.dict("os.environ", {"ASR_BASE_URL": "https://asr.example", "CONSOLE_SETTINGS_READ_ONLY": "1"}):
                response = await self.client.get("/setup")
                self.assertEqual(response.json()["asr_mode"], "cloud")
                self.assertFalse(response.json()["settings_editable"])
                self.assertNotIn("asr-fixture", response.text)
