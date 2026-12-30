"""Tests for Wave 2 Pillar 3 integration & telemetry hardening."""

from __future__ import annotations

import asyncio
import time
from datetime import UTC, datetime, timedelta
from typing import Any

import pytest

from app import media_requests, subtitles
from app.integrations.arr import SonarrClient
from app.integrations.base import (
    CircuitBreakerOpenError,
    IntegrationError,
    ServiceMaintenanceError,
    get_active_deadline,
    scoped_deadline,
)
from app.integrations.download_health import (
    DOWNLOAD_ERROR,
    IMPORT_STUCK,
    NO_SEEDS,
    _tracker,
    diagnose,
)
from app.integrations.downloads import _is_active_download
from app.integrations.maintainerr import MaintainerrClient
from app.integrations.plex import PlexClient, plex
from app.integrations.qbittorrent import QBittorrentClient, _scoped_qb_deadline
from app.integrations.tautulli import TautulliClient
from app.models import SubtitleRequest, User
from sqlmodel import Session


def test_qbittorrent_parser_preserves_zero_seeds_and_peers():
    """num_seeds=0 must NOT fall back to stale num_complete swarm count."""
    client = QBittorrentClient()
    parsed = client._parse_torrent(
        {
            "hash": "abc123",
            "name": "Movie.2025.1080p",
            "state": "stalledDL",
            "progress": 0.25,
            "dlspeed": 0,
            "num_seeds": 0,
            "num_complete": 12,
            "num_leechs": 0,
            "num_incomplete": 5,
        }
    )
    assert parsed["seeds"] == 0
    assert parsed["peers"] == 0

    # When num_seeds is absent (None), fallback to num_complete still works.
    fallback = client._parse_torrent(
        {
            "hash": "def456",
            "name": "Movie.2025.1080p",
            "state": "downloading",
            "progress": 0.5,
            "num_complete": 7,
            "num_incomplete": 3,
        }
    )
    assert fallback["seeds"] == 7
    assert fallback["peers"] == 3


def test_moving_and_checking_downloads_retained_at_100_percent():
    """Torrents in moving or checking states at 100% progress must remain active."""
    assert _is_active_download({"state": "moving", "raw_state": "moving", "progress": 100.0}) is True
    assert _is_active_download({"state": "checking", "raw_state": "checkingUP", "progress": 100.0}) is True
    assert _is_active_download({"state": "seeding", "raw_state": "stalledUP", "progress": 100.0}) is False


def test_diagnose_merges_arr_and_torrent_verdicts_by_severity():
    """A hard qBittorrent error must outrank a soft grace-buffered Arr verdict."""
    _tracker.reset()
    verdict = diagnose(
        identity="merge-severity-test",
        arr_record={"trackedDownloadState": "importPending", "status": "completed"},
        torrent={"state": "error", "raw_state": "missingFiles", "progress": 50.0},
    )
    assert verdict is not None
    assert verdict["reason"] == DOWNLOAD_ERROR
    assert verdict["reason"] != IMPORT_STUCK


def test_tautulli_reset_recovery_state_clears_root_cache():
    """reset_recovery_state() clears both breaker state and negative root-discovery cache."""
    client = TautulliClient()
    client._record_failed_root_discovery("http://tautulli:8181")
    assert client._is_root_discovery_negatively_cached("http://tautulli:8181") is True
    client.reset_recovery_state()
    assert client._is_root_discovery_negatively_cached("http://tautulli:8181") is False


@pytest.mark.asyncio
async def test_plex_batch_fallback_only_runs_on_4xx_client_errors(monkeypatch: pytest.MonkeyPatch):
    """5xx / timeout batch errors must NOT amplify into N individual get_metadata calls."""
    client = PlexClient()
    client.base_url = "http://plex:32400"
    client.token = "tok"
    client.get_metadata.cache_clear()

    per_item_calls = 0

    async def fake_get_metadata(rk: str) -> dict[str, Any] | None:
        nonlocal per_item_calls
        per_item_calls += 1
        return {"title": f"Item {rk}", "year": 2025, "media_type": "movie"}

    async def fail_503(_path: str, **_kwargs: Any) -> Any:
        raise IntegrationError("plex", "HTTP 503", status_code=503)

    monkeypatch.setattr(client, "get", fail_503)
    monkeypatch.setattr(client, "get_metadata", fake_get_metadata)

    with pytest.raises(IntegrationError):
        await client.get_metadata_batch(["1", "2", "3"])
    assert per_item_calls == 0

    # On 400/404 client error, per-item fallback DOES run.
    async def fail_404(_path: str, **_kwargs: Any) -> Any:
        raise IntegrationError("plex", "HTTP 404", status_code=404)

    monkeypatch.setattr(client, "get", fail_404)
    res = await client.get_metadata_batch(["1", "2"])
    assert per_item_calls == 2
    assert set(res.keys()) == {"1", "2"}


