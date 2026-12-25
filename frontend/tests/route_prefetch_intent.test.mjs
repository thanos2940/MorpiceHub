import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { createServer } from "vite";

// Regression tests for:
// 1. Unified route prefetch registry (frontend/src/prefetch.ts)
// 2. Query-aware cold boot prefetching for /admin?tab=*, /status, and /subtitles
// 3. Intent prefetching (desktop hover debounce, focus, touch-start, mobile swipe)
// 4. Guardrails: offline, saveData, signedInHint, admin role, active route skip, cooldowns

const server = await createServer({
  server: { middlewareMode: true, hmr: false, ws: false },
  optimizeDeps: { noDiscovery: true },
  appType: "custom",
  logLevel: "silent",
});

globalThis.window ??= globalThis;
let isDesktop = true;
globalThis.window.matchMedia = () => ({
  matches: isDesktop,
  addEventListener() {},
  removeEventListener() {},
});

const apiMod = await server.ssrLoadModule("./src/api.ts");
const appConfigMod = await server.ssrLoadModule("./src/appConfig.ts");
const prefetchMod = await server.ssrLoadModule("./src/prefetch.ts");
const prefetchAdminMod = await server.ssrLoadModule("./src/prefetchAdmin.ts");

test.after(() => server.close());

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function normalizeApiUrl(url) {
  return String(url).replace(/^\/hub/, "");
}

function mockPayloadForPath(url) {
  if (url.endsWith("/api/auth/me")) return { id: 1, username: "alice", role: "admin", locale: "en" };
  if (url.endsWith("/api/config")) return { app_name: "MorpiceHub", owner_name: "Thanos", default_locale: "en" };
  if (url.endsWith("/api/subtitles/unseen")) return { unseen: 0 };
  if (url.endsWith("/api/chat/conversations")) return { conversations: [] };
  if (url.endsWith("/api/status/me")) return { available: true, sessions: [] };
  if (url.endsWith("/api/status/downloads")) return { available: true, downloads: [] };
  if (url.endsWith("/api/requests/me")) return { requests: [], has_more: false };
  if (url.endsWith("/api/requests/leaving-soon")) return { configured: true, items: [] };
  if (url.endsWith("/api/subtitles/me")) return { configured: true, language: "el", requests: [] };
  if (url.endsWith("/api/subtitles/recent")) return { items: [], degraded: {}, maintenance: [] };
  if (url.endsWith("/api/admin/summary")) return { open_escalations: 1, pending_approvals: 2, active_streams: 1 };
  if (url.endsWith("/api/admin/overview")) {
    return {
      open_escalations: 1,
      unresolved_escalations: 1,
      pending_approvals: 2,
      stuck_downloads: 0,
      active_streams: 1,
      services: { plex: { configured: true, reachable: true, maintenance: false } },
      disks: [],
      arr_health: { radarr: [], sonarr: [] },
    };
  }
  if (url.endsWith("/api/admin/escalations")) return { escalations: [] };
  if (url.endsWith("/api/admin/approvals")) return { configured: true, approvals: [] };
  if (url.endsWith("/api/admin/downloads")) return { available: true, downloads: [] };
  if (url.endsWith("/api/admin/sessions")) return { available: true, sessions: [] };
  if (url.endsWith("/api/admin/quotas")) return { configured: true, users: [] };
  if (url.endsWith("/api/admin/users")) return { users: [] };
  if (url.endsWith("/api/admin/plex/libraries")) return { configured: true, libraries: [] };
  if (url.endsWith("/api/admin/shared-mutations")) return { mutations: [] };
  if (url.endsWith("/api/admin/requests")) return { requests: [] };
  if (url.endsWith("/api/status/integrations")) return {};
  throw new Error(`Unexpected URL in test: ${url}`);
}

function withCleanEnv(fn) {
  return async () => {
    const prevFetch = globalThis.fetch;
    apiMod.clearApiCache();
    appConfigMod.resetAppConfigCache();
    prefetchMod.resetPrefetchCooldowns();
    try {
      await fn();
    } finally {
      globalThis.fetch = prevFetch;
      apiMod.clearApiCache();
      appConfigMod.resetAppConfigCache();
      prefetchMod.resetPrefetchCooldowns();
    }
  };
}

