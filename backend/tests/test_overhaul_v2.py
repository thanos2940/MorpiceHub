"""Comprehensive v2 overhaul test suite for MorpiceHub.

Covers:
1. google-genai SDK v1 streaming, model fallback, thinking events, stale_interaction
   May 2026 steps replay, ephemeral multimodal images, and google_search + 400 retry.
2. Chat & confirmation sync: attached_stream context forwarding, /chat/confirm &
   /chat/confirm/cancel DB sync + gemini_interaction_id reset, typed SSE options,
   multi-confirmations & confirmations_json persistence, titleless widget dedup.
3. Role isolation & Owner Ops: Role.USER blocked from all 10 admin_* tools and all
   /api/admin/* Ops endpoints; Role.ADMIN executes full Ops suite cleanly (revert
   subtitle timing, approve/reject with JSON body, blocklist_and_research, resume_torrent
   v5 fallback, PATCH /users/{id}).
4. Regular-user guardrails: auto-search & download_media refuse unowned non-monitored
   items, POST /api/requests/watchlist/remove refreshes quota, SharedMutationAudit
   logged on subtitle timing & Maintainerr rescue, User.can_request=False blocks.
5. Integrations, watchdog, guides & onboarding: Plex get_media_tracks &
   get_recently_added, Tautulli get_my_playback_history, Arr get_whats_new_and_upcoming,
   watchdog _ping_http & proactive Owner/Viewer dedup, accent-insensitive Greek guide
   search, .env SMTP & content/welcome.html fallback.
"""

from __future__ import annotations

import base64
import json

import httpx
import pytest
import respx
from sqlmodel import Session, select

from app.agent import handlers as handlers_module
from app.agent import loop as loop_module
from app.agent.gemini import Event, GeminiClient, InteractionResult, breaker
from app.agent.handlers import (
    EXECUTE_HANDLERS,
    PREPARE_HANDLERS,
    READ_HANDLERS,
    ToolContext,
    execute_fix_subtitle_timing,
    get_media_tracks,
    get_my_playback_history,
    get_whats_new_and_upcoming,
    prepare_download_media,
    prepare_request_media,
)
from app.agent.tools import (
    ADMIN_TOOL_DECLARATIONS,
    ALL_TOOL_DECLARATIONS,
    get_tools_for_user,
)
from app.config import settings
from app.guides import search_guides
from app.integrations.arr import radarr, sonarr
from app.integrations.onboarding import (
    _resolve_smtp_config,
    _resolve_welcome_html_path,
    welcome_email_configured,
)
from app.integrations.plex import plex
from app.integrations.plex_discover import plex_discover
from app.integrations.pulsarr import pulsarr
from app.integrations.qbittorrent import qbittorrent
from app.integrations.tautulli import tautulli
from app.models import (
    Conversation,
    Message,
    MessageRole,
    RequestAudit,
    Role,
    SharedMutationAudit,
    User,
)
from app.security import COOKIE_NAME, encrypt_token, issue_session

ENDPOINT = "https://generativelanguage.googleapis.com/v1/interactions"


def sse(*frames: dict | str) -> bytes:
    parts = []
    for frame in frames:
        raw = json.dumps(frame, ensure_ascii=False) if isinstance(frame, dict) else frame
        parts.append(f"data: {raw}\n\n")
    return "".join(parts).encode("utf-8")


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
def reset_gemini_breaker(monkeypatch):
    from app.agent.gemini import gemini

    monkeypatch.setattr(gemini, "api_key", "test-key")
    breaker.record_success()
    yield
    breaker.record_success()


@pytest.fixture(autouse=True)
def hermetic_services(monkeypatch):
    monkeypatch.setattr(pulsarr, "base_url", None)
    monkeypatch.setattr(pulsarr, "api_key", None)
    monkeypatch.setattr(radarr, "base_url", None)
    monkeypatch.setattr(radarr, "api_key", None)
    monkeypatch.setattr(sonarr, "base_url", None)
    monkeypatch.setattr(sonarr, "api_key", None)
    for meth in (
        "list_users",
        "get_quota_status",
        "get_pending_held_count",
        "get_user_watchlist",
        "get_approval_requests",
    ):
        fn = getattr(pulsarr, meth, None)
        if fn is not None and hasattr(fn, "cache_clear"):
            fn.cache_clear()


# ===========================================================================
# 1. Gemini SDK v1 Streaming, Fallback, Thinking, Multimodal, Google Search
# ===========================================================================


@pytest.mark.asyncio
@respx.mock
@pytest.mark.parametrize("status_code", [429, 500, 503, 404])
async def test_gemini_model_fallback_drops_previous_interaction_id(status_code: int):
    client = GeminiClient()
    client.api_key = "test-key"
    client.models = ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite"]

    err_body = (
        {"error": {"message": "Model gemini-3.5-flash-lite not found"}}
        if status_code == 404
        else {"error": {"message": "overloaded"}}
    )

    route = respx.post(ENDPOINT).mock(
        side_effect=[
            httpx.Response(status_code, json=err_body),
            httpx.Response(
                200,
                content=sse(
                    {"event_type": "interaction.created", "id": "int_fb"},
                    {"event_type": "step.delta", "index": 0, "delta": {"text": "Fallback OK"}},
                    {
                        "event_type": "interaction.completed",
                        "interaction": {"id": "int_fb", "status": "completed", "steps": []},
                    },
                ),
                headers={"content-type": "text/event-stream"},
            ),
        ]
    )

    events = [
        ev
        async for ev in client.stream(
            user_input="hello",
            previous_interaction_id="prev_int_999",
        )
    ]

    assert route.call_count == 2
    first_req = json.loads(route.calls[0].request.content)
    second_req = json.loads(route.calls[1].request.content)
    assert first_req["model"] == "gemini-3.5-flash-lite"
    assert first_req["previous_interaction_id"] == "prev_int_999"
    assert second_req["model"] == "gemini-3.1-flash-lite"
    assert "previous_interaction_id" not in second_req

    assert [e.text for e in events if e.kind == "text"] == ["Fallback OK"]
    assert events[-1].kind == "complete"
    assert events[-1].result.interaction_id == "int_fb"


