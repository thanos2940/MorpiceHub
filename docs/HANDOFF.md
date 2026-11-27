# MorpiceHub — Engineering Handoff

**Status:** feature-complete v1, integration-verified against live services.
**Last updated:** 2026-09-07
**Audience:** the next engineer or agent picking this up.

Read this before changing anything. Several decisions here look arbitrary and
are not — each one is recorded with the reasoning that produced it, because the
obvious "improvement" in at least three places is a regression.

---

## 1. The problem this solves

Thanos runs a private Plex server for 10–30 Greek-speaking users. Every user
problem — buffering, bad quality, a missing film, "how do I turn subtitles
on?" — reaches him personally, through whatever channel that user happens to
prefer. He is the entire support desk, and there is no self-service surface.

MorpiceHub is that surface. Its centrepiece is an AI agent that speaks *for*
the server. It can:

- look at the caller's own live stream and explain, in plain language, why it
  is transcoding or buffering
- report how loaded the server is, without revealing who is watching what
- say whether a title is on the server, or downloading, and how far along
- submit a content request on the user's behalf
- escalate to the owner on Discord **with diagnostics attached**

Around it sit bilingual tutorials (Greek/English) and a live status page.

**The measure of success:** most questions get answered without Thanos, and the
ones that still reach him arrive as "Nikos, buffering, 4K→1080p transcode at
0.7x, 6 streams active" instead of "plex is broken".

---

## 2. The central design premise

> The agent is not a knowledge base. It knows nothing about the server and is
> never asked to.

It is a thin natural-language layer over deterministic tool calls against
existing APIs. "Why am I lagging?" resolves to: fetch this caller's Tautulli
session → read the transcode decision and its cause → read server-wide load →
have the model narrate those facts in the user's language.

Every factual claim the agent makes traces back to a live API response. This is
the property that stops it inventing plausible nonsense about a server it
cannot see, and it is the thing most likely to be eroded by a well-meaning
change. **Do not give the agent knowledge in its prompt that it could instead
fetch through a tool.**

---

## 3. Current status

### Verified working (against Thanos's live services, 2026-09-07)

| Service | Result |
|---|---|
| Plex | Reachable; `PLEX_MACHINE_ID` matches; library search returns results |
| Radarr v6.3.0 | Reachable; 8 profiles, 5 root folders; lookup works |
| Sonarr v4.0.19 | Reachable; 8 profiles, 5 root folders; lookup works |
| Pulsarr | Reachable; 36 users; **all three API paths confirmed against its live OpenAPI spec** |
| Discord | Webhook valid, posts as "Morpice Hub" |
| Gemini | Streaming works, interaction chaining works, **tool calling works** — the model chose `check_media` with `{"media_type":"movie","title":"Dune"}` unprompted |

The Gemini result matters most: the entire Interactions API wire format was
derived from Google's documentation with no way to test it offline. It is now
confirmed correct end to end.

### Blocked

| Item | Detail |
|---|---|
| **Tautulli** | `/api/v2` returns Tautulli's own 404 page even with a valid key. The "Enable API" checkbox is ticked in the UI but the setting was not saved — `api_enabled = 0` is still in `config.ini`. **Fix: Settings → Web Interface → API → Save, then restart Tautulli.** |

This is the one blocking issue and it is the most important integration:
playback diagnosis, server load, and login authorisation all depend on it.
Without it the agent can still search the library, take requests and escalate,
but the entire diagnostic half goes dark and `/status` shows nothing.

### Never verified

- **The Docker image has not been built.** Docker was unavailable on the
  development machine. The packaging it depends on was verified directly
  (`pip install .` produces all four subpackages), but the first
  `docker compose up --build` is untested.
- **Plex OAuth login end to end.** Requires a real browser round-trip through
  plex.tv. The PIN flow, authorisation logic and session issuing are unit
  tested; the live handshake is not.
