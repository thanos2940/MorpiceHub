"""Tests for interaction model ownership persistence and MAX_TOOL_ROUNDS wrap-up cleanup."""

from __future__ import annotations

import json

import httpx
import pytest
import respx
from sqlalchemy import inspect, text
from sqlmodel import Session, create_engine

from app import db as db_module
from app.agent import loop as loop_module
from app.agent.gemini import Event, FunctionCall, GeminiClient, InteractionResult, breaker
from app.agent.handlers import READ_HANDLERS, ToolContext
from app.config import settings
from app.models import Conversation, Message, MessageRole, User

ENDPOINT = "https://generativelanguage.googleapis.com/v1/interactions"
PRIMARY_MODEL = "gemini-3.5-flash-lite"
SECONDARY_MODEL = "gemini-3.1-flash-lite"


def sse(*frames: dict | str) -> bytes:
    parts = []
    for frame in frames:
        raw = json.dumps(frame, ensure_ascii=False) if isinstance(frame, dict) else frame
        parts.append(f"data: {raw}\n\n")
    return "".join(parts).encode("utf-8")


def _tool_round_response(int_id: str, call_id: str, title: str) -> httpx.Response:
    return httpx.Response(
        200,
        content=sse(
            {"event_type": "interaction.created", "id": int_id},
            {
                "event_type": "interaction.completed",
                "interaction": {
                    "id": int_id,
                    "status": "requires_action",
                    "steps": [
                        {
                            "type": "function_call",
                            "id": call_id,
                            "name": "check_media",
                            "arguments": {"title": title},
                        }
                    ],
                },
            },
        ),
        headers={"content-type": "text/event-stream"},
    )


def _text_response(int_id: str, reply: str) -> httpx.Response:
    return httpx.Response(
        200,
        content=sse(
            {"event_type": "interaction.created", "id": int_id},
            {"event_type": "step.delta", "index": 0, "delta": {"text": reply}},
            {
                "event_type": "interaction.completed",
                "interaction": {"id": int_id, "status": "completed", "steps": []},
            },
        ),
        headers={"content-type": "text/event-stream"},
    )


@pytest.fixture(autouse=True)
def reset_gemini_breaker(monkeypatch):
    from app.agent.gemini import gemini

    monkeypatch.setattr(gemini, "api_key", "test-key")
    monkeypatch.setattr(gemini, "models", [PRIMARY_MODEL, SECONDARY_MODEL])
    breaker.record_success()
    yield
    breaker.record_success()


def test_init_db_migrates_legacy_conversations_with_gemini_interaction_model(
    tmp_path, monkeypatch
):
    """init_db adds nullable gemini_interaction_model to legacy conversations tables idempotently."""
    db_file = tmp_path / "legacy_model_col.db"
    test_engine = create_engine(
        f"sqlite:///{db_file}",
        connect_args={"check_same_thread": False},
    )
    try:
        with test_engine.begin() as conn:
            conn.execute(
                text(
                    'CREATE TABLE "users" ('
                    '"id" INTEGER PRIMARY KEY, '
                    '"plex_uuid" VARCHAR NOT NULL, '
                    '"plex_user_id" VARCHAR NOT NULL, '
                    '"username" VARCHAR NOT NULL'
                    ")"
                )
            )
            conn.execute(
                text(
                    'CREATE TABLE "conversations" ('
                    '"id" INTEGER PRIMARY KEY, '
                    '"user_id" INTEGER NOT NULL, '
                    '"gemini_interaction_id" VARCHAR, '
                    '"pending_deltas_json" VARCHAR, '
                    '"title" VARCHAR NOT NULL, '
                    '"created_at" DATETIME NOT NULL, '
                    '"updated_at" DATETIME NOT NULL'
                    ")"
                )
            )

        before_cols = {
            c["name"] for c in inspect(test_engine).get_columns("conversations")
        }
        assert "gemini_interaction_model" not in before_cols

        monkeypatch.setattr(db_module, "engine", test_engine)
        monkeypatch.setattr(settings, "data_dir", tmp_path)
        db_module.init_db()

        after_cols = {
            c["name"]: c for c in inspect(test_engine).get_columns("conversations")
        }
        assert "gemini_interaction_model" in after_cols
        assert after_cols["gemini_interaction_model"]["nullable"] is True

        # Idempotent on repeated startup
        db_module.init_db()
    finally:
        test_engine.dispose()


