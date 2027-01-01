"""Conversation orchestration: model turn -> tools -> model turn.

This module is where the write-safety guarantee lives. `WRITE_TOOLS` are routed
to their *prepare* handler, which has no side effects, and the actual effect is
only reachable through `execute_confirmation` — called from an HTTP endpoint
that a human clicks. No amount of model confidence, and no instruction smuggled
into a film synopsis, can reach the execute path.
"""

from __future__ import annotations

import asyncio
import json
import logging
import time
import uuid
from collections.abc import AsyncIterator
from dataclasses import dataclass
from datetime import timedelta
from typing import Any, Literal

from sqlmodel import Session, col, func, select

from app import subtitles
from app.agent.confirmation_contract import (
    confirm_error,
    confirm_permanent_error,
    is_omnisub_error_retryable,
)
from app.agent.gemini import (
    HEALTHY_INTERACTION_STATUSES,
    InteractionResult,
    function_result_payload,
    gemini,
)
from app.agent.handlers import (
    EXECUTE_HANDLERS,
    PREPARE_HANDLERS,
    READ_HANDLERS,
    ToolContext,
    _admin_ops_exec_error,
    build_circuit_breaker_tool_result,
    build_maintenance_tool_result,
    format_circuit_breaker_message,
    format_maintenance_message,
)
from app.agent.prompt import build_system_instruction
from app.agent.tools import WRITE_TOOLS, get_tools_for_user, tool_names
from app.config import settings
from app.integrations.base import CircuitBreakerOpenError, ServiceMaintenanceError
from app.integrations.omnisub import OmnisubError
from app.models import (
    Conversation,
    Message,
    MessageRole,
    RateLimitEvent,
    Role,
    User,
    ensure_utc,
    utcnow,
)
from app.services.admin_ops import AdminOpsError

log = logging.getLogger(__name__)

# A well-behaved turn needs one to three tool rounds plus a final text round.
# The cap stops a pathological loop from burning quota; hitting it is a bug
# signal, not a normal outcome.
MAX_TOOL_ROUNDS = 6

CONFIRMATION_TTL = 600  # seconds

# Cap queued confirmation outcomes per conversation so repeated clicks without
# sending a chat message cannot grow the column or next-turn prompt unboundedly.
MAX_PENDING_CONFIRMATION_DELTAS = 10
MAX_DELTA_OUTCOME_CHARS = 240

# Cap mid-turn tool replay text and image re-attachment on failovers / stale retries.
MAX_TOOL_REPLAY_ENTRY_CHARS = 2000
MAX_TOOL_REPLAY_TOTAL_CHARS = 8000
MAX_RETRY_IMAGE_BYTES = 512 * 1024  # 512 KB
_TOOL_REPLAY_HEADER = "[Tool results from this turn]"
_TOOL_REPLAY_TRUNCATION_MARKER = "... [truncated]"
_RETRY_IMAGE_OMITTED_NOTICE = (
    "[Attached screenshot omitted on mid-turn retry; "
    "it was already inspected in round 0.]"
)

# Cap concurrent read-only tool calls per round so multi-tool turns run fast
# without stampeding upstream LAN integrations.
MAX_PARALLEL_READ_TOOLS = 4

# Read-only tools that may access ctx.session when a caller provides an
# explicit SQLModel Session (e.g. unit tests) must be serialized when
# ctx.session is active so one Session is never shared across concurrent
# coroutines. When ctx.session is None (normal streaming turns), each tool
# opens its own short-lived session via ctx.run_db(...) as needed and can
# run concurrently.
SHARED_SESSION_READ_TOOLS = frozenset(
    {
        "check_media",
        "get_my_requests",
        "get_playback_logs",
        "admin_get_server_health",
        "admin_get_escalations",
    }
)


@dataclass
class _StreamOutcome:
    result: InteractionResult | None = None
    error_code: str | None = None
    stale_retried: bool = False
    unhealthy_status: str | None = None
    user_input: str | list[dict] = ""


class PendingConfirmations:
    """Short-lived store for actions awaiting a user's click.

    Held in memory rather than the database: these are ephemeral by nature, a
    restart losing them costs the user one re-ask, and keeping them out of
    SQLite avoids write churn on every chat turn. Each entry is bound to the
    user who created it, so one user cannot confirm another's action.
    """

    def __init__(self) -> None:
        self._store: dict[str, dict[str, Any]] = {}

    def add(
        self,
        user_id: int,
        conversation_id: int,
        payload: dict,
        *,
        token: str | None = None,
    ) -> str:
        self._prune()
        token = token or uuid.uuid4().hex
        self._store[token] = {
            "user_id": user_id,
            "conversation_id": conversation_id,
            "payload": payload,
            "created": time.monotonic(),
        }
        return token

    def status(self, token: str, user_id: int) -> Literal["running", "idle", "expired"]:
        """Inspect a token's live in-memory state without claiming or modifying it."""
        self._prune()
        entry = self._store.get(token)
        if entry is None or entry["user_id"] != user_id:
            return "expired"
        if entry.get("running"):
            return "running"
        return "idle"

    def claim_with_status(
        self, token: str, user_id: int
    ) -> tuple[str, dict | None]:
        """Reserve an entry for execution, distinguishing running vs expired tokens.

        Returns one of:
        - ``("claimed", entry)``: token reserved for this call.
        - ``("in_progress", entry)``: token belongs to this user and is already
          executing in another in-flight request.
        - ``("expired", None)``: token is missing, expired, or belongs to a
          different user.
        """
        self._prune()
        entry = self._store.get(token)
        if entry is None or entry["user_id"] != user_id:
            return ("expired", None)
        if entry.get("running"):
            return ("in_progress", entry)
        entry["running"] = True
        return ("claimed", entry)

    def claim(self, token: str, user_id: int) -> dict | None:
        """Reserve an entry for execution without retiring it yet.

        The token is only spent once the action actually happened — see
        `consume` and `release`. Retiring it up front meant that any upstream
        failure (a Plex watchlist timeout, say) left the user looking at a live
        Confirm button whose every retry was guaranteed to answer "that
        confirmation has expired".

        `running` guards the other direction: a double-tap must not run the
        side effect twice while the first click is still in flight.
        """
        status, entry = self.claim_with_status(token, user_id)
        return entry if status == "claimed" else None

    def cancel(self, token: str, user_id: int) -> dict | None:
        """Retire a pending confirmation when the user explicitly cancels it."""
        self._prune()
        entry = self._store.get(token)
        if entry is None or entry["user_id"] != user_id or entry.get("running"):
            return None
        return self._store.pop(token, None)

    def consume(self, token: str) -> None:
        """Retire a token once its action has actually taken effect."""
        self._store.pop(token, None)

    def release(self, token: str) -> None:
        """Hand a token back after a failed attempt so a retry can work."""
        entry = self._store.get(token)
        if entry is not None:
            entry["running"] = False

    def revoke_conversation(self, conversation_id: int) -> int:
        """Retire all live confirmation tokens belonging to a conversation."""
        self._prune()
        to_remove = [
            key
            for key, entry in self._store.items()
            if entry.get("conversation_id") == conversation_id
        ]
        for key in to_remove:
            self._store.pop(key, None)
        return len(to_remove)

    def _prune(self) -> None:
        now = time.monotonic()
        expired = [
            key for key, entry in self._store.items()
            if not entry.get("running") and now - entry["created"] > CONFIRMATION_TTL
        ]
        for key in expired:
            self._store.pop(key, None)