@pytest.mark.asyncio
@respx.mock
@pytest.mark.parametrize("status_code", [429, 500, 503, 404])
async def test_gemini_fallback_input_builder_invoked_lazily_only_on_failover(status_code: int):
    client = GeminiClient()
    client.api_key = "test-key"
    client.models = ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite"]

    # 1. Primary success: builder must NOT be invoked.
    primary_calls = 0

    def primary_builder():
        nonlocal primary_calls
        primary_calls += 1
        return [{"type": "user_input", "content": [{"type": "text", "text": "rebuilt"}]}]

    respx.post(ENDPOINT).mock(
        return_value=httpx.Response(
            200,
            content=sse(
                {"event_type": "interaction.created", "id": "int_primary_ok"},
                {"event_type": "step.delta", "index": 0, "delta": {"text": "Primary OK"}},
                {
                    "event_type": "interaction.completed",
                    "interaction": {"id": "int_primary_ok", "status": "completed", "steps": []},
                },
            ),
            headers={"content-type": "text/event-stream"},
        )
    )
    ok_events = [
        ev
        async for ev in client.stream(
            user_input="hello",
            previous_interaction_id="prev_ok",
            fallback_input_builder=primary_builder,
        )
    ]
    assert primary_calls == 0
    assert ok_events[-1].kind == "complete"
    respx.clear()

    # 2. Failover dropping previous_interaction_id: builder invoked once and rebuilt payload sent.
    rebuilt_payload = [
        {"type": "user_input", "content": [{"type": "text", "text": "Earlier"}]},
        {"type": "model_output", "content": [{"type": "text", "text": "Reply"}]},
        {"type": "user_input", "content": [{"type": "text", "text": "hello"}]},
    ]
    fb_calls = 0

    def fb_builder():
        nonlocal fb_calls
        fb_calls += 1
        return rebuilt_payload

    err_body = (
        {"error": {"message": "Model gemini-3.5-flash-lite not found"}}
        if status_code == 404
        else {"error": {"message": "overloaded"}}
    )
    route = respx.post(ENDPOINT).mock(
        side_effect=[
            httpx.Response(status_code, json=err_body),
            httpx.Response(
                200,
                content=sse(
                    {"event_type": "interaction.created", "id": "int_fb_built"},
                    {"event_type": "step.delta", "index": 0, "delta": {"text": "Built OK"}},
                    {
                        "event_type": "interaction.completed",
                        "interaction": {"id": "int_fb_built", "status": "completed", "steps": []},
                    },
                ),
                headers={"content-type": "text/event-stream"},
            ),
        ]
    )

    fb_events = [
        ev
        async for ev in client.stream(
            user_input="hello",
            previous_interaction_id="prev_int_drop",
            fallback_input_builder=fb_builder,
        )
    ]
    assert fb_calls == 1
    assert route.call_count == 2
    first_req = json.loads(route.calls[0].request.content)
    second_req = json.loads(route.calls[1].request.content)
    assert first_req["input"] == "hello"
    assert first_req["previous_interaction_id"] == "prev_int_drop"
    assert second_req["input"] == rebuilt_payload
    assert "previous_interaction_id" not in second_req
    assert fb_events[-1].kind == "complete"
    assert fb_events[-1].result.interaction_id == "int_fb_built"


@pytest.mark.asyncio
@respx.mock
@pytest.mark.parametrize("status_code", [429, 500, 503, 404])
async def test_run_turn_multi_turn_failover_rebuilds_history(
    monkeypatch, viewer: User, db: Session, status_code: int
):
    monkeypatch.setattr(
        loop_module.gemini,
        "models",
        ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite"],
    )

    conv = Conversation(
        user_id=viewer.id or 1,
        title="Multi-turn Failover",
        gemini_interaction_id="prev_turn_1",
    )
    db.add(conv)
    db.commit()
    db.refresh(conv)

    db.add(Message(conversation_id=conv.id or 1, role=MessageRole.USER, content="Do you have Severance?"))
    db.add(Message(conversation_id=conv.id or 1, role=MessageRole.ASSISTANT, content="Yes, Season 1 is available."))
    db.commit()

    err_body = (
        {"error": {"message": "Model gemini-3.5-flash-lite not found"}}
        if status_code == 404
        else {"error": {"message": "rate limited"}}
    )
    route = respx.post(ENDPOINT).mock(
        side_effect=[
            httpx.Response(status_code, json=err_body),
            httpx.Response(
                200,
                content=sse(
                    {"event_type": "interaction.created", "id": f"int_fb_{status_code}"},
                    {"event_type": "step.delta", "index": 0, "delta": {"text": "Season 2 is also available."}},
                    {
                        "event_type": "interaction.completed",
                        "interaction": {"id": f"int_fb_{status_code}", "status": "completed", "steps": []},
                    },
                ),
                headers={"content-type": "text/event-stream"},
            ),
        ]
    )

    ctx = ToolContext(user=viewer, session=db, conversation_id=conv.id)
    events = [ev async for ev in loop_module.run_turn(ctx, conv, "What about Season 2?")]

    assert route.call_count == 2
    first_req = json.loads(route.calls[0].request.content)
    second_req = json.loads(route.calls[1].request.content)
    assert first_req["previous_interaction_id"] == "prev_turn_1"
    assert first_req["input"] == "What about Season 2?"
    assert "previous_interaction_id" not in second_req
    assert second_req["input"] == [
        {"type": "user_input", "content": [{"type": "text", "text": "Do you have Severance?"}]},
        {"type": "model_output", "content": [{"type": "text", "text": "Yes, Season 1 is available."}]},
        {"type": "user_input", "content": [{"type": "text", "text": "What about Season 2?"}]},
    ]
    assert any(e.get("type") == "text" and "Season 2" in e.get("text", "") for e in events)
    db.refresh(conv)
    assert conv.gemini_interaction_id == f"int_fb_{status_code}"


@pytest.mark.asyncio
@respx.mock
async def test_run_turn_primary_success_skips_transcript_rebuild(
    monkeypatch, viewer: User, db: Session
):
    monkeypatch.setattr(
        loop_module.gemini,
        "models",
        ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite"],
    )
    rebuild_calls = 0
    orig_rebuild = loop_module._build_stale_retry_input

    def spy_rebuild(*args, **kwargs):
        nonlocal rebuild_calls
        rebuild_calls += 1
        return orig_rebuild(*args, **kwargs)

    monkeypatch.setattr(loop_module, "_build_stale_retry_input", spy_rebuild)

    conv = Conversation(
        user_id=viewer.id or 1,
        title="Normal Turn",
        gemini_interaction_id="prev_normal_1",
    )
    db.add(conv)
    db.commit()
    db.refresh(conv)
    db.add(Message(conversation_id=conv.id or 1, role=MessageRole.USER, content="Hi"))
    db.add(Message(conversation_id=conv.id or 1, role=MessageRole.ASSISTANT, content="Hello!"))
    db.commit()

    respx.post(ENDPOINT).mock(
        return_value=httpx.Response(
            200,
            content=sse(
                {"event_type": "interaction.created", "id": "int_normal_2"},
                {"event_type": "step.delta", "index": 0, "delta": {"text": "All good."}},
                {
                    "event_type": "interaction.completed",
                    "interaction": {"id": "int_normal_2", "status": "completed", "steps": []},
                },
            ),
            headers={"content-type": "text/event-stream"},
        )
    )

    ctx = ToolContext(user=viewer, session=db, conversation_id=conv.id)
    events = [ev async for ev in loop_module.run_turn(ctx, conv, "Still good?")]
    assert rebuild_calls == 0
    assert any(e.get("type") == "text" and e.get("text") == "All good." for e in events)


