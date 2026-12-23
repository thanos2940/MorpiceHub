import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createServer } from "vite";

const testsDir = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(testsDir, "..");

if (!globalThis.document) {
  globalThis.document = { documentElement: { lang: "el" } };
}

const server = await createServer({
  root: frontendRoot,
  server: { middlewareMode: true, hmr: false },
  appType: "custom",
  logLevel: "silent",
});

const i18nMod = await server.ssrLoadModule("./src/i18n.ts");
const i18n = i18nMod.default;
const { ApiError, NetworkError } = await server.ssrLoadModule("./src/api.ts");
const {
  formatMutationTitle,
  resolveAdminError,
  resolveProbeError,
} = await server.ssrLoadModule("./src/utils/adminLocalization.ts");
const { DeviceFramePlaceholder } = await server.ssrLoadModule("./src/pages/guides/InteractiveGuideViewer.tsx");
const { MockupFallback } = await server.ssrLoadModule("./src/components/PlexMockups.tsx");
const { getAdminDownloadDisplay } = await server.ssrLoadModule("./src/pages/admin/downloadDisplay.ts");

test.after(async () => {
  await server.close();
});

test("resolveAdminError localizes NetworkError and ApiError.errorCode in Greek and isolates raw detail in diagnostic", () => {
  const tEl = i18n.getFixedT("el");
  const tEn = i18n.getFixedT("en");

  // NetworkError -> localized offline copy, no raw diagnostic leak
  const netEl = resolveAdminError(new NetworkError(), tEl, tEl("admin.loadError"));
  assert.equal(netEl.message, tEl("common.offline"));
  assert.equal(netEl.diagnostic, undefined);

  // ApiError with known errorCode -> localized primary message, raw detail moved to diagnostic
  const apiErr = new ApiError(404, "Escalation not found", "escalation_not_found");
  const resEl = resolveAdminError(apiErr, tEl, tEl("admin.escalationUpdateFailed"));
  assert.equal(resEl.message, tEl("admin.errors.escalation_not_found"));
  assert.ok(!resEl.message.includes("Escalation not found"));
  assert.deepEqual(resEl.diagnostic, {
    code: "escalation_not_found",
    detail: "Escalation not found",
  });

  const resEn = resolveAdminError(apiErr, tEn, tEn("admin.escalationUpdateFailed"));
  assert.equal(resEn.message, tEn("admin.errors.escalation_not_found"));

  // ApiError with unknown errorCode -> localized fallback, raw detail kept only in diagnostic
  const unknownErr = new ApiError(502, "Raw English upstream trace", "unmapped_code");
  const fallbackEl = resolveAdminError(unknownErr, tEl, tEl("admin.invite.errorGeneric"));
  assert.equal(fallbackEl.message, tEl("admin.invite.errorGeneric"));
  assert.ok(!fallbackEl.message.includes("Raw English"));
  assert.deepEqual(fallbackEl.diagnostic, {
    code: "unmapped_code",
    detail: "Raw English upstream trace",
  });

  // Plain Error -> localized fallback, raw message moved to diagnostic
  const plainErr = new Error("Unexpected English exception");
  const plainEl = resolveAdminError(plainErr, tEl, tEl("admin.ops.revertFailed"));
  assert.equal(plainEl.message, tEl("admin.ops.revertFailed"));
  assert.deepEqual(plainEl.diagnostic, { detail: "Unexpected English exception" });
});

