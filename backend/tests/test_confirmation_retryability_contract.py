"""Contract and end-to-end tests for explicit confirmation retryability.

Verifies:
1. The typed confirmation contract helpers reject omitted or non-boolean ``retryable``.
2. ``execute_confirmation`` logs a warning and falls back safely to ``retryable=True``
   if a handler returns ``ok=False`` without an explicit boolean ``retryable``.
3. Centralized exception classification in ``execute_confirmation`` maps
   ``SubtitleError``, ``OmnisubError``, and ``AdminOpsError`` accurately.
4. All 11 failing handlers in ``EXECUTE_HANDLERS`` return ``retryable=False`` on
   permanent failures (consuming the token, syncing card state to ``cancelled``,
   persisting an assistant failure receipt ``Message``, and queueing a ``failed``
   Gemini confirmation delta) and ``retryable=True`` on transient failures
   (releasing the token, keeping the card ``pending``, and skipping failure
   receipts/deltas).
5. ``execute_contact_owner`` remains unchanged and returns ``ok=True``.
"""

from __future__ import annotations

import json
import logging
from typing import Any
from unittest.mock import AsyncMock

import httpx
import pytest
from sqlmodel import Session, select

from app import push, subtitles
from app.agent import handlers, loop as loop_module
from app.agent.confirmation_contract import (
    confirm_error,
    confirm_ok,
    confirm_permanent_error,
    confirm_retryable_error,
    is_admin_ops_error_retryable,
    is_omnisub_error_retryable,
    validate_confirmation_result,
)
from app.agent.handlers import EXECUTE_HANDLERS, ToolContext
from app.integrations.base import (
    CircuitBreakerOpenError,
    IntegrationError,
    ServiceMaintenanceError,
)
from app.integrations.discord import discord
from app.integrations.maintainerr import maintainerr
from app.integrations.omnisub import (
    OmnisubCircuitBreakerOpenError,
    OmnisubError,
    OmnisubMaintenanceError,
    omnisub,
)
from app.models import Conversation, Message, MessageRole, User
from app.security import encrypt_token
from app.services import admin_ops
from app.services.admin_ops import AdminOpsError


def _setup_confirm_card(
    db: Session,
    user: User,
    payload: dict[str, Any],
) -> tuple[Conversation, Message, str]:
    """Create a conversation, pending confirmation token, and assistant card message."""
    user.locale = "en"
    db.add(user)
    db.commit()
    db.refresh(user)

    conv = Conversation(
        user_id=user.id or 1,
        title=f"Confirm {payload.get('kind')}",
        gemini_interaction_id="int_prev",
    )
    db.add(conv)
    db.commit()
    db.refresh(conv)

    token = loop_module.pending.add(user.id or 1, conv.id or 0, payload)
    card_msg = Message(
        conversation_id=conv.id or 0,
        role=MessageRole.ASSISTANT,
        content="Please confirm this action.",
        confirmations_json=json.dumps(
            [
                {
                    "token": token,
                    "kind": payload.get("kind"),
                    "state": "pending",
                }
            ]
        ),
    )
    db.add(card_msg)
    db.commit()
    db.refresh(card_msg)
    return conv, card_msg, token


def _assert_terminal_failure_synced(
    db: Session,
    conv: Conversation,
    card_msg: Message,
    token: str,
    user_id: int,
    body: dict[str, Any],
    expected_kind: str,
) -> None:
    """Verify permanent failure contract: retryable=False, token consumed, card cancelled, receipt + delta."""
    validate_confirmation_result(body, kind=expected_kind)
    assert body["ok"] is False
    assert body["retryable"] is False
    assert body.get("message")

    # Token must be consumed (cannot be claimed again).
    assert loop_module.pending.claim(token, user_id) is None

    db.expire_all()
    reloaded_msg = db.get(Message, card_msg.id)
    assert reloaded_msg is not None
    confirmations = json.loads(reloaded_msg.confirmations_json or "[]")
    assert confirmations[0]["state"] == "cancelled"
    assert confirmations[0].get("outcome") == body["message"]

    # Failure receipt Message persisted.
    messages = list(
        db.exec(
            select(Message)
            .where(Message.conversation_id == conv.id)
            .order_by(Message.id)
        ).all()
    )
    assert len(messages) == 2
    assert messages[-1].role == MessageRole.ASSISTANT
    assert messages[-1].content == body["message"]

    # Failed confirmation delta queued for Gemini.
    reloaded_conv = db.get(Conversation, conv.id)
    assert reloaded_conv is not None
    deltas = loop_module.load_pending_confirmation_deltas(reloaded_conv)
    assert len(deltas) == 1
    assert deltas[0]["status"] == "failed"
    assert deltas[0]["kind"] == expected_kind
    assert deltas[0]["outcome"] == body["message"]


