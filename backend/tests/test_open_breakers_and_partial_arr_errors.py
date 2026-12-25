"""Tests for CircuitBreakerOpenError classification, DEBUG logging, and partial Arr error preservation."""

from __future__ import annotations

import logging
from unittest.mock import AsyncMock

import pytest
from fastapi.testclient import TestClient
from sqlmodel import Session

from app.db import engine
from app.integrations.arr import radarr, sonarr
from app.integrations.base import (
    CircuitBreakerOpenError,
    IntegrationError,
    ServiceMaintenanceError,
    call_integration,
    format_service_unavailable_reason,
    log_integration_failure,
)
from app.integrations.downloads import (
    get_admin_stuck_downloads_summary,
    get_filtered_download_telemetry,
)
from app.integrations.plex import plex
from app.integrations.pulsarr import pulsarr
from app.integrations.qbittorrent import qbittorrent
from app.integrations.tautulli import tautulli
from app.models import Role, User
from app.routers.status import get_arr_health_summary
from app.services import admin_ops


# ---------------------------------------------------------------------------
# 1. format_service_unavailable_reason & log_integration_failure & call_integration
# ---------------------------------------------------------------------------


def test_format_service_unavailable_reason_classifies_all_failure_types():
    assert (
        format_service_unavailable_reason("Tautulli", CircuitBreakerOpenError("tautulli", 45))
        == "Tautulli is temporarily unavailable (retry in 45s)"
    )
    assert (
        format_service_unavailable_reason("qBittorrent", CircuitBreakerOpenError("qbittorrent", 0))
        == "qBittorrent is temporarily unavailable; please retry shortly"
    )
    assert (
        format_service_unavailable_reason("Radarr", ServiceMaintenanceError("radarr"))
        == "Radarr is in maintenance mode"
    )
    assert (
        format_service_unavailable_reason("Sonarr", IntegrationError("sonarr", "Unauthorized", 401))
        == "Sonarr authentication failed"
    )
    assert (
        format_service_unavailable_reason("Sonarr", IntegrationError("sonarr", "Forbidden", 403))
        == "Sonarr authentication failed"
    )
    assert (
        format_service_unavailable_reason("Tautulli", IntegrationError("tautulli", "connection refused"))
        == "Tautulli is not responding"
    )


def test_log_integration_failure_levels_and_redaction(caplog: pytest.LogCaptureFixture):
    test_log = logging.getLogger("test.open_breaker_helper")

    with caplog.at_level(logging.DEBUG, logger=test_log.name):
        log_integration_failure(test_log, "Poll failed", ServiceMaintenanceError("radarr"))
        log_integration_failure(test_log, "Poll failed", CircuitBreakerOpenError("radarr", 20))
    assert not [r for r in caplog.records if r.levelno >= logging.WARNING]
    assert len([r for r in caplog.records if r.levelno == logging.DEBUG]) == 2

    caplog.clear()
    with caplog.at_level(logging.DEBUG, logger=test_log.name):
        sanitized = log_integration_failure(
            test_log,
            "Poll failed",
            IntegrationError("radarr", "HTTP 401 apikey=supersecret123", status_code=401),
        )
    assert "supersecret123" not in sanitized
    warnings = [r for r in caplog.records if r.levelno == logging.WARNING]
    assert len(warnings) == 1
    assert "supersecret123" not in warnings[0].message


