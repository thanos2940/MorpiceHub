"""Unit tests for shared per-client CircuitBreaker, ServiceClient, and OmnisubClient."""

from __future__ import annotations

import asyncio

import httpx
import pytest
import respx

from app.agent.gemini import CircuitBreaker as GeminiCircuitBreaker
from app.agent.gemini import breaker as gemini_breaker
from app.config import settings
from app.integrations.base import (
    CircuitBreaker,
    CircuitBreakerOpenError,
    IntegrationError,
    ServiceClient,
    _build_public_message,
)
from app.integrations.omnisub import (
    OmnisubCircuitBreakerOpenError,
    OmnisubClient,
    OmnisubError,
)
from app.integrations.qbittorrent import AUTH_FAILURE_THRESHOLD, QBittorrentClient


class DummyService(ServiceClient):
    name = "dummy"

    def __init__(self, base_url: str = "http://dummy.lan", timeout: float = 10.0):
        super().__init__(base_url, timeout=timeout)

    async def healthcheck(self):
        return await self.get("/health")


class OtherService(ServiceClient):
    name = "other"

    def __init__(self, base_url: str = "http://other.lan", timeout: float = 10.0):
        super().__init__(base_url, timeout=timeout)

    async def healthcheck(self):
        return await self.get("/health")


def test_config_defaults_and_reexport():
    assert GeminiCircuitBreaker is CircuitBreaker
    assert settings.lan_circuit_breaker_threshold == 3
    assert settings.lan_circuit_breaker_cooldown == 60
    assert settings.circuit_breaker_threshold == 5
    assert settings.circuit_breaker_cooldown == 300
    assert gemini_breaker.threshold == 5
    assert gemini_breaker.cooldown == 300


def test_circuit_breaker_state_transitions_and_single_probe():
    cb = CircuitBreaker(threshold=2, cooldown=60, name="test")
    assert cb.state == "closed"
    assert cb.is_open is False

    # First failure stays closed.
    assert cb.try_acquire() == (True, False)
    cb.record_failure()
    assert cb.state == "closed"
    assert cb.failures == 1

    # Second failure opens the breaker.
    assert cb.try_acquire() == (True, False)
    cb.record_failure()
    assert cb.state == "open"
    assert cb.is_open is True
    assert cb.try_acquire() == (False, False)

    # Simulate cooldown expiry -> single half-open probe allowed.
    cb.opened_at = (cb.opened_at or 0.0) - 61.0
    assert cb.is_open is False
    assert cb.try_acquire() == (True, True)
    assert cb.state == "half_open"
    assert cb.is_open is True

    # Concurrent caller while probe is in flight is rejected.
    assert cb.try_acquire() == (False, False)

    # Probe failure immediately re-opens the breaker.
    cb.record_failure()
    assert cb.state == "open"
    assert cb.is_open is True
    assert cb.retry_after() > 0

    # Expire cooldown again -> probe succeeds -> breaker closes and resets failures.
    cb.opened_at = (cb.opened_at or 0.0) - 61.0
    assert cb.try_acquire() == (True, True)
    cb.record_success()
    assert cb.state == "closed"
    assert cb.is_open is False
    assert cb.failures == 0
    assert cb.opened_at is None


def test_circuit_breaker_cancel_probe_releases_slot():
    cb = CircuitBreaker(threshold=1, cooldown=60, name="test")
    cb.record_failure()
    cb.opened_at = (cb.opened_at or 0.0) - 61.0

    assert cb.try_acquire() == (True, True)
    assert cb.state == "half_open"
    assert cb.try_acquire() == (False, False)

    cb.cancel_probe()
    assert cb.state == "open"
    assert cb.try_acquire() == (True, True)


def test_circuit_breaker_retry_after_half_open_floor_and_closed_zero():
    cb = CircuitBreaker(threshold=1, cooldown=60, name="test")
    assert cb.state == "closed"
    assert cb.retry_after() == 0

    cb.record_failure()
    assert cb.state == "open"
    assert cb.retry_after() > 0

    # Expire cooldown and enter half_open probe -> concurrent rejections get positive backoff floor.
    cb.opened_at = (cb.opened_at or 0.0) - 61.0
    assert cb.try_acquire() == (True, True)
    assert cb.state == "half_open"
    assert cb.try_acquire() == (False, False)
    assert cb.retry_after() == 5

    # Small cooldown caps the floor to cooldown (with minimum of 1s).
    cb_short = CircuitBreaker(threshold=1, cooldown=3, name="short")
    cb_short.record_failure()
    cb_short.opened_at = (cb_short.opened_at or 0.0) - 4.0
    assert cb_short.try_acquire() == (True, True)
    assert cb_short.retry_after() == 3

    cb_zero = CircuitBreaker(threshold=1, cooldown=0, name="zero")
    cb_zero.record_failure()
    assert cb_zero.try_acquire() == (True, True)
    assert cb_zero.retry_after() == 1

    # When opened_at is None or breaker is closed, retry_after() returns 0.
    cb.opened_at = None
    assert cb.retry_after() == 0
    cb.record_success()
    assert cb.state == "closed"
    assert cb.retry_after() == 0


