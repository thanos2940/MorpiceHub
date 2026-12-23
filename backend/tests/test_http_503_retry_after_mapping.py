"""Regression tests for centralized HTTP 503 and Retry-After error mapping."""

from __future__ import annotations

import json
import logging

import pytest
from fastapi.testclient import TestClient
from starlette.requests import Request

from app import subtitles
from app.auth.plex_oauth import plex_tv
from app.config import settings
from app.errors import (
    StructuredHTTPException,
    integration_error_response,
    map_integration_error,
    retry_after_headers,
)
from app.integrations import onboarding
from app.integrations.arr import radarr
from app.integrations.base import (
    CircuitBreakerOpenError,
    IntegrationError,
    ServiceMaintenanceError,
)
from app.integrations.maintainerr import maintainerr
from app.integrations.omnisub import (
    OmnisubCircuitBreakerOpenError,
    OmnisubError,
    omnisub,
)
from app.integrations.plex_discover import plex_discover
from app.integrations.pulsarr import pulsarr
from app.integrations.tautulli import tautulli
from app.main import integration_error_handler
from app.models import SubtitleRequest, User
from app.routers.admin import _raise_http_error
from app.security import COOKIE_NAME, PIN_COOKIE_NAME, encrypt_token, issue_pin_cookie, issue_session
from app.services import admin_ops
from app.services.admin_ops import AdminOpsError


def _warnings_or_higher(records: list[logging.LogRecord]) -> list[logging.LogRecord]:
    return [r for r in records if r.levelno >= logging.WARNING]


def _make_request(method: str = "GET", path: str = "/api/test") -> Request:
    return Request(
        {
            "type": "http",
            "method": method,
            "path": path,
            "headers": [],
            "query_string": b"",
            "server": ("testserver", 80),
            "scheme": "http",
        }
    )


# ---------------------------------------------------------------------------
# 1. Shared mapper helpers in app.errors
# ---------------------------------------------------------------------------


def test_retry_after_headers_handles_breaker_and_non_breaker_errors():
    assert retry_after_headers(CircuitBreakerOpenError("radarr", 42)) == {"Retry-After": "42"}
    assert retry_after_headers(CircuitBreakerOpenError("radarr", 0)) == {"Retry-After": "0"}
    assert retry_after_headers(CircuitBreakerOpenError("radarr", -7)) == {"Retry-After": "0"}
    assert retry_after_headers(OmnisubCircuitBreakerOpenError(19)) == {"Retry-After": "19"}
    assert retry_after_headers(ServiceMaintenanceError("radarr")) is None
    assert retry_after_headers(IntegrationError("radarr", "boom")) is None
    assert retry_after_headers(None) is None


def test_map_integration_error_and_json_response(caplog):
    test_log = logging.getLogger("test.errors.mapper")

    with caplog.at_level(logging.INFO, logger="test.errors.mapper"):
        exc_breaker = map_integration_error(
            CircuitBreakerOpenError("radarr", 33),
            fallback_error_code="custom_failed",
            fallback_detail="Safe fallback",
            logger=test_log,
            log_context="Breaker test",
        )
    assert isinstance(exc_breaker, StructuredHTTPException)
    assert exc_breaker.status_code == 503
    assert exc_breaker.error_code == "service_temporarily_unavailable"
    assert exc_breaker.headers == {"Retry-After": "33"}
    assert "[radarr] temporarily unavailable (retry in 33s)" in exc_breaker.detail
    assert _warnings_or_higher(caplog.records) == []

    caplog.clear()
    with caplog.at_level(logging.INFO, logger="test.errors.mapper"):
        resp_maint = integration_error_response(
            ServiceMaintenanceError("radarr"),
            fallback_error_code="custom_failed",
            logger=test_log,
            log_context="Maintenance test",
        )
    assert resp_maint.status_code == 503
    assert "retry-after" not in {k.lower() for k in resp_maint.headers}
    body_maint = json.loads(resp_maint.body.decode())
    assert body_maint["error_code"] == "service_in_maintenance"
    assert _warnings_or_higher(caplog.records) == []

    caplog.clear()
    with caplog.at_level(logging.INFO, logger="test.errors.mapper"):
        exc_generic = map_integration_error(
            IntegrationError("radarr", "secret-token-leak: HTTP 500", status_code=500),
            fallback_error_code="custom_failed",
            fallback_detail="Safe fallback",
            logger=test_log,
            log_context="Generic test",
        )
    assert exc_generic.status_code == 502
    assert exc_generic.error_code == "custom_failed"
    assert exc_generic.detail == "Safe fallback"
    assert exc_generic.headers is None
    assert "secret-token-leak" not in exc_generic.detail
    assert len(_warnings_or_higher(caplog.records)) == 1