def _assert_retryable_failure_preserved(
    db: Session,
    conv: Conversation,
    card_msg: Message,
    token: str,
    user_id: int,
    body: dict[str, Any],
    expected_kind: str,
) -> None:
    """Verify transient failure contract: retryable=True, token released, card pending, no receipt/delta."""
    validate_confirmation_result(body, kind=expected_kind)
    assert body["ok"] is False
    assert body["retryable"] is True
    assert body.get("message")

    # Token must be released so the user can retry.
    try:
        assert loop_module.pending.claim(token, user_id) is not None
    finally:
        loop_module.pending.consume(token)

    db.expire_all()
    reloaded_msg = db.get(Message, card_msg.id)
    assert reloaded_msg is not None
    confirmations = json.loads(reloaded_msg.confirmations_json or "[]")
    assert confirmations[0]["state"] == "pending"

    # No failure receipt Message persisted.
    messages = list(
        db.exec(select(Message).where(Message.conversation_id == conv.id)).all()
    )
    assert len(messages) == 1

    # No failed confirmation delta queued.
    reloaded_conv = db.get(Conversation, conv.id)
    assert reloaded_conv is not None
    assert loop_module.load_pending_confirmation_deltas(reloaded_conv) == []


# ---------------------------------------------------------------------------
# 1. Typed contract helpers & runtime guard
# ---------------------------------------------------------------------------


def test_confirmation_contract_helpers_require_explicit_bool_retryable():
    ok = confirm_ok("Done", extra_field=1)
    assert ok == {"ok": True, "message": "Done", "extra_field": 1}
    validate_confirmation_result(ok, kind="test")

    perm = confirm_permanent_error("Permanent failure", error_code="bad_req")
    assert perm == {
        "ok": False,
        "retryable": False,
        "message": "Permanent failure",
        "error_code": "bad_req",
    }
    validate_confirmation_result(perm, kind="test")

    trans = confirm_retryable_error("Transient failure")
    assert trans == {"ok": False, "retryable": True, "message": "Transient failure"}
    validate_confirmation_result(trans, kind="test")

    for bad_val in (None, 0, 1, "false", "true"):
        with pytest.raises(TypeError):
            confirm_error("Bad", retryable=bad_val)  # type: ignore[arg-type]

    # validate_confirmation_result rejects omitted or non-bool retryable on ok=False.
    with pytest.raises(ValueError, match="retryable"):
        validate_confirmation_result({"ok": False, "message": "Missing flag"}, kind="test")
    for bad_val in (None, 0, 1, "false"):
        with pytest.raises(ValueError, match="retryable"):
            validate_confirmation_result(
                {"ok": False, "retryable": bad_val, "message": "Non-bool"},
                kind="test",
            )


@pytest.mark.asyncio
async def test_execute_confirmation_warns_and_defaults_retryable_true_when_handler_omits_flag(
    viewer: User, db: Session, monkeypatch, caplog
):
    """If a buggy handler returns ok=False without bool retryable, log a warning and default True."""

    async def buggy_handler(_ctx, _arg):
        return {"ok": False, "message": "Forgot retryable"}

    monkeypatch.setitem(loop_module.EXECUTE_HANDLERS, "contact_owner", buggy_handler)
    tok = loop_module.pending.add(
        viewer.id or 1, 1, {"kind": "contact_owner", "summary": "Buggy"}
    )
    ctx = ToolContext(user=viewer, session=db)

    with caplog.at_level(logging.WARNING, logger="app.agent.loop"):
        result = await loop_module.execute_confirmation(ctx, tok, None)

    assert result["ok"] is False
    assert result["retryable"] is True
    # Safe production fallback releases the token.
    try:
        assert loop_module.pending.claim(tok, viewer.id or 1) is not None
    finally:
        loop_module.pending.consume(tok)

    assert any(
        "without an explicit bool retryable" in rec.message
        for rec in caplog.records
        if rec.levelno == logging.WARNING
    )


