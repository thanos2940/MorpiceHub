"""Regression tests for short-lived SQLite session scoping and WAL concurrency."""

from __future__ import annotations

import ast
import asyncio
import inspect
import json
import textwrap
import threading
import time
from contextlib import contextmanager
from datetime import timedelta
from pathlib import Path

import httpx
import pytest
from fastapi.dependencies.utils import get_dependant
from sqlalchemy import event
from sqlalchemy.engine import Engine
from sqlmodel import Session, SQLModel, col, create_engine, select

from app import push as push_module
from app import subtitles as subtitles_module
from app.agent import loop as loop_module
from app.agent.gemini import Event, FunctionCall, InteractionResult, gemini
from app.agent.handlers import ToolContext, execute_request_subtitles
from app.agent.loop import run_turn
from app.auth.deps import get_current_user, get_optional_user, require_admin
from app.config import settings
from app.db import engine as app_engine, get_session, open_session
from app.integrations.discord import discord
from app.integrations.omnisub import omnisub
from app.integrations.plex import plex
from app.integrations.pulsarr import ensure_pulsarr_user_id, pulsarr
from app.integrations.tautulli import tautulli
from app.main import app
from app.routers import admin as admin_router
from app.models import (
    Conversation,
    Escalation,
    Message,
    MessageRole,
    PushSubscription,
    RateLimitEvent,
    Role,
    SubtitleRequest,
    User,
    utcnow,
)
from app.routers import chat as chat_router
from app.security import COOKIE_NAME, issue_session


def _make_wal_file_engine(db_path: Path, busy_timeout_ms: int = 2000) -> Engine:
    eng = create_engine(
        f"sqlite:///{db_path}",
        echo=False,
        connect_args={
            "check_same_thread": False,
            "timeout": busy_timeout_ms / 1000.0,
        },
    )

    @event.listens_for(eng, "connect")
    def _set_wal_pragmas(dbapi_connection, _connection_record) -> None:
        cursor = dbapi_connection.cursor()
        cursor.execute("PRAGMA journal_mode=WAL")
        cursor.execute("PRAGMA synchronous=NORMAL")
        cursor.execute(f"PRAGMA busy_timeout={busy_timeout_ms}")
        cursor.execute("PRAGMA foreign_keys=ON")
        cursor.close()

    SQLModel.metadata.create_all(eng)
    return eng


@pytest.mark.asyncio
@pytest.mark.parametrize("use_short_lived_factory", [True, False])
async def test_concurrent_wal_write_during_serial_tool_await_does_not_lock_or_stall(
    tmp_path: Path, monkeypatch, use_short_lived_factory: bool
):
    """A concurrent SQLite writer must not block or fail while run_turn awaits a serial tool.

    Fails immediately if `_materialize_turn_state(commit=False)` is reintroduced
    before `serial_indices` (which would hold an uncommitted SQLite write lock
    across the tool await and cause a 2000ms stall + OperationalError).
    """
    wal_engine = _make_wal_file_engine(tmp_path / "wal_concurrency.db", busy_timeout_ms=2000)
    try:
        with Session(wal_engine, expire_on_commit=False) as setup_session:
            user = User(
                plex_uuid="wal-test-uuid",
                plex_user_id="9001",
                username="wal_viewer",
                role=Role.USER,
                locale="en",
            )
            setup_session.add(user)
            setup_session.commit()
            setup_session.refresh(user)

        tool_entered = asyncio.Event()
        release_tool = asyncio.Event()

        async def slow_check_media(ctx: ToolContext, title: str):
            tool_entered.set()
            await asyncio.wait_for(release_tool.wait(), timeout=5.0)
            return {"found": True, "title": title}

        monkeypatch.setitem(loop_module.READ_HANDLERS, "check_media", slow_check_media)

        round_num = 0

        async def fake_stream(**kwargs):
            nonlocal round_num
            round_num += 1
            if round_num == 1:
                yield Event(
                    kind="complete",
                    result=InteractionResult(
                        interaction_id="int_wal_1",
                        status="requires_action",
                        function_calls=[
                            FunctionCall(
                                id="call_wal_1",
                                name="check_media",
                                arguments={"title": "Dune"},
                            )
                        ],
                    ),
                )
            else:
                yield Event(kind="text", text="Dune is available.")
                yield Event(
                    kind="complete",
                    result=InteractionResult(
                        interaction_id="int_wal_2",
                        status="completed",
                    ),
                )

        monkeypatch.setattr(gemini, "stream", fake_stream)

        def _session_factory() -> Session:
            return Session(wal_engine, expire_on_commit=False)

        pinned_session: Session | None = None
        if use_short_lived_factory:
            ctx = ToolContext(
                user=user,
                session=None,
                session_factory=_session_factory,
            )
        else:
            pinned_session = Session(wal_engine, expire_on_commit=False)
            ctx = ToolContext(user=user, session=pinned_session)

        async def drive_turn() -> list[dict]:
            return [ev async for ev in run_turn(ctx, None, "Is Dune available?")]

        turn_task = asyncio.create_task(drive_turn())
        await asyncio.wait_for(tool_entered.wait(), timeout=3.0)

        # While run_turn is paused inside the serial tool await, a sibling writer
        # must commit immediately without OperationalError or multi-second stall.
        t0 = time.perf_counter()
        with Session(wal_engine, expire_on_commit=False) as sibling_session:
            other_conv = Conversation(user_id=user.id or 0, title="Sibling write")
            sibling_session.add(other_conv)
            sibling_session.commit()
            sibling_session.refresh(other_conv)
            sibling_session.add(
                Message(
                    conversation_id=other_conv.id or 0,
                    role=MessageRole.USER,
                    content="Concurrent API write",
                )
            )
            sibling_session.commit()
        elapsed_ms = (time.perf_counter() - t0) * 1000.0

        assert elapsed_ms < 500.0, f"Concurrent SQLite write stalled for {elapsed_ms:.1f}ms"

        release_tool.set()
        events = await asyncio.wait_for(turn_task, timeout=5.0)
        assert events[-1]["type"] == "done"

        if pinned_session is not None:
            pinned_session.close()

        with Session(wal_engine, expire_on_commit=False) as verify_session:
            convs = verify_session.exec(select(Conversation)).all()
            assert len(convs) == 2
    finally:
        wal_engine.dispose()


@pytest.mark.asyncio
async def test_sse_stream_holds_zero_checkedout_pool_connections_during_waits(
    viewer, db, monkeypatch
):
    """Active SSE stream must hold 0 QueuePool connections during Gemini, tool, and keepalive waits.

    Fails if `stream_chat` pins a synchronous SQLite Session across the SSE loop
    or leaves FastAPI's `Depends(get_session)` connection checked out.
    """
    # Release the test fixture's own DB session so we measure only stream_chat's usage.
    viewer_id = viewer.id
    db.commit()
    db.close()
    assert app_engine.pool.checkedout() == 0

    monkeypatch.setattr(chat_router, "SSE_KEEPALIVE_SECONDS", 0.05)

    checkedout_samples: dict[str, int] = {}

    async def slow_check_media(ctx: ToolContext, title: str):
        await asyncio.sleep(0.02)
        checkedout_samples["during_tool_await"] = app_engine.pool.checkedout()
        return {"found": True, "title": title}

    monkeypatch.setitem(loop_module.READ_HANDLERS, "check_media", slow_check_media)

    round_num = 0

    async def fake_stream(**kwargs):
        nonlocal round_num
        round_num += 1
        if round_num == 1:
            # Wait longer than SSE_KEEPALIVE_SECONDS so at least one `: ping` fires.
            await asyncio.sleep(0.12)
            checkedout_samples["during_gemini_round_1_and_keepalive"] = (
                app_engine.pool.checkedout()
            )
            yield Event(
                kind="complete",
                result=InteractionResult(
                    interaction_id="int_pool_1",
                    status="requires_action",
                    function_calls=[
                        FunctionCall(
                            id="call_pool_1",
                            name="check_media",
                            arguments={"title": "Arrival"},
                        )
                    ],
                ),
            )
        else:
            await asyncio.sleep(0.02)
            checkedout_samples["during_gemini_round_2"] = app_engine.pool.checkedout()
            yield Event(kind="text", text="Arrival is on Plex.")
            yield Event(
                kind="complete",
                result=InteractionResult(
                    interaction_id="int_pool_2",
                    status="completed",
                ),
            )

    monkeypatch.setattr(gemini, "stream", fake_stream)

    cookie = issue_session(viewer_id)
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(
        transport=transport,
        base_url="http://testserver",
        cookies={COOKIE_NAME: cookie},
    ) as client:
        resp = await client.post(
            "/api/chat/stream",
            json={"message": "Is Arrival on Plex?"},
        )

    assert resp.status_code == 200
    assert ": ping\n\n" in resp.text
    assert checkedout_samples == {
        "during_gemini_round_1_and_keepalive": 0,
        "during_tool_await": 0,
        "during_gemini_round_2": 0,
    }
    assert app_engine.pool.checkedout() == 0


@pytest.mark.asyncio
async def test_prepare_contact_owner_includes_pending_user_message_without_uncommitted_rows(
    viewer, db, monkeypatch
):
    """prepare_contact_owner includes pending_user_message in transcript with zero uncommitted DB rows."""
    monkeypatch.setattr(settings, "rate_limit_messages_per_hour", 10)
    monkeypatch.setattr(tautulli, "base_url", "")
    monkeypatch.setattr(tautulli, "api_key", "")

    viewer_id = viewer.id
    db.commit()
    db.close()

    with Session(app_engine, expire_on_commit=False) as s:
        detached_user = s.get(User, viewer_id)
    assert detached_user is not None

    observed_during_prepare: dict[str, int] = {}
    orig_prepare = loop_module.PREPARE_HANDLERS["contact_owner"]

    async def spy_prepare_contact_owner(ctx: ToolContext, summary: str):
        with Session(app_engine, expire_on_commit=False) as check_s:
            observed_during_prepare["conversations"] = len(
                check_s.exec(select(Conversation)).all()
            )
            observed_during_prepare["messages"] = len(
                check_s.exec(select(Message)).all()
            )
        return await orig_prepare(ctx, summary=summary)

    monkeypatch.setitem(
        loop_module.PREPARE_HANDLERS, "contact_owner", spy_prepare_contact_owner
    )

    round_num = 0

    async def fake_stream(**kwargs):
        nonlocal round_num
        round_num += 1
        if round_num == 1:
            yield Event(
                kind="complete",
                result=InteractionResult(
                    interaction_id="int_esc_1",
                    status="requires_action",
                    function_calls=[
                        FunctionCall(
                            id="call_esc_1",
                            name="contact_owner",
                            arguments={"summary": "Apple TV buffering"},
                        )
                    ],
                ),
            )
        else:
            yield Event(kind="text", text="Tap below to notify the owner.")
            yield Event(
                kind="complete",
                result=InteractionResult(
                    interaction_id="int_esc_2",
                    status="completed",
                ),
            )

    monkeypatch.setattr(gemini, "stream", fake_stream)

    # Case 1: Brand-new conversation (zero rows in SQLite during prepare)
    ctx_new = ToolContext(user=detached_user, session=None, conversation_id=None)
    events = [
        ev
        async for ev in run_turn(
            ctx_new,
            None,
            "My Apple TV stream keeps buffering",
            record_rate_limit=True,
        )
    ]
    assert observed_during_prepare == {"conversations": 0, "messages": 0}
    confirm_ev = next(ev for ev in events if ev["type"] == "confirmation")
    entry = loop_module.pending._store[confirm_ev["token"]]
    assert entry["payload"]["transcript"] == "user: My Apple TV stream keeps buffering"

    # After confirmation & turn completion, Conversation, Messages, and RateLimitEvent are persisted.
    with Session(app_engine, expire_on_commit=False) as s:
        convs = s.exec(select(Conversation)).all()
        msgs = s.exec(select(Message).order_by(col(Message.id).asc())).all()
        rl_events = s.exec(select(RateLimitEvent)).all()
        assert len(convs) == 1
        assert len(msgs) == 2
        assert msgs[0].role == MessageRole.USER
        assert msgs[0].content == "My Apple TV stream keeps buffering"
        assert len(rl_events) == 1
        existing_conv = convs[0]

    # Case 2: Existing conversation with 6 prior messages -> keeps last 5 + pending user message = 6
    with Session(app_engine, expire_on_commit=False) as s:
        for i in range(4):
            s.add(
                Message(
                    conversation_id=existing_conv.id or 0,
                    role=MessageRole.USER if i % 2 == 0 else MessageRole.ASSISTANT,
                    content=f"prior message {i}",
                )
            )
        s.commit()
        existing_conv = s.get(Conversation, existing_conv.id)
    assert existing_conv is not None

    round_num = 0
    ctx_existing = ToolContext(
        user=detached_user, session=None, conversation_id=existing_conv.id
    )
    events2 = [
        ev
        async for ev in run_turn(
            ctx_existing,
            existing_conv,
            "Still buffering right now",
            record_rate_limit=True,
        )
    ]
    confirm_ev2 = next(ev for ev in events2 if ev["type"] == "confirmation")
    transcript2 = loop_module.pending._store[confirm_ev2["token"]]["payload"][
        "transcript"
    ]
    lines = transcript2.splitlines()
    assert len(lines) == 6
    assert lines[-1] == "user: Still buffering right now"


@pytest.mark.asyncio
async def test_abort_after_confirmation_clears_interaction_id_in_short_lived_session(
    viewer, db, monkeypatch
):
    """Aborting mid-turn while awaiting function results clears gemini_interaction_id in SQLite."""
    viewer_id = viewer.id
    existing = Conversation(
        user_id=viewer_id,
        title="Prior chat",
        gemini_interaction_id="int_prior_0",
    )
    db.add(existing)
    db.commit()
    conv_id = existing.id
    db.close()

    with Session(app_engine, expire_on_commit=False) as s:
        detached_user = s.get(User, viewer_id)
        detached_conv = s.get(Conversation, conv_id)
    assert detached_user is not None
    assert detached_conv is not None

    async def fake_prepare(ctx: ToolContext, summary: str):
        return {
            "confirmation": {
                "kind": "contact_owner",
                "summary": summary,
                "severity": "ok",
                "diagnostics": {},
                "transcript": None,
            },
            "confirm_button_label": "Send",
        }

    monkeypatch.setitem(loop_module.PREPARE_HANDLERS, "contact_owner", fake_prepare)

    round_num = 0

    async def fake_stream(**kwargs):
        nonlocal round_num
        round_num += 1
        if round_num == 1:
            yield Event(
                kind="complete",
                result=InteractionResult(
                    interaction_id="int_abort_1",
                    status="requires_action",
                    function_calls=[
                        FunctionCall(
                            id="call_abort_1",
                            name="contact_owner",
                            arguments={"summary": "Help"},
                        )
                    ],
                ),
            )
        else:
            # Post-confirmation synthesis round: yield one chunk then wait forever
            yield Event(kind="thinking")
            await asyncio.sleep(60)

    monkeypatch.setattr(gemini, "stream", fake_stream)

    ctx = ToolContext(user=detached_user, session=None, conversation_id=conv_id)
    gen = run_turn(ctx, detached_conv, "Please contact owner")
    seen_types: list[str] = []
    async for ev in gen:
        seen_types.append(ev["type"])
        if ev["type"] == "thinking":
            await gen.aclose()
            break

    assert "confirmation" not in seen_types
    assert app_engine.pool.checkedout() == 0
    with Session(app_engine, expire_on_commit=False) as s:
        conv = s.get(Conversation, conv_id)
        assert conv is not None
        assert conv.gemini_interaction_id is None