pending = PendingConfirmations()


def check_rate_limit(session: Session, user: User) -> int | None:
    """Returns seconds to wait if the user is over their hourly allowance."""
    limit = settings.rate_limit_messages_per_hour
    if limit <= 0:
        return None

    window_start = utcnow() - timedelta(hours=1)
    used = session.exec(
        select(func.count())
        .select_from(RateLimitEvent)
        .where(
            RateLimitEvent.user_id == user.id,
            RateLimitEvent.created_at >= window_start,
        )
    ).one()

    if used >= limit:
        oldest = session.exec(
            select(RateLimitEvent)
            .where(
                RateLimitEvent.user_id == user.id,
                RateLimitEvent.created_at >= window_start,
            )
            .order_by(col(RateLimitEvent.created_at).asc())
            .limit(1)
        ).first()
        if oldest is not None:
            elapsed = (utcnow() - ensure_utc(oldest.created_at)).total_seconds()
            return max(1, int(3600 - elapsed))
        return 3600
    return None


def record_usage(session: Session, user: User, *, commit: bool = True) -> None:
    if settings.rate_limit_messages_per_hour <= 0:
        return
    session.add(RateLimitEvent(user_id=user.id or 0))
    if commit:
        session.commit()


async def _dispatch(ctx: ToolContext, name: str, arguments: dict) -> dict:
    """Run one tool call. Write tools go to their side-effect-free prepare step."""
    if name.startswith("admin_") and ctx.user.role != Role.ADMIN:
        log.warning("Non-admin user %s attempted admin tool %r", ctx.user.username, name)
        return {"error": "Admin privileges are required for this action."}

    if name in WRITE_TOOLS:
        handler = PREPARE_HANDLERS.get(name)
    else:
        handler = READ_HANDLERS.get(name)

    if handler is None:
        if name in tool_names(ctx.user):
            log.warning("Declared tool %r has no registered handler yet", name)
            return {"error": f"Tool {name} is not available yet."}
        log.warning("Model requested unknown tool %r", name)
        return {"error": f"No such tool: {name}"}

    try:
        return await handler(ctx, **arguments)
    except TypeError as exc:
        # The model produced arguments that don't fit the declaration.
        log.warning("Bad arguments for %s: %s", name, exc)
        return {"error": f"Invalid arguments for {name}: {exc}"}
    except ServiceMaintenanceError as exc:
        log.info("Tool %s skipped: %s in maintenance mode", name, exc.service)
        return build_maintenance_tool_result(exc.service, ctx.locale)
    except CircuitBreakerOpenError as exc:
        log.info(
            "Tool %s skipped: %s circuit breaker open (retry in %ds)",
            name,
            exc.service,
            exc.retry_after,
        )
        return build_circuit_breaker_tool_result(exc.service, exc.retry_after, ctx.locale)
    except Exception:  # a tool must not kill the turn
        log.exception("Tool %s failed", name)
        return {"error": f"{name} failed unexpectedly."}


def _normalize_call_args(value: Any) -> Any:
    """Normalize tool arguments so whitespace/casing jitter hits the duplicate guard."""
    if isinstance(value, str):
        return value.strip().lower()
    if isinstance(value, dict):
        return {
            str(k).strip().lower(): _normalize_call_args(v)
            for k, v in sorted(value.items(), key=lambda item: str(item[0]))
        }
    if isinstance(value, list):
        return [_normalize_call_args(v) for v in value]
    return value


