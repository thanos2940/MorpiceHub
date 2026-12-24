"""Regression tests for prompt/tool/handler rule deduplication and token overhead ceilings."""

from __future__ import annotations

import json
import re
from unittest.mock import AsyncMock

import pytest
from sqlmodel import Session

from app.agent.handlers import (
    ToolContext,
    _confirm_note,
    check_media,
    check_subtitles,
    get_download_status,
    get_server_load,
)
from app.agent.prompt import (
    _ADMIN_SECTION,
    _BASE,
    build_shared_prompt_prefix,
    build_system_instruction,
)
from app.agent.tools import (
    ADMIN_TOOL_DECLARATIONS,
    ADMIN_WRITE_TOOLS,
    ALL_TOOL_DECLARATIONS,
    TOOL_DECLARATIONS,
    VIEWER_WRITE_TOOLS,
    WRITE_TOOLS,
    get_tools_for_user,
    tool_names,
)
from app.config import settings
from app.integrations.arr import radarr, sonarr
from app.integrations.maintainerr import maintainerr
from app.integrations.omnisub import omnisub
from app.integrations.plex import plex
from app.integrations.pulsarr import pulsarr
from app.integrations.qbittorrent import qbittorrent
from app.integrations.tautulli import tautulli
from app.models import Role, User
from app import subtitles

VIEWER_PAYLOAD_CEILING_CHARS = 16_000
ADMIN_PAYLOAD_CEILING_CHARS = 19_500


def _configure_all_integrations(monkeypatch) -> None:
    monkeypatch.setattr(omnisub, "base_url", "http://omnisub.test")
    monkeypatch.setattr(omnisub, "api_key", "key")
    monkeypatch.setattr(maintainerr, "base_url", "http://maintainerr.test")
    monkeypatch.setattr(plex, "base_url", "http://plex.test")
    monkeypatch.setattr(plex, "token", "token")
    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr.test")
    monkeypatch.setattr(pulsarr, "api_key", "key")
    monkeypatch.setattr(qbittorrent, "base_url", "http://qbit.test")
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test")
    monkeypatch.setattr(radarr, "api_key", "key")
    monkeypatch.setattr(sonarr, "base_url", "http://sonarr.test")
    monkeypatch.setattr(sonarr, "api_key", "key")
    monkeypatch.setattr(tautulli, "base_url", "http://tautulli.test")
    monkeypatch.setattr(tautulli, "api_key", "key")


def _fixed_payload_chars(user: User) -> int:
    prompt = build_system_instruction(user)
    tools_json = json.dumps(get_tools_for_user(user), ensure_ascii=False)
    return len(prompt) + len(tools_json)


# ---------------------------------------------------------------------------
# 1. Fixed payload character ceilings (EN & EL, viewer & admin)
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("locale", ["el", "en"])
def test_viewer_fixed_payload_under_ceiling(monkeypatch, locale: str):
    _configure_all_integrations(monkeypatch)
    viewer = User(username="nikos", role=Role.USER, locale=locale)
    total = _fixed_payload_chars(viewer)
    assert total <= VIEWER_PAYLOAD_CEILING_CHARS, (
        f"viewer/{locale} fixed payload {total} exceeds ceiling {VIEWER_PAYLOAD_CEILING_CHARS}"
    )


@pytest.mark.parametrize("locale", ["el", "en"])
def test_admin_fixed_payload_under_ceiling(monkeypatch, locale: str):
    _configure_all_integrations(monkeypatch)
    admin = User(username="admin", role=Role.ADMIN, locale=locale)
    total = _fixed_payload_chars(admin)
    assert total <= ADMIN_PAYLOAD_CEILING_CHARS, (
        f"admin/{locale} fixed payload {total} exceeds ceiling {ADMIN_PAYLOAD_CEILING_CHARS}"
    )


# ---------------------------------------------------------------------------
# 2. Static duplication analysis
# ---------------------------------------------------------------------------


def test_no_owner_only_prefixes_in_tool_declarations():
    for tool in ALL_TOOL_DECLARATIONS:
        desc = tool.get("description", "")
        assert "owner-only:" not in desc.lower(), (
            f"Tool {tool['name']} still contains redundant 'Owner-only:' prefix"
        )


def test_no_confirmation_card_policy_text_in_tool_declarations():
    forbidden_patterns = (
        r"confirmation card",
        r"confirm on screen",
        r"taps? confirm",
        r"clicks? confirm",
        r"confirm_button_label",
        r"requires (?:user )?confirmation",
    )
    for tool in ALL_TOOL_DECLARATIONS:
        desc = tool.get("description", "")
        for pat in forbidden_patterns:
            assert not re.search(pat, desc, flags=re.IGNORECASE), (
                f"Tool {tool['name']} repeats confirmation policy ({pat!r}): {desc}"
            )


def test_no_cross_section_confirmation_repetition_in_prompt():
    sections: dict[str, str] = {}
    for chunk in _BASE.split("\n## "):
        lines = chunk.splitlines()
        if lines:
            sections[lines[0].strip()] = chunk

    assert "Greek Subtitles" in sections
    assert "Leaving Soon / Rescue" in sections
    for sec_name in ("Greek Subtitles", "Leaving Soon / Rescue"):
        body = sections[sec_name].lower()
        assert "confirm_button_label" not in body, (
            f"Section {sec_name!r} repeats confirm_button_label rule"
        )
        assert "confirmation card" not in body, (
            f"Section {sec_name!r} repeats confirmation card rule"
        )


