"""Tests for registering external integrations (gemini, discord, plex_discover, plex_tv)
in the unified diagnostic registry, zero-token Gemini probes, Discover reachability probes,
maintenance key resolution, and admin recovery controls.
"""

from __future__ import annotations

import json
from unittest.mock import AsyncMock

import httpx
import pytest
import respx
from fastapi.testclient import TestClient
from sqlmodel import Session, select

from app.agent.gemini import breaker as gemini_breaker, gemini
from app.auth.plex_oauth import plex_tv
from app.integrations.base import (
    DiagnosticClient,
    ServiceMaintenanceError,
    is_service_in_maintenance,
    load_maintenance_state,
    reset_maintenance_state_cache,
)
from app.integrations.discord import discord
from app.integrations.plex_discover import plex_discover
from app.models import IntegrationStateEntry, SharedMutationAudit
from app.routers.status import (
    INTEGRATION_CLIENTS,
    _SERVICE_LABELS,
    resolve_maintenance_key,
)


EXPECTED_ALL_TWELVE = {
    "plex",
    "tautulli",
    "radarr",
    "sonarr",
    "pulsarr",
    "qbittorrent",
    "omnisub",
    "maintainerr",
    "gemini",
    "discord",
    "plex_discover",
    "plex_tv",
}


def test_registry_contains_all_twelve_clients_satisfying_diagnostic_protocol():
    assert set(INTEGRATION_CLIENTS.keys()) == EXPECTED_ALL_TWELVE
    for key, client in INTEGRATION_CLIENTS.items():
        assert isinstance(client, DiagnosticClient), f"{key} does not implement DiagnosticClient"
        assert key in _SERVICE_LABELS

    assert _SERVICE_LABELS["gemini"] == "Gemini"
    assert _SERVICE_LABELS["discord"] == "Discord"
    assert _SERVICE_LABELS["plex_discover"] == "Plex Discover"
    assert _SERVICE_LABELS["plex_tv"] == "Plex.tv"

    # Existing client.name values are preserved and resolved cleanly.
    assert plex_discover.name == "plex-discover"
    assert plex_tv.name == "plex.tv"
    assert gemini.name == "gemini"
    assert discord.name == "discord"
    assert resolve_maintenance_key("plex_discover") == "plex-discover"
    assert resolve_maintenance_key("plex_tv") == "plex.tv"
    assert resolve_maintenance_key("gemini") == "gemini"
    assert resolve_maintenance_key("discord") == "discord"


@respx.mock
def test_status_integrations_returns_structured_diagnostics_for_all_twelve(
    as_owner: TestClient,
    monkeypatch,
):
    monkeypatch.setattr(gemini, "api_key", "gem-test-key")
    monkeypatch.setattr(gemini, "base_url", "https://generativelanguage.googleapis.com/v1")
    monkeypatch.setattr(gemini, "models", ["gemini-3.5-flash-lite"])
    monkeypatch.setattr(discord, "webhook_url", "https://discord.test/api/webhooks/1/secret")

    gem_route = respx.get(
        "https://generativelanguage.googleapis.com/v1/models/gemini-3.5-flash-lite"
    ).mock(return_value=httpx.Response(200, json={"name": "models/gemini-3.5-flash-lite"}))
    discord_get = respx.get("https://discord.test/api/webhooks/1/secret").mock(
        return_value=httpx.Response(200, json={"id": "1", "name": "Alerts"})
    )
    discord_post = respx.post("https://discord.test/api/webhooks/1/secret").mock(
        return_value=httpx.Response(204)
    )
    discover_route = respx.get("https://discover.provider.plex.tv/").mock(
        return_value=httpx.Response(401, json={"error": "unauthorized"})
    )
    plex_tv_route = respx.get("https://plex.tv/api/v2/ping").mock(
        return_value=httpx.Response(200, json={"pong": True})
    )

    resp = as_owner.get("/api/status/integrations?force=true")
    assert resp.status_code == 200
    data = resp.json()
    assert set(data.keys()) == EXPECTED_ALL_TWELVE

    for key in ("gemini", "discord", "plex_discover", "plex_tv"):
        entry = data[key]
        assert entry["configured"] is True
        assert entry["reachable"] is True
        assert entry["maintenance"] is False
        assert entry["error"] is None
        assert entry["circuit_breaker"]["state"] == "closed"

    assert gem_route.call_count == 1
    assert gem_route.calls[0].request.headers.get("x-goog-api-key") == "gem-test-key"
    assert discord_get.call_count == 1
    assert discord_post.call_count == 0
    assert discover_route.call_count == 1
    assert plex_tv_route.call_count == 1


