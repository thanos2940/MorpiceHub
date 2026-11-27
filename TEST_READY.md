# TEST_READY — MorpiceHub Pulsarr-First & Selective Kickstart Alignment

## Executive Summary
The comprehensive End-to-End (E2E) test suite for the Pulsarr-first media request workflow and selective kickstart/auto-search capability has been designed, implemented, and validated in `backend/tests/e2e/test_pulsarr_kickstart_e2e.py`.

The suite is requirement-driven, opaque-box, and covers Tiers 1 through 4 conforming to `ORIGINAL_REQUEST.md`, `PROJECT.md`, and `TEST_INFRA.md`.

## Test Execution Command
To execute the comprehensive E2E test suite:

```powershell
.\.venv\Scripts\pytest.exe backend/tests/e2e/test_pulsarr_kickstart_e2e.py -v
```

## Coverage by Tier

| Tier | Category | Scope / Threshold | Test Count | Baseline Result |
|---|---|---|:---:|:---:|
| **Tier 1** | Feature Coverage | Happy-path isolation across F1–F12 (>=5 per feature) | 67 | 63 Passed, 4 Pending M2 |
| **Tier 2** | Boundary & Corner Cases | Empty/whitespace titles, missing years, special chars, 0% 0 B/s, unmonitored | 15 | 15 Passed |
| **Tier 3** | Cross-Feature Combinations | Pairwise workflows, multi-step actions, multi-user isolation | 8 | 8 Passed |
| **Tier 4** | Real-World Application Scenarios | The 8 complete real-world scenarios from `TEST_INFRA.md` | 8 | 8 Passed |
| **Total** | Full E2E Suite | Complete test coverage across all requirements | **98** | **94 Passed, 4 Expected Failures (M2)** |

## Feature Checklist & Test Mapping

| # | Feature | Target Milestone | Test Class / Functions | Status |
|---|---|:---:|---|:---:|
| **F1** | Pulsarr-First Request Creation | M1 | `TestTier1F1PulsarrFirstRequestCreation` (`test_f1_01`–`test_f1_06`), `test_scenario_1` | Covered |
| **F2** | Pulsarr-First Chat Request Execution | M1 | `TestTier1F2PulsarrFirstChatExecution` (`test_f2_01`–`test_f2_06`), `test_scenario_3` | Covered |
| **F3** | Chat Prompt Watchlist-First Routing | M1 | `TestTier1F3ChatPromptRouting` (`test_f3_01`–`test_f3_05`), `test_scenario_3` | Covered |
| **F4** | Expose `monitored` in Requests API | M2 | `TestTier1F4ExposeMonitoredRequestsAPI` (`test_f4_01`–`test_f4_05`), `test_scenario_4` | Covered (Fails on unmigrated /me) |
| **F5** | Resilient Kickstart Backend | M2 | `TestTier1F5ResilientKickstartBackend` (`test_f5_01`–`test_f5_06`), `test_scenario_4`, `5`, `8` | Covered |
| **F6** | Structured Diagnostic Feedback API | M2 | `TestTier1F6StructuredDiagnosticFeedback` (`test_f6_01`–`test_f6_06`), `test_scenario_4`, `5`, `8` | Covered |
| **F7** | Cleanup Discover Search Candidate UI | M3 | `TestTier1F7CleanupDiscoverCandidateUI` (`test_f7_01`–`test_f7_05`), `test_scenario_1`, `2` | Covered |
| **F8** | Selective Kickstart Button UI (`canKickstart`) | M3 | `TestTier1F8SelectiveKickstartVisibility` (`test_f8_01`–`test_f8_07`), `test_scenario_4`, `6`, `7` | Covered |
| **F9** | Re-expose Download Speed Indicator | M3 | `TestTier1F9DownloadSpeedIndicator` (`test_f9_01`–`test_f9_05`), `test_scenario_6` | Covered |
| **F10** | Viewport-Sticky Toast Notifications | M3 | `TestTier1F10ToastNotifications` (`test_f10_01`–`test_f10_05`), `test_scenario_1`, `8` | Covered |
| **F11** | UI Localization (EN/EL) | M3 | `TestTier1F11UILocalization` (`test_f11_01`–`test_f11_05`) | Covered |
| **F12** | AI Concierge Kickstart Gating | M4 | `TestTier1F12AIConciergeKickstartGating` (`test_f12_01`–`test_f12_06`) | Covered |

## Real-World Application Scenarios (Tier 4)

1. **Scenario 1**: Discover Search Movie Request → Plex Watchlist Sync → RequestAudit submitted (`test_scenario_1_...`) [PASSED]
2. **Scenario 2**: Discover Search TV Show Request with Season/Episode selection (`test_scenario_2_...`) [PASSED]
3. **Scenario 3**: AI Chat "Download Inception" query → Watchlist confirmation card → Watchlist submission without Arr add (`test_scenario_3_...`) [PASSED]
4. **Scenario 4**: Existing Stuck Request → Trigger Kickstart → Tag `pulsarr-<username>` applied & Search command dispatched (`test_scenario_4_...`) [PASSED]
5. **Scenario 5**: Unsynced Media Request → Pre-Sync Kickstart → Created in Radarr with tag & search command (`test_scenario_5_...`) [PASSED]
6. **Scenario 6**: Active Download Request (progress > 0% and speed > 0 B/s) → Kickstart button hidden/disabled (`test_scenario_6_...`) [PASSED]
7. **Scenario 7**: Completed Request on disk → Kickstart button hidden/disabled (`test_scenario_7_...`) [PASSED]
8. **Scenario 8**: Arr Unreachable / Misconfigured → Kickstart failure diagnosis returned in feedback (`test_scenario_8_...`) [PASSED]

## Implementation Gaps & Findings for Milestones M1–M4

1. **Feature F4 / Milestone M2**: `GET /api/requests/me` does not yet return the `monitored: bool` field when items match Radarr/Sonarr libraries. The 4 tests `test_f4_01` through `test_f4_04` assert this contract and will turn green once Milestone M2 implements library lookup and monitored flag exposure on `/api/requests/me`.
2. **Milestones M1–M4 Verification**: All other baseline tests pass, providing a verified safety net for ongoing milestone delivery.
