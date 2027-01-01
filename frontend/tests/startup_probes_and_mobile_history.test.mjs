import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import React from "react";
import { createServer } from "vite";

const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function sseResponse(frames) {
  const encoder = new TextEncoder();
  const payload = frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join("");
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(payload));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

async function flushMicrotasks(ticks = 6) {
  for (let i = 0; i < ticks; i += 1) {
    await Promise.resolve();
  }
}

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

function createMockDomEnv() {
  const listeners = new Map();
  const mockDocument = {
    hidden: false,
    visibilityState: "visible",
    addEventListener(type, fn) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(event) {
      for (const fn of listeners.get(event.type) ?? []) {
        fn(event);
      }
    },
  };
  return { mockDocument, listeners };
}

const ReactInternals = React.__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED;

function renderHook(hookFn, initialProps) {
  let currentProps = initialProps;
  let result;
  let unmounted = false;
  const states = [];
  const effects = [];
  const effectSlots = new Map();
  let cursor = 0;

  function depsChanged(prev, next) {
    if (!prev || !next || prev.length !== next.length) return true;
    for (let i = 0; i < prev.length; i += 1) {
      if (!Object.is(prev[i], next[i])) return true;
    }
    return false;
  }

  const dispatcher = {
    useState(initial) {
      const idx = cursor++;
      if (!(idx in states)) {
        states[idx] = typeof initial === "function" ? initial() : initial;
      }
      const setState = (next) => {
        const prev = states[idx];
        const value = typeof next === "function" ? next(prev) : next;
        if (!Object.is(prev, value)) {
          states[idx] = value;
          if (!unmounted) render();
        }
      };
      return [states[idx], setState];
    },
    useRef(initial) {
      const idx = cursor++;
      if (!(idx in states)) {
        states[idx] = { current: initial };
      }
      return states[idx];
    },
    useCallback(fn, deps) {
      const idx = cursor++;
      const prev = states[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        states[idx] = { fn, deps };
      }
      return states[idx].fn;
    },
    useMemo(factory, deps) {
      const idx = cursor++;
      const prev = states[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        states[idx] = { value: factory(), deps };
      }
      return states[idx].value;
    },
    useEffect(create, deps) {
      const idx = cursor++;
      effects.push({ idx, create, deps });
    },
  };

  function render() {
    if (unmounted) return;
    cursor = 0;
    effects.length = 0;
    const prevDispatcher = ReactInternals.ReactCurrentDispatcher.current;
    ReactInternals.ReactCurrentDispatcher.current = dispatcher;
    try {
      result = hookFn(currentProps);
    } finally {
      ReactInternals.ReactCurrentDispatcher.current = prevDispatcher;
    }

    for (const eff of effects) {
      const prev = effectSlots.get(eff.idx);
      if (!prev || depsChanged(prev.deps, eff.deps)) {
        if (prev?.cleanup) prev.cleanup();
        const cleanup = eff.create();
        effectSlots.set(eff.idx, {
          deps: eff.deps,
          cleanup: typeof cleanup === "function" ? cleanup : undefined,
        });
      }
    }
  }

  render();

  return {
    get current() {
      return result;
    },
    rerender(nextProps) {
      currentProps = nextProps;
      render();
    },
    unmount() {
      if (unmounted) return;
      unmounted = true;
      for (const slot of effectSlots.values()) {
        if (slot.cleanup) slot.cleanup();
      }
      effectSlots.clear();
    },
  };
}

let server;
let apiMod;
let pollingMod;
let pushMod;
let mockDocument;

const REAL_DATE_NOW = Date.now;
const REAL_FETCH = globalThis.fetch;
const REAL_SET_TIMEOUT = globalThis.setTimeout;
const REAL_CLEAR_TIMEOUT = globalThis.clearTimeout;
const REAL_DOCUMENT = globalThis.document;
const REAL_LOCAL_STORAGE = globalThis.localStorage;
const REAL_NOTIFICATION = globalThis.Notification;
const REAL_PUSH_MANAGER = globalThis.PushManager;
const REAL_NAVIGATOR_DESC = Object.getOwnPropertyDescriptor(globalThis, "navigator");

