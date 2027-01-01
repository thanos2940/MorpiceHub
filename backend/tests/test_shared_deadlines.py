"""Shared monotonic deadline enforcement for multi-step backend endpoints.

Verifies:
- POST /api/requests/leaving-soon/rescue bounds Maintainerr + optional Plex
  metadata lookup under a shared outer deadline and caps Plex metadata to a
  short inner budget so slow Plex lookups never stall a completed rescue.
- POST /api/requests/watchlist/remove preserves Plex Discover's 12s primary
  mutation budget while capping non-fatal Pulsarr user resolution + quota
  refresh under a short shared deadline, returning HTTP 200 with quota=None
  when Pulsarr stalls.
- POST /api/push/test enforces INTERACTIVE_TEST_DEADLINE_SECONDS across
  retries, allowing a retried attempt 2 to succeed within budget while skipping
  retries when remaining budget cannot cover retry delay.
- GET /api/status/playback-checkup enforces one shared deadline across Tautulli
  history fetch and parallel stream-data fan-out, degrading cleanly instead of
  exceeding the budget.
- GET /api/subtitles/recent enforces one shared deadline across Tautulli
  history fetch and Radarr/Sonarr library fan-out, returning degraded metadata
  instead of exceeding the budget.
"""

from __future__ import annotations

import httpx
import pytest
import respx
from cryptography.hazmat.primitives.asymmetric import ec
from sqlmodel import Session, select

from app import media_requests, push
from app.integrations import base as base_mod
from app.integrations.arr import radarr
from app.integrations.maintainerr import maintainerr
from app.integrations.omnisub import omnisub
from app.integrations.plex import PLEX_DISCOVER, plex
from app.integrations.pulsarr import pulsarr
from app.integrations.tautulli import tautulli
from app.models import PushSubscription, SharedMutationAudit, User
from app.routers import requests as requests_router
from app.routers import status as status_router
from app.routers import subtitles as subtitles_router
from app.security import encrypt_token


def _subscription_for(user_id: int, endpoint: str) -> PushSubscription:
    device = ec.generate_private_key(ec.SECP256R1())
    return PushSubscription(
        user_id=user_id,
        endpoint=endpoint,
        p256dh=push.b64url(push._point(device.public_key())),
        auth=push.b64url(b"0123456789abcdef"),
    )


@respx.mock
def test_rescue_leaving_soon_caps_plex_metadata_and_succeeds_when_plex_stalls(
    as_viewer,
    db: Session,
    monkeypatch: pytest.MonkeyPatch,
):
    now = [1000.0]
    monkeypatch.setattr(base_mod.time, "monotonic", lambda: now[0])
    monkeypatch.setattr(maintainerr, "base_url", "http://maintainerr.test:6246")
    monkeypatch.setattr(plex, "base_url", "http://plex.test:32400")
    monkeypatch.setattr(plex, "token", "plex-token")

    recorded_plex_timeouts: list[httpx.Timeout] = []

    respx.post("http://maintainerr.test:6246/api/rules/exclusion").respond(200, json={"ok": True})
    respx.delete("http://maintainerr.test:6246/api/collections/media").respond(200, json={"ok": True})

    def slow_plex(request: httpx.Request) -> httpx.Response:
        timeout = request.extensions.get("timeout") or {}
        recorded_plex_timeouts.append(timeout)
        now[0] += requests_router.LEAVING_SOON_RESCUE_METADATA_DEADLINE_SECONDS + 0.5
        raise httpx.ReadTimeout("plex stalled", request=request)

    plex_route = respx.get("http://plex.test:32400/library/metadata/4242").mock(
        side_effect=slow_plex
    )

    resp = as_viewer.post(
        "/api/requests/leaving-soon/rescue",
        json={"media_server_id": "4242", "collection_id": 7, "title": "Dune"},
    )

    assert resp.status_code == 200
    body = resp.json()
    assert body["ok"] is True
    assert body["media_server_id"] == "4242"
    assert body["collection_id"] == 7
    assert plex_route.call_count == 1
    assert recorded_plex_timeouts[0]["read"] <= requests_router.LEAVING_SOON_RESCUE_METADATA_DEADLINE_SECONDS

    audit = db.exec(
        select(SharedMutationAudit).where(SharedMutationAudit.kind == "maintainerr_rescue")
    ).first()
    assert audit is not None
    assert audit.title == "Dune"


