# MorpiceHub

A web hub for a private Plex server. Its centrepiece is an AI assistant that
speaks for the server: it can look at a user's own live stream and explain why
it is transcoding, report how loaded the server is, say whether a title is
downloaded or still downloading, submit a content request, and escalate to the
owner with full diagnostics attached. Around it sit bilingual tutorials
(Greek/English) and a live status page.

## The design in one paragraph

The assistant knows nothing about your server and is never asked to. It is a
thin natural-language layer over deterministic tool calls against your existing
APIs. "Why am I lagging?" resolves to: fetch this caller's Tautulli session →
read the transcode decision and its cause → read server-wide load → have the
model narrate those facts in the user's language. Every claim traces back to a
live API response, which is what stops it inventing things.

## Architecture

```
                    Internet
                       │
              your reverse proxy (TLS)
                       │
              ┌────────▼────────┐
              │   morpicehub    │  one container
              │  FastAPI + SPA  │  ← SQLite volume
              └────────┬────────┘
                       │  internal Docker network — never exposed
   ┌──────────┬────────┼────────┬──────────┬──────────┐
   ▼          ▼        ▼        ▼          ▼          ▼
 Plex     Tautulli  Radarr  Sonarr    Pulsarr    Discord
                       │
                       ▼
              Gemini Interactions API
```

The hub is the only internet-facing service. Radarr, Sonarr, Tautulli and
Pulsarr stay internal, and their API keys never reach a browser.

| Layer | Choice |
|---|---|
| Backend | FastAPI (Python 3.11+), SQLModel, httpx |
| Frontend | React 18, Vite, TypeScript, Tailwind |
| Database | SQLite (WAL) |
| Model | Gemini **Interactions API** — client tools, SSE, server-side history |
| Auth | Plex OAuth PIN flow |
| Requests | Written to the user's Plex watchlist, ingested by Pulsarr |

## How content requests work

Pulsarr has **no write API** — its watchlist routes are read-only, and creating
an approval directly would require reimplementing its routing logic. Pulsarr's
only real input is the Plex watchlist. So a request adds the title to the
user's *own* watchlist via Plex Discover, and Pulsarr then applies your routing
rules, quotas, approvals and notifications untouched. The request also shows up
in the user's Plex app, where they already expect it.

This requires storing each user's Plex token, encrypted at rest (Fernet, key
derived from `SESSION_SECRET` via HKDF). It is never returned by any endpoint
and never logged. Overseerr and Jellyseerr store user tokens for the same
reason. Rotating `SESSION_SECRET` invalidates stored tokens and sessions, which
costs users only a re-login.

## Setup

### 1. Gather credentials

The fiddliest part. You need:

