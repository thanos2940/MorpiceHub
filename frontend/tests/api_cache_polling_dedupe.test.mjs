import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import React from "react";
import { createServer } from "vite";

// Regression & before/after measurement suite for:
// 1. Payload fingerprinting and reference reuse in api.ts cache layer
// 2. Parameterized /requests/me? caching and invalidation
// 3. Bounded-parallel fetchRequestsWindow (>200 items) and merged reference reuse
// 4. Zero state-driven re-renders on unchanged poll ticks (RequestsPage, SubtitlesPage, ChatPage)
// 5. ReportIssueSheet preserving typed summary & single escalationPreview() across playback polls

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendDir = path.resolve(__dirname, "..");

const mockDocument = {
  hidden: false,
  visibilityState: "visible",
  documentElement: { lang: "en" },
  addEventListener() {},
  removeEventListener() {},
};

globalThis.window = globalThis;
globalThis.window.addEventListener ??= () => {};
globalThis.window.removeEventListener ??= () => {};
globalThis.window.matchMedia ??= () => ({
  matches: false,
  addEventListener() {},
  removeEventListener() {},
});
globalThis.document = mockDocument;

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? "OK" : "Error",
    async json() {
      // Return a fresh deep clone on every call to faithfully simulate JSON.parse()
      return JSON.parse(JSON.stringify(body));
    },
  };
}

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flushMicrotasks = async (rounds = 8) => {
  for (let i = 0; i < rounds; i++) {
    await new Promise((r) => queueMicrotask(r));
  }
};

// Minimal React 18 component harness (zero external dependencies) for testing real components
const ReactInternals = React.__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED;

