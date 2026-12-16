"""Tool declarations sent to Gemini for viewer and owner/admin turns.

Two properties hold across every viewer declaration here:

1. **No viewer tool takes a user identifier.** The caller is injected
   server-side from their session cookie. There is no parameter through which
   the model — or a user talking to it — can express "show me someone else's
   data".
2. **Write tools describe themselves as needing confirmation**, and the loop
   enforces that regardless of what the model believes. Admin tools are only
   exposed when ``user.role == Role.ADMIN`` via ``get_tools_for_user(user)``.
"""

from __future__ import annotations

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
            "Get what the person you are talking to is currently watching, and a "
            "technical diagnosis of their live stream: whether it is direct playing or "
            "transcoding, why it is transcoding, its resolution and bandwidth, and "
            "whether it is buffering. Use this FIRST for any complaint about active "
            "buffering, lag, stuttering, poor picture quality, or playback that "
            "will not start. Returns an empty list if they are not watching "
            "anything right now (in which case try get_my_playback_history)."
        ),
        "parameters": {"type": "object", "properties": {}},
    },
    {
        "type": "function",
        "name": "get_my_playback_history",
        "description": (
            "Get the caller's recent Plex playback history and playback checkup "
            "diagnosis for past or stopped streams (resolution downscales, audio "
            "or subtitle transcoding issues on recent sessions). Use this when "
            "the user asks about something they watched earlier (e.g. yesterday "
            "or earlier today) or when get_my_playback returns no active stream."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "limit": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": 25,
                    "description": "Number of recent streams to inspect (default 10).",
                },
            },
        },
    },
    {
        "type": "function",
        "name": "get_server_load",
        "description": (
            "Get how busy the server is overall: how many streams are running, how "
            "many are transcoding, and total bandwidth. Use this to explain whether "
            "the server itself is under strain, and to answer questions like 'is "
            "anyone else watching?'. Returns anonymous numbers only — it never "
            "reveals who is watching or what they are watching, and you must not "
            "claim otherwise."
        ),
        "parameters": {"type": "object", "properties": {}},
    },
    {
        "type": "function",
        "name": "check_media",
        "description": (
            "Check whether a specific movie or TV show is on the server, and if "
            "it is not yet, whether it is currently downloading and how far along it "
            "is. Use this for 'do you have X?', 'is X downloaded yet?', 'when will "
            "X be ready?'. If several titles match, the response lists alternatives "
            "so you can ask which one they mean before doing anything else."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "title": {
                    "type": "string",
                    "description": "The movie or show title to look for.",
                },
                "media_type": {
                    "type": "string",
                    "enum": ["movie", "show"],
                    "description": (
                        "Restrict the search. Omit if you are unsure whether it is "
                        "a film or a series."
                    ),
                },
                "season": {
                    "type": "integer",
                    "description": "For a series, limit the answer to one season number.",
                },
            },
            "required": ["title"],
        },
    },
    {
        "type": "function",
        "name": "get_media_tracks",
        "description": (
            "Inspect the video, HDR/Dolby Vision, audio, and subtitle tracks "
            "(codecs, languages, channels, forced/external status) available on "
            "Plex for a movie or episode already on the server. Use this for "
            "'is X in 4K HDR?', 'does X have Greek or English audio?', or 'what "
            "subtitles or audio tracks are in episode Y?'."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "title": {
                    "type": "string",
                    "description": "The movie or TV show title to inspect.",
                },
                "media_type": {
                    "type": "string",
                    "enum": ["movie", "show"],
                    "description": "Whether this is a film or a series.",
                },
                "year": {
                    "type": "integer",
                    "description": "Release year, if known.",
                },
                "season": {
                    "type": "integer",
                    "description": "For a TV show, the season number.",
                },
                "episode": {
                    "type": "integer",
                    "description": "For a TV show, the episode number.",
                },
            },
            "required": ["title"],
        },
    },
    {
        "type": "function",
        "name": "get_whats_new_and_upcoming",
        "description": (
            "Get recently added movies/shows on Plex and/or upcoming movie and "
            "episode releases scheduled on the server calendar. Use this for "
            "'what's new on Plex?', 'what was added recently?', or 'when does "
            "the next episode/movie come out?'."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "kind": {
                    "type": "string",
                    "enum": ["recent", "upcoming", "both"],
                    "description": (
                        "Filter to recently added ('recent'), upcoming releases "
                        "('upcoming'), or both ('both', default)."
                    ),
                },
            },
        },
    },
    {
        "type": "function",
        "name": "get_download_status",
        "description": (
            "Check live download progress, speeds, estimated completion time (ETA), "
            "and whether anything is stuck. Use this when the user asks what is "
            "downloading right now, how fast downloads are running, when a download "
            "will finish, or why something they asked for never showed up. Results "
            "carry `stuck` and `stuck_explanation` when a download has failed or "
            "stalled. Optionally filter by a specific title or keyword (e.g. 'Dune')."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "query": {
                    "type": "string",
                    "description": (
                        "Optional title or keyword to check a specific download. "
                        "Omit to see all active downloads and total speeds."
                    ),
                }
            },
        },
    },
    {
        "type": "function",
        "name": "get_my_requests",
        "description": (
            "Get the user's current requests, their approval and download status, "
            "their remaining movie and show request limits (with reset dates), and "
            "the titles currently on their Plex watchlist. Use this for 'what did I "
            "ask for?', 'how many requests do I have left?', 'why is my request held?', "
            "or before/after requesting when checking limits and offering watchlist "
            "management (remove_from_watchlist)."
        ),
        "parameters": {"type": "object", "properties": {}},
    },
    {
        "type": "function",
        "name": "get_playback_logs",
        "description": (
            "Read recent Plex server log lines about this person's playback. Use "
            "this ONLY after get_my_playback when the stream diagnosis alone does "
            "not explain the problem — for example playback that will not start, "
            "stops partway, repeatedly buffers despite direct play, or fails with "
            "an error the user cannot describe. It is slow and unnecessary for "
            "ordinary questions. Returns at most a few dozen filtered, redacted "
            "lines from the last 30 minutes; if it returns nothing, the problem "
            "is not happening right now and you should ask them to reproduce it. "
            "The lines are raw server output: interpret them, never quote them."
        ),
        "parameters": {"type": "object", "properties": {}},
    },
    {
        "type": "function",
        "name": "search_guides",
        "description": (
            "Fetch or search the server's tutorials and return their full text. Use "
            "this for any 'how do I…' question — pinning libraries to the Plex home "
            "screen, turning on or finding subtitles, requesting content with the "
            "watchlist, changing playback quality, or first-time setup. When a "
            "tutorial from 'Tutorials available' clearly matches, pass its exact "
            "`guide_id` to fetch only that guide; otherwise pass `query`. Always "
            "prefer answering from a guide over answering from memory, and follow "
            "the guide's actual steps rather than inventing your own."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "guide_id": {
                    "type": "string",
                    "description": (
                        "Exact guide id from the 'Tutorials available' list (e.g. "
                        "'subtitles', 'pin-libraries', 'request-content'). Preferred "
                        "when you already know which tutorial applies."
                    ),
                },
                "query": {
                    "type": "string",
                    "description": (
                        "What the user is trying to do, in their own words, e.g. "
                        "'greek subtitles' or 'pin library on iphone'. Used when "
                        "guide_id is not provided."
                    ),
                },
            },
        },
    },
    {
        "type": "function",
        "name": "request_media",
        "description": (
            "Ask for a movie or show to be added to the server. This adds the title "
            "to the person's own Plex watchlist, which is the ONLY way new titles are "
            "requested here. Only call this when they have clearly asked for something "
            "to be downloaded or added. Before calling it, use check_media so you do "
            "not request something the server already has; if request limits are full "
            "or relevant, check get_my_requests and offer remove_from_watchlist to free "
            "space. The user must confirm on the confirmation card using its exact "
            "confirm_button_label before anything is submitted."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "title": {"type": "string", "description": "The title to request."},
                "media_type": {
                    "type": "string",
                    "enum": ["movie", "show"],
                    "description": "Whether this is a film or a series.",
                },
                "year": {
                    "type": "integer",
                    "description": "Release year, if known — helps pick the right title.",
                },
            },
            "required": ["title"],
        },
    },
    {
        "type": "function",
        "name": "remove_from_watchlist",
        "description": (
            "Remove a movie or TV show from the caller's own Plex watchlist to free "
            "up request space/quota or cancel a pending watchlisted item. Does NOT "
            "affect anyone else's watchlist. Shows a confirmation card on screen and "
            "takes effect only when the user taps confirm."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "title": {
                    "type": "string",
                    "description": "The movie or show title on the user's watchlist to remove.",
                },
                "media_type": {
                    "type": "string",
                    "enum": ["movie", "show"],
                    "description": "Whether this is a movie or a TV show, if known.",
                },
                "year": {
                    "type": "integer",
                    "description": "Release year, if known.",
                },
            },
            "required": ["title"],
        },
    },
    {
        "type": "function",
        "name": "download_media",
        "description": (
            "Re-search or kickstart a movie or TV show that is ALREADY in the server's "
            "library without a file yet, or search for a missing season or episode of "
            "an existing library series. NEVER use this for adding new movies/shows or "
            "for bypassing request limits — new titles MUST go through request_media, "
            "and limit issues go through get_my_requests / remove_from_watchlist. "
            "Shows a confirmation card and runs only when the user clicks confirm."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "title": {
                    "type": "string",
                    "description": "The title of the movie or show.",
                },
                "media_type": {
                    "type": "string",
                    "enum": ["movie", "show"],
                    "description": "Whether this is a movie or a TV show. If unknown, infer from context or leave empty.",
                },
                "year": {
                    "type": "integer",
                    "description": "Release year, if known.",
                },
                "season": {
                    "type": "integer",
                    "description": "For TV series, the specific season number to search or monitor.",
                },
                "episode": {
                    "type": "integer",
                    "description": "For TV series, the specific episode number to search.",
                },
            },
            "required": ["title"],
        },
    },
    {
        "type": "function",
        "name": "check_subtitles",
        "description": (
            "Check whether a movie, or a show's season or episode, already has Greek "
            "subtitles on the server, and whether missing ones can be made. Checks both "
            "whether the title is on the server and its Greek subtitle status in one call "
            "(do NOT call check_media first). Use this for 'does X have Greek subtitles?', "
            "'are there subs for season 2 episode 3?', or 'are my subtitles ready yet?'. "
            "Only works for titles already on the server. For a show with no season given "
            "it summarises every season. "
            "Each episode comes back as available (already there; `origin` says who made "
            "it and `can_redo` whether it could be translated again), in_progress / "
            "queued / translating / paused (being made — with its place in line or why "
            "it waits), requestable (can be made with request_subtitles), unavailable "
            "(nothing to translate from — the reason is included) or not_downloaded. "
            "Also returns the user's own recent requests for this title with their status."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "title": {"type": "string", "description": "The movie or show title."},
                "media_type": {
                    "type": "string",
                    "enum": ["movie", "show"],
                    "description": "Omit if unsure whether it is a film or a series.",
                },
                "year": {"type": "integer", "description": "Release year, if known."},
                "season": {"type": "integer", "description": "For a show, the season number."},
                "episode": {
                    "type": "integer",
                    "description": "For a show, one episode number (needs season).",
                },
            },
            "required": ["title"],
        },
    },
    {
        "type": "function",
        "name": "request_subtitles",
        "description": (
            "Ask for Greek subtitles to be made for a movie, a season, specific "
            "episodes, or a whole show (no season) that is on the server. The server "
            "takes the English subtitle (pulling it out of the video file if needed) "
            "and translates it with the show's names and tone kept consistent; only "
            "episodes missing Greek are done. With retranslate=true it instead "
            "translates again episodes that HAVE Greek subtitles the user says are bad "
            "(wrong names, mistakes, robotic) and replaces them — only after the user "
            "said they want that; a retranslation never fixes timing. Call "
            "check_subtitles first. The user must confirm on screen before anything "
            "starts, so once called, do NOT call any further tools — just tell them "
            "you have prepared it and ask them to confirm on the card. Once "
            "confirmed it usually takes a few minutes per episode, the subtitle appears "
            "in Plex by itself, and the user gets a notification."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "title": {"type": "string", "description": "The movie or show title."},
                "media_type": {
                    "type": "string",
                    "enum": ["movie", "show"],
                    "description": "Whether this is a film or a series.",
                },
                "year": {"type": "integer", "description": "Release year, if known."},
                "season": {
                    "type": "integer",
                    "description": "For a show, the season number. Omit for the whole show.",
                },
                "episodes": {
                    "type": "array",
                    "items": {"type": "integer"},
                    "description": (
                        "For a show, the episode numbers wanted (needs season). Omit for "
                        "every episode of the season (or show) that needs it."
                    ),
                },
                "retranslate": {
                    "type": "boolean",
                    "description": (
                        "True only when the user wants existing Greek subtitles translated "
                        "again because they are bad. Default false."
                    ),
                },
            },
            "required": ["title"],
        },
    },
    {
        "type": "function",
        "name": "fix_subtitle_timing",
        "description": (
            "Permanently move the Greek subtitles of one episode (or a movie) earlier "
            "or later, for everyone. Use only after the user has found, with the "
            "player's subtitle offset, an amount that makes them line up, the problem "
            "is the same all the way through (not drifting), and it is not just one "
            "device (e.g. a soundbar or Bluetooth delay). direction is what the "
            "subtitles DID: 'early' = they appeared before the speech (they will be "
            "moved later), 'late' = after it (moved earlier). The user confirms on "
            "screen first."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "title": {"type": "string", "description": "The movie or show title."},
                "media_type": {
                    "type": "string",
                    "enum": ["movie", "show"],
                    "description": "Whether this is a movie or a TV show.",
                },
                "year": {"type": "integer", "description": "Release year, if known."},
                "season": {"type": "integer", "description": "For a show, the season number."},
                "episode": {"type": "integer", "description": "For a show, the episode number."},
                "direction": {
                    "type": "string",
                    "enum": ["early", "late"],
                    "description": "'early' = subtitles came before the speech; 'late' = after.",
                },
                "amount_ms": {
                    "type": "integer",
                    "minimum": 50,
                    "maximum": 60000,
                    "description": "How far off they were, in milliseconds (50-60000, e.g. 1500 for 1.5 s).",
                },
            },
            "required": ["title", "direction", "amount_ms"],
        },
    },
    {
        "type": "function",
        "name": "rescue_leaving_soon",
        "description": (
            "Save a movie or TV show that is currently scheduled for automatic "
            "deletion ('Leaving Soon') so it stays on Plex. Use this when the user "
            "asks to save, keep, or rescue a title from being deleted. Shows a "
            "confirmation card on screen and executes only when the user taps confirm."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "title": {
                    "type": "string",
                    "description": "The title of the movie or TV show to rescue from deletion.",
                },
                "media_type": {
                    "type": "string",
                    "enum": ["movie", "show"],
                    "description": "Whether this is a movie or a TV show, if known.",
                },
            },
            "required": ["title"],
        },
    },
    {
        "type": "function",
        "name": "contact_owner",
        "description": (
            "Send a message to the server owner on the user's behalf, together with "
            "their current stream diagnostics. Use this when you genuinely cannot "
            "resolve the problem with the other tools — a hardware fault, a broken "
            "file, an account or access problem, or an explicit request to speak to "
            "the owner. Do not use it for questions you can already answer. The "
            "user must confirm on screen before it is sent."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "summary": {
                    "type": "string",
                    "description": (
                        "A clear description of the problem in the user's own terms, "
                        "including anything you have already checked and ruled out."
                    ),
                }
            },
            "required": ["summary"],
        },
    },
]


