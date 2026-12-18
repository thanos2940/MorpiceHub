import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { createServer } from "vite";

// Regression tests for centralized connectivity, 401 session expiry,
// return-path deep-link preservation, and Plex OAuth polling guards.

const server = await createServer({
  server: { middlewareMode: true },
  appType: "custom",
  logLevel: "silent",
});

// Minimal browser globals for SSR-loaded modules.
function createMemoryStorage() {
  const store = new Map();
  return {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => {
      store.set(String(k), String(v));
    },
    removeItem: (k) => {
      store.delete(k);
    },
    clear: () => store.clear(),
  };
}

globalThis.window ??= globalThis;
globalThis.window.sessionStorage = createMemoryStorage();

const returnPathMod = await server.ssrLoadModule("./src/utils/returnPath.ts");
const apiMod = await server.ssrLoadModule("./src/api.ts");
const loginMod = await server.ssrLoadModule("./src/pages/Login.tsx");

test.after(() => server.close());

test("validateReturnPath accepts safe relative paths and rejects open redirects or auth routes", () => {
  const { validateReturnPath } = returnPathMod;

  assert.equal(validateReturnPath("/"), "/");
  assert.equal(validateReturnPath("/requests"), "/requests");
  assert.equal(validateReturnPath("/requests?filter=pending"), "/requests?filter=pending");
  assert.equal(validateReturnPath("/subtitles?tab=active"), "/subtitles?tab=active");
  assert.equal(validateReturnPath("/guides/apple-tv"), "/guides/apple-tv");

  // Disallowed open-redirect or loop targets.
  assert.equal(validateReturnPath(null), null);
  assert.equal(validateReturnPath(undefined), null);
  assert.equal(validateReturnPath(""), null);
  assert.equal(validateReturnPath("requests"), null);
  assert.equal(validateReturnPath("https://evil.example/requests"), null);
  assert.equal(validateReturnPath("//evil.example/requests"), null);
  assert.equal(validateReturnPath("/\\evil.example"), null);
  assert.equal(validateReturnPath("/requests\nLocation: evil"), null);
  assert.equal(validateReturnPath("/login"), null);
  assert.equal(validateReturnPath("/login/"), null);
  assert.equal(validateReturnPath("/login?next=/requests"), null);
  assert.equal(validateReturnPath("/auth/callback"), null);
  assert.equal(validateReturnPath("/auth/callback?pin=123"), null);
});

test("saveReturnPath / peekReturnPath / consumeReturnPath preserve deep links without overwriting on /login or /auth/callback", () => {
  const { saveReturnPath, peekReturnPath, consumeReturnPath, clearReturnPath } = returnPathMod;

  clearReturnPath();
  assert.equal(peekReturnPath(), null);

  assert.equal(saveReturnPath("/requests?tab=all"), true);
  assert.equal(peekReturnPath(), "/requests?tab=all");

  // Navigating to /login or /auth/callback must not clobber the saved deep link.
  assert.equal(saveReturnPath("/login"), false);
  assert.equal(saveReturnPath("/auth/callback"), false);
  assert.equal(peekReturnPath(), "/requests?tab=all");

  // Consuming returns the path and clears storage.
  assert.equal(consumeReturnPath("/"), "/requests?tab=all");
  assert.equal(peekReturnPath(), null);
  assert.equal(consumeReturnPath("/"), "/");
});

test("api.ts emits offline, online, and unauthorized transport events for rawRequest and streamChat", async () => {
  const { api, ApiError, NetworkError, subscribeApiTransport, streamChat, clearApiCache } = apiMod;
  clearApiCache();

  const events = [];
  const unsubscribe = subscribeApiTransport((e) => events.push(e));
  const originalFetch = globalThis.fetch;

  try {
    // 1. NetworkError from fetch rejection emits offline.
    globalThis.fetch = async () => {
      throw new TypeError("Failed to fetch");
    };
    await assert.rejects(() => api.me(), NetworkError);
    assert.deepEqual(events.at(-1), { type: "offline" });

    // 2. Service worker 503 offline JSON emits offline.
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ error: "offline" }), {
        status: 503,
        headers: { "Content-Type": "application/json" },
      });
    await assert.rejects(() => api.me(), NetworkError);
    assert.deepEqual(events.at(-1), { type: "offline" });

    // 3. Successful response emits online.
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          id: 1,
          username: "alice",
          email: null,
          avatar_url: null,
          role: "user",
          locale: "en",
          can_request: true,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    const me = await api.me();
    assert.equal(me.username, "alice");
    assert.deepEqual(events.at(-1), { type: "online" });

    // 4. HTTP 401 in rawRequest emits unauthorized.
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ detail: "Not authenticated" }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      });
    await assert.rejects(() => api.me(), ApiError);
    assert.deepEqual(events.at(-1), { type: "unauthorized", status: 401, path: "/auth/me" });

    // 5. HTTP 401 in streamChat emits unauthorized transport event AND stream error event.
    const streamEvents = [];
    await streamChat({
      message: "hello",
      onEvent: (ev) => streamEvents.push(ev),
    });
    assert.deepEqual(events.at(-1), { type: "unauthorized", status: 401, path: "/chat/stream" });
    assert.deepEqual(streamEvents, [{ type: "error", code: "unauthorized" }]);

    // 6. Fetch rejection in streamChat emits offline transport event.
    globalThis.fetch = async () => {
      throw new TypeError("Network down");
    };
    await assert.rejects(() =>
      streamChat({
        message: "hello",
        onEvent: () => {},
      }),
    );
    assert.deepEqual(events.at(-1), { type: "offline" });
  } finally {
    unsubscribe();
    globalThis.fetch = originalFetch;
    clearApiCache();
  }
});