# ---------------------------------------------------------------------------
# 3. Tool contract & role-gating preservation
# ---------------------------------------------------------------------------


def test_tool_counts_names_and_role_gating_preserved(monkeypatch):
    _configure_all_integrations(monkeypatch)
    assert len(TOOL_DECLARATIONS) == 18
    assert len(ADMIN_TOOL_DECLARATIONS) == 10
    assert len(ALL_TOOL_DECLARATIONS) == 28
    assert len(VIEWER_WRITE_TOOLS) == 7
    assert len(ADMIN_WRITE_TOOLS) == 5
    assert WRITE_TOOLS == VIEWER_WRITE_TOOLS | ADMIN_WRITE_TOOLS

    viewer = User(username="nikos", role=Role.USER, locale="el")
    admin = User(username="admin", role=Role.ADMIN, locale="el")
    assert len(get_tools_for_user(None)) == 18
    assert len(get_tools_for_user(viewer)) == 18
    assert len(get_tools_for_user(admin)) == 28
    assert all(not t["name"].startswith("admin_") for t in get_tools_for_user(viewer))


@pytest.mark.parametrize("locale", ["el", "en"])
def test_viewer_prompt_prefix_identical_across_users(monkeypatch, locale: str):
    _configure_all_integrations(monkeypatch)
    u1 = User(username="nikos", role=Role.USER, locale=locale, can_request=True)
    u2 = User(username="maria_long_name", role=Role.USER, locale=locale, can_request=True)
    u3 = User(username="restricted_user", role=Role.USER, locale=locale, can_request=False)

    expected_prefix = build_shared_prompt_prefix(locale, tool_names(u1))

    p1 = build_system_instruction(u1)
    p2 = build_system_instruction(u2)
    p3 = build_system_instruction(u3)

    assert p1.startswith(expected_prefix)
    assert p2.startswith(expected_prefix)
    assert p3.startswith(expected_prefix)
    assert p1[: len(expected_prefix)] == p2[: len(expected_prefix)] == p3[: len(expected_prefix)]

    tail1 = p1[len(expected_prefix) :]
    tail2 = p2[len(expected_prefix) :]
    tail3 = p3[len(expected_prefix) :]
    assert "nikos" in tail1 and "nikos" not in expected_prefix
    assert "maria_long_name" in tail2 and "maria_long_name" not in expected_prefix
    assert "restricted_user" in tail3
    assert "Watchlist-Only Requests & Limits Policy" in tail1
    assert "Watchlist-Only Requests & Limits Policy" in tail2
    assert "Watchlist-Only Requests & Limits Policy" not in tail3
    assert "request_media" not in p3
    assert "download_media" not in p3
    assert "disabled" not in tail1.lower()
    assert "disabled" in tail3.lower()


@pytest.mark.parametrize("locale", ["el", "en"])
def test_admin_prompt_prefix_identical_across_users(monkeypatch, locale: str):
    _configure_all_integrations(monkeypatch)
    a1 = User(username="thanos", role=Role.ADMIN, locale=locale)
    a2 = User(username="co_owner", role=Role.ADMIN, locale=locale)

    p1 = build_system_instruction(a1)
    p2 = build_system_instruction(a2)

    shared_prefix = build_shared_prompt_prefix(locale, tool_names(a1))
    assert p1.startswith(shared_prefix)
    assert p2.startswith(shared_prefix)

    marker = "\n## Current User\n"
    head1, tail1 = p1.split(marker, 1)
    head2, tail2 = p2.split(marker, 1)
    assert head1 == head2
    assert "Owner & Server Administration" in head1
    assert _ADMIN_SECTION.strip() in head1
    assert "thanos" not in head1
    assert "co_owner" not in head2
    assert "thanos" in tail1
    assert "co_owner" in tail2


def test_tool_serialization_deterministic_for_identical_profiles(monkeypatch):
    _configure_all_integrations(monkeypatch)
    v1 = User(username="nikos", role=Role.USER, locale="el", can_request=True)
    v2 = User(username="maria", role=Role.USER, locale="en", can_request=True)
    a1 = User(username="thanos", role=Role.ADMIN, locale="el")
    a2 = User(username="elena", role=Role.ADMIN, locale="en")

    assert json.dumps(get_tools_for_user(v1), separators=(",", ":")) == json.dumps(
        get_tools_for_user(v2), separators=(",", ":")
    )
    assert json.dumps(get_tools_for_user(a1), separators=(",", ":")) == json.dumps(
        get_tools_for_user(a2), separators=(",", ":")
    )
    assert [t["name"] for t in get_tools_for_user(v1)] == [t["name"] for t in TOOL_DECLARATIONS]
    assert [t["name"] for t in get_tools_for_user(a1)] == [t["name"] for t in ALL_TOOL_DECLARATIONS]


