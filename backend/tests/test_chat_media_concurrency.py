"""Concurrency, lookup-reuse, and error-isolation tests for chat media tools.

Verifies:
1. `check_media` fans out `radarr.describe`, `sonarr.describe`, and `plex.search`
   concurrently while preserving result/error ordering, `IntegrationError` isolation,
   and unexpected exception propagation.
2. `RadarrClient.describe` and `SonarrClient.describe` overlap `get_by_external_id`
   with `get_queue`, ignoring speculative `get_queue` errors when queue data is not
   needed and raising them when it is.
3. End-to-end cold-cache `check_media` collapses 7 serial HTTP hops into 2 parallel stages.
4. `prepare_download_media` runs `radarr.lookup` and `sonarr.lookup` concurrently when
   `media_type` is omitted, reuses the selected service's candidates without a second
   `lookup` call, and returns `_download_failure` if the selected service failed.
5. `prepare_request_media` runs `plex_discover.search` and `_fetch_limit_summary`
   concurrently while preserving normal/quota-warning payloads, `IntegrationError` and
   `ServiceMaintenanceError` handling, `CancelledError` propagation, and pre-gather guards.
"""

from __future__ import annotations

import asyncio
import logging
import time
from typing import Any

import pytest
from sqlmodel import Session

from app.agent import handlers
from app.agent.handlers import (
    ToolContext,
    check_media,
    prepare_download_media,
    prepare_request_media,
)
from app.integrations.arr import RadarrClient, SonarrClient, radarr, sonarr
from app.integrations.base import IntegrationError, ServiceMaintenanceError
from app.integrations.plex import plex
from app.integrations.plex_discover import plex_discover
from app.integrations.pulsarr import pulsarr
from app.integrations.qbittorrent import qbittorrent
from app.models import User
from app.security import encrypt_token


def _ctx(db: Session, user: User, *, locale: str = "en") -> ToolContext:
    user.locale = locale
    db.add(user)
    db.commit()
    db.refresh(user)
    return ToolContext(user=user, session=db)


# ---------------------------------------------------------------------------
# 1. check_media concurrent fan-out and error isolation
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_check_media_runs_radarr_sonarr_plex_concurrently(
    db: Session, owner: User, monkeypatch
):
    """Radarr, Sonarr, and Plex lookups overlap in wall-clock time (~1x delay vs 3x serial)."""
    delay = 0.15
    in_flight = 0
    max_in_flight = 0
    started: list[str] = []

    async def fake_radarr_describe(title: str) -> dict[str, Any]:
        nonlocal in_flight, max_in_flight
        started.append("radarr")
        in_flight += 1
        max_in_flight = max(max_in_flight, in_flight)
        try:
            await asyncio.sleep(delay)
            return {
                "media_type": "movie",
                "title": "Dune",
                "year": 2021,
                "in_library": True,
                "available": True,
                "tmdb_id": 438631,
            }
        finally:
            in_flight -= 1

    async def fake_sonarr_describe(title: str, season: int | None = None) -> dict[str, Any]:
        nonlocal in_flight, max_in_flight
        started.append("sonarr")
        in_flight += 1
        max_in_flight = max(max_in_flight, in_flight)
        try:
            await asyncio.sleep(delay)
            return {
                "media_type": "show",
                "title": "Dune: Prophecy",
                "year": 2024,
                "in_library": False,
                "available": False,
                "tvdb_id": 369123,
            }
        finally:
            in_flight -= 1

    async def fake_plex_search(title: str) -> list[dict[str, Any]]:
        nonlocal in_flight, max_in_flight
        started.append("plex")
        in_flight += 1
        max_in_flight = max(max_in_flight, in_flight)
        try:
            await asyncio.sleep(delay)
            return [{"title": "Dune", "year": 2021, "media_type": "movie", "rating_key": "42"}]
        finally:
            in_flight -= 1

    async def fake_find_user_download(user: User, title: str) -> None:
        return None

    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(plex), "configured", property(lambda self: True))
    monkeypatch.setattr(type(qbittorrent), "configured", property(lambda self: False))
    monkeypatch.setattr(radarr, "describe", fake_radarr_describe)
    monkeypatch.setattr(sonarr, "describe", fake_sonarr_describe)
    monkeypatch.setattr(plex, "search", fake_plex_search)
    monkeypatch.setattr("app.integrations.downloads.find_user_download", fake_find_user_download)

    ctx = _ctx(db, owner)

    t0 = time.perf_counter()
    res = await check_media(ctx, title="Dune")
    parallel_elapsed = time.perf_counter() - t0

    # Baseline serial timing of the exact same 3 calls
    serial_t0 = time.perf_counter()
    await fake_radarr_describe("Dune")
    await fake_sonarr_describe("Dune", None)
    await fake_plex_search("Dune")
    serial_elapsed = time.perf_counter() - serial_t0

    assert max_in_flight == 3
    assert set(started) == {"radarr", "sonarr", "plex"}
    assert parallel_elapsed < delay * 2.0, (
        f"Expected concurrent fan-out (~{delay * 1000:.0f}ms), took {parallel_elapsed * 1000:.1f}ms"
    )
    assert serial_elapsed / parallel_elapsed >= 1.8

    # Primary match should still be Radarr (movie) with Sonarr as secondary/other match
    assert res["found"] is True
    assert res["title"] == "Dune"
    assert res["media_type"] == "movie"


