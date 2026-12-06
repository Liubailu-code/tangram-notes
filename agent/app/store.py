import logging
import os
from pathlib import Path
from uuid import uuid4

import asyncpg
from redis.asyncio import Redis
from redis.exceptions import RedisError

WAKE_KEY = "capture:wake"
LOG = logging.getLogger(__name__)


async def connect():
    return await asyncpg.create_pool(
        host=os.getenv("POSTGRES_HOST", "postgres"),
        port=int(os.getenv("POSTGRES_PORT", "5432")),
        user=os.environ["POSTGRES_USER"], password=os.environ["POSTGRES_PASSWORD"],
        database=os.environ["POSTGRES_DB"], min_size=1, max_size=4, command_timeout=5,
    )


def redis_client():
    return Redis(
        host=os.getenv("REDIS_HOST", "redis"), port=int(os.getenv("REDIS_PORT", "6379")),
        password=os.environ["REDIS_PASSWORD"], socket_timeout=2, socket_connect_timeout=0.5,
    )


async def initialize(pool):
    async with pool.acquire() as connection, connection.transaction():
        await connection.execute("SELECT pg_advisory_xact_lock(6172026)")
        await connection.execute(Path(__file__).with_name("schema.sql").read_text(encoding="utf-8"))


async def submit(pool, capture):
    text, url, reply_to, images, digest = capture
    new_id = uuid4()
    async with pool.acquire() as connection, connection.transaction():
        row = await connection.fetchrow(
            """INSERT INTO capture_jobs (id, digest, original_text, video_url, reply_to, images)
               VALUES ($1, $2, $3, $4, $5, $6)
               ON CONFLICT (digest) DO NOTHING RETURNING id, state""",
            new_id, digest, text, url, reply_to, images,
        )
        if row:
            return row, False
        return await connection.fetchrow("SELECT id, state FROM capture_jobs WHERE digest=$1", digest), True


async def wake(redis):
    try:
        async with redis.pipeline() as pipeline:
            await pipeline.lpush(WAKE_KEY, "1").ltrim(WAKE_KEY, 0, 31).execute()
    except (RedisError, OSError):
        LOG.warning("Redis wake-up unavailable; PostgreSQL polling will recover queued work")


async def claim(pool):
    async with pool.acquire() as connection, connection.transaction():
        await connection.execute(
            """UPDATE capture_jobs SET state='failed', error='lease_expired', lease_id=NULL, lease_until=NULL,
                 notify_after=CASE WHEN reply_to<>'' THEN now() END
               WHERE state='running' AND lease_until<=now() AND attempts>=3"""
        )
        return await connection.fetchrow(
            """WITH next AS (
                 SELECT id FROM capture_jobs WHERE
                   (state='queued' AND available_at<=now()) OR
                   (state='running' AND lease_until<=now() AND attempts<3)
                 ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED
               )
               UPDATE capture_jobs AS j SET state='running', attempts=j.attempts+1,
                 lease_until=now()+interval '31 minutes', lease_id=$1
               FROM next WHERE j.id=next.id RETURNING j.*""",
            uuid4(),
        )


async def finish(pool, job, *, document=None, warning=None, error=None, retry=True):
    await pool.execute(
        """UPDATE capture_jobs SET state=$3, document_id=$4, warning=$5, error=$6,
             lease_until=NULL, lease_id=NULL,
             available_at=now()+attempts*interval '30 seconds',
             notify_after=CASE WHEN reply_to<>'' AND $3 IN ('succeeded','failed') THEN now() END
           WHERE id=$1 AND lease_id=$2""",
        job["id"], job["lease_id"],
        "succeeded" if error is None else "queued" if retry and job["attempts"] < 3 else "failed",
        document, warning, error,
    )


async def claim_notice(pool):
    return await pool.fetchrow(
        """WITH next AS (
             SELECT id FROM capture_jobs WHERE notified_at IS NULL AND notify_after<=now()
               AND notify_attempts<5 ORDER BY notify_after LIMIT 1 FOR UPDATE SKIP LOCKED
           )
           UPDATE capture_jobs AS j SET notify_attempts=j.notify_attempts+1,
             notify_after=now()+interval '2 minutes'*(j.notify_attempts+1)
           FROM next WHERE j.id=next.id
           RETURNING j.id, j.state, j.reply_to, j.warning"""
    )
