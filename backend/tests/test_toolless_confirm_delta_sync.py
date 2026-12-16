"""Tests for tool-less post-confirmation synthesis and confirmation delta sync."""

from __future__ import annotations

import json

import httpx
import pytest
import respx
from sqlalchemy import inspect, text
from sqlmodel import Session, create_engine, select

from app import db as db_module
from app.agent import loop as loop_module
from app.agent.gemini import Event, FunctionCall, InteractionResult, breaker, gemini
from app.agent.handlers import ToolContext
from app.config import settings
from app.integrations.plex_discover import plex_discover
from app.integrations.pulsarr import pulsarr
from app.integrations.tautulli import tautulli
from app.models import Conversation, Message, MessageRole, User
from app.security import encrypt_token

ENDPOINT = "https://generativelanguage.googleapis.com/v1/interactions"


def sse(*frames: dict) -> bytes:
    return ("".join(f"data: {json.dumps(f, ensure_ascii=False)}\n\n" for f in frames)).encode()


def parse_sse(body: str) -> list[dict]:
    events = []
    for block in body.split("\n\n"):
        payload = "\n".join(
            line[5:].lstrip() for line in block.split("\n") if line.startswith("data:")
        )
        if payload.strip():
            events.append(json.loads(payload))
    return events


@pytest.fixture(autouse=True)
def stub_env(monkeypatch):
    async def fake_activity():
        return {"stream_count": "0", "total_bandwidth": 0, "sessions": []}

    monkeypatch.setattr(tautulli, "get_activity", fake_activity)
    monkeypatch.setattr(type(tautulli), "configured", property(lambda self: True))
    monkeypatch.setattr(pulsarr, "base_url", None)
    monkeypatch.setattr(pulsarr, "api_key", None)
    monkeypatch.setattr(gemini, "api_key", "test-key")
    breaker.record_success()


@respx.mock
def test_post_confirmation_synthesis_omits_tools_google_search_and_tool_choice(
    as_viewer, viewer: User, db: Session, monkeypatch
):
    """When a write tool emits a confirmation card, the synthesis call sends no tools or google_search."""
    monkeypatch.setattr(settings, "gemini_enable_google_search", True)

    viewer.plex_token_encrypted = encrypt_token("token-abc")
    db.add(viewer)
    db.commit()

    async def fake_search(query, token, *, media_type=None, limit=6):
        return [
            {
                "title": "Dune: Part Two",
                "year": 2024,
                "media_type": "movie",
                "rating_key": "rk-1",
                "guid": "plex://movie/x",
                "summary": "",
                "thumb": None,
            }
        ]

    monkeypatch.setattr(plex_discover, "search", fake_search)

    route = respx.post(ENDPOINT).mock(
        side_effect=[
            httpx.Response(
                200,
                content=sse(
                    {"event_type": "interaction.created", "id": "int_1"},
                    {
                        "event_type": "interaction.completed",
                        "interaction": {
                            "id": "int_1",
                            "status": "requires_action",
                            "steps": [
                                {
                                    "type": "function_call",
                                    "id": "c1",
                                    "name": "request_media",
                                    "arguments": {"title": "Dune Part Two"},
                                }
                            ],
                        },
                    },
                ),
                headers={"content-type": "text/event-stream"},
            ),
            httpx.Response(
                200,
                content=sse(
                    {"event_type": "step.delta", "index": 0, "delta": {"text": "Confirm below."}},
                    {
                        "event_type": "interaction.completed",
                        "interaction": {"id": "int_2", "status": "completed", "steps": []},
                    },
                ),
                headers={"content-type": "text/event-stream"},
            ),
        ]
    )

    resp = as_viewer.post("/api/chat/stream", json={"message": "Request Dune Part Two"})
    assert resp.status_code == 200
    events = parse_sse(resp.text)
    assert any(e["type"] == "confirmation" and e["kind"] == "request_media" for e in events)
    assert events[-1]["type"] == "done"

    assert len(route.calls) == 2

    # Round 0 had tools + google_search + validated tool_choice.
    first_req = json.loads(route.calls[0].request.content)
    assert "tools" in first_req
    assert any(t.get("type") == "google_search" for t in first_req["tools"])
    assert first_req["generation_config"].get("tool_choice") == {
        "allowed_tools": {"mode": "validated"}
    }

    # Round 1 (post-confirmation synthesis) must send zero tools, no google_search, no tool_choice.
    second_req = json.loads(route.calls[1].request.content)
    assert "tools" not in second_req
    assert "tool_choice" not in second_req.get("generation_config", {})
    assert second_req["previous_interaction_id"] == "int_1"