@pytest.mark.asyncio
async def test_check_media_isolates_integration_errors_and_preserves_order(
    db: Session, owner: User, monkeypatch, caplog
):
    """Per-service IntegrationError logs warnings, isolates healthy services, and keeps order."""
    async def radarr_fail(title: str):
        await asyncio.sleep(0.03)
        raise IntegrationError("radarr", "Radarr timed out")

    async def sonarr_ok(title: str, season: int | None = None):
        await asyncio.sleep(0.03)
        return {
            "media_type": "show",
            "title": "Severance",
            "year": 2022,
            "in_library": True,
            "available": True,
            "tvdb_id": 371980,
        }

    async def plex_fail(title: str):
        await asyncio.sleep(0.03)
        raise IntegrationError("plex", "Plex unreachable")

    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(plex), "configured", property(lambda self: True))
    monkeypatch.setattr(type(qbittorrent), "configured", property(lambda self: False))
    monkeypatch.setattr(radarr, "describe", radarr_fail)
    monkeypatch.setattr(sonarr, "describe", sonarr_ok)
    monkeypatch.setattr(plex, "search", plex_fail)

    ctx = _ctx(db, owner)
    with caplog.at_level(logging.WARNING, logger=handlers.log.name):
        res = await check_media(ctx, title="Severance")

    assert res["found"] is True
    assert res["title"] == "Severance"
    assert res["media_type"] == "show"
    assert "Radarr lookup failed" in caplog.text
    assert "Plex search failed" in caplog.text

    # When both Radarr and Sonarr fail with IntegrationError and Plex returns empty,
    # both error labels appear in deterministic Radarr -> Sonarr order.
    async def sonarr_fail(title: str, season: int | None = None):
        raise IntegrationError("sonarr", "Sonarr down")

    async def plex_empty(title: str):
        return []

    monkeypatch.setattr(sonarr, "describe", sonarr_fail)
    monkeypatch.setattr(plex, "search", plex_empty)

    res_both_failed = await check_media(ctx, title="Unknown")
    assert res_both_failed["found"] is False
    assert "the movie manager and the series manager did not respond." in res_both_failed["note"]


@pytest.mark.asyncio
async def test_check_media_reraises_unexpected_exception(db: Session, viewer: User, monkeypatch):
    """Non-IntegrationError exceptions are re-raised rather than swallowed."""
    async def radarr_boom(title: str):
        raise RuntimeError("unexpected bug")

    async def sonarr_none(title: str, season: int | None = None):
        return None

    async def plex_empty(title: str):
        return []

    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(plex), "configured", property(lambda self: True))
    monkeypatch.setattr(radarr, "describe", radarr_boom)
    monkeypatch.setattr(sonarr, "describe", sonarr_none)
    monkeypatch.setattr(plex, "search", plex_empty)

    ctx = _ctx(db, viewer)
    with pytest.raises(RuntimeError, match="unexpected bug"):
        await check_media(ctx, title="Dune")


# ---------------------------------------------------------------------------
# 2. RadarrClient.describe & SonarrClient.describe overlap library + queue
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_radarr_describe_overlaps_library_and_queue(monkeypatch):
    """RadarrClient.describe overlaps get_by_external_id and get_queue into one stage."""
    client = RadarrClient()
    delay = 0.06
    in_flight = 0
    max_in_flight = 0

    async def fake_lookup(term: str):
        await asyncio.sleep(delay)
        return [{"title": "Interstellar", "year": 2014, "tmdbId": 157336}]

    async def fake_get_by_id(ext_id: int):
        nonlocal in_flight, max_in_flight
        in_flight += 1
        max_in_flight = max(max_in_flight, in_flight)
        try:
            await asyncio.sleep(delay)
            return {
                "id": 77,
                "tmdbId": ext_id,
                "monitored": True,
                "hasFile": False,
                "sizeOnDisk": 0,
                "tags": [1],
            }
        finally:
            in_flight -= 1

    async def fake_get_queue():
        nonlocal in_flight, max_in_flight
        in_flight += 1
        max_in_flight = max(max_in_flight, in_flight)
        try:
            await asyncio.sleep(delay)
            return [
                {
                    "movieId": 77,
                    "status": "downloading",
                    "size": 1000,
                    "sizeleft": 250,
                    "timeleft": "00:05:00",
                }
            ]
        finally:
            in_flight -= 1

    monkeypatch.setattr(client, "lookup", fake_lookup)
    monkeypatch.setattr(client, "get_by_external_id", fake_get_by_id)
    monkeypatch.setattr(client, "get_queue", fake_get_queue)

    t0 = time.perf_counter()
    res = await client.describe("Interstellar")
    elapsed = time.perf_counter() - t0

    assert res is not None
    assert res["in_library"] is True
    assert res["available"] is False
    assert res["download"]["status"] == "downloading"
    assert res["download"]["progress_percent"] == 75.0
    assert max_in_flight == 2
    # 2 stages (~120ms) instead of 3 serial hops (~180ms)
    assert elapsed < delay * 2.6, f"Expected ~2 stages, took {elapsed * 1000:.1f}ms"


