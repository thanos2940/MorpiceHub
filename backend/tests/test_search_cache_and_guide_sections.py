"""Tests for per-model Gemini google_search capability caching and guide section retrieval."""

from __future__ import annotations

import json

import httpx
import pytest
import respx
from sqlmodel import Session

from app.agent import handlers
from app.agent.gemini import FunctionCall, GeminiClient, breaker, function_result_payload
from app.agent.handlers import ToolContext
from app.agent.tools import get_tools_for_user
from app.guides import get_guide, load_guides
from app.models import User

ENDPOINT = "https://generativelanguage.googleapis.com/v1/interactions"


def _sse(*events: dict) -> bytes:
    return "".join(f"data: {json.dumps(ev)}\n\n" for ev in events).encode()


def _ok_sse(interaction_id: str, text: str) -> httpx.Response:
    return httpx.Response(
        200,
        content=_sse(
            {"event_type": "interaction.created", "id": interaction_id},
            {"event_type": "step.delta", "index": 0, "delta": {"text": text}},
            {
                "event_type": "interaction.completed",
                "interaction": {"id": interaction_id, "status": "completed", "steps": []},
            },
        ),
        headers={"content-type": "text/event-stream"},
    )


def _llm_json(result: dict) -> str:
    copy = dict(result)
    copy.pop("_widgets", None)
    copy.pop("_options", None)
    copy.pop("confirmation", None)
    call = FunctionCall(id="call_test", name="search_guides", arguments={})
    return function_result_payload(call, copy)["result"][0]["text"]


SAMPLE_TOOLS = [
    {
        "type": "function",
        "name": "check_media",
        "description": "check",
        "parameters": {"type": "object", "properties": {}},
    }
]


@pytest.mark.asyncio
@respx.mock
async def test_gemini_caches_google_search_incompatibility_across_turns():
    breaker.reset()
    client = GeminiClient(google_search_incompat_ttl=3600)
    client.api_key = "test-key"
    client.models = ["gemini-3.5-flash-lite"]

    route = respx.post(ENDPOINT).mock(
        side_effect=[
            httpx.Response(
                400,
                json={"error": {"message": "google_search cannot be combined with function_calling"}},
            ),
            _ok_sse("int_turn_1", "Turn 1 answer"),
            _ok_sse("int_turn_2", "Turn 2 answer"),
            _ok_sse("int_turn_3", "Turn 3 answer"),
        ]
    )

    # Turn 1: probes google_search -> 400 -> caches incompatibility -> retries cleanly (2 HTTP calls)
    events1 = [ev async for ev in client.stream(user_input="turn 1", tools=SAMPLE_TOOLS)]
    assert events1[-1].kind == "complete"
    assert events1[-1].result.text == "Turn 1 answer"
    assert route.call_count == 2

    # Turn 2: skips google_search probe -> 1 HTTP call (3 total for 2 turns)
    events2 = [ev async for ev in client.stream(user_input="turn 2", tools=SAMPLE_TOOLS)]
    assert events2[-1].kind == "complete"
    assert events2[-1].result.text == "Turn 2 answer"
    assert route.call_count == 3

    # Verify request payloads: only call 0 had google_search/tool_choice
    body0 = json.loads(route.calls[0].request.content)
    body1 = json.loads(route.calls[1].request.content)
    body2 = json.loads(route.calls[2].request.content)

    assert any(t.get("type") == "google_search" for t in body0.get("tools", []))
    assert body0.get("generation_config", {}).get("tool_choice") == {
        "allowed_tools": {"mode": "validated"}
    }
    for clean_body in (body1, body2):
        assert not any(t.get("type") == "google_search" for t in clean_body.get("tools", []))
        assert "tool_choice" not in clean_body.get("generation_config", {})

    # Turn 3 also sends only 1 request
    events3 = [ev async for ev in client.stream(user_input="turn 3", tools=SAMPLE_TOOLS)]
    assert events3[-1].kind == "complete"
    assert route.call_count == 4
    assert breaker.failures == 0


