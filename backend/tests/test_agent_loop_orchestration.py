"""Orchestration tests for backend/app/agent/loop.py."""

from __future__ import annotations

import asyncio
from datetime import timedelta

import pytest
from sqlmodel import Session

from app.agent import loop as loop_module
from app.agent.gemini import Event, FunctionCall, InteractionResult, gemini
from app.agent.handlers import ToolContext
from app.agent.loop import (
    MAX_TOOL_ROUNDS,
    _confirmation_fallback_text,
    _dispatch,
    _public_confirmation,
    execute_confirmation,
    pending,
    run_turn,
)
from app.models import Conversation, User, ensure_utc

# ---------------------------------------------------------------------------
# _dispatch guards
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_dispatch_guards_permissions_missing_bad_args_and_exceptions(
    viewer, owner, db, monkeypatch
):
    viewer_ctx = ToolContext(user=viewer, session=db)
    owner_ctx = ToolContext(user=owner, session=db)

    # 1. Non-admin attempting admin_* tool
    denied = await _dispatch(viewer_ctx, "admin_get_server_health", {})
    assert denied == {"error": "Admin privileges are required for this action."}

    # 2. Unknown tool
    unknown = await _dispatch(viewer_ctx, "nonexistent_tool_xyz", {})
    assert unknown == {"error": "No such tool: nonexistent_tool_xyz"}

    # 3. Declared tool with no registered handler
    monkeypatch.setattr(
        loop_module, "tool_names", lambda _u: {"declared_but_unwired"}
    )
    unwired = await _dispatch(viewer_ctx, "declared_but_unwired", {})
    assert unwired == {"error": "Tool declared_but_unwired is not available yet."}

    # 4. TypeError from bad model arguments
    async def strict_handler(ctx, required_param: str):
        return {"ok": required_param}

    monkeypatch.setitem(loop_module.READ_HANDLERS, "strict_tool", strict_handler)
    bad_args = await _dispatch(owner_ctx, "strict_tool", {"wrong_kwarg": 123})
    assert "Invalid arguments for strict_tool" in bad_args["error"]

    # 5. Unexpected exception isolated from crashing the turn
    async def crashing_handler(ctx):
        raise RuntimeError("boom")

    monkeypatch.setitem(loop_module.READ_HANDLERS, "crash_tool", crashing_handler)
    crashed = await _dispatch(owner_ctx, "crash_tool", {})
    assert crashed == {"error": "crash_tool failed unexpectedly."}


# ---------------------------------------------------------------------------
# Parallel read-tool asyncio.gather
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_run_turn_executes_pure_read_tools_in_parallel(viewer, db, monkeypatch):
    conv = Conversation(user_id=viewer.id, title="New conversation")
    db.add(conv)
    db.commit()
    db.refresh(conv)

    both_started = asyncio.Event()
    active = 0
    max_active = 0

    async def slow_read_a(ctx):
        nonlocal active, max_active
        active += 1
        max_active = max(max_active, active)
        if active >= 2:
            both_started.set()
        await asyncio.wait_for(both_started.wait(), timeout=2.0)
        active -= 1
        return {"source": "a"}

    async def slow_read_b(ctx):
        nonlocal active, max_active
        active += 1
        max_active = max(max_active, active)
        if active >= 2:
            both_started.set()
        await asyncio.wait_for(both_started.wait(), timeout=2.0)
        active -= 1
        return {"source": "b"}

    monkeypatch.setitem(loop_module.READ_HANDLERS, "get_my_playback", slow_read_a)
    monkeypatch.setitem(loop_module.READ_HANDLERS, "get_server_load", slow_read_b)

    round_num = 0
    seen_inputs = []

    async def fake_stream(**kwargs):
        nonlocal round_num
        seen_inputs.append(kwargs["user_input"])
        round_num += 1
        if round_num == 1:
            yield Event(
                kind="complete",
                result=InteractionResult(
                    interaction_id="int_par_1",
                    status="requires_action",
                    function_calls=[
                        FunctionCall(id="c1", name="get_my_playback", arguments={}),
                        FunctionCall(id="c2", name="get_server_load", arguments={}),
                    ],
                ),
            )
        else:
            yield Event(kind="text", text="All good!")
            yield Event(
                kind="complete",
                result=InteractionResult(
                    interaction_id="int_par_2",
                    status="completed",
                ),
            )

    monkeypatch.setattr(gemini, "stream", fake_stream)

    events = [
        ev async for ev in run_turn(ToolContext(user=viewer, session=db), conv, "status?")
    ]
    assert max_active == 2
    assert any(ev.get("type") == "done" for ev in events)
    # Results are sent back in call order
    second_input = seen_inputs[1]
    assert [item["call_id"] for item in second_input] == ["c1", "c2"]


