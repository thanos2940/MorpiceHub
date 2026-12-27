"""Unit tests for integration client error, config, and concurrency hardening."""

from __future__ import annotations

import asyncio
from typing import Any

import httpx
import pytest

from app.integrations.base import (
    CircuitBreakerOpenError,
    IntegrationError,
    NotConfigured,
    ServiceClient,
    ServiceMaintenanceError,
    async_ttl_cache,
    scoped_request_deadline,
    set_service_maintenance,
)
from app.integrations.discord import DiscordClient
from app.integrations.maintainerr import MaintainerrClient
from app.integrations.plex import PlexClient
from app.integrations.pulsarr import PulsarrClient
from app.integrations.tautulli import TautulliClient
from app.models import Role, User


# ---------------------------------------------------------------------------
# DiscordClient
# ---------------------------------------------------------------------------


async def test_discord_healthcheck_raises_on_4xx_and_ping_returns_false(monkeypatch):
    client = DiscordClient()
    client.webhook_url = "https://discord.com/api/webhooks/123/broken"

    async def fake_send(method: str, url: str, **kwargs: Any) -> httpx.Response:
        assert method == "GET"
        assert url == client.webhook_url
        return httpx.Response(404, text="Unknown Webhook")

    monkeypatch.setattr(client, "_send", fake_send)

    with pytest.raises(IntegrationError) as exc_info:
        await client.healthcheck()
    assert exc_info.value.service == "discord"
    assert exc_info.value.status_code == 404

    assert await client.ping() is False


async def test_discord_healthcheck_succeeds_on_200(monkeypatch):
    client = DiscordClient()
    client.webhook_url = "https://discord.com/api/webhooks/123/ok"

    async def fake_send(method: str, url: str, **kwargs: Any) -> httpx.Response:
        return httpx.Response(200, json={"id": "123"})

    monkeypatch.setattr(client, "_send", fake_send)

    resp = await client.healthcheck()
    assert resp.status_code == 200
    assert await client.ping() is True


@pytest.mark.parametrize(
    "exc_factory",
    [
        lambda: httpx.ConnectError("connection refused"),
        lambda: httpx.ReadTimeout("timed out"),
    ],
)
async def test_discord_wraps_transport_and_timeout_errors(monkeypatch, exc_factory):
    client = DiscordClient()
    client.webhook_url = "https://discord.com/api/webhooks/123/token"

    async def fake_send(method: str, url: str, **kwargs: Any) -> httpx.Response:
        raise exc_factory()

    monkeypatch.setattr(client, "_send", fake_send)

    with pytest.raises(IntegrationError) as hc_exc:
        await client.healthcheck()
    assert hc_exc.value.service == "discord"

    with pytest.raises(IntegrationError) as esc_exc:
        await client.send_escalation(username="nikos", summary="Buffering on 4K")
    assert esc_exc.value.service == "discord"

    with pytest.raises(IntegrationError) as wd_exc:
        await client.send_watchdog_alert(title="Disk low", description="Only 5 GB left")
    assert wd_exc.value.service == "discord"


async def test_discord_send_methods_include_status_code_on_error(monkeypatch):
    client = DiscordClient()
    client.webhook_url = "https://discord.com/api/webhooks/123/token"

    async def fake_send(method: str, url: str, **kwargs: Any) -> httpx.Response:
        return httpx.Response(429, text="rate limited")

    monkeypatch.setattr(client, "_send", fake_send)

    with pytest.raises(IntegrationError) as esc_exc:
        await client.send_escalation(username="nikos", summary="Help")
    assert esc_exc.value.status_code == 429

    with pytest.raises(IntegrationError) as wd_exc:
        await client.send_watchdog_alert(title="Alert", description="Down")
    assert wd_exc.value.status_code == 429


async def test_discord_unconfigured_raises_integration_error():
    client = DiscordClient()
    client.webhook_url = None

    with pytest.raises(NotConfigured):
        await client.healthcheck()
    with pytest.raises(NotConfigured):
        await client.send_escalation(username="nikos", summary="Help")
    with pytest.raises(NotConfigured):
        await client.send_watchdog_alert(title="Alert", description="Down")


async def test_discord_maintenance_enforced_across_methods(monkeypatch):
    client = DiscordClient()
    client.webhook_url = "https://discord.com/api/webhooks/123/token"

    async def fail_if_called(method: str, url: str, **kwargs: Any) -> httpx.Response:
        pytest.fail("_send should not be called while discord is in maintenance")

    monkeypatch.setattr(client, "_send", fail_if_called)

    set_service_maintenance("discord", True)
    try:
        with pytest.raises(ServiceMaintenanceError) as hc_exc:
            await client.healthcheck()
        assert hc_exc.value.service == "discord"

        with pytest.raises(ServiceMaintenanceError) as esc_exc:
            await client.send_escalation(username="nikos", summary="Help")
        assert esc_exc.value.service == "discord"

        with pytest.raises(ServiceMaintenanceError) as wd_exc:
            await client.send_watchdog_alert(title="Alert", description="Down")
        assert wd_exc.value.service == "discord"
    finally:
        set_service_maintenance("discord", False)


async def test_discord_empty_read_timeout_classified_as_timed_out(monkeypatch):
    client = DiscordClient()
    client.webhook_url = "https://discord.com/api/webhooks/123/token"

    async def raise_empty_timeout(method: str, url: str, **kwargs: Any) -> httpx.Response:
        raise httpx.ReadTimeout("")

    monkeypatch.setattr(client, "_send", raise_empty_timeout)

    for call in (
        lambda: client.healthcheck(),
        lambda: client.send_escalation(username="nikos", summary="Buffering"),
        lambda: client.send_watchdog_alert(title="Disk low", description="Only 5 GB left"),
    ):
        with pytest.raises(IntegrationError) as exc_info:
            await call()
        assert exc_info.value.service == "discord"
        assert exc_info.value.public_message == "[discord] timed out"
        assert str(exc_info.value) == "[discord] timed out"

    async def raise_connect_error(method: str, url: str, **kwargs: Any) -> httpx.Response:
        raise httpx.ConnectError("connection refused")

    monkeypatch.setattr(client, "_send", raise_connect_error)

    with pytest.raises(IntegrationError) as conn_exc:
        await client.healthcheck()
    assert conn_exc.value.public_message == "[discord] unreachable"


async def test_discord_http_error_sanitizes_html_and_omits_trailing_colon(monkeypatch):
    client = DiscordClient()
    client.webhook_url = "https://discord.com/api/webhooks/123/token"

    html_body = (
        f"<html><head><style>{'body{color:red}' * 25}</style></head>"
        "<body><h1>502 Bad Gateway</h1><p>Cloudflare edge error</p></body></html>"
    )
    responses = [
        httpx.Response(502, text=html_body),
        httpx.Response(502, text=""),
        httpx.Response(503, text="<html><body>   </body></html>"),
    ]

    async def fake_send(method: str, url: str, **kwargs: Any) -> httpx.Response:
        return responses.pop(0)

    monkeypatch.setattr(client, "_send", fake_send)

    with pytest.raises(IntegrationError) as html_exc:
        await client.healthcheck()
    assert html_exc.value.status_code == 502
    assert html_exc.value.public_message == "[discord] HTTP 502"
    assert "502 Bad Gateway" in str(html_exc.value)
    assert "Cloudflare edge error" in str(html_exc.value)
    assert "<" not in str(html_exc.value)

    with pytest.raises(IntegrationError) as empty_exc:
        await client.send_watchdog_alert(title="Alert", description="Down")
    assert empty_exc.value.status_code == 502
    assert str(empty_exc.value) == "[discord] HTTP 502"

    with pytest.raises(IntegrationError) as markup_only_exc:
        await client.send_escalation(username="nikos", summary="Help")
    assert markup_only_exc.value.status_code == 503
    assert str(markup_only_exc.value) == "[discord] HTTP 503"