# ---------------------------------------------------------------------------
# 2. Centralized exception classification unit tests
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("status_code", [400, 401, 403, 404, 409, 422])
def test_omnisub_permanent_4xx_classified_non_retryable(status_code: int):
    exc = OmnisubError(f"http_{status_code}", "rejected", status_code=status_code)
    assert is_omnisub_error_retryable(exc) is False


@pytest.mark.parametrize(
    "exc",
    [
        OmnisubError("unreachable", "connection refused"),
        OmnisubError("rate_limited", "too many requests", status_code=429),
        OmnisubError("http_500", "internal error", status_code=500),
        OmnisubError("http_502", "bad gateway", status_code=502),
        OmnisubError("http_503", "service unavailable", status_code=503),
        OmnisubMaintenanceError(),
        OmnisubCircuitBreakerOpenError(retry_after=15),
    ],
)
def test_omnisub_transient_errors_classified_retryable(exc: OmnisubError):
    assert is_omnisub_error_retryable(exc) is True


@pytest.mark.parametrize("category", ["bad_request", "not_found", "unprocessable", "unavailable"])
def test_admin_ops_permanent_categories_classified_non_retryable(category: str):
    exc = AdminOpsError(category, "permanent failure")  # type: ignore[arg-type]
    assert is_admin_ops_error_retryable(exc) is False


@pytest.mark.parametrize(
    "exc",
    [
        AdminOpsError("upstream", "radarr 502"),
        AdminOpsError(
            "unavailable",
            "maintenance",
            cause=ServiceMaintenanceError("pulsarr"),
        ),
        AdminOpsError(
            "unavailable",
            "breaker",
            cause=CircuitBreakerOpenError("pulsarr", retry_after=20),
        ),
    ],
)
def test_admin_ops_transient_errors_classified_retryable(exc: AdminOpsError):
    assert is_admin_ops_error_retryable(exc) is True


# ---------------------------------------------------------------------------
# 3. End-to-end tests across all 11 failing EXECUTE_HANDLERS via /api/chat/confirm
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("blocked_reason", ["requests_disabled", "not_configured"])
def test_execute_download_media_permanent_blocked_reasons(
    as_viewer, viewer: User, db: Session, monkeypatch, blocked_reason: str
):
    monkeypatch.setattr(
        handlers,
        "dispatch_arr_auto_search",
        AsyncMock(return_value={"blocked_reason": blocked_reason}),
    )
    payload = {
        "kind": "download_media",
        "media_type": "movie",
        "title": "Arrival",
        "tmdb_id": 329865,
    }
    conv, card_msg, tok = _setup_confirm_card(db, viewer, payload)
    resp = as_viewer.post("/api/chat/confirm", json={"token": tok})
    assert resp.status_code == 200
    _assert_terminal_failure_synced(
        db, conv, card_msg, tok, viewer.id or 1, resp.json(), "download_media"
    )


def test_execute_download_media_not_in_library_is_permanent(
    as_viewer, viewer: User, db: Session, monkeypatch
):
    monkeypatch.setattr(
        handlers,
        "dispatch_arr_auto_search",
        AsyncMock(
            return_value={
                "res": {"not_in_library": True, "error": "Not in library"},
                "is_ok": False,
                "has_file": False,
                "is_complete": False,
                "already_existed": False,
                "resolved_title": "Arrival",
                "command_name": None,
            }
        ),
    )
    payload = {
        "kind": "download_media",
        "media_type": "movie",
        "title": "Arrival",
        "tmdb_id": 329865,
    }
    conv, card_msg, tok = _setup_confirm_card(db, viewer, payload)
    resp = as_viewer.post("/api/chat/confirm", json={"token": tok})
    assert resp.status_code == 200
    body = resp.json()
    assert body["not_in_library"] is True
    _assert_terminal_failure_synced(
        db, conv, card_msg, tok, viewer.id or 1, body, "download_media"
    )


