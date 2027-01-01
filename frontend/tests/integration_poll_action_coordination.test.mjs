import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import React from "react";
import { createServer } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, "..");

function readSrc(relPath) {
  return fs.readFileSync(path.join(frontendRoot, "src", relPath), "utf8");
}

// ---------------------------------------------------------------------------
// Minimal browser globals & React 18 component harness (zero extra deps)
// ---------------------------------------------------------------------------
if (!globalThis.document) {
  globalThis.document = {
    hidden: false,
    visibilityState: "visible",
    documentElement: { lang: "en" },
    addEventListener() {},
    removeEventListener() {},
  };
}
if (!globalThis.window) {
  globalThis.window = globalThis;
}

const ReactInternals = React.__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED;
const depsChanged = (prev, next) =>
  !prev || !next || prev.length !== next.length || prev.some((v, i) => !Object.is(v, next[i]));

function mountComponent(ComponentFn, initialProps) {
  const states = [];
  const effects = [];
  const effectSlots = new Map();
  let cursor = 0;
  let props = initialProps;
  let tree;

  const dispatcher = {
    useState(initial) {
      const idx = cursor++;
      if (!(idx in states)) states[idx] = typeof initial === "function" ? initial() : initial;
      const setState = (next) => {
        const val = typeof next === "function" ? next(states[idx]) : next;
        if (!Object.is(val, states[idx])) {
          states[idx] = val;
          render();
        }
      };
      return [states[idx], setState];
    },
    useRef(initial) {
      const idx = cursor++;
      if (!(idx in states)) states[idx] = { current: initial };
      return states[idx];
    },
    useEffect(create, deps) {
      const idx = cursor++;
      effects.push({ idx, create, deps });
    },
    useCallback(fn, deps) {
      const idx = cursor++;
      const prev = states[idx];
      if (!prev || depsChanged(prev.deps, deps)) states[idx] = { fn, deps };
      return states[idx].fn;
    },
    useMemo(factory, deps) {
      const idx = cursor++;
      const prev = states[idx];
      if (!prev || depsChanged(prev.deps, deps)) states[idx] = { value: factory(), deps };
      return states[idx].value;
    },
    useContext(ctx) {
      return ctx._currentValue;
    },
  };

  function render() {
    cursor = 0;
    effects.length = 0;
    const prevDisp = ReactInternals.ReactCurrentDispatcher.current;
    ReactInternals.ReactCurrentDispatcher.current = dispatcher;
    try {
      tree = ComponentFn(props);
    } finally {
      ReactInternals.ReactCurrentDispatcher.current = prevDisp;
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
    rerender(nextProps) {
      props = nextProps;
      render();
    },
    unmount() {
      for (const slot of effectSlots.values()) {
        if (slot.cleanup) slot.cleanup();
      }
      effectSlots.clear();
    },
  };
}

const flushMicrotasks = async (rounds = 10) => {
  for (let i = 0; i < rounds; i++) {
    await new Promise((r) => queueMicrotask(r));
  }
};

function collectText(node) {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(collectText).join(" ");
  if (typeof node === "object" && node.props) return collectText(node.props.children);
  return "";
}

function findElements(node, predicate, out = []) {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (const child of node) findElements(child, predicate, out);
    return out;
  }
  if (predicate(node)) out.push(node);
  if (node.props?.children) findElements(node.props.children, predicate, out);
  return out;
}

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

