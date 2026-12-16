import asyncio
import logging
import os
import sqlite3
import sys
import time
from contextlib import AsyncExitStack
from functools import partial

import httpx
from asyncpg import PostgresError
from redis.exceptions import RedisError

from . import store
from .ai.client import OpenAICompatibleClient
from .core.orchestrator import apply_move, apply_regroup, process_capture
from .full_config import FullConfigError, worker_config
from .notifications import deliver_notice
from .processing import ProcessingError
from .sinks import create_sink
from .stores.base import ASSET_SWEEP_INTERVAL
from .stores.postgres_store import PostgresJobStore

LOG = logging.getLogger(__name__)


async def notify(pool, client, token):
    if not token or not (notice := await store.claim_notice(pool)):
        return False
    if await deliver_notice(client, token, notice):
        await pool.execute("UPDATE capture_jobs SET notified_at=now() WHERE id=$1 AND state=$2 AND notify_after IS NOT NULL",
                           notice["id"], notice["state"])
    return True


async def main():
    config = worker_config()
    enabled = os.getenv("MEDIA_ENABLED", "0") == "1"
    try:
        spool = store.asset_spool()
    except (OSError, RuntimeError):
        raise FullConfigError("worker", [("ASSET_SPOOL_PATH", "unavailable")]) from None
    async with httpx.AsyncClient(timeout=15, trust_env=False, follow_redirects=False) as client, AsyncExitStack() as stack:
        try:
            notes = create_sink(client, name=config.sink_name)
        except (OSError, RuntimeError, sqlite3.Error):
            raise FullConfigError("worker", [("MARKDOWN_VAULT_PATH", "unavailable")]) from None
        llm = OpenAICompatibleClient(client, config.llm)
        vlm = OpenAICompatibleClient(client, config.vlm)
        pool = await stack.enter_async_context(await store.connect())
        redis = await stack.enter_async_context(store.redis_client())
        batches = PostgresJobStore(pool)
        finish_move = partial(store.finish_move, pool)
        finish_regroup = partial(store.finish_regroup, pool)
        sweep_at = time.monotonic() + ASSET_SWEEP_INTERVAL
        while True:
            await notify(pool, client, config.callback)
            if time.monotonic() >= sweep_at:
                sweep_at = time.monotonic() + ASSET_SWEEP_INTERVAL
                try:
                    await store.sweep_assets(pool, spool)
                except (OSError, ValueError, PostgresError, TimeoutError) as error:
                    LOG.warning("Asset sweep failed: %s", type(error).__name__)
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


def cli():
    logging.basicConfig(level=logging.INFO)
    try:
        asyncio.run(main())
    except FullConfigError as error:
        print(error, file=sys.stderr)
        raise SystemExit(78) from None


if __name__ == "__main__":
    cli()