@pytest.mark.asyncio
async def test_ensure_pulsarr_user_id_short_lived_session_closes_immediately(
    viewer, db, monkeypatch
):
    """ensure_pulsarr_user_id with session=None persists without pinning a pooled connection."""
    viewer_id = viewer.id
    viewer.pulsarr_user_id = None
    db.add(viewer)
    db.commit()
    db.close()
    assert app_engine.pool.checkedout() == 0

    with Session(app_engine, expire_on_commit=False) as s:
        detached_user = s.get(User, viewer_id)
    assert detached_user is not None
    assert app_engine.pool.checkedout() == 0

    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr.local")
    monkeypatch.setattr(pulsarr, "api_key", "secret")

    checkedout_during_http: int | None = None

    async def fake_find_user(username: str, plex_uuid: str | None = None):
        nonlocal checkedout_during_http
        checkedout_during_http = app_engine.pool.checkedout()
        return {"id": "p-777"}

    monkeypatch.setattr(pulsarr, "find_user", fake_find_user)

    pid = await ensure_pulsarr_user_id(detached_user, None)
    assert pid == "p-777"
    assert checkedout_during_http == 0
    assert app_engine.pool.checkedout() == 0

    with Session(app_engine, expire_on_commit=False) as s:
        refreshed = s.get(User, viewer_id)
        assert refreshed is not None
        assert refreshed.pulsarr_user_id == "p-777"


@pytest.mark.asyncio
async def test_ensure_pulsarr_user_id_uses_session_factory(
    viewer, db, monkeypatch
):
    """ensure_pulsarr_user_id uses session_factory when session is None and closes it."""
    viewer_id = viewer.id
    viewer.pulsarr_user_id = None
    db.add(viewer)
    db.commit()
    db.close()
    assert app_engine.pool.checkedout() == 0

    with Session(app_engine, expire_on_commit=False) as s:
        detached_user = s.get(User, viewer_id)
    assert detached_user is not None
    assert app_engine.pool.checkedout() == 0

    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr.local")
    monkeypatch.setattr(pulsarr, "api_key", "secret")

    async def fake_find_user(username: str, plex_uuid: str | None = None):
        return {"id": "p-factory-1"}

    monkeypatch.setattr(pulsarr, "find_user", fake_find_user)

    events: list[str] = []

    @contextmanager
    def custom_session_factory():
        events.append("enter")
        try:
            with open_session() as s:
                yield s
        finally:
            events.append("exit")

    pid = await ensure_pulsarr_user_id(
        detached_user,
        None,
        session_factory=custom_session_factory,
    )
    assert pid == "p-factory-1"
    assert detached_user.pulsarr_user_id == "p-factory-1"
    assert events == ["enter", "exit"]
    assert app_engine.pool.checkedout() == 0

    with Session(app_engine, expire_on_commit=False) as s:
        refreshed = s.get(User, viewer_id)
        assert refreshed is not None
        assert refreshed.pulsarr_user_id == "p-factory-1"


@pytest.mark.asyncio
async def test_ensure_pulsarr_user_id_prefers_session_over_session_factory(
    viewer, db, monkeypatch
):
    """Caller-owned session takes precedence over session_factory and stays open."""
    viewer_id = viewer.id
    viewer.pulsarr_user_id = None
    db.add(viewer)
    db.commit()
    db.close()
    assert app_engine.pool.checkedout() == 0

    with Session(app_engine, expire_on_commit=False) as s:
        detached_user = s.get(User, viewer_id)
    assert detached_user is not None

    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr.local")
    monkeypatch.setattr(pulsarr, "api_key", "secret")

    async def fake_find_user(username: str, plex_uuid: str | None = None):
        return {"id": "p-caller-1"}

    monkeypatch.setattr(pulsarr, "find_user", fake_find_user)

    factory_called = False

    def unexpected_factory():
        nonlocal factory_called
        factory_called = True
        raise AssertionError("session_factory should not be called when session is provided")

    with open_session() as caller_session:
        closed = False
        orig_close = caller_session.close

        def spy_close():
            nonlocal closed
            closed = True
            return orig_close()

        monkeypatch.setattr(caller_session, "close", spy_close)

        pid = await ensure_pulsarr_user_id(
            detached_user,
            caller_session,
            session_factory=unexpected_factory,
        )
        assert pid == "p-caller-1"
        assert detached_user.pulsarr_user_id == "p-caller-1"
        assert factory_called is False
        assert closed is False
        # Caller-owned session remains usable after ensure_pulsarr_user_id returns
        reloaded = caller_session.get(User, viewer_id)
        assert reloaded is not None
        assert reloaded.pulsarr_user_id == "p-caller-1"

    assert app_engine.pool.checkedout() == 0


@pytest.mark.asyncio
async def test_ensure_pulsarr_user_id_rollback_on_commit_failure(
    viewer, db, monkeypatch, caplog
):
    """Commit failures log a warning, roll back cleanly, and return None without raising."""
    viewer_id = viewer.id
    viewer.pulsarr_user_id = None
    db.add(viewer)
    db.commit()
    db.close()

    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr.local")
    monkeypatch.setattr(pulsarr, "api_key", "secret")

    async def fake_find_user(username: str, plex_uuid: str | None = None):
        return {"id": "p-fail-1"}

    monkeypatch.setattr(pulsarr, "find_user", fake_find_user)

    # 1. Caller-owned session: rollback called, warning logged, returns None, stays open.
    with Session(app_engine, expire_on_commit=False) as s:
        detached_user = s.get(User, viewer_id)
    assert detached_user is not None

    with open_session() as caller_session:
        rollback_calls = 0
        closed = False
        orig_rollback = caller_session.rollback
        orig_close = caller_session.close

        def failing_commit():
            raise RuntimeError("boom commit")

        def spy_rollback():
            nonlocal rollback_calls
            rollback_calls += 1
            return orig_rollback()

        def spy_close():
            nonlocal closed
            closed = True
            return orig_close()

        monkeypatch.setattr(caller_session, "commit", failing_commit)
        monkeypatch.setattr(caller_session, "rollback", spy_rollback)
        monkeypatch.setattr(caller_session, "close", spy_close)

        with caplog.at_level("WARNING", logger="app.integrations.pulsarr"):
            pid = await ensure_pulsarr_user_id(detached_user, caller_session)

        assert pid is None
        assert rollback_calls == 1
        assert closed is False
        assert "Could not persist Pulsarr user id" in caplog.text

    assert app_engine.pool.checkedout() == 0

    # 2. session_factory session where both commit() and rollback() raise:
    # context manager still exits and None is returned without raising.
    with Session(app_engine, expire_on_commit=False) as s:
        detached_user_2 = s.get(User, viewer_id)
    assert detached_user_2 is not None
    assert detached_user_2.pulsarr_user_id is None

    factory_events: list[str] = []

    @contextmanager
    def failing_factory():
        factory_events.append("enter")
        try:
            with open_session() as s:
                def failing_commit():
                    raise RuntimeError("boom factory commit")

                def failing_rollback():
                    factory_events.append("rollback")
                    raise RuntimeError("boom factory rollback")

                monkeypatch.setattr(s, "commit", failing_commit)
                monkeypatch.setattr(s, "rollback", failing_rollback)
                yield s
        finally:
            factory_events.append("exit")

    pid2 = await ensure_pulsarr_user_id(
        detached_user_2,
        None,
        session_factory=failing_factory,
    )
    assert pid2 is None
    assert factory_events == ["enter", "rollback", "exit"]
    assert app_engine.pool.checkedout() == 0

    with Session(app_engine, expire_on_commit=False) as s:
        persisted = s.get(User, viewer_id)
        assert persisted is not None
        assert persisted.pulsarr_user_id is None


@pytest.mark.asyncio
async def test_poll_once_holds_zero_pool_connections_during_omnisub_plex_and_push_awaits(
    viewer, db, monkeypatch
):
    """poll_once must release SQLite sessions before Omnisub, Plex, and Web Push awaits
    and never open nested Session(engine) instances during _notify or _maybe_progress_push."""
    viewer_id = viewer.id
    assert viewer_id is not None

    sub = PushSubscription(
        user_id=viewer_id,
        endpoint="https://fcm.googleapis.com/fcm/send/test-sub-1",
        p256dh="BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM",
        auth="tBHItJI5svbpez7KI4CCXg",
    )
    req_done = SubtitleRequest(
        user_id=viewer_id,
        omnisub_id="od-poll-done",
        media_type="show",
        title="Severance",
        year=2022,
        tvdb_id=371980,
        season=1,
        status="translating",
        plex_rating_key=None,
        episodes_json=json.dumps([
            {"season": 1, "episode": 1, "episode_name": "S01E01", "state": "translating"}
        ]),
    )
    req_quota = SubtitleRequest(
        user_id=viewer_id,
        omnisub_id="od-poll-quota",
        media_type="show",
        title="Dark",
        year=2017,
        tvdb_id=334824,
        season=1,
        status="in_progress",
        plex_rating_key="dark-rk",
        episodes_json=json.dumps([
            {"season": 1, "episode": 1, "episode_name": "S01E01", "state": "completed"},
            {"season": 1, "episode": 2, "episode_name": "S01E02", "state": "queued"},
        ]),
    )
    db.add_all([sub, req_done, req_quota])
    db.commit()
    done_id = req_done.id
    quota_id = req_quota.id
    db.close()
    assert app_engine.pool.checkedout() == 0

    monkeypatch.setattr(omnisub, "base_url", "http://omnisub.local")
    monkeypatch.setattr(plex, "base_url", "http://plex.local:32400")
    monkeypatch.setattr(plex, "token", "plex-token")

    samples: dict[str, list[int]] = {
        "omnisub_get_request": [],
        "plex_search": [],
        "plex_episode_keys": [],
        "plex_refresh_item": [],
        "push_deliver": [],
    }
    delivered_tags: list[str | None] = []
    timestamps_before_deliver: dict[str, bool] = {}

    # Pushes run concurrently and `run_db` gives each its own worker thread, so two
    # short sessions may overlap harmlessly. Count per thread: a nested session, or
    # one the event loop holds across an await, still shows up on its own thread.
    peak_checkedout = 0
    held: dict[int, int] = {}

    def _held_here() -> int:
        return held.get(threading.get_ident(), 0)

    def _on_checkout(_dbapi_conn, conn_record, _conn_proxy) -> None:
        nonlocal peak_checkedout
        owner = threading.get_ident()
        conn_record.info["test_owner"] = owner
        held[owner] = held.get(owner, 0) + 1
        peak_checkedout = max(peak_checkedout, held[owner])

    def _on_checkin(_dbapi_conn, conn_record) -> None:
        owner = conn_record.info.pop("test_owner", None)
        if owner is not None:
            held[owner] -= 1

    event.listen(app_engine.pool, "checkout", _on_checkout)
    event.listen(app_engine.pool, "checkin", _on_checkin)
    try:
        async def fake_get_request(omnisub_id: str) -> dict:
            await asyncio.sleep(0.01)
            samples["omnisub_get_request"].append(_held_here())
            if omnisub_id == "od-poll-done":
                return {
                    "id": omnisub_id,
                    "status": "completed",
                    "episodes": [
                        {"season": 1, "episode": 1, "episode_name": "S01E01", "state": "completed"}
                    ],
                }
            return {
                "id": omnisub_id,
                "status": "in_progress",
                "throughput": {"reason": "quota", "paused_until": None},
                "episodes": [
                    {"season": 1, "episode": 1, "episode_name": "S01E01", "state": "completed"},
                    {"season": 1, "episode": 2, "episode_name": "S01E02", "state": "queued"},
                ],
            }

        async def fake_plex_search(query: str, limit: int = 8) -> list[dict]:
            await asyncio.sleep(0.01)
            samples["plex_search"].append(_held_here())
            return [{"title": "Severance", "year": 2022, "media_type": "show", "rating_key": "sev-rk"}]

        async def fake_episode_keys(show_key: str, season: int, episodes: list[int]) -> list[str]:
            await asyncio.sleep(0.01)
            samples["plex_episode_keys"].append(_held_here())
            return [f"ep-{season}-{e}" for e in episodes]

        async def fake_refresh_item(rating_key: str) -> None:
            await asyncio.sleep(0.01)
            samples["plex_refresh_item"].append(_held_here())

        async def fake_deliver(subscription: PushSubscription, message: dict) -> tuple[int, str]:
            await asyncio.sleep(0.01)
            samples["push_deliver"].append(_held_here())
            delivered_tags.append(message.get("tag"))
            # Verify side-effect ordering: notified_at / last_progress_push_at committed before push delivery.
            with Session(app_engine, expire_on_commit=False) as verify_s:
                if message.get("tag") == f"subs-{done_id}":
                    r = verify_s.get(SubtitleRequest, done_id)
                    timestamps_before_deliver["notified_at"] = r is not None and r.notified_at is not None
                elif message.get("tag") == f"subs-{quota_id}":
                    r = verify_s.get(SubtitleRequest, quota_id)
                    timestamps_before_deliver["last_progress_push_at"] = (
                        r is not None and r.last_progress_push_at is not None
                    )
            return 201, ""

        monkeypatch.setattr(omnisub, "get_request", fake_get_request)
        monkeypatch.setattr(plex, "search", fake_plex_search)
        monkeypatch.setattr(plex, "episode_keys", fake_episode_keys)
        monkeypatch.setattr(plex, "refresh_item", fake_refresh_item)
        monkeypatch.setattr(push_module, "_deliver", fake_deliver)

        checked = await subtitles_module.poll_once()
    finally:
        event.remove(app_engine.pool, "checkout", _on_checkout)
        event.remove(app_engine.pool, "checkin", _on_checkin)

    assert checked == 2
    assert samples["omnisub_get_request"] == [0, 0]
    assert samples["plex_search"] == [0]
    assert samples["plex_episode_keys"] == [0]
    assert samples["plex_refresh_item"] == [0]
    assert samples["push_deliver"] == [0, 0]
    assert set(delivered_tags) == {f"subs-{done_id}", f"subs-{quota_id}"}
    assert timestamps_before_deliver == {"notified_at": True, "last_progress_push_at": True}
    assert peak_checkedout == 1, f"Nested SQLite sessions detected: peak checkedout={peak_checkedout}"
    assert app_engine.pool.checkedout() == 0


