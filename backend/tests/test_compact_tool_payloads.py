"""Tests for LLM tool payload compaction across agent handlers and Gemini serialization."""

from __future__ import annotations

import json
from datetime import UTC, datetime, timedelta

import respx
from sqlmodel import Session

from app.agent import handlers
from app.agent.gemini import FunctionCall, function_result_payload
from app.agent.handlers import ToolContext
from app.agent.tools import get_tools_for_user
from app import subtitles
from app.integrations.arr import radarr
from app.integrations.plex_discover import plex_discover
from app.integrations.pulsarr import pulsarr
from app.integrations.qbittorrent import qbittorrent
from app.integrations.tautulli import normalise_session, tautulli
from app.models import Conversation, Escalation, EscalationStatus, User
from app.security import encrypt_token


def _llm_json(result: dict) -> str:
    """Simulate loop.py popping UI-only keys and serializing via function_result_payload."""
    copy = dict(result)
    copy.pop("_widgets", None)
    copy.pop("_options", None)
    copy.pop("confirmation", None)
    call = FunctionCall(id="call_test", name="test_tool", arguments={})
    return function_result_payload(call, copy)["result"][0]["text"]


def test_function_result_payload_uses_compact_json():
    call = FunctionCall(id="call_compact", name="check_media", arguments={})
    payload = function_result_payload(
        call,
        {"found": True, "items": [{"title": "Dune", "year": 2021}], "count": 1},
    )
    text = payload["result"][0]["text"]
    assert text == '{"found":true,"items":[{"title":"Dune","year":2021}],"count":1}'
    assert ": " not in text
    assert ", " not in text
    assert json.loads(text)["found"] is True


def test_search_guides_tool_schema_supports_optional_guide_id(viewer: User):
    schema = next(t for t in get_tools_for_user(viewer) if t["name"] == "search_guides")
    props = schema["parameters"]["properties"]
    assert "guide_id" in props
    assert "query" in props
    assert "required" not in schema["parameters"] or "query" not in schema["parameters"]["required"]


async def test_search_guides_direct_guide_id_and_query_compaction(db: Session, viewer: User):
    ctx = ToolContext(user=viewer, session=db)

    # 1. Direct guide_id lookup returns a single guide with full content.
    direct = await handlers.search_guides(ctx, guide_id="subtitles")
    assert len(direct["guides"]) == 1
    assert direct["guides"][0]["id"] == "subtitles"
    assert direct["guides"][0]["content"]
    assert len(_llm_json(direct)) < 6000  # single guide instead of ~8,912 chars across 3 guides

    # 2. Backward-compatible query-only lookup returns full body ONLY for the top match;
    # secondary matches include id, title, and summary only (no full content).
    by_query = await handlers.search_guides(ctx, query="plex subtitles library")
    assert len(by_query["guides"]) >= 1
    assert "content" in by_query["guides"][0]
    for secondary in by_query["guides"][1:]:
        assert set(secondary.keys()) == {"id", "title", "summary"}
        assert "content" not in secondary

    # 3. Unknown guide_id falls back to query if provided, or returns empty guides otherwise.
    fallback = await handlers.search_guides(ctx, guide_id="does-not-exist", query="subtitles")
    assert len(fallback["guides"]) >= 1
    assert "content" in fallback["guides"][0]

    empty = await handlers.search_guides(ctx, guide_id="does-not-exist")
    assert empty["guides"] == []
    assert "_options" in empty


@respx.mock
async def test_prepare_download_media_blocked_by_limit_compacts_quota_and_preserves_widget(
    monkeypatch, db: Session
):
    user = User(
        plex_uuid="uuid-limit-compact",
        plex_user_id="501",
        username="maria",
        tautulli_user_id="501",
        pulsarr_user_id="pul-501",
        plex_token_encrypted=encrypt_token("tok-501"),
        locale="en",
    )
    db.add(user)
    db.commit()
    db.refresh(user)
    ctx = ToolContext(user=user, session=db)

    monkeypatch.setattr(radarr, "base_url", "http://radarr.test:7878")
    monkeypatch.setattr(radarr, "api_key", "rk")
    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr.test:3003")
    monkeypatch.setattr(pulsarr, "api_key", "pk")

    watchlist_items = [
        {
            "title": f"Watchlisted Movie {i}",
            "contentType": "movie",
            "ratingKey": f"rk-{i}",
            "status": "quota_exceeded",
            "year": 2020 + (i % 5),
        }
        for i in range(15)
    ]

    respx.get("http://radarr.test:7878/api/v3/movie/lookup").respond(
        json=[{"title": "Future Film", "year": 2026, "tmdbId": 9991}]
    )
    respx.get("http://radarr.test:7878/api/v3/movie").respond(json=[])
    respx.get("http://pulsarr.test:3003/v1/quota/users/pul-501/status", params={"contentType": "movie"}).respond(
        json={"quotaStatus": {"currentUsage": 3, "quotaLimit": 3, "exceeded": True}}
    )
    respx.get("http://pulsarr.test:3003/v1/quota/users/pul-501/status", params={"contentType": "show"}).respond(
        json={"quotaStatus": None}
    )
    respx.get("http://pulsarr.test:3003/v1/quota/users/pul-501/pending-held-count").respond(
        json={"movieCount": 2, "showCount": 0}
    )
    respx.get("http://pulsarr.test:3003/v1/users/pul-501/watchlist").respond(
        json={"data": {"items": watchlist_items}}
    )

    result = await handlers.prepare_download_media(ctx, title="Future Film", media_type="movie")
    assert result["ok"] is False
    assert result["blocked_by_limit"] is True

    # Full enriched watchlist stays inside _widgets.
    assert len(result["_widgets"]) == 1
    widget = result["_widgets"][0]
    assert widget["kind"] == "quota_watchlist"
    assert len(widget["items"]) == 15

    # LLM payload uses compact quota without watchlist_items/pending_items or null noise.
    assert "watchlist_items" not in result["quota"]
    assert "pending_items" not in result["quota"]
    assert "command_name" not in result
    assert "show" not in result["quota"]  # null meter omitted

    llm_text = _llm_json(result)
    assert len(llm_text) < 500, f"Expected <500 chars, got {len(llm_text)}: {llm_text}"


async def test_prepare_request_media_compacts_top_level_candidates_and_preserves_confirmation(
    monkeypatch, db: Session
):
    user = User(
        plex_uuid="uuid-req-compact",
        plex_user_id="502",
        username="kostas",
        tautulli_user_id="502",
        plex_token_encrypted=encrypt_token("tok-502"),
        locale="en",
    )
    db.add(user)
    db.commit()
    db.refresh(user)
    ctx = ToolContext(user=user, session=db)

    full_candidates = [
        {
            "title": f"Dune Candidate {i}",
            "year": 2020 + i,
            "media_type": "movie",
            "rating_key": f"rk-dune-{i}",
            "guid": f"plex://movie/5d776825880197001ec90{i}",
            "thumb": f"https://metadata-static.plex.tv/posters/dune-{i}.jpg",
            "summary": "A long synopsis of the desert planet Arrakis. " * 7,
        }
        for i in range(5)
    ]

    async def fake_search(*_args, **_kwargs):
        return full_candidates

    monkeypatch.setattr(plex_discover, "search", fake_search)

    result = await handlers.prepare_request_media(ctx, title="Dune", media_type="movie")

    # Confirmation card keeps all 5 full Plex Discover objects intact.
    assert result["confirmation"]["kind"] == "request_media"
    assert result["confirmation"]["candidates"] == full_candidates
    assert result["confirm_button_label"] == "Add to Watchlist"

    # Top-level candidates for Gemini are compact references only.
    assert len(result["candidates"]) == 5
    for c in result["candidates"]:
        assert set(c.keys()) == {"title", "year", "media_type"}
        assert "summary" not in c
        assert "guid" not in c
        assert "rating_key" not in c
        assert "thumb" not in c

    llm_text = _llm_json(result)
    assert len(llm_text) < 700  # vs >2,800 chars with full Discover candidate objects


