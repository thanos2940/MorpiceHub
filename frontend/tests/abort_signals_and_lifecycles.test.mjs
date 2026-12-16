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
    assert.equal(scheduledTimers[0].ms, 60_000, "lookupSubtitles must preserve 60,000 ms timeout");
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

  it("still rejects with NetworkError and clears timer when request times out without caller abort", async () => {
    const harness = createAbortAwareFetchHarness();
    globalThis.fetch = harness.fetchMock;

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

    const promise = apiMod.api.searchSubtitleTitles("Andor", controller.signal);
    assert.equal(scheduledTimers.length, 1);
    assert.equal(harness.calls[0].signal.aborted, false);

    // Trigger the internal timeout callback without aborting the caller controller
    scheduledTimers[0].fn();

    await assert.rejects(
      () => promise,
      (err) => {
        assert.ok(err instanceof apiMod.NetworkError, "timeout must still reject with NetworkError");
        assert.equal(err instanceof apiMod.RequestAbortedError, false);
        return true;
      },
    );

    assert.equal(controller.signal.aborted, false);
    assert.equal(harness.calls[0].signal.aborted, true);
    assert.ok(clearedTimers.includes(scheduledTimers[0].id), "timer must be cleared cleanly");
    assert.equal(removeCount, 1, "caller abort listener must be cleaned up on timeout");
  });

  it("cancels underlying GET fetch when sole caller aborts, but preserves shared GET fetch when another caller stays active", async () => {
    const harness = createAbortAwareFetchHarness();
    globalThis.fetch = harness.fetchMock;

    // 1. Sole caller abort cancels underlying fetch
    const soleController = new AbortController();
    const solePromise = apiMod.api.serverStatus({ signal: soleController.signal });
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
        apiMod.api.serverStatus({ signal }),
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

  it("verifies Requests.tsx, Subtitles.tsx, Status.tsx, and Chat.tsx wire AbortSignal and ignore abort errors", () => {
    const requestsSrc = fs.readFileSync("./src/pages/Requests.tsx", "utf-8");
    const subtitlesSrc = fs.readFileSync("./src/pages/Subtitles.tsx", "utf-8");
    const statusSrc = fs.readFileSync("./src/pages/Status.tsx", "utf-8");
    const chatSrc = fs.readFileSync("./src/pages/Chat.tsx", "utf-8");

    // Requests.tsx
    assert.ok(requestsSrc.includes("isAbortError"), "Requests.tsx must import/use isAbortError");
    assert.match(requestsSrc, /api\.searchMedia\([\s\S]*?controller\.signal/, "Requests.tsx must pass controller.signal to api.searchMedia");
    assert.match(requestsSrc, /window\.clearTimeout\(timer\);\s*controller\.abort\(\);/, "Requests.tsx search cleanup must abort controller");
    assert.match(requestsSrc, /api\.myRequests\([\s\S]*?signal/, "Requests.tsx polling must forward signal to api.myRequests");

    // Subtitles.tsx
    assert.ok(subtitlesSrc.includes("isAbortError"), "Subtitles.tsx must import/use isAbortError");
    assert.match(subtitlesSrc, /api\s*\.searchSubtitleTitles\([\s\S]*?controller\.signal/, "Subtitles.tsx must pass controller.signal to api.searchSubtitleTitles");
    assert.match(subtitlesSrc, /api\s*\.lookupSubtitles\([\s\S]*?controller\.signal/, "Subtitles.tsx must pass controller.signal to api.lookupSubtitles");
    assert.match(subtitlesSrc, /const closeSelection = \(\) => \{\s*lookupAbortRef\.current\?\.abort\(\);/, "closeSelection must abort lookupAbortRef");
    assert.match(subtitlesSrc, /api\.mySubtitles\([\s\S]*?signal/, "Subtitles.tsx polling must forward signal to api.mySubtitles");

    // Status.tsx
    assert.ok(statusSrc.includes("isAbortError"), "Status.tsx must import/use isAbortError");
    assert.match(statusSrc, /api\.serverStatus\(opts\)[\s\S]*?api\.adminOverview\(opts\)[\s\S]*?api\.adminDownloads\(opts\)/, "Status.tsx polling must forward opts with signal to all 3 endpoints");
    assert.ok(statusSrc.includes("if (signal?.aborted) return;"), "Status.tsx must skip error-state updates when aborted");

    // Chat.tsx
    assert.ok(chatSrc.includes("isAbortError"), "Chat.tsx must import/use isAbortError");
    assert.match(chatSrc, /api\.myStatus\(opts\)[\s\S]*?api\.downloads\(opts\)/, "Chat.tsx checkTelemetry must forward opts with signal");
    assert.ok(chatSrc.includes("if (signal?.aborted) return;"), "Chat.tsx must skip state updates when aborted");
  });
});
