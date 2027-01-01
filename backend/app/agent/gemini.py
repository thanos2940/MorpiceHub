"""Gemini Interactions API client backed by the official `google-genai` SDK.

The Interactions API stores conversation state server-side via
``previous_interaction_id`` and supports ``requires_action`` pauses for tool
execution. Using the official SDK on ``v1`` gives typed streaming, multimodal
inputs, built-in ``google_search`` tool combination, and ``APIStatusError``
diagnostics while isolating Gemini's HTTP pool from LAN integrations.
"""

from __future__ import annotations

import asyncio
import inspect
import json
import logging
import math
import random
import re
import threading
import time
from collections.abc import AsyncIterator, Awaitable, Callable
from dataclasses import dataclass, field
from datetime import UTC, datetime
from email.utils import parsedate_to_datetime
from typing import Any, Literal

import httpx
from google import genai
from google.genai import _interactions_errors as interactions_errors

from app.config import settings

log = logging.getLogger(__name__)

# Bounded same-model retry for transient transport errors (e.g. ConnectError,
# RemoteProtocolError, APIConnectionError) before failing over to a secondary model.
TRANSPORT_SAME_MODEL_RETRIES = 1
TRANSPORT_RETRY_BACKOFF_S = 0.2

_THOUGHT_KINDS = frozenset(
    {"thought", "thinking", "thought_summary", "thought_signature"}
)
_NON_TEXT_DELTA_TYPES = _THOUGHT_KINDS | frozenset(
    {
        "text_annotation_delta",
        "google_search_call",
        "google_search_result",
        "url_context_call",
        "url_context_result",
        "code_execution_call",
        "code_execution_result",
        "file_search_call",
        "file_search_result",
        "function_result",
    }
)
_NON_TEXT_STEP_TYPES = _THOUGHT_KINDS | frozenset(
    {
        "function_call",
        "function_result",
        "google_search_call",
        "google_search_result",
        "url_context_call",
        "url_context_result",
        "code_execution_call",
        "code_execution_result",
        "file_search_call",
        "file_search_result",
    }
)
HEALTHY_INTERACTION_STATUSES = frozenset({"completed", "requires_action"})
FAILURE_INTERACTION_STATUSES = frozenset(
    {"failed", "cancelled", "incomplete", "budget_exceeded"}
)


class StreamingThoughtFilter:
    """Filters out <thought>...</thought> tags and content across streaming chunks."""

    def __init__(self) -> None:
        self._in_thought: bool = False
        self._buffer: str = ""

    def process(self, chunk: str) -> str:
        """Process an incoming text chunk and return only non-thought text."""
        if not chunk:
            return ""

        self._buffer += chunk
        out: list[str] = []

        while self._buffer:
            if not self._in_thought:
                open_idx = self._buffer.find("<thought>")
                if open_idx != -1:
                    out.append(self._buffer[:open_idx])
                    self._buffer = self._buffer[open_idx + len("<thought>"):]
                    self._in_thought = True
                else:
                    tag = "<thought>"
                    matched_prefix = False
                    for i in range(len(tag) - 1, 0, -1):
                        if self._buffer.endswith(tag[:i]):
                            out.append(self._buffer[:-i])
                            self._buffer = self._buffer[-i:]
                            matched_prefix = True
                            break
                    if not matched_prefix:
                        out.append(self._buffer)
                        self._buffer = ""
                    break
            else:
                close_idx = self._buffer.find("</thought>")
                if close_idx != -1:
                    self._buffer = self._buffer[close_idx + len("</thought>"):]
                    self._in_thought = False
                else:
                    tag = "</thought>"
                    matched_prefix = False
                    for i in range(len(tag) - 1, 0, -1):
                        if self._buffer.endswith(tag[:i]):
                            self._buffer = self._buffer[-i:]
                            matched_prefix = True
                            break
                    if not matched_prefix:
                        self._buffer = ""
                    break

        return "".join(out)

    def finalize(self) -> str:
        """Flush any remaining buffer at end of stream if not inside a thought."""
        if not self._in_thought and self._buffer:
            res = self._buffer
            self._buffer = ""
            return res
        self._buffer = ""
        return ""


@dataclass
class FunctionCall:
    id: str
    name: str
    arguments: dict[str, Any]


@dataclass
class InteractionResult:
    interaction_id: str | None = None
    model: str | None = None
    status: str = "completed"
    text: str = ""
    function_calls: list[FunctionCall] = field(default_factory=list)
    usage: dict[str, Any] = field(default_factory=dict)

    @property
    def needs_tools(self) -> bool:
        return self.status == "requires_action" and bool(self.function_calls)


@dataclass
class Event:
    kind: Literal["text", "thinking", "complete", "error"]
    text: str = ""
    result: InteractionResult | None = None


from app.integrations.base import (
    EXTERNAL_PROBE_TIMEOUT,
    CircuitBreaker,
    CircuitBreakerOpenError,
    build_timeout,
    format_transport_error,
    is_service_in_maintenance,
    sanitize_error_message,
)
from app.resilience import OutageTracker


breaker = CircuitBreaker(
    settings.circuit_breaker_threshold,
    settings.circuit_breaker_cooldown,
    name="gemini",
)


@dataclass
class _BucketState:
    tokens: float
    last_refill: float


class ModelRateLimiter:
    """Global per-model token bucket that queues callers instead of bursting.

    Uses negative token debt under a threading lock so concurrent coroutines
    (and tests running on separate event loops) reserve non-overlapping slots
    and sleep outside the lock.
    """

    def __init__(self, *, max_burst: float = 3.0) -> None:
        self._lock = threading.Lock()
        self._buckets: dict[str, _BucketState] = {}
        self._max_burst = max_burst

    def _effective_rpm(self) -> float:
        return max(0.0, float(settings.gemini_rpm_limit))

    def _effective_burst(self, rpm: float) -> float:
        return max(1.0, min(self._max_burst, rpm))

    def _reserve(self, model: str, max_wait: float | None) -> tuple[bool, float]:
        rpm = self._effective_rpm()
        if rpm <= 0:
            return True, 0.0
        rate = rpm / 60.0
        burst = self._effective_burst(rpm)
        now = time.monotonic()

        with self._lock:
            state = self._buckets.get(model)
            if state is None:
                state = _BucketState(tokens=burst, last_refill=now)
                self._buckets[model] = state
            else:
                elapsed = max(0.0, now - state.last_refill)
                state.tokens = min(burst, state.tokens + elapsed * rate)
                state.last_refill = now

            if state.tokens >= 1.0:
                state.tokens -= 1.0
                return True, 0.0

            wait = (1.0 - state.tokens) / rate
            if max_wait is not None and wait > max_wait:
                return False, wait
            state.tokens -= 1.0
            return True, wait

    async def acquire(
        self, model: str, *, max_wait: float | None = None
    ) -> tuple[bool, float]:
        effective_max_wait = (
            float(settings.gemini_rate_limit_max_wait)
            if max_wait is None
            else float(max_wait)
        )
        allowed, wait = self._reserve(model, effective_max_wait)
        if not allowed:
            return False, wait
        if wait > 0:
            log.debug(
                "Gemini token bucket pacing %s: waiting %.2fs", model, wait
            )
            await asyncio.sleep(wait)
        return True, wait

    def reset(self) -> None:
        with self._lock:
            self._buckets.clear()


