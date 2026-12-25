import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { createServer } from "vite";

// Regression tests for parallel config and route data prefetching during auth boot.

const server = await createServer({
  server: { middlewareMode: true },
  appType: "custom",
  logLevel: "silent",
});

globalThis.window ??= globalThis;
let isDesktop = true;
globalThis.window.matchMedia = () => ({ matches: isDesktop, addEventListener() {}, removeEventListener() {} });
const apiMod = await server.ssrLoadModule("./src/api.ts");
const appConfigMod = await server.ssrLoadModule("./src/appConfig.ts");
const appMod = await server.ssrLoadModule("./src/App.tsx");
const authMod = await server.ssrLoadModule("./src/auth.tsx");

test.after(() => server.close());

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function normalizeApiUrl(url) {
  return String(url).replace(/^\/hub/, "");
}

function mockPayloadForPath(url) {
  if (url.endsWith("/api/auth/me")) {
    return { id: 1, username: "alice", role: "admin", locale: "en" };
  }
  if (url.endsWith("/api/config")) {
    return {
      app_name: "MorpiceHub",
      owner_name: "Thanos",
      default_locale: "el",
    };
  }
  if (url.endsWith("/api/subtitles/unseen")) return { unseen: 2 };
  if (url.endsWith("/api/chat/conversations")) {
    return { conversations: [{ id: 11, title: "Buffering help", updated_at: "2026-01-01T00:00:00Z" }] };
  }
  if (url.endsWith("/api/status/playback-checkup")) return { issue: null };
  if (url.endsWith("/api/status/escalations/mine")) return { escalations: [] };
  if (url.endsWith("/api/status/me")) return { available: true, sessions: [] };
  if (url.endsWith("/api/status/downloads")) return { available: true, downloads: [] };
  if (url.endsWith("/api/requests/me")) return { requests: [], has_more: false };
  if (url.endsWith("/api/subtitles/me") || url.endsWith("/api/subtitles/me?read_only=true")) {
    return { configured: true, language: "el", requests: [] };
  }
  if (url.endsWith("/api/subtitles/recent")) return { items: [], degraded: {}, maintenance: [] };
  if (url.endsWith("/api/requests/leaving-soon")) return { configured: true, items: [] };
  if (url.endsWith("/api/admin/summary")) {
    return {
      open_escalations: 1,
      pending_approvals: 2,
      stuck_downloads: 0,
      active_streams: 0,
      degraded: {},
      maintenance: {},
    };
  }
  if (url.endsWith("/api/admin/overview")) {
    return { open_escalations: 1, pending_approvals: 2, active_streams: 0 };
  }
  if (url.endsWith("/api/admin/escalations")) return { escalations: [] };
  if (url.endsWith("/api/admin/approvals")) return { configured: true, approvals: [] };
  if (url.endsWith("/api/admin/sessions")) return { available: true, sessions: [] };
  throw new Error(`Unexpected URL in test: ${url}`);
}

function withCleanFetch(fn) {
  return async () => {
    const prevFetch = globalThis.fetch;
    apiMod.clearApiCache();
    appConfigMod.resetAppConfigCache();
    try {
      await fn();
    } finally {
      globalThis.fetch = prevFetch;
      apiMod.clearApiCache();
      appConfigMod.resetAppConfigCache();
    }
  };
}

