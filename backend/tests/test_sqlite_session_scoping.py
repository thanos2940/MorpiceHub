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


@pytest.mark.asyncio
async def test_prepare_escalation_holds_zero_checkedout_pool_connections_during_tautulli_awaits(
    viewer, db, monkeypatch
):
    """POST /api/chat/prepare-escalation must hold 0 QueuePool connections during Tautulli awaits."""
    viewer.tautulli_user_id = "42"
    viewer.locale = "en"
    db.add(viewer)
    db.commit()
    viewer_id = viewer.id
    db.close()
    assert app_engine.pool.checkedout() == 0

    monkeypatch.setattr(tautulli, "base_url", "http://tautulli.local")
    monkeypatch.setattr(tautulli, "api_key", "test-key")

    checkedout_samples: dict[str, int] = {}

    async def slow_get_user_sessions(user_id: str):
        await asyncio.sleep(0.02)
        checkedout_samples["get_user_sessions"] = app_engine.pool.checkedout()
        return [{"title": "Dune", "diagnosis": {"severity": "degraded"}}]

    async def slow_get_server_load():
        await asyncio.sleep(0.02)
        checkedout_samples["get_server_load"] = app_engine.pool.checkedout()
        return {"stream_count": 3}

    monkeypatch.setattr(tautulli, "get_user_sessions", slow_get_user_sessions)
    monkeypatch.setattr(tautulli, "get_server_load", slow_get_server_load)

    cookie = issue_session(viewer_id)
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(
        transport=transport,
        base_url="http://testserver",
        cookies={COOKIE_NAME: cookie},
    ) as client:
        resp = await client.post(
            "/api/chat/prepare-escalation",
            json={"summary": "Playback keeps buffering on Apple TV"},
        )

    assert resp.status_code == 200
    body = resp.json()
    assert body["kind"] == "contact_owner"
    assert body["token"]
    assert body["conversation_id"] is not None
    assert checkedout_samples == {
        "get_user_sessions": 0,
        "get_server_load": 0,
    }
    assert app_engine.pool.checkedout() == 0

    with Session(app_engine, expire_on_commit=False) as s:
        conv = s.get(Conversation, body["conversation_id"])
        assert conv is not None
        assert conv.title == "Playback keeps buffering on Apple TV"
        msgs = s.exec(
            select(Message).where(Message.conversation_id == conv.id)
        ).all()
        assert len(msgs) == 1
        assert msgs[0].confirmations_json is not None
        entries = json.loads(msgs[0].confirmations_json)
        assert entries[0]["token"] == body["token"]


@pytest.mark.asyncio
async def test_confirm_contact_owner_holds_zero_checkedout_pool_connections_during_discord_and_push_awaits(
    viewer, db, monkeypatch
):
    """POST /api/chat/confirm for contact_owner holds 0 pool connections during Discord and push awaits."""
    from app import push
    from app.integrations.discord import discord
    from app.models import Escalation

    viewer.locale = "en"
    db.add(viewer)
    conv = Conversation(user_id=viewer.id or 0, title="Escalation test")
    db.add(conv)
    db.commit()
    db.refresh(conv)
    viewer_id = viewer.id
    conv_id = conv.id

    token = loop_module.pending.add(
        viewer_id or 0,
        conv_id or 0,
        {
            "kind": "contact_owner",
            "summary": "4K stream stutters",
            "severity": "problem",
            "diagnostics": {"stream_count": 2},
            "transcript": "user: 4K stream stutters",
        },
    )
    db.add(
        Message(
            conversation_id=conv_id or 0,
            role=MessageRole.ASSISTANT,
            content="",
            confirmations_json=json.dumps(
                [{"token": token, "kind": "contact_owner", "state": "pending"}]
            ),
        )
    )
    db.commit()
    db.close()
    assert app_engine.pool.checkedout() == 0

    monkeypatch.setattr(discord, "webhook_url", "https://discord.local/webhook")
    checkedout_samples: dict[str, int] = {}

    async def slow_send_escalation(**kwargs):
        await asyncio.sleep(0.02)
        checkedout_samples["discord_send_escalation"] = app_engine.pool.checkedout()

    async def slow_notify_admins(**kwargs):
        await asyncio.sleep(0.02)
        checkedout_samples["push_notify_admins"] = app_engine.pool.checkedout()

    monkeypatch.setattr(discord, "send_escalation", slow_send_escalation)
    monkeypatch.setattr(push, "notify_admins", slow_notify_admins)

    cookie = issue_session(viewer_id)
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(
        transport=transport,
        base_url="http://testserver",
        cookies={COOKIE_NAME: cookie},
    ) as client:
        resp = await client.post("/api/chat/confirm", json={"token": token})

    assert resp.status_code == 200
    assert resp.json()["ok"] is True
    assert checkedout_samples == {
        "discord_send_escalation": 0,
        "push_notify_admins": 0,
    }
    assert app_engine.pool.checkedout() == 0

    with Session(app_engine, expire_on_commit=False) as s:
        escs = s.exec(select(Escalation).where(Escalation.user_id == viewer_id)).all()
        assert len(escs) == 1
        assert escs[0].summary == "4K stream stutters"
        msgs = s.exec(
            select(Message)
            .where(Message.conversation_id == conv_id)
            .order_by(col(Message.id).asc())
        ).all()
        assert len(msgs) == 2
        assert json.loads(msgs[0].confirmations_json or "[]")[0]["state"] == "resolved"