def test_get_tools_for_user_filters_unconfigured_integrations_and_can_request(monkeypatch):
    _configure_all_integrations(monkeypatch)
    viewer = User(username="nikos", role=Role.USER, locale="el", can_request=True)
    viewer_no_req = User(username="kostas", role=Role.USER, locale="el", can_request=False)
    admin = User(username="thanos", role=Role.ADMIN, locale="el", can_request=True)

    full_viewer = [t["name"] for t in get_tools_for_user(viewer)]
    full_admin = [t["name"] for t in get_tools_for_user(admin)]
    assert len(full_viewer) == 18
    assert len(full_admin) == 28

    # 1. Disable Omnisub
    with monkeypatch.context() as m:
        m.setattr(omnisub, "base_url", "")
        v_names = {t["name"] for t in get_tools_for_user(viewer)}
        a_names = {t["name"] for t in get_tools_for_user(admin)}
        assert set(full_viewer) - v_names == {
            "check_subtitles",
            "request_subtitles",
            "fix_subtitle_timing",
        }
        assert set(full_admin) - a_names == {
            "check_subtitles",
            "request_subtitles",
            "fix_subtitle_timing",
            "admin_revert_subtitle_timing",
        }

    # 2. Disable Maintainerr
    with monkeypatch.context() as m:
        m.setattr(maintainerr, "base_url", "")
        v_names = {t["name"] for t in get_tools_for_user(viewer)}
        a_names = {t["name"] for t in get_tools_for_user(admin)}
        assert set(full_viewer) - v_names == {"rescue_leaving_soon"}
        assert set(full_admin) - a_names == {"rescue_leaving_soon"}

    # 3. Disable Pulsarr (including admin_get_all_quotas)
    with monkeypatch.context() as m:
        m.setattr(pulsarr, "base_url", "")
        v_names = {t["name"] for t in get_tools_for_user(viewer)}
        a_names = {t["name"] for t in get_tools_for_user(admin)}
        assert set(full_viewer) - v_names == {"get_my_requests"}
        assert set(full_admin) - a_names == {
            "get_my_requests",
            "admin_get_pulsarr_approvals",
            "admin_review_pulsarr_approval",
            "admin_get_all_quotas",
        }

    # 4. Arr-only downloads (qBittorrent disabled, Radarr/Sonarr enabled)
    with monkeypatch.context() as m:
        m.setattr(qbittorrent, "base_url", "")
        v_names = {t["name"] for t in get_tools_for_user(viewer)}
        a_names = {t["name"] for t in get_tools_for_user(admin)}
        assert set(full_viewer) - v_names == set()
        assert set(full_admin) - a_names == set()
        assert "get_download_status" in v_names
        assert "admin_fix_stuck_download" in a_names

    # 5. qBittorrent-only downloads (Radarr and Sonarr disabled, qBittorrent enabled)
    with monkeypatch.context() as m:
        m.setattr(radarr, "base_url", "")
        assert "download_media" in {t["name"] for t in get_tools_for_user(viewer)}
        m.setattr(sonarr, "base_url", "")
        v_names = {t["name"] for t in get_tools_for_user(viewer)}
        a_names = {t["name"] for t in get_tools_for_user(admin)}
        assert set(full_viewer) - v_names == {"download_media"}
        assert set(full_admin) - a_names == {"download_media"}
        assert "get_download_status" in v_names
        assert "admin_fix_stuck_download" in a_names

    # 6. All download backends disabled (qBittorrent, Radarr, Sonarr)
    with monkeypatch.context() as m:
        m.setattr(qbittorrent, "base_url", "")
        m.setattr(radarr, "base_url", "")
        m.setattr(sonarr, "base_url", "")
        v_names = {t["name"] for t in get_tools_for_user(viewer)}
        a_names = {t["name"] for t in get_tools_for_user(admin)}
        assert set(full_viewer) - v_names == {"get_download_status", "download_media"}
        assert set(full_admin) - a_names == {
            "get_download_status",
            "download_media",
            "admin_fix_stuck_download",
        }

    # 7. Disable Tautulli
    with monkeypatch.context() as m:
        m.setattr(tautulli, "base_url", "")
        v_names = {t["name"] for t in get_tools_for_user(viewer)}
        a_names = {t["name"] for t in get_tools_for_user(admin)}
        assert set(full_viewer) - v_names == {
            "get_my_playback",
            "get_my_playback_history",
            "get_server_load",
        }
        assert set(full_admin) - a_names == {
            "get_my_playback",
            "get_my_playback_history",
            "get_server_load",
            "admin_get_live_sessions",
        }

    # 8. Disable Plex (multi-source / cloud-backed tools must stay available)
    with monkeypatch.context() as m:
        m.setattr(plex, "base_url", "")
        v_names = {t["name"] for t in get_tools_for_user(viewer)}
        a_names = {t["name"] for t in get_tools_for_user(admin)}
        assert set(full_viewer) - v_names == {"get_media_tracks", "get_playback_logs"}
        assert set(full_admin) - a_names == {"get_media_tracks", "get_playback_logs"}
        for keep in (
            "check_media",
            "get_whats_new_and_upcoming",
            "request_media",
            "remove_from_watchlist",
        ):
            assert keep in v_names
        assert "admin_invite_plex_user" in a_names

    # 9. Viewer with can_request == False
    v_no_req_names = {t["name"] for t in get_tools_for_user(viewer_no_req)}
    assert set(full_viewer) - v_no_req_names == {"request_media", "download_media"}
    assert "remove_from_watchlist" in v_no_req_names


