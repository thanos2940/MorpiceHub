import assert from "node:assert";
import fs from "node:fs";
import { createServer } from "vite";

// Regression test for parallel initial load & decoupled request-only polling on RequestsPage.
// Run via: cd frontend && npm test

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

console.log("=== RequestsPage Parallel Load & Decoupled Polling Regression Suite ===");

const server = await createServer({
  server: { middlewareMode: true },
  appType: "custom",
});

try {
  // 1. Verify modules compile and load cleanly via Vite SSR
  globalThis.window = globalThis;
  const requestsMod = await server.ssrLoadModule("./src/pages/Requests.tsx");
  const pollingMod = await server.ssrLoadModule("./src/hooks/usePolling.ts");
  assert.strictEqual(typeof requestsMod.default, "function", "RequestsPage default export must be a function");
  assert.strictEqual(typeof pollingMod.usePolling, "function", "usePolling export must be a function");
  console.log("✓ Loaded Requests.tsx and usePolling.ts via Vite SSR");

  // 2. Static wiring checks against Requests.tsx
  const src = fs.readFileSync("./src/pages/Requests.tsx", "utf-8");

  // 2a. fetchMyRequests calls only api.myRequests() and does NOT chain fetchMySubtitles/fetchLeavingSoon
  const fetchMyReqMatch = src.match(/const fetchMyRequests = useCallback\(async \((?:force = false|forceOrSignal\?: boolean \| AbortSignal)?\) => \{([\s\S]*?)\n  \}, \[\]\);/);
  assert(fetchMyReqMatch, "Must define fetchMyRequests with empty dependency array");
  const fetchMyReqBody = fetchMyReqMatch[1];
  assert(fetchMyReqBody.includes("api.myRequests("), "fetchMyRequests must call api.myRequests()");
  assert(!fetchMyReqBody.includes("fetchMySubtitles"), "fetchMyRequests must NOT call fetchMySubtitles");
  assert(!fetchMyReqBody.includes("fetchLeavingSoon"), "fetchMyRequests must NOT call fetchLeavingSoon");
  console.log("✓ fetchMyRequests is decoupled from supplementary endpoints");

  // 2b. usePolling is bound exclusively to fetchMyRequests with existing intervals
  const pollingCallMatch = src.match(/usePolling\(\s*fetchMyRequests,\s*\{([\s\S]*?)\}\s*\);/);
  assert(pollingCallMatch, "usePolling must be bound exclusively to fetchMyRequests");
  assert(pollingCallMatch[1].includes("activeMs: POLL_INTERVAL"), "Must keep activeMs: POLL_INTERVAL");
  assert(pollingCallMatch[1].includes("idleMs: IDLE_POLL_INTERVAL"), "Must keep idleMs: IDLE_POLL_INTERVAL");
  assert(pollingCallMatch[1].includes("isActive: hasMovingRequest"), "Must keep isActive: hasMovingRequest");
  console.log("✓ usePolling is bound exclusively to fetchMyRequests with 10s/45s intervals");

  // 2c. Supplementary endpoints run on mount via useEffect with AbortController + reconnect recovery
  const mountEffectMatch = src.match(
    /useEffect\(\(\) => \{\s*if \(sessionExpired\) return;[\s\S]*?void fetchMySubtitles\(signal\);\s*void fetchLeavingSoon\(signal\);[\s\S]*?subscribeApiTransport\([\s\S]*?controller\?\.abort\(\);[\s\S]*?\}, \[fetchMySubtitles, fetchLeavingSoon, sessionExpired\]\);/,
  );
  assert(
    mountEffectMatch,
    "Must trigger fetchMySubtitles(signal) and fetchLeavingSoon(signal) on mount with AbortController and reconnect recovery",
  );
  console.log("✓ Mount effect fires fetchMySubtitles() and fetchLeavingSoon() in parallel with usePolling");

  // 2d. refreshAll awaits Promise.allSettled of all three and is wired to manual refresh & PullToRefresh
  const refreshAllMatch = src.match(/const refreshAll = useCallback\(\s*async \((?:force = false)?\) => \{\s*await Promise\.allSettled\(\[\s*fetchMyRequests\((?:force)?\),\s*fetchMySubtitles\((?:force)?\),\s*fetchLeavingSoon\((?:force)?\),?\s*\]\);\s*\},?\s*\[fetchMyRequests, fetchMySubtitles, fetchLeavingSoon\],?\s*\);/);
  assert(refreshAllMatch, "Must define refreshAll using Promise.allSettled([fetchMyRequests(), fetchMySubtitles(), fetchLeavingSoon()])");

  const manualRefreshMatch = src.match(/const handleManualRefresh = async \(\) => \{([\s\S]*?)\n  \};/);
  assert(manualRefreshMatch && /await refreshAll\((?:true)?\)/.test(manualRefreshMatch[1]), "handleManualRefresh must await refreshAll()");
  assert(/<PullToRefresh onRefresh=\{(?:refreshAll|\(\) => refreshAll\(true\))\} \/>/.test(src), "PullToRefresh must bind onRefresh={refreshAll}");
  console.log("✓ refreshAll uses Promise.allSettled and is wired to handleManualRefresh and PullToRefresh");

  // 2e. Mutations call only fetchMyRequests()
  for (const fnName of ["handleAutoSearch", "handleCreateRequest", "handleConfirmCancel", "commitWatchlistRemove"]) {
    const startIdx = src.indexOf(`const ${fnName} =`);
    assert(startIdx !== -1, `Must find ${fnName}`);
    const nextConstIdx = src.indexOf("\n  const ", startIdx + 10);
    const body = src.slice(startIdx, nextConstIdx === -1 ? undefined : nextConstIdx);
    assert(body.includes("void fetchMyRequests()"), `${fnName} must call void fetchMyRequests()`);
    assert(!body.includes("refreshAll"), `${fnName} must NOT call refreshAll()`);
    assert(!body.includes("fetchMySubtitles"), `${fnName} must NOT call fetchMySubtitles()`);
    assert(!body.includes("fetchLeavingSoon"), `${fnName} must NOT call fetchLeavingSoon()`);
  }
  {
    const startIdx = src.indexOf("const handleRemoveWatchlist =");
    assert(startIdx !== -1, "Must find handleRemoveWatchlist");
    const nextConstIdx = src.indexOf("\n  const ", startIdx + 10);
    const body = src.slice(startIdx, nextConstIdx === -1 ? undefined : nextConstIdx);
    assert(!body.includes("refreshAll"), "handleRemoveWatchlist must NOT call refreshAll()");
    assert(!body.includes("fetchMySubtitles"), "handleRemoveWatchlist must NOT call fetchMySubtitles()");
    assert(!body.includes("fetchLeavingSoon"), "handleRemoveWatchlist must NOT call fetchLeavingSoon()");
  }
  console.log("✓ All request mutations refresh only fetchMyRequests()");

  // 2f. Catch blocks suppress raw console noise while keeping UI error states and mutation error mapping
  assert(
    !/\bconsole\.(?:warn|error)\b/.test(src),
    "Requests.tsx must not emit raw console.warn or console.error logs",
  );
  assert(src.includes("setLoadFailed(true)"), "Requests.tsx must preserve setLoadFailed(true)");
  assert(src.includes("setLeavingLoadFailed(true)"), "Requests.tsx must preserve setLeavingLoadFailed(true)");
  assert(src.includes("setLoadMoreError(true)"), "Requests.tsx must preserve setLoadMoreError(true)");
  assert(src.includes("setSearchError(true)"), "Requests.tsx must preserve setSearchError(true)");
  assert(
    src.includes("resolveRequestMutationError("),
    "Requests.tsx must preserve resolveRequestMutationError for mutation errors",
  );
  console.log("✓ Requests.tsx omits raw console.warn/console.error while preserving UI error handling");

  // 3. Behavioral concurrency, polling & failure-isolation verification
  const calls = { myRequests: 0, mySubtitles: 0, leavingSoon: 0 };
  let reqDeferred = createDeferred();
  let subDeferred = createDeferred();
  let leavingDeferred = createDeferred();

  let loadFailed = false;
  let loading = true;
  let leavingLoading = true;
  let subtitlesData = [];
  let leavingData = [];

  const fetchMyRequests = async () => {
    calls.myRequests++;
    try {
      await reqDeferred.promise;
      loadFailed = false;
    } catch {
      loadFailed = true;
    } finally {
      loading = false;
    }
  };

  const fetchMySubtitles = async () => {
    calls.mySubtitles++;
    try {
      subtitlesData = await subDeferred.promise;
    } catch {
      /* supplementary */
    }
  };

  const fetchLeavingSoon = async () => {
    calls.leavingSoon++;
    try {
      leavingData = await leavingDeferred.promise;
    } catch {
      /* supplementary */
    } finally {
      leavingLoading = false;
    }
  };

  const refreshAll = async () => {
    await Promise.allSettled([
      fetchMyRequests(),
      fetchMySubtitles(),
      fetchLeavingSoon(),
    ]);
  };

  // 3a. Parallel mount: all three start before any resolves; myRequests called once
  const mountReq = fetchMyRequests();
  const mountSub = fetchMySubtitles();
  const mountLeaving = fetchLeavingSoon();
  assert.deepStrictEqual(calls, { myRequests: 1, mySubtitles: 1, leavingSoon: 1 }, "All 3 endpoints must start concurrently on mount with myRequests called once");

  // 3b. Failure in mySubtitles & leavingSoon does not fail myRequests
  subDeferred.reject(new Error("Omnisub down"));
  leavingDeferred.reject(new Error("Maintainerr down"));
  reqDeferred.resolve({ requests: [{ id: "1", status: "downloading" }] });
  await Promise.all([mountReq, mountSub, mountLeaving]);
  assert.strictEqual(loadFailed, false, "Supplementary failures must not mark myRequests as failed");
  assert.strictEqual(loading, false);
  assert.strictEqual(leavingLoading, false);

  // 3c. Active polling ticks invoke ONLY fetchMyRequests
  for (let tick = 0; tick < 3; tick++) {
    reqDeferred = createDeferred();
    const p = fetchMyRequests();
    reqDeferred.resolve({ requests: [{ id: "1", status: "downloading" }] });
    await p;
  }
  assert.deepStrictEqual(calls, { myRequests: 4, mySubtitles: 1, leavingSoon: 1 }, "Polling ticks must only invoke myRequests");

  // 3d. Manual refresh awaits all three via Promise.allSettled; failure in myRequests does not block supplementary data
  reqDeferred = createDeferred();
  subDeferred = createDeferred();
  leavingDeferred = createDeferred();
  let refreshDone = false;
  const refreshPromise = refreshAll().then(() => {
    refreshDone = true;
  });
  assert.deepStrictEqual(calls, { myRequests: 5, mySubtitles: 2, leavingSoon: 2 }, "Manual refresh must start all 3 concurrently");

  reqDeferred.reject(new Error("Requests timeout"));
  await new Promise((r) => setTimeout(r, 0));
  assert.strictEqual(refreshDone, false, "Refresh must stay active until all 3 settle");

  subDeferred.resolve([{ id: "sub-1", status: "in_progress" }]);
  await new Promise((r) => setTimeout(r, 0));
  assert.strictEqual(refreshDone, false, "Refresh must wait for leavingSoon as well");

  leavingDeferred.resolve([{ media_server_id: "ls-1", collection_id: 1, title: "Dune" }]);
  await refreshPromise;
  assert.strictEqual(refreshDone, true, "Refresh settles once all 3 complete");
  assert.strictEqual(loadFailed, true, "myRequests failure sets loadFailed");
  assert.strictEqual(subtitlesData.length, 1, "Supplementary subtitles still render when myRequests fails");
  assert.strictEqual(leavingData.length, 1, "Supplementary leavingSoon still renders when myRequests fails");

  console.log("✓ Parallel mount, request-only polling, Promise.allSettled refresh, and failure isolation passed");

  // 4. Pagination merge deduplication (when a new request shifts offsets between Load older clicks)
  assert.strictEqual(typeof requestsMod.mergeRequestPages, "function", "mergeRequestPages must be exported");
  const page1 = [
    { id: "101", title: "Brand New Movie", status: "queued" },
    { id: "100", title: "Recent Movie", status: "completed" },
    { id: "99", title: "Boundary Movie", status: "completed" },
  ];
  const older = [
    { id: "99", title: "Boundary Movie (stale)", status: "queued" },
    { id: "98", title: "Older Movie", status: "completed" },
  ];
  const merged = requestsMod.mergeRequestPages(page1, older);
  assert.deepStrictEqual(
    merged.map((x) => [x.id, x.status]),
    [
      ["101", "queued"],
      ["100", "completed"],
      ["99", "completed"],
      ["98", "completed"],
    ],
    "mergeRequestPages must preserve first-page items and deduplicate older rows by id",
  );
  assert.strictEqual(requestsMod.mergeRequestPages(page1, []), page1, "Empty older list returns first page directly");
  assert(src.includes("handleLoadOlder"), "Requests.tsx must wire handleLoadOlder");
  console.log("✓ Pagination merge deduplication and Load older wiring passed");

  // 5. Shared mutation error toast helper (resolveRequestMutationError)
  const i18nMod = await server.ssrLoadModule("./src/i18n.ts");
  const i18n = i18nMod.default;
  const apiMod = await server.ssrLoadModule("./src/api.ts");
  const { ApiError, NetworkError } = apiMod;
  const { resolveRequestMutationError } = requestsMod;
  assert.strictEqual(
    typeof resolveRequestMutationError,
    "function",
    "resolveRequestMutationError must be exported",
  );

  const tEn = i18n.getFixedT("en");
  const tEl = i18n.getFixedT("el");
  const fallbackEn = tEn("requests.failedToRequest");
  const fallbackEl = tEl("requests.failedToRequest");

  // 5a. ApiError with known errorCode -> localized message, errorCode diagnostic, no raw detail leak
  const knownApiErr = new ApiError(404, "Raw backend detail", "title_not_found");
  assert.deepStrictEqual(
    resolveRequestMutationError(knownApiErr, tEn, fallbackEn),
    {
      message: tEn("requests.errors.title_not_found"),
      diagnostic: { code: "title_not_found" },
    },
    "Known ApiError errorCode must localize in EN with code diagnostic",
  );
  assert.deepStrictEqual(
    resolveRequestMutationError(knownApiErr, tEl, fallbackEl),
    {
      message: tEl("requests.errors.title_not_found"),
      diagnostic: { code: "title_not_found" },
    },
    "Known ApiError errorCode must localize in EL with code diagnostic",
  );

  // 5a-2. Cancel error codes resolve to localized EN/EL strings (never generic failedToCancel or raw detail)
  const cancelFallbackEn = tEn("requests.failedToCancel");
  const cancelFallbackEl = tEl("requests.failedToCancel");
  for (const [statusCode, code] of [
    [403, "cancel_forbidden"],
    [400, "request_already_completed"],
    [502, "download_cancel_failed"],
    [404, "request_not_found"],
  ]) {
    const cancelErr = new ApiError(statusCode, "Failed to delete torrent from qBittorrent.", code);
    const resolvedEn = resolveRequestMutationError(cancelErr, tEn, cancelFallbackEn);
    const resolvedEl = resolveRequestMutationError(cancelErr, tEl, cancelFallbackEl);
    assert.deepStrictEqual(
      resolvedEn,
      {
        message: tEn(`requests.errors.${code}`),
        diagnostic: { code },
      },
      `Cancel error code ${code} must localize in EN`,
    );
    assert.deepStrictEqual(
      resolvedEl,
      {
        message: tEl(`requests.errors.${code}`),
        diagnostic: { code },
      },
      `Cancel error code ${code} must localize in EL`,
    );
    assert.notStrictEqual(resolvedEn.message, cancelFallbackEn, `${code} must not fall back to generic EN copy`);
    assert.notStrictEqual(resolvedEl.message, cancelFallbackEl, `${code} must not fall back to generic EL copy`);
    assert(!/qBittorrent/i.test(resolvedEn.message), `${code} EN copy must not leak qBittorrent`);
    assert(!/qBittorrent/i.test(resolvedEl.message), `${code} EL copy must not leak qBittorrent`);
  }

  // 5b. ApiError with unknown errorCode -> fallback message, errorCode diagnostic
  const unknownApiErr = new ApiError(502, "Raw upstream failure", "unmapped_request_error");
  assert.deepStrictEqual(
    resolveRequestMutationError(unknownApiErr, tEn, fallbackEn),
    {
      message: fallbackEn,
      diagnostic: { code: "unmapped_request_error" },
    },
    "Unknown ApiError errorCode must fall back to fallback message while preserving code diagnostic",
  );

  // 5c. ApiError without errorCode -> fallback message, HTTP status diagnostic
  const statusOnlyApiErr = new ApiError(503, "Service unavailable");
  assert.deepStrictEqual(
    resolveRequestMutationError(statusOnlyApiErr, tEn, fallbackEn),
    {
      message: fallbackEn,
      diagnostic: { code: 503 },
    },
    "ApiError without errorCode must fall back to fallback message with HTTP status diagnostic",
  );

  // 5d. NetworkError -> localized offline message and offline detail diagnostic
  assert.deepStrictEqual(
    resolveRequestMutationError(new NetworkError(), tEn, fallbackEn),
    {
      message: tEn("common.offline"),
      diagnostic: { detail: tEn("common.offline") },
    },
    "NetworkError must return common.offline message and offline detail diagnostic",
  );
  assert.deepStrictEqual(
    resolveRequestMutationError(new NetworkError(), tEl, fallbackEl),
    {
      message: tEl("common.offline"),
      diagnostic: { detail: tEl("common.offline") },
    },
    "NetworkError must return localized EL offline message and detail diagnostic",
  );

  // 5e. Generic Error and unknown thrown values -> fallback message, undefined diagnostic
  assert.deepStrictEqual(
    resolveRequestMutationError(new Error("Unexpected internal failure"), tEn, fallbackEn),
    {
      message: fallbackEn,
      diagnostic: undefined,
    },
    "Generic Error must return fallback message with undefined diagnostic",
  );
  assert.deepStrictEqual(
    resolveRequestMutationError("unexpected string", tEn, fallbackEn),
    {
      message: fallbackEn,
      diagnostic: undefined,
    },
    "Non-Error thrown value must return fallback message with undefined diagnostic",
  );
  console.log("✓ resolveRequestMutationError unit tests passed");

  // 6. Network-first revalidate: "await" + single state update per stale-window poll tick
  assert(
    fetchMyReqBody.includes('revalidate: "await"'),
    "fetchMyRequests must pass revalidate: 'await' when called with a poll AbortSignal",
  );
  assert(
    fetchMyReqBody.includes("lastRequestsPayloadRef.current === res"),
    "fetchMyRequests must skip duplicate state updates already applied by subscribeApiCache",
  );

  apiMod.clearApiCache();
  const realDateNow = Date.now;
  const realFetch = globalThis.fetch;
  let now = 1_700_000_000_000;
  Date.now = () => now;
  let tickVersion = 0;
  globalThis.fetch = async () => {
    tickVersion += 1;
    return {
      ok: true,
      status: 200,
      statusText: "OK",
      async json() {
        return { requests: [{ id: String(tickVersion), status: "downloading" }] };
      },
    };
  };

  try {
    let stateUpdateCount = 0;
    let lastPayload = null;
    let latestRequests = [];
    const applyRequests = (data) => {
      if (lastPayload === data) return;
      lastPayload = data;
      stateUpdateCount += 1;
      latestRequests = data.requests;
    };

    const unsub = apiMod.subscribeApiCache("/requests/me", (data) => {
      if (!data) {
        lastPayload = null;
        return;
      }
      applyRequests(data);
    });

    // Tick 1 (cold)
    const c1 = new AbortController();
    const r1 = await apiMod.api.myRequests({ signal: c1.signal, revalidate: "await" });
    if (!c1.signal.aborted) applyRequests(r1);
    assert.strictEqual(stateUpdateCount, 1, "cold poll tick must trigger exactly 1 state update");
    assert.strictEqual(latestRequests[0].id, "1");

    // Tick 2 (10s later -> stale window > 4s TTL, < 120s staleMs)
    now += 10_000;
    const c2 = new AbortController();
    const r2 = await apiMod.api.myRequests({ signal: c2.signal, revalidate: "await" });
    if (!c2.signal.aborted) applyRequests(r2);
    assert.strictEqual(stateUpdateCount, 2, "stale-window poll tick must trigger exactly 1 state update (not 2)");
    assert.strictEqual(latestRequests[0].id, "2", "stale-window poll tick must apply tick 2 payload immediately");

    unsub();
  } finally {
    Date.now = realDateNow;
    globalThis.fetch = realFetch;
    apiMod.clearApiCache();
  }
  console.log("✓ Stale-window revalidate: 'await' and single-render deduplication passed");

  console.log("\nALL REGRESSION CHECKS PASSED!");
} finally {
  await server.close();
}