@respx.mock
async def test_service_client_trips_on_5xx_and_fails_fast():
    svc = DummyService()
    route = respx.get("http://dummy.lan/items").mock(
        return_value=httpx.Response(503, text="unavailable")
    )

    for _ in range(3):
        with pytest.raises(IntegrationError) as exc_info:
            await svc.get("/items")
        assert exc_info.value.status_code == 503

    assert svc.breaker.state == "open"
    assert route.call_count == 3

    # Subsequent call fails fast without hitting HTTP.
    with pytest.raises(IntegrationError, match="circuit breaker open"):
        await svc.get("/items")
    assert route.call_count == 3


@respx.mock
async def test_service_client_trips_on_transport_errors_and_isolates_clients(monkeypatch):
    monkeypatch.setattr(asyncio, "sleep", _instant_sleep)
    svc_a = DummyService()
    svc_b = OtherService()

    route_a = respx.get("http://dummy.lan/items").mock(
        side_effect=httpx.ConnectError("refused")
    )
    route_b = respx.get("http://other.lan/items").mock(
        return_value=httpx.Response(200, json={"ok": True})
    )

    for _ in range(3):
        with pytest.raises(IntegrationError):
            await svc_a.get("/items")

    assert svc_a.breaker.state == "open"
    assert route_a.call_count == 6  # 3 calls x 2 attempts (safe-read retry budget)

    # svc_a fails fast without touching network.
    with pytest.raises(IntegrationError, match="circuit breaker open"):
        await svc_a.get("/items")
    assert route_a.call_count == 6

    # svc_b remains completely unaffected.
    assert await svc_b.get("/items") == {"ok": True}
    assert svc_b.breaker.state == "closed"
    assert route_b.call_count == 1


@respx.mock
async def test_service_client_does_not_trip_on_4xx_or_qbit_403():
    svc = DummyService()
    route = respx.get("http://dummy.lan/missing").mock(
        return_value=httpx.Response(404, text="not found")
    )

    for _ in range(5):
        with pytest.raises(IntegrationError) as exc_info:
            await svc.get("/missing")
        assert exc_info.value.status_code == 404

    assert svc.breaker.state == "closed"
    assert svc.breaker.failures == 0
    assert route.call_count == 5

    # qBittorrent 403 auth errors must also never trip its breaker.
    qbit = QBittorrentClient(
        base_url="http://qbit.lan", username="admin", password="wrong"
    )
    login_route = respx.post("http://qbit.lan/api/v2/auth/login").mock(
        return_value=httpx.Response(403, text="Fails.")
    )
    for _ in range(5):
        with pytest.raises(IntegrationError) as exc_info:
            await qbit._login()
        assert exc_info.value.status_code == 403

    assert qbit.breaker.state == "closed"
    assert qbit.breaker.failures == 0
    assert login_route.call_count == AUTH_FAILURE_THRESHOLD


@respx.mock
async def test_service_client_connect_timeout_bounded(monkeypatch):
    captured_timeouts: list[httpx.Timeout] = []

    class FakeClient:
        async def request(self, method, url, **kwargs):
            captured_timeouts.append(kwargs["timeout"])
            return httpx.Response(200, json={"ok": True})

    async def fake_get_http_client():
        return FakeClient()

    monkeypatch.setattr("app.integrations.base.get_http_client", fake_get_http_client)

    svc_default = DummyService(timeout=10.0)
    await svc_default.get("/ok")
    assert isinstance(captured_timeouts[-1], httpx.Timeout)
    assert captured_timeouts[-1].connect == 3.0
    assert captured_timeouts[-1].read == 10.0

    svc_short = DummyService(timeout=2.0)
    await svc_short.get("/ok")
    assert isinstance(captured_timeouts[-1], httpx.Timeout)
    assert captured_timeouts[-1].connect == 2.0
    assert captured_timeouts[-1].read == 2.0