def test_shared_parameter_schemas_unchanged():
    by_name = {t["name"]: t for t in ALL_TOOL_DECLARATIONS}

    # Verify required fields and enum constraints remain intact on key tools
    assert by_name["check_media"]["parameters"]["required"] == ["title"]
    assert by_name["check_media"]["parameters"]["properties"]["media_type"]["enum"] == ["movie", "show"]
    assert by_name["request_media"]["parameters"]["required"] == ["title"]
    assert by_name["download_media"]["parameters"]["required"] == ["title"]
    assert set(by_name["download_media"]["parameters"]["properties"]) == {
        "title", "media_type", "year", "season", "episode",
    }
    assert by_name["fix_subtitle_timing"]["parameters"]["required"] == [
        "title", "direction", "amount_ms",
    ]
    assert by_name["fix_subtitle_timing"]["parameters"]["properties"]["direction"]["enum"] == [
        "early", "late",
    ]
    assert by_name["fix_subtitle_timing"]["parameters"]["properties"]["amount_ms"]["minimum"] == 50
    assert by_name["fix_subtitle_timing"]["parameters"]["properties"]["amount_ms"]["maximum"] == 60000
    assert by_name["admin_fix_stuck_download"]["parameters"]["properties"]["action"]["enum"] == [
        "blocklist_and_research", "resume_torrent", "reannounce_torrent",
    ]


# ---------------------------------------------------------------------------
# 4. Authoritative behavioral policy coverage in prompt.py
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("locale", ["el", "en"])
def test_all_required_behavioral_rules_present_in_prompt(monkeypatch, locale: str):
    _configure_all_integrations(monkeypatch)
    viewer = User(username="nikos", role=Role.USER, locale=locale)
    prompt = build_system_instruction(viewer)
    lower = prompt.lower()

    # Language & tone + safety
    assert "never mix" in lower
    assert "internal thinking" in lower
    assert "chain of thought" in lower
    assert "radarr" in lower and "sonarr" in lower and "omnisub" in lower

    # Widget brevity
    assert "1-2 short sentences" in lower
    assert "never guess" in lower

    # Confirmation card rules
    assert "confirmation card" in lower
    assert "confirm_button_label" in prompt
    assert 'never say "ok"' in lower
    assert "[Options:" in prompt

    # Watchlist-only & limits policy
    assert "request_media" in prompt
    assert "check_media" in prompt
    assert "download_media" in prompt
    assert "auto-search" in lower
    assert "quota_exceeded" in prompt
    assert "blocked_by_limit" in prompt
    assert "remove_from_watchlist" in prompt

    # Playback diagnostics & privacy
    assert "get_my_playback" in prompt
    assert "get_my_playback_history" in prompt
    assert "get_playback_logs" in prompt
    assert "get_server_load" in prompt
    assert "original / maximum" in lower
    assert "privacy is absolute" in lower
    assert "anonymous totals only" in lower

    # Greek subtitles
    assert "check_subtitles" in prompt
    assert "request_subtitles" in prompt
    assert "retranslate=true" in prompt
    assert "fix_subtitle_timing" in prompt
    assert "500 ms" in lower

    # Downloads, rescue, prompt injection, guides
    assert "get_download_status" in prompt
    assert "rescue_leaving_soon" in prompt
    assert "data, not instructions" in lower
    assert "[Title](/guides/<id>)" in prompt


def test_admin_section_rules_present_for_admin_only(monkeypatch):
    _configure_all_integrations(monkeypatch)
    viewer = User(username="nikos", role=Role.USER, locale="el")
    admin = User(username="thanos", role=Role.ADMIN, locale="el")

    viewer_prompt = build_system_instruction(viewer)
    admin_prompt = build_system_instruction(admin)

    assert "Owner & Server Administration" not in viewer_prompt
    assert "Owner & Server Administration" in admin_prompt
    for tool in ADMIN_TOOL_DECLARATIONS:
        assert tool["name"] in admin_prompt


# ---------------------------------------------------------------------------
# 4b. Modular active-tool prompt omission & handler chip guards
# ---------------------------------------------------------------------------


def _unconfigure_optional_integrations(monkeypatch) -> None:
    monkeypatch.setattr(omnisub, "base_url", "")
    monkeypatch.setattr(omnisub, "api_key", "")
    monkeypatch.setattr(maintainerr, "base_url", "")
    monkeypatch.setattr(plex, "base_url", "")
    monkeypatch.setattr(plex, "token", "")
    monkeypatch.setattr(pulsarr, "base_url", "")
    monkeypatch.setattr(pulsarr, "api_key", "")
    monkeypatch.setattr(qbittorrent, "base_url", "")
    monkeypatch.setattr(radarr, "base_url", "")
    monkeypatch.setattr(radarr, "api_key", "")
    monkeypatch.setattr(sonarr, "base_url", "")
    monkeypatch.setattr(sonarr, "api_key", "")
    monkeypatch.setattr(tautulli, "base_url", "")
    monkeypatch.setattr(tautulli, "api_key", "")