@pytest.mark.asyncio
@respx.mock
async def test_run_turn_mid_turn_tool_failover_wraps_all_tool_results(
    monkeypatch, viewer: User, db: Session
):
    monkeypatch.setattr(
        loop_module.gemini,
        "models",
        ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite"],
    )

    async def fake_check_media(ctx, **kwargs):
        return {"found": True, "title": kwargs.get("title", "Dune")}

    async def fake_playback(ctx, **kwargs):
        return {"streams": [{"title": "Dune", "state": "playing"}]}

    monkeypatch.setitem(READ_HANDLERS, "check_media", fake_check_media)
    monkeypatch.setitem(READ_HANDLERS, "get_my_playback", fake_playback)

    conv = Conversation(
        user_id=viewer.id or 1,
        title="Tool Failover",
        gemini_interaction_id="prev_tool_0",
    )
    db.add(conv)
    db.commit()
    db.refresh(conv)
    db.add(Message(conversation_id=conv.id or 1, role=MessageRole.USER, content="Earlier question"))
    db.add(Message(conversation_id=conv.id or 1, role=MessageRole.ASSISTANT, content="Earlier reply"))
    db.commit()

    route = respx.post(ENDPOINT).mock(
        side_effect=[
            # Round 0: primary requests check_media
            httpx.Response(
                200,
                content=sse(
                    {"event_type": "interaction.created", "id": "int_tool_r0"},
                    {
                        "event_type": "interaction.completed",
                        "interaction": {
                            "id": "int_tool_r0",
                            "status": "requires_action",
                            "steps": [
                                {
                                    "type": "function_call",
                                    "id": "c_r0",
                                    "name": "check_media",
                                    "arguments": {"title": "Dune"},
                                }
                            ],
                        },
                    },
                ),
                headers={"content-type": "text/event-stream"},
            ),
            # Round 1: primary requests get_my_playback
            httpx.Response(
                200,
                content=sse(
                    {"event_type": "interaction.created", "id": "int_tool_r1"},
                    {
                        "event_type": "interaction.completed",
                        "interaction": {
                            "id": "int_tool_r1",
                            "status": "requires_action",
                            "steps": [
                                {
                                    "type": "function_call",
                                    "id": "c_r1",
                                    "name": "get_my_playback",
                                    "arguments": {},
                                }
                            ],
                        },
                    },
                ),
                headers={"content-type": "text/event-stream"},
            ),
            # Round 2: primary returns 503 -> fallback synthesizes answer
            httpx.Response(503, json={"error": {"message": "service unavailable"}}),
            httpx.Response(
                200,
                content=sse(
                    {"event_type": "interaction.created", "id": "int_tool_fb"},
                    {"event_type": "step.delta", "index": 0, "delta": {"text": "Dune is available and playing."}},
                    {
                        "event_type": "interaction.completed",
                        "interaction": {"id": "int_tool_fb", "status": "completed", "steps": []},
                    },
                ),
                headers={"content-type": "text/event-stream"},
            ),
        ]
    )

    ctx = ToolContext(user=viewer, session=db, conversation_id=conv.id)
    events = [ev async for ev in loop_module.run_turn(ctx, conv, "Check Dune status and playback")]

    assert route.call_count == 4
    failed_primary = json.loads(route.calls[2].request.content)
    fallback_req = json.loads(route.calls[3].request.content)

    # Primary on round 2 tried bare function_result with previous_interaction_id
    assert failed_primary["previous_interaction_id"] == "int_tool_r1"
    assert isinstance(failed_primary["input"], list)
    assert failed_primary["input"][0]["type"] == "function_result"

    # Fallback dropped previous_interaction_id and sent wrapped steps (no bare function_result)
    assert "previous_interaction_id" not in fallback_req
    fb_steps = fallback_req["input"]
    assert isinstance(fb_steps, list)
    assert all(step.get("type") in {"user_input", "model_output"} for step in fb_steps)
    assert fb_steps[0] == {"type": "user_input", "content": [{"type": "text", "text": "Earlier question"}]}
    assert fb_steps[1] == {"type": "model_output", "content": [{"type": "text", "text": "Earlier reply"}]}
    last_step = fb_steps[2]
    assert last_step["type"] == "user_input"
    texts = [part["text"] for part in last_step["content"] if part.get("type") == "text"]
    assert "Check Dune status and playback" in texts
    tool_summary = next(t for t in texts if t.startswith("[Tool results from this turn]"))
    assert "check_media" in tool_summary
    assert "get_my_playback" in tool_summary

    assert any(e.get("type") == "text" and "Dune is available" in e.get("text", "") for e in events)
    db.refresh(conv)
    assert conv.gemini_interaction_id == "int_tool_fb"


@pytest.mark.asyncio
@respx.mock
async def test_run_turn_multimodal_image_failover_round_0_and_round_1(
    monkeypatch, viewer: User, db: Session
):
    monkeypatch.setattr(
        loop_module.gemini,
        "models",
        ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite"],
    )
    img_b64 = base64.b64encode(b"\x89PNG\r\n\x1a\nfailover-img").decode("ascii")
    image = {"data": img_b64, "mime_type": "image/png"}

    # Round 0 failover with attached image
    conv0 = Conversation(user_id=viewer.id or 1, title="Img R0", gemini_interaction_id="prev_img_0")
    db.add(conv0)
    db.commit()
    db.refresh(conv0)
    db.add(Message(conversation_id=conv0.id or 1, role=MessageRole.USER, content="My TV shows an error"))
    db.add(Message(conversation_id=conv0.id or 1, role=MessageRole.ASSISTANT, content="Send a screenshot."))
    db.commit()

    route0 = respx.post(ENDPOINT).mock(
        side_effect=[
            httpx.Response(429, json={"error": {"message": "quota"}}),
            httpx.Response(
                200,
                content=sse(
                    {"event_type": "interaction.created", "id": "int_img_r0_fb"},
                    {"event_type": "step.delta", "index": 0, "delta": {"text": "I see the error code."}},
                    {
                        "event_type": "interaction.completed",
                        "interaction": {"id": "int_img_r0_fb", "status": "completed", "steps": []},
                    },
                ),
                headers={"content-type": "text/event-stream"},
            ),
        ]
    )

    ctx0 = ToolContext(user=viewer, session=db, conversation_id=conv0.id)
    events0 = [ev async for ev in loop_module.run_turn(ctx0, conv0, "Here it is", image=image)]
    assert route0.call_count == 2
    fb0 = json.loads(route0.calls[1].request.content)
    assert "previous_interaction_id" not in fb0
    assert fb0["input"][-1]["type"] == "user_input"
    img_parts_0 = [p for p in fb0["input"][-1]["content"] if p.get("type") == "image"]
    assert len(img_parts_0) == 1
    assert img_parts_0[0]["data"] == img_b64
    assert any(e.get("type") == "text" and "error code" in e.get("text", "") for e in events0)
    respx.clear()

    # Round 1 failover after tool execution with attached image
    async def fake_check_media(ctx, **kwargs):
        return {"found": True, "title": "Matrix"}

    monkeypatch.setitem(READ_HANDLERS, "check_media", fake_check_media)

    conv1 = Conversation(user_id=viewer.id or 1, title="Img R1", gemini_interaction_id="prev_img_1")
    db.add(conv1)
    db.commit()
    db.refresh(conv1)

    route1 = respx.post(ENDPOINT).mock(
        side_effect=[
            httpx.Response(
                200,
                content=sse(
                    {"event_type": "interaction.created", "id": "int_img_r1_call"},
                    {
                        "event_type": "interaction.completed",
                        "interaction": {
                            "id": "int_img_r1_call",
                            "status": "requires_action",
                            "steps": [
                                {
                                    "type": "function_call",
                                    "id": "c_img",
                                    "name": "check_media",
                                    "arguments": {"title": "Matrix"},
                                }
                            ],
                        },
                    },
                ),
                headers={"content-type": "text/event-stream"},
            ),
            httpx.Response(503, json={"error": {"message": "overloaded"}}),
            httpx.Response(
                200,
                content=sse(
                    {"event_type": "interaction.created", "id": "int_img_r1_fb"},
                    {"event_type": "step.delta", "index": 0, "delta": {"text": "Matrix matches your screenshot."}},
                    {
                        "event_type": "interaction.completed",
                        "interaction": {"id": "int_img_r1_fb", "status": "completed", "steps": []},
                    },
                ),
                headers={"content-type": "text/event-stream"},
            ),
        ]
    )

    ctx1 = ToolContext(user=viewer, session=db, conversation_id=conv1.id)
    events1 = [ev async for ev in loop_module.run_turn(ctx1, conv1, "Find this movie", image=image)]
    assert route1.call_count == 3
    fb1 = json.loads(route1.calls[2].request.content)
    assert "previous_interaction_id" not in fb1
    last_step_1 = fb1["input"][-1]
    assert last_step_1["type"] == "user_input"
    img_parts_1 = [p for p in last_step_1["content"] if p.get("type") == "image"]
    text_parts_1 = [p["text"] for p in last_step_1["content"] if p.get("type") == "text"]
    assert len(img_parts_1) == 1
    assert img_parts_1[0]["data"] == img_b64
    assert "Find this movie" in text_parts_1
    assert any("[Tool results from this turn]" in t and "Matrix" in t for t in text_parts_1)
    assert any(e.get("type") == "text" and "Matrix matches" in e.get("text", "") for e in events1)

    # Image data must never be persisted in SQLite
    all_msgs = db.exec(select(Message).where(Message.conversation_id.in_([conv0.id, conv1.id]))).all()
    assert all(img_b64 not in (m.content or "") for m in all_msgs)