@respx.mock
async def test_service_client_half_open_single_attempt_and_ping_recovery(monkeypatch):
    monkeypatch.setattr(asyncio, "sleep", _instant_sleep)
    svc = DummyService()
    svc.breaker.threshold = 1
    svc.breaker.cooldown = 60

    route = respx.get("http://dummy.lan/health").mock(
        side_effect=httpx.ConnectError("down")
    )

    # First call fails (2 attempts while closed) -> trips breaker.
    assert await svc.ping() is False
    assert svc.breaker.state == "open"
    assert route.call_count == 2

    # Expire cooldown -> half-open probe makes only 1 attempt (no retries) and re-opens.
    svc.breaker.opened_at = (svc.breaker.opened_at or 0.0) - 61.0
    assert await svc.ping() is False
    assert route.call_count == 3  # single probe attempt, not +2
    assert svc.breaker.state == "open"

    # Service comes back online; expire cooldown -> ping() probes and closes breaker.
    route.mock(return_value=httpx.Response(200, json={"status": "ok"}))
    svc.breaker.opened_at = (svc.breaker.opened_at or 0.0) - 61.0
    assert await svc.ping() is True
    assert svc.breaker.state == "closed"
    assert svc.breaker.failures == 0


async def test_service_client_concurrent_half_open_single_probe(monkeypatch):
    svc = DummyService()
    svc.breaker.threshold = 1
    svc.breaker.cooldown = 60
    svc.breaker.record_failure()
    svc.breaker.opened_at = (svc.breaker.opened_at or 0.0) - 61.0

    probe_started = asyncio.Event()
    release_probe = asyncio.Event()
    http_calls = 0

    class FakeClient:
        async def request(self, method, url, **kwargs):
            nonlocal http_calls
            http_calls += 1
            probe_started.set()
            await release_probe.wait()
            return httpx.Response(200, json={"ok": True})

    async def fake_get_http_client():
        return FakeClient()

    monkeypatch.setattr("app.integrations.base.get_http_client", fake_get_http_client)

    task1 = asyncio.create_task(svc.get("/probe"))
    await probe_started.wait()
    assert svc.breaker.state == "half_open"

    # Concurrent caller must fail fast while probe is in flight.
    with pytest.raises(IntegrationError, match="circuit breaker open"):
        await svc.get("/concurrent")
    assert http_calls == 1

    release_probe.set()
    assert await task1 == {"ok": True}
    assert svc.breaker.state == "closed"


@respx.mock
async def test_omnisub_client_circuit_breaker_and_4xx_and_retry_rules(monkeypatch):
    monkeypatch.setattr(asyncio, "sleep", _instant_sleep)
    client = OmnisubClient()
    client.base_url = "http://omnisub.lan"
    client.api_key = "secret"

    # 4xx business errors (e.g. not_in_library) must NOT trip the breaker.
    lookup_route = respx.post("http://omnisub.lan/api/on-demand/subtitles/lookup").mock(
        return_value=httpx.Response(
            404, json={"code": "not_in_library", "detail": "Not found"}
        )
    )
    for _ in range(5):
        with pytest.raises(OmnisubError) as exc_info:
            await client.lookup({"tmdb_id": 123})
        assert exc_info.value.code == "not_in_library"
    assert client.breaker.state == "closed"
    assert client.breaker.failures == 0
    assert lookup_route.call_count == 5

    # ReadTimeout is NOT retried (non-idempotent rule), but counts toward breaker.
    create_route = respx.post("http://omnisub.lan/api/on-demand/subtitles").mock(
        side_effect=httpx.ReadTimeout("slow")
    )
    with pytest.raises(OmnisubError) as exc_info:
        await client.request_subtitles({"tmdb_id": 123})
    assert exc_info.value.code == "unreachable"
    assert create_route.call_count == 1
    assert client.breaker.failures == 1

    # ConnectError IS retried 3 times while closed, and 5xx also trips breaker.
    status_route = respx.get("http://omnisub.lan/api/on-demand/status").mock(
        side_effect=httpx.ConnectError("refused")
    )
    with pytest.raises(OmnisubError) as exc_info:
        await client.capabilities()
    assert exc_info.value.code == "unreachable"
    assert status_route.call_count == 3
    assert client.breaker.failures == 2

    status_route.mock(return_value=httpx.Response(502, text="bad gateway"))
    with pytest.raises(OmnisubError) as exc_info:
        await client.capabilities()
    assert exc_info.value.status_code == 502
    assert client.breaker.state == "open"

    # While open, Omnisub raises OmnisubError("unreachable") without HTTP I/O.
    calls_before = status_route.call_count
    with pytest.raises(OmnisubError) as exc_info:
        await client.capabilities()
    assert exc_info.value.code == "unreachable"
    assert status_route.call_count == calls_before

    # Expire cooldown -> half-open probe uses 1 attempt on ConnectError and re-opens.
    status_route.mock(side_effect=httpx.ConnectError("still down"))
    client.breaker.opened_at = (client.breaker.opened_at or 0.0) - 61.0
    calls_before = status_route.call_count
    with pytest.raises(OmnisubError) as exc_info:
        await client.capabilities()
    assert exc_info.value.code == "unreachable"
    assert status_route.call_count == calls_before + 1
    assert client.breaker.state == "open"

    # Expire cooldown -> probe succeeds -> breaker closes.
    status_route.mock(return_value=httpx.Response(200, json={"ready": True}))
    client.breaker.opened_at = (client.breaker.opened_at or 0.0) - 61.0
    assert await client.capabilities() == {"ready": True}
    assert client.breaker.state == "closed"
    assert client.breaker.failures == 0


