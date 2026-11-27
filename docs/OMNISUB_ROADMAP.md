# MorpiceHub — Greek subtitles on demand (Omnisub)

**Status:** implemented 2026-09-24; extended 2026-10-31 (retranslation, whole shows, per-episode
waiting state, timing fix, notifications for every outcome, no per-user quota — see §7).
**Related:** [HANDOFF.md](HANDOFF.md), Omnisub's `docs/ON_DEMAND_API.md` (the server-side contract).

---

## 1. Why

Missing Greek subtitles are the users' most cited pain point. Omnisub — the owner's
context-aware subtitle translator — can already turn an English subtitle into a Greek one with
consistent names and tone across a series. This wires the hub to it so a viewer can ask for
Greek subtitles and get them, without the owner in the loop.

## 2. What a user can do

- **Ask the assistant.** "Έχει ελληνικούς υπότιτλους το Severance;" → `check_subtitles`.
  "Φτιάξε ελληνικούς για τη σεζόν 2" → `request_subtitles` → a confirmation card → click.
- **Use the Subtitles page** (`/subtitles`): search the server's library, pick a season, see
  each episode's state (has Greek / missing / being made / can't be made / not downloaded),
  tick the missing ones, request.
- Follow progress on the same page. When an episode's subtitle lands, the hub refreshes that
  Plex item so it appears in the player without waiting for a library scan.

## 3. How it fits the hub's rules

| Rule (HANDOFF §5) | How it holds |
|---|---|
| Write tools never execute when the model calls them (§5.4) | `request_subtitles` is in `WRITE_TOOLS`; its prepare handler only calls Omnisub's read-only lookup. The request is filed by `execute_request_subtitles`, reachable only through `POST /api/chat/confirm`. |
| No tool takes a user identifier (§5.3) | The requester is injected from the session; the quota and the request list are scoped to the caller. |
| Every claim traces to a live API response (§2) | Episode states and reasons come from Omnisub's lookup, which reads the filesystem and probes the containers. |
| Prefer merging over adding tools (§5.5) | Two tools (read + write), matching `check_media` / `request_media`. |

The manual page acts directly: a click on it is the human confirmation, as with
`/api/requests/create`. Quota, library check and duplicate guard live in `app/subtitles.py` and
apply to both paths.

## 4. Division of labour

- **Hub** (`app/subtitles.py`): resolves a title to *library* items only (Radarr/Sonarr lookup →
  `get_by_external_id`), enforces `SUBTITLE_REQUESTS_PER_DAY` (admins exempt), de-duplicates an
  in-flight request, stores a `SubtitleRequest` row, polls Omnisub (`SUBTITLE_POLL_INTERVAL`) and
  refreshes Plex per finished episode.
- **Omnisub**: decides how each episode gets a subtitle — translate a sidecar, extract a muxed
  track first, or report that there is nothing to translate from — creates the project, builds
  the context guide and glossary on first use, and runs its normal translation queue.

## 5. Configuration

```
OMNISUB_URL=http://<omnisub-host>:8000
OMNISUB_API_KEY=<Omnisub -> Settings -> Security>
OMNISUB_LANGUAGE=el
SUBTITLE_POLL_INTERVAL=90
```

`SUBTITLE_REQUESTS_PER_DAY` was removed on 2026-10-31 (owner: users have no quota). An old
`.env` that still sets it is harmless (unknown settings are ignored).

`python scripts/check_integrations.py` verifies reachability, the key, and that Omnisub has
Sonarr/Radarr and ffmpeg. Omnisub caps one request at `on_demand_max_episodes` (default 30).

## 6. Code map

| Piece | Where |
|---|---|
| Omnisub client (codes, connect-only retries) | `backend/app/integrations/omnisub.py` |
| Shared logic, quota, poller, messages | `backend/app/subtitles.py` |
| Tools / handlers / card payload | `agent/tools.py`, `agent/handlers.py`, `agent/loop.py::_public_confirmation` |
| Manual API | `backend/app/routers/subtitles.py` (`/api/subtitles/{search,lookup,request,me}`) |
| Plex refresh | `integrations/plex.py::episode_keys`, `refresh_item` |
| UI | `frontend/src/pages/Subtitles.tsx`, `SubtitleConfirmationCard` in `pages/Chat.tsx` |
| Tests | `backend/tests/test_subtitles.py` |

## 7. 2026-10-31 extension

Owner decisions: anyone may ask for a retranslation; a Greek file Omnisub did not write is
**replaced with no backup**; a whole show is one request; out-of-sync subtitles get the Plex
offset walkthrough plus an optional permanent fix; no per-user quota.

| What | How |
|---|---|
| Existing Greek is detected | Omnisub checks the video's folder for `<name>.el.srt/.ass` (any el/gr/ell/greek variant) and the container's tracks. Lookup rows say `origin` (`omnisub` / `other` / `embedded`) and `retranslatable`. |
| Missing ones only | A season or show request covers only episodes without Greek (unchanged Omnisub routing). |
| Retranslation | `retranslate: true` on the request. Omnisub queues a full new translation (`force`, `disable_tm`) and marks the episode `replace_target_once`, so its export overwrites the old file and removes other Greek dialogue sidecars of that video. No English source → `unavailable/no_source_language`, existing file kept. Hub: `request_subtitles(retranslate=true)` card, "Κακοί υπότιτλοι; Νέα μετάφραση" mode on `/subtitles`. |
| Whole show | No season = whole show. `subtitles.submit_show` files one Omnisub request per season with work (chunked at Omnisub's `max_episodes`) under one `batch_id`; page and notifications treat the batch as one. |
| Status while waiting | Omnisub reports `queue_position` per queued episode and a request `throughput` (`quota` + `paused_until`, `paused`, `stopped`). The page shows "Συνεχίζει γύρω στις 17:42 — …"; `check_subtitles` returns `my_requests` with the same, in Greek time. |
| Notifications | One push per request or batch when it finishes: completed / retranslated ("αν βλέπεις ακόμα τους παλιούς, διάλεξε ξανά…") / partial / failed. While the daily quota holds the rest back, at most one progress push a day. Without push: an unseen count on the Subtitles tab (`GET /api/subtitles/unseen`; opening the page clears it), and the chat offers to turn notifications on after a request. |
| Timing fix | Prompt walks the user through the player's offset in ~500 ms steps (+ when subs are early, − when late). Then `fix_subtitle_timing` (write tool, card) → Omnisub `POST /api/on-demand/subtitles/shift`. The file is shifted on disk; for Omnisub's own files the offset is also kept on the episode and reapplied at every export. Direction is asked in words (early/late), so it does not depend on Plex's sign. |
| Guide | `content/guides/subtitles.{el,en}.md`: "Όταν οι υπότιτλοι δεν είναι συγχρονισμένοι". **Where the offset sits in each Plex app, and that + means "later", is not yet confirmed on a real device.** |

Schema: `subtitle_requests` gained `retranslate`, `batch_id`, `throughput_json`, `seen_at`,
`last_progress_push_at`; `db._add_missing_columns()` adds them to an existing database at start.
Omnisub's side is documented in its `docs/ON_DEMAND_API.md`.
