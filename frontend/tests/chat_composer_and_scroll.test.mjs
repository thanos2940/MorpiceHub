import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendDir = path.resolve(__dirname, "..");

const chatSrc = fs.readFileSync(path.join(frontendDir, "src/pages/Chat.tsx"), "utf8");
const indexCss = fs.readFileSync(path.join(frontendDir, "src/index.css"), "utf8");

// Scroll-follow resets (new chat / open conversation / jump to latest) are owned by the
// scrollFollow state machine and covered by its own tests; these checks cover the
// composer token, focus-ring and touch ergonomics contract.

test("ChatComposer uses semantic surface tokens and avoids touch-none on its textarea", () => {
  const composerStart = chatSrc.indexOf("export const ChatComposer = memo(");
  const composerEnd = chatSrc.indexOf("export const ChatHistorySidebar = memo(");
  assert.ok(composerStart !== -1 && composerEnd > composerStart, "ChatComposer block must exist");
  const composerSrc = chatSrc.slice(composerStart, composerEnd);

  const surfaceMatches = composerSrc.match(/bg-surface-composer\/\[0\.94\]/g) ?? [];
  assert.equal(surfaceMatches.length, 2, "Landing and thread composers should use bg-surface-composer");
  assert.match(composerSrc, /from-accent-grad-from to-accent-grad-to/);

  assert.doesNotMatch(composerSrc, /#[0-9a-fA-F]{3,8}/, "No raw hex colors should remain in ChatComposer");
  assert.doesNotMatch(composerSrc, /bg-\[rgb\(/, "No raw RGB surface literals should remain in ChatComposer");
  assert.doesNotMatch(composerSrc, /\btouch-none\b/, "ChatComposer textareas must not apply touch-none");
});

test("focused .chat-composer-shell draws a 2px var(--color-focus-ring) perimeter", () => {
  assert.match(
    indexCss,
    /\.chat-composer-shell:focus-within[\s\S]*?0 0 0 2px var\(--color-focus-ring\)/,
  );
});

test("ChatComposer placeholder wraps inside a single-cell grid instead of clipping", () => {
  const composerStart = chatSrc.indexOf("export const ChatComposer = memo(");
  const composerEnd = chatSrc.indexOf("export const ChatHistorySidebar = memo(");
  assert.ok(composerStart !== -1 && composerEnd > composerStart, "ChatComposer block must exist");
  const composerSrc = chatSrc.slice(composerStart, composerEnd);

  assert.match(
    composerSrc,
    /<div className="grid min-w-0 flex-1 grid-cols-1 items-center">/,
    "Composer input wrapper should use a single-column CSS grid",
  );

  const placeholderMatch = composerSrc.match(
    /\{input\.length === 0 && \([\s\S]*?<span[\s\S]*?className="([^"]+)"[\s\S]*?\{placeholderText\}/,
  );
  assert.ok(placeholderMatch, "Custom placeholder span must exist");
  const placeholderClasses = placeholderMatch[1];
  assert.match(placeholderClasses, /\bcol-start-1\b/);
  assert.match(placeholderClasses, /\brow-start-1\b/);
  assert.match(placeholderClasses, /\bwhitespace-normal\b/);
  assert.match(placeholderClasses, /\bbreak-words\b/);
  assert.match(placeholderClasses, /\bpy-2\.5\b/);
  assert.doesNotMatch(placeholderClasses, /\bwhitespace-nowrap\b/);
  assert.doesNotMatch(placeholderClasses, /\boverflow-hidden\b/);
  assert.doesNotMatch(placeholderClasses, /\btext-ellipsis\b/);
  assert.doesNotMatch(placeholderClasses, /\btruncate\b/);

  const textareaMatch = composerSrc.match(/<textarea[\s\S]*?className=\{`([^`]+)`\}/);
  assert.ok(textareaMatch, "Composer textarea must exist");
  assert.match(textareaMatch[1], /\bcol-start-1\b/);
  assert.match(textareaMatch[1], /\brow-start-1\b/);
});

test("ChatComposer uses a two-row mobile card collapsing to single-row at lg+ with clean focus order", () => {
  const composerStart = chatSrc.indexOf("export const ChatComposer = memo(");
  const composerEnd = chatSrc.indexOf("export const ChatHistorySidebar = memo(");
  assert.ok(composerStart !== -1 && composerEnd > composerStart, "ChatComposer block must exist");
  const composerSrc = chatSrc.slice(composerStart, composerEnd);

  // Two-row mobile flex-col that collapses to single-row lg:flex-row on desktop
  assert.match(composerSrc, /flex w-full flex-col gap-1\.5 rounded-\[28px\][\s\S]*?lg:flex-row lg:items-end/);
  assert.match(composerSrc, /flex items-center justify-between gap-2 lg:contents/);

  // Keyboard focus order: textarea -> History -> Attach -> Stream toggle -> New chat -> Send/Stop
  const textareaIdx = composerSrc.indexOf("<textarea");
  const historyIdx = composerSrc.indexOf('aria-label={t("chat.history")}');
  const attachIdx = composerSrc.indexOf("aria-label={attachLabel}");
  const streamIdx = composerSrc.indexOf("aria-pressed={Boolean(attachedStream)}");
  const newChatIdx = composerSrc.indexOf('aria-label={t("chat.newChat")}');
  const sendIdx = composerSrc.search(/aria-label=\{[^}]*t\("chat\.send"\)/);

  assert.ok(textareaIdx > 0, "Expected textarea in ChatComposer");
  assert.ok(textareaIdx < historyIdx, "Textarea should precede History in DOM focus order");
  assert.ok(historyIdx < attachIdx, "History should precede Attach in DOM focus order");
  assert.ok(attachIdx < streamIdx, "Attach should precede Plex stream toggle in DOM focus order");
  assert.ok(streamIdx < newChatIdx, "Plex stream toggle should precede New chat in DOM focus order");
  assert.ok(newChatIdx < sendIdx, "New chat should precede Send in DOM focus order");

  // All 5 mobile controls keep 44x44px (h-11 w-11) tap targets
  const h11w11Matches = composerSrc.match(/\bh-11 w-11\b/g) ?? [];
  assert.ok(h11w11Matches.length >= 6, "All composer buttons (History, Attach, Film, New chat, Stop, Send) must be h-11 w-11");
});

