"""Gemini Interactions API client: SSE parsing and the circuit breaker.

The streaming parser is the part most likely to break silently against a live
API, so these lock in the documented wire format — including the awkward case
where function-call arguments arrive as partial JSON fragments.
"""

import httpx
import pytest
import respx

from app.agent.gemini import (
    CircuitBreaker,
    GeminiClient,
    function_result_payload,
    FunctionCall,
)

ENDPOINT = "https://generativelanguage.googleapis.com/v1/interactions"


def sse(*frames: str) -> bytes:
    return ("".join(f"data: {frame}\n\n" for frame in frames)).encode()


@pytest.fixture
def gemini_client(monkeypatch):
    client = GeminiClient()
    client.api_key = "test-key"
    return client


async def collect(client, **kwargs):
    events = []
    async for event in client.stream(**kwargs):
        events.append(event)
    return events


@respx.mock
async def test_text_streams_incrementally(gemini_client):
    respx.post(ENDPOINT).mock(
        return_value=httpx.Response(
            200,
            content=sse(
                '{"event_type":"interaction.created","id":"int_1"}',
                '{"event_type":"step.delta","index":0,"delta":{"text":"Γεια"}}',
                '{"event_type":"step.delta","index":0,"delta":{"text":" σου"}}',
                '{"event_type":"interaction.completed","interaction":'
                '{"id":"int_1","status":"completed","steps":[]}}',
            ),
            headers={"content-type": "text/event-stream"},
        )
    )

    events = await collect(gemini_client, user_input="γεια")
    text_chunks = [e.text for e in events if e.kind == "text"]
    assert text_chunks == ["Γεια", " σου"]

    final = events[-1]
    assert final.kind == "complete"
    assert final.result.status == "completed"
    assert final.result.text == "Γεια σου"
    assert final.result.interaction_id == "int_1"
    assert final.result.needs_tools is False


@respx.mock
async def test_function_call_from_terminal_steps(gemini_client):
    respx.post(ENDPOINT).mock(
        return_value=httpx.Response(
            200,
            content=sse(
                '{"event_type":"interaction.created","id":"int_2"}',
                '{"event_type":"interaction.completed","interaction":{"id":"int_2",'
                '"status":"requires_action","steps":[{"type":"function_call",'
                '"id":"call_1","name":"check_media","arguments":{"title":"Dune"}}]}}',
            ),
            headers={"content-type": "text/event-stream"},
        )
    )

    events = await collect(gemini_client, user_input="do you have dune")
    result = events[-1].result

    assert result.needs_tools is True
    assert len(result.function_calls) == 1
    call = result.function_calls[0]
    assert call.name == "check_media"
    assert call.arguments == {"title": "Dune"}
    assert call.id == "call_1"


@respx.mock
async def test_arguments_accumulate_across_partial_deltas(gemini_client):
    """Arguments stream as JSON fragments that are only valid once reassembled."""
    respx.post(ENDPOINT).mock(
        return_value=httpx.Response(
            200,
            content=sse(
                '{"event_type":"interaction.created","id":"int_3"}',
                '{"event_type":"step.start","index":0,"step":{"type":"function_call",'
                '"id":"call_9","name":"check_media"}}',
                '{"event_type":"step.delta","index":0,"delta":{"arguments_delta":"{\\"tit"}}',
                '{"event_type":"step.delta","index":0,"delta":{"arguments_delta":"le\\":\\"The Bear\\"}"}}',
                '{"event_type":"interaction.completed","interaction":'
                '{"id":"int_3","status":"requires_action"}}',
            ),
            headers={"content-type": "text/event-stream"},
        )
    )

    events = await collect(gemini_client, user_input="the bear")
    result = events[-1].result

    assert len(result.function_calls) == 1
    assert result.function_calls[0].arguments == {"title": "The Bear"}


@respx.mock
async def test_rate_limit_is_reported_distinctly(gemini_client):
    respx.post(ENDPOINT).mock(return_value=httpx.Response(429, json={"error": "quota"}))

    events = await collect(gemini_client, user_input="hi")
    assert events[-1].kind == "error"
    assert events[-1].text == "assistant_rate_limited"


