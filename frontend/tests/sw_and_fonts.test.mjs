import assert from "node:assert";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";

const mainSrc = fs.readFileSync(new URL("../src/main.tsx", import.meta.url), "utf8");
const swSrc = fs.readFileSync(new URL("../public/sw.js", import.meta.url), "utf8");
const indexHtml = fs.readFileSync(new URL("../index.html", import.meta.url), "utf8");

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

  // Non-Apple platforms: inject non-blocking Inter stylesheet with display=swap.
  for (const nonAppleUA of [
    "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/130.0.0.0 Mobile Safari/537.36",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36",
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36",
  ]) {
    const links = runWithUA(nonAppleUA);
    assert.strictEqual(links.length, 1, `Non-Apple UA should inject Inter link: ${nonAppleUA}`);
    assert.strictEqual(links[0].rel, "stylesheet");
    assert.match(links[0].href, /fonts\.googleapis\.com\/css2\?family=Inter.*display=swap/);
    assert.strictEqual(links[0].media, "print");
    assert.strictEqual(typeof links[0].onload, "function");
    links[0].onload();
    assert.strictEqual(links[0].media, "all");
    assert.strictEqual(links[0].onload, null);
  }
});
