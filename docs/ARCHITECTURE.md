# MorpiceHub — System Architecture & Technical Deep Dive

**Version:** 1.0  
**Target:** Developers, Operators, and AI Agents  
**Related Documents:** [README.md](../README.md), [HANDOFF.md](HANDOFF.md), [graph.html](../graphify-out/graph.html)

---

## 1. System Overview & Vision

MorpiceHub is a private media portal for Thanos's Plex server, serving 10–30 Greek-speaking users. The core application is an AI assistant that speaks *for* the server.

### The Central Premise
> **The AI assistant is not a knowledge base. It knows nothing about the server and is never asked to.**

Rather than baking assumptions or static server state into prompts, the assistant acts as a thin natural-language translation layer over deterministic tool calls. Every factual claim originates from a live upstream API response (Tautulli, Plex, Radarr, Sonarr, Pulsarr). This design eliminates hallucinations about server state and makes every diagnostic statement verifiable.

---

## 2. High-Level Network Topology

```
                         [ Public Internet ]
                                  │
                       TLS Reverse Proxy (e.g. Nginx)
                                  │ (Buffering OFF for SSE)
                       ┌──────────▼──────────┐
                       │     MorpiceHub      │
                       │   (Single Container)│  ← SQLite (WAL)
                       │   FastAPI + React   │     volume
                       └──────────┬──────────┘
                                  │  Internal Docker Network
                ┌─────────────────┼─────────────────┐
                ▼                 ▼                 ▼
          ┌──────────┐      ┌──────────┐      ┌──────────┐
          │   Plex   │      │ Tautulli │      │  Radarr  │
          │  Server  │      │  (v2)    │      │  Sonarr  │
          └──────────┘      └──────────┘      └──────────┘
                ▲                 ▲                 ▲
                │                 │                 │
          ┌─────┴────┐      ┌─────┴────┐      ┌─────┴────┐
          │ Pulsarr  │      │ Discord  │      │  Gemini  │
          │(Watchlist│      │ Webhook  │      │Interactions
          │ Routing) │      │ (Alerts) │      │   API    │
          └──────────┘      └──────────┘      └──────────┘
```

- **MorpiceHub** is the only internet-facing service.
- Internal service credentials (API keys for Radarr, Sonarr, Tautulli, Pulsarr, Discord) reside exclusively on the server and are never exposed to the client browser.
- Frontend static assets are built at image creation time and served directly by FastAPI, providing a compact single-container deployment.

---

## 3. Core Subsystems & Data Flows

### 3.1 Authentication & Token Cryptography

Authentication uses the Plex OAuth PIN flow, which verifies that someone owns a valid Plex account. However, that alone is insufficient — `authorise()` enforces a two-step check:
1. **Server Owner Check:** Matches `ADMIN_PLEX_USER_ID` (grants admin privileges).
2. **Tautulli User Check:** Confirms the Plex user has viewing history or shared access on the server, retrieving their `tautulli_user_id`.

#### Cryptographic Key Derivation (`app/security.py`)
Both session cookie signing and at-rest Plex token encryption derive from `SESSION_SECRET` using HKDF (SHA256) with distinct `info` labels:
- `session-cookie` → Signs the `morpicehub_session` cookie via `URLSafeTimedSerializer`.
- `plex-token-encryption` → Derives the Fernet symmetric key used to encrypt Plex tokens in SQLite.
*Rotating `SESSION_SECRET` invalidates both sessions and stored tokens, degrading cleanly to a re-login without crashing.*

---

### 3.2 Chat & Streaming Turn Orchestration

Chat runs over Server-Sent Events (SSE) via `POST /api/chat/stream`:
- Conversations are chained using Gemini's browser-independent `previous_interaction_id`.
- FastAPI closes injected dependencies before SSE generation finishes, so `stream_chat` opens an explicit `Session(engine)` inside the generator to prevent detached ORM objects.
- Gemini function call arguments arrive as fragmented JSON strings across `step.delta` events. `app/agent/gemini.py` accumulates them per step index and parses only upon `requires_action`.
- A circuit breaker trips after repeated Gemini failures (e.g. rate limit/quota exhaustion) and degrades to matching guides rather than failing.

---

### 3.3 The Two-Phase Write Safety Gate

To prevent prompt injection from executing unwanted actions, side-effecting tools (`request_media`, `contact_owner`) are split:
1. **Prepare Phase:** Runs during the chat turn. Validates inputs and builds a confirmation card. Emits a single-use confirmation token (UUID4 bound to user and conversation, 10-minute TTL).
2. **Execute Phase:** Only reachable via `POST /api/chat/confirm` when a human clicks the UI button. Execution consumes the token (no replays).

---

### 3.4 Transcode Diagnosis Engine (`tautulli.py`)

`derive_playback_diagnosis` translates raw Tautulli stream metrics into plain-language causes:
- **Subtitle Burning:** Image-based subs (PGS/VOBSUB) force full video re-encoding (`problem`).
- **Downscaling:** Resolution mismatch due to bandwidth limits or Plex App quality setting (`degraded`).
- **Codec Incompatibility:** Unsupported codec requiring conversion for the player.
- **Speed Lag:** Transcode speed < 1.0x means stream will buffer.
- **Buffering:** Client actively stalled.

---

### 3.5 Content Request Pipeline via Plex Watchlist

Pulsarr has no direct write API for request creation. Its sole input is the Plex watchlist:
1. User confirms request card in chat.
2. MorpiceHub decrypts the user's stored Plex token.
3. MorpiceHub calls Plex Discover API (`PUT https://discover.provider.plex.tv/actions/addToWatchlist`).
4. Title appears on user's native Plex watchlist.
5. Pulsarr syncs watchlists, applying owner quotas, approval gates, and quality profiles natively.

---

## 4. Privacy & Scoping Guarantees

1. **Anonymous Server Load:** `get_server_load` filters all usernames, titles, and IPs at source. The model never receives them.
2. **Session Scoping:** No tool takes a user ID argument; all lookups are injected server-side from `user.tautulli_user_id`.
3. **Cryptographic Plex Tokens:** Never supplied over API, never logged, excluded from API models.