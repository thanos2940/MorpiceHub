"""Regression tests for short-lived SQLite session scoping and WAL concurrency."""

from __future__ import annotations

import asyncio
import json
import time
from pathlib import Path

import httpx
import pytest
from sqlalchemy import event
from sqlalchemy.engine import Engine
from sqlmodel import Session, SQLModel, col, create_engine, select

from app.agent import loop as loop_module
from app.agent.gemini import Event, FunctionCall, InteractionResult, gemini
from app.agent.handlers import ToolContext
from app.agent.loop import run_turn
from app.config import settings
from app.db import engine as app_engine
from app.integrations.pulsarr import ensure_pulsarr_user_id, pulsarr
from app.integrations.tautulli import tautulli
from app.main import app
from app.models import (
    Conversation,
    Message,
    MessageRole,
    RateLimitEvent,
    Role,
    User,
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
