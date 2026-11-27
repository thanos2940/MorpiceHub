# Project: MorpiceHub Pulsarr-First & Kickstart Alignment

## Architecture
- **Plex Discover / Watchlist**: Authoritative entry point for media requests. Items requested by users or AI Concierge are added to Plex Watchlist with user auth tokens.
- **Pulsarr**: External daemon that monitors Plex Watchlist, applies quotas/rules, and syncs approved requests to Radarr/Sonarr.
- **Backend (FastAPI)**:
  - `backend/app/routers/requests.py`: Request management endpoints (`/create`, `/me`, `/auto-search`, `/cancel`).
  - `backend/app/integrations/plex_discover.py`: Interacts with Plex Discover Watchlist API.
  - `backend/app/integrations/arr.py`: Radarr and Sonarr client managing tags (`pulsarr-<username>`), monitored state, lookup, and command dispatches (`MoviesSearch`, `SeriesSearch`, `SeasonSearch`, `EpisodeSearch`).
  - `backend/app/agent/`: AI Concierge with `prompt.py`, `tools.py`, `handlers.py`, and `loop.py`.
  - `backend/app/models.py`: SQLModel database models including `RequestAudit`.
- **Frontend (React + Vite + TypeScript)**:
  - `frontend/src/pages/Requests.tsx`: User requests view, Discover search candidates, status badges, kickstart buttons, floating toast notifications.
  - `frontend/src/api.ts`: API client and data contracts.
  - `frontend/src/i18n.ts`: Localization dictionaries (EN / EL).

## Feature Inventory
| # | Feature | Description | Milestone | Source |
|---|---------|-------------|-----------|--------|
| F1 | Pulsarr-First Request Creation | `/api/requests/create` adds to Plex Watchlist exclusively; removes eager Radarr/Sonarr injection; writes `RequestAudit(result="submitted", backend="pulsarr")`. | M1 | ORIGINAL_REQUEST §R1 |
| F2 | Pulsarr-First Chat Request Execution | Chat handler `execute_request_media` adds to Plex Watchlist exclusively; removes eager Radarr/Sonarr injection; writes `RequestAudit(result="submitted", backend="pulsarr")`. | M1 | ORIGINAL_REQUEST §R1 |
| F3 | Chat Prompt Watchlist-First Routing | AI Concierge `prompt.py` routes general requests ("Download X", "Add X") to `request_media` rather than direct arr download. | M1 | ORIGINAL_REQUEST §R1, AC |
| F4 | Expose `monitored` in Requests API | `/api/requests/me` returns `monitored: bool` for items when matched against Radarr/Sonarr libraries. | M2 | ORIGINAL_REQUEST §R2 |
| F5 | Resilient Kickstart / Auto-Search Backend | `POST /api/requests/auto-search` verifies item, sets `monitored: true`, ensures tag `pulsarr-<username>`, fires `MoviesSearch` or `SeriesSearch`/`SeasonSearch`/`EpisodeSearch`; pre-sync creates entry if not in Radarr/Sonarr. | M2 | ORIGINAL_REQUEST §R3 |
| F6 | Structured Diagnostic Feedback API | `/api/requests/auto-search` returns detailed status (created_new, already_present, search_fired, error_diagnosis). | M2 | ORIGINAL_REQUEST §R4 |
| F7 | Cleanup Discover Search Candidate UI | Remove "Auto Search" button from un-requested Discover search candidates in `Requests.tsx`; `handleCreateRequest` exclusively creates request. | M3 | ORIGINAL_REQUEST §R1 |
| F8 | Selective Kickstart Button UI | In `Requests.tsx`, "Search Now / Nudge" action is visible only for queued, stuck, unmonitored (`monitored === false`), or idle (`progress === 0 && 0 B/s`). Hidden/disabled when downloading (>0%) or completed. | M3 | ORIGINAL_REQUEST §R2 |
| F9 | Re-expose Download Speed Indicator | In `Requests.tsx`, display `item.download_speed` alongside ETA on downloading cards to provide visual clarity for idle vs active downloads. | M3 | ORIGINAL_REQUEST §R2 |
| F10 | Viewport-Sticky Toast Notifications | Replace header-scoped banner in `Requests.tsx` with floating toast with 5s auto-dismiss and structured status/diagnosis details. | M3 | ORIGINAL_REQUEST §R4 |
| F11 | UI Localization (EN/EL) | Add translation strings for Search Now, Nudge, Unmonitored, and kickstart notifications in `frontend/src/i18n.ts`. | M3 | ORIGINAL_REQUEST §R4 |
| F12 | AI Concierge Kickstart Gating | AI Concierge `download_media` / kickstart tool is documented and restricted to explicit re-search / kickstart queries for existing requests. | M4 | ORIGINAL_REQUEST §R2, §R3 |
| F13 | Full E2E Test Suite & Hardening | 100% pass across all E2E test tiers and 0-error frontend build, plus white-box adversarial verification. | M5 | ORIGINAL_REQUEST §Acceptance Criteria |

