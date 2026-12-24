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


@pytest.mark.asyncio
async def test_confirmation_token_activates_after_commit_and_emits_before_done(
    viewer: User, db: Session, monkeypatch
):
    """Message with confirmations_json commits before pending.add activates the token and before SSE confirmation."""
    conv = Conversation(user_id=viewer.id or 1, title="Activation Order")
    db.add(conv)
    db.commit()
    db.refresh(conv)

    add_snapshots: list[dict] = []
    add_called_during_synthesis = False
    orig_add = loop_module.pending.add

    def spy_add(user_id: int, conversation_id: int, payload: dict, *, token: str | None = None) -> str:
        # Inspect SQLite from an independent session at the exact moment pending.add is invoked.
        with Session(db.get_bind()) as check_session:
            msgs = check_session.exec(
                select(Message)
                .where(Message.conversation_id == conversation_id)
                .order_by(Message.id.asc())
            ).all()
            persisted_tokens = []
            for m in msgs:
                if m.confirmations_json:
                    for item in json.loads(m.confirmations_json):
                        persisted_tokens.append(item.get("token"))
        add_snapshots.append({"token": token, "persisted_tokens": persisted_tokens})
        return orig_add(user_id, conversation_id, payload, token=token)

    monkeypatch.setattr(loop_module.pending, "add", spy_add)

    call_count = 0

    async def fake_stream(**_kwargs):
        nonlocal call_count, add_called_during_synthesis
        call_count += 1
        if call_count == 1:
            yield Event(
                kind="complete",
                result=InteractionResult(
                    interaction_id="int_order_1",
                    status="requires_action",
                    function_calls=[
                        FunctionCall(
                            id="c_esc",
                            name="contact_owner",
                            arguments={"summary": "Buffering on 4K"},
                        )
                    ],
                ),
            )
        else:
            # During post-confirmation synthesis, token must NOT be live yet.
            add_called_during_synthesis = len(add_snapshots) > 0
            yield Event(kind="text", text="Please confirm below to notify the owner.")
            yield Event(
                kind="complete",
                result=InteractionResult(
                    interaction_id="int_order_2",
                    status="completed",
                    text="Please confirm below to notify the owner.",
                ),
            )

    monkeypatch.setattr(loop_module.gemini, "stream", fake_stream)
    ctx = ToolContext(user=viewer, session=db, conversation_id=conv.id)
    events = [ev async for ev in loop_module.run_turn(ctx, conv, "Tell the owner it buffers")]

    assert add_called_during_synthesis is False
    assert len(add_snapshots) == 1
    activated_token = add_snapshots[0]["token"]
    assert activated_token is not None
    assert activated_token in add_snapshots[0]["persisted_tokens"]

    # SSE event order: text comes before confirmation, confirmation comes immediately before done.
    event_types = [e["type"] for e in events]
    text_idx = event_types.index("text")
    conf_idx = event_types.index("confirmation")
    done_idx = event_types.index("done")
    assert text_idx < conf_idx
    assert conf_idx == done_idx - 1
    assert events[conf_idx]["token"] == activated_token

    # Cleanup live token from global store
    loop_module.pending.consume(activated_token)


