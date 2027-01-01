"""Unit tests for method-aware retries and structured timeouts across integrations."""

from __future__ import annotations

import logging
import socket
import ssl

import httpx
import pytest

from app.auth import plex_oauth as plex_oauth_module
from app.config import settings
from app.integrations import base as base_module
from app.integrations import onboarding as onboarding_module
from app.integrations import omnisub as omnisub_module
from app.integrations import plex as plex_module
from app.integrations import tautulli as tautulli_module
from app.services.admin_ops import AdminOpsError, invite_plex_user_and_welcome
from app.integrations.base import (
    CONNECT_RETRY_ATTEMPTS,
    DEFAULT_CONNECT_TIMEOUT,
    DEFAULT_TIMEOUT,
    RETRY_BACKOFF_BASE,
    SAFE_RETRY_ATTEMPTS,
    IntegrationError,
    ServiceClient,
    ServiceMaintenanceError,
    build_timeout,
)
from app.integrations.omnisub import (
    CREATE_TIMEOUT,
    LOOKUP_TIMEOUT,
    OmnisubClient,
    OmnisubError,
)
from app.integrations.plex_discover import PlexDiscoverClient
from app.integrations.tautulli import TautulliClient


async def _no_sleep(_seconds: float) -> None:
    return None


class _RecordingClient:
    """Minimal async client stub that records timeouts and delegates to a handler."""

    def __init__(self, handler):
        self.handler = handler
        self.calls: list[dict] = []

    async def request(self, method: str, url: str, **kwargs) -> httpx.Response:
        self.calls.append(
            {
                "method": method,
                "url": url,
                "timeout": kwargs.get("timeout"),
                "follow_redirects": kwargs.get("follow_redirects"),
                "params": kwargs.get("params"),
            }
        )
        req = httpx.Request(method, url, params=kwargs.get("params"))
        return self.handler(req, len(self.calls))

    async def get(self, url: str, **kwargs) -> httpx.Response:
        return await self.request("GET", url, **kwargs)

    async def put(self, url: str, **kwargs) -> httpx.Response:
        return await self.request("PUT", url, **kwargs)


def test_build_timeout_preserves_bounded_connect_timeout():
    default = build_timeout()
    assert isinstance(default, httpx.Timeout)
    assert default.read == DEFAULT_TIMEOUT
    assert default.connect == DEFAULT_CONNECT_TIMEOUT

    long_read = build_timeout(120.0)
    assert isinstance(long_read, httpx.Timeout)
    assert long_read.read == 120.0
    assert long_read.connect == DEFAULT_CONNECT_TIMEOUT

    short_total = build_timeout(1.5)
    assert isinstance(short_total, httpx.Timeout)
    assert short_total.read == 1.5
    assert short_total.connect == 1.5

    existing = httpx.Timeout(25.0, connect=2.0)
    assert build_timeout(existing) is existing


def test_worst_case_default_service_client_latency_under_frontend_limit():
    frontend_default_timeout = 15.0

    # Safe read: SAFE_RETRY_ATTEMPTS consecutive ReadTimeouts + backoff.
    safe_backoff = sum(RETRY_BACKOFF_BASE * (2**i) for i in range(SAFE_RETRY_ATTEMPTS - 1))
    worst_safe_read = SAFE_RETRY_ATTEMPTS * DEFAULT_TIMEOUT + safe_backoff
    assert worst_safe_read < frontend_default_timeout

    # Mutating call: CONNECT_RETRY_ATTEMPTS consecutive ConnectTimeouts + backoff.
    connect_backoff = sum(RETRY_BACKOFF_BASE * (2**i) for i in range(CONNECT_RETRY_ATTEMPTS - 1))
    worst_connect = CONNECT_RETRY_ATTEMPTS * DEFAULT_CONNECT_TIMEOUT + connect_backoff
    assert worst_connect < frontend_default_timeout

    # Mutating call: (N - 1) ConnectTimeouts followed by a final ReadTimeout.
    worst_mixed = (
        (CONNECT_RETRY_ATTEMPTS - 1) * DEFAULT_CONNECT_TIMEOUT
        + connect_backoff
        + DEFAULT_TIMEOUT
    )
    assert worst_mixed < frontend_default_timeout


@pytest.mark.parametrize("method", ["POST", "PUT", "PATCH", "DELETE"])
@pytest.mark.parametrize(
    "exc_factory",
    [
        lambda req: httpx.ReadTimeout("read timed out", request=req),
        lambda req: httpx.WriteTimeout("write timed out", request=req),
        lambda req: httpx.RemoteProtocolError("protocol error", request=req),
    ],
)
async def test_service_client_mutations_do_not_retry_after_connect(
    monkeypatch, method, exc_factory
):
    sleeps: list[float] = []

    async def fake_sleep(delay: float) -> None:
        sleeps.append(delay)

    stub = _RecordingClient(lambda req, _n: (_ for _ in ()).throw(exc_factory(req)))

    async def fake_get_client():
        return stub

    monkeypatch.setattr(base_module, "get_http_client", fake_get_client)
    monkeypatch.setattr(base_module.asyncio, "sleep", fake_sleep)

    svc = ServiceClient("http://upstream.local")

    if method == "POST":
        with pytest.raises(IntegrationError):
            await svc.post("/items", json={"a": 1})
    elif method == "PUT":
        with pytest.raises(IntegrationError):
            await svc.put("/items/1", json={"a": 1})
    elif method == "PATCH":
        with pytest.raises(IntegrationError):
            await svc.request("PATCH", "/items/1", json={"a": 1})
    else:
        with pytest.raises((httpx.TransportError, httpx.TimeoutException)):
            await svc._send("DELETE", "http://upstream.local/items/1")

    assert len(stub.calls) == 1
    assert sleeps == []
    assert isinstance(stub.calls[0]["timeout"], httpx.Timeout)
    assert stub.calls[0]["timeout"].connect == DEFAULT_CONNECT_TIMEOUT


@pytest.mark.parametrize("method", ["POST", "PUT", "PATCH", "DELETE"])
@pytest.mark.parametrize(
    "exc_factory",
    [
        lambda req: httpx.ConnectError("connection refused", request=req),
        lambda req: httpx.ConnectTimeout("connect timed out", request=req),
    ],
)
async def test_service_client_mutations_retry_only_on_connect_failures(
    monkeypatch, method, exc_factory
):
    sleeps: list[float] = []

    async def fake_sleep(delay: float) -> None:
        sleeps.append(delay)

    stub = _RecordingClient(lambda req, _n: (_ for _ in ()).throw(exc_factory(req)))

    async def fake_get_client():
        return stub

    monkeypatch.setattr(base_module, "get_http_client", fake_get_client)
    monkeypatch.setattr(base_module.asyncio, "sleep", fake_sleep)

    svc = ServiceClient("http://upstream.local")

    if method == "DELETE":
        with pytest.raises((httpx.ConnectError, httpx.ConnectTimeout)):
            await svc._send("DELETE", "http://upstream.local/items/1")
    else:
        with pytest.raises(IntegrationError):
            await svc.request(method, "/items/1", json={"a": 1})

    assert len(stub.calls) == CONNECT_RETRY_ATTEMPTS
    assert sleeps == [pytest.approx(RETRY_BACKOFF_BASE * (2**i)) for i in range(CONNECT_RETRY_ATTEMPTS - 1)]


@pytest.mark.parametrize("method", ["GET", "HEAD", "OPTIONS"])
async def test_service_client_safe_reads_retry_bounded_on_read_timeout(monkeypatch, method):
    sleeps: list[float] = []

    async def fake_sleep(delay: float) -> None:
        sleeps.append(delay)

    def fail_first_then_succeed(req: httpx.Request, attempt: int) -> httpx.Response:
        if attempt == 1:
            raise httpx.ReadTimeout("transient stall", request=req)
        return httpx.Response(200, json={"ok": True})

    stub = _RecordingClient(fail_first_then_succeed)

    async def fake_get_client():
        return stub

    monkeypatch.setattr(base_module, "get_http_client", fake_get_client)
    monkeypatch.setattr(base_module.asyncio, "sleep", fake_sleep)

    svc = ServiceClient("http://upstream.local")
    res = await svc.request(method, "/status")
    assert res == {"ok": True}
    assert len(stub.calls) == 2
    assert sleeps == [pytest.approx(RETRY_BACKOFF_BASE)]
    assert isinstance(stub.calls[0]["timeout"], httpx.Timeout)
    assert stub.calls[0]["timeout"].read == DEFAULT_TIMEOUT
    assert stub.calls[0]["timeout"].connect == DEFAULT_CONNECT_TIMEOUT