@respx.mock
async def test_transport_failure_is_handled(gemini_client):
    respx.post(ENDPOINT).mock(side_effect=httpx.ConnectError("refused"))

    events = await collect(gemini_client, user_input="hi")
    assert events[-1].kind == "error"
    assert events[-1].text == "assistant_unreachable"


async def test_missing_api_key_short_circuits():
    client = GeminiClient()
    client.api_key = None
    events = await collect(client, user_input="hi")
    assert events[-1].kind == "error"
    assert events[-1].text == "assistant_not_configured"


def test_function_result_matches_documented_wire_format():
    call = FunctionCall(id="call_1", name="check_media", arguments={})
    payload = function_result_payload(call, {"found": True})

    assert payload["type"] == "function_result"
    assert payload["call_id"] == "call_1"
    assert payload["name"] == "check_media"
    assert payload["result"] == [{"type": "text", "text": payload["result"][0]["text"]}]
    assert payload["result"][0]["type"] == "text"
    assert "found" in payload["result"][0]["text"]


def test_circuit_breaker_opens_and_recovers():
    breaker = CircuitBreaker(threshold=2, cooldown=300)

    assert breaker.is_open is False
    breaker.record_failure()
    assert breaker.is_open is False

    breaker.record_failure()
    assert breaker.is_open is True
    assert breaker.retry_after() > 0

    breaker.opened_at = None
    breaker.record_success()
    assert breaker.is_open is False
    assert breaker.failures == 0


def test_circuit_breaker_reopens_after_cooldown_elapses():
    breaker = CircuitBreaker(threshold=1, cooldown=0)
    breaker.record_failure()
    # A zero cooldown means the next check lets a probe through.
    assert breaker.is_open is False


@respx.mock
async def test_thinking_chunks_filtered_from_stream(gemini_client):
    """Gemini 2.0 Flash thinking chunks (thought: True, type: 'thought', <thought> tags) must never leak to user."""
    respx.post(ENDPOINT).mock(
        return_value=httpx.Response(
            200,
            content=sse(
                '{"event_type":"interaction.created","id":"int_thought"}',
                # Thought chunk with thought: True
                '{"event_type":"step.delta","index":0,"delta":{"thought":true,"text":"Thinking: The user wants a recommendation."}}',
                # Thought step with type: thought
                '{"event_type":"step.start","index":1,"step":{"type":"thought"}}',
                '{"event_type":"step.delta","index":1,"delta":{"text":"Let me check horror movies."}}',
                '{"event_type":"step.stop","index":1}',
                # Text step containing embedded <thought> tags
                '{"event_type":"step.start","index":2,"step":{"type":"text"}}',
                '{"event_type":"step.delta","index":2,"delta":{"text":"<thought>I should recommend Hereditary.</thought>Sure! "}}',
                '{"event_type":"step.delta","index":2,"delta":{"text":"<thought>Checking genre...</thought>Here are some "}}',
                '{"event_type":"step.delta","index":2,"delta":{"text":"great horror recommendations."}}',
                '{"event_type":"interaction.completed","interaction":'
                '{"id":"int_thought","status":"completed","steps":['
                '{"type":"thought","text":"Internal thoughts should be skipped."},'
                '{"type":"text","text":"<thought>Internal thought</thought>Sure! Here are some great horror recommendations."}'
                ']}}',
            ),
            headers={"content-type": "text/event-stream"},
        )
    )

    events = await collect(gemini_client, user_input="recommend horror")
    text_chunks = [e.text for e in events if e.kind == "text"]
    thinking_chunks = [e.text for e in events if e.kind == "thinking"]

    assert len(thinking_chunks) >= 1
    full_text = "".join(text_chunks)
    assert "Thinking" not in full_text
    assert "Internal thoughts" not in full_text
    assert "thought" not in full_text.lower()
    assert full_text == "Sure! Here are some great horror recommendations."

    final = events[-1]
    assert final.kind == "complete"
    assert "<thought>" not in final.result.text
    assert "Internal thoughts" not in final.result.text
    assert final.result.text == "Sure! Here are some great horror recommendations."


