"""Unit tests for integration client error, config, and concurrency hardening."""

from __future__ import annotations

import asyncio
from typing import Any

import httpx
import pytest

from app.integrations.base import IntegrationError
from app.integrations.discord import DiscordClient
from app.integrations.maintainerr import MaintainerrClient
from app.integrations.plex import PlexClient
from app.integrations.tautulli import TautulliClient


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

    with pytest.raises(IntegrationError):
        await client.healthcheck()
    with pytest.raises(IntegrationError):
        await client.send_escalation(username="nikos", summary="Help")
    with pytest.raises(IntegrationError):
        await client.send_watchdog_alert(title="Alert", description="Down")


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


# ---------------------------------------------------------------------------
# TautulliClient
# ---------------------------------------------------------------------------


async def test_tautulli_concurrent_404_root_discovery_relative_redirect(monkeypatch):
    from app.integrations import tautulli as tautulli_mod

    client = TautulliClient()
    client.base_url = "http://tautulli:8181"
    client.api_key = "test-api-key"

    discovery_calls = 0
    api_calls: list[tuple[str, str]] = []
    both_initial_404s_ready = asyncio.Barrier(2)

    async def fake_client_get(path: str, *, params: dict | None = None, **kwargs: Any) -> Any:
        assert path == "/api/v2"
        cmd = (params or {}).get("cmd", "")
        api_calls.append((client.base_url or "", cmd))
        if client.base_url == "http://tautulli:8181":
            # Ensure both coroutines observe the initial 404 before either probes.
            await both_initial_404s_ready.wait()
            raise IntegrationError("tautulli", "HTTP 404: Not Found", status_code=404)
        if client.base_url == "http://tautulli:8181/tautulli":
            return {"response": {"result": "success", "data": {"cmd": cmd}}}
        raise AssertionError(f"Unexpected base_url: {client.base_url}")

    class FakeHttpClient:
        async def get(self, url: str, **kwargs: Any) -> httpx.Response:
            nonlocal discovery_calls
            discovery_calls += 1
            await asyncio.sleep(0.02)
            # Relative Location header — would double-join if probed twice!
            return httpx.Response(302, headers={"location": "tautulli/"})

    async def fake_get_http_client() -> FakeHttpClient:
        return FakeHttpClient()

    monkeypatch.setattr(client, "get", fake_client_get)
    monkeypatch.setattr(tautulli_mod, "get_http_client", fake_get_http_client)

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
