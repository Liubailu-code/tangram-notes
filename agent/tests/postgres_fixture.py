"""Run each PostgreSQL test in its own empty schema, including its callback queue."""

import os
from contextlib import asynccontextmanager
from uuid import uuid4

import asyncpg


@asynccontextmanager
async def isolated_pool():
    config = dict(host=os.getenv("POSTGRES_HOST", "postgres"), port=int(os.getenv("POSTGRES_PORT", "5432")),
                  user=os.environ["POSTGRES_USER"], password=os.environ["POSTGRES_PASSWORD"],
                  database=os.environ["POSTGRES_DB"])
    schema = f"fixture_{uuid4().hex}"
    admin = await asyncpg.connect(**config)
    try:
        await admin.execute(f"CREATE SCHEMA {schema}")
        try:
            async with asyncpg.create_pool(**config, min_size=1, max_size=4,
                                           server_settings={"search_path": schema}) as pool:
                yield pool
        finally:
            await admin.execute(f"DROP SCHEMA {schema} CASCADE")
    finally:
        await admin.close()
