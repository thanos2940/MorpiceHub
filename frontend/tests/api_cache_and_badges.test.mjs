import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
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
  let renderCount = 0;

  function render() {
    renderCount += 1;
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

// ---------------------------------------------------------------------------
// Load real TypeScript source modules via Vite SSR
// ---------------------------------------------------------------------------
let server;
let apiMod;
let layoutMod;

before(async () => {
  server = await createServer({
    server: { middlewareMode: true },
    appType: "custom",
    logLevel: "error",
  });
  apiMod = await server.ssrLoadModule("./src/api.ts");
  layoutMod = await server.ssrLoadModule("./src/components/Layout.tsx");
});

after(async () => {
  await server?.close();
});

const REAL_DATE_NOW = Date.now;

describe("api.ts in-flight deduplication and SWR cache", () => {
  let fetchCalls;
  let now;

  beforeEach(() => {
    apiMod.clearApiCache();
    fetchCalls = [];
    now = 1_700_000_000_000;
    Date.now = () => now;
    mockDocument.hidden = false;
    mockDocument.visibilityState = "visible";
  });

  after(() => {
    Date.now = REAL_DATE_NOW;
  });

  it("coalesces concurrent in-flight GET calls to the same path into one fetch", async () => {
    let resolveFetch;
    globalThis.fetch = (url, init) => {
      fetchCalls.push({ url, method: init?.method ?? "GET" });
      return new Promise((resolve) => {
        resolveFetch = resolve;
      });
    };

    const overviewPayload = {
      open_escalations: 2,
      unresolved_escalations: 2,
      pending_approvals: 1,
      stuck_downloads: 0,
      active_streams: 1,
      services: {},
      disks: [],
      arr_health: { radarr: [], sonarr: [] },
    };

    const p1 = apiMod.api.adminOverview();
    const p2 = apiMod.api.adminOverview();
    assert.equal(fetchCalls.length, 1, "concurrent GETs must share one fetch");

    resolveFetch(jsonResponse(overviewPayload));
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.deepEqual(r1, overviewPayload);
    assert.deepEqual(r2, overviewPayload);
    assert.deepEqual(apiMod.peekApiCache("/admin/overview"), overviewPayload);
  });

  it("serves fresh cache within TTL, revalidates in background when stale, and refetches after stale expiry", async () => {
    let callNum = 0;
    globalThis.fetch = async (url, init) => {
      callNum += 1;
      fetchCalls.push({ url, method: init?.method ?? "GET" });
      return jsonResponse({
        open_escalations: callNum,
        unresolved_escalations: callNum,
        pending_approvals: 0,
        stuck_downloads: 0,
        active_streams: 0,
        services: {},
        disks: [],
        arr_health: { radarr: [], sonarr: [] },
      });
    };

    const observedUpdates = [];
    const unsub = apiMod.subscribeApiCache("/admin/overview", (data) => {
      observedUpdates.push(data?.open_escalations);
    });

    // Cold fetch (t = 0)
    const first = await apiMod.api.adminOverview();
    assert.equal(first.open_escalations, 1);
    assert.equal(fetchCalls.length, 1);

    // Fresh hit (t = 3s < 4s TTL): zero network requests
    now += 3_000;
    const second = await apiMod.api.adminOverview();
    assert.equal(second.open_escalations, 1);
    assert.equal(fetchCalls.length, 1, "fresh cache hit must not call fetch");

    // Stale hit (t = 13s: > 4s TTL, < 120s staleMs): returns stale immediately + revalidates in background
    now += 10_000;
    const third = await apiMod.api.adminOverview();
    assert.equal(third.open_escalations, 1, "stale hit returns cached value immediately");
    await flushMicrotasks();
    assert.equal(fetchCalls.length, 2, "stale hit triggers one background revalidation");
    assert.equal(apiMod.peekApiCache("/admin/overview")?.open_escalations, 2);
    assert.deepEqual(observedUpdates, [1, 2]);

    // Expired beyond staleMs (t += 130s): peek returns undefined and next call fetches synchronously
    now += 130_000;
    assert.equal(apiMod.peekApiCache("/admin/overview"), undefined);
    const fourth = await apiMod.api.adminOverview();
    assert.equal(fourth.open_escalations, 3);
    assert.equal(fetchCalls.length, 3);

    unsub();
  });

  it("caches /chat/conversations and unparameterized /chat/conversations/:id under SLOW while keeping paginated queries uncached, supporting force bypass, and invalidating on streamChat", async () => {
    let version = 1;
    globalThis.fetch = async (url, init) => {
      const urlStr = String(url);
      const method = init?.method ?? "GET";
      fetchCalls.push({ url: urlStr, method });
      if (urlStr.endsWith("/chat/stream") && method === "POST") {
        const body = JSON.parse(init?.body ?? "{}");
        if (body.message === "abort-me") {
          return {
            ok: true,
            status: 200,
            statusText: "OK",
            body: new ReadableStream({
              start(controller) {
                const onAbort = () => {
                  try {
                    controller.error(new DOMException("Aborted", "AbortError"));
                  } catch {
                    /* ignore */
                  }
                };
                init?.signal?.addEventListener("abort", onAbort, { once: true });
              },
            }),
          };
        }
        const enc = new TextEncoder();
        return {
          ok: true,
          status: 200,
          statusText: "OK",
          body: new ReadableStream({
            start(controller) {
              controller.enqueue(
                enc.encode(
                  `data: ${JSON.stringify({ type: "done", conversation_id: 7 })}\n\n`,
                ),
              );
              controller.close();
            },
          }),
        };
      }
      return jsonResponse({
        id: 7,
        title: `t-${version}`,
        messages: [{ id: version, role: "assistant", content: `msg-${version}`, tools: [], created_at: "" }],
        conversations: [{ id: 7, title: `t-${version}`, updated_at: "2026-01-01T00:00:00Z" }],
      });
    };

    // 1. Both /chat/conversations and /chat/conversations/7 use SLOW cache (30s TTL)
    const first = await apiMod.api.conversation(7);
    assert.equal(first.title, "t-1");
    now += 10_000;
    const second = await apiMod.api.conversation(7);
    assert.equal(second.title, "t-1");
    await apiMod.api.conversations();
    await apiMod.api.conversations();
    assert.equal(
      fetchCalls.length,
      2,
      "both /chat/conversations and /chat/conversations/:id must reuse SLOW cache within TTL",
    );
    assert.ok(apiMod.peekApiCache("/chat/conversations"));
    assert.ok(apiMod.peekApiCache("/chat/conversations/7"));

    // 2. Paginated/parameterized thread reads stay uncached
    await apiMod.api.conversation(7, { beforeId: 50 });
    await apiMod.api.conversation(7, { beforeId: 50 });
    await apiMod.api.conversation(7, { limit: 10 });
    assert.equal(apiMod.peekApiCache("/chat/conversations/7?before_id=50"), undefined);
    assert.equal(apiMod.peekApiCache("/chat/conversations/7?limit=10"), undefined);
    assert.equal(fetchCalls.length, 5);

    // 3. { force: true } bypasses SLOW cache and updates the cached thread
    version = 2;
    const forced = await apiMod.api.conversation(7, { force: true });
    assert.equal(forced.title, "t-2");
    assert.equal(fetchCalls.length, 6);
    assert.equal(apiMod.peekApiCache("/chat/conversations/7")?.title, "t-2");

    // 4. streamChat done invalidates both /chat/conversations and /chat/conversations/7 before onEvent(done)
    let threadCacheOnDone = "not-checked";
    let listCacheOnDone = "not-checked";
    await apiMod.streamChat("hi", 7, (ev) => {
      if (ev.type === "done") {
        threadCacheOnDone = apiMod.peekApiCache("/chat/conversations/7");
        listCacheOnDone = apiMod.peekApiCache("/chat/conversations");
      }
    });
    assert.equal(threadCacheOnDone, undefined, "streamChat done must invalidate /chat/conversations/:id");
    assert.equal(listCacheOnDone, undefined, "streamChat done must invalidate /chat/conversations");

    // 5. Re-seed cache, then abort streamChat: finally must invalidate both list and thread cache
    version = 3;
    await apiMod.api.conversations();
    await apiMod.api.conversation(7);
    assert.ok(apiMod.peekApiCache("/chat/conversations"));
    assert.ok(apiMod.peekApiCache("/chat/conversations/7"));

    const abortController = new AbortController();
    const streamPromise = apiMod.streamChat("abort-me", 7, () => {}, abortController.signal);
    await flushMicrotasks();
    abortController.abort();
    await streamPromise;

    assert.equal(
      apiMod.peekApiCache("/chat/conversations/7"),
      undefined,
      "aborted streamChat must invalidate /chat/conversations/:id",
    );
    assert.equal(
      apiMod.peekApiCache("/chat/conversations"),
      undefined,
      "aborted streamChat must invalidate /chat/conversations",
    );
  });

  it("bypasses cache and updates cached value when { force: true } is passed", async () => {
    let version = 0;
    globalThis.fetch = async (url, init) => {
      version += 1;
      fetchCalls.push({ url, method: init?.method ?? "GET" });
      return jsonResponse({ requests: [{ id: String(version), title: `Movie ${version}` }] });
    };

    const initial = await apiMod.api.myRequests();
    assert.equal(initial.requests[0].title, "Movie 1");
    assert.equal(fetchCalls.length, 1);

    // Normal call within TTL hits cache
    const cached = await apiMod.api.myRequests();
    assert.equal(cached.requests[0].title, "Movie 1");
    assert.equal(fetchCalls.length, 1);

    // Force call (e.g. pull-to-refresh) bypasses cache and updates it
    const forced = await apiMod.api.myRequests({ force: true });
    assert.equal(forced.requests[0].title, "Movie 2");
    assert.equal(fetchCalls.length, 2);
    assert.equal(apiMod.peekApiCache("/requests/me")?.requests[0].title, "Movie 2");
  });

  it("coalesces concurrent { force: true } GET calls into one fetch and resolves both with the same payload", async () => {
    let resolveFetch;
    globalThis.fetch = (url, init) => {
      fetchCalls.push({ url, method: init?.method ?? "GET" });
      return new Promise((resolve) => {
        resolveFetch = resolve;
      });
    };

    const overviewPayload = {
      open_escalations: 3,
      unresolved_escalations: 3,
      pending_approvals: 2,
      stuck_downloads: 1,
      active_streams: 2,
      services: {},
      disks: [],
      arr_health: { radarr: [], sonarr: [] },
    };

    const p1 = apiMod.api.adminOverview({ force: true });
    const p2 = apiMod.api.adminOverview({ force: true });
    assert.equal(fetchCalls.length, 1, "concurrent forced GETs must share one fetch");

    resolveFetch(jsonResponse(overviewPayload));
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.deepEqual(r1, overviewPayload);
    assert.deepEqual(r2, overviewPayload);
    assert.deepEqual(apiMod.peekApiCache("/admin/overview"), overviewPayload);
  });

  it("starts a new fetch when { force: true } is called during a non-forced GET or background SWR revalidation", async () => {
    const resolvers = [];
    globalThis.fetch = (url, init) => {
      fetchCalls.push({ url, method: init?.method ?? "GET" });
      return new Promise((resolve) => {
        resolvers.push(resolve);
      });
    };

    const makeOverview = (open) => ({
      open_escalations: open,
      unresolved_escalations: open,
      pending_approvals: 0,
      stuck_downloads: 0,
      active_streams: 0,
      services: {},
      disks: [],
      arr_health: { radarr: [], sonarr: [] },
    });

    // 1. Seed cache then advance into stale window so a non-forced call triggers background revalidation
    const seedPromise = apiMod.api.adminOverview();
    assert.equal(fetchCalls.length, 1);
    resolvers[0](jsonResponse(makeOverview(1)));
    await seedPromise;

    now += 10_000; // > 4s TTL, < 120s staleMs
    const staleHit = await apiMod.api.adminOverview();
    assert.equal(staleHit.open_escalations, 1);
    assert.equal(fetchCalls.length, 2, "stale hit starts non-forced background revalidation");

    // 2. Calling force: true while non-forced revalidation is in flight must start a new HTTP request
    const forcedPromise = apiMod.api.adminOverview({ force: true });
    assert.equal(fetchCalls.length, 3, "forced GET must not coalesce onto non-forced revalidation");

    resolvers[2](jsonResponse(makeOverview(3)));
    const forcedResult = await forcedPromise;
    assert.equal(forcedResult.open_escalations, 3);

    // Resolving the superseded non-forced revalidation must not overwrite the newer forced cache entry
    resolvers[1](jsonResponse(makeOverview(2)));
    await flushMicrotasks();
    assert.equal(apiMod.peekApiCache("/admin/overview")?.open_escalations, 3);
  });

  it("starts a new fetch when { force: true } is called after invalidateApiCache or clearApiCache", async () => {
    const resolvers = [];
    globalThis.fetch = (url, init) => {
      fetchCalls.push({ url, method: init?.method ?? "GET" });
      return new Promise((resolve) => {
        resolvers.push(resolve);
      });
    };

    const makeOverview = (open) => ({
      open_escalations: open,
      unresolved_escalations: open,
      pending_approvals: 0,
      stuck_downloads: 0,
      active_streams: 0,
      services: {},
      disks: [],
      arr_health: { radarr: [], sonarr: [] },
    });

    // After invalidateApiCache: forced GET starts a fresh HTTP request
    const p1 = apiMod.api.adminOverview({ force: true });
    assert.equal(fetchCalls.length, 1);
    apiMod.invalidateApiCache(["/admin/overview"]);
    const p2 = apiMod.api.adminOverview({ force: true });
    assert.equal(fetchCalls.length, 2, "forced GET after invalidateApiCache must start a new fetch");

    resolvers[1](jsonResponse(makeOverview(2)));
    resolvers[0](jsonResponse(makeOverview(1)));
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.open_escalations, 1);
    assert.equal(r2.open_escalations, 2);
    assert.equal(apiMod.peekApiCache("/admin/overview")?.open_escalations, 2);

    // After clearApiCache (epoch bump): forced GET starts a fresh HTTP request
    const p3 = apiMod.api.adminOverview({ force: true });
    assert.equal(fetchCalls.length, 3);
    apiMod.clearApiCache();
    const p4 = apiMod.api.adminOverview({ force: true });
    assert.equal(fetchCalls.length, 4, "forced GET after clearApiCache must start a new fetch");

    resolvers[3](jsonResponse(makeOverview(4)));
    resolvers[2](jsonResponse(makeOverview(3)));
    await Promise.all([p3, p4]);
    assert.equal(apiMod.peekApiCache("/admin/overview")?.open_escalations, 4);
  });

  it("invalidates affected GET keys on POST/PATCH/DELETE mutations and never caches mutations or auth claim", async () => {
    let escalationVersion = 0;
    globalThis.fetch = async (url, init) => {
      const method = (init?.method ?? "GET").toUpperCase();
      fetchCalls.push({ url, method });
      if (url.endsWith("/admin/escalations") && method === "GET") {
        escalationVersion += 1;
        return jsonResponse({ escalations: [{ id: 1, status: escalationVersion === 1 ? "open" : "resolved" }] });
      }
      if (url.endsWith("/admin/overview") && method === "GET") {
        return jsonResponse({
          open_escalations: escalationVersion === 1 ? 1 : 0,
          unresolved_escalations: 0,
          pending_approvals: 0,
          stuck_downloads: 0,
          active_streams: 0,
          services: {},
          disks: [],
          arr_health: { radarr: [], sonarr: [] },
        });
      }
      if (url.endsWith("/admin/escalations/1") && method === "PATCH") {
        return jsonResponse({ status: "resolved" });
      }
      if (url.endsWith("/auth/claim") && method === "POST") {
        return jsonResponse({ pending: true }, 202);
      }
      return jsonResponse({ ok: true });
    };

    await apiMod.api.escalations();
    await apiMod.api.adminOverview();
    assert.ok(apiMod.peekApiCache("/admin/escalations"));
    assert.ok(apiMod.peekApiCache("/admin/overview"));

    // PATCH mutation invalidates both /admin/escalations and /admin/overview
    await apiMod.api.updateEscalation(1, "resolved");
    assert.equal(apiMod.peekApiCache("/admin/escalations"), undefined);
    assert.equal(apiMod.peekApiCache("/admin/overview"), undefined);

    // Next GET fetches fresh data from server
    const refreshed = await apiMod.api.escalations();
    assert.equal(refreshed.escalations[0].status, "resolved");

    // Auth claim is never cached
    const claimRes = await apiMod.api.claimLogin();
    assert.equal(claimRes, apiMod.PIN_PENDING);
    assert.equal(apiMod.peekApiCache("/auth/claim"), undefined);
  });

  it("invalidates /status/escalations/mine, /admin/escalations, and /admin/overview on api.submitEscalation and preserves cache on failure", async () => {
    let myEscalationsVersion = 0;
    let adminEscalationsVersion = 0;
    let shouldFailSubmit = true;

    globalThis.fetch = async (url, init) => {
      const method = (init?.method ?? "GET").toUpperCase();
      fetchCalls.push({ url, method });
      if (url.endsWith("/status/escalations/mine") && method === "GET") {
        myEscalationsVersion += 1;
        return jsonResponse({
          escalations:
            myEscalationsVersion === 1
              ? []
              : [{ id: 42, summary: "Buffering on 4K", status: "open" }],
        });
      }
      if (url.endsWith("/admin/escalations") && method === "GET") {
        adminEscalationsVersion += 1;
        return jsonResponse({
          escalations:
            adminEscalationsVersion === 1
              ? []
              : [{ id: 42, summary: "Buffering on 4K", status: "open" }],
        });
      }
      if (url.endsWith("/admin/overview") && method === "GET") {
        return jsonResponse({
          open_escalations: adminEscalationsVersion <= 1 ? 0 : 1,
          unresolved_escalations: adminEscalationsVersion <= 1 ? 0 : 1,
          pending_approvals: 0,
          stuck_downloads: 0,
          active_streams: 0,
          services: {},
          disks: [],
          arr_health: { radarr: [], sonarr: [] },
        });
      }
      if (url.endsWith("/chat/escalate") && method === "POST") {
        if (shouldFailSubmit) {
          return jsonResponse({ detail: "Temporary failure" }, 500);
        }
        return jsonResponse({ ok: true, message: "Sent", conversation_id: 7 });
      }
      return jsonResponse({ ok: true });
    };

    // Prime all three escalation caches
    const initialMine = await apiMod.api.myEscalations();
    assert.equal(initialMine.escalations.length, 0);
    await apiMod.api.escalations();
    await apiMod.api.adminOverview();
    assert.ok(apiMod.peekApiCache("/status/escalations/mine"));
    assert.ok(apiMod.peekApiCache("/admin/escalations"));
    assert.ok(apiMod.peekApiCache("/admin/overview"));

    // Failed submitEscalation must leave cached views intact
    await assert.rejects(
      () => apiMod.api.submitEscalation("Buffering on 4K", 7),
      apiMod.ApiError,
    );
    assert.ok(
      apiMod.peekApiCache("/status/escalations/mine"),
      "failed /chat/escalate must not invalidate /status/escalations/mine",
    );
    assert.ok(
      apiMod.peekApiCache("/admin/escalations"),
      "failed /chat/escalate must not invalidate /admin/escalations",
    );
    assert.ok(
      apiMod.peekApiCache("/admin/overview"),
      "failed /chat/escalate must not invalidate /admin/overview",
    );

    // Successful submitEscalation must immediately invalidate all cached escalation views
    shouldFailSubmit = false;
    const submitRes = await apiMod.api.submitEscalation("Buffering on 4K", 7);
    assert.equal(submitRes.ok, true);
    assert.equal(apiMod.peekApiCache("/status/escalations/mine"), undefined);
    assert.equal(apiMod.peekApiCache("/admin/escalations"), undefined);
    assert.equal(apiMod.peekApiCache("/admin/overview"), undefined);

    // Subsequent GETs immediately fetch fresh server state instead of waiting out the 30s SLOW TTL
    const refreshedMine = await apiMod.api.myEscalations();
    assert.equal(refreshedMine.escalations.length, 1);
    assert.equal(refreshedMine.escalations[0].id, 42);
    const refreshedAdmin = await apiMod.api.escalations();
    assert.equal(refreshedAdmin.escalations.length, 1);
    assert.equal(refreshedAdmin.escalations[0].id, 42);
  });

  it("clears all cached GET responses on logout and on 401 responses", async () => {
    globalThis.fetch = async (url, init) => {
      const method = (init?.method ?? "GET").toUpperCase();
      fetchCalls.push({ url, method });
      if (url.endsWith("/requests/me")) {
        return jsonResponse({ requests: [{ id: "1", title: "Private Request" }] });
      }
      if (url.endsWith("/subtitles/unseen")) {
        return jsonResponse({ unseen: 3 });
      }
      if (url.endsWith("/auth/logout")) {
        return jsonResponse({ status: "ok" });
      }
      if (url.endsWith("/status/me")) {
        return jsonResponse({ detail: "Unauthorized" }, 401);
      }
      return jsonResponse({ ok: true });
    };

    await apiMod.api.myRequests();
    await apiMod.api.unseenSubtitles();
    assert.ok(apiMod.peekApiCache("/requests/me"));
    assert.ok(apiMod.peekApiCache("/subtitles/unseen"));

    // Logout clears all cached entries
    await apiMod.api.logout();
    assert.equal(apiMod.peekApiCache("/requests/me"), undefined);
    assert.equal(apiMod.peekApiCache("/subtitles/unseen"), undefined);

    // Repopulate then trigger 401
    await apiMod.api.myRequests();
    assert.ok(apiMod.peekApiCache("/requests/me"));
    await assert.rejects(() => apiMod.api.myStatus(), apiMod.ApiError);
    assert.equal(apiMod.peekApiCache("/requests/me"), undefined);
  });

  it("enforces bounded LRU cache capacity", () => {
    for (let i = 0; i < apiMod.MAX_CACHE_ENTRIES + 15; i++) {
      apiMod.setApiCache(`/guides/item-${i}?locale=en`, { id: i });
    }
    // Oldest entries should be evicted, newest retained
    assert.equal(apiMod.peekApiCache("/guides/item-0?locale=en"), undefined);
    assert.equal(apiMod.peekApiCache("/guides/item-14?locale=en"), undefined);
    assert.deepEqual(
      apiMod.peekApiCache(`/guides/item-${apiMod.MAX_CACHE_ENTRIES + 14}?locale=en`),
      { id: apiMod.MAX_CACHE_ENTRIES + 14 },
    );
  });

  it("revalidate: 'await' returns fresh hits from cache, awaits network in stale window, preserves stale cache on failure, and coalesces in-flight calls", async () => {
    let callNum = 0;
    const pendingResolvers = [];
    globalThis.fetch = (url, init) => {
      callNum += 1;
      fetchCalls.push({ url, method: init?.method ?? "GET" });
      return new Promise((resolve, reject) => {
        pendingResolvers.push({ resolve, reject, callNum });
      });
    };

    // 1. Cold fetch (t = 0)
    const p1 = apiMod.api.myStatus({ revalidate: "await" });
    assert.equal(fetchCalls.length, 1);
    pendingResolvers.shift().resolve(jsonResponse({ available: true, sessions: [{ session_key: "s1" }] }));
    const r1 = await p1;
    assert.equal(r1.sessions[0].session_key, "s1");

    // 2. Fresh window (t = 2s < 4s TTL): returns cached data with zero network calls
    now += 2_000;
    const rFresh = await apiMod.api.myStatus({ revalidate: "await" });
    assert.equal(rFresh.sessions[0].session_key, "s1");
    assert.equal(fetchCalls.length, 1, "fresh cache hit with revalidate: 'await' must not call fetch");

    // 3. Stale window (t = 12s: > 4s TTL, < 120s staleMs): awaits network and coalesces concurrent callers
    now += 10_000;
    let resolvedAwait = false;
    const pStaleA = apiMod.api.myStatus({ revalidate: "await" }).then((res) => {
      resolvedAwait = true;
      return res;
    });
    const pStaleB = apiMod.api.myStatus({ revalidate: "await" });
    await flushMicrotasks();
    assert.equal(resolvedAwait, false, "revalidate: 'await' must wait for network in stale window");
    assert.equal(fetchCalls.length, 2, "concurrent stale revalidate: 'await' calls must coalesce into one fetch");
    // Stale cache entry remains visible to peekApiCache while revalidating
    assert.equal(apiMod.peekApiCache("/status/me")?.sessions[0].session_key, "s1");

    pendingResolvers.shift().resolve(jsonResponse({ available: true, sessions: [{ session_key: "s2" }] }));
    const [rStaleA, rStaleB] = await Promise.all([pStaleA, pStaleB]);
    assert.equal(rStaleA.sessions[0].session_key, "s2", "tick N must receive tick N payload");
    assert.equal(rStaleB.sessions[0].session_key, "s2");
    assert.equal(apiMod.peekApiCache("/status/me")?.sessions[0].session_key, "s2");

    // 4. Failed stale revalidation preserves the stale cache entry for peekApiCache
    now += 10_000;
    const pFail = apiMod.api.myStatus({ revalidate: "await" });
    pendingResolvers.shift().resolve(jsonResponse({ detail: "upstream error" }, 502));
    await assert.rejects(() => pFail, apiMod.ApiError);
    assert.equal(
      apiMod.peekApiCache("/status/me")?.sessions[0].session_key,
      "s2",
      "stale cache entry must remain intact when revalidate: 'await' fails",
    );
  });

  it("api.integrations supports revalidate: 'await' without force=true or ?force=true query param", async () => {
    let version = 0;
    globalThis.fetch = async (url, init) => {
      version += 1;
      fetchCalls.push({ url, method: init?.method ?? "GET" });
      return jsonResponse({ plex: { configured: true, reachable: true, detail: `v${version}` } });
    };

    // Cold fetch (t = 0)
    const r1 = await apiMod.api.integrations(false, { revalidate: "await" });
    assert.equal(r1.plex.detail, "v1");
    assert.equal(fetchCalls.length, 1);
    assert.ok(fetchCalls[0].url.endsWith("/status/integrations"), "must not append ?force=true");

    // Fresh window (t = 2s < 4s LIVE TTL)
    now += 2_000;
    const r2 = await apiMod.api.integrations(false, { revalidate: "await" });
    assert.equal(r2.plex.detail, "v1");
    assert.equal(fetchCalls.length, 1);

    // Stale window (t = 10s: > 4s LIVE TTL, < 120s staleMs)
    now += 8_000;
    const r3 = await apiMod.api.integrations(false, { revalidate: "await" });
    assert.equal(r3.plex.detail, "v2", "stale integrations poll must return fresh v2 payload");
    assert.equal(fetchCalls.length, 2);
    assert.ok(
      fetchCalls[1].url.endsWith("/status/integrations") && !fetchCalls[1].url.includes("force=true"),
      "background polling must never append ?force=true",
    );
  });

  it("caches parameterized GET paths within TTL, revalidates in background when stale, and refetches after stale expiry", async () => {
    let version = 0;
    globalThis.fetch = async (url, init) => {
      version += 1;
      fetchCalls.push({ url, method: init?.method ?? "GET" });
      return jsonResponse({
        requests: [{ id: String(version), title: `Page v${version}` }],
        has_more: true,
      });
    };

    const observedUpdates = [];
    const unsub = apiMod.subscribeApiCache("/requests/me?limit=100", (data) => {
      observedUpdates.push(data?.requests?.[0]?.title);
    });

    // 3 calls within 4s LIVE TTL must execute only 1 network fetch
    const first = await apiMod.api.myRequests({ limit: 100 });
    assert.equal(first.requests[0].title, "Page v1");
    assert.equal(fetchCalls.length, 1);
    assert.equal(apiMod.peekApiCache("/requests/me?limit=100")?.requests[0].title, "Page v1");

    now += 1_000;
    const second = await apiMod.api.myRequests({ limit: 100 });
    assert.equal(second.requests[0].title, "Page v1");

    now += 2_000;
    const third = await apiMod.api.myRequests({ limit: 100 });
    assert.equal(third.requests[0].title, "Page v1");
    assert.equal(fetchCalls.length, 1, "3 calls within 4s TTL must execute 1 fetch");

    // Stale hit (t = 13s: > 4s TTL, < 120s staleMs): returns cached data immediately + 1 background revalidation
    now += 10_000;
    const stale = await apiMod.api.myRequests({ limit: 100 });
    assert.equal(stale.requests[0].title, "Page v1", "stale hit must return cached data immediately");
    await flushMicrotasks();
    assert.equal(fetchCalls.length, 2, "stale hit must trigger 1 background revalidation");
    assert.equal(apiMod.peekApiCache("/requests/me?limit=100")?.requests[0].title, "Page v2");
    assert.deepEqual(observedUpdates, ["Page v1", "Page v2"]);

    // Expired beyond 120s staleMs: peek returns undefined and next call fetches synchronously
    now += 130_000;
    assert.equal(apiMod.peekApiCache("/requests/me?limit=100"), undefined);
    const expired = await apiMod.api.myRequests({ limit: 100 });
    assert.equal(expired.requests[0].title, "Page v3");
    assert.equal(fetchCalls.length, 3);

    unsub();
  });

  it("isolates distinct query-string cache keys without cross-contamination", async () => {
    globalThis.fetch = async (url, init) => {
      fetchCalls.push({ url, method: init?.method ?? "GET" });
      if (url.includes("offset=200")) {
        return jsonResponse({ requests: [{ id: "chunk-2", title: "Older Page" }] });
      }
      return jsonResponse({ requests: [{ id: "chunk-1", title: "First Page" }] });
    };

    const page1 = await apiMod.api.myRequests({ limit: 100 });
    const page2a = await apiMod.api.myRequests({ limit: 200, offset: 200 });
    now += 500;
    const page2b = await apiMod.api.myRequests({ limit: 200, offset: 200 });

    assert.equal(page1.requests[0].title, "First Page");
    assert.equal(page2a.requests[0].title, "Older Page");
    assert.equal(page2b.requests[0].title, "Older Page");
    assert.equal(
      fetchCalls.filter((c) => c.url.includes("offset=200")).length,
      1,
      "2 chunk calls within 1s must execute 1 fetch",
    );
    assert.equal(fetchCalls.length, 2);
    assert.equal(apiMod.peekApiCache("/requests/me?limit=100")?.requests[0].title, "First Page");
    assert.equal(
      apiMod.peekApiCache("/requests/me?limit=200&offset=200")?.requests[0].title,
      "Older Page",
    );
  });

  it("invalidates base and all query-parameterized /requests/me entries on request mutations", async () => {
    let version = 0;
    globalThis.fetch = async (url, init) => {
      const method = (init?.method ?? "GET").toUpperCase();
      fetchCalls.push({ url, method });
      if (method === "GET") {
        version += 1;
        return jsonResponse({ requests: [{ id: String(version), title: `Req v${version}` }] });
      }
      return jsonResponse({ ok: true, rating_key: "rk-1" });
    };

    await apiMod.api.myRequests();
    await apiMod.api.myRequests({ limit: 100 });
    await apiMod.api.myRequests({ limit: 200, offset: 200 });
    assert.ok(apiMod.peekApiCache("/requests/me"));
    assert.ok(apiMod.peekApiCache("/requests/me?limit=100"));
    assert.ok(apiMod.peekApiCache("/requests/me?limit=200&offset=200"));

    // /requests/create clears base and all parameterized entries
    await apiMod.api.createRequest({ rating_key: "rk-1", title: "Dune", media_type: "movie" });
    assert.equal(apiMod.peekApiCache("/requests/me"), undefined);
    assert.equal(apiMod.peekApiCache("/requests/me?limit=100"), undefined);
    assert.equal(apiMod.peekApiCache("/requests/me?limit=200&offset=200"), undefined);

    // Repopulate and verify /requests/watchlist/remove clears all parameterized entries too
    const refreshed = await apiMod.api.myRequests({ limit: 100 });
    assert.equal(refreshed.requests[0].title, "Req v4");
    await apiMod.api.myRequests({ limit: 200, offset: 200 });
    assert.ok(apiMod.peekApiCache("/requests/me?limit=100"));
    assert.ok(apiMod.peekApiCache("/requests/me?limit=200&offset=200"));

    await apiMod.api.removeWatchlistItem("rk-1", "Dune");
    assert.equal(apiMod.peekApiCache("/requests/me?limit=100"), undefined);
    assert.equal(apiMod.peekApiCache("/requests/me?limit=200&offset=200"), undefined);
  });

  it("excludes force=true query URLs, /auth/ paths, and unlisted parameterized paths from caching", async () => {
    let probeCount = 0;
    globalThis.fetch = async (url, init) => {
      probeCount += 1;
      fetchCalls.push({ url, method: init?.method ?? "GET" });
      return jsonResponse({ plex: { configured: true, reachable: true, detail: `probe-${probeCount}` } });
    };

    // Seed plain /status/integrations cache
    const initial = await apiMod.api.integrations(false);
    assert.equal(initial.plex.detail, "probe-1");
    assert.equal(apiMod.peekApiCache("/status/integrations")?.plex.detail, "probe-1");

    // Forced re-probe invalidates stale entries, seeds plain /status/integrations when healthy,
    // and must NOT cache the ?force=true URL key itself.
    const forced = await apiMod.api.integrations(true);
    assert.equal(forced.plex.detail, "probe-2");
    assert.equal(apiMod.peekApiCache("/status/integrations")?.plex.detail, "probe-2");
    assert.equal(apiMod.peekApiCache("/status/integrations?force=true"), undefined);

    // Direct setApiCache on force=true, /auth/, and unlisted parameterized paths must be ignored
    apiMod.setApiCache("/status/integrations?force=true", { plex: { detail: "bad" } });
    apiMod.setApiCache("/requests/me?limit=100&force=true", { requests: [] });
    apiMod.setApiCache("/auth/me?next=/requests", { username: "alice" });
    apiMod.setApiCache("/chat/conversations/7?limit=10", { id: 7, messages: [] });
    assert.equal(apiMod.peekApiCache("/status/integrations?force=true"), undefined);
    assert.equal(apiMod.peekApiCache("/requests/me?limit=100&force=true"), undefined);
    assert.equal(apiMod.peekApiCache("/auth/me?next=/requests"), undefined);
    assert.equal(apiMod.peekApiCache("/chat/conversations/7?limit=10"), undefined);
  });

  it("api.integrations(true) invalidates /admin/overview, seeds healthy /status/integrations, and /admin/overview evicts stale /status/integrations when degraded", async () => {
    let overviewCalls = 0;
    globalThis.fetch = async (url, init) => {
      fetchCalls.push({ url, method: init?.method ?? "GET" });
      if (url.endsWith("/admin/overview")) {
        overviewCalls += 1;
        return jsonResponse({
          open_escalations: 0,
          unresolved_escalations: 0,
          pending_approvals: 0,
          stuck_downloads: 0,
          active_streams: 0,
          services: { plex: { configured: true, reachable: overviewCalls > 1 } },
          disks: [],
          arr_health: { radarr: [], sonarr: [] },
        });
      }
      if (url.includes("/status/integrations")) {
        return jsonResponse({
          plex: { configured: true, reachable: true, detail: url.includes("force=true") ? "forced" : "initial" },
        });
      }
      return jsonResponse({});
    };

    // Seed /status/integrations with healthy data, then fetch overview with degraded services
    await apiMod.api.integrations(false);
    assert.equal(apiMod.peekApiCache("/status/integrations")?.plex.detail, "initial");
    const initialOverview = await apiMod.api.adminOverview();
    assert.equal(initialOverview.services.plex.reachable, false);
    assert.equal(
      apiMod.peekApiCache("/status/integrations"),
      undefined,
      "degraded overview.services must evict stale /status/integrations cache",
    );
    assert.equal(
      apiMod.peekApiCache("/admin/overview"),
      undefined,
      "degraded overview.services must not cache /admin/overview",
    );

    // Subsequent healthy adminOverview() caches /admin/overview and cross-populates /status/integrations
    const freshOverview = await apiMod.api.adminOverview();
    assert.equal(freshOverview.services.plex.reachable, true);
    assert.equal(overviewCalls, 2);
    assert.ok(apiMod.peekApiCache("/admin/overview"));
    assert.equal(apiMod.peekApiCache("/status/integrations")?.plex.reachable, true);

    // Forced integration re-probe must invalidate cached /admin/overview and seed /status/integrations with fresh healthy probe
    await apiMod.api.integrations(true);
    assert.equal(
      apiMod.peekApiCache("/status/integrations")?.plex.detail,
      "forced",
      "healthy api.integrations(true) must seed /status/integrations cache",
    );
    assert.equal(
      apiMod.peekApiCache("/admin/overview"),
      undefined,
      "api.integrations(true) must invalidate /admin/overview",
    );

    // Subsequent adminOverview() hits the network even within the LIVE TTL window
    const afterForcedOverview = await apiMod.api.adminOverview();
    assert.equal(afterForcedOverview.services.plex.reachable, true);
    assert.equal(overviewCalls, 3);
    assert.equal(apiMod.peekApiCache("/status/integrations")?.plex.reachable, true);
  });

  it("cross-populates /status/integrations from healthy /admin/overview and evicts stale cache for degraded overview or forced probe", async () => {
    let overviewServices = {
      plex: {
        configured: true,
        reachable: true,
        maintenance: false,
        detail: "ov-healthy",
        circuit_breaker: { state: "closed", failures: 0, threshold: 3, retry_after_seconds: 0 },
      },
    };
    let forcedPayload = {
      plex: {
        configured: true,
        reachable: false,
        maintenance: false,
        detail: "forced-down",
        circuit_breaker: { state: "open", failures: 3, threshold: 3, retry_after_seconds: 25 },
      },
    };

    globalThis.fetch = async (url, init) => {
      fetchCalls.push({ url, method: init?.method ?? "GET" });
      if (url.endsWith("/admin/overview")) {
        return jsonResponse({
          open_escalations: 0,
          unresolved_escalations: 0,
          pending_approvals: 0,
          stuck_downloads: 0,
          active_streams: 0,
          services: overviewServices,
          disks: [],
          arr_health: { radarr: [], sonarr: [] },
        });
      }
      if (url.includes("/status/integrations")) {
        return jsonResponse(forcedPayload);
      }
      return jsonResponse({});
    };

    // 1. Healthy /admin/overview seeds /status/integrations so a subsequent api.integrations(false) uses cache
    await apiMod.api.adminOverview();
    assert.equal(apiMod.peekApiCache("/status/integrations")?.plex.detail, "ov-healthy");
    const callsAfterOverview = fetchCalls.length;
    const reused = await apiMod.api.integrations(false);
    assert.equal(reused.plex.detail, "ov-healthy");
    assert.equal(
      fetchCalls.length,
      callsAfterOverview,
      "api.integrations(false) within LIVE TTL must reuse /admin/overview cross-populated cache",
    );

    // 2. Degraded /admin/overview (e.g. open circuit breaker) evicts stale /status/integrations
    now += 5_000;
    overviewServices = {
      plex: {
        configured: true,
        reachable: true,
        maintenance: false,
        detail: "ov-breaker-open",
        circuit_breaker: { state: "open", failures: 3, threshold: 3, retry_after_seconds: 20 },
      },
    };
    await apiMod.api.adminOverview({ force: true });
    assert.equal(
      apiMod.peekApiCache("/status/integrations"),
      undefined,
      "degraded overview.services must clear stale /status/integrations cache",
    );

    // 3. Degraded api.integrations(true) must not seed /status/integrations
    const forcedDegraded = await apiMod.api.integrations(true);
    assert.equal(forcedDegraded.plex.detail, "forced-down");
    assert.equal(
      apiMod.peekApiCache("/status/integrations"),
      undefined,
      "degraded api.integrations(true) must not cache /status/integrations",
    );
  });

  it("IntegrationsTab handleForceRefreshIntegrations patches overview.services without a serial overview reload", () => {
    const __dirname = path.dirname(fileURLToPath(import.meta.url));
    const integrationsSource = fs.readFileSync(
      path.resolve(__dirname, "../src/pages/admin/IntegrationsTab.tsx"),
      "utf8",
    );
    const adminSource = fs.readFileSync(
      path.resolve(__dirname, "../src/pages/Admin.tsx"),
      "utf8",
    );
    const handlerMatch = integrationsSource.match(
      /const handleForceRefreshIntegrations = async \(\) => \{([\s\S]*?)^\s*\};/m,
    );
    assert.ok(handlerMatch, "handleForceRefreshIntegrations must exist in IntegrationsTab.tsx");
    assert.match(
      handlerMatch[1],
      /await api\.integrations\(true,\s*\{\s*signal:\s*controller\.signal\s*\}\)/,
      "handleForceRefreshIntegrations must call api.integrations(true, { signal })",
    );
    assert.match(
      handlerMatch[1],
      /onSetIntegrations\(fresh\)/,
      "handleForceRefreshIntegrations must apply fresh diagnostics via onSetIntegrations",
    );
    assert.match(
      handlerMatch[1],
      /onMarkLoaded\(\)/,
      "handleForceRefreshIntegrations must mark integrations loaded",
    );
    assert.doesNotMatch(
      handlerMatch[1],
      /onReloadOverview/,
      "handleForceRefreshIntegrations must not chain a serial onReloadOverview request",
    );
    assert.match(
      adminSource,
      /const handleSetIntegrations = useCallback[\s\S]*?setOverview\(\(prev\) => \(prev \? \{ \.\.\.prev, services: next \} : prev\)\)/,
      "Admin.tsx handleSetIntegrations must patch overview.services in-place",
    );
    assert.match(
      adminSource,
      /<IntegrationsTab[\s\S]*?onSetIntegrations=\{handleSetIntegrations\}/,
      "Admin.tsx must pass handleSetIntegrations to IntegrationsTab",
    );
    assert.match(
      adminSource,
      /const handleReloadOverview = useCallback\(\s*\(force = false\) => \{\s*void loadSummary\(force\);/,
      "Admin.tsx handleReloadOverview must forward force flag to loadSummary(force)",
    );
  });

  it("invalidates shared and service-scoped caches on setIntegrationMaintenance, resetIntegrationBreaker, and testIntegration without clearing static caches", async () => {
    globalThis.fetch = async (url, init) => {
      const method = (init?.method ?? "GET").toUpperCase();
      fetchCalls.push({ url, method });
      return jsonResponse({
        ok: true,
        service: "plex",
        maintenance: false,
        previous_state: "open",
        status: { configured: true, reachable: true, maintenance: false },
      });
    };

    const seedAllCaches = () => {
      apiMod.setApiCache("/status/integrations", { plex: { configured: true, reachable: true } });
      apiMod.setApiCache("/admin/attention", { open_escalations: 1, pending_approvals: 2 });
      apiMod.setApiCache("/admin/overview", { open_escalations: 0 });
      apiMod.setApiCache("/admin/shared-mutations", { mutations: [{ id: 1 }] });
      apiMod.setApiCache("/status", { available: true });
      apiMod.setApiCache("/status/me", { available: true, sessions: [] });
      apiMod.setApiCache("/status/downloads", { downloads: [] });
      apiMod.setApiCache("/status/playback-checkup", { issue: null });
      apiMod.setApiCache("/admin/sessions", { available: true, sessions: [] });
      apiMod.setApiCache("/admin/downloads", { downloads: [] });
      apiMod.setApiCache("/admin/approvals", { configured: true, approvals: [] });
      apiMod.setApiCache("/admin/quotas", { configured: true, users: [] });
      apiMod.setApiCache("/admin/plex/libraries", {
        libraries: [{ id: 1, title: "Movies" }],
        email_configured: true,
      });
      apiMod.setApiCache("/requests/me", { requests: [] });
      apiMod.setApiCache("/requests/me?limit=100", { requests: [] });
      apiMod.setApiCache("/requests/leaving-soon", { configured: true, items: [] });
      apiMod.setApiCache("/requests/upcoming", { items: [] });
      apiMod.setApiCache("/subtitles/me", { requests: [] });
      apiMod.setApiCache("/subtitles/recent", { items: [] });
      apiMod.setApiCache("/subtitles/unseen", { unseen: 2 });
      apiMod.setApiCache("/config", { app_name: "MorpiceHub" });
      apiMod.setApiCache("/push/key", { public_key: "pk" });
      apiMod.setApiCache("/guides/plex?locale=en", { slug: "plex" });
    };

    const assertStaticUntouched = (label) => {
      assert.ok(apiMod.peekApiCache("/config"), `${label}: /config must stay cached`);
      assert.ok(apiMod.peekApiCache("/push/key"), `${label}: /push/key must stay cached`);
      assert.ok(
        apiMod.peekApiCache("/guides/plex?locale=en"),
        `${label}: /guides must stay cached`,
      );
    };

    const cases = [
      {
        label: "setIntegrationMaintenance(plex)",
        run: () => apiMod.api.setIntegrationMaintenance("plex", false),
        cleared: [
          "/status/integrations",
          "/admin/overview",
          "/admin/shared-mutations",
          "/status",
          "/admin/plex/libraries",
          "/requests/me",
          "/requests/me?limit=100",
          "/requests/upcoming",
          "/requests/leaving-soon",
        ],
        retained: [
          "/admin/attention",
          "/admin/sessions",
          "/admin/downloads",
          "/admin/approvals",
          "/admin/quotas",
          "/subtitles/me",
          "/subtitles/unseen",
        ],
      },
      {
        label: "resetIntegrationBreaker(radarr)",
        run: () => apiMod.api.resetIntegrationBreaker("radarr"),
        cleared: [
          "/status/integrations",
          "/admin/overview",
          "/admin/shared-mutations",
          "/status",
          "/admin/downloads",
          "/status/downloads",
          "/requests/me",
          "/requests/me?limit=100",
          "/requests/upcoming",
        ],
        retained: [
          "/admin/attention",
          "/admin/plex/libraries",
          "/admin/sessions",
          "/admin/approvals",
          "/admin/quotas",
          "/subtitles/me",
          "/requests/leaving-soon",
        ],
      },
      {
        label: "testIntegration(pulsarr)",
        run: () => apiMod.api.testIntegration("pulsarr"),
        cleared: [
          "/status/integrations",
          "/admin/attention",
          "/admin/overview",
          "/admin/shared-mutations",
          "/status",
          "/admin/approvals",
          "/admin/quotas",
          "/requests/me",
          "/requests/me?limit=100",
        ],
        retained: [
          "/admin/plex/libraries",
          "/admin/downloads",
          "/admin/sessions",
          "/subtitles/me",
          "/requests/leaving-soon",
        ],
      },
      {
        label: "resetIntegrationBreaker(tautulli)",
        run: () => apiMod.api.resetIntegrationBreaker("tautulli"),
        cleared: [
          "/status/integrations",
          "/admin/overview",
          "/admin/shared-mutations",
          "/status",
          "/admin/sessions",
          "/status/me",
          "/status/playback-checkup",
          "/subtitles/recent",
        ],
        retained: [
          "/admin/attention",
          "/admin/plex/libraries",
          "/admin/downloads",
          "/admin/approvals",
          "/admin/quotas",
          "/subtitles/me",
        ],
      },
      {
        label: "setIntegrationMaintenance(omnisub)",
        run: () => apiMod.api.setIntegrationMaintenance("omnisub", true),
        cleared: [
          "/status/integrations",
          "/admin/overview",
          "/admin/shared-mutations",
          "/status",
          "/subtitles/me",
          "/subtitles/recent",
          "/subtitles/unseen",
        ],
        retained: [
          "/admin/attention",
          "/admin/plex/libraries",
          "/admin/downloads",
          "/admin/sessions",
          "/admin/approvals",
          "/requests/me",
        ],
      },
      {
        label: "testIntegration(qbittorrent)",
        run: () => apiMod.api.testIntegration("qbittorrent"),
        cleared: [
          "/status/integrations",
          "/admin/overview",
          "/admin/shared-mutations",
          "/status",
          "/admin/downloads",
          "/status/downloads",
          "/requests/me",
          "/requests/me?limit=100",
        ],
        retained: [
          "/admin/attention",
          "/admin/plex/libraries",
          "/admin/sessions",
          "/admin/approvals",
          "/subtitles/me",
        ],
      },
      {
        label: "setIntegrationMaintenance(maintainerr)",
        run: () => apiMod.api.setIntegrationMaintenance("maintainerr", false),
        cleared: [
          "/status/integrations",
          "/admin/overview",
          "/admin/shared-mutations",
          "/status",
          "/requests/leaving-soon",
        ],
        retained: [
          "/admin/attention",
          "/admin/plex/libraries",
          "/admin/downloads",
          "/admin/sessions",
          "/admin/approvals",
          "/subtitles/me",
        ],
      },
      {
        label: "unknown integration fallback",
        run: () => apiMod.api.testIntegration("future-service"),
        cleared: [
          "/status/integrations",
          "/admin/attention",
          "/admin/overview",
          "/admin/shared-mutations",
          "/status",
          "/admin/plex/libraries",
          "/admin/downloads",
          "/admin/sessions",
          "/admin/approvals",
          "/admin/quotas",
          "/subtitles/me",
          "/requests/leaving-soon",
        ],
        retained: [],
      },
    ];

    for (const tc of cases) {
      seedAllCaches();
      await tc.run();
      for (const key of tc.cleared) {
        assert.equal(
          apiMod.peekApiCache(key),
          undefined,
          `${tc.label} must invalidate ${key}`,
        );
      }
      for (const key of tc.retained) {
        assert.notEqual(
          apiMod.peekApiCache(key),
          undefined,
          `${tc.label} must not clear unrelated ${key}`,
        );
      }
      assertStaticUntouched(tc.label);
    }
  });

  it("invalidates affected admin caches on rescueLeavingSoon and cancelRequest without clearing unrelated or static caches", async () => {
    const seedCaches = () => {
      apiMod.setApiCache("/requests/me", { requests: [] });
      apiMod.setApiCache("/requests/me?limit=100", { requests: [] });
      apiMod.setApiCache("/requests/leaving-soon", { configured: true, items: [] });
      apiMod.setApiCache("/status/downloads", { downloads: [] });
      apiMod.setApiCache("/admin/downloads", { downloads: [] });
      apiMod.setApiCache("/admin/requests", { requests: [] });
      apiMod.setApiCache("/admin/approvals", { configured: true, approvals: [] });
      apiMod.setApiCache("/admin/quotas", { configured: true, users: [] });
      apiMod.setApiCache("/admin/attention", { open_escalations: 1, pending_approvals: 2 });
      apiMod.setApiCache("/admin/overview", { open_escalations: 0 });
      apiMod.setApiCache("/admin/shared-mutations", { mutations: [{ id: 1 }] });
      apiMod.setApiCache("/admin/sessions", { available: true, sessions: [] });
      apiMod.setApiCache("/subtitles/me", { requests: [] });
      apiMod.setApiCache("/config", { app_name: "MorpiceHub" });
      apiMod.setApiCache("/push/key", { public_key: "pk" });
      apiMod.setApiCache("/guides/plex?locale=en", { slug: "plex" });
    };

    const assertStaticUntouched = (label) => {
      assert.ok(apiMod.peekApiCache("/config"), `${label}: /config must stay cached`);
      assert.ok(apiMod.peekApiCache("/push/key"), `${label}: /push/key must stay cached`);
      assert.ok(
        apiMod.peekApiCache("/guides/plex?locale=en"),
        `${label}: /guides must stay cached`,
      );
    };

    globalThis.fetch = async (url, init) => {
      const method = (init?.method ?? "GET").toUpperCase();
      fetchCalls.push({ url, method });
      return jsonResponse({
        ok: true,
        status: "cancelled",
        media_server_id: "ms-1",
        collection_id: 7,
      });
    };

    const cases = [
      {
        label: "rescueLeavingSoon",
        run: () =>
          apiMod.api.rescueLeavingSoon({
            media_server_id: "ms-1",
            collection_id: 7,
            title: "Dune",
          }),
        cleared: [
          "/requests/leaving-soon",
          "/requests/me",
          "/requests/me?limit=100",
          "/admin/shared-mutations",
        ],
        retained: [
          "/status/downloads",
          "/admin/downloads",
          "/admin/requests",
          "/admin/approvals",
          "/admin/quotas",
          "/admin/attention",
          "/admin/overview",
          "/admin/sessions",
          "/subtitles/me",
        ],
      },
      {
        label: "cancelRequest",
        run: () => apiMod.api.cancelRequest(42),
        cleared: [
          "/requests/me",
          "/requests/me?limit=100",
          "/status/downloads",
          "/admin/downloads",
          "/admin/requests",
          "/admin/approvals",
          "/admin/quotas",
          "/admin/attention",
          "/admin/overview",
        ],
        retained: [
          "/requests/leaving-soon",
          "/admin/shared-mutations",
          "/admin/sessions",
          "/subtitles/me",
        ],
      },
    ];

    for (const tc of cases) {
      seedCaches();
      await tc.run();
      for (const key of tc.cleared) {
        assert.equal(
          apiMod.peekApiCache(key),
          undefined,
          `${tc.label} must invalidate ${key}`,
        );
      }
      for (const key of tc.retained) {
        assert.notEqual(
          apiMod.peekApiCache(key),
          undefined,
          `${tc.label} must not clear unrelated ${key}`,
        );
      }
      assertStaticUntouched(tc.label);
    }

    // Failed mutations must leave existing admin caches intact.
    globalThis.fetch = async () => jsonResponse({ detail: "upstream failure" }, 502);
    seedCaches();
    await assert.rejects(() =>
      apiMod.api.rescueLeavingSoon({ media_server_id: "ms-1", collection_id: 7 }),
    );
    assert.ok(apiMod.peekApiCache("/admin/shared-mutations"));
    assert.ok(apiMod.peekApiCache("/requests/leaving-soon"));

    await assert.rejects(() => apiMod.api.cancelRequest(42));
    assert.ok(apiMod.peekApiCache("/admin/approvals"));
    assert.ok(apiMod.peekApiCache("/admin/quotas"));
    assert.ok(apiMod.peekApiCache("/admin/attention"));
  });

  it("detaches pre-mutation in-flight GETs during integration mutations so stale responses cannot overwrite fresh state", async () => {
    const resolvers = {};
    let mutationCallCount = 0;
    globalThis.fetch = (url, init) => {
      const method = (init?.method ?? "GET").toUpperCase();
      fetchCalls.push({ url, method });
      if (url.endsWith("/admin/integrations/plex") && method === "PATCH") {
        return Promise.resolve(
          jsonResponse({
            ok: true,
            service: "plex",
            maintenance: false,
            status: { configured: true, reachable: true, maintenance: false },
          }),
        );
      }
      if (url.endsWith("/admin/shared-mutations") && method === "GET") {
        mutationCallCount += 1;
        const callId = mutationCallCount;
        return new Promise((resolve) => {
          resolvers[`mutations_${callId}`] = resolve;
        });
      }
      return Promise.resolve(jsonResponse({ ok: true }));
    };

    // Start pre-mutation GET for /admin/shared-mutations
    const staleInFlight = apiMod.api.adminSharedMutations();
    assert.equal(mutationCallCount, 1);

    // Toggle Plex maintenance while the GET is still in flight
    await apiMod.api.setIntegrationMaintenance("plex", false);

    // Post-mutation GET must start a fresh network request instead of coalescing onto the stale one
    const freshInFlight = apiMod.api.adminSharedMutations();
    assert.equal(
      mutationCallCount,
      2,
      "post-mutation GET must not coalesce onto detached pre-mutation in-flight request",
    );

    // Resolve fresh response first, then resolve stale response later
    resolvers.mutations_2(jsonResponse({ mutations: [{ id: 99, kind: "integration_maintenance" }] }));
    const freshRes = await freshInFlight;
    assert.equal(freshRes.mutations[0].id, 99);

    resolvers.mutations_1(jsonResponse({ mutations: [{ id: 1, kind: "old" }] }));
    await staleInFlight;
    await flushMicrotasks();

    assert.equal(
      apiMod.peekApiCache("/admin/shared-mutations")?.mutations[0].id,
      99,
      "detached pre-mutation GET must not overwrite fresh cache entry",
    );
  });

  it("does not cache HTTP 200 /admin/plex/libraries responses containing libraries_error and caches healthy responses", async () => {
    let plexRecovered = false;
    globalThis.fetch = async (url, init) => {
      fetchCalls.push({ url, method: init?.method ?? "GET" });
      if (url.endsWith("/admin/plex/libraries")) {
        if (!plexRecovered) {
          return jsonResponse({
            libraries: [],
            email_configured: true,
            libraries_error: {
              error_code: "service_in_maintenance",
              detail: "Plex is in maintenance mode",
            },
          });
        }
        return jsonResponse({
          libraries: [
            { id: 1, title: "Movies", type: "movie", default_selected: true },
            { id: 2, title: "TV Shows", type: "show", default_selected: true },
          ],
          email_configured: true,
        });
      }
      return jsonResponse({ ok: true });
    };

    // 1. Degraded HTTP 200 payload is returned to caller with email_configured intact, but NOT cached
    const degraded = await apiMod.api.plexLibraries();
    assert.equal(degraded.email_configured, true);
    assert.equal(degraded.libraries.length, 0);
    assert.equal(degraded.libraries_error?.error_code, "service_in_maintenance");
    assert.equal(
      apiMod.peekApiCache("/admin/plex/libraries"),
      undefined,
      "degraded /admin/plex/libraries payload with libraries_error must not be cached",
    );

    // 2. After Plex recovers, subsequent non-forced call fetches live libraries immediately
    plexRecovered = true;
    const healthy = await apiMod.api.plexLibraries();
    assert.equal(healthy.libraries.length, 2);
    assert.equal(healthy.libraries_error, undefined);
    assert.equal(fetchCalls.length, 2, "subsequent call after degraded response must hit network");
    assert.equal(
      apiMod.peekApiCache("/admin/plex/libraries")?.libraries.length,
      2,
      "healthy /admin/plex/libraries response must be cached under STATIC",
    );

    // 3. Subsequent healthy read within STATIC TTL uses cache with zero network call
    now += 60_000;
    const cachedHealthy = await apiMod.api.plexLibraries();
    assert.equal(cachedHealthy.libraries.length, 2);
    assert.equal(fetchCalls.length, 2, "healthy STATIC cache hit must not trigger network call");

    // 4. Forced fetch that encounters a new libraries_error evicts the stale healthy entry
    plexRecovered = false;
    const degradedAgain = await apiMod.api.plexLibraries({ force: true });
    assert.equal(degradedAgain.libraries_error?.error_code, "service_in_maintenance");
    assert.equal(
      apiMod.peekApiCache("/admin/plex/libraries"),
      undefined,
      "degraded response on forced fetch must evict prior cached entry",
    );

    // 5. Direct setApiCache with libraries_error is also ignored
    apiMod.setApiCache("/admin/plex/libraries", {
      libraries: [],
      email_configured: true,
      libraries_error: { error_code: "plex_libraries_failed", detail: "boom" },
    });
    assert.equal(apiMod.peekApiCache("/admin/plex/libraries"), undefined);
  });

  it("does not cache HTTP 200 responses with non-empty degraded maps on 60s/30s routes and evicts stale entries on revalidation", async () => {
    let leavingSoonRecovered = false;
    let quotasRecovered = false;
    let checkupRecovered = false;
    let subtitlesRecovered = false;

    globalThis.fetch = async (url, init) => {
      fetchCalls.push({ url, method: init?.method ?? "GET" });
      if (url.endsWith("/requests/leaving-soon")) {
        if (!leavingSoonRecovered) {
          return jsonResponse({
            configured: true,
            items: [],
            degraded: { maintainerr: "upstream timeout" },
            maintenance: [],
          });
        }
        return jsonResponse({
          configured: true,
          items: [{ media_server_id: "101", title: "Dune", collection_id: 1 }],
          degraded: {},
          maintenance: [],
        });
      }
      if (url.endsWith("/admin/quotas")) {
        if (!quotasRecovered) {
          return jsonResponse({
            configured: true,
            users: [{ user_id: 1, username: "alice", quota: null }],
            degraded: { pulsarr: "connection refused" },
          });
        }
        return jsonResponse({
          configured: true,
          users: [{ user_id: 1, username: "alice", quota: { any_exceeded: false } }],
          degraded: {},
        });
      }
      if (url.endsWith("/status/playback-checkup")) {
        if (!checkupRecovered) {
          return jsonResponse({
            issue: null,
            degraded: { tautulli: "503 Service Unavailable" },
            maintenance: [],
          });
        }
        return jsonResponse({
          issue: { kind: "recurring_transcode", count: 3 },
          degraded: {},
          maintenance: [],
        });
      }
      if (url.endsWith("/subtitles/recent")) {
        if (!subtitlesRecovered) {
          return jsonResponse({
            items: [],
            degraded: { tautulli: "timeout" },
            maintenance: [],
          });
        }
        return jsonResponse({
          items: [{ key: "m1", title: "Arrival", media_type: "movie" }],
          degraded: {},
          maintenance: [],
        });
      }
      return jsonResponse({ ok: true });
    };

    // 1. 60s route (/requests/leaving-soon): degraded resolves to caller but is NOT cached
    const degradedLeaving = await apiMod.api.leavingSoon();
    assert.deepEqual(degradedLeaving.items, []);
    assert.equal(degradedLeaving.degraded?.maintainerr, "upstream timeout");
    assert.equal(
      apiMod.peekApiCache("/requests/leaving-soon"),
      undefined,
      "degraded /requests/leaving-soon response must not be cached",
    );

    // 2. Subsequent non-forced GET after recovery hits network immediately and caches healthy response
    leavingSoonRecovered = true;
    const healthyLeaving = await apiMod.api.leavingSoon();
    assert.equal(healthyLeaving.items.length, 1);
    assert.equal(fetchCalls.length, 2, "follow-up after degraded response must hit network");
    assert.equal(
      apiMod.peekApiCache("/requests/leaving-soon")?.items.length,
      1,
      "healthy response with empty degraded: {} must be cached",
    );

    // 3. Healthy read within 60s TTL uses cache with zero network calls
    now += 30_000;
    const cachedLeaving = await apiMod.api.leavingSoon();
    assert.equal(cachedLeaving.items.length, 1);
    assert.equal(fetchCalls.length, 2, "healthy 60s cache hit must not trigger network call");

    // 4. Stale SWR background revalidation returning degraded payload evicts cached entry
    leavingSoonRecovered = false;
    now += 35_000; // 65s elapsed (> 60s ttlMs, < 300s staleMs)
    const staleHit = await apiMod.api.leavingSoon();
    assert.equal(staleHit.items.length, 1, "SWR returns stale data immediately while revalidating");
    await flushMicrotasks();
    assert.equal(fetchCalls.length, 3, "SWR revalidation must hit network");
    assert.equal(
      apiMod.peekApiCache("/requests/leaving-soon"),
      undefined,
      "degraded response during SWR revalidation must evict stale cache entry",
    );

    // 5. 30s route (/admin/quotas): degraded bypasses cache, healthy caches, forced degraded evicts
    const degradedQuotas = await apiMod.api.adminQuotas();
    assert.equal(degradedQuotas.degraded?.pulsarr, "connection refused");
    assert.equal(apiMod.peekApiCache("/admin/quotas"), undefined);

    quotasRecovered = true;
    const healthyQuotas = await apiMod.api.adminQuotas();
    assert.equal(healthyQuotas.users[0].quota?.any_exceeded, false);
    assert.ok(apiMod.peekApiCache("/admin/quotas"));

    quotasRecovered = false;
    await apiMod.api.adminQuotas({ force: true });
    assert.equal(
      apiMod.peekApiCache("/admin/quotas"),
      undefined,
      "forced degraded /admin/quotas fetch must evict prior cached entry",
    );

    // 6. Other 60s routes (/status/playback-checkup and /subtitles/recent)
    const degradedCheckup = await apiMod.api.playbackCheckup();
    assert.equal(degradedCheckup.issue, null);
    assert.equal(apiMod.peekApiCache("/status/playback-checkup"), undefined);
    checkupRecovered = true;
    await apiMod.api.playbackCheckup();
    assert.equal(apiMod.peekApiCache("/status/playback-checkup")?.issue?.count, 3);

    const degradedSubtitles = await apiMod.api.recentSubtitles();
    assert.deepEqual(degradedSubtitles.items, []);
    assert.equal(apiMod.peekApiCache("/subtitles/recent"), undefined);
    subtitlesRecovered = true;
    await apiMod.api.recentSubtitles();
    assert.equal(apiMod.peekApiCache("/subtitles/recent")?.items.length, 1);

    // 7. Direct setApiCache with non-empty degraded map is ignored and evicts existing entry
    apiMod.setApiCache("/requests/upcoming", { recently_added: [], upcoming: [], degraded: {} });
    assert.ok(apiMod.peekApiCache("/requests/upcoming"));
    apiMod.setApiCache("/requests/upcoming", {
      recently_added: [],
      upcoming: [],
      degraded: { radarr: "502 Bad Gateway" },
    });
    assert.equal(apiMod.peekApiCache("/requests/upcoming"), undefined);
  });

  it("does not cache responses with non-empty arr_health.degraded on /admin/overview", async () => {
    let overviewArrRecovered = false;

    globalThis.fetch = async (url, init) => {
      fetchCalls.push({ url, method: init?.method ?? "GET" });
      if (url.endsWith("/admin/overview")) {
        return jsonResponse({
          open_escalations: 0,
          unresolved_escalations: 0,
          pending_approvals: 0,
          stuck_downloads: 0,
          active_streams: 1,
          services: {},
          disks: [],
          degraded: {},
          arr_health: {
            radarr: [],
            sonarr: [],
            degraded: overviewArrRecovered ? {} : { sonarr: "upstream 500" },
            status: { radarr: "healthy", sonarr: overviewArrRecovered ? "healthy" : "error" },
          },
        });
      }
      return jsonResponse({ ok: true });
    };

    // /admin/overview with arr_health.degraded populated bypasses cache
    const degradedOverview = await apiMod.api.adminOverview();
    assert.equal(degradedOverview.arr_health.degraded.sonarr, "upstream 500");
    assert.equal(apiMod.peekApiCache("/admin/overview"), undefined);

    // After recovery, /admin/overview caches normally
    overviewArrRecovered = true;
    await apiMod.api.adminOverview();
    assert.equal(fetchCalls.length, 2);
    assert.ok(apiMod.peekApiCache("/admin/overview"));

    // Forced fetch with arr_health.degraded evicts /admin/overview cache entry
    overviewArrRecovered = false;
    await apiMod.api.adminOverview({ force: true });
    assert.equal(apiMod.peekApiCache("/admin/overview"), undefined);
  });

  it("caches /admin/summary, syncs counts into /admin/attention, invalidates on mutations, and isolates it from /admin/overview arr_health failures", async () => {
    globalThis.fetch = async (url, init) => {
      const method = (init?.method ?? "GET").toUpperCase();
      fetchCalls.push({ url, method });
      if (url.endsWith("/admin/summary")) {
        return jsonResponse({
          open_escalations: 2,
          pending_approvals: 3,
          stuck_downloads: 1,
          active_streams: 4,
          degraded: {},
          maintenance: { radarr: true, sonarr: false },
        });
      }
      if (url.endsWith("/admin/overview")) {
        return jsonResponse({
          open_escalations: 2,
          unresolved_escalations: 2,
          pending_approvals: 3,
          stuck_downloads: 1,
          active_streams: 4,
          services: {},
          disks: [],
          degraded: {},
          arr_health: {
            radarr: [],
            sonarr: [],
            degraded: { sonarr: "upstream 500" },
            status: { radarr: "healthy", sonarr: "error" },
          },
        });
      }
      return jsonResponse({ ok: true });
    };

    const summary = await apiMod.api.adminSummary();
    assert.equal(summary.open_escalations, 2);
    assert.equal(summary.pending_approvals, 3);
    assert.ok(apiMod.peekApiCache("/admin/summary"), "/admin/summary must be cached");
    assert.deepEqual(apiMod.peekApiCache("/admin/attention"), {
      open_escalations: 2,
      pending_approvals: 3,
    });

    // An arr_health.degraded failure on /admin/overview must NOT evict or block /admin/summary
    await apiMod.api.adminOverview();
    assert.equal(apiMod.peekApiCache("/admin/overview"), undefined);
    assert.ok(
      apiMod.peekApiCache("/admin/summary"),
      "arr_health failure in /admin/overview must not evict /admin/summary cache",
    );

    // Maintenance toggle invalidates /admin/summary
    await apiMod.api.setIntegrationMaintenance("radarr", false);
    assert.equal(
      apiMod.peekApiCache("/admin/summary"),
      undefined,
      "setIntegrationMaintenance must invalidate /admin/summary",
    );

    // Re-seed /admin/summary and verify approval + escalation mutations invalidate it
    await apiMod.api.adminSummary();
    assert.ok(apiMod.peekApiCache("/admin/summary"));
    await apiMod.api.approvePulsarrRequest("req-1");
    assert.equal(
      apiMod.peekApiCache("/admin/summary"),
      undefined,
      "approvePulsarrRequest must invalidate /admin/summary",
    );

    await apiMod.api.adminSummary();
    assert.ok(apiMod.peekApiCache("/admin/summary"));
    await apiMod.api.updateEscalation(7, "resolved");
    assert.equal(
      apiMod.peekApiCache("/admin/summary"),
      undefined,
      "updateEscalation must invalidate /admin/summary",
    );

    // Forced integration re-probe invalidates /admin/summary as well
    await apiMod.api.adminSummary();
    assert.ok(apiMod.peekApiCache("/admin/summary"));
    await apiMod.api.integrations(true);
    assert.equal(
      apiMod.peekApiCache("/admin/summary"),
      undefined,
      "api.integrations(true) must invalidate /admin/summary",
    );
  });

  it("bypasses cache for transient available: false but retains cache for maintenance: true and telemetry_state: unconfigured", async () => {
    let myStatusMode = "error";
    let downloadsMode = "error";

    globalThis.fetch = async (url, init) => {
      fetchCalls.push({ url, method: init?.method ?? "GET" });
      if (url.endsWith("/status/me")) {
        if (myStatusMode === "error") {
          return jsonResponse({ available: false, telemetry_state: "error", sessions: [] });
        }
        if (myStatusMode === "maintenance") {
          return jsonResponse({
            available: false,
            telemetry_state: "maintenance",
            maintenance: true,
            sessions: [],
          });
        }
        if (myStatusMode === "unconfigured") {
          return jsonResponse({
            available: false,
            telemetry_state: "unconfigured",
            sessions: [],
          });
        }
        return jsonResponse({ available: true, sessions: [{ session_id: "s1" }] });
      }
      if (url.endsWith("/status/downloads")) {
        if (downloadsMode === "error") {
          return jsonResponse({
            available: false,
            reason: "The download services are not responding",
            downloads: [],
          });
        }
        if (downloadsMode === "maintenance") {
          return jsonResponse({
            available: false,
            maintenance: true,
            reason: "Download services are in maintenance mode",
            downloads: [],
          });
        }
        return jsonResponse({ available: true, downloads: [] });
      }
      return jsonResponse({ ok: true });
    };

    // 1. /status/me: transient available: false bypasses cache; maintenance: true caches
    const myStatusErr = await apiMod.api.myStatus();
    assert.equal(myStatusErr.available, false);
    assert.equal(apiMod.peekApiCache("/status/me"), undefined);

    myStatusMode = "maintenance";
    await apiMod.api.myStatus();
    assert.equal(apiMod.peekApiCache("/status/me")?.available, false);
    assert.equal(apiMod.peekApiCache("/status/me")?.maintenance, true);
    const callsBeforeMyMaintHit = fetchCalls.length;
    now += 1_000;
    await apiMod.api.myStatus();
    assert.equal(
      fetchCalls.length,
      callsBeforeMyMaintHit,
      "maintenance /status/me response must be served from cache within LIVE TTL",
    );

    // 2. Unconfigured /status/me (telemetry_state: "unconfigured") caches normally within LIVE TTL
    apiMod.clearApiCache();
    myStatusMode = "unconfigured";
    const myStatusUnconf = await apiMod.api.myStatus();
    assert.equal(myStatusUnconf.telemetry_state, "unconfigured");
    assert.equal(apiMod.peekApiCache("/status/me")?.telemetry_state, "unconfigured");
    const callsBeforeUnconfHit = fetchCalls.length;
    now += 1_000;
    await apiMod.api.myStatus();
    assert.equal(
      fetchCalls.length,
      callsBeforeUnconfHit,
      "unconfigured /status/me response must be served from cache within LIVE TTL",
    );

    // 3. Forced transient error evicts prior cached /status/me entry
    myStatusMode = "error";
    await apiMod.api.myStatus({ force: true });
    assert.equal(apiMod.peekApiCache("/status/me"), undefined);

    // 4. /status/downloads: transient available: false bypasses cache; maintenance: true caches
    const dlErr = await apiMod.api.downloads();
    assert.equal(dlErr.available, false);
    assert.equal(apiMod.peekApiCache("/status/downloads"), undefined);

    downloadsMode = "maintenance";
    await apiMod.api.downloads();
    assert.equal(apiMod.peekApiCache("/status/downloads")?.maintenance, true);
    const callsBeforeDlMaintHit = fetchCalls.length;
    now += 1_000;
    await apiMod.api.downloads();
    assert.equal(fetchCalls.length, callsBeforeDlMaintHit);

    // Transient error on forced fetch evicts prior /status/downloads cache entry
    downloadsMode = "error";
    await apiMod.api.downloads({ force: true });
    assert.equal(apiMod.peekApiCache("/status/downloads"), undefined);
  });

  it("assigns LIVE policy to /status/integrations and bypasses cache for degraded configured non-maintenance entries", async () => {
    let payload = {
      plex: {
        configured: true,
        reachable: false,
        maintenance: false,
        circuit_breaker: { state: "closed", failures: 1, threshold: 3, retry_after_seconds: 0 },
      },
    };
    globalThis.fetch = async (url, init) => {
      fetchCalls.push({ url, method: init?.method ?? "GET" });
      return jsonResponse(payload);
    };

    // 1. Configured, non-maintenance unreachable service bypasses cache
    const unreachableRes = await apiMod.api.integrations(false);
    assert.equal(unreachableRes.plex.reachable, false);
    assert.equal(
      apiMod.peekApiCache("/status/integrations"),
      undefined,
      "unreachable configured integration must not be cached",
    );

    // 2. Configured, non-maintenance open or half_open circuit breaker bypasses cache even if reachable flag were true
    payload = {
      radarr: {
        configured: true,
        reachable: true,
        maintenance: false,
        circuit_breaker: { state: "open", failures: 3, threshold: 3, retry_after_seconds: 25 },
      },
    };
    await apiMod.api.integrations(false);
    assert.equal(
      apiMod.peekApiCache("/status/integrations"),
      undefined,
      "open circuit breaker integration must not be cached",
    );

    payload = {
      radarr: {
        configured: true,
        reachable: true,
        maintenance: false,
        circuit_breaker: { state: "half_open", failures: 3, threshold: 3, retry_after_seconds: 0 },
      },
    };
    await apiMod.api.integrations(false);
    assert.equal(
      apiMod.peekApiCache("/status/integrations"),
      undefined,
      "half_open circuit breaker integration must not be cached",
    );

    // 3. Healthy + unconfigured + maintenance entries cache normally under LIVE TTL (4s fresh, 120s stale)
    payload = {
      plex: {
        configured: true,
        reachable: true,
        maintenance: false,
        circuit_breaker: { state: "closed", failures: 0, threshold: 3, retry_after_seconds: 0 },
      },
      sonarr: {
        configured: false,
        reachable: false,
      },
      radarr: {
        configured: true,
        reachable: false,
        maintenance: true,
        circuit_breaker: { state: "open", failures: 3, threshold: 3, retry_after_seconds: 15 },
      },
    };
    await apiMod.api.integrations(false);
    assert.ok(apiMod.peekApiCache("/status/integrations"), "healthy/unconfigured/maintenance map must cache");
    const callsAfterHealthy = fetchCalls.length;

    // Fresh hit within 4s LIVE TTL
    now += 3_000;
    await apiMod.api.integrations(false);
    assert.equal(fetchCalls.length, callsAfterHealthy, "fresh hit within 4s LIVE TTL must not refetch");

    // 4. Stale revalidation returning degraded integration evicts prior cache entry
    now += 2_000; // total 5s > 4s LIVE TTL
    payload = {
      plex: {
        configured: true,
        reachable: false,
        maintenance: false,
        circuit_breaker: { state: "open", failures: 3, threshold: 3, retry_after_seconds: 30 },
      },
    };
    await apiMod.api.integrations(false);
    await flushMicrotasks();
    assert.equal(fetchCalls.length, callsAfterHealthy + 1);
    assert.equal(
      apiMod.peekApiCache("/status/integrations"),
      undefined,
      "degraded background revalidation must evict stale /status/integrations cache",
    );
  });

  it("bypasses cache and evicts /status/integrations for degraded /admin/overview services while caching healthy or maintenance services", async () => {
    const makeOverview = (services) => ({
      open_escalations: 1,
      unresolved_escalations: 1,
      pending_approvals: 2,
      stuck_downloads: 0,
      active_streams: 1,
      services,
      disks: [],
      degraded: {},
      arr_health: {
        radarr: [],
        sonarr: [],
        degraded: {},
        status: { radarr: "healthy", sonarr: "healthy" },
      },
    });

    const healthyServices = {
      plex: {
        configured: true,
        reachable: true,
        maintenance: false,
        circuit_breaker: { state: "closed", failures: 0, threshold: 3, retry_after_seconds: 0 },
      },
      omnisub: {
        configured: true,
        reachable: true,
        maintenance: false,
        circuit_breaker: { state: "closed", failures: 0, threshold: 3, retry_after_seconds: 0 },
      },
      maintainerr: {
        configured: false,
        reachable: false,
      },
    };

    const maintenanceServices = {
      plex: {
        configured: true,
        reachable: true,
        maintenance: false,
        circuit_breaker: { state: "closed", failures: 0, threshold: 3, retry_after_seconds: 0 },
      },
      omnisub: {
        configured: true,
        reachable: false,
        maintenance: true,
        circuit_breaker: { state: "open", failures: 3, threshold: 3, retry_after_seconds: 20 },
      },
    };

    let currentOverview = makeOverview({
      plex: {
        configured: true,
        reachable: false,
        maintenance: false,
        circuit_breaker: { state: "closed", failures: 1, threshold: 3, retry_after_seconds: 0 },
      },
    });

    globalThis.fetch = async (url, init) => {
      fetchCalls.push({ url, method: init?.method ?? "GET" });
      if (url.endsWith("/admin/overview")) {
        return jsonResponse(currentOverview);
      }
      return jsonResponse({ ok: true });
    };

    // 1. Degraded /admin/overview with degraded: {} and unreachable plex bypasses cache
    await apiMod.api.adminOverview();
    assert.equal(
      apiMod.peekApiCache("/admin/overview"),
      undefined,
      "degraded /admin/overview services must not be cached",
    );
    assert.equal(
      apiMod.peekApiCache("/status/integrations"),
      undefined,
      "degraded /admin/overview services must not populate /status/integrations",
    );

    // 2. Healthy /admin/overview caches under LIVE TTL and cross-populates /status/integrations and /admin/summary
    currentOverview = makeOverview(healthyServices);
    await apiMod.api.adminOverview();
    assert.ok(apiMod.peekApiCache("/admin/overview"), "healthy /admin/overview must cache");
    assert.ok(
      apiMod.peekApiCache("/status/integrations"),
      "healthy /admin/overview must populate /status/integrations",
    );
    assert.ok(
      apiMod.peekApiCache("/admin/summary"),
      "healthy /admin/overview must cross-populate /admin/summary",
    );
    const callsAfterHealthy = fetchCalls.length;
    now += 2_000;
    await apiMod.api.adminOverview();
    assert.equal(
      fetchCalls.length,
      callsAfterHealthy,
      "healthy /admin/overview must serve from LIVE cache within 4s TTL",
    );

    // 3. Transitioning from healthy to degraded embedded services (e.g. omnisub open breaker) evicts both /admin/overview and /status/integrations, leaving /admin/summary intact
    currentOverview = makeOverview({
      ...healthyServices,
      omnisub: {
        configured: true,
        reachable: true,
        maintenance: false,
        circuit_breaker: { state: "open", failures: 3, threshold: 3, retry_after_seconds: 30 },
      },
    });
    await apiMod.api.adminOverview({ force: true });
    assert.equal(
      apiMod.peekApiCache("/admin/overview"),
      undefined,
      "degraded /admin/overview must evict prior /admin/overview cache",
    );
    assert.equal(
      apiMod.peekApiCache("/status/integrations"),
      undefined,
      "degraded /admin/overview services must evict prior /status/integrations cache",
    );
    assert.ok(
      apiMod.peekApiCache("/admin/summary"),
      "degraded /admin/overview services must not evict /admin/summary cache",
    );

    // 4. Maintenance-only /admin/overview services remain cached and populate /status/integrations
    currentOverview = makeOverview(maintenanceServices);
    await apiMod.api.adminOverview();
    assert.ok(
      apiMod.peekApiCache("/admin/overview"),
      "maintenance /admin/overview services must remain cached",
    );
    assert.equal(
      apiMod.peekApiCache("/status/integrations")?.omnisub?.maintenance,
      true,
      "maintenance /admin/overview services must populate /status/integrations",
    );

    // 5. setApiCache with degraded /admin/overview services also evicts both /admin/overview and /status/integrations
    apiMod.setApiCache(
      "/admin/overview",
      makeOverview({
        ...healthyServices,
        maintainerr: {
          configured: true,
          reachable: false,
          maintenance: false,
          circuit_breaker: { state: "closed", failures: 1, threshold: 3, retry_after_seconds: 0 },
        },
      }),
    );
    assert.equal(
      apiMod.peekApiCache("/admin/overview"),
      undefined,
      "setApiCache with degraded /admin/overview services must evict /admin/overview",
    );
    assert.equal(
      apiMod.peekApiCache("/status/integrations"),
      undefined,
      "setApiCache with degraded /admin/overview services must evict /status/integrations",
    );
  });

  it("bypasses and evicts SLOW cache for /admin/quotas maintenance while caching healthy quotas", async () => {
    let quotasPayload = {
      configured: true,
      maintenance: true,
      users: [],
      degraded: {},
    };

    globalThis.fetch = async (url, init) => {
      fetchCalls.push({ url, method: init?.method ?? "GET" });
      if (url.endsWith("/admin/quotas")) {
        return jsonResponse(quotasPayload);
      }
      return jsonResponse({ ok: true });
    };

    // 1. /admin/quotas with maintenance: true and degraded: {} bypasses SLOW cache
    const maintRes = await apiMod.api.adminQuotas();
    assert.equal(maintRes.maintenance, true);
    assert.equal(
      apiMod.peekApiCache("/admin/quotas"),
      undefined,
      "/admin/quotas maintenance response must not be cached",
    );
    const callsAfterFirstMaint = fetchCalls.length;
    now += 1_000;
    await apiMod.api.adminQuotas();
    assert.equal(
      fetchCalls.length,
      callsAfterFirstMaint + 1,
      "subsequent /admin/quotas call after maintenance response must refetch",
    );

    // 2. Healthy /admin/quotas caches normally under SLOW TTL (30s fresh)
    quotasPayload = {
      configured: true,
      maintenance: false,
      users: [{ username: "alice", plex_id: "1" }],
      degraded: {},
    };
    const healthyRes = await apiMod.api.adminQuotas();
    assert.equal(healthyRes.maintenance, false);
    assert.ok(apiMod.peekApiCache("/admin/quotas"), "healthy /admin/quotas must cache");
    const callsAfterHealthy = fetchCalls.length;
    now += 15_000;
    await apiMod.api.adminQuotas();
    assert.equal(
      fetchCalls.length,
      callsAfterHealthy,
      "healthy /admin/quotas must serve from SLOW cache within 30s TTL",
    );

    // 3. Forced or stale revalidation returning maintenance: true evicts prior cached /admin/quotas
    quotasPayload = {
      configured: true,
      maintenance: true,
      users: [],
      degraded: {},
    };
    await apiMod.api.adminQuotas({ force: true });
    assert.equal(
      apiMod.peekApiCache("/admin/quotas"),
      undefined,
      "maintenance /admin/quotas response must evict prior cached entry",
    );

    // 4. setApiCache with maintenance: true also evicts cached /admin/quotas
    quotasPayload = {
      configured: true,
      maintenance: false,
      users: [{ username: "alice", plex_id: "1" }],
      degraded: {},
    };
    await apiMod.api.adminQuotas();
    assert.ok(apiMod.peekApiCache("/admin/quotas"));
    apiMod.setApiCache("/admin/quotas", {
      configured: true,
      maintenance: true,
      users: [],
      degraded: {},
    });
    assert.equal(
      apiMod.peekApiCache("/admin/quotas"),
      undefined,
      "setApiCache with maintenance: true must evict /admin/quotas",
    );
  });

  it("Admin.tsx integration action handlers force-reload overview and clear stale pre-recovery tab errors", () => {
    const __dirname = path.dirname(fileURLToPath(import.meta.url));
    const adminSource = fs.readFileSync(
      path.resolve(__dirname, "../src/pages/Admin.tsx"),
      "utf8",
    );
    assert.match(
      adminSource,
      /const onIntegrationActionComplete = useCallback\([\s\S]*?setLibrariesError\(null\)[\s\S]*?loadSummary\(true\)/,
      "onIntegrationActionComplete must clear stale librariesError for Plex and call loadSummary(true)",
    );
    // The handlers live in the lazily loaded IntegrationsTab, which routes every
    // action through the page's onIntegrationActionComplete callback.
    assert.match(adminSource, /onIntegrationActionComplete=\{onIntegrationActionComplete\}/);
    const tabSource = fs.readFileSync(
      path.resolve(__dirname, "../src/pages/admin/IntegrationsTab.tsx"),
      "utf8",
    );
    for (const handlerName of [
      "handleTestIntegration",
      "handleToggleMaintenance",
      "handleResetBreaker",
    ]) {
      const match = tabSource.match(
        new RegExp(`const ${handlerName} = async \\([^)]*\\) => \\{([\\s\\S]*?)^  \\};`, "m"),
      );
      assert.ok(match, `${handlerName} must exist in IntegrationsTab.tsx`);
      assert.match(
        match[1],
        /completeIntegrationAction\(service\)/,
        `${handlerName} must call completeIntegrationAction(service)`,
      );
    }
    assert.match(tabSource, /onIntegrationActionComplete\(service\)/);
  });
});

describe("Layout badge hooks (useAdminAttentionCount & useUnseenSubtitles)", () => {
  let fetchCalls;
  let now;

  beforeEach(() => {
    apiMod.clearApiCache();
    fetchCalls = [];
    now = 1_700_000_000_000;
    Date.now = () => now;
    mockDocument.hidden = false;
    mockDocument.visibilityState = "visible";
  });

  after(() => {
    Date.now = REAL_DATE_NOW;
  });

  it("non-admin routes poll /admin/attention instead of /admin/overview while /admin updates propagate with zero extra calls", async () => {
    globalThis.fetch = async (url, init) => {
      fetchCalls.push({ url, method: init?.method ?? "GET" });
      if (url.endsWith("/admin/attention")) {
        return jsonResponse({
          open_escalations: 2,
          pending_approvals: 3,
        });
      }
      if (url.endsWith("/admin/overview")) {
        return jsonResponse({
          open_escalations: 1,
          unresolved_escalations: 1,
          pending_approvals: 1,
          stuck_downloads: 0,
          active_streams: 1,
          services: {},
          disks: [],
          arr_health: { radarr: [], sonarr: [] },
        });
      }
      return jsonResponse({});
    };

    // Mount Layout's admin badge hook on a non-admin route: must poll /admin/attention, never /admin/overview
    const hook = renderHook(
      ({ enabled, section }) => layoutMod.useAdminAttentionCount(enabled, section),
      { enabled: true, section: "requests" },
    );
    // The badge waits out its 1.5s startup delay before the first poll.
    await new Promise((resolve) => setTimeout(resolve, 1_600));
    await flushMicrotasks();

    assert.equal(
      fetchCalls.filter((c) => c.url.endsWith("/admin/attention")).length,
      1,
      "non-admin badge mount must poll /admin/attention",
    );
    assert.equal(
      fetchCalls.filter((c) => c.url.endsWith("/admin/overview")).length,
      0,
      "non-admin badge mount must never call /admin/overview",
    );
    assert.equal(hook.current, 5);

    // Entering /admin and loading /admin/overview updates the badge via cache sync with zero /admin/attention calls
    hook.rerender({ enabled: true, section: "admin" });
    await apiMod.api.adminOverview();
    await flushMicrotasks();

    assert.equal(
      fetchCalls.filter((c) => c.url.endsWith("/admin/overview")).length,
      1,
      "AdminPage should issue one /admin/overview request",
    );
    assert.equal(
      fetchCalls.filter((c) => c.url.endsWith("/admin/attention")).length,
      1,
      "overview update must propagate into badge without extra /admin/attention calls",
    );
    assert.equal(hook.current, 2);

    hook.unmount();
  });

  it("switching across four tabs in 15s triggers zero extra badge requests and pauses on /subtitles", async () => {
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
        return jsonResponse({ unseen: 4 });
      }
      if (url.endsWith("/admin/attention")) {
        return jsonResponse({
          open_escalations: 1,
          pending_approvals: 2,
        });
      }
      return jsonResponse({});
    };

    try {
      const subHook = renderHook(
        ({ signedIn, section }) => layoutMod.useUnseenSubtitles(signedIn, section),
        { signedIn: true, section: "" },
      );
      const adminHook = renderHook(({ enabled }) => layoutMod.useAdminAttentionCount(enabled), {
        enabled: true,
      });

      await flushMicrotasks();
      assert.equal(fetchCalls.length, 0, "badge hooks must defer initial poll past synchronous mount");

      // Fire initial startup delay timers
      for (const t of scheduled.filter((item) => !item.cleared && item.delay === 1_500)) {
        t.cleared = true;
        t.fn();
      }
      await flushMicrotasks();
      assert.equal(subHook.current, 4);
      assert.equal(adminHook.current, 3);
      assert.equal(fetchCalls.filter((c) => c.url.endsWith("/subtitles/unseen")).length, 1);
      assert.equal(fetchCalls.filter((c) => c.url.endsWith("/admin/attention")).length, 1);

      // Switch across 4 tabs within 15 seconds: requests -> subtitles -> status -> admin
      now += 3_000;
      subHook.rerender({ signedIn: true, section: "requests" });
      adminHook.rerender({ enabled: true });
      await flushMicrotasks();

      now += 3_000;
      subHook.rerender({ signedIn: true, section: "subtitles" });
      await flushMicrotasks();
      assert.equal(subHook.current, 0, "visiting /subtitles clears badge to 0");
      assert.deepEqual(
        apiMod.peekApiCache("/subtitles/unseen"),
        { unseen: 0 },
        "visiting /subtitles clears cached unseen count to 0",
      );

      now += 3_000;
      subHook.rerender({ signedIn: true, section: "status" });
      await flushMicrotasks();

      now += 3_000;
      subHook.rerender({ signedIn: true, section: "admin" });
      await flushMicrotasks();

      // Zero extra requests from Layout across all four tab switches
      assert.equal(
        fetchCalls.filter((c) => c.url.endsWith("/subtitles/unseen")).length,
        1,
        "zero extra /subtitles/unseen requests across tab switches",
      );
      assert.equal(
        fetchCalls.filter((c) => c.url.endsWith("/admin/attention")).length,
        1,
        "zero extra /admin/attention requests across tab switches",
      );

      subHook.unmount();
      adminHook.unmount();
    } finally {
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
    }
  });

  it("stays silent on /subtitles when mounted directly on /subtitles", async () => {
    globalThis.fetch = async (url, init) => {
      fetchCalls.push({ url, method: init?.method ?? "GET" });
      return jsonResponse({ unseen: 9 });
    };

    const subHook = renderHook(
      ({ signedIn, section }) => layoutMod.useUnseenSubtitles(signedIn, section),
      { signedIn: true, section: "subtitles" },
    );
    await flushMicrotasks();

    assert.equal(subHook.current, 0);
    assert.equal(
      fetchCalls.filter((c) => c.url.endsWith("/subtitles/unseen")).length,
      0,
      "must make zero /subtitles/unseen requests while on /subtitles",
    );

    subHook.unmount();
  });

  it("synchronizes Layout badges via cache subscription when overview updates elsewhere", async () => {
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

    let pending = 1;
    globalThis.fetch = async (url, init) => {
      fetchCalls.push({ url, method: init?.method ?? "GET" });
      if (url.endsWith("/admin/attention")) {
        return jsonResponse({
          open_escalations: 1,
          pending_approvals: pending,
        });
      }
      if (url.endsWith("/admin/overview")) {
        return jsonResponse({
          open_escalations: 1,
          unresolved_escalations: 1,
          pending_approvals: pending,
          stuck_downloads: 0,
          active_streams: 0,
          services: {},
          disks: [],
          arr_health: { radarr: [], sonarr: [] },
        });
      }
      return jsonResponse({ ok: true });
    };

    try {
      const adminHook = renderHook(({ enabled }) => layoutMod.useAdminAttentionCount(enabled), {
        enabled: true,
      });
      for (const t of scheduled.filter((item) => !item.cleared && item.delay === 1_500)) {
        t.cleared = true;
        t.fn();
      }
      await flushMicrotasks();
      assert.equal(adminHook.current, 2);

      // Simulate AdminPage approving a request and reloading overview
      pending = 0;
      await apiMod.api.approvePulsarrRequest("req-1");
      await apiMod.api.adminOverview();
      await flushMicrotasks();

      assert.equal(adminHook.current, 1, "badge updates immediately via cache subscription");
      adminHook.unmount();
    } finally {
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
    }
  });

  it("pauses useAdminAttentionCount polling on section === 'admin' without clearing badge and stays synced via cache", async () => {
    let openEscalations = 2;
    globalThis.fetch = async (url, init) => {
      fetchCalls.push({ url, method: init?.method ?? "GET" });
      return jsonResponse({
        open_escalations: openEscalations,
        unresolved_escalations: openEscalations,
        pending_approvals: 1,
        stuck_downloads: 0,
        active_streams: 0,
        services: {},
        disks: [],
        arr_health: { radarr: [], sonarr: [] },
      });
    };

    // Pre-seed cache so we also verify entering /admin does NOT clear badge to 0
    apiMod.setApiCache("/admin/attention", {
      open_escalations: 2,
      pending_approvals: 1,
    });

    const adminHook = renderHook(
      ({ enabled, section }) => layoutMod.useAdminAttentionCount(enabled, section),
      { enabled: true, section: "admin" },
    );
    await flushMicrotasks();

    assert.equal(adminHook.current, 3, "entering /admin must preserve cached attention count");
    assert.equal(
      fetchCalls.filter((c) => c.url.endsWith("/admin/attention")).length,
      0,
      "useAdminAttentionCount must trigger zero /admin/attention fetches while on /admin",
    );
    assert.equal(
      fetchCalls.filter((c) => c.url.endsWith("/admin/overview")).length,
      0,
      "useAdminAttentionCount must trigger zero /admin/overview fetches while on /admin",
    );

    // Admin.tsx fetching api.adminOverview() still updates the badge via cache sync
    openEscalations = 0;
    await apiMod.api.adminOverview({ force: true });
    await flushMicrotasks();

    assert.equal(adminHook.current, 1, "badge must update immediately from Admin.tsx cache writes");
    assert.equal(
      fetchCalls.filter((c) => c.url.endsWith("/admin/overview")).length,
      1,
      "only the explicit Admin.tsx fetch should have hit the network",
    );
    assert.equal(
      fetchCalls.filter((c) => c.url.endsWith("/admin/attention")).length,
      0,
      "Admin.tsx overview fetch must not trigger extra /admin/attention calls",
    );

    adminHook.unmount();
  });

  it("badge polling hooks reflect fresh tick N payloads with at most one render per stale-window poll tick", async () => {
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

    let unseenVal = 1;
    let openEscalations = 2;
    globalThis.fetch = async (url, init) => {
      fetchCalls.push({ url, method: init?.method ?? "GET" });
      if (url.endsWith("/subtitles/unseen")) {
        return jsonResponse({ unseen: unseenVal });
      }
      if (url.endsWith("/admin/attention")) {
        return jsonResponse({
          open_escalations: openEscalations,
          pending_approvals: 0,
        });
      }
      return jsonResponse({});
    };

    try {
      const subHook = renderHook(
        ({ signedIn, section }) => layoutMod.useUnseenSubtitles(signedIn, section),
        { signedIn: true, section: "requests" },
      );
      const adminHook = renderHook(({ enabled }) => layoutMod.useAdminAttentionCount(enabled), {
        enabled: true,
      });

      for (const t of scheduled.filter((item) => !item.cleared && item.delay === 1_500)) {
        t.cleared = true;
        t.fn();
      }
      await flushMicrotasks();
      assert.equal(subHook.current, 1);
      assert.equal(adminHook.current, 2);

      const subRendersBefore = subHook.renderCount;
      const adminRendersBefore = adminHook.renderCount;

      // Advance 60s into stale window for both (/subtitles/unseen SLOW 30s/180s, /admin/attention LIVE 4s/120s)
      now += 60_000;
      unseenVal = 4;
      openEscalations = 5;

      // Fire the scheduled 60s poll timers
      const activePollTimers = scheduled.filter((t) => !t.cleared && t.delay === 60_000);
      assert.equal(activePollTimers.length, 2, "both badge hooks should have a 60s timer scheduled");
      for (const t of activePollTimers) {
        t.cleared = true;
        t.fn();
      }
      await flushMicrotasks();

      assert.equal(subHook.current, 4, "useUnseenSubtitles must show fresh tick N count");
      assert.equal(adminHook.current, 5, "useAdminAttentionCount must show fresh tick N count");
      assert.equal(
        subHook.renderCount - subRendersBefore,
        1,
        "useUnseenSubtitles must perform at most 1 render per poll tick",
      );
      assert.equal(
        adminHook.renderCount - adminRendersBefore,
        1,
        "useAdminAttentionCount must perform at most 1 render per poll tick",
      );

      subHook.unmount();
      adminHook.unmount();
    } finally {
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
    }
  });

  it("pauses useAdminAttentionCount polling on /admin, updates from cache writes, and resumes off /admin", async () => {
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

    let openEscalations = 2;
    let pendingApprovals = 3;
    globalThis.fetch = async (url, init) => {
      fetchCalls.push({ url, method: init?.method ?? "GET" });
      if (url.endsWith("/admin/attention")) {
        return jsonResponse({
          open_escalations: openEscalations,
          pending_approvals: pendingApprovals,
        });
      }
      return jsonResponse({});
    };

    try {
      const adminHook = renderHook(
        ({ enabled, section }) => layoutMod.useAdminAttentionCount(enabled, section),
        { enabled: true, section: "admin" },
      );
      await flushMicrotasks();

      assert.equal(
        fetchCalls.filter((c) => c.url.endsWith("/admin/attention")).length,
        0,
        "useAdminAttentionCount(true, 'admin') must issue zero /admin/attention fetches",
      );
      assert.equal(adminHook.current, 0);

      // Cache writes (e.g. from AdminPage's overview poller) still update the badge on /admin
      apiMod.setApiCache("/admin/overview", {
        open_escalations: 2,
        unresolved_escalations: 2,
        pending_approvals: 1,
        stuck_downloads: 0,
        active_streams: 0,
        services: {},
        disks: [],
        arr_health: { radarr: [], sonarr: [] },
      });
      await flushMicrotasks();
      assert.equal(
        adminHook.current,
        3,
        "badge must reflect cache writes and not reset to zero on /admin",
      );
      assert.equal(
        fetchCalls.filter((c) => c.url.endsWith("/admin/attention")).length,
        0,
        "cache write while on /admin must not trigger a Layout fetch",
      );

      // Leaving /admin while cache is still fresh (< 4s TTL) reuses cache with zero extra network calls
      now += 1_000;
      adminHook.rerender({ enabled: true, section: "requests" });
      for (const t of scheduled.filter((item) => !item.cleared && item.delay === 1_500)) {
        t.cleared = true;
        t.fn();
      }
      await flushMicrotasks();
      assert.equal(
        fetchCalls.filter((c) => c.url.endsWith("/admin/attention")).length,
        0,
        "resuming off /admin within 4s cache TTL should reuse fresh cache",
      );
      assert.equal(adminHook.current, 3);

      // Re-entering /admin and leaving after cache TTL expires (> 4s) resumes network polling
      adminHook.rerender({ enabled: true, section: "admin" });
      await flushMicrotasks();
      now += 5_000;
      openEscalations = 4;
      pendingApprovals = 2;
      adminHook.rerender({ enabled: true, section: "requests" });
      for (const t of scheduled.filter((item) => !item.cleared && item.delay === 1_500)) {
        t.cleared = true;
        t.fn();
      }
      await flushMicrotasks();

      assert.equal(
        fetchCalls.filter((c) => c.url.endsWith("/admin/attention")).length,
        1,
        "leaving /admin after cache TTL expires must resume /admin/attention polling",
      );
      assert.equal(adminHook.current, 6);

      adminHook.unmount();
    } finally {
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
    }
  });

  it("uses 180s idle interval when attention count is 0 and 60s active interval when count > 0 off /admin", async () => {
    const scheduledDelays = [];
    const scheduled = [];
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    let nextTimerId = 1;
    globalThis.setTimeout = (fn, delay) => {
      const id = nextTimerId++;
      scheduledDelays.push(delay);
      scheduled.push({ id, fn, delay, cleared: false });
      return id;
    };
    globalThis.clearTimeout = (id) => {
      const item = scheduled.find((t) => t.id === id);
      if (item) item.cleared = true;
    };

    let openEscalations = 0;
    globalThis.fetch = async (url, init) => {
      fetchCalls.push({ url, method: init?.method ?? "GET" });
      if (url.endsWith("/admin/attention")) {
        return jsonResponse({
          open_escalations: openEscalations,
          pending_approvals: 0,
        });
      }
      return jsonResponse({
        open_escalations: openEscalations,
        unresolved_escalations: openEscalations,
        pending_approvals: 0,
        stuck_downloads: 0,
        active_streams: 0,
        services: {},
        disks: [],
        arr_health: { radarr: [], sonarr: [] },
      });
    };

    try {
      const adminHook = renderHook(
        ({ enabled, section }) => layoutMod.useAdminAttentionCount(enabled, section),
        { enabled: true, section: "requests" },
      );
      for (const t of scheduled.filter((item) => !item.cleared && item.delay === 1_500)) {
        t.cleared = true;
        t.fn();
      }
      await flushMicrotasks();

      assert.equal(adminHook.current, 0);
      assert.ok(
        scheduledDelays.includes(180_000),
        `expected 180_000ms idle poll interval when count === 0, saw ${JSON.stringify(scheduledDelays)}`,
      );

      // Attention item appears via overview cache sync -> cadence tightens to 60_000ms
      openEscalations = 2;
      await apiMod.api.adminOverview({ force: true });
      await flushMicrotasks();

      assert.equal(adminHook.current, 2);
      assert.ok(
        scheduledDelays.includes(60_000),
        `expected 60_000ms active poll interval when count > 0, saw ${JSON.stringify(scheduledDelays)}`,
      );

      // Navigating to /admin preserves count and issues no new poll fetch
      const fetchesBeforeAdmin = fetchCalls.length;
      adminHook.rerender({ enabled: true, section: "admin" });
      await flushMicrotasks();
      assert.equal(adminHook.current, 2, "navigating to /admin must not clear badge to 0");
      assert.equal(fetchCalls.length, fetchesBeforeAdmin);

      adminHook.unmount();
    } finally {
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
    }
  });

  it("uses 180s idle interval for useUnseenSubtitles when count is 0 and 60s active interval when count > 0", async () => {
    const scheduledDelays = [];
    const scheduled = [];
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    let nextTimerId = 1;
    globalThis.setTimeout = (fn, delay) => {
      const id = nextTimerId++;
      scheduledDelays.push(delay);
      scheduled.push({ id, fn, delay, cleared: false });
      return id;
    };
    globalThis.clearTimeout = (id) => {
      const item = scheduled.find((t) => t.id === id);
      if (item) item.cleared = true;
    };

    let unseenCount = 0;
    globalThis.fetch = async (url, init) => {
      fetchCalls.push({ url, method: init?.method ?? "GET" });
      if (url.endsWith("/subtitles/unseen")) {
        return jsonResponse({ unseen: unseenCount });
      }
      return jsonResponse({});
    };

    try {
      const subHook = renderHook(
        ({ signedIn, section }) => layoutMod.useUnseenSubtitles(signedIn, section),
        { signedIn: true, section: "requests" },
      );

      // Fire initial 1.5s startup delay timer
      for (const t of scheduled.filter((item) => !item.cleared && item.delay === 1_500)) {
        t.cleared = true;
        t.fn();
      }
      await flushMicrotasks();

      assert.equal(subHook.current, 0);
      assert.deepEqual(
        scheduled.filter((t) => !t.cleared).map((t) => t.delay),
        [180_000],
        `expected active 180_000ms idle poll timer when unseen === 0, saw ${JSON.stringify(scheduledDelays)}`,
      );

      // Unseen subtitle arrives via cache sync -> cadence tightens to 60_000ms
      unseenCount = 2;
      apiMod.setApiCache("/subtitles/unseen", { unseen: 2 });
      await flushMicrotasks();

      assert.equal(subHook.current, 2);
      assert.deepEqual(
        scheduled.filter((t) => !t.cleared).map((t) => t.delay),
        [60_000],
        `expected active 60_000ms poll timer when unseen > 0, saw ${JSON.stringify(scheduledDelays)}`,
      );

      subHook.unmount();
    } finally {
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
    }
  });

  it("uses a 70s timeout for api.revertSharedMutation so slow Omnisub shifts do not abort early", async () => {
    const recordedDelays = [];
    const origSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = (fn, delay, ...args) => {
      recordedDelays.push(delay);
      return origSetTimeout(fn, delay, ...args);
    };
    globalThis.fetch = async (url, init) => {
      fetchCalls.push({ url, method: init?.method ?? "GET" });
      return jsonResponse({ ok: true, audit_id: 42 });
    };

    try {
      const res = await apiMod.api.revertSharedMutation(42);
      assert.equal(res.ok, true);
      assert.ok(
        recordedDelays.includes(70_000),
        `expected 70_000ms timeout, saw ${JSON.stringify(recordedDelays)}`,
      );
      assert.equal(
        fetchCalls.filter(
          (c) => c.url.endsWith("/admin/shared-mutations/42/revert") && c.method === "POST",
        ).length,
        1,
      );
    } finally {
      globalThis.setTimeout = origSetTimeout;
    }
  });
});

describe("Mobile Profile tab badge decoupling and CountBadge rendering", () => {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const layoutSource = fs.readFileSync(
    path.resolve(__dirname, "../src/components/Layout.tsx"),
    "utf8",
  );

  it("renders Profile tab CountBadge outside .tab-icon with optically aligned 20px Avatar", () => {
    const profileTabMatch = layoutSource.match(
      /<NavLink\s+to="\/account"[\s\S]*?aria-current=\{accountActive \? "page" : undefined\}\s*>([\s\S]*?)<\/NavLink>/,
    );
    assert.ok(profileTabMatch, "mobile Profile NavLink must exist in Layout.tsx");
    const profileTabMarkup = profileTabMatch[1];

    const iconSlotMatch = profileTabMarkup.match(
      /<span className="relative">([\s\S]*?)<\/span>\s*<span className="tab-label">/,
    );
    assert.ok(iconSlotMatch, "Profile tab must wrap its icon slot in a neutral relative span");
    const iconSlotMarkup = iconSlotMatch[1];

    const tabIconMatch = iconSlotMarkup.match(
      /<span className="tab-icon[^"]*">([\s\S]*?)<\/span>/,
    );
    assert.ok(tabIconMatch, "Profile tab must apply .tab-icon to an inner wrapper span");
    assert.doesNotMatch(
      tabIconMatch[1],
      /<CountBadge\b/,
      "CountBadge must not be rendered inside the scaling .tab-icon wrapper",
    );
    assert.match(
      tabIconMatch[1],
      /<Avatar[\s\S]*?size=\{20\}[\s\S]*?ring-\[1\.5px\] !ring-accent-text/,
      "Profile Avatar inside .tab-icon must use size={20} and ring-[1.5px] !ring-accent-text when active",
    );

    const afterTabIcon = iconSlotMarkup.slice(
      iconSlotMarkup.indexOf(tabIconMatch[0]) + tabIconMatch[0].length,
    );
    assert.match(
      afterTabIcon,
      /<CountBadge[\s\S]*?count=\{adminAttentionCount\}[\s\S]*?label=\{t\("admin\.tabBadge", \{ count: adminAttentionCount \}\)\}[\s\S]*?compact[\s\S]*?className="absolute -right-2 -top-1"/,
      "Profile CountBadge must sit as a compact sibling outside .tab-icon at -right-2 -top-1 with localized admin.tabBadge label",
    );
  });

  it("preserves role=status, localized aria-label, 9+ truncation, and compact vs default CountBadge styling", () => {
    const compactSingle = renderToStaticMarkup(
      React.createElement(layoutMod.CountBadge, {
        count: 4,
        label: "4 items needing attention",
        compact: true,
        className: "absolute -right-2 -top-1",
      }),
    );
    assert.match(compactSingle, /role="status"/);
    assert.match(compactSingle, /aria-label="4 items needing attention"/);
    assert.match(compactSingle, />4<\/span>/);
    assert.match(compactSingle, /\bh-4\b/);
    assert.match(compactSingle, /\bmin-w-\[16px\]/);
    assert.match(compactSingle, /\btext-\[10px\]/);
    assert.match(compactSingle, /shadow-\[0_0_0_1\.5px_var\(--color-surface-pill\)\]/);
    assert.doesNotMatch(compactSingle, /rgb\(23_21_20\)/);

    const compactOverflow = renderToStaticMarkup(
      React.createElement(layoutMod.CountBadge, {
        count: 14,
        label: "14 εκκρεμότητες διαχείρισης",
        compact: true,
      }),
    );
    assert.match(compactOverflow, /role="status"/);
    assert.match(compactOverflow, /aria-label="14 εκκρεμότητες διαχείρισης"/);
    assert.match(compactOverflow, />9\+<\/span>/);

    const desktopDefault = renderToStaticMarkup(
      React.createElement(layoutMod.CountBadge, {
        count: 9,
        label: "9 items needing attention",
      }),
    );
    assert.match(desktopDefault, />9<\/span>/);
    assert.match(desktopDefault, /\bh-\[18px\]/);
    assert.match(desktopDefault, /\bmin-w-\[18px\]/);
    assert.match(desktopDefault, /\btext-\[11px\]/);
    assert.match(desktopDefault, /shadow-\[0_0_0_2px_var\(--color-surface-pill\)\]/);
  });
});