@pytest.mark.asyncio
async def test_call_integration_logs_open_breaker_at_debug_without_outage_tracker(
    caplog: pytest.LogCaptureFixture,
):
    test_log = logging.getLogger("test.call_integration_breaker")
    degraded: dict[str, str] = {}

    async def fail_breaker():
        raise CircuitBreakerOpenError("tautulli", retry_after=30)

    with caplog.at_level(logging.DEBUG, logger=test_log.name):
        outcome = await call_integration(
            "tautulli",
            fail_breaker,
            default=None,
            degraded=degraded,
            logger=test_log,
            context="Playback checkup for alice",
            outage_tracker=None,
        )

    assert outcome.status == "degraded"
    assert outcome.value is None
    assert "tautulli" in degraded
    assert not [r for r in caplog.records if r.levelno >= logging.WARNING]
    assert any(
        r.levelno == logging.DEBUG and "circuit breaker open" in r.message
        for r in caplog.records
    )

    # Genuine non-breaker failure still logs WARNING when outage_tracker is None.
    caplog.clear()
    degraded_real: dict[str, str] = {}

    async def fail_real():
        raise IntegrationError("tautulli", "connection refused")

    with caplog.at_level(logging.DEBUG, logger=test_log.name):
        outcome_real = await call_integration(
            "tautulli",
            fail_real,
            default=None,
            degraded=degraded_real,
            logger=test_log,
            context="Playback checkup for alice",
            outage_tracker=None,
        )

    assert outcome_real.status == "degraded"
    assert "tautulli" in degraded_real
    assert any(r.levelno == logging.WARNING for r in caplog.records)


# ---------------------------------------------------------------------------
# 2. Polling endpoints: zero WARNING logs on open breakers + accurate reason
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_get_arr_health_summary_open_breaker_zero_warnings(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
):
    monkeypatch.setattr(radarr, "base_url", "http://radarr:7878")
    monkeypatch.setattr(radarr, "api_key", "rad-key")
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr:8989")
    monkeypatch.setattr(sonarr, "api_key", "son-key")
    monkeypatch.setattr(
        radarr, "get_health", AsyncMock(side_effect=CircuitBreakerOpenError("radarr", 25))
    )
    monkeypatch.setattr(
        sonarr, "get_health", AsyncMock(side_effect=CircuitBreakerOpenError("sonarr", 15))
    )

    with caplog.at_level(logging.DEBUG, logger="app.routers.status"):
        for _ in range(3):
            res = await get_arr_health_summary()
            assert res["status"] == {"radarr": "error", "sonarr": "error"}
            assert "radarr" in res["degraded"]
            assert "sonarr" in res["degraded"]

    assert not [r for r in caplog.records if r.levelno >= logging.WARNING]
    assert any(r.levelno == logging.DEBUG for r in caplog.records)


def test_status_endpoints_open_breaker_zero_warnings_and_reason(
    monkeypatch: pytest.MonkeyPatch,
    as_viewer: TestClient,
    as_owner: TestClient,
    caplog: pytest.LogCaptureFixture,
):
    monkeypatch.setattr(tautulli, "base_url", "http://tautulli:8181")
    monkeypatch.setattr(tautulli, "api_key", "taut-key")
    monkeypatch.setattr(
        tautulli, "get_activity", AsyncMock(side_effect=CircuitBreakerOpenError("tautulli", 40))
    )
    monkeypatch.setattr(
        tautulli, "get_server_load", AsyncMock(side_effect=CircuitBreakerOpenError("tautulli", 40))
    )
    monkeypatch.setattr(
        tautulli, "get_user_sessions", AsyncMock(side_effect=CircuitBreakerOpenError("tautulli", 40))
    )
    monkeypatch.setattr(
        tautulli, "get_user_history", AsyncMock(side_effect=CircuitBreakerOpenError("tautulli", 40))
    )

    with caplog.at_level(logging.DEBUG):
        for _ in range(2):
            r_viewer = as_viewer.get("/api/status")
            assert r_viewer.status_code == 200
            body = r_viewer.json()
            assert body["available"] is False
            assert body["telemetry_state"] == "error"
            assert body["reason"] == "Tautulli is temporarily unavailable (retry in 40s)"
            assert body["retry_after"] == 40

            r_owner = as_owner.get("/api/status")
            assert r_owner.status_code == 200
            owner_body = r_owner.json()
            assert owner_body["reason"] == "Tautulli is temporarily unavailable (retry in 40s)"
            assert owner_body["retry_after"] == 40

            r_me = as_viewer.get("/api/status/me")
            assert r_me.status_code == 200
            assert r_me.json() == {
                "sessions": [],
                "available": False,
                "reason": "Tautulli is temporarily unavailable (retry in 40s)",
                "retry_after": 40,
            }

            r_checkup = as_viewer.get("/api/status/playback-checkup")
            assert r_checkup.status_code == 200
            checkup = r_checkup.json()
            assert checkup["issue"] is None
            assert "tautulli" in checkup["degraded"]

    status_warnings = [
        r for r in caplog.records
        if r.levelno >= logging.WARNING and r.name.startswith("app.")
    ]
    assert not status_warnings


