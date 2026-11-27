# Original User Request

## 2026-09-12T11:59:10Z

Align MorpiceHub with a Pulsarr-first media request workflow (Plex Watchlist sync) while enabling a manual kickstart / auto-search capability on Radarr and Sonarr for pending, stuck, or unmonitored items.

Working directory: p:/Projects/MorpiceHub
Integrity mode: development

## Requirements

### R1. Pulsarr-First Request Pipeline
When a user or the AI Concierge requests new media (via Discover Search or chat request_media), the application must add the item exclusively to the user's Plex Watchlist (plex_discover.add_to_watchlist) and record RequestAudit with result="submitted". Initial creation must not directly inject the item into Radarr or Sonarr, leaving quota enforcement, routing, and approvals to Pulsarr.

### R2. Selective Kickstart / Auto-Search Exposure
Expose the manual auto-search ("Search Now / Kickstart") action strictly on existing requested items in the /requests view (and through the AI agent when specifically asked to kickstart an existing request). The action must only be enabled if the request is in queued or stuck state, unmonitored in Radarr/Sonarr, or has no active download progress (0% / 0 B/s). It must be hidden or disabled when a download is actively running or when the media file is already completed on disk.

### R3. Resilient Search & Pre-Sync Handling
When kickstart is triggered on an existing request:
- If the item already exists in Radarr/Sonarr: ensure monitored: true, verify the pulsarr-<username> tag is applied, and fire the appropriate search command (MoviesSearch for Radarr; SeriesSearch, SeasonSearch, or EpisodeSearch for Sonarr).
- If the item has not yet been synced to Radarr/Sonarr by Pulsarr: immediately create the entry in Radarr/Sonarr with tag pulsarr-<username> and initiate the search command so the user is not blocked waiting for a periodic Pulsarr sync cycle.

### R4. Action Feedback and User Notifications
Every kickstart or request action must return a clear, structured notification to the user (via toast/banner on /requests and assistant responses in Chat) detailing whether the item was newly created or already present, whether the search was dispatched, or the specific failure diagnosis if unreachable or misconfigured.

## Acceptance Criteria

### Request Pipeline
- [ ] New media requests from Discover search add to the Plex Watchlist and log RequestAudit without invoking direct Radarr/Sonarr add during the initial create endpoint.
- [ ] Chat agent uses watchlist-first request_media for new media queries, reserving direct search commands for explicit re-search or kickstart requests.

### Kickstart Action & Visibility
- [ ] In /requests, the "Search Now / Nudge" action button only appears on items that are queued, stuck, unmonitored, or idle (0% progress, 0 speed).
- [ ] The action is hidden or disabled for items with active download speeds or completed media on disk.
- [ ] Triggering kickstart on an existing request properly promotes unmonitored items to monitored, adds the user tag pulsarr-<username>, and dispatches MoviesSearch or SeriesSearch/SeasonSearch/EpisodeSearch.
- [ ] If Pulsarr has not yet synced the item to Radarr/Sonarr, kickstart adds it with the user tag and launches search.

### Verification & Stability
- [ ] All automated tests in backend/tests/ pass via pytest.
- [ ] Frontend builds with 0 errors via npm run build.
- [ ] User receives clear feedback banners for both successful dispatches and failed attempts.