async def test_check_subtitles_bounds_24_episode_season_and_preserves_widget(
    monkeypatch, db: Session, viewer: User
):
    ctx = ToolContext(user=viewer, session=db)

    async def fake_find(*_args, **_kwargs):
        return [
            {
                "media_type": "show",
                "title": "Severance",
                "year": 2022,
                "tmdb_id": None,
                "tvdb_id": 371980,
                "poster": "https://img.test/sev.jpg",
            }
        ]

    episodes = []
    for ep in range(1, 25):
        if ep <= 14:
            episodes.append(
                {
                    "season": 1,
                    "episode": ep,
                    "state": "available",
                    "origin": "other" if ep == 1 else "omnisub",
                    "source": "external",
                    "detail": "",
                }
            )
        elif ep <= 20:
            episodes.append(
                {
                    "season": 1,
                    "episode": ep,
                    "state": "requestable",
                    "source": "english",
                    "detail": "",
                }
            )
        elif ep <= 22:
            episodes.append(
                {
                    "season": 1,
                    "episode": ep,
                    "state": "in_progress",
                    "detail": "translating",
                    "queue_position": ep - 20,
                }
            )
        else:
            episodes.append(
                {
                    "season": 1,
                    "episode": ep,
                    "state": "unavailable",
                    "source": "image_only",
                    "detail": "image_only",
                }
            )

    async def fake_lookup(*_args, **_kwargs):
        return {"language": "el", "episodes": episodes, "summary": {"total": 24}}

    monkeypatch.setattr(subtitles, "find_library_titles", fake_find)
    monkeypatch.setattr(subtitles, "lookup", fake_lookup)
    monkeypatch.setattr("app.integrations.omnisub.omnisub.base_url", "http://omnisub.test:9000")
    monkeypatch.setattr("app.integrations.omnisub.omnisub.api_key", "key")

    result = await handlers.check_subtitles(ctx, title="Severance", season=1)

    # Widget counts remain complete across all 24 episodes.
    widget = result["_widgets"][0]
    assert widget["kind"] == "subtitles_status"
    assert widget["available_count"] == 14
    assert widget["requestable_count"] == 6
    assert widget["in_progress_count"] == 2
    assert widget["unavailable_count"] == 2
    assert widget["summary_note"]

    # LLM payload is bounded and includes counts, can_redo, and distinct reasons.
    assert result["total_episodes"] == 24
    assert result["status_counts"] == {
        "available": 14,
        "requestable": 6,
        "in_progress": 2,
        "unavailable": 2,
    }
    assert result["can_redo"] is True
    assert result["can_redo_count"] >= 1
    assert result["reasons"]
    assert len(result["episodes"]) == 6
    assert result["episodes_truncated"] is True
    # Actionable episodes (in_progress, unavailable) are prioritized in the sample.
    sampled_statuses = {e["status"] for e in result["episodes"]}
    assert "in_progress" in sampled_statuses
    assert "unavailable" in sampled_statuses

    llm_text = _llm_json(result)
    assert len(llm_text) < 2000


async def test_get_download_status_caps_non_stuck_but_keeps_all_stuck_and_widget(
    monkeypatch, db: Session, viewer: User
):
    ctx = ToolContext(user=viewer, session=db)
    monkeypatch.setattr(qbittorrent, "base_url", "http://qb.test:8080")
    monkeypatch.setattr(qbittorrent, "username", "admin")
    monkeypatch.setattr(qbittorrent, "password", "pass")

    downloads = [
        {
            "name": f"Active.Movie.{i}.2025.2160p.mkv",
            "title": f"Active Movie {i}",
            "progress": 10.0 + i,
            "download_speed_human": "2.5 MB/s",
            "upload_speed_human": "100 KB/s",
            "eta_human": "15m",
            "state": "downloading",
            "stuck": False,
        }
        for i in range(18)
    ] + [
        {
            "name": "Stuck.Movie.One.mkv",
            "title": "Stuck Movie One",
            "progress": 99.0,
            "download_speed_human": "0 B/s",
            "upload_speed_human": "0 B/s",
            "eta_human": "∞",
            "state": "stalledDL",
            "stuck": True,
            "stuck_reason": "no_seeds",
            "stuck_message": "Nobody is sharing this release right now.",
            "needs_owner": True,
            "stuck_for_seconds": 7200,
        },
        {
            "name": "Stuck.Movie.Two.mkv",
            "title": "Stuck Movie Two",
            "progress": 42.0,
            "download_speed_human": "0 B/s",
            "upload_speed_human": "0 B/s",
            "eta_human": "∞",
            "state": "pausedDL",
            "stuck": True,
            "stuck_reason": "import_failed",
            "stuck_message": "The finished file could not be imported automatically.",
            "needs_owner": True,
            "stuck_for_seconds": 3600,
        },
    ]

    async def fake_tel(_user):
        return {
            "available": True,
            "total_download_speed_human": "45.0 MB/s",
            "downloads": downloads,
        }

    monkeypatch.setattr("app.integrations.downloads.get_filtered_download_telemetry", fake_tel)

    result = await handlers.get_download_status(ctx)

    # _widgets keeps ALL 20 items.
    assert result["_widgets"][0]["kind"] == "downloads"
    assert len(result["_widgets"][0]["items"]) == 20

    # LLM payload caps non-stuck to 5 but includes BOTH stuck items with stuck_explanation.
    assert result["count"] == 20
    assert result["stuck_count"] == 2
    assert result["total_download_speed"] == "45.0 MB/s"
    assert result["omitted_active_count"] == 13
    assert len(result["active_downloads"]) == 7

    stuck_names = {d["name"] for d in result["active_downloads"] if d.get("stuck")}
    assert stuck_names == {"Stuck Movie One", "Stuck Movie Two"}
    for d in result["active_downloads"]:
        if d.get("stuck"):
            assert d["stuck_explanation"]
            assert d["needs_owner"] is True
    assert result["note"]


async def test_playback_and_admin_live_sessions_compact_llm_and_preserve_widgets(
    monkeypatch, db: Session, viewer: User, owner: User
):
    raw_tautulli_session = {
        "session_key": "sess-999",
        "state": "playing",
        "progress_percent": "42",
        "player": "Apple TV 4K",
        "product": "Plex for Apple TV",
        "platform": "tvOS",
        "location": "wan",
        "bandwidth": "18500",
        "stream_bitrate": "12400",
        "quality_profile": "Original",
        "video_full_resolution": "4k",
        "stream_video_full_resolution": "1080p",
        "video_codec": "hevc",
        "stream_video_codec": "h264",
        "audio_codec": "truehd",
        "audio_channels": "8",
        "video_decision": "transcode",
        "audio_decision": "transcode",
        "subtitle_decision": "burn",
        "transcode_decision": "transcode",
        "transcode_hw_encoding": "1",
        "transcode_throttled": "0",
        "transcode_speed": "0.85",
        "media_type": "movie",
        "full_title": "Dune: Part Two",
        "friendly_name": "nikos",
        "user_id": "1001",
    }
    normalised = normalise_session(raw_tautulli_session, include_identity=True)

    # 1. Viewer get_my_playback
    monkeypatch.setattr(tautulli, "base_url", "http://tautulli.test:8181")
    monkeypatch.setattr(tautulli, "api_key", "tk")

    async def fake_user_sessions(_tuid):
        return [normalised]

    monkeypatch.setattr(tautulli, "get_user_sessions", fake_user_sessions)

    viewer_ctx = ToolContext(user=viewer, session=db)
    pb = await handlers.get_my_playback(viewer_ctx)

    assert pb["_widgets"][0]["kind"] == "playback"
    assert pb["_widgets"][0]["title"] == "Dune: Part Two"
    assert pb["_widgets"][0]["guide_id"] == "subtitles"

    compact_pb = pb["sessions"][0]
    assert compact_pb["title"] == "Dune: Part Two"
    assert compact_pb["is_transcoding"] is True
    assert compact_pb["severity"] == "problem"
    assert compact_pb["transcode_speed"] == 0.85
    assert compact_pb["reasons"]
    assert "session_key" not in compact_pb
    assert "user_id" not in compact_pb
    assert "quality_profile" not in compact_pb

    # 2. Admin admin_get_live_sessions
    async def fake_activity():
        return {"sessions": [raw_tautulli_session]}

    async def fake_load():
        return {"stream_count": 1, "transcode_count": 1, "total_bandwidth_kbps": 18500}

    monkeypatch.setattr(tautulli, "get_activity", fake_activity)
    monkeypatch.setattr(tautulli, "get_server_load", fake_load)

    admin_ctx = ToolContext(user=owner, session=db)
    live = await handlers.admin_get_live_sessions(admin_ctx)

    # Widget retains full normalise_session() dict and omits static title.
    assert live["_widgets"][0]["kind"] == "admin_sessions"
    assert "title" not in live["_widgets"][0]
    assert live["_widgets"][0]["sessions"][0] == normalised

    # LLM session is compact but keeps technical fields for admin.
    admin_s = live["sessions"][0]
    assert admin_s["user"] == "nikos"
    assert admin_s["bandwidth_kbps"] == 18500
    assert admin_s["stream_bitrate_kbps"] == 12400
    assert admin_s["source_resolution"] == "4k"
    assert admin_s["stream_resolution"] == "1080p"
    assert admin_s["video_decision"] == "transcode"
    assert admin_s["audio_decision"] == "transcode"
    assert admin_s["subtitle_decision"] == "burn"
    assert admin_s["transcode_speed"] == 0.85
    assert admin_s["reasons"]
    assert "session_key" not in admin_s
    assert "user_id" not in admin_s
    assert "quality_profile" not in admin_s


