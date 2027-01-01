"""Chat: streaming turns, confirmations, and conversation history."""

from __future__ import annotations

import asyncio
import base64
import binascii
import json
import logging
import re
import unicodedata
import uuid
from collections.abc import AsyncIterator

import httpx
from fastapi import APIRouter, Depends, HTTPException, Query, status
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field, field_validator
from sqlalchemy import update
from sqlmodel import Session, col, delete, desc, select

from app import subtitles
from app.agent.gemini import breaker, gemini
from app.agent.handlers import ToolContext, execute_contact_owner, prepare_contact_owner
from app.agent.loop import (
    _public_confirmation,
    append_confirmation_delta,
    check_rate_limit,
    execute_confirmation,
    pending,
    run_turn,
)
from app.agent.turns import TurnState, turn_manager
from app.auth.deps import get_current_user
from app.config import settings
from app.db import get_session, open_session, run_db
from app.errors import StructuredHTTPException
from app.integrations.base import (
    ensure_maintenance_state_loaded,
    is_service_in_maintenance,
)
from app.models import (
    Conversation,
    Escalation,
    Message,
    MessageRole,
    SubtitleRequest,
    User,
    ensure_utc,
    utcnow,
)

# The SDK's connection/timeout errors live in a private module whose name has
# moved between releases; fall back to the stdlib/httpx types if it is absent.
try:  # pragma: no cover - depends on the installed google-genai version
    from google.genai import _interactions_errors as _genai_errors

    _GENAI_TRANSPORT_ERRORS: tuple[type[BaseException], ...] = (
        _genai_errors.APIConnectionError,
        _genai_errors.APITimeoutError,
    )
except (ImportError, AttributeError):  # pragma: no cover
    _GENAI_TRANSPORT_ERRORS = ()

_UNREACHABLE_ERRORS: tuple[type[BaseException], ...] = (
    TimeoutError,
    ConnectionError,
    httpx.TimeoutException,
    httpx.TransportError,
    *_GENAI_TRANSPORT_ERRORS,
)

log = logging.getLogger(__name__)
router = APIRouter(tags=["chat"])