@pytest.mark.asyncio
async def test_run_turn_parallelizes_session_touching_reads_when_session_is_none(
    viewer, db, monkeypatch
):
    """When ctx.session is None (production chat turns), all read tools run in parallel."""
    conv = Conversation(user_id=viewer.id, title="Parallel reads")
    db.add(conv)
    db.commit()
    db.refresh(conv)

    both_started = asyncio.Event()
    active = 0
    max_active = 0

    async def slow_check_media(ctx, query: str = ""):
        nonlocal active, max_active
        active += 1
        max_active = max(max_active, active)
        if active >= 2:
            both_started.set()
        await asyncio.wait_for(both_started.wait(), timeout=2.0)
        active -= 1
        return {"tool": "check_media", "query": query}

    async def slow_get_my_requests(ctx):
        nonlocal active, max_active
        active += 1
        max_active = max(max_active, active)
        if active >= 2:
            both_started.set()
        await asyncio.wait_for(both_started.wait(), timeout=2.0)
        active -= 1
        return {"tool": "get_my_requests"}

    monkeypatch.setitem(loop_module.READ_HANDLERS, "check_media", slow_check_media)
    monkeypatch.setitem(loop_module.READ_HANDLERS, "get_my_requests", slow_get_my_requests)

    round_num = 0
    seen_inputs = []

    async def fake_stream(**kwargs):
        nonlocal round_num
        seen_inputs.append(kwargs["user_input"])
        round_num += 1
        if round_num == 1:
            yield Event(
                kind="complete",
                result=InteractionResult(
                    interaction_id="int_par_none_1",
                    status="requires_action",
                    function_calls=[
                        FunctionCall(id="c1", name="check_media", arguments={"query": "Dune"}),
                        FunctionCall(id="c2", name="get_my_requests", arguments={}),
                    ],
                ),
            )
        else:
            yield Event(kind="text", text="Done!")
            yield Event(
                kind="complete",
                result=InteractionResult(
                    interaction_id="int_par_none_2",
                    status="completed",
                ),
            )

    monkeypatch.setattr(gemini, "stream", fake_stream)

    # ctx.session=None -> both SESSION_TOUCHING_TOOLS read handlers execute concurrently
    events = [
        ev
        async for ev in run_turn(
            ToolContext(user=viewer, session=None), conv, "check dune and requests"
        )
    ]
    assert max_active == 2
    assert any(ev.get("type") == "done" for ev in events)
    assert [item["call_id"] for item in seen_inputs[1]] == ["c1", "c2"]


@pytest.mark.asyncio
async def test_run_turn_serializes_session_touching_reads_when_shared_session_attached(
    viewer, db, monkeypatch
):
    """When a shared ctx.session is attached, SESSION_TOUCHING_TOOLS stay serialized."""
    conv = Conversation(user_id=viewer.id, title="Serial reads")
    db.add(conv)
    db.commit()
    db.refresh(conv)

    active = 0
    max_active = 0

    async def slow_check_media(ctx, query: str = ""):
        nonlocal active, max_active
        active += 1
        max_active = max(max_active, active)
        await asyncio.sleep(0.03)
        active -= 1
        return {"tool": "check_media", "query": query}

    async def slow_get_my_requests(ctx):
        nonlocal active, max_active
        active += 1
        max_active = max(max_active, active)
        await asyncio.sleep(0.03)
        active -= 1
        return {"tool": "get_my_requests"}

    monkeypatch.setitem(loop_module.READ_HANDLERS, "check_media", slow_check_media)
    monkeypatch.setitem(loop_module.READ_HANDLERS, "get_my_requests", slow_get_my_requests)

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
                        FunctionCall(id="c1", name="check_media", arguments={"query": "Dune"}),
                        FunctionCall(id="c2", name="get_my_requests", arguments={}),
                    ],
                ),
            )
        else:
            yield Event(kind="text", text="Done!")
            yield Event(
                kind="complete",
                result=InteractionResult(
                    interaction_id="int_ser_2",
                    status="completed",
                ),
            )

    monkeypatch.setattr(gemini, "stream", fake_stream)

    events = [
        ev
        async for ev in run_turn(
            ToolContext(user=viewer, session=db), conv, "check dune and requests"
        )
    ]
    assert max_active == 1
    assert any(ev.get("type") == "done" for ev in events)