@pytest.mark.asyncio
@respx.mock
async def test_run_turn_max_rounds_wrapup_failover_and_stale_interaction_recovery(
    monkeypatch, viewer: User, db: Session
):
    monkeypatch.setattr(loop_module, "MAX_TOOL_ROUNDS", 2)
    monkeypatch.setattr(
        loop_module.gemini,
        "models",
        ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite"],
    )

    async def fake_check_media(ctx, **kwargs):
        return {"found": True, "title": kwargs.get("title")}

    monkeypatch.setitem(READ_HANDLERS, "check_media", fake_check_media)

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

    # 1. Model failover during max-rounds wrap-up
    conv_fb = Conversation(user_id=viewer.id or 1, title="Wrapup Failover")
    db.add(conv_fb)
    db.commit()
    db.refresh(conv_fb)

    route_fb = respx.post(ENDPOINT).mock(
        side_effect=[
            _tool_round_response("int_w_r0", "c_w0", "Dune"),
            _tool_round_response("int_w_r1", "c_w1", "Arrival"),
            # Wrap-up call hits 503 on primary -> fails over with rebuilt transcript
            httpx.Response(503, json={"error": {"message": "overloaded"}}),
            httpx.Response(
                200,
                content=sse(
                    {"event_type": "interaction.created", "id": "int_w_fb"},
                    {"event_type": "step.delta", "index": 0, "delta": {"text": "Both Dune and Arrival are available."}},
                    {
                        "event_type": "interaction.completed",
                        "interaction": {"id": "int_w_fb", "status": "completed", "steps": []},
                    },
                ),
                headers={"content-type": "text/event-stream"},
            ),
        ]
    )

    viewer.locale = "en"
    ctx_fb = ToolContext(user=viewer, session=db, conversation_id=conv_fb.id)
    events_fb = [ev async for ev in loop_module.run_turn(ctx_fb, conv_fb, "Check Dune and Arrival")]
    assert route_fb.call_count == 4
    wrap_fb_req = json.loads(route_fb.calls[3].request.content)
    assert "previous_interaction_id" not in wrap_fb_req
    assert "tools" not in wrap_fb_req
    wrap_fb_texts = [p["text"] for p in wrap_fb_req["input"][-1]["content"] if p.get("type") == "text"]
    assert "Check Dune and Arrival" in wrap_fb_texts
    assert any("Dune" in t and "Arrival" in t for t in wrap_fb_texts if "[Tool results from this turn]" in t)
    assert "".join(e["text"] for e in events_fb if e.get("type") == "text") == "Both Dune and Arrival are available."
    db.refresh(conv_fb)
    assert conv_fb.gemini_interaction_id == "int_w_fb"
    respx.clear()

    # 2. stale_interaction during max-rounds wrap-up retries once and synthesizes answer
    conv_stale = Conversation(user_id=viewer.id or 1, title="Wrapup Stale")
    db.add(conv_stale)
    db.commit()
    db.refresh(conv_stale)

    route_stale = respx.post(ENDPOINT).mock(
        side_effect=[
            _tool_round_response("int_s_r0", "c_s0", "Alien"),
            _tool_round_response("int_s_r1", "c_s1", "Aliens"),
            # Wrap-up call gets stale_interaction (404 interaction not found)
            httpx.Response(404, text="Interaction not found"),
            # Retry without previous_interaction_id succeeds
            httpx.Response(
                200,
                content=sse(
                    {"event_type": "interaction.created", "id": "int_s_recovered"},
                    {"event_type": "step.delta", "index": 0, "delta": {"text": "Alien and Aliens are both on Plex."}},
                    {
                        "event_type": "interaction.completed",
                        "interaction": {"id": "int_s_recovered", "status": "completed", "steps": []},
                    },
                ),
                headers={"content-type": "text/event-stream"},
            ),
        ]
    )

    ctx_stale = ToolContext(user=viewer, session=db, conversation_id=conv_stale.id)
    events_stale = [ev async for ev in loop_module.run_turn(ctx_stale, conv_stale, "Check Alien and Aliens")]
    assert route_stale.call_count == 4
    wrap_retry_req = json.loads(route_stale.calls[3].request.content)
    assert "previous_interaction_id" not in wrap_retry_req
    assert "tools" not in wrap_retry_req
    wrap_retry_texts = [p["text"] for p in wrap_retry_req["input"][-1]["content"] if p.get("type") == "text"]
    assert "Check Alien and Aliens" in wrap_retry_texts
    assert any("Alien" in t and "Aliens" in t for t in wrap_retry_texts if "[Tool results from this turn]" in t)
    assert "".join(e["text"] for e in events_stale if e.get("type") == "text") == "Alien and Aliens are both on Plex."
    db.refresh(conv_stale)
    assert conv_stale.gemini_interaction_id == "int_s_recovered"
    respx.clear()

    # 3. Double stale_interaction during wrap-up falls back cleanly to localized text (no infinite loop)
    conv_dbl = Conversation(user_id=viewer.id or 1, title="Wrapup Double Stale")
    db.add(conv_dbl)
    db.commit()
    db.refresh(conv_dbl)

    respx.post(ENDPOINT).mock(
        side_effect=[
            _tool_round_response("int_d_r0", "c_d0", "Heat"),
            _tool_round_response("int_d_r1", "c_d1", "Thief"),
            httpx.Response(404, text="Interaction not found"),
            httpx.Response(404, text="Interaction not found"),
        ]
    )
    ctx_dbl = ToolContext(user=viewer, session=db, conversation_id=conv_dbl.id)
    events_dbl = [ev async for ev in loop_module.run_turn(ctx_dbl, conv_dbl, "Check Heat and Thief")]
    full_text_dbl = "".join(e["text"] for e in events_dbl if e.get("type") == "text")
    assert "couldn't get to a clear answer" in full_text_dbl
    db.refresh(conv_dbl)
    assert conv_dbl.gemini_interaction_id is None