# ---------------------------------------------------------------------------
# 2. main.py global integration_error_handler
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_main_integration_error_handler_maps_breaker_maintenance_and_generic(caplog):
    req = _make_request("POST", "/api/test-handler")

    with caplog.at_level(logging.INFO, logger="app.main"):
        r_breaker = await integration_error_handler(req, CircuitBreakerOpenError("plex", 45))
    assert r_breaker.status_code == 503
    assert r_breaker.headers.get("retry-after") == "45"
    body_breaker = json.loads(r_breaker.body.decode())
    assert body_breaker["error_code"] == "service_temporarily_unavailable"
    assert "[plex] temporarily unavailable (retry in 45s)" in body_breaker["detail"]
    assert _warnings_or_higher(caplog.records) == []

    caplog.clear()
    with caplog.at_level(logging.INFO, logger="app.main"):
        r_maint = await integration_error_handler(req, ServiceMaintenanceError("plex"))
    assert r_maint.status_code == 503
    assert "retry-after" not in {k.lower() for k in r_maint.headers}
    body_maint = json.loads(r_maint.body.decode())
    assert body_maint["error_code"] == "service_in_maintenance"
    assert _warnings_or_higher(caplog.records) == []

    caplog.clear()
    with caplog.at_level(logging.WARNING, logger="app.main"):
        r_generic = await integration_error_handler(
            req, IntegrationError("plex", "HTTP 502: secret-upstream-body", status_code=502)
        )
    assert r_generic.status_code == 502
    assert "retry-after" not in {k.lower() for k in r_generic.headers}
    body_generic = json.loads(r_generic.body.decode())
    assert body_generic["error_code"] == "upstream_unavailable"
    assert "secret-upstream-body" not in body_generic["detail"]
    assert len(_warnings_or_higher(caplog.records)) == 1


# ---------------------------------------------------------------------------
# 3. admin.py (_raise_http_error, /pulsarr/spec, /plex/libraries)
# ---------------------------------------------------------------------------


def test_admin_raise_http_error_maps_breaker_and_preserves_categories(caplog):
    with caplog.at_level(logging.INFO, logger="app.routers.admin"):
        with pytest.raises(StructuredHTTPException) as exc_info:
            _raise_http_error(
                AdminOpsError(
                    "upstream",
                    "Pulsarr unreachable",
                    error_code="pulsarr_failed",
                    cause=CircuitBreakerOpenError("pulsarr", 28),
                ),
                log_context="Admin op failed",
            )
    err = exc_info.value
    assert err.status_code == 503
    assert err.error_code == "service_temporarily_unavailable"
    assert err.headers == {"Retry-After": "28"}
    assert _warnings_or_higher(caplog.records) == []

    # Non-upstream categories (e.g. not_found) remain untouched.
    with pytest.raises(StructuredHTTPException) as not_found_info:
        _raise_http_error(
            AdminOpsError("not_found", "Missing", error_code="item_not_found")
        )
    assert not_found_info.value.status_code == 404
    assert not_found_info.value.error_code == "item_not_found"


