"""Unit tests for structured widget diagnostic codes emitted by backend helpers and handlers."""

from __future__ import annotations

import pytest

from app import subtitles
from app.agent import handlers
from app.agent.handlers import ToolContext
from app.integrations.tautulli import normalise_session
from app.models import Role, SubtitleRequest, User


def test_subtitle_reason_code_and_throughput_note_code():
    assert subtitles.reason_code("unavailable", detail="image_subtitles_only") == "unavailable_image_subtitles_only"
    assert subtitles.reason_code("unavailable", detail="no_subtitles") == "unavailable_no_subtitles"
    assert subtitles.reason_code("unavailable", detail="no_source_language") == "unavailable_no_source_language"
    assert subtitles.reason_code("unavailable", detail="media_unreachable") == "unavailable_media_unreachable"
    assert subtitles.reason_code("unavailable", detail="ffmpeg_unavailable") == "unavailable_ffmpeg_unavailable"
    assert subtitles.reason_code("unavailable", detail="probe_failed") == "unavailable_probe_failed"
    assert subtitles.reason_code("unavailable", detail="something_new") == "unavailable_generic"
    assert subtitles.reason_code("available", detail="file") is None

    assert subtitles.throughput_note_code(None) is None
    assert subtitles.throughput_note_code({"reason": None}) is None
    assert subtitles.throughput_note_code({"reason": "paused"}) == ("throughput_paused", {})
    assert subtitles.throughput_note_code({"reason": "stopped"}) == ("throughput_stopped", {})
    assert subtitles.throughput_note_code({"reason": "quota"}) == ("throughput_quota", {})
    assert subtitles.throughput_note_code(
        {"reason": "quota", "paused_until": "2026-12-16T14:00:00Z"}
    ) == ("throughput_quota_until", {"paused_until": "2026-12-16T14:00:00Z"})


@pytest.mark.asyncio
async def test_playback_and_admin_sessions_widgets_emit_reason_codes(db, monkeypatch):
    admin = User(
        plex_user_id="u-adm-pb",
        plex_uuid="uuid-adm-pb",
        username="owner",
        tautulli_user_id="99",
        role=Role.ADMIN,
    )
    db.add(admin)
    db.commit()
    db.refresh(admin)

    monkeypatch.setattr(type(handlers.tautulli), "configured", property(lambda self: True))

    raw_session = {
        "session_key": "sess-1",
        "media_type": "movie",
        "full_title": "Dune: Part Two",
        "user_id": "99",
        "friendly_name": "owner",
        "state": "buffering",
        "progress_percent": "42",
        "player": "Apple TV",
        "product": "Plex for Apple TV",
        "platform": "tvOS",
        "location": "lan",
        "bandwidth": "12000",
        "transcode_decision": "transcode",
        "video_decision": "transcode",
        "audio_decision": "direct play",
        "subtitle_decision": "burn",
        "video_full_resolution": "4k",
        "stream_video_full_resolution": "1080p",
    }
    normalised = normalise_session(raw_session, include_identity=True)

    async def fake_user_sessions(tautulli_user_id):
        return [normalised]

    async def fake_activity():
        return {"sessions": [raw_session]}

    async def fake_load():
        return {"stream_count": 1, "transcode_count": 1, "total_bandwidth_kbps": 12000}

    monkeypatch.setattr(handlers.tautulli, "get_user_sessions", fake_user_sessions)
    monkeypatch.setattr(handlers.tautulli, "get_activity", fake_activity)
    monkeypatch.setattr(handlers.tautulli, "get_server_load", fake_load)

    ctx = ToolContext(user=admin, session=db)

    pb_res = await handlers.get_my_playback(ctx)
    pb_widget = pb_res["_widgets"][0]
    assert pb_widget["kind"] == "playback"
    assert pb_widget["reason_codes"] == [
        {"code": "buffering"},
        {"code": "subtitles_burned"},
        {"code": "video_downscaled", "source": "4k", "target": "1080p"},
    ]
    # English LLM-facing reasons remain intact
    assert any("burned into the picture" in r for r in pb_widget["reasons"])

    admin_res = await handlers.admin_get_live_sessions(ctx)
    admin_widget = admin_res["_widgets"][0]
    assert admin_widget["kind"] == "admin_sessions"
    assert admin_widget["sessions"][0]["diagnosis"]["reason_codes"] == [
        {"code": "buffering"},
        {"code": "subtitles_burned"},
        {"code": "video_downscaled", "source": "4k", "target": "1080p"},
    ]


