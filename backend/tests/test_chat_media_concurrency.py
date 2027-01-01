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
6. `check_media` runs post-lookup stages concurrently with targeted qBittorrent
   hash enrichment and gates fallback download telemetry to unavailable/degraded Arr.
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
    execute_request_media,
    prepare_download_media,
    prepare_request_media,
)
from app.integrations.arr import RadarrClient, SonarrClient, radarr, sonarr
from app.integrations.base import (
    CircuitBreakerOpenError,
    IntegrationError,
    ServiceMaintenanceError,
)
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
    assert res_fail["error"] == "[radarr] timed out"

    # Case 3: Unexpected non-IntegrationError propagates
    async def radarr_boom(title: str):
        raise ValueError("bad payload")

    monkeypatch.setattr(radarr, "lookup", radarr_boom)
    with pytest.raises(ValueError, match="bad payload"):
        await prepare_download_media(ctx, title="Missing Movie")


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", ["en", "el"])
async def test_prepare_download_media_sonarr_inference_failures_and_partial_maintenance(
    db: Session, owner: User, monkeypatch, locale: str
):
    """Healthy Radarr matches still win over Sonarr maintenance; empty Radarr propagates Sonarr failures."""
    radarr_calls = 0
    sonarr_calls = 0

    async def radarr_found(title: str):
        nonlocal radarr_calls
        radarr_calls += 1
        return [{"title": "Arrival", "year": 2016, "tmdbId": 329865}]

    async def radarr_lib(ext_id: int):
        return {
            "id": 42,
            "tmdbId": ext_id,
            "monitored": True,
            "hasFile": False,
            "tags": [],
        }

    async def sonarr_maint(title: str):
        nonlocal sonarr_calls
        sonarr_calls += 1
        raise ServiceMaintenanceError("sonarr")

    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: True))
    monkeypatch.setattr(radarr, "lookup", radarr_found)
    monkeypatch.setattr(radarr, "get_by_external_id", radarr_lib)
    monkeypatch.setattr(sonarr, "lookup", sonarr_maint)

    ctx = _ctx(db, owner, locale=locale)

    # Case 1: Radarr succeeds while Sonarr is in maintenance -> selects Radarr without failing
    res_ok = await prepare_download_media(ctx, title="Arrival")
    assert radarr_calls == 1
    assert sonarr_calls == 1
    assert res_ok["confirmation"]["media_type"] == "movie"
    assert res_ok["confirmation"]["title"] == "Arrival"

    # Case 2: Radarr returns [] while Sonarr is in maintenance -> re-raises ServiceMaintenanceError
    radarr_calls = 0
    sonarr_calls = 0

    async def radarr_empty(title: str):
        nonlocal radarr_calls
        radarr_calls += 1
        return []

    monkeypatch.setattr(radarr, "lookup", radarr_empty)
    with pytest.raises(ServiceMaintenanceError) as maint_exc:
        await prepare_download_media(ctx, title="Severance")
    assert maint_exc.value.service == "sonarr"
    assert radarr_calls == 1
    assert sonarr_calls == 1

    # Case 3: Radarr returns [] while Sonarr circuit breaker is open -> returns breaker failure without re-lookup
    radarr_calls = 0
    sonarr_calls = 0

    async def sonarr_breaker(title: str):
        nonlocal sonarr_calls
        sonarr_calls += 1
        raise CircuitBreakerOpenError("sonarr", retry_after=15)

    monkeypatch.setattr(sonarr, "lookup", sonarr_breaker)
    res_breaker = await prepare_download_media(ctx, title="Severance")
    assert radarr_calls == 1
    assert sonarr_calls == 1
    assert res_breaker["ok"] is False
    assert res_breaker["service"] == "sonarr"
    assert res_breaker["circuit_breaker_open"] is True
    assert res_breaker["retryable"] is True
    assert res_breaker["retry_after"] == 15

    # Case 4: Radarr returns [] while Sonarr raises IntegrationError -> returns localized retryable failure without re-lookup
    radarr_calls = 0
    sonarr_calls = 0

    async def sonarr_fail(title: str):
        nonlocal sonarr_calls
        sonarr_calls += 1
        raise IntegrationError("sonarr", "Sonarr lookup timeout")

    monkeypatch.setattr(sonarr, "lookup", sonarr_fail)
    res_err = await prepare_download_media(ctx, title="Severance")
    assert radarr_calls == 1
    assert sonarr_calls == 1
    assert res_err["ok"] is False
    assert res_err["service"] == "sonarr"
    assert res_err["retryable"] is True
    assert res_err["error"] == "[sonarr] timed out"
    assert res_err["error_diagnosis"] == "[sonarr] timed out"
    assert "Sonarr" not in res_err["message"]
    assert "Radarr" not in res_err["message"]
    if locale == "el":
        assert "η διαχείριση σειρών" in res_err["message"]
    else:
        assert "the series manager" in res_err["message"]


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


