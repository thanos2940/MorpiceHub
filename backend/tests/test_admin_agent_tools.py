"""Tests for the 7 remaining admin chat tools and _find_admin_download_target."""

from __future__ import annotations

import json

import pytest

from app import push, subtitles
from app.agent import handlers
from app.agent.handlers import (
    ToolContext,
    _find_admin_download_target,
    admin_get_pulsarr_approvals,
    admin_get_server_health,
    execute_admin_fix_stuck_download,
    execute_admin_invite_plex_user,
    execute_admin_reply_escalation,
    execute_admin_revert_subtitle_timing,
    execute_admin_review_pulsarr_approval,
    prepare_admin_fix_stuck_download,
    prepare_admin_invite_plex_user,
    prepare_admin_reply_escalation,
    prepare_admin_revert_subtitle_timing,
    prepare_admin_review_pulsarr_approval,
)
from app.integrations import downloads as downloads_mod
from app.integrations import onboarding
from app.integrations.base import IntegrationError
from app.integrations.omnisub import OmnisubError
from app.models import Escalation, EscalationStatus, SharedMutationAudit, utcnow
from app.routers import status as status_router

# ---------------------------------------------------------------------------
# 1. admin_get_server_health
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_admin_get_server_health_denies_non_admin(viewer, db):
    res = await admin_get_server_health(ToolContext(user=viewer, session=db))
    assert res == {"error": "Admin access required."}


@pytest.mark.asyncio
async def test_admin_get_server_health_happy_path_and_locale(owner, viewer, db, monkeypatch):
    db.add(Escalation(user_id=viewer.id, summary="Open 1", status=EscalationStatus.OPEN))
    db.add(
        Escalation(
            user_id=viewer.id, summary="Ack 1", status=EscalationStatus.ACKNOWLEDGED
        )
    )
    db.add(
        Escalation(user_id=viewer.id, summary="Done 1", status=EscalationStatus.RESOLVED)
    )
    db.commit()

    monkeypatch.setattr(type(handlers.pulsarr), "configured", property(lambda self: True))
    monkeypatch.setattr(
        type(handlers.qbittorrent), "configured", property(lambda self: True)
    )

    async def fake_probe():
        return {"plex": {"ok": True}, "radarr": {"ok": True}}

    async def fake_arr_health():
        return {"radarr": [{"message": "Indexers healthy"}], "sonarr": []}

    async def fake_approvals():
        return [{"id": "1"}, {"id": "2"}]

    async def fake_approval_stats():
        return {}

    async def fake_stuck_summary():
        return {"stuck_count": 3, "needs_owner_count": 1, "degraded": {}}

    monkeypatch.setattr(status_router, "_probe_integrations", fake_probe)
    monkeypatch.setattr(status_router, "get_arr_health_summary", fake_arr_health)
    monkeypatch.setattr(status_router, "get_disk_metrics", lambda: [{"label": "Media"}])
    monkeypatch.setattr(handlers.pulsarr, "get_all_pending_approvals", fake_approvals)
    monkeypatch.setattr(handlers.pulsarr, "get_approval_stats", fake_approval_stats)
    monkeypatch.setattr(
        downloads_mod, "get_admin_stuck_downloads_summary", fake_stuck_summary
    )

    owner.locale = "en"
    res_en = await admin_get_server_health(ToolContext(user=owner, session=db))
    assert res_en["counts"] == {
        "open_escalations": 1,
        "unresolved_escalations": 2,
        "pending_approvals": 2,
        "stuck_downloads": 3,
        "needs_owner_downloads": 1,
    }
    assert res_en["disks"] == [{"label": "Media"}]
    assert res_en["_widgets"][0]["kind"] == "admin_health"
    assert "title" not in res_en["_widgets"][0]

    owner.locale = "el"
    res_el = await admin_get_server_health(ToolContext(user=owner, session=db))
    assert "title" not in res_el["_widgets"][0]


@pytest.mark.asyncio
async def test_admin_get_server_health_handles_upstream_failures(owner, db, monkeypatch):
    monkeypatch.setattr(type(handlers.pulsarr), "configured", property(lambda self: True))
    monkeypatch.setattr(
        type(handlers.qbittorrent), "configured", property(lambda self: False)
    )
    monkeypatch.setattr(type(handlers.radarr), "configured", property(lambda self: False))
    monkeypatch.setattr(type(handlers.sonarr), "configured", property(lambda self: False))

    async def boom():
        raise IntegrationError("probe", "down")

    monkeypatch.setattr(status_router, "_probe_integrations", boom)
    monkeypatch.setattr(status_router, "get_arr_health_summary", boom)
    monkeypatch.setattr(status_router, "get_disk_metrics", list)
    monkeypatch.setattr(handlers.pulsarr, "get_all_pending_approvals", boom)

    res = await admin_get_server_health(ToolContext(user=owner, session=db))
    assert res["services"] == {}
    assert res["healthy_services_count"] == 0
    assert res["unhealthy_services"] == []
    assert res["arr_health"] == {
        "radarr": [],
        "sonarr": [],
        "status": {"radarr": "error", "sonarr": "error"},
    }
    assert res["counts"]["pending_approvals"] == 0
    assert res["counts"]["stuck_downloads"] == 0


