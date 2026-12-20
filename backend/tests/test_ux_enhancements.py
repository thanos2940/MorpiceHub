"""Tests for the Netflix/Disney+ UX enhancements in MorpiceHub."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

import pytest
import respx
from sqlmodel import Session

from app import push, subtitles
from app.config import settings
from app.integrations.maintainerr import maintainerr
from app.integrations.omnisub import omnisub
from app.integrations.plex import plex
from app.integrations.tautulli import tautulli
from app.models import Escalation, PushSubscription, ReadyWatch, RequestAudit, User, utcnow
from app.security import COOKIE_NAME, issue_session


@respx.mock
def test_leaving_soon_and_rescue_flow(as_viewer, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(maintainerr, "base_url", "http://maintainerr.test:6246")
    monkeypatch.setattr(plex, "base_url", "http://plex.test:32400")
    monkeypatch.setattr(plex, "token", "plex-tok")
    monkeypatch.setattr(settings, "plex_machine_id", "machine123")

    add_date = (datetime.now(UTC) - timedelta(days=10)).isoformat()
    respx.get("http://maintainerr.test:6246/api/collections").respond(
        json=[
            {
                "id": 6,
                "title": "Unpopular Shows",
                "sortTitle": "Διαγράφονται σύντομα",
                "type": 2,
                "isActive": True,
                "deleteAfterDays": 15,
                "media": [
                    {
                        "mediaServerId": "78012",
                        "tmdbId": 221851,
                        "addDate": add_date,
                        "image_path": "/poster.jpg",
                    }
                ],
            }
        ]
    )
    respx.get("http://plex.test:32400/library/metadata/78012").respond(
        json={
            "MediaContainer": {
                "Metadata": [
                    {"ratingKey": "78012", "title": "Pluto", "year": 2023, "type": "show"}
                ]
            }
        }
    )

    resp = as_viewer.get("/api/requests/leaving-soon")
    assert resp.status_code == 200
    body = resp.json()
    assert body["configured"] is True
    assert len(body["items"]) == 1
    item = body["items"][0]
    assert item["title"] == "Pluto"
    assert item["days_left"] == 5
    assert "machine123" in item["plex_url"]
    assert "78012" in item["plex_url"]

    excl_route = respx.post("http://maintainerr.test:6246/api/rules/exclusion").respond(
        status_code=201, json={"ok": True}
    )
    del_route = respx.delete(
        "http://maintainerr.test:6246/api/collections/media",
        params={"mediaId": "78012", "collectionId": "6"},
    ).respond(status_code=200, json={})

    rescue = as_viewer.post(
        "/api/requests/leaving-soon/rescue",
        json={"media_server_id": "78012", "collection_id": 6, "title": "Pluto"},
    )
    assert rescue.status_code == 200
    assert rescue.json()["ok"] is True
    assert excl_route.called
    assert del_route.called


async def test_ready_watcher_waits_briefly_for_greek_subs(
    viewer: User, db: Session, monkeypatch: pytest.MonkeyPatch
):
    db.add(
        PushSubscription(
            user_id=viewer.id,
            endpoint="https://web.push.apple.com/sub1",
            p256dh="A" * 87,
            auth="B" * 22,
        )
    )
    audit = RequestAudit(user_id=viewer.id, media_type="movie", title="Arrival", result="submitted")
    db.add(audit)
    db.commit()
    db.refresh(audit)

    on_server: set[str] = set()
    subs_state = {"state": "requestable"}
    sent: list[tuple[int, str, str]] = []

    async def fake_index():
        return None

    async def fake_available(
        title, year=None, media_type=None, index=None, *, season=None, tmdb_id=None, tvdb_id=None
    ):
        return title in on_server

    async def fake_lookup(query):
        return {"episodes": [{"state": subs_state["state"]}]}

    async def fake_notify(user_id, title, body, url="/", tag=None):
        sent.append((user_id, title, body))
        return 1

    import app.routers.requests as requests_router

    monkeypatch.setattr(requests_router, "build_availability_index", fake_index)
    monkeypatch.setattr(requests_router, "is_media_complete_on_server", fake_available)
    monkeypatch.setattr(type(omnisub), "configured", property(lambda self: True))
    monkeypatch.setattr(omnisub, "lookup", fake_lookup)
    monkeypatch.setattr(push, "notify_user", fake_notify)

    # Initial poll: not on server -> waiting
    assert await push.check_ready_once() == 0

    # Movie lands without Greek subs -> holds during 15m grace period
    on_server.add("Arrival")
    assert await push.check_ready_once() == 0
    watch = db.get(ReadyWatch, audit.id)
    assert watch is not None and watch.state == "waiting" and watch.available_since is not None

    # Greek subs finish -> pushes immediately with Greek-subs copy
    subs_state["state"] = "available"
    assert await push.check_ready_once() == 1
    assert sent == [
        (
            viewer.id,
            "Είναι έτοιμο με ελληνικούς υπότιτλους",
            "Το «Arrival» μπήκε στο Plex μαζί με ελληνικούς υπότιτλους.",
        )
    ]


async def test_ready_watcher_falls_back_after_grace_period(
    viewer: User, db: Session, monkeypatch: pytest.MonkeyPatch
):
    db.add(
        PushSubscription(
            user_id=viewer.id,
            endpoint="https://web.push.apple.com/sub2",
            p256dh="A" * 87,
            auth="B" * 22,
        )
    )
    audit = RequestAudit(user_id=viewer.id, media_type="movie", title="Tenet", result="submitted")
    db.add(audit)
    db.commit()
    db.refresh(audit)

    db.add(
        ReadyWatch(
            audit_id=audit.id,
            state="waiting",
            available_since=utcnow() - timedelta(minutes=20),
        )
    )
    db.commit()

    sent: list[tuple[int, str, str]] = []

    async def fake_index():
        return None

    async def fake_available(
        title, year=None, media_type=None, index=None, *, season=None, tmdb_id=None, tvdb_id=None
    ):
        return True

    async def fake_lookup(query):
        return {"episodes": [{"state": "requestable"}]}

    async def fake_notify(user_id, title, body, url="/", tag=None):
        sent.append((user_id, title, body))
        return 1

    import app.routers.requests as requests_router

    monkeypatch.setattr(requests_router, "build_availability_index", fake_index)
    monkeypatch.setattr(requests_router, "is_media_complete_on_server", fake_available)
    monkeypatch.setattr(type(omnisub), "configured", property(lambda self: True))
    monkeypatch.setattr(omnisub, "lookup", fake_lookup)
    monkeypatch.setattr(push, "notify_user", fake_notify)

    assert await push.check_ready_once() == 1
    assert sent[0][1] == "Είναι έτοιμο για προβολή"


def test_playback_checkup_detects_quality_downscale(as_viewer, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(type(tautulli), "configured", property(lambda self: True))

    async def fake_history(uid, length=10, grouping=None):
        assert uid == "1001"
        return [
            {"row_id": 101, "player": "TV 2019", "platform": "Tizen", "transcode_decision": "transcode"},
            {"row_id": 102, "player": "TV 2019", "platform": "Tizen", "transcode_decision": "transcode"},
        ]

    async def fake_stream_data(row_id):
        return {
            "video_full_resolution": "1080p",
            "stream_video_full_resolution": "480p",
            "stream_subtitle_decision": "copy",
        }

    monkeypatch.setattr(tautulli, "get_user_history", fake_history)
    monkeypatch.setattr(tautulli, "get_stream_data", fake_stream_data)

    resp = as_viewer.get("/api/status/playback-checkup")
    assert resp.status_code == 200
    issue = resp.json()["issue"]
    assert issue["kind"] == "quality_downscale"
    assert issue["device"] == "TV 2019"
    assert issue["from_res"] == "1080p"
    assert issue["to_res"] == "480p"
    assert issue["guide_id"] == "playback-quality"


def test_recent_watched_for_subtitles(as_viewer, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(type(omnisub), "configured", property(lambda self: True))
    monkeypatch.setattr(type(tautulli), "configured", property(lambda self: True))

    async def fake_history(uid, length=15, grouping=None):
        return [
            {"media_type": "episode", "grandparent_title": "Solo Leveling", "year": 2024},
            {"media_type": "episode", "grandparent_title": "Solo Leveling", "year": 2024},
            {"media_type": "movie", "title": "Dune", "year": 2021},
        ]

    async def fake_find(query, media_type=None, year=None, limit=4):
        return [
            {
                "key": f"{media_type}:{query}",
                "media_type": media_type,
                "title": query,
                "year": year,
                "tmdb_id": 1,
                "tvdb_id": 2,
                "has_file": True,
                "poster": None,
                "seasons": [],
            }
        ]

    monkeypatch.setattr(tautulli, "get_user_history", fake_history)
    monkeypatch.setattr(subtitles, "find_library_titles", fake_find)

    resp = as_viewer.get("/api/subtitles/recent")
    assert resp.status_code == 200
    items = resp.json()["items"]
    assert [i["title"] for i in items] == ["Solo Leveling", "Dune"]


def test_admin_escalation_reply_and_user_inbox(
    client, viewer: User, owner: User, db: Session, monkeypatch: pytest.MonkeyPatch
):
    e_viewer = Escalation(user_id=viewer.id, summary="Κολλάει η εικόνα")
    e_other = Escalation(user_id=owner.id, summary="Owner test")
    db.add(e_viewer)
    db.add(e_other)
    db.commit()
    db.refresh(e_viewer)

    calls: list[tuple[int, str, int, str | None]] = []

    async def fake_notify(user_id, status, escalation_id, reply=None):
        calls.append((user_id, status, escalation_id, reply))

    monkeypatch.setattr(push, "notify_escalation", fake_notify)

    client.cookies.set(COOKIE_NAME, issue_session(owner.id))
    patch = client.patch(
        f"/api/admin/escalations/{e_viewer.id}",
        json={"status": "resolved", "reply": "Άλλαξα την ποιότητα, δοκίμασε ξανά!"},
    )
    assert patch.status_code == 200
    assert patch.json()["admin_reply"] == "Άλλαξα την ποιότητα, δοκίμασε ξανά!"
    assert calls == [
        (viewer.id, "resolved", e_viewer.id, "Άλλαξα την ποιότητα, δοκίμασε ξανά!")
    ]

    # Viewer only sees their own escalation and the owner's reply
    client.cookies.set(COOKIE_NAME, issue_session(viewer.id))
    mine = client.get("/api/status/escalations/mine")
    assert mine.status_code == 200
    rows = mine.json()["escalations"]
    assert len(rows) == 1
    assert rows[0]["id"] == e_viewer.id
    assert rows[0]["admin_reply"] == "Άλλαξα την ποιότητα, δοκίμασε ξανά!"


@respx.mock
def test_admin_invite_user_plex_and_welcome_email(
    client, viewer: User, owner: User, monkeypatch: pytest.MonkeyPatch
):
    from app.integrations import onboarding

    monkeypatch.setattr(settings, "plex_token", "owner-token")
    monkeypatch.setattr(settings, "plex_machine_id", "machine-xyz")

    respx.get("https://plex.tv/api/v2/servers/machine-xyz").respond(
        json={
            "librarySections": [
                {"id": 142780093, "key": 7, "title": "Ταινίες", "type": "movie"},
                {"id": 131295472, "key": 2, "title": "Σειρές", "type": "show"},
                {"id": 132396529, "key": 3, "title": "Anime Ελληνικά", "type": "show"},
            ]
        }
    )
    invite_route = respx.post("https://plex.tv/api/servers/machine-xyz/shared_servers").respond(
        status_code=200,
        text='<SharedServer username="newfriend" email="newfriend@example.com" />',
        headers={"content-type": "application/xml"},
    )

    sent_emails: list[str] = []

    async def fake_send_email(recipient: str, subject: str = onboarding.DEFAULT_WELCOME_SUBJECT):
        sent_emails.append(recipient)

    monkeypatch.setattr(onboarding, "send_welcome_email", fake_send_email)

    # Non-admin blocked
    client.cookies.set(COOKIE_NAME, issue_session(viewer.id))
    assert client.get("/api/admin/plex/libraries").status_code == 403
    assert client.post("/api/admin/users/invite", json={"identifier": "newfriend"}).status_code == 403

    # Admin lists libraries: Movies & Shows default selected, Anime not selected
    client.cookies.set(COOKIE_NAME, issue_session(owner.id))
    libs_resp = client.get("/api/admin/plex/libraries")
    assert libs_resp.status_code == 200
    libs = libs_resp.json()["libraries"]
    selected_titles = {l["title"] for l in libs if l["default_selected"]}
    assert selected_titles == {"Ταινίες", "Σειρές"}

    # Admin invites by Plex username only -> resolves email from Plex response and sends welcome mail
    inv = client.post(
        "/api/admin/users/invite",
        json={"identifier": "newfriend", "send_plex_invite": True, "send_welcome_email": True},
    )
    assert inv.status_code == 200
    body = inv.json()
    assert body["plex_invited"] is True
    assert body["email_sent"] is True
    assert body["resolved_email"] == "newfriend@example.com"
    assert invite_route.called
    assert sent_emails == ["newfriend@example.com"]

    # Welcome-email-only mode
    only_mail = client.post(
        "/api/admin/users/invite",
        json={
            "identifier": "",
            "email": "existing@example.com",
            "send_plex_invite": False,
            "send_welcome_email": True,
        },
    )
    assert only_mail.status_code == 200
    assert only_mail.json()["plex_invited"] is False
    assert only_mail.json()["email_sent"] is True
    assert sent_emails == ["newfriend@example.com", "existing@example.com"]


def test_plex_libraries_returns_partial_status_on_plex_errors(client: TestClient, owner, monkeypatch):
    """GET /api/admin/plex/libraries returns HTTP 200 with accurate email_configured even when Plex fails."""
    from unittest.mock import AsyncMock

    from app.integrations import onboarding
    from app.integrations.base import IntegrationError, ServiceMaintenanceError

    client.cookies.set(COOKIE_NAME, issue_session(owner.id))

    # Plex unreachable/unconfigured + SMTP unconfigured
    monkeypatch.setattr(onboarding, "welcome_email_configured", lambda: False)
    monkeypatch.setattr(
        onboarding,
        "get_plex_libraries",
        AsyncMock(side_effect=IntegrationError("plex", "Plex token is not configured")),
    )
    resp = client.get("/api/admin/plex/libraries")
    assert resp.status_code == 200
    data = resp.json()
    assert data["libraries"] == []
    assert data["email_configured"] is False
    assert data["libraries_error"]["error_code"] == "plex_libraries_failed"
    assert data["libraries_error"]["detail"]

    # Plex paused in maintenance mode + SMTP configured
    monkeypatch.setattr(onboarding, "welcome_email_configured", lambda: True)
    monkeypatch.setattr(
        onboarding,
        "get_plex_libraries",
        AsyncMock(side_effect=ServiceMaintenanceError("plex")),
    )
    maint_resp = client.get("/api/admin/plex/libraries")
    assert maint_resp.status_code == 200
    maint_data = maint_resp.json()
    assert maint_data["libraries"] == []
    assert maint_data["email_configured"] is True
    assert maint_data["libraries_error"]["error_code"] == "service_in_maintenance"
    assert maint_data["libraries_error"]["detail"]


def test_playback_checkup_tv_audio_transcode(as_viewer, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(type(tautulli), "configured", property(lambda self: True))

    async def fake_history(uid, length=10, grouping=0):
        return [
            {
                "row_id": 501,
                "player": "TV 2026",
                "platform": "Tizen",
                "product": "Plex for Samsung",
                "transcode_decision": "transcode",
                "audio_decision": "transcode",
            }
        ]

    async def fake_stream(rid):
        return {
            "video_full_resolution": "4k",
            "stream_video_full_resolution": "4k",
            "stream_subtitle_decision": "copy",
            "audio_decision": "transcode",
            "audio_codec": "dca",
        }

    monkeypatch.setattr(tautulli, "get_user_history", fake_history)
    monkeypatch.setattr(tautulli, "get_stream_data", fake_stream)

    resp = as_viewer.get("/api/status/playback-checkup")
    assert resp.status_code == 200
    issue = resp.json()["issue"]
    assert issue["kind"] == "tv_audio_transcode"
    assert issue["device"] == "TV 2026"
    assert issue["codec"] == "DTS"


@pytest.mark.asyncio
async def test_watchdog_two_strikes_recovery_and_disk(monkeypatch: pytest.MonkeyPatch):
    from app.integrations.discord import discord
    from app.watchdog import WatchdogState, watchdog_check_once

    monkeypatch.setattr(discord, "webhook_url", "https://discord.test/webhook")
    sent: list[tuple[str, str]] = []

    async def fake_alert(*, title: str, description: str, fields=None, severity="problem"):
        sent.append((severity, title))

    monkeypatch.setattr(discord, "send_watchdog_alert", fake_alert)

    state = WatchdogState()
    svc_status = {"plex": True, "bazarr": False}
    disk_free = {"C:\\": int(18 * 1024**3)}

    async def prober():
        return dict(svc_status)

    def reader(drv: str):
        val = disk_free.get(drv)
        return (int(100 * 1024**3), 0, val) if val is not None else None

    # Strike 1: no down alert yet
    r1 = await watchdog_check_once(state, service_prober=prober, disk_reader=reader, now=100.0)
    assert r1["newly_down"] == []
    assert sent == []

    # Strike 2: alert fires
    r2 = await watchdog_check_once(state, service_prober=prober, disk_reader=reader, now=200.0)
    assert r2["newly_down"] == ["bazarr"]
    assert len(sent) == 1 and sent[0][0] == "problem"

    # Strike 3 while still down: no duplicate alert
    r3 = await watchdog_check_once(state, service_prober=prober, disk_reader=reader, now=300.0)
    assert r3["newly_down"] == []
    assert len(sent) == 1

    # Recovery + low C: disk warning
    svc_status["bazarr"] = True
    disk_free["C:\\"] = int(8 * 1024**3)
    r4 = await watchdog_check_once(state, service_prober=prober, disk_reader=reader, now=400.0)
    assert r4["recovered"] == ["bazarr"]
    assert len(r4["low_disks"]) == 1
    assert any(sev == "ok" for sev, _ in sent)
    assert any(sev == "degraded" for sev, _ in sent)
