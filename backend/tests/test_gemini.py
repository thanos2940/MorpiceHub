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
async def test_rate_limit_is_reported_distinctly(gemini_client, monkeypatch):
    from app.config import settings

    monkeypatch.setattr(settings, "gemini_rate_limit_backoff_base", 0.0)
    respx.post(ENDPOINT).mock(return_value=httpx.Response(429, json={"error": "quota"}))

    events = await collect(gemini_client, user_input="hi")
    assert events[-1].kind == "error"
    assert events[-1].text.startswith("assistant_rate_limited:")
    assert int(events[-1].text.split(":")[1]) >= 1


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
async def test_rate_limit_exhaustion_uses_cooldown_without_tripping_breaker(
    gemini_client, monkeypatch
):
    """When every configured model returns HTTP 429, a short per-model cooldown applies without tripping breaker."""
    from app.agent.gemini import breaker
    from app.config import settings

    monkeypatch.setattr(gemini_client, "models", ["gemini-primary", "gemini-fallback"])
    monkeypatch.setattr(settings, "gemini_rate_limit_backoff_base", 0.0)
    monkeypatch.setattr(settings, "gemini_rate_limit_cooldown", 12.0)
    monkeypatch.setattr(breaker, "threshold", 1)
    monkeypatch.setattr(breaker, "cooldown", 120)
    breaker.reset()

    route = respx.post(ENDPOINT).mock(
        return_value=httpx.Response(429, json={"error": "quota"})
    )

    events1 = await collect(gemini_client, user_input="hi")
    assert events1[-1].kind == "error"
    assert events1[-1].text == "assistant_rate_limited:12"
    assert route.call_count == 2  # tried both models
    assert breaker.failures == 0
    assert breaker.state == "closed"
    assert breaker.is_open is False
    assert gemini_client.rate_limit_retry_after("gemini-primary") > 0
    assert gemini_client.rate_limit_retry_after("gemini-fallback") > 0

    # While models are in 429 cooldown, subsequent calls fail fast with remaining seconds without hitting Gemini.
    events2 = await collect(gemini_client, user_input="blocked by cooldown")
    assert events2[-1].kind == "error"
    assert events2[-1].text.startswith("assistant_rate_limited:")
    assert route.call_count == 2
    assert breaker.failures == 0
    assert breaker.is_open is False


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
async def test_half_open_probe_429_exhaustion_uses_cooldown_without_reopening_breaker(
    gemini_client, monkeypatch
):
    """A half-open probe that hits HTTP 429 sets per-model cooldown and does not reopen the global breaker."""
    import time

    from app.agent.gemini import breaker
    from app.config import settings

    monkeypatch.setattr(gemini_client, "models", ["gemini-primary", "gemini-fallback"])
    monkeypatch.setattr(settings, "gemini_rate_limit_backoff_base", 0.0)
    monkeypatch.setattr(settings, "gemini_rate_limit_cooldown", 10.0)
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
    assert events[-1].text == "assistant_rate_limited:10"
    assert gemini_client.rate_limit_retry_after("gemini-primary") > 0
    assert gemini_client.rate_limit_retry_after("gemini-fallback") > 0

    # Probe is released cleanly without refreshing/reopening the global breaker.
    assert breaker.opened_at == stale_opened_at

    # Immediate follow-up fails fast on 429 cooldown without hitting Gemini.
    follow_up = await collect(gemini_client, user_input="after probe")
    assert route.call_count == 2
    assert follow_up[-1].kind == "error"
    assert follow_up[-1].text.startswith("assistant_rate_limited:")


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



def test_streaming_thought_filter_split_tags_and_finalize():
    """StreamingThoughtFilter handles partial opening/closing tags and EOF flushes."""
    from app.agent.gemini import StreamingThoughtFilter

    flt = StreamingThoughtFilter()
    assert flt.process("") == ""

    # False-positive partial opening tag ("<t" followed by normal text) flushes cleanly.
    assert flt.process("Price <t") == "Price "
    assert flt.process("han 10") == "<than 10"

    # Real split opening tag across chunks, followed by non-matching thought body,
    # a false-positive partial closing tag ("</tho" followed by more thought text),
    # and a real split closing tag ("</tho" + "ught>").
    assert flt.process(" Hello <tho") == " Hello "
    assert flt.process("ught>internal reasoning") == ""
    assert flt.process(" still thinking </tho") == ""
    assert flt.process("x more secret </tho") == ""
    assert flt.process("ught>world!") == "world!"

    # Trailing partial opening tag at EOF is flushed by finalize().
    assert flt.process(" end <th") == " end "
    assert flt.finalize() == "<th"
    assert flt.finalize() == ""

    # Unclosed <thought> at EOF must be suppressed by finalize().
    flt_unclosed = StreamingThoughtFilter()
    assert flt_unclosed.process("Visible <thought>secret trailing") == "Visible "
    assert flt_unclosed.finalize() == ""


@respx.mock
async def test_stream_flushes_trailing_partial_tag_at_eof(gemini_client):
    """Buffered partial opening tag is flushed as a text event at EOF via finalize()."""
    respx.post(ENDPOINT).mock(
        return_value=httpx.Response(
            200,
            content=sse(
                '{"event_type":"interaction.created","id":"int_eof_flush"}',
                '{"event_type":"step.delta","index":0,"delta":{"text":"Score <th"}}',
                '{"event_type":"interaction.completed","interaction":'
                '{"id":"int_eof_flush","status":"completed","steps":[]}}',
            ),
            headers={"content-type": "text/event-stream"},
        )
    )

    events = await collect(gemini_client, user_input="score")
    text_chunks = [e.text for e in events if e.kind == "text"]
    assert text_chunks == ["Score ", "<th"]
    assert events[-1].kind == "complete"
    assert events[-1].result.text == "Score <th"


@respx.mock
async def test_step_start_model_output_and_inline_function_call_arguments(gemini_client):
    """step.start emits model_output text and captures inline dict/str function_call arguments."""
    respx.post(ENDPOINT).mock(
        return_value=httpx.Response(
            200,
            content=sse(
                '{"event_type":"interaction.created","id":"int_step_start"}',
                '{"event_type":"step.start","index":0,"step":{"type":"model_output",'
                '"content":[{"type":"text","text":"<thought>secret</thought>Checking now..."}]}}',
                '{"event_type":"step.start","index":1,"step":{"type":"function_call",'
                '"id":"call_dict","name":"check_media","arguments":{"title":"Dune"}}}',
                '{"event_type":"step.start","index":2,"step":{"type":"function_call",'
                '"id":"call_str","name":"search_guides","arguments":"{\\"query\\":\\"plex\\"}"}}',
                '{"event_type":"interaction.completed","interaction":'
                '{"id":"int_step_start","status":"requires_action"}}',
            ),
            headers={"content-type": "text/event-stream"},
        )
    )

    events = await collect(gemini_client, user_input="check dune")
    text_chunks = [e.text for e in events if e.kind == "text"]
    assert text_chunks == ["Checking now..."]

    result = events[-1].result
    assert result.needs_tools is True
    assert [(c.id, c.name, c.arguments) for c in result.function_calls] == [
        ("call_dict", "check_media", {"title": "Dune"}),
        ("call_str", "search_guides", {"query": "plex"}),
    ]


@respx.mock
async def test_step_stop_function_call_assembly_dict_and_str(gemini_client):
    """step.stop populates missing metadata and overwrites arguments for dict and str payloads."""
    respx.post(ENDPOINT).mock(
        return_value=httpx.Response(
            200,
            content=sse(
                '{"event_type":"interaction.created","id":"int_step_stop"}',
                '{"event_type":"step.stop","index":0,"step":{"type":"function_call",'
                '"id":"call_a","name":"check_media","arguments":{"title":"Arrival"}}}',
                '{"event_type":"step.stop","index":1,"step":{"type":"function_call",'
                '"id":"call_b","name":"get_media_tracks","arguments":"{\\"title\\":\\"Andor\\"}"}}',
                '{"event_type":"interaction.completed","interaction":'
                '{"id":"int_step_stop","status":"requires_action"}}',
            ),
            headers={"content-type": "text/event-stream"},
        )
    )

    events = await collect(gemini_client, user_input="check")
    result = events[-1].result
    assert result.needs_tools is True
    assert [(c.id, c.name, c.arguments) for c in result.function_calls] == [
        ("call_a", "check_media", {"title": "Arrival"}),
        ("call_b", "get_media_tracks", {"title": "Andor"}),
    ]