@pytest.mark.asyncio
async def test_admin_get_server_health_compacts_llm_payload_and_keeps_raw_widget(
    owner, db, monkeypatch
):
    monkeypatch.setattr(type(handlers.pulsarr), "configured", property(lambda self: False))
    monkeypatch.setattr(
        type(handlers.qbittorrent), "configured", property(lambda self: False)
    )
    monkeypatch.setattr(type(handlers.radarr), "configured", property(lambda self: False))
    monkeypatch.setattr(type(handlers.sonarr), "configured", property(lambda self: False))

    raw_services = {
        "plex": {
            "configured": True,
            "reachable": True,
            "maintenance": False,
            "latency_ms": 14,
            "status_code": 200,
            "error": None,
            "checked_at": "2026-12-17T09:55:00+00:00",
        },
        "radarr": {
            "configured": True,
            "reachable": False,
            "maintenance": False,
            "latency_ms": 502,
            "status_code": 502,
            "error": "Bad Gateway",
            "checked_at": "2026-12-17T09:55:00+00:00",
        },
        "omnisub": {
            "configured": False,
            "reachable": False,
            "maintenance": False,
            "latency_ms": None,
            "status_code": None,
            "error": None,
            "checked_at": "2026-12-17T09:55:00+00:00",
        },
    }
    raw_arr_health = {
        "radarr": [
            {
                "type": "warning",
                "message": f"Radarr warning {i}",
                "source": "IndexerCheck",
                "wiki_url": f"https://wiki.servarr.com/radarr#{i}",
            }
            for i in range(7)
        ],
        "sonarr": [
            {
                "type": "warning",
                "message": "Sonarr warning 0",
                "source": "DownloadClientCheck",
                "wiki_url": "https://wiki.servarr.com/sonarr#0",
            }
        ],
        "degraded": {},
    }

    async def fake_probe():
        return raw_services

    async def fake_arr_health():
        return raw_arr_health

    monkeypatch.setattr(status_router, "_probe_integrations", fake_probe)
    monkeypatch.setattr(status_router, "get_arr_health_summary", fake_arr_health)
    monkeypatch.setattr(status_router, "get_disk_metrics", lambda: [{"path": "/media", "free_gb": 500}])

    res = await admin_get_server_health(ToolContext(user=owner, session=db))

    # Top-level services omit unconfigured entries and strip checked_at and null fields
    assert "checked_at" not in res["services"]["plex"]
    assert "error" not in res["services"]["plex"]
    assert res["services"]["plex"]["status_code"] == 200
    assert res["services"]["radarr"]["error"] == "Bad Gateway"
    assert res["services"]["radarr"]["status_code"] == 502
    assert "omnisub" not in res["services"]
    assert res["healthy_services_count"] == 1
    assert res["unhealthy_services"] == ["radarr"]

    # Top-level arr_health strips wiki_url, caps at 5, adds totals and truncation flags
    assert len(res["arr_health"]["radarr"]) == 5
    assert res["arr_health"]["radarr_total"] == 7
    assert res["arr_health"]["radarr_truncated"] is True
    assert all("wiki_url" not in w for w in res["arr_health"]["radarr"])
    assert len(res["arr_health"]["sonarr"]) == 1
    assert res["arr_health"]["sonarr_total"] == 1
    assert "sonarr_truncated" not in res["arr_health"]
    assert "wiki_url" not in res["arr_health"]["sonarr"][0]
    assert "degraded" not in res["arr_health"]

    # Raw payloads remain intact inside _widgets[0]
    w = res["_widgets"][0]
    assert w["services"] == raw_services
    assert w["arr_health"] == raw_arr_health
    assert len(w["arr_health"]["radarr"]) == 7
    assert w["arr_health"]["radarr"][0]["wiki_url"] == "https://wiki.servarr.com/radarr#0"


# ---------------------------------------------------------------------------
# 2. admin_get_pulsarr_approvals
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_admin_get_pulsarr_approvals_non_admin_and_unconfigured(
    viewer, owner, db, monkeypatch
):
    assert await admin_get_pulsarr_approvals(ToolContext(user=viewer, session=db)) == {
        "error": "Admin access required."
    }

    monkeypatch.setattr(
        type(handlers.pulsarr), "configured", property(lambda self: False)
    )
    owner.locale = "el"
    res = await admin_get_pulsarr_approvals(ToolContext(user=owner, session=db))
    assert res["configured"] is False
    assert res["count"] == 0
    assert res["_widgets"][0]["kind"] == "admin_approvals"
    assert res["_widgets"][0]["configured"] is False
    assert "title" not in res["_widgets"][0]


@pytest.mark.asyncio
async def test_admin_get_pulsarr_approvals_pending_filtered_and_error(
    owner, db, monkeypatch
):
    monkeypatch.setattr(type(handlers.pulsarr), "configured", property(lambda self: True))

    async def fake_pending():
        return [
            "skip-non-dict",
            {
                "id": "req-1",
                "title": "Dune: Part Two",
                "media_type": "movie",
                "username": "nikos",
                "status": "pending",
                "reason": "quota",
            },
        ]

    async def fake_by_status(status=None):
        return [
            {
                "request_id": "req-2",
                "title": "Severance",
                "media_type": "show",
                "requester": "maria",
                "status": status,
            }
        ]

    monkeypatch.setattr(handlers.pulsarr, "get_all_pending_approvals", fake_pending)
    monkeypatch.setattr(handlers.pulsarr, "get_approval_requests", fake_by_status)

    owner.locale = "en"
    res_pending = await admin_get_pulsarr_approvals(ToolContext(user=owner, session=db))
    assert res_pending["configured"] is True
    assert res_pending["status"] == "pending"
    assert res_pending["count"] == 1
    assert res_pending["items"][0]["id"] == "req-1"
    assert res_pending["_widgets"][0]["kind"] == "admin_approvals"
    assert res_pending["_widgets"][0]["configured"] is True
    assert "title" not in res_pending["_widgets"][0]

    res_approved = await admin_get_pulsarr_approvals(
        ToolContext(user=owner, session=db), status="approved"
    )
    assert res_approved["status"] == "approved"
    assert res_approved["items"][0]["id"] == "req-2"
    assert res_approved["items"][0]["username"] == "maria"

    async def fail_pending():
        raise IntegrationError("pulsarr", "502 bad gateway")

    monkeypatch.setattr(handlers.pulsarr, "get_all_pending_approvals", fail_pending)
    res_err = await admin_get_pulsarr_approvals(ToolContext(user=owner, session=db))
    assert "Could not load Pulsarr approvals" in res_err["error"]