@pytest.mark.asyncio
async def test_check_subtitles_emits_summary_note_code_for_unavailable_and_throughput(db, monkeypatch):
    user = User(
        plex_user_id="u-sub-code",
        plex_uuid="uuid-sub-code",
        username="maria",
        role=Role.USER,
    )
    db.add(user)
    db.commit()
    db.refresh(user)

    monkeypatch.setattr(type(handlers.omnisub), "configured", property(lambda self: True))

    async def fake_find(title, media_type=None, year=None):
        return [
            {
                "title": "Arrival",
                "year": 2016,
                "media_type": "movie",
                "tmdb_id": 329865,
                "poster": None,
            }
        ]

    monkeypatch.setattr(subtitles, "find_library_titles", fake_find)

    # Case 1: unavailable episode reason
    async def fake_lookup_unavail(item, season=None, episodes=None):
        return {
            "language": "el",
            "episodes": [
                {"state": "unavailable", "detail": "image_subtitles_only"},
            ],
        }

    monkeypatch.setattr(subtitles, "lookup", fake_lookup_unavail)
    ctx = ToolContext(user=user, session=db)
    res_unavail = await handlers.check_subtitles(ctx, title="Arrival")
    widget_unavail = res_unavail["_widgets"][0]
    assert widget_unavail["summary_note_code"] == "unavailable_image_subtitles_only"
    assert "picture-based subtitles" in (widget_unavail["summary_note"] or "")

    # Case 2: queued request blocked by quota throughput
    async def fake_lookup_in_progress(item, season=None, episodes=None):
        return {
            "language": "el",
            "episodes": [
                {"state": "in_progress", "detail": "queued"},
            ],
        }

    monkeypatch.setattr(subtitles, "lookup", fake_lookup_in_progress)
    req = SubtitleRequest(
        user_id=user.id,
        omnisub_id="omni-test-1",
        media_type="movie",
        title="Arrival",
        year=2016,
        tmdb_id=329865,
        status="in_progress",
    )
    db.add(req)
    db.commit()

    monkeypatch.setattr(
        subtitles,
        "public_group",
        lambda group: {
            "id": req.id,
            "whole_show": False,
            "season": None,
            "status": "in_progress",
            "done": 0,
            "total": 1,
            "retranslate": False,
            "episodes": [{"state": "queued", "queue_position": 2}],
            "error": None,
            "throughput": {"reason": "quota", "paused_until": "2026-12-16T14:00:00Z"},
        },
    )

    res_quota = await handlers.check_subtitles(ctx, title="Arrival")
    widget_quota = res_quota["_widgets"][0]
    assert widget_quota["summary_note_code"] == "throughput_quota_until"
    assert widget_quota["summary_note_params"] == {"paused_until": "2026-12-16T14:00:00Z"}
    assert "today's limit" in (widget_quota["summary_note"] or "")


@pytest.mark.asyncio
async def test_get_whats_new_and_upcoming_emits_partial_sources(db, monkeypatch):
    user = User(
        plex_user_id="u-wn-partial",
        plex_uuid="uuid-wn-partial",
        username="alex",
        role=Role.USER,
    )
    db.add(user)
    db.commit()
    db.refresh(user)

    monkeypatch.setattr(type(handlers.plex), "configured", property(lambda self: True))
    monkeypatch.setattr(type(handlers.radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(handlers.sonarr), "configured", property(lambda self: True))

    async def fail_plex(limit=12):
        raise RuntimeError("plex down")

    async def fail_radarr(days=14):
        raise RuntimeError("radarr down")

    async def fake_sonarr(days=14):
        return [
            {
                "series": {},
                "title": None,
                "seasonNumber": 1,
                "episodeNumber": 1,
                "airDateUtc": "2026-12-20T00:00:00Z",
                "hasFile": False,
            }
        ]

    monkeypatch.setattr(handlers.plex, "get_recently_added", fail_plex)
    monkeypatch.setattr(handlers.radarr, "get_calendar", fail_radarr)
    monkeypatch.setattr(handlers.sonarr, "get_calendar", fake_sonarr)

    ctx = ToolContext(user=user, session=db)
    res = await handlers.get_whats_new_and_upcoming(ctx, kind="both")
    widget = res["_widgets"][0]
    assert widget["kind"] == "whats_new"
    assert widget["partial_sources"] == ["plex", "radarr_calendar"]
    assert res["partial"] == "Could not load Plex, movies calendar."
    assert widget["upcoming"][0]["title"] is None
