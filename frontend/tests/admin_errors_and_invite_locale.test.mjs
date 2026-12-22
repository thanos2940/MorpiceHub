import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { StaticRouter } from "react-router-dom/server.js";
import { createServer } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FRONTEND_ROOT = path.resolve(__dirname, "..");

if (!globalThis.document) {
  globalThis.document = { documentElement: { lang: "en" } };
}
if (!globalThis.window) {
  globalThis.window = {
    location: { pathname: "/", origin: "http://localhost" },
    addEventListener() {},
    removeEventListener() {},
  };
}

const server = await createServer({
  server: { middlewareMode: true },
  appType: "custom",
  logLevel: "silent",
});
const i18nMod = await server.ssrLoadModule("./src/i18n.ts");
const apiMod = await server.ssrLoadModule("./src/api.ts");
const adminMod = await server.ssrLoadModule("./src/pages/Admin.tsx");
const streamsTabMod = await server.ssrLoadModule("./src/pages/admin/StreamsTab.tsx");
const chatMod = await server.ssrLoadModule("./src/pages/Chat.tsx");
const i18n = i18nMod.default;
const { ApiError, NetworkError } = apiMod;
const { resolveAdminErrorMessage } = adminMod;
const StreamsTab = streamsTabMod.default;
const { resolveConfirmationErrorText } = chatMod;

test.after(() => server.close());

test("resolveAdminErrorMessage translates ApiError.errorCode in Greek and English and never returns raw err.detail", async () => {
  await i18n.changeLanguage("el");
  const tEl = i18n.t.bind(i18n);

  const knownErr = new ApiError(404, "Escalation not found", "escalation_not_found");
  const elKnown = resolveAdminErrorMessage(knownErr, tEl, tEl("admin.loadError"));
  assert.match(elKnown, /[\u0370-\u03FF]/, "Expected Greek translation for known errorCode");
  assert.notEqual(elKnown, "Escalation not found");

  const unknownCodeErr = new ApiError(500, "Raw English server failure", "nonexistent_code_xyz");
  const elUnknown = resolveAdminErrorMessage(unknownCodeErr, tEl, tEl("admin.loadError"));
  assert.equal(elUnknown, tEl("admin.loadError"));
  assert.notEqual(elUnknown, "Raw English server failure");

  const noCodeErr = new ApiError(502, "Raw English upstream failure");
  assert.equal(resolveAdminErrorMessage(noCodeErr, tEl, tEl("admin.invite.errorGeneric")), tEl("admin.invite.errorGeneric"));

  const plainErr = new Error("Raw English error message");
  assert.equal(resolveAdminErrorMessage(plainErr, tEl, tEl("admin.loadError")), tEl("admin.loadError"));

  const netErr = new NetworkError();
  assert.equal(resolveAdminErrorMessage(netErr, tEl, tEl("admin.loadError")), tEl("common.offline"));

  await i18n.changeLanguage("en");
  const tEn = i18n.t.bind(i18n);
  const enKnown = resolveAdminErrorMessage(knownErr, tEn, tEn("admin.loadError"));
  assert.equal(enKnown, "That escalation report could not be found.");
});

test("resolveConfirmationErrorText translates structured error_code in Greek and English with common.error fallback", async () => {
  await i18n.changeLanguage("el");
  const tEl = i18n.t.bind(i18n);

  const elTranslated = resolveConfirmationErrorText(
    { error_code: "qbittorrent_not_configured", message: "qBittorrent is not configured." },
    tEl,
  );
  assert.match(elTranslated, /[\u0370-\u03FF]/);
  assert.notEqual(elTranslated, "qBittorrent is not configured.");

  const elFallback = resolveConfirmationErrorText(
    { error_code: "unknown_future_code", message: "Raw English error" },
    tEl,
  );
  assert.equal(elFallback, tEl("common.error"));

  await i18n.changeLanguage("en");
  const tEn = i18n.t.bind(i18n);
  const enTranslated = resolveConfirmationErrorText(
    { error_code: "admin_required", message: "Raw English error" },
    tEn,
  );
  assert.equal(enTranslated, "Admin access is required for this action.");

  const legacyLocalized = resolveConfirmationErrorText(
    { message: "That confirmation has expired. Please ask again." },
    tEn,
  );
  assert.equal(legacyLocalized, "That confirmation has expired. Please ask again.");
});

test("Chat.tsx has zero raw err.detail references", () => {
  const chatSrc = fs.readFileSync(path.join(FRONTEND_ROOT, "src/pages/Chat.tsx"), "utf8");
  assert.doesNotMatch(chatSrc, /err\.detail/, "Chat.tsx must not surface raw err.detail");
});

test("Admin.tsx has zero raw err.detail overrides and sends locale in inviteUser", () => {
  const adminSrc = fs.readFileSync(path.join(FRONTEND_ROOT, "src/pages/Admin.tsx"), "utf8");
  const usersSrc = fs.readFileSync(path.join(FRONTEND_ROOT, "src/pages/admin/UsersTab.tsx"), "utf8");
  assert.doesNotMatch(adminSrc, /err\.detail/, "Admin.tsx must not surface raw err.detail");
  assert.doesNotMatch(usersSrc, /err\.detail/, "UsersTab.tsx must not surface raw err.detail");
  assert.match(usersSrc, /locale:\s*inviteLocale/, "submitInvite must pass locale to api.inviteUser");
});