@pytest.mark.asyncio
@respx.mock
async def test_gemini_emits_thinking_events_without_leaking_into_text():
    client = GeminiClient()
    client.api_key = "test-key"

    respx.post(ENDPOINT).mock(
        return_value=httpx.Response(
            200,
            content=sse(
                {"event_type": "interaction.created", "id": "int_think"},
                {"event_type": "step.start", "index": 0, "step": {"type": "thought_summary"}},
                {"event_type": "step.delta", "index": 0, "delta": {"text": "Checking Plex..."}},
                {"event_type": "step.delta", "index": 1, "delta": {"type": "thought", "text": "Analyzing"}},
                {"event_type": "step.delta", "index": 2, "delta": {"text": "Όλα καλά!"}},
                {
                    "event_type": "interaction.completed",
                    "interaction": {"id": "int_think", "status": "completed", "steps": []},
                },
            ),
            headers={"content-type": "text/event-stream"},
        )
    )

    events = [ev async for ev in client.stream(user_input="status?")]
    thinking = [e for e in events if e.kind == "thinking"]
    texts = [e.text for e in events if e.kind == "text"]

    assert len(thinking) >= 1
    assert "Checking Plex" not in "".join(texts)
    assert "Analyzing" not in "".join(texts)
    assert texts == ["Όλα καλά!"]


@pytest.mark.asyncio
@respx.mock
async def test_gemini_google_search_tool_choice_and_400_retry_without_breaker():
    client = GeminiClient()
    client.api_key = "test-key"
    client.models = ["gemini-3.5-flash-lite"]

    route = respx.post(ENDPOINT).mock(
        side_effect=[
            httpx.Response(400, json={"error": {"message": "google_search cannot be combined with function_calling"}}),
            httpx.Response(
                200,
                content=sse(
                    {"event_type": "interaction.created", "id": "int_retry_gs"},
                    {"event_type": "step.delta", "index": 0, "delta": {"text": "Retried cleanly"}},
                    {
                        "event_type": "interaction.completed",
                        "interaction": {"id": "int_retry_gs", "status": "completed", "steps": []},
                    },
                ),
                headers={"content-type": "text/event-stream"},
            ),
        ]
    )

    tools = [{"type": "function", "name": "check_media", "description": "check", "parameters": {"type": "object", "properties": {}}}]
    events = [ev async for ev in client.stream(user_input="hi", tools=tools)]

    assert route.call_count == 2
    first_body = json.loads(route.calls[0].request.content)
    second_body = json.loads(route.calls[1].request.content)

    assert any(t.get("type") == "google_search" for t in first_body.get("tools", []))
    assert first_body.get("generation_config", {}).get("tool_choice") == {"allowed_tools": {"mode": "validated"}}
    assert not any(t.get("type") == "google_search" for t in second_body.get("tools", []))
    assert "tool_choice" not in second_body.get("generation_config", {})
    assert breaker.failures == 0
    assert events[-1].kind == "complete"
    assert events[-1].result.text == "Retried cleanly"


@respx.mock
def test_ephemeral_multimodal_image_sent_to_gemini_not_persisted_in_db(as_viewer, db: Session):
    img_b64 = base64.b64encode(b"\x89PNG\r\n\x1a\nfake-png-bytes").decode("ascii")

    route = respx.post(ENDPOINT).mock(
        return_value=httpx.Response(
            200,
            content=sse(
                {"event_type": "interaction.created", "id": "int_img"},
                {"event_type": "step.delta", "index": 0, "delta": {"text": "Βλέπω το σφάλμα στην εικόνα."}},
                {
                    "event_type": "interaction.completed",
                    "interaction": {"id": "int_img", "status": "completed", "steps": []},
                },
            ),
            headers={"content-type": "text/event-stream"},
        )
    )

    resp = as_viewer.post(
        "/api/chat/stream",
        json={
            "message": "Τι λέει αυτό;",
            "image_base64": img_b64,
            "image_mime_type": "image/png",
        },
    )
    assert resp.status_code == 200
    assert route.called
    sent = json.loads(route.calls[0].request.content)
    assert isinstance(sent["input"], list)
    assert img_b64 in json.dumps(sent["input"])

    # Verify image_base64 is NEVER stored in SQLite Message.content
    msgs = db.exec(select(Message)).all()
    user_msgs = [m for m in msgs if m.role == MessageRole.USER]
    assert len(user_msgs) == 1
    assert user_msgs[0].content == "Τι λέει αυτό;"
    assert img_b64 not in user_msgs[0].content


def test_multimodal_image_validation_rejects_bad_mime_and_oversized(as_viewer):
    bad_mime = as_viewer.post(
        "/api/chat/stream",
        json={"message": "hi", "image_base64": base64.b64encode(b"abc").decode(), "image_mime_type": "image/gif"},
    )
    assert bad_mime.status_code == 400

    # > 4 MB decoded
    big_b64 = base64.b64encode(b"x" * (4 * 1024 * 1024 + 10)).decode("ascii")
    too_big = as_viewer.post(
        "/api/chat/stream",
        json={"message": "hi", "image_base64": big_b64, "image_mime_type": "image/jpeg"},
    )
    assert too_big.status_code == 400


# ===========================================================================
# 2. Chat Context, Confirm/Cancel DB Sync, Typed Options, Widget Dedup
# ===========================================================================


