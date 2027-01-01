"""Server-owned durable chat turns decoupled from SSE connections.

A mobile PWA (iOS/Android) frequently suspends or drops an open SSE fetch
stream when backgrounded. Running ``run_turn(...)`` inside a decoupled
``asyncio.Task`` owned by ``TurnManager`` ensures that:

1. Disconnecting or suspending the SSE response NEVER cancels generation.
2. Re-posting the same client-generated ``turn_id`` re-attaches to the
   existing running or completed turn instead of starting a duplicate
   generation.
3. ``GET /api/chat/turns/{turn_id}`` lets a reconnecting client inspect turn
   progress, partial text, final ``conversation_id``, or error code.
4. ``POST /api/chat/turns/{turn_id}/cancel`` explicitly cancels a running
   generation when the user taps Stop.
"""

from __future__ import annotations

import asyncio
import logging
import time
from collections.abc import AsyncIterator, Callable
from dataclasses import dataclass, field
from typing import Any, Literal

log = logging.getLogger(__name__)

TurnStatus = Literal["running", "completed", "failed", "cancelled"]

# Retain completed/failed/cancelled turns in memory long enough for a
# backgrounded phone to wake up and reconcile cleanly.
TURN_RETENTION_SECONDS = 900.0
MAX_RETAINED_TURNS_PER_USER = 20


@dataclass
class TurnState:
    """In-memory state and buffered SSE events for one server-owned chat turn."""

    turn_id: str
    user_id: int
    username: str = ""
    conversation_id: int | None = None
    status: TurnStatus = "running"
    events: list[dict[str, Any]] = field(default_factory=list)
    partial_text: str = ""
    error_code: str | None = None
    created_at: float = field(default_factory=time.monotonic)
    finished_at: float | None = None
    task: asyncio.Task[None] | None = None
    _loop: asyncio.AbstractEventLoop | None = None
    _condition: asyncio.Condition | None = None

    def condition(self) -> asyncio.Condition:
        if self._condition is None:
            self._condition = asyncio.Condition()
        return self._condition

    def snapshot(self) -> dict[str, Any]:
        return {
            "turn_id": self.turn_id,
            "status": self.status,
            "conversation_id": self.conversation_id,
            "partial_text": self.partial_text,
            "error_code": self.error_code,
            "events_count": len(self.events),
        }