@respx.mock
async def test_requires_continuation_skips_intermediate_completion(gemini_client):
    """An interaction.completed frame with status=requires_continuation does not finalize early."""
    respx.post(ENDPOINT).mock(
        return_value=httpx.Response(
            200,
            content=sse(
                '{"event_type":"interaction.created","id":"int_cont"}',
                '{"event_type":"step.delta","index":0,"delta":{"text":"Part 1 "}}',
                '{"event_type":"interaction.completed","interaction":'
                '{"id":"int_cont","status":"requires_continuation"}}',
                '{"event_type":"step.delta","index":1,"delta":{"text":"Part 2"}}',
                '{"event_type":"interaction.completed","interaction":'
                '{"id":"int_cont","status":"completed","steps":[],'
                '"usage":{"total_input_tokens":10,"total_output_tokens":5,"total_tokens":15}}}',
            ),
            headers={"content-type": "text/event-stream"},
        )
    )

    events = await collect(gemini_client, user_input="continue")
    assert events[-1].kind == "complete"
    result = events[-1].result
    assert result.status == "completed"
    assert result.text == "Part 1 Part 2"
    assert result.usage["total_tokens"] == 15


@respx.mock
async def test_eof_unknown_status_recovery_text_and_tools(gemini_client):
    """When SSE ends without interaction.completed, status resolves from streamed content."""
    respx.post(ENDPOINT).mock(
        side_effect=[
            httpx.Response(
                200,
                content=sse(
                    '{"event_type":"interaction.created","id":"int_eof_text"}',
                    '{"event_type":"step.delta","index":0,"delta":{"text":"Done without terminal frame"}}',
                ),
                headers={"content-type": "text/event-stream"},
            ),
            httpx.Response(
                200,
                content=sse(
                    '{"event_type":"interaction.created","id":"int_eof_tool"}',
                    '{"event_type":"step.start","index":0,"step":{"type":"function_call",'
                    '"id":"call_eof","name":"check_media","arguments":{"title":"Heat"}}}',
                ),
                headers={"content-type": "text/event-stream"},
            ),
        ]
    )

    events_text = await collect(gemini_client, user_input="hi")
    assert events_text[-1].kind == "complete"
    assert events_text[-1].result.status == "completed"
    assert events_text[-1].result.text == "Done without terminal frame"

    events_tool = await collect(gemini_client, user_input="heat")
    assert events_tool[-1].kind == "complete"
    assert events_tool[-1].result.status == "requires_action"
    assert events_tool[-1].result.needs_tools is True
    assert events_tool[-1].result.function_calls[0].arguments == {"title": "Heat"}


@respx.mock
async def test_harvest_steps_text_fallback_and_string_arguments(gemini_client):
    """Terminal steps supply text (with thoughts stripped) and parse string function_call arguments."""
    respx.post(ENDPOINT).mock(
        return_value=httpx.Response(
            200,
            content=sse(
                '{"event_type":"interaction.created","id":"int_harvest"}',
                '{"event_type":"interaction.completed","interaction":{"id":"int_harvest",'
                '"status":"completed","steps":['
                '{"type":"text","text":"<thought>hidden</thought>Final harvested text."},'
                '{"type":"function_call","id":"call_s","name":"check_media",'
                '"arguments":"{\\"title\\":\\"Alien\\"}"}'
                ']}}',
            ),
            headers={"content-type": "text/event-stream"},
        )
    )

    events = await collect(gemini_client, user_input="alien")
    text_chunks = [e.text for e in events if e.kind == "text"]
    assert text_chunks == ["Final harvested text."]
    result = events[-1].result
    assert result.text == "Final harvested text."
    assert len(result.function_calls) == 1
    assert result.function_calls[0].arguments == {"title": "Alien"}


def test_safe_json_and_to_dict_helpers():
    """_safe_json and _to_dict handle malformed JSON, non-dicts, Pydantic dumps, and errors."""
    from app.agent.gemini import _safe_json, _to_dict

    assert _safe_json("") is None
    assert _safe_json("{invalid json") is None
    assert _safe_json("[1, 2, 3]") is None
    assert _safe_json('{"ok": true}') == {"ok": True}

    assert _to_dict(None) == {}
    assert _to_dict({"total_tokens": 42}) == {"total_tokens": 42}

    class _Dumpable:
        def model_dump(self, exclude_none: bool = False):
            assert exclude_none is True
            return {"total_input_tokens": 12, "total_output_tokens": 8}

    class _BrokenDump:
        def model_dump(self, exclude_none: bool = False):
            raise RuntimeError("boom")

    assert _to_dict(_Dumpable()) == {"total_input_tokens": 12, "total_output_tokens": 8}
    assert _to_dict(_BrokenDump()) == {}
    assert _to_dict(object()) == {}


@respx.mock
async def test_in_stream_error_frame_records_breaker_failure(
    gemini_client, monkeypatch
):
    """A retryable SSE error frame records 1 breaker failure when no fallback model is configured."""
    from app.agent.gemini import breaker

    monkeypatch.setattr(gemini_client, "models", ["gemini-primary"])
    breaker.reset()
    route = respx.post(ENDPOINT).mock(
        return_value=httpx.Response(
            200,
            content=sse(
                '{"event_type":"interaction.created","id":"int_err"}',
                '{"event_type":"error","error":{"message":"upstream failure"}}',
            ),
            headers={"content-type": "text/event-stream"},
        )
    )

    events = await collect(gemini_client, user_input="fail single model")
    assert route.call_count == 1
    assert events[-1].kind == "error"
    assert events[-1].text == "assistant_error"
    assert breaker.failures == 1


@respx.mock
async def test_non_retryable_4xx_records_breaker_failure_without_fallback(
    gemini_client, monkeypatch
):
    """Non-retryable 4xx (e.g. HTTP 403) records a breaker failure and does not try fallback models."""
    from app.agent.gemini import breaker

    monkeypatch.setattr(gemini_client, "models", ["gemini-primary", "gemini-fallback"])
    breaker.reset()

    route = respx.post(ENDPOINT).mock(
        return_value=httpx.Response(403, json={"error": {"message": "API key invalid"}})
    )

    events = await collect(gemini_client, user_input="hello")
    assert route.call_count == 1
    assert events[-1].kind == "error"
    assert events[-1].text == "assistant_error"
    assert breaker.failures == 1


@respx.mock
@pytest.mark.parametrize("status_code", [502, 504, 529])
async def test_gateway_and_overload_status_codes_fallback_without_tripping_breaker(
    gemini_client, monkeypatch, status_code
):
    """HTTP 502, 504, and 529 on the primary model fall back to gemini_fallback_model without tripping breaker."""
    import json

    from app.agent.gemini import breaker

    monkeypatch.setattr(gemini_client, "models", ["gemini-primary", "gemini-fallback"])
    breaker.reset()

    route = respx.post(ENDPOINT).mock(
        side_effect=[
            httpx.Response(status_code, json={"error": {"message": "upstream transient"}}),
            httpx.Response(
                200,
                content=sse(
                    '{"event_type":"interaction.created","id":"int_fb_http"}',
                    '{"event_type":"step.delta","index":0,"delta":{"text":"Recovered after transient HTTP"}}',
                    '{"event_type":"interaction.completed","interaction":'
                    '{"id":"int_fb_http","status":"completed","steps":[]}}',
                ),
                headers={"content-type": "text/event-stream"},
            ),
        ]
    )

    events = await collect(
        gemini_client,
        user_input="hello",
        previous_interaction_id="int_prev",
        fallback_input_builder=lambda: "rebuilt context",
    )

    assert route.call_count == 2
    first_body = json.loads(route.calls[0].request.content)
    second_body = json.loads(route.calls[1].request.content)
    assert first_body["model"] == "gemini-primary"
    assert second_body["model"] == "gemini-fallback"
    assert second_body["input"] == "rebuilt context"
    assert "previous_interaction_id" not in second_body
    assert events[-1].kind == "complete"
    assert events[-1].result.text == "Recovered after transient HTTP"
    assert breaker.failures == 0
    assert breaker.state == "closed"


