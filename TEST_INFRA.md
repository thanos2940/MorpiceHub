# E2E Test Infra: MorpiceHub Pulsarr-First & Kickstart Alignment

## Test Philosophy
- Opaque-box, requirement-driven. Derives from `ORIGINAL_REQUEST.md` and user-facing API contracts.
- Independent of internal module implementation.
- Progressive testability: verification checks pass/fail signals directly via API responses, database audits, and mock spy assertions.
- 4-Tier + Adversarial (Tier 5) coverage methodology.

## Feature Inventory
| # | Feature | Source (Requirement) | Tier 1 | Tier 2 | Tier 3 |
|---|---------|---------------------|:------:|:------:|:------:|
| F1 | Pulsarr-First Request Creation | ORIGINAL_REQUEST §R1 | 5 | 5 | ✓ |
| F2 | Pulsarr-First Chat Request Execution | ORIGINAL_REQUEST §R1 | 5 | 5 | ✓ |
| F3 | Chat Prompt Watchlist-First Routing | ORIGINAL_REQUEST §R1 | 5 | 5 | ✓ |
| F4 | Expose `monitored` in Requests API | ORIGINAL_REQUEST §R2 | 5 | 5 | ✓ |
| F5 | Resilient Kickstart / Auto-Search Backend | ORIGINAL_REQUEST §R3 | 5 | 5 | ✓ |
| F6 | Structured Diagnostic Feedback API | ORIGINAL_REQUEST §R4 | 5 | 5 | ✓ |
| F7 | Cleanup Discover Search Candidate UI | ORIGINAL_REQUEST §R1 | 5 | 5 | ✓ |
| F8 | Selective Kickstart Button UI | ORIGINAL_REQUEST §R2 | 5 | 5 | ✓ |
| F9 | Re-expose Download Speed Indicator | ORIGINAL_REQUEST §R2 | 5 | 5 | ✓ |
| F10 | Viewport-Sticky Toast Notifications | ORIGINAL_REQUEST §R4 | 5 | 5 | ✓ |
| F11 | UI Localization (EN/EL) | ORIGINAL_REQUEST §R4 | 5 | 5 | ✓ |
| F12 | AI Concierge Kickstart Gating | ORIGINAL_REQUEST §R2, §R3 | 5 | 5 | ✓ |

## Test Architecture
- Test Runner: `pytest` with `pytest-asyncio`
- Suite Directory: `backend/tests/e2e/` (comprehensive automated tests exercising full endpoints and API workflows)
- Frontend Unit/Component Verification: `tsc -b && vite build` (ensuring 0 errors across TypeScript types, JSX templates, and translation keys)

## Real-World Application Scenarios (Tier 4)
| # | Scenario | Features Exercised | Complexity |
|---|----------|--------------------|------------|
| 1 | Discover Search Movie Request → Plex Watchlist Sync → RequestAudit submitted | F1, F7, F10 | Medium |
| 2 | Discover Search TV Show Request with Season/Episode selection | F1, F7, F10 | Medium |
| 3 | AI Chat "Download Inception" query → Watchlist confirmation card → Watchlist submission (no Arr add) | F2, F3 | High |
| 4 | Existing Stuck Request → Trigger Kickstart → Tag pulsarr-<username> applied & Search command dispatched | F4, F5, F6, F8 | High |
| 5 | Unsynced Media Request → Pre-Sync Kickstart → Created in Radarr with tag & search command | F5, F6, F8 | High |
| 6 | Active Download Request (progress > 0% and speed > 0 B/s) → Kickstart button hidden/disabled | F8, F9 | Medium |
| 7 | Completed Request on disk → Kickstart button hidden/disabled | F8 | Low |
| 8 | Arr Unreachable / Misconfigured → Kickstart failure diagnosis returned in feedback | F5, F6, F10 | Medium |

## Coverage Thresholds
- Tier 1 (Feature Coverage): ≥5 per feature
- Tier 2 (Boundary & Corner Cases): ≥5 per feature
- Tier 3 (Cross-Feature Combinations): Pairwise interaction coverage
- Tier 4 (Real-World Workloads): ≥8 realistic application scenarios
- Tier 5 (Adversarial Coverage): White-box edge-case and integrity coverage