test("resolveProbeError localizes maintenance_mode, http_error, and unreachable probes in EN and EL", () => {
  const tEl = i18n.getFixedT("el");
  const tEn = i18n.getFixedT("en");

  // Maintenance mode -> localized primary copy, suppresses redundant English boilerplate
  const maintEl = resolveProbeError(
    {
      maintenance: true,
      error_code: "maintenance_mode",
      status_code: 503,
      error: "Service is in maintenance mode",
    },
    tEl,
  );
  assert.equal(maintEl.message, tEl("admin.integrationDiag.errors.maintenance_mode"));
  assert.ok(!maintEl.message.includes("Service is in maintenance mode"));
  assert.equal(maintEl.diagnostic, undefined);

  // HTTP error with status_code -> localized HTTP message + raw detail in diagnostic
  const httpEl = resolveProbeError(
    {
      maintenance: false,
      error_code: "http_error",
      status_code: 502,
      error: "HTTP 502: Bad Gateway",
    },
    tEl,
  );
  assert.equal(
    httpEl.message,
    tEl("admin.integrationDiag.errors.http_error_status", { code: 502 }),
  );
  assert.deepEqual(httpEl.diagnostic, {
    code: "http_error",
    detail: "HTTP 502: Bad Gateway",
  });

  // Unreachable -> localized unreachable message + raw exception in diagnostic
  const unreachEn = resolveProbeError(
    {
      maintenance: false,
      error_code: "unreachable",
      status_code: null,
      error: "connection refused",
    },
    tEn,
  );
  assert.equal(unreachEn.message, tEn("admin.integrationDiag.errors.unreachable"));
  assert.deepEqual(unreachEn.diagnostic, {
    code: "unreachable",
    detail: "connection refused",
  });

  // Circuit breaker open -> localized cooldown message in EN and EL (never HTTP 503 or unreachable)
  const breakerEn = resolveProbeError(
    {
      maintenance: false,
      error_code: "circuit_breaker_open",
      status_code: null,
      error: "circuit breaker open (retry in 45s)",
    },
    tEn,
  );
  assert.equal(breakerEn.message, tEn("admin.integrationDiag.errors.circuit_breaker_open"));
  assert.notEqual(breakerEn.message, tEn("admin.integrationDiag.errors.unreachable"));
  assert.notEqual(breakerEn.message, tEn("admin.integrationDiag.errors.http_error_status", { code: 503 }));
  assert.deepEqual(breakerEn.diagnostic, {
    code: "circuit_breaker_open",
    detail: "circuit breaker open (retry in 45s)",
  });

  const breakerEl = resolveProbeError(
    {
      maintenance: false,
      error_code: "circuit_breaker_open",
      status_code: 503,
      error: "circuit breaker open (retry in 45s)",
    },
    tEl,
  );
  assert.equal(breakerEl.message, tEl("admin.integrationDiag.errors.circuit_breaker_open"));
  assert.notEqual(breakerEl.message, tEl("admin.integrationDiag.errors.unreachable"));
  assert.notEqual(breakerEl.message, tEl("admin.integrationDiag.errors.http_error_status", { code: 503 }));
  assert.deepEqual(breakerEl.diagnostic, {
    code: "circuit_breaker_open",
    detail: "circuit breaker open (retry in 45s)",
  });

  // IntegrationsTab suppresses latency and HTTP status tags when error_code === "circuit_breaker_open"
  const integrationsSrc = fs.readFileSync(
    path.join(frontendRoot, "src/pages/admin/IntegrationsTab.tsx"),
    "utf8",
  );
  assert.match(
    integrationsSrc,
    /state\.latency_ms != null[\s\S]*?state\.error_code !== "circuit_breaker_open"/,
  );
  assert.match(
    integrationsSrc,
    /state\.status_code != null[\s\S]*?state\.error_code !== "circuit_breaker_open"/,
  );
});

