import asyncio
import json
import logging
import os
from datetime import UTC, datetime
from pathlib import Path
from uuid import UUID, uuid4

import asyncpg
from redis.asyncio import Redis
from redis.exceptions import RedisError

from .core.aggregator import append_text, available_at, fits_batch
from .core.models import PreparedCapture
from .core.revisions import note_key, output_revision
from .stores.base import AssetSpool

WAKE_KEY = "capture:wake"
LOG = logging.getLogger(__name__)
ASSET_SPOOL = AssetSpool(os.getenv("ASSET_SPOOL_PATH", "data/agent/spool"),
                         int(os.getenv("ASSET_TTL_SECONDS", str(48 * 3600))))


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
        if await connection.fetchval("SELECT to_regclass('public.capture_jobs')"):
            await connection.execute("ALTER TABLE capture_jobs ADD COLUMN IF NOT EXISTS image_refs jsonb NOT NULL DEFAULT '[]'::jsonb")
            if await connection.fetchval("""SELECT 1 FROM information_schema.columns
                                          WHERE table_schema='public' AND table_name='capture_jobs'
                                            AND column_name='images'"""):
                # Existing installations may still have the old bytea[] column.
                # Make it nullable before new submissions stop writing it.
                await connection.execute("ALTER TABLE capture_jobs ALTER COLUMN images DROP NOT NULL")
        await connection.execute(Path(__file__).with_name("schema.sql").read_text(encoding="utf-8"))
        await connection.execute("ALTER TABLE capture_jobs ADD COLUMN IF NOT EXISTS image_refs jsonb NOT NULL DEFAULT '[]'::jsonb")
        await connection.execute("ALTER TABLE capture_jobs ADD COLUMN IF NOT EXISTS document_title text")
        await connection.execute("ALTER TABLE capture_jobs ADD COLUMN IF NOT EXISTS document_path text")
        await connection.execute("ALTER TABLE capture_jobs ADD COLUMN IF NOT EXISTS document_tags jsonb NOT NULL DEFAULT '[]'::jsonb")
        await connection.execute("ALTER TABLE capture_jobs ADD COLUMN IF NOT EXISTS group_count integer NOT NULL DEFAULT 1")
        await connection.execute("ALTER TABLE capture_jobs ADD COLUMN IF NOT EXISTS group_reason text")
        await connection.execute("ALTER TABLE capture_jobs ADD COLUMN IF NOT EXISTS control_command text")
        await connection.execute("ALTER TABLE capture_jobs ADD COLUMN IF NOT EXISTS control_path text")
        await connection.execute("ALTER TABLE capture_jobs ADD COLUMN IF NOT EXISTS control_requested_at timestamptz")
        await connection.execute("ALTER TABLE capture_jobs ADD COLUMN IF NOT EXISTS control_note integer")
        await connection.execute("ALTER TABLE capture_jobs ADD COLUMN IF NOT EXISTS control_error text")
        await connection.execute("ALTER TABLE capture_jobs ADD COLUMN IF NOT EXISTS active_revision text NOT NULL DEFAULT ''")
        await connection.execute("ALTER TABLE capture_jobs ADD COLUMN IF NOT EXISTS control_revision text")
        await connection.execute("ALTER TABLE capture_jobs ADD COLUMN IF NOT EXISTS audio_ref text")