@pytest.mark.asyncio
async def test_subtitle_list_and_detail_routes_hold_zero_pool_connections_during_push_awaits(
    viewer, db, monkeypatch
):
    """GET /api/subtitles/me and GET /api/subtitles/{request_id} must hold 0 pooled
    SQLite connections while Web Push HTTP POSTs await and must commit notified_at
    before push delivery begins."""
    viewer_id = viewer.id
    assert viewer_id is not None

    sub = PushSubscription(
        user_id=viewer_id,
        endpoint="https://fcm.googleapis.com/fcm/send/route-push-1",
        p256dh="BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM",
        auth="tBHItJI5svbpez7KI4CCXg",
    )
    stale_time = utcnow() - timedelta(seconds=60)
    req_me = SubtitleRequest(
        user_id=viewer_id,
        omnisub_id="od-route-me-done",
        media_type="movie",
        title="Arrival",
        year=2016,
        tmdb_id=329865,
        status="translating",
        updated_at=stale_time,
        episodes_json=json.dumps([{"episode_name": "Arrival", "state": "translating"}]),
    )
    req_detail = SubtitleRequest(
        user_id=viewer_id,
        omnisub_id="od-route-detail-done",
        media_type="movie",
        title="Dune",
        year=2021,
        tmdb_id=438631,
        status="translating",
        episodes_json=json.dumps([{"episode_name": "Dune", "state": "translating"}]),
    )
    db.add_all([sub, req_me, req_detail])
    db.commit()
    me_id = req_me.id
    detail_id = req_detail.id
    db.close()
    assert app_engine.pool.checkedout() == 0

    monkeypatch.setattr(omnisub, "base_url", "http://omnisub.local")
    monkeypatch.setattr(plex, "base_url", None)

    push_checkedout: list[int] = []
    delivered_tags: list[str | None] = []
    notified_before_deliver: dict[str, bool] = {}

    async def fake_get_request(omnisub_id: str) -> dict:
        return {
            "id": omnisub_id,
            "status": "completed",
            "episodes": [{"episode_name": omnisub_id, "state": "completed"}],
        }

    async def fake_deliver(subscription: PushSubscription, message: dict) -> tuple[int, str]:
        await asyncio.sleep(0.01)
        push_checkedout.append(app_engine.pool.checkedout())
        tag = message.get("tag")
        delivered_tags.append(tag)
        with Session(app_engine, expire_on_commit=False) as verify_s:
            for label, rid in (("me", me_id), ("detail", detail_id)):
                if tag == f"subs-{rid}":
                    r = verify_s.get(SubtitleRequest, rid)
                    notified_before_deliver[label] = r is not None and r.notified_at is not None
        return 201, ""

    monkeypatch.setattr(omnisub, "get_request", fake_get_request)
    monkeypatch.setattr(push_module, "_deliver", fake_deliver)

    cookie = issue_session(viewer_id)
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(
        transport=transport,
        base_url="http://testserver",
        cookies={COOKIE_NAME: cookie},
    ) as client:
        r_me = await client.get("/api/subtitles/me")
        assert r_me.status_code == 200, r_me.text

        r_detail = await client.get(f"/api/subtitles/{detail_id}")
        assert r_detail.status_code == 200, r_detail.text

    assert push_checkedout == [0, 0]
    assert set(delivered_tags) == {f"subs-{me_id}", f"subs-{detail_id}"}
    assert notified_before_deliver == {"me": True, "detail": True}
    assert app_engine.pool.checkedout() == 0


@pytest.mark.asyncio
async def test_subtitle_routes_hold_zero_pool_connections_during_network_awaits(
    viewer, db, monkeypatch
):
    """All five subtitle routes with network awaits must hold 0 pooled SQLite connections
    during Omnisub, Plex, and Discord awaits.

    Fails if `Depends(get_session)` is reintroduced on any of the five routes or on
    `get_current_user`.
    """
    viewer_id = viewer.id
    assert viewer_id is not None
    db.commit()
    db.close()
    assert app_engine.pool.checkedout() == 0

    monkeypatch.setattr(omnisub, "base_url", "http://omnisub.local")
    monkeypatch.setattr(plex, "base_url", "http://plex.local:32400")
    monkeypatch.setattr(plex, "token", "plex-token")
    monkeypatch.setattr(discord, "webhook_url", "https://discord.com/api/webhooks/1/test")

    samples: dict[str, list[int]] = {
        "request_subtitles": [],
        "lookup": [],
        "capabilities": [],
        "plex_search": [],
        "get_request": [],
        "cancel_request": [],
        "discord_escalation": [],
    }
    req_counter = 0

    async def fake_request_subtitles(query: dict) -> dict:
        nonlocal req_counter
        await asyncio.sleep(0.01)
        samples["request_subtitles"].append(app_engine.pool.checkedout())
        req_counter += 1
        season = query.get("season") or 1
        eps = query.get("episodes") or [1]
        return {
            "id": f"od-route-{req_counter}",
            "status": "in_progress",
            "title": query.get("title") or "Severance",
            "year": query.get("year") or 2022,
            "language": "el",
            "episodes": [
                {"season": season, "episode": e, "episode_name": f"S{season:02d}E{e:02d}", "state": "queued"}
                for e in eps
            ],
        }

    async def fake_lookup(query: dict) -> dict:
        await asyncio.sleep(0.01)
        samples["lookup"].append(app_engine.pool.checkedout())
        return {
            "title": "Severance",
            "year": 2022,
            "language": "el",
            "episodes": [],
            "seasons": [{"season": 2, "episodes": 2, "downloaded": 2, "with_subtitle": 0}],
        }

    async def fake_capabilities() -> dict:
        await asyncio.sleep(0.01)
        samples["capabilities"].append(app_engine.pool.checkedout())
        return {"max_episodes": 30}

    async def fake_plex_search(query: str, limit: int = 8) -> list[dict]:
        await asyncio.sleep(0.01)
        samples["plex_search"].append(app_engine.pool.checkedout())
        return [{"title": "Severance", "year": 2022, "media_type": "show", "rating_key": "sev-rk"}]

    async def fake_get_request(omnisub_id: str) -> dict:
        await asyncio.sleep(0.01)
        samples["get_request"].append(app_engine.pool.checkedout())
        return {
            "id": omnisub_id,
            "status": "translating",
            "episodes": [{"season": 1, "episode": 2, "episode_name": "S01E02", "state": "translating"}],
        }

    async def fake_cancel_request(omnisub_id: str) -> dict:
        await asyncio.sleep(0.01)
        samples["cancel_request"].append(app_engine.pool.checkedout())
        return {"id": omnisub_id, "status": "cancelled"}

    async def fake_send_escalation(**kwargs) -> None:
        await asyncio.sleep(0.01)
        samples["discord_escalation"].append(app_engine.pool.checkedout())

    monkeypatch.setattr(omnisub, "request_subtitles", fake_request_subtitles)
    monkeypatch.setattr(omnisub, "lookup", fake_lookup)
    monkeypatch.setattr(omnisub, "capabilities", fake_capabilities)
    monkeypatch.setattr(plex, "search", fake_plex_search)
    monkeypatch.setattr(omnisub, "get_request", fake_get_request)
    monkeypatch.setattr(omnisub, "cancel_request", fake_cancel_request)
    monkeypatch.setattr(discord, "send_escalation", fake_send_escalation)

    cookie = issue_session(viewer_id)
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(
        transport=transport,
        base_url="http://testserver",
        cookies={COOKIE_NAME: cookie},
    ) as client:
        # 1. POST /api/subtitles/request (single season -> submit)
        r_single = await client.post(
            "/api/subtitles/request",
            json={
                "media_type": "show",
                "title": "Severance",
                "year": 2022,
                "tvdb_id": 371980,
                "season": 1,
                "episodes": [2],
            },
        )
        assert r_single.status_code == 200, r_single.text
        request_id = r_single.json()["request"]["id"]

        # 2. POST /api/subtitles/request (whole show -> submit_show)
        r_show = await client.post(
            "/api/subtitles/request",
            json={
                "media_type": "show",
                "title": "Severance",
                "year": 2022,
                "tvdb_id": 371980,
            },
        )
        assert r_show.status_code == 200, r_show.text

        # Make the first request stale so GET /api/subtitles/me triggers inline refresh_many.
        with Session(app_engine, expire_on_commit=False) as s:
            row = s.get(SubtitleRequest, request_id)
            assert row is not None
            row.updated_at = utcnow() - timedelta(seconds=60)
            s.add(row)
            s.commit()

        # 3. GET /api/subtitles/me
        r_me = await client.get("/api/subtitles/me")
        assert r_me.status_code == 200, r_me.text

        # 4. GET /api/subtitles/{request_id}
        r_detail = await client.get(f"/api/subtitles/{request_id}")
        assert r_detail.status_code == 200, r_detail.text
        assert r_detail.json()["request"]["status"] == "translating"

        # 5. POST /api/subtitles/{request_id}/escalate
        r_esc = await client.post(
            f"/api/subtitles/{request_id}/escalate",
            json={"message": "Subtitles stuck on translating"},
        )
        assert r_esc.status_code == 200, r_esc.text
        assert r_esc.json()["delivered"] is True

        # 6. POST /api/subtitles/{request_id}/cancel
        r_cancel = await client.post(f"/api/subtitles/{request_id}/cancel")
        assert r_cancel.status_code == 200, r_cancel.text
        assert r_cancel.json()["request"]["status"] == "cancelled"

    for label, vals in samples.items():
        assert vals, f"Expected at least one await sample for {label}"
        assert all(v == 0 for v in vals), f"Expected 0 checkedout during {label}, got {vals}"

    with Session(app_engine, expire_on_commit=False) as s:
        assert len(s.exec(select(Escalation)).all()) == 1
    assert app_engine.pool.checkedout() == 0


@pytest.mark.asyncio
async def test_concurrent_wal_write_commits_fast_while_subtitles_await_blocked_omnisub(
    viewer, db, monkeypatch
):
    """A concurrent SQLite WAL writer must commit in <500ms while poll_once or
    POST /api/subtitles/request awaits a blocked Omnisub response."""
    viewer_id = viewer.id
    assert viewer_id is not None
    active_row = SubtitleRequest(
        user_id=viewer_id,
        omnisub_id="od-wal-poll",
        media_type="movie",
        title="Dune",
        year=2021,
        tmdb_id=438631,
        status="translating",
        episodes_json=json.dumps([{"episode_name": "Dune", "state": "translating"}]),
    )
    db.add(active_row)
    db.commit()
    db.close()
    assert app_engine.pool.checkedout() == 0

    monkeypatch.setattr(omnisub, "base_url", "http://omnisub.local")
    monkeypatch.setattr(plex, "base_url", None)

    # Case 1: poll_once blocked on omnisub.get_request
    poll_entered = asyncio.Event()
    poll_release = asyncio.Event()

    async def blocked_get_request(omnisub_id: str) -> dict:
        poll_entered.set()
        await asyncio.wait_for(poll_release.wait(), timeout=5.0)
        return {
            "id": omnisub_id,
            "status": "translating",
            "episodes": [{"episode_name": "Dune", "state": "translating"}],
        }

    monkeypatch.setattr(omnisub, "get_request", blocked_get_request)

    poll_task = asyncio.create_task(subtitles_module.poll_once())
    await asyncio.wait_for(poll_entered.wait(), timeout=3.0)
    assert app_engine.pool.checkedout() == 0

    t0 = time.perf_counter()
    with Session(app_engine, expire_on_commit=False) as writer_s:
        conv = Conversation(user_id=viewer_id, title="Concurrent during poll_once")
        writer_s.add(conv)
        writer_s.commit()
    elapsed_poll_ms = (time.perf_counter() - t0) * 1000.0
    assert elapsed_poll_ms < 500.0, f"Concurrent WAL write during poll_once took {elapsed_poll_ms:.1f}ms"

    poll_release.set()
    assert await asyncio.wait_for(poll_task, timeout=5.0) == 1

    # Case 2: POST /api/subtitles/request blocked on omnisub.request_subtitles
    req_entered = asyncio.Event()
    req_release = asyncio.Event()

    async def blocked_request_subtitles(query: dict) -> dict:
        req_entered.set()
        await asyncio.wait_for(req_release.wait(), timeout=5.0)
        return {
            "id": "od-wal-create",
            "status": "in_progress",
            "title": "Arrival",
            "year": 2016,
            "language": "el",
            "episodes": [{"episode_name": "Arrival", "state": "queued"}],
        }

    monkeypatch.setattr(omnisub, "request_subtitles", blocked_request_subtitles)

    cookie = issue_session(viewer_id)
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(
        transport=transport,
        base_url="http://testserver",
        cookies={COOKIE_NAME: cookie},
    ) as client:
        req_task = asyncio.create_task(
            client.post(
                "/api/subtitles/request",
                json={"media_type": "movie", "title": "Arrival", "year": 2016, "tmdb_id": 329865},
            )
        )
        await asyncio.wait_for(req_entered.wait(), timeout=3.0)
        assert app_engine.pool.checkedout() == 0

        t1 = time.perf_counter()
        with Session(app_engine, expire_on_commit=False) as writer_s:
            conv2 = Conversation(user_id=viewer_id, title="Concurrent during request_subtitles")
            writer_s.add(conv2)
            writer_s.commit()
        elapsed_req_ms = (time.perf_counter() - t1) * 1000.0
        assert elapsed_req_ms < 500.0, f"Concurrent WAL write during POST /request took {elapsed_req_ms:.1f}ms"

        req_release.set()
        resp = await asyncio.wait_for(req_task, timeout=5.0)
        assert resp.status_code == 200, resp.text

    assert app_engine.pool.checkedout() == 0


