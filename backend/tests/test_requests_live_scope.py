"""Tests and 60s active-polling benchmark for GET /api/requests/me?scope=live."""

from __future__ import annotations

import json
from datetime import UTC, datetime, timedelta

import pytest
from fastapi.testclient import TestClient
from sqlmodel import Session

from app.config import settings
from app.integrations.arr import radarr, sonarr
from app.integrations.base import IntegrationError, ServiceMaintenanceError
from app.integrations.plex import plex
from app.integrations.plex_discover import plex_discover
from app.integrations.pulsarr import pulsarr
from app.integrations.qbittorrent import qbittorrent
from app.models import RequestAudit, Role, User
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


def test_live_scope_ranks_stuck_episode_ahead_of_earlier_queued_episode(
    client: TestClient, live_user: User, monkeypatch
):
    """When user_sonarr_queue has a queued episode before a stuck episode for the same show,
    GET /api/requests/me?scope=live must pick the highest-severity stuck episode and retain
    full stuck diagnostics across consecutive live polls."""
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

    async def fake_sonarr_queue():
        counts["sonarr_queue"] += 1
        return [
            {
                "id": 701,
                "title": "Severance.S02E01.1080p",
                "status": "queued",
                "trackedDownloadStatus": "ok",
                "trackedDownloadState": "downloading",
                "size": 2000,
                "sizeleft": 2000,
                "series": {"title": "Severance", "year": 2022, "tvdbId": 371980, "tags": [9]},
                "episode": {"seasonNumber": 2},
            },
            {
                "id": 702,
                "title": "Severance.S02E02.1080p",
                "status": "warning",
                "trackedDownloadStatus": "warning",
                "trackedDownloadState": "importBlocked",
                "statusMessages": [
                    {"title": "Manual import needed", "messages": ["Found matching series via grab history, but release was matched to series by ID"]}
                ],
                "size": 2000,
                "sizeleft": 0,
                "series": {"title": "Severance", "year": 2022, "tvdbId": 371980, "tags": [9]},
                "episode": {"seasonNumber": 2},
            },
            {
                "id": 703,
                "title": "Severance.S02E03.1080p",
                "status": "downloading",
                "trackedDownloadStatus": "ok",
                "trackedDownloadState": "downloading",
                "size": 2000,
                "sizeleft": 500,
                "series": {"title": "Severance", "year": 2022, "tvdbId": 371980, "tags": [9]},
                "episode": {"seasonNumber": 2},
            },
        ]

    monkeypatch.setattr(requests_router, "get_filtered_download_telemetry", empty_downloads)
    monkeypatch.setattr(sonarr, "get_queue", fake_sonarr_queue)
    _set_auth_cookie(client, live_user)

    for _ in range(2):
        resp = client.get("/api/requests/me?scope=live")
        assert resp.status_code == 200
        items = resp.json()["requests"]
        assert len(items) == 1
        item = items[0]
        assert item["id"] == "sonarr-q-702"
        assert item["title"] == "Severance"
        assert item["status"] == "stuck"
        assert item["stuck_reason"]
        assert item["stuck_message"]
        assert item["stuck_for_seconds"] is not None


def test_live_scope_ranks_importing_and_downloading_ahead_of_queued(
    client: TestClient, live_user: User, monkeypatch
):
    """When Radarr or Sonarr queues contain an importing or downloading record after a
    queued record for the same title, scope=live emits the active record."""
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
                "id": 801,
                "title": "Oppenheimer.2023.1080p",
                "status": "queued",
                "size": 1000,
                "sizeleft": 1000,
                "movie": {"title": "Oppenheimer", "year": 2023, "tmdbId": 872585, "tags": [7]},
            },
            {
                "id": 802,
                "title": "Oppenheimer.2023.2160p",
                "status": "completed",
                "trackedDownloadState": "importPending",
                "size": 1000,
                "sizeleft": 0,
                "movie": {"title": "Oppenheimer", "year": 2023, "tmdbId": 872585, "tags": [7]},
            },
        ]

    async def fake_sonarr_queue():
        counts["sonarr_queue"] += 1
        return [
            {
                "id": 901,
                "title": "Andor.S02E01.1080p",
                "status": "queued",
                "size": 1000,
                "sizeleft": 1000,
                "series": {"title": "Andor", "year": 2022, "tvdbId": 393189, "tags": [9]},
                "episode": {"seasonNumber": 2},
            },
            {
                "id": 902,
                "title": "Andor.S02E02.1080p",
                "status": "downloading",
                "trackedDownloadState": "downloading",
                "size": 1000,
                "sizeleft": 400,
                "series": {"title": "Andor", "year": 2022, "tvdbId": 393189, "tags": [9]},
                "episode": {"seasonNumber": 2},
            },
        ]

    monkeypatch.setattr(requests_router, "get_filtered_download_telemetry", empty_downloads)
    monkeypatch.setattr(radarr, "get_queue", fake_radarr_queue)
    monkeypatch.setattr(sonarr, "get_queue", fake_sonarr_queue)
    _set_auth_cookie(client, live_user)

    resp = client.get("/api/requests/me?scope=live")
    assert resp.status_code == 200
    by_title = {it["title"]: it for it in resp.json()["requests"]}
    assert by_title["Oppenheimer"]["id"] == "radarr-q-802"
    assert by_title["Oppenheimer"]["status"] == "importing"
    assert by_title["Andor"]["id"] == "sonarr-q-902"
    assert by_title["Andor"]["status"] == "downloading"
    assert by_title["Andor"]["progress"] == 60.0