def test_admin_routes_return_503_retry_after_on_breaker_and_preserve_502_fallbacks(
    as_owner: TestClient, monkeypatch, caplog
):
    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr.test:3003")
    monkeypatch.setattr(pulsarr, "api_key", "pulsarr-key")

    # 1. /api/admin/sessions via _raise_http_error
    async def breaker_sessions():
        raise AdminOpsError(
            "upstream",
            "Tautulli temporarily unavailable",
            error_code="sessions_failed",
            cause=CircuitBreakerOpenError("tautulli", 17),
        )

    monkeypatch.setattr(admin_ops, "get_live_sessions", breaker_sessions)
    with caplog.at_level(logging.INFO, logger="app.routers.admin"):
        r_sess = as_owner.get("/api/admin/sessions")
    assert r_sess.status_code == 503
    assert r_sess.headers.get("retry-after") == "17"
    assert r_sess.json()["error_code"] == "service_temporarily_unavailable"
    assert _warnings_or_higher(caplog.records) == []

    # 2. /api/admin/pulsarr/spec
    async def breaker_spec():
        raise CircuitBreakerOpenError("pulsarr", 24)

    monkeypatch.setattr(pulsarr, "fetch_openapi", breaker_spec)
    caplog.clear()
    with caplog.at_level(logging.INFO, logger="app.routers.admin"):
        r_spec_cb = as_owner.get("/api/admin/pulsarr/spec")
    assert r_spec_cb.status_code == 503
    assert r_spec_cb.headers.get("retry-after") == "24"
    assert r_spec_cb.json()["error_code"] == "service_temporarily_unavailable"
    assert _warnings_or_higher(caplog.records) == []

    async def maint_spec():
        raise ServiceMaintenanceError("pulsarr")

    monkeypatch.setattr(pulsarr, "fetch_openapi", maint_spec)
    r_spec_maint = as_owner.get("/api/admin/pulsarr/spec")
    assert r_spec_maint.status_code == 503
    assert "retry-after" not in {k.lower() for k in r_spec_maint.headers}
    assert r_spec_maint.json()["error_code"] == "service_in_maintenance"

    async def broken_spec():
        raise IntegrationError("pulsarr", "HTTP 500: internal")

    monkeypatch.setattr(pulsarr, "fetch_openapi", broken_spec)
    r_spec_502 = as_owner.get("/api/admin/pulsarr/spec")
    assert r_spec_502.status_code == 502
    assert r_spec_502.json()["error_code"] == "pulsarr_spec_failed"

    # 3. /api/admin/plex/libraries
    async def breaker_libs():
        raise CircuitBreakerOpenError("plex", 31)

    monkeypatch.setattr(onboarding, "get_plex_libraries", breaker_libs)
    caplog.clear()
    with caplog.at_level(logging.INFO, logger="app.routers.admin"):
        r_libs_cb = as_owner.get("/api/admin/plex/libraries")
    assert r_libs_cb.status_code == 200
    assert r_libs_cb.json()["libraries_error"]["error_code"] == "service_temporarily_unavailable"
    assert _warnings_or_higher(caplog.records) == []

    async def broken_libs():
        raise IntegrationError("plex", "HTTP 500: internal")

    monkeypatch.setattr(onboarding, "get_plex_libraries", broken_libs)
    r_libs_502 = as_owner.get("/api/admin/plex/libraries")
    assert r_libs_502.status_code == 200
    assert r_libs_502.json()["libraries_error"]["error_code"] == "plex_libraries_failed"


def test_admin_plex_libraries_maps_non_json_200_to_libraries_error(
    as_owner: TestClient, monkeypatch
):
    import httpx

    from app.config import settings
    from app.integrations import base as base_module

    monkeypatch.setattr(onboarding, "is_service_in_maintenance", lambda _name: False)
    monkeypatch.setattr(settings, "plex_token", "test-plex-tok")
    monkeypatch.setattr(settings, "plex_machine_id", "machine-123")
    plex_tv.breaker.reset()

    class _HtmlHttpClient:
        async def request(self, method: str, url: str, **_kwargs) -> httpx.Response:
            return httpx.Response(
                200,
                text="<html><body>Plex Maintenance Page</body></html>",
                headers={"Content-Type": "text/html"},
                request=httpx.Request(method, url),
            )

    async def fake_get_client():
        return _HtmlHttpClient()

    monkeypatch.setattr(base_module, "get_http_client", fake_get_client)

    try:
        resp = as_owner.get("/api/admin/plex/libraries")
    finally:
        plex_tv.breaker.reset()

    assert resp.status_code == 200
    body = resp.json()
    assert body["libraries"] == []
    assert body["libraries_error"]["error_code"] == "plex_libraries_failed"
    assert "detail" in body["libraries_error"] and body["libraries_error"]["detail"]


