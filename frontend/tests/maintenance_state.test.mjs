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
const frontendRoot = path.resolve(__dirname, "..");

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
const { AdminChatWidget, preloadAllAdminChatWidgets } = await server.ssrLoadModule("./src/components/AdminChatWidgets.tsx");
await preloadAllAdminChatWidgets();
const {
  filterDegradedForMaintenance,
  isCompositeDegradedKeyInMaintenance,
} = await server.ssrLoadModule("./src/utils/statusMappers.ts");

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

test("AdminHealthWidget renders tag-amber maintenance pill in EN and EL while keeping tag-red for genuine outages", async () => {
  const widget = {
    kind: "admin_health",
    title: "Server health",
    services: {
      plex: { configured: true, reachable: true, maintenance: false },
      radarr: { configured: true, reachable: false, maintenance: true },
      sonarr: { configured: true, reachable: false, maintenance: false },
      omnisub: { configured: false, reachable: false, maintenance: false },
    },
  };

  const enHtml = await renderInLang(
    "en",
    React.createElement(AdminChatWidget, { widget }),
  );
  assert.match(enHtml, /icon-tile tile-red/);
  assert.match(enHtml, /tag tag-wrap flex-wrap gap-y-0 tag-green"><span class="min-w-0 break-words">Plex<\/span><span class="min-w-0 break-words font-normal">· Online<\/span>/);
  assert.match(enHtml, /tag tag-wrap flex-wrap gap-y-0 tag-amber"><span class="min-w-0 break-words">Radarr<\/span><span class="min-w-0 break-words font-normal">· Maintenance<\/span>/);
  assert.match(enHtml, /tag tag-wrap flex-wrap gap-y-0 tag-red"><span class="min-w-0 break-words">Sonarr<\/span><span class="min-w-0 break-words font-normal">· Unreachable<\/span>/);
  assert.match(enHtml, /tag tag-wrap flex-wrap gap-y-0 tag-gray"><span class="min-w-0 break-words">OmniSub<\/span><span class="min-w-0 break-words font-normal">· Not configured<\/span>/);
  assert.match(enHtml, /text-danger">1 configured service is unreachable\.<\/p>/);
  assert.doesNotMatch(enHtml, /All configured services are reachable\./);

  const elHtml = await renderInLang(
    "el",
    React.createElement(AdminChatWidget, { widget }),
  );
  assert.match(elHtml, /icon-tile tile-red/);
  assert.match(elHtml, /tag tag-wrap flex-wrap gap-y-0 tag-amber"><span class="min-w-0 break-words">Radarr<\/span><span class="min-w-0 break-words font-normal">· Σε συντήρηση<\/span>/);
  assert.match(elHtml, /tag tag-wrap flex-wrap gap-y-0 tag-red"><span class="min-w-0 break-words">Sonarr<\/span><span class="min-w-0 break-words font-normal">· Μη προσβάσιμη<\/span>/);
  assert.match(elHtml, /text-danger">1 ρυθμισμένη υπηρεσία δεν είναι προσβάσιμη\.<\/p>/);
  assert.doesNotMatch(elHtml, /Όλες οι ρυθμισμένες υπηρεσίες είναι προσβάσιμες\./);
});

test("AdminHealthWidget derives header tile tone and EN/EL footer summary across maintenance-only, low-disk, all-healthy, and unconfigured-only payloads", async () => {
  // Maintenance-only (plural) -> tile-amber + text-warning maintenance summary
  const maintenanceWidget = {
    kind: "admin_health",
    title: "Server health",
    services: {
      plex: { configured: true, reachable: true, maintenance: false },
      radarr: { configured: true, reachable: false, maintenance: true },
      sonarr: { configured: true, reachable: false, maintenance: true },
    },
  };
  const maintEn = await renderInLang("en", React.createElement(AdminChatWidget, { widget: maintenanceWidget }));
  assert.match(maintEn, /icon-tile tile-amber/);
  assert.match(maintEn, /text-warning">2 services are in maintenance\.<\/p>/);
  assert.doesNotMatch(maintEn, /All configured services are reachable\./);

  const maintEl = await renderInLang("el", React.createElement(AdminChatWidget, { widget: maintenanceWidget }));
  assert.match(maintEl, /icon-tile tile-amber/);
  assert.match(maintEl, /text-warning">2 υπηρεσίες βρίσκονται σε συντήρηση\.<\/p>/);
  assert.doesNotMatch(maintEl, /Όλες οι ρυθμισμένες υπηρεσίες είναι προσβάσιμες\./);

  // Low-disk with all configured services reachable -> tile-red and omits allServicesHealthy
  const lowDiskWidget = {
    kind: "admin_health",
    title: "Server health",
    services: {
      plex: { configured: true, reachable: true, maintenance: false },
    },
    disks: [
      { path: "/data", total_gb: 1000, used_gb: 960, free_gb: 40, low: true },
    ],
  };
  const lowDiskEn = await renderInLang("en", React.createElement(AdminChatWidget, { widget: lowDiskWidget }));
  assert.match(lowDiskEn, /icon-tile tile-red/);
  assert.doesNotMatch(lowDiskEn, /All configured services are reachable\./);
  assert.doesNotMatch(lowDiskEn, /configured service/);

  const lowDiskEl = await renderInLang("el", React.createElement(AdminChatWidget, { widget: lowDiskWidget }));
  assert.match(lowDiskEl, /icon-tile tile-red/);
  assert.doesNotMatch(lowDiskEl, /Όλες οι ρυθμισμένες υπηρεσίες είναι προσβάσιμες\./);

  // All-healthy -> tile-green + allServicesHealthy
  const healthyWidget = {
    kind: "admin_health",
    title: "Server health",
    services: {
      plex: { configured: true, reachable: true, maintenance: false },
      omnisub: { configured: false, reachable: false, maintenance: false },
    },
    disks: [
      { path: "/data", total_gb: 1000, used_gb: 400, free_gb: 600, low: false },
    ],
  };
  const healthyEn = await renderInLang("en", React.createElement(AdminChatWidget, { widget: healthyWidget }));
  assert.match(healthyEn, /icon-tile tile-green/);
  assert.match(healthyEn, /text-positive">All configured services are reachable\.<\/p>/);

  const healthyEl = await renderInLang("el", React.createElement(AdminChatWidget, { widget: healthyWidget }));
  assert.match(healthyEl, /icon-tile tile-green/);
  assert.match(healthyEl, /text-positive">Όλες οι ρυθμισμένες υπηρεσίες είναι προσβάσιμες\.<\/p>/);

  // Unconfigured-only -> tile-green, omits allServicesHealthy, no tile-red or unreachable summary
  const unconfiguredWidget = {
    kind: "admin_health",
    title: "Server health",
    services: {
      omnisub: { configured: false, reachable: false, maintenance: false },
      maintainerr: { configured: false, reachable: false, maintenance: false },
    },
  };
  const unconfEn = await renderInLang("en", React.createElement(AdminChatWidget, { widget: unconfiguredWidget }));
  assert.match(unconfEn, /icon-tile tile-green/);
  assert.doesNotMatch(unconfEn, /icon-tile tile-red/);
  assert.doesNotMatch(unconfEn, /All configured services are reachable\./);
  assert.doesNotMatch(unconfEn, /unreachable\./);

  const unconfEl = await renderInLang("el", React.createElement(AdminChatWidget, { widget: unconfiguredWidget }));
  assert.match(unconfEl, /icon-tile tile-green/);
  assert.doesNotMatch(unconfEl, /icon-tile tile-red/);
  assert.doesNotMatch(unconfEl, /Όλες οι ρυθμισμένες υπηρεσίες είναι προσβάσιμες\./);
  assert.doesNotMatch(unconfEl, /δεν είναι προσβάσιμ/);
});

test("Admin Server & Streams renders tag-amber maintenance pills and localized maintenance status copy", () => {
  const statusSrc = fs.readFileSync(path.join(frontendRoot, "src/pages/admin/StreamsTab.tsx"), "utf8");
  const apiSrc = fs.readFileSync(path.join(frontendRoot, "src/api.ts"), "utf8");
  assert.match(apiSrc, /maintenance\?: boolean/);
  assert.match(statusSrc, /state\.maintenance\s*\?\s*"maintenance"/);
  assert.match(statusSrc, /state\.maintenance\s*\?\s*"tag-amber"/);
  assert.match(statusSrc, /const isMaintenance = telemetryState === "maintenance"/);
  assert.match(statusSrc, /state === "warnings" \|\| state === "maintenance"\s*\n\s*\?\s*"tag-amber"/);
  assert.match(statusSrc, /status\.pillMaintenance/);
  assert.match(statusSrc, /status\.serverMaintenance/);
  assert.match(statusSrc, /status\.maintenanceSub/);
});

test("Admin.tsx excludes paused services from degraded banner and online failure counter", () => {
  const adminSrc = fs.readFileSync(path.join(frontendRoot, "src/pages/Admin.tsx"), "utf8");
  const integrationsSrc = fs.readFileSync(
    path.join(frontendRoot, "src/pages/admin/IntegrationsTab.tsx"),
    "utf8",
  );
  assert.match(adminSrc, /if \(maintenanceMap\[key\]\) return true;/);
  assert.match(adminSrc, /if \(overview\.services\[key\]\?\.maintenance\) return true;/);
  assert.match(integrationsSrc, /const pausedCount = configuredEntries\.filter\(\(\[, s\]\) => Boolean\(s\.maintenance\)\)\.length/);
  assert.match(integrationsSrc, /const activeConfiguredCount = configuredEntries\.length - pausedCount/);
  assert.match(integrationsSrc, /admin\.integrationDiag\.summaryOnlineWithPaused/);
  assert.match(adminSrc, /isCompositeDegradedKeyInMaintenance\(key,\s*overview\.services\)/);
});

test("filterDegradedForMaintenance excludes paused services and paused composite groups while preserving active outages", () => {
  // All configured download & arr services paused; unconfigured sonarr must not count as active.
  const allPausedServices = {
    qbittorrent: { configured: true, reachable: false, maintenance: true },
    radarr: { configured: true, reachable: false, maintenance: true },
    sonarr: { configured: false, reachable: false, maintenance: false },
    tautulli: { configured: true, reachable: true, maintenance: false },
  };
  assert.equal(isCompositeDegradedKeyInMaintenance("downloads", allPausedServices), true);
  assert.equal(isCompositeDegradedKeyInMaintenance("arr_health", allPausedServices), true);
  assert.deepEqual(
    filterDegradedForMaintenance(
      {
        radarr: "paused",
        downloads: "Download telemetry unavailable",
        arr_health: "Arr health unavailable",
      },
      allPausedServices,
    ),
    {},
  );

  // Partial maintenance: radarr paused, sonarr configured and NOT paused -> composite keys & sonarr stay degraded.
  const partialServices = {
    qbittorrent: { configured: true, reachable: false, maintenance: true },
    radarr: { configured: true, reachable: false, maintenance: true },
    sonarr: { configured: true, reachable: false, maintenance: false },
  };
  assert.equal(isCompositeDegradedKeyInMaintenance("downloads", partialServices), false);
  assert.equal(isCompositeDegradedKeyInMaintenance("arr_health", partialServices), false);
  assert.deepEqual(
    filterDegradedForMaintenance(
      {
        radarr: "paused",
        sonarr: "HTTP 502",
        downloads: "Partial failure",
        arr_health: "Sonarr unreachable",
      },
      partialServices,
    ),
    {
      sonarr: "HTTP 502",
      downloads: "Partial failure",
      arr_health: "Sonarr unreachable",
    },
  );

  // When no constituent services are configured, composite keys are not falsely suppressed.
  const noneConfigured = {
    qbittorrent: { configured: false, reachable: false, maintenance: false },
    radarr: { configured: false, reachable: false, maintenance: false },
    sonarr: { configured: false, reachable: false, maintenance: false },
  };
  assert.equal(isCompositeDegradedKeyInMaintenance("downloads", noneConfigured), false);
  assert.equal(isCompositeDegradedKeyInMaintenance("arr_health", noneConfigured), false);
});

test("AdminHealthWidget suppresses degraded alert banner for paused services and paused composite groups", async () => {
  const pausedWidget = {
    kind: "admin_health",
    title: "Server health",
    services: {
      plex: { configured: true, reachable: true, maintenance: false },
      radarr: { configured: true, reachable: false, maintenance: true },
      qbittorrent: { configured: true, reachable: false, maintenance: true },
      sonarr: { configured: false, reachable: false, maintenance: false },
    },
    arr_health: {
      radarr: [],
      sonarr: [],
      degraded: { radarr: "in maintenance" },
    },
    degraded: {
      radarr: "in maintenance",
      downloads: "Download telemetry unavailable",
      arr_health: "Arr health unavailable",
    },
  };

  const pausedHtml = await renderInLang(
    "en",
    React.createElement(AdminChatWidget, { widget: pausedWidget }),
  );
  assert.doesNotMatch(pausedHtml, /role="alert"/);
  assert.doesNotMatch(pausedHtml, /Partial outage/);

  // Genuine outage on non-paused Sonarr alongside paused Radarr still shows alert for Sonarr only.
  const mixedWidget = {
    kind: "admin_health",
    title: "Server health",
    services: {
      plex: { configured: true, reachable: true, maintenance: false },
      radarr: { configured: true, reachable: false, maintenance: true },
      sonarr: { configured: true, reachable: false, maintenance: false },
    },
    arr_health: {
      radarr: [],
      sonarr: [],
      degraded: { radarr: "in maintenance", sonarr: "HTTP 502" },
    },
    degraded: {
      radarr: "in maintenance",
      sonarr: "HTTP 502",
    },
  };

  const mixedHtml = await renderInLang(
    "en",
    React.createElement(AdminChatWidget, { widget: mixedWidget }),
  );
  assert.match(mixedHtml, /role="alert"/);
  assert.match(mixedHtml, /Partial outage: Sonarr/);
  assert.doesNotMatch(mixedHtml, /Partial outage:[^<]*Radarr/);
});

test("Admin Downloads and Streams tabs check maintenance before unavailable with EN and EL copy", () => {
  const downloadsSrc = fs.readFileSync(
    path.join(frontendRoot, "src/pages/admin/DownloadsTab.tsx"),
    "utf8",
  );
  const streamsSrc = fs.readFileSync(
    path.join(frontendRoot, "src/pages/admin/StreamsTab.tsx"),
    "utf8",
  );
  const apiSrc = fs.readFileSync(path.join(frontendRoot, "src/api.ts"), "utf8");

  assert.match(apiSrc, /export interface AdminSessionsResponse[\s\S]*?maintenance\?: boolean;/);
  assert.match(
    downloadsSrc,
    /\{downloads\?\.maintenance \? \([\s\S]*?<ServiceStatusNotice[\s\S]*?kind="maintenance"[\s\S]*?status\.downloadsMaintenanceTitle[\s\S]*?status\.downloadsMaintenance[\s\S]*?\) : downloads && !downloads\.available \? \(/,
  );
  assert.match(
    streamsSrc,
    /const telemetryState = sessionsData\?\.maintenance\s*\?\s*"maintenance"\s*:\s*resolveTelemetryState\(serverLoad, streamsUnreachable\)/,
  );
  assert.match(
    streamsSrc,
    /\{sessionsData\?\.maintenance \? \([\s\S]*?<ServiceStatusNotice[\s\S]*?kind="maintenance"[\s\S]*?variant="empty"[\s\S]*?framed[\s\S]*?admin\.ops\.streamsMaintenanceTitle[\s\S]*?admin\.ops\.streamsMaintenanceBlurb[\s\S]*?onRetry=\{onRetry\}[\s\S]*?retrying=\{retrying\}[\s\S]*?\) : !sessionsData\?\.available \? \([\s\S]*?<ServiceStatusNotice[\s\S]*?kind="degraded"[\s\S]*?variant="empty"[\s\S]*?framed[\s\S]*?status\.unavailable[\s\S]*?admin\.ops\.streamsUnavailableBlurb[\s\S]*?onRetry=\{onRetry\}[\s\S]*?retrying=\{retrying\}/,
  );

  for (const lang of ["en", "el"]) {
    const tFixed = i18n.getFixedT(lang);
    assert.ok(tFixed("status.downloadsMaintenance") !== "status.downloadsMaintenance");
    assert.ok(tFixed("admin.ops.streamsMaintenanceTitle") !== "admin.ops.streamsMaintenanceTitle");
    assert.ok(tFixed("admin.ops.streamsMaintenanceBlurb") !== "admin.ops.streamsMaintenanceBlurb");
  }
});

test("Admin Quotas tab tracks maintenance flag and renders ServiceStatusNotice in EN and EL", () => {
  const adminSrc = fs.readFileSync(path.join(frontendRoot, "src/pages/Admin.tsx"), "utf8");
  const apiSrc = fs.readFileSync(path.join(frontendRoot, "src/api.ts"), "utf8");

  assert.equal(
    fs.existsSync(path.join(frontendRoot, "src/pages/admin/AdminMaintenanceState.tsx")),
    false,
    "AdminMaintenanceState.tsx must be removed once consolidated onto ServiceStatusNotice",
  );
  assert.match(apiSrc, /export interface AdminQuotasResponse[\s\S]*?maintenance\?: boolean;/);
  assert.match(
    adminSrc,
    /const \[quotasMaintenance, setQuotasMaintenance\] = useState\(\s*\(\) => Boolean\(initialCache\.quotas\?\.maintenance\),?\s*\);/,
  );
  assert.match(adminSrc, /setQuotasMaintenance\(Boolean\(q\.maintenance\)\);/);
  assert.match(adminSrc, /quotasMaintenance=\{quotasMaintenance\}/);
  const quotasTabSrc = fs.readFileSync(path.join(frontendRoot, "src/pages/admin/QuotasTab.tsx"), "utf8");
  assert.match(
    quotasTabSrc,
    /\) : quotasMaintenance \? \([\s\S]*?<ServiceStatusNotice[\s\S]*?kind="maintenance"[\s\S]*?variant="empty"[\s\S]*?framed[\s\S]*?admin\.ops\.quotasMaintenanceTitle[\s\S]*?admin\.ops\.quotasMaintenanceBlurb[\s\S]*?onRetry=\{onRetry\}[\s\S]*?retrying=\{retrying\}[\s\S]*?\) : quotas\.length === 0 \? \(/,
  );

  for (const lang of ["en", "el"]) {
    const tFixed = i18n.getFixedT(lang);
    assert.ok(tFixed("admin.ops.quotasMaintenanceTitle") !== "admin.ops.quotasMaintenanceTitle");
    assert.ok(tFixed("admin.ops.quotasMaintenanceBlurb") !== "admin.ops.quotasMaintenanceBlurb");
  }
});

test("Every Pulsarr-backed admin tab in INTEGRATION_DEPENDENT_TABS tracks and renders ServiceStatusNotice maintenance state in EN and EL", () => {
  const adminSrc = fs.readFileSync(path.join(frontendRoot, "src/pages/Admin.tsx"), "utf8");
  const apiSrc = fs.readFileSync(path.join(frontendRoot, "src/api.ts"), "utf8");
  const noticeSrc = fs.readFileSync(
    path.join(frontendRoot, "src/components/ServiceStatusNotice.tsx"),
    "utf8",
  );

  assert.match(
    noticeSrc,
    /<EmptyState[\s\S]*?framed=\{framed\}[\s\S]*?tone="amber"[\s\S]*?icon=\{<StatusIcon/,
    "ServiceStatusNotice must render a framed amber EmptyState with WrenchIcon for maintenance",
  );
  assert.match(noticeSrc, /const StatusIcon = isMaintenance \? WrenchIcon : AlertIcon;/);

  const depsMatch = adminSrc.match(
    /const INTEGRATION_DEPENDENT_TABS:[\s\S]*?pulsarr:\s*\[([^\]]+)\]/,
  );
  assert.ok(depsMatch, "INTEGRATION_DEPENDENT_TABS.pulsarr must be declared in Admin.tsx");
  const pulsarrTabs = Array.from(depsMatch[1].matchAll(/"([^"]+)"/g), (m) => m[1]);
  assert.ok(pulsarrTabs.length >= 2, "Expected at least approvals and quotas under pulsarr");
  assert.ok(pulsarrTabs.includes("approvals"));
  assert.ok(pulsarrTabs.includes("quotas"));

  for (const tab of pulsarrTabs) {
    const pascal = tab.charAt(0).toUpperCase() + tab.slice(1);
    const titleKey = `admin.ops.${tab}MaintenanceTitle`;
    const blurbKey = `admin.ops.${tab}MaintenanceBlurb`;

    assert.match(
      apiSrc,
      new RegExp(`export interface Admin${pascal}Response[\\s\\S]*?maintenance\\?: boolean;`),
      `Admin${pascal}Response in api.ts must declare maintenance?: boolean`,
    );
    assert.match(
      adminSrc,
      new RegExp(
        `const \\[${tab}Maintenance, set${pascal}Maintenance\\] = useState\\(\\s*\\(\\) => Boolean\\(initialCache\\.${tab}\\?\\.maintenance\\),?\\s*\\);`,
      ),
      `Admin.tsx must initialize ${tab}Maintenance from initialCache.${tab}?.maintenance`,
    );
    assert.match(
      adminSrc,
      new RegExp(`set${pascal}Maintenance\\(Boolean\\([a-zA-Z0-9_]+\\.maintenance\\)\\);`),
      `Admin.tsx loadTab must update ${tab}Maintenance from API response`,
    );
    assert.match(
      adminSrc,
      new RegExp(`${tab}Maintenance=\\{${tab}Maintenance\\}`),
      `Admin.tsx must pass ${tab}Maintenance to ${pascal}Tab`,
    );

    const tabSrc = fs.readFileSync(
      path.join(frontendRoot, `src/pages/admin/${pascal}Tab.tsx`),
      "utf8",
    );
    assert.match(
      tabSrc,
      new RegExp(`${tab}Maintenance\\?: boolean;`),
      `${pascal}Tab.tsx must accept ${tab}Maintenance?: boolean`,
    );
    assert.match(
      tabSrc,
      new RegExp(
        `!${tab}Configured \\?[\\s\\S]*?\\) : ${tab}Maintenance \\? \\([\\s\\S]*?<ServiceStatusNotice[\\s\\S]*?kind="maintenance"[\\s\\S]*?variant="empty"[\\s\\S]*?framed[\\s\\S]*?${titleKey.replace(/\./g, "\\.")}[\\s\\S]*?${blurbKey.replace(/\./g, "\\.")}[\\s\\S]*?onRetry=\\{onRetry\\}[\\s\\S]*?retrying=\\{retrying\\}[\\s\\S]*?\\) : ${tab}\\.length === 0 \\? \\(`,
      ),
      `${pascal}Tab.tsx must render ServiceStatusNotice after !${tab}Configured and before ${tab}.length === 0`,
    );

    for (const lang of ["en", "el"]) {
      const tFixed = i18n.getFixedT(lang);
      const titleVal = tFixed(titleKey);
      const blurbVal = tFixed(blurbKey);
      assert.ok(titleVal && titleVal !== titleKey, `Missing ${lang} translation for ${titleKey}`);
      assert.ok(blurbVal && blurbVal !== blurbKey, `Missing ${lang} translation for ${blurbKey}`);
    }
  }
});

test("Requests separates search maintenance notice and cancel maintenance info toast from failures in EN and EL", () => {
  const requestsSrc = fs.readFileSync(path.join(frontendRoot, "src/pages/Requests.tsx"), "utf8");
  const discoverSrc = fs.readFileSync(path.join(frontendRoot, "src/pages/requests/DiscoverSearchSection.tsx"), "utf8");
  const apiSrc = fs.readFileSync(path.join(frontendRoot, "src/api.ts"), "utf8");

  assert.match(apiSrc, /searchMedia:[\s\S]*?maintenance\?: string\[\];/);
  assert.match(apiSrc, /cancelRequest:[\s\S]*?maintenance_services\?: string\[\];/);

  assert.match(requestsSrc, /const \[searchMaintenance, setSearchMaintenance\] = useState\(false\);/);
  assert.match(requestsSrc, /setSearchMaintenance\(searchInMaintenance\);/);
  assert.match(requestsSrc, /searchMaintenance=\{searchMaintenance\}/);
  assert.match(
    discoverSrc,
    /searchMaintenance && !searchError \? \([\s\S]*?<ServiceStatusNotice[\s\S]*?kind="maintenance"[\s\S]*?requests\.searchMaintenanceTitle[\s\S]*?requests\.searchMaintenanceBlurb[\s\S]*?onRetry=\{onRetrySearch\}[\s\S]*?onClearSearch[\s\S]*?\) : searchError \? \(/,
  );
  assert.match(
    requestsSrc,
    /else if \(res\.maintenance_services && res\.maintenance_services\.length > 0\) \{[\s\S]*?type: "info"[\s\S]*?requests\.cancelMaintenanceTitle[\s\S]*?requests\.cancelMaintenanceNote/,
  );

  for (const lang of ["en", "el"]) {
    const tFixed = i18n.getFixedT(lang);
    for (const key of [
      "requests.searchMaintenanceTitle",
      "requests.searchMaintenanceBlurb",
      "requests.cancelMaintenanceTitle",
      "requests.cancelMaintenanceNote",
    ]) {
      assert.ok(tFixed(key) !== key, `Missing ${lang} translation for ${key}`);
    }
  }
});