def test_cancel_synthetic_radarr_and_sonarr_queue_ids_succeeds_and_cleans_up(
    client: TestClient, db: Session, live_user: User, monkeypatch
):
    """POST /api/requests/radarr-q-<id>/cancel and sonarr-q-<id>/cancel return HTTP 200,
    tear down all authorized queue records for the matched title, clean up lingering
    qBittorrent torrents and Plex watchlist entries, and mark matching audits cancelled."""
    now = datetime.now(UTC)
    radarr_audit = RequestAudit(
        user_id=live_user.id,
        username=live_user.username,
        media_type="movie",
        title="Oppenheimer",
        backend="pulsarr",
        external_id="rk-opp",
        result="submitted",
        created_at=now,
    )
    sonarr_audit = RequestAudit(
        user_id=live_user.id,
        username=live_user.username,
        media_type="show",
        title="Severance",
        backend="pulsarr",
        external_id="rk-sev",
        result="submitted",
        created_at=now,
    )
    db.add_all([radarr_audit, sonarr_audit])
    db.commit()
    db.refresh(radarr_audit)
    db.refresh(sonarr_audit)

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

    deleted_radarr_ids: list[int] = []
    deleted_sonarr_ids: list[int] = []
    deleted_qb_hashes: list[str] = []
    removed_watchlist_keys: list[str] = []

    async def fake_radarr_queue():
        return [
            {
                "id": 501,
                "downloadId": "HASH-OPP-ARR",
                "title": "Oppenheimer.2023.2160p",
                "status": "completed",
                "trackedDownloadState": "importPending",
                "movie": {"title": "Oppenheimer", "year": 2023, "tmdbId": 872585, "tags": [7]},
            },
            {
                "id": 502,
                "downloadId": "HASH-OTHER-MOVIE",
                "title": "Other.Movie.2023",
                "status": "downloading",
                "movie": {"title": "Other Movie", "year": 2023, "tmdbId": 111, "tags": [7]},
            },
        ]

    async def fake_sonarr_queue():
        return [
            {
                "id": 601,
                "downloadId": "HASH-SEV-EP1",
                "title": "Severance.S02E01",
                "status": "queued",
                "series": {"title": "Severance", "year": 2022, "tvdbId": 371980, "tags": [9]},
            },
            {
                "id": 602,
                "downloadId": "HASH-SEV-EP2",
                "title": "Severance.S02E02",
                "status": "warning",
                "trackedDownloadState": "importBlocked",
                "series": {"title": "Severance", "year": 2022, "tvdbId": 371980, "tags": [9]},
            },
            {
                "id": 603,
                "downloadId": "HASH-SEV-OTHER-USER",
                "title": "Severance.S02E03",
                "status": "downloading",
                "series": {"title": "Severance", "year": 2022, "tvdbId": 371980, "tags": [99]},
            },
        ]

    async def fake_radarr_delete_items(queue_ids, *, deleted_ids=None, **_kwargs):
        deleted_radarr_ids.extend(queue_ids)
        if deleted_ids is not None:
            deleted_ids.extend(queue_ids)
        return True

    async def fake_sonarr_delete_items(queue_ids, *, deleted_ids=None, **_kwargs):
        deleted_sonarr_ids.extend(queue_ids)
        if deleted_ids is not None:
            deleted_ids.extend(queue_ids)
        return True

    async def fake_downloads(_user):
        return {
            "available": True,
            "connection_status": "connected",
            "downloads": [
                {
                    "hash": "hash-opp-arr",
                    "name": "Oppenheimer.2023.2160p",
                    "base_title": "Oppenheimer",
                    "media_type": "movie",
                    "state": "downloading",
                },
                {
                    "hash": "hash-opp-lingering",
                    "name": "Oppenheimer.2023.REMUX",
                    "base_title": "Oppenheimer",
                    "media_type": "movie",
                    "state": "downloading",
                },
            ],
            "degraded": {},
        }

    async def fake_qb_delete_torrents(hashes, **_kwargs):
        deleted_qb_hashes.extend(hashes)
        return True

    async def fake_watchlist(_token: str):
        return [
            {"rating_key": "rk-opp", "title": "Oppenheimer", "media_type": "movie"},
            {"rating_key": "rk-sev", "title": "Severance", "media_type": "show"},
        ]

    async def fake_remove_watchlist(rk: str, _token: str):
        removed_watchlist_keys.append(rk)

    monkeypatch.setattr(radarr, "get_queue", fake_radarr_queue)
    monkeypatch.setattr(sonarr, "get_queue", fake_sonarr_queue)
    monkeypatch.setattr(radarr, "delete_queue_items", fake_radarr_delete_items)
    monkeypatch.setattr(sonarr, "delete_queue_items", fake_sonarr_delete_items)
    monkeypatch.setattr(requests_router, "get_filtered_download_telemetry", fake_downloads)
    monkeypatch.setattr(qbittorrent, "delete_torrents", fake_qb_delete_torrents)
    monkeypatch.setattr(plex_discover, "get_watchlist", fake_watchlist)
    monkeypatch.setattr(plex_discover, "remove_from_watchlist", fake_remove_watchlist)
    _set_auth_cookie(client, live_user)

    # Cancel Radarr synthetic ID
    r_resp = client.post("/api/requests/radarr-q-501/cancel")
    assert r_resp.status_code == 200
    assert r_resp.json()["ok"] is True
    assert r_resp.json()["status"] == "cancelled"
    assert deleted_radarr_ids == [501]
    assert deleted_qb_hashes == ["hash-opp-lingering"]
    assert "rk-opp" in removed_watchlist_keys

    # Cancel Sonarr synthetic ID: removes both authorized episodes (601, 602) but NOT other user's 603
    s_resp = client.post("/api/requests/sonarr-q-602/cancel")
    assert s_resp.status_code == 200
    assert s_resp.json()["ok"] is True
    assert s_resp.json()["status"] == "cancelled"
    assert sorted(deleted_sonarr_ids) == [601, 602]
    assert "rk-sev" in removed_watchlist_keys

    db.expire_all()
    assert db.get(RequestAudit, radarr_audit.id).result == "cancelled"
    assert db.get(RequestAudit, sonarr_audit.id).result == "cancelled"

    # Normalized title fallback also resolves and deletes matching queue item
    deleted_radarr_ids.clear()
    fallback_resp = client.post("/api/requests/radarr-q-oppenheimer/cancel")
    assert fallback_resp.status_code == 200
    assert deleted_radarr_ids == [501]