# ---------------------------------------------------------------------------
# 4. auth.py (/pin and /claim)
# ---------------------------------------------------------------------------


def test_auth_pin_and_claim_map_maintenance_breaker_and_generic_errors(
    client: TestClient, monkeypatch, caplog
):
    # /api/auth/pin -> maintenance
    async def maint_pin():
        raise ServiceMaintenanceError("plex.tv")

    monkeypatch.setattr(plex_tv, "create_pin", maint_pin)
    with caplog.at_level(logging.INFO, logger="app.routers.auth"):
        r_pin_maint = client.post("/api/auth/pin")
    assert r_pin_maint.status_code == 503
    assert "retry-after" not in {k.lower() for k in r_pin_maint.headers}
    assert r_pin_maint.json()["error_code"] == "service_in_maintenance"
    assert _warnings_or_higher(caplog.records) == []

    # /api/auth/pin -> open breaker
    async def breaker_pin():
        raise CircuitBreakerOpenError("plex.tv", 52)

    monkeypatch.setattr(plex_tv, "create_pin", breaker_pin)
    caplog.clear()
    with caplog.at_level(logging.INFO, logger="app.routers.auth"):
        r_pin_cb = client.post("/api/auth/pin")
    assert r_pin_cb.status_code == 503
    assert r_pin_cb.headers.get("retry-after") == "52"
    assert r_pin_cb.json()["error_code"] == "service_temporarily_unavailable"
    assert _warnings_or_higher(caplog.records) == []

    # /api/auth/claim -> check_pin open breaker
    client.cookies.set(PIN_COOKIE_NAME, issue_pin_cookie(1234, "ABCD"))

    async def breaker_check_pin(pin_id, code):
        raise CircuitBreakerOpenError("plex.tv", 19)

    monkeypatch.setattr(plex_tv, "check_pin", breaker_check_pin)
    caplog.clear()
    with caplog.at_level(logging.INFO, logger="app.routers.auth"):
        r_claim_cb = client.post("/api/auth/claim")
    assert r_claim_cb.status_code == 503
    assert r_claim_cb.headers.get("retry-after") == "19"
    assert r_claim_cb.json()["error_code"] == "service_temporarily_unavailable"
    assert _warnings_or_higher(caplog.records) == []

    # /api/auth/claim -> get_account maintenance and generic 502
    async def ok_check_pin(pin_id, code):
        return "plex-auth-token"

    async def maint_account(token):
        raise ServiceMaintenanceError("plex.tv")

    monkeypatch.setattr(plex_tv, "check_pin", ok_check_pin)
    monkeypatch.setattr(plex_tv, "get_account", maint_account)
    caplog.clear()
    with caplog.at_level(logging.INFO, logger="app.routers.auth"):
        r_acct_maint = client.post("/api/auth/claim")
    assert r_acct_maint.status_code == 503
    assert "retry-after" not in {k.lower() for k in r_acct_maint.headers}
    assert r_acct_maint.json()["error_code"] == "service_in_maintenance"
    assert _warnings_or_higher(caplog.records) == []

    async def broken_account(token):
        raise IntegrationError("plex.tv", "HTTP 500: upstream error")

    monkeypatch.setattr(plex_tv, "get_account", broken_account)
    r_acct_502 = client.post("/api/auth/claim")
    assert r_acct_502.status_code == 502
    assert r_acct_502.json()["error_code"] == "plex_auth_failed"


def _setup_claim_authorise_env(client: TestClient, monkeypatch, *, plex_user_id: str = "2002") -> None:
    client.cookies.set(PIN_COOKIE_NAME, issue_pin_cookie(1234, "ABCD"))
    monkeypatch.setattr(settings, "admin_plex_user_id", "1")
    monkeypatch.setattr(settings, "plex_machine_id", "machine-abc")
    monkeypatch.setattr(tautulli, "base_url", "http://tautulli-503:8181")
    monkeypatch.setattr(tautulli, "api_key", "tautulli-key")
    monkeypatch.setattr(pulsarr, "base_url", "")
    monkeypatch.setattr(pulsarr, "api_key", "")

    async def ok_check_pin(_pin_id: int, _code: str):
        return "plex-auth-token"

    async def ok_get_account(_token: str):
        return {
            "plex_user_id": plex_user_id,
            "plex_uuid": f"uuid-{plex_user_id}",
            "username": f"user-{plex_user_id}",
            "email": f"user-{plex_user_id}@example.com",
            "avatar_url": None,
        }

    monkeypatch.setattr(plex_tv, "check_pin", ok_check_pin)
    monkeypatch.setattr(plex_tv, "get_account", ok_get_account)


