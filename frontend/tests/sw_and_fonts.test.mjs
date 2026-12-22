import assert from "node:assert";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";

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
  assert.match(mainSrc, /window\.addEventListener\(["']focus["'],\s*checkForUpdate\)/);
  assert.match(mainSrc, /document\.addEventListener\(["']visibilitychange["']/);
  assert.match(mainSrc, /navigator\.serviceWorker\.getRegistrations\(\)/);
});

test("sw.js bumps cache version, trims redundant precache entries, and reuses HTTP cache", async () => {
  const versionMatch = swSrc.match(/const CACHE_NAME = "morpicehub-pwa-v(\d+)";/);
  assert(versionMatch, "CACHE_NAME must follow morpicehub-pwa-vN format");
  assert(Number(versionMatch[1]) >= 11, "CACHE_NAME must be bumped past v10");

  // Execute sw.js in a minimal Worker-like sandbox to test install precaching behavior directly.
  const listeners = {};
  const addedRequests = [];
  const cachedResponses = new Map();

  class FakeRequest {
    constructor(url, init = {}) {
      this.url = url;
      this.cache = init.cache ?? "default";
    }
  }

  const fakeCache = {
    async add(reqOrUrl) {
      const entry =
        typeof reqOrUrl === "string"
          ? { url: reqOrUrl, cache: "default" }
          : { url: reqOrUrl.url, cache: reqOrUrl.cache };
      addedRequests.push(entry);
      if (entry.url.endsWith("/index.html")) {
        cachedResponses.set(entry.url, {
          ok: true,
          clone() {
            return {
              async text() {
                return `
                  <script type="module" src="/hub/assets/index-ABC12345.js"></script>
                  <link rel="stylesheet" href="/hub/assets/index-DEF67890.css" />
                `;
              },
            };
          },
        });
      }
    },
    async match(url) {
      return cachedResponses.get(url);
    },
  };

  const sandbox = {
    URL,
    Set,
    Promise,
    console,
    Request: FakeRequest,
    caches: {
      async open() {
        return fakeCache;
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

  const byUrl = new Map(addedRequests.map((r) => [r.url, r.cache]));

  // Removed duplicates and large install-only icons must not be precached.
  for (const excluded of [
    "/hub/manifest.json",
    "/hub/apple-touch-icon.png",
    "/hub/icons/icon-512.png",
    "/hub/icons/icon-maskable-192.png",
    "/hub/icons/icon-maskable-512.png",
  ]) {
    assert.strictEqual(byUrl.has(excluded), false, `${excluded} should not be precached on install`);
  }

  // HTML and manifest entries must use cache: "reload".
  for (const reloadUrl of ["/hub/", "/hub/index.html", "/hub/manifest.webmanifest"]) {
    assert.strictEqual(byUrl.get(reloadUrl), "reload", `${reloadUrl} should use cache: "reload"`);
  }

  // Push notification icon and remaining static icons must use default cache mode.
  for (const iconUrl of [
    "/hub/icons/icon-192.png",
    "/hub/icons/apple-touch-icon.png",
    "/hub/favicon-32x32.png",
    "/hub/favicon.ico",
  ]) {
    assert.strictEqual(byUrl.get(iconUrl), "default", `${iconUrl} should reuse HTTP cache (default)`);
  }

  // Hashed bundles discovered from index.html must use default cache mode.
  assert.strictEqual(
    byUrl.get("/hub/assets/index-ABC12345.js"),
    "default",
    "Discovered JS bundle should reuse HTTP cache",
  );
  assert.strictEqual(
    byUrl.get("/hub/assets/index-DEF67890.css"),
    "default",
    "Discovered CSS bundle should reuse HTTP cache",
  );
});

function createSwSandbox({
  scope = "https://example.test/hub/",
  origin = "https://example.test",
  existingCaches = ["morpicehub-pwa-v11", "morpicehub-pwa-v12"],
  navigationPreload = undefined,
  fetchImpl = async () => {
    throw new Error("unexpected fetch");
  },
  initialCacheEntries = new Map(),
} = {}) {
  const listeners = {};
  const deletedCaches = [];
  const cacheMatchCalls = [];
  const cachePutCalls = [];
  const fetchCalls = [];
  let claimed = false;

  const cacheStore = new Map(initialCacheEntries);

  const fakeCache = {
    async put(req, res) {
      const key = typeof req === "string" ? req : req.url;
      cachePutCalls.push({ key, res });
      cacheStore.set(key, res);
    },
    async match(req) {
      const key = typeof req === "string" ? req : req.url;
      return cacheStore.get(key);
    },
  };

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
        return [...existingCaches];
      },
      async delete(key) {
        deletedCaches.push(key);
        return true;
      },
      async open() {
        return fakeCache;
      },
      async match(req, opts) {
        const key = typeof req === "string" ? req : req.url;
        cacheMatchCalls.push({ key, opts });
        return cacheStore.get(key);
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

  vm.runInNewContext(swSrc, sandbox);

  return {
    listeners,
    deletedCaches,
    cacheMatchCalls,
    cachePutCalls,
    fetchCalls,
    getClaimed: () => claimed,
  };
}

test("sw.js activate bumps cache to v12, enables navigationPreload when supported, and handles missing navigationPreload", async () => {
  assert.match(swSrc, /const CACHE_NAME = "morpicehub-pwa-v12";/);

  // 1. Browser with navigationPreload support
  let preloadEnabled = 0;
  const withPreload = createSwSandbox({
    existingCaches: ["morpicehub-pwa-v10", "morpicehub-pwa-v11", "morpicehub-pwa-v12"],
    navigationPreload: {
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

  assert.strictEqual(preloadEnabled, 1, "activate must call navigationPreload.enable() when supported");
  assert.deepStrictEqual(
    withPreload.deletedCaches,
    ["morpicehub-pwa-v10", "morpicehub-pwa-v11"],
    "activate must delete all caches other than morpicehub-pwa-v12",
  );
  assert.strictEqual(withPreload.getClaimed(), true, "activate must call self.clients.claim()");

  // 2. Browser without navigationPreload (e.g. Safari)
  const withoutPreload = createSwSandbox({
    existingCaches: ["morpicehub-pwa-v11", "morpicehub-pwa-v12"],
    navigationPreload: undefined,
  });

  let safariActivatePromise;
  withoutPreload.listeners.activate({
    waitUntil(p) {
      safariActivatePromise = p;
    },
  });
  await safariActivatePromise;

  assert.deepStrictEqual(withoutPreload.deletedCaches, ["morpicehub-pwa-v11"]);
  assert.strictEqual(withoutPreload.getClaimed(), true);

  // 3. Push notification handlers remain registered
  assert.strictEqual(typeof withPreload.listeners.push, "function");
  assert.strictEqual(typeof withPreload.listeners.pushsubscriptionchange, "function");
  assert.strictEqual(typeof withPreload.listeners.notificationclick, "function");
});

test("sw.js navigation handler consumes event.preloadResponse, falls back to fetch, and serves offline shell", async () => {
  // 1. Uses event.preloadResponse without calling fetch(request)
  const preloadedHtml = new Response("<html><body>preloaded</body></html>", {
    status: 200,
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
  const preloadEnv = createSwSandbox();
  let respondPromise;
  preloadEnv.listeners.fetch({
    request: { url: "https://example.test/hub/requests", method: "GET", mode: "navigate" },
    preloadResponse: Promise.resolve(preloadedHtml),
    respondWith(p) {
      respondPromise = p;
    },
  });
  assert(respondPromise, "navigation must call event.respondWith()");
  const preloadResult = await respondPromise;
  assert.strictEqual(preloadResult, preloadedHtml, "navigation must return event.preloadResponse when present");
  assert.strictEqual(preloadEnv.fetchCalls.length, 0, "navigation must not call fetch() when preloadResponse is available");
  await new Promise((r) => setImmediate(r));
  assert.strictEqual(preloadEnv.cachePutCalls.length, 1, "valid HTML preload response must be cached");

  // 2. Falls back to fetch(request) when event.preloadResponse is absent/undefined
  const fetchedHtml = new Response("<html><body>fetched</body></html>", {
    status: 200,
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
  const fetchFallbackEnv = createSwSandbox({
    fetchImpl: async () => fetchedHtml,
  });
  let fallbackRespondPromise;
  fetchFallbackEnv.listeners.fetch({
    request: { url: "https://example.test/hub/chat", method: "GET", mode: "navigate" },
    preloadResponse: Promise.resolve(undefined),
    respondWith(p) {
      fallbackRespondPromise = p;
    },
  });
  const fallbackResult = await fallbackRespondPromise;
  assert.strictEqual(fallbackResult, fetchedHtml);
  assert.strictEqual(fetchFallbackEnv.fetchCalls.length, 1, "navigation must call fetch() when preloadResponse is undefined");

  // 3. Offline navigation falls back to precached /hub/index.html
  const precachedShell = new Response("<html><body>offline shell</body></html>", {
    status: 200,
    headers: { "Content-Type": "text/html" },
  });
  const offlineEnv = createSwSandbox({
    fetchImpl: async () => {
      throw new TypeError("Failed to fetch");
    },
    initialCacheEntries: new Map([["/hub/index.html", precachedShell]]),
  });
  let offlineRespondPromise;
  offlineEnv.listeners.fetch({
    request: { url: "https://example.test/hub/subtitles", method: "GET", mode: "navigate" },
    preloadResponse: Promise.reject(new TypeError("Network error")),
    respondWith(p) {
      offlineRespondPromise = p;
    },
  });
  const offlineResult = await offlineRespondPromise;
  assert.strictEqual(offlineResult, precachedShell, "offline navigation must fall back to precached index.html");

  // 4. Offline navigation without any cached shell returns bilingual 503 text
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
});

test("sw.js bypasses /api/ and cross-origin requests without respondWith or caches.match", async () => {
  const cachedAsset = new Response("console.log('ok');", {
    status: 200,
    headers: { "Content-Type": "application/javascript" },
  });
  const env = createSwSandbox({
    initialCacheEntries: new Map([
      ["https://example.test/hub/assets/index-ABC12345.js", cachedAsset],
    ]),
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

  // Same-origin static assets still use cache-first via event.respondWith()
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
  assert(assetRespondPromise, "same-origin static assets must still be handled by SW");
  const assetResult = await assetRespondPromise;
  assert.strictEqual(assetResult, cachedAsset);
  assert.strictEqual(env.cacheMatchCalls.length, 1);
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
