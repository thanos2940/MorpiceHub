import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createServer } from "vite";

const testsDir = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(testsDir, "..");

const server = await createServer({
  root: frontendRoot,
  server: { middlewareMode: true },
  appType: "custom",
  logLevel: "silent",
});

const i18nMod = await server.ssrLoadModule("./src/i18n.ts");
const i18n = i18nMod.default;
const {
  formatIntegrationName,
  resolveArrServiceState,
  resolveTelemetryState,
} = await server.ssrLoadModule("./src/utils/statusMappers.ts");

test.after(() => server.close());

test("formatIntegrationName renders exact brand capitalization for all eight integrations", () => {
  assert.equal(formatIntegrationName("plex"), "Plex");
  assert.equal(formatIntegrationName("tautulli"), "Tautulli");
  assert.equal(formatIntegrationName("radarr"), "Radarr");
  assert.equal(formatIntegrationName("sonarr"), "Sonarr");
  assert.equal(formatIntegrationName("pulsarr"), "Pulsarr");
  assert.equal(formatIntegrationName("qbittorrent"), "qBittorrent");
  assert.equal(formatIntegrationName("omnisub"), "OmniSub");
  assert.equal(formatIntegrationName("maintainerr"), "Maintainerr");
  assert.equal(formatIntegrationName("QBITTORRENT"), "qBittorrent");
  assert.equal(formatIntegrationName("custom"), "Custom");
});

test("resolveTelemetryState distinguishes unconfigured, error, offline, degraded, online, and unreachable", () => {
  assert.equal(resolveTelemetryState(null, true), "unreachable");
  assert.equal(
    resolveTelemetryState({ available: false, is_online: false, telemetry_state: "unconfigured", load: "light" }, false),
    "unconfigured",
  );
  assert.equal(
    resolveTelemetryState({ available: false, is_online: false, telemetry_state: "error", load: "light" }, false),
    "error",
  );
  assert.equal(
    resolveTelemetryState({ available: false, is_online: false, telemetry_state: "offline", load: "light" }, false),
    "offline",
  );
  assert.equal(
    resolveTelemetryState({ available: true, is_online: true, telemetry_state: "degraded", load: "heavy" }, false),
    "degraded",
  );
  assert.equal(
    resolveTelemetryState({ available: true, is_online: true, telemetry_state: "online", load: "light" }, false),
    "online",
  );
  assert.equal(
    resolveTelemetryState({ available: false, is_online: false, telemetry_state: "maintenance", load: "light" }, false),
    "maintenance",
  );
  // Backward compatibility when telemetry_state is omitted
  assert.equal(
    resolveTelemetryState({ available: false, is_online: false, maintenance: true, load: "light" }, false),
    "maintenance",
  );
  assert.equal(
    resolveTelemetryState({ available: false, is_online: false, load: "light" }, false),
    "offline",
  );
  assert.equal(
    resolveTelemetryState({ available: true, is_online: true, load: "heavy" }, false),
    "degraded",
  );
});

test("resolveArrServiceState handles explicit and fallback states without false-positive healthy", () => {
  assert.equal(
    resolveArrServiceState(
      { radarr: [], sonarr: [], status: { radarr: "unconfigured", sonarr: "healthy" } },
      "radarr",
    ),
    "unconfigured",
  );
  assert.equal(
    resolveArrServiceState(
      { radarr: [], sonarr: [], status: { radarr: "unconfigured", sonarr: "healthy" } },
      "sonarr",
    ),
    "healthy",
  );
  assert.equal(
    resolveArrServiceState(
      { radarr: [], sonarr: [], degraded: { radarr: "HTTP 502" }, status: { radarr: "error", sonarr: "warnings" } },
      "radarr",
    ),
    "error",
  );
  assert.equal(
    resolveArrServiceState(
      { radarr: [], sonarr: [{ message: "Disk low" }], status: { radarr: "error", sonarr: "warnings" } },
      "sonarr",
    ),
    "warnings",
  );

  // Legacy payloads without explicit status never report healthy when unconfigured or degraded
  assert.equal(resolveArrServiceState({ radarr: [], sonarr: [] }, "radarr"), "unconfigured");
  assert.equal(
    resolveArrServiceState({ radarr: [], sonarr: [], degraded: { radarr: "timeout" } }, "radarr"),
    "error",
  );
  assert.equal(
    resolveArrServiceState(
      { radarr: [], sonarr: [], status: { radarr: "maintenance", sonarr: "healthy" } },
      "radarr",
    ),
    "maintenance",
  );
  assert.equal(
    resolveArrServiceState(
      { radarr: [], sonarr: [] },
      "radarr",
      { radarr: { configured: true, reachable: false, maintenance: true } },
    ),
    "maintenance",
  );
  assert.equal(
    resolveArrServiceState(
      { radarr: [], sonarr: [] },
      "radarr",
      { radarr: { configured: true, reachable: true } },
    ),
    "healthy",
  );
});

test("new telemetry and Arr health i18n keys exist in both EN and EL", () => {
  const tEn = i18n.getFixedT("en");
  const tEl = i18n.getFixedT("el");

  assert.equal(tEn("status.telemetryUnconfiguredPill"), "Telemetry not configured");
  assert.equal(tEn("status.telemetryErrorPill"), "Telemetry unavailable");
  assert.equal(tEn("status.arrServiceState.healthy"), "Healthy");
  assert.equal(tEn("status.arrServiceState.maintenance"), "Maintenance mode");
  assert.equal(tEn("status.arrServiceState.unconfigured"), "Not configured");
  assert.equal(tEn("status.arrServiceState.error"), "Health check failed");
  assert.equal(tEn("status.arrServiceState.warnings", { count: 1 }), "1 warning");
  assert.equal(tEn("status.arrServiceState.warnings", { count: 3 }), "3 warnings");

  assert.equal(tEl("status.telemetryUnconfiguredPill"), "Τηλεμετρία μη ρυθμισμένη");
  assert.equal(tEl("status.telemetryErrorPill"), "Τηλεμετρία μη διαθέσιμη");
  assert.equal(tEl("status.arrServiceState.healthy"), "Υγιές");
  assert.equal(tEl("status.arrServiceState.maintenance"), "Σε συντήρηση");
  assert.equal(tEl("status.arrServiceState.unconfigured"), "Μη ρυθμισμένο");
  assert.equal(tEl("status.arrServiceState.error"), "Αποτυχία ελέγχου");
});
