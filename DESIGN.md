---
name: "MorpiceHub Design System"
version: "1.0.0"
mode: "dark-first-warm-glass"
evolution_policy: "proactive-enhancement-encouraged"
tokens:
  colors:
    canvas: "#141211"
    surface: "rgb(255 246 236 / 0.055)"
    surface2: "rgb(255 246 236 / 0.085)"
    surface3: "rgb(255 246 236 / 0.13)"
    surfaceSolid: "#1d1a18"
    surfaceSolid2: "#2a2623"
    label: "#ebe5de"
    label2: "rgb(235 229 222 / 0.70)"
    label3: "rgb(235 229 222 / 0.56)"
    separator: "rgb(255 248 240 / 0.08)"
    accent: "#d88c5a"
    accentText: "#eba676"
    accentOn: "#24170f"
    tangerine: "#f27212"
    positive: "#92c7a4"
    warning: "#dfbb77"
    danger: "#e3958f"
    info: "#96b6dd"
    violet: "#b1a7e3"
  typography:
    fontSans: "-apple-system, BlinkMacSystemFont, Inter, 'Segoe UI Variable Text', 'Segoe UI', Roboto, sans-serif"
    fontMono: "ui-monospace, SFMono-Regular, Menlo, monospace"
    dynamicTypeVar: "--dt"
    bodySize: "17px"
  radius:
    card: "20px"
    sheet: "28px"
  motion:
    defaultCurve: "cubic-bezier(0.16, 1, 0.3, 1)"
    defaultDuration: "350ms"
---

# MorpiceHub Design System & Evolution Guide

## 1. Design Evolution Policy (Important for Stitch Loops)

**You are encouraged to propose better, more refined, or more enhanced design and UX choices than what is currently implemented.**

Treat the tokens and patterns below as the **current baseline**, not a rigid ceiling. If you see an opportunity to meaningfully elevate visual hierarchy, information density, responsiveness, micro-interactions, layout ergonomics, empty/loading/error states, or accessibility:

- **Propose and implement the upgrade** cleanly in a PR.
- Keep the **warm dark OLED-friendly identity** (never flip to stark pure-white/pure-black or generic SaaS light mode).
- If you refine or add tokens, update `frontend/tailwind.config.js` and `DESIGN.md` together so the design contract stays in sync.
- Briefly note *why* the design improvement is better (usability, clarity, craft, or performance) in the PR description.

---

## 2. Product Context & Audience

MorpiceHub is a **mobile-first Plex community hub & AI Concierge PWA** used primarily on phones (iOS & Android home-screen web apps) by non-technical family and friends, plus desktop for the server admin.

Core views (`frontend/src/pages/`):
- **Chat (`Chat.tsx`)**: Streaming AI Concierge for media requests, playback troubleshooting, and subtitle help.
- **Requests (`Requests.tsx`)**: Plex Watchlist / Pulsarr request tracking, live download telemetry, selective kickstart ("Search Now / Nudge"), and Discover search.
- **Subtitles (`Subtitles.tsx`)**: On-demand Greek subtitle translation status via Omnisub.
- **Status (`Status.tsx`)**: Live server health, active streams, and "Leaving Soon" items.
- **Guides (`Guides.tsx`)**: Setup & playback guides with device mockups.
- **Admin (`Admin.tsx`)**: Owner-only escalations, user management, approvals, downloads remediation, and diagnostics.

---

## 3. Current Visual Baseline

### Color & Surface Philosophy
- **Warm Roasted Espresso Canvas (`#141211`)**: Lifted off pure black to reduce OLED glare while maintaining ~14:1 contrast with `#ebe5de` primary text.
- **Translucent Glass Surfaces (`surface`, `surface-2`, `surface-3`)**: Warm-tinted translucent layers over the ambient background (`Ambient.tsx`). Use `surface-solid` / `surface-solid-2` when hiding content underneath (bottom sheets, swipe-to-reveal rows).
- **Restrained Accent (`accent: #d88c5a`, `accent-text: #eba676`)**: Softened tangerine reserved for the primary action on a screen and active states.
- **Desaturated Status Hues**: `positive`, `warning`, `danger`, `info`, `violet` — readable without visual fatigue when many badges appear on one screen.

### Typography & Dynamic Type
- Native-feeling sans stack (`-apple-system`, `Inter`, `Segoe UI Variable Text`).
- **Dynamic Type scale** (`caption2` through `large`, body at `17px`), multiplied by `var(--dt, 1)` so user font-size preferences scale text without breaking layout geometry.

### Motion & Interaction
- **Asymmetric ease-out curves** (`cubic-bezier(0.16, 1, 0.3, 1)` default, `350ms`) — quick departure, smooth settle.
- **No sticky hover on touch**: `future.hoverOnlyWhenSupported: true` is enabled in Tailwind.
- **Transform hygiene**: Page/sheet entrance animations end on `transform: none` (`fill-mode: backwards`) so `position: fixed` descendants and swipe-back gestures are never trapped.

---

## 4. Non-Negotiable UX Invariants

Even when elevating the design, always preserve these:
1. **PWA Safe Areas & Shell Scroll**: Respect `--safe-top`, `--safe-bottom`, `--safe-left`, `--safe-right`, and `--tabbar-space` (from `frontend/src/index.css`). Keep `body` `overflow: hidden` so panes scroll individually without whole-app rubber-banding.
2. **Bilingual EN / EL**: Every user-facing string must be localized in `frontend/src/i18n.ts` (both English and Greek) — never hardcode untranslated copy.
3. **Accessibility**: Maintain WCAG AA contrast (`>= 4.5:1` for body text, `>= 3:1` for large text/controls), `>= 44x44px` tap targets on mobile, keyboard focus visibility, and semantic HTML/ARIA.
4. **Subpath Compatibility**: Never assume the app is hosted at `/` — assets and API calls must continue working under `/hub` (see `frontend/src/api.ts` and `vite.config.ts`).
