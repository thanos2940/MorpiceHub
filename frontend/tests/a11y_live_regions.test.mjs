import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(__dirname, "../src");

function readSrc(relPath) {
  return fs.readFileSync(path.join(SRC, relPath), "utf8");
}

test("Chat.tsx and ChatHistorySheet.tsx expose mobile delete button (>=44px), updates swipe hint, and sets role=log + sr-only live region", () => {
  const chat = readSrc("pages/Chat.tsx");
  const historySheet = readSrc("components/ChatHistorySheet.tsx");

  // Delete button must not be hidden on non-hover devices
  assert.equal(
    historySheet.includes("hidden h-12 w-12 shrink-0 items-center justify-center text-label-3 transition-colors hover:text-danger [@media(hover:hover)]:flex"),
    false,
    "Mobile history delete button must not be hidden on non-hover viewports",
  );
  assert.match(
    historySheet,
    /className="flex h-12 w-12 shrink-0 items-center justify-center rounded-\[14px\] text-label-3 transition-colors hover:text-danger active:bg-danger\/\[0\.14\] active:text-danger-text disabled:pointer-events-none disabled:opacity-35"/,
  );

  // Transcript wrapper must expose role="log" with aria-live="off"
  assert.match(chat, /role="log"\s+aria-live="off"/);

  // Visually hidden polite live region must exist
  assert.match(
    chat,
    /<div role="status" aria-live="polite" aria-atomic="true" className="sr-only">\s*\{liveAnnouncement\}\s*<\/div>/,
  );

  // Tool chip group and thinking indicator must expose role="status" aria-live="polite"
  assert.match(
    chat,
    /\{message\.tools\.length > 0 && \(\s*<div role="status" aria-live="polite" className="flex flex-wrap gap-1\.5">/,
  );
  assert.match(
    chat,
    /\{thinking && running\.length === 0 && \(\s*<ThinkingPill\b/,
  );
  // The pill that crossfades out is hidden from assistive tech.
  assert.match(
    chat,
    /\{thinkingPill\.leaving && \([\s\S]*?<ThinkingPill\b[^>]*\bleaving\b/,
  );
  const chatEffects = readSrc("components/ChatEffects.tsx");
  const thinkingPillMatch = chatEffects.match(
    /export function ThinkingPill\([\s\S]*?return \([\s\S]*?\r?\n  \);\r?\n\}/,
  );
  assert.ok(thinkingPillMatch, "ChatEffects.tsx must export ThinkingPill");
  const thinkingPillSrc = thinkingPillMatch[0];
  assert.match(
    thinkingPillSrc,
    /<div\s+role=\{leaving \? undefined : "status"\}\s+aria-live=\{leaving \? undefined : "polite"\}[\s\S]*?aria-hidden=\{leaving \|\| undefined\}/,
  );
  assert.doesNotMatch(
    thinkingPillSrc,
    /\baria-label=/,
    "ThinkingPill must not duplicate status text with aria-label",
  );
  assert.match(
    thinkingPillSrc,
    /!leaving && <span className="sr-only">\{label\}<\/span>/,
    "ThinkingPill must render .sr-only text when showLabel and leaving are false",
  );

  // Streaming reply indicator must expose real .sr-only text without redundant aria-label
  const streamingMatch = chat.match(
    /\{isLatestAssistant && isBusy && running\.length === 0 && \(\s*<div[\s\S]*?<\/div>\s*\)\}/,
  );
  assert.ok(streamingMatch, "Chat.tsx must render streaming reply status indicator");
  assert.match(streamingMatch[0], /role="status"\s+aria-live="polite"/);
  assert.doesNotMatch(
    streamingMatch[0],
    /\baria-label=/,
    "Streaming reply indicator must not rely on aria-label on an empty container",
  );
  assert.match(
    streamingMatch[0],
    /<span className="sr-only">\s*\{t\("chat\.replying",\s*\{\s*defaultValue:\s*"Replying…"\s*\}\)\}\s*<\/span>/,
    "Streaming reply indicator must render .sr-only replying text beside AssistantSparkle",
  );

  // Swipe hint must not claim swiping is the only way
  assert.doesNotMatch(chat, /Swipe a conversation left to delete it\./);
  assert.doesNotMatch(historySheet, /Swipe a conversation left to delete it\./);
});

test("SwipeRow.tsx keeps reveal button out of tab order and accessibility tree to prevent duplicate delete buttons", () => {
  const swipeRow = readSrc("components/SwipeRow.tsx");
  assert.match(swipeRow, /tabIndex=\{-1\}\s+aria-hidden="true"/);
  assert.doesNotMatch(swipeRow, /tabIndex=\{open \? 0 : -1\}/);
});

test("PullToRefresh.tsx renders localized sr-only status text inside role=status portal", () => {
  const ptr = readSrc("components/PullToRefresh.tsx");
  assert.match(ptr, /role="status"\s+aria-live="polite"\s+aria-atomic="true"/);
  assert.match(ptr, /<span className="sr-only">\{statusText\}<\/span>/);
  assert.match(ptr, /common\.pullRefreshing/);
  assert.match(ptr, /common\.pullReleaseToRefresh/);
});

test("All 13 error and loading banners across 8 files expose role=alert or role=status", () => {
  const app = readSrc("App.tsx");
  assert.equal((app.match(/role="status"/g) ?? []).length >= 2, true, "App.tsx needs role=status on both spinners");
  assert.equal((app.match(/className="sr-only"/g) ?? []).length >= 2, true, "App.tsx needs sr-only loading text on both spinners");

  const login = readSrc("pages/Login.tsx");
  assert.match(login, /useLiveAnnouncer/);
  assert.match(login, /announce\(t\("login\.connecting"\),\s*"polite"\)/);
  assert.match(login, /announce\(t\("login\.denied"\),\s*"assertive"\)/);
  assert.match(login, /announce\(t\("login\.failed"\),\s*"assertive"\)/);
  assert.doesNotMatch(login, /role="alert"|role="status"|aria-live=/);

  const errorBoundary = readSrc("components/ErrorBoundary.tsx");
  assert.match(errorBoundary, /role="alert"/);

  const subtitles = readSrc("pages/Subtitles.tsx");
  const picker = readSrc("pages/subtitles/SubtitleLibraryPicker.tsx");
  assert.match(subtitles, /role="alert"/, "Subtitles.tsx needs role=alert on notConfigured");
  assert.match(
    picker,
    /searchError \? \(\s*<ServiceStatusNotice[\s\S]*?kind="error"[\s\S]*?variant="empty"/,
    "SubtitleLibraryPicker.tsx must delegate searchError to ServiceStatusNotice kind='error' (role='alert')",
  );
  const reportSheet = readSrc("components/ReportIssueSheet.tsx");
  assert.match(reportSheet, /role="alert"/, "ReportIssueSheet.tsx needs role=alert on inline submission error");
  const inlineErr = readSrc("components/InlineErrorBanner.tsx");
  assert.match(inlineErr, /role="alert"/);

  // Admin › Server & Streams (the former Status page) announces an outage as an alert.
  const serverHero = readSrc("pages/admin/StreamsTab.tsx");
  assert.match(serverHero, /role=\{heroIsAlert \? "alert" : "status"\}/);

  const discoverSearch = readSrc("pages/requests/DiscoverSearchSection.tsx");
  assert.match(
    discoverSearch,
    /searchError \? \(\s*<ServiceStatusNotice[\s\S]*?kind="error"[\s\S]*?variant="empty"/,
    "DiscoverSearchSection.tsx must delegate searchError to ServiceStatusNotice kind='error' (role='alert')",
  );

  const admin = readSrc("pages/Admin.tsx");
  assert.match(admin, /currentTabError && !loadedTabs\.has\(tab\) \? \(\s*<div role="alert"/);

  const chatWidgets = readSrc("components/ChatWidgets.tsx");
  assert.match(chatWidgets, /\{errMsg && <p role="alert"/);
});

test("EmptyState and split status views expose ARIA live-region roles without duplicating nested roles", () => {
  // EmptyState accepts an optional role prop and forwards it without setting a default role
  const emptyState = readSrc("components/EmptyState.tsx");
  assert.match(emptyState, /role\?:\s*"status"\s*\|\s*"alert"/);
  assert.match(emptyState, /<div\s+role=\{role\}/);
  assert.doesNotMatch(
    emptyState,
    /\brole\s*=\s*"(?:status|alert)"/,
    "EmptyState must keep role undefined by default so regular empty-list states stay silent",
  );

  // ServiceStatusNotice already wraps EmptyState in role="status" | "alert" and must not nest a duplicate role
  const serviceStatusNotice = readSrc("components/ServiceStatusNotice.tsx");
  const serviceEmptyBlock = serviceStatusNotice.match(
    /<div role=\{isMaintenance \? "status" : "alert"\}>[\s\S]*?<EmptyState[\s\S]*?\/>[\s\S]*?<\/div>/,
  );
  assert.ok(
    serviceEmptyBlock,
    "ServiceStatusNotice must wrap EmptyState in role={isMaintenance ? 'status' : 'alert'}",
  );
  assert.doesNotMatch(
    serviceEmptyBlock[0],
    /<EmptyState[\s\S]*?\brole=/,
    "ServiceStatusNotice must not pass role to EmptyState inside its live-region wrapper",
  );

  // Admin maintenance views (ApprovalsTab, QuotasTab) delegate to ServiceStatusNotice kind="maintenance"
  const approvalsTab = readSrc("pages/admin/ApprovalsTab.tsx");
  assert.match(approvalsTab, /approvalsMaintenance \? \(\s*<ServiceStatusNotice[\s\S]*?kind="maintenance"/);
  const quotasTab = readSrc("pages/admin/QuotasTab.tsx");
  assert.match(quotasTab, /quotasMaintenance \? \(\s*<ServiceStatusNotice[\s\S]*?kind="maintenance"/);

  // LeavingSoonTab loadFailed || hasDegraded empty state delegates to ServiceStatusNotice (role="alert")
  const leavingSoonTab = readSrc("pages/requests/LeavingSoonTab.tsx");
  assert.match(
    leavingSoonTab,
    /if \(loadFailed \|\| hasDegraded\) \{\s*return \(\s*<ServiceStatusNotice[\s\S]*?kind=\{loadFailed \? "error" : "degraded"\}[\s\S]*?variant="empty"/,
    "LeavingSoonTab must delegate loadFailed || hasDegraded to ServiceStatusNotice (role='alert')",
  );

  // Requests loadFailed empty state delegates to ServiceStatusNotice (role="alert")
  const requests = readSrc("pages/Requests.tsx");
  assert.match(
    requests,
    /requestsEmptyState === "error" \? \([\s\S]*?<ServiceStatusNotice[\s\S]*?kind="error"[\s\S]*?variant="empty"/,
    "Requests.tsx must delegate requestsEmptyState === 'error' to ServiceStatusNotice (role='alert')",
  );

  // StuckBanner exposes role="status", while per-card StuckReasonBlock stays without a live-region role
  const stuckNotice = readSrc("components/StuckNotice.tsx");
  const stuckBannerMatch = stuckNotice.match(
    /export function StuckBanner\([\s\S]*?return \([\s\S]*?\r?\n  \);\r?\n\}/,
  );
  assert.ok(stuckBannerMatch, "StuckNotice.tsx must export StuckBanner");
  assert.match(
    stuckBannerMatch[0],
    /return \(\s*<div\s+role="status"/,
    "StuckBanner root div must expose role='status'",
  );

  const stuckReasonMatch = stuckNotice.match(
    /export function StuckReasonBlock\([\s\S]*?return \([\s\S]*?\r?\n  \);\r?\n\}/,
  );
  assert.ok(stuckReasonMatch, "StuckNotice.tsx must export StuckReasonBlock");
  assert.doesNotMatch(
    stuckReasonMatch[0],
    /role="(?:status|alert)"/,
    "StuckReasonBlock must not set a live-region role on individual cards",
  );
});

test("i18n.ts includes English and Greek translations for all new accessibility strings", () => {
  const i18n = readSrc("i18n.ts");
  for (const key of [
    "historySwipeHint:",
    "transcriptAria:",
    "assistantReplied:",
    "assistantReplyReady:",
    "pullReleaseToRefresh:",
    "pullRefreshing:",
    "loading:",
  ]) {
    const count = (i18n.match(new RegExp(key, "g")) ?? []).length;
    assert.equal(count >= 2, true, `Expected ${key} in both EN and EL dictionaries (found ${count})`);
  }
});
