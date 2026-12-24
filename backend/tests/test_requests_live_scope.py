"""Tests and 60s active-polling benchmark for GET /api/requests/me?scope=live."""

from __future__ import annotations

import json
from datetime import UTC, datetime, timedelta

import pytest
from fastapi.testclient import TestClient
from sqlmodel import Session

from app.config import settings
from app.integrations.arr import radarr, sonarr
from app.integrations.plex import plex
from app.integrations.plex_discover import plex_discover
from app.integrations.pulsarr import pulsarr
from app.integrations.qbittorrent import qbittorrent
from app.models import RequestAudit, User
from app.routers import requests as requests_router
from app.security import COOKIE_NAME, encrypt_token, issue_session


@pytest.fixture
def live_user(db: Session) -> User:
    user = User(
        plex_uuid="uuid-live-scope-user",
        plex_user_id="9101",
        username="liveuser",
        locale="en",
        pulsarr_user_id="pul-9101",
        plex_token_encrypted=encrypt_token("live-plex-token"),
    )
    db.add(user)
    db.commit()
    db.refresh(user)
    return user


def _set_auth_cookie(client: TestClient, user: User) -> None:
    assert user.id is not None
    client.cookies.set(COOKIE_NAME, issue_session(user.id))


def _configure_integrations(monkeypatch, *, counts: dict[str, int]):
    """Stub all upstream integrations and record call counts."""
    monkeypatch.setattr(type(qbittorrent), "configured", property(lambda self: True))
    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(pulsarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(plex), "configured", property(lambda self: True))
    monkeypatch.setattr(settings, "plex_machine_id", "machine-live-test")

    class _FakeAvailability:
        degraded: dict[str, str] = {}
        maintenance: list[str] = []

        def has(self, _title: str) -> bool:
            return True

        def in_library(self, **_kwargs) -> bool:
            return True

        def get_monitored(self, **_kwargs):
            return True

        def get_metadata(self, **_kwargs) -> dict:
            return {"poster": "https://img.example/poster.jpg", "tmdb_id": 438631}

    async def fake_build_availability_index():
        counts["build_availability_index"] += 1
        return _FakeAvailability()

    async def fake_is_media_available_on_server(*, title: str, **_kwargs) -> bool:
        return title != "Dune: Part Two" and not title.startswith("Idle Queued")

    async def fake_is_media_complete_on_server(*, title: str, **_kwargs) -> bool:
        return title != "Dune: Part Two" and not title.startswith("Idle Queued")

    async def fake_warm_plex_lookups(titles, **_kwargs):
        if titles:
            counts["warm_plex_lookups"] += 1

    async def fake_resolve_plex_url(title: str, year=None, media_type=None) -> str | None:
        counts["resolve_plex_url"] += 1
        return f"https://app.plex.tv/desktop/#!/server/machine-live-test/details?key={title}"

    fake_resolve_plex_url.cache_has = lambda *_args, **_kwargs: False  # type: ignore[attr-defined]

    async def fake_watchlist(_token: str):
        counts["plex_discover_watchlist"] += 1
        return [
            {
                "rating_key": f"wl-rk-{i}",
                "title": f"Watchlist Movie {i}",
                "year": 2024,
                "media_type": "movie",
                "thumb": f"https://img.example/wl-{i}.jpg",
            }
            for i in range(50)
        ]

    async def fake_limit_summary(_pid: str, **_kwargs):
        counts["pulsarr_quota"] += 1
        return {
            "any_exceeded": False,
            "movie": {"used": 2, "limit": 10, "exceeded": False},
            "show": {"used": 1, "limit": 5, "exceeded": False},
            "watchlist_items": [
                {"rating_key": f"wl-rk-{i}", "title": f"Watchlist Movie {i}", "media_type": "movie"}
                for i in range(50)
            ],
            "pending_items": [],
        }

    async def fake_downloads(_user):
        counts["downloads"] += 1
        return {
            "available": True,
            "connection_status": "connected",
            "downloads": [
                {
                    "hash": "hash-dune-2",
                    "name": "Dune.Part.Two.2024.2160p",
                    "title": "Dune: Part Two",
                    "clean_title": "Dune: Part Two",
                    "base_title": "Dune: Part Two",
                    "media_type": "movie",
                    "year": 2024,
                    "state": "downloading",
                    "progress": 62.5,
                    "download_speed_human": "18.4 MB/s",
                    "eta_human": "4m 12s",
                    "stuck": False,
                }
            ],
            "degraded": {},
        }

    async def fake_radarr_queue():
        counts["radarr_queue"] += 1
        return []

    async def fake_radarr_tags(_username: str):
        counts["radarr_tags"] += 1
        return {7}

    async def fake_sonarr_queue():
        counts["sonarr_queue"] += 1
        return []

    async def fake_sonarr_tags(_username: str):
        counts["sonarr_tags"] += 1
        return {9}

    monkeypatch.setattr(requests_router, "build_availability_index", fake_build_availability_index)
    monkeypatch.setattr(
        requests_router, "is_media_available_on_server", fake_is_media_available_on_server
    )
    monkeypatch.setattr(
        requests_router, "is_media_complete_on_server", fake_is_media_complete_on_server
    )
    monkeypatch.setattr(requests_router, "warm_plex_lookups", fake_warm_plex_lookups)
    monkeypatch.setattr(requests_router, "_resolve_plex_url", fake_resolve_plex_url)
    monkeypatch.setattr(plex_discover, "get_watchlist", fake_watchlist)
    monkeypatch.setattr(pulsarr, "get_user_limit_summary", fake_limit_summary)
    monkeypatch.setattr(requests_router, "get_filtered_download_telemetry", fake_downloads)
    monkeypatch.setattr(radarr, "get_queue", fake_radarr_queue)
    monkeypatch.setattr(radarr, "get_user_tag_ids", fake_radarr_tags)
    monkeypatch.setattr(sonarr, "get_queue", fake_sonarr_queue)
    monkeypatch.setattr(sonarr, "get_user_tag_ids", fake_sonarr_tags)