# ---------------------------------------------------------------------------
# 3. admin_review_pulsarr_approval (prepare + execute)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_prepare_admin_review_pulsarr_approval_guards_and_paths(
    viewer, owner, db, monkeypatch
):
    assert await prepare_admin_review_pulsarr_approval(
        ToolContext(user=viewer, session=db), "1", "approve"
    ) == {"error": "Admin access required."}

    monkeypatch.setattr(
        type(handlers.pulsarr), "configured", property(lambda self: False)
    )
    res_unconf = await prepare_admin_review_pulsarr_approval(
        ToolContext(user=owner, session=db), "1", "approve"
    )
    assert "not configured" in res_unconf["error"]

    monkeypatch.setattr(type(handlers.pulsarr), "configured", property(lambda self: True))
    assert "request_id" in (
        await prepare_admin_review_pulsarr_approval(
            ToolContext(user=owner, session=db), "  ", "approve"
        )
    )["error"]
    assert "decision must be" in (
        await prepare_admin_review_pulsarr_approval(
            ToolContext(user=owner, session=db), "42", "maybe"
        )
    )["error"]

    async def fake_pending():
        return [
            {
                "id": "42",
                "title": "Dune: Part Two",
                "media_type": "movie",
                "username": "nikos",
            }
        ]

    async def fake_all():
        return [
            {
                "request_id": "99",
                "title": "The Bear",
                "media_type": "show",
                "user_id": 7,
            }
        ]

    monkeypatch.setattr(handlers.pulsarr, "get_all_pending_approvals", fake_pending)
    monkeypatch.setattr(handlers.pulsarr, "get_approval_requests", fake_all)

    owner.locale = "en"
    prep_approve = await prepare_admin_review_pulsarr_approval(
        ToolContext(user=owner, session=db), "42", "approved", notes="Enjoy!"
    )
    assert prep_approve["confirm_button_label"] == "Approve"
    assert prep_approve["confirmation"] == {
        "kind": "admin_review_pulsarr_approval",
        "request_id": "42",
        "decision": "approve",
        "title": "Dune: Part Two",
        "media_type": "movie",
        "requester": "nikos",
        "notes": "Enjoy!",
    }

    # Not in pending -> falls back to get_approval_requests()
    owner.locale = "el"
    prep_reject = await prepare_admin_review_pulsarr_approval(
        ToolContext(user=owner, session=db), "99", "deny"
    )
    assert prep_reject["confirm_button_label"] == "Απόρριψη"
    assert prep_reject["confirmation"]["decision"] == "reject"
    assert prep_reject["confirmation"]["title"] == "The Bear"
    assert prep_reject["confirmation"]["requester"] == "7"

    # Valid matched dict without title still falls back to Request #<id>
    async def fake_untitled():
        return [{"id": "55", "media_type": "movie", "username": "maria"}]

    monkeypatch.setattr(handlers.pulsarr, "get_all_pending_approvals", fake_untitled)
    owner.locale = "en"
    prep_untitled = await prepare_admin_review_pulsarr_approval(
        ToolContext(user=owner, session=db), "55", "approve"
    )
    assert prep_untitled["confirmation"]["title"] == "Request #55"
    assert prep_untitled["confirmation"]["media_type"] == "movie"
    assert prep_untitled["confirmation"]["requester"] == "maria"

    # Unmatched request ID fails closed in EN and EL without fabricating a confirmation card
    monkeypatch.setattr(handlers.pulsarr, "get_all_pending_approvals", fake_pending)
    monkeypatch.setattr(handlers.pulsarr, "get_approval_requests", fake_all)
    owner.locale = "en"
    not_found_en = await prepare_admin_review_pulsarr_approval(
        ToolContext(user=owner, session=db), "99999", "approve"
    )
    assert "confirmation" not in not_found_en
    assert not_found_en["ok"] is False
    assert not_found_en["retryable"] is False
    assert "99999" in not_found_en["error"]
    assert "no approval request found" in not_found_en["error"].lower()

    owner.locale = "el"
    not_found_el = await prepare_admin_review_pulsarr_approval(
        ToolContext(user=owner, session=db), "99999", "approve"
    )
    assert "confirmation" not in not_found_el
    assert not_found_el["ok"] is False
    assert not_found_el["retryable"] is False
    assert "99999" in not_found_el["error"]
    assert "Δεν βρέθηκε" in not_found_el["error"]

    # Lookup raises IntegrationError -> fails closed in EN and EL without fabricating a confirmation card
    async def fail_lookup():
        raise IntegrationError("pulsarr", "timeout")

    monkeypatch.setattr(handlers.pulsarr, "get_all_pending_approvals", fail_lookup)
    owner.locale = "en"
    err_en = await prepare_admin_review_pulsarr_approval(
        ToolContext(user=owner, session=db), "77", "approve"
    )
    assert "confirmation" not in err_en
    assert err_en["ok"] is False
    assert err_en["retryable"] is True
    assert "Could not load approval requests from Pulsarr" in err_en["error"]

    owner.locale = "el"
    err_el = await prepare_admin_review_pulsarr_approval(
        ToolContext(user=owner, session=db), "77", "approve"
    )
    assert "confirmation" not in err_el
    assert err_el["ok"] is False
    assert err_el["retryable"] is True
    assert "Pulsarr" in err_el["error"]

    # Pending lookup misses and secondary lookup raises IntegrationError -> returns retryable lookup error
    monkeypatch.setattr(handlers.pulsarr, "get_all_pending_approvals", fake_pending)
    monkeypatch.setattr(handlers.pulsarr, "get_approval_requests", fail_lookup)
    owner.locale = "en"
    err_secondary = await prepare_admin_review_pulsarr_approval(
        ToolContext(user=owner, session=db), "77", "approve"
    )
    assert "confirmation" not in err_secondary
    assert err_secondary["ok"] is False
    assert err_secondary["retryable"] is True
    assert "Could not load approval requests from Pulsarr" in err_secondary["error"]
    assert "no approval request found" not in err_secondary["error"].lower()