def test_cancel_synthetic_arr_queue_id_enforces_ownership_isolation(
    client: TestClient, db: Session, live_user: User, monkeypatch
):
    """Non-admin users calling cancel on another user's radarr-q-* or sonarr-q-* receive
    HTTP 404 request_not_found and delete nothing; admins can cancel any item without
    touching their own Plex watchlist for unowned items."""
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

    deleted_radarr_ids: list[int] = []
    deleted_sonarr_ids: list[int] = []
    removed_watchlist_keys: list[str] = []

    async def fake_radarr_queue():
        return [
            {
                "id": 502,
                "title": "Other.Users.Movie.2023",
                "status": "downloading",
                "movie": {"title": "Other Users Movie", "year": 2023, "tmdbId": 999, "tags": [99]},
            }
        ]

    async def fake_sonarr_queue():
        return [
            {
                "id": 602,
                "title": "Other.Users.Show.S01E01",
                "status": "downloading",
                "series": {"title": "Other Users Show", "year": 2024, "tvdbId": 888, "tags": [99]},
            }
        ]

    async def fake_radarr_delete_items(queue_ids, *, deleted_ids=None, **_kwargs):
        deleted_radarr_ids.extend(queue_ids)
        if deleted_ids is not None:
            deleted_ids.extend(queue_ids)
        return True

    async def fake_sonarr_delete_items(queue_ids, *, deleted_ids=None, **_kwargs):
        deleted_sonarr_ids.extend(queue_ids)
        if deleted_ids is not None:
            deleted_ids.extend(queue_ids)
        return True

    async def fake_downloads(_user):
        return {"available": True, "connection_status": "connected", "downloads": [], "degraded": {}}

    async def fake_watchlist(_token: str):
        return [{"rating_key": "rk-other-show", "title": "Other Users Show", "media_type": "show"}]

    async def fake_remove_watchlist(rk: str, _token: str):
        removed_watchlist_keys.append(rk)

    monkeypatch.setattr(radarr, "get_queue", fake_radarr_queue)
    monkeypatch.setattr(sonarr, "get_queue", fake_sonarr_queue)
    monkeypatch.setattr(radarr, "delete_queue_items", fake_radarr_delete_items)
    monkeypatch.setattr(sonarr, "delete_queue_items", fake_sonarr_delete_items)
    monkeypatch.setattr(requests_router, "get_filtered_download_telemetry", fake_downloads)
    monkeypatch.setattr(plex_discover, "get_watchlist", fake_watchlist)
    monkeypatch.setattr(plex_discover, "remove_from_watchlist", fake_remove_watchlist)
    _set_auth_cookie(client, live_user)

    r_resp = client.post("/api/requests/radarr-q-502/cancel")
    assert r_resp.status_code == 404
    assert r_resp.json()["error_code"] == "request_not_found"

    s_resp = client.post("/api/requests/sonarr-q-602/cancel")
    assert s_resp.status_code == 404
    assert s_resp.json()["error_code"] == "request_not_found"

    assert deleted_radarr_ids == []
    assert deleted_sonarr_ids == []
    assert removed_watchlist_keys == []

    # Admin user can cancel another user's tagged item, without touching admin's watchlist
    admin_user = User(
        plex_uuid="uuid-live-admin",
        plex_user_id="9102",
        username="liveadmin",
        role=Role.ADMIN,
        locale="en",
        plex_token_encrypted=encrypt_token("admin-plex-token"),
    )
    db.add(admin_user)
    db.commit()
    db.refresh(admin_user)
    _set_auth_cookie(client, admin_user)

    admin_resp = client.post("/api/requests/sonarr-q-602/cancel")
    assert admin_resp.status_code == 200
    assert deleted_sonarr_ids == [602]
    assert removed_watchlist_keys == []