@pytest.mark.asyncio
@respx.mock
async def test_multi_round_failover_sticks_to_secondary_model_across_rounds_and_wrapup(
    monkeypatch, viewer: User, db: Session
):
    """Round 0 failover to models[1] sends round 1 and wrap-up directly to models[1] with previous_interaction_id."""
    monkeypatch.setattr(loop_module, "MAX_TOOL_ROUNDS", 2)

    async def fake_check_media(ctx, **kwargs):
        return {"found": True, "title": kwargs.get("title")}

    monkeypatch.setitem(READ_HANDLERS, "check_media", fake_check_media)

    rebuild_calls = 0
    orig_rebuild = loop_module._build_stale_retry_input

    def spy_rebuild(*args, **kwargs):
        nonlocal rebuild_calls
        rebuild_calls += 1
        return orig_rebuild(*args, **kwargs)

    monkeypatch.setattr(loop_module, "_build_stale_retry_input", spy_rebuild)

    conv = Conversation(user_id=viewer.id or 1, title="Sticky Multi-Round")
    db.add(conv)
    db.commit()
    db.refresh(conv)

    route = respx.post(ENDPOINT).mock(
        side_effect=[
            # Round 0: models[0] returns 503 -> fails over to models[1]
            httpx.Response(503, json={"error": {"message": "primary overloaded"}}),
            _tool_round_response("int_sec_r0", "c_r0", "Dune"),
            # Round 1: goes directly to models[1] with previous_interaction_id="int_sec_r0"
            _tool_round_response("int_sec_r1", "c_r1", "Arrival"),
            # Wrap-up: goes directly to models[1] with previous_interaction_id="int_sec_r1"
            _text_response("int_sec_wrap", "Both Dune and Arrival are ready."),
        ]
    )

    ctx = ToolContext(user=viewer, session=db, conversation_id=conv.id)
    events = [ev async for ev in loop_module.run_turn(ctx, conv, "Check Dune and Arrival")]

    assert route.call_count == 4
    req0_primary = json.loads(route.calls[0].request.content)
    req0_secondary = json.loads(route.calls[1].request.content)
    req1_secondary = json.loads(route.calls[2].request.content)
    req_wrap_secondary = json.loads(route.calls[3].request.content)

    assert req0_primary["model"] == PRIMARY_MODEL
    assert req0_secondary["model"] == SECONDARY_MODEL
    assert "previous_interaction_id" not in req0_secondary

    # Round 1 went directly to SECONDARY_MODEL with native function_result & previous_interaction_id
    assert req1_secondary["model"] == SECONDARY_MODEL
    assert req1_secondary["previous_interaction_id"] == "int_sec_r0"
    assert isinstance(req1_secondary["input"], list)
    assert req1_secondary["input"][0]["type"] == "function_result"

    # Wrap-up went directly to SECONDARY_MODEL with previous_interaction_id
    assert req_wrap_secondary["model"] == SECONDARY_MODEL
    assert req_wrap_secondary["previous_interaction_id"] == "int_sec_r1"
    assert "tools" not in req_wrap_secondary
    assert isinstance(req_wrap_secondary["input"], list)
    assert req_wrap_secondary["input"][0]["type"] == "function_result"

    # Never had to rebuild transcript via _build_stale_retry_input()
    assert rebuild_calls == 0

    assert "".join(e["text"] for e in events if e.get("type") == "text") == (
        "Both Dune and Arrival are ready."
    )
    db.refresh(conv)
    assert conv.gemini_interaction_id == "int_sec_wrap"
    assert conv.gemini_interaction_model == SECONDARY_MODEL


