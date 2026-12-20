import assert from "node:assert/strict";
import fs from "node:fs";
import { after, before, beforeEach, describe, it } from "node:test";
import React from "react";
import { createServer } from "vite";

// ---------------------------------------------------------------------------
// Minimal browser globals for Node test execution
// ---------------------------------------------------------------------------
const docListeners = new Map();
const mockDocument = {
  hidden: false,
  visibilityState: "visible",
  documentElement: { lang: "en" },
  addEventListener(type, fn) {
    let set = docListeners.get(type);
    if (!set) {
      set = new Set();
      docListeners.set(type, set);
    }
    set.add(fn);
  },
  removeEventListener(type, fn) {
    docListeners.get(type)?.delete(fn);
  },
};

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

globalThis.window = globalThis;
globalThis.document = mockDocument;
globalThis.window.localStorage = createMemoryStorage();
globalThis.window.sessionStorage = createMemoryStorage();
globalThis.localStorage = globalThis.window.localStorage;
globalThis.sessionStorage = globalThis.window.sessionStorage;

// ---------------------------------------------------------------------------
// Minimal React 18 hook test harness
// ---------------------------------------------------------------------------
const ReactInternals = React.__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED;

function depsChanged(prev, next) {
  if (!prev || !next) return true;
  if (prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i++) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

function renderHook(hookFn, initialProps) {
  const states = [];
  const effects = [];
  let cursor = 0;
  let currentProps = initialProps;
  let result;
  let pendingRerender = false;
  let unmounted = false;

  const scheduleRerender = () => {
    if (unmounted || pendingRerender) return;
    pendingRerender = true;
    queueMicrotask(() => {
      pendingRerender = false;
      if (!unmounted) render();
    });
  };

  const dispatcher = {
    useState(initial) {
      const idx = cursor++;
      if (!(idx in states)) {
        states[idx] = typeof initial === "function" ? initial() : initial;
      }
      const setState = (next) => {
        const value = typeof next === "function" ? next(states[idx]) : next;
        if (!Object.is(value, states[idx])) {
          states[idx] = value;
          scheduleRerender();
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

  const effectSlots = new Map();

  function render() {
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
      unmounted = true;
      for (const slot of effectSlots.values()) {
        if (slot.cleanup) slot.cleanup();
      }
      effectSlots.clear();
    },
  };
}

const flushMicrotasks = async (rounds = 6) => {
  for (let i = 0; i < rounds; i++) {
    await new Promise((r) => queueMicrotask(r));
  }
};

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? "OK" : "Error",
    async json() {
      return body;
    },
  };
}

let server;
let apiMod;
let layoutMod;
let i18nMod;

before(async () => {
  server = await createServer({
    server: { middlewareMode: true },
    appType: "custom",
    logLevel: "error",
  });
  apiMod = await server.ssrLoadModule("./src/api.ts");
  layoutMod = await server.ssrLoadModule("./src/components/Layout.tsx");
  i18nMod = await server.ssrLoadModule("./src/i18n.ts");
});

after(async () => {
  await server?.close();
});

describe("Session-expired recovery & badge polling pause", () => {
  let fetchCalls;

  beforeEach(() => {
    apiMod.clearApiCache();
    fetchCalls = [];
    mockDocument.hidden = false;
    mockDocument.visibilityState = "visible";
  });

  it("pauses useUnseenSubtitles and useAdminAttentionCount polling when paused (sessionExpired) and resumes on recovery", async () => {
    globalThis.fetch = async (url, init) => {
      fetchCalls.push({ url, method: init?.method ?? "GET" });
      if (url.endsWith("/subtitles/unseen")) {
        return jsonResponse({ unseen: 2 });
      }
      if (url.endsWith("/admin/overview")) {
        return jsonResponse({
          open_escalations: 1,
          unresolved_escalations: 1,
          pending_approvals: 1,
          stuck_downloads: 0,
          active_streams: 0,
          services: {},
          disks: [],
          arr_health: { radarr: [], sonarr: [] },
        });
      }
      return jsonResponse({});
    };

    // Mounted with paused = true: zero background badge requests should fire.
    const subHook = renderHook(
      ({ signedIn, section, paused }) => layoutMod.useUnseenSubtitles(signedIn, section, paused),
      { signedIn: true, section: "", paused: true },
    );
    const adminHook = renderHook(
      ({ enabled, section, paused }) => layoutMod.useAdminAttentionCount(enabled, section, paused),
      { enabled: true, section: "", paused: true },
    );
    await flushMicrotasks();

    assert.equal(fetchCalls.filter((c) => c.url.endsWith("/subtitles/unseen")).length, 0);
    assert.equal(fetchCalls.filter((c) => c.url.endsWith("/admin/overview")).length, 0);

    // Flipping paused to false (session restored) resumes polling immediately.
    subHook.rerender({ signedIn: true, section: "", paused: false });
    adminHook.rerender({ enabled: true, section: "", paused: false });
    await flushMicrotasks();

    assert.equal(fetchCalls.filter((c) => c.url.endsWith("/subtitles/unseen")).length, 1);
    assert.equal(fetchCalls.filter((c) => c.url.endsWith("/admin/overview")).length, 1);
    assert.equal(subHook.current, 2);
    assert.equal(adminHook.current, 2);

    subHook.unmount();
    adminHook.unmount();
  });

  it("auth.tsx preserves user on mid-session 401, clears signed-in hint, and clears sessionExpired on refresh or signOut", () => {
    const authSrc = fs.readFileSync("./src/auth.tsx", "utf-8");

    // AuthState exposes sessionExpired
    assert.match(authSrc, /sessionExpired:\s*boolean;/);
    assert.match(authSrc, /const\s+\[sessionExpired,\s*setSessionExpired\]\s*=\s*useState\(false\)/);

    // Transport unauthorized handler keeps user mounted when userRef.current is set
    assert.match(
      authSrc,
      /event\.type\s*===\s*"unauthorized"[\s\S]*?if\s*\(userRef\.current\)\s*\{[\s\S]*?saveReturnPath\(activeRouteRef\.current\);[\s\S]*?setSignedInHint\(false\);[\s\S]*?setSessionExpired\(true\);[\s\S]*?setOffline\(false\);[\s\S]*?\}/,
    );

    // refresh() clears sessionExpired on success and keeps user mounted on mid-session 401
    assert.match(authSrc, /const me = await api\.me\(\);[\s\S]*?setSessionExpired\(false\);/);
    assert.match(
      authSrc,
      /error instanceof ApiError && error\.status === 401[\s\S]*?if\s*\(userRef\.current\)\s*\{[\s\S]*?setSessionExpired\(true\);/,
    );

    // requireSignIn clears signed-in hint and marks sessionExpired = true
    assert.match(
      authSrc,
      /const requireSignIn = useCallback\(\(\) => \{[\s\S]*?setSignedInHint\(false\);[\s\S]*?setSessionExpired\(true\);[\s\S]*?setUser\(null\);/,
    );

    // Explicit signOut clears sessionExpired = false and signed-in hint
    assert.match(
      authSrc,
      /const signOut = useCallback\(async \(\) => \{[\s\S]*?setSignedInHint\(false\);[\s\S]*?setSessionExpired\(false\);[\s\S]*?setUser\(null\);/,
    );
  });

  it("SessionExpiredBanner, App, Layout, and Login wire up the banner, in-place Plex login, and login warning", () => {
    const bannerSrc = fs.readFileSync("./src/components/SessionExpiredBanner.tsx", "utf-8");
    const appSrc = fs.readFileSync("./src/App.tsx", "utf-8");
    const layoutSrc = fs.readFileSync("./src/components/Layout.tsx", "utf-8");
    const loginSrc = fs.readFileSync("./src/pages/Login.tsx", "utf-8");

    // SessionExpiredBanner uses role="alert", Plex PIN flow, and standalone PWA guard
    assert.match(bannerSrc, /role="alert"/);
    assert.match(bannerSrc, /api\.startLogin\(\)/);
    assert.match(bannerSrc, /api\.claimLogin\(\)/);
    assert.match(bannerSrc, /isStandalone\(\)/);
    assert.match(bannerSrc, /await refresh\(\)/);
    assert.match(bannerSrc, /t\("common\.sessionExpiredBanner"\)/);
    assert.match(bannerSrc, /t\("login\.signIn"\)/);

    // Mounted at root level in App.tsx above authenticated routes
    assert.match(appSrc, /import\s+\{\s*SessionExpiredBanner\s*\}\s+from\s+"\.\/components\/SessionExpiredBanner"/);
    assert.match(appSrc, /<SessionExpiredBanner\s*\/>\s*<Layout>/);

    // Layout passes sessionExpired into badge hooks
    assert.match(layoutSrc, /useUnseenSubtitles\(Boolean\(user\?\.id\),\s*section,\s*sessionExpired\)/);
    assert.match(
      layoutSrc,
      /useAdminAttentionCount\(\s*Boolean\(user\?\.id\)\s*&&\s*isAdmin,\s*section,\s*sessionExpired,?\s*\)/,
    );

    // LoginPage renders session-expired alert banner when sessionExpired is true
    assert.match(loginSrc, /sessionExpired\s*&&\s*phase\s*===\s*"idle"/);
    assert.match(loginSrc, /t\("login\.sessionExpired"\)/);
  });

  it("SessionExpiredBanner wraps labels cleanly on mobile without truncate and enforces 44px touch targets", () => {
    const bannerSrc = fs.readFileSync("./src/components/SessionExpiredBanner.tsx", "utf-8");

    assert.doesNotMatch(
      bannerSrc,
      /\btruncate\b/,
      "SessionExpiredBanner must not truncate recovery messages on narrow mobile viewports",
    );
    assert.match(
      bannerSrc,
      /rounded-2xl[\s\S]*?sm:rounded-full/,
      "SessionExpiredBanner must use a responsive rounded-2xl card on mobile and rounded-full pill on sm+",
    );
    assert.match(
      bannerSrc,
      /whitespace-normal break-words[\s\S]*?t\("login\.connecting"\)/,
      "SessionExpiredBanner waiting message must wrap with whitespace-normal break-words",
    );
    assert.match(
      bannerSrc,
      /whitespace-normal break-words[\s\S]*?\{message\}/,
      "SessionExpiredBanner alert message must wrap with whitespace-normal break-words",
    );
    assert.match(
      bannerSrc,
      /hidden h-3\.5 w-px shrink-0 bg-white\/15 sm:block/,
      "SessionExpiredBanner vertical divider must hide on stacked mobile widths",
    );
    assert.match(
      bannerSrc,
      /<a[\s\S]*?min-h-\[44px\][\s\S]*?t\("login\.openPlexAgain"\)/,
      "SessionExpiredBanner fallback link must enforce a 44px minimum height",
    );
    assert.match(
      bannerSrc,
      /<button[\s\S]*?min-h-\[44px\][\s\S]*?t\("login\.signIn"\)/,
      "SessionExpiredBanner sign-in button must enforce a 44px minimum height",
    );
  });

  it("i18n.ts provides English and Greek copy for session-expired banner and login notice", () => {
    assert.equal(
      i18nMod.en.common.sessionExpiredBanner,
      "Your session expired. Sign in again to continue.",
    );
    assert.equal(
      i18nMod.en.login.sessionExpired,
      "Your session expired. Sign in again to continue.",
    );
    assert.equal(
      i18nMod.el.common.sessionExpiredBanner,
      "Η συνεδρία σου έληξε. Συνδέσου ξανά για να συνεχίσεις.",
    );
    assert.equal(
      i18nMod.el.login.sessionExpired,
      "Η συνεδρία σου έληξε. Συνδέσου ξανά για να συνεχίσεις.",
    );
  });
});