before(async () => {
  const dom = createMockDomEnv();
  mockDocument = dom.mockDocument;
  globalThis.document = mockDocument;
  globalThis.window = globalThis;
  globalThis.localStorage = createMemoryStorage();

  server = await createServer({
    root: frontendRoot,
    server: { middlewareMode: true, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true },
    appType: "custom",
    logLevel: "silent",
  });

  apiMod = await server.ssrLoadModule("./src/api.ts");
  pollingMod = await server.ssrLoadModule("./src/hooks/usePolling.ts");
  pushMod = await server.ssrLoadModule("./src/utils/push.ts");
});

after(async () => {
  await server?.close();
  Date.now = REAL_DATE_NOW;
  globalThis.fetch = REAL_FETCH;
  globalThis.setTimeout = REAL_SET_TIMEOUT;
  globalThis.clearTimeout = REAL_CLEAR_TIMEOUT;
  globalThis.document = REAL_DOCUMENT;
  globalThis.localStorage = REAL_LOCAL_STORAGE;
  globalThis.Notification = REAL_NOTIFICATION;
  globalThis.PushManager = REAL_PUSH_MANAGER;
  if (REAL_NAVIGATOR_DESC) {
    Object.defineProperty(globalThis, "navigator", REAL_NAVIGATOR_DESC);
  }
});

describe("usePolling initialDelayMs lifecycle and cleanup", () => {
  let scheduled;
  let nextTimerId;

  beforeEach(() => {
    scheduled = [];
    nextTimerId = 1;
    mockDocument.hidden = false;
    mockDocument.visibilityState = "visible";
    globalThis.setTimeout = (fn, delay) => {
      const id = nextTimerId++;
      scheduled.push({ id, fn, delay, cleared: false });
      return id;
    };
    globalThis.clearTimeout = (id) => {
      const item = scheduled.find((t) => t.id === id);
      if (item) item.cleared = true;
    };
  });

  it("defers the first poll by initialDelayMs and then schedules regular activeMs ticks", async () => {
    let calls = 0;
    const poll = async () => {
      calls += 1;
    };

    const hook = renderHook(
      ({ enabled }) => pollingMod.usePolling(poll, { activeMs: 60_000, enabled, initialDelayMs: 1_500 }),
      { enabled: true },
    );

    await flushMicrotasks();
    assert.equal(calls, 0, "poll must not run synchronously on mount when initialDelayMs > 0");
    assert.equal(scheduled.length, 1);
    assert.equal(scheduled[0].delay, 1_500);
    assert.equal(scheduled[0].cleared, false);

    // Fire the initial startup delay timer
    scheduled[0].cleared = true;
    scheduled[0].fn();
    await flushMicrotasks();

    assert.equal(calls, 1, "poll must run once initialDelayMs fires");
    const nextTick = scheduled.find((t) => !t.cleared && t.delay === 60_000);
    assert.ok(nextTick, "subsequent poll tick must use activeMs (60_000ms)");

    hook.unmount();
  });

  it("cancels pending initialDelayMs timer on unmount and when enabled becomes false", async () => {
    let calls = 0;
    const poll = async () => {
      calls += 1;
    };

    const hook1 = renderHook(
      ({ enabled }) => pollingMod.usePolling(poll, { activeMs: 60_000, enabled, initialDelayMs: 1_500 }),
      { enabled: true },
    );
    assert.equal(scheduled.length, 1);
    hook1.unmount();
    assert.equal(scheduled[0].cleared, true, "unmount must clear pending initialDelayMs timer");
    assert.equal(calls, 0);

    const hook2 = renderHook(
      ({ enabled }) => pollingMod.usePolling(poll, { activeMs: 60_000, enabled, initialDelayMs: 1_500 }),
      { enabled: true },
    );
    assert.equal(scheduled.length, 2);
    hook2.rerender({ enabled: false });
    assert.equal(scheduled[1].cleared, true, "enabled: false must clear pending initialDelayMs timer");
    assert.equal(calls, 0);

    hook2.unmount();
  });

  it("cancels pending initialDelayMs timer when tab hides and runs immediately when visible again", async () => {
    let calls = 0;
    const poll = async () => {
      calls += 1;
    };

    const hook = renderHook(
      ({ enabled }) => pollingMod.usePolling(poll, { activeMs: 60_000, enabled, initialDelayMs: 1_500 }),
      { enabled: true },
    );
    assert.equal(scheduled.length, 1);
    assert.equal(scheduled[0].cleared, false);

    // Tab hides before initial delay fires -> timer must be cleared
    mockDocument.hidden = true;
    mockDocument.visibilityState = "hidden";
    mockDocument.dispatchEvent({ type: "visibilitychange" });
    assert.equal(scheduled[0].cleared, true, "hiding tab must cancel pending initialDelayMs timer");
    assert.equal(calls, 0);

    // Tab becomes visible again -> runs immediately
    mockDocument.hidden = false;
    mockDocument.visibilityState = "visible";
    mockDocument.dispatchEvent({ type: "visibilitychange" });
    await flushMicrotasks();
    assert.equal(calls, 1, "returning to visible tab must run poll");

    hook.unmount();
  });
});