async def submit(pool, capture):
    text, url, reply_to, images, digest, audio = PreparedCapture(*capture)
    async with pool.acquire() as connection, connection.transaction():
        if reply_to and not url and audio is None:
            # Serialize submissions in one conversation, including its first batch.
            await connection.execute("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", reply_to)
        duplicate = await connection.fetchrow("""SELECT id,state FROM capture_jobs WHERE digest=$1
            UNION ALL SELECT j.id,j.state FROM capture_receipts r
            JOIN capture_jobs j ON j.id=r.batch_id WHERE r.digest=$1 LIMIT 1""", digest)
        if duplicate:
            return duplicate, True

        assets = await asyncio.to_thread(lambda: [ASSET_SPOOL.put(image) for image in images])
        refs = [asset.digest for asset in assets]
        audio_ref = None
        if audio is not None:
            asset = await asyncio.to_thread(ASSET_SPOOL.put, audio)
            audio_ref = asset.digest
            assets.append(asset)
        now = await connection.fetchval("SELECT clock_timestamp()")
        image_batch = bool(reply_to and not url and refs)
        if reply_to and not url and audio is None:
            pending = await connection.fetchrow("""SELECT id,original_text,image_refs,created_at FROM capture_jobs
                WHERE reply_to=$1 AND image_batch AND state='queued' AND attempts=0
                AND control_command IS NULL AND available_at>$2
                ORDER BY created_at DESC LIMIT 1 FOR UPDATE""", reply_to, now)
            if pending:
                combined = append_text(pending["original_text"], text)
                combined_refs = json.loads(pending["image_refs"]) + refs
                if fits_batch(combined, len(combined_refs)):
                    job_id = pending["id"]
                    due = _batch_due(now, pending["created_at"])
                    await connection.execute("""UPDATE capture_jobs SET original_text=$2,image_refs=$3::jsonb,
                        available_at=$4 WHERE id=$1""", job_id, combined, json.dumps(combined_refs), due)
                    await connection.execute("INSERT INTO capture_receipts VALUES ($1,$2)", digest, job_id)
                    await _register_assets(connection, assets)
                    return {"id": job_id, "state": "queued", "batched": True}, False
                if image_batch:
                    await connection.execute("UPDATE capture_jobs SET available_at=$2 WHERE id=$1",
                                             pending["id"], now)

        row = await connection.fetchrow(
            """INSERT INTO capture_jobs
               (id,digest,original_text,video_url,reply_to,image_refs,available_at,image_batch,created_at,audio_ref)
               VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9,$10)
               ON CONFLICT (digest) DO NOTHING RETURNING id, state""",
            uuid4(), digest, text, url, reply_to, json.dumps(refs),
            _batch_due(now, now) if image_batch else now, image_batch, now, audio_ref,
        )
        if row:
            await _register_assets(connection, assets)
            return row, False
        return await connection.fetchrow("SELECT id, state FROM capture_jobs WHERE digest=$1", digest), True


def _batch_due(now, started_at):
    return datetime.fromtimestamp(available_at(now.timestamp(), started_at.timestamp()), UTC)


async def _register_assets(connection, assets):
    for asset in sorted(assets, key=lambda asset: asset.digest):
        await connection.execute(
            """INSERT INTO capture_assets (digest, spool_path, size_bytes)
               VALUES ($1, $2, $3) ON CONFLICT (digest) DO NOTHING""",
            asset.digest, str(asset.path), asset.size,
        )


async def wake(redis):
    try:
        async with redis.pipeline() as pipeline:
            await pipeline.lpush(WAKE_KEY, "1").ltrim(WAKE_KEY, 0, 31).execute()
    except (RedisError, OSError):
        LOG.warning("Redis wake-up unavailable; PostgreSQL polling will recover queued work")


async def move(pool, job_id, path, note_index, reply_to):
    return await pool.fetchrow(
        """UPDATE capture_jobs SET control_command='move', control_path=$2, control_note=$3,
                  control_error=NULL, control_revision=NULL, control_requested_at=now(),
                  state='queued', attempts=0, available_at=now()
           WHERE id=$1 AND reply_to=$4 AND state='succeeded' AND document_id IS NOT NULL
             AND (group_count=1 AND COALESCE($3,1)=1 OR group_count>1 AND $3 BETWEEN 1 AND group_count)
           RETURNING id, state""", job_id, path, note_index, reply_to)