@pytest.mark.parametrize(
    "exc",
    [
        ServiceMaintenanceError("radarr"),
        CircuitBreakerOpenError("radarr", retry_after=15),
        IntegrationError("radarr", "HTTP 502", status_code=502),
        httpx.ReadTimeout("timed out"),
    ],
)
def test_execute_download_media_transient_errors_stay_retryable(
    as_viewer, viewer: User, db: Session, monkeypatch, exc: Exception
):
    monkeypatch.setattr(
        handlers,
        "dispatch_arr_auto_search",
        AsyncMock(side_effect=exc),
    )
    payload = {
        "kind": "download_media",
        "media_type": "movie",
        "title": "Arrival",
        "tmdb_id": 329865,
    }
    conv, card_msg, tok = _setup_confirm_card(db, viewer, payload)
    resp = as_viewer.post("/api/chat/confirm", json={"token": tok})
    assert resp.status_code == 200
    _assert_retryable_failure_preserved(
        db, conv, card_msg, tok, viewer.id or 1, resp.json(), "download_media"
    )


@pytest.mark.parametrize("case", ["requests_disabled", "unlinked_plex", "missing_rating_key"])
def test_execute_request_media_permanent_failures(
    as_viewer, viewer: User, db: Session, case: str
):
    if case == "requests_disabled":
        viewer.can_request = False
        viewer.plex_token_encrypted = encrypt_token("tok")
        candidates = [{"title": "Dune", "media_type": "movie", "rating_key": "rk-1"}]
    elif case == "unlinked_plex":
        viewer.can_request = True
        viewer.plex_token_encrypted = None
        candidates = [{"title": "Dune", "media_type": "movie", "rating_key": "rk-1"}]
    else:
        viewer.can_request = True
        viewer.plex_token_encrypted = encrypt_token("tok")
        candidates = [{"title": "Dune", "media_type": "movie", "rating_key": ""}]
    db.add(viewer)
    db.commit()

    payload = {"kind": "request_media", "candidates": candidates}
    conv, card_msg, tok = _setup_confirm_card(db, viewer, payload)
    resp = as_viewer.post("/api/chat/confirm", json={"token": tok})
    assert resp.status_code == 200
    _assert_terminal_failure_synced(
        db, conv, card_msg, tok, viewer.id or 1, resp.json(), "request_media"
    )


def test_execute_request_media_transient_watchlist_failure_stays_retryable(
    as_viewer, viewer: User, db: Session, monkeypatch
):
    viewer.can_request = True
    viewer.plex_token_encrypted = encrypt_token("tok")
    db.add(viewer)
    db.commit()
    monkeypatch.setattr(
        handlers,
        "submit_watchlist_request",
        AsyncMock(return_value={"ok": False}),
    )
    payload = {
        "kind": "request_media",
        "candidates": [{"title": "Dune", "media_type": "movie", "rating_key": "rk-1"}],
    }
    conv, card_msg, tok = _setup_confirm_card(db, viewer, payload)
    resp = as_viewer.post("/api/chat/confirm", json={"token": tok})
    assert resp.status_code == 200
    _assert_retryable_failure_preserved(
        db, conv, card_msg, tok, viewer.id or 1, resp.json(), "request_media"
    )


@pytest.mark.parametrize("case", ["unlinked_plex", "missing_rating_key"])
def test_execute_remove_from_watchlist_permanent_failures(
    as_viewer, viewer: User, db: Session, case: str
):
    if case == "unlinked_plex":
        viewer.plex_token_encrypted = None
        rating_key = "rk-1"
    else:
        viewer.plex_token_encrypted = encrypt_token("tok")
        rating_key = ""
    db.add(viewer)
    db.commit()

    payload = {
        "kind": "remove_from_watchlist",
        "rating_key": rating_key,
        "title": "Dune",
    }
    conv, card_msg, tok = _setup_confirm_card(db, viewer, payload)
    resp = as_viewer.post("/api/chat/confirm", json={"token": tok})
    assert resp.status_code == 200
    _assert_terminal_failure_synced(
        db, conv, card_msg, tok, viewer.id or 1, resp.json(), "remove_from_watchlist"
    )