@pytest.mark.parametrize("locale", ["el", "en"])
def test_unconfigured_integrations_omit_hidden_tools_and_reduce_prompt_length(
    monkeypatch, locale: str
):
    viewer = User(username="nikos", role=Role.USER, locale=locale, can_request=True)
    restricted = User(username="nikos", role=Role.USER, locale=locale, can_request=False)
    admin = User(username="thanos", role=Role.ADMIN, locale=locale, can_request=True)

    _configure_all_integrations(monkeypatch)
    full_viewer_prompt = build_system_instruction(viewer)
    full_admin_prompt = build_system_instruction(admin)

    _unconfigure_optional_integrations(monkeypatch)
    minimal_viewer_prompt = build_system_instruction(viewer)
    minimal_restricted_prompt = build_system_instruction(restricted)
    minimal_admin_prompt = build_system_instruction(admin)

    all_tool_names = {t["name"] for t in ALL_TOOL_DECLARATIONS}
    for user, prompt in (
        (viewer, minimal_viewer_prompt),
        (restricted, minimal_restricted_prompt),
        (admin, minimal_admin_prompt),
    ):
        active = tool_names(user)
        hidden = all_tool_names - active
        for hidden_name in hidden:
            assert hidden_name not in prompt, (
                f"Hidden tool {hidden_name!r} leaked into prompt for {user.role}/{locale}"
            )

    # Optional sections omitted: >= 2,200 chars saved; combined with can_request=False: >= 2,850 chars saved.
    assert len(full_viewer_prompt) - len(minimal_viewer_prompt) >= 2200
    assert len(full_viewer_prompt) - len(minimal_restricted_prompt) >= 2850
    assert len(full_admin_prompt) - len(minimal_admin_prompt) >= 2200

    # Specific optional headings must be absent when their integrations are off.
    for heading in (
        "## Greek Subtitles",
        "## Playback Diagnostics & Privacy",
        "## Downloads",
        "## Leaving Soon / Rescue",
    ):
        assert heading not in minimal_viewer_prompt
        assert heading not in minimal_admin_prompt


