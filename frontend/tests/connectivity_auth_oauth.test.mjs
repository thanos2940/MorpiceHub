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

test("saveReturnPath / peekReturnPath / clearReturnPath preserve deep links without overwriting on /login or /auth/callback", () => {
  const { saveReturnPath, peekReturnPath, clearReturnPath } = returnPathMod;

  clearReturnPath();
  assert.equal(peekReturnPath(), null);

  assert.equal(saveReturnPath("/requests?tab=all"), true);
  assert.equal(peekReturnPath(), "/requests?tab=all");

  // Navigating to /login or /auth/callback must not clobber the saved deep link.
  assert.equal(saveReturnPath("/login"), false);
  assert.equal(saveReturnPath("/auth/callback"), false);
  assert.equal(peekReturnPath(), "/requests?tab=all");

  // Clearing removes the stored return path.
  clearReturnPath();
  assert.equal(peekReturnPath(), null);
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
  const hookSrc = fs.readFileSync("./src/hooks/usePlexSignIn.ts", "utf-8");
  assert.match(loginSrc, /usePlexSignIn\(/);
  assert.match(hookSrc, /const\s+inFlight\s*=\s*useRef\(false\)/);
  assert.match(hookSrc, /if\s*\(cancelled\.current\s*\|\|\s*inFlight\.current\)\s*return;/);
  assert.match(hookSrc, /consecutiveServerErrors\s*>=\s*MAX_CONSECUTIVE_SERVER_ERRORS/);
  assert.match(hookSrc, /setPhase\(classifyLoginError\(error\)\)/);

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
  const chatSrc = fs.readFileSync("./src/pages/Chat.tsx", "utf-8");

  const slotSrc = fs.readFileSync("./src/components/StatusBannerSlot.tsx", "utf-8");

  // OfflineBanner mounted via shared in-flow StatusBannerSlot in App and Layout.
  assert.match(slotSrc, /<OfflineBanner\s*\/>/);
  assert.match(appSrc, /<StatusBannerSlot\s*\/>/);
  assert.match(layoutSrc, /<StatusBannerSlot\s*\/>/);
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

test("claimLogin emits offline on fetch rejection or 503 offline JSON and online on HTTP 202 and 200", async () => {
  const { api, ApiError, NetworkError, PIN_PENDING, subscribeApiTransport, clearApiCache } = apiMod;
  clearApiCache();

  const events = [];
  const unsubscribe = subscribeApiTransport((e) => events.push(e));
  const originalFetch = globalThis.fetch;

  try {
    // 1. Fetch rejection emits offline and throws NetworkError.
    globalThis.fetch = async () => {
      throw new TypeError("Failed to fetch");
    };
    await assert.rejects(() => api.claimLogin(), NetworkError);
    assert.deepEqual(events.at(-1), { type: "offline" });

    // 2. Service worker 503 offline JSON emits offline and throws NetworkError.
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ error: "offline" }), {
        status: 503,
        headers: { "Content-Type": "application/json" },
      });
    await assert.rejects(() => api.claimLogin(), NetworkError);
    assert.deepEqual(events.at(-1), { type: "offline" });

    // 3. HTTP 202 emits online and returns PIN_PENDING.
    globalThis.fetch = async () => new Response(null, { status: 202 });
    const pending = await api.claimLogin();
    assert.equal(pending, PIN_PENDING);
    assert.deepEqual(events.at(-1), { type: "online" });

    // 4. HTTP 200 emits online and returns User.
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          id: 7,
          username: "bob",
          email: null,
          avatar_url: null,
          role: "user",
          locale: "en",
          can_request: true,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    const claimed = await api.claimLogin();
    assert.equal(claimed.username, "bob");
    assert.deepEqual(events.at(-1), { type: "online" });

    // 5. HTTP 502 throws ApiError without emitting online/offline.
    const countBefore502 = events.length;
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ detail: "Bad Gateway" }), {
        status: 502,
        headers: { "Content-Type": "application/json" },
      });
    await assert.rejects(() => api.claimLogin(), ApiError);
    assert.equal(events.length, countBefore502);
  } finally {
    unsubscribe();
    globalThis.fetch = originalFetch;
    clearApiCache();
  }
});