def test_execute_remove_from_watchlist_transient_failure_stays_retryable(
    as_viewer, viewer: User, db: Session, monkeypatch
):
    viewer.plex_token_encrypted = encrypt_token("tok")
    db.add(viewer)
    db.commit()
    monkeypatch.setattr(
        handlers,
        "remove_watchlist_request",
        AsyncMock(side_effect=IntegrationError("plex_discover", "HTTP 503", status_code=503)),
    )
    payload = {
        "kind": "remove_from_watchlist",
        "rating_key": "rk-1",
        "title": "Dune",
    }
    conv, card_msg, tok = _setup_confirm_card(db, viewer, payload)
    resp = as_viewer.post("/api/chat/confirm", json={"token": tok})
    assert resp.status_code == 200
    _assert_retryable_failure_preserved(
        db, conv, card_msg, tok, viewer.id or 1, resp.json(), "remove_from_watchlist"
    )


@pytest.mark.parametrize(
    "payload",
    [
        {"kind": "rescue_leaving_soon", "media_server_id": "", "collection_id": 5, "title": "Dune"},
        {"kind": "rescue_leaving_soon", "media_server_id": "ms-1", "collection_id": None, "title": "Dune"},
    ],
)
def test_execute_rescue_leaving_soon_permanent_failures(
    as_viewer, viewer: User, db: Session, payload: dict[str, Any]
):
    conv, card_msg, tok = _setup_confirm_card(db, viewer, payload)
    resp = as_viewer.post("/api/chat/confirm", json={"token": tok})
    assert resp.status_code == 200
    _assert_terminal_failure_synced(
        db, conv, card_msg, tok, viewer.id or 1, resp.json(), "rescue_leaving_soon"
    )


def test_execute_rescue_leaving_soon_transient_failure_stays_retryable(
    as_viewer, viewer: User, db: Session, monkeypatch
):
    monkeypatch.setattr(
        maintainerr,
        "rescue_item",
        AsyncMock(side_effect=IntegrationError("maintainerr", "HTTP 502", status_code=502)),
    )
    payload = {
        "kind": "rescue_leaving_soon",
        "media_server_id": "ms-1",
        "collection_id": 5,
        "title": "Dune",
    }
    conv, card_msg, tok = _setup_confirm_card(db, viewer, payload)
    resp = as_viewer.post("/api/chat/confirm", json={"token": tok})
    assert resp.status_code == 200
    _assert_retryable_failure_preserved(
        db, conv, card_msg, tok, viewer.id or 1, resp.json(), "rescue_leaving_soon"
    )


@pytest.mark.parametrize(
    "exc",
    [
        subtitles.SubtitleError("not_configured"),
        subtitles.SubtitleError("bad_request"),
        subtitles.SubtitleError("season_required"),
        subtitles.SubtitleError("nothing_to_do"),
        OmnisubError("not_found", "missing file", status_code=404),
        OmnisubError("invalid_request", "bad payload", status_code=422),
    ],
)
def test_execute_request_subtitles_permanent_failures(
    as_viewer, viewer: User, db: Session, monkeypatch, exc: Exception
):
    monkeypatch.setattr(subtitles, "submit", AsyncMock(side_effect=exc))
    payload = {
        "kind": "request_subtitles",
        "item": {"title": "Arrival", "media_type": "movie", "tmdb_id": 329865},
        "season": None,
        "episodes": None,
    }
    conv, card_msg, tok = _setup_confirm_card(db, viewer, payload)
    resp = as_viewer.post("/api/chat/confirm", json={"token": tok})
    assert resp.status_code == 200
    _assert_terminal_failure_synced(
        db, conv, card_msg, tok, viewer.id or 1, resp.json(), "request_subtitles"
    )


@pytest.mark.parametrize(
    "exc",
    [
        OmnisubError("unreachable", "timed out"),
        OmnisubError("rate_limited", "slow down", status_code=429),
        OmnisubError("http_503", "down", status_code=503),
        OmnisubMaintenanceError(),
        OmnisubCircuitBreakerOpenError(retry_after=25),
    ],
)
def test_execute_request_subtitles_transient_failures_stay_retryable(
    as_viewer, viewer: User, db: Session, monkeypatch, exc: Exception
):
    monkeypatch.setattr(subtitles, "submit", AsyncMock(side_effect=exc))
    payload = {
        "kind": "request_subtitles",
        "item": {"title": "Arrival", "media_type": "movie", "tmdb_id": 329865},
        "season": None,
        "episodes": None,
    }
    conv, card_msg, tok = _setup_confirm_card(db, viewer, payload)
    resp = as_viewer.post("/api/chat/confirm", json={"token": tok})
    assert resp.status_code == 200
    _assert_retryable_failure_preserved(
        db, conv, card_msg, tok, viewer.id or 1, resp.json(), "request_subtitles"
    )