@pytest.mark.asyncio
async def test_radarr_describe_ignores_speculative_queue_error_when_unneeded(monkeypatch):
    """Speculative get_queue errors are ignored if not in library or movie already has a file."""
    client = RadarrClient()

    async def fake_lookup(term: str):
        return [{"title": "Inception", "year": 2010, "tmdbId": 27205}]

    async def failing_queue():
        raise IntegrationError("radarr", "queue endpoint unavailable")

    monkeypatch.setattr(client, "lookup", fake_lookup)
    monkeypatch.setattr(client, "get_queue", failing_queue)

    # Case 1: Not in library
    async def not_in_library(ext_id: int):
        return None

    monkeypatch.setattr(client, "get_by_external_id", not_in_library)
    res_missing = await client.describe("Inception")
    assert res_missing is not None
    assert res_missing["in_library"] is False

    # Case 2: In library with hasFile=True
    async def has_file_library(ext_id: int):
        return {
            "id": 10,
            "tmdbId": ext_id,
            "monitored": True,
            "hasFile": True,
            "sizeOnDisk": 1_073_741_824,
            "tags": [],
        }

    monkeypatch.setattr(client, "get_by_external_id", has_file_library)
    res_available = await client.describe("Inception")
    assert res_available is not None
    assert res_available["in_library"] is True
    assert res_available["available"] is True

    # Case 3: In library with hasFile=False -> queue data IS needed, so error propagates
    async def missing_file_library(ext_id: int):
        return {
            "id": 10,
            "tmdbId": ext_id,
            "monitored": True,
            "hasFile": False,
            "sizeOnDisk": 0,
            "tags": [],
        }

    monkeypatch.setattr(client, "get_by_external_id", missing_file_library)
    with pytest.raises(IntegrationError, match="queue endpoint unavailable"):
        await client.describe("Inception")


@pytest.mark.asyncio
async def test_sonarr_describe_overlaps_library_and_queue_and_handles_errors(monkeypatch):
    """SonarrClient.describe overlaps library + queue, ignoring queue errors only when not in library."""
    client = SonarrClient()
    delay = 0.06
    in_flight = 0
    max_in_flight = 0

    async def fake_lookup(term: str):
        await asyncio.sleep(delay)
        return [{"title": "Severance", "year": 2022, "tvdbId": 371980}]

    async def fake_get_by_id(ext_id: int):
        nonlocal in_flight, max_in_flight
        in_flight += 1
        max_in_flight = max(max_in_flight, in_flight)
        try:
            await asyncio.sleep(delay)
            return {
                "id": 99,
                "tvdbId": ext_id,
                "monitored": True,
                "statistics": {"episodeCount": 10, "episodeFileCount": 8, "percentOfEpisodes": 80.0},
                "seasons": [],
                "tags": [],
            }
        finally:
            in_flight -= 1

    async def fake_get_queue():
        nonlocal in_flight, max_in_flight
        in_flight += 1
        max_in_flight = max(max_in_flight, in_flight)
        try:
            await asyncio.sleep(delay)
            return [
                {
                    "seriesId": 99,
                    "episode": {"seasonNumber": 2, "episodeNumber": 9},
                    "status": "downloading",
                    "size": 500,
                    "sizeleft": 100,
                    "timeleft": "00:02:00",
                }
            ]
        finally:
            in_flight -= 1

    monkeypatch.setattr(client, "lookup", fake_lookup)
    monkeypatch.setattr(client, "get_by_external_id", fake_get_by_id)
    monkeypatch.setattr(client, "get_queue", fake_get_queue)

    t0 = time.perf_counter()
    res = await client.describe("Severance", season=2)
    elapsed = time.perf_counter() - t0

    assert res is not None
    assert res["in_library"] is True
    assert len(res["downloads"]) == 1
    assert res["downloads"][0]["episode"] == 9
    assert max_in_flight == 2
    assert elapsed < delay * 2.6, f"Expected ~2 stages, took {elapsed * 1000:.1f}ms"

    # Queue error ignored when not in library
    async def failing_queue():
        raise IntegrationError("sonarr", "sonarr queue down")

    async def not_in_library(ext_id: int):
        return None

    monkeypatch.setattr(client, "get_queue", failing_queue)
    monkeypatch.setattr(client, "get_by_external_id", not_in_library)
    res_missing = await client.describe("Severance")
    assert res_missing is not None
    assert res_missing["in_library"] is False

    # Queue error raised when in library
    monkeypatch.setattr(client, "get_by_external_id", fake_get_by_id)
    with pytest.raises(IntegrationError, match="sonarr queue down"):
        await client.describe("Severance")


@pytest.mark.asyncio
async def test_describe_empty_lookup_returns_none_for_radarr_and_sonarr(monkeypatch):
    """Both RadarrClient.describe and SonarrClient.describe return None when lookup finds nothing."""
    for client in (RadarrClient(), SonarrClient()):
        async def empty_lookup(term: str):
            return []

        monkeypatch.setattr(client, "lookup", empty_lookup)
        assert await client.describe("Nonexistent Title") is None


