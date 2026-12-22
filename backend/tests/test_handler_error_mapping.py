"""Unit tests for centralized maintenance, circuit-breaker, and sanitized error mapping
across admin read/execution handlers, download handlers, and the agent dispatcher.
"""

from __future__ import annotations

import logging
from unittest.mock import AsyncMock

import pytest

from sqlmodel import select

from app import subtitles
from app.agent import handlers
from app.agent.handlers import (
    CIRCUIT_BREAKER_MODEL_NOTE,
    ToolContext,
    _subtitle_error,
    admin_get_all_quotas,
    admin_get_live_sessions,
    admin_get_pulsarr_approvals,
    execute_admin_fix_stuck_download,
    execute_admin_invite_plex_user,
    execute_admin_revert_subtitle_timing,
    execute_admin_review_pulsarr_approval,
    execute_download_media,
    prepare_admin_fix_stuck_download,
    prepare_download_media,
)
from app.agent.loop import _dispatch, execute_confirmation, pending
from app.integrations import downloads as downloads_mod
from app.integrations.arr import radarr, sonarr
from app.integrations.base import (
    CircuitBreakerOpenError,
    IntegrationError,
    ServiceMaintenanceError,
)
from app.integrations.maintainerr import maintainerr
from app.integrations.omnisub import (
    OmnisubCircuitBreakerOpenError,
    OmnisubMaintenanceError,
    omnisub,
)
from app.integrations.plex import plex
from app.integrations.plex_discover import plex_discover
from app.integrations.pulsarr import pulsarr
from app.integrations.qbittorrent import qbittorrent
from app.integrations.tautulli import tautulli
from app.media_requests import submit_watchlist_request
from app.models import RequestAudit, User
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


# ---------------------------------------------------------------------------
# 6. Real-handler deferred error propagation (EN + EL, no registry monkeypatching)
# ---------------------------------------------------------------------------


def _configure_client(monkeypatch, client, url: str = "http://service.test") -> None:
    monkeypatch.setattr(client, "base_url", url)
    if hasattr(client, "api_key"):
        monkeypatch.setattr(client, "api_key", "test-api-key")
    if hasattr(client, "token"):
        monkeypatch.setattr(client, "token", "test-token")


