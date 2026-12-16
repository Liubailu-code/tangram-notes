"""Exercise the AstrBot callback handler without starting a bot or HTTP server."""

import asyncio
import os
import runpy
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch
from uuid import uuid4


class ServiceUnavailable(Exception):
    pass


class Star:
    def __init__(self, context):
        self.context = context


def load_plugin():
    plugin = Path(__file__).resolve().parents[2] / "integrations" / "astrbot_plugin_note_capture" / "main.py"
    web = SimpleNamespace(HTTPServiceUnavailable=ServiceUnavailable, json_response=dict)
    filters = SimpleNamespace(EventMessageType=SimpleNamespace(PRIVATE_MESSAGE=1),
                              event_message_type=lambda *args, **kwargs: lambda handler: handler)
    modules = {
        "aiohttp": SimpleNamespace(web=web, ClientError=Exception, ClientSession=None, ClientTimeout=None),
        "astrbot.api": SimpleNamespace(logger=None),
        "astrbot.api.star": SimpleNamespace(Context=object, Star=Star),
        "astrbot.api.event": SimpleNamespace(AstrMessageEvent=object, filter=filters,
                                             MessageChain=lambda: SimpleNamespace(message=str)),
        "astrbot.api.message_components": SimpleNamespace(Image=object, Record=object),
        "astrbot.core.utils.astrbot_path": SimpleNamespace(get_astrbot_temp_path=None),
    }
    with patch.dict(sys.modules, modules):
        return runpy.run_path(str(plugin))["NoteCapture"]


class ReceiptTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.send = AsyncMock(return_value=True)
        with patch.dict(os.environ, {"ASTRBOT_CALLBACK_TOKEN": "fixture"}, clear=True):
            self.plugin = load_plugin()(SimpleNamespace(send_message=self.send))
        self.batch = str(uuid4())

    async def deliver(self, state):
        body = {"id": self.batch, "state": state, "reply_to": "qq:FriendMessage:fixture"}
        request = SimpleNamespace(headers={"X-Callback-Token": "fixture"}, json=AsyncMock(return_value=body))
        return await self.plugin.on_result(request)

    async def test_duplicate_delivery_is_acknowledged_once_per_job(self):
        for _ in range(2):
            self.assertEqual(await self.deliver("succeeded"), {"ok": True})
        self.send.assert_awaited_once()
        self.batch = str(uuid4())
        await self.deliver("succeeded")
        self.assertEqual(self.send.await_count, 2)

    async def test_manual_retry_success_follows_failure_exactly_once(self):
        for state in ("failed", "failed", "succeeded", "succeeded", "failed"):
            self.assertEqual(await self.deliver(state), {"ok": True})
        self.assertEqual(self.send.await_count, 2)
        self.assertIn("失败", self.send.await_args_list[0].args[1])
        self.assertIn("已写入笔记", self.send.await_args_list[1].args[1])

    async def test_failed_send_remains_eligible_for_redelivery(self):
        self.send.side_effect = [False, True]
        with self.assertRaises(ServiceUnavailable):
            await self.deliver("succeeded")
        for _ in range(2):
            self.assertEqual(await self.deliver("succeeded"), {"ok": True})
        self.assertEqual(self.send.await_count, 2)

    async def test_inflight_receipt_blocks_only_its_own_state(self):
        started = asyncio.Event()
        release = asyncio.Event()

        async def send(target, message):
            if "失败" in message:
                started.set()
                await release.wait()
            return True

        self.send.side_effect = send
        pending = asyncio.create_task(self.deliver("failed"))
        try:
            await asyncio.wait_for(started.wait(), 2)
            with self.assertRaises(ServiceUnavailable):
                await self.deliver("failed")
            self.assertEqual(await self.deliver("succeeded"), {"ok": True})
        finally:
            release.set()
            await pending
        self.assertEqual(self.send.await_count, 2)