@pytest.mark.asyncio
async def test_sonarr_describe_enforces_parent_series_monitored_for_season(
    monkeypatch: pytest.MonkeyPatch,
):
    """If parent series is unmonitored, season lookup must report monitored=False."""
    client = SonarrClient()
    client.base_url = "http://sonarr:8989"
    client.api_key = "key"

    async def fake_resolve(_term: str):
        return (
            {"title": "Severance", "media_type": "show", "in_library": True},
            {
                "id": 10,
                "title": "Severance",
                "monitored": False,
                "statistics": {"episodeCount": 10, "episodeFileCount": 0, "percentOfEpisodes": 0},
                "seasons": [
                    {
                        "seasonNumber": 2,
                        "monitored": True,
                        "statistics": {"episodeFileCount": 0, "totalEpisodeCount": 10, "percentOfEpisodes": 0},
                    }
                ],
            },
            [],
        )

    monkeypatch.setattr(client, "_resolve_describe_base", fake_resolve)
    desc = await client.describe("Severance", season=2)
    assert desc is not None
    assert desc["monitored"] is False
    assert desc["seasons"][0]["monitored"] is False
    assert desc["seasons"][0]["parent_monitored"] is False


def test_unified_deadline_propagates_to_qbittorrent():
    """Outer scoped_deadline propagates into _scoped_qb_deadline without extending."""
    assert get_active_deadline() is None
    with scoped_deadline(1.0) as outer:
        with _scoped_qb_deadline(12.0) as qb_dl:
            assert qb_dl <= outer + 1e-6


@pytest.mark.asyncio
async def test_warm_plex_lookups_respects_deadline(monkeypatch: pytest.MonkeyPatch):
    """warm_plex_lookups stops promptly when the shared deadline expires."""
    monkeypatch.setattr(plex, "base_url", "http://plex:32400")
    monkeypatch.setattr(plex, "token", "tok")

    async def slow_search(_title: str, limit: int = 5):
        await asyncio.sleep(5.0)
        return []

    monkeypatch.setattr(plex, "search", slow_search)
    t0 = time.monotonic()
    await media_requests.warm_plex_lookups(["A", "B", "C"], deadline_seconds=0.08)
    assert time.monotonic() - t0 < 0.5


@pytest.mark.asyncio
async def test_maintainerr_decoupled_from_plex_outage(monkeypatch: pytest.MonkeyPatch):
    """Maintainerr returns leaving-soon items with fallback titles even when Plex is down."""
    monkeypatch.setattr(plex, "base_url", "http://plex:32400")
    monkeypatch.setattr(plex, "token", "tok")

    client = MaintainerrClient()
    client.base_url = "http://maintainerr:6246"
    client.get_leaving_soon.cache_clear()

    add_dt = (datetime.now(UTC) - timedelta(days=25)).isoformat()

    async def fake_get(_path: str, **_kwargs: Any):
        return [
            {
                "id": 1,
                "title": "Leaving Soon",
                "isActive": True,
                "deleteAfterDays": 30,
                "type": 1,
                "media": [{"mediaServerId": "999", "tmdbId": 42, "addDate": add_dt}],
            }
        ]

    async def fail_plex_batch(_keys: Any):
        raise IntegrationError("plex", "HTTP 503", status_code=503)

    monkeypatch.setattr(client, "get", fake_get)
    monkeypatch.setattr(plex, "get_metadata_batch", fail_plex_batch)

    items = await client.get_leaving_soon(allow_plex_fallback=True)
    assert len(items) == 1
    assert items[0]["title"] == "Plex #999"
    assert items[0].get("plex_enrichment_degraded") is True


def test_subtitles_unseen_count_and_conditional_mark_seen(db: Session):
    """unseen_count uses scalar projection and mark_seen updates in bulk conditionally."""
    user = User(plex_uuid="sub-u1", plex_user_id="s1", username="sub_tester")
    db.add(user)
    db.commit()
    db.refresh(user)

    db.add(SubtitleRequest(user_id=user.id, omnisub_id="om-1", title="Dune", media_type="movie", status="completed", batch_id="b1"))
    db.add(SubtitleRequest(user_id=user.id, omnisub_id="om-2", title="Dune 2", media_type="movie", status="completed", batch_id="b1"))
    db.add(SubtitleRequest(user_id=user.id, omnisub_id="om-3", title="Arrival", media_type="movie", status="failed"))
    db.add(SubtitleRequest(user_id=user.id, omnisub_id="om-4", title="Running", media_type="movie", status="in_progress"))
    db.commit()

    assert subtitles.unseen_count(db, user) == 2
    subtitles.mark_seen(db, user)
    assert subtitles.unseen_count(db, user) == 0
    # Second call is a no-op without error
    subtitles.mark_seen(db, user)
    assert subtitles.unseen_count(db, user) == 0