test("resolveAdminTab parses valid ?tab= params, defaults to escalations, and maps /status to streams", () => {
  assert.equal(prefetchAdminMod.resolveAdminTab("/admin", ""), "escalations");
  assert.equal(prefetchAdminMod.resolveAdminTab("/admin", "?tab=invalid"), "escalations");
  assert.equal(prefetchAdminMod.resolveAdminTab("/admin", "?foo=bar"), "escalations");
  assert.equal(prefetchAdminMod.resolveAdminTab("/admin", "?tab=approvals"), "approvals");
  assert.equal(prefetchAdminMod.resolveAdminTab("/admin", "?tab=downloads"), "downloads");
  assert.equal(prefetchAdminMod.resolveAdminTab("/admin", "?tab=streams"), "streams");
  assert.equal(prefetchAdminMod.resolveAdminTab("/admin", "?tab=quotas"), "quotas");
  assert.equal(prefetchAdminMod.resolveAdminTab("/admin", "?tab=users"), "users");
  assert.equal(prefetchAdminMod.resolveAdminTab("/admin", "?tab=mutations"), "mutations");
  assert.equal(prefetchAdminMod.resolveAdminTab("/admin", "?tab=requests"), "requests");
  assert.equal(prefetchAdminMod.resolveAdminTab("/admin", "?tab=integrations"), "integrations");
  assert.equal(prefetchAdminMod.resolveAdminTab("/admin?tab=approvals"), "approvals");
  assert.equal(prefetchAdminMod.resolveAdminTab("/status", ""), "streams");
  assert.equal(prefetchAdminMod.resolveAdminTab("/status", "?tab=approvals"), "streams");
  assert.equal(prefetchAdminMod.resolveAdminTab("/requests", "?tab=approvals"), null);
});

test(
  "cold boot on /admin, /admin?tab=<tab>, /status, and /subtitles prefetches active endpoints and lazy tab chunks in parallel with auth",
  withCleanEnv(async () => {
    const cases = [
      {
        pathname: "/subtitles",
        search: "",
        expectedUrls: ["/api/auth/me", "/api/config", "/api/subtitles/me", "/api/subtitles/recent"],
        expectedTabChunks: [],
      },
      {
        pathname: "/admin",
        search: "",
        expectedUrls: [
          "/api/auth/me",
          "/api/config",
          "/api/subtitles/unseen",
          "/api/admin/summary",
          "/api/admin/escalations",
        ],
        expectedTabChunks: [],
      },
      {
        pathname: "/admin",
        search: "?tab=unknown",
        expectedUrls: [
          "/api/auth/me",
          "/api/config",
          "/api/subtitles/unseen",
          "/api/admin/summary",
          "/api/admin/escalations",
        ],
        expectedTabChunks: [],
      },
      {
        pathname: "/admin",
        search: "?tab=approvals",
        expectedUrls: [
          "/api/auth/me",
          "/api/config",
          "/api/subtitles/unseen",
          "/api/admin/summary",
          "/api/admin/approvals",
        ],
        expectedTabChunks: ["approvals"],
      },
      {
        pathname: "/admin",
        search: "?tab=users",
        expectedUrls: [
          "/api/auth/me",
          "/api/config",
          "/api/subtitles/unseen",
          "/api/admin/summary",
          "/api/admin/users",
          "/api/admin/plex/libraries",
        ],
        expectedTabChunks: ["users"],
      },
      {
        pathname: "/admin",
        search: "?tab=integrations",
        expectedUrls: [
          "/api/auth/me",
          "/api/config",
          "/api/subtitles/unseen",
          "/api/admin/summary",
          "/api/status/integrations",
        ],
        expectedTabChunks: ["integrations"],
      },
      {
        pathname: "/admin",
        search: "?tab=streams",
        expectedUrls: [
          "/api/auth/me",
          "/api/config",
          "/api/subtitles/unseen",
          "/api/admin/overview",
          "/api/admin/sessions",
        ],
        expectedTabChunks: ["streams"],
      },
      {
        pathname: "/status",
        search: "",
        expectedUrls: [
          "/api/auth/me",
          "/api/config",
          "/api/subtitles/unseen",
          "/api/admin/overview",
          "/api/admin/sessions",
        ],
        expectedTabChunks: ["streams"],
      },
    ];

    for (const tc of cases) {
      apiMod.clearApiCache();
      appConfigMod.resetAppConfigCache();
      const fetches = [];
      const tabChunks = [];
      const tabChunkPrefetchers = Object.fromEntries(
        ["approvals", "downloads", "streams", "quotas", "users", "mutations", "requests", "integrations"].map(
          (name) => [
            name,
            async () => {
              tabChunks.push(name);
            },
          ],
        ),
      );

      globalThis.fetch = async (url) => {
        const path = normalizeApiUrl(url);
        fetches.push(path);
        return jsonResponse(mockPayloadForPath(path));
      };

      await Promise.all([
        apiMod.api.me(),
        prefetchMod.prefetchBootData(tc.pathname, tc.search, {
          signedInHint: true,
          online: true,
          saveData: false,
          tabChunkPrefetchers,
        }),
      ]);

      assert.deepEqual(
        new Set(fetches),
        new Set(tc.expectedUrls),
        `Unexpected boot fetches for ${tc.pathname}${tc.search}`,
      );
      assert.deepEqual(
        tabChunks,
        tc.expectedTabChunks,
        `Unexpected lazy tab chunks for ${tc.pathname}${tc.search}`,
      );
    }
  }),
);