@pytest.mark.asyncio
async def test_run_turn_bounds_parallel_reads_to_max_concurrency(
    viewer, db, monkeypatch
):
    """Concurrent read tools are capped at MAX_PARALLEL_READ_TOOLS while preserving call order."""
    conv = Conversation(user_id=viewer.id, title="Bounded reads")
    db.add(conv)
    db.commit()
    db.refresh(conv)

    active = 0
    max_active = 0

    async def slow_check_media(ctx, query: str = ""):
        nonlocal active, max_active
        active += 1
        max_active = max(max_active, active)
        await asyncio.sleep(0.03)
        active -= 1
        return {"query": query}

    monkeypatch.setitem(loop_module.READ_HANDLERS, "check_media", slow_check_media)

    round_num = 0
    seen_inputs = []

    async def fake_stream(**kwargs):
        nonlocal round_num
        seen_inputs.append(kwargs["user_input"])
        round_num += 1
        if round_num == 1:
            yield Event(
                kind="complete",
                result=InteractionResult(
                    interaction_id="int_bound_1",
                    status="requires_action",
                    function_calls=[
                        FunctionCall(
                            id=f"c{i}", name="check_media", arguments={"query": f"Movie {i}"}
                        )
                        for i in range(6)
                    ],
                ),
            )
        else:
            yield Event(kind="text", text="Checked all 6!")
            yield Event(
                kind="complete",
                result=InteractionResult(
                    interaction_id="int_bound_2",
                    status="completed",
                ),
            )

    monkeypatch.setattr(gemini, "stream", fake_stream)

    events = [
        ev
        async for ev in run_turn(
            ToolContext(user=viewer, session=None), conv, "check 6 movies"
        )
    ]
    assert 2 <= max_active <= loop_module.MAX_PARALLEL_READ_TOOLS
    assert any(ev.get("type") == "done" for ev in events)
    assert [item["call_id"] for item in seen_inputs[1]] == [f"c{i}" for i in range(6)]


# ---------------------------------------------------------------------------
# Round-cap and empty-text confirmation fallbacks
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_run_turn_round_cap_fallback_en_and_el(viewer, db, monkeypatch):
    async def ok_read(ctx, step: int = 0):
        return {"step": step}

    monkeypatch.setitem(loop_module.READ_HANDLERS, "get_server_load", ok_read)

    for locale, expected_substr in [
        ("en", "couldn't get to a clear answer"),
        ("el", "δεν κατέληξα σε καθαρή απάντηση"),
    ]:
        viewer.locale = locale
        conv = Conversation(user_id=viewer.id, title="Round cap")
        db.add(conv)
        db.commit()
        db.refresh(conv)

        call_counter = 0

        async def fake_stream(_loc: str = locale, **kwargs):
            nonlocal call_counter
            call_counter += 1
            if kwargs["tools"] is None:
                # Tool-less wrap-up returns empty text -> triggers fallback
                yield Event(kind="thinking")
                yield Event(
                    kind="complete",
                    result=InteractionResult(
                        interaction_id=f"int_wrap_{_loc}", status="completed"
                    ),
                )
                return
            yield Event(
                kind="complete",
                result=InteractionResult(
                    interaction_id=f"int_r_{call_counter}",
                    status="requires_action",
                    function_calls=[
                        FunctionCall(
                            id=f"c_{call_counter}",
                            name="get_server_load",
                            arguments={"step": call_counter},
                        )
                    ],
                ),
            )

        monkeypatch.setattr(gemini, "stream", fake_stream)

        events = [
            ev async for ev in run_turn(ToolContext(user=viewer, session=db), conv, "loop")
        ]
        assert call_counter == MAX_TOOL_ROUNDS + 1
        text = "".join(ev["text"] for ev in events if ev["type"] == "text")
        assert expected_substr in text


