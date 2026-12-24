"""Regression tests for pre-slice deduplication, synthetic ID stability, and cross-page dedupe."""

from __future__ import annotations

import json
from datetime import UTC, datetime, timedelta

import pytest
from fastapi.testclient import TestClient
from sqlmodel import Session

from app.integrations.arr import radarr, sonarr
from app.integrations.plex import plex
from app.integrations.plex_discover import plex_discover
from app.integrations.pulsarr import pulsarr
from app.models import RequestAudit, User
from app.routers import requests as requests_router
from app.security import COOKIE_NAME, encrypt_token, issue_session


@pytest.fixture
def paged_user(db: Session) -> User:
    user = User(
        plex_uuid="uuid-paged-user",
        plex_user_id="9101",
        username="pageduser",
        locale="en",
        pulsarr_user_id="pul-9101",
        plex_token_encrypted=encrypt_token("paged-plex-token"),
    )
    db.add(user)
    db.commit()
    db.refresh(user)
    return user


def _configure_hermetic_upstreams(monkeypatch, *, downloads=None, watchlist=None):
    requests_router.build_availability_index.cache_clear()

    async def fake_dl(_user):
        return {"available": True, "downloads": list(downloads or [])}

    async def fake_watchlist(_token: str):
        return list(watchlist or [])

    monkeypatch.setattr(type(radarr), "configured", property(lambda self: False))
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: False))
    monkeypatch.setattr(type(pulsarr), "configured", property(lambda self: False))
    monkeypatch.setattr(type(plex), "configured", property(lambda self: False))
    monkeypatch.setattr(requests_router, "get_filtered_download_telemetry", fake_dl)
    monkeypatch.setattr(plex_discover, "get_watchlist", fake_watchlist)


def test_deduplicates_repeated_titles_across_page_boundaries_before_slicing(
    client: TestClient, paged_user: User, db: Session, monkeypatch
):
    """Repeated RequestAudit rows across page boundaries are deduplicated before offset/limit
    slicing, keeping the newest row per key and computing has_more from deduplicated rows.
    """
    _configure_hermetic_upstreams(monkeypatch)
    base_time = datetime(2026, 1, 1, tzinfo=UTC)

    # Seed 4 older duplicate rows of titles that will also appear newer on page 1,
    # plus 52 unique titles total (so page 1 has 50 unique items and page 2 has 2).
    # Older duplicates (oldest timestamps):
    for idx in range(4):
        db.add(
            RequestAudit(
                user_id=paged_user.id,
                media_type="movie",
                title=f"Film {51 - idx:02d}",
                external_id=f"rk-film-{51 - idx:02d}",
                backend="pulsarr",
                result="cancelled",
                detail=json.dumps({"year": 2020}),
                created_at=base_time + timedelta(minutes=idx),
            )
        )

    # 52 unique films (newest = Film 51, oldest unique = Film 00)
    for i in range(52):
        db.add(
            RequestAudit(
                user_id=paged_user.id,
                media_type="movie",
                title=f"Film {i:02d}",
                external_id=f"rk-film-{i:02d}",
                backend="pulsarr",
                result="completed",
                detail=json.dumps({"year": 2024}),
                created_at=base_time + timedelta(minutes=10 + i),
            )
        )
    db.commit()

    client.cookies.set(COOKIE_NAME, issue_session(paged_user.id))

    resp1 = client.get("/api/requests/me?limit=50&offset=0")
    assert resp1.status_code == 200
    body1 = resp1.json()
    assert body1["has_more"] is True
    titles1 = [r["title"] for r in body1["requests"]]
    assert len(titles1) == 50
    assert titles1[0] == "Film 51"
    assert titles1[-1] == "Film 02"
    # Newest rows won over older cancelled duplicates
    by_title1 = {r["title"]: r for r in body1["requests"]}
    for idx in range(4):
        assert by_title1[f"Film {51 - idx:02d}"]["status"] == "completed"

    resp2 = client.get("/api/requests/me?limit=50&offset=50")
    assert resp2.status_code == 200
    body2 = resp2.json()
    assert body2["has_more"] is False
    titles2 = [r["title"] for r in body2["requests"]]
    assert titles2 == ["Film 01", "Film 00"]
    assert set(titles1).isdisjoint(set(titles2))

    # Also verify has_more is False when raw rows > limit but deduplicated count <= limit
    resp_all = client.get("/api/requests/me?limit=52&offset=0")
    assert resp_all.status_code == 200
    body_all = resp_all.json()
    assert len(body_all["requests"]) == 52
    assert body_all["has_more"] is False


