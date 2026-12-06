"""Bounded web clipping with a private-address egress guard."""

from __future__ import annotations

import ipaddress
import socket
from urllib.parse import urlsplit

import httpx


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
        return response.text[:200_000]
    finally:
        if owned:
            await client.aclose()