test("Login.tsx counts NetworkError toward MAX_CONSECUTIVE_SERVER_ERRORS and separates offline from unavailable", () => {
  const {
    MAX_CONSECUTIVE_SERVER_ERRORS,
    isOfflineLoginError,
    isUnavailableLoginError,
    classifyLoginError,
  } = loginMod;
  const { ApiError, NetworkError, RequestTimeoutError } = apiMod;

  // signIn error classification: NetworkError -> offline; RequestTimeoutError & 5xx -> unavailable; 4xx & others -> failed.
  assert.equal(isOfflineLoginError(new NetworkError()), true);
  assert.equal(isOfflineLoginError(new RequestTimeoutError()), false);
  assert.equal(isOfflineLoginError(new ApiError(503, "Unavailable")), false);

  assert.equal(isUnavailableLoginError(new NetworkError()), false);
  assert.equal(isUnavailableLoginError(new RequestTimeoutError()), true);
  assert.equal(isUnavailableLoginError(new ApiError(500, "Internal")), true);
  assert.equal(isUnavailableLoginError(new ApiError(503, "Unavailable")), true);
  assert.equal(isUnavailableLoginError(new ApiError(400, "Bad Request")), false);
  assert.equal(isUnavailableLoginError(new ApiError(403, "Forbidden")), false);
  assert.equal(isUnavailableLoginError(new Error("boom")), false);

  assert.equal(classifyLoginError(new NetworkError()), "offline");
  assert.equal(classifyLoginError(new RequestTimeoutError()), "unavailable");
  assert.equal(classifyLoginError(new ApiError(502, "Bad Gateway")), "unavailable");
  assert.equal(classifyLoginError(new ApiError(400, "Bad Request")), "failed");
  assert.equal(classifyLoginError(new ApiError(429, "Too Many Requests")), "failed");
  assert.equal(classifyLoginError(new Error("unexpected")), "failed");

  const hookSrc = fs.readFileSync("./src/hooks/usePlexSignIn.ts", "utf-8");
  assert.match(hookSrc, /if\s*\(isOfflineLoginError\(error\)\s*\|\|\s*isUnavailableLoginError\(error\)\)/);
  assert.match(hookSrc, /setPhase\(classifyLoginError\(error\)\)/);

  // Three consecutive NetworkErrors stop polling and transition to "offline".
  let phase = "waiting";
  let cancelled = false;
  let consecutive = 0;
  function handlePollError(err) {
    if (isOfflineLoginError(err) || isUnavailableLoginError(err)) {
      consecutive += 1;
      if (consecutive >= MAX_CONSECUTIVE_SERVER_ERRORS) {
        cancelled = true;
        phase = classifyLoginError(err);
      }
    }
  }

  handlePollError(new NetworkError());
  handlePollError(new NetworkError());
  assert.equal(phase, "waiting");
  assert.equal(cancelled, false);
  handlePollError(new NetworkError());
  assert.equal(phase, "offline");
  assert.equal(cancelled, true);
});