async def test_service_client_safe_get_caps_attempts_on_persistent_read_timeout(monkeypatch):
    stub = _RecordingClient(
        lambda req, _n: (_ for _ in ()).throw(httpx.ReadTimeout("still down", request=req))
    )

    async def fake_get_client():
        return stub

    monkeypatch.setattr(base_module, "get_http_client", fake_get_client)
    monkeypatch.setattr(base_module.asyncio, "sleep", _no_sleep)

    svc = ServiceClient("http://upstream.local")
    with pytest.raises(IntegrationError):
        await svc.get("/status")

    assert len(stub.calls) == SAFE_RETRY_ATTEMPTS


async def test_omnisub_preserves_short_connect_timeout_on_long_calls(monkeypatch):
    stub = _RecordingClient(lambda _req, _n: httpx.Response(200, json={"ok": True}))

    async def fake_get_client():
        return stub

    monkeypatch.setattr(omnisub_module, "get_http_client", fake_get_client)

    client = OmnisubClient()
    client.base_url = "http://omnisub:8000"
    client.api_key = "test-key"

    await client.lookup({"media_type": "movie", "tmdb_id": 1})
    await client.request_subtitles({"media_type": "movie", "tmdb_id": 1})
    await client.shift({"media_type": "movie", "tmdb_id": 1, "offset_ms": 250})

    assert len(stub.calls) == 3

    lookup_timeout = stub.calls[0]["timeout"]
    create_timeout = stub.calls[1]["timeout"]
    shift_timeout = stub.calls[2]["timeout"]

    for t in (lookup_timeout, create_timeout, shift_timeout):
        assert isinstance(t, httpx.Timeout)
        assert t.connect == DEFAULT_CONNECT_TIMEOUT

    assert lookup_timeout.read == LOOKUP_TIMEOUT
    assert create_timeout.read == CREATE_TIMEOUT
    assert shift_timeout.read == LOOKUP_TIMEOUT


async def test_omnisub_connect_timeout_retries_bounded_and_read_timeout_does_not(monkeypatch):
    sleeps: list[float] = []

    async def fake_sleep(delay: float) -> None:
        sleeps.append(delay)

    stub = _RecordingClient(
        lambda req, _n: (_ for _ in ()).throw(httpx.ConnectTimeout("connect timed out", request=req))
    )

    async def fake_get_client():
        return stub

    monkeypatch.setattr(omnisub_module, "get_http_client", fake_get_client)
    monkeypatch.setattr(omnisub_module.asyncio, "sleep", fake_sleep)

    client = OmnisubClient()
    client.base_url = "http://omnisub:8000"
    client.api_key = "test-key"

    with pytest.raises(OmnisubError) as exc:
        await client.request_subtitles({"media_type": "movie", "tmdb_id": 1})

    assert exc.value.code == "unreachable"
    assert len(stub.calls) == CONNECT_RETRY_ATTEMPTS
    assert all(
        isinstance(c["timeout"], httpx.Timeout) and c["timeout"].connect == DEFAULT_CONNECT_TIMEOUT
        for c in stub.calls
    )
    # Worst-case connect-timeout latency stays well below 15s, 60s, and 130s.
    worst_connect_latency = CONNECT_RETRY_ATTEMPTS * DEFAULT_CONNECT_TIMEOUT + sum(sleeps)
    assert worst_connect_latency < 15.0

    # ReadTimeout on GET (capabilities) or POST must not retry either.
    stub.calls.clear()
    sleeps.clear()
    stub.handler = lambda req, _n: (_ for _ in ()).throw(httpx.ReadTimeout("slow", request=req))

    with pytest.raises(OmnisubError) as read_exc:
        await client.capabilities()

    assert read_exc.value.code == "unreachable"
    assert len(stub.calls) == 1
    assert sleeps == []


async def test_plex_discover_and_tautulli_use_structured_timeouts(monkeypatch):
    plex_stub = _RecordingClient(lambda _req, _n: httpx.Response(200))

    async def fake_plex_client():
        return plex_stub

    monkeypatch.setattr(base_module, "get_http_client", fake_plex_client)

    discover = PlexDiscoverClient()
    assert await discover.add_to_watchlist("rk-1", "tok") is True
    assert await discover.remove_from_watchlist("rk-1", "tok") is True

    assert len(plex_stub.calls) == 2
    for call in plex_stub.calls:
        assert isinstance(call["timeout"], httpx.Timeout)
        assert call["timeout"].read == 10.0
        assert call["timeout"].connect == DEFAULT_CONNECT_TIMEOUT

    tautulli_stub = _RecordingClient(
        lambda _req, _n: httpx.Response(302, headers={"location": "/tautulli"})
    )

    async def fake_tautulli_client():
        return tautulli_stub

    monkeypatch.setattr(base_module, "get_http_client", fake_tautulli_client)

    tautulli_client = TautulliClient()
    tautulli_client.base_url = "http://tautulli.local:8181"
    async with tautulli_client._root_lock:
        candidate = await tautulli_client._discover_http_root_locked()
    assert candidate == "http://tautulli.local:8181/tautulli"
    assert tautulli_client.base_url == "http://tautulli.local:8181"
    assert len(tautulli_stub.calls) == 1
    assert tautulli_stub.calls[0]["follow_redirects"] is False
    assert isinstance(tautulli_stub.calls[0]["timeout"], httpx.Timeout)
    assert tautulli_stub.calls[0]["timeout"].connect == DEFAULT_CONNECT_TIMEOUT


async def test_omnisub_fast_calls_inherit_default_timeout(monkeypatch):
    stub = _RecordingClient(lambda _req, _n: httpx.Response(200, json={"ok": True}))

    async def fake_get_client():
        return stub

    monkeypatch.setattr(omnisub_module, "get_http_client", fake_get_client)

    client = OmnisubClient()
    assert client.timeout == DEFAULT_TIMEOUT
    client.base_url = "http://omnisub:8000"
    client.api_key = "test-key"

    await client.healthcheck()
    await client.capabilities()
    await client.get_request("req-1")
    await client.cancel_request("req-1")

    assert len(stub.calls) == 4
    for call in stub.calls:
        t = call["timeout"]
        assert isinstance(t, httpx.Timeout)
        assert t.read == DEFAULT_TIMEOUT
        assert t.connect == DEFAULT_CONNECT_TIMEOUT


async def test_plex_discover_watchlist_enforces_maintenance_breaker_retries_and_idempotency(
    monkeypatch,
):
    stub = _RecordingClient(lambda _req, _n: httpx.Response(200))

    async def fake_get_client():
        return stub

    monkeypatch.setattr(base_module, "get_http_client", fake_get_client)
    monkeypatch.setattr(base_module.asyncio, "sleep", _no_sleep)

    discover = PlexDiscoverClient()

    # 1. Maintenance mode blocks watchlist mutations before any HTTP call.
    monkeypatch.setattr(
        base_module,
        "is_service_in_maintenance",
        lambda name: name == "plex-discover",
    )
    with pytest.raises(ServiceMaintenanceError):
        await discover.add_to_watchlist("rk-1", "tok")
    with pytest.raises(ServiceMaintenanceError):
        await discover.remove_from_watchlist("rk-1", "tok")
    assert stub.calls == []

    monkeypatch.setattr(base_module, "is_service_in_maintenance", lambda _name: False)

    # 2. Idempotency semantics preserved (400 "already" on add; 400/404 on remove).
    stub.handler = lambda _req, _n: httpx.Response(400, text="Item already on watchlist")
    assert await discover.add_to_watchlist("rk-1", "tok") is True
    stub.handler = lambda _req, _n: httpx.Response(404, text="Not found")
    assert await discover.remove_from_watchlist("rk-1", "tok") is True
    stub.handler = lambda _req, _n: httpx.Response(400, text="Bad request")
    assert await discover.remove_from_watchlist("rk-1", "tok") is True

    # 3. Connect-only retries: ReadTimeout does NOT retry; ConnectTimeout retries CONNECT_RETRY_ATTEMPTS.
    stub.calls.clear()
    discover.breaker.reset()
    stub.handler = lambda req, _n: (_ for _ in ()).throw(httpx.ReadTimeout("slow", request=req))
    with pytest.raises(IntegrationError):
        await discover.add_to_watchlist("rk-1", "tok")
    assert len(stub.calls) == 1

    stub.calls.clear()
    discover.breaker.reset()
    stub.handler = lambda req, _n: (_ for _ in ()).throw(
        httpx.ConnectTimeout("connect stall", request=req)
    )
    with pytest.raises(IntegrationError):
        await discover.remove_from_watchlist("rk-1", "tok")
    assert len(stub.calls) == CONNECT_RETRY_ATTEMPTS

    # 4. Open circuit breaker rejects calls without hitting HTTP client.
    stub.calls.clear()
    for _ in range(discover.breaker.threshold):
        discover.breaker.record_failure()
    with pytest.raises(IntegrationError, match="circuit breaker open"):
        await discover.add_to_watchlist("rk-1", "tok")
    with pytest.raises(IntegrationError, match="circuit breaker open"):
        await discover.remove_from_watchlist("rk-1", "tok")
    assert stub.calls == []


