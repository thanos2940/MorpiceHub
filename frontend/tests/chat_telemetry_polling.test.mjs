import assert from "node:assert/strict";
import path from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import React from "react";
import { createServer } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendDir = path.resolve(__dirname, "..");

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
  dispatchEvent(event) {
    for (const fn of [...(docListeners.get(event.type) ?? [])]) {
      fn(event);
    }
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
// Deterministic fake clock for setTimeout / clearTimeout / Date.now
// ---------------------------------------------------------------------------
function createFakeClock(startMs = 1_700_000_000_000) {
  let now = startMs;
  let nextId = 1;
  const timers = new Map();

  const origSetTimeout = globalThis.window.setTimeout;
  const origClearTimeout = globalThis.window.clearTimeout;
  const origDateNow = Date.now;

  globalThis.window.setTimeout = (fn, delay = 0) => {
    const id = nextId++;
    const ms = Math.max(0, Number(delay) || 0);
    timers.set(id, { id, fn, runAt: now + ms });
    return id;
  };
  globalThis.window.clearTimeout = (id) => {
    timers.delete(id);
  };
  Date.now = () => now;

  async function flushMicrotasks(rounds = 4) {
    for (let i = 0; i < rounds; i++) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  async function advanceBy(ms) {
    const target = now + ms;
    while (true) {
      let earliest = null;
      for (const entry of timers.values()) {
        if (entry.runAt <= target && (!earliest || entry.runAt < earliest.runAt)) {
          earliest = entry;
        }
      }
      if (!earliest) break;
      timers.delete(earliest.id);
      now = earliest.runAt;
      earliest.fn();
      await flushMicrotasks();
    }
    now = target;
    await flushMicrotasks();
  }

  function restore() {
    timers.clear();
    globalThis.window.setTimeout = origSetTimeout;
    globalThis.window.clearTimeout = origClearTimeout;
    Date.now = origDateNow;
  }

  return { advanceBy, flushMicrotasks, restore, now: () => now };
}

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

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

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

describe("useChatTelemetry decoupled stream and download polling", () => {
  let vite;
  let apiMod;
  let chatMod;
  let origFetch;
  let clock;

  before(async () => {
    origFetch = globalThis.fetch;
    vite = await createServer({
      root: frontendDir,
      server: { middlewareMode: true, hmr: false, ws: false },
      optimizeDeps: { noDiscovery: true },
      appType: "custom",
      logLevel: "silent",
    });
    apiMod = await vite.ssrLoadModule("/src/api.ts");
    chatMod = await vite.ssrLoadModule("/src/pages/Chat.tsx");
  });

  beforeEach(() => {
    mockDocument.hidden = false;
    mockDocument.visibilityState = "visible";
    docListeners.clear();
    apiMod.clearApiCache();
    clock = createFakeClock();
  });

  afterEach(() => {
    clock?.restore();
    globalThis.fetch = origFetch;
    apiMod?.clearApiCache();
  });

  after(async () => {
    globalThis.fetch = origFetch;
    await vite?.close();
  });

  function mountTelemetry(initialProps = { active: true, sessionExpired: false }) {
    const userDetachedRef = { current: false };
    const externalStreamHandoffRef = { current: false };
    let attachedStream = null;
    const setAttachedStream = (updater) => {
      attachedStream = typeof updater === "function" ? updater(attachedStream) : updater;
    };

    const hook = renderHook(
      ({ active, sessionExpired }) =>
        chatMod.useChatTelemetry({
          active,
          sessionExpired,
          setAttachedStream,
          userDetachedRef,
          externalStreamHandoffRef,
        }),
      initialProps,
    );

    return {
      hook,
      getAttachedStream: () => attachedStream,
    };
  }

  it("keeps /status/downloads at 45s (80 req/hr) while /status/me polls at 12s (300 req/hr) during active streams", async () => {
    let streamCalls = 0;
    let downloadCalls = 0;

    globalThis.fetch = async (url) => {
      if (url.endsWith("/status/me")) {
        streamCalls += 1;
        return jsonResponse({ available: true, sessions: [sampleSession] });
      }
      if (url.endsWith("/status/downloads")) {
        downloadCalls += 1;
        return jsonResponse({ downloads: [] });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const { hook } = mountTelemetry();
    try {
      await clock.flushMicrotasks();
      assert.equal(streamCalls, 1, "initial mount polls /status/me once");
      assert.equal(downloadCalls, 1, "initial mount polls /status/downloads once");
      assert.equal(hook.current.activeSession?.session_key, "sess-1");
      assert.equal(hook.current.activeDownloads.length, 0);

      // Simulate one full hour (3,600,000 ms) of active streaming with idle downloads
      await clock.advanceBy(3_600_000);

      assert.equal(
        streamCalls - 1,
        300,
        "active /status/me should poll every 12s (300 requests/hour)",
      );
      assert.equal(
        downloadCalls - 1,
        80,
        "idle /status/downloads should remain on 45s cadence (80 requests/hour, not 300)",
      );
    } finally {
      hook.unmount();
    }
  });

  it("keeps /status/me at 45s (80 req/hr) while /status/downloads polls at 12s (300 req/hr) during active downloads", async () => {
    let streamCalls = 0;
    let downloadCalls = 0;

    globalThis.fetch = async (url) => {
      if (url.endsWith("/status/me")) {
        streamCalls += 1;
        return jsonResponse({ available: true, sessions: [] });
      }
      if (url.endsWith("/status/downloads")) {
        downloadCalls += 1;
        return jsonResponse({ downloads: [sampleDownload] });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const { hook } = mountTelemetry();
    try {
      await clock.flushMicrotasks();
      assert.equal(streamCalls, 1, "initial mount polls /status/me once");
      assert.equal(downloadCalls, 1, "initial mount polls /status/downloads once");
      assert.equal(hook.current.activeSession, null);
      assert.equal(hook.current.activeDownloads.length, 1);

      // Simulate one full hour (3,600,000 ms) of active downloads with idle stream
      await clock.advanceBy(3_600_000);

      assert.equal(
        downloadCalls - 1,
        300,
        "active /status/downloads should poll every 12s (300 requests/hour)",
      );
      assert.equal(
        streamCalls - 1,
        80,
        "idle /status/me should remain on 45s cadence (80 requests/hour, not 300)",
      );
    } finally {
      hook.unmount();
    }
  });

  it("pauses both polling loops when active is false or sessionExpired is true", async () => {
    let streamCalls = 0;
    let downloadCalls = 0;

    globalThis.fetch = async (url) => {
      if (url.endsWith("/status/me")) {
        streamCalls += 1;
        return jsonResponse({ available: true, sessions: [sampleSession] });
      }
      if (url.endsWith("/status/downloads")) {
        downloadCalls += 1;
        return jsonResponse({ downloads: [sampleDownload] });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const { hook } = mountTelemetry({ active: false, sessionExpired: false });
    try {
      await clock.flushMicrotasks();
      await clock.advanceBy(120_000);
      assert.equal(streamCalls, 0, "no /status/me polls while active=false");
      assert.equal(downloadCalls, 0, "no /status/downloads polls while active=false");

      hook.rerender({ active: true, sessionExpired: false });
      await clock.flushMicrotasks();
      assert.equal(streamCalls, 1);
      assert.equal(downloadCalls, 1);

      hook.rerender({ active: true, sessionExpired: true });
      await clock.flushMicrotasks();
      const sBefore = streamCalls;
      const dBefore = downloadCalls;
      await clock.advanceBy(120_000);
      assert.equal(streamCalls, sBefore, "no /status/me polls while sessionExpired=true");
      assert.equal(downloadCalls, dBefore, "no /status/downloads polls while sessionExpired=true");

      hook.rerender({ active: true, sessionExpired: false });
      await clock.flushMicrotasks();
      assert.equal(streamCalls, sBefore + 1, "/status/me resumes when sessionExpired clears");
      assert.equal(downloadCalls, dBefore + 1, "/status/downloads resumes when sessionExpired clears");
    } finally {
      hook.unmount();
    }
  });

  it("isolates 500, 401, and AbortError failures between stream and download endpoints", async () => {
    let streamMode = "ok";
    let downloadMode = "ok";

    globalThis.fetch = async (url) => {
      if (url.endsWith("/status/me")) {
        if (streamMode === "500") return jsonResponse({ detail: "err" }, 500);
        if (streamMode === "401") return jsonResponse({ detail: "unauth" }, 401);
        if (streamMode === "abort") throw new DOMException("Aborted", "AbortError");
        return jsonResponse({ available: true, sessions: [sampleSession] });
      }
      if (url.endsWith("/status/downloads")) {
        if (downloadMode === "500") return jsonResponse({ detail: "err" }, 500);
        if (downloadMode === "401") return jsonResponse({ detail: "unauth" }, 401);
        if (downloadMode === "abort") throw new DOMException("Aborted", "AbortError");
        return jsonResponse({ downloads: [sampleDownload] });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const { hook } = mountTelemetry();
    try {
      await clock.flushMicrotasks();
      assert.equal(hook.current.activeSession?.session_key, "sess-1");
      assert.equal(hook.current.activeDownloads.length, 1);

      // 500 on /status/me clears activeSession without clearing activeDownloads
      apiMod.clearApiCache();
      streamMode = "500";
      await hook.current.checkTelemetry();
      await clock.flushMicrotasks();
      assert.equal(hook.current.activeSession, null);
      assert.equal(hook.current.activeDownloads.length, 1);

      // Restore /status/me, then 500 on /status/downloads clears activeDownloads without clearing activeSession
      apiMod.clearApiCache();
      streamMode = "ok";
      downloadMode = "500";
      await hook.current.checkTelemetry();
      await clock.flushMicrotasks();
      assert.equal(hook.current.activeSession?.session_key, "sess-1");
      assert.equal(hook.current.activeDownloads.length, 0);

      // Restore both, then verify 401 and AbortError preserve both domains
      apiMod.clearApiCache();
      downloadMode = "ok";
      await hook.current.checkTelemetry();
      await clock.flushMicrotasks();
      assert.equal(hook.current.activeSession?.session_key, "sess-1");
      assert.equal(hook.current.activeDownloads.length, 1);

      apiMod.clearApiCache();
      streamMode = "401";
      downloadMode = "abort";
      const abortController = new AbortController();
      abortController.abort();
      await hook.current.checkTelemetry(abortController.signal);
      await clock.flushMicrotasks();
      assert.equal(hook.current.activeSession?.session_key, "sess-1");
      assert.equal(hook.current.activeDownloads.length, 1);
    } finally {
      hook.unmount();
    }
  });

  it("respects per-loop lastCompletedAt on visibility resume and resumes both on connectivity reconnect", async () => {
    let streamCalls = 0;
    let downloadCalls = 0;

    globalThis.fetch = async (url) => {
      if (url.endsWith("/status/me")) {
        streamCalls += 1;
        return jsonResponse({ available: true, sessions: [sampleSession] });
      }
      if (url.endsWith("/status/downloads")) {
        downloadCalls += 1;
        return jsonResponse({ downloads: [] });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const { hook } = mountTelemetry();
    try {
      await clock.flushMicrotasks();
      assert.equal(streamCalls, 1);
      assert.equal(downloadCalls, 1);

      // Hide tab for 15s: exceeds active stream cadence (12s), below idle download cadence (45s)
      mockDocument.hidden = true;
      mockDocument.visibilityState = "hidden";
      mockDocument.dispatchEvent({ type: "visibilitychange" });
      await clock.advanceBy(15_000);
      assert.equal(streamCalls, 1, "backgrounded tab skips /status/me");
      assert.equal(downloadCalls, 1, "backgrounded tab skips /status/downloads");

      // Return to foreground at t=15s: active stream polls immediately, idle download waits remaining 30s
      mockDocument.hidden = false;
      mockDocument.visibilityState = "visible";
      mockDocument.dispatchEvent({ type: "visibilitychange" });
      await clock.flushMicrotasks();
      assert.equal(streamCalls, 2, "active /status/me polls immediately after 15s hidden");
      assert.equal(downloadCalls, 1, "idle /status/downloads waits remaining 30s on resume");

      // Advance 30s to t=45s: idle download fires on schedule
      await clock.advanceBy(30_000);
      assert.equal(downloadCalls, 2, "idle /status/downloads polls once full 45s elapsed");

      // Advance past LIVE cache ttlMs (4s) before simulating connectivity reconnect
      await clock.advanceBy(5_000);
      const sBeforeReconnect = streamCalls;
      const dBeforeReconnect = downloadCalls;
      apiMod.emitConnectivityRecovery();
      await clock.flushMicrotasks();
      assert.equal(streamCalls, sBeforeReconnect + 1);
      assert.equal(downloadCalls, dBeforeReconnect + 1);
    } finally {
      hook.unmount();
    }
  });
});