def test_status_downloads_open_breaker_vs_generic_error(
    monkeypatch: pytest.MonkeyPatch,
    as_viewer: TestClient,
    caplog: pytest.LogCaptureFixture,
):
    monkeypatch.setattr(qbittorrent, "base_url", "http://qb:8080")
    monkeypatch.setattr(radarr, "base_url", "")
    monkeypatch.setattr(sonarr, "base_url", "")

    monkeypatch.setattr(
        qbittorrent,
        "get_download_telemetry",
        AsyncMock(side_effect=CircuitBreakerOpenError("qbittorrent", 22)),
    )

    with caplog.at_level(logging.DEBUG):
        for _ in range(2):
            resp = as_viewer.get("/api/status/downloads")
            assert resp.status_code == 200
            data = resp.json()
            assert data["available"] is False
            assert data["reason"] == "qBittorrent is temporarily unavailable (retry in 22s)"

    assert not [
        r for r in caplog.records
        if r.levelno >= logging.WARNING and r.name.startswith("app.")
    ]

    # Genuine failure still logs WARNING and keeps generic message.
    caplog.clear()
    monkeypatch.setattr(
        qbittorrent,
        "get_download_telemetry",
        AsyncMock(side_effect=IntegrationError("qbittorrent", "connection refused")),
    )
    with caplog.at_level(logging.WARNING):
        resp_err = as_viewer.get("/api/status/downloads")
    assert resp_err.status_code == 200
    assert resp_err.json()["reason"] == "The download services are not responding"
    assert any(r.levelno == logging.WARNING and r.name == "app.routers.status" for r in caplog.records)


@pytest.mark.asyncio
async def test_download_telemetry_open_breakers_zero_warnings_and_reasons(
    monkeypatch: pytest.MonkeyPatch,
    owner: User,
    caplog: pytest.LogCaptureFixture,
):
    monkeypatch.setattr(qbittorrent, "base_url", "http://qb:8080")
    monkeypatch.setattr(radarr, "base_url", "http://radarr:7878")
    monkeypatch.setattr(radarr, "api_key", "rad-key")
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr:8989")
    monkeypatch.setattr(sonarr, "api_key", "son-key")

    # 1. Primary fetches all hit open breakers.
    monkeypatch.setattr(
        qbittorrent,
        "get_transfer_info",
        AsyncMock(side_effect=CircuitBreakerOpenError("qbittorrent", 12)),
    )
    monkeypatch.setattr(
        radarr,
        "get_queue",
        AsyncMock(side_effect=CircuitBreakerOpenError("radarr", 30)),
    )
    monkeypatch.setattr(
        sonarr,
        "get_queue",
        AsyncMock(side_effect=CircuitBreakerOpenError("sonarr", 18)),
    )
    monkeypatch.setattr(radarr, "get_user_tag_ids", AsyncMock(return_value=set()))
    monkeypatch.setattr(sonarr, "get_user_tag_ids", AsyncMock(return_value=set()))

    with caplog.at_level(logging.DEBUG, logger="app.integrations.downloads"):
        res = await get_filtered_download_telemetry(owner)

    assert res["available"] is False
    assert "qBittorrent is temporarily unavailable (retry in 12s)" in res["reason"]
    assert "Radarr is temporarily unavailable (retry in 30s)" in res["reason"]
    assert "Sonarr is temporarily unavailable (retry in 18s)" in res["reason"]
    assert set(res["degraded"].keys()) == {"qbittorrent", "radarr", "sonarr"}
    assert not [r for r in caplog.records if r.levelno >= logging.WARNING]

    # 2. Secondary qBittorrent torrent summary fetch hits open breaker.
    caplog.clear()
    monkeypatch.setattr(qbittorrent, "get_transfer_info", AsyncMock(return_value={"connection_status": "connected"}))
    monkeypatch.setattr(
        radarr,
        "get_queue",
        AsyncMock(return_value=[{"id": 1, "title": "Dune", "downloadId": "abc123"}]),
    )
    monkeypatch.setattr(sonarr, "get_queue", AsyncMock(return_value=[]))
    monkeypatch.setattr(
        qbittorrent,
        "get_torrents_summary",
        AsyncMock(side_effect=CircuitBreakerOpenError("qbittorrent", 19)),
    )

    with caplog.at_level(logging.DEBUG, logger="app.integrations.downloads"):
        res2 = await get_filtered_download_telemetry(owner)

    assert "qBittorrent is temporarily unavailable (retry in 19s)" in (res2.get("reason") or "")
    assert "qbittorrent" in res2.get("degraded", {})
    assert not [r for r in caplog.records if r.levelno >= logging.WARNING]