@pytest.mark.asyncio
async def test_execute_admin_review_pulsarr_approval(viewer, owner, db, monkeypatch):
    denied = await execute_admin_review_pulsarr_approval(
        ToolContext(user=viewer, session=db),
        {"request_id": "42", "decision": "approve"},
    )
    assert denied["ok"] is False

    monkeypatch.setattr(
        type(handlers.pulsarr), "configured", property(lambda self: False)
    )
    unconf = await execute_admin_review_pulsarr_approval(
        ToolContext(user=owner, session=db),
        {"request_id": "42", "decision": "approve"},
    )
    assert unconf["ok"] is False

    monkeypatch.setattr(type(handlers.pulsarr), "configured", property(lambda self: True))
    invalid = await execute_admin_review_pulsarr_approval(
        ToolContext(user=owner, session=db),
        {"request_id": "", "decision": "invalid"},
    )
    assert invalid["ok"] is False

    calls = []

    async def fake_approve(req_id, notes=None):
        calls.append(("approve", req_id, notes))
        return {"status": "approved"}

    async def fake_reject(req_id, notes=None):
        calls.append(("reject", req_id, notes))
        return {"status": "rejected"}

    monkeypatch.setattr(handlers.pulsarr, "approve_request", fake_approve)
    monkeypatch.setattr(handlers.pulsarr, "reject_request", fake_reject)

    owner.locale = "en"
    res_app = await execute_admin_review_pulsarr_approval(
        ToolContext(user=owner, session=db),
        {"request_id": "42", "decision": "approve", "title": "Dune", "notes": "ok"},
    )
    assert res_app["ok"] is True
    assert "Approved request for Dune" in res_app["message"]

    owner.locale = "el"
    res_rej = await execute_admin_review_pulsarr_approval(
        ToolContext(user=owner, session=db),
        {"request_id": "43", "decision": "reject", "title": "Heat"},
    )
    assert res_rej["ok"] is True
    assert "απορρίφθηκε" in res_rej["message"]
    assert calls == [("approve", "42", "ok"), ("reject", "43", None)]

    async def fail_approve(_req_id, notes=None):
        raise IntegrationError("pulsarr", "500")

    monkeypatch.setattr(handlers.pulsarr, "approve_request", fail_approve)
    res_err = await execute_admin_review_pulsarr_approval(
        ToolContext(user=owner, session=db),
        {"request_id": "42", "decision": "approve", "title": "Dune"},
    )
    assert res_err["ok"] is False


