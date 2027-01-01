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
  const widgetsSrc = readFileSync(path.join(SRC_DIR, "components/chat/AdminStatusWidgets.tsx"), "utf8");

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
  assert.match(
    readFileSync(path.join(SRC_DIR, "pages/requests/LeavingSoonTab.tsx"), "utf8"),
    /requests\.leavingDegradedWarning/,
  );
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

test("Requests gates top banners on rendered items and renders degraded ServiceStatusNotice when empty", () => {
  const requestsSrc = readFileSync(path.join(SRC_DIR, "pages/Requests.tsx"), "utf8");

  // Computes hasRenderedItems across both requests and watchlist/filtered items
  assert.match(
    requestsSrc,
    /const hasRenderedItems = requests\.length > 0 \|\| filteredRequests\.length > 0;/,
  );

  // Gates consolidated loadFailed/maintenance/degraded top banner on hasRenderedItems so watchlist items show it and empty states do not duplicate it
  assert.match(
    requestsSrc,
    /const requestsBanner = resolveStatusBanner\(\{[\s\S]*?hasError: loadFailed,[\s\S]*?errorMessage: t\("requests\.loadFailed"\),[\s\S]*?hasMaintenance: hasRequestsMaintenance,[\s\S]*?hasDegraded: hasRequestsDegraded,/,
  );
  assert.match(
    requestsSrc,
    /\{!offline && hasRenderedItems && requestsBanner && \(\s*<ServiceStatusNotice[\s\S]*?kind=\{requestsBanner\.kind\}[\s\S]*?variant="banner"[\s\S]*?retrying=\{requestsRetrying\}[\s\S]*?fetchMyRequests\(true\)[\s\S]*?\/>\s*\)\}/,
  );

  // Empty-state cascade preserves error > maintenance > degraded > empty precedence
  assert.match(
    requestsSrc,
    /requestsEmptyState === "maintenance" \?\s*\(\s*<ServiceStatusNotice[\s\S]*?kind="maintenance"[\s\S]*?variant="empty"[\s\S]*?\)\s*:\s*!offline && requests\.length === 0 && requestsEmptyState === "degraded" \?\s*\(\s*<ServiceStatusNotice[\s\S]*?kind="degraded"[\s\S]*?variant="empty"[\s\S]*?framed=\{false\}[\s\S]*?title=\{t\("requests\.degradedTitle"\)\}[\s\S]*?requests\.degradedWarning[\s\S]*?onRetry=\{\(\) => void fetchMyRequests\(true\)\}[\s\S]*?\/>/,
  );

  // Localized degraded title exists in both EN and EL
  const tEn = i18n.getFixedT("en");
  const tEl = i18n.getFixedT("el");
  assert.notEqual(tEn("requests.degradedTitle"), "requests.degradedTitle");
  assert.notEqual(tEl("requests.degradedTitle"), "requests.degradedTitle");

  // Degraded empty Leaving Soon branch renders ServiceStatusNotice with retry lockout and All tab recovery actions
  const leavingSoonSrc = readFileSync(path.join(SRC_DIR, "pages/requests/LeavingSoonTab.tsx"), "utf8");
  assert.match(
    leavingSoonSrc,
    /if \(loadFailed \|\| hasDegraded\)\s*\{\s*return \(\s*<ServiceStatusNotice[\s\S]*?kind=\{loadFailed \? "error" : "degraded"\}[\s\S]*?variant="empty"[\s\S]*?framed=\{false\}[\s\S]*?requests\.leavingDegradedTitle[\s\S]*?requests\.leavingDegradedWarning[\s\S]*?onRetry=\{onRetry\}[\s\S]*?retrying=\{retrying\}[\s\S]*?onClick=\{onShowAll\}[\s\S]*?\/>/,
  );
  assert.doesNotMatch(
    leavingSoonSrc,
    /if \([^{]*hasDegraded\)\s*\{\s*return \(\s*<InlineErrorBanner/,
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

test("Requests tracks leavingLoadFailed with error banner, amber EmptyState, and tab visibility", () => {
  const requestsSrc = readFileSync(path.join(SRC_DIR, "pages/Requests.tsx"), "utf8");
  const leavingSrc = readFileSync(path.join(SRC_DIR, "pages/requests/LeavingSoonTab.tsx"), "utf8");

  // Tracks leavingLoadFailed state and sequence ref to guard against stale responses
  assert.match(requestsSrc, /const \[leavingLoadFailed, setLeavingLoadFailed\] = useState\(false\);/);
  assert.match(requestsSrc, /const leavingSeqRef = useRef<number>\(0\);/);

  // Clears leavingLoadFailed when cached /requests/leaving-soon updates
  assert.match(
    requestsSrc,
    /subscribeApiCache<[\s\S]*?>\("\/requests\/leaving-soon",\s*\(data\)\s*=>\s*\{[\s\S]*?setLeavingLoadFailed\(false\);[\s\S]*?setLeavingLoading\(false\);/,
  );

  // fetchLeavingSoon guards stale/aborted responses, clears on success, and sets leavingLoadFailed on error
  assert.match(
    requestsSrc,
    /const fetchLeavingSoon = useCallback\(async \(forceOrSignal\?: boolean \| AbortSignal\) => \{[\s\S]*?const seq = \+\+leavingSeqRef\.current;[\s\S]*?if \(signal\?\.aborted \|\| seq !== leavingSeqRef\.current\) return;[\s\S]*?setLeavingLoadFailed\(false\);[\s\S]*?catch \(err\) \{[\s\S]*?if \(isAbortError\(err\) \|\| seq !== leavingSeqRef\.current\) return;[\s\S]*?setLeavingLoadFailed\(true\);[\s\S]*?finally \{[\s\S]*?if \(!signal\?\.aborted && seq === leavingSeqRef\.current\) setLeavingLoading\(false\);/,
  );

  // The tab passes both states and one retry down to the lazy section
  assert.match(
    requestsSrc,
    /<LazyLeavingSoonTab[\s\S]*?loadFailed=\{leavingLoadFailed\}[\s\S]*?hasDegraded=\{hasLeavingDegraded\}[\s\S]*?onRetry=\{\(\) => void fetchLeavingSoon\(true\)\}/,
  );

  // Cached items show one consolidated banner: a failed load first, then combined/maintenance/degraded
  assert.match(
    leavingSrc,
    /const leavingBanner = !offline\s*\?\s*resolveStatusBanner\(\{[\s\S]*?hasError: loadFailed,[\s\S]*?errorMessage: t\("requests\.leavingLoadFailed"\),/,
  );
  assert.match(
    leavingSrc,
    /\{leavingBanner && \(\s*<ServiceStatusNotice[\s\S]*?kind=\{leavingBanner\.kind\}[\s\S]*?variant="banner"[\s\S]*?retrying=\{retrying\}[\s\S]*?onRetry=\{onRetry\}[\s\S]*?\/>\s*\)\}/,
  );

  // An empty list checks the failed load first and offers Retry (with lockout) and All
  assert.match(
    leavingSrc,
    /if \(loadFailed \|\| hasDegraded\) \{\s*return \(\s*<ServiceStatusNotice[\s\S]*?kind=\{loadFailed \? "error" : "degraded"\}[\s\S]*?variant="empty"[\s\S]*?loadFailed \? t\("requests\.leavingLoadFailed"\) : t\("requests\.leavingDegradedTitle"\)[\s\S]*?loadFailed \? t\("requests\.leavingLoadFailedBlurb"\) : t\("requests\.leavingDegradedWarning"\)[\s\S]*?onRetry=\{onRetry\}[\s\S]*?retrying=\{retrying\}[\s\S]*?onClick=\{onShowAll\}[\s\S]*?t\("requests\.tabs\.all"\)/,
  );

  // Keeps Leaving Soon tab pill visible on activeTab === "leaving" (including cold loads) and tracks leavingLoadFailed in tabs & showFilters
  assert.match(
    requestsSrc,
    /\.\.\.\(activeTab === "leaving" \|\|\s*\(leavingConfigured &&\s*\(leavingItems\.length > 0 \|\|\s*hasLeavingMaintenance \|\|\s*hasLeavingDegraded \|\|\s*leavingLoadFailed\)\)/,
  );
  assert.match(
    requestsSrc,
    /const showFilters =[\s\S]*?\(leavingConfigured &&\s*\(leavingItems\.length > 0 \|\|\s*hasLeavingMaintenance \|\|\s*hasLeavingDegraded \|\|\s*leavingLoadFailed\)\)/,
  );

  // Localized copy exists in both EN and EL
  const tEn = i18n.getFixedT("en");
  const tEl = i18n.getFixedT("el");
  assert.notEqual(tEn("requests.leavingLoadFailed"), "requests.leavingLoadFailed");
  assert.notEqual(tEn("requests.leavingLoadFailedBlurb"), "requests.leavingLoadFailedBlurb");
  assert.notEqual(tEl("requests.leavingLoadFailed"), "requests.leavingLoadFailed");
  assert.notEqual(tEl("requests.leavingLoadFailedBlurb"), "requests.leavingLoadFailedBlurb");
});

test("degraded /status/integrations maps bypass cache and trigger active 10s polling on Admin Integrations tab", () => {
  const apiSrc = readFileSync(path.join(SRC_DIR, "api.ts"), "utf8");
  const adminSrc = readFileSync(path.join(SRC_DIR, "pages/Admin.tsx"), "utf8");

  assert.match(
    apiSrc,
    /"\/status\/integrations":\s*LIVE,/,
    "api.ts must assign LIVE cache policy to /status/integrations",
  );
  assert.match(
    apiSrc,
    /if \(pathname === "\/status\/integrations"\) \{[\s\S]*?entry\.configured !== true \|\| entry\.maintenance === true[\s\S]*?entry\.reachable === false[\s\S]*?state !== "closed"/,
    "isDegradedErrorPayload must inspect per-service reachability and circuit_breaker state for /status/integrations",
  );
  assert.match(
    adminSrc,
    /export function hasUnhealthyIntegration\(/,
    "Admin.tsx must expose hasUnhealthyIntegration for degraded/tripped integration detection",
  );
  assert.match(
    adminSrc,
    /\(tab === "integrations" && hasActiveIntegrationIssue\)/,
    "Admin.tsx must activate 10s live polling on tab === 'integrations' when any active integration is unhealthy or tripped",
  );
});