# ---------------------------------------------------------------------------
# MaintainerrClient
# ---------------------------------------------------------------------------


async def test_maintainerr_get_leaving_soon_caps_plex_metadata_concurrency(monkeypatch):
    from app.integrations import maintainerr as maintainerr_mod

    client = MaintainerrClient()
    client.base_url = "http://maintainerr:6246"

    media_items = [
        {
            "mediaServerId": str(1000 + i),
            "tmdbId": 5000 + i,
            "addDate": "2026-12-10T00:00:00Z",
            "image_path": f"/poster{i}.jpg",
        }
        for i in range(20)
    ]

    async def fake_get(path: str, **kwargs: Any) -> Any:
        assert path == "/api/collections"
        return [
            {
                "id": 1,
                "title": "Leaving Soon",
                "isActive": True,
                "deleteAfterDays": 30,
                "type": 1,
                "media": media_items,
            }
        ]

    monkeypatch.setattr(client, "get", fake_get)

    in_flight = 0
    max_in_flight = 0

    class FakePlex:
        configured = True

        def build_plex_web_url(self, rating_key: str) -> str:
            return f"https://app.plex.tv/item/{rating_key}"

        async def get_metadata(self, rating_key: str) -> dict | None:
            nonlocal in_flight, max_in_flight
            in_flight += 1
            max_in_flight = max(max_in_flight, in_flight)
            try:
                await asyncio.sleep(0.02)
                if rating_key == "1005":
                    raise RuntimeError("transient plex lookup failure")
                return {
                    "title": f"Movie {rating_key}",
                    "year": 2024,
                    "media_type": "movie",
                }
            finally:
                in_flight -= 1

    monkeypatch.setattr(maintainerr_mod, "plex", FakePlex())

    items = await client.get_leaving_soon()

    assert len(items) == 20
    assert 1 < max_in_flight <= 8

    by_id = {item["media_server_id"]: item for item in items}
    assert by_id["1000"]["title"] == "Movie 1000"
    assert by_id["1000"]["year"] == 2024
    # Failed lookup falls back to Plex #<id> without aborting other items.
    assert by_id["1005"]["title"] == "Plex #1005"
    assert by_id["1005"]["year"] is None


# ---------------------------------------------------------------------------
# PlexClient
# ---------------------------------------------------------------------------


def test_plex_configured_requires_both_url_and_token():
    client = PlexClient()

    client.base_url = "http://plex:32400"
    client.token = None
    assert client.configured is False

    client.token = ""
    assert client.configured is False

    client.base_url = None
    client.token = "secret-token"
    assert client.configured is False

    client.base_url = "http://plex:32400"
    client.token = "secret-token"
    assert client.configured is True


async def test_plex_healthcheck_and_probe_succeed_with_valid_token(monkeypatch):
    client = PlexClient()
    client.base_url = "http://plex:32400"
    client.token = "valid-plex-token"

    calls: list[tuple[str, str, dict[str, str]]] = []

    async def fake_send(method: str, url: str, **kwargs: Any) -> httpx.Response:
        calls.append((method, url, kwargs.get("headers") or {}))
        return httpx.Response(200, json={"MediaContainer": {"friendlyName": "Morpice"}})

    monkeypatch.setattr(client, "_send", fake_send)

    payload = await client.healthcheck()
    assert payload == {"MediaContainer": {"friendlyName": "Morpice"}}
    assert calls == [
        (
            "GET",
            "http://plex:32400/",
            {"Accept": "application/json", "X-Plex-Token": "valid-plex-token"},
        )
    ]

    result = await client.probe()
    assert result["configured"] is True
    assert result["reachable"] is True
    assert result["status_code"] == 200
    assert result["error"] is None
    assert result["error_code"] is None
    assert await client.ping() is True


async def test_plex_healthcheck_and_probe_fail_with_401_on_invalid_token(monkeypatch):
    client = PlexClient()
    client.base_url = "http://plex:32400"
    client.token = "expired-plex-token"

    async def fake_send(method: str, url: str, **kwargs: Any) -> httpx.Response:
        assert method == "GET"
        assert url == "http://plex:32400/"
        headers = kwargs.get("headers") or {}
        assert headers.get("X-Plex-Token") == "expired-plex-token"
        assert headers.get("Accept") == "application/json"
        return httpx.Response(401, text="Unauthorized")

    monkeypatch.setattr(client, "_send", fake_send)

    with pytest.raises(IntegrationError) as exc_info:
        await client.healthcheck()
    assert exc_info.value.service == "plex"
    assert exc_info.value.status_code == 401

    result = await client.probe()
    assert result["configured"] is True
    assert result["reachable"] is False
    assert result["status_code"] == 401
    assert result["error_code"] == "http_error"
    assert result["circuit_breaker"]["state"] == "closed"
    assert await client.ping() is False


# ---------------------------------------------------------------------------
# TautulliClient
# ---------------------------------------------------------------------------


async def test_tautulli_concurrent_404_root_discovery_relative_redirect(monkeypatch):
    from app.integrations import base as base_mod

    client = TautulliClient()
    client.base_url = "http://tautulli:8181"
    client.api_key = "test-api-key"

    discovery_calls = 0
    api_calls: list[tuple[str, str]] = []
    both_initial_404s_ready = asyncio.Barrier(2)

    async def fake_client_get(
        path: str,
        *,
        params: dict | None = None,
        base_url: str | None = None,
        **kwargs: Any,
    ) -> Any:
        assert path == "/api/v2"
        cmd = (params or {}).get("cmd", "")
        effective_base = base_url if base_url is not None else (client.base_url or "")
        api_calls.append((effective_base, cmd))
        if effective_base == "http://tautulli:8181":
            # Ensure both coroutines observe the initial 404 before either probes.
            await both_initial_404s_ready.wait()
            raise IntegrationError("tautulli", "HTTP 404: Not Found", status_code=404)
        if effective_base == "http://tautulli:8181/tautulli":
            return {"response": {"result": "success", "data": {"cmd": cmd}}}
        raise AssertionError(f"Unexpected base_url: {effective_base}")

    class FakeHttpClient:
        async def request(self, method: str, url: str, **kwargs: Any) -> httpx.Response:
            nonlocal discovery_calls
            assert method == "GET"
            assert url == "http://tautulli:8181"
            assert kwargs.get("follow_redirects") is False
            discovery_calls += 1
            await asyncio.sleep(0.02)
            # Relative Location header — would double-join if probed twice!
            return httpx.Response(302, headers={"location": "tautulli/"})

    async def fake_get_http_client() -> FakeHttpClient:
        return FakeHttpClient()

    monkeypatch.setattr(client, "get", fake_client_get)
    monkeypatch.setattr(base_mod, "get_http_client", fake_get_http_client)

    res1, res2 = await asyncio.gather(
        client.command("get_activity"),
        client.command("get_server_friendly_name"),
    )

    assert res1 == {"cmd": "get_activity"}
    assert res2 == {"cmd": "get_server_friendly_name"}
    assert client.base_url == "http://tautulli:8181/tautulli"
    assert discovery_calls == 1
    assert ("http://tautulli:8181/tautulli", "get_activity") in api_calls
    assert ("http://tautulli:8181/tautulli", "get_server_friendly_name") in api_calls