test(
  "cold load on / with signed-in hint dispatches auth, config, shell, and Chat GETs in round trip 1 with zero duplicates on mount",
  withCleanFetch(async () => {
    const authGate = createDeferred();
    const dispatchedBeforeAuth = [];
    const allFetches = [];
    let authSettled = false;

    globalThis.fetch = async (url) => {
      const path = normalizeApiUrl(url);
      allFetches.push(path);
      if (!authSettled) dispatchedBeforeAuth.push(path);
      if (path.endsWith("/api/auth/me")) {
        await authGate.promise;
        authSettled = true;
      }
      return jsonResponse(mockPayloadForPath(path));
    };

    // Round trip 1: AuthProvider calls api.me() while App triggers prefetchBootData("/").
    const authPromise = apiMod.api.me();
    const bootPrefetchPromise = appMod.prefetchBootData("/", { signedInHint: true, online: true });

    // All boot + Chat route requests must be dispatched before /api/auth/me resolves.
    assert.deepEqual(
      new Set(dispatchedBeforeAuth),
      new Set([
        "/api/auth/me",
        "/api/config",
        "/api/subtitles/unseen",
        "/api/chat/conversations",
        "/api/status/me",
        "/api/status/downloads",
      ]),
    );
    assert.equal(
      dispatchedBeforeAuth.includes("/api/admin/overview"),
      false,
      "Non-admin route / must never prefetch /api/admin/overview",
    );

    // Wait for non-auth prefetches to settle before auth resolves (worst case for uncached conversations).
    await bootPrefetchPromise;
    authGate.resolve();
    await authPromise;

    const fetchesAfterRoundTrip1 = allFetches.length;
    assert.equal(fetchesAfterRoundTrip1, 6);

    // Simulate Layout + ChatPage mounting right after auth settles:
    // Every endpoint must be served from warm cache, shared config promise, or one-shot slot.
    const config = await appConfigMod.prefetchAppConfig();
    assert.equal(config?.owner_name, "Thanos");
    const unseen = await apiMod.api.unseenSubtitles({ revalidate: "await" });
    assert.equal(unseen.unseen, 2);
    const convs = await apiMod.api.conversations();
    assert.equal(convs.conversations.length, 1);
    assert.equal(convs.conversations[0].id, 11);
    await apiMod.api.myStatus({ revalidate: "await" });
    await apiMod.api.downloads({ revalidate: "await" });

    assert.equal(
      allFetches.length,
      fetchesAfterRoundTrip1,
      "Mounting Layout and ChatPage after boot must issue zero duplicate GETs (1 serial round trip vs 2)",
    );

    // Landing alerts are not part of boot: ChatPage loads them once idle.
    assert.equal(allFetches.some((u) => /playback-checkup|escalations/.test(u)), false);
  }),
);

test(
  "cold load on / on a phone leaves conversation history for when the drawer opens",
  withCleanFetch(async () => {
    const fetches = [];
    globalThis.fetch = async (url) => {
      fetches.push(normalizeApiUrl(url));
      return jsonResponse(mockPayloadForPath(String(url)));
    };
    isDesktop = false;
    try {
      await appMod.prefetchBootData("/", { signedInHint: true, online: true });
    } finally {
      isDesktop = true;
    }
    assert.equal(fetches.includes("/api/chat/conversations"), false);
    assert.ok(fetches.includes("/api/status/me"));
  }),
);

test(
  "cold load on / coalesces in-flight conversations when ChatPage mounts before prefetch settles",
  withCleanFetch(async () => {
    const convGate = createDeferred();
    const fetches = [];

    globalThis.fetch = async (url) => {
      const path = String(url);
      fetches.push(path);
      if (path.endsWith("/api/chat/conversations")) {
        await convGate.promise;
      }
      return jsonResponse(mockPayloadForPath(path));
    };

    const bootPromise = appMod.prefetchBootData("/", { signedInHint: true, online: true });
    assert.equal(fetches.filter((u) => u.endsWith("/api/chat/conversations")).length, 1);

    // ChatPage mounts while /api/chat/conversations is still in flight.
    const chatLoadPromise = apiMod.api.conversations();

    // Coalesced onto the single in-flight fetch.
    assert.equal(fetches.filter((u) => u.endsWith("/api/chat/conversations")).length, 1);

    convGate.resolve();
    const [chatResult] = await Promise.all([chatLoadPromise, bootPromise]);
    assert.equal(chatResult.conversations[0].id, 11);
  }),
);