@pytest.mark.parametrize(
    "exc",
    [
        subtitles.SubtitleError("not_configured"),
        OmnisubError("no_subtitle", "none found", status_code=404),
        OmnisubError("conflict", "already shifted", status_code=409),
    ],
)
def test_execute_fix_subtitle_timing_permanent_failures(
    as_viewer, viewer: User, db: Session, monkeypatch, exc: Exception
):
    monkeypatch.setattr(subtitles, "shift_timing", AsyncMock(side_effect=exc))
    payload = {
        "kind": "fix_subtitle_timing",
        "item": {"title": "Arrival", "media_type": "movie", "tmdb_id": 329865},
        "direction": "early",
        "amount_ms": 500,
    }
    conv, card_msg, tok = _setup_confirm_card(db, viewer, payload)
    resp = as_viewer.post("/api/chat/confirm", json={"token": tok})
    assert resp.status_code == 200
    _assert_terminal_failure_synced(
        db, conv, card_msg, tok, viewer.id or 1, resp.json(), "fix_subtitle_timing"
    )


@pytest.mark.parametrize(
    "exc",
    [
        OmnisubError("unreachable", "connect failed"),
        OmnisubError("http_502", "bad gateway", status_code=502),
        OmnisubMaintenanceError(),
        OmnisubCircuitBreakerOpenError(retry_after=12),
    ],
)
def test_execute_fix_subtitle_timing_transient_failures_stay_retryable(
    as_viewer, viewer: User, db: Session, monkeypatch, exc: Exception
):
    monkeypatch.setattr(subtitles, "shift_timing", AsyncMock(side_effect=exc))
    payload = {
        "kind": "fix_subtitle_timing",
        "item": {"title": "Arrival", "media_type": "movie", "tmdb_id": 329865},
        "direction": "early",
        "amount_ms": 500,
    }
    conv, card_msg, tok = _setup_confirm_card(db, viewer, payload)
    resp = as_viewer.post("/api/chat/confirm", json={"token": tok})
    assert resp.status_code == 200
    _assert_retryable_failure_preserved(
        db, conv, card_msg, tok, viewer.id or 1, resp.json(), "fix_subtitle_timing"
    )


# ---------------------------------------------------------------------------
# 4. All 5 execute_admin_* handlers: permanent vs transient
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "kind",
    [
        "admin_review_pulsarr_approval",
        "admin_fix_stuck_download",
        "admin_reply_escalation",
        "admin_invite_plex_user",
        "admin_revert_subtitle_timing",
    ],
)
async def test_all_admin_execute_handlers_return_non_retryable_on_denied(
    viewer: User, db: Session, kind: str
):
    ctx = ToolContext(user=viewer, session=db)
    res = await EXECUTE_HANDLERS[kind](ctx, {})
    validate_confirmation_result(res, kind=kind)
    assert res["ok"] is False
    assert res["retryable"] is False
    assert res["error_code"] == "admin_required"


