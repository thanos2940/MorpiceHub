import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { MemoryRouter } from "react-router-dom";
import { createServer } from "vite";

if (!globalThis.document) {
  globalThis.document = { documentElement: { lang: "en" } };
}

const server = await createServer({
  server: { middlewareMode: true },
  appType: "custom",
  logLevel: "silent",
});

const i18nMod = await server.ssrLoadModule("./src/i18n.ts");
const i18n = i18nMod.default;
const { ConfirmationCard } = await server.ssrLoadModule(
  "./src/components/ChatConfirmationCards.tsx",
);
const { ChatHistoryContent } = await server.ssrLoadModule(
  "./src/components/ChatHistorySheet.tsx",
);
const { StatusCard } = await server.ssrLoadModule("./src/pages/Chat.tsx");

test.after(() => server.close());

async function renderInLang(lang, element) {
  await i18n.changeLanguage(lang);
  return renderToStaticMarkup(
    React.createElement(
      I18nextProvider,
      { i18n },
      React.createElement(MemoryRouter, null, element),
    ),
  );
}

test("ConfirmationCard disables Confirm/Cancel and shows localized EN/EL offline hint when offline is true, and re-enables online", async () => {
  const confirmation = {
    token: "tok-offline-1",
    kind: "contact_owner",
    state: "pending",
    summary: "Playback stalls on Apple TV",
    sessionCount: 1,
  };

  const enOfflineHtml = await renderInLang(
    "en",
    React.createElement(ConfirmationCard, {
      confirmation,
      username: "alex",
      offline: true,
      onConfirm: () => {},
      onCancel: () => {},
    }),
  );
  const enHint = i18n.t("chat.confirm.offlineHint");
  assert.ok(enOfflineHtml.includes(enHint), "EN offline hint should render on pending confirmation card");
  const enDisabled = enOfflineHtml.match(/<button[^>]*disabled=""[^>]*>/g) ?? [];
  assert.equal(enDisabled.length, 2, "both Cancel and Confirm must be disabled offline");

  const elOfflineHtml = await renderInLang(
    "el",
    React.createElement(ConfirmationCard, {
      confirmation,
      username: "alex",
      offline: true,
      onConfirm: () => {},
      onCancel: () => {},
    }),
  );
  const elHint = i18n.t("chat.confirm.offlineHint");
  assert.notEqual(elHint, enHint, "EL offline hint must be localized");
  assert.ok(elOfflineHtml.includes(elHint), "EL offline hint should render on pending confirmation card");
  const elDisabled = elOfflineHtml.match(/<button[^>]*disabled=""[^>]*>/g) ?? [];
  assert.equal(elDisabled.length, 2, "both Cancel and Confirm must be disabled in EL when offline");

  const enOnlineHtml = await renderInLang(
    "en",
    React.createElement(ConfirmationCard, {
      confirmation,
      username: "alex",
      offline: false,
      onConfirm: () => {},
      onCancel: () => {},
    }),
  );
  assert.ok(!enOnlineHtml.includes(enHint), "offline hint should clear when reconnected");
  const onlineDisabled = enOnlineHtml.match(/<button[^>]*disabled=""[^>]*>/g) ?? [];
  assert.equal(onlineDisabled.length, 0, "Confirm and Cancel must re-enable online");
});

test("ConfirmationCard disables Check status and Cancel buttons in reconciling states when offline", async () => {
  const reconciling = {
    token: "tok-offline-rec-1",
    kind: "contact_owner",
    state: "reconciling",
    reconcileExhausted: false,
  };
  const recHtml = await renderInLang(
    "en",
    React.createElement(ConfirmationCard, {
      confirmation: reconciling,
      username: "alex",
      offline: true,
      onConfirm: () => {},
      onCancel: () => {},
      onCheckStatus: () => {},
    }),
  );
  const enHint = i18n.t("chat.confirm.offlineHint");
  assert.ok(recHtml.includes(enHint), "reconciling card should show offline hint when offline");
  assert.equal(
    (recHtml.match(/<button[^>]*disabled=""[^>]*>/g) ?? []).length,
    1,
    "Check status button must be disabled offline",
  );

  const exhausted = {
    ...reconciling,
    reconcileExhausted: true,
  };
  const exhaustedHtml = await renderInLang(
    "en",
    React.createElement(ConfirmationCard, {
      confirmation: exhausted,
      username: "alex",
      offline: true,
      onConfirm: () => {},
      onCancel: () => {},
      onCheckStatus: () => {},
    }),
  );
  assert.equal(
    (exhaustedHtml.match(/<button[^>]*disabled=""[^>]*>/g) ?? []).length,
    2,
    "both Cancel and Check status must be disabled offline when reconciliation is exhausted",
  );
});