@pytest.mark.asyncio
@respx.mock
@pytest.mark.parametrize("status_code", [429, 503])
async def test_followup_turn_uses_stored_secondary_model_first_and_falls_back_to_primary(
    viewer: User, db: Session, status_code: int
):
    """Conversation owned by models[1] calls models[1] first, then falls back to models[0] with rebuilt transcript."""
    conv = Conversation(
        user_id=viewer.id or 1,
        title="Secondary Owned",
        gemini_interaction_id="int_sec_prev",
        gemini_interaction_model=SECONDARY_MODEL,
    )
    db.add(conv)
    db.commit()
    db.refresh(conv)
    db.add(Message(conversation_id=conv.id or 1, role=MessageRole.USER, content="Do you have Dune?"))
    db.add(Message(conversation_id=conv.id or 1, role=MessageRole.ASSISTANT, content="Yes, Dune is on Plex."))
    db.commit()

    # 1. Happy path: next turn goes straight to SECONDARY_MODEL with previous_interaction_id
    route_ok = respx.post(ENDPOINT).mock(
        return_value=_text_response("int_sec_next", "Part Two is also on Plex.")
    )
    ctx = ToolContext(user=viewer, session=db, conversation_id=conv.id)
    events_ok = [ev async for ev in loop_module.run_turn(ctx, conv, "What about Part Two?")]

    assert route_ok.call_count == 1
    ok_req = json.loads(route_ok.calls[0].request.content)
    assert ok_req["model"] == SECONDARY_MODEL
    assert ok_req["previous_interaction_id"] == "int_sec_prev"
    assert ok_req["input"] == "What about Part Two?"
    assert "".join(e["text"] for e in events_ok if e.get("type") == "text") == (
        "Part Two is also on Plex."
    )
    db.refresh(conv)
    assert conv.gemini_interaction_id == "int_sec_next"
    assert conv.gemini_interaction_model == SECONDARY_MODEL
    respx.clear()

    # 2. Reverse failover: SECONDARY_MODEL returns 429/503 -> falls back to PRIMARY_MODEL without previous_interaction_id
    route_fb = respx.post(ENDPOINT).mock(
        side_effect=[
            httpx.Response(status_code, json={"error": {"message": "secondary unavailable"}}),
            _text_response("int_pri_recovered", "Yes, 4K HDR is available."),
        ]
    )
    events_fb = [ev async for ev in loop_module.run_turn(ctx, conv, "Is it in 4K?")]

    assert route_fb.call_count == 2
    first_req = json.loads(route_fb.calls[0].request.content)
    second_req = json.loads(route_fb.calls[1].request.content)

    assert first_req["model"] == SECONDARY_MODEL
    assert first_req["previous_interaction_id"] == "int_sec_next"
    assert first_req["input"] == "Is it in 4K?"

    assert second_req["model"] == PRIMARY_MODEL
    assert "previous_interaction_id" not in second_req
    assert isinstance(second_req["input"], list)
    assert second_req["input"][-1] == {
        "type": "user_input",
        "content": [{"type": "text", "text": "Is it in 4K?"}],
    }
    assert any(
        step.get("type") == "model_output"
        and any("Part Two is also on Plex." in p.get("text", "") for p in step.get("content", []))
        for step in second_req["input"]
    )

    assert "".join(e["text"] for e in events_fb if e.get("type") == "text") == (
        "Yes, 4K HDR is available."
    )
    db.refresh(conv)
    assert conv.gemini_interaction_id == "int_pri_recovered"
    assert conv.gemini_interaction_model == PRIMARY_MODEL


@pytest.mark.asyncio
@respx.mock
async def test_legacy_null_interaction_model_defaults_to_primary_model(
    viewer: User, db: Session
):
    """Legacy conversations with gemini_interaction_model=None treat models[0] as owner."""
    conv = Conversation(
        user_id=viewer.id or 1,
        title="Legacy Row",
        gemini_interaction_id="int_legacy_1",
        gemini_interaction_model=None,
    )
    db.add(conv)
    db.commit()
    db.refresh(conv)

    route = respx.post(ENDPOINT).mock(
        return_value=_text_response("int_legacy_2", "Legacy reply OK.")
    )
    ctx = ToolContext(user=viewer, session=db, conversation_id=conv.id)
    events = [ev async for ev in loop_module.run_turn(ctx, conv, "Still working?")]

    assert route.call_count == 1
    req = json.loads(route.calls[0].request.content)
    assert req["model"] == PRIMARY_MODEL
    assert req["previous_interaction_id"] == "int_legacy_1"
    assert "".join(e["text"] for e in events if e.get("type") == "text") == "Legacy reply OK."

    db.refresh(conv)
    assert conv.gemini_interaction_id == "int_legacy_2"
    assert conv.gemini_interaction_model == PRIMARY_MODEL