@respx.mock
@pytest.mark.parametrize("timeout_kind", ["httpx_timeout", "api_timeout"])
async def test_timeout_errors_fallback_before_text_without_tripping_breaker(
    gemini_client, monkeypatch, timeout_kind
):
    """APITimeoutError and httpx.TimeoutException before text streams fall back without tripping breaker."""
    from google.genai import _interactions_errors as interactions_errors

    from app.agent.gemini import breaker

    monkeypatch.setattr(gemini_client, "models", ["gemini-primary", "gemini-fallback"])
    breaker.reset()

    if timeout_kind == "httpx_timeout":
        route = respx.post(ENDPOINT).mock(
            side_effect=[
                httpx.ReadTimeout("timed out"),
                httpx.Response(
                    200,
                    content=sse(
                        '{"event_type":"interaction.created","id":"int_fb_to"}',
                        '{"event_type":"step.delta","index":0,"delta":{"text":"Fallback after timeout"}}',
                        '{"event_type":"interaction.completed","interaction":'
                        '{"id":"int_fb_to","status":"completed","steps":[]}}',
                    ),
                    headers={"content-type": "text/event-stream"},
                ),
            ]
        )
        events = await collect(gemini_client, user_input="hello")
        assert route.call_count == 2
    else:
        seen_models: list[str] = []

        async def _fake_stream():
            yield {"event_type": "interaction.created", "id": "int_fb_sdk_to"}
            yield {"event_type": "step.delta", "index": 0, "delta": {"text": "Fallback after timeout"}}
            yield {
                "event_type": "interaction.completed",
                "interaction": {"id": "int_fb_sdk_to", "status": "completed", "steps": []},
            }

        class _FakeInteractions:
            async def create(self, **kwargs):
                seen_models.append(kwargs["model"])
                if len(seen_models) == 1:
                    raise interactions_errors.APITimeoutError(
                        request=httpx.Request("POST", ENDPOINT)
                    )
                return _fake_stream()

        class _FakeSDK:
            class aio:
                interactions = _FakeInteractions()

        async def _get_fake_sdk():
            return _FakeSDK()

        monkeypatch.setattr(gemini_client, "_get_sdk_client", _get_fake_sdk)
        events = await collect(gemini_client, user_input="hello")
        assert seen_models == ["gemini-primary", "gemini-fallback"]

    assert events[-1].kind == "complete"
    assert events[-1].result.text == "Fallback after timeout"
    assert breaker.failures == 0
    assert breaker.state == "closed"


@respx.mock
@pytest.mark.parametrize("timeout_kind", ["httpx_timeout", "api_timeout"])
async def test_timeout_exhaustion_yields_unreachable_and_records_single_breaker_failure(
    gemini_client, monkeypatch, timeout_kind
):
    """When all candidate models time out, stream yields assistant_unreachable and records 1 breaker failure."""
    from google.genai import _interactions_errors as interactions_errors

    from app.agent.gemini import breaker

    monkeypatch.setattr(gemini_client, "models", ["gemini-primary", "gemini-fallback"])
    monkeypatch.setattr(breaker, "threshold", 5)
    breaker.reset()

    if timeout_kind == "httpx_timeout":
        route = respx.post(ENDPOINT).mock(side_effect=httpx.ReadTimeout("timed out"))
        events = await collect(gemini_client, user_input="hello")
        assert route.call_count == 2
    else:
        seen_models: list[str] = []

        class _FakeInteractions:
            async def create(self, **kwargs):
                seen_models.append(kwargs["model"])
                raise interactions_errors.APITimeoutError(
                    request=httpx.Request("POST", ENDPOINT)
                )

        class _FakeSDK:
            class aio:
                interactions = _FakeInteractions()

        async def _get_fake_sdk():
            return _FakeSDK()

        monkeypatch.setattr(gemini_client, "_get_sdk_client", _get_fake_sdk)
        events = await collect(gemini_client, user_input="hello")
        assert seen_models == ["gemini-primary", "gemini-fallback"]

    assert events[-1].kind == "error"
    assert events[-1].text == "assistant_unreachable"
    assert breaker.failures == 1


@pytest.mark.parametrize(
    ("error_kind", "expected_code"),
    [
        ("httpx_timeout", "assistant_unreachable"),
        ("api_timeout", "assistant_unreachable"),
        ("http_502", "assistant_error"),
        ("http_504", "assistant_error"),
        ("http_529", "assistant_error"),
    ],
)
async def test_timeout_or_gateway_error_after_text_streamed_does_not_fallback(
    gemini_client, monkeypatch, error_kind, expected_code
):
    """Timeouts or 502/504/529 errors after text has started streaming must not trigger fallback."""
    from google.genai import _interactions_errors as interactions_errors

    from app.agent.gemini import breaker

    monkeypatch.setattr(gemini_client, "models", ["gemini-primary", "gemini-fallback"])
    monkeypatch.setattr(breaker, "threshold", 5)
    breaker.reset()

    seen_models: list[str] = []

    def _build_exc() -> Exception:
        req = httpx.Request("POST", ENDPOINT)
        if error_kind == "httpx_timeout":
            return httpx.ReadTimeout("mid-stream timeout", request=req)
        if error_kind == "api_timeout":
            return interactions_errors.APITimeoutError(request=req)
        status_code = int(error_kind.split("_")[1])
        resp = httpx.Response(status_code, request=req, json={"error": {"message": "mid-stream status"}})
        return interactions_errors.APIStatusError("upstream error", response=resp, body=None)

    async def _partial_then_fail():
        yield {"event_type": "interaction.created", "id": "int_mid"}
        yield {"event_type": "step.delta", "index": 0, "delta": {"text": "Partial reply"}}
        raise _build_exc()

    class _FakeInteractions:
        async def create(self, **kwargs):
            seen_models.append(kwargs["model"])
            return _partial_then_fail()

    class _FakeSDK:
        class aio:
            interactions = _FakeInteractions()

    async def _get_fake_sdk():
        return _FakeSDK()

    monkeypatch.setattr(gemini_client, "_get_sdk_client", _get_fake_sdk)

    events = await collect(gemini_client, user_input="hello")
    assert seen_models == ["gemini-primary"]
    assert [e.text for e in events if e.kind == "text"] == ["Partial reply"]
    assert events[-1].kind == "error"
    assert events[-1].text == expected_code
    assert breaker.failures == 1


def test_classify_sse_error_supports_sdk_objects_and_dicts():
    """_classify_sse_error handles google-genai ErrorEvent objects and dict frames."""
    from google.genai._gaos.types.interactions.error import Error as SdkError
    from google.genai._gaos.types.interactions.errorevent import ErrorEvent

    from app.agent.gemini import _classify_sse_error

    sdk_rate_limit = ErrorEvent(
        error=SdkError(code="RESOURCE_EXHAUSTED", message="Quota exceeded")
    )
    assert _classify_sse_error(sdk_rate_limit) == (
        "assistant_rate_limited",
        False,
        "RESOURCE_EXHAUSTED",
        "Quota exceeded",
    )

    sdk_timeout = ErrorEvent(
        error=SdkError(
            code="https://generativelanguage.googleapis.com/errors/deadline_exceeded",
            message="Timed out",
        )
    )
    assert _classify_sse_error(sdk_timeout) == (
        "assistant_retryable_timeout",
        False,
        "https://generativelanguage.googleapis.com/errors/deadline_exceeded",
        "Timed out",
    )

    sdk_client_err = ErrorEvent(
        error=SdkError(code="INVALID_ARGUMENT", message="bad request")
    )
    assert _classify_sse_error(sdk_client_err) == (
        "assistant_error",
        True,
        "INVALID_ARGUMENT",
        "bad request",
    )

    # Top-level dict fields and integer codes
    assert _classify_sse_error({"event_type": "error", "code": 429, "message": "slow down"}) == (
        "assistant_rate_limited",
        False,
        "429",
        "slow down",
    )
    # Missing code defaults to retryable model error
    assert _classify_sse_error({"event_type": "error", "error": {"message": "mystery"}}) == (
        "assistant_retryable_model_error",
        False,
        "",
        "mystery",
    )
    # Stale interaction detection when previous_interaction_id is set
    assert _classify_sse_error(
        {"event_type": "error", "error": {"code": "invalid_argument", "message": "previous_interaction_id expired"}},
        previous_interaction_id="int_old",
    ) == (
        "stale_interaction",
        False,
        "invalid_argument",
        "previous_interaction_id expired",
    )


