"""Apply numbered SQL migrations under the database's startup lock."""

import re
import sqlite3
from pathlib import Path


_MIGRATIONS = Path(__file__).resolve().parents[1] / "migrations"
_ADD_COLUMN = re.compile(r"ALTER\s+TABLE\s+(\w+)\s+ADD\s+COLUMN\s+(\w+)\s", re.I)
_HISTORY = """CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    applied_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
)"""


def _pending(dialect, applied):
    paths = sorted((_MIGRATIONS / dialect).glob("*.sql"))
    steps = [(int(path.name.split("_", 1)[0]), path) for path in paths]
    if not steps or [version for version, _ in steps] != list(range(1, len(steps) + 1)):
        raise RuntimeError(f"invalid {dialect} migration sequence")
    known = [(version, path.name) for version, path in steps]
    if applied != known[:len(applied)]:
        raise RuntimeError(f"{dialect} migration history is not supported by this version")
    return steps[len(applied):]


def _sqlite_statements(sql):
    start = 0
    for index, char in enumerate(sql):
        if char == ";" and sqlite3.complete_statement(sql[start:index + 1]):
            yield sql[start:index + 1].strip()
            start = index + 1
    if sql[start:].strip():
        raise RuntimeError("incomplete SQLite migration statement")


def migrate_sqlite(connection):
    connection.execute("BEGIN IMMEDIATE")
    try:
        connection.execute(_HISTORY)
        applied = [tuple(row) for row in connection.execute(
            "SELECT version, name FROM schema_migrations ORDER BY version")]
        for version, path in _pending("sqlite", applied):
            for statement in _sqlite_statements(path.read_text(encoding="utf-8")):
                # Older SQLite releases cannot add a column conditionally.
                if match := _ADD_COLUMN.match(statement):
                    if connection.execute("SELECT 1 FROM pragma_table_info(?) WHERE name=?",
                                          match.groups()).fetchone():
                        continue
                connection.execute(statement)
            connection.execute("INSERT INTO schema_migrations (version, name) VALUES (?, ?)",
                               (version, path.name))
        connection.execute("COMMIT")
    except BaseException:
        connection.execute("ROLLBACK")
        raise


async def migrate_postgres(pool):
    async with pool.acquire() as connection, connection.transaction():
        await connection.execute("SELECT pg_advisory_xact_lock(6172026)")
        await connection.execute(_HISTORY)
        applied = [tuple(row) for row in await connection.fetch(
            "SELECT version, name FROM schema_migrations ORDER BY version")]
        for version, path in _pending("postgres", applied):
            await connection.execute(path.read_text(encoding="utf-8"))
            await connection.execute("INSERT INTO schema_migrations (version, name) VALUES ($1, $2)",
                                     version, path.name)
