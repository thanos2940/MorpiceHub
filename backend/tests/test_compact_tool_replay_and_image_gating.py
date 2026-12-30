"""Tests for compact bounded tool replay formatting and mid-turn image gating."""

from __future__ import annotations

import base64
import json

import httpx
import pytest
import respx
from sqlmodel import Session, select

from app.agent import loop as loop_module
from app.agent.gemini import FunctionCall, breaker, function_result_payload
from app.agent.handlers import READ_HANDLERS, ToolContext
from app.models import Conversation, Message, MessageRole, User

ENDPOINT = "https://generativelanguage.googleapis.com/v1/interactions"


def sse(*frames: dict | str) -> bytes:
    parts = []
    for frame in frames:
        raw = json.dumps(frame, ensure_ascii=False) if isinstance(frame, dict) else frame
        parts.append(f"data: {raw}\n\n")
    return "".join(parts).encode("utf-8")


@pytest.fixture(autouse=True)
def reset_gemini_breaker(monkeypatch):
    from app.agent.gemini import gemini

    monkeypatch.setattr(gemini, "api_key", "test-key")
    breaker.record_success()
    yield
    breaker.record_success()


def test_format_tool_results_for_replay_single_encoded_compact_layout(db: Session, viewer: User):
    items = [
        function_result_payload(
            FunctionCall(id="call_1", name="check_media", arguments={"title": "Dune"}),
            {"found": True, "title": "Dune", "note": "Διαθέσιμο σε 4K"},
        ),
        function_result_payload(
            FunctionCall(id="call_2", name="get_my_playback", arguments={}),
            {"streams": [{"title": "Dune", "state": "playing"}]},
        ),
    ]

    summary = loop_module._format_tool_results_for_replay(items)
    lines = summary.splitlines()

    assert lines[0] == "[Tool results from this turn]"
    assert lines[1] == 'check_media: {"found":true,"title":"Dune","note":"Διαθέσιμο σε 4K"}'
    assert lines[2] == 'get_my_playback: {"streams":[{"title":"Dune","state":"playing"}]}'
    assert '\\"' not in summary
    assert '"call_id"' not in summary
    assert '"function_result"' not in summary
    assert '"result"' not in summary

    # Verify _build_stale_retry_input preserves DB caps (12 msgs, 2000 chars) and step shape
    conv = Conversation(user_id=viewer.id or 1, title="History Caps")
    db.add(conv)
    db.commit()
    db.refresh(conv)
    for idx in range(14):
        role = MessageRole.USER if idx % 2 == 0 else MessageRole.ASSISTANT
        db.add(
            Message(
                conversation_id=conv.id or 1,
                role=role,
                content=f"msg-{idx}-" + ("x" * 2500),
            )
        )
    db.commit()

    steps = loop_module._build_stale_retry_input(db, conv.id, items)
    assert all(step["type"] in {"user_input", "model_output"} for step in steps)
    # 12 DB messages (indices 2..13) + trailing user_input for tool summary
    db_text_parts = [
        part["text"]
        for step in steps[:-1]
        for part in step["content"]
        if part.get("type") == "text"
    ]
    assert len(db_text_parts) == 12
    assert all(len(t) == 2000 for t in db_text_parts)
    assert db_text_parts[0].startswith("msg-2-")
    assert db_text_parts[-1].startswith("msg-13-")

    last_step = steps[-1]
    assert last_step["type"] == "user_input"
    assert last_step["content"][-1]["text"] == summary


def test_format_tool_results_for_replay_enforces_entry_and_total_caps_newest_first():
    items = [
        function_result_payload(
            FunctionCall(id=f"c_{idx}", name=f"tool_{idx}", arguments={}),
            {"round": idx, "payload": f"r{idx}-" + ("a" * 300)},
        )
        for idx in range(5)
    ]

    summary = loop_module._format_tool_results_for_replay(
        items,
        max_entry_chars=120,
        max_total_chars=360,
    )

    assert len(summary) <= 360
    assert summary.startswith("[Tool results from this turn]\n")
    assert "... [truncated]" in summary
    # Newest entries are preserved first in chronological order
    assert "tool_4:" in summary
    assert "tool_3:" in summary
    assert "tool_0:" not in summary
    assert summary.index("tool_3:") < summary.index("tool_4:")
    assert "earlier tool" in summary

    # Single oversized entry larger than max_total_chars stays bounded without false omission note
    single_summary = loop_module._format_tool_results_for_replay(
        [items[-1]],
        max_entry_chars=2000,
        max_total_chars=100,
    )
    assert len(single_summary) <= 100
    assert single_summary.startswith("[Tool results from this turn]\ntool_4:")
    assert "... [truncated]" in single_summary
    assert "omitted" not in single_summary