@pytest.mark.asyncio
async def test_request_media_admin_bypasses_can_request_false(
    db: Session, owner: User, viewer: User, monkeypatch
):
    """Role.ADMIN with can_request=False is allowed in prepare/execute_request_media, while Role.USER is blocked."""
    discover_calls = 0
    watchlist_calls = 0

    async def fake_discover(query: str, token: str, *, media_type: str | None = None):
        nonlocal discover_calls
        discover_calls += 1
        return [
            {
                "rating_key": "rk-dune",
                "title": "Dune",
                "year": 2021,
                "media_type": "movie",
                "thumb": None,
            }
        ]

    async def fake_quota(_ctx: ToolContext):
        return None

    async def fake_submit_watchlist(*args, **kwargs):
        nonlocal watchlist_calls
        watchlist_calls += 1
        return {
            "ok": True,
            "result": "submitted",
            "error": None,
            "limit_summary": None,
            "quota_exceeded": False,
        }

    monkeypatch.setattr(plex_discover, "search", fake_discover)
    monkeypatch.setattr(handlers, "_fetch_limit_summary", fake_quota)
    monkeypatch.setattr(handlers, "submit_watchlist_request", fake_submit_watchlist)

    # Admin with can_request=False and valid token -> prepare succeeds
    admin_ctx = _linked_ctx(db, owner, locale="en", can_request=False, token="admin-tok")
    prep_admin = await prepare_request_media(admin_ctx, title="Dune", media_type="movie")
    assert "error" not in prep_admin
    assert prep_admin["confirmation"]["kind"] == "request_media"
    assert discover_calls == 1

    # Admin with can_request=False and valid token -> execute succeeds
    exec_admin = await execute_request_media(
        admin_ctx,
        {"rating_key": "rk-dune", "title": "Dune", "media_type": "movie", "year": 2021},
    )
    assert exec_admin["ok"] is True
    assert watchlist_calls == 1

    # Admin with can_request=False and missing Plex token -> still requires linked Plex account
    admin_no_tok = _linked_ctx(db, owner, locale="en", can_request=False, token=None)
    prep_no_tok = await prepare_request_media(admin_no_tok, title="Dune", media_type="movie")
    assert "no longer linked" in prep_no_tok["error"]
    assert discover_calls == 1

    exec_no_tok = await execute_request_media(
        admin_no_tok,
        {"rating_key": "rk-dune", "title": "Dune", "media_type": "movie", "year": 2021},
    )
    assert exec_no_tok["ok"] is False
    assert "no longer linked" in exec_no_tok["message"]
    assert watchlist_calls == 1

    # Non-admin with can_request=False -> still blocked in both prepare and execute
    viewer_ctx = _linked_ctx(db, viewer, locale="en", can_request=False, token="viewer-tok")
    prep_viewer = await prepare_request_media(viewer_ctx, title="Dune", media_type="movie")
    assert "disabled on your account" in prep_viewer["error"]
    assert prep_viewer.get("_options")
    assert discover_calls == 1

    exec_viewer = await execute_request_media(
        viewer_ctx,
        {"rating_key": "rk-dune", "title": "Dune", "media_type": "movie", "year": 2021},
    )
    assert exec_viewer["ok"] is False
    assert "disabled on your account" in exec_viewer["message"]
    assert watchlist_calls == 1


