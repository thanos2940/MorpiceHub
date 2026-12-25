import assert from "node:assert/strict";
import fs from "node:fs";
import { after, before, beforeEach, describe, it } from "node:test";
import React from "react";
import { I18nextProvider } from "react-i18next";
import { MemoryRouter } from "react-router-dom";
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
globalThis.window.addEventListener ??= () => {};
globalThis.window.removeEventListener ??= () => {};
globalThis.window.matchMedia ??= () => ({
  matches: false,
  media: "",
  onchange: null,
  addListener: () => {},
  removeListener: () => {},
  addEventListener: () => {},
  removeEventListener: () => {},
  dispatchEvent: () => false,
});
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
let authMod;
let bannerMod;
let chatMod;
let layoutMod;
let i18nMod;
let plexSignInMod;

before(async () => {
  server = await createServer({
    server: { middlewareMode: true },
    appType: "custom",
    logLevel: "error",
  });
  apiMod = await server.ssrLoadModule("./src/api.ts");
  authMod = await server.ssrLoadModule("./src/auth.tsx");
  bannerMod = await server.ssrLoadModule("./src/components/SessionExpiredBanner.tsx");
  chatMod = await server.ssrLoadModule("./src/pages/Chat.tsx");
  layoutMod = await server.ssrLoadModule("./src/components/Layout.tsx");
  i18nMod = await server.ssrLoadModule("./src/i18n.ts");
  plexSignInMod = await server.ssrLoadModule("./src/hooks/usePlexSignIn.ts");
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
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    const scheduled = [];
    let nextId = 1;
    globalThis.setTimeout = (fn, delay) => {
      const id = nextId++;
      scheduled.push({ id, fn, delay, cleared: false });
      return id;
    };
    globalThis.clearTimeout = (id) => {
      const item = scheduled.find((t) => t.id === id);
      if (item) item.cleared = true;
    };

    globalThis.fetch = async (url, init) => {
      fetchCalls.push({ url, method: init?.method ?? "GET" });
      if (url.endsWith("/subtitles/unseen")) {
        return jsonResponse({ unseen: 2 });
      }
      if (url.endsWith("/admin/attention")) {
        return jsonResponse({
          open_escalations: 1,
          pending_approvals: 1,
        });
      }
      return jsonResponse({});
    };

    try {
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
      assert.equal(fetchCalls.filter((c) => c.url.endsWith("/admin/attention")).length, 0);

      // Flipping paused to false (session restored) schedules polling via initialDelayMs.
      subHook.rerender({ signedIn: true, section: "", paused: false });
      adminHook.rerender({ enabled: true, section: "", paused: false });
      for (const t of scheduled.filter((item) => !item.cleared && item.delay === 1_500)) {
        t.cleared = true;
        t.fn();
      }
      await flushMicrotasks();

      assert.equal(fetchCalls.filter((c) => c.url.endsWith("/subtitles/unseen")).length, 1);
      assert.equal(fetchCalls.filter((c) => c.url.endsWith("/admin/attention")).length, 1);
      assert.equal(subHook.current, 2);
      assert.equal(adminHook.current, 2);

      subHook.unmount();
      adminHook.unmount();
    } finally {
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
    }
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
    const hookSrc = fs.readFileSync("./src/hooks/usePlexSignIn.ts", "utf-8");
    const appSrc = fs.readFileSync("./src/App.tsx", "utf-8");
    const layoutSrc = fs.readFileSync("./src/components/Layout.tsx", "utf-8");
    const loginSrc = fs.readFileSync("./src/pages/Login.tsx", "utf-8");

    // SessionExpiredBanner announces via root LiveAnnouncer and delegates the Plex PIN flow to usePlexSignIn
    assert.match(bannerSrc, /useLiveAnnouncer/);
    assert.match(bannerSrc, /announce\(message,\s*!offline && phase === "waiting" \? "polite" : "assertive"\)/);
    assert.doesNotMatch(bannerSrc, /role="alert"/);
    assert.match(bannerSrc, /usePlexSignIn\(/);
    assert.match(bannerSrc, /saveReturnPath\(/);
    assert.match(bannerSrc, /t\("common\.sessionExpiredBanner"\)/);
    assert.match(bannerSrc, /t\("login\.signIn"\)/);
    assert.doesNotMatch(bannerSrc, /api\.claimLogin\(\)/);
    assert.doesNotMatch(bannerSrc, /pages\/Login/);

    // Shared usePlexSignIn hook owns startLogin, claimLogin, standalone guard, and refresh
    assert.match(hookSrc, /api\.startLogin\(\)/);
    assert.match(hookSrc, /api\.claimLogin\(\)/);
    assert.match(hookSrc, /isStandalone\(\)/);
    assert.match(hookSrc, /await refreshRef\.current\(\)/);

    const slotSrc = fs.readFileSync("./src/components/StatusBannerSlot.tsx", "utf-8");

    // Mounted in-flow via StatusBannerSlot inside Layout above <main> and in App shells
    assert.match(slotSrc, /lazy\(\(\)\s*=>\s*import\("\.\/SessionExpiredBanner"\)\)/);
    assert.match(slotSrc, /activeBanner === "session-expired"/);
    assert.match(slotSrc, /<QuietChunkBoundary\b/);
    assert.match(slotSrc, /<Suspense\b/);
    assert.match(slotSrc, /<SessionExpiredBanner\s*\/>/);
    assert.match(layoutSrc, /<StatusBannerSlot\s*\/>\s*<main\b/);
    assert.match(appSrc, /<StatusBannerSlot\s*\/>/);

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

  it("triggerInPlaceSignIn queues a one-shot trigger while SessionExpiredBanner is loading and fires once on registration", async () => {
    const inPlaceMod = await server.ssrLoadModule("./src/utils/inPlaceSignIn.ts");
    inPlaceMod.clearPendingInPlaceSignIn();

    // Calling before any listener mounts returns false and queues a one-shot trigger.
    assert.equal(inPlaceMod.triggerInPlaceSignIn(), false);

    let firedCount = 0;
    const unregister = inPlaceMod.registerInPlaceSignInListener(() => {
      firedCount += 1;
    });
    assert.equal(firedCount, 1, "Queued trigger must fire immediately when banner listener registers");

    // Subsequent registration must not re-fire the consumed one-shot trigger.
    let secondFiredCount = 0;
    const unregisterSecond = inPlaceMod.registerInPlaceSignInListener(() => {
      secondFiredCount += 1;
    });
    assert.equal(secondFiredCount, 0, "Pending trigger must be one-shot");

    // Calling while mounted fires synchronously and returns true.
    assert.equal(inPlaceMod.triggerInPlaceSignIn(), true);
    assert.equal(firedCount, 2);
    assert.equal(secondFiredCount, 1);

    unregister();
    unregisterSecond();
    inPlaceMod.clearPendingInPlaceSignIn();
  });

  it("SessionExpiredBanner wraps labels cleanly on mobile without truncate and enforces 44px touch targets", () => {
    const bannerSrc = fs.readFileSync("./src/components/SessionExpiredBanner.tsx", "utf-8");
    const slotSrc = fs.readFileSync("./src/components/StatusBannerSlot.tsx", "utf-8");

    assert.doesNotMatch(
      bannerSrc,
      /\btruncate\b/,
      "SessionExpiredBanner must not truncate recovery messages on narrow mobile viewports",
    );
    assert.match(
      bannerSrc,
      /<StatusBannerCard\b/,
      "SessionExpiredBanner must render inside StatusBannerCard",
    );
    assert.match(
      slotSrc,
      /flex-col[\s\S]*?rounded-card[\s\S]*?sm:flex-row/,
      "StatusBannerCard must stack vertically on mobile and align horizontally on sm+",
    );
    assert.match(
      slotSrc,
      /min-w-0 flex-1 break-words[\s\S]*?\{message\}/,
      "StatusBannerCard message must wrap with break-words",
    );
    assert.match(
      bannerSrc,
      /actionClass =[\s\S]*?min-h-\[44px\][\s\S]*?whitespace-normal/,
      "SessionExpiredBanner action controls must enforce 44px touch targets and wrap cleanly",
    );
    assert.match(
      bannerSrc,
      /<a[\s\S]*?className=\{actionClass\}[\s\S]*?t\("login\.openPlexAgain"\)/,
      "SessionExpiredBanner fallback link must enforce a 44px minimum height",
    );
    assert.match(
      bannerSrc,
      /<button[\s\S]*?className=\{actionClass\}[\s\S]*?t\("login\.signIn"\)/,
      "SessionExpiredBanner sign-in button must enforce a 44px minimum height",
    );
  });

  it("SessionExpiredBanner supports waiting Cancel, classifies NetworkError, enforces hit-44 on all controls, and coordinates offline state", async () => {
    const bannerSrc = fs.readFileSync("./src/components/SessionExpiredBanner.tsx", "utf-8");
    const offlineBannerSrc = fs.readFileSync("./src/components/OfflineBanner.tsx", "utf-8");
    const loginErrorsMod = await server.ssrLoadModule("./src/utils/loginErrors.ts");

    // All three button/link class variants enforce hit-44 and min-h-[44px]
    for (const varName of ["actionClass", "secondaryActionClass", "retryActionClass"]) {
      const match = bannerSrc.match(new RegExp(`const ${varName} =\\s*"([^"]+)"`));
      assert.ok(match, `Expected ${varName} definition in SessionExpiredBanner.tsx`);
      assert.match(match[1], /\bhit-44\b/, `${varName} must apply hit-44`);
      assert.match(match[1], /\bmin-h-\[44px\]/, `${varName} must apply min-h-[44px]`);
    }

    // Every button and link in SessionExpiredBanner uses one of the 44px class variants
    const interactiveTags = bannerSrc.match(/<(?:button|a)\b[\s\S]*?className=\{(?:actionClass|secondaryActionClass|retryActionClass)\}/g) ?? [];
    assert.equal(interactiveTags.length, 4, "Expected offline retry, cancel, openPlexAgain, and signIn controls");

    // Waiting phase exposes Cancel control that stops polling and restores idle
    // (Cancel is the shared usePlexSignIn reset(), which stops polling and restores idle.)
    const hookSrc = fs.readFileSync("./src/hooks/usePlexSignIn.ts", "utf-8");
    assert.match(hookSrc, /const reset = useCallback\(\(\) => \{\s*stopPolling\(\);\s*setPhase\("idle"\);/);
    assert.match(bannerSrc, /onClick=\{reset\}/);
    assert.match(bannerSrc, /t\("common\.cancel"\)/);

    // Reuses shared login error classification for both signIn() and startPolling()
    assert.match(hookSrc, /isUnavailableLoginError\(error\)/);
    assert.match(hookSrc, /setPhase\(classifyLoginError\(error\)\)/);
    assert.match(hookSrc, /from "\.\.\/utils\/loginErrors"/);
    assert.equal(loginErrorsMod.isOfflineLoginError(new apiMod.NetworkError()), true);
    assert.equal(loginErrorsMod.isUnavailableLoginError(new apiMod.NetworkError()), false);
    assert.equal(loginErrorsMod.classifyLoginError(new apiMod.NetworkError()), "offline");
    assert.equal(loginErrorsMod.classifyLoginError(new apiMod.ApiError(503, "Unavailable")), "unavailable");
    assert.equal(loginErrorsMod.classifyLoginError(new apiMod.ApiError(400, "Bad Request")), "failed");

    // Coordinates with OfflineBanner: OfflineBanner suppresses when user && sessionExpired,
    // and SessionExpiredBanner renders offline notice + Retry calling refresh()
    assert.match(offlineBannerSrc, /if\s*\(!offline\s*\|\|\s*\(user\s*&&\s*sessionExpired\)\)\s*return null;/);
    assert.match(bannerSrc, /const\s*\{\s*user,\s*offline,\s*sessionExpired,\s*refresh\s*\}\s*=\s*useAuth\(\)/);
    assert.match(bannerSrc, /t\("common\.offlineBanner"\)/);
    assert.match(bannerSrc, /t\("common\.retry"\)/);
    assert.match(bannerSrc, /onClick=\{\(\)\s*=>\s*void handleRetry\(\)\}/);
  });

  it("AuthProvider emits connectivity recovery when refresh() clears sessionExpired, and pages pause usePolling during sessionExpired", () => {
    const authSrc = fs.readFileSync("./src/auth.tsx", "utf-8");
    const chatSrc = fs.readFileSync("./src/pages/Chat.tsx", "utf-8");
    const requestsSrc = fs.readFileSync("./src/pages/Requests.tsx", "utf-8");
    const subtitlesSrc = fs.readFileSync("./src/pages/Subtitles.tsx", "utf-8");
    const adminSrc = fs.readFileSync("./src/pages/Admin.tsx", "utf-8");

    assert.match(authSrc, /const sessionExpiredRef = useRef\(sessionExpired\);/);
    assert.match(authSrc, /const recoveringFromSessionExpiry = sessionExpiredRef\.current;/);
    assert.match(
      authSrc,
      /if\s*\(recoveringFromOffline\s*\|\|\s*recoveringFromSessionExpiry\)\s*\{\s*emitConnectivityRecovery\(\);/,
    );

    assert.match(chatSrc, /usePolling\(checkStreamTelemetry,[\s\S]*?enabled:\s*active\s*&&\s*!sessionExpired/);
    assert.match(chatSrc, /usePolling\(checkDownloadTelemetry,[\s\S]*?enabled:\s*active\s*&&\s*!sessionExpired/);
    assert.match(requestsSrc, /usePolling\(fetchMyRequests,[\s\S]*?enabled:\s*!sessionExpired/);
    assert.match(subtitlesSrc, /usePolling\(fetchMine,[\s\S]*?enabled:\s*!sessionExpired/);
    assert.match(adminSrc, /usePolling\(pollSummary,[\s\S]*?enabled:\s*!sessionExpired/);
    assert.match(adminSrc, /usePolling\(pollOverview,[\s\S]*?enabled:\s*tab === "streams" && !sessionExpired/);
    assert.match(adminSrc, /usePolling\(pollLiveTab,[\s\S]*?enabled:\s*isLiveTab\s*&&\s*!sessionExpired/);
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
    assert.equal(
      i18nMod.en.chat.errors.unauthorized_restored,
      "You're signed back in. Try again to send your message.",
    );
    assert.equal(
      i18nMod.el.chat.errors.unauthorized_restored,
      "Συνδέθηκες ξανά. Δοκίμασε ξανά για να στείλεις το μήνυμά σου.",
    );
  });

  it("pauses Chat useChatTelemetry while sessionExpired, preserves telemetry on 401, and resumes on renewal", async () => {
    const sampleSession = {
      session_key: "sess-1",
      title: "Dune",
      media_type: "movie",
      player: "Apple TV",
      state: "playing",
      progress_percent: 42,
      video_decision: "direct play",
      audio_decision: "direct play",
      is_transcoding: false,
      diagnosis: { status: "direct_play", severity: "ok", summary: "Direct Play" },
    };
    const sampleDownload = {
      hash: "dl-1",
      name: "Dune.Part.Two.2024",
      progress: 0.55,
      state: "downloading",
      eta_seconds: 120,
      size_bytes: 1_000_000_000,
    };

    let mode = "ok";
    globalThis.fetch = async (url, init) => {
      fetchCalls.push({ url, method: init?.method ?? "GET" });
      if (mode === "401") {
        return jsonResponse({ detail: "Unauthorized" }, 401);
      }
      if (mode === "500") {
        return jsonResponse({ detail: "Server error" }, 500);
      }
      if (url.endsWith("/status/me")) {
        return jsonResponse({ available: true, sessions: [sampleSession] });
      }
      if (url.endsWith("/status/downloads")) {
        return jsonResponse({ downloads: [sampleDownload] });
      }
      return jsonResponse({});
    };

    const userDetachedRef = { current: false };
    const externalStreamHandoffRef = { current: false };
    let attachedStream = null;
    const setAttachedStream = (updater) => {
      attachedStream = typeof updater === "function" ? updater(attachedStream) : updater;
    };

    // Mounted with sessionExpired = true: zero telemetry requests should fire.
    const hook = renderHook(
      ({ active, sessionExpired }) =>
        chatMod.useChatTelemetry({
          active,
          sessionExpired,
          setAttachedStream,
          userDetachedRef,
          externalStreamHandoffRef,
        }),
      { active: true, sessionExpired: true },
    );
    try {
      await flushMicrotasks();

      assert.equal(fetchCalls.filter((c) => c.url.endsWith("/status/me")).length, 0);
      assert.equal(fetchCalls.filter((c) => c.url.endsWith("/status/downloads")).length, 0);

      // Flipping sessionExpired to false resumes polling and populates live telemetry.
      hook.rerender({ active: true, sessionExpired: false });
      await flushMicrotasks();

      assert.equal(fetchCalls.filter((c) => c.url.endsWith("/status/me")).length, 1);
      assert.equal(fetchCalls.filter((c) => c.url.endsWith("/status/downloads")).length, 1);
      assert.equal(hook.current.activeSession?.session_key, "sess-1");
      assert.equal(hook.current.activeDownloads.length, 1);
      assert.equal(attachedStream?.session_key, "sess-1");

      // An in-flight 401 rejection must preserve prior activeSession and activeDownloads.
      apiMod.clearApiCache();
      mode = "401";
      await hook.current.checkTelemetry();
      await flushMicrotasks();

      assert.equal(hook.current.activeSession?.session_key, "sess-1");
      assert.equal(hook.current.activeDownloads.length, 1);

      // Pausing again on expiry fires zero requests; renewing resumes and refreshes.
      const callsBeforePause = fetchCalls.length;
      hook.rerender({ active: true, sessionExpired: true });
      await flushMicrotasks();
      assert.equal(fetchCalls.length, callsBeforePause);

      mode = "ok";
      hook.rerender({ active: true, sessionExpired: false });
      await flushMicrotasks();
      assert.equal(
        fetchCalls.slice(callsBeforePause).filter((c) => c.url.endsWith("/status/me")).length,
        1,
      );
      assert.equal(
        fetchCalls.slice(callsBeforePause).filter((c) => c.url.endsWith("/status/downloads")).length,
        1,
      );

      // Non-401 errors still clear telemetry state as before.
      apiMod.clearApiCache();
      mode = "500";
      await hook.current.checkTelemetry();
      await flushMicrotasks();
      assert.equal(hook.current.activeSession, null);
      assert.equal(hook.current.activeDownloads.length, 0);
    } finally {
      hook.unmount();
    }
  });

  it("Chat ErrorNotice uses non-destructive in-place Sign in and switches to Retry after session renewal", async () => {
    const chatSrc = fs.readFileSync("./src/pages/Chat.tsx", "utf-8");

    // Chat.tsx no longer calls redundant refresh() on unauthorized stream errors
    // and no longer binds ErrorNotice Sign in to destructive requireSignIn().
    assert.doesNotMatch(chatSrc, /event\.code\s*===\s*"unauthorized"[\s\S]{0,80}refresh\(\)/);
    assert.doesNotMatch(chatSrc, /requireSignIn/);
    assert.match(chatSrc, /enabled:\s*active\s*&&\s*!sessionExpired/);
    assert.match(chatSrc, /triggerInPlaceSignIn\(\)/);

    // Behavioral check with real React tree: AuthProvider + SessionExpiredBanner + ErrorNotice.
    const prevDocument = globalThis.document;
    const prevOpen = globalThis.window.open;
    const prevAddEventListener = globalThis.window.addEventListener;
    const prevRemoveEventListener = globalThis.window.removeEventListener;
    const prevHTMLElement = globalThis.HTMLElement;
    const prevHTMLIFrameElement = globalThis.HTMLIFrameElement;
    const prevActEnv = globalThis.IS_REACT_ACT_ENVIRONMENT;

    class StubNode {
      constructor(nodeType, tagName = "") {
        this.nodeType = nodeType;
        this.tagName = tagName;
        this.nodeName = tagName;
        this.childNodes = [];
        this.parentNode = null;
        this.attributes = new Map();
        this.style = {};
        this._listeners = new Map();
        this.ownerDocument = null;
        this.textContentValue = "";
      }
      get firstChild() {
        return this.childNodes[0] ?? null;
      }
      get lastChild() {
        return this.childNodes[this.childNodes.length - 1] ?? null;
      }
      get nextSibling() {
        if (!this.parentNode) return null;
        const i = this.parentNode.childNodes.indexOf(this);
        return i >= 0 ? this.parentNode.childNodes[i + 1] ?? null : null;
      }
      get textContent() {
        if (this.nodeType === 3) return this.textContentValue;
        if (this.childNodes.length === 0) return this.textContentValue;
        return this.childNodes.map((c) => c.textContent).join("");
      }
      set textContent(v) {
        this.textContentValue = String(v ?? "");
        if (this.nodeType === 1) this.childNodes = [];
      }
      get nodeValue() {
        return this.textContentValue;
      }
      set nodeValue(v) {
        this.textContentValue = String(v ?? "");
      }
      appendChild(child) {
        if (child.parentNode) child.parentNode.removeChild(child);
        child.parentNode = this;
        this.childNodes.push(child);
        return child;
      }
      insertBefore(child, ref) {
        if (child.parentNode) child.parentNode.removeChild(child);
        child.parentNode = this;
        const idx = ref ? this.childNodes.indexOf(ref) : -1;
        if (idx === -1) this.childNodes.push(child);
        else this.childNodes.splice(idx, 0, child);
        return child;
      }
      removeChild(child) {
        const idx = this.childNodes.indexOf(child);
        if (idx >= 0) {
          this.childNodes.splice(idx, 1);
          child.parentNode = null;
        }
        return child;
      }
      setAttribute(k, v) {
        this.attributes.set(k, String(v));
      }
      removeAttribute(k) {
        this.attributes.delete(k);
      }
      getAttribute(k) {
        return this.attributes.has(k) ? this.attributes.get(k) : null;
      }
      addEventListener(type, fn) {
        let set = this._listeners.get(type);
        if (!set) {
          set = new Set();
          this._listeners.set(type, set);
        }
        set.add(fn);
      }
      removeEventListener(type, fn) {
        this._listeners.get(type)?.delete(fn);
      }
      dispatchEvent(event) {
        event.target ??= this;
        let cur = this;
        while (cur) {
          event.currentTarget = cur;
          for (const fn of cur._listeners.get(event.type) ?? []) {
            fn(event);
          }
          cur = cur.parentNode;
        }
        return true;
      }
      focus() {}
    }

    class StubHTMLElement extends StubNode {
      constructor(tagName) {
        super(1, tagName.toUpperCase());
      }
    }

    const stubDocListeners = new Map();
    const stubDoc = {
      nodeType: 9,
      hidden: false,
      visibilityState: "visible",
      activeElement: null,
      documentElement: new StubHTMLElement("html"),
      body: new StubHTMLElement("body"),
      createElement(tag) {
        const el = new StubHTMLElement(tag);
        el.ownerDocument = stubDoc;
        return el;
      },
      createElementNS(_ns, tag) {
        const el = new StubHTMLElement(tag);
        el.ownerDocument = stubDoc;
        return el;
      },
      createTextNode(text) {
        const n = new StubNode(3, "#text");
        n.textContentValue = String(text ?? "");
        n.ownerDocument = stubDoc;
        return n;
      },
      createComment(text) {
        const n = new StubNode(8, "#comment");
        n.textContentValue = String(text ?? "");
        n.ownerDocument = stubDoc;
        return n;
      },
      addEventListener(type, fn) {
        let set = stubDocListeners.get(type);
        if (!set) {
          set = new Set();
          stubDocListeners.set(type, set);
        }
        set.add(fn);
      },
      removeEventListener(type, fn) {
        stubDocListeners.get(type)?.delete(fn);
      },
    };
    stubDoc.documentElement.ownerDocument = stubDoc;
    stubDoc.body.ownerDocument = stubDoc;

    function findAll(node, pred, out = []) {
      if (pred(node)) out.push(node);
      for (const c of node.childNodes ?? []) findAll(c, pred, out);
      return out;
    }

    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    globalThis.document = stubDoc;
    globalThis.HTMLElement = StubHTMLElement;
    globalThis.HTMLIFrameElement = class StubIFrame extends StubHTMLElement {};
    globalThis.window.HTMLElement = StubHTMLElement;
    globalThis.window.HTMLIFrameElement = globalThis.HTMLIFrameElement;
    globalThis.window.addEventListener = () => {};
    globalThis.window.removeEventListener = () => {};
    const openedUrls = [];
    globalThis.window.open = (url) => {
      openedUrls.push(url);
      return { opener: {} };
    };

    const { createRoot } = await import("react-dom/client");
    const { act } = React;
    const i18n = i18nMod.default;
    await i18n.changeLanguage("en");

    let claimResolve;
    const claimPromise = new Promise((resolve) => {
      claimResolve = resolve;
    });
    let authUser = { id: 1, username: "alex", role: "viewer", locale: "en" };

    globalThis.fetch = async (url, init) => {
      fetchCalls.push({ url, method: init?.method ?? "GET" });
      if (url.endsWith("/auth/me")) {
        return jsonResponse(authUser, 200);
      }
      if (url.endsWith("/auth/pin")) {
        return jsonResponse({ auth_url: "https://app.plex.tv/auth#pin-123" }, 200);
      }
      if (url.endsWith("/auth/claim")) {
        return claimPromise;
      }
      if (url.endsWith("/chat/stream")) {
        return jsonResponse({ detail: "Unauthorized" }, 401);
      }
      return jsonResponse({}, 200);
    };

    let observedAuth = null;
    let retryClicks = 0;
    function Harness() {
      observedAuth = authMod.useAuth();
      return React.createElement(
        React.Fragment,
        null,
        React.createElement(bannerMod.SessionExpiredBanner),
        React.createElement(
          "div",
          { "data-testid": "error-host" },
          React.createElement(chatMod.ErrorNotice, {
            code: "unauthorized",
            onRetry: () => {
              retryClicks += 1;
            },
          }),
        ),
      );
    }

    const container = stubDoc.createElement("div");
    stubDoc.body.appendChild(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(
          React.createElement(
            I18nextProvider,
            { i18n },
            React.createElement(
              MemoryRouter,
              { initialEntries: ["/"] },
              React.createElement(authMod.AuthProvider, null, React.createElement(Harness)),
            ),
          ),
        );
        await flushMicrotasks();
      });

      assert.equal(observedAuth.user?.username, "alex");
      assert.equal(observedAuth.sessionExpired, false);

      // Simulate a 401 from /chat/stream.
      const streamEvents = [];
      await act(async () => {
        await apiMod.streamChat({
          message: "Why is Plex buffering?",
          conversationId: null,
          onEvent: (ev) => streamEvents.push(ev),
        });
        await flushMicrotasks();
      });

      assert.deepEqual(streamEvents, [{ type: "error", code: "unauthorized" }]);
      assert.equal(observedAuth.sessionExpired, true);
      assert.equal(observedAuth.user?.username, "alex", "user stays mounted on mid-session 401");

      const errorHost = findAll(container, (n) => n.getAttribute?.("data-testid") === "error-host")[0];
      assert.ok(errorHost.textContent.includes("Your session expired. Sign in again to continue."));
      const signInBtn = findAll(
        errorHost,
        (n) => n.tagName === "BUTTON" && n.textContent.includes("Sign in"),
      )[0];
      assert.ok(signInBtn, "ErrorNotice should render Sign in button while sessionExpired");
      assert.equal(
        findAll(errorHost, (n) => n.tagName === "BUTTON" && n.textContent.includes("Retry"))
          .length,
        0,
        "Retry button should stay hidden while sessionExpired",
      );

      // Clicking Sign in in ErrorNotice starts the in-place Plex PIN flow without clearing user.
      await act(async () => {
        signInBtn.dispatchEvent({
          type: "click",
          bubbles: true,
          cancelable: true,
          preventDefault() {},
          stopPropagation() {},
        });
        await flushMicrotasks();
      });

      assert.equal(observedAuth.user?.username, "alex", "inline Sign in must not call setUser(null)");
      assert.deepEqual(openedUrls, ["https://app.plex.tv/auth#pin-123"]);
      assert.equal(fetchCalls.filter((c) => c.url.endsWith("/auth/pin")).length, 1);

      // Complete Plex login claim -> SessionExpiredBanner calls refresh() and clears sessionExpired.
      await act(async () => {
        claimResolve(jsonResponse(authUser, 200));
        await flushMicrotasks(12);
      });

      assert.equal(observedAuth.sessionExpired, false);
      assert.equal(observedAuth.user?.username, "alex");
      assert.equal(retryClicks, 0, "must not auto-send without explicit user click on Retry");
      assert.ok(
        errorHost.textContent.includes("You're signed back in. Try again to send your message."),
        "ErrorNotice should switch to localized session-restored copy",
      );
      assert.equal(
        findAll(errorHost, (n) => n.tagName === "BUTTON" && n.textContent.includes("Sign in"))
          .length,
        0,
        "Sign in button should hide once sessionExpired returns to false",
      );

      const retryBtn = findAll(
        errorHost,
        (n) => n.tagName === "BUTTON" && n.textContent.includes("Retry"),
      )[0];
      assert.ok(retryBtn, "Retry button should appear after session renewal");
      assert.equal(Boolean(retryBtn.disabled), false);

      // Clicking Retry invokes onRetry to replay the saved payload.
      await act(async () => {
        retryBtn.dispatchEvent({
          type: "click",
          bubbles: true,
          cancelable: true,
          preventDefault() {},
          stopPropagation() {},
        });
        await flushMicrotasks();
      });
      assert.equal(retryClicks, 1);
    } finally {
      await act(async () => {
        root.unmount();
      });
      globalThis.document = prevDocument;
      globalThis.window.open = prevOpen;
      globalThis.window.addEventListener = prevAddEventListener;
      globalThis.window.removeEventListener = prevRemoveEventListener;
      globalThis.HTMLElement = prevHTMLElement;
      globalThis.HTMLIFrameElement = prevHTMLIFrameElement;
      globalThis.IS_REACT_ACT_ENVIRONMENT = prevActEnv;
    }
  });
});

describe("usePlexSignIn behavioral tests", () => {
  function fireVisibilityChange(state = "visible") {
    mockDocument.visibilityState = state;
    mockDocument.hidden = state !== "visible";
    for (const fn of [...(docListeners.get("visibilitychange") ?? [])]) {
      fn();
    }
  }

  function createTimerController() {
    const timers = new Map();
    let nextId = 1;
    return {
      setTimeout(fn, ms) {
        const id = nextId++;
        timers.set(id, { fn, ms });
        return id;
      },
      clearTimeout(id) {
        timers.delete(id);
      },
      count() {
        return timers.size;
      },
      runAll() {
        const entries = [...timers.entries()];
        timers.clear();
        for (const [, entry] of entries) {
          entry.fn();
        }
      },
    };
  }

  it("deduplicates overlapping claimLogin calls via inFlight and clears opened.opener before polling", async () => {
    const prevFetch = globalThis.fetch;
    const prevOpen = globalThis.window.open;
    const prevSetTimeout = globalThis.setTimeout;
    const prevClearTimeout = globalThis.clearTimeout;
    const timers = createTimerController();
    const events = [];
    let claimCount = 0;
    let resolveClaim;

    const popupHandle = {
      _opener: { marker: true },
      get opener() {
        return this._opener;
      },
      set opener(val) {
        this._opener = val;
        events.push(`opener=${String(val)}`);
      },
    };

    globalThis.setTimeout = timers.setTimeout;
    globalThis.clearTimeout = timers.clearTimeout;
    globalThis.window.open = () => popupHandle;
    globalThis.fetch = async (url) => {
      if (url.endsWith("/auth/pin")) {
        return jsonResponse({ auth_url: "https://app.plex.tv/auth#dedup" }, 200);
      }
      if (url.endsWith("/auth/claim")) {
        claimCount += 1;
        events.push(`claim#${claimCount}`);
        if (claimCount === 1) {
          return await new Promise((r) => {
            resolveClaim = r;
          });
        }
        return jsonResponse({ id: 1, username: "alice", role: "user", locale: "en" }, 200);
      }
      return jsonResponse({}, 200);
    };

    let refreshCount = 0;
    const hook = renderHook(() =>
      plexSignInMod.usePlexSignIn({
        refresh: async () => {
          refreshCount += 1;
        },
      }),
    );

    try {
      await hook.current.signIn();
      await flushMicrotasks();

      assert.equal(hook.current.phase, "waiting");
      assert.equal(hook.current.authUrl, "https://app.plex.tv/auth#dedup");
      assert.equal(claimCount, 1);
      assert.deepEqual(events.slice(0, 2), ["opener=null", "claim#1"]);

      // Rapid visibilitychange events while claim#1 is still in flight must not stack requests.
      fireVisibilityChange("visible");
      fireVisibilityChange("visible");
      fireVisibilityChange("visible");
      await flushMicrotasks();
      assert.equal(claimCount, 1, "inFlight guard must prevent overlapping claimLogin calls");

      // Completing claim#1 with 202 (PIN_PENDING) schedules next poll; visibilitychange pulls it forward.
      resolveClaim({ ok: true, status: 202, statusText: "Accepted", async json() { return {}; } });
      await flushMicrotasks();
      assert.equal(timers.count(), 1, "should schedule next poll timer after PIN_PENDING");

      fireVisibilityChange("visible");
      await flushMicrotasks();
      assert.equal(claimCount, 2);
      assert.equal(refreshCount, 1);
      assert.equal(timers.count(), 0);
    } finally {
      hook.unmount();
      globalThis.fetch = prevFetch;
      globalThis.window.open = prevOpen;
      globalThis.setTimeout = prevSetTimeout;
      globalThis.clearTimeout = prevClearTimeout;
    }
  });

  it("trips breaker after 3 consecutive NetworkError or 5xx responses and classifies startLogin errors", async () => {
    const prevFetch = globalThis.fetch;
    const prevOpen = globalThis.window.open;
    const prevSetTimeout = globalThis.setTimeout;
    const prevClearTimeout = globalThis.clearTimeout;
    const timers = createTimerController();

    globalThis.setTimeout = timers.setTimeout;
    globalThis.clearTimeout = timers.clearTimeout;
    globalThis.window.open = () => ({ opener: {} });

    let claimMode = "network";
    let startMode = "ok";
    globalThis.fetch = async (url) => {
      if (url.endsWith("/auth/pin")) {
        if (startMode === "network") throw new TypeError("Failed to fetch");
        if (startMode === "503") return jsonResponse({ detail: "Unavailable" }, 503);
        if (startMode === "400") return jsonResponse({ detail: "Bad Request" }, 400);
        return jsonResponse({ auth_url: "https://app.plex.tv/auth#breaker" }, 200);
      }
      if (url.endsWith("/auth/claim")) {
        if (claimMode === "network") throw new TypeError("Failed to fetch");
        if (claimMode === "502") return jsonResponse({ detail: "Bad Gateway" }, 502);
        return { ok: true, status: 202, statusText: "Accepted", async json() { return {}; } };
      }
      return jsonResponse({}, 200);
    };

    const hook = renderHook(() =>
      plexSignInMod.usePlexSignIn({
        refresh: async () => {},
      }),
    );

    try {
      // 1. NetworkError breaker: 2 errors + PIN_PENDING resets counter; then 3 consecutive errors trip breaker.
      await hook.current.signIn();
      await flushMicrotasks();
      assert.equal(hook.current.phase, "waiting"); // error #1

      timers.runAll();
      await flushMicrotasks();
      assert.equal(hook.current.phase, "waiting"); // error #2

      claimMode = "pending";
      timers.runAll();
      await flushMicrotasks();
      assert.equal(hook.current.phase, "waiting"); // reset counter

      claimMode = "network";
      timers.runAll();
      await flushMicrotasks();
      assert.equal(hook.current.phase, "waiting"); // error #1
      timers.runAll();
      await flushMicrotasks();
      assert.equal(hook.current.phase, "waiting"); // error #2
      timers.runAll();
      await flushMicrotasks();
      assert.equal(hook.current.phase, "offline"); // error #3 trips breaker
      assert.equal(timers.count(), 0);

      // 2. 5xx ApiError breaker: 3 consecutive 502s trip breaker.
      claimMode = "502";
      await hook.current.signIn();
      await flushMicrotasks();
      assert.equal(hook.current.phase, "waiting"); // 502 #1
      timers.runAll();
      await flushMicrotasks();
      assert.equal(hook.current.phase, "waiting"); // 502 #2
      timers.runAll();
      await flushMicrotasks();
      assert.equal(hook.current.phase, "unavailable"); // 502 #3 trips breaker
      assert.equal(timers.count(), 0);

      // 3. startLogin error classification: NetworkError -> offline, 5xx -> unavailable, 4xx -> failed.
      startMode = "network";
      await hook.current.signIn();
      await flushMicrotasks();
      assert.equal(hook.current.phase, "offline");

      startMode = "503";
      await hook.current.signIn();
      await flushMicrotasks();
      assert.equal(hook.current.phase, "unavailable");

      startMode = "400";
      await hook.current.signIn();
      await flushMicrotasks();
      assert.equal(hook.current.phase, "failed");
    } finally {
      hook.unmount();
      globalThis.fetch = prevFetch;
      globalThis.window.open = prevOpen;
      globalThis.setTimeout = prevSetTimeout;
      globalThis.clearTimeout = prevClearTimeout;
    }
  });

  it("maps HTTP 400 to handoff when onCallback is true and to failed on explicit signIn", async () => {
    const prevFetch = globalThis.fetch;
    const prevOpen = globalThis.window.open;

    globalThis.window.open = () => ({ opener: {} });
    globalThis.fetch = async (url) => {
      if (url.endsWith("/auth/pin")) {
        return jsonResponse({ auth_url: "https://app.plex.tv/auth#retry" }, 200);
      }
      if (url.endsWith("/auth/claim")) {
        return jsonResponse({ detail: "No login in progress" }, 400);
      }
      return jsonResponse({}, 200);
    };

    const hook = renderHook(
      ({ onCallback }) =>
        plexSignInMod.usePlexSignIn({
          refresh: async () => {},
          onCallback,
        }),
      { onCallback: true },
    );

    try {
      await flushMicrotasks();
      assert.equal(hook.current.phase, "handoff");

      hook.rerender({ onCallback: false });
      await hook.current.signIn();
      await flushMicrotasks();
      assert.equal(hook.current.phase, "failed");
    } finally {
      hook.unmount();
      globalThis.fetch = prevFetch;
      globalThis.window.open = prevOpen;
    }
  });

  it("invokes onBeforeRedirect before same-tab redirect in popup-blocked and standalone modes", async () => {
    const prevFetch = globalThis.fetch;
    const prevOpen = globalThis.window.open;
    const prevLocation = globalThis.window.location;
    const prevMatchMedia = globalThis.window.matchMedia;

    let claimCalls = 0;
    let openCalls = 0;
    const order = [];

    const mockLocation = {
      _href: "http://localhost/hub/requests",
      get href() {
        return this._href;
      },
      set href(val) {
        this._href = val;
        order.push(`redirect:${val}`);
      },
    };

    globalThis.window.location = mockLocation;
    globalThis.fetch = async (url) => {
      if (url.endsWith("/auth/pin")) {
        return jsonResponse({ auth_url: "https://app.plex.tv/auth#same-tab" }, 200);
      }
      if (url.endsWith("/auth/claim")) {
        claimCalls += 1;
      }
      return jsonResponse({}, 200);
    };

    const hook = renderHook(() =>
      plexSignInMod.usePlexSignIn({
        refresh: async () => {},
        onBeforeRedirect: () => {
          order.push("onBeforeRedirect");
        },
      }),
    );

    try {
      // 1. Popup blocked (window.open returns null)
      globalThis.window.matchMedia = () => ({ matches: false });
      globalThis.window.open = () => {
        openCalls += 1;
        return null;
      };

      await hook.current.signIn();
      await flushMicrotasks();
      assert.equal(openCalls, 1);
      assert.equal(claimCalls, 0);
      assert.deepEqual(order, [
        "onBeforeRedirect",
        "redirect:https://app.plex.tv/auth#same-tab",
      ]);

      // 2. Standalone PWA mode (skips window.open entirely)
      order.length = 0;
      openCalls = 0;
      globalThis.window.matchMedia = (query) => ({
        matches: query.includes("standalone"),
      });

      await hook.current.signIn();
      await flushMicrotasks();
      assert.equal(openCalls, 0);
      assert.equal(claimCalls, 0);
      assert.deepEqual(order, [
        "onBeforeRedirect",
        "redirect:https://app.plex.tv/auth#same-tab",
      ]);
    } finally {
      hook.unmount();
      globalThis.fetch = prevFetch;
      globalThis.window.open = prevOpen;
      globalThis.window.location = prevLocation;
      globalThis.window.matchMedia = prevMatchMedia;
    }
  });

  it("reset() stops polling, clears scheduled timers, resets authUrl, and returns phase to idle", async () => {
    const prevFetch = globalThis.fetch;
    const prevOpen = globalThis.window.open;
    const prevSetTimeout = globalThis.setTimeout;
    const prevClearTimeout = globalThis.clearTimeout;
    const timers = createTimerController();
    let claimCalls = 0;

    globalThis.setTimeout = timers.setTimeout;
    globalThis.clearTimeout = timers.clearTimeout;
    globalThis.window.open = () => ({ opener: {} });
    globalThis.fetch = async (url) => {
      if (url.endsWith("/auth/pin")) {
        return jsonResponse({ auth_url: "https://app.plex.tv/auth#reset-me" }, 200);
      }
      if (url.endsWith("/auth/claim")) {
        claimCalls += 1;
        return { ok: true, status: 202, statusText: "Accepted", async json() { return {}; } };
      }
      return jsonResponse({}, 200);
    };

    const hook = renderHook(() =>
      plexSignInMod.usePlexSignIn({
        refresh: async () => {},
      }),
    );

    try {
      await hook.current.signIn();
      await flushMicrotasks();
      assert.equal(hook.current.phase, "waiting");
      assert.equal(hook.current.authUrl, "https://app.plex.tv/auth#reset-me");
      assert.equal(claimCalls, 1);
      assert.equal(timers.count(), 1);

      hook.current.reset();
      await flushMicrotasks();

      assert.equal(hook.current.phase, "idle");
      assert.equal(hook.current.authUrl, null);
      assert.equal(timers.count(), 0);

      // Visibility changes after reset must not resume polling.
      fireVisibilityChange("visible");
      await flushMicrotasks();
      assert.equal(claimCalls, 1);
    } finally {
      hook.unmount();
      globalThis.fetch = prevFetch;
      globalThis.window.open = prevOpen;
      globalThis.setTimeout = prevSetTimeout;
      globalThis.clearTimeout = prevClearTimeout;
    }
  });
});