test("Login.tsx exports 5xx classifier and enforces inFlight + 3-consecutive-5xx polling guards", async () => {
  const { MAX_CONSECUTIVE_SERVER_ERRORS, isServerErrorStatus } = loginMod;
  assert.equal(MAX_CONSECUTIVE_SERVER_ERRORS, 3);
  assert.equal(isServerErrorStatus(500), true);
  assert.equal(isServerErrorStatus(502), true);
  assert.equal(isServerErrorStatus(503), true);
  assert.equal(isServerErrorStatus(400), false);
  assert.equal(isServerErrorStatus(403), false);

  const loginSrc = fs.readFileSync("./src/pages/Login.tsx", "utf-8");
  assert.match(loginSrc, /const\s+inFlight\s*=\s*useRef\(false\)/);
  assert.match(loginSrc, /if\s*\(cancelled\.current\s*\|\|\s*inFlight\.current\)\s*return;/);
  assert.match(loginSrc, /consecutiveServerErrors\s*>=\s*MAX_CONSECUTIVE_SERVER_ERRORS/);
  assert.match(loginSrc, /setPhase\("unavailable"\)/);

  // Behavioral simulation of Login.tsx polling loop with inFlight guard and 502 breaker.
  let activeRequests = 0;
  let maxConcurrent = 0;
  let totalCalls = 0;
  let phase = "waiting";
  let cancelled = false;
  let inFlight = false;
  let consecutive5xx = 0;

  let resolvePending;
  async function fakeClaim(mode) {
    totalCalls += 1;
    activeRequests += 1;
    maxConcurrent = Math.max(maxConcurrent, activeRequests);
    try {
      if (mode === "hang") {
        await new Promise((r) => {
          resolvePending = r;
        });
        return "pending";
      }
      if (mode === "502") {
        throw new apiMod.ApiError(502, "Bad Gateway");
      }
      return "pending";
    } finally {
      activeRequests -= 1;
    }
  }

  async function tick(mode) {
    if (cancelled || inFlight) return;
    inFlight = true;
    try {
      const res = await fakeClaim(mode);
      if (cancelled) return;
      if (res === "pending") consecutive5xx = 0;
    } catch (err) {
      if (cancelled) return;
      if (err instanceof apiMod.ApiError && isServerErrorStatus(err.status)) {
        consecutive5xx += 1;
        if (consecutive5xx >= MAX_CONSECUTIVE_SERVER_ERRORS) {
          cancelled = true;
          phase = "unavailable";
        }
      }
    } finally {
      inFlight = false;
    }
  }

  // Rapid concurrent visibilitychange triggers while first claim is in flight.
  const first = tick("hang");
  void tick("hang");
  void tick("hang");
  void tick("hang");
  assert.equal(totalCalls, 1, "inFlight guard must prevent overlapping claimLogin calls");
  assert.equal(maxConcurrent, 1);
  resolvePending();
  await first;

  // Two 502s followed by PIN_PENDING resets counter; then three consecutive 502s trip breaker.
  await tick("502");
  await tick("502");
  assert.equal(phase, "waiting");
  await tick("pending");
  assert.equal(consecutive5xx, 0);

  await tick("502");
  await tick("502");
  assert.equal(phase, "waiting");
  await tick("502");
  assert.equal(phase, "unavailable");
  assert.equal(cancelled, true);
});

test("Root OfflineBanner, AuthProvider listeners, App deep-link callback, and Chat Sign in CTA are wired", () => {
  const appSrc = fs.readFileSync("./src/App.tsx", "utf-8");
  const layoutSrc = fs.readFileSync("./src/components/Layout.tsx", "utf-8");
  const authSrc = fs.readFileSync("./src/auth.tsx", "utf-8");
  const bannerSrc = fs.readFileSync("./src/components/OfflineBanner.tsx", "utf-8");
  const chatSrc = fs.readFileSync("./src/pages/ChatThread.tsx", "utf-8");

  // OfflineBanner mounted at App root and removed from Layout.
  assert.match(appSrc, /<OfflineBanner\s*\/>/);
  assert.doesNotMatch(layoutSrc, /common\.offline/);
  assert.match(bannerSrc, /onClick=\{\(\)\s*=>\s*void\s+handleRetry\(\)\}/);
  assert.match(bannerSrc, /t\("common\.offlineBanner"\)/);
  assert.match(bannerSrc, /t\("common\.retry"\)/);

  // AuthProvider subscribes to online/offline and API transport events.
  assert.match(authSrc, /window\.addEventListener\("offline"/);
  assert.match(authSrc, /window\.addEventListener\("online"/);
  assert.match(authSrc, /subscribeApiTransport/);
  assert.match(authSrc, /saveReturnPath\(activeRouteRef\.current\)/);

  // App.tsx saves deep links before login and restores them on /auth/callback.
  assert.match(appSrc, /SignedOutLoginGate/);
  assert.match(appSrc, /AuthCallbackRedirect/);
  assert.match(appSrc, /<Route\s+path="\/auth\/callback"\s+element=\{<AuthCallbackRedirect\s*\/>\}\s*\/>/);

  // Chat.tsx ErrorNotice renders Sign in CTA for unauthorized errors.
  assert.match(chatSrc, /const\s+showSignIn\s*=\s*!rawMessage\s*&&\s*base\s*===\s*"unauthorized"/);
  assert.match(chatSrc, /t\("chat\.errors\.signIn"\)/);
});