describe("/chat/conversations SWR caching and streamChat invalidation", () => {
  let fetchCalls;
  let now;

  beforeEach(() => {
    globalThis.setTimeout = REAL_SET_TIMEOUT;
    globalThis.clearTimeout = REAL_CLEAR_TIMEOUT;
    apiMod.clearApiCache();
    fetchCalls = [];
    now = 1_700_000_000_000;
    Date.now = () => now;
  });

  it("serves /chat/conversations from SLOW cache within TTL and invalidates on streamChat done", async () => {
    let listVersion = 1;
    globalThis.fetch = async (url, init) => {
      const method = init?.method ?? "GET";
      fetchCalls.push({ url, method });
      if (url.endsWith("/chat/conversations") && method === "GET") {
        return jsonResponse({
          conversations: [{ id: listVersion, title: `Thread ${listVersion}`, updated_at: "2026-01-01T00:00:00Z" }],
        });
      }
      if (url.endsWith("/chat/stream") && method === "POST") {
        listVersion = 2;
        return sseResponse([
          { type: "text", content: "Hello" },
          { type: "done", conversation_id: 2 },
        ]);
      }
      return jsonResponse({ ok: true });
    };

    // 1. Initial fetch populates SLOW cache
    const first = await apiMod.api.conversations();
    assert.equal(first.conversations[0].title, "Thread 1");
    assert.equal(fetchCalls.filter((c) => c.url.endsWith("/chat/conversations")).length, 1);

    // 2. Second fetch within 30s TTL hits memory cache with zero network requests
    now += 10_000;
    const cached = await apiMod.api.conversations();
    assert.equal(cached.conversations[0].title, "Thread 1");
    assert.equal(fetchCalls.filter((c) => c.url.endsWith("/chat/conversations")).length, 1);

    // 3. Completing streamChat invalidates /chat/conversations BEFORE onEvent(done) runs
    let cacheDuringDoneEvent = "not-checked";
    await apiMod.streamChat("hi", null, (event) => {
      if (event.type === "done") {
        cacheDuringDoneEvent = apiMod.peekApiCache("/chat/conversations");
      }
    });
    assert.equal(
      cacheDuringDoneEvent,
      undefined,
      "streamChat must invalidate /chat/conversations before firing onEvent(done)",
    );

    // 4. Subsequent api.conversations() fetches fresh thread list
    const fresh = await apiMod.api.conversations();
    assert.equal(fresh.conversations[0].title, "Thread 2");
    assert.equal(fetchCalls.filter((c) => c.url.endsWith("/chat/conversations")).length, 2);
  });
});