# ---------------------------------------------------------------------------
# 6. Post-lookup concurrency and targeted download enrichment in check_media
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_check_media_overlaps_limit_summary_visibility_and_targeted_qb_enrichment(
    db: Session, viewer: User, monkeypatch
):
    """For a non-admin with Pulsarr + qBittorrent, post-lookup stages overlap in wall-clock time."""
    delay = 0.08
    in_flight = 0
    max_in_flight = 0
    telemetry_calls = 0
    all_torrents_calls = 0
    non_seeding_calls = 0
    hash_requests: list[set[str]] = []

    async def radarr_lookup(term: str):
        return [{"title": "Dune: Part Two", "year": 2024, "tmdbId": 693134}]

    async def radarr_get_by_id(ext_id: int):
        return {
            "id": 44,
            "tmdbId": ext_id,
            "monitored": True,
            "hasFile": False,
            "sizeOnDisk": 0,
            "tags": [7],
        }

    async def radarr_queue():
        return [
            {
                "id": 901,
                "movieId": 44,
                "downloadId": "AABBCC112233",
                "title": "Dune.Part.Two.2024.1080p.WEB-DL",
                "status": "downloading",
                "size": 1000,
                "sizeleft": 400,
                "timeleft": "00:08:00",
            }
        ]

    async def fake_user_tags(username: str):
        nonlocal in_flight, max_in_flight
        in_flight += 1
        max_in_flight = max(max_in_flight, in_flight)
        try:
            await asyncio.sleep(delay)
            return {7}
        finally:
            in_flight -= 1

    async def fake_fetch_limit_summary(ctx: ToolContext):
        nonlocal in_flight, max_in_flight
        in_flight += 1
        max_in_flight = max(max_in_flight, in_flight)
        try:
            await asyncio.sleep(delay)
            return {
                "any_exceeded": False,
                "movie_exceeded": False,
                "show_exceeded": False,
                "pending_items": [],
                "watchlist_items": [],
            }
        finally:
            in_flight -= 1

    async def fake_get_torrents_summary(*, filter_status=None, hashes=None):
        nonlocal in_flight, max_in_flight
        hash_requests.append(set(hashes or []))
        in_flight += 1
        max_in_flight = max(max_in_flight, in_flight)
        try:
            await asyncio.sleep(delay)
            return [
                {
                    "hash": "aabbcc112233",
                    "name": "Dune.Part.Two.2024.1080p.WEB-DL",
                    "state": "downloading",
                    "raw_state": "downloading",
                    "progress": 60.0,
                    "download_speed": 12_000_000,
                    "download_speed_human": "12.0 MB/s",
                    "eta": 480,
                    "eta_human": "8m",
                    "seeds": 25,
                    "peers": 4,
                }
            ]
        finally:
            in_flight -= 1

    async def spy_telemetry(*args, **kwargs):
        nonlocal telemetry_calls
        telemetry_calls += 1
        return {"available": True, "downloads": []}

    async def spy_all_torrents():
        nonlocal all_torrents_calls
        all_torrents_calls += 1
        return []

    async def spy_non_seeding():
        nonlocal non_seeding_calls
        non_seeding_calls += 1
        return []

    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: False))
    monkeypatch.setattr(type(plex), "configured", property(lambda self: False))
    monkeypatch.setattr(type(qbittorrent), "configured", property(lambda self: True))
    monkeypatch.setattr(type(pulsarr), "configured", property(lambda self: True))

    monkeypatch.setattr(radarr, "lookup", radarr_lookup)
    monkeypatch.setattr(radarr, "get_by_external_id", radarr_get_by_id)
    monkeypatch.setattr(radarr, "get_queue", radarr_queue)
    monkeypatch.setattr(radarr, "get_user_tag_ids", fake_user_tags)
    monkeypatch.setattr(handlers, "_fetch_limit_summary", fake_fetch_limit_summary)
    monkeypatch.setattr(qbittorrent, "get_torrents_summary", fake_get_torrents_summary)
    monkeypatch.setattr(qbittorrent, "get_all_torrents_summary", spy_all_torrents)
    monkeypatch.setattr(qbittorrent, "get_non_seeding_torrents_summary", spy_non_seeding)
    monkeypatch.setattr("app.integrations.downloads.get_filtered_download_telemetry", spy_telemetry)

    ctx = _ctx(db, viewer)
    t0 = time.perf_counter()
    res = await check_media(ctx, title="Dune: Part Two", media_type="movie")
    elapsed = time.perf_counter() - t0

    assert res["found"] is True
    assert res["downloading"]["download_speed"] == "12.0 MB/s"
    assert res["downloading"]["eta"] == "8m"
    assert res["downloading"]["name"] == "Dune: Part Two (2024)"
    assert "_download_id" not in res["downloading"]
    assert "downloadId" not in res["downloading"]

    # All 3 post-lookup stages ran concurrently (3 serial stages would take >= 240ms).
    assert max_in_flight == 3, f"Expected all 3 post-lookup stages to overlap, got {max_in_flight}"
    assert elapsed < delay * 2.3, (
        f"Expected 1 concurrent post-lookup stage (~{delay * 1000:.0f}ms), took {elapsed * 1000:.1f}ms"
    )
    assert hash_requests == [{"aabbcc112233"}]
    assert telemetry_calls == 0
    assert all_torrents_calls == 0
    assert non_seeding_calls == 0


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "scenario,describe_payload",
    [
        (
            "playable",
            {
                "media_type": "movie",
                "title": "Interstellar",
                "year": 2014,
                "in_library": True,
                "available": True,
                "resolution": "1080p",
                "tags": [7],
            },
        ),
        (
            "unrequested",
            {
                "media_type": "movie",
                "title": "Dune: Messiah",
                "year": 2026,
                "in_library": False,
                "available": False,
                "tags": [],
            },
        ),
        (
            "tracked_not_downloading",
            {
                "media_type": "movie",
                "title": "The Odyssey",
                "year": 2026,
                "in_library": True,
                "available": False,
                "tags": [7],
            },
        ),
    ],
)
async def test_check_media_skips_telemetry_and_qbittorrent_when_arr_confirms_no_download(
    db: Session, viewer: User, monkeypatch, scenario: str, describe_payload: dict
):
    """Playable, unrequested, and non-downloading tracked titles make zero telemetry/qB calls."""
    telemetry_calls = 0
    find_dl_calls = 0
    qb_calls = 0

    async def fake_radarr_describe(title: str):
        return dict(describe_payload)

    async def spy_telemetry(*args, **kwargs):
        nonlocal telemetry_calls
        telemetry_calls += 1
        return {"available": True, "downloads": []}

    async def spy_find_dl(*args, **kwargs):
        nonlocal find_dl_calls
        find_dl_calls += 1
        return None

    async def spy_qb(*args, **kwargs):
        nonlocal qb_calls
        qb_calls += 1
        return []

    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: False))
    monkeypatch.setattr(type(plex), "configured", property(lambda self: False))
    monkeypatch.setattr(type(qbittorrent), "configured", property(lambda self: True))
    monkeypatch.setattr(radarr, "describe", fake_radarr_describe)
    monkeypatch.setattr("app.integrations.downloads.get_filtered_download_telemetry", spy_telemetry)
    monkeypatch.setattr("app.integrations.downloads.find_user_download", spy_find_dl)
    monkeypatch.setattr(qbittorrent, "get_torrents_summary", spy_qb)
    monkeypatch.setattr(qbittorrent, "get_all_torrents_summary", spy_qb)
    monkeypatch.setattr(qbittorrent, "get_non_seeding_torrents_summary", spy_qb)
    monkeypatch.setattr(qbittorrent, "get_transfer_info", spy_qb)

    ctx = _ctx(db, viewer)
    res = await check_media(ctx, title=describe_payload["title"], media_type="movie")

    assert res["found"] is True
    assert "downloading" not in res
    assert telemetry_calls == 0, f"{scenario}: unexpected get_filtered_download_telemetry call"
    assert find_dl_calls == 0, f"{scenario}: unexpected find_user_download call"
    assert qb_calls == 0, f"{scenario}: unexpected qbittorrent call"


