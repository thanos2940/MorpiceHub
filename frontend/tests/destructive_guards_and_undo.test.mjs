import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(__dirname, "../src");

function readSrc(relPath) {
  return fs.readFileSync(path.join(SRC, relPath), "utf8");
}

const server = await createServer({
  server: { middlewareMode: true, hmr: false },
  appType: "custom",
});

test.after(async () => {
  await server.close();
});

test("Toast renders interactive Undo pill button when undoLabel and onUndo are provided", async () => {
  const { Toast } = await server.ssrLoadModule("./src/components/Toast.tsx");

  const withUndoHtml = renderToStaticMarkup(
    React.createElement(Toast, {
      toast: {
        id: "undo-1",
        type: "info",
        title: "Conversation deleted",
        message: "Buffering on Dune Part Two",
        durationMs: 5000,
        undoLabel: "Undo",
        onUndo: () => {},
      },
      onClose: () => {},
    }),
  );

  assert.match(withUndoHtml, />Undo<\/button>/, "Toast must render the interactive Undo button");
  assert.match(withUndoHtml, /Conversation deleted/);
  assert.match(withUndoHtml, /Buffering on Dune Part Two/);
  assert.match(withUndoHtml, /bg-accent\/85/, "Undo toast progress bar should use warm accent tone");

  const withoutUndoHtml = renderToStaticMarkup(
    React.createElement(Toast, {
      toast: {
        id: "plain-1",
        type: "success",
        title: "Saved",
        message: "Settings updated",
      },
      onClose: () => {},
    }),
  );

  assert.doesNotMatch(withoutUndoHtml, />Undo<\/button>/, "Plain toast must not render Undo button");
});

test("Toast preserves hover/focus pause synced with countdown timer", () => {
  const toastSrc = readSrc("components/Toast.tsx");
  assert.match(toastSrc, /undoLabel\?: string/);
  assert.match(toastSrc, /onUndo\?: \(\) => void/);
  assert.match(toastSrc, /onMouseEnter=\{\(\) => setIsPaused\(true\)\}/);
  assert.match(toastSrc, /onFocus=\{\(\) => setIsPaused\(true\)\}/);
  assert.match(toastSrc, /e\.currentTarget\.contains\(e\.relatedTarget as Node \| null\)/);
});

test("SwipeRow removes full-swipe auto-trigger and preserves a11y attributes", () => {
  const swipeRowSrc = readSrc("components/SwipeRow.tsx");
  assert.equal(
    swipeRowSrc.includes("ACTION_WIDTH * 1.9"),
    false,
    "SwipeRow must not auto-trigger onAction on full left swipe",
  );
  assert.match(swipeRowSrc, /const toOpen = d\.dx < -ACTION_WIDTH \/ 2;/);
  assert.match(swipeRowSrc, /tabIndex=\{-1\}\s+aria-hidden="true"/);
});

