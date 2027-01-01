"""Targeted tests for the shared Owner Ops service (`app.services.admin_ops`).

Verifies:
1. Module boundary invariants (no FastAPI/agent imports in `admin_ops.py`, zero
   `app.routers.admin` imports in `app/agent/handlers.py`, single shared
   `empty_list`/`empty_dict` definition across `backend/app/`).
2. Parity across REST router (`app.routers.admin`) and AI Concierge agent
   (`app.agent.handlers`) for:
   - Stuck-download remediation (including fast-path season-pack secondary queue
     deletion and qBittorrent `IntegrationError` handling).
   - Subtitle timing revert (read-only preview + execution + audit stamping +
     OmnisubError handling).
   - Plex user invite + welcome email (email fallback + partial-success reporting).
   - Escalation reply (status/reply update + conditional push notification).
"""

from __future__ import annotations

import ast
import json
import logging
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient
from sqlmodel import Session

from app import push, subtitles
from app.agent.handlers import (
    ToolContext,
    execute_admin_fix_stuck_download,
    execute_admin_invite_plex_user,
    execute_admin_reply_escalation,
    execute_admin_review_pulsarr_approval,
    execute_admin_revert_subtitle_timing,
    prepare_admin_revert_subtitle_timing,
)
from app.integrations import onboarding
from app.integrations.arr import radarr, sonarr
from app.integrations.base import (
    CircuitBreakerOpenError,
    IntegrationError,
    ServiceMaintenanceError,
)
from app.integrations.omnisub import OmnisubError, omnisub
from app.integrations.pulsarr import pulsarr
from app.integrations.qbittorrent import qbittorrent
from app.models import Escalation, EscalationStatus, SharedMutationAudit, User
from app.services import admin_ops
from app.services.admin_ops import AdminOpsError

BACKEND_APP_DIR = Path(__file__).resolve().parents[1] / "app"


# ---------------------------------------------------------------------------
# 1. Architectural boundary invariants
# ---------------------------------------------------------------------------


def test_admin_ops_service_has_no_fastapi_or_agent_imports():
    source = (BACKEND_APP_DIR / "services" / "admin_ops.py").read_text(encoding="utf-8")
    tree = ast.parse(source)
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                assert not alias.name.startswith("fastapi")
                assert not alias.name.startswith("app.agent")
        elif isinstance(node, ast.ImportFrom):
            mod = node.module or ""
            assert not mod.startswith("fastapi")
            assert not mod.startswith("app.agent")


def test_agent_handlers_has_zero_admin_router_imports():
    source = (BACKEND_APP_DIR / "agent" / "handlers.py").read_text(encoding="utf-8")
    tree = ast.parse(source)
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                assert alias.name != "app.routers.admin"
        elif isinstance(node, ast.ImportFrom):
            assert node.module != "app.routers.admin"


def test_single_empty_list_and_empty_dict_definition_across_app():
    empty_list_defs: list[str] = []
    empty_dict_defs: list[str] = []
    for path in sorted(BACKEND_APP_DIR.rglob("*.py")):
        tree = ast.parse(path.read_text(encoding="utf-8"))
        for node in ast.walk(tree):
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                if node.name in {"empty_list", "_empty_list"}:
                    empty_list_defs.append(f"{path.relative_to(BACKEND_APP_DIR)}:{node.name}")
                elif node.name in {"empty_dict", "_empty_dict"}:
                    empty_dict_defs.append(f"{path.relative_to(BACKEND_APP_DIR)}:{node.name}")
    assert empty_list_defs == ["async_utils.py:empty_list"]
    assert empty_dict_defs == ["async_utils.py:empty_dict"]


# ---------------------------------------------------------------------------
# 2. Download remediation parity (router + agent)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_download_remediation_season_pack_fast_path_and_qbit_error_parity(
    as_owner: TestClient,
    owner: User,
    db: Session,
    monkeypatch: pytest.MonkeyPatch,
):
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(qbittorrent), "configured", property(lambda self: True))

    blocklisted_calls: list[tuple[int, list[int] | None, int | None, list[int] | None]] = []

    async def fake_blocklist_and_research(
        qid: int,
        *,
        queue_ids=None,
        item_id=None,
        episode_ids=None,
    ):
        blocklisted_calls.append((qid, queue_ids, item_id, episode_ids))
        return {"ok": True, "deleted": True, "searched": True}

    monkeypatch.setattr(sonarr, "blocklist_and_research", fake_blocklist_and_research)

    # Router fast path passes all season-pack queue_ids together to blocklist_and_research.
    resp = as_owner.post(
        "/api/admin/downloads/remediate",
        json={
            "action": "blocklist_and_research",
            "media_type": "show",
            "queue_id": 101,
            "queue_ids": [101, 102, 103],
            "item_id": 55,
            "episode_ids": [201, 202, 203],
        },
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["ok"] is True
    assert body["service"] == "sonarr"
    assert body["queue_ids"] == [101, 102, 103]
    assert blocklisted_calls == [(101, [101, 102, 103], 55, [201, 202, 203])]

    # Agent execute path performs identical season-pack cleanup.
    blocklisted_calls.clear()
    ctx = ToolContext(user=owner, session=db)
    agent_res = await execute_admin_fix_stuck_download(
        ctx,
        {
            "action": "blocklist_and_research",
            "title": "Severance",
            "media_type": "show",
            "queue_id": 101,
            "queue_ids": [101, 102, 103],
            "item_id": 55,
            "episode_ids": [201, 202, 203],
        },
    )
    assert agent_res["ok"] is True
    assert agent_res["service"] == "sonarr"
    assert blocklisted_calls == [(101, [101, 102, 103], 55, [201, 202, 203])]

    # qBittorrent IntegrationError is handled cleanly on both router (502) and agent ({ok: False}).
    async def fail_resume(_hash: str):
        raise IntegrationError("qbittorrent", "connection refused")

    monkeypatch.setattr(qbittorrent, "resume_torrent", fail_resume)

    router_err = as_owner.post(
        "/api/admin/downloads/remediate",
        json={"action": "resume_torrent", "torrent_hash": "deadbeef"},
    )
    assert router_err.status_code == 502

    agent_err = await execute_admin_fix_stuck_download(
        ctx,
        {"action": "resume_torrent", "title": "Dune", "torrent_hash": "deadbeef"},
    )
    assert agent_err["ok"] is False
    assert "qbittorrent" in agent_err["message"].lower()


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["direct", "lookup"])
async def test_remediate_download_blocklist_season_pack_and_empty_episodes_parity(
    mode: str,
    monkeypatch: pytest.MonkeyPatch,
):
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(radarr), "configured", property(lambda self: False))

    events: list[tuple[str, Any]] = []

    async def fake_get_queue():
        return [
            {
                "id": 101,
                "downloadId": "PACKHASH",
                "seriesId": 55,
                "episodeId": 201,
                "series": {"id": 55, "title": "Severance"},
            },
            {
                "id": 102,
                "downloadId": "PACKHASH",
                "seriesId": 55,
                "episodeId": 202,
                "series": {"id": 55, "title": "Severance"},
            },
            {
                "id": 103,
                "downloadId": "PACKHASH",
                "seriesId": 55,
                "episodeId": 203,
                "series": {"id": 55, "title": "Severance"},
            },
        ]

    async def fake_blocklist_and_research(
        qid: int,
        *,
        queue_ids=None,
        item_id=None,
        episode_ids=None,
    ):
        events.append(("blocklist", (qid, queue_ids, item_id, episode_ids)))
        return {"ok": True, "searched": True}

    monkeypatch.setattr(sonarr, "get_queue", fake_get_queue)
    monkeypatch.setattr(sonarr, "blocklist_and_research", fake_blocklist_and_research)

    if mode == "direct":
        res = await admin_ops.remediate_download(
            action="blocklist_and_research",
            media_type="show",
            queue_id=101,
            queue_ids=[101, 102, 103],
            item_id=55,
            episode_ids=[201, 202, 203],
        )
    else:
        res = await admin_ops.remediate_download(
            action="blocklist_and_research",
            torrent_hash="packhash",
        )

    assert res == {
        "ok": True,
        "action": "blocklist_and_research",
        "service": "sonarr",
        "queue_ids": [101, 102, 103],
        "result": {"ok": True, "searched": True},
    }
    assert events == [
        ("blocklist", (101, [101, 102, 103], 55, [201, 202, 203])),
    ]

    # Empty episode_ids normalizes to None on both paths.
    events.clear()
    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: False))

    async def fake_radarr_queue():
        return [{"id": 301, "downloadId": "MOVIEHASH", "movieId": 77, "movie": {"id": 77, "title": "Dune"}}]

    monkeypatch.setattr(radarr, "get_queue", fake_radarr_queue)
    monkeypatch.setattr(radarr, "blocklist_and_research", fake_blocklist_and_research)

    if mode == "direct":
        movie_res = await admin_ops.remediate_download(
            action="blocklist_and_research",
            media_type="movie",
            queue_id=301,
            item_id=77,
            episode_ids=[],
        )
    else:
        movie_res = await admin_ops.remediate_download(
            action="blocklist_and_research",
            torrent_hash="moviehash",
            episode_ids=[],
        )

    assert movie_res["service"] == "radarr"
    assert movie_res["queue_ids"] == [301]
    assert events == [("blocklist", (301, None, 77, None))]