@pytest.mark.asyncio
async def test_execute_request_subtitles_holds_zero_pool_connections_during_awaits(
    viewer, db, monkeypatch
):
    """execute_request_subtitles must not pin a SQLite session across Omnisub or Plex awaits."""
    viewer_id = viewer.id
    assert viewer_id is not None
    db.commit()
    db.close()
    assert app_engine.pool.checkedout() == 0

    with Session(app_engine, expire_on_commit=False) as s:
        detached_user = s.get(User, viewer_id)
    assert detached_user is not None
    assert app_engine.pool.checkedout() == 0

    monkeypatch.setattr(omnisub, "base_url", "http://omnisub.local")
    monkeypatch.setattr(plex, "base_url", "http://plex.local:32400")
    monkeypatch.setattr(plex, "token", "plex-token")

    samples: list[int] = []

    async def fake_request_subtitles(query: dict) -> dict:
        await asyncio.sleep(0.01)
        samples.append(app_engine.pool.checkedout())
        return {
            "id": "od-agent-1",
            "status": "in_progress",
            "title": "Arrival",
            "year": 2016,
            "language": "el",
            "episodes": [{"episode_name": "Arrival", "state": "queued"}],
        }

    async def fake_plex_search(query: str, limit: int = 8) -> list[dict]:
        await asyncio.sleep(0.01)
        samples.append(app_engine.pool.checkedout())
        return [{"title": "Arrival", "year": 2016, "media_type": "movie", "rating_key": "arr-rk"}]

    monkeypatch.setattr(omnisub, "request_subtitles", fake_request_subtitles)
    monkeypatch.setattr(plex, "search", fake_plex_search)

    ctx = ToolContext(user=detached_user, session=None)
    result = await execute_request_subtitles(
        ctx,
        {
            "item": {"media_type": "movie", "title": "Arrival", "year": 2016, "tmdb_id": 329865},
            "retranslate": False,
        },
    )
    assert result["ok"] is True
    assert samples == [0, 0]
    assert app_engine.pool.checkedout() == 0


@pytest.mark.asyncio
async def test_auth_dependencies_do_not_inject_get_session(viewer, db):
    """Auth dependencies must not depend on get_session and must preserve error contracts."""
    for dep_fn in (get_current_user, get_optional_user, require_admin):
        sig = inspect.signature(dep_fn)
        for param in sig.parameters.values():
            assert getattr(param.default, "dependency", None) is not get_session
        dependant = get_dependant(path="/_check", call=dep_fn)
        sub_calls: list = []

        def _collect(dep) -> None:
            for sub in dep.dependencies:
                sub_calls.append(sub.call)
                _collect(sub)

        _collect(dependant)
        assert get_session not in sub_calls

    viewer_id = viewer.id
    db.commit()
    db.close()
    assert app_engine.pool.checkedout() == 0

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(
        transport=transport,
        base_url="http://testserver",
    ) as client:
        # Missing cookie -> 401 Not signed in
        r_missing = await client.get("/api/auth/me")
        assert r_missing.status_code == 401
        assert r_missing.json()["detail"] == "Not signed in"
        assert app_engine.pool.checkedout() == 0

        # Valid cookie for unknown user -> 401 Session no longer valid
        client.cookies.set(COOKIE_NAME, issue_session(999_999))
        r_unknown = await client.get("/api/auth/me")
        assert r_unknown.status_code == 401
        assert r_unknown.json()["detail"] == "Session no longer valid"
        assert app_engine.pool.checkedout() == 0

        # Anonymous access to get_optional_user route -> 200
        client.cookies.clear()
        r_anon = await client.get("/api/guides")
        assert r_anon.status_code == 200
        assert app_engine.pool.checkedout() == 0

        # Signed-in access to get_optional_user route -> 200
        client.cookies.set(COOKIE_NAME, issue_session(viewer_id))
        r_signed_guides = await client.get("/api/guides")
        assert r_signed_guides.status_code == 200
        assert app_engine.pool.checkedout() == 0

        # Non-admin access to require_admin route -> 403 Owner access required
        r_forbidden = await client.get("/api/admin/overview")
        assert r_forbidden.status_code == 403
        assert r_forbidden.json()["detail"] == "Owner access required"
        assert app_engine.pool.checkedout() == 0


@pytest.mark.asyncio
async def test_auth_only_routes_hold_zero_checkedout_pool_connections_during_upstream_awaits(
    viewer, owner, db, monkeypatch
):
    """Representative auth-only routes must hold 0 QueuePool connections during upstream awaits
    and never hold 2 connections concurrently on admin_overview or send_test.
    """
    viewer_id = viewer.id
    owner_id = owner.id
    db.add(
        PushSubscription(
            user_id=viewer_id,
            endpoint="https://fcm.googleapis.com/fcm/send/test-sub-1",
            p256dh="p256dh-key",
            auth="auth-secret",
        )
    )
    db.commit()
    db.close()
    assert app_engine.pool.checkedout() == 0

    monkeypatch.setattr(tautulli, "base_url", "http://tautulli.local")
    monkeypatch.setattr(tautulli, "api_key", "secret")

    checkedout_samples: dict[str, int] = {}

    async def fake_server_load():
        await asyncio.sleep(0.01)
        checkedout_samples["status"] = app_engine.pool.checkedout()
        return {
            "stream_count": 0,
            "total_bandwidth_kbps": 0,
            "transcode_count": 0,
            "direct_play_count": 0,
            "direct_stream_count": 0,
        }

    async def fake_probe_integrations():
        await asyncio.sleep(0.01)
        checkedout_samples["admin_overview_probe"] = app_engine.pool.checkedout()
        return {}

    async def fake_arr_health():
        await asyncio.sleep(0.01)
        checkedout_samples["admin_overview_arr"] = app_engine.pool.checkedout()
        return {"radarr": [], "sonarr": [], "degraded": False, "status": {}}

    async def fake_activity():
        await asyncio.sleep(0.01)
        checkedout_samples["admin_overview_activity"] = app_engine.pool.checkedout()
        return []

    async def fake_deliver(subscription, message):
        await asyncio.sleep(0.01)
        checkedout_samples["push_test"] = app_engine.pool.checkedout()
        return 201, ""

    monkeypatch.setattr(tautulli, "get_server_load", fake_server_load)
    monkeypatch.setattr(tautulli, "get_activity", fake_activity)
    monkeypatch.setattr(admin_router, "_probe_integrations", fake_probe_integrations)
    monkeypatch.setattr(admin_router, "get_arr_health_summary", fake_arr_health)
    monkeypatch.setattr(push_module, "_deliver", fake_deliver)

    peak_checkedout = 0

    def _on_checkout(_dbapi_conn, _conn_record, _conn_proxy) -> None:
        nonlocal peak_checkedout
        current = app_engine.pool.checkedout()
        if current > peak_checkedout:
            peak_checkedout = current

    event.listen(app_engine.pool, "checkout", _on_checkout)
    try:
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(
            transport=transport,
            base_url="http://testserver",
        ) as client:
            # 1. GET /api/status
            peak_checkedout = 0
            client.cookies.set(COOKIE_NAME, issue_session(viewer_id))
            r_status = await client.get("/api/status")
            assert r_status.status_code == 200
            assert peak_checkedout <= 1
            assert app_engine.pool.checkedout() == 0

            # 2. GET /api/admin/overview (must never hold 2 connections concurrently)
            peak_checkedout = 0
            client.cookies.set(COOKIE_NAME, issue_session(owner_id))
            r_overview = await client.get("/api/admin/overview")
            assert r_overview.status_code == 200
            assert peak_checkedout <= 1
            assert app_engine.pool.checkedout() == 0

            # 3. POST /api/push/test (must never hold 2 connections concurrently)
            peak_checkedout = 0
            client.cookies.set(COOKIE_NAME, issue_session(viewer_id))
            r_push = await client.post("/api/push/test")
            assert r_push.status_code == 200
            assert r_push.json() == {"delivered": 1}
            assert peak_checkedout <= 1
            assert app_engine.pool.checkedout() == 0
    finally:
        event.remove(app_engine.pool, "checkout", _on_checkout)

    assert checkedout_samples == {
        "status": 0,
        "admin_overview_probe": 0,
        "admin_overview_arr": 0,
        "admin_overview_activity": 0,
        "push_test": 0,
    }


@pytest.mark.asyncio
async def test_detached_user_mutations_patch_me_and_ensure_pulsarr_user_id(
    viewer, db, monkeypatch
):
    """Detached User instances from get_current_user persist cleanly in PATCH /api/auth/me
    and ensure_pulsarr_user_id(detached_user, session).
    """
    viewer_id = viewer.id
    viewer.pulsarr_user_id = None
    db.add(viewer)
    db.commit()
    db.close()
    assert app_engine.pool.checkedout() == 0

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(
        transport=transport,
        base_url="http://testserver",
        cookies={COOKIE_NAME: issue_session(viewer_id)},
    ) as client:
        r_ok = await client.patch("/api/auth/me", json={"locale": "en"})
        assert r_ok.status_code == 200
        assert r_ok.json()["locale"] == "en"

        r_bad = await client.patch("/api/auth/me", json={"locale": "fr"})
        assert r_bad.status_code == 400

    assert app_engine.pool.checkedout() == 0
    with open_session() as s:
        refreshed = s.get(User, viewer_id)
        assert refreshed is not None
        assert refreshed.locale == "en"
        s.expunge(refreshed)
        detached_user = refreshed

    assert app_engine.pool.checkedout() == 0

    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr.local")
    monkeypatch.setattr(pulsarr, "api_key", "secret")

    async def fake_find_user(username: str, plex_uuid: str | None = None):
        return {"id": "p-999"}

    monkeypatch.setattr(pulsarr, "find_user", fake_find_user)

    # Pass a detached User alongside an active Session that already holds User in its
    # identity map — ensure_pulsarr_user_id must re-fetch rather than call session.add(user).
    with open_session() as active_session:
        assert active_session.get(User, viewer_id) is not None
        pid = await ensure_pulsarr_user_id(detached_user, active_session)
        assert pid == "p-999"
        assert detached_user.pulsarr_user_id == "p-999"

    assert app_engine.pool.checkedout() == 0
    with open_session() as s:
        persisted = s.get(User, viewer_id)
        assert persisted is not None
        assert persisted.pulsarr_user_id == "p-999"


@pytest.mark.asyncio
async def test_concurrent_authenticated_requests_do_not_exhaust_sqlite_pool(
    viewer, db, monkeypatch
):
    """20 simultaneous authenticated requests awaiting a 500ms upstream call must not
    exhaust SQLAlchemy's 15-connection default QueuePool or block behind it.
    """
    viewer_id = viewer.id
    db.commit()
    db.close()
    assert app_engine.pool.checkedout() == 0

    monkeypatch.setattr(tautulli, "base_url", "http://tautulli.local")
    monkeypatch.setattr(tautulli, "api_key", "secret")

    concurrency = 20
    entered = 0
    all_entered = asyncio.Event()
    checkedout_during_await: list[int] = []

    async def slow_server_load():
        nonlocal entered
        entered += 1
        if entered == concurrency:
            all_entered.set()
        await asyncio.wait_for(all_entered.wait(), timeout=3.0)
        checkedout_during_await.append(app_engine.pool.checkedout())
        await asyncio.sleep(0.5)
        return {
            "stream_count": 0,
            "total_bandwidth_kbps": 0,
            "transcode_count": 0,
            "direct_play_count": 0,
            "direct_stream_count": 0,
        }

    monkeypatch.setattr(tautulli, "get_server_load", slow_server_load)

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(
        transport=transport,
        base_url="http://testserver",
        cookies={COOKIE_NAME: issue_session(viewer_id)},
    ) as client:
        t0 = time.perf_counter()
        responses = await asyncio.gather(
            *(client.get("/api/status") for _ in range(concurrency))
        )
        elapsed = time.perf_counter() - t0

    assert len(responses) == concurrency
    assert all(r.status_code == 200 for r in responses)
    assert checkedout_during_await == [0] * concurrency
    assert elapsed < 2.0, f"20 concurrent 500ms requests took {elapsed:.2f}s"
    assert app_engine.pool.checkedout() == 0


def _iter_registered_api_routes(routes, prefix: str = ""):
    from fastapi.routing import APIRoute

    for route in routes:
        if isinstance(route, APIRoute):
            yield prefix + route.path, route
        elif hasattr(route, "original_router"):
            sub_prefix = getattr(getattr(route, "include_context", None), "prefix", "") or ""
            yield from _iter_registered_api_routes(
                route.original_router.routes, prefix + sub_prefix
            )
        elif hasattr(route, "routes"):
            yield from _iter_registered_api_routes(
                route.routes, prefix + getattr(route, "path", "")
            )


def _collect_dependant_calls(dependant) -> list:
    calls: list = []
    for sub in dependant.dependencies:
        calls.append(sub.call)
        calls.extend(_collect_dependant_calls(sub))
    return calls


def _async_handler_contains_await(fn) -> bool:
    """Return True if an async endpoint function's AST contains an await expression."""
    unwrapped = inspect.unwrap(fn)
    source = textwrap.dedent(inspect.getsource(unwrapped))
    tree = ast.parse(source)
    return any(
        isinstance(node, (ast.Await, ast.AsyncFor, ast.AsyncWith))
        for node in ast.walk(tree)
    )


def _route_injects_get_session(route) -> bool:
    """Return True if a FastAPI route injects get_session directly or transitively."""
    fn = inspect.unwrap(route.endpoint)
    sig = inspect.signature(fn)
    for param in sig.parameters.values():
        if getattr(param.default, "dependency", None) is get_session:
            return True
    return get_session in _collect_dependant_calls(route.dependant)