ALLOWED_IMAGE_MIMES = frozenset({"image/jpeg", "image/png", "image/webp"})
MAX_IMAGE_BYTES = 4 * 1024 * 1024  # 4 MB
# Upper bound on raw base64 characters (including optional data URL prefix & minor
# whitespace) checked BEFORE base64.b64decode to prevent oversized memory spikes.
MAX_IMAGE_BASE64_CHARS = ((MAX_IMAGE_BYTES + 2) // 3) * 4 + 256
SSE_KEEPALIVE_SECONDS = 12.0
_DATA_URL_RE = re.compile(r"^data:([^;]+);base64,(.*)$", re.DOTALL | re.IGNORECASE)
_WHITESPACE_RE = re.compile(r"\s")
_STREAM_CONTEXT_KEYS = frozenset(
    {"session_key", "player", "state", "transcode_decision", "is_transcoding"}
)


class ChatRequest(BaseModel):
    message: str = Field(default="", max_length=8000)
    conversation_id: int | None = None
    turn_id: str | None = Field(default=None, max_length=128)
    subtitle_request_id: int | None = None
    context: dict | None = None
    image_base64: str | None = None
    image_mime_type: str | None = None


class ConfirmRequest(BaseModel):
    token: str
    # For a media request with several matches, which one the user picked.
    rating_key: str | None = None


class CancelConfirmRequest(BaseModel):
    token: str


class PrepareEscalationRequest(BaseModel):
    summary: str | None = None
    conversation_id: int | None = None


class SubmitEscalationRequest(BaseModel):
    summary: str = Field(..., max_length=2000)
    conversation_id: int | None = None

    @field_validator("summary")
    @classmethod
    def _strip_and_require_summary(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("Issue description cannot be empty.")
        return cleaned


def _sse(payload: dict) -> str:
    return f"data: {json.dumps(payload, ensure_ascii=False)}\n\n"


def _validate_image(
    image_base64: str | None, image_mime_type: str | None
) -> dict[str, str] | None:
    if image_base64 is None and image_mime_type is None:
        return None
    if not image_base64 or not image_mime_type:
        raise StructuredHTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            error_code="invalid_image_payload",
            detail="Both image_base64 and image_mime_type are required when attaching an image.",
        )

    mime = image_mime_type.strip().lower()
    if mime not in ALLOWED_IMAGE_MIMES:
        raise StructuredHTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            error_code="unsupported_image_type",
            detail="Unsupported image_mime_type. Allowed: image/jpeg, image/png, image/webp.",
        )

    raw_b64 = image_base64.strip()
    if len(raw_b64) > MAX_IMAGE_BASE64_CHARS:
        raise StructuredHTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            error_code="image_too_large",
            detail="Image size must be between 1 byte and 4 MB.",
        )
    if match := _DATA_URL_RE.match(raw_b64):
        raw_b64 = match.group(2).strip()

    has_ws = bool(_WHITESPACE_RE.search(raw_b64))
    compact_b64 = _WHITESPACE_RE.sub("", raw_b64) if has_ws else raw_b64
    if not compact_b64:
        raise StructuredHTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            error_code="invalid_image_payload",
            detail="Image size must be between 1 byte and 4 MB.",
        )

    # Pre-check decoded byte length before allocating decoded bytes.
    padding = 2 if compact_b64.endswith("==") else (1 if compact_b64.endswith("=") else 0)
    estimated_bytes = (len(compact_b64) * 3) // 4 - padding
    if estimated_bytes > MAX_IMAGE_BYTES:
        raise StructuredHTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            error_code="image_too_large",
            detail="Image size must be between 1 byte and 4 MB.",
        )

    try:
        decoded = base64.b64decode(compact_b64, validate=True)
    except (ValueError, binascii.Error) as exc:
        raise StructuredHTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            error_code="invalid_image_payload",
            detail="Invalid base64 image payload.",
        ) from exc

    if not decoded or len(decoded) > MAX_IMAGE_BYTES:
        raise StructuredHTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            error_code="image_too_large" if decoded else "invalid_image_payload",
            detail="Image size must be between 1 byte and 4 MB.",
        )

    return {
        "data": compact_b64,
        "mime_type": mime,
    }


def _format_request_context(
    session: Session, user: User, payload: ChatRequest
) -> str | None:
    parts: list[str] = []
    if payload.subtitle_request_id is not None:
        sub_row = session.get(SubtitleRequest, payload.subtitle_request_id)
        if sub_row is None:
            raise StructuredHTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                error_code="subtitle_request_not_found",
                detail="Subtitle request not found",
            )
        if sub_row.user_id != user.id and not subtitles.is_admin(user):
            raise StructuredHTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                error_code="subtitle_request_forbidden",
                detail="Not allowed to access this subtitle request",
            )
        sub_rows = subtitles.batch_rows(session, sub_row)
        sub_ctx = subtitles.chat_context(sub_rows, admin=subtitles.is_admin(user))
        parts.append(f"[Preloaded Subtitle Context]\n{sub_ctx}")

    if payload.context:
        ctx = dict(payload.context)
        attached_stream = ctx.pop("attached_stream", None)
        if attached_stream is not None:
            parts.append(
                "[Attached Stream Context]\n"
                + json.dumps(attached_stream, ensure_ascii=False, default=str)[:3000]
            )
        elif _STREAM_CONTEXT_KEYS & set(ctx.keys()):
            parts.append(
                "[Attached Stream Context]\n"
                + json.dumps(ctx, ensure_ascii=False, default=str)[:3000]
            )
            ctx = {}

        if ctx:
            parts.append(
                "[Additional Context]\n"
                + json.dumps(ctx, ensure_ascii=False, default=str)[:3000]
            )

    return "\n\n".join(parts) if parts else None


