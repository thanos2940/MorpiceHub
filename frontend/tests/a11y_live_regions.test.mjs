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
    /className="flex h-12 w-12 shrink-0 items-center justify-center text-label-3 transition-colors hover:text-danger"/,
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
  assert.match(
    chatEffects,
    /export function ThinkingPill[\s\S]*?<div\s+role=\{leaving \? undefined : "status"\}\s+aria-live=\{leaving \? undefined : "polite"\}[\s\S]*?aria-hidden=\{leaving \|\| undefined\}/,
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
  assert.equal((login.match(/role="alert"/g) ?? []).length >= 2, true, "Login.tsx needs role=alert on denied and failed banners");
  assert.match(login, /phase === "waiting" \? \(\s*<div role="status" aria-live="polite"/);

  const errorBoundary = readSrc("components/ErrorBoundary.tsx");
  assert.match(errorBoundary, /role="alert"/);

  const subtitles = readSrc("pages/Subtitles.tsx");
  assert.equal((subtitles.match(/role="alert"/g) ?? []).length >= 3, true, "Subtitles.tsx needs role=alert on notConfigured, searchError, and discordError");
  const inlineErr = readSrc("components/InlineErrorBanner.tsx");
  assert.match(inlineErr, /role="alert"/);

  // Admin › Server & Streams (the former Status page) announces an outage as an alert.
  const serverHero = readSrc("pages/Admin.tsx");
  assert.match(serverHero, /role=\{heroIsAlert \? "alert" : "status"\}/);

  const requests = readSrc("pages/Requests.tsx");
  assert.match(requests, /searchError \? \(\s*<div role="alert"/);

  const admin = readSrc("pages/Admin.tsx");
  assert.match(admin, /currentTabError && !loadedTabs\.has\(tab\) \? \(\s*<div role="alert"/);

  const chatWidgets = readSrc("components/ChatWidgets.tsx");
  assert.match(chatWidgets, /\{errMsg && <p role="alert"/);
});

test("i18n locales include English and Greek translations for all new accessibility strings", () => {
  const enCore = readSrc("locales/en/core.json");
  const elCore = readSrc("locales/el/core.json");
  for (const key of [
    '"historySwipeHint":',
    '"transcriptAria":',
    '"assistantReplied":',
    '"assistantReplyReady":',
    '"pullReleaseToRefresh":',
    '"pullRefreshing":',
    '"loading":',
  ]) {
    assert.ok(enCore.includes(key), `Expected ${key} in EN core locale`);
    assert.ok(elCore.includes(key), `Expected ${key} in EL core locale`);
  }
});