def _decoded_base64_size(b64_data: str) -> int:
    """Return the decoded byte length of a base64 payload without decoding it."""
    compact = (b64_data or "").strip()
    if not compact:
        return 0
    if " " in compact or "\n" in compact or "\r" in compact or "\t" in compact:
        compact = "".join(compact.split())
    padding = 2 if compact.endswith("==") else (1 if compact.endswith("=") else 0)
    return max(0, (len(compact) * 3) // 4 - padding)


def _truncate_replay_text(text: str, limit: int) -> str:
    """Truncate replay text to at most ``limit`` characters with a clear marker."""
    if limit <= 0:
        return ""
    if len(text) <= limit:
        return text
    marker = _TOOL_REPLAY_TRUNCATION_MARKER
    if limit <= len(marker):
        return text[:limit]
    return text[: limit - len(marker)].rstrip() + marker


def _extract_tool_replay_line(item: Any) -> str:
    """Extract a compact ``<name>: <text>`` line from one ``function_result`` item."""
    if not isinstance(item, dict):
        return str(item)

    name = str(item.get("name") or item.get("type") or "tool").strip() or "tool"
    if "result" not in item:
        return f"{name}: {json.dumps(item, ensure_ascii=False, separators=(',', ':'))}"

    raw_result = item.get("result")
    text = ""
    if isinstance(raw_result, list):
        text_parts = [
            part["text"]
            for part in raw_result
            if isinstance(part, dict) and isinstance(part.get("text"), str)
        ]
        if text_parts:
            text = "\n".join(text_parts)
        elif raw_result:
            text = json.dumps(raw_result, ensure_ascii=False, separators=(",", ":"))
    elif isinstance(raw_result, str):
        text = raw_result
    elif raw_result is not None:
        text = json.dumps(raw_result, ensure_ascii=False, separators=(",", ":"))

    return f"{name}: {text}"


def _format_tool_results_for_replay(
    items: list[dict],
    *,
    max_entry_chars: int = MAX_TOOL_REPLAY_ENTRY_CHARS,
    max_total_chars: int = MAX_TOOL_REPLAY_TOTAL_CHARS,
) -> str:
    """Format accumulated ``function_result`` items compactly within character caps.

    Unwraps ``result[0]["text"]`` directly so pre-serialized JSON is not
    double-encoded, drops wrapper keys (``type``, ``call_id``, ``result``),
    truncates oversized entries, and preserves the newest tool results first
    when enforcing ``max_total_chars``.
    """
    header = _TOOL_REPLAY_HEADER
    if max_total_chars <= len(header):
        return header[: max(0, max_total_chars)]
    if not items:
        return header

    remaining = max_total_chars - len(header)
    kept_reversed: list[str] = []

    for item in reversed(items):
        line = _truncate_replay_text(_extract_tool_replay_line(item), max_entry_chars)
        needed = 1 + len(line)  # leading newline + entry
        if needed <= remaining:
            kept_reversed.append(line)
            remaining -= needed
        elif not kept_reversed:
            # Always retain at least a truncated version of the newest entry.
            if remaining > 1:
                clipped = _truncate_replay_text(line, remaining - 1)
                if clipped:
                    kept_reversed.append(clipped)
                    remaining -= 1 + len(clipped)
            break
        else:
            break

    omitted_count = len(items) - len(kept_reversed)
    lines = [header]
    if omitted_count > 0:
        noun = "result" if omitted_count == 1 else "results"
        omission_note = f"[... {omitted_count} earlier tool {noun} omitted]"
        if 1 + len(omission_note) <= remaining:
            lines.append(omission_note)
    lines.extend(reversed(kept_reversed))
    return "\n".join(lines)


def _append_user_parts(steps: list[dict], parts: list[dict]) -> None:
    """Append content parts to the trailing ``user_input`` step or start a new one."""
    if not parts:
        return
    if steps and steps[-1]["type"] == "user_input":
        steps[-1]["content"].extend(parts)
    else:
        steps.append({"type": "user_input", "content": list(parts)})


def _build_stale_retry_input(
    session: Session,
    conversation_id: int | None,
    current_input: str | list[dict],
    *,
    exclude_message_id: int | None = None,
    fallback_prompt: str | None = None,
    image: dict[str, str] | None = None,
    image_notice: str | None = None,
) -> list[dict]:
    """Rebuild May 2026 ``steps`` (user_input / model_output) from up to 12 DB messages.

    Shared by both ``stale_interaction`` retries and model-failover context rebuilds.
    """
    steps: list[dict] = []
    if conversation_id:
        stmt = select(Message).where(Message.conversation_id == conversation_id)
        if exclude_message_id is not None:
            stmt = stmt.where(Message.id != exclude_message_id)
        stmt = stmt.order_by(col(Message.id).desc()).limit(12)
        rows = list(session.exec(stmt).all())

        for msg in reversed(rows):
            content = (msg.content or "").strip()
            if not content:
                continue
            step_type = "user_input" if msg.role == MessageRole.USER else "model_output"
            part = {"type": "text", "text": content[:2000]}
            if steps and steps[-1]["type"] == step_type:
                steps[-1]["content"].append(part)
            else:
                steps.append({"type": step_type, "content": [part]})

    if fallback_prompt:
        _append_user_parts(steps, [{"type": "text", "text": fallback_prompt}])

    if image:
        _append_user_parts(
            steps,
            [
                {
                    "type": "image",
                    "data": image["data"],
                    "mime_type": image["mime_type"],
                }
            ],
        )
    elif image_notice:
        _append_user_parts(steps, [{"type": "text", "text": image_notice}])

    if isinstance(current_input, str):
        _append_user_parts(steps, [{"type": "text", "text": current_input}])
    elif isinstance(current_input, list):
        has_user_steps = any(
            isinstance(item, dict) and item.get("type") == "user_input"
            for item in current_input
        )
        if has_user_steps:
            for item in current_input:
                if not isinstance(item, dict):
                    continue
                if item.get("type") == "user_input" and isinstance(
                    item.get("content"), list
                ):
                    _append_user_parts(steps, list(item["content"]))
                else:
                    steps.append(dict(item))
        else:
            summary = _format_tool_results_for_replay(current_input)
            _append_user_parts(steps, [{"type": "text", "text": summary}])

    return steps


def _has_synced_history(
    session: Session,
    conversation_id: int | None,
    *,
    exclude_message_id: int | None = None,
) -> bool:
    """Return True when DB history contains prior user turns or confirmation cards."""
    if not conversation_id:
        return False
    stmt = select(Message).where(Message.conversation_id == conversation_id)
    if exclude_message_id is not None:
        stmt = stmt.where(Message.id != exclude_message_id)
    rows = session.exec(stmt.order_by(col(Message.id).desc()).limit(12)).all()
    return any(
        msg.role == MessageRole.USER or msg.confirmations_json is not None
        for msg in rows
    )


def _confirmation_fallback_text(locale: str, button_label: str | None) -> str:
    if button_label:
        return (
            f"Ετοίμασα το αίτημα παρακάτω — πάτα «{button_label}» στην κάρτα για να προχωρήσει."
            if locale == "el"
            else f'I\'ve prepared this below — tap "{button_label}" on the card to proceed.'
        )
    return (
        "Ετοίμασα την ενέργεια παρακάτω — πάτα το κουμπί στην κάρτα για να προχωρήσει."
        if locale == "el"
        else "I've prepared this below — tap the action button on the card to proceed."
    )


def load_pending_confirmation_deltas(conversation: Conversation) -> list[dict[str, str]]:
    """Return queued confirmation/cancellation outcome records for a conversation."""
    raw = conversation.pending_deltas_json
    if not raw:
        return []
    try:
        parsed = json.loads(raw)
    except (ValueError, TypeError):
        return []
    if not isinstance(parsed, list):
        return []
    deltas: list[dict[str, str]] = []
    for item in parsed:
        if not isinstance(item, dict):
            continue
        delta_id = str(item.get("id") or "").strip()
        status_val = str(item.get("status") or "").strip()
        outcome_val = str(item.get("outcome") or "").strip()
        kind_val = str(item.get("kind") or "").strip()
        if not status_val and not outcome_val:
            continue
        entry: dict[str, str] = {"status": status_val or "resolved"}
        if delta_id:
            entry["id"] = delta_id
        if kind_val:
            entry["kind"] = kind_val
        if outcome_val:
            entry["outcome"] = outcome_val[:MAX_DELTA_OUTCOME_CHARS]
        deltas.append(entry)
    return deltas[-MAX_PENDING_CONFIRMATION_DELTAS:]


def append_confirmation_delta(
    conversation: Conversation,
    *,
    status: str,
    outcome: str | None,
    kind: str | None = None,
) -> str:
    """Append a compact, bounded confirmation outcome delta to the conversation."""
    deltas = load_pending_confirmation_deltas(conversation)
    delta_id = uuid.uuid4().hex
    entry: dict[str, str] = {
        "id": delta_id,
        "status": status.strip() or "resolved",
    }
    if kind and kind.strip():
        entry["kind"] = kind.strip()
    clean_outcome = (outcome or "").strip()
    if clean_outcome:
        entry["outcome"] = clean_outcome[:MAX_DELTA_OUTCOME_CHARS]
    deltas.append(entry)
    deltas = deltas[-MAX_PENDING_CONFIRMATION_DELTAS:]
    conversation.pending_deltas_json = json.dumps(
        deltas, ensure_ascii=False, separators=(",", ":")
    )
    return delta_id


def clear_pending_confirmation_deltas(
    conversation: Conversation,
    consumed_ids: set[str] | list[str] | tuple[str, ...] | None = None,
    *,
    drop_unidentified: bool = False,
) -> None:
    """Remove consumed confirmation deltas, preserving any added concurrently."""
    if consumed_ids is None:
        conversation.pending_deltas_json = None
        return
    consumed = set(consumed_ids)
    if not consumed and not drop_unidentified:
        return
    remaining = [
        item
        for item in load_pending_confirmation_deltas(conversation)
        if ((item_id := item.get("id")) and item_id not in consumed)
        or (not item.get("id") and not drop_unidentified)
    ]
    remaining = remaining[-MAX_PENDING_CONFIRMATION_DELTAS:]
    conversation.pending_deltas_json = (
        json.dumps(remaining, ensure_ascii=False, separators=(",", ":"))
        if remaining
        else None
    )


def _clear_interaction_state(conversation: Conversation) -> None:
    """Atomically clear Gemini interaction ID and its owning model."""
    conversation.gemini_interaction_id = None
    conversation.gemini_interaction_model = None


def format_confirmation_deltas(deltas: list[dict[str, str]]) -> str:
    """Format queued confirmation outcomes as a concise context block."""
    if not deltas:
        return ""
    lines = ["[Recent Confirmation Outcomes]"]
    for item in deltas:
        status_val = item.get("status") or "resolved"
        kind_val = item.get("kind")
        outcome_val = item.get("outcome")
        header = f"{status_val} ({kind_val})" if kind_val else status_val
        if outcome_val:
            lines.append(f"- {header}: {outcome_val}")
        else:
            lines.append(f"- {header}")
    return "\n".join(lines)


async def run_turn(
    ctx: ToolContext,
    conversation: Conversation | None,
    user_input: str,
    *,
    persist_user_message: bool = True,
    record_rate_limit: bool = False,
    model_context: str | None = None,
    context_label: str | None = None,
    image: dict[str, str] | None = None,
) -> AsyncIterator[dict]:
    """Drive one user turn to completion, yielding SSE-shaped events."""
    if conversation is None:
        conversation = Conversation(user_id=ctx.user.id or 0)
    tools = get_tools_for_user(ctx.user)
    active_model = conversation.gemini_interaction_model or (
        gemini.models[0] if gemini.models else None
    )
    system_instruction = build_system_instruction(
        ctx.user,
        active_tools={tool["name"] for tool in tools},
        google_search_enabled=gemini.is_google_search_enabled(active_model),
    )

    clean_user_text = (user_input or "").strip()
    if not clean_user_text and image:
        persisted_content = (
            "[Επισυναπτόμενο στιγμιότυπο]"
            if ctx.locale == "el"
            else "[Attached screenshot]"
        )
    else:
        persisted_content = user_input

    prev_pending_user_message = ctx.pending_user_message
    ctx.pending_user_message = persisted_content if persist_user_message else None

    user_msg_created_at = utcnow()
    persisted_user_msg_id: int | None = None
    conversation_committed = conversation.id is not None
    user_msg_added = False
    rate_limit_added = False

    def _persist_conversation(s: Session) -> None:
        if conversation.id is None or s is ctx.session:
            s.add(conversation)
        else:
            s.merge(conversation)

    async def _persist_cleared_interaction_state() -> None:
        if not (conversation_committed and conversation.id is not None):
            return
        try:
            def _clear(s: Session) -> None:
                db_conv = s.get(Conversation, conversation.id)
                if db_conv is not None:
                    _clear_interaction_state(db_conv)
                    s.add(db_conv)
                    s.commit()

            await ctx.run_db(_clear)
        except Exception:
            log.warning(
                "Failed to persist cleared interaction state for conversation %s",
                conversation.id,
                exc_info=True,
            )

    def _materialize_turn_state(
        s: Session, *, commit: bool = False, include_rate_limit: bool = False
    ) -> None:
        nonlocal persisted_user_msg_id, conversation_committed, user_msg_added, rate_limit_added
        if conversation.id is None:
            if persist_user_message and conversation.title == "New conversation":
                conversation.title = persisted_content[:60]
            s.add(conversation)
            s.flush()
            ctx.conversation_id = conversation.id
        elif persist_user_message and conversation.title == "New conversation":
            conversation.title = persisted_content[:60]
            _persist_conversation(s)

        if persist_user_message and not user_msg_added:
            user_msg = Message(
                conversation_id=conversation.id or 0,
                role=MessageRole.USER,
                content=persisted_content,
                created_at=user_msg_created_at,
            )
            s.add(user_msg)
            s.flush()
            persisted_user_msg_id = user_msg.id
            user_msg_added = True
            ctx.pending_user_message = None

        if include_rate_limit and record_rate_limit and not rate_limit_added:
            record_usage(s, ctx.user, commit=False)
            rate_limit_added = True

        if commit:
            conversation.updated_at = utcnow()
            _persist_conversation(s)
            s.commit()
            conversation_committed = True

    prompt_text = clean_user_text or (
        "Δες το επισυναπτόμενο στιγμιότυπο."
        if ctx.locale == "el"
        else "Please inspect the attached screenshot."
    )
    if model_context:
        if context_label:
            prompt_text = f"{prompt_text}\n\n[{context_label}]\n{model_context}"
        elif model_context.lstrip().startswith("["):
            prompt_text = f"{prompt_text}\n\n{model_context}"
        else:
            prompt_text = f"{prompt_text}\n\n[Additional Context]\n{model_context}"

    def _build_user_input(text: str) -> str | list[dict]:
        if image:
            return [
                {
                    "type": "user_input",
                    "content": [
                        {"type": "text", "text": text},
                        {
                            "type": "image",
                            "data": image["data"],
                            "mime_type": image["mime_type"],
                        },
                    ],
                }
            ]
        return text

    base_input = _build_user_input(prompt_text)

    pending_deltas = load_pending_confirmation_deltas(conversation)
    consumed_delta_ids: set[str] = {
        delta_id for item in pending_deltas if (delta_id := item.get("id"))
    }
    consumed_unidentified_deltas = any(not item.get("id") for item in pending_deltas)
    if conversation.gemini_interaction_id and pending_deltas:
        delta_block = format_confirmation_deltas(pending_deltas)
        current_input: str | list[dict] = _build_user_input(
            f"{delta_block}\n\n{prompt_text}"
        )
    else:
        current_input = base_input

    # When interaction state was reset (e.g. after a mid-turn abort or stale
    # interaction), replay recent DB history including confirmation outcomes.
    if not conversation.gemini_interaction_id and conversation.id:
        def _maybe_load_replay_input(s: Session) -> str | list[dict] | None:
            if _has_synced_history(
                s, conversation.id, exclude_message_id=persisted_user_msg_id
            ):
                return _build_stale_retry_input(
                    s,
                    conversation.id,
                    base_input,
                    exclude_message_id=persisted_user_msg_id,
                )
            return None

        replayed_input = await ctx.run_db(_maybe_load_replay_input)
        if replayed_input is not None:
            current_input = replayed_input

    collected_text: list[str] = []
    collected_widgets: list[dict] = []
    seen_widget_keys: set[tuple[str | None, str | None, str]] = set()
    collected_options: list[str | dict[str, Any]] = []
    seen_options: set[str] = set()
    confirmations_summary: list[dict[str, Any]] = []
    prepared_confirmations: list[dict[str, Any]] = []
    tool_trace: list[dict] = []
    turn_tool_results: list[dict] = []
    seen_calls: set[tuple[str, str]] = set()
    confirmation_emitted = False
    last_confirm_button_label: str | None = None
    stale_retried = False
    hit_round_cap = False
    awaiting_function_results = False
    turn_finished = False

    round_index = 0

    async def _build_fallback_input() -> list[dict]:
        def _build(s: Session) -> list[dict]:
            if round_index == 0:
                # Seed with the bare prompt: queued confirmation deltas are already
                # in the DB transcript this rebuilds from.
                return _build_stale_retry_input(
                    s,
                    conversation.id,
                    base_input,
                    exclude_message_id=persisted_user_msg_id,
                )
            retry_image = image
            retry_image_notice: str | None = None
            if (
                image is not None
                and _decoded_base64_size(image.get("data", "")) > MAX_RETRY_IMAGE_BYTES
            ):
                retry_image = None
                retry_image_notice = _RETRY_IMAGE_OMITTED_NOTICE
            return _build_stale_retry_input(
                s,
                conversation.id,
                turn_tool_results or current_input,
                exclude_message_id=None,
                fallback_prompt=(
                    prompt_text
                    if (persisted_user_msg_id is None or not conversation.id)
                    else None
                ),
                image=retry_image,
                image_notice=retry_image_notice,
            )

        return await ctx.run_db(_build)

    async def _stream_with_stale_retry(
        *,
        user_input: str | list[dict],
        stream_tools: list[dict] | None,
        allow_stale_retry: bool,
        outcome: _StreamOutcome,
        is_wrap_up: bool = False,
    ) -> AsyncIterator[dict[str, Any]]:
        stream_input: str | list[dict] = user_input
        outcome.user_input = stream_input
        local_stale_retried = False

        while True:
            result: InteractionResult | None = None
            retry_stale = False
            error_code: str | None = None

            async for event in gemini.stream(
                user_input=stream_input,
                system_instruction=system_instruction,
                tools=stream_tools,
                previous_interaction_id=conversation.gemini_interaction_id,
                previous_interaction_model=conversation.gemini_interaction_model,
                fallback_input_builder=_build_fallback_input,
            ):
                if event.kind == "text":
                    collected_text.append(event.text)
                    yield {"type": "text", "text": event.text}
                elif event.kind == "thinking":
                    yield {"type": "thinking"}
                elif event.kind == "error":
                    if (
                        event.text == "stale_interaction"
                        and conversation.gemini_interaction_id
                        and allow_stale_retry
                        and not local_stale_retried
                    ):
                        local_stale_retried = True
                        outcome.stale_retried = True
                        retry_stale = True
                        if is_wrap_up:
                            log.info(
                                "Clearing stale interaction_id %s for conversation %s during wrap-up and retrying from DB transcript",
                                conversation.gemini_interaction_id,
                                conversation.id,
                            )
                        else:
                            log.info(
                                "Clearing stale interaction_id %s for conversation %s and retrying from DB transcript",
                                conversation.gemini_interaction_id,
                                conversation.id,
                            )
                        _clear_interaction_state(conversation)
                        await _persist_cleared_interaction_state()
                        stream_input = await _build_fallback_input()
                        outcome.user_input = stream_input
                        break
                    error_code = event.text
                    result = None
                    break
                elif event.kind == "complete":
                    result = event.result

            if retry_stale:
                continue

            if error_code is not None:
                outcome.error_code = error_code
                outcome.result = None
                return

            if result is not None and result.status not in HEALTHY_INTERACTION_STATUSES:
                if is_wrap_up:
                    log.warning(
                        "Gemini returned non-healthy wrap-up completion status %r for conversation %s",
                        result.status,
                        conversation.id,
                    )
                else:
                    log.warning(
                        "Gemini returned non-healthy completion status %r for conversation %s",
                        result.status,
                        conversation.id,
                    )
                outcome.unhealthy_status = result.status
                outcome.result = None
                return

            outcome.result = result
            return

    try:
        while round_index < MAX_TOOL_ROUNDS:
            round_tools = None if confirmation_emitted else tools
            outcome = _StreamOutcome(user_input=current_input)
            async for sse_event in _stream_with_stale_retry(
                user_input=current_input,
                stream_tools=round_tools,
                allow_stale_retry=not stale_retried,
                outcome=outcome,
            ):
                yield sse_event

            if outcome.stale_retried:
                stale_retried = True
                current_input = outcome.user_input

            synthesis_failed = False
            if outcome.error_code is not None:
                if confirmation_emitted:
                    # A confirmation was prepared during tool rounds: finish
                    # the turn normally so the card is persisted with the
                    # fallback "tap the button" text, committed, and then
                    # activated and streamed instead of erroring.
                    log.warning(
                        "Post-confirmation synthesis failed (%s) for conversation %s; keeping the confirmation",
                        outcome.error_code,
                        conversation.id,
                    )
                    _clear_interaction_state(conversation)
                    synthesis_failed = True
                else:
                    err_code = (
                        "assistant_error"
                        if outcome.error_code == "stale_interaction"
                        else outcome.error_code
                    )
                    if ctx.session is not None:
                        ctx.session.rollback()
                    turn_finished = True
                    yield {"type": "error", "code": err_code}
                    return

            result = outcome.result

            if result is None and confirmation_emitted:
                _clear_interaction_state(conversation)
                synthesis_failed = True

            if synthesis_failed:
                awaiting_function_results = False
                break

            if result is None:
                if ctx.session is not None:
                    ctx.session.rollback()
                turn_finished = True
                yield {"type": "error", "code": "assistant_error"}
                return

            if confirmation_emitted:
                awaiting_function_results = False
                if result.needs_tools:
                    log.warning(
                        "Model requested tools during post-confirmation synthesis; ending turn cleanly"
                    )
                    _clear_interaction_state(conversation)
                elif result.interaction_id:
                    conversation.gemini_interaction_id = result.interaction_id
                    conversation.gemini_interaction_model = result.model
                else:
                    _clear_interaction_state(conversation)
                break

            if result.interaction_id:
                conversation.gemini_interaction_id = result.interaction_id
                conversation.gemini_interaction_model = result.model

            if not result.needs_tools:
                awaiting_function_results = False
                break

            awaiting_function_results = True
            calls = result.function_calls
            call_outputs: list[dict | None] = [None] * len(calls)
            parallel_indices: list[int] = []
            serial_indices: list[int] = []

            for idx, call in enumerate(calls):
                yield {"type": "tool", "name": call.name, "status": "running"}
                normalized_args = _normalize_call_args(call.arguments or {})
                call_key = (
                    call.name,
                    json.dumps(normalized_args, sort_keys=True, ensure_ascii=False),
                )
                if call_key in seen_calls:
                    call_outputs[idx] = {
                        "error": (
                            "This exact tool call was already run in this turn. "
                            "Use the previous result and reply directly to the user now."
                        )
                    }
                else:
                    seen_calls.add(call_key)
                    needs_serial = call.name in WRITE_TOOLS or (
                        ctx.session is not None
                        and call.name in SHARED_SESSION_READ_TOOLS
                    )
                    if needs_serial:
                        serial_indices.append(idx)
                    else:
                        parallel_indices.append(idx)

            # Read-only tools run concurrently (bounded by MAX_PARALLEL_READ_TOOLS)
            # when ctx.session is None (or when they never touch ctx.session);
            # shared-session reads with an active ctx.session and all
            # WRITE_TOOLS run serially afterwards.
            if len(parallel_indices) > 1:
                sem = asyncio.Semaphore(MAX_PARALLEL_READ_TOOLS)

                async def _bounded_dispatch(call_idx: int) -> dict:
                    async with sem:
                        return await _dispatch(
                            ctx, calls[call_idx].name, calls[call_idx].arguments
                        )

                gathered = await asyncio.gather(
                    *(_bounded_dispatch(idx) for idx in parallel_indices)
                )
                for idx, res in zip(parallel_indices, gathered, strict=True):
                    call_outputs[idx] = res
            elif len(parallel_indices) == 1:
                idx = parallel_indices[0]
                call_outputs[idx] = await _dispatch(
                    ctx, calls[idx].name, calls[idx].arguments
                )

            for idx in serial_indices:
                call_outputs[idx] = await _dispatch(
                    ctx, calls[idx].name, calls[idx].arguments
                )

            outputs: list[dict] = []
            for idx, call in enumerate(calls):
                output = call_outputs[idx] or {"error": f"{call.name} failed unexpectedly."}
                tool_trace.append({"name": call.name, "arguments": call.arguments})

                if isinstance((raw_widgets := output.pop("_widgets", None)), list):
                    for widget in raw_widgets:
                        if not isinstance(widget, dict):
                            continue
                        w_key = (
                            widget.get("kind"),
                            widget.get("title"),
                            json.dumps(widget, sort_keys=True, ensure_ascii=False),
                        )
                        if w_key in seen_widget_keys:
                            continue
                        seen_widget_keys.add(w_key)
                        collected_widgets.append(widget)
                        yield {"type": "widget", "widget": widget}

                if isinstance((raw_options := output.pop("_options", None)), list):
                    for opt in raw_options:
                        if isinstance(opt, str):
                            clean_label = opt.strip()
                            dedup_key = clean_label.lower()
                            if clean_label and dedup_key not in seen_options:
                                seen_options.add(dedup_key)
                                collected_options.append(clean_label)
                        elif isinstance(opt, dict):
                            raw_label = opt.get("label")
                            if not isinstance(raw_label, str):
                                continue
                            clean_label = raw_label.strip()
                            dedup_key = clean_label.lower()
                            if clean_label and dedup_key not in seen_options:
                                seen_options.add(dedup_key)
                                normalized_opt = dict(opt)
                                normalized_opt["label"] = clean_label
                                if isinstance(normalized_opt.get("prompt"), str):
                                    normalized_opt["prompt"] = normalized_opt["prompt"].strip()
                                collected_options.append(normalized_opt)

                # A prepared write becomes a card the user must click. Defer
                # token activation and SSE emission until after post-confirmation
                # synthesis finishes and the assistant message commits.
                if confirmation := output.pop("confirmation", None):
                    confirmation_emitted = True
                    if isinstance(output.get("confirm_button_label"), str):
                        last_confirm_button_label = output["confirm_button_label"]
                    token = uuid.uuid4().hex
                    public_payload = _public_confirmation(confirmation)
                    prepared_confirmations.append(
                        {
                            "token": token,
                            "confirmation": confirmation,
                            "kind": confirmation["kind"],
                            "payload": public_payload,
                        }
                    )
                    confirmations_summary.append(
                        {
                            "token": token,
                            "kind": confirmation["kind"],
                            "payload": public_payload,
                            "state": "pending",
                        }
                    )

                yield {"type": "tool", "name": call.name, "status": "done"}
                result_item = function_result_payload(call, output)
                outputs.append(result_item)
                turn_tool_results.append(result_item)

            current_input = outputs
            round_index += 1
        else:
            hit_round_cap = True
            # Give the model one final tool-less turn to synthesize an answer from
            # the tool results already gathered instead of throwing them away.
            wrap_outcome = _StreamOutcome(user_input=current_input)
            async for sse_event in _stream_with_stale_retry(
                user_input=current_input,
                stream_tools=None,
                allow_stale_retry=True,
                outcome=wrap_outcome,
                is_wrap_up=True,
            ):
                yield sse_event

            awaiting_function_results = False
            if wrap_outcome.error_code is not None:
                _clear_interaction_state(conversation)
                wrap_result = None
            elif wrap_outcome.unhealthy_status is not None:
                if confirmation_emitted:
                    _clear_interaction_state(conversation)
                    wrap_result = None
                else:
                    if ctx.session is not None:
                        ctx.session.rollback()
                    turn_finished = True
                    yield {"type": "error", "code": "assistant_error"}
                    return
            else:
                wrap_result = wrap_outcome.result

            if (
                wrap_result is not None
                and not wrap_result.needs_tools
                and wrap_result.interaction_id
            ):
                conversation.gemini_interaction_id = wrap_result.interaction_id
                conversation.gemini_interaction_model = wrap_result.model
            else:
                _clear_interaction_state(conversation)

            if (
                wrap_result is None
                or wrap_result.needs_tools
                or not "".join(collected_text).strip()
            ):
                log.warning(
                    "Tool loop hit its cap for user %s after %d rounds",
                    ctx.user.username,
                    MAX_TOOL_ROUNDS,
                )
                if confirmation_emitted:
                    fallback = _confirmation_fallback_text(
                        ctx.locale, last_confirm_button_label
                    )
                else:
                    fallback = (
                        "Κοίταξα μερικά πράγματα αλλά δεν κατέληξα σε καθαρή απάντηση. "
                        "Θέλεις να το προωθήσω στον ιδιοκτήτη;"
                        if ctx.locale == "el"
                        else (
                            "I checked a few things but couldn't get to a clear answer. "
                            "Would you like me to pass this to the owner?"
                        )
                    )
                collected_text.append(fallback)
                yield {"type": "text", "text": fallback}

        if not hit_round_cap and confirmation_emitted and not "".join(collected_text).strip():
            fallback = _confirmation_fallback_text(ctx.locale, last_confirm_button_label)
            collected_text.append(fallback)
            yield {"type": "text", "text": fallback}

        emitted_options = collected_options if (collected_options and not confirmation_emitted) else []
        if emitted_options:
            yield {"type": "options", "options": emitted_options}

        text = "".join(collected_text).strip()
        if not (text or collected_widgets or confirmations_summary or emitted_options):
            log.warning(
                "Model returned an empty turn for user %s (conversation %s)",
                ctx.user.username,
                conversation.id,
            )
            fallback = (
                "Δεν κατάφερα να ετοιμάσω απάντηση αυτή τη στιγμή. Δοκίμασε ξανά."
                if ctx.locale == "el"
                else "I couldn't produce a reply just now. Please try again."
            )
            collected_text.append(fallback)
            text = fallback
            yield {"type": "text", "text": fallback}

        def _persist_turn_completion(s: Session) -> None:
            _materialize_turn_state(s, commit=False, include_rate_limit=True)

            if text or collected_widgets or confirmations_summary or emitted_options:
                s.add(
                    Message(
                        conversation_id=conversation.id or 0,
                        role=MessageRole.ASSISTANT,
                        content=text,
                        tool_calls_json=json.dumps(tool_trace, ensure_ascii=False)
                        if tool_trace
                        else None,
                        widgets_json=json.dumps(collected_widgets, ensure_ascii=False)
                        if collected_widgets
                        else None,
                        options_json=json.dumps(emitted_options, ensure_ascii=False)
                        if emitted_options
                        else None,
                        confirmations_json=json.dumps(
                            confirmations_summary, ensure_ascii=False
                        )
                        if confirmations_summary
                        else None,
                    )
                )

            if conversation_committed and conversation.id is not None:
                if s is ctx.session:
                    with s.no_autoflush:
                        s.refresh(conversation, attribute_names=["pending_deltas_json"])
                else:
                    db_conv = s.get(Conversation, conversation.id)
                    if db_conv is not None:
                        conversation.pending_deltas_json = db_conv.pending_deltas_json
            clear_pending_confirmation_deltas(
                conversation,
                consumed_delta_ids,
                drop_unidentified=consumed_unidentified_deltas,
            )
            conversation.updated_at = utcnow()
            _persist_conversation(s)
            s.commit()

        await ctx.run_db(_persist_turn_completion)
        conversation_committed = True
        turn_finished = True

        for item in prepared_confirmations:
            pending.add(
                ctx.user.id or 0,
                conversation.id or 0,
                item["confirmation"],
                token=item["token"],
            )
        for item in prepared_confirmations:
            yield {
                "type": "confirmation",
                "token": item["token"],
                "kind": item["kind"],
                "payload": item["payload"],
            }

        yield {"type": "done", "conversation_id": conversation.id}
    finally:
        ctx.pending_user_message = prev_pending_user_message
        if (
            not turn_finished
            and awaiting_function_results
            and conversation.gemini_interaction_id
            and conversation_committed
        ):
            log.info(
                "Turn aborted while paused in requires_action; clearing interaction_id %s for conversation %s",
                conversation.gemini_interaction_id,
                conversation.id,
            )
            _clear_interaction_state(conversation)
            await asyncio.shield(_persist_cleared_interaction_state())
        elif not turn_finished and not conversation_committed:
            if ctx.session is not None:
                try:
                    ctx.session.rollback()
                except Exception:
                    pass


def _public_confirmation(confirmation: dict) -> dict:
    """Trim a confirmation to what the browser needs to render the card."""
    kind = confirmation["kind"]
    if kind == "request_media":
        return {
            "candidates": confirmation.get("candidates", []),
            "quota_warning": confirmation.get("quota_warning"),
        }
    if kind == "remove_from_watchlist":
        return {
            "remove": {
                "title": confirmation.get("title"),
                "year": confirmation.get("year"),
                "media_type": confirmation.get("media_type"),
                "rating_key": confirmation.get("rating_key"),
                "thumb": confirmation.get("thumb"),
            }
        }
    if kind == "rescue_leaving_soon":
        return {
            "rescue": {
                "title": confirmation.get("title"),
                "year": confirmation.get("year"),
                "media_type": confirmation.get("media_type"),
                "days_left": confirmation.get("days_left"),
                "poster": confirmation.get("poster"),
                "media_server_id": confirmation.get("media_server_id"),
                "collection_id": confirmation.get("collection_id"),
            }
        }
    if kind == "request_subtitles":
        item = confirmation.get("item") or {}
        return {
            "subtitle": {
                "title": item.get("title"),
                "year": item.get("year"),
                "media_type": item.get("media_type"),
                "poster": item.get("poster"),
                "season": confirmation.get("season"),
                "episodes": confirmation.get("episodes"),
                "language": confirmation.get("language"),
                "skipped": confirmation.get("skipped") or {},
                "retranslate": bool(confirmation.get("retranslate")),
                "whole_show": bool(confirmation.get("whole_show")),
                "seasons": confirmation.get("seasons") or [],
                "total": confirmation.get("total"),
                "redo": confirmation.get("redo") or 0,
                "gaps": confirmation.get("gaps") or 0,
                "replaces_other": confirmation.get("replaces_other") or 0,
                "beside_embedded": confirmation.get("beside_embedded") or 0,
            }
        }
    if kind == "fix_subtitle_timing":
        item = confirmation.get("item") or {}
        return {
            "timing": {
                "title": item.get("title"),
                "year": item.get("year"),
                "media_type": item.get("media_type"),
                "poster": item.get("poster"),
                "season": confirmation.get("season"),
                "episode": confirmation.get("episode"),
                "direction": confirmation.get("direction"),
                "amount_ms": confirmation.get("amount_ms"),
            }
        }
    if kind == "download_media":
        return {
            "download": {
                "title": confirmation.get("title"),
                "year": confirmation.get("year"),
                "media_type": confirmation.get("media_type"),
                "season": confirmation.get("season"),
                "episode": confirmation.get("episode"),
                "in_library": bool(confirmation.get("in_library")),
            }
        }
    if kind == "contact_owner":
        diagnostics = confirmation.get("diagnostics") or {}
        sessions = diagnostics.get("sessions") or []
        first_session = sessions[0] if sessions else None
        active_stream = None
        if first_session:
            active_stream = {
                "title": first_session.get("title"),
                "player": first_session.get("player") or first_session.get("product"),
                "is_transcoding": bool((first_session.get("diagnosis") or {}).get("is_transcoding")),
            }
        return {
            "summary": confirmation.get("summary"),
            "severity": confirmation.get("severity"),
            "session_count": len(sessions),
            "active_stream": active_stream,
        }
    if kind == "admin_review_pulsarr_approval":
        return {
            "approval": {
                "request_id": confirmation.get("request_id"),
                "decision": confirmation.get("decision"),
                "title": confirmation.get("title"),
                "media_type": confirmation.get("media_type"),
                "requester": confirmation.get("requester"),
                "notes": confirmation.get("notes"),
            }
        }
    if kind == "admin_fix_stuck_download":
        return {
            "remediation": {
                "title": confirmation.get("title"),
                "action": confirmation.get("action"),
                "media_type": confirmation.get("media_type"),
                "reason": confirmation.get("reason"),
                "queue_id": confirmation.get("queue_id"),
                "torrent_hash": confirmation.get("torrent_hash"),
            }
        }
    if kind == "admin_reply_escalation":
        return {
            "escalation": {
                "escalation_id": confirmation.get("escalation_id"),
                "user": confirmation.get("user"),
                "summary": confirmation.get("summary"),
                "status": confirmation.get("status"),
                "reply": confirmation.get("reply"),
            }
        }
    if kind == "admin_invite_plex_user":
        return {
            "invite": {
                "identifier": confirmation.get("identifier"),
                "email": confirmation.get("email"),
                "send_plex_invite": bool(confirmation.get("send_plex_invite", True)),
                "send_welcome_email": bool(confirmation.get("send_welcome_email", True)),
                "libraries": confirmation.get("libraries") or [],
                "locale": confirmation.get("locale"),
            }
        }
    if kind == "admin_revert_subtitle_timing":
        return {
            "revert": {
                "audit_id": confirmation.get("audit_id"),
                "title": confirmation.get("title"),
                "media_type": confirmation.get("media_type"),
                "season": confirmation.get("season"),
                "episode": confirmation.get("episode"),
                "offset_ms": confirmation.get("offset_ms"),
                "user": confirmation.get("user"),
            }
        }
    return {}


async def execute_confirmation(
    ctx: ToolContext,
    token: str,
    choice: dict | None,
) -> dict:
    """Carry out an action the user has just confirmed.

    The only route to a side effect. Requires a token that was issued to this
    same user, and the token is spent only once the action has succeeded, so a
    failed attempt stays retryable.

    Returns the issuing `conversation_id` alongside the result: the outcome
    belongs in the conversation the card was raised in, not in whichever
    conversation happens to be the most recently touched.
    """
    el = ctx.locale == "el"
    claim_status, entry = pending.claim_with_status(token, ctx.user.id or 0)
    if claim_status == "in_progress":
        return {
            "ok": False,
            "in_progress": True,
            "retryable": True,
            "conversation_id": None,
            "message": (
                "Αυτή η ενέργεια εκτελείται ήδη. Περίμενε λίγο για το αποτέλεσμα."
                if el
                else "This action is already in progress. Please wait a moment for the result."
            ),
        }
    if entry is None:
        return {
            "ok": False,
            "retryable": False,
            "conversation_id": None,
            "message": (
                "Αυτή η επιβεβαίωση έληξε. Ζήτησέ το ξανά."
                if el
                else "That confirmation has expired. Please ask again."
            ),
        }

    payload = entry["payload"]
    conversation_id = entry.get("conversation_id")
    kind = payload.get("kind")

    if isinstance(kind, str) and kind.startswith("admin_") and ctx.user.role != Role.ADMIN:
        pending.consume(token)
        result: dict[str, Any] = {
            "ok": False,
            "retryable": False,
            "conversation_id": conversation_id,
            "message": (
                "Απαιτούνται δικαιώματα διαχειριστή."
                if el
                else "Admin privileges are required for this action."
            ),
        }
        if isinstance(kind, str) and kind:
            result["_confirmation_kind"] = kind
        return result

    handler = EXECUTE_HANDLERS.get(kind)
    if handler is None:
        pending.consume(token)
        result = {
            "ok": False,
            "retryable": False,
            "conversation_id": conversation_id,
            "message": (
                "Αυτή η ενέργεια δεν είναι πλέον διαθέσιμη."
                if el
                else "That action is no longer available."
            ),
        }
        if isinstance(kind, str) and kind:
            result["_confirmation_kind"] = kind
        return result

    argument: Any = payload
    if kind == "request_media":
        candidates = payload.get("candidates") or []
        selected = None
        if choice and choice.get("rating_key"):
            wanted = str(choice["rating_key"])
            selected = next(
                (c for c in candidates if str(c.get("rating_key")) == wanted), None
            )
        elif len(candidates) == 1:
            selected = candidates[0]

        if selected is None:
            # Nothing happened, so the card stays live for another try.
            pending.release(token)
            return {
                "ok": False,
                "retryable": True,
                "conversation_id": conversation_id,
                "message": (
                    "Διάλεξε ποιον τίτλο εννοούσες."
                    if el
                    else "Please choose which title you meant."
                ),
            }
        argument = selected

    bound_conversation_id: int | None = None
    if conversation_id is not None and ctx.user.id is not None:
        def _load_bound_conversation_id(db_session: Session) -> int | None:
            conversation = db_session.get(Conversation, conversation_id)
            if conversation is not None and conversation.user_id == ctx.user.id:
                return conversation.id
            return None

        bound_conversation_id = await ctx.run_db(_load_bound_conversation_id)

    previous_conversation_id = ctx.conversation_id
    ctx.conversation_id = bound_conversation_id
    try:
        result = await handler(ctx, argument)
    except ServiceMaintenanceError as exc:
        log.info(
            "Confirmed %s deferred for %s: %s in maintenance mode",
            kind,
            ctx.user.username,
            exc.service,
        )
        pending.release(token)
        out_maint: dict[str, Any] = {
            "ok": False,
            "retryable": True,
            "maintenance": True,
            "conversation_id": conversation_id,
            "message": format_maintenance_message(exc.service, ctx.locale),
        }
        if isinstance(kind, str) and kind:
            out_maint["_confirmation_kind"] = kind
        return out_maint
    except CircuitBreakerOpenError as exc:
        log.info(
            "Confirmed %s deferred for %s: %s circuit breaker open (retry in %ds)",
            kind,
            ctx.user.username,
            exc.service,
            exc.retry_after,
        )
        pending.release(token)
        retry_s = max(0, int(exc.retry_after))
        out_breaker: dict[str, Any] = {
            "ok": False,
            "retryable": True,
            "circuit_breaker_open": True,
            "retry_after": retry_s,
            "conversation_id": conversation_id,
            "message": format_circuit_breaker_message(exc.service, retry_s, ctx.locale),
        }
        if isinstance(kind, str) and kind:
            out_breaker["_confirmation_kind"] = kind
        return out_breaker
    except subtitles.SubtitleError as exc:
        pending.consume(token)
        out_sub: dict[str, Any] = confirm_permanent_error(
            subtitles.error_message(exc.code, ctx.locale, exc.extra),
            conversation_id=conversation_id,
        )
        if isinstance(kind, str) and kind:
            out_sub["_confirmation_kind"] = kind
        return out_sub
    except OmnisubError as exc:
        log.warning("Confirmed %s failed for %s: %s", kind, ctx.user.username, exc)
        retryable = is_omnisub_error_retryable(exc)
        if retryable is False:
            pending.consume(token)
        else:
            pending.release(token)
        out_omni: dict[str, Any] = confirm_error(
            subtitles.error_message(exc.code, ctx.locale, exc.extra),
            retryable=retryable,
            conversation_id=conversation_id,
        )
        if isinstance(kind, str) and kind:
            out_omni["_confirmation_kind"] = kind
        return out_omni
    except AdminOpsError as exc:
        if isinstance(exc.cause, ServiceMaintenanceError):
            log.info(
                "Confirmed %s deferred for %s: %s in maintenance mode",
                kind,
                ctx.user.username,
                exc.cause.service,
            )
        elif isinstance(exc.cause, CircuitBreakerOpenError):
            log.info(
                "Confirmed %s deferred for %s: %s circuit breaker open (retry in %ds)",
                kind,
                ctx.user.username,
                exc.cause.service,
                exc.cause.retry_after,
            )
        elif exc.cause is not None:
            log.warning(
                "Confirmed %s failed for %s: %s",
                kind,
                ctx.user.username,
                exc.cause,
            )
        out_admin = _admin_ops_exec_error(ctx.locale, exc)
        if out_admin.get("retryable") is False:
            pending.consume(token)
        else:
            pending.release(token)
        out_admin["conversation_id"] = conversation_id
        if isinstance(kind, str) and kind:
            out_admin["_confirmation_kind"] = kind
        return out_admin
    except Exception:  # a failed action must stay retryable
        log.exception("Confirmed %s failed for %s", kind, ctx.user.username)
        pending.release(token)
        return {
            "ok": False,
            "retryable": True,
            "conversation_id": conversation_id,
            "message": (
                "Κάτι πήγε στραβά. Δοκίμασε ξανά."
                if el
                else "Something went wrong. Please try again."
            ),
        }
    finally:
        ctx.conversation_id = previous_conversation_id

    if result.get("ok"):
        pending.consume(token)
    else:
        retryable = result.get("retryable")
        if not isinstance(retryable, bool):
            log.warning(
                "Confirmation handler %r returned ok=False without an explicit bool "
                "retryable (got %r); defaulting to retryable=True",
                kind,
                retryable,
            )
            retryable = True
            result["retryable"] = True
        if retryable is False:
            pending.consume(token)
        else:
            pending.release(token)

    result["conversation_id"] = conversation_id
    if isinstance(kind, str) and kind:
        result["_confirmation_kind"] = kind
    return result
