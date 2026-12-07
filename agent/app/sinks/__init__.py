"""Pluggable note destinations."""

from .base import Note, NoteSink, NoteSinkError, Taxonomy
from .markdown_vault import MarkdownVaultSink
from .factory import PipelineSink, create_sink

__all__ = ["JoplinSink", "MarkdownVaultSink", "MemosSink", "Note", "NoteSink", "NoteSinkError",
           "SiYuanSink", "SiyuanSink", "Taxonomy", "PipelineSink", "create_sink"]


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