test("ChatHistoryContent disables delete buttons offline while keeping conversation rows and New chat enabled, with localized EN/EL footer hint", async () => {
  const history = [
    { id: 1, title: "Buffering on LG TV", updated_at: "2026-10-01T12:00:00Z" },
    { id: 2, title: "Greek subtitles for Dune", updated_at: "2026-10-02T12:00:00Z" },
  ];

  const enOfflineHtml = await renderInLang(
    "en",
    React.createElement(ChatHistoryContent, {
      onClose: () => {},
      history,
      conversationId: 1,
      lang: "en",
      onNewChat: () => {},
      onOpenConversation: () => {},
      onRemoveConversation: () => {},
      offline: true,
    }),
  );
  const enOfflineHint = i18n.t("chat.historyDeleteOffline");
  assert.ok(enOfflineHtml.includes(enOfflineHint), "EN offline delete footer hint should render");
  const enDisabledBtns = enOfflineHtml.match(/<button[^>]*disabled=""[^>]*>/g) ?? [];
  assert.equal(enDisabledBtns.length, 2, "only the 2 delete buttons should be disabled offline");
  const enAllBtns = enOfflineHtml.match(/<button[^>]*>/g) ?? [];
  assert.equal(enAllBtns.length, 5, "New chat + 2 conversation rows + 2 delete buttons = 5 buttons total");

  const elOfflineHtml = await renderInLang(
    "el",
    React.createElement(ChatHistoryContent, {
      onClose: () => {},
      history,
      conversationId: 1,
      lang: "el",
      onNewChat: () => {},
      onOpenConversation: () => {},
      onRemoveConversation: () => {},
      offline: true,
    }),
  );
  const elOfflineHint = i18n.t("chat.historyDeleteOffline");
  assert.notEqual(elOfflineHint, enOfflineHint, "EL offline delete footer hint must be localized");
  assert.ok(elOfflineHtml.includes(elOfflineHint), "EL offline delete footer hint should render");

  const enOnlineHtml = await renderInLang(
    "en",
    React.createElement(ChatHistoryContent, {
      onClose: () => {},
      history,
      conversationId: 1,
      lang: "en",
      onNewChat: () => {},
      onOpenConversation: () => {},
      onRemoveConversation: () => {},
      offline: false,
    }),
  );
  assert.ok(!enOnlineHtml.includes(enOfflineHint), "offline delete hint should clear online");
  assert.equal(
    (enOnlineHtml.match(/<button[^>]*disabled=""[^>]*>/g) ?? []).length,
    0,
    "delete buttons should re-enable online",
  );
});

test("StatusCard disables playback Fix/Ask and download prompt buttons when offline and re-enables online", async () => {
  const session = {
    title: "Dune: Part Two",
    state: "playing",
    diagnosis: { is_transcoding: true, transcode_speed: 0.7 },
  };
  const downloads = [
    {
      name: "Dune.Part.Two.2024",
      title: "Dune: Part Two",
      progress: 42,
      eta: 300,
      state: "downloading",
      stuck: false,
    },
  ];

  const offlineHtml = await renderInLang(
    "en",
    React.createElement(StatusCard, {
      session,
      downloads,
      offline: true,
      lang: "en",
      onAsk: () => {},
    }),
  );
  assert.equal(
    (offlineHtml.match(/<button[^>]*disabled=""[^>]*>/g) ?? []).length,
    2,
    "both playback Fix/Ask and download prompt buttons must be disabled offline",
  );

  const onlineHtml = await renderInLang(
    "en",
    React.createElement(StatusCard, {
      session,
      downloads,
      offline: false,
      lang: "en",
      onAsk: () => {},
    }),
  );
  assert.equal(
    (onlineHtml.match(/<button[^>]*disabled=""[^>]*>/g) ?? []).length,
    0,
    "StatusCard buttons must re-enable online",
  );
});