def test_unmatched_downloads_without_hash_receive_distinct_deterministic_ids(
    client: TestClient, paged_user: User, monkeypatch
):
    """Unmatched downloads missing a hash never collide on dl-unknown and receive stable IDs."""
    downloads = [
        {
            "name": "Alpha Movie",
            "clean_title": "Alpha Movie",
            "media_type": "movie",
            "progress": 15.0,
        },
        {
            "hash": "",
            "name": "Beta Movie",
            "clean_title": "Beta Movie",
            "media_type": "movie",
            "progress": 55.0,
        },
        {
            "hash": "   ",
            "name": "Gamma Show",
            "clean_title": "Gamma Show",
            "media_type": "show",
            "season": 1,
            "progress": 30.0,
        },
        {
            "hash": None,
            "name": "Gamma Show (S02)",
            "clean_title": "Gamma Show",
            "media_type": "show",
            "season": 2,
            "progress": 80.0,
        },
    ]
    _configure_hermetic_upstreams(monkeypatch, downloads=downloads)
    client.cookies.set(COOKIE_NAME, issue_session(paged_user.id))

    resp1 = client.get("/api/requests/me")
    assert resp1.status_code == 200
    items1 = resp1.json()["requests"]
    ids1 = [item["id"] for item in items1]

    # Alpha, Beta, and Gamma Show (deduped by title in unmatched_dls, so 3 items)
    assert len(ids1) == 3
    assert all(item_id != "dl-unknown" for item_id in ids1)
    assert all(item_id.startswith("dl-synth-") for item_id in ids1)
    assert len(set(ids1)) == len(ids1), f"Expected distinct synthetic IDs, got {ids1}"

    # Deterministic across repeated polls
    resp2 = client.get("/api/requests/me")
    assert resp2.status_code == 200
    ids2 = [item["id"] for item in resp2.json()["requests"]]
    assert ids2 == ids1

    # Direct helper check: same title + media type with different seasons produce distinct IDs
    s1_id = requests_router._synthetic_download_id(
        {}, dl_name="Gamma Show", dl_media_type="show", dl_season=1
    )
    s2_id = requests_router._synthetic_download_id(
        {}, dl_name="Gamma Show", dl_media_type="show", dl_season=2
    )
    assert s1_id != s2_id
    assert s1_id != "dl-unknown"
    assert s2_id != "dl-unknown"


