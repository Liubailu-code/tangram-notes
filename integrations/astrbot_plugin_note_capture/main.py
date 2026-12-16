import asyncio
import base64
import hmac
import json
import os
import re
import secrets
from collections import deque
from pathlib import Path
from urllib.parse import urlsplit
from urllib.request import url2pathname
from uuid import UUID

from aiohttp import ClientError, ClientSession, ClientTimeout, web
from astrbot.api import logger
from astrbot.api.event import AstrMessageEvent, MessageChain, filter
from astrbot.api.message_components import Image, Record
from astrbot.api.star import Context, Star
from astrbot.core.utils.astrbot_path import get_astrbot_temp_path

MAX_BYTES = 5 * 1024 * 1024


def local_attachment(component, remaining):
    scratch = Path(get_astrbot_temp_path()).resolve()
    for value in (component.path, component.file, component.url):
        if not value:
            continue
        path = Path(value)
        if not path.is_absolute():
            parts = urlsplit(value)
            if parts.scheme != "file" or parts.netloc or parts.query or parts.fragment:
                continue
            path = Path(url2pathname(parts.path))
            if not path.is_absolute():
                continue
        if not path.is_relative_to(scratch):
            continue
        path = path.resolve()
        if path.is_relative_to(scratch) and path.is_file():
            with path.open("rb") as file:
                data = file.read(remaining + 1)
            if not data or len(data) > remaining:
                raise ValueError("attachment size limit")
            return data
    raise ValueError("attachment not materialized by AstrBot")