# ---------------------------------------------------------------------------
# async_ttl_cache / PlexClient / status reason classification
# ---------------------------------------------------------------------------


async def test_async_ttl_cache_cache_none_option():
    no_none_calls = 0

    @async_ttl_cache(ttl=60, cache_none=False)
    async def fetch_skip_none(key: str) -> dict | None:
        nonlocal no_none_calls
        no_none_calls += 1
        if no_none_calls == 1:
            return None
        return {"key": key, "call": no_none_calls}

    assert await fetch_skip_none("a") is None
    assert no_none_calls == 1

    # None was not cached, so the next call executes again and caches the dict.
    second = await fetch_skip_none("a")
    assert second == {"key": "a", "call": 2}
    assert no_none_calls == 2

    third = await fetch_skip_none("a")
    assert third == {"key": "a", "call": 2}
    assert no_none_calls == 2

    # Default cache_none=True preserves existing negative-caching behavior.
    default_calls = 0

    @async_ttl_cache(ttl=60)
    async def fetch_default(key: str) -> dict | None:
        nonlocal default_calls
        default_calls += 1
        return None

    assert await fetch_default("b") is None
    assert await fetch_default("b") is None
    assert default_calls == 1


async def test_async_ttl_cache_creator_cancellation_keeps_waiter_and_caches():
    started = asyncio.Event()
    release = asyncio.Event()
    calls = 0

    @async_ttl_cache(ttl=60)
    async def fetch(key: str) -> dict[str, Any]:
        nonlocal calls
        calls += 1
        started.set()
        await release.wait()
        return {"key": key, "call": calls}

    creator = asyncio.create_task(fetch("shared"))
    await started.wait()
    waiter = asyncio.create_task(fetch("shared"))
    await asyncio.sleep(0)

    creator.cancel()
    with pytest.raises(asyncio.CancelledError):
        await creator

    assert not fetch.cache_has("shared")
    release.set()
    assert await waiter == {"key": "shared", "call": 1}
    assert fetch.cache_has("shared")
    assert await fetch("shared") == {"key": "shared", "call": 1}
    assert calls == 1


async def test_async_ttl_cache_waiter_cancellation_keeps_creator_and_caches():
    started = asyncio.Event()
    release = asyncio.Event()
    calls = 0

    @async_ttl_cache(ttl=60)
    async def fetch(key: str) -> dict[str, Any]:
        nonlocal calls
        calls += 1
        started.set()
        await release.wait()
        return {"key": key, "call": calls}

    creator = asyncio.create_task(fetch("shared"))
    await started.wait()
    waiter = asyncio.create_task(fetch("shared"))
    await asyncio.sleep(0)

    waiter.cancel()
    with pytest.raises(asyncio.CancelledError):
        await waiter

    release.set()
    assert await creator == {"key": "shared", "call": 1}
    assert fetch.cache_has("shared")
    assert calls == 1


async def test_async_ttl_cache_all_waiters_cancelled_cancels_upstream_and_allows_fresh_fetch():
    first_started = asyncio.Event()
    first_cancelled = asyncio.Event()
    allow_first_cleanup = asyncio.Event()
    second_started = asyncio.Event()
    release_second = asyncio.Event()
    calls = 0

    @async_ttl_cache(ttl=60)
    async def fetch(key: str) -> dict[str, Any]:
        nonlocal calls
        calls += 1
        call_num = calls
        if call_num == 1:
            first_started.set()
            try:
                await asyncio.Future()
            except asyncio.CancelledError:
                first_cancelled.set()
                await allow_first_cleanup.wait()
                raise
        second_started.set()
        await release_second.wait()
        return {"key": key, "call": call_num}

    creator = asyncio.create_task(fetch("k"))
    await first_started.wait()
    waiter = asyncio.create_task(fetch("k"))
    await asyncio.sleep(0)

    creator.cancel()
    with pytest.raises(asyncio.CancelledError):
        await creator
    assert not first_cancelled.is_set()

    waiter.cancel()
    with pytest.raises(asyncio.CancelledError):
        await waiter

    # Start a new caller before the cancelled first task finishes its cleanup.
    fresh = asyncio.create_task(fetch("k"))
    await first_cancelled.wait()
    await second_started.wait()

    # Let the cancelled task finish unwinding; its finally block must not evict
    # the newer in-flight entry for the same key.
    allow_first_cleanup.set()
    await asyncio.sleep(0)

    # A second waiter on the fresh fetch should still coalesce with `fresh`.
    fresh_waiter = asyncio.create_task(fetch("k"))
    await asyncio.sleep(0)

    release_second.set()
    assert await fresh == {"key": "k", "call": 2}
    assert await fresh_waiter == {"key": "k", "call": 2}
    assert fetch.cache_has("k")
    assert calls == 2


async def test_async_ttl_cache_upstream_error_propagates_without_caching_or_warnings():
    started = asyncio.Event()
    release = asyncio.Event()
    calls = 0

    @async_ttl_cache(ttl=60)
    async def fetch(key: str) -> dict[str, Any]:
        nonlocal calls
        calls += 1
        started.set()
        await release.wait()
        raise IntegrationError("plex", f"boom:{key}:{calls}")

    loop = asyncio.get_running_loop()
    unhandled: list[dict[str, Any]] = []
    previous_handler = loop.get_exception_handler()
    loop.set_exception_handler(lambda _loop, context: unhandled.append(context))
    try:
        creator = asyncio.create_task(fetch("err"))
        await started.wait()
        waiter = asyncio.create_task(fetch("err"))
        await asyncio.sleep(0)

        release.set()
        with pytest.raises(IntegrationError, match="boom:err:1"):
            await creator
        with pytest.raises(IntegrationError, match="boom:err:1"):
            await waiter

        assert not fetch.cache_has("err")

        # Subsequent call starts a fresh upstream request rather than seeing stale inflight state.
        started.clear()
        release.clear()
        retry = asyncio.create_task(fetch("err"))
        await started.wait()
        release.set()
        with pytest.raises(IntegrationError, match="boom:err:2"):
            await retry
        assert calls == 2
    finally:
        loop.set_exception_handler(previous_handler)

    assert unhandled == []


