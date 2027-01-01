"""Tests for durable server-owned chat turns (agent/turns.py + routers/chat.py)."""

from __future__ import annotations

import asyncio
import inspect
import json

import pytest

from app.agent.turns import TurnManager, turn_manager
from app.routers import chat as chat_router


def _parse_sse(body: str) -> list[dict]:
    events = []
    for line in body.splitlines():
        if line.startswith("data: "):
            events.append(json.loads(line[6:]))
    return events


@pytest.mark.asyncio
async def test_turn_manager_decouples_generation_from_sse_disconnect():
    """Cancelling an SSE subscriber mid-stream leaves the server-owned turn running to completion."""
    mgr = TurnManager()
    allow_finish = asyncio.Event()
    started = asyncio.Event()

    async def slow_runner():
        started.set()
        yield {"type": "text", "text": "Hello "}
        await allow_finish.wait()
        yield {"type": "text", "text": "world!"}
        yield {"type": "done", "conversation_id": 42}

    state, created = mgr.start_or_attach(
        turn_id="turn-disconnect-1",
        user_id=7,
        username="nikos",
        conversation_id=None,
        runner=slow_runner,
    )
    assert created is True

    # Simulate an SSE client reading the first chunk and then disconnecting (cancelling).
    received_before_drop: list[dict] = []

    async def _consumer():
        async for ev in mgr.subscribe(state, keepalive_seconds=5.0):
            if ev is not None:
                received_before_drop.append(ev)
                if len(received_before_drop) == 1:
                    break

    await _consumer()
    assert received_before_drop == [{"type": "text", "text": "Hello "}]
    assert state.status == "running"

    # Let the server-owned turn finish after the client disconnected.
    allow_finish.set()
    assert state.task is not None
    await asyncio.wait_for(state.task, timeout=2.0)

    assert state.status == "completed"
    assert state.conversation_id == 42
    assert state.partial_text == "Hello world!"

    # A late subscriber (or re-attach) receives the full buffered event sequence.
    replayed = [ev async for ev in mgr.subscribe(state, keepalive_seconds=5.0) if ev is not None]
    assert replayed == [
        {"type": "text", "text": "Hello "},
        {"type": "text", "text": "world!"},
        {"type": "done", "conversation_id": 42},
    ]


@pytest.mark.asyncio
async def test_turn_manager_cancel_stops_running_task():
    """Explicit cancel terminates the server-owned turn and marks status cancelled."""
    mgr = TurnManager()
    started = asyncio.Event()
    never = asyncio.Event()

    async def stuck_runner():
        started.set()
        yield {"type": "text", "text": "Working..."}
        await never.wait()
        yield {"type": "done", "conversation_id": 1}

    state, _ = mgr.start_or_attach(
        turn_id="turn-cancel-1",
        user_id=9,
        username="maria",
        conversation_id=None,
        runner=stuck_runner,
    )
    await asyncio.wait_for(started.wait(), timeout=2.0)
    assert mgr.get("turn-cancel-1", user_id=999) is None  # wrong user cannot see it
    assert await mgr.cancel("turn-cancel-1", user_id=999) is None

    cancelled = await mgr.cancel("turn-cancel-1", user_id=9)
    assert cancelled is not None
    assert cancelled.status == "cancelled"
    assert cancelled.task is not None and cancelled.task.done()