@pytest.mark.asyncio
@respx.mock
async def test_gemini_probe_is_zero_token_and_respects_breaker_and_http_errors(monkeypatch):
    monkeypatch.setattr(gemini, "api_key", "gem-secret-key-999")
    monkeypatch.setattr(gemini, "base_url", "https://generativelanguage.googleapis.com/v1")
    monkeypatch.setattr(gemini, "models", ["gemini-3.5-flash-lite"])

    meta_route = respx.get(
        "https://generativelanguage.googleapis.com/v1/models/gemini-3.5-flash-lite"
    ).mock(return_value=httpx.Response(403, text="API key invalid: api_key=gem-secret-key-999"))
    interactions_route = respx.post(
        "https://generativelanguage.googleapis.com/v1/interactions"
    ).mock(return_value=httpx.Response(200, json={}))

    res = await gemini.probe()
    assert res["configured"] is True
    assert res["reachable"] is False
    assert res["status_code"] == 403
    assert res["error_code"] == "http_error"
    assert "gem-secret-key-999" not in (res["error"] or "")
    # 4xx does not trip the breaker; zero generation calls made.
    assert gemini.breaker.state == "closed"
    assert meta_route.call_count == 1
    assert interactions_route.call_count == 0

    # Open the Gemini circuit breaker -> probe short-circuits with zero HTTP calls.
    for _ in range(gemini_breaker.threshold):
        gemini_breaker.record_failure()
    assert gemini_breaker.state == "open"
    assert gemini_breaker.retry_after() > 0

    open_res = await gemini.probe()
    assert open_res["configured"] is True
    assert open_res["reachable"] is False
    assert open_res["error_code"] == "circuit_breaker_open"
    assert open_res["latency_ms"] is None
    assert open_res["circuit_breaker"]["state"] == "open"
    assert open_res["circuit_breaker"]["retry_after_seconds"] > 0
    assert meta_route.call_count == 1


@respx.mock
def test_admin_reset_gemini_breaker_clears_cooldown_audits_and_refreshes_cache(
    as_owner: TestClient,
    db: Session,
    monkeypatch,
):
    monkeypatch.setattr(gemini, "api_key", "gem-live-key")
    monkeypatch.setattr(gemini, "base_url", "https://generativelanguage.googleapis.com/v1")
    monkeypatch.setattr(gemini, "models", ["gemini-3.5-flash-lite"])

    respx.get(
        "https://generativelanguage.googleapis.com/v1/models/gemini-3.5-flash-lite"
    ).mock(return_value=httpx.Response(200, json={"name": "models/gemini-3.5-flash-lite"}))
    respx.get("https://discover.provider.plex.tv/").mock(return_value=httpx.Response(401))
    respx.get("https://plex.tv/api/v2/ping").mock(return_value=httpx.Response(200, json={}))

    # Trip Gemini's 300s breaker and populate cached diagnostics.
    for _ in range(gemini_breaker.threshold):
        gemini_breaker.record_failure()
    assert gemini_breaker.state == "open"

    before = as_owner.get("/api/status/integrations?force=true").json()
    assert before["gemini"]["reachable"] is False
    assert before["gemini"]["error_code"] == "circuit_breaker_open"
    assert before["gemini"]["circuit_breaker"]["state"] == "open"

    # Admin clicks Reset circuit.
    r_reset = as_owner.post("/api/admin/integrations/gemini/reset-breaker")
    assert r_reset.status_code == 200
    body = r_reset.json()
    assert body["ok"] is True
    assert body["service"] == "gemini"
    assert body["previous_state"] == "open"
    assert body["status"]["reachable"] is True
    assert body["status"]["circuit_breaker"]["state"] == "closed"
    assert gemini_breaker.state == "closed"

    # Audit log recorded.
    audits = db.exec(
        select(SharedMutationAudit).where(
            SharedMutationAudit.kind == "integration_breaker_reset"
        )
    ).all()
    assert len(audits) == 1
    detail = json.loads(audits[0].detail_json)
    assert detail["service"] == "gemini"
    assert detail["previous_state"] == "open"

    # Cached diagnostic entry is refreshed without re-probing.
    after = as_owner.get("/api/status/integrations").json()
    assert after["gemini"]["reachable"] is True
    assert after["gemini"]["circuit_breaker"]["state"] == "closed"


