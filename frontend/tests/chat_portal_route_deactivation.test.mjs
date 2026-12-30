import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendDir = path.resolve(__dirname, "..");

function readSrc(relPath) {
  return fs.readFileSync(path.join(frontendDir, "src", relPath), "utf8");
}

test("Chat.tsx guards all portaled overlays on route deactivation (active=false)", () => {
  const chatSrc = readSrc("pages/Chat.tsx");

  assert.match(
    chatSrc,
    /if \(!active\) \{[\s\S]*?pendingHistoryDragRef\.current = null;\s*setShowHistory\(false\);\s*setHistoryPeeking\(false\);/,
    "Chat.tsx must clear pendingHistoryDragRef, showHistory, and historyPeeking when active becomes false",
  );

  assert.match(
    chatSrc,
    /\{active && !isDesktop && \(\s*<ChatHistoryDrawer[\s\S]*?showHistory=\{active && showHistory\}[\s\S]*?historyPeeking=\{active && historyPeeking\}/,
    "Chat.tsx must gate ChatHistoryDrawer and its open/peeking flags on active",
  );

  assert.match(
    chatSrc,
    /<PWAInstallBanner active=\{active\} \/>/,
    "Chat.tsx must pass active={active} into PWAInstallBanner so install modal portals close on route deactivation",
  );
});

test("PWAInstallBanner closes its portaled modal when active becomes false", () => {
  const pwaSrc = readSrc("components/PWAInstallPrompt.tsx");

  assert.match(
    pwaSrc,
    /export function PWAInstallBanner\(\{ active = true \}: \{ active\?: boolean \} = \{\}\)/,
    "PWAInstallBanner must accept an optional active prop defaulting to true",
  );
  assert.match(
    pwaSrc,
    /useEffect\(\(\) => \{\s*if \(!active\) \{\s*setShowModal\(false\);\s*\}\s*\}, \[active\]\);/,
    "PWAInstallBanner must reset showModal when active becomes false",
  );
  assert.match(
    pwaSrc,
    /const modalOpen = active && showModal;[\s\S]*?<LazySheetSlot[\s\S]*?open=\{modalOpen\}[\s\S]*?<PWAInstallModal isOpen=\{modalOpen\}/,
    "PWAInstallBanner must gate LazySheetSlot and PWAInstallModal on active && showModal",
  );
});

test("useModalDialog falls back to #main-content when restore target sits inside a hidden or inert subtree", () => {
  const modalSrc = readSrc("hooks/useModalDialog.ts");

  assert.match(
    modalSrc,
    /const restoreTarget = restoreFocusRef\.current;\s*const canRestore =\s*Boolean\(restoreTarget\?\.isConnected\) &&\s*!restoreTarget\?\.closest\?\.\("\[inert\], \[hidden\]"\);/,
    "useModalDialog must avoid restoring focus to an element inside an [inert] or [hidden] subtree",
  );
});