def test_audited_async_routes_do_not_inject_get_session():
    """AST route guard: no async FastAPI route containing an await may inject Depends(get_session)."""
    exempt_manual_close_routes: dict[tuple[str, str], str] = {}
    expected_migrated_routes = {
        # Migrated in PR #237
        ("POST", "/api/chat/confirm"),
        ("POST", "/api/chat/escalate"),
        ("POST", "/api/chat/prepare-escalation"),
        ("POST", "/api/requests/{request_id}/cancel"),
        ("POST", "/api/requests/auto-search"),
        ("POST", "/api/requests/watchlist/remove"),
        ("POST", "/api/auth/claim"),
        ("POST", "/api/admin/shared-mutations/{audit_id}/revert"),
        # Migrated in follow-up scoping pass
        ("POST", "/api/requests/create"),
        ("POST", "/api/requests/leaving-soon/rescue"),
        ("GET", "/api/chat/escalation-preview"),
        ("PATCH", "/api/admin/escalations/{escalation_id}"),
        ("POST", "/api/admin/integrations/{service}/reset-breaker"),
        ("PATCH", "/api/admin/integrations/{service}"),
        # Offloaded via run_db
        ("POST", "/api/chat/stream"),
        ("GET", "/api/requests/me"),
    }

    found_migrated: set[tuple[str, str]] = set()
    seen_exempt: set[tuple[str, str]] = set()
    violations: list[str] = []

    for full_path, route in _iter_registered_api_routes(app.routes):
        fn = inspect.unwrap(route.endpoint)
        is_async = inspect.iscoroutinefunction(fn)
        has_await = is_async and _async_handler_contains_await(fn)
        injects_session = _route_injects_get_session(route)

        for method in sorted(route.methods or ()):
            key = (method.upper(), full_path)
            if key in expected_migrated_routes:
                found_migrated.add(key)

            if not (is_async and has_await and injects_session):
                continue

            if exempt_manual_close_routes.get(key) == fn.__name__:
                seen_exempt.add(key)
            else:
                violations.append(f"{key[0]} {key[1]} ({fn.__module__}.{fn.__name__})")

    assert found_migrated == expected_migrated_routes, (
        f"Missing expected migrated routes: {expected_migrated_routes - found_migrated}"
    )
    assert seen_exempt == set(exempt_manual_close_routes.keys()), (
        "Exempt manual-close routes out of sync: "
        f"expected={set(exempt_manual_close_routes.keys())}, seen={seen_exempt}"
    )
    assert not violations, (
        "Async routes with await expressions must not inject Depends(get_session): "
        + ", ".join(sorted(violations))
    )


def test_no_zero_await_async_routes_in_routers():
    """AST guard: every async def route in backend/app/routers must contain at least one await.

    Pure-DB and synchronous routes must use ``def`` so FastAPI dispatches them
    to AnyIO worker threads instead of blocking the main asyncio event loop.
    """
    routers_dir = Path(__file__).resolve().parents[1] / "app" / "routers"
    route_methods = {"get", "post", "put", "patch", "delete", "api_route"}
    violations: list[str] = []
    sync_route_names: set[tuple[str, str]] = set()

    for path in sorted(routers_dir.glob("*.py")):
        tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
        for node in tree.body:
            if not isinstance(node, (ast.AsyncFunctionDef, ast.FunctionDef)):
                continue
            is_route = any(
                isinstance(dec, ast.Call)
                and isinstance(dec.func, ast.Attribute)
                and dec.func.attr in route_methods
                for dec in node.decorator_list
            )
            if not is_route:
                continue
            if isinstance(node, ast.FunctionDef):
                sync_route_names.add((path.name, node.name))
                continue
            has_await = any(
                isinstance(child, (ast.Await, ast.AsyncFor, ast.AsyncWith))
                for child in ast.walk(node)
            )
            if not has_await:
                violations.append(f"{path.name}:{node.lineno} async def {node.name}")

    expected_sync_db_routes = {
        ("admin.py", "escalations"),
        ("admin.py", "request_audit"),
        ("admin.py", "users"),
        ("admin.py", "update_user"),
        ("admin.py", "admin_shared_mutations"),
        ("auth.py", "update_me"),
        ("chat.py", "cancel_confirm"),
        ("chat.py", "list_conversations"),
        ("chat.py", "conversation_detail"),
        ("chat.py", "delete_conversation"),
        ("push.py", "subscribe"),
        ("push.py", "unsubscribe"),
        ("status.py", "my_escalations"),
        ("subtitles.py", "unseen_subtitle_requests"),
    }
    assert expected_sync_db_routes <= sync_route_names, (
        f"Expected pure-DB routes to be sync def: {sorted(expected_sync_db_routes - sync_route_names)}"
    )
    assert not violations, (
        "async def routes with zero await expressions block the event loop; convert to sync def: "
        + ", ".join(violations)
    )


@pytest.mark.asyncio
async def test_chat_confirm_escalate_and_prepare_escalation_hold_zero_pool_connections(
    viewer, db, monkeypatch
):
    """POST /api/chat/prepare-escalation, /confirm, and /escalate must hold 0 pool connections during awaits."""
    viewer.tautulli_user_id = "taut-42"
    db.add(viewer)
    conv = Conversation(user_id=viewer.id or 0, title="New conversation")
    db.add(conv)
    db.commit()
    db.refresh(conv)
    viewer_id = viewer.id
    conv_id = conv.id
    db.close()
    assert app_engine.pool.checkedout() == 0

    monkeypatch.setattr(tautulli, "base_url", "http://tautulli.local")
    monkeypatch.setattr(tautulli, "api_key", "secret")
    monkeypatch.setattr(discord, "webhook_url", "https://discord.example/webhook")

    samples: dict[str, list[int]] = {
        "tautulli_activity": [],
        "discord": [],
        "push_admins": [],
    }

    async def fake_activity():
        await asyncio.sleep(0.01)
        samples["tautulli_activity"].append(app_engine.pool.checkedout())
        return {"stream_count": 0, "total_bandwidth": 0, "sessions": []}

    async def fake_send_escalation(**kwargs):
        await asyncio.sleep(0.01)
        samples["discord"].append(app_engine.pool.checkedout())

    async def fake_notify_admins(**kwargs):
        await asyncio.sleep(0.01)
        samples["push_admins"].append(app_engine.pool.checkedout())
        return 1

    monkeypatch.setattr(tautulli, "get_activity", fake_activity)
    monkeypatch.setattr(discord, "send_escalation", fake_send_escalation)
    monkeypatch.setattr(push_module, "notify_admins", fake_notify_admins)

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(
        transport=transport,
        base_url="http://testserver",
        cookies={COOKIE_NAME: issue_session(viewer_id)},
    ) as client:
        # 1. POST /api/chat/prepare-escalation
        r_prep = await client.post(
            "/api/chat/prepare-escalation",
            json={"summary": "Buffering on Apple TV", "conversation_id": conv_id},
        )
        assert r_prep.status_code == 200, r_prep.text
        token = r_prep.json()["token"]
        assert app_engine.pool.checkedout() == 0

        # 2. POST /api/chat/confirm (executes contact_owner with ctx.session=None)
        r_confirm = await client.post("/api/chat/confirm", json={"token": token})
        assert r_confirm.status_code == 200, r_confirm.text
        assert r_confirm.json()["ok"] is True
        assert app_engine.pool.checkedout() == 0

        # 3. POST /api/chat/escalate
        r_esc = await client.post(
            "/api/chat/escalate",
            json={"summary": "Audio out of sync", "conversation_id": conv_id},
        )
        assert r_esc.status_code == 200, r_esc.text
        assert r_esc.json()["ok"] is True
        assert app_engine.pool.checkedout() == 0

    assert samples["tautulli_activity"] == [0, 0]
    assert samples["discord"] == [0, 0]
    assert samples["push_admins"] == [0, 0]

    with open_session() as s:
        escs = s.exec(select(Escalation).where(Escalation.user_id == viewer_id)).all()
        assert len(escs) == 2
        msgs = s.exec(select(Message).where(Message.conversation_id == conv_id)).all()
        assert len(msgs) >= 3
    assert app_engine.pool.checkedout() == 0


@pytest.mark.asyncio
async def test_confirmation_execute_handlers_succeed_with_ctx_session_none(
    viewer, owner, db, monkeypatch
):
    """All confirmation execute handlers must succeed with ctx.session=None and hold 0 pool connections."""
    from app.agent.handlers import (
        execute_admin_reply_escalation,
        execute_admin_revert_subtitle_timing,
        execute_contact_owner,
        execute_download_media,
        execute_fix_subtitle_timing,
        execute_remove_from_watchlist,
        execute_request_media,
        execute_rescue_leaving_soon,
    )
    from app.integrations.arr import radarr
    from app.integrations.maintainerr import maintainerr
    from app.integrations.plex_discover import plex_discover
    from app.models import RequestAudit, SharedMutationAudit
    from app.security import encrypt_token

    viewer.plex_token_encrypted = encrypt_token("viewer-plex-tok")
    viewer.pulsarr_user_id = "p-viewer-1"
    db.add(viewer)
    esc = Escalation(user_id=viewer.id or 0, summary="Need help")
    db.add(esc)
    db.commit()
    db.refresh(esc)
    viewer_id = viewer.id
    owner_id = owner.id
    esc_id = esc.id
    db.close()
    assert app_engine.pool.checkedout() == 0

    with open_session() as s:
        detached_viewer = s.get(User, viewer_id)
        detached_owner = s.get(User, owner_id)
    assert detached_viewer is not None and detached_owner is not None
    assert app_engine.pool.checkedout() == 0

    viewer_ctx = ToolContext(user=detached_viewer, session=None)
    owner_ctx = ToolContext(user=detached_owner, session=None)

    checkedout: dict[str, int] = {}

    monkeypatch.setattr(discord, "webhook_url", "https://discord.example/webhook")
    monkeypatch.setattr(maintainerr, "base_url", "http://maintainerr.local")
    monkeypatch.setattr(omnisub, "base_url", "http://omnisub.local")
    monkeypatch.setattr(radarr, "base_url", "http://radarr.local")
    monkeypatch.setattr(radarr, "api_key", "secret")
    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr.local")
    monkeypatch.setattr(pulsarr, "api_key", "secret")

    async def fake_discord(**kwargs):
        checkedout["contact_owner_discord"] = app_engine.pool.checkedout()

    async def fake_notify_admins(**kwargs):
        checkedout["contact_owner_push"] = app_engine.pool.checkedout()
        return 1

    async def fake_rescue(ms_id: str, coll_id: int):
        checkedout["rescue_leaving_soon"] = app_engine.pool.checkedout()

    async def fake_shift_timing(item, season, episode, offset):
        key = "revert_timing" if offset < 0 else "fix_timing"
        checkedout[key] = app_engine.pool.checkedout()
        return {"ok": True}

    async def fake_add_watchlist(rk: str, tok: str):
        checkedout["request_media_wl"] = app_engine.pool.checkedout()

    async def fake_remove_watchlist(rk: str, tok: str):
        checkedout["remove_wl"] = app_engine.pool.checkedout()

    async def fake_limit_summary(pid: str):
        checkedout["request_media_quota"] = app_engine.pool.checkedout()
        return {"movies": {"remaining": 5, "limit": 10}}

    async def fake_add_movie(**kwargs):
        checkedout["download_media"] = app_engine.pool.checkedout()
        return {"ok": True, "movie_id": 77, "title": "Dune", "action": "search"}

    async def fake_notify_escalation(*args, **kwargs):
        checkedout["admin_reply_push"] = app_engine.pool.checkedout()
        return 1

    monkeypatch.setattr(discord, "send_escalation", fake_discord)
    monkeypatch.setattr(push_module, "notify_admins", fake_notify_admins)
    monkeypatch.setattr(maintainerr, "rescue_item", fake_rescue)
    monkeypatch.setattr(subtitles_module, "shift_timing", fake_shift_timing)
    monkeypatch.setattr(plex_discover, "add_to_watchlist", fake_add_watchlist)
    monkeypatch.setattr(plex_discover, "remove_from_watchlist", fake_remove_watchlist)
    monkeypatch.setattr(pulsarr, "get_user_limit_summary", fake_limit_summary)
    monkeypatch.setattr(radarr, "add_or_search_movie", fake_add_movie)
    monkeypatch.setattr(push_module, "notify_escalation", fake_notify_escalation)

    r1 = await execute_contact_owner(viewer_ctx, {"summary": "Test issue"})
    assert r1["ok"] is True

    r2 = await execute_rescue_leaving_soon(
        viewer_ctx, {"media_server_id": "ms-1", "collection_id": 5, "title": "Arrival"}
    )
    assert r2["ok"] is True

    r3 = await execute_fix_subtitle_timing(
        viewer_ctx,
        {
            "item": {"media_type": "movie", "title": "Arrival", "year": 2016, "tmdb_id": 329865},
            "direction": "early",
            "amount_ms": 500,
        },
    )
    assert r3["ok"] is True

    r4 = await execute_request_media(
        viewer_ctx,
        {"rating_key": "rk-dune", "title": "Dune", "media_type": "movie", "year": 2021},
    )
    assert r4["ok"] is True

    r5 = await execute_download_media(
        viewer_ctx,
        {"media_type": "movie", "title": "Dune", "year": 2021, "tmdb_id": 438631},
    )
    assert r5["ok"] is True

    r6 = await execute_remove_from_watchlist(
        viewer_ctx, {"rating_key": "rk-dune", "title": "Dune"}
    )
    assert r6["ok"] is True

    r7 = await execute_admin_reply_escalation(
        owner_ctx, {"escalation_id": esc_id, "status": "resolved", "reply": "Fixed!"}
    )
    assert r7["ok"] is True

    with open_session() as s:
        timing_audit = s.exec(
            select(SharedMutationAudit).where(SharedMutationAudit.kind == "subtitle_timing")
        ).first()
        rescue_audit = s.exec(
            select(SharedMutationAudit).where(SharedMutationAudit.kind == "maintainerr_rescue")
        ).first()
        assert timing_audit is not None
        assert rescue_audit is not None
        timing_audit_id = timing_audit.id

    r8 = await execute_admin_revert_subtitle_timing(owner_ctx, {"audit_id": timing_audit_id})
    assert r8["ok"] is True

    assert checkedout == {
        "contact_owner_discord": 0,
        "contact_owner_push": 0,
        "rescue_leaving_soon": 0,
        "fix_timing": 0,
        "request_media_wl": 0,
        "request_media_quota": 0,
        "download_media": 0,
        "remove_wl": 0,
        "admin_reply_push": 0,
        "revert_timing": 0,
    }
    assert app_engine.pool.checkedout() == 0

    with open_session() as s:
        reverted = s.get(SharedMutationAudit, timing_audit_id)
        assert reverted is not None and reverted.reverted_at is not None
        audits = s.exec(select(RequestAudit).where(RequestAudit.user_id == viewer_id)).all()
        assert any(a.external_id == "rk-dune" and a.result == "cancelled" for a in audits)