@pytest.mark.asyncio
async def test_confirm_watchlist_actions_hold_zero_checkedout_pool_connections_during_plex_and_pulsarr_awaits(
    viewer, db, monkeypatch
):
    """POST /api/chat/confirm for request_media and remove_from_watchlist holds 0 pool connections."""
    from app.integrations.plex_discover import plex_discover
    from app.models import RequestAudit
    from app.security import encrypt_token

    viewer.locale = "en"
    viewer.plex_token_encrypted = encrypt_token("plex-user-token")
    viewer.pulsarr_user_id = "p-42"
    db.add(viewer)
    conv = Conversation(user_id=viewer.id or 0, title="Watchlist test")
    db.add(conv)
    db.commit()
    db.refresh(conv)
    viewer_id = viewer.id
    conv_id = conv.id
    db.close()
    assert app_engine.pool.checkedout() == 0

    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr.local")
    monkeypatch.setattr(pulsarr, "api_key", "test-key")

    checkedout_samples: dict[str, int] = {}

    async def slow_add_to_watchlist(rating_key: str, plex_token: str):
        await asyncio.sleep(0.02)
        checkedout_samples["plex_add_to_watchlist"] = app_engine.pool.checkedout()

    async def slow_get_limit_summary(pid: str):
        await asyncio.sleep(0.02)
        checkedout_samples["pulsarr_limit_summary"] = app_engine.pool.checkedout()
        return {"movies": {"used": 1, "limit": 5, "limited": False}}

    async def slow_remove_from_watchlist(rating_key: str, plex_token: str):
        await asyncio.sleep(0.02)
        checkedout_samples["plex_remove_from_watchlist"] = app_engine.pool.checkedout()

    monkeypatch.setattr(plex_discover, "add_to_watchlist", slow_add_to_watchlist)
    monkeypatch.setattr(pulsarr, "get_user_limit_summary", slow_get_limit_summary)
    monkeypatch.setattr(plex_discover, "remove_from_watchlist", slow_remove_from_watchlist)

    add_token = loop_module.pending.add(
        viewer_id or 0,
        conv_id or 0,
        {
            "kind": "request_media",
            "candidates": [
                {
                    "rating_key": "rk-dune-2",
                    "title": "Dune: Part Two",
                    "media_type": "movie",
                    "year": 2024,
                }
            ],
        },
    )
    remove_token = loop_module.pending.add(
        viewer_id or 0,
        conv_id or 0,
        {
            "kind": "remove_from_watchlist",
            "rating_key": "rk-dune-2",
            "title": "Dune: Part Two",
        },
    )

    cookie = issue_session(viewer_id)
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(
        transport=transport,
        base_url="http://testserver",
        cookies={COOKIE_NAME: cookie},
    ) as client:
        add_resp = await client.post("/api/chat/confirm", json={"token": add_token})
        remove_resp = await client.post("/api/chat/confirm", json={"token": remove_token})

    assert add_resp.status_code == 200
    assert add_resp.json()["ok"] is True
    assert remove_resp.status_code == 200
    assert remove_resp.json()["ok"] is True
    assert checkedout_samples == {
        "plex_add_to_watchlist": 0,
        "pulsarr_limit_summary": 0,
        "plex_remove_from_watchlist": 0,
    }
    assert app_engine.pool.checkedout() == 0

    with Session(app_engine, expire_on_commit=False) as s:
        audits = s.exec(
            select(RequestAudit).where(RequestAudit.external_id == "rk-dune-2")
        ).all()
        assert len(audits) == 1
        assert audits[0].result == "cancelled"


