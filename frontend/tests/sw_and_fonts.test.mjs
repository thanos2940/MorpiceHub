import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import {
  SW_CACHE_PLACEHOLDER_TOKEN,
  SW_CACHE_PREFIX,
  stampServiceWorkerCacheVersion,
} from "../scripts/stamp-sw-cache.mjs";

const mainSrc = fs.readFileSync(new URL("../src/main.tsx", import.meta.url), "utf8");
const swSrc = fs.readFileSync(new URL("../public/sw.js", import.meta.url), "utf8");
const indexHtml = fs.readFileSync(new URL("../index.html", import.meta.url), "utf8");
const indexCss = fs.readFileSync(new URL("../src/index.css", import.meta.url), "utf8");
const tailwindConfigSrc = fs.readFileSync(new URL("../tailwind.config.js", import.meta.url), "utf8");

test("main.tsx defers production SW registration until window load with bounded idle timeout", () => {
  assert.match(
    mainSrc,
    /window\.addEventListener\(["']load["']/,
    "Production SW registration must wait for window load",
  );
  assert.match(
    mainSrc,
    /document\.readyState\s*===\s*["']complete["']/,
    "Must handle already-complete document.readyState",
  );
  const idleMatch = mainSrc.match(/requestIdleCallback\([^)]*timeout:\s*(\d+)/);
  assert(idleMatch, "Should schedule SW registration with bounded requestIdleCallback timeout");
  const timeoutMs = Number(idleMatch[1]);
  assert(
    timeoutMs > 0 && timeoutMs < 8000,
    `Idle timeout (${timeoutMs} ms) must be well below push readyRegistration's 8000 ms bound`,
  );
  const fallbackMatch = mainSrc.match(
    /typeof window\.requestIdleCallback === ["']function["'][\s\S]*?else\s*\{[\s\S]*?(?:window\.)?setTimeout\(\s*registerServiceWorker\s*,\s*(\d+)\s*\)/,
  );
  assert(
    fallbackMatch,
    "Should defer SW registration with bounded setTimeout fallback when requestIdleCallback is unavailable",
  );
  const fallbackDelayMs = Number(fallbackMatch[1]);
  assert.strictEqual(fallbackDelayMs, 1500, "setTimeout fallback delay should be 1500 ms");
  assert(
    fallbackDelayMs > 0 && fallbackDelayMs < 8000,
    `Fallback delay (${fallbackDelayMs} ms) must be well below push readyRegistration's 8000 ms bound`,
  );
  assert.match(mainSrc, /window\.addEventListener\(["']focus["'],\s*checkForUpdate\)/);
  assert.match(mainSrc, /document\.addEventListener\(["']visibilitychange["']/);
  assert.match(mainSrc, /navigator\.serviceWorker\.getRegistrations\(\)/);
});

const IMMUTABLE_ASSETS_CACHE = "morpicehub-assets-v1";

test("sw.js uses build-hash placeholder, fetches index.html once with reload, populates canonical shell keys, and caches hashed bundles in IMMUTABLE_ASSETS_CACHE", async () => {
  assert.match(
    swSrc,
    /const CACHE_NAME = "morpicehub-pwa-__BUILD_HASH__";/,
    "CACHE_NAME in public/sw.js must use the build-hash placeholder token",
  );
  assert.match(
    swSrc,
    /const IMMUTABLE_ASSETS_CACHE = "morpicehub-assets-v1";/,
    "IMMUTABLE_ASSETS_CACHE must be defined as a dedicated persistent cache",
  );

  // Execute sw.js in a minimal Worker-like sandbox to test install precaching behavior directly.
  const listeners = {};
  const addedByCache = new Map();
  const fetchedRequests = [];
  const cachedResponsesByCache = new Map([
    [SW_CACHE_PLACEHOLDER_TOKEN, new Map()],
    [
      IMMUTABLE_ASSETS_CACHE,
      new Map([
        [
          "/hub/assets/vendor-Bpfrarll.js",
          { ok: true, status: 200, text: async () => "/* existing vendor */" },
        ],
      ]),
    ],
  ]);

  const indexHtmlBody = `
    <script type="module" src="/hub/assets/index-ABC12345.js"></script>
    <script type="module" src="/hub/assets/vendor-Bpfrarll.js"></script>
    <link rel="stylesheet" href="/hub/assets/index-DEF67890.css" />
  `;

  class FakeRequest {
    constructor(url, init = {}) {
      this.url = url;
      this.cache = init.cache ?? "default";
    }
  }

  function makeHtmlResponse(body) {
    return {
      ok: true,
      status: 200,
      clone() {
        return makeHtmlResponse(body);
      },
      async text() {
        return body;
      },
    };
  }

  function getOrCreateCacheMap(cacheName) {
    if (!cachedResponsesByCache.has(cacheName)) {
      cachedResponsesByCache.set(cacheName, new Map());
    }
    return cachedResponsesByCache.get(cacheName);
  }

  function makeFakeCache(cacheName) {
    const store = getOrCreateCacheMap(cacheName);
    if (!addedByCache.has(cacheName)) {
      addedByCache.set(cacheName, []);
    }
    const addedList = addedByCache.get(cacheName);
    return {
      async add(reqOrUrl) {
        const entry =
          typeof reqOrUrl === "string"
            ? { url: reqOrUrl, cache: "default" }
            : { url: reqOrUrl.url, cache: reqOrUrl.cache };
        addedList.push(entry);
        store.set(entry.url, { ok: true, status: 200 });
      },
      async put(reqOrUrl, response) {
        const key = typeof reqOrUrl === "string" ? reqOrUrl : reqOrUrl.url;
        store.set(key, response);
      },
      async match(reqOrUrl) {
        const key = typeof reqOrUrl === "string" ? reqOrUrl : reqOrUrl.url;
        return store.get(key);
      },
    };
  }

  const sandbox = {
    URL,
    Set,
    Promise,
    console,
    Request: FakeRequest,
    async fetch(reqOrUrl, init = {}) {
      const entry =
        typeof reqOrUrl === "string"
          ? { url: reqOrUrl, cache: init.cache ?? "default" }
          : { url: reqOrUrl.url, cache: reqOrUrl.cache };
      fetchedRequests.push(entry);
      if (entry.url === "/hub/index.html") {
        return makeHtmlResponse(indexHtmlBody);
      }
      throw new Error(`Unexpected fetch during install: ${entry.url}`);
    },
    caches: {
      async open(cacheName) {
        return makeFakeCache(cacheName);
      },
    },
    self: {
      registration: { scope: "https://example.test/hub/" },
      addEventListener(type, fn) {
        listeners[type] = fn;
      },
      skipWaiting() {},
    },
  };
  vm.runInNewContext(swSrc, sandbox);

  assert.strictEqual(typeof listeners.install, "function", "sw.js must register an install handler");
  let waitUntilPromise;
  listeners.install({
    waitUntil(p) {
      waitUntilPromise = p;
    },
  });
  await waitUntilPromise;

  const shellAdded = new Map((addedByCache.get(SW_CACHE_PLACEHOLDER_TOKEN) || []).map((r) => [r.url, r.cache]));
  const assetsAdded = new Map((addedByCache.get(IMMUTABLE_ASSETS_CACHE) || []).map((r) => [r.url, r.cache]));
  const shellCached = cachedResponsesByCache.get(SW_CACHE_PLACEHOLDER_TOKEN);

  // Removed duplicates and large install-only icons must not be precached.
  for (const excluded of [
    "/hub/manifest.json",
    "/hub/apple-touch-icon.png",
    "/hub/icons/icon-512.png",
    "/hub/icons/icon-maskable-192.png",
    "/hub/icons/icon-maskable-512.png",
  ]) {
    assert.strictEqual(shellAdded.has(excluded), false, `${excluded} should not be precached on install`);
  }

  // index.html must be fetched exactly once with cache: "reload"; neither /hub/ nor precache-manifest.json may be fetched during install.
  assert.deepStrictEqual(
    fetchedRequests,
    [{ url: "/hub/index.html", cache: "reload" }],
    "install must fetch only /hub/index.html once with cache: reload (zero precache-manifest.json or lazy chunk requests)",
  );
  assert.strictEqual(
    shellAdded.has("/hub/"),
    false,
    "/hub/ must not be fetched via cache.add during install",
  );
  assert.strictEqual(
    shellAdded.has("/hub/index.html"),
    false,
    "/hub/index.html must not be fetched a second time via cache.add",
  );

  // Both /hub/index.html and /hub/ must be populated in CACHE_NAME via cache.put with cloned responses.
  assert(shellCached.has("/hub/index.html"), "install must cache /hub/index.html via cache.put");
  assert(shellCached.has("/hub/"), "install must cache /hub/ via cache.put");
  assert.strictEqual(await shellCached.get("/hub/index.html").text(), indexHtmlBody);
  assert.strictEqual(await shellCached.get("/hub/").text(), indexHtmlBody);

  // Manifest must still use cache: "reload" in CACHE_NAME.
  assert.strictEqual(
    shellAdded.get("/hub/manifest.webmanifest"),
    "reload",
    '/hub/manifest.webmanifest should use cache: "reload"',
  );

  // Push notification icon and remaining static icons must stay in CACHE_NAME with default cache mode.
  for (const iconUrl of [
    "/hub/icons/icon-192.png",
    "/hub/icons/apple-touch-icon.png",
    "/hub/favicon-32x32.png",
    "/hub/favicon.ico",
  ]) {
    assert.strictEqual(shellAdded.get(iconUrl), "default", `${iconUrl} should reuse HTTP cache (default) in CACHE_NAME`);
  }

  // Hashed /assets/ bundles must be stored in IMMUTABLE_ASSETS_CACHE, not CACHE_NAME.
  assert.strictEqual(
    shellAdded.has("/hub/assets/index-ABC12345.js"),
    false,
    "Hashed JS bundle must not be added to CACHE_NAME",
  );
  assert.strictEqual(
    assetsAdded.get("/hub/assets/index-ABC12345.js"),
    "default",
    "New discovered JS bundle should be added to IMMUTABLE_ASSETS_CACHE",
  );
  assert.strictEqual(
    assetsAdded.get("/hub/assets/index-DEF67890.css"),
    "default",
    "New discovered CSS bundle should be added to IMMUTABLE_ASSETS_CACHE",
  );
  assert.strictEqual(
    assetsAdded.size,
    2,
    "install must precache only new entry bundles from index.html and zero lazy chunks",
  );
  // Regression: already-cached immutable bundle must NOT be re-downloaded on deploy.
  assert.strictEqual(
    assetsAdded.has("/hub/assets/vendor-Bpfrarll.js"),
    false,
    "Unchanged hashed bundle already in IMMUTABLE_ASSETS_CACHE must not be re-fetched via add()",
  );
});

function createSwSandbox({
  swCode = swSrc,
  scope = "https://example.test/hub/",
  origin = "https://example.test",
  existingCaches = ["morpicehub-pwa-v12", SW_CACHE_PLACEHOLDER_TOKEN, IMMUTABLE_ASSETS_CACHE],
  navigationPreload = undefined,
  fetchImpl = async () => {
    throw new Error("unexpected fetch");
  },
  initialCacheEntries = new Map(),
  initialCaches = null,
} = {}) {
  const listeners = {};
  const deletedCaches = [];
  const cacheOpenCalls = [];
  const cacheMatchCalls = [];
  const cachePutCalls = [];
  const cacheDeleteCalls = [];
  const fetchCalls = [];
  let claimed = false;

  const normalizeKey = (reqOrUrl, ignoreSearch = false) => {
    const raw = typeof reqOrUrl === "string" ? reqOrUrl : reqOrUrl.url;
    try {
      const parsed = new URL(raw, origin);
      if (ignoreSearch) {
        parsed.search = "";
      }
      return parsed.href;
    } catch {
      return raw;
    }
  };

  // Named caches map: cacheName -> Map<normalizedHref, Response>
  const cachesMap = new Map();
  for (const name of existingCaches) {
    cachesMap.set(name, new Map());
  }

  if (initialCaches) {
    for (const [cacheName, entries] of Object.entries(initialCaches)) {
      const store = cachesMap.get(cacheName) || new Map();
      for (const [k, v] of entries) {
        store.set(normalizeKey(k), v);
      }
      cachesMap.set(cacheName, store);
    }
  } else if (initialCacheEntries.size > 0) {
    const defaultStore = cachesMap.get(SW_CACHE_PLACEHOLDER_TOKEN) || new Map();
    for (const [k, v] of initialCacheEntries) {
      defaultStore.set(normalizeKey(k), v);
    }
    cachesMap.set(SW_CACHE_PLACEHOLDER_TOKEN, defaultStore);
  }

  function makeCacheHandle(cacheName) {
    if (!cachesMap.has(cacheName)) {
      cachesMap.set(cacheName, new Map());
    }
    const store = cachesMap.get(cacheName);
    return {
      async put(req, res) {
        const rawKey = typeof req === "string" ? req : req.url;
        const key = normalizeKey(rawKey);
        cachePutCalls.push({ cacheName, key: rawKey, normalizedKey: key, res });
        store.set(key, res);
      },
      async match(req, opts = {}) {
        const rawKey = typeof req === "string" ? req : req.url;
        const key = normalizeKey(rawKey, Boolean(opts && opts.ignoreSearch));
        cacheMatchCalls.push({ cacheName, key: rawKey, opts });
        if (store.has(key)) return store.get(key);
        if (opts && opts.ignoreSearch) {
          for (const [storedKey, val] of store.entries()) {
            if (normalizeKey(storedKey, true) === key) {
              return val;
            }
          }
        }
        return undefined;
      },
      async keys() {
        return Array.from(store.keys()).map((url) => ({ url }));
      },
      async delete(req) {
        const rawKey = typeof req === "string" ? req : req.url;
        const key = normalizeKey(rawKey);
        cacheDeleteCalls.push({ cacheName, key: rawKey, normalizedKey: key });
        return store.delete(key);
      },
    };
  }

  const sandbox = {
    URL,
    Set,
    Promise,
    Response,
    Headers,
    console,
    async fetch(req, init) {
      fetchCalls.push({ req, init });
      return fetchImpl(req, init);
    },
    caches: {
      async keys() {
        return Array.from(cachesMap.keys());
      },
      async delete(key) {
        deletedCaches.push(key);
        return cachesMap.delete(key);
      },
      async open(cacheName) {
        cacheOpenCalls.push(cacheName);
        return makeCacheHandle(cacheName);
      },
      async match(req, opts = {}) {
        const rawKey = typeof req === "string" ? req : req.url;
        const key = normalizeKey(rawKey, Boolean(opts && opts.ignoreSearch));
        cacheMatchCalls.push({ cacheName: "*", key: rawKey, opts });
        for (const store of cachesMap.values()) {
          if (store.has(key)) return store.get(key);
          if (opts && opts.ignoreSearch) {
            for (const [storedKey, val] of store.entries()) {
              if (normalizeKey(storedKey, true) === key) {
                return val;
              }
            }
          }
        }
        return undefined;
      },
    },
    self: {
      location: { origin },
      registration: {
        scope,
        ...(navigationPreload !== undefined ? { navigationPreload } : {}),
      },
      clients: {
        async claim() {
          claimed = true;
        },
      },
      addEventListener(type, fn) {
        listeners[type] = fn;
      },
      skipWaiting() {},
    },
  };

  vm.runInNewContext(swCode, sandbox);

  return {
    listeners,
    deletedCaches,
    cacheOpenCalls,
    cacheMatchCalls,
    cachePutCalls,
    cacheDeleteCalls,
    fetchCalls,
    cachesMap,
    getClaimed: () => claimed,
  };
}

test("sw.js activate deletes prior shell caches, preserves IMMUTABLE_ASSETS_CACHE, bounds its size, and disables navigationPreload", async () => {
  // 1. Browser with navigationPreload support
  let preloadDisabled = 0;
  let preloadEnabled = 0;
  const withPreload = createSwSandbox({
    existingCaches: [
      "morpicehub-pwa-v10",
      "morpicehub-pwa-v12",
      "morpicehub-pwa-000000000000",
      SW_CACHE_PLACEHOLDER_TOKEN,
      IMMUTABLE_ASSETS_CACHE,
    ],
    navigationPreload: {
      async disable() {
        preloadDisabled += 1;
      },
      async enable() {
        preloadEnabled += 1;
      },
    },
  });

  let activatePromise;
  withPreload.listeners.activate({
    waitUntil(p) {
      activatePromise = p;
    },
  });
  await activatePromise;

  assert.strictEqual(preloadDisabled, 1, "activate must call navigationPreload.disable() when supported");
  assert.strictEqual(preloadEnabled, 0, "activate must not call navigationPreload.enable()");
  assert.deepStrictEqual(
    withPreload.deletedCaches,
    ["morpicehub-pwa-v10", "morpicehub-pwa-v12", "morpicehub-pwa-000000000000"],
    "activate must delete outdated shell caches while preserving CACHE_NAME and IMMUTABLE_ASSETS_CACHE",
  );
  assert.strictEqual(withPreload.cachesMap.has(IMMUTABLE_ASSETS_CACHE), true);
  assert.strictEqual(withPreload.getClaimed(), true, "activate must call self.clients.claim()");

  // 2. Browser without navigationPreload (e.g. Safari)
  const withoutPreload = createSwSandbox({
    existingCaches: ["morpicehub-pwa-v12", SW_CACHE_PLACEHOLDER_TOKEN, IMMUTABLE_ASSETS_CACHE],
    navigationPreload: undefined,
  });

  let safariActivatePromise;
  withoutPreload.listeners.activate({
    waitUntil(p) {
      safariActivatePromise = p;
    },
  });
  await safariActivatePromise;

  assert.deepStrictEqual(withoutPreload.deletedCaches, ["morpicehub-pwa-v12"]);
  assert.strictEqual(withoutPreload.cachesMap.has(IMMUTABLE_ASSETS_CACHE), true);
  assert.strictEqual(withoutPreload.getClaimed(), true);

  // 3. Pruning IMMUTABLE_ASSETS_CACHE beyond 120 entries deletes oldest non-active entries while keeping active entry bundles
  const immutableEntries = [];
  // Put active entry bundles at the very front (oldest) to prove they are protected from pruning.
  immutableEntries.push(["/hub/assets/vendor-ACTIVE01.js", new Response("vendor")]);
  immutableEntries.push(["/hub/assets/index-ACTIVE02.css", new Response("css")]);
  for (let i = 0; i < 123; i += 1) {
    immutableEntries.push([`/hub/assets/chunk-${String(i).padStart(3, "0")}.js`, new Response(`c${i}`)]);
  }
  const activeIndexHtml = new Response(
    `<script type="module" src="/hub/assets/vendor-ACTIVE01.js"></script><link rel="stylesheet" href="/hub/assets/index-ACTIVE02.css">`,
    { status: 200, headers: { "Content-Type": "text/html" } },
  );
  const pruneEnv = createSwSandbox({
    existingCaches: [SW_CACHE_PLACEHOLDER_TOKEN, IMMUTABLE_ASSETS_CACHE],
    initialCaches: {
      [SW_CACHE_PLACEHOLDER_TOKEN]: [["/hub/index.html", activeIndexHtml]],
      [IMMUTABLE_ASSETS_CACHE]: immutableEntries,
    },
  });

  let pruneActivatePromise;
  pruneEnv.listeners.activate({
    waitUntil(p) {
      pruneActivatePromise = p;
    },
  });
  await pruneActivatePromise;

  const remainingAssets = pruneEnv.cachesMap.get(IMMUTABLE_ASSETS_CACHE);
  assert.strictEqual(remainingAssets.size, 120, "IMMUTABLE_ASSETS_CACHE must be bounded to 120 entries");
  assert.strictEqual(
    remainingAssets.has("https://example.test/hub/assets/vendor-ACTIVE01.js"),
    true,
    "Active entry JS bundle must not be pruned even when oldest",
  );
  assert.strictEqual(
    remainingAssets.has("https://example.test/hub/assets/index-ACTIVE02.css"),
    true,
    "Active entry CSS bundle must not be pruned even when oldest",
  );
  // The 5 oldest non-active chunks (000..004) should have been pruned; chunk-005 should remain.
  for (let i = 0; i < 5; i += 1) {
    assert.strictEqual(
      remainingAssets.has(`https://example.test/hub/assets/chunk-${String(i).padStart(3, "0")}.js`),
      false,
      `Oldest non-active chunk-${String(i).padStart(3, "0")}.js should be pruned`,
    );
  }
  assert.strictEqual(
    remainingAssets.has("https://example.test/hub/assets/chunk-005.js"),
    true,
    "Newer non-active chunks within cap must be retained",
  );

  // 4. Push notification handlers remain registered
  assert.strictEqual(typeof withPreload.listeners.push, "function");
  assert.strictEqual(typeof withPreload.listeners.pushsubscriptionchange, "function");
  assert.strictEqual(typeof withPreload.listeners.notificationclick, "function");
});

test("sw.js activate prunes stale /assets/ chunks using precache-manifest.json before FIFO eviction and preserves unchanged active lazy chunks", async () => {
  const activeIndexHtml = () =>
    new Response(
      `<script type="module" src="/hub/assets/vendor-ACTIVE01.js"></script><link rel="stylesheet" href="/hub/assets/index-ACTIVE02.css">`,
      { status: 200, headers: { "Content-Type": "text/html" } },
    );

  // 1. Over-cap cache with active lazy chunks + stale old-deploy chunks:
  // stale entries are deleted first so all unchanged active lazy chunks survive without FIFO eviction.
  const activeLazyNames = Array.from(
    { length: 60 },
    (_, i) => `assets/lazy-active-${String(i).padStart(2, "0")}.js`,
  );
  const staleNames = Array.from(
    { length: 63 },
    (_, i) => `assets/stale-old-${String(i).padStart(2, "0")}.js`,
  );
  const overCapEntries = [
    ["/hub/assets/vendor-ACTIVE01.js", new Response("vendor")],
    ["/hub/assets/index-ACTIVE02.css", new Response("css")],
    // Place active lazy chunks BEFORE stale chunks to prove manifest pruning beats FIFO order.
    ...activeLazyNames.map((name) => [`/hub/${name}`, new Response(name)]),
    ...staleNames.map((name) => [`/hub/${name}`, new Response(name)]),
  ];
  const manifestAssets = [
    "assets/vendor-ACTIVE01.js",
    "assets/index-ACTIVE02.css",
    ...activeLazyNames,
  ];

  const overCapEnv = createSwSandbox({
    existingCaches: [SW_CACHE_PLACEHOLDER_TOKEN, IMMUTABLE_ASSETS_CACHE],
    initialCaches: {
      [SW_CACHE_PLACEHOLDER_TOKEN]: [["/hub/index.html", activeIndexHtml()]],
      [IMMUTABLE_ASSETS_CACHE]: overCapEntries,
    },
    fetchImpl: async (url) => {
      if (url === "/hub/precache-manifest.json") {
        return new Response(JSON.stringify({ assets: manifestAssets }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      throw new Error(`Unexpected fetch during activate: ${url}`);
    },
  });

  let overCapPromise;
  overCapEnv.listeners.activate({
    waitUntil(p) {
      overCapPromise = p;
    },
  });
  await overCapPromise;

  assert.strictEqual(overCapEnv.fetchCalls.length, 1);
  assert.strictEqual(overCapEnv.fetchCalls[0].req, "/hub/precache-manifest.json");
  assert.strictEqual(overCapEnv.fetchCalls[0].init?.cache, "reload");

  const overCapRemaining = overCapEnv.cachesMap.get(IMMUTABLE_ASSETS_CACHE);
  assert.strictEqual(
    overCapRemaining.size,
    62,
    "All 63 stale chunks should be deleted while preserving all 62 active chunks",
  );
  for (const name of activeLazyNames) {
    assert.strictEqual(
      overCapRemaining.has(`https://example.test/hub/${name}`),
      true,
      `Unchanged active lazy chunk ${name} must survive activate pruning`,
    );
  }
  for (const name of staleNames) {
    assert.strictEqual(
      overCapRemaining.has(`https://example.test/hub/${name}`),
      false,
      `Stale chunk ${name} absent from active manifest must be deleted`,
    );
  }

  // 2. Under-cap cache still removes stale chunks from previous deploys.
  const underCapEnv = createSwSandbox({
    existingCaches: [SW_CACHE_PLACEHOLDER_TOKEN, IMMUTABLE_ASSETS_CACHE],
    initialCaches: {
      [SW_CACHE_PLACEHOLDER_TOKEN]: [["/hub/index.html", activeIndexHtml()]],
      [IMMUTABLE_ASSETS_CACHE]: [
        ["/hub/assets/vendor-ACTIVE01.js", new Response("vendor")],
        ["/hub/assets/index-ACTIVE02.css", new Response("css")],
        ["/hub/assets/Guide-KEEP01.js", new Response("keep")],
        ["/hub/assets/Guide-OLD999.js", new Response("old")],
      ],
    },
    fetchImpl: async (url) => {
      if (url === "/hub/precache-manifest.json") {
        return new Response(
          JSON.stringify({
            assets: [
              "assets/vendor-ACTIVE01.js",
              "assets/index-ACTIVE02.css",
              "assets/Guide-KEEP01.js",
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    },
  });
  let underCapPromise;
  underCapEnv.listeners.activate({
    waitUntil(p) {
      underCapPromise = p;
    },
  });
  await underCapPromise;

  const underCapRemaining = underCapEnv.cachesMap.get(IMMUTABLE_ASSETS_CACHE);
  assert.strictEqual(underCapRemaining.size, 3);
  assert.strictEqual(underCapRemaining.has("https://example.test/hub/assets/Guide-KEEP01.js"), true);
  assert.strictEqual(underCapRemaining.has("https://example.test/hub/assets/Guide-OLD999.js"), false);

  // 3. When active entries still exceed MAX_IMMUTABLE_ASSETS_ENTRIES after stale deletion,
  // FIFO eviction applies only to the remaining excess while protecting index.html entry bundles.
  const manyActiveNames = Array.from(
    { length: 123 },
    (_, i) => `assets/active-${String(i).padStart(3, "0")}.js`,
  );
  const fifoAfterStaleEnv = createSwSandbox({
    existingCaches: [SW_CACHE_PLACEHOLDER_TOKEN, IMMUTABLE_ASSETS_CACHE],
    initialCaches: {
      [SW_CACHE_PLACEHOLDER_TOKEN]: [["/hub/index.html", activeIndexHtml()]],
      [IMMUTABLE_ASSETS_CACHE]: [
        ["/hub/assets/vendor-ACTIVE01.js", new Response("vendor")],
        ["/hub/assets/index-ACTIVE02.css", new Response("css")],
        ["/hub/assets/stale-REMOVED.js", new Response("stale")],
        ...manyActiveNames.map((name) => [`/hub/${name}`, new Response(name)]),
      ],
    },
    fetchImpl: async (url) => {
      if (url === "/hub/precache-manifest.json") {
        return new Response(
          JSON.stringify({
            assets: ["assets/vendor-ACTIVE01.js", "assets/index-ACTIVE02.css", ...manyActiveNames],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    },
  });
  let fifoAfterStalePromise;
  fifoAfterStaleEnv.listeners.activate({
    waitUntil(p) {
      fifoAfterStalePromise = p;
    },
  });
  await fifoAfterStalePromise;

  const fifoRemaining = fifoAfterStaleEnv.cachesMap.get(IMMUTABLE_ASSETS_CACHE);
  assert.strictEqual(fifoRemaining.size, 120);
  assert.strictEqual(fifoRemaining.has("https://example.test/hub/assets/stale-REMOVED.js"), false);
  assert.strictEqual(fifoRemaining.has("https://example.test/hub/assets/vendor-ACTIVE01.js"), true);
  assert.strictEqual(fifoRemaining.has("https://example.test/hub/assets/index-ACTIVE02.css"), true);
  assert.strictEqual(fifoRemaining.has("https://example.test/hub/assets/active-004.js"), false);
  assert.strictEqual(fifoRemaining.has("https://example.test/hub/assets/active-005.js"), true);

  // 4. Offline/failed manifest fetch preserves cached lazy chunks instead of wiping them.
  const offlineManifestEnv = createSwSandbox({
    existingCaches: [SW_CACHE_PLACEHOLDER_TOKEN, IMMUTABLE_ASSETS_CACHE],
    initialCaches: {
      [SW_CACHE_PLACEHOLDER_TOKEN]: [["/hub/index.html", activeIndexHtml()]],
      [IMMUTABLE_ASSETS_CACHE]: [
        ["/hub/assets/vendor-ACTIVE01.js", new Response("vendor")],
        ["/hub/assets/Guide-CACHED.js", new Response("guide")],
      ],
    },
    fetchImpl: async () => {
      throw new TypeError("Failed to fetch");
    },
  });
  let offlineManifestPromise;
  offlineManifestEnv.listeners.activate({
    waitUntil(p) {
      offlineManifestPromise = p;
    },
  });
  await offlineManifestPromise;
  assert.strictEqual(
    offlineManifestEnv.cachesMap.get(IMMUTABLE_ASSETS_CACHE).has("https://example.test/hub/assets/Guide-CACHED.js"),
    true,
    "Offline manifest failure must not wipe cached lazy chunks",
  );

  // 5. Cold install containing only index.html entry bundles skips fetching precache-manifest.json.
  const coldInstallEnv = createSwSandbox({
    existingCaches: [SW_CACHE_PLACEHOLDER_TOKEN, IMMUTABLE_ASSETS_CACHE],
    initialCaches: {
      [SW_CACHE_PLACEHOLDER_TOKEN]: [["/hub/index.html", activeIndexHtml()]],
      [IMMUTABLE_ASSETS_CACHE]: [
        ["/hub/assets/vendor-ACTIVE01.js", new Response("vendor")],
        ["/hub/assets/index-ACTIVE02.css", new Response("css")],
      ],
    },
    fetchImpl: async (url) => {
      throw new Error(`Cold install activate should not fetch ${url}`);
    },
  });
  let coldInstallPromise;
  coldInstallEnv.listeners.activate({
    waitUntil(p) {
      coldInstallPromise = p;
    },
  });
  await coldInstallPromise;
  assert.strictEqual(coldInstallEnv.fetchCalls.length, 0);
  assert.strictEqual(coldInstallEnv.cachesMap.get(IMMUTABLE_ASSETS_CACHE).size, 2);
});

test("stampServiceWorkerCacheVersion deterministically hashes fixture dist outputs, rotates on asset changes, and preserves IMMUTABLE_ASSETS_CACHE on activate", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "morpicehub-sw-stamp-"));
  const createFixture = (name, overrides = {}) => {
    const dir = path.join(tmpBase, name);
    fs.mkdirSync(path.join(dir, "assets"), { recursive: true });
    fs.mkdirSync(path.join(dir, "icons"), { recursive: true });
    fs.writeFileSync(path.join(dir, "sw.js"), swSrc, "utf8");
    fs.writeFileSync(
      path.join(dir, "index.html"),
      overrides.indexHtml ?? "<!doctype html><script src='/hub/assets/index-AAA.js'></script>",
      "utf8",
    );
    fs.writeFileSync(
      path.join(dir, "manifest.webmanifest"),
      overrides.manifest ?? '{"name":"MorpiceHub"}',
      "utf8",
    );
    fs.writeFileSync(
      path.join(dir, "assets", overrides.assetName ?? "index-AAA.js"),
      overrides.assetContent ?? "console.log('build-1');",
      "utf8",
    );
    fs.writeFileSync(
      path.join(dir, "icons", "icon-192.png"),
      overrides.iconContent ?? Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01]),
    );
    return dir;
  };

  try {
    const dirA1 = createFixture("build-a1");
    const dirA2 = createFixture("build-a2");

    const resA1 = stampServiceWorkerCacheVersion(dirA1);
    const resA2 = stampServiceWorkerCacheVersion(dirA2);

    assert.match(resA1.hash, /^[0-9a-f]{12}$/, "build hash must be a 12-char lowercase hex SHA-256 prefix");
    assert.strictEqual(resA1.cacheName, `${SW_CACHE_PREFIX}${resA1.hash}`);
    assert.strictEqual(resA1.hash, resA2.hash, "identical dist inputs must produce identical hashes");

    const stampedA1 = fs.readFileSync(path.join(dirA1, "sw.js"), "utf8");
    const stampedA2 = fs.readFileSync(path.join(dirA2, "sw.js"), "utf8");
    assert.strictEqual(stampedA1, stampedA2, "identical dist inputs must produce byte-identical sw.js");
    assert.strictEqual(
      stampedA1.includes(SW_CACHE_PLACEHOLDER_TOKEN),
      false,
      "stamped dist/sw.js must not retain the placeholder token",
    );
    assert.match(stampedA1, new RegExp(`const CACHE_NAME = "${resA1.cacheName}";`));
    assert.match(stampedA1, new RegExp(`const IMMUTABLE_ASSETS_CACHE = "${IMMUTABLE_ASSETS_CACHE}";`));

    // Changing any tracked input (asset, index.html, manifest, or icon) must rotate the hash.
    const dirB = createFixture("build-b", {
      assetName: "index-BBB.js",
      assetContent: "console.log('build-2');",
    });
    const resB = stampServiceWorkerCacheVersion(dirB);
    assert.notStrictEqual(resB.hash, resA1.hash, "changed assets must produce a new build hash");

    const dirC = createFixture("build-c", {
      iconContent: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x02]),
    });
    const resC = stampServiceWorkerCacheVersion(dirC);
    assert.notStrictEqual(resC.hash, resA1.hash, "changed icons must produce a new build hash");

    // Running activate on the newly stamped worker must evict legacy v12 and prior hashed caches
    // while keeping both the active shell cache and IMMUTABLE_ASSETS_CACHE (and its unchanged bundles).
    const stampedB = fs.readFileSync(path.join(dirB, "sw.js"), "utf8");
    const unchangedVendor = new Response("/* unchanged vendor */", {
      status: 200,
      headers: { "Content-Type": "application/javascript" },
    });
    const envB = createSwSandbox({
      swCode: stampedB,
      existingCaches: ["morpicehub-pwa-v12", resA1.cacheName, resB.cacheName, IMMUTABLE_ASSETS_CACHE],
      initialCaches: {
        [IMMUTABLE_ASSETS_CACHE]: [["/hub/assets/vendor-Bpfrarll.js", unchangedVendor]],
      },
    });
    let activatePromise;
    envB.listeners.activate({
      waitUntil(p) {
        activatePromise = p;
      },
    });
    await activatePromise;

    assert.deepStrictEqual(
      envB.deletedCaches,
      ["morpicehub-pwa-v12", resA1.cacheName],
      "stamped worker activate must evict legacy v12 and prior hashed caches while keeping active cache and IMMUTABLE_ASSETS_CACHE",
    );
    // Regression assertion: activating a new build hash must NOT evict unchanged /assets/ bundles.
    assert.strictEqual(
      envB.cachesMap.get(IMMUTABLE_ASSETS_CACHE)?.get("https://example.test/hub/assets/vendor-Bpfrarll.js"),
      unchangedVendor,
      "activating a new build hash must preserve unchanged /assets/ bundles in IMMUTABLE_ASSETS_CACHE",
    );
    assert.strictEqual(envB.getClaimed(), true);
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("sw.js navigation handler serves cached shell cache-first with zero fetches, caches misses under canonical shell keys, and serves bilingual 503 offline", async () => {
  // 1. Warm navigation (cache hit on INDEX_URL) returns cached shell immediately with ZERO fetch() calls.
  const precachedShell = new Response("<html><body>precached shell</body></html>", {
    status: 200,
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
  const warmEnv = createSwSandbox({
    initialCaches: {
      [SW_CACHE_PLACEHOLDER_TOKEN]: [["/hub/index.html", precachedShell]],
    },
    fetchImpl: async () => {
      throw new Error("Warm navigation must not call fetch()");
    },
  });
  let warmRespondPromise;
  warmEnv.listeners.fetch({
    request: { url: "https://example.test/hub/requests?tab=pending", method: "GET", mode: "navigate" },
    respondWith(p) {
      warmRespondPromise = p;
    },
  });
  assert(warmRespondPromise, "navigation must call event.respondWith()");
  const warmResult = await warmRespondPromise;
  assert.strictEqual(warmResult, precachedShell, "warm navigation must return cached INDEX_URL shell");
  assert.strictEqual(
    warmEnv.fetchCalls.length,
    0,
    "Regression: warm navigation must incur zero fetch() calls",
  );
  await new Promise((r) => setImmediate(r));
  assert.strictEqual(warmEnv.cachePutCalls.length, 0, "warm navigation must not write duplicate route entries");

  // 2. Warm navigation with only ROOT_URL cached also returns immediately with ZERO fetch() calls.
  const rootShell = new Response("<html><body>root shell</body></html>", {
    status: 200,
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
  const rootWarmEnv = createSwSandbox({
    initialCaches: {
      [SW_CACHE_PLACEHOLDER_TOKEN]: [["/hub/", rootShell]],
    },
    fetchImpl: async () => {
      throw new Error("Warm navigation on ROOT_URL must not call fetch()");
    },
  });
  let rootRespondPromise;
  rootWarmEnv.listeners.fetch({
    request: { url: "https://example.test/hub/chat", method: "GET", mode: "navigate" },
    respondWith(p) {
      rootRespondPromise = p;
    },
  });
  const rootResult = await rootRespondPromise;
  assert.strictEqual(rootResult, rootShell, "warm navigation must fall back to cached ROOT_URL");
  assert.strictEqual(rootWarmEnv.fetchCalls.length, 0, "warm navigation on ROOT_URL must incur zero fetch() calls");

  // 3. Cache miss falls back to fetch(request) and caches clones under canonical INDEX_URL and ROOT_URL (not route URL).
  const fetchedHtml = new Response("<html><body>fetched shell</body></html>", {
    status: 200,
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
  const missEnv = createSwSandbox({
    fetchImpl: async () => fetchedHtml,
  });
  let missRespondPromise;
  missEnv.listeners.fetch({
    request: { url: "https://example.test/hub/requests", method: "GET", mode: "navigate" },
    respondWith(p) {
      missRespondPromise = p;
    },
  });
  const missResult = await missRespondPromise;
  assert.strictEqual(missResult, fetchedHtml);
  assert.strictEqual(missEnv.fetchCalls.length, 1, "cache-miss navigation must fall back to fetch()");
  await new Promise((r) => setImmediate(r));
  const putKeys = missEnv.cachePutCalls.map((c) => c.key).sort();
  assert.deepStrictEqual(
    putKeys,
    ["/hub/", "/hub/index.html"],
    "cache-miss navigation must store clones only under canonical INDEX_URL and ROOT_URL, never under the visited route URL",
  );
  assert.strictEqual(
    missEnv.cachesMap.get(SW_CACHE_PLACEHOLDER_TOKEN).has("https://example.test/hub/requests"),
    false,
    "visited route URL must not be stored as a separate cache entry",
  );

  // 4. Cache miss + non-HTML response is returned without caching.
  const nonHtmlResponse = new Response('{"error":"bad gateway"}', {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
  const nonHtmlEnv = createSwSandbox({
    fetchImpl: async () => nonHtmlResponse,
  });
  let nonHtmlPromise;
  nonHtmlEnv.listeners.fetch({
    request: { url: "https://example.test/hub/subtitles", method: "GET", mode: "navigate" },
    respondWith(p) {
      nonHtmlPromise = p;
    },
  });
  const nonHtmlResult = await nonHtmlPromise;
  assert.strictEqual(nonHtmlResult, nonHtmlResponse);
  await new Promise((r) => setImmediate(r));
  assert.strictEqual(nonHtmlEnv.cachePutCalls.length, 0, "non-HTML navigation response must not be cached");

  // 5. Cache miss + network failure returns bilingual 503 offline text.
  const emptyOfflineEnv = createSwSandbox({
    fetchImpl: async () => {
      throw new TypeError("Failed to fetch");
    },
  });
  let emptyOfflinePromise;
  emptyOfflineEnv.listeners.fetch({
    request: { url: "https://example.test/hub/subtitles", method: "GET", mode: "navigate" },
    respondWith(p) {
      emptyOfflinePromise = p;
    },
  });
  const emptyOfflineResult = await emptyOfflinePromise;
  assert.strictEqual(emptyOfflineResult.status, 503);
  const offlineText = await emptyOfflineResult.text();
  assert.match(offlineText, /MorpiceHub is currently offline/);
  assert.match(offlineText, /Το MorpiceHub δεν είναι διαθέσιμο εκτός σύνδεσης/);
});

test("sw.js bypasses /api/ and cross-origin requests and routes /assets/ vs unhashed icons to their respective caches", async () => {
  const cachedAsset = new Response("console.log('ok');", {
    status: 200,
    headers: { "Content-Type": "application/javascript" },
  });
  const cachedIcon = new Response("PNG", {
    status: 200,
    headers: { "Content-Type": "image/png" },
  });
  const fetchedNewAsset = new Response("console.log('new');", {
    status: 200,
    headers: { "Content-Type": "application/javascript" },
  });
  const fetchedNewIcon = new Response("ICO", {
    status: 200,
    headers: { "Content-Type": "image/x-icon" },
  });

  let offline = false;
  const env = createSwSandbox({
    initialCaches: {
      [IMMUTABLE_ASSETS_CACHE]: [
        ["https://example.test/hub/assets/index-ABC12345.js", cachedAsset],
      ],
      [SW_CACHE_PLACEHOLDER_TOKEN]: [
        ["https://example.test/hub/icons/icon-192.png", cachedIcon],
      ],
    },
    fetchImpl: async (req) => {
      if (offline) {
        throw new TypeError("Failed to fetch");
      }
      const url = typeof req === "string" ? req : req.url;
      if (url.includes("/assets/")) return fetchedNewAsset;
      return fetchedNewIcon;
    },
  });

  const bypassedUrls = [
    // Same-origin API calls & SSE streams
    "https://example.test/hub/api/auth/me",
    "https://example.test/hub/api/config",
    "https://example.test/hub/api/chat/stream",
    "https://example.test/hub/api",
    // Cross-origin posters, avatars, and fonts
    "https://image.tmdb.org/t/p/w500/poster.jpg",
    "https://plex.tv/users/12345/avatar.png",
    "https://fonts.gstatic.com/s/inter/v18/font.woff2",
    "https://fonts.googleapis.com/css2?family=Inter",
  ];

  for (const url of bypassedUrls) {
    let respondWithCalled = false;
    env.listeners.fetch({
      request: { url, method: "GET", mode: "cors" },
      respondWith() {
        respondWithCalled = true;
      },
    });
    assert.strictEqual(
      respondWithCalled,
      false,
      `sw.js must bypass ${url} without calling event.respondWith()`,
    );
  }

  assert.strictEqual(env.fetchCalls.length, 0, "bypassed requests must not call SW fetch()");
  assert.strictEqual(
    env.cacheMatchCalls.length,
    0,
    "bypassed API and cross-origin requests must incur zero caches.match() lookups",
  );

  // Same-origin /assets/ bundle hits IMMUTABLE_ASSETS_CACHE without fetching
  let assetRespondPromise;
  env.listeners.fetch({
    request: {
      url: "https://example.test/hub/assets/index-ABC12345.js",
      method: "GET",
      mode: "cors",
    },
    respondWith(p) {
      assetRespondPromise = p;
    },
  });
  assert(assetRespondPromise, "same-origin /assets/ bundle must be handled by SW");
  const assetResult = await assetRespondPromise;
  assert.strictEqual(assetResult, cachedAsset);
  assert.strictEqual(env.cacheMatchCalls[0].cacheName, IMMUTABLE_ASSETS_CACHE);

  // Same-origin unhashed icon hits CACHE_NAME without fetching
  let iconRespondPromise;
  env.listeners.fetch({
    request: {
      url: "https://example.test/hub/icons/icon-192.png",
      method: "GET",
      mode: "no-cors",
    },
    respondWith(p) {
      iconRespondPromise = p;
    },
  });
  const iconResult = await iconRespondPromise;
  assert.strictEqual(iconResult, cachedIcon);
  assert.strictEqual(env.cacheMatchCalls[1].cacheName, SW_CACHE_PLACEHOLDER_TOKEN);

  // Cache miss on /assets/ writes to IMMUTABLE_ASSETS_CACHE; cache miss on icon writes to CACHE_NAME
  let newAssetPromise;
  env.listeners.fetch({
    request: {
      url: "https://example.test/hub/assets/chunk-NEW999.js",
      method: "GET",
      mode: "cors",
    },
    respondWith(p) {
      newAssetPromise = p;
    },
  });
  assert.strictEqual(await newAssetPromise, fetchedNewAsset);

  let newIconPromise;
  env.listeners.fetch({
    request: {
      url: "https://example.test/hub/favicon.ico",
      method: "GET",
      mode: "no-cors",
    },
    respondWith(p) {
      newIconPromise = p;
    },
  });
  assert.strictEqual(await newIconPromise, fetchedNewIcon);

  await new Promise((r) => setImmediate(r));
  assert.strictEqual(
    env.cachePutCalls.find((c) => c.key.includes("chunk-NEW999.js"))?.cacheName,
    IMMUTABLE_ASSETS_CACHE,
    "New /assets/ bundle must be written to IMMUTABLE_ASSETS_CACHE",
  );
  assert.strictEqual(
    env.cachePutCalls.find((c) => c.key.includes("favicon.ico"))?.cacheName,
    SW_CACHE_PLACEHOLDER_TOKEN,
    "Unhashed icon must be written to CACHE_NAME",
  );

  // Revisiting the runtime-cached lazy /assets/ chunk offline must succeed from IMMUTABLE_ASSETS_CACHE with zero fetches
  offline = true;
  const fetchCountBeforeOffline = env.fetchCalls.length;
  let offlineAssetPromise;
  env.listeners.fetch({
    request: {
      url: "https://example.test/hub/assets/chunk-NEW999.js",
      method: "GET",
      mode: "cors",
    },
    respondWith(p) {
      offlineAssetPromise = p;
    },
  });
  const offlineAssetResult = await offlineAssetPromise;
  assert.strictEqual(offlineAssetResult.status, 200);
  assert.strictEqual(await offlineAssetResult.text(), "console.log('new');");
  assert.strictEqual(
    env.fetchCalls.length,
    fetchCountBeforeOffline,
    "Offline revisit of a runtime-cached /assets/ chunk must incur zero fetch() calls",
  );
});

test("index.html gates Google Fonts on non-Apple user agents and keeps noscript fallback", () => {
  const withoutNoscript = indexHtml.replace(/<noscript>[\s\S]*?<\/noscript>/g, "");
  assert.strictEqual(
    /<link[^>]+fonts\.googleapis\.com/i.test(withoutNoscript),
    false,
    "index.html must not contain unconditional fonts.googleapis.com <link> tags",
  );
  assert.strictEqual(
    /<link[^>]+fonts\.gstatic\.com/i.test(withoutNoscript),
    false,
    "index.html must not contain unconditional fonts.gstatic.com preconnect tags",
  );
  assert.match(
    indexHtml,
    /<noscript>[\s\S]*fonts\.googleapis\.com\/css2\?family=Inter[\s\S]*<\/noscript>/,
    "index.html must keep the <noscript> Inter stylesheet fallback",
  );

  // Extract inline font loader script and verify behavior across user agents.
  const scriptMatch = indexHtml.match(/<script>([\s\S]*?fonts\.googleapis\.com[\s\S]*?)<\/script>/);
  assert(scriptMatch, "index.html must include conditional inline font loader script");
  const scriptBody = scriptMatch[1];

  function runWithUA(userAgent) {
    const appended = [];
    const sandbox = {
      navigator: { userAgent },
      document: {
        createElement(tag) {
          return { tag };
        },
        head: {
          appendChild(node) {
            appended.push(node);
          },
        },
      },
    };
    vm.runInNewContext(scriptBody, sandbox);
    return appended;
  }

  // Apple platforms: skip Inter completely.
  for (const appleUA of [
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1",
    "Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1",
    "Mozilla/5.0 (iPod touch; CPU iPhone OS 15_0 like Mac OS X) AppleWebKit/605.1.15",
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36",
  ]) {
    assert.strictEqual(
      runWithUA(appleUA).length,
      0,
      `Apple UA should skip Google Fonts injection: ${appleUA}`,
    );
  }

  // Non-Apple platforms: inject preconnect hints followed by non-blocking Inter stylesheet with display=swap.
  for (const nonAppleUA of [
    "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/130.0.0.0 Mobile Safari/537.36",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36",
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36",
  ]) {
    const links = runWithUA(nonAppleUA);
    assert.strictEqual(
      links.length,
      3,
      `Non-Apple UA should inject 2 preconnect links and 1 Inter stylesheet link: ${nonAppleUA}`,
    );

    assert.strictEqual(links[0].rel, "preconnect");
    assert.strictEqual(links[0].href, "https://fonts.googleapis.com");

    assert.strictEqual(links[1].rel, "preconnect");
    assert.strictEqual(links[1].href, "https://fonts.gstatic.com");
    assert.strictEqual(links[1].crossOrigin, "anonymous");

    assert.strictEqual(links[2].rel, "stylesheet");
    assert.match(links[2].href, /fonts\.googleapis\.com\/css2\?family=Inter.*display=swap/);
    assert.strictEqual(links[2].media, "print");
    assert.strictEqual(typeof links[2].onload, "function");
    links[2].onload();
    assert.strictEqual(links[2].media, "all");
    assert.strictEqual(links[2].onload, null);
  }
});

test("index.css defines metric-adjusted Inter Fallback @font-face rules and tailwind.config.js orders stack correctly", () => {
  const fontFaceBlocks = [...indexCss.matchAll(/@font-face\s*\{([\s\S]*?)\}/g)].map((m) => m[1]);
  const interFallbackBlocks = fontFaceBlocks.filter((block) =>
    /font-family:\s*["']Inter Fallback["']/.test(block),
  );
  assert.ok(
    interFallbackBlocks.length >= 4,
    `Expected Inter Fallback @font-face rules across weights 400–700, found ${interFallbackBlocks.length}`,
  );

  for (const weight of ["400", "500", "600", "700"]) {
    const block = interFallbackBlocks.find((b) =>
      new RegExp(`font-weight:\\s*${weight}\\b`).test(b),
    );
    assert.ok(block, `Missing Inter Fallback @font-face rule for weight ${weight}`);
    assert.match(block, /size-adjust:\s*[\d.]+%/, `Weight ${weight} must set size-adjust`);
    assert.match(block, /ascent-override:\s*[\d.]+%/, `Weight ${weight} must set ascent-override`);
    assert.match(block, /descent-override:\s*[\d.]+%/, `Weight ${weight} must set descent-override`);
    assert.match(block, /line-gap-override:\s*[\d.]+%/, `Weight ${weight} must set line-gap-override`);
    assert.match(block, /local\(["']Roboto/, `Weight ${weight} must include local Roboto fallback`);
    assert.match(block, /local\(["']Segoe UI/, `Weight ${weight} must include local Segoe UI fallback`);
    assert.match(block, /local\(["']Arial/, `Weight ${weight} must include local Arial fallback`);
  }

  // Verify fontFamily.sans stack order in tailwind.config.js:
  // Apple system fonts first, then Inter, then Inter Fallback immediately after Inter.
  const sansMatch = tailwindConfigSrc.match(/sans:\s*\[([\s\S]*?)\]/);
  assert.ok(sansMatch, "tailwind.config.js must define fontFamily.sans");
  const stack = [...sansMatch[1].matchAll(/["']([^"']+)["']/g)].map((m) => m[1]);
  assert.strictEqual(stack[0], "-apple-system");
  assert.strictEqual(stack[1], "BlinkMacSystemFont");
  const interIdx = stack.indexOf("Inter");
  const fallbackIdx = stack.indexOf("Inter Fallback");
  assert.ok(interIdx >= 2, "Inter must appear after Apple system fonts");
  assert.strictEqual(
    fallbackIdx,
    interIdx + 1,
    'Inter Fallback must appear immediately after "Inter" in fontFamily.sans',
  );
});