describe("read-only POST query caching (/subtitles/lookup and /requests/search)", () => {
  let fetchCalls;
  let now;

  beforeEach(() => {
    apiMod.clearApiCache();
    fetchCalls = [];
    now = 1_700_000_000_000;
    Date.now = () => now;
    mockDocument.hidden = false;
    mockDocument.visibilityState = "visible";
  });

  after(() => {
    Date.now = REAL_DATE_NOW;
  });

  it("caches fresh /subtitles/lookup and /requests/search responses with deterministic keys, supports force bypass, and expires after stale window", async () => {
    let lookupSeq = 0;
    let searchSeq = 0;
    globalThis.fetch = async (url, init) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      fetchCalls.push({ url, method, body });
      if (url.endsWith("/subtitles/lookup")) {
        lookupSeq += 1;
        return jsonResponse({
          title: body.title,
          year: body.year ?? null,
          language: "el",
          seasons: [],
          summary: { requestable: lookupSeq },
          episodes: [{ season: body.season ?? null, episode: 1, title: `v${lookupSeq}`, state: "requestable", detail: null, progress: null }],
        });
      }
      if (url.endsWith("/requests/search")) {
        searchSeq += 1;
        return jsonResponse({
          candidates: [{ rating_key: `rk-${searchSeq}`, title: `${body.query} (${body.media_type ?? "all"}) v${searchSeq}`, media_type: body.media_type ?? "movie" }],
          degraded: {},
          maintenance: [],
        });
      }
      return jsonResponse({ ok: true });
    };

    const target = {
      media_type: "show",
      title: "Severance",
      year: 2022,
      tmdb_id: 95396,
      tvdb_id: 371980,
      season: 1,
    };
    const lookupKey = apiMod.subtitleLookupCacheKey(target);
    assert.equal(
      lookupKey,
      apiMod.subtitleLookupCacheKey({ ...target, title: "  SEVERANCE  ", episodes: null }),
      "subtitleLookupCacheKey must normalize title casing/whitespace and omit nullish fields",
    );

    // Cold fetch + fresh hit within 60s TTL -> 1 fetch
    const l1 = await apiMod.api.lookupSubtitles(target);
    assert.equal(l1.episodes[0].title, "v1");
    assert.deepEqual(apiMod.peekApiCache(lookupKey), l1);
    now += 30_000;
    const l2 = await apiMod.api.lookupSubtitles(target);
    assert.equal(l2.episodes[0].title, "v1");
    assert.equal(fetchCalls.length, 1, "fresh /subtitles/lookup cache hit must not call fetch");

    // Forced bypass -> 2nd fetch and updates cache
    const lForced = await apiMod.api.lookupSubtitles(target, { force: true, revalidate: "await" });
    assert.equal(lForced.episodes[0].title, "v2");
    assert.equal(fetchCalls.length, 2);
    assert.equal(apiMod.peekApiCache(lookupKey)?.episodes[0].title, "v2");

    // Stale hit (60s < age < 300s) with revalidate: "await" -> fetches v3
    now += 90_000;
    const lStale = await apiMod.api.lookupSubtitles(target, { revalidate: "await" });
    assert.equal(lStale.episodes[0].title, "v3");
    assert.equal(fetchCalls.length, 3);

    // Expired beyond 300s staleMs -> peek returns undefined
    now += 310_000;
    assert.equal(apiMod.peekApiCache(lookupKey), undefined);

    // /requests/search deterministic key + fresh hit
    const searchKeyAll = apiMod.searchMediaCacheKey("  Dune ", undefined);
    assert.equal(searchKeyAll, apiMod.searchMediaCacheKey("dune", "all"));
    const s1 = await apiMod.api.searchMedia("Dune", undefined);
    assert.equal(s1.candidates[0].rating_key, "rk-1");
    assert.deepEqual(apiMod.peekApiCache(searchKeyAll), s1);
    now += 20_000;
    const s2 = await apiMod.api.searchMedia("dune", undefined);
    assert.equal(s2.candidates[0].rating_key, "rk-1");
    assert.equal(fetchCalls.filter((c) => c.url.endsWith("/requests/search")).length, 1);

    // Forced search retry bypasses cache
    const sForced = await apiMod.api.searchMedia("Dune", undefined, { force: true });
    assert.equal(sForced.candidates[0].rating_key, "rk-2");
    assert.equal(fetchCalls.filter((c) => c.url.endsWith("/requests/search")).length, 2);
  });

  it("coalesces concurrent in-flight POST queries and detaches aborting caller without canceling another active caller", async () => {
    let resolveFetch;
    let fetchSignal;
    globalThis.fetch = (url, init) => {
      fetchSignal = init?.signal;
      fetchCalls.push({ url, method: (init?.method ?? "GET").toUpperCase() });
      return new Promise((resolve) => {
        resolveFetch = resolve;
      });
    };

    const c1 = new AbortController();
    const c2 = new AbortController();

    const p1 = apiMod.api.searchMedia("Dune", "movie", { signal: c1.signal });
    const p2 = apiMod.api.searchMedia("dune", "movie", { signal: c2.signal });
    assert.equal(fetchCalls.length, 1, "concurrent /requests/search calls must coalesce into one fetch");

    // Abort caller 1 while caller 2 remains active
    c1.abort();
    await assert.rejects(() => p1, apiMod.RequestAbortedError);
    assert.equal(fetchSignal.aborted, false, "aborting one caller must not abort shared POST fetch while another caller is active");

    const payload = { candidates: [{ rating_key: "rk-dune", title: "Dune", media_type: "movie" }], degraded: {}, maintenance: [] };
    resolveFetch(jsonResponse(payload));
    const r2 = await p2;
    assert.deepEqual(r2, payload);
    assert.deepEqual(apiMod.peekApiCache(apiMod.searchMediaCacheKey("Dune", "movie")), payload);
  });

  it("does not cache POST query responses with non-empty degraded or maintenance fields", async () => {
    let attempt = 0;
    globalThis.fetch = async (url, init) => {
      attempt += 1;
      fetchCalls.push({ url, method: (init?.method ?? "GET").toUpperCase() });
      if (attempt === 1) {
        return jsonResponse({ candidates: [], degraded: { plex_discover: "HTTP 502" }, maintenance: [] });
      }
      if (attempt === 2) {
        return jsonResponse({ candidates: [], degraded: {}, maintenance: ["plex_discover"] });
      }
      return jsonResponse({ candidates: [{ rating_key: "rk-ok", title: "Dune", media_type: "movie" }], degraded: {}, maintenance: [] });
    };

    const key = apiMod.searchMediaCacheKey("Dune", "movie");

    const degradedRes = await apiMod.api.searchMedia("Dune", "movie");
    assert.deepEqual(degradedRes.degraded, { plex_discover: "HTTP 502" });
    assert.equal(apiMod.peekApiCache(key), undefined, "degraded search response must not be cached");

    const maintRes = await apiMod.api.searchMedia("Dune", "movie");
    assert.deepEqual(maintRes.maintenance, ["plex_discover"]);
    assert.equal(apiMod.peekApiCache(key), undefined, "maintenance search response must not be cached");

    const healthyRes = await apiMod.api.searchMedia("Dune", "movie");
    assert.equal(healthyRes.candidates[0].rating_key, "rk-ok");
    assert.deepEqual(apiMod.peekApiCache(key), healthyRes, "healthy response must be cached");
    assert.equal(fetchCalls.length, 3);
  });

  it("invalidates cached POST entries on /subtitles/request, /subtitles/:id/cancel, integration mutations, and /auth/logout", async () => {
    globalThis.fetch = async (url, init) => {
      fetchCalls.push({ url, method: (init?.method ?? "GET").toUpperCase() });
      if (url.endsWith("/subtitles/lookup")) {
        return jsonResponse({ title: "Severance", year: 2022, language: "el", seasons: [], summary: {}, episodes: [] });
      }
      if (url.endsWith("/requests/search")) {
        return jsonResponse({ candidates: [{ rating_key: "rk-1", title: "Dune", media_type: "movie" }], degraded: {}, maintenance: [] });
      }
      return jsonResponse({ ok: true, status: "ok" });
    };

    const target = { media_type: "show", title: "Severance", year: 2022, season: 1 };
    const lookupKey = apiMod.subtitleLookupCacheKey(target);
    const searchKey = apiMod.searchMediaCacheKey("Dune", undefined);

    // 1. /subtitles/request invalidates /subtitles/lookup but preserves /requests/search
    await apiMod.api.lookupSubtitles(target);
    await apiMod.api.searchMedia("Dune");
    assert.ok(apiMod.peekApiCache(lookupKey));
    assert.ok(apiMod.peekApiCache(searchKey));

    await apiMod.api.requestSubtitles(target);
    assert.equal(apiMod.peekApiCache(lookupKey), undefined, "/subtitles/request must invalidate /subtitles/lookup");
    assert.ok(apiMod.peekApiCache(searchKey), "/subtitles/request must not invalidate /requests/search");

    // 2. /subtitles/:id/cancel invalidates /subtitles/lookup
    await apiMod.api.lookupSubtitles(target);
    assert.ok(apiMod.peekApiCache(lookupKey));
    await apiMod.api.cancelSubtitles(42);
    assert.equal(apiMod.peekApiCache(lookupKey), undefined, "/subtitles/:id/cancel must invalidate /subtitles/lookup");

    // 3. Integration mutations for omnisub and plex invalidate their respective POST query caches
    await apiMod.api.lookupSubtitles(target);
    await apiMod.api.setIntegrationMaintenance("omnisub", true);
    assert.equal(apiMod.peekApiCache(lookupKey), undefined, "omnisub mutation must invalidate /subtitles/lookup");

    await apiMod.api.setIntegrationMaintenance("plex", true);
    assert.equal(apiMod.peekApiCache(searchKey), undefined, "plex mutation must invalidate /requests/search");

    // 4. /auth/logout clears all cached POST entries
    await apiMod.api.lookupSubtitles(target);
    await apiMod.api.searchMedia("Dune");
    assert.ok(apiMod.peekApiCache(lookupKey));
    assert.ok(apiMod.peekApiCache(searchKey));
    await apiMod.api.logout();
    assert.equal(apiMod.peekApiCache(lookupKey), undefined, "/auth/logout must clear cached /subtitles/lookup");
    assert.equal(apiMod.peekApiCache(searchKey), undefined, "/auth/logout must clear cached /requests/search");
  });

  it("toggling media filters in Requests.tsx Discover search issues zero duplicate fetches on revisit and forces bypass on retry", async () => {
    const requestsSrc = fs.readFileSync(
      path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/pages/Requests.tsx"),
      "utf8",
    );
    assert.match(
      requestsSrc,
      /peekApiCache<[\s\S]*?>\(searchMediaCacheKey\(trimmed,\s*effectiveType\)\)/,
      "Requests.tsx must check peekApiCache(searchMediaCacheKey(...)) before setting searching to true",
    );
    assert.match(
      requestsSrc,
      /api\s*\.searchMedia\(trimmed,\s*effectiveType,\s*\{\s*signal:\s*controller\.signal,\s*force:\s*isForcedRetry,\s*revalidate:\s*"await",\s*\}\)/,
      "Requests.tsx must pass force: isForcedRetry and revalidate: 'await' to api.searchMedia",
    );

    let seq = 0;
    globalThis.fetch = async (url, init) => {
      seq += 1;
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      fetchCalls.push({ url, method: (init?.method ?? "GET").toUpperCase(), body });
      return jsonResponse({
        candidates: [{ rating_key: `rk-${body.media_type ?? "all"}-${seq}`, title: body.query, media_type: body.media_type ?? "movie" }],
        degraded: {},
        maintenance: [],
      });
    };

    const runDiscoverSearch = async (query, searchType, force = false) => {
      const effectiveType = searchType === "all" ? undefined : searchType;
      const cached = !force ? apiMod.peekApiCache(apiMod.searchMediaCacheKey(query, effectiveType)) : undefined;
      const searchingStarted = !cached;
      const res = await apiMod.api.searchMedia(query, effectiveType, { force, revalidate: "await" });
      return { searchingStarted, res };
    };

    // Initial toggle across all 3 filters -> 3 network fetches
    const rAll = await runDiscoverSearch("Dune", "all");
    assert.equal(rAll.searchingStarted, true);
    const rMovie = await runDiscoverSearch("Dune", "movie");
    assert.equal(rMovie.searchingStarted, true);
    const rShow = await runDiscoverSearch("Dune", "show");
    assert.equal(rShow.searchingStarted, true);
    assert.equal(fetchCalls.length, 3);

    // Revisit all -> movie -> show -> 0 duplicate fetches and searching stays false
    const rAllAgain = await runDiscoverSearch("Dune", "all");
    assert.equal(rAllAgain.searchingStarted, false);
    assert.deepEqual(rAllAgain.res, rAll.res);

    const rMovieAgain = await runDiscoverSearch("Dune", "movie");
    assert.equal(rMovieAgain.searchingStarted, false);
    assert.deepEqual(rMovieAgain.res, rMovie.res);

    const rShowAgain = await runDiscoverSearch("Dune", "show");
    assert.equal(rShowAgain.searchingStarted, false);
    assert.deepEqual(rShowAgain.res, rShow.res);

    assert.equal(fetchCalls.length, 3, "revisiting cached media filters must incur zero duplicate fetches");

    // Explicit retry (force: true) bypasses cache -> 4th fetch
    const rRetry = await runDiscoverSearch("Dune", "movie", true);
    assert.equal(rRetry.searchingStarted, true);
    assert.equal(fetchCalls.length, 4);
    assert.notEqual(rRetry.res.candidates[0].rating_key, rMovie.res.candidates[0].rating_key);
  });

  it("propagates /subtitles/me writes and refreshes one way into /subtitles/me?read_only=true without reverse propagation", async () => {
    let version = 1;
    globalThis.fetch = async (url, init) => {
      const urlStr = String(url);
      fetchCalls.push({ url: urlStr, method: (init?.method ?? "GET").toUpperCase() });
      if (urlStr.endsWith("/subtitles/me?read_only=true")) {
        return jsonResponse({
          configured: true,
          language: "el",
          requests: [{ id: 100 + version, title: `ReadOnly-${version}`, status: "completed" }],
        });
      }
      return jsonResponse({
        configured: true,
        language: "el",
        requests: [{ id: version, title: `Full-${version}`, status: "completed", progress: 100 }],
      });
    };

    const readOnlyNotifications = [];
    const unsubReadOnly = apiMod.subscribeApiCache("/subtitles/me?read_only=true", (data) => {
      readOnlyNotifications.push(data?.requests?.[0]?.title ?? null);
    });

    try {
      // 1. Writing /subtitles/me?read_only=true must NEVER populate /subtitles/me
      const roInitial = await apiMod.api.mySubtitles({ readOnly: true });
      assert.equal(roInitial.requests[0].title, "ReadOnly-1");
      assert.equal(apiMod.peekApiCache("/subtitles/me"), undefined, "read_only=true must never populate /subtitles/me");
      assert.deepEqual(readOnlyNotifications, ["ReadOnly-1"]);

      // 2. Writing /subtitles/me propagates one way into /subtitles/me?read_only=true
      const full1 = await apiMod.api.mySubtitles();
      assert.equal(full1.requests[0].title, "Full-1");
      assert.deepEqual(
        apiMod.peekApiCache("/subtitles/me?read_only=true"),
        full1,
        "/subtitles/me write must populate /subtitles/me?read_only=true",
      );
      assert.deepEqual(readOnlyNotifications, ["ReadOnly-1", "Full-1"]);

      // Navigating from Subtitles to Requests within TTL hits cache with zero extra network requests
      const fetchesBeforeReadOnlyHit = fetchCalls.length;
      now += 2_000;
      const roHit = await apiMod.api.mySubtitles({ readOnly: true });
      assert.equal(roHit.requests[0].title, "Full-1");
      assert.equal(
        fetchCalls.length,
        fetchesBeforeReadOnlyHit,
        "readOnly mySubtitles must reuse propagated /subtitles/me cache within TTL",
      );

      // 3. Unchanged /subtitles/me refresh updates /subtitles/me?read_only=true fetchedAt without duplicate listener firing
      now += 5_000; // past 4s LIVE TTL
      await apiMod.api.mySubtitles({ revalidate: "await" });
      assert.equal(fetchCalls.length, fetchesBeforeReadOnlyHit + 1);
      assert.deepEqual(
        readOnlyNotifications,
        ["ReadOnly-1", "Full-1"],
        "unchanged /subtitles/me refresh must not fire redundant /subtitles/me?read_only=true notifications",
      );
      // 2s later, /subtitles/me?read_only=true must still be fresh because its fetchedAt was refreshed
      now += 2_000;
      const fetchesBeforeRefreshedHit = fetchCalls.length;
      const roAfterRefresh = await apiMod.api.mySubtitles({ readOnly: true });
      assert.equal(roAfterRefresh.requests[0].title, "Full-1");
      assert.equal(
        fetchCalls.length,
        fetchesBeforeRefreshedHit,
        "refreshed /subtitles/me?read_only=true must remain fresh within TTL",
      );

      // 4. If /subtitles/me?read_only=true was invalidated while /subtitles/me stayed cached, an unchanged /subtitles/me refresh repopulates it
      apiMod.invalidateApiCache(["/subtitles/me?read_only=true"]);
      assert.equal(apiMod.peekApiCache("/subtitles/me?read_only=true"), undefined);
      now += 5_000;
      await apiMod.api.mySubtitles({ revalidate: "await" });
      assert.deepEqual(
        apiMod.peekApiCache("/subtitles/me?read_only=true"),
        full1,
        "unchanged /subtitles/me refresh must repopulate missing /subtitles/me?read_only=true",
      );
      assert.deepEqual(readOnlyNotifications, ["ReadOnly-1", "Full-1", "Full-1"]);

      // 5. Refreshing /subtitles/me?read_only=true never refreshes /subtitles/me
      now += 5_000; // both entries are now stale (> 4s TTL)
      version = 2;
      await apiMod.api.mySubtitles({ readOnly: true, revalidate: "await" });
      assert.equal(apiMod.peekApiCache("/subtitles/me?read_only=true")?.requests?.[0]?.title, "ReadOnly-2");
      assert.equal(
        apiMod.peekApiCache("/subtitles/me")?.requests?.[0]?.title,
        "Full-1",
        "read_only=true update must never overwrite /subtitles/me",
      );
    } finally {
      unsubReadOnly();
    }
  });

  it("caches POST /subtitles/search with deterministic keys, in-flight coalescing, degraded bypass, and plex/omnisub invalidation", async () => {
    let seq = 0;
    globalThis.fetch = async (url, init) => {
      const urlStr = String(url);
      fetchCalls.push({ url: urlStr, method: (init?.method ?? "GET").toUpperCase() });
      if (urlStr.endsWith("/subtitles/search")) {
        seq += 1;
        return jsonResponse({
          candidates: [{ title: `Severance-v${seq}`, media_type: "show", year: 2022 }],
          degraded: {},
          maintenance: [],
        });
      }
      return jsonResponse({ ok: true, status: "ok" });
    };

    const key = apiMod.searchSubtitleTitlesCacheKey("  SEVERANCE ");
    assert.equal(key, apiMod.searchSubtitleTitlesCacheKey("severance"));
    assert.equal(key, "/subtitles/search?q=severance");

    // 1. Cold fetch + fresh hit within 60s TTL -> 1 fetch
    const r1 = await apiMod.api.searchSubtitleTitles("Severance");
    assert.equal(r1.candidates[0].title, "Severance-v1");
    assert.deepEqual(apiMod.peekApiCache(key), r1);
    now += 30_000;
    const r2 = await apiMod.api.searchSubtitleTitles("  severance  ");
    assert.equal(r2.candidates[0].title, "Severance-v1");
    assert.equal(
      fetchCalls.filter((c) => c.url.endsWith("/subtitles/search")).length,
      1,
      "fresh /subtitles/search hit must not issue a network request",
    );

    // 2. Forced bypass updates cache
    const rForced = await apiMod.api.searchSubtitleTitles("Severance", { force: true });
    assert.equal(rForced.candidates[0].title, "Severance-v2");
    assert.equal(fetchCalls.filter((c) => c.url.endsWith("/subtitles/search")).length, 2);
    assert.equal(apiMod.peekApiCache(key)?.candidates[0].title, "Severance-v2");

    // 3. Stale hit (60s < age < 300s) with revalidate: "await" fetches v3
    now += 90_000;
    const rStale = await apiMod.api.searchSubtitleTitles("Severance", { revalidate: "await" });
    assert.equal(rStale.candidates[0].title, "Severance-v3");
    assert.equal(fetchCalls.filter((c) => c.url.endsWith("/subtitles/search")).length, 3);

    // 4. Integration invalidation: unrelated service preserves cache; plex & omnisub invalidate; logout clears
    await apiMod.api.setIntegrationMaintenance("radarr", true);
    assert.ok(apiMod.peekApiCache(key), "radarr mutation must preserve /subtitles/search cache");

    await apiMod.api.setIntegrationMaintenance("plex", true);
    assert.equal(apiMod.peekApiCache(key), undefined, "plex mutation must invalidate /subtitles/search");

    await apiMod.api.searchSubtitleTitles("Severance");
    assert.ok(apiMod.peekApiCache(key));
    await apiMod.api.setIntegrationMaintenance("omnisub", true);
    assert.equal(apiMod.peekApiCache(key), undefined, "omnisub mutation must invalidate /subtitles/search");

    await apiMod.api.searchSubtitleTitles("Severance");
    assert.ok(apiMod.peekApiCache(key));
    await apiMod.api.logout();
    assert.equal(apiMod.peekApiCache(key), undefined, "/auth/logout must clear /subtitles/search cache");

    // 5. Concurrent in-flight coalescing with independent caller AbortSignals
    let resolveInFlight;
    let sharedSignal;
    fetchCalls = [];
    globalThis.fetch = (url, init) => {
      sharedSignal = init?.signal;
      fetchCalls.push({ url: String(url), method: (init?.method ?? "GET").toUpperCase() });
      return new Promise((resolve) => {
        resolveInFlight = resolve;
      });
    };

    const ctrlA = new AbortController();
    const ctrlB = new AbortController();
    const pA = apiMod.api.searchSubtitleTitles("Dune", ctrlA.signal);
    const pB = apiMod.api.searchSubtitleTitles("  dune ", { signal: ctrlB.signal });
    assert.equal(fetchCalls.length, 1, "concurrent /subtitles/search calls must coalesce into one fetch");

    ctrlA.abort();
    await assert.rejects(() => pA, apiMod.RequestAbortedError);
    assert.equal(sharedSignal.aborted, false, "aborting one caller must keep shared /subtitles/search fetch alive");

    const coalescedPayload = {
      candidates: [{ title: "Dune", media_type: "movie", year: 2021 }],
      degraded: {},
      maintenance: [],
    };
    resolveInFlight(jsonResponse(coalescedPayload));
    const resB = await pB;
    assert.deepEqual(resB, coalescedPayload);
    assert.deepEqual(apiMod.peekApiCache(apiMod.searchSubtitleTitlesCacheKey("Dune")), coalescedPayload);

    // 6. Degraded and maintenance /subtitles/search responses must not be cached
    let degradedAttempt = 0;
    globalThis.fetch = async (url, init) => {
      degradedAttempt += 1;
      fetchCalls.push({ url: String(url), method: (init?.method ?? "GET").toUpperCase() });
      if (degradedAttempt === 1) {
        return jsonResponse({ candidates: [], degraded: { omnisub: "HTTP 502" }, maintenance: [] });
      }
      return jsonResponse({ candidates: [], degraded: {}, maintenance: ["omnisub"] });
    };

    const andorKey = apiMod.searchSubtitleTitlesCacheKey("Andor");
    await apiMod.api.searchSubtitleTitles("Andor");
    assert.equal(apiMod.peekApiCache(andorKey), undefined, "degraded /subtitles/search response must stay uncached");
    await apiMod.api.searchSubtitleTitles("Andor");
    assert.equal(apiMod.peekApiCache(andorKey), undefined, "maintenance /subtitles/search response must stay uncached");
  });
});