@pytest.mark.asyncio
async def test_confirm_subtitle_actions_hold_zero_checkedout_pool_connections_during_omnisub_awaits(
    viewer, db, monkeypatch
):
    """POST /api/chat/confirm for request_subtitles (single & show) and fix_subtitle_timing holds 0 pool connections."""
    from app import subtitles
    from app.integrations.omnisub import omnisub
    from app.models import SharedMutationAudit, SubtitleRequest

    viewer.locale = "en"
    db.add(viewer)
    conv = Conversation(user_id=viewer.id or 0, title="Subtitles test")
    db.add(conv)
    db.commit()
    db.refresh(conv)
    viewer_id = viewer.id
    conv_id = conv.id
    db.close()
    assert app_engine.pool.checkedout() == 0

    monkeypatch.setattr(omnisub, "base_url", "http://omnisub.local")
    monkeypatch.setattr(omnisub, "api_key", "omni-key")

    checkedout_samples: dict[str, int] = {}

    async def slow_request_subtitles(body: dict):
        await asyncio.sleep(0.02)
        is_show = body.get("media_type") in ("show", "series")
        key = "omnisub_request_show" if is_show else "omnisub_request_movie"
        checkedout_samples[key] = app_engine.pool.checkedout()
        return {
            "id": f"omni-{body.get('media_type')}-{body.get('season') or 0}",
            "status": "queued",
            "title": body.get("title") or "Title",
            "language": "el",
            "episodes": [],
            "summary": {"queued": 1},
        }

    async def slow_show_plan(item: dict, retranslate: bool):
        await asyncio.sleep(0.02)
        checkedout_samples["omnisub_show_plan"] = app_engine.pool.checkedout()
        return [{"season": 1, "downloaded": 6, "missing": 6, "episodes": 6}]

    async def slow_shift_timing(item, season, episode, offset_ms):
        await asyncio.sleep(0.02)
        checkedout_samples["omnisub_shift_timing"] = app_engine.pool.checkedout()
        return {"ok": True}

    monkeypatch.setattr(omnisub, "request_subtitles", slow_request_subtitles)
    monkeypatch.setattr(subtitles, "show_plan", slow_show_plan)
    monkeypatch.setattr(subtitles, "shift_timing", slow_shift_timing)

    movie_token = loop_module.pending.add(
        viewer_id or 0,
        conv_id or 0,
        {
            "kind": "request_subtitles",
            "item": {"media_type": "movie", "title": "Arrival", "year": 2016, "tmdb_id": 329865},
            "retranslate": False,
        },
    )
    show_token = loop_module.pending.add(
        viewer_id or 0,
        conv_id or 0,
        {
            "kind": "request_subtitles",
            "item": {"media_type": "show", "title": "Severance", "year": 2022, "tvdb_id": 371980},
            "whole_show": True,
            "retranslate": False,
        },
    )
    timing_token = loop_module.pending.add(
        viewer_id or 0,
        conv_id or 0,
        {
            "kind": "fix_subtitle_timing",
            "item": {"media_type": "show", "title": "Severance", "year": 2022, "tvdb_id": 371980},
            "season": 1,
            "episode": 2,
            "direction": "early",
            "amount_ms": 500,
        },
    )

    cookie = issue_session(viewer_id)
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(
        transport=transport,
        base_url="http://testserver",
        cookies={COOKIE_NAME: cookie},
    ) as client:
        r_movie = await client.post("/api/chat/confirm", json={"token": movie_token})
        r_show = await client.post("/api/chat/confirm", json={"token": show_token})
        r_timing = await client.post("/api/chat/confirm", json={"token": timing_token})

    assert r_movie.status_code == 200 and r_movie.json()["ok"] is True
    assert r_show.status_code == 200 and r_show.json()["ok"] is True
    assert r_timing.status_code == 200 and r_timing.json()["ok"] is True
    assert checkedout_samples == {
        "omnisub_request_movie": 0,
        "omnisub_show_plan": 0,
        "omnisub_request_show": 0,
        "omnisub_shift_timing": 0,
    }
    assert app_engine.pool.checkedout() == 0

    with Session(app_engine, expire_on_commit=False) as s:
        sub_rows = s.exec(select(SubtitleRequest)).all()
        assert len(sub_rows) == 2
        audits = s.exec(
            select(SharedMutationAudit).where(SharedMutationAudit.kind == "subtitle_timing")
        ).all()
        assert len(audits) == 1
        assert audits[0].title == "Severance"