class NoteCapture(Star):
    def __init__(self, context: Context):
        super().__init__(context)
        self.gateway = os.getenv("GATEWAY_API_TOKEN", "")
        self.callback = os.getenv("ASTRBOT_CALLBACK_TOKEN", "")
        self.agent_api = (os.getenv("AGENT_API_BASE_URL") or "http://agent-api:8000").rstrip("/")
        self.direct_capture = os.getenv("ASTRBOT_DIRECT_CAPTURE", "1") != "0"
        self.state_path = Path(os.getenv("ASTRBOT_STATE_PATH", "/AstrBot/data/note_capture_state.json"))
        self.pair_code = f"{secrets.randbelow(1_000_000):06d}"
        self.allowlist = set(filter_value.strip() for filter_value in
                             os.getenv("ASTRBOT_ALLOWED_SENDERS", "").split(",") if filter_value.strip())
        self.session = None
        self.runner = None
        self.received = deque(maxlen=256)
        self.receiving = set()
        self.last_jobs = {}

    def _load_state(self):
        try:
            payload = json.loads(self.state_path.read_text(encoding="utf-8"))
            allowlist = payload.get("allowlist", [])
            jobs = payload.get("last_jobs", {})
            if isinstance(allowlist, list):
                self.allowlist.update(str(item) for item in allowlist if isinstance(item, str))
            if isinstance(jobs, dict):
                self.last_jobs.update({str(key): str(value) for key, value in jobs.items()
                                       if isinstance(key, str) and isinstance(value, str)})
        except (OSError, ValueError, TypeError):
            logger.warning("Note Capture state file is unavailable; starting with configured bindings")

    def _save_state(self):
        payload = {"allowlist": sorted(self.allowlist), "last_jobs": self.last_jobs}
        try:
            self.state_path.parent.mkdir(parents=True, exist_ok=True)
            temporary = self.state_path.with_suffix(self.state_path.suffix + ".tmp")
            temporary.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
            temporary.replace(self.state_path)
        except OSError:
            logger.warning("Note Capture state could not be persisted")

    async def initialize(self):
        self._load_state()
        if min(len(self.gateway), len(self.callback)) < 32 or self.gateway == self.callback:
            logger.warning("Note Capture inactive: configure separate gateway/callback tokens")
            return
        if not self.allowlist:
            logger.info("Note Capture pairing code: %s", self.pair_code)
        server = web.Application(client_max_size=4096)
        server.router.add_post("/note-capture/result", self.on_result)
        self.runner = web.AppRunner(server, access_log=None)
        await self.runner.setup()
        try:
            await web.TCPSite(self.runner, "0.0.0.0", 8129).start()
        except OSError:
            await self.runner.cleanup()
            raise
        self.session = ClientSession(timeout=ClientTimeout(total=5), trust_env=False)

    async def terminate(self):
        if self.session:
            await self.session.close()
        if self.runner:
            await self.runner.cleanup()

    async def on_result(self, request):
        if not hmac.compare_digest(request.headers.get("X-Callback-Token", "").encode(), self.callback.encode()):
            raise web.HTTPUnauthorized()
        try:
            data = await request.json()
            job_id = UUID(data["id"])
            reply_to = data["reply_to"]
            state = data["state"]
            if not re.fullmatch(r"[^:\s]+:FriendMessage:.+", reply_to) or state not in ("succeeded", "failed"):
                raise ValueError
        except (ValueError, KeyError, AttributeError, TypeError):
            raise web.HTTPBadRequest() from None
        # A manual retry can succeed after the same job has already reported failure.
        receipt = (job_id, state)
        if receipt in self.received:
            return web.json_response({"ok": True})
        if receipt in self.receiving:
            raise web.HTTPServiceUnavailable()
        if state == "succeeded":
            title = str(data.get("document_title") or "")
            path = str(data.get("document_path") or "Inbox")
            tags = data.get("document_tags") or []
            if isinstance(tags, str):
                try:
                    tags = json.loads(tags)
                except (TypeError, ValueError, json.JSONDecodeError):
                    tags = []
            tag_text = "、".join(str(tag) for tag in tags[:6]) if isinstance(tags, list) else ""
            message = "已写入笔记。"
            if title:
                message += f"《{title}》"
            message += f"\n路径：/{path}"
            if tag_text:
                message += f"\n标签：{tag_text}"
            groups = data.get("group_count")
            try:
                if groups and int(groups) > 1:
                    message += f"\n已拆分为 {groups} 篇。"
            except (TypeError, ValueError):
                pass
        else:
            message = "收录处理失败，请检查服务日志。"
        if state == "succeeded" and data.get("warning"):
            message += " 部分分析未完成，已在笔记里标注。"
        self.receiving.add(receipt)
        try:
            async with asyncio.timeout(10):
                delivered = await self.context.send_message(reply_to, MessageChain().message(message))
            if delivered is False:
                raise web.HTTPServiceUnavailable()
            self.received.append(receipt)
        finally:
            self.receiving.discard(receipt)
        return web.json_response({"ok": True})

    @filter.event_message_type(filter.EventMessageType.PRIVATE_MESSAGE, priority=100)
    async def capture(self, event: AstrMessageEvent):
        origin = event.unified_msg_origin
        sender = event.get_sender_id()
        if not self.session or not sender:
            return
        text = (event.message_str or "").strip()
        sender_key = f"{origin.split(':', 1)[0]}:{sender}"
        bind = re.fullmatch(r"/?bind\s+([0-9]{6})", text, re.I)
        if bind:
            event.should_call_llm(False)
            event.stop_event()
            if hmac.compare_digest(bind[1], self.pair_code):
                self.allowlist.add(sender_key)
                self._save_state()
                yield event.plain_result("绑定成功，之后可直接发送笔记内容。")
            else:
                yield event.plain_result("配对码无效。")
            return
        if sender_key not in self.allowlist:
            return
        control = re.match(r"^/?(status|split|merge|move|移到|拆分|合并)(?:\s|$)", text, re.I)
        if control:
            event.should_call_llm(False)
            event.stop_event()
            command_name = control[1].lower()
            command_name = {"移到": "move", "拆分": "split", "合并": "merge"}.get(command_name, command_name)
            job_id = self.last_jobs.get(origin)
            if not job_id:
                yield event.plain_result("当前会话还没有可操作的收录任务。")
                return
            path = text[control.end():].strip() or None
            note_index = None
            if command_name in {"split", "merge"} and path is not None:
                yield event.plain_result("请直接发送 /split 或 /merge，指令适用于整个批次。")
                return
            if command_name == "move" and path:
                if match := re.fullmatch(r"([1-9])\s+(/.+)", path):
                    note_index, path = int(match[1]), match[2]
            if command_name == "move" and (not path or ".." in path or len(path) > 256):
                yield event.plain_result("请使用 /move /目录，或 /move 2 /目录。")
                return
            try:
                async with asyncio.timeout(8):
                    if command_name == "status":
                        async with self.session.get(
                                f"{self.agent_api}/api/v1/jobs/{job_id}",
                                headers={"X-Internal-Token": self.gateway}) as response:
                            response.raise_for_status()
                            status = await response.json()
                        message = f"状态：{status.get('state', 'unknown')}"
                        if "documents" in status:
                            for note in status["documents"]:
                                message += (f"\n{note.get('note_index', '?')}. 《{note['title'] or '未命名笔记'}》 "
                                            f"/{note['path'] or 'Inbox'}")
                        else:
                            message += (f"\n标题：{status.get('document_title') or '未归档'}"
                                        f"\n路径：/{status.get('document_path') or 'Inbox'}")
                        if issue := status.get("control_error"):
                            message += f"\n最近纠错未完成：{issue}"
                        yield event.plain_result(message)
                    else:
                        async with self.session.post(
                                f"{self.agent_api}/api/v1/jobs/{job_id}/command",
                                headers={"X-Internal-Token": self.gateway},
                                json={"command": command_name, "path": path,
                                      "note_index": note_index, "reply_to": origin}) as response:
                            if response.status == 409:
                                if command_name == "move":
                                    yield event.plain_result("请用 /status 查看已归档的笔记序号，再提交移动。")
                                else:
                                    yield event.plain_result("只能重整 48 小时内已完成且需要改分组的多图批次。")
                                return
                            response.raise_for_status()
                        if command_name == "move":
                            yield event.plain_result("已提交移动请求。")
                        else:
                            yield event.plain_result("已提交新版归档请求，旧笔记会保留。请用 /status 查看结果。")
            except (ClientError, TimeoutError, ValueError):
                yield event.plain_result("修正指令暂未提交成功，请稍后重试。")
            return
        parts = event.get_messages()
        components = [part for part in parts if isinstance(part, Image)]
        recordings = [part for part in parts if isinstance(part, Record)]
        command = re.match(r"^/?收录(?:\s+|[：:]\s*|$)", text)
        if command:
            text = text[command.end():]
        elif not self.direct_capture and not components and not recordings and not re.search(
                r"https://(?:(?:www\.)?bilibili\.com/video/|b23\.tv/)", text):
            return
        event.should_call_llm(False)
        event.stop_event()
        if len(components) > 3 or len(text) > 20000:
            yield event.plain_result("收录超限：最多 3 张图片或 20,000 字。")
            return
        if len(recordings) > 1 or (recordings and components):
            yield event.plain_result("请单独发送一条语音，不要同时发送图片。")
            return
        images = []
        audio = ""
        remaining = MAX_BYTES
        try:
            for component in components:
                data = await asyncio.to_thread(local_attachment, component, remaining)
                remaining -= len(data)
                images.append(base64.b64encode(data).decode("ascii"))
            if recordings:
                data = await asyncio.to_thread(local_attachment, recordings[0], MAX_BYTES)
                audio = base64.b64encode(data).decode("ascii")
        except (ValueError, OSError):
            yield event.plain_result("附件未能读取或大小超过 5 MiB。")
            return
        try:
            async with self.session.post(
                f"{self.agent_api}/api/v1/ingest", allow_redirects=False,
                headers={"X-Internal-Token": self.gateway},
                json={"text": text, "images": images, "reply_to": origin, **({"audio": audio} if audio else {})},
            ) as response:
                if response.status == 422 and audio:
                    yield event.plain_result("语音需为 WAV、Ogg 或 MP3，且不能与视频链接一起收录。")
                    return
                response.raise_for_status()
                result = await response.json()
        except (ClientError, TimeoutError, ValueError):
            yield event.plain_result("未能确认收录，请稍后重试。")
            return
        self.last_jobs[origin] = result["id"]
        self._save_state()
        if result.get("batched"):
            return
        if result["duplicate"]:
            descriptions = {
                "succeeded": "已写入笔记", "queued": "已排队", "running": "正在处理", "failed": "上次处理失败",
            }
            yield event.plain_result(f"已收录过：{descriptions.get(result['state'], '已登记')}。")
        else:
            yield event.plain_result("已接收，后台处理中。")
