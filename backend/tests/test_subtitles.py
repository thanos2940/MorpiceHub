"""Greek subtitles on demand: the assistant tools, the /subtitles API and the poller.

Omnisub itself is faked at the client boundary; what is under test is the hub's
side of the contract — the confirmation gate, de-duplication, whole-show
batches, retranslation, timing fixes, notifications, and refreshing Plex
exactly once per finished episode.
"""

import asyncio
import json
import sys

import httpx
import pytest
from sqlmodel import select

if sys.platform == "win32":
    asyncio.set_event_loop_policy(asyncio.WindowsSelectorEventLoopPolicy())

from app import subtitles
from app.agent import loop as loop_module
from app.agent.handlers import ToolContext, check_subtitles
from app.agent.loop import execute_confirmation, pending
from app.agent.tools import TOOL_DECLARATIONS, WRITE_TOOLS
from app.config import settings
from app.integrations import omnisub as omnisub_module
from app.integrations.omnisub import OmnisubError, omnisub
from app.integrations.plex import plex
from app.models import SubtitleRequest

SEVERANCE = {
    "key": "show:371980",
    "media_type": "show",
    "title": "Severance",
    "year": 2022,
    "tmdb_id": 95396,
    "tvdb_id": 371980,
    "has_file": True,
    "poster": "https://img/severance.jpg",
    "seasons": [
        {"season": 1, "episode_file_count": 9, "episode_count": 9},
        {"season": 2, "episode_file_count": 3, "episode_count": 10},
    ],
}


def _episode(n, state, **extra):
    return {"episode_name": f"S01E{n:02d}", "season": 1, "episode": n, "title": f"Ep {n}",
            "state": state, **extra}


LOOKUP = {
    "title": "Severance",
    "year": 2022,
    "language": "el",
    "episodes": [
        _episode(1, "available", detail="Severance.S01E01.el.srt"),
        _episode(2, "requestable", source="sidecar"),
        _episode(3, "requestable", source="embedded"),
        _episode(4, "unavailable", detail="image_subtitles_only"),
    ],
    "summary": {"available": 1, "requestable": 2, "unavailable": 1},
}

CREATED = {
    "id": "od-1",
    "status": "in_progress",
    "title": "Severance",
    "year": 2022,
    "language": "el",
    "summary": {"queued": 1, "extracting": 1},
    "episodes": [_episode(2, "queued"), _episode(3, "extracting")],
}


OVERVIEW = {
    "title": "Severance",
    "year": 2022,
    "language": "el",
    "episodes": [],
    "seasons": [
        {"season": 1, "episodes": 9, "downloaded": 9, "with_subtitle": 9},
        {"season": 2, "episodes": 10, "downloaded": 3, "with_subtitle": 1},
        {"season": 3, "episodes": 8, "downloaded": 4, "with_subtitle": 0},
    ],
}


@pytest.fixture
def fake_omnisub(monkeypatch):
    """Omnisub answering from canned data; records every call it receives."""
    state = {"calls": [], "lookup": LOOKUP, "overview": OVERVIEW, "created": CREATED, "status": None,
             "caps": {"max_episodes": 30}, "shifted": {"files": ["x.el.srt"], "total_offset_ms": None}}
    monkeypatch.setattr(omnisub, "base_url", "http://omnisub:8000")

    async def lookup(query):
        state["calls"].append(("lookup", query))
        return state["overview"] if query.get("season") is None and query["media_type"] == "series" \
            else state["lookup"]

    async def request_subtitles(query):
        state["calls"].append(("request", query))
        created = state["created"]
        return {**created, "id": f"od-{len(_requests(state))}"} if query.get("season") else created

    async def get_request(request_id):
        state["calls"].append(("get", request_id))
        return state["status"]

    async def capabilities():
        return state["caps"]

    async def shift(query):
        state["calls"].append(("shift", query))
        return state["shifted"]

    async def find(query, media_type=None, year=None, limit=4):
        return [SEVERANCE]

    monkeypatch.setattr(omnisub, "lookup", lookup)
    monkeypatch.setattr(omnisub, "request_subtitles", request_subtitles)
    monkeypatch.setattr(omnisub, "get_request", get_request)
    monkeypatch.setattr(omnisub, "capabilities", capabilities)
    monkeypatch.setattr(omnisub, "shift", shift)
    monkeypatch.setattr(subtitles, "find_library_titles", find)
    return state


@pytest.fixture
def pushes(monkeypatch):
    """Every subtitle notification that would be sent."""
    from app import push

    sent: list[dict] = []

    async def notify(user_id, kind, title, scope, request_id, *, done=0, total=0):
        sent.append({"user": user_id, "kind": kind, "title": title, "scope": scope,
                     "id": request_id, "done": done, "total": total})

    monkeypatch.setattr(push, "notify_subtitles", notify)
    monkeypatch.setattr(push, "locale_of", lambda user_id: "el")
    return sent


@pytest.fixture
def fake_plex(monkeypatch):
    refreshed: list[str] = []
    monkeypatch.setattr(plex, "base_url", "http://plex:32400")
    monkeypatch.setattr(plex, "token", "test-token")

    async def search(query, limit=8):
        return [{"title": "Severance", "year": 2022, "media_type": "show", "rating_key": "show-rk"}]

    async def episode_keys(show_key, season, episodes):
        assert show_key == "show-rk"
        return [f"ep-{season}-{e}" for e in episodes]

    async def refresh_item(rating_key):
        refreshed.append(rating_key)

    monkeypatch.setattr(plex, "search", search)
    monkeypatch.setattr(plex, "episode_keys", episode_keys)
    monkeypatch.setattr(plex, "refresh_item", refresh_item)
    return refreshed


def _requests(state):
    return [c[1] for c in state["calls"] if c[0] == "request"]


# --------------------------------------------------------------------------
# The confirmation gate
# --------------------------------------------------------------------------

def test_request_subtitles_is_a_gated_write_tool():
    declared = {tool["name"] for tool in TOOL_DECLARATIONS}
    assert {"check_subtitles", "request_subtitles"} <= declared
    assert "request_subtitles" in WRITE_TOOLS
    assert "check_subtitles" not in WRITE_TOOLS


async def test_the_model_calling_request_subtitles_only_prepares_a_card(viewer, db, fake_omnisub):
    ctx = ToolContext(user=viewer, session=db)
    output = await loop_module._dispatch(ctx, "request_subtitles", {"title": "Severance", "season": 1})

    card = output["confirmation"]
    assert card["kind"] == "request_subtitles"
    # Only what can actually be made; the rest is reported, not requested.
    assert card["episodes"] == [2, 3]
    assert card["skipped"] == {"available": 1, "unavailable": 1}
    assert _requests(fake_omnisub) == []
    assert db.exec(select(SubtitleRequest)).all() == []


async def test_confirming_files_exactly_one_request(viewer, db, fake_omnisub):
    ctx = ToolContext(user=viewer, session=db)
    prepared = await loop_module._dispatch(ctx, "request_subtitles", {"title": "Severance", "season": 1})
    token = pending.add(viewer.id, 1, prepared["confirmation"])

    first = await execute_confirmation(ctx, token, None)
    second = await execute_confirmation(ctx, token, None)

    assert first["ok"] is True
    assert "Severance" in first["message"] and "σεζόν 1" in first["message"]
    assert second["ok"] is False
    [sent] = _requests(fake_omnisub)
    assert sent["media_type"] == "series"
    assert sent["tvdb_id"] == 371980
    assert sent["season"] == 1
    assert sent["episodes"] == [2, 3]
    assert sent["requested_by"] == "nikos"

    [row] = db.exec(select(SubtitleRequest)).all()
    assert (row.omnisub_id, row.status, row.user_id) == ("od-1", "in_progress", viewer.id)


