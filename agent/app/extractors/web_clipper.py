"""Bounded web clipping with a private-address egress guard."""

from __future__ import annotations

import ipaddress
import socket
import re
from html.parser import HTMLParser
from urllib.parse import urlsplit

import httpx


class _ReadableText(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.parts: list[str] = []
        self.title: list[str] = []
        self._skip = 0
        self._in_title = False

    def handle_starttag(self, tag, attrs):
        if tag.lower() in {"script", "style", "noscript", "svg", "template"}:
            self._skip += 1
        elif tag.lower() == "title" and not self._skip:
            self._in_title = True

    def handle_endtag(self, tag):
        if tag.lower() in {"script", "style", "noscript", "svg", "template"} and self._skip:
            self._skip -= 1
        elif tag.lower() == "title":
            self._in_title = False

    def handle_data(self, data):
        if self._skip:
            return
        clean = re.sub(r"\s+", " ", data).strip()
        if not clean:
            return
        if self._in_title:
            self.title.append(clean)
        else:
            self.parts.append(clean)


def _public(host: str) -> bool:
    try:
        addresses = {ipaddress.ip_address(info[4][0]) for info in socket.getaddrinfo(host, None)}
        return bool(addresses) and all(
            not (address.is_private or address.is_loopback or address.is_link_local
                 or address.is_reserved or address.is_multicast or address.is_unspecified)
            for address in addresses
        )
    except (OSError, ValueError):
        return False


async def clip(url: str, *, client: httpx.AsyncClient | None = None) -> str:
    parts = urlsplit(url)
    if parts.scheme != "https" or not parts.hostname or parts.username or parts.password or not _public(parts.hostname):
        raise ValueError("unsafe or unsupported URL")
    owned = client is None
    client = client or httpx.AsyncClient(timeout=15, follow_redirects=False, trust_env=False)
    try:
        response = await client.get(url)
        response.raise_for_status()
        parser = _ReadableText()
        parser.feed(response.text)
        title = " ".join(parser.title).strip()
        body = "\n\n".join(parser.parts)
        return (f"# {title}\n\n" if title else "") + body[:200_000]
    finally:
        if owned:
            await client.aclose()
