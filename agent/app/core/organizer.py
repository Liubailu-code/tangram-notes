"""Small, safe renderer for structured notes produced by the AI layer."""

from __future__ import annotations

import re

from .models import StructuredNote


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
        body += "\n\n" + "\n".join(f"- [[{item}]]" for item in note.related)
    return frontmatter + body + "\n"