async def test_onboarding_uses_shared_client_maintenance_and_breaker(monkeypatch, caplog):
    def handler(req: httpx.Request, _n: int) -> httpx.Response:
        if req.method == "GET" and "/api/v2/servers/" in str(req.url):
            return httpx.Response(
                200,
                json={"librarySections": [{"id": 10, "key": "2", "title": "Movies", "type": "movie"}]},
            )
        if req.method == "POST" and "/shared_servers" in str(req.url):
            return httpx.Response(201, headers={"content-type": "application/json"}, json={"username": "alice"})
        if req.method == "GET" and "/shared_servers" in str(req.url):
            return httpx.Response(
                200,
                text='<MediaContainer><SharedServer username="alice" email="alice@example.com"/></MediaContainer>',
            )
        return httpx.Response(404)

    stub = _RecordingClient(handler)

    async def fake_get_client():
        return stub

    # Fail loudly if onboarding tries to construct a throwaway httpx.AsyncClient.
    def forbid_async_client(*_args, **_kwargs):
        raise AssertionError("onboarding must not construct throwaway httpx.AsyncClient")

    monkeypatch.setattr(base_module, "get_http_client", fake_get_client)
    monkeypatch.setattr(onboarding_module.httpx, "AsyncClient", forbid_async_client)
    monkeypatch.setattr(base_module.asyncio, "sleep", _no_sleep)
    monkeypatch.setattr(settings, "plex_token", "test-plex-tok")
    monkeypatch.setattr(settings, "plex_machine_id", "machine-123")
    # Edge case: plex.base_url may be unset when only plex_token & plex_machine_id are configured.
    monkeypatch.setattr(plex_module.plex, "base_url", None)
    plex_module.plex.breaker.reset()
    plex_oauth_module.plex_tv.breaker.reset()

    try:
        # 1. Maintenance mode blocks both calls before any HTTP traffic.
        monkeypatch.setattr(
            onboarding_module,
            "is_service_in_maintenance",
            lambda name: name == "plex",
        )
        with pytest.raises(ServiceMaintenanceError):
            await onboarding_module.get_plex_libraries()
        with pytest.raises(ServiceMaintenanceError):
            await onboarding_module.invite_plex_user("alice", library_section_ids=[10])
        assert stub.calls == []

        monkeypatch.setattr(onboarding_module, "is_service_in_maintenance", lambda _name: False)

        # 2. Normal library read uses build_timeout(15.0) through plex_tv._send().
        libs = await onboarding_module.get_plex_libraries()
        assert len(libs) == 1 and libs[0]["id"] == 10
        assert len(stub.calls) == 1
        assert isinstance(stub.calls[0]["timeout"], httpx.Timeout)
        assert stub.calls[0]["timeout"].read == 15.0
        assert stub.calls[0]["timeout"].connect == DEFAULT_CONNECT_TIMEOUT

        # 3. Invite uses build_timeout(20.0) and _lookup_shared_user routes through plex_tv._send() with 15.0s.
        stub.calls.clear()
        res = await onboarding_module.invite_plex_user("alice", library_section_ids=[10])
        assert res["status"] == "invited"
        assert res["email"] == "alice@example.com"
        assert len(stub.calls) == 2
        assert stub.calls[0]["method"] == "POST"
        assert isinstance(stub.calls[0]["timeout"], httpx.Timeout)
        assert stub.calls[0]["timeout"].read == 20.0
        assert stub.calls[0]["timeout"].connect == DEFAULT_CONNECT_TIMEOUT
        assert stub.calls[1]["method"] == "GET"
        assert isinstance(stub.calls[1]["timeout"], httpx.Timeout)
        assert stub.calls[1]["timeout"].read == 15.0
        assert stub.calls[1]["timeout"].connect == DEFAULT_CONNECT_TIMEOUT

        # 4. Opening local plex.breaker does NOT block cloud plex.tv onboarding calls.
        stub.calls.clear()
        for _ in range(plex_module.plex.breaker.threshold):
            plex_module.plex.breaker.record_failure()
        libs_while_lan_open = await onboarding_module.get_plex_libraries()
        assert len(libs_while_lan_open) == 1
        res_while_lan_open = await onboarding_module.invite_plex_user("alice", library_section_ids=[10])
        assert res_while_lan_open["status"] == "invited"
        assert len(stub.calls) == 3
        plex_module.plex.breaker.reset()

        # 5. Invite ReadTimeout does not retry (connect_only_retries=True) and isolates failures to plex_tv.breaker.
        stub.calls.clear()
        plex_oauth_module.plex_tv.breaker.reset()
        stub.handler = lambda req, _n: (_ for _ in ()).throw(
            httpx.ReadTimeout("slow invite", request=req)
        )
        with pytest.raises(IntegrationError):
            await onboarding_module.invite_plex_user("alice", library_section_ids=[10])
        assert len(stub.calls) == 1
        assert plex_oauth_module.plex_tv.breaker.snapshot()["failures"] == 1
        assert plex_module.plex.breaker.snapshot()["failures"] == 0

        # 6. _lookup_shared_user routes through plex_tv._send() with max_attempts=1 and redacts secrets in debug logs.
        stub.calls.clear()
        plex_oauth_module.plex_tv.breaker.reset()
        stub.handler = lambda req, _n: (_ for _ in ()).throw(
            httpx.ReadTimeout("lookup failed with X-Plex-Token=test-plex-tok", request=req)
        )
        with caplog.at_level(logging.DEBUG, logger=onboarding_module.__name__):
            looked_up = await onboarding_module._lookup_shared_user("alice")
        assert looked_up == {"username": None, "email": None}
        assert len(stub.calls) == 1
        assert plex_oauth_module.plex_tv.breaker.snapshot()["failures"] == 1
        assert plex_module.plex.breaker.snapshot()["failures"] == 0
        assert any("Shared server user lookup skipped" in r.getMessage() for r in caplog.records)
        assert all("test-plex-tok" not in r.getMessage() for r in caplog.records)
        assert any("[redacted]" in r.getMessage() for r in caplog.records)

        # 7. Open plex_tv.breaker blocks onboarding calls without HTTP traffic while plex.breaker stays closed.
        stub.calls.clear()
        for _ in range(plex_oauth_module.plex_tv.breaker.threshold):
            plex_oauth_module.plex_tv.breaker.record_failure()
        with pytest.raises(IntegrationError, match="circuit breaker open"):
            await onboarding_module.get_plex_libraries()
        with pytest.raises(IntegrationError, match="circuit breaker open"):
            await onboarding_module.invite_plex_user("alice", library_section_ids=[10])
        # _lookup_shared_user must still swallow CircuitBreakerOpenError and return empty dict.
        assert await onboarding_module._lookup_shared_user("alice") == {"username": None, "email": None}
        assert stub.calls == []
        assert plex_module.plex.breaker.snapshot()["state"] == "closed"
    finally:
        plex_module.plex.breaker.reset()
        plex_oauth_module.plex_tv.breaker.reset()


_SMTP_OS_ERRORS = [
    pytest.param(TimeoutError("smtp timed out"), id="timeout"),
    pytest.param(socket.gaierror(-2, "Name or service not known"), id="gaierror"),
    pytest.param(ConnectionRefusedError(111, "Connection refused"), id="connection-refused"),
    pytest.param(ssl.SSLError("TLS handshake failed"), id="ssl-error"),
]


@pytest.mark.parametrize("smtp_exc", _SMTP_OS_ERRORS)
@pytest.mark.parametrize("port", [587, 465])
def test_send_welcome_email_sync_wraps_smtp_os_errors(monkeypatch, smtp_exc, port):
    monkeypatch.setattr(settings, "smtp_host", "smtp.example.com")
    monkeypatch.setattr(settings, "smtp_port", port)
    monkeypatch.setattr(settings, "smtp_from", "hub@example.com")
    monkeypatch.setattr(settings, "smtp_username", "hub@example.com")
    monkeypatch.setattr(settings, "smtp_password", "secret")
    monkeypatch.setattr(onboarding_module, "_resolve_welcome_html_path", lambda _loc=None: None)

    def fail_smtp(*_args, **_kwargs):
        raise smtp_exc

    monkeypatch.setattr(onboarding_module.smtplib, "SMTP", fail_smtp)
    monkeypatch.setattr(onboarding_module.smtplib, "SMTP_SSL", fail_smtp)

    with pytest.raises(IntegrationError, match="SMTP send failed") as exc_info:
        onboarding_module._send_welcome_email_sync("alice@example.com", locale="en")
    assert exc_info.value.service == "email"