def test_live_scope_skips_heavy_upstream_calls(
    client: TestClient, db: Session, live_user: User, monkeypatch
):
    """GET /api/requests/me?scope=live must skip availability index, Plex watchlist,
    Pulsarr quota, warm_plex_lookups, and _resolve_plex_url while returning active items."""
    now = datetime.now(UTC)
    db.add_all(
        [
            RequestAudit(
                user_id=live_user.id,
                username=live_user.username,
                media_type="movie",
                title="Dune: Part Two",
                backend="pulsarr",
                external_id="rk-dune2",
                result="submitted",
                detail=json.dumps({"year": 2024, "tmdb_id": 693134}),
                created_at=now,
            ),
            RequestAudit(
                user_id=live_user.id,
                username=live_user.username,
                media_type="movie",
                title="Idle Queued Movie",
                backend="pulsarr",
                external_id="rk-idle",
                result="submitted",
                created_at=now - timedelta(minutes=5),
            ),
            RequestAudit(
                user_id=live_user.id,
                username=live_user.username,
                media_type="movie",
                title="Completed Movie",
                backend="pulsarr",
                external_id="rk-done",
                result="completed",
                created_at=now - timedelta(hours=1),
            ),
            RequestAudit(
                user_id=live_user.id,
                username=live_user.username,
                media_type="movie",
                title="Cancelled Movie",
                backend="pulsarr",
                external_id="rk-cancel",
                result="cancelled",
                created_at=now - timedelta(hours=2),
            ),
        ]
    )
    db.commit()

    counts = {
        "build_availability_index": 0,
        "plex_discover_watchlist": 0,
        "pulsarr_quota": 0,
        "warm_plex_lookups": 0,
        "resolve_plex_url": 0,
        "downloads": 0,
        "radarr_queue": 0,
        "radarr_tags": 0,
        "sonarr_queue": 0,
        "sonarr_tags": 0,
    }
    _configure_integrations(monkeypatch, counts=counts)
    _set_auth_cookie(client, live_user)

    resp = client.get("/api/requests/me?scope=live")
    assert resp.status_code == 200
    body = resp.json()

    assert body["scope"] == "live"
    assert body["quota"] is None
    assert body["has_more"] is False
    assert body["degraded"] == {}
    assert body["maintenance"] == []

    # Heavy catalog/watchlist/quota/deep-link calls must all be skipped
    assert counts["build_availability_index"] == 0
    assert counts["plex_discover_watchlist"] == 0
    assert counts["pulsarr_quota"] == 0
    assert counts["warm_plex_lookups"] == 0
    assert counts["resolve_plex_url"] == 0

    # Live telemetry calls still ran
    assert counts["downloads"] == 1
    assert counts["radarr_queue"] == 1
    assert counts["sonarr_queue"] == 1

    # Only the active downloading item is returned (completed, cancelled, and idle queued omitted)
    assert len(body["requests"]) == 1
    item = body["requests"][0]
    assert item["title"] == "Dune: Part Two"
    assert item["status"] == "downloading"
    assert item["progress"] == 62.5
    assert item["download_speed"] == "18.4 MB/s"
    assert item["eta"] == "4m 12s"
    assert item["plex_url"] is None


