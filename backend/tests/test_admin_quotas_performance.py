"""Tests for bulk quota caching, bounded Pulsarr fan-out, and short-lived DB sessions."""

from __future__ import annotations

import asyncio
from typing import Any

import pytest
import respx
from sqlmodel import Session, select

from app.agent import handlers
from app.agent.handlers import ToolContext
from app.integrations.pulsarr import (
    _BULK_FALLBACK_CONCURRENCY,
    IntegrationError,
    pulsarr,
)
from app.models import Role, User
from app.routers import admin as admin_router
from app.routers.admin import _MISSING_HELD_CONCURRENCY, admin_quotas


def _enable_pulsarr(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr.test:3003")
    monkeypatch.setattr(pulsarr, "api_key", "pulsarr-secret-key")


def _seed_linked_users(db: Session, count: int, *, prefix: str = "member") -> list[User]:
    users: list[User] = []
    for i in range(1, count + 1):
        u = User(
            plex_uuid=f"uuid-{prefix}-{i}",
            plex_user_id=f"plex-{prefix}-{i}",
            username=f"{prefix}_{i:02d}",
            pulsarr_user_id=str(i),
            role=Role.USER,
            locale="en",
        )
        db.add(u)
        users.append(u)
    db.commit()
    return users


@pytest.mark.asyncio
@respx.mock
async def test_bulk_quota_cache_order_independent_and_invalidation(monkeypatch: pytest.MonkeyPatch):
    """Same user IDs in different orders hit cache; approval mutations invalidate it."""
    _enable_pulsarr(monkeypatch)

    bulk_route = respx.post("http://pulsarr.test:3003/v1/quota/users/status/bulk").respond(
        json={
            "users": [
                {
                    "userId": 1,
                    "quotaStatus": {"quotaLimit": 5, "currentUsage": 1, "exceeded": False},
                },
                {
                    "userId": 2,
                    "quotaStatus": {"quotaLimit": 5, "currentUsage": 2, "exceeded": False},
                },
                {
                    "userId": 3,
                    "quotaStatus": {"quotaLimit": 5, "currentUsage": 3, "exceeded": False},
                },
            ]
        }
    )
    approve_route = respx.post("http://pulsarr.test:3003/v1/approval/requests/99/approve").respond(
        json={"ok": True}
    )
    reject_route = respx.post("http://pulsarr.test:3003/v1/approval/requests/100/reject").respond(
        json={"ok": True}
    )

    first = await pulsarr.get_bulk_quota_status(["3", "1", "2", "1"])
    second = await pulsarr.get_bulk_quota_status([2, 3, 1])

    assert bulk_route.call_count == 1
    assert set(first.keys()) == {"1", "2", "3"}
    assert second == first

    # Explicit cache clear forces a fresh fetch.
    pulsarr._clear_approval_caches()
    await pulsarr.get_bulk_quota_status(["1", "2", "3"])
    assert bulk_route.call_count == 2

    # approve_request invalidates bulk quota cache.
    await pulsarr.approve_request("99")
    assert approve_route.call_count == 1
    await pulsarr.get_bulk_quota_status(["1", "2", "3"])
    assert bulk_route.call_count == 3

    # reject_request invalidates bulk quota cache.
    await pulsarr.reject_request("100")
    assert reject_route.call_count == 1
    await pulsarr.get_bulk_quota_status(["1", "2", "3"])
    assert bulk_route.call_count == 4


@pytest.mark.asyncio
async def test_bulk_quota_inflight_deduplication_across_concurrent_callers(
    monkeypatch: pytest.MonkeyPatch,
):
    """Concurrent callers with identical user IDs in different orders share one in-flight call."""
    _enable_pulsarr(monkeypatch)
    post_calls = 0

    async def slow_bulk(path: str, **_kwargs: Any) -> dict[str, Any]:
        nonlocal post_calls
        post_calls += 1
        await asyncio.sleep(0.03)
        return {
            "users": [
                {
                    "userId": 1,
                    "quotaStatus": {"quotaLimit": 5, "currentUsage": 1, "exceeded": False},
                },
                {
                    "userId": 2,
                    "quotaStatus": {"quotaLimit": 5, "currentUsage": 2, "exceeded": False},
                },
            ]
        }

    monkeypatch.setattr(pulsarr, "post", slow_bulk)

    res_a, res_b = await asyncio.gather(
        pulsarr.get_bulk_quota_status(["2", "1"]),
        pulsarr.get_bulk_quota_status([1, 2, 1]),
    )
    assert post_calls == 1
    assert res_a == res_b
    assert set(res_a.keys()) == {"1", "2"}


@pytest.mark.asyncio
async def test_bulk_quota_does_not_cache_unconfigured_or_empty_failures(
    monkeypatch: pytest.MonkeyPatch,
):
    """Unconfigured client and all-failed fallbacks must not poison the TTL cache."""
    # 1. Unconfigured returns {} without caching.
    monkeypatch.setattr(pulsarr, "base_url", None)
    monkeypatch.setattr(pulsarr, "api_key", None)
    assert await pulsarr.get_bulk_quota_status(["1", "2"]) == {}

    # 2. Configure client, then simulate bulk failure + all per-user failures.
    _enable_pulsarr(monkeypatch)
    attempts = 0

    async def failing_post(path: str, **_kwargs: Any) -> Any:
        raise IntegrationError("pulsarr", "bulk unavailable", status_code=503)

    async def flaky_summary(uid: str, include_watchlist: bool = True) -> dict[str, Any]:
        nonlocal attempts
        attempts += 1
        if attempts <= 2:
            raise RuntimeError("transient failure")
        return {
            "movie": {"used": 1, "limit": 5, "exceeded": False, "pending_held": 0},
            "show": None,
            "any_exceeded": False,
            "movie_exceeded": False,
            "show_exceeded": False,
            "pending_items": [],
            "watchlist_items": [],
        }

    monkeypatch.setattr(pulsarr, "post", failing_post)
    monkeypatch.setattr(pulsarr, "get_user_limit_summary", flaky_summary)

    # First call: both users raise -> returns {} and does NOT cache.
    assert await pulsarr.get_bulk_quota_status(["1", "2"]) == {}
    assert attempts == 2

    # Second call: retries instead of serving a cached empty dict.
    recovered = await pulsarr.get_bulk_quota_status(["1", "2"])
    assert set(recovered.keys()) == {"1", "2"}
    assert attempts == 4


@pytest.mark.asyncio
async def test_bulk_quota_fallback_skips_watchlist_and_caps_concurrency_30_users(
    monkeypatch: pytest.MonkeyPatch,
):
    """Cold fallback for 30 users skips watchlists, runs 3 calls/user, caps concurrency <= 12, and warm cache runs 0 calls."""
    _enable_pulsarr(monkeypatch)
    user_ids = [str(i) for i in range(1, 31)]

    in_flight = 0
    peak_in_flight = 0
    total_http_calls = 0
    watchlist_calls = 0
    bulk_calls = 0

    async def fake_post(path: str, **_kwargs: Any) -> Any:
        nonlocal bulk_calls
        bulk_calls += 1
        raise IntegrationError("pulsarr", "bulk endpoint 404", status_code=404)

    async def fake_get(path: str, params: dict[str, Any] | None = None, **_kwargs: Any) -> Any:
        nonlocal in_flight, peak_in_flight, total_http_calls, watchlist_calls
        if "/watchlist" in path:
            watchlist_calls += 1
        total_http_calls += 1
        in_flight += 1
        peak_in_flight = max(peak_in_flight, in_flight)
        try:
            await asyncio.sleep(0.01)
            if path.endswith("/pending-held-count"):
                return {"movieCount": 1, "showCount": 0}
            if path.endswith("/status"):
                return {
                    "quotaStatus": {
                        "quotaLimit": 5,
                        "currentUsage": 2,
                        "exceeded": False,
                    }
                }
            return {"data": {"items": []}}
        finally:
            in_flight -= 1

    monkeypatch.setattr(pulsarr, "post", fake_post)
    monkeypatch.setattr(pulsarr, "get", fake_get)

    # Cold fallback for 30 users.
    cold_result = await pulsarr.get_bulk_quota_status(user_ids)

    assert len(cold_result) == 30
    assert bulk_calls == 1
    assert watchlist_calls == 0
    # 30 users * 3 calls/user (movie quota, show quota, pending-held-count) = 90 (down from 120).
    assert total_http_calls == 90
    # At most _BULK_FALLBACK_CONCURRENCY (4) users * 3 calls = 12 concurrent requests (down from 120).
    assert peak_in_flight <= _BULK_FALLBACK_CONCURRENCY * 3
    assert peak_in_flight <= 12

    # Warm cache call issues zero upstream HTTP requests.
    calls_before_warm = total_http_calls
    bulk_before_warm = bulk_calls
    warm_result = await pulsarr.get_bulk_quota_status(list(reversed(user_ids)))
    assert warm_result == cold_result
    assert total_http_calls == calls_before_warm
    assert bulk_calls == bulk_before_warm


@pytest.mark.asyncio
@respx.mock
async def test_get_user_limit_summary_default_still_fetches_watchlist(
    monkeypatch: pytest.MonkeyPatch,
):
    """Single-user callers keeping default include_watchlist=True still receive watchlist data."""
    _enable_pulsarr(monkeypatch)
    respx.get(
        "http://pulsarr.test:3003/v1/quota/users/42/status",
        params={"contentType": "movie"},
    ).respond(json={"quotaStatus": {"quotaLimit": 5, "currentUsage": 1, "exceeded": False}})
    respx.get(
        "http://pulsarr.test:3003/v1/quota/users/42/status",
        params={"contentType": "show"},
    ).respond(status_code=404)
    respx.get("http://pulsarr.test:3003/v1/quota/users/42/pending-held-count").respond(
        json={"movieCount": 0, "showCount": 0}
    )
    wl_route = respx.get("http://pulsarr.test:3003/v1/users/42/watchlist").respond(
        json={"data": {"items": [{"title": "Arrival", "media_type": "movie", "status": "held"}]}}
    )

    summary = await pulsarr.get_user_limit_summary("42")
    assert wl_route.call_count == 1
    assert len(summary["watchlist_items"]) == 1
    assert len(summary["pending_items"]) == 1


@pytest.mark.asyncio
async def test_admin_quotas_missing_held_pids_bounded_by_semaphore(
    monkeypatch: pytest.MonkeyPatch,
    db: Session,
    owner: User,
):
    """admin_quotas caps concurrent get_pending_held_count calls at _MISSING_HELD_CONCURRENCY."""
    _enable_pulsarr(monkeypatch)
    owner.pulsarr_user_id = "999"
    db.add(owner)
    db.commit()
    _seed_linked_users(db, 30, prefix="held")

    # Return bulk payloads that lack movie/show/pending_held so all linked users enter missing_held_pids.
    async def fake_bulk(pids: list[str | int]) -> dict[str, dict[str, Any]]:
        return {str(pid): {"rawStatus": "ok"} for pid in pids}

    in_flight = 0
    peak_in_flight = 0
    calls = 0

    async def fake_held(pid: str) -> dict[str, int]:
        nonlocal in_flight, peak_in_flight, calls
        calls += 1
        in_flight += 1
        peak_in_flight = max(peak_in_flight, in_flight)
        try:
            await asyncio.sleep(0.01)
            return {"movie": 1, "show": 2}
        finally:
            in_flight -= 1

    monkeypatch.setattr(pulsarr, "get_bulk_quota_status", fake_bulk)
    monkeypatch.setattr(pulsarr, "get_pending_held_count", fake_held)

    result = await admin_quotas(owner)

    assert result["configured"] is True
    assert calls == 31  # 30 seeded users + owner
    assert peak_in_flight <= _MISSING_HELD_CONCURRENCY
    assert peak_in_flight >= 2  # confirms concurrent execution up to semaphore bound
    for entry in result["users"]:
        assert entry["pending_held"] == {"movie": 1, "show": 2}


@pytest.mark.asyncio
async def test_admin_quotas_releases_sqlite_session_before_upstream_awaits_and_persists_mappings(
    monkeypatch: pytest.MonkeyPatch,
    db: Session,
    owner: User,
):
    """admin_quotas holds zero open SQLite sessions while awaiting Pulsarr calls."""
    _enable_pulsarr(monkeypatch)
    # Create one unmapped user and one already-mapped user.
    unmapped_user = User(
        plex_uuid="uuid-unmapped-1",
        plex_user_id="plex-unmapped-1",
        username="maria",
        pulsarr_user_id=None,
        role=Role.USER,
        locale="en",
    )
    mapped_user = User(
        plex_uuid="uuid-mapped-1",
        plex_user_id="plex-mapped-1",
        username="kostas",
        pulsarr_user_id="20",
        role=Role.USER,
        locale="en",
    )
    owner.pulsarr_user_id = "1"
    db.add(owner)
    db.add(unmapped_user)
    db.add(mapped_user)
    db.commit()

    active_sessions = 0
    sessions_seen_during_upstream: dict[str, int] = {}
    real_session_cls = admin_router.Session

    class TrackingSession(real_session_cls):
        def __enter__(self):
            nonlocal active_sessions
            active_sessions += 1
            return super().__enter__()

        def __exit__(self, exc_type, exc_val, exc_tb):
            nonlocal active_sessions
            try:
                return super().__exit__(exc_type, exc_val, exc_tb)
            finally:
                active_sessions -= 1

    monkeypatch.setattr(admin_router, "Session", TrackingSession)

    async def fake_list_users() -> list[dict[str, Any]]:
        sessions_seen_during_upstream["list_users"] = active_sessions
        return [{"id": 10, "username": "maria", "plex_uuid": "uuid-unmapped-1"}]

    async def fake_bulk(pids: list[str | int]) -> dict[str, dict[str, Any]]:
        sessions_seen_during_upstream["get_bulk_quota_status"] = active_sessions
        # Omit movie/show/pending_held for "20" to trigger get_pending_held_count too.
        return {
            "1": {"movie": {"used": 0, "limit": 5, "exceeded": False, "pending_held": 0}, "show": None},
            "10": {"movie": {"used": 2, "limit": 5, "exceeded": False, "pending_held": 1}, "show": None},
            "20": {"rawStatus": "ok"},
        }

    async def fake_held(pid: str) -> dict[str, int]:
        sessions_seen_during_upstream["get_pending_held_count"] = active_sessions
        return {"movie": 0, "show": 1}

    monkeypatch.setattr(pulsarr, "list_users", fake_list_users)
    monkeypatch.setattr(pulsarr, "get_bulk_quota_status", fake_bulk)
    monkeypatch.setattr(pulsarr, "get_pending_held_count", fake_held)

    res = await admin_quotas(owner, db)

    assert active_sessions == 0
    assert sessions_seen_during_upstream == {
        "list_users": 0,
        "get_bulk_quota_status": 0,
        "get_pending_held_count": 0,
    }
    assert res["configured"] is True

    # Confirm lazy pulsarr_user_id mapping was persisted to SQLite.
    db.expire_all()
    persisted = db.exec(select(User).where(User.username == "maria")).one()
    assert persisted.pulsarr_user_id == "10"

    # Confirm admin_get_all_quotas chat tool works end-to-end with real admin_quotas.
    tool_res = await handlers.admin_get_all_quotas(ToolContext(user=owner, session=db))
    assert tool_res["configured"] is True
    assert tool_res["_widgets"][0]["kind"] == "admin_quotas"
    assert any(u["username"] == "maria" for u in tool_res["users"])


@respx.mock
def test_http_admin_quotas_endpoint_uses_bulk_cache(
    monkeypatch: pytest.MonkeyPatch,
    as_owner,
    db: Session,
    owner: User,
):
    """Repeated GET /api/admin/quotas calls within TTL issue zero additional Pulsarr HTTP calls."""
    _enable_pulsarr(monkeypatch)
    owner.pulsarr_user_id = "1"
    db.add(owner)
    db.commit()
    _seed_linked_users(db, 3, prefix="http")

    bulk_route = respx.post("http://pulsarr.test:3003/v1/quota/users/status/bulk").respond(
        json={
            "users": [
                {
                    "userId": i,
                    "quotaStatus": {"quotaLimit": 5, "currentUsage": 1, "exceeded": False},
                }
                for i in (1, 2, 3)
            ]
        }
    )

    resp1 = as_owner.get("/api/admin/quotas")
    resp2 = as_owner.get("/api/admin/quotas")

    assert resp1.status_code == 200
    assert resp2.status_code == 200
    assert resp1.json() == resp2.json()
    assert bulk_route.call_count == 1
