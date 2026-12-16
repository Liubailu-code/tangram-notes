"""Obsidian/Logseq-compatible local Markdown sink with an FTS5 index."""

from __future__ import annotations

import asyncio
import errno
import json
import os
import re
import sqlite3
from contextlib import closing
from pathlib import Path
from typing import Mapping, Sequence
from uuid import uuid4

from .base import Note, NoteSinkError, Taxonomy


_SAFE_NAME = re.compile(r"[^\w .-]+", re.UNICODE)
_SCREENSHOT = re.compile(r"^!\[截图\]\((?:\.\./)*assets/(capture-[0-9a-f]{64}\.jpg)\)(\r?\n)?$")
_FENCE = re.compile(r"^ {0,3}(`{3,}|~{3,})(.*)")
_NO_HARD_LINKS = {errno.ENOTSUP, errno.EPERM, errno.ENOSYS, errno.EXDEV}


def _relative_images(markdown: str, assets: Path, folder: Path) -> str:
    """Rebase only generated image lines, preserving quoted original material."""
    if "assets/capture-" not in markdown:
        return markdown
    # Always route via the vault root, even when the note is moved into
    # assets/ itself, so another move can still recognize these links.
    relative = (Path(os.path.relpath(assets.parent, folder)) / assets.name).as_posix()
    lines = markdown.splitlines(keepends=True)
    fence = ""
    for index, line in enumerate(lines):
        if marker := _FENCE.match(line):
            if not fence:
                fence = marker[1]
            elif marker[1].startswith(fence) and not marker[2].strip():
                fence = ""
        elif not fence and (match := _SCREENSHOT.fullmatch(line)):
            lines[index] = f"![截图]({relative}/{match[1]}){match[2] or ''}"
    return "".join(lines)


def _publish(target: Path, data: bytes) -> None:
    """Publish a complete file without replacing another writer's destination."""
    temporary = target.with_name(f".{uuid4().hex}.tmp")
    try:
        temporary.write_bytes(data)
        try:
            os.link(temporary, target)
        except OSError as error:
            if error.errno not in _NO_HARD_LINKS:
                raise
            # Removable and network filesystems may not support hard links.
            output = target.open("xb")
            try:
                with output:
                    output.write(data)
            except OSError:
                target.unlink(missing_ok=True)
                raise
    finally:
        temporary.unlink(missing_ok=True)