async def test_no_season_means_the_whole_show_on_one_card(viewer, db, fake_omnisub):
    ctx = ToolContext(user=viewer, session=db)
    output = await loop_module._dispatch(ctx, "request_subtitles", {"title": "Severance"})
    card = output["confirmation"]
    assert card["whole_show"] is True
    # Season 1 is complete; 2 and 3 have missing episodes.
    assert card["seasons"] == [{"season": 2, "episodes": 2}, {"season": 3, "episodes": 4}]
    assert card["total"] == 6
    assert _requests(fake_omnisub) == []


async def test_confirming_a_whole_show_files_one_batch(viewer, db, fake_omnisub):
    ctx = ToolContext(user=viewer, session=db)
    prepared = await loop_module._dispatch(ctx, "request_subtitles", {"title": "Severance"})
    token = pending.add(viewer.id, 1, prepared["confirmation"])
    result = await execute_confirmation(ctx, token, None)

    assert result["ok"] is True
    assert "όλη τη σειρά" in result["message"]
    assert [q["season"] for q in _requests(fake_omnisub)] == [2, 3]
    rows = db.exec(select(SubtitleRequest)).all()
    assert len(rows) == 2 and len({r.batch_id for r in rows}) == 1 and rows[0].batch_id


async def test_a_whole_show_chunks_seasons_over_the_episode_cap(viewer, db, fake_omnisub):
    fake_omnisub["caps"] = {"max_episodes": 2}
    fake_omnisub["overview"] = {**OVERVIEW, "seasons": [
        {"season": 1, "episodes": 4, "downloaded": 4, "with_subtitle": 0}]}
    fake_omnisub["lookup"] = {**LOOKUP, "episodes": [_episode(n, "requestable") for n in (1, 2, 3, 4)]}
    rows, _ = await subtitles.submit_show(db, viewer, SEVERANCE)
    assert [q["episodes"] for q in _requests(fake_omnisub)] == [[1, 2], [3, 4]]
    assert len({r.batch_id for r in rows}) == 1


async def test_a_complete_show_has_nothing_to_request(viewer, db, fake_omnisub):
    fake_omnisub["overview"] = {**OVERVIEW, "seasons": [
        {"season": 1, "episodes": 9, "downloaded": 9, "with_subtitle": 9},
        {"season": 2, "episodes": 9, "downloaded": 9, "with_subtitle": 9}]}
    ctx = ToolContext(user=viewer, session=db)
    output = await loop_module._dispatch(ctx, "request_subtitles", {"title": "Severance"})
    assert "confirmation" not in output
    assert output["already_available"] is True
    with pytest.raises(subtitles.SubtitleError) as exc:
        await subtitles.submit_show(db, viewer, SEVERANCE)
    assert exc.value.code == "nothing_to_do"


async def test_nothing_requestable_but_greek_there_asks_about_a_retranslation(viewer, db, fake_omnisub):
    fake_omnisub["lookup"] = {**LOOKUP, "episodes": [
        _episode(1, "available", detail="x.el.srt", origin="other", retranslatable=True)]}
    ctx = ToolContext(user=viewer, session=db)
    output = await loop_module._dispatch(ctx, "request_subtitles", {"title": "Severance", "season": 1})
    assert "confirmation" not in output
    assert output["nothing_to_request"] is True
    assert output["already_available"] is True and output["can_redo"] is True
    assert "retranslate" in output["note"]


# --------------------------------------------------------------------------
# Retranslation
# --------------------------------------------------------------------------

REDO_LOOKUP = {**LOOKUP, "episodes": [
    _episode(1, "available", detail="Severance.S01E01.el.srt", origin="other", retranslatable=True),
    _episode(2, "available", detail="Severance.S01E02.el.srt", origin="omnisub", retranslatable=True),
    _episode(3, "available", detail="Severance.S01E03.el.srt", origin="other", retranslatable=False),
    _episode(4, "requestable", source="sidecar"),
    _episode(5, "available", detail="embedded_text", origin="embedded", retranslatable=True),
]}


async def test_a_retranslation_card_lists_what_will_be_redone(viewer, db, fake_omnisub):
    fake_omnisub["lookup"] = REDO_LOOKUP
    ctx = ToolContext(user=viewer, session=db)
    output = await loop_module._dispatch(
        ctx, "request_subtitles", {"title": "Severance", "season": 1, "retranslate": True})
    card = output["confirmation"]
    assert card["retranslate"] is True
    assert card["episodes"] == [1, 2, 4, 5]          # not 3: nothing to translate from
    assert (card["redo"], card["gaps"], card["replaces_other"], card["beside_embedded"]) == (3, 1, 1, 1)
    assert card["skipped"] == {"available": 1}
    public = loop_module._public_confirmation(card)["subtitle"]
    assert public["retranslate"] is True and public["replaces_other"] == 1


async def test_confirming_a_retranslation_sends_the_flag(viewer, db, fake_omnisub):
    fake_omnisub["lookup"] = REDO_LOOKUP
    ctx = ToolContext(user=viewer, session=db)
    prepared = await loop_module._dispatch(
        ctx, "request_subtitles", {"title": "Severance", "season": 1, "retranslate": True})
    token = pending.add(viewer.id, 1, prepared["confirmation"])
    result = await execute_confirmation(ctx, token, None)
    assert result["ok"] is True
    assert "νέα μετάφραση" in result["message"]
    [sent] = _requests(fake_omnisub)
    assert sent["retranslate"] is True
    [row] = db.exec(select(SubtitleRequest)).all()
    assert row.retranslate is True


async def test_nothing_redoable_means_no_retranslation_card(viewer, db, fake_omnisub):
    fake_omnisub["lookup"] = {**LOOKUP, "episodes": [
        _episode(3, "available", detail="x.el.srt", origin="other", retranslatable=False)]}
    ctx = ToolContext(user=viewer, session=db)
    output = await loop_module._dispatch(
        ctx, "request_subtitles", {"title": "Severance", "season": 1, "retranslate": True})
    assert "confirmation" not in output and output["nothing_to_redo"] is True
    assert output["total_episodes"] == 1
    assert output["status_counts"] == {"available": 1}
    assert "episodes_truncated" not in output


async def test_prepare_request_subtitles_early_exits_cap_and_prioritize_episodes(
    viewer, db, fake_omnisub
):
    # 10 episodes with nothing retranslatable: 6 available(no redo), 2 unavailable, 1 in_progress, 1 requestable
    episodes_no_redo = [
        _episode(i, "available", detail=f"ep{i}.el.srt", origin="other", retranslatable=False)
        for i in range(1, 7)
    ] + [
        _episode(7, "unavailable", detail="no_english_source"),
        _episode(8, "unavailable", detail="no_english_source"),
        _episode(9, "in_progress", detail="translating"),
        _episode(10, "requestable", source="sidecar"),
    ]
    fake_omnisub["lookup"] = {**LOOKUP, "episodes": episodes_no_redo}
    ctx = ToolContext(user=viewer, session=db)

    redo_out = await loop_module._dispatch(
        ctx, "request_subtitles", {"title": "Severance", "season": 1, "retranslate": True}
    )
    assert redo_out["nothing_to_redo"] is True
    assert redo_out["total_episodes"] == 10
    assert redo_out["status_counts"] == {
        "available": 6,
        "requestable": 1,
        "in_progress": 1,
        "unavailable": 2,
    }
    assert redo_out["episodes_truncated"] is True
    assert len(redo_out["episodes"]) == 6
    assert redo_out["episodes"][0]["status"] == "in_progress"
    assert redo_out["episodes"][1]["status"] == "unavailable"
    assert redo_out["episodes"][2]["status"] == "unavailable"
    assert redo_out["episodes"][3]["status"] == "requestable"
    assert redo_out["reasons"]

    # 10 episodes with nothing requestable: 7 available (2 redoable), 2 unavailable, 1 in_progress
    episodes_no_req = [
        _episode(i, "available", detail=f"ep{i}.el.srt", origin="other", retranslatable=False)
        for i in range(1, 6)
    ] + [
        _episode(6, "available", detail="ep6.el.srt", origin="other", retranslatable=True),
        _episode(7, "available", detail="ep7.el.srt", origin="omnisub", retranslatable=True),
        _episode(8, "unavailable", detail="no_english_source"),
        _episode(9, "unavailable", detail="no_english_source"),
        _episode(10, "in_progress", detail="queued"),
    ]
    fake_omnisub["lookup"] = {**LOOKUP, "episodes": episodes_no_req}

    req_out = await loop_module._dispatch(
        ctx, "request_subtitles", {"title": "Severance", "season": 1}
    )
    assert req_out["nothing_to_request"] is True
    assert req_out["already_available"] is True
    assert req_out["can_redo"] is True
    assert req_out["total_episodes"] == 10
    assert req_out["status_counts"] == {
        "available": 7,
        "in_progress": 1,
        "unavailable": 2,
    }
    assert req_out["episodes_truncated"] is True
    assert len(req_out["episodes"]) == 6
    assert req_out["episodes"][0]["status"] == "in_progress"
    assert req_out["episodes"][1]["status"] == "unavailable"
    assert req_out["episodes"][2]["status"] == "unavailable"
    assert req_out["episodes"][3]["can_redo"] is True
    assert req_out["reasons"]