@pytest.mark.asyncio
async def test_post_confirmation_synthesis_ends_loop_even_if_model_requests_more_tools(
    viewer: User, db: Session, monkeypatch
):
    """The tool loop must stop after post-confirmation synthesis even if the model returns needs_tools."""
    conv = Conversation(user_id=viewer.id or 1, title="Loop End Test")
    db.add(conv)
    db.commit()
    db.refresh(conv)

    stream_calls: list[dict] = []

    async def fake_stream(
        *, user_input, system_instruction, tools, previous_interaction_id=None, **_kwargs
    ):
        stream_calls.append(
            {
                "tools": tools,
                "previous_interaction_id": previous_interaction_id,
            }
        )
        if len(stream_calls) == 1:
            yield Event(
                kind="complete",
                result=InteractionResult(
                    interaction_id="int_p1",
                    status="requires_action",
                    function_calls=[
                        FunctionCall(
                            id="c_esc",
                            name="contact_owner",
                            arguments={"summary": "Stream stuck"},
                        )
                    ],
                ),
            )
        else:
            # Misbehaving model attempts another tool call despite tools=None
            yield Event(
                kind="complete",
                result=InteractionResult(
                    interaction_id="int_p2",
                    status="requires_action",
                    function_calls=[
                        FunctionCall(id="c_extra", name="get_server_load", arguments={})
                    ],
                ),
            )

    monkeypatch.setattr(loop_module.gemini, "stream", fake_stream)
    ctx = ToolContext(user=viewer, session=db, conversation_id=conv.id)
    events = [ev async for ev in loop_module.run_turn(ctx, conv, "Notify owner")]

    # Exactly 2 Gemini calls: tool round + synthesis round (no 3rd round).
    assert len(stream_calls) == 2
    assert stream_calls[0]["tools"] is not None
    assert stream_calls[1]["tools"] is None
    assert any(e["type"] == "confirmation" and e["kind"] == "contact_owner" for e in events)
    # Fallback text is emitted when synthesis produced no text.
    assert any(e["type"] == "text" and e["text"].strip() for e in events)
    assert events[-1]["type"] == "done"
    # We must not persist a dangling requires_action interaction_id.
    assert conv.gemini_interaction_id is None


