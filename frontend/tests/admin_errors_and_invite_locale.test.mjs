import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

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
const chatMod = await server.ssrLoadModule("./src/pages/Chat.tsx");
const i18n = i18nMod.default;
const { ApiError, NetworkError } = apiMod;
const { resolveAdminErrorMessage } = adminMod;
const { resolveConfirmationErrorText, resolveConfirmationCaughtError } = chatMod;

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

test("resolveConfirmationCaughtError translates ApiError.errorCode and never returns raw err.detail in Greek or English", async () => {
  await i18n.changeLanguage("el");
  const tEl = i18n.t.bind(i18n);

  const knownErr = new ApiError(400, "qBittorrent is not configured.", "qbittorrent_not_configured");
  const elKnown = resolveConfirmationCaughtError(knownErr, tEl);
  assert.match(elKnown, /[\u0370-\u03FF]/, "Expected Greek translation for known errorCode");
  assert.notEqual(elKnown, "qBittorrent is not configured.");

  const unknownCodeErr = new ApiError(500, "Raw English server failure", "unknown_future_code");
  const elUnknown = resolveConfirmationCaughtError(unknownCodeErr, tEl);
  assert.equal(elUnknown, tEl("common.error"));
  assert.notEqual(elUnknown, "Raw English server failure");

  const unauthErr = new ApiError(401, "Not signed in");
  const elUnauth = resolveConfirmationCaughtError(unauthErr, tEl);
  assert.equal(elUnauth, tEl("common.error"));
  assert.notEqual(elUnauth, "Not signed in");

  const gatewayErr = new ApiError(502, "Bad Gateway");
  const elGateway = resolveConfirmationCaughtError(gatewayErr, tEl);
  assert.equal(elGateway, tEl("common.error"));
  assert.notEqual(elGateway, "Bad Gateway");

  const plainErr = new Error("Raw English error message");
  assert.equal(resolveConfirmationCaughtError(plainErr, tEl), tEl("common.error"));

  await i18n.changeLanguage("en");
  const tEn = i18n.t.bind(i18n);

  const enKnown = resolveConfirmationCaughtError(
    new ApiError(403, "Raw English error", "admin_required"),
    tEn,
  );
  assert.equal(enKnown, "Admin access is required for this action.");

  const enUnknown = resolveConfirmationCaughtError(unknownCodeErr, tEn);
  assert.equal(enUnknown, tEn("common.error"));
  assert.notEqual(enUnknown, "Raw English server failure");

  const enUnauth = resolveConfirmationCaughtError(unauthErr, tEn);
  assert.equal(enUnauth, tEn("common.error"));
  assert.notEqual(enUnauth, "Not signed in");

  assert.equal(resolveConfirmationCaughtError(plainErr, tEn), tEn("common.error"));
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