@pytest.mark.asyncio
async def test_run_turn_round_cap_with_confirmation_and_empty_text_confirmation_fallback(
    owner, db, monkeypatch
):
    async def ok_read(ctx, step: int = 0):
        return {"step": step}

    async def fake_prep(ctx, request_id: str, decision: str):
        return {
            "confirmation": {
                "kind": "admin_review_pulsarr_approval",
                "request_id": request_id,
                "decision": decision,
                "title": "Dune",
            },
            "confirm_button_label": "Approve",
        }

    monkeypatch.setitem(loop_module.READ_HANDLERS, "get_server_load", ok_read)
    monkeypatch.setitem(
        loop_module.PREPARE_HANDLERS, "admin_review_pulsarr_approval", fake_prep
    )

    # Case A: Normal turn (no round cap) where confirmation is emitted and model yields empty text
    owner.locale = "en"
    conv_a = Conversation(user_id=owner.id, title="Empty text confirm")
    db.add(conv_a)
    db.commit()
    db.refresh(conv_a)

    turn_a = 0

    async def stream_empty_after_confirm(**kwargs):
        nonlocal turn_a
        turn_a += 1
        if turn_a == 1:
            yield Event(
                kind="complete",
                result=InteractionResult(
                    interaction_id="int_conf_1",
                    status="requires_action",
                    function_calls=[
                        FunctionCall(
                            id="c_conf",
                            name="admin_review_pulsarr_approval",
                            arguments={"request_id": "10", "decision": "approve"},
                        )
                    ],
                ),
            )
        else:
            # Empty text response after confirmation
            yield Event(
                kind="complete",
                result=InteractionResult(interaction_id="int_conf_2", status="completed"),
            )

    monkeypatch.setattr(gemini, "stream", stream_empty_after_confirm)
    events_a = [
        ev async for ev in run_turn(ToolContext(user=owner, session=db), conv_a, "approve 10")
    ]
    assert any(ev["type"] == "confirmation" for ev in events_a)
    text_a = "".join(ev["text"] for ev in events_a if ev["type"] == "text")
    assert 'tap "Approve"' in text_a

    # Case B: Round-cap wrap-up hits stale_interaction error after confirmation was emitted
    conv_b = Conversation(user_id=owner.id, title="Cap with confirm")
    db.add(conv_b)
    db.commit()
    db.refresh(conv_b)

    turn_b = 0

    async def stream_cap_with_confirm(**kwargs):
        nonlocal turn_b
        turn_b += 1
        if kwargs["tools"] is None:
            yield Event(kind="error", text="stale_interaction")
            return
        if turn_b == 1:
            yield Event(
                kind="complete",
                result=InteractionResult(
                    interaction_id="int_b_1",
                    status="requires_action",
                    function_calls=[
                        FunctionCall(
                            id="cb_1",
                            name="admin_review_pulsarr_approval",
                            arguments={"request_id": "11", "decision": "approve"},
                        )
                    ],
                ),
            )
        else:
            yield Event(
                kind="complete",
                result=InteractionResult(
                    interaction_id=f"int_b_{turn_b}",
                    status="requires_action",
                    function_calls=[
                        FunctionCall(
                            id=f"cb_{turn_b}",
                            name="get_server_load",
                            arguments={"step": turn_b},
                        )
                    ],
                ),
            )

    monkeypatch.setattr(gemini, "stream", stream_cap_with_confirm)
    events_b = [
        ev async for ev in run_turn(ToolContext(user=owner, session=db), conv_b, "approve 11")
    ]
    text_b = "".join(ev["text"] for ev in events_b if ev["type"] == "text")
    assert 'tap "Approve"' in text_b
    assert conv_b.gemini_interaction_id is None

    # Also verify _confirmation_fallback_text without button label (EN & EL)
    assert "action button" in _confirmation_fallback_text("en", None)
    assert "κουμπί" in _confirmation_fallback_text("el", None)


# ---------------------------------------------------------------------------
# Mid-turn abort cleanup of gemini_interaction_id
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_run_turn_mid_turn_abort_clears_gemini_interaction_id(
    viewer, db, monkeypatch
):
    conv = Conversation(
        user_id=viewer.id,
        title="Abort test",
        gemini_interaction_id="int_old",
    )
    db.add(conv)
    db.commit()
    db.refresh(conv)
    conv_id = conv.id

    async def ok_read(ctx):
        return {"ok": True}

    monkeypatch.setitem(loop_module.READ_HANDLERS, "get_server_load", ok_read)

    async def fake_stream(**kwargs):
        yield Event(
            kind="complete",
            result=InteractionResult(
                interaction_id="int_paused_requires_action",
                status="requires_action",
                function_calls=[
                    FunctionCall(id="c1", name="get_server_load", arguments={})
                ],
            ),
        )

    monkeypatch.setattr(gemini, "stream", fake_stream)

    gen = run_turn(ToolContext(user=viewer, session=db), conv, "check server")
    first_event = await gen.__anext__()
    assert first_event == {"type": "tool", "name": "get_server_load", "status": "running"}

    # Client disconnects mid-turn while awaiting_function_results is True.
    await gen.aclose()

    db.expire_all()
    reloaded = db.get(Conversation, conv_id)
    assert reloaded is not None
    assert reloaded.gemini_interaction_id is None