@pytest.mark.asyncio
async def test_describe_alternatives_keys_and_queue_health_fields(monkeypatch):
    """Both clients emit the right external-id key in alternatives and shared queue health fields."""
    # --- Radarr ---
    radarr_client = RadarrClient()

    async def radarr_lookup(term: str):
        return [
            {"title": "Dune", "year": 2021, "tmdbId": 438631, "overview": "Desert."},
            {"title": "Dune", "year": 1984, "tmdbId": 841},
            {"title": "Dune: Part Two", "year": 2024, "tmdbId": 693134},
            {"title": "Jodorowsky's Dune", "year": 2013, "tmdbId": 191720},
            {"title": "Extra Candidate", "year": 2000, "tmdbId": 999999},
        ]

    async def radarr_library(ext_id: int):
        return {
            "id": 12,
            "tmdbId": ext_id,
            "monitored": True,
            "hasFile": False,
            "sizeOnDisk": 0,
            "tags": [3],
        }

    async def radarr_queue():
        return [
            {
                "movieId": 12,
                "status": "warning",
                "trackedDownloadStatus": "warning",
                "trackedDownloadState": "importPending",
                "errorMessage": "Sample only",
                "size": 1000,
                "sizeleft": 500,
                "timeleft": "00:10:00",
                "estimatedCompletionTime": "2026-12-18T12:00:00Z",
            }
        ]

    monkeypatch.setattr(radarr_client, "lookup", radarr_lookup)
    monkeypatch.setattr(radarr_client, "get_by_external_id", radarr_library)
    monkeypatch.setattr(radarr_client, "get_queue", radarr_queue)

    radarr_res = await radarr_client.describe("Dune")
    assert radarr_res is not None
    assert radarr_res["media_type"] == "movie"
    assert radarr_res["tmdb_id"] == 438631
    assert radarr_res["alternatives"] == [
        {"title": "Dune", "year": 1984, "tmdb_id": 841},
        {"title": "Dune: Part Two", "year": 2024, "tmdb_id": 693134},
        {"title": "Jodorowsky's Dune", "year": 2013, "tmdb_id": 191720},
    ]
    dl = radarr_res["download"]
    assert dl["status"] == "stalled"
    assert dl["progress_percent"] == 50.0
    assert dl["time_left"] == "00:10:00"
    assert dl["estimated_completion"] == "2026-12-18T12:00:00Z"
    assert dl["error"] == "Sample only"
    assert {"stuck", "stuck_reason", "stuck_explanation", "needs_owner"} <= set(dl)
    assert dl["stuck"] is True

    # --- Sonarr ---
    sonarr_client = SonarrClient()

    async def sonarr_lookup(term: str):
        return [
            {"title": "Dark", "year": 2017, "tvdbId": 334824, "overview": "Time travel."},
            {"title": "Dark Matter", "year": 2024, "tvdbId": 418276},
            {"title": "Dark Matter", "year": 2015, "tvdbId": 292174},
        ]

    async def sonarr_library(ext_id: int):
        return {
            "id": 55,
            "tvdbId": ext_id,
            "monitored": True,
            "statistics": {"episodeCount": 10, "episodeFileCount": 0, "percentOfEpisodes": 0.0},
            "seasons": [],
            "tags": [],
        }

    async def sonarr_queue():
        return [
            {
                "seriesId": 55,
                "episode": {"seasonNumber": 1, "episodeNumber": 2},
                "status": "downloading",
                "size": 2000,
                "sizeleft": 1000,
                "timeleft": "00:04:00",
                "errorMessage": None,
            }
        ]

    monkeypatch.setattr(sonarr_client, "lookup", sonarr_lookup)
    monkeypatch.setattr(sonarr_client, "get_by_external_id", sonarr_library)
    monkeypatch.setattr(sonarr_client, "get_queue", sonarr_queue)

    sonarr_res = await sonarr_client.describe("Dark")
    assert sonarr_res is not None
    assert sonarr_res["media_type"] == "show"
    assert sonarr_res["tvdb_id"] == 334824
    assert sonarr_res["alternatives"] == [
        {"title": "Dark Matter", "year": 2024, "tvdb_id": 418276},
        {"title": "Dark Matter", "year": 2015, "tvdb_id": 292174},
    ]
    assert len(sonarr_res["downloads"]) == 1
    ep_dl = sonarr_res["downloads"][0]
    assert ep_dl["season"] == 1
    assert ep_dl["episode"] == 2
    assert ep_dl["status"] == "downloading"
    assert ep_dl["progress_percent"] == 50.0
    assert ep_dl["time_left"] == "00:04:00"
    assert ep_dl["error"] is None
    assert ep_dl["stuck"] is False
    assert ep_dl["stuck_reason"] is None
    assert ep_dl["stuck_explanation"] is None
    assert ep_dl["needs_owner"] is False


@pytest.mark.asyncio
async def test_describe_propagates_cancelled_error_from_queue(monkeypatch):
    """Non-Exception BaseException (e.g. CancelledError) from get_queue is always re-raised."""
    client = RadarrClient()

    async def fake_lookup(term: str):
        return [{"title": "Inception", "year": 2010, "tmdbId": 27205}]

    async def not_in_library(ext_id: int):
        return None

    async def cancelled_queue():
        raise asyncio.CancelledError()

    monkeypatch.setattr(client, "lookup", fake_lookup)
    monkeypatch.setattr(client, "get_by_external_id", not_in_library)
    monkeypatch.setattr(client, "get_queue", cancelled_queue)

    with pytest.raises(asyncio.CancelledError):
        await client.describe("Inception")