@pytest.mark.asyncio
@respx.mock
async def test_unconfigured_stored_model_drops_interaction_id_and_rebuilds_context(
    viewer: User, db: Session
):
    """When configured models change between deployments, drop old interaction ID and rebuild context from SQLite."""
    conv = Conversation(
        user_id=viewer.id or 1,
        title="Retired Model",
        gemini_interaction_id="int_retired_1",
        gemini_interaction_model="gemini-2.5-retired",
    )
    db.add(conv)
    db.commit()
    db.refresh(conv)
    db.add(Message(conversation_id=conv.id or 1, role=MessageRole.USER, content="Earlier question"))
    db.add(Message(conversation_id=conv.id or 1, role=MessageRole.ASSISTANT, content="Earlier answer"))
    db.commit()

    route = respx.post(ENDPOINT).mock(
        return_value=_text_response("int_fresh_1", "Fresh model answer.")
    )
    ctx = ToolContext(user=viewer, session=db, conversation_id=conv.id)
    events = [ev async for ev in loop_module.run_turn(ctx, conv, "Follow-up after upgrade")]

    assert route.call_count == 1
    req = json.loads(route.calls[0].request.content)
    assert req["model"] == PRIMARY_MODEL
    assert "previous_interaction_id" not in req
    assert req["input"] == [
        {"type": "user_input", "content": [{"type": "text", "text": "Earlier question"}]},
        {"type": "model_output", "content": [{"type": "text", "text": "Earlier answer"}]},
        {"type": "user_input", "content": [{"type": "text", "text": "Follow-up after upgrade"}]},
    ]
    assert "".join(e["text"] for e in events if e.get("type") == "text") == "Fresh model answer."

    db.refresh(conv)
    assert conv.gemini_interaction_id == "int_fresh_1"
    assert conv.gemini_interaction_model == PRIMARY_MODEL