# ---------------------------------------------------------------------------
# 3. Admin overview & quotas: zero WARNING logs on open breakers
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_admin_get_server_health_open_breakers_zero_warnings(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
):
    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr:3003")
    monkeypatch.setattr(pulsarr, "api_key", "p-key")
    monkeypatch.setattr(tautulli, "base_url", "http://tautulli:8181")
    monkeypatch.setattr(tautulli, "api_key", "t-key")
    monkeypatch.setattr(qbittorrent, "base_url", "http://qb:8080")
    monkeypatch.setattr(radarr, "base_url", "http://radarr:7878")
    monkeypatch.setattr(radarr, "api_key", "r-key")
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr:8989")
    monkeypatch.setattr(sonarr, "api_key", "s-key")

    monkeypatch.setattr(
        admin_ops,
        "_fetch_pending_approvals_count",
        AsyncMock(side_effect=CircuitBreakerOpenError("pulsarr", 30)),
    )
    monkeypatch.setattr(
        tautulli,
        "get_activity",
        AsyncMock(side_effect=CircuitBreakerOpenError("tautulli", 25)),
    )
    monkeypatch.setattr(
        qbittorrent,
        "get_transfer_info",
        AsyncMock(side_effect=CircuitBreakerOpenError("qbittorrent", 20)),
    )
    monkeypatch.setattr(
        radarr,
        "get_queue",
        AsyncMock(side_effect=CircuitBreakerOpenError("radarr", 15)),
    )
    monkeypatch.setattr(
        sonarr,
        "get_queue",
        AsyncMock(side_effect=CircuitBreakerOpenError("sonarr", 10)),
    )

    async def probe_cb():
        raise CircuitBreakerOpenError("plex", 40)

    async def arr_cb():
        raise CircuitBreakerOpenError("radarr", 15)

    with caplog.at_level(logging.DEBUG):
        # Exercise both get_admin_stuck_downloads_summary directly and via get_server_health.
        stuck = await get_admin_stuck_downloads_summary()
        assert set(stuck["degraded"].keys()) == {"qbittorrent", "radarr", "sonarr"}

        health = await admin_ops.get_server_health(
            None,
            include_activity=True,
            probe_integrations_fn=probe_cb,
            arr_health_fn=arr_cb,
        )

    assert "pulsarr" in health["degraded"]
    assert "tautulli" in health["degraded"]
    assert "integrations" in health["degraded"]
    assert "arr_health" in health["degraded"]
    assert "qbittorrent" in health["degraded"]
    assert not [
        r for r in caplog.records
        if r.levelno >= logging.WARNING and r.name.startswith("app.")
    ]


