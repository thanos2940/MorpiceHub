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

const i18n = (await server.ssrLoadModule("./src/i18n.ts")).default;
const ApprovalsTab = (await server.ssrLoadModule("./src/pages/admin/ApprovalsTab.tsx")).default;
const QuotasTab = (await server.ssrLoadModule("./src/pages/admin/QuotasTab.tsx")).default;
const StreamsTab = (await server.ssrLoadModule("./src/pages/admin/StreamsTab.tsx")).default;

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

const noop = () => {};

test("ApprovalsTab renders ServiceStatusNotice with wrench icon, role=status, and disabled-aware Retry in maintenance, and omits Retry in unconfigured/empty states", async () => {
  const retryLabel = i18n.getFixedT("en")("common.retry");

  const maintHtml = await renderInLang(
    "en",
    React.createElement(ApprovalsTab, {
      approvals: [],
      approvalsConfigured: true,
      approvalsMaintenance: true,
      retrying: false,
      onRetry: noop,
      lang: "en",
      onRemoveApproval: noop,
      onRequestConfirm: noop,
      onToast: noop,
      onReloadOverview: noop,
    }),
  );
  assert.match(maintHtml, /role="status"/);
  assert.match(maintHtml, /M14\.7 6\.3a1 1 0 0 0 0 1\.4/, "Expected WrenchIcon path");
  assert.match(maintHtml, new RegExp(`<button[^>]*>${retryLabel}<\\/button>`));
  assert.doesNotMatch(maintHtml, /disabled=""/);

  const retryingHtml = await renderInLang(
    "en",
    React.createElement(ApprovalsTab, {
      approvals: [],
      approvalsConfigured: true,
      approvalsMaintenance: true,
      retrying: true,
      onRetry: noop,
      lang: "en",
      onRemoveApproval: noop,
      onRequestConfirm: noop,
      onToast: noop,
      onReloadOverview: noop,
    }),
  );
  assert.match(retryingHtml, new RegExp(`<button[^>]*disabled=""[^>]*>${retryLabel}<\\/button>`));

  const unconfiguredHtml = await renderInLang(
    "en",
    React.createElement(ApprovalsTab, {
      approvals: [],
      approvalsConfigured: false,
      approvalsMaintenance: false,
      retrying: false,
      onRetry: noop,
      lang: "en",
      onRemoveApproval: noop,
      onRequestConfirm: noop,
      onToast: noop,
      onReloadOverview: noop,
    }),
  );
  assert.doesNotMatch(unconfiguredHtml, new RegExp(retryLabel));

  const emptyHtml = await renderInLang(
    "en",
    React.createElement(ApprovalsTab, {
      approvals: [],
      approvalsConfigured: true,
      approvalsMaintenance: false,
      retrying: false,
      onRetry: noop,
      lang: "en",
      onRemoveApproval: noop,
      onRequestConfirm: noop,
      onToast: noop,
      onReloadOverview: noop,
    }),
  );
  assert.doesNotMatch(emptyHtml, new RegExp(retryLabel));
});

test("QuotasTab renders ServiceStatusNotice with wrench icon, role=status, and disabled-aware Retry in maintenance, and omits Retry in unconfigured/empty states", async () => {
  const retryLabel = i18n.getFixedT("en")("common.retry");

  const maintHtml = await renderInLang(
    "en",
    React.createElement(QuotasTab, {
      quotas: [],
      quotasConfigured: true,
      quotasMaintenance: true,
      retrying: false,
      onRetry: noop,
    }),
  );
  assert.match(maintHtml, /role="status"/);
  assert.match(maintHtml, /M14\.7 6\.3a1 1 0 0 0 0 1\.4/, "Expected WrenchIcon path");
  assert.match(maintHtml, new RegExp(`<button[^>]*>${retryLabel}<\\/button>`));
  assert.doesNotMatch(maintHtml, /disabled=""/);

  const retryingHtml = await renderInLang(
    "en",
    React.createElement(QuotasTab, {
      quotas: [],
      quotasConfigured: true,
      quotasMaintenance: true,
      retrying: true,
      onRetry: noop,
    }),
  );
  assert.match(retryingHtml, new RegExp(`<button[^>]*disabled=""[^>]*>${retryLabel}<\\/button>`));

  const unconfiguredHtml = await renderInLang(
    "en",
    React.createElement(QuotasTab, {
      quotas: [],
      quotasConfigured: false,
      quotasMaintenance: false,
      retrying: false,
      onRetry: noop,
    }),
  );
  assert.doesNotMatch(unconfiguredHtml, new RegExp(retryLabel));

  const emptyHtml = await renderInLang(
    "en",
    React.createElement(QuotasTab, {
      quotas: [],
      quotasConfigured: true,
      quotasMaintenance: false,
      retrying: false,
      onRetry: noop,
    }),
  );
  assert.doesNotMatch(emptyHtml, new RegExp(retryLabel));
});