# ---------------------------------------------------------------------------
# 3. End-to-end cold-cache check_media (7 serial hops -> 2 parallel stages)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_check_media_end_to_end_collapses_seven_hops_to_two(
    db: Session, owner: User, monkeypatch
):
    """Cold-cache check_media runs all 7 HTTP calls across 2 stages instead of 7 serial hops."""
    delay = 0.06

    async def radarr_lookup(term: str):
        await asyncio.sleep(delay)
        return [{"title": "Dune", "year": 2021, "tmdbId": 438631}]

    async def radarr_get_by_id(ext_id: int):
        await asyncio.sleep(delay)
        return {
            "id": 11,
            "tmdbId": ext_id,
            "monitored": True,
            "hasFile": False,
            "sizeOnDisk": 0,
            "tags": [],
        }

    async def radarr_queue():
        await asyncio.sleep(delay)
        return [
            {
                "movieId": 11,
                "status": "downloading",
                "size": 1000,
                "sizeleft": 500,
                "timeleft": "00:10:00",
            }
        ]

    async def sonarr_lookup(term: str):
        await asyncio.sleep(delay)
        return [{"title": "Dune: Prophecy", "year": 2024, "tvdbId": 369123}]

    async def sonarr_get_by_id(ext_id: int):
        await asyncio.sleep(delay)
        return {
            "id": 22,
            "tvdbId": ext_id,
            "monitored": True,
            "statistics": {"episodeCount": 6, "episodeFileCount": 0, "percentOfEpisodes": 0.0},
            "seasons": [],
            "tags": [],
        }

    async def sonarr_queue():
        await asyncio.sleep(delay)
        return []

    async def plex_search(term: str):
        await asyncio.sleep(delay)
        return []

    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(plex), "configured", property(lambda self: True))
    monkeypatch.setattr(type(qbittorrent), "configured", property(lambda self: False))
    monkeypatch.setattr(radarr, "lookup", radarr_lookup)
    monkeypatch.setattr(radarr, "get_by_external_id", radarr_get_by_id)
    monkeypatch.setattr(radarr, "get_queue", radarr_queue)
    monkeypatch.setattr(sonarr, "lookup", sonarr_lookup)
    monkeypatch.setattr(sonarr, "get_by_external_id", sonarr_get_by_id)
    monkeypatch.setattr(sonarr, "get_queue", sonarr_queue)
    monkeypatch.setattr(plex, "search", plex_search)

    ctx = _ctx(db, owner)
    t0 = time.perf_counter()
    res = await check_media(ctx, title="Dune")
    elapsed = time.perf_counter() - t0

    assert res["found"] is True
    assert res["title"] == "Dune"
    assert res["downloading"]["progress_percent"] == 50.0
    # 7 serial hops would take >= 420ms; 2 parallel stages take ~120ms.
    assert elapsed < delay * 3.5, (
        f"Expected 2 parallel stages (~{delay * 2 * 1000:.0f}ms), took {elapsed * 1000:.1f}ms"
    )


# ---------------------------------------------------------------------------
# 4. prepare_download_media concurrent type inference and candidate reuse
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_prepare_download_media_parallelizes_inference_and_reuses_candidates(
    db: Session, owner: User, monkeypatch
):
    """When media_type is omitted, radarr/sonarr lookups overlap and are each called once."""
    delay = 0.08
    in_flight = 0
    max_in_flight = 0
    radarr_calls = 0
    sonarr_calls = 0

    async def fake_radarr_lookup(title: str):
        nonlocal in_flight, max_in_flight, radarr_calls
        radarr_calls += 1
        in_flight += 1
        max_in_flight = max(max_in_flight, in_flight)
        try:
            await asyncio.sleep(delay)
            return []
        finally:
            in_flight -= 1

    async def fake_sonarr_lookup(title: str):
        nonlocal in_flight, max_in_flight, sonarr_calls
        sonarr_calls += 1
        in_flight += 1
        max_in_flight = max(max_in_flight, in_flight)
        try:
            await asyncio.sleep(delay)
            return [{"title": "Severance", "year": 2022, "tvdbId": 371980}]
        finally:
            in_flight -= 1

    async def fake_sonarr_get_by_id(ext_id: int):
        return {
            "id": 55,
            "tvdbId": ext_id,
            "monitored": True,
            "statistics": {"episodeCount": 10, "episodeFileCount": 0},
            "seasons": [],
            "tags": [],
        }

    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: True))
    monkeypatch.setattr(radarr, "lookup", fake_radarr_lookup)
    monkeypatch.setattr(sonarr, "lookup", fake_sonarr_lookup)
    monkeypatch.setattr(sonarr, "get_by_external_id", fake_sonarr_get_by_id)

    ctx = _ctx(db, owner)
    t0 = time.perf_counter()
    prepared = await prepare_download_media(ctx, title="Severance")
    elapsed = time.perf_counter() - t0

    assert max_in_flight == 2
    assert radarr_calls == 1
    assert sonarr_calls == 1
    # Previously: 3 serial lookups (radarr + sonarr + sonarr again) = ~240ms. Now: ~80ms.
    assert elapsed < delay * 2.0, f"Expected ~1 lookup hop, took {elapsed * 1000:.1f}ms"
    assert prepared["confirmation"]["media_type"] == "show"
    assert prepared["confirmation"]["title"] == "Severance"