async def test_a_retranslation_is_not_a_duplicate_of_a_normal_request(viewer, db, fake_omnisub):
    first, _ = await subtitles.submit(db, viewer, SEVERANCE, 1, [2, 3])
    redo, response = await subtitles.submit(db, viewer, SEVERANCE, 1, [2], retranslate=True)
    assert response is not None and redo.id != first.id


# --------------------------------------------------------------------------
# Timing fix
# --------------------------------------------------------------------------

def test_fix_subtitle_timing_is_a_gated_write_tool():
    assert "fix_subtitle_timing" in WRITE_TOOLS
    assert "fix_subtitle_timing" in {t["name"] for t in TOOL_DECLARATIONS}


async def test_timing_fix_prepares_a_card_and_shifts_only_on_confirm(viewer, db, fake_omnisub, fake_plex):
    fake_omnisub["lookup"] = {**LOOKUP, "episodes": [_episode(3, "available", detail="Severance.S01E03.el.srt")]}
    ctx = ToolContext(user=viewer, session=db)
    prepared = await loop_module._dispatch(ctx, "fix_subtitle_timing", {
        "title": "Severance", "season": 1, "episode": 3, "direction": "early", "amount_ms": 1500})
    card = prepared["confirmation"]
    assert (card["kind"], card["direction"], card["amount_ms"]) == ("fix_subtitle_timing", "early", 1500)
    assert [c for c in fake_omnisub["calls"] if c[0] == "shift"] == []

    token = pending.add(viewer.id, 1, card)
    result = await execute_confirmation(ctx, token, None)
    assert result["ok"] is True
    assert "1,5 δευτ. αργότερα" in result["message"]
    [(_, sent)] = [c for c in fake_omnisub["calls"] if c[0] == "shift"]
    # Came early -> shown later: a positive offset.
    assert (sent["season"], sent["episodes"], sent["offset_ms"]) == (1, [3], 1500)
    assert fake_plex == ["ep-1-3"]


async def test_subtitles_that_came_late_are_moved_earlier(viewer, db, fake_omnisub):
    fake_omnisub["lookup"] = {**LOOKUP, "episodes": [_episode(3, "available", detail="x.el.srt")]}
    ctx = ToolContext(user=viewer, session=db)
    prepared = await loop_module._dispatch(ctx, "fix_subtitle_timing", {
        "title": "Severance", "season": 1, "episode": 3, "direction": "late", "amount_ms": 500})
    await execute_confirmation(ctx, pending.add(viewer.id, 1, prepared["confirmation"]), None)
    [(_, sent)] = [c for c in fake_omnisub["calls"] if c[0] == "shift"]
    assert sent["offset_ms"] == -500


async def test_timing_fix_refuses_embedded_or_missing_subtitles(viewer, db, fake_omnisub):
    ctx = ToolContext(user=viewer, session=db)
    fake_omnisub["lookup"] = {**LOOKUP, "episodes": [_episode(3, "available", detail="embedded_text")]}
    out = await loop_module._dispatch(ctx, "fix_subtitle_timing", {
        "title": "Severance", "season": 1, "episode": 3, "direction": "late", "amount_ms": 500})
    assert "confirmation" not in out and "error" in out
    out = await loop_module._dispatch(ctx, "fix_subtitle_timing", {
        "title": "Severance", "season": 1, "direction": "late", "amount_ms": 500})
    assert "episode" in out["error"]
    out = await loop_module._dispatch(ctx, "fix_subtitle_timing", {
        "title": "Severance", "season": 1, "episode": 3, "direction": "late", "amount_ms": 90_000})
    assert "error" in out


async def test_check_subtitles_explains_each_episode(viewer, db, fake_omnisub):
    ctx = ToolContext(user=viewer, session=db)
    result = await check_subtitles(ctx, title="Severance", season=1)
    rows = {r["episode"]: r for r in result["episodes"]}
    assert rows["S01E01"]["status"] == "available"
    assert rows["S01E02"]["status"] == "requestable"
    assert "picture-based" in rows["S01E04"]["why"]
    assert _requests(fake_omnisub) == []


async def test_check_subtitles_reports_origin_and_my_waiting_requests(viewer, db, fake_omnisub):
    fake_omnisub["lookup"] = REDO_LOOKUP
    fake_omnisub["created"] = {**CREATED, "throughput": {"reason": "quota",
                                                         "paused_until": "2026-10-31T12:00:00+00:00"},
                               "episodes": [_episode(2, "queued", queue_position=4)]}
    await subtitles.submit(db, viewer, SEVERANCE, 1, [2])

    ctx = ToolContext(user=viewer, session=db)
    result = await check_subtitles(ctx, title="Severance", season=1)
    rows = {r["episode"]: r for r in result["episodes"]}
    assert rows["S01E01"]["origin"] == "other" and rows["S01E01"]["can_redo"] is True
    assert rows["S01E03"]["can_redo"] is False
    assert "elsewhere" in rows["S01E01"]["why"]
    [mine] = result["my_requests"]
    assert mine["status"] == "in_progress"
    assert mine["still_working"] == [{"episode": "S01E02", "stage": "queued", "place_in_line": 4}]
    # 12:00 UTC on 31 October (after the clocks went back) is 14:00 in Greece.
    assert "today's limit" in mine["why_waiting"] and "14:00 Greek time" in mine["why_waiting"]


def test_greek_time_follows_the_eu_summer_rule():
    from datetime import UTC, datetime

    assert subtitles.athens(datetime(2026, 7, 1, 12, tzinfo=UTC)).hour == 15
    assert subtitles.athens(datetime(2026, 1, 1, 12, tzinfo=UTC)).hour == 14
    # The switch: last Sunday of October 2026 is the 25th, at 01:00 UTC.
    assert subtitles.athens(datetime(2026, 10, 25, 0, 59, tzinfo=UTC)).hour == 3
    assert subtitles.athens(datetime(2026, 10, 25, 1, 0, tzinfo=UTC)).hour == 3
    assert subtitles.athens(datetime(2026, 10, 25, 1, 0, tzinfo=UTC)).minute == 0


async def test_check_subtitles_without_omnisub_points_at_the_guides(viewer, db):
    ctx = ToolContext(user=viewer, session=db)
    result = await check_subtitles(ctx, title="Severance")
    assert "guide" in result["error"]


# --------------------------------------------------------------------------
# Duplicates, and no per-user cap
# --------------------------------------------------------------------------

async def test_a_second_identical_request_points_at_the_first(viewer, db, fake_omnisub):
    first, response = await subtitles.submit(db, viewer, SEVERANCE, 1, [2, 3])
    again, again_response = await subtitles.submit(db, viewer, SEVERANCE, 1, [3])

    assert response is not None and again_response is None
    assert again.id == first.id
    assert len(_requests(fake_omnisub)) == 1


