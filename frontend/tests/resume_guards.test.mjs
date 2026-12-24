import assert from "node:assert/strict";
import fs from "node:fs";
import { after, before, beforeEach, describe, it } from "node:test";
import vm from "node:vm";
import React from "react";
import { createServer } from "vite";

const mainSrc = fs.readFileSync(new URL("../src/main.tsx", import.meta.url), "utf8");

// ---------------------------------------------------------------------------
// Helpers to execute the actual main.tsx resume-guard blocks in a controlled VM
// ---------------------------------------------------------------------------
function createMainTextSizeSandbox({
  ios = false,
  iosSupportsBody = true,
  rootFontSizePx = 16,
  probeFontSizePx = 17,
} = {}) {
  const startIdx = mainSrc.indexOf("let lastTextScale =");
  const endIdx = mainSrc.indexOf("const basename =");
  assert.ok(startIdx !== -1 && endIdx !== -1, "Could not locate text-size resume block in main.tsx");
  // Strip the single TS `as Navigator & ...` assertion in clearBadge() for plain JS VM execution
  const blockSrc = mainSrc
    .slice(startIdx, endIdx)
    .replace(/navigator as Navigator & \{[^}]+\}/, "navigator");

  let currentRootFontSize = rootFontSizePx;
  let currentProbeFontSize = probeFontSizePx;
  let visibilityState = "visible";

  const setPropertyCalls = [];
  const removePropertyCalls = [];
  let clearBadgeCalls = 0;
  let probeAppends = 0;
  let probeRemovals = 0;
  const docListeners = new Map();
  const rafQueue = [];
  let nextRafId = 1;

  const rootElement = {
    style: {
      setProperty(name, value) {
        setPropertyCalls.push({ name, value });
      },
      removeProperty(name) {
        removePropertyCalls.push(name);
      },
    },
    appendChild(node) {
      probeAppends += 1;
      node._attached = true;
    },
  };

  const sandbox = {
    isIOS: () => ios,
    CSS: {
      supports(prop, val) {
        return iosSupportsBody && prop === "font" && val === "-apple-system-body";
      },
    },
    getComputedStyle(el) {
      if (el === rootElement) return { fontSize: `${currentRootFontSize}px` };
      return { fontSize: `${currentProbeFontSize}px` };
    },
    navigator: {
      clearAppBadge() {
        clearBadgeCalls += 1;
        return Promise.resolve();
      },
    },
    document: {
      get visibilityState() {
        return visibilityState;
      },
      documentElement: rootElement,
      createElement(tag) {
        return {
          tag,
          style: { cssText: "" },
          remove() {
            probeRemovals += 1;
            this._attached = false;
          },
        };
      },
      addEventListener(type, fn) {
        if (!docListeners.has(type)) docListeners.set(type, new Set());
        docListeners.get(type).add(fn);
      },
    },
    requestAnimationFrame(cb) {
      const id = nextRafId++;
      rafQueue.push({ id, cb });
      return id;
    },
    Math,
    parseFloat,
  };

  vm.runInNewContext(blockSrc, sandbox);

  return {
    setPropertyCalls,
    removePropertyCalls,
    getClearBadgeCalls: () => clearBadgeCalls,
    getProbeAppends: () => probeAppends,
    getProbeRemovals: () => probeRemovals,
    getPendingRafCount: () => rafQueue.length,
    setRootFontSize(px) {
      currentRootFontSize = px;
    },
    setProbeFontSize(px) {
      currentProbeFontSize = px;
    },
    dispatchVisibility(state) {
      visibilityState = state;
      for (const fn of docListeners.get("visibilitychange") ?? []) {
        fn();
      }
    },
    flushRaf() {
      const pending = rafQueue.splice(0, rafQueue.length);
      for (const item of pending) {
        item.cb(0);
      }
    },
  };
}