@pytest.mark.asyncio
@respx.mock
async def test_gemini_google_search_incompatibility_cache_expires_after_ttl(monkeypatch):
    breaker.reset()
    now = [1000.0]
    monkeypatch.setattr("app.agent.gemini.time.monotonic", lambda: now[0])

    client = GeminiClient(google_search_incompat_ttl=60)
    client.api_key = "test-key"
    client.models = ["gemini-3.5-flash-lite"]

    route = respx.post(ENDPOINT).mock(
        side_effect=[
            httpx.Response(400, json={"error": {"message": "unsupported tool combination"}}),
            _ok_sse("int_1", "First"),
            _ok_sse("int_2", "Cached skip"),
            _ok_sse("int_3", "Re-probed after TTL"),
        ]
    )

    # Initial turn probes and caches incompatibility until t=1060.0
    ev1 = [ev async for ev in client.stream(user_input="q1", tools=SAMPLE_TOOLS)]
    assert ev1[-1].kind == "complete"
    assert route.call_count == 2

    # At t=1059.0 (still valid): skips probe
    now[0] = 1059.0
    ev2 = [ev async for ev in client.stream(user_input="q2", tools=SAMPLE_TOOLS)]
    assert ev2[-1].kind == "complete"
    assert route.call_count == 3
    body_cached = json.loads(route.calls[2].request.content)
    assert not any(t.get("type") == "google_search" for t in body_cached.get("tools", []))

    # At t=1061.0 (expired): re-probes google_search (and succeeds directly in 1 call)
    now[0] = 1061.0
    ev3 = [ev async for ev in client.stream(user_input="q3", tools=SAMPLE_TOOLS)]
    assert ev3[-1].kind == "complete"
    assert ev3[-1].result.text == "Re-probed after TTL"
    assert route.call_count == 4
    body_reprobed = json.loads(route.calls[3].request.content)
    assert any(t.get("type") == "google_search" for t in body_reprobed.get("tools", []))
    assert breaker.failures == 0


@pytest.mark.asyncio
@respx.mock
async def test_gemini_google_search_cache_is_scoped_per_model():
    breaker.reset()
    client = GeminiClient(google_search_incompat_ttl=3600)
    client.api_key = "test-key"
    client.models = ["gemini-primary", "gemini-fallback"]

    route = respx.post(ENDPOINT).mock(
        side_effect=[
            # Primary model rejects combined tools -> 400 -> retries cleanly
            httpx.Response(400, json={"error": {"message": "combined tools unsupported"}}),
            _ok_sse("int_primary", "Primary ok"),
            # Next turn: primary is cached as incompatible, hits 503 -> falls back to secondary
            httpx.Response(503, json={"error": {"message": "overloaded"}}),
            # Fallback model MUST still be probed with google_search independently
            _ok_sse("int_fallback", "Fallback ok"),
        ]
    )

    ev1 = [ev async for ev in client.stream(user_input="q1", tools=SAMPLE_TOOLS)]
    assert ev1[-1].kind == "complete"
    assert route.call_count == 2

    ev2 = [ev async for ev in client.stream(user_input="q2", tools=SAMPLE_TOOLS)]
    assert ev2[-1].kind == "complete"
    assert ev2[-1].result.text == "Fallback ok"
    assert route.call_count == 4

    primary_second_call = json.loads(route.calls[2].request.content)
    fallback_first_call = json.loads(route.calls[3].request.content)

    assert primary_second_call["model"] == "gemini-primary"
    assert not any(t.get("type") == "google_search" for t in primary_second_call.get("tools", []))

    assert fallback_first_call["model"] == "gemini-fallback"
    assert any(t.get("type") == "google_search" for t in fallback_first_call.get("tools", []))


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "error_message",
    [
        "google_search cannot be combined with function_calling in this interaction",
        "tool_choice is not supported for this interaction",
        "google_search is incompatible with previous_interaction_id",
    ],
)
@respx.mock
async def test_gemini_chained_turn_google_search_400_retries_in_place_and_caches(
    error_message: str,
):
    breaker.reset()
    client = GeminiClient(google_search_incompat_ttl=3600)
    client.api_key = "test-key"
    client.models = ["gemini-3.5-flash-lite"]

    route = respx.post(ENDPOINT).mock(
        side_effect=[
            httpx.Response(400, json={"error": {"message": error_message}}),
            _ok_sse("int_turn_2", "Chained retry ok"),
            _ok_sse("int_turn_3", "Chained cached ok"),
        ]
    )

    events1 = [
        ev
        async for ev in client.stream(
            user_input="follow-up 1",
            tools=SAMPLE_TOOLS,
            previous_interaction_id="int_turn_1",
        )
    ]
    assert events1[-1].kind == "complete"
    assert events1[-1].result.text == "Chained retry ok"
    assert route.call_count == 2
    assert client._is_google_search_incompatible("gemini-3.5-flash-lite")

    body0 = json.loads(route.calls[0].request.content)
    body1 = json.loads(route.calls[1].request.content)
    assert body0["previous_interaction_id"] == "int_turn_1"
    assert body1["previous_interaction_id"] == "int_turn_1"
    assert any(t.get("type") == "google_search" for t in body0.get("tools", []))
    assert not any(t.get("type") == "google_search" for t in body1.get("tools", []))
    assert "tool_choice" not in body1.get("generation_config", {})

    # Next chained turn skips the probe and completes in 1 HTTP call
    events2 = [
        ev
        async for ev in client.stream(
            user_input="follow-up 2",
            tools=SAMPLE_TOOLS,
            previous_interaction_id="int_turn_2",
        )
    ]
    assert events2[-1].kind == "complete"
    assert events2[-1].result.text == "Chained cached ok"
    assert route.call_count == 3
    assert breaker.failures == 0