def test_auth_claim_authorise_maintenance_breaker_mixed_and_generic_502(
    client: TestClient, monkeypatch, caplog
):
    _setup_claim_authorise_env(client, monkeypatch)

    # 1. Both backends in maintenance -> 503, service_in_maintenance, no Retry-After, INFO only
    async def maint_tautulli(_uid: str):
        raise ServiceMaintenanceError("tautulli")

    async def maint_resources(_tok: str):
        raise ServiceMaintenanceError("plex.tv")

    monkeypatch.setattr(tautulli, "find_user", maint_tautulli)
    monkeypatch.setattr(plex_tv, "get_resources", maint_resources)
    caplog.clear()
    with caplog.at_level(logging.INFO, logger="app.auth.plex_oauth"):
        with caplog.at_level(logging.INFO, logger="app.routers.auth"):
            r_maint = client.post("/api/auth/claim")
    assert r_maint.status_code == 503
    assert "retry-after" not in {k.lower() for k in r_maint.headers}
    body_maint = r_maint.json()
    assert body_maint["error_code"] == "service_in_maintenance"
    assert "tautulli" in body_maint["detail"].lower()
    assert "plex.tv" in body_maint["detail"].lower()
    assert _warnings_or_higher(caplog.records) == []

    # 2. Both backends open circuit breakers -> 503, shortest positive Retry-After, INFO only
    async def cb_tautulli_45(_uid: str):
        raise CircuitBreakerOpenError("tautulli", 45)

    async def cb_resources_14(_tok: str):
        raise CircuitBreakerOpenError("plex.tv", 14)

    monkeypatch.setattr(tautulli, "find_user", cb_tautulli_45)
    monkeypatch.setattr(plex_tv, "get_resources", cb_resources_14)
    caplog.clear()
    with caplog.at_level(logging.INFO, logger="app.auth.plex_oauth"):
        with caplog.at_level(logging.INFO, logger="app.routers.auth"):
            r_cb = client.post("/api/auth/claim")
    assert r_cb.status_code == 503
    assert r_cb.headers.get("retry-after") == "14"
    body_cb = r_cb.json()
    assert body_cb["error_code"] == "service_temporarily_unavailable"
    assert "tautulli" in body_cb["detail"].lower()
    assert "plex.tv" in body_cb["detail"].lower()
    assert _warnings_or_higher(caplog.records) == []

    # 2b. Zero retry_after vs positive retry_after -> prefers shortest positive retry_after
    async def cb_tautulli_zero(_uid: str):
        raise CircuitBreakerOpenError("tautulli", 0)

    async def cb_resources_19(_tok: str):
        raise CircuitBreakerOpenError("plex.tv", 19)

    monkeypatch.setattr(tautulli, "find_user", cb_tautulli_zero)
    monkeypatch.setattr(plex_tv, "get_resources", cb_resources_19)
    r_cb_pos = client.post("/api/auth/claim")
    assert r_cb_pos.status_code == 503
    assert r_cb_pos.headers.get("retry-after") == "19"
    assert r_cb_pos.json()["error_code"] == "service_temporarily_unavailable"

    # 3a. Mixed: maintenance + circuit breaker -> maintenance wins (no Retry-After), INFO only
    monkeypatch.setattr(tautulli, "find_user", maint_tautulli)
    monkeypatch.setattr(plex_tv, "get_resources", cb_resources_14)
    caplog.clear()
    with caplog.at_level(logging.INFO, logger="app.auth.plex_oauth"):
        with caplog.at_level(logging.INFO, logger="app.routers.auth"):
            r_mixed_mc = client.post("/api/auth/claim")
    assert r_mixed_mc.status_code == 503
    assert "retry-after" not in {k.lower() for k in r_mixed_mc.headers}
    assert r_mixed_mc.json()["error_code"] == "service_in_maintenance"
    assert _warnings_or_higher(caplog.records) == []

    # 3b. Mixed: generic IntegrationError + maintenance -> maintenance wins, no raw leak
    async def generic_tautulli(_uid: str):
        raise IntegrationError("tautulli", "secret-tautulli-body: HTTP 500", status_code=500)

    monkeypatch.setattr(tautulli, "find_user", generic_tautulli)
    monkeypatch.setattr(plex_tv, "get_resources", maint_resources)
    r_mixed_gm = client.post("/api/auth/claim")
    assert r_mixed_gm.status_code == 503
    assert "retry-after" not in {k.lower() for k in r_mixed_gm.headers}
    body_gm = r_mixed_gm.json()
    assert body_gm["error_code"] == "service_in_maintenance"
    assert "secret-tautulli-body" not in body_gm["detail"]

    # 3c. Mixed: generic IntegrationError + circuit breaker -> breaker wins with Retry-After
    monkeypatch.setattr(tautulli, "find_user", generic_tautulli)
    monkeypatch.setattr(plex_tv, "get_resources", cb_resources_14)
    r_mixed_gc = client.post("/api/auth/claim")
    assert r_mixed_gc.status_code == 503
    assert r_mixed_gc.headers.get("retry-after") == "14"
    assert r_mixed_gc.json()["error_code"] == "service_temporarily_unavailable"

    # 4. Both backends generic IntegrationError -> 502, plex_auth_failed, mentions both backends, WARNING
    async def generic_resources(_tok: str):
        raise IntegrationError("plex.tv", "secret-plex-body: timeout")

    monkeypatch.setattr(tautulli, "find_user", generic_tautulli)
    monkeypatch.setattr(plex_tv, "get_resources", generic_resources)
    caplog.clear()
    with caplog.at_level(logging.INFO, logger="app.auth.plex_oauth"):
        with caplog.at_level(logging.INFO, logger="app.routers.auth"):
            r_502 = client.post("/api/auth/claim")
    assert r_502.status_code == 502
    assert "retry-after" not in {k.lower() for k in r_502.headers}
    body_502 = r_502.json()
    assert body_502["error_code"] == "plex_auth_failed"
    assert "tautulli" in body_502["detail"].lower()
    assert "plex.tv" in body_502["detail"].lower()
    assert "secret-tautulli-body" not in body_502["detail"]
    assert "secret-plex-body" not in body_502["detail"]
    assert len(_warnings_or_higher(caplog.records)) >= 1