async def test_admin_get_escalations_caps_rows_omits_nulls_and_truncates_text(
    db: Session, viewer: User, owner: User
):
    conv = Conversation(user_id=viewer.id or 1, title="Playback issue")
    db.add(conv)
    db.commit()
    db.refresh(conv)

    full_summary_by_id: dict[int, str] = {}
    full_reply_by_id: dict[int, str | None] = {}
    now = datetime.now(UTC)
    for i in range(50):
        is_resolved = i % 2 == 0
        summary_text = f"Ticket {i}: " + ("Playback stutters badly on 4K HDR content. " * 8)
        reply_text = (
            ("Checked Tautulli and adjusted transcoder buffer settings. " * 6)
            if is_resolved
            else ("   " if i == 1 else None)
        )
        esc = Escalation(
            user_id=viewer.id or 1,
            conversation_id=conv.id,
            summary=summary_text,
            status=EscalationStatus.RESOLVED if is_resolved else EscalationStatus.OPEN,
            admin_reply=reply_text,
            replied_at=(now - timedelta(hours=i)) if is_resolved else None,
            created_at=now - timedelta(minutes=i),
        )
        db.add(esc)
        db.flush()
        full_summary_by_id[esc.id or 0] = summary_text
        full_reply_by_id[esc.id or 0] = reply_text if is_resolved else None
    db.commit()

    ctx = ToolContext(user=owner, session=db)
    result = await handlers.admin_get_escalations(ctx)

    assert result["count"] == 15
    assert len(result["escalations"]) == 15
    assert result["truncated"] is True

    for item in result["escalations"]:
        assert "conversation_id" not in item
        assert len(item["summary"]) <= 90
        assert item["summary"].endswith("…")
        if item["status"] == "open":
            assert "replied_at" not in item
            assert "admin_reply" not in item
        else:
            assert "replied_at" in item
            assert len(item["admin_reply"]) <= 60
            assert item["admin_reply"].endswith("…")

    widget_items = result["_widgets"][0]["items"]
    assert len(widget_items) == 15
    for w_item in widget_items:
        assert w_item["summary"] == full_summary_by_id[w_item["id"]]
        assert len(w_item["summary"]) > 90
        assert not w_item["summary"].endswith("…")
        expected_reply = full_reply_by_id[w_item["id"]]
        if expected_reply is None:
            assert "admin_reply" not in w_item
        else:
            assert w_item["admin_reply"] == expected_reply
            assert len(w_item["admin_reply"]) > 60
            assert not w_item["admin_reply"].endswith("…")

    llm_text = _llm_json(result)
    assert len(llm_text) < 4000, f"Expected <4000 chars, got {len(llm_text)}"


async def test_admin_get_all_quotas_filters_unmetered_and_caps_users(
    monkeypatch, db: Session, owner: User
):
    fake_users = []
    # 30 metered users (3 exceeded) + 20 unmetered users
    for i in range(30):
        exceeded = i < 3
        fake_users.append(
            {
                "user_id": i + 1,
                "username": f"metered_{i:02d}",
                "pulsarr_user_id": f"pul-{i}",
                "can_request": True,
                "quota": {
                    "movie": {"used": 3 if exceeded else 1, "limit": 3, "exceeded": exceeded, "reset_date": None},
                    "show": None,
                    "any_exceeded": exceeded,
                    "movie_exceeded": exceeded,
                    "show_exceeded": False,
                    "watchlist_items": [{"title": "Should be stripped"}],
                    "pending_items": [{"title": "Should be stripped"}],
                },
            }
        )
    for i in range(20):
        fake_users.append(
            {
                "user_id": 100 + i,
                "username": f"unmetered_{i:02d}",
                "pulsarr_user_id": None,
                "can_request": True,
                "quota": None,
            }
        )

    async def fake_admin_quotas():
        return {"configured": True, "users": fake_users}

    monkeypatch.setattr("app.services.admin_ops.get_quotas", fake_admin_quotas)

    ctx = ToolContext(user=owner, session=db)
    result = await handlers.admin_get_all_quotas(ctx)

    assert result["configured"] is True
    assert result["total_users"] == 50
    assert result["unmetered_users_count"] == 20
    assert result["count"] == 30
    assert result["truncated"] is True
    assert len(result["users"]) == 25

    # Exceeded users are prioritized first; null fields and watchlist_items are stripped.
    assert result["users"][0]["quota"]["any_exceeded"] is True
    for entry in result["users"]:
        assert "pulsarr_user_id" not in entry
        assert "user_id" not in entry
        assert "show" not in entry["quota"]
        assert "watchlist_items" not in entry["quota"]
        assert "reset_date" not in entry["quota"]["movie"]


async def test_admin_get_pulsarr_approvals_caps_rows_truncates_text_and_keeps_full_widget(
    monkeypatch, db: Session, owner: User
):
    raw_approvals = []
    for i in range(22):
        has_text = i % 2 == 0
        raw_approvals.append(
            {
                "id": f"req-{i:02d}",
                "title": f"Approval Movie {i}",
                "media_type": "movie",
                "username": f"user_{i}",
                "status": "pending",
                "reason": (f"Quota exceeded for movie {i}: " + "Please approve for family night. " * 5)
                if has_text
                else ("   " if i == 1 else None),
                "notes": (f"Reviewer note {i}: " + "Waiting on storage cleanup before approving. " * 4)
                if has_text
                else ("" if i == 3 else None),
                "created_at": "2026-12-17T10:00:00Z" if has_text else None,
            }
        )

    async def fake_approvals(*, status=None, include_stats=False):
        return {"configured": True, "approvals": raw_approvals}

    monkeypatch.setattr("app.services.admin_ops.get_pulsarr_approvals", fake_approvals)

    ctx = ToolContext(user=owner, session=db)
    result = await handlers.admin_get_pulsarr_approvals(ctx)

    assert result["configured"] is True
    assert result["count"] == 22
    assert result["truncated"] is True
    assert len(result["items"]) == 15

    for idx, item in enumerate(result["items"]):
        assert all(v is not None for v in item.values())
        if idx % 2 == 0:
            assert len(item["reason"]) <= 90
            assert item["reason"].endswith("…")
            assert len(item["notes"]) <= 60
            assert item["notes"].endswith("…")
            assert item["created_at"] == "2026-12-17T10:00:00Z"
        else:
            assert "reason" not in item
            assert "notes" not in item
            assert "created_at" not in item

    # Full untruncated list remains in _widgets[0]["items"]
    widget_items = result["_widgets"][0]["items"]
    assert widget_items == raw_approvals
    assert len(widget_items) == 22
    assert len(widget_items[0]["reason"]) > 90
    assert len(widget_items[0]["notes"]) > 60

    # Non-truncated list omits the truncated flag
    async def fake_small_approvals(*, status=None, include_stats=False):
        return {"configured": True, "approvals": raw_approvals[:5]}

    monkeypatch.setattr("app.services.admin_ops.get_pulsarr_approvals", fake_small_approvals)
    small_res = await handlers.admin_get_pulsarr_approvals(ctx)
    assert small_res["count"] == 5
    assert len(small_res["items"]) == 5
    assert "truncated" not in small_res