@pytest.mark.asyncio
async def test_remediate_download_fast_path_resolves_sonarr_siblings_by_hash(
    monkeypatch: pytest.MonkeyPatch,
):
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(radarr), "configured", property(lambda self: False))

    events: list[tuple[str, Any]] = []
    queue_calls = 0

    async def fake_get_queue():
        nonlocal queue_calls
        queue_calls += 1
        return [
            {
                "id": 102,
                "downloadId": "PACKHASH",
                "seriesId": 55,
                "episodeId": 202,
            },
            {
                "id": 101,
                "downloadId": "packhash",
                "seriesId": 55,
                "episodeId": 201,
            },
            {
                "id": 103,
                "downloadId": "  PACKHASH  ",
                "seriesId": 55,
                "episode": {"id": 203},
            },
            {
                "id": 999,
                "downloadId": "OTHERHASH",
                "seriesId": 99,
                "episodeId": 999,
            },
        ]

    async def fake_blocklist_and_research(
        qid: int,
        *,
        queue_ids=None,
        item_id=None,
        episode_ids=None,
    ):
        events.append(("blocklist", (qid, queue_ids, item_id, episode_ids)))
        return {"ok": True, "deleted": True, "searched": True}

    monkeypatch.setattr(sonarr, "get_queue", fake_get_queue)
    monkeypatch.setattr(sonarr, "blocklist_and_research", fake_blocklist_and_research)

    # Caller omits queue_ids; primary queue_id stays first, siblings and missing episodes are collected.
    res = await admin_ops.remediate_download(
        action="blocklist_and_research",
        media_type="show",
        queue_id=101,
        torrent_hash="PackHash",
        item_id=55,
        episode_ids=[201],
    )

    assert queue_calls == 1
    assert res["queue_ids"] == [101, 102, 103]
    assert events == [
        ("blocklist", (101, [101, 102, 103], 55, [201, 202, 203])),
    ]

    # When caller already provides multiple queue_ids, Sonarr get_queue is NOT called again.
    events.clear()
    queue_calls = 0
    res_multi = await admin_ops.remediate_download(
        action="blocklist_and_research",
        media_type="show",
        queue_id=101,
        queue_ids=[102, 101, 103, 102],
        torrent_hash="packhash",
        item_id=55,
        episode_ids=[201, 202, 203],
    )
    assert queue_calls == 0
    assert res_multi["queue_ids"] == [101, 102, 103]

    # When allow_queue_lookup=False, Sonarr get_queue is NOT called even if queue_ids is omitted.
    events.clear()
    queue_calls = 0
    res_no_lookup = await admin_ops.remediate_download(
        action="blocklist_and_research",
        media_type="show",
        queue_id=101,
        torrent_hash="packhash",
        item_id=55,
        allow_queue_lookup=False,
    )
    assert queue_calls == 0
    assert res_no_lookup["queue_ids"] == [101]
    assert events == [("blocklist", (101, None, 55, None))]


@pytest.mark.asyncio
async def test_remediate_download_fast_path_sibling_lookup_error_falls_back(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
):
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(radarr), "configured", property(lambda self: False))

    events: list[tuple[str, Any]] = []

    async def fail_get_queue():
        raise IntegrationError("sonarr", "Sonarr timeout", status_code=504)

    async def fake_delete_queue_item(qid: int, *, remove_from_client: bool = True, blocklist: bool = True):
        events.append(("delete", qid))

    async def fake_blocklist_and_research(qid: int, *, item_id=None, episode_ids=None):
        events.append(("blocklist", (qid, item_id, episode_ids)))
        return {"ok": True, "deleted": True, "searched": False}

    monkeypatch.setattr(sonarr, "get_queue", fail_get_queue)
    monkeypatch.setattr(sonarr, "delete_queue_item", fake_delete_queue_item)
    monkeypatch.setattr(sonarr, "blocklist_and_research", fake_blocklist_and_research)

    with caplog.at_level("WARNING"):
        res = await admin_ops.remediate_download(
            action="blocklist_and_research",
            media_type="show",
            queue_id=101,
            torrent_hash="packhash",
            item_id=55,
        )

    assert res["ok"] is True
    assert res["queue_ids"] == [101]
    assert res["result"]["searched"] is False
    assert events == [("blocklist", (101, 55, None))]
    assert any("sibling lookup" in rec.getMessage().lower() for rec in caplog.records)