@pytest.mark.asyncio
async def test_admin_get_quotas_open_breaker_stops_per_user_warnings(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
):
    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr:3003")
    monkeypatch.setattr(pulsarr, "api_key", "p-key")

    with Session(engine) as s:
        for i in range(4):
            s.add(
                User(
                    plex_user_id=f"u-{i}",
                    plex_uuid=f"uuid-{i}",
                    username=f"user{i}",
                    role=Role.USER,
                    pulsarr_user_id=f"pid-{i}",
                )
            )
        s.add(
            User(
                plex_user_id="u-unmapped",
                plex_uuid="uuid-unmapped",
                username="unmapped",
                role=Role.USER,
                pulsarr_user_id=None,
            )
        )
        s.commit()

    # Case 1: user mapping + bulk quota fetch hit open breaker.
    monkeypatch.setattr(
        pulsarr, "list_users", AsyncMock(side_effect=CircuitBreakerOpenError("pulsarr", 30))
    )
    monkeypatch.setattr(
        pulsarr,
        "get_bulk_quota_status",
        AsyncMock(side_effect=CircuitBreakerOpenError("pulsarr", 30)),
    )

    with caplog.at_level(logging.DEBUG, logger="app.services.admin_ops"):
        res1 = await admin_ops.get_quotas()
    assert "pulsarr" in res1["degraded"]
    assert res1["circuit_breaker_open"] is True
    assert res1["retry_after"] == 30
    assert not [r for r in caplog.records if r.levelno >= logging.WARNING]

    # Case 2: bulk quota succeeds without pending_held, then per-user held count loop hits open breaker.
    caplog.clear()
    monkeypatch.setattr(pulsarr, "list_users", AsyncMock(return_value=[]))
    monkeypatch.setattr(
        pulsarr,
        "get_bulk_quota_status",
        AsyncMock(return_value={f"pid-{i}": {"remaining": 5} for i in range(4)}),
    )
    held_mock = AsyncMock(side_effect=CircuitBreakerOpenError("pulsarr", 25))
    monkeypatch.setattr(pulsarr, "get_pending_held_count", held_mock)

    with caplog.at_level(logging.DEBUG, logger="app.services.admin_ops"):
        res2 = await admin_ops.get_quotas()

    assert "pulsarr" in res2["degraded"]
    assert res2["circuit_breaker_open"] is True
    assert res2["retry_after"] == 25
    assert held_mock.await_count == 1
    assert not [r for r in caplog.records if r.levelno >= logging.WARNING]
    assert any(
        r.levelno == logging.DEBUG and "circuit breaker open" in r.message
        for r in caplog.records
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("exc", "expect_maintenance"),
    [
        (CircuitBreakerOpenError("pulsarr", 42), False),
        (ServiceMaintenanceError("pulsarr"), True),
    ],
)
async def test_admin_get_quotas_aborts_held_count_batch_on_breaker_or_maintenance(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    exc: Exception,
    expect_maintenance: bool,
):
    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr:3003")
    monkeypatch.setattr(pulsarr, "api_key", "p-key")

    with Session(engine) as s:
        for i in range(8):
            s.add(
                User(
                    plex_user_id=f"batch-u-{i}",
                    plex_uuid=f"batch-uuid-{i}",
                    username=f"batchuser{i}",
                    role=Role.USER,
                    pulsarr_user_id=f"batch-pid-{i}",
                )
            )
        s.commit()

    monkeypatch.setattr(
        pulsarr,
        "get_bulk_quota_status",
        AsyncMock(return_value={f"batch-pid-{i}": {"remaining": 5} for i in range(8)}),
    )
    held_mock = AsyncMock(side_effect=exc)
    monkeypatch.setattr(pulsarr, "get_pending_held_count", held_mock)

    with caplog.at_level(logging.DEBUG, logger="app.services.admin_ops"):
        res = await admin_ops.get_quotas()

    assert held_mock.await_count == 1
    assert not [r for r in caplog.records if r.levelno >= logging.WARNING]
    if expect_maintenance:
        assert res["maintenance"] is True
        assert res["degraded"] == {}
        assert "circuit_breaker_open" not in res
    else:
        assert res["circuit_breaker_open"] is True
        assert res["retry_after"] == 42
        assert "pulsarr" in res["degraded"]


# ---------------------------------------------------------------------------
# 4. remediate_download: preserve partial Arr errors + DEBUG log for breaker/maintenance
# ---------------------------------------------------------------------------