@respx.mock
@pytest.mark.parametrize(
    "sse_code",
    [
        "internal",
        "unavailable",
        "overloaded",
        "aborted",
        "500",
        "502",
        "503",
        "529",
        "429",
        "resource_exhausted",
        "rate_limit_exceeded",
        "deadline_exceeded",
        "timeout",
        "504",
        None,
        "unclassified_upstream_code",
    ],
)
async def test_sse_error_pre_text_failover_without_tripping_breaker(
    gemini_client, monkeypatch, sse_code
):
    """Transient, rate-limit, timeout, and unclassified SSE errors before text fall back without tripping breaker."""
    import json

    from app.agent.gemini import breaker

    monkeypatch.setattr(gemini_client, "models", ["gemini-primary", "gemini-fallback"])
    breaker.reset()

    err_payload: dict[str, str] = {"message": "upstream stream error"}
    if sse_code is not None:
        err_payload["code"] = sse_code
    err_frame = json.dumps({"event_type": "error", "error": err_payload})

    route = respx.post(ENDPOINT).mock(
        side_effect=[
            httpx.Response(
                200,
                content=sse(
                    '{"event_type":"interaction.created","id":"int_err_primary"}',
                    err_frame,
                ),
                headers={"content-type": "text/event-stream"},
            ),
            httpx.Response(
                200,
                content=sse(
                    '{"event_type":"interaction.created","id":"int_fb_sse"}',
                    '{"event_type":"step.delta","index":0,"delta":{"text":"Recovered after SSE error"}}',
                    '{"event_type":"interaction.completed","interaction":'
                    '{"id":"int_fb_sse","status":"completed","steps":[]}}',
                ),
                headers={"content-type": "text/event-stream"},
            ),
        ]
    )

    events = await collect(
        gemini_client,
        user_input="hello",
        previous_interaction_id="int_prev",
        fallback_input_builder=lambda: "rebuilt context",
    )

    assert route.call_count == 2
    first_body = json.loads(route.calls[0].request.content)
    second_body = json.loads(route.calls[1].request.content)
    assert first_body["model"] == "gemini-primary"
    assert second_body["model"] == "gemini-fallback"
    assert second_body["input"] == "rebuilt context"
    assert "previous_interaction_id" not in second_body
    assert events[-1].kind == "complete"
    assert events[-1].result.text == "Recovered after SSE error"
    assert breaker.failures == 0
    assert breaker.state == "closed"


@respx.mock
@pytest.mark.parametrize(
    "sse_code",
    [
        "invalid_argument",
        "unauthenticated",
        "permission_denied",
        "failed_precondition",
        "400",
        "401",
        "403",
    ],
)
async def test_sse_non_retryable_client_error_does_not_fallback(
    gemini_client, monkeypatch, sse_code
):
    """Non-retryable client SSE error codes record 1 breaker failure and do not try fallback models."""
    import json

    from app.agent.gemini import breaker

    monkeypatch.setattr(gemini_client, "models", ["gemini-primary", "gemini-fallback"])
    breaker.reset()

    err_frame = json.dumps(
        {
            "event_type": "error",
            "error": {"code": sse_code, "message": "client error"},
        }
    )
    route = respx.post(ENDPOINT).mock(
        return_value=httpx.Response(
            200,
            content=sse(
                '{"event_type":"interaction.created","id":"int_client_err"}',
                err_frame,
            ),
            headers={"content-type": "text/event-stream"},
        )
    )

    events = await collect(gemini_client, user_input="hello")
    assert route.call_count == 1
    assert events[-1].kind == "error"
    assert events[-1].text == "assistant_error"
    assert breaker.failures == 1


@respx.mock
@pytest.mark.parametrize(
    ("sse_code", "message"),
    [
        ("invalid_argument", "previous_interaction_id is expired"),
        ("400", "Interaction not found"),
        ("404", "previous_interaction_id expired"),
    ],
)
async def test_sse_stale_interaction_error_does_not_fallback_or_trip_breaker(
    gemini_client, monkeypatch, sse_code, message
):
    """Stale interaction SSE errors yield stale_interaction without failover or breaker failure."""
    import json

    from app.agent.gemini import breaker

    monkeypatch.setattr(gemini_client, "models", ["gemini-primary", "gemini-fallback"])
    breaker.reset()

    err_frame = json.dumps(
        {"event_type": "error", "error": {"code": sse_code, "message": message}}
    )
    route = respx.post(ENDPOINT).mock(
        return_value=httpx.Response(
            200,
            content=sse(
                '{"event_type":"interaction.created","id":"int_stale"}',
                err_frame,
            ),
            headers={"content-type": "text/event-stream"},
        )
    )

    events = await collect(
        gemini_client,
        user_input="hello",
        previous_interaction_id="int_old",
    )
    assert route.call_count == 1
    assert events[-1].kind == "error"
    assert events[-1].text == "stale_interaction"
    assert breaker.failures == 0


@respx.mock
@pytest.mark.parametrize(
    ("sse_code", "expected_error"),
    [
        ("unavailable", "assistant_error"),
        ("resource_exhausted", "assistant_rate_limited"),
        ("deadline_exceeded", "assistant_unreachable"),
        (None, "assistant_error"),
    ],
)
async def test_sse_error_after_text_streamed_does_not_fallback(
    gemini_client, monkeypatch, sse_code, expected_error
):
    """An SSE error after text has started streaming skips fallback and records 1 breaker failure."""
    import json

    from app.agent.gemini import breaker

    monkeypatch.setattr(gemini_client, "models", ["gemini-primary", "gemini-fallback"])
    monkeypatch.setattr(breaker, "threshold", 5)
    breaker.reset()

    err_payload: dict[str, str] = {"message": "mid-stream failure"}
    if sse_code is not None:
        err_payload["code"] = sse_code
    err_frame = json.dumps({"event_type": "error", "error": err_payload})

    route = respx.post(ENDPOINT).mock(
        return_value=httpx.Response(
            200,
            content=sse(
                '{"event_type":"interaction.created","id":"int_mid_sse"}',
                '{"event_type":"step.delta","index":0,"delta":{"text":"Partial reply"}}',
                err_frame,
            ),
            headers={"content-type": "text/event-stream"},
        )
    )

    events = await collect(gemini_client, user_input="hello")
    assert route.call_count == 1
    assert [e.text for e in events if e.kind == "text"] == ["Partial reply"]
    assert events[-1].kind == "error"
    if expected_error == "assistant_rate_limited":
        assert events[-1].text.startswith("assistant_rate_limited:")
        assert breaker.failures == 0
    else:
        assert events[-1].text == expected_error
        assert breaker.failures == 1


@respx.mock
@pytest.mark.parametrize(
    ("sse_code", "expected_error"),
    [
        ("unavailable", "assistant_error"),
        ("429", "assistant_rate_limited"),
        ("deadline_exceeded", "assistant_unreachable"),
    ],
)
async def test_sse_error_all_models_exhausted_records_single_breaker_failure(
    gemini_client, monkeypatch, sse_code, expected_error
):
    """When all candidate models emit retryable SSE errors, stream records 1 breaker failure."""
    import json

    from app.agent.gemini import breaker

    monkeypatch.setattr(gemini_client, "models", ["gemini-primary", "gemini-fallback"])
    monkeypatch.setattr(breaker, "threshold", 5)
    breaker.reset()

    err_frame = json.dumps(
        {"event_type": "error", "error": {"code": sse_code, "message": "upstream error"}}
    )
    route = respx.post(ENDPOINT).mock(
        return_value=httpx.Response(
            200,
            content=sse(
                '{"event_type":"interaction.created","id":"int_exhaust"}',
                err_frame,
            ),
            headers={"content-type": "text/event-stream"},
        )
    )

    events = await collect(gemini_client, user_input="hello")
    assert route.call_count == 2
    assert events[-1].kind == "error"
    if expected_error == "assistant_rate_limited":
        assert events[-1].text.startswith("assistant_rate_limited:")
        assert breaker.failures == 0
    else:
        assert events[-1].text == expected_error
        assert breaker.failures == 1


