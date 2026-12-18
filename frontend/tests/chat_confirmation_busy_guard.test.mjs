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

test("ConfirmationCard disables both Confirm and Cancel and shows localized EN/EL waiting hint when isBusy is true", async () => {
  const confirmation = {
    token: "tok-busy-1",
    kind: "contact_owner",
    state: "pending",
    summary: "Playback stalls on Apple TV",
    sessionCount: 1,
  };

  const enBusyHtml = await renderInLang(
    "en",
    React.createElement(ConfirmationCard, {
      confirmation,
      username: "alex",
      isBusy: true,
      onConfirm: () => {},
      onCancel: () => {},
    }),
  );
  const enWaiting = i18n.t("chat.confirm.waitingForReply");
  assert.ok(enBusyHtml.includes(enWaiting), "EN waiting hint should render while busy");
  assert.match(enBusyHtml, /role="status"/, "waiting hint should expose role=status");
  const enDisabledButtons = enBusyHtml.match(/<button[^>]*disabled=""[^>]*>/g) ?? [];
  assert.equal(enDisabledButtons.length, 2, "both Cancel and Confirm buttons must be disabled when isBusy");

  const elBusyHtml = await renderInLang(
    "el",
    React.createElement(ConfirmationCard, {
      confirmation,
      username: "alex",
      isBusy: true,
      onConfirm: () => {},
      onCancel: () => {},
    }),
  );
  const elWaiting = i18n.t("chat.confirm.waitingForReply");
  assert.notEqual(elWaiting, enWaiting, "EL waiting hint must be localized");
  assert.ok(elBusyHtml.includes(elWaiting), "EL waiting hint should render while busy");
  const elDisabledButtons = elBusyHtml.match(/<button[^>]*disabled=""[^>]*>/g) ?? [];
  assert.equal(elDisabledButtons.length, 2, "both Cancel and Confirm buttons must be disabled in EL when isBusy");

  const enIdleHtml = await renderInLang(
    "en",
    React.createElement(ConfirmationCard, {
      confirmation,
      username: "alex",
      isBusy: false,
      onConfirm: () => {},
      onCancel: () => {},
    }),
  );
  assert.ok(!enIdleHtml.includes(enWaiting), "waiting hint should not render when idle");
  const idleDisabledButtons = enIdleHtml.match(/<button[^>]*disabled=""[^>]*>/g) ?? [];
  assert.equal(idleDisabledButtons.length, 0, "buttons should be enabled when idle");
});

test("Chat.tsx guards resolveConfirmation/cancelConfirmation with isBusy() and passes isBusy to ConfirmationCard and pending MessageRows", () => {
  const source = fs.readFileSync(new URL("../src/pages/ChatThread.tsx", import.meta.url), "utf8");

  assert.match(
    source,
    /const resolveConfirmation = useCallback\(\s*async \([^)]*\) => \{\s*if \(isBusy\(\)\) return;/,
    "resolveConfirmation must guard against clicks while streaming",
  );
  assert.match(
    source,
    /const cancelConfirmation = useCallback\(\s*async \([^)]*\) => \{\s*if \(isBusy\(\)\) return;/,
    "cancelConfirmation must guard against clicks while streaming",
  );
  assert.match(
    source,
    /Boolean\(message\.confirmations\?\.some\(\(c\) => c\.state === "pending"\)\)/,
    "MessageRow must receive isBusy when an earlier message has pending confirmations",
  );
  assert.match(
    source,
    /<ConfirmationCard[\s\S]*?isBusy=\{Boolean\(isBusy\)\}/,
    "ConfirmationCard must receive isBusy from MessageRow",
  );
});