def test_older_audit_row_prevents_duplicate_synthetic_dl_and_wl_on_page_1(
    client: TestClient, paged_user: User, db: Session, monkeypatch
):
    """Titles that live on page 2 as older RequestAudit rows are not duplicated on page 1
    as synthetic dl- or wl- cards.
    """
    base_time = datetime(2026, 1, 1, tzinfo=UTC)
    for i in range(55):
        db.add(
            RequestAudit(
                user_id=paged_user.id,
                media_type="movie",
                title=f"Catalog Title {i:02d}",
                external_id=f"rk-cat-{i:02d}",
                backend="pulsarr",
                result="submitted",
                detail=json.dumps({"year": 2024}),
                created_at=base_time + timedelta(minutes=i),
            )
        )
    db.commit()

    # Catalog Title 01 and Catalog Title 02 are on page 2 (oldest 5: 04, 03, 02, 01, 00).
    downloads = [
        {
            "hash": "hash-older-1",
            "name": "Catalog Title 01",
            "clean_title": "Catalog Title 01",
            "media_type": "movie",
            "progress": 60.0,
        },
        {
            "hash": "hash-brand-new",
            "name": "Brand New Download",
            "clean_title": "Brand New Download",
            "media_type": "movie",
            "progress": 25.0,
        },
    ]
    watchlist = [
        {
            "rating_key": "rk-cat-02",
            "title": "Catalog Title 02",
            "year": 2024,
            "media_type": "movie",
        },
        {
            "rating_key": "rk-wl-new",
            "title": "Brand New Watchlist",
            "year": 2025,
            "media_type": "movie",
        },
    ]
    _configure_hermetic_upstreams(monkeypatch, downloads=downloads, watchlist=watchlist)
    client.cookies.set(COOKIE_NAME, issue_session(paged_user.id))

    resp1 = client.get("/api/requests/me?limit=50&offset=0")
    assert resp1.status_code == 200
    body1 = resp1.json()
    assert body1["has_more"] is True
    titles1 = [r["title"] for r in body1["requests"]]
    ids1 = {r["id"] for r in body1["requests"]}

    # Active page-2 download pins onto page 1 with its real audit_id (not as a synthetic dl-* card),
    # while idle page-2 watchlist items remain suppressed on page 1.
    assert "dl-hash-older-1" not in ids1
    pinned_cat_01 = next((r for r in body1["requests"] if r["title"] == "Catalog Title 01"), None)
    assert pinned_cat_01 is not None
    assert pinned_cat_01["audit_id"] is not None
    assert pinned_cat_01["id"] == str(pinned_cat_01["audit_id"])
    assert pinned_cat_01["status"] == "downloading"
    assert pinned_cat_01["progress"] == 60.0

    assert "Catalog Title 02" not in titles1
    assert "wl-rk-cat-02" not in ids1

    # Truly new synthetic download and watchlist items still appear on page 1
    assert "dl-hash-brand-new" in ids1
    assert "wl-rk-wl-new" in ids1

    # Page 2 contains the older audit rows once each
    resp2 = client.get("/api/requests/me?limit=50&offset=50")
    assert resp2.status_code == 200
    body2 = resp2.json()
    assert body2["has_more"] is False
    titles2 = [r["title"] for r in body2["requests"]]
    assert titles2 == [
        "Catalog Title 04",
        "Catalog Title 03",
        "Catalog Title 02",
        "Catalog Title 01",
        "Catalog Title 00",
    ]


def test_requests_me_exposes_rating_key_across_audit_watchlist_and_downloads(
    client: TestClient, paged_user: User, db: Session, monkeypatch
):
    """/api/requests/me includes rating_key for Pulsarr audit rows, watchlist-matched
    legacy rows, and synthetic watchlist items, while keeping it optional for legacy
    non-Pulsarr audit rows and download-only items.
    """
    base_time = datetime(2026, 2, 1, tzinfo=UTC)

    # 1. Pulsarr audit row with external_id (no longer on watchlist)
    db.add(
        RequestAudit(
            user_id=paged_user.id,
            media_type="movie",
            title="Dune",
            external_id="rk-dune-2021",
            backend="pulsarr",
            result="completed",
            detail=json.dumps({"year": 2021}),
            created_at=base_time + timedelta(minutes=3),
        )
    )
    # 2. Legacy non-Pulsarr audit row that matches a watchlist item by title
    db.add(
        RequestAudit(
            user_id=paged_user.id,
            media_type="movie",
            title="Arrival",
            external_id="",
            backend="radarr",
            result="submitted",
            detail=json.dumps({"year": 2016}),
            created_at=base_time + timedelta(minutes=2),
        )
    )
    # 3. Legacy non-Pulsarr audit row with no watchlist match
    db.add(
        RequestAudit(
            user_id=paged_user.id,
            media_type="movie",
            title="Legacy Film",
            external_id="999",
            backend="radarr",
            result="submitted",
            detail=json.dumps({"year": 1999}),
            created_at=base_time + timedelta(minutes=1),
        )
    )
    db.commit()

    downloads = [
        {
            "hash": "dl-hash-only",
            "name": "Download Only Movie",
            "clean_title": "Download Only Movie",
            "media_type": "movie",
            "year": 2024,
            "progress": 42.0,
        }
    ]
    watchlist = [
        {
            "rating_key": "rk-arrival-2016",
            "title": "Arrival",
            "year": 2016,
            "media_type": "movie",
        },
        {
            "rating_key": "rk-dune-prophecy",
            "title": "Dune: Prophecy",
            "year": 2024,
            "media_type": "show",
        },
    ]
    _configure_hermetic_upstreams(monkeypatch, downloads=downloads, watchlist=watchlist)
    client.cookies.set(COOKIE_NAME, issue_session(paged_user.id))

    resp = client.get("/api/requests/me?limit=50&offset=0")
    assert resp.status_code == 200
    by_title = {item["title"]: item for item in resp.json()["requests"]}

    assert by_title["Dune"]["rating_key"] == "rk-dune-2021"
    assert by_title["Arrival"]["rating_key"] == "rk-arrival-2016"
    assert by_title["Legacy Film"]["rating_key"] is None
    assert by_title["Dune: Prophecy"]["rating_key"] == "rk-dune-prophecy"
    assert by_title["Download Only Movie"].get("rating_key") is None