async def _instant_sleep(_seconds: float) -> None:
    return None


@respx.mock
async def test_circuit_breaker_snapshot_and_probe_telemetry(monkeypatch):
    monkeypatch.setattr(asyncio, "sleep", _instant_sleep)

    # Unconfigured client still exposes closed breaker telemetry.
    unconfigured = DummyService(base_url="")
    res_unconf = await unconfigured.probe()
    assert res_unconf["configured"] is False
    assert res_unconf["circuit_breaker"] == {
        "state": "closed",
        "failures": 0,
        "threshold": settings.lan_circuit_breaker_threshold,
        "retry_after_seconds": 0,
    }

    svc = DummyService()
    svc.breaker.threshold = 2
    svc.breaker.cooldown = 60

    route = respx.get("http://dummy.lan/health").mock(
        return_value=httpx.Response(503, text="upstream down")
    )

    # First failure keeps breaker closed with 1 failure.
    r1 = await svc.probe()
    assert r1["reachable"] is False
    assert r1["circuit_breaker"]["state"] == "closed"
    assert r1["circuit_breaker"]["failures"] == 1
    assert r1["circuit_breaker"]["threshold"] == 2
    assert r1["circuit_breaker"]["retry_after_seconds"] == 0

    # Second failure opens breaker and reports positive cooldown.
    r2 = await svc.probe()
    assert r2["reachable"] is False
    assert r2["circuit_breaker"]["state"] == "open"
    assert r2["circuit_breaker"]["failures"] == 2
    assert r2["circuit_breaker"]["threshold"] == 2
    assert r2["circuit_breaker"]["retry_after_seconds"] > 0

    # Maintenance mode still reports current breaker snapshot.
    monkeypatch.setattr("app.integrations.base.is_service_in_maintenance", lambda name: name == "dummy")
    r_maint = await svc.probe()
    assert r_maint["maintenance"] is True
    assert r_maint["circuit_breaker"]["state"] == "open"
    assert r_maint["circuit_breaker"]["failures"] == 2

    # Recovering via probe closes breaker and resets snapshot.
    monkeypatch.setattr("app.integrations.base.is_service_in_maintenance", lambda _name: False)
    svc.breaker.reset()
    route.mock(return_value=httpx.Response(200, json={"ok": True}))
    r_ok = await svc.probe()
    assert r_ok["reachable"] is True
    assert r_ok["circuit_breaker"] == {
        "state": "closed",
        "failures": 0,
        "threshold": 2,
        "retry_after_seconds": 0,
    }