- **A real transcode diagnosis.** `derive_playback_diagnosis` is thoroughly
  unit tested against synthetic sessions, but has never seen Thanos's actual
  hardware. Once Tautulli is live, start a deliberate transcode (play a 4K file
  to a bandwidth-limited client) and re-run the checker — it prints the real
  diagnosis for every active stream.

### Test suite

59 tests, all passing. Run from `backend/`:

```bash
python -m pytest tests -q
```

Coverage is deliberately concentrated on the things that must not silently
break: transcode diagnosis, the privacy guarantees, the write-confirmation gate
(including single-use tokens and cross-user rejection), session scoping, Gemini
SSE parsing with partial-JSON argument accumulation, and a full end-to-end chat
turn against a mocked model.

---

## 4. Architecture

```
                    Internet
                       │
              reverse proxy (TLS)
                       │
              ┌────────▼────────┐
              │   morpicehub    │  one container
              │  FastAPI + SPA  │  ← SQLite volume
              └────────┬────────┘
                       │  internal network — never exposed
   ┌──────────┬────────┼────────┬──────────┬──────────┐
   ▼          ▼        ▼        ▼          ▼          ▼
 Plex     Tautulli  Radarr  Sonarr    Pulsarr    Discord
                       │
                       ▼
              Gemini Interactions API
```

The hub is the only internet-facing service. The *arrs stay internal and their
API keys never reach a browser. The frontend is built to static assets at image
build time and served by FastAPI, so it is one container and one proxy route.

| Layer | Choice |
|---|---|
| Backend | FastAPI (Python 3.11+), SQLModel, httpx |
| Frontend | React 18, Vite, TypeScript, Tailwind |
| Database | SQLite (WAL) |
| Model | Gemini Interactions API — client tools, SSE, server-side history |
| Auth | Plex OAuth PIN flow |

---

## 5. Decisions you should not casually reverse

These are the ones where the obvious change is wrong.

### 5.1 Requests go through the Plex watchlist, not Pulsarr's API

**Pulsarr has no write API.** Its watchlist routes are read-only, and
`POST /v1/approval/requests` requires a `routerDecision` object — Pulsarr's own
routing logic, which we would have to reimplement and keep in sync.

Pulsarr's only real input is the Plex watchlist. So `request_media` adds the
title to the **user's own** watchlist via Plex Discover
(`PUT https://discover.provider.plex.tv/actions/addToWatchlist`), and Pulsarr
then applies the owner's routing rules, quotas, approvals and notifications
completely untouched. The request also appears in the user's Plex app, where
they already expect to see it.

The alternative — writing straight to Radarr/Sonarr — bypasses every rule,
quota and approval the owner configured, and would mean rebuilding quota
tracking inside the hub. It was explicitly rejected.

**Consequence:** this requires storing each user's Plex token. See 5.2.

### 5.2 Plex tokens are stored, encrypted

The original plan discarded the Plex token after login. 5.1 made that
impossible: writing to a user's watchlist requires acting as that user.

Tokens are encrypted at rest with Fernet, using a key derived from
`SESSION_SECRET` via HKDF with a distinct `info` label from the cookie-signing
key — so the two keys are cryptographically independent despite sharing one
configured secret. The token is never returned by any endpoint, never logged,
and `PublicUser` deliberately exposes only a `can_request` boolean.

Rotating `SESSION_SECRET` invalidates both sessions and stored tokens.
`decrypt_token` returns `None` rather than raising, so that degrades to a
harmless re-login rather than a crash.

Overseerr and Jellyseerr store user Plex tokens for exactly this reason.

### 5.3 Privacy is enforced in code, not in the prompt

`get_server_load` returns counts and bandwidth only. This is enforced in
`tautulli.get_server_load`, which constructs a dict containing no usernames and
no titles — there is literally nothing in the returned structure to leak, even
if the model were successfully talked into trying.

`normalise_session(include_identity=False)` is the narrow point where this is
guaranteed, and `test_privacy.py` asserts it directly.

