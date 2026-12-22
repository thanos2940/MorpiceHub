import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createServer } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FRONTEND_ROOT = path.resolve(__dirname, "..");
const SRC_DIR = path.resolve(__dirname, "../src");

if (!globalThis.document) {
  globalThis.document = { documentElement: { lang: "en" } };
}

const server = await createServer({
  root: FRONTEND_ROOT,
  server: { middlewareMode: true, hmr: false },
  appType: "custom",
  logLevel: "silent",
});

const i18nMod = await server.ssrLoadModule("./src/i18n.ts");
const i18n = i18nMod.default;
const { formatDegradedServices } = await server.ssrLoadModule("./src/pages/Requests.tsx");

test.after(async () => {
  await server.close();
});

test("frontend pages and types propagate degraded state consistently", () => {
  const apiSrc = readFileSync(path.join(SRC_DIR, "api.ts"), "utf8");
  const adminSrc = readFileSync(path.join(SRC_DIR, "pages/Admin.tsx"), "utf8");
  const quotasSrc = readFileSync(path.join(SRC_DIR, "pages/admin/QuotasTab.tsx"), "utf8");
  const streamsSrc = readFileSync(path.join(SRC_DIR, "pages/admin/StreamsTab.tsx"), "utf8");
  const downloadsSrc = readFileSync(path.join(SRC_DIR, "pages/admin/DownloadsTab.tsx"), "utf8");
  const requestsSrc = readFileSync(path.join(SRC_DIR, "pages/Requests.tsx"), "utf8");
  const widgetsSrc = readFileSync(path.join(SRC_DIR, "components/AdminChatWidgets.tsx"), "utf8");

  // API contracts include optional degraded map
  assert.match(apiSrc, /export interface DownloadTelemetry[\s\S]*?degraded\?: Record<string, string>;/);
  assert.match(apiSrc, /export interface AdminQuotasResponse[\s\S]*?degraded\?: Record<string, string>;/);
  assert.match(apiSrc, /kind: "admin_health";[\s\S]*?degraded\?: Record<string, string>;/);

  // Admin shell consolidates Quotas and Downloads degraded banners into NavBar without duplicating them in child tabs
  assert.match(adminSrc, /quotasDegraded/);
  assert.match(adminSrc, /admin\.quotasDegradedBanner/);
  assert.doesNotMatch(quotasSrc, /admin\.quotasDegradedBanner/);

  // Server & Streams maps arrHealth.degraded to an explicit per-service error state and separates !downloads.available / downloads.degraded
  assert.match(streamsSrc, /arrHealth\.degraded\?\.\[key\]/);
  assert.match(streamsSrc, /status\.arrHealthErrorFallback/);
  assert.match(downloadsSrc, /status\.downloadsUnavailable/);
  assert.match(adminSrc, /status\.downloadsPartialWarning/);
  assert.doesNotMatch(downloadsSrc, /status\.downloadsPartialWarning/);

  // Requests page tracks degraded state for /me, /leaving-soon, and /search
  assert.match(requestsSrc, /requestsDegraded/);
  assert.match(requestsSrc, /leavingDegraded/);
  assert.match(requestsSrc, /requests\.degradedWarning/);
  assert.match(requestsSrc, /requests\.leavingDegradedWarning/);
  assert.match(requestsSrc, /setSearchError\(searchDegraded\)/);

  // AdminHealthWidget surfaces degraded state
  assert.match(widgetsSrc, /widget\.degraded/);
  assert.match(widgetsSrc, /hasDegraded/);
});

test("formatDegradedServices hides internal service names for non-admins and preserves them for admins", () => {
  const tEn = i18n.getFixedT("en");
  const tEl = i18n.getFixedT("el");

  const degradedMap = {
    qbittorrent: "connection refused",
    downloads: "timeout",
    radarr: "502",
    sonarr: "503",
    pulsarr: "500",
    plex: "timeout",
    availability: "timeout",
  };

  // Non-admin EN: plain localized labels, deduplicated, no internal tool names
  const nonAdminEn = formatDegradedServices(degradedMap, false, tEn);
  assert.equal(
    nonAdminEn,
    "download queue, movie tracking, TV tracking, request tracking, media library",
  );
  assert.doesNotMatch(nonAdminEn, /qBittorrent|Radarr|Sonarr|Pulsarr|Plex/i);

  // Non-admin EL: plain localized Greek labels, deduplicated
  const nonAdminEl = formatDegradedServices(degradedMap, false, tEl);
  assert.equal(
    nonAdminEl,
    "ουρά λήψεων, παρακολούθηση ταινιών, παρακολούθηση σειρών, παρακολούθηση αιτημάτων, βιβλιοθήκη πολυμέσων",
  );
  assert.doesNotMatch(nonAdminEl, /qBittorrent|Radarr|Sonarr|Pulsarr|Plex/i);

  // Non-admin unknown keys fall back cleanly and deduplicate instead of capitalizing raw keys
  const unknownEn = formatDegradedServices({ custom_indexer: "err", mystery_worker: "err" }, false, tEn);
  assert.equal(unknownEn, "other services");
  const unknownEl = formatDegradedServices({ custom_indexer: "err", mystery_worker: "err" }, false, tEl);
  assert.equal(unknownEl, "άλλες υπηρεσίες");

  // Admin preserves raw internal service names for diagnostics
  const adminEn = formatDegradedServices(
    { radarr: "502", qbittorrent: "down", pulsarr: "500", custom_svc: "err" },
    true,
    tEn,
  );
  assert.equal(adminEn, "Radarr, qBittorrent, Pulsarr, Custom_svc");
});

