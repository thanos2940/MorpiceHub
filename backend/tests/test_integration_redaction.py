"""Tests for centralized IntegrationError redaction, sanitization, and public messages."""

from __future__ import annotations

import io
import logging
import zipfile

import httpx
import pytest
import respx
from fastapi.testclient import TestClient

from app.agent.log_analysis import _redact_secrets_only, redact
from app.auth.plex_oauth import plex_tv
from app.integrations.base import IntegrationError, NotConfigured, ServiceClient
from app.integrations.maintainerr import maintainerr
from app.integrations.plex import PlexClient
from app.integrations.plex_discover import plex_discover
from app.integrations.qbittorrent import QBittorrentClient
from app.integrations.tautulli import TautulliClient, tautulli
from app.models import User
from app.redaction import redact_secrets, sanitize_error_message
from app.security import (
    COOKIE_NAME,
    PIN_COOKIE_NAME,
    encrypt_token,
    issue_pin_cookie,
    issue_session,
)


class _DummyClient(ServiceClient):
    name = "dummy"

    def __init__(self, base_url: str = "http://dummy.local:9000"):
        super().__init__(base_url)

    async def healthcheck(self):
        return await self.get("/api/ping", params={"apikey": "PING_SECRET_999"})


# ---------------------------------------------------------------------------
# Shared redaction & sanitization helpers
# ---------------------------------------------------------------------------


def test_redact_secrets_scrubs_all_sensitive_params_and_encoded_variants():
    raw = (
        "GET http://host/api?X-Plex-Token=PLEX_TOK_1&apikey=TAUT_KEY_2"
        "&api_key=ARR_KEY_3&token=GEN_TOK_4&key=RAW_KEY_5&password=SUPER_PW_6"
        "&rating_key=42&session_key=99"
    )
    cleaned = redact_secrets(raw)
    for secret in ("PLEX_TOK_1", "TAUT_KEY_2", "ARR_KEY_3", "GEN_TOK_4", "RAW_KEY_5", "SUPER_PW_6"):
        assert secret not in cleaned
    assert "X-Plex-Token=[redacted]" in cleaned
    assert "apikey=[redacted]" in cleaned
    assert "api_key=[redacted]" in cleaned
    assert "token=[redacted]" in cleaned
    assert "key=[redacted]" in cleaned
    assert "password=[redacted]" in cleaned
    # Non-secret identifiers ending in _key must remain untouched
    assert "rating_key=42" in cleaned
    assert "session_key=99" in cleaned


def test_redact_secrets_scrubs_url_encoded_variants():
    encoded = (
        "redirect=http%3A%2F%2Ftautulli%3A8181%2Fapi%2Fv2"
        "%3Fapikey%3DENCODED_API_SECRET%26X-Plex-Token%3DENCODED_PLEX_TOK%26cmd%3Dget_activity"
    )
    cleaned = redact_secrets(encoded)
    assert "ENCODED_API_SECRET" not in cleaned
    assert "ENCODED_PLEX_TOK" not in cleaned
    assert "apikey%3D[redacted]" in cleaned
    assert "X-Plex-Token%3D[redacted]" in cleaned
    assert "%26cmd%3Dget_activity" in cleaned


def test_redact_secrets_scrubs_configured_auto_update_token(monkeypatch):
    from app.config import settings

    token = "ghp_configured_auto_update_token_98765"
    monkeypatch.setattr(settings, "auto_update_token", token)
    cleaned = redact_secrets(f"failed talking to github with {token} in body")
    assert token not in cleaned
    assert cleaned == "failed talking to github with [redacted] in body"


def test_sanitize_error_message_strips_html_whitespace_and_bounds_length():
    html_body = (
        "<html><head><style>body { color: red; }</style>"
        "<script>alert('xss')</script></head>"
        "<body><h1>500   Internal   Server   Error</h1>"
        "<p>Failed calling http://tautulli:8181/api/v2?apikey=HTML_SECRET_77&amp;cmd=get_activity</p>"
        + (" padding" * 100)
        + "</body></html>"
    )
    sanitized = sanitize_error_message(html_body)
    assert "<html" not in sanitized.lower()
    assert "<body" not in sanitized.lower()
    assert "<h1>" not in sanitized.lower()
    assert "alert(" not in sanitized
    assert "color: red" not in sanitized
    assert "HTML_SECRET_77" not in sanitized
    assert "apikey=[redacted]" in sanitized
    assert "   " not in sanitized
    assert len(sanitized) <= 300