def test_decoded_base64_size_exact_boundary():
    for raw_len in (
        0,
        1,
        2,
        3,
        17,
        loop_module.MAX_RETRY_IMAGE_BYTES - 1,
        loop_module.MAX_RETRY_IMAGE_BYTES,
        loop_module.MAX_RETRY_IMAGE_BYTES + 1,
    ):
        encoded = base64.b64encode(b"x" * raw_len).decode("ascii")
        assert loop_module._decoded_base64_size(encoded) == raw_len

    # Whitespace-wrapped base64 still computes exact size
    wrapped = " \n".join(
        [base64.b64encode(b"hello world!").decode("ascii")[i : i + 4] for i in range(0, 16, 4)]
    )
    assert loop_module._decoded_base64_size(wrapped) == 12


@pytest.mark.asyncio
@respx.mock
async def test_run_turn_six_round_failover_respects_total_budget_and_keeps_latest_round(
    monkeypatch, viewer: User, db: Session
):
    monkeypatch.setattr(
        loop_module.gemini,
        "models",
        ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite"],
    )

    async def fake_check_media(ctx, **kwargs):
        title = kwargs.get("title", "Unknown")
        return {
            "found": True,
            "title": title,
            "details": f"info-for-{title}-" + ("z" * 2400),
        }

    monkeypatch.setitem(READ_HANDLERS, "check_media", fake_check_media)

    conv = Conversation(
        user_id=viewer.id or 1,
        title="Six Round Failover",
        gemini_interaction_id="prev_6r",
    )
    db.add(conv)
    db.commit()
    db.refresh(conv)

    def _round_call(round_idx: int) -> httpx.Response:
        return httpx.Response(
            200,
            content=sse(
                {"event_type": "interaction.created", "id": f"int_6r_{round_idx}"},
                {
                    "event_type": "interaction.completed",
                    "interaction": {
                        "id": f"int_6r_{round_idx}",
                        "status": "requires_action",
                        "steps": [
                            {
                                "type": "function_call",
                                "id": f"call_6r_{round_idx}",
                                "name": "check_media",
                                "arguments": {"title": f"MovieRound{round_idx}"},
                            }
                        ],
                    },
                },
            ),
            headers={"content-type": "text/event-stream"},
        )

    responses = [_round_call(i) for i in range(loop_module.MAX_TOOL_ROUNDS)]
    # Wrap-up hits 503 on primary, then succeeds on fallback model
    responses.extend(
        [
            httpx.Response(503, json={"error": {"message": "overloaded"}}),
            httpx.Response(
                200,
                content=sse(
                    {"event_type": "interaction.created", "id": "int_6r_fb"},
                    {
                        "event_type": "step.delta",
                        "index": 0,
                        "delta": {"text": "Checked all movies; MovieRound5 is available."},
                    },
                    {
                        "event_type": "interaction.completed",
                        "interaction": {"id": "int_6r_fb", "status": "completed", "steps": []},
                    },
                ),
                headers={"content-type": "text/event-stream"},
            ),
        ]
    )
    route = respx.post(ENDPOINT).mock(side_effect=responses)

    ctx = ToolContext(user=viewer, session=db, conversation_id=conv.id)
    events = [ev async for ev in loop_module.run_turn(ctx, conv, "Check all 6 movies")]

    assert route.call_count == loop_module.MAX_TOOL_ROUNDS + 2
    fb_req = json.loads(route.calls[-1].request.content)
    assert "previous_interaction_id" not in fb_req
    last_step = fb_req["input"][-1]
    assert last_step["type"] == "user_input"
    texts = [part["text"] for part in last_step["content"] if part.get("type") == "text"]
    tool_summary = next(t for t in texts if t.startswith("[Tool results from this turn]"))

    assert len(tool_summary) <= loop_module.MAX_TOOL_REPLAY_TOTAL_CHARS
    assert '\\"' not in tool_summary
    assert '"call_id"' not in tool_summary
    assert '"function_result"' not in tool_summary
    assert "... [truncated]" in tool_summary
    # Latest round result is guaranteed to be retained
    assert "MovieRound5" in tool_summary
    assert "MovieRound4" in tool_summary
    # Earliest round was evicted to stay within the 8,000-char total budget
    assert "MovieRound0" not in tool_summary
    assert any(e.get("type") == "text" and "MovieRound5" in e.get("text", "") for e in events)


