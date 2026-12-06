import asyncio
import logging
import os

import httpx
from redis.exceptions import RedisError

from . import store
from .main import secret
from .processing import ID_PATTERN, Model, ProcessingError, SiYuan, process

LOG = logging.getLogger(__name__)


async def notify(pool, client, token):
    if not token or not (notice := await store.claim_notice(pool)):
        return False
    try:
        res = await client.post(
            "http://astrbot:8129/note-capture/result",
            headers={"X-Callback-Token": token},
            json={**dict(notice), "id": str(notice["id"])},
        )
        res.raise_for_status()
    except httpx.HTTPError:
        LOG.warning("Notification delivery pending for job %s", notice["id"])
    else:
        await pool.execute("UPDATE capture_jobs SET notified_at=now() WHERE id=$1", notice["id"])
    return True


async def main():
    token = os.environ["SIYUAN_API_TOKEN"]
    notebook = os.environ["SIYUAN_DEFAULT_NOTEBOOK_ID"]
    if not token or not ID_PATTERN.fullmatch(notebook):
        raise RuntimeError("Set SIYUAN_API_TOKEN and SIYUAN_DEFAULT_NOTEBOOK_ID before starting the worker")
    callback = secret("ASTRBOT_CALLBACK_TOKEN", optional=True)
    enabled = os.getenv("MEDIA_ENABLED", "0") == "1"
    async with (await store.connect()) as pool, store.redis_client() as redis, httpx.AsyncClient(
        timeout=15, trust_env=False, follow_redirects=False,
    ) as client:
        notes = SiYuan(client, token, notebook)
        llm, vlm = Model(client, "LLM"), Model(client, "VLM")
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
            try:
                async with asyncio.timeout(1740):
                    doc, warning = await process({**dict(job), "pool": pool}, client, notes, llm, vlm, enabled)
            except ProcessingError as err:
                LOG.warning("Job %s attempt %s: %s", job["id"], job["attempts"], err)
                await store.finish(pool, job, error=str(err), retry=err.retry)
            except Exception as err:
                LOG.warning("Job %s failed in %s", job["id"], type(err).__name__)
                await store.finish(pool, job, error="processing_error")
            else:
                await store.finish(pool, job, document=doc, warning=warning)


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO)
    asyncio.run(main())
