"""Tests for structured integration diagnostics, on-demand probes, degraded reporting, and maintenance mode."""

from __future__ import annotations

import asyncio
import json
import logging
from unittest.mock import AsyncMock

import httpx
import pytest
import respx
from fastapi.testclient import TestClient
from sqlmodel import Session, select

from app.config import settings
from app.integrations.arr import radarr, sonarr
from app.integrations.base import (
    _SERVICE_CACHE_REGISTRY,
    IntegrationError,
    ServiceMaintenanceError,
    is_service_in_maintenance,
    load_maintenance_state,
    reset_maintenance_state_cache,
    sanitize_error_message,
)
from app.integrations.omnisub import OmnisubError, OmnisubMaintenanceError, omnisub
from app.integrations.pulsarr import pulsarr
from app.integrations.qbittorrent import AUTH_FAILURE_THRESHOLD, qbittorrent
from app.integrations.tautulli import tautulli
from app.models import IntegrationStateEntry, SharedMutationAudit
from app.routers.status import get_arr_health_summary


def test_sanitize_error_message_redacts_secrets(monkeypatch):
    monkeypatch.setattr(settings, "tautulli_api_key", "super-secret-tautulli-key")
    monkeypatch.setattr(settings, "plex_token", "plex-tok-987654")

    raw = (
        "[tautulli] HTTP 502: GET http://tautulli:8181/api/v2"
        "?apikey=super-secret-tautulli-key&X-Plex-Token=plex-tok-987654"
        " Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig"
    )
    cleaned = sanitize_error_message(raw)
    assert "super-secret-tautulli-key" not in cleaned
    assert "plex-tok-987654" not in cleaned
    assert "eyJhbGciOiJIUzI1NiJ9" not in cleaned
    assert "[redacted]" in cleaned
    assert not cleaned.startswith("[tautulli]")


@pytest.mark.asyncio
@respx.mock
async def test_service_client_probe_records_diagnostics_and_logs_warning(monkeypatch, caplog):
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "radarr-secret-xyz")

    respx.get("http://radarr.test:7878/api/v3/system/status").respond(
        status_code=503,
        text="Service unavailable for api_key=radarr-secret-xyz",
    )

    with caplog.at_level(logging.WARNING, logger="app.integrations.base"):
        result = await radarr.probe()

    assert result["configured"] is True
    assert result["reachable"] is False
    assert result["maintenance"] is False
    assert result["status_code"] == 503
    assert isinstance(result["latency_ms"], int) and result["latency_ms"] >= 0
    assert result["checked_at"]
    assert result["error"] is not None
    assert "radarr-secret-xyz" not in result["error"]
    assert any("radarr health probe failed" in rec.message for rec in caplog.records)

    # Backward-compatible ping() returns False.
    assert await radarr.ping() is False


@respx.mock
def test_integrations_force_bypass_and_single_service_test(
    as_owner: TestClient,
    monkeypatch,
):
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "radarr-key-123")

    calls = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        if calls == 1:
            return httpx.Response(500, text="database locked")
        return httpx.Response(200, json={"version": "5.0.0"})

    respx.get("http://radarr.test:7878/api/v3/system/status").mock(side_effect=handler)

    # First call populates cache with failing state.
    r1 = as_owner.get("/api/status/integrations")
    assert r1.status_code == 200
    d1 = r1.json()
    assert len(d1) == 12
    assert d1["radarr"]["configured"] is True
    assert d1["radarr"]["reachable"] is False
    assert d1["radarr"]["status_code"] == 500
    assert "database locked" in (d1["radarr"]["error"] or "")
    assert d1["radarr"]["checked_at"]
    assert calls == 1

    # Second call without force uses cache (no new upstream call).
    r2 = as_owner.get("/api/status/integrations")
    assert r2.status_code == 200
    assert r2.json()["radarr"]["reachable"] is False
    assert calls == 1

    # On-demand single-service test bypasses cache and updates cached state.
    r_test = as_owner.post("/api/admin/integrations/radarr/test")
    assert r_test.status_code == 200
    body = r_test.json()
    assert body["ok"] is True
    assert body["service"] == "radarr"
    assert body["reachable"] is True
    assert body["status_code"] == 200
    assert body["error"] is None
    assert calls == 2

    # Cached GET now reflects the refreshed healthy state without re-probing.
    r3 = as_owner.get("/api/status/integrations")
    assert r3.status_code == 200
    assert r3.json()["radarr"]["reachable"] is True
    assert calls == 2

    # force=true clears the cache and executes a fresh probe.
    r4 = as_owner.get("/api/status/integrations?force=true")
    assert r4.status_code == 200
    assert r4.json()["radarr"]["reachable"] is True
    assert calls == 3

    assert as_owner.post("/api/admin/integrations/nonexistent/test").status_code == 404


def test_non_admin_forbidden_from_integration_controls(as_viewer: TestClient):
    assert as_viewer.get("/api/status/integrations").status_code == 403
    assert as_viewer.get("/api/status/integrations?force=true").status_code == 403
    assert as_viewer.post("/api/admin/integrations/radarr/test").status_code == 403
    assert as_viewer.post("/api/admin/integrations/radarr/reset-breaker").status_code == 403
    assert as_viewer.patch("/api/admin/integrations/omnisub", json={"maintenance": True}).status_code == 403


