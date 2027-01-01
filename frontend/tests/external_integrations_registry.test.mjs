import assert from "node:assert/strict";
import test from "node:test";

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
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
const {
  INTEGRATION_DISPLAY_NAMES,
  formatIntegrationName,
} = await server.ssrLoadModule("./src/utils/maintenanceDegraded.ts");
const { default: IntegrationsTab } = await server.ssrLoadModule(
  "./src/pages/admin/IntegrationsTab.tsx",
);

test.after(() => server.close());

test("INTEGRATION_DISPLAY_NAMES and formatIntegrationName cover all 4 external integrations", () => {
  assert.equal(INTEGRATION_DISPLAY_NAMES.gemini, "Gemini");
  assert.equal(INTEGRATION_DISPLAY_NAMES.discord, "Discord");
  assert.equal(INTEGRATION_DISPLAY_NAMES.plex_discover, "Plex Discover");
  assert.equal(INTEGRATION_DISPLAY_NAMES.plex_tv, "Plex.tv");

  assert.equal(formatIntegrationName("gemini"), "Gemini");
  assert.equal(formatIntegrationName("discord"), "Discord");
  assert.equal(formatIntegrationName("plex_discover"), "Plex Discover");
  assert.equal(formatIntegrationName("plex_tv"), "Plex.tv");
});

test("IntegrationsTab renders canonical titles and controls for external integrations including open Gemini breaker", async () => {
  await i18n.changeLanguage("en");
  const integrations = {
    plex: {
      configured: true,
      reachable: true,
      maintenance: false,
      latency_ms: 14,
      status_code: 200,
      error: null,
      error_code: null,
      checked_at: "2026-12-26T17:00:00Z",
      circuit_breaker: { state: "closed", failures: 0, threshold: 3, retry_after_seconds: 0 },
    },
    gemini: {
      configured: true,
      reachable: false,
      maintenance: false,
      latency_ms: null,
      status_code: null,
      error: "circuit breaker open (retry in 240s)",
      error_code: "circuit_breaker_open",
      checked_at: "2026-12-26T17:00:00Z",
      circuit_breaker: { state: "open", failures: 5, threshold: 5, retry_after_seconds: 240 },
    },
    discord: {
      configured: true,
      reachable: false,
      maintenance: true,
      latency_ms: 0,
      status_code: 503,
      error: "Service is in maintenance mode",
      error_code: "maintenance_mode",
      checked_at: "2026-12-26T17:00:00Z",
      circuit_breaker: { state: "closed", failures: 0, threshold: 3, retry_after_seconds: 0 },
    },
    plex_discover: {
      configured: true,
      reachable: true,
      maintenance: false,
      latency_ms: 62,
      status_code: 200,
      error: null,
      error_code: null,
      checked_at: "2026-12-26T17:00:00Z",
      circuit_breaker: { state: "closed", failures: 0, threshold: 3, retry_after_seconds: 0 },
    },
    plex_tv: {
      configured: true,
      reachable: true,
      maintenance: false,
      latency_ms: 48,
      status_code: 200,
      error: null,
      error_code: null,
      checked_at: "2026-12-26T17:00:00Z",
      circuit_breaker: { state: "closed", failures: 0, threshold: 3, retry_after_seconds: 0 },
    },
  };

  const html = renderToStaticMarkup(
    React.createElement(
      I18nextProvider,
      { i18n },
      React.createElement(IntegrationsTab, {
        integrations,
        lang: "en",
        onSetIntegrations: () => {},
        onMarkLoaded: () => {},
        onReloadOverview: () => {},
        onToast: () => {},
      }),
    ),
  );

  assert.ok(html.includes(">Gemini<"), "renders canonical Gemini title");
  assert.ok(html.includes(">Discord<"), "renders canonical Discord title");
  assert.ok(html.includes(">Plex Discover<"), "renders canonical Plex Discover title");
  assert.ok(html.includes(">Plex.tv<"), "renders canonical Plex.tv title");
  assert.ok(html.includes("Reset circuit"), "renders Reset circuit button for open Gemini breaker");
  assert.ok(html.includes("Test now"), "renders Test now action buttons");
  assert.ok(html.includes('role="switch"'), "renders Maintenance switches");
});

test("i18n defines bilingual EN and EL chat.errors.assistant_maintenance strings", async () => {
  await i18n.changeLanguage("en");
  const enMsg = i18n.t("chat.errors.assistant_maintenance");
  assert.ok(enMsg.toLowerCase().includes("maintenance"), `unexpected EN copy: ${enMsg}`);

  await i18n.changeLanguage("el");
  const elMsg = i18n.t("chat.errors.assistant_maintenance");
  assert.ok(elMsg.includes("συντήρηση"), `unexpected EL copy: ${elMsg}`);
});