@respx.mock
def test_confirm_preserves_interaction_id_and_next_turn_uses_delta_without_replay(
    as_viewer, viewer: User, db: Session, monkeypatch
):
    """POST /confirm keeps gemini_interaction_id; next turn sends compact delta without DB replay."""
    viewer.plex_token_encrypted = encrypt_token("token-abc")
    viewer.locale = "en"
    db.add(viewer)
    db.commit()

    async def fake_search(query, token, *, media_type=None, limit=6):
        return [
            {
                "title": "Dune: Part Two",
                "year": 2024,
                "media_type": "movie",
                "rating_key": "rk-1",
                "guid": "plex://movie/x",
                "summary": "",
                "thumb": None,
            }
        ]

    async def fake_add(rating_key, token):
        return True

    monkeypatch.setattr(plex_discover, "search", fake_search)
    monkeypatch.setattr(plex_discover, "add_to_watchlist", fake_add)

    stale_replay_calls = 0
    orig_build_stale = loop_module._build_stale_retry_input

    def spy_build_stale(*args, **kwargs):
        nonlocal stale_replay_calls
        stale_replay_calls += 1
        return orig_build_stale(*args, **kwargs)

    monkeypatch.setattr(loop_module, "_build_stale_retry_input", spy_build_stale)

    route = respx.post(ENDPOINT).mock(
        side_effect=[
            # Turn 1 round 0: request_media
            httpx.Response(
                200,
                content=sse(
                    {"event_type": "interaction.created", "id": "int_1"},
                    {
                        "event_type": "interaction.completed",
                        "interaction": {
                            "id": "int_1",
                            "status": "requires_action",
                            "steps": [
                                {
                                    "type": "function_call",
                                    "id": "c1",
                                    "name": "request_media",
                                    "arguments": {"title": "Dune Part Two"},
                                }
                            ],
                        },
                    },
                ),
                headers={"content-type": "text/event-stream"},
            ),
            # Turn 1 round 1: tool-less synthesis
            httpx.Response(
                200,
                content=sse(
                    {"event_type": "step.delta", "index": 0, "delta": {"text": "Tap confirm below."}},
                    {
                        "event_type": "interaction.completed",
                        "interaction": {"id": "int_2", "status": "completed", "steps": []},
                    },
                ),
                headers={"content-type": "text/event-stream"},
            ),
            # Turn 2: follow-up using preserved interaction_id + delta
            httpx.Response(
                200,
                content=sse(
                    {"event_type": "step.delta", "index": 0, "delta": {"text": "It is queued now."}},
                    {
                        "event_type": "interaction.completed",
                        "interaction": {"id": "int_3", "status": "completed", "steps": []},
                    },
                ),
                headers={"content-type": "text/event-stream"},
            ),
        ]
    )

    resp1 = as_viewer.post("/api/chat/stream", json={"message": "Request Dune Part Two"})
    assert resp1.status_code == 200
    events1 = parse_sse(resp1.text)
    conf = next(e for e in events1 if e["type"] == "confirmation")
    conv_id = next(e["conversation_id"] for e in events1 if e["type"] == "done")

    # Confirm the card
    confirm_res = as_viewer.post(
        "/api/chat/confirm",
        json={"token": conf["token"], "rating_key": "rk-1"},
    )
    assert confirm_res.status_code == 200
    confirm_body = confirm_res.json()
    assert confirm_body["ok"] is True
    assert "_confirmation_kind" not in confirm_body

    db.expire_all()
    conv = db.get(Conversation, conv_id)
    assert conv is not None
    assert conv.gemini_interaction_id == "int_2"
    deltas = json.loads(conv.pending_deltas_json or "[]")
    assert len(deltas) == 1
    assert deltas[0]["status"] == "confirmed"
    assert deltas[0]["kind"] == "request_media"
    assert "Dune: Part Two" in deltas[0]["outcome"]

    # Send follow-up user turn
    resp2 = as_viewer.post(
        "/api/chat/stream",
        json={"conversation_id": conv_id, "message": "When will it arrive?"},
    )
    assert resp2.status_code == 200
    assert stale_replay_calls == 0

    turn2_req = json.loads(route.calls[2].request.content)
    assert turn2_req["previous_interaction_id"] == "int_2"
    assert isinstance(turn2_req["input"], str)
    assert "[Recent Confirmation Outcomes]" in turn2_req["input"]
    assert "confirmed (request_media)" in turn2_req["input"]
    assert "Dune: Part Two" in turn2_req["input"]
    assert turn2_req["input"].endswith("When will it arrive?")

    # Queue is cleared after the turn completes
    db.expire_all()
    conv = db.get(Conversation, conv_id)
    assert conv is not None
    assert conv.gemini_interaction_id == "int_3"
    assert conv.pending_deltas_json is None


@pytest.mark.asyncio
async def test_multiple_deltas_preserved_and_bounded(viewer: User, db: Session):
    """Multiple confirmations/cancellations queue in order and stay bounded to MAX_PENDING_CONFIRMATION_DELTAS."""
    conv = Conversation(user_id=viewer.id or 1, title="Bounded Deltas", gemini_interaction_id="int_10")
    db.add(conv)
    db.commit()
    db.refresh(conv)

    total = loop_module.MAX_PENDING_CONFIRMATION_DELTAS + 5
    for idx in range(total):
        status_val = "confirmed" if idx % 2 == 0 else "cancelled"
        loop_module.append_confirmation_delta(
            conv,
            status=status_val,
            kind="request_media",
            outcome=f"Outcome #{idx} " + ("x" * 400),
        )

    deltas = loop_module.load_pending_confirmation_deltas(conv)
    assert len(deltas) == loop_module.MAX_PENDING_CONFIRMATION_DELTAS
    assert deltas[0]["outcome"].startswith("Outcome #5 ")
    assert deltas[-1]["outcome"].startswith(f"Outcome #{total - 1} ")
    assert all(len(d["outcome"]) <= loop_module.MAX_DELTA_OUTCOME_CHARS for d in deltas)