async def test_async_ttl_cache_clear_during_inflight_starts_fresh_fetch_and_blocks_stale_writeback():
    first_started = asyncio.Event()
    release_first = asyncio.Event()
    second_started = asyncio.Event()
    release_second = asyncio.Event()
    calls = 0

    @async_ttl_cache(ttl=60)
    async def fetch(key: str) -> dict[str, Any]:
        nonlocal calls
        calls += 1
        call_num = calls
        if call_num == 1:
            first_started.set()
            await release_first.wait()
        elif call_num == 2:
            second_started.set()
            await release_second.wait()
        return {"key": key, "call": call_num}

    first = asyncio.create_task(fetch("k"))
    await first_started.wait()

    # Invalidate while the first fetch is in flight; existing caller must not be cancelled.
    fetch.cache_clear()

    # A caller arriving after cache_clear() launches a fresh fetch instead of coalescing.
    second = asyncio.create_task(fetch("k"))
    await second_started.wait()
    assert calls == 2

    # Fresh fetch finishes first and populates the cache.
    release_second.set()
    assert await second == {"key": "k", "call": 2}
    assert fetch.cache_get("k") == {"key": "k", "call": 2}

    # Stale pre-invalidation fetch finishes cleanly without overwriting entries.
    release_first.set()
    assert await first == {"key": "k", "call": 1}
    assert fetch.cache_get("k") == {"key": "k", "call": 2}
    assert await fetch("k") == {"key": "k", "call": 2}
    assert calls == 2

    # Also verify a stale fetch finishing with no newer fetch never repopulates entries.
    stale_started = asyncio.Event()
    release_stale = asyncio.Event()

    @async_ttl_cache(ttl=60)
    async def fetch_only_stale(key: str) -> dict[str, Any]:
        stale_started.set()
        await release_stale.wait()
        return {"key": key, "stale": True}

    stale_task = asyncio.create_task(fetch_only_stale("solo"))
    await stale_started.wait()
    fetch_only_stale.cache_clear()
    release_stale.set()
    assert await stale_task == {"key": "solo", "stale": True}
    assert not fetch_only_stale.cache_has("solo")
    assert fetch_only_stale.cache_get("solo") is None


async def test_async_ttl_cache_service_client_maintenance_gates_warm_cache_and_helpers():
    calls = 0

    class _CachedClient(ServiceClient):
        name = "radarr"

        @async_ttl_cache(ttl=60)
        async def get_item(self, item_id: int) -> dict[str, Any]:
            nonlocal calls
            self._require()
            calls += 1
            return {"id": item_id, "call": calls}

    client = _CachedClient("http://radarr.test:7878")
    assert await client.get_item(7) == {"id": 7, "call": 1}
    assert client.get_item.cache_has(client, 7) is True
    assert client.get_item.cache_get(client, 7) == {"id": 7, "call": 1}

    # Enabling maintenance takes effect immediately without calling cache_clear().
    set_service_maintenance("radarr", True)
    with pytest.raises(ServiceMaintenanceError) as exc_info:
        await client.get_item(7)
    assert exc_info.value.service == "radarr"
    assert client.get_item.cache_has(client, 7) is False
    assert client.get_item.cache_get(client, 7) is None
    assert calls == 1

    # Disabling maintenance restores access.
    set_service_maintenance("radarr", False)
    assert client.get_item.cache_has(client, 7) is True
    assert client.get_item.cache_get(client, 7) == {"id": 7, "call": 1}
    assert await client.get_item(7) == {"id": 7, "call": 1}
    assert calls == 1


async def test_async_ttl_cache_unconfigured_client_keeps_not_configured_precedence(monkeypatch):
    class _UnconfiguredClient(ServiceClient):
        name = "radarr"

        @async_ttl_cache(ttl=60)
        async def get_item(self, item_id: int) -> dict[str, Any]:
            self._require()
            return {"id": item_id}

    set_service_maintenance("radarr", True)

    def _fail_maintenance_lookup(_service: str) -> bool:
        raise AssertionError("unconfigured client must not query maintenance state")

    monkeypatch.setattr("app.integrations.base.is_service_in_maintenance", _fail_maintenance_lookup)

    client = _UnconfiguredClient(None)
    assert client.get_item.cache_has(client, 1) is False
    assert client.get_item.cache_get(client, 1) is None
    with pytest.raises(NotConfigured) as exc_info:
        await client.get_item(1)
    assert exc_info.value.service == "radarr"


async def test_async_ttl_cache_maintenance_enabled_mid_inflight_skips_writeback_and_blocks_waiters():
    started = asyncio.Event()
    release = asyncio.Event()
    calls = 0

    class _SlowClient(ServiceClient):
        name = "radarr"

        @async_ttl_cache(ttl=60)
        async def get_item(self, item_id: int) -> dict[str, Any]:
            nonlocal calls
            self._require()
            calls += 1
            call_num = calls
            if call_num == 1:
                started.set()
                await release.wait()
            return {"id": item_id, "call": call_num}

    client = _SlowClient("http://radarr.test:7878")
    inflight_task = asyncio.create_task(client.get_item(9))
    await started.wait()

    # Toggle maintenance on while the first fetch is still running.
    set_service_maintenance("radarr", True)

    # New callers immediately fail with ServiceMaintenanceError instead of coalescing.
    with pytest.raises(ServiceMaintenanceError):
        await client.get_item(9)

    # The already-running caller finishes cleanly, but must not repopulate the cache.
    release.set()
    assert await inflight_task == {"id": 9, "call": 1}

    # Even after maintenance is turned off, the stale in-flight result is not cached.
    set_service_maintenance("radarr", False)
    assert client.get_item.cache_has(client, 9) is False
    assert client.get_item.cache_get(client, 9) is None
    assert await client.get_item(9) == {"id": 9, "call": 2}
    assert calls == 2


async def test_async_ttl_cache_standalone_function_unaffected_by_maintenance_mode():
    calls = 0

    @async_ttl_cache(ttl=60)
    async def probe(service: str) -> dict[str, Any]:
        nonlocal calls
        calls += 1
        return {"service": service, "call": calls}

    set_service_maintenance("radarr", True)
    assert await probe("radarr") == {"service": "radarr", "call": 1}
    assert probe.cache_has("radarr") is True
    assert probe.cache_get("radarr") == {"service": "radarr", "call": 1}
    assert await probe("radarr") == {"service": "radarr", "call": 1}
    assert calls == 1


async def test_plex_get_metadata_recovers_after_transient_error(monkeypatch):
    client = PlexClient()
    client.base_url = "http://plex:32400"
    client.token = "secret-token"
    client.get_metadata.cache_clear()

    calls = 0

    async def fake_get(path: str, **kwargs: Any) -> Any:
        nonlocal calls
        calls += 1
        assert path == "/library/metadata/42"
        if calls == 1:
            raise IntegrationError("plex", "timed out")
        return {
            "MediaContainer": {
                "Metadata": [
                    {
                        "ratingKey": "42",
                        "title": "Dune",
                        "year": 2021,
                        "type": "movie",
                    }
                ]
            }
        }

    monkeypatch.setattr(client, "get", fake_get)

    with pytest.raises(IntegrationError, match="timed out"):
        await client.get_metadata("42")
    assert calls == 1

    recovered = await client.get_metadata("42")
    assert recovered is not None
    assert recovered["title"] == "Dune"
    assert recovered["year"] == 2021
    assert calls == 2

    # Subsequent lookup hits the cache once valid metadata is returned.
    cached = await client.get_metadata("42")
    assert cached == recovered
    assert calls == 2