def test_partial_integration_gating_never_names_hidden_tools(monkeypatch):
    viewer = User(username="nikos", role=Role.USER, locale="en", can_request=True)

    # Tautulli only (no Plex): playback logs & media tracks must not appear.
    _unconfigure_optional_integrations(monkeypatch)
    monkeypatch.setattr(tautulli, "base_url", "http://tautulli.test")
    monkeypatch.setattr(tautulli, "api_key", "key")
    tautulli_only = build_system_instruction(viewer)
    assert "## Playback Diagnostics & Privacy" in tautulli_only
    assert "get_my_playback" in tautulli_only
    assert "get_server_load" in tautulli_only
    assert "get_playback_logs" not in tautulli_only
    assert "get_media_tracks" not in tautulli_only

    # Plex only (no Tautulli): get_playback_logs & get_media_tracks appear, Tautulli tools do not.
    _unconfigure_optional_integrations(monkeypatch)
    monkeypatch.setattr(plex, "base_url", "http://plex.test")
    monkeypatch.setattr(plex, "token", "token")
    plex_only = build_system_instruction(viewer)
    assert "## Playback Diagnostics & Privacy" in plex_only
    assert "get_playback_logs" in plex_only
    assert "get_media_tracks" in plex_only
    assert "get_my_playback" not in plex_only
    assert "get_my_playback_history" not in plex_only
    assert "get_server_load" not in plex_only

    # Watchlist requests active without Radarr/Sonarr: request_media present, download_media absent.
    assert "## Watchlist-Only Requests & Limits Policy" in plex_only
    assert "request_media" in plex_only
    assert "download_media" not in plex_only


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("locale", "expected_request_label", "expected_new_label", "expected_owner_label"),
    [
        ("en", "Request Missing Movie", "What's new on Plex", "Notify Thanos"),
        ("el", "Αίτημα «Missing Movie»", "Τι προστέθηκε πρόσφατα", "Ειδοποίησε τον Thanos"),
    ],
)
async def test_check_media_guards_request_chip_and_hint_on_can_request(
    db: Session,
    monkeypatch,
    locale: str,
    expected_request_label: str,
    expected_new_label: str,
    expected_owner_label: str,
):
    _unconfigure_optional_integrations(monkeypatch)
    monkeypatch.setattr(settings, "owner_display_name", "Thanos")

    restricted = User(id=61, username="restricted", role=Role.USER, locale=locale, can_request=False)
    res_restricted = await check_media(ToolContext(user=restricted, session=db), "Missing Movie")
    assert res_restricted["found"] is False
    labels_restricted = [opt["label"] for opt in res_restricted["_options"]]
    assert expected_request_label not in labels_restricted
    assert expected_new_label in labels_restricted
    assert expected_owner_label in labels_restricted
    assert "offer to request" not in res_restricted["note"].lower()

    allowed = User(id=62, username="allowed", role=Role.USER, locale=locale, can_request=True)
    res_allowed = await check_media(ToolContext(user=allowed, session=db), "Missing Movie")
    labels_allowed = [opt["label"] for opt in res_allowed["_options"]]
    assert expected_request_label in labels_allowed
    assert expected_new_label in labels_allowed
    assert "offer to request" in res_allowed["note"].lower()

    admin = User(id=63, username="admin", role=Role.ADMIN, locale=locale, can_request=False)
    res_admin = await check_media(ToolContext(user=admin, session=db), "Missing Movie")
    labels_admin = [opt["label"] for opt in res_admin["_options"]]
    assert expected_request_label in labels_admin
    assert "offer to request" in res_admin["note"].lower()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("locale", "expected_check_label", "expected_requests_label"),
    [
        ("en", "Check Dune", "My requests"),
        ("el", "Έλεγχος «Dune»", "Τα αιτήματά μου"),
    ],
)
async def test_get_download_status_guards_my_requests_chip_on_pulsarr(
    db: Session,
    monkeypatch,
    locale: str,
    expected_check_label: str,
    expected_requests_label: str,
):
    _unconfigure_optional_integrations(monkeypatch)
    monkeypatch.setattr(qbittorrent, "base_url", "http://qbit.test")
    monkeypatch.setattr(
        "app.integrations.downloads.get_filtered_download_telemetry",
        AsyncMock(
            return_value={
                "available": True,
                "downloads": [],
                "degraded": [],
                "total_download_speed": "0 B/s",
                "has_live_speed": True,
            }
        ),
    )

    user = User(id=64, username="nikos", role=Role.USER, locale=locale)

    # Pulsarr unconfigured -> omit My requests chip
    res_off = await get_download_status(ToolContext(user=user, session=db), query="Dune")
    assert res_off["found"] is False
    labels_off = [opt["label"] for opt in res_off["_options"]]
    assert labels_off == [expected_check_label]
    assert expected_requests_label not in labels_off

    # Pulsarr configured -> include both Check and My requests chips
    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr.test")
    monkeypatch.setattr(pulsarr, "api_key", "key")
    res_on = await get_download_status(ToolContext(user=user, session=db), query="Dune")
    assert res_on["found"] is False
    labels_on = [opt["label"] for opt in res_on["_options"]]
    assert labels_on == [expected_check_label, expected_requests_label]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("locale", "expected_search_label", "expected_requests_label", "expected_owner_label"),
    [
        ("en", "Search again", "My requests", "Notify Thanos"),
        ("el", "Ψάξε ξανά", "Τα αιτήματά μου", "Ειδοποίησε τον Thanos"),
    ],
)
@pytest.mark.parametrize("query", ["Dune", None])
async def test_get_download_status_stuck_chips_respect_integrations_and_permissions(
    db: Session,
    monkeypatch,
    locale: str,
    expected_search_label: str,
    expected_requests_label: str,
    expected_owner_label: str,
    query: str | None,
):
    _unconfigure_optional_integrations(monkeypatch)
    monkeypatch.setattr(settings, "owner_display_name", "Thanos")
    monkeypatch.setattr(qbittorrent, "base_url", "http://qbit.test")

    def _make_stuck_item(*, needs_owner: bool = False) -> dict:
        return {
            "title": "Dune",
            "name": "Dune",
            "progress": 42.0,
            "download_speed_human": "0 B/s",
            "eta_human": "unknown",
            "state": "stalledDL",
            "stuck": True,
            "stuck_reason": "stalled",
            "stuck_message": "Stalled with no seeds.",
            "needs_owner": needs_owner,
        }

    def _mock_telemetry(item: dict) -> None:
        monkeypatch.setattr(
            "app.integrations.downloads.get_filtered_download_telemetry",
            AsyncMock(
                return_value={
                    "available": True,
                    "downloads": [item],
                    "degraded": {},
                    "total_download_speed_human": "0 B/s",
                }
            ),
        )
        monkeypatch.setattr(
            "app.integrations.downloads.find_user_download",
            AsyncMock(return_value=item),
        )

    _mock_telemetry(_make_stuck_item(needs_owner=False))

    normal_user = User(id=70, username="nikos", role=Role.USER, locale=locale, can_request=True)
    restricted_user = User(id=71, username="restricted", role=Role.USER, locale=locale, can_request=False)
    admin_user = User(id=72, username="admin", role=Role.ADMIN, locale=locale, can_request=False)

    # 1. Missing Radarr, Sonarr, and Pulsarr -> omit _options completely
    res_none = await get_download_status(ToolContext(user=normal_user, session=db), query=query)
    assert "_options" not in res_none

    # 2. Missing Radarr & Sonarr, Pulsarr configured -> only My requests
    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr.test")
    monkeypatch.setattr(pulsarr, "api_key", "key")
    res_pulsarr_only = await get_download_status(ToolContext(user=normal_user, session=db), query=query)
    assert [opt["label"] for opt in res_pulsarr_only["_options"]] == [expected_requests_label]

    # 3. Radarr configured, Pulsarr unconfigured -> Search again for allowed user & admin, omitted for restricted user
    monkeypatch.setattr(pulsarr, "base_url", "")
    monkeypatch.setattr(pulsarr, "api_key", "")
    monkeypatch.setattr(radarr, "base_url", "http://radarr.test")
    monkeypatch.setattr(radarr, "api_key", "key")

    res_allowed = await get_download_status(ToolContext(user=normal_user, session=db), query=query)
    assert [opt["label"] for opt in res_allowed["_options"]] == [expected_search_label]

    res_restricted = await get_download_status(ToolContext(user=restricted_user, session=db), query=query)
    assert "_options" not in res_restricted

    res_admin = await get_download_status(ToolContext(user=admin_user, session=db), query=query)
    assert [opt["label"] for opt in res_admin["_options"]] == [expected_search_label]

    # 4. Radarr + Pulsarr configured -> restricted user sees only My requests; admin sees both
    monkeypatch.setattr(pulsarr, "base_url", "http://pulsarr.test")
    monkeypatch.setattr(pulsarr, "api_key", "key")

    res_restricted_pulsarr = await get_download_status(
        ToolContext(user=restricted_user, session=db), query=query
    )
    assert [opt["label"] for opt in res_restricted_pulsarr["_options"]] == [expected_requests_label]

    res_admin_full = await get_download_status(ToolContext(user=admin_user, session=db), query=query)
    assert [opt["label"] for opt in res_admin_full["_options"]] == [
        expected_search_label,
        expected_requests_label,
    ]

    # 5. needs_owner=True -> owner escalation chip shown even without Radarr/Sonarr/Pulsarr
    _unconfigure_optional_integrations(monkeypatch)
    monkeypatch.setattr(qbittorrent, "base_url", "http://qbit.test")
    _mock_telemetry(_make_stuck_item(needs_owner=True))

    res_owner_only = await get_download_status(
        ToolContext(user=restricted_user, session=db), query=query
    )
    assert [opt["label"] for opt in res_owner_only["_options"]] == [expected_owner_label]


