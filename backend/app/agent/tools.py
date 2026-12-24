"""Tool declarations sent to Gemini for viewer and owner/admin turns.

Two properties hold across every viewer declaration here:

1. **No viewer tool takes a user identifier.** The caller is injected
   server-side from their session cookie. There is no parameter through which
   the model — or a user talking to it — can express "show me someone else's
   data".
2. **Write tools require confirmation**, with the policy stated once in
   ``prompt.py`` and enforced by the orchestration loop via ``WRITE_TOOLS``
   regardless of what the model believes. Admin tools are only exposed when
   ``user.role == Role.ADMIN`` via ``get_tools_for_user(user)``.
"""

from __future__ import annotations

from app.integrations.arr import radarr, sonarr
from app.integrations.downloads import download_monitoring_configured
from app.integrations.maintainerr import maintainerr
from app.integrations.omnisub import omnisub
from app.integrations.plex import plex
from app.integrations.pulsarr import pulsarr
from app.integrations.tautulli import tautulli
from app.models import Role, User

VIEWER_WRITE_TOOLS = {
    "request_media",
    "download_media",
    "remove_from_watchlist",
    "rescue_leaving_soon",
    "contact_owner",
    "request_subtitles",
    "fix_subtitle_timing",
}

ADMIN_WRITE_TOOLS = {
    "admin_review_pulsarr_approval",
    "admin_fix_stuck_download",
    "admin_reply_escalation",
    "admin_invite_plex_user",
    "admin_revert_subtitle_timing",
}

# Tools whose effects mutate state or leave the hub. The orchestration loop
# pauses on these and waits for an explicit click; this set is the enforcement
# point, not the prompt.
WRITE_TOOLS = VIEWER_WRITE_TOOLS | ADMIN_WRITE_TOOLS