def test_breaker_open_public_messages_for_service_client_and_omnisub():
    svc = DummyService()
    err_with_retry = svc._breaker_open_error(42)
    assert isinstance(err_with_retry, CircuitBreakerOpenError)
    assert isinstance(err_with_retry, IntegrationError)
    assert "circuit breaker open" in str(err_with_retry)
    assert err_with_retry.public_message == "[dummy] temporarily unavailable (retry in 42s)"
    assert err_with_retry.public_message != "[dummy] request failed"

    err_zero = svc._breaker_open_error(0)
    assert err_zero.public_message == "[dummy] temporarily unavailable; please retry shortly"

    omni = OmnisubClient()
    omni_err = omni._breaker_open_error(35)
    assert isinstance(omni_err, OmnisubCircuitBreakerOpenError)
    assert isinstance(omni_err, OmnisubError)
    assert isinstance(omni_err, CircuitBreakerOpenError)
    assert omni_err.retry_after == 35
    assert omni_err.code == "unreachable"
    assert "circuit breaker open" in str(omni_err)
    assert omni_err.public_message == "[omnisub] temporarily unavailable (retry in 35s)"

    omni_err_zero = omni._breaker_open_error(0)
    assert isinstance(omni_err_zero, OmnisubCircuitBreakerOpenError)
    assert omni_err_zero.retry_after == 0
    assert omni_err_zero.public_message == "[omnisub] temporarily unavailable; please retry shortly"

    # Generic IntegrationError with circuit breaker message also formats safely without leaking details.
    msg = _build_public_message(
        "radarr",
        "circuit breaker open (retry in 18s) http://secret.internal/api?apikey=123",
        None,
    )
    assert msg == "[radarr] temporarily unavailable (retry in 18s)"
    assert "secret.internal" not in msg
    assert "123" not in msg


@respx.mock
async def test_send_record_read_timeout_failure_false_isolates_read_timeouts(monkeypatch):
    monkeypatch.setattr(asyncio, "sleep", _instant_sleep)
    svc = DummyService()
    route = respx.get("http://dummy.lan/slow").mock(
        side_effect=httpx.ReadTimeout("slow archive")
    )

    # Repeated ReadTimeouts with record_read_timeout_failure=False and connect_only_retries=True
    # make only 1 attempt per call and never increment breaker failures or open the breaker.
    for _ in range(4):
        with pytest.raises(httpx.ReadTimeout):
            await svc._send(
                "GET",
                "http://dummy.lan/slow",
                connect_only_retries=True,
                record_read_timeout_failure=False,
            )

    assert route.call_count == 4
    assert svc.breaker.failures == 0
    assert svc.breaker.state == "closed"

    # ConnectTimeout, ConnectError, and HTTP 500 still record failures and trip the breaker.
    route.mock(side_effect=httpx.ConnectTimeout("connect timed out"))
    with pytest.raises(httpx.ConnectTimeout):
        await svc._send(
            "GET",
            "http://dummy.lan/slow",
            connect_only_retries=True,
            record_read_timeout_failure=False,
        )
    assert svc.breaker.failures == 1
    assert svc.breaker.state == "closed"

    route.mock(side_effect=httpx.ConnectError("refused"))
    with pytest.raises(httpx.ConnectError):
        await svc._send(
            "GET",
            "http://dummy.lan/slow",
            connect_only_retries=True,
            record_read_timeout_failure=False,
        )
    assert svc.breaker.failures == 2
    assert svc.breaker.state == "closed"

    route.mock(return_value=httpx.Response(500, text="server error"))
    resp = await svc._send(
        "GET",
        "http://dummy.lan/slow",
        connect_only_retries=True,
        record_read_timeout_failure=False,
    )
    assert resp.status_code == 500
    assert svc.breaker.failures == 3
    assert svc.breaker.state == "open"


@respx.mock
async def test_send_record_read_timeout_failure_false_cancels_half_open_probe():
    svc = DummyService()
    svc.breaker.threshold = 1
    svc.breaker.cooldown = 60
    svc.breaker.record_failure()
    expired_opened_at = (svc.breaker.opened_at or 0.0) - 61.0
    svc.breaker.opened_at = expired_opened_at
    failures_before = svc.breaker.failures

    route = respx.get("http://dummy.lan/slow").mock(
        side_effect=httpx.ReadTimeout("still slow")
    )

    with pytest.raises(httpx.ReadTimeout):
        await svc._send(
            "GET",
            "http://dummy.lan/slow",
            connect_only_retries=True,
            record_read_timeout_failure=False,
        )

    # Probe exited without recording a failure -> cancel_probe() returned state to open
    # without extending opened_at cooldown or incrementing failures.
    assert route.call_count == 1
    assert svc.breaker.state == "open"
    assert svc.breaker.failures == failures_before
    assert svc.breaker.opened_at == expired_opened_at

    # Because cooldown was not extended, a subsequent probe can immediately run and close it.
    route.mock(return_value=httpx.Response(200, json={"ok": True}))
    resp = await svc._send("GET", "http://dummy.lan/slow")
    assert resp.status_code == 200
    assert svc.breaker.state == "closed"
    assert svc.breaker.failures == 0