@pytest.mark.asyncio
async def test_arr_health_summary_logs_warning_and_marks_degraded(monkeypatch, caplog):
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "secret-radarr")
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr.test:8989")
    monkeypatch.setattr(sonarr, "api_key", "secret-sonarr")

    monkeypatch.setattr(
        radarr,
        "get_health",
        AsyncMock(side_effect=IntegrationError("radarr", "HTTP 502: bad gateway", status_code=502)),
    )
    monkeypatch.setattr(
        sonarr,
        "get_health",
        AsyncMock(return_value=[{"type": "warning", "message": "Disk low", "source": "DiskCheck"}]),
    )

    with caplog.at_level(logging.WARNING, logger="app.routers.status"):
        summary = await get_arr_health_summary()

    assert summary["radarr"] == []
    assert len(summary["sonarr"]) == 1
    assert "radarr" in summary["degraded"]
    assert "502" in summary["degraded"]["radarr"]
    assert "sonarr" not in summary["degraded"]
    assert any("Arr health check failed for radarr" in r.message for r in caplog.records)


def test_admin_overview_surfaces_degraded_sources_and_logs_warning(
    as_owner: TestClient,
    monkeypatch,
    caplog,
):
    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr.test:3003")
    monkeypatch.setattr(pulsarr, "api_key", "pulsarr-key")
    monkeypatch.setattr(tautulli, "base_url", "http://tautulli.test:8181")
    monkeypatch.setattr(tautulli, "api_key", "tautulli-key")
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "radarr-key")
    monkeypatch.setattr(qbittorrent, "base_url", "http://qb.test:8080")

    monkeypatch.setattr(
        pulsarr,
        "get_approval_stats",
        AsyncMock(side_effect=IntegrationError("pulsarr", "HTTP 503: unavailable", status_code=503)),
    )
    monkeypatch.setattr(
        tautulli,
        "get_activity",
        AsyncMock(side_effect=IntegrationError("tautulli", "unreachable: timed out")),
    )
    monkeypatch.setattr(
        radarr,
        "get_health",
        AsyncMock(side_effect=IntegrationError("radarr", "HTTP 500: error", status_code=500)),
    )
    monkeypatch.setattr(radarr, "get_queue", AsyncMock(return_value=[]))
    monkeypatch.setattr(
        qbittorrent,
        "get_torrents_summary",
        AsyncMock(side_effect=IntegrationError("qbittorrent", "unreachable: connection refused")),
    )
    monkeypatch.setattr(
        qbittorrent,
        "get_transfer_info",
        AsyncMock(side_effect=IntegrationError("qbittorrent", "unreachable: connection refused")),
    )
    monkeypatch.setattr(
        "app.routers.admin._probe_integrations",
        AsyncMock(return_value={}),
    )

    with caplog.at_level(logging.WARNING):
        resp = as_owner.get("/api/admin/overview")

    assert resp.status_code == 200
    data = resp.json()
    # Backward-compatible numeric fields still present.
    assert data["pending_approvals"] == 0
    assert data["active_streams"] == 0
    assert data["stuck_downloads"] == 0
    # Degraded map explicitly names every failing upstream.
    degraded = data["degraded"]
    assert "pulsarr" in degraded
    assert "tautulli" in degraded
    assert "radarr" in degraded
    assert "qbittorrent" in degraded
    assert any("Pulsarr" in r.message for r in caplog.records)
    assert any("Tautulli" in r.message for r in caplog.records)


@pytest.mark.asyncio
async def test_maintenance_mode_persists_audits_and_short_circuits_clients(
    as_owner: TestClient,
    db: Session,
    monkeypatch,
):
    monkeypatch.setattr(omnisub, "base_url", "http://omnisub.test:9000")
    monkeypatch.setattr(omnisub, "api_key", "omni-key")
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "radarr-key")

    # Unknown service returns 404.
    assert as_owner.patch("/api/admin/integrations/unknown", json={"maintenance": True}).status_code == 404

    # Enable maintenance mode on omnisub.
    resp = as_owner.patch("/api/admin/integrations/omnisub", json={"maintenance": True})
    assert resp.status_code == 200
    payload = resp.json()
    assert payload["ok"] is True
    assert payload["service"] == "omnisub"
    assert payload["maintenance"] is True
    assert payload["status"]["maintenance"] is True
    assert payload["status"]["reachable"] is False
    assert payload["status"]["status_code"] == 503

    # Verify DB persistence & SharedMutationAudit row.
    entry = db.get(IntegrationStateEntry, "omnisub")
    assert entry is not None and entry.maintenance is True

    audits = db.exec(
        select(SharedMutationAudit).where(SharedMutationAudit.kind == "integration_maintenance")
    ).all()
    assert len(audits) == 1
    assert "omnisub" in audits[0].title

    # Simulate server restart by clearing in-memory cache and reloading from SQLite.
    reset_maintenance_state_cache()
    load_maintenance_state()
    assert is_service_in_maintenance("omnisub") is True

    # Outbound calls to omnisub short-circuit immediately with OmnisubMaintenanceError (also ServiceMaintenanceError & OmnisubError).
    with pytest.raises(OmnisubMaintenanceError) as exc_info:
        await omnisub.capabilities()
    assert isinstance(exc_info.value, ServiceMaintenanceError)
    assert isinstance(exc_info.value, OmnisubError)
    assert exc_info.value.code == "maintenance"
    assert exc_info.value.status_code == 503

    # Enable maintenance on radarr and confirm ServiceClient._require short-circuits.
    r_rad = as_owner.patch("/api/admin/integrations/radarr", json={"maintenance": True})
    assert r_rad.status_code == 200
    with pytest.raises(ServiceMaintenanceError):
        await radarr.get("/api/v3/system/status")

    # Disable maintenance on omnisub and verify persisted update + second audit entry.
    r_off = as_owner.patch("/api/admin/integrations/omnisub", json={"maintenance": False})
    assert r_off.status_code == 200
    assert r_off.json()["maintenance"] is False
    reset_maintenance_state_cache()
    assert is_service_in_maintenance("omnisub") is False