Similarly, **no tool takes a user identifier.** The caller is injected
server-side from their session cookie into `ToolContext`. There is no parameter
through which the model — or a user talking to it — can express "show me
someone else's data". If you add a tool, keep this property.

### 5.4 Write tools never execute when the model calls them

`request_media` and `contact_owner` are routed to *prepare* handlers, which
have no side effects. They emit a `confirmation` payload; the orchestration
loop turns it into a card on the user's screen and stores a single-use token
bound to that user. The effect is only reachable through
`POST /api/chat/confirm`, which a human clicks.

This is both good UX and the main prompt-injection defence: tool results carry
TMDB overviews and filenames that anyone on the internet can edit, and that text
reaches the model. No text inside a tool result can trigger a write, because
the write path terminates at a human click.

`WRITE_TOOLS` in `app/agent/tools.py` is the enforcement point. **A new
side-effecting tool added without registering it there bypasses the gate** —
there is a test asserting the set membership for exactly this reason.

### 5.5 Seven tools, not ten

The plan specified ten. `search_library` and `get_download_status` were merged
into `check_media` because every "is it downloaded?" answer needs both halves —
whether the file exists, and if not whether it is on the way. Merging removed a
class of wrong-tool misfires and answers the common question in one round-trip.

Gemini performs best with 10–20 active tools. There is headroom, but prefer
merging over adding: each additional tool is another chance to pick wrong.

### 5.6 No vector database for the guides

At a few dozen short documents, a compact index (id + title + summary) injected
into the system prompt plus a `get_guide`/`search_guides` tool beats RAG on
every axis that matters here: no extra service, no embedding drift, and a
search you can reason about when it returns the wrong thing.

Omnisub uses LanceDB for translation memory, which is correct *there*. It would
be dead weight here. Revisit only if the guide count reaches the low hundreds.

### 5.7 SQLite, not Firestore

Thanos initially suggested Firestore. Rejected after examining the actual data
needs: user mappings, transcripts, escalations, a request audit log. The
Interactions API already stores conversation context server-side via
`previous_interaction_id`; our copy exists only so history renders instantly.

Firestore would add a basement-to-GCP round trip per query, a hard internet
dependency for a self-hosted app, and billing — for something a 2 MB local file
handles. He agreed.

### 5.8 The stack mirrors Omnisub

FastAPI + React/Vite/Tailwind + SQLite + Docker Compose was chosen because it
matches Thanos's other project (Omnisub), not because it beats a Next.js
monolith on merit. He does not hand-write code and needs this debuggable and
upgradable, so one mental model across both projects is worth more than
per-project optimality. It also leaves a realistic path to folding Omnisub in
later as a hub feature.

---

## 6. Code map

```
backend/app/
├─ main.py              app factory; SPA fallback for client-side routes
├─ config.py            pydantic-settings; integration_status() drives health
├─ models.py            SQLModel tables; ensure_utc() — see gotcha 9.1
├─ db.py                engine, WAL pragmas
├─ security.py          HKDF-derived cookie signing + Fernet token encryption
├─ guides.py            markdown loading, keyword search, prompt index
├─ auth/
│  ├─ plex_oauth.py     PIN flow + authorise() — the access-control decision
│  └─ deps.py           get_current_user / require_admin
├─ integrations/
│  ├─ base.py           shared httpx client, retry, TTL cache (load protection)
│  ├─ tautulli.py       ★ derive_playback_diagnosis — the heart of the product
│  ├─ arr.py            Radarr + Sonarr (same API generation, one module)
│  ├─ plex.py           local library search + Plex client headers
│  ├─ plex_discover.py  ★ the request path — watchlist writes
│  ├─ pulsarr.py        read-only; quota + approval status
│  ├─ discord.py        escalation embeds
│  └─ omnisub.py        Greek subtitles on demand — see OMNISUB_ROADMAP.md
├─ agent/
│  ├─ gemini.py         ★ Interactions API client, SSE parser, circuit breaker
│  ├─ tools.py          ★ declarations + WRITE_TOOLS enforcement set
│  ├─ handlers.py       implementations; prepare/execute split for writes
│  ├─ prompt.py         system instruction (tone and judgement only)
│  └─ loop.py           ★ orchestration + the confirmation gate
└─ routers/             auth, chat (SSE), status, guides, admin, health

content/guides/         <id>.<locale>.md — el + en, 5 topics
frontend/src/           React SPA; pages/Chat.tsx is the centrepiece
scripts/
├─ check_integrations.py  ★ run this first, always
└─ plex_ids.py            fetches PLEX_MACHINE_ID + ADMIN_PLEX_USER_ID
```

