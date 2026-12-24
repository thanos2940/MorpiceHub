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
  server: { middlewareMode: true, hmr: false, ws: false },
  optimizeDeps: { noDiscovery: true },
  appType: "custom",
  logLevel: "silent",
});
const apiMod = await server.ssrLoadModule("./src/api.ts");
const i18nMod = await server.ssrLoadModule("./src/i18n.ts");
const i18n = i18nMod.default;
const { api, MULTI_HOP_MUTATION_TIMEOUT_MS, RequestTimeoutError } = apiMod;

test.after(() => server.close());

test("api.cancelSubtitles uses MULTI_HOP_MUTATION_TIMEOUT_MS (45,000 ms)", async () => {
  assert.equal(MULTI_HOP_MUTATION_TIMEOUT_MS, 45_000);

  const src = fs.readFileSync(path.join(FRONTEND_ROOT, "src/api.ts"), "utf8");
  assert.match(
    src,
    /cancelSubtitles:\s*\(requestId:\s*number\)\s*=>[\s\S]*?\/subtitles\/\$\{requestId\}\/cancel[\s\S]*?MULTI_HOP_MUTATION_TIMEOUT_MS/,
    "api.cancelSubtitles must pass MULTI_HOP_MUTATION_TIMEOUT_MS",
  );

  // Runtime verification: ensure the abort timer is scheduled with 45,000 ms.
  const origSetTimeout = globalThis.setTimeout;
  const origFetch = globalThis.fetch;
  const observedDelays = [];
  globalThis.setTimeout = (fn, ms, ...args) => {
    observedDelays.push(ms);
    return origSetTimeout(fn, ms, ...args);
  };
  globalThis.fetch = async (_url, init) => {
    assert.equal(init?.method, "POST");
    return new Response(
      JSON.stringify({
        ok: true,
        partial: true,
        cancelled_count: 2,
        failed_count: 1,
        cancelled_seasons: [1, 2],
        failed_seasons: [3],
        message: "Cancelled 2 seasons, but could not cancel S3.",
        request: { id: 42, title: "Severance", status: "translating" },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };

  try {
    const res = await api.cancelSubtitles(42);
    assert.equal(res.ok, true);
    assert.equal(res.partial, true);
    assert.deepEqual(res.cancelled_seasons, [1, 2]);
    assert.deepEqual(res.failed_seasons, [3]);
    assert.ok(
      observedDelays.includes(45_000),
      `Expected a 45,000 ms timeout for cancelSubtitles, saw: ${JSON.stringify(observedDelays)}`,
    );
  } finally {
    globalThis.setTimeout = origSetTimeout;
    globalThis.fetch = origFetch;
  }
});

test("api.mySubtitles returns ServiceHealthMeta including optional retry_after", async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({
        configured: true,
        language: "el",
        requests: [],
        degraded: { omnisub: "Temporarily unavailable" },
        maintenance: [],
        retry_after: 25,
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );

  try {
    const res = await api.mySubtitles({ force: true });
    assert.equal(res.configured, true);
    assert.deepEqual(res.degraded, { omnisub: "Temporarily unavailable" });
    assert.deepEqual(res.maintenance, []);
    assert.equal(res.retry_after, 25);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("Subtitles.tsx wires non-blocking maintenance/degraded banners and partial cancel toast in EN and EL", async () => {
  const src = fs.readFileSync(path.join(FRONTEND_ROOT, "src/pages/Subtitles.tsx"), "utf8");
  assert.match(src, /subtitles\.requestsMaintenanceBanner/);
  assert.match(src, /subtitles\.requestsDegradedBanner/);
  assert.match(src, /subtitles\.requestsDegradedRetryBanner/);
  assert.match(src, /subtitles\.partialCancelToast/);
  assert.match(src, /if\s*\(res\.partial\)/);

  for (const lng of ["en", "el"]) {
    await i18n.changeLanguage(lng);
    const t = i18n.t.bind(i18n);
    const maint = t("subtitles.requestsMaintenanceBanner", { services: "Omnisub" });
    const degraded = t("subtitles.requestsDegradedBanner", { services: "Omnisub" });
    const retry = t("subtitles.requestsDegradedRetryBanner", { services: "Omnisub", seconds: 30 });
    const partial = t("subtitles.partialCancelToast");

    assert.ok(maint.includes("Omnisub"));
    assert.ok(degraded.includes("Omnisub"));
    assert.ok(retry.includes("Omnisub") && retry.includes("30"));
    assert.ok(partial.length > 0);
    if (lng === "el") {
      assert.match(maint, /[\u0370-\u03FF]/);
      assert.match(degraded, /[\u0370-\u03FF]/);
      assert.match(retry, /[\u0370-\u03FF]/);
      assert.match(partial, /[\u0370-\u03FF]/);
    }
  }
});
