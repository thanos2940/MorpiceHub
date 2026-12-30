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
    surfaceBubble: "#443026"
    surfaceComposer: "#1b1816"
    surfacePill: "#231f1c"
    label: "#ebe5de"
    label2: "rgb(235 229 222 / 0.70)"
    label3: "rgb(235 229 222 / 0.60)"
    separator: "rgb(255 248 240 / 0.08)"
    fill: "rgb(255 246 236 / 0.06)"
    fill2: "rgb(255 246 236 / 0.10)"
    fill3: "rgb(255 246 236 / 0.15)"
    accent: "#d88c5a"
    accentHover: "#e39a69"
    accentActive: "#c97f50"
    accentText: "#eba676"
    accentOn: "#24170f"
    accentGradFrom: "#f0b58a"
    accentGradTo: "#c9763f"
    accentGlow: "#f0c090"
    headlineFrom: "#fff5ec"
    headlineVia: "#f3c39c"
    headlineTo: "#d9a6c4"
    tangerine: "#f27212"
    positive: "#92c7a4"
    warning: "#dfbb77"
    danger: "#e3958f"
    dangerText: "#f0a9a3"
    dangerOn: "#2a1614"
    info: "#96b6dd"
    violet: "#b1a7e3"
    teal: "#86c5bf"
    controlThumb: "#5a4c41"
    controlKnob: "#f4efe9"
    controlBorder: "rgb(235 229 222 / 0.45)"
    focusRing: "#eba676"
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
- **Requests (`Requests.tsx`)**: Compact `RequestRow` list with details in `DetailSurface`; Plex Watchlist / Pulsarr request tracking, live download telemetry, selective kickstart ("Search Now / Nudge"), and Discover search.
- **Subtitles (`Subtitles.tsx`)**: On-demand Greek subtitle translation status via Omnisub.
- **Guides (`Guides.tsx`)**: Setup & playback guides with device mockups.
- **Admin (`Admin.tsx`)**: Owner-only workspace in three groups — *Inbox* (escalations, approvals, requests), *Live server* (Server & Streams, downloads, integrations) and *Governance* (users, quotas, reverts). Server & Streams is the old Status page (`/status` redirects to `/admin?tab=streams`): a health hero (`role="alert"` only for outages; amber for maintenance and heavy load), service chips with sr-only state text, load stat cards, storage, and per-service Arr health with an error fallback. On desktop the sections live in the sidebar (`SidebarSlot`). On phones they collapse into a tactile bordered pill trigger showing the group eyebrow, active section title, numeric warning badge for pending items elsewhere, and a chevron; tapping it opens a grouped bottom `Sheet` listing all three groups with per-section count badges and degraded indicators.

---

## 3. Current Visual Baseline

### Color & Surface Philosophy
- **Warm Roasted Espresso Canvas (`#141211`)**: Lifted off pure black to reduce OLED glare while maintaining ~14:1 contrast with `#ebe5de` primary text.
- **Translucent Glass Surfaces (`surface`, `surface-2`, `surface-3`)**: Warm-tinted translucent layers over the ambient background (`Ambient.tsx`). Use `surface-solid` / `surface-solid-2` when hiding content underneath (bottom sheets, swipe-to-reveal rows), `surface-composer` (`#1b1816`) for the active chat composer shell, `surface-pill` (`#231f1c`) for small opaque pills, and `surface-bubble` (`#443026`) for user chat message bubbles.
- **Restrained Accent (`accent: #d88c5a`, `accent-hover: #e39a69`, `accent-active: #c97f50`, `accent-text: #eba676`, `accent-on: #24170f`, `accent-grad-from: #f0b58a`, `accent-grad-to: #c9763f`, `accent-glow: #f0c090`)**: Softened tangerine reserved for the primary action on a screen, send/progress gradients, and active states; `headline-from` (`#fff5ec`), `headline-via` (`#f3c39c`), and `headline-to` (`#d9a6c4`) drive warm display gradient headlines.
- **Desaturated Status Hues**: `positive`, `warning`, `danger` (with `danger-text: #f0a9a3` for tinted danger tags/buttons on nested dark surfaces and `danger-on: #2a1614` for destructive-on-fill text), `info`, `violet`, `teal` (`#86c5bf`) — readable without visual fatigue when many badges appear on one screen.
- **Control Surfaces & CSS Custom Properties**: `control-thumb` (`#5a4c41`), `control-knob` (`#f4efe9`), `control-border` (`rgb(235 229 222 / 0.45)`), and `focus-ring` (`#eba676`) back segmented pills, toggle switches, resting input boundaries, and keyboard/pointer focus rings at >= 3.0:1 WCAG AA non-text contrast; all semantic palette tokens are mirrored as `--color-*` custom properties in `:root` (`frontend/src/index.css`) for native elements such as `progress.hub-progress`.
- **Documented Exemptions**: Intentional SVG brand artwork stops in `BrandMark` (`frontend/src/components/Layout.tsx`) (as well as third-party Plex device mockup illustrations in `PlexMockups.tsx` / `DeviceFrame.tsx`) are exempt from semantic token replacement.