def test_completed_audit_on_page_2_surfaces_synthetic_cards_on_page_1_without_page_1_duplicates(
    client: TestClient, paged_user: User, db: Session, monkeypatch
):
    """Completed audits on page 2 do not suppress page-1 synthetic dl-*/wl-* cards,
    while a completed audit rendered on page 1 is reconciled in place without duplication.
    """
    base_time = datetime(2026, 3, 1, tzinfo=UTC)

    # Older completed audits sitting on page 2 (offset=50)
    db.add(
        RequestAudit(
            user_id=paged_user.id,
            media_type="movie",
            title="Page 2 Re-Watchlisted",
            external_id="rk-p2-wl",
            backend="pulsarr",
            result="completed",
            created_at=base_time,
        )
    )
    db.add(
        RequestAudit(
            user_id=paged_user.id,
            media_type="movie",
            title="Page 2 Re-Downloading",
            external_id="rk-p2-dl",
            backend="pulsarr",
            result="completed",
            created_at=base_time + timedelta(minutes=1),
        )
    )
    # 50 newer completed audits occupying page 1 (newest = Page 1 Film 49)
    for idx in range(50):
        db.add(
            RequestAudit(
                user_id=paged_user.id,
                media_type="movie",
                title=f"Page 1 Film {idx:02d}",
                external_id=f"rk-p1-{idx:02d}",
                backend="pulsarr",
                result="completed",
                created_at=base_time + timedelta(hours=1, minutes=idx),
            )
        )
    db.commit()

    downloads = [
        {
            "hash": "hash-p2-redl",
            "title": "Page 2 Re-Downloading",
            "clean_title": "Page 2 Re-Downloading",
            "base_title": "Page 2 Re-Downloading",
            "media_type": "movie",
            "progress": 64.0,
            "stuck": False,
        },
        {
            "hash": "hash-p1-49",
            "title": "Page 1 Film 49",
            "clean_title": "Page 1 Film 49",
            "base_title": "Page 1 Film 49",
            "media_type": "movie",
            "progress": 22.0,
            "stuck": False,
        },
    ]
    watchlist = [
        {
            "rating_key": "rk-p2-wl",
            "title": "Page 2 Re-Watchlisted",
            "year": 2020,
            "media_type": "movie",
        },
        {
            "rating_key": "rk-p1-48",
            "title": "Page 1 Film 48",
            "year": 2024,
            "media_type": "movie",
        },
    ]
    _configure_hermetic_upstreams(monkeypatch, downloads=downloads, watchlist=watchlist)

    client.cookies.set(COOKIE_NAME, issue_session(paged_user.id))
    resp = client.get("/api/requests/me?limit=50&offset=0")
    assert resp.status_code == 200
    body = resp.json()
    assert body["has_more"] is True

    items = body["requests"]
    by_id = {r["id"]: r for r in items}

    # Page-2 completed audits surface as live synthetic cards on page 1
    assert "dl-hash-p2-redl" in by_id
    assert by_id["dl-hash-p2-redl"]["status"] == "downloading"
    assert by_id["dl-hash-p2-redl"]["progress"] == 64.0

    assert "wl-rk-p2-wl" in by_id
    assert by_id["wl-rk-p2-wl"]["status"] == "queued"

    # Page-1 completed audits are updated in place and NOT duplicated as synthetic cards
    assert "dl-hash-p1-49" not in by_id
    assert "wl-rk-p1-48" not in by_id
    p1_49_matches = [r for r in items if r["title"] == "Page 1 Film 49"]
    p1_48_matches = [r for r in items if r["title"] == "Page 1 Film 48"]
    assert len(p1_49_matches) == 1
    assert p1_49_matches[0]["status"] == "downloading"
    assert p1_49_matches[0]["progress"] == 22.0
    assert len(p1_48_matches) == 1
    assert p1_48_matches[0]["status"] == "queued"


