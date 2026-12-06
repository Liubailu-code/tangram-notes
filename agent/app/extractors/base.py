from __future__ import annotations

from typing import Protocol


class Extractor(Protocol):
    async def extract(self, value): ...