@respx.mock
def test_rescue_leaving_soon_outer_deadline_prevents_plex_call_when_exhausted(
    as_viewer,
    monkeypatch: pytest.MonkeyPatch,
):
    now = [2000.0]
    monkeypatch.setattr(base_mod.time, "monotonic", lambda: now[0])
    monkeypatch.setattr(maintainerr, "base_url", "http://maintainerr.test:6246")
    monkeypatch.setattr(plex, "base_url", "http://plex.test:32400")
    monkeypatch.setattr(plex, "token", "plex-token")

    def slow_exclusion(_request: httpx.Request) -> httpx.Response:
        now[0] += requests_router.LEAVING_SOON_RESCUE_DEADLINE_SECONDS - 1.0
        return httpx.Response(200, json={"ok": True})

    def slow_delete(_request: httpx.Request) -> httpx.Response:
        now[0] += 1.5  # exhausts the 30s outer shared deadline
        return httpx.Response(200, json={"ok": True})

    respx.post("http://maintainerr.test:6246/api/rules/exclusion").mock(side_effect=slow_exclusion)
    respx.delete("http://maintainerr.test:6246/api/collections/media").mock(side_effect=slow_delete)
    plex_route = respx.get("http://plex.test:32400/library/metadata/9999").respond(
        200, json={"MediaContainer": {"Metadata": [{"title": "Never Fetched"}]}}
    )

    resp = as_viewer.post(
        "/api/requests/leaving-soon/rescue",
        json={"media_server_id": "9999", "collection_id": 3},
    )

    assert resp.status_code == 200
    assert resp.json()["ok"] is True
    assert plex_route.call_count == 0


@respx.mock
def test_remove_watchlist_request_bounds_pulsarr_refresh_and_returns_null_quota(
    as_viewer,
    viewer: User,
    db: Session,
    monkeypatch: pytest.MonkeyPatch,
):
    now = [3000.0]
    monkeypatch.setattr(base_mod.time, "monotonic", lambda: now[0])
    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr.test:3003")
    monkeypatch.setattr(pulsarr, "api_key", "pulsarr-key")

    viewer.plex_token_encrypted = encrypt_token("viewer-plex-token")
    viewer.pulsarr_user_id = None
    db.add(viewer)
    db.commit()

    recorded_pulsarr_timeouts: list[dict] = []

    plex_remove_route = respx.put(
        f"{PLEX_DISCOVER}/actions/removeFromWatchlist",
        params={"ratingKey": "rk-555"},
    ).respond(200)

    def slow_pulsarr_users(request: httpx.Request) -> httpx.Response:
        recorded_pulsarr_timeouts.append(request.extensions.get("timeout") or {})
        # Consume the entire 5s Pulsarr post-removal budget on user resolution.
        now[0] += media_requests.WATCHLIST_REMOVAL_QUOTA_REFRESH_DEADLINE_SECONDS + 0.5
        return httpx.Response(
            200,
            json=[{"id": "p-user-1", "username": viewer.username, "plexId": viewer.plex_user_id}],
        )

    users_route = respx.get("http://pulsarr.test:3003/v1/users/list").mock(
        side_effect=slow_pulsarr_users
    )
    quota_route = respx.get("http://pulsarr.test:3003/v1/quota/users/p-user-1/status").respond(
        200, json={"movies": {"remaining": 2}}
    )

    resp = as_viewer.post(
        "/api/requests/watchlist/remove",
        json={"rating_key": "rk-555", "title": "Dune"},
    )

    assert resp.status_code == 200
    assert resp.json() == {"ok": True, "rating_key": "rk-555", "quota": None}
    assert plex_remove_route.call_count == 1
    assert users_route.call_count == 1
    assert quota_route.call_count == 0
    assert recorded_pulsarr_timeouts[0]["read"] <= (
        media_requests.WATCHLIST_REMOVAL_QUOTA_REFRESH_DEADLINE_SECONDS
    )


@respx.mock
async def test_push_test_succeeds_across_retry_within_interactive_deadline(
    viewer: User,
    db: Session,
    monkeypatch: pytest.MonkeyPatch,
):
    now = [4000.0]
    monkeypatch.setattr(base_mod.time, "monotonic", lambda: now[0])

    sleep_delays: list[float] = []

    async def fake_sleep(delay: float) -> None:
        sleep_delays.append(delay)
        now[0] += delay

    monkeypatch.setattr(push.asyncio, "sleep", fake_sleep)

    endpoint = "https://fcm.googleapis.com/fcm/send/retry-ok"
    db.add(_subscription_for(viewer.id, endpoint))
    db.commit()

    attempt_timeouts: list[dict] = []

    def handler(request: httpx.Request) -> httpx.Response:
        attempt_timeouts.append(request.extensions.get("timeout") or {})
        if len(attempt_timeouts) == 1:
            now[0] += 12.0
            return httpx.Response(503, headers={"Retry-After": "2"})
        now[0] += 3.0
        return httpx.Response(201)

    route = respx.post(endpoint).mock(side_effect=handler)

    delivered = await push.notify_test(viewer.id)

    assert delivered == 1
    assert route.call_count == 2
    assert sleep_delays == [2.0]
    # Attempt 2 timeout must be capped to remaining budget (25 - 14 = 11s < 15s).
    assert attempt_timeouts[1]["read"] == pytest.approx(
        push.INTERACTIVE_TEST_DEADLINE_SECONDS - 14.0
    )
    assert now[0] - 4000.0 < push.INTERACTIVE_TEST_DEADLINE_SECONDS