def test_auth_claim_single_backend_fallback_and_pulsarr_mapping_log_levels(
    client: TestClient, monkeypatch, caplog
):
    _setup_claim_authorise_env(client, monkeypatch, plex_user_id="3003")
    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr-503:3003")
    monkeypatch.setattr(pulsarr, "api_key", "pulsarr-key")

    async def maint_tautulli(_uid: str):
        raise ServiceMaintenanceError("tautulli")

    async def ok_resources(_tok: str):
        return [{"clientIdentifier": "machine-abc"}]

    monkeypatch.setattr(tautulli, "find_user", maint_tautulli)
    monkeypatch.setattr(plex_tv, "get_resources", ok_resources)

    # 1. Pulsarr in maintenance + Tautulli in maintenance (Plex fallback succeeds) -> 200, INFO only
    async def maint_pulsarr(_username: str, _uuid: str | None = None):
        raise ServiceMaintenanceError("pulsarr")

    monkeypatch.setattr(pulsarr, "find_user", maint_pulsarr)
    caplog.clear()
    with caplog.at_level(logging.INFO, logger="app.auth.plex_oauth"):
        with caplog.at_level(logging.INFO, logger="app.routers.auth"):
            r_maint = client.post("/api/auth/claim")
    assert r_maint.status_code == 200
    assert _warnings_or_higher(caplog.records) == []
    assert any(
        r.name == "app.routers.auth" and "maintenance mode" in r.getMessage()
        for r in caplog.records
    )

    # 2. Pulsarr circuit breaker open -> 200, INFO only
    client.cookies.set(PIN_COOKIE_NAME, issue_pin_cookie(1234, "ABCD"))

    async def cb_pulsarr(_username: str, _uuid: str | None = None):
        raise CircuitBreakerOpenError("pulsarr", 30)

    monkeypatch.setattr(pulsarr, "find_user", cb_pulsarr)
    caplog.clear()
    with caplog.at_level(logging.INFO, logger="app.auth.plex_oauth"):
        with caplog.at_level(logging.INFO, logger="app.routers.auth"):
            r_cb = client.post("/api/auth/claim")
    assert r_cb.status_code == 200
    assert _warnings_or_higher(caplog.records) == []
    assert any(
        r.name == "app.routers.auth" and "circuit breaker open" in r.getMessage()
        for r in caplog.records
    )

    # 3. Pulsarr unexpected IntegrationError -> 200, WARNING logged
    client.cookies.set(PIN_COOKIE_NAME, issue_pin_cookie(1234, "ABCD"))

    async def broken_pulsarr(_username: str, _uuid: str | None = None):
        raise IntegrationError("pulsarr", "HTTP 500: boom", status_code=500)

    monkeypatch.setattr(pulsarr, "find_user", broken_pulsarr)
    caplog.clear()
    with caplog.at_level(logging.INFO, logger="app.routers.auth"):
        r_err = client.post("/api/auth/claim")
    assert r_err.status_code == 200
    assert len(_warnings_or_higher(caplog.records)) == 1