@pytest.mark.asyncio
async def test_run_turn_mid_turn_abort_detached_session_preserves_concurrent_deltas_and_updated_at(
    viewer, db, monkeypatch
):
    engine = db.get_bind()
    conv = Conversation(
        user_id=viewer.id,
        title="Detached abort test",
        gemini_interaction_id="int_old",
        gemini_interaction_model="gemini-2.5-flash",
    )
    db.add(conv)
    db.commit()
    db.refresh(conv)
    conv_id = conv.id
    assert conv_id is not None
    initial_updated_at = ensure_utc(conv.updated_at)

    # Mirror /api/chat/stream: load detached snapshots in a short-lived session.
    with Session(engine, expire_on_commit=False) as init_session:
        detached_user = init_session.get(User, viewer.id)
        detached_conv = init_session.get(Conversation, conv_id)
        assert detached_user is not None
        assert detached_conv is not None

    async def ok_read(ctx):
        return {"ok": True}

    monkeypatch.setitem(loop_module.READ_HANDLERS, "get_server_load", ok_read)

    async def fake_stream(**kwargs):
        yield Event(
            kind="complete",
            result=InteractionResult(
                interaction_id="int_paused_requires_action",
                status="requires_action",
                function_calls=[
                    FunctionCall(id="c1", name="get_server_load", arguments={})
                ],
            ),
        )

    monkeypatch.setattr(gemini, "stream", fake_stream)

    ctx = ToolContext(
        user=detached_user,
        session=None,
        conversation_id=conv_id,
        session_factory=lambda: Session(engine, expire_on_commit=False),
    )
    gen = run_turn(ctx, detached_conv, "check server")
    first_event = await gen.__anext__()
    assert first_event == {"type": "tool", "name": "get_server_load", "status": "running"}

    # Simulate a concurrent confirmation endpoint updating pending_deltas_json and updated_at
    # while run_turn() is paused in requires_action.
    concurrent_updated_at = initial_updated_at + timedelta(minutes=5)
    with Session(engine) as concurrent_session:
        other_conv = concurrent_session.get(Conversation, conv_id)
        assert other_conv is not None
        delta_id = loop_module.append_confirmation_delta(
            other_conv,
            status="confirmed",
            kind="request_media",
            outcome="Added Arrival to your watchlist.",
        )
        other_conv.updated_at = concurrent_updated_at
        concurrent_session.add(other_conv)
        concurrent_session.commit()
        expected_deltas_json = other_conv.pending_deltas_json

    # Client disconnects mid-turn while awaiting_function_results is True.
    await gen.aclose()

    # In-memory detached snapshot also clears both interaction fields.
    assert detached_conv.gemini_interaction_id is None
    assert detached_conv.gemini_interaction_model is None

    # Database row clears only interaction fields and keeps concurrent writes intact.
    with Session(engine) as verify_session:
        reloaded = verify_session.get(Conversation, conv_id)
        assert reloaded is not None
        assert reloaded.gemini_interaction_id is None
        assert reloaded.gemini_interaction_model is None
        assert reloaded.pending_deltas_json == expected_deltas_json
        deltas = loop_module.load_pending_confirmation_deltas(reloaded)
        assert len(deltas) == 1
        assert deltas[0]["id"] == delta_id
        assert deltas[0]["status"] == "confirmed"
        assert ensure_utc(reloaded.updated_at) == concurrent_updated_at


# ---------------------------------------------------------------------------
# All 5 admin _public_confirmation builders
# ---------------------------------------------------------------------------


def test_public_confirmation_all_five_admin_builders_and_unknown():
    assert _public_confirmation(
        {
            "kind": "admin_review_pulsarr_approval",
            "request_id": "42",
            "decision": "approve",
            "title": "Dune",
            "media_type": "movie",
            "requester": "nikos",
            "notes": "Looks good",
            "internal_secret": "drop-me",
        }
    ) == {
        "approval": {
            "request_id": "42",
            "decision": "approve",
            "title": "Dune",
            "media_type": "movie",
            "requester": "nikos",
            "notes": "Looks good",
        }
    }

    assert _public_confirmation(
        {
            "kind": "admin_fix_stuck_download",
            "title": "Severance",
            "action": "blocklist_and_research",
            "media_type": "show",
            "reason": "Stalled",
            "queue_id": 501,
            "torrent_hash": "abc",
            "episode_ids": [1, 2],
        }
    ) == {
        "remediation": {
            "title": "Severance",
            "action": "blocklist_and_research",
            "media_type": "show",
            "reason": "Stalled",
            "queue_id": 501,
            "torrent_hash": "abc",
        }
    }

    assert _public_confirmation(
        {
            "kind": "admin_reply_escalation",
            "escalation_id": 7,
            "user": "nikos",
            "summary": "Audio out of sync",
            "status": "resolved",
            "reply": "Fixed!",
        }
    ) == {
        "escalation": {
            "escalation_id": 7,
            "user": "nikos",
            "summary": "Audio out of sync",
            "status": "resolved",
            "reply": "Fixed!",
        }
    }

    assert _public_confirmation(
        {
            "kind": "admin_invite_plex_user",
            "identifier": "alice",
            "email": "alice@example.com",
            "send_plex_invite": True,
            "send_welcome_email": False,
            "libraries": ["Movies"],
            "library_section_ids": [1],
        }
    ) == {
        "invite": {
            "identifier": "alice",
            "email": "alice@example.com",
            "send_plex_invite": True,
            "send_welcome_email": False,
            "libraries": ["Movies"],
            "locale": None,
        }
    }

    assert _public_confirmation(
        {
            "kind": "admin_revert_subtitle_timing",
            "audit_id": 9,
            "title": "Dune",
            "media_type": "movie",
            "season": None,
            "episode": None,
            "offset_ms": 1200,
            "user": "nikos",
            "item": {"tmdb_id": 123},
        }
    ) == {
        "revert": {
            "audit_id": 9,
            "title": "Dune",
            "media_type": "movie",
            "season": None,
            "episode": None,
            "offset_ms": 1200,
            "user": "nikos",
        }
    }

    assert _public_confirmation({"kind": "unknown_kind"}) == {}


