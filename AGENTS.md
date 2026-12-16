# AGENTS.md — MorpiceHub Repository Guide

This file guides AI agents (including **Stitch Loops**) working on MorpiceHub.

## Overview
MorpiceHub is a self-hosted Plex community hub with an AI Concierge:
- **Backend**: FastAPI + SQLModel + SQLite (`backend/app/`), Python 3.11+
- **Frontend**: React 18 + TypeScript + Vite + Tailwind CSS + Framer Motion (`frontend/src/`)
- **Deployment**: Runs on Windows (Scheduled Task) or Docker, with built-in auto-update on GitHub Releases (`backend/app/updater.py`, `scripts/apply_update.py`).

## Design & Enhancement Freedom
- Read `DESIGN.md` before making UI/UX changes.
- **Proactive design & UX upgrades are welcome**: You are encouraged to recommend and implement better layouts, clearer hierarchy, smoother micro-interactions, improved accessibility, and cleaner component architecture than what currently exists — while keeping the warm dark mobile-first PWA identity and updating `DESIGN.md` if you evolve tokens.

## Verification Commands
Run these before opening or finalizing any PR:

### Frontend
```bash
cd frontend
npm ci
npm run build   # runs `tsc -b && vite build` plus the lazy-chunk check
npm test        # node:test suites in frontend/tests/*.test.mjs
```

### Backend
```bash
PYTHONPATH=backend AUTO_UPDATE_ENABLED=false pytest
```

## Architecture & Invariants
1. **Pulsarr-First Requests**: `POST /api/requests/create` and chat `request_media` add items to the user's Plex Watchlist (for Pulsarr to process) rather than eagerly injecting into Radarr/Sonarr. Direct Radarr/Sonarr search is reserved for explicit kickstart (`POST /api/requests/auto-search`).
2. **Subpath Routing (`/hub`)**: The app may be served behind a reverse proxy at `/hub`. Do not hardcode root-relative `/api/...` paths outside the existing API client helpers.
3. **Bilingual UI (EN / EL)**: All new UI strings must be added to both English and Greek dictionaries in `frontend/src/i18n.ts`.
4. **Mobile PWA Shell**: Preserve safe-area CSS variables (`--safe-top`, `--safe-bottom`, `--tabbar-space`) and pane-level scrolling in `frontend/src/index.css`.
5. **Do Not Touch**: Never commit secrets or modify `.env`, `data/`, `logs/`, or Windows deployment scripts unless explicitly requested.

## PR Guidelines
- Keep PRs focused, well-scoped, and passing both frontend build and backend pytest.
- Include a concise summary of what changed and *why* (especially for visual/UX upgrades).
- Do not bump `backend/app/__init__.py` (`__version__`) or create Git tags in PRs — releases are cut manually by the maintainer to trigger production auto-updates.