function createSwUpdateSandbox({ initialNow = 1_700_000_000_000, updateImpl } = {}) {
  const cooldownMatch = mainSrc.match(/const SW_UPDATE_COOLDOWN_MS = [^;]+;/);
  assert.ok(cooldownMatch, "main.tsx must define SW_UPDATE_COOLDOWN_MS");

  const regThenStart = mainSrc.indexOf(".then((reg) => {");
  const regThenEnd = mainSrc.indexOf(".catch((err) => {", regThenStart);
  assert.ok(regThenStart !== -1 && regThenEnd !== -1, "Could not locate SW registration .then block in main.tsx");
  const regThenBody = mainSrc.slice(regThenStart + ".then((reg) => {".length, regThenEnd).replace(/\}\)\s*$/, "");

  let now = initialNow;
  let visibilityState = "visible";
  const winListeners = new Map();
  const docListeners = new Map();
  let updateCalls = 0;

  const reg = {
    update() {
      updateCalls += 1;
      if (updateImpl) return updateImpl(updateCalls);
      return Promise.resolve();
    },
  };

  const sandbox = {
    Date: { now: () => now },
    Promise,
    reg,
    window: {
      addEventListener(type, fn) {
        if (!winListeners.has(type)) winListeners.set(type, new Set());
        winListeners.get(type).add(fn);
      },
    },
    document: {
      get visibilityState() {
        return visibilityState;
      },
      addEventListener(type, fn) {
        if (!docListeners.has(type)) docListeners.set(type, new Set());
        docListeners.get(type).add(fn);
      },
    },
  };

  vm.runInNewContext(`${cooldownMatch[0]}\n${regThenBody}`, sandbox);

  return {
    getUpdateCalls: () => updateCalls,
    advanceMs(ms) {
      now += ms;
    },
    fireFocus() {
      for (const fn of winListeners.get("focus") ?? []) fn();
    },
    fireVisibility(state) {
      visibilityState = state;
      for (const fn of docListeners.get("visibilitychange") ?? []) fn();
    },
  };
}

// ---------------------------------------------------------------------------
// Minimal React 18 hook test harness + DOM globals for usePolling tests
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
  dispatchVisibility(hidden) {
    this.hidden = hidden;
    this.visibilityState = hidden ? "hidden" : "visible";
    for (const fn of docListeners.get("visibilitychange") ?? []) {
      fn();
    }
  },
};

