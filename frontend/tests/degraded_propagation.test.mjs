import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.resolve(__dirname, "../src");

test("frontend pages and types propagate degraded state consistently", () => {
  const apiSrc = readFileSync(path.join(SRC_DIR, "api.ts"), "utf8");
  const adminSrc = readFileSync(path.join(SRC_DIR, "pages/Admin.tsx"), "utf8");
  // The former Status page now lives in Admin › Server & Streams / Downloads.
  const statusSrc = adminSrc;
  const requestsSrc = readFileSync(path.join(SRC_DIR, "pages/Requests.tsx"), "utf8");
  const widgetsSrc = readFileSync(path.join(SRC_DIR, "components/ChatWidgets.tsx"), "utf8");

  // API contracts include optional degraded map
  assert.match(apiSrc, /export interface DownloadTelemetry[\s\S]*?degraded\?: Record<string, string>;/);
  assert.match(apiSrc, /export interface AdminQuotasResponse[\s\S]*?degraded\?: Record<string, string>;/);
  assert.match(apiSrc, /kind: "admin_health";[\s\S]*?degraded\?: Record<string, string>;/);

  // Admin quotas tab stores and displays degraded banner
  assert.match(adminSrc, /quotasDegraded/);
  assert.match(adminSrc, /admin\.quotasDegradedBanner/);

  // Server & Streams maps arrHealth.degraded to an explicit per-service error state and separates !downloads.available / downloads.degraded
  assert.match(statusSrc, /arrHealth\.degraded\?\.\[key\]/);
  assert.match(statusSrc, /status\.arrHealthErrorFallback/);
  assert.match(statusSrc, /status\.downloadsUnavailable/);
  assert.match(statusSrc, /status\.downloadsPartialWarning/);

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