def test_remediate_download_partial_arr_generic_error_returns_502(
    monkeypatch: pytest.MonkeyPatch,
    as_owner: TestClient,
    caplog: pytest.LogCaptureFixture,
):
    monkeypatch.setattr(radarr, "base_url", "http://radarr:7878")
    monkeypatch.setattr(radarr, "api_key", "rad-key")
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr:8989")
    monkeypatch.setattr(sonarr, "api_key", "son-key")

    monkeypatch.setattr(
        radarr,
        "get_queue",
        AsyncMock(side_effect=IntegrationError("radarr", "HTTP 500", status_code=500)),
    )
    monkeypatch.setattr(sonarr, "get_queue", AsyncMock(return_value=[]))

    with caplog.at_level(logging.WARNING):
        resp = as_owner.post(
            "/api/admin/downloads/remediate",
            json={"action": "blocklist_and_research", "title": "Dune"},
        )

    assert resp.status_code == 502
    body = resp.json()
    assert body["error_code"] == "arr_queue_load_failed"
    assert "[radarr] HTTP 500" in body["detail"]
    assert any(r.levelno == logging.WARNING and r.name == "app.services.admin_ops" for r in caplog.records)


def test_remediate_download_partial_arr_open_breaker_returns_503_with_retry_after_and_zero_warnings(
    monkeypatch: pytest.MonkeyPatch,
    as_owner: TestClient,
    caplog: pytest.LogCaptureFixture,
):
    monkeypatch.setattr(radarr, "base_url", "http://radarr:7878")
    monkeypatch.setattr(radarr, "api_key", "rad-key")
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr:8989")
    monkeypatch.setattr(sonarr, "api_key", "son-key")

    monkeypatch.setattr(
        radarr,
        "get_queue",
        AsyncMock(side_effect=CircuitBreakerOpenError("radarr", retry_after=35)),
    )
    monkeypatch.setattr(sonarr, "get_queue", AsyncMock(return_value=[]))

    with caplog.at_level(logging.DEBUG):
        resp = as_owner.post(
            "/api/admin/downloads/remediate",
            json={"action": "blocklist_and_research", "title": "Dune"},
        )

    assert resp.status_code == 503
    assert resp.headers.get("Retry-After") == "35"
    body = resp.json()
    assert body["error_code"] == "service_temporarily_unavailable"
    assert "temporarily unavailable" in body["detail"]
    assert not [
        r for r in caplog.records
        if r.levelno >= logging.WARNING
        and r.name in {"app.services.admin_ops", "app.routers.admin"}
    ]


def test_remediate_download_partial_arr_maintenance_returns_503_and_zero_warnings(
    monkeypatch: pytest.MonkeyPatch,
    as_owner: TestClient,
    caplog: pytest.LogCaptureFixture,
):
    monkeypatch.setattr(radarr, "base_url", "http://radarr:7878")
    monkeypatch.setattr(radarr, "api_key", "rad-key")
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr:8989")
    monkeypatch.setattr(sonarr, "api_key", "son-key")

    monkeypatch.setattr(
        radarr,
        "get_queue",
        AsyncMock(side_effect=ServiceMaintenanceError("radarr")),
    )
    monkeypatch.setattr(sonarr, "get_queue", AsyncMock(return_value=[]))

    with caplog.at_level(logging.DEBUG):
        resp = as_owner.post(
            "/api/admin/downloads/remediate",
            json={"action": "blocklist_and_research", "title": "Dune"},
        )

    assert resp.status_code == 503
    assert "retry-after" not in {k.lower() for k in resp.headers}
    assert resp.json()["error_code"] == "service_in_maintenance"
    assert not [
        r for r in caplog.records
        if r.levelno >= logging.WARNING
        and r.name in {"app.services.admin_ops", "app.routers.admin"}
    ]


def test_remediate_download_partial_arr_error_succeeds_when_other_arr_matches(
    monkeypatch: pytest.MonkeyPatch,
    as_owner: TestClient,
):
    monkeypatch.setattr(radarr, "base_url", "http://radarr:7878")
    monkeypatch.setattr(radarr, "api_key", "rad-key")
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr:8989")
    monkeypatch.setattr(sonarr, "api_key", "son-key")

    monkeypatch.setattr(
        radarr,
        "get_queue",
        AsyncMock(side_effect=CircuitBreakerOpenError("radarr", retry_after=30)),
    )
    monkeypatch.setattr(
        sonarr,
        "get_queue",
        AsyncMock(
            return_value=[
                {
                    "id": 77,
                    "seriesId": 10,
                    "episodeId": 101,
                    "downloadId": "feedbeef",
                    "series": {"id": 10, "title": "Severance"},
                }
            ]
        ),
    )
    monkeypatch.setattr(sonarr, "blocklist_and_research", AsyncMock(return_value={"ok": True}))

    resp = as_owner.post(
        "/api/admin/downloads/remediate",
        json={"action": "blocklist_and_research", "torrent_hash": "feedbeef"},
    )

    assert resp.status_code == 200
    assert resp.json()["ok"] is True