@pytest.mark.asyncio
async def test_unconfigured_integration_probe_omits_checked_at_and_rejects_maintenance_patch(
    as_owner: TestClient,
    db: Session,
    monkeypatch,
):
    monkeypatch.setattr(omnisub, "base_url", "")
    monkeypatch.setattr(omnisub, "api_key", "")
    assert omnisub.configured is False

    probe_result = await omnisub.probe()
    assert probe_result["configured"] is False
    assert probe_result["reachable"] is False
    assert probe_result["checked_at"] is None

    resp = as_owner.patch("/api/admin/integrations/omnisub", json={"maintenance": True})
    assert resp.status_code == 409
    body = resp.json()
    assert body["error_code"] == "integration_not_configured"

    assert db.get(IntegrationStateEntry, "omnisub") is None
    audits = db.exec(
        select(SharedMutationAudit).where(SharedMutationAudit.kind == "integration_maintenance")
    ).all()
    assert audits == []
    assert is_service_in_maintenance("omnisub") is False


@respx.mock
def test_integrations_status_exposes_circuit_breaker_for_all_eight_services(
    as_owner: TestClient,
):
    r = as_owner.get("/api/status/integrations?force=true")
    assert r.status_code == 200
    data = r.json()
    assert len(data) == 12
    for name, diag in data.items():
        assert "circuit_breaker" in diag, f"missing circuit_breaker for {name}"
        cb = diag["circuit_breaker"]
        assert set(cb.keys()) == {"state", "failures", "threshold", "retry_after_seconds"}
        assert cb["state"] in {"closed", "open", "half_open"}
        assert isinstance(cb["failures"], int)
        assert isinstance(cb["threshold"], int) and cb["threshold"] > 0
        assert isinstance(cb["retry_after_seconds"], int) and cb["retry_after_seconds"] >= 0


@respx.mock
def test_admin_test_resets_open_and_half_open_breaker_and_skips_in_maintenance(
    as_owner: TestClient,
    db: Session,
    monkeypatch,
):
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "radarr-key-123")

    route = respx.get("http://radarr.test:7878/api/v3/system/status").mock(
        return_value=httpx.Response(200, json={"version": "5.0.0"})
    )

    # Trip radarr's breaker to open with active cooldown.
    for _ in range(radarr.breaker.threshold):
        radarr.breaker.record_failure()
    assert radarr.breaker.state == "open"
    assert radarr.breaker.retry_after() > 0

    # Manual Test Now resets the open breaker, records an audit entry, and runs a live upstream probe.
    resp = as_owner.post("/api/admin/integrations/radarr/test")
    assert resp.status_code == 200
    body = resp.json()
    assert body["ok"] is True
    assert body["reachable"] is True
    assert body["status_code"] == 200
    assert body["circuit_breaker"]["state"] == "closed"
    assert body["circuit_breaker"]["failures"] == 0
    assert radarr.breaker.state == "closed"
    assert route.call_count == 1

    audits = db.exec(
        select(SharedMutationAudit)
        .where(SharedMutationAudit.kind == "integration_breaker_reset")
        .order_by(SharedMutationAudit.id)
    ).all()
    assert len(audits) == 1
    assert "radarr" in audits[0].title
    assert json.loads(audits[0].detail_json) == {
        "service": "radarr",
        "previous_state": "open",
        "previous_failures": radarr.breaker.threshold,
        "source": "integration_test",
    }

    # Half-open breaker is also reset and audited by manual Test Now.
    for _ in range(radarr.breaker.threshold):
        radarr.breaker.record_failure()
    radarr.breaker._state = "half_open"
    resp_ho = as_owner.post("/api/admin/integrations/radarr/test")
    assert resp_ho.status_code == 200
    assert resp_ho.json()["reachable"] is True
    assert resp_ho.json()["circuit_breaker"]["state"] == "closed"
    assert route.call_count == 2

    audits = db.exec(
        select(SharedMutationAudit)
        .where(SharedMutationAudit.kind == "integration_breaker_reset")
        .order_by(SharedMutationAudit.id)
    ).all()
    assert len(audits) == 2
    assert json.loads(audits[1].detail_json) == {
        "service": "radarr",
        "previous_state": "half_open",
        "previous_failures": radarr.breaker.threshold,
        "source": "integration_test",
    }

    # When in maintenance mode, manual Test Now does not reset an open breaker or write an audit row.
    for _ in range(radarr.breaker.threshold):
        radarr.breaker.record_failure()
    assert radarr.breaker.state == "open"
    r_maint = as_owner.patch("/api/admin/integrations/radarr", json={"maintenance": True})
    assert r_maint.status_code == 200
    assert radarr.breaker.state == "open"

    resp_maint = as_owner.post("/api/admin/integrations/radarr/test")
    assert resp_maint.status_code == 200
    assert resp_maint.json()["maintenance"] is True
    assert resp_maint.json()["circuit_breaker"]["state"] == "open"
    assert radarr.breaker.state == "open"
    assert route.call_count == 2

    audits_after_maint = db.exec(
        select(SharedMutationAudit)
        .where(SharedMutationAudit.kind == "integration_breaker_reset")
        .order_by(SharedMutationAudit.id)
    ).all()
    assert len(audits_after_maint) == 2


