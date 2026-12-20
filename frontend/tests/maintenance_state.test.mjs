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
const { ChatWidgets } = await server.ssrLoadModule("./src/components/ChatWidgets.tsx");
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
    React.createElement(ChatWidgets, { widgets: [widget] }),
  );
  assert.match(enHtml, /tag tag-green"><span class="capitalize">plex<\/span><span class="font-normal">· Online<\/span>/);
  assert.match(enHtml, /tag tag-amber"><span class="capitalize">radarr<\/span><span class="font-normal">· Maintenance<\/span>/);
  assert.match(enHtml, /tag tag-red"><span class="capitalize">sonarr<\/span><span class="font-normal">· Unreachable<\/span>/);
  assert.match(enHtml, /tag tag-gray"><span class="capitalize">omnisub<\/span><span class="font-normal">· Not configured<\/span>/);

  const elHtml = await renderInLang(
    "el",
    React.createElement(ChatWidgets, { widgets: [widget] }),
  );
  assert.match(elHtml, /tag tag-amber"><span class="capitalize">radarr<\/span><span class="font-normal">· Σε συντήρηση<\/span>/);
  assert.match(elHtml, /tag tag-red"><span class="capitalize">sonarr<\/span><span class="font-normal">· Μη προσβάσιμη<\/span>/);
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
  assert.match(adminSrc, /!overview\.services\?\.\[key\]\?\.maintenance/);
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
    React.createElement(ChatWidgets, { widgets: [pausedWidget] }),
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
    React.createElement(ChatWidgets, { widgets: [mixedWidget] }),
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
    /\{downloads\?\.maintenance \? \([\s\S]*?role="status"[\s\S]*?status\.downloadsMaintenance[\s\S]*?\) : downloads && !downloads\.available \? \(/,
  );
  assert.match(
    streamsSrc,
    /const telemetryState = sessionsData\?\.maintenance\s*\?\s*"maintenance"\s*:\s*resolveTelemetryState\(serverLoad, streamsUnreachable\)/,
  );
  assert.match(
    streamsSrc,
    /\{sessionsData\?\.maintenance \? \([\s\S]*?<EmptyState[\s\S]*?admin\.ops\.streamsMaintenanceTitle[\s\S]*?admin\.ops\.streamsMaintenanceBlurb[\s\S]*?\) : !sessionsData\?\.available \? \(/,
  );

  for (const lang of ["en", "el"]) {
    const tFixed = i18n.getFixedT(lang);
    assert.ok(tFixed("status.downloadsMaintenance") !== "status.downloadsMaintenance");
    assert.ok(tFixed("admin.ops.streamsMaintenanceTitle") !== "admin.ops.streamsMaintenanceTitle");
    assert.ok(tFixed("admin.ops.streamsMaintenanceBlurb") !== "admin.ops.streamsMaintenanceBlurb");
  }
});

