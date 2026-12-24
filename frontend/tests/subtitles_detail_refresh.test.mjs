import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createServer } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FRONTEND_ROOT = path.resolve(__dirname, "..");

if (!globalThis.document) {
  globalThis.document = { documentElement: { lang: "en" } };
}
if (!globalThis.window) {
  globalThis.window = {
    location: { pathname: "/", origin: "http://localhost" },
    addEventListener() {},
    removeEventListener() {},
  };
}

const server = await createServer({
  root: FRONTEND_ROOT,
  server: { middlewareMode: true, hmr: false, ws: false },
  optimizeDeps: { noDiscovery: true },
  appType: "custom",
  logLevel: "silent",
});

const i18nMod = await server.ssrLoadModule("/src/i18n.ts");
const apiMod = await server.ssrLoadModule("/src/api.ts");
const subtitlesMod = await server.ssrLoadModule("/src/pages/Subtitles.tsx");

const i18n = i18nMod.default;
const { api, clearApiCache, isAbortError, peekApiCache, subtitleLookupCacheKey } = apiMod;
const { resolveSubtitleErrorMessage } = subtitlesMod;

const REAL_FETCH = globalThis.fetch;

test.beforeEach(() => {
  clearApiCache();
});

test.after(async () => {
  globalThis.fetch = REAL_FETCH;
  await server.close();
});

function createDeferredFetchHarness() {
  const calls = [];
  const active = new Set();

  const fetchMock = (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url;
    const method = (init.method ?? "GET").toUpperCase();
    const signal = init.signal;
    const record = {
      url,
      method,
      body: init.body ? JSON.parse(String(init.body)) : null,
      signal,
      aborted: false,
      resolve: null,
      reject: null,
    };
    calls.push(record);
    active.add(record);

    return new Promise((resolve, reject) => {
      record.resolve = (payload, status = 200) => {
        active.delete(record);
        resolve({
          ok: status >= 200 && status < 300,
          status,
          headers: new Headers({ "content-type": "application/json" }),
          json: async () => payload,
          text: async () => JSON.stringify(payload),
        });
      };
      record.reject = (err) => {
        active.delete(record);
        reject(err);
      };

      const onAbort = () => {
        record.aborted = true;
        active.delete(record);
        const abortErr = new DOMException("The operation was aborted.", "AbortError");
        reject(abortErr);
      };
      if (signal?.aborted) {
        onAbort();
      } else {
        signal?.addEventListener("abort", onAbort, { once: true });
      }
    });
  };

  return { fetchMock, calls, active };
}