describe("push sync fingerprint self-healing and skip optimization", () => {
  let fetchCalls;
  let now;
  let currentVapidKey;
  let currentSub;
  let subscribeCalls;
  let unsubscribeCalls;

  function makeVapidBytes(str) {
    const padded = str.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (str.length % 4)) % 4);
    const raw = atob(padded);
    const buf = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i += 1) buf[i] = raw.charCodeAt(i);
    return buf.buffer;
  }

  function makeSubscription(endpoint, vapidB64) {
    return {
      endpoint,
      options: { applicationServerKey: makeVapidBytes(vapidB64) },
      toJSON: () => ({
        endpoint,
        keys: { p256dh: "p256dh-key", auth: "auth-key" },
      }),
      unsubscribe: async () => {
        unsubscribeCalls += 1;
        currentSub = null;
        return true;
      },
    };
  }

  beforeEach(() => {
    globalThis.setTimeout = REAL_SET_TIMEOUT;
    globalThis.clearTimeout = REAL_CLEAR_TIMEOUT;
    apiMod.clearApiCache();
    globalThis.localStorage = createMemoryStorage();
    fetchCalls = [];
    subscribeCalls = 0;
    unsubscribeCalls = 0;
    now = 1_700_000_000_000;
    Date.now = () => now;
    currentVapidKey = "AQIDBAUGBwg";
    currentSub = makeSubscription("https://push.example/sub-1", currentVapidKey);

    globalThis.PushManager = function PushManager() {};
    globalThis.Notification = {
      permission: "granted",
      requestPermission: async () => "granted",
    };

    const registration = {
      active: {},
      pushManager: {
        getSubscription: async () => currentSub,
        subscribe: async ({ applicationServerKey }) => {
          subscribeCalls += 1;
          currentSub = {
            endpoint: `https://push.example/sub-new-${subscribeCalls}`,
            options: { applicationServerKey: applicationServerKey.buffer },
            toJSON: () => ({
              endpoint: `https://push.example/sub-new-${subscribeCalls}`,
              keys: { p256dh: "p256dh-new", auth: "auth-new" },
            }),
            unsubscribe: async () => {
              unsubscribeCalls += 1;
              currentSub = null;
              return true;
            },
          };
          return currentSub;
        },
      },
    };

    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: {
        userAgent: "Mozilla/5.0 (Linux; Android 14)",
        serviceWorker: {
          getRegistration: async () => registration,
          ready: Promise.resolve(registration),
        },
      },
    });

    globalThis.fetch = async (url, init) => {
      const method = init?.method ?? "GET";
      fetchCalls.push({ url, method });
      if (url.endsWith("/push/key")) {
        return jsonResponse({ public_key: currentVapidKey });
      }
      if (url.endsWith("/push/subscribe") || url.endsWith("/push/unsubscribe")) {
        return jsonResponse({ ok: true });
      }
      return jsonResponse({});
    };
  });

  it("skips POST /api/push/subscribe when fingerprint matches and re-syncs on user change, VAPID rotation, TTL expiry, force, disable, or clear", async () => {
    const postCount = () => fetchCalls.filter((c) => c.url.endsWith("/push/subscribe") && c.method === "POST").length;

    // 1. First sync posts subscription and saves fingerprint
    assert.equal(await pushMod.syncPush({ userId: 7 }), true);
    assert.equal(postCount(), 1);
    assert.ok(globalThis.localStorage.getItem(pushMod.PUSH_SYNC_FINGERPRINT_KEY));

    // 2. Reload with same user, endpoint, and VAPID key within TTL skips POST /api/push/subscribe
    now += 60_000;
    assert.equal(await pushMod.syncPush({ userId: 7 }), true);
    assert.equal(postCount(), 1, "unchanged subscription within refresh window must skip POST /api/push/subscribe");

    // 3. Forced sync (e.g. controllerchange) re-posts subscription
    assert.equal(await pushMod.syncPush({ userId: 7, force: true }), true);
    assert.equal(postCount(), 2, "force: true must re-register subscription");

    // 4. Switching signed-in user re-posts subscription under new user
    assert.equal(await pushMod.syncPush({ userId: 8 }), true);
    assert.equal(postCount(), 3, "different userId must re-register subscription");

    // 5. Same user 8 again skips POST
    assert.equal(await pushMod.syncPush({ userId: 8 }), true);
    assert.equal(postCount(), 3);

    // 6. Expired refresh window triggers re-registration
    now += pushMod.PUSH_SYNC_REFRESH_MS + 1_000;
    assert.equal(await pushMod.syncPush({ userId: 8 }), true);
    assert.equal(postCount(), 4, "expired sync fingerprint must re-register subscription");

    // 7. Rotated VAPID key unsubscribes, re-subscribes, and posts new subscription
    apiMod.clearApiCache();
    currentVapidKey = "CQkJCQkJCQk";
    assert.equal(await pushMod.syncPush({ userId: 8 }), true);
    assert.equal(unsubscribeCalls, 1, "rotated VAPID key must unsubscribe stale PushSubscription");
    assert.equal(subscribeCalls, 1, "rotated VAPID key must subscribe with new VAPID key");
    assert.equal(postCount(), 5, "rotated VAPID key must POST updated subscription");

    // 8. Logout / clearPushSyncFingerprint clears local fingerprint and forces next sync to POST
    pushMod.clearPushSyncFingerprint();
    assert.equal(globalThis.localStorage.getItem(pushMod.PUSH_SYNC_FINGERPRINT_KEY), null);
    assert.equal(await pushMod.syncPush({ userId: 8 }), true);
    assert.equal(postCount(), 6, "clearing fingerprint on logout must force next sync to POST");

    // 9. disablePush clears fingerprint and sets opt-out
    await pushMod.disablePush();
    assert.equal(globalThis.localStorage.getItem(pushMod.PUSH_SYNC_FINGERPRINT_KEY), null);

    // 10. enablePush always forces registration
    assert.equal(await pushMod.enablePush(8), "on");
    assert.equal(postCount(), 7, "enablePush must always POST subscription");
  });
});