@respx.mock
async def test_rate_limit_exhaustion_records_failure_and_trips_breaker(
    gemini_client, monkeypatch
):
    """When every configured model returns HTTP 429, breaker.record_failure() is called and trips at threshold."""
    from app.agent.gemini import breaker

    monkeypatch.setattr(gemini_client, "models", ["gemini-primary", "gemini-fallback"])
    monkeypatch.setattr(breaker, "threshold", 2)
    monkeypatch.setattr(breaker, "cooldown", 120)
    breaker.reset()

    route = respx.post(ENDPOINT).mock(
        return_value=httpx.Response(429, json={"error": "quota"})
    )

    events1 = await collect(gemini_client, user_input="hi")
    assert events1[-1].kind == "error"
    assert events1[-1].text == "assistant_rate_limited"
    assert route.call_count == 2  # tried both models before recording failure
    assert breaker.failures == 1
    assert breaker.state == "closed"

    events2 = await collect(gemini_client, user_input="hi again")
    assert events2[-1].kind == "error"
    assert events2[-1].text == "assistant_rate_limited"
    assert route.call_count == 4
    assert breaker.failures == 2
    assert breaker.state == "open"
    assert breaker.is_open is True
    assert breaker.retry_after() > 0

    # Once open, subsequent calls fail fast without hitting Gemini.
    events3 = await collect(gemini_client, user_input="blocked")
    assert events3[-1].kind == "error"
    assert events3[-1].text.startswith("assistant_unavailable:")
    assert route.call_count == 4


@respx.mock
async def test_rate_limit_single_model_fallback_succeeds_without_breaker_failure(
    gemini_client, monkeypatch
):
    """HTTP 429 on the first model falls back to the next model without recording a breaker failure."""
    from app.agent.gemini import breaker

    monkeypatch.setattr(gemini_client, "models", ["gemini-primary", "gemini-fallback"])
    breaker.reset()

    route = respx.post(ENDPOINT).mock(
        side_effect=[
            httpx.Response(429, json={"error": "quota"}),
            httpx.Response(
                200,
                content=sse(
                    '{"event_type":"interaction.created","id":"int_fb"}',
                    '{"event_type":"step.delta","index":0,"delta":{"text":"Fallback reply"}}',
                    '{"event_type":"interaction.completed","interaction":'
                    '{"id":"int_fb","status":"completed","steps":[]}}',
                ),
                headers={"content-type": "text/event-stream"},
            ),
        ]
    )

    events = await collect(gemini_client, user_input="hello")
    assert route.call_count == 2
    assert events[-1].kind == "complete"
    assert events[-1].result.text == "Fallback reply"
    assert breaker.failures == 0
    assert breaker.state == "closed"


@respx.mock
async def test_half_open_probe_429_exhaustion_reopens_breaker_with_fresh_cooldown(
    gemini_client, monkeypatch
):
    """A half-open probe that exhausts all models with HTTP 429 immediately re-opens breaker with a fresh cooldown."""
    import time

    from app.agent.gemini import breaker

    monkeypatch.setattr(gemini_client, "models", ["gemini-primary", "gemini-fallback"])
    monkeypatch.setattr(breaker, "threshold", 1)
    monkeypatch.setattr(breaker, "cooldown", 120)
    breaker.reset()

    # Open the breaker and simulate an elapsed cooldown so the next call is a half-open probe.
    breaker.record_failure()
    assert breaker.state == "open"
    stale_opened_at = time.monotonic() - 125.0
    breaker.opened_at = stale_opened_at
    assert breaker.is_open is False

    route = respx.post(ENDPOINT).mock(
        return_value=httpx.Response(429, json={"error": "quota"})
    )

    events = await collect(gemini_client, user_input="probe")
    assert route.call_count == 2
    assert events[-1].kind == "error"
    assert events[-1].text == "assistant_rate_limited"

    # Must be re-opened with a refreshed opened_at (not released via cancel_probe with stale timestamp).
    assert breaker.state == "open"
    assert breaker.opened_at is not None
    assert breaker.opened_at > stale_opened_at + 100.0
    assert breaker.is_open is True
    assert breaker.retry_after() > 0

    # Immediate follow-up must fail fast without hitting Gemini.
    follow_up = await collect(gemini_client, user_input="after probe")
    assert route.call_count == 2
    assert follow_up[-1].kind == "error"
    assert follow_up[-1].text.startswith("assistant_unavailable:")