def _real_ctx(
    user: User,
    db,
    *,
    locale: str = "en",
    plex_token: str | None = "plex-tok",
    pulsarr_user_id: str | None = "pulsarr-42",
) -> ToolContext:
    user.locale = locale
    user.tautulli_user_id = user.tautulli_user_id or "42"
    user.pulsarr_user_id = pulsarr_user_id
    db.add(user)
    db.commit()
    db.refresh(user)
    ctx = ToolContext(user=user, session=db, conversation_id=1)
    ctx.plex_token = lambda: plex_token  # type: ignore[method-assign]
    return ctx


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", ["en", "el"])
@pytest.mark.parametrize(
    ("tool_name", "arguments", "service_name"),
    [
        ("get_my_playback", {}, "tautulli"),
        ("get_my_playback_history", {}, "tautulli"),
        ("get_server_load", {}, "tautulli"),
        ("get_media_tracks", {"title": "Dune"}, "plex"),
        ("get_download_status", {}, "radarr"),
        ("get_playback_logs", {}, "plex"),
        ("get_my_requests", {}, "pulsarr"),
        ("request_media", {"title": "Arrival"}, "plex-discover"),
        ("remove_from_watchlist", {"title": "Arrival"}, "plex-discover"),
        ("rescue_leaving_soon", {"title": "Arrival"}, "maintainerr"),
    ],
)
async def test_real_non_admin_read_and_prepare_handlers_propagate_circuit_breaker(
    viewer: User,
    db,
    monkeypatch,
    caplog,
    locale: str,
    tool_name: str,
    arguments: dict,
    service_name: str,
):
    ctx = _real_ctx(viewer, db, locale=locale)
    err = CircuitBreakerOpenError(service_name, retry_after=17)

    _configure_client(monkeypatch, tautulli, "http://tautulli.test")
    _configure_client(monkeypatch, plex, "http://plex.test")
    _configure_client(monkeypatch, pulsarr, "http://pulsarr.test")
    _configure_client(monkeypatch, maintainerr, "http://maintainerr.test")
    _configure_client(monkeypatch, radarr, "http://radarr.test")
    _configure_client(monkeypatch, sonarr, "http://sonarr.test")

    monkeypatch.setattr(tautulli, "get_user_sessions", AsyncMock(side_effect=err))
    monkeypatch.setattr(tautulli, "get_history", AsyncMock(side_effect=err), raising=False)
    monkeypatch.setattr(tautulli, "get_user_history", AsyncMock(side_effect=err), raising=False)
    monkeypatch.setattr(tautulli, "get_server_load", AsyncMock(side_effect=err))
    monkeypatch.setattr(tautulli, "get_users", AsyncMock(return_value=[]))
    monkeypatch.setattr(plex, "search", AsyncMock(side_effect=err))
    monkeypatch.setattr(plex, "get_server_log", AsyncMock(side_effect=err))
    monkeypatch.setattr(downloads_mod, "download_monitoring_configured", lambda: True)
    monkeypatch.setattr(
        downloads_mod,
        "get_filtered_download_telemetry",
        AsyncMock(side_effect=err),
    )
    monkeypatch.setattr(pulsarr, "get_user_requests", AsyncMock(side_effect=err))
    monkeypatch.setattr(pulsarr, "get_user_limit_summary", AsyncMock(side_effect=err))
    monkeypatch.setattr(plex_discover, "search", AsyncMock(side_effect=err))
    monkeypatch.setattr(plex_discover, "get_watchlist", AsyncMock(side_effect=err))
    monkeypatch.setattr(maintainerr, "get_leaving_soon", AsyncMock(side_effect=err))

    with caplog.at_level(logging.INFO, logger="app.agent"):
        result = await _dispatch(ctx, tool_name, arguments)

    assert result["circuit_breaker_open"] is True
    assert result["retryable"] is True
    assert result["retry_after"] == 17
    assert "17" in result["error"]
    assert "_options" not in result
    assert [r for r in caplog.records if r.levelno >= logging.WARNING] == []
    assert [r for r in caplog.records if r.levelno == logging.INFO]


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", ["en", "el"])
@pytest.mark.parametrize("error_kind", ["breaker", "maintenance"])
@pytest.mark.parametrize(
    ("kind", "payload", "service_name"),
    [
        (
            "request_media",
            {
                "kind": "request_media",
                "candidates": [{"title": "Arrival", "rating_key": "rk-arr", "media_type": "movie"}],
            },
            "plex-discover",
        ),
        (
            "remove_from_watchlist",
            {"kind": "remove_from_watchlist", "title": "Arrival", "rating_key": "rk-arr"},
            "plex-discover",
        ),
        (
            "rescue_leaving_soon",
            {
                "kind": "rescue_leaving_soon",
                "title": "Arrival",
                "media_server_id": "ms-1",
                "collection_id": 7,
            },
            "maintainerr",
        ),
        (
            "request_subtitles",
            {
                "kind": "request_subtitles",
                "item": {"media_type": "movie", "title": "Arrival", "tmdb_id": 329865},
            },
            "omnisub",
        ),
        (
            "fix_subtitle_timing",
            {
                "kind": "fix_subtitle_timing",
                "item": {"media_type": "movie", "title": "Arrival", "tmdb_id": 329865},
                "direction": "early",
                "amount_ms": 500,
            },
            "omnisub",
        ),
    ],
)
async def test_real_confirmation_executors_release_token_on_deferred_errors(
    viewer: User,
    db,
    monkeypatch,
    caplog,
    locale: str,
    error_kind: str,
    kind: str,
    payload: dict,
    service_name: str,
):
    ctx = _real_ctx(viewer, db, locale=locale)
    if service_name == "omnisub":
        err: IntegrationError = (
            OmnisubCircuitBreakerOpenError(retry_after=21)
            if error_kind == "breaker"
            else OmnisubMaintenanceError()
        )
    else:
        err = (
            CircuitBreakerOpenError(service_name, retry_after=21)
            if error_kind == "breaker"
            else ServiceMaintenanceError(service_name)
        )

    monkeypatch.setattr(plex_discover, "add_to_watchlist", AsyncMock(side_effect=err))
    monkeypatch.setattr(
        "app.agent.handlers.remove_watchlist_request",
        AsyncMock(side_effect=err),
    )
    monkeypatch.setattr(maintainerr, "rescue_item", AsyncMock(side_effect=err))
    monkeypatch.setattr(subtitles, "submit", AsyncMock(side_effect=err))
    monkeypatch.setattr(subtitles, "shift_timing", AsyncMock(side_effect=err))

    token = pending.add(viewer.id or 0, 77, payload)
    choice = 0 if kind == "request_media" else None
    try:
        with caplog.at_level(logging.INFO, logger="app"):
            result = await execute_confirmation(ctx, token, choice=choice)
        assert pending.claim(token, viewer.id or 0) is not None
    finally:
        pending.consume(token)

    assert result["ok"] is False
    assert result["retryable"] is True
    assert result["conversation_id"] == 77
    assert result["_confirmation_kind"] == kind
    if error_kind == "breaker":
        assert result["circuit_breaker_open"] is True
        assert result["retry_after"] == 21
        assert "21" in result["message"]
    else:
        assert result["maintenance"] is True
        assert ("συντήρηση" if locale == "el" else "maintenance") in result["message"].lower()

    assert [r for r in caplog.records if r.levelno >= logging.WARNING] == []
    if kind == "request_media":
        audits = db.exec(select(RequestAudit)).all()
        assert audits == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "exc",
    [
        ServiceMaintenanceError("plex-discover"),
        CircuitBreakerOpenError("plex-discover", retry_after=19),
    ],
)
async def test_submit_watchlist_request_propagates_deferred_errors_without_audit_row(
    viewer: User,
    db,
    monkeypatch,
    caplog,
    exc: IntegrationError,
):
    monkeypatch.setattr(plex_discover, "add_to_watchlist", AsyncMock(side_effect=exc))

    with caplog.at_level(logging.WARNING, logger="app.media_requests"):
        with pytest.raises(type(exc)):
            await submit_watchlist_request(
                viewer,
                db,
                rating_key="rk-42",
                title="Dune",
                media_type="movie",
                plex_token="plex-tok",
                record_error_audit=True,
            )

    assert db.exec(select(RequestAudit)).all() == []
    assert [r for r in caplog.records if r.levelno >= logging.WARNING] == []


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", ["en", "el"])
async def test_subtitle_error_and_real_subtitle_handlers_map_circuit_breaker(
    viewer: User,
    db,
    monkeypatch,
    caplog,
    locale: str,
):
    err = OmnisubCircuitBreakerOpenError(retry_after=23)
    with caplog.at_level(logging.INFO, logger="app.agent"):
        direct = _subtitle_error(err, locale)

    assert direct["circuit_breaker_open"] is True
    assert direct["retryable"] is True
    assert direct["retry_after"] == 23
    assert direct["note"] == CIRCUIT_BREAKER_MODEL_NOTE
    assert "23" in direct["error"]
    assert [r for r in caplog.records if r.levelno >= logging.WARNING] == []

    caplog.clear()
    ctx = _real_ctx(viewer, db, locale=locale)
    _configure_client(monkeypatch, omnisub, "http://omnisub.test")
    movie_item = {
        "media_type": "movie",
        "title": "Arrival",
        "year": 2016,
        "tmdb_id": 329865,
    }
    show_item = {
        "media_type": "show",
        "title": "Severance",
        "year": 2022,
        "tvdb_id": 371980,
        "seasons": [
            {"season": 1, "episode_file_count": 9},
            {"season": 2, "episode_file_count": 10},
        ],
    }
    monkeypatch.setattr(subtitles, "lookup", AsyncMock(side_effect=err))
    monkeypatch.setattr(subtitles, "show_plan", AsyncMock(side_effect=err))

    with caplog.at_level(logging.INFO, logger="app.agent"):
        monkeypatch.setattr(subtitles, "find_library_titles", AsyncMock(return_value=[movie_item]))
        check_res = await _dispatch(ctx, "check_subtitles", {"title": "Arrival"})
        req_res = await _dispatch(ctx, "request_subtitles", {"title": "Arrival"})
        fix_res = await _dispatch(
            ctx,
            "fix_subtitle_timing",
            {"title": "Arrival", "direction": "early", "amount_ms": 500},
        )
        monkeypatch.setattr(subtitles, "find_library_titles", AsyncMock(return_value=[show_item]))
        whole_show_res = await _dispatch(
            ctx,
            "request_subtitles",
            {"title": "Severance", "media_type": "show"},
        )

    for res in (check_res, req_res, fix_res, whole_show_res):
        assert res["circuit_breaker_open"] is True
        assert res["retryable"] is True
        assert res["retry_after"] == 23
        assert res["note"] == CIRCUIT_BREAKER_MODEL_NOTE
        assert "23" in res["error"]
    assert [r for r in caplog.records if r.levelno >= logging.WARNING] == []


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", ["en", "el"])
async def test_check_media_all_and_partial_circuit_breaker(
    viewer: User,
    db,
    monkeypatch,
    caplog,
    locale: str,
):
    ctx = _real_ctx(viewer, db, locale=locale)
    _configure_client(monkeypatch, radarr, "http://radarr.test")
    _configure_client(monkeypatch, sonarr, "http://sonarr.test")
    _configure_client(monkeypatch, plex, "http://plex.test")
    monkeypatch.setattr(pulsarr, "base_url", None)

    # All queried services in cooldown -> structured cooldown payload, zero warnings
    monkeypatch.setattr(
        radarr, "describe", AsyncMock(side_effect=CircuitBreakerOpenError("radarr", retry_after=12))
    )
    monkeypatch.setattr(
        sonarr, "describe", AsyncMock(side_effect=CircuitBreakerOpenError("sonarr", retry_after=28))
    )
    monkeypatch.setattr(
        plex, "search", AsyncMock(side_effect=CircuitBreakerOpenError("plex", retry_after=15))
    )

    with caplog.at_level(logging.INFO, logger="app.agent"):
        all_res = await _dispatch(ctx, "check_media", {"title": "Arrival"})

    assert all_res["circuit_breaker_open"] is True
    assert all_res["retryable"] is True
    assert all_res["retry_after"] == 28
    assert "28" in all_res["error"]
    assert "_options" not in all_res
    assert [r for r in caplog.records if r.levelno >= logging.WARNING] == []

    # Partial cooldown: radarr cooling down while sonarr & plex succeed
    caplog.clear()
    monkeypatch.setattr(
        sonarr,
        "describe",
        AsyncMock(
            return_value={
                "title": "Severance",
                "year": 2022,
                "media_type": "show",
                "available": True,
                "in_library": True,
                "seasons": [],
            }
        ),
    )
    monkeypatch.setattr(
        plex,
        "search",
        AsyncMock(return_value=[{"title": "Severance", "year": 2022, "media_type": "show"}]),
    )
    monkeypatch.setattr(sonarr, "get_tags", AsyncMock(return_value=[]))

    with caplog.at_level(logging.INFO, logger="app.agent"):
        partial_res = await _dispatch(ctx, "check_media", {"title": "Severance"})

    assert partial_res["found"] is True
    assert partial_res["title"] == "Severance"
    assert partial_res["circuit_breaker_open"] is True
    assert partial_res["retry_after"] == 12
    assert "12" in partial_res["circuit_breaker_note"]
    assert "partial" not in partial_res
    assert "_options" not in partial_res
    assert [r for r in caplog.records if r.levelno >= logging.WARNING] == []


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", ["en", "el"])
async def test_get_my_requests_partial_watchlist_fallback_and_limit_cooldown(
    viewer: User,
    db,
    monkeypatch,
    caplog,
    locale: str,
):
    _configure_client(monkeypatch, pulsarr, "http://pulsarr.test")

    # Case 1: ensure_pulsarr_user_id raises CircuitBreakerOpenError, watchlist succeeds
    ctx_unlinked = _real_ctx(viewer, db, locale=locale, pulsarr_user_id=None)
    monkeypatch.setattr(
        "app.agent.handlers.ensure_pulsarr_user_id",
        AsyncMock(side_effect=CircuitBreakerOpenError("pulsarr", retry_after=14)),
    )
    monkeypatch.setattr(
        plex_discover,
        "get_watchlist",
        AsyncMock(return_value=[{"title": "Dune", "year": 2021, "media_type": "movie", "rating_key": "rk-1"}]),
    )
    monkeypatch.setattr(
        "app.agent.handlers._enrich_watchlist_items",
        AsyncMock(return_value=[{"title": "Dune", "year": 2021, "media_type": "movie", "rating_key": "rk-1", "on_server": False}]),
    )

    with caplog.at_level(logging.INFO, logger="app.agent"):
        fb_res = await _dispatch(ctx_unlinked, "get_my_requests", {})

    assert fb_res["circuit_breaker_open"] is True
    assert fb_res["retry_after"] == 14
    assert fb_res["watchlist"]
    assert "14" in fb_res["note"]
    assert [r for r in caplog.records if r.levelno >= logging.WARNING] == []

    # Case 2: requests succeed, limit summary raises CircuitBreakerOpenError
    caplog.clear()
    ctx_linked = _real_ctx(viewer, db, locale=locale, pulsarr_user_id="pulsarr-42")
    monkeypatch.setattr(
        "app.agent.handlers.ensure_pulsarr_user_id",
        AsyncMock(return_value="pulsarr-42"),
    )
    monkeypatch.setattr(
        pulsarr,
        "get_user_requests",
        AsyncMock(return_value=[{"title": "Arrival", "media_type": "movie", "status": "approved"}]),
    )
    monkeypatch.setattr(
        pulsarr,
        "get_user_limit_summary",
        AsyncMock(side_effect=CircuitBreakerOpenError("pulsarr", retry_after=22)),
    )

    with caplog.at_level(logging.INFO, logger="app.agent"):
        lim_res = await _dispatch(ctx_linked, "get_my_requests", {})

    assert lim_res["requests"]
    assert lim_res["circuit_breaker_open"] is True
    assert lim_res["retry_after"] == 22
    assert "22" in lim_res["note"]
    assert [r for r in caplog.records if r.levelno >= logging.WARNING] == []


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", ["en", "el"])
@pytest.mark.parametrize("error_kind", ["maintenance", "breaker"])
async def test_prepare_admin_fix_stuck_download_reports_deferred_backends_instead_of_not_found(
    owner: User,
    db,
    monkeypatch,
    caplog,
    locale: str,
    error_kind: str,
):
    ctx = _real_ctx(owner, db, locale=locale)
    _configure_client(monkeypatch, radarr, "http://radarr.test")
    _configure_client(monkeypatch, sonarr, "http://sonarr.test")
    _configure_client(monkeypatch, qbittorrent, "http://qbit.test")

    radarr_err: IntegrationError = (
        ServiceMaintenanceError("radarr")
        if error_kind == "maintenance"
        else CircuitBreakerOpenError("radarr", retry_after=31)
    )
    qbit_err: IntegrationError = (
        ServiceMaintenanceError("qbittorrent")
        if error_kind == "maintenance"
        else CircuitBreakerOpenError("qbittorrent", retry_after=31)
    )

    # 1. blocklist_and_research when admin_ops.get_downloads and radarr.get_queue are deferred
    monkeypatch.setattr(
        admin_ops,
        "get_downloads",
        AsyncMock(
            side_effect=AdminOpsError(
                "upstream",
                "downloads deferred",
                public_message=radarr_err.public_message,
                cause=radarr_err,
            )
        ),
    )
    monkeypatch.setattr(radarr, "get_queue", AsyncMock(side_effect=radarr_err))
    monkeypatch.setattr(sonarr, "get_queue", AsyncMock(return_value=[]))

    with caplog.at_level(logging.INFO, logger="app.agent"):
        arr_res = await prepare_admin_fix_stuck_download(
            ctx,
            "Dune",
            "blocklist_and_research",
            media_type="movie",
        )

    assert "no active or stuck download" not in arr_res["error"].lower()
    assert arr_res["retryable"] is True
    if error_kind == "maintenance":
        assert arr_res["maintenance"] is True
        assert ("συντήρηση" if locale == "el" else "maintenance") in arr_res["error"].lower()
    else:
        assert arr_res["circuit_breaker_open"] is True
        assert arr_res["retry_after"] == 31
        assert "31" in arr_res["error"]
    assert [r for r in caplog.records if r.levelno >= logging.WARNING] == []

    # 2. resume_torrent when qBittorrent is deferred
    caplog.clear()
    monkeypatch.setattr(
        admin_ops,
        "get_downloads",
        AsyncMock(
            side_effect=AdminOpsError(
                "upstream",
                "qbit deferred",
                public_message=qbit_err.public_message,
                cause=qbit_err,
            )
        ),
    )
    monkeypatch.setattr(radarr, "get_queue", AsyncMock(return_value=[]))
    monkeypatch.setattr(qbittorrent, "find_download", AsyncMock(side_effect=qbit_err))

    with caplog.at_level(logging.INFO, logger="app.agent"):
        qbit_res = await prepare_admin_fix_stuck_download(
            ctx,
            "Dune",
            "resume_torrent",
        )

    assert "no active or stuck download" not in qbit_res["error"].lower()
    assert qbit_res["retryable"] is True
    if error_kind == "maintenance":
        assert qbit_res["maintenance"] is True
        assert ("συντήρηση" if locale == "el" else "maintenance") in qbit_res["error"].lower()
    else:
        assert qbit_res["circuit_breaker_open"] is True
        assert qbit_res["retry_after"] == 31
        assert "31" in qbit_res["error"]
    assert [r for r in caplog.records if r.levelno >= logging.WARNING] == []