@pytest.mark.asyncio
async def test_check_media_multi_episode_targeted_hash_enrichment_and_strips_internal_fields(
    db: Session, viewer: User, monkeypatch
):
    """Multi-episode show queries only its matched episode hashes and strips internal metadata."""
    hash_requests: list[set[str]] = []
    telemetry_calls = 0
    all_torrents_calls = 0

    async def sonarr_lookup(term: str):
        return [{"title": "Severance", "year": 2022, "tvdbId": 371980}]

    async def sonarr_get_by_id(ext_id: int):
        return {
            "id": 88,
            "tvdbId": ext_id,
            "monitored": True,
            "statistics": {"episodeCount": 10, "episodeFileCount": 2, "percentOfEpisodes": 20.0},
            "seasons": [],
            "tags": [3],
        }

    async def sonarr_queue():
        return [
            {
                "id": 1,
                "seriesId": 88,
                "downloadId": "HASH-EP-03",
                "title": "Severance.S02E03.1080p.WEB-DL",
                "status": "downloading",
                "size": 2000,
                "sizeleft": 1000,
                "timeleft": "00:05:00",
                "episode": {"seasonNumber": 2, "episodeNumber": 3},
            },
            {
                "id": 2,
                "seriesId": 88,
                "downloadId": "HASH-EP-04",
                "title": "Severance.S02E04.1080p.WEB-DL",
                "status": "downloading",
                "size": 2000,
                "sizeleft": 500,
                "timeleft": "00:02:00",
                "episode": {"seasonNumber": 2, "episodeNumber": 4},
            },
            # Unrelated series in queue — its hash must NOT be requested!
            {
                "id": 3,
                "seriesId": 999,
                "downloadId": "HASH-UNRELATED",
                "title": "Other.Show.S01E01.1080p",
                "status": "downloading",
                "size": 1000,
                "sizeleft": 500,
                "episode": {"seasonNumber": 1, "episodeNumber": 1},
            },
        ]

    async def fake_user_tags(username: str):
        return {3}

    async def fake_get_torrents_summary(*, filter_status=None, hashes=None):
        hash_requests.append(set(hashes or []))
        return [
            {
                "hash": "hash-ep-03",
                "name": "Severance.S02E03.1080p.WEB-DL",
                "state": "downloading",
                "raw_state": "downloading",
                "progress": 50.0,
                "download_speed": 4_000_000,
                "download_speed_human": "4.0 MB/s",
                "eta": 300,
                "eta_human": "5m",
                "seeds": 10,
                "peers": 2,
            },
            {
                "hash": "hash-ep-04",
                "name": "Severance.S02E04.1080p.WEB-DL",
                "state": "downloading",
                "raw_state": "downloading",
                "progress": 75.0,
                "download_speed": 9_000_000,
                "download_speed_human": "9.0 MB/s",
                "eta": 120,
                "eta_human": "2m",
                "seeds": 15,
                "peers": 3,
            },
        ]

    async def spy_telemetry(*args, **kwargs):
        nonlocal telemetry_calls
        telemetry_calls += 1
        return {"available": True, "downloads": []}

    async def spy_all_torrents():
        nonlocal all_torrents_calls
        all_torrents_calls += 1
        return []

    monkeypatch.setattr(type(radarr), "configured", property(lambda self: False))
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(plex), "configured", property(lambda self: False))
    monkeypatch.setattr(type(qbittorrent), "configured", property(lambda self: True))
    monkeypatch.setattr(sonarr, "lookup", sonarr_lookup)
    monkeypatch.setattr(sonarr, "get_by_external_id", sonarr_get_by_id)
    monkeypatch.setattr(sonarr, "get_queue", sonarr_queue)
    monkeypatch.setattr(sonarr, "get_user_tag_ids", fake_user_tags)
    monkeypatch.setattr(qbittorrent, "get_torrents_summary", fake_get_torrents_summary)
    monkeypatch.setattr(qbittorrent, "get_all_torrents_summary", spy_all_torrents)
    monkeypatch.setattr("app.integrations.downloads.get_filtered_download_telemetry", spy_telemetry)

    ctx = _ctx(db, viewer)
    res = await check_media(ctx, title="Severance", media_type="show")

    assert hash_requests == [{"hash-ep-03", "hash-ep-04"}]
    assert telemetry_calls == 0
    assert all_torrents_calls == 0
    downloads = res["downloading"]
    assert isinstance(downloads, list)
    assert len(downloads) == 2
    by_ep = {d["episode"]: d for d in downloads}
    assert by_ep[3]["download_speed"] == "4.0 MB/s"
    assert by_ep[3]["eta"] == "5m"
    assert by_ep[4]["download_speed"] == "9.0 MB/s"
    assert by_ep[4]["eta"] == "2m"
    for entry in downloads:
        assert not any(k.startswith("_") for k in entry)
        assert "downloadId" not in entry


