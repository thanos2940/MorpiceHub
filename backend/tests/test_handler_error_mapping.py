"""Unit tests for centralized maintenance, circuit-breaker, and sanitized error mapping
across admin read/execution handlers, download handlers, and the agent dispatcher.
"""

from __future__ import annotations

import logging
from unittest.mock import AsyncMock

import httpx
import pytest

from sqlmodel import select

from app import subtitles
from app.agent import handlers
from app.agent.handlers import (
    CIRCUIT_BREAKER_MODEL_NOTE,
    MAINTENANCE_MODEL_NOTE,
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
from app.security import encrypt_token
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


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", ["en", "el"])
async def test_admin_get_all_quotas_maps_open_circuit_breaker_full_and_partial(
    owner: User,
    db,
    monkeypatch,
    locale: str,
):
    # 1. Fully blocked by open circuit breaker -> returns build_circuit_breaker_tool_result.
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
                    }
                ],
                "degraded": {"pulsarr": "[pulsarr] temporarily unavailable (retry in 30s)"},
                "circuit_breaker_open": True,
                "retry_after": 30,
            }
        ),
    )

    res_full = await admin_get_all_quotas(_ctx(owner, db, locale=locale))
    assert res_full["circuit_breaker_open"] is True
    assert res_full["retryable"] is True
    assert res_full["retry_after"] == 30
    assert res_full["note"] == CIRCUIT_BREAKER_MODEL_NOTE
    assert "30" in res_full["error"]
    assert "_widgets" not in res_full
    if locale == "el":
        assert "δευτερόλεπτα" in res_full["error"]
    else:
        assert "cooling down" in res_full["error"].lower()

    # 2. Partially degraded (bulk quota succeeded, held-count fallback hit open breaker).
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
                        "quota": {"movie": {"used": 1, "limit": 5, "remaining": 4, "exceeded": False}},
                        "pending_held": {"movie": 0, "show": 0},
                    }
                ],
                "degraded": {"pulsarr": "[pulsarr] temporarily unavailable (retry in 18s)"},
                "circuit_breaker_open": True,
                "retry_after": 18,
            }
        ),
    )

    res_partial = await admin_get_all_quotas(_ctx(owner, db, locale=locale))
    assert res_partial["configured"] is True
    assert res_partial["count"] == 1
    assert res_partial["circuit_breaker_open"] is True
    assert res_partial["retryable"] is True
    assert res_partial["retry_after"] == 18
    assert res_partial["note"] == CIRCUIT_BREAKER_MODEL_NOTE
    assert "18" in res_partial["circuit_breaker_note"]
    assert "_widgets" in res_partial
    if locale == "el":
        assert "δευτερόλεπτα" in res_partial["circuit_breaker_note"]
    else:
        assert "cooling down" in res_partial["circuit_breaker_note"].lower()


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


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", ["en", "el"])
async def test_admin_live_sessions_and_approvals_return_localized_maintenance_result(
    owner: User,
    db,
    monkeypatch,
    locale: str,
):
    ctx = _ctx(owner, db, locale=locale)

    # 1. admin_get_live_sessions during maintenance -> build_maintenance_tool_result.
    monkeypatch.setattr(
        admin_ops,
        "get_live_sessions",
        AsyncMock(
            return_value={
                "available": False,
                "maintenance": True,
                "sessions": [],
                "server_load": None,
            }
        ),
    )
    res_sessions = await admin_get_live_sessions(ctx)
    assert res_sessions["maintenance"] is True
    assert res_sessions["retryable"] is True
    assert res_sessions["note"] == MAINTENANCE_MODEL_NOTE
    assert ("συντήρηση" if locale == "el" else "maintenance") in res_sessions["error"].lower()

    # 2. admin_get_live_sessions when unconfigured (no maintenance) -> unchanged dict.
    unconfigured = {"available": False, "sessions": [], "server_load": None}
    monkeypatch.setattr(admin_ops, "get_live_sessions", AsyncMock(return_value=unconfigured))
    assert await admin_get_live_sessions(ctx) == unconfigured

    # 3. admin_get_pulsarr_approvals during maintenance -> build_maintenance_tool_result.
    monkeypatch.setattr(
        admin_ops,
        "get_pulsarr_approvals",
        AsyncMock(
            return_value={
                "configured": True,
                "maintenance": True,
                "approvals": [],
                "stats": {},
            }
        ),
    )
    res_approvals = await admin_get_pulsarr_approvals(ctx)
    assert res_approvals["maintenance"] is True
    assert res_approvals["retryable"] is True
    assert res_approvals["note"] == MAINTENANCE_MODEL_NOTE
    assert ("συντήρηση" if locale == "el" else "maintenance") in res_approvals["error"].lower()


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
    assert res_err["retryable"] is True
    assert "192.168.1.50" not in res_err["error"]
    assert "topsecret" not in res_err["error"]
    assert "Radarr" not in res_err["message"]
    assert "Sonarr" not in res_err["message"]
    if locale == "el":
        assert "η διαχείριση ταινιών" in res_err["message"]
    else:
        assert "the movie manager" in res_err["message"]


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", ["en", "el"])
async def test_prepare_download_media_propagates_sonarr_inference_failures(
    owner: User,
    db,
    monkeypatch,
    locale: str,
):
    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: True))
    monkeypatch.setattr(radarr, "lookup", AsyncMock(return_value=[]))

    # 1. Sonarr in maintenance while Radarr returns [] -> re-raises to _dispatch
    monkeypatch.setattr(
        sonarr,
        "lookup",
        AsyncMock(side_effect=ServiceMaintenanceError("sonarr")),
    )
    with pytest.raises(ServiceMaintenanceError) as exc_info:
        await prepare_download_media(_ctx(owner, db, locale=locale), title="Severance")
    assert exc_info.value.service == "sonarr"

    dispatched = await _dispatch(
        _ctx(owner, db, locale=locale),
        "download_media",
        {"title": "Severance"},
    )
    assert dispatched["maintenance"] is True
    assert dispatched["retryable"] is True
    assert dispatched["note"] == MAINTENANCE_MODEL_NOTE
    assert "Sonarr" not in dispatched["error"]
    assert "Radarr" not in dispatched["error"]
    if locale == "el":
        assert "Η διαχείριση σειρών" in dispatched["error"]
    else:
        assert "The series manager" in dispatched["error"]

    # 2. Sonarr circuit breaker open while Radarr returns [] -> structured breaker failure
    monkeypatch.setattr(
        sonarr,
        "lookup",
        AsyncMock(side_effect=CircuitBreakerOpenError("sonarr", retry_after=22)),
    )
    res_breaker = await prepare_download_media(
        _ctx(owner, db, locale=locale),
        title="Severance",
    )
    assert res_breaker["ok"] is False
    assert res_breaker["service"] == "sonarr"
    assert res_breaker["circuit_breaker_open"] is True
    assert res_breaker["retryable"] is True
    assert res_breaker["retry_after"] == 22
    assert "22" in res_breaker["error"]
    assert "Sonarr" not in res_breaker["error"]
    assert "Radarr" not in res_breaker["error"]

    # 3. Sonarr IntegrationError while Radarr returns [] -> localized retryable failure
    monkeypatch.setattr(
        sonarr,
        "lookup",
        AsyncMock(
            side_effect=IntegrationError(
                "sonarr",
                "HTTP 503 from http://sonarr.internal:8989/api?apikey=secret",
                status_code=503,
            )
        ),
    )
    res_err = await prepare_download_media(
        _ctx(owner, db, locale=locale),
        title="Severance",
    )
    assert res_err["ok"] is False
    assert res_err["service"] == "sonarr"
    assert res_err["retryable"] is True
    assert res_err["error"] == "[sonarr] HTTP 503"
    assert res_err["error_diagnosis"] == "[sonarr] HTTP 503"
    assert "sonarr.internal" not in res_err["message"]
    assert "secret" not in res_err["message"]
    assert "Sonarr" not in res_err["message"]
    assert "Radarr" not in res_err["message"]
    if locale == "el":
        assert "η διαχείριση σειρών" in res_err["message"]
    else:
        assert "the series manager" in res_err["message"]


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", ["en", "el"])
async def test_prepare_download_media_localizes_unconfigured_not_found_and_lookup_errors(
    owner: User,
    db,
    monkeypatch,
    locale: str,
):
    # 1. Both unconfigured -> localized movie-manager unconfigured message
    monkeypatch.setattr(type(radarr), "configured", property(lambda self: False))
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: False))
    res_unconf_rad = await prepare_download_media(
        _ctx(owner, db, locale=locale),
        title="Arrival",
    )
    assert res_unconf_rad["ok"] is False
    assert res_unconf_rad["service"] == "radarr"
    assert res_unconf_rad["retryable"] is False
    assert res_unconf_rad["error"] == "Radarr is not configured on this server."
    assert res_unconf_rad["error_diagnosis"] == "Radarr is not configured on this server."
    assert "Radarr" not in res_unconf_rad["message"]
    assert "Sonarr" not in res_unconf_rad["message"]
    if locale == "el":
        assert res_unconf_rad["message"] == "Η διαχείριση ταινιών δεν έχει ρυθμιστεί σε αυτόν τον διακομιστή."
    else:
        assert res_unconf_rad["message"] == "The movie manager is not configured on this server."

    # 2. Explicit show unconfigured -> localized series-manager unconfigured message
    res_unconf_son = await prepare_download_media(
        _ctx(owner, db, locale=locale),
        title="Severance",
        media_type="show",
    )
    assert res_unconf_son["ok"] is False
    assert res_unconf_son["service"] == "sonarr"
    assert res_unconf_son["retryable"] is False
    assert res_unconf_son["error"] == "Sonarr is not configured on this server."
    assert res_unconf_son["error_diagnosis"] == "Sonarr is not configured on this server."
    assert "Radarr" not in res_unconf_son["message"]
    assert "Sonarr" not in res_unconf_son["message"]
    if locale == "el":
        assert res_unconf_son["message"] == "Η διαχείριση σειρών δεν έχει ρυθμιστεί σε αυτόν τον διακομιστή."
    else:
        assert res_unconf_son["message"] == "The series manager is not configured on this server."

    # 3. Only Sonarr configured and returns [] -> localized series-manager not-found (not false Radarr unconfigured)
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: True))
    monkeypatch.setattr(sonarr, "lookup", AsyncMock(return_value=[]))
    res_sonarr_only_nf = await prepare_download_media(
        _ctx(owner, db, locale=locale),
        title="Unknown Show",
    )
    assert res_sonarr_only_nf["ok"] is False
    assert res_sonarr_only_nf["service"] == "sonarr"
    assert res_sonarr_only_nf["retryable"] is False
    assert res_sonarr_only_nf["error"] == "Not found on Sonarr lookup for Unknown Show."
    assert res_sonarr_only_nf["error_diagnosis"] == "Not found on Sonarr lookup for Unknown Show."
    assert "Radarr" not in res_sonarr_only_nf["message"]
    assert "Sonarr" not in res_sonarr_only_nf["message"]
    if locale == "el":
        assert res_sonarr_only_nf["message"] == "Δεν βρέθηκε το «Unknown Show» στη διαχείριση σειρών."
    else:
        assert res_sonarr_only_nf["message"] == "Could not find Unknown Show in the series manager."

    # 4. Both configured and both return [] -> localized movie-manager not-found
    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(radarr, "lookup", AsyncMock(return_value=[]))
    res_both_nf = await prepare_download_media(
        _ctx(owner, db, locale=locale),
        title="Unknown Movie",
    )
    assert res_both_nf["ok"] is False
    assert res_both_nf["service"] == "radarr"
    assert res_both_nf["retryable"] is False
    assert res_both_nf["error"] == "Not found on Radarr lookup for Unknown Movie."
    assert res_both_nf["error_diagnosis"] == "Not found on Radarr lookup for Unknown Movie."
    assert "Radarr" not in res_both_nf["message"]
    assert "Sonarr" not in res_both_nf["message"]
    if locale == "el":
        assert res_both_nf["message"] == "Δεν βρέθηκε το «Unknown Movie» στη διαχείριση ταινιών."
    else:
        assert res_both_nf["message"] == "Could not find Unknown Movie in the movie manager."

    # 5. IntegrationError during get_by_external_id -> localized retryable message
    monkeypatch.setattr(
        radarr,
        "lookup",
        AsyncMock(return_value=[{"title": "Arrival", "year": 2016, "tmdbId": 329865}]),
    )
    monkeypatch.setattr(
        radarr,
        "get_by_external_id",
        AsyncMock(side_effect=IntegrationError("radarr", "HTTP 500", status_code=500)),
    )
    res_lib_err = await prepare_download_media(
        _ctx(owner, db, locale=locale),
        title="Arrival",
        media_type="movie",
    )
    assert res_lib_err["ok"] is False
    assert res_lib_err["service"] == "radarr"
    assert res_lib_err["retryable"] is True
    assert res_lib_err["error"] == "[radarr] HTTP 500"
    assert res_lib_err["error_diagnosis"] == "[radarr] HTTP 500"
    assert "Radarr" not in res_lib_err["message"]
    assert "Sonarr" not in res_lib_err["message"]
    if locale == "el":
        assert "η διαχείριση ταινιών" in res_lib_err["message"]
    else:
        assert "the movie manager" in res_lib_err["message"]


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
    if locale == "el":
        assert "Δεν μπόρεσα να ξεκινήσω αναζήτηση" in res_int["message"]
        assert "η διαχείριση ταινιών" in res_int["message"]
        assert "Radarr" not in res_int["message"]
        assert "HTTP 503" not in res_int["message"]
        assert "[radarr]" not in res_int["message"]
        assert "Δεν μπόρεσα να ξεκινήσω αναζήτηση" in res_raw["message"]
        assert "στη διαχείριση ταινιών" in res_raw["message"]
        assert "Radarr" not in res_raw["message"]
        assert "request failed" not in res_raw["message"]
        assert "[radarr]" not in res_raw["message"]
    else:
        assert "the movie manager" in res_int["message"]
        assert "Radarr" not in res_int["message"]
        assert "[radarr]" not in res_int["message"]
        assert "the movie manager" in res_raw["message"]
        assert "Radarr" not in res_raw["message"]
        assert "[radarr]" not in res_raw["message"]

    # TimeoutException & TransportError -> localized user message while keeping raw error/diagnosis
    monkeypatch.setattr(
        radarr,
        "add_or_search_movie",
        AsyncMock(side_effect=httpx.ReadTimeout("timed out")),
    )
    res_timeout = await execute_download_media(
        _ctx(owner, db, locale=locale),
        {"title": "Arrival", "media_type": "movie", "tmdb_id": 329865},
    )
    assert res_timeout["ok"] is False
    assert res_timeout["error"] == "[radarr] timed out"
    assert res_timeout["error_diagnosis"] == "Service error (Radarr): [radarr] timed out"
    if locale == "el":
        assert "η διαχείριση ταινιών δεν απάντησε εγκαίρως" in res_timeout["message"]
        assert "Radarr" not in res_timeout["message"]
        assert "timed out" not in res_timeout["message"]
        assert "[radarr]" not in res_timeout["message"]
    else:
        assert "the movie manager timed out" in res_timeout["message"]
        assert "Radarr" not in res_timeout["message"]
        assert "[radarr]" not in res_timeout["message"]

    monkeypatch.setattr(
        radarr,
        "add_or_search_movie",
        AsyncMock(side_effect=httpx.ConnectError("connection refused")),
    )
    res_transport = await execute_download_media(
        _ctx(owner, db, locale=locale),
        {"title": "Arrival", "media_type": "movie", "tmdb_id": 329865},
    )
    assert res_transport["ok"] is False
    assert res_transport["error"] == "[radarr] unreachable"
    assert res_transport["error_diagnosis"] == "Service error (Radarr): [radarr] unreachable"
    if locale == "el":
        assert "η διαχείριση ταινιών δεν είναι προσβάσιμη" in res_transport["message"]
        assert "Radarr" not in res_transport["message"]
        assert "unreachable" not in res_transport["message"]
        assert "[radarr]" not in res_transport["message"]
    else:
        assert "the movie manager is currently unreachable" in res_transport["message"]
        assert "Radarr" not in res_transport["message"]
        assert "[radarr]" not in res_transport["message"]


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", ["en", "el"])
async def test_execute_download_media_not_configured_returns_localized_message(
    owner: User,
    db,
    monkeypatch,
    locale: str,
):
    monkeypatch.setattr(type(radarr), "configured", property(lambda self: False))
    res = await execute_download_media(
        _ctx(owner, db, locale=locale),
        {"title": "Arrival", "media_type": "movie", "tmdb_id": 329865},
    )
    assert res["ok"] is False
    assert res["service"] == "radarr"
    assert res["error"] == "Radarr is not configured on this server."
    assert res["error_diagnosis"] == "Radarr is not configured on this server."
    assert res["message"]
    if locale == "el":
        assert res["message"] == "Η διαχείριση ταινιών δεν έχει ρυθμιστεί σε αυτόν τον διακομιστή."
    else:
        assert res["message"] == "The movie manager is not configured on this server."

    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: False))
    res_show = await execute_download_media(
        _ctx(owner, db, locale=locale),
        {"title": "Severance", "media_type": "show", "tvdb_id": 371980},
    )
    assert res_show["ok"] is False
    assert res_show["service"] == "sonarr"
    assert res_show["error"] == "Sonarr is not configured on this server."
    assert res_show["error_diagnosis"] == "Sonarr is not configured on this server."
    if locale == "el":
        assert res_show["message"] == "Η διαχείριση σειρών δεν έχει ρυθμιστεί σε αυτόν τον διακομιστή."
    else:
        assert res_show["message"] == "The series manager is not configured on this server."


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", ["en", "el"])
async def test_execute_download_media_sonarr_plain_language_error_labels(
    owner: User,
    db,
    monkeypatch,
    locale: str,
):
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: True))

    monkeypatch.setattr(
        sonarr,
        "add_or_search_series",
        AsyncMock(side_effect=IntegrationError("sonarr", "HTTP 500 upstream", status_code=500)),
    )
    res_int = await execute_download_media(
        _ctx(owner, db, locale=locale),
        {"title": "Severance", "media_type": "show", "tvdb_id": 371980},
    )
    assert res_int["ok"] is False
    assert res_int["service"] == "sonarr"
    assert res_int["error"] == "[sonarr] HTTP 500"
    assert res_int["error_diagnosis"] == "Service error (Sonarr): [sonarr] HTTP 500"
    assert "Sonarr" not in res_int["message"]

    monkeypatch.setattr(
        sonarr,
        "add_or_search_series",
        AsyncMock(side_effect=httpx.ConnectError("connection refused")),
    )
    res_conn = await execute_download_media(
        _ctx(owner, db, locale=locale),
        {"title": "Severance", "media_type": "show", "tvdb_id": 371980},
    )
    assert res_conn["error"] == "[sonarr] unreachable"
    assert res_conn["error_diagnosis"] == "Service error (Sonarr): [sonarr] unreachable"
    assert "Sonarr" not in res_conn["message"]

    monkeypatch.setattr(
        sonarr,
        "add_or_search_series",
        AsyncMock(side_effect=RuntimeError("boom")),
    )
    res_raw = await execute_download_media(
        _ctx(owner, db, locale=locale),
        {"title": "Severance", "media_type": "show", "tvdb_id": 371980},
    )
    assert res_raw["error"] == "[sonarr] request failed"
    assert res_raw["error_diagnosis"] == "Service error (Sonarr): [sonarr] request failed"
    assert "Sonarr" not in res_raw["message"]

    if locale == "el":
        assert "η διαχείριση σειρών επέστρεψε σφάλμα" in res_int["message"]
        assert "η διαχείριση σειρών δεν είναι προσβάσιμη" in res_conn["message"]
        assert "στη διαχείριση σειρών" in res_raw["message"]
    else:
        assert "the series manager returned an error" in res_int["message"]
        assert "the series manager is currently unreachable" in res_conn["message"]
        assert "the series manager" in res_raw["message"]


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", ["en", "el"])
async def test_execute_download_media_localizes_unrecognized_warning_and_greek_failure_receipt(
    owner: User,
    db,
    monkeypatch,
    locale: str,
):
    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))

    # Unrecognized warning without warning_code -> safe localized fallback, no raw exception text
    monkeypatch.setattr(
        radarr,
        "add_or_search_movie",
        AsyncMock(
            return_value={
                "ok": True,
                "status": "searched_existing",
                "action": "searched_existing",
                "already_existed": True,
                "movie_id": 77,
                "title": "Arrival",
                "year": 2016,
                "has_file": False,
                "monitored": True,
                "search_initiated": True,
                "warning": "Raw English internal warning: HTTP 500",
            }
        ),
    )
    res_warn = await execute_download_media(
        _ctx(owner, db, locale=locale),
        {"title": "Arrival", "media_type": "movie", "tmdb_id": 329865},
    )
    assert res_warn["ok"] is True
    assert res_warn["warning"] == "Raw English internal warning: HTTP 500"
    assert "Raw English internal warning" not in res_warn["message"]
    assert "HTTP 500" not in res_warn["message"]
    if locale == "el":
        assert "Προειδοποίηση:" in res_warn["message"]
        assert "Ορισμένες ρυθμίσεις δεν μπόρεσαν να ενημερωθούν αυτόματα." in res_warn["message"]
    else:
        assert "Warning:" in res_warn["message"]
        assert "Some library settings could not be updated automatically." in res_warn["message"]

    # Non-ok upstream response -> Greek receipt must not splice raw English error, error_diagnosis preserved
    monkeypatch.setattr(
        radarr,
        "add_or_search_movie",
        AsyncMock(
            return_value={
                "ok": False,
                "already_existed": True,
                "title": "Arrival",
                "year": 2016,
                "has_file": False,
                "error": "Indexer rate limit exceeded",
            }
        ),
    )
    res_fail = await execute_download_media(
        _ctx(owner, db, locale=locale),
        {"title": "Arrival", "media_type": "movie", "tmdb_id": 329865},
    )
    assert res_fail["ok"] is False
    assert res_fail["error_diagnosis"] == "Indexer rate limit exceeded"
    if locale == "el":
        assert "Indexer rate limit exceeded" not in res_fail["message"]
        assert "Δεν μπόρεσα να ξεκινήσω αναζήτηση για το «Arrival»." in res_fail["message"]
    else:
        assert "Could not start a search for Arrival: Indexer rate limit exceeded" == res_fail["message"]


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", ["en", "el"])
@pytest.mark.parametrize(
    ("media_type", "client_obj", "service_name", "lookup_item"),
    [
        ("movie", radarr, "radarr", {"title": "Arrival", "year": 2016, "tmdbId": 329865}),
        ("show", sonarr, "sonarr", {"title": "Severance", "year": 2022, "tvdbId": 371980}),
    ],
)
async def test_prepare_download_media_guards_get_by_external_id_errors(
    owner: User,
    db,
    monkeypatch,
    locale: str,
    media_type: str,
    client_obj,
    service_name: str,
    lookup_item: dict,
):
    monkeypatch.setattr(type(client_obj), "configured", property(lambda self: True))
    monkeypatch.setattr(client_obj, "lookup", AsyncMock(return_value=[lookup_item]))

    # CircuitBreakerOpenError -> structured retryable payload
    monkeypatch.setattr(
        client_obj,
        "get_by_external_id",
        AsyncMock(side_effect=CircuitBreakerOpenError(service_name, retry_after=22)),
    )
    res_breaker = await prepare_download_media(
        _ctx(owner, db, locale=locale),
        title=lookup_item["title"],
        media_type=media_type,
    )
    assert res_breaker["ok"] is False
    assert res_breaker["service"] == service_name
    assert res_breaker["circuit_breaker_open"] is True
    assert res_breaker["retryable"] is True
    assert res_breaker["retry_after"] == 22
    assert "22" in res_breaker["error"]

    # IntegrationError -> structured sanitized failure payload
    monkeypatch.setattr(
        client_obj,
        "get_by_external_id",
        AsyncMock(
            side_effect=IntegrationError(
                service_name,
                f"HTTP 502 from http://10.0.0.9:7878/api?apikey=secret_{service_name}",
                status_code=502,
            )
        ),
    )
    res_err = await prepare_download_media(
        _ctx(owner, db, locale=locale),
        title=lookup_item["title"],
        media_type=media_type,
    )
    assert res_err["ok"] is False
    assert res_err["service"] == service_name
    assert res_err["error"] == f"[{service_name}] HTTP 502"
    assert res_err["error_diagnosis"] == f"[{service_name}] HTTP 502"
    assert "10.0.0.9" not in res_err["error"]
    assert f"secret_{service_name}" not in res_err["error"]

    # ServiceMaintenanceError -> re-raised for _dispatch maintenance payload
    monkeypatch.setattr(
        client_obj,
        "get_by_external_id",
        AsyncMock(side_effect=ServiceMaintenanceError(service_name)),
    )
    with pytest.raises(ServiceMaintenanceError):
        await prepare_download_media(
            _ctx(owner, db, locale=locale),
            title=lookup_item["title"],
            media_type=media_type,
        )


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
# 6. Real-handler circuit breaker propagation (21 handlers + 2 shared helpers)
# ---------------------------------------------------------------------------