@pytest.mark.parametrize("smtp_exc", _SMTP_OS_ERRORS)
async def test_invite_plex_user_and_welcome_handles_smtp_os_errors(monkeypatch, smtp_exc):
    monkeypatch.setattr(settings, "smtp_host", "smtp.example.com")
    monkeypatch.setattr(settings, "smtp_port", 587)
    monkeypatch.setattr(settings, "smtp_from", "hub@example.com")
    monkeypatch.setattr(settings, "smtp_username", "hub@example.com")
    monkeypatch.setattr(settings, "smtp_password", "secret")
    monkeypatch.setattr(onboarding_module, "_resolve_welcome_html_path", lambda _loc=None: None)

    def fail_smtp(*_args, **_kwargs):
        raise smtp_exc

    async def fake_invite(*, identifier: str, library_section_ids=None):
        return {
            "status": "invited",
            "already_shared": False,
            "username": identifier,
            "email": f"{identifier}@example.com",
            "library_section_ids": library_section_ids or [10],
        }

    monkeypatch.setattr(onboarding_module.smtplib, "SMTP", fail_smtp)
    monkeypatch.setattr(onboarding_module, "invite_plex_user", fake_invite)

    # Partial success when Plex invite succeeds and welcome email fails with OSError.
    res = await invite_plex_user_and_welcome(
        identifier="alice",
        send_plex_invite=True,
        send_welcome_email=True,
    )
    assert res["ok"] is True
    assert res["plex_invited"] is True
    assert res["email_sent"] is False
    assert res["email_reason"] == "send_failed"
    assert res["email_error"]

    # Structured AdminOpsError (upstream -> HTTP 502) when only sending welcome email.
    with pytest.raises(AdminOpsError) as exc_info:
        await invite_plex_user_and_welcome(
            email="alice@example.com",
            send_plex_invite=False,
            send_welcome_email=True,
        )
    assert exc_info.value.category == "upstream"
    assert exc_info.value.error_code == "welcome_email_failed"


async def test_tautulli_root_discovery_verifies_same_origin_candidate_via_send(monkeypatch, caplog):
    def handler(req: httpx.Request, _n: int) -> httpx.Response:
        url = str(req.url).split("?")[0]
        if url == "http://tautulli.local:8181/api/v2":
            return httpx.Response(404, text="Not Found")
        if url == "http://tautulli.local:8181":
            return httpx.Response(302, headers={"location": "/tautulli"})
        if url == "http://tautulli.local:8181/tautulli/api/v2":
            return httpx.Response(
                200,
                json={"response": {"result": "success", "data": {"ok": True}}},
            )
        raise AssertionError(f"Unexpected request URL: {req.url}")

    stub = _RecordingClient(handler)

    async def fake_get_client():
        return stub

    monkeypatch.setattr(base_module, "get_http_client", fake_get_client)

    client = TautulliClient()
    client.base_url = "http://tautulli.local:8181"
    client.api_key = "TAUTULLI_TEST_KEY"

    data = await client.command("get_activity")
    assert data == {"ok": True}
    assert client.base_url == "http://tautulli.local:8181/tautulli"
    assert [c["url"] for c in stub.calls] == [
        "http://tautulli.local:8181/api/v2",
        "http://tautulli.local:8181",
        "http://tautulli.local:8181/tautulli/api/v2",
    ]
    assert stub.calls[1]["follow_redirects"] is False
    assert isinstance(stub.calls[1]["timeout"], httpx.Timeout)
    assert stub.calls[1]["timeout"].connect == DEFAULT_CONNECT_TIMEOUT

    # Candidate that fails /api/v2 verification must NOT overwrite self.base_url.
    def unverified_handler(req: httpx.Request, _n: int) -> httpx.Response:
        url = str(req.url).split("?")[0]
        if url == "http://tautulli.local:8181/api/v2":
            return httpx.Response(404, text="Not Found")
        if url == "http://tautulli.local:8181":
            return httpx.Response(302, headers={"location": "/other-app"})
        if url == "http://tautulli.local:8181/other-app/api/v2":
            return httpx.Response(404, text="Still Not Found")
        raise AssertionError(f"Unexpected request URL: {req.url}")

    stub2 = _RecordingClient(unverified_handler)

    async def fake_get_client2():
        return stub2

    monkeypatch.setattr(base_module, "get_http_client", fake_get_client2)
    client2 = TautulliClient()
    client2.base_url = "http://tautulli.local:8181"
    client2.api_key = "TAUTULLI_TEST_KEY"

    with caplog.at_level(logging.WARNING, logger=tautulli_module.__name__):
        with pytest.raises(IntegrationError) as exc_info:
            await client2.command("get_activity")

    assert exc_info.value.status_code == 404
    assert client2.base_url == "http://tautulli.local:8181"
    assert any("verification failed" in r.getMessage() for r in caplog.records)
    assert all("TAUTULLI_TEST_KEY" not in r.getMessage() for r in caplog.records)


@pytest.mark.parametrize(
    "bad_location",
    [
        pytest.param("https://sso.example.com/login", id="external-host-https"),
        pytest.param("http://evil.local:8181/tautulli", id="different-host"),
        pytest.param("https://tautulli.local:8181/tautulli", id="different-scheme"),
        pytest.param("http://tautulli.local:9999/tautulli", id="different-port"),
        pytest.param("//sso.example.com/tautulli", id="protocol-relative"),
    ],
)
async def test_tautulli_root_discovery_rejects_cross_origin_redirects(
    monkeypatch, caplog, bad_location
):
    def handler(req: httpx.Request, _n: int) -> httpx.Response:
        url = str(req.url).split("?")[0]
        if url == "http://tautulli.local:8181/api/v2":
            return httpx.Response(404, text="Not Found")
        if url == "http://tautulli.local:8181":
            return httpx.Response(302, headers={"location": bad_location})
        raise AssertionError(f"API key or request leaked to unexpected URL: {req.url}")

    stub = _RecordingClient(handler)

    async def fake_get_client():
        return stub

    monkeypatch.setattr(base_module, "get_http_client", fake_get_client)

    client = TautulliClient()
    client.base_url = "http://tautulli.local:8181"
    client.api_key = "SUPER_SECRET_TAUTULLI_KEY"

    with caplog.at_level(logging.WARNING, logger=tautulli_module.__name__):
        with pytest.raises(IntegrationError) as exc_info:
            await client.command("get_activity")

    assert exc_info.value.status_code == 404
    assert client.base_url == "http://tautulli.local:8181"
    assert [c["url"] for c in stub.calls] == [
        "http://tautulli.local:8181/api/v2",
        "http://tautulli.local:8181",
    ]
    assert any("Rejected Tautulli HTTP root redirect" in r.getMessage() for r in caplog.records)
    assert all("SUPER_SECRET_TAUTULLI_KEY" not in r.getMessage() for r in caplog.records)


@pytest.mark.parametrize(
    "bad_location",
    [
        pytest.param("/auth", id="auth"),
        pytest.param("/auth/login", id="auth-login"),
        pytest.param("/home", id="home"),
        pytest.param("/welcome", id="welcome"),
        pytest.param("/settings", id="settings"),
        pytest.param("/tautulli/auth/login", id="subpath-auth-login"),
        pytest.param("/tautulli/home", id="subpath-home"),
        pytest.param("/tautulli?token=secret123", id="query-params"),
        pytest.param("/tautulli#dashboard", id="fragment"),
        pytest.param("/", id="same-root-relative"),
        pytest.param("http://tautulli.local:8181/", id="same-absolute"),
    ],
)
async def test_tautulli_root_discovery_rejects_web_ui_query_fragment_and_same_url(
    monkeypatch, caplog, bad_location
):
    def handler(req: httpx.Request, _n: int) -> httpx.Response:
        url = str(req.url).split("?")[0]
        if url == "http://tautulli.local:8181/api/v2":
            return httpx.Response(404, text="Not Found")
        if url == "http://tautulli.local:8181":
            return httpx.Response(302, headers={"location": bad_location})
        raise AssertionError(f"Unexpected retry request to rejected target: {req.url}")

    stub = _RecordingClient(handler)

    async def fake_get_client():
        return stub

    monkeypatch.setattr(base_module, "get_http_client", fake_get_client)

    client = TautulliClient()
    client.base_url = "http://tautulli.local:8181"
    client.api_key = "SUPER_SECRET_TAUTULLI_KEY"

    with caplog.at_level(logging.WARNING, logger=tautulli_module.__name__):
        with pytest.raises(IntegrationError) as exc_info:
            await client.command("get_activity")

    assert exc_info.value.status_code == 404
    assert client.base_url == "http://tautulli.local:8181"
    assert [c["url"] for c in stub.calls] == [
        "http://tautulli.local:8181/api/v2",
        "http://tautulli.local:8181",
    ]
    assert any("Rejected Tautulli HTTP root redirect" in r.getMessage() for r in caplog.records)
    assert all("secret123" not in r.getMessage() for r in caplog.records)