@pytest.mark.asyncio
async def test_check_media_qbittorrent_only_and_degraded_arr_fallback_to_find_user_download(
    db: Session, viewer: User, owner: User, monkeypatch
):
    """qBittorrent-only mode and degraded Arr lookups still fall back to find_user_download."""
    find_calls: list[str] = []

    async def fake_find_user_download(user: User, query: str, telemetry=None):
        find_calls.append(query)
        return {
            "title": "Dune (2021)",
            "name": "Dune.2021.1080p.WEB-DL",
            "state": "downloading",
            "progress": 33.5,
            "download_speed_human": "6.2 MB/s",
            "eta_human": "14m",
            "stuck": False,
        }

    # Case 1: qBittorrent-only mode (neither Radarr nor Sonarr configured)
    qb_find_calls: list[str] = []

    async def fake_qb_find_download(query: str):
        qb_find_calls.append(query)
        return {
            "name": "Dune.2021.1080p.WEB-DL",
            "state": "downloading",
            "progress": 33.5,
            "download_speed_human": "6.2 MB/s",
            "eta_human": "14m",
        }

    monkeypatch.setattr(type(radarr), "configured", property(lambda self: False))
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: False))
    monkeypatch.setattr(type(plex), "configured", property(lambda self: False))
    monkeypatch.setattr(type(qbittorrent), "configured", property(lambda self: True))
    monkeypatch.setattr(qbittorrent, "find_download", fake_qb_find_download)
    monkeypatch.setattr("app.integrations.downloads.find_user_download", fake_find_user_download)

    ctx = _ctx(db, viewer)
    res_qb_only = await check_media(ctx, title="Dune")
    assert res_qb_only["found"] is True
    assert res_qb_only["downloading"]["progress_percent"] == 33.5
    assert res_qb_only["downloading"]["download_speed"] == "6.2 MB/s"
    assert qb_find_calls == ["Dune"]
    assert find_calls == []

    # Case 2: Degraded Arr lookup (Radarr raises IntegrationError, no results)
    find_calls.clear()

    async def radarr_fail(title: str):
        raise IntegrationError("radarr", "Radarr unavailable")

    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(radarr, "describe", radarr_fail)

    res_degraded = await check_media(ctx, title="Dune", media_type="movie")
    assert res_degraded["found"] is True
    assert res_degraded["downloading"]["progress_percent"] == 33.5
    assert "the movie manager did not respond" in res_degraded["partial"]
    assert find_calls == ["Dune"]

    # Case 3: Partial degraded Arr (Radarr fails, Sonarr returns a non-available show)
    find_calls.clear()

    async def sonarr_not_available(title: str, season: int | None = None):
        return {
            "media_type": "show",
            "title": "Dune: Prophecy",
            "year": 2024,
            "in_library": False,
            "available": False,
            "tags": [],
        }

    async def fake_sonarr_tags(username: str):
        return set()

    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: True))
    monkeypatch.setattr(sonarr, "describe", sonarr_not_available)
    monkeypatch.setattr(sonarr, "get_user_tag_ids", fake_sonarr_tags)
    monkeypatch.setattr(radarr, "get_user_tag_ids", fake_sonarr_tags)

    ctx_admin = _ctx(db, owner)
    res_partial = await check_media(ctx_admin, title="Dune")
    assert res_partial["found"] is True
    assert res_partial["downloading"]["progress_percent"] == 33.5
    assert "the movie manager did not respond" in res_partial["partial"]
    assert find_calls == ["Dune: Prophecy"]