@respx.mock
def test_maintenance_unpause_resets_open_breaker_and_probes_live(
    as_owner: TestClient,
    monkeypatch,
):
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "radarr-key-123")

    route = respx.get("http://radarr.test:7878/api/v3/system/status").mock(
        return_value=httpx.Response(200, json={"version": "5.0.0"})
    )

    # Breaker opens before maintenance mode is enabled.
    for _ in range(radarr.breaker.threshold):
        radarr.breaker.record_failure()
    assert radarr.breaker.state == "open"
    assert radarr.breaker.retry_after() > 0

    r_on = as_owner.patch("/api/admin/integrations/radarr", json={"maintenance": True})
    assert r_on.status_code == 200
    assert radarr.breaker.state == "open"
    assert route.call_count == 0

    # Disabling maintenance resets the breaker and completes a live probe immediately.
    r_off = as_owner.patch("/api/admin/integrations/radarr", json={"maintenance": False})
    assert r_off.status_code == 200
    payload = r_off.json()
    assert payload["maintenance"] is False
    assert payload["status"]["reachable"] is True
    assert payload["status"]["status_code"] == 200
    assert payload["status"]["circuit_breaker"]["state"] == "closed"
    assert payload["status"]["circuit_breaker"]["failures"] == 0
    assert radarr.breaker.state == "closed"
    assert route.call_count == 1


@respx.mock
def test_reset_breaker_endpoint_resets_audits_and_refreshes_cache(
    as_owner: TestClient,
    db: Session,
    monkeypatch,
):
    # Unknown service returns 404.
    assert as_owner.post("/api/admin/integrations/unknown/reset-breaker").status_code == 404

    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "radarr-key-123")

    # Trip breaker and populate status cache while breaker is open.
    for _ in range(radarr.breaker.threshold):
        radarr.breaker.record_failure()
    assert radarr.breaker.state == "open"

    route = respx.get("http://radarr.test:7878/api/v3/system/status").mock(
        return_value=httpx.Response(200, json={"version": "5.0.0"})
    )

    r_cached_before = as_owner.get("/api/status/integrations?force=true")
    assert r_cached_before.status_code == 200
    assert r_cached_before.json()["radarr"]["reachable"] is False
    assert r_cached_before.json()["radarr"]["circuit_breaker"]["state"] == "open"
    assert route.call_count == 0

    # Explicit reset-breaker closes the breaker, records an audit entry, probes live, and refreshes cache.
    r_reset = as_owner.post("/api/admin/integrations/radarr/reset-breaker")
    assert r_reset.status_code == 200
    body = r_reset.json()
    assert body["ok"] is True
    assert body["service"] == "radarr"
    assert body["previous_state"] == "open"
    assert body["status"]["reachable"] is True
    assert body["status"]["circuit_breaker"]["state"] == "closed"
    assert body["status"]["circuit_breaker"]["failures"] == 0
    assert radarr.breaker.state == "closed"
    assert route.call_count == 1

    # Verify SharedMutationAudit entry was persisted.
    audits = db.exec(
        select(SharedMutationAudit).where(SharedMutationAudit.kind == "integration_breaker_reset")
    ).all()
    assert len(audits) == 1
    assert "radarr" in audits[0].title
    assert json.loads(audits[0].detail_json)["source"] == "reset_breaker"

    # Subsequent cached GET returns the refreshed healthy/closed state without re-probing.
    r_cached_after = as_owner.get("/api/status/integrations")
    assert r_cached_after.status_code == 200
    assert r_cached_after.json()["radarr"]["reachable"] is True
    assert r_cached_after.json()["radarr"]["circuit_breaker"]["state"] == "closed"
    assert route.call_count == 1



@pytest.mark.asyncio
@respx.mock
async def test_probe_emits_structured_error_codes(monkeypatch):
    # 1. Unconfigured -> error_code is None
    monkeypatch.setattr(radarr, "base_url", None)
    monkeypatch.setattr(radarr, "api_key", None)
    unconf = await radarr.probe()
    assert unconf["configured"] is False
    assert unconf["error_code"] is None
    assert unconf["error"] is None

    # 2. Healthy -> error_code is None
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "radarr-key")
    respx.get("http://radarr.test:7878/api/v3/system/status").respond(200, json={"version": "5.0"})
    healthy = await radarr.probe()
    assert healthy["reachable"] is True
    assert healthy["error_code"] is None
    assert healthy["error"] is None

    # 3. HTTP error -> error_code == "http_error" alongside sanitized error
    respx.get("http://radarr.test:7878/api/v3/system/status").respond(502, text="bad gateway")
    http_err = await radarr.probe()
    assert http_err["reachable"] is False
    assert http_err["status_code"] == 502
    assert http_err["error_code"] == "http_error"
    assert http_err["error"] is not None

    # 4. Network unreachable -> error_code == "unreachable"
    respx.get("http://radarr.test:7878/api/v3/system/status").mock(
        side_effect=httpx.ConnectError("connection refused")
    )
    unreach = await radarr.probe()
    assert unreach["reachable"] is False
    assert unreach["status_code"] is None
    assert unreach["error_code"] == "unreachable"
    assert unreach["error"] is not None

    # 5. Maintenance mode -> error_code == "maintenance_mode"
    monkeypatch.setattr("app.integrations.base.is_service_in_maintenance", lambda _name: True)
    maint = await radarr.probe()
    assert maint["maintenance"] is True
    assert maint["reachable"] is False
    assert maint["status_code"] == 503
    assert maint["error_code"] == "maintenance_mode"
    assert maint["error"] == "Service is in maintenance mode"


