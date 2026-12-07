import asyncio
import logging
import os
from functools import partial

import httpx
from redis.exceptions import RedisError

from . import store
from .core.orchestrator import apply_move, apply_regroup, process_capture
from .main import secret
from .notifications import deliver_notice
from .processing import ProcessingError
from .ai.client import OpenAICompatibleClient, model_config
from .sinks import create_sink
from .stores.postgres_store import PostgresJobStore

LOG = logging.getLogger(__name__)


async def notify(pool, client, token):
    if not token or not (notice := await store.claim_notice(pool)):
        return False
    if await deliver_notice(client, token, notice):
        await pool.execute("UPDATE capture_jobs SET notified_at=now() WHERE id=$1", notice["id"])
    return True


async def main():
    sink_name = os.getenv("NOTE_SINK", "siyuan").lower()
    if sink_name == "siyuan":
        token = os.getenv("SIYUAN_API_TOKEN", "")
        if not token:
            raise RuntimeError("Set SIYUAN_API_TOKEN before starting the worker")
    callback = secret("ASTRBOT_CALLBACK_TOKEN", optional=True)
    enabled = os.getenv("MEDIA_ENABLED", "0") == "1"
    async with (await store.connect()) as pool, store.redis_client() as redis, httpx.AsyncClient(
        timeout=15, trust_env=False, follow_redirects=False,
    ) as client:
        try:
            notes = create_sink(client, name=sink_name)
            llm = OpenAICompatibleClient(client, model_config("LLM"))
            vlm = OpenAICompatibleClient(client, model_config("VLM"))
        except ValueError as error:
            raise RuntimeError(f"invalid sink or AI configuration: {error}") from error
        batches = PostgresJobStore(pool)
        finish_move = partial(store.finish_move, pool)
        finish_regroup = partial(store.finish_regroup, pool)
        while True:
            await notify(pool, client, callback)
            store.ASSET_SPOOL.cleanup()
            job = await store.claim(pool)
            if not job:
                try:
                    await redis.brpop(store.WAKE_KEY, timeout=1)
                except (OSError, RedisError):
                    await asyncio.sleep(2)
                continue
            if job.get("control_command") == "move":
                await apply_move(job, notes, batches.list_notes, finish_move)
                continue
            if job.get("control_command") in {"split", "merge"}:
                await apply_regroup(job, client, notes, llm, vlm, batches, finish_regroup)
                continue
            payload = {**dict(job), "pool": pool}
            try:
                async with asyncio.timeout(1740):
                    doc, warning = await process_capture(payload, client, notes, llm, vlm, enabled, batches)
            except ProcessingError as err:
                LOG.warning("Job %s attempt %s: %s", job["id"], job["attempts"], err)
                await store.finish(pool, job, error=str(err), retry=err.retry)
            except Exception as err:
                LOG.warning("Job %s failed in %s", job["id"], type(err).__name__)
                await store.finish(pool, job, error="processing_error")
            else:
                await store.finish(pool, job, document=doc, warning=warning,
                                   title=payload.get("note_title"), path=payload.get("note_path"),
                                   tags=payload.get("note_tags"), group_count=payload.get("group_count", 1),
                                   group_reason=payload.get("group_reason"))


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO)
    asyncio.run(main())