TOOL_DECLARATIONS: list[dict] = [
    {
        "type": "function",
        "name": "get_my_playback",
        "description": (
            "Diagnose active Plex stream (direct play/transcode, quality, buffering). "
            "Call FIRST for active issues; else get_my_playback_history."
        ),
        "parameters": {"type": "object", "properties": {}},
    },
    {
        "type": "function",
        "name": "get_my_playback_history",
        "description": (
            "Recent stopped/past Plex streams and checkup diagnoses. Use for earlier "
            "streams or when get_my_playback is empty."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "limit": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": 25,
                    "description": "Count (default 10).",
                },
            },
        },
    },
    {
        "type": "function",
        "name": "get_server_load",
        "description": "Anonymous server load totals (streams, transcodes, bandwidth).",
        "parameters": {"type": "object", "properties": {}},
    },
    {
        "type": "function",
        "name": "check_media",
        "description": (
            "Check if a title is on the server or downloading (with alternatives if "
            "ambiguous). Call before request_media."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "title": {"type": "string", "description": "Title."},
                "media_type": {
                    "type": "string",
                    "enum": ["movie", "show"],
                    "description": "Type (omit if unsure).",
                },
                "season": {"type": "integer", "description": "Season."},
            },
            "required": ["title"],
        },
    },
    {
        "type": "function",
        "name": "get_media_tracks",
        "description": "Inspect video, HDR/DV, audio, and subtitle tracks on Plex for a server title.",
        "parameters": {
            "type": "object",
            "properties": {
                "title": {"type": "string", "description": "Title."},
                "media_type": {
                    "type": "string",
                    "enum": ["movie", "show"],
                    "description": "Type.",
                },
                "year": {"type": "integer", "description": "Year."},
                "season": {"type": "integer", "description": "Season."},
                "episode": {"type": "integer", "description": "Episode."},
            },
            "required": ["title"],
        },
    },
    {
        "type": "function",
        "name": "get_whats_new_and_upcoming",
        "description": "List recently added Plex titles and/or upcoming server releases.",
        "parameters": {
            "type": "object",
            "properties": {
                "kind": {
                    "type": "string",
                    "enum": ["recent", "upcoming", "both"],
                    "description": "Filter (default 'both').",
                },
            },
        },
    },
    {
        "type": "function",
        "name": "get_download_status",
        "description": "Check active download progress, speeds, ETAs, and stuck status.",
        "parameters": {
            "type": "object",
            "properties": {
                "query": {
                    "type": "string",
                    "description": "Optional title filter.",
                }
            },
        },
    },
    {
        "type": "function",
        "name": "get_my_requests",
        "description": "Caller's requests, statuses, movie/show quotas with reset dates, and watchlist.",
        "parameters": {"type": "object", "properties": {}},
    },
    {
        "type": "function",
        "name": "get_playback_logs",
        "description": (
            "Recent redacted Plex playback logs (last 30m). Call ONLY after "
            "get_my_playback when cause is unclear."
        ),
        "parameters": {"type": "object", "properties": {}},
    },
    {
        "type": "function",
        "name": "search_guides",
        "description": (
            "Fetch or search server tutorials for 'how do I…' questions. Pass `guide_id` "
            "when a listed tutorial clearly matches; pass `query` or `section` to fetch "
            "only the matching section verbatim (omit both to get the full guide)."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "guide_id": {
                    "type": "string",
                    "description": "Exact id from 'Tutorials available' (e.g. 'subtitles').",
                },
                "query": {
                    "type": "string",
                    "description": "User goal or keywords to match a guide or specific section.",
                },
                "section": {
                    "type": "string",
                    "description": "Optional section heading or slug (e.g. from `available_sections`) to fetch verbatim.",
                },
            },
        },
    },
    {
        "type": "function",
        "name": "request_media",
        "description": (
            "Add a title to caller's Plex watchlist (only way to request new titles). "
            "Call after check_media."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "title": {"type": "string", "description": "Title."},
                "media_type": {
                    "type": "string",
                    "enum": ["movie", "show"],
                    "description": "Type.",
                },
                "year": {"type": "integer", "description": "Year."},
            },
            "required": ["title"],
        },
    },
    {
        "type": "function",
        "name": "remove_from_watchlist",
        "description": "Remove a title from caller's Plex watchlist to free quota or cancel pending.",
        "parameters": {
            "type": "object",
            "properties": {
                "title": {"type": "string", "description": "Title."},
                "media_type": {
                    "type": "string",
                    "enum": ["movie", "show"],
                    "description": "Type.",
                },
                "year": {"type": "integer", "description": "Year."},
            },
            "required": ["title"],
        },
    },
    {
        "type": "function",
        "name": "download_media",
        "description": (
            "Re-search/kickstart an existing library title missing a file, season, "
            "or episode. Never use for new titles or bypassing limits."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "title": {"type": "string", "description": "Title."},
                "media_type": {
                    "type": "string",
                    "enum": ["movie", "show"],
                    "description": "Type (omit if unsure).",
                },
                "year": {"type": "integer", "description": "Year."},
                "season": {"type": "integer", "description": "Season."},
                "episode": {"type": "integer", "description": "Episode."},
            },
            "required": ["title"],
        },
    },
    {
        "type": "function",
        "name": "check_subtitles",
        "description": (
            "Check Greek subtitle status/requestability on server (season overview if "
            "season omitted). Call FIRST, not check_media."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "title": {"type": "string", "description": "Title."},
                "media_type": {
                    "type": "string",
                    "enum": ["movie", "show"],
                    "description": "Type (omit if unsure).",
                },
                "year": {"type": "integer", "description": "Year."},
                "season": {"type": "integer", "description": "Season."},
                "episode": {"type": "integer", "description": "Episode (needs season)."},
            },
            "required": ["title"],
        },
    },
    {
        "type": "function",
        "name": "request_subtitles",
        "description": (
            "Request Greek subtitles for a server title/season/episodes. Call "
            "check_subtitles first; retranslate=true replaces bad subs."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "title": {"type": "string", "description": "Title."},
                "media_type": {
                    "type": "string",
                    "enum": ["movie", "show"],
                    "description": "Type.",
                },
                "year": {"type": "integer", "description": "Year."},
                "season": {"type": "integer", "description": "Season (omit for whole show)."},
                "episodes": {
                    "type": "array",
                    "items": {"type": "integer"},
                    "description": "Episodes (needs season; omit for all needed).",
                },
                "retranslate": {
                    "type": "boolean",
                    "description": "Replace bad existing Greek subs (default false).",
                },
            },
            "required": ["title"],
        },
    },
    {
        "type": "function",
        "name": "fix_subtitle_timing",
        "description": (
            "Shift Greek subtitles for everyone after user verified a constant offset "
            "across devices."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "title": {"type": "string", "description": "Title."},
                "media_type": {
                    "type": "string",
                    "enum": ["movie", "show"],
                    "description": "Type.",
                },
                "year": {"type": "integer", "description": "Year."},
                "season": {"type": "integer", "description": "Season."},
                "episode": {"type": "integer", "description": "Episode."},
                "direction": {
                    "type": "string",
                    "enum": ["early", "late"],
                    "description": "'early'=before speech; 'late'=after.",
                },
                "amount_ms": {
                    "type": "integer",
                    "minimum": 50,
                    "maximum": 60000,
                    "description": "Offset ms (50-60000).",
                },
            },
            "required": ["title", "direction", "amount_ms"],
        },
    },
    {
        "type": "function",
        "name": "rescue_leaving_soon",
        "description": "Save a 'Leaving Soon' title scheduled for deletion.",
        "parameters": {
            "type": "object",
            "properties": {
                "title": {"type": "string", "description": "Title."},
                "media_type": {
                    "type": "string",
                    "enum": ["movie", "show"],
                    "description": "Type.",
                },
            },
            "required": ["title"],
        },
    },
    {
        "type": "function",
        "name": "contact_owner",
        "description": "Escalate an unresolved issue to the owner with stream diagnostics.",
        "parameters": {
            "type": "object",
            "properties": {
                "summary": {"type": "string", "description": "Issue summary and checks done."},
            },
            "required": ["summary"],
        },
    },
]