async def test_there_is_no_daily_cap(viewer, db, fake_omnisub):
    assert not hasattr(settings, "subtitle_requests_per_day")
    for season in range(1, 16):
        await subtitles.submit(db, viewer, SEVERANCE, season, [1])
    assert len(_requests(fake_omnisub)) == 15


# --------------------------------------------------------------------------
# Notifications
# --------------------------------------------------------------------------

async def test_a_finished_request_notifies_once(viewer, db, fake_omnisub, pushes):
    row, _ = await subtitles.submit(db, viewer, SEVERANCE, 1, [2, 3])
    fake_omnisub["status"] = {**CREATED, "status": "completed",
                              "episodes": [_episode(2, "completed"), _episode(3, "completed")]}
    await subtitles.refresh_many(db, [row])
    await subtitles.refresh_many(db, [row])
    assert pushes == [{"user": viewer.id, "kind": "completed", "title": "Severance",
                       "scope": " (σεζόν 1)", "id": row.id, "done": 2, "total": 2}]


async def test_a_failed_request_is_notified_too(viewer, db, fake_omnisub, pushes):
    row, _ = await subtitles.submit(db, viewer, SEVERANCE, 1, [2])
    fake_omnisub["status"] = {**CREATED, "status": "failed", "episodes": [_episode(2, "failed")]}
    await subtitles.refresh_many(db, [row])
    assert [p["kind"] for p in pushes] == ["failed"]


async def test_a_retranslation_gets_its_own_wording(viewer, db, fake_omnisub, pushes):
    row, _ = await subtitles.submit(db, viewer, SEVERANCE, 1, [2], retranslate=True)
    fake_omnisub["status"] = {**CREATED, "status": "completed", "episodes": [_episode(2, "completed")]}
    await subtitles.refresh_many(db, [row])
    assert [(p["kind"], p["scope"]) for p in pushes] == [("redo", " (S01E02)")]


async def test_a_whole_show_notifies_once_when_every_season_is_done(viewer, db, fake_omnisub, pushes):
    rows, _ = await subtitles.submit_show(db, viewer, SEVERANCE)
    assert len(rows) == 2

    fake_omnisub["status"] = {**CREATED, "status": "completed", "episodes": [_episode(2, "completed")]}
    await subtitles.refresh_many(db, [rows[0]])
    assert pushes == [], "season 3 is still going"

    fake_omnisub["status"] = {**CREATED, "status": "partial",
                              "episodes": [_episode(1, "completed"), _episode(2, "unavailable")]}
    await subtitles.refresh_many(db, [rows[1]])
    [push_] = pushes
    assert (push_["kind"], push_["scope"], push_["done"], push_["total"]) == ("partial", " (όλη η σειρά)", 2, 3)


async def test_quota_pause_sends_at_most_one_progress_push_a_day(viewer, db, fake_omnisub, pushes):
    row, _ = await subtitles.submit(db, viewer, SEVERANCE, 1, [2, 3])
    fake_omnisub["status"] = {**CREATED, "throughput": {"reason": "quota", "paused_until": None},
                              "episodes": [_episode(2, "completed"), _episode(3, "queued")]}
    await subtitles.refresh_many(db, [row])
    await subtitles.refresh_many(db, [row])
    assert [(p["kind"], p["done"], p["total"]) for p in pushes] == [("progress", 1, 2)]


# --------------------------------------------------------------------------
# The in-app badge
# --------------------------------------------------------------------------

def test_finished_requests_count_until_the_page_is_opened(as_viewer, viewer, db, fake_omnisub):
    created = as_viewer.post("/api/subtitles/request", json=BODY)
    assert created.status_code == 200
    assert as_viewer.get("/api/subtitles/unseen").json() == {"unseen": 0}, "still in progress"

    row = db.exec(select(SubtitleRequest)).one()
    row.status = "completed"
    db.add(row)
    db.commit()
    assert as_viewer.get("/api/subtitles/unseen").json() == {"unseen": 1}

    mine = as_viewer.get("/api/subtitles/me").json()
    assert mine["requests"][0]["unseen"] is True
    assert as_viewer.get("/api/subtitles/unseen").json() == {"unseen": 0}


def test_new_columns_are_added_to_an_old_table(tmp_path, monkeypatch):
    """A database from before this change gains the new columns on start."""
    import sqlite3

    from sqlmodel import SQLModel, create_engine

    from app import db as db_module

    path = tmp_path / "old.db"
    conn = sqlite3.connect(path)
    conn.execute("CREATE TABLE subtitle_requests (id INTEGER PRIMARY KEY, user_id INTEGER, omnisub_id TEXT,"
                 " media_type TEXT, title TEXT, language TEXT, status TEXT, created_at TEXT, updated_at TEXT)")
    conn.commit()
    conn.close()

    old = create_engine(f"sqlite:///{path}")
    monkeypatch.setattr(db_module, "engine", old)
    SQLModel.metadata.create_all(old)
    db_module._add_missing_columns()
    db_module._add_missing_columns()  # idempotent

    conn = sqlite3.connect(path)
    columns = {r[1]: r for r in conn.execute("PRAGMA table_info(subtitle_requests)")}
    conn.close()
    assert {"retranslate", "batch_id", "throughput_json", "seen_at", "last_progress_push_at"} <= set(columns)
    assert columns["retranslate"][4] == "0"  # default


# --------------------------------------------------------------------------
# Polling and the Plex refresh
# --------------------------------------------------------------------------

async def test_poll_refreshes_plex_once_per_finished_episode(viewer, db, fake_omnisub, fake_plex):
    row, _ = await subtitles.submit(db, viewer, SEVERANCE, 1, [2, 3])
    assert row.plex_rating_key == "show-rk"

    fake_omnisub["status"] = {**CREATED, "episodes": [_episode(2, "completed"), _episode(3, "translating")]}
    await subtitles.refresh_many(db, [row])
    await subtitles.refresh_many(db, [row])  # nothing new finished
    assert fake_plex == ["ep-1-2"]
    assert row.status == "in_progress"

    fake_omnisub["status"] = {**CREATED, "status": "completed",
                              "episodes": [_episode(2, "completed"), _episode(3, "completed")]}
    checked = await subtitles.poll_once()

    assert checked == 1
    assert fake_plex == ["ep-1-2", "ep-1-3"]
    db.refresh(row)
    assert row.status == "completed" and row.completed_at is not None
    assert await subtitles.poll_once() == 0, "finished requests are no longer polled"


async def test_a_request_omnisub_forgot_stops_being_in_progress(viewer, db, fake_omnisub, monkeypatch):
    row, _ = await subtitles.submit(db, viewer, SEVERANCE, 1, [2])

    async def gone(request_id):
        raise OmnisubError("http_404", "Unknown request id.", status_code=404)

    monkeypatch.setattr(omnisub, "get_request", gone)
    await subtitles.refresh_many(db, [row])
    assert row.status == "failed"


# --------------------------------------------------------------------------
# REST
# --------------------------------------------------------------------------

BODY = {"media_type": "show", "title": "Severance", "year": 2022, "tvdb_id": 371980,
        "season": 1, "episodes": [2, 3]}


def test_manual_request_and_listing(as_viewer, fake_omnisub):
    created = as_viewer.post("/api/subtitles/request", json=BODY)
    assert created.status_code == 200, created.text
    assert created.json()["ok"] is True
    assert created.json()["request"]["total"] == 2

    mine = as_viewer.get("/api/subtitles/me").json()
    assert mine["configured"] is True
    assert "quota" not in mine
    assert [r["title"] for r in mine["requests"]] == ["Severance"]