async def test_admin_get_server_health_omits_unconfigured_null_error_code_and_healthy_breaker(
    monkeypatch, db: Session, owner: User
):
    raw_services = {
        "plex": {
            "configured": True,
            "reachable": True,
            "maintenance": False,
            "latency_ms": 12,
            "status_code": 200,
            "error": None,
            "error_code": None,
            "checked_at": "2026-12-17T09:55:00+00:00",
            "circuit_breaker": {
                "state": "closed",
                "failures": 0,
                "threshold": 5,
                "retry_after_seconds": 0,
            },
        },
        "radarr": {
            "configured": True,
            "reachable": False,
            "maintenance": False,
            "latency_ms": 502,
            "status_code": 502,
            "error": "Bad Gateway",
            "error_code": "http_error",
            "checked_at": "2026-12-17T09:55:00+00:00",
            "circuit_breaker": {
                "state": "open",
                "failures": 5,
                "threshold": 5,
                "retry_after_seconds": 42,
            },
        },
        "sonarr": {
            "configured": True,
            "reachable": True,
            "maintenance": False,
            "latency_ms": 40,
            "status_code": 200,
            "error": None,
            "error_code": None,
            "checked_at": "2026-12-17T09:55:00+00:00",
            "circuit_breaker": {
                "state": "closed",
                "failures": 2,
                "threshold": 5,
                "retry_after_seconds": 0,
            },
        },
        "tautulli": {
            "configured": True,
            "reachable": True,
            "maintenance": False,
            "latency_ms": 35,
            "status_code": 200,
            "error": None,
            "error_code": None,
            "checked_at": "2026-12-17T09:55:00+00:00",
            "circuit_breaker": {
                "state": "half_open",
                "failures": 0,
                "threshold": 5,
                "retry_after_seconds": 0,
            },
        },
        "omnisub": {
            "configured": False,
            "reachable": False,
            "maintenance": False,
            "latency_ms": None,
            "status_code": None,
            "error": None,
            "error_code": None,
            "checked_at": "2026-12-17T09:55:00+00:00",
            "circuit_breaker": {
                "state": "closed",
                "failures": 0,
                "threshold": 5,
                "retry_after_seconds": 0,
            },
        },
    }

    async def fake_server_health(_user, *, include_activity=False):
        return {
            "services": raw_services,
            "disks": [{"path": "/media", "free_gb": 500}],
            "arr_health": {"radarr": [], "sonarr": [], "degraded": {}},
            "degraded": {},
            "open_escalations": 0,
            "unresolved_escalations": 0,
            "pending_approvals": 0,
            "stuck_downloads": 0,
            "needs_owner_downloads": 0,
        }

    monkeypatch.setattr("app.services.admin_ops.get_server_health", fake_server_health)

    ctx = ToolContext(user=owner, session=db)
    result = await handlers.admin_get_server_health(ctx)

    # Unconfigured service omitted from compact model payload
    assert "omnisub" not in result["services"]
    assert result["healthy_services_count"] == 3
    assert result["unhealthy_services"] == ["radarr"]

    # Healthy service strips error, error_code, checked_at, and healthy circuit_breaker
    plex_svc = result["services"]["plex"]
    assert "checked_at" not in plex_svc
    assert "error" not in plex_svc
    assert "error_code" not in plex_svc
    assert "circuit_breaker" not in plex_svc

    # Tripped, failing, or half-open circuit breakers and non-null error_code are preserved
    radarr_svc = result["services"]["radarr"]
    assert radarr_svc["error_code"] == "http_error"
    assert radarr_svc["circuit_breaker"] == raw_services["radarr"]["circuit_breaker"]
    assert result["services"]["sonarr"]["circuit_breaker"] == raw_services["sonarr"]["circuit_breaker"]
    assert result["services"]["tautulli"]["circuit_breaker"] == raw_services["tautulli"]["circuit_breaker"]

    # Widget retains complete raw services including unconfigured service and healthy breakers
    assert result["_widgets"][0]["services"] == raw_services


async def test_check_media_compacts_downloads_caps_non_stuck_and_preserves_widget(
    monkeypatch, db: Session, viewer: User
):
    from app.integrations.arr import sonarr
    from app.integrations.plex import plex

    ctx = ToolContext(user=viewer, session=db)
    monkeypatch.setattr(plex, "base_url", "")
    monkeypatch.setattr(plex, "token", "")
    monkeypatch.setattr(radarr, "base_url", "")
    monkeypatch.setattr(radarr, "api_key", "")
    monkeypatch.setattr(pulsarr, "base_url", "")
    monkeypatch.setattr(pulsarr, "api_key", "")
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr.test:8989")
    monkeypatch.setattr(sonarr, "api_key", "sk")
    monkeypatch.setattr(qbittorrent, "base_url", "http://qb.test:8080")
    monkeypatch.setattr(qbittorrent, "username", "admin")
    monkeypatch.setattr(qbittorrent, "password", "pass")

    async def fake_can_see(*_args, **_kwargs):
        return True

    monkeypatch.setattr("app.integrations.downloads.user_can_see_media_download", fake_can_see)

    # 1. Show with 8 healthy + 2 stuck queue entries (10 total)
    healthy_entries = [
        {
            "season": 1,
            "episode": i + 1,
            "episode_title": f"Episode {i + 1}",
            "status": "downloading",
            "progress_percent": 10.0 + i,
            "time_left": None,
            "error": None,
            "stuck": False,
            "stuck_reason": None,
            "stuck_explanation": None,
            "needs_owner": False,
            "_download_id": f"hash-healthy-{i}",
        }
        for i in range(8)
    ]
    stuck_entries = [
        {
            "season": 1,
            "episode": 9,
            "episode_title": "Episode 9",
            "status": "downloading",
            "progress_percent": 99.0,
            "time_left": None,
            "error": "Import failed",
            "stuck": True,
            "stuck_reason": "import_failed",
            "stuck_explanation": "The finished file could not be imported automatically.",
            "needs_owner": True,
            "_download_id": "hash-stuck-1",
        },
        {
            "season": 1,
            "episode": 10,
            "episode_title": "Episode 10",
            "status": "downloading",
            "progress_percent": 50.0,
            "time_left": None,
            "error": None,
            "stuck": True,
            "stuck_reason": "slow_or_stalled",
            "stuck_explanation": "Waiting for peers.",
            "needs_owner": False,
            "_download_id": "hash-stuck-2",
        },
    ]

    async def fake_sonarr_describe(_title, season=None):
        return {
            "media_type": "show",
            "title": "Severance",
            "year": 2022,
            "available": False,
            "in_library": True,
            "episode_count": 10,
            "episode_file_count": 0,
            "seasons": [{"season": 1, "episode_file_count": 0, "episode_count": 10}],
            "downloads": [dict(e) for e in healthy_entries + stuck_entries],
        }

    async def fake_enrichment(_entries, **_kwargs):
        return {}

    monkeypatch.setattr(sonarr, "describe", fake_sonarr_describe)
    monkeypatch.setattr("app.integrations.downloads.fetch_targeted_download_enrichment", fake_enrichment)

    result = await handlers.check_media(ctx, title="Severance", media_type="show")
    assert result["found"] is True
    assert result["downloading_count"] == 10
    assert len(result["downloading"]) == 7  # 5 non-stuck + 2 stuck

    healthy_out = [d for d in result["downloading"] if not d.get("stuck")]
    stuck_out = [d for d in result["downloading"] if d.get("stuck")]
    assert len(healthy_out) == 5
    assert len(stuck_out) == 2

    for item in healthy_out:
        assert all(v is not None for v in item.values())
        assert "stuck" not in item
        assert "needs_owner" not in item
        assert "stuck_reason" not in item
        assert "stuck_explanation" not in item
        assert "error" not in item
        assert "time_left" not in item
        assert "_download_id" not in item

    assert stuck_out[0]["stuck"] is True
    assert stuck_out[0]["needs_owner"] is True
    assert stuck_out[0]["stuck_reason"] == "import_failed"
    assert stuck_out[0]["stuck_explanation"]
    assert "time_left" not in stuck_out[0]
    assert stuck_out[1]["stuck"] is True
    assert stuck_out[1]["needs_owner"] is False
    assert "error" not in stuck_out[1]

    # dl_widget picked the primary stuck+needs_owner item and kept full widget schema
    dl_widget = result["_widgets"][0]["downloading"]
    assert dl_widget["stuck"] is True
    assert dl_widget["needs_owner"] is True
    assert dl_widget["stuck_reason"] == "import_failed"
    assert dl_widget["progress_percent"] == 99.0

    # 2. All-healthy list of 10 where item #7 has live speed: dl_widget must still pick item #7
    ten_healthy = [
        {
            "season": 1,
            "episode": i + 1,
            "status": "downloading",
            "progress_percent": 5.0 * (i + 1),
            "time_left": None,
            "error": None,
            "stuck": False,
            "stuck_reason": None,
            "stuck_explanation": None,
            "needs_owner": False,
        }
        for i in range(10)
    ]

    async def fake_sonarr_describe_healthy(_title, season=None):
        return {
            "media_type": "show",
            "title": "Severance",
            "year": 2022,
            "available": False,
            "in_library": True,
            "downloads": [dict(e) for e in ten_healthy],
        }

    async def fake_enrichment_idx7(_entries, **_kwargs):
        return {
            7: {
                "name": "Severance.S01E08.mkv",
                "title": "Severance",
                "download_speed_human": "12.5 MB/s",
                "eta_human": "4m",
                "stuck": False,
            }
        }

    monkeypatch.setattr(sonarr, "describe", fake_sonarr_describe_healthy)
    monkeypatch.setattr("app.integrations.downloads.fetch_targeted_download_enrichment", fake_enrichment_idx7)

    healthy_res = await handlers.check_media(ctx, title="Severance", media_type="show")
    assert healthy_res["downloading_count"] == 10
    assert len(healthy_res["downloading"]) == 5
    # Widget saw item #7 before the 5-item cap was applied
    assert healthy_res["_widgets"][0]["downloading"]["speed"] == "12.5 MB/s"
    assert healthy_res["_widgets"][0]["downloading"]["eta"] == "4m"
    assert healthy_res["_widgets"][0]["downloading"]["progress_percent"] == 40.0
    assert healthy_res["_widgets"][0]["downloading"]["stuck"] is False
    assert healthy_res["_widgets"][0]["downloading"]["needs_owner"] is False

    # 3. Non-truncated list (<= 5 healthy items) omits downloading_count
    async def fake_sonarr_describe_small(_title, season=None):
        return {
            "media_type": "show",
            "title": "Severance",
            "year": 2022,
            "available": False,
            "in_library": True,
            "downloads": [dict(e) for e in ten_healthy[:4]],
        }

    monkeypatch.setattr(sonarr, "describe", fake_sonarr_describe_small)
    monkeypatch.setattr("app.integrations.downloads.fetch_targeted_download_enrichment", fake_enrichment)

    small_res = await handlers.check_media(ctx, title="Severance", media_type="show")
    assert len(small_res["downloading"]) == 4
    assert "downloading_count" not in small_res
    for item in small_res["downloading"]:
        assert "stuck" not in item
        assert "needs_owner" not in item
        assert all(v is not None for v in item.values())