def test_remediate_download_all_arr_succeed_zero_matches_returns_404(
    monkeypatch: pytest.MonkeyPatch,
    as_owner: TestClient,
):
    monkeypatch.setattr(radarr, "base_url", "http://radarr:7878")
    monkeypatch.setattr(radarr, "api_key", "rad-key")
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr:8989")
    monkeypatch.setattr(sonarr, "api_key", "son-key")

    monkeypatch.setattr(radarr, "get_queue", AsyncMock(return_value=[]))
    monkeypatch.setattr(sonarr, "get_queue", AsyncMock(return_value=[]))

    resp = as_owner.post(
        "/api/admin/downloads/remediate",
        json={"action": "blocklist_and_research", "title": "Nonexistent Movie"},
    )

    assert resp.status_code == 404
    assert resp.json()["error_code"] == "queue_item_not_found"


# ---------------------------------------------------------------------------
# 5. Summarized Arr tag-sync failure logging & Plex identity outage logging
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_ensure_library_searchable_tags_summarizes_partial_failures_and_logs_items_at_debug(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
):
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "rad-key")

    items = [
        {"id": i, "title": f"Movie {i}", "monitored": True, "hasFile": False, "genres": ["Drama"], "tags": []}
        for i in range(1, 5)
    ]

    async def fake_put(path: str, json: dict):
        movie_id = int(path.rsplit("/", 1)[-1])
        if movie_id >= 2:
            raise IntegrationError(
                "radarr",
                f"HTTP 500 apikey=arrsecret{movie_id}",
                status_code=500,
            )
        return json

    monkeypatch.setattr(radarr, "get_category_tag_ids", AsyncMock(return_value={"anime": 1, "non-anime": 2}))
    monkeypatch.setattr(radarr, "get_library_items", AsyncMock(return_value=items))
    monkeypatch.setattr(radarr, "put", fake_put)

    with caplog.at_level(logging.DEBUG, logger="app.integrations.arr"):
        updated = await radarr.ensure_library_searchable_tags()

    assert int(updated) == 1
    assert getattr(updated, "had_errors", False) is True
    assert getattr(updated, "error_count", 0) == 3

    arr_warnings = [
        r for r in caplog.records
        if r.name == "app.integrations.arr" and r.levelno >= logging.WARNING
    ]
    assert len(arr_warnings) == 1
    assert "3 item(s)" in arr_warnings[0].message
    assert "arrsecret" not in arr_warnings[0].message

    arr_debug = [
        r for r in caplog.records
        if r.name == "app.integrations.arr"
        and r.levelno == logging.DEBUG
        and "Failed to ensure searchable tag for" in r.message
    ]
    assert len(arr_debug) == 3


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "exc",
    [
        ServiceMaintenanceError("plex"),
        CircuitBreakerOpenError("plex", retry_after=30),
    ],
)
async def test_plex_get_machine_identifier_logs_debug_during_maintenance_and_open_breaker(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    exc: Exception,
):
    monkeypatch.setattr(plex, "base_url", "http://plex.test:32400")
    monkeypatch.setattr(plex, "token", "plex-token")
    monkeypatch.setattr(plex, "get", AsyncMock(side_effect=exc))

    with caplog.at_level(logging.DEBUG, logger="app.integrations.plex"):
        machine_id = await plex.get_machine_identifier()

    assert machine_id is None
    assert not [
        r for r in caplog.records
        if r.name == "app.integrations.plex" and r.levelno >= logging.WARNING
    ]
    debug_records = [
        r for r in caplog.records
        if r.name == "app.integrations.plex" and r.levelno == logging.DEBUG
    ]
    assert len(debug_records) == 1
    assert "Could not read Plex machine identifier" in debug_records[0].message


