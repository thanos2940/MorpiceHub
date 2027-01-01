import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.resolve(__dirname, "../src");

globalThis.window ??= globalThis;
globalThis.window.matchMedia ??= () => ({
  matches: true,
  addEventListener() {},
  removeEventListener() {},
});

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeHealthyOverview(overrides = {}) {
  return {
    open_escalations: 3,
    unresolved_escalations: 4,
    pending_approvals: 2,
    stuck_downloads: 1,
    active_streams: 5,
    services: {
      plex: { configured: true, reachable: true, maintenance: false },
      radarr: { configured: true, reachable: true, maintenance: true },
      tautulli: { configured: true, reachable: true, maintenance: false },
    },
    disks: [],
    arr_health: { radarr: [], sonarr: [] },
    degraded: {},
    ...overrides,
  };
}

let server;
let apiMod;
let prefetchMod;
let appConfigMod;

before(async () => {
  server = await createServer({
    server: { middlewareMode: true, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true },
    appType: "custom",
    logLevel: "silent",
  });
  apiMod = await server.ssrLoadModule("./src/api.ts");
  prefetchMod = await server.ssrLoadModule("./src/prefetch.ts");
  appConfigMod = await server.ssrLoadModule("./src/appConfig.ts");
});

after(async () => {
  await server?.close();
});

const REAL_DATE_NOW = Date.now;
const REAL_FETCH = globalThis.fetch;