@pytest.mark.asyncio
async def test_requests_cancel_auto_search_and_watchlist_remove_hold_zero_pool_connections(
    viewer, db, monkeypatch
):
    """POST /api/requests/{id}/cancel, /auto-search, and /watchlist/remove must hold 0 pool connections."""
    from app.integrations.arr import radarr, sonarr
    from app.integrations.plex_discover import plex_discover
    from app.models import RequestAudit
    from app.routers import requests as requests_router
    from app.security import encrypt_token

    viewer.plex_token_encrypted = encrypt_token("req-plex-tok")
    viewer.pulsarr_user_id = "p-req-1"
    db.add(viewer)
    audit = RequestAudit(
        user_id=viewer.id or 0,
        media_type="movie",
        title="Interstellar",
        external_id="rk-interstellar",
        backend="pulsarr",
        result="submitted",
        detail=json.dumps({"year": 2014, "tmdb_id": 157336}),
    )
    db.add(audit)
    db.commit()
    db.refresh(audit)
    viewer_id = viewer.id
    audit_id = audit.id
    db.close()
    assert app_engine.pool.checkedout() == 0

    monkeypatch.setattr(radarr, "base_url", "http://radarr.local")
    monkeypatch.setattr(radarr, "api_key", "secret")
    monkeypatch.setattr(sonarr, "base_url", None)
    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr.local")
    monkeypatch.setattr(pulsarr, "api_key", "secret")

    samples: dict[str, list[int]] = {}

    def _record(key: str) -> None:
        samples.setdefault(key, []).append(app_engine.pool.checkedout())

    async def fake_user_tags(username: str):
        await asyncio.sleep(0.01)
        _record("radarr_tags")
        return set()

    async def fake_queue():
        await asyncio.sleep(0.01)
        _record("radarr_queue")
        return []

    async def fake_is_complete(**kwargs):
        await asyncio.sleep(0.01)
        _record("is_complete")
        return False

    async def fake_remove_wl(rk: str, tok: str):
        await asyncio.sleep(0.01)
        _record("remove_wl")

    async def fake_add_wl(rk: str, tok: str):
        await asyncio.sleep(0.01)
        _record("add_wl")

    async def fake_get_wl(tok: str):
        await asyncio.sleep(0.01)
        _record("get_wl")
        return [{"rating_key": "rk-auto", "title": "Tenet"}]

    async def fake_get_by_ext(ext_id: int):
        await asyncio.sleep(0.01)
        _record("radarr_ext")
        return {"id": 99, "title": "Tenet", "monitored": False, "hasFile": False, "tags": []}

    async def fake_add_movie(**kwargs):
        await asyncio.sleep(0.01)
        _record("radarr_search")
        return {"ok": True, "movie_id": 99, "title": "Tenet", "action": "search"}

    async def fake_limit_summary(pid: str):
        await asyncio.sleep(0.01)
        _record("pulsarr_quota")
        return {"movies": {"remaining": 3, "limit": 5}}

    monkeypatch.setattr(radarr, "get_user_tag_ids", fake_user_tags)
    monkeypatch.setattr(radarr, "get_queue", fake_queue)
    monkeypatch.setattr(radarr, "get_by_external_id", fake_get_by_ext)
    monkeypatch.setattr(radarr, "add_or_search_movie", fake_add_movie)
    monkeypatch.setattr(requests_router, "is_media_complete_on_server", fake_is_complete)
    monkeypatch.setattr(plex_discover, "remove_from_watchlist", fake_remove_wl)
    monkeypatch.setattr(plex_discover, "add_to_watchlist", fake_add_wl)
    monkeypatch.setattr(plex_discover, "get_watchlist", fake_get_wl)
    monkeypatch.setattr(pulsarr, "get_user_limit_summary", fake_limit_summary)

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(
        transport=transport,
        base_url="http://testserver",
        cookies={COOKIE_NAME: issue_session(viewer_id)},
    ) as client:
        # 1. POST /api/requests/{request_id}/cancel
        r_cancel = await client.post(f"/api/requests/{audit_id}/cancel")
        assert r_cancel.status_code == 200, r_cancel.text
        assert r_cancel.json()["status"] == "cancelled"
        assert app_engine.pool.checkedout() == 0

        # 2. POST /api/requests/auto-search
        r_auto = await client.post(
            "/api/requests/auto-search",
            json={
                "title": "Tenet",
                "media_type": "movie",
                "year": 2020,
                "tmdb_id": 577922,
                "rating_key": "rk-auto",
            },
        )
        assert r_auto.status_code == 200, r_auto.text
        assert app_engine.pool.checkedout() == 0

        # 3. POST /api/requests/watchlist/remove (updated_audits == 0 case must also release pool)
        r_wl_rm = await client.post(
            "/api/requests/watchlist/remove",
            json={"rating_key": "rk-untracked", "title": "Untracked Movie"},
        )
        assert r_wl_rm.status_code == 200, r_wl_rm.text
        assert r_wl_rm.json()["ok"] is True
        assert app_engine.pool.checkedout() == 0

    for key, vals in samples.items():
        assert vals and all(v == 0 for v in vals), f"{key} had checkedout={vals}"

    with open_session() as s:
        refreshed = s.get(RequestAudit, audit_id)
        assert refreshed is not None and refreshed.result == "cancelled"


@pytest.mark.asyncio
async def test_auth_claim_and_admin_revert_hold_zero_pool_connections(
    owner, db, monkeypatch
):
    """POST /api/auth/claim and POST /api/admin/shared-mutations/{id}/revert must hold 0 pool connections."""
    from app.models import SharedMutationAudit
    from app.routers import auth as auth_router
    from app.security import PIN_COOKIE_NAME, issue_pin_cookie

    audit = SharedMutationAudit(
        user_id=owner.id or 0,
        kind="subtitle_timing",
        title="Dune",
        media_type="movie",
        detail_json=json.dumps({"offset_ms": 500}),
        revert_data_json=json.dumps(
            {
                "offset_ms": 500,
                "item": {"media_type": "movie", "title": "Dune", "year": 2021, "tmdb_id": 438631},
            }
        ),
    )
    db.add(audit)
    db.commit()
    db.refresh(audit)
    owner_id = owner.id
    audit_id = audit.id
    db.close()
    assert app_engine.pool.checkedout() == 0

    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr.local")
    monkeypatch.setattr(pulsarr, "api_key", "secret")
    monkeypatch.setattr(omnisub, "base_url", "http://omnisub.local")

    checkedout: dict[str, int] = {}

    async def fake_check_pin(pin_id: int, code: str):
        await asyncio.sleep(0.01)
        checkedout["check_pin"] = app_engine.pool.checkedout()
        return "plex-oauth-token"

    async def fake_get_account(tok: str):
        await asyncio.sleep(0.01)
        checkedout["get_account"] = app_engine.pool.checkedout()
        return {
            "plex_uuid": "claim-uuid-1",
            "plex_user_id": "claim-uid-1",
            "username": "claimer",
            "email": "claimer@example.com",
            "avatar_url": None,
        }

    async def fake_authorise(account: dict, tok: str):
        await asyncio.sleep(0.01)
        checkedout["authorise"] = app_engine.pool.checkedout()
        return {
            "allowed": True,
            "is_admin": False,
            "tautulli_user_id": "taut-claim-1",
            "reason": "shared",
        }

    async def fake_find_user(username: str, plex_uuid: str | None = None):
        await asyncio.sleep(0.01)
        checkedout["pulsarr_find_user"] = app_engine.pool.checkedout()
        return {"id": "p-claim-77"}

    async def fake_shift_timing(item, season, episode, offset):
        await asyncio.sleep(0.01)
        checkedout["omnisub_shift_timing"] = app_engine.pool.checkedout()
        return {"ok": True}

    monkeypatch.setattr(auth_router.plex_tv, "check_pin", fake_check_pin)
    monkeypatch.setattr(auth_router.plex_tv, "get_account", fake_get_account)
    monkeypatch.setattr(auth_router, "authorise", fake_authorise)
    monkeypatch.setattr(pulsarr, "find_user", fake_find_user)
    monkeypatch.setattr(subtitles_module, "shift_timing", fake_shift_timing)

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(
        transport=transport,
        base_url="http://testserver",
    ) as client:
        # 1. POST /api/auth/claim
        client.cookies.set(PIN_COOKIE_NAME, issue_pin_cookie(123, "CODE"))
        r_claim = await client.post("/api/auth/claim")
        assert r_claim.status_code == 200, r_claim.text
        assert r_claim.json()["username"] == "claimer"
        assert app_engine.pool.checkedout() == 0

        # 2. POST /api/admin/shared-mutations/{audit_id}/revert
        client.cookies.clear()
        client.cookies.set(COOKIE_NAME, issue_session(owner_id))
        r_revert = await client.post(f"/api/admin/shared-mutations/{audit_id}/revert")
        assert r_revert.status_code == 200, r_revert.text
        assert r_revert.json()["ok"] is True
        assert r_revert.json()["offset_ms"] == -500
        assert app_engine.pool.checkedout() == 0

    assert checkedout == {
        "check_pin": 0,
        "get_account": 0,
        "authorise": 0,
        "pulsarr_find_user": 0,
        "omnisub_shift_timing": 0,
    }

    with open_session() as s:
        claimed = s.exec(select(User).where(User.plex_uuid == "claim-uuid-1")).first()
        assert claimed is not None and claimed.pulsarr_user_id == "p-claim-77"
        reverted = s.get(SharedMutationAudit, audit_id)
        assert reverted is not None and reverted.reverted_at is not None
        assert reverted.reverted_by_user_id == owner_id


@pytest.mark.asyncio
async def test_twenty_concurrent_requests_to_migrated_routes_do_not_exhaust_sqlite_pool(
    viewer, db, monkeypatch
):
    """20 simultaneous requests to migrated routes awaiting 500ms upstreams must not exhaust the 15-slot pool."""
    from app.integrations.plex_discover import plex_discover
    from app.security import encrypt_token

    viewer.plex_token_encrypted = encrypt_token("conc-plex-tok")
    viewer.pulsarr_user_id = "p-conc-1"
    db.add(viewer)
    db.commit()
    viewer_id = viewer.id
    db.close()
    assert app_engine.pool.checkedout() == 0

    monkeypatch.setattr(tautulli, "base_url", None)
    monkeypatch.setattr(discord, "webhook_url", "https://discord.example/webhook")
    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr.local")
    monkeypatch.setattr(pulsarr, "api_key", "secret")

    concurrency = 20

    # 1. 20 concurrent POST /api/chat/escalate
    esc_entered = 0
    esc_all_entered = asyncio.Event()
    esc_checkedout: list[int] = []

    async def slow_discord(**kwargs):
        nonlocal esc_entered
        esc_entered += 1
        if esc_entered == concurrency:
            esc_all_entered.set()
        await asyncio.wait_for(esc_all_entered.wait(), timeout=3.0)
        esc_checkedout.append(app_engine.pool.checkedout())
        await asyncio.sleep(0.5)

    async def noop_notify_admins(**kwargs):
        return 0

    monkeypatch.setattr(discord, "send_escalation", slow_discord)
    monkeypatch.setattr(push_module, "notify_admins", noop_notify_admins)

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(
        transport=transport,
        base_url="http://testserver",
        cookies={COOKIE_NAME: issue_session(viewer_id)},
    ) as client:
        t0 = time.perf_counter()
        esc_responses = await asyncio.gather(
            *(
                client.post("/api/chat/escalate", json={"summary": f"Issue #{i}"})
                for i in range(concurrency)
            )
        )
        esc_elapsed = time.perf_counter() - t0

    assert len(esc_responses) == concurrency
    assert all(r.status_code == 200 for r in esc_responses)
    assert esc_checkedout == [0] * concurrency
    assert esc_elapsed < 2.5, f"20 concurrent /api/chat/escalate took {esc_elapsed:.2f}s"
    assert app_engine.pool.checkedout() == 0

    # 2. 20 concurrent POST /api/requests/watchlist/remove
    wl_entered = 0
    wl_all_entered = asyncio.Event()
    wl_checkedout: list[int] = []

    async def slow_remove_wl(rk: str, tok: str):
        nonlocal wl_entered
        wl_entered += 1
        if wl_entered == concurrency:
            wl_all_entered.set()
        await asyncio.wait_for(wl_all_entered.wait(), timeout=3.0)
        wl_checkedout.append(app_engine.pool.checkedout())
        await asyncio.sleep(0.5)

    async def fast_quota(pid: str):
        return {"movies": {"remaining": 5, "limit": 10}}

    monkeypatch.setattr(plex_discover, "remove_from_watchlist", slow_remove_wl)
    monkeypatch.setattr(pulsarr, "get_user_limit_summary", fast_quota)

    async with httpx.AsyncClient(
        transport=transport,
        base_url="http://testserver",
        cookies={COOKIE_NAME: issue_session(viewer_id)},
    ) as client:
        t1 = time.perf_counter()
        wl_responses = await asyncio.gather(
            *(
                client.post(
                    "/api/requests/watchlist/remove",
                    json={"rating_key": f"rk-conc-{i}", "title": f"Movie {i}"},
                )
                for i in range(concurrency)
            )
        )
        wl_elapsed = time.perf_counter() - t1

    assert len(wl_responses) == concurrency
    assert all(r.status_code == 200 for r in wl_responses)
    assert wl_checkedout == [0] * concurrency
    assert wl_elapsed < 2.5, f"20 concurrent /api/requests/watchlist/remove took {wl_elapsed:.2f}s"
    assert app_engine.pool.checkedout() == 0