ADMIN_TOOL_DECLARATIONS: list[dict] = [
    {
        "type": "function",
        "name": "admin_get_live_sessions",
        "description": "List active Plex sessions (user, title, player, transcode, bandwidth).",
        "parameters": {"type": "object", "properties": {}},
    },
    {
        "type": "function",
        "name": "admin_get_server_health",
        "description": "Server health: services, Arr alerts, disk space, escalations, approvals, stuck downloads.",
        "parameters": {"type": "object", "properties": {}},
    },
    {
        "type": "function",
        "name": "admin_get_pulsarr_approvals",
        "description": "List Pulsarr approval requests with requester and media details.",
        "parameters": {
            "type": "object",
            "properties": {
                "status": {"type": "string", "description": "Optional: pending/approved/rejected."},
            },
        },
    },
    {
        "type": "function",
        "name": "admin_review_pulsarr_approval",
        "description": "Approve or reject a held Pulsarr request.",
        "parameters": {
            "type": "object",
            "properties": {
                "request_id": {"type": "string", "description": "Request ID."},
                "decision": {
                    "type": "string",
                    "enum": ["approve", "reject"],
                    "description": "Decision.",
                },
                "notes": {"type": "string", "description": "Optional note."},
            },
            "required": ["request_id", "decision"],
        },
    },
    {
        "type": "function",
        "name": "admin_get_all_quotas",
        "description": "Per-user movie/show quotas, watchlist usage, and held counts.",
        "parameters": {"type": "object", "properties": {}},
    },
    {
        "type": "function",
        "name": "admin_fix_stuck_download",
        "description": "Fix a stuck download (blocklist_and_research, resume_torrent, or reannounce_torrent).",
        "parameters": {
            "type": "object",
            "properties": {
                "title": {"type": "string", "description": "Title."},
                "action": {
                    "type": "string",
                    "enum": ["blocklist_and_research", "resume_torrent", "reannounce_torrent"],
                    "description": "Action.",
                },
                "media_type": {
                    "type": "string",
                    "enum": ["movie", "show"],
                    "description": "Type.",
                },
            },
            "required": ["title", "action"],
        },
    },
    {
        "type": "function",
        "name": "admin_get_escalations",
        "description": "List user escalation tickets with diagnostics and replies.",
        "parameters": {
            "type": "object",
            "properties": {
                "status": {"type": "string", "description": "Optional: open/acknowledged/resolved."},
            },
        },
    },
    {
        "type": "function",
        "name": "admin_reply_escalation",
        "description": "Update escalation status and send a reply notification.",
        "parameters": {
            "type": "object",
            "properties": {
                "escalation_id": {"type": "integer", "description": "Ticket ID."},
                "status": {
                    "type": "string",
                    "enum": ["open", "acknowledged", "resolved"],
                    "description": "New status.",
                },
                "reply": {"type": "string", "description": "Reply text."},
            },
            "required": ["escalation_id", "status", "reply"],
        },
    },
    {
        "type": "function",
        "name": "admin_invite_plex_user",
        "description": "Invite a Plex user to default libraries and/or send welcome email.",
        "parameters": {
            "type": "object",
            "properties": {
                "identifier": {"type": "string", "description": "Plex username or email."},
                "email": {"type": "string", "description": "Optional welcome email."},
                "send_plex_invite": {"type": "boolean", "description": "Send invite (default true)."},
                "send_welcome_email": {"type": "boolean", "description": "Send email (default true)."},
                "locale": {
                    "type": "string",
                    "enum": ["el", "en"],
                    "description": "Optional welcome email language ('el' or 'en').",
                },
            },
            "required": ["identifier"],
        },
    },
    {
        "type": "function",
        "name": "admin_revert_subtitle_timing",
        "description": "Revert a shared subtitle timing shift by SharedMutationAudit ID.",
        "parameters": {
            "type": "object",
            "properties": {
                "audit_id": {"type": "integer", "description": "Audit ID."},
            },
            "required": ["audit_id"],
        },
    },
]

