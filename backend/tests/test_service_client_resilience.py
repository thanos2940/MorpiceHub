"""Unit tests for method-aware retries and structured timeouts across integrations."""

from __future__ import annotations

import httpx
import pytest

from app.config import settings
from app.integrations import base as base_module
from app.integrations import onboarding as onboarding_module
from app.integrations import omnisub as omnisub_module
from app.integrations import plex as plex_module
from app.integrations import plex_discover as plex_discover_module
from app.integrations import tautulli as tautulli_module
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
        self.calls.append({"method": method, "url": url, "timeout": kwargs.get("timeout")})
        req = httpx.Request(method, url)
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

    monkeypatch.setattr(tautulli_module, "get_http_client", fake_tautulli_client)

    tautulli_client = TautulliClient()
    tautulli_client.base_url = "http://tautulli.local:8181"
    assert await tautulli_client._try_discover_http_root() is True
    assert len(tautulli_stub.calls) == 1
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


async def test_onboarding_uses_shared_client_maintenance_and_breaker(monkeypatch):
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
    monkeypatch.setattr(onboarding_module, "get_http_client", fake_get_client)
    monkeypatch.setattr(onboarding_module.httpx, "AsyncClient", forbid_async_client)
    monkeypatch.setattr(base_module.asyncio, "sleep", _no_sleep)
    monkeypatch.setattr(settings, "plex_token", "test-plex-tok")
    monkeypatch.setattr(settings, "plex_machine_id", "machine-123")
    # Edge case: plex.base_url may be unset when only plex_token & plex_machine_id are configured.
    monkeypatch.setattr(plex_module.plex, "base_url", None)
    plex_module.plex.breaker.reset()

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

        # 2. Normal library read uses build_timeout(15.0) through plex._send().
        libs = await onboarding_module.get_plex_libraries()
        assert len(libs) == 1 and libs[0]["id"] == 10
        assert len(stub.calls) == 1
        assert isinstance(stub.calls[0]["timeout"], httpx.Timeout)
        assert stub.calls[0]["timeout"].read == 15.0
        assert stub.calls[0]["timeout"].connect == DEFAULT_CONNECT_TIMEOUT

        # 3. Invite uses build_timeout(20.0) and _lookup_shared_user reuses shared client with build_timeout(15.0).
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

        # 4. Invite ReadTimeout does not retry (connect_only_retries=True).
        stub.calls.clear()
        plex_module.plex.breaker.reset()
        stub.handler = lambda req, _n: (_ for _ in ()).throw(
            httpx.ReadTimeout("slow invite", request=req)
        )
        with pytest.raises(IntegrationError):
            await onboarding_module.invite_plex_user("alice", library_section_ids=[10])
        assert len(stub.calls) == 1

        # 5. Open Plex circuit breaker blocks both onboarding calls without HTTP traffic.
        stub.calls.clear()
        for _ in range(plex_module.plex.breaker.threshold):
            plex_module.plex.breaker.record_failure()
        with pytest.raises(IntegrationError, match="circuit breaker open"):
            await onboarding_module.get_plex_libraries()
        with pytest.raises(IntegrationError, match="circuit breaker open"):
            await onboarding_module.invite_plex_user("alice", library_section_ids=[10])
        assert stub.calls == []
    finally:
        plex_module.plex.breaker.reset()