test("emitConnectivityRecovery broadcasts reconnect event and recovery fan-out is wired across hooks and pages", () => {
  const { subscribeApiTransport, emitConnectivityRecovery } = apiMod;
  const events = [];
  const unsubscribe = subscribeApiTransport((e) => events.push(e));
  try {
    emitConnectivityRecovery();
    assert.deepEqual(events, [{ type: "reconnect" }]);
  } finally {
    unsubscribe();
  }

  const authSrc = fs.readFileSync("./src/auth.tsx", "utf-8");
  const pollingSrc = fs.readFileSync("./src/hooks/usePolling.ts", "utf-8");
  const chatSrc = fs.readFileSync("./src/pages/Chat.tsx", "utf-8");
  const guidesSrc = fs.readFileSync("./src/pages/guides/InteractiveGuideViewer.tsx", "utf-8");
  const adminSrc = fs.readFileSync("./src/pages/Admin.tsx", "utf-8");

  // AuthProvider broadcasts recovery when refresh succeeds after offline state.
  assert.match(authSrc, /emitConnectivityRecovery\(\)/);
  assert.match(authSrc, /recoveringFromOffline/);

  // usePolling subscribes to reconnect events to immediately pull next poll forward.
  assert.match(pollingSrc, /subscribeApiTransport/);
  assert.match(pollingSrc, /event\.type\s*!==\s*"reconnect"/);

  // Non-polling loaders in ChatPage, GuidesPage, and AdminPage subscribe to reconnect.
  assert.match(chatSrc, /subscribeApiTransport/);
  assert.match(chatSrc, /event\.type\s*!==\s*"reconnect"/);
  assert.match(guidesSrc, /subscribeApiTransport/);
  assert.match(guidesSrc, /event\.type\s*===\s*"reconnect"/);
  assert.match(adminSrc, /subscribeApiTransport/);
  assert.match(adminSrc, /event\.type\s*!==\s*"reconnect"/);
});

test("cold-start offline guard uses hasSignedInHint to hold authenticated routes while keeping /guides accessible", async () => {
  const appMod = await server.ssrLoadModule("./src/App.tsx");
  const { shouldHoldOfflineSession } = appMod;

  // Holds authenticated routes on cold-start offline when user has a saved sign-in hint.
  assert.equal(shouldHoldOfflineSession(null, true, "/", true), true);
  assert.equal(shouldHoldOfflineSession(null, true, "/requests", true), true);
  assert.equal(shouldHoldOfflineSession(null, true, "/subtitles", true), true);
  assert.equal(shouldHoldOfflineSession(null, true, "/admin", true), true);

  // Public /guides routes remain accessible offline even with a sign-in hint.
  assert.equal(shouldHoldOfflineSession(null, true, "/guides", true), false);
  assert.equal(shouldHoldOfflineSession(null, true, "/guides/plex-setup", true), false);

  // Does not hold when online, when already signed in, or when no sign-in hint exists.
  assert.equal(shouldHoldOfflineSession(null, false, "/requests", true), false);
  assert.equal(shouldHoldOfflineSession({ id: 1 }, true, "/requests", true), false);
  assert.equal(shouldHoldOfflineSession(null, true, "/requests", false), false);

  const authSrc = fs.readFileSync("./src/auth.tsx", "utf-8");
  const appSrc = fs.readFileSync("./src/App.tsx", "utf-8");
  assert.match(authSrc, /if\s*\(!userRef\.current\s*&&\s*hasSignedInHint\(\)\)/);
  assert.match(appSrc, /shouldHoldOfflineSession\(user,\s*offline,\s*location\.pathname\)/);
});