test("integration_maintenance mutation badge and title localize cleanly in EN and EL", () => {
  const tEl = i18n.getFixedT("el");
  const tEn = i18n.getFixedT("en");

  assert.equal(tEn("admin.ops.mutationKind.integration_maintenance"), "Maintenance mode");
  assert.equal(tEl("admin.ops.mutationKind.integration_maintenance"), "Λειτουργία συντήρησης");

  const enabledItem = {
    kind: "integration_maintenance",
    title: "radarr maintenance enabled",
    detail: { service: "radarr", maintenance: true, previous: false },
  };
  assert.equal(formatMutationTitle(enabledItem, tEn), "Radarr maintenance enabled");
  assert.equal(formatMutationTitle(enabledItem, tEl), "Ενεργοποιήθηκε η συντήρηση για Radarr");

  const disabledItem = {
    kind: "integration_maintenance",
    title: "omnisub maintenance disabled",
    detail: { service: "omnisub", maintenance: false, previous: true },
  };
  assert.equal(formatMutationTitle(disabledItem, tEn), "OmniSub maintenance disabled");
  assert.equal(formatMutationTitle(disabledItem, tEl), "Απενεργοποιήθηκε η συντήρηση για OmniSub");

  const qbItem = {
    kind: "integration_maintenance",
    title: "qbittorrent maintenance enabled",
    detail: { service: "qbittorrent", maintenance: true, previous: false },
  };
  assert.equal(formatMutationTitle(qbItem, tEn), "qBittorrent maintenance enabled");
  assert.equal(formatMutationTitle(qbItem, tEl), "Ενεργοποιήθηκε η συντήρηση για qBittorrent");

  // Other mutation kinds preserve their original media title
  const timingItem = {
    kind: "subtitle_timing",
    title: "Dune: Part Two",
    detail: { offset_ms: 500 },
  };
  assert.equal(formatMutationTitle(timingItem, tEl), "Dune: Part Two");
});