function flushMicrotasks() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function createDetailRefreshController(t) {
  const state = {
    selected: null,
    scope: null,
    lookup: null,
    lookupLoading: false,
    lookupError: null,
    mine: null,
    mineError: null,
    refreshing: false,
  };
  const lookupSeqRef = { current: 0 };
  const lookupAbortRef = { current: null };
  const lookupRef = { current: null };

  const fetchMine = async (force = false) => {
    try {
      const res = await api.mySubtitles(force ? { force: true } : undefined);
      state.mine = res;
      state.mineError = null;
    } catch (err) {
      if (isAbortError(err)) return;
      state.mineError = resolveSubtitleErrorMessage(err, t, t("subtitles.loadFailed"));
    }
  };

  const fetchLookup = async (target, targetScope, options) => {
    if (target.media_type === "show" && targetScope == null) return;
    const preserveExisting = options?.preserveExisting === true;
    const force = options?.force === true;
    const lookupTarget = {
      media_type: target.media_type,
      title: target.title,
      year: target.year,
      tmdb_id: target.tmdb_id,
      tvdb_id: target.tvdb_id,
      season: target.media_type === "show" && targetScope !== "all" ? targetScope : null,
    };
    const cached = !force ? peekApiCache(subtitleLookupCacheKey(lookupTarget)) : undefined;
    const hasCached = cached !== undefined;
    const showSkeleton = !hasCached && (!preserveExisting || lookupRef.current === null);
    lookupAbortRef.current?.abort();
    const controller = new AbortController();
    lookupAbortRef.current = controller;
    const seq = ++lookupSeqRef.current;
    if (hasCached) {
      lookupRef.current = cached;
      state.lookup = cached;
      state.lookupLoading = false;
    } else {
      if (showSkeleton) {
        state.lookupLoading = true;
      }
      if (!preserveExisting) {
        lookupRef.current = null;
        state.lookup = null;
      }
    }
    state.lookupError = null;
    try {
      const res = await api.lookupSubtitles(lookupTarget, {
        signal: controller.signal,
        force,
        revalidate: "await",
      });
      if (seq === lookupSeqRef.current && !controller.signal.aborted) {
        lookupRef.current = res;
        state.lookup = res;
        state.lookupError = null;
      }
    } catch (err) {
      if (isAbortError(err) || seq !== lookupSeqRef.current) return;
      state.lookupError = resolveSubtitleErrorMessage(err, t, t("subtitles.lookupFailed"));
    } finally {
      if (lookupAbortRef.current === controller) {
        lookupAbortRef.current = null;
      }
      if (seq === lookupSeqRef.current && !controller.signal.aborted) {
        state.lookupLoading = false;
      }
    }
  };

  const refreshActiveView = async () => {
    if (state.selected && (state.selected.media_type !== "show" || state.scope != null)) {
      await Promise.all([
        fetchLookup(state.selected, state.scope, { preserveExisting: true, force: true }),
        fetchMine(true),
      ]);
      return;
    }
    await fetchMine(true);
  };

  const handleManualRefresh = async () => {
    if (state.refreshing) return;
    state.refreshing = true;
    try {
      await refreshActiveView();
    } finally {
      state.refreshing = false;
    }
  };

  const closeSelection = () => {
    lookupAbortRef.current?.abort();
    lookupAbortRef.current = null;
    lookupSeqRef.current++;
    state.selected = null;
    lookupRef.current = null;
    state.lookup = null;
    state.lookupError = null;
    state.lookupLoading = false;
  };

  const pickScope = (nextScope) => {
    lookupAbortRef.current?.abort();
    lookupAbortRef.current = null;
    state.scope = nextScope;
    if (state.selected) {
      return fetchLookup(state.selected, nextScope);
    }
    return Promise.resolve();
  };

  return {
    state,
    lookupAbortRef,
    lookupSeqRef,
    fetchLookup,
    refreshActiveView,
    handleManualRefresh,
    closeSelection,
    pickScope,
  };
}