test(
  "cold loads on /requests, /subtitles, /admin, and /status prefetch only matched endpoints and avoid duplicate GETs on mount",
  withCleanFetch(async () => {
    const routeCases = [
      {
        pathname: "/requests",
        expected: [
          "/api/config",
          "/api/subtitles/unseen",
          "/api/requests/me",
          "/api/subtitles/me?read_only=true",
          "/api/requests/leaving-soon",
        ],
        mountConsumers: async () => {
          await appConfigMod.prefetchAppConfig();
          await apiMod.api.unseenSubtitles({ revalidate: "await" });
          await apiMod.api.myRequests({ revalidate: "await" });
          await apiMod.api.mySubtitles({ readOnly: true });
          await apiMod.api.leavingSoon();
        },
      },
      {
        pathname: "/subtitles",
        expected: ["/api/config", "/api/subtitles/me", "/api/subtitles/recent"],
        mountConsumers: async () => {
          await appConfigMod.prefetchAppConfig();
          await apiMod.api.mySubtitles({ revalidate: "await" });
          await apiMod.api.recentSubtitles();
        },
      },
      {
        pathname: "/admin",
        expected: ["/api/config", "/api/subtitles/unseen", "/api/admin/summary", "/api/admin/escalations"],
        mountConsumers: async () => {
          await appConfigMod.prefetchAppConfig();
          await apiMod.api.unseenSubtitles({ revalidate: "await" });
          await apiMod.api.adminSummary({ revalidate: "await" });
          await apiMod.api.escalations();
        },
      },
      {
        pathname: "/status",
        expected: ["/api/config", "/api/subtitles/unseen", "/api/admin/overview", "/api/admin/sessions"],
        mountConsumers: async () => {
          await appConfigMod.prefetchAppConfig();
          await apiMod.api.unseenSubtitles({ revalidate: "await" });
          await apiMod.api.adminOverview({ revalidate: "await" });
          await apiMod.api.adminSummary({ revalidate: "await" });
          await apiMod.api.adminSessions();
        },
      },
    ];

    for (const tc of routeCases) {
      apiMod.clearApiCache();
      appConfigMod.resetAppConfigCache();
      const fetches = [];
      globalThis.fetch = async (url) => {
        const path = normalizeApiUrl(url);
        fetches.push(path);
        return jsonResponse(mockPayloadForPath(path));
      };

      await appMod.prefetchBootData(tc.pathname, { signedInHint: true, online: true });
      assert.deepEqual(
        new Set(fetches),
        new Set(tc.expected),
        `Unexpected prefetch set for ${tc.pathname}`,
      );

      if (tc.pathname !== "/status") {
        assert.equal(
          fetches.includes("/api/admin/overview"),
          false,
          `${tc.pathname} must never prefetch /api/admin/overview`,
        );
      }

      const countBeforeMount = fetches.length;
      await tc.mountConsumers();
      assert.equal(
        fetches.length,
        countBeforeMount,
        `Mount consumers for ${tc.pathname} must issue zero duplicate GETs`,
      );
    }
  }),
);

test(
  "cold load on /guides, /login, or / without signed-in hint dispatches only /api/auth/me and /api/config",
  withCleanFetch(async () => {
    for (const pathname of ["/guides", "/guides/apple-tv", "/login", "/"]) {
      apiMod.clearApiCache();
      appConfigMod.resetAppConfigCache();
      const fetches = [];
      globalThis.fetch = async (url) => {
        const path = normalizeApiUrl(url);
        fetches.push(path);
        return jsonResponse(mockPayloadForPath(path));
      };

      await Promise.all([
        apiMod.api.me(),
        appMod.prefetchBootData(pathname, { signedInHint: false, online: true }),
      ]);

      assert.deepEqual(
        new Set(fetches),
        new Set(["/api/auth/me", "/api/config"]),
        `Signed-out cold load on ${pathname} must only fetch /api/auth/me and /api/config`,
      );
    }
  }),
);

test(
  "expired session (401) with signed-in hint clears cached prefetched data with zero unhandled rejections",
  withCleanFetch(async () => {
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);

    try {
      const fetches = [];
      globalThis.fetch = async (url) => {
        const path = String(url);
        fetches.push(path);
        if (path.endsWith("/api/config")) {
          return jsonResponse(mockPayloadForPath(path));
        }
        return jsonResponse({ detail: "Not authenticated" }, 401);
      };

      // First seed a warm cache + boot conversations slot to verify 401 clears them.
      apiMod.setApiCache("/subtitles/unseen", { unseen: 5 });

      const authErr = apiMod.api.me().catch((err) => err);
      await appMod.prefetchBootData("/", { signedInHint: true, online: true });
      const settledAuthErr = await authErr;

      assert.equal(settledAuthErr.status, 401);
      assert.equal(apiMod.peekApiCache("/subtitles/unseen"), undefined);
      assert.equal(apiMod.peekApiCache("/chat/conversations"), undefined);

      // Give microtasks a tick to surface any unhandled rejections.
      await new Promise((r) => setTimeout(r, 10));
      assert.deepEqual(unhandled, []);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  }),
);

test(
  "clearApiCache (signOut) clears prefetched conversations",
  withCleanFetch(async () => {
    globalThis.fetch = async (url) => jsonResponse(mockPayloadForPath(String(url)));

    await apiMod.api.conversations();
    assert.ok(apiMod.peekApiCache("/chat/conversations"));
    apiMod.clearApiCache();
    assert.equal(apiMod.peekApiCache("/chat/conversations"), undefined);
  }),
);