rate_limiter = ModelRateLimiter()


def _parse_retry_after(response: Any) -> float | None:
    """Parse an HTTP ``Retry-After`` header as positive capped seconds (delta or HTTP-date)."""
    if response is None:
        return None
    headers = getattr(response, "headers", None)
    if not headers:
        return None
    raw = headers.get("retry-after") or headers.get("Retry-After")
    parsed = _parse_retry_after_header(raw)
    return float(parsed) if parsed is not None else None


def _compute_backoff_delay(
    attempt: int, retry_after: float | None = None
) -> float:
    """Compute a jittered backoff delay in seconds for HTTP 429."""
    cap = max(0.0, float(settings.gemini_rate_limit_backoff_max))
    if retry_after is not None and retry_after > 0:
        return min(retry_after, max(cap, 1.0))
    base = max(0.0, float(settings.gemini_rate_limit_backoff_base))
    if base <= 0:
        return 0.0
    exp_delay = min(cap, base * (2 ** max(0, attempt)))
    jitter = random.uniform(0.0, min(0.5, exp_delay * 0.5))
    return min(cap, exp_delay + jitter) if cap > 0 else 0.0


def function_result_payload(call: FunctionCall, output: Any) -> dict:
    """Build one ``function_result`` input item matching May 2026 ``FunctionResultStepParam``."""
    text = (
        output
        if isinstance(output, str)
        else json.dumps(output, ensure_ascii=False, separators=(",", ":"))
    )
    return {
        "type": "function_result",
        "call_id": call.id,
        "name": call.name,
        "result": [{"type": "text", "text": text}],
    }


def _split_base_url(base_url: str) -> tuple[str, str]:
    cleaned = (base_url or "").strip().rstrip("/")
    match = re.match(r"^(.*?)/(v\d+[a-z0-9_-]*)$", cleaned, re.IGNORECASE)
    if match and match.group(1):
        return match.group(1), match.group(2)
    return cleaned or "https://generativelanguage.googleapis.com", "v1"


def _attr(obj: Any, key: str, default: Any = None) -> Any:
    if obj is None:
        return default
    if isinstance(obj, dict):
        return obj.get(key, default)
    raw = getattr(obj, "raw", None)
    if isinstance(raw, dict) and key in raw:
        return raw.get(key, default)
    return getattr(obj, key, default)


def _to_dict(obj: Any) -> dict[str, Any]:
    if obj is None:
        return {}
    if isinstance(obj, dict):
        return obj
    dump = getattr(obj, "model_dump", None)
    if callable(dump):
        try:
            dumped = dump(exclude_none=True)
            if isinstance(dumped, dict):
                return dumped
        except Exception:
            pass
    return {}


def _extract_error_detail(exc: interactions_errors.APIStatusError) -> str:
    parts: list[str] = []
    if getattr(exc, "message", None):
        parts.append(str(exc.message))
    body = getattr(exc, "body", None)
    if body is not None:
        parts.append(
            body
            if isinstance(body, str)
            else json.dumps(body, ensure_ascii=False, default=str)
        )
    resp = getattr(exc, "response", None)
    if not parts and resp is not None:
        try:
            parts.append(resp.text[:400])
        except Exception:
            pass
    return " | ".join(parts)[:600]


_MAX_RETRY_AFTER_SECONDS = 3600


def _parse_retry_after_header(
    value: str | None,
    *,
    now: float | None = None,
    max_seconds: int = _MAX_RETRY_AFTER_SECONDS,
) -> int | None:
    """Parse an HTTP Retry-After header (delta-seconds or HTTP-date) into positive seconds."""
    if not isinstance(value, str):
        return None
    trimmed = value.strip()
    if not trimmed:
        return None
    if re.fullmatch(r"\d+", trimmed):
        seconds = int(trimmed)
        if seconds <= 0:
            return None
        return min(seconds, max_seconds)
    try:
        dt = parsedate_to_datetime(trimmed)
    except (TypeError, ValueError, IndexError, OverflowError):
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=UTC)
    now_ts = time.time() if now is None else now
    delta = dt.timestamp() - now_ts
    if not math.isfinite(delta) or delta <= 0:
        return None
    return min(math.ceil(delta), max_seconds)


def _extract_retry_after_seconds(exc: interactions_errors.APIStatusError) -> int | None:
    resp = getattr(exc, "response", None)
    headers = getattr(resp, "headers", None)
    if headers is None:
        return None
    raw = headers.get("Retry-After")
    if raw is None:
        raw = headers.get("retry-after")
    return _parse_retry_after_header(raw)


def _is_model_not_found_error(status_code: int, detail: str) -> bool:
    if status_code != 404:
        return False
    msg = detail.lower()
    return "model" in msg and any(
        kw in msg for kw in ("not found", "not supported", "does not exist", "unknown")
    )


_STALE_INTERACTION_400_EXACT_KEYWORDS = (
    "previous_interaction_id",
    "expired",
    "requires_action",
)
_STALE_INTERACTION_400_PAIRED_KEYWORDS = (
    "not found",
    "does not exist",
    "no longer exist",
    "cannot be found",
    "could not be found",
    "unknown",
    "missing",
    "stale",
    "deleted",
)
_GOOGLE_SEARCH_REJECTION_KEYWORDS = (
    "google_search",
    "google search",
    "tool_choice",
    "allowed_tools",
    "search grounding",
    "built-in tool",
    "builtin tool",
    "combined tool",
    "tool combination",
)
_GOOGLE_SEARCH_RATE_LIMIT_KEYWORDS = (
    "google_search",
    "google search",
    "search grounding",
    "search_grounding",
    "searchgrounding",
    "grounding",
    "web search",
)


def _is_google_search_rejection_error(
    status_code: int, detail: str, google_search_added: bool
) -> bool:
    if status_code != 400 or not google_search_added:
        return False
    msg = detail.lower()
    return any(kw in msg for kw in _GOOGLE_SEARCH_REJECTION_KEYWORDS)


def _is_google_search_rate_limit_error(
    detail: str, google_search_added: bool
) -> bool:
    if not google_search_added:
        return False
    msg = detail.lower()
    return any(kw in msg for kw in _GOOGLE_SEARCH_RATE_LIMIT_KEYWORDS)