# ---------------------------------------------------------------------------
# execute_confirmation guards & retry-release path
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_execute_confirmation_non_admin_missing_handler_and_retry_release(
    viewer, owner, db, monkeypatch
):
    # 1. Non-admin attempting admin_* token -> denied and token consumed
    viewer.locale = "en"
    admin_tok = pending.add(
        viewer.id, 10, {"kind": "admin_reply_escalation", "escalation_id": 1}
    )
    res_denied = await execute_confirmation(
        ToolContext(user=viewer, session=db), admin_tok, None
    )
    assert res_denied["ok"] is False
    assert res_denied["conversation_id"] == 10
    assert "Admin privileges" in res_denied["message"]
    # Token was consumed (second attempt reports expired)
    assert pending.claim(admin_tok, viewer.id) is None

    # 2. Missing handler -> denied and token consumed
    owner.locale = "el"
    missing_tok = pending.add(owner.id, 11, {"kind": "removed_legacy_action"})
    res_missing = await execute_confirmation(
        ToolContext(user=owner, session=db), missing_tok, None
    )
    assert res_missing["ok"] is False
    assert res_missing["conversation_id"] == 11
    assert "διαθέσιμη" in res_missing["message"]
    assert pending.claim(missing_tok, owner.id) is None

    # 3. Handler raises unexpected exception -> token released so retry succeeds!
    attempts = 0

    async def flaky_handler(ctx, payload):
        nonlocal attempts
        attempts += 1
        if attempts == 1:
            raise RuntimeError("transient upstream blip")
        return {"ok": True, "message": "Succeeded on retry"}

    monkeypatch.setitem(loop_module.EXECUTE_HANDLERS, "flaky_action", flaky_handler)
    owner.locale = "en"
    retry_tok = pending.add(owner.id, 12, {"kind": "flaky_action"})

    first = await execute_confirmation(
        ToolContext(user=owner, session=db), retry_tok, None
    )
    assert first["ok"] is False
    assert first["conversation_id"] == 12
    assert "Please try again" in first["message"]

    second = await execute_confirmation(
        ToolContext(user=owner, session=db), retry_tok, None
    )
    assert second["ok"] is True
    assert second["conversation_id"] == 12
    assert second["message"] == "Succeeded on retry"
    # After success, token is consumed.
    assert pending.claim(retry_tok, owner.id) is None


# ---------------------------------------------------------------------------
# Terminal failure handling, rollback, quota preservation, confirmation guard
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_run_turn_all_models_fail_rolls_back_preserves_quota_and_interaction_id(
    viewer, db, monkeypatch
):
    from sqlmodel import select

    from app.models import Message, RateLimitEvent

    conv = Conversation(
        user_id=viewer.id,
        title="New conversation",
        gemini_interaction_id="int_prior_valid",
    )
    db.add(conv)
    db.commit()
    db.refresh(conv)
    conv_id = conv.id

    async def fake_stream(**kwargs):
        yield Event(kind="error", text="assistant_error")

    monkeypatch.setattr(gemini, "stream", fake_stream)

    events = [
        ev
        async for ev in run_turn(
            ToolContext(user=viewer, session=db), conv, "hello there"
        )
    ]

    assert events == [{"type": "error", "code": "assistant_error"}]

    db.expire_all()
    reloaded = db.get(Conversation, conv_id)
    assert reloaded is not None
    assert reloaded.gemini_interaction_id == "int_prior_valid"
    assert db.exec(select(RateLimitEvent)).all() == []
    assert db.exec(select(Message).where(Message.conversation_id == conv_id)).all() == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "bad_status",
    ["failed", "cancelled", "incomplete", "budget_exceeded", "unknown"],
)
async def test_run_turn_rejects_non_healthy_complete_status_in_primary_loop(
    viewer, db, monkeypatch, bad_status
):
    from sqlmodel import select

    from app.models import Message, RateLimitEvent

    conv = Conversation(
        user_id=viewer.id,
        title="Existing conversation",
        gemini_interaction_id="int_prior_valid",
    )
    db.add(conv)
    db.commit()
    db.refresh(conv)
    conv_id = conv.id

    async def fake_stream(**kwargs):
        yield Event(
            kind="complete",
            result=InteractionResult(
                interaction_id="int_failed_should_not_save",
                status=bad_status,
            ),
        )

    monkeypatch.setattr(gemini, "stream", fake_stream)

    events = [
        ev
        async for ev in run_turn(
            ToolContext(user=viewer, session=db), conv, "any updates?"
        )
    ]

    assert events == [{"type": "error", "code": "assistant_error"}]

    db.expire_all()
    reloaded = db.get(Conversation, conv_id)
    assert reloaded is not None
    assert reloaded.gemini_interaction_id == "int_prior_valid"
    assert db.exec(select(RateLimitEvent)).all() == []
    assert db.exec(select(Message).where(Message.conversation_id == conv_id)).all() == []