def test_live_scope_includes_arr_queue_importing_stuck_and_watchlist_only_queue_items(
    client: TestClient, db: Session, live_user: User, monkeypatch
):
    """scope=live returns user-filtered Radarr/Sonarr queue items (importing/stuck) for
    both audited requests and unmatched watchlist-only items."""
    now = datetime.now(UTC)
    db.add(
        RequestAudit(
            user_id=live_user.id,
            username=live_user.username,
            media_type="show",
            title="Severance",
            backend="pulsarr",
            external_id="rk-sev",
            result="submitted",
            created_at=now,
        )
    )
    db.commit()

    counts = {
        "build_availability_index": 0,
        "plex_discover_watchlist": 0,
        "pulsarr_quota": 0,
        "warm_plex_lookups": 0,
        "resolve_plex_url": 0,
        "downloads": 0,
        "radarr_queue": 0,
        "radarr_tags": 0,
        "sonarr_queue": 0,
        "sonarr_tags": 0,
    }
    _configure_integrations(monkeypatch, counts=counts)

    async def empty_downloads(_user):
        counts["downloads"] += 1
        return {"available": True, "connection_status": "connected", "downloads": [], "degraded": {}}

    async def fake_radarr_queue():
        counts["radarr_queue"] += 1
        return [
            {
                "id": 501,
                "title": "Oppenheimer.2023.2160p",
                "status": "completed",
                "trackedDownloadState": "importPending",
                "size": 1000,
                "sizeleft": 0,
                "timeleft": "00:00:00",
                "movie": {"title": "Oppenheimer", "year": 2023, "tmdbId": 872585, "tags": [7]},
            },
            {
                "id": 502,
                "title": "Other.Users.Movie.2023",
                "status": "downloading",
                "size": 1000,
                "sizeleft": 500,
                "movie": {"title": "Other Users Movie", "year": 2023, "tmdbId": 999, "tags": [99]},
            },
        ]

    async def fake_sonarr_queue():
        counts["sonarr_queue"] += 1
        return [
            {
                "id": 601,
                "title": "Severance.S02E01",
                "status": "warning",
                "trackedDownloadStatus": "warning",
                "trackedDownloadState": "importBlocked",
                "statusMessages": [{"title": "Manual import needed", "messages": ["No files found"]}],
                "size": 1000,
                "sizeleft": 0,
                "series": {"title": "Severance", "year": 2022, "tvdbId": 371980, "tags": [9]},
                "episode": {"seasonNumber": 2},
            }
        ]

    monkeypatch.setattr(requests_router, "get_filtered_download_telemetry", empty_downloads)
    monkeypatch.setattr(radarr, "get_queue", fake_radarr_queue)
    monkeypatch.setattr(sonarr, "get_queue", fake_sonarr_queue)
    _set_auth_cookie(client, live_user)

    resp = client.get("/api/requests/me?scope=live")
    assert resp.status_code == 200
    items = resp.json()["requests"]

    by_title = {it["title"]: it for it in items}
    assert set(by_title.keys()) == {"Severance", "Oppenheimer"}
    assert by_title["Severance"]["status"] == "stuck"
    assert by_title["Oppenheimer"]["status"] == "importing"
    assert by_title["Oppenheimer"]["tmdb_id"] == 872585
    assert "Other Users Movie" not in by_title