@pytest.mark.asyncio
@respx.mock
async def test_gemini_chained_turn_stale_interaction_400_does_not_poison_search_cache():
    breaker.reset()
    client = GeminiClient(google_search_incompat_ttl=3600)
    client.api_key = "test-key"
    client.models = ["gemini-3.5-flash-lite"]

    route = respx.post(ENDPOINT).mock(
        return_value=httpx.Response(
            400, json={"error": {"message": "Interaction not found"}}
        )
    )

    events = [
        ev
        async for ev in client.stream(
            user_input="follow-up on stale id",
            tools=SAMPLE_TOOLS,
            previous_interaction_id="int_stale_999",
        )
    ]
    assert route.call_count == 1
    assert len(events) == 1
    assert events[0].kind == "error"
    assert events[0].text == "stale_interaction"
    assert breaker.failures == 0
    assert not client._is_google_search_incompatible("gemini-3.5-flash-lite")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "error_message",
    [
        "Invalid interaction payload: bad parameter",
        "Requested tool not found in declarations",
    ],
)
@respx.mock
async def test_gemini_non_stale_400_with_interaction_or_not_found_returns_assistant_error(
    error_message: str,
):
    breaker.reset()
    client = GeminiClient(google_search_incompat_ttl=3600)
    client.api_key = "test-key"
    client.models = ["gemini-3.5-flash-lite"]

    route = respx.post(ENDPOINT).mock(
        return_value=httpx.Response(
            400, json={"error": {"message": error_message}}
        )
    )

    # No custom tools -> google_search_added is False; must fall through to assistant_error
    events = [
        ev
        async for ev in client.stream(
            user_input="hello",
            previous_interaction_id="int_valid_1",
        )
    ]
    assert route.call_count == 1
    assert len(events) == 1
    assert events[0].kind == "error"
    assert events[0].text == "assistant_error"
    assert breaker.failures == 1


@pytest.mark.asyncio
@respx.mock
async def test_gemini_unclassified_400_on_both_attempts_does_not_poison_search_cache():
    breaker.reset()
    model = "gemini-3.5-flash-lite"
    client = GeminiClient(google_search_incompat_ttl=3600)
    client.api_key = "test-key"
    client.models = [model]

    route = respx.post(ENDPOINT).mock(
        side_effect=[
            httpx.Response(400, json={"error": {"message": "Unable to process input image"}}),
            httpx.Response(400, json={"error": {"message": "Unable to process input image"}}),
            _ok_sse("int_next_turn", "Next turn ok"),
        ]
    )

    events = [ev async for ev in client.stream(user_input="bad image", tools=SAMPLE_TOOLS)]
    assert route.call_count == 2
    assert len(events) == 1
    assert events[0].kind == "error"
    assert events[0].text == "assistant_error"
    assert breaker.failures == 1
    assert client.is_google_search_enabled(model) is True
    assert not client._is_google_search_incompatible(model)

    body0 = json.loads(route.calls[0].request.content)
    body1 = json.loads(route.calls[1].request.content)
    assert any(t.get("type") == "google_search" for t in body0.get("tools", []))
    assert not any(t.get("type") == "google_search" for t in body1.get("tools", []))

    # A subsequent turn on the same model must still include google_search.
    next_events = [ev async for ev in client.stream(user_input="normal turn", tools=SAMPLE_TOOLS)]
    assert next_events[-1].kind == "complete"
    assert next_events[-1].result.text == "Next turn ok"
    assert route.call_count == 3
    body2 = json.loads(route.calls[2].request.content)
    assert any(t.get("type") == "google_search" for t in body2.get("tools", []))