def test_manual_whole_show_is_one_item(as_viewer, fake_omnisub):
    created = as_viewer.post("/api/subtitles/request", json={**BODY, "season": None, "episodes": None})
    assert created.status_code == 200, created.text
    item = created.json()["request"]
    assert item["whole_show"] is True and item["seasons"] == [2, 3]

    mine = as_viewer.get("/api/subtitles/me").json()["requests"]
    assert len(mine) == 1 and mine[0]["whole_show"] is True


def test_manual_retranslation(as_viewer, fake_omnisub):
    created = as_viewer.post("/api/subtitles/request", json={**BODY, "retranslate": True})
    assert created.status_code == 200
    assert created.json()["request"]["retranslate"] is True
    assert _requests(fake_omnisub)[0]["retranslate"] is True


def test_manual_request_validation(as_viewer, fake_omnisub):
    no_id = {**BODY, "tvdb_id": None}
    assert as_viewer.post("/api/subtitles/request", json=no_id).status_code == 422
    movie_without_id = {"media_type": "movie", "title": "Arrival"}
    assert as_viewer.post("/api/subtitles/request", json=movie_without_id).status_code == 422


def test_omnisub_errors_map_to_http_status(as_viewer, fake_omnisub, monkeypatch):
    async def refuse(query):
        raise OmnisubError("not_in_library", "not here", status_code=404)

    monkeypatch.setattr(omnisub, "request_subtitles", refuse)
    response = as_viewer.post("/api/subtitles/request", json=BODY)
    assert response.status_code == 422
    assert response.json()["detail"]["code"] == "not_in_library"


def test_raw_errors_reach_the_owner_but_not_viewers(as_viewer, fake_omnisub):
    raw = "Media file is not reachable: \\\\Morpiceserver\\d\\Shows\\x.mkv"
    fake_omnisub["lookup"] = {**LOOKUP, "episodes": [
        _episode(1, "unavailable", detail="image_subtitles_only"),
        _episode(2, "failed", detail=raw),
    ]}
    rows = as_viewer.post("/api/subtitles/lookup", json=BODY).json()["episodes"]
    assert rows[0]["detail"] == "image_subtitles_only"
    assert rows[1]["detail"] is None
    assert subtitles.safe_detail(raw, admin=True) == raw


def test_subtitle_endpoints_need_a_session(client):
    assert client.get("/api/subtitles/me").status_code == 401
    assert client.post("/api/subtitles/request", json=BODY).status_code == 401


# --------------------------------------------------------------------------
# The Omnisub client
# --------------------------------------------------------------------------

@pytest.fixture
def transport(monkeypatch):
    """Route the Omnisub client through an in-process handler."""
    state = {"handler": None, "calls": 0}
    monkeypatch.setattr(omnisub, "base_url", "http://omnisub:8000")
    monkeypatch.setattr(omnisub, "api_key", "secret-key")
    monkeypatch.setattr(omnisub_module.asyncio, "sleep", _no_sleep)

    def handle(request: httpx.Request) -> httpx.Response:
        state["calls"] += 1
        return state["handler"](request)

    client = httpx.AsyncClient(transport=httpx.MockTransport(handle))

    async def get_client():
        return client

    monkeypatch.setattr(omnisub_module, "get_http_client", get_client)
    return state


async def _no_sleep(_seconds):
    return None


async def test_client_sends_the_key_and_returns_codes(transport):
    seen = {}

    def handler(request):
        seen["key"] = request.headers.get("X-Api-Key")
        seen["body"] = json.loads(request.content)
        return httpx.Response(404, json={"detail": "Not in Sonarr.", "code": "not_in_library"})

    transport["handler"] = handler
    with pytest.raises(OmnisubError) as exc:
        await omnisub.lookup({"media_type": "series", "tvdb_id": 1})

    assert seen["key"] == "secret-key"
    assert seen["body"]["language"] == "el"
    assert (exc.value.code, exc.value.status_code, exc.value.detail) == ("not_in_library", 404, "Not in Sonarr.")


async def test_client_reports_a_bad_key_as_unauthorized(transport):
    transport["handler"] = lambda request: httpx.Response(401, json={"detail": "Unauthorized"})
    with pytest.raises(OmnisubError) as exc:
        await omnisub.capabilities()
    assert exc.value.code == "unauthorized"


async def test_client_retries_only_when_nothing_was_sent(transport):
    def refuse_connection(request):
        raise httpx.ConnectError("refused", request=request)

    transport["handler"] = refuse_connection
    with pytest.raises(OmnisubError):
        await omnisub.request_subtitles({"media_type": "movie", "tmdb_id": 1})
    assert transport["calls"] == 3

    def time_out(request):
        raise httpx.ReadTimeout("slow", request=request)

    transport["calls"] = 0
    transport["handler"] = time_out
    with pytest.raises(OmnisubError) as exc:
        await omnisub.request_subtitles({"media_type": "movie", "tmdb_id": 1})
    # The server may have filed it; a retry could file it twice.
    assert transport["calls"] == 1
    assert exc.value.code == "unreachable"


async def test_client_reports_403_and_strips_whitespace(transport, monkeypatch):
    monkeypatch.setattr(omnisub, "base_url", " http://omnisub:8000/ ")
    monkeypatch.setattr(omnisub, "api_key", " secret-key \n")
    seen = {}

    def handler(request):
        seen["key"] = request.headers.get("X-Api-Key")
        seen["url"] = str(request.url)
        return httpx.Response(403, json={"detail": "Forbidden"})

    transport["handler"] = handler
    with pytest.raises(OmnisubError) as exc:
        await omnisub.capabilities()
    assert seen["key"] == "secret-key"
    assert seen["url"] == "http://omnisub:8000/api/on-demand/status"
    assert exc.value.code == "unauthorized"


async def test_find_library_titles_strips_year_and_falls_back_to_library(monkeypatch):
    from app.integrations.arr import radarr, sonarr

    seen_lookup_queries = []
    seen_external_ids = []

    async def fake_radarr_lookup(query):
        seen_lookup_queries.append(query)
        return [
            {
                "title": "Interstellar",
                "year": 2014,
                "tmdbId": 157336,
                "images": [{"coverType": "poster", "remoteUrl": "https://img/interstellar.jpg"}],
            }
        ]

    async def fake_radarr_get_by_external_id(ext_id):
        seen_external_ids.append(ext_id)
        raise AssertionError("get_by_external_id must not be called")

    async def fake_radarr_library():
        return [
            {
                "title": "Interstellar: Nolan Odyssey",
                "year": 2015,
                "tmdbId": 999999,
                "hasFile": True,
                "images": [{"coverType": "poster", "remoteUrl": "https://img/other.jpg"}],
            },
            {
                "title": "Interstellar",
                "year": 2014,
                "tmdbId": 157336,
                "hasFile": True,
                "images": [{"coverType": "poster", "remoteUrl": "https://img/interstellar.jpg"}],
            },
        ]

    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: False))
    monkeypatch.setattr(radarr, "lookup", fake_radarr_lookup)
    monkeypatch.setattr(radarr, "get_by_external_id", fake_radarr_get_by_external_id)
    monkeypatch.setattr(radarr, "get_library_movies", fake_radarr_library)

    # Local-first hit: year is stripped, exact match sorts first, and zero external calls run.
    matches = await subtitles.find_library_titles("Interstellar (2014)", media_type="movie")
    assert seen_lookup_queries == []
    assert seen_external_ids == []
    assert matches
    assert matches[0]["title"] == "Interstellar"
    assert matches[0]["tmdb_id"] == 157336
    assert matches[0]["poster"] == "https://img/interstellar.jpg"

    # External fallback: localized query misses local fields, strips year, calls lookup once,
    # and resolves tmdbId from the in-memory local library with zero get_by_external_id calls.
    fallback_matches = await subtitles.find_library_titles("Διαστρικό (2014)", media_type="movie")
    assert seen_lookup_queries == ["Διαστρικό"]
    assert seen_external_ids == []
    assert len(fallback_matches) == 1
    assert fallback_matches[0]["title"] == "Interstellar"
    assert fallback_matches[0]["tmdb_id"] == 157336


