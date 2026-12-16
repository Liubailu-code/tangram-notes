"""Small, safe renderer for structured notes produced by the AI layer."""

from __future__ import annotations

import json
import re
from typing import Any, Iterable

from .models import StructuredNote


MAX_TITLE = 160
MAX_SUMMARY = 600
MAX_TAGS = 12
MAX_RELATED = 2


def capture_title(job) -> str:
    # Only promote an explicit Markdown heading to public note metadata.
    # Ordinary prose, URLs and transcriptions stay in the note body.
    heading = re.match(r"^#{1,6}[ \t]+([^\r\n]+)", job.get("original_text", ""))
    if heading:
        text = re.sub(r"[^\w .\-，。！？、（）·]+", " ", heading[1]).strip(" .-")
        if text:
            return text[:80].rstrip()
    return f"Capture {job['created_at']:%Y-%m-%d %H%M%S} {str(job['id'])[:6]}"


def _clean_text(value: Any, limit: int) -> str:
    return re.sub(r"[\x00\r\n]+", " ", str(value or "")).strip()[:limit]


def _clean_path(value: Any) -> str:
    path = str(value or "Inbox").replace("\\", "/").strip(" /")
    parts = [re.sub(r"[^\w .-]+", "", part).strip() for part in path.split("/")]
    parts = [part for part in parts if part and part not in {".", ".."}]
    return "/".join(parts[:8]) or "Inbox"


def _clean_tags(values: Any) -> tuple[str, ...]:
    if isinstance(values, str):
        values = re.split(r"[,，#\s]+", values)
    if not isinstance(values, Iterable):
        return ()
    result = []
    for value in values:
        tag = re.sub(r"[^\w/-]+", "", str(value or "")).strip("/")
        if tag and tag not in result:
            result.append(tag)
    return tuple(result[:MAX_TAGS])


def parse_structured(raw: Any) -> StructuredNote | None:
    """Validate a model response without allowing arbitrary filesystem paths."""
    if isinstance(raw, str):
        text = raw.strip()
        if text.startswith("```"):
            text = re.sub(r"^```(?:json)?\s*|\s*```$", "", text, flags=re.I | re.S).strip()
        try:
            raw = json.loads(text)
        except (TypeError, ValueError, json.JSONDecodeError):
            return None
    if not isinstance(raw, dict):
        return None
    markdown = str(raw.get("markdown") or raw.get("body") or "").replace("\x00", "\ufffd").strip()
    title = _clean_text(raw.get("title"), MAX_TITLE)
    if not title or not markdown:
        return None
    return StructuredNote(
        title=title,
        markdown=markdown[:30000],
        path=_clean_path(raw.get("path") or raw.get("category")),
        tags=_clean_tags(raw.get("tags")),
        summary=_clean_text(raw.get("summary") or raw.get("conclusion"), MAX_SUMMARY),
        metadata={"confidence": raw.get("confidence", 0)},
    )


def constrain(note: StructuredNote, paths: Iterable[str], tags: Iterable[str]) -> StructuredNote:
    """Apply the sink's existing taxonomy; unknown paths safely fall back to Inbox."""
    allowed_paths = {_clean_path(path) for path in paths if path}
    allowed_tags = {_clean_tags([tag])[0] for tag in tags if _clean_tags([tag])}
    confidence = note.metadata.get("confidence", 0)
    try:
        confidence = float(confidence)
    except (TypeError, ValueError):
        confidence = 0
    path = note.path if note.path in allowed_paths and confidence >= 0.75 else "Inbox"
    selected_tags = tuple(tag for tag in note.tags if not allowed_tags or tag in allowed_tags)
    return StructuredNote(note.title, note.markdown, path, selected_tags, note.summary,
                          note.related, dict(note.metadata, confidence=confidence))


def render(note: StructuredNote, capture_id: str) -> str:
    title = re.sub(r"[\r\n]+", " ", note.title).strip() or "Untitled"
    tags = ", ".join(note.tags)
    frontmatter = f"---\ncapture_id: {capture_id}\ntitle: {title}\n"
    if note.path:
        frontmatter += f"path: {note.path}\n"
    if tags:
        frontmatter += f"tags: [{tags}]\n"
    frontmatter += "---\n\n"
    body = note.markdown.strip()
    if note.summary:
        body = f"> {note.summary.strip()}\n\n{body}" if body else f"> {note.summary.strip()}"
    if note.related:
        links = [item if item.startswith("[[") or item.startswith("((") else f"[[{item}]]"
                 for item in note.related]
        body += "\n\n" + "\n".join(f"- {item}" for item in links)
    return frontmatter + body + "\n"


async def organize(raw: Any, *, taxonomy, sink=None, query: str = "",
                   capture_id: str = "") -> tuple[StructuredNote, str] | None:
    """Parse and constrain a structured response, then append up to two links."""
    note = parse_structured(raw)
    if note is None:
        return None
    note = constrain(note, taxonomy.paths, taxonomy.tags)
    related = ()
    if sink is not None and query:
        try:
            matches = await sink.search_related(query, MAX_RELATED)
            formatter = getattr(sink, "format_link", None)
            related = tuple(
                formatter(item) if formatter else str(item.get("title") or item.get("link") or "")
                for item in matches if item
            )
        except Exception:
            related = ()
    note = StructuredNote(note.title, note.markdown, note.path, note.tags, note.summary,
                          tuple(item for item in related if item), note.metadata)
    return note, render(note, capture_id)