@respx.mock
def test_attached_stream_context_and_confirm_cancel_sync(as_viewer, viewer: User, db: Session):
    route = respx.post(ENDPOINT).mock(
        side_effect=[
            httpx.Response(
                200,
                content=sse(
                    {"event_type": "interaction.created", "id": "int_ctx_1"},
                    {
                        "event_type": "interaction.completed",
                        "interaction": {
                            "id": "int_ctx_1",
                            "status": "requires_action",
                            "steps": [
                                {
                                    "type": "function_call",
                                    "id": "c_esc",
                                    "name": "contact_owner",
                                    "arguments": {"summary": "Buffering on LG TV"},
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
                    {"event_type": "step.delta", "index": 0, "delta": {"text": "Έτοιμο για αποστολή."}},
                    {
                        "event_type": "interaction.completed",
                        "interaction": {"id": "int_ctx_2", "status": "completed", "steps": []},
                    },
                ),
                headers={"content-type": "text/event-stream"},
            ),
        ]
    )

    resp = as_viewer.post(
        "/api/chat/stream",
        json={
            "message": "Κολλάει",
            "context": {"attached_stream": {"title": "Dune", "player": "LG TV", "state": "buffering"}},
        },
    )
    assert resp.status_code == 200
    events = parse_sse(resp.text)
    conf = next(e for e in events if e["type"] == "confirmation")
    token = conf["token"]
    conv_id = next(e["conversation_id"] for e in events if e["type"] == "done")

    first_req = json.loads(route.calls[0].request.content)
    assert "[Attached Stream Context]" in first_req["input"]
    assert "LG TV" in first_req["input"]

    conv = db.get(Conversation, conv_id)
    assert conv is not None
    assert conv.gemini_interaction_id == "int_ctx_2"

    # Cancel confirmation -> syncs confirmations_json, preserves gemini_interaction_id, and queues delta
    cancel_res = as_viewer.post("/api/chat/confirm/cancel", json={"token": token})
    assert cancel_res.status_code == 200
    assert cancel_res.json()["ok"] is True

    db.expire_all()
    conv = db.get(Conversation, conv_id)
    assert conv is not None
    assert conv.gemini_interaction_id == "int_ctx_2"
    deltas = json.loads(conv.pending_deltas_json or "[]")
    assert len(deltas) == 1
    assert deltas[0]["status"] == "cancelled"
    assert deltas[0]["kind"] == "contact_owner"
    assistant_msg = db.exec(
        select(Message).where(Message.conversation_id == conv_id, Message.role == MessageRole.ASSISTANT)
    ).first()
    assert assistant_msg is not None
    persisted_confs = json.loads(assistant_msg.confirmations_json or "[]")
    assert len(persisted_confs) == 1
    assert persisted_confs[0]["state"] == "cancelled"


@pytest.mark.asyncio
async def test_typed_options_dedup_and_titleless_widget_dedup(monkeypatch, viewer: User, db: Session):
    conv = Conversation(user_id=viewer.id or 1, title="Options & Widgets")
    db.add(conv)
    db.commit()
    db.refresh(conv)

    # Register two temporary read handlers emitting titleless widgets with distinct payloads and mixed options
    async def fake_tool_a(ctx, **kwargs):
        return {
            "ok": True,
            "_widgets": [{"kind": "media_tracks", "rating_key": "rk1", "video": {"codec": "hevc"}}],
            "_options": [
                "Check status",
                {"label": "check status", "prompt": "dup", "intent": "status"},
                {"label": "Ask Thanos", "prompt": "Contact owner", "intent": "escalate"},
            ],
        }

    async def fake_tool_b(ctx, **kwargs):
        return {
            "ok": True,
            "_widgets": [{"kind": "media_tracks", "rating_key": "rk2", "video": {"codec": "h264"}}],
            "_options": [{"label": "Try subtitles", "prompt": "Fix subtitles", "intent": "subtitles"}],
        }

    monkeypatch.setitem(READ_HANDLERS, "check_media", fake_tool_a)
    monkeypatch.setitem(READ_HANDLERS, "get_my_playback", fake_tool_b)

    calls = 0

    async def fake_stream(**kwargs):
        nonlocal calls
        calls += 1
        if calls == 1:
            yield Event(
                kind="complete",
                result=InteractionResult(
                    interaction_id="i1",
                    status="requires_action",
                    function_calls=[
                        type("FC", (), {"id": "c1", "name": "check_media", "arguments": {"title": "A"}})(),
                        type("FC", (), {"id": "c2", "name": "get_my_playback", "arguments": {}})(),
                    ],
                ),
            )
        else:
            yield Event(kind="text", text="Done.")
            yield Event(
                kind="complete",
                result=InteractionResult(interaction_id="i2", status="completed", text="Done."),
            )

    monkeypatch.setattr(loop_module.gemini, "stream", fake_stream)
    ctx = ToolContext(user=viewer, session=db, conversation_id=conv.id)
    events = [ev async for ev in loop_module.run_turn(ctx, conv, "test")]

    widgets = [e["widget"] for e in events if e["type"] == "widget"]
    # Both titleless media_tracks widgets are kept because their payloads differ!
    assert len(widgets) == 2
    assert {w["rating_key"] for w in widgets} == {"rk1", "rk2"}

    opts_event = next(e for e in events if e["type"] == "options")
    labels = [o if isinstance(o, str) else o["label"] for o in opts_event["options"]]
    assert labels == ["Check status", "Ask Thanos", "Try subtitles"]


# ===========================================================================
# 3. Role Isolation & Owner Ops Suite
# ===========================================================================


def test_role_user_blocked_from_all_admin_ops_endpoints(as_viewer):
    endpoints = [
        ("GET", "/api/admin/overview", None),
        ("GET", "/api/admin/sessions", None),
        ("GET", "/api/admin/approvals", None),
        ("POST", "/api/admin/approvals/req-1/approve", {"notes": "ok"}),
        ("POST", "/api/admin/approvals/req-1/reject", {"notes": "no"}),
        ("GET", "/api/admin/quotas", None),
        ("GET", "/api/admin/downloads", None),
        ("POST", "/api/admin/downloads/remediate", {"action": "resume_torrent", "hash": "abc"}),
        ("GET", "/api/admin/shared-mutations", None),
        ("POST", "/api/admin/shared-mutations/1/revert", None),
        ("PATCH", "/api/admin/users/1", {"can_request": False}),
    ]
    for method, path, body in endpoints:
        resp = as_viewer.request(method, path, json=body)
        assert resp.status_code == 403, f"Expected 403 for {method} {path}, got {resp.status_code}"


@pytest.mark.asyncio
async def test_role_user_blocked_from_all_10_admin_tools(viewer: User, db: Session):
    viewer_tools = {t["name"] for t in get_tools_for_user(viewer)}
    admin_tool_names = {t["name"] for t in ADMIN_TOOL_DECLARATIONS}
    assert len(admin_tool_names) == 10
    assert viewer_tools.isdisjoint(admin_tool_names)

    ctx = ToolContext(user=viewer, session=db)
    for name in admin_tool_names:
        if name in READ_HANDLERS:
            res = await READ_HANDLERS[name](ctx)
        else:
            kwargs: dict = {}
            if name == "admin_invite_plex_user":
                kwargs = {"identifier": "friend@example.com"}
            elif name == "admin_reply_escalation":
                kwargs = {"escalation_id": 1, "status": "resolved", "reply": "ok"}
            elif name == "admin_revert_subtitle_timing":
                kwargs = {"audit_id": 1}
            elif name == "admin_fix_stuck_download":
                kwargs = {"title": "Dune", "action": "resume_torrent"}
            elif name == "admin_review_pulsarr_approval":
                kwargs = {"request_id": "req-1", "decision": "approve"}
            res = await PREPARE_HANDLERS[name](ctx, **kwargs)
            assert res.get("ok") is False or "error" in res
            res = await EXECUTE_HANDLERS[name](ctx, {})
        assert res.get("ok") is False or "error" in res


@respx.mock
def test_role_admin_ops_suite_and_revert_and_v5_resume(as_owner, viewer: User, db: Session, monkeypatch):
    # 1. PATCH /api/admin/users/{id} toggles can_request
    patch_res = as_owner.patch(f"/api/admin/users/{viewer.id}", json={"can_request": False})
    assert patch_res.status_code == 200
    assert patch_res.json()["user"]["can_request"] is False
    db.refresh(viewer)
    assert viewer.can_request is False

    # 2. approve_request / reject_request send non-empty JSON body
    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr.test:3003")
    monkeypatch.setattr(pulsarr, "api_key", "pul-key")
    approve_route = respx.post("http://pulsarr.test:3003/v1/approval/requests/req-10/approve").respond(
        json={"ok": True}
    )
    reject_route = respx.post("http://pulsarr.test:3003/v1/approval/requests/req-11/reject").respond(
        json={"ok": True}
    )
    assert as_owner.post("/api/admin/approvals/req-10/approve", json={}).status_code == 200
    assert as_owner.post("/api/admin/approvals/req-11/reject", json={"notes": "Too big"}).status_code == 200
    assert approve_route.calls[0].request.content == b"{}"
    assert json.loads(reject_route.calls[0].request.content) == {"approvalNotes": "Too big"}

    # 3. resume_torrent with qBittorrent v5 /start fallback on 404
    monkeypatch.setattr(qbittorrent, "base_url", "http://qb.test:8080")
    monkeypatch.setattr(qbittorrent, "username", "admin")
    monkeypatch.setattr(qbittorrent, "password", "pass")
    qbittorrent._sid = "sid-1"
    respx.post("http://qb.test:8080/api/v2/torrents/resume").respond(status_code=404)
    start_route = respx.post("http://qb.test:8080/api/v2/torrents/start").respond(status_code=200)
    rem_res = as_owner.post(
        "/api/admin/downloads/remediate",
        json={"action": "resume_torrent", "torrent_hash": "deadbeef"},
    )
    assert rem_res.status_code == 200
    assert rem_res.json()["ok"] is True
    assert start_route.called

    # 4. SharedMutationAudit subtitle timing revert negates offset_ms
    from app import subtitles

    from app.integrations.omnisub import omnisub

    monkeypatch.setattr(omnisub, "base_url", "http://omnisub.test:9000")
    shifted_offsets: list[int] = []

    async def fake_shift(item, season, episode, offset_ms):
        shifted_offsets.append(offset_ms)
        return {"ok": True}

    monkeypatch.setattr(subtitles, "shift_timing", fake_shift)
    audit = SharedMutationAudit(
        user_id=viewer.id or 1,
        kind="subtitle_timing",
        title="Dune",
        media_type="movie",
        detail_json=json.dumps({"item": {"title": "Dune", "media_type": "movie"}, "offset_ms": 1500}),
    )
    db.add(audit)
    db.commit()
    db.refresh(audit)

    rev_res = as_owner.post(f"/api/admin/shared-mutations/{audit.id}/revert")
    assert rev_res.status_code == 200
    assert shifted_offsets == [-1500]
    assert rev_res.json()["offset_ms"] == -1500
    db.refresh(audit)
    assert audit.reverted_at is not None


# ===========================================================================
# 4. Regular-User Guardrails, Watchlist Remove, SharedMutationAudit, can_request
# ===========================================================================


@pytest.mark.asyncio
async def test_regular_user_guardrails_and_can_request_block(
    as_viewer, viewer: User, db: Session, monkeypatch
):
    viewer.plex_token_encrypted = encrypt_token("plex-tok")
    db.add(viewer)
    db.commit()

    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "rad-key")

    async def fake_lookup(term):
        return [{"title": term, "year": 2020, "tmdbId": 999}]

    async def fake_get_ext(_eid):
        return {"id": 50, "title": "Unowned Unmonitored", "monitored": False, "hasFile": False, "tags": []}

    monkeypatch.setattr(radarr, "lookup", fake_lookup)
    monkeypatch.setattr(radarr, "get_by_external_id", fake_get_ext)

    # 1. Unowned non-monitored item refused by auto-search & prepare_download_media
    auto_res = as_viewer.post("/api/requests/auto-search", json={"title": "Unowned Unmonitored", "media_type": "movie"})
    assert auto_res.status_code == 403

    ctx = ToolContext(user=viewer, session=db)
    prep = await prepare_download_media(ctx, title="Unowned Unmonitored", media_type="movie")
    assert prep["ok"] is False
    assert prep.get("not_allowed") is True

    # 2. User.can_request=False blocks /create, /auto-search, prepare_request_media, prepare_download_media
    viewer.can_request = False
    db.add(viewer)
    db.commit()

    create_blocked = as_viewer.post("/api/requests/create", json={"title": "Dune", "rating_key": "rk1", "media_type": "movie"})
    assert create_blocked.status_code == 403
    auto_blocked = as_viewer.post("/api/requests/auto-search", json={"title": "Dune", "media_type": "movie"})
    assert auto_blocked.status_code == 403
    req_prep = await prepare_request_media(ctx, title="Dune")
    assert "confirmation" not in req_prep
    assert "error" in req_prep or req_prep.get("ok") is False
    assert (await prepare_download_media(ctx, title="Dune", media_type="movie"))["ok"] is False


def test_watchlist_remove_and_maintainerr_rescue_audit(as_viewer, viewer: User, db: Session, monkeypatch):
    viewer.plex_token_encrypted = encrypt_token("plex-tok")
    viewer.pulsarr_user_id = "pul-1"
    db.add(viewer)
    db.commit()

    removed: list[str] = []

    async def fake_remove(rating_key, token):
        removed.append(rating_key)
        return True

    async def fake_quota(uid, content_type=None):
        return {"movie_quota": {"used": 1, "limit": 5}, "show_quota": {"used": 0, "limit": 5}, "limited": False}

    monkeypatch.setattr(plex_discover, "remove_from_watchlist", fake_remove)
    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr.test:3003")
    monkeypatch.setattr(pulsarr, "api_key", "pul-key")
    monkeypatch.setattr(pulsarr, "get_quota_status", fake_quota)

    wl_res = as_viewer.post("/api/requests/watchlist/remove", json={"rating_key": "rk-done", "title": "Done Movie"})
    assert wl_res.status_code == 200
    assert wl_res.json()["ok"] is True
    assert wl_res.json()["quota"] is not None
    assert removed == ["rk-done"]

    # Maintainerr rescue logs SharedMutationAudit
    from app.integrations.maintainerr import maintainerr

    monkeypatch.setattr(maintainerr, "base_url", "http://maint.test:6246")

    async def fake_rescue(*args, **kwargs):
        return {"ok": True, "title": "Old Movie"}

    monkeypatch.setattr(maintainerr, "rescue_item", fake_rescue)
    rescue_res = as_viewer.post("/api/requests/leaving-soon/rescue", json={"collection_id": 1, "media_server_id": "99", "title": "Old Movie"})
    assert rescue_res.status_code == 200
    audit = db.exec(select(SharedMutationAudit).where(SharedMutationAudit.kind == "maintainerr_rescue")).first()
    assert audit is not None
    assert audit.title == "Old Movie"


@pytest.mark.asyncio
async def test_subtitle_timing_logs_shared_mutation_audit(viewer: User, db: Session, monkeypatch):
    from app import subtitles

    async def fake_shift(item, season, episode, offset_ms):
        return {"ok": True, "message": "Shifted"}

    monkeypatch.setattr(subtitles, "shift_timing", fake_shift)
    ctx = ToolContext(user=viewer, session=db)
    res = await execute_fix_subtitle_timing(
        ctx,
        {"item": {"title": "Severance", "media_type": "show", "rating_key": "rk-sev"}, "season": 1, "episode": 2, "offset_ms": 500},
    )
    assert res["ok"] is True
    audit = db.exec(select(SharedMutationAudit).where(SharedMutationAudit.kind == "subtitle_timing")).first()
    assert audit is not None
    assert audit.title == "Severance"


# ===========================================================================
# 5. Integrations, Watchdog, Guides, Onboarding
# ===========================================================================


@pytest.mark.asyncio
@respx.mock
async def test_plex_tracks_tautulli_history_and_arr_upcoming(viewer: User, db: Session, monkeypatch):
    # Plex get_media_tracks & get_recently_added
    monkeypatch.setattr(plex, "base_url", "http://plex.test:32400")
    monkeypatch.setattr(plex, "token", "plex-srv-tok")
    respx.get("http://plex.test:32400/library/metadata/101").respond(
        json={
            "MediaContainer": {
                "Metadata": [
                    {
                        "ratingKey": "101",
                        "title": "Dune",
                        "type": "movie",
                        "year": 2021,
                        "Media": [
                            {
                                "videoCodec": "hevc",
                                "videoResolution": "4k",
                                "bitrate": 24000,
                                "Part": [
                                    {
                                        "Stream": [
                                            {"streamType": 1, "codec": "hevc", "DOVIPresent": True},
                                            {"streamType": 2, "codec": "eac3", "language": "English", "channels": 6},
                                            {"streamType": 3, "codec": "srt", "language": "Greek"},
                                        ]
                                    }
                                ],
                            }
                        ],
                    }
                ]
            }
        }
    )
    respx.get("http://plex.test:32400/library/recentlyAdded").respond(
        json={"MediaContainer": {"Metadata": [{"ratingKey": "102", "title": "Alien", "type": "movie", "year": 1979}]}}
    )
    tracks = await plex.get_media_tracks("101")
    assert tracks["video"]["codec"] == "hevc"
    assert len(tracks["audio"]) == 1
    assert len(tracks["subtitles"]) == 1

    async def fake_plex_search(query, limit=8):
        return [{"rating_key": "101", "title": "Dune", "media_type": "movie", "year": 2021}]

    monkeypatch.setattr(plex, "search", fake_plex_search)
    ctx = ToolContext(user=viewer, session=db)
    tracks_res = await get_media_tracks(ctx, title="Dune")
    assert tracks_res.get("found") is True
    assert tracks_res["_widgets"][0]["kind"] == "media_tracks"

    recent = await plex.get_recently_added(limit=5)
    assert len(recent) == 1
    assert recent[0]["title"] == "Alien"

    # Tautulli playback history
    monkeypatch.setattr(tautulli, "base_url", "http://tautulli.test:8181")
    monkeypatch.setattr(tautulli, "api_key", "tau-key")

    async def fake_history(tautulli_user_id, length=10):
        return [{"full_title": "Heat", "state": "stopped", "transcode_decision": "direct play"}]

    monkeypatch.setattr(tautulli, "get_user_history", fake_history)
    hist_res = await get_my_playback_history(ctx, limit=5)
    assert hist_res["history"][0]["title"] == "Heat"

    # Arr calendar / upcoming
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "rad-key")
    respx.get("http://radarr.test:7878/api/v3/calendar").respond(
        json=[{"id": 1, "title": "Nosferatu", "digitalRelease": "2026-12-01"}]
    )
    up_res = await get_whats_new_and_upcoming(ctx, kind="upcoming")
    assert up_res["upcoming"][0]["title"] == "Nosferatu"


@pytest.mark.asyncio
@respx.mock
async def test_watchdog_ping_http_and_proactive_dedup(monkeypatch):
    from app import push, watchdog
    from app.integrations.discord import discord

    respx.get("http://svc.test/health").respond(status_code=200)
    assert await watchdog._ping_http("http://svc.test/health") is True

    # Proactive Owner dedup for pending approvals
    state = watchdog.WatchdogState()
    admin_notifs: list[tuple[str, str]] = []
    discord_notifs: list[str] = []

    async def fake_notify_admins(title="", body="", **kwargs):
        admin_notifs.append((title, body))
        return 1

    async def fake_discord(*, title="", description="", **kwargs):
        discord_notifs.append(title)

    async def fake_approvals():
        return [{"id": "req-55", "media": {"title": "Blade Runner"}, "requestedBy": {"plexUsername": "nikos"}}]

    monkeypatch.setattr(push, "notify_admins", fake_notify_admins)
    monkeypatch.setattr(discord, "send_watchdog_alert", fake_discord)
    monkeypatch.setattr(type(discord), "configured", property(lambda self: True))
    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr.test:3003")
    monkeypatch.setattr(pulsarr, "api_key", "pul-key")
    monkeypatch.setattr(pulsarr, "get_all_pending_approvals", fake_approvals)

    async def fake_prober():
        return {}

    await watchdog.watchdog_check_once(state, service_prober=fake_prober, disk_reader=lambda _p: None)
    await watchdog.watchdog_check_once(state, service_prober=fake_prober, disk_reader=lambda _p: None)
    # Deduped: only notified once for req-55!
    assert len(admin_notifs) == 1
    assert len(discord_notifs) == 1


def test_accent_insensitive_greek_guides_and_onboarding_env_smtp(tmp_path, monkeypatch):
    # Accent-insensitive Greek guide search ("υποτιτλοι" without accent matches "υπότιτλοι")
    results = search_guides("υποτιτλοι", "el")
    assert len(results) >= 1

    # .env SMTP + content/welcome.html fallback
    html_file = tmp_path / "welcome.html"
    html_file.write_text("<html><body>Welcome</body></html>", encoding="utf-8")
    monkeypatch.setattr(settings, "smtp_host", "smtp.example.com")
    monkeypatch.setattr(settings, "smtp_port", 587)
    monkeypatch.setattr(settings, "smtp_username", "bot@example.com")
    monkeypatch.setattr(settings, "smtp_password", "secret")
    monkeypatch.setattr(settings, "smtp_from", "MorpiceHub <bot@example.com>")
    monkeypatch.setattr(settings, "welcome_template_path", str(html_file))

    assert _resolve_welcome_html_path() == html_file
    assert welcome_email_configured() is True
    cfg = _resolve_smtp_config()
    assert cfg["smtp_server"] == "smtp.example.com"
    assert cfg["from"] == "MorpiceHub <bot@example.com>"