@respx.mock
async def test_google_search_429_retries_without_search_and_caches(
    gemini_client, monkeypatch
):
    """HTTP 429 when google_search grounding is attached retries without google_search and caches it."""
    import json

    from app.agent.gemini import breaker
    from app.config import settings

    monkeypatch.setattr(gemini_client, "models", ["gemini-primary"])
    monkeypatch.setattr(settings, "gemini_enable_google_search", True)
    monkeypatch.setattr(settings, "gemini_rate_limit_backoff_base", 0.0)
    gemini_client.clear_google_search_capability_cache()
    breaker.reset()

    route = respx.post(ENDPOINT).mock(
        side_effect=[
            httpx.Response(
                429,
                json={
                    "error": {
                        "code": "too_many_requests",
                        "message": "Search grounding quota exceeded",
                    }
                },
            ),
            httpx.Response(
                200,
                content=sse(
                    '{"event_type":"interaction.created","id":"int_no_search"}',
                    '{"event_type":"step.delta","index":0,"delta":{"text":"Worked!"}}',
                    '{"event_type":"interaction.completed","interaction":'
                    '{"id":"int_no_search","status":"completed","steps":[]}}',
                ),
                headers={"content-type": "text/event-stream"},
            ),
        ]
    )

    tools = [{"type": "function", "name": "check_media", "parameters": {"type": "object"}}]
    events = await collect(gemini_client, user_input="hi", tools=tools)

    assert route.call_count == 2
    first_body = json.loads(route.calls[0].request.content)
    second_body = json.loads(route.calls[1].request.content)
    assert any(t.get("type") == "google_search" for t in first_body.get("tools", []))
    assert not any(t.get("type") == "google_search" for t in second_body.get("tools", []))
    assert events[-1].kind == "complete"
    assert events[-1].result.text == "Worked!"
    assert gemini_client.is_google_search_enabled("gemini-primary") is False
    assert breaker.failures == 0


@respx.mock
async def test_generic_429_across_all_models_with_google_search_probes_without_search_and_caches(
    gemini_client, monkeypatch
):
    """When every model returns a generic HTTP 429 with google_search attached, probe without google_search, cache incompatibility, and clear cooldowns."""
    import json

    from app.agent.gemini import breaker
    from app.config import settings

    monkeypatch.setattr(gemini_client, "models", ["gemini-primary", "gemini-fallback"])
    monkeypatch.setattr(settings, "gemini_enable_google_search", True)
    monkeypatch.setattr(settings, "gemini_rate_limit_backoff_base", 0.0)
    gemini_client.clear_google_search_capability_cache()
    gemini_client.clear_rate_limit_cooldowns()
    breaker.reset()

    generic_429 = {
        "error": {
            "code": "too_many_requests",
            "message": "You exceeded your current quota, please check your plan and billing details.",
        }
    }
    route = respx.post(ENDPOINT).mock(
        side_effect=[
            httpx.Response(429, json=generic_429),
            httpx.Response(429, json=generic_429),
            httpx.Response(
                200,
                content=sse(
                    '{"event_type":"interaction.created","id":"int_probe_ok"}',
                    '{"event_type":"step.delta","index":0,"delta":{"text":"Recovered without search!"}}',
                    '{"event_type":"interaction.completed","interaction":'
                    '{"id":"int_probe_ok","status":"completed","steps":[]}}',
                ),
                headers={"content-type": "text/event-stream"},
            ),
        ]
    )

    tools = [{"type": "function", "name": "check_media", "parameters": {"type": "object"}}]
    events = await collect(gemini_client, user_input="hi", tools=tools)

    assert route.call_count == 3
    body0 = json.loads(route.calls[0].request.content)
    body1 = json.loads(route.calls[1].request.content)
    body2 = json.loads(route.calls[2].request.content)
    assert body0["model"] == "gemini-primary"
    assert any(t.get("type") == "google_search" for t in body0.get("tools", []))
    assert body1["model"] == "gemini-fallback"
    assert any(t.get("type") == "google_search" for t in body1.get("tools", []))
    assert body2["model"] == "gemini-primary"
    assert not any(t.get("type") == "google_search" for t in body2.get("tools", []))
    assert events[-1].kind == "complete"
    assert events[-1].result.text == "Recovered without search!"
    assert gemini_client.is_google_search_enabled("gemini-primary") is False
    assert gemini_client.is_google_search_enabled("gemini-fallback") is False
    assert gemini_client.rate_limit_retry_after("gemini-primary") == 0.0
    assert gemini_client.rate_limit_retry_after("gemini-fallback") == 0.0
    assert breaker.failures == 0


async def test_gemini_rate_limiter_queues_and_respects_max_wait(monkeypatch):
    """ModelRateLimiter paces requests beyond burst and rejects when wait exceeds max_wait."""
    from app.agent.gemini import ModelRateLimiter
    from app.config import settings

    monkeypatch.setattr(settings, "gemini_rpm_limit", 60)  # 1 req/sec
    limiter = ModelRateLimiter(max_burst=1.0)

    # First token is immediate.
    ok1, wait1 = await limiter.acquire("m1", max_wait=0.5)
    assert ok1 is True
    assert wait1 == 0.0

    # Second token needs ~1.0s, which exceeds max_wait=0.2s -> rejected without sleeping.
    ok2, wait2 = await limiter.acquire("m1", max_wait=0.2)
    assert ok2 is False
    assert wait2 > 0.5

    # Separate model has its own independent bucket.
    ok3, wait3 = await limiter.acquire("m2", max_wait=0.2)
    assert ok3 is True
    assert wait3 == 0.0


@respx.mock
async def test_rate_limit_respects_retry_after_header(gemini_client, monkeypatch):
    """HTTP 429 Retry-After header sets the per-model cooldown and retry seconds."""
    from app.agent.gemini import breaker
    from app.config import settings

    monkeypatch.setattr(gemini_client, "models", ["gemini-primary"])
    monkeypatch.setattr(settings, "gemini_rate_limit_backoff_base", 0.0)
    monkeypatch.setattr(settings, "gemini_rate_limit_cooldown", 15.0)
    breaker.reset()

    route = respx.post(ENDPOINT).mock(
        return_value=httpx.Response(
            429,
            headers={"Retry-After": "7"},
            json={"error": "quota"},
        )
    )

    events = await collect(gemini_client, user_input="hi")
    assert route.call_count == 1
    assert events[-1].kind == "error"
    assert events[-1].text == "assistant_rate_limited:7"
    assert breaker.failures == 0
    assert 5.0 < gemini_client.rate_limit_retry_after("gemini-primary") <= 7.0


async def test_gemini_aclose_closes_pool_and_resets_state(gemini_client):
    """aclose() closes the active httpx pool, clears cached refs, and is idempotent."""
    await gemini_client._get_sdk_client()
    pool = gemini_client._httpx_client
    assert pool is not None
    assert not pool.is_closed
    assert gemini_client._sdk_client is not None
    assert gemini_client._sdk_key is not None
    assert gemini_client._loop is not None

    await gemini_client.aclose()
    assert pool.is_closed
    assert gemini_client._httpx_client is None
    assert gemini_client._sdk_client is None
    assert gemini_client._sdk_key is None
    assert gemini_client._loop is None

    # Second call is a safe no-op.
    await gemini_client.aclose()
    assert gemini_client._httpx_client is None

    # Subsequent use allocates a fresh open pool.
    await gemini_client._get_sdk_client()
    new_pool = gemini_client._httpx_client
    assert new_pool is not None
    assert new_pool is not pool
    assert not new_pool.is_closed
    await gemini_client.aclose()
    assert new_pool.is_closed


async def test_gemini_aclose_noop_before_first_request():
    """Calling aclose() before any Gemini request is a safe no-op."""
    client = GeminiClient()
    await client.aclose()
    assert client._httpx_client is None
    assert client._sdk_client is None
    assert client._sdk_key is None
    assert client._loop is None


async def test_gemini_aclose_skips_client_owned_by_different_loop(gemini_client):
    """If _httpx_client belongs to another event loop, skip awaiting it but clear refs."""
    close_calls = 0

    class _FakePool:
        is_closed = False

        async def aclose(self) -> None:
            nonlocal close_calls
            close_calls += 1

    gemini_client._httpx_client = _FakePool()  # type: ignore[assignment]
    gemini_client._loop = object()  # type: ignore[assignment]
    gemini_client._sdk_client = object()  # type: ignore[assignment]
    gemini_client._sdk_key = ("key", "https://example.com", "v1")

    await gemini_client.aclose()

    assert close_calls == 0
    assert gemini_client._httpx_client is None
    assert gemini_client._sdk_client is None
    assert gemini_client._sdk_key is None
    assert gemini_client._loop is None


async def test_gemini_aclose_suppresses_close_exception_and_resets_state(gemini_client):
    """Errors from _httpx_client.aclose() are suppressed and cached refs are still cleared."""
    import asyncio

    close_calls = 0

    class _FailingPool:
        is_closed = False

        async def aclose(self) -> None:
            nonlocal close_calls
            close_calls += 1
            raise RuntimeError("pool close error")

    gemini_client._httpx_client = _FailingPool()  # type: ignore[assignment]
    gemini_client._loop = asyncio.get_running_loop()
    gemini_client._sdk_client = object()  # type: ignore[assignment]
    gemini_client._sdk_key = ("key", "https://example.com", "v1")

    await gemini_client.aclose()

    assert close_calls == 1
    assert gemini_client._httpx_client is None
    assert gemini_client._sdk_client is None
    assert gemini_client._sdk_key is None
    assert gemini_client._loop is None