# ---------------------------------------------------------------------------
# 4. _find_admin_download_target + admin_fix_stuck_download (prepare + execute)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_find_admin_download_target_telemetry_and_arr_fallback(
    owner, db, monkeypatch
):
    async def fake_admin_downloads(_user):
        return {
            "downloads": [
                {"title": "Severance", "media_type": "show", "hash": "aaa"},
                {"title": "Dune: Part Two", "media_type": "movie", "queue_id": 10},
            ]
        }

    from app.services import admin_ops

    monkeypatch.setattr(admin_ops, "get_downloads", fake_admin_downloads)

    ctx = ToolContext(user=owner, session=db)
    hit = await _find_admin_download_target(ctx, "Dune: Part Two", "movie")
    assert hit is not None and hit["queue_id"] == 10

    # Wrong media_type skips telemetry hit and falls back to Arr queues.
    monkeypatch.setattr(type(handlers.radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(handlers.sonarr), "configured", property(lambda self: True))

    async def fail_admin_downloads(_user):
        raise admin_ops.AdminOpsError("unavailable", "unavailable")

    async def fail_radarr_queue():
        raise IntegrationError("radarr", "timeout")

    async def fake_sonarr_queue():
        return [
            "bad-entry",
            {
                "id": 501,
                "seriesId": 88,
                "episodeId": 901,
                "series": {"title": "Severance"},
                "statusMessages": [{"title": "Import failed"}],
                "downloadId": "HASH501",
            },
            {
                "id": 502,
                "seriesId": 88,
                "episode": {"id": 902},
                "series": {"title": "Severance"},
                "downloadId": "HASH501",
            },
        ]

    monkeypatch.setattr(admin_ops, "get_downloads", fail_admin_downloads)
    monkeypatch.setattr(handlers.radarr, "get_queue", fail_radarr_queue)
    monkeypatch.setattr(handlers.sonarr, "get_queue", fake_sonarr_queue)

    arr_hit = await _find_admin_download_target(ctx, "Severance", None)
    assert arr_hit is not None
    assert arr_hit["media_type"] == "show"
    assert arr_hit["queue_id"] == 501
    assert arr_hit["queue_ids"] == [501, 502]
    assert arr_hit["item_id"] == 88
    assert arr_hit["episode_ids"] == [901, 902]
    assert arr_hit["stuck_reason"] == "Import failed"
    assert arr_hit["hash"] == "hash501"

    miss = await _find_admin_download_target(ctx, "Nonexistent Movie", "show")
    assert miss is None


@pytest.mark.asyncio
async def test_prepare_admin_fix_stuck_download_guards_and_paths(
    viewer, owner, db, monkeypatch
):
    assert await prepare_admin_fix_stuck_download(
        ToolContext(user=viewer, session=db), "Dune", "resume_torrent"
    ) == {"error": "Admin access required."}

    ctx = ToolContext(user=owner, session=db)
    assert "title is required" in (
        await prepare_admin_fix_stuck_download(ctx, " ", "resume_torrent")
    )["error"]
    invalid_action_err = (
        await prepare_admin_fix_stuck_download(ctx, "Dune", "delete_all")
    )["error"]
    assert "action must be" in invalid_action_err
    assert "reannounce_torrent" in invalid_action_err

    monkeypatch.setattr(
        type(handlers.qbittorrent), "configured", property(lambda self: False)
    )
    assert "qBittorrent is not configured" in (
        await prepare_admin_fix_stuck_download(ctx, "Dune", "resume_torrent")
    )["error"]

    monkeypatch.setattr(type(handlers.radarr), "configured", property(lambda self: False))
    monkeypatch.setattr(type(handlers.sonarr), "configured", property(lambda self: False))
    assert "Radarr and Sonarr are not configured" in (
        await prepare_admin_fix_stuck_download(ctx, "Dune", "blocklist_and_research")
    )["error"]

    # Configure qBittorrent and test fallback to qbittorrent.find_download
    monkeypatch.setattr(
        type(handlers.qbittorrent), "configured", property(lambda self: True)
    )

    async def no_target(_ctx, _title, _mtype, **_kw):
        return None

    async def fail_qbit_find(_title):
        raise IntegrationError("qbittorrent", "down")

    monkeypatch.setattr(handlers, "_find_admin_download_target", no_target)
    monkeypatch.setattr(handlers.qbittorrent, "find_download", fail_qbit_find)
    assert "No active or stuck download" in (
        await prepare_admin_fix_stuck_download(ctx, "Dune", "resume_torrent")
    )["error"]

    async def hit_qbit_find(_title):
        return {"name": "Dune.2024.mkv", "state": "stalledDL", "hash": "ABC123"}

    monkeypatch.setattr(handlers.qbittorrent, "find_download", hit_qbit_find)
    owner.locale = "en"
    prep_resume = await prepare_admin_fix_stuck_download(ctx, "Dune", "resume_torrent")
    assert prep_resume["confirm_button_label"] == "Resume torrent"
    assert prep_resume["confirmation"]["torrent_hash"] == "abc123"

    owner.locale = "el"
    prep_reannounce = await prepare_admin_fix_stuck_download(
        ctx, "Dune", "reannounce_torrent"
    )
    assert prep_reannounce["confirm_button_label"] == "Επανασύνδεση tracker"

    # Missing hash for torrent action
    async def no_hash_target(_ctx, _title, _mtype, **_kw):
        return {"title": "Dune", "media_type": "movie", "queue_id": 1}

    monkeypatch.setattr(handlers, "_find_admin_download_target", no_hash_target)
    assert "no qBittorrent hash" in (
        await prepare_admin_fix_stuck_download(ctx, "Dune", "resume_torrent")
    )["error"]

    # blocklist_and_research missing queue_id or media_type, then happy path
    monkeypatch.setattr(type(handlers.radarr), "configured", property(lambda self: True))

    async def no_qid_target(_ctx, _title, _mtype, **_kw):
        return {"title": "Dune", "media_type": "movie"}

    monkeypatch.setattr(handlers, "_find_admin_download_target", no_qid_target)
    assert "no Radarr/Sonarr queue id" in (
        await prepare_admin_fix_stuck_download(ctx, "Dune", "blocklist_and_research")
    )["error"]

    async def no_type_target(_ctx, _title, _mtype, **_kw):
        return {"title": "Dune", "queue_id": 12}

    monkeypatch.setattr(handlers, "_find_admin_download_target", no_type_target)
    assert "Radarr or Sonarr" in (
        await prepare_admin_fix_stuck_download(ctx, "Dune", "blocklist_and_research")
    )["error"]

    async def good_arr_target(_ctx, _title, _mtype, **_kw):
        return {
            "title": "Dune: Part Two",
            "media_type": "movie",
            "queue_id": 12,
            "queue_ids": [12],
            "item_id": 5,
            "stuck_reason": "No seeders",
        }

    monkeypatch.setattr(handlers, "_find_admin_download_target", good_arr_target)
    owner.locale = "en"
    prep_bl = await prepare_admin_fix_stuck_download(
        ctx, "Dune", "blocklist_and_research"
    )
    assert prep_bl["confirm_button_label"] == "Blocklist & re-search"
    assert prep_bl["confirmation"]["queue_id"] == 12


@pytest.mark.asyncio
async def test_execute_admin_fix_stuck_download_torrent_and_arr_paths(
    viewer, owner, db, monkeypatch
):
    assert (
        await execute_admin_fix_stuck_download(
            ToolContext(user=viewer, session=db), {"action": "resume_torrent"}
        )
    )["ok"] is False

    ctx = ToolContext(user=owner, session=db)

    # Torrent paths
    monkeypatch.setattr(
        type(handlers.qbittorrent), "configured", property(lambda self: False)
    )
    assert (
        await execute_admin_fix_stuck_download(
            ctx, {"action": "resume_torrent", "torrent_hash": "abc"}
        )
    )["ok"] is False

    monkeypatch.setattr(
        type(handlers.qbittorrent), "configured", property(lambda self: True)
    )
    assert (
        await execute_admin_fix_stuck_download(
            ctx, {"action": "resume_torrent", "torrent_hash": ""}
        )
    )["ok"] is False

    async def fail_qbit(_h):
        raise IntegrationError("qbittorrent", "refused")

    monkeypatch.setattr(handlers.qbittorrent, "resume_torrent", fail_qbit)
    assert (
        await execute_admin_fix_stuck_download(
            ctx, {"action": "resume_torrent", "torrent_hash": "abc", "title": "Dune"}
        )
    )["ok"] is False

    async def false_qbit(_h):
        return False

    monkeypatch.setattr(handlers.qbittorrent, "reannounce_torrent", false_qbit)
    assert (
        await execute_admin_fix_stuck_download(
            ctx, {"action": "reannounce_torrent", "torrent_hash": "abc", "title": "Dune"}
        )
    )["ok"] is False

    async def ok_qbit(_h):
        return True

    monkeypatch.setattr(handlers.qbittorrent, "resume_torrent", ok_qbit)
    monkeypatch.setattr(handlers.qbittorrent, "reannounce_torrent", ok_qbit)

    owner.locale = "en"
    en_resume = await execute_admin_fix_stuck_download(
        ctx, {"action": "resume_torrent", "torrent_hash": "abc", "title": "Dune"}
    )
    assert en_resume["ok"] is True
    assert en_resume["action"] == "resume_torrent"
    assert "qBittorrent" in en_resume["message"]
    assert "Resumed" in en_resume["message"]
    assert "resume_torrent" not in en_resume["message"]

    en_reannounce = await execute_admin_fix_stuck_download(
        ctx, {"action": "reannounce_torrent", "torrent_hash": "abc", "title": "Dune"}
    )
    assert en_reannounce["ok"] is True
    assert en_reannounce["action"] == "reannounce_torrent"
    assert "qBittorrent" in en_reannounce["message"]
    assert "Reannounced" in en_reannounce["message"]
    assert "reannounce_torrent" not in en_reannounce["message"]

    owner.locale = "el"
    ok_res = await execute_admin_fix_stuck_download(
        ctx, {"action": "resume_torrent", "torrent_hash": "abc", "title": "Dune"}
    )
    assert ok_res["ok"] is True
    assert ok_res["action"] == "resume_torrent"
    assert "qBittorrent" in ok_res["message"]
    assert "συνέχισης" in ok_res["message"]
    assert "resume_torrent" not in ok_res["message"]

    el_reannounce = await execute_admin_fix_stuck_download(
        ctx, {"action": "reannounce_torrent", "torrent_hash": "abc", "title": "Dune"}
    )
    assert el_reannounce["ok"] is True
    assert el_reannounce["action"] == "reannounce_torrent"
    assert "qBittorrent" in el_reannounce["message"]
    assert "επανασύνδεσης tracker" in el_reannounce["message"]
    assert "reannounce_torrent" not in el_reannounce["message"]

    # blocklist_and_research paths
    assert (
        await execute_admin_fix_stuck_download(
            ctx, {"action": "blocklist_and_research", "title": "Dune"}
        )
    )["ok"] is False

    monkeypatch.setattr(type(handlers.radarr), "configured", property(lambda self: False))
    assert (
        await execute_admin_fix_stuck_download(
            ctx,
            {
                "action": "blocklist_and_research",
                "title": "Dune",
                "media_type": "movie",
                "queue_id": 10,
            },
        )
    )["ok"] is False

    monkeypatch.setattr(type(handlers.sonarr), "configured", property(lambda self: True))
    deleted_extras = []

    async def fake_delete_queue(qid, *, remove_from_client=True, blocklist=True):
        deleted_extras.append((qid, remove_from_client, blocklist))

    async def fake_blocklist(qid, *, item_id=None, episode_ids=None):
        return {"ok": True, "queue_id": qid, "item_id": item_id, "episode_ids": episode_ids}

    monkeypatch.setattr(handlers.sonarr, "delete_queue_item", fake_delete_queue)
    monkeypatch.setattr(handlers.sonarr, "blocklist_and_research", fake_blocklist)

    owner.locale = "en"
    res_bl = await execute_admin_fix_stuck_download(
        ctx,
        {
            "action": "blocklist_and_research",
            "title": "Severance",
            "media_type": "show",
            "queue_id": 501,
            "queue_ids": [501, 502],
            "item_id": 88,
            "episode_ids": [901, 902],
        },
    )
    assert res_bl["ok"] is True
    assert deleted_extras == [(502, True, True)]
    assert "Blocklisted" in res_bl["message"]

    # Partial outcome: blocklist succeeded, but replacement search did not start (EN & EL).
    async def fake_blocklist_not_searched(qid, *, item_id=None, episode_ids=None):
        return {
            "ok": True,
            "deleted": True,
            "searched": False,
            "queue_id": qid,
            "item_id": item_id,
        }

    monkeypatch.setattr(handlers.sonarr, "blocklist_and_research", fake_blocklist_not_searched)

    owner.locale = "en"
    res_partial_en = await execute_admin_fix_stuck_download(
        ctx,
        {
            "action": "blocklist_and_research",
            "title": "Severance",
            "media_type": "show",
            "queue_id": 501,
            "queue_ids": [501, 502],
        },
    )
    assert res_partial_en["ok"] is True
    assert res_partial_en["result"]["searched"] is False
    assert "could not start" in res_partial_en["message"]
    assert "triggered a fresh search" not in res_partial_en["message"]
    assert "manual search" in res_partial_en["message"].lower()

    owner.locale = "el"
    res_partial_el = await execute_admin_fix_stuck_download(
        ctx,
        {
            "action": "blocklist_and_research",
            "title": "Severance",
            "media_type": "show",
            "queue_id": 501,
            "queue_ids": [501, 502],
        },
    )
    assert res_partial_el["ok"] is True
    assert res_partial_el["result"]["searched"] is False
    assert "δεν ξεκίνησε νέα αναζήτηση" in res_partial_el["message"]
    assert "και ξεκίνησε νέα αναζήτηση" not in res_partial_el["message"]
    assert "χειροκίνητη αναζήτηση" in res_partial_el["message"]

    owner.locale = "en"

    async def fake_blocklist_false(*_args, **_kwargs):
        return {"ok": False}

    monkeypatch.setattr(handlers.sonarr, "blocklist_and_research", fake_blocklist_false)
    assert (
        await execute_admin_fix_stuck_download(
            ctx,
            {
                "action": "blocklist_and_research",
                "title": "Severance",
                "media_type": "show",
                "queue_id": 501,
            },
        )
    )["ok"] is False

    async def fail_blocklist(*_args, **_kwargs):
        raise IntegrationError("sonarr", "500")

    monkeypatch.setattr(handlers.sonarr, "blocklist_and_research", fail_blocklist)
    assert (
        await execute_admin_fix_stuck_download(
            ctx,
            {
                "action": "blocklist_and_research",
                "title": "Severance",
                "media_type": "show",
                "queue_id": 501,
            },
        )
    )["ok"] is False


# ---------------------------------------------------------------------------
# 5. admin_reply_escalation (prepare + execute)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_prepare_and_execute_admin_reply_escalation(
    viewer, owner, db, monkeypatch
):
    assert await prepare_admin_reply_escalation(
        ToolContext(user=viewer, session=db), 1, "resolved", "Fixed"
    ) == {"error": "Admin access required."}
    assert (
        await execute_admin_reply_escalation(
            ToolContext(user=viewer, session=db),
            {"escalation_id": 1, "status": "resolved", "reply": "Fixed"},
        )
    )["ok"] is False

    ctx = ToolContext(user=owner, session=db)
    assert "was not found" in (
        await prepare_admin_reply_escalation(ctx, 999, "resolved", "Fixed")
    )["error"]

    esc = Escalation(
        user_id=viewer.id,
        summary="Audio out of sync",
        status=EscalationStatus.OPEN,
    )
    db.add(esc)
    db.commit()
    db.refresh(esc)

    assert "status must be" in (
        await prepare_admin_reply_escalation(ctx, esc.id, "bogus", "Fixed")
    )["error"]
    assert "cannot be empty" in (
        await prepare_admin_reply_escalation(ctx, esc.id, "resolved", "   ")
    )["error"]

    owner.locale = "en"
    prep = await prepare_admin_reply_escalation(
        ctx, esc.id, "acknowledged", "Looking into it"
    )
    assert prep["confirm_button_label"] == "Send reply"
    assert prep["confirmation"] == {
        "kind": "admin_reply_escalation",
        "escalation_id": esc.id,
        "user": "nikos",
        "summary": "Audio out of sync",
        "status": "acknowledged",
        "reply": "Looking into it",
    }

    # Execute validation errors
    assert (await execute_admin_reply_escalation(ctx, {}))["ok"] is False
    assert (
        await execute_admin_reply_escalation(
            ctx, {"escalation_id": 999, "status": "resolved"}
        )
    )["ok"] is False
    assert (
        await execute_admin_reply_escalation(
            ctx, {"escalation_id": esc.id, "status": "bogus"}
        )
    )["ok"] is False

    notified = []

    async def fake_notify(user_id, status_val, esc_id, reply=None):
        notified.append((user_id, status_val, esc_id, reply))

    monkeypatch.setattr(push, "notify_escalation", fake_notify)

    owner.locale = "en"
    res1 = await execute_admin_reply_escalation(ctx, prep["confirmation"])
    assert res1["ok"] is True
    assert res1["status"] == "acknowledged"
    assert "(Acknowledged)" in res1["message"]
    assert "(acknowledged)" not in res1["message"]
    assert notified == [(viewer.id, "acknowledged", esc.id, "Looking into it")]

    # Status-only transition (same reply) notifies without reply kwarg
    owner.locale = "el"
    res2 = await execute_admin_reply_escalation(
        ctx,
        {
            "escalation_id": esc.id,
            "status": "resolved",
            "reply": "Looking into it",
        },
    )
    assert res2["ok"] is True
    assert res2["status"] == "resolved"
    assert "ενημερώθηκε (Επιλύθηκε)" in res2["message"]
    assert "resolved" not in res2["message"]
    assert notified[-1] == (viewer.id, "resolved", esc.id, None)

    res3 = await execute_admin_reply_escalation(
        ctx,
        {
            "escalation_id": esc.id,
            "status": "open",
            "reply": "Looking into it",
        },
    )
    assert res3["ok"] is True
    assert res3["status"] == "open"
    assert "ενημερώθηκε (Ανοιχτή)" in res3["message"]
    assert "open" not in res3["message"]

    res4 = await execute_admin_reply_escalation(
        ctx,
        {
            "escalation_id": esc.id,
            "status": "resolved",
            "reply": "Looking into it",
        },
    )
    assert res4["ok"] is True
    assert res4["status"] == "resolved"
    assert "ενημερώθηκε (Επιλύθηκε)" in res4["message"]

    db.refresh(esc)
    assert esc.status == EscalationStatus.RESOLVED
    assert esc.admin_reply == "Looking into it"
    assert esc.replied_at is not None