describe("Admin overview-to-summary cache projection and refresh", () => {
  let now;

  beforeEach(() => {
    now = 1_700_000_000_000;
    Date.now = () => now;
    apiMod.clearApiCache();
    appConfigMod.resetAppConfigCache();
    prefetchMod.resetPrefetchCooldowns();
  });

  after(() => {
    Date.now = REAL_DATE_NOW;
    globalThis.fetch = REAL_FETCH;
  });

  it("projectOverviewToSummary copies counts, degraded, and derives maintenance booleans from valid services", () => {
    const overview = makeHealthyOverview({
      degraded: { pulsarr: "timeout" },
    });
    const projected = apiMod.projectOverviewToSummary(overview);
    assert.deepEqual(projected, {
      open_escalations: 3,
      pending_approvals: 2,
      stuck_downloads: 1,
      active_streams: 5,
      degraded: { pulsarr: "timeout" },
      maintenance: {
        plex: false,
        radarr: true,
        tautulli: false,
      },
    });
  });

  it("projectOverviewToSummary preserves existing maintenance and never writes an empty map on invalid or degraded services", () => {
    const existing = { radarr: true, plex: false };

    // Empty services object
    const fromEmpty = apiMod.projectOverviewToSummary(
      makeHealthyOverview({ services: {} }),
      existing,
    );
    assert.deepEqual(fromEmpty.maintenance, existing);

    // Without existing maintenance, omits maintenance instead of writing {}
    const fromEmptyNoExisting = apiMod.projectOverviewToSummary(
      makeHealthyOverview({ services: {} }),
    );
    assert.equal(fromEmptyNoExisting.maintenance, undefined);

    // Degraded services payload (configured + unreachable)
    const fromDegradedServices = apiMod.projectOverviewToSummary(
      makeHealthyOverview({
        services: {
          radarr: { configured: true, reachable: false, maintenance: false },
          tautulli: { configured: true, reachable: true, maintenance: false },
        },
      }),
      existing,
    );
    assert.deepEqual(fromDegradedServices.maintenance, existing);
  });

  it("writing /admin/overview cross-populates /admin/summary, notifies subscribers, and avoids network on subsequent adminSummary()", async () => {
    const fetches = [];
    const overview = makeHealthyOverview();
    globalThis.fetch = async (url) => {
      fetches.push(String(url));
      if (String(url).endsWith("/api/admin/overview")) {
        return jsonResponse(overview);
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    const summaryEvents = [];
    const unsub = apiMod.subscribeApiCache("/admin/summary", (data) => {
      summaryEvents.push(data);
    });
    try {
      await apiMod.api.adminOverview();

      assert.equal(fetches.length, 1);
      assert.equal(summaryEvents.length, 1);
      assert.deepEqual(summaryEvents[0], {
        open_escalations: 3,
        pending_approvals: 2,
        stuck_downloads: 1,
        active_streams: 5,
        degraded: {},
        maintenance: {
          plex: false,
          radarr: true,
          tautulli: false,
        },
      });
      assert.deepEqual(apiMod.peekApiCache("/admin/summary"), summaryEvents[0]);
      assert.deepEqual(apiMod.peekApiCache("/admin/attention"), {
        open_escalations: 3,
        pending_approvals: 2,
      });
      assert.deepEqual(apiMod.peekApiCache("/status/integrations"), overview.services);

      // Subsequent adminSummary() within TTL serves the projected cache with zero network calls.
      const summary = await apiMod.api.adminSummary({ revalidate: "await" });
      assert.deepEqual(summary, summaryEvents[0]);
      assert.equal(fetches.length, 1, "adminSummary() must hit fresh cache populated by adminOverview()");
    } finally {
      unsub();
    }
  });

  it("fetching /admin/overview with degraded services bypasses overview cache and preserves existing /admin/summary", async () => {
    apiMod.setApiCache("/admin/summary", {
      open_escalations: 1,
      pending_approvals: 0,
      stuck_downloads: 0,
      active_streams: 0,
      degraded: {},
      maintenance: { radarr: true, plex: false },
    });

    const degradedServicesOverview = makeHealthyOverview({
      open_escalations: 4,
      services: {
        plex: { configured: true, reachable: false, maintenance: false },
      },
    });
    globalThis.fetch = async (url) => {
      if (String(url).endsWith("/api/admin/overview")) {
        return jsonResponse(degradedServicesOverview);
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    await apiMod.api.adminOverview();

    assert.equal(apiMod.peekApiCache("/admin/overview"), undefined);
    const cachedSummary = apiMod.peekApiCache("/admin/summary");
    assert.equal(cachedSummary.open_escalations, 1);
    assert.deepEqual(
      cachedSummary.maintenance,
      { radarr: true, plex: false },
      "degraded overview.services must not overwrite /admin/summary maintenance flags",
    );
    assert.equal(apiMod.peekApiCache("/status/integrations"), undefined);
  });

  it("unchanged /admin/overview refresh refreshes fetchedAt on /admin/summary and /admin/attention", async () => {
    const fetches = [];
    const overview = makeHealthyOverview();
    globalThis.fetch = async (url) => {
      fetches.push(String(url));
      if (String(url).endsWith("/api/admin/overview")) {
        return jsonResponse(overview);
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    // Initial write at t = 0
    await apiMod.api.adminOverview();
    assert.equal(fetches.length, 1);

    // Advance past LIVE ttlMs (4_000ms) to t = 5_000ms and fetch identical overview
    now += 5_000;
    await apiMod.api.adminOverview({ revalidate: "await" });
    assert.equal(fetches.length, 2);

    // Advance 1_000ms (t = 6_000ms): /admin/summary and /admin/attention must still be fresh
    // because refreshCacheEntry bumped their fetchedAt to t = 5_000ms.
    now += 1_000;
    const cachedSummary = await apiMod.api.adminSummary({ revalidate: "await" });
    const cachedAttention = await apiMod.api.adminAttention({ revalidate: "await" });
    assert.equal(cachedSummary.open_escalations, 3);
    assert.equal(cachedAttention.pending_approvals, 2);
    assert.equal(
      fetches.length,
      2,
      "refreshed /admin/summary and /admin/attention must serve from fresh cache without network calls",
    );
  });
});

describe("Streams prefetching and Admin.tsx unified shell polling", () => {
  beforeEach(() => {
    apiMod.clearApiCache();
    appConfigMod.resetAppConfigCache();
    prefetchMod.resetPrefetchCooldowns();
  });

  after(() => {
    globalThis.fetch = REAL_FETCH;
  });

  it("prefetchBootData and prefetchRouteIntent for /admin?tab=streams warm overview, summary, attention, and integrations from one overview fetch", async () => {
    const fetches = [];
    const overview = makeHealthyOverview();
    globalThis.fetch = async (url) => {
      const u = String(url).replace(/^\/hub/, "");
      fetches.push(u);
      if (u.endsWith("/api/config")) {
        return jsonResponse({ app_name: "MorpiceHub", owner_name: "Thanos", default_locale: "en" });
      }
      if (u.endsWith("/api/subtitles/unseen")) return jsonResponse({ unseen: 0 });
      if (u.endsWith("/api/admin/overview")) return jsonResponse(overview);
      if (u.endsWith("/api/admin/sessions")) return jsonResponse({ available: true, sessions: [], server_load: null });
      throw new Error(`Unexpected fetch: ${u}`);
    };

    await prefetchMod.prefetchBootData("/admin", "?tab=streams", {
      signedInHint: true,
      online: true,
      saveData: false,
      tabChunkPrefetchers: { streams: async () => {} },
    });

    assert.ok(fetches.some((u) => u.endsWith("/api/admin/overview")));
    assert.ok(fetches.some((u) => u.endsWith("/api/admin/sessions")));
    assert.equal(
      fetches.some((u) => u.endsWith("/api/admin/summary")),
      false,
      "Streams boot prefetch must not request /api/admin/summary",
    );
    assert.ok(apiMod.peekApiCache("/admin/overview"));
    assert.ok(apiMod.peekApiCache("/admin/summary"));
    assert.ok(apiMod.peekApiCache("/admin/attention"));
    assert.ok(apiMod.peekApiCache("/status/integrations"));

    // Route intent prefetch for /admin?tab=streams also skips /api/admin/summary
    fetches.length = 0;
    apiMod.clearApiCache();
    prefetchMod.resetPrefetchCooldowns();

    await prefetchMod.prefetchRouteIntent("/admin?tab=streams", {
      isAdmin: true,
      currentPathname: "/",
      signedInHint: true,
      online: true,
      saveData: false,
      chunkPrefetchers: { admin: async () => {} },
      tabChunkPrefetchers: { streams: async () => {} },
    });

    assert.deepEqual(new Set(fetches), new Set(["/api/admin/overview", "/api/admin/sessions"]));
    assert.ok(apiMod.peekApiCache("/admin/summary"));
  });

  it("Admin.tsx unifies 60s shell polling, triggers one-shot loadOverview on switch to streams, and includes shellSummary in sectionGroups deps", () => {
    const adminSrc = fs.readFileSync(path.join(srcDir, "pages/Admin.tsx"), "utf8");

    assert.doesNotMatch(adminSrc, /const pollSummary =/, "Admin.tsx must not keep a separate pollSummary hook");
    assert.doesNotMatch(adminSrc, /const pollOverview =/, "Admin.tsx must not keep a separate pollOverview hook");
    assert.match(
      adminSrc,
      /const pollShell = useCallback\([\s\S]*?if \(tabRef\.current === "streams"\) \{\s*await loadOverview\(false, signal, "await"\);\s*\} else \{\s*await loadSummary\(false, signal, "await"\);\s*\}/,
      "pollShell must dispatch to loadOverview on streams and loadSummary on all other tabs",
    );
    assert.match(
      adminSrc,
      /if \(tab === "streams" && prev !== null && prev !== "streams" && !sessionExpiredRef\.current\) \{\s*overviewController = new AbortController\(\);\s*void loadOverview\(false, overviewController\.signal\);\s*\}/,
      "Switching from another tab to streams must trigger a one-shot loadOverview without adding a second timer",
    );
    assert.match(
      adminSrc,
      /const refreshActiveTab = useCallback\(async \(\) => \{\s*const shellTask = tab === "streams" \? loadOverview\(true\) : loadSummary\(true\);\s*await Promise\.all\(\[shellTask, loadTab\(tab, true\)\]\);/,
      "refreshActiveTab must not call loadSummary(true) on streams",
    );
    assert.match(
      adminSrc,
      /const handleRetryStreams = useCallback\(\(\) => \{\s*void Promise\.all\(\[loadTab\("streams", true\), loadOverview\(true\)\]\);\s*\}, \[loadTab, loadOverview\]\);/,
      "handleRetryStreams must not call loadSummary(true)",
    );
    assert.match(
      adminSrc,
      /return \{ sectionGroups: groups, tabs: flatTabs, tabIndexByKey: indexByKey \};\s*\}, \[t, shellSummary, approvalsDegraded, streamsDegraded, downloadsDegraded\]\);/,
      "sectionGroups memo must depend on shellSummary so badges update on either summary or overview changes",
    );
  });
});
