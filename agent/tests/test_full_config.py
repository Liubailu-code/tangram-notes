import json
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import AsyncMock, patch

import httpx

from app import main, worker
from app.full_config import FullConfigError, api_config, worker_config


STORAGE = {
    "POSTGRES_DB": "note_agent", "POSTGRES_USER": "note_agent",
    "POSTGRES_PASSWORD": "fixture-db-password", "REDIS_PASSWORD": "fixture-redis-password",
}


def report(error):
    return json.loads(str(error))


class FullConfigTests(unittest.IsolatedAsyncioTestCase):
    async def test_api_reports_errors_before_connection(self):
        personal = "p" * 40
        env = {"POSTGRES_PORT": "invalid", "ASSET_TTL_SECONDS": "-1",
               "INTERNAL_API_TOKEN": personal, "GATEWAY_API_TOKEN": personal}
        with patch.dict("os.environ", env, clear=True), patch.object(
                main.store, "connect", new_callable=AsyncMock) as connect:
            with self.assertRaises(FullConfigError) as caught:
                async with main.lifespan(main.app):
                    self.fail("invalid config started API")
        connect.assert_not_awaited()
        self.assertNotIn(personal, str(caught.exception))
        value = report(caught.exception)
        self.assertEqual(value["service"], "agent-api")
        self.assertEqual({item["field"] for item in value["issues"]},
                         {"POSTGRES_DB", "POSTGRES_USER", "POSTGRES_PASSWORD", "POSTGRES_PORT",
                          "REDIS_PASSWORD", "ASSET_TTL_SECONDS", "GATEWAY_API_TOKEN"})

    def test_markdown_worker_skips_siyuan_and_accepts_one_ai_profile(self):
        with TemporaryDirectory() as directory, patch.dict("os.environ", {
            **STORAGE, "MARKDOWN_VAULT_PATH": directory, "NOTE_SINK": "markdown_vault",
            "AI_BASE_URL": "https://fixture.invalid/v1", "AI_API_KEY": "fixture", "AI_MODEL": "vision",
            "SIYUAN_BASE_URL": "ignored",
        }, clear=True):
            config = worker_config()
        self.assertEqual(config.sink_name, "markdown_vault")
        self.assertTrue(config.llm.enabled)
        self.assertEqual(config.vlm, config.llm)

    def test_siyuan_defaults_to_managed_and_accepts_external_https(self):
        for endpoint in ("", "https://notes.example"):
            with self.subTest(endpoint=endpoint), patch.dict("os.environ", {
                    **STORAGE, "SIYUAN_API_TOKEN": "fixture", "SIYUAN_BASE_URL": endpoint,
            }, clear=True):
                self.assertEqual(worker_config().sink_name, "siyuan")

    async def test_worker_reports_configuration_issues_without_values(self):
        credential_url = str(httpx.URL("https://notes.example", username="fixture-user", password="fixture-secret"))
        with patch.dict("os.environ", {
            **STORAGE, "SIYUAN_API_TOKEN": "CHANGE_ME", "SIYUAN_BASE_URL": credential_url,
            "SIYUAN_DEFAULT_NOTEBOOK_ID": "Inbox", "VLM_MODEL": "fixture",
        }, clear=True), patch.object(worker.store, "connect", new_callable=AsyncMock) as connect:
            with self.assertRaises(FullConfigError) as caught:
                await worker.main()
        self.assertNotIn(credential_url, str(caught.exception))
        self.assertEqual({item["field"] for item in report(caught.exception)["issues"]},
                         {"SIYUAN_API_TOKEN", "SIYUAN_BASE_URL", "SIYUAN_DEFAULT_NOTEBOOK_ID", "VLM"})
        connect.assert_not_awaited()

    async def test_invalid_vault_fails_without_contacts_or_path_leaks(self):
        with TemporaryDirectory() as directory:
            vault = Path(directory) / "not-a-directory"
            vault.touch()
            transport = httpx.MockTransport(lambda request: self.fail("invalid config made an HTTP request"))
            client = httpx.AsyncClient(transport=transport)
            with patch.object(worker.httpx, "AsyncClient", return_value=client), patch.dict("os.environ", {
                **STORAGE, "NOTE_SINK": "markdown_vault", "MARKDOWN_VAULT_PATH": str(vault),
                "ASSET_SPOOL_PATH": str(Path(directory) / "spool"),
            }, clear=True), patch.object(worker.store, "connect", new_callable=AsyncMock) as connect:
                with self.assertRaises(FullConfigError) as caught:
                    await worker.main()
            self.assertNotIn(str(vault), str(caught.exception))
            self.assertEqual(report(caught.exception)["issues"],
                             [{"field": "MARKDOWN_VAULT_PATH", "code": "unavailable"}])
            connect.assert_not_awaited()

    def test_full_rejects_non_full_sink(self):
        with patch.dict("os.environ", {
            **STORAGE, "NOTE_SINK": "memos", "INTERNAL_API_TOKEN": "p" * 40,
        }, clear=True):
            for load in (api_config, worker_config):
                with self.assertRaisesRegex(FullConfigError, "unsupported_full_sink"):
                    load()
