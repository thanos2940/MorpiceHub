"""Unit tests for centralized maintenance, circuit-breaker, and sanitized error mapping
across admin read/execution handlers, download handlers, and the agent dispatcher.
"""

from __future__ import annotations

import logging
from unittest.mock import AsyncMock

import pytest

from app.agent import handlers
from app.agent.handlers import (
    ToolContext,
    admin_get_all_quotas,
    admin_get_live_sessions,
    admin_get_pulsarr_approvals,
    execute_admin_fix_stuck_download,
    execute_admin_invite_plex_user,
    execute_admin_revert_subtitle_timing,
    execute_admin_review_pulsarr_approval,
    execute_download_media,
    prepare_download_media,
)
from app.agent.loop import _dispatch, execute_confirmation, pending
from app.integrations.arr import radarr, sonarr
from app.integrations.base import (
    CircuitBreakerOpenError,
    IntegrationError,
    ServiceMaintenanceError,
)
from app.integrations.omnisub import (
    OmnisubCircuitBreakerOpenError,
    OmnisubMaintenanceError,
    omnisub,
)
from app.models import User
from app.services import admin_ops
from app.services.admin_ops import AdminOpsError


def _ctx(user: User, db, *, locale: str = "en") -> ToolContext:
    user.locale = locale
    db.add(user)
    db.commit()
    db.refresh(user)
    return ToolContext(user=user, session=db, conversation_id=1)


# ---------------------------------------------------------------------------
# 1. admin_get_all_quotas: maintenance and degraded states
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", ["en", "el"])
async def test_admin_get_all_quotas_returns_maintenance_result_when_pulsarr_paused(
    owner: User,
    db,
    monkeypatch,
    locale: str,
):
    monkeypatch.setattr(
        admin_ops,
        "get_quotas",
        AsyncMock(
            return_value={
                "configured": True,
                "maintenance": True,
                "users": [
                    {
                        "user_id": 1,
                        "username": "alice",
                        "role": "viewer",
                        "pulsarr_user_id": "10",
                        "can_request": True,
                        "quota": None,
                        "pending_held": {"movie": 0, "show": 0},
                    },
                    {
                        "user_id": 2,
                        "username": "bob",
                        "role": "viewer",
                        "pulsarr_user_id": "11",
                        "can_request": True,
                        "quota": None,
                        "pending_held": {"movie": 0, "show": 0},
                    },
                ],
                "degraded": {},
            }
        ),
    )

    res = await admin_get_all_quotas(_ctx(owner, db, locale=locale))
    assert res["maintenance"] is True
    assert res["retryable"] is True
    assert "unmetered_users_count" not in res
    assert "_widgets" not in res
    if locale == "el":
        assert "συντήρηση" in res["error"].lower()
    else:
        assert "maintenance" in res["error"].lower()


@pytest.mark.asyncio
async def test_admin_get_all_quotas_surfaces_degraded_without_unmetered_inflation(
    owner: User,
    db,
    monkeypatch,
):
    monkeypatch.setattr(
        admin_ops,
        "get_quotas",
        AsyncMock(
            return_value={
                "configured": True,
                "users": [
                    {
                        "user_id": 1,
                        "username": "alice",
                        "role": "viewer",
                        "pulsarr_user_id": "10",
                        "can_request": True,
                        "quota": None,
                        "pending_held": {"movie": 0, "show": 0},
                    },
                    {
                        "user_id": 2,
                        "username": "bob",
                        "role": "viewer",
                        "pulsarr_user_id": "11",
                        "can_request": False,
                        "quota": None,
                        "pending_held": {"movie": 0, "show": 0},
                    },
                ],
                "degraded": {"pulsarr": "HTTP 502"},
            }
        ),
    )

    res = await admin_get_all_quotas(_ctx(owner, db, locale="en"))
    assert res["configured"] is True
    assert res["degraded"] == {"pulsarr": "HTTP 502"}
    assert "unmetered_users_count" not in res
    assert res["total_users"] == 2
    assert res["count"] == 1  # bob (can_request=False) still surfaced