@pytest.mark.asyncio
@respx.mock
async def test_gemini_maintenance_blocks_stream_and_chat_without_tripping_breaker(
    as_owner: TestClient,
    db: Session,
    monkeypatch,
):
    monkeypatch.setattr(gemini, "api_key", "gem-live-key")
    monkeypatch.setattr(gemini, "base_url", "https://generativelanguage.googleapis.com/v1")
    monkeypatch.setattr(gemini, "models", ["gemini-3.5-flash-lite"])

    # Enable maintenance via admin PATCH endpoint.
    r_patch = as_owner.patch(
        "/api/admin/integrations/gemini",
        json={"maintenance": True},
    )
    assert r_patch.status_code == 200
    body = r_patch.json()
    assert body["ok"] is True
    assert body["service"] == "gemini"
    assert body["maintenance"] is True
    assert body["status"]["maintenance"] is True
    assert body["status"]["error_code"] == "maintenance_mode"

    # Audit entry recorded.
    audits = db.exec(
        select(SharedMutationAudit).where(
            SharedMutationAudit.kind == "integration_maintenance"
        )
    ).all()
    assert len(audits) == 1
    assert json.loads(audits[0].detail_json)["service"] == "gemini"

    # Persists across cache reload.
    reset_maintenance_state_cache()
    load_maintenance_state(session=db)
    assert is_service_in_maintenance("gemini") is True

    # Direct GeminiClient.stream() fails fast without tripping the breaker.
    events = [ev async for ev in gemini.stream(user_input="Hello")]
    assert len(events) == 1
    assert events[0].kind == "error"
    assert events[0].text == "assistant_maintenance"
    assert gemini_breaker.snapshot()["failures"] == 0
    assert gemini_breaker.state == "closed"

    # Chat SSE route pre-stream guard also blocks immediately without calling run_turn.
    run_turn_spy = AsyncMock(side_effect=AssertionError("run_turn must not run in maintenance"))
    monkeypatch.setattr("app.routers.chat.run_turn", run_turn_spy)

    r_chat = as_owner.post("/api/chat/stream", json={"message": "Why is it buffering?"})
    assert r_chat.status_code == 200
    sse_events = [
        json.loads(line[len("data: "):])
        for line in r_chat.text.splitlines()
        if line.startswith("data: ")
    ]
    assert sse_events == [{"type": "error", "code": "assistant_maintenance"}]
    assert gemini_breaker.snapshot()["failures"] == 0


@pytest.mark.asyncio
@respx.mock
async def test_external_clients_test_reset_and_maintenance_key_resolution(
    as_owner: TestClient,
    db: Session,
    monkeypatch,
):
    monkeypatch.setattr(discord, "webhook_url", "https://discord.test/api/webhooks/42/tok")

    discord_get = respx.get("https://discord.test/api/webhooks/42/tok").mock(
        return_value=httpx.Response(200, json={"id": "42"})
    )
    discord_post = respx.post("https://discord.test/api/webhooks/42/tok").mock(
        return_value=httpx.Response(204)
    )
    respx.get("https://discover.provider.plex.tv/").mock(
        return_value=httpx.Response(404, text="not found")
    )
    respx.get("https://plex.tv/api/v2/ping").mock(
        return_value=httpx.Response(401, json={"errors": [{"code": 1001}]})
    )

    # On-demand test and breaker reset return 200 for all three ServiceClient externals.
    for service in ("discord", "plex_discover", "plex_tv"):
        r_test = as_owner.post(f"/api/admin/integrations/{service}/test")
        assert r_test.status_code == 200, f"{service} test failed: {r_test.text}"
        assert r_test.json()["reachable"] is True

        r_reset = as_owner.post(f"/api/admin/integrations/{service}/reset-breaker")
        assert r_reset.status_code == 200, f"{service} reset failed: {r_reset.text}"
        assert r_reset.json()["ok"] is True

    # Discord test must never POST.
    assert discord_get.call_count >= 2
    assert discord_post.call_count == 0

    # Enable maintenance via registry keys and verify persisted DB keys + runtime blocking.
    for registry_key, client_key in (
        ("discord", "discord"),
        ("plex_discover", "plex-discover"),
        ("plex_tv", "plex.tv"),
    ):
        r_maint = as_owner.patch(
            f"/api/admin/integrations/{registry_key}",
            json={"maintenance": True},
        )
        assert r_maint.status_code == 200
        assert r_maint.json()["maintenance"] is True
        assert r_maint.json()["status"]["maintenance"] is True
        assert r_maint.json()["status"]["error_code"] == "maintenance_mode"
        row = db.get(IntegrationStateEntry, client_key)
        assert row is not None and row.maintenance is True

    # Reload cache from SQLite to confirm persistence.
    reset_maintenance_state_cache()
    load_maintenance_state(session=db)

    # Runtime calls fail fast with ServiceMaintenanceError preserving client.name.
    with pytest.raises(ServiceMaintenanceError) as exc_disc:
        await discord.send_escalation(username="alice", summary="help")
    assert exc_disc.value.service == "discord"

    with pytest.raises(ServiceMaintenanceError) as exc_discover:
        await plex_discover.search("Dune", "user-token")
    assert exc_discover.value.service == "plex-discover"

    with pytest.raises(ServiceMaintenanceError) as exc_tv:
        await plex_tv.create_pin()
    assert exc_tv.value.service == "plex.tv"

    # GET /api/admin/summary includes maintenance flags for all 12 integrations.
    r_summary = as_owner.get("/api/admin/summary")
    assert r_summary.status_code == 200
    maint_map = r_summary.json()["maintenance"]
    assert set(maint_map.keys()) == EXPECTED_ALL_TWELVE
    assert maint_map["discord"] is True
    assert maint_map["plex_discover"] is True
    assert maint_map["plex_tv"] is True
    assert maint_map["gemini"] is False