test("rawRequest and claimLogin reject with RequestTimeoutError on internal timeout without emitting offline or reconnect events", async () => {
  const {
    api,
    NetworkError,
    RequestAbortedError,
    RequestTimeoutError,
    subscribeApiTransport,
    clearApiCache,
  } = apiMod;
  clearApiCache();

  const events = [];
  const unsubscribe = subscribeApiTransport((e) => events.push(e));
  const originalFetch = globalThis.fetch;
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;

  const scheduledTimers = [];
  const clearedTimers = [];
  let nextTimerId = 900;

  try {
    globalThis.setTimeout = (fn, ms) => {
      const id = nextTimerId++;
      scheduledTimers.push({ id, fn, ms });
      return id;
    };
    globalThis.clearTimeout = (id) => {
      clearedTimers.push(id);
    };
    globalThis.fetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        const signal = init?.signal;
        const onAbort = () => {
          const err = new Error("Aborted");
          err.name = "AbortError";
          reject(err);
        };
        if (signal?.aborted) {
          onAbort();
          return;
        }
        signal?.addEventListener("abort", onAbort, { once: true });
      });

    // 1. rawRequest timeout rejects with RequestTimeoutError and emits no offline/reconnect event.
    const rawPromise = api.searchMedia("Dune");
    assert.equal(scheduledTimers.length, 1);
    scheduledTimers[0].fn();

    await assert.rejects(
      () => rawPromise,
      (err) => {
        assert.ok(err instanceof RequestTimeoutError, "rawRequest timeout must throw RequestTimeoutError");
        assert.equal(err instanceof NetworkError, false);
        assert.equal(err instanceof RequestAbortedError, false);
        return true;
      },
    );
    assert.deepEqual(events, [], "rawRequest timeout must not emit offline or reconnect");
    assert.ok(clearedTimers.includes(scheduledTimers[0].id));

    // 2. claimLogin timeout rejects with RequestTimeoutError and emits no offline/reconnect event.
    const claimPromise = api.claimLogin();
    assert.equal(scheduledTimers.length, 2);
    scheduledTimers[1].fn();

    await assert.rejects(
      () => claimPromise,
      (err) => {
        assert.ok(err instanceof RequestTimeoutError, "claimLogin timeout must throw RequestTimeoutError");
        assert.equal(err instanceof NetworkError, false);
        assert.equal(err instanceof RequestAbortedError, false);
        return true;
      },
    );
    assert.deepEqual(events, [], "claimLogin timeout must not emit offline or reconnect");
    assert.ok(clearedTimers.includes(scheduledTimers[1].id));

    // 3. Subsequent healthy api.me() succeeds with online only — no reconnect burst since offline was never set.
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
    assert.deepEqual(events, [{ type: "online" }]);
    assert.equal(
      events.some((e) => e.type === "offline" || e.type === "reconnect"),
      false,
      "single timeout followed by healthy api.me() must not trigger offline or reconnect fan-out",
    );
  } finally {
    unsubscribe();
    globalThis.fetch = originalFetch;
    globalThis.setTimeout = originalSetTimeout;
    globalThis.clearTimeout = originalClearTimeout;
    clearApiCache();
  }
});

