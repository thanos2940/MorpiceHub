# MorpiceHub: Project Documentation (handoff)

**Written:** 2026-10-25, from the repo files, the memory folder and the session transcripts dated 2026-09-07 to 2026-09-30.
**Audience:** a person or a new AI agent with no access to earlier conversations.
**Companion docs (in the repo):** [README.md](README.md) (setup and operator guide), [docs/HANDOFF.md](docs/HANDOFF.md) (engineering reference, last updated 2026-09-07), [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), [docs/DEPLOYMENT_OPERATIONS.md](docs/DEPLOYMENT_OPERATIONS.md), [docs/OMNISUB_ROADMAP.md](docs/OMNISUB_ROADMAP.md), [docs/MOVE_TO_SERVER.md](docs/MOVE_TO_SERVER.md), [PROJECT.md](PROJECT.md) and [ORIGINAL_REQUEST.md](ORIGINAL_REQUEST.md) (the Sept 12 "Pulsarr-first and kickstart" plan), [TEST_INFRA.md](TEST_INFRA.md) and [TEST_READY.md](TEST_READY.md), [mobile_experience_review.md](mobile_experience_review.md).

Where this document and the files disagree, the files win. Items marked **unverified** could not be checked from the files or transcripts, or they need a live service.

---

## Contents

1. Summary
2. Vision and concept
3. The user and how to work with them
4. Architecture and how it works
5. How to build, run, test and verify
6. What has been done (dated history and current state)
7. Decisions and their reasons
8. Lessons, traps and gotchas
9. Current state
10. What remains to be done
11. Memories (merged from the memory folder and sessions)
12. Sources

---

## 1. Summary