test(
  "prefetchRouteIntent warms route chunk and primary GETs, respects admin role, active route skip, and per-route cooldown",
  withCleanEnv(async () => {
    const fetches = [];
    const chunks = [];
    const tabChunks = [];
    let fakeNow = 10_000;

    globalThis.fetch = async (url) => {
      const path = normalizeApiUrl(url);
      fetches.push(path);
      return jsonResponse(mockPayloadForPath(path));
    };

    const chunkPrefetchers = {
      chat: async () => chunks.push("chat"),
      requests: async () => chunks.push("requests"),
      subtitles: async () => chunks.push("subtitles"),
      admin: async () => chunks.push("admin"),
      account: async () => chunks.push("account"),
      guides: async () => chunks.push("guides"),
    };
    const tabChunkPrefetchers = {
      streams: async () => tabChunks.push("streams"),
      approvals: async () => tabChunks.push("approvals"),
    };

    // 1. Active route skip: hovering /requests while on /requests fires nothing.
    const skipped = prefetchMod.prefetchRouteIntent("/requests", {
      currentPathname: "/requests",
      signedInHint: true,
      online: true,
      saveData: false,
      now: () => fakeNow,
      chunkPrefetchers,
      tabChunkPrefetchers,
    });
    assert.equal(skipped, null);
    assert.deepEqual(fetches, []);
    assert.deepEqual(chunks, []);

    // 2. Non-admin user cannot prefetch /admin or /status on navigation intent.
    const nonAdmin = prefetchMod.prefetchRouteIntent("/admin?tab=approvals", {
      isAdmin: false,
      currentPathname: "/",
      signedInHint: true,
      online: true,
      saveData: false,
      now: () => fakeNow,
      chunkPrefetchers,
      tabChunkPrefetchers,
    });
    assert.equal(nonAdmin, null);
    assert.deepEqual(fetches, []);
    assert.deepEqual(chunks, []);

    // 3. Intent on /subtitles warms Subtitles chunk + /subtitles/me + /subtitles/recent.
    await prefetchMod.prefetchRouteIntent("/subtitles", {
      currentPathname: "/",
      signedInHint: true,
      online: true,
      saveData: false,
      now: () => fakeNow,
      chunkPrefetchers,
      tabChunkPrefetchers,
    });
    assert.deepEqual(chunks, ["subtitles"]);
    assert.deepEqual(new Set(fetches), new Set(["/api/subtitles/me", "/api/subtitles/recent"]));

    // 4. Within LIVE cooldown (4000ms), repeated intent skips speculative GETs.
    fetches.length = 0;
    apiMod.clearApiCache();
    fakeNow += 2_000;
    await prefetchMod.prefetchRouteIntent("/subtitles", {
      currentPathname: "/",
      signedInHint: true,
      online: true,
      saveData: false,
      now: () => fakeNow,
      chunkPrefetchers,
      tabChunkPrefetchers,
    });
    assert.deepEqual(fetches, [], "Within per-route cooldown, speculative data fetches must be suppressed");

    // 5. After cooldown expires (>= 4000ms), intent prefetches data again.
    fakeNow += 2_500;
    await prefetchMod.prefetchRouteIntent("/subtitles", {
      currentPathname: "/",
      signedInHint: true,
      online: true,
      saveData: false,
      now: () => fakeNow,
      chunkPrefetchers,
      tabChunkPrefetchers,
    });
    assert.deepEqual(new Set(fetches), new Set(["/api/subtitles/me", "/api/subtitles/recent"]));

    // 6. Admin user intent on /status warms Admin + StreamsTab chunks + overview + sessions.
    fetches.length = 0;
    chunks.length = 0;
    tabChunks.length = 0;
    await prefetchMod.prefetchRouteIntent("/status", {
      isAdmin: true,
      currentPathname: "/",
      signedInHint: true,
      online: true,
      saveData: false,
      now: () => fakeNow,
      chunkPrefetchers,
      tabChunkPrefetchers,
    });
    assert.deepEqual(chunks, ["admin"]);
    assert.deepEqual(tabChunks, ["streams"]);
    assert.deepEqual(new Set(fetches), new Set(["/api/admin/overview", "/api/admin/sessions"]));
  }),
);