@pytest.mark.asyncio
async def test_prepare_download_media_handles_inference_integration_errors(
    db: Session, owner: User, monkeypatch
):
    """Partial IntegrationError falls back to healthy service; selected service failure returns _download_failure."""
    radarr_calls = 0
    sonarr_calls = 0

    async def radarr_fail(title: str):
        nonlocal radarr_calls
        radarr_calls += 1
        raise IntegrationError("radarr", "Radarr lookup timeout")

    async def sonarr_found(title: str):
        nonlocal sonarr_calls
        sonarr_calls += 1
        return [{"title": "Andor", "year": 2022, "tvdbId": 393189}]

    async def sonarr_lib(ext_id: int):
        return {
            "id": 88,
            "tvdbId": ext_id,
            "monitored": True,
            "statistics": {"episodeCount": 12, "episodeFileCount": 0},
            "seasons": [],
            "tags": [],
        }

    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: True))
    monkeypatch.setattr(radarr, "lookup", radarr_fail)
    monkeypatch.setattr(sonarr, "lookup", sonarr_found)
    monkeypatch.setattr(sonarr, "get_by_external_id", sonarr_lib)

    ctx = _ctx(db, owner)

    # Case 1: Radarr fails, Sonarr succeeds -> selects Sonarr and reuses its candidate
    res_ok = await prepare_download_media(ctx, title="Andor")
    assert radarr_calls == 1
    assert sonarr_calls == 1
    assert res_ok["confirmation"]["media_type"] == "show"
    assert res_ok["confirmation"]["title"] == "Andor"

    # Case 2: Radarr fails, Sonarr returns empty -> selects Radarr and returns _download_failure
    # without calling radarr.lookup a second time.
    radarr_calls = 0
    sonarr_calls = 0

    async def sonarr_empty(title: str):
        nonlocal sonarr_calls
        sonarr_calls += 1
        return []

    monkeypatch.setattr(sonarr, "lookup", sonarr_empty)

    res_fail = await prepare_download_media(ctx, title="Missing Movie")
    assert radarr_calls == 1
    assert sonarr_calls == 1
    assert res_fail["ok"] is False
    assert res_fail["service"] == "radarr"
    assert "Radarr lookup timeout" in res_fail["error"]

    # Case 3: Unexpected non-IntegrationError propagates
    async def radarr_boom(title: str):
        raise ValueError("bad payload")

    monkeypatch.setattr(radarr, "lookup", radarr_boom)
    with pytest.raises(ValueError, match="bad payload"):
        await prepare_download_media(ctx, title="Missing Movie")


# ---------------------------------------------------------------------------
# 5. prepare_request_media concurrent Plex Discover search and quota check
# ---------------------------------------------------------------------------


def _linked_ctx(
    db: Session,
    user: User,
    *,
    locale: str = "en",
    can_request: bool = True,
    token: str | None = "plex-user-token",
) -> ToolContext:
    user.locale = locale
    user.can_request = can_request
    user.plex_token_encrypted = encrypt_token(token) if token else None
    db.add(user)
    db.commit()
    db.refresh(user)
    return ToolContext(user=user, session=db)