@pytest.mark.asyncio
async def test_remediate_download_fast_path_movie_skips_queue_lookup(
    monkeypatch: pytest.MonkeyPatch,
):
    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: False))

    async def fail_if_called():
        raise AssertionError("radarr.get_queue should not be called on fast path")

    async def fake_blocklist_and_research(qid: int, *, item_id=None, episode_ids=None):
        return {"ok": True, "deleted": True, "searched": True, "queue_id": qid}

    monkeypatch.setattr(radarr, "get_queue", fail_if_called)
    monkeypatch.setattr(radarr, "blocklist_and_research", fake_blocklist_and_research)

    res = await admin_ops.remediate_download(
        action="blocklist_and_research",
        media_type="movie",
        queue_id=301,
        torrent_hash="moviehash",
        item_id=77,
    )
    assert res["ok"] is True
    assert res["queue_ids"] == [301]


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["direct", "lookup"])
@pytest.mark.parametrize("fail_stage", ["delete", "blocklist"])
async def test_remediate_download_blocklist_integration_error_parity(
    mode: str,
    fail_stage: str,
    monkeypatch: pytest.MonkeyPatch,
):
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(radarr), "configured", property(lambda self: False))

    upstream_err = IntegrationError("sonarr", "Sonarr 502 bad gateway", status_code=502)

    async def fake_get_queue():
        return [
            {"id": 101, "downloadId": "PACKHASH", "seriesId": 55, "episodeId": 201},
            {"id": 102, "downloadId": "PACKHASH", "seriesId": 55, "episodeId": 202},
        ]

    async def fake_delete_queue_item(qid: int, *, remove_from_client: bool = True, blocklist: bool = True):
        if fail_stage == "delete":
            raise upstream_err
        return True

    async def fake_blocklist_and_research(
        qid: int,
        *,
        queue_ids=None,
        item_id=None,
        episode_ids=None,
    ):
        raise upstream_err

    monkeypatch.setattr(sonarr, "get_queue", fake_get_queue)
    if fail_stage == "delete":
        monkeypatch.setattr(sonarr, "delete_queue_item", fake_delete_queue_item)
    else:
        monkeypatch.setattr(sonarr, "blocklist_and_research", fake_blocklist_and_research)

    kwargs: dict[str, Any] = (
        {
            "action": "blocklist_and_research",
            "media_type": "show",
            "queue_id": 101,
            "queue_ids": [101, 102],
            "item_id": 55,
            "episode_ids": [201, 202],
        }
        if mode == "direct"
        else {
            "action": "blocklist_and_research",
            "torrent_hash": "packhash",
        }
    )

    with pytest.raises(AdminOpsError) as exc_info:
        await admin_ops.remediate_download(**kwargs)

    assert exc_info.value.category == "upstream"
    assert exc_info.value.error_code == "blocklist_failed"
    assert exc_info.value.public_message == upstream_err.public_message
    assert exc_info.value.cause is upstream_err


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["direct", "lookup"])
async def test_remediate_download_blocklist_non_ok_response_parity(
    mode: str,
    monkeypatch: pytest.MonkeyPatch,
):
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(radarr), "configured", property(lambda self: False))

    async def fake_get_queue():
        return [{"id": 101, "downloadId": "PACKHASH", "seriesId": 55, "episodeId": 201}]

    async def fake_blocklist_and_research(qid: int, *, item_id=None, episode_ids=None):
        return {"ok": False}

    monkeypatch.setattr(sonarr, "get_queue", fake_get_queue)
    monkeypatch.setattr(sonarr, "blocklist_and_research", fake_blocklist_and_research)

    kwargs: dict[str, Any] = (
        {
            "action": "blocklist_and_research",
            "media_type": "show",
            "queue_id": 101,
            "item_id": 55,
            "episode_ids": [201],
        }
        if mode == "direct"
        else {
            "action": "blocklist_and_research",
            "torrent_hash": "packhash",
        }
    )

    with pytest.raises(AdminOpsError) as exc_info:
        await admin_ops.remediate_download(**kwargs)

    assert exc_info.value.category == "upstream"
    assert exc_info.value.error_code == "blocklist_failed"
    assert exc_info.value.message == "Failed to blocklist queue item"


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["direct", "lookup"])
async def test_remediate_download_season_pack_uses_bulk_delete_and_limits_cache_clears(
    mode: str,
    monkeypatch: pytest.MonkeyPatch,
):
    """Multi-episode season pack remediation uses one /api/v3/queue/bulk call for all queue IDs
    and a single get_queue cache clear."""
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(radarr), "configured", property(lambda self: False))

    qids = [101, 102, 103, 104, 105]
    ep_ids = [201, 202, 203, 204, 205]
    queue_records = [
        {
            "id": qid,
            "downloadId": "PACKHASH",
            "seriesId": 55,
            "episodeId": eid,
            "series": {"id": 55, "title": "Severance"},
        }
        for qid, eid in zip(qids, ep_ids)
    ]

    requests_made: list[tuple[str, str, dict | None, Any]] = []
    cache_clears = 0

    orig_cache_clear = type(sonarr).get_queue.cache_clear
    orig_cache_clear()

    def count_cache_clear():
        nonlocal cache_clears
        cache_clears += 1
        orig_cache_clear()

    async def fake_request(method: str, path: str, *, params=None, json=None, **_kwargs):
        requests_made.append((method, path, params, json))
        if method == "GET" and path == "/api/v3/queue":
            return {"records": queue_records}
        if method == "POST" and path == "/api/v3/command":
            return {"id": 9001, "name": "EpisodeSearch"}
        return None

    monkeypatch.setattr(sonarr, "request", fake_request)
    monkeypatch.setattr(type(sonarr).get_queue, "cache_clear", count_cache_clear)

    if mode == "direct":
        res = await admin_ops.remediate_download(
            action="blocklist_and_research",
            media_type="show",
            queue_id=qids[0],
            queue_ids=qids,
            item_id=55,
            episode_ids=ep_ids,
        )
    else:
        res = await admin_ops.remediate_download(
            action="blocklist_and_research",
            torrent_hash="packhash",
        )

    assert res["ok"] is True
    assert res["service"] == "sonarr"
    assert res["queue_ids"] == qids
    assert res["result"]["ok"] is True
    assert res["result"]["searched"] is True

    delete_requests = [req for req in requests_made if req[0] == "DELETE"]
    assert delete_requests == [
        (
            "DELETE",
            "/api/v3/queue/bulk",
            {"removeFromClient": "true", "blocklist": "true"},
            {"ids": qids},
        ),
    ]
    assert cache_clears == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("status_code", [404, 405])
async def test_remediate_download_season_pack_bulk_delete_404_or_405_fallback(
    status_code: int,
    monkeypatch: pytest.MonkeyPatch,
):
    """HTTP 404/405 on /api/v3/queue/bulk falls back to deleting the primary item first,
    then secondary items individually, before triggering one replacement search."""
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(radarr), "configured", property(lambda self: False))

    qids = [101, 102, 103, 104]
    ep_ids = [201, 202, 203, 204]
    bulk_calls = 0
    single_delete_paths: list[tuple[str, dict | None]] = []
    command_calls: list[Any] = []

    async def fake_request(method: str, path: str, *, params=None, json=None, **_kwargs):
        nonlocal bulk_calls
        if method == "DELETE" and path == "/api/v3/queue/bulk":
            bulk_calls += 1
            raise IntegrationError("sonarr", f"HTTP {status_code}", status_code=status_code)
        if method == "DELETE":
            single_delete_paths.append((path, params))
            return None
        if method == "POST" and path == "/api/v3/command":
            command_calls.append(json)
            return {"id": 9002, "name": "EpisodeSearch"}
        return None

    monkeypatch.setattr(sonarr, "request", fake_request)

    res = await admin_ops.remediate_download(
        action="blocklist_and_research",
        media_type="show",
        queue_id=qids[0],
        queue_ids=qids,
        item_id=55,
        episode_ids=ep_ids,
    )

    assert res["ok"] is True
    assert res["queue_ids"] == qids
    assert bulk_calls == 1
    # Primary item (qids[0]) is deleted first, followed by secondary items.
    assert len(single_delete_paths) == len(qids)
    assert single_delete_paths[0] == (
        f"/api/v3/queue/{qids[0]}",
        {"removeFromClient": "true", "blocklist": "true"},
    )
    assert sorted(path for path, _ in single_delete_paths[1:]) == sorted(
        f"/api/v3/queue/{qid}" for qid in qids[1:]
    )
    assert all(
        params == {"removeFromClient": "true", "blocklist": "true"}
        for _, params in single_delete_paths
    )
    assert command_calls == [{"name": "EpisodeSearch", "episodeIds": ep_ids}]