test("StreamsTab renders hero Retry button only for unreachable, error, offline, and maintenance states and uses ServiceStatusNotice for Active Streams maintenance/unavailable", async () => {
  const retryLabel = i18n.getFixedT("en")("common.retry");
  const retryButtonPattern = new RegExp(`<button[^>]*>${retryLabel}<\\/button>`, "g");

  const baseLoad = {
    available: true,
    is_online: true,
    load: "light",
    stream_count: 0,
    direct_play_count: 0,
    transcode_count: 0,
    total_bandwidth_mbps: 0,
    buffering_count: 0,
  };

  // Recoverable hero states with available empty sessions -> exactly 1 Retry button (in hero)
  for (const state of ["error", "offline", "maintenance"]) {
    const html = await renderInLang(
      "en",
      React.createElement(StreamsTab, {
        overview: null,
        sessionsData: {
          available: true,
          maintenance: false,
          sessions: [],
          server_load: { ...baseLoad, telemetry_state: state },
        },
        hasStreamsError: false,
        retrying: false,
        onRetry: noop,
      }),
    );
    const matches = html.match(retryButtonPattern) ?? [];
    assert.equal(matches.length, 1, `Expected 1 hero Retry button for telemetryState=${state}`);
  }

  // Unreachable hero + no sessions -> the hero alone reports it: one alert, one Retry
  const unreachableHtml = await renderInLang(
    "en",
    React.createElement(StreamsTab, {
      overview: null,
      sessionsData: null,
      hasStreamsError: true,
      retrying: false,
      onRetry: noop,
    }),
  );
  assert.equal((unreachableHtml.match(retryButtonPattern) ?? []).length, 1);
  assert.equal((unreachableHtml.match(/role="alert"/g) ?? []).length, 1);

  // Maintenance -> the hero explains it once, without a second maintenance card
  const streamsMaintHtml = await renderInLang(
    "en",
    React.createElement(StreamsTab, {
      overview: null,
      sessionsData: {
        available: false,
        maintenance: true,
        sessions: [],
        server_load: { ...baseLoad, available: false, maintenance: true, telemetry_state: "maintenance" },
      },
      hasStreamsError: false,
      retrying: true,
      onRetry: noop,
    }),
  );
  assert.doesNotMatch(streamsMaintHtml, /role="alert"/, "Maintenance is not an outage");
  assert.equal(
    (streamsMaintHtml.match(new RegExp(`<button[^>]*disabled=""[^>]*>${retryLabel}<\\/button>`, "g")) ?? []).length,
    1,
    "The hero Retry button should be disabled while retrying",
  );

  // Sessions unavailable while telemetry is fine -> only the section can say so
  const sectionOnlyHtml = await renderInLang(
    "en",
    React.createElement(StreamsTab, {
      overview: null,
      sessionsData: {
        available: false,
        sessions: [],
        server_load: { ...baseLoad, telemetry_state: "online" },
      },
      hasStreamsError: false,
      retrying: false,
      onRetry: noop,
    }),
  );
  assert.equal((sectionOnlyHtml.match(retryButtonPattern) ?? []).length, 1);
  assert.equal((sectionOnlyHtml.match(/role="alert"/g) ?? []).length, 1);

  // Non-alert/non-maintenance hero states (online, degraded, unconfigured) with available empty sessions -> 0 Retry buttons
  for (const state of ["online", "degraded", "unconfigured"]) {
    const html = await renderInLang(
      "en",
      React.createElement(StreamsTab, {
        overview: null,
        sessionsData: {
          available: true,
          maintenance: false,
          sessions: [],
          server_load: { ...baseLoad, telemetry_state: state },
        },
        hasStreamsError: false,
        retrying: false,
        onRetry: noop,
      }),
    );
    assert.equal(
      (html.match(retryButtonPattern) ?? []).length,
      0,
      `Expected 0 Retry buttons for telemetryState=${state} with available empty sessions`,
    );
  }
});

test("Admin.tsx wires forced tab + overview retry callbacks and retrying prop to ApprovalsTab, QuotasTab, and StreamsTab and removes AdminMaintenanceState", () => {
  const adminSrc = fs.readFileSync(path.join(frontendRoot, "src/pages/Admin.tsx"), "utf8");

  assert.equal(
    fs.existsSync(path.join(frontendRoot, "src/pages/admin/AdminMaintenanceState.tsx")),
    false,
    "AdminMaintenanceState.tsx must be deleted",
  );

  assert.match(
    adminSrc,
    /const handleRetryApprovals = useCallback\(\(\) => \{\s*void Promise\.all\(\[loadTab\("approvals", true\), loadSummary\(true\)\]\);\s*\}, \[loadTab, loadSummary\]\);/,
  );
  assert.match(
    adminSrc,
    /<ApprovalsTab[\s\S]*?retrying=\{refreshing \|\| tabLoading\}[\s\S]*?onRetry=\{handleRetryApprovals\}/,
  );
  assert.match(
    adminSrc,
    /<QuotasTab[\s\S]*?retrying=\{refreshing \|\| tabLoading\}[\s\S]*?onRetry=\{handleRetryQuotas\}/,
  );
  assert.match(
    adminSrc,
    /<StreamsTab[\s\S]*?retrying=\{refreshing \|\| tabLoading\}[\s\S]*?onRetry=\{handleRetryStreams\}/,
  );
});