def test_log_analysis_reuses_shared_secret_redaction():
    dirty = (
        "client 10.0.0.8 hit /api/v2?apikey=TAUT_SECRET_123&X-Plex-Token=PLEX_SECRET_456"
        "&password=PW_789&next=http%3A%2F%2Fplex%3FX-Plex-Token%3DENC_TOK_000"
    )
    for fn in (redact, _redact_secrets_only):
        out = fn(dirty)
        assert "TAUT_SECRET_123" not in out
        assert "PLEX_SECRET_456" not in out
        assert "PW_789" not in out
        assert "ENC_TOK_000" not in out


# ---------------------------------------------------------------------------
# IntegrationError & ServiceClient
# ---------------------------------------------------------------------------


def test_integration_error_preserves_hierarchy_and_sanitizes():
    exc = IntegrationError(
        "tautulli",
        "HTTP 500: <html><body>Boom apikey=SECRET_ABC</body></html>",
        status_code=500,
    )
    assert isinstance(exc, RuntimeError)
    assert exc.service == "tautulli"
    assert exc.status_code == 500
    assert "SECRET_ABC" not in str(exc)
    assert "<html>" not in str(exc)
    assert "apikey=[redacted]" in str(exc)
    assert exc.public_message == "[tautulli] HTTP 500"

    nc = NotConfigured("radarr")
    assert isinstance(nc, IntegrationError)
    assert nc.service == "radarr"
    assert nc.public_message == "[radarr] not configured"


@pytest.mark.asyncio
@respx.mock
async def test_service_client_connect_error_timeout_and_html_500_redacted():
    client = _DummyClient()

    # ConnectError carrying secret in exception string
    respx.get("http://dummy.local:9000/conn").mock(
        side_effect=httpx.ConnectError(
            "Connect failed for http://dummy.local:9000/conn?apikey=CONN_SECRET_1"
        )
    )
    with pytest.raises(IntegrationError) as exc_conn:
        await client.get("/conn", params={"apikey": "CONN_SECRET_1"})
    assert "CONN_SECRET_1" not in str(exc_conn.value)
    assert "CONN_SECRET_1" not in exc_conn.value.public_message
    assert exc_conn.value.public_message == "[dummy] unreachable"

    # TimeoutException carrying secret in exception string
    respx.get("http://dummy.local:9000/slow").mock(
        side_effect=httpx.ReadTimeout(
            "Timed out on http://dummy.local:9000/slow?X-Plex-Token=TIME_SECRET_2"
        )
    )
    with pytest.raises(IntegrationError) as exc_to:
        await client.get("/slow", params={"X-Plex-Token": "TIME_SECRET_2"})
    assert "TIME_SECRET_2" not in str(exc_to.value)
    assert "TIME_SECRET_2" not in exc_to.value.public_message
    assert exc_to.value.public_message == "[dummy] timed out"

    # HTTP 500 HTML response echoing credential
    respx.get("http://dummy.local:9000/boom").respond(
        status_code=500,
        text="<html><body><h1>500 Error</h1><p>apikey=HTML_SECRET_3</p></body></html>",
    )
    with pytest.raises(IntegrationError) as exc_500:
        await client.get("/boom", params={"apikey": "HTML_SECRET_3"})
    assert exc_500.value.status_code == 500
    assert "HTML_SECRET_3" not in str(exc_500.value)
    assert "<html>" not in str(exc_500.value)
    assert exc_500.value.public_message == "[dummy] HTTP 500"


@pytest.mark.asyncio
@respx.mock
async def test_service_client_ping_logs_redacted_error(caplog):
    client = _DummyClient()
    respx.get("http://dummy.local:9000/api/ping").mock(
        side_effect=httpx.ConnectError(
            "Failed http://dummy.local:9000/api/ping?apikey=PING_SECRET_999"
        )
    )
    with caplog.at_level(logging.DEBUG, logger="app.integrations.base"):
        ok = await client.ping()

    assert ok is False
    assert "PING_SECRET_999" not in caplog.text
    assert "apikey=[redacted]" in caplog.text