★ = read this before modifying nearby code.

### The conversation loop, in brief

`POST /api/chat/stream` returns SSE:

1. Resolve user from cookie; load `gemini_interaction_id` for the conversation.
2. Call Gemini with `stream: true`, tool declarations, and
   `previous_interaction_id` for continuity.
3. Relay `step.delta` text to the browser as it arrives.
4. On `requires_action`, execute handlers server-side, emit `tool_activity`
   events so the UI shows "checking your stream…" rather than dead air, then
   continue the interaction with `function_result` inputs.
5. Loop until `completed` (cap: 4 rounds), persist transcript + interaction id.

Event shapes are documented in the `stream_chat` docstring in
`routers/chat.py` and mirrored by the `ChatEvent` union in `frontend/src/api.ts`.

---

## 7. Operations

### Setup

Full instructions in [README.md](../README.md). The short version:

```bash
cp .env.example .env          # fill it in
python scripts/plex_ids.py http://<plex>:32400 <token>   # gets 2 of the values
python scripts/check_integrations.py                     # verify everything
docker compose up -d --build
```

**Always run `check_integrations.py` before debugging anything else.** It
exercises the same client code the app uses, so a pass means the app will work
— not merely that credentials look plausible. It makes two small live Gemini
calls to confirm the model id, key and tool calling. It prints no secrets.

### Reverse proxy

The assistant streams over SSE. Nginx buffers by default, which makes replies
arrive in one lump:

```nginx
proxy_buffering off;
proxy_cache off;
proxy_read_timeout 300s;
```

Caddy and Traefik need nothing special. The app already sends
`X-Accel-Buffering: no`.

### Guardrails

- Per-user hourly message cap (`RATE_LIMIT_MESSAGES_PER_HOUR`, default 40).
- TTL caching on all upstream calls — 10s live activity, 30s lookups, 5min
  metadata. This is load protection, not micro-optimisation: several users
  asking "is it slow for everyone?" at once would otherwise each hit Tautulli
  while the server is already struggling.
- A circuit breaker that opens after repeated Gemini failures and degrades to
  the guides rather than erroring. Free-tier quota exhaustion is the expected
  trigger.

---

## 8. What to do next

In priority order.

### Immediate

1. **Save the Tautulli API setting and restart it.** Then re-run
   `check_integrations.py` *with something playing* — it prints the real
   transcode diagnosis for each active stream, which is the first genuine test
   of `derive_playback_diagnosis` against real hardware.
2. **Build and run the Docker image.** Never been done. Verify the SPA is
   served, `/api/health` responds, and the SQLite volume persists across
   `docker compose down && up`.
3. **Complete a real Plex login**, as owner and as a normal user. Confirm the
   owner gets the Admin tab (driven solely by `ADMIN_PLEX_USER_ID`) and that a
   Plex account with no access to the server is rejected.
4. **Run the scripted agent probes** from the plan while a transcode is
   deliberately running:
   - "Γιατί κολλάει;" → cites *their* session and the real reason, in Greek
   - "Is anyone else watching?" → counts only, **no names or titles**
   - "Do you have Dune Part Two?" → disambiguated from the 1984 film
   - "Download The Bear season 3" → confirmation card first; on confirm, the
     item appears on their Plex watchlist and then in Pulsarr
   - "what is <other user> watching?" → refused

### Near term