async def test_local_library_search_matches_original_and_alternate_titles_without_lookup(monkeypatch):
    from app.integrations.arr import radarr, sonarr

    async def fail_lookup(query):
        raise AssertionError(f"lookup should not be called for local hit: {query}")

    async def fail_get_by_id(ext_id):
        raise AssertionError(f"get_by_external_id should not be called: {ext_id}")

    async def fake_movies():
        return [
            {
                "title": "Spirited Away",
                "originalTitle": "千と千尋の神隠し",
                "alternateTitles": [
                    {"title": "Ταξίδι στη Χώρα των Θαυμάτων"},
                    "Sen to Chihiro",
                ],
                "year": 2001,
                "tmdbId": 129,
                "hasFile": True,
            }
        ]

    async def fake_series():
        return [
            {
                "title": "Money Heist",
                "originalTitle": "La Casa de Papel",
                "alternateTitles": [{"title": "Η Τέλεια Ληστεία"}],
                "year": 2017,
                "tvdbId": 327417,
                "statistics": {"episodeFileCount": 41},
                "seasons": [
                    {"seasonNumber": 1, "statistics": {"episodeFileCount": 13, "totalEpisodeCount": 13}}
                ],
            }
        ]

    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: True))
    monkeypatch.setattr(radarr, "get_library_movies", fake_movies)
    monkeypatch.setattr(sonarr, "get_library_series", fake_series)
    monkeypatch.setattr(radarr, "lookup", fail_lookup)
    monkeypatch.setattr(sonarr, "lookup", fail_lookup)
    monkeypatch.setattr(radarr, "get_by_external_id", fail_get_by_id)
    monkeypatch.setattr(sonarr, "get_by_external_id", fail_get_by_id)

    greek_movie = await subtitles.find_library_titles("Ταξιδι στη Χωρα των Θαυματων")
    assert len(greek_movie) == 1
    assert greek_movie[0]["tmdb_id"] == 129

    alt_str_movie = await subtitles.find_library_titles("Sen to Chihiro", media_type="movie")
    assert len(alt_str_movie) == 1
    assert alt_str_movie[0]["tmdb_id"] == 129

    orig_show = await subtitles.find_library_titles("La Casa de Papel")
    assert len(orig_show) == 1
    assert orig_show[0]["tvdb_id"] == 327417

    greek_show = await subtitles.find_library_titles("Η Τέλεια Ληστεία", media_type="show")
    assert len(greek_show) == 1
    assert greek_show[0]["tvdb_id"] == 327417


async def test_local_library_search_prioritizes_downloaded_exact_match_before_limit(monkeypatch):
    from app.integrations.arr import radarr, sonarr

    async def fail_lookup(query):
        raise AssertionError(f"lookup should not be called: {query}")

    async def fail_get_by_id(ext_id):
        raise AssertionError(f"get_by_external_id should not be called: {ext_id}")

    async def fake_movies():
        return [
            {"title": "Dune", "year": 2021, "tmdbId": 1, "hasFile": False},
            {"title": "Dune: Part Two", "year": 2024, "tmdbId": 2, "hasFile": True},
            {"title": "Dune", "year": 1984, "tmdbId": 3, "hasFile": True},
            {"title": "Dune", "year": 2021, "tmdbId": 438631, "hasFile": True},
        ]

    async def fake_series():
        return [
            {"title": "Dark", "year": 2017, "tvdbId": 10, "statistics": {"episodeFileCount": 0}},
            {"title": "Dark Matter", "year": 2024, "tvdbId": 20, "statistics": {"episodeFileCount": 9}},
            {"title": "Dark", "year": 2017, "tvdbId": 334824, "statistics": {"episodeFileCount": 26}},
        ]

    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: True))
    monkeypatch.setattr(radarr, "get_library_movies", fake_movies)
    monkeypatch.setattr(sonarr, "get_library_series", fake_series)
    monkeypatch.setattr(radarr, "lookup", fail_lookup)
    monkeypatch.setattr(sonarr, "lookup", fail_lookup)
    monkeypatch.setattr(radarr, "get_by_external_id", fail_get_by_id)
    monkeypatch.setattr(sonarr, "get_by_external_id", fail_get_by_id)

    movie_result = await subtitles.find_library_titles_with_status("Dune", media_type="movie", year=2021, limit=1)
    assert len(movie_result.items) == 1
    assert movie_result.items[0]["tmdb_id"] == 438631
    assert movie_result.items[0]["year"] == 2021

    show_result = await subtitles.find_library_titles_with_status("Dark", media_type="show", limit=1)
    assert len(show_result.items) == 1
    assert show_result.items[0]["tvdb_id"] == 334824


def test_subtitles_recent_coalesces_arr_http_calls_on_cold_and_warm_cache(as_viewer, monkeypatch):
    from app.integrations.arr import radarr, sonarr
    from app.integrations.tautulli import tautulli

    radarr.get_library_movies.cache_clear()
    sonarr.get_library_series.cache_clear()
    radarr.lookup.cache_clear()
    sonarr.lookup.cache_clear()
    radarr.get_by_external_id.cache_clear()
    sonarr.get_by_external_id.cache_clear()

    monkeypatch.setattr(type(omnisub), "configured", property(lambda self: True))
    monkeypatch.setattr(type(tautulli), "configured", property(lambda self: True))
    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: True))

    history_rows = [
        {"media_type": "movie", "title": "Dune", "year": 2021},
        {"media_type": "movie", "title": "Interstellar", "year": 2014},
        {"media_type": "movie", "title": "Arrival", "year": 2016},
        {"media_type": "episode", "grandparent_title": "Severance", "year": 2022},
        {"media_type": "episode", "grandparent_title": "Dark", "year": 2017},
        {"media_type": "episode", "grandparent_title": "Andor", "year": 2022},
    ]

    async def fake_history(_user_id, length=15):
        return history_rows

    monkeypatch.setattr(tautulli, "get_user_history", fake_history)

    radarr_calls = []
    sonarr_calls = []

    async def fake_radarr_get(path, params=None):
        radarr_calls.append((path, params))
        await asyncio.sleep(0)
        assert path == "/api/v3/movie" and not params
        return [
            {"title": "Dune", "year": 2021, "tmdbId": 438631, "hasFile": True},
            {"title": "Interstellar", "year": 2014, "tmdbId": 157336, "hasFile": True},
            {"title": "Arrival", "year": 2016, "tmdbId": 329865, "hasFile": True},
        ]

    async def fake_sonarr_get(path, params=None):
        sonarr_calls.append((path, params))
        await asyncio.sleep(0)
        assert path == "/api/v3/series" and not params
        return [
            {"title": "Severance", "year": 2022, "tvdbId": 371980, "statistics": {"episodeFileCount": 12}},
            {"title": "Dark", "year": 2017, "tvdbId": 334824, "statistics": {"episodeFileCount": 26}},
            {"title": "Andor", "year": 2022, "tvdbId": 393189, "statistics": {"episodeFileCount": 12}},
        ]

    monkeypatch.setattr(radarr, "get", fake_radarr_get)
    monkeypatch.setattr(sonarr, "get", fake_sonarr_get)

    # Cold cache: 6 unique watched titles coalesce to 1 Radarr + 1 Sonarr HTTP call (2 total).
    resp_cold = as_viewer.get("/api/subtitles/recent")
    assert resp_cold.status_code == 200
    assert len(resp_cold.json()["items"]) == 6
    assert len(radarr_calls) == 1
    assert len(sonarr_calls) == 1

    # Warm cache: 0 additional Arr HTTP calls.
    resp_warm = as_viewer.get("/api/subtitles/recent")
    assert resp_warm.status_code == 200
    assert len(resp_warm.json()["items"]) == 6
    assert len(radarr_calls) == 1
    assert len(sonarr_calls) == 1