async def test_tautulli_root_discovery_enforces_maintenance_and_circuit_breaker(monkeypatch):
    stub = _RecordingClient(
        lambda _req, _n: httpx.Response(302, headers={"location": "/tautulli"})
    )

    async def fake_get_client():
        return stub

    monkeypatch.setattr(base_module, "get_http_client", fake_get_client)

    client = TautulliClient()
    client.base_url = "http://tautulli.local:8181"
    client.api_key = "TAUTULLI_TEST_KEY"

    # 1. Maintenance mode prevents any discovery HTTP call and does not poison negative cache.
    monkeypatch.setattr(
        base_module,
        "is_service_in_maintenance",
        lambda name: name == "tautulli",
    )
    async with client._root_lock:
        assert await client._discover_http_root_locked() is None
    assert stub.calls == []

    monkeypatch.setattr(base_module, "is_service_in_maintenance", lambda _name: False)

    # 2. Open circuit breaker prevents any discovery HTTP call and does not poison negative cache.
    for _ in range(client.breaker.threshold):
        client.breaker.record_failure()
    async with client._root_lock:
        assert await client._discover_http_root_locked() is None
    assert stub.calls == []

    # 3. Once breaker closes again, discovery still succeeds.
    client.breaker.reset()
    async with client._root_lock:
        assert await client._discover_http_root_locked() == "http://tautulli.local:8181/tautulli"
    assert len(stub.calls) == 1

    # 4. Upstream 500 during discovery records failure on the circuit breaker via _send.
    stub.calls.clear()
    client.base_url = "http://tautulli-500.local:8181"
    stub.handler = lambda _req, _n: httpx.Response(500, text="Server Error")
    async with client._root_lock:
        assert await client._discover_http_root_locked() is None
    assert client.breaker.snapshot()["failures"] == 1


async def test_tautulli_root_discovery_negative_caching(monkeypatch):
    now = [1000.0]
    monkeypatch.setattr(tautulli_module.time, "monotonic", lambda: now[0])

    def handler(req: httpx.Request, _n: int) -> httpx.Response:
        url = str(req.url).split("?")[0]
        if url.endswith("/api/v2"):
            return httpx.Response(404, text="Not Found")
        return httpx.Response(302, headers={"location": "https://sso.example.com/login"})

    stub = _RecordingClient(handler)

    async def fake_get_client():
        return stub

    monkeypatch.setattr(base_module, "get_http_client", fake_get_client)

    client = TautulliClient()
    client.base_url = "http://tautulli.local:8181"
    client.api_key = "TAUTULLI_TEST_KEY"
    client._root_discovery_negative_ttl = 60.0

    # First 404 probes root once and caches the negative result.
    with pytest.raises(IntegrationError) as exc1:
        await client.command("get_activity")
    assert exc1.value.status_code == 404

    # Subsequent 404s within TTL skip the discovery probe.
    now[0] += 10.0
    with pytest.raises(IntegrationError) as exc2:
        await client.command("get_activity")
    assert exc2.value.status_code == 404

    discovery_calls = [c for c in stub.calls if c["url"] == "http://tautulli.local:8181"]
    assert len(discovery_calls) == 1

    # Changing base_url allows discovery for the new base_url immediately.
    client.base_url = "http://tautulli-alt.local:8181"
    with pytest.raises(IntegrationError):
        await client.command("get_activity")
    alt_discovery_calls = [c for c in stub.calls if c["url"] == "http://tautulli-alt.local:8181"]
    assert len(alt_discovery_calls) == 1

    # After TTL expires for the original base_url, discovery probes again.
    client.base_url = "http://tautulli.local:8181"
    now[0] += 61.0
    with pytest.raises(IntegrationError):
        await client.command("get_activity")
    discovery_calls = [c for c in stub.calls if c["url"] == "http://tautulli.local:8181"]
    assert len(discovery_calls) == 2


async def test_get_plex_libraries_enforces_20s_deadline_and_accepts_caller_deadline(monkeypatch):
    clock = [10_000.0]
    monkeypatch.setattr(base_module.time, "monotonic", lambda: clock[0])

    async def fake_sleep(delay: float) -> None:
        clock[0] += delay

    monkeypatch.setattr(base_module.asyncio, "sleep", fake_sleep)
    monkeypatch.setattr(onboarding_module, "is_service_in_maintenance", lambda _name: False)
    monkeypatch.setattr(settings, "plex_token", "test-plex-tok")
    monkeypatch.setattr(settings, "plex_machine_id", "machine-123")
    plex_oauth_module.plex_tv.breaker.reset()

    attempt = [0]

    def handler(req: httpx.Request, _call_num: int) -> httpx.Response:
        attempt[0] += 1
        if attempt[0] == 1:
            clock[0] += 15.0
            raise httpx.ReadTimeout("first attempt slow", request=req)
        return httpx.Response(
            200,
            json={"librarySections": [{"id": 10, "key": 2, "title": "Movies", "type": "movie"}]},
        )

    stub = _RecordingClient(handler)

    async def fake_get_client():
        return stub

    monkeypatch.setattr(base_module, "get_http_client", fake_get_client)

    try:
        # 1. Default 20.0s deadline caps retry attempt timeout to remaining 4.7s (20 - 15 - 0.3).
        libs = await onboarding_module.get_plex_libraries()
        assert len(libs) == 1
        assert len(stub.calls) == 2
        assert stub.calls[0]["timeout"].read == pytest.approx(15.0)
        assert stub.calls[1]["timeout"].read == pytest.approx(4.7)

        # 2. Caller-supplied deadline is honored directly.
        stub.calls.clear()
        attempt[0] = 1  # succeed immediately
        libs_custom = await onboarding_module.get_plex_libraries(deadline=clock[0] + 6.5)
        assert len(libs_custom) == 1
        assert stub.calls[0]["timeout"].read == pytest.approx(6.5)
        assert stub.calls[0]["timeout"].connect == pytest.approx(DEFAULT_CONNECT_TIMEOUT)
    finally:
        plex_oauth_module.plex_tv.breaker.reset()


@pytest.mark.parametrize(
    "response_kwargs",
    [
        pytest.param({"text": "<html><body>Bad Gateway</body></html>"}, id="html-200"),
        pytest.param({"text": "not-json"}, id="plain-text-200"),
        pytest.param({"json": ["unexpected", "list"]}, id="json-list"),
        pytest.param({"json": "just-a-string"}, id="json-string"),
        pytest.param({"text": "null", "headers": {"Content-Type": "application/json"}}, id="json-null"),
        pytest.param({"json": {"librarySections": "not-a-list"}}, id="malformed-sections"),
    ],
)
async def test_get_plex_libraries_converts_non_json_or_non_dict_200_to_integration_error(
    monkeypatch, response_kwargs
):
    monkeypatch.setattr(onboarding_module, "is_service_in_maintenance", lambda _name: False)
    monkeypatch.setattr(settings, "plex_token", "test-plex-tok")
    monkeypatch.setattr(settings, "plex_machine_id", "machine-123")
    plex_oauth_module.plex_tv.breaker.reset()

    stub = _RecordingClient(lambda _req, _n: httpx.Response(200, **response_kwargs))

    async def fake_get_client():
        return stub

    monkeypatch.setattr(base_module, "get_http_client", fake_get_client)

    try:
        with pytest.raises(IntegrationError) as exc_info:
            await onboarding_module.get_plex_libraries()
        assert exc_info.value.service == "plex"
    finally:
        plex_oauth_module.plex_tv.breaker.reset()