@pytest.mark.parametrize(
    "exc",
    [
        IntegrationError("plex", "circuit breaker open (retry in 30s)"),
        ServiceMaintenanceError("plex"),
        IntegrationError("plex", "HTTP 401: Unauthorized", status_code=401),
    ],
)
async def test_plex_get_server_log_preserves_integration_error(monkeypatch, exc: IntegrationError):
    client = PlexClient()
    client.base_url = "http://plex:32400"
    client.token = "secret-token"
    client.get_server_log.cache_clear()

    async def fake_send(method: str, url: str, **kwargs: Any) -> httpx.Response:
        raise exc

    monkeypatch.setattr(client, "_send", fake_send)

    with pytest.raises(IntegrationError) as exc_info:
        await client.get_server_log()

    assert exc_info.value is exc
    assert exc_info.value.status_code == exc.status_code
    assert "log download failed" not in str(exc_info.value)


@pytest.mark.parametrize(
    ("exc", "expected_reason"),
    [
        (ServiceMaintenanceError("tautulli"), "Tautulli is in maintenance mode"),
        (IntegrationError("tautulli", "HTTP 401: Unauthorized", status_code=401), "Tautulli authentication failed"),
        (IntegrationError("tautulli", "HTTP 403: Forbidden", status_code=403), "Tautulli authentication failed"),
        (IntegrationError("tautulli", "unreachable: connection refused"), "Tautulli is not responding"),
    ],
)
async def test_server_status_classifies_tautulli_unavailable_reasons(
    monkeypatch,
    exc: IntegrationError,
    expected_reason: str,
):
    from app.routers import status as status_router

    monkeypatch.setattr(status_router.tautulli, "base_url", "http://tautulli:8181")
    monkeypatch.setattr(status_router.tautulli, "api_key", "test-key")

    async def fake_load() -> dict:
        raise exc

    monkeypatch.setattr(status_router.tautulli, "get_server_load", fake_load)

    viewer = User(
        plex_uuid="uuid-viewer-1",
        plex_user_id="viewer-1",
        username="nikos",
        role=Role.USER,
        tautulli_user_id="1",
    )
    payload = await status_router.server_status(user=viewer)

    assert payload["available"] is False
    assert payload["is_online"] is False
    assert payload["reason"] == expected_reason


# ---------------------------------------------------------------------------
# PulsarrClient.fetch_openapi
# ---------------------------------------------------------------------------


async def test_pulsarr_fetch_openapi_falls_back_on_404_and_non_spec_payload(monkeypatch):
    client = PulsarrClient()
    client.base_url = "http://pulsarr:3003"
    client.api_key = "test-api-key"

    requested_urls: list[str] = []

    class FakeHttpClient:
        async def request(self, method: str, url: str, **kwargs: Any) -> httpx.Response:
            assert method == "GET"
            requested_urls.append(url)
            if url.endswith("/api/docs/json"):
                return httpx.Response(404, text="Not Found")
            if url.endswith("/api/docs/openapi.json"):
                # Valid 200 JSON without "paths" should fall through to the next candidate.
                return httpx.Response(200, json={"status": "ok"})
            if url.endswith("/openapi.json"):
                return httpx.Response(200, json={"openapi": "3.0.0", "paths": {"/v1/users/list": {}}})
            raise AssertionError(f"Unexpected URL: {url}")

    async def fake_get_http_client() -> FakeHttpClient:
        return FakeHttpClient()

    monkeypatch.setattr(client, "_get_http_client", fake_get_http_client)

    spec = await client.fetch_openapi()

    assert spec == {"openapi": "3.0.0", "paths": {"/v1/users/list": {}}}
    assert requested_urls == [
        "http://pulsarr:3003/api/docs/json",
        "http://pulsarr:3003/api/docs/openapi.json",
        "http://pulsarr:3003/openapi.json",
    ]
    assert client.breaker.failures == 0


async def test_pulsarr_fetch_openapi_all_404_raises_generic_error(monkeypatch):
    client = PulsarrClient()
    client.base_url = "http://pulsarr:3003"
    client.api_key = "test-api-key"

    requested_urls: list[str] = []

    class FakeHttpClient:
        async def request(self, method: str, url: str, **kwargs: Any) -> httpx.Response:
            requested_urls.append(url)
            return httpx.Response(404, text="Not Found")

    async def fake_get_http_client() -> FakeHttpClient:
        return FakeHttpClient()

    monkeypatch.setattr(client, "_get_http_client", fake_get_http_client)

    with pytest.raises(IntegrationError) as exc_info:
        await client.fetch_openapi()

    assert exc_info.value.service == "pulsarr"
    assert "could not locate the OpenAPI spec" in str(exc_info.value)
    assert requested_urls == [
        "http://pulsarr:3003/api/docs/json",
        "http://pulsarr:3003/api/docs/openapi.json",
        "http://pulsarr:3003/openapi.json",
    ]
    assert client.breaker.failures == 0


@pytest.mark.parametrize(
    ("status_code", "expected_breaker_failures"),
    [
        (401, 0),
        (403, 0),
        (500, 1),
    ],
)
async def test_pulsarr_fetch_openapi_reraises_non_404_http_errors_immediately(
    monkeypatch,
    status_code: int,
    expected_breaker_failures: int,
):
    client = PulsarrClient()
    client.base_url = "http://pulsarr:3003"
    client.api_key = "test-api-key"

    requested_urls: list[str] = []

    class FakeHttpClient:
        async def request(self, method: str, url: str, **kwargs: Any) -> httpx.Response:
            requested_urls.append(url)
            return httpx.Response(status_code, text="upstream error")

    async def fake_get_http_client() -> FakeHttpClient:
        return FakeHttpClient()

    monkeypatch.setattr(client, "_get_http_client", fake_get_http_client)

    with pytest.raises(IntegrationError) as exc_info:
        await client.fetch_openapi()

    assert exc_info.value.service == "pulsarr"
    assert exc_info.value.status_code == status_code
    assert "could not locate the OpenAPI spec" not in str(exc_info.value)
    assert requested_urls == ["http://pulsarr:3003/api/docs/json"]
    assert client.breaker.failures == expected_breaker_failures
    assert client.breaker.is_open is False


async def test_pulsarr_fetch_openapi_reraises_timeout_and_records_single_breaker_failure(monkeypatch):
    from app.integrations import base as base_mod

    client = PulsarrClient()
    client.base_url = "http://pulsarr:3003"
    client.api_key = "test-api-key"

    requested_urls: list[str] = []

    class FakeHttpClient:
        async def request(self, method: str, url: str, **kwargs: Any) -> httpx.Response:
            requested_urls.append(url)
            raise httpx.ReadTimeout("timed out")

    async def fake_get_http_client() -> FakeHttpClient:
        return FakeHttpClient()

    monkeypatch.setattr(base_mod, "RETRY_BACKOFF_BASE", 0.0)
    monkeypatch.setattr(client, "_get_http_client", fake_get_http_client)

    with pytest.raises(IntegrationError) as exc_info:
        await client.fetch_openapi()

    assert exc_info.value.service == "pulsarr"
    assert exc_info.value.status_code is None
    assert "timed out" in str(exc_info.value)
    assert "could not locate the OpenAPI spec" not in str(exc_info.value)
    # Retries within _send hit only the first candidate path, never probing the others.
    assert set(requested_urls) == {"http://pulsarr:3003/api/docs/json"}
    assert client.breaker.failures == 1
    assert client.breaker.is_open is False