def test_same_title_movie_and_show_stay_isolated_across_audits_downloads_and_watchlist(
    client: TestClient, paged_user: User, db: Session, monkeypatch
):
    """Same-title movies and TV shows must never deduplicate or suppress each other
    across audit rows, active downloads, or watchlist items.
    """
    base_time = datetime(2026, 3, 1, tzinfo=UTC)

    # Two audit rows with the exact same title and no external_id: one movie, one show
    db.add(
        RequestAudit(
            user_id=paged_user.id,
            media_type="movie",
            title="Fargo",
            external_id=None,
            backend="radarr",
            result="submitted",
            detail=json.dumps({"year": 1996}),
            created_at=base_time,
        )
    )
    db.add(
        RequestAudit(
            user_id=paged_user.id,
            media_type="show",
            title="Fargo",
            external_id=None,
            backend="sonarr",
            result="submitted",
            detail=json.dumps({"year": 2014}),
            created_at=base_time + timedelta(minutes=1),
        )
    )
    # A movie audit for "The Office" while the show is only on the watchlist
    db.add(
        RequestAudit(
            user_id=paged_user.id,
            media_type="movie",
            title="The Office",
            external_id="rk-office-movie",
            backend="pulsarr",
            result="submitted",
            detail=json.dumps({"year": 2001}),
            created_at=base_time + timedelta(minutes=2),
        )
    )
    db.commit()

    downloads = [
        {
            "hash": "hash-fargo-movie",
            "title": "Fargo (1996)",
            "clean_title": "Fargo (1996)",
            "base_title": "Fargo",
            "media_type": "movie",
            "progress": 25.0,
            "state": "downloading",
            "stuck": False,
        },
        {
            "hash": "hash-fargo-show",
            "title": "Fargo - S01E01",
            "clean_title": "Fargo - S01E01",
            "base_title": "Fargo",
            "media_type": "show",
            "season": 1,
            "progress": 80.0,
            "state": "downloading",
            "stuck": False,
        },
    ]
    watchlist = [
        {
            "rating_key": "rk-fargo-movie",
            "title": "Fargo",
            "year": 1996,
            "media_type": "movie",
            "thumb": "/thumb/fargo-movie.jpg",
        },
        {
            "rating_key": "rk-fargo-show",
            "title": "Fargo",
            "year": 2014,
            "media_type": "show",
            "thumb": "/thumb/fargo-show.jpg",
        },
        {
            "rating_key": "rk-office-show",
            "title": "The Office",
            "year": 2005,
            "media_type": "show",
            "thumb": "/thumb/office-show.jpg",
        },
    ]
    _configure_hermetic_upstreams(monkeypatch, downloads=downloads, watchlist=watchlist)
    client.cookies.set(COOKIE_NAME, issue_session(paged_user.id))

    resp = client.get("/api/requests/me")
    assert resp.status_code == 200
    items = resp.json()["requests"]

    fargo_movie = next(
        (r for r in items if r["title"] == "Fargo" and r["media_type"] == "movie"), None
    )
    fargo_show = next(
        (r for r in items if r["title"] == "Fargo" and r["media_type"] == "show"), None
    )
    assert fargo_movie is not None
    assert fargo_show is not None
    assert fargo_movie["progress"] == 25.0
    assert fargo_movie["thumb"] == "/thumb/fargo-movie.jpg"
    assert fargo_show["progress"] == 80.0
    assert fargo_show["thumb"] == "/thumb/fargo-show.jpg"

    # Watchlist card for "The Office" (show) is NOT suppressed by the movie audit of the same title
    office_movie = next(
        (r for r in items if r["title"] == "The Office" and r["media_type"] == "movie"), None
    )
    office_show = next(
        (r for r in items if r["title"] == "The Office" and r["media_type"] == "show"), None
    )
    assert office_movie is not None
    assert office_show is not None
    assert office_show["id"] == "wl-rk-office-show"