async def test_lookup_shared_user_skips_when_deadline_budget_is_exhausted_or_low(monkeypatch):
    clock = [20_000.0]
    monkeypatch.setattr(base_module.time, "monotonic", lambda: clock[0])
    monkeypatch.setattr(settings, "plex_token", "test-plex-tok")
    monkeypatch.setattr(settings, "plex_machine_id", "machine-123")
    plex_oauth_module.plex_tv.breaker.reset()

    stub = _RecordingClient(
        lambda _req, _n: httpx.Response(
            200,
            text='<MediaContainer><SharedServer username="alice" email="alice@example.com" /></MediaContainer>',
        )
    )

    async def fake_get_client():
        return stub

    monkeypatch.setattr(base_module, "get_http_client", fake_get_client)

    try:
        # Expired or sub-1s remaining budget returns empty fields immediately with zero HTTP traffic.
        assert await onboarding_module._lookup_shared_user("alice", deadline=clock[0]) == {
            "username": None,
            "email": None,
        }
        assert await onboarding_module._lookup_shared_user("alice", deadline=clock[0] + 0.5) == {
            "username": None,
            "email": None,
        }
        assert stub.calls == []

        # Sufficient remaining budget runs once with timeout capped to remaining budget.
        result = await onboarding_module._lookup_shared_user("alice", deadline=clock[0] + 4.0)
        assert result == {"username": "alice", "email": "alice@example.com"}
        assert len(stub.calls) == 1
        assert stub.calls[0]["timeout"].read == pytest.approx(4.0)
        assert stub.calls[0]["timeout"].connect == pytest.approx(DEFAULT_CONNECT_TIMEOUT)
    finally:
        plex_oauth_module.plex_tv.breaker.reset()


async def test_invite_plex_user_propagates_shared_55s_deadline_across_all_steps(monkeypatch):
    clock = [30_000.0]
    monkeypatch.setattr(base_module.time, "monotonic", lambda: clock[0])
    monkeypatch.setattr(onboarding_module, "is_service_in_maintenance", lambda _name: False)
    monkeypatch.setattr(settings, "plex_token", "test-plex-tok")
    monkeypatch.setattr(settings, "plex_machine_id", "machine-123")
    plex_oauth_module.plex_tv.breaker.reset()

    seen_calls: list[dict] = []
    real_send = plex_oauth_module.plex_tv._send

    async def spy_send(method: str, url: str, **kwargs):
        seen_calls.append(
            {
                "method": method,
                "url": url,
                "deadline": kwargs.get("deadline"),
                "max_attempts": kwargs.get("max_attempts"),
            }
        )
        return await real_send(method, url, **kwargs)

    monkeypatch.setattr(plex_oauth_module.plex_tv, "_send", spy_send)

    def handler(req: httpx.Request, _n: int) -> httpx.Response:
        if "/api/v2/servers/" in str(req.url):
            clock[0] += 10.0
            return httpx.Response(
                200,
                json={"librarySections": [{"id": 10, "key": 2, "title": "Movies", "type": "movie"}]},
            )
        if req.method == "POST":
            clock[0] += 15.0
            return httpx.Response(200, json={"username": "alice"})
        clock[0] += 2.0
        return httpx.Response(
            200,
            text='<MediaContainer><SharedServer username="alice" email="alice@example.com" /></MediaContainer>',
        )

    stub = _RecordingClient(handler)

    async def fake_get_client():
        return stub

    monkeypatch.setattr(base_module, "get_http_client", fake_get_client)

    try:
        # 1. Full 3-step chain (libraries -> invite POST -> _lookup_shared_user) shares one 55.0s deadline.
        res = await onboarding_module.invite_plex_user("alice")
        assert res == {
            "status": "invited",
            "already_shared": False,
            "username": "alice",
            "email": "alice@example.com",
            "library_section_ids": [10],
        }
        assert len(seen_calls) == 3
        expected_deadline = 30_000.0 + onboarding_module.PLEX_INVITE_DEADLINE_SECONDS
        assert [c["deadline"] for c in seen_calls] == [
            pytest.approx(expected_deadline),
            pytest.approx(expected_deadline),
            pytest.approx(expected_deadline),
        ]
        assert seen_calls[2]["max_attempts"] == 1

        # 2. 422 already_shared path also propagates the shared deadline and skips lookup if budget is exhausted.
        seen_calls.clear()
        stub.calls.clear()
        start_422 = clock[0]

        def slow_422_handler(req: httpx.Request, _n: int) -> httpx.Response:
            if req.method == "POST":
                # Leave only 0.4s remaining in the 55.0s invite budget.
                clock[0] += 54.6
                return httpx.Response(
                    422,
                    json={"errors": [{"message": "User is already sharing this server"}]},
                )
            raise AssertionError("_lookup_shared_user should be skipped when remaining budget < 1s")

        stub.handler = slow_422_handler
        res_422 = await onboarding_module.invite_plex_user("alice", library_section_ids=[10])
        assert res_422 == {
            "status": "already_shared",
            "already_shared": True,
            "username": "alice",
            "email": None,
            "library_section_ids": [10],
        }
        assert len(seen_calls) == 1
        assert seen_calls[0]["deadline"] == pytest.approx(
            start_422 + onboarding_module.PLEX_INVITE_DEADLINE_SECONDS
        )
    finally:
        plex_oauth_module.plex_tv.breaker.reset()



async def test_service_client_request_forwards_timeout_deadline_and_max_attempts(monkeypatch):
    now = [1000.0]
    sleeps: list[float] = []

    monkeypatch.setattr(base_module.time, "monotonic", lambda: now[0])

    async def fake_sleep(delay: float) -> None:
        sleeps.append(delay)

    monkeypatch.setattr(base_module.asyncio, "sleep", fake_sleep)

    def handler(req: httpx.Request, _n: int) -> httpx.Response:
        if req.method == "GET" and str(req.url).endswith("/timeout"):
            raise httpx.ReadTimeout("read timed out", request=req)
        if req.method == "POST" and str(req.url).endswith("/connect"):
            raise httpx.ConnectError("connection refused", request=req)
        return httpx.Response(200, json={"ok": True})

    stub = _RecordingClient(handler)

    async def fake_get_client():
        return stub

    monkeypatch.setattr(base_module, "get_http_client", fake_get_client)

    svc = ServiceClient("http://upstream.local")

    # 1. GET forwards timeout, deadline, and max_attempts=1 (no retry on ReadTimeout).
    with pytest.raises(IntegrationError):
        await svc.get("/timeout", timeout=4.0, deadline=now[0] + 1.5, max_attempts=1)

    assert len(stub.calls) == 1
    assert sleeps == []
    assert isinstance(stub.calls[0]["timeout"], httpx.Timeout)
    assert stub.calls[0]["timeout"].read == pytest.approx(1.5)
    assert stub.calls[0]["timeout"].connect == pytest.approx(1.5)

    # 2. POST forwards custom httpx.Timeout, deadline, and max_attempts=1 (no connect retry).
    stub.calls.clear()
    svc.breaker.reset()
    with pytest.raises(IntegrationError):
        await svc.post(
            "/connect",
            json={"a": 1},
            timeout=httpx.Timeout(5.0, connect=1.2),
            deadline=now[0] + 3.0,
            max_attempts=1,
        )

    assert len(stub.calls) == 1
    assert sleeps == []
    assert stub.calls[0]["timeout"].read == pytest.approx(3.0)
    assert stub.calls[0]["timeout"].connect == pytest.approx(1.2)

    # 3. Already-expired deadline fails immediately without issuing an HTTP call or tripping breaker.
    stub.calls.clear()
    svc.breaker.reset()
    with pytest.raises(IntegrationError):
        await svc.request("GET", "/ok", deadline=now[0] - 0.1)

    assert stub.calls == []
    assert svc.breaker.snapshot()["failures"] == 0


async def test_tautulli_command_slow_404_caps_discovery_deadline_and_disables_retries(monkeypatch):
    now = [1000.0]
    sleeps: list[float] = []

    monkeypatch.setattr(tautulli_module.time, "monotonic", lambda: now[0])

    async def fake_sleep(delay: float) -> None:
        sleeps.append(delay)

    monkeypatch.setattr(base_module.asyncio, "sleep", fake_sleep)

    def handler(req: httpx.Request, _n: int) -> httpx.Response:
        url = str(req.url).split("?")[0]
        if url == "http://tautulli.local:8181/api/v2":
            now[0] += 8.5
            return httpx.Response(404, text="Not Found")
        if url == "http://tautulli.local:8181":
            now[0] += 3.5
            raise httpx.ReadTimeout("discovery timed out", request=req)
        raise AssertionError(f"Unexpected request URL: {req.url}")

    stub = _RecordingClient(handler)

    async def fake_get_client():
        return stub

    monkeypatch.setattr(base_module, "get_http_client", fake_get_client)

    client = TautulliClient()
    client.base_url = "http://tautulli.local:8181"
    client.api_key = "TAUTULLI_TEST_KEY"

    with pytest.raises(IntegrationError) as exc_info:
        await client.command("get_activity")

    assert exc_info.value.status_code == 404
    assert sleeps == []
    assert [c["url"] for c in stub.calls] == [
        "http://tautulli.local:8181/api/v2",
        "http://tautulli.local:8181",
    ]
    # Remaining budget after 8.5s initial 404 is 3.5s (12.0s - 8.5s).
    discovery_timeout = stub.calls[1]["timeout"]
    assert isinstance(discovery_timeout, httpx.Timeout)
    assert discovery_timeout.read == pytest.approx(3.5)
    assert discovery_timeout.connect == pytest.approx(DEFAULT_CONNECT_TIMEOUT)
    assert now[0] - 1000.0 <= tautulli_module.COMMAND_DEADLINE_SECONDS
    assert client._is_root_discovery_negatively_cached("http://tautulli.local:8181")