# ---------------------------------------------------------------------------
# PlexClient.get_server_log()
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
@respx.mock
async def test_plex_get_server_log_uses_header_only_never_query_param():
    client = PlexClient()
    client.base_url = "http://plex.local:32400"
    client.token = "PLEX_HEADER_ONLY_SECRET"
    client.get_server_log.cache_clear()

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr("Plex Media Server.log", "Jun 09, 2025 13:45:01.000 [0x1] INFO - OK\n")

    route = respx.get("http://plex.local:32400/diagnostics/logs").respond(
        status_code=200,
        content=buf.getvalue(),
    )
    text = await client.get_server_log()
    assert "INFO - OK" in text
    assert route.call_count == 1
    sent = route.calls[0].request
    assert sent.headers.get("X-Plex-Token") == "PLEX_HEADER_ONLY_SECRET"
    assert "X-Plex-Token" not in str(sent.url)
    assert "PLEX_HEADER_ONLY_SECRET" not in str(sent.url)


@pytest.mark.asyncio
@respx.mock
async def test_plex_get_server_log_redacts_transport_and_timeout_errors():
    client = PlexClient()
    client.base_url = "http://plex.local:32400"
    client.token = "PLEX_LOG_SECRET"
    client.get_server_log.cache_clear()

    respx.get("http://plex.local:32400/diagnostics/logs").mock(
        side_effect=httpx.ReadTimeout(
            "Timed out requesting http://plex.local:32400/diagnostics/logs?X-Plex-Token=PLEX_LOG_SECRET"
        )
    )
    with pytest.raises(IntegrationError) as exc_info:
        await client.get_server_log()
    assert "PLEX_LOG_SECRET" not in str(exc_info.value)
    assert "PLEX_LOG_SECRET" not in exc_info.value.public_message
    assert exc_info.value.public_message == "[plex] timed out"


# ---------------------------------------------------------------------------
# TautulliClient.command()
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
@respx.mock
async def test_tautulli_keeps_apikey_param_and_redacts_errors():
    client = TautulliClient()
    client.base_url = "http://tautulli.local:8181"
    client.api_key = "TAUTULLI_LIVE_SECRET"

    # 1. ConnectError
    respx.get("http://tautulli.local:8181/api/v2").mock(
        side_effect=httpx.ConnectError(
            "Connection refused: http://tautulli.local:8181/api/v2?apikey=TAUTULLI_LIVE_SECRET&cmd=get_activity"
        )
    )
    with pytest.raises(IntegrationError) as exc_conn:
        await client.command("get_activity")
    assert "TAUTULLI_LIVE_SECRET" not in str(exc_conn.value)
    assert "TAUTULLI_LIVE_SECRET" not in exc_conn.value.public_message
    assert exc_conn.value.public_message == "[tautulli] unreachable"

    # 2. HTTP 500 HTML error page
    respx.get("http://tautulli.local:8181/api/v2").respond(
        status_code=500,
        text="<html><body><h1>500 Error</h1>apikey=TAUTULLI_LIVE_SECRET</body></html>",
    )
    with pytest.raises(IntegrationError) as exc_500:
        await client.command("get_activity")
    assert exc_500.value.status_code == 500
    assert "TAUTULLI_LIVE_SECRET" not in str(exc_500.value)
    assert "<html>" not in str(exc_500.value)
    assert exc_500.value.public_message == "[tautulli] HTTP 500"


@pytest.mark.asyncio
@respx.mock
async def test_tautulli_http_root_discovery_still_works():
    client = TautulliClient()
    client.base_url = "http://tautulli.local:8181"
    client.api_key = "TAUTULLI_ROOT_KEY"

    good_route = respx.get("http://tautulli.local:8181/tautulli/api/v2").respond(
        status_code=200,
        json={"response": {"result": "success", "data": {"ok": True}}},
    )
    respx.get("http://tautulli.local:8181/api/v2").respond(status_code=404, text="Not Found")
    respx.get("http://tautulli.local:8181").respond(
        status_code=302,
        headers={"location": "/tautulli"},
    )

    data = await client.command("get_activity")
    assert data == {"ok": True}
    assert good_route.calls[0].request.url.params.get("apikey") == "TAUTULLI_ROOT_KEY"