test(
  "offline cold load with signed-in hint skips speculative prefetches and preserves shouldHoldOfflineSession",
  withCleanFetch(async () => {
    const fetches = [];
    globalThis.fetch = async (url) => {
      fetches.push(String(url));
      return jsonResponse(mockPayloadForPath(String(url)));
    };

    const result = appMod.prefetchBootData("/", { signedInHint: true, online: false });
    assert.equal(result, null);
    assert.deepEqual(fetches, []);

    assert.equal(appMod.shouldHoldOfflineSession(null, true, "/", true), true);
    assert.equal(appMod.shouldHoldOfflineSession(null, true, "/requests", true), true);
    assert.equal(appMod.shouldHoldOfflineSession(null, true, "/guides", true), false);
    assert.equal(appMod.shouldHoldOfflineSession(null, true, "/", false), false);
  }),
);

test("round-trip measurement: boot prefetch reduces cold-start serial API rounds from 2 to 1 and source wiring stays intact", async () => {
  // Measure serial waves before (without boot prefetch) vs after (with boot prefetch).
  async function measureSerialWaves(withBootPrefetch) {
    apiMod.clearApiCache();
    appConfigMod.resetAppConfigCache();
    let waves = 0;
    let activeFetches = 0;

    globalThis.fetch = async (url) => {
      if (activeFetches === 0) waves += 1;
      activeFetches += 1;
      await Promise.resolve();
      activeFetches -= 1;
      return jsonResponse(mockPayloadForPath(String(url)));
    };

    if (withBootPrefetch) {
      await Promise.all([
        apiMod.api.me(),
        appMod.prefetchBootData("/", { signedInHint: true, online: true }),
      ]);
    } else {
      await apiMod.api.me();
    }

    // Post-auth mount consumers (Layout + ChatPage):
    await Promise.all([
      appConfigMod.prefetchAppConfig(),
      apiMod.api.unseenSubtitles({ revalidate: "await" }),
      apiMod.api.conversations(),
      apiMod.api.myStatus({ revalidate: "await" }),
      apiMod.api.downloads({ revalidate: "await" }),
    ]);

    return waves;
  }

  const prevFetch = globalThis.fetch;
  try {
    const beforeWaves = await measureSerialWaves(false);
    const afterWaves = await measureSerialWaves(true);
    assert.equal(beforeWaves, 2, "Without boot prefetch, cold start requires 2 serial API waves");
    assert.equal(afterWaves, 1, "With boot prefetch, cold start completes in 1 serial API wave");
  } finally {
    globalThis.fetch = prevFetch;
    apiMod.clearApiCache();
    appConfigMod.resetAppConfigCache();
  }

  // Verify App.tsx, appConfig.ts, api.ts, and Chat.tsx wiring so reverting fails this test.
  const appSrc = fs.readFileSync("./src/App.tsx", "utf-8");
  const appConfigSrc = fs.readFileSync("./src/appConfig.ts", "utf-8");
  const chatSrc = fs.readFileSync("./src/pages/Chat.tsx", "utf-8");
  const apiSrc = fs.readFileSync("./src/api.ts", "utf-8");

  assert.match(
    appSrc,
    /const\s+hasPrefetchedBootDataRef\s*=\s*useRef\(false\);\s*useEffect\(\(\)\s*=>\s*\{\s*if\s*\(!loading\s*&&\s*hasPrefetchedBootDataRef\.current\)\s*return;\s*hasPrefetchedBootDataRef\.current\s*=\s*true;\s*void\s+prefetchBootData\(location\.pathname,\s*location\.search\);\s*\},\s*\[loading,\s*location\.pathname,\s*location\.search\]\)/,
    "App.tsx must invoke prefetchBootData(location.pathname, location.search) on boot whether loading starts true or false",
  );
  assert.match(
    appConfigSrc,
    /export\s+function\s+prefetchAppConfig/,
    "appConfig.ts must export prefetchAppConfig",
  );
  assert.match(chatSrc, /peekApiCache<[^\n]*\("\/chat\/conversations"\)/, "Chat must hydrate History from the boot cache");
  assert.match(
    apiSrc,
    /sawDone = true;\s*invalidateApiCache\(\["\/chat\/conversations"\]\)/,
    "a finished reply must drop the cached conversation list",
  );
});