@respx.mock
async def test_send_default_records_read_timeout_failure(monkeypatch):
    monkeypatch.setattr(asyncio, "sleep", _instant_sleep)
    svc = DummyService()
    route = respx.get("http://dummy.lan/default").mock(
        side_effect=httpx.ReadTimeout("timed out")
    )

    for _ in range(3):
        with pytest.raises(httpx.ReadTimeout):
            await svc._send("GET", "http://dummy.lan/default")

    assert route.call_count == 6  # 3 calls x 2 safe GET attempts
    assert svc.breaker.failures == 3
    assert svc.breaker.state == "open"


@respx.mock
async def test_service_client_probe_open_breaker_classification_and_half_open_recovery():
    svc = DummyService()
    svc.breaker.threshold = 1
    svc.breaker.cooldown = 60

    route = respx.get("http://dummy.lan/health").mock(
        return_value=httpx.Response(503, text="upstream down")
    )

    # First probe hits upstream and trips the breaker.
    first = await svc.probe()
    assert first["reachable"] is False
    assert first["error_code"] == "http_error"
    assert first["status_code"] == 503
    assert svc.breaker.state == "open"
    assert route.call_count == 1

    # Second probe while breaker is open classifies as circuit_breaker_open without hitting HTTP.
    while_open = await svc.probe()
    assert route.call_count == 1
    assert while_open["configured"] is True
    assert while_open["reachable"] is False
    assert while_open["maintenance"] is False
    assert while_open["error_code"] == "circuit_breaker_open"
    assert while_open["status_code"] is None
    assert while_open["latency_ms"] is None
    assert while_open["error"] is not None
    assert "circuit breaker open" in while_open["error"].lower()
    assert while_open["circuit_breaker"]["state"] == "open"

    # Once cooldown expires, probe executes a half-open healthcheck and recovers on success.
    svc.breaker.opened_at = (svc.breaker.opened_at or 0.0) - 61.0
    route.mock(return_value=httpx.Response(200, json={"ok": True}))
    recovered = await svc.probe()
    assert route.call_count == 2
    assert recovered["reachable"] is True
    assert recovered["error_code"] is None
    assert recovered["status_code"] == 200
    assert isinstance(recovered["latency_ms"], int)
    assert recovered["circuit_breaker"]["state"] == "closed"


@respx.mock
async def test_omnisub_probe_open_breaker_suppresses_false_503_and_recovers(monkeypatch):
    client = OmnisubClient()
    monkeypatch.setattr(client, "base_url", "http://omnisub.lan:9000")
    monkeypatch.setattr(client, "api_key", "secret-omni-key")
    client.breaker.threshold = 1
    client.breaker.cooldown = 60

    route = respx.get("http://omnisub.lan:9000/api/on-demand/status").mock(
        return_value=httpx.Response(502, json={"detail": "bad gateway"})
    )

    # Trip breaker via live probe.
    first = await client.probe()
    assert first["reachable"] is False
    assert first["error_code"] == "http_error"
    assert first["status_code"] == 502
    assert client.breaker.state == "open"
    assert route.call_count == 1

    # Open-breaker probe must NOT report status_code=503 even though OmnisubCircuitBreakerOpenError has status_code=503.
    while_open = await client.probe()
    assert route.call_count == 1
    assert while_open["configured"] is True
    assert while_open["reachable"] is False
    assert while_open["maintenance"] is False
    assert while_open["error_code"] == "circuit_breaker_open"
    assert while_open["status_code"] is None
    assert while_open["latency_ms"] is None
    assert while_open["error"] is not None
    assert "secret-omni-key" not in while_open["error"]
    assert while_open["circuit_breaker"]["state"] == "open"

    # Subtitle exception contract remains unchanged.
    err = OmnisubCircuitBreakerOpenError(15)
    assert err.status_code == 503

    # After cooldown expires, probe runs half-open and recovers.
    client.breaker.opened_at = (client.breaker.opened_at or 0.0) - 61.0
    route.mock(return_value=httpx.Response(200, json={"ok": True}))
    recovered = await client.probe()
    assert route.call_count == 2
    assert recovered["reachable"] is True
    assert recovered["error_code"] is None
    assert recovered["status_code"] == 200
    assert recovered["circuit_breaker"]["state"] == "closed"