@pytest.mark.asyncio
@respx.mock
async def test_gemini_unclassified_400_caches_incompatibility_when_retry_succeeds():
    breaker.reset()
    model = "gemini-3.5-flash-lite"
    client = GeminiClient(google_search_incompat_ttl=3600)
    client.api_key = "test-key"
    client.models = [model]

    route = respx.post(ENDPOINT).mock(
        side_effect=[
            httpx.Response(400, json={"error": {"message": "Request contains an invalid argument"}}),
            _ok_sse("int_turn_1", "Fallback succeeded"),
            _ok_sse("int_turn_2", "Cached skip succeeded"),
        ]
    )

    events1 = [ev async for ev in client.stream(user_input="turn 1", tools=SAMPLE_TOOLS)]
    assert events1[-1].kind == "complete"
    assert events1[-1].result.text == "Fallback succeeded"
    assert route.call_count == 2
    assert breaker.failures == 0
    assert client.is_google_search_enabled(model) is False
    assert client._is_google_search_incompatible(model)

    # Subsequent turn skips the google_search probe and succeeds in 1 HTTP call.
    events2 = [ev async for ev in client.stream(user_input="turn 2", tools=SAMPLE_TOOLS)]
    assert events2[-1].kind == "complete"
    assert events2[-1].result.text == "Cached skip succeeded"
    assert route.call_count == 3
    body2 = json.loads(route.calls[2].request.content)
    assert not any(t.get("type") == "google_search" for t in body2.get("tools", []))
    assert "tool_choice" not in body2.get("generation_config", {})


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "retry_response",
    [
        httpx.Response(503, json={"error": {"message": "Service temporarily overloaded"}}),
        httpx.Response(
            200,
            content=_sse(
                {"event_type": "interaction.created", "id": "int_fail_1"},
                {
                    "event_type": "interaction.failed",
                    "interaction": {"id": "int_fail_1", "status": "failed"},
                },
            ),
            headers={"content-type": "text/event-stream"},
        ),
        httpx.Response(
            200,
            content=_sse(
                {
                    "event_type": "error",
                    "error": {"code": "INVALID_ARGUMENT", "message": "Unable to process input"},
                }
            ),
            headers={"content-type": "text/event-stream"},
        ),
    ],
    ids=["http_503", "sse_interaction_failed", "sse_error_event"],
)
@respx.mock
async def test_gemini_unclassified_400_followed_by_retry_failure_keeps_search_cache_clean(
    retry_response: httpx.Response,
):
    breaker.reset()
    model = "gemini-3.5-flash-lite"
    client = GeminiClient(google_search_incompat_ttl=3600)
    client.api_key = "test-key"
    client.models = [model]

    route = respx.post(ENDPOINT).mock(
        side_effect=[
            httpx.Response(400, json={"error": {"message": "Unable to process input image"}}),
            retry_response,
        ]
    )

    events = [ev async for ev in client.stream(user_input="hello", tools=SAMPLE_TOOLS)]
    assert route.call_count == 2
    assert len(events) == 1
    assert events[0].kind == "error"
    assert events[0].text == "assistant_error"
    assert client.is_google_search_enabled(model) is True
    assert not client._is_google_search_incompatible(model)


def test_all_guides_parse_into_expected_h2_sections_without_dropping_text():
    guides = load_guides(force=True)
    assert len(guides) == 10

    expected_counts = {
        "getting-started": 4,
        "pin-libraries": 4,
        "playback-quality": 4,
        "request-content": 5,
        "subtitles": 5,
    }

    for key, guide in guides.items():
        assert len(guide.sections) == expected_counts[guide.id], (
            f"Unexpected section count for {key}: {len(guide.sections)}"
        )
        # Reconstructing sections must preserve every non-empty section line verbatim.
        first_heading_line = guide.sections[0].content.splitlines()[0]
        body_lines = guide.body.splitlines()
        first_h2_idx = body_lines.index(first_heading_line)
        section_lines = [
            ln
            for ln in "\n\n".join(sec.content for sec in guide.sections).splitlines()
            if ln.strip()
        ]
        original_section_lines = [ln for ln in body_lines[first_h2_idx:] if ln.strip()]
        assert section_lines == original_section_lines, f"Dropped or altered text in {key}"

        for sec in guide.sections:
            assert sec.heading
            assert sec.slug
            assert sec.content.startswith(f"## {sec.heading}")