@pytest.mark.parametrize("error_kind", ["httpx_connect", "api_connection"])
async def test_transport_error_retries_same_model_before_failover(
    gemini_client, monkeypatch, error_kind
):
    """A transient transport error retries the same model once (preserving previous_interaction_id) without tripping breaker."""
    from google.genai import _interactions_errors as interactions_errors

    from app.agent import gemini as gemini_mod
    from app.agent.gemini import breaker

    monkeypatch.setattr(gemini_mod, "TRANSPORT_RETRY_BACKOFF_S", 0.0)
    monkeypatch.setattr(gemini_client, "models", ["gemini-primary", "gemini-fallback"])
    monkeypatch.setattr(breaker, "threshold", 5)
    breaker.reset()

    seen_calls: list[tuple[str, str | None]] = []

    async def _ok_stream():
        yield {"event_type": "step.delta", "index": 0, "delta": {"text": "Recovered same model"}}
        yield {
            "event_type": "interaction.completed",
            "interaction": {"id": "int_ok_2", "status": "completed"},
        }

    class _FakeInteractions:
        async def create(self, **kwargs):
            seen_calls.append((kwargs["model"], kwargs.get("previous_interaction_id")))
            if len(seen_calls) == 1:
                req = httpx.Request("POST", ENDPOINT)
                if error_kind == "httpx_connect":
                    raise httpx.ConnectError("transient reset", request=req)
                raise interactions_errors.APIConnectionError(request=req)
            return _ok_stream()

    class _FakeSDK:
        class aio:
            interactions = _FakeInteractions()

    async def _get_fake_sdk():
        return _FakeSDK()

    monkeypatch.setattr(gemini_client, "_get_sdk_client", _get_fake_sdk)

    events = await collect(
        gemini_client,
        user_input="hello",
        previous_interaction_id="int_prev_1",
        previous_interaction_model="gemini-primary",
    )
    assert seen_calls == [
        ("gemini-primary", "int_prev_1"),
        ("gemini-primary", "int_prev_1"),
    ]
    assert events[-1].kind == "complete"
    assert events[-1].result.text == "Recovered same model"
    assert breaker.failures == 0


async def test_transport_error_falls_over_to_secondary_after_same_model_retry_exhausted(
    gemini_client, monkeypatch
):
    """After bounded same-model retry fails, transport error fails over to secondary model without tripping breaker."""
    from app.agent import gemini as gemini_mod
    from app.agent.gemini import breaker

    monkeypatch.setattr(gemini_mod, "TRANSPORT_RETRY_BACKOFF_S", 0.0)
    monkeypatch.setattr(gemini_client, "models", ["gemini-primary", "gemini-fallback"])
    monkeypatch.setattr(breaker, "threshold", 5)
    breaker.reset()

    seen_models: list[str] = []

    async def _ok_stream():
        yield {"event_type": "step.delta", "index": 0, "delta": {"text": "Fallback ok"}}
        yield {
            "event_type": "interaction.completed",
            "interaction": {"id": "int_fb", "status": "completed"},
        }

    class _FakeInteractions:
        async def create(self, **kwargs):
            seen_models.append(kwargs["model"])
            if kwargs["model"] == "gemini-primary":
                raise httpx.RemoteProtocolError(
                    "peer closed connection", request=httpx.Request("POST", ENDPOINT)
                )
            return _ok_stream()

    class _FakeSDK:
        class aio:
            interactions = _FakeInteractions()

    async def _get_fake_sdk():
        return _FakeSDK()

    monkeypatch.setattr(gemini_client, "_get_sdk_client", _get_fake_sdk)

    events = await collect(gemini_client, user_input="hello")
    # 1 initial + 1 same-model retry on primary, then failover to secondary
    assert seen_models == ["gemini-primary", "gemini-primary", "gemini-fallback"]
    assert events[-1].kind == "complete"
    assert events[-1].result.text == "Fallback ok"
    assert breaker.failures == 0


async def test_transport_error_exhaustion_records_single_breaker_failure(
    gemini_client, monkeypatch
):
    """When all candidate models exhaust transport retries, yields assistant_unreachable and records 1 breaker failure."""
    from app.agent import gemini as gemini_mod
    from app.agent.gemini import breaker

    monkeypatch.setattr(gemini_mod, "TRANSPORT_RETRY_BACKOFF_S", 0.0)
    monkeypatch.setattr(gemini_client, "models", ["gemini-primary", "gemini-fallback"])
    monkeypatch.setattr(breaker, "threshold", 5)
    breaker.reset()

    seen_models: list[str] = []

    class _FakeInteractions:
        async def create(self, **kwargs):
            seen_models.append(kwargs["model"])
            raise httpx.ConnectError("down", request=httpx.Request("POST", ENDPOINT))

    class _FakeSDK:
        class aio:
            interactions = _FakeInteractions()

    async def _get_fake_sdk():
        return _FakeSDK()

    monkeypatch.setattr(gemini_client, "_get_sdk_client", _get_fake_sdk)

    events = await collect(gemini_client, user_input="hello")
    assert seen_models == [
        "gemini-primary",
        "gemini-primary",
        "gemini-fallback",
        "gemini-fallback",
    ]
    assert events[-1].kind == "error"
    assert events[-1].text == "assistant_unreachable"
    assert breaker.failures == 1


async def test_transport_error_after_text_emitted_does_not_retry_or_failover(
    gemini_client, monkeypatch
):
    """Mid-stream transport error after text has streamed must not retry or failover."""
    from app.agent import gemini as gemini_mod
    from app.agent.gemini import breaker

    monkeypatch.setattr(gemini_mod, "TRANSPORT_RETRY_BACKOFF_S", 0.0)
    monkeypatch.setattr(gemini_client, "models", ["gemini-primary", "gemini-fallback"])
    monkeypatch.setattr(breaker, "threshold", 5)
    breaker.reset()

    seen_models: list[str] = []

    async def _mid_drop_stream():
        yield {"event_type": "step.delta", "index": 0, "delta": {"text": "Partial"}}
        raise httpx.RemoteProtocolError(
            "dropped mid-stream", request=httpx.Request("POST", ENDPOINT)
        )

    class _FakeInteractions:
        async def create(self, **kwargs):
            seen_models.append(kwargs["model"])
            return _mid_drop_stream()

    class _FakeSDK:
        class aio:
            interactions = _FakeInteractions()

    async def _get_fake_sdk():
        return _FakeSDK()

    monkeypatch.setattr(gemini_client, "_get_sdk_client", _get_fake_sdk)

    events = await collect(gemini_client, user_input="hello")
    assert seen_models == ["gemini-primary"]
    assert events[-1].kind == "error"
    assert events[-1].text == "assistant_unreachable"
    assert breaker.failures == 1


