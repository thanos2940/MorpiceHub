"""Shared tiny async coroutine helpers used with asyncio.gather fallbacks."""

from __future__ import annotations

from typing import Any


async def empty_list() -> list[Any]:
    return []


async def empty_dict() -> dict[str, Any]:
    return {}