test("Admin.tsx uses useStuckCopy, resolveAdminError, resolveProbeError, and formatMutationTitle", () => {
  const adminSrc = fs.readFileSync(path.join(frontendRoot, "src/pages/Admin.tsx"), "utf8");
  const downloadsSrc = fs.readFileSync(path.join(frontendRoot, "src/pages/admin/DownloadsTab.tsx"), "utf8");
  const integrationsSrc = fs.readFileSync(path.join(frontendRoot, "src/pages/admin/IntegrationsTab.tsx"), "utf8");
  const mutationsSrc = fs.readFileSync(path.join(frontendRoot, "src/pages/admin/MutationsTab.tsx"), "utf8");

  assert.match(downloadsSrc, /import\s+\{\s*useStuckCopy\s*\}\s+from\s+"\.\.\/\.\.\/components\/StuckNotice"/);
  assert.match(downloadsSrc, /const\s+getStuckCopy\s*=\s*useStuckCopy\(\)/);
  assert.match(downloadsSrc, /getStuckCopy\(item\.stuck_reason,\s*item\.stuck_message\)/);
  assert.match(adminSrc, /resolveAdminError\(/);
  assert.match(integrationsSrc, /resolveProbeError\(/);
  assert.match(mutationsSrc, /formatMutationTitle\(item,\s*t\)/);
  for (const [label, src] of [
    ["Admin.tsx", adminSrc],
    ["DownloadsTab.tsx", downloadsSrc],
    ["IntegrationsTab.tsx", integrationsSrc],
    ["MutationsTab.tsx", mutationsSrc],
  ]) {
    assert.equal(
      src.includes("function errorMessage("),
      false,
      `Legacy raw-detail errorMessage helper must be removed from ${label}`,
    );
  }
});

test("DeviceFramePlaceholder and MockupFallback render localized aria-label in Greek and English", async () => {
  const renderWithLang = async (lang, element) => {
    await i18n.changeLanguage(lang);
    return renderToStaticMarkup(
      React.createElement(I18nextProvider, { i18n }, element),
    );
  };

  // Greek mode
  const mobileEl = await renderWithLang(
    "el",
    React.createElement(DeviceFramePlaceholder, { deviceType: "mobile" }),
  );
  const desktopEl = await renderWithLang(
    "el",
    React.createElement(DeviceFramePlaceholder, { deviceType: "tv" }),
  );
  const mockupEl = await renderWithLang("el", React.createElement(MockupFallback));

  assert.match(mobileEl, /aria-label="Φόρτωση προεπισκόπησης"/);
  assert.match(desktopEl, /aria-label="Φόρτωση προεπισκόπησης"/);
  assert.match(mockupEl, /aria-label="Φόρτωση προεπισκόπησης"/);
  assert.equal(mobileEl.includes("Loading preview"), false);
  assert.equal(desktopEl.includes("Loading preview"), false);
  assert.equal(mockupEl.includes("Loading preview"), false);

  // English mode
  const mobileEn = await renderWithLang(
    "en",
    React.createElement(DeviceFramePlaceholder, { deviceType: "mobile" }),
  );
  const desktopEn = await renderWithLang(
    "en",
    React.createElement(DeviceFramePlaceholder, { deviceType: "web" }),
  );
  const mockupEn = await renderWithLang("en", React.createElement(MockupFallback));

  assert.match(mobileEn, /aria-label="Loading preview"/);
  assert.match(desktopEn, /aria-label="Loading preview"/);
  assert.match(mockupEn, /aria-label="Loading preview"/);
});

test("getAdminDownloadDisplay formats active, idle, stuck, and missing-metadata downloads in EN and EL", () => {
  const tEn = i18n.getFixedT("en");
  const tEl = i18n.getFixedT("el");

  // Idle 0% download with zero speed and unknown ETA
  const idleEn = getAdminDownloadDisplay(
    {
      progress: 0,
      download_speed_human: "0 B/s",
      eta_human: "unknown",
      size_human: "4.2 GB",
      state: "queued",
      stuck: false,
    },
    "en",
    tEn,
  );
  assert.equal(idleEn.isIdle, true);
  assert.equal(idleEn.badgeClass, "tag-gray");
  assert.equal(idleEn.badgeLabel, "Queued");
  assert.equal(idleEn.metadataLine, "4.2 GB");
  assert.ok(!idleEn.metadataLine.includes("0 B/s"));
  assert.ok(!idleEn.metadataLine.includes("unknown"));

  // Idle download with missing size_human, unknown ETA, and zero speed falls back to localized state
  const emptyMetaEl = getAdminDownloadDisplay(
    {
      progress: 0,
      download_speed_human: "0 B/s",
      eta_human: "unknown",
      size_human: "",
      state: "paused",
      stuck: false,
    },
    "el",
    tEl,
  );
  assert.equal(emptyMetaEl.isIdle, true);
  assert.equal(emptyMetaEl.badgeClass, "tag-gray");
  assert.equal(emptyMetaEl.badgeLabel, tEl("status.statePaused"));
  assert.equal(emptyMetaEl.metadataLine, tEl("status.statePaused"));

  // Idle downloading/empty/unknown item shows Waiting to start badge and Waiting for download fallback
  const idleDownloadingEn = getAdminDownloadDisplay(
    {
      progress: 0,
      download_speed_human: "0 B/s",
      eta_human: "unknown",
      size_human: "",
      state: "downloading",
      stuck: false,
    },
    "en",
    tEn,
  );
  assert.equal(idleDownloadingEn.isIdle, true);
  assert.equal(idleDownloadingEn.badgeClass, "tag-gray");
  assert.equal(idleDownloadingEn.badgeLabel, tEn("requests.waitingToStart"));
  assert.equal(idleDownloadingEn.metadataLine, tEn("requests.waitingForDownload"));

  const idleDownloadingWithSizeEl = getAdminDownloadDisplay(
    {
      progress: 0,
      download_speed_human: "0 B/s",
      eta_human: "unknown",
      size_human: "6.4 GB",
      state: "downloading",
      stuck: false,
    },
    "el",
    tEl,
  );
  assert.equal(idleDownloadingWithSizeEl.isIdle, true);
  assert.equal(idleDownloadingWithSizeEl.badgeClass, "tag-gray");
  assert.equal(idleDownloadingWithSizeEl.badgeLabel, tEl("requests.waitingToStart"));
  assert.equal(idleDownloadingWithSizeEl.metadataLine, "6.4 GB");

  const idleUnknownEl = getAdminDownloadDisplay(
    {
      progress: 0,
      download_speed_human: "0 B/s",
      eta_human: "",
      size_human: "",
      state: "",
      stuck: false,
    },
    "el",
    tEl,
  );
  assert.equal(idleUnknownEl.isIdle, true);
  assert.equal(idleUnknownEl.badgeClass, "tag-gray");
  assert.equal(idleUnknownEl.badgeLabel, tEl("requests.waitingToStart"));
  assert.equal(idleUnknownEl.metadataLine, tEl("requests.waitingForDownload"));

  // Active download rounds percentage and localizes ETA in EN and EL
  const activeEn = getAdminDownloadDisplay(
    {
      progress: 42.6,
      download_speed_human: "12.4 MB/s",
      eta_human: "15m",
      size_human: "8.1 GB",
      state: "downloading",
      stuck: false,
    },
    "en",
    tEn,
  );
  assert.equal(activeEn.isIdle, false);
  assert.equal(activeEn.badgeClass, "tag-orange");
  assert.equal(activeEn.badgeLabel, "43%");
  assert.equal(activeEn.metadataLine, "12.4 MB/s · 15 min · 8.1 GB");

  const activeEl = getAdminDownloadDisplay(
    {
      progress: 42.6,
      download_speed_human: "12.4 MB/s",
      eta_human: "15m",
      size_human: "8.1 GB",
      state: "downloading",
      stuck: false,
    },
    "el",
    tEl,
  );
  assert.equal(activeEl.badgeClass, "tag-orange");
  assert.equal(activeEl.badgeLabel, "43%");
  assert.equal(activeEl.metadataLine, "12.4 MB/s · 15 λεπτά · 8.1 GB");

  // Importing download uses tag-blue and localized Importing badge label in EN and EL
  const importingEn = getAdminDownloadDisplay(
    {
      progress: 100,
      download_speed_human: "0 B/s",
      eta_human: "unknown",
      size_human: "14.2 GB",
      state: "importing",
      stuck: false,
    },
    "en",
    tEn,
  );
  assert.equal(importingEn.isImporting, true);
  assert.equal(importingEn.isIdle, false);
  assert.equal(importingEn.badgeClass, "tag-blue");
  assert.equal(importingEn.badgeLabel, "Importing");

  const importingEl = getAdminDownloadDisplay(
    {
      progress: 100,
      download_speed_human: "0 B/s",
      eta_human: null,
      size_human: "",
      state: "importPending",
      stuck: false,
    },
    "el",
    tEl,
  );
  assert.equal(importingEl.isImporting, true);
  assert.equal(importingEl.badgeClass, "tag-blue");
  assert.equal(importingEl.badgeLabel, "Εισαγωγή");
  assert.equal(importingEl.metadataLine, "Εισαγωγή");

  // Stuck download uses tag-amber and stuck badge
  const stuckEn = getAdminDownloadDisplay(
    {
      progress: 0,
      download_speed_human: "0 B/s",
      eta_human: "unknown",
      size_human: "2.0 GB",
      state: "stalled",
      stuck: true,
    },
    "en",
    tEn,
  );
  assert.equal(stuckEn.isIdle, false);
  assert.equal(stuckEn.badgeClass, "tag-amber");
  assert.equal(stuckEn.badgeLabel, tEn("status.stuck.badge"));
});

test("Admin.tsx wires shared download helpers and guards empty download action footers", () => {
  const displaySrc = fs.readFileSync(path.join(frontendRoot, "src/pages/admin/downloadDisplay.ts"), "utf8");
  const downloadsSrc = fs.readFileSync(path.join(frontendRoot, "src/pages/admin/DownloadsTab.tsx"), "utf8");
  assert.match(displaySrc, /getActiveDownloadSpeed/);
  assert.match(displaySrc, /humanEtaLabel/);
  assert.match(displaySrc, /resolveDownloadPresentation/);
  assert.match(displaySrc, /localizeDownloadState/);
  assert.match(downloadsSrc, /const hasDownloadActions =\s*canBlocklistDownload\(item\) \|\| canResumeDownload\(item\);/);
  assert.match(downloadsSrc, /\{hasDownloadActions && \(\s*<div className="mt-3 flex flex-col gap-3 border-t border-sep pt-3 sm:flex-row sm:flex-wrap">/);
});