@pytest.mark.asyncio
async def test_remediate_download_season_pack_fallback_ignores_secondary_404_and_triggers_one_research(
    as_owner: TestClient,
    monkeypatch: pytest.MonkeyPatch,
):
    """When bulk delete falls back to single-item deletes and removing the shared torrent
    already cleared sibling records (HTTP 404), remediation succeeds and triggers one search."""
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(radarr), "configured", property(lambda self: False))

    qids = [101, 102, 103]
    ep_ids = [201, 202, 203]
    delete_paths: list[str] = []
    command_calls: list[Any] = []

    async def fake_request(method: str, path: str, *, params=None, json=None, **_kwargs):
        if method == "DELETE" and path == "/api/v3/queue/bulk":
            raise IntegrationError("sonarr", "HTTP 404", status_code=404)
        if method == "DELETE":
            delete_paths.append(path)
            if path in {"/api/v3/queue/102", "/api/v3/queue/103"}:
                raise IntegrationError("sonarr", "HTTP 404: Not Found", status_code=404)
            return None
        if method == "POST" and path == "/api/v3/command":
            command_calls.append(json)
            return {"id": 9003, "name": "EpisodeSearch"}
        return None

    monkeypatch.setattr(sonarr, "request", fake_request)

    resp = as_owner.post(
        "/api/admin/downloads/remediate",
        json={
            "action": "blocklist_and_research",
            "media_type": "show",
            "queue_id": 101,
            "queue_ids": qids,
            "item_id": 55,
            "episode_ids": ep_ids,
        },
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["ok"] is True
    assert body["deleted"] is True
    assert body["searched"] is True
    assert body["queue_ids"] == qids
    assert delete_paths[0] == "/api/v3/queue/101"
    assert sorted(delete_paths[1:]) == ["/api/v3/queue/102", "/api/v3/queue/103"]
    assert command_calls == [{"name": "EpisodeSearch", "episodeIds": ep_ids}]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("failing_path", "status_code"),
    [
        ("/api/v3/queue/101", 404),
        ("/api/v3/queue/102", 500),
    ],
    ids=["primary_404", "secondary_500"],
)
async def test_remediate_download_season_pack_fallback_propagates_primary_404_and_secondary_500(
    as_owner: TestClient,
    monkeypatch: pytest.MonkeyPatch,
    failing_path: str,
    status_code: int,
):
    """Primary 404 and secondary non-404 errors must still fail remediation without searching."""
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(radarr), "configured", property(lambda self: False))

    command_called = False

    async def fake_request(method: str, path: str, *, params=None, json=None, **_kwargs):
        nonlocal command_called
        if method == "DELETE" and path == "/api/v3/queue/bulk":
            raise IntegrationError("sonarr", "HTTP 405", status_code=405)
        if method == "DELETE" and path == failing_path:
            raise IntegrationError("sonarr", f"HTTP {status_code}", status_code=status_code)
        if method == "DELETE":
            return None
        if method == "POST" and path == "/api/v3/command":
            command_called = True
            return {"id": 9004}
        return None

    monkeypatch.setattr(sonarr, "request", fake_request)

    resp = as_owner.post(
        "/api/admin/downloads/remediate",
        json={
            "action": "blocklist_and_research",
            "media_type": "show",
            "queue_id": 101,
            "queue_ids": [101, 102],
            "item_id": 55,
            "episode_ids": [201, 202],
        },
    )
    assert resp.status_code == 502
    assert command_called is False


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "search_exc",
    [
        IntegrationError("sonarr", "HTTP 500: search failed", status_code=500),
        IntegrationError("sonarr", "timed out: request deadline exceeded"),
        TimeoutError("request deadline exceeded"),
    ],
    ids=["http_500", "deadline_integration_error", "timeout_error"],
)
async def test_remediate_download_post_delete_research_failure_returns_partial_success(
    as_owner: TestClient,
    owner: User,
    db: Session,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    search_exc: Exception,
):
    """Post-delete _trigger_research errors log via log_integration_failure and return
    HTTP 200 with ok=True, deleted=True, searched=False (and partial warning in chat)."""
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(radarr), "configured", property(lambda self: False))

    async def fake_request(method: str, path: str, *, params=None, json=None, **_kwargs):
        if method == "DELETE":
            return None
        if method == "POST" and path == "/api/v3/command":
            raise search_exc
        return None

    monkeypatch.setattr(sonarr, "request", fake_request)

    with caplog.at_level(logging.WARNING, logger="app.integrations.arr"):
        resp = as_owner.post(
            "/api/admin/downloads/remediate",
            json={
                "action": "blocklist_and_research",
                "media_type": "show",
                "queue_id": 101,
                "queue_ids": [101, 102],
                "item_id": 55,
                "episode_ids": [201, 202],
            },
        )

    assert resp.status_code == 200
    body = resp.json()
    assert body["ok"] is True
    assert body["deleted"] is True
    assert body["searched"] is False
    assert body["command"] is None
    assert any("replacement search failed" in r.getMessage().lower() for r in caplog.records)

    ctx = ToolContext(user=owner, session=db)
    agent_res = await execute_admin_fix_stuck_download(
        ctx,
        {
            "action": "blocklist_and_research",
            "title": "Severance",
            "media_type": "show",
            "queue_id": 101,
            "queue_ids": [101, 102],
            "item_id": 55,
            "episode_ids": [201, 202],
        },
    )
    assert agent_res["ok"] is True
    assert agent_res["result"]["deleted"] is True
    assert agent_res["result"]["searched"] is False
    assert "fresh search could not start" in agent_res["message"].lower()