def test_default_full_scope_preserves_exact_schema_and_behavior(
    client: TestClient, db: Session, live_user: User, monkeypatch
):
    """Default GET /api/requests/me (scope=full) keeps the exact 5-key schema and behavior."""
    now = datetime.now(UTC)
    db.add_all(
        [
            RequestAudit(
                user_id=live_user.id,
                username=live_user.username,
                media_type="movie",
                title="Dune: Part Two",
                backend="pulsarr",
                external_id="rk-dune2",
                result="submitted",
                created_at=now,
            ),
            RequestAudit(
                user_id=live_user.id,
                username=live_user.username,
                media_type="movie",
                title="Arrival",
                backend="pulsarr",
                external_id="rk-arrival",
                result="completed",
                created_at=now - timedelta(hours=1),
            ),
        ]
    )
    db.commit()

    counts = {
        "build_availability_index": 0,
        "plex_discover_watchlist": 0,
        "pulsarr_quota": 0,
        "warm_plex_lookups": 0,
        "resolve_plex_url": 0,
        "downloads": 0,
        "radarr_queue": 0,
        "radarr_tags": 0,
        "sonarr_queue": 0,
        "sonarr_tags": 0,
    }
    _configure_integrations(monkeypatch, counts=counts)
    _set_auth_cookie(client, live_user)

    resp = client.get("/api/requests/me")
    assert resp.status_code == 200
    body = resp.json()

    assert set(body.keys()) == {"requests", "quota", "has_more", "degraded", "maintenance"}
    assert body["quota"] is not None
    assert counts["build_availability_index"] == 1
    assert counts["plex_discover_watchlist"] == 1
    assert counts["pulsarr_quota"] == 1
    assert counts["resolve_plex_url"] >= 1

    by_title = {it["title"]: it for it in body["requests"]}
    assert by_title["Dune: Part Two"]["status"] == "downloading"
    assert by_title["Arrival"]["status"] == "completed"
    assert by_title["Arrival"]["plex_url"] is not None
    assert "Watchlist Movie 0" in by_title


def test_active_60s_polling_benchmark_before_vs_after(
    client: TestClient, db: Session, live_user: User, monkeypatch
):
    """Compare 60s of active 10s polling (6 ticks) before (6x full) vs after (1x full + 5x live).

    Confirms zero watchlist, quota, full-library, and Plex deep-link calls during live ticks
    and substantial payload reduction.
    """
    now = datetime.now(UTC)
    db.add(
        RequestAudit(
            user_id=live_user.id,
            username=live_user.username,
            media_type="movie",
            title="Dune: Part Two",
            backend="pulsarr",
            external_id="rk-dune2",
            result="submitted",
            created_at=now,
        )
    )
    for i in range(49):
        db.add(
            RequestAudit(
                user_id=live_user.id,
                username=live_user.username,
                media_type="movie",
                title=f"Historical Movie {i}",
                backend="pulsarr",
                external_id=f"rk-hist-{i}",
                result="completed",
                created_at=now - timedelta(hours=i + 1),
            )
        )
    db.commit()

    def _zero_counts() -> dict[str, int]:
        return {
            "build_availability_index": 0,
            "plex_discover_watchlist": 0,
            "pulsarr_quota": 0,
            "warm_plex_lookups": 0,
            "resolve_plex_url": 0,
            "downloads": 0,
            "radarr_queue": 0,
            "radarr_tags": 0,
            "sonarr_queue": 0,
            "sonarr_tags": 0,
        }

    _set_auth_cookie(client, live_user)

    # BEFORE: 6 x scope=full polls over 60s
    before_counts = _zero_counts()
    _configure_integrations(monkeypatch, counts=before_counts)
    before_bytes = 0
    for _ in range(6):
        r = client.get("/api/requests/me")
        assert r.status_code == 200
        before_bytes += len(r.content)

    # AFTER: 1 x scope=full on mount + 5 x scope=live over 60s
    after_mount_counts = _zero_counts()
    _configure_integrations(monkeypatch, counts=after_mount_counts)
    mount_resp = client.get("/api/requests/me")
    assert mount_resp.status_code == 200
    mount_bytes = len(mount_resp.content)

    after_live_counts = _zero_counts()
    _configure_integrations(monkeypatch, counts=after_live_counts)
    live_bytes = 0
    for _ in range(5):
        r = client.get("/api/requests/me?scope=live")
        assert r.status_code == 200
        live_bytes += len(r.content)

    after_total_bytes = mount_bytes + live_bytes

    # Zero heavy calls during all 5 live ticks
    assert after_live_counts["build_availability_index"] == 0
    assert after_live_counts["plex_discover_watchlist"] == 0
    assert after_live_counts["pulsarr_quota"] == 0
    assert after_live_counts["resolve_plex_url"] == 0
    assert after_live_counts["warm_plex_lookups"] == 0

    # Before ran them on every tick
    assert before_counts["build_availability_index"] == 6
    assert before_counts["plex_discover_watchlist"] == 6
    assert before_counts["pulsarr_quota"] == 6

    # Live payload is drastically smaller than full payload (>90% smaller per tick, >75% over 60s)
    avg_live_bytes = live_bytes / 5
    assert avg_live_bytes < mount_bytes * 0.10, (
        f"Expected live payload ({avg_live_bytes:.0f}B) < 10% of full ({mount_bytes}B)"
    )
    assert after_total_bytes < before_bytes * 0.25, (
        f"Expected 60s total ({after_total_bytes}B) < 25% of before ({before_bytes}B)"
    )