# ---------------------------------------------------------------------------
# 2. Admin execution handlers: maintenance & open circuit breaker
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", ["en", "el"])
@pytest.mark.parametrize(
    ("cause_kind", "service", "exc_factory"),
    [
        ("maintenance", "pulsarr", lambda: ServiceMaintenanceError("pulsarr")),
        ("breaker", "pulsarr", lambda: CircuitBreakerOpenError("pulsarr", retry_after=24)),
    ],
)
async def test_execute_admin_review_pulsarr_approval_maps_maintenance_and_breaker(
    owner: User,
    db,
    monkeypatch,
    locale: str,
    cause_kind: str,
    service: str,
    exc_factory,
):
    cause = exc_factory()
    monkeypatch.setattr(
        admin_ops,
        "review_pulsarr_approval",
        AsyncMock(
            side_effect=AdminOpsError(
                "upstream",
                "raw internal http://10.0.0.5:3003/api?token=secret",
                public_message=cause.public_message,
                cause=cause,
                error_code="approval_action_failed",
            )
        ),
    )

    res = await execute_admin_review_pulsarr_approval(
        _ctx(owner, db, locale=locale),
        {"request_id": "req-9", "decision": "approve", "title": "Dune"},
    )
    assert res["ok"] is False
    assert res["retryable"] is True
    assert res["error_code"] == "approval_action_failed"
    assert "10.0.0.5" not in res["message"]
    assert "secret" not in res["message"]
    if cause_kind == "maintenance":
        assert res["maintenance"] is True
        assert ("συντήρηση" if locale == "el" else "maintenance") in res["message"].lower()
    else:
        assert res["circuit_breaker_open"] is True
        assert res["retry_after"] == 24
        assert "24" in res["message"]


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", ["en", "el"])
@pytest.mark.parametrize(
    ("action", "payload", "service"),
    [
        ("resume_torrent", {"action": "resume_torrent", "torrent_hash": "abc123", "title": "Dune"}, "qbittorrent"),
        (
            "blocklist_and_research",
            {"action": "blocklist_and_research", "queue_id": 7, "media_type": "movie", "item_id": 42, "title": "Dune"},
            "radarr",
        ),
    ],
)
async def test_execute_admin_fix_stuck_download_maps_maintenance_and_breaker(
    owner: User,
    db,
    monkeypatch,
    locale: str,
    action: str,
    payload: dict,
    service: str,
):
    for cause in (
        ServiceMaintenanceError(service),
        CircuitBreakerOpenError(service, retry_after=19),
    ):
        monkeypatch.setattr(
            admin_ops,
            "remediate_download",
            AsyncMock(
                side_effect=AdminOpsError(
                    "upstream",
                    "raw upstream failure",
                    public_message=cause.public_message,
                    cause=cause,
                    error_code="remediation_failed",
                )
            ),
        )
        res = await execute_admin_fix_stuck_download(_ctx(owner, db, locale=locale), payload)
        assert res["ok"] is False
        assert res["retryable"] is True
        if isinstance(cause, ServiceMaintenanceError):
            assert res["maintenance"] is True
            assert ("συντήρηση" if locale == "el" else "maintenance") in res["message"].lower()
        else:
            assert res["circuit_breaker_open"] is True
            assert res["retry_after"] == 19
            assert "19" in res["message"]


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", ["en", "el"])
async def test_execute_admin_invite_plex_user_maps_maintenance_and_breaker(
    owner: User,
    db,
    monkeypatch,
    locale: str,
):
    for cause in (
        ServiceMaintenanceError("plex"),
        CircuitBreakerOpenError("plex", retry_after=33),
    ):
        monkeypatch.setattr(
            admin_ops,
            "invite_plex_user_and_welcome",
            AsyncMock(
                side_effect=AdminOpsError(
                    "upstream",
                    "raw plex error",
                    public_message=cause.public_message,
                    cause=cause,
                    error_code="plex_invite_failed",
                )
            ),
        )
        res = await execute_admin_invite_plex_user(
            _ctx(owner, db, locale=locale),
            {"identifier": "friend@example.com", "send_plex_invite": True, "send_welcome_email": False},
        )
        assert res["ok"] is False
        assert res["retryable"] is True
        if isinstance(cause, ServiceMaintenanceError):
            assert res["maintenance"] is True
            assert ("συντήρηση" if locale == "el" else "maintenance") in res["message"].lower()
        else:
            assert res["circuit_breaker_open"] is True
            assert res["retry_after"] == 33
            assert "33" in res["message"]


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", ["en", "el"])
async def test_execute_admin_revert_subtitle_timing_maps_omnisub_maintenance_and_breaker(
    owner: User,
    db,
    monkeypatch,
    locale: str,
):
    monkeypatch.setattr(omnisub, "base_url", "http://omnisub.test:9000")
    monkeypatch.setattr(omnisub, "api_key", "omni-key")

    for cause in (
        OmnisubMaintenanceError(),
        OmnisubCircuitBreakerOpenError(retry_after=45),
    ):
        monkeypatch.setattr(
            admin_ops,
            "revert_subtitle_timing",
            AsyncMock(
                side_effect=AdminOpsError(
                    "upstream",
                    str(cause),
                    public_message=cause.public_message,
                    code=cause.code,
                    extra=cause.extra,
                    cause=cause,
                    error_code="subtitle_revert_failed",
                )
            ),
        )
        res = await execute_admin_revert_subtitle_timing(
            _ctx(owner, db, locale=locale),
            {"audit_id": 12, "title": "Arrival", "media_type": "movie", "offset_ms": 500},
        )
        assert res["ok"] is False
        assert res["retryable"] is True
        assert res["error_code"] == "subtitle_revert_failed"
        if isinstance(cause, OmnisubMaintenanceError):
            assert res["maintenance"] is True
            assert ("συντήρηση" if locale == "el" else "maintenance") in res["message"].lower()
        else:
            assert res["circuit_breaker_open"] is True
            assert res["retry_after"] == 45
            assert "45" in res["message"]