@respx.mock
@pytest.mark.parametrize(
    "transport_kind",
    ["remote_protocol_error", "read_error", "api_connection_error"],
)
async def test_pre_text_transport_error_retries_same_model_preserving_interaction_and_pool(
    gemini_client, monkeypatch, transport_kind
):
    """Pre-text transport errors retry once on the same model, preserving previous_interaction_id, pool, and breaker."""
    import json

    from google.genai import _interactions_errors as interactions_errors

    import app.agent.gemini as gemini_mod
    from app.agent.gemini import breaker

    monkeypatch.setattr(gemini_client, "models", ["gemini-primary", "gemini-fallback"])
    breaker.reset()

    sleep_delays: list[float] = []

    async def _fake_sleep(delay: float) -> None:
        sleep_delays.append(delay)

    monkeypatch.setattr(gemini_mod.asyncio, "sleep", _fake_sleep)

    fallback_builder_calls = 0

    def _fallback_builder() -> str:
        nonlocal fallback_builder_calls
        fallback_builder_calls += 1
        return "rebuilt context"

    if transport_kind in ("remote_protocol_error", "read_error"):
        exc = (
            httpx.RemoteProtocolError("Server disconnected without sending a response.")
            if transport_kind == "remote_protocol_error"
            else httpx.ReadError("Connection reset by peer")
        )
        # Prime the shared httpx client so we can verify it is not closed or replaced on retry.
        await gemini_client._get_sdk_client()
        original_pool = gemini_client._httpx_client
        assert original_pool is not None

        route = respx.post(ENDPOINT).mock(
            side_effect=[
                exc,
                httpx.Response(
                    200,
                    content=sse(
                        '{"event_type":"interaction.created","id":"int_retry_ok"}',
                        '{"event_type":"step.delta","index":0,"delta":{"text":"Recovered on primary"}}',
                        '{"event_type":"interaction.completed","interaction":'
                        '{"id":"int_retry_ok","status":"completed","steps":[]}}',
                    ),
                    headers={"content-type": "text/event-stream"},
                ),
            ]
        )

        events = await collect(
            gemini_client,
            user_input="follow-up message",
            previous_interaction_id="int_prev_123",
            fallback_input_builder=_fallback_builder,
        )

        assert route.call_count == 2
        first_body = json.loads(route.calls[0].request.content)
        second_body = json.loads(route.calls[1].request.content)
        assert first_body["model"] == "gemini-primary"
        assert second_body["model"] == "gemini-primary"
        assert first_body["previous_interaction_id"] == "int_prev_123"
        assert second_body["previous_interaction_id"] == "int_prev_123"
        assert second_body["input"] == "follow-up message"
        assert gemini_client._httpx_client is original_pool
        assert not original_pool.is_closed
    else:
        seen_calls: list[dict] = []

        async def _fake_stream():
            yield {"event_type": "interaction.created", "id": "int_retry_sdk_ok"}
            yield {"event_type": "step.delta", "index": 0, "delta": {"text": "Recovered on primary"}}
            yield {
                "event_type": "interaction.completed",
                "interaction": {"id": "int_retry_sdk_ok", "status": "completed", "steps": []},
            }

        class _FakeInteractions:
            async def create(self, **kwargs):
                seen_calls.append(dict(kwargs))
                if len(seen_calls) == 1:
                    raise interactions_errors.APIConnectionError(
                        request=httpx.Request("POST", ENDPOINT)
                    )
                return _fake_stream()

        class _FakeSDK:
            class aio:
                interactions = _FakeInteractions()

        async def _get_fake_sdk():
            return _FakeSDK()

        monkeypatch.setattr(gemini_client, "_get_sdk_client", _get_fake_sdk)

        events = await collect(
            gemini_client,
            user_input="follow-up message",
            previous_interaction_id="int_prev_123",
            fallback_input_builder=_fallback_builder,
        )

        assert len(seen_calls) == 2
        assert [c["model"] for c in seen_calls] == ["gemini-primary", "gemini-primary"]
        assert [c["previous_interaction_id"] for c in seen_calls] == [
            "int_prev_123",
            "int_prev_123",
        ]
        assert [c["input"] for c in seen_calls] == [
            "follow-up message",
            "follow-up message",
        ]

    assert sleep_delays == [gemini_mod.TRANSPORT_RETRY_BACKOFF_S]
    assert 0.15 <= gemini_mod.TRANSPORT_RETRY_BACKOFF_S <= 0.3
    assert fallback_builder_calls == 0
    assert events[-1].kind == "complete"
    assert events[-1].result.text == "Recovered on primary"
    assert breaker.failures == 0
    assert breaker.state == "closed"


@respx.mock
@pytest.mark.parametrize("transport_kind", ["remote_protocol_error", "api_connection_error"])
async def test_pre_text_transport_error_fails_over_after_same_model_retry_exhausted(
    gemini_client, monkeypatch, transport_kind
):
    """After primary fails initial + 1 retry before text, stream falls over to secondary and rebuilds context."""
    import json

    from google.genai import _interactions_errors as interactions_errors

    import app.agent.gemini as gemini_mod
    from app.agent.gemini import breaker

    monkeypatch.setattr(gemini_client, "models", ["gemini-primary", "gemini-fallback"])
    breaker.reset()

    sleep_delays: list[float] = []

    async def _fake_sleep(delay: float) -> None:
        sleep_delays.append(delay)

    monkeypatch.setattr(gemini_mod.asyncio, "sleep", _fake_sleep)

    fallback_builder_calls = 0

    def _fallback_builder() -> str:
        nonlocal fallback_builder_calls
        fallback_builder_calls += 1
        return "rebuilt fallback context"

    if transport_kind == "remote_protocol_error":
        route = respx.post(ENDPOINT).mock(
            side_effect=[
                httpx.RemoteProtocolError("stale socket #1"),
                httpx.RemoteProtocolError("stale socket #2"),
                httpx.Response(
                    200,
                    content=sse(
                        '{"event_type":"interaction.created","id":"int_fb_transport"}',
                        '{"event_type":"step.delta","index":0,"delta":{"text":"Recovered on secondary"}}',
                        '{"event_type":"interaction.completed","interaction":'
                        '{"id":"int_fb_transport","status":"completed","steps":[]}}',
                    ),
                    headers={"content-type": "text/event-stream"},
                ),
            ]
        )

        events = await collect(
            gemini_client,
            user_input="hello primary",
            previous_interaction_id="int_prev_primary",
            fallback_input_builder=_fallback_builder,
        )

        assert route.call_count == 3
        bodies = [json.loads(call.request.content) for call in route.calls]
        assert [b["model"] for b in bodies] == [
            "gemini-primary",
            "gemini-primary",
            "gemini-fallback",
        ]
        assert bodies[0]["previous_interaction_id"] == "int_prev_primary"
        assert bodies[1]["previous_interaction_id"] == "int_prev_primary"
        assert "previous_interaction_id" not in bodies[2]
        assert bodies[2]["input"] == "rebuilt fallback context"
    else:
        seen_calls: list[dict] = []

        async def _fake_stream():
            yield {"event_type": "interaction.created", "id": "int_fb_sdk_transport"}
            yield {"event_type": "step.delta", "index": 0, "delta": {"text": "Recovered on secondary"}}
            yield {
                "event_type": "interaction.completed",
                "interaction": {"id": "int_fb_sdk_transport", "status": "completed", "steps": []},
            }

        class _FakeInteractions:
            async def create(self, **kwargs):
                seen_calls.append(dict(kwargs))
                if len(seen_calls) <= 2:
                    raise interactions_errors.APIConnectionError(
                        request=httpx.Request("POST", ENDPOINT)
                    )
                return _fake_stream()

        class _FakeSDK:
            class aio:
                interactions = _FakeInteractions()

        async def _get_fake_sdk():
            return _FakeSDK()

        monkeypatch.setattr(gemini_client, "_get_sdk_client", _get_fake_sdk)

        events = await collect(
            gemini_client,
            user_input="hello primary",
            previous_interaction_id="int_prev_primary",
            fallback_input_builder=_fallback_builder,
        )

        assert [c["model"] for c in seen_calls] == [
            "gemini-primary",
            "gemini-primary",
            "gemini-fallback",
        ]
        assert seen_calls[0]["previous_interaction_id"] == "int_prev_primary"
        assert seen_calls[1]["previous_interaction_id"] == "int_prev_primary"
        assert "previous_interaction_id" not in seen_calls[2]
        assert seen_calls[2]["input"] == "rebuilt fallback context"

    assert sleep_delays == [gemini_mod.TRANSPORT_RETRY_BACKOFF_S]
    assert fallback_builder_calls == 1
    assert events[-1].kind == "complete"
    assert events[-1].result.text == "Recovered on secondary"
    assert breaker.failures == 0
    assert breaker.state == "closed"


@respx.mock
async def test_single_model_deployment_retries_once_on_pre_text_transport_error(
    gemini_client, monkeypatch
):
    """Single-model deployments without a fallback model still get one bounded same-model retry."""
    import json

    import app.agent.gemini as gemini_mod
    from app.agent.gemini import breaker

    monkeypatch.setattr(gemini_client, "models", ["gemini-only"])
    breaker.reset()

    sleep_delays: list[float] = []

    async def _fake_sleep(delay: float) -> None:
        sleep_delays.append(delay)

    monkeypatch.setattr(gemini_mod.asyncio, "sleep", _fake_sleep)

    route = respx.post(ENDPOINT).mock(
        side_effect=[
            httpx.ReadError("reset"),
            httpx.Response(
                200,
                content=sse(
                    '{"event_type":"interaction.created","id":"int_single_ok"}',
                    '{"event_type":"step.delta","index":0,"delta":{"text":"Single model recovered"}}',
                    '{"event_type":"interaction.completed","interaction":'
                    '{"id":"int_single_ok","status":"completed","steps":[]}}',
                ),
                headers={"content-type": "text/event-stream"},
            ),
        ]
    )

    events = await collect(
        gemini_client,
        user_input="ping",
        previous_interaction_id="int_prev_only",
    )

    assert route.call_count == 2
    bodies = [json.loads(call.request.content) for call in route.calls]
    assert [b["model"] for b in bodies] == ["gemini-only", "gemini-only"]
    assert [b["previous_interaction_id"] for b in bodies] == [
        "int_prev_only",
        "int_prev_only",
    ]
    assert sleep_delays == [gemini_mod.TRANSPORT_RETRY_BACKOFF_S]
    assert events[-1].kind == "complete"
    assert events[-1].result.text == "Single model recovered"
    assert breaker.failures == 0
    assert breaker.state == "closed"