# ---------------------------------------------------------------------------
# 6. admin_invite_plex_user (prepare + execute)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_prepare_and_execute_admin_invite_plex_user(
    viewer, owner, db, monkeypatch
):
    assert await prepare_admin_invite_plex_user(
        ToolContext(user=viewer, session=db), "alice@example.com"
    ) == {"error": "Admin access required."}
    assert (
        await execute_admin_invite_plex_user(
            ToolContext(user=viewer, session=db), {"identifier": "alice@example.com"}
        )
    )["ok"] is False

    ctx = ToolContext(user=owner, session=db)
    assert "required" in (
        await prepare_admin_invite_plex_user(ctx, "", send_plex_invite=True)
    )["error"]
    assert "Enable at least one action" in (
        await prepare_admin_invite_plex_user(
            ctx, "alice", send_plex_invite=False, send_welcome_email=False
        )
    )["error"]
    assert "valid email" in (
        await prepare_admin_invite_plex_user(
            ctx, "not-an-email", send_plex_invite=False, send_welcome_email=True
        )
    )["error"]

    async def fake_libs():
        return [
            {"id": 1, "title": "Movies", "default_selected": True},
            {"id": 2, "title": "Kids", "default_selected": False},
        ]

    monkeypatch.setattr(onboarding, "get_plex_libraries", fake_libs)
    owner.locale = "en"
    prep = await prepare_admin_invite_plex_user(ctx, "alice_plex")
    assert prep["confirm_button_label"] == "Send invite"
    assert prep["confirmation"]["libraries"] == ["Movies"]
    assert prep["confirmation"]["library_section_ids"] == [1]

    # Library fetch failure is tolerated
    async def fail_libs():
        raise RuntimeError("plex offline")

    monkeypatch.setattr(onboarding, "get_plex_libraries", fail_libs)
    owner.locale = "el"
    prep_el = await prepare_admin_invite_plex_user(ctx, "bob@example.com")
    assert prep_el["confirm_button_label"] == "Αποστολή πρόσκλησης"
    assert prep_el["confirmation"]["libraries"] == []
    assert prep_el["confirmation"]["email"] == "bob@example.com"

    # Execute: Plex invite error fails
    async def fail_invite(**_kwargs):
        raise IntegrationError("plex", "already shared")

    monkeypatch.setattr(onboarding, "invite_plex_user", fail_invite)
    assert (
        await execute_admin_invite_plex_user(
            ctx, {"identifier": "alice_plex", "send_plex_invite": True}
        )
    )["ok"] is False

    # Execute: Plex invite succeeds & resolves email -> welcome email succeeds
    sent_emails = []

    async def ok_invite(identifier, library_section_ids=None):
        return {"status": "invited", "email": "alice@example.com"}

    async def ok_email(addr):
        sent_emails.append(addr)

    monkeypatch.setattr(onboarding, "invite_plex_user", ok_invite)
    monkeypatch.setattr(onboarding, "send_welcome_email", ok_email)

    owner.locale = "en"
    exec_both = await execute_admin_invite_plex_user(
        ctx,
        {
            "identifier": "alice_plex",
            "send_plex_invite": True,
            "send_welcome_email": True,
            "library_section_ids": [1],
        },
    )
    assert exec_both["ok"] is True
    assert exec_both["plex_invited"] is True
    assert exec_both["email_sent"] is True
    assert exec_both["resolved_email"] == "alice@example.com"
    assert sent_emails == ["alice@example.com"]

    # Execute: email-only missing email fails; email-only SMTP error fails
    assert (
        await execute_admin_invite_plex_user(
            ctx,
            {
                "identifier": "noemail",
                "send_plex_invite": False,
                "send_welcome_email": True,
            },
        )
    )["ok"] is False

    async def fail_email(_addr):
        raise IntegrationError("smtp", "auth failed")

    monkeypatch.setattr(onboarding, "send_welcome_email", fail_email)
    assert (
        await execute_admin_invite_plex_user(
            ctx,
            {
                "identifier": "bob@example.com",
                "email": "bob@example.com",
                "send_plex_invite": False,
                "send_welcome_email": True,
            },
        )
    )["ok"] is False

    # Execute: combined mode where welcome email fails -> ok=True with skipped note
    owner.locale = "el"
    exec_partial = await execute_admin_invite_plex_user(
        ctx,
        {
            "identifier": "alice_plex",
            "send_plex_invite": True,
            "send_welcome_email": True,
        },
    )
    assert exec_partial["ok"] is True
    assert exec_partial["plex_invited"] is True
    assert exec_partial["email_sent"] is False
    assert "παραλείφθηκε" in exec_partial["message"]