@pytest.mark.asyncio
@pytest.mark.parametrize("action", ["resume_torrent", "reannounce_torrent"])
@pytest.mark.parametrize(
    ("upstream_exc", "expected_snippet"),
    [
        (IntegrationError("qbittorrent", "HTTP 403: Forbidden", status_code=403), "403"),
        (IntegrationError("qbittorrent", "HTTP 500: internal failure", status_code=500), "500"),
        (IntegrationError("qbittorrent", "timed out: request deadline exceeded"), "timed out"),
    ],
    ids=["http_403", "http_500", "timeout_or_deadline"],
)
async def test_remediate_download_qbittorrent_upstream_errors_preserve_diagnostics(
    as_owner: TestClient,
    owner: User,
    db: Session,
    monkeypatch: pytest.MonkeyPatch,
    action: str,
    upstream_exc: IntegrationError,
    expected_snippet: str,
):
    """Real QBittorrentClient.resume_torrent and reannounce_torrent propagate IntegrationError
    through admin_ops and _raise_http_error so HTTP 502 and chat keep upstream diagnostics."""
    monkeypatch.setattr(type(qbittorrent), "configured", property(lambda self: True))

    async def fail_request_qb(*_args, **_kwargs):
        raise upstream_exc

    monkeypatch.setattr(qbittorrent, "request_qb", fail_request_qb)

    with pytest.raises(AdminOpsError) as exc_info:
        await admin_ops.remediate_download(action=action, torrent_hash="deadbeef")
    assert exc_info.value.cause is upstream_exc
    assert exc_info.value.public_message == upstream_exc.public_message
    assert exc_info.value.error_code == "qbittorrent_action_failed"

    resp = as_owner.post(
        "/api/admin/downloads/remediate",
        json={"action": action, "torrent_hash": "deadbeef"},
    )
    assert resp.status_code == 502
    body = resp.json()
    assert body["error_code"] == "qbittorrent_action_failed"
    assert body["detail"] == upstream_exc.public_message
    detail = body["detail"].lower()
    assert "qbittorrent" in detail
    assert expected_snippet in detail

    ctx = ToolContext(user=owner, session=db)
    agent_res = await execute_admin_fix_stuck_download(
        ctx,
        {"action": action, "title": "Dune", "torrent_hash": "deadbeef"},
    )
    assert agent_res["ok"] is False
    assert agent_res["error_code"] == "qbittorrent_action_failed"
    assert "qbittorrent" in agent_res["message"].lower()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "exc_factory",
    [
        lambda: IntegrationError("sonarr", "Sonarr 500 internal error", status_code=500),
        lambda: ServiceMaintenanceError("sonarr"),
        lambda: CircuitBreakerOpenError("sonarr", retry_after=30),
    ],
)
async def test_remediate_download_season_pack_bulk_delete_propagates_non_fallback_error(
    exc_factory,
    monkeypatch: pytest.MonkeyPatch,
):
    """Non-404/405 IntegrationErrors on /api/v3/queue/bulk do not fall back and wrap into
    AdminOpsError(error_code='blocklist_failed')."""
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(radarr), "configured", property(lambda self: False))

    upstream_err = exc_factory()
    single_delete_called = False

    async def fake_request(method: str, path: str, **_kwargs):
        nonlocal single_delete_called
        if method == "DELETE" and path == "/api/v3/queue/bulk":
            raise upstream_err
        single_delete_called = True
        return None

    monkeypatch.setattr(sonarr, "request", fake_request)

    with pytest.raises(AdminOpsError) as exc_info:
        await admin_ops.remediate_download(
            action="blocklist_and_research",
            media_type="show",
            queue_id=101,
            queue_ids=[101, 102, 103],
            item_id=55,
            episode_ids=[201, 202, 203],
        )

    assert single_delete_called is False
    assert exc_info.value.category == "upstream"
    assert exc_info.value.error_code == "blocklist_failed"
    assert exc_info.value.public_message == upstream_err.public_message
    assert exc_info.value.cause is upstream_err


# ---------------------------------------------------------------------------
# 3. Subtitle timing revert parity (router + agent)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_subtitle_timing_revert_router_and_agent_parity(
    as_owner: TestClient,
    owner: User,
    viewer: User,
    db: Session,
    monkeypatch: pytest.MonkeyPatch,
):
    monkeypatch.setattr(type(omnisub), "configured", property(lambda self: True))

    shifts: list[tuple[str, int | None, int | None, int]] = []

    async def ok_shift(item, season, episode, offset_ms):
        shifts.append((item["title"], season, episode, offset_ms))
        return {"shifted": True}

    monkeypatch.setattr(subtitles, "shift_timing", ok_shift)

    audit_router = SharedMutationAudit(
        user_id=viewer.id,
        kind="subtitle_timing",
        title="Dune",
        media_type="movie",
        detail_json=json.dumps({"amount_ms": 600, "direction": "early"}),
    )
    audit_agent = SharedMutationAudit(
        user_id=viewer.id,
        kind="subtitle_timing",
        title="Severance",
        media_type="show",
        revert_data_json=json.dumps({"offset_ms": -800, "season": 1, "episode": 4}),
    )
    db.add(audit_router)
    db.add(audit_agent)
    db.commit()
    db.refresh(audit_router)
    db.refresh(audit_agent)

    # Router revert
    r_resp = as_owner.post(f"/api/admin/shared-mutations/{audit_router.id}/revert")
    assert r_resp.status_code == 200
    assert r_resp.json()["offset_ms"] == -600
    assert shifts[-1] == ("Dune", None, None, -600)
    db.refresh(audit_router)
    assert audit_router.reverted_at is not None
    assert audit_router.reverted_by_user_id == owner.id

    # Agent prepare + execute revert
    ctx = ToolContext(user=owner, session=db)
    prep = await prepare_admin_revert_subtitle_timing(ctx, audit_agent.id)
    assert prep["confirmation"]["offset_ms"] == -800
    assert prep["confirmation"]["season"] == 1
    assert prep["confirmation"]["episode"] == 4

    exec_res = await execute_admin_revert_subtitle_timing(ctx, prep["confirmation"])
    assert exec_res["ok"] is True
    assert exec_res["offset_ms"] == 800
    assert shifts[-1] == ("Severance", 1, 4, 800)
    db.refresh(audit_agent)
    assert audit_agent.reverted_at is not None
    assert audit_agent.reverted_by_user_id == owner.id

    # OmnisubError maps to 502 in router and localized error in agent
    audit_err = SharedMutationAudit(
        user_id=viewer.id,
        kind="subtitle_timing",
        title="Heat",
        media_type="movie",
        detail_json=json.dumps({"offset_ms": 500}),
    )
    db.add(audit_err)
    db.commit()
    db.refresh(audit_err)

    async def fail_shift(_item, _s, _e, _o):
        raise OmnisubError("subtitle_not_found", "No subtitle found")

    monkeypatch.setattr(subtitles, "shift_timing", fail_shift)
    assert as_owner.post(f"/api/admin/shared-mutations/{audit_err.id}/revert").status_code == 502
    agent_fail = await execute_admin_revert_subtitle_timing(ctx, {"audit_id": audit_err.id})
    assert agent_fail["ok"] is False


# ---------------------------------------------------------------------------
# 4. Plex invite & welcome email parity (router + agent)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_plex_invite_email_fallback_and_partial_success_parity(
    as_owner: TestClient,
    owner: User,
    db: Session,
    monkeypatch: pytest.MonkeyPatch,
):
    async def fake_invite(*, identifier: str, library_section_ids=None):
        return {"status": "invited", "username": identifier, "email": f"{identifier}@example.com"}

    async def fail_email(_recipient: str, **_kwargs):
        raise IntegrationError("smtp", "SMTP down")

    monkeypatch.setattr(onboarding, "invite_plex_user", fake_invite)
    monkeypatch.setattr(onboarding, "send_welcome_email", fail_email)

    # Partial success: Plex invite succeeds, welcome email fails -> both surfaces report ok=True, email_sent=False
    r_resp = as_owner.post(
        "/api/admin/users/invite",
        json={"identifier": "alex", "send_plex_invite": True, "send_welcome_email": True},
    )
    assert r_resp.status_code == 200
    r_body = r_resp.json()
    assert r_body["plex_invited"] is True
    assert r_body["resolved_email"] == "alex@example.com"
    assert r_body["email_sent"] is False
    assert r_body["email_reason"] == "send_failed"

    ctx = ToolContext(user=owner, session=db)
    a_res = await execute_admin_invite_plex_user(
        ctx,
        {"identifier": "alex", "send_plex_invite": True, "send_welcome_email": True},
    )
    assert a_res["ok"] is True
    assert a_res["plex_invited"] is True
    assert a_res["resolved_email"] == "alex@example.com"
    assert a_res["email_sent"] is False
    assert "skipped" in a_res["message"]