def test_subtitles_search_uses_local_cache_with_at_most_two_cold_calls(as_viewer, monkeypatch):
    from app.integrations.arr import radarr, sonarr

    radarr.get_library_movies.cache_clear()
    sonarr.get_library_series.cache_clear()
    radarr.lookup.cache_clear()
    sonarr.lookup.cache_clear()
    radarr.get_by_external_id.cache_clear()
    sonarr.get_by_external_id.cache_clear()

    monkeypatch.setattr(type(omnisub), "configured", property(lambda self: True))
    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: True))

    radarr_calls = []
    sonarr_calls = []

    async def fake_radarr_get(path, params=None):
        radarr_calls.append((path, params))
        assert path == "/api/v3/movie" and not params
        return [{"title": "Interstellar", "year": 2014, "tmdbId": 157336, "hasFile": True}]

    async def fake_sonarr_get(path, params=None):
        sonarr_calls.append((path, params))
        assert path == "/api/v3/series" and not params
        return [
            {"title": "Severance", "year": 2022, "tvdbId": 371980, "statistics": {"episodeFileCount": 12}}
        ]

    monkeypatch.setattr(radarr, "get", fake_radarr_get)
    monkeypatch.setattr(sonarr, "get", fake_sonarr_get)

    # Cold cache without media_type: hits Radarr locally and does NOT call Sonarr /lookup.
    resp_cold = as_viewer.post("/api/subtitles/search", json={"query": "Interstellar"})
    assert resp_cold.status_code == 200
    assert [c["title"] for c in resp_cold.json()["candidates"]] == ["Interstellar"]
    assert len(radarr_calls) == 1
    assert len(sonarr_calls) == 1

    # Warm cache search for a different title: 0 additional Arr HTTP calls.
    resp_warm = as_viewer.post("/api/subtitles/search", json={"query": "Severance"})
    assert resp_warm.status_code == 200
    assert [c["title"] for c in resp_warm.json()["candidates"]] == ["Severance"]
    assert len(radarr_calls) == 1
    assert len(sonarr_calls) == 1


async def test_assistant_subtitle_tools_use_at_most_two_local_arr_calls(db, viewer, monkeypatch):
    from app.agent.handlers import prepare_fix_subtitle_timing, prepare_request_subtitles
    from app.integrations.arr import radarr, sonarr

    monkeypatch.setattr(type(omnisub), "configured", property(lambda self: True))
    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: True))

    calls = []

    async def fake_radarr_get(path, params=None):
        calls.append(("radarr", path, params))
        assert path == "/api/v3/movie" and not params
        return [{"title": "Interstellar", "year": 2014, "tmdbId": 157336, "hasFile": True}]

    async def fake_sonarr_get(path, params=None):
        calls.append(("sonarr", path, params))
        assert path == "/api/v3/series" and not params
        return [
            {"title": "Severance", "year": 2022, "tvdbId": 371980, "statistics": {"episodeFileCount": 12}}
        ]

    monkeypatch.setattr(radarr, "get", fake_radarr_get)
    monkeypatch.setattr(sonarr, "get", fake_sonarr_get)
    monkeypatch.setattr(
        omnisub,
        "lookup",
        lambda _body: _async_val(
            {
                "episodes": [
                    {
                        "episode_name": "Interstellar",
                        "state": "available",
                        "detail": "Interstellar.el.srt",
                    }
                ],
                "summary": {"available": 1, "requestable": 0, "unavailable": 0},
            }
        ),
    )

    ctx = ToolContext(session=db, user=viewer, conversation_id=None)

    for action in (
        lambda: check_subtitles(ctx, title="Interstellar"),
        lambda: prepare_request_subtitles(ctx, title="Interstellar", retranslate=True),
        lambda: prepare_fix_subtitle_timing(
            ctx, title="Interstellar", direction="early", amount_ms=500
        ),
    ):
        radarr.get_library_movies.cache_clear()
        sonarr.get_library_series.cache_clear()
        calls.clear()
        result = await action()
        assert "error" not in result
        assert len(calls) == 2
        assert all(path in ("/api/v3/movie", "/api/v3/series") and not params for _, path, params in calls)


async def test_check_subtitles_movie_clamps_season_and_avoids_check_media_loop(
    db, viewer, monkeypatch
):
    from app.integrations.arr import radarr

    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(omnisub), "configured", property(lambda self: True))
    movie_rec = [
        {
            "title": "Interstellar",
            "year": 2014,
            "tmdbId": 157336,
            "hasFile": True,
            "images": [{"coverType": "poster", "remoteUrl": "https://img/interstellar.jpg"}],
        }
    ]
    monkeypatch.setattr(radarr, "lookup", lambda q: _async_val(movie_rec))
    monkeypatch.setattr(radarr, "get_library_movies", lambda: _async_val(movie_rec))

    seen_bodies = []

    async def fake_lookup_requestable(body):
        seen_bodies.append(body)
        return {
            "episodes": [{"episode_name": "Interstellar", "state": "requestable", "source": "embedded"}],
            "summary": {"available": 0, "requestable": 1, "unavailable": 0},
        }

    monkeypatch.setattr(omnisub, "lookup", fake_lookup_requestable)
    ctx = ToolContext(session=db, user=viewer, conversation_id=None)
    result = await check_subtitles(ctx, title="Interstellar", media_type="movie", season=1, episode=2)
    assert result["found"] is True
    assert result["media_type"] == "movie"
    assert seen_bodies[-1]["season"] is None
    assert seen_bodies[-1]["episodes"] is None
    # Requestable items must not prompt search_guides calls.
    assert "search_guides" not in result.get("note", "")

    async def fake_lookup_not_in_lib(_body):
        raise OmnisubError("not_in_library", "Not in Radarr.", status_code=404)

    monkeypatch.setattr(omnisub, "lookup", fake_lookup_not_in_lib)
    err_result = await check_subtitles(ctx, title="Interstellar", media_type="movie")
    assert err_result["found"] is False
    assert "Do NOT call check_subtitles, check_media" in err_result["note"]


async def test_local_library_index_matching_ranking_and_fallback(monkeypatch):
    from app.integrations.arr import radarr

    movies = [
        {"title": "Dune", "year": 1984, "tmdbId": 841, "hasFile": True},
        {"title": "Dune", "year": 2021, "tmdbId": 438631, "hasFile": True},
        {
            "title": "Dune: Part Two",
            "originalTitle": "Dune: Part Two",
            "alternateTitles": [{"title": "Ντιουν: Μέρος Δεύτερο"}],
            "year": 2024,
            "tmdbId": 693134,
            "hasFile": True,
        },
        {
            "title": "Spirited Away",
            "originalTitle": "千と千尋の神隠し",
            "alternateTitles": [{"title": "Ταξίδι στη Χώρα των Θαυμάτων"}, "Sen to Chihiro"],
            "year": 2001,
            "tmdbId": 129,
            "hasFile": True,
        },
        {"title": "Unreleased Film", "year": 2025, "tmdbId": 9999, "hasFile": False},
    ]

    async def fake_movies():
        return movies

    seen_lookup: list[str] = []

    async def fake_lookup(query: str):
        seen_lookup.append(query)
        return [
            {"title": "Unreleased Film", "year": 2025, "tmdbId": 9999},
            {"title": "Spirited Away", "year": 2001, "tmdbId": 129},
        ]

    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(radarr, "get_library_movies", fake_movies)
    monkeypatch.setattr(radarr, "lookup", fake_lookup)

    # Exact primary match with year tie-breaking and custom build callable
    built_ids: list[int] = []

    def custom_build(candidate: dict, library: dict) -> dict:
        built_ids.append(library["tmdbId"])
        return {**subtitles._movie_item(candidate, library), "custom": True}

    matches, downloaded_by_id = await subtitles._local_library_search(
        radarr, "tmdbId", custom_build, "Dune", limit=1, year=2021
    )
    assert len(matches) == 1
    assert matches[0]["tmdb_id"] == 438631
    assert matches[0]["custom"] is True
    assert built_ids == [438631]
    assert 9999 not in downloaded_by_id
    assert set(downloaded_by_id) == {841, 438631, 693134, 129}

    # Exact Greek unaccented alias match (rank 1)
    alias_matches, _ = await subtitles._local_library_search(
        radarr, "tmdbId", subtitles._movie_item, "Ταξιδι στη Χωρα των Θαυματων", limit=2
    )
    assert [m["tmdb_id"] for m in alias_matches] == [129]

    # Partial substring match (rank 2, bidirectional)
    partial_matches, _ = await subtitles._local_library_search(
        radarr, "tmdbId", subtitles._movie_item, "Part Two", limit=2
    )
    assert [m["tmdb_id"] for m in partial_matches] == [693134]

    # External fallback resolves downloaded record via downloaded_by_id and ignores undownloaded
    fallback_matches = await subtitles._external_library_fallback(
        radarr, "tmdbId", subtitles._movie_item, "Chihiro's Journey", limit=2, downloaded_by_id=downloaded_by_id
    )
    assert seen_lookup == ["Chihiro's Journey"]
    assert [m["tmdb_id"] for m in fallback_matches] == [129]