def _assert_cooldown_tool_payload(res: dict, retry_after: int, locale: str) -> None:
    assert res["circuit_breaker_open"] is True
    assert res["retryable"] is True
    assert res["retry_after"] == retry_after
    assert str(retry_after) in res["error"]
    if locale == "el":
        assert "δευτερόλεπτα" in res["error"]
    else:
        assert "cooling down" in res["error"].lower()
    assert "_options" not in res


def _assert_cooldown_exec_payload(res: dict, retry_after: int, locale: str, kind: str) -> None:
    assert res["ok"] is False
    assert res["retryable"] is True
    assert res["circuit_breaker_open"] is True
    assert res["retry_after"] == retry_after
    assert str(retry_after) in res["message"]
    if locale == "el":
        assert "δευτερόλεπτα" in res["message"]
    else:
        assert "cooling down" in res["message"].lower()
    assert res["_confirmation_kind"] == kind


def _ensure_viewer_tokens(viewer: User, db) -> None:
    viewer.tautulli_user_id = viewer.tautulli_user_id or "42"
    viewer.plex_token_encrypted = encrypt_token("viewer-plex-token")
    db.add(viewer)
    db.commit()
    db.refresh(viewer)


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", ["en", "el"])
async def test_real_viewer_read_handlers_propagate_circuit_breaker(
    viewer: User,
    db,
    monkeypatch,
    caplog,
    locale: str,
):
    _ensure_viewer_tokens(viewer, db)
    ctx = _ctx(viewer, db, locale=locale)

    monkeypatch.setattr(tautulli, "base_url", "http://tautulli.test")
    monkeypatch.setattr(tautulli, "api_key", "key")
    monkeypatch.setattr(plex, "base_url", "http://plex.test")
    monkeypatch.setattr(plex, "token", "plex-token")
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test")
    monkeypatch.setattr(radarr, "api_key", "key")
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr.test")
    monkeypatch.setattr(sonarr, "api_key", "key")
    monkeypatch.setattr(qbittorrent, "base_url", "http://qbit.test")
    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr.test")
    monkeypatch.setattr(pulsarr, "api_key", "key")

    with caplog.at_level(logging.INFO, logger="app"):
        # 1. get_my_playback
        monkeypatch.setattr(
            tautulli,
            "get_user_sessions",
            AsyncMock(side_effect=CircuitBreakerOpenError("tautulli", retry_after=15)),
        )
        res = await _dispatch(ctx, "get_my_playback", {})
        _assert_cooldown_tool_payload(res, 15, locale)

        # 2. get_my_playback_history
        monkeypatch.setattr(
            handlers,
            "_fetch_tautulli_user_history",
            AsyncMock(side_effect=CircuitBreakerOpenError("tautulli", retry_after=16)),
        )
        res = await _dispatch(ctx, "get_my_playback_history", {})
        _assert_cooldown_tool_payload(res, 16, locale)

        # 3. get_server_load
        monkeypatch.setattr(
            tautulli,
            "get_server_load",
            AsyncMock(side_effect=CircuitBreakerOpenError("tautulli", retry_after=17)),
        )
        res = await _dispatch(ctx, "get_server_load", {})
        _assert_cooldown_tool_payload(res, 17, locale)

        # 4a. check_media: all queried services open -> max retry_after
        monkeypatch.setattr(
            radarr,
            "describe",
            AsyncMock(side_effect=CircuitBreakerOpenError("radarr", retry_after=11)),
        )
        monkeypatch.setattr(
            plex,
            "search",
            AsyncMock(side_effect=CircuitBreakerOpenError("plex", retry_after=24)),
        )
        res = await _dispatch(ctx, "check_media", {"title": "Arrival", "media_type": "movie"})
        _assert_cooldown_tool_payload(res, 24, locale)

        # 4b. check_media: partial open breaker -> omit escalate option, attach localized note
        monkeypatch.setattr(
            plex,
            "search",
            AsyncMock(return_value=[]),
        )
        res_partial = await _dispatch(
            ctx, "check_media", {"title": "Arrival", "media_type": "movie"}
        )
        assert res_partial["found"] is False
        assert res_partial["circuit_breaker_open"] is True
        assert res_partial["retry_after"] == 11
        assert "11" in res_partial["circuit_breaker_note"]
        if locale == "el":
            assert "δευτερόλεπτα" in res_partial["circuit_breaker_note"]
        else:
            assert "cooling down" in res_partial["circuit_breaker_note"].lower()
        assert all(
            opt.get("intent") != "escalate" for opt in (res_partial.get("_options") or [])
        )

        # 5a. get_media_tracks: plex.search open breaker
        monkeypatch.setattr(
            plex,
            "search",
            AsyncMock(side_effect=CircuitBreakerOpenError("plex", retry_after=18)),
        )
        res = await _dispatch(ctx, "get_media_tracks", {"title": "Arrival"})
        _assert_cooldown_tool_payload(res, 18, locale)

        # 5b. get_media_tracks + PlexClient.get_media_tracks: plex.get open breaker & maintenance
        monkeypatch.setattr(
            plex,
            "search",
            AsyncMock(
                return_value=[
                    {"rating_key": "999", "title": "Arrival", "year": 2016, "media_type": "movie"}
                ]
            ),
        )
        monkeypatch.setattr(
            plex,
            "get",
            AsyncMock(side_effect=CircuitBreakerOpenError("plex", retry_after=19)),
        )
        res = await _dispatch(ctx, "get_media_tracks", {"title": "Arrival"})
        _assert_cooldown_tool_payload(res, 19, locale)
        assert res.get("found") is not False

        monkeypatch.setattr(
            plex,
            "get",
            AsyncMock(side_effect=ServiceMaintenanceError("plex")),
        )
        res_maint = await _dispatch(ctx, "get_media_tracks", {"title": "Arrival"})
        assert res_maint["maintenance"] is True
        assert res_maint["retryable"] is True
        assert res_maint.get("found") is not False

        # 6. get_download_status
        monkeypatch.setattr(
            downloads_mod,
            "get_filtered_download_telemetry",
            AsyncMock(side_effect=CircuitBreakerOpenError("qbittorrent", retry_after=20)),
        )
        res = await _dispatch(ctx, "get_download_status", {})
        _assert_cooldown_tool_payload(res, 20, locale)

        # 7. get_playback_logs
        monkeypatch.setattr(
            plex,
            "get_server_log",
            AsyncMock(side_effect=CircuitBreakerOpenError("plex", retry_after=21)),
        )
        monkeypatch.setattr(tautulli, "get_users", AsyncMock(return_value=[]))
        res = await _dispatch(ctx, "get_playback_logs", {})
        _assert_cooldown_tool_payload(res, 21, locale)

        # 8. get_my_requests
        monkeypatch.setattr(
            handlers,
            "ensure_pulsarr_user_id",
            AsyncMock(side_effect=CircuitBreakerOpenError("pulsarr", retry_after=22)),
        )
        monkeypatch.setattr(plex_discover, "get_watchlist", AsyncMock(return_value=[]))
        res = await _dispatch(ctx, "get_my_requests", {})
        _assert_cooldown_tool_payload(res, 22, locale)

    assert [r for r in caplog.records if r.levelno >= logging.WARNING] == []


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", ["en", "el"])
async def test_real_viewer_prepare_and_execute_handlers_propagate_circuit_breaker(
    viewer: User,
    db,
    monkeypatch,
    caplog,
    locale: str,
):
    _ensure_viewer_tokens(viewer, db)
    ctx = _ctx(viewer, db, locale=locale)

    monkeypatch.setattr(maintainerr, "base_url", "http://maintainerr.test")
    monkeypatch.setattr(pulsarr, "base_url", None)

    with caplog.at_level(logging.INFO, logger="app"):
        # 9. prepare_request_media
        monkeypatch.setattr(
            plex_discover,
            "search",
            AsyncMock(side_effect=CircuitBreakerOpenError("plex-discover", retry_after=23)),
        )
        res = await _dispatch(ctx, "request_media", {"title": "Dune"})
        _assert_cooldown_tool_payload(res, 23, locale)

        # 10. prepare_remove_from_watchlist
        monkeypatch.setattr(
            plex_discover,
            "get_watchlist",
            AsyncMock(side_effect=CircuitBreakerOpenError("plex-discover", retry_after=24)),
        )
        res = await _dispatch(ctx, "remove_from_watchlist", {"title": "Dune"})
        _assert_cooldown_tool_payload(res, 24, locale)

        # 11. prepare_rescue_leaving_soon
        monkeypatch.setattr(
            maintainerr,
            "get_leaving_soon",
            AsyncMock(side_effect=CircuitBreakerOpenError("maintainerr", retry_after=25)),
        )
        res = await _dispatch(ctx, "rescue_leaving_soon", {"title": "Dune"})
        _assert_cooldown_tool_payload(res, 25, locale)

        # 12a. execute_request_media: CircuitBreakerOpenError -> releases token & 0 error audits
        monkeypatch.setattr(
            plex_discover,
            "add_to_watchlist",
            AsyncMock(side_effect=CircuitBreakerOpenError("plex-discover", retry_after=26)),
        )
        before_audits = len(db.exec(select(RequestAudit)).all())
        tok = pending.add(
            viewer.id or 0,
            1,
            {
                "kind": "request_media",
                "candidates": [{"rating_key": "rk-1", "title": "Dune", "media_type": "movie"}],
            },
        )
        try:
            exec_res = await execute_confirmation(ctx, tok, 0)
            assert pending.claim(tok, viewer.id or 0) is not None
        finally:
            pending.consume(tok)
        _assert_cooldown_exec_payload(exec_res, 26, locale, "request_media")
        assert len(db.exec(select(RequestAudit)).all()) == before_audits

        # 12b. execute_request_media: ServiceMaintenanceError -> releases token & 0 error audits
        monkeypatch.setattr(
            plex_discover,
            "add_to_watchlist",
            AsyncMock(side_effect=ServiceMaintenanceError("plex-discover")),
        )
        tok_m = pending.add(
            viewer.id or 0,
            1,
            {
                "kind": "request_media",
                "candidates": [{"rating_key": "rk-1", "title": "Dune", "media_type": "movie"}],
            },
        )
        try:
            maint_res = await execute_confirmation(ctx, tok_m, 0)
            assert pending.claim(tok_m, viewer.id or 0) is not None
        finally:
            pending.consume(tok_m)
        assert maint_res["ok"] is False
        assert maint_res["retryable"] is True
        assert maint_res["maintenance"] is True
        assert len(db.exec(select(RequestAudit)).all()) == before_audits

        # 13. execute_remove_from_watchlist
        monkeypatch.setattr(
            plex_discover,
            "remove_from_watchlist",
            AsyncMock(side_effect=CircuitBreakerOpenError("plex-discover", retry_after=27)),
        )
        tok_rm = pending.add(
            viewer.id or 0,
            1,
            {"kind": "remove_from_watchlist", "rating_key": "rk-1", "title": "Dune"},
        )
        try:
            rm_res = await execute_confirmation(ctx, tok_rm, None)
            assert pending.claim(tok_rm, viewer.id or 0) is not None
        finally:
            pending.consume(tok_rm)
        _assert_cooldown_exec_payload(rm_res, 27, locale, "remove_from_watchlist")

        # 14. execute_rescue_leaving_soon
        monkeypatch.setattr(
            maintainerr,
            "rescue_item",
            AsyncMock(side_effect=CircuitBreakerOpenError("maintainerr", retry_after=28)),
        )
        tok_rescue = pending.add(
            viewer.id or 0,
            1,
            {
                "kind": "rescue_leaving_soon",
                "media_server_id": "ms-1",
                "collection_id": 7,
                "title": "Dune",
            },
        )
        try:
            rescue_res = await execute_confirmation(ctx, tok_rescue, None)
            assert pending.claim(tok_rescue, viewer.id or 0) is not None
        finally:
            pending.consume(tok_rescue)
        _assert_cooldown_exec_payload(rescue_res, 28, locale, "rescue_leaving_soon")

    assert [r for r in caplog.records if r.levelno >= logging.WARNING] == []


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", ["en", "el"])
async def test_real_subtitle_handlers_propagate_circuit_breaker(
    viewer: User,
    db,
    monkeypatch,
    caplog,
    locale: str,
):
    ctx = _ctx(viewer, db, locale=locale)
    monkeypatch.setattr(omnisub, "base_url", "http://omnisub.test")
    monkeypatch.setattr(omnisub, "api_key", "omni-key")

    movie_item = {
        "media_type": "movie",
        "title": "Arrival",
        "year": 2016,
        "tmdb_id": 329865,
        "poster": None,
    }
    show_item = {
        "media_type": "show",
        "title": "Severance",
        "year": 2022,
        "tvdb_id": 371980,
        "poster": None,
        "seasons": [
            {"season": 1, "episode_file_count": 9},
            {"season": 2, "episode_file_count": 10},
        ],
    }

    with caplog.at_level(logging.INFO, logger="app"):
        # 15. check_subtitles
        monkeypatch.setattr(
            subtitles,
            "find_library_titles_with_status",
            AsyncMock(
                return_value=subtitles.LibraryTitleSearchResult(
                    items=[movie_item], degraded={}, maintenance=[]
                )
            ),
        )
        monkeypatch.setattr(
            subtitles,
            "lookup",
            AsyncMock(side_effect=OmnisubCircuitBreakerOpenError(29)),
        )
        res = await _dispatch(ctx, "check_subtitles", {"title": "Arrival"})
        _assert_cooldown_tool_payload(res, 29, locale)

        # 16a. prepare_request_subtitles (single lookup)
        monkeypatch.setattr(subtitles, "find_library_titles", AsyncMock(return_value=[movie_item]))
        monkeypatch.setattr(
            subtitles,
            "lookup",
            AsyncMock(side_effect=OmnisubCircuitBreakerOpenError(30)),
        )
        res = await _dispatch(ctx, "request_subtitles", {"title": "Arrival"})
        _assert_cooldown_tool_payload(res, 30, locale)

        # 16b. prepare_request_subtitles -> _prepare_whole_show
        monkeypatch.setattr(subtitles, "find_library_titles", AsyncMock(return_value=[show_item]))
        monkeypatch.setattr(
            subtitles,
            "show_plan",
            AsyncMock(side_effect=OmnisubCircuitBreakerOpenError(31)),
        )
        res = await _dispatch(ctx, "request_subtitles", {"title": "Severance"})
        _assert_cooldown_tool_payload(res, 31, locale)

        # 17. prepare_fix_subtitle_timing
        monkeypatch.setattr(subtitles, "find_library_titles", AsyncMock(return_value=[movie_item]))
        monkeypatch.setattr(
            subtitles,
            "lookup",
            AsyncMock(side_effect=OmnisubCircuitBreakerOpenError(32)),
        )
        res = await _dispatch(
            ctx,
            "fix_subtitle_timing",
            {"title": "Arrival", "direction": "early", "amount_ms": 500},
        )
        _assert_cooldown_tool_payload(res, 32, locale)

        # 18. execute_request_subtitles
        monkeypatch.setattr(
            subtitles,
            "submit",
            AsyncMock(side_effect=OmnisubCircuitBreakerOpenError(33)),
        )
        tok_sub = pending.add(
            viewer.id or 0,
            1,
            {"kind": "request_subtitles", "item": movie_item, "season": None, "episodes": None},
        )
        try:
            sub_res = await execute_confirmation(ctx, tok_sub, None)
            assert pending.claim(tok_sub, viewer.id or 0) is not None
        finally:
            pending.consume(tok_sub)
        _assert_cooldown_exec_payload(sub_res, 33, locale, "request_subtitles")

        # 19. execute_fix_subtitle_timing
        monkeypatch.setattr(
            subtitles,
            "shift_timing",
            AsyncMock(side_effect=OmnisubCircuitBreakerOpenError(34)),
        )
        tok_fix = pending.add(
            viewer.id or 0,
            1,
            {
                "kind": "fix_subtitle_timing",
                "item": movie_item,
                "direction": "early",
                "amount_ms": 500,
            },
        )
        try:
            fix_res = await execute_confirmation(ctx, tok_fix, None)
            assert pending.claim(tok_fix, viewer.id or 0) is not None
        finally:
            pending.consume(tok_fix)
        _assert_cooldown_exec_payload(fix_res, 34, locale, "fix_subtitle_timing")

    assert [r for r in caplog.records if r.levelno >= logging.WARNING] == []


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", ["en", "el"])
async def test_real_admin_prepare_handlers_propagate_maintenance_and_circuit_breaker(
    owner: User,
    db,
    monkeypatch,
    caplog,
    locale: str,
):
    ctx = _ctx(owner, db, locale=locale)
    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr.test")
    monkeypatch.setattr(pulsarr, "api_key", "key")
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test")
    monkeypatch.setattr(radarr, "api_key", "key")
    monkeypatch.setattr(sonarr, "base_url", None)
    monkeypatch.setattr(qbittorrent, "base_url", "http://qbit.test")

    with caplog.at_level(logging.INFO, logger="app"):
        # 20. prepare_admin_review_pulsarr_approval: CircuitBreakerOpenError & ServiceMaintenanceError
        monkeypatch.setattr(
            pulsarr,
            "get_all_pending_approvals",
            AsyncMock(side_effect=CircuitBreakerOpenError("pulsarr", retry_after=35)),
        )
        res = await _dispatch(
            ctx,
            "admin_review_pulsarr_approval",
            {"request_id": "101", "decision": "approve"},
        )
        _assert_cooldown_tool_payload(res, 35, locale)
        assert "confirmation" not in res

        monkeypatch.setattr(
            pulsarr,
            "get_all_pending_approvals",
            AsyncMock(side_effect=ServiceMaintenanceError("pulsarr")),
        )
        res_m = await _dispatch(
            ctx,
            "admin_review_pulsarr_approval",
            {"request_id": "101", "decision": "approve"},
        )
        assert res_m["maintenance"] is True
        assert res_m["retryable"] is True
        assert "confirmation" not in res_m

        # 21a. prepare_admin_fix_stuck_download (blocklist_and_research): AdminOpsError.cause breaker
        breaker_radarr = CircuitBreakerOpenError("radarr", retry_after=36)
        monkeypatch.setattr(
            admin_ops,
            "get_downloads",
            AsyncMock(
                side_effect=AdminOpsError(
                    "upstream",
                    "downloads unavailable",
                    cause=breaker_radarr,
                )
            ),
        )
        monkeypatch.setattr(
            radarr,
            "get_queue",
            AsyncMock(side_effect=breaker_radarr),
        )
        res = await _dispatch(
            ctx,
            "admin_fix_stuck_download",
            {"title": "Arrival", "action": "blocklist_and_research", "media_type": "movie"},
        )
        _assert_cooldown_tool_payload(res, 36, locale)

        # 21b. prepare_admin_fix_stuck_download (resume_torrent): ServiceMaintenanceError
        maint_qbit = ServiceMaintenanceError("qbittorrent")
        monkeypatch.setattr(
            admin_ops,
            "get_downloads",
            AsyncMock(
                side_effect=AdminOpsError(
                    "upstream",
                    "downloads paused",
                    cause=maint_qbit,
                )
            ),
        )
        monkeypatch.setattr(radarr, "get_queue", AsyncMock(return_value=[]))
        monkeypatch.setattr(
            qbittorrent,
            "find_download",
            AsyncMock(side_effect=maint_qbit),
        )
        res_m2 = await _dispatch(
            ctx,
            "admin_fix_stuck_download",
            {"title": "Arrival", "action": "resume_torrent", "media_type": "movie"},
        )
        assert res_m2["maintenance"] is True
        assert res_m2["retryable"] is True

    assert [r for r in caplog.records if r.levelno >= logging.WARNING] == []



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
async def test_get_my_requests_linked_circuit_breaker_watchlist_fallback_and_propagation(
    viewer: User,
    db,
    monkeypatch,
    caplog,
    locale: str,
):
    _configure_client(monkeypatch, pulsarr, "http://pulsarr.test")
    ctx_linked = _real_ctx(viewer, db, locale=locale, pulsarr_user_id="pulsarr-42")
    monkeypatch.setattr(
        pulsarr,
        "get_user_requests",
        AsyncMock(side_effect=CircuitBreakerOpenError("pulsarr", retry_after=18)),
    )
    monkeypatch.setattr(
        pulsarr,
        "get_user_limit_summary",
        AsyncMock(side_effect=CircuitBreakerOpenError("pulsarr", retry_after=18)),
    )

    # Case 1: Linked user with healthy Plex Watchlist gets degraded quota_watchlist card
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
        fb_res = await _dispatch(ctx_linked, "get_my_requests", {})

    assert fb_res["circuit_breaker_open"] is True
    assert fb_res["retry_after"] == 18
    assert fb_res["watchlist"]
    assert fb_res["_widgets"][0]["kind"] == "quota_watchlist"
    assert "18" in fb_res["note"]
    assert [r for r in caplog.records if r.levelno >= logging.WARNING] == []
    assert [r for r in caplog.records if r.levelno == logging.INFO]

    # Case 2: Linked user with empty Plex Watchlist propagates CircuitBreakerOpenError to _dispatch
    caplog.clear()
    monkeypatch.setattr(plex_discover, "get_watchlist", AsyncMock(return_value=[]))

    with caplog.at_level(logging.INFO, logger="app.agent"):
        prop_res = await _dispatch(ctx_linked, "get_my_requests", {})

    assert prop_res["circuit_breaker_open"] is True
    assert prop_res["retryable"] is True
    assert prop_res["retry_after"] == 18
    assert "18" in prop_res["error"]
    assert "_widgets" not in prop_res
    assert "_options" not in prop_res
    assert [r for r in caplog.records if r.levelno >= logging.WARNING] == []
    assert [r for r in caplog.records if r.levelno == logging.INFO]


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


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", ["en", "el"])
async def test_get_download_status_real_telemetry_full_and_single_breaker(
    owner: User,
    db,
    monkeypatch,
    caplog,
    locale: str,
):
    ctx = _real_ctx(owner, db, locale=locale)
    _configure_client(monkeypatch, radarr, "http://radarr.test")
    _configure_client(monkeypatch, sonarr, "http://sonarr.test")
    _configure_client(monkeypatch, qbittorrent, "http://qbit.test")

    monkeypatch.setattr(
        radarr, "get_queue", AsyncMock(side_effect=CircuitBreakerOpenError("radarr", retry_after=27))
    )
    monkeypatch.setattr(radarr, "get_user_tag_ids", AsyncMock(return_value=set()))
    monkeypatch.setattr(
        sonarr, "get_queue", AsyncMock(side_effect=CircuitBreakerOpenError("sonarr", retry_after=19))
    )
    monkeypatch.setattr(sonarr, "get_user_tag_ids", AsyncMock(return_value=set()))
    monkeypatch.setattr(
        qbittorrent,
        "get_transfer_info",
        AsyncMock(side_effect=CircuitBreakerOpenError("qbittorrent", retry_after=12)),
    )

    with caplog.at_level(logging.INFO, logger="app.agent"):
        res = await _dispatch(ctx, "get_download_status", {})

    assert res["available"] is False
    _assert_cooldown_tool_payload(res, 27, locale)
    assert [r for r in caplog.records if r.levelno >= logging.WARNING] == []

    # Single configured *arr service with open breaker uses its specific label.
    caplog.clear()
    monkeypatch.setattr(sonarr, "base_url", "")
    monkeypatch.setattr(qbittorrent, "base_url", "")
    monkeypatch.setattr(
        radarr, "get_queue", AsyncMock(side_effect=CircuitBreakerOpenError("radarr", retry_after=14))
    )

    with caplog.at_level(logging.INFO, logger="app.agent"):
        single_res = await _dispatch(ctx, "get_download_status", {})

    assert single_res["available"] is False
    _assert_cooldown_tool_payload(single_res, 14, locale)
    expected_label = "διαχείριση ταινιών" if locale == "el" else "movie manager"
    assert expected_label in single_res["error"].lower()
    assert [r for r in caplog.records if r.levelno >= logging.WARNING] == []


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", ["en", "el"])
async def test_get_download_status_real_telemetry_mixed_maintenance_and_breaker(
    owner: User,
    db,
    monkeypatch,
    caplog,
    locale: str,
):
    ctx = _real_ctx(owner, db, locale=locale)
    _configure_client(monkeypatch, radarr, "http://radarr.test")
    _configure_client(monkeypatch, sonarr, "http://sonarr.test")
    monkeypatch.setattr(qbittorrent, "base_url", "")

    monkeypatch.setattr(radarr, "get_queue", AsyncMock(side_effect=ServiceMaintenanceError("radarr")))
    monkeypatch.setattr(radarr, "get_user_tag_ids", AsyncMock(return_value=set()))
    monkeypatch.setattr(
        sonarr, "get_queue", AsyncMock(side_effect=CircuitBreakerOpenError("sonarr", retry_after=22))
    )
    monkeypatch.setattr(sonarr, "get_user_tag_ids", AsyncMock(return_value=set()))

    with caplog.at_level(logging.INFO, logger="app.agent"):
        res = await _dispatch(ctx, "get_download_status", {})

    assert res["available"] is False
    _assert_cooldown_tool_payload(res, 22, locale)
    expected_label = "διαχείριση σειρών" if locale == "el" else "series manager"
    assert expected_label in res["error"].lower()
    assert [r for r in caplog.records if r.levelno >= logging.WARNING] == []


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", ["en", "el"])
async def test_get_download_status_real_telemetry_partial_breaker_attaches_cooldown_note(
    owner: User,
    db,
    monkeypatch,
    caplog,
    locale: str,
):
    ctx = _real_ctx(owner, db, locale=locale)
    _configure_client(monkeypatch, radarr, "http://radarr.test")
    _configure_client(monkeypatch, sonarr, "http://sonarr.test")
    _configure_client(monkeypatch, qbittorrent, "http://qbit.test")

    monkeypatch.setattr(
        radarr,
        "get_queue",
        AsyncMock(
            return_value=[
                {
                    "id": 1,
                    "title": "Dune.Part.Two.2024.1080p",
                    "downloadId": "hash-dune",
                    "status": "downloading",
                    "size": 1000,
                    "sizeleft": 500,
                    "movie": {"title": "Dune: Part Two", "year": 2024},
                }
            ]
        ),
    )
    monkeypatch.setattr(radarr, "get_user_tag_ids", AsyncMock(return_value=set()))
    monkeypatch.setattr(
        sonarr, "get_queue", AsyncMock(side_effect=CircuitBreakerOpenError("sonarr", retry_after=18))
    )
    monkeypatch.setattr(sonarr, "get_user_tag_ids", AsyncMock(return_value=set()))
    monkeypatch.setattr(
        qbittorrent, "get_transfer_info", AsyncMock(return_value={"connection_status": "connected"})
    )
    monkeypatch.setattr(
        qbittorrent,
        "get_torrents_summary",
        AsyncMock(
            return_value=[
                {
                    "hash": "hash-dune",
                    "name": "Dune.Part.Two.2024.1080p",
                    "state": "downloading",
                    "progress": 50.0,
                    "dlspeed": 1024 * 1024,
                    "download_speed_human": "1.0 MB/s",
                    "eta": 60,
                    "eta_human": "1m",
                }
            ]
        ),
    )

    with caplog.at_level(logging.INFO, logger="app.agent"):
        res = await _dispatch(ctx, "get_download_status", {})

    assert res["count"] == 1
    assert res["circuit_breaker_open"] is True
    assert res["retry_after"] == 18
    assert "18" in res["circuit_breaker_note"]
    assert ("διαχείριση σειρών" if locale == "el" else "series manager") in res["circuit_breaker_note"]
    assert "_options" not in res
    assert [r for r in caplog.records if r.levelno >= logging.WARNING] == []

    # Partial breaker with empty active downloads also attaches cooldown note without escalation.
    caplog.clear()
    monkeypatch.setattr(radarr, "get_queue", AsyncMock(return_value=[]))
    with caplog.at_level(logging.INFO, logger="app.agent"):
        empty_res = await _dispatch(ctx, "get_download_status", {})

    assert empty_res["count"] == 0
    assert empty_res["circuit_breaker_open"] is True
    assert empty_res["retry_after"] == 18
    assert "18" in empty_res["circuit_breaker_note"]
    assert "_options" not in empty_res
    assert [r for r in caplog.records if r.levelno >= logging.WARNING] == []


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", ["en", "el"])
async def test_get_download_status_real_telemetry_non_breaker_outage_preserves_escalate_option(
    owner: User,
    db,
    monkeypatch,
    locale: str,
):
    ctx = _real_ctx(owner, db, locale=locale)
    _configure_client(monkeypatch, radarr, "http://radarr.test")
    _configure_client(monkeypatch, sonarr, "http://sonarr.test")
    monkeypatch.setattr(qbittorrent, "base_url", "")

    # Mixed open breaker + non-breaker IntegrationError must keep _escalate_option.
    monkeypatch.setattr(
        radarr, "get_queue", AsyncMock(side_effect=CircuitBreakerOpenError("radarr", retry_after=25))
    )
    monkeypatch.setattr(radarr, "get_user_tag_ids", AsyncMock(return_value=set()))
    monkeypatch.setattr(
        sonarr, "get_queue", AsyncMock(side_effect=IntegrationError("sonarr", "HTTP 502"))
    )
    monkeypatch.setattr(sonarr, "get_user_tag_ids", AsyncMock(return_value=set()))

    mixed_res = await _dispatch(ctx, "get_download_status", {})
    assert mixed_res["available"] is False
    assert "circuit_breaker_open" not in mixed_res
    assert mixed_res.get("_options")

    # Pure non-breaker outage also preserves _escalate_option.
    monkeypatch.setattr(
        radarr, "get_queue", AsyncMock(side_effect=IntegrationError("radarr", "HTTP 503"))
    )
    outage_res = await _dispatch(ctx, "get_download_status", {})
    assert outage_res["available"] is False
    assert "circuit_breaker_open" not in outage_res
    assert outage_res.get("_options")


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", ["en", "el"])
async def test_get_whats_new_and_upcoming_real_helper_full_and_single_breaker(
    viewer: User,
    db,
    monkeypatch,
    caplog,
    locale: str,
):
    ctx = _real_ctx(viewer, db, locale=locale)
    _configure_client(monkeypatch, plex, "http://plex.test")
    _configure_client(monkeypatch, radarr, "http://radarr.test")
    _configure_client(monkeypatch, sonarr, "http://sonarr.test")

    monkeypatch.setattr(
        plex, "get_recently_added", AsyncMock(side_effect=CircuitBreakerOpenError("plex", retry_after=11))
    )
    monkeypatch.setattr(
        radarr, "get_calendar", AsyncMock(side_effect=CircuitBreakerOpenError("radarr", retry_after=29))
    )
    monkeypatch.setattr(
        sonarr, "get_calendar", AsyncMock(side_effect=CircuitBreakerOpenError("sonarr", retry_after=16))
    )

    with caplog.at_level(logging.INFO, logger="app.agent"):
        res = await _dispatch(ctx, "get_whats_new_and_upcoming", {"kind": "both"})

    _assert_cooldown_tool_payload(res, 29, locale)
    assert [r for r in caplog.records if r.levelno >= logging.WARNING] == []

    # Single requested source propagates CircuitBreakerOpenError to _dispatch.
    caplog.clear()
    monkeypatch.setattr(
        plex, "get_recently_added", AsyncMock(side_effect=CircuitBreakerOpenError("plex", retry_after=13))
    )
    with caplog.at_level(logging.INFO, logger="app.agent"):
        single_res = await _dispatch(ctx, "get_whats_new_and_upcoming", {"kind": "recent"})

    _assert_cooldown_tool_payload(single_res, 13, locale)
    assert "plex" in single_res["error"].lower()
    assert [r for r in caplog.records if r.levelno >= logging.WARNING] == []


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", ["en", "el"])
async def test_get_whats_new_and_upcoming_real_helper_partial_and_mixed_maintenance_breaker(
    viewer: User,
    db,
    monkeypatch,
    caplog,
    locale: str,
):
    ctx = _real_ctx(viewer, db, locale=locale)
    _configure_client(monkeypatch, plex, "http://plex.test")
    _configure_client(monkeypatch, radarr, "http://radarr.test")
    _configure_client(monkeypatch, sonarr, "http://sonarr.test")

    # Partial open breaker: Plex and Sonarr succeed, Radarr is cooling down.
    monkeypatch.setattr(
        plex,
        "get_recently_added",
        AsyncMock(return_value=[{"title": "Dune: Part Two", "media_type": "movie", "year": 2024}]),
    )
    monkeypatch.setattr(
        radarr, "get_calendar", AsyncMock(side_effect=CircuitBreakerOpenError("radarr", retry_after=23))
    )
    monkeypatch.setattr(
        sonarr,
        "get_calendar",
        AsyncMock(
            return_value=[
                {
                    "title": "Episode 1",
                    "seasonNumber": 2,
                    "episodeNumber": 1,
                    "airDateUtc": "2026-12-25T00:00:00Z",
                    "series": {"title": "Severance", "year": 2022},
                }
            ]
        ),
    )

    with caplog.at_level(logging.INFO, logger="app.agent"):
        partial_res = await _dispatch(ctx, "get_whats_new_and_upcoming", {"kind": "both"})

    assert partial_res["recently_added_count"] == 1
    assert partial_res["upcoming_count"] == 1
    assert partial_res["circuit_breaker_open"] is True
    assert partial_res["retry_after"] == 23
    assert "23" in partial_res["circuit_breaker_note"]
    assert (
        "ημερολόγιο ταινιών" if locale == "el" else "movies calendar"
    ) in partial_res["circuit_breaker_note"]
    assert "partial" not in partial_res
    assert "_options" not in partial_res
    assert partial_res["_widgets"][0]["partial_sources"] == []
    assert [r for r in caplog.records if r.levelno >= logging.WARNING] == []

    # Mixed maintenance + open breaker across all requested sources returns media cooldown.
    caplog.clear()
    monkeypatch.setattr(
        plex, "get_recently_added", AsyncMock(side_effect=ServiceMaintenanceError("plex"))
    )
    monkeypatch.setattr(
        radarr, "get_calendar", AsyncMock(side_effect=CircuitBreakerOpenError("radarr", retry_after=19))
    )
    monkeypatch.setattr(
        sonarr, "get_calendar", AsyncMock(side_effect=ServiceMaintenanceError("sonarr"))
    )

    with caplog.at_level(logging.INFO, logger="app.agent"):
        mixed_res = await _dispatch(ctx, "get_whats_new_and_upcoming", {"kind": "both"})

    _assert_cooldown_tool_payload(mixed_res, 19, locale)
    assert [r for r in caplog.records if r.levelno >= logging.WARNING] == []


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", ["en", "el"])
async def test_get_whats_new_and_upcoming_real_helper_non_breaker_outage_preserves_escalate_option(
    viewer: User,
    db,
    monkeypatch,
    locale: str,
):
    ctx = _real_ctx(viewer, db, locale=locale)
    _configure_client(monkeypatch, plex, "http://plex.test")
    _configure_client(monkeypatch, radarr, "http://radarr.test")
    _configure_client(monkeypatch, sonarr, "http://sonarr.test")

    # Mixed open breaker + non-breaker IntegrationError keeps _escalate_option and partial_sources.
    monkeypatch.setattr(
        plex, "get_recently_added", AsyncMock(side_effect=CircuitBreakerOpenError("plex", retry_after=15))
    )
    monkeypatch.setattr(
        radarr, "get_calendar", AsyncMock(side_effect=IntegrationError("radarr", "HTTP 500"))
    )
    monkeypatch.setattr(sonarr, "get_calendar", AsyncMock(return_value=[]))

    mixed_res = await _dispatch(ctx, "get_whats_new_and_upcoming", {"kind": "both"})
    assert "partial" in mixed_res
    assert mixed_res.get("_options")
    assert mixed_res["_widgets"][0]["partial_sources"] == ["radarr_calendar"]
    assert mixed_res["circuit_breaker_open"] is True
    assert mixed_res["retry_after"] == 15
    assert "15" in mixed_res["circuit_breaker_note"]

    # Pure non-breaker outage preserves _escalate_option without circuit_breaker_open.
    monkeypatch.setattr(
        plex, "get_recently_added", AsyncMock(side_effect=IntegrationError("plex", "timeout"))
    )
    monkeypatch.setattr(
        sonarr, "get_calendar", AsyncMock(side_effect=IntegrationError("sonarr", "timeout"))
    )
    outage_res = await _dispatch(ctx, "get_whats_new_and_upcoming", {"kind": "both"})
    assert "partial" in outage_res
    assert outage_res.get("_options")
    assert "circuit_breaker_open" not in outage_res