@respx.mock
def test_immediate_confirm_and_cancel_sync_persisted_card_and_preserve_reload_order(
    as_viewer, viewer: User, db: Session, monkeypatch
):
    """Confirming or cancelling right after SSE confirmation updates the persisted card before the outcome message."""
    viewer.plex_token_encrypted = encrypt_token("token-abc")
    viewer.locale = "en"
    db.add(viewer)
    db.commit()

    async def fake_search(query, token, *, media_type=None, limit=6):
        return [
            {
                "title": "Interstellar",
                "year": 2014,
                "media_type": "movie",
                "rating_key": "rk-interstellar",
                "guid": "plex://movie/interstellar",
                "summary": "",
                "thumb": None,
            }
        ]

    async def fake_add(rating_key, token):
        return True

    monkeypatch.setattr(plex_discover, "search", fake_search)
    monkeypatch.setattr(plex_discover, "add_to_watchlist", fake_add)

    respx.post(ENDPOINT).mock(
        side_effect=[
            # Turn 1: request_media -> synthesis
            httpx.Response(
                200,
                content=sse(
                    {"event_type": "interaction.created", "id": "int_r1"},
                    {
                        "event_type": "interaction.completed",
                        "interaction": {
                            "id": "int_r1",
                            "status": "requires_action",
                            "steps": [
                                {
                                    "type": "function_call",
                                    "id": "c1",
                                    "name": "request_media",
                                    "arguments": {"title": "Interstellar"},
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
                    {"event_type": "step.delta", "index": 0, "delta": {"text": "Ready to add Interstellar."}},
                    {
                        "event_type": "interaction.completed",
                        "interaction": {"id": "int_r2", "status": "completed", "steps": []},
                    },
                ),
                headers={"content-type": "text/event-stream"},
            ),
            # Turn 2: contact_owner -> synthesis
            httpx.Response(
                200,
                content=sse(
                    {"event_type": "interaction.created", "id": "int_r3"},
                    {
                        "event_type": "interaction.completed",
                        "interaction": {
                            "id": "int_r3",
                            "status": "requires_action",
                            "steps": [
                                {
                                    "type": "function_call",
                                    "id": "c2",
                                    "name": "contact_owner",
                                    "arguments": {"summary": "Subtitles missing"},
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
                    {"event_type": "step.delta", "index": 0, "delta": {"text": "Ready to contact owner."}},
                    {
                        "event_type": "interaction.completed",
                        "interaction": {"id": "int_r4", "status": "completed", "steps": []},
                    },
                ),
                headers={"content-type": "text/event-stream"},
            ),
        ]
    )

    # Turn 1: confirm immediately
    resp1 = as_viewer.post("/api/chat/stream", json={"message": "Request Interstellar"})
    assert resp1.status_code == 200
    events1 = parse_sse(resp1.text)
    conf1 = next(e for e in events1 if e["type"] == "confirmation")
    conv_id = next(e["conversation_id"] for e in events1 if e["type"] == "done")

    confirm_resp = as_viewer.post(
        "/api/chat/confirm",
        json={"token": conf1["token"], "rating_key": "rk-interstellar"},
    )
    assert confirm_resp.status_code == 200
    assert confirm_resp.json()["ok"] is True

    detail1 = as_viewer.get(f"/api/chat/conversations/{conv_id}")
    assert detail1.status_code == 200
    msgs1 = detail1.json()["messages"]
    card_idx1 = next(
        i for i, m in enumerate(msgs1)
        if any(c.get("token") == conf1["token"] for c in m.get("confirmations", []))
    )
    outcome_idx1 = next(
        i for i, m in enumerate(msgs1)
        if m["role"] == "assistant" and "Interstellar" in m["content"] and i != card_idx1
    )
    assert card_idx1 < outcome_idx1
    assert msgs1[card_idx1]["confirmations"][0]["state"] == "resolved"

    # Turn 2: cancel immediately
    resp2 = as_viewer.post(
        "/api/chat/stream",
        json={"conversation_id": conv_id, "message": "Notify owner"},
    )
    assert resp2.status_code == 200
    events2 = parse_sse(resp2.text)
    conf2 = next(e for e in events2 if e["type"] == "confirmation")

    cancel_resp = as_viewer.post(
        "/api/chat/confirm/cancel",
        json={"token": conf2["token"]},
    )
    assert cancel_resp.status_code == 200
    assert cancel_resp.json()["ok"] is True

    detail2 = as_viewer.get(f"/api/chat/conversations/{conv_id}")
    assert detail2.status_code == 200
    msgs2 = detail2.json()["messages"]
    card_idx2 = next(
        i for i, m in enumerate(msgs2)
        if any(c.get("token") == conf2["token"] for c in m.get("confirmations", []))
    )
    outcome_idx2 = next(
        i for i, m in enumerate(msgs2)
        if m["role"] == "assistant" and "cancelled" in m["content"].lower()
    )
    assert card_idx2 < outcome_idx2
    assert msgs2[card_idx2]["confirmations"][0]["state"] == "cancelled"


@pytest.mark.asyncio
async def test_concurrent_confirmation_delta_during_stream_survives_and_reaches_next_turn(
    viewer: User, db: Session, monkeypatch
):
    """A confirmation delta appended in another session mid-stream survives commit and reaches the next turn."""
    conv = Conversation(
        user_id=viewer.id or 1,
        title="Concurrent Delta",
        gemini_interaction_id="int_10",
    )
    initial_delta_id = loop_module.append_confirmation_delta(
        conv,
        status="confirmed",
        kind="request_media",
        outcome="Added Arrival to your watchlist.",
    )
    db.add(conv)
    db.commit()
    db.refresh(conv)

    seen_inputs: list[str] = []
    concurrent_delta_id: str | None = None

    async def fake_stream(*, user_input, previous_interaction_id=None, **_kwargs):
        nonlocal concurrent_delta_id
        seen_inputs.append(str(user_input))
        if len(seen_inputs) == 1:
            # Simulate a concurrent /confirm or /confirm/cancel request in an independent session
            # while Turn 1 is actively streaming.
            with Session(db.get_bind()) as concurrent_session:
                other_conv = concurrent_session.get(Conversation, conv.id)
                assert other_conv is not None
                concurrent_delta_id = loop_module.append_confirmation_delta(
                    other_conv,
                    status="cancelled",
                    kind="contact_owner",
                    outcome="You cancelled that action.",
                )
                concurrent_session.add(other_conv)
                concurrent_session.commit()

            yield Event(kind="text", text="Turn 1 reply.")
            yield Event(
                kind="complete",
                result=InteractionResult(
                    interaction_id="int_11",
                    status="completed",
                    text="Turn 1 reply.",
                ),
            )
        else:
            yield Event(kind="text", text="Turn 2 reply.")
            yield Event(
                kind="complete",
                result=InteractionResult(
                    interaction_id="int_12",
                    status="completed",
                    text="Turn 2 reply.",
                ),
            )

    monkeypatch.setattr(loop_module.gemini, "stream", fake_stream)
    ctx = ToolContext(user=viewer, session=db, conversation_id=conv.id)

    # Turn 1 consumes initial_delta_id, while concurrent_delta_id is appended mid-stream.
    events1 = [ev async for ev in loop_module.run_turn(ctx, conv, "First question")]
    assert events1[-1]["type"] == "done"

    assert "[Recent Confirmation Outcomes]" in seen_inputs[0]
    assert "Added Arrival to your watchlist." in seen_inputs[0]
    assert "You cancelled that action." not in seen_inputs[0]

    # After Turn 1 commits, initial_delta_id is gone, concurrent_delta_id survives,
    # and gemini_interaction_id was not clobbered by refresh.
    db.expire_all()
    reloaded = db.get(Conversation, conv.id)
    assert reloaded is not None
    assert reloaded.gemini_interaction_id == "int_11"
    remaining = loop_module.load_pending_confirmation_deltas(reloaded)
    assert len(remaining) == 1
    assert remaining[0]["id"] == concurrent_delta_id
    assert remaining[0]["id"] != initial_delta_id
    assert remaining[0]["status"] == "cancelled"

    # Turn 2 receives the surviving concurrent delta in [Recent Confirmation Outcomes].
    events2 = [ev async for ev in loop_module.run_turn(ctx, reloaded, "Second question")]
    assert events2[-1]["type"] == "done"
    assert "[Recent Confirmation Outcomes]" in seen_inputs[1]
    assert "cancelled (contact_owner): You cancelled that action." in seen_inputs[1]
    assert "Added Arrival" not in seen_inputs[1]

    db.expire_all()
    final_conv = db.get(Conversation, conv.id)
    assert final_conv is not None
    assert final_conv.gemini_interaction_id == "int_12"
    assert final_conv.pending_deltas_json is None


def test_delete_conversation_revokes_live_pending_tokens(as_viewer, viewer: User, db: Session):
    """Deleting a conversation revokes its active tokens in pending without affecting other conversations."""
    conv1 = Conversation(user_id=viewer.id or 1, title="To Delete")
    conv2 = Conversation(user_id=viewer.id or 1, title="Keep Alive")
    db.add(conv1)
    db.add(conv2)
    db.commit()
    db.refresh(conv1)
    db.refresh(conv2)

    tok1 = loop_module.pending.add(
        viewer.id or 1, conv1.id or 0, {"kind": "contact_owner", "summary": "A"}
    )
    tok2 = loop_module.pending.add(
        viewer.id or 1, conv2.id or 0, {"kind": "contact_owner", "summary": "B"}
    )
    try:
        resp = as_viewer.delete(f"/api/chat/conversations/{conv1.id}")
        assert resp.status_code == 200
        assert resp.json() == {"status": "deleted"}

        assert loop_module.pending.claim(tok1, viewer.id or 1) is None
        claimed2 = loop_module.pending.claim(tok2, viewer.id or 1)
        assert claimed2 is not None
        assert claimed2["conversation_id"] == conv2.id
    finally:
        loop_module.pending.consume(tok1)
        loop_module.pending.consume(tok2)


@pytest.mark.asyncio
async def test_non_retryable_confirm_failure_queues_failed_delta_for_next_turn(
    as_viewer, viewer: User, db: Session, monkeypatch
):
    """Non-retryable confirmation failures queue a failed delta with kind and outcome for Gemini."""
    viewer.locale = "en"
    db.add(viewer)
    db.commit()

    conv = Conversation(
        user_id=viewer.id or 1,
        title="Failed Confirm Deltas",
        gemini_interaction_id="int_prev",
    )
    db.add(conv)
    db.commit()
    db.refresh(conv)

    # 1. Early terminal failure: unauthorized admin_* action
    admin_tok = loop_module.pending.add(
        viewer.id or 1,
        conv.id or 0,
        {"kind": "admin_invite_plex_user", "email": "friend@example.com"},
    )
    resp_admin = as_viewer.post("/api/chat/confirm", json={"token": admin_tok})
    assert resp_admin.status_code == 200
    body_admin = resp_admin.json()
    assert body_admin["ok"] is False
    assert body_admin["retryable"] is False
    assert "_confirmation_kind" not in body_admin

    # 2. Early terminal failure: unavailable handler
    unavail_tok = loop_module.pending.add(
        viewer.id or 1,
        conv.id or 0,
        {"kind": "legacy_removed_action"},
    )
    resp_unavail = as_viewer.post("/api/chat/confirm", json={"token": unavail_tok})
    assert resp_unavail.status_code == 200
    body_unavail = resp_unavail.json()
    assert body_unavail["ok"] is False
    assert body_unavail["retryable"] is False
    assert "_confirmation_kind" not in body_unavail

    # 3. Real production handler: execute_request_media with unlinked Plex account
    #    Persist a pending confirmation card so we verify reload-safe card closure
    #    and failure receipt Message persistence alongside Gemini delta queueing.
    req_tok = loop_module.pending.add(
        viewer.id or 1,
        conv.id or 0,
        {
            "kind": "request_media",
            "candidates": [
                {
                    "title": "Dune: Part Two",
                    "year": 2024,
                    "media_type": "movie",
                    "rating_key": "rk-2024",
                }
            ],
        },
    )
    card_msg = Message(
        conversation_id=conv.id or 0,
        role=MessageRole.ASSISTANT,
        content="Confirm requesting Dune: Part Two?",
        confirmations_json=json.dumps(
            [
                {
                    "token": req_tok,
                    "kind": "request_media",
                    "state": "pending",
                }
            ]
        ),
    )
    db.add(card_msg)
    db.commit()
    db.refresh(card_msg)

    resp_req = as_viewer.post(
        "/api/chat/confirm",
        json={"token": req_tok, "rating_key": "rk-2024"},
    )
    assert resp_req.status_code == 200
    body_req = resp_req.json()
    assert body_req["ok"] is False
    assert body_req["retryable"] is False
    assert "no longer linked" in body_req["message"]
    assert "_confirmation_kind" not in body_req

    # 4. Real production handler: execute_request_subtitles raising SubtitleError
    from app import subtitles as subtitles_mod

    async def _raise_nothing_to_do(*_args, **_kwargs):
        raise subtitles_mod.SubtitleError("nothing_to_do")

    monkeypatch.setattr(subtitles_mod, "submit", _raise_nothing_to_do)
    sub_tok = loop_module.pending.add(
        viewer.id or 1,
        conv.id or 0,
        {
            "kind": "request_subtitles",
            "item": {"title": "Arrival", "media_type": "movie", "tmdb_id": 329865},
            "season": None,
            "episodes": None,
        },
    )
    resp_sub = as_viewer.post("/api/chat/confirm", json={"token": sub_tok})
    assert resp_sub.status_code == 200
    body_sub = resp_sub.json()
    assert body_sub["ok"] is False
    assert body_sub["retryable"] is False
    assert "_confirmation_kind" not in body_sub

    db.expire_all()
    reloaded = db.get(Conversation, conv.id)
    assert reloaded is not None

    # Card synced to cancelled in DB so reload cannot re-click it
    reloaded_card_msg = db.get(Message, card_msg.id)
    assert reloaded_card_msg is not None
    card_confirmations = json.loads(reloaded_card_msg.confirmations_json or "[]")
    assert card_confirmations[0]["state"] == "cancelled"
    assert "no longer linked" in (card_confirmations[0].get("outcome") or "")

    # Failure receipt Message persisted for each terminal failure
    assistant_msgs = [
        m.content
        for m in db.exec(
            select(Message).where(Message.conversation_id == conv.id)
        ).all()
        if m.role == MessageRole.ASSISTANT
    ]
    assert any("no longer linked" in content for content in assistant_msgs)

    deltas = loop_module.load_pending_confirmation_deltas(reloaded)
    assert len(deltas) == 4
    assert deltas[0]["status"] == "failed"
    assert deltas[0]["kind"] == "admin_invite_plex_user"
    assert "Admin privileges" in deltas[0]["outcome"]
    assert deltas[1]["status"] == "failed"
    assert deltas[1]["kind"] == "legacy_removed_action"
    assert "no longer available" in deltas[1]["outcome"]
    assert deltas[2]["status"] == "failed"
    assert deltas[2]["kind"] == "request_media"
    assert "no longer linked" in deltas[2]["outcome"]
    assert deltas[3]["status"] == "failed"
    assert deltas[3]["kind"] == "request_subtitles"
    assert deltas[3]["outcome"] == body_sub["message"]

    # Verify the queued failure deltas reach the next Gemini turn and clear afterwards.
    seen_inputs: list[str] = []

    async def fake_stream(*, user_input, previous_interaction_id=None, **_kwargs):
        seen_inputs.append(str(user_input))
        yield Event(kind="text", text="Understood, those actions could not run.")
        yield Event(
            kind="complete",
            result=InteractionResult(
                interaction_id="int_next",
                status="completed",
                text="Understood, those actions could not run.",
            ),
        )

    monkeypatch.setattr(loop_module.gemini, "stream", fake_stream)
    ctx = ToolContext(user=viewer, session=db, conversation_id=reloaded.id)
    events = [ev async for ev in loop_module.run_turn(ctx, reloaded, "What happened?")]
    assert events[-1]["type"] == "done"

    assert len(seen_inputs) == 1
    assert "[Recent Confirmation Outcomes]" in seen_inputs[0]
    assert "failed (admin_invite_plex_user): Admin privileges" in seen_inputs[0]
    assert "failed (legacy_removed_action): That action is no longer available." in seen_inputs[0]
    assert "failed (request_media): Your Plex account is no longer linked." in seen_inputs[0]
    assert f"failed (request_subtitles): {body_sub['message']}" in seen_inputs[0]

    db.expire_all()
    final_conv = db.get(Conversation, conv.id)
    assert final_conv is not None
    assert final_conv.pending_deltas_json is None


def test_confirm_expired_or_missing_conversation_skips_delta_writes_cleanly(
    as_viewer, viewer: User, db: Session
):
    """Expired tokens and tokens without a valid conversation skip delta writes without errors."""
    conv = Conversation(user_id=viewer.id or 1, title="Untouched")
    db.add(conv)
    db.commit()
    db.refresh(conv)

    # Expired / unknown token
    resp_expired = as_viewer.post("/api/chat/confirm", json={"token": "expired-token"})
    assert resp_expired.status_code == 200
    assert resp_expired.json()["ok"] is False
    assert resp_expired.json()["retryable"] is False

    # Non-retryable failure with no conversation_id (None)
    tok_no_conv = loop_module.pending.add(
        viewer.id or 1,
        None,  # type: ignore[arg-type]
        {"kind": "admin_invite_plex_user", "email": "x@example.com"},
    )
    resp_no_conv = as_viewer.post("/api/chat/confirm", json={"token": tok_no_conv})
    assert resp_no_conv.status_code == 200
    assert resp_no_conv.json()["ok"] is False
    assert resp_no_conv.json()["retryable"] is False

    db.expire_all()
    untouched = db.get(Conversation, conv.id)
    assert untouched is not None
    assert untouched.pending_deltas_json is None