# ---------------------------------------------------------------------------
# 5. requests.py (five mutation routes)
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("route_kind", "expected_fallback_code"),
    [
        ("rescue", "rescue_failed"),
        ("watchlist_remove", "watchlist_remove_failed"),
        ("create", "watchlist_add_failed"),
        ("auto_search", "auto_search_failed"),
        ("cancel", "watchlist_remove_failed"),
    ],
)
def test_requests_five_mutation_routes_map_maintenance_breaker_and_fallback(
    route_kind: str,
    expected_fallback_code: str,
    client: TestClient,
    viewer: User,
    db,
    monkeypatch,
    caplog,
):
    viewer.plex_token_encrypted = encrypt_token("valid-plex-token")
    db.add(viewer)
    db.commit()
    client.cookies.set(COOKIE_NAME, issue_session(viewer.id))

    monkeypatch.setattr(maintainerr, "base_url", "http://maintainerr.test:6246")
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "radarr-key")

    def _patch_and_call(exc_to_raise: Exception):
        async def _boom(*args, **kwargs):
            raise exc_to_raise

        if route_kind == "rescue":
            monkeypatch.setattr(maintainerr, "rescue_item", _boom)
            return client.post(
                "/api/requests/leaving-soon/rescue",
                json={"media_server_id": "101", "collection_id": 5, "title": "Dune"},
            )
        if route_kind == "watchlist_remove":
            monkeypatch.setattr(plex_discover, "remove_from_watchlist", _boom)
            return client.post(
                "/api/requests/watchlist/remove",
                json={"rating_key": "rk-123", "title": "Dune"},
            )
        if route_kind == "create":
            monkeypatch.setattr(plex_discover, "add_to_watchlist", _boom)
            return client.post(
                "/api/requests/create",
                json={"rating_key": "rk-123", "title": "Dune", "media_type": "movie", "year": 2021},
            )
        if route_kind == "auto_search":
            monkeypatch.setattr(radarr, "add_or_search_movie", _boom)
            return client.post(
                "/api/requests/auto-search",
                json={"title": "Dune", "media_type": "movie"},
            )
        assert route_kind == "cancel"
        monkeypatch.setattr(plex_discover, "remove_from_watchlist", _boom)
        return client.post("/api/requests/wl-rk-123/cancel")

    # 1. ServiceMaintenanceError -> 503, service_in_maintenance, no Retry-After, INFO log
    caplog.clear()
    with caplog.at_level(logging.INFO, logger="app.routers.requests"):
        r_maint = _patch_and_call(ServiceMaintenanceError("upstream"))
    assert r_maint.status_code == 503
    assert "retry-after" not in {k.lower() for k in r_maint.headers}
    assert r_maint.json()["error_code"] == "service_in_maintenance"
    assert _warnings_or_higher(caplog.records) == []

    # 2. CircuitBreakerOpenError -> 503, service_temporarily_unavailable, Retry-After, INFO log
    caplog.clear()
    with caplog.at_level(logging.INFO, logger="app.routers.requests"):
        r_cb = _patch_and_call(CircuitBreakerOpenError("upstream", 37))
    assert r_cb.status_code == 503
    assert r_cb.headers.get("retry-after") == "37"
    assert r_cb.json()["error_code"] == "service_temporarily_unavailable"
    assert _warnings_or_higher(caplog.records) == []

    # 3. Generic IntegrationError -> 502, preserves endpoint fallback error_code, no raw leak
    r_502 = _patch_and_call(IntegrationError("upstream", "secret-internal-trace: Connection refused"))
    assert r_502.status_code == 502
    assert "retry-after" not in {k.lower() for k in r_502.headers}
    body_502 = r_502.json()
    assert body_502["error_code"] == expected_fallback_code
    assert "secret-internal-trace" not in body_502["detail"]