def test_status_integrations_reports_circuit_breaker_open_for_standard_and_omnisub(
    as_owner: TestClient,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
):
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "radarr-key")
    monkeypatch.setattr(omnisub, "base_url", "http://omnisub.test:9000")
    monkeypatch.setattr(omnisub, "api_key", "omnisub-key")

    for client in (radarr, omnisub):
        client.breaker.reset()
        for _ in range(client.breaker.threshold):
            client.breaker.record_failure()
        assert client.breaker.state == "open"

    caplog.clear()
    with caplog.at_level(logging.DEBUG, logger="app.integrations.base"):
        resp = as_owner.get("/api/status/integrations?force=true")

    assert resp.status_code == 200
    data = resp.json()

    for key in ("radarr", "omnisub"):
        entry = data[key]
        assert entry["configured"] is True
        assert entry["reachable"] is False
        assert entry["maintenance"] is False
        assert entry["error_code"] == "circuit_breaker_open"
        assert entry["status_code"] is None
        assert entry["latency_ms"] is None
        assert entry["error"] is not None
        assert entry["circuit_breaker"]["state"] == "open"

    assert [r for r in caplog.records if r.levelno >= logging.WARNING] == []
    assert any(
        r.levelno == logging.DEBUG and "radarr health probe skipped (circuit breaker open)" in r.message
        for r in caplog.records
    )
    assert any(
        r.levelno == logging.DEBUG and "omnisub health probe skipped (circuit breaker open)" in r.message
        for r in caplog.records
    )