@pytest.mark.asyncio
async def test_refactored_requests_and_chat_routes_hold_zero_pool_connections(
    viewer, db, monkeypatch
):
    """POST /api/requests/create, POST /api/requests/leaving-soon/rescue, and
    GET /api/chat/escalation-preview must hold 0 QueuePool connections during awaits.
    """
    from app.integrations.maintainerr import maintainerr
    from app.integrations.plex_discover import plex_discover
    from app.models import RequestAudit, SharedMutationAudit
    from app.routers import requests as requests_router
    from app.security import encrypt_token

    viewer.plex_token_encrypted = encrypt_token("refactored-plex-tok")
    viewer.pulsarr_user_id = "p-ref-42"
    viewer.tautulli_user_id = "taut-ref-42"
    db.add(viewer)
    db.commit()
    viewer_id = viewer.id
    db.close()
    assert app_engine.pool.checkedout() == 0

    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr.local")
    monkeypatch.setattr(pulsarr, "api_key", "secret")
    monkeypatch.setattr(maintainerr, "base_url", "http://maintainerr.local")
    monkeypatch.setattr(plex, "base_url", "http://plex.local")
    monkeypatch.setattr(plex, "token", "plex-server-tok")
    monkeypatch.setattr(tautulli, "base_url", "http://tautulli.local")
    monkeypatch.setattr(tautulli, "api_key", "secret")

    checkedout: dict[str, int] = {}

    async def fake_add_to_watchlist(rating_key: str, user_token: str):
        await asyncio.sleep(0.01)
        checkedout["plex_discover_add"] = app_engine.pool.checkedout()

    async def fake_is_complete(**kwargs) -> bool:
        await asyncio.sleep(0.01)
        checkedout["availability_check"] = app_engine.pool.checkedout()
        return False

    async def fake_limit_summary(pid: str):
        await asyncio.sleep(0.01)
        checkedout["pulsarr_quota"] = app_engine.pool.checkedout()
        return {"movies": {"remaining": 4, "limit": 10}}

    async def fake_rescue_item(media_server_id: str, collection_id: int):
        await asyncio.sleep(0.01)
        checkedout["maintainerr_rescue"] = app_engine.pool.checkedout()
        return {"rescued": True, "media_server_id": media_server_id}

    async def fake_get_metadata(rating_key: str):
        await asyncio.sleep(0.01)
        checkedout["plex_metadata"] = app_engine.pool.checkedout()
        return {"title": "Blade Runner 2049", "media_type": "movie"}

    async def fake_activity():
        await asyncio.sleep(0.01)
        checkedout["tautulli_activity"] = app_engine.pool.checkedout()
        return {"stream_count": 1, "total_bandwidth": 8000, "sessions": []}

    monkeypatch.setattr(plex_discover, "add_to_watchlist", fake_add_to_watchlist)
    monkeypatch.setattr(requests_router, "is_media_complete_on_server", fake_is_complete)
    monkeypatch.setattr(pulsarr, "get_user_limit_summary", fake_limit_summary)
    monkeypatch.setattr(maintainerr, "rescue_item", fake_rescue_item)
    monkeypatch.setattr(plex, "get_metadata", fake_get_metadata)
    monkeypatch.setattr(tautulli, "get_activity", fake_activity)

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(
        transport=transport,
        base_url="http://testserver",
        cookies={COOKIE_NAME: issue_session(viewer_id)},
    ) as client:
        # 1. POST /api/requests/create
        r_create = await client.post(
            "/api/requests/create",
            json={
                "rating_key": "rk-create-1",
                "title": "Dune: Part Two",
                "media_type": "movie",
                "year": 2024,
            },
        )
        assert r_create.status_code == 200, r_create.text
        create_body = r_create.json()
        assert create_body["ok"] is True
        assert create_body["request_id"] is not None
        assert create_body["request"]["title"] == "Dune: Part Two"
        assert app_engine.pool.checkedout() == 0

        # 2. POST /api/requests/leaving-soon/rescue
        r_rescue = await client.post(
            "/api/requests/leaving-soon/rescue",
            json={"media_server_id": "55123", "collection_id": 7},
        )
        assert r_rescue.status_code == 200, r_rescue.text
        rescue_body = r_rescue.json()
        assert rescue_body["ok"] is True
        assert rescue_body["rescued"] is True
        assert app_engine.pool.checkedout() == 0

        # 3. GET /api/chat/escalation-preview
        r_preview = await client.get("/api/chat/escalation-preview")
        assert r_preview.status_code == 200, r_preview.text
        preview_body = r_preview.json()
        assert set(preview_body.keys()) == {"severity", "session_count", "active_stream"}
        assert preview_body["session_count"] == 0
        assert app_engine.pool.checkedout() == 0

    assert checkedout == {
        "plex_discover_add": 0,
        "availability_check": 0,
        "pulsarr_quota": 0,
        "maintainerr_rescue": 0,
        "plex_metadata": 0,
        "tautulli_activity": 0,
    }

    with open_session() as s:
        audit = s.exec(
            select(RequestAudit).where(RequestAudit.external_id == "rk-create-1")
        ).first()
        assert audit is not None and audit.result == "submitted"
        rescue_audit = s.exec(
            select(SharedMutationAudit).where(
                SharedMutationAudit.kind == "maintainerr_rescue"
            )
        ).first()
        assert rescue_audit is not None
        assert rescue_audit.title == "Blade Runner 2049"
        assert rescue_audit.media_type == "movie"


@pytest.mark.asyncio
async def test_refactored_admin_routes_hold_zero_pool_connections(
    owner, viewer, db, monkeypatch
):
    """PATCH /api/admin/escalations/{id}, POST /api/admin/integrations/{service}/reset-breaker,
    and PATCH /api/admin/integrations/{service} must hold 0 QueuePool connections during awaits.
    """
    from app.integrations import base as integration_base
    from app.integrations.arr import radarr
    from app.models import IntegrationStateEntry, SharedMutationAudit

    esc = Escalation(
        user_id=viewer.id or 0,
        summary="Buffering on 4K stream",
        context_json="{}",
    )
    db.add(esc)
    db.commit()
    db.refresh(esc)
    owner_id = owner.id
    esc_id = esc.id
    db.close()
    assert app_engine.pool.checkedout() == 0

    monkeypatch.setattr(radarr, "base_url", "http://radarr.local")
    monkeypatch.setattr(radarr, "api_key", "secret")
    monkeypatch.setattr(integration_base, "_maintenance_flags", {})
    monkeypatch.setattr(integration_base, "_maintenance_loaded", False)

    # Trip radarr breaker so reset-breaker records a real prior state transition
    for _ in range(radarr.breaker.threshold):
        radarr.breaker.record_failure()
    assert radarr.breaker.state == "open"

    checkedout: dict[str, int] = {}
    audit_committed_before_probe: dict[str, bool] = {}

    async def fake_notify_escalation(user_id, status_val, escalation_id, reply=None):
        await asyncio.sleep(0.01)
        checkedout["web_push"] = app_engine.pool.checkedout()
        return 1

    probe_call_index = 0

    async def fake_radarr_probe():
        nonlocal probe_call_index
        probe_call_index += 1
        await asyncio.sleep(0.01)
        if probe_call_index == 1:
            checkedout["probe_reset_breaker"] = app_engine.pool.checkedout()
            with open_session() as check_s:
                row = check_s.exec(
                    select(SharedMutationAudit).where(
                        SharedMutationAudit.kind == "integration_breaker_reset"
                    )
                ).first()
                audit_committed_before_probe["reset_breaker"] = row is not None
        else:
            checkedout["probe_update_integration"] = app_engine.pool.checkedout()
            with open_session() as check_s:
                row = check_s.exec(
                    select(SharedMutationAudit).where(
                        SharedMutationAudit.kind == "integration_maintenance"
                    )
                ).first()
                state = check_s.get(IntegrationStateEntry, "radarr")
                audit_committed_before_probe["update_integration"] = (
                    row is not None and state is not None and state.maintenance is True
                )
        return {"ok": True, "configured": True, "latency_ms": 12}

    monkeypatch.setattr(push_module, "notify_escalation", fake_notify_escalation)
    monkeypatch.setattr(radarr, "probe", fake_radarr_probe)

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(
        transport=transport,
        base_url="http://testserver",
        cookies={COOKIE_NAME: issue_session(owner_id)},
    ) as client:
        # 1. PATCH /api/admin/escalations/{escalation_id}
        r_esc = await client.patch(
            f"/api/admin/escalations/{esc_id}",
            json={"status": "resolved", "reply": "Fixed the transcoder"},
        )
        assert r_esc.status_code == 200, r_esc.text
        esc_body = r_esc.json()
        assert esc_body["status"] == "updated"
        assert esc_body["admin_reply"] == "Fixed the transcoder"
        assert esc_body["replied_at"] is not None
        assert app_engine.pool.checkedout() == 0

        # 2. POST /api/admin/integrations/{service}/reset-breaker
        r_reset = await client.post("/api/admin/integrations/radarr/reset-breaker")
        assert r_reset.status_code == 200, r_reset.text
        reset_body = r_reset.json()
        assert reset_body["ok"] is True
        assert reset_body["service"] == "radarr"
        assert reset_body["previous_state"] == "open"
        assert reset_body["status"]["ok"] is True
        assert app_engine.pool.checkedout() == 0

        # 3. PATCH /api/admin/integrations/{service}
        r_maint = await client.patch(
            "/api/admin/integrations/radarr",
            json={"maintenance": True},
        )
        assert r_maint.status_code == 200, r_maint.text
        maint_body = r_maint.json()
        assert maint_body["ok"] is True
        assert maint_body["service"] == "radarr"
        assert maint_body["maintenance"] is True
        assert maint_body["status"]["ok"] is True
        assert app_engine.pool.checkedout() == 0

    assert checkedout == {
        "web_push": 0,
        "probe_reset_breaker": 0,
        "probe_update_integration": 0,
    }
    assert audit_committed_before_probe == {
        "reset_breaker": True,
        "update_integration": True,
    }

    with open_session() as s:
        updated_esc = s.get(Escalation, esc_id)
        assert updated_esc is not None
        assert updated_esc.admin_reply == "Fixed the transcoder"


@pytest.mark.asyncio
async def test_twenty_concurrent_requests_to_refactored_routes_do_not_exhaust_sqlite_pool(
    viewer, db, monkeypatch
):
    """20 simultaneous requests to newly refactored routes awaiting slow upstreams
    must hold 0 QueuePool connections during awaits and never exhaust the 15-slot pool.
    """
    from app.integrations.plex_discover import plex_discover
    from app.routers import requests as requests_router
    from app.security import encrypt_token

    viewer.plex_token_encrypted = encrypt_token("conc-ref-plex-tok")
    viewer.pulsarr_user_id = "p-conc-ref-1"
    viewer.tautulli_user_id = "taut-conc-ref-1"
    db.add(viewer)
    db.commit()
    viewer_id = viewer.id
    db.close()
    assert app_engine.pool.checkedout() == 0

    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr.local")
    monkeypatch.setattr(pulsarr, "api_key", "secret")
    monkeypatch.setattr(tautulli, "base_url", "http://tautulli.local")
    monkeypatch.setattr(tautulli, "api_key", "secret")

    concurrency = 20

    # 1. 20 concurrent POST /api/requests/create
    create_entered = 0
    create_all_entered = asyncio.Event()
    create_checkedout: list[int] = []

    async def slow_add_watchlist(rk: str, tok: str):
        nonlocal create_entered
        create_entered += 1
        if create_entered == concurrency:
            create_all_entered.set()
        await asyncio.wait_for(create_all_entered.wait(), timeout=3.0)
        create_checkedout.append(app_engine.pool.checkedout())
        await asyncio.sleep(0.3)

    async def fast_not_complete(**kwargs) -> bool:
        return False

    async def fast_quota(pid: str):
        return {"movies": {"remaining": 5, "limit": 10}}

    monkeypatch.setattr(plex_discover, "add_to_watchlist", slow_add_watchlist)
    monkeypatch.setattr(requests_router, "is_media_complete_on_server", fast_not_complete)
    monkeypatch.setattr(pulsarr, "get_user_limit_summary", fast_quota)

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(
        transport=transport,
        base_url="http://testserver",
        cookies={COOKIE_NAME: issue_session(viewer_id)},
    ) as client:
        t0 = time.perf_counter()
        create_responses = await asyncio.gather(
            *(
                client.post(
                    "/api/requests/create",
                    json={
                        "rating_key": f"rk-conc-create-{i}",
                        "title": f"Concurrent Movie {i}",
                        "media_type": "movie",
                    },
                )
                for i in range(concurrency)
            )
        )
        create_elapsed = time.perf_counter() - t0

    assert len(create_responses) == concurrency
    assert all(r.status_code == 200 for r in create_responses)
    assert create_checkedout == [0] * concurrency
    assert create_elapsed < 2.5, (
        f"20 concurrent /api/requests/create took {create_elapsed:.2f}s"
    )
    assert app_engine.pool.checkedout() == 0

    # 2. 20 concurrent GET /api/chat/escalation-preview
    prev_entered = 0
    prev_all_entered = asyncio.Event()
    prev_checkedout: list[int] = []

    async def slow_activity():
        nonlocal prev_entered
        prev_entered += 1
        if prev_entered == concurrency:
            prev_all_entered.set()
        await asyncio.wait_for(prev_all_entered.wait(), timeout=3.0)
        prev_checkedout.append(app_engine.pool.checkedout())
        await asyncio.sleep(0.3)
        return {"stream_count": 0, "total_bandwidth": 0, "sessions": []}

    monkeypatch.setattr(tautulli, "get_activity", slow_activity)

    async with httpx.AsyncClient(
        transport=transport,
        base_url="http://testserver",
        cookies={COOKIE_NAME: issue_session(viewer_id)},
    ) as client:
        t1 = time.perf_counter()
        prev_responses = await asyncio.gather(
            *(client.get("/api/chat/escalation-preview") for _ in range(concurrency))
        )
        prev_elapsed = time.perf_counter() - t1

    assert len(prev_responses) == concurrency
    assert all(r.status_code == 200 for r in prev_responses)
    assert prev_checkedout == [0] * concurrency
    assert prev_elapsed < 2.5, (
        f"20 concurrent /api/chat/escalation-preview took {prev_elapsed:.2f}s"
    )
    assert app_engine.pool.checkedout() == 0


def test_shared_session_read_tools_membership():
    """SHARED_SESSION_READ_TOOLS contains only read tools that may touch ctx.session."""
    from app.agent.tools import WRITE_TOOLS

    assert loop_module.SHARED_SESSION_READ_TOOLS == frozenset(
        {
            "check_media",
            "get_my_requests",
            "get_playback_logs",
            "admin_get_server_health",
            "admin_get_escalations",
        }
    )
    assert "check_subtitles" not in loop_module.SHARED_SESSION_READ_TOOLS
    assert "admin_get_all_quotas" not in loop_module.SHARED_SESSION_READ_TOOLS
    assert loop_module.SHARED_SESSION_READ_TOOLS.isdisjoint(WRITE_TOOLS)
    assert not hasattr(loop_module, "SESSION_TOUCHING_TOOLS")