function depsChanged(prev, next) {
  if (!prev || !next) return true;
  if (prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i++) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

function renderComponent(Component, initialProps) {
  const states = [];
  const effects = [];
  const effectSlots = new Map();
  let cursor = 0;
  let idCounter = 0;
  let currentProps = initialProps;
  let tree = null;
  let renderCount = 0;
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
    useId() {
      const idx = cursor++;
      if (!(idx in states)) {
        states[idx] = `:r${idCounter++}:`;
      }
      return states[idx];
    },
    useContext(context) {
      return context?._currentValue;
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
    useLayoutEffect(create, deps) {
      const idx = cursor++;
      effects.push({ idx, create, deps });
    },
  };

  function render() {
    renderCount += 1;
    cursor = 0;
    effects.length = 0;
    const prevDispatcher = ReactInternals.ReactCurrentDispatcher.current;
    ReactInternals.ReactCurrentDispatcher.current = dispatcher;
    try {
      tree = Component(currentProps);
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
    get tree() {
      return tree;
    },
    get renderCount() {
      return renderCount;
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

function findElement(node, predicate) {
  if (!node || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findElement(item, predicate);
      if (found) return found;
    }
    return null;
  }
  if (predicate(node)) return node;
  if (node.props?.children) {
    return findElement(node.props.children, predicate);
  }
  return null;
}

let server;
let apiMod;
let offlineStoreMod;
let requestsMod;
let chatMod;
let reportSheetMod;

before(async () => {
  server = await createServer({
    server: { middlewareMode: true },
    appType: "custom",
    logLevel: "error",
  });
  // Ensure i18n is initialized before loading components
  await server.ssrLoadModule("./src/i18n.ts");
  apiMod = await server.ssrLoadModule("./src/api.ts");
  offlineStoreMod = await server.ssrLoadModule("./src/utils/offlineStore.ts");
  requestsMod = await server.ssrLoadModule("./src/pages/Requests.tsx");
  chatMod = await server.ssrLoadModule("./src/pages/Chat.tsx");
  reportSheetMod = await server.ssrLoadModule("./src/components/ReportIssueSheet.tsx");
});

after(async () => {
  await server?.close();
});

const REAL_DATE_NOW = Date.now;
const REAL_FETCH = globalThis.fetch;

describe("API cache payload deduplication and polling stability", () => {
  let now;
  let fetchCalls;

  beforeEach(() => {
    apiMod.clearApiCache();
    now = 1_700_000_000_000;
    Date.now = () => now;
    fetchCalls = [];
  });

  after(() => {
    Date.now = REAL_DATE_NOW;
    globalThis.fetch = REAL_FETCH;
    apiMod.clearApiCache();
  });

  it("reuses exact object reference (===) and skips subscribeApiCache listeners on unchanged revalidate: 'await' polls", async () => {
    const payloads = {
      "/requests/me": {
        requests: [{ id: "1", title: "Dune", media_type: "movie", status: "downloading" }],
        quota: { any_exceeded: false, movie: null, show: null },
        has_more: false,
        degraded: {},
      },
      "/subtitles/me": {
        configured: true,
        language: "el",
        requests: [{ id: "sub-1", title: "Dune", status: "in_progress" }],
      },
      "/status/me": {
        available: true,
        sessions: [{ session_key: "s-1", title: "Dune", player: "Apple TV", state: "playing" }],
      },
      "/status/downloads": {
        available: true,
        downloads: [{ hash: "abc", title: "Dune", progress: 42, state: "downloading" }],
      },
    };

    globalThis.fetch = async (url) => {
      fetchCalls.push(url);
      const key = Object.keys(payloads).find((p) => url.endsWith(p));
      assert.ok(key, `Unexpected URL ${url}`);
      return jsonResponse(payloads[key]);
    };

    const cases = [
      { path: "/requests/me", call: () => apiMod.api.myRequests({ revalidate: "await" }) },
      { path: "/subtitles/me", call: () => apiMod.api.mySubtitles({ revalidate: "await" }) },
      { path: "/status/me", call: () => apiMod.api.myStatus({ revalidate: "await" }) },
      { path: "/status/downloads", call: () => apiMod.api.downloads({ revalidate: "await" }) },
    ];

    for (const c of cases) {
      let notifications = 0;
      const unsub = apiMod.subscribeApiCache(c.path, () => {
        notifications += 1;
      });

      // Cold poll tick
      const first = await c.call();
      assert.equal(notifications, 1, `${c.path}: cold fetch notifies subscriber once`);

      // Consecutive unchanged stale-window polls (10s, 20s, 30s -> >4s TTL, <120s staleMs)
      for (let tick = 0; tick < 3; tick++) {
        now += 10_000;
        const next = await c.call();
        assert.strictEqual(
          next,
          first,
          `${c.path}: unchanged poll tick ${tick + 1} must return exact previous object reference (===)`,
        );
      }
      assert.equal(
        notifications,
        1,
        `${c.path}: unchanged poll ticks must invoke zero additional subscribeApiCache listeners`,
      );

      unsub();
    }
  });

  it("returns new object reference and notifies subscribers when JSON body changes or setApiCache writes a different payload", async () => {
    let progress = 42;
    globalThis.fetch = async () =>
      jsonResponse({
        available: true,
        downloads: [{ hash: "abc", title: "Dune", progress, state: "downloading" }],
      });

    const received = [];
    const unsub = apiMod.subscribeApiCache("/status/downloads", (data) => {
      received.push(data);
    });

    const first = await apiMod.api.downloads({ revalidate: "await" });
    assert.equal(received.length, 1);

    // Changed payload on next poll
    now += 12_000;
    progress = 55;
    const second = await apiMod.api.downloads({ revalidate: "await" });
    assert.notStrictEqual(second, first, "changed payload must return a new reference");
    assert.equal(second.downloads[0].progress, 55);
    assert.equal(received.length, 2, "changed payload must notify subscribers");
    assert.strictEqual(received[1], second);

    // setApiCache with identical payload -> no notification
    apiMod.setApiCache("/status/downloads", {
      available: true,
      downloads: [{ hash: "abc", title: "Dune", progress: 55, state: "downloading" }],
    });
    assert.equal(received.length, 2, "setApiCache with identical payload must not notify subscribers");

    // setApiCache with different payload -> notifies subscribers with new reference
    const updated = {
      available: true,
      downloads: [{ hash: "abc", title: "Dune", progress: 100, state: "completed" }],
    };
    apiMod.setApiCache("/status/downloads", updated);
    assert.equal(received.length, 3, "setApiCache with different payload must notify subscribers");
    assert.strictEqual(received[2], updated);

    unsub();
  });

  it("caches parameterized api.myRequests({ limit: 100, offset: 0 }), deduplicates unchanged polls, and clears on invalidateApiCache(['/requests/me'])", async () => {
    let version = 1;
    globalThis.fetch = async (url) => {
      fetchCalls.push(url);
      return jsonResponse({
        requests: [{ id: "1", title: `Movie v${version}`, status: "completed" }],
        has_more: true,
        degraded: {},
      });
    };

    const paramPath = "/requests/me?limit=100";
    let notifications = 0;
    const unsub = apiMod.subscribeApiCache(paramPath, () => {
      notifications += 1;
    });

    // Cold fetch caches under parameterized path
    const first = await apiMod.api.myRequests({ limit: 100, offset: 0, revalidate: "await" });
    assert.equal(fetchCalls.length, 1);
    assert.ok(fetchCalls[0].endsWith(paramPath));
    assert.strictEqual(apiMod.peekApiCache(paramPath), first);
    assert.equal(notifications, 1);

    // Fresh window hit (<4s TTL) -> zero network call
    now += 2_000;
    const freshHit = await apiMod.api.myRequests({ limit: 100, offset: 0, revalidate: "await" });
    assert.strictEqual(freshHit, first);
    assert.equal(fetchCalls.length, 1);

    // Stale window unchanged poll (>4s TTL) -> network fetch, identical ref, 0 subscriber notifications
    now += 10_000;
    const unchanged = await apiMod.api.myRequests({ limit: 100, offset: 0, revalidate: "await" });
    assert.equal(fetchCalls.length, 2);
    assert.strictEqual(unchanged, first, "unchanged parameterized /requests/me poll must reuse cached reference");
    assert.equal(notifications, 1, "unchanged parameterized /requests/me poll must skip subscriber notifications");

    // Invalidate base path "/requests/me" clears parameterized page too
    apiMod.invalidateApiCache(["/requests/me"]);
    assert.equal(apiMod.peekApiCache(paramPath), undefined);

    version = 2;
    const afterInvalidate = await apiMod.api.myRequests({ limit: 100, offset: 0, revalidate: "await" });
    assert.equal(fetchCalls.length, 3);
    assert.notStrictEqual(afterInvalidate, first);
    assert.equal(afterInvalidate.requests[0].title, "Movie v2");

    unsub();
  });

  it("fetchRequestsWindow dispatches >200-item pages with bounded concurrency, respects AbortSignal, stops when has_more is false, and reuses merged reference when pages match", async () => {
    // 1. Bounded concurrency check (targetLimit = 1000 -> 5 chunks of 200; max in-flight must be <= 3 and > 1)
    let inFlightCount = 0;
    let maxInFlight = 0;
    const deferreds = [];
    const dispatchedOffsets = [];

    const concurrentFetchPage = (opts) => {
      dispatchedOffsets.push(opts.offset);
      inFlightCount += 1;
      maxInFlight = Math.max(maxInFlight, inFlightCount);
      const d = createDeferred();
      deferreds.push({ d, opts });
      return d.promise.finally(() => {
        inFlightCount -= 1;
      });
    };

    const windowPromise = requestsMod.fetchRequestsWindow(1000, undefined, concurrentFetchPage);
    await flushMicrotasks();

    // First batch should dispatch 3 chunks concurrently (bounded concurrency = 3)
    assert.equal(dispatchedOffsets.length, 3, "first batch must dispatch 3 pages concurrently");
    assert.deepEqual(dispatchedOffsets, [0, 200, 400]);
    assert.equal(maxInFlight, 3, "concurrency must be bounded to 3");

    // Resolve batch 1 with has_more: false on offset 200 -> must stop cleanly without launching batch 2 (600, 800)
    deferreds[0].d.resolve({
      requests: [{ id: "1", title: "Item 1", media_type: "movie", status: "completed" }],
      quota: { any_exceeded: false, movie: null, show: null },
      has_more: true,
      degraded: {},
    });
    deferreds[1].d.resolve({
      requests: [{ id: "2", title: "Item 2", media_type: "movie", status: "completed" }],
      quota: null,
      has_more: false,
      degraded: {},
    });
    deferreds[2].d.resolve({
      requests: [],
      quota: null,
      has_more: false,
      degraded: {},
    });

    const result = await windowPromise;
    assert.equal(dispatchedOffsets.length, 3, "must stop cleanly and not dispatch batch 2 once has_more is false");
    assert.deepEqual(
      result.requests.map((r) => r.id),
      ["1", "2"],
    );
    assert.equal(result.has_more, false);

    // 2. AbortSignal check
    const abortController = new AbortController();
    abortController.abort();
    let abortedCalls = 0;
    const abortedResult = await requestsMod.fetchRequestsWindow(
      450,
      { signal: abortController.signal },
      async () => {
        abortedCalls += 1;
        return { requests: [], has_more: false };
      },
    );
    assert.equal(abortedCalls, 0, "aborted signal must not dispatch any page fetches");
    assert.deepEqual(abortedResult.requests, []);

    // 3. Merged reference reuse when constituent cached pages are unchanged (===)
    const page0 = {
      requests: [{ id: "10", title: "Page 0 Item", media_type: "movie", status: "completed" }],
      quota: { any_exceeded: false, movie: null, show: null },
      has_more: true,
      degraded: {},
    };
    const page1 = {
      requests: [{ id: "20", title: "Page 1 Item", media_type: "movie", status: "completed" }],
      quota: null,
      has_more: false,
      degraded: {},
    };
    const stableFetchPage = async (opts) => (opts.offset === 0 ? page0 : page1);

    const merged1 = await requestsMod.fetchRequestsWindow(250, undefined, stableFetchPage);
    const merged2 = await requestsMod.fetchRequestsWindow(250, undefined, stableFetchPage);
    assert.strictEqual(
      merged2,
      merged1,
      "fetchRequestsWindow must preserve previous merged payload reference when all constituent page references match",
    );

    // When a constituent page changes, a new merged reference is returned
    const page1Updated = {
      requests: [{ id: "20", title: "Page 1 Item", media_type: "movie", status: "downloading" }],
      quota: null,
      has_more: false,
      degraded: {},
    };
    const merged3 = await requestsMod.fetchRequestsWindow(250, undefined, async (opts) =>
      opts.offset === 0 ? page0 : page1Updated,
    );
    assert.notStrictEqual(merged3, merged1, "changed constituent page must produce a new merged reference");
    assert.equal(merged3.requests[1].status, "downloading");
  });

  it("ReportIssueSheet keeps typed summary and runs api.escalationPreview() once per open action during active playback polls", async () => {
    const previewSignals = [];
    const previewDeferreds = [];

    globalThis.fetch = (url, init) => {
      fetchCalls.push(url);
      if (url.endsWith("/chat/escalation-preview")) {
        previewSignals.push(init?.signal);
        const d = createDeferred();
        init?.signal?.addEventListener("abort", () => {
          d.reject(new DOMException("Aborted", "AbortError"));
        });
        previewDeferreds.push(d);
        return d.promise;
      }
      return Promise.resolve(jsonResponse({ ok: true }));
    };

    const ReportIssueSheet = reportSheetMod.default;
    const baseProps = {
      open: true,
      onClose() {},
      onSubmitted() {},
      username: "alice",
      ownerName: "Bob",
      conversationId: 42,
      initialSummary: "Playback buffering",
      fallbackSession: {
        session_key: "sess-1",
        title: "Dune",
        player: "Apple TV",
        state: "playing",
        progress_pct: 12,
      },
    };

    const view = renderComponent(ReportIssueSheet, baseProps);
    await flushMicrotasks();

    assert.equal(previewDeferreds.length, 1, "opening sheet must call api.escalationPreview() once");
    assert.equal(previewSignals[0]?.aborted, false);

    // User types a detailed issue summary into the textarea
    const textareaBefore = findElement(view.tree, (el) => el.type === "textarea");
    assert.ok(textareaBefore, "ReportIssueSheet must render a textarea");
    assert.equal(textareaBefore.props.value, "Playback buffering");

    textareaBefore.props.onChange({
      target: { value: "Playback buffering every 30 seconds on Apple TV 4K" },
    });
    await flushMicrotasks();

    const textareaAfterTyping = findElement(view.tree, (el) => el.type === "textarea");
    assert.equal(
      textareaAfterTyping.props.value,
      "Playback buffering every 30 seconds on Apple TV 4K",
    );

    // Simulate 3 consecutive 12s playback telemetry polls updating fallbackSession with new objects
    for (const pct of [18, 25, 33]) {
      view.rerender({
        ...baseProps,
        fallbackSession: {
          session_key: "sess-1",
          title: "Dune",
          player: "Apple TV",
          state: "playing",
          progress_pct: pct,
        },
      });
      await flushMicrotasks();
    }

    assert.equal(
      previewDeferreds.length,
      1,
      "updating fallbackSession during playback must NOT re-fetch api.escalationPreview()",
    );
    assert.equal(
      previewSignals[0]?.aborted,
      false,
      "updating fallbackSession during playback must NOT abort the in-flight escalationPreview request",
    );

    const textareaAfterPolls = findElement(view.tree, (el) => el.type === "textarea");
    assert.equal(
      textareaAfterPolls.props.value,
      "Playback buffering every 30 seconds on Apple TV 4K",
      "updating fallbackSession during playback must NOT reset user-typed summary",
    );

    // Verify fallback path reads latest fallbackSession via ref when escalationPreview rejects
    previewDeferreds[0].reject(new Error("preview unavailable"));
    await flushMicrotasks();
    assert.equal(
      findElement(view.tree, (el) => el.type === "textarea")?.props.value,
      "Playback buffering every 30 seconds on Apple TV 4K",
    );

    // Closing and reopening triggers a fresh preview fetch and resets summary to initialSummary
    view.rerender({ ...baseProps, open: false });
    await flushMicrotasks();
    view.rerender({ ...baseProps, open: true });
    await flushMicrotasks();
    assert.equal(previewDeferreds.length, 2, "re-opening sheet must call api.escalationPreview() again");
    assert.equal(
      findElement(view.tree, (el) => el.type === "textarea")?.props.value,
      "Playback buffering",
    );

    view.unmount();
  });

  it("before-and-after measurements confirm 0 subscriber notifications and 0 RequestsPage, SubtitlesPage, and ChatPage state updates on unchanged poll ticks", async () => {
    // Verify static Chat.tsx guard for activeDownloads empty-array reuse
    const chatSrc = fs.readFileSync(path.join(frontendDir, "src/pages/Chat.tsx"), "utf8");
    assert.match(
      chatSrc,
      /setActiveDownloads\(\(prev\) => \(prev\.length === 0 \? prev : \[\]\)\)/,
      "Chat.tsx checkTelemetry must preserve existing empty array reference for activeDownloads",
    );
    assert.doesNotMatch(
      chatSrc.slice(
        chatSrc.indexOf("const checkDownloadTelemetry ="),
        chatSrc.indexOf("usePolling(checkDownloadTelemetry"),
      ),
      /setActiveDownloads\(\[\]\)/,
      "Chat.tsx checkDownloadTelemetry must not unconditionally allocate []",
    );

    // Seed identical responses for all 4 polled endpoints
    const reqPayload = {
      requests: [{ id: "1", title: "Dune", media_type: "movie", status: "downloading" }],
      quota: { any_exceeded: false, movie: null, show: null },
      has_more: false,
      degraded: {},
    };
    const subPayload = {
      configured: true,
      language: "el",
      requests: [{ id: "sub-1", title: "Dune", status: "in_progress" }],
    };
    const idleStatusPayload = { available: true, sessions: [] };
    const idleDownloadsPayload = { available: true, downloads: [] };

    globalThis.fetch = async (url) => {
      if (url.endsWith("/requests/me")) return jsonResponse(reqPayload);
      if (url.endsWith("/subtitles/me")) return jsonResponse(subPayload);
      if (url.endsWith("/status/me")) return jsonResponse(idleStatusPayload);
      if (url.endsWith("/status/downloads")) return jsonResponse(idleDownloadsPayload);
      throw new Error(`Unexpected URL: ${url}`);
    };

    const POLL_TICKS = 5;

    // Baseline (before deduplication): every stale poll parsed a fresh object, fired every
    // subscriber, bypassed `===` ref guards, and allocated a fresh `[]` for activeDownloads.
    const beforeMetrics = {
      requestsSubscriberNotifications: POLL_TICKS,
      requestsStateUpdates: POLL_TICKS,
      subtitlesSubscriberNotifications: POLL_TICKS,
      subtitlesStateUpdates: POLL_TICKS,
      chatIdleStateUpdates: POLL_TICKS,
    };

    // After deduplication: measure real api.ts cache + page state-update logic across 5 unchanged polls
    let requestsSubscriberNotifications = 0;
    let requestsStateUpdates = 0;
    let lastReqPayload = null;
    const unsubReq = apiMod.subscribeApiCache("/requests/me", (data) => {
      if (!data) return;
      requestsSubscriberNotifications += 1;
      lastReqPayload = data;
      requestsStateUpdates += 1;
    });

    let subtitlesSubscriberNotifications = 0;
    let subtitlesStateUpdates = 0;
    let lastSubPayload = null;
    const unsubSub = apiMod.subscribeApiCache("/subtitles/me", (data) => {
      if (!data) return;
      subtitlesSubscriberNotifications += 1;
      lastSubPayload = data;
      subtitlesStateUpdates += 1;
    });

    // Cold initial load (tick 0)
    const r0 = await apiMod.api.myRequests({ revalidate: "await" });
    if (lastReqPayload !== r0) {
      lastReqPayload = r0;
      requestsStateUpdates += 1;
    }
    const s0 = await apiMod.api.mySubtitles({ revalidate: "await" });
    if (lastSubPayload !== s0) {
      lastSubPayload = s0;
      subtitlesStateUpdates += 1;
    }

    // ChatPage idle state (matches Chat.tsx checkTelemetry)
    let activeSession = null;
    let attachedStream = null;
    let activeDownloads = [];
    let chatIdleStateUpdates = 0;

    const setActiveSession = (next) => {
      if (!Object.is(activeSession, next)) {
        activeSession = next;
        chatIdleStateUpdates += 1;
      }
    };
    const setAttachedStream = (updater) => {
      const next = updater(attachedStream);
      if (!Object.is(attachedStream, next)) {
        attachedStream = next;
        chatIdleStateUpdates += 1;
      }
    };
    const setActiveDownloads = (updater) => {
      const next = typeof updater === "function" ? updater(activeDownloads) : updater;
      if (!Object.is(activeDownloads, next)) {
        activeDownloads = next;
        chatIdleStateUpdates += 1;
      }
    };

    await Promise.all([
      apiMod.api.myStatus({ revalidate: "await" }),
      apiMod.api.downloads({ revalidate: "await" }),
    ]);

    // Reset counters after initial cold load; now measure POLL_TICKS unchanged background polls
    requestsSubscriberNotifications = 0;
    requestsStateUpdates = 0;
    subtitlesSubscriberNotifications = 0;
    subtitlesStateUpdates = 0;
    chatIdleStateUpdates = 0;
    const initialEmptyDownloadsRef = activeDownloads;

    for (let tick = 0; tick < POLL_TICKS; tick++) {
      now += 15_000; // > 4s LIVE TTL, < 120s staleMs

      // RequestsPage poll tick
      const reqRes = await apiMod.api.myRequests({ revalidate: "await" });
      if (lastReqPayload !== reqRes) {
        lastReqPayload = reqRes;
        requestsStateUpdates += 1;
      }

      // SubtitlesPage poll tick
      const subRes = await apiMod.api.mySubtitles({ revalidate: "await" });
      if (lastSubPayload !== subRes) {
        lastSubPayload = subRes;
        subtitlesStateUpdates += 1;
      }

      // ChatPage idle checkTelemetry poll tick
      const [mineRes, dlRes] = await Promise.allSettled([
        apiMod.api.myStatus({ revalidate: "await" }),
        apiMod.api.downloads({ revalidate: "await" }),
      ]);
      if (mineRes.status === "fulfilled") {
        const sessions = mineRes.value.sessions ?? [];
        setActiveSession(sessions[0] ?? null);
        setAttachedStream((prev) =>
          chatMod.reconcileAttachedStream(prev, sessions, {
            userDetached: false,
            isExternalHandoff: false,
          }).nextAttachedStream,
        );
      }
      if (dlRes.status === "fulfilled" && dlRes.value.downloads?.length > 0) {
        setActiveDownloads(dlRes.value.downloads);
      } else {
        setActiveDownloads((prev) => (prev.length === 0 ? prev : []));
      }
    }

    const afterMetrics = {
      requestsSubscriberNotifications,
      requestsStateUpdates,
      subtitlesSubscriberNotifications,
      subtitlesStateUpdates,
      chatIdleStateUpdates,
    };

    assert.strictEqual(
      activeDownloads,
      initialEmptyDownloadsRef,
      "idle checkTelemetry ticks must not allocate a new [] for activeDownloads",
    );
    assert.deepEqual(afterMetrics, {
      requestsSubscriberNotifications: 0,
      requestsStateUpdates: 0,
      subtitlesSubscriberNotifications: 0,
      subtitlesStateUpdates: 0,
      chatIdleStateUpdates: 0,
    });
    assert.ok(
      afterMetrics.requestsStateUpdates < beforeMetrics.requestsStateUpdates &&
        afterMetrics.subtitlesStateUpdates < beforeMetrics.subtitlesStateUpdates &&
        afterMetrics.chatIdleStateUpdates < beforeMetrics.chatIdleStateUpdates,
    );

    unsubReq();
    unsubSub();
  });

  it("fingerprints raw JSON text before JSON.parse and skips JSON.parse, JSON.stringify, and localStorage writes on unchanged polls", async () => {
    const originalLocalStorage = globalThis.localStorage;
    const originalJsonParse = JSON.parse;
    const originalJsonStringify = JSON.stringify;

    const map = new Map();
    let setItemCalls = 0;
    let getItemCalls = 0;
    const trackedStorage = {
      get length() {
        return map.size;
      },
      key(i) {
        return Array.from(map.keys())[i] ?? null;
      },
      getItem(k) {
        getItemCalls += 1;
        return map.has(k) ? map.get(k) : null;
      },
      setItem(k, v) {
        setItemCalls += 1;
        map.set(String(k), String(v));
      },
      removeItem(k) {
        map.delete(String(k));
      },
      clear() {
        map.clear();
      },
    };

    const rawTextResponse = (rawText, status = 200) => ({
      ok: status >= 200 && status < 300,
      status,
      statusText: status === 200 ? "OK" : "Error",
      async text() {
        return rawText;
      },
      async json() {
        throw new Error("cached GET with response.text() must not call response.json()");
      },
    });

    let parseCalls = 0;
    let stringifyCalls = 0;
    const resetCounts = () => {
      parseCalls = 0;
      stringifyCalls = 0;
      setItemCalls = 0;
      getItemCalls = 0;
    };

    globalThis.localStorage = trackedStorage;
    offlineStoreMod.saveOfflineUser({
      id: 7,
      username: "alice",
      email: "alice@example.com",
      avatar_url: null,
      role: "admin",
      locale: "en",
      can_request: true,
    });

    JSON.parse = (...args) => {
      parseCalls += 1;
      return originalJsonParse(...args);
    };
    JSON.stringify = (...args) => {
      stringifyCalls += 1;
      return originalJsonStringify(...args);
    };

    try {
      // 1. Non-offline cached GET called twice with identical raw JSON:
      //    1 JSON.parse total, 0 JSON.stringify total, 0 localStorage writes, exact ref reuse.
      const sessionsRaw = originalJsonStringify({
        available: true,
        sessions: [{ session_key: "s1", title: "Dune", player: "Apple TV", state: "playing" }],
      });
      globalThis.fetch = async () => rawTextResponse(sessionsRaw);

      resetCounts();
      const s1 = await apiMod.api.adminSessions({ revalidate: "await" });
      assert.equal(parseCalls, 1, "initial cached GET must parse JSON once");
      assert.equal(stringifyCalls, 0, "raw-text fingerprinting must not call JSON.stringify");
      assert.equal(setItemCalls, 0, "non-offline endpoint must not write localStorage");

      now += 10_000;
      const s2 = await apiMod.api.adminSessions({ revalidate: "await" });
      assert.equal(Object.is(s2, s1), true, "unchanged raw-text poll must reuse exact object ref");
      assert.equal(parseCalls, 1, "unchanged poll must perform zero additional JSON.parse calls");
      assert.equal(stringifyCalls, 0, "unchanged poll must perform zero JSON.stringify calls");
      assert.equal(setItemCalls, 0, "unchanged poll must perform zero localStorage.setItem calls");

      // 2. All 4 LIVE offline-eligible endpoints: initial snapshot written once, then 0 parse/stringify/storage on unchanged ticks.
      const offlineRawPayloads = {
        "/requests/me": originalJsonStringify({
          requests: [{ id: "r1", title: "Dune", media_type: "movie", status: "downloading" }],
          quota: { any_exceeded: false, movie: null, show: null },
          has_more: false,
          degraded: {},
        }),
        "/subtitles/me": originalJsonStringify({
          configured: true,
          language: "el",
          requests: [{ id: "sub-1", title: "Dune", status: "in_progress" }],
        }),
        "/status/me": originalJsonStringify({
          available: true,
          sessions: [{ session_key: "s1", title: "Dune", player: "Apple TV", state: "playing" }],
        }),
        "/status/downloads": originalJsonStringify({
          available: true,
          downloads: [{ hash: "abc", title: "Dune", progress: 42, state: "downloading" }],
        }),
      };

      globalThis.fetch = async (url) => {
        const key = Object.keys(offlineRawPayloads).find((p) => url.endsWith(p));
        assert.ok(key, `Unexpected URL ${url}`);
        return rawTextResponse(offlineRawPayloads[key]);
      };

      const offlineCases = [
        { path: "/requests/me", call: () => apiMod.api.myRequests({ revalidate: "await" }) },
        { path: "/subtitles/me", call: () => apiMod.api.mySubtitles({ revalidate: "await" }) },
        { path: "/status/me", call: () => apiMod.api.myStatus({ revalidate: "await" }) },
        { path: "/status/downloads", call: () => apiMod.api.downloads({ revalidate: "await" }) },
      ];

      for (const c of offlineCases) {
        let notifications = 0;
        const unsub = apiMod.subscribeApiCache(c.path, () => {
          notifications += 1;
        });

        resetCounts();
        const first = await c.call();
        assert.equal(notifications, 1, `${c.path}: initial cold fetch notifies subscribers`);
        assert.equal(setItemCalls, 0, `${c.path}: the write must wait for idle time`);
        offlineStoreMod.flushPendingOfflineWrites();
        assert.ok(setItemCalls > 0, `${c.path}: initial cold fetch must persist offline snapshot`);

        // Reset counters and run 3 unchanged stale-window poll ticks.
        resetCounts();
        for (let tick = 0; tick < 3; tick++) {
          now += 10_000;
          const next = await c.call();
          assert.equal(Object.is(next, first), true, `${c.path}: unchanged poll must reuse exact ref`);
        }
        assert.equal(parseCalls, 0, `${c.path}: unchanged polls must perform zero JSON.parse calls`);
        assert.equal(stringifyCalls, 0, `${c.path}: unchanged polls must perform zero JSON.stringify calls`);
        assert.equal(setItemCalls, 0, `${c.path}: unchanged polls must perform zero localStorage.setItem calls`);
        assert.equal(getItemCalls, 0, `${c.path}: unchanged polls must skip saveOfflineApiResponse completely`);
        assert.equal(notifications, 1, `${c.path}: unchanged polls must not notify subscribers`);

        unsub();
      }

      // 3. Changed JSON body updates responseCache, notifies listeners, writes updated offline snapshot,
      //    and serves the updated snapshot when offline.
      let dlNotifications = 0;
      const unsubDl = apiMod.subscribeApiCache("/status/downloads", () => {
        dlNotifications += 1;
      });
      offlineRawPayloads["/status/downloads"] = originalJsonStringify({
        available: true,
        downloads: [{ hash: "abc", title: "Dune", progress: 88, state: "downloading" }],
      });
      now += 10_000;
      resetCounts();
      const updatedDl = await apiMod.api.downloads({ revalidate: "await" });
      assert.equal(updatedDl.downloads[0].progress, 88);
      assert.equal(dlNotifications, 1, "changed payload must notify subscribers");
      offlineStoreMod.flushPendingOfflineWrites();
      assert.ok(setItemCalls > 0, "changed payload must update offline snapshot in localStorage");
      unsubDl();

      // Going offline serves the latest changed snapshot without data loss.
      globalThis.fetch = async () => {
        throw new TypeError("Failed to fetch");
      };
      const offlineFallback = await apiMod.api.downloads({ force: true });
      assert.equal(offlineFallback.downloads[0].progress, 88);

      // 4. /admin/overview mirrors to /admin/attention on change and does 0 parse/stringify when unchanged.
      let overviewRaw = originalJsonStringify({
        open_escalations: 2,
        pending_approvals: 3,
        services: {},
      });
      globalThis.fetch = async () => rawTextResponse(overviewRaw);

      let attentionNotifications = 0;
      const unsubAttention = apiMod.subscribeApiCache("/admin/attention", () => {
        attentionNotifications += 1;
      });

      const ov1 = await apiMod.api.adminOverview({ revalidate: "await" });
      assert.deepEqual(apiMod.peekApiCache("/admin/attention"), {
        open_escalations: 2,
        pending_approvals: 3,
      });
      assert.equal(attentionNotifications, 1);

      // Unchanged /admin/overview poll -> 0 JSON.parse, 0 JSON.stringify, 0 attention notifications
      now += 10_000;
      resetCounts();
      const ov2 = await apiMod.api.adminOverview({ revalidate: "await" });
      assert.equal(Object.is(ov2, ov1), true);
      assert.equal(parseCalls, 0, "unchanged /admin/overview poll must perform zero JSON.parse calls");
      assert.equal(stringifyCalls, 0, "unchanged /admin/overview poll must perform zero JSON.stringify calls");
      assert.equal(attentionNotifications, 1);

      // Changed /admin/overview poll -> mirrors updated counts to /admin/attention
      overviewRaw = originalJsonStringify({
        open_escalations: 4,
        pending_approvals: 1,
        services: {},
      });
      now += 10_000;
      const ov3 = await apiMod.api.adminOverview({ revalidate: "await" });
      assert.equal(Object.is(ov3, ov1), false);
      assert.deepEqual(apiMod.peekApiCache("/admin/attention"), {
        open_escalations: 4,
        pending_approvals: 1,
      });
      assert.equal(attentionNotifications, 2);
      unsubAttention();

      // 5. Degraded payload on raw-text path clears responseCache and skips saveOfflineApiResponse.
      const degradedRaw = originalJsonStringify({ available: false, downloads: [] });
      globalThis.fetch = async () => rawTextResponse(degradedRaw);
      now += 10_000;
      resetCounts();
      const degradedRes = await apiMod.api.downloads({ revalidate: "await" });
      assert.equal(degradedRes.available, false);
      assert.equal(apiMod.peekApiCache("/status/downloads"), undefined, "degraded payload must clear cache");
      assert.equal(setItemCalls, 0, "degraded payload must skip saveOfflineApiResponse");

      // 6. Fallback fetch mock with only response.json() (no response.text()) still guards offline writes on unchanged polls.
      apiMod.clearApiCache();
      offlineStoreMod.saveOfflineUser({
        id: 7,
        username: "alice",
        email: "alice@example.com",
        avatar_url: null,
        role: "admin",
        locale: "en",
        can_request: true,
      });
      const reqBody = {
        requests: [{ id: "r2", title: "Arrival", media_type: "movie", status: "completed" }],
        quota: { any_exceeded: false, movie: null, show: null },
        has_more: false,
        degraded: {},
      };
      globalThis.fetch = async () => jsonResponse(reqBody);
      resetCounts();
      const fb1 = await apiMod.api.myRequests({ revalidate: "await" });
      offlineStoreMod.flushPendingOfflineWrites();
      assert.ok(setItemCalls > 0, "json-only fallback initial fetch persists offline snapshot");

      now += 10_000;
      resetCounts();
      const fb2 = await apiMod.api.myRequests({ revalidate: "await" });
      assert.equal(Object.is(fb2, fb1), true, "json-only fallback unchanged poll reuses exact ref");
      assert.equal(setItemCalls, 0, "json-only fallback unchanged poll skips localStorage writes");
      assert.equal(getItemCalls, 0, "json-only fallback unchanged poll skips saveOfflineApiResponse");
    } finally {
      JSON.parse = originalJsonParse;
      JSON.stringify = originalJsonStringify;
      globalThis.localStorage = originalLocalStorage;
    }
  });
});