def _configure_qbittorrent_for_auth_recovery(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(qbittorrent, "base_url", "http://qbit.test:8080")
    monkeypatch.setattr(qbittorrent, "username", "admin")
    monkeypatch.setattr(qbittorrent, "password", "secret-pass")
    monkeypatch.setattr(qbittorrent, "_sid", None)
    qbittorrent.reset_recovery_state()


def _trigger_qbittorrent_auth_cooldown(as_owner: TestClient) -> None:
    for _ in range(AUTH_FAILURE_THRESHOLD):
        resp = as_owner.get("/api/status/integrations?force=true")
        assert resp.status_code == 200
        assert resp.json()["qbittorrent"]["reachable"] is False
        assert resp.json()["qbittorrent"]["status_code"] == 403
    assert qbittorrent._auth_failures == AUTH_FAILURE_THRESHOLD
    assert qbittorrent._auth_cooldown_until is not None
    # HTTP 403 auth failures must not open the circuit breaker.
    assert qbittorrent.breaker.state == "closed"


@respx.mock
def test_qbittorrent_auth_cooldown_recovery_via_admin_test_and_maintenance_guard(
    as_owner: TestClient,
    db: Session,
    monkeypatch: pytest.MonkeyPatch,
):
    _configure_qbittorrent_for_auth_recovery(monkeypatch)

    allow_login = False

    def login_handler(_request: httpx.Request) -> httpx.Response:
        if allow_login:
            return httpx.Response(200, text="Ok.", headers={"Set-Cookie": "SID=sid-test-ok"})
        return httpx.Response(403, text="Fails.")

    login_route = respx.post("http://qbit.test:8080/api/v2/auth/login").mock(
        side_effect=login_handler
    )
    transfer_route = respx.get("http://qbit.test:8080/api/v2/transfer/info").mock(
        return_value=httpx.Response(200, json={"dl_info_speed": 1024, "up_info_speed": 0})
    )

    _trigger_qbittorrent_auth_cooldown(as_owner)
    assert login_route.call_count == AUTH_FAILURE_THRESHOLD

    # While in cooldown, a normal forced probe fails fast without hitting login.
    r_paused = as_owner.get("/api/status/integrations?force=true")
    assert r_paused.status_code == 200
    assert r_paused.json()["qbittorrent"]["reachable"] is False
    assert r_paused.json()["qbittorrent"]["status_code"] == 403
    assert login_route.call_count == AUTH_FAILURE_THRESHOLD

    # Manual Test Now clears auth cooldown and records an audit entry even though the circuit breaker is closed.
    allow_login = True
    r_test = as_owner.post("/api/admin/integrations/qbittorrent/test")
    assert r_test.status_code == 200
    body = r_test.json()
    assert body["ok"] is True
    assert body["reachable"] is True
    assert body["status_code"] == 200
    assert qbittorrent._auth_cooldown_until is None
    assert qbittorrent._auth_failures == 0
    assert login_route.call_count == AUTH_FAILURE_THRESHOLD + 1
    assert transfer_route.call_count == 1

    audits = db.exec(
        select(SharedMutationAudit)
        .where(SharedMutationAudit.kind == "integration_breaker_reset")
        .order_by(SharedMutationAudit.id)
    ).all()
    assert len(audits) == 1
    assert "qbittorrent" in audits[0].title
    assert json.loads(audits[0].detail_json) == {
        "service": "qbittorrent",
        "previous_state": "closed",
        "previous_failures": 0,
        "source": "integration_test",
    }

    # Failed post-recovery logins still count back toward AUTH_FAILURE_THRESHOLD (IP-ban protection).
    allow_login = False
    qbittorrent._sid = None
    _trigger_qbittorrent_auth_cooldown(as_owner)
    cooldown_before_maint = qbittorrent._auth_cooldown_until
    calls_before_maint = login_route.call_count

    # Enabling maintenance and running Test Now in maintenance must preserve auth cooldown and skip audit.
    r_maint = as_owner.patch("/api/admin/integrations/qbittorrent", json={"maintenance": True})
    assert r_maint.status_code == 200
    assert qbittorrent._auth_cooldown_until == cooldown_before_maint

    r_test_maint = as_owner.post("/api/admin/integrations/qbittorrent/test")
    assert r_test_maint.status_code == 200
    assert r_test_maint.json()["maintenance"] is True
    assert qbittorrent._auth_cooldown_until == cooldown_before_maint
    assert login_route.call_count == calls_before_maint

    audits_after_maint = db.exec(
        select(SharedMutationAudit)
        .where(SharedMutationAudit.kind == "integration_breaker_reset")
        .order_by(SharedMutationAudit.id)
    ).all()
    assert len(audits_after_maint) == 1


@respx.mock
def test_qbittorrent_auth_cooldown_recovery_via_reset_breaker(
    as_owner: TestClient,
    db: Session,
    monkeypatch: pytest.MonkeyPatch,
):
    _configure_qbittorrent_for_auth_recovery(monkeypatch)

    allow_login = False

    def login_handler(_request: httpx.Request) -> httpx.Response:
        if allow_login:
            return httpx.Response(200, text="Ok.", headers={"Set-Cookie": "SID=sid-reset-ok"})
        return httpx.Response(403, text="Fails.")

    login_route = respx.post("http://qbit.test:8080/api/v2/auth/login").mock(
        side_effect=login_handler
    )
    transfer_route = respx.get("http://qbit.test:8080/api/v2/transfer/info").mock(
        return_value=httpx.Response(200, json={"dl_info_speed": 2048, "up_info_speed": 512})
    )

    _trigger_qbittorrent_auth_cooldown(as_owner)

    allow_login = True
    r_reset = as_owner.post("/api/admin/integrations/qbittorrent/reset-breaker")
    assert r_reset.status_code == 200
    body = r_reset.json()
    assert body["ok"] is True
    assert body["service"] == "qbittorrent"
    assert body["status"]["reachable"] is True
    assert body["status"]["status_code"] == 200
    assert qbittorrent._auth_cooldown_until is None
    assert qbittorrent._auth_failures == 0
    assert login_route.call_count == AUTH_FAILURE_THRESHOLD + 1
    assert transfer_route.call_count == 1

    audits = db.exec(
        select(SharedMutationAudit).where(SharedMutationAudit.kind == "integration_breaker_reset")
    ).all()
    assert len(audits) == 1
    assert "qbittorrent" in audits[0].title


@respx.mock
def test_qbittorrent_auth_cooldown_recovery_via_maintenance_unpause(
    as_owner: TestClient,
    monkeypatch: pytest.MonkeyPatch,
):
    _configure_qbittorrent_for_auth_recovery(monkeypatch)

    allow_login = False

    def login_handler(_request: httpx.Request) -> httpx.Response:
        if allow_login:
            return httpx.Response(200, text="Ok.", headers={"Set-Cookie": "SID=sid-unpause-ok"})
        return httpx.Response(403, text="Fails.")

    login_route = respx.post("http://qbit.test:8080/api/v2/auth/login").mock(
        side_effect=login_handler
    )
    transfer_route = respx.get("http://qbit.test:8080/api/v2/transfer/info").mock(
        return_value=httpx.Response(200, json={"dl_info_speed": 4096, "up_info_speed": 1024})
    )

    _trigger_qbittorrent_auth_cooldown(as_owner)
    cooldown_before_maint = qbittorrent._auth_cooldown_until

    r_on = as_owner.patch("/api/admin/integrations/qbittorrent", json={"maintenance": True})
    assert r_on.status_code == 200
    assert qbittorrent._auth_cooldown_until == cooldown_before_maint
    assert login_route.call_count == AUTH_FAILURE_THRESHOLD

    # Disabling maintenance clears auth cooldown and completes a live probe immediately.
    allow_login = True
    r_off = as_owner.patch("/api/admin/integrations/qbittorrent", json={"maintenance": False})
    assert r_off.status_code == 200
    payload = r_off.json()
    assert payload["maintenance"] is False
    assert payload["status"]["reachable"] is True
    assert payload["status"]["status_code"] == 200
    assert qbittorrent._auth_cooldown_until is None
    assert qbittorrent._auth_failures == 0
    assert login_route.call_count == AUTH_FAILURE_THRESHOLD + 1
    assert transfer_route.call_count == 1


def _configure_tautulli_for_root_recovery(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(tautulli, "base_url", "http://tautulli.test:8181")
    monkeypatch.setattr(tautulli, "api_key", "tautulli-secret-key")
    monkeypatch.setattr(tautulli, "_failed_root_lookups", {})
    tautulli.reset_recovery_state()


def _trigger_tautulli_negative_root_cache(as_owner: TestClient) -> None:
    resp = as_owner.get("/api/status/integrations?force=true")
    assert resp.status_code == 200
    assert resp.json()["tautulli"]["reachable"] is False
    assert resp.json()["tautulli"]["status_code"] == 404
    assert "http://tautulli.test:8181" in tautulli._failed_root_lookups
    assert tautulli.breaker.state == "closed"


@respx.mock
def test_tautulli_root_cache_recovery_via_admin_test_and_maintenance_guard(
    as_owner: TestClient,
    monkeypatch: pytest.MonkeyPatch,
):
    _configure_tautulli_for_root_recovery(monkeypatch)

    allow_redirect = False

    def root_handler(_request: httpx.Request) -> httpx.Response:
        if allow_redirect:
            return httpx.Response(302, headers={"location": "/tautulli/"})
        return httpx.Response(404, text="Not Found")

    respx.get("http://tautulli.test:8181/api/v2").mock(
        return_value=httpx.Response(404, text="Not Found")
    )
    root_route = respx.get("http://tautulli.test:8181/").mock(side_effect=root_handler)
    subpath_api_route = respx.get("http://tautulli.test:8181/tautulli/api/v2").mock(
        return_value=httpx.Response(
            200,
            json={"response": {"result": "success", "data": "Morpice Plex"}},
        )
    )

    _trigger_tautulli_negative_root_cache(as_owner)
    assert root_route.call_count == 1

    # While negatively cached, a normal forced probe skips root discovery.
    r_cached = as_owner.get("/api/status/integrations?force=true")
    assert r_cached.status_code == 200
    assert r_cached.json()["tautulli"]["reachable"] is False
    assert r_cached.json()["tautulli"]["status_code"] == 404
    assert root_route.call_count == 1

    # Manual Test Now clears _failed_root_lookups and discovers the subpath immediately.
    allow_redirect = True
    r_test = as_owner.post("/api/admin/integrations/tautulli/test")
    assert r_test.status_code == 200
    body = r_test.json()
    assert body["ok"] is True
    assert body["reachable"] is True
    assert body["status_code"] == 200
    assert tautulli._failed_root_lookups == {}
    assert tautulli.base_url == "http://tautulli.test:8181/tautulli"
    assert root_route.call_count == 2
    assert subpath_api_route.call_count == 1

    # Re-enter negative cache and verify maintenance mode preserves _failed_root_lookups.
    allow_redirect = False
    monkeypatch.setattr(tautulli, "base_url", "http://tautulli.test:8181")
    _trigger_tautulli_negative_root_cache(as_owner)
    cached_snapshot = dict(tautulli._failed_root_lookups)
    calls_before_maint = root_route.call_count

    r_maint = as_owner.patch("/api/admin/integrations/tautulli", json={"maintenance": True})
    assert r_maint.status_code == 200
    assert tautulli._failed_root_lookups == cached_snapshot

    r_test_maint = as_owner.post("/api/admin/integrations/tautulli/test")
    assert r_test_maint.status_code == 200
    assert r_test_maint.json()["maintenance"] is True
    assert tautulli._failed_root_lookups == cached_snapshot
    assert root_route.call_count == calls_before_maint


@respx.mock
def test_tautulli_root_cache_recovery_via_reset_breaker(
    as_owner: TestClient,
    db: Session,
    monkeypatch: pytest.MonkeyPatch,
):
    _configure_tautulli_for_root_recovery(monkeypatch)

    allow_redirect = False

    def root_handler(_request: httpx.Request) -> httpx.Response:
        if allow_redirect:
            return httpx.Response(302, headers={"location": "/tautulli/"})
        return httpx.Response(404, text="Not Found")

    respx.get("http://tautulli.test:8181/api/v2").mock(
        return_value=httpx.Response(404, text="Not Found")
    )
    root_route = respx.get("http://tautulli.test:8181/").mock(side_effect=root_handler)
    subpath_api_route = respx.get("http://tautulli.test:8181/tautulli/api/v2").mock(
        return_value=httpx.Response(
            200,
            json={"response": {"result": "success", "data": "Morpice Plex"}},
        )
    )

    _trigger_tautulli_negative_root_cache(as_owner)
    assert root_route.call_count == 1

    allow_redirect = True
    r_reset = as_owner.post("/api/admin/integrations/tautulli/reset-breaker")
    assert r_reset.status_code == 200
    body = r_reset.json()
    assert body["ok"] is True
    assert body["service"] == "tautulli"
    assert body["status"]["reachable"] is True
    assert body["status"]["status_code"] == 200
    assert tautulli._failed_root_lookups == {}
    assert tautulli.base_url == "http://tautulli.test:8181/tautulli"
    assert root_route.call_count == 2
    assert subpath_api_route.call_count == 1

    audits = db.exec(
        select(SharedMutationAudit).where(SharedMutationAudit.kind == "integration_breaker_reset")
    ).all()
    assert len(audits) == 1
    assert "tautulli" in audits[0].title


@respx.mock
def test_tautulli_root_cache_recovery_via_maintenance_unpause(
    as_owner: TestClient,
    monkeypatch: pytest.MonkeyPatch,
):
    _configure_tautulli_for_root_recovery(monkeypatch)

    allow_redirect = False

    def root_handler(_request: httpx.Request) -> httpx.Response:
        if allow_redirect:
            return httpx.Response(302, headers={"location": "/tautulli/"})
        return httpx.Response(404, text="Not Found")

    respx.get("http://tautulli.test:8181/api/v2").mock(
        return_value=httpx.Response(404, text="Not Found")
    )
    root_route = respx.get("http://tautulli.test:8181/").mock(side_effect=root_handler)
    subpath_api_route = respx.get("http://tautulli.test:8181/tautulli/api/v2").mock(
        return_value=httpx.Response(
            200,
            json={"response": {"result": "success", "data": "Morpice Plex"}},
        )
    )

    _trigger_tautulli_negative_root_cache(as_owner)
    cached_snapshot = dict(tautulli._failed_root_lookups)

    r_on = as_owner.patch("/api/admin/integrations/tautulli", json={"maintenance": True})
    assert r_on.status_code == 200
    assert tautulli._failed_root_lookups == cached_snapshot
    assert root_route.call_count == 1

    # Disabling maintenance clears _failed_root_lookups and discovers the subpath immediately.
    allow_redirect = True
    r_off = as_owner.patch("/api/admin/integrations/tautulli", json={"maintenance": False})
    assert r_off.status_code == 200
    payload = r_off.json()
    assert payload["maintenance"] is False
    assert payload["status"]["reachable"] is True
    assert payload["status"]["status_code"] == 200
    assert tautulli._failed_root_lookups == {}
    assert tautulli.base_url == "http://tautulli.test:8181/tautulli"
    assert root_route.call_count == 2
    assert subpath_api_route.call_count == 1


@respx.mock
def test_admin_test_clears_service_caches_on_live_probe(
    as_owner: TestClient,
    monkeypatch: pytest.MonkeyPatch,
):
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "radarr-key-123")
    radarr.reset_recovery_state()
    radarr.get_health.cache_clear()

    health_calls = 0

    def health_handler(_request: httpx.Request) -> httpx.Response:
        nonlocal health_calls
        health_calls += 1
        if health_calls == 1:
            return httpx.Response(200, json=[{"type": "warning", "message": "stale warning"}])
        return httpx.Response(200, json=[{"type": "ok", "message": "fresh status"}])

    respx.get("http://radarr.test:7878/api/v3/health").mock(side_effect=health_handler)
    respx.get("http://radarr.test:7878/api/v3/system/status").mock(
        return_value=httpx.Response(200, json={"version": "5.0.0"})
    )

    registry_clears = 0

    def _on_registry_clear() -> None:
        nonlocal registry_clears
        registry_clears += 1

    callbacks = _SERVICE_CACHE_REGISTRY.setdefault("radarr", [])
    callbacks.append(_on_registry_clear)
    try:
        # Populate client method cache with stale data while breaker is closed.
        first = asyncio.run(radarr.get_health())
        assert first == [{"type": "warning", "message": "stale warning"}]
        assert health_calls == 1
        assert radarr.breaker.state == "closed"

        # Repeated read hits cache.
        cached = asyncio.run(radarr.get_health())
        assert cached == first
        assert health_calls == 1

        # Manual live test clears client method caches and registered service caches.
        resp = as_owner.post("/api/admin/integrations/radarr/test")
        assert resp.status_code == 200
        assert resp.json()["reachable"] is True
        assert registry_clears == 1

        # Next call fetches fresh upstream data instead of stale cached data.
        fresh = asyncio.run(radarr.get_health())
        assert fresh == [{"type": "ok", "message": "fresh status"}]
        assert health_calls == 2

        # In maintenance mode, manual test does not clear service caches.
        r_maint = as_owner.patch("/api/admin/integrations/radarr", json={"maintenance": True})
        assert r_maint.status_code == 200
        clears_after_maint_toggle = registry_clears

        resp_maint = as_owner.post("/api/admin/integrations/radarr/test")
        assert resp_maint.status_code == 200
        assert resp_maint.json()["maintenance"] is True
        assert registry_clears == clears_after_maint_toggle
    finally:
        callbacks.remove(_on_registry_clear)


@respx.mock
def test_admin_test_healthy_closed_service_clears_caches_without_audit(
    as_owner: TestClient,
    db: Session,
    monkeypatch: pytest.MonkeyPatch,
):
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "radarr-key-123")
    radarr.reset_recovery_state()
    radarr.get_health.cache_clear()
    assert radarr.has_active_recovery_state() is False

    respx.get("http://radarr.test:7878/api/v3/system/status").mock(
        return_value=httpx.Response(200, json={"version": "5.0.0"})
    )

    registry_clears = 0

    def _on_registry_clear() -> None:
        nonlocal registry_clears
        registry_clears += 1

    callbacks = _SERVICE_CACHE_REGISTRY.setdefault("radarr", [])
    callbacks.append(_on_registry_clear)
    try:
        resp = as_owner.post("/api/admin/integrations/radarr/test")
        assert resp.status_code == 200
        assert resp.json()["reachable"] is True
        assert registry_clears == 1

        audits = db.exec(
            select(SharedMutationAudit).where(SharedMutationAudit.kind == "integration_breaker_reset")
        ).all()
        assert audits == []
    finally:
        callbacks.remove(_on_registry_clear)