def test_chat_stream_turn_id_deduplicates_and_status_endpoint_scopes_to_owner(
    as_viewer, owner, client, monkeypatch
):
    """Re-posting the same turn_id replays without starting a second generation; GET /turns/{id} is user-scoped."""
    from app.security import COOKIE_NAME, issue_session

    turn_manager.reset()
    call_count = 0

    async def fake_run_turn(ctx, conv, message, **_kwargs):
        nonlocal call_count
        call_count += 1
        yield {"type": "text", "text": f"Reply #{call_count}: {message}"}
        yield {"type": "done", "conversation_id": 101}

    monkeypatch.setattr(chat_router, "run_turn", fake_run_turn)

    tid = "client-turn-abc123"
    r1 = as_viewer.post("/api/chat/stream", json={"message": "Hello", "turn_id": tid})
    assert r1.status_code == 200
    assert r1.headers.get("X-Chat-Turn-Id") == tid
    events1 = _parse_sse(r1.text)
    assert events1 == [
        {"type": "text", "text": "Reply #1: Hello"},
        {"type": "done", "conversation_id": 101},
    ]

    # Re-posting the same turn_id attaches to the finished turn instead of re-running.
    r2 = as_viewer.post("/api/chat/stream", json={"message": "Hello", "turn_id": tid})
    assert r2.status_code == 200
    assert _parse_sse(r2.text) == events1
    assert call_count == 1

    # GET /api/chat/turns/{turn_id} returns completed snapshot for the owner.
    status_resp = as_viewer.get(f"/api/chat/turns/{tid}")
    assert status_resp.status_code == 200
    assert status_resp.json() == {
        "turn_id": tid,
        "status": "completed",
        "conversation_id": 101,
        "partial_text": "Reply #1: Hello",
        "error_code": None,
        "events_count": 2,
    }

    # Unknown turn_id returns structured 404.
    r_missing = as_viewer.get("/api/chat/turns/does-not-exist")
    assert r_missing.status_code == 404
    assert r_missing.json()["error_code"] == "turn_not_found"

    # Another user cannot read, re-attach, or cancel viewer's turn.
    client.cookies.set(COOKIE_NAME, issue_session(owner.id))
    assert client.get(f"/api/chat/turns/{tid}").status_code == 404
    assert client.post(f"/api/chat/turns/{tid}/cancel").status_code == 404
    assert (
        client.post("/api/chat/stream", json={"message": "hijack", "turn_id": tid}).status_code
        == 404
    )
    turn_manager.reset()


def test_chat_stream_backward_compatible_without_turn_id(as_viewer, monkeypatch):
    """Omitting turn_id still streams identically and sets X-Chat-Turn-Id."""
    turn_manager.reset()

    async def fake_run_turn(ctx, conv, message, **_kwargs):
        yield {"type": "text", "text": "Backward compatible"}
        yield {"type": "done", "conversation_id": 55}

    monkeypatch.setattr(chat_router, "run_turn", fake_run_turn)

    r = as_viewer.post("/api/chat/stream", json={"message": "Hi"})
    assert r.status_code == 200
    generated_tid = r.headers.get("X-Chat-Turn-Id")
    assert generated_tid
    assert _parse_sse(r.text) == [
        {"type": "text", "text": "Backward compatible"},
        {"type": "done", "conversation_id": 55},
    ]

    status_resp = as_viewer.get(f"/api/chat/turns/{generated_tid}")
    assert status_resp.status_code == 200
    assert status_resp.json()["status"] == "completed"
    turn_manager.reset()


@pytest.mark.asyncio
async def test_get_and_cancel_chat_turn_routes_run_on_event_loop():
    """Turn status and cancel routes must be async so TurnManager is only mutated on the event loop."""
    assert inspect.iscoroutinefunction(chat_router.get_chat_turn)
    assert inspect.iscoroutinefunction(chat_router.cancel_chat_turn)

    mgr = TurnManager(retention_seconds=-1.0)

    async def quick_runner():
        yield {"type": "text", "text": "ok"}
        yield {"type": "done", "conversation_id": 7}

    state, created = mgr.start_or_attach(
        turn_id="turn-async-get-1",
        user_id=12,
        username="nikos",
        conversation_id=None,
        runner=quick_runner,
    )
    assert created is True
    assert await mgr.aget("turn-async-get-1", user_id=12) is state
    assert await mgr.aget("turn-async-get-1", user_id=999) is None

    assert state.task is not None
    await asyncio.wait_for(state.task, timeout=2.0)
    # Retention is 0.0s, so a subsequent lookup prunes the finished turn cleanly.
    assert await mgr.aget("turn-async-get-1", user_id=12) is None