@pytest.mark.parametrize(
    ("kind", "service_fn", "payload", "exc"),
    [
        (
            "admin_review_pulsarr_approval",
            "review_pulsarr_approval",
            {"kind": "admin_review_pulsarr_approval", "request_id": "req-1", "decision": "approve", "title": "Dune"},
            AdminOpsError("bad_request", "Pulsarr not configured", error_code="pulsarr_not_configured"),
        ),
        (
            "admin_fix_stuck_download",
            None,  # validation _admin_exec_error("torrent_target_required")
            {"kind": "admin_fix_stuck_download", "action": "resume_torrent", "title": "Dune"},
            None,
        ),
        (
            "admin_fix_stuck_download",
            "remediate_download",
            {"kind": "admin_fix_stuck_download", "action": "resume_torrent", "torrent_hash": "abc", "title": "Dune"},
            AdminOpsError("unavailable", "qBittorrent not configured", error_code="qbittorrent_not_configured"),
        ),
        (
            "admin_reply_escalation",
            None,  # validation _admin_exec_error("escalation_id_required")
            {"kind": "admin_reply_escalation", "status": "resolved", "reply": "Fixed"},
            None,
        ),
        (
            "admin_reply_escalation",
            "reply_to_escalation",
            {"kind": "admin_reply_escalation", "escalation_id": 999, "status": "resolved", "reply": "Fixed"},
            AdminOpsError("not_found", "Escalation not found", error_code="escalation_not_found"),
        ),
        (
            "admin_invite_plex_user",
            "invite_plex_user_and_welcome",
            {"kind": "admin_invite_plex_user", "identifier": "bad", "send_plex_invite": False, "send_welcome_email": True},
            AdminOpsError("unprocessable", "Invalid email", error_code="valid_email_required"),
        ),
        (
            "admin_revert_subtitle_timing",
            None,  # validation _admin_exec_error("mutation_id_required")
            {"kind": "admin_revert_subtitle_timing", "title": "Arrival"},
            None,
        ),
        (
            "admin_revert_subtitle_timing",
            "revert_subtitle_timing",
            {"kind": "admin_revert_subtitle_timing", "audit_id": 42, "title": "Arrival", "offset_ms": 500},
            AdminOpsError("bad_request", "Already reverted", error_code="mutation_already_reverted"),
        ),
    ],
)
def test_all_admin_execute_handlers_permanent_failures(
    as_owner,
    owner: User,
    db: Session,
    monkeypatch,
    kind: str,
    service_fn: str | None,
    payload: dict[str, Any],
    exc: AdminOpsError | None,
):
    monkeypatch.setattr(omnisub, "base_url", "http://omnisub.test:9000")
    monkeypatch.setattr(omnisub, "api_key", "key")
    if service_fn and exc is not None:
        monkeypatch.setattr(admin_ops, service_fn, AsyncMock(side_effect=exc))

    conv, card_msg, tok = _setup_confirm_card(db, owner, payload)
    resp = as_owner.post("/api/chat/confirm", json={"token": tok})
    assert resp.status_code == 200
    _assert_terminal_failure_synced(
        db, conv, card_msg, tok, owner.id or 1, resp.json(), kind
    )


@pytest.mark.parametrize(
    ("kind", "service_fn", "payload"),
    [
        (
            "admin_review_pulsarr_approval",
            "review_pulsarr_approval",
            {"kind": "admin_review_pulsarr_approval", "request_id": "req-1", "decision": "approve", "title": "Dune"},
        ),
        (
            "admin_fix_stuck_download",
            "remediate_download",
            {"kind": "admin_fix_stuck_download", "action": "resume_torrent", "torrent_hash": "abc", "title": "Dune"},
        ),
        (
            "admin_reply_escalation",
            "reply_to_escalation",
            {"kind": "admin_reply_escalation", "escalation_id": 1, "status": "resolved", "reply": "Fixed"},
        ),
        (
            "admin_invite_plex_user",
            "invite_plex_user_and_welcome",
            {"kind": "admin_invite_plex_user", "identifier": "friend@example.com"},
        ),
        (
            "admin_revert_subtitle_timing",
            "revert_subtitle_timing",
            {"kind": "admin_revert_subtitle_timing", "audit_id": 42, "title": "Arrival", "offset_ms": 500},
        ),
    ],
)
@pytest.mark.parametrize(
    "exc",
    [
        AdminOpsError("upstream", "upstream 502", error_code="approval_action_failed"),
        AdminOpsError(
            "upstream",
            "maintenance",
            cause=ServiceMaintenanceError("pulsarr"),
            error_code="approval_action_failed",
        ),
        AdminOpsError(
            "upstream",
            "breaker",
            cause=CircuitBreakerOpenError("pulsarr", retry_after=30),
            error_code="approval_action_failed",
        ),
    ],
)
def test_all_admin_execute_handlers_transient_failures_stay_retryable(
    as_owner,
    owner: User,
    db: Session,
    monkeypatch,
    kind: str,
    service_fn: str,
    payload: dict[str, Any],
    exc: AdminOpsError,
):
    monkeypatch.setattr(omnisub, "base_url", "http://omnisub.test:9000")
    monkeypatch.setattr(omnisub, "api_key", "key")
    monkeypatch.setattr(admin_ops, service_fn, AsyncMock(side_effect=exc))

    conv, card_msg, tok = _setup_confirm_card(db, owner, payload)
    resp = as_owner.post("/api/chat/confirm", json={"token": tok})
    assert resp.status_code == 200
    _assert_retryable_failure_preserved(
        db, conv, card_msg, tok, owner.id or 1, resp.json(), kind
    )