@pytest.mark.asyncio
@respx.mock
async def test_circuit_breaker_only_records_failure_when_all_candidates_fail():
    """Circuit breaker records no failure on single-model failover, and one failure when all models fail."""
    client = GeminiClient()
    client.api_key = "test-key"
    client.models = [PRIMARY_MODEL, SECONDARY_MODEL]

    breaker.record_success()
    assert breaker.failures == 0

    # Failover from SECONDARY -> PRIMARY succeeds: breaker stays at 0 failures
    respx.post(ENDPOINT).mock(
        side_effect=[
            httpx.Response(503, json={"error": {"message": "secondary down"}}),
            _text_response("int_pri_ok", "Recovered"),
        ]
    )
    events_ok = [
        ev
        async for ev in client.stream(
            user_input="hi",
            previous_interaction_id="int_sec_old",
            previous_interaction_model=SECONDARY_MODEL,
        )
    ]
    assert events_ok[-1].kind == "complete"
    assert events_ok[-1].result is not None
    assert events_ok[-1].result.model == PRIMARY_MODEL
    assert breaker.failures == 0
    respx.clear()

    # Both models fail with server errors -> exactly one breaker failure recorded
    respx.post(ENDPOINT).mock(
        side_effect=[
            httpx.Response(503, json={"error": {"message": "secondary down"}}),
            httpx.Response(503, json={"error": {"message": "primary down"}}),
        ]
    )
    events_err = [
        ev
        async for ev in client.stream(
            user_input="hi",
            previous_interaction_id="int_sec_old",
            previous_interaction_model=SECONDARY_MODEL,
        )
    ]
    assert events_err[-1].kind == "error"
    assert events_err[-1].text == "assistant_error"
    assert breaker.failures == 1


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "failure_mode",
    [
        "http_429",
        "http_500",
        "http_503",
        "assistant_unreachable",
        "assistant_unavailable",
        "wrap_result_none",
        "wrap_result_needs_tools",
    ],
)
@pytest.mark.parametrize("locale", ["en", "el"])
async def test_max_tool_rounds_wrapup_failures_clear_interaction_state_and_allow_next_turn(
    monkeypatch, viewer: User, db: Session, failure_mode: str, locale: str
):
    """Any MAX_TOOL_ROUNDS wrap-up failure commits None for both interaction fields and keeps next turn clean."""
    monkeypatch.setattr(loop_module, "MAX_TOOL_ROUNDS", 2)

    async def fake_check_media(ctx, **kwargs):
        return {"found": True, "title": kwargs.get("title")}

    monkeypatch.setitem(READ_HANDLERS, "check_media", fake_check_media)

    viewer.locale = locale
    conv = Conversation(user_id=viewer.id or 1, title=f"Wrapup {failure_mode} {locale}")
    db.add(conv)
    db.commit()
    db.refresh(conv)

    call_num = 0
    seen_calls: list[dict] = []

    async def fake_stream(**kwargs):
        nonlocal call_num
        call_num += 1
        seen_calls.append(kwargs)
        if call_num == 1:
            yield Event(
                kind="complete",
                result=InteractionResult(
                    interaction_id="int_r0",
                    model=SECONDARY_MODEL,
                    status="requires_action",
                    function_calls=[
                        FunctionCall(id="c0", name="check_media", arguments={"title": "Dune"})
                    ],
                ),
            )
            return
        if call_num == 2:
            yield Event(
                kind="complete",
                result=InteractionResult(
                    interaction_id="int_r1_paused",
                    model=SECONDARY_MODEL,
                    status="requires_action",
                    function_calls=[
                        FunctionCall(id="c1", name="check_media", arguments={"title": "Arrival"})
                    ],
                ),
            )
            return
        if call_num == 3:
            # Wrap-up call
            assert kwargs["tools"] is None
            assert kwargs["previous_interaction_id"] == "int_r1_paused"
            assert kwargs["previous_interaction_model"] == SECONDARY_MODEL
            if failure_mode == "http_429":
                yield Event(kind="error", text="assistant_rate_limited")
            elif failure_mode in {"http_500", "http_503"}:
                yield Event(kind="error", text="assistant_error")
            elif failure_mode == "assistant_unreachable":
                yield Event(kind="error", text="assistant_unreachable")
            elif failure_mode == "assistant_unavailable":
                yield Event(kind="error", text="assistant_unavailable:30")
            elif failure_mode == "wrap_result_none":
                return
            elif failure_mode == "wrap_result_needs_tools":
                yield Event(
                    kind="complete",
                    result=InteractionResult(
                        interaction_id="int_wrap_paused_bad",
                        model=SECONDARY_MODEL,
                        status="requires_action",
                        function_calls=[
                            FunctionCall(id="c2", name="check_media", arguments={"title": "Heat"})
                        ],
                    ),
                )
            return
        # Next user turn after wrap-up failure
        yield Event(kind="text", text="Clean next turn.")
        yield Event(
            kind="complete",
            result=InteractionResult(
                interaction_id="int_next_clean",
                model=PRIMARY_MODEL,
                status="completed",
                text="Clean next turn.",
            ),
        )

    monkeypatch.setattr(loop_module.gemini, "stream", fake_stream)

    ctx = ToolContext(user=viewer, session=db, conversation_id=conv.id)
    events = [ev async for ev in loop_module.run_turn(ctx, conv, "Check Dune and Arrival")]

    full_text = "".join(e["text"] for e in events if e.get("type") == "text")
    if locale == "el":
        assert "Κοίταξα μερικά πράγματα αλλά δεν κατέληξα σε καθαρή απάντηση." in full_text
    else:
        assert "I checked a few things but couldn't get to a clear answer." in full_text

    db.expire_all()
    reloaded = db.get(Conversation, conv.id)
    assert reloaded is not None
    assert reloaded.gemini_interaction_id is None
    assert reloaded.gemini_interaction_model is None

    # Next user turn starts cleanly without previous_interaction_id and replays DB transcript
    next_events = [ev async for ev in loop_module.run_turn(ctx, reloaded, "Try again")]
    assert "".join(e["text"] for e in next_events if e.get("type") == "text") == "Clean next turn."
    next_call = seen_calls[3]
    assert next_call["previous_interaction_id"] is None
    assert next_call["previous_interaction_model"] is None
    assert isinstance(next_call["user_input"], list)

    db.expire_all()
    reloaded2 = db.get(Conversation, conv.id)
    assert reloaded2 is not None
    assert reloaded2.gemini_interaction_id == "int_next_clean"
    assert reloaded2.gemini_interaction_model == PRIMARY_MODEL