| Value | Where to find it |
|---|---|
| `PLEX_TOKEN` | Plex Web → any movie → ⋯ → Get Info → View XML. The tab's URL ends `?X-Plex-Token=…` |
| `PLEX_MACHINE_ID` | `python scripts/plex_ids.py <plex-url> <token>`, or browse to `http://<plex>:32400/identity` |
| `ADMIN_PLEX_USER_ID` | Same script, or Tautulli → Users → your own row's user id |
| `TAUTULLI_API_KEY` | Tautulli → Settings → Web Interface → API |
| `RADARR_API_KEY` | Radarr → Settings → General → Security |
| `SONARR_API_KEY` | Sonarr → Settings → General → Security |
| `PULSARR_API_KEY` | Pulsarr → Utilities → API Keys |
| `DISCORD_WEBHOOK_URL` | Discord channel → Edit Channel → Integrations → Webhooks |
| `DISCORD_INVITE_URL` | Optional. Server → Invite People → a permanent invite link. Shown next to a stuck download so people can reach you directly |
| `GEMINI_API_KEY` | [Google AI Studio](https://aistudio.google.com/apikey) |
| `OMNISUB_URL` / `OMNISUB_API_KEY` | Optional. Your Omnisub instance and its key (Omnisub → Settings → Security). Enables Greek subtitles on demand |

`ADMIN_PLEX_USER_ID` is what grants you the admin panel — get it right.

### 2. Configure

```bash
cp .env.example .env
```

Fill it in, and generate a real secret:

```bash
python -c "import secrets; print(secrets.token_urlsafe(48))"
```

Set `PUBLIC_URL` to the URL users will actually visit. Plex redirects back to
it after sign-in, so a wrong value breaks login.

### 3. Networking

If your *arr stack runs in another compose project, join its network in
`docker-compose.yml` and address services by container name. If they run on the
host outside Docker, point the `*_URL` values at `http://host.docker.internal:<port>`.

### 4. Run

```bash
docker compose up -d --build
```

The container listens on `127.0.0.1:2940`. Point your reverse proxy at it.

`docker-compose.yml` sets `DATA_DIR`, `CONTENT_DIR` and `STATIC_DIR` to the
paths inside the image, and values under `environment:` beat those in
`env_file:`. That is deliberate: it lets the same `.env` drive both a host run
and a container run without the host's paths following it into the image. If
you rearrange the Dockerfile's layout, update those three to match or the
container will start with no web UI and no guides.

**Nginx** — the assistant streams over SSE, so buffering must be off:

```nginx
location / {
    proxy_pass http://127.0.0.1:2940;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;

    # Required for streaming replies.
    proxy_buffering off;
    proxy_cache off;
    proxy_read_timeout 300s;
}
```

Caddy and Traefik need no special configuration.

### 5. Verify

Before starting the container, check every integration from the repo root:

```bash
python scripts/check_integrations.py
```

It exercises the same client code the app uses, so a pass means the app will
work — not just that the credentials look plausible. It also makes two small
live Gemini calls to confirm your model id, key, and that tool calling works.
It prints no secrets.

Then:

1. Open the hub and sign in with Plex. You should land on the assistant.
2. Start playing something, then open **Server**. Your stream should appear
   with a transcode verdict.
3. Ask the assistant "γιατί κολλάει;" while that stream is running.

Common findings from the checker:

- **Tautulli returns 404** — its API is off by default. Enable it under
  Tautulli → Settings → Web Interface → API → **Enable API**.
- **A URL is missing `http://`** — httpx rejects a bare `host:port`.
- **Gemini 404 on the model** — the error names the correct id; paste it into
  `GEMINI_MODEL`.

## Development

```bash
# Backend
python -m venv .venv
.venv/Scripts/pip install -e backend[dev]     # Linux/macOS: .venv/bin/pip
.venv/Scripts/python -m uvicorn app.main:app --app-dir backend --port 2940 --reload --env-file .env

# Frontend (separate terminal, proxies /api to :2940)
cd frontend && npm install && npm run dev
```

Tests:

```bash
cd backend && python -m pytest tests -q
```

The suite covers the safety-critical behaviour: transcode diagnosis, the
privacy guarantees, the write-confirmation gate, session scoping, Gemini SSE
parsing, and a full end-to-end chat turn against a mocked model.

## Editing the tutorials

Guides are Markdown with YAML frontmatter in `content/guides/`, named
`<id>.<locale>.md` so a guide and its translation share an id:

```markdown
---
title: Subtitles
summary: One line, shown on the card and given to the assistant.
tags: [subtitles, greek]
icon: captions
order: 30
---
```

The directory is mounted read-only into the container, so edits need no
rebuild — hit **Admin → reload** (`POST /api/guides/reload`) or restart.

Guides feed the assistant too: their titles and summaries go into its system
prompt, and it pulls full text via `search_guides`. Adding a good guide directly
improves its answers.

## The tool set

Nine tools. None takes a user identifier — the caller is injected server-side
from their session, so there is no parameter through which anyone can ask for
someone else's data.

| Tool | Purpose |
|---|---|
| `get_my_playback` | Caller's streams with a transcode diagnosis |
| `get_server_load` | Anonymous totals — no names, no titles, enforced in code |
| `check_media` | On the server? Downloading? How far along? |
| `get_my_requests` | Caller's requests and remaining quota |
| `search_guides` | Full text of matching tutorials |
| `check_subtitles` | Which episodes have Greek subtitles, and which can be made (Omnisub) |
| `request_media` ⚠ | Adds to the caller's watchlist — needs confirmation |
| `contact_owner` ⚠ | Discord escalation with diagnostics — needs confirmation |
| `request_subtitles` ⚠ | Asks Omnisub to make Greek subtitles — needs confirmation |

The write tools never execute when the model calls them. They render a
confirmation card, and only an explicit click reaches the effect. This is both
good UX and the main prompt-injection defence: tool results carry TMDB
descriptions that anyone can edit, and no text inside one can trigger a write
because the write path terminates at a human.

## Privacy

- `get_server_load` returns counts and bandwidth only. Enforced in
  `tautulli.get_server_load`, not merely requested in the prompt.
- Session lookups are scoped by the caller's `tautulli_user_id` from their
  session cookie.
- Plex tokens are encrypted at rest and excluded from every API response.
- Conversations are readable only by the user who owns them.

## Guardrails

- Per-user hourly message cap (`RATE_LIMIT_MESSAGES_PER_HOUR`, default 40).
- TTL caching on all upstream calls — 10s for live activity, 30s for lookups,
  5min for metadata — so a burst of questions doesn't hammer a busy server.
- A circuit breaker that opens after repeated Gemini failures and degrades to
  the guides rather than erroring.

## Project documentation

**[docs/HANDOFF.md](docs/HANDOFF.md)** is the engineering reference: the vision,
every non-obvious design decision with the reasoning behind it, a code map,
current verification status, known gotchas, and a prioritised list of what to do
next. Read it before making changes.

## Not built yet

- **The Docker image has not been built** — Docker was unavailable on the
  machine this was developed on. The packaging it depends on was verified
  directly, but the first `docker compose up --build` is untested. The path
  settings it needs are now pinned in `docker-compose.yml` rather than left to
  be derived from the repo layout, which does not hold inside the image.
- **Plex OAuth has not been exercised live.** The PIN flow, authorisation and
  session issuing are unit tested; the browser round-trip through plex.tv is
  not.
- **Escalation is one-way.** The agent posts to Discord and the owner sees it in
  the admin panel; there is no reply path back to the user in-hub.

## Troubleshooting

**Login says the account has no access.** Expected for a Plex account that
isn't shared on your server. If it happens to a real user, check they appear in
Tautulli's user list, and that `PLEX_MACHINE_ID` matches `/identity`.

**Assistant replies but never checks anything.** `GEMINI_API_KEY` is set but
the integrations are not. Check Admin → Integrations.

**Replies arrive all at once instead of streaming.** Your reverse proxy is
buffering. See the nginx block above.

**"Not on the server" for something that is.** Radarr/Sonarr only know what
they manage. Plex is searched as a fallback; confirm `PLEX_TOKEN` is set.

**Requests do nothing.** Confirm the item reached the user's Plex watchlist. If
it did, the issue is in Pulsarr, not here — check its logs. Admin →
`/api/admin/pulsarr/spec` dumps your instance's live API paths, useful if a
Pulsarr update moved them.