def _sync_confirmation_state(
    session: Session,
    conversation_id: int,
    token: str,
    *,
    state: str,
    outcome: str | None = None,
) -> None:
    rows = session.exec(
        select(Message)
        .where(
            Message.conversation_id == conversation_id,
            col(Message.confirmations_json).is_not(None),
        )
        .order_by(col(Message.id).desc())
        .limit(20)
    ).all()
    for msg in rows:
        try:
            entries = json.loads(msg.confirmations_json or "[]")
        except (ValueError, TypeError):
            continue
        if not isinstance(entries, list):
            continue
        changed = False
        for item in entries:
            if isinstance(item, dict) and item.get("token") == token:
                item["state"] = state
                if outcome is not None:
                    item["outcome"] = outcome
                changed = True
        if changed:
            msg.confirmations_json = json.dumps(entries, ensure_ascii=False)
            session.add(msg)
            break


def _resolve_conversation(
    session: Session, user: User, conversation_id: int | None
) -> Conversation:
    if conversation_id is not None:
        conversation = session.get(Conversation, conversation_id)
        if conversation is None or conversation.user_id != user.id:
            raise StructuredHTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                error_code="conversation_not_found",
                detail="Conversation not found",
            )
        return conversation

    conversation = Conversation(user_id=user.id or 0)
    session.add(conversation)
    session.commit()
    session.refresh(conversation)
    return conversation


