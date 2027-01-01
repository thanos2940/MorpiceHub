import assert from "node:assert/strict";
import test from "node:test";

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createServer } from "vite";

const server = await createServer({
  server: { middlewareMode: true },
  appType: "custom",
  logLevel: "silent",
});

if (!globalThis.window) {
  globalThis.window = globalThis;
}
if (!globalThis.localStorage) {
  const store = new Map();
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
    clear: () => store.clear(),
  };
}

const i18nMod = await server.ssrLoadModule("./src/i18n.ts");
const i18n = i18nMod.default;
const { buildAutoSearchSuccessToast } = await server.ssrLoadModule("./src/pages/Requests.tsx");
const { Toast } = await server.ssrLoadModule("./src/components/Toast.tsx");

test.after(() => server.close());

function makeResolveApiMessage() {
  return (messageKey, fallbackKey, fallbackDefault, rawMessage) => {
    if (messageKey && i18n.exists(messageKey)) {
      return i18n.t(messageKey, { defaultValue: fallbackDefault });
    }
    if (fallbackKey && i18n.exists(fallbackKey)) {
      return i18n.t(fallbackKey, { defaultValue: fallbackDefault });
    }
    if (fallbackDefault) {
      return fallbackDefault;
    }
    return rawMessage || "";
  };
}

function renderToast(toastData, { showDiagnostics = false } = {}) {
  return renderToStaticMarkup(
    React.createElement(
      I18nextProvider,
      { i18n },
      React.createElement(Toast, {
        toast: toastData,
        onDismiss: () => {},
        showDiagnostics,
      }),
    ),
  );
}

test("non-admin monitor warning toast renders localized EN and EL warning_code copy without warning or diagnostic", async () => {
  const nonAdminRes = {
    ok: true,
    status: "success",
    reason_code: "search_dispatched",
    message_key: "requests.reasons.search_dispatched",
    action: "searched_existing",
    already_existed: true,
    search_initiated: true,
    command_sent: true,
    command_name: "MoviesSearch",
    monitored: false,
    message: "Movie auto-search dispatched.",
    warning_code: "monitored_state_update_failed",
  };

  // English
  await i18n.changeLanguage("en");
  const enToast = buildAutoSearchSuccessToast({
    id: "toast-en-1",
    res: nonAdminRes,
    mediaType: "movie",
    t: i18n.t.bind(i18n),
    i18n,
    resolveApiMessage: makeResolveApiMessage(),
  });
  assert.equal(enToast.type, "warning");
  assert.equal(enToast.title, i18n.t("requests.kickstartMonitorWarningTitle"));
  assert.equal(enToast.diagnostic, undefined);
  assert.ok(enToast.message.includes("Search command dispatched."));
  assert.ok(enToast.message.includes("Could not update the monitored state."));

  const enHtml = renderToast(enToast, { showDiagnostics: false });
  assert.ok(enHtml.includes("Search Sent · Monitor Warning"));
  assert.ok(enHtml.includes("Could not update the monitored state."));
  assert.ok(!enHtml.includes(i18n.t("requests.diagnosticLabel")));

  // Greek
  await i18n.changeLanguage("el");
  const elToast = buildAutoSearchSuccessToast({
    id: "toast-el-1",
    res: nonAdminRes,
    mediaType: "movie",
    t: i18n.t.bind(i18n),
    i18n,
    resolveApiMessage: makeResolveApiMessage(),
  });
  assert.equal(elToast.type, "warning");
  assert.equal(elToast.title, i18n.t("requests.kickstartMonitorWarningTitle"));
  assert.equal(elToast.diagnostic, undefined);
  assert.ok(elToast.message.includes("Στάλθηκε εντολή αναζήτησης."));
  assert.ok(elToast.message.includes("Δεν ήταν δυνατή η ενημέρωση της κατάστασης παρακολούθησης."));

  const elHtml = renderToast(elToast, { showDiagnostics: false });
  assert.ok(elHtml.includes("Στάλθηκε · Προειδοποίηση παρακολούθησης"));
  assert.ok(elHtml.includes("Δεν ήταν δυνατή η ενημέρωση της κατάστασης παρακολούθησης."));
  assert.ok(!elHtml.includes(i18n.t("requests.diagnosticLabel")));
});

test("unknown future warning_code falls back to localized generic settings warning in EN and EL", async () => {
  const unknownWarningRes = {
    ok: true,
    status: "success",
    reason_code: "search_dispatched",
    message_key: "requests.reasons.search_dispatched",
    action: "searched_existing",
    already_existed: true,
    search_initiated: true,
    command_sent: true,
    command_name: "MoviesSearch",
    monitored: true,
    message: "Movie auto-search dispatched.",
    warning_code: "future_unknown_warning_code",
  };

  await i18n.changeLanguage("en");
  const enToast = buildAutoSearchSuccessToast({
    id: "toast-en-generic",
    res: unknownWarningRes,
    mediaType: "movie",
    t: i18n.t.bind(i18n),
    i18n,
    resolveApiMessage: makeResolveApiMessage(),
  });
  assert.equal(enToast.type, "warning");
  assert.ok(enToast.message.includes("Some library settings could not be updated automatically."));
  assert.equal(enToast.diagnostic, undefined);

  await i18n.changeLanguage("el");
  const elToast = buildAutoSearchSuccessToast({
    id: "toast-el-generic",
    res: unknownWarningRes,
    mediaType: "movie",
    t: i18n.t.bind(i18n),
    i18n,
    resolveApiMessage: makeResolveApiMessage(),
  });
  assert.equal(elToast.type, "warning");
  assert.ok(elToast.message.includes("Ορισμένες ρυθμίσεις δεν μπόρεσαν να ενημερωθούν αυτόματα."));
  assert.equal(elToast.diagnostic, undefined);
});

test("admin monitor warning toast renders both localized warning_code text and diagnostics panel", async () => {
  const adminRes = {
    ok: true,
    status: "success",
    reason_code: "search_dispatched",
    message_key: "requests.reasons.search_dispatched",
    action: "searched_existing",
    already_existed: true,
    search_initiated: true,
    command_sent: true,
    command_name: "MoviesSearch",
    monitored: false,
    message: "Initiated search for 'Inception'. Warning: Failed to update monitored state: HTTP 400",
    warning_code: "monitored_state_update_failed",
    warning: "Failed to update monitored state: HTTP 400",
    diagnostic: "HTTP 400 Bad monitor payload",
  };

  await i18n.changeLanguage("en");
  const adminToast = buildAutoSearchSuccessToast({
    id: "toast-admin-1",
    res: adminRes,
    mediaType: "movie",
    t: i18n.t.bind(i18n),
    i18n,
    resolveApiMessage: makeResolveApiMessage(),
  });
  assert.equal(adminToast.type, "warning");
  assert.ok(adminToast.message.includes("Could not update the monitored state."));
  assert.ok(!adminToast.message.includes("HTTP 400"));
  assert.equal(adminToast.diagnostic, "HTTP 400 Bad monitor payload");

  const adminHtml = renderToast(adminToast, { showDiagnostics: true });
  assert.ok(adminHtml.includes("Could not update the monitored state."));
  assert.ok(adminHtml.includes(i18n.t("requests.diagnosticLabel")));
  assert.ok(adminHtml.includes("HTTP 400 Bad monitor payload"));
});