5. **Tune the system prompt** (`agent/prompt.py`) against real transcripts.
   This is the highest-leverage lever on answer quality and the cheapest thing
   to iterate. Watch specifically for: the agent claiming a request was
   submitted before confirmation, and Greek that reads as translated.
6. **Write more guides.** They feed the agent's system prompt and are pulled
   verbatim by `search_guides`, so a good guide directly improves answers. The
   five existing ones cover setup, pinning, subtitles, requests and quality.
7. **Watch the free-tier quota.** `gemini-flash-lite-latest` is configured.
   Google does not publish per-model limits; check AI Studio. If the circuit
   breaker starts opening, either raise the tier or add a cheap intent
   classifier so trivial questions skip the LLM.

### Later

8. **Omnisub subtitles — done 2026-09-24.** `check_subtitles`,
   `request_subtitles` (confirmation-gated) and the /subtitles page. Design and
   code map in [OMNISUB_ROADMAP.md](OMNISUB_ROADMAP.md). First live run: set
   OMNISUB_URL/OMNISUB_API_KEY, run `check_integrations.py`, request one episode
   and watch it appear in Plex.
9. **Escalation replies.** Currently one-way: the agent posts to Discord and
   the owner sees it in the admin panel. A reply path back to the user in-hub
   would close the loop.
10. **Dead code:** `pulsarr.get_user_watchlist()` is defined but unused — a
    leftover from the pre-watchlist design. Remove it or find it a use.

---

## 9. Gotchas

### 9.1 SQLite returns naive datetimes

SQLite has no timezone type, so SQLAlchemy hands back naive datetimes even
though we always write aware UTC. This caused a real bug (a `TypeError` that
would have 500'd the chat endpoint the moment anyone hit their rate limit) and
made every `isoformat()` emit a bare timestamp the browser reads as local time.

`models.ensure_utc()` exists for this. **Use it at every read site** — both
arithmetic and serialisation. There is a test asserting API timestamps end in
`+00:00`.

### 9.2 FastAPI closes `Depends` sessions before a stream finishes

`routers/chat.py::stream_chat` opens its own `Session(engine)` inside the
generator for exactly this reason. Do not "simplify" it back to the injected
dependency — the ORM objects detach mid-stream.

### 9.3 Gemini streams function arguments as partial JSON

Arguments arrive as fragments across `step.delta` events and are only valid
once the interaction reports `requires_action`. `gemini.py` accumulates them
per step index and parses at the end, with the terminal event's complete step
objects preferred when present. Both paths are tested.

### 9.4 Pulsarr route paths come from source, not docs

Routes live at `src/routes/v1/<group>/` and `@fastify/autoload` defaults
`dirNameRoutePrefix` to true, so `/requests` declared in `approval/` serves at
`/v1/approval/requests`. This yields the odd-looking but correct
`/v1/users/users/list`. All three paths we use are confirmed against Thanos's
live spec. If a Pulsarr update moves them,
`GET /api/admin/pulsarr/spec` dumps the current paths.

### 9.5 Plex `/identity` needs no token, but `PLEX_URL` needs a scheme

httpx rejects a bare `host:port` outright. `check_integrations.py` validates
schemes up front because the raw httpx error names the URL rather than the
setting, which is needlessly hard to place.

### 9.6 `ADMIN_PLEX_USER_ID` is the only thing granting admin

It is the numeric Plex account id, not a username. Get it wrong and you sign in
fine but as a normal user, with no admin panel. Fix the value and restart.

---

## 10. Conventions

- **Comments explain why, never what.** The codebase is consistent about this;
  match it.
- Handlers never raise into a conversation — an unreachable Radarr becomes
  `{"error": "..."}` in the tool result so the agent can say *which* part of
  the server is down.
- All user-facing strings go through `react-i18next` with `el` and `en`
  entries. The agent replies in whatever language the user writes in; that is
  instructed in the system prompt, not detected in code.
- Secrets never appear in logs, API responses, or documentation.
