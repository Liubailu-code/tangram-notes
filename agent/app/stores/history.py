"""Bounded console queries over metadata shared by SQLite and PostgreSQL."""

from __future__ import annotations

import json
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field


class HistoryQuery(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    view: Literal["jobs", "notes"] = "jobs"
    state: Literal["", "active", "queued", "running", "succeeded", "failed"] = ""
    sort: Literal["newest", "oldest", "failed_first"] = "newest"
    search: str = Field(default="", max_length=256, pattern=r"^[^\x00]*$")
    folder: str = Field(default="", max_length=1024, pattern=r"^[^\x00]*$")
    tag: str = Field(default="", max_length=256, pattern=r"^[^\x00]*$")
    limit: int = Field(default=50, ge=1, le=100)
    offset: int = Field(default=0, ge=0, le=2_147_483_647)


def history_queries(query: HistoryQuery, *, postgres: bool):
    """Only the two SQL dialects and fixed ordering choices affect query text."""
    table = "capture_jobs" if postgres else "capture_batches"
    expand_tags = ("jsonb_array_elements_text(document_tags) AS tags(value)" if postgres
                   else "json_each(document_tags) AS tags")
    params = []

    def bind(value):
        params.append(value)
        return ("$" if postgres else "?") + str(len(params))

    yield "counts", f"""SELECT state, count(*) AS amount, sum(group_count) AS documents
        FROM {table} GROUP BY state""", ()

    conditions = []
    if query.view == "notes":
        # Single captures have no capture_notes row. A regroup retains older
        # revisions on disk, but only the current revision belongs in the list.
        source = f"""SELECT b.id, b.created_at, b.state, b.group_count, n.note_key,
                COALESCE(n.document_id, b.document_id) AS document_id,
                COALESCE(n.title, b.document_title) AS document_title,
                COALESCE(n.path, b.document_path, 'Inbox') AS document_path,
                COALESCE(n.tags, b.document_tags) AS document_tags
            FROM {table} b LEFT JOIN capture_notes n
              ON b.id=n.batch_id AND b.active_revision=n.revision AND n.state='succeeded'
            WHERE b.state='succeeded'"""
        yield "folders", f"""SELECT document_path AS name, count(*) AS amount FROM ({source}) AS notes
            GROUP BY document_path ORDER BY amount DESC, name LIMIT 200""", ()
        yield "tags", f"""SELECT tags.value AS name, count(*) AS amount FROM ({source}) AS notes,
            {expand_tags} GROUP BY tags.value ORDER BY amount DESC, name LIMIT 40""", ()
        if query.folder:
            conditions.append(f"document_path={bind(query.folder)}")
        if query.tag:
            conditions.append(f"EXISTS (SELECT 1 FROM {expand_tags} WHERE tags.value={bind(query.tag)})")
    else:
        source = f"""SELECT id,state,attempts,document_id,document_title,document_path,document_tags,
            group_count,group_reason,warning,error,control_error,created_at FROM {table}"""
        if query.state == "active":
            conditions.append("state IN ('queued','running')")
        elif query.state:
            conditions.append(f"state={bind(query.state)}")

    if query.search:
        term = bind(query.search)
        # Substring search treats user-entered % and _ literally. Expand JSON
        # tags, since older SQLite rows can contain escaped Unicode.
        contains = "strpos" if postgres else "instr"
        columns = ["document_title", "document_path", "document_id", "CAST(id AS TEXT)"]
        if query.view == "jobs":
            columns.extend(["error", "control_error"])
        checks = [f"{contains}(lower({column}), lower({term}))>0" for column in columns]
        checks.append(f"EXISTS (SELECT 1 FROM {expand_tags} WHERE {contains}(lower(tags.value), lower({term}))>0)")
        conditions.append("(" + " OR ".join(checks) + ")")

    where = " AND ".join(conditions) or "1=1"
    order = "created_at ASC, id ASC" if query.sort == "oldest" else "created_at DESC, id DESC"
    if query.sort == "failed_first":
        order = "CASE state WHEN 'failed' THEN 0 WHEN 'running' THEN 1 WHEN 'queued' THEN 2 ELSE 3 END, " + order
    if query.view == "notes":
        order += ", note_key"
    filtered = f"FROM ({source}) AS entries WHERE {where}"
    if query.view == "notes" or query.search:
        yield "total", f"SELECT count(*) AS amount {filtered}", tuple(params)
    yield "items", f"""SELECT entries.* {filtered} ORDER BY {order}
        LIMIT {bind(query.limit)} OFFSET {bind(query.offset)}""", tuple(params)


def history_response(query, results):
    counts = dict.fromkeys(("queued", "running", "succeeded", "failed", "notes"), 0)
    for row in results["counts"]:
        counts[row["state"]] = row["amount"]
        if row["state"] == "succeeded":
            counts["notes"] = row["documents"]
    items = [dict(item) for item in results["items"]]
    if "total" in results:
        total = results["total"][0]["amount"]
    else:
        state = query.state
        total = counts["running"] + counts["queued"]
        if not state:
            total += counts["succeeded"] + counts["failed"]
        elif state != "active":
            total = counts[state]
    for item in items:
        if "note_key" in item:
            key = item.pop("note_key") or "0"
            item["note_index"] = int(key.rsplit(":", 1)[-1]) + 1
        item["document_tags"] = json.loads(item["document_tags"])
    result = {"items": items, "total": total, "counts": counts}
    for field in ("folders", "tags"):
        if field in results:
            result[field] = [[row["name"], row["amount"]] for row in results[field]]
    return result