@pytest.mark.asyncio
@respx.mock
async def test_qbittorrent_redacts_transport_errors():
    qb = QBittorrentClient(base_url="http://qb.local:8080", username="admin", password="QB_SECRET_PW")
    respx.post("http://qb.local:8080/api/v2/auth/login").mock(
        side_effect=httpx.ConnectError("Refused http://qb.local:8080/api/v2/auth/login?password=QB_SECRET_PW")
    )
    with pytest.raises(IntegrationError) as exc_info:
        await qb._login()
    assert "QB_SECRET_PW" not in str(exc_info.value)
    assert exc_info.value.public_message == "[qbittorrent] unreachable"


# ---------------------------------------------------------------------------
# Router HTTP 502 responses & server logs
# ---------------------------------------------------------------------------


def test_admin_sessions_502_returns_public_message_and_logs_redacted(
    client: TestClient, owner: User, monkeypatch, caplog
):
    client.cookies.set(COOKIE_NAME, issue_session(owner.id))
    monkeypatch.setattr(tautulli, "base_url", "http://tautulli.local:8181")
    monkeypatch.setattr(tautulli, "api_key", "ADMIN_TAUT_KEY")

    async def broken_activity():
        raise IntegrationError(
            "tautulli",
            "HTTP 500: <html><body>Failed http://tautulli.local:8181/api/v2?apikey=ADMIN_TAUT_KEY</body></html>",
            status_code=500,
        )

    monkeypatch.setattr(tautulli, "get_activity", broken_activity)

    with caplog.at_level(logging.WARNING, logger="app.routers.admin"):
        resp = client.get("/api/admin/sessions")

    assert resp.status_code == 502
    assert resp.json()["detail"] == "[tautulli] HTTP 500"
    assert "ADMIN_TAUT_KEY" not in resp.text
    assert "<html>" not in resp.text
    assert "ADMIN_TAUT_KEY" not in caplog.text
    assert "apikey=[redacted]" in caplog.text


def test_auth_pin_and_claim_502_return_public_message(client: TestClient, monkeypatch, caplog):
    async def broken_create_pin():
        raise IntegrationError(
            "plex.tv",
            "unreachable: failed https://plex.tv/api/v2/pins?X-Plex-Token=AUTH_SECRET_1",
        )

    async def broken_check_pin(pin_id: int, code: str):
        raise IntegrationError(
            "plex.tv",
            "HTTP 503: <html><body>Service Down token=AUTH_SECRET_2</body></html>",
            status_code=503,
        )

    monkeypatch.setattr(plex_tv, "create_pin", broken_create_pin)
    monkeypatch.setattr(plex_tv, "check_pin", broken_check_pin)

    with caplog.at_level(logging.WARNING, logger="app.routers.auth"):
        r1 = client.post("/api/auth/pin")
        client.cookies.set(PIN_COOKIE_NAME, issue_pin_cookie(123, "CODE"))
        r2 = client.post("/api/auth/claim")

    assert r1.status_code == 502
    assert r1.json()["detail"] == "[plex.tv] unreachable"
    assert "AUTH_SECRET_1" not in r1.text
    assert "https://plex.tv" not in r1.text

    assert r2.status_code == 502
    assert r2.json()["detail"] == "[plex.tv] HTTP 503"
    assert "AUTH_SECRET_2" not in r2.text
    assert "<html>" not in r2.text

    assert "AUTH_SECRET_1" not in caplog.text
    assert "AUTH_SECRET_2" not in caplog.text