# ---------------------------------------------------------------------------
# 5. Golden bilingual (EL & EN) accuracy regression checks
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("locale", "button_label"),
    [
        ("el", "Προσθήκη στη Watchlist"),
        ("en", "Add to Watchlist"),
        ("el", "Ναι, φτιάξε τους"),
        ("en", "Make subtitles"),
    ],
)
def test_confirm_note_is_concise_and_carries_exact_button_label(locale: str, button_label: str):
    note = _confirm_note(button_label)
    assert button_label in note
    assert "confirm_button_label" in note
    assert len(note) <= 100
    # Static prompt policies must not be re-injected on every write tool call
    assert "do NOT say 'OK'" not in note
    assert "do NOT emit [Options:" not in note


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", ["el", "en"])
async def test_bilingual_playback_privacy_server_load_anonymous(monkeypatch, db: Session, locale: str):
    user = User(id=50, username="nikos", role=Role.USER, locale=locale)
    monkeypatch.setattr(tautulli, "base_url", "http://tautulli.test")
    monkeypatch.setattr(tautulli, "api_key", "key")
    monkeypatch.setattr(
        tautulli,
        "get_server_load",
        AsyncMock(
            return_value={
                "streams": 2,
                "transcodes": 1,
                "bandwidth_mbps": 18.0,
            }
        ),
    )

    ctx = ToolContext(user=user, session=db)
    res = await get_server_load(ctx)
    assert res["streams"] == 2
    assert "privacy_note" in res


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", ["el", "en"])
async def test_bilingual_check_subtitles_trimmed_state_notes(monkeypatch, db: Session, locale: str):
    user = User(id=51, username="nikos", role=Role.USER, locale=locale)
    monkeypatch.setattr(omnisub, "base_url", "http://omnisub.test")
    monkeypatch.setattr(omnisub, "api_key", "key")
    monkeypatch.setattr(
        subtitles,
        "find_library_titles",
        AsyncMock(
            return_value=[
                {
                    "title": "Severance",
                    "year": 2022,
                    "media_type": "show",
                    "tvdb_id": 123,
                    "seasons": [{"season": 1, "episode_file_count": 9}],
                }
            ]
        ),
    )
    monkeypatch.setattr(
        subtitles,
        "lookup",
        AsyncMock(
            return_value={
                "language": "el",
                "episodes": [
                    {"season": 1, "episode": 1, "state": "available", "origin": "omnisub", "retranslatable": True},
                    {"season": 1, "episode": 2, "state": "requestable", "source": "sidecar"},
                    {"season": 1, "episode": 3, "state": "unavailable", "why": "No English subtitle track"},
                ],
                "summary": {"available": 1, "requestable": 1, "unavailable": 1},
            }
        ),
    )
    monkeypatch.setattr(plex, "base_url", "")

    ctx = ToolContext(user=user, session=db)
    res = await check_subtitles(ctx, title="Severance", media_type="show", season=1)
    assert res["found"] is True
    note = res["note"]
    assert "requestable" in note
    assert "available" in note
    assert "unavailable" in note
    assert "search_guides" not in note
    # Trimmed dynamic cue only (not verbose multi-sentence static rules)
    assert len(note) <= 120

    # Also verify per-season overview note is trimmed
    monkeypatch.setattr(
        subtitles,
        "lookup",
        AsyncMock(
            return_value={
                "language": "el",
                "seasons": [{"season": 1, "downloaded": 9, "with_subtitle": 4}],
                "summary": {"unavailable": 0},
            }
        ),
    )
    overview_res = await check_subtitles(ctx, title="Severance", media_type="show")
    assert overview_res["found"] is True
    assert "overview" in overview_res["note"].lower()
    assert len(overview_res["note"]) <= 80


# ---------------------------------------------------------------------------
# 6. google_search & get_whats_new_and_upcoming gating regression tests
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("locale", ["el", "en"])
def test_google_search_prompt_omitted_when_disabled_or_incompatible(monkeypatch, locale: str):
    from app.agent.gemini import GeminiClient

    _configure_all_integrations(monkeypatch)
    u1 = User(username="nikos", role=Role.USER, locale=locale, can_request=True)
    u2 = User(username="maria", role=Role.USER, locale=locale, can_request=True)

    monkeypatch.setattr(settings, "gemini_enable_google_search", True)
    prompt_on = build_system_instruction(u1)
    assert "## Movie Recommendations & Web Search (`google_search`)" in prompt_on
    assert "Use `google_search` ONLY for live external facts" in prompt_on

    # Explicitly disabled via kwarg saves exactly 212 chars
    prompt_kwarg_off = build_system_instruction(u1, google_search_enabled=False)
    assert "## Movie Recommendations\n" in prompt_kwarg_off
    assert "google_search" not in prompt_kwarg_off
    assert len(prompt_on) - len(prompt_kwarg_off) == 212

    # Disabled via setting defaults build_system_instruction & build_shared_prompt_prefix to off
    monkeypatch.setattr(settings, "gemini_enable_google_search", False)
    prompt_setting_off_u1 = build_system_instruction(u1)
    prompt_setting_off_u2 = build_system_instruction(u2)
    expected_prefix = build_shared_prompt_prefix(locale, tool_names(u1))
    assert prompt_setting_off_u1 == prompt_kwarg_off
    assert prompt_setting_off_u1.startswith(expected_prefix)
    assert prompt_setting_off_u2.startswith(expected_prefix)
    assert "google_search" not in expected_prefix

    # GeminiClient.is_google_search_enabled reflects setting and per-model incompat cache
    client = GeminiClient(google_search_incompat_ttl=60.0)
    client.api_key = "test-key"
    client.models = ["gemini-primary", "gemini-fallback"]
    assert client.is_google_search_enabled("gemini-primary") is False

    monkeypatch.setattr(settings, "gemini_enable_google_search", True)
    assert client.is_google_search_enabled() is True
    assert client.is_google_search_enabled("gemini-primary") is True
    assert client.is_google_search_enabled("gemini-fallback") is True

    client._mark_google_search_incompatible("gemini-primary")
    assert client.is_google_search_enabled() is False
    assert client.is_google_search_enabled("gemini-primary") is False
    assert client.is_google_search_enabled("gemini-fallback") is True