### Typography & Dynamic Type
- Native-feeling sans stack (`-apple-system`, `Inter`, `Segoe UI Variable Text`).
- **Dynamic Type scale** (`caption2` through `large`, body at `17px`), multiplied by `var(--dt, 1)` so user font-size preferences scale text without breaking layout geometry.

### Motion & Interaction
- **Asymmetric ease-out curves** (`cubic-bezier(0.16, 1, 0.3, 1)` default, `350ms`) — quick departure, smooth settle.
- **No sticky hover on touch**: `future.hoverOnlyWhenSupported: true` is enabled in Tailwind.
- **Transform hygiene**: Page/sheet entrance animations end on `transform: none` (`fill-mode: backwards`) so `position: fixed` descendants and swipe-back gestures are never trapped.
- **Immersive Assistant stage: Horizon Glow** (`ChatStage` in `components/ChatEffects.tsx`, phases from `hooks/useChatStagePhase.ts`): modelled on Gemini Live, the chat page reacts to the request lifecycle with light that rises only from the bottom edge.
  - **Lights:** five wide, flat ellipses (`tangerine`, `headline-to`, `violet`, `accent-glow`, `info`) whose centres sit *below* the screen, each with a gaussian-like `color-mix(in oklab, …)` falloff, so no edge or bright point is ever visible. They screen-blend, drift sideways along the horizon on desktop (still on phones, see *Chat stage tier*), and a vertical mask plus fine grain keeps the top soft and free of banding.
  - **Dots:** a halftone dot field (`ChatStageDots`, drawn on one canvas by `utils/chatDots.ts`) sits over the glow. Dots are largest at the bottom and sides and shrink to nothing as they rise. Two wandering vortices bend the rows into slow swirls, and the dots are white tinted by the palette tokens.
  - `thinking`: on send the horizon swells up (`chat-glow-swell`), then breathes; the dots grow in.
  - `answering`: once text streams in, the glow sinks to half height and 50% opacity and the dots dim to 42%, so the words lead.
  - `settling` → `idle`: everything fades over 1.6s and unmounts, so an idle chat costs nothing.
  - The thread composer bar turns clear while the stage is active so the light runs unbroken behind it. The composer keeps only its soft warm gradient outline and glow: no blobs or moving ribbon.
  - Rules: no floating blobs, sparks, edge bars or dot rows. Animate only `transform`/`opacity` (no `filter`/`backdrop-filter`). Motion is opt-in under `prefers-reduced-motion: no-preference`; reduced-motion users get a still glow and a still dot pattern that only fade.