async def test_tautulli_command_slow_discovery_caps_verification_deadline_and_disables_retries(
    monkeypatch,
):
    now = [2000.0]
    sleeps: list[float] = []

    monkeypatch.setattr(tautulli_module.time, "monotonic", lambda: now[0])

    async def fake_sleep(delay: float) -> None:
        sleeps.append(delay)

    monkeypatch.setattr(base_module.asyncio, "sleep", fake_sleep)

    def handler(req: httpx.Request, _n: int) -> httpx.Response:
        url = str(req.url).split("?")[0]
        if url == "http://tautulli.local:8181/api/v2":
            now[0] += 5.5
            return httpx.Response(404, text="Not Found")
        if url == "http://tautulli.local:8181":
            now[0] += 4.5
            return httpx.Response(302, headers={"location": "/tautulli"})
        if url == "http://tautulli.local:8181/tautulli/api/v2":
            now[0] += 2.0
            raise httpx.ReadTimeout("verification timed out", request=req)
        raise AssertionError(f"Unexpected request URL: {req.url}")

    stub = _RecordingClient(handler)

    async def fake_get_client():
        return stub

    monkeypatch.setattr(base_module, "get_http_client", fake_get_client)

    client = TautulliClient()
    client.base_url = "http://tautulli.local:8181"
    client.api_key = "TAUTULLI_TEST_KEY"

    with pytest.raises(IntegrationError) as exc_info:
        await client.command("get_activity")

    assert exc_info.value.status_code == 404
    assert sleeps == []
    assert client.base_url == "http://tautulli.local:8181"
    assert [c["url"] for c in stub.calls] == [
        "http://tautulli.local:8181/api/v2",
        "http://tautulli.local:8181",
        "http://tautulli.local:8181/tautulli/api/v2",
    ]
    # Remaining budget after 5.5s + 4.5s = 10.0s is 2.0s.
    verify_timeout = stub.calls[2]["timeout"]
    assert isinstance(verify_timeout, httpx.Timeout)
    assert verify_timeout.read == pytest.approx(2.0)
    assert verify_timeout.connect == pytest.approx(2.0)
    assert now[0] - 2000.0 <= tautulli_module.COMMAND_DEADLINE_SECONDS
    assert client._is_root_discovery_negatively_cached("http://tautulli.local:8181")


async def test_tautulli_command_skips_discovery_and_verification_when_deadline_exhausted(
    monkeypatch,
):
    now = [3000.0]
    monkeypatch.setattr(tautulli_module.time, "monotonic", lambda: now[0])

    # 1. Initial 404 consumes the full 12.0s deadline -> discovery is skipped without poisoning cache.
    def slow_initial_handler(req: httpx.Request, _n: int) -> httpx.Response:
        url = str(req.url).split("?")[0]
        if url == "http://tautulli.local:8181/api/v2":
            now[0] += tautulli_module.COMMAND_DEADLINE_SECONDS
            return httpx.Response(404, text="Not Found")
        raise AssertionError(f"Discovery should not run when deadline is exhausted: {req.url}")

    stub = _RecordingClient(slow_initial_handler)

    async def fake_get_client():
        return stub

    monkeypatch.setattr(base_module, "get_http_client", fake_get_client)

    client = TautulliClient()
    client.base_url = "http://tautulli.local:8181"
    client.api_key = "TAUTULLI_TEST_KEY"

    with pytest.raises(IntegrationError) as exc1:
        await client.command("get_activity")

    assert exc1.value.status_code == 404
    assert [c["url"] for c in stub.calls] == ["http://tautulli.local:8181/api/v2"]
    assert not client._is_root_discovery_negatively_cached("http://tautulli.local:8181")

    # 2. Discovery consumes the remaining deadline -> verification is skipped without poisoning cache.
    now[0] = 4000.0
    stub.calls.clear()

    def slow_discovery_handler(req: httpx.Request, _n: int) -> httpx.Response:
        url = str(req.url).split("?")[0]
        if url == "http://tautulli.local:8181/api/v2":
            now[0] += 7.0
            return httpx.Response(404, text="Not Found")
        if url == "http://tautulli.local:8181":
            now[0] += 5.0
            return httpx.Response(302, headers={"location": "/tautulli"})
        raise AssertionError(f"Verification should not run when deadline is exhausted: {req.url}")

    stub.handler = slow_discovery_handler

    with pytest.raises(IntegrationError) as exc2:
        await client.command("get_activity")

    assert exc2.value.status_code == 404
    assert client.base_url == "http://tautulli.local:8181"
    assert [c["url"] for c in stub.calls] == [
        "http://tautulli.local:8181/api/v2",
        "http://tautulli.local:8181",
    ]
    assert not client._is_root_discovery_negatively_cached("http://tautulli.local:8181")


async def test_tautulli_post_discovery_retry_forwards_deadline_and_max_attempts(monkeypatch):
    now = [5000.0]
    sleeps: list[float] = []

    monkeypatch.setattr(tautulli_module.time, "monotonic", lambda: now[0])

    async def fake_sleep(delay: float) -> None:
        sleeps.append(delay)

    monkeypatch.setattr(base_module.asyncio, "sleep", fake_sleep)

    stub = _RecordingClient(
        lambda req, _n: (_ for _ in ()).throw(httpx.ReadTimeout("retry timed out", request=req))
    )

    async def fake_get_client():
        return stub

    monkeypatch.setattr(base_module, "get_http_client", fake_get_client)

    client = TautulliClient()
    client.base_url = "http://tautulli.local:8181/tautulli"
    client.api_key = "TAUTULLI_TEST_KEY"

    original_exc = IntegrationError("tautulli", "HTTP 404", status_code=404)
    deadline = now[0] + 2.5

    # Simulate another caller having already updated self.base_url from the old root.
    with pytest.raises(IntegrationError):
        await client._retry_command_after_root_discovery(
            "http://tautulli.local:8181",
            {"apikey": "TAUTULLI_TEST_KEY", "cmd": "get_activity"},
            original_exc,
            deadline=deadline,
        )

    assert len(stub.calls) == 1
    assert sleeps == []
    assert stub.calls[0]["url"] == "http://tautulli.local:8181/tautulli/api/v2"
    assert stub.calls[0]["timeout"].read == pytest.approx(2.5)
    assert stub.calls[0]["timeout"].connect == pytest.approx(2.5)


async def test_send_enforces_context_deadline_and_picks_earlier_explicit_deadline(monkeypatch):
    """ServiceClient._send merges _request_deadline_var with any explicit deadline via min()."""
    now = [6000.0]
    monkeypatch.setattr(base_module.time, "monotonic", lambda: now[0])

    stub = _RecordingClient(lambda req, _n: httpx.Response(200, json={"ok": True}))

    async def fake_get_client():
        return stub

    monkeypatch.setattr(base_module, "get_http_client", fake_get_client)

    client = ServiceClient("http://svc.local")
    client.name = "svc-deadline-test"

    # 1. Context deadline alone caps _send timeout.
    with base_module.scoped_request_deadline(2.0):
        await client._send("GET", "http://svc.local/a")
    assert stub.calls[-1]["timeout"].read == pytest.approx(2.0)
    assert stub.calls[-1]["timeout"].connect == pytest.approx(2.0)

    # 2. Explicit deadline earlier than context deadline wins.
    with base_module.scoped_request_deadline(5.0):
        await client._send("GET", "http://svc.local/b", deadline=now[0] + 1.25)
    assert stub.calls[-1]["timeout"].read == pytest.approx(1.25)
    assert stub.calls[-1]["timeout"].connect == pytest.approx(1.25)

    # 3. Context deadline earlier than explicit deadline wins.
    with base_module.scoped_request_deadline(1.5):
        await client._send("GET", "http://svc.local/c", deadline=now[0] + 4.0)
    assert stub.calls[-1]["timeout"].read == pytest.approx(1.5)
    assert stub.calls[-1]["timeout"].connect == pytest.approx(1.5)

    # 4. Already-expired context deadline fails fast before touching the HTTP client.
    calls_before = len(stub.calls)
    with base_module.scoped_request_deadline(0.0):
        with pytest.raises(httpx.TimeoutException):
            await client._send("GET", "http://svc.local/d")
    assert len(stub.calls) == calls_before