async def test_pulsarr_fetch_openapi_reraises_not_configured():
    client = PulsarrClient()
    client.base_url = None
    client.api_key = None

    with pytest.raises(NotConfigured) as exc_info:
        await client.fetch_openapi()

    assert exc_info.value.service == "pulsarr"
    assert client.breaker.failures == 0


async def test_pulsarr_fetch_openapi_reraises_circuit_breaker_open(monkeypatch):
    client = PulsarrClient()
    client.base_url = "http://pulsarr:3003"
    client.api_key = "test-api-key"

    for _ in range(client.breaker.threshold):
        client.breaker.record_failure()
    initial_failures = client.breaker.failures
    assert client.breaker.is_open is True

    requested_urls: list[str] = []

    class FakeHttpClient:
        async def request(self, method: str, url: str, **kwargs: Any) -> httpx.Response:
            requested_urls.append(url)
            return httpx.Response(200, json={"paths": {"/v1/users/list": {}}})

    async def fake_get_http_client() -> FakeHttpClient:
        return FakeHttpClient()

    monkeypatch.setattr(client, "_get_http_client", fake_get_http_client)

    with pytest.raises(CircuitBreakerOpenError) as exc_info:
        await client.fetch_openapi()

    assert exc_info.value.service == "pulsarr"
    assert requested_urls == []
    assert client.breaker.failures == initial_failures


# ---------------------------------------------------------------------------
# async_ttl_cache LRU & PlexClient.get_metadata_batch / Maintainerr batching
# ---------------------------------------------------------------------------


async def test_async_ttl_cache_lru_eviction_and_cache_set_maxsize():
    calls: list[str] = []

    @async_ttl_cache(ttl=60, maxsize=3, cache_none=False)
    async def fetch(key: str) -> dict[str, str] | None:
        calls.append(key)
        return {"key": key}

    await fetch("a")
    await fetch("b")
    await fetch("c")
    assert calls == ["a", "b", "c"]

    # Touch "a" via wrapper hit so "b" becomes the least-recently-used entry.
    assert await fetch("a") == {"key": "a"}
    assert calls == ["a", "b", "c"]

    # Inserting "d" must evict "b", keeping "a", "c", and "d".
    await fetch("d")
    assert fetch.cache_has("a") is True
    assert fetch.cache_has("b") is False
    assert fetch.cache_has("c") is True
    assert fetch.cache_has("d") is True

    # Touch "c" via cache_get so "a" becomes the least-recently-used entry.
    assert fetch.cache_get("c") == {"key": "c"}

    # cache_set must enforce maxsize and evict "a", while ignoring None when cache_none=False.
    fetch.cache_set(None, "ignored")
    assert fetch.cache_has("ignored") is False
    fetch.cache_set({"key": "e"}, "e")
    assert fetch.cache_has("a") is False
    assert fetch.cache_has("c") is True
    assert fetch.cache_has("d") is True
    assert fetch.cache_has("e") is True


async def test_plex_get_metadata_batch_chunks_deduplicates_and_reuses_cache(monkeypatch):
    client = PlexClient()
    client.base_url = "http://plex:32400"
    client.token = "secret-token"
    client.get_metadata.cache_clear()

    requested_paths: list[str] = []

    async def fake_get(path: str, **kwargs: Any) -> Any:
        requested_paths.append(path)
        keys = path.rsplit("/", 1)[-1].split(",")
        return {
            "MediaContainer": {
                "Metadata": [
                    {
                        "ratingKey": rk,
                        "title": f"Movie {rk}",
                        "year": 2024,
                        "type": "movie",
                        "thumb": f"/thumb/{rk}",
                        "guid": f"plex://movie/{rk}",
                        "summary": f"Summary {rk}",
                    }
                    for rk in keys
                ]
            }
        }

    monkeypatch.setattr(client, "get", fake_get)

    keys = [str(1000 + i) for i in range(120)]
    # Include duplicates and blanks to verify deduplication.
    with_dupes = keys + ["1000", "1050", "", "  "]
    result = await client.get_metadata_batch(with_dupes, chunk_size=50)

    assert len(requested_paths) == 3
    assert len(result) == 120
    assert result["1000"]["title"] == "Movie 1000"
    assert result["1000"]["year"] == 2024
    assert result["1000"]["media_type"] == "movie"
    assert result["1119"]["title"] == "Movie 1119"

    # Subsequent batch and single-key lookups hit the warm per-key cache with zero HTTP calls.
    second = await client.get_metadata_batch(keys)
    assert second == result
    single = await client.get_metadata("1042")
    assert single == result["1042"]
    assert len(requested_paths) == 3


async def test_plex_get_metadata_batch_retains_over_256_items_without_eviction(monkeypatch):
    client = PlexClient()
    client.base_url = "http://plex:32400"
    client.token = "secret-token"
    client.get_metadata.cache_clear()

    requested_paths: list[str] = []

    async def fake_get(path: str, **kwargs: Any) -> Any:
        requested_paths.append(path)
        keys = path.rsplit("/", 1)[-1].split(",")
        return {
            "MediaContainer": {
                "Metadata": [
                    {"ratingKey": rk, "title": f"Item {rk}", "year": 2025, "type": "show"}
                    for rk in keys
                ]
            }
        }

    monkeypatch.setattr(client, "get", fake_get)

    keys = [str(2000 + i) for i in range(300)]
    first = await client.get_metadata_batch(keys)
    assert len(first) == 300
    assert len(requested_paths) == 6  # ceil(300 / 50)

    # Every item including the earliest keys must still be warm in cache.
    assert client.get_metadata.cache_has(client, "2000") is True
    assert client.get_metadata.cache_has(client, "2299") is True

    second = await client.get_metadata_batch(keys)
    assert second == first
    assert len(requested_paths) == 6


@pytest.mark.parametrize("status_code", [400, 404, 414])
async def test_plex_get_metadata_batch_falls_back_on_chunk_error(monkeypatch, status_code: int):
    client = PlexClient()
    client.base_url = "http://plex:32400"
    client.token = "secret-token"
    client.get_metadata.cache_clear()

    requested_paths: list[str] = []

    async def fake_get(path: str, **kwargs: Any) -> Any:
        requested_paths.append(path)
        tail = path.rsplit("/", 1)[-1]
        if "," in tail:
            raise IntegrationError("plex", f"HTTP {status_code}", status_code=status_code)
        if tail == "101":
            raise IntegrationError("plex", "HTTP 404: Not Found", status_code=404)
        return {
            "MediaContainer": {
                "Metadata": [
                    {"ratingKey": tail, "title": f"Healthy {tail}", "year": 2022, "type": "movie"}
                ]
            }
        }

    monkeypatch.setattr(client, "get", fake_get)

    result = await client.get_metadata_batch(["100", "101", "102"])
    assert set(result.keys()) == {"100", "102"}
    assert result["100"]["title"] == "Healthy 100"
    assert result["100"]["year"] == 2022
    assert result["102"]["title"] == "Healthy 102"
    assert "/library/metadata/100,101,102" in requested_paths