test("Admin.tsx guards reject, blocklist_and_research, and revert_mutation with ConfirmSheet and styles Blocklist as destructive", () => {
  const adminSrc = readSrc("pages/Admin.tsx");

  assert.match(adminSrc, /import \{ ConfirmSheet \} from "\.\.\/components\/Sheet"/);
  assert.match(adminSrc, /<ConfirmSheet\b/);
  assert.match(adminSrc, /setPendingConfirm\(\{ kind: "reject_approval", item \}\)/);
  assert.match(adminSrc, /setPendingConfirm\(\{ kind: "blocklist_download", item, cleanTitle \}\)/);
  assert.match(adminSrc, /setPendingConfirm\(\{ kind: "revert_mutation", item \}\)/);

  // Blocklist & Re-search button must use btn-destructive instead of btn-filled
  const blocklistBtn = adminSrc.match(
    /aria-label=\{\`\$\{t\("admin\.ops\.blocklistAndResearch"\)\} — \$\{cleanTitle\}\`\}\s+className="([^"]+)"/,
  );
  assert.ok(blocklistBtn, "Blocklist & Re-search button must exist");
  assert.match(blocklistBtn[1], /\bbtn-destructive\b/);
  assert.doesNotMatch(blocklistBtn[1], /\bbtn-filled\b/);
});

test("Chat.tsx and Requests.tsx implement delayed commit with 5s undo, flush on dismiss/leave/unmount, and error restoration", () => {
  const chatSrc = readSrc("pages/Chat.tsx");
  assert.match(chatSrc, /pendingDeleteRef/);
  assert.match(chatSrc, /undoConversationDelete/);
  assert.match(chatSrc, /flushPendingDelete/);
  assert.match(chatSrc, /durationMs:\s*5000/);
  assert.match(chatSrc, /undoLabel:\s*t\("common\.undo"\)/);
  assert.match(chatSrc, /onClose=\{handleToastClose\}/);

  const reqSrc = readSrc("pages/Requests.tsx");
  assert.match(reqSrc, /pendingWatchlistDeleteRef/);
  assert.match(reqSrc, /undoWatchlistRemove/);
  assert.match(reqSrc, /flushPendingWatchlistDelete/);
  assert.match(reqSrc, /durationMs:\s*5000/);
  assert.match(reqSrc, /undoLabel:\s*t\("common\.undo"\)/);
  assert.match(reqSrc, /onClose=\{handleToastClose\}/);
});

test("i18n.ts defines EN and EL translations for all new admin confirm and undo keys", async () => {
  const { en, el } = await server.ssrLoadModule("./src/i18n.ts");

  assert.equal(typeof en.common.undo, "string");
  assert.equal(typeof el.common.undo, "string");
  assert.equal(typeof en.common.cancel, "string");
  assert.equal(typeof el.common.cancel, "string");
  assert.equal(typeof en.chat.deletedToastTitle, "string");
  assert.equal(typeof el.chat.deletedToastTitle, "string");

  for (const key of [
    "confirmRejectTitle",
    "confirmRejectMessage",
    "confirmRejectAction",
    "confirmBlocklistTitle",
    "confirmBlocklistMessage",
    "confirmBlocklistAction",
    "confirmRevertTitle",
    "confirmRevertMessage",
    "confirmRevertAction",
  ]) {
    assert.equal(typeof en.admin.ops[key], "string", `Missing en.admin.ops.${key}`);
    assert.equal(typeof el.admin.ops[key], "string", `Missing el.admin.ops.${key}`);
  }
});

test("Requests.tsx maps NetworkError and ApiError.errorCode in handleConfirmCancel", async () => {
  const reqSrc = readSrc("pages/Requests.tsx");
  const cancelMatch = reqSrc.match(
    /const handleConfirmCancel = async \(\) => \{[\s\S]*?finally \{\s*setCancelling\(false\);\s*\}\s*\};/,
  );
  assert.ok(cancelMatch, "handleConfirmCancel handler must exist");
  const block = cancelMatch[0];
  assert.match(block, /err instanceof ApiError \? err\.errorCode : undefined/);
  assert.match(block, /err instanceof NetworkError/);
  assert.match(block, /t\("common\.offline"\)/);
  assert.match(
    block,
    /t\(`requests\.errors\.\$\{errorCode\}`, \{ defaultValue: t\("requests\.failedToCancel"\) \}\)/,
  );
  assert.match(block, /setCancelError\(errMsg\)/);

  const { en, el } = await server.ssrLoadModule("./src/i18n.ts");
  for (const code of ["plex_token_missing", "watchlist_remove_failed"]) {
    assert.equal(typeof en.requests.errors[code], "string", `Missing en.requests.errors.${code}`);
    assert.equal(typeof el.requests.errors[code], "string", `Missing el.requests.errors.${code}`);
  }
});

test("Requests.tsx flushes pending watchlist deletes via showToast before overwriting toasts", () => {
  const reqSrc = readSrc("pages/Requests.tsx");
  assert.match(
    reqSrc,
    /const showToast = useCallback\(\(next: ToastData \| null\) => \{\s*flushPendingWatchlistDeleteRef\.current\(\);\s*setToast\(next\);\s*\}, \[\]\);/,
  );

  // Non-undo handlers must route through showToast rather than raw setToast
  const nonUndoSection = reqSrc.slice(
    reqSrc.indexOf("const handleRescue ="),
    reqSrc.indexOf("const flushPendingWatchlistDelete ="),
  );
  assert.equal(
    /\bsetToast\(/.test(nonUndoSection),
    false,
    "Non-undo handlers must call showToast instead of setToast directly",
  );
  assert.match(nonUndoSection, /\bshowToast\(/);

  // undoWatchlistRemove clears pendingWatchlistDeleteRef before calling setToast(null)
  const undoMatch = reqSrc.match(
    /const undoWatchlistRemove = useCallback\([\s\S]*?\}, \[\]\);/,
  );
  assert.ok(undoMatch, "undoWatchlistRemove must exist");
  assert.match(undoMatch[0], /pendingWatchlistDeleteRef\.current = null;[\s\S]*?setToast\(null\);/);
});

test("Requests.tsx excludes removedWatchlistKeys from tab counts and filteredRequests via visibleRequests", () => {
  const reqSrc = readSrc("pages/Requests.tsx");
  assert.match(
    reqSrc,
    /const visibleRequests = useMemo\(\(\) => \{\s*return requests\.filter\(\s*\(r\) =>\s*!\(r\.id\.startsWith\("wl-"\) && Boolean\(removedWatchlistKeys\[r\.id\.replace\(\/\^wl-\/, ""\)\.trim\(\)\]\)\),\s*\);\s*\}, \[requests, removedWatchlistKeys\]\);/,
  );
  assert.match(reqSrc, /for \(const r of visibleRequests\)/);
  assert.match(reqSrc, /if \(activeTab === "all"\) return visibleRequests;/);
  assert.match(reqSrc, /key: "all", label: t\("requests\.tabs\.all"\), count: visibleRequests\.length/);
});