test("Chat.tsx, Requests.tsx, and Subtitles.tsx wire offline guards, entry checks, and delete-error thread restoration", () => {
  const chatSrc = fs.readFileSync(new URL("../src/pages/Chat.tsx", import.meta.url), "utf8");
  const reqSrc = fs.readFileSync(new URL("../src/pages/Requests.tsx", import.meta.url), "utf8");
  const subSrc = fs.readFileSync(new URL("../src/pages/Subtitles.tsx", import.meta.url), "utf8");

  // Entry guards in Chat.tsx
  assert.match(
    chatSrc,
    /const loadEarlierMessages = useCallback\(async \(\) => \{\s*if \(loadingEarlierRef\.current \|\| offlineRef\.current\) return;/,
    "loadEarlierMessages must exit early when offlineRef.current is true",
  );
  assert.match(
    chatSrc,
    /const removeConversation = useCallback\(\s*\(id: number\) => \{\s*if \(offlineRef\.current\) return;/,
    "removeConversation must exit early when offlineRef.current is true",
  );
  assert.match(
    chatSrc,
    /const resolveConfirmation = useCallback\(\s*async \([^)]*\) => \{\s*if \(isBusy\(\)\) return;\s*if \(offlineRef\.current\) return;/,
    "resolveConfirmation must guard on offlineRef.current",
  );
  assert.match(
    chatSrc,
    /const checkConfirmationStatus = useCallback\(\s*\([^)]*\) => \{\s*if \(offlineRef\.current\) return;/,
    "checkConfirmationStatus must guard on offlineRef.current",
  );
  assert.match(
    chatSrc,
    /const cancelConfirmation = useCallback\(\s*async \([^)]*\) => \{\s*if \(isBusy\(\)\) return;\s*if \(offlineRef\.current\) return;/,
    "cancelConfirmation must guard on offlineRef.current",
  );

  // Active thread restoration on delete error
  assert.match(
    chatSrc,
    /const handleConversationDeleteError = useCallback\([\s\S]*?restoreDeletedConversation\(pending\);/,
    "handleConversationDeleteError must restore the active thread via restoreDeletedConversation",
  );

  // UI prop wiring in Chat.tsx
  assert.match(chatSrc, /<ChatHistorySidebar[\s\S]*?offline=\{offline\}/);
  assert.match(chatSrc, /<ChatHistoryContent[\s\S]*?offline=\{offline\}/);
  assert.match(chatSrc, /<StatusCard[\s\S]*?offline=\{offline\}/);
  assert.match(chatSrc, /disabled=\{loadingEarlier \|\| offline\}/);
  assert.match(chatSrc, /<MessageBubble[\s\S]*?offline=\{offline\}/);
  assert.match(chatSrc, /<ChatWidgets[\s\S]*?disabled=\{Boolean\(isBusy\) \|\| Boolean\(offline\)\}/);
  assert.match(chatSrc, /<ErrorNotice[\s\S]*?disabled=\{Boolean\(isBusy\) \|\| Boolean\(offline\)\}/);
  assert.match(chatSrc, /<ConfirmationCard[\s\S]*?offline=\{Boolean\(offline\)\}/);

  // Cross-page handoff gating
  assert.match(
    reqSrc,
    /\{showAskAssistant && \(\s*<button\s+type="button"\s+disabled=\{offline\}/,
    "Requests.tsx Ask Assistant button must disable when offline",
  );
  assert.match(
    subSrc,
    /<button\s+type="button"\s+disabled=\{offline\}\s+onClick=\{\(\) => onAskAi\(request\)\}/,
    "Subtitles.tsx Ask AI card button must disable when offline",
  );
  assert.match(
    subSrc,
    /\{activeSheetIsFailure && \(\s*<button\s+type="button"\s+disabled=\{offline\}/,
    "Subtitles.tsx Ask AI sheet button must disable when offline",
  );
});