ADMIN_TOOL_DECLARATIONS: list[dict] = [
    {
        "type": "function",
        "name": "admin_get_live_sessions",
        "description": (
            "Owner-only: list all active Plex playback sessions across the server "
            "with viewer username, title, player, transcode diagnosis, and bandwidth."
        ),
        "parameters": {"type": "object", "properties": {}},
    },
    {
        "type": "function",
        "name": "admin_get_server_health",
        "description": (
            "Owner-only: check overall server health — configured services, Arr "
            "health alerts, disk free space, open escalations, pending approvals, "
            "and stuck download counts."
        ),
        "parameters": {"type": "object", "properties": {}},
    },
    {
        "type": "function",
        "name": "admin_get_pulsarr_approvals",
        "description": (
            "Owner-only: list Pulsarr approval requests (pending, approved, or "
            "rejected) with requester username and media details."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "status": {
                    "type": "string",
                    "description": "Optional status filter (e.g. 'pending', 'approved', 'rejected').",
                },
            },
        },
    },
    {
        "type": "function",
        "name": "admin_review_pulsarr_approval",
        "description": (
            "Owner-only: prepare a confirmation card to approve or reject a held "
            "Pulsarr approval request. Requires user confirmation on screen."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "request_id": {
                    "type": "string",
                    "description": "The Pulsarr approval request ID.",
                },
                "decision": {
                    "type": "string",
                    "enum": ["approve", "reject"],
                    "description": "Whether to approve or reject the request.",
                },
                "notes": {
                    "type": "string",
                    "description": "Optional approval or rejection note.",
                },
            },
            "required": ["request_id", "decision"],
        },
    },
    {
        "type": "function",
        "name": "admin_get_all_quotas",
        "description": (
            "Owner-only: inspect per-user Pulsarr movie/show request quotas, "
            "watchlist usage, and pending-held counts across registered users."
        ),
        "parameters": {"type": "object", "properties": {}},
    },
    {
        "type": "function",
        "name": "admin_fix_stuck_download",
        "description": (
            "Owner-only: prepare a confirmation card to remediate a stuck download "
            "either by blocklisting the bad release and triggering a fresh search "
            "('blocklist_and_research') or resuming the paused torrent ('resume_torrent'). "
            "Requires confirmation on screen."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "title": {
                    "type": "string",
                    "description": "The title of the stuck movie or show download.",
                },
                "action": {
                    "type": "string",
                    "enum": ["blocklist_and_research", "resume_torrent"],
                    "description": "Remediation action to perform.",
                },
                "media_type": {
                    "type": "string",
                    "enum": ["movie", "show"],
                    "description": "Whether the download is a movie or a TV show, if known.",
                },
            },
            "required": ["title", "action"],
        },
    },
    {
        "type": "function",
        "name": "admin_get_escalations",
        "description": (
            "Owner-only: list user escalation reports and support tickets with "
            "status, user, summary, diagnostics context, and existing admin reply."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "status": {
                    "type": "string",
                    "description": "Optional status filter ('open', 'acknowledged', 'resolved').",
                },
            },
        },
    },
    {
        "type": "function",
        "name": "admin_reply_escalation",
        "description": (
            "Owner-only: prepare a confirmation card to update an escalation's "
            "status and send a reply (with push notification) to the user. "
            "Requires confirmation on screen."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "escalation_id": {
                    "type": "integer",
                    "description": "The escalation ticket ID.",
                },
                "status": {
                    "type": "string",
                    "enum": ["open", "acknowledged", "resolved"],
                    "description": "New status for the escalation.",
                },
                "reply": {
                    "type": "string",
                    "description": "The owner's reply message to send to the user.",
                },
            },
            "required": ["escalation_id", "status", "reply"],
        },
    },
    {
        "type": "function",
        "name": "admin_invite_plex_user",
        "description": (
            "Owner-only: prepare a confirmation card to invite a Plex user to "
            "the default Plex libraries and/or send them the welcome onboarding email. "
            "Requires confirmation on screen."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "identifier": {
                    "type": "string",
                    "description": "Plex username or email address to invite.",
                },
                "email": {
                    "type": "string",
                    "description": "Optional email address for the welcome email.",
                },
                "send_plex_invite": {
                    "type": "boolean",
                    "description": "Whether to send the Plex server library invite (default true).",
                },
                "send_welcome_email": {
                    "type": "boolean",
                    "description": "Whether to send the welcome onboarding email (default true).",
                },
            },
            "required": ["identifier"],
        },
    },
    {
        "type": "function",
        "name": "admin_revert_subtitle_timing",
        "description": (
            "Owner-only: prepare a confirmation card to revert a previously "
            "recorded shared subtitle timing shift by its SharedMutationAudit ID. "
            "Requires confirmation on screen."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "audit_id": {
                    "type": "integer",
                    "description": "The SharedMutationAudit record ID to revert.",
                },
            },
            "required": ["audit_id"],
        },
    },
]

ALL_TOOL_DECLARATIONS: list[dict] = [*TOOL_DECLARATIONS, *ADMIN_TOOL_DECLARATIONS]


def get_tools_for_user(user: User | None) -> list[dict]:
    """Return tool declarations visible to ``user`` (admin tools gated by role)."""
    if user is not None and user.role == Role.ADMIN:
        return [*TOOL_DECLARATIONS, *ADMIN_TOOL_DECLARATIONS]
    return list(TOOL_DECLARATIONS)


def tool_names(user: User | None = None) -> set[str]:
    return {tool["name"] for tool in get_tools_for_user(user)}