@pytest.mark.asyncio
async def test_run_turn_rejects_non_healthy_complete_status_in_wrap_up_pass(
    viewer, db, monkeypatch
):
    from sqlmodel import select

    from app.models import Message, RateLimitEvent

    async def ok_read(ctx, step: int = 0):
        return {"step": step}

    monkeypatch.setitem(loop_module.READ_HANDLERS, "get_server_load", ok_read)

    conv = Conversation(
        user_id=viewer.id,
        title="Wrap-up failure",
        gemini_interaction_id="int_prior_valid",
    )
    db.add(conv)
    db.commit()
    db.refresh(conv)
    conv_id = conv.id

    call_counter = 0

    async def fake_stream(**kwargs):
        nonlocal call_counter
        call_counter += 1
        if kwargs["tools"] is None:
            yield Event(
                kind="complete",
                result=InteractionResult(
                    interaction_id="int_bad_wrap",
                    status="failed",
                ),
            )
            return
        yield Event(
            kind="complete",
            result=InteractionResult(
                interaction_id=f"int_r_{call_counter}",
                status="requires_action",
                function_calls=[
                    FunctionCall(
                        id=f"c_{call_counter}",
                        name="get_server_load",
                        arguments={"step": call_counter},
                    )
                ],
            ),
        )

    monkeypatch.setattr(gemini, "stream", fake_stream)

    events = [
        ev
        async for ev in run_turn(
            ToolContext(user=viewer, session=db), conv, "check everything"
        )
    ]

    assert call_counter == MAX_TOOL_ROUNDS + 1
    assert events[-1] == {"type": "error", "code": "assistant_error"}
    assert not any(ev.get("type") == "done" for ev in events)

    db.expire_all()
    reloaded = db.get(Conversation, conv_id)
    assert reloaded is not None
    assert reloaded.gemini_interaction_id == "int_prior_valid"
    assert db.exec(select(RateLimitEvent)).all() == []
    assert db.exec(select(Message).where(Message.conversation_id == conv_id)).all() == []


@pytest.mark.asyncio
@pytest.mark.parametrize("failure_mode", ["error_event", "non_healthy_complete"])
async def test_run_turn_post_confirmation_synthesis_failure_keeps_card_and_clears_interaction_id(
    owner, db, monkeypatch, failure_mode
):
    async def fake_prep(ctx, request_id: str, decision: str):
        return {
            "confirmation": {
                "kind": "admin_review_pulsarr_approval",
                "request_id": request_id,
                "decision": decision,
                "title": "Dune",
            },
            "confirm_button_label": "Approve",
        }

    monkeypatch.setitem(
        loop_module.PREPARE_HANDLERS, "admin_review_pulsarr_approval", fake_prep
    )

    owner.locale = "en"
    conv = Conversation(
        user_id=owner.id,
        title="Confirm synth fail",
        gemini_interaction_id="int_prior_valid",
    )
    db.add(conv)
    db.commit()
    db.refresh(conv)
    conv_id = conv.id

    turn = 0

    async def fake_stream(**kwargs):
        nonlocal turn
        turn += 1
        if turn == 1:
            yield Event(
                kind="complete",
                result=InteractionResult(
                    interaction_id="int_conf_1",
                    status="requires_action",
                    function_calls=[
                        FunctionCall(
                            id="c_conf",
                            name="admin_review_pulsarr_approval",
                            arguments={"request_id": "10", "decision": "approve"},
                        )
                    ],
                ),
            )
            return
        if failure_mode == "error_event":
            yield Event(kind="error", text="assistant_error")
        else:
            yield Event(
                kind="complete",
                result=InteractionResult(
                    interaction_id="int_bad_post_confirm",
                    status="failed",
                ),
            )

    monkeypatch.setattr(gemini, "stream", fake_stream)

    events = [
        ev
        async for ev in run_turn(
            ToolContext(user=owner, session=db), conv, "approve request 10"
        )
    ]

    assert any(ev.get("type") == "confirmation" for ev in events)
    assert not any(ev.get("type") == "error" for ev in events)
    assert events[-1].get("type") == "done"
    text = "".join(ev["text"] for ev in events if ev.get("type") == "text")
    assert 'tap "Approve"' in text

    db.expire_all()
    reloaded = db.get(Conversation, conv_id)
    assert reloaded is not None
    assert reloaded.gemini_interaction_id is None