globalThis.window = globalThis;
globalThis.document = mockDocument;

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
  let unmounted = false;

  const dispatcher = {
    useState(initial) {
      const idx = cursor++;
      if (!(idx in states)) {
        states[idx] = typeof initial === "function" ? initial() : initial;
      }
      const setState = (next) => {
        states[idx] = typeof next === "function" ? next(states[idx]) : next;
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
      hookFn(currentProps);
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

async function flushMicrotasks(ticks = 6) {
  for (let i = 0; i < ticks; i++) {
    await Promise.resolve();
  }
}

function installFakeTimers() {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const timers = [];
  let nextId = 1;

  globalThis.setTimeout = (fn, ms) => {
    const id = nextId++;
    timers.push({ id, fn, ms, cleared: false });
    return id;
  };
  globalThis.clearTimeout = (id) => {
    const t = timers.find((item) => item.id === id);
    if (t) t.cleared = true;
  };

  return {
    timers,
    activeTimers: () => timers.filter((t) => !t.cleared),
    restore() {
      globalThis.setTimeout = realSetTimeout;
      globalThis.clearTimeout = realClearTimeout;
    },
  };
}

// ---------------------------------------------------------------------------
// Test Suites
// ---------------------------------------------------------------------------

describe("main.tsx applyTextSize() and resume rAF guard", () => {
  it("never calls removeProperty('--dt') and writes zero --dt mutations on unchanged resume (non-iOS)", () => {
    assert.doesNotMatch(
      mainSrc,
      /removeProperty\(["']--dt["']\)/,
      "main.tsx must not call root.style.removeProperty('--dt')",
    );

    const env = createMainTextSizeSandbox({ ios: false, rootFontSizePx: 16 });
    assert.equal(env.removePropertyCalls.length, 0);
    assert.equal(env.setPropertyCalls.length, 0, "default 1.000 scale needs no initial --dt write");

    // Resume with unchanged font size: deferred via rAF and zero DOM writes
    env.dispatchVisibility("hidden");
    env.dispatchVisibility("visible");
    assert.equal(env.getPendingRafCount(), 1, "resume applyTextSize() must be deferred via requestAnimationFrame");
    env.flushRaf();

    assert.equal(env.removePropertyCalls.length, 0, "resume must perform zero removeProperty('--dt') calls");
    assert.equal(env.setPropertyCalls.length, 0, "unchanged font size on resume must perform zero --dt writes");
  });

  it("updates --dt once to clamped 0.950..1.450 when font size changes on non-iOS and iOS", () => {
    // Non-iOS font size increase (20px -> 1.250), then extreme (32px -> clamped 1.450), then small (10px -> clamped 0.950)
    const desktop = createMainTextSizeSandbox({ ios: false, rootFontSizePx: 16 });
    desktop.setRootFontSize(20);
    desktop.dispatchVisibility("hidden");
    desktop.dispatchVisibility("visible");
    // Before rAF fires, --dt has not been written synchronously on the resume frame
    assert.equal(desktop.setPropertyCalls.length, 0);
    desktop.flushRaf();
    assert.deepEqual(desktop.setPropertyCalls, [{ name: "--dt", value: "1.250" }]);

    // Another resume at 20px -> zero additional writes
    desktop.dispatchVisibility("hidden");
    desktop.dispatchVisibility("visible");
    desktop.flushRaf();
    assert.equal(desktop.setPropertyCalls.length, 1);

    // Clamp upper bound (32 / 16 = 2.0 -> 1.450)
    desktop.setRootFontSize(32);
    desktop.dispatchVisibility("visible");
    desktop.flushRaf();
    assert.deepEqual(desktop.setPropertyCalls.at(-1), { name: "--dt", value: "1.450" });

    // Clamp lower bound (10 / 16 = 0.625 -> 0.950)
    desktop.setRootFontSize(10);
    desktop.dispatchVisibility("visible");
    desktop.flushRaf();
    assert.deepEqual(desktop.setPropertyCalls.at(-1), { name: "--dt", value: "0.950" });

    // iOS Dynamic Type (-apple-system-body probe, baseline 17px)
    const iosEnv = createMainTextSizeSandbox({ ios: true, probeFontSizePx: 17 });
    assert.equal(iosEnv.getProbeAppends(), 1);
    assert.equal(iosEnv.getProbeRemovals(), 1);
    assert.equal(iosEnv.setPropertyCalls.length, 0);

    // Unchanged iOS resume: probe deferred until rAF, zero --dt writes
    iosEnv.dispatchVisibility("hidden");
    iosEnv.dispatchVisibility("visible");
    assert.equal(iosEnv.getProbeAppends(), 1, "iOS probe must not run synchronously during visibilitychange");
    iosEnv.flushRaf();
    assert.equal(iosEnv.getProbeAppends(), 2);
    assert.equal(iosEnv.getProbeRemovals(), 2);
    assert.equal(iosEnv.setPropertyCalls.length, 0);

    // Changed iOS Dynamic Type (23px -> 23/17 = 1.353)
    iosEnv.setProbeFontSize(23);
    iosEnv.dispatchVisibility("visible");
    iosEnv.flushRaf();
    assert.deepEqual(iosEnv.setPropertyCalls, [{ name: "--dt", value: (23 / 17).toFixed(3) }]);
  });
});

describe("main.tsx Service Worker checkForUpdate() cooldown and in-flight lock", () => {
  it("fires reg.update() once on back-to-back focus + visibilitychange, suppresses for 15m, and resumes after", async () => {
    let resolveInFlight;
    const sw = createSwUpdateSandbox({
      updateImpl: (callNum) => {
        if (callNum === 1) {
          return new Promise((res) => {
            resolveInFlight = res;
          });
        }
        return Promise.resolve();
      },
    });

    // Back-to-back window.focus + visibilitychange("visible")
    sw.fireFocus();
    sw.fireVisibility("visible");
    assert.equal(sw.getUpdateCalls(), 1, "back-to-back focus + visibilitychange must call reg.update() once");

    // Even if 16 minutes pass while the first update is still in flight, in-flight lock blocks a second call
    sw.advanceMs(16 * 60 * 1000);
    sw.fireFocus();
    sw.fireVisibility("visible");
    assert.equal(sw.getUpdateCalls(), 1, "in-flight lock must block overlapping reg.update() calls");

    // Resolve the first call, then reset timeline inside cooldown window
    resolveInFlight();
    await flushMicrotasks();

    // Fresh sandbox to verify exact 15-minute cooldown after completion
    const sw2 = createSwUpdateSandbox();
    sw2.fireFocus();
    sw2.fireVisibility("visible");
    await flushMicrotasks();
    assert.equal(sw2.getUpdateCalls(), 1);

    // Subsequent resumes within 15 minutes call reg.update() zero times
    sw2.advanceMs(5 * 60 * 1000);
    sw2.fireFocus();
    sw2.fireVisibility("visible");
    sw2.advanceMs(9 * 60 * 1000 + 59_000);
    sw2.fireFocus();
    sw2.fireVisibility("visible");
    assert.equal(sw2.getUpdateCalls(), 1, "resumes within 15 minutes must call reg.update() zero additional times");

    // At 15 minutes (900_000 ms), next resume triggers one update check
    sw2.advanceMs(1_000);
    sw2.fireVisibility("visible");
    assert.equal(sw2.getUpdateCalls(), 2, "resume after 15-minute cooldown must call reg.update() once");
  });
});

describe("usePolling guarded visibility resume and immediate reconnect", () => {
  let server;
  let pollingMod;
  let apiMod;
  const REAL_FETCH = globalThis.fetch;

  before(async () => {
    server = await createServer({
      server: { middlewareMode: true, hmr: false, ws: false },
      optimizeDeps: { noDiscovery: true },
      appType: "custom",
    });
    apiMod = await server.ssrLoadModule("./src/api.ts");
    pollingMod = await server.ssrLoadModule("./src/hooks/usePolling.ts");
  });

  after(async () => {
    globalThis.fetch = REAL_FETCH;
    await server?.close();
  });

  beforeEach(() => {
    apiMod.clearApiCache();
    mockDocument.hidden = false;
    mockDocument.visibilityState = "visible";
  });

  it("idle poller (idleMs: 45_000) resumed after 5s fires 0 immediate polls and reschedules remaining ~40s", async () => {
    const realDateNow = Date.now;
    let now = 1_700_000_000_000;
    Date.now = () => now;
    const fakeTimers = installFakeTimers();

    try {
      let pollCount = 0;
      const poll = async () => {
        pollCount += 1;
      };

      const hook = renderHook(
        (props) => pollingMod.usePolling(poll, props),
        { activeMs: 10_000, idleMs: 45_000, isActive: false, enabled: true },
      );

      await flushMicrotasks();
      assert.equal(pollCount, 1, "initial mount poll should run once");
      assert.deepEqual(
        fakeTimers.activeTimers().map((t) => t.ms),
        [45_000],
        "initial idle schedule should be 45_000 ms",
      );

      // Leave tab and return after 5 seconds
      mockDocument.dispatchVisibility(true);
      now += 5_000;
      mockDocument.dispatchVisibility(false);
      await flushMicrotasks();

      assert.equal(pollCount, 1, "resuming after 5s with 45s idleMs must fire zero immediate polls");
      assert.deepEqual(
        fakeTimers.activeTimers().map((t) => t.ms),
        [40_000],
        "resuming after 5s must reschedule only the remaining 40_000 ms",
      );

      hook.unmount();
    } finally {
      fakeTimers.restore();
      Date.now = realDateNow;
    }
  });

  it("active poller (activeMs: 12_000, isActive: true) suppresses 5s bounce and polls immediately after 15s", async () => {
    const realDateNow = Date.now;
    let now = 1_700_000_000_000;
    Date.now = () => now;
    const fakeTimers = installFakeTimers();

    try {
      let pollCount = 0;
      const poll = async () => {
        pollCount += 1;
      };

      const hook = renderHook(
        (props) => pollingMod.usePolling(poll, props),
        { activeMs: 12_000, idleMs: 45_000, isActive: true, enabled: true },
      );

      await flushMicrotasks();
      assert.equal(pollCount, 1);

      // 5s bounce: suppressed, reschedules remaining 7_000 ms
      mockDocument.dispatchVisibility(true);
      now += 5_000;
      mockDocument.dispatchVisibility(false);
      await flushMicrotasks();
      assert.equal(pollCount, 1, "active poller must suppress 5s bounce (< 12s)");
      assert.deepEqual(fakeTimers.activeTimers().map((t) => t.ms), [7_000]);

      // Advance to 15s total elapsed (> 12s activeMs): polls immediately
      mockDocument.dispatchVisibility(true);
      now += 10_000;
      mockDocument.dispatchVisibility(false);
      await flushMicrotasks();
      assert.equal(pollCount, 2, "active poller resumed after 15s (> 12s) must poll immediately");

      hook.unmount();
    } finally {
      fakeTimers.restore();
      Date.now = realDateNow;
    }
  });

  it("respects custom resumeMinElapsedMs override and keeps transport reconnect immediate", async () => {
    const realDateNow = Date.now;
    let now = 1_700_000_000_000;
    Date.now = () => now;
    const fakeTimers = installFakeTimers();

    try {
      let pollCount = 0;
      const poll = async () => {
        pollCount += 1;
      };

      const hook = renderHook(
        (props) => pollingMod.usePolling(poll, props),
        { activeMs: 10_000, idleMs: 60_000, isActive: false, resumeMinElapsedMs: 20_000, enabled: true },
      );

      await flushMicrotasks();
      assert.equal(pollCount, 1);

      // 10s elapsed (< 20s custom threshold) -> suppressed, reschedules 50s
      mockDocument.dispatchVisibility(true);
      now += 10_000;
      mockDocument.dispatchVisibility(false);
      await flushMicrotasks();
      assert.equal(pollCount, 1);
      assert.deepEqual(fakeTimers.activeTimers().map((t) => t.ms), [50_000]);

      // Transport reconnect at +100ms bypasses cooldown and polls immediately
      now += 100;
      apiMod.emitConnectivityRecovery();
      await flushMicrotasks();
      assert.equal(pollCount, 2, "transport reconnect must poll immediately regardless of lastCompletedAt");

      // 20s after reconnect -> meets custom resumeMinElapsedMs -> polls immediately
      mockDocument.dispatchVisibility(true);
      now += 20_000;
      mockDocument.dispatchVisibility(false);
      await flushMicrotasks();
      assert.equal(pollCount, 3, "resume at >= resumeMinElapsedMs must poll immediately");

      hook.unmount();
    } finally {
      fakeTimers.restore();
      Date.now = realDateNow;
    }
  });

  it("eliminates brief 5s-switch API request burst across idle '/' and '/requests' revalidate:'await' pollers", async () => {
    const realDateNow = Date.now;
    let now = 1_700_000_000_000;
    Date.now = () => now;
    const fakeTimers = installFakeTimers();

    const fetchRequests = [];
    globalThis.fetch = async (url) => {
      fetchRequests.push(String(url));
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        async json() {
          return { available: true, sessions: [], downloads: [], requests: [], unseen: 0 };
        },
      };
    };

    try {
      // Simulate idle '/' (Chat telemetry 15s/60s + Layout unseen subtitles 30s/180s)
      // and '/requests' (Requests 10s/45s) using revalidate: "await"
      const chatHook = renderHook(
        () =>
          pollingMod.usePolling(
            async (signal) => {
              await Promise.all([
                apiMod.api.myStatus({ signal, revalidate: "await" }),
                apiMod.api.downloads({ signal, revalidate: "await" }),
              ]);
            },
            { activeMs: 15_000, idleMs: 60_000, isActive: false, enabled: true },
          ),
        {},
      );
      const requestsHook = renderHook(
        () =>
          pollingMod.usePolling(
            async (signal) => {
              await apiMod.api.myRequests({ signal, revalidate: "await" });
            },
            { activeMs: 10_000, idleMs: 45_000, isActive: false, enabled: true },
          ),
        {},
      );

      await flushMicrotasks(10);
      const afterMountCount = fetchRequests.length;
      assert.equal(afterMountCount, 3, "initial mount fetches myStatus, downloads, and myRequests");

      // Brief 5-second app switch (> 4s LIVE TTL, well below 45s/60s idleMs)
      mockDocument.dispatchVisibility(true);
      now += 5_000;
      mockDocument.dispatchVisibility(false);
      await flushMicrotasks(10);

      const resumeBurstCount = fetchRequests.length - afterMountCount;
      assert.equal(
        resumeBurstCount,
        0,
        "resuming within idle cadence after 5s must fire 0 API requests (previously fired 3)",
      );

      chatHook.unmount();
      requestsHook.unmount();
    } finally {
      fakeTimers.restore();
      Date.now = realDateNow;
    }
  });

  it("clears pending timers on hide, holds zero active timers while hidden, and resumes remaining or immediate cadence on return", async () => {
    const realDateNow = Date.now;
    let now = 1_700_000_000_000;
    Date.now = () => now;
    const fakeTimers = installFakeTimers();

    try {
      let pollCount = 0;
      const poll = async () => {
        pollCount += 1;
      };

      const hook = renderHook(
        (props) => pollingMod.usePolling(poll, props),
        { activeMs: 10_000, idleMs: 45_000, isActive: false, enabled: true },
      );

      await flushMicrotasks();
      assert.equal(pollCount, 1);
      assert.deepEqual(fakeTimers.activeTimers().map((t) => t.ms), [45_000]);

      // Hiding a visible tab immediately clears all pending timers
      mockDocument.dispatchVisibility(true);
      assert.equal(
        fakeTimers.activeTimers().length,
        0,
        "hiding a visible tab must leave zero active window.setTimeout timers",
      );

      // Returning within resumeMinElapsedMs reschedules only the remaining delay without polling
      now += 15_000;
      mockDocument.dispatchVisibility(false);
      await flushMicrotasks();
      assert.equal(pollCount, 1, "returning within resumeMinElapsedMs must not poll immediately");
      assert.deepEqual(fakeTimers.activeTimers().map((t) => t.ms), [30_000]);

      // Hide again -> zero timers; return after >= resumeMinElapsedMs -> immediate poll and normal visible schedule
      mockDocument.dispatchVisibility(true);
      assert.equal(fakeTimers.activeTimers().length, 0);
      now += 35_000; // 50_000ms total since lastCompletedAt (>= 45_000ms)
      mockDocument.dispatchVisibility(false);
      await flushMicrotasks();
      assert.equal(pollCount, 2, "returning after resumeMinElapsedMs must trigger one immediate poll");
      assert.deepEqual(fakeTimers.activeTimers().map((t) => t.ms), [45_000]);

      hook.unmount();
    } finally {
      fakeTimers.restore();
      Date.now = realDateNow;
    }
  });

  it("runs first poll once when mounted in a hidden tab, then holds zero timers until visible", async () => {
    const realDateNow = Date.now;
    const now = 1_700_000_000_000;
    Date.now = () => now;
    const fakeTimers = installFakeTimers();

    try {
      mockDocument.hidden = true;
      mockDocument.visibilityState = "hidden";

      let pollCount = 0;
      const poll = async () => {
        pollCount += 1;
      };

      const hook = renderHook(
        (props) => pollingMod.usePolling(poll, props),
        { activeMs: 10_000, idleMs: 45_000, isActive: false, enabled: true },
      );

      await flushMicrotasks();
      assert.equal(pollCount, 1, "background-restored tab must run its initial poll once");
      assert.equal(
        fakeTimers.activeTimers().length,
        0,
        "hidden tab must hold zero active timers after initial poll completes",
      );

      // Becoming visible starts polling and arms visible schedule
      mockDocument.dispatchVisibility(false);
      await flushMicrotasks();
      assert.equal(pollCount, 2, "becoming visible after hidden first run must poll and resume");
      assert.deepEqual(fakeTimers.activeTimers().map((t) => t.ms), [45_000]);

      hook.unmount();
    } finally {
      fakeTimers.restore();
      Date.now = realDateNow;
    }
  });

  it("does not abort an in-flight visible poll on hide, skips scheduling while still hidden, and preserves lastCompletedAt", async () => {
    const realDateNow = Date.now;
    let now = 1_700_000_000_000;
    Date.now = () => now;
    const fakeTimers = installFakeTimers();

    try {
      let pollCount = 0;
      let aborted = false;
      let resolvePoll;
      const poll = (signal) => {
        pollCount += 1;
        signal.addEventListener("abort", () => {
          aborted = true;
        });
        return new Promise((resolve) => {
          resolvePoll = resolve;
        });
      };

      const hook = renderHook(
        (props) => pollingMod.usePolling(poll, props),
        { activeMs: 10_000, idleMs: 45_000, isActive: false, enabled: true },
      );

      assert.equal(pollCount, 1);
      assert.equal(fakeTimers.activeTimers().length, 0);

      // Hide tab while initial visible poll is still in flight
      mockDocument.dispatchVisibility(true);
      assert.equal(aborted, false, "hiding tab must not abort an already in-flight visible poll");

      // In-flight poll finishes while tab is still hidden
      now += 1_000;
      resolvePoll();
      await flushMicrotasks();
      assert.equal(
        fakeTimers.activeTimers().length,
        0,
        "completing an in-flight poll while hidden must not arm a timer",
      );

      // Quick return 4s later (< 45s idleMs) uses recorded lastCompletedAt and avoids immediate refetch
      now += 4_000;
      mockDocument.dispatchVisibility(false);
      await flushMicrotasks();
      assert.equal(pollCount, 1, "quick return after in-flight poll completed must not refetch immediately");
      assert.deepEqual(fakeTimers.activeTimers().map((t) => t.ms), [41_000]);

      hook.unmount();
    } finally {
      fakeTimers.restore();
      Date.now = realDateNow;
    }
  });

  it("does not re-arm a timer on cadence tightening while hidden or while a poll is in flight", async () => {
    const realDateNow = Date.now;
    let now = 1_700_000_000_000;
    Date.now = () => now;
    const fakeTimers = installFakeTimers();

    try {
      let pollCount = 0;
      let pendingResolve = null;
      const poll = () => {
        pollCount += 1;
        if (pollCount === 2) {
          return new Promise((resolve) => {
            pendingResolve = resolve;
          });
        }
        return Promise.resolve();
      };

      const hook = renderHook(
        (props) => pollingMod.usePolling(poll, props),
        { activeMs: 10_000, idleMs: 60_000, isActive: false, enabled: true },
      );

      await flushMicrotasks();
      assert.equal(pollCount, 1);
      assert.deepEqual(fakeTimers.activeTimers().map((t) => t.ms), [60_000]);

      // 1. Hide tab, then tighten cadence (isActive: false -> true): must create zero new timers
      mockDocument.dispatchVisibility(true);
      assert.equal(fakeTimers.activeTimers().length, 0);
      const timersBeforeHiddenTighten = fakeTimers.timers.length;

      hook.rerender({ activeMs: 10_000, idleMs: 60_000, isActive: true, enabled: true });
      await flushMicrotasks();
      assert.equal(
        fakeTimers.timers.length,
        timersBeforeHiddenTighten,
        "tightening cadence while hidden must create zero new timers",
      );
      assert.equal(fakeTimers.activeTimers().length, 0);

      // Return to idle, return to visible after 65s to trigger in-flight poll #2
      hook.rerender({ activeMs: 10_000, idleMs: 60_000, isActive: false, enabled: true });
      now += 65_000;
      mockDocument.dispatchVisibility(false);
      await flushMicrotasks();
      assert.equal(pollCount, 2, "returning after idleMs should start poll #2");
      assert.equal(fakeTimers.activeTimers().length, 0, "no timer should be active while poll #2 is in flight");

      // 2. Tighten cadence (isActive: false -> true) while poll #2 is in flight: must create zero new timers
      const timersBeforeInFlightTighten = fakeTimers.timers.length;
      hook.rerender({ activeMs: 10_000, idleMs: 60_000, isActive: true, enabled: true });
      await flushMicrotasks();
      assert.equal(
        fakeTimers.timers.length,
        timersBeforeInFlightTighten,
        "tightening cadence while a poll is in flight must create zero new timers",
      );
      assert.equal(fakeTimers.activeTimers().length, 0);

      // Once poll #2 finishes while visible, it schedules the tightened 10_000 ms cadence
      pendingResolve();
      await flushMicrotasks();
      assert.deepEqual(fakeTimers.activeTimers().map((t) => t.ms), [10_000]);

      hook.unmount();
    } finally {
      fakeTimers.restore();
      Date.now = realDateNow;
    }
  });
});