async def test_plex_get_metadata_batch_propagates_first_integration_error_when_all_fail(monkeypatch):
    client = PlexClient()
    client.base_url = "http://plex:32400"
    client.token = "secret-token"
    client.get_metadata.cache_clear()

    async def fake_get(path: str, **kwargs: Any) -> Any:
        raise IntegrationError("plex", "HTTP 503: Service Unavailable", status_code=503)

    monkeypatch.setattr(client, "get", fake_get)

    with pytest.raises(IntegrationError) as exc_info:
        await client.get_metadata_batch(["100", "101", "102"])
    assert exc_info.value.service == "plex"
    assert exc_info.value.status_code == 503


@pytest.mark.parametrize(
    "exc_factory,exc_type",
    [
        (lambda: ServiceMaintenanceError("plex"), ServiceMaintenanceError),
        (lambda: CircuitBreakerOpenError("plex", 30.0), CircuitBreakerOpenError),
    ],
)
async def test_plex_get_metadata_batch_aborts_immediately_without_fallback(
    monkeypatch,
    exc_factory,
    exc_type,
):
    client = PlexClient()
    client.base_url = "http://plex:32400"
    client.token = "secret-token"
    client.get_metadata.cache_clear()

    requested_paths: list[str] = []
    single_fallback_called = False

    async def fake_get(path: str, **kwargs: Any) -> Any:
        requested_paths.append(path)
        raise exc_factory()

    orig_get_metadata = client.get_metadata

    async def spy_get_metadata(rating_key: str) -> dict | None:
        nonlocal single_fallback_called
        single_fallback_called = True
        return await orig_get_metadata(rating_key)

    monkeypatch.setattr(client, "get", fake_get)
    monkeypatch.setattr(client, "get_metadata", spy_get_metadata)

    keys = [str(3000 + i) for i in range(250)]  # 5 chunks of 50
    with pytest.raises(exc_type):
        await client.get_metadata_batch(keys, chunk_size=50)

    assert single_fallback_called is False
    # All calls were chunked (never per-item), and remaining chunks were aborted.
    assert all("," in path for path in requested_paths)
    assert len(requested_paths) < 5


async def test_maintainerr_get_leaving_soon_batches_plex_metadata_and_reuses_cache_after_rescue(
    monkeypatch,
):
    from app.integrations import maintainerr as maintainerr_mod

    plex_client = PlexClient()
    plex_client.base_url = "http://plex:32400"
    plex_client.token = "secret-token"
    plex_client.get_metadata.cache_clear()

    maint = MaintainerrClient()
    maint.base_url = "http://maintainerr:6246"
    maint.get_leaving_soon.cache_clear()

    media_items = [
        {
            "mediaServerId": str(5000 + i),
            "tmdbId": 9000 + i,
            "addDate": "2026-12-10T00:00:00Z",
            "image_path": f"/poster{i}.jpg",
        }
        for i in range(120)
    ]

    async def fake_maint_get(path: str, **kwargs: Any) -> Any:
        assert path == "/api/collections"
        return [
            {
                "id": 7,
                "title": "Leaving Soon",
                "isActive": True,
                "deleteAfterDays": 30,
                "type": 1,
                "media": media_items,
            }
        ]

    async def fake_maint_post(path: str, **kwargs: Any) -> Any:
        return {"ok": True}

    async def fake_maint_request(method: str, path: str, **kwargs: Any) -> Any:
        return {"ok": True}

    plex_paths: list[str] = []

    async def fake_plex_get(path: str, **kwargs: Any) -> Any:
        plex_paths.append(path)
        keys = path.rsplit("/", 1)[-1].split(",")
        return {
            "MediaContainer": {
                "Metadata": [
                    {
                        "ratingKey": rk,
                        "title": f"Film {rk}",
                        "year": 2023,
                        "type": "movie",
                    }
                    for rk in keys
                    if rk != "5042"
                ]
            }
        }

    monkeypatch.setattr(maint, "get", fake_maint_get)
    monkeypatch.setattr(maint, "post", fake_maint_post)
    monkeypatch.setattr(maint, "request", fake_maint_request)
    monkeypatch.setattr(plex_client, "get", fake_plex_get)
    monkeypatch.setattr(maintainerr_mod, "plex", plex_client)

    # Cold pass: 120 unique items -> exactly 3 batched Plex HTTP calls (chunk_size=50).
    items = await maint.get_leaving_soon()
    assert len(items) == 120
    assert len(plex_paths) == 3

    by_id = {item["media_server_id"]: item for item in items}
    assert by_id["5000"]["title"] == "Film 5000"
    assert by_id["5000"]["year"] == 2023
    assert by_id["5042"]["title"] == "Plex #5042"
    assert by_id["5042"]["year"] is None

    # Populate 5042 too for warm-cache verification after rescue_item clears query cache.
    plex_client.get_metadata.cache_set(
        {"rating_key": "5042", "title": "Film 5042", "year": 2023, "media_type": "movie"},
        plex_client,
        "5042",
    )
    await maint.rescue_item("5000", 7)

    # Second pass after query cache clear serves all 120 items with zero Plex HTTP calls.
    plex_paths.clear()
    warm_items = await maint.get_leaving_soon()
    assert len(warm_items) == 120
    assert plex_paths == []
    warm_by_id = {item["media_server_id"]: item for item in warm_items}
    assert warm_by_id["5000"]["title"] == "Film 5000"
    assert warm_by_id["5042"]["title"] == "Film 5042"


@pytest.mark.parametrize(
    "status_code,message",
    [
        (500, "HTTP 500: Internal Server Error"),
        (503, "HTTP 503: Service Unavailable"),
        (401, "HTTP 401: Unauthorized"),
        (None, "request timed out"),
    ],
)
async def test_plex_get_metadata_batch_skips_fallback_on_non_client_errors(
    monkeypatch,
    status_code: int | None,
    message: str,
):
    client = PlexClient()
    client.base_url = "http://plex:32400"
    client.token = "secret-token"
    client.get_metadata.cache_clear()

    requested_paths: list[str] = []
    fallback_calls: list[str] = []

    async def fake_get(path: str, **kwargs: Any) -> Any:
        requested_paths.append(path)
        raise IntegrationError("plex", message, status_code=status_code)

    async def spy_get_metadata(rating_key: str) -> dict | None:
        fallback_calls.append(rating_key)
        return None

    monkeypatch.setattr(client, "get", fake_get)
    monkeypatch.setattr(client, "get_metadata", spy_get_metadata)

    with pytest.raises(IntegrationError) as exc_info:
        await client.get_metadata_batch(["100", "101", "102"])

    assert exc_info.value.service == "plex"
    assert exc_info.value.status_code == status_code
    assert requested_paths == ["/library/metadata/100,101,102"]
    assert fallback_calls == []