@pytest.mark.asyncio
async def test_stale_interaction_fallback_clears_deltas_without_duplicating_outcomes(
    viewer: User, db: Session, monkeypatch
):
    """If Gemini returns stale_interaction on the next turn, DB replay does not duplicate confirmation outcomes."""
    conv = Conversation(
        user_id=viewer.id or 1,
        title="Stale Delta Fallback",
        gemini_interaction_id="int_expired",
    )
    db.add(conv)
    db.commit()
    db.refresh(conv)

    outcome_text = "Added Dune: Part Two to your watchlist."
    db.add(Message(conversation_id=conv.id or 1, role=MessageRole.USER, content="Request Dune"))
    db.add(Message(conversation_id=conv.id or 1, role=MessageRole.ASSISTANT, content="Tap confirm below."))
    db.add(Message(conversation_id=conv.id or 1, role=MessageRole.ASSISTANT, content=outcome_text))
    loop_module.append_confirmation_delta(
        conv, status="confirmed", kind="request_media", outcome=outcome_text
    )
    db.add(conv)
    db.commit()

    seen_calls: list[dict] = []

    async def fake_stream(user_input=None, previous_interaction_id=None, **_kwargs):
        seen_calls.append({"input": user_input, "prev": previous_interaction_id})
        if len(seen_calls) == 1:
            yield Event(kind="error", text="stale_interaction")
        else:
            yield Event(kind="text", text="All good, it's in your watchlist.")
            yield Event(
                kind="complete",
                result=InteractionResult(
                    interaction_id="int_recovered",
                    status="completed",
                    text="All good, it's in your watchlist.",
                ),
            )

    monkeypatch.setattr(loop_module.gemini, "stream", fake_stream)
    ctx = ToolContext(user=viewer, session=db, conversation_id=conv.id)
    events = [ev async for ev in loop_module.run_turn(ctx, conv, "Is it downloading?")]

    assert len(seen_calls) == 2
    # First attempt used preserved interaction_id + delta block
    assert seen_calls[0]["prev"] == "int_expired"
    assert "[Recent Confirmation Outcomes]" in seen_calls[0]["input"]

    # Second attempt fell back to DB transcript with previous_interaction_id=None
    assert seen_calls[1]["prev"] is None
    steps = seen_calls[1]["input"]
    assert isinstance(steps, list)
    serialized = json.dumps(steps, ensure_ascii=False)
    assert "[Recent Confirmation Outcomes]" not in serialized
    # The outcome appears exactly once (from the persisted DB message), not duplicated.
    assert serialized.count(outcome_text) == 1
    assert steps[-1] == {
        "type": "user_input",
        "content": [{"type": "text", "text": "Is it downloading?"}],
    }

    assert any(e.get("type") == "text" for e in events)
    assert conv.gemini_interaction_id == "int_recovered"
    assert conv.pending_deltas_json is None


@pytest.mark.asyncio
async def test_transient_error_preserves_pending_deltas_for_retry(
    viewer: User, db: Session, monkeypatch
):
    """If a follow-up turn fails before completing (e.g. 429), queued deltas stay intact for retry."""
    conv = Conversation(
        user_id=viewer.id or 1,
        title="Transient Error",
        gemini_interaction_id="int_ok",
    )
    loop_module.append_confirmation_delta(
        conv, status="cancelled", kind="contact_owner", outcome="You cancelled that action."
    )
    db.add(conv)
    db.commit()
    db.refresh(conv)

    async def fake_rate_limited(**_kwargs):
        yield Event(kind="error", text="assistant_rate_limited")

    monkeypatch.setattr(loop_module.gemini, "stream", fake_rate_limited)
    ctx = ToolContext(user=viewer, session=db, conversation_id=conv.id)
    events = [ev async for ev in loop_module.run_turn(ctx, conv, "Hello again")]
    assert events[-1] == {"type": "error", "code": "assistant_rate_limited"}

    db.expire_all()
    reloaded = db.get(Conversation, conv.id)
    assert reloaded is not None
    assert reloaded.gemini_interaction_id == "int_ok"
    assert len(loop_module.load_pending_confirmation_deltas(reloaded)) == 1


def test_init_db_migrates_existing_conversations_table_with_pending_deltas_json(
    tmp_path, monkeypatch
):
    """init_db automatically adds pending_deltas_json to an existing SQLite conversations table."""
    db_file = tmp_path / "legacy.db"
    test_engine = create_engine(
        f"sqlite:///{db_file}",
        connect_args={"check_same_thread": False},
    )
    try:
        # Create a legacy conversations table without pending_deltas_json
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
                    '"title" VARCHAR NOT NULL, '
                    '"created_at" DATETIME NOT NULL, '
                    '"updated_at" DATETIME NOT NULL'
                    ")"
                )
            )

        before_cols = {c["name"] for c in inspect(test_engine).get_columns("conversations")}
        assert "pending_deltas_json" not in before_cols

        monkeypatch.setattr(db_module, "engine", test_engine)
        monkeypatch.setattr(settings, "data_dir", tmp_path)
        db_module.init_db()

        after_cols = {c["name"]: c for c in inspect(test_engine).get_columns("conversations")}
        assert "pending_deltas_json" in after_cols
        assert after_cols["pending_deltas_json"]["nullable"] is True

        # Idempotent on repeated startup
        db_module.init_db()
    finally:
        test_engine.dispose()