@pytest.mark.asyncio
async def test_targeted_enrichment_falls_back_to_non_seeding_only_when_hash_missing(
    monkeypatch,
):
    """fetch_targeted_download_enrichment falls back to non-seeding only if a hash is missing."""
    from app.integrations.downloads import fetch_targeted_download_enrichment

    non_seeding_calls = 0
    hash_calls: list[set[str]] = []

    async def fake_by_hash(*, filter_status=None, hashes=None):
        hash_calls.append(set(hashes or []))
        return []  # Simulate hash not found in qBittorrent

    async def fake_non_seeding():
        nonlocal non_seeding_calls
        non_seeding_calls += 1
        return [
            {
                "hash": "other-hash",
                "name": "Inception.2010.1080p.BluRay",
                "state": "downloading",
                "raw_state": "downloading",
                "progress": 42.0,
                "download_speed": 5_000_000,
                "download_speed_human": "5.0 MB/s",
                "eta": 600,
                "eta_human": "10m",
                "seeds": 12,
                "peers": 2,
            }
        ]

    monkeypatch.setattr(type(qbittorrent), "configured", property(lambda self: True))
    monkeypatch.setattr(qbittorrent, "get_torrents_summary", fake_by_hash)
    monkeypatch.setattr(qbittorrent, "get_non_seeding_torrents_summary", fake_non_seeding)

    enriched = await fetch_targeted_download_enrichment(
        [{"_download_id": "missing-hash", "status": "downloading"}],
        title="Inception",
    )
    assert hash_calls == [{"missing-hash"}]
    assert non_seeding_calls == 1
    assert enriched[0]["download_speed_human"] == "5.0 MB/s"
    assert enriched[0]["eta_human"] == "10m"
