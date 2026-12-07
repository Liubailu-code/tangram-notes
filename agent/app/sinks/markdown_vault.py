"""Obsidian/Logseq-compatible local Markdown sink with an FTS5 index."""

from __future__ import annotations

import asyncio
import os
import re
import sqlite3
from pathlib import Path
from typing import Mapping, Sequence

from .base import Note, NoteSinkError, Taxonomy


_SAFE_NAME = re.compile(r"[^\w .-]+", re.UNICODE)


class MarkdownVaultSink:
    def __init__(self, root: str | Path):
        self.root = Path(root).expanduser().resolve()
        self.root.mkdir(parents=True, exist_ok=True)
        self.assets = self.root / "assets"
        self.assets.mkdir(exist_ok=True)
        self.meta = self.root / ".note-agent"
        self.meta.mkdir(exist_ok=True)
        self.db_path = self.meta / "index.sqlite3"
        self._lock = asyncio.Lock()
        self._init_db()

    def _init_db(self):
        db = sqlite3.connect(self.db_path)
        try:
            db.execute("CREATE VIRTUAL TABLE IF NOT EXISTS notes_fts USING fts5(capture_id UNINDEXED, title, body, path)")
            db.commit()
        finally:
            db.close()

    def _safe_relative(self, value: str) -> Path:
        candidate = (self.root / value).resolve()
        if candidate != self.root and self.root not in candidate.parents:
            raise NoteSinkError("path escapes markdown vault")
        return candidate

    @staticmethod
    def _filename(title: str, capture_id: str) -> str:
        clean = _SAFE_NAME.sub("", title).strip(" .") or "Untitled"
        return f"{clean[:120]}-{capture_id[:12]}.md"

    async def health_check(self):
        async with self._lock:
            try:
                await asyncio.to_thread(self.root.mkdir, parents=True, exist_ok=True)
                writable = self.root.is_dir() and bool(self.root.stat().st_mode & 0o200)
            except OSError as error:
                raise NoteSinkError("vault_unavailable") from error
        return {"ok": writable, "type": "markdown_vault", "path": str(self.root)}

    async def list_taxonomy(self) -> Taxonomy:
        paths: set[str] = set()
        tags: set[str] = set()
        for file in self.root.rglob("*.md"):
            if ".note-agent" in file.parts:
                continue
            paths.add(file.parent.relative_to(self.root).as_posix() or "Inbox")
            try:
                text = file.read_text(encoding="utf-8", errors="replace")
            except OSError:
                continue
            tags.update(re.findall(r"(?<!\w)#([\w/-]+)", text))
        return Taxonomy(tuple(sorted(paths)), tuple(sorted(tags)))

    async def upload_asset(self, data: bytes, name: str) -> str:
        safe_name = Path(name).name
        if not safe_name or safe_name in {".", ".."}:
            raise NoteSinkError("invalid asset name")
        target = self.assets / safe_name
        target.write_bytes(data)
        return target.relative_to(self.root).as_posix()

    async def search_related(self, query: str, k: int = 3) -> Sequence[dict[str, str]]:
        if not query.strip() or k <= 0:
            return []
        async with self._lock:
            def search():
                db = sqlite3.connect(self.db_path)
                try:
                    rows = db.execute(
                        "SELECT capture_id,title,path FROM notes_fts WHERE notes_fts MATCH ? LIMIT ?",
                        (query.replace('"', ' '), k),
                    ).fetchall()
                finally:
                    db.close()
                return [{"id": row[0], "title": row[1], "link": row[2]} for row in rows]
            try:
                return await asyncio.to_thread(search)
            except sqlite3.OperationalError:
                return []

    async def find_capture(self, capture_id: str) -> str | None:
        async with self._lock:
            def find():
                db = sqlite3.connect(self.db_path)
                try:
                    row = db.execute("SELECT path FROM notes_fts WHERE capture_id=? LIMIT 1", (capture_id,)).fetchone()
                finally:
                    db.close()
                return row[0] if row else None
            return await asyncio.to_thread(find)

    def format_link(self, item: Mapping[str, str] | str) -> str:
        title = item.get("title", "") if isinstance(item, Mapping) else str(item)
        title = re.sub(r"[\r\n\[\]]+", " ", title).strip() or "Untitled"
        return f"[[{title}]]"

    async def upsert_note(self, note: Note, key: str | None = None) -> str:
        capture_id = key or note.capture_id
        if not re.fullmatch(r"[A-Za-z0-9._:-]{1,128}", capture_id):
            raise NoteSinkError("invalid capture id")
        path = self._safe_relative(note.path)
        path.mkdir(parents=True, exist_ok=True)
        async with self._lock:
            def existing_path():
                db = sqlite3.connect(self.db_path)
                try:
                    row = db.execute("SELECT path FROM notes_fts WHERE capture_id=? LIMIT 1", (capture_id,)).fetchone()
                finally:
                    db.close()
                return row[0] if row else None
            previous = await asyncio.to_thread(existing_path)
        target = self._safe_relative(previous) if previous else path / self._filename(note.title, capture_id)
        safe_title = re.sub(r"[\r\n:]+", " ", note.title).strip() or "Untitled"
        safe_tags = [re.sub(r"[^\w/-]+", "", tag).strip("/") for tag in note.tags]
        tags = ", ".join(tag for tag in safe_tags if tag)
        frontmatter = "---\n" f"capture_id: {capture_id}\n" f"title: {safe_title}\n"
        if tags:
            frontmatter += f"tags: [{tags}]\n"
        frontmatter += "---\n\n"
        body = frontmatter + note.markdown.rstrip() + "\n"
        async with self._lock:
            await asyncio.to_thread(target.write_text, body, encoding="utf-8")
            def index():
                db = sqlite3.connect(self.db_path)
                try:
                    db.execute("DELETE FROM notes_fts WHERE capture_id=?", (capture_id,))
                    db.execute("INSERT INTO notes_fts(capture_id,title,body,path) VALUES (?,?,?,?)",
                               (capture_id, note.title, note.markdown, target.relative_to(self.root).as_posix()))
                    db.commit()
                finally:
                    db.close()
            await asyncio.to_thread(index)
        return target.relative_to(self.root).as_posix()

    async def reorganize(self, key: str, *, path: str | None = None,
                         merge_into: str | None = None) -> str:
        if merge_into:
            raise NoteSinkError("markdown merge requires an explicit note body")
        async with self._lock:
            def locate():
                db = sqlite3.connect(self.db_path)
                try:
                    row = db.execute("SELECT path,title FROM notes_fts WHERE capture_id=?", (key,)).fetchone()
                finally:
                    db.close()
                return row
            row = await asyncio.to_thread(locate)
            if not row:
                raise NoteSinkError("note_not_found")
            if not path:
                return row[0]
            indexed = self.root / row[0]
            if indexed.is_symlink():
                raise NoteSinkError("move_note_not_found")
            source = self._safe_relative(row[0])
            destination_dir = self._safe_relative(path)
            if not destination_dir.is_dir():
                raise NoteSinkError("move_destination_not_found")
            destination = destination_dir / source.name
            try:
                await asyncio.to_thread(self._move_file, source, destination, key)
            except FileExistsError:
                raise NoteSinkError("move_destination_conflict") from None
            db = sqlite3.connect(self.db_path)
            try:
                db.execute("UPDATE notes_fts SET path=? WHERE capture_id=?",
                           (destination.relative_to(self.root).as_posix(), key))
                db.commit()
            finally:
                db.close()
            return destination.relative_to(self.root).as_posix()

    @staticmethod
    def _move_file(source, destination, key):
        def belongs_to_capture(path):
            with path.open("rb") as file:
                return (file.readline(8).rstrip() == b"---"
                        and file.readline(256).rstrip() == f"capture_id: {key}".encode())

        if destination.is_symlink():
            raise FileExistsError(destination)
        if source.is_file():
            if not belongs_to_capture(source):
                raise NoteSinkError("move_note_not_found")
            if source == destination:
                return
            # Unlike rename/replace, link cannot overwrite a file created concurrently.
            if not destination.exists() or not destination.samefile(source):
                os.link(source, destination)
            source.unlink()
            return
        if destination.is_file():
            if belongs_to_capture(destination):
                return  # File moved before the index or job update committed.
            raise FileExistsError(destination)
        raise NoteSinkError("move_note_not_found")