@respx.mock
@pytest.mark.parametrize("transport_kind", ["httpx_transport", "api_connection"])
async def test_transport_exhaustion_across_all_models_records_single_breaker_failure(
    gemini_client, monkeypatch, transport_kind
):
    """Exhausting all transport attempts across all models yields assistant_unreachable and records 1 failure."""
    import json

    from google.genai import _interactions_errors as interactions_errors

    import app.agent.gemini as gemini_mod
    from app.agent.gemini import breaker

    monkeypatch.setattr(gemini_client, "models", ["gemini-primary", "gemini-fallback"])
    monkeypatch.setattr(breaker, "threshold", 5)
    breaker.reset()

    sleep_delays: list[float] = []

    async def _fake_sleep(delay: float) -> None:
        sleep_delays.append(delay)

    monkeypatch.setattr(gemini_mod.asyncio, "sleep", _fake_sleep)

    if transport_kind == "httpx_transport":
        route = respx.post(ENDPOINT).mock(
            side_effect=httpx.RemoteProtocolError("upstream disconnected")
        )
        events = await collect(gemini_client, user_input="hello")
        assert route.call_count == 4
        models = [json.loads(call.request.content)["model"] for call in route.calls]
        assert models == [
            "gemini-primary",
            "gemini-primary",
            "gemini-fallback",
            "gemini-fallback",
        ]
    else:
        seen_models: list[str] = []

        class _FakeInteractions:
            async def create(self, **kwargs):
                seen_models.append(kwargs["model"])
                raise interactions_errors.APIConnectionError(
                    request=httpx.Request("POST", ENDPOINT)
                )

        class _FakeSDK:
            class aio:
                interactions = _FakeInteractions()

        async def _get_fake_sdk():
            return _FakeSDK()

        monkeypatch.setattr(gemini_client, "_get_sdk_client", _get_fake_sdk)
        events = await collect(gemini_client, user_input="hello")
        assert seen_models == [
            "gemini-primary",
            "gemini-primary",
            "gemini-fallback",
            "gemini-fallback",
        ]

    assert sleep_delays == [
        gemini_mod.TRANSPORT_RETRY_BACKOFF_S,
        gemini_mod.TRANSPORT_RETRY_BACKOFF_S,
    ]
    assert events[-1].kind == "error"
    assert events[-1].text == "assistant_unreachable"
    assert breaker.failures == 1


@respx.mock
async def test_half_open_probe_transport_exhaustion_reopens_breaker_with_fresh_cooldown(
    gemini_client, monkeypatch
):
    """A half-open probe that exhausts all transport attempts re-opens breaker with a fresh cooldown."""
    import time

    import app.agent.gemini as gemini_mod
    from app.agent.gemini import breaker

    monkeypatch.setattr(gemini_client, "models", ["gemini-primary", "gemini-fallback"])
    monkeypatch.setattr(breaker, "threshold", 1)
    monkeypatch.setattr(breaker, "cooldown", 120)
    breaker.reset()

    async def _fake_sleep(_delay: float) -> None:
        return None

    monkeypatch.setattr(gemini_mod.asyncio, "sleep", _fake_sleep)

    breaker.record_failure()
    assert breaker.state == "open"
    stale_opened_at = time.monotonic() - 125.0
    breaker.opened_at = stale_opened_at
    assert breaker.is_open is False

    route = respx.post(ENDPOINT).mock(
        side_effect=httpx.RemoteProtocolError("still disconnected")
    )

    events = await collect(gemini_client, user_input="probe")
    assert route.call_count == 4
    assert events[-1].kind == "error"
    assert events[-1].text == "assistant_unreachable"

    assert breaker.state == "open"
    assert breaker.opened_at is not None
    assert breaker.opened_at > stale_opened_at + 100.0
    assert breaker.is_open is True
    assert breaker.retry_after() > 0

    follow_up = await collect(gemini_client, user_input="after probe")
    assert route.call_count == 4
    assert follow_up[-1].kind == "error"
    assert follow_up[-1].text.startswith("assistant_unavailable:")


@respx.mock
async def test_half_open_probe_recovers_on_same_model_transport_retry(
    gemini_client, monkeypatch
):
    """A half-open probe that recovers on its same-model transport retry closes the breaker."""
    import time

    import app.agent.gemini as gemini_mod
    from app.agent.gemini import breaker

    monkeypatch.setattr(gemini_client, "models", ["gemini-primary", "gemini-fallback"])
    monkeypatch.setattr(breaker, "threshold", 1)
    monkeypatch.setattr(breaker, "cooldown", 120)
    breaker.reset()

    async def _fake_sleep(_delay: float) -> None:
        return None

    monkeypatch.setattr(gemini_mod.asyncio, "sleep", _fake_sleep)

    breaker.record_failure()
    breaker.opened_at = time.monotonic() - 125.0
    assert breaker.is_open is False

    route = respx.post(ENDPOINT).mock(
        side_effect=[
            httpx.RemoteProtocolError("stale pooled socket"),
            httpx.Response(
                200,
                content=sse(
                    '{"event_type":"interaction.created","id":"int_probe_ok"}',
                    '{"event_type":"step.delta","index":0,"delta":{"text":"Probe recovered"}}',
                    '{"event_type":"interaction.completed","interaction":'
                    '{"id":"int_probe_ok","status":"completed","steps":[]}}',
                ),
                headers={"content-type": "text/event-stream"},
            ),
        ]
    )

    events = await collect(gemini_client, user_input="probe")
    assert route.call_count == 2
    assert events[-1].kind == "complete"
    assert events[-1].result.text == "Probe recovered"
    assert breaker.state == "closed"
    assert breaker.failures == 0
    assert breaker.opened_at is None


@pytest.mark.parametrize(
    "transport_kind",
    ["remote_protocol_error", "read_error", "api_connection_error"],
)
async def test_transport_error_after_text_streamed_does_not_retry_or_fallback(
    gemini_client, monkeypatch, transport_kind
):
    """Transport errors after text has started streaming perform zero retries/failover and record 1 failure."""
    from google.genai import _interactions_errors as interactions_errors

    import app.agent.gemini as gemini_mod
    from app.agent.gemini import breaker

    monkeypatch.setattr(gemini_client, "models", ["gemini-primary", "gemini-fallback"])
    monkeypatch.setattr(breaker, "threshold", 5)
    breaker.reset()

    sleep_calls = 0

    async def _fake_sleep(_delay: float) -> None:
        nonlocal sleep_calls
        sleep_calls += 1

    monkeypatch.setattr(gemini_mod.asyncio, "sleep", _fake_sleep)

    seen_models: list[str] = []

    def _build_exc() -> Exception:
        req = httpx.Request("POST", ENDPOINT)
        if transport_kind == "remote_protocol_error":
            return httpx.RemoteProtocolError("mid-stream disconnect", request=req)
        if transport_kind == "read_error":
            return httpx.ReadError("mid-stream reset", request=req)
        return interactions_errors.APIConnectionError(request=req)

    async def _partial_then_fail():
        yield {"event_type": "interaction.created", "id": "int_mid_transport"}
        yield {"event_type": "step.delta", "index": 0, "delta": {"text": "Partial reply"}}
        raise _build_exc()

    class _FakeInteractions:
        async def create(self, **kwargs):
            seen_models.append(kwargs["model"])
            return _partial_then_fail()

    class _FakeSDK:
        class aio:
            interactions = _FakeInteractions()

    async def _get_fake_sdk():
        return _FakeSDK()

    monkeypatch.setattr(gemini_client, "_get_sdk_client", _get_fake_sdk)

    events = await collect(gemini_client, user_input="hello")
    assert seen_models == ["gemini-primary"]
    assert sleep_calls == 0
    assert [e.text for e in events if e.kind == "text"] == ["Partial reply"]
    assert events[-1].kind == "error"
    assert events[-1].text == "assistant_unreachable"
    assert breaker.failures == 1