def test_tool_result_dataclass_splits_model_widget_and_digest():
    res = handlers.ToolResult(
        model={"found": True, "title": "Dune"},
        widget={"kind": "media_detail", "title": "Dune", "poster": "https://img/dune.jpg"},
        digest="Dune (2021)",
    )
    payload = res.to_handler_dict()
    assert payload["_widgets"] == [res.widget]
    assert "poster" not in _llm_json(payload)
    assert len(_llm_json(payload)) <= handlers.MODEL_PAYLOAD_BUDGET_BYTES


async def test_get_media_tracks_caps_llm_tracks_and_preserves_full_widget(
    monkeypatch, db: Session, viewer: User
):
    from app.integrations.plex import plex

    ctx = ToolContext(user=viewer, session=db)
    monkeypatch.setattr(plex, "base_url", "http://plex.test:32400")
    monkeypatch.setattr(plex, "token", "plex-tok")

    async def fake_search(_query, **_kwargs):
        return [
            {
                "rating_key": "rk-101",
                "title": "Dune: Part Two " + ("Extended Edition " * 5),
                "year": 2024,
                "media_type": "movie",
            }
        ]

    async def fake_tracks(_rk):
        return {
            "video": {"resolution": "4k", "hdr": "HDR10", "codec": "hevc", "bitrate": 45000},
            "audio": [
                {
                    "language": f"Language {i}",
                    "codec": "truehd",
                    "channels": 8,
                    "title": f"Surround Track {i} " + ("Dolby Atmos " * 6),
                }
                for i in range(14)
            ],
            "subtitles": [
                {"language": f"SubLang {i}", "codec": "srt", "forced": i == 0, "external": i % 2 == 0}
                for i in range(25)
            ],
        }

    monkeypatch.setattr(plex, "search", fake_search)
    monkeypatch.setattr(plex, "get_media_tracks", fake_tracks)

    res = await handlers.get_media_tracks(ctx, title="Dune: Part Two", media_type="movie")
    assert res["found"] is True
    assert len(res["audio"]) == 5
    assert res["audio_total"] == 14
    assert len(res["subtitles"]) == 8
    assert res["subtitles_total"] == 25
    # Widget keeps all tracks
    assert len(res["_widgets"][0]["audio"]) == 14
    assert len(res["_widgets"][0]["subtitles"]) == 25
    # Model payload stays within budget
    llm_text = _llm_json(res)
    assert len(llm_text) <= handlers.MODEL_PAYLOAD_BUDGET_BYTES, f"Got {len(llm_text)} bytes"


async def test_get_my_playback_history_and_whats_new_stay_within_budget(
    monkeypatch, db: Session, viewer: User
):
    from app.integrations.plex import plex

    ctx = ToolContext(user=viewer, session=db)
    monkeypatch.setattr(tautulli, "base_url", "http://tautulli.test:8181")
    monkeypatch.setattr(tautulli, "api_key", "tk")

    long_rows = [
        {
            "media_type": "movie",
            "full_title": f"Very Long Movie Title Number {i} " + ("Director's Cut " * 8),
            "player": "Living Room Apple TV 4K " * 3,
            "transcode_decision": "direct play" if i % 2 == 0 else "transcode",
            "video_decision": "transcode" if i % 2 else "copy",
            "percent_complete": 95,
        }
        for i in range(12)
    ]

    async def fake_history(*_args, **_kwargs):
        return long_rows

    monkeypatch.setattr(tautulli, "get_user_history", fake_history)
    monkeypatch.setattr("app.routers.status._analyze_playback_checkup_rows", lambda _rows: _async_val(None))

    hist_res = await handlers.get_my_playback_history(ctx, limit=12)
    assert len(hist_res["history"]) == 5
    assert hist_res["history_truncated"] is True
    assert hist_res["checkup"] is None
    assert len(hist_res["_widgets"][0]["items"]) == 12
    assert len(_llm_json(hist_res)) <= handlers.MODEL_PAYLOAD_BUDGET_BYTES

    # Whats new & upcoming
    async def fake_fetch_whats_new(*_args, **_kwargs):
        return {
            "recently_added": [
                {"title": f"Recent Title {i} " + ("Special " * 10), "media_type": "movie", "year": 2025}
                for i in range(12)
            ],
            "upcoming": [
                {
                    "title": f"Upcoming Show {i} " + ("Finale " * 10),
                    "media_type": "show",
                    "season": 1,
                    "episode": i + 1,
                    "release_date": "2026-12-31T00:00:00Z",
                    "has_file": False,
                }
                for i in range(12)
            ],
            "degraded": {},
            "errors": [],
            "maintenance_errors": [],
            "breaker_errors": [],
            "maintenance_labels": [],
            "breaker_labels": [],
            "partial_sources": [],
            "requested_configured_count": 2,
        }

    monkeypatch.setattr(plex, "base_url", "http://plex.test:32400")
    monkeypatch.setattr(plex, "token", "tok")
    monkeypatch.setattr(handlers, "fetch_upcoming_and_recent", fake_fetch_whats_new)

    new_res = await handlers.get_whats_new_and_upcoming(ctx, kind="both")
    assert len(new_res["recently_added"]) == 5
    assert len(new_res["upcoming"]) == 5
    assert new_res["recently_added_truncated"] is True
    assert new_res["upcoming_truncated"] is True
    assert len(new_res["_widgets"][0]["recently_added"]) == 12
    assert len(_llm_json(new_res)) <= handlers.MODEL_PAYLOAD_BUDGET_BYTES