test("Subtitles.tsx wires fetchLookup, refreshActiveView, handleManualRefresh, PullToRefresh, and in-place error banner", () => {
  const src = fs.readFileSync(path.join(FRONTEND_ROOT, "src/pages/Subtitles.tsx"), "utf8");
  const pickerSrc = fs.readFileSync(path.join(FRONTEND_ROOT, "src/pages/subtitles/SubtitleLibraryPicker.tsx"), "utf8");

  assert.match(
    src,
    /const fetchLookup = useCallback\([\s\S]*?preserveExisting\?: boolean[\s\S]*?lookupAbortRef\.current\?\.abort\(\);[\s\S]*?lookupSeqRef\.current[\s\S]*?api\.lookupSubtitles\([\s\S]*?controller\.signal/,
    "Subtitles.tsx must extract fetchLookup with preserveExisting, abort, and sequence guards",
  );
  assert.match(
    src,
    /const refreshActiveView = useCallback\(async \(\) => \{[\s\S]*?Promise\.all\(\[\s*fetchLookup\(selected,\s*scope,\s*\{\s*preserveExisting:\s*true,\s*force:\s*true\s*\}\),\s*fetchMine\(true\),\s*\]\)/,
    "Subtitles.tsx must define refreshActiveView awaiting fetchLookup(preserveExisting: true, force: true) and fetchMine(true) in parallel when selected",
  );
  assert.match(
    src,
    /peekApiCache<SubtitleLookup>\(subtitleLookupCacheKey\(lookupTarget\)\)/,
    "Subtitles.tsx fetchLookup must check peekApiCache(subtitleLookupCacheKey(lookupTarget)) before showing skeleton",
  );
  assert.match(
    src,
    /onRetryLookup=\{\(\) => \{[\s\S]*?fetchLookup\(selected,\s*scope,\s*\{\s*preserveExisting:\s*true,\s*force:\s*true\s*\}\)/,
    "Subtitles.tsx onRetryLookup must pass force: true to bypass cache",
  );
  assert.match(
    src,
    /const handleManualRefresh = async \(\) => \{[\s\S]*?await refreshActiveView\(\);/,
    "handleManualRefresh must await refreshActiveView()",
  );
  assert.match(
    src,
    /<PullToRefresh onRefresh=\{refreshActiveView\} \/>/,
    "PullToRefresh must reuse refreshActiveView",
  );
  assert.match(
    pickerSrc,
    /lookupLoading \? \(\s*<RowsSkeleton count=\{4\} \/>\s*\) : lookup \? \(\s*<>\s*\{lookupError && \(\s*<InlineErrorBanner/,
    "Detail view must render InlineErrorBanner above existing lookup rows when lookupError occurs after an in-place refresh",
  );
});

test("detail refresh awaits api.lookupSubtitles, preserves loaded rows, and updates episode availability", async () => {
  await i18n.changeLanguage("en");
  const t = i18n.t.bind(i18n);
  const harness = createDeferredFetchHarness();
  globalThis.fetch = harness.fetchMock;

  const ctrl = createDetailRefreshController(t);
  const show = {
    media_type: "show",
    title: "Severance",
    year: 2022,
    tmdb_id: 95396,
    tvdb_id: 371980,
  };
  ctrl.state.selected = show;
  ctrl.state.scope = 1;

  // Initial load clears lookup and shows skeleton
  const initialPromise = ctrl.fetchLookup(show, 1);
  assert.equal(ctrl.state.lookupLoading, true);
  assert.equal(ctrl.state.lookup, null);
  assert.equal(harness.calls.length, 1);
  assert.match(harness.calls[0].url, /\/subtitles\/lookup$/);

  const initialLookup = {
    media_type: "show",
    title: "Severance",
    episodes: [{ season: 1, episode: 1, state: "in_progress" }],
    seasons: [],
  };
  harness.calls[0].resolve(initialLookup);
  await initialPromise;

  assert.equal(ctrl.state.lookupLoading, false);
  assert.deepEqual(ctrl.state.lookup, initialLookup);

  // Trigger manual refresh on detail view
  let settled = false;
  const refreshPromise = ctrl.handleManualRefresh().then(() => {
    settled = true;
  });
  await flushMicrotasks();

  assert.equal(ctrl.state.refreshing, true);
  assert.equal(ctrl.state.lookupLoading, false, "in-place refresh must keep existing rows mounted instead of showing skeleton");
  assert.deepEqual(ctrl.state.lookup, initialLookup, "existing rows must remain intact while lookup is in flight");
  assert.equal(harness.calls.length, 3, "refresh must invoke both POST /subtitles/lookup and GET /subtitles/me");

  const lookupCall = harness.calls.find((c, idx) => idx >= 1 && c.url.endsWith("/subtitles/lookup"));
  const mineCall = harness.calls.find((c, idx) => idx >= 1 && c.url.endsWith("/subtitles/me"));
  assert.ok(lookupCall, "lookup call must be started");
  assert.ok(mineCall, "mySubtitles call must be started");

  // Even after GET /subtitles/me finishes, refresh must keep spinning until lookup settles
  mineCall.resolve({ configured: true, requests: [] });
  await flushMicrotasks();
  assert.equal(settled, false, "refreshActiveView must still await api.lookupSubtitles");
  assert.equal(ctrl.state.refreshing, true, "refresh spinner must remain active until lookup resolves");

  const updatedLookup = {
    media_type: "show",
    title: "Severance",
    episodes: [{ season: 1, episode: 1, state: "has_subtitle" }],
    seasons: [],
  };
  lookupCall.resolve(updatedLookup);
  await refreshPromise;

  assert.equal(settled, true);
  assert.equal(ctrl.state.refreshing, false);
  assert.deepEqual(ctrl.state.lookup, updatedLookup);
  assert.equal(ctrl.state.lookupError, null);
});

test("list-view refresh (!selected) awaits only fetchMine(true) without calling lookupSubtitles", async () => {
  await i18n.changeLanguage("en");
  const t = i18n.t.bind(i18n);
  const harness = createDeferredFetchHarness();
  globalThis.fetch = harness.fetchMock;

  const ctrl = createDetailRefreshController(t);
  const refreshPromise = ctrl.handleManualRefresh();
  await flushMicrotasks();

  assert.equal(harness.calls.length, 1);
  assert.match(harness.calls[0].url, /\/subtitles\/me$/);
  harness.calls[0].resolve({ configured: true, requests: [] });
  await refreshPromise;
  assert.equal(ctrl.state.refreshing, false);
});

test("navigating back (closeSelection) or switching seasons (pickScope) mid-refresh aborts old lookup and settles cleanly", async () => {
  await i18n.changeLanguage("en");
  const t = i18n.t.bind(i18n);
  const harness = createDeferredFetchHarness();
  globalThis.fetch = harness.fetchMock;

  const ctrl = createDetailRefreshController(t);
  const show = {
    media_type: "show",
    title: "Severance",
    year: 2022,
    tmdb_id: 95396,
    tvdb_id: 371980,
  };
  ctrl.state.selected = show;
  ctrl.state.scope = 1;

  // Seed initial loaded state
  const initP = ctrl.fetchLookup(show, 1);
  harness.calls[0].resolve({ media_type: "show", title: "Severance", episodes: [], seasons: [] });
  await initP;

  // Case 1: Switch season mid-refresh
  const refresh1 = ctrl.handleManualRefresh();
  await flushMicrotasks();
  const refresh1Lookup = harness.calls[1];
  const refresh1Mine = harness.calls[2];

  const season2Promise = ctrl.pickScope(2);
  await flushMicrotasks();

  assert.equal(refresh1Lookup.aborted, true, "switching season must abort in-flight detail refresh lookup");
  assert.equal(ctrl.state.lookupError, null, "aborted refresh must not set lookupError");
  assert.equal(ctrl.state.lookupLoading, true, "new season lookup must show skeleton");
  assert.equal(ctrl.state.lookup, null, "new season lookup must clear previous season rows");

  refresh1Mine.resolve({ configured: true, requests: [] });
  await refresh1;
  assert.equal(ctrl.state.refreshing, false, "manual refresh must settle cleanly after season switch abort");

  const season2Lookup = harness.calls[3];
  assert.equal(season2Lookup.body.season, 2);
  season2Lookup.resolve({ media_type: "show", title: "Severance", episodes: [{ season: 2, episode: 1, state: "requestable" }], seasons: [] });
  await season2Promise;
  assert.equal(ctrl.state.lookupLoading, false);

  // Case 2: Tap Back (closeSelection) mid-refresh
  const refresh2 = ctrl.handleManualRefresh();
  await flushMicrotasks();
  const refresh2Lookup = harness.calls[4];
  const refresh2Mine = harness.calls[5];

  ctrl.closeSelection();
  assert.equal(refresh2Lookup.aborted, true, "closeSelection must abort in-flight detail refresh lookup");
  assert.equal(ctrl.state.lookupError, null, "aborted refresh must not surface an error after closeSelection");

  refresh2Mine.resolve({ configured: true, requests: [] });
  await refresh2;
  assert.equal(ctrl.state.refreshing, false, "manual refresh must settle cleanly after closeSelection");
});

test("in-place refresh error preserves loaded rows and shows skeleton when retrying from null lookup", async () => {
  await i18n.changeLanguage("en");
  const t = i18n.t.bind(i18n);
  const harness = createDeferredFetchHarness();
  globalThis.fetch = harness.fetchMock;

  const ctrl = createDetailRefreshController(t);
  const movie = {
    media_type: "movie",
    title: "Dune",
    year: 2021,
    tmdb_id: 438631,
    tvdb_id: null,
  };
  ctrl.state.selected = movie;
  ctrl.state.scope = null;

  // Initial load fails -> lookup stays null and lookupError is set
  const initialFail = ctrl.fetchLookup(movie, null);
  harness.calls[0].resolve({ detail: "Upstream down", error_code: "upstream_unavailable" }, 502);
  await initialFail;

  assert.equal(ctrl.state.lookup, null);
  assert.equal(ctrl.state.lookupLoading, false);
  assert.equal(ctrl.state.lookupError, t("subtitles.errors.upstream_unavailable"));

  // Refreshing while lookup === null must show skeleton loader
  const retryFromNull = ctrl.handleManualRefresh();
  await flushMicrotasks();
  assert.equal(ctrl.state.lookupLoading, true, "refreshing when lookup is null must show skeleton loader");
  assert.equal(ctrl.state.lookupError, null);

  const loadedMovie = {
    media_type: "movie",
    title: "Dune",
    episodes: [{ season: null, episode: null, state: "requestable" }],
    seasons: [],
  };
  harness.calls[1].resolve(loadedMovie);
  harness.calls[2].resolve({ configured: true, requests: [] });
  await retryFromNull;

  assert.equal(ctrl.state.lookupLoading, false);
  assert.deepEqual(ctrl.state.lookup, loadedMovie);

  // Subsequent in-place refresh fails -> preserves loadedMovie and sets lookupError
  const failInPlace = ctrl.handleManualRefresh();
  await flushMicrotasks();
  assert.equal(ctrl.state.lookupLoading, false, "in-place refresh must not show skeleton when lookup is populated");

  harness.calls[3].reject(new TypeError("Failed to fetch"));
  harness.calls[4].resolve({ configured: true, requests: [] });
  await failInPlace;

  assert.deepEqual(ctrl.state.lookup, loadedMovie, "loaded rows must remain mounted on refresh error");
  assert.equal(ctrl.state.lookupError, t("common.offlineBanner"));
  assert.equal(ctrl.state.refreshing, false);
});

test("toggling seasons in Subtitles.tsx reuses cached lookups with zero duplicate fetches while explicit refresh bypasses cache", async () => {
  await i18n.changeLanguage("en");
  const t = i18n.t.bind(i18n);
  const harness = createDeferredFetchHarness();
  globalThis.fetch = harness.fetchMock;

  const ctrl = createDetailRefreshController(t);
  const show = {
    media_type: "show",
    title: "Severance",
    year: 2022,
    tmdb_id: 95396,
    tvdb_id: 371980,
  };
  ctrl.state.selected = show;
  ctrl.state.scope = 1;

  const s1Payload = {
    media_type: "show",
    title: "Severance",
    episodes: [{ season: 1, episode: 1, state: "requestable" }],
    seasons: [],
  };
  const s2Payload = {
    media_type: "show",
    title: "Severance",
    episodes: [{ season: 2, episode: 1, state: "available" }],
    seasons: [],
  };

  // Cold Season 1 lookup -> 1 network request
  const pS1 = ctrl.fetchLookup(show, 1);
  assert.equal(ctrl.state.lookupLoading, true);
  assert.equal(harness.calls.length, 1);
  harness.calls[0].resolve(s1Payload);
  await pS1;
  assert.equal(ctrl.state.lookupLoading, false);
  assert.deepEqual(ctrl.state.lookup, s1Payload);

  // Switch to Season 2 (cold) -> 2 network requests total
  const pS2 = ctrl.pickScope(2);
  assert.equal(ctrl.state.lookupLoading, true);
  assert.equal(harness.calls.length, 2);
  harness.calls[1].resolve(s2Payload);
  await pS2;
  assert.equal(ctrl.state.lookupLoading, false);
  assert.deepEqual(ctrl.state.lookup, s2Payload);

  // Revisit Season 1 -> immediate hydration from cache, no skeleton, 0 new network calls
  const pS1Again = ctrl.pickScope(1);
  assert.equal(ctrl.state.lookupLoading, false, "cached season revisit must not flash skeleton");
  assert.deepEqual(ctrl.state.lookup, s1Payload, "cached season revisit must hydrate immediately");
  await pS1Again;
  assert.equal(harness.calls.length, 2, "revisiting Season 1 within TTL must issue 0 network requests");

  // Revisit Season 2 -> immediate hydration from cache, 0 new network calls
  const pS2Again = ctrl.pickScope(2);
  assert.equal(ctrl.state.lookupLoading, false);
  assert.deepEqual(ctrl.state.lookup, s2Payload);
  await pS2Again;
  assert.equal(harness.calls.length, 2, "revisiting Season 2 within TTL must issue 0 network requests");

  // Explicit manual refresh must bypass cache with force: true and hit network
  const refreshP = ctrl.handleManualRefresh();
  await flushMicrotasks();
  const forcedLookup = harness.calls.find((c, idx) => idx >= 2 && c.url.endsWith("/subtitles/lookup"));
  const forcedMine = harness.calls.find((c, idx) => idx >= 2 && c.url.endsWith("/subtitles/me"));
  assert.ok(forcedLookup, "manual refresh must bypass POST cache and refetch /subtitles/lookup");
  assert.ok(forcedMine, "manual refresh must refetch /subtitles/me");
  const updatedS2 = {
    ...s2Payload,
    episodes: [{ season: 2, episode: 1, state: "in_progress" }],
  };
  forcedLookup.resolve(updatedS2);
  forcedMine.resolve({ configured: true, requests: [] });
  await refreshP;
  assert.deepEqual(ctrl.state.lookup, updatedS2);
});