describe("Source contracts for mobile history gating, idle push sync, and alert deferral", () => {
  it("Chat.tsx gates history behind desktop matchMedia or openHistory, hydrates from cache, and defers alerts", () => {
    const chatSrc = fs.readFileSync(path.join(frontendRoot, "src/pages/Chat.tsx"), "utf-8");

    // Desktop matchMedia pattern matching lg breakpoint
    assert.match(chatSrc, /useMediaQuery\("\(min-width: 1024px\)",\s*true\)/);
    assert.match(chatSrc, /const shouldLoadHistory = isDesktop \|\| hasOpenedHistory;/);

    // Hydrates initial history state from peekApiCache("/chat/conversations")
    assert.match(
      chatSrc,
      /useState<ChatHistoryItem\[\]>\(\s*\(\)\s*=>\s*peekApiCache<\{\s*conversations:\s*ChatHistoryItem\[\]\s*\}>\("\/chat\/conversations"\)\?\.conversations\s*\?\?\s*\[\],?\s*\)/,
    );

    // Post-stream, post-report, and reconnect history reloads guarded by shouldLoadHistoryRef
    assert.match(chatSrc, /case "done":[\s\S]*?if \(shouldLoadHistoryRef\.current\)\s*\{\s*void loadHistory\(\);\s*\}/);
    assert.match(chatSrc, /if \(shouldLoadHistoryRef\.current && !historyLoadedOkRef\.current\)\s*\{\s*void loadHistory\(\);\s*\}/);

    // Alerts deferred via requestIdleCallback with setTimeout fallback and cleanup
    assert.match(chatSrc, /window\.requestIdleCallback\(triggerAlerts,\s*\{\s*timeout:\s*2000\s*\}\)/);
    assert.match(chatSrc, /window\.cancelIdleCallback\(idleId\)/);
  });

  it("Layout.tsx defers initial syncPush via requestIdleCallback, forces sync on controllerchange, and delays badge polls", () => {
    const layoutSrc = fs.readFileSync(path.join(frontendRoot, "src/components/Layout.tsx"), "utf-8");

    assert.match(layoutSrc, /window\.requestIdleCallback\(triggerInitialSync,\s*\{\s*timeout:\s*2000\s*\}\)/);
    assert.match(layoutSrc, /onControllerChange[\s\S]*?clearPushSyncFingerprint\(\);[\s\S]*?syncPush\(\{\s*userId,\s*force:\s*true\s*\}\)/);
    assert.match(layoutSrc, /const BADGE_INITIAL_DELAY_MS = 1_500;/);
    assert.match(layoutSrc, /usePolling\(poll,\s*\{[\s\S]*?initialDelayMs:\s*BADGE_INITIAL_DELAY_MS,/);

    const authSrc = fs.readFileSync(path.join(frontendRoot, "src/auth.tsx"), "utf-8");
    assert.match(authSrc, /signOut[\s\S]*?clearPushSyncFingerprint\(\);/);
    assert.match(authSrc, /requireSignIn[\s\S]*?clearPushSyncFingerprint\(\);/);
  });
});