async def _async_val(v):
    return v


async def test_get_playback_logs_bounds_lines_and_total_chars(
    monkeypatch, db: Session, viewer: User
):
    from app.integrations.plex import plex

    ctx = ToolContext(user=viewer, session=db)
    monkeypatch.setattr(plex, "base_url", "http://plex.test:32400")
    monkeypatch.setattr(plex, "token", "tok")
    monkeypatch.setattr(tautulli, "base_url", None)

    async def fake_download_logs(*_args, **_kwargs):
        return "raw log data"

    def fake_extract(*_args, **_kwargs):
        return {
            "lines": [
                f"ERROR 2026-12-30 line {i}: " + ("transcoder buffer stall detected " * 8)
                for i in range(30)
            ],
            "truncated": False,
        }

    monkeypatch.setattr(plex, "get_server_log", fake_download_logs)
    monkeypatch.setattr(handlers, "extract_relevant_lines", fake_extract)

    res = await handlers.get_playback_logs(ctx)
    assert res["truncated"] is True
    assert res["lines_total"] == 30
    assert len(res["lines"]) <= 10
    assert res["watching"] is None
    llm_text = _llm_json(res)
    assert len(llm_text) <= handlers.MODEL_PAYLOAD_BUDGET_BYTES, f"Got {len(llm_text)} bytes"


async def test_get_my_requests_caps_requests_and_watchlist_within_budget(
    monkeypatch, db: Session
):
    user = User(
        plex_uuid="uuid-myreq-budget",
        plex_user_id="601",
        username="nikos",
        tautulli_user_id="601",
        pulsarr_user_id="pul-601",
        plex_token_encrypted=encrypt_token("tok-601"),
        locale="en",
    )
    db.add(user)
    db.commit()
    db.refresh(user)
    ctx = ToolContext(user=user, session=db)

    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr.test:3003")
    monkeypatch.setattr(pulsarr, "api_key", "pk")

    async def fake_user_requests(_uid):
        return [
            {
                "title": f"Requested Movie {i} " + ("Special Edition " * 4),
                "media_type": "movie",
                "status": "pending",
                "reason": "Waiting for approval " * 6,
                "notes": "Requested from mobile app " * 6,
            }
            for i in range(18)
        ]

    async def fake_limit_summary(_ctx):
        return {
            "movie": {"used": 2, "limit": 5, "exceeded": False},
            "show": None,
            "held": {"movie": 0, "show": 0},
            "watchlist_items": [
                {
                    "title": f"Watchlist Item {i} " + ("Remastered " * 4),
                    "year": 2024,
                    "media_type": "movie",
                    "status": "downloading",
                    "on_server": False,
                    "is_complete": False,
                    "progress": 50,
                    "stuck_explanation": "Waiting for more seeds on tracker " * 5,
                }
                for i in range(18)
            ],
        }

    async def fake_enrich(items, **_kwargs):
        return items

    monkeypatch.setattr(pulsarr, "get_user_requests", fake_user_requests)
    monkeypatch.setattr(pulsarr, "get_user_limit_summary", fake_limit_summary)
    monkeypatch.setattr(handlers, "_call_enrich_watchlist", fake_enrich)

    res = await handlers.get_my_requests(ctx)
    assert len(res["requests"]) == 3
    assert res["requests_total"] == 18
    assert len(res["watchlist"]) == 3
    assert res["watchlist_total"] == 18
    # Widget keeps all 18 items
    assert len(res["_widgets"][0]["items"]) == 18
    llm_text = _llm_json(res)
    assert len(llm_text) <= handlers.MODEL_PAYLOAD_BUDGET_BYTES, f"Got {len(llm_text)} bytes"


async def test_get_download_status_caps_stuck_downloads_prioritizes_needs_owner_and_preserves_widget(
    monkeypatch, db: Session, viewer: User
):
    ctx = ToolContext(user=viewer, session=db)
    monkeypatch.setattr(qbittorrent, "base_url", "http://qb.test:8080")
    monkeypatch.setattr(qbittorrent, "username", "admin")
    monkeypatch.setattr(qbittorrent, "password", "pass")

    # 20 stuck downloads: first 17 have needs_owner=False, last 3 have needs_owner=True
    stuck_downloads = [
        {
            "name": f"Stalled.Show.S01E{i + 1:02d}.mkv",
            "title": f"Stalled Show S01E{i + 1:02d}",
            "progress": 12.0 + i,
            "download_speed_human": "0 B/s",
            "upload_speed_human": "0 B/s",
            "eta_human": "∞",
            "state": "stalledDL",
            "stuck": True,
            "stuck_reason": "slow_or_stalled" if i < 10 else "no_seeds",
            "stuck_message": "Waiting for peers on this release.",
            "needs_owner": False,
            "stuck_for_seconds": 7200,
        }
        for i in range(17)
    ] + [
        {
            "name": f"Owner.Stuck.S01E{i + 1:02d}.mkv",
            "title": f"Owner Stuck S01E{i + 1:02d}",
            "progress": 99.0,
            "download_speed_human": "0 B/s",
            "upload_speed_human": "0 B/s",
            "eta_human": "∞",
            "state": "pausedDL",
            "stuck": True,
            "stuck_reason": "import_failed",
            "stuck_message": "The finished file could not be imported automatically.",
            "needs_owner": True,
            "stuck_for_seconds": 10800,
        }
        for i in range(3)
    ]
    healthy_downloads = [
        {
            "name": f"Healthy.Ep.{i + 1}.mkv",
            "title": f"Healthy Ep {i + 1}",
            "progress": 40.0 + i,
            "download_speed_human": "4.0 MB/s",
            "upload_speed_human": "100 KB/s",
            "eta_human": "10m",
            "state": "downloading",
            "stuck": False,
        }
        for i in range(8)
    ]

    all_downloads = stuck_downloads + healthy_downloads

    async def fake_tel(_user):
        return {
            "available": True,
            "total_download_speed_human": "32.0 MB/s",
            "downloads": all_downloads,
        }

    monkeypatch.setattr("app.integrations.downloads.get_filtered_download_telemetry", fake_tel)

    result = await handlers.get_download_status(ctx)

    # Widget preserves all 28 items untruncated.
    assert result["_widgets"][0]["kind"] == "downloads"
    assert len(result["_widgets"][0]["items"]) == 28

    # Model payload caps stuck at 5 + non-stuck at 5 = 10 total.
    assert result["count"] == 28
    assert result["stuck_count"] == 20
    assert result["omitted_stuck_count"] == 15
    assert result["stuck_truncated"] is True
    assert result["omitted_active_count"] == 18
    assert result["stuck_reasons"] == ["import_failed", "slow_or_stalled", "no_seeds"]

    stuck_out = [d for d in result["active_downloads"] if d.get("stuck")]
    non_stuck_out = [d for d in result["active_downloads"] if not d.get("stuck")]
    assert len(stuck_out) == 5
    assert len(non_stuck_out) == 5
    # All 3 needs_owner items appear first in the stuck sample.
    assert [d["needs_owner"] for d in stuck_out] == [True, True, True, False, False]
    assert all(d["name"].startswith("Owner Stuck") for d in stuck_out[:3])

    llm_text = _llm_json(result)
    assert len(llm_text) < 2800