# ---------------------------------------------------------------------------
# 6. omnisub.py & subtitles.py (OmnisubCircuitBreakerOpenError + Retry-After)
# ---------------------------------------------------------------------------


def test_omnisub_circuit_breaker_open_error_and_subtitles_retry_after(
    as_viewer: TestClient,
    db,
    viewer: User,
    monkeypatch,
    caplog,
):
    err = OmnisubCircuitBreakerOpenError(27)
    assert isinstance(err, OmnisubError)
    assert isinstance(err, CircuitBreakerOpenError)
    assert err.code == "unreachable"
    assert err.retry_after == 27
    assert err.status_code == 503

    monkeypatch.setattr(omnisub, "base_url", "http://omnisub.test:9000")
    monkeypatch.setattr(omnisub, "api_key", "omni-key")

    async def breaker_lookup(*args, **kwargs):
        raise OmnisubCircuitBreakerOpenError(27)

    async def breaker_submit(*args, **kwargs):
        raise OmnisubCircuitBreakerOpenError(14)

    async def breaker_cancel(*args, **kwargs):
        raise OmnisubCircuitBreakerOpenError(9)

    monkeypatch.setattr(subtitles, "lookup", breaker_lookup)
    monkeypatch.setattr(subtitles, "submit", breaker_submit)
    monkeypatch.setattr(subtitles, "cancel_request", breaker_cancel)

    payload = {
        "media_type": "movie",
        "title": "Arrival",
        "year": 2016,
        "tmdb_id": 329865,
    }

    with caplog.at_level(logging.INFO, logger="app.routers.subtitles"):
        r_lookup = as_viewer.post("/api/subtitles/lookup", json=payload)
        assert r_lookup.status_code == 503
        assert r_lookup.headers.get("retry-after") == "27"
        lookup_detail = r_lookup.json()["detail"]
        assert lookup_detail["code"] == "unreachable"
        assert isinstance(lookup_detail["message"], str) and lookup_detail["message"]

        viewer.locale = "en"
        db.add(viewer)
        db.commit()

        r_req = as_viewer.post("/api/subtitles/request", json=payload)
        assert r_req.status_code == 503
        assert r_req.headers.get("retry-after") == "14"
        req_detail = r_req.json()["detail"]
        assert req_detail["code"] == "unreachable"
        assert isinstance(req_detail["message"], str) and req_detail["message"]

        row = SubtitleRequest(
            user_id=viewer.id or 1,
            omnisub_id="omni-cb-123",
            media_type="movie",
            title="Arrival",
            year=2016,
            tmdb_id=329865,
            status="queued",
            episodes_json="[]",
        )
        db.add(row)
        db.commit()
        db.refresh(row)

        r_cancel = as_viewer.post(f"/api/subtitles/{row.id}/cancel")
        assert r_cancel.status_code == 503
        assert r_cancel.headers.get("retry-after") == "9"
        cancel_detail = r_cancel.json()["detail"]
        assert cancel_detail["code"] == "unreachable"
        assert isinstance(cancel_detail["message"], str) and cancel_detail["message"]

    assert _warnings_or_higher(caplog.records) == []