async def test_plex_get_metadata_batch_stops_outer_chunks_on_deadline_expiry(monkeypatch):
    from app import resilience as resilience_mod
    from app.integrations import base as base_mod

    client = PlexClient()
    client.base_url = "http://plex:32400"
    client.token = "secret-token"
    client.get_metadata.cache_clear()

    now = [1000.0]
    monkeypatch.setattr(base_mod.time, "monotonic", lambda: now[0])
    monkeypatch.setattr(resilience_mod.time, "monotonic", lambda: now[0])

    requested_paths: list[str] = []

    async def fake_get(path: str, **kwargs: Any) -> Any:
        requested_paths.append(path)
        keys = path.rsplit("/", 1)[-1].split(",")
        # Advance past the 12s deadline after the first wave starts so later chunks skip.
        now[0] += 15.0
        await asyncio.sleep(0)
        return {
            "MediaContainer": {
                "Metadata": [
                    {"ratingKey": rk, "title": f"Item {rk}", "year": 2024, "type": "movie"}
                    for rk in keys
                ]
            }
        }

    monkeypatch.setattr(client, "get", fake_get)

    # 8 chunks of 2 keys; concurrency=4 means wave 2 (chunks 5-8) must be skipped.
    keys = [str(6000 + i) for i in range(16)]
    result = await client.get_metadata_batch(keys, chunk_size=2)

    assert len(requested_paths) < 8
    assert len(result) > 0
    assert len(result) < len(keys)


async def test_plex_get_metadata_batch_stops_fallback_on_deadline_expiry(monkeypatch):
    from app import resilience as resilience_mod
    from app.integrations import base as base_mod

    client = PlexClient()
    client.base_url = "http://plex:32400"
    client.token = "secret-token"
    client.get_metadata.cache_clear()

    now = [2000.0]
    monkeypatch.setattr(base_mod.time, "monotonic", lambda: now[0])
    monkeypatch.setattr(resilience_mod.time, "monotonic", lambda: now[0])

    requested_paths: list[str] = []

    async def fake_get(path: str, **kwargs: Any) -> Any:
        requested_paths.append(path)
        tail = path.rsplit("/", 1)[-1]
        if "," in tail:
            raise IntegrationError("plex", "HTTP 404: Not Found", status_code=404)
        # Advance past the 12s deadline during the first fallback wave so later keys skip.
        now[0] += 15.0
        await asyncio.sleep(0)
        return {
            "MediaContainer": {
                "Metadata": [
                    {"ratingKey": tail, "title": f"Fallback {tail}", "year": 2024, "type": "movie"}
                ]
            }
        }

    monkeypatch.setattr(client, "get", fake_get)

    # Single chunk of 10 keys -> 1 batch call + bounded per-key fallback capped by deadline.
    keys = [str(7000 + i) for i in range(10)]
    result = await client.get_metadata_batch(keys, chunk_size=50)

    single_paths = [p for p in requested_paths if "," not in p]
    assert len(single_paths) < len(keys)
    assert len(result) > 0
    assert len(result) < len(keys)


async def test_plex_get_metadata_batch_raises_on_deadline_expiry_with_zero_resolved(monkeypatch):
    from app import resilience as resilience_mod
    from app.integrations import base as base_mod

    client = PlexClient()
    client.base_url = "http://plex:32400"
    client.token = "secret-token"
    client.get_metadata.cache_clear()

    now = [3000.0]
    monkeypatch.setattr(base_mod.time, "monotonic", lambda: now[0])
    monkeypatch.setattr(resilience_mod.time, "monotonic", lambda: now[0])

    requested_paths: list[str] = []

    async def fake_get(path: str, **kwargs: Any) -> Any:
        requested_paths.append(path)
        return {"MediaContainer": {"Metadata": []}}

    monkeypatch.setattr(client, "get", fake_get)

    # Outer deadline already expired before batch starts -> 0 calls, IntegrationError raised.
    with scoped_request_deadline(0.0):
        with pytest.raises(IntegrationError) as exc_info:
            await client.get_metadata_batch(["8000", "8001", "8002"])

    assert exc_info.value.service == "plex"
    assert "deadline" in str(exc_info.value).lower()
    assert requested_paths == []


async def test_maintainerr_get_leaving_soon_shares_deadline_and_preserves_partial_titles(
    monkeypatch,
):
    from app import resilience as resilience_mod
    from app.integrations import base as base_mod
    from app.integrations import maintainerr as maintainerr_mod

    plex_client = PlexClient()
    plex_client.base_url = "http://plex:32400"
    plex_client.token = "secret-token"
    plex_client.get_metadata.cache_clear()

    maint = MaintainerrClient()
    maint.base_url = "http://maintainerr:6246"
    maint.get_leaving_soon.cache_clear()

    now = [4000.0]
    monkeypatch.setattr(base_mod.time, "monotonic", lambda: now[0])
    monkeypatch.setattr(resilience_mod.time, "monotonic", lambda: now[0])

    media_items = [
        {
            "mediaServerId": str(9000 + i),
            "tmdbId": 19000 + i,
            "addDate": "2026-12-10T00:00:00Z",
        }
        for i in range(250)  # 5 chunks of 50
    ]

    observed_maint_deadline: list[float | None] = []
    observed_plex_deadlines: list[float | None] = []

    async def fake_maint_get(path: str, **kwargs: Any) -> Any:
        assert path == "/api/collections"
        observed_maint_deadline.append(base_mod._request_deadline_var.get())
        # Simulate Maintainerr taking 5s out of the shared 12s budget.
        now[0] += 5.0
        return [
            {
                "id": 9,
                "title": "Leaving Soon",
                "isActive": True,
                "deleteAfterDays": 30,
                "type": 1,
                "media": media_items,
            }
        ]

    plex_paths: list[str] = []

    async def fake_plex_get(path: str, **kwargs: Any) -> Any:
        observed_plex_deadlines.append(base_mod._request_deadline_var.get())
        plex_paths.append(path)
        keys = path.rsplit("/", 1)[-1].split(",")
        # Consume the remaining 7s budget during wave 1 so wave 2 (chunk 5) skips.
        now[0] += 8.0
        await asyncio.sleep(0)
        return {
            "MediaContainer": {
                "Metadata": [
                    {"ratingKey": rk, "title": f"Movie {rk}", "year": 2024, "type": "movie"}
                    for rk in keys
                ]
            }
        }

    monkeypatch.setattr(maint, "get", fake_maint_get)
    monkeypatch.setattr(plex_client, "get", fake_plex_get)
    monkeypatch.setattr(maintainerr_mod, "plex", plex_client)

    items = await maint.get_leaving_soon()

    # Maintainerr and Plex share the exact same monotonic deadline (4000.0 + 12.0).
    assert observed_maint_deadline == [4012.0]
    assert observed_plex_deadlines
    assert all(d == 4012.0 for d in observed_plex_deadlines)

    # Wave 2 was skipped; resolved items have titles and skipped items fall back to Plex #<id>.
    assert len(plex_paths) < 5
    by_id = {item["media_server_id"]: item for item in items}
    assert by_id["9000"]["title"] == "Movie 9000"
    assert by_id["9249"]["title"] == "Plex #9249"
    assert by_id["9249"]["year"] is None

    # Tighter outer deadline is inherited without extension and raises IntegrationError when 0 resolve.
    maint.get_leaving_soon.cache_clear()
    plex_client.get_metadata.cache_clear()
    now[0] = 5000.0
    observed_maint_deadline.clear()
    plex_paths.clear()

    with scoped_request_deadline(4.0):
        # fake_maint_get advances now by 5.0s, exhausting the 4.0s outer deadline before Plex runs.
        with pytest.raises(IntegrationError) as exc_info:
            await maint.get_leaving_soon()

    assert observed_maint_deadline == [5004.0]
    assert exc_info.value.service == "plex"
    assert plex_paths == []