# ---------------------------------------------------------------------------
# 7. admin_revert_subtitle_timing (prepare + execute)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_prepare_and_execute_admin_revert_subtitle_timing(
    viewer, owner, db, monkeypatch
):
    assert await prepare_admin_revert_subtitle_timing(
        ToolContext(user=viewer, session=db), 1
    ) == {"error": "Admin access required."}
    assert (
        await execute_admin_revert_subtitle_timing(
            ToolContext(user=viewer, session=db), {"audit_id": 1}
        )
    )["ok"] is False

    ctx = ToolContext(user=owner, session=db)

    monkeypatch.setattr(
        type(handlers.omnisub), "configured", property(lambda self: False)
    )
    assert "error" in await prepare_admin_revert_subtitle_timing(ctx, 1)
    assert (
        await execute_admin_revert_subtitle_timing(ctx, {"audit_id": 1})
    )["ok"] is False

    monkeypatch.setattr(type(handlers.omnisub), "configured", property(lambda self: True))
    assert "was not found" in (
        await prepare_admin_revert_subtitle_timing(ctx, 999)
    )["error"]

    # Wrong kind & already reverted & missing offset
    wrong_kind = SharedMutationAudit(
        user_id=viewer.id, kind="other_kind", title="Dune"
    )
    already_rev = SharedMutationAudit(
        user_id=viewer.id,
        kind="subtitle_timing",
        title="Dune",
        reverted_at=utcnow(),
    )
    no_offset = SharedMutationAudit(
        user_id=viewer.id, kind="subtitle_timing", title="Dune", detail_json="{}"
    )
    early_audit = SharedMutationAudit(
        user_id=viewer.id,
        kind="subtitle_timing",
        title="Severance",
        media_type="show",
        detail_json=json.dumps({"amount_ms": 500, "direction": "early", "season": 1, "episode": 2}),
    )
    late_audit = SharedMutationAudit(
        user_id=viewer.id,
        kind="subtitle_timing",
        title="Heat",
        media_type="movie",
        revert_data_json=json.dumps({"amount_ms": 750, "direction": "late"}),
    )
    exact_audit = SharedMutationAudit(
        user_id=viewer.id,
        kind="subtitle_timing",
        title="Dune: Part Two",
        media_type="movie",
        revert_data_json=json.dumps(
            {
                "offset_ms": 1200,
                "item": {"title": "Dune: Part Two", "year": 2024, "tmdb_id": 693134},
            }
        ),
    )
    for row in (wrong_kind, already_rev, no_offset, early_audit, late_audit, exact_audit):
        db.add(row)
    db.commit()
    for row in (wrong_kind, already_rev, no_offset, early_audit, late_audit, exact_audit):
        db.refresh(row)

    assert "already been reverted" in (
        await prepare_admin_revert_subtitle_timing(ctx, already_rev.id)
    )["error"]
    assert "not supported" in (
        await prepare_admin_revert_subtitle_timing(ctx, wrong_kind.id)
    )["error"]
    assert "missing offset_ms" in (
        await prepare_admin_revert_subtitle_timing(ctx, no_offset.id)
    )["error"]

    prep_early = await prepare_admin_revert_subtitle_timing(ctx, early_audit.id)
    assert prep_early["confirmation"]["offset_ms"] == 500
    assert prep_early["confirmation"]["season"] == 1
    assert prep_early["confirmation"]["episode"] == 2

    prep_late = await prepare_admin_revert_subtitle_timing(ctx, late_audit.id)
    assert prep_late["confirmation"]["offset_ms"] == -750

    owner.locale = "en"
    prep_exact = await prepare_admin_revert_subtitle_timing(ctx, exact_audit.id)
    assert prep_exact["confirm_button_label"] == "Revert timing"
    assert prep_exact["confirmation"]["offset_ms"] == 1200
    assert prep_exact["confirmation"]["user"] == "nikos"

    # Execute validation errors
    assert (await execute_admin_revert_subtitle_timing(ctx, {}))["ok"] is False
    assert (
        await execute_admin_revert_subtitle_timing(ctx, {"audit_id": 999})
    )["ok"] is False
    assert (
        await execute_admin_revert_subtitle_timing(ctx, {"audit_id": already_rev.id})
    )["ok"] is False
    assert (
        await execute_admin_revert_subtitle_timing(ctx, {"audit_id": wrong_kind.id})
    )["ok"] is False

    # OmnisubError handling
    async def fail_shift(_item, _season, _ep, _offset):
        raise OmnisubError("subtitle_not_found", "No subtitle found")

    monkeypatch.setattr(subtitles, "shift_timing", fail_shift)
    res_err = await execute_admin_revert_subtitle_timing(ctx, prep_exact["confirmation"])
    assert res_err["ok"] is False

    # Happy path
    shifted = []

    async def ok_shift(item, season, ep, offset):
        shifted.append((item["title"], season, ep, offset))
        return {"shifted": True}

    monkeypatch.setattr(subtitles, "shift_timing", ok_shift)
    owner.locale = "el"
    res_ok = await execute_admin_revert_subtitle_timing(ctx, prep_exact["confirmation"])
    assert res_ok["ok"] is True
    assert res_ok["offset_ms"] == -1200
    assert shifted == [("Dune: Part Two", None, None, -1200)]
    assert "Επαναφέρθηκε" in res_ok["message"]

    db.refresh(exact_audit)
    assert exact_audit.reverted_at is not None
    assert exact_audit.reverted_by_user_id == owner.id