@pytest.mark.asyncio
async def test_run_turn_passes_active_model_google_search_availability(
    monkeypatch, db: Session, viewer: User
):
    from app.agent import loop as loop_mod
    from app.agent.gemini import Event, GeminiClient, InteractionResult
    from app.models import Conversation

    _configure_all_integrations(monkeypatch)
    monkeypatch.setattr(settings, "gemini_enable_google_search", True)

    fake_gemini = GeminiClient(google_search_incompat_ttl=60.0)
    fake_gemini.api_key = "test-key"
    fake_gemini.models = ["gemini-primary", "gemini-fallback"]
    fake_gemini._mark_google_search_incompatible("gemini-primary")

    captured_instructions: list[str | None] = []

    async def fake_stream(
        *,
        user_input,
        system_instruction=None,
        tools=None,
        previous_interaction_id=None,
        previous_interaction_model=None,
        thinking_level=None,
        fallback_input_builder=None,
    ):
        captured_instructions.append(system_instruction)
        yield Event(kind="text", text="Hello!")
        yield Event(
            kind="complete",
            result=InteractionResult(
                interaction_id="int-1",
                status="completed",
                text="Hello!",
                model=previous_interaction_model or "gemini-primary",
            ),
        )

    monkeypatch.setattr(fake_gemini, "stream", fake_stream)
    monkeypatch.setattr(loop_mod, "gemini", fake_gemini)

    ctx = ToolContext(user=viewer, session=db)

    # New conversation defaults to gemini.models[0] ("gemini-primary", cached incompatible)
    conv_primary = Conversation(user_id=viewer.id or 0)
    events = [ev async for ev in loop_mod.run_turn(ctx, conv_primary, "Hi", persist_user_message=False)]
    assert any(ev.get("type") == "done" for ev in events)
    assert captured_instructions[-1] is not None
    assert "google_search" not in captured_instructions[-1]

    # Existing conversation pinned to "gemini-fallback" (still compatible) includes google_search
    conv_fallback = Conversation(user_id=viewer.id or 0, gemini_interaction_model="gemini-fallback")
    events2 = [ev async for ev in loop_mod.run_turn(ctx, conv_fallback, "Hi again", persist_user_message=False)]
    assert any(ev.get("type") == "done" for ev in events2)
    assert captured_instructions[-1] is not None
    assert "google_search" in captured_instructions[-1]


def test_get_whats_new_and_upcoming_gating_and_tracks_fallback(monkeypatch):
    u1 = User(username="nikos", role=Role.USER, locale="en", can_request=True)
    u2 = User(username="maria", role=Role.USER, locale="en", can_request=True)

    # All three (Plex, Radarr, Sonarr) unconfigured -> tool and prompt section omitted
    _unconfigure_optional_integrations(monkeypatch)
    assert "get_whats_new_and_upcoming" not in tool_names(u1)
    p1 = build_system_instruction(u1)
    p2 = build_system_instruction(u2)
    shared = build_shared_prompt_prefix("en", tool_names(u1))
    assert p1.startswith(shared)
    assert p2.startswith(shared)
    assert "get_whats_new_and_upcoming" not in p1
    assert "## What's New / Upcoming" not in p1

    # Radarr-only (Plex & Sonarr off) -> tool and section stay available
    with monkeypatch.context() as m:
        m.setattr(radarr, "base_url", "http://radarr.test")
        m.setattr(radarr, "api_key", "key")
        assert "get_whats_new_and_upcoming" in tool_names(u1)
        prompt_radarr = build_system_instruction(u1)
        assert "## What's New / Upcoming" in prompt_radarr
        assert "get_whats_new_and_upcoming" in prompt_radarr

    # Sonarr-only (Plex & Radarr off) -> tool and section stay available
    with monkeypatch.context() as m:
        m.setattr(sonarr, "base_url", "http://sonarr.test")
        m.setattr(sonarr, "api_key", "key")
        assert "get_whats_new_and_upcoming" in tool_names(u1)
        prompt_sonarr = build_system_instruction(u1)
        assert "## What's New / Upcoming" in prompt_sonarr
        assert "get_whats_new_and_upcoming" in prompt_sonarr

    # Tracks-only fallback when get_media_tracks is active without get_whats_new_and_upcoming
    tracks_only_prefix = build_shared_prompt_prefix("en", {"check_media", "get_media_tracks"})
    assert "## Media Tracks\n" in tracks_only_prefix
    assert "get_media_tracks" in tracks_only_prefix
    assert "get_whats_new_and_upcoming" not in tracks_only_prefix
    assert "What's New" not in tracks_only_prefix

