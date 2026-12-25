import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { MemoryRouter } from "react-router-dom";
import { createServer } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendDir = path.resolve(__dirname, "..");

if (!globalThis.document) {
  globalThis.document = { documentElement: { lang: "en" } };
}

const server = await createServer({
  server: { middlewareMode: true, hmr: false, ws: false },
  optimizeDeps: { noDiscovery: true },
  appType: "custom",
  logLevel: "silent",
});

const { default: i18n } = await server.ssrLoadModule("./src/i18n.ts");
const { ChatWidgets, preloadChatWidgetKind } = await server.ssrLoadModule(
  "./src/components/ChatWidgets.tsx",
);
const { AdminChatWidget, preloadAdminWidgetKind } = await server.ssrLoadModule(
  "./src/components/AdminChatWidgets.tsx",
);
const {
  ConfirmationCard,
  preloadAdminConfirmationCards,
} = await server.ssrLoadModule("./src/components/ChatConfirmationCards.tsx");
const { retryableLazy } = await server.ssrLoadModule("./src/utils/retryableLazy.ts");

test.after(() => server.close());

async function renderEn(element) {
  await i18n.changeLanguage("en");
  return renderToStaticMarkup(
    React.createElement(
      I18nextProvider,
      { i18n },
      React.createElement(MemoryRouter, null, element),
    ),
  );
}

test("retryableLazy.preload resolves module once and renders synchronously afterwards", async () => {
  let calls = 0;
  const LazyBox = retryableLazy(async () => {
    calls += 1;
    return {
      default: function Box({ label }) {
        return React.createElement("div", { "data-box": "1" }, label);
      },
    };
  });

  await Promise.all([LazyBox.preload(), LazyBox.preload()]);
  assert.equal(calls, 1, "Concurrent preload() calls must deduplicate loader invocation");

  const html = renderToStaticMarkup(React.createElement(LazyBox, { label: "ready" }));
  assert.match(html, /data-box="1"/);
  assert.match(html, /ready/);
});

test("ChatWidgets renders height-matched fallback before widget group loads and renders widget after preload", async () => {
  const playbackWidget = {
    kind: "playback",
    title: "Interstellar",
    player: "Apple TV",
    state: "playing",
    is_transcoding: false,
    severity: "ok",
    reasons: [],
  };

  const fallbackHtml = await renderEn(
    React.createElement(ChatWidgets, { widgets: [playbackWidget] }),
  );
  assert.match(fallbackHtml, /role="status"/);
  assert.match(fallbackHtml, /min-h-\[128px\]/);

  await preloadChatWidgetKind("playback");
  const loadedHtml = await renderEn(
    React.createElement(ChatWidgets, { widgets: [playbackWidget] }),
  );
  assert.match(loadedHtml, /Interstellar/);
  assert.doesNotMatch(loadedHtml, /min-h-\[128px\]/);
});

test("AdminChatWidget renders height-matched fallback before admin group loads and renders widget after preload", async () => {
  const quotasWidget = {
    kind: "admin_quotas",
    configured: true,
    users: [],
  };

  const fallbackHtml = await renderEn(
    React.createElement(AdminChatWidget, { widget: quotasWidget }),
  );
  assert.match(fallbackHtml, /role="status"/);
  assert.match(fallbackHtml, /min-h-\[128px\]/);

  await preloadAdminWidgetKind("admin_quotas");
  const loadedHtml = await renderEn(
    React.createElement(AdminChatWidget, { widget: quotasWidget }),
  );
  assert.match(loadedHtml, /User request quotas|No users found/);
  assert.doesNotMatch(loadedHtml, /min-h-\[128px\]/);
});

test("ChatConfirmationCards lazy-loads NotifyPrompt on resolved offerPush and AdminConfirmationCards on admin kinds", async () => {
  const resolvedWithPush = {
    token: "tok-push",
    kind: "request_subtitles",
    state: "resolved",
    outcome: "Subtitles queued",
    offerPush: true,
  };
  const pushFallbackHtml = await renderEn(
    React.createElement(ConfirmationCard, {
      confirmation: resolvedWithPush,
      username: "alex",
      onConfirm: () => {},
      onCancel: () => {},
    }),
  );
  assert.match(pushFallbackHtml, /Subtitles queued/);
  assert.match(pushFallbackHtml, /role="status"/);
  assert.match(pushFallbackHtml, /min-h-\[68px\]/);

  const adminConfirm = {
    token: "tok-admin",
    kind: "admin_reply_escalation",
    state: "pending",
    escalation: {
      escalation_id: 7,
      user: "maria",
      status: "resolved",
      summary: "Audio out of sync",
      reply: "Fixed now",
    },
  };
  const adminFallbackHtml = await renderEn(
    React.createElement(ConfirmationCard, {
      confirmation: adminConfirm,
      username: "admin",
      onConfirm: () => {},
      onCancel: () => {},
    }),
  );
  assert.match(adminFallbackHtml, /role="status"/);
  assert.match(adminFallbackHtml, /min-h-\[168px\]/);

  await preloadAdminConfirmationCards();
  const adminLoadedHtml = await renderEn(
    React.createElement(ConfirmationCard, {
      confirmation: adminConfirm,
      username: "admin",
      onConfirm: () => {},
      onCancel: () => {},
    }),
  );
  assert.match(adminLoadedHtml, /#7/);
  assert.match(adminLoadedHtml, /Fixed now/);
  assert.doesNotMatch(adminLoadedHtml, /min-h-\[168px\]/);
});

test("Chat.tsx uses event-driven warming instead of unconditional parallel warming on send and open", () => {
  const chatSrc = fs.readFileSync(path.join(frontendDir, "src/pages/Chat.tsx"), "utf8");

  // Unconditional parallel warming block must not appear immediately after warmMarkdown()
  assert.doesNotMatch(
    chatSrc,
    /warmMarkdown\(\);\s*warmChatWidgets\(\);/,
    "Chat.tsx must not unconditionally warm ChatWidgets alongside warmMarkdown on send/open",
  );

  // Stream event handlers warm only the needed overlay chunk
  assert.match(
    chatSrc,
    /case "widget":\s*warmChatWidgets\(\);\s*if \(event\.widget\.kind\.startsWith\("admin_"\)\) warmAdminChatWidgets\(\);/,
    "Stream widget event must warm ChatWidgets and conditionally AdminChatWidgets",
  );
  assert.match(
    chatSrc,
    /case "confirmation":\s*warmConfirmationCards\(\);/,
    "Stream confirmation event must warm ChatConfirmationCards",
  );

  // History hydration calls event-driven warmer
  const historyWarmerCalls = chatSrc.match(/warmOverlayChunksForMessages\(/g) ?? [];
  assert.ok(
    historyWarmerCalls.length >= 2,
    "Hydrated conversation history and pagination must call warmOverlayChunksForMessages",
  );
});