def _is_stale_interaction_error(
    status_code: int, detail: str, previous_interaction_id: str | None
) -> bool:
    if not previous_interaction_id or status_code not in (400, 404):
        return False
    if _is_model_not_found_error(status_code, detail):
        return False
    msg = detail.lower()
    if status_code == 404:
        return any(
            kw in msg
            for kw in (
                "interaction",
                "previous_interaction_id",
                "not found",
                "expired",
                "requires_action",
            )
        )
    if any(kw in msg for kw in _STALE_INTERACTION_400_EXACT_KEYWORDS):
        return True
    return "interaction" in msg and any(
        kw in msg for kw in _STALE_INTERACTION_400_PAIRED_KEYWORDS
    )


_SSE_RATE_LIMIT_CODES = frozenset(
    {"429", "resource_exhausted", "rate_limit_exceeded", "too_many_requests"}
)
_SSE_TIMEOUT_CODES = frozenset(
    {"504", "deadline_exceeded", "timeout", "gateway_timeout"}
)
_SSE_NON_RETRYABLE_CLIENT_CODES = frozenset(
    {
        "400",
        "401",
        "403",
        "invalid_argument",
        "unauthenticated",
        "permission_denied",
        "failed_precondition",
    }
)
_SSE_STALE_CHECK_400_CODES = frozenset(
    {"400", "invalid_argument", "failed_precondition"}
)
_SSE_NOT_FOUND_CODES = frozenset({"404", "not_found"})
_SSE_TRANSIENT_CODES = frozenset(
    {
        "500",
        "502",
        "503",
        "529",
        "internal",
        "internal_error",
        "unavailable",
        "service_unavailable",
        "overloaded",
        "aborted",
    }
)


def _extract_sse_error(ev: Any) -> tuple[str, str]:
    """Extract ``(code, message)`` strings from an SSE ``error`` frame."""
    err_obj = _attr(ev, "error")
    raw_code = _attr(err_obj, "code") if err_obj is not None else None
    if raw_code is None:
        raw_code = _attr(ev, "code")

    raw_message = _attr(err_obj, "message") if err_obj is not None else None
    if raw_message is None and isinstance(err_obj, str):
        raw_message = err_obj
    if raw_message is None:
        raw_message = _attr(ev, "message")

    code = str(raw_code).strip() if raw_code is not None else ""
    message = str(raw_message).strip() if raw_message is not None else ""
    return code, message


def _normalize_sse_error_code(code: str) -> str:
    cleaned = code.strip()
    if not cleaned:
        return ""
    segment = re.split(r"[/:#.]", cleaned)[-1].strip()
    snake = re.sub(r"([a-z0-9])([A-Z])", r"\1_\2", segment)
    return snake.lower().replace("-", "_").replace(" ", "_")


def _classify_sse_error(
    ev: Any,
    *,
    previous_interaction_id: str | None = None,
) -> tuple[str, bool, str, str]:
    """Classify a Gemini SSE ``error`` event for failover and breaker handling.

    Returns ``(event_code, should_record_breaker_failure, raw_code, message)``.
    """
    raw_code, message = _extract_sse_error(ev)
    norm_code = _normalize_sse_error_code(raw_code)

    if norm_code in _SSE_RATE_LIMIT_CODES:
        return "assistant_rate_limited", False, raw_code, message

    if norm_code in _SSE_TIMEOUT_CODES:
        return "assistant_retryable_timeout", False, raw_code, message

    if norm_code in _SSE_STALE_CHECK_400_CODES and _is_stale_interaction_error(
        400, message, previous_interaction_id
    ):
        return "stale_interaction", False, raw_code, message

    if norm_code in _SSE_NOT_FOUND_CODES:
        if _is_stale_interaction_error(404, message, previous_interaction_id):
            return "stale_interaction", False, raw_code, message
        if _is_model_not_found_error(404, message) or not previous_interaction_id:
            return "assistant_retryable_model_error", False, raw_code, message
        return "assistant_error", True, raw_code, message

    if norm_code in _SSE_NON_RETRYABLE_CLIENT_CODES:
        return "assistant_error", True, raw_code, message

    if norm_code in _SSE_TRANSIENT_CODES or not norm_code:
        return "assistant_retryable_model_error", False, raw_code, message

    return "assistant_retryable_model_error", False, raw_code, message