- **Thinking indicator & flowing replies**:
  - `ThinkingPill` is the gradient `AssistantSparkle` (turning gently) beside a status line with a soft light passing through it (`chat-label-shimmer`). It has no pill surface and no dots. It settles in just after the question (`chat-thinking-in`). When the first words arrive it crossfades out in place (`data-leaving`, 420ms via `hooks/usePresence.ts`), because the indicator and the answer share one grid cell, so the text never jumps. A small sparkle also marks a reply that is still streaming.
  - Streamed text is paced by `hooks/useSmoothReveal.ts`: words are released on animation frames at ≥26 words/s, speeding up so the reveal is never more than ~0.9s behind the network, always on word boundaries.
  - While revealing, `Markdown` (`animate`) wraps each word in `.chat-word` inside `.prose-reveal`: new words rise 0.38em and fade in with a warm `accent-glow` tint that cools to the body colour (`chat-word-in`, 560ms); new blocks ease in (`chat-block-in`). Words keep positional keys and the streaming tail is keyed by its future index, so only fresh words animate.
  - `.chat-word` is `inline-block` with `line-height: 1`, so the final unanimated render (swapped in 650ms after the last word) has identical line metrics. Copy appears only once the reveal is done.
  - Reduced motion: the full text shows at once, with no word or indicator motion.
- **App-wide Halftone Dot Language & Micro-Interaction Primitives**:
  - **Static dot-field accents** (`.dot-field-ambient`, `.dot-field-corner`, `.dot-field-halo` in `index.css`): pure-CSS radial halftone matrices tinted via `color-mix(in oklab, var(--dot-field-color, var(--color-accent-glow)) …)` and soft radial masks that tie the whole app visually to `ChatStageDots` at zero canvas/JS cost. Used subtly in `Ambient`, `EmptyState`, hero cards (Profile, Server Health, Login, Guides Assistant CTA), and completion celebrations.
  - **Three-dot wave (`PulseDots` in `components/Icons.tsx`)**: lightweight `transform`/`opacity` breathing wave (`dot-wave`, opt-in under `prefers-reduced-motion: no-preference`) for inline async feedback — debounced search, pull-to-refresh, chat tool execution, and sign-in waiting states.
  - **Interactive surfaces & disclosures**: `.card-interactive` elevates glass top-rim lighting on pointer hover without persistent transforms; `.disclosure-panel[data-open="true"]` provides smooth CSS `grid-template-rows` height transitions; `.row-chevron` gently glides `2px` right inside `.row-press` on pointer hover; `animate-pop-in`, `animate-tab-content-in`, and `animate-ring-bloom` provide crisp spring feedback on confirmations, filter switches, and milestones (with `haptic()` on touch toggles/controls).
- **Gesture navigation (phones and portrait tablets)**: every gesture is a shortcut with a visible control that does the same thing, and nothing important lives in a top corner a thumb has to stretch for.
  - **Swipe between tabs** (`hooks/useTabSwipe.ts`, wired in `Layout`): a horizontal swipe anywhere on a tab's first screen (the five from `tabsForRole(role)`) moves to the next or previous tab. The page follows the finger and the tab bar's pill slides with it. A quarter of the screen, or a flick past 40 px, commits: the next tab slides in from where a pager would have had it (`cubic-bezier(0.22, 0.9, 0.24, 1)`, 380ms) with a haptic tick. Anything less springs back. Past the last tab the page gives only 30%.
  - **What a tab swipe leaves alone**: drags that are mostly vertical (the direction locks after 10 px), starts within 20 px of a screen edge (Android's and Safari's back gestures live there), text fields, sliders, anything that scrolls sideways, an open swipe row (a closed one keeps swipes to the left, for its action), `[data-no-tab-swipe]`, deeper screens (a guide, Admin), desktop widths and any open sheet or dialog.
  - **History drawer** (`components/Drawer.tsx`, used by `Chat.tsx` around `ChatHistoryContent`): Assistant is the first tab, so a swipe right there pulls chat History out from the left and it follows the finger. Swipe it left, tap the scrim, use the close button or press Escape to put it away. Its rows keep a visible delete button rather than swipe-to-delete, so a swipe left in the drawer always means close.
  - **Mobile header actions**: on phones and tablets, History sits in the `NavBar` `leading` slot and New chat sits in the `trailing` slot (when a thread is active) using 44px `BarButton` controls hidden from `lg` up where the desktop sidebar holds both. The owner is reached by asking the Assistant, starting from the accent-tinted "Message <owner>" chip; the interface never links to or names Discord, which only carries the owner's own notifications.
  - **Two-row composer**: below `lg` the text field takes the composer's full width, with a row under it holding Attach screenshot and the Plex stream toggle on the left and Send/Stop on the right (all `44×44px`). From `lg` it is a single inline row.
  - **Pull to refresh** works alongside the always-rendered corner refresh button on touch screens (Requests, Subtitles, Admin), keeping manual refresh accessible via single tap, keyboard, and screen reader.
  - **Swipe-to-cancel is not used on request cards**: they fill the Requests screen, so a sideways swipe there stays a tab swipe. Cancel stays a visible button, in the row's `DetailSurface`.
  - **Reduced motion**: tabs switch and the drawer opens without sliding; the haptic tick stays.