@respx.mock
@pytest.mark.parametrize(
    "failure_frame",
    [
        '{"event_type":"interaction.failed","interaction":{"id":"int_fail","status":"failed"}}',
        '{"event_type":"interaction.completed","interaction":{"id":"int_fail","status":"failed"}}',
        '{"event_type":"interaction.completed","interaction":{"id":"int_fail","status":"cancelled"}}',
        '{"event_type":"interaction.completed","interaction":{"id":"int_fail","status":"incomplete"}}',
        '{"event_type":"interaction.completed","interaction":{"id":"int_fail","status":"budget_exceeded"}}',
        '{"event_type":"interaction.status_update","interaction_id":"int_fail","status":"failed"}',
        '{"event_type":"interaction.status_update","interaction_id":"int_fail","status":"cancelled"}',
        '{"event_type":"interaction.status_update","interaction_id":"int_fail","status":"incomplete"}',
        '{"event_type":"interaction.status_update","interaction_id":"int_fail","status":"budget_exceeded"}',
    ],
)
async def test_terminal_failure_events_trigger_fallback_model(
    gemini_client, monkeypatch, failure_frame
):
    """Terminal failure events before text emission trigger failover to gemini_fallback_model."""
    import json

    from app.agent.gemini import breaker

    monkeypatch.setattr(gemini_client, "models", ["gemini-primary", "gemini-fallback"])
    breaker.reset()

    route = respx.post(ENDPOINT).mock(
        side_effect=[
            httpx.Response(
                200,
                content=sse(
                    '{"event_type":"interaction.created","id":"int_fail"}',
                    failure_frame,
                ),
                headers={"content-type": "text/event-stream"},
            ),
            httpx.Response(
                200,
                content=sse(
                    '{"event_type":"interaction.created","id":"int_fb"}',
                    '{"event_type":"step.delta","index":0,"delta":{"text":"Recovered via fallback"}}',
                    '{"event_type":"interaction.completed","interaction":'
                    '{"id":"int_fb","status":"completed","steps":[]}}',
                ),
                headers={"content-type": "text/event-stream"},
            ),
        ]
    )

    rebuilt_calls = 0

    def rebuild_input():
        nonlocal rebuilt_calls
        rebuilt_calls += 1
        return "rebuilt transcript"

    events = await collect(
        gemini_client,
        user_input="hello",
        previous_interaction_id="int_prev",
        fallback_input_builder=rebuild_input,
    )

    assert route.call_count == 2
    assert rebuilt_calls == 1
    first_body = json.loads(route.calls[0].request.content)
    second_body = json.loads(route.calls[1].request.content)
    assert first_body["model"] == "gemini-primary"
    assert first_body["previous_interaction_id"] == "int_prev"
    assert second_body["model"] == "gemini-fallback"
    assert "previous_interaction_id" not in second_body
    assert second_body["input"] == "rebuilt transcript"

    assert events[-1].kind == "complete"
    assert events[-1].result.text == "Recovered via fallback"
    assert events[-1].result.interaction_id == "int_fb"
    assert breaker.failures == 0
    assert breaker.state == "closed"


@respx.mock
async def test_status_update_non_terminal_and_requires_continuation_succeed(
    gemini_client, monkeypatch
):
    """Non-terminal status updates and requires_continuation keep streaming normally."""
    from app.agent.gemini import breaker

    breaker.reset()
    respx.post(ENDPOINT).mock(
        return_value=httpx.Response(
            200,
            content=sse(
                '{"event_type":"interaction.created","id":"int_cont"}',
                '{"event_type":"interaction.status_update","interaction_id":"int_cont","status":"in_progress"}',
                '{"event_type":"step.delta","index":0,"delta":{"text":"Part 1 "}}',
                '{"event_type":"interaction.completed","interaction":{"id":"int_cont","status":"requires_continuation"}}',
                '{"event_type":"interaction.status_update","interaction_id":"int_cont","status":"requires_continuation"}',
                '{"event_type":"step.delta","index":0,"delta":{"text":"Part 2"}}',
                '{"event_type":"interaction.completed","interaction":{"id":"int_cont","status":"completed","steps":[]}}',
            ),
            headers={"content-type": "text/event-stream"},
        )
    )

    events = await collect(gemini_client, user_input="continue")
    text = "".join(e.text for e in events if e.kind == "text")
    assert text == "Part 1 Part 2"
    assert events[-1].kind == "complete"
    assert events[-1].result.status == "completed"
    assert breaker.failures == 0