def test_admin_unprocessable_error_maps_to_http_422(
    as_owner: TestClient,
    monkeypatch: pytest.MonkeyPatch,
):
    from app.routers import admin as admin_router

    assert admin_router._ERROR_STATUS_MAP["unprocessable"] == 422

    err_422 = IntegrationError("plex", "Invalid Plex invite payload", status_code=422)

    async def fail_422(*, identifier: str, library_section_ids=None):
        raise err_422

    monkeypatch.setattr(onboarding, "invite_plex_user", fail_422)

    resp = as_owner.post(
        "/api/admin/users/invite",
        json={"identifier": "alex", "send_plex_invite": True, "send_welcome_email": False},
    )
    assert resp.status_code == 422
    body = resp.json()
    assert body["error_code"] == "plex_invite_invalid"
    assert body["detail"] == err_422.public_message


# ---------------------------------------------------------------------------
# 5. Escalation reply & push notification parity (router + agent)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_escalation_reply_and_conditional_push_parity(
    as_owner: TestClient,
    owner: User,
    viewer: User,
    db: Session,
    monkeypatch: pytest.MonkeyPatch,
):
    pushes: list[tuple[int, str, int, str | None]] = []

    async def fake_notify(user_id: int, status_val: str, esc_id: int, reply: str | None = None):
        pushes.append((user_id, status_val, esc_id, reply))

    monkeypatch.setattr(push, "notify_escalation", fake_notify)

    esc_router = Escalation(user_id=viewer.id, summary="Buffering", status=EscalationStatus.OPEN)
    esc_agent = Escalation(user_id=viewer.id, summary="Missing sub", status=EscalationStatus.OPEN)
    db.add(esc_router)
    db.add(esc_agent)
    db.commit()
    db.refresh(esc_router)
    db.refresh(esc_agent)

    # Router update with reply -> sends push with reply
    r_resp = as_owner.patch(
        f"/api/admin/escalations/{esc_router.id}",
        json={"status": "acknowledged", "reply": "Checking now"},
    )
    assert r_resp.status_code == 200
    assert r_resp.json()["admin_reply"] == "Checking now"
    assert pushes[-1] == (viewer.id, "acknowledged", esc_router.id, "Checking now")

    # Agent update with reply -> sends push with reply and commits
    ctx = ToolContext(user=owner, session=db)
    a_res = await execute_admin_reply_escalation(
        ctx,
        {"escalation_id": esc_agent.id, "status": "resolved", "reply": "Fixed!"},
    )
    assert a_res["ok"] is True
    assert a_res["status"] == "resolved"
    assert pushes[-1] == (viewer.id, "resolved", esc_agent.id, "Fixed!")
    db.refresh(esc_agent)
    assert esc_agent.status == EscalationStatus.RESOLVED
    assert esc_agent.admin_reply == "Fixed!"
    assert esc_agent.replied_at is not None


# ---------------------------------------------------------------------------
# 6. Pulsarr approval review parity (service + router + agent)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_review_pulsarr_approval_validation_and_error_mapping(
    monkeypatch: pytest.MonkeyPatch,
):
    # Unconfigured check runs before payload validation.
    monkeypatch.setattr(type(pulsarr), "configured", property(lambda self: False))
    with pytest.raises(AdminOpsError) as unconf_exc:
        await admin_ops.review_pulsarr_approval("", "invalid")  # type: ignore[arg-type]
    assert unconf_exc.value.category == "bad_request"
    assert unconf_exc.value.error_code == "pulsarr_not_configured"

    monkeypatch.setattr(type(pulsarr), "configured", property(lambda self: True))

    # Empty request_id or invalid decision raises invalid_approval_payload.
    with pytest.raises(AdminOpsError) as empty_id_exc:
        await admin_ops.review_pulsarr_approval("   ", "approve")
    assert empty_id_exc.value.category == "bad_request"
    assert empty_id_exc.value.error_code == "invalid_approval_payload"

    with pytest.raises(AdminOpsError) as bad_dec_exc:
        await admin_ops.review_pulsarr_approval("req-1", "maybe")  # type: ignore[arg-type]
    assert bad_dec_exc.value.category == "bad_request"
    assert bad_dec_exc.value.error_code == "invalid_approval_payload"

    # Notes trimming and dispatch.
    calls: list[tuple[str, str, str | None]] = []

    async def fake_approve(req_id: str, notes: str | None = None):
        calls.append(("approve", req_id, notes))
        return {"ok": True}

    async def fake_reject(req_id: str, notes: str | None = None):
        calls.append(("reject", req_id, notes))
        return {"ok": True}

    monkeypatch.setattr(pulsarr, "approve_request", fake_approve)
    monkeypatch.setattr(pulsarr, "reject_request", fake_reject)

    assert await admin_ops.review_pulsarr_approval(" req-1 ", "APPROVE", notes="  ship it  ") == {"ok": True}  # type: ignore[arg-type]
    assert await admin_ops.review_pulsarr_approval("req-2", "reject", notes="   ") == {"ok": True}
    assert calls == [("approve", "req-1", "ship it"), ("reject", "req-2", None)]

    # 404 IntegrationError -> not_found / approval_not_found preserving public_message and cause.
    err_404 = IntegrationError("pulsarr", "not found", status_code=404)

    async def fail_404(_req_id: str, notes: str | None = None):
        raise err_404

    monkeypatch.setattr(pulsarr, "approve_request", fail_404)
    with pytest.raises(AdminOpsError) as not_found_exc:
        await admin_ops.review_pulsarr_approval("req-404", "approve")
    assert not_found_exc.value.category == "not_found"
    assert not_found_exc.value.error_code == "approval_not_found"
    assert not_found_exc.value.public_message == err_404.public_message
    assert not_found_exc.value.cause is err_404

    # ServiceMaintenanceError -> upstream / approval_action_failed preserving cause.
    maint_err = ServiceMaintenanceError("pulsarr")

    async def fail_maint(_req_id: str, notes: str | None = None):
        raise maint_err

    monkeypatch.setattr(pulsarr, "reject_request", fail_maint)
    with pytest.raises(AdminOpsError) as maint_exc:
        await admin_ops.review_pulsarr_approval("req-maint", "reject")
    assert maint_exc.value.category == "upstream"
    assert maint_exc.value.error_code == "approval_action_failed"
    assert maint_exc.value.public_message == maint_err.public_message
    assert maint_exc.value.cause is maint_err


