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
  dispatchEvent(type) {
    for (const fn of docListeners.get(type) ?? []) {
      fn();
    }
  },
};

globalThis.window = globalThis;
globalThis.document = mockDocument;

// ---------------------------------------------------------------------------
// Minimal React 18 hook test harness (zero external dependencies)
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

const flushMicrotasks = async (rounds = 8) => {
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

/**
 * Helper: creates an AbortAware mock fetch that tracks active in-flight calls
 * and rejects with DOMException("AbortError") when its signal aborts.
 */
function createAbortAwareFetchHarness() {
  const calls = [];
  const active = new Set();

  const fetchMock = (url, init = {}) => {
    const signal = init.signal;
    let resolveFetch;
    let rejectFetch;
    const entry = {
      url,
      method: (init.method ?? "GET").toUpperCase(),
      body: init.body ? JSON.parse(init.body) : undefined,
      signal,
      settled: false,
      resolve(payload, status = 200) {
        if (entry.settled) return;
        entry.settled = true;
        active.delete(entry);
        resolveFetch(jsonResponse(payload, status));
      },
      reject(err) {
        if (entry.settled) return;
        entry.settled = true;
        active.delete(entry);
        rejectFetch(err);
      },
    };
    calls.push(entry);
    active.add(entry);

    return new Promise((resolve, reject) => {
      resolveFetch = resolve;
      rejectFetch = reject;

      const onAbort = () => {
        if (entry.settled) return;
        entry.settled = true;
        active.delete(entry);
        const err = new Error("The operation was aborted.");
        err.name = "AbortError";
        reject(err);
      };

      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  };

  return { fetchMock, calls, active };
}

// ---------------------------------------------------------------------------
// Load real TypeScript source modules via Vite SSR
// ---------------------------------------------------------------------------
let server;
let apiMod;
let pollingMod;

before(async () => {
  server = await createServer({
    server: { middlewareMode: true },
    appType: "custom",
    logLevel: "error",
  });
  apiMod = await server.ssrLoadModule("./src/api.ts");
  pollingMod = await server.ssrLoadModule("./src/hooks/usePolling.ts");
});

after(async () => {
  await server?.close();
});

const REAL_SET_TIMEOUT = globalThis.setTimeout;
const REAL_CLEAR_TIMEOUT = globalThis.clearTimeout;
const REAL_FETCH = globalThis.fetch;

describe("api.ts AbortSignal composition and error classification", () => {
  beforeEach(() => {
    apiMod.clearApiCache();
    mockDocument.hidden = false;
    mockDocument.visibilityState = "visible";
    globalThis.setTimeout = REAL_SET_TIMEOUT;
    globalThis.clearTimeout = REAL_CLEAR_TIMEOUT;
  });

  after(() => {
    globalThis.setTimeout = REAL_SET_TIMEOUT;
    globalThis.clearTimeout = REAL_CLEAR_TIMEOUT;
    globalThis.fetch = REAL_FETCH;
  });

  it("rejects immediately with RequestAbortedError (not NetworkError) for an already-aborted signal", async () => {
    const harness = createAbortAwareFetchHarness();
    globalThis.fetch = harness.fetchMock;

    const controller = new AbortController();
    controller.abort();

    await assert.rejects(
      () => apiMod.api.searchMedia("dune", undefined, controller.signal),
      (err) => {
        assert.ok(err instanceof apiMod.RequestAbortedError, "must throw RequestAbortedError");
        assert.equal(apiMod.isAbortError(err), true);
        assert.equal(err instanceof apiMod.NetworkError, false, "must NOT throw NetworkError");
        return true;
      },
    );
    assert.equal(harness.calls.length, 0, "already-aborted signal must not start fetch");
  });

  it("aborts underlying fetch, cleans up timeout timer & listener, and rejects with RequestAbortedError on later abort", async () => {
    const harness = createAbortAwareFetchHarness();
    globalThis.fetch = harness.fetchMock;

    const scheduledTimers = [];
    const clearedTimers = [];
    let nextTimerId = 100;
    globalThis.setTimeout = (fn, ms) => {
      const id = nextTimerId++;
      scheduledTimers.push({ id, fn, ms });
      return id;
    };
    globalThis.clearTimeout = (id) => {
      clearedTimers.push(id);
    };

    const controller = new AbortController();
    let addCount = 0;
    let removeCount = 0;
    const origAdd = controller.signal.addEventListener.bind(controller.signal);
    const origRemove = controller.signal.removeEventListener.bind(controller.signal);
    controller.signal.addEventListener = (...args) => {
      addCount++;
      return origAdd(...args);
    };
    controller.signal.removeEventListener = (...args) => {
      removeCount++;
      return origRemove(...args);
    };

    const promise = apiMod.api.lookupSubtitles(
      { media_type: "show", title: "Severance", season: 1 },
      controller.signal,
    );

    assert.equal(harness.calls.length, 1);
    assert.equal(harness.active.size, 1);
    assert.equal(scheduledTimers.length, 1);
    assert.equal(scheduledTimers[0].ms, 70_000, "lookupSubtitles must preserve 70,000 ms timeout");
    assert.equal(harness.calls[0].signal.aborted, false);

    controller.abort();

    await assert.rejects(
      () => promise,
      (err) => {
        assert.ok(err instanceof apiMod.RequestAbortedError);
        assert.equal(err instanceof apiMod.NetworkError, false);
        return true;
      },
    );

    assert.equal(harness.calls[0].signal.aborted, true, "underlying fetch signal must be aborted");
    assert.equal(harness.active.size, 0, "no active fetch should remain after abort");
    assert.ok(clearedTimers.includes(scheduledTimers[0].id), "timeout timer must be cleared in finally");
    assert.equal(addCount, 1);
    assert.equal(removeCount, 1, "abort listener must be removed in finally");
  });

  it("rejects with RequestTimeoutError without emitting offline and clears timer when request times out without caller abort", async () => {
    const harness = createAbortAwareFetchHarness();
    globalThis.fetch = harness.fetchMock;

    const transportEvents = [];
    const unsubscribe = apiMod.subscribeApiTransport((event) => transportEvents.push(event));

    const scheduledTimers = [];
    const clearedTimers = [];
    let nextTimerId = 200;
    globalThis.setTimeout = (fn, ms) => {
      const id = nextTimerId++;
      scheduledTimers.push({ id, fn, ms });
      return id;
    };
    globalThis.clearTimeout = (id) => {
      clearedTimers.push(id);
    };

    const controller = new AbortController();
    let removeCount = 0;
    const origRemove = controller.signal.removeEventListener.bind(controller.signal);
    controller.signal.removeEventListener = (...args) => {
      removeCount++;
      return origRemove(...args);
    };

    try {
      const promise = apiMod.api.searchSubtitleTitles("Andor", controller.signal);
      assert.equal(scheduledTimers.length, 1);
      assert.equal(harness.calls[0].signal.aborted, false);

      // Trigger the internal timeout callback without aborting the caller controller
      scheduledTimers[0].fn();

      await assert.rejects(
        () => promise,
        (err) => {
          assert.ok(
            err instanceof apiMod.RequestTimeoutError,
            "timeout must reject with RequestTimeoutError",
          );
          assert.equal(err instanceof apiMod.NetworkError, false);
          assert.equal(err instanceof apiMod.RequestAbortedError, false);
          assert.equal(apiMod.isAbortError(err), false);
          return true;
        },
      );

      assert.deepEqual(
        transportEvents,
        [],
        "timeout abort must not emit offline or reconnect transport events",
      );
      assert.equal(controller.signal.aborted, false);
      assert.equal(harness.calls[0].signal.aborted, true);
      assert.ok(clearedTimers.includes(scheduledTimers[0].id), "timer must be cleared cleanly");
      assert.equal(removeCount, 1, "caller abort listener must be cleaned up on timeout");
    } finally {
      unsubscribe();
    }
  });

  it("cancels underlying GET fetch when sole caller aborts, but preserves shared GET fetch when another caller stays active", async () => {
    const harness = createAbortAwareFetchHarness();
    globalThis.fetch = harness.fetchMock;

    // 1. Sole caller abort cancels underlying fetch
    const soleController = new AbortController();
    const solePromise = apiMod.api.myStatus({ signal: soleController.signal });
    assert.equal(harness.calls.length, 1);
    assert.equal(harness.active.size, 1);

    soleController.abort();
    await assert.rejects(() => solePromise, apiMod.RequestAbortedError);
    assert.equal(harness.calls[0].signal.aborted, true, "sole caller abort must cancel underlying GET fetch");
    assert.equal(harness.active.size, 0);

    // 2. Two concurrent callers sharing one GET: aborting caller A leaves fetch alive for caller B
    const controllerA = new AbortController();
    const controllerB = new AbortController();
    const pA = apiMod.api.adminOverview({ signal: controllerA.signal });
    const pB = apiMod.api.adminOverview({ signal: controllerB.signal });
    assert.equal(harness.calls.length, 2, "concurrent GETs must still coalesce into one fetch");
    assert.equal(harness.active.size, 1);

    controllerA.abort();
    await assert.rejects(() => pA, apiMod.RequestAbortedError);
    assert.equal(harness.calls[1].signal.aborted, false, "underlying fetch must stay alive for caller B");
    assert.equal(harness.active.size, 1);

    const payload = {
      open_escalations: 1,
      unresolved_escalations: 1,
      pending_approvals: 0,
      stuck_downloads: 0,
      active_streams: 0,
      services: {},
      disks: [],
      arr_health: { radarr: [], sonarr: [] },
    };
    harness.calls[1].resolve(payload);
    const resB = await pB;
    assert.deepEqual(resB, payload);

    // 3. Two concurrent forced GET callers share one fetch with independent AbortSignal ref-counting
    const forceCtrlA = new AbortController();
    const forceCtrlB = new AbortController();
    const fpA = apiMod.api.adminOverview({ force: true, signal: forceCtrlA.signal });
    const fpB = apiMod.api.adminOverview({ force: true, signal: forceCtrlB.signal });
    assert.equal(harness.calls.length, 3, "concurrent forced GETs must coalesce into one fetch");
    assert.equal(harness.active.size, 1);

    forceCtrlA.abort();
    await assert.rejects(() => fpA, apiMod.RequestAbortedError);
    assert.equal(harness.calls[2].signal.aborted, false, "aborting one forced caller must leave fetch alive for the other");
    assert.equal(harness.active.size, 1);

    harness.calls[2].resolve(payload);
    const forceResB = await fpB;
    assert.deepEqual(forceResB, payload);
  });

  it("propagates callerSignal and coalesces in-flight fetches during stale-window revalidate: 'await'", async () => {
    const harness = createAbortAwareFetchHarness();
    globalThis.fetch = harness.fetchMock;
    const realDateNow = Date.now;
    let now = 1_700_000_000_000;
    Date.now = () => now;

    try {
      // Seed cache at t = 0
      const seedPromise = apiMod.api.adminSessions();
      assert.equal(harness.calls.length, 1);
      harness.calls[0].resolve({ sessions: [{ session_key: "old" }] });
      await seedPromise;

      // Advance into LIVE stale window (10s > 4s ttlMs, < 120s staleMs)
      now += 10_000;

      // 1. Sole caller with revalidate: "await" aborts -> underlying fetch is aborted
      const soleCtrl = new AbortController();
      const staleSole = apiMod.api.adminSessions({ signal: soleCtrl.signal, revalidate: "await" });
      assert.equal(harness.calls.length, 2, "stale revalidate: 'await' must start a network fetch");
      assert.equal(harness.active.size, 1);

      soleCtrl.abort();
      await assert.rejects(() => staleSole, apiMod.RequestAbortedError);
      assert.equal(harness.calls[1].signal.aborted, true, "sole caller abort must cancel stale revalidation fetch");
      assert.equal(harness.active.size, 0);

      // 2. Two coalesced stale revalidate: "await" callers: aborting one preserves fetch for the other
      const ctrlA = new AbortController();
      const ctrlB = new AbortController();
      const pA = apiMod.api.adminSessions({ signal: ctrlA.signal, revalidate: "await" });
      const pB = apiMod.api.adminSessions({ signal: ctrlB.signal, revalidate: "await" });
      assert.equal(harness.calls.length, 3, "concurrent stale revalidate: 'await' calls must coalesce");
      assert.equal(harness.active.size, 1);

      ctrlA.abort();
      await assert.rejects(() => pA, apiMod.RequestAbortedError);
      assert.equal(harness.calls[2].signal.aborted, false, "shared fetch must stay alive for caller B");
      assert.equal(harness.active.size, 1);

      harness.calls[2].resolve({ sessions: [{ session_key: "fresh" }] });
      const resB = await pB;
      assert.equal(resB.sessions[0].session_key, "fresh");
    } finally {
      Date.now = realDateNow;
    }
  });
});

describe("usePolling per-tick AbortController lifecycle", () => {
  beforeEach(() => {
    apiMod.clearApiCache();
    mockDocument.hidden = false;
    mockDocument.visibilityState = "visible";
  });

  after(() => {
    globalThis.fetch = REAL_FETCH;
  });

  it("aborts in-flight poll requests on unmount so active poll count drops to 0", async () => {
    const harness = createAbortAwareFetchHarness();
    globalThis.fetch = harness.fetchMock;

    const observedSignals = [];
    const poll = async (signal) => {
      observedSignals.push(signal);
      await Promise.allSettled([
        apiMod.api.myStatus({ signal }),
        apiMod.api.adminOverview({ signal }),
        apiMod.api.adminDownloads({ signal }),
      ]);
    };

    const hook = renderHook(
      ({ enabled }) => pollingMod.usePolling(poll, { activeMs: 10_000, enabled }),
      { enabled: true },
    );

    await flushMicrotasks();
    assert.equal(observedSignals.length, 1);
    assert.equal(observedSignals[0].aborted, false);
    assert.equal(harness.active.size, 3, "3 poll requests should be in flight before unmount");

    // Unmount (tab switch)
    hook.unmount();
    await flushMicrotasks();

    assert.equal(observedSignals[0].aborted, true, "poll signal must be aborted on unmount");
    assert.equal(harness.active.size, 0, "tab unmount must drop active poll requests to 0");
    assert.ok(harness.calls.every((c) => c.signal.aborted), "every in-flight poll fetch must be aborted");
  });

  it("aborts in-flight poll requests immediately when enabled transitions from true to false", async () => {
    const harness = createAbortAwareFetchHarness();
    globalThis.fetch = harness.fetchMock;

    const poll = async (signal) => {
      await Promise.allSettled([
        apiMod.api.myStatus({ signal }),
        apiMod.api.downloads({ signal }),
      ]);
    };

    const hook = renderHook(
      ({ enabled }) => pollingMod.usePolling(poll, { activeMs: 12_000, enabled }),
      { enabled: true },
    );

    await flushMicrotasks();
    assert.equal(harness.active.size, 2, "Chat telemetry poll should have 2 active requests");

    // Switching away from Chat sets enabled=false
    hook.rerender({ enabled: false });
    await flushMicrotasks();

    assert.equal(harness.active.size, 0, "disabling usePolling must abort all in-flight poll requests");
    assert.ok(harness.calls.every((c) => c.signal.aborted));
    hook.unmount();
  });

  it("waits for stale-window revalidate: 'await' HTTP completion before scheduling the next timer and aborts on unmount", async () => {
    const harness = createAbortAwareFetchHarness();
    globalThis.fetch = harness.fetchMock;
    const realDateNow = Date.now;
    let now = 1_700_000_000_000;
    Date.now = () => now;

    const scheduledTimers = [];
    let nextTimerId = 1;
    globalThis.setTimeout = (fn, ms) => {
      const id = nextTimerId++;
      scheduledTimers.push({ id, fn, ms, cleared: false });
      return id;
    };
    globalThis.clearTimeout = (id) => {
      const t = scheduledTimers.find((item) => item.id === id);
      if (t) t.cleared = true;
    };

    try {
      // Seed /status/me cache at t = 0
      const seed = apiMod.api.myStatus();
      harness.calls[0].resolve({ available: true, sessions: [{ session_key: "tick-0" }] });
      await seed;

      // Advance 12s into stale window
      now += 12_000;

      const received = [];
      const poll = async (signal) => {
        const res = await apiMod.api.myStatus({ signal, revalidate: "await" });
        if (!signal.aborted) received.push(res.sessions[0].session_key);
      };

      const hook = renderHook(
        ({ enabled }) => pollingMod.usePolling(poll, { activeMs: 12_000, enabled }),
        { enabled: true },
      );

      await flushMicrotasks();
      assert.equal(harness.calls.length, 2, "stale poll must issue network fetch");
      assert.equal(harness.active.size, 1);
      // No 12_000ms poll timer should be scheduled yet while HTTP request is in flight (backpressure!)
      assert.equal(
        scheduledTimers.filter((t) => !t.cleared && t.ms === 12_000).length,
        0,
        "usePolling must wait for HTTP completion before scheduling the next poll timer",
      );

      // Resolve tick 1
      harness.calls[1].resolve({ available: true, sessions: [{ session_key: "tick-1" }] });
      await flushMicrotasks();
      assert.deepEqual(received, ["tick-1"], "tick 1 must render fresh tick-1 payload");

      const pollTimers = scheduledTimers.filter((t) => !t.cleared && t.ms === 12_000);
      assert.equal(pollTimers.length, 1, "next poll timer must be scheduled once HTTP completes");

      // Advance another 12s and trigger tick 2, then unmount mid-flight
      now += 12_000;
      pollTimers[0].cleared = true;
      pollTimers[0].fn();
      await flushMicrotasks();
      assert.equal(harness.calls.length, 3);
      assert.equal(harness.active.size, 1);

      hook.unmount();
      await flushMicrotasks();
      assert.equal(harness.calls[2].signal.aborted, true, "unmount must abort stale-window poll request");
      assert.equal(harness.active.size, 0);
    } finally {
      Date.now = realDateNow;
      globalThis.setTimeout = REAL_SET_TIMEOUT;
      globalThis.clearTimeout = REAL_CLEAR_TIMEOUT;
    }
  });
});

describe("Search, subtitle lookup, closeSelection, and page polling abort lifecycles", () => {
  beforeEach(() => {
    apiMod.clearApiCache();
    mockDocument.hidden = false;
    mockDocument.visibilityState = "visible";
  });

  after(() => {
    globalThis.fetch = REAL_FETCH;
  });

  it("rapid 4-season switching leaves at most 1 active POST /api/subtitles/lookup and closeSelection drops it to 0", async () => {
    const harness = createAbortAwareFetchHarness();
    globalThis.fetch = harness.fetchMock;

    let errorCount = 0;
    let latestLookup = null;
    let maxConcurrent = 0;

    // Exercise the exact lookup + closeSelection lifecycle used by Subtitles.tsx
    function useSubtitleLookupLifecycle({ selected, scope }) {
      const lookupAbortRef = React.useRef(null);
      const lookupSeqRef = React.useRef(0);

      React.useEffect(() => {
        if (!selected || (selected.media_type === "show" && scope == null)) return;
        lookupAbortRef.current?.abort();
        const controller = new AbortController();
        lookupAbortRef.current = controller;
        const seq = ++lookupSeqRef.current;

        apiMod.api
          .lookupSubtitles(
            {
              media_type: selected.media_type,
              title: selected.title,
              season: selected.media_type === "show" && scope !== "all" ? scope : null,
            },
            controller.signal,
          )
          .then((res) => {
            if (seq === lookupSeqRef.current && !controller.signal.aborted) {
              latestLookup = res;
            }
          })
          .catch((err) => {
            if (apiMod.isAbortError(err) || seq !== lookupSeqRef.current) return;
            errorCount += 1;
          });

        maxConcurrent = Math.max(maxConcurrent, harness.active.size);

        return () => {
          controller.abort();
          if (lookupAbortRef.current === controller) {
            lookupAbortRef.current = null;
          }
        };
      }, [selected, scope]);

      const closeSelection = () => {
        lookupAbortRef.current?.abort();
        lookupAbortRef.current = null;
        lookupSeqRef.current++;
      };

      return { closeSelection };
    }

    const show = { media_type: "show", title: "Severance" };
    const hook = renderHook(useSubtitleLookupLifecycle, { selected: show, scope: 1 });
    assert.equal(harness.active.size, 1);

    // Rapidly switch across seasons 2, 3, and 4 while earlier 60s probes are pending
    hook.rerender({ selected: show, scope: 2 });
    assert.equal(harness.active.size, 1);
    hook.rerender({ selected: show, scope: 3 });
    assert.equal(harness.active.size, 1);
    hook.rerender({ selected: show, scope: 4 });
    await flushMicrotasks();

    assert.equal(harness.calls.length, 4, "4 season lookups were initiated");
    assert.equal(maxConcurrent, 1, "at most 1 lookup may be active concurrently across 4 season switches");
    assert.equal(harness.active.size, 1, "only season 4 lookup should remain active");
    assert.equal(harness.calls[0].signal.aborted, true, "season 1 lookup must be aborted");
    assert.equal(harness.calls[1].signal.aborted, true, "season 2 lookup must be aborted");
    assert.equal(harness.calls[2].signal.aborted, true, "season 3 lookup must be aborted");
    assert.equal(harness.calls[3].signal.aborted, false, "season 4 lookup must stay active");
    assert.equal(errorCount, 0, "cancelled probes must never trigger error state");

    // Dismissing selection via closeSelection immediately aborts season 4 probe
    hook.current.closeSelection();
    await flushMicrotasks();
    assert.equal(harness.calls[3].signal.aborted, true, "closeSelection must abort active lookup");
    assert.equal(harness.active.size, 0, "closeSelection must leave 0 active lookups");
    assert.equal(errorCount, 0);
    assert.equal(latestLookup, null);

    hook.unmount();
  });

  it("typing across multiple debounce windows cancels every superseded searchMedia and searchSubtitleTitles call", async () => {
    const harness = createAbortAwareFetchHarness();
    globalThis.fetch = harness.fetchMock;

    let searchErrors = 0;

    function useDebouncedSearch({ query, kind }) {
      React.useEffect(() => {
        const trimmed = query.trim();
        if (!trimmed) return;
        const controller = new AbortController();
        const timer = setTimeout(async () => {
          try {
            if (kind === "media") {
              await apiMod.api.searchMedia(trimmed, undefined, controller.signal);
            } else {
              await apiMod.api.searchSubtitleTitles(trimmed, controller.signal);
            }
          } catch (err) {
            if (apiMod.isAbortError(err)) return;
            searchErrors += 1;
          }
        }, 15);
        return () => {
          clearTimeout(timer);
          controller.abort();
        };
      }, [query, kind]);
    }

    // 1. Discover searchMedia across 3 debounce windows
    const mediaHook = renderHook(useDebouncedSearch, { query: "du", kind: "media" });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(harness.calls.length, 1);
    assert.equal(harness.active.size, 1);

    mediaHook.rerender({ query: "dun", kind: "media" });
    assert.equal(harness.calls[0].signal.aborted, true, "first searchMedia call must be aborted on next keystroke");
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(harness.calls.length, 2);
    assert.equal(harness.active.size, 1);

    mediaHook.rerender({ query: "dune", kind: "media" });
    assert.equal(harness.calls[1].signal.aborted, true, "second searchMedia call must be aborted on next keystroke");
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(harness.calls.length, 3);
    assert.equal(harness.active.size, 1);
    assert.equal(harness.calls[2].signal.aborted, false);

    // Clearing input aborts the in-flight search
    mediaHook.rerender({ query: "", kind: "media" });
    await flushMicrotasks();
    assert.equal(harness.calls[2].signal.aborted, true, "clearing search input must abort active searchMedia");
    assert.equal(harness.active.size, 0);
    mediaHook.unmount();

    // 2. Subtitles searchSubtitleTitles across 2 debounce windows
    const subHook = renderHook(useDebouncedSearch, { query: "sev", kind: "subtitles" });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(harness.calls.length, 4);
    assert.equal(harness.active.size, 1);

    subHook.rerender({ query: "severance", kind: "subtitles" });
    assert.equal(harness.calls[3].signal.aborted, true, "superseded searchSubtitleTitles must be aborted");
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(harness.calls.length, 5);
    assert.equal(harness.active.size, 1);

    subHook.unmount();
    await flushMicrotasks();
    assert.equal(harness.calls[4].signal.aborted, true, "unmount must abort active searchSubtitleTitles");
    assert.equal(harness.active.size, 0);
    assert.equal(searchErrors, 0, "aborted search requests must never trigger search errors");
  });

  it("rapid admin tab switches, forced refresh, and unmount abort superseded fetches without racing tabLoading", async () => {
    const harness = createAbortAwareFetchHarness();
    globalThis.fetch = harness.fetchMock;

    let tabLoading = false;
    let errorCount = 0;
    let toastCount = 0;
    const loadedTabs = new Set();
    const tabData = {};

    function useAdminTabLifecycle({ tab }) {
      const tabAbortRef = React.useRef(null);
      const tabReqIdRef = React.useRef(0);

      const loadTab = React.useCallback(async (targetTab, force = false) => {
        tabAbortRef.current?.abort();
        const controller = new AbortController();
        tabAbortRef.current = controller;
        const reqId = ++tabReqIdRef.current;
        const opts = force
          ? { force: true, signal: controller.signal }
          : { signal: controller.signal };
        const isStale = () => reqId !== tabReqIdRef.current || controller.signal.aborted;

        tabLoading = true;
        try {
          if (targetTab === "escalations") {
            const e = await apiMod.api.escalations(opts);
            if (isStale()) return;
            tabData.escalations = e.escalations;
          } else if (targetTab === "users") {
            const [uRes, lRes] = await Promise.allSettled([
              apiMod.api.adminUsers(opts),
              apiMod.api.plexLibraries(opts),
            ]);
            if (isStale()) return;
            if (uRes.status === "fulfilled") {
              tabData.users = uRes.value.users;
            } else {
              throw uRes.reason;
            }
            if (lRes.status === "fulfilled") {
              tabData.libraries = lRes.value.libraries;
            }
          } else if (targetTab === "integrations") {
            const i = await apiMod.api.integrations(force, controller.signal);
            if (isStale()) return;
            tabData.integrations = i;
          } else if (targetTab === "downloads") {
            const d = await apiMod.api.adminDownloads(opts);
            if (isStale()) return;
            tabData.downloads = d;
          }
          if (isStale()) return;
          loadedTabs.add(targetTab);
        } catch (err) {
          if (apiMod.isAbortError(err) || isStale()) return;
          errorCount += 1;
          if (force) toastCount += 1;
        } finally {
          if (tabAbortRef.current === controller) {
            tabAbortRef.current = null;
          }
          if (reqId === tabReqIdRef.current && !controller.signal.aborted) {
            tabLoading = false;
          }
        }
      }, []);

      React.useEffect(() => {
        void loadTab(tab);
        return () => {
          tabReqIdRef.current += 1;
          tabAbortRef.current?.abort();
          tabAbortRef.current = null;
        };
      }, [tab, loadTab]);

      return { loadTab };
    }

    // 1. Mount on escalations -> switch to users -> switch to integrations while prior tabs are pending
    const hook = renderHook(useAdminTabLifecycle, { tab: "escalations" });
    assert.equal(harness.calls.length, 1);
    assert.equal(harness.active.size, 1);
    assert.equal(tabLoading, true);

    hook.rerender({ tab: "users" });
    await flushMicrotasks();
    assert.equal(harness.calls[0].signal.aborted, true, "escalations fetch must be aborted on tab switch");
    assert.equal(harness.calls.length, 3, "users tab fires adminUsers and plexLibraries");
    assert.equal(harness.active.size, 2, "only the 2 users tab fetches should remain active");
    assert.equal(tabLoading, true, "aborted escalations fetch must not clear tabLoading");

    // Partial fulfillment on users tab followed immediately by switching to integrations
    harness.calls[1].resolve({ users: [{ id: 1 }] });
    hook.rerender({ tab: "integrations" });
    await flushMicrotasks();
    assert.equal(harness.calls[2].signal.aborted, true, "pending plexLibraries fetch must be aborted on tab switch");
    assert.equal(tabData.users, undefined, "stale partial users response must not write state after switch");
    assert.equal(loadedTabs.has("users"), false, "superseded users tab must not be marked loaded");
    assert.equal(harness.calls.length, 4);
    assert.equal(harness.active.size, 1, "only integrations fetch should remain active");
    assert.equal(harness.calls[3].signal.aborted, false, "integrations fetch must stay active with forwarded signal");
    assert.equal(tabLoading, true, "superseded users tab must not clear tabLoading while integrations loads");

    // 2. Manual forced refresh during in-flight integrations fetch aborts prior request without error toast
    const refreshPromise = hook.current.loadTab("integrations", true);
    await flushMicrotasks();
    assert.equal(harness.calls[3].signal.aborted, true, "forced refresh must abort prior integrations fetch");
    assert.equal(harness.calls.length, 5);
    assert.equal(harness.active.size, 1);
    assert.equal(tabLoading, true, "tabLoading must stay true until forced refresh resolves");
    assert.equal(errorCount, 0);
    assert.equal(toastCount, 0);

    // Resolve forced integrations fetch
    harness.calls[4].resolve({ plex: { configured: true, reachable: true } });
    await refreshPromise;
    await flushMicrotasks();
    assert.equal(tabLoading, false, "tabLoading clears once active request settles");
    assert.equal(loadedTabs.has("integrations"), true);
    assert.deepEqual(tabData.integrations, { plex: { configured: true, reachable: true } });
    assert.equal(errorCount, 0);
    assert.equal(toastCount, 0);

    // 3. Switch to downloads and unmount while in flight
    hook.rerender({ tab: "downloads" });
    await flushMicrotasks();
    assert.equal(harness.calls.length, 6);
    assert.equal(harness.active.size, 1);
    assert.equal(tabLoading, true);

    hook.unmount();
    await flushMicrotasks();
    assert.equal(harness.calls[5].signal.aborted, true, "unmount must abort active admin tab fetch");
    assert.equal(harness.active.size, 0, "unmount must leave 0 active admin tab fetches");
    assert.equal(loadedTabs.has("downloads"), false);
    assert.equal(errorCount, 0);
    assert.equal(toastCount, 0);
  });

  it("aborts superseded chat thread switches, hydrates cached revisits without a loading flash, and preserves cached messages on failed revalidation", async () => {
    const lifecycleMod = await server.ssrLoadModule("./src/hooks/useChatRequestLifecycle.ts");
    const harness = createAbortAwareFetchHarness();
    globalThis.fetch = harness.fetchMock;

    const realDateNow = Date.now;
    let now = 1_700_000_000_000;
    Date.now = () => now;

    const state = {
      conversationId: null,
      messages: [],
      loadingConversation: false,
      loadingFlashes: 0,
      threadLoadError: null,
    };

    function useThreadOpener() {
      const { begin: beginRequest, isCurrent: isCurrentRequest } =
        lifecycleMod.useChatRequestLifecycle();
      const openConversation = React.useCallback(
        async (id) => {
          const { epoch, signal } = beginRequest({ busy: false });
          const cached = apiMod.peekApiCache(`/chat/conversations/${id}`);
          const hasCached = cached !== undefined;
          state.threadLoadError = null;

          if (hasCached) {
            state.loadingConversation = false;
            state.conversationId = id;
            state.messages = cached.messages;
          } else {
            state.conversationId = null;
            state.messages = [];
            state.loadingConversation = true;
            state.loadingFlashes += 1;
          }

          try {
            const conversation = await apiMod.api.conversation(
              id,
              hasCached ? { signal, revalidate: "await" } : { signal },
            );
            if (!isCurrentRequest(epoch)) return;
            if (hasCached && conversation === cached) return;
            state.conversationId = id;
            state.messages = conversation.messages;
          } catch (err) {
            if (apiMod.isAbortError(err) || !isCurrentRequest(epoch)) return;
            if (hasCached) return;
            state.threadLoadError = { conversationId: id, err };
          } finally {
            if (isCurrentRequest(epoch)) {
              state.loadingConversation = false;
            }
          }
        },
        [beginRequest, isCurrentRequest],
      );
      return { openConversation };
    }

    const hook = renderHook(useThreadOpener);
    try {
      // 1. Rapid switch 1 -> 2 -> 3 aborts 1 and 2 cleanly with zero threadLoadError
      const p1 = hook.current.openConversation(1);
      assert.equal(harness.calls.length, 1);
      assert.equal(harness.active.size, 1);
      assert.equal(state.loadingConversation, true);

      const p2 = hook.current.openConversation(2);
      await flushMicrotasks();
      assert.equal(harness.calls[0].signal.aborted, true, "thread 1 fetch must abort on switch to thread 2");
      assert.equal(harness.calls.length, 2);
      assert.equal(harness.active.size, 1);

      const p3 = hook.current.openConversation(3);
      await flushMicrotasks();
      assert.equal(harness.calls[1].signal.aborted, true, "thread 2 fetch must abort on switch to thread 3");
      assert.equal(harness.calls.length, 3);
      assert.equal(harness.active.size, 1);
      assert.equal(state.threadLoadError, null, "aborted thread switches must never set threadLoadError");

      harness.calls[2].resolve({
        id: 3,
        title: "Thread 3",
        has_more: false,
        next_before_id: null,
        messages: [{ id: 30, role: "assistant", content: "Hello from 3", tools: [], created_at: "" }],
      });
      await Promise.all([p1, p2, p3]);
      assert.equal(state.conversationId, 3);
      assert.equal(state.messages[0].content, "Hello from 3");
      assert.equal(state.loadingConversation, false);
      assert.equal(state.threadLoadError, null);

      // 2. Open thread 4 and resolve so both 3 and 4 are in SLOW cache
      const p4 = hook.current.openConversation(4);
      harness.calls[3].resolve({
        id: 4,
        title: "Thread 4",
        has_more: false,
        next_before_id: null,
        messages: [{ id: 40, role: "assistant", content: "Hello from 4", tools: [], created_at: "" }],
      });
      await p4;
      assert.equal(harness.calls.length, 4);
      const flashesBeforeRevisit = state.loadingFlashes;

      // 3. Revisit thread 3 within 30s TTL: zero network calls, zero loading flash
      now += 10_000;
      await hook.current.openConversation(3);
      assert.equal(harness.calls.length, 4, "fresh cached revisit must make 0 network requests");
      assert.equal(state.loadingFlashes, flashesBeforeRevisit, "cached revisit must not flash loading state");
      assert.equal(state.conversationId, 3);
      assert.equal(state.messages[0].content, "Hello from 3");

      // 4. Advance past 30s TTL (within 180s staleMs): stale revisit renders cached immediately and revalidates
      now += 35_000;
      const staleRevisit = hook.current.openConversation(4);
      assert.equal(state.conversationId, 4, "stale revisit must render cached thread immediately");
      assert.equal(state.messages[0].content, "Hello from 4");
      assert.equal(state.loadingFlashes, flashesBeforeRevisit, "stale revisit must not flash loading state");
      assert.equal(harness.calls.length, 5, "stale revisit must trigger background revalidation");

      // Failed revalidation must keep displayed cached messages without setting threadLoadError
      harness.calls[4].reject(new TypeError("Failed to fetch"));
      await staleRevisit;
      assert.equal(state.conversationId, 4);
      assert.equal(state.messages[0].content, "Hello from 4");
      assert.equal(state.threadLoadError, null, "failed stale revalidation must not overwrite cached messages with error");

      // 5. Stale revalidation aborts cleanly if user switches away mid-flight
      const staleSwitch = hook.current.openConversation(3);
      assert.equal(harness.calls.length, 6);
      assert.equal(state.messages[0].content, "Hello from 3");

      const switchTo4 = hook.current.openConversation(4);
      await flushMicrotasks();
      assert.equal(harness.calls[5].signal.aborted, true, "stale revalidation must abort on thread switch");
      harness.calls[6].resolve({
        id: 4,
        title: "Thread 4",
        has_more: false,
        next_before_id: null,
        messages: [{ id: 41, role: "assistant", content: "Updated 4", tools: [], created_at: "" }],
      });
      await Promise.all([staleSwitch, switchTo4]);
      assert.equal(state.conversationId, 4);
      assert.equal(state.messages[0].content, "Updated 4");
      assert.equal(state.threadLoadError, null);
    } finally {
      hook.unmount();
      Date.now = realDateNow;
    }
  });

  it("aborts in-flight Requests supplementary fetches (mySubtitles read_only and leavingSoon) on unmount", async () => {
    const harness = createAbortAwareFetchHarness();
    globalThis.fetch = harness.fetchMock;

    let errorCount = 0;

    function useRequestsSupplementaryLifecycle({ sessionExpired }) {
      React.useEffect(() => {
        if (sessionExpired) return;
        let controller = new AbortController();
        const loadSupplementary = (signal) => {
          void apiMod.api.mySubtitles({ readOnly: true, signal }).catch((err) => {
            if (apiMod.isAbortError(err)) return;
            errorCount += 1;
          });
          void apiMod.api.leavingSoon({ signal }).catch((err) => {
            if (apiMod.isAbortError(err)) return;
            errorCount += 1;
          });
        };
        loadSupplementary(controller.signal);

        const unsubscribeTransport = apiMod.subscribeApiTransport((event) => {
          if (event.type !== "reconnect") return;
          controller?.abort();
          controller = new AbortController();
          loadSupplementary(controller.signal);
        });

        return () => {
          unsubscribeTransport();
          controller?.abort();
          controller = null;
        };
      }, [sessionExpired]);
    }

    const hook = renderHook(useRequestsSupplementaryLifecycle, { sessionExpired: false });
    await flushMicrotasks();
    assert.equal(harness.calls.length, 2, "mount must initiate both supplementary fetches");
    assert.equal(harness.active.size, 2, "both supplementary fetches must be in flight");
    assert.ok(harness.calls[0].url.endsWith("/subtitles/me?read_only=true"));
    assert.ok(harness.calls[1].url.endsWith("/requests/leaving-soon"));

    hook.unmount();
    await flushMicrotasks();
    assert.equal(harness.calls[0].signal.aborted, true, "unmount must abort mySubtitles read_only fetch");
    assert.equal(harness.calls[1].signal.aborted, true, "unmount must abort leavingSoon fetch");
    assert.equal(harness.active.size, 0, "unmount must drop active supplementary fetches to 0");
    assert.equal(errorCount, 0, "aborted supplementary fetches must not trigger error state");
  });

  it("verifies Admin.tsx, Requests.tsx, Subtitles.tsx, and Chat.tsx wire AbortSignal and ignore abort errors", () => {
    const adminSrc = fs.readFileSync("./src/pages/Admin.tsx", "utf-8");
    const requestsSrc = fs.readFileSync("./src/pages/Requests.tsx", "utf-8");
    const subtitlesSrc = fs.readFileSync("./src/pages/Subtitles.tsx", "utf-8");
    const chatSrc = fs.readFileSync("./src/pages/Chat.tsx", "utf-8");
    const layoutSrc = fs.readFileSync("./src/components/Layout.tsx", "utf-8");

    // Admin.tsx
    assert.ok(adminSrc.includes("isAbortError"), "Admin.tsx must import/use isAbortError");
    assert.ok(adminSrc.includes("GetRequestOptions"), "Admin.tsx must import/use GetRequestOptions");
    assert.match(adminSrc, /new AbortController\(\)/, "Admin.tsx must instantiate AbortController in loadTab");
    assert.match(adminSrc, /tabAbortRef\.current\?\.abort\(\)/, "Admin.tsx must abort prior tab request via tabAbortRef");
    assert.match(
      adminSrc,
      /api\.integrations\(force,\s*\{\s*signal:\s*controller\.signal/,
      "Admin.tsx must forward controller.signal and revalidate to api.integrations",
    );
    assert.match(
      adminSrc,
      /await loadSummary\(false,\s*signal,\s*"await"\)/,
      "Admin.tsx pollSummary must pass revalidate: 'await' with force=false",
    );
    assert.match(
      adminSrc,
      /await loadOverview\(false,\s*signal,\s*"await"\)/,
      "Admin.tsx pollOverview must pass revalidate: 'await' with force=false",
    );
    assert.match(
      adminSrc,
      /await loadTab\(current,\s*false,\s*signal,\s*loadedTabsRef\.current\.has\(current\),\s*"await"\)/,
      "Admin.tsx pollLiveTab must pass revalidate: 'await' with force=false",
    );
    assert.match(
      adminSrc,
      /if \(reqId === tabReqIdRef\.current && !controller\.signal\.aborted\)\s*\{\s*setTabLoading\(false\);/,
      "Admin.tsx must guard setTabLoading(false) with request token and abort check",
    );
    assert.match(
      adminSrc,
      /void loadTab\(tab\);\s*return \(\) => \{[\s\S]*?tabReqIdRef\.current \+= 1;[\s\S]*?tabAbortRef\.current\?\.abort\(\);/,
      "Admin.tsx tab-loading useEffect must increment tabReqIdRef and abort on cleanup",
    );
    assert.match(
      adminSrc,
      /const refreshActiveTab = useCallback\(async \(\) => \{[\s\S]*?const tasks: Promise<unknown>\[\] = \[loadSummary\(true\), loadTab\(tab, true\)\];[\s\S]*?if \(tab === "streams"\) \{[\s\S]*?tasks\.push\(loadOverview\(true\)\);[\s\S]*?await Promise\.all\(tasks\);/,
      "Admin.tsx must share refreshActiveTab to refresh summary and active tab, plus overview on StreamsTab",
    );
    assert.match(
      adminSrc,
      /<PullToRefresh onRefresh=\{refreshActiveTab\} \/>/,
      "Admin.tsx PullToRefresh must reuse refreshActiveTab",
    );

    // Requests.tsx
    assert.ok(requestsSrc.includes("isAbortError"), "Requests.tsx must import/use isAbortError");
    assert.ok(requestsSrc.includes("subscribeApiTransport"), "Requests.tsx must import/use subscribeApiTransport");
    assert.match(requestsSrc, /api\s*\.searchMedia\([\s\S]*?controller\.signal/, "Requests.tsx must pass controller.signal to api.searchMedia");
    assert.match(requestsSrc, /return \(\) => \{\s*controller\.abort\(\);\s*\};/, "Requests.tsx search cleanup must abort controller");
    assert.match(
      requestsSrc,
      /fetchRequestsWindow\([\s\S]*?\{\s*signal,\s*revalidate:\s*"await"\s*\}[\s\S]*?api\.myRequests\(opts\)/,
      "Requests.tsx polling must forward signal with revalidate: 'await' to api.myRequests",
    );
    assert.match(
      requestsSrc,
      /if \(sessionExpired\) return;[\s\S]*?let controller: AbortController \| null = new AbortController\(\);[\s\S]*?void fetchMySubtitles\(signal\);[\s\S]*?void fetchLeavingSoon\(signal\);[\s\S]*?subscribeApiTransport\(\(event\) => \{[\s\S]*?if \(event\.type !== "reconnect"\) return;[\s\S]*?controller\?\.abort\(\);[\s\S]*?return \(\) => \{[\s\S]*?unsubscribeTransport\(\);[\s\S]*?controller\?\.abort\(\);/,
      "Requests.tsx supplementary mount effect must pass AbortSignal, abort on unmount, and reload on reconnect while !sessionExpired",
    );

    // Subtitles.tsx
    assert.ok(subtitlesSrc.includes("isAbortError"), "Subtitles.tsx must import/use isAbortError");
    assert.match(subtitlesSrc, /api\s*\.searchSubtitleTitles\([\s\S]*?controller\.signal/, "Subtitles.tsx must pass controller.signal to api.searchSubtitleTitles");
    assert.match(subtitlesSrc, /api\s*\.lookupSubtitles\([\s\S]*?controller\.signal/, "Subtitles.tsx must pass controller.signal to api.lookupSubtitles");
    assert.match(subtitlesSrc, /const closeSelection = \(\) => \{\s*lookupAbortRef\.current\?\.abort\(\);/, "closeSelection must abort lookupAbortRef");
    assert.match(
      subtitlesSrc,
      /api\.mySubtitles\([\s\S]*?\{\s*signal,\s*revalidate:\s*"await"\s*\}/,
      "Subtitles.tsx polling must forward signal with revalidate: 'await' to api.mySubtitles",
    );

    // Chat.tsx
    assert.ok(chatSrc.includes("isAbortError"), "Chat.tsx must import/use isAbortError");
    assert.match(chatSrc, /revalidate:\s*"await"/, "Chat.tsx checkTelemetry must pass revalidate: 'await'");
    assert.match(chatSrc, /api\.myStatus\(opts\)[\s\S]*?api\.downloads\(opts\)/, "Chat.tsx checkTelemetry must forward opts with signal");
    assert.ok(chatSrc.includes("if (signal?.aborted) return;"), "Chat.tsx must skip state updates when aborted");

    // Layout.tsx
    assert.match(
      layoutSrc,
      /api\.unseenSubtitles\(\{\s*signal,\s*revalidate:\s*"await"\s*\}\)/,
      "Layout.tsx useUnseenSubtitles must poll with revalidate: 'await'",
    );
    assert.match(
      layoutSrc,
      /api\.adminAttention\(\{\s*signal,\s*revalidate:\s*"await"\s*\}\)/,
      "Layout.tsx useAdminAttentionCount must poll with revalidate: 'await'",
    );
  });
});