@router.post("/stream")
async def stream_chat(
    payload: ChatRequest,
    user: User = Depends(get_current_user),
) -> StreamingResponse:
    """Run one turn and stream it back as Server-Sent Events.

    Event shapes:
      {"type":"thinking"}                             model reasoning started
      {"type":"text","text":"…"}                      incremental reply
      {"type":"tool","name":"…","status":"running"}   activity indicator
      {"type":"widget","widget":{…}}                  interactive rich card
      {"type":"options","options":[…]}                quick-action reply pills
      {"type":"confirmation","token":"…","kind":"…"}  awaiting a click
      {"type":"done","conversation_id":n}
      {"type":"error","code":"…"}
    """
    user_id = user.id or 0
    requested_turn_id = (payload.turn_id or "").strip() or None

    def _sse_response(
        stream_iter: AsyncIterator[str], *, turn_id_header: str | None = None
    ) -> StreamingResponse:
        headers = {
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            # Stops nginx buffering the stream into one lump.
            "X-Accel-Buffering": "no",
        }
        if turn_id_header:
            headers["X-Chat-Turn-Id"] = turn_id_header
        return StreamingResponse(
            stream_iter,
            media_type="text/event-stream",
            headers=headers,
        )

    def _tail_turn(state: TurnState) -> StreamingResponse:
        async def tail_generator() -> AsyncIterator[str]:
            async for item in turn_manager.subscribe(
                state,
                from_index=0,
                keepalive_seconds=SSE_KEEPALIVE_SECONDS,
            ):
                if item is None:
                    yield ": ping\n\n"
                else:
                    yield _sse(item)

        return _sse_response(tail_generator(), turn_id_header=state.turn_id)

    # Idempotent re-attach: re-posting an existing client turn_id never starts
    # a second generation.
    if requested_turn_id is not None:
        existing_turn = turn_manager.get_any(requested_turn_id)
        if existing_turn is not None:
            if existing_turn.user_id != user_id:
                raise StructuredHTTPException(
                    status_code=status.HTTP_404_NOT_FOUND,
                    error_code="turn_not_found",
                    detail="Turn not found",
                )
            return _tail_turn(existing_turn)

    image = (
        await asyncio.to_thread(_validate_image, payload.image_base64, payload.image_mime_type)
        if (payload.image_base64 is not None or payload.image_mime_type is not None)
        else None
    )
    if not payload.message.strip() and image is None:
        raise StructuredHTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            error_code="empty_message",
            detail="Message or image is required.",
        )

    def _prepare_stream(session: Session) -> tuple[str | None, int | None]:
        ensure_maintenance_state_loaded(session=session)
        if wait := check_rate_limit(session, user):
            safe_wait = max(1, int(wait))
            raise HTTPException(
                status.HTTP_429_TOO_MANY_REQUESTS,
                detail={"code": "rate_limited", "retry_after": safe_wait},
                headers={"Retry-After": str(safe_wait)},
            )
        ctx_text = _format_request_context(session, user, payload)
        conv_id: int | None = None
        if payload.conversation_id is not None:
            conversation = session.get(Conversation, payload.conversation_id)
            if conversation is None or conversation.user_id != user.id:
                raise StructuredHTTPException(
                    status_code=status.HTTP_404_NOT_FOUND,
                    error_code="conversation_not_found",
                    detail="Conversation not found",
                )
            conv_id = conversation.id
        return ctx_text, conv_id

    model_context, existing_conversation_id = await run_db(
        _prepare_stream, session_factory=open_session
    )

    if gemini.configured and is_service_in_maintenance(gemini.name):
        async def maintenance_generator() -> AsyncIterator[str]:
            yield _sse({"type": "error", "code": "assistant_maintenance"})

        return StreamingResponse(
            maintenance_generator(),
            media_type="text/event-stream",
            headers={
                "Cache-Control": "no-cache",
                "Connection": "keep-alive",
                # Stops nginx buffering the stream into one lump.
                "X-Accel-Buffering": "no",
            },
        )

    if gemini.configured and breaker.is_open:
        retry_after = max(0, int(breaker.retry_after()))
        err_code = (
            f"assistant_unavailable:{retry_after}"
            if retry_after > 0
            else "assistant_unavailable"
        )

        async def unavailable_generator() -> AsyncIterator[str]:
            yield _sse({"type": "error", "code": err_code})

        return _sse_response(unavailable_generator())

    effective_turn_id = requested_turn_id or uuid.uuid4().hex
    message_text = payload.message

    async def _run_decoupled_turn() -> AsyncIterator[dict]:
        # Load detached User/Conversation snapshots in a worker-thread short-lived
        # session that closes before any Gemini, tool, or keepalive await.
        def _load_snapshots(init_session: Session) -> tuple[User | None, Conversation | None]:
            loaded_user = init_session.get(User, user_id)
            if loaded_user is None:
                return None, None
            if existing_conversation_id is not None:
                loaded_conv = init_session.get(Conversation, existing_conversation_id)
                return loaded_user, loaded_conv
            return loaded_user, Conversation(user_id=loaded_user.id or 0)

        own_user, own_conversation = await run_db(
            _load_snapshots, session_factory=open_session
        )
        if own_user is None or own_conversation is None:
            yield {"type": "error", "code": "assistant_error"}
            return

        ctx = ToolContext(
            user=own_user,
            session=None,
            conversation_id=own_conversation.id,
        )

        async for event in run_turn(
            ctx,
            own_conversation,
            message_text,
            record_rate_limit=True,
            model_context=model_context,
            image=image,
        ):
            yield event

    try:
        turn_state, _ = turn_manager.start_or_attach(
            turn_id=effective_turn_id,
            user_id=user_id,
            username=user.username,
            conversation_id=existing_conversation_id,
            runner=_run_decoupled_turn,
            unreachable_errors=_UNREACHABLE_ERRORS,
        )
    except PermissionError as exc:
        raise StructuredHTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            error_code="turn_not_found",
            detail="Turn not found",
        ) from exc

    return _tail_turn(turn_state)


@router.get("/turns/{turn_id}")
async def get_chat_turn(
    turn_id: str,
    user: User = Depends(get_current_user),
) -> dict:
    """Return status, partial text, and completion metadata for a server-owned chat turn."""
    state = await turn_manager.aget(turn_id, user.id or 0)
    if state is None:
        raise StructuredHTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            error_code="turn_not_found",
            detail="Turn not found",
        )
    return state.snapshot()