@pytest.mark.asyncio
@respx.mock
@pytest.mark.parametrize("status_code", [429, 500, 503])
async def test_max_tool_rounds_wrapup_http_errors_end_to_end_clear_state(
    monkeypatch, viewer: User, db: Session, status_code: int
):
    """End-to-end HTTP 429/500/503 across all models during wrap-up commits None for both fields."""
    monkeypatch.setattr(loop_module, "MAX_TOOL_ROUNDS", 2)

    async def fake_check_media(ctx, **kwargs):
        return {"found": True, "title": kwargs.get("title")}

    monkeypatch.setitem(READ_HANDLERS, "check_media", fake_check_media)

    viewer.locale = "en"
    conv = Conversation(user_id=viewer.id or 1, title=f"Wrapup HTTP {status_code}")
    db.add(conv)
    db.commit()
    db.refresh(conv)

    respx.post(ENDPOINT).mock(
        side_effect=[
            _tool_round_response("int_e2e_r0", "c0", "Dune"),
            _tool_round_response("int_e2e_r1", "c1", "Arrival"),
            # Both models fail on wrap-up
            httpx.Response(status_code, json={"error": {"message": "fail primary"}}),
            httpx.Response(status_code, json={"error": {"message": "fail secondary"}}),
        ]
    )

    ctx = ToolContext(user=viewer, session=db, conversation_id=conv.id)
    events = [ev async for ev in loop_module.run_turn(ctx, conv, "Check Dune and Arrival")]
    full_text = "".join(e["text"] for e in events if e.get("type") == "text")
    assert "couldn't get to a clear answer" in full_text

    db.expire_all()
    reloaded = db.get(Conversation, conv.id)
    assert reloaded is not None
    assert reloaded.gemini_interaction_id is None
    assert reloaded.gemini_interaction_model is None


@pytest.mark.asyncio
async def test_mid_turn_abort_clears_both_interaction_id_and_model(
    viewer: User, db: Session, monkeypatch
):
    """Mid-turn client disconnect while awaiting tool results clears both interaction ID and model."""
    conv = Conversation(
        user_id=viewer.id or 1,
        title="Abort Model Cleanup",
        gemini_interaction_id="int_old",
        gemini_interaction_model=PRIMARY_MODEL,
    )
    db.add(conv)
    db.commit()
    db.refresh(conv)
    conv_id = conv.id

    async def ok_read(ctx):
        return {"ok": True}

    monkeypatch.setitem(READ_HANDLERS, "get_server_load", ok_read)

    async def fake_stream(**kwargs):
        yield Event(
            kind="complete",
            result=InteractionResult(
                interaction_id="int_paused_sec",
                model=SECONDARY_MODEL,
                status="requires_action",
                function_calls=[
                    FunctionCall(id="c1", name="get_server_load", arguments={})
                ],
            ),
        )

    monkeypatch.setattr(loop_module.gemini, "stream", fake_stream)

    gen = loop_module.run_turn(ToolContext(user=viewer, session=db), conv, "check server")
    first_event = await gen.__anext__()
    assert first_event == {"type": "tool", "name": "get_server_load", "status": "running"}

    await gen.aclose()

    db.expire_all()
    reloaded = db.get(Conversation, conv_id)
    assert reloaded is not None
    assert reloaded.gemini_interaction_id is None
    assert reloaded.gemini_interaction_model is None