@pytest.mark.asyncio
async def test_prepare_request_media_runs_discover_and_quota_concurrently(
    db: Session, viewer: User, monkeypatch
):
    """Plex Discover search and Pulsarr quota check overlap (~1x delay vs 2x serial)."""
    delay = 0.15
    in_flight = 0
    max_in_flight = 0
    started: list[str] = []

    async def fake_discover_search(
        query: str, token: str, *, media_type: str | None = None
    ) -> list[dict[str, Any]]:
        nonlocal in_flight, max_in_flight
        started.append("discover")
        in_flight += 1
        max_in_flight = max(max_in_flight, in_flight)
        try:
            await asyncio.sleep(delay)
            return [
                {
                    "title": "Dune",
                    "year": 2021,
                    "media_type": "movie",
                    "rating_key": "rk-dune",
                    "thumb": "/dune.jpg",
                }
            ]
        finally:
            in_flight -= 1

    async def fake_limit_summary(pulsarr_user_id: str) -> dict[str, Any]:
        nonlocal in_flight, max_in_flight
        started.append("quota")
        in_flight += 1
        max_in_flight = max(max_in_flight, in_flight)
        try:
            await asyncio.sleep(delay)
            return {
                "any_exceeded": False,
                "movie": {
                    "used": 1,
                    "limit": 5,
                    "exceeded": False,
                    "reset_date": None,
                    "watchlist_cap_exceeded": False,
                },
                "show": {
                    "used": 0,
                    "limit": 3,
                    "exceeded": False,
                    "reset_date": None,
                    "watchlist_cap_exceeded": False,
                },
                "watchlist_items": [],
            }
        finally:
            in_flight -= 1

    monkeypatch.setattr(type(pulsarr), "configured", property(lambda self: True))
    monkeypatch.setattr(plex_discover, "search", fake_discover_search)
    monkeypatch.setattr(pulsarr, "get_user_limit_summary", fake_limit_summary)

    ctx = _linked_ctx(db, viewer, locale="en")

    t0 = time.perf_counter()
    res = await prepare_request_media(ctx, title="Dune", media_type="movie")
    parallel_elapsed = time.perf_counter() - t0

    serial_t0 = time.perf_counter()
    await fake_discover_search("Dune", "plex-user-token", media_type="movie")
    await fake_limit_summary(viewer.pulsarr_user_id)
    serial_elapsed = time.perf_counter() - serial_t0

    assert max_in_flight == 2
    assert set(started) == {"discover", "quota"}
    assert parallel_elapsed < delay * 1.8, (
        f"Expected concurrent search + quota (~{delay * 1000:.0f}ms), "
        f"took {parallel_elapsed * 1000:.1f}ms"
    )
    assert serial_elapsed / parallel_elapsed >= 1.5

    assert res["confirmation"] == {
        "kind": "request_media",
        "candidates": [
            {
                "title": "Dune",
                "year": 2021,
                "media_type": "movie",
                "rating_key": "rk-dune",
                "thumb": "/dune.jpg",
            }
        ],
    }
    assert res["candidates"] == [{"title": "Dune", "year": 2021, "media_type": "movie"}]
    assert res["confirm_button_label"] == "Add to Watchlist"
    assert "quota_warning" not in res
    assert "_widgets" not in res
    assert "Do NOT say the request has been sent." in res["note"]


@pytest.mark.asyncio
async def test_prepare_request_media_preserves_quota_warning_payload_when_concurrent(
    db: Session, viewer: User, monkeypatch
):
    """When quota is exceeded, concurrent execution preserves quota_warning and widget payload."""
    delay = 0.05
    in_flight = 0
    max_in_flight = 0

    async def fake_discover_search(
        query: str, token: str, *, media_type: str | None = None
    ) -> list[dict[str, Any]]:
        nonlocal in_flight, max_in_flight
        in_flight += 1
        max_in_flight = max(max_in_flight, in_flight)
        try:
            await asyncio.sleep(delay)
            return [
                {
                    "title": "Arrival",
                    "year": 2016,
                    "media_type": "movie",
                    "rating_key": "rk-arrival",
                    "thumb": "/arrival.jpg",
                }
            ]
        finally:
            in_flight -= 1

    async def fake_limit_summary(pulsarr_user_id: str) -> dict[str, Any]:
        nonlocal in_flight, max_in_flight
        in_flight += 1
        max_in_flight = max(max_in_flight, in_flight)
        try:
            await asyncio.sleep(delay)
            return {
                "any_exceeded": True,
                "movie_exceeded": True,
                "show_exceeded": False,
                "movie": {
                    "used": 3,
                    "limit": 3,
                    "exceeded": True,
                    "reset_date": "2026-05-01T00:00:00Z",
                    "watchlist_cap_exceeded": False,
                },
                "show": {
                    "used": 0,
                    "limit": 3,
                    "exceeded": False,
                    "reset_date": None,
                    "watchlist_cap_exceeded": False,
                },
                "pending_items": [],
                "watchlist_items": [
                    {
                        "rating_key": "rk-old",
                        "title": "Old Film",
                        "year": 2020,
                        "media_type": "movie",
                    }
                ],
            }
        finally:
            in_flight -= 1

    monkeypatch.setattr(type(pulsarr), "configured", property(lambda self: True))
    monkeypatch.setattr(plex_discover, "search", fake_discover_search)
    monkeypatch.setattr(pulsarr, "get_user_limit_summary", fake_limit_summary)

    ctx = _linked_ctx(db, viewer, locale="en")
    res = await prepare_request_media(ctx, title="Arrival", media_type="movie")

    expected_warning = {
        "exceeded": True,
        "used": 3,
        "limit": 3,
        "reset_date": "2026-05-01T00:00:00Z",
        "watchlist_cap_exceeded": False,
    }
    assert max_in_flight == 2
    assert res["confirmation"]["quota_warning"] == expected_warning
    assert res["quota_warning"] == expected_warning
    assert len(res["_widgets"]) == 1
    assert res["_widgets"][0]["kind"] == "quota_watchlist"
    assert "hit their current request limit" in res["note"]