async def test_check_media_caps_stuck_downloads_prioritizes_needs_owner_and_preserves_widget(
    monkeypatch, db: Session, viewer: User
):
    from app.integrations.arr import sonarr
    from app.integrations.plex import plex

    ctx = ToolContext(user=viewer, session=db)
    monkeypatch.setattr(plex, "base_url", "")
    monkeypatch.setattr(plex, "token", "")
    monkeypatch.setattr(radarr, "base_url", "")
    monkeypatch.setattr(radarr, "api_key", "")
    monkeypatch.setattr(pulsarr, "base_url", "")
    monkeypatch.setattr(pulsarr, "api_key", "")
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr.test:8989")
    monkeypatch.setattr(sonarr, "api_key", "sk")
    monkeypatch.setattr(qbittorrent, "base_url", "http://qb.test:8080")
    monkeypatch.setattr(qbittorrent, "username", "admin")
    monkeypatch.setattr(qbittorrent, "password", "pass")

    async def fake_can_see(*_args, **_kwargs):
        return True

    monkeypatch.setattr("app.integrations.downloads.user_can_see_media_download", fake_can_see)

    # 12 stuck (9 needs_owner=False, 3 needs_owner=True at the end) + 8 healthy = 20 total
    raw_downloads = [
        {
            "season": 1,
            "episode": i + 1,
            "episode_title": f"Stuck Ep {i + 1}",
            "status": "downloading",
            "progress_percent": 20.0 + i,
            "time_left": None,
            "error": None,
            "stuck": True,
            "stuck_reason": "no_seeds",
            "stuck_explanation": "No peers are currently sharing this release.",
            "needs_owner": False,
        }
        for i in range(9)
    ] + [
        {
            "season": 1,
            "episode": 10 + i,
            "episode_title": f"Owner Ep {i + 1}",
            "status": "downloading",
            "progress_percent": 99.0,
            "time_left": None,
            "error": "Import failed",
            "stuck": True,
            "stuck_reason": "import_failed",
            "stuck_explanation": "Could not import completed episode.",
            "needs_owner": True,
        }
        for i in range(3)
    ] + [
        {
            "season": 2,
            "episode": i + 1,
            "episode_title": f"Healthy Ep {i + 1}",
            "status": "downloading",
            "progress_percent": 50.0 + i,
            "time_left": "12m",
            "error": None,
            "stuck": False,
            "stuck_reason": None,
            "stuck_explanation": None,
            "needs_owner": False,
        }
        for i in range(8)
    ]

    async def fake_sonarr_describe(_title, season=None):
        return {
            "media_type": "show",
            "title": "Andor",
            "year": 2022,
            "available": False,
            "in_library": True,
            "episode_count": 20,
            "episode_file_count": 0,
            "seasons": [{"season": 1, "episode_file_count": 0, "episode_count": 12}],
            "downloads": [dict(e) for e in raw_downloads],
        }

    async def fake_enrichment(_entries, **_kwargs):
        return {}

    monkeypatch.setattr(sonarr, "describe", fake_sonarr_describe)
    monkeypatch.setattr("app.integrations.downloads.fetch_targeted_download_enrichment", fake_enrichment)

    result = await handlers.check_media(ctx, title="Andor", media_type="show")
    assert result["found"] is True
    assert result["downloading_count"] == 20
    assert result["stuck_count"] == 12
    assert result["omitted_stuck_count"] == 7
    assert result["omitted_downloading_count"] == 10
    assert result["downloading_truncated"] is True
    assert result["stuck_reasons"] == ["import_failed", "no_seeds"]

    stuck_out = [d for d in result["downloading"] if d.get("stuck")]
    healthy_out = [d for d in result["downloading"] if not d.get("stuck")]
    assert len(stuck_out) == 5
    assert len(healthy_out) == 5
    assert [d["needs_owner"] for d in stuck_out] == [True, True, True, False, False]

    # media_status widget keeps primary stuck+needs_owner item
    dl_widget = result["_widgets"][0]["downloading"]
    assert dl_widget["stuck"] is True
    assert dl_widget["needs_owner"] is True
    assert dl_widget["stuck_reason"] == "import_failed"

    llm_text = _llm_json(result)
    assert len(llm_text) < 2400


async def test_get_my_requests_caps_prioritizes_truncates_text_and_preserves_widget(
    monkeypatch, db: Session
):
    user = User(
        plex_uuid="uuid-my-req-compact",
        plex_user_id="602",
        username="elena",
        tautulli_user_id="602",
        pulsarr_user_id="pul-602",
        plex_token_encrypted=encrypt_token("tok-602"),
        locale="en",
    )
    db.add(user)
    db.commit()
    db.refresh(user)
    ctx = ToolContext(user=user, session=db)

    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr.test:3003")
    monkeypatch.setattr(pulsarr, "api_key", "pk")

    long_reason = "R" * 240
    long_notes = "N" * 260
    long_stuck_explanation = "S" * 280

    # 16 completed requests followed by 2 pending, 2 held, and 1 stuck (21 total)
    req_items = [
        {
            "title": f"Completed Request {i}",
            "media_type": "movie",
            "status": "completed",
            "reason": long_reason,
            "notes": long_notes,
        }
        for i in range(16)
    ] + [
        {"title": "Pending Req 1", "media_type": "movie", "status": "pending", "reason": long_reason},
        {"title": "Pending Req 2", "media_type": "show", "status": "pending", "notes": long_notes},
        {"title": "Held Req 1", "media_type": "movie", "status": "held", "reason": long_reason},
        {"title": "Held Req 2", "media_type": "show", "status": "quota_exceeded", "notes": long_notes},
        {"title": "Stuck Req 1", "media_type": "movie", "status": "stuck", "reason": long_reason},
    ]

    # 12 completed watchlist items followed by 2 pending, 2 held, and 2 stuck (18 total)
    enriched_items = [
        {
            "title": f"Watched Movie {i}",
            "year": 2020 + (i % 5),
            "media_type": "movie",
            "status": "available",
            "on_server": True,
            "is_complete": True,
        }
        for i in range(12)
    ] + [
        {
            "title": "Pending Watchlist 1",
            "year": 2025,
            "media_type": "movie",
            "status": "pending",
            "on_server": False,
            "is_complete": False,
        },
        {
            "title": "Pending Watchlist 2",
            "year": 2025,
            "media_type": "show",
            "status": "downloading",
            "on_server": False,
            "is_complete": False,
        },
        {
            "title": "Held Watchlist 1",
            "year": 2025,
            "media_type": "movie",
            "status": "quota_exceeded",
            "on_server": False,
            "is_complete": False,
        },
        {
            "title": "Held Watchlist 2",
            "year": 2025,
            "media_type": "show",
            "status": "held",
            "on_server": False,
            "is_complete": False,
        },
        {
            "title": "Stuck Watchlist 1",
            "year": 2025,
            "media_type": "movie",
            "status": "downloading",
            "on_server": False,
            "is_complete": False,
            "stuck": True,
            "stuck_reason": "no_seeds",
            "stuck_explanation": long_stuck_explanation,
            "needs_owner": False,
        },
        {
            "title": "Stuck Owner Watchlist",
            "year": 2025,
            "media_type": "movie",
            "status": "downloading",
            "on_server": False,
            "is_complete": False,
            "stuck": True,
            "stuck_reason": "import_failed",
            "stuck_explanation": long_stuck_explanation,
            "needs_owner": True,
        },
    ]

    async def fake_reqs(_pid):
        return {"items": req_items, "degraded": False, "degraded_reason": None}

    async def fake_limit(_pid):
        return {
            "any_exceeded": False,
            "movie_exceeded": False,
            "show_exceeded": False,
            "movie": {"used": 1, "limit": 5},
            "show": {"used": 0, "limit": 3},
        }

    async def fake_resolve(_ctx, _summary, **_kwargs):
        widget = {
            "kind": "quota_watchlist",
            "limited": False,
            "media_type_limited": None,
            "movie_quota": {"used": 1, "limit": 5},
            "show_quota": {"used": 0, "limit": 3},
            "items": [dict(i) for i in enriched_items],
        }
        return [dict(i) for i in enriched_items], widget

    monkeypatch.setattr(pulsarr, "get_user_requests_with_status", fake_reqs)
    monkeypatch.setattr(pulsarr, "get_user_limit_summary", fake_limit)
    monkeypatch.setattr(handlers, "_resolve_quota_watchlist", fake_resolve)

    result = await handlers.get_my_requests(ctx)

    # Widget retains all 18 full watchlist items with untruncated stuck_explanation.
    widget = result["_widgets"][0]
    assert widget["kind"] == "quota_watchlist"
    assert len(widget["items"]) == 18
    widget_stuck = next(i for i in widget["items"] if i["title"] == "Stuck Owner Watchlist")
    assert widget_stuck["stuck_explanation"] == long_stuck_explanation

    # Model requests capped at 3, prioritized (stuck -> held -> pending -> completed), text truncated.
    assert len(result["requests"]) == 3
    assert result["requests_total"] == 21
    assert result["requests_truncated"] is True
    assert result["requests"][0]["title"] == "Stuck Req 1"
    assert {r["title"] for r in result["requests"][1:3]} == {"Held Req 1", "Held Req 2"}
    for r in result["requests"]:
        if "reason" in r:
            assert len(r["reason"]) <= 30
            assert r["reason"].endswith("…")
        if "notes" in r:
            assert len(r["notes"]) <= 30
            assert r["notes"].endswith("…")

    # Model watchlist capped at 3 when requests are present, prioritized (stuck+owner -> stuck -> held), text truncated.
    assert len(result["watchlist"]) == 3
    assert result["watchlist_total"] == 18
    assert result["watchlist_truncated"] is True
    assert result["watchlist"][0]["title"] == "Stuck Owner Watchlist"
    assert result["watchlist"][1]["title"] == "Stuck Watchlist 1"
    assert result["watchlist"][2]["title"] == "Held Watchlist 1"
    assert len(result["watchlist"][0]["stuck_explanation"]) <= 40
    assert result["watchlist"][0]["stuck_explanation"].endswith("…")

    llm_text = _llm_json(result)
    assert len(llm_text) <= handlers.MODEL_PAYLOAD_BUDGET_BYTES, f"Got {len(llm_text)} bytes"