async def test_direct_send_callers_honor_scoped_request_deadline(monkeypatch):
    """Omnisub, Discord, Plex log download, and Tautulli root discovery honor scoped_request_deadline."""
    import io
    import zipfile

    from app.integrations import omnisub as omnisub_module
    from app.integrations import plex as plex_module
    from app.integrations.discord import DiscordClient
    from app.integrations.omnisub import OmnisubClient
    from app.integrations.plex import PlexClient

    now = [7000.0]
    monkeypatch.setattr(base_module.time, "monotonic", lambda: now[0])
    monkeypatch.setattr(tautulli_module.time, "monotonic", lambda: now[0])

    zip_buf = io.BytesIO()
    with zipfile.ZipFile(zip_buf, "w") as zf:
        zf.writestr("Plex Media Server.log", "INFO started\n")
    zip_bytes = zip_buf.getvalue()

    def handler(req: httpx.Request, _n: int) -> httpx.Response:
        url = str(req.url)
        if url.endswith("/diagnostics/logs"):
            return httpx.Response(200, content=zip_bytes)
        if url == "http://tautulli.local:8181":
            return httpx.Response(302, headers={"location": "/tautulli"})
        return httpx.Response(200, json={"ok": True})

    stub = _RecordingClient(handler)

    async def fake_get_client():
        return stub

    monkeypatch.setattr(base_module, "get_http_client", fake_get_client)
    monkeypatch.setattr(omnisub_module, "get_http_client", fake_get_client)

    # 1. OmnisubClient._call honors scoped_request_deadline and preserves 60s timeout outside any scope.
    omni = OmnisubClient()
    omni.base_url = "http://omnisub.local:8000"
    await omni._call("POST", "/jobs", timeout=60.0)
    assert stub.calls[-1]["timeout"].read == pytest.approx(60.0)

    with base_module.scoped_request_deadline(1.75):
        await omni._call("POST", "/jobs", timeout=60.0)
    assert stub.calls[-1]["timeout"].read == pytest.approx(1.75)
    assert stub.calls[-1]["timeout"].connect == pytest.approx(1.75)

    # 2. DiscordClient._request_webhook honors scoped_request_deadline.
    discord = DiscordClient()
    discord.webhook_url = "https://discord.com/api/webhooks/123/abc"
    with base_module.scoped_request_deadline(1.2):
        await discord._request_webhook("GET")
    assert stub.calls[-1]["timeout"].read == pytest.approx(1.2)
    assert stub.calls[-1]["timeout"].connect == pytest.approx(1.2)

    # 3. PlexClient.get_server_log honors scoped_request_deadline and preserves DIAGNOSTICS_LOG_TIMEOUT outside.
    plex = PlexClient()
    plex.base_url = "http://plex.local:32400"
    plex.token = "plex-token"
    plex.get_server_log.cache_clear()
    await plex.get_server_log()
    assert stub.calls[-1]["timeout"].read == pytest.approx(plex_module.DIAGNOSTICS_LOG_TIMEOUT)

    plex.get_server_log.cache_clear()
    with base_module.scoped_request_deadline(2.25):
        await plex.get_server_log()
    assert stub.calls[-1]["timeout"].read == pytest.approx(2.25)
    assert stub.calls[-1]["timeout"].connect == pytest.approx(2.25)

    # 4. TautulliClient._discover_http_root_locked honors scoped_request_deadline directly.
    tautulli = TautulliClient()
    tautulli.base_url = "http://tautulli.local:8181"
    tautulli.api_key = "TAUTULLI_TEST_KEY"
    with base_module.scoped_request_deadline(1.4):
        discovered = await tautulli._discover_http_root_locked()
    assert discovered == "http://tautulli.local:8181/tautulli"
    assert stub.calls[-1]["timeout"].read == pytest.approx(1.4)
    assert stub.calls[-1]["timeout"].connect == pytest.approx(1.4)


async def test_tautulli_command_tightens_against_outer_scoped_deadline(monkeypatch):
    """TautulliClient.command tightens its 12s command deadline against an outer scoped_request_deadline."""
    now = [8000.0]
    monkeypatch.setattr(base_module.time, "monotonic", lambda: now[0])
    monkeypatch.setattr(tautulli_module.time, "monotonic", lambda: now[0])

    def handler(req: httpx.Request, _n: int) -> httpx.Response:
        url = str(req.url).split("?")[0]
        if url == "http://tautulli.local:8181/api/v2":
            now[0] += 1.5
            return httpx.Response(404, text="Not Found")
        if url == "http://tautulli.local:8181":
            now[0] += 0.5
            return httpx.Response(302, headers={"location": "/tautulli"})
        return httpx.Response(200, json={"response": {"result": "success", "data": {"ok": True}}})

    stub = _RecordingClient(handler)

    async def fake_get_client():
        return stub

    monkeypatch.setattr(base_module, "get_http_client", fake_get_client)

    client = TautulliClient()
    client.base_url = "http://tautulli.local:8181"
    client.api_key = "TAUTULLI_TEST_KEY"

    with base_module.scoped_request_deadline(3.0):
        data = await client.command("get_activity")

    assert data == {"ok": True}
    assert len(stub.calls) == 3
    # Call 1 starts with 3.0s outer budget (tighter than 12s COMMAND_DEADLINE_SECONDS).
    assert stub.calls[0]["timeout"].read == pytest.approx(3.0)
    # Call 2 (root discovery) starts with 1.5s remaining.
    assert stub.calls[1]["timeout"].read == pytest.approx(1.5)
    # Call 3 (verified /tautulli/api/v2) starts with 1.0s remaining.
    assert stub.calls[2]["timeout"].read == pytest.approx(1.0)


async def test_pulsarr_scoped_deadline_tightens_against_outer_deadline(monkeypatch):
    """PulsarrClient._scoped_pulsarr_deadline delegates to scoped_request_deadline and honors outer budgets."""
    from app.integrations import pulsarr as pulsarr_module

    now = [9000.0]
    monkeypatch.setattr(base_module.time, "monotonic", lambda: now[0])
    monkeypatch.setattr(pulsarr_module.time, "monotonic", lambda: now[0])

    with base_module.scoped_request_deadline(4.0) as outer:
        with pulsarr_module._scoped_pulsarr_deadline() as inner:
            assert inner == pytest.approx(outer)
            assert base_module.effective_request_deadline() == pytest.approx(9004.0)

    # Outside any outer scope, it still allocates PULSARR_BULK_FALLBACK_DEADLINE_SECONDS.
    with pulsarr_module._scoped_pulsarr_deadline() as standalone:
        assert standalone == pytest.approx(
            now[0] + pulsarr_module.PULSARR_BULK_FALLBACK_DEADLINE_SECONDS
        )


async def test_arr_delete_queue_items_fallback_skips_items_after_deadline(monkeypatch):
    """ArrClient._delete_queue_items_fallback passes active deadline to run_bounded_batch and skips expired items."""
    import asyncio

    from app import resilience as resilience_module
    from app.integrations.arr import RadarrClient

    now = [9500.0]
    monkeypatch.setattr(base_module.time, "monotonic", lambda: now[0])
    monkeypatch.setattr(resilience_module.time, "monotonic", lambda: now[0])

    client = RadarrClient()
    client.base_url = "http://radarr.local:7878"
    client.api_key = "RADARR_KEY"

    attempted: list[int] = []

    async def fake_delete_queue_item(qid: int, *, remove_from_client: bool = True, blocklist: bool = False) -> bool:
        attempted.append(qid)
        # Advance clock past the 2.0s deadline once the first wave runs.
        now[0] += 3.0
        await asyncio.sleep(0)
        return True

    monkeypatch.setattr(client, "delete_queue_item", fake_delete_queue_item)

    queue_ids = list(range(1, 13))
    deleted_ids: list[int] = []

    with base_module.scoped_request_deadline(2.0):
        ok = await client._delete_queue_items_fallback(
            queue_ids,
            deleted_ids=deleted_ids,
        )

    assert ok is False
    assert len(attempted) < len(queue_ids)
    assert len(attempted) >= 1
    assert deleted_ids == attempted