@pytest.mark.asyncio
@pytest.mark.parametrize("use_detached_session", [False, True])
async def test_run_turn_stale_interaction_retry_failure_persists_cleared_state_without_saving_messages(
    viewer, db, monkeypatch, use_detached_session
):
    """Main loop stale_interaction persists cleared interaction fields even if retry fails and rolls back."""
    from sqlmodel import select

    from app.models import Message, RateLimitEvent

    conv = Conversation(
        user_id=viewer.id,
        title="Existing stale conversation",
        gemini_interaction_id="int_stale_main",
        gemini_interaction_model="gemini-3-flash-preview",
    )
    db.add(conv)
    db.commit()
    db.refresh(conv)
    conv_id = conv.id

    seen_prev_ids: list[str | None] = []

    async def fake_stream(**kwargs):
        seen_prev_ids.append(kwargs.get("previous_interaction_id"))
        if len(seen_prev_ids) == 1:
            yield Event(kind="error", text="stale_interaction")
            return
        yield Event(kind="error", text="assistant_error")

    monkeypatch.setattr(gemini, "stream", fake_stream)

    ctx = ToolContext(
        user=viewer,
        session=None if use_detached_session else db,
        conversation_id=conv_id,
    )
    events = [
        ev
        async for ev in run_turn(
            ctx,
            conv,
            "continue please",
            record_rate_limit=True,
        )
    ]

    assert seen_prev_ids == ["int_stale_main", None]
    assert events == [{"type": "error", "code": "assistant_error"}]

    db.expire_all()
    reloaded = db.get(Conversation, conv_id)
    assert reloaded is not None
    assert reloaded.gemini_interaction_id is None
    assert reloaded.gemini_interaction_model is None
    assert db.exec(select(Message).where(Message.conversation_id == conv_id)).all() == []
    assert db.exec(select(RateLimitEvent)).all() == []


@pytest.mark.asyncio
async def test_run_turn_wrapup_stale_interaction_retry_failure_persists_cleared_state_without_saving_messages(
    viewer, db, monkeypatch
):
    """Wrap-up loop stale_interaction persists cleared interaction fields even when the retry fails and rolls back."""
    from sqlmodel import select

    from app.models import Message, RateLimitEvent

    monkeypatch.setattr(loop_module, "MAX_TOOL_ROUNDS", 1)

    async def ok_read(ctx, step: int = 0):
        return {"step": step}

    monkeypatch.setitem(loop_module.READ_HANDLERS, "get_server_load", ok_read)

    conv = Conversation(
        user_id=viewer.id,
        title="Existing wrap-up stale conversation",
        gemini_interaction_id="int_stale_wrap_prior",
        gemini_interaction_model="gemini-3-flash-preview",
    )
    db.add(conv)
    db.commit()
    db.refresh(conv)
    conv_id = conv.id

    call_num = 0
    wrap_prev_ids: list[str | None] = []

    async def fake_stream(**kwargs):
        nonlocal call_num
        call_num += 1
        if kwargs["tools"] is not None:
            yield Event(
                kind="complete",
                result=InteractionResult(
                    interaction_id="int_r1_paused",
                    model="gemini-3-flash-preview",
                    status="requires_action",
                    function_calls=[
                        FunctionCall(
                            id="c_wrap_1",
                            name="get_server_load",
                            arguments={"step": 1},
                        )
                    ],
                ),
            )
            return
        wrap_prev_ids.append(kwargs.get("previous_interaction_id"))
        if len(wrap_prev_ids) == 1:
            yield Event(kind="error", text="stale_interaction")
            return
        # Retry fails with non-healthy status -> rolls back ctx.session and exits with error
        yield Event(
            kind="complete",
            result=InteractionResult(
                interaction_id="int_wrap_retry_failed",
                model="gemini-3-flash-preview",
                status="failed",
            ),
        )

    monkeypatch.setattr(gemini, "stream", fake_stream)

    events = [
        ev
        async for ev in run_turn(
            ToolContext(user=viewer, session=db, conversation_id=conv_id),
            conv,
            "check server load",
            record_rate_limit=True,
        )
    ]

    assert call_num == 3
    assert wrap_prev_ids == ["int_r1_paused", None]
    assert events[-1] == {"type": "error", "code": "assistant_error"}
    assert not any(ev.get("type") == "done" for ev in events)

    db.expire_all()
    reloaded = db.get(Conversation, conv_id)
    assert reloaded is not None
    assert reloaded.gemini_interaction_id is None
    assert reloaded.gemini_interaction_model is None
    assert db.exec(select(Message).where(Message.conversation_id == conv_id)).all() == []
    assert db.exec(select(RateLimitEvent)).all() == []