def _belongs_to_capture(path: Path, key: str) -> bool:
    if path.is_symlink() or not path.is_file():
        return False
    with path.open("rb") as file:
        return (file.readline(8).rstrip() == b"---"
                and file.readline(256).rstrip() == f"capture_id: {key}".encode())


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
        # Filesystems often limit each name to 255 bytes, not characters.
        stem = clean[:120].encode("utf-8")[:230].decode("utf-8", errors="ignore")
        return f"{stem}-{capture_id[:12].replace(':', '-')}.md"

    async def health_check(self):
        async with self._lock:
            try:
                await asyncio.to_thread(self.root.mkdir, parents=True, exist_ok=True)
                writable = self.root.is_dir() and bool(self.root.stat().st_mode & 0o200)
            except OSError as error:
                raise NoteSinkError("vault_unavailable") from error
        return {"ok": writable, "type": "markdown_vault", "path": str(self.root)}

    async def list_taxonomy(self) -> Taxonomy:
        return await asyncio.to_thread(self._scan_taxonomy)

    def _scan_taxonomy(self) -> Taxonomy:
        paths: set[str] = set()
        tags: set[str] = set()
        for file in self.root.rglob("*.md"):
            if ".note-agent" in file.parts or file.is_symlink() or not file.is_file():
                continue
            paths.add(file.parent.relative_to(self.root).as_posix() or "Inbox")
            try:
                text = file.read_text(encoding="utf-8", errors="replace")
            except OSError:
                continue
            tags.update(re.findall(r"(?<!\w)#([\w/-]+)", text))
            if text.startswith("---\n"):
                header = text[4:].partition("\n---\n")[0]
                # Both old unquoted and current quoted inline tag arrays.
                if match := re.search(r"^tags: \[([^\n\]]*)\]$", header, re.MULTILINE):
                    tags.update(re.findall(r"[\w/-]+", match[1]))
        return Taxonomy(tuple(sorted(paths)), tuple(sorted(tags)))

    async def upload_asset(self, data: bytes, name: str) -> str:
        safe_name = Path(name).name
        if not safe_name or safe_name in {".", ".."}:
            raise NoteSinkError("invalid asset name")
        target = self.assets / safe_name
        await asyncio.to_thread(self._save_asset, target, data)
        return target.relative_to(self.root).as_posix()

    @staticmethod
    def _save_asset(target: Path, data: bytes):
        if not target.exists():
            try:
                _publish(target, data)
                return
            except FileExistsError:
                pass
        if (target.is_symlink() or not target.is_file() or target.stat().st_size != len(data)
                or target.read_bytes() != data):
            raise NoteSinkError("markdown_asset_conflict")

    async def search_related(self, query: str, k: int = 3) -> Sequence[dict[str, str]]:
        # The organizer supplies prose, often including URLs and punctuation,
        # rather than a hand-written FTS5 expression.
        terms = list(dict.fromkeys(re.findall(r"\w+", query)))[:16]
        if not terms or k <= 0:
            return []
        expression = " OR ".join(f'"{term}"' for term in terms)
        async with self._lock:
            def search():
                with closing(sqlite3.connect(self.db_path)) as db:
                    rows = db.execute(
                        "SELECT capture_id,title,path FROM notes_fts WHERE notes_fts MATCH ? ORDER BY rank LIMIT ?",
                        (expression, k),
                    ).fetchall()
                return [{"id": key, "title": title, "link": link} for key, title, link in rows
                        if _belongs_to_capture(self.root / link, key)]
            try:
                return await asyncio.to_thread(search)
            except sqlite3.OperationalError:
                return []

    async def find_capture(self, capture_id: str) -> str | None:
        async with self._lock:
            def find():
                with closing(sqlite3.connect(self.db_path)) as db:
                    return self._existing(db, capture_id)
            return await asyncio.to_thread(find)

    def _existing(self, db: sqlite3.Connection, capture_id: str) -> str | None:
        row = db.execute("SELECT path FROM notes_fts WHERE capture_id=? LIMIT 1", (capture_id,)).fetchone()
        if not row:
            return None
        target = self.root / row[0]
        if target.is_symlink():
            raise NoteSinkError("markdown_note_conflict")
        target = self._safe_relative(row[0])
        if not target.exists():
            return None
        if not _belongs_to_capture(target, capture_id):
            raise NoteSinkError("markdown_note_conflict")
        return row[0]

    def format_link(self, item: Mapping[str, str] | str) -> str:
        title = item.get("title", "") if isinstance(item, Mapping) else str(item)
        title = re.sub(r"[\r\n\[\]|]+", " ", title).strip() or "Untitled"
        if isinstance(item, Mapping) and item.get("link"):
            return f"[[{Path(item['link']).stem}|{title}]]"
        return f"[[{title}]]"

    async def upsert_note(self, note: Note, key: str | None = None) -> str:
        capture_id = key or note.capture_id
        if not re.fullmatch(r"[A-Za-z0-9._:-]{1,128}", capture_id):
            raise NoteSinkError("invalid capture id")
        async with self._lock:
            return await asyncio.to_thread(self._save_note, note, capture_id)

    def _save_note(self, note: Note, capture_id: str) -> str:
        path = self._safe_relative(note.path)
        path.mkdir(parents=True, exist_ok=True)
        target = path / self._filename(note.title, capture_id)
        safe_title = re.sub(r"[\r\n]+", " ", note.title).strip() or "Untitled"
        if (not re.fullmatch(r"[^\W\d][\w .-]*", safe_title)
                or safe_title.casefold() in {"true", "false", "yes", "no", "on", "off", "null"}):
            safe_title = json.dumps(safe_title, ensure_ascii=False)
        safe_tags = [re.sub(r"[^\w/-]+", "", tag).strip("/") for tag in note.tags]
        tags = [tag for tag in safe_tags if tag]
        frontmatter = "---\n" f"capture_id: {capture_id}\n" f"title: {safe_title}\n"
        if tags:
            frontmatter += f"tags: {json.dumps(tags, ensure_ascii=False)}\n"
        frontmatter += "---\n\n"
        markdown = _relative_images(note.markdown, self.assets, path)
        body = frontmatter + markdown.rstrip() + "\n"
        relative = target.relative_to(self.root).as_posix()
        with closing(sqlite3.connect(self.db_path)) as db, db:
            db.execute("BEGIN IMMEDIATE")
            if previous := self._existing(db, capture_id):
                return previous
            try:
                _publish(target, body.encode("utf-8"))
            except FileExistsError:
                # A previous attempt may have created the file but missed the
                # index commit. Preserve the user's edits when repairing it.
                if not _belongs_to_capture(target, capture_id):
                    raise NoteSinkError("markdown_note_conflict") from None
                markdown = target.read_text(encoding="utf-8")
            db.execute("DELETE FROM notes_fts WHERE capture_id=?", (capture_id,))
            db.execute("INSERT INTO notes_fts(capture_id,title,body,path) VALUES (?,?,?,?)",
                       (capture_id, note.title, markdown, relative))
        return relative

    async def reorganize(self, key: str, *, path: str | None = None,
                         merge_into: str | None = None) -> str:
        if merge_into:
            raise NoteSinkError("markdown merge requires an explicit note body")
        async with self._lock:
            try:
                return await asyncio.to_thread(self._move_note, key, path)
            except FileExistsError:
                raise NoteSinkError("move_destination_conflict") from None
            except sqlite3.Error:
                raise NoteSinkError("move_unavailable", retry=True) from None

    def _move_note(self, key: str, path: str | None) -> str:
        with closing(sqlite3.connect(self.db_path)) as db, db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("SELECT path FROM notes_fts WHERE capture_id=?", (key,)).fetchone()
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
            self._move_file(source, destination, key)
            relative = destination.relative_to(self.root).as_posix()
            db.execute("UPDATE notes_fts SET path=? WHERE capture_id=?", (relative, key))
            return relative

    def _move_file(self, source, destination, key):
        if destination.is_symlink():
            raise FileExistsError(destination)
        if source.is_file():
            if not _belongs_to_capture(source, key):
                raise NoteSinkError("move_note_not_found")
            if source.parent.samefile(destination.parent):
                return
            original = source.read_bytes()
            text = original.decode("utf-8", errors="surrogateescape")
            updated = _relative_images(text, self.assets, destination.parent).encode("utf-8", errors="surrogateescape")
            copy_file = updated != original
            if not copy_file and not destination.exists():
                try:
                    os.link(source, destination)
                except OSError as error:
                    if error.errno not in _NO_HARD_LINKS:
                        raise
                    copy_file = True
            if copy_file or not destination.samefile(source):
                try:
                    _publish(destination, updated)
                except FileExistsError:
                    # Recover a move interrupted between publish and unlink.
                    if not _belongs_to_capture(destination, key) or destination.read_bytes() != updated:
                        raise
                if source.read_bytes() != original:
                    raise FileExistsError(destination)
            source.unlink()
            return
        if destination.is_file():
            if _belongs_to_capture(destination, key):
                return  # File moved before the index or job update committed.
            raise FileExistsError(destination)
        raise NoteSinkError("move_note_not_found")