### App Architecture (Wave 3)
- **Role-aware five-tab bar**: `tabsForRole(role)` is the single source for the phone tab bar, its sliding pill and tab swipes. Everyone gets five tabs: Assistant, Requests, Subtitles, Help and Profile. For `Role.ADMIN`, Admin takes Help's slot, and Help stays one tap away in Account. Never add a sixth tab.
- **`DetailSurface`**: the one reusable container for a selected item's details. Below `1280px` it is a bottom `Sheet`; from `1280px` it is a `360px` pane on the right, so the list stays visible and keeps its place. Screens supply the content and do not build their own detail sheet or pane.
- **Compact `RequestRow`**: a `48×72px` poster, the title, a single state line, a thin progress bar while something is moving, and one primary action. The state line comes from the server (`derive_request_state`); the client never works out its own. Everything else, including secondary actions, belongs in `DetailSurface`.
- **One-slot Chat landing**: notices and status share a single `48px` strip that shows only the highest-priority item. A `+N` control opens the rest in a sheet. The strip hides while the composer is focused, giving the space to the keyboard. Quick asks are a single-row chip strip in the composer dock.

### Interaction & Compositing Rules
- **Press and hover never dim text**: buttons change their fill, not their opacity. `.btn-plain` steps from clear to `fill` on hover and `fill-2` on press, which keeps its label at WCAG AA.
- **Compact hit targets**: `.btn-sm` is a `34px` pill whose centred `::after` tops the target up to `44px`, and adds nothing once the pill itself is that tall. `.btn-wrap` is already `44px` and has no expansion. A `.flex-wrap` parent of `.btn-sm` gets a `12px` row gap automatically, so targets on neighbouring rows cannot overlap.
- **Focus rings are never clipped**: full-bleed rows in `.group-list` draw the ring inside the row, because the list clips its corners. `ScrollFadeStrip` reserves `4px` above and below its pills for the normal outer ring and stops focused pills clear of the edge fades.
- **Glass tiers**: `.glass`, `.material` and `.material-thick` are isolated (`isolation: isolate; contain: layout`). Below `1024px` and on coarse pointers they drop the live backdrop blur for a near-opaque fill of the same warm tone, keeping the rim, lit edge and shadow; `.nav-bar` keeps a smaller `12px` blur.
- **Chat stage tier**: on those same screens the five lights hold still and the grain stops blending, so only the parent swell and breath and the dot canvas move.
- **Defined custom properties only**: `npm run check:tokens` fails on any `var(--x)` without a fallback that nothing defines. Palette references use `--color-*`.

---

## 4. Non-Negotiable UX Invariants

Even when elevating the design, always preserve these:
1. **PWA Safe Areas & Shell Scroll**: Respect `--safe-top`, `--safe-bottom`, `--safe-left`, `--safe-right`, and `--tabbar-space` (from `frontend/src/index.css`). Keep `body` `overflow: hidden` so panes scroll individually without whole-app rubber-banding.
2. **Bilingual EN / EL**: Every user-facing string must be localized in `frontend/src/i18n.ts` (both English and Greek) — never hardcode untranslated copy.
3. **Accessibility**: Maintain WCAG AA contrast (`>= 4.5:1` for body text, `>= 3:1` for large text/controls), `>= 44x44px` tap targets on mobile, keyboard focus visibility, and semantic HTML/ARIA.
4. **Subpath Compatibility**: Never assume the app is hosted at `/` — assets and API calls must continue working under `/hub` (see `frontend/src/api.ts` and `vite.config.ts`).