@pytest.mark.asyncio
async def test_pulsarr_approval_rest_and_chat_404_and_maintenance_mapping(
    as_owner: TestClient,
    owner: User,
    db: Session,
    monkeypatch: pytest.MonkeyPatch,
):
    monkeypatch.setattr(type(pulsarr), "configured", property(lambda self: True))
    err_404 = IntegrationError("pulsarr", "missing approval", status_code=404)

    async def fail_404(_req_id: str, notes: str | None = None):
        raise err_404

    monkeypatch.setattr(pulsarr, "approve_request", fail_404)
    monkeypatch.setattr(pulsarr, "reject_request", fail_404)

    r_app_404 = as_owner.post("/api/admin/approvals/req-404/approve", json={})
    assert r_app_404.status_code == 404
    assert r_app_404.json()["error_code"] == "approval_not_found"
    assert r_app_404.json()["detail"] == err_404.public_message

    r_rej_404 = as_owner.post("/api/admin/approvals/req-404/reject", json={"notes": "nope"})
    assert r_rej_404.status_code == 404
    assert r_rej_404.json()["error_code"] == "approval_not_found"
    assert r_rej_404.json()["detail"] == err_404.public_message

    ctx = ToolContext(user=owner, session=db)
    chat_404 = await execute_admin_review_pulsarr_approval(
        ctx, {"request_id": "req-404", "decision": "approve", "title": "Dune"}
    )
    assert chat_404["ok"] is False
    assert chat_404["error_code"] == "approval_not_found"

    # ServiceMaintenanceError maps to HTTP 503 + service_in_maintenance on both REST routes.
    maint_err = ServiceMaintenanceError("pulsarr")

    async def fail_maint(_req_id: str, notes: str | None = None):
        raise maint_err

    monkeypatch.setattr(pulsarr, "approve_request", fail_maint)
    monkeypatch.setattr(pulsarr, "reject_request", fail_maint)

    r_app_maint = as_owner.post("/api/admin/approvals/req-1/approve", json={})
    assert r_app_maint.status_code == 503
    assert r_app_maint.json()["error_code"] == "service_in_maintenance"
    assert r_app_maint.json()["detail"] == maint_err.public_message

    r_rej_maint = as_owner.post("/api/admin/approvals/req-1/reject", json={})
    assert r_rej_maint.status_code == 503
    assert r_rej_maint.json()["error_code"] == "service_in_maintenance"
    assert r_rej_maint.json()["detail"] == maint_err.public_message

    chat_maint = await execute_admin_review_pulsarr_approval(
        ctx, {"request_id": "req-1", "decision": "reject", "title": "Dune"}
    )
    assert chat_maint["ok"] is False
    assert chat_maint["error_code"] == "approval_action_failed"


@pytest.mark.parametrize("action", ["resume_torrent", "reannounce_torrent"])
def test_download_remediation_qbit_maintenance_and_breaker_return_503_with_retry_after(
    as_owner: TestClient,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    action: str,
):
    monkeypatch.setattr(type(qbittorrent), "configured", property(lambda self: True))

    maint_err = ServiceMaintenanceError("qbittorrent")

    async def fail_maint(*args, **kwargs):
        raise maint_err

    monkeypatch.setattr(qbittorrent, "request_qb", fail_maint)

    with caplog.at_level(logging.WARNING):
        resp_maint = as_owner.post(
            "/api/admin/downloads/remediate",
            json={"action": action, "torrent_hash": "deadbeef"},
        )
    assert resp_maint.status_code == 503
    assert resp_maint.json()["error_code"] == "service_in_maintenance"
    assert resp_maint.json()["detail"] == maint_err.public_message
    assert "retry-after" not in {k.lower() for k in resp_maint.headers}
    assert not [
        r
        for r in caplog.records
        if r.levelno >= logging.WARNING
        and r.name in {"app.integrations.qbittorrent", "app.routers.admin"}
    ]

    caplog.clear()
    cb_err = CircuitBreakerOpenError("qbittorrent", retry_after=42)

    async def fail_cb(*args, **kwargs):
        raise cb_err

    monkeypatch.setattr(qbittorrent, "request_qb", fail_cb)

    with caplog.at_level(logging.WARNING):
        resp_cb = as_owner.post(
            "/api/admin/downloads/remediate",
            json={"action": action, "torrent_hash": "deadbeef"},
        )
    assert resp_cb.status_code == 503
    assert resp_cb.json()["error_code"] == "service_temporarily_unavailable"
    assert resp_cb.json()["detail"] == cb_err.public_message
    assert resp_cb.headers.get("Retry-After") == "42"
    assert not [
        r
        for r in caplog.records
        if r.levelno >= logging.WARNING
        and r.name in {"app.integrations.qbittorrent", "app.routers.admin"}
    ]


# ---------------------------------------------------------------------------
# 7. Admin downloads telemetry reuse (single Arr fetch, maintenance, degradation)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_get_downloads_fetches_arr_queues_once_and_derives_remediation_ids(
    owner: User,
    as_owner: TestClient,
    monkeypatch: pytest.MonkeyPatch,
):
    monkeypatch.setattr(type(qbittorrent), "configured", property(lambda self: True))
    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: True))

    calls = {"radarr_queue": 0, "sonarr_queue": 0}

    async def fake_radarr_queue():
        calls["radarr_queue"] += 1
        return [
            {
                "id": 301,
                "title": "Dune.Part.Two.2024.2160p",
                "status": "downloading",
                "trackedDownloadStatus": "ok",
                "downloadId": "MOVIEHASH",
                "movie": {"id": 77, "title": "Dune: Part Two", "year": 2024},
            }
        ]

    async def fake_sonarr_queue():
        calls["sonarr_queue"] += 1
        return [
            {
                "id": 101,
                "title": "Severance.S02.1080p",
                "status": "downloading",
                "trackedDownloadStatus": "ok",
                "downloadId": "PACKHASH",
                "seriesId": 55,
                "episodeId": 201,
                "series": {"id": 55, "title": "Severance", "year": 2022},
                "episode": {"id": 201, "seasonNumber": 2, "episodeNumber": 1},
            },
            {
                "id": 102,
                "title": "Severance.S02.1080p",
                "status": "downloading",
                "trackedDownloadStatus": "ok",
                "downloadId": "PACKHASH",
                "series": {"id": 55, "title": "Severance", "year": 2022},
                "episode": {"id": 202, "seasonNumber": 2, "episodeNumber": 2},
            },
        ]

    async def fake_tags(_username: str):
        return set()

    async def fake_transfer():
        return {"connection_status": "connected"}

    async def fake_torrents(*_args, **_kwargs):
        return [
            {
                "hash": "moviehash",
                "name": "Dune.Part.Two.2024.2160p",
                "state": "downloading",
                "progress": 0.5,
                "dlspeed": 1024,
            },
            {
                "hash": "packhash",
                "name": "Severance.S02.1080p",
                "state": "downloading",
                "progress": 0.4,
                "dlspeed": 2048,
            },
        ]

    monkeypatch.setattr(radarr, "get_queue", fake_radarr_queue)
    monkeypatch.setattr(radarr, "get_user_tag_ids", fake_tags)
    monkeypatch.setattr(sonarr, "get_queue", fake_sonarr_queue)
    monkeypatch.setattr(sonarr, "get_user_tag_ids", fake_tags)
    monkeypatch.setattr(qbittorrent, "get_transfer_info", fake_transfer)
    monkeypatch.setattr(qbittorrent, "get_torrents_summary", fake_torrents)
    monkeypatch.setattr(qbittorrent, "get_all_torrents_summary", fake_torrents)

    telemetry = await admin_ops.get_downloads(owner)
    assert calls == {"radarr_queue": 1, "sonarr_queue": 1}
    assert "_integration_errors" not in telemetry

    by_type = {dl["media_type"]: dl for dl in telemetry["downloads"]}
    assert set(by_type) == {"movie", "show"}

    movie = by_type["movie"]
    assert "_arr_records" not in movie
    assert movie["queue_ids"] == [301]
    assert movie["queue_id"] == 301
    assert movie["item_id"] == 77
    assert "episode_ids" not in movie

    show = by_type["show"]
    assert "_arr_records" not in show
    assert show["queue_ids"] == [101, 102]
    assert show["queue_id"] == 101
    assert show["item_id"] == 55
    assert show["episode_ids"] == [201, 202]

    # REST endpoint also returns a single fetch per Arr service with no leaked internal keys.
    calls["radarr_queue"] = 0
    calls["sonarr_queue"] = 0
    resp = as_owner.get("/api/admin/downloads")
    assert resp.status_code == 200
    body = resp.json()
    assert calls == {"radarr_queue": 1, "sonarr_queue": 1}
    assert "_integration_errors" not in body
    assert all("_arr_records" not in dl for dl in body["downloads"])