test("admin.invite.subtitle reflects bilingual welcome emails and locale keys exist in en & el", async () => {
  await i18n.changeLanguage("en");
  const enSubtitle = i18n.t("admin.invite.subtitle");
  assert.doesNotMatch(enSubtitle, /the Greek welcome guide/i);
  assert.ok(i18n.exists("admin.invite.localeLabel", { lng: "en" }));
  assert.ok(i18n.exists("admin.invite.localeOption.el", { lng: "en" }));
  assert.ok(i18n.exists("admin.invite.localeOption.en", { lng: "en" }));

  assert.ok(i18n.exists("admin.invite.localeLabel", { lng: "el" }));
  assert.ok(i18n.exists("admin.invite.localeOption.el", { lng: "el" }));
  assert.ok(i18n.exists("admin.invite.localeOption.en", { lng: "el" }));
});

test("handleResetBreaker routes probe failures through resolveProbeError and errors through resolveAdminError with diagnostic", () => {
  const integrationsSrc = fs.readFileSync(
    path.join(FRONTEND_ROOT, "src/pages/admin/IntegrationsTab.tsx"),
    "utf8",
  );
  const handlerMatch = integrationsSrc.match(
    /const handleResetBreaker = async \(service: string\) => \{([\s\S]*?)^\s*\};/m,
  );
  assert.ok(handlerMatch, "handleResetBreaker must exist in IntegrationsTab.tsx");
  const body = handlerMatch[1];

  assert.match(
    body,
    /const probeErr = resolveProbeError\(res\.status,\s*t\);/,
    "handleResetBreaker must pass res.status through resolveProbeError(res.status, t)",
  );
  assert.match(
    body,
    /message:\s*probeErr\.message,\s*diagnostic:\s*probeErr\.diagnostic/,
    "handleResetBreaker probe failure toast must pass localized message and diagnostic",
  );
  assert.doesNotMatch(
    body,
    /res\.status\.error/,
    "handleResetBreaker must not display raw res.status.error directly",
  );
  assert.match(
    body,
    /const resolved = resolveAdminError\(err,\s*t,\s*t\("admin\.loadError"\)\);/,
    "handleResetBreaker catch block must use resolveAdminError",
  );
  assert.match(
    body,
    /message:\s*resolved\.message,\s*diagnostic:\s*resolved\.diagnostic/,
    "handleResetBreaker catch toast must include resolved diagnostic metadata",
  );
  assert.doesNotMatch(
    body,
    /resolveAdminErrorMessage\(/,
    "handleResetBreaker must not call resolveAdminErrorMessage",
  );
});

test("StreamsTab always renders localized status.arrHealthErrorFallback ahead of secondary monospace err.errorDetail", async () => {
  const streamsSrc = fs.readFileSync(
    path.join(FRONTEND_ROOT, "src/pages/admin/StreamsTab.tsx"),
    "utf8",
  );

  assert.doesNotMatch(
    streamsSrc,
    /err\.errorDetail\s*\|\|\s*t\("status\.arrHealthErrorFallback"\)/,
    "StreamsTab.tsx must never render raw err.errorDetail ahead of localized status.arrHealthErrorFallback",
  );
  assert.match(
    streamsSrc,
    /\{t\("status\.arrHealthErrorFallback"\)\}[\s\S]*?\{err\.errorDetail\s*&&\s*\(\s*<p[^>]*font-mono text-caption text-label-2[^>]*>\s*\{err\.errorDetail\}\s*<\/p>\s*\)\}/,
    "StreamsTab.tsx must render status.arrHealthErrorFallback as primary copy above secondary monospace err.errorDetail",
  );

  await i18n.changeLanguage("el");
  try {
    const html = renderToStaticMarkup(
      React.createElement(
        StaticRouter,
        { location: "/admin" },
        React.createElement(StreamsTab, {
          overview: {
            services: {
              radarr: { configured: true, reachable: false },
              sonarr: { configured: true, reachable: false },
            },
            disks: [],
            arr_health: {
              radarr: [],
              sonarr: [],
              degraded: {
                radarr: "Connection refused by upstream",
                sonarr: "   ",
              },
            },
          },
          sessionsData: null,
          hasStreamsError: false,
          retrying: false,
          onRetry: () => {},
        }),
      ),
    );

    const greekFallback = i18n.t("status.arrHealthErrorFallback");
    assert.match(greekFallback, /[\u0370-\u03FF]/);

    const fallbackIdx = html.indexOf(greekFallback);
    const detailIdx = html.indexOf("Connection refused by upstream");
    assert.ok(fallbackIdx !== -1, "Expected Greek arrHealthErrorFallback in rendered HTML");
    assert.ok(detailIdx !== -1, "Expected secondary monospace errorDetail in rendered HTML");
    assert.ok(
      fallbackIdx < detailIdx,
      "Localized arrHealthErrorFallback must appear before raw errorDetail",
    );

    // Count secondary diagnostic monospace paragraphs: only Radarr has non-empty detail, Sonarr's whitespace-only detail is omitted
    const diagMatches = html.match(/font-mono text-caption text-label-2/g) ?? [];
    assert.equal(
      diagMatches.length,
      1,
      "Expected secondary monospace diagnostic line only for non-empty errorDetail (whitespace-only omitted)",
    );
  } finally {
    await i18n.changeLanguage("en");
  }
});