@pytest.mark.asyncio
async def test_confirm_rescue_and_admin_actions_hold_zero_checkedout_pool_connections(
    viewer, db, monkeypatch
):
    """POST /api/chat/confirm for rescue, admin_reply_escalation, and admin_revert_subtitle_timing holds 0 connections."""
    from app import push, subtitles
    from app.integrations.maintainerr import maintainerr
    from app.integrations.omnisub import omnisub
    from app.models import Escalation, EscalationStatus, SharedMutationAudit

    admin_user = User(
        plex_uuid="admin-pool-uuid",
        plex_user_id="100",
        username="pool_admin",
        role=Role.ADMIN,
        locale="en",
    )
    db.add(admin_user)
    db.commit()
    db.refresh(admin_user)
    admin_id = admin_user.id

    conv = Conversation(user_id=admin_id or 0, title="Admin actions")
    db.add(conv)
    esc = Escalation(user_id=viewer.id or 0, summary="Need help")
    db.add(esc)
    timing_audit = SharedMutationAudit(
        user_id=viewer.id or 0,
        kind="subtitle_timing",
        title="Dune",
        media_type="movie",
        detail_json=json.dumps({"offset_ms": 400}),
        revert_data_json=json.dumps(
            {
                "offset_ms": 400,
                "item": {"media_type": "movie", "title": "Dune", "tmdb_id": 438631},
                "season": None,
                "episode": None,
            }
        ),
    )
    db.add(timing_audit)
    db.commit()
    db.refresh(conv)
    db.refresh(esc)
    db.refresh(timing_audit)
    conv_id = conv.id
    esc_id = esc.id
    audit_id = timing_audit.id
    db.close()
    assert app_engine.pool.checkedout() == 0

    monkeypatch.setattr(omnisub, "base_url", "http://omnisub.local")
    monkeypatch.setattr(omnisub, "api_key", "omni-key")

    checkedout_samples: dict[str, int] = {}

    async def slow_rescue_item(ms_id: str, coll_id: int):
        await asyncio.sleep(0.02)
        checkedout_samples["maintainerr_rescue"] = app_engine.pool.checkedout()

    async def slow_notify_escalation(user_id, status_val, escalation_id, reply=None):
        await asyncio.sleep(0.02)
        checkedout_samples["push_notify_escalation"] = app_engine.pool.checkedout()

    async def slow_shift_timing(item, season, episode, offset_ms):
        await asyncio.sleep(0.02)
        checkedout_samples["omnisub_revert_timing"] = app_engine.pool.checkedout()
        return {"ok": True}

    monkeypatch.setattr(maintainerr, "rescue_item", slow_rescue_item)
    monkeypatch.setattr(push, "notify_escalation", slow_notify_escalation)
    monkeypatch.setattr(subtitles, "shift_timing", slow_shift_timing)

    rescue_token = loop_module.pending.add(
        admin_id or 0,
        conv_id or 0,
        {
            "kind": "rescue_leaving_soon",
            "media_server_id": "ms-99",
            "collection_id": 7,
            "title": "Blade Runner 2049",
            "media_type": "movie",
        },
    )
    reply_token = loop_module.pending.add(
        admin_id or 0,
        conv_id or 0,
        {
            "kind": "admin_reply_escalation",
            "escalation_id": esc_id,
            "status": "resolved",
            "reply": "Fixed the transcode issue.",
        },
    )
    revert_token = loop_module.pending.add(
        admin_id or 0,
        conv_id or 0,
        {
            "kind": "admin_revert_subtitle_timing",
            "audit_id": audit_id,
            "title": "Dune",
            "media_type": "movie",
            "offset_ms": 400,
            "item": {"media_type": "movie", "title": "Dune", "tmdb_id": 438631},
        },
    )

    cookie = issue_session(admin_id)
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(
        transport=transport,
        base_url="http://testserver",
        cookies={COOKIE_NAME: cookie},
    ) as client:
        r_rescue = await client.post("/api/chat/confirm", json={"token": rescue_token})
        r_reply = await client.post("/api/chat/confirm", json={"token": reply_token})
        r_revert = await client.post("/api/chat/confirm", json={"token": revert_token})

    assert r_rescue.status_code == 200 and r_rescue.json()["ok"] is True
    assert r_reply.status_code == 200 and r_reply.json()["ok"] is True
    assert r_revert.status_code == 200 and r_revert.json()["ok"] is True
    assert checkedout_samples == {
        "maintainerr_rescue": 0,
        "push_notify_escalation": 0,
        "omnisub_revert_timing": 0,
    }
    assert app_engine.pool.checkedout() == 0

    with Session(app_engine, expire_on_commit=False) as s:
        rescue_audit = s.exec(
            select(SharedMutationAudit).where(SharedMutationAudit.kind == "maintainerr_rescue")
        ).first()
        assert rescue_audit is not None and rescue_audit.title == "Blade Runner 2049"

        updated_esc = s.get(Escalation, esc_id)
        assert updated_esc is not None
        assert updated_esc.status == EscalationStatus.RESOLVED
        assert updated_esc.admin_reply == "Fixed the transcode issue."

        reverted_audit = s.get(SharedMutationAudit, audit_id)
        assert reverted_audit is not None
        assert reverted_audit.reverted_at is not None
        assert reverted_audit.reverted_by_user_id == admin_id