function createAbortAwareFetchHarness() {
  const calls = [];
  const active = new Set();

  const fetchMock = (url, init = {}) => {
    const signal = init.signal;
    let resolveFetch;
    let rejectFetch;
    const entry = {
      url: String(url),
      method: (init.method ?? "GET").toUpperCase(),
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

/**
 * Mirrors the exact Admin.tsx shared integration coordination model:
 * tabAbortRef, tabReqIdRef, integrationGenRef, integrationActionsInFlightRef,
 * integrationForceAbortRef, loadTab("integrations"), pollLiveTab, and
 * integrationCoordinator.
 */
function createAdminIntegrationHarness(apiMod, initialIntegrations) {
  let integrations = initialIntegrations;
  let tab = "integrations";
  let tabLoading = false;
  let overviewReloads = 0;
  let clearedTabErrors = [];
  let librariesErrorCleared = false;

  const tabAbortRef = { current: null };
  const tabReqIdRef = { current: 0 };
  const integrationGenRef = { current: 0 };
  const integrationActionsInFlightRef = { current: 0 };
  const integrationForceAbortRef = { current: null };

  const setIntegrations = (updater) => {
    integrations = typeof updater === "function" ? updater(integrations) : updater;
  };

  const cancelIntegrationTabRequests = (abortForceRefresh = true) => {
    integrationGenRef.current += 1;
    if (tab === "integrations") {
      tabReqIdRef.current += 1;
      if (tabAbortRef.current) {
        tabAbortRef.current.abort();
        tabAbortRef.current = null;
        tabLoading = false;
      }
    }
    if (abortForceRefresh) {
      integrationForceAbortRef.current?.abort();
      integrationForceAbortRef.current = null;
    }
    return integrationGenRef.current;
  };

  const integrationCoordinator = {
    beginAction: ({ abortController } = {}) => {
      integrationActionsInFlightRef.current += 1;
      const nextGen = cancelIntegrationTabRequests(true);
      if (abortController) {
        integrationForceAbortRef.current = abortController;
      }
      return nextGen;
    },
    advanceGeneration: ({ abortForceRefresh = true } = {}) =>
      cancelIntegrationTabRequests(abortForceRefresh),
    endAction: (abortController) => {
      if (abortController && integrationForceAbortRef.current === abortController) {
        integrationForceAbortRef.current = null;
      }
      integrationActionsInFlightRef.current = Math.max(
        0,
        integrationActionsInFlightRef.current - 1,
      );
    },
    isCurrentGeneration: (generation) => generation === integrationGenRef.current,
  };

  const loadIntegrationsTab = async (force = false, signal, silent = false, revalidate) => {
    tabAbortRef.current?.abort();
    const controller = new AbortController();
    tabAbortRef.current = controller;
    const reqId = ++tabReqIdRef.current;
    integrationForceAbortRef.current?.abort();
    integrationForceAbortRef.current = null;
    const integrationGen = ++integrationGenRef.current;

    const onExternalAbort = () => controller.abort();
    if (signal) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener("abort", onExternalAbort, { once: true });
    }

    const isStale = () =>
      reqId !== tabReqIdRef.current ||
      controller.signal.aborted ||
      integrationGen !== integrationGenRef.current;

    if (!silent) tabLoading = true;
    try {
      const i = await apiMod.api.integrations(force, {
        signal: controller.signal,
        ...(revalidate ? { revalidate } : {}),
      });
      if (isStale()) return;
      setIntegrations(i);
    } catch (err) {
      if (apiMod.isAbortError(err) || isStale()) return;
      throw err;
    } finally {
      signal?.removeEventListener("abort", onExternalAbort);
      if (tabAbortRef.current === controller) {
        tabAbortRef.current = null;
      }
      if (!silent && reqId === tabReqIdRef.current && !controller.signal.aborted) {
        tabLoading = false;
      }
    }
  };

  const pollLiveTab = async (signal) => {
    if (tab !== "integrations") return;
    if (integrationActionsInFlightRef.current > 0) return;
    await loadIntegrationsTab(false, signal, true, "await");
  };

  const onIntegrationActionComplete = (service) => {
    cancelIntegrationTabRequests(true);
    const normalized = service.trim().toLowerCase();
    clearedTabErrors.push(normalized);
    if (normalized === "plex") librariesErrorCleared = true;
    overviewReloads += 1;
  };

  return {
    get integrations() {
      return integrations;
    },
    get tabLoading() {
      return tabLoading;
    },
    get overviewReloads() {
      return overviewReloads;
    },
    get clearedTabErrors() {
      return clearedTabErrors;
    },
    get librariesErrorCleared() {
      return librariesErrorCleared;
    },
    get actionsInFlight() {
      return integrationActionsInFlightRef.current;
    },
    get currentGeneration() {
      return integrationGenRef.current;
    },
    setTab(next) {
      tab = next;
    },
    setIntegrations,
    integrationCoordinator,
    loadIntegrationsTab,
    pollLiveTab,
    onIntegrationActionComplete,
  };
}

let server;
let apiMod;
let IntegrationsTab;
const REAL_FETCH = globalThis.fetch;

before(async () => {
  server = await createServer({
    root: frontendRoot,
    server: { middlewareMode: true, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true },
    appType: "custom",
    logLevel: "silent",
  });
  const i18nMod = await server.ssrLoadModule("./src/i18n.ts");
  await i18nMod.default.changeLanguage("en");
  apiMod = await server.ssrLoadModule("./src/api.ts");
  ({ default: IntegrationsTab } = await server.ssrLoadModule("./src/pages/admin/IntegrationsTab.tsx"));
});

after(async () => {
  globalThis.fetch = REAL_FETCH;
  await server?.close();
});

describe("Integration poll and operator action shared abort & generation coordination", () => {
  beforeEach(() => {
    apiMod.clearApiCache();
    globalThis.fetch = REAL_FETCH;
  });

  it("wires shared generation & abort coordination between Admin.tsx and IntegrationsTab.tsx", () => {
    const adminSrc = readSrc("pages/Admin.tsx");
    const tabSrc = readSrc("pages/admin/IntegrationsTab.tsx");

    assert.match(
      adminSrc,
      /const integrationGenRef = useRef\(0\);/,
      "Admin.tsx must track a shared integrationGenRef counter",
    );
    assert.match(
      adminSrc,
      /const integrationActionsInFlightRef = useRef\(0\);/,
      "Admin.tsx must track in-flight integration operator actions",
    );
    assert.match(
      adminSrc,
      /if \(current === "integrations" && integrationActionsInFlightRef\.current > 0\) return;/,
      "pollLiveTab must suppress background ticks while an integration action or force refresh is in flight",
    );
    assert.match(
      adminSrc,
      /integrationCoordinator=\{integrationCoordinator\}/,
      "Admin.tsx must pass integrationCoordinator to IntegrationsTab",
    );
    assert.match(
      adminSrc,
      /const onIntegrationActionComplete = useCallback\([\s\S]*?cancelIntegrationTabRequests\(true\)/,
      "onIntegrationActionComplete must cancel in-flight integration polls and advance generation",
    );
    assert.match(
      tabSrc,
      /await api\.integrations\(true, \{ signal: controller\.signal \}\)/,
      "IntegrationsTab force refresh must pass AbortSignal to api.integrations",
    );
    assert.match(
      tabSrc,
      /forceRefreshAbortRef\.current\?\.abort\(\)/,
      "IntegrationsTab must abort in-flight force refresh on unmount or superseding action",
    );
  });

  it("aborts an in-flight background poll when Test Now, Maintenance toggle, or Reset Breaker starts and ignores late/detached poll responses", async () => {
    const fetchHarness = createAbortAwareFetchHarness();
    globalThis.fetch = fetchHarness.fetchMock;

    const initial = {
      radarr: {
        configured: true,
        reachable: false,
        maintenance: false,
        checked_at: "2026-12-24T10:00:00Z",
        circuit_breaker: { state: "open", failures: 3, threshold: 3, retry_after_seconds: 0 },
      },
    };
    const admin = createAdminIntegrationHarness(apiMod, initial);
    const toasts = [];
    const mounted = mountComponent(IntegrationsTab, {
      integrations: admin.integrations,
      lang: "en",
      onSetIntegrations: admin.setIntegrations,
      onMarkLoaded: () => {},
      onReloadOverview: () => {},
      onIntegrationActionComplete: admin.onIntegrationActionComplete,
      integrationCoordinator: admin.integrationCoordinator,
      onToast: (t) => toasts.push(t),
    });

    try {
      // 1. Start a slow background poll
      const pollPromise = admin.pollLiveTab(new AbortController().signal);
      assert.equal(fetchHarness.calls.length, 1);
      const pollCall = fetchHarness.calls[0];
      assert.ok(pollCall.url.endsWith("/status/integrations"));
      assert.equal(pollCall.signal.aborted, false);

      // 2. Click "Test now" while poll is in flight -> poll must be aborted immediately
      const testBtn = findElements(mounted.tree, (el) => el.type === "button").find((b) =>
        collectText(b).includes("Test now"),
      );
      assert.ok(testBtn, "Test now button must exist");
      const testPromise = testBtn.props.onClick();

      assert.equal(pollCall.signal.aborted, true, "starting Test Now must abort in-flight poll");
      await pollPromise;

      // While Test Now is in flight, a background usePolling tick must be suppressed
      assert.equal(admin.actionsInFlight, 1);
      await admin.pollLiveTab(new AbortController().signal);
      assert.equal(
        fetchHarness.calls.filter((c) => c.method === "GET" && c.url.includes("/status/integrations")).length,
        1,
        "pollLiveTab must not start a new GET poll while Test Now is in flight",
      );

      // Resolve Test Now with fresh healthy state
      const testCall = fetchHarness.calls.find((c) => c.method === "POST");
      assert.ok(testCall, "Test Now must issue POST request");
      testCall.resolve({
        ok: true,
        service: "radarr",
        configured: true,
        reachable: true,
        maintenance: false,
        latency_ms: 28,
        checked_at: "2026-12-24T10:00:05Z",
        circuit_breaker: { state: "closed", failures: 0, threshold: 3, retry_after_seconds: 0 },
      });
      await testPromise;
      await flushMicrotasks();

      assert.equal(admin.integrations.radarr.reachable, true);
      assert.equal(admin.integrations.radarr.latency_ms, 28);
      assert.equal(admin.actionsInFlight, 0, "in-flight action count must return to 0");
      assert.equal(admin.overviewReloads, 1, "onIntegrationActionComplete must reload overview");
      assert.deepEqual(admin.clearedTabErrors, ["radarr"]);

      // 3. Verify a detached/non-aborting poll promise started before Reset Breaker is also ignored
      const origIntegrations = apiMod.api.integrations;
      let resolveDetachedPoll;
      apiMod.api.integrations = () =>
        new Promise((resolve) => {
          resolveDetachedPoll = resolve;
        });

      try {
        mounted.rerender({
          integrations: {
            radarr: {
              configured: true,
              reachable: false,
              maintenance: false,
              checked_at: "2026-12-24T10:01:00Z",
              circuit_breaker: { state: "open", failures: 3, threshold: 3, retry_after_seconds: 0 },
            },
          },
          lang: "en",
          onSetIntegrations: admin.setIntegrations,
          onMarkLoaded: () => {},
          onReloadOverview: () => {},
          onIntegrationActionComplete: admin.onIntegrationActionComplete,
          integrationCoordinator: admin.integrationCoordinator,
          onToast: (t) => toasts.push(t),
        });

        const detachedPollPromise = admin.pollLiveTab(new AbortController().signal);
        const resetBtn = findElements(mounted.tree, (el) => el.type === "button").find((b) =>
          collectText(b).includes("Reset"),
        );
        assert.ok(resetBtn, "Reset breaker button must exist");

        const resetPromise = resetBtn.props.onClick({ currentTarget: { nextElementSibling: null, closest: () => null } });
        const resetCall = fetchHarness.calls.filter((c) => c.method === "POST").at(-1);
        resetCall.resolve({
          ok: true,
          service: "radarr",
          status: {
            configured: true,
            reachable: true,
            maintenance: false,
            latency_ms: 19,
            checked_at: "2026-12-24T10:01:05Z",
            circuit_breaker: { state: "closed", failures: 0, threshold: 3, retry_after_seconds: 0 },
          },
        });
        await resetPromise;
        await flushMicrotasks();
        assert.equal(admin.integrations.radarr.reachable, true);

        // Detached poll resolves late with stale pre-reset state -> must be discarded!
        resolveDetachedPoll({
          radarr: {
            configured: true,
            reachable: false,
            maintenance: false,
            checked_at: "2026-12-24T10:00:59Z",
            circuit_breaker: { state: "open", failures: 3, threshold: 3, retry_after_seconds: 30 },
          },
        });
        await detachedPollPromise;

        assert.equal(
          admin.integrations.radarr.reachable,
          true,
          "late detached poll response must not overwrite completed Reset Breaker state",
        );
        assert.equal(admin.integrations.radarr.circuit_breaker.state, "closed");
      } finally {
        apiMod.api.integrations = origIntegrations;
      }
    } finally {
      mounted.unmount();
    }
  });

  it("aborts force refresh cleanly on unmount/tab switch without overwriting state or showing an error toast", async () => {
    const fetchHarness = createAbortAwareFetchHarness();
    globalThis.fetch = fetchHarness.fetchMock;

    const initial = {
      plex: {
        configured: true,
        reachable: true,
        maintenance: false,
        latency_ms: 15,
        checked_at: "2026-12-24T10:00:00Z",
        circuit_breaker: { state: "closed", failures: 0, threshold: 3, retry_after_seconds: 0 },
      },
    };
    const admin = createAdminIntegrationHarness(apiMod, initial);
    const toasts = [];
    const mounted = mountComponent(IntegrationsTab, {
      integrations: admin.integrations,
      lang: "en",
      onSetIntegrations: admin.setIntegrations,
      onMarkLoaded: () => {},
      onReloadOverview: () => {},
      onIntegrationActionComplete: admin.onIntegrationActionComplete,
      integrationCoordinator: admin.integrationCoordinator,
      onToast: (t) => toasts.push(t),
    });

    const forceBtn = findElements(mounted.tree, (el) => el.type === "button").find((b) =>
      collectText(b).includes("Force refresh"),
    );
    assert.ok(forceBtn, "Force refresh button must exist");

    const forcePromise = forceBtn.props.onClick();
    assert.equal(fetchHarness.calls.length, 1);
    const forceCall = fetchHarness.calls[0];
    assert.ok(forceCall.url.includes("/status/integrations?force=true"));
    assert.equal(forceCall.signal.aborted, false);
    assert.equal(admin.actionsInFlight, 1);

    // Switch tab / unmount IntegrationsTab while force refresh is in flight
    mounted.unmount();
    await forcePromise;
    await flushMicrotasks();

    assert.equal(forceCall.signal.aborted, true, "unmount must abort in-flight force refresh");
    assert.equal(fetchHarness.active.size, 0, "no active fetch should remain after unmount");
    assert.equal(admin.actionsInFlight, 0, "in-flight action count must reset after aborted force refresh");
    assert.equal(toasts.length, 0, "aborted force refresh must not show an error toast");
    assert.equal(admin.integrations.plex.latency_ms, 15, "aborted force refresh must not mutate state");
  });

  it("coordinates top-bar manual refresh with tab force refresh and maintenance toggles", async () => {
    const fetchHarness = createAbortAwareFetchHarness();
    globalThis.fetch = fetchHarness.fetchMock;

    const initial = {
      plex: {
        configured: true,
        reachable: true,
        maintenance: false,
        latency_ms: 20,
        checked_at: "2026-12-24T10:00:00Z",
        circuit_breaker: { state: "closed", failures: 0, threshold: 3, retry_after_seconds: 0 },
      },
    };
    const admin = createAdminIntegrationHarness(apiMod, initial);
    const toasts = [];
    const mounted = mountComponent(IntegrationsTab, {
      integrations: admin.integrations,
      lang: "en",
      onSetIntegrations: admin.setIntegrations,
      onMarkLoaded: () => {},
      onReloadOverview: () => {},
      onIntegrationActionComplete: admin.onIntegrationActionComplete,
      integrationCoordinator: admin.integrationCoordinator,
      onToast: (t) => toasts.push(t),
    });

    try {
      // 1. Start tab-level Force Refresh, then trigger top-bar manual refresh (loadTab("integrations", true))
      const forceBtn = findElements(mounted.tree, (el) => el.type === "button").find((b) =>
        collectText(b).includes("Force refresh"),
      );
      const forcePromise = forceBtn.props.onClick();
      const forceCall = fetchHarness.calls[0];
      assert.equal(forceCall.signal.aborted, false);

      const manualRefreshPromise = admin.loadIntegrationsTab(true, undefined, false);
      assert.equal(
        forceCall.signal.aborted,
        true,
        "top-bar manual refresh must abort a competing tab force refresh",
      );
      await forcePromise;
      await flushMicrotasks();
      assert.equal(toasts.length, 0, "aborted tab force refresh must not emit an error toast");

      const manualCall = fetchHarness.calls[1];
      assert.ok(manualCall && manualCall.url.includes("/status/integrations?force=true"));
      assert.equal(manualCall.signal.aborted, false);
      assert.equal(admin.tabLoading, true);

      // 2. While top-bar manual refresh is in flight, toggle Maintenance -> aborts manual refresh and clears tabLoading
      const switchEl = findElements(
        mounted.tree,
        (el) => typeof el.props?.onChange === "function" && typeof el.props?.checked === "boolean",
      )[0];
      assert.ok(switchEl, "Maintenance Switch must exist");
      const togglePromise = switchEl.props.onChange(true);

      assert.equal(
        manualCall.signal.aborted,
        true,
        "starting Maintenance toggle must abort competing top-bar manual refresh",
      );
      assert.equal(admin.tabLoading, false, "aborting manual refresh must clear tabLoading");
      await manualRefreshPromise;

      const toggleCall = fetchHarness.calls.find((c) => c.method === "PATCH");
      assert.ok(toggleCall, "Maintenance toggle must issue PATCH request");
      toggleCall.resolve({
        ok: true,
        service: "plex",
        status: {
          configured: true,
          reachable: false,
          maintenance: true,
          checked_at: "2026-12-24T10:02:00Z",
          circuit_breaker: { state: "closed", failures: 0, threshold: 3, retry_after_seconds: 0 },
        },
      });
      await togglePromise;
      await flushMicrotasks();

      assert.equal(admin.integrations.plex.maintenance, true);
      assert.equal(admin.librariesErrorCleared, true, "Plex maintenance toggle must clear librariesError");
      assert.equal(admin.overviewReloads, 1);
    } finally {
      mounted.unmount();
    }
  });
});