class TurnManager:
    """Registry of active and recently finished server-owned chat turns."""

    def __init__(self, *, retention_seconds: float = TURN_RETENTION_SECONDS) -> None:
        self._turns: dict[str, TurnState] = {}
        self._retention_seconds = retention_seconds

    def _prune(self) -> None:
        now = time.monotonic()
        expired = [
            tid
            for tid, state in list(self._turns.items())
            if (state._loop is not None and state._loop.is_closed())
            or (
                state.status != "running"
                and state.finished_at is not None
                and now - state.finished_at > self._retention_seconds
            )
        ]
        for tid in expired:
            self._turns.pop(tid, None)

    def _enforce_user_cap(self, user_id: int) -> None:
        finished = sorted(
            (
                state
                for state in list(self._turns.values())
                if state.user_id == user_id and state.status != "running"
            ),
            key=lambda s: s.finished_at or s.created_at,
        )
        while len(finished) > MAX_RETAINED_TURNS_PER_USER:
            oldest = finished.pop(0)
            self._turns.pop(oldest.turn_id, None)

    def get_any(self, turn_id: str) -> TurnState | None:
        """Look up a turn regardless of owner (caller must enforce user_id)."""
        self._prune()
        return self._turns.get(turn_id)

    def get(self, turn_id: str, user_id: int) -> TurnState | None:
        """Look up a turn scoped to ``user_id``."""
        state = self.get_any(turn_id)
        if state is None or state.user_id != user_id:
            return None
        return state

    async def aget(self, turn_id: str, user_id: int) -> TurnState | None:
        """Async event-loop lookup for a turn scoped to ``user_id``."""
        return self.get(turn_id, user_id)

    def start_or_attach(
        self,
        *,
        turn_id: str,
        user_id: int,
        username: str,
        conversation_id: int | None,
        runner: Callable[[], AsyncIterator[dict[str, Any]]],
        unreachable_errors: tuple[type[BaseException], ...] = (),
    ) -> tuple[TurnState, bool]:
        """Start a decoupled turn task for ``turn_id`` or attach to an existing one.

        Returns ``(state, started_new)``. Raises ``PermissionError`` if
        ``turn_id`` already belongs to a different user.
        """
        self._prune()
        existing = self._turns.get(turn_id)
        if existing is not None:
            if existing.user_id != user_id:
                raise PermissionError("Turn belongs to another user")
            return existing, False

        loop = asyncio.get_running_loop()
        state = TurnState(
            turn_id=turn_id,
            user_id=user_id,
            username=username,
            conversation_id=conversation_id,
            _loop=loop,
            _condition=asyncio.Condition(),
        )
        self._turns[turn_id] = state
        state.task = asyncio.create_task(
            self._drive(state, runner, unreachable_errors),
            name=f"chat-turn-{turn_id[:12]}",
        )
        return state, True

    async def _append_event(self, state: TurnState, event: dict[str, Any]) -> None:
        state.events.append(event)
        ev_type = event.get("type")
        if ev_type == "text" and isinstance(event.get("text"), str):
            state.partial_text += event["text"]
        elif ev_type == "done":
            if event.get("conversation_id") is not None:
                state.conversation_id = event["conversation_id"]
            state.status = "completed"
        elif ev_type == "error":
            if isinstance(event.get("code"), str):
                state.error_code = event["code"]
            state.status = "failed"

        cond = state.condition()
        async with cond:
            cond.notify_all()

    async def _drive(
        self,
        state: TurnState,
        runner: Callable[[], AsyncIterator[dict[str, Any]]],
        unreachable_errors: tuple[type[BaseException], ...],
    ) -> None:
        turn_iter = runner().__aiter__()
        try:
            async for event in turn_iter:
                await self._append_event(state, event)
        except asyncio.CancelledError:
            state.status = "cancelled"
            raise
        except unreachable_errors:
            log.warning(
                "Chat turn unreachable for %s (turn_id=%s)",
                state.username,
                state.turn_id,
                exc_info=True,
            )
            await self._append_event(
                state, {"type": "error", "code": "assistant_unreachable"}
            )
        except Exception:  # never break the stream contract
            log.exception(
                "Chat turn failed for %s (turn_id=%s)",
                state.username,
                state.turn_id,
            )
            await self._append_event(
                state, {"type": "error", "code": "assistant_error"}
            )
        finally:
            aclose = getattr(turn_iter, "aclose", None)
            if callable(aclose):
                try:
                    await aclose()
                except Exception:
                    pass
            if state.status == "running":
                state.status = "completed"
            state.finished_at = time.monotonic()
            self._enforce_user_cap(state.user_id)
            cond = state.condition()
            async with cond:
                cond.notify_all()

    async def subscribe(
        self,
        state: TurnState,
        *,
        from_index: int = 0,
        keepalive_seconds: float = 12.0,
    ) -> AsyncIterator[dict[str, Any] | None]:
        """Yield buffered and live events for ``state`` (``None`` signals a keepalive ping).

        Cancelling this iterator only detaches the SSE consumer; the underlying
        turn task continues running to completion.
        """
        cursor = max(0, from_index)
        cond = state.condition()
        while True:
            while cursor < len(state.events):
                event = state.events[cursor]
                cursor += 1
                yield event

            if state.status != "running":
                return

            async with cond:
                if cursor < len(state.events) or state.status != "running":
                    continue
                try:
                    await asyncio.wait_for(cond.wait(), timeout=keepalive_seconds)
                except TimeoutError:
                    if cursor >= len(state.events) and state.status == "running":
                        yield None

    async def cancel(self, turn_id: str, user_id: int) -> TurnState | None:
        """Cancel a running turn owned by ``user_id`` and return its updated state."""
        state = self.get(turn_id, user_id)
        if state is None:
            return None
        if state.status == "running" and state.task is not None and not state.task.done():
            state.task.cancel()
            try:
                await asyncio.wait_for(asyncio.shield(state.task), timeout=2.0)
            except (asyncio.CancelledError, TimeoutError, Exception):
                pass
            if state.status == "running":
                state.status = "cancelled"
                state.finished_at = time.monotonic()
                cond = state.condition()
                async with cond:
                    cond.notify_all()
        return state

    def reset(self) -> None:
        """Clear all tracked turns (for test isolation)."""
        for state in list(self._turns.values()):
            if state.task is not None and not state.task.done():
                state.task.cancel()
        self._turns.clear()


turn_manager = TurnManager()