# ---------------------------------------------------------------------------
# 3. Admin read handlers: admin_get_live_sessions & admin_get_pulsarr_approvals
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", ["en", "el"])
async def test_admin_get_live_sessions_maps_breaker_and_sanitizes_upstream_errors(
    owner: User,
    db,
    monkeypatch,
    locale: str,
):
    breaker = CircuitBreakerOpenError("tautulli", retry_after=15)
    monkeypatch.setattr(
        admin_ops,
        "get_live_sessions",
        AsyncMock(
            side_effect=AdminOpsError(
                "upstream",
                "raw http://192.168.1.99:8181/api?apikey=supersecret",
                public_message=breaker.public_message,
                cause=breaker,
                error_code="sessions_load_failed",
            )
        ),
    )
    res_breaker = await admin_get_live_sessions(_ctx(owner, db, locale=locale))
    assert res_breaker["circuit_breaker_open"] is True
    assert res_breaker["retryable"] is True
    assert res_breaker["retry_after"] == 15
    assert "15" in res_breaker["error"]
    assert "192.168.1.99" not in res_breaker["error"]
    assert "supersecret" not in res_breaker["error"]

    upstream = IntegrationError(
        "tautulli",
        "HTTP 502 from http://192.168.1.99:8181/api?apikey=supersecret",
        status_code=502,
    )
    monkeypatch.setattr(
        admin_ops,
        "get_live_sessions",
        AsyncMock(
            side_effect=AdminOpsError(
                "upstream",
                "RAW MESSAGE http://192.168.1.99:8181/api?apikey=supersecret",
                public_message=upstream.public_message,
                cause=upstream,
                error_code="sessions_load_failed",
            )
        ),
    )
    res_err = await admin_get_live_sessions(_ctx(owner, db, locale=locale))
    assert res_err["error"] == "Stream monitoring failed: [tautulli] HTTP 502"
    assert "192.168.1.99" not in res_err["error"]
    assert "supersecret" not in res_err["error"]


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", ["en", "el"])
async def test_admin_get_pulsarr_approvals_maps_maintenance_breaker_and_sanitizes_errors(
    owner: User,
    db,
    monkeypatch,
    locale: str,
):
    maint = ServiceMaintenanceError("pulsarr")
    monkeypatch.setattr(
        admin_ops,
        "get_pulsarr_approvals",
        AsyncMock(
            side_effect=AdminOpsError(
                "upstream",
                "raw maintenance text",
                public_message=maint.public_message,
                cause=maint,
                error_code="approvals_load_failed",
            )
        ),
    )
    res_maint = await admin_get_pulsarr_approvals(_ctx(owner, db, locale=locale))
    assert res_maint["maintenance"] is True
    assert res_maint["retryable"] is True
    assert ("συντήρηση" if locale == "el" else "maintenance") in res_maint["error"].lower()

    breaker = CircuitBreakerOpenError("pulsarr", retry_after=22)
    monkeypatch.setattr(
        admin_ops,
        "get_pulsarr_approvals",
        AsyncMock(
            side_effect=AdminOpsError(
                "upstream",
                "raw breaker text",
                public_message=breaker.public_message,
                cause=breaker,
                error_code="approvals_load_failed",
            )
        ),
    )
    res_breaker = await admin_get_pulsarr_approvals(_ctx(owner, db, locale=locale))
    assert res_breaker["circuit_breaker_open"] is True
    assert res_breaker["retryable"] is True
    assert res_breaker["retry_after"] == 22
    assert "22" in res_breaker["error"]

    upstream = IntegrationError(
        "pulsarr",
        "HTTP 500 body: SQLITE_BUSY at http://10.1.2.3:3003/v1/approvals",
        status_code=500,
    )
    monkeypatch.setattr(
        admin_ops,
        "get_pulsarr_approvals",
        AsyncMock(
            side_effect=AdminOpsError(
                "upstream",
                "RAW SQLITE_BUSY http://10.1.2.3:3003",
                public_message=upstream.public_message,
                cause=upstream,
                error_code="approvals_load_failed",
            )
        ),
    )
    res_err = await admin_get_pulsarr_approvals(_ctx(owner, db, locale=locale))
    assert res_err["error"] == "Could not load Pulsarr approvals: [pulsarr] HTTP 500"
    assert "SQLITE_BUSY" not in res_err["error"]
    assert "10.1.2.3" not in res_err["error"]