@pytest.mark.asyncio
async def test_plex_get_machine_identifier_logs_sanitized_warning_on_generic_error(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
):
    monkeypatch.setattr(plex, "base_url", "http://plex.test:32400")
    monkeypatch.setattr(plex, "token", "plex-token")
    monkeypatch.setattr(
        plex,
        "get",
        AsyncMock(
            side_effect=IntegrationError(
                "plex",
                "HTTP 500 X-Plex-Token=topsecret999",
                status_code=500,
            )
        ),
    )

    with caplog.at_level(logging.DEBUG, logger="app.integrations.plex"):
        machine_id = await plex.get_machine_identifier()

    assert machine_id is None
    warnings = [
        r for r in caplog.records
        if r.name == "app.integrations.plex" and r.levelno == logging.WARNING
    ]
    assert len(warnings) == 1
    assert "Could not read Plex machine identifier" in warnings[0].message
    assert "topsecret999" not in warnings[0].message


@pytest.mark.asyncio
@pytest.mark.parametrize("failing_service", ["qbittorrent", "radarr", "sonarr"])
async def test_download_telemetry_reraises_unexpected_exception(
    monkeypatch: pytest.MonkeyPatch,
    owner: User,
    failing_service: str,
):
    monkeypatch.setattr(qbittorrent, "base_url", "http://qb:8080")
    monkeypatch.setattr(radarr, "base_url", "http://radarr:7878")
    monkeypatch.setattr(radarr, "api_key", "rad-key")
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr:8989")
    monkeypatch.setattr(sonarr, "api_key", "son-key")

    boom = RuntimeError(f"unexpected {failing_service} failure")
    monkeypatch.setattr(
        qbittorrent,
        "get_transfer_info",
        AsyncMock(side_effect=boom)
        if failing_service == "qbittorrent"
        else AsyncMock(return_value={"connection_status": "connected"}),
    )
    monkeypatch.setattr(
        radarr,
        "get_queue",
        AsyncMock(side_effect=boom) if failing_service == "radarr" else AsyncMock(return_value=[]),
    )
    monkeypatch.setattr(
        sonarr,
        "get_queue",
        AsyncMock(side_effect=boom) if failing_service == "sonarr" else AsyncMock(return_value=[]),
    )
    monkeypatch.setattr(radarr, "get_user_tag_ids", AsyncMock(return_value=set()))
    monkeypatch.setattr(sonarr, "get_user_tag_ids", AsyncMock(return_value=set()))

    with pytest.raises(RuntimeError, match=f"unexpected {failing_service} failure"):
        await get_filtered_download_telemetry(owner)


@pytest.mark.asyncio
@pytest.mark.parametrize("failing_service", ["qbittorrent", "radarr", "sonarr"])
async def test_stuck_downloads_summary_reraises_unexpected_exception(
    monkeypatch: pytest.MonkeyPatch,
    failing_service: str,
):
    monkeypatch.setattr(qbittorrent, "base_url", "http://qb:8080")
    monkeypatch.setattr(radarr, "base_url", "http://radarr:7878")
    monkeypatch.setattr(radarr, "api_key", "rad-key")
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr:8989")
    monkeypatch.setattr(sonarr, "api_key", "son-key")

    boom = RuntimeError(f"unexpected {failing_service} failure")
    monkeypatch.setattr(
        qbittorrent,
        "get_transfer_info",
        AsyncMock(side_effect=boom)
        if failing_service == "qbittorrent"
        else AsyncMock(return_value={"connection_status": "connected"}),
    )
    monkeypatch.setattr(
        radarr,
        "get_queue",
        AsyncMock(side_effect=boom) if failing_service == "radarr" else AsyncMock(return_value=[]),
    )
    monkeypatch.setattr(
        sonarr,
        "get_queue",
        AsyncMock(side_effect=boom) if failing_service == "sonarr" else AsyncMock(return_value=[]),
    )

    with pytest.raises(RuntimeError, match=f"unexpected {failing_service} failure"):
        await get_admin_stuck_downloads_summary()


