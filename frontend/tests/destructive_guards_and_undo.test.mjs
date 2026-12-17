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
  const enCore = JSON.parse(readSrc("locales/en/core.json"));
  const elCore = JSON.parse(readSrc("locales/el/core.json"));
  const enAdmin = JSON.parse(readSrc("locales/en/admin.json"));
  const elAdmin = JSON.parse(readSrc("locales/el/admin.json"));

  assert.equal(typeof enCore.common.undo, "string");
  assert.equal(typeof elCore.common.undo, "string");
  assert.equal(typeof enCore.common.cancel, "string");
  assert.equal(typeof elCore.common.cancel, "string");
  assert.equal(typeof enCore.chat.deletedToastTitle, "string");
  assert.equal(typeof elCore.chat.deletedToastTitle, "string");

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
    assert.equal(typeof enAdmin.admin.ops[key], "string", `Missing en.admin.ops.${key}`);
    assert.equal(typeof elAdmin.admin.ops[key], "string", `Missing el.admin.ops.${key}`);
  }
});