async def test_get_media_tracks_compacts_samples_emits_counts_and_preserves_widget(
    monkeypatch, db: Session, viewer: User, owner: User
):
    from app.integrations.plex import plex

    monkeypatch.setattr(plex, "base_url", "http://plex.test:32400")
    monkeypatch.setattr(plex, "token", "plex-tok")

    async def fake_search(_query, limit=8):
        return [{"rating_key": "rk-dune", "title": "Dune: Part Two", "media_type": "movie", "year": 2024}]

    audio_tracks = [
        {
            "language": lang,
            "codec": "truehd" if idx == 0 else "eac3",
            "channels": 8 if idx == 0 else 6,
            "title": f"{lang} Surround Track " + ("X" * 90 if idx == 0 else str(idx)),
        }
        for idx, lang in enumerate(
            ["English", "English", "French", "German", "Spanish", "Italian", "Japanese", "Korean", "Polish", "Greek"]
        )
    ]
    subtitle_tracks = [
        {
            "language": lang,
            "language_code": "el" if lang == "Greek" else lang[:2].lower(),
            "codec": "srt",
            "forced": idx == 1,
            "external": idx % 3 == 0,
        }
        for idx, lang in enumerate(
            [
                "English", "English", "French", "German", "Spanish", "Italian",
                "Portuguese", "Dutch", "Swedish", "Norwegian", "Danish", "Finnish",
                "Polish", "Czech", "Hungarian", "Romanian", "Turkish", "Arabic",
                "Japanese", "Greek",
            ]
        )
    ]
    video_track = {
        "resolution": "4K",
        "hdr": True,
        "dovi": True,
        "codec": "hevc",
        "bitrate": 48500,
    }

    async def fake_get_tracks(_rk):
        return {"video": video_track, "audio": audio_tracks, "subtitles": subtitle_tracks}

    monkeypatch.setattr(plex, "search", fake_search)
    monkeypatch.setattr(plex, "get_media_tracks", fake_get_tracks)

    # 1. Viewer call: bounded samples, exact counts, truncation flags, no codec/bitrate.
    viewer_res = await handlers.get_media_tracks(ToolContext(user=viewer, session=db), title="Dune: Part Two")
    assert viewer_res["found"] is True
    assert viewer_res["audio_count"] == 10
    assert viewer_res["subtitle_count"] == 20
    assert viewer_res["audio_total"] == 10
    assert viewer_res["subtitles_total"] == 20
    assert viewer_res["audio_truncated"] is True
    assert viewer_res["subtitles_truncated"] is True
    assert len(viewer_res["audio"]) == 5
    assert len(viewer_res["subtitles"]) == 8
    assert len(viewer_res["audio"][0]["title"]) <= 60
    assert "codec" not in viewer_res["video"]
    assert "bitrate" not in viewer_res["video"]
    assert all("codec" not in a for a in viewer_res["audio"])
    assert all("codec" not in s for s in viewer_res["subtitles"])

    # Full tracks stay intact in media_tracks widget.
    widget = viewer_res["_widgets"][0]
    assert widget["kind"] == "media_tracks"
    assert len(widget["audio"]) == 10
    assert len(widget["subtitles"]) == 20
    assert widget["video"] == video_track

    assert len(_llm_json(viewer_res)) <= handlers.MODEL_PAYLOAD_BUDGET_BYTES

    # 2. Admin call: technical fields (codec, bitrate) preserved on sampled tracks and video.
    admin_res = await handlers.get_media_tracks(ToolContext(user=owner, session=db), title="Dune: Part Two")
    assert admin_res["video"]["codec"] == "hevc"
    assert admin_res["video"]["bitrate"] == 48500
    assert admin_res["audio"][0]["codec"] == "truehd"
    assert admin_res["subtitles"][0]["codec"] == "srt"
    assert len(admin_res["audio"]) == 5
    assert len(admin_res["subtitles"]) == 8


async def test_check_subtitles_caps_20_season_overview_and_preserves_widget(
    monkeypatch, db: Session, viewer: User
):
    ctx = ToolContext(user=viewer, session=db)

    async def fake_find(*_args, **_kwargs):
        return [
            {
                "media_type": "show",
                "title": "Long Running Show",
                "year": 2005,
                "tmdb_id": None,
                "tvdb_id": 12345,
                "poster": "https://img.test/long.jpg",
            }
        ]

    seasons = [
        {"season": s, "downloaded": 20, "with_subtitle": 15 if s <= 10 else 5}
        for s in range(1, 21)
    ]

    async def fake_lookup(*_args, **_kwargs):
        return {"language": "el", "seasons": seasons, "summary": {"unavailable": 4}}

    monkeypatch.setattr(subtitles, "find_library_titles", fake_find)
    monkeypatch.setattr(subtitles, "lookup", fake_lookup)
    monkeypatch.setattr("app.integrations.omnisub.omnisub.base_url", "http://omnisub.test:9000")
    monkeypatch.setattr("app.integrations.omnisub.omnisub.api_key", "key")

    result = await handlers.check_subtitles(ctx, title="Long Running Show")
    assert result["found"] is True

    # Widget preserves all 20 seasons and exact aggregate counts.
    widget = result["_widgets"][0]
    assert widget["kind"] == "subtitles_status"
    assert len(widget["seasons"]) == 20
    assert widget["available_count"] == 200
    assert widget["requestable_count"] == 200
    assert widget["unavailable_count"] == 4

    # Model payload caps seasons at 12 with explicit totals, aggregate counts, and truncation flag.
    assert result["total_seasons"] == 20
    assert result["seasons_truncated"] is True
    assert len(result["seasons"]) == 12
    assert result["downloaded_episodes"] == 400
    assert result["available_count"] == 200
    assert result["requestable_count"] == 200
    assert result["unavailable_count"] == 4

    llm_text = _llm_json(result)
    assert len(llm_text) < 1600



