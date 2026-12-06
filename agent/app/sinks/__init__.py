"""Pluggable note destinations."""

from .base import Note, NoteSink, NoteSinkError, Taxonomy
from .markdown_vault import MarkdownVaultSink

__all__ = ["JoplinSink", "MarkdownVaultSink", "MemosSink", "Note", "NoteSink", "NoteSinkError",
           "SiYuanSink", "SiyuanSink", "Taxonomy"]


def __getattr__(name):
    if name in {"JoplinSink", "MemosSink"}:
        if name == "JoplinSink":
            from .joplin import JoplinSink
            return JoplinSink
        from .memos import MemosSink
        return MemosSink
    if name in {"SiYuanSink", "SiyuanSink"}:
        from .siyuan import SiYuanSink, SiyuanSink
        return SiYuanSink if name == "SiYuanSink" else SiyuanSink
    raise AttributeError(name)
