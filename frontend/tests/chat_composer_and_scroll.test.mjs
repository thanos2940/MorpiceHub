import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendDir = path.resolve(__dirname, "..");

const chatSrc = fs.readFileSync(path.join(frontendDir, "src/pages/Chat.tsx"), "utf8");
const indexCss = fs.readFileSync(path.join(frontendDir, "src/index.css"), "utf8");

test("Chat.tsx defines shared resetScrollFollow and invokes it from resetChatLocal and openConversation", () => {
  const helperMatch = chatSrc.match(
    /const resetScrollFollow = useCallback\(\(\) => \{([\s\S]*?)\}, \[\]\);/,
  );
  assert.ok(helperMatch, "resetScrollFollow helper must exist in Chat.tsx");
  const helperBody = helperMatch[1];
  assert.match(helperBody, /autoFollowRef\.current\s*=\s*true;/);
  assert.match(helperBody, /nearBottomRef\.current\s*=\s*true;/);
  assert.match(helperBody, /lastScrollTopRef\.current\s*=\s*0;/);
  assert.match(helperBody, /savedScrollRef\.current\s*=\s*0;/);
  assert.match(helperBody, /programmaticScrollUntilRef\.current\s*=\s*0;/);

  const resetChatMatch = chatSrc.match(
    /const resetChatLocal = useCallback\(\(\) => \{([\s\S]*?)\}, \[[^\]]*resetScrollFollow[^\]]*\]\);/,
  );
  assert.ok(resetChatMatch, "resetChatLocal must include resetScrollFollow in deps");
  assert.match(resetChatMatch[1], /resetScrollFollow\(\);/);

  const openConvMatch = chatSrc.match(
    /const openConversation = useCallback\(async \(id: number\) => \{([\s\S]*?)\}, \[[^\]]*resetScrollFollow[^\]]*\]\);/,
  );
  assert.ok(openConvMatch, "openConversation must include resetScrollFollow in deps");
  assert.match(openConvMatch[1], /resetScrollFollow\(\);/);
});

test("jumpToLatest re-engages autoFollowRef and extends programmaticScrollUntilRef", () => {
  const jumpMatch = chatSrc.match(
    /const jumpToLatest = useCallback\(\(\) => \{([\s\S]*?)\}, \[\]\);/,
  );
  assert.ok(jumpMatch, "jumpToLatest callback must exist in Chat.tsx");
  const body = jumpMatch[1];
  assert.match(body, /autoFollowRef\.current\s*=\s*true;/);
  assert.match(body, /nearBottomRef\.current\s*=\s*true;/);
  assert.match(body, /programmaticScrollUntilRef\.current\s*=\s*performance\.now\(\)\s*\+\s*\d+;/);
});

test("ChatComposer uses semantic tokens, continuous focus rings, and avoids touch-none on textareas", () => {
  const composerStart = chatSrc.indexOf("export const ChatComposer = memo(");
  const composerEnd = chatSrc.indexOf("export const ChatHistorySidebar = memo(");
  assert.ok(composerStart !== -1 && composerEnd > composerStart, "ChatComposer block must exist");
  const composerSrc = chatSrc.slice(composerStart, composerEnd);

  const surfaceMatches = composerSrc.match(/bg-surface-solid\/90/g) ?? [];
  assert.equal(surfaceMatches.length, 2, "Both landing and thread composers should use bg-surface-solid/90");

  const focusRingMatches = composerSrc.match(/focus-within:ring-2 focus-within:ring-focus-ring/g) ?? [];
  assert.equal(focusRingMatches.length, 2, "Both landing and thread composers should use focus-within:ring-2 focus-within:ring-focus-ring");

  const accentMatches = composerSrc.match(/(?:^|[\s"])bg-accent(?=[\s"])/g) ?? [];
  assert.equal(accentMatches.length, 2, "Both landing and thread send buttons should use semantic bg-accent");
  const accentHoverMatches = composerSrc.match(/\bhover:bg-accent-hover\b/g) ?? [];
  assert.equal(accentHoverMatches.length, 2, "Both send buttons should use hover:bg-accent-hover");
  const accentActiveMatches = composerSrc.match(/\bactive:bg-accent-active\b/g) ?? [];
  assert.equal(accentActiveMatches.length, 2, "Both send buttons should use active:bg-accent-active");

  assert.doesNotMatch(composerSrc, /#[0-9a-fA-F]{3,8}/, "No raw hex colors should remain in ChatComposer");
  assert.doesNotMatch(composerSrc, /bg-\[rgb\(/, "No raw RGB surface literals should remain in ChatComposer");
  assert.doesNotMatch(composerSrc, /\btouch-none\b/, "ChatComposer textareas must not apply touch-none");
});

test("focused .chat-composer-shell uses var(--color-focus-ring) for WCAG AA perimeter contrast", () => {
  assert.match(
    indexCss,
    /\.chat-composer-stage\[data-chat-state="focused"\]\s+\.chat-composer-shell[\s\S]*?background-color:\s*var\(--color-focus-ring\);/,
  );
  assert.match(
    indexCss,
    /\.chat-composer-stage\[data-chat-state="typing"\]\s+\.chat-composer-shell\s*\{[\s\S]*?background-color:\s*var\(--color-focus-ring\);/,
  );
  assert.doesNotMatch(
    indexCss,
    /\.chat-composer-stage\[data-chat-state="focused"\]\s+\.chat-composer-shell\s*\{[\s\S]*?rgb\(235 166 118 \/ 0\.24\)/,
  );
});