@router.post("/turns/{turn_id}/cancel")
async def cancel_chat_turn(
    turn_id: str,
    user: User = Depends(get_current_user),
) -> dict:
    """Explicitly cancel a running server-owned chat turn."""
    state = await turn_manager.cancel(turn_id, user.id or 0)
    if state is None:
        raise StructuredHTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            error_code="turn_not_found",
            detail="Turn not found",
        )
    return state.snapshot()


@router.post("/confirm")
async def confirm(
    payload: ConfirmRequest,
    user: User = Depends(get_current_user),
) -> dict:
    """Carry out an action the user just approved on screen.

    This is the only path to a side effect. The token is single-use and bound
    to the user it was issued to.
    """
    ctx = ToolContext(user=user, session=None)
    choice = {"rating_key": payload.rating_key} if payload.rating_key else None
    result = await execute_confirmation(ctx, payload.token, choice)

    # Record terminal outcomes so they survive a page reload and queue a compact delta
    # so the next model turn knows what happened without dropping interaction cache.
    conversation_id = result.pop("conversation_id", None)
    confirmation_kind = result.pop("_confirmation_kind", None)
    is_terminal = bool(result.get("ok")) or result.get("retryable") is False
    if conversation_id is not None and is_terminal:
        def _persist_confirm_outcome(session: Session) -> None:
            conversation = session.get(Conversation, conversation_id)
            if conversation is not None and conversation.user_id == user.id:
                if result.get("ok"):
                    _sync_confirmation_state(
                        session,
                        conversation.id or 0,
                        payload.token,
                        state="resolved",
                        outcome=result.get("message"),
                    )
                    append_confirmation_delta(
                        conversation,
                        status="confirmed",
                        kind=confirmation_kind,
                        outcome=result.get("message"),
                    )
                elif result.get("retryable") is False:
                    _sync_confirmation_state(
                        session,
                        conversation.id or 0,
                        payload.token,
                        state="cancelled",
                        outcome=result.get("message"),
                    )
                    append_confirmation_delta(
                        conversation,
                        status="failed",
                        kind=confirmation_kind,
                        outcome=result.get("message"),
                    )
                if result.get("message"):
                    session.add(
                        Message(
                            conversation_id=conversation.id or 0,
                            role=MessageRole.ASSISTANT,
                            content=result["message"],
                        )
                    )
                conversation.updated_at = utcnow()
                session.add(conversation)
                session.commit()

        await run_db(_persist_confirm_outcome, session_factory=open_session)

    return result