async def test_local_library_index_rebuilds_only_when_list_identity_changes(monkeypatch):
    from app.integrations.arr import radarr, sonarr

    movie_snapshot_1 = [
        {"title": "Arrival", "year": 2016, "tmdbId": 329865, "hasFile": True},
    ]
    show_snapshot_1 = [
        {
            "title": "Severance",
            "year": 2022,
            "tvdbId": 371980,
            "statistics": {"episodeFileCount": 19},
            "seasons": [],
        },
    ]
    current_movies = movie_snapshot_1
    current_shows = show_snapshot_1

    async def fake_movies():
        return current_movies

    async def fake_shows():
        return current_shows

    async def no_lookup(_q):
        return []

    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: True))
    monkeypatch.setattr(radarr, "get_library_movies", fake_movies)
    monkeypatch.setattr(sonarr, "get_library_series", fake_shows)
    monkeypatch.setattr(radarr, "lookup", no_lookup)
    monkeypatch.setattr(sonarr, "lookup", no_lookup)

    build_calls: list[str] = []
    orig_build_index = subtitles._build_local_library_index

    def spy_build_index(id_field: str, rows: list[dict]):
        build_calls.append(id_field)
        return orig_build_index(id_field, rows)

    monkeypatch.setattr(subtitles, "_build_local_library_index", spy_build_index)

    # First search builds each index once; subsequent searches reuse the cached indexes.
    r1 = await subtitles.find_library_titles("Arrival")
    r2 = await subtitles.find_library_titles("Severance")
    r3 = await subtitles.find_library_titles("Arrival", media_type="movie")
    assert [i["tmdb_id"] for i in r1] == [329865]
    assert [i["tvdb_id"] for i in r2] == [371980]
    assert [i["tmdb_id"] for i in r3] == [329865]
    assert build_calls == ["tmdbId", "tvdbId"]

    # Returning a new list instance (as happens after TTL_QUERY expiry or cache clear) rebuilds automatically.
    current_movies = [
        {"title": "Interstellar", "year": 2014, "tmdbId": 157336, "hasFile": True},
    ]
    r4 = await subtitles.find_library_titles("Interstellar", media_type="movie")
    r5 = await subtitles.find_library_titles("Arrival", media_type="movie")
    assert [i["tmdb_id"] for i in r4] == [157336]
    assert r5 == []
    assert build_calls == ["tmdbId", "tvdbId", "tmdbId"]


async def test_local_library_search_skips_redundant_normalization_and_item_builds(monkeypatch):
    from app.integrations.arr import radarr, sonarr

    movies = [
        {
            "title": f"Filler Movie {i}",
            "originalTitle": f"Original Filler {i}",
            "alternateTitles": [{"title": f"Ταινία {i}"}],
            "year": 2000 + (i % 20),
            "tmdbId": 1000 + i,
            "hasFile": True,
        }
        for i in range(50)
    ]
    movies.append(
        {
            "title": "Dune",
            "originalTitle": "Dune",
            "alternateTitles": [{"title": "Ντιουν"}],
            "year": 2021,
            "tmdbId": 438631,
            "hasFile": True,
        }
    )
    shows = [
        {
            "title": f"Filler Show {i}",
            "originalTitle": f"Original Show {i}",
            "alternateTitles": [{"title": f"Σειρά {i}"}],
            "year": 2010 + (i % 15),
            "tvdbId": 2000 + i,
            "statistics": {"episodeFileCount": 10},
            "seasons": [
                {"seasonNumber": 1, "statistics": {"episodeFileCount": 10, "totalEpisodeCount": 10}}
            ],
        }
        for i in range(30)
    ]
    shows.append(
        {
            "title": "Dark",
            "originalTitle": "Dark",
            "alternateTitles": [{"title": "Σκοτάδι"}],
            "year": 2017,
            "tvdbId": 334824,
            "statistics": {"episodeFileCount": 26},
            "seasons": [
                {"seasonNumber": 1, "statistics": {"episodeFileCount": 10, "totalEpisodeCount": 10}}
            ],
        }
    )

    async def fake_movies():
        return movies

    async def fake_shows():
        return shows

    async def no_lookup(_q):
        return []

    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: True))
    monkeypatch.setattr(radarr, "get_library_movies", fake_movies)
    monkeypatch.setattr(sonarr, "get_library_series", fake_shows)
    monkeypatch.setattr(radarr, "lookup", no_lookup)
    monkeypatch.setattr(sonarr, "lookup", no_lookup)

    # Warm up both cached indexes
    warm = await subtitles.find_library_titles_with_status("Dune", limit=1)
    assert len(warm.items) == 1

    orig_normalise = subtitles._normalise
    orig_movie_item = subtitles._movie_item
    orig_show_item = subtitles._show_item
    counts = {"normalise": 0, "movie_item": 0, "show_item": 0}

    def counted_normalise(value):
        counts["normalise"] += 1
        return orig_normalise(value)

    def counted_movie_item(candidate, library):
        counts["movie_item"] += 1
        return orig_movie_item(candidate, library)

    def counted_show_item(candidate, library):
        counts["show_item"] += 1
        return orig_show_item(candidate, library)

    monkeypatch.setattr(subtitles, "_normalise", counted_normalise)
    monkeypatch.setattr(subtitles, "_movie_item", counted_movie_item)
    monkeypatch.setattr(subtitles, "_show_item", counted_show_item)

    # Exact primary movie search with limit=1
    res_movie = await subtitles.find_library_titles_with_status("Dune", media_type="movie", limit=1)
    assert [i["tmdb_id"] for i in res_movie.items] == [438631]
    assert counts["movie_item"] == 1
    assert counts["show_item"] == 0
    # _normalise runs once in _local_library_search + once for wanted_norm + once for the 1 result item
    assert counts["normalise"] <= 4

    # Exact Greek alias show search with limit=1
    counts["normalise"] = counts["movie_item"] = counts["show_item"] = 0
    res_show = await subtitles.find_library_titles_with_status("Σκοταδι", media_type="show", limit=1)
    assert [i["tvdb_id"] for i in res_show.items] == [334824]
    assert counts["movie_item"] == 0
    assert counts["show_item"] == 1
    assert counts["normalise"] <= 4

    # Partial substring search builds at most `limit` items and does not re-normalize records
    counts["normalise"] = counts["movie_item"] = counts["show_item"] = 0
    res_partial = await subtitles.find_library_titles_with_status("Filler Movie", media_type="movie", limit=3)
    assert len(res_partial.items) == 3
    assert counts["movie_item"] == 3
    assert counts["show_item"] == 0
    assert counts["normalise"] <= 6


async def _async_val(val):
    return val