@respx.mock
async def test_partial_text_before_terminal_failure_does_not_failover_or_flush_residual(
    gemini_client, monkeypatch
):
    """Mid-stream terminal failure skips failover, skips thought-filter flush/harvest, and records 1 breaker failure."""
    from app.agent.gemini import breaker

    monkeypatch.setattr(gemini_client, "models", ["gemini-primary", "gemini-fallback"])
    monkeypatch.setattr(breaker, "threshold", 5)
    breaker.reset()

    route = respx.post(ENDPOINT).mock(
        return_value=httpx.Response(
            200,
            content=sse(
                '{"event_type":"interaction.created","id":"int_partial"}',
                '{"event_type":"step.delta","index":0,"delta":{"text":"Hello <tho"}}',
                '{"event_type":"interaction.completed","interaction":'
                '{"id":"int_partial","status":"incomplete","steps":[{"type":"text","text":"Should not harvest"}]}}',
            ),
            headers={"content-type": "text/event-stream"},
        )
    )

    events = await collect(gemini_client, user_input="hi")
    assert route.call_count == 1
    assert [e.text for e in events if e.kind == "text"] == ["Hello "]
    assert events[-1].kind == "error"
    assert events[-1].text == "assistant_error"
    assert breaker.failures == 1


@respx.mock
async def test_terminal_failure_exhaustion_records_single_breaker_failure(
    gemini_client, monkeypatch
):
    """When both primary and fallback emit terminal failures, breaker records exactly 1 failure."""
    from app.agent.gemini import breaker

    monkeypatch.setattr(gemini_client, "models", ["gemini-primary", "gemini-fallback"])
    monkeypatch.setattr(breaker, "threshold", 5)
    breaker.reset()

    route = respx.post(ENDPOINT).mock(
        return_value=httpx.Response(
            200,
            content=sse(
                '{"event_type":"interaction.created","id":"int_fail"}',
                '{"event_type":"interaction.failed","interaction":{"id":"int_fail","status":"failed"}}',
            ),
            headers={"content-type": "text/event-stream"},
        )
    )

    events = await collect(gemini_client, user_input="hi")
    assert route.call_count == 2
    assert events[-1].kind == "error"
    assert events[-1].text == "assistant_error"
    assert breaker.failures == 1


@respx.mock
@pytest.mark.parametrize(
    "failure_frame",
    [
        '{"event_type":"interaction.failed","interaction":{"id":"int_probe","status":"failed"}}',
        '{"event_type":"interaction.completed","interaction":{"id":"int_probe","status":"failed"}}',
        '{"event_type":"interaction.status_update","interaction_id":"int_probe","status":"budget_exceeded"}',
    ],
)
async def test_half_open_probe_terminal_failure_reopens_breaker(
    gemini_client, monkeypatch, failure_frame
):
    """A half-open probe receiving a terminal failure event re-opens the breaker instead of closing it."""
    import time

    from app.agent.gemini import breaker

    monkeypatch.setattr(gemini_client, "models", ["gemini-primary"])
    monkeypatch.setattr(breaker, "threshold", 1)
    monkeypatch.setattr(breaker, "cooldown", 120)
    breaker.reset()

    breaker.record_failure()
    assert breaker.state == "open"
    stale_opened_at = time.monotonic() - 125.0
    breaker.opened_at = stale_opened_at
    assert breaker.is_open is False

    route = respx.post(ENDPOINT).mock(
        return_value=httpx.Response(
            200,
            content=sse(
                '{"event_type":"interaction.created","id":"int_probe"}',
                failure_frame,
            ),
            headers={"content-type": "text/event-stream"},
        )
    )

    events = await collect(gemini_client, user_input="probe")
    assert route.call_count == 1
    assert events[-1].kind == "error"
    assert events[-1].text == "assistant_error"
    assert breaker.state == "open"
    assert breaker.opened_at is not None
    assert breaker.opened_at > stale_opened_at + 100.0
    assert breaker.is_open is True

    follow_up = await collect(gemini_client, user_input="after probe")
    assert route.call_count == 1
    assert follow_up[-1].kind == "error"
    assert follow_up[-1].text.startswith("assistant_unavailable:")