test("Requests renders EmptyState below degraded warning and in degraded empty Leaving Soon", () => {
  const requestsSrc = readFileSync(path.join(SRC_DIR, "pages/Requests.tsx"), "utf8");

  // Keeps the amber InlineErrorBanner for partial degradation on the main requests list
  assert.match(
    requestsSrc,
    /!loadFailed && hasRequestsDegraded && \(\s*<InlineErrorBanner[\s\S]*?requests\.degradedWarning[\s\S]*?\/>/,
  );

  // Does not suppress EmptyState with a null branch when requests are empty during partial degradation
  assert.doesNotMatch(
    requestsSrc,
    /hasRequestsDegraded\s*&&\s*requests\.length\s*===\s*0\s*\?\s*null\s*:/,
  );

  // Degraded empty Leaving Soon branch renders an amber EmptyState with retry and All tab recovery actions
  assert.match(
    requestsSrc,
    /\)\s*:\s*hasLeavingDegraded\s*\?\s*\(\s*<EmptyState\s+tone="amber"[\s\S]*?<AlertIcon[\s\S]*?requests\.leavingDegradedWarning[\s\S]*?fetchLeavingSoon\(true\)[\s\S]*?selectTab\("all"\)[\s\S]*?\/>/,
  );
  assert.doesNotMatch(
    requestsSrc,
    /\)\s*:\s*hasLeavingDegraded\s*\?\s*\(\s*<InlineErrorBanner/,
  );
});

test("Admin consolidates outage warnings into NavBar banner and hides it on the Integrations tab", () => {
  const adminSrc = readFileSync(path.join(SRC_DIR, "pages/Admin.tsx"), "utf8");
  const quotasSrc = readFileSync(path.join(SRC_DIR, "pages/admin/QuotasTab.tsx"), "utf8");
  const downloadsSrc = readFileSync(path.join(SRC_DIR, "pages/admin/DownloadsTab.tsx"), "utf8");

  assert.match(
    adminSrc,
    /\{adminDegradedBanner\s*&&\s*tab\s*!==\s*"integrations"\s*&&\s*\(\s*<div[\s\S]*?role="status"[\s\S]*?adminDegradedBanner\.message[\s\S]*?onClick=\{handleRetryQuotas\}[\s\S]*?t\("common\.retry"\)[\s\S]*?onClick=\{\(\)\s*=>\s*void handleRefreshDownloads\(\)\}[\s\S]*?t\("requests\.refresh"\)[\s\S]*?onClick=\{\(\)\s*=>\s*selectTab\("integrations"\)\}[\s\S]*?t\("admin\.degradedBannerAction"\)[\s\S]*?<\/div>\s*\)\}/,
  );
  assert.doesNotMatch(
    adminSrc,
    /\{degradedKeys\.length\s*>\s*0\s*&&\s*\(\s*<div[\s\S]*?admin\.degradedBannerTitle/,
  );
  assert.doesNotMatch(
    quotasSrc,
    /admin\.degradedBannerAction|admin\.quotasDegradedBanner/,
    "QuotasTab must not render a duplicate degraded banner or integrations button",
  );
  assert.doesNotMatch(
    downloadsSrc,
    /status\.downloadsPartialWarning/,
    "DownloadsTab must not render a duplicate partial-outage banner",
  );
  assert.match(
    quotasSrc,
    /<h2[^>]*>\s*\{qUser\.username\}\s*<\/h2>\s*\{hasStatusTags && \(\s*<div className="mt-1\.5 flex flex-wrap items-center gap-1\.5">/,
    "QuotasTab must render username on its own top row and all active status tags in one wrapping row below",
  );
});