class GeminiClient:
    name: str = "gemini"

    def __init__(self, *, google_search_incompat_ttl: float | None = None) -> None:
        self.base_url = settings.gemini_base_url.rstrip("/")
        self.api_key = settings.gemini_api_key
        self.model = settings.gemini_model
        # Tried in order: quota exhaustion, transient overload, or a missing
        # model falls over to the secondary model before tokens stream.
        self.models = [
            m for m in (settings.gemini_model, settings.gemini_fallback_model) if m
        ]
        self.breaker = breaker
        self._probe_outages = OutageTracker()
        self._httpx_client: httpx.AsyncClient | None = None
        self._loop: asyncio.AbstractEventLoop | None = None
        self._sdk_client: genai.Client | None = None
        self._sdk_key: tuple[str, str, str] | None = None
        self._search_incompat_lock = threading.Lock()
        self._search_incompat_until: dict[str, float] = {}
        self._google_search_incompat_ttl: float | None = google_search_incompat_ttl
        self._rate_limit_lock = threading.Lock()
        self._rate_limit_until: dict[str, float] = {}

    def _set_rate_limit_cooldown(
        self, model: str, retry_after: float | None = None
    ) -> float:
        """Put ``model`` into a short 429 cooldown without touching ``breaker``."""
        duration = (
            float(retry_after)
            if retry_after is not None and retry_after > 0
            else float(settings.gemini_rate_limit_cooldown)
        )
        duration = max(1.0, duration)
        expires_at = time.monotonic() + duration
        with self._rate_limit_lock:
            existing = self._rate_limit_until.get(model, 0.0)
            self._rate_limit_until[model] = max(existing, expires_at)
        return duration

    def rate_limit_retry_after(self, model: str) -> float:
        """Seconds remaining in ``model``'s 429 cooldown (0 if ready)."""
        now = time.monotonic()
        with self._rate_limit_lock:
            expires_at = self._rate_limit_until.get(model)
            if expires_at is None:
                return 0.0
            remaining = expires_at - now
            if remaining <= 0:
                self._rate_limit_until.pop(model, None)
                return 0.0
            return remaining

    def clear_rate_limit_cooldowns(self) -> None:
        with self._rate_limit_lock:
            self._rate_limit_until.clear()

    def reset_rate_limits(self) -> None:
        self.clear_rate_limit_cooldowns()
        rate_limiter.reset()

    def _effective_search_incompat_ttl(self) -> float:
        if self._google_search_incompat_ttl is not None:
            return float(self._google_search_incompat_ttl)
        return float(settings.gemini_google_search_incompat_ttl)

    def _is_google_search_incompatible(self, model: str) -> bool:
        if not model:
            return False
        now = time.monotonic()
        with self._search_incompat_lock:
            expires_at = self._search_incompat_until.get(model)
            if expires_at is None:
                return False
            if now < expires_at:
                return True
            self._search_incompat_until.pop(model, None)
            return False

    def _mark_google_search_incompatible(self, model: str) -> None:
        if not model:
            return
        ttl = self._effective_search_incompat_ttl()
        if ttl <= 0:
            return
        expires_at = time.monotonic() + ttl
        with self._search_incompat_lock:
            self._search_incompat_until[model] = expires_at

    def is_google_search_enabled(self, model: str | None = None) -> bool:
        """Report whether ``google_search`` is active for ``model``."""
        if not settings.gemini_enable_google_search:
            return False
        target_model = model or (self.models[0] if self.models else "")
        return not self._is_google_search_incompatible(target_model)

    def clear_google_search_capability_cache(self) -> None:
        with self._search_incompat_lock:
            self._search_incompat_until.clear()

    @property
    def configured(self) -> bool:
        return bool(self.api_key)

    def has_active_recovery_state(self) -> bool:
        """Return True when circuit-breaker failures or a per-model 429 cooldown are active."""
        return (
            self.breaker.state != "closed"
            or self.breaker.failures > 0
            or any(self.rate_limit_retry_after(model) > 0 for model in self.models)
        )

    def reset_recovery_state(self) -> None:
        """Reset transient failure/backoff state before an operator-triggered recovery probe."""
        self.breaker.reset()
        self.clear_rate_limit_cooldowns()
        self.clear_google_search_capability_cache()

    async def _ensure_http_client(self) -> httpx.AsyncClient:
        """Build or reuse the dedicated Gemini httpx client for the current loop."""
        loop = asyncio.get_running_loop()
        if (
            self._httpx_client is None
            or self._httpx_client.is_closed
            or self._loop is not loop
        ):
            self._httpx_client = httpx.AsyncClient(
                timeout=httpx.Timeout(120.0, connect=10.0),
                limits=httpx.Limits(max_connections=16, max_keepalive_connections=8),
                follow_redirects=True,
            )
            self._loop = loop
            self._sdk_client = None
        return self._httpx_client

    async def probe(self) -> dict[str, Any]:
        """Zero-token reachability and credential probe via model metadata GET. Never raises."""
        checked_at = datetime.now(UTC).isoformat()
        maintenance = is_service_in_maintenance(self.name)

        if not self.configured:
            return {
                "configured": False,
                "reachable": False,
                "maintenance": maintenance,
                "latency_ms": None,
                "status_code": None,
                "error": None,
                "error_code": None,
                "checked_at": None,
                "circuit_breaker": self.breaker.snapshot(),
            }

        if maintenance:
            self._probe_outages.clear(self.name)
            return {
                "configured": True,
                "reachable": False,
                "maintenance": True,
                "latency_ms": 0,
                "status_code": 503,
                "error": "Service is in maintenance mode",
                "error_code": "maintenance_mode",
                "checked_at": checked_at,
                "circuit_breaker": self.breaker.snapshot(),
            }

        allowed, is_probe = self.breaker.try_acquire()
        if not allowed:
            exc = CircuitBreakerOpenError(self.name, self.breaker.retry_after())
            sanitized = sanitize_error_message(exc)
            log.debug(
                "%s health probe skipped (circuit breaker open): %s",
                self.name,
                sanitized,
            )
            return {
                "configured": True,
                "reachable": False,
                "maintenance": False,
                "latency_ms": None,
                "status_code": None,
                "error": sanitized,
                "error_code": "circuit_breaker_open",
                "checked_at": checked_at,
                "circuit_breaker": self.breaker.snapshot(),
            }

        root_base, api_version = _split_base_url(self.base_url)
        target_model = (self.models[0] if self.models else self.model or "").strip()
        if target_model:
            model_path = (
                target_model
                if target_model.startswith("models/")
                else f"models/{target_model}"
            )
            url = f"{root_base}/{api_version}/{model_path}"
            params: dict[str, Any] | None = None
        else:
            url = f"{root_base}/{api_version}/models"
            params = {"pageSize": 1}

        started = time.perf_counter()
        try:
            http_client = await self._ensure_http_client()
            response = await http_client.get(
                url,
                params=params,
                headers={
                    "Accept": "application/json",
                    "x-goog-api-key": self.api_key or "",
                },
                timeout=build_timeout(EXTERNAL_PROBE_TIMEOUT),
            )
            latency_ms = max(0, round((time.perf_counter() - started) * 1000))
            if response.status_code >= 500:
                self.breaker.record_failure()
            else:
                self.breaker.record_success()

            if response.status_code < 400:
                self._probe_outages.record_recovery(
                    self.name,
                    log,
                    "%s health probe recovered (latency_ms=%s)",
                    self.name,
                    latency_ms,
                )
                return {
                    "configured": True,
                    "reachable": True,
                    "maintenance": False,
                    "latency_ms": latency_ms,
                    "status_code": response.status_code,
                    "error": None,
                    "error_code": None,
                    "checked_at": checked_at,
                    "circuit_breaker": self.breaker.snapshot(),
                }

            detail = sanitize_error_message(response.text[:4000])
            msg = (
                f"HTTP {response.status_code}: {detail}"
                if detail and detail != "Unknown error"
                else f"HTTP {response.status_code}"
            )
            sanitized = sanitize_error_message(msg)
            self._probe_outages.record_failure(
                self.name,
                log,
                "%s health probe failed (status=%s, error_code=%s, latency_ms=%s): %s",
                self.name,
                response.status_code,
                "http_error",
                latency_ms,
                sanitized,
                repeat_message="%s health probe still failing (status=%s, error_code=%s, latency_ms=%s): %s",
            )
            return {
                "configured": True,
                "reachable": False,
                "maintenance": False,
                "latency_ms": latency_ms,
                "status_code": response.status_code,
                "error": sanitized,
                "error_code": "http_error",
                "checked_at": checked_at,
                "circuit_breaker": self.breaker.snapshot(),
            }
        except (httpx.TimeoutException, httpx.TransportError) as exc:
            self.breaker.record_failure()
            latency_ms = max(0, round((time.perf_counter() - started) * 1000))
            sanitized = sanitize_error_message(format_transport_error(exc))
            self._probe_outages.record_failure(
                self.name,
                log,
                "%s health probe failed (status=%s, error_code=%s, latency_ms=%s): %s",
                self.name,
                None,
                "unreachable",
                latency_ms,
                sanitized,
                repeat_message="%s health probe still failing (status=%s, error_code=%s, latency_ms=%s): %s",
            )
            return {
                "configured": True,
                "reachable": False,
                "maintenance": False,
                "latency_ms": latency_ms,
                "status_code": None,
                "error": sanitized,
                "error_code": "unreachable",
                "checked_at": checked_at,
                "circuit_breaker": self.breaker.snapshot(),
            }
        except Exception as exc:  # noqa: BLE001 - status reporting must not fail
            latency_ms = max(0, round((time.perf_counter() - started) * 1000))
            sanitized = sanitize_error_message(exc)
            self._probe_outages.record_failure(
                self.name,
                log,
                "%s health probe failed (status=%s, error_code=%s, latency_ms=%s): %s",
                self.name,
                None,
                "unreachable",
                latency_ms,
                sanitized,
                repeat_message="%s health probe still failing (status=%s, error_code=%s, latency_ms=%s): %s",
            )
            return {
                "configured": True,
                "reachable": False,
                "maintenance": False,
                "latency_ms": latency_ms,
                "status_code": None,
                "error": sanitized,
                "error_code": "unreachable",
                "checked_at": checked_at,
                "circuit_breaker": self.breaker.snapshot(),
            }
        finally:
            if is_probe:
                self.breaker.cancel_probe()

    async def aclose(self) -> None:
        """Close the dedicated httpx connection pool if open on the active loop."""
        client = self._httpx_client
        owner_loop = self._loop
        try:
            if client is not None and not client.is_closed:
                running_loop = asyncio.get_running_loop()
                if owner_loop is None or owner_loop is running_loop:
                    try:
                        await client.aclose()
                    except Exception:
                        pass
        finally:
            self._httpx_client = None
            self._sdk_client = None
            self._sdk_key = None
            self._loop = None

    async def _get_sdk_client(self) -> genai.Client:
        """Build or reuse a dedicated Gemini `genai.Client` for the current loop."""
        http_client = await self._ensure_http_client()

        root_base, api_version = _split_base_url(self.base_url)
        key = (self.api_key or "", root_base, api_version)
        if self._sdk_client is None or self._sdk_key != key:
            self._sdk_client = genai.Client(
                api_key=self.api_key,
                http_options={
                    "api_version": api_version,
                    "base_url": root_base,
                    "httpx_async_client": http_client,
                    # Fallback across models is handled explicitly in stream().
                    "retry_options": {"attempts": 1},
                },
            )
            self._sdk_key = key
        return self._sdk_client

    async def stream(
        self,
        *,
        user_input: str | list[dict],
        system_instruction: str | None = None,
        tools: list[dict] | None = None,
        previous_interaction_id: str | None = None,
        previous_interaction_model: str | None = None,
        thinking_level: str | None = None,
        fallback_input_builder: Callable[[], str | list[dict] | Awaitable[str | list[dict]]] | None = None,
    ) -> AsyncIterator[Event]:
        """Run one interaction, yielding text/thinking events as they arrive.

        Tries the owning model first when ``previous_interaction_id`` is
        present and that model is configured (treating legacy ``None`` as
        ``self.models[0]``), then falls over across remaining configured models
        on HTTP 429, 500, 503, or model-not-found 404 before any ``text`` token
        is emitted. Passes ``previous_interaction_id`` only to the owning
        model; when switching models (or when the stored owning model is no
        longer configured), drops ``previous_interaction_id`` and lazily
        invokes ``fallback_input_builder`` to rebuild context.

        Always finishes with exactly one ``complete`` or ``error`` event.
        """
        if not self.configured:
            yield Event(kind="error", text="assistant_not_configured")
            return

        if is_service_in_maintenance(self.name):
            yield Event(kind="error", text="assistant_maintenance")
            return

        allowed, is_probe = self.breaker.try_acquire()
        if not allowed:
            yield Event(
                kind="error",
                text=f"assistant_unavailable:{self.breaker.retry_after()}",
            )
            return

        try:
            effective_thinking = thinking_level or settings.gemini_thinking_level
            last_error: Event | None = None
            last_fallback_reason: str | None = None
            fallback_input: str | list[dict] | None = None
            rate_limited_waits: list[float] = []
            rate_limited_with_search: list[str] = []
            rate_limit_attempt = 0
            has_custom_functions = bool(
                tools
                and any(
                    isinstance(t, dict) and t.get("type") == "function"
                    for t in tools
                )
            )

            owner_model: str | None = None
            if previous_interaction_id:
                owner_model = previous_interaction_model or (
                    self.models[0] if self.models else None
                )
                if owner_model in self.models:
                    candidate_models = [owner_model] + [
                        m for m in self.models if m != owner_model
                    ]
                else:
                    log.info(
                        "Stored interaction model %s is no longer configured (%s); dropping previous_interaction_id and rebuilding context",
                        owner_model,
                        self.models,
                    )
                    candidate_models = list(self.models)
            else:
                candidate_models = list(self.models)

            for position, model in enumerate(candidate_models):
                cooldown_left = self.rate_limit_retry_after(model)
                if cooldown_left > 0:
                    last_fallback_reason = "assistant_rate_limited"
                    rate_limited_waits.append(cooldown_left)
                    last_error = Event(
                        kind="error",
                        text=f"assistant_rate_limited:{max(1, math.ceil(cooldown_left))}",
                    )
                    if position + 1 < len(candidate_models):
                        log.info(
                            "Gemini model %s in 429 cooldown (%.1fs left); trying %s",
                            model,
                            cooldown_left,
                            candidate_models[position + 1],
                        )
                        continue
                    break

                emitted = False
                should_fallback = False
                transport_attempt = 0
                active_prev_id = (
                    previous_interaction_id
                    if previous_interaction_id and model == owner_model
                    else None
                )
                active_input = user_input
                if (
                    previous_interaction_id
                    and active_prev_id is None
                    and fallback_input_builder is not None
                ):
                    if fallback_input is None:
                        built_fallback = fallback_input_builder()
                        if inspect.isawaitable(built_fallback):
                            built_fallback = await built_fallback
                        fallback_input = built_fallback
                    active_input = fallback_input

                while True:
                    retry_same_model = False
                    async for event in self._stream_once(
                        model=model,
                        user_input=active_input,
                        system_instruction=system_instruction,
                        tools=tools,
                        previous_interaction_id=active_prev_id,
                        thinking_level=effective_thinking,
                    ):
                        if event.kind == "error":
                            err_base, _, err_arg = event.text.partition(":")
                            fallback_reasons = {
                                "assistant_rate_limited",
                                "assistant_retryable_model_error",
                                "assistant_retryable_timeout",
                                "assistant_retryable_transport",
                            }
                            if err_base in fallback_reasons:
                                last_fallback_reason = err_base
                                if err_base == "assistant_rate_limited":
                                    parsed_wait: float | None = None
                                    if err_arg:
                                        try:
                                            parsed_wait = float(err_arg)
                                        except ValueError:
                                            parsed_wait = None
                                    wait_s = (
                                        parsed_wait
                                        if parsed_wait is not None and parsed_wait > 0
                                        else float(settings.gemini_rate_limit_cooldown)
                                    )
                                    rate_limited_waits.append(wait_s)
                                    if (
                                        has_custom_functions
                                        and self.is_google_search_enabled(model)
                                        and model not in rate_limited_with_search
                                    ):
                                        rate_limited_with_search.append(model)
                                    mapped_error = f"assistant_rate_limited:{max(1, math.ceil(wait_s))}"
                                elif err_base in {
                                    "assistant_retryable_timeout",
                                    "assistant_retryable_transport",
                                }:
                                    mapped_error = "assistant_unreachable"
                                else:
                                    mapped_error = "assistant_error"
                                last_error = Event(
                                    kind="error",
                                    text=mapped_error,
                                )
                                if (
                                    err_base == "assistant_retryable_transport"
                                    and not emitted
                                    and transport_attempt < TRANSPORT_SAME_MODEL_RETRIES
                                ):
                                    transport_attempt += 1
                                    retry_same_model = True
                                    log.warning(
                                        "Gemini transport error on %s (attempt %d/%d); retrying same model",
                                        model,
                                        transport_attempt,
                                        TRANSPORT_SAME_MODEL_RETRIES,
                                    )
                                    if TRANSPORT_RETRY_BACKOFF_S > 0:
                                        await asyncio.sleep(TRANSPORT_RETRY_BACKOFF_S)
                                    break
                                if not emitted and position + 1 < len(candidate_models):
                                    should_fallback = True
                                    if err_base == "assistant_rate_limited":
                                        backoff = _compute_backoff_delay(
                                            rate_limit_attempt,
                                            retry_after=None,
                                        )
                                        rate_limit_attempt += 1
                                        if backoff > 0:
                                            log.warning(
                                                "Gemini model %s rate-limited; backing off %.2fs before falling back to %s",
                                                model,
                                                backoff,
                                                candidate_models[position + 1],
                                            )
                                            await asyncio.sleep(backoff)
                                    else:
                                        log.warning(
                                            "Gemini model %s failed (%s); falling back to %s",
                                            model,
                                            err_base,
                                            candidate_models[position + 1],
                                        )
                                    break
                                # 429 uses its own per-model cooldown and must not trip the circuit breaker.
                                if err_base == "assistant_rate_limited":
                                    break
                                breaker.record_failure()
                                yield last_error
                                return

                            yield event
                            return

                        emitted = emitted or event.kind == "text"
                        yield event
                        if event.kind == "complete":
                            return

                    if not retry_same_model:
                        break

                if not should_fallback:
                    break

            if last_fallback_reason == "assistant_rate_limited":
                # Google's Interactions API returns a generic HTTP 429 ("You exceeded your
                # current quota...") when google_search grounding has zero quota, even when
                # the underlying model itself is healthy. If every attempted model hit 429
                # while google_search was attached, probe once without google_search before
                # failing the turn.
                if rate_limited_with_search:
                    probe_model = rate_limited_with_search[0]
                    probe_prev_id = (
                        previous_interaction_id
                        if previous_interaction_id and probe_model == owner_model
                        else None
                    )
                    probe_input = user_input
                    if (
                        previous_interaction_id
                        and probe_prev_id is None
                        and fallback_input is not None
                    ):
                        probe_input = fallback_input
                    log.warning(
                        "All Gemini models returned HTTP 429 with google_search attached; probing %s without google_search",
                        probe_model,
                    )
                    probe_emitted = False
                    async for event in self._stream_once(
                        model=probe_model,
                        user_input=probe_input,
                        system_instruction=system_instruction,
                        tools=tools,
                        previous_interaction_id=probe_prev_id,
                        thinking_level=effective_thinking,
                        allow_google_search=False,
                    ):
                        if event.kind == "error":
                            if probe_emitted:
                                yield event
                                return
                            break
                        if event.kind == "text":
                            probe_emitted = True
                        if event.kind == "complete":
                            for m in rate_limited_with_search:
                                self._mark_google_search_incompatible(m)
                                with self._rate_limit_lock:
                                    self._rate_limit_until.pop(m, None)
                            log.warning(
                                "Gemini probe without google_search succeeded on %s; cached google_search incompatibility for %s",
                                probe_model,
                                rate_limited_with_search,
                            )
                            yield event
                            return
                        yield event

                wait_s = min(rate_limited_waits) if rate_limited_waits else float(settings.gemini_rate_limit_cooldown)
                yield Event(
                    kind="error",
                    text=f"assistant_rate_limited:{max(1, math.ceil(wait_s))}",
                )
                return

            if last_fallback_reason in {
                "assistant_retryable_model_error",
                "assistant_retryable_timeout",
                "assistant_retryable_transport",
            }:
                breaker.record_failure()
            yield last_error or Event(kind="error", text="assistant_error")
        finally:
            if is_probe:
                breaker.cancel_probe()

    async def _stream_once(
        self,
        *,
        model: str,
        user_input: str | list[dict],
        system_instruction: str | None = None,
        tools: list[dict] | None = None,
        previous_interaction_id: str | None = None,
        thinking_level: str = "low",
        allow_google_search: bool = True,
    ) -> AsyncIterator[Event]:
        """One interaction against one specific model."""
        has_custom_functions = bool(
            tools and any(isinstance(t, dict) and t.get("type") == "function" for t in tools)
        )
        should_combine_search = bool(
            allow_google_search
            and has_custom_functions
            and self.is_google_search_enabled(model)
        )
        search_attempts = (True, False) if should_combine_search else (False,)
        deferred_search_incompat = False

        for attempt_with_search in search_attempts:
            effective_tools = list(tools) if tools else None
            generation_config: dict[str, Any] = {"thinking_level": thinking_level}
            google_search_added = False

            if effective_tools and attempt_with_search:
                if not any(
                    isinstance(t, dict) and t.get("type") == "google_search"
                    for t in effective_tools
                ):
                    effective_tools.append({"type": "google_search"})
                generation_config["tool_choice"] = {
                    "allowed_tools": {"mode": "validated"}
                }
                google_search_added = True

            kwargs: dict[str, Any] = {
                "model": model,
                "input": user_input,
                "stream": True,
                "store": True,
                "generation_config": generation_config,
            }
            if system_instruction:
                kwargs["system_instruction"] = system_instruction
            if effective_tools:
                kwargs["tools"] = effective_tools
            if previous_interaction_id:
                kwargs["previous_interaction_id"] = previous_interaction_id

            result = InteractionResult(status="unknown", model=model)
            pending_args: dict[int, str] = {}
            pending_meta: dict[int, dict[str, str]] = {}
            step_types: dict[int, str] = {}
            thought_filter = StreamingThoughtFilter()
            streamed_any_text = False
            thinking_emitted = False

            try:
                allowed, wait_needed = await rate_limiter.acquire(model)
                if not allowed:
                    cooldown_s = max(1.0, float(wait_needed))
                    log.warning(
                        "Gemini token bucket queue exceeded max wait for %s (need %.1fs)",
                        model,
                        cooldown_s,
                    )
                    yield Event(
                        kind="error",
                        text=f"assistant_rate_limited:{max(1, math.ceil(cooldown_s))}",
                    )
                    return

                sdk = await self._get_sdk_client()
                stream = await sdk.aio.interactions.create(**kwargs)

                async for ev in stream:
                    kind = _attr(ev, "event_type") or _attr(ev, "type") or ""

                    if kind == "interaction.created":
                        interaction_obj = _attr(ev, "interaction")
                        result.interaction_id = (
                            _attr(ev, "id")
                            or _attr(interaction_obj, "id")
                            or result.interaction_id
                        )

                    elif kind == "step.start":
                        index = int(_attr(ev, "index", 0) or 0)
                        step = _attr(ev, "step") or ev
                        step_type = _attr(step, "type") or ""
                        step_types[index] = step_type

                        if step_type in {"thought", "thinking"}:
                            if not thinking_emitted:
                                thinking_emitted = True
                                yield Event(kind="thinking")
                        elif step_type == "function_call":
                            pending_meta[index] = {
                                "id": _attr(step, "id") or "",
                                "name": _attr(step, "name") or "",
                            }
                            step_args = _attr(step, "arguments")
                            if isinstance(step_args, dict) and step_args:
                                pending_args[index] = json.dumps(step_args)
                            elif isinstance(step_args, str) and step_args:
                                pending_args[index] = step_args
                            else:
                                pending_args.setdefault(index, "")
                        elif step_type == "model_output":
                            initial_text = self._extract_model_output_text(step)
                            if initial_text:
                                cleaned = thought_filter.process(initial_text)
                                if cleaned:
                                    streamed_any_text = True
                                    result.text += cleaned
                                    yield Event(kind="text", text=cleaned)

                    elif kind == "step.delta":
                        index = int(_attr(ev, "index", 0) or 0)
                        delta = _attr(ev, "delta")
                        if delta is None:
                            continue

                        delta_type = _attr(delta, "type") or ""
                        step_type = step_types.get(index, "")

                        is_thought = (
                            step_type in _THOUGHT_KINDS
                            or delta_type in _THOUGHT_KINDS
                            or _attr(delta, "thought") is True
                            or _attr(delta, "is_thought") is True
                        )
                        if is_thought:
                            if (
                                delta_type in {"thought", "thinking"}
                                or _attr(delta, "thought") is True
                            ) and not thinking_emitted:
                                thinking_emitted = True
                                yield Event(kind="thinking")
                            continue

                        if (
                            step_type not in _NON_TEXT_STEP_TYPES
                            and delta_type not in _NON_TEXT_DELTA_TYPES
                            and isinstance((text := _attr(delta, "text")), str)
                            and text
                        ):
                            cleaned = thought_filter.process(text)
                            if cleaned:
                                streamed_any_text = True
                                result.text += cleaned
                                yield Event(kind="text", text=cleaned)

                        fragment = (
                            _attr(delta, "arguments_delta")
                            or _attr(delta, "arguments")
                            or _attr(delta, "partial_json")
                        )
                        if fragment:
                            if isinstance(fragment, dict):
                                pending_args[index] = json.dumps(fragment)
                            elif isinstance(fragment, str):
                                pending_args[index] = (
                                    pending_args.get(index, "") + fragment
                                )
                        if delta_name := _attr(delta, "name"):
                            pending_meta.setdefault(index, {})["name"] = str(delta_name)
                        if delta_id := _attr(delta, "id"):
                            pending_meta.setdefault(index, {})["id"] = str(delta_id)

                    elif kind == "step.stop":
                        index = int(_attr(ev, "index", 0) or 0)
                        step = _attr(ev, "step")
                        if step is not None and _attr(step, "type") == "function_call":
                            pending_meta.setdefault(index, {})
                            pending_meta[index]["id"] = (
                                _attr(step, "id")
                                or pending_meta[index].get("id")
                                or ""
                            )
                            pending_meta[index]["name"] = (
                                _attr(step, "name")
                                or pending_meta[index].get("name")
                                or ""
                            )
                            step_args = _attr(step, "arguments")
                            if isinstance(step_args, dict):
                                pending_args[index] = json.dumps(step_args)
                            elif isinstance(step_args, str):
                                pending_args[index] = step_args

                    elif kind in {
                        "interaction.completed",
                        "interaction.failed",
                        "interaction.cancelled",
                    }:
                        interaction = _attr(ev, "interaction") or ev
                        default_status = (
                            "completed"
                            if kind == "interaction.completed"
                            else "cancelled"
                            if kind == "interaction.cancelled"
                            else "failed"
                        )
                        status_val = _attr(interaction, "status") or default_status
                        if status_val == "requires_continuation":
                            continue
                        if (
                            kind in {"interaction.failed", "interaction.cancelled"}
                            or status_val in FAILURE_INTERACTION_STATUSES
                            or status_val not in HEALTHY_INTERACTION_STATUSES
                        ):
                            log.warning(
                                "Gemini interaction failed (%s, event=%s, status=%s, id=%s)",
                                model,
                                kind,
                                status_val,
                                _attr(interaction, "id") or result.interaction_id,
                            )
                            yield Event(
                                kind="error", text="assistant_retryable_model_error"
                            )
                            return
                        result.interaction_id = (
                            _attr(interaction, "id") or result.interaction_id
                        )
                        result.status = status_val
                        result.usage = _to_dict(_attr(interaction, "usage"))
                        if result.usage:
                            log.info(
                                "Gemini usage (%s): input=%s cached=%s output=%s thought=%s total=%s",
                                model,
                                result.usage.get("total_input_tokens"),
                                result.usage.get("total_cached_tokens"),
                                result.usage.get("total_output_tokens"),
                                result.usage.get("total_thought_tokens"),
                                result.usage.get("total_tokens"),
                            )
                        self._harvest_steps(
                            interaction, result, pending_args, pending_meta
                        )

                    elif kind == "interaction.status_update":
                        interaction = _attr(ev, "interaction") or ev
                        status_val = (
                            _attr(interaction, "status") or _attr(ev, "status") or ""
                        )
                        interaction_id = (
                            _attr(ev, "interaction_id")
                            or _attr(interaction, "id")
                            or _attr(ev, "id")
                        )
                        if interaction_id:
                            result.interaction_id = interaction_id
                        if status_val == "requires_continuation":
                            continue
                        if status_val in FAILURE_INTERACTION_STATUSES:
                            log.warning(
                                "Gemini interaction status update failed (%s, status=%s, id=%s)",
                                model,
                                status_val,
                                result.interaction_id,
                            )
                            yield Event(
                                kind="error", text="assistant_retryable_model_error"
                            )
                            return
                        if status_val in HEALTHY_INTERACTION_STATUSES:
                            result.status = status_val
                            usage = _to_dict(
                                _attr(interaction, "usage") or _attr(ev, "usage")
                            )
                            if usage:
                                result.usage = usage

                    elif kind == "error":
                        (
                            err_event_code,
                            record_failure,
                            err_code,
                            err_message,
                        ) = _classify_sse_error(
                            ev, previous_interaction_id=previous_interaction_id
                        )
                        log.error(
                            "Gemini stream error (%s, code=%s): %s",
                            model,
                            err_code or "unknown",
                            err_message or ev,
                        )
                        if record_failure:
                            breaker.record_failure()
                        if err_event_code == "assistant_rate_limited":
                            cooldown_s = self._set_rate_limit_cooldown(model)
                            yield Event(
                                kind="error",
                                text=f"assistant_rate_limited:{max(1, math.ceil(cooldown_s))}",
                            )
                            return
                        yield Event(kind="error", text=err_event_code)
                        return

            except interactions_errors.APIStatusError as exc:
                status_code = exc.status_code
                detail = _extract_error_detail(exc)
                log.error("Gemini HTTP %s (%s): %s", status_code, model, detail)

                if status_code == 429:
                    if _is_google_search_rate_limit_error(
                        detail, google_search_added
                    ):
                        self._mark_google_search_incompatible(model)
                        log.warning(
                            "Gemini HTTP 429 for google_search grounding on %s; caching incompatibility and retrying without google_search",
                            model,
                        )
                        continue
                    retry_after = _extract_retry_after_seconds(exc)
                    cooldown_s = self._set_rate_limit_cooldown(model, retry_after)
                    yield Event(
                        kind="error",
                        text=f"assistant_rate_limited:{max(1, math.ceil(cooldown_s))}",
                    )
                    return

                if _is_google_search_rejection_error(
                    status_code, detail, google_search_added
                ):
                    self._mark_google_search_incompatible(model)
                    log.warning(
                        "Gemini HTTP 400 rejected combined tools/google_search on %s; caching incompatibility and retrying without google_search",
                        model,
                    )
                    continue

                if _is_stale_interaction_error(
                    status_code, detail, previous_interaction_id
                ):
                    yield Event(kind="error", text="stale_interaction")
                    return

                if status_code == 400 and google_search_added:
                    deferred_search_incompat = True
                    log.warning(
                        "Gemini HTTP 400 with combined tools/google_search on %s; retrying without google_search before caching incompatibility",
                        model,
                    )
                    continue

                if status_code in (500, 502, 503, 504, 529) or (
                    status_code == 404
                    and (_is_model_not_found_error(status_code, detail) or not previous_interaction_id)
                ):
                    yield Event(kind="error", text="assistant_retryable_model_error")
                    return

                breaker.record_failure()
                yield Event(kind="error", text="assistant_error")
                return

            except (
                interactions_errors.APITimeoutError,
                httpx.TimeoutException,
            ) as exc:
                log.error("Gemini timeout (%s): %s", model, exc)
                yield Event(kind="error", text="assistant_retryable_timeout")
                return

            except (
                interactions_errors.APIConnectionError,
                httpx.TransportError,
            ) as exc:
                log.error("Gemini transport error (%s): %s", model, exc)
                yield Event(kind="error", text="assistant_retryable_transport")
                return

            except Exception:  # a chat must never 500
                breaker.record_failure()
                log.exception("Unexpected Gemini failure")
                yield Event(kind="error", text="assistant_error")
                return

            if result.status in FAILURE_INTERACTION_STATUSES or (
                result.status != "unknown"
                and result.status not in HEALTHY_INTERACTION_STATUSES
            ):
                yield Event(kind="error", text="assistant_retryable_model_error")
                return

            if remaining := thought_filter.finalize():
                streamed_any_text = True
                result.text += remaining
                yield Event(kind="text", text=remaining)

            if not streamed_any_text and result.text:
                yield Event(kind="text", text=result.text)

            if not result.function_calls:
                self._finalise_pending(result, pending_args, pending_meta)
            if result.status == "unknown":
                result.status = (
                    "requires_action" if result.function_calls else "completed"
                )

            if deferred_search_incompat:
                self._mark_google_search_incompatible(model)
                log.warning(
                    "Gemini retry without google_search succeeded on %s after HTTP 400; caching incompatibility",
                    model,
                )

            breaker.record_success()
            yield Event(kind="complete", result=result)
            return

    @classmethod
    def _extract_model_output_text(cls, step: Any) -> str:
        content = _attr(step, "content")
        if not isinstance(content, list):
            return ""
        parts: list[str] = []
        for part in content:
            if (
                _attr(part, "type") == "text"
                and _attr(part, "text")
                and not _attr(part, "thought")
            ):
                parts.append(str(_attr(part, "text")))
        raw_text = "".join(parts)
        return re.sub(r"<thought>.*?</thought>", "", raw_text, flags=re.DOTALL)

    def _harvest_steps(
        self,
        interaction: Any,
        result: InteractionResult,
        pending_args: dict[int, str],
        pending_meta: dict[int, dict[str, str]],
    ) -> None:
        """Prefer complete step objects from the terminal event when present."""
        steps = _attr(interaction, "steps")
        if not isinstance(steps, list):
            self._finalise_pending(result, pending_args, pending_meta)
            return

        harvested_texts: list[str] = []

        for step in steps:
            step_type = _attr(step, "type")
            if step_type in _THOUGHT_KINDS or _attr(step, "thought") is True:
                continue
            if step_type == "function_call":
                arguments = _attr(step, "arguments")
                if isinstance(arguments, str):
                    arguments = _safe_json(arguments)
                result.function_calls.append(
                    FunctionCall(
                        id=_attr(step, "id") or "",
                        name=_attr(step, "name") or "",
                        arguments=arguments if isinstance(arguments, dict) else {},
                    )
                )
            elif step_type == "text" and not result.text:
                raw_text = _attr(step, "text") or ""
                clean_text = re.sub(
                    r"<thought>.*?</thought>", "", raw_text, flags=re.DOTALL
                ).strip()
                if clean_text:
                    harvested_texts.append(clean_text)
            elif step_type == "model_output" and not result.text:
                clean_text = self._extract_model_output_text(step).strip()
                if clean_text:
                    harvested_texts.append(clean_text)

        if not result.text and harvested_texts:
            result.text = "".join(harvested_texts).strip()

        if not result.function_calls:
            self._finalise_pending(result, pending_args, pending_meta)

    @staticmethod
    def _finalise_pending(
        result: InteractionResult,
        pending_args: dict[int, str],
        pending_meta: dict[int, dict[str, str]],
    ) -> None:
        for index, meta in sorted(pending_meta.items()):
            name = meta.get("name")
            if not name:
                continue
            result.function_calls.append(
                FunctionCall(
                    id=meta.get("id") or f"call_{index}",
                    name=name,
                    arguments=_safe_json(pending_args.get(index, "")) or {},
                )
            )


def _safe_json(raw: str) -> dict | None:
    if not raw:
        return None
    try:
        parsed = json.loads(raw)
    except (ValueError, TypeError):
        return None
    return parsed if isinstance(parsed, dict) else None


gemini = GeminiClient()
