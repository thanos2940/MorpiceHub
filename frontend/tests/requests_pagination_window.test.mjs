import assert from "node:assert";
import fs from "node:fs";
import { createServer } from "vite";

// Regression suite for RequestsPage incremental offset pagination, head-only
// background polling, SWR cache reuse, immediate cancel removal, manual full
// refresh, hardened mergeRequestPages, and empty filtered tab Load Older controls.
// Run via: cd frontend && npm test

console.log("=== RequestsPage Incremental Pagination & Head-Only Polling Suite ===");

const server = await createServer({
  server: { middlewareMode: true },
  appType: "custom",
});

try {
  globalThis.window = globalThis;
  const requestsMod = await server.ssrLoadModule("./src/pages/Requests.tsx");
  const apiMod = await server.ssrLoadModule("./src/api.ts");
  const i18nMod = await server.ssrLoadModule("./src/i18n.ts");

  assert.strictEqual(
    typeof requestsMod.mergeRequestPages,
    "function",
    "mergeRequestPages must be exported",
  );
  assert.strictEqual(
    typeof requestsMod.fetchRequestsWindow,
    "function",
    "fetchRequestsWindow must be exported",
  );
  assert.strictEqual(
    typeof requestsMod.fetchOlderRequestsPage,
    "function",
    "fetchOlderRequestsPage must be exported",
  );
  assert.strictEqual(
    typeof requestsMod.reconcileRetainedOlderRequests,
    "function",
    "reconcileRetainedOlderRequests must be exported",
  );
  assert.strictEqual(
    typeof requestsMod.isDownloadsTelemetryDegraded,
    "function",
    "isDownloadsTelemetryDegraded must be exported",
  );
  assert.strictEqual(
    typeof requestsMod.fetchOlderRequestsWindow,
    "function",
    "fetchOlderRequestsWindow must be exported",
  );

  // 1. Hardened mergeRequestPages deduplicates by id AND normalized title + media identity
  {
    const page1 = [
      { id: "dl-abc", title: "Dune (2021)", media_type: "movie", status: "downloading" },
      { id: "101", title: "Fargo", media_type: "movie", status: "completed", tmdb_id: 275 },
      { id: "102", title: "Breaking Bad", media_type: "show", status: "completed", tvdb_id: 81189 },
    ];
    const page2 = [
      // Duplicate title + media_type with distinct numeric audit id
      { id: "42", title: "Dune", media_type: "movie", status: "queued" },
      // Same title ("Fargo") but different media_type ("show") MUST NOT be collapsed
      { id: "43", title: "Fargo", media_type: "show", status: "completed", tvdb_id: 269613 },
      // Same tmdb_id with alternate title wording MUST be collapsed
      { id: "44", title: "Fargo: Special Edition", media_type: "movie", status: "queued", tmdb_id: 275 },
      // Same tvdb_id with series alias MUST be collapsed
      { id: "45", title: "Breaking Bad Complete", media_type: "series", status: "queued", tvdb_id: 81189 },
      // Truly distinct older item
      { id: "46", title: "Arrival", media_type: "movie", status: "completed" },
    ];

    const merged = requestsMod.mergeRequestPages(page1, page2);
    assert.deepStrictEqual(
      merged.map((x) => [x.id, x.title, x.media_type]),
      [
        ["dl-abc", "Dune (2021)", "movie"],
        ["101", "Fargo", "movie"],
        ["102", "Breaking Bad", "show"],
        ["43", "Fargo", "show"],
        ["46", "Arrival", "movie"],
      ],
      "mergeRequestPages must deduplicate by id and media identity while preserving distinct media types",
    );
    assert.strictEqual(
      requestsMod.mergeRequestPages(page1, []),
      page1,
      "Empty older list returns first page reference directly",
    );
  }
  console.log("✓ mergeRequestPages deduplicates by id and normalized title + media identity");

  // 2. Incremental Load Older (10 clicks from 50 -> 550 on a 700-item dataset):
  //    must issue exactly 10 HTTP calls and transfer 500 items total.
  {
    const dataset = Array.from({ length: 700 }, (_, i) => ({
      id: String(700 - i),
      title: `Request ${700 - i}`,
      media_type: "movie",
      status: i === 0 ? "downloading" : "completed",
    }));

    const calls = [];
    let transferredItems = 0;
    const fakeFetchPage = async (opts) => {
      calls.push(opts ?? {});
      const limit = opts?.limit ?? 50;
      const offset = opts?.offset ?? 0;
      const slice = dataset.slice(offset, offset + limit);
      transferredItems += slice.length;
      return {
        requests: slice,
        quota: offset === 0 ? { any_exceeded: false, movie: null, show: null } : null,
        has_more: offset + limit < dataset.length,
        degraded: {},
      };
    };

    // Initial page 0 (50 items)
    const initial = await requestsMod.fetchRequestsWindow(50, undefined, fakeFetchPage);
    assert.strictEqual(initial.requests.length, 50);
    assert.strictEqual(initial.has_more, true);
    assert.deepStrictEqual(calls[0], {});

    // Reset counters before measuring 10 Load Older clicks (50 -> 550)
    calls.length = 0;
    transferredItems = 0;
    let loadedLimit = 50;
    let visible = initial.requests;
    let retainedOlder = [];
    let hasMore = Boolean(initial.has_more);

    for (let click = 0; click < 10; click++) {
      const sliceRes = await requestsMod.fetchOlderRequestsPage(loadedLimit, fakeFetchPage);
      loadedLimit += 50;
      retainedOlder = requestsMod.mergeRequestPages(retainedOlder, sliceRes.requests);
      visible = requestsMod.mergeRequestPages(visible, sliceRes.requests);
      hasMore = Boolean(sliceRes.has_more);
    }

    assert.strictEqual(calls.length, 10, "10 Load Older clicks must issue exactly 10 HTTP calls");
    assert.strictEqual(transferredItems, 500, "10 Load Older clicks must transfer exactly 500 items");
    assert.strictEqual(loadedLimit, 550);
    assert.strictEqual(visible.length, 550);
    assert.strictEqual(retainedOlder.length, 500);
    assert.strictEqual(hasMore, true);
    assert.deepStrictEqual(calls[0], { limit: 50, offset: 50 });
    assert.deepStrictEqual(calls[9], { limit: 50, offset: 500 });
  }
  console.log("✓ 10 Load Older clicks (50 -> 550) issue 10 HTTP calls and transfer 500 items");

  // 3. Head-only background polling at 250, 450, and 600 loaded items:
  //    each poll issues 1 HTTP call to bare /requests/me and reuses LIVE SWR cache policy.
  {
    apiMod.clearApiCache();
    const realDateNow = Date.now;
    const realFetch = globalThis.fetch;
    let now = 1_700_000_000_000;
    Date.now = () => now;

    const requestedUrls = [];
    let pollVersion = 0;
    globalThis.fetch = async (url) => {
      requestedUrls.push(String(url));
      pollVersion += 1;
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        async json() {
          return {
            requests: [
              // Live download on page 0 that supersedes older audit row for "Dune"
              {
                id: `dl-live-${pollVersion}`,
                title: "Dune (2021)",
                media_type: "movie",
                status: "downloading",
                progress: pollVersion * 25,
              },
              {
                id: "700",
                title: "Latest Movie",
                media_type: "movie",
                status: "queued",
              },
            ],
            quota: { any_exceeded: false, movie: null, show: null },
            has_more: true,
            degraded: {},
          };
        },
      };
    };

    try {
      for (const loadedDepth of [250, 450, 600]) {
        const retainedOlder = Array.from({ length: loadedDepth - 50 }, (_, idx) => ({
          id: String(loadedDepth - 50 - idx),
          title: idx === 0 ? "Dune" : `Older Movie ${idx}`,
          media_type: "movie",
          status: "completed",
        }));

        // Advance past LIVE TTL (4s) so revalidate: "await" hits network once
        now += 10_000;
        const callsBefore = requestedUrls.length;
        const controller = new AbortController();
        const headRes = await requestsMod.fetchRequestsWindow(
          50,
          { signal: controller.signal, revalidate: "await" },
          (opts) => apiMod.api.myRequests(opts),
        );
        const callsAfter = requestedUrls.length;

        assert.strictEqual(
          callsAfter - callsBefore,
          1,
          `Background poll at ${loadedDepth} loaded items must issue exactly 1 HTTP call`,
        );
        assert.ok(
          requestedUrls[requestedUrls.length - 1].endsWith("/requests/me"),
          `Background poll at ${loadedDepth} items must hit bare /requests/me without query params`,
        );

        // Verify LIVE SWR cache policy is active: peekApiCache("/requests/me") is populated
        // and an immediate call within 4s TTL hits fresh cache with 0 network calls.
        const cached = apiMod.peekApiCache("/requests/me");
        assert.ok(cached, "Paginated background poll must populate /requests/me LIVE SWR cache");
        now += 2_000;
        const freshHit = await requestsMod.fetchRequestsWindow(
          50,
          { signal: controller.signal, revalidate: "await" },
          (opts) => apiMod.api.myRequests(opts),
        );
        assert.strictEqual(
          requestedUrls.length,
          callsAfter,
          "Call within LIVE TTL (4s) must be served from SWR cache with 0 network requests",
        );
        assert.strictEqual(freshHit, headRes);

        // Merging page-0 head ahead of retained older items keeps live download and deduplicates older "Dune"
        const merged = requestsMod.mergeRequestPages(headRes.requests, retainedOlder);
        assert.strictEqual(merged[0].id, `dl-live-${pollVersion}`);
        assert.strictEqual(
          merged.filter((r) => r.title.startsWith("Dune")).length,
          1,
          "Live page-0 download must take precedence over older audit row for Dune",
        );
        assert.strictEqual(
          merged.length,
          headRes.requests.length + retainedOlder.length - 1,
          "All non-duplicate retained older items must remain visible after head-only poll",
        );
      }
    } finally {
      Date.now = realDateNow;
      globalThis.fetch = realFetch;
      apiMod.clearApiCache();
    }
  }
  console.log("✓ Background polls at 250/450/600 items issue 1 bare /requests/me call, reuse LIVE SWR cache, and merge ahead of older items");

  // 4. Cancel removal beyond page 1 & manual full-window refresh (>200 chunking)
  {
    const calls = [];
    let page2ItemStatus = "queued";
    let page2ItemRemoved = false;

    const fakeFetchPage = async (opts) => {
      calls.push(opts ?? {});
      const limit = opts?.limit ?? 50;
      const offset = opts?.offset ?? 0;
      const allItems = Array.from({ length: 240 }, (_, i) => ({
        id: String(240 - i),
        title: `Request ${240 - i}`,
        media_type: "movie",
        status: i === 60 ? page2ItemStatus : "completed",
      })).filter((item) => !(page2ItemRemoved && item.id === "180"));
      const slice = allItems.slice(offset, offset + limit);
      return {
        requests: slice,
        quota: offset === 0 ? { any_exceeded: false, movie: null, show: null } : null,
        has_more: offset + limit < allItems.length,
        degraded: {},
      };
    };

    // Load page 0 (50) + Load Older page 1 (offset 50, limit 50)
    const p0 = await requestsMod.fetchRequestsWindow(50, undefined, fakeFetchPage);
    const p1 = await requestsMod.fetchOlderRequestsPage(50, fakeFetchPage);
    let retainedOlder = p1.requests;
    let visible = requestsMod.mergeRequestPages(p0.requests, retainedOlder);
    assert.strictEqual(visible.length, 100);
    assert.ok(visible.some((r) => r.id === "180"), "Item #180 should exist on page 2");

    // Immediate cancel removal of item #180 (page 2) followed by head-only refresh
    page2ItemRemoved = true;
    retainedOlder = retainedOlder.filter((r) => r.id !== "180");
    visible = visible.filter((r) => r.id !== "180");
    assert.strictEqual(
      visible.some((r) => r.id === "180"),
      false,
      "Cancelled page-2 item must be removed from rendered list immediately",
    );

    calls.length = 0;
    const headAfterCancel = await requestsMod.fetchRequestsWindow(50, undefined, fakeFetchPage);
    visible = requestsMod.mergeRequestPages(headAfterCancel.requests, retainedOlder);
    assert.deepStrictEqual(calls, [{}], "Post-cancel refresh must fetch only page 0");
    assert.strictEqual(
      visible.some((r) => r.id === "180"),
      false,
      "Subsequent head-only refresh must not resurrect cancelled page-2 item",
    );

    // Manual full refresh (force: true) refreshes the full loaded window (>200 chunking)
    page2ItemRemoved = false;
    page2ItemStatus = "completed";
    calls.length = 0;
    const expanded = await requestsMod.fetchRequestsWindow(250, { force: true }, fakeFetchPage);
    assert.deepStrictEqual(calls, [
      { limit: 200, offset: 0, force: true },
      { limit: 50, offset: 200, force: true },
    ]);
    assert.strictEqual(expanded.requests.length, 240);
    assert.strictEqual(expanded.requests[60].status, "completed");
    assert.strictEqual(expanded.has_more, false);
  }
  console.log("✓ Immediate cancel removal and manual full-window refresh (>200 chunks) verified");

  // 4b. Retained older items reconciliation: post-kickstart live updates, maintenance &
  //     degraded-telemetry guardrails, non-optimistic departed-item transitions, and
  //     targeted older-page server refresh helper.
  {
    // Maintenance mode & degraded telemetry helper checks
    assert.strictEqual(
      requestsMod.isDownloadsTelemetryDegraded({}, []),
      false,
      "Healthy degraded/maintenance must return false",
    );
    assert.strictEqual(
      requestsMod.isDownloadsTelemetryDegraded({ qbittorrent: "timeout" }, []),
      true,
      "Degraded qbittorrent must pause reconciliation",
    );
    for (const svc of ["downloads", "qbittorrent", "radarr", "sonarr", " QBitTorrent "]) {
      assert.strictEqual(
        requestsMod.isDownloadsTelemetryDegraded({}, [svc]),
        true,
        `Maintenance mode on ${svc} must pause reconciliation`,
      );
    }
    assert.strictEqual(
      requestsMod.isDownloadsTelemetryDegraded({}, ["pulsarr", "plex"]),
      false,
      "Maintenance on unrelated services must not pause download reconciliation",
    );

    const olderQueued = {
      id: "55",
      audit_id: 55,
      title: "Older Movie",
      media_type: "movie",
      status: "queued",
      progress: 0,
      download_speed: null,
      eta: null,
      has_file: false,
      in_library: true,
    };
    const olderShow = {
      id: "56",
      audit_id: 56,
      title: "Ongoing Show",
      media_type: "show",
      status: "completed",
      progress: 100,
      download_speed: null,
      eta: null,
      has_file: true,
      in_library: true,
    };
    const olderStuck = {
      id: "57",
      audit_id: 57,
      title: "Stalled Classic",
      media_type: "movie",
      status: "stuck",
      progress: 15,
      download_speed: "0 B/s",
      eta: null,
      has_file: false,
      in_library: true,
      stuck_reason: "no_seeds",
      stuck_message: "No seeds",
      stuck_for_seconds: 1800,
      stuck_detail: "0 seeders",
      needs_owner: true,
    };
    const untouchedCompleted = {
      id: "58",
      audit_id: 58,
      title: "Settled Film",
      media_type: "movie",
      status: "completed",
      progress: 100,
      download_speed: null,
      eta: null,
      has_file: true,
      in_library: true,
    };

    let retainedOlder = [olderQueued, olderShow, olderStuck, untouchedCompleted];

    // Step 1: Post-kickstart poll pins olderQueued (#55) and olderShow (#56) onto page 1
    const page1Active = [
      { id: "100", title: "Newest Request", media_type: "movie", status: "completed", progress: 100 },
      {
        id: "55",
        audit_id: 55,
        title: "Older Movie",
        media_type: "movie",
        status: "downloading",
        progress: 42.5,
        download_speed: "6.2 MB/s",
        eta: "3m 10s",
        has_file: false,
        in_library: true,
      },
      {
        id: "56",
        audit_id: 56,
        title: "Ongoing Show",
        media_type: "show",
        status: "importing",
        progress: 100,
        download_speed: null,
        eta: null,
        has_file: true,
        in_library: true,
      },
      { ...olderStuck },
    ];

    const activeReconciled = requestsMod.reconcileRetainedOlderRequests(retainedOlder, page1Active);
    retainedOlder = activeReconciled.items;
    assert.strictEqual(
      activeReconciled.hasDepartedMoving,
      false,
      "Still-pinned moving items must not report a departure",
    );
    const mergedActive = requestsMod.mergeRequestPages(page1Active, retainedOlder);

    assert.strictEqual(
      mergedActive.filter((r) => r.id === "55").length,
      1,
      "Pinned older item #55 must render once without duplicates",
    );
    assert.strictEqual(mergedActive.find((r) => r.id === "55").status, "downloading");
    assert.strictEqual(mergedActive.find((r) => r.id === "55").progress, 42.5);
    assert.strictEqual(mergedActive.find((r) => r.id === "55").download_speed, "6.2 MB/s");
    assert.strictEqual(
      retainedOlder.find((r) => r.id === "55").status,
      "downloading",
      "retainedOlderRequestsRef must stay synced with live page-1 telemetry",
    );
    assert.strictEqual(retainedOlder.find((r) => r.id === "56").status, "importing");

    // Step 2: Transient degraded telemetry OR maintenance mode must NOT clear moving older items
    const page1Paused = [
      { id: "100", title: "Newest Request", media_type: "movie", status: "completed", progress: 100 },
    ];
    const retainedDuringOutage = requestsMod.reconcileRetainedOlderRequests(
      retainedOlder,
      page1Paused,
      { downloadsDegraded: requestsMod.isDownloadsTelemetryDegraded({ radarr: "503" }, []) },
    );
    assert.strictEqual(
      retainedDuringOutage.items,
      retainedOlder,
      "Degraded download telemetry must preserve moving older items rather than falsely transitioning them",
    );
    assert.strictEqual(
      retainedDuringOutage.hasDepartedMoving,
      false,
      "Degraded download telemetry must not trigger older-page departure refresh",
    );

    const retainedDuringMaintenance = requestsMod.reconcileRetainedOlderRequests(
      retainedOlder,
      page1Paused,
      { downloadsDegraded: requestsMod.isDownloadsTelemetryDegraded({}, ["qbittorrent"]) },
    );
    assert.strictEqual(
      retainedDuringMaintenance.items,
      retainedOlder,
      "Maintenance mode on qbittorrent/radarr/sonarr must preserve moving older items",
    );
    assert.strictEqual(
      retainedDuringMaintenance.hasDepartedMoving,
      false,
      "Maintenance mode must not trigger older-page departure refresh",
    );

    // Step 3: Healthy poll where #55 (42.5%, has_file: false), #56, and #57 leave page 1
    //         must NOT synthesize completed/has_file/in_library; instead transition to queued
    //         and flag hasDepartedMoving so authoritative older pages are refreshed from server.
    const page1Settled = [
      { id: "100", title: "Newest Request", media_type: "movie", status: "completed", progress: 100 },
    ];
    const settledReconciled = requestsMod.reconcileRetainedOlderRequests(
      retainedOlder,
      page1Settled,
    );
    retainedOlder = settledReconciled.items;
    assert.strictEqual(
      settledReconciled.hasDepartedMoving,
      true,
      "Healthy poll with vanished moving older items must report hasDepartedMoving: true",
    );
    const mergedSettled = requestsMod.mergeRequestPages(page1Settled, retainedOlder);

    const departedMovie = mergedSettled.find((r) => r.id === "55");
    assert.strictEqual(
      departedMovie.status,
      "queued",
      "Departed 42.5% older download must transition to queued rather than synthesizing completed",
    );
    assert.strictEqual(departedMovie.progress, 0);
    assert.strictEqual(departedMovie.has_file, false, "Must preserve prior has_file: false");
    assert.strictEqual(departedMovie.in_library, true, "Must preserve prior in_library");
    assert.strictEqual(departedMovie.download_speed, null);
    assert.strictEqual(departedMovie.eta, null);

    const departedShow = mergedSettled.find((r) => r.id === "56");
    assert.strictEqual(
      departedShow.status,
      "queued",
      "Departed older importing show must transition to queued until authoritative server refresh",
    );
    assert.strictEqual(departedShow.progress, 0);
    assert.strictEqual(departedShow.has_file, true, "Must preserve prior has_file: true");
    assert.strictEqual(departedShow.in_library, true);

    const clearedStuck = mergedSettled.find((r) => r.id === "57");
    assert.strictEqual(clearedStuck.status, "queued", "Departed stuck older item must leave stuck state");
    assert.strictEqual(clearedStuck.progress, 0);
    assert.strictEqual(clearedStuck.has_file, false);
    assert.strictEqual(clearedStuck.stuck_reason, null);
    assert.strictEqual(clearedStuck.stuck_message, null);
    assert.strictEqual(clearedStuck.stuck_for_seconds, null);
    assert.strictEqual(clearedStuck.stuck_detail, null);
    assert.strictEqual(clearedStuck.needs_owner, false);
    assert.strictEqual(clearedStuck.download_speed, null);

    const stillSettled = mergedSettled.find((r) => r.id === "58");
    assert.strictEqual(stillSettled, untouchedCompleted, "Unchanged settled older item must remain untouched");

    // Step 4: Subsequent healthy poll after items are already queued must NOT re-trigger departure
    const nextPoll = requestsMod.reconcileRetainedOlderRequests(retainedOlder, page1Settled);
    assert.strictEqual(
      nextPoll.hasDepartedMoving,
      false,
      "Already-queued older items must not repeatedly report hasDepartedMoving",
    );
    assert.strictEqual(nextPoll.items, retainedOlder);

    // Step 5: fetchOlderRequestsWindow fetches only offsets >= 50 up to loadedLimit (never offset 0)
    const olderCalls = [];
    const fakeOlderFetch = async (opts) => {
      olderCalls.push(opts ?? {});
      const limit = opts?.limit ?? 50;
      const offset = opts?.offset ?? 0;
      const items = Array.from({ length: limit }, (_, idx) => ({
        id: String(1000 - (offset + idx)),
        title: `Older ${offset + idx}`,
        media_type: "movie",
        status: "completed",
      }));
      return {
        requests: items,
        quota: null,
        has_more: offset + limit < 400,
        degraded: {},
        maintenance: [],
      };
    };

    const noopRes = await requestsMod.fetchOlderRequestsWindow(50, { force: true }, fakeOlderFetch);
    assert.strictEqual(olderCalls.length, 0, "loadedLimit <= 50 must issue 0 older-page fetches");
    assert.deepStrictEqual(noopRes.requests, []);

    const multiRes = await requestsMod.fetchOlderRequestsWindow(300, { force: true }, fakeOlderFetch);
    assert.deepStrictEqual(
      olderCalls,
      [
        { limit: 200, offset: 50, force: true },
        { limit: 50, offset: 250, force: true },
      ],
      "fetchOlderRequestsWindow must fetch only offsets from REQUESTS_PAGE_SIZE up to loadedLimit",
    );
    assert.strictEqual(multiRes.requests.length, 250);
    assert.strictEqual(multiRes.has_more, true);
  }
  console.log("✓ reconcileRetainedOlderRequests guards maintenance mode, avoids optimistic completed synthesis, and supports targeted older-page refresh");

  // 5. Static wiring checks on Requests.tsx
  const src = fs.readFileSync("./src/pages/Requests.tsx", "utf-8").replace(/\r\n/g, "\n");

  assert(src.includes("loadedLimitRef"), "Requests.tsx must track loaded offset/window via loadedLimitRef");
  assert(src.includes("retainedOlderRequestsRef"), "Requests.tsx must retain older pages via retainedOlderRequestsRef");

  // Cache subscriber must merge page-0 updates ahead of retained older items when paginated
  const subMatch = src.match(/subscribeApiCache<[\s\S]*?>\("\/requests\/me", \(data\) => \{([\s\S]*?)\n    \}\);/);
  assert(subMatch, "Must find /requests/me cache subscriber");
  assert(
    subMatch[1].includes("loadedLimitRef.current <= REQUESTS_PAGE_SIZE"),
    "Cache subscriber must branch on loadedLimitRef.current <= REQUESTS_PAGE_SIZE",
  );
  assert(
    subMatch[1].includes("reconcileRetainedOlderRequests("),
    "Cache subscriber must reconcile retainedOlderRequestsRef against incoming page-1 data",
  );
  assert(
    subMatch[1].includes("isDownloadsTelemetryDegraded(") && subMatch[1].includes("data.maintenance"),
    "Cache subscriber must pass data.maintenance to isDownloadsTelemetryDegraded",
  );
  assert(
    subMatch[1].includes("mergeRequestPages(data.requests, retainedOlderRequestsRef.current)"),
    "Cache subscriber must merge page-0 cache updates ahead of retained older items when paginated",
  );
  assert(
    subMatch[1].includes("reconciled.hasDepartedMoving") &&
      subMatch[1].includes("refreshRetainedOlderRef.current("),
    "Cache subscriber must trigger guarded older-page refresh when a moving older item departs",
  );

  // fetchMyRequests must use page-0 limit for non-forced calls and full loadedLimitRef for forced manual refresh
  const fetchMyReqMatch = src.match(
    /const fetchMyRequests = useCallback\(async \(forceOrSignal\?: boolean \| AbortSignal\) => \{([\s\S]*?)\n  \}, \[\]\);/,
  );
  assert(fetchMyReqMatch, "Must find fetchMyRequests");
  assert(
    fetchMyReqMatch[1].includes("const targetLimit = force ? loadedLimitRef.current : REQUESTS_PAGE_SIZE;"),
    "fetchMyRequests must fetch only page 0 unless force is true",
  );
  const retainedLiveMergeMatch = fetchMyReqMatch[1].match(
    /mergeLiveRequests\(\s*retainedOlderRequestsRef\.current,\s*liveRes\.requests,\s*\{([^}]*)\}/,
  );
  assert(
    retainedLiveMergeMatch && retainedLiveMergeMatch[1].includes("includeUntracked: false"),
    "fetchMyRequests scope=live branch must pass includeUntracked: false when merging retainedOlderRequestsRef",
  );
  assert(
    fetchMyReqMatch[1].includes("reconcileRetainedOlderRequests("),
    "fetchMyRequests must reconcile retainedOlderRequestsRef against incoming page-1 results",
  );
  assert(
    fetchMyReqMatch[1].includes("isDownloadsTelemetryDegraded(") && fetchMyReqMatch[1].includes("res.maintenance"),
    "fetchMyRequests must pass res.maintenance to isDownloadsTelemetryDegraded",
  );
  assert(
    fetchMyReqMatch[1].includes("mergeRequestPages(res.requests, retainedOlderRequestsRef.current)"),
    "fetchMyRequests must merge page-0 poll results ahead of retained older items",
  );
  assert(
    fetchMyReqMatch[1].includes("reconciled.hasDepartedMoving") &&
      fetchMyReqMatch[1].includes("refreshRetainedOlderRef.current("),
    "fetchMyRequests must trigger guarded older-page refresh when a moving older item departs",
  );
  assert(
    src.includes("olderRefreshInFlightRef") && src.includes("fetchOlderRequestsWindow("),
    "Requests.tsx must guard older-page refreshes with olderRefreshInFlightRef and fetchOlderRequestsWindow",
  );

  // handleLoadOlder must fetch only the next offset slice and preserve requestsSeqRef protection
  const loadOlderMatch = src.match(
    /const handleLoadOlder = useCallback\(async \(\) => \{([\s\S]*?)\n  \}, \[hasMore, loadingMore\]\);/,
  );
  assert(loadOlderMatch, "Must find handleLoadOlder");
  assert(
    loadOlderMatch[1].includes("fetchOlderRequestsPage(currentOffset"),
    "handleLoadOlder must call fetchOlderRequestsPage(currentOffset, ...)",
  );
  assert(
    loadOlderMatch[1].includes("seq !== requestsSeqRef.current"),
    "handleLoadOlder must preserve requestsSeqRef stale-response protection",
  );
  assert(
    loadOlderMatch[1].includes("mergeRequestPages(prev, res.requests)"),
    "handleLoadOlder must merge fetched slice onto existing requests with mergeRequestPages",
  );

  // handleConfirmCancel must remove cancelled item from local state and retained older items immediately
  const cancelMatch = src.match(/const handleConfirmCancel = async \(\) => \{([\s\S]*?)\n  \};/);
  assert(cancelMatch, "Must find handleConfirmCancel");
  assert(
    cancelMatch[1].includes("retainedOlderRequestsRef.current = retainedOlderRequestsRef.current.filter"),
    "handleConfirmCancel must remove cancelled item from retainedOlderRequestsRef",
  );
  assert(
    cancelMatch[1].includes("setRequests((prev) => prev.filter((r) => r.id !== cancelledId))"),
    "handleConfirmCancel must remove cancelled item from local requests state immediately",
  );

  // Empty filtered status tab EmptyState must render Load Older control and error state
  // when hasMore is true and activeTab is not watchlist or leaving
  assert(
    src.includes('const canLoadOlderInTab = hasMore && activeTab !== "watchlist" && activeTab !== "leaving";'),
    "Requests.tsx must define canLoadOlderInTab excluding watchlist and leaving tabs",
  );
  const emptyStateStart = src.indexOf("<EmptyState\n                      icon={<BookmarkIcon");
  assert(emptyStateStart !== -1, "Must find empty filtered tab EmptyState");
  const emptyStateBlock = src.slice(emptyStateStart, emptyStateStart + 2600);
  assert(
    emptyStateBlock.includes("canLoadOlderInTab"),
    "EmptyState must gate Load Older control on canLoadOlderInTab",
  );
  assert(
    emptyStateBlock.includes("handleLoadOlder()"),
    "EmptyState must wire Load Older button to handleLoadOlder()",
  );
  assert(
    emptyStateBlock.includes('t("requests.loadOlderFailed")'),
    "EmptyState must render loadOlderFailed error state",
  );
  assert(
    emptyStateBlock.includes('t("requests.emptyFilteredHasMoreBlurb")'),
    "EmptyState must render localized blurb when older requests can be loaded",
  );
  console.log("✓ Requests.tsx wiring for incremental Load Older, head-only polling, cache subscriber, cancel removal, and empty-tab EmptyState verified");

  // 6. i18n parity check for emptyFilteredHasMoreBlurb in EN and EL
  const i18n = i18nMod.default;
  const enVal = i18n.getResource("en", "translation", "requests.emptyFilteredHasMoreBlurb");
  const elVal = i18n.getResource("el", "translation", "requests.emptyFilteredHasMoreBlurb");
  assert(typeof enVal === "string" && enVal.length > 0, "EN requests.emptyFilteredHasMoreBlurb must be defined");
  assert(typeof elVal === "string" && elVal.length > 0, "EL requests.emptyFilteredHasMoreBlurb must be defined");
  assert.notStrictEqual(enVal, elVal, "EL translation must be localized, not copied from EN");
  console.log("✓ EN and EL i18n translations for emptyFilteredHasMoreBlurb verified");

  console.log("\nALL INCREMENTAL PAGINATION & HEAD-ONLY POLLING CHECKS PASSED!");
} finally {
  await server.close();
}