## Milestones
| # | Name | Scope | Dependencies | Status |
|---|------|-------|-------------|--------|
| M1 | Pulsarr-First Request Pipeline | Backend `create_request`, chat `execute_request_media`, `prompt.py` routing, `RequestAudit` result="submitted" | none | DONE |
| M2 | Selective Kickstart Backend & Resilient Search | `/api/requests/auto-search` resilient handling, pre-sync creation, tag `pulsarr-<username>`, commands, `monitored` flag in `/api/requests/me` | M1 | PLANNED |
| M3 | Frontend Requests UI & Notifications | `Requests.tsx` candidate cleanup, `canKickstart` visibility guard, speed display, floating toast, `api.ts`, `i18n.ts` | M2 | PLANNED |
| M4 | Chat Assistant Kickstart Integration | Tool definitions, prompt guidelines, confirmation handling for kickstart vs watchlist | M1, M2 | PLANNED |
| M5 | Final Milestone: E2E Tests & Hardening | Pass 100% of E2E tests (Tiers 1-4), adversarial test hardening (Tier 5), full pytest + npm build | M1, M2, M3, M4 | PLANNED |

## Interface Contracts

### Backend Request Creation Contract
- **Endpoint**: `POST /api/requests/create`
- **Behavior**:
  - Validates user quota/status.
  - Calls `plex_discover.add_to_watchlist(token, rating_key)`.
  - Creates DB `UserRequest` record (status="queued").
  - Writes `RequestAudit(user_id=user.id, media_type=..., title=..., backend="pulsarr", result="submitted", detail="Added to Plex Watchlist")`.
  - **Does NOT** invoke `radarr.add_or_search_movie` or `sonarr.add_or_search_series`.
- **Response**: `{"status": "ok", "message": "...", "request_id": int}`

### Backend Kickstart / Auto-Search Contract
- **Endpoint**: `POST /api/requests/auto-search`
- **Payload**:
  ```json
  {
    "title": "Inception",
    "media_type": "movie",
    "year": 2010,
    "tmdb_id": 27205,
    "season": null,
    "episode": null,
    "request_id": 12
  }
  ```
- **Behavior**:
  - If in Radarr/Sonarr: updates `monitored: true`, ensures tag `pulsarr-<username>`, dispatches search command (`MoviesSearch`, `SeriesSearch`, `SeasonSearch`, `EpisodeSearch`).
  - If not in Radarr/Sonarr: performs lookup, creates entry with `monitored: true` and tag `pulsarr-<username>`, dispatches search command.
- **Response**:
  ```json
  {
    "status": "success",
    "created_new": false,
    "command_sent": true,
    "command_name": "MoviesSearch",
    "message": "Movie is monitored and auto-search dispatched.",
    "monitored": true
  }
  ```

### Requests List Item Contract (`UserRequestItem`)
- **Endpoint**: `GET /api/requests/me`
- **Fields added/verified**:
  - `monitored`: `Optional[bool]` (true if monitored in Radarr/Sonarr, false if unmonitored, null if not in Radarr/Sonarr).
  - `download_speed`: `Optional[str]` (e.g., "12.4 MB/s" or "0 B/s").
  - `progress`: `float` (0-100).
  - `status`: `"queued" | "downloading" | "completed" | "stuck" | "cancelled"`.

### Frontend `canKickstart` Visibility Guard
```typescript
export function canKickstart(item: UserRequestItem): boolean {
  if (item.status === "completed" || item.status === "cancelled") {
    return false;
  }
  if (item.status === "queued" || item.status === "stuck") {
    return true;
  }
  if (item.monitored === false) {
    return true;
  }
  if (item.status === "downloading") {
    const isIdleSpeed = !item.download_speed || item.download_speed === "0 B/s" || item.download_speed.startsWith("0 ");
    const isZeroProgress = Number(item.progress || 0) === 0;
    return isZeroProgress && isIdleSpeed;
  }
  return false;
}
```

## Code Layout
- Backend Source: `backend/app/`
  - Routers: `backend/app/routers/requests.py`, `backend/app/routers/discover.py`
  - Integrations: `backend/app/integrations/arr.py`, `backend/app/integrations/plex_discover.py`
  - Agent: `backend/app/agent/prompt.py`, `backend/app/agent/tools.py`, `backend/app/agent/handlers.py`
  - Database Models: `backend/app/models.py`
- Backend Tests: `backend/tests/`
  - `test_requests.py`
  - `test_arr_auto_search.py`
  - `test_chat_flow.py`
  - `test_confirmation.py`
  - `e2e/`: E2E test suite directory
- Frontend Source: `frontend/src/`
  - `pages/Requests.tsx`
  - `api.ts`
  - `i18n.ts`