@pytest.mark.asyncio
@respx.mock
async def test_run_turn_oversized_image_attached_on_round_0_and_omitted_on_round_1_failover(
    monkeypatch, viewer: User, db: Session
):
    monkeypatch.setattr(
        loop_module.gemini,
        "models",
        ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite"],
    )

    oversized_bytes = b"\x89PNG\r\n\x1a\n" + (b"A" * loop_module.MAX_RETRY_IMAGE_BYTES)
    assert len(oversized_bytes) > loop_module.MAX_RETRY_IMAGE_BYTES
    oversized_b64 = base64.b64encode(oversized_bytes).decode("ascii")
    oversized_image = {"data": oversized_b64, "mime_type": "image/png"}

    # 1. Round 0 failover: oversized image MUST still be attached
    conv0 = Conversation(
        user_id=viewer.id or 1,
        title="Large Img R0",
        gemini_interaction_id="prev_large_0",
    )
    db.add(conv0)
    db.commit()
    db.refresh(conv0)

    route0 = respx.post(ENDPOINT).mock(
        side_effect=[
            httpx.Response(429, json={"error": {"message": "rate limited"}}),
            httpx.Response(
                200,
                content=sse(
                    {"event_type": "interaction.created", "id": "int_large_r0_fb"},
                    {
                        "event_type": "step.delta",
                        "index": 0,
                        "delta": {"text": "I can read the large screenshot."},
                    },
                    {
                        "event_type": "interaction.completed",
                        "interaction": {
                            "id": "int_large_r0_fb",
                            "status": "completed",
                            "steps": [],
                        },
                    },
                ),
                headers={"content-type": "text/event-stream"},
            ),
        ]
    )

    ctx0 = ToolContext(user=viewer, session=db, conversation_id=conv0.id)
    events0 = [
        ev async for ev in loop_module.run_turn(ctx0, conv0, "Inspect this", image=oversized_image)
    ]
    assert route0.call_count == 2
    fb0 = json.loads(route0.calls[1].request.content)
    img_parts_0 = [p for p in fb0["input"][-1]["content"] if p.get("type") == "image"]
    assert len(img_parts_0) == 1
    assert img_parts_0[0]["data"] == oversized_b64
    assert any(e.get("type") == "text" and "large screenshot" in e.get("text", "") for e in events0)
    respx.clear()
    loop_module.gemini.clear_rate_limit_cooldowns()

    # 2. Round 1 failover: oversized image MUST be omitted with a text notice
    async def fake_check_media(ctx, **kwargs):
        return {"found": True, "title": "Interstellar"}

    monkeypatch.setitem(READ_HANDLERS, "check_media", fake_check_media)

    conv1 = Conversation(
        user_id=viewer.id or 1,
        title="Large Img R1",
        gemini_interaction_id="prev_large_1",
    )
    db.add(conv1)
    db.commit()
    db.refresh(conv1)

    route1 = respx.post(ENDPOINT).mock(
        side_effect=[
            httpx.Response(
                200,
                content=sse(
                    {"event_type": "interaction.created", "id": "int_large_r1_call"},
                    {
                        "event_type": "interaction.completed",
                        "interaction": {
                            "id": "int_large_r1_call",
                            "status": "requires_action",
                            "steps": [
                                {
                                    "type": "function_call",
                                    "id": "c_large_r1",
                                    "name": "check_media",
                                    "arguments": {"title": "Interstellar"},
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
                    {"event_type": "interaction.created", "id": "int_large_r1_fb"},
                    {
                        "event_type": "step.delta",
                        "index": 0,
                        "delta": {"text": "Interstellar is available."},
                    },
                    {
                        "event_type": "interaction.completed",
                        "interaction": {
                            "id": "int_large_r1_fb",
                            "status": "completed",
                            "steps": [],
                        },
                    },
                ),
                headers={"content-type": "text/event-stream"},
            ),
        ]
    )

    ctx1 = ToolContext(user=viewer, session=db, conversation_id=conv1.id)
    events1 = [
        ev
        async for ev in loop_module.run_turn(
            ctx1, conv1, "Check this movie", image=oversized_image
        )
    ]
    assert route1.call_count == 3
    fb1 = json.loads(route1.calls[2].request.content)
    last_step_1 = fb1["input"][-1]
    assert last_step_1["type"] == "user_input"
    img_parts_1 = [p for p in last_step_1["content"] if p.get("type") == "image"]
    text_parts_1 = [p["text"] for p in last_step_1["content"] if p.get("type") == "text"]
    assert img_parts_1 == []
    assert any("round 0" in t.lower() and "screenshot" in t.lower() for t in text_parts_1)
    assert any(
        t.startswith("[Tool results from this turn]") and "Interstellar" in t
        for t in text_parts_1
    )
    assert any(e.get("type") == "text" and "Interstellar is available." in e.get("text", "") for e in events1)
    respx.clear()

    # 3. Exact 512 KB threshold on Round 1 failover: MUST still be re-attached
    boundary_bytes = b"\x89PNG\r\n\x1a\n" + (b"B" * (loop_module.MAX_RETRY_IMAGE_BYTES - 8))
    assert len(boundary_bytes) == loop_module.MAX_RETRY_IMAGE_BYTES
    boundary_b64 = base64.b64encode(boundary_bytes).decode("ascii")
    boundary_image = {"data": boundary_b64, "mime_type": "image/png"}

    conv2 = Conversation(
        user_id=viewer.id or 1,
        title="Exact 512KB R1",
        gemini_interaction_id="prev_boundary_1",
    )
    db.add(conv2)
    db.commit()
    db.refresh(conv2)

    route2 = respx.post(ENDPOINT).mock(
        side_effect=[
            httpx.Response(
                200,
                content=sse(
                    {"event_type": "interaction.created", "id": "int_b_r1_call"},
                    {
                        "event_type": "interaction.completed",
                        "interaction": {
                            "id": "int_b_r1_call",
                            "status": "requires_action",
                            "steps": [
                                {
                                    "type": "function_call",
                                    "id": "c_b_r1",
                                    "name": "check_media",
                                    "arguments": {"title": "Interstellar"},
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
                    {"event_type": "interaction.created", "id": "int_b_r1_fb"},
                    {
                        "event_type": "step.delta",
                        "index": 0,
                        "delta": {"text": "Boundary image kept."},
                    },
                    {
                        "event_type": "interaction.completed",
                        "interaction": {
                            "id": "int_b_r1_fb",
                            "status": "completed",
                            "steps": [],
                        },
                    },
                ),
                headers={"content-type": "text/event-stream"},
            ),
        ]
    )

    ctx2 = ToolContext(user=viewer, session=db, conversation_id=conv2.id)
    _ = [
        ev
        async for ev in loop_module.run_turn(
            ctx2, conv2, "Check boundary image", image=boundary_image
        )
    ]
    assert route2.call_count == 3
    fb2 = json.loads(route2.calls[2].request.content)
    img_parts_2 = [p for p in fb2["input"][-1]["content"] if p.get("type") == "image"]
    assert len(img_parts_2) == 1
    assert img_parts_2[0]["data"] == boundary_b64

    # Base64 image payloads must never be persisted into SQLite message rows
    all_msgs = db.exec(
        select(Message).where(Message.conversation_id.in_([conv0.id, conv1.id, conv2.id]))
    ).all()
    assert all(oversized_b64 not in (m.content or "") for m in all_msgs)
    assert all(boundary_b64 not in (m.content or "") for m in all_msgs)