@pytest.mark.asyncio
async def test_concurrent_chat_stream_proceeds_while_slow_confirm_awaits_http(
    viewer, db, monkeypatch
):
    """Concurrent POST /api/chat/stream completes with 0 pinned connections while confirm awaits HTTP."""
    from app import push
    from app.integrations.discord import discord

    viewer.locale = "en"
    db.add(viewer)
    conv = Conversation(user_id=viewer.id or 0, title="Concurrent test")
    db.add(conv)
    db.commit()
    db.refresh(conv)
    viewer_id = viewer.id
    conv_id = conv.id
    db.close()
    assert app_engine.pool.checkedout() == 0

    monkeypatch.setattr(discord, "webhook_url", "https://discord.local/webhook")
    confirm_in_http = asyncio.Event()
    release_confirm = asyncio.Event()

    async def slow_send_escalation(**kwargs):
        confirm_in_http.set()
        await asyncio.wait_for(release_confirm.wait(), timeout=5.0)

    async def noop_notify_admins(**kwargs):
        return None

    async def fake_stream(**kwargs):
        yield Event(kind="text", text="Stream stayed responsive.")
        yield Event(
            kind="complete",
            result=InteractionResult(
                interaction_id="int_concurrent_1",
                status="completed",
            ),
        )

    monkeypatch.setattr(discord, "send_escalation", slow_send_escalation)
    monkeypatch.setattr(push, "notify_admins", noop_notify_admins)
    monkeypatch.setattr(gemini, "stream", fake_stream)

    token = loop_module.pending.add(
        viewer_id or 0,
        conv_id or 0,
        {
            "kind": "contact_owner",
            "summary": "Slow upstream test",
            "severity": "ok",
            "diagnostics": {},
            "transcript": None,
        },
    )

    cookie = issue_session(viewer_id)
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(
        transport=transport,
        base_url="http://testserver",
        cookies={COOKIE_NAME: cookie},
    ) as client:
        confirm_task = asyncio.create_task(
            client.post("/api/chat/confirm", json={"token": token})
        )
        await asyncio.wait_for(confirm_in_http.wait(), timeout=3.0)
        assert app_engine.pool.checkedout() == 0

        stream_resp = await client.post(
            "/api/chat/stream",
            json={"message": "Hello while confirm is running"},
        )
        assert stream_resp.status_code == 200
        assert "Stream stayed responsive." in stream_resp.text
        assert app_engine.pool.checkedout() == 0

        release_confirm.set()
        confirm_resp = await asyncio.wait_for(confirm_task, timeout=5.0)
        assert confirm_resp.status_code == 200
        assert confirm_resp.json()["ok"] is True

    assert app_engine.pool.checkedout() == 0