@pytest.mark.asyncio
async def test_prepare_request_media_handles_integration_and_maintenance_errors(
    db: Session, viewer: User, monkeypatch, caplog
):
    """IntegrationError returns existing error dict; ServiceMaintenanceError re-raises; quota errors degrade."""
    monkeypatch.setattr(type(pulsarr), "configured", property(lambda self: True))

    async def quota_ok(pulsarr_user_id: str) -> dict[str, Any]:
        return {"any_exceeded": False, "watchlist_items": []}

    monkeypatch.setattr(pulsarr, "get_user_limit_summary", quota_ok)
    ctx = _linked_ctx(db, viewer, locale="en")

    # Case 1: IntegrationError from plex_discover.search logs warning and returns error dict
    async def discover_integration_err(
        query: str, token: str, *, media_type: str | None = None
    ):
        raise IntegrationError("plex_discover", "Discover timed out")

    monkeypatch.setattr(plex_discover, "search", discover_integration_err)
    with caplog.at_level(logging.WARNING, logger=handlers.log.name):
        res_err = await prepare_request_media(ctx, title="Dune", media_type="movie")

    assert res_err == {"error": "Plex search is not responding right now."}
    assert "Discover search failed for 'Dune'" in caplog.text

    # Case 2: ServiceMaintenanceError from plex_discover.search is re-raised
    async def discover_maintenance_err(
        query: str, token: str, *, media_type: str | None = None
    ):
        raise ServiceMaintenanceError("plex_discover", "Plex Discover in maintenance")

    monkeypatch.setattr(plex_discover, "search", discover_maintenance_err)
    with pytest.raises(ServiceMaintenanceError):
        await prepare_request_media(ctx, title="Dune", media_type="movie")

    # Case 3: Normal Exception in quota lookup is still swallowed to None by _fetch_limit_summary
    async def discover_ok(query: str, token: str, *, media_type: str | None = None):
        return [
            {
                "title": "Dune",
                "year": 2021,
                "media_type": "movie",
                "rating_key": "rk-dune",
            }
        ]

    async def quota_err(pulsarr_user_id: str):
        raise IntegrationError("pulsarr", "Pulsarr unreachable")

    monkeypatch.setattr(plex_discover, "search", discover_ok)
    monkeypatch.setattr(pulsarr, "get_user_limit_summary", quota_err)

    res_ok = await prepare_request_media(ctx, title="Dune", media_type="movie")
    assert res_ok["confirmation"]["kind"] == "request_media"
    assert "quota_warning" not in res_ok


@pytest.mark.asyncio
async def test_prepare_request_media_propagates_cancelled_error(
    db: Session, viewer: User, monkeypatch
):
    """CancelledError and unexpected BaseException from either branch propagate cleanly."""
    ctx = _linked_ctx(db, viewer, locale="en")

    # Case 1: CancelledError from plex_discover.search
    async def discover_cancelled(query: str, token: str, *, media_type: str | None = None):
        raise asyncio.CancelledError()

    async def quota_none(_ctx: ToolContext):
        return None

    monkeypatch.setattr(plex_discover, "search", discover_cancelled)
    monkeypatch.setattr(handlers, "_fetch_limit_summary", quota_none)
    with pytest.raises(asyncio.CancelledError):
        await prepare_request_media(ctx, title="Dune", media_type="movie")

    # Case 2: CancelledError from _fetch_limit_summary propagates even if search raises IntegrationError
    async def discover_integration_err(
        query: str, token: str, *, media_type: str | None = None
    ):
        raise IntegrationError("plex_discover", "Discover failed")

    async def quota_cancelled(_ctx: ToolContext):
        raise asyncio.CancelledError()

    monkeypatch.setattr(plex_discover, "search", discover_integration_err)
    monkeypatch.setattr(handlers, "_fetch_limit_summary", quota_cancelled)
    with pytest.raises(asyncio.CancelledError):
        await prepare_request_media(ctx, title="Dune", media_type="movie")

    # Case 3: Unexpected non-IntegrationError from plex_discover.search propagates
    async def discover_boom(query: str, token: str, *, media_type: str | None = None):
        raise RuntimeError("unexpected search crash")

    monkeypatch.setattr(plex_discover, "search", discover_boom)
    monkeypatch.setattr(handlers, "_fetch_limit_summary", quota_none)
    with pytest.raises(RuntimeError, match="unexpected search crash"):
        await prepare_request_media(ctx, title="Dune", media_type="movie")


@pytest.mark.asyncio
async def test_prepare_request_media_guards_skip_upstream_calls(
    db: Session, viewer: User, monkeypatch
):
    """When can_request is False or Plex token is missing, neither search nor quota runs."""
    discover_calls = 0
    quota_calls = 0

    async def spy_discover(query: str, token: str, *, media_type: str | None = None):
        nonlocal discover_calls
        discover_calls += 1
        return []

    async def spy_quota(_ctx: ToolContext):
        nonlocal quota_calls
        quota_calls += 1
        return None

    monkeypatch.setattr(plex_discover, "search", spy_discover)
    monkeypatch.setattr(handlers, "_fetch_limit_summary", spy_quota)

    # Case 1: can_request is False
    ctx_disabled = _linked_ctx(db, viewer, locale="en", can_request=False, token="valid-tok")
    res_disabled = await prepare_request_media(ctx_disabled, title="Dune", media_type="movie")
    assert "disabled on your account" in res_disabled["error"]
    assert discover_calls == 0
    assert quota_calls == 0

    # Case 2: missing Plex token
    ctx_no_token = _linked_ctx(db, viewer, locale="en", can_request=True, token=None)
    res_no_token = await prepare_request_media(ctx_no_token, title="Dune", media_type="movie")
    assert "no longer linked" in res_no_token["error"]
    assert discover_calls == 0
    assert quota_calls == 0