def test_search_guides_tool_schema_exposes_optional_section(viewer: User):
    schema = next(t for t in get_tools_for_user(viewer) if t["name"] == "search_guides")
    props = schema["parameters"]["properties"]
    assert {"guide_id", "query", "section"}.issubset(props.keys())
    assert "required" not in schema["parameters"]


async def test_search_guides_returns_verbatim_out_of_sync_section_el_and_en(
    db: Session, viewer: User
):
    # Greek query ("υπότιτλοι συγχρονισμός")
    el_ctx = ToolContext(user=viewer, session=db)
    el_res = await handlers.search_guides(el_ctx, query="υπότιτλοι συγχρονισμός")
    assert len(el_res["guides"]) >= 1
    el_entry = el_res["guides"][0]
    el_guide = get_guide("subtitles", "el")
    assert el_guide is not None
    el_sync_section = el_guide.sections[3]

    assert el_entry["id"] == "subtitles"
    assert el_entry["content"] == el_sync_section.content
    assert "Μετατόπιση υποτίτλων" in el_entry["content"]
    assert "available_sections" in el_entry
    assert len(el_entry["available_sections"]) == 4
    assert el_sync_section.heading not in el_entry["available_sections"]

    el_payload = _llm_json(el_res)
    assert len(el_payload) < 2500
    assert len(el_payload.encode("utf-8")) < 3000  # down from 7,482 bytes (>60% reduction)

    # English query ("subtitle sync")
    en_user = User(
        plex_uuid="uuid-en-viewer",
        plex_user_id="2002",
        username="alex",
        tautulli_user_id="2002",
        locale="en",
    )
    db.add(en_user)
    db.commit()
    db.refresh(en_user)

    en_ctx = ToolContext(user=en_user, session=db)
    en_res = await handlers.search_guides(en_ctx, query="subtitle sync")
    assert len(en_res["guides"]) >= 1
    en_entry = en_res["guides"][0]
    en_guide = get_guide("subtitles", "en")
    assert en_guide is not None
    en_sync_section = en_guide.sections[3]

    assert en_entry["id"] == "subtitles"
    assert en_entry["content"] == en_sync_section.content
    assert "Subtitle offset" in en_entry["content"]
    assert "available_sections" in en_entry
    assert len(en_entry["available_sections"]) == 4
    assert en_sync_section.heading not in en_entry["available_sections"]

    en_payload = _llm_json(en_res)
    assert len(en_payload.encode("utf-8")) < 2500


async def test_search_guides_explicit_section_and_full_guide_fallback(
    db: Session, viewer: User
):
    ctx = ToolContext(user=viewer, session=db)
    el_guide = get_guide("subtitles", "el")
    assert el_guide is not None

    # 1. guide_id with no query or section returns the full guide body verbatim.
    full = await handlers.search_guides(ctx, guide_id="subtitles")
    assert len(full["guides"]) == 1
    assert full["guides"][0]["content"] == el_guide.body
    assert "available_sections" not in full["guides"][0]

    # 2. Explicit section lookup by exact heading returns that single section verbatim + available_sections.
    target_sec = el_guide.sections[4]
    by_heading = await handlers.search_guides(
        ctx, guide_id="subtitles", section=target_sec.heading
    )
    assert by_heading["guides"][0]["content"] == target_sec.content
    assert by_heading["guides"][0]["available_sections"] == [
        s.heading for s in el_guide.sections if s.slug != target_sec.slug
    ]

    # 3. Explicit section lookup by slug returns that single section verbatim.
    by_slug = await handlers.search_guides(
        ctx, guide_id="subtitles", section=target_sec.slug
    )
    assert by_slug["guides"][0]["content"] == target_sec.content

    # 4. Broad single-word query falls back to full guide body.
    broad = await handlers.search_guides(ctx, guide_id="subtitles", query="υπότιτλοι")
    assert broad["guides"][0]["content"] == el_guide.body