test(
  "offline mode, saveData mode, and signed-out state suppress speculative API prefetches without throwing",
  withCleanEnv(async () => {
    const fetches = [];
    globalThis.fetch = async (url) => {
      fetches.push(normalizeApiUrl(url));
      return jsonResponse(mockPayloadForPath(normalizeApiUrl(url)));
    };

    assert.equal(
      prefetchMod.prefetchBootData("/subtitles", "", { signedInHint: true, online: false, saveData: false }),
      null,
    );
    assert.equal(
      prefetchMod.prefetchBootData("/subtitles", "", { signedInHint: true, online: true, saveData: true }),
      null,
    );
    assert.equal(
      prefetchMod.prefetchRouteIntent("/requests", { signedInHint: true, online: false, saveData: false }),
      null,
    );
    assert.equal(
      prefetchMod.prefetchRouteIntent("/requests", { signedInHint: true, online: true, saveData: true }),
      null,
    );
    assert.equal(
      prefetchMod.prefetchRouteIntent("/requests", { signedInHint: false, online: true, saveData: false }),
      null,
    );
    assert.deepEqual(fetches, []);

    // Speculative rejections are swallowed silently without throwing or unhandled rejections.
    globalThis.fetch = async () => {
      throw new Error("network down");
    };
    await assert.doesNotReject(() =>
      prefetchMod.prefetchRouteIntent("/subtitles", {
        signedInHint: true,
        online: true,
        saveData: false,
        chunkPrefetchers: {
          subtitles: async () => {
            throw new Error("chunk failed");
          },
        },
      }),
    );
  }),
);

test("hover debounce controller cancels rapid pointer sweeps before threshold with zero speculative calls", async () => {
  const triggered = [];
  const controller = prefetchMod.createHoverPrefetchController(50);

  // Rapid sweep: enter /requests, leave at 15ms, enter /subtitles, leave at 15ms.
  controller.schedule("/requests", (target) => triggered.push(target));
  await new Promise((r) => setTimeout(r, 15));
  controller.cancel("/requests");
  controller.schedule("/subtitles", (target) => triggered.push(target));
  await new Promise((r) => setTimeout(r, 15));
  controller.cancel("/subtitles");

  // Wait past debounce threshold: zero calls must have fired.
  await new Promise((r) => setTimeout(r, 70));
  assert.deepEqual(triggered, []);

  // Pausing on /guides fires once after threshold.
  controller.schedule("/guides", (target) => triggered.push(target));
  await new Promise((r) => setTimeout(r, 70));
  assert.deepEqual(triggered, ["/guides"]);
});

test("Layout.tsx and App.tsx wire unified intent prefetch handlers onto desktop sidebar, mobile tab bar, and useTabSwipe", () => {
  const layoutSrc = fs.readFileSync("./src/components/Layout.tsx", "utf-8");
  const appSrc = fs.readFileSync("./src/App.tsx", "utf-8");

  // App.tsx routes prefetchTabRoute through prefetchRouteIntent.
  assert.match(
    appSrc,
    /function prefetchTabRoute\([\s\S]*?void prefetchRouteIntent\(pathname,\s*options\);/,
    "App.tsx prefetchTabRoute must delegate to unified prefetchRouteIntent",
  );

  // Layout.tsx defines debounced hover + immediate focus/touchStart handlers and passes triggerPrefetch to useTabSwipe.
  assert.match(layoutSrc, /onPointerEnter:/, "Layout.tsx must attach onPointerEnter for hover prefetching");
  assert.match(layoutSrc, /onPointerLeave:/, "Layout.tsx must attach onPointerLeave to cancel hover debounce");
  assert.match(layoutSrc, /onFocus:/, "Layout.tsx must attach onFocus for keyboard focus prefetching");
  assert.match(layoutSrc, /onTouchStart:/, "Layout.tsx must attach onTouchStart for mobile tap prefetching");
  assert.match(
    layoutSrc,
    /swipeStateRef\.current = \{[\s\S]*?prefetch:\s*triggerPrefetch,/,
    "Layout.tsx must pass unified triggerPrefetch into the tab-swipe state",
  );

  // All 5 NavLink groups in Layout.tsx (brand, sidebar items, sidebar account, mobile tabs, mobile account)
  // must spread getNavPrefetchHandlers(...).
  const handlerSpreads = layoutSrc.match(/\{\.\.\.getNavPrefetchHandlers\([^)]+\)\}/g) ?? [];
  assert.equal(
    handlerSpreads.length,
    5,
    `Expected 5 NavLink groups in Layout.tsx to wire getNavPrefetchHandlers, found ${handlerSpreads.length}`,
  );
});