test("AuthProvider and localized error resolvers classify RequestTimeoutError as slow-response/temporary failure instead of offline", async () => {
  const { RequestTimeoutError, NetworkError } = apiMod;
  const { isUnavailableLoginError, classifyLoginError } = loginMod;
  const i18nMod = await server.ssrLoadModule("./src/i18n.ts");
  const adminLocMod = await server.ssrLoadModule("./src/utils/adminLocalization.ts");
  const requestsMod = await server.ssrLoadModule("./src/pages/Requests.tsx");

  const tEn = i18nMod.default.getFixedT("en");
  const tEl = i18nMod.default.getFixedT("el");

  // 1. AuthProvider explicitly handles RequestTimeoutError without flipping offline or signing out.
  const authSrc = fs.readFileSync("./src/auth.tsx", "utf-8");
  assert.match(authSrc, /else\s+if\s*\(error\s+instanceof\s+RequestTimeoutError\)/);

  // 2. Admin error resolver maps RequestTimeoutError to common.requestTimeout, not common.offline.
  const adminEn = adminLocMod.resolveAdminError(
    new RequestTimeoutError(),
    tEn,
    tEn("admin.loadError"),
  );
  assert.equal(adminEn.message, tEn("common.requestTimeout"));
  assert.notEqual(adminEn.message, tEn("common.offline"));
  assert.equal(adminEn.diagnostic, undefined);

  const adminEl = adminLocMod.resolveAdminError(
    new RequestTimeoutError(),
    tEl,
    tEl("admin.loadError"),
  );
  assert.equal(adminEl.message, tEl("common.requestTimeout"));
  assert.notEqual(adminEl.message, tEl("common.offline"));

  // 3. Requests mutation error resolver maps RequestTimeoutError to common.requestTimeout.
  const reqEn = requestsMod.resolveRequestMutationError(
    new RequestTimeoutError(),
    tEn,
    tEn("requests.failedToCancel"),
  );
  assert.deepEqual(reqEn, {
    message: tEn("common.requestTimeout"),
    diagnostic: { detail: tEn("common.requestTimeout") },
  });
  assert.notEqual(reqEn.message, tEn("common.offline"));

  const reqEl = requestsMod.resolveRequestMutationError(
    new RequestTimeoutError(),
    tEl,
    tEl("requests.failedToCancel"),
  );
  assert.deepEqual(reqEl, {
    message: tEl("common.requestTimeout"),
    diagnostic: { detail: tEl("common.requestTimeout") },
  });

  // 4. Login classifies RequestTimeoutError as temporary unavailability while NetworkError maps to offline.
  assert.equal(isUnavailableLoginError(new RequestTimeoutError()), true);
  assert.equal(classifyLoginError(new RequestTimeoutError()), "unavailable");
  assert.equal(isUnavailableLoginError(new NetworkError()), false);
  assert.equal(classifyLoginError(new NetworkError()), "offline");

  // 5. ChatQuotaWidget maps RequestTimeoutError to common.requestTimeout before NetworkError.
  const chatWidgetsSrc = fs.readFileSync("./src/components/chat/ChatQuotaWidget.tsx", "utf-8");
  assert.match(
    chatWidgetsSrc,
    /else\s+if\s*\(err\s+instanceof\s+RequestTimeoutError\)\s*\{\s*msg\s*=\s*t\("common\.requestTimeout"\);/,
  );
});

test("Login.tsx separates callback waiting copy, cancel reset, and HTTP 400 retry transitions", async () => {
  const {
    isAuthCallbackPath,
    getWaitingMessageKey,
    classifyBadRequestPhase,
  } = loginMod;

  // Callback route matching works at root and under subpath deployments.
  assert.equal(isAuthCallbackPath("/auth/callback"), true);
  assert.equal(isAuthCallbackPath("/hub/auth/callback"), true);
  assert.equal(isAuthCallbackPath("/login"), false);
  assert.equal(isAuthCallbackPath("/"), false);

  // Waiting copy shows same-tab callback text on callback or while startLogin is pending (authUrl === null).
  assert.equal(getWaitingMessageKey(true, null), "login.completingCallback");
  assert.equal(getWaitingMessageKey(true, "https://app.plex.tv/auth"), "login.completingCallback");
  assert.equal(getWaitingMessageKey(false, null), "login.completingCallback");
  // Separate-window copy renders only when not in callback mode and a Plex popup URL exists.
  assert.equal(getWaitingMessageKey(false, "https://app.plex.tv/auth"), "login.openedTab");

  // HTTP 400 maps to handoff only on initial callback claim, and to failed on retries.
  assert.equal(classifyBadRequestPhase(true), "handoff");
  assert.equal(classifyBadRequestPhase(false), "failed");

  // Source wiring checks for state reset, URL replacement, and Cancel label.
  const loginSrc = fs.readFileSync("./src/pages/Login.tsx", "utf-8");
  const hookSrc = fs.readFileSync("./src/hooks/usePlexSignIn.ts", "utf-8");
  assert.doesNotMatch(loginSrc, /window\.location\.pathname\.endsWith\("\/auth\/callback"\)/);
  assert.match(loginSrc, /useState\(\(\)\s*=>\s*\n?\s*isAuthCallbackPath\(location\.pathname\)/);
  assert.match(loginSrc, /navigate\("\/login",\s*\{\s*replace:\s*true\s*\}\)/);
  assert.match(loginSrc, /usePlexSignIn\(\{\s*refresh,\s*onCallback,?\s*\}\)/);
  assert.match(hookSrc, /startPolling\(true\)/);
  assert.match(hookSrc, /startPolling\(false\)/);
  assert.match(hookSrc, /setPhase\(classifyBadRequestPhase\(allowHandoff\)\)/);
  assert.match(loginSrc, /t\(getWaitingMessageKey\(onCallback,\s*authUrl\)\)/);
  assert.match(loginSrc, /t\("login\.cancel"\)/);

  // Translations define completingCallback and cancel in both EN and EL while keeping retry for SessionExpiredBanner.
  const i18nMod = await server.ssrLoadModule("./src/i18n.ts");
  const resources = i18nMod.default.options.resources;
  for (const lang of ["en", "el"]) {
    const login = resources[lang].translation.login;
    assert.equal(typeof login.completingCallback, "string");
    assert.ok(login.completingCallback.length > 0);
    assert.equal(typeof login.cancel, "string");
    assert.ok(login.cancel.length > 0);
    assert.equal(typeof login.retry, "string");
    assert.ok(login.retry.length > 0);
    assert.equal(typeof login.maintenance, "string");
    assert.ok(login.maintenance.length > 0);
    assert.equal(typeof login.serverUnavailableRetry, "string");
    assert.ok(login.serverUnavailableRetry.includes("{{seconds}}"));
  }
});

test("Login.tsx classifies structured 503 maintenance and Retry-After errors and wires maintenance/retry UI copy", async () => {
  const {
    classifyLoginError,
    isImmediateStopLoginError,
    getLoginRetryAfterSeconds,
    isUnavailableLoginError,
  } = loginMod;
  const { ApiError, NetworkError, RequestTimeoutError } = apiMod;

  const maintenanceErr = new ApiError(503, "Plex in maintenance", "service_in_maintenance");
  const breakerWithRetry = new ApiError(503, "Plex breaker open", "service_temporarily_unavailable", 35);
  const breakerZeroRetry = new ApiError(503, "Plex breaker open", "service_temporarily_unavailable", 0);
  const breakerNoRetry = new ApiError(503, "Plex breaker open", "service_temporarily_unavailable");
  const generic503 = new ApiError(503, "Service Unavailable");
  const generic500 = new ApiError(500, "Internal Server Error");
  const generic502 = new ApiError(502, "Bad Gateway", "upstream_unavailable");

  // classifyLoginError distinguishes planned maintenance from unavailable and failed.
  assert.equal(classifyLoginError(maintenanceErr), "maintenance");
  assert.equal(classifyLoginError(breakerWithRetry), "unavailable");
  assert.equal(classifyLoginError(breakerZeroRetry), "unavailable");
  assert.equal(classifyLoginError(breakerNoRetry), "unavailable");
  assert.equal(classifyLoginError(generic503), "unavailable");
  assert.equal(classifyLoginError(generic500), "unavailable");
  assert.equal(classifyLoginError(generic502), "unavailable");
  assert.equal(classifyLoginError(new NetworkError()), "offline");
  assert.equal(classifyLoginError(new RequestTimeoutError()), "unavailable");

  // Only structured 503 maintenance and open-breaker responses trigger immediate stop.
  assert.equal(isImmediateStopLoginError(maintenanceErr), true);
  assert.equal(isImmediateStopLoginError(breakerWithRetry), true);
  assert.equal(isImmediateStopLoginError(breakerZeroRetry), true);
  assert.equal(isImmediateStopLoginError(breakerNoRetry), true);
  assert.equal(isImmediateStopLoginError(generic503), false);
  assert.equal(isImmediateStopLoginError(generic500), false);
  assert.equal(isImmediateStopLoginError(generic502), false);
  assert.equal(isImmediateStopLoginError(new NetworkError()), false);
  assert.equal(isImmediateStopLoginError(new RequestTimeoutError()), false);

  // Generic 5xx still counts as unavailable for 3-attempt polling tolerance.
  assert.equal(isUnavailableLoginError(generic500), true);
  assert.equal(isUnavailableLoginError(generic503), true);

  // getLoginRetryAfterSeconds extracts positive cooldown only for service_temporarily_unavailable.
  assert.equal(getLoginRetryAfterSeconds(breakerWithRetry), 35);
  assert.equal(getLoginRetryAfterSeconds(breakerZeroRetry), null);
  assert.equal(getLoginRetryAfterSeconds(breakerNoRetry), null);
  assert.equal(getLoginRetryAfterSeconds(maintenanceErr), null);
  assert.equal(getLoginRetryAfterSeconds(generic503), null);
  assert.equal(getLoginRetryAfterSeconds(new NetworkError()), null);

  // Login.tsx and SessionExpiredBanner.tsx both wire maintenance and retry-after copy.
  const loginSrc = fs.readFileSync("./src/pages/Login.tsx", "utf-8");
  const bannerSrc = fs.readFileSync("./src/components/SessionExpiredBanner.tsx", "utf-8");
  assert.match(loginSrc, /t\("login\.maintenance"\)/);
  assert.match(loginSrc, /t\("login\.serverUnavailableRetry",\s*\{\s*seconds:\s*retryAfterSeconds\s*\}\)/);
  assert.match(bannerSrc, /t\("login\.maintenance"\)/);
  assert.match(bannerSrc, /t\("login\.serverUnavailableRetry",\s*\{\s*seconds:\s*retryAfterSeconds\s*\}\)/);
});

test("LoginPage is offline-aware, gates sign-in controls, wires retry refresh, and clears stale offline state on reconnect", () => {
  const loginSrc = fs.readFileSync("./src/pages/Login.tsx", "utf-8");
  const bannerSrc = fs.readFileSync("./src/components/SessionExpiredBanner.tsx", "utf-8");

  // Reads offline from useAuth() and guards signIn() while offline.
  assert.match(loginSrc, /const\s*\{\s*refresh,\s*sessionExpired,\s*offline\s*\}\s*=\s*useAuth\(\)/);
  assert.match(loginSrc, /const\s+signIn\s*=\s*useCallback\(async\s*\(\)\s*=>\s*\{\s*if\s*\(offline\)\s*return;/);

  // Wires guarded handleRetry calling refresh() and renders common.retry primary button when offline.
  assert.match(loginSrc, /const\s+handleRetry\s*=\s*useCallback\(async\s*\(\)\s*=>\s*\{[\s\S]*?await\s+refresh\(\);[\s\S]*?\},\s*\[refresh,\s*retrying\]\)/);
  assert.match(loginSrc, /onClick=\{\(\)\s*=>\s*void\s+handleRetry\(\)\}/);
  assert.match(loginSrc, /t\("common\.retry"\)/);

  // Disables handoff sign-in button while offline.
  assert.match(loginSrc, /ref=\{handoffButtonRef\}[\s\S]*?disabled=\{offline\}/);

  // Suppresses serverUnavailable card and announcement while offline.
  assert.match(loginSrc, /if\s*\(phase\s*===\s*"unavailable"\s*&&\s*!offline\)/);
  assert.match(loginSrc, /\{phase\s*===\s*"unavailable"\s*&&\s*!offline\s*&&\s*\(/);

  // Resets stale "offline" phase back to "idle" when connectivity returns.
  assert.match(loginSrc, /if\s*\(!offline\s*&&\s*phase\s*===\s*"offline"\)\s*\{\s*reset\(\);\s*\}/);

  // SessionExpiredBanner also handles phase === "offline" with common.offlineBanner.
  assert.match(bannerSrc, /offline\s*\|\|\s*phase\s*===\s*"offline"\s*\?\s*t\("common\.offlineBanner"\)/);
});