@pytest.mark.asyncio
@respx.mock
async def test_plex_discover_healthcheck_fails_on_5xx_and_timeout():
    respx.get("https://discover.provider.plex.tv/").mock(
        return_value=httpx.Response(502, text="Bad Gateway")
    )
    res_502 = await plex_discover.probe()
    assert res_502["configured"] is True
    assert res_502["reachable"] is False
    assert res_502["status_code"] == 502
    assert res_502["error_code"] == "http_error"

    plex_discover.breaker.reset()
    respx.get("https://discover.provider.plex.tv/").mock(
        side_effect=httpx.ConnectTimeout("timed out")
    )
    res_timeout = await plex_discover.probe()
    assert res_timeout["configured"] is True
    assert res_timeout["reachable"] is False
    assert res_timeout["status_code"] is None
    assert res_timeout["error_code"] == "unreachable"


@respx.mock
def test_admin_test_audits_gemini_rate_limit_cooldown_reset(
    as_owner: TestClient,
    db: Session,
    monkeypatch,
):
    model = "gemini-3.5-flash-lite"
    monkeypatch.setattr(gemini, "api_key", "gem-live-key")
    monkeypatch.setattr(gemini, "base_url", "https://generativelanguage.googleapis.com/v1")
    monkeypatch.setattr(gemini, "models", [model])
    respx.get(f"https://generativelanguage.googleapis.com/v1/models/{model}").mock(
        return_value=httpx.Response(200, json={"name": f"models/{model}"})
    )

    gemini._set_rate_limit_cooldown(model, 60)
    for _ in range(2):  # the second run has nothing left to reset or audit
        assert as_owner.post("/api/admin/integrations/gemini/test").status_code == 200
        assert gemini.rate_limit_retry_after(model) == 0

    audits = db.exec(
        select(SharedMutationAudit).where(
            SharedMutationAudit.kind == "integration_breaker_reset"
        )
    ).all()
    assert len(audits) == 1
    assert json.loads(audits[0].detail_json)["source"] == "integration_test"


@respx.mock
def test_admin_test_preserves_breaker_for_aliased_service_in_maintenance(
    as_owner: TestClient,
    db: Session,
):
    r_maint = as_owner.patch(
        "/api/admin/integrations/plex_discover", json={"maintenance": True}
    )
    assert r_maint.status_code == 200
    for _ in range(plex_discover.breaker.threshold):
        plex_discover.breaker.record_failure()

    r_test = as_owner.post("/api/admin/integrations/plex_discover/test")
    assert r_test.status_code == 200
    assert r_test.json()["maintenance"] is True
    assert plex_discover.breaker.state == "open"
    assert (
        db.exec(
            select(SharedMutationAudit).where(
                SharedMutationAudit.kind == "integration_breaker_reset"
            )
        ).first()
        is None
    )