# ---------------------------------------------------------------------------
# 4. Download handlers: prepare_download_media & execute_download_media
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", ["en", "el"])
async def test_prepare_download_media_maps_breaker_and_sanitizes_integration_error(
    owner: User,
    db,
    monkeypatch,
    locale: str,
):
    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: False))

    # Direct lookup path: CircuitBreakerOpenError
    monkeypatch.setattr(
        radarr,
        "lookup",
        AsyncMock(side_effect=CircuitBreakerOpenError("radarr", retry_after=18)),
    )
    res_direct = await prepare_download_media(
        _ctx(owner, db, locale=locale),
        title="Arrival",
        media_type="movie",
    )
    assert res_direct["ok"] is False
    assert res_direct["circuit_breaker_open"] is True
    assert res_direct["retryable"] is True
    assert res_direct["retry_after"] == 18
    assert "18" in res_direct["error"]

    # Cached inference path: CircuitBreakerOpenError
    res_inferred = await prepare_download_media(
        _ctx(owner, db, locale=locale),
        title="Arrival",
    )
    assert res_inferred["ok"] is False
    assert res_inferred["circuit_breaker_open"] is True
    assert res_inferred["retryable"] is True
    assert res_inferred["retry_after"] == 18

    # IntegrationError with raw host/secret: sanitized public_message only
    monkeypatch.setattr(
        radarr,
        "lookup",
        AsyncMock(
            side_effect=IntegrationError(
                "radarr",
                "HTTP 502 from http://192.168.1.50:7878/api?apikey=topsecret",
                status_code=502,
            )
        ),
    )
    res_err = await prepare_download_media(
        _ctx(owner, db, locale=locale),
        title="Arrival",
        media_type="movie",
    )
    assert res_err["ok"] is False
    assert res_err["error"] == "[radarr] HTTP 502"
    assert res_err["error_diagnosis"] == "[radarr] HTTP 502"
    assert "192.168.1.50" not in res_err["error"]
    assert "topsecret" not in res_err["error"]


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", ["en", "el"])
async def test_execute_download_media_maps_breaker_and_sanitizes_errors(
    owner: User,
    db,
    monkeypatch,
    locale: str,
):
    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))

    # CircuitBreakerOpenError -> structured retryable payload
    monkeypatch.setattr(
        radarr,
        "add_or_search_movie",
        AsyncMock(side_effect=CircuitBreakerOpenError("radarr", retry_after=27)),
    )
    res_breaker = await execute_download_media(
        _ctx(owner, db, locale=locale),
        {"title": "Arrival", "media_type": "movie", "tmdb_id": 329865},
    )
    assert res_breaker["ok"] is False
    assert res_breaker["retryable"] is True
    assert res_breaker["circuit_breaker_open"] is True
    assert res_breaker["retry_after"] == 27
    assert "27" in res_breaker["message"]
    assert "27" in res_breaker["error"]

    # IntegrationError -> sanitized public_message, no raw details
    monkeypatch.setattr(
        radarr,
        "add_or_search_movie",
        AsyncMock(
            side_effect=IntegrationError(
                "radarr",
                "HTTP 503 upstream body http://radarr.internal:7878/api?apikey=leaked",
                status_code=503,
            )
        ),
    )
    res_int = await execute_download_media(
        _ctx(owner, db, locale=locale),
        {"title": "Arrival", "media_type": "movie", "tmdb_id": 329865},
    )
    assert res_int["ok"] is False
    assert res_int["error"] == "[radarr] HTTP 503"
    assert "radarr.internal" not in res_int["error_diagnosis"]
    assert "leaked" not in res_int["message"]

    # Raw Exception -> generic sanitized message, no raw str(exc)
    monkeypatch.setattr(
        radarr,
        "add_or_search_movie",
        AsyncMock(side_effect=RuntimeError("Traceback internal host 10.9.8.7 secret=xyz")),
    )
    res_raw = await execute_download_media(
        _ctx(owner, db, locale=locale),
        {"title": "Arrival", "media_type": "movie", "tmdb_id": 329865},
    )
    assert res_raw["ok"] is False
    assert res_raw["error"] == "[radarr] request failed"
    assert "10.9.8.7" not in res_raw["error_diagnosis"]
    assert "xyz" not in res_raw["message"]