@router.post("/confirm/cancel")
def cancel_confirm(
    payload: CancelConfirmRequest,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> dict:
    """Cancel a pending confirmation card and keep conversation state in sync."""
    el = user.locale == "el"
    entry = pending.cancel(payload.token, user.id or 0)
    if entry is None:
        return {
            "ok": False,
            "message": (
                "Αυτή η επιβεβαίωση έχει ήδη ολοκληρωθεί ή έληξε."
                if el
                else "That confirmation has already been resolved or expired."
            ),
        }

    cancel_msg = (
        "Ακύρωσες την ενέργεια."
        if el
        else "You cancelled that action."
    )
    conversation_id = entry.get("conversation_id")
    if conversation_id is not None:
        conversation = session.get(Conversation, conversation_id)
        if conversation is not None and conversation.user_id == user.id:
            _sync_confirmation_state(
                session,
                conversation.id or 0,
                payload.token,
                state="cancelled",
                outcome=cancel_msg,
            )
            session.add(
                Message(
                    conversation_id=conversation.id or 0,
                    role=MessageRole.ASSISTANT,
                    content=cancel_msg,
                )
            )
            confirmation_kind = (entry.get("payload") or {}).get("kind")
            append_confirmation_delta(
                conversation,
                status="cancelled",
                kind=confirmation_kind if isinstance(confirmation_kind, str) else None,
                outcome=cancel_msg,
            )
            conversation.updated_at = utcnow()
            session.add(conversation)
            session.commit()

    return {"ok": True, "cancelled": True, "message": cancel_msg}


def _normalize_escalation_text(text: str) -> str:
    decomposed = unicodedata.normalize("NFD", text)
    stripped = "".join(ch for ch in decomposed if unicodedata.category(ch) != "Mn")
    collapsed = re.sub(r"\s+", " ", stripped.casefold()).strip()
    return collapsed.strip(".,!?;:…—–-\"'«»()[]")


def _is_generic_escalation_summary(summary: str | None, owner_name: str) -> bool:
    if not summary:
        return True
    normalized = _normalize_escalation_text(summary)
    if not normalized:
        return True

    norm_owner = _normalize_escalation_text(owner_name)
    owner_variants: list[str] = []
    if norm_owner:
        owner_variants.append(re.escape(norm_owner))
        if len(norm_owner) >= 4 and norm_owner[-1] in ("s", "σ"):
            owner_variants.append(re.escape(norm_owner[:-1]))

    target_terms = [
        *owner_variants,
        r"owner",
        r"admin",
        r"ιδιοκτητη[σs]?",
        r"διαχειριστη[σs]?",
        r"discord",
    ]
    target_re = "(?:" + "|".join(target_terms) + ")"

    en_generic = (
        rf"^(?:(?:notify|contact|message|ping|tell|ask|report\s+to|escalate\s+to|reach\s+out\s+to)\s+"
        rf"(?:the\s+)?{target_re}"
        rf"(?:\s+(?:on|via)\s+discord)?"
        rf"(?:\s+(?:about\s+(?:this|the)\s+(?:issue|problem)|about\s+this|for\s+help))?"
        rf"|(?:notify|report|escalate)(?:\s+(?:on|via)\s+discord)?"
        rf"(?:\s+(?:about\s+(?:this|the)\s+(?:issue|problem)|about\s+this|for\s+help))?"
        rf"|discord)$"
    )
    el_generic = (
        rf"^(?:(?:ειδοποιησε|ενημερωσε|αναφερε|επικοινωνησε(?:\s+με)?|στειλε(?:\s+μηνυμα)?|ζητησε(?:\s+απο)?)\s+"
        rf"(?:(?:τον|την|το|στον|στην|στο)\s+)?{target_re}"
        rf"(?:\s+στο\s+discord)?"
        rf"(?:\s+(?:για\s+αυτο(?:\s+το\s+(?:προβλημα|θεμα))?|για\s+το\s+(?:προβλημα|θεμα)|για\s+βοηθεια))?"
        rf"|(?:ειδοποιηση|αναφορα)(?:\s+στο\s+discord)?"
        rf"(?:\s+(?:για\s+αυτο(?:\s+το\s+(?:προβλημα|θεμα))?|για\s+το\s+(?:προβλημα|θεμα)|για\s+βοηθεια))?)$"
    )
    return bool(re.match(en_generic, normalized) or re.match(el_generic, normalized))


def _resolve_escalation_summary(
    session: Session,
    conversation_id: int | None,
    raw_summary: str | None,
    locale: str,
) -> str:
    cleaned = (raw_summary or "").strip()
    if cleaned and not _is_generic_escalation_summary(cleaned, settings.owner_display_name):
        return cleaned

    if conversation_id is not None:
        last_user_msg = session.exec(
            select(Message)
            .where(
                Message.conversation_id == conversation_id,
                Message.role == MessageRole.USER,
            )
            .order_by(col(Message.id).desc())
            .limit(1)
        ).first()
        if last_user_msg and len(last_user_msg.content.strip()) > 3:
            return last_user_msg.content.strip()

    return (
        "Αίτημα υποστήριξης από τον χρήστη"
        if locale == "el"
        else "User requested assistance"
    )


@router.get("/escalation-preview")
async def escalation_preview(
    user: User = Depends(get_current_user),
) -> dict:
    """Return read-only live playback diagnostics for the report modal without DB writes."""
    ctx = ToolContext(user=user, session=None, conversation_id=None)
    result = await prepare_contact_owner(ctx, "")
    public_payload = _public_confirmation(result["confirmation"])
    return {
        "severity": public_payload.get("severity"),
        "session_count": public_payload.get("session_count", 0),
        "active_stream": public_payload.get("active_stream"),
    }


@router.post("/escalate")
async def submit_escalation(
    payload: SubmitEscalationRequest,
    user: User = Depends(get_current_user),
) -> dict:
    """Submit a user-authored issue report directly without creating a ghost thread."""
    conversation_id: int | None = None
    if payload.conversation_id is not None:
        def _verify_conversation(session: Session) -> int | None:
            conversation = session.get(Conversation, payload.conversation_id)
            if conversation is None or conversation.user_id != user.id:
                raise StructuredHTTPException(
                    status_code=status.HTTP_404_NOT_FOUND,
                    error_code="conversation_not_found",
                    detail="Conversation not found",
                )
            return conversation.id

        conversation_id = await run_db(
            _verify_conversation, session_factory=open_session
        )

    ctx = ToolContext(
        user=user,
        session=None,
        conversation_id=conversation_id,
    )
    prepared = await prepare_contact_owner(ctx, payload.summary)
    result = await execute_contact_owner(ctx, prepared["confirmation"])

    if conversation_id is not None:
        def _record_escalation_outcome(session: Session) -> None:
            conversation = session.get(Conversation, conversation_id)
            if conversation is not None and conversation.user_id == user.id:
                outcome = result.get("message")
                if outcome:
                    session.add(
                        Message(
                            conversation_id=conversation.id or 0,
                            role=MessageRole.ASSISTANT,
                            content=outcome,
                        )
                    )
                append_confirmation_delta(
                    conversation,
                    status="confirmed",
                    kind="contact_owner",
                    outcome=outcome,
                )
                conversation.updated_at = utcnow()
                session.add(conversation)
                session.commit()

        await run_db(_record_escalation_outcome, session_factory=open_session)

    return {
        "ok": bool(result.get("ok", True)),
        "message": result.get("message", ""),
        "conversation_id": conversation_id,
    }


@router.post("/prepare-escalation")
async def prepare_escalation(
    payload: PrepareEscalationRequest,
    user: User = Depends(get_current_user),
) -> dict:
    """Prepares an immediate 1-tap Discord escalation card for the user."""
    def _prepare_conv_and_summary(session: Session) -> tuple[int | None, str]:
        conversation = _resolve_conversation(session, user, payload.conversation_id)
        conv_id = conversation.id
        resolved_summary = _resolve_escalation_summary(
            session, conv_id, payload.summary, user.locale
        )
        return conv_id, resolved_summary

    conversation_id, summary = await run_db(
        _prepare_conv_and_summary, session_factory=open_session
    )

    ctx = ToolContext(user=user, session=None, conversation_id=conversation_id)
    result = await prepare_contact_owner(ctx, summary)
    confirmation = result["confirmation"]
    token = pending.add(user.id or 0, conversation_id or 0, confirmation)
    public_payload = _public_confirmation(confirmation)
    confirmations_summary = [
        {
            "token": token,
            "kind": confirmation["kind"],
            "payload": public_payload,
            "state": "pending",
        }
    ]
    def _persist_escalation_card(session: Session) -> None:
        conversation = session.get(Conversation, conversation_id)
        if conversation is not None and conversation.user_id == user.id:
            session.add(
                Message(
                    conversation_id=conversation.id or 0,
                    role=MessageRole.ASSISTANT,
                    content="",
                    confirmations_json=json.dumps(confirmations_summary, ensure_ascii=False),
                )
            )
            if conversation.title == "New conversation":
                conversation.title = summary[:60]
            conversation.updated_at = utcnow()
            session.add(conversation)
            session.commit()

    await run_db(_persist_escalation_card, session_factory=open_session)

    return {
        "token": token,
        "kind": confirmation["kind"],
        "payload": public_payload,
        "conversation_id": conversation_id,
    }


@router.get("/conversations")
def list_conversations(
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> dict:
    conversations = session.exec(
        select(Conversation)
        .where(Conversation.user_id == user.id)
        .order_by(desc(col(Conversation.updated_at)))
        .limit(30)
    ).all()
    return {
        "conversations": [
            {
                "id": c.id,
                "title": c.title,
                "updated_at": ensure_utc(c.updated_at).isoformat(),
            }
            for c in conversations
        ]
    }


@router.get("/conversations/{conversation_id}")
def conversation_detail(
    conversation_id: int,
    limit: int = Query(default=40, ge=1, le=100),
    before_id: int | None = Query(default=None, ge=1),
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> dict:
    conversation = session.get(Conversation, conversation_id)
    if conversation is None or conversation.user_id != user.id:
        raise StructuredHTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            error_code="conversation_not_found",
            detail="Conversation not found",
        )

    stmt = select(Message).where(Message.conversation_id == conversation_id)
    if before_id is not None:
        stmt = stmt.where(col(Message.id) < before_id)
    rows = list(
        session.exec(
            stmt.order_by(col(Message.id).desc()).limit(limit + 1)
        ).all()
    )
    has_more = len(rows) > limit
    page_rows = list(reversed(rows[:limit]))
    next_before_id = page_rows[0].id if has_more and page_rows else None

    def _serialize_confirmations(raw_json: str | None) -> list[dict]:
        if not raw_json:
            return []
        items = json.loads(raw_json)
        if not isinstance(items, list):
            return []
        enriched: list[dict] = []
        for item in items:
            if not isinstance(item, dict):
                continue
            if item.get("state") == "pending" and isinstance(item.get("token"), str):
                enriched.append(
                    {
                        **item,
                        "live_status": pending.status(item["token"], user.id or 0),
                    }
                )
            else:
                enriched.append(item)
        return enriched

    return {
        "id": conversation.id,
        "title": conversation.title,
        "has_more": has_more,
        "next_before_id": next_before_id,
        "messages": [
            {
                "id": m.id,
                "role": m.role,
                "content": m.content,
                "tools": json.loads(m.tool_calls_json) if m.tool_calls_json else [],
                "widgets": json.loads(m.widgets_json) if m.widgets_json else [],
                "options": json.loads(m.options_json) if m.options_json else [],
                "confirmations": _serialize_confirmations(m.confirmations_json),
                "created_at": ensure_utc(m.created_at).isoformat(),
            }
            for m in page_rows
        ],
    }


@router.delete("/conversations/{conversation_id}")
def delete_conversation(
    conversation_id: int,
    user: User = Depends(get_current_user),
    session: Session = Depends(get_session),
) -> dict:
    exists = session.exec(
        select(col(Conversation.id)).where(
            col(Conversation.id) == conversation_id,
            col(Conversation.user_id) == user.id,
        )
    ).first()
    if exists is None:
        raise StructuredHTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            error_code="conversation_not_found",
            detail="Conversation not found",
        )

    session.exec(
        update(Escalation)
        .where(col(Escalation.conversation_id) == conversation_id)
        .values(conversation_id=None)
    )
    session.exec(
        delete(Message).where(col(Message.conversation_id) == conversation_id)
    )
    session.exec(
        delete(Conversation).where(col(Conversation.id) == conversation_id)
    )
    session.commit()
    pending.revoke_conversation(conversation_id)
    return {"status": "deleted"}