ALL_TOOL_DECLARATIONS: list[dict] = [*TOOL_DECLARATIONS, *ADMIN_TOOL_DECLARATIONS]


_OMNISUB_TOOLS = frozenset({
    "check_subtitles",
    "request_subtitles",
    "fix_subtitle_timing",
    "admin_revert_subtitle_timing",
})
_MAINTAINERR_TOOLS = frozenset({"rescue_leaving_soon"})
_PULSARR_TOOLS = frozenset({
    "get_my_requests",
    "admin_get_pulsarr_approvals",
    "admin_review_pulsarr_approval",
    "admin_get_all_quotas",
})
_DOWNLOAD_TOOLS = frozenset({"get_download_status", "admin_fix_stuck_download"})
_TAUTULLI_TOOLS = frozenset({
    "get_my_playback",
    "get_my_playback_history",
    "get_server_load",
    "admin_get_live_sessions",
})
_PLEX_TOOLS = frozenset({
    "get_media_tracks",
    "get_playback_logs",
})
_REQUEST_TOOLS = frozenset({"request_media", "download_media"})


def _is_tool_available(name: str, *, is_admin: bool, can_request: bool) -> bool:
    if name in _OMNISUB_TOOLS and not omnisub.configured:
        return False
    if name in _MAINTAINERR_TOOLS and not maintainerr.configured:
        return False
    if name in _PULSARR_TOOLS and not pulsarr.configured:
        return False
    if name in _DOWNLOAD_TOOLS and not download_monitoring_configured():
        return False
    if name in _TAUTULLI_TOOLS and not tautulli.configured:
        return False
    if name in _PLEX_TOOLS and not plex.configured:
        return False
    if name == "get_whats_new_and_upcoming" and not (
        plex.configured or radarr.configured or sonarr.configured
    ):
        return False
    if name == "download_media" and not (radarr.configured or sonarr.configured):
        return False
    if name in _REQUEST_TOOLS and not is_admin and not can_request:
        return False
    return True


def get_tools_for_user(user: User | None) -> list[dict]:
    """Return tool declarations visible to ``user`` in deterministic order."""
    is_admin = user is not None and user.role == Role.ADMIN
    can_request = True if user is None else bool(getattr(user, "can_request", True))
    candidates = ALL_TOOL_DECLARATIONS if is_admin else TOOL_DECLARATIONS
    return [
        tool
        for tool in candidates
        if _is_tool_available(tool["name"], is_admin=is_admin, can_request=can_request)
    ]


def tool_names(user: User | None = None) -> set[str]:
    return {tool["name"] for tool in get_tools_for_user(user)}