# ---------------------------------------------------------------------------
# 5. Dispatcher & confirmation executor in loop.py
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", ["en", "el"])
async def test_loop_dispatch_and_execute_confirmation_handle_circuit_breaker(
    viewer: User,
    db,
    monkeypatch,
    caplog,
    locale: str,
):
    ctx = _ctx(viewer, db, locale=locale)
    monkeypatch.setitem(
        handlers.READ_HANDLERS,
        "get_my_playback",
        AsyncMock(side_effect=CircuitBreakerOpenError("tautulli", retry_after=12)),
    )

    with caplog.at_level(logging.INFO, logger="app.agent"):
        dispatch_res = await _dispatch(ctx, "get_my_playback", {})

    assert dispatch_res["circuit_breaker_open"] is True
    assert dispatch_res["retryable"] is True
    assert dispatch_res["retry_after"] == 12
    assert "12" in dispatch_res["error"]
    assert [r for r in caplog.records if r.levelno >= logging.WARNING] == []

    monkeypatch.setitem(
        handlers.READ_HANDLERS,
        "get_my_playback",
        AsyncMock(side_effect=ServiceMaintenanceError("tautulli")),
    )
    maint_res = await _dispatch(ctx, "get_my_playback", {})
    assert maint_res["maintenance"] is True
    assert maint_res["retryable"] is True
    assert ("συντήρηση" if locale == "el" else "maintenance") in maint_res["error"].lower()

    # execute_confirmation releases pending token on unhandled CircuitBreakerOpenError
    token = pending.add(
        viewer.id or 0,
        1,
        {"kind": "download_media", "title": "Arrival", "media_type": "movie"},
    )
    monkeypatch.setitem(
        handlers.EXECUTE_HANDLERS,
        "download_media",
        AsyncMock(side_effect=CircuitBreakerOpenError("radarr", retry_after=29)),
    )
    try:
        exec_res = await execute_confirmation(ctx, token, None)
        assert pending.claim(token, viewer.id or 0) is not None
    finally:
        pending.consume(token)

    assert exec_res["ok"] is False
    assert exec_res["retryable"] is True
    assert exec_res["circuit_breaker_open"] is True
    assert exec_res["retry_after"] == 29
    assert "29" in exec_res["message"]
    assert exec_res["_confirmation_kind"] == "download_media"