def test_requests_502_endpoints_return_public_message(
    client: TestClient, viewer: User, db, monkeypatch, caplog
):
    viewer.plex_token_encrypted = encrypt_token("USER_PLEX_SECRET")
    db.add(viewer)
    db.commit()
    client.cookies.set(COOKIE_NAME, issue_session(viewer.id))

    async def broken_add(rk, token):
        raise IntegrationError(
            "plex-discover",
            "HTTP 500: <html><body>Upstream fail X-Plex-Token=USER_PLEX_SECRET</body></html>",
            status_code=500,
        )

    async def broken_remove(rk, token):
        raise IntegrationError(
            "plex-discover",
            "timed out: https://discover.provider.plex.tv/actions/removeFromWatchlist?X-Plex-Token=USER_PLEX_SECRET",
        )

    async def broken_rescue(mid, cid):
        raise IntegrationError(
            "maintainerr",
            "HTTP 502: <html>Bad Gateway apikey=MAINT_SECRET</html>",
            status_code=502,
        )

    monkeypatch.setattr(plex_discover, "add_to_watchlist", broken_add)
    monkeypatch.setattr(plex_discover, "remove_from_watchlist", broken_remove)
    monkeypatch.setattr(maintainerr, "base_url", "http://maintainerr.local:6246")
    monkeypatch.setattr(maintainerr, "rescue_item", broken_rescue)

    with caplog.at_level(logging.WARNING, logger="app.routers.requests"):
        r_create = client.post(
            "/api/requests/create",
            json={"title": "Dune", "media_type": "movie", "rating_key": "rk-1"},
        )
        r_remove = client.post(
            "/api/requests/watchlist/remove",
            json={"rating_key": "rk-1"},
        )
        r_rescue = client.post(
            "/api/requests/leaving-soon/rescue",
            json={"media_server_id": "123", "collection_id": 1},
        )

    assert r_create.status_code == 502
    assert r_create.json()["error_code"] == "watchlist_add_failed"
    assert "USER_PLEX_SECRET" not in r_create.text
    assert "<html>" not in r_create.text

    assert r_remove.status_code == 502
    assert r_remove.json()["error_code"] == "watchlist_remove_failed"
    assert "USER_PLEX_SECRET" not in r_remove.text
    assert "discover.provider.plex.tv" not in r_remove.text

    assert r_rescue.status_code == 502
    assert r_rescue.json()["error_code"] == "rescue_failed"
    assert "MAINT_SECRET" not in r_rescue.text
    assert "<html>" not in r_rescue.text

    assert "USER_PLEX_SECRET" not in caplog.text
    assert "MAINT_SECRET" not in caplog.text


def test_status_and_subtitles_logs_are_redacted_and_fallbacks_preserved(
    client: TestClient, viewer: User, db, monkeypatch, caplog
):
    viewer.tautulli_user_id = "42"
    db.add(viewer)
    db.commit()
    client.cookies.set(COOKIE_NAME, issue_session(viewer.id))
    monkeypatch.setattr(tautulli, "base_url", "http://tautulli.local:8181")
    monkeypatch.setattr(tautulli, "api_key", "STATUS_TAUT_SECRET")

    async def broken_load():
        raise IntegrationError(
            "tautulli",
            "unreachable: http://tautulli.local:8181/api/v2?apikey=STATUS_TAUT_SECRET&cmd=get_activity",
        )

    async def broken_history(*args, **kwargs):
        raise IntegrationError(
            "tautulli",
            "unreachable: http://tautulli.local:8181/api/v2?apikey=STATUS_TAUT_SECRET&cmd=get_history",
        )

    monkeypatch.setattr(tautulli, "get_server_load", broken_load)
    monkeypatch.setattr(tautulli, "get_user_history", broken_history)

    from app.integrations.omnisub import omnisub

    monkeypatch.setattr(omnisub, "base_url", "http://omnisub.local:8000")

    with caplog.at_level(logging.DEBUG):
        r_status = client.get("/api/status")
        r_recent = client.get("/api/subtitles/recent")

    assert r_status.status_code == 200
    assert r_status.json()["available"] is False
    assert r_status.json()["reason"] == "Tautulli is not responding"

    assert r_recent.status_code == 200
    recent_body = r_recent.json()
    assert recent_body["items"] == []
    assert recent_body["maintenance"] == []
    assert "tautulli" in recent_body["degraded"]
    assert "STATUS_TAUT_SECRET" not in recent_body["degraded"]["tautulli"]
    assert "apikey=[redacted]" in recent_body["degraded"]["tautulli"]

    assert "STATUS_TAUT_SECRET" not in caplog.text
    assert "apikey=[redacted]" in caplog.text
