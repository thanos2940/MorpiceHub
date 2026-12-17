"""Extended tests for MorpiceHub subtitle initiation, statuses, cancellation,
notifications, Discord escalation, and preloaded Chat concierge context.
"""

import json
import sys
import asyncio

import pytest
from sqlmodel import select

if sys.platform == "win32":
    asyncio.set_event_loop_policy(asyncio.WindowsSelectorEventLoopPolicy())

from app import subtitles
from app.agent.gemini import Event, InteractionResult, gemini
from app.integrations.discord import discord
from app.integrations.omnisub import OmnisubError, omnisub
from app.integrations.plex import plex
from app.models import Escalation, Message, MessageRole, Role, SubtitleRequest, User


def _episode(n, state, season=1, **extra):
    return {
        "episode_name": f"S{season:02d}E{n:02d}",
        "season": season,
        "episode": n,
        "title": f"Ep {n}",
        "state": state,
        **extra,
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
    state = {
        "calls": [],
        "overview": OVERVIEW,
        "lookup": {
            "title": "Severance",
            "year": 2022,
            "language": "el",
            "episodes": [_episode(1, "available"), _episode(2, "requestable")],
            "summary": {"available": 1, "requestable": 1},
        },
        "created": {
            "id": "od-1",
            "status": "queued",
            "title": "Severance",
            "year": 2022,
            "language": "el",
            "summary": {"queued": 1},
            "episodes": [_episode(2, "queued")],
            "logs": ["Queued S01E02 for translation"],
        },
        "status": None,
        "caps": {"max_episodes": 30},
        "cancel_result": {"id": "od-1", "status": "cancelled"},
    }
    monkeypatch.setattr(omnisub, "base_url", "http://omnisub:8000")
    monkeypatch.setattr(plex, "base_url", None)

    async def lookup(query):
        state["calls"].append(("lookup", query))
        if query.get("season") is None and query.get("media_type") == "series":
            return state["overview"]
        return state["lookup"]

    async def request_subtitles(query):
        state["calls"].append(("request", query))
        idx = sum(1 for c in state["calls"] if c[0] == "request")
        return {**state["created"], "id": f"od-{idx}"}

    async def get_request(request_id):
        state["calls"].append(("get", request_id))
        return state["status"]

    async def cancel_request(request_id):
        state["calls"].append(("cancel", request_id))
        return state["cancel_result"]

    async def capabilities():
        return state["caps"]

    monkeypatch.setattr(omnisub, "lookup", lookup)
    monkeypatch.setattr(omnisub, "request_subtitles", request_subtitles)
    monkeypatch.setattr(omnisub, "get_request", get_request)
    monkeypatch.setattr(omnisub, "cancel_request", cancel_request)
    monkeypatch.setattr(omnisub, "capabilities", capabilities)
    return state


@pytest.fixture
def pushes(monkeypatch):
    from app import push

    sent: list[dict] = []

    async def notify(user_id, kind, title, scope, request_id, *, done=0, total=0):
        sent.append({
            "user": user_id,
            "kind": kind,
            "title": title,
            "scope": scope,
            "id": request_id,
            "done": done,
            "total": total,
        })

    monkeypatch.setattr(push, "notify_subtitles", notify)
    monkeypatch.setattr(push, "locale_of", lambda user_id: "en")
    return sent


def test_initiation_movie_episode_season_multiseason_and_show(as_viewer, fake_omnisub, db):
    # 1. Movie
    res_movie = as_viewer.post("/api/subtitles/request", json={
        "media_type": "movie",
        "title": "Arrival",
        "year": 2016,
        "tmdb_id": 329865,
    })
    assert res_movie.status_code == 200
    assert res_movie.json()["ok"] is True

    # 2. Specific episode(s)
    res_ep = as_viewer.post("/api/subtitles/request", json={
        "media_type": "show",
        "title": "Severance",
        "year": 2022,
        "tvdb_id": 371980,
        "season": 1,
        "episodes": [2, 3],
    })
    assert res_ep.status_code == 200
    assert res_ep.json()["request"]["season"] == 1

    # 3. Multi-season (seasons=[2, 3])
    res_multi = as_viewer.post("/api/subtitles/request", json={
        "media_type": "show",
        "title": "Severance",
        "year": 2022,
        "tvdb_id": 371980,
        "seasons": [2, 3],
    })
    assert res_multi.status_code == 200
    multi_req = res_multi.json()["request"]
    assert multi_req["whole_show"] is True
    assert multi_req["seasons"] == [2, 3]
    assert multi_req["can_cancel"] is True

    # 4. Whole show (season=None, seasons=None)
    res_show = as_viewer.post("/api/subtitles/request", json={
        "media_type": "show",
        "title": "Severance",
        "year": 2022,
        "tvdb_id": 371980,
    })
    assert res_show.status_code == 200
    assert res_show.json()["request"]["seasons"] == [2, 3]


def test_statuses_errors_and_logs_exposed(as_viewer, fake_omnisub, db, viewer):
    raw_err = "ffmpeg failed on \\\\nas\\media\\Severance\\S02E01.mkv: Invalid data"
    row = SubtitleRequest(
        user_id=viewer.id,
        omnisub_id="od-err",
        media_type="show",
        title="Severance",
        year=2022,
        tvdb_id=371980,
        season=2,
        status="errored",
        error=raw_err,
        logs_json=json.dumps(["[12:00] Probing S02E01", "[12:01] Error: ffmpeg failed"]),
        episodes_json=json.dumps([
            _episode(1, "errored", season=2, error=raw_err),
            _episode(2, "paused", season=2),
            _episode(3, "extracting", season=2),
            _episode(4, "translating", season=2),
            _episode(5, "queued", season=2),
            _episode(6, "cancelled", season=2),
            _episode(7, "complete", season=2),
        ]),
    )
    db.add(row)
    db.commit()
    db.refresh(row)

    detail = as_viewer.get(f"/api/subtitles/{row.id}")
    assert detail.status_code == 200
    req = detail.json()["request"]
    assert req["status"] == "failed"  # errored -> failed rollup
    assert req["omnisub_id"] == "od-err"
    assert "[server-path]" in req["error"]
    assert "\\\\nas" not in req["error"]
    assert req["logs"] == ["[12:00] Probing S02E01", "[12:01] Error: ffmpeg failed"]
    assert req["done"] == 1
    assert req["total"] == 7
    assert req["summary"]["extracting"] == 1
    assert req["summary"]["translating"] == 1
    assert req["summary"]["queued"] == 1
    assert req["summary"]["paused"] == 1
    assert req["summary"]["cancelled"] == 1
    assert req["summary"]["errored"] == 1
    assert req["summary"]["complete"] == 1


async def test_poll_once_notifies_on_completion_and_failure_without_duplicates(
    fake_omnisub, pushes, db, viewer
):
    # 1. Completion push + unseen, no duplicate on second poll
    r_ok = SubtitleRequest(
        user_id=viewer.id,
        omnisub_id="od-ok",
        media_type="movie",
        title="Arrival",
        tmdb_id=329865,
        status="translating",
        episodes_json=json.dumps([{"episode_name": "Arrival", "state": "translating"}]),
    )
    # 2. Failure push + unseen, no duplicate
    r_fail = SubtitleRequest(
        user_id=viewer.id,
        omnisub_id="od-fail",
        media_type="movie",
        title="Dune",
        tmdb_id=438631,
        status="extracting",
        episodes_json=json.dumps([{"episode_name": "Dune", "state": "extracting"}]),
    )
    db.add(r_ok)
    db.add(r_fail)
    db.commit()
    db.refresh(r_ok)
    db.refresh(r_fail)

    async def get_req(omnisub_id):
        if omnisub_id == "od-ok":
            return {
                "id": "od-ok",
                "status": "complete",
                "episodes": [{"episode_name": "Arrival", "state": "complete"}],
                "logs": ["Done"],
            }
        return {
            "id": "od-fail",
            "status": "errored",
            "error": "No English subtitle track found",
            "episodes": [{"episode_name": "Dune", "state": "errored", "error": "No English subtitle track found"}],
            "logs": ["Probe failed"],
        }

    omnisub.get_request = get_req

    checked = await subtitles.poll_once()
    assert checked == 2
    assert len(pushes) == 2
    kinds = {p["title"]: p["kind"] for p in pushes}
    assert kinds == {"Arrival": "completed", "Dune": "failed"}
    assert subtitles.unseen_count(db, viewer) == 2

    # Second poll: neither is active, and even if refresh() is called directly, notified_at prevents duplicate push
    checked2 = await subtitles.poll_once()
    assert checked2 == 0
    db.refresh(r_fail)
    r_fail.status = "translating"
    db.add(r_fail)
    db.commit()
    await subtitles.refresh(db, r_fail)
    assert len(pushes) == 2  # still 2, no duplicate!


def test_cancel_endpoint_permissions_and_batch(as_viewer, fake_omnisub, db, viewer):
    other = User(plex_uuid="other-uuid", plex_user_id="9999", username="other", role=Role.USER)
    db.add(other)
    db.commit()
    db.refresh(other)

    # Create a multi-season batch owned by viewer
    r1 = SubtitleRequest(
        user_id=viewer.id, omnisub_id="od-b1", media_type="show", title="Severance",
        tvdb_id=371980, season=1, status="queued", batch_id="batch-1",
        episodes_json=json.dumps([_episode(1, "queued", season=1)]),
    )
    r2 = SubtitleRequest(
        user_id=viewer.id, omnisub_id="od-b2", media_type="show", title="Severance",
        tvdb_id=371980, season=2, status="translating", batch_id="batch-1",
        episodes_json=json.dumps([_episode(1, "translating", season=2)]),
    )
    r_other = SubtitleRequest(
        user_id=other.id, omnisub_id="od-other", media_type="movie", title="Dune",
        tmdb_id=438631, status="queued",
        episodes_json=json.dumps([{"episode_name": "Dune", "state": "queued"}]),
    )
    db.add_all([r1, r2, r_other])
    db.commit()
    db.refresh(r1)
    db.refresh(r_other)

    # Viewer cannot cancel other's request
    assert as_viewer.post(f"/api/subtitles/{r_other.id}/cancel").status_code == 403

    # Viewer can cancel their own batch
    res = as_viewer.post(f"/api/subtitles/{r1.id}/cancel")
    assert res.status_code == 200
    body = res.json()
    assert body["ok"] is True
    assert body["request"]["status"] == "cancelled"
    assert body["request"]["can_cancel"] is False
    cancel_calls = [c[1] for c in fake_omnisub["calls"] if c[0] == "cancel"]
    assert set(cancel_calls) == {"od-b1", "od-b2"}


def test_admin_can_cancel_any_request(as_owner, fake_omnisub, db, viewer):
    r_user = SubtitleRequest(
        user_id=viewer.id, omnisub_id="od-user", media_type="movie", title="Dune",
        tmdb_id=438631, status="queued",
        episodes_json=json.dumps([{"episode_name": "Dune", "state": "queued"}]),
    )
    db.add(r_user)
    db.commit()
    db.refresh(r_user)

    res_admin = as_owner.post(f"/api/subtitles/{r_user.id}/cancel")
    assert res_admin.status_code == 200
    assert res_admin.json()["request"]["status"] == "cancelled"


def test_escalate_subtitle_request_discord_and_db(as_viewer, db, viewer, monkeypatch):
    sent_discord = []

    async def fake_send(**kwargs):
        sent_discord.append(kwargs)
        return "msg-123"

    monkeypatch.setattr(discord, "webhook_url", "https://discord.com/api/webhooks/test")
    monkeypatch.setattr(discord, "send_escalation", fake_send)

    row = SubtitleRequest(
        user_id=viewer.id,
        omnisub_id="od-esc",
        media_type="show",
        title="Severance",
        year=2022,
        tvdb_id=371980,
        season=2,
        status="failed",
        error="No English subtitle track found",
        logs_json=json.dumps(["Probed S02E01", "No text track found"]),
        episodes_json=json.dumps([_episode(1, "failed", season=2)]),
    )
    db.add(row)
    db.commit()
    db.refresh(row)

    res = as_viewer.post(f"/api/subtitles/{row.id}/escalate", json={
        "message": "Please help, S02E01 failed to translate!",
    })
    assert res.status_code == 200
    data = res.json()
    assert data["ok"] is True
    assert data["delivered"] is True

    assert len(sent_discord) == 1
    ctx = sent_discord[0]["subtitle_context"]
    assert ctx["omnisub_id"] == "od-esc"
    assert ctx["title"] == "Severance"
    assert ctx["status"] == "failed"
    assert ctx["error"] == "No English subtitle track found"
    assert "S02E01 (failed)" in ctx["episodes"]

    esc = db.exec(select(Escalation).where(Escalation.id == data["escalation_id"])).one()
    assert "Severance" in esc.summary
    assert "Please help" in esc.summary


def test_public_config_exposes_discord_configured(client, monkeypatch):
    from app.config import settings

    monkeypatch.setattr(settings, "discord_webhook_url", None)
    res_off = client.get("/api/config")
    assert res_off.status_code == 200
    assert res_off.json()["discord_configured"] is False

    monkeypatch.setattr(settings, "discord_webhook_url", "https://discord.com/api/webhooks/1/tok")
    res_on = client.get("/api/config")
    assert res_on.status_code == 200
    assert res_on.json()["discord_configured"] is True


@pytest.mark.parametrize("locale", ["en", "el"])
def test_escalate_subtitle_request_owner_name_and_discord_states(
    as_viewer, db, viewer, monkeypatch, locale
):
    from app.config import settings
    from app.integrations.base import IntegrationError

    viewer.locale = locale
    db.add(viewer)
    db.commit()
    monkeypatch.setattr(settings, "owner_display_name", "Maria")

    row = SubtitleRequest(
        user_id=viewer.id,
        omnisub_id=f"od-esc-{locale}",
        media_type="movie",
        title="Arrival",
        year=2016,
        tmdb_id=329865,
        status="failed",
        error="No English subtitle track found",
    )
    db.add(row)
    db.commit()
    db.refresh(row)

    # 1. Discord NOT configured -> neutral in-app confirmation with custom owner name, no Discord mention
    monkeypatch.setattr(discord, "webhook_url", None)
    res_unconfigured = as_viewer.post(
        f"/api/subtitles/{row.id}/escalate",
        json={"message": "Need help with Arrival subtitles"},
    )
    assert res_unconfigured.status_code == 200
    body_unconfigured = res_unconfigured.json()
    assert body_unconfigured["ok"] is True
    assert body_unconfigured["delivered"] is False
    assert "Maria" in body_unconfigured["message"]
    assert "Thanos" not in body_unconfigured["message"]
    assert "Discord" not in body_unconfigured["message"]

    # 2. Discord configured and delivery succeeds
    async def fake_send_ok(**_kwargs):
        return "msg-ok"

    monkeypatch.setattr(discord, "webhook_url", "https://discord.com/api/webhooks/test")
    monkeypatch.setattr(discord, "send_escalation", fake_send_ok)
    res_ok = as_viewer.post(
        f"/api/subtitles/{row.id}/escalate",
        json={"message": "Still stuck"},
    )
    assert res_ok.status_code == 200
    body_ok = res_ok.json()
    assert body_ok["delivered"] is True
    assert "Maria" in body_ok["message"]
    assert "Thanos" not in body_ok["message"]
    assert "Discord" in body_ok["message"]

    # 3. Discord configured but delivery fails -> mentions Discord failure with custom owner name
    async def fake_send_fail(**_kwargs):
        raise IntegrationError("discord", "webhook 500")

    monkeypatch.setattr(discord, "send_escalation", fake_send_fail)
    res_fail = as_viewer.post(
        f"/api/subtitles/{row.id}/escalate",
        json={"message": "Retry report"},
    )
    assert res_fail.status_code == 200
    body_fail = res_fail.json()
    assert body_fail["delivered"] is False
    assert "Maria" in body_fail["message"]
    assert "Thanos" not in body_fail["message"]
    assert "Discord" in body_fail["message"]


def test_chat_stream_preloads_subtitle_context(as_viewer, db, viewer, monkeypatch):
    row = SubtitleRequest(
        user_id=viewer.id,
        omnisub_id="od-chat",
        media_type="show",
        title="Severance",
        year=2022,
        tvdb_id=371980,
        season=1,
        status="failed",
        error="No English subtitle track found",
        logs_json=json.dumps(["Line 1", "Line 2"]),
        episodes_json=json.dumps([_episode(3, "failed", season=1)]),
    )
    db.add(row)
    db.commit()
    db.refresh(row)

    captured_inputs = []

    async def fake_stream(*, user_input, system_instruction, tools, previous_interaction_id=None, **_kwargs):
        captured_inputs.append(user_input)
        yield Event(kind="text", text="There is no English subtitle to translate from.")
        yield Event(kind="complete", result=InteractionResult(interaction_id="int-1", text="...", function_calls=[]))

    monkeypatch.setattr(gemini, "stream", fake_stream)

    res = as_viewer.post("/api/chat/stream", json={
        "message": "What went wrong with my subtitles?",
        "subtitle_request_id": row.id,
    })
    assert res.status_code == 200
    assert "Preloaded Subtitle Context" in captured_inputs[0]
    assert "Severance" in captured_inputs[0]
    assert "No English subtitle track found" in captured_inputs[0]

    # Saved user message stays clean without raw context dump
    saved = db.exec(select(Message).where(Message.role == MessageRole.USER)).first()
    assert saved is not None
    assert saved.content == "What went wrong with my subtitles?"