@respx.mock
async def test_push_test_skips_retry_when_remaining_deadline_cannot_cover_retry_delay(
    viewer: User,
    db: Session,
    monkeypatch: pytest.MonkeyPatch,
):
    now = [5000.0]
    monkeypatch.setattr(base_mod.time, "monotonic", lambda: now[0])

    sleep_delays: list[float] = []

    async def fake_sleep(delay: float) -> None:
        sleep_delays.append(delay)
        now[0] += delay

    monkeypatch.setattr(push.asyncio, "sleep", fake_sleep)

    endpoint = "https://fcm.googleapis.com/fcm/send/retry-exhausted"
    db.add(_subscription_for(viewer.id, endpoint))
    db.commit()

    def slow_transient(_request: httpx.Request) -> httpx.Response:
        # Leave only 3s remaining, which is <= Retry-After: 5.
        now[0] += push.INTERACTIVE_TEST_DEADLINE_SECONDS - 3.0
        return httpx.Response(503, headers={"Retry-After": "5"})

    route = respx.post(endpoint).mock(side_effect=slow_transient)

    delivered = await push.notify_test(viewer.id)

    assert delivered == 0
    assert route.call_count == 1
    assert sleep_delays == []


@respx.mock
def test_push_test_endpoint_returns_delivered_after_transient_retry(
    as_viewer,
    viewer: User,
    db: Session,
):
    endpoint = "https://fcm.googleapis.com/fcm/send/http-retry-ok"
    db.add(_subscription_for(viewer.id, endpoint))
    db.commit()

    calls = 0

    def handler(_request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        if calls == 1:
            return httpx.Response(503, headers={"Retry-After": "0"})
        return httpx.Response(201)

    route = respx.post(endpoint).mock(side_effect=handler)

    resp = as_viewer.post("/api/push/test")

    assert resp.status_code == 200
    assert resp.json() == {"delivered": 1}
    assert route.call_count == 2


@respx.mock
def test_playback_checkup_enforces_shared_deadline_across_both_phases(
    as_viewer,
    viewer: User,
    db: Session,
    monkeypatch: pytest.MonkeyPatch,
):
    now = [6000.0]
    monkeypatch.setattr(base_mod.time, "monotonic", lambda: now[0])
    monkeypatch.setattr(tautulli, "base_url", "http://tautulli.test:8181")
    monkeypatch.setattr(tautulli, "api_key", "tautulli-key")

    viewer.tautulli_user_id = "101"
    db.add(viewer)
    db.commit()

    def slow_history(_request: httpx.Request) -> httpx.Response:
        now[0] += status_router.PLAYBACK_CHECKUP_DEADLINE_SECONDS + 0.5
        return httpx.Response(
            200,
            json={
                "response": {
                    "result": "success",
                    "data": {
                        "data": [
                            {"row_id": 11, "transcode_decision": "transcode", "player": "Chrome"},
                            {"row_id": 12, "transcode_decision": "transcode", "player": "Chrome"},
                        ]
                    },
                }
            },
        )

    history_route = respx.get(
        "http://tautulli.test:8181/api/v2",
        params__contains={"cmd": "get_history"},
    ).mock(side_effect=slow_history)
    stream_route = respx.get(
        "http://tautulli.test:8181/api/v2",
        params__contains={"cmd": "get_stream_data"},
    ).respond(200, json={"response": {"result": "success", "data": {}}})

    resp = as_viewer.get("/api/status/playback-checkup")

    assert resp.status_code == 200
    body = resp.json()
    assert body["issue"] is None
    assert "tautulli" in body["degraded"]
    assert history_route.call_count == 1
    assert stream_route.call_count == 0


@respx.mock
def test_recent_subtitles_enforces_shared_deadline_across_history_and_library_fanout(
    as_viewer,
    viewer: User,
    db: Session,
    monkeypatch: pytest.MonkeyPatch,
):
    now = [7000.0]
    monkeypatch.setattr(base_mod.time, "monotonic", lambda: now[0])
    monkeypatch.setattr(omnisub, "base_url", "http://omnisub.test:8080")
    monkeypatch.setattr(omnisub, "api_key", "omnisub-key")
    monkeypatch.setattr(tautulli, "base_url", "http://tautulli.test:8181")
    monkeypatch.setattr(tautulli, "api_key", "tautulli-key")
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "radarr-key")

    viewer.tautulli_user_id = "202"
    db.add(viewer)
    db.commit()

    def slow_history(_request: httpx.Request) -> httpx.Response:
        now[0] += subtitles_router.RECENT_SUBTITLES_DEADLINE_SECONDS + 0.5
        return httpx.Response(
            200,
            json={
                "response": {
                    "result": "success",
                    "data": {
                        "data": [
                            {"media_type": "movie", "title": "Dune", "year": 2021},
                            {"media_type": "movie", "title": "Arrival", "year": 2016},
                        ]
                    },
                }
            },
        )

    history_route = respx.get(
        "http://tautulli.test:8181/api/v2",
        params__contains={"cmd": "get_history"},
    ).mock(side_effect=slow_history)
    radarr_route = respx.get("http://radarr.test:7878/api/v3/movie").respond(200, json=[])

    resp = as_viewer.get("/api/subtitles/recent")

    assert resp.status_code == 200
    body = resp.json()
    assert body["items"] == []
    assert "radarr" in body["degraded"]
    assert history_route.call_count == 1
    assert radarr_route.call_count == 0