def test_multiple_active_tv_episodes_select_worst_for_audit_and_keep_extras_visible(
    client: TestClient, paged_user: User, db: Session, monkeypatch
):
    """When a TV show audit has multiple active episode downloads, the audit card binds
    the highest-severity stuck download while extra active episodes stay visible with
    unique synthetic IDs and never duplicate the already-bound episode.
    """
    db.add(
        RequestAudit(
            user_id=paged_user.id,
            media_type="show",
            title="Severance",
            external_id="rk-severance",
            backend="pulsarr",
            result="submitted",
            detail=json.dumps({"year": 2022}),
            created_at=datetime(2026, 3, 2, tzinfo=UTC),
        )
    )
    db.commit()

    downloads = [
        {
            "hash": "hash-sev-ep1",
            "title": "Severance - S02E01",
            "clean_title": "Severance - S02E01",
            "base_title": "Severance",
            "media_type": "show",
            "season": 2,
            "progress": 55.0,
            "state": "downloading",
            "stuck": False,
        },
        {
            "hash": "hash-sev-ep2",
            "title": "Severance - S02E02",
            "clean_title": "Severance - S02E02",
            "base_title": "Severance",
            "media_type": "show",
            "season": 2,
            "progress": 12.0,
            "state": "downloading",
            "stuck": True,
            "stuck_reason": "no_space",
            "stuck_message": "Not enough disk space",
        },
        # Duplicate hash of the stuck episode must NOT produce a duplicate card
        {
            "hash": "hash-sev-ep2",
            "title": "Severance - S02E02",
            "clean_title": "Severance - S02E02",
            "base_title": "Severance",
            "media_type": "show",
            "season": 2,
            "progress": 12.0,
            "state": "downloading",
            "stuck": True,
            "stuck_reason": "no_space",
        },
        {
            "hash": "",
            "title": "Severance - S02E03",
            "clean_title": "Severance - S02E03",
            "base_title": "Severance",
            "media_type": "show",
            "season": 2,
            "progress": 77.0,
            "state": "downloading",
            "stuck": False,
        },
    ]
    _configure_hermetic_upstreams(monkeypatch, downloads=downloads)
    client.cookies.set(COOKIE_NAME, issue_session(paged_user.id))

    resp = client.get("/api/requests/me")
    assert resp.status_code == 200
    items = resp.json()["requests"]

    # 1 audit card (bound to stuck S02E02) + 2 extra episode cards (S02E01 and S02E03)
    assert len(items) == 3
    ids = [r["id"] for r in items]
    assert len(set(ids)) == 3

    audit_card = next(r for r in items if r["audit_id"] is not None)
    assert audit_card["title"] == "Severance"
    assert audit_card["status"] == "stuck"
    assert audit_card["stuck_reason"] == "no_space"
    assert audit_card["progress"] == 12.0

    extra_cards = [r for r in items if r["audit_id"] is None]
    extra_titles = {r["title"] for r in extra_cards}
    assert extra_titles == {"Severance - S02E01", "Severance - S02E03"}
    assert "dl-hash-sev-ep1" in {r["id"] for r in extra_cards}
    assert "dl-hash-sev-ep2" not in {r["id"] for r in extra_cards}
    ep3_card = next(r for r in extra_cards if r["title"] == "Severance - S02E03")
    assert ep3_card["id"].startswith("dl-synth-")
    assert ep3_card["progress"] == 77.0