@pytest.mark.asyncio
async def test_read_tools_run_concurrently_when_ctx_session_is_none(
    viewer, db, monkeypatch
):
    """With ctx.session=None, check_media, check_subtitles, and get_my_requests overlap in asyncio.gather."""
    viewer_id = viewer.id
    db.commit()
    db.close()

    with Session(app_engine, expire_on_commit=False) as s:
        detached_user = s.get(User, viewer_id)
    assert detached_user is not None

    entered: set[str] = set()
    all_entered = asyncio.Event()

    async def _barrier_tool(name: str, payload: dict) -> dict:
        entered.add(name)
        if len(entered) == 3:
            all_entered.set()
        await asyncio.wait_for(all_entered.wait(), timeout=2.0)
        return payload

    async def fake_check_media(ctx: ToolContext, title: str):
        return await _barrier_tool("check_media", {"tool": "check_media", "title": title})

    async def fake_check_subtitles(ctx: ToolContext, title: str):
        return await _barrier_tool(
            "check_subtitles", {"tool": "check_subtitles", "title": title}
        )

    async def fake_get_my_requests(ctx: ToolContext):
        return await _barrier_tool("get_my_requests", {"tool": "get_my_requests"})

    monkeypatch.setitem(loop_module.READ_HANDLERS, "check_media", fake_check_media)
    monkeypatch.setitem(loop_module.READ_HANDLERS, "check_subtitles", fake_check_subtitles)
    monkeypatch.setitem(loop_module.READ_HANDLERS, "get_my_requests", fake_get_my_requests)

    received_results: list[dict] = []
    round_num = 0

    async def fake_stream(**kwargs):
        nonlocal round_num
        round_num += 1
        if round_num == 1:
            yield Event(
                kind="complete",
                result=InteractionResult(
                    interaction_id="int_par_1",
                    status="requires_action",
                    function_calls=[
                        FunctionCall(
                            id="call_1",
                            name="check_media",
                            arguments={"title": "Dune"},
                        ),
                        FunctionCall(
                            id="call_2",
                            name="check_subtitles",
                            arguments={"title": "Dune"},
                        ),
                        FunctionCall(
                            id="call_3",
                            name="get_my_requests",
                            arguments={},
                        ),
                    ],
                ),
            )
        else:
            received_results.extend(kwargs.get("user_input") or [])
            yield Event(kind="text", text="All three checks completed.")
            yield Event(
                kind="complete",
                result=InteractionResult(
                    interaction_id="int_par_2",
                    status="completed",
                ),
            )

    monkeypatch.setattr(gemini, "stream", fake_stream)

    ctx = ToolContext(user=detached_user, session=None)
    events = [ev async for ev in run_turn(ctx, None, "Check Dune, Greek subs, and my requests")]

    assert events[-1]["type"] == "done"
    assert entered == {"check_media", "check_subtitles", "get_my_requests"}
    assert [r["call_id"] for r in received_results] == ["call_1", "call_2", "call_3"]
    assert [r["name"] for r in received_results] == [
        "check_media",
        "check_subtitles",
        "get_my_requests",
    ]
    assert app_engine.pool.checkedout() == 0


@pytest.mark.asyncio
async def test_admin_read_tools_run_concurrently_when_ctx_session_is_none(
    owner, db, monkeypatch
):
    """With ctx.session=None, admin health, quotas, and escalations run concurrently."""
    owner_id = owner.id
    db.commit()
    db.close()

    with Session(app_engine, expire_on_commit=False) as s:
        detached_owner = s.get(User, owner_id)
    assert detached_owner is not None

    entered: set[str] = set()
    all_entered = asyncio.Event()

    async def _barrier_admin(name: str) -> dict:
        entered.add(name)
        if len(entered) == 3:
            all_entered.set()
        await asyncio.wait_for(all_entered.wait(), timeout=2.0)
        return {"tool": name, "ok": True}

    async def fake_health(ctx: ToolContext):
        return await _barrier_admin("admin_get_server_health")

    async def fake_quotas(ctx: ToolContext):
        return await _barrier_admin("admin_get_all_quotas")

    async def fake_escalations(ctx: ToolContext):
        return await _barrier_admin("admin_get_escalations")

    monkeypatch.setitem(loop_module.READ_HANDLERS, "admin_get_server_health", fake_health)
    monkeypatch.setitem(loop_module.READ_HANDLERS, "admin_get_all_quotas", fake_quotas)
    monkeypatch.setitem(
        loop_module.READ_HANDLERS, "admin_get_escalations", fake_escalations
    )

    received_results: list[dict] = []
    round_num = 0

    async def fake_stream(**kwargs):
        nonlocal round_num
        round_num += 1
        if round_num == 1:
            yield Event(
                kind="complete",
                result=InteractionResult(
                    interaction_id="int_adm_par_1",
                    status="requires_action",
                    function_calls=[
                        FunctionCall(
                            id="adm_1",
                            name="admin_get_server_health",
                            arguments={},
                        ),
                        FunctionCall(
                            id="adm_2",
                            name="admin_get_all_quotas",
                            arguments={},
                        ),
                        FunctionCall(
                            id="adm_3",
                            name="admin_get_escalations",
                            arguments={},
                        ),
                    ],
                ),
            )
        else:
            received_results.extend(kwargs.get("user_input") or [])
            yield Event(kind="text", text="Server status summary.")
            yield Event(
                kind="complete",
                result=InteractionResult(
                    interaction_id="int_adm_par_2",
                    status="completed",
                ),
            )

    monkeypatch.setattr(gemini, "stream", fake_stream)

    ctx = ToolContext(user=detached_owner, session=None)
    events = [ev async for ev in run_turn(ctx, None, "Give me full server status")]

    assert events[-1]["type"] == "done"
    assert entered == {
        "admin_get_server_health",
        "admin_get_all_quotas",
        "admin_get_escalations",
    }
    assert [r["call_id"] for r in received_results] == ["adm_1", "adm_2", "adm_3"]
    assert app_engine.pool.checkedout() == 0


@pytest.mark.asyncio
async def test_shared_session_reads_serialize_while_non_session_reads_stay_parallel(
    owner, db, monkeypatch
):
    """When ctx.session is live, SHARED_SESSION_READ_TOOLS serialize while check_subtitles and admin_get_all_quotas overlap."""
    parallel_entered: set[str] = set()
    parallel_both_entered = asyncio.Event()
    timeline: list[str] = []
    serial_in_flight = 0
    max_serial_in_flight = 0

    async def fake_check_subtitles(ctx: ToolContext, title: str):
        timeline.append("start:check_subtitles")
        parallel_entered.add("check_subtitles")
        if len(parallel_entered) == 2:
            parallel_both_entered.set()
        await asyncio.wait_for(parallel_both_entered.wait(), timeout=2.0)
        timeline.append("end:check_subtitles")
        return {"tool": "check_subtitles", "title": title}

    async def fake_admin_quotas(ctx: ToolContext):
        timeline.append("start:admin_get_all_quotas")
        parallel_entered.add("admin_get_all_quotas")
        if len(parallel_entered) == 2:
            parallel_both_entered.set()
        await asyncio.wait_for(parallel_both_entered.wait(), timeout=2.0)
        timeline.append("end:admin_get_all_quotas")
        return {"tool": "admin_get_all_quotas"}

    async def fake_check_media(ctx: ToolContext, title: str):
        nonlocal serial_in_flight, max_serial_in_flight
        serial_in_flight += 1
        max_serial_in_flight = max(max_serial_in_flight, serial_in_flight)
        timeline.append("start:check_media")
        try:
            await asyncio.sleep(0.02)
            return {"tool": "check_media", "title": title}
        finally:
            timeline.append("end:check_media")
            serial_in_flight -= 1

    async def fake_get_my_requests(ctx: ToolContext):
        nonlocal serial_in_flight, max_serial_in_flight
        serial_in_flight += 1
        max_serial_in_flight = max(max_serial_in_flight, serial_in_flight)
        timeline.append("start:get_my_requests")
        try:
            await asyncio.sleep(0.02)
            return {"tool": "get_my_requests"}
        finally:
            timeline.append("end:get_my_requests")
            serial_in_flight -= 1

    monkeypatch.setitem(loop_module.READ_HANDLERS, "check_subtitles", fake_check_subtitles)
    monkeypatch.setitem(
        loop_module.READ_HANDLERS, "admin_get_all_quotas", fake_admin_quotas
    )
    monkeypatch.setitem(loop_module.READ_HANDLERS, "check_media", fake_check_media)
    monkeypatch.setitem(loop_module.READ_HANDLERS, "get_my_requests", fake_get_my_requests)

    received_results: list[dict] = []
    round_num = 0

    async def fake_stream(**kwargs):
        nonlocal round_num
        round_num += 1
        if round_num == 1:
            yield Event(
                kind="complete",
                result=InteractionResult(
                    interaction_id="int_ser_1",
                    status="requires_action",
                    function_calls=[
                        FunctionCall(
                            id="s_1",
                            name="check_media",
                            arguments={"title": "Dune"},
                        ),
                        FunctionCall(
                            id="s_2",
                            name="check_subtitles",
                            arguments={"title": "Dune"},
                        ),
                        FunctionCall(
                            id="s_3",
                            name="get_my_requests",
                            arguments={},
                        ),
                        FunctionCall(
                            id="s_4",
                            name="admin_get_all_quotas",
                            arguments={},
                        ),
                    ],
                ),
            )
        else:
            received_results.extend(kwargs.get("user_input") or [])
            yield Event(kind="text", text="Done.")
            yield Event(
                kind="complete",
                result=InteractionResult(
                    interaction_id="int_ser_2",
                    status="completed",
                ),
            )

    monkeypatch.setattr(gemini, "stream", fake_stream)

    ctx = ToolContext(user=owner, session=db)
    events = [ev async for ev in run_turn(ctx, None, "Check everything")]

    assert events[-1]["type"] == "done"
    assert parallel_entered == {"check_subtitles", "admin_get_all_quotas"}
    assert max_serial_in_flight == 1
    # Both non-session parallel tools finish before any shared-session serial tool begins.
    assert timeline.index("end:check_subtitles") < timeline.index("start:check_media")
    assert timeline.index("end:admin_get_all_quotas") < timeline.index("start:check_media")
    # Shared-session read tools execute strictly one after the other.
    assert timeline.index("end:check_media") < timeline.index("start:get_my_requests")
    # Output order sent back to Gemini matches the original function_calls order.
    assert [r["call_id"] for r in received_results] == ["s_1", "s_2", "s_3", "s_4"]
    assert [r["name"] for r in received_results] == [
        "check_media",
        "check_subtitles",
        "get_my_requests",
        "admin_get_all_quotas",
    ]


@pytest.mark.asyncio
async def test_mixed_read_and_write_tools_run_reads_in_parallel_then_writes_serially(
    viewer, db, monkeypatch
):
    """When a turn mixes read tools with WRITE_TOOLS, parallel reads finish first and writes serialize afterwards."""
    viewer_id = viewer.id
    db.commit()
    db.close()

    with Session(app_engine, expire_on_commit=False) as s:
        detached_user = s.get(User, viewer_id)
    assert detached_user is not None

    read_entered: set[str] = set()
    reads_both_entered = asyncio.Event()
    timeline: list[str] = []
    write_in_flight = 0
    max_write_in_flight = 0

    async def fake_check_media(ctx: ToolContext, title: str):
        timeline.append("start:check_media")
        read_entered.add("check_media")
        if len(read_entered) == 2:
            reads_both_entered.set()
        await asyncio.wait_for(reads_both_entered.wait(), timeout=2.0)
        timeline.append("end:check_media")
        return {"tool": "check_media", "title": title}

    async def fake_check_subtitles(ctx: ToolContext, title: str):
        timeline.append("start:check_subtitles")
        read_entered.add("check_subtitles")
        if len(read_entered) == 2:
            reads_both_entered.set()
        await asyncio.wait_for(reads_both_entered.wait(), timeout=2.0)
        timeline.append("end:check_subtitles")
        return {"tool": "check_subtitles", "title": title}

    async def fake_prepare_contact_owner(ctx: ToolContext, summary: str):
        nonlocal write_in_flight, max_write_in_flight
        write_in_flight += 1
        max_write_in_flight = max(max_write_in_flight, write_in_flight)
        timeline.append("start:contact_owner")
        try:
            await asyncio.sleep(0.02)
            return {
                "confirmation": {
                    "kind": "contact_owner",
                    "summary": summary,
                    "severity": "ok",
                    "diagnostics": {},
                    "transcript": None,
                },
                "confirm_button_label": "Send",
            }
        finally:
            timeline.append("end:contact_owner")
            write_in_flight -= 1

    async def fake_prepare_request_media(ctx: ToolContext, title: str):
        nonlocal write_in_flight, max_write_in_flight
        write_in_flight += 1
        max_write_in_flight = max(max_write_in_flight, write_in_flight)
        timeline.append("start:request_media")
        try:
            await asyncio.sleep(0.02)
            return {"status": "prepared", "title": title}
        finally:
            timeline.append("end:request_media")
            write_in_flight -= 1

    monkeypatch.setitem(loop_module.READ_HANDLERS, "check_media", fake_check_media)
    monkeypatch.setitem(loop_module.READ_HANDLERS, "check_subtitles", fake_check_subtitles)
    monkeypatch.setitem(
        loop_module.PREPARE_HANDLERS, "contact_owner", fake_prepare_contact_owner
    )
    monkeypatch.setitem(
        loop_module.PREPARE_HANDLERS, "request_media", fake_prepare_request_media
    )

    received_results: list[dict] = []
    round_num = 0

    async def fake_stream(**kwargs):
        nonlocal round_num
        round_num += 1
        if round_num == 1:
            yield Event(
                kind="complete",
                result=InteractionResult(
                    interaction_id="int_mix_1",
                    status="requires_action",
                    function_calls=[
                        FunctionCall(
                            id="m_1",
                            name="contact_owner",
                            arguments={"summary": "Need help"},
                        ),
                        FunctionCall(
                            id="m_2",
                            name="check_media",
                            arguments={"title": "Dune"},
                        ),
                        FunctionCall(
                            id="m_3",
                            name="check_subtitles",
                            arguments={"title": "Dune"},
                        ),
                        FunctionCall(
                            id="m_4",
                            name="request_media",
                            arguments={"title": "Dune"},
                        ),
                    ],
                ),
            )
        else:
            received_results.extend(kwargs.get("user_input") or [])
            yield Event(kind="text", text="Please confirm below.")
            yield Event(
                kind="complete",
                result=InteractionResult(
                    interaction_id="int_mix_2",
                    status="completed",
                ),
            )

    monkeypatch.setattr(gemini, "stream", fake_stream)

    ctx = ToolContext(user=detached_user, session=None)
    events = [ev async for ev in run_turn(ctx, None, "Check Dune and notify owner")]

    assert events[-1]["type"] == "done"
    assert any(ev["type"] == "confirmation" for ev in events)
    assert read_entered == {"check_media", "check_subtitles"}
    assert max_write_in_flight == 1
    # Parallel read tools complete before either write-prep tool starts.
    assert timeline.index("end:check_media") < timeline.index("start:contact_owner")
    assert timeline.index("end:check_subtitles") < timeline.index("start:contact_owner")
    # Write-prep tools run serially in order.
    assert timeline.index("end:contact_owner") < timeline.index("start:request_media")
    # Original call order is preserved in tool results sent back to Gemini.
    assert [r["call_id"] for r in received_results] == ["m_1", "m_2", "m_3", "m_4"]
    assert [r["name"] for r in received_results] == [
        "contact_owner",
        "check_media",
        "check_subtitles",
        "request_media",
    ]
    assert app_engine.pool.checkedout() == 0