- **What it is:** a private web hub for Thanos's Plex server, used by about 10 to 30 Greek-speaking users. It is one FastAPI container that also serves the built React web app under `/hub`. Public URL in `.env`: `https://morpice.ddns.net/hub`.
- **Centrepiece:** an AI "concierge" (Gemini Interactions API) that speaks for the server. It answers from live tool calls (Tautulli, Plex, Radarr, Sonarr, Pulsarr, qBittorrent, Omnisub), not from memory, and it can escalate to the owner on Discord with diagnostics attached.
- **Other features:** content requests (written to the user's own Plex watchlist, which Pulsarr then processes), manual "kickstart" search on Radarr/Sonarr, stuck-download diagnosis, Greek subtitles on demand via Omnisub, bilingual tutorials, a status page, Web Push, and an iOS-style installable web app.
- **Where it stands:** feature-rich and tested in code. The last substantive work was on 2026-09-30, and it ended with the new build not deploying cleanly: login returned 404 through the domain. That is still open (see section 9).
- **Version control:** the project is **not a git repository**. There is no history, no branch and no commit. Back up before any risky change.

## 2. Vision and concept

**Goal.** Thanos is the only support desk for his Plex server. Every problem (buffering, bad quality, a missing title, "how do I turn on subtitles?") reached him personally. MorpiceHub is the self-service surface. Its measure of success: most questions are answered without him, and the ones that still reach him arrive with diagnostics ("Nikos, buffering, 4K to 1080p transcode at 0.7x, 6 streams active") instead of "plex is broken".

**Who it is for.** Thanos (owner and admin) and his Greek-speaking users, mostly on phones. The app is bilingual Greek and English. The default locale is Greek (`DEFAULT_LOCALE=el`), and the assistant replies in the language the user writes in.

**Guiding ideas (from HANDOFF section 2, sessions, and memory):**
- **The assistant knows nothing about the server and is never asked to.** It is a thin natural-language layer over deterministic tool calls. Every factual claim must trace to a live API response. Do not put server knowledge in the prompt when a tool can fetch it.
- **Privacy is enforced in code, not in the prompt.** Server-load data is anonymous at source. No tool takes a user identifier; the caller comes from the session cookie.
- **Writes need a human click.** Side-effecting tools only prepare a confirmation card. Only `POST /api/chat/confirm` (or the manual UI endpoints) executes, which blocks prompt injection from TMDB text or release names.
- **Requests go through Plex, not around Pulsarr.** Pulsarr has no write API, and its routing, quotas and approvals must stay in force.
- **Boring, inspectable tech.** FastAPI, React/Vite/TypeScript/Tailwind, SQLite (WAL), Docker Compose. The same stack as Thanos's other project, Omnisub.
- **Web app only.** Thanos explicitly does not want a native or App Store iOS app (2026-09-30). Everything must work as an installed PWA, including Web Push.
- **Calm UI.** Few options on screen, soft colours, one primary action per screen, colour only for meaning (2026-09-09 and 2026-09-30).

**Non-goals / rejected:** a native app; Firestore; a vector database for guides (see section 7); writing directly to Radarr/Sonarr from chat without a gate.

**What "done" looks like (from the docs and transcripts):**
1. Plex sign-in works from a phone at `https://morpice.ddns.net/hub` (not yet confirmed; see section 9).
2. The assistant can explain a live transcode, report anonymous server load, say whether a title is on the server or downloading, and submit requests and kickstarts only after confirmation.
3. Escalations to Discord carry diagnostics.
4. Greek subtitles can be requested and show up in Plex.
5. The test suite passes, `npm run build` is clean, and each live integration has been exercised at least once (many are still unverified; see section 10).

Open ideas not built: a reply path from the owner back into the hub (escalation is one-way); a cheap intent classifier to skip Gemini for trivial questions if quota becomes a problem (HANDOFF section 8).

## 3. The user and how to work with them

**Role.** Thanos is the owner, the sole admin, and the sole developer-operator. He runs the services on a Windows machine at `192.168.2.166`. He has said he does **not write code by hand**: he directs and reviews. Deliverables must be complete, runnable and documented well enough to operate without reading the source (memory, 2026-09-07).

**Language.** He writes in English and in Greek, often in the same session. Greek UI copy is the product's default. He reads Greek fluently and sometimes pastes Greek-language error text. When he writes Greek, answer in Greek unless asked otherwise. In UI strings he is addressed with the accusative "Θάνο" (`OWNER_DISPLAY_NAME=Θάνο`), and Greek copy must read as native, not translated.

**Preferences and rules he has set:**
- **Verify, don't assert.** He wants proof. Previous sessions checked the real backend, the real browser and the real API, and they reported test counts and build status. Do the same, and say plainly what was not verified.
- **Simple, not cluttered.** He asked for "less text, fewer options, no tags like '2 minutes read'" (2026-09-09), and for soft, not intense, colours (2026-09-30: "gentle colours that don't tire the eye; emphasis only for what matters").
- **Mobile first**, then desktop. A desktop layout is separate (sidebar from 1024px; the dock stays on tablets).
- **Web app only.** No App Store, no native wrapper. He asked for "whatever is supported for a web app" (2026-09-30).
- **Confirm before anything that changes behaviour the users see.** Several decisions (for example download_media, section 9) were left for him to choose. Ask rather than decide when a choice alters the product.
- **Keep the owner in control of money and data.** Gemini quota is paid. Do not run tests that spend quota or post to Discord without saying so (section 8 explains that the suite currently does).
- **Tell him when something is broken on his server**, with the exact commands to run (PowerShell, Windows). Previous replies gave `curl.exe` commands and `Get-NetTCPConnection`-style checks in PowerShell.
- **Corrections he has made:** asked the assistant to stop changing things it had not been asked to (the download_media question was raised as a bug, not a feature); asked it to check its own claims about Tautulli with evidence (2026-09-12: "Did you do anything on tautulli?"). The answer that worked was file timestamps and the backend log, not reassurance.
- **Usage limits.** Sessions have hit the usage limit (2026-09-30). When a session is close to a limit, finish the piece in hand and say what is left.

**Working agreements in the sessions:**
- Multi-agent orchestration was used for the Sept 12 milestone work (`.agents/`). It is finished, but its artifacts are still in the repo.
- He often pastes terminal output or screenshots and expects the next step to follow from them.

## 4. Architecture and how it works

### 4.1 Topology

```
Internet ──TLS reverse proxy (nginx/Caddy/IIS/router; not yet confirmed)──▶ MorpiceHub (one FastAPI container / one Windows process on :2940)
                                                                              │  SQLite (WAL) at data/morpicehub.db
                                                                              │  serves /api/* and the built SPA at /hub (PUBLIC_URL path prefix)
        ┌──────────┬──────────┬──────────┬──────────┬──────────┬──────────┬──────────┐
        ▼          ▼          ▼          ▼          ▼          ▼          ▼          ▼
      Plex     Tautulli    Radarr     Sonarr    Pulsarr  qBittorrent  Discord   Omnisub (optional)
   :32400      :8181/tautulli :7878  :8989     :3003      :8080      webhook   subtitles
        ▲
        └── Plex Discover (discover.provider.plex.tv): watchlist writes made with each user's own Plex token
Gemini Interactions API (generativelanguage.googleapis.com/v1beta)  ← chat model
Web Push (backend app/push.py, VAPID keys auto-created in DATA_DIR)
```

The hub is the only internet-facing service. Radarr, Sonarr, Tautulli, Pulsarr and qBittorrent are internal, and their API keys stay on the server. The LAN IPs above are from `.env` and the docs.

### 4.2 Main flows

**A. Chat turn (`POST /api/chat/stream`, SSE).** `routers/chat.py` opens its own DB session, loads the user's Gemini interaction id, and calls Gemini with the tool declarations. Text deltas go to the browser. On `requires_action`, `agent/loop.py` runs read handlers (`READ_HANDLERS` in `agent/handlers.py`) and emits `tool_activity` events, then continues with the results. The loop is capped at 4 rounds. Write tools (`WRITE_TOOLS` in `agent/tools.py`: `request_media`, `download_media`, `contact_owner`, `request_subtitles`) return a confirmation card. Confirmation is `POST /api/chat/confirm`, with a single-use token bound to user and conversation (10-minute TTL).

**B. Content request (Pulsarr-first).** The user confirms a card, or uses Discover Search on `/requests`. The hub decrypts that user's stored Plex token and calls `plex_discover.add_to_watchlist` (`integrations/plex_discover.py`). A `UserRequest` (status queued) and a `RequestAudit` (`result="submitted"`, `backend="pulsarr"`) are written. Radarr and Sonarr are **not** touched at create time. Pulsarr then applies routing, quotas and approvals.

**C. Kickstart / auto-search (`POST /api/requests/auto-search`, `routers/requests.py:813`).** For an existing request: if the item is in Radarr or Sonarr, set `monitored: true`, ensure tag `pulsarr-<username>`, and dispatch `MoviesSearch` or `SeriesSearch`/`SeasonSearch`/`EpisodeSearch`. If it is not there yet, look it up and create it with the tag, then search. The response is structured (`created_new`, `command_sent`, `command_name`, `monitored`, plus a diagnosis on failure). The UI shows "Search Now" only when `canKickstart` allows it (`frontend/src/pages/Requests.tsx`).

**D. Playback diagnosis.** `integrations/tautulli.py` (`derive_playback_diagnosis`) turns a session's transcode data into plain-language causes: subtitle burning (image subs), downscaling, codec incompatibility, speed below 1.0x, and buffering. `get_server_load` returns counts and bandwidth only.

**E. Stuck downloads.** `integrations/download_health.py` classifies why a download stopped (for example `no_space`, `import_failed`, `permissions`, idle or no seeds). It reads Radarr and Sonarr `statusMessages` first and falls back to qBittorrent state (`integrations/qbittorrent.py`, `integrations/downloads.py`). Non-technical users see a message that points them to Discord.

**F. Subtitles.** `app/subtitles.py` resolves a title to library items only, enforces a per-user daily quota (`SUBTITLE_REQUESTS_PER_DAY`, admins exempt), de-duplicates in-flight requests, stores a `SubtitleRequest`, polls Omnisub (`SUBTITLE_POLL_INTERVAL`), and refreshes the Plex item per finished episode. Omnisub decides how to make each subtitle. The manual page is `/subtitles`.

**G. Authentication.** Plex OAuth PIN flow: `/api/auth/pin` starts it. The frontend polls `/api/auth/claim`, which returns **202 while the PIN is not yet approved**. `api.ts:395` treats 202 as "pending", not success. `authorise()` in `auth/plex_oauth.py` checks: owner (`ADMIN_PLEX_USER_ID`, the numeric Plex account id) grants admin, and otherwise the Plex user must appear in Tautulli's user list (`tautulli_user_id`). The session cookie is `morpicehub_session`, signed with a key derived from `SESSION_SECRET` (HKDF, label `session-cookie`). Plex tokens are stored encrypted with Fernet, using a second HKDF key (label `plex-token-encryption`). Rotating `SESSION_SECRET` logs everyone out and makes stored tokens unreadable, which degrades to a re-login.

**H. Guides.** Markdown with YAML frontmatter in `content/guides/<id>.<locale>.md` (`el` and `en`), mounted read-only into the container. Titles and summaries go into the system prompt. The model pulls full text with `search_guides`. An admin reload is `POST /api/guides/reload`.

**I. Push.** `app/push.py` (Web Push, VAPID, only `cryptography` added as a dependency). Routes in `routers/push.py`. Keys are generated into `DATA_DIR` on first use. Added 2026-09-30.

### 4.3 Key files and folders

| Path | What it does | Read before changing |
|---|---|---|
| `backend/app/main.py` | App factory, `/hub` prefix handling, SPA mount (`app.mount("/")`), routers | yes |
| `backend/app/config.py` | pydantic-settings; `public_url` path prefix; `integration_status()` | yes |
| `backend/app/models.py` | SQLModel tables (`User`, `UserRequest`, `RequestAudit`, `SubtitleRequest`, conversations, escalations) | yes |
| `backend/app/db.py` | Engine, WAL pragmas | |
| `backend/app/security.py` | HKDF keys, cookie signing, Fernet token encryption | yes |
| `backend/app/auth/plex_oauth.py` | PIN flow and `authorise()`, the access-control decision | yes |
| `backend/app/auth/deps.py` | `get_current_user`, `require_admin` | |
| `backend/app/agent/tools.py` | Tool declarations, `WRITE_TOOLS` gate | **yes** |
| `backend/app/agent/handlers.py` (1,281 lines) | Tool implementations; `READ_HANDLERS` (line ~1259); prepare/execute split for writes | **yes** |
| `backend/app/agent/loop.py` | Orchestration and confirmation gate | **yes** |
| `backend/app/agent/gemini.py` | Interactions API client, SSE parser, circuit breaker | yes |
| `backend/app/agent/prompt.py` | System instruction (tone and judgement; facts come from tools) | yes |
| `backend/app/agent/log_analysis.py` | Trims Plex server logs for the assistant (last 4 MB, capped output, 90 s cache) | |
| `backend/app/integrations/base.py` | Shared httpx client, retry, TTL caches | |
| `backend/app/integrations/tautulli.py` | Session data, server load, `derive_playback_diagnosis` | **yes** |
| `backend/app/integrations/arr.py` (772 lines) | Radarr and Sonarr client (same API generation) | yes |
| `backend/app/integrations/plex_discover.py` | Watchlist write (the request path) | **yes** |
| `backend/app/integrations/pulsarr.py` | Read-only quota and approval status | |
| `backend/app/integrations/download_health.py` | Stuck-download classification | |
| `backend/app/integrations/downloads.py`, `qbittorrent.py` | Download state | |
| `backend/app/integrations/discord.py` | Escalation embeds | |
| `backend/app/integrations/omnisub.py` | Omnisub client | |
| `backend/app/integrations/plex.py` | Local library search, `episode_keys`, `refresh_item` | |
| `backend/app/subtitles.py` | Subtitle request logic, quota, poller | |
| `backend/app/push.py` | Web Push | |
| `backend/app/guides.py` | Guide loading, keyword search, prompt index | |
| `backend/app/routers/requests.py` (1,217 lines) | `/api/requests/{me,search,create,auto-search,{id}/cancel}` | **yes** |
| `backend/app/routers/chat.py` | `/api/chat/*` (SSE stream, confirm) | yes |
| `backend/app/routers/{auth,status,admin,guides,health,push,subtitles}.py` | Other API routers | |
| `backend/tests/` | pytest suite (see section 5) | |
| `frontend/src/api.ts` (719 lines) | API client and types (`ChatEvent` union); PIN 202 handling | yes |
| `frontend/src/pages/Chat.tsx` (1,645 lines) | The assistant UI; confirmation cards | yes |
| `frontend/src/pages/Requests.tsx` (751 lines) | Requests, Discover search, `canKickstart`, toasts | yes |
| `frontend/src/pages/{Subtitles,Status,Guides,Admin,Account,Login}.tsx` | Other pages | |
| `frontend/src/components/Layout.tsx`, `NavBar.tsx`, `Sheet.tsx` | iOS-style shell, tab bar, bottom sheets | |
| `frontend/src/index.css`, `tailwind.config.js` | Design tokens (`canvas`, `surface`, `label`, `accent`, `positive`…), `.btn-*`, `.row`, `.tile-*` | yes |
| `frontend/src/i18n.ts` (1,133 lines) | EN and EL strings | |
| `frontend/src/main.tsx` | Registers the PWA service worker (also in dev, which is a trap; see section 8) | |
| `frontend/public/` | Manifest, icons, splash, `sw.js` | |
| `content/guides/` | 5 tutorials × 2 locales (getting-started, pin-libraries, playback-quality, request-content, subtitles) | |
| `scripts/check_integrations.py` | Exercises every integration; prints no secrets | **run first** |
| `scripts/plex_ids.py` | Gets `PLEX_MACHINE_ID` and the admin id | |
| `scripts/gui_manager.py` | tkinter Control Center (`MorpiceHub.bat`) | |
| `scripts/setup_windows_server.ps1` | Firewall rule and boot scheduled task (elevated) | |
| `scripts/make_splash.py`, `generate_pwa_icons.py`, `audit_css_classes.py` | Asset generation and a CSS class audit | |
| `MorpiceHub-Server.bat` | Headless launcher (uvicorn, logs to `logs/server.log`) | |
| `Dockerfile`, `docker-compose.yml` | Two-stage image (Node builds SPA; Python 3.12 runs it); `127.0.0.1:2940` only | |
| `data/` | SQLite DB and `-wal`/`-shm` files (gitignored). Runtime data. | do not copy without the `-wal` file |
| `logs/` | `server.log` (Sept 9–11 only in this copy) | |
| `graphify-out/` | Knowledge-graph output from 2026-09-12 (stale) | |
| `.agents/` | Multi-agent orchestration artefacts (Sept 12–13). Historical only. | |
| `content.zip` | 55 MB archive of the project tree, dated 2026-09-30 21:30 (see section 12) | |
| `mobile_experience_review.md` | Mobile UX review, with a 2026-09-30 note at the top for the redesign | |
| `.env` / `.env.example` | Settings. `.env` holds live secrets and is gitignored. Do not copy values into docs. | |

### 4.4 Configuration (names only; values are secrets or live)

From `.env.example`, and present in the live `.env`:

- **Public and security:** `PUBLIC_URL` (`https://morpice.ddns.net/hub` in the live `.env`), `SESSION_SECRET` **[secret omitted; in `.env`]**, `DEBUG` (`false`), `DEFAULT_LOCALE` (`el`), `OWNER_DISPLAY_NAME` (`Θάνο`).
- **Plex:** `PLEX_URL` (`http://192.168.2.166:32400`), `PLEX_TOKEN` **[secret omitted; in `.env`]**, `PLEX_MACHINE_ID`, `ADMIN_PLEX_USER_ID`.
- **Tautulli:** `TAUTULLI_URL` (`http://192.168.2.166:8181/tautulli`), `TAUTULLI_API_KEY` **[secret omitted; in `.env`]**.
- **Arr and downloads:** `RADARR_URL` (`:7878`), `RADARR_API_KEY`, `SONARR_URL` (`:8989`), `SONARR_API_KEY`, `PULSARR_URL` (`:3003`), `PULSARR_API_KEY`, `QBITTORRENT_URL` (`:8080`), `QBITTORRENT_USERNAME`, `QBITTORRENT_PASSWORD` **[secrets omitted; in `.env`]**.
- **Discord:** `DISCORD_WEBHOOK_URL` **[secret omitted; in `.env`]**, `DISCORD_INVITE_URL` (optional).
- **Gemini:** `GEMINI_API_KEY` **[secret omitted; in `.env`]**, `GEMINI_MODEL` (`gemini-flash-lite-latest`), `GEMINI_FALLBACK_MODEL` (`gemini-3.1-flash-lite`), `GEMINI_BASE_URL` (`https://generativelanguage.googleapis.com/v1beta`).
- **Limits:** `RATE_LIMIT_MESSAGES_PER_HOUR` (`40`), `CIRCUIT_BREAKER_THRESHOLD` (`5`), `CIRCUIT_BREAKER_COOLDOWN` (`300` in `.env`; the Ops doc says 60 s by default, which is stale or a different default).
- **Omnisub (optional):** `OMNISUB_URL`, `OMNISUB_API_KEY` **[secret omitted; in `.env`]**, `OMNISUB_LANGUAGE` (`el`). Also `SUBTITLE_REQUESTS_PER_DAY` (default 10) and `SUBTITLE_POLL_INTERVAL` (default 90 s). These two are commented in `.env.example`.
- **Paths:** `DATA_DIR` and `CONTENT_DIR` default to relative paths resolved from the repo root (`data`, `content`, `frontend/dist`). Docker overrides them in `environment:` (`/data`, `/app/content`, `/app/static`).

Where the secrets are: `.env` at the repo root, plus whatever the owner keeps in his own password manager and in each service's settings page. None are reproduced here.

### 4.5 Environment

- **Host:** Windows 11 Pro. Project path `P:\Projects\MorpiceHub`. Target server `192.168.2.166`, the Windows machine that runs Plex, Tautulli, Radarr, Sonarr, qBittorrent and Pulsarr (per `docs/MOVE_TO_SERVER.md`). The hub was moved there on 2026-09-09. Whether it is still running there is **unverified**.
- **Python:** the root `.venv` was created by a Python 3.11 interpreter, but its `pyvenv.cfg` points at a non-project install (`hermes-agent`). `backend/.venv` runs Python 3.13.2 (uv 0.11.30). `pyproject.toml` needs Python ≥3.11. The Dockerfile uses `python:3.12-slim`. Rebuild one clean environment rather than trusting either.
- **Node:** `frontend/node_modules` exists. Dockerfile uses `node:20-alpine`. The versions on the dev machine are not recorded.
- **Browser:** the app is tested mainly in the in-app browser at iPhone, small-Android, landscape and desktop widths. Plex sign-in must be tested from a real phone on the public URL.

## 5. How to build, run, test and verify

### 5.1 First-time setup (from README.md)

```bash
cp .env.example .env                       # then fill it in (never commit it)
python -c "import secrets; print(secrets.token_urlsafe(48))"   # SESSION_SECRET
python scripts/plex_ids.py http://192.168.2.166:32400 <token> # PLEX_MACHINE_ID and ADMIN_PLEX_USER_ID
```

Backend environment (Windows, from the repo root):

```powershell
python -m venv .venv
.venv\Scripts\pip install -e backend[dev]
```

Frontend:

```powershell
cd frontend
npm install
npm run build        # runs: tsc -b && vite build  -> frontend\dist
```

### 5.2 Run

- **Interactive dev (README):**
  ```powershell
  .venv\Scripts\python -m uvicorn app.main:app --app-dir backend --port 2940 --reload --env-file .env
  cd frontend; npm run dev      # separate terminal; Vite on :5173 proxies /api to :2940
  ```
- **Headless, for the server (`MorpiceHub-Server.bat`):** runs uvicorn on `0.0.0.0:2940` in the foreground, logs to `logs\server.log`. It is meant for Task Scheduler (task name `MorpiceHub`): `Start-ScheduledTask -TaskName MorpiceHub`, `Stop-ScheduledTask -TaskName MorpiceHub`. The scheduled task is registered by `scripts\setup_windows_server.ps1` (elevated PowerShell), which also opens the firewall port 2940 on the Private profile.
- **Control Center (`MorpiceHub.bat`):** a tkinter GUI (`scripts/gui_manager.py`) with start and stop buttons and live logs. It needs an interactive desktop session, so it cannot be the boot service. `MorpiceHub-Console.bat` is the same with a visible console.
- **Docker:** `docker compose up -d --build`. Listens on `127.0.0.1:2940` only, for the reverse proxy. **Never built on the dev machine (per README and HANDOFF; still unverified).**
- **Reverse proxy:** must not buffer SSE (`proxy_buffering off`, `proxy_read_timeout 300s`). The app already sends `X-Accel-Buffering: no`. The public path is `/hub`, so the proxy must forward `/hub/api/...` as well (see section 9).

**Before debugging anything, run:**

```powershell
.venv\Scripts\python scripts\check_integrations.py
```

It calls the same client code as the app and makes two small live Gemini calls. It prints no secrets. Note that it uses the real services and spends a little Gemini quota.

### 5.3 Tests

- **Command (from the repo, or `backend/`):**
  ```powershell
  cd backend
  ..\.venv\Scripts\python -m pytest tests -q
  ```
  `pytest.ini` at the root sets `testpaths = backend/tests`, so running from the root also works.
- **Count:** 542 passed on 2026-09-24 (the baseline recorded in that session). Earlier milestones: 59 (Sep 7), 124 (Sep 9), 150 and 171 (Sep 10), 184 (Sep 12), 517 (Sep 13 orchestrator report), 542 (Sep 24). **Not re-run for this document** (see the warning below). A static count finds 455 `def test_` definitions in `backend/tests`, which is not the same as passing tests.
- **Test files:** `conftest.py` (fixtures; sets `SESSION_SECRET`, `DATA_DIR` to a temp dir, `PUBLIC_URL=http://testserver`, and blanks `RADARR_*` and `SONARR_*` only); `test_chat_flow.py`, `test_confirmation.py` (write gate, single-use tokens), `test_privacy.py` (anonymous server load, session scoping), `test_diagnosis.py`, `test_gemini.py` (SSE parsing with `respx` mocks), `test_requests.py`, `test_requests_m1_challenger.py`, `test_requests_m2_challenger.py`, `test_arr_auto_search.py`, `test_m1_chat_execute_challenger.py`, `test_m4_adversarial_challenger.py`, `test_stuck_downloads.py`, `test_qbittorrent.py`, `test_torrent_matching.py`, `test_subtitles.py`, `test_push.py`, `test_security.py`, `test_http_delivery.py`, `test_db_concurrency.py`, `test_availability_index.py`, `test_log_analysis.py`, `test_subpath_routing.py`, and `e2e/test_pulsarr_kickstart_e2e.py` (98 test functions across Tiers 1 to 4; see TEST_READY.md, which is partly stale).
- **Warning: the suite is not isolated.** It sends real traffic to Plex, Gemini (quota), Discord (posts a real message), Tautulli and Pulsarr. Measured on 2026-09-12 (memory). The conftest shown here still blanks only Radarr and Sonarr, so the finding still applies. **Do not run the suite casually.** See section 10, item 4.
- **Frontend check:** `npm run build` (type-check and bundle). Last known: clean. `frontend/dist` (built 2026-09-30 20:54) is newer than every file in `frontend/src` and `backend/app`, so it matches the current source. Whether it was built *after* the last change to `Layout.tsx`/`NavBar.tsx` is **unverified** beyond that timestamp check.
- **Static audits:** `scripts/audit_css_classes.py` finds Tailwind classes that do not exist (the bg-…/98 trap in section 8).

### 5.4 Verifying a change

1. Run the relevant backend tests (carefully; see the warning).
2. `npm run build` in `frontend/` (0 errors).
3. For UI changes: run the dev server, **unregister the service worker and clear site data first** (section 8), then check at phone and desktop widths. Say what was and was not checked on real hardware.
4. For integrations: run `check_integrations.py` on the machine that will run the app (the server, not the PC).
5. For sign-in: test from a real phone on the public URL. A localhost test does not prove `PUBLIC_URL` is right (`docs/MOVE_TO_SERVER.md`).

### 5.5 Test data

Tests use a temp `DATA_DIR`, a fake `SESSION_SECRET` (`test-secret-not-used-anywhere-real`) and `respx`-mocked HTTP. Several tests still reach real hosts (above). The `radarr-test`, `sonarr-test` and `qbittorrent-test` hostnames fail DNS harmlessly. The real Plex, Tautulli, Gemini, Discord and Pulsarr hosts do not. `frontend/test_runner_m3_challenge.mjs` is a standalone script from 2026-09-12, not part of the build.

## 6. What has been done

### 6.1 Dated history

Sources: the session transcripts (`*.jsonl` in the memory project folder), the docs, and git-free file timestamps. "Session" = the transcript id.

| Date | What happened | Source |
|---|---|---|
| 2026-09-07 | Concept agreed: AI concierge over Plex, Tautulli, Radarr, Sonarr, Pulsarr, Discord. Stack chosen to mirror Omnisub. Built the first full version: tools, Gemini Interactions client, Plex OAuth, Plex-watchlist request path (per-user Plex tokens encrypted at rest), guides, Discord escalation. Gemini tool calling confirmed live. Pulsarr API paths confirmed against its OpenAPI spec. Tautulli API found disabled (`api_enabled = 0`). `docs/HANDOFF.md` written. | session 541ed8e4 (Sep 7 17:43–20:02) |
| 2026-09-07 | Memory files created (working style, project, Omnisub, tests, UI). | memory folder |
| 2026-09-09 | Mobile-first UX pass: chat screen went from 326 px to 552 px of usable height at 375×812; error boundary (dock stays visible); history sheet fixed (Tailwind `/98` opacity class dropped silently); desktop sidebar at 1024 px+; Plex log analysis for the assistant (`log_analysis.py`). Moved to the server: `PUBLIC_URL` to `http://192.168.2.166:2940`, `DEBUG=false`, relative paths, `MOVE_TO_SERVER.md`. 124 tests passing. | session 3886970c (Sep 9 10:49–12:37) |
| 2026-09-10 | Stuck-download detection (`download_health.py`): no space, import failed, permissions, no seeds, in Greek and English, with a pointer to Discord. Performance: `/requests/me` title matching replaced by an inverted word index (it had scanned the full Radarr and Sonarr libraries per request). 171 tests passing. | session eef6e83a (Sep 10 21:33–22:26) |
| 2026-09-11 to 09-12 | Full code review (10 finder angles, 15 findings) with 15 fixes and 13 regression tests (184 passing). Found the **PIN 202 bug**: `request()` treated the 202 "not yet approved" response as success, so sign-in stalled. Fixed in `api.ts` (PIN_PENDING). Browser checks on mobile emulation. | session 1c628d8f (Sep 11 23:18–Sep 12 08:37) |
| 2026-09-12 | User reported Tautulli unresponsive on the server. Assistant checked the backend log and file timestamps: no Tautulli calls were made in that session; cause **not found**. `graphify` knowledge graph generated (`graphify-out/`, stale). | session 1c628d8f; graphify-out |
| 2026-09-12 | Requirements written (`ORIGINAL_REQUEST.md`, `PROJECT.md`): Pulsarr-first request pipeline; selective kickstart; resilient search and pre-sync; action feedback. TEST_INFRA.md and TEST_READY.md: E2E suite of 98 test functions in `backend/tests/e2e/`. | repo docs |
| 2026-09-12 to 09-13 | Multi-agent milestones M1 to M5 run through `.agents/orchestrator_1..4` (worker, reviewer, challenger, auditor per milestone). Each reported PASS. 517 backend tests and `npm run build` with 0 errors (orchestrator 4 report, 2026-09-13). Note: these are agent reports, not independent checks. | `.agents/` |
| 2026-09-24 | Omnisub subtitles implemented (`subtitles.py`, `routers/subtitles.py`, `Subtitles.tsx`, `check_subtitles` and `request_subtitles` tools, quota, Plex refresh). Docs and OMNISUB_ROADMAP.md updated. Baseline 542 passing. Investigation: `download_media` is a read tool that adds and searches without a confirmation click. Options written up; **decision not made** (section 9). | session 928260ef (Sep 24 21:40–21:43); docs/HANDOFF.md §8 |
| 2026-09-30 | iOS-style redesign for the installed web app: safe-area insets (the header had gone under the status bar), soft token palette, 17 px body text with Dynamic Type scaling, 44 px touch targets, floating glass tab bar, large titles, bottom sheets, grouped lists, Profile page at `/account`, chat input like Messages. Web Push added (`push.py`). Launch splash images. Sign-in from the installed app stays in its own window. Type-check and build passed; **not tested on a real iPhone**. | sessions 2979f522 and 9598ae67 (Sep 30 05:25–20:45) |
| 2026-09-30 | Design exploration: a request for three sample redesigns of the main page (quick-start "one question" layout, "status first" layout, and a third). It was made as an Artifact (outside the repo). Which one was chosen is **not recorded**. | session 9598ae67 (Sep 30 17:38) |
| 2026-09-30 | Deployment attempt on the server: new build did not bind port 2940 because an old process held it (`[Errno 10048]`). The browser then requested `/hub/api/auth/pin` and got 404, which means the old process was answering. Sign-in via `https://morpice.ddns.net/hub` did not work. Assistant asked for three `curl.exe` results and the reverse proxy type. **The session ends waiting for those results.** | session 9598ae67 (Sep 30 20:39–20:45) |
| 2026-10-01 to 10-24 | No sessions in the transcript folder. | folder listing |
| 2026-10-25 | This handoff document. | session e8e2048b |
| 2026-10-31 | Subtitles extended (hub **and** Omnisub at `P:\Tools\OmbiSub - Google Seminar Capstone Project`): retranslation of existing Greek (replaces foreign files, no backup), whole-show requests as one batch, per-episode waiting state (place in line, daily-quota pause + resume time), push for every outcome + in-app tab badge, timing fix (`fix_subtitle_timing` → Omnisub shift), sync walkthrough in prompt and guide. Per-user subtitle quota removed. Hub 573 tests passed (live services blanked), Omnisub 1908 passed, `npm run build` clean, UI checked with a mock API at 360/375 px and desktop. Backup of the pre-change hub files: `backups/2026-10-31-before-subtitles-v2/`. Not deployed; not tried against the live Omnisub. Details: `docs/OMNISUB_ROADMAP.md` §7. | session 7b8e2eea |

### 6.2 Current state of each part

Legend: **Working** = implemented and reported verified in a session, and not contradicted by the files; **Partly** = implemented with a known gap; **Broken** = known failure; **Unknown** = implemented but not verified since its last change, or not verified at all.

| Part | State | Notes |
|---|---|---|
| Chat assistant (Gemini, tools, SSE, streaming) | Working (Sep 7 live check) | Gemini tool calling confirmed live on 2026-09-07. Current model not re-checked. |
| Playback diagnosis (`derive_playback_diagnosis`) | Partly | Unit-tested. Never checked against real hardware (HANDOFF §3). |
| Server load (anonymous) | Working in tests | `test_privacy.py`. Live check unknown. |
| Tautulli connection | **Unknown / possibly broken** | Blocked on 2026-09-07 (`api_enabled = 0`). User reported it unresponsive on the server on 2026-09-12; cause not found. Status now unknown. |
| Plex sign-in (PIN flow, `authorise()`) | **Broken on the public URL as of 2026-09-30** | The 202-pending bug was fixed on 2026-09-12. On 2026-09-30 the new build did not run on :2940 and `/hub/api/auth/pin` returned 404 through the domain. Cause probably an old process and/or the reverse proxy. Unresolved. |
| Plex-watchlist content requests | Partly | Unit-tested. Live end-to-end on a real Pulsarr setup not confirmed (HANDOFF §8 item 4 lists it as to-do). |
| Pulsarr quota and status | Partly | API paths confirmed against the live spec on 2026-09-07. `get_user_watchlist()` in `integrations/pulsarr.py:96` is unused (dead code). |
| Kickstart / auto-search (`/api/requests/auto-search`, `canKickstart`) | Implemented; tests pass (per Sep 13 agent reports) | Current live behaviour unknown. |
| `monitored` field in `/api/requests/me` | Working in code | `routers/requests.py:608-628`. TEST_READY.md's "F4 fails" is **stale**. |
| Download health (stuck reasons) | Implemented, tested (171 tests on Sep 10) | Live reasons unverified. |
| `download_media` (chat tool) | Gated (changed 2026-10-25) | Prepares a confirmation card with the resolved TMDB/TVDB id; Radarr or Sonarr is touched only after the click. Covered by tests; not yet tried against the live services. |
| Subtitles (Omnisub) | Implemented (Sep 24), extended (Oct 31) | Retranslation, whole shows, timing fix, waiting state, notifications. Tested offline on both sides; first live run not recorded. Both the hub and Omnisub must be deployed together (the hub sends `retranslate` and calls `/subtitles/shift`). |
| Web Push | Implemented (Sep 30) | Not verified on a real device. |
| iOS-style UI redesign | Implemented (Sep 30), built | Not verified on a real iPhone. Android not verified on a device. |
| Installed-app sign-in (own window) | Implemented, unverified | Plex redirect back into the installed app. |
| Guides (EN and EL) | Working | 5 topics × 2 locales. Also `DEFAULT_LOCALE=el`. |
| Admin panel and status page | Working as of Sep 9 | Not re-checked. |
| Docker image | **Never built** | README, HANDOFF and DEPLOYMENT_OPERATIONS all say so. Still unverified. |
| Windows boot task (`setup_windows_server.ps1`) | Unknown | Written 2026-09-09. Not confirmed run. |
| Control Center (`MorpiceHub.bat`) | Working as of Sep 9–11 | `logs/server.log` last written 2026-09-09; `frontend.log` and `backend.log` last written 2026-09-11. |
| Test suite | Last known: 542 passed (Sep 24) | Not re-run today. Not isolated (see section 5.3). |

## 7. Decisions and their reasons

Each decision lists what was chosen, what was rejected, and why. The first six are the ones HANDOFF §5 says not to reverse casually.

1. **Requests go through the user's Plex watchlist (Plex Discover), not through Pulsarr's API and not directly into Radarr/Sonarr.** *Why:* Pulsarr has no write API for requests (`POST /v1/approval/requests` requires its own `routerDecision` object). Its only input is the watchlist, so the watchlist route keeps quotas, approvals and routing applied. *Rejected:* writing to Radarr/Sonarr directly (bypasses every rule); reimplementing Pulsarr's routing. *Cost:* per-user Plex tokens must be stored (decision 2). Agreed with the owner on 2026-09-07 after the trade-off was laid out.
2. **Plex tokens stored, encrypted at rest.** Fernet, with a key from HKDF of `SESSION_SECRET` (label `plex-token-encryption`). *Why:* decision 1 needs them. Overseerr and Jellyseerr do the same. *Rejected:* discarding tokens after login (the original plan). Rotation invalidates them, which degrades to a re-login (`decrypt_token` returns None).
3. **Privacy in code, not in the prompt.** `get_server_load` builds a structure with no names or titles; `normalise_session(include_identity=False)`; `test_privacy.py` checks it. *Why:* a prompt can be talked around.
4. **No tool takes a user identifier.** The caller is injected from the session. *Why:* the model, or a user talking to it, must not be able to name another user.
5. **Write tools never execute when the model calls them.** Prepare phase builds a card; execute happens only on `POST /api/chat/confirm`. Enforcement is the `WRITE_TOOLS` set in `agent/tools.py`, and a test asserts its membership. *Why:* tool results carry text anyone can edit (TMDB overviews, release names), so a write must end at a human click. *Rejected:* letting the model call writes directly with a prompt rule.
6. **The assistant is a thin layer; facts come from tools.** *Why:* the central premise of the product (HANDOFF §2). The system prompt holds tone and judgement only.
7. **Few tools, merged where possible** (HANDOFF §5.5). `search_library` and `get_download_status` became `check_media`. *Why:* fewer wrong-tool choices. Gemini does best with 10 to 20 tools. The README now says nine tools; `tools.py` declares more after 2026-09-24 (`check_subtitles`, `request_subtitles`, `download_media`). The count in the docs is stale.
8. **Guides are an index in the prompt plus `search_guides`, not a vector DB.** *Why:* a few dozen short documents; no extra service; search results can be reasoned about. Revisit only at low hundreds of guides. *Rejected:* RAG with embeddings.
9. **SQLite, not Firestore.** *Why:* the data is small and local; Firestore adds a hard internet dependency and billing. The Interactions API already keeps conversation state server-side (`previous_interaction_id`). The owner agreed.
10. **Stack mirrors Omnisub** (FastAPI, React/Vite/Tailwind, SQLite, Docker Compose). *Why:* one mental model across both projects, and a path to fold Omnisub in later. *Rejected:* a Next.js monolith on merit.
11. **Single container; FastAPI serves the built SPA.** *Why:* one service behind one reverse-proxy route. The SPA is built at image build time (Docker stage 1). **Frontend build output is `frontend/dist`, served from `STATIC_DIR`.**
12. **Headless launcher for boot, separate from the Control Center.** *Why:* tkinter needs a logged-in desktop, so it cannot be a boot service. Task Scheduler restarts a foreground process.
13. **`PUBLIC_URL` must be the URL users type.** *Why:* Plex sends users back to it after sign-in. A wrong value (for example `localhost`) breaks login with no visible error. The app derives its `/hub` path prefix from it.
14. **Greek is the default locale; the assistant replies in the user's language** (instructed in the prompt, not detected in code).
15. **Limits on upstream load.** TTL caches (10 s live activity, 30 s lookups, 5 min metadata), per-user hourly message cap (40), a Gemini circuit breaker (opens after 5 failures, cooldown 300 s in `.env`) that degrades to guides. *Why:* several users asking "is it slow for everyone?" would otherwise all hit a struggling Tautulli, and free-tier Gemini quota is limited.
16. **Log trimming for the assistant.** Only the last 4 MB of the Plex log, capped output (60 lines, 6 KB), 90 s cache. *Why:* Plex logs run to tens of MB, and the model needs the relevant part.
17. **Web app only, no App Store.** *Why:* the owner's decision on 2026-09-30. Installable PWA with Web Push.
18. **Soft palette and Apple-style tokens** (`canvas`, `surface`, `accent`, desaturated `positive`/`warning`/`danger`). *Why:* the owner found the earlier saturated colours tiring. Colour means something, and one primary action per screen.
19. **Title matching by inverted word index** (2026-09-10). *Why:* the old scan blocked the event loop on a polled endpoint. The narrowing is lossless: every branch of `_matches_title` that can match shares a word.
20. **`download_media` gated behind a confirmation card (decided 2026-10-25, option a).** *Why:* HANDOFF §5.4; quotas and approvals must not be bypassed; text in search results must not trigger writes. *Rejected:* option (b), keeping it immediate for library items only, because it would still need the same library check and gives up the add-and-search path. *Previously:* it was immediate by an agent's default. The old reasoning, for reference:  an agent's default, chosen during M4 to avoid "an extra button confirmation" (per the 2026-09-24 investigation). The investigation found that nobody weighed this against HANDOFF §5.4. **Not endorsed; under review.** See section 9.

**Alternatives considered and rejected, in short:** native iOS app; Firestore; a vector DB for guides; direct arr writes from chat; Next.js monolith; Pulsarr write API (does not exist); tkinter as a boot service; hard-coded server state in prompts.

## 8. Lessons, traps and gotchas

From HANDOFF §9 (still correct unless noted):

- **SQLite returns naive datetimes.** Use `models.ensure_utc()` at every read site, for arithmetic and for serialisation. A missed case caused a `TypeError` that would 500 the chat endpoint at the rate limit.
- **FastAPI closes `Depends` sessions before a stream finishes.** `routers/chat.py::stream_chat` opens its own `Session(engine)`. Do not "simplify" it back.
- **Gemini streams function arguments as fragments of partial JSON.** Parse only at `requires_action`. `gemini.py` accumulates them per step index. Tested.
- **Pulsarr route paths come from its source, not its docs.** `/v1/users/users/list` is correct. If a Pulsarr update moves them, `GET /api/admin/pulsarr/spec` dumps the live paths.
- **Plex `/identity` needs no token, but `PLEX_URL` needs a scheme.** httpx rejects a bare `host:port`. `check_integrations.py` checks schemes up front.
- **`ADMIN_PLEX_USER_ID` is the only thing granting admin.** It is the numeric Plex account id, not a username. A wrong value means a normal user with no admin panel.

Added from the sessions:

- **Tailwind silently drops unknown opacity classes.** `bg-cocoa-900/98` produced *no background at all* (2026-09-09): the panel was see-through in five places. `98` is not on Tailwind's scale. Check colour classes with `scripts/audit_css_classes.py`.
- **The service worker also runs in development and serves stale files.** `main.tsx` registers the PWA service worker in dev too. Changes look like they did not apply. Before judging any UI change: DevTools → Application → unregister the service worker, clear site data, reload. (Memory and the 2026-09-30 handoff say the same.)
- **Tailwind resolves its config from the working directory.** Start the frontend dev server from `frontend/` (`npm run --prefix frontend dev` also works).
- **Tautulli's API is off by default**, and a disabled API returns Tautulli's own 404 page for `/api/v2`, which looks like a wrong URL. A wrong *key* returns 200 with a JSON error. Ticking "Enable API" without clicking **Save** at the bottom of the page leaves it disabled.
- **`request()` in `api.ts` treats any 2xx as success.** A 202 "still waiting" would end polling early. The PIN flow handles it (`PIN_PENDING`). Any new polling endpoint must do the same (2026-09-11 bug).
- **Port 2940 already in use gives a confusing failure.** On 2026-09-30 uvicorn printed "Application startup complete" and then `[Errno 10048] ... only one usage of each socket address`. The old process kept serving, so new routes returned 404 and the browser showed "Failed to load resource". Before starting, find the owner: `Get-NetTCPConnection -LocalPort 2940` (PowerShell), then stop it. Confirm with `curl.exe -s -o NUL -w "%{http_code}" http://localhost:2940/hub/api/push/key` (200 means the new build).
- **The hub must be reached under `/hub`.** With `PUBLIC_URL=https://morpice.ddns.net/hub`, the proxy must forward `/hub/api/...` and `/hub/...` to the hub. A proxy that forwards only some paths gives 404s that look like app bugs.
- **The installed iOS app opens Plex in a separate Safari window.** Cookies are not shared with the installed app, so the callback landed in the wrong context. The 2026-09-30 change keeps sign-in inside the app's own window. A callback in another browser now shows "go back to the app" rather than an error.
- **`window.open(…, "noopener")` always returns null.** Do not use its return value to detect a popup. This caused Plex to open twice (fixed 2026-09-30).
- **iOS haptics are very limited on the web.** `navigator.vibrate` works on Android; on iOS 18+ the only route is toggling a hidden native switch. Use haptics only to confirm a gesture crossed its threshold (`utils/haptics.ts`).
- **Installed apps update on the next launch.** The owner may need to fully close the iPhone app for the new version.
- **Do not commit `.env`, `data/`, `*.db*`, `.venv/` or `node_modules/`.** They are gitignored. A future `git init` should keep that `.gitignore`.
- **The database copy on the PC is old.** `data/morpicehub.db` dates from 2026-09-12. Moving the database requires the `-wal` and `-shm` files, and the app stopped first. Otherwise recent conversations and requests are lost (`docs/MOVE_TO_SERVER.md`).
- **`SESSION_SECRET` must match between PC and server when data is moved.** Otherwise every stored Plex token is unreadable and everyone signs in again.
- **Run `check_integrations.py` on the machine that will run the app.** An address that works from the PC can fail from the server, and the reverse.
- **The test suite is not sandboxed** (section 5.3). A run costs Gemini quota, posts to Discord, and makes real Plex calls. Measured 2026-09-12 by counting real socket connections (respx-mocked calls excluded): 19 Plex searches and 1 identity call, 17 Gemini calls, 1 Discord post, plus Tautulli and Pulsarr calls.
- **`window.open` and popups on iOS** need a user gesture; open the sign-in page directly where possible.
- **Two different "tool" lists.** README says nine chat tools; `tools.py` declares more after the subtitles work. Trust `tools.py`.
- **Doc drift is real.** `PROJECT.md` mentions `backend/app/routers/discover.py`, which does not exist. The discover logic is in `requests.py` (`/search`). TEST_READY.md says F4 fails, which is no longer true. HANDOFF.md still says 59 tests and "Tautulli blocked". Check the code before believing a doc.
- **The `.agents/` folder is history, not instructions.** Its "PASS" verdicts are agent self-reports.
- **Agent-written Greek copy needs native review.** The owner said Greek must read as native; use the owner's wording (accusative "Θάνο") where it fits.
- **Usage limits end sessions abruptly.** The 2026-09-30 session was cut off mid-task. Keep a written plan in the repo or here, not only in chat.

## 9. Current state

**Version control.** No git repository. Every file is "uncommitted" in the sense that nothing is recorded. There are no branches, stashes or remotes. The only other copy known is `content.zip` (55 MB, dated 2026-09-30 21:30), which is a snapshot of the tree (`frontend/`, `backend/`, `content/`, `docs/`, scripts and root docs). Its exact date and whether it matches the current code are **unverified**. The 2026-09-30 session said the only copy of the pre-redesign code was in a temporary folder that would not last, so do not rely on it to restore old behaviour.

**Running processes and services (unverified; check on the server):**
- The hub is probably installed on `192.168.2.166` (Sept 9 move). Whether it is running, which build, and which process holds port 2940 are **unknown**. On 2026-09-30 a process held 2940 and returned 404 for the new routes.
- A mock backend was started on port 5199 for browser checks on 2026-09-30 and may still be running (the session could not stop it). Unverified.
- Reverse proxy for `morpice.ddns.net`: type unknown. The assistant asked on 2026-09-30.
- Frontend dev server: not known to be running.

**Uncommitted or unpushed work:** all of it (no VCS). The main unbuilt or unverified pieces are: the iOS redesign (built but not tested on a device), Web Push (not verified live), and the installed-app sign-in change (not verified live).

**Half-finished or waiting:**
- **Sign-in through the public URL is broken** (session 9598ae67, 2026-09-30). Waiting on three `curl.exe` results from the owner, and on the name of the reverse proxy and its `/hub` configuration. The three checks are: `push/key` on localhost (200 means the new build; 404 means the old one), `auth/pin` POST on localhost, and `auth/pin` POST through `https://morpice.ddns.net/hub`.
- **`download_media` decision** (session 928260ef, 2026-09-24): resolved 2026-10-25, option (a) chosen by the owner and implemented.
- **Design choice** from the three sample redesigns (2026-09-30, made as an Artifact outside the repo). Which one the owner chose is not recorded.
- **`mobile_experience_review.md`**: the 2026-09-30 note at the top was added, but the session said a later doc note was blocked. Its body still describes the old UI. Unverified whether the note is complete.
- **Build after last edits**: `frontend/dist` matches the source timestamps (see section 5.3), but the session that finished the redesign reported a blocked build step. Re-run `npm run build` before deploying.

**Open questions for the owner:**
1. **`download_media`** (resolved 2026-10-25, option a): (a) put it behind the confirmation click with a prepare step that shows the exact title and the action ("Add & search" or "Search again"), or (b) keep it immediate but only for items already in the library. The 2026-09-24 session recommended (a), because HANDOFF §5.4 requires it and Pulsarr's quotas and approvals are bypassed otherwise.
2. Which reverse proxy serves `morpice.ddns.net`, and its current `/hub` rule.
3. Whether to start git for the project now (recommended, with the existing `.gitignore`), before the next deployment.
4. Which design sample (A, B or C of the 2026-09-30 options) to build.
5. Whether the sign-in problem was an old process holding the port, and whether that is now fixed.

## 10. What remains to be done

Priority order. Each item says what, where, and how to check it.

1. **Restore sign-in on the public URL (blocker).**
   - *What:* get the new build running on :2940 and the `/hub` path working through the proxy.
   - *Where:* the server's processes (`Get-NetTCPConnection -LocalPort 2940`; stop the old one); the proxy config for `morpice.ddns.net`; `PUBLIC_URL` in `.env`.
   - *Check:* `curl.exe -s -o NUL -w "%{http_code}" http://localhost:2940/hub/api/push/key` returns 200; `curl.exe -s -X POST -w "%{http_code}" https://morpice.ddns.net/hub/api/auth/pin` returns 200; then sign in from a real phone on `https://morpice.ddns.net/hub`, as the owner (Admin tab visible) and as a normal user (access refused if not shared).
2. **`download_media` gating: done 2026-10-25.** Remaining check: run it once against the live Radarr and Sonarr.
   - *Done:* `prepare_download_media` and `execute_download_media` in `backend/app/agent/handlers.py`; `download_media` is in `WRITE_TOOLS` and in the prepare and execute maps, and out of `READ_HANDLERS`; the card is `DownloadConfirmationCard` in `frontend/src/pages/Chat.tsx`; the prompt section was rewritten.
   - *Tests:* `backend/tests` 552 passed with live URLs and keys blanked (2026-10-25). `npm run build` clean.
3. **Confirm Tautulli.** Check "Enable API" is saved and the service responds. Investigate the 2026-09-12 "unresponsive" report on the server.
   - *Check:* `scripts\check_integrations.py` on the server reports Tautulli reachable with active streams.
4. **Isolate the test suite.**
   - *Where:* `backend/tests/conftest.py` (lines 18 to 21 blank only the arr credentials). Extend the blanking to `PLEX_URL`/`PLEX_TOKEN`, `TAUTULLI_*`, `PULSARR_*`, `QBITTORRENT_*`, `GEMINI_API_KEY`, `DISCORD_WEBHOOK_URL`, and `OMNISUB_*`; consider an autouse fixture that fails any test opening a real socket (for example, `respx` with `assert_all_mocked`, or a patched `httpx.AsyncHTTPTransport`).
   - *Check:* run the suite with the real credentials unset; count real socket connections (the method used on 2026-09-12).
5. **Run the full suite and the frontend build once, and record the counts.**
   - *Check:* `pytest tests -q` (after item 4) and `npm run build` both succeed; write the numbers into HANDOFF or here.
6. **Put the project under version control, and commit a baseline before the next deployment.**
   - *Where:* repo root. `git init`, keep the existing `.gitignore` (it excludes `.env`, `data/`, `*.db*`, `.venv/`, `node_modules/`, `dist/`), commit, then tag the deployed state.
   - *Check:* `git status` shows only intended files; `.env` is not tracked (`git check-ignore .env`).
7. **Build and run the Docker image (never done).** Confirm Python version (Dockerfile 3.12 vs `pyproject` 3.11+).
   - *Check:* `docker compose up -d --build`; `curl http://127.0.0.1:2940/api/health` returns 200; SPA served at `/`; `data/` survives `docker compose down && up`.
8. **Test on real devices.** iPhone (installed PWA, iOS-style header clear of the status bar, tab bar, sheets, sign-in in-app, Web Push permission), and an Android phone.
   - *Check:* the owner or a user confirms; record results in `mobile_experience_review.md`.
9. **Live end-to-end checks** (HANDOFF §8, items 1 to 4, still open):
   - playback diagnosis during a deliberate transcode ("Γιατί κολλάει;");
   - anonymous server load ("Ποιος άλλος βλέπει τώρα;": counts only);
   - disambiguated search ("Έχεις το Dune;");
   - request confirmation card ("Κατέβασε το The Bear Season 3", confirm, item appears on the Plex watchlist, then in Pulsarr);
   - refusal for another user's data.
   - *Check:* transcript or screenshot for each; any leak of names or titles in server-load answers is a bug.
10. **Greek subtitles live run** (Sept 24 feature): set `OMNISUB_URL`/`OMNISUB_API_KEY`, run `check_integrations.py`, request one episode, confirm it appears in Plex.
11. **Refresh stale docs.** HANDOFF.md (dated 2026-09-07, "59 tests", "Tautulli blocked"); TEST_READY.md (F4 "fails" and "4 pending" are stale); PROJECT.md (`routers/discover.py` does not exist); README (tool count, Docker, "Not built yet" list); DEPLOYMENT_OPERATIONS (CIRCUIT_BREAKER_COOLDOWN default vs `.env`); `mobile_experience_review.md` (body still describes the old UI).
12. **Remove dead code.** `backend/app/integrations/pulsarr.py:96` `get_user_watchlist()` (HANDOFF §8 item 10). Also confirm there is nothing unused in `frontend/src/components` (for example `Ambient.tsx`, `Avatar.tsx`) before deleting.
13. **Escalation replies** (HANDOFF §8 item 9): a path for the owner to answer a user in-hub. Design needed; not started.
14. **Tidy the repo.** Consider deleting or moving `.agents/`, `graphify-out/` (stale), `content.zip` (after version control is in place), and `frontend/test_runner_m3_challenge.mjs`. Ask the owner first; these are not built output.
15. **Quota watch.** `gemini-flash-lite-latest` on the free tier. If the circuit breaker opens often, raise the tier or add a cheap intent classifier so trivial questions skip Gemini (HANDOFF §8 item 7).

**Known bugs and risks:**
- `download_media` is now gated (2026-10-25). Still open: the watchlist add inside the search picks the first fuzzy Discover result.
- The test suite reaches real services and spends quota and posts to Discord.
- Tautulli status unknown; diagnosis never checked against real hardware.
- Sign-in on the public URL is broken as of 2026-09-30.
- The chat can still claim a request was submitted before confirmation: HANDOFF §8 item 5 asks to watch for this, and the prompt has no code-level guard beyond the gate.
- Pulsarr's watchlist add takes the first fuzzy Discover result (noted 2026-09-24): a wrong title can be requested.
- No version control: a bad change cannot be rolled back.
- The Docker image may fail; Python version mismatch.

**Nothing else is waiting on someone else,** except the owner's answers in section 9 and the server checks in item 1.

## 11. Memories

Merged from `C:\Users\thano\.claude\projects\P--Projects-MorpiceHub\memory\` and the sessions. Dates are when the fact was recorded. Items marked **(stale)** have been superseded.

**About the owner (Thanos)**
- Does not hand-write code; directs and reviews; wants complete, runnable, documented deliverables. (memory, 2026-09-07)
- Prefers the Google Gemini API for LLM work (has a key; asked about the Interactions API); not Anthropic or OpenAI for this project. (memory, 2026-09-07)
- Values performance, a professional look and feel, and code that is easy to debug and upgrade. Prefers boring, inspectable solutions. (memory, 2026-09-07)
- Writes in English and Greek. Owner's display name in the app is "Θάνο" (accusative). (sessions 2026-09-07 to 09-30; `.env`)
- Wants no clutter; soft colours; web app only, no App Store. (sessions 2026-09-09, 2026-09-30)
- Wants evidence for claims about his services (asked on 2026-09-12 whether the assistant had touched Tautulli). (session 2026-09-12)
- Owns Omnisub (Greek AI subtitle translator), the sibling project and a planned integration. (memory, 2026-09-07)

**About the project**
- MorpiceHub is a Plex hub for about 10 to 30 Greek-speaking users, with a Gemini assistant that diagnoses playback, checks the library, submits requests, and escalates to the owner on Discord with diagnostics. (memory, 2026-09-07)
- `docs/HANDOFF.md` is the engineering reference (2026-09-07). Read it before changing things. Still correct on design; out of date on status. (memory; HANDOFF)
- Verified live on 2026-09-07: Plex, Radarr v6.3.0, Sonarr v4.0.19, Pulsarr (36 users; API paths confirmed against its OpenAPI spec), Discord, and Gemini (`gemini-flash-lite-latest`: streaming, interaction chaining, tool calling). (memory, 2026-09-07)
- **Pulsarr has no write API.** Requests go through the user's own Plex watchlist via Plex Discover, which is why per-user Plex tokens are stored encrypted. Writing straight to Radarr/Sonarr would bypass the owner's routing rules, quotas and approvals. (memory, 2026-09-07; HANDOFF §5.1)
- Privacy and write-safety are enforced in code, not in the prompt. (memory, 2026-09-07)
- Tautulli's API is off by default. A wrong key returns 200 with JSON; a disabled API returns a 404 page. Ticking "Enable API" without Save leaves it disabled. (memory, 2026-09-07)
- Running `pytest` sends real traffic to Plex, Gemini, Discord, Tautulli and Pulsarr; only Radarr and Sonarr are blanked in `conftest.py`. Measured 2026-09-12; **not fixed as of conftest read today.** (memory, 2026-09-12)
- The UI is iOS-style with a soft palette (2026-09-30). Use the semantic tokens; text scales with `--dt`; 44 px touch targets; one primary action per screen. (memory, 2026-09-30)
- The dev service worker serves stale code. Unregister it and clear caches before judging a change. Tailwind resolves its config from the working directory, so start the dev server from `frontend/`. (memory, 2026-09-30)
- Tailwind drops `bg-…/98`-style classes silently: the panel had no background at all (2026-09-09).
- `download_media` was a read tool that added and searched without a click, contradicting HANDOFF §5.4. Fixed 2026-10-25: it is now a gated write tool.
- Plex sign-in: `/auth/claim` returns 202 while the PIN is pending; a generic 2xx-is-success helper hid this, so sign-in stalled (fixed 2026-09-12).
- The hub moved to `192.168.2.166` on 2026-09-09: `PUBLIC_URL` must be the user-facing URL, `DEBUG=false`, relative paths, SQLite with WAL files, `SESSION_SECRET` must match.
- Public URL: `https://morpice.ddns.net/hub` (in `.env` and `.env.example`).
- The installed iOS app opens Plex sign-in in a separate Safari window, so cookies do not carry over. Sign-in now stays in the app's own window (2026-09-30).
- Port 2940 conflicts produce a confusing "startup complete" plus `Errno 10048` (2026-09-30).
- No git repository. (2026-10-25 check)
- Omnisub subtitles were implemented on 2026-09-24. Quota `SUBTITLE_REQUESTS_PER_DAY` default 10; poll 90 s; language `el`.
- Usage limits can cut a session off mid-task (2026-09-30).

## 12. Sources

**Memory files read** (`C:\Users\thano\.claude\projects\P--Projects-MorpiceHub\memory\`):
- `MEMORY.md` (index, 5 entries)
- `working-style-and-stack.md` (2026-09-07 modified)
- `morpicehub-project.md` (2026-09-07 modified)
- `omnisub-project.md` (2026-09-07 modified)
- `tests-hit-production-services.md` (2026-09-12 modified)
- `morpicehub-ui-design-system.md` (2026-09-30 modified)

**Session transcripts** (`C:\Users\thano\.claude\projects\P--Projects-MorpiceHub\*.jsonl`), read for user messages and key assistant replies. Dates are the first and last timestamps in each file:
- `541ed8e4-78c8-47ee-9701-31579b22bcb2`: 2026-09-07 17:43 to 20:02 (initial build and docs).
- `3886970c-7a10-4d49-a64c-b01cc81ed698`: 2026-09-09 10:49 to 12:37 (mobile UX, logs, move to server).
- `eef6e83a-6315-4cdc-a6b2-f3f5f3317ea3`: 2026-09-10 21:33 to 22:26 (stuck downloads, performance).
- `1c628d8f-b482-40b7-a406-8ff975aae008`: 2026-09-11 23:18 to 2026-09-12 08:37 (code review, PIN bug, Tautulli report).
- `928260ef-6a82-47b6-b754-128641c20a48`: 2026-09-24 21:40 to 21:43 (download_media investigation).
- `2979f522-8099-4d37-bfbb-3cb145004338`: 2026-09-30 05:25 to 06:30 (iOS redesign, first part).
- `9598ae67-64c5-4e79-a8e3-d7af85246738`: 2026-09-30 06:30 to 20:45 (redesign continued, design samples, deployment troubleshooting; the last session with content).
- `e8e2048b-0c41-4775-9dcf-d2fb1f3ed5a9`: 2026-10-25 (this task, not used as a source for history).

No sessions dated 2026-10-01 to 2026-10-24 were found.

**Repo docs read in full or in part:** `README.md`, `PROJECT.md`, `ORIGINAL_REQUEST.md`, `TEST_INFRA.md`, `TEST_READY.md`, `docs/HANDOFF.md`, `docs/ARCHITECTURE.md`, `docs/DEPLOYMENT_OPERATIONS.md`, `docs/OMNISUB_ROADMAP.md`, `docs/MOVE_TO_SERVER.md`, `mobile_experience_review.md` (head only, 3 KB of 38 KB), `.agents/orchestrator_4/GATE_STATUS.md` and `handoff.md` (heads), `.agents/victory_auditor_1/handoff.md` (head), `.agents/ORIGINAL_REQUEST.md` (head).

**Config and code read:** `backend/pyproject.toml`, `frontend/package.json`, `docker-compose.yml`, `Dockerfile`, `.gitignore`, `pytest.ini`, `.claude/launch.json`, `MorpiceHub-Server.bat`, `MorpiceHub.bat`, `MorpiceHub-Console.bat`, `.env` (key names and non-secret values only), `.env.example`, `backend/tests/conftest.py` (lines 1 to 40), `backend/app/main.py` (routing lines), `backend/app/config.py` (grep), `backend/app/agent/tools.py` (grep), `backend/app/agent/handlers.py` (grep), `backend/app/routers/requests.py` (grep), `frontend/src/api.ts` (grep), file listings for `backend/app`, `backend/tests`, `frontend/src`, `content`, `scripts`, `docs`, `logs`, `data`, `graphify-out`, `frontend/dist`.

**Verified against files (not from memory):** `download_media` still in `READ_HANDLERS` and not in `WRITE_TOOLS`; `/api/requests/auto-search` and `monitored` in `/me` exist; `canKickstart` exists in `Requests.tsx`; PIN 202 handling in `api.ts`; `WRITE_TOOLS` contents; the `/hub` prefix logic in `main.py`; `get_user_watchlist` is unused; `routers/discover.py` does not exist; `frontend/dist` is newer than the source; test count by grep only.

**Not read or not fully read:**
- `backend/app/**` in full: only grep and listings. Read the files marked "read before changing" in section 4.3 before editing.
- `frontend/src/**` in full: only grep and listings.
- `backend/tests/**` contents: only conftest and counts.
- `.agents/**`: heads only; the rest is historical.
- `graphify-out/graph.json`, `graph.html`, `GRAPH_REPORT.md` (first lines only).
- `mobile_experience_review.md`: first 3 KB only.
- `content.zip`: entry names and date only. Did not extract it.
- `.venv/` directories: only `pyvenv.cfg`.
- Session `tool-results/` folders and images: not read.
- Logs: `logs/server.log`, `backend.log`, `frontend.log` (tails only).
- The live `data/morpicehub.db`: not opened.
- The live server, Plex, Tautulli, Radarr, Sonarr, Pulsarr, qBittorrent, Discord, Gemini: **not contacted**, and no tests were run, so nothing was changed.

**Could not verify (needs a live service or the server):** the current state of Tautulli; whether the hub is running on the server and on which build; the port 2940 owner; the proxy config for `morpice.ddns.net`; Plex watchlist writes end to end; Docker build; Gemini quota; the three `curl` results from 2026-09-30; test results today; behaviour on a real iPhone and Android; whether the Admin tab, Web Push and the installed-app sign-in work live; whether the "/design" sample redesign was chosen.

---

## Top 3 next steps (short list)

1. Get sign-in working on `https://morpice.ddns.net/hub`: find and stop the process on port 2940, run the three `curl.exe` checks from section 9, and fix the proxy's `/hub` rule.
2. Decide `download_media` (option a or b in section 9, recommended a) and implement the confirmation gate, updating the tests that pin it.
3. Put the project under git, and isolate the test suite from real services (conftest and a socket guard) before the next full test run.
