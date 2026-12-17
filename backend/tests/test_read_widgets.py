"""Tests for structured _widgets payloads emitted by the four read tools."""

from __future__ import annotations

from datetime import datetime, timezone

import pytest

from app.agent import handlers
from app.agent.handlers import ToolContext
from app.models import Escalation, EscalationStatus, Role, User


@pytest.mark.asyncio
async def test_get_whats_new_and_upcoming_emits_whats_new_widget(db, monkeypatch):
    user = User(
        plex_user_id="u-wn",
        plex_uuid="uuid-wn",
        username="alex",
        role=Role.USER,
    )
    db.add(user)
    db.commit()
    db.refresh(user)

    monkeypatch.setattr(type(handlers.plex), "configured", property(lambda self: True))
    monkeypatch.setattr(type(handlers.radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(handlers.sonarr), "configured", property(lambda self: True))

    async def fake_recent(limit=12):
        return [
            {
                "title": "Dune: Part Two",
                "media_type": "movie",
                "year": 2024,
                "added_at": 1730000000,
            }
        ]

    async def fake_radarr_cal(days=14):
        return [
            {
                "title": "Nosferatu",
                "year": 2024,
                "digitalRelease": "2026-12-20T00:00:00Z",
                "hasFile": False,
            }
        ]

    async def fake_sonarr_cal(days=14):
        return [
            {
                "series": {"title": "Severance", "year": 2022},
                "title": "Hello, Ms. Cobel",
                "seasonNumber": 2,
                "episodeNumber": 1,
                "airDateUtc": "2026-12-18T00:00:00Z",
                "hasFile": True,
            }
        ]

    monkeypatch.setattr(handlers.plex, "get_recently_added", fake_recent)
    monkeypatch.setattr(handlers.radarr, "get_calendar", fake_radarr_cal)
    monkeypatch.setattr(handlers.sonarr, "get_calendar", fake_sonarr_cal)

    user.locale = "en"
    ctx = ToolContext(user=user, session=db)
    res = await handlers.get_whats_new_and_upcoming(ctx, kind="both")

    widgets = res.get("_widgets")
    assert isinstance(widgets, list) and len(widgets) == 1
    w = widgets[0]
    assert w["kind"] == "whats_new"
    assert w["filter"] == "both"
    assert len(w["recently_added"]) == 1
    assert w["recently_added"][0]["title"] == "Dune: Part Two"
    assert len(w["upcoming"]) == 2
    assert w["upcoming"][0]["title"] == "Severance"
    assert w["upcoming"][0]["has_file"] is True
    assert w["upcoming"][1]["title"] == "Nosferatu"
    assert w["upcoming"][1]["has_file"] is False


@pytest.mark.asyncio
async def test_get_my_playback_history_emits_playback_history_widget(db, monkeypatch):
    user = User(
        plex_user_id="u-ph",
        plex_uuid="uuid-ph",
        username="maria",
        tautulli_user_id="42",
        role=Role.USER,
    )
    db.add(user)
    db.commit()
    db.refresh(user)

    monkeypatch.setattr(type(handlers.tautulli), "configured", property(lambda self: True))

    async def fake_history(user_id=None, length=8):
        return [
            {
                "title": "Dune",
                "media_type": "movie",
                "player": "Samsung TV",
                "transcode_decision": "transcode",
                "percent_complete": 85,
                "stopped": 1730000000,
            },
            {
                "title": "Pilot",
                "grandparent_title": "Severance",
                "parent_media_index": 1,
                "media_index": 1,
                "media_type": "episode",
                "player": "Apple TV",
                "transcode_decision": "direct play",
                "percent_complete": 100,
                "stopped": 1729900000,
            },
        ]

    from app.routers import status as status_router

    async def fake_checkup(_uid):
        return {
            "kind": "quality_downscale",
            "count": 3,
            "device": "Samsung TV",
            "from_res": "1080p",
            "to_res": "720p",
            "guide_id": "playback-quality",
        }

    monkeypatch.setattr(handlers.tautulli, "get_history", fake_history, raising=False)
    monkeypatch.setattr(status_router, "_compute_playback_checkup", fake_checkup)

    user.locale = "el"
    ctx = ToolContext(user=user, session=db)
    res = await handlers.get_my_playback_history(ctx, limit=5)

    widgets = res.get("_widgets")
    assert isinstance(widgets, list) and len(widgets) == 1
    w = widgets[0]
    assert w["kind"] == "playback_history"
    assert w["had_transcode"] is True
    assert w["checkup"]["kind"] == "quality_downscale"
    assert len(w["items"]) == 2
    assert w["items"][0]["title"] == "Dune"
    assert w["items"][0]["is_transcoding"] is True
    assert w["items"][1]["title"] == "Severance S01E01 — Pilot"
    assert w["items"][1]["is_transcoding"] is False


@pytest.mark.asyncio
async def test_admin_get_escalations_emits_admin_escalations_widget(db):
    admin = User(
        plex_user_id="u-adm",
        plex_uuid="uuid-adm",
        username="owner",
        role=Role.ADMIN,
    )
    reporter = User(
        plex_user_id="u-rep",
        plex_uuid="uuid-rep",
        username="nikos",
        role=Role.USER,
    )
    db.add(admin)
    db.add(reporter)
    db.commit()
    db.refresh(admin)
    db.refresh(reporter)

    esc = Escalation(
        user_id=reporter.id or 1,
        summary="Greek subtitles out of sync on Dune",
        status=EscalationStatus.OPEN,
        created_at=datetime.now(timezone.utc),
    )
    db.add(esc)
    db.commit()
    db.refresh(esc)

    admin.locale = "en"
    res_en = await handlers.admin_get_escalations(
        ToolContext(user=admin, session=db),
        status="open",
    )
    assert len(res_en["_widgets"]) == 1
    w_en = res_en["_widgets"][0]
    assert w_en["kind"] == "admin_escalations"
    assert w_en["title"] == "User escalations"
    assert w_en["status_filter"] == "open"
    assert len(w_en["items"]) == 1
    assert w_en["items"][0]["user"] == "nikos"
    assert w_en["items"][0]["status"] == "open"

    admin.locale = "el"
    res_el = await handlers.admin_get_escalations(
        ToolContext(user=admin, session=db),
    )
    assert res_el["_widgets"][0]["title"] == "Αναφορές χρηστών"


@pytest.mark.asyncio
async def test_admin_get_all_quotas_emits_admin_quotas_widget(db, monkeypatch):
    admin = User(
        plex_user_id="u-adm-q",
        plex_uuid="uuid-adm-q",
        username="owner",
        role=Role.ADMIN,
    )
    db.add(admin)
    db.commit()
    db.refresh(admin)

    from app.routers import admin as admin_router

    async def fake_admin_quotas(_user, _session):
        return {
            "configured": True,
            "users": [
                {
                    "user_id": 1,
                    "username": "eleni",
                    "role": "user",
                    "pulsarr_user_id": "p-1",
                    "can_request": True,
                    "pending_held": {"movie": 1, "show": 0},
                    "quota": {
                        "movie": {
                            "used": 3,
                            "limit": 5,
                            "exceeded": False,
                            "pending_held": 1,
                            "watchlist_cap": 10,
                            "watchlist_usage": 4,
                            "watchlist_cap_exceeded": False,
                        },
                        "show": None,
                        "any_exceeded": False,
                        "movie_exceeded": False,
                        "show_exceeded": False,
                    },
                }
            ],
        }

    monkeypatch.setattr(admin_router, "admin_quotas", fake_admin_quotas)

    admin.locale = "en"
    res_en = await handlers.admin_get_all_quotas(
        ToolContext(user=admin, session=db)
    )
    assert len(res_en["_widgets"]) == 1
    w = res_en["_widgets"][0]
    assert w["kind"] == "admin_quotas"
    assert w["title"] == "User request quotas"
    assert w["configured"] is True
    assert len(w["users"]) == 1
    assert w["users"][0]["username"] == "eleni"
    assert w["users"][0]["pending_held"]["movie"] == 1
    assert w["users"][0]["quota"]["movie"]["used"] == 3

    admin.locale = "el"
    res_el = await handlers.admin_get_all_quotas(
        ToolContext(user=admin, session=db)
    )
    assert res_el["_widgets"][0]["title"] == "Όρια αιτημάτων χρηστών"


@pytest.mark.asyncio
async def test_get_whats_new_and_upcoming_compacts_llm_payload_and_keeps_full_widget(
    db, monkeypatch
):
    user = User(
        plex_user_id="u-wn-compact",
        plex_uuid="uuid-wn-compact",
        username="alex",
        role=Role.USER,
    )
    db.add(user)
    db.commit()
    db.refresh(user)

    monkeypatch.setattr(type(handlers.plex), "configured", property(lambda self: True))
    monkeypatch.setattr(type(handlers.radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(handlers.sonarr), "configured", property(lambda self: True))

    async def fake_recent(limit=12):
        return [
            {
                "title": f"Movie {i}",
                "media_type": "movie",
                "year": 2024,
                "added_at": 1730000000 + i,
            }
            for i in range(12)
        ]

    async def fake_radarr_cal(days=14):
        return [
            {
                "title": f"Upcoming Movie {i}",
                "year": 2026,
                "digitalRelease": f"2026-12-{10 + i:02d}T00:00:00Z",
                "hasFile": i == 0,
            }
            for i in range(8)
        ]

    async def fake_sonarr_cal(days=14):
        return [
            {
                "series": {"title": f"Show {i}", "year": 2025},
                "title": f"Episode Title {i}",
                "seasonNumber": 2,
                "episodeNumber": i + 1,
                "airDateUtc": f"2026-12-{18 + i:02d}T00:00:00Z",
                "hasFile": False,
            }
            for i in range(7)
        ]

    monkeypatch.setattr(handlers.plex, "get_recently_added", fake_recent)
    monkeypatch.setattr(handlers.radarr, "get_calendar", fake_radarr_cal)
    monkeypatch.setattr(handlers.sonarr, "get_calendar", fake_sonarr_cal)

    ctx = ToolContext(user=user, session=db)
    res = await handlers.get_whats_new_and_upcoming(ctx, kind="both")

    assert res["recently_added_count"] == 12
    assert len(res["recently_added"]) == 5
    assert res["recently_added_truncated"] is True
    assert res["recently_added"][0]["title"] == "Movie 0"
    assert "added_at" not in res["recently_added"][0]

    assert res["upcoming_count"] == 15
    assert len(res["upcoming"]) == 5
    assert res["upcoming_truncated"] is True
    assert res["upcoming"][0]["title"] == "Upcoming Movie 0"
    assert res["upcoming"][0]["release_date"] == "2026-12-10"
    assert res["upcoming"][0]["has_file"] is True

    # Full uncompacted lists remain in _widgets[0]
    w = res["_widgets"][0]
    assert len(w["recently_added"]) == 12
    assert "added_at" in w["recently_added"][0]
    assert len(w["upcoming"]) == 15
    assert w["upcoming"][-1]["episode_title"] == "Episode Title 6"

    # Lists within the cap omit truncation flags
    async def fake_small_recent(limit=12):
        return [{"title": "Only One", "media_type": "movie", "year": 2024}]

    async def fake_small_cal(days=14):
        return []

    monkeypatch.setattr(handlers.plex, "get_recently_added", fake_small_recent)
    monkeypatch.setattr(handlers.radarr, "get_calendar", fake_small_cal)
    monkeypatch.setattr(handlers.sonarr, "get_calendar", fake_small_cal)

    small_res = await handlers.get_whats_new_and_upcoming(ctx, kind="both")
    assert small_res["recently_added_count"] == 1
    assert "recently_added_truncated" not in small_res
    assert small_res["upcoming_count"] == 0
    assert "upcoming_truncated" not in small_res


@pytest.mark.asyncio
async def test_get_my_playback_history_compacts_llm_payload_prioritizing_transcodes(
    db, monkeypatch
):
    user = User(
        plex_user_id="u-ph-compact",
        plex_uuid="uuid-ph-compact",
        username="maria",
        tautulli_user_id="99",
        role=Role.USER,
    )
    db.add(user)
    db.commit()
    db.refresh(user)

    monkeypatch.setattr(type(handlers.tautulli), "configured", property(lambda self: True))

    async def fake_history(user_id=None, length=8):
        rows = [
            {
                "title": f"Direct Movie {i}",
                "media_type": "movie",
                "player": "Apple TV",
                "transcode_decision": "direct play",
                "percent_complete": 100,
                "stopped": 1730000000 - i * 100,
            }
            for i in range(6)
        ]
        rows.extend(
            [
                {
                    "title": "Transcoded Film A",
                    "media_type": "movie",
                    "player": "Samsung TV",
                    "transcode_decision": "transcode",
                    "video_decision": "transcode",
                    "audio_decision": "copy",
                    "percent_complete": 70,
                    "stopped": 1729990000,
                },
                {
                    "title": "Transcoded Film B",
                    "media_type": "movie",
                    "player": "Chrome",
                    "transcode_decision": "transcode",
                    "subtitle_decision": "burn",
                    "percent_complete": 45,
                    "stopped": 1729980000,
                },
            ]
        )
        return rows

    from app.routers import status as status_router

    async def fake_checkup(_uid):
        return None

    monkeypatch.setattr(handlers.tautulli, "get_history", fake_history, raising=False)
    monkeypatch.setattr(status_router, "_compute_playback_checkup", fake_checkup)

    ctx = ToolContext(user=user, session=db)
    res = await handlers.get_my_playback_history(ctx, limit=8)

    assert res["count"] == 8
    assert res["transcode_count"] == 2
    assert res["history_truncated"] is True
    assert len(res["history"]) == 5
    # Transcodes are prioritized first in the compact LLM slice
    assert res["history"][0]["title"] == "Transcoded Film A"
    assert res["history"][0]["is_transcoding"] is True
    assert res["history"][0]["video_decision"] == "transcode"
    assert res["history"][1]["title"] == "Transcoded Film B"
    assert res["history"][1]["subtitle_decision"] == "burn"
    assert "watched_at" not in res["history"][0]
    assert "percent_complete" not in res["history"][2]
    assert "transcode_decision" not in res["history"][2]

    # Full uncompacted items remain in _widgets[0]["items"] in original order
    w = res["_widgets"][0]
    assert len(w["items"]) == 8
    assert w["items"][0]["title"] == "Direct Movie 0"
    assert "watched_at" in w["items"][0]
    assert w["items"][0]["percent_complete"] == 100

    # Small history omits history_truncated
    small_res = await handlers.get_my_playback_history(ctx, limit=3)
    assert small_res["count"] == 3
    assert small_res["transcode_count"] == 0
    assert "history_truncated" not in small_res
    assert small_res["history"][0]["title"] == "Direct Movie 0"