def test_execute_admin_revert_subtitle_timing_omnisub_unconfigured_is_permanent(
    as_owner, owner: User, db: Session, monkeypatch
):
    monkeypatch.setattr(omnisub, "base_url", None)
    payload = {
        "kind": "admin_revert_subtitle_timing",
        "audit_id": 42,
        "title": "Arrival",
        "offset_ms": 500,
    }
    conv, card_msg, tok = _setup_confirm_card(db, owner, payload)
    resp = as_owner.post("/api/chat/confirm", json={"token": tok})
    assert resp.status_code == 200
    body = resp.json()
    assert body["error_code"] == "omnisub_not_configured"
    _assert_terminal_failure_synced(
        db, conv, card_msg, tok, owner.id or 1, body, "admin_revert_subtitle_timing"
    )


# ---------------------------------------------------------------------------
# 5. Centralized AdminOpsError classification when a handler lets it propagate
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_execute_confirmation_classifies_propagated_admin_ops_errors(
    owner: User, db: Session, monkeypatch
):
    """If any confirmation handler lets AdminOpsError propagate, execute_confirmation classifies it."""

    async def _raise_not_found(_ctx, _arg):
        raise AdminOpsError("not_found", "Missing target", error_code="escalation_not_found")

    async def _raise_upstream(_ctx, _arg):
        raise AdminOpsError("upstream", "Temporary outage", error_code="approval_action_failed")

    ctx = ToolContext(user=owner, session=db)

    monkeypatch.setitem(loop_module.EXECUTE_HANDLERS, "admin_reply_escalation", _raise_not_found)
    tok_perm = loop_module.pending.add(
        owner.id or 1, 1, {"kind": "admin_reply_escalation", "escalation_id": 1}
    )
    res_perm = await loop_module.execute_confirmation(ctx, tok_perm, None)
    assert res_perm["ok"] is False
    assert res_perm["retryable"] is False
    assert res_perm["error_code"] == "escalation_not_found"
    assert loop_module.pending.claim(tok_perm, owner.id or 1) is None

    monkeypatch.setitem(loop_module.EXECUTE_HANDLERS, "admin_reply_escalation", _raise_upstream)
    tok_trans = loop_module.pending.add(
        owner.id or 1, 1, {"kind": "admin_reply_escalation", "escalation_id": 1}
    )
    res_trans = await loop_module.execute_confirmation(ctx, tok_trans, None)
    assert res_trans["ok"] is False
    assert res_trans["retryable"] is True
    assert res_trans["error_code"] == "approval_action_failed"
    try:
        assert loop_module.pending.claim(tok_trans, owner.id or 1) is not None
    finally:
        loop_module.pending.consume(tok_trans)


# ---------------------------------------------------------------------------
# 6. execute_contact_owner remains unchanged (always returns ok=True)
# ---------------------------------------------------------------------------


def test_execute_contact_owner_remains_ok_true(
    as_viewer, viewer: User, db: Session, monkeypatch
):
    monkeypatch.setattr(discord, "base_url", None)
    monkeypatch.setattr(push, "notify_admins", AsyncMock(return_value=None))
    payload = {"kind": "contact_owner", "summary": "Buffering on 4K stream"}
    conv, card_msg, tok = _setup_confirm_card(db, viewer, payload)
    resp = as_viewer.post("/api/chat/confirm", json={"token": tok})
    assert resp.status_code == 200
    body = resp.json()
    assert body["ok"] is True
    assert "retryable" not in body
    assert loop_module.pending.claim(tok, viewer.id or 1) is None