@pytest.mark.asyncio
async def test_get_downloads_skips_services_in_maintenance_and_strips_internal_keys(
    owner: User,
    monkeypatch: pytest.MonkeyPatch,
):
    from app.integrations import downloads as downloads_mod

    monkeypatch.setattr(type(qbittorrent), "configured", property(lambda self: True))
    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: True))
    monkeypatch.setattr(
        downloads_mod,
        "is_service_in_maintenance",
        lambda service: service == "radarr",
    )

    calls = {"radarr_queue": 0, "sonarr_queue": 0}

    async def fail_if_radarr_called():
        calls["radarr_queue"] += 1
        raise AssertionError("radarr.get_queue must not be called while in maintenance mode")

    async def fake_sonarr_queue():
        calls["sonarr_queue"] += 1
        return [
            {
                "id": 210,
                "title": "Severance.S02E01.1080p",
                "status": "downloading",
                "trackedDownloadStatus": "ok",
                "downloadId": "SONARRHASH",
                "seriesId": 55,
                "episodeId": 201,
                "series": {"id": 55, "title": "Severance", "year": 2022},
                "episode": {"id": 201, "seasonNumber": 2, "episodeNumber": 1},
            }
        ]

    async def fake_tags(_username: str):
        return set()

    async def fake_transfer():
        return {"connection_status": "connected"}

    async def fake_torrents(*_args, **_kwargs):
        return [
            {
                "hash": "sonarrhash",
                "name": "Severance.S02E01.1080p",
                "state": "downloading",
                "progress": 0.25,
                "dlspeed": 1024,
            }
        ]

    monkeypatch.setattr(radarr, "get_queue", fail_if_radarr_called)
    monkeypatch.setattr(radarr, "get_user_tag_ids", fake_tags)
    monkeypatch.setattr(sonarr, "get_queue", fake_sonarr_queue)
    monkeypatch.setattr(sonarr, "get_user_tag_ids", fake_tags)
    monkeypatch.setattr(qbittorrent, "get_transfer_info", fake_transfer)
    monkeypatch.setattr(qbittorrent, "get_torrents_summary", fake_torrents)
    monkeypatch.setattr(qbittorrent, "get_all_torrents_summary", fake_torrents)

    telemetry = await admin_ops.get_downloads(owner)
    assert calls == {"radarr_queue": 0, "sonarr_queue": 1}
    assert telemetry["available"] is True
    assert "Radarr" in (telemetry.get("reason") or "")
    assert "_integration_errors" not in telemetry
    assert len(telemetry["downloads"]) == 1
    dl = telemetry["downloads"][0]
    assert "_arr_records" not in dl
    assert dl["queue_ids"] == [210]
    assert dl["queue_id"] == 210
    assert dl["item_id"] == 55
    assert dl["episode_ids"] == [201]


@pytest.mark.asyncio
async def test_get_downloads_preserves_degraded_and_remediation_ids_on_partial_arr_failure(
    owner: User,
    as_owner: TestClient,
    monkeypatch: pytest.MonkeyPatch,
):
    monkeypatch.setattr(type(qbittorrent), "configured", property(lambda self: True))
    monkeypatch.setattr(type(radarr), "configured", property(lambda self: True))
    monkeypatch.setattr(type(sonarr), "configured", property(lambda self: True))

    calls = {"radarr_queue": 0, "sonarr_queue": 0}

    async def fail_radarr_queue():
        calls["radarr_queue"] += 1
        raise IntegrationError("radarr", "connection refused")

    async def fake_sonarr_queue():
        calls["sonarr_queue"] += 1
        return [
            {
                "id": 310,
                "title": "Severance.S02E01.1080p",
                "status": "downloading",
                "trackedDownloadStatus": "ok",
                "downloadId": "SONARRHASH",
                "seriesId": 55,
                "episodeId": 201,
                "series": {"id": 55, "title": "Severance", "year": 2022},
                "episode": {"id": 201, "seasonNumber": 2, "episodeNumber": 1},
            }
        ]

    async def fake_tags(_username: str):
        return set()

    async def fake_transfer():
        return {"connection_status": "connected"}

    async def fake_torrents(*_args, **_kwargs):
        return [
            {
                "hash": "sonarrhash",
                "name": "Severance.S02E01.1080p",
                "state": "downloading",
                "progress": 0.6,
                "dlspeed": 1024,
            }
        ]

    monkeypatch.setattr(radarr, "get_queue", fail_radarr_queue)
    monkeypatch.setattr(radarr, "get_user_tag_ids", fake_tags)
    monkeypatch.setattr(sonarr, "get_queue", fake_sonarr_queue)
    monkeypatch.setattr(sonarr, "get_user_tag_ids", fake_tags)
    monkeypatch.setattr(qbittorrent, "get_transfer_info", fake_transfer)
    monkeypatch.setattr(qbittorrent, "get_torrents_summary", fake_torrents)
    monkeypatch.setattr(qbittorrent, "get_all_torrents_summary", fake_torrents)

    telemetry = await admin_ops.get_downloads(owner)
    assert calls == {"radarr_queue": 1, "sonarr_queue": 1}
    assert telemetry["available"] is True
    assert "radarr" in telemetry.get("degraded", {})
    assert "_integration_errors" not in telemetry
    assert len(telemetry["downloads"]) == 1
    dl = telemetry["downloads"][0]
    assert "_arr_records" not in dl
    assert dl["queue_ids"] == [310]
    assert dl["queue_id"] == 310
    assert dl["item_id"] == 55
    assert dl["episode_ids"] == [201]

    # Verify REST JSON serialization succeeds (would fail if IntegrationError leaked in _integration_errors).
    calls["radarr_queue"] = 0
    calls["sonarr_queue"] = 0
    resp = as_owner.get("/api/admin/downloads")
    assert resp.status_code == 200
    body = resp.json()
    assert calls == {"radarr_queue": 1, "sonarr_queue": 1}
    assert "radarr" in body.get("degraded", {})
    assert "_integration_errors" not in body
    assert body["downloads"][0]["queue_id"] == 310
    assert "_arr_records" not in body["downloads"][0]