def test_cancel_synthetic_arr_queue_id_maps_maintenance_and_integration_errors(
    client: TestClient, live_user: User, monkeypatch
):
    """ServiceMaintenanceError and IntegrationError from Radarr/Sonarr queue lookups and
    deletions map to structured 503/502 responses instead of HTTP 404."""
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

    # 1. Lookup raises ServiceMaintenanceError -> HTTP 503 service_maintenance
    async def radarr_queue_maintenance():
        raise ServiceMaintenanceError("radarr")

    monkeypatch.setattr(radarr, "get_queue", radarr_queue_maintenance)
    resp = client.post("/api/requests/radarr-q-501/cancel")
    assert resp.status_code == 503
    assert resp.json()["error_code"] == "service_in_maintenance"

    # 2. Lookup raises generic IntegrationError -> HTTP 502 download_cancel_failed
    async def sonarr_queue_error():
        raise IntegrationError("Sonarr unreachable", service="sonarr")

    monkeypatch.setattr(sonarr, "get_queue", sonarr_queue_error)
    resp = client.post("/api/requests/sonarr-q-601/cancel")
    assert resp.status_code == 502
    assert resp.json()["error_code"] == "download_cancel_failed"

    # 3. Lookup succeeds, deletion raises ServiceMaintenanceError -> HTTP 503 service_in_maintenance
    async def radarr_queue_ok():
        return [
            {
                "id": 501,
                "title": "Oppenheimer.2023.2160p",
                "status": "downloading",
                "movie": {"title": "Oppenheimer", "year": 2023, "tmdbId": 872585, "tags": [7]},
            }
        ]

    async def radarr_delete_maintenance(_ids, **_kwargs):
        raise ServiceMaintenanceError("radarr")

    monkeypatch.setattr(radarr, "get_queue", radarr_queue_ok)
    monkeypatch.setattr(radarr, "delete_queue_items", radarr_delete_maintenance)
    resp = client.post("/api/requests/radarr-q-501/cancel")
    assert resp.status_code == 503
    assert resp.json()["error_code"] == "service_in_maintenance"

    # 4. Lookup succeeds, deletion raises IntegrationError -> HTTP 502 download_cancel_failed
    async def radarr_delete_error(_ids, **_kwargs):
        raise IntegrationError("Radarr delete failed", service="radarr")

    monkeypatch.setattr(radarr, "delete_queue_items", radarr_delete_error)
    resp = client.post("/api/requests/radarr-q-501/cancel")
    assert resp.status_code == 502
    assert resp.json()["error_code"] == "download_cancel_failed"