async def regroup(pool, job_id, command, reply_to):
    return await pool.fetchrow(
        """UPDATE capture_jobs SET control_command=$2, control_revision=$3, control_error=NULL,
                    control_path=NULL, control_note=NULL, control_requested_at=now(),
                    state='queued', attempts=0, available_at=now()
           WHERE id=$1 AND reply_to=$4 AND state='succeeded' AND document_id IS NOT NULL
             AND created_at>now()-interval '48 hours' AND video_url=''
             AND jsonb_array_length(image_refs)>=2
             AND ($2='split' AND group_count<jsonb_array_length(image_refs) OR $2='merge' AND group_count>1)
           RETURNING id,state""", job_id, command, uuid4().hex, reply_to)


async def claim(pool):
    async with pool.acquire() as connection, connection.transaction():
        await connection.execute(
            """UPDATE capture_jobs SET state=CASE WHEN control_command IS NOT NULL THEN 'succeeded' ELSE 'failed' END,
                 error=CASE WHEN control_command IS NOT NULL THEN error ELSE 'lease_expired' END,
                 control_error=CASE WHEN control_command IS NOT NULL THEN 'lease_expired' ELSE control_error END,
                 control_command=NULL, lease_id=NULL, lease_until=NULL,
                 notify_after=CASE WHEN control_command IS NULL AND reply_to<>'' THEN now()
                                   ELSE notify_after END
               WHERE state='running' AND lease_until<=now() AND attempts>=3"""
        )
        row = await connection.fetchrow(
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
        if row is None:
            return None
        hydrated = dict(row)
        if hydrated["control_command"] == "move":
            return hydrated
        if hydrated["audio_ref"]:
            hydrated["audio"] = await asyncio.to_thread(ASSET_SPOOL.get, hydrated["audio_ref"])
        try:
            refs = json.loads(hydrated.get("image_refs") or "[]")
        except (TypeError, json.JSONDecodeError):
            refs = []
        legacy_images = hydrated.get("images")
        hydrated["images"] = [ASSET_SPOOL.get(ref) for ref in refs]
        if not refs and legacy_images:
            # Rows created before the spool migration can still be read while
            # they drain; new rows never write this legacy column.
            hydrated["images"] = list(legacy_images)
        return hydrated


async def finish(pool, job, *, document=None, warning=None, error=None, retry=True,
                 title=None, path=None, tags=None, group_count=1, group_reason=None):
    await pool.execute(
        """UPDATE capture_jobs SET state=$3, document_id=$4, document_title=$5, document_path=$6,
             document_tags=$7::jsonb, group_count=$8, group_reason=$9, warning=$10, error=$11,
             lease_until=NULL, lease_id=NULL,
             available_at=now()+attempts*interval '30 seconds',
             notify_after=CASE WHEN reply_to<>'' AND $3 IN ('succeeded','failed') THEN now() END
           WHERE id=$1 AND lease_id=$2""",
        job["id"], job["lease_id"],
        "succeeded" if error is None else "queued" if retry and job["attempts"] < 3 else "failed",
        document, title, path, json.dumps(list(tags or ())), group_count, group_reason, warning, error,
    )


async def list_notes(pool, batch_id, revision=""):
    return await pool.fetch("""SELECT * FROM capture_notes WHERE batch_id=$1 AND revision=$2
                            ORDER BY note_key""", batch_id, revision)


async def finish_move(pool, job, *, document=None, error=None, retry=True):
    index = job["control_note"] or 1
    pending = error is not None and retry and job["attempts"] < 3
    async with pool.acquire() as connection, connection.transaction():
        if not await _lock_batch_lease(connection, job):
            return
        if error is None:
            await connection.execute("""UPDATE capture_notes SET document_id=$3, path=$4
                WHERE batch_id=$1 AND note_key=$2 AND state='succeeded'""",
                                     job["id"], note_key(job["active_revision"], index - 1),
                                     document, job["control_path"])
        await connection.execute("""UPDATE capture_jobs SET
            state=CASE WHEN $3 THEN 'queued' ELSE 'succeeded' END,
            control_command=CASE WHEN $3 THEN control_command END, control_error=$4,
            document_id=CASE WHEN $5 THEN $6 ELSE document_id END,
            document_path=CASE WHEN $5 THEN control_path ELSE document_path END,
            lease_id=NULL, lease_until=NULL, available_at=now()+attempts*interval '30 seconds'
            WHERE id=$1 AND lease_id=$2""", job["id"], job["lease_id"], pending,
                                 error, error is None and index == 1, document)


async def finish_regroup(pool, job, *, document=None, warning=None, error=None, retry=True):
    pending = error is not None and retry and job["attempts"] < 3
    await pool.execute("""UPDATE capture_jobs SET
        state=CASE WHEN $3 THEN 'queued' ELSE 'succeeded' END,
        control_command=CASE WHEN $3 THEN control_command END, control_error=$4,
        active_revision=CASE WHEN $5 THEN control_revision ELSE active_revision END,
        document_id=CASE WHEN $5 THEN $6 ELSE document_id END,
        document_title=CASE WHEN $5 THEN $7 ELSE document_title END,
        document_path=CASE WHEN $5 THEN $8 ELSE document_path END,
        document_tags=CASE WHEN $5 THEN $9::jsonb ELSE document_tags END,
        group_count=CASE WHEN $5 THEN $10 ELSE group_count END,
        group_reason=CASE WHEN $5 THEN $11 ELSE group_reason END,
        warning=CASE WHEN $5 THEN $12 ELSE warning END, lease_id=NULL, lease_until=NULL,
        available_at=now()+attempts*interval '30 seconds'
        WHERE id=$1 AND lease_id=$2 AND lease_until>clock_timestamp()""",
                       job["id"], job["lease_id"], pending, error, error is None, document,
                       job.get("note_title"), job.get("note_path"), json.dumps(list(job.get("note_tags", ()))),
                       job["group_count"], job["group_reason"], warning)


async def _lock_batch_lease(connection, job):
    return await connection.fetchval("""SELECT 1 FROM capture_jobs
        WHERE id=$1 AND lease_id=$2 AND lease_until>clock_timestamp() FOR UPDATE""",
                                     job["id"], job["lease_id"])


async def save_plan(pool, job, groups):
    async with pool.acquire() as connection, connection.transaction():
        if not await _lock_batch_lease(connection, job):
            return False
        revision = output_revision(job)
        await connection.executemany("""INSERT INTO capture_notes (batch_id,id,note_key,image_indexes,revision)
            VALUES ($1,$2,$3,$4::jsonb,$5) ON CONFLICT(batch_id,note_key) DO NOTHING""",
                                     [(job["id"], note_id, note_key(revision, i), json.dumps(indexes), revision)
                                      for i, (note_id, indexes) in enumerate(groups)])
        return True


async def save_note(pool, job, note_id, *, title, path, tags, warning, document=None):
    async with pool.acquire() as connection, connection.transaction():
        if not await _lock_batch_lease(connection, job):
            return False
        result = await connection.execute("""UPDATE capture_notes
            SET title=$3,path=$4,tags=$5::jsonb,warning=$6,document_id=$7,state=$8
            WHERE batch_id=$1 AND id=$2 AND state='pending'""",
                                          job["id"], UUID(str(note_id)), title, path, json.dumps(list(tags)),
                                          warning, document, "succeeded" if document else "pending")
        return result == "UPDATE 1"


async def claim_notice(pool):
    return await pool.fetchrow(
        """WITH next AS (
             SELECT id FROM capture_jobs WHERE notified_at IS NULL AND notify_after<=now()
               AND state IN ('succeeded','failed')
               AND notify_attempts<5 ORDER BY notify_after LIMIT 1 FOR UPDATE SKIP LOCKED
           )
           UPDATE capture_jobs AS j SET notify_attempts=j.notify_attempts+1,
             notify_after=now()+interval '2 minutes'*(j.notify_attempts+1)
           FROM next WHERE j.id=next.id
           RETURNING j.id, j.state, j.reply_to, j.warning, j.document_title, j.document_path,
                     j.document_tags, j.group_count, j.group_reason"""
    )
