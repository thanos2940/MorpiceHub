import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { createServer } from "vite";

const server = await createServer({
  server: { middlewareMode: true, hmr: false, ws: false },
  optimizeDeps: { noDiscovery: true },
  appType: "custom",
});

after(async () => {
  await server.close();
});

globalThis.window = globalThis;

const apiMod = await server.ssrLoadModule("./src/api.ts");
const requestsMod = await server.ssrLoadModule("./src/pages/Requests.tsx");

function makeItem(overrides = {}) {
  return {
    id: "101",
    audit_id: 101,
    rating_key: "rk-101",
    title: "Dune: Part Two",
    year: 2024,
    media_type: "movie",
    season: null,
    episode: null,
    tmdb_id: null,
    tvdb_id: null,
    poster: "https://img.example/dune2.jpg",
    thumb: "https://img.example/dune2-thumb.jpg",
    has_file: false,
    in_library: true,
    held_reason: null,
    plex_url: null,
    status: "downloading",
    progress: 35,
    download_speed: "8.2 MB/s",
    eta: "12m",
    monitored: true,
    created_at: "2026-01-01T12:00:00Z",
    stuck_reason: null,
    stuck_message: null,
    stuck_for_seconds: null,
    stuck_detail: null,
    needs_owner: false,
    ...overrides,
  };
}

describe("api.myRequests scope=live support and cache isolation", () => {
  it("constructs /requests/me for default/full and /requests/me?scope=live for live, isolating caches and honoring invalidation", async () => {
    const requestedUrls = [];
    const originalFetch = globalThis.fetch;
    const subscriberEvents = [];

    apiMod.clearApiCache();
    const unsub = apiMod.subscribeApiCache("/requests/me", (data) => {
      subscriberEvents.push(data);
    });

    globalThis.fetch = async (url) => {
      const urlStr = String(url);
      requestedUrls.push(urlStr);
      const isLive = urlStr.includes("scope=live");
      const payload = isLive
        ? {
            requests: [makeItem({ progress: 72, download_speed: "15 MB/s", eta: "4m" })],
            quota: null,
            has_more: false,
            degraded: {},
            maintenance: [],
            scope: "live",
          }
        : {
            requests: [
              makeItem({ progress: 35 }),
              makeItem({
                id: "100",
                audit_id: 100,
                title: "Arrival",
                status: "completed",
                progress: 100,
                has_file: true,
                plex_url: "https://app.plex.tv/arrival",
              }),
            ],
            quota: { any_exceeded: false, movie: { used: 2, limit: 10, exceeded: false }, show: null },
            has_more: true,
            degraded: {},
            maintenance: [],
          };
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    try {
      const fullRes = await apiMod.api.myRequests();
      assert.equal(requestedUrls.at(-1), "/hub/api/requests/me");
      assert.equal(fullRes.requests.length, 2);

      const liveRes = await apiMod.api.myRequests({ scope: "live" });
      assert.equal(requestedUrls.at(-1), "/hub/api/requests/me?scope=live");
      assert.equal(liveRes.requests.length, 1);
      assert.equal(liveRes.requests[0].progress, 72);

      // Live response must NOT overwrite the /requests/me full cache or fire its subscriber
      const cachedFull = apiMod.peekApiCache("/requests/me");
      assert.equal(cachedFull.requests.length, 2);
      assert.equal(subscriberEvents.length, 1);

      // Mutation invalidation on /requests/me must clear both full and live cache keys
      apiMod.invalidateApiCache(["/requests/me"]);
      assert.equal(apiMod.peekApiCache("/requests/me"), undefined);
      assert.equal(apiMod.peekApiCache("/requests/me?scope=live"), undefined);
    } finally {
      unsub();
      globalThis.fetch = originalFetch;
      apiMod.clearApiCache();
    }
  });
});

describe("mergeLiveRequests and mergeLiveServiceHealth", () => {
  it("updates active progress, speed, ETA, and stuck status in place while preserving static metadata and history", () => {
    const existing = [
      makeItem({ id: "101", title: "Dune: Part Two", status: "downloading", progress: 35, eta: "12m" }),
      makeItem({
        id: "100",
        audit_id: 100,
        title: "Arrival",
        status: "completed",
        progress: 100,
        has_file: true,
        plex_url: "https://app.plex.tv/arrival",
      }),
      makeItem({
        id: "wl-555",
        audit_id: null,
        rating_key: "555",
        title: "Oppenheimer",
        status: "queued",
        progress: 0,
        held_reason: "quota_exceeded",
        poster: "https://img.example/opp.jpg",
      }),
    ];

    const live = [
      makeItem({
        id: "101",
        title: "Dune: Part Two",
        poster: null,
        thumb: null,
        rating_key: null,
        in_library: false,
        monitored: null,
        status: "downloading",
        progress: 72,
        download_speed: "14.5 MB/s",
        eta: "4m",
      }),
      // Watchlist-only item matched by title/media identity (different synthetic id)
      makeItem({
        id: "radarr-q-9",
        audit_id: null,
        rating_key: null,
        title: "Oppenheimer",
        poster: null,
        thumb: null,
        status: "importing",
        progress: 100,
        download_speed: null,
        eta: "00:00:00",
      }),
    ];

    const res = requestsMod.mergeLiveRequests(existing, live);
    assert.equal(res.needsFullReconcile, false);
    assert.equal(res.items.length, 3);

    // Active item updated in place, preserving poster/thumb/rating_key/monitored
    assert.equal(res.items[0].id, "101");
    assert.equal(res.items[0].progress, 72);
    assert.equal(res.items[0].download_speed, "14.5 MB/s");
    assert.equal(res.items[0].eta, "4m");
    assert.equal(res.items[0].poster, "https://img.example/dune2.jpg");
    assert.equal(res.items[0].rating_key, "rk-101");
    assert.equal(res.items[0].monitored, true);

    // Completed history item untouched
    assert.equal(res.items[1], existing[1]);
    assert.equal(res.items[1].plex_url, "https://app.plex.tv/arrival");

    // Watchlist item matched by identity keeps its wl-555 id & poster while updating status
    assert.equal(res.items[2].id, "wl-555");
    assert.equal(res.items[2].status, "importing");
    assert.equal(res.items[2].poster, "https://img.example/opp.jpg");
    assert.equal(res.items[2].held_reason, null);
  });

  it("flags needsFullReconcile when a previously moving item disappears from live response (and suppresses when downloads degraded)", () => {
    const existing = [
      makeItem({ id: "101", title: "Dune: Part Two", status: "downloading", progress: 92 }),
      makeItem({ id: "100", title: "Arrival", status: "completed", progress: 100, has_file: true }),
    ];

    const healthyDisappear = requestsMod.mergeLiveRequests(existing, [], {
      downloadsDegraded: false,
    });
    assert.equal(healthyDisappear.needsFullReconcile, true);

    const degradedDisappear = requestsMod.mergeLiveRequests(existing, [], {
      downloadsDegraded: true,
    });
    assert.equal(degradedDisappear.needsFullReconcile, false);
  });

  it("flags needsFullReconcile when a moving item transitions to terminal or when an untracked download appears", () => {
    const existing = [
      makeItem({ id: "101", title: "Dune: Part Two", status: "downloading", progress: 98 }),
    ];

    const terminalRes = requestsMod.mergeLiveRequests(existing, [
      makeItem({ id: "101", title: "Dune: Part Two", status: "completed", progress: 100 }),
    ]);
    assert.equal(terminalRes.needsFullReconcile, true);

    const untrackedRes = requestsMod.mergeLiveRequests(
      [makeItem({ id: "100", title: "Arrival", status: "completed", progress: 100 })],
      [makeItem({ id: "dl-new", audit_id: null, title: "Interstellar", status: "downloading", progress: 12 })],
    );
    assert.equal(untrackedRes.needsFullReconcile, true);
    assert.equal(untrackedRes.items.length, 2);
    assert.equal(untrackedRes.items[0].title, "Interstellar");
  });

  it("does not prepend unmatched page-1 items into retained older pages when includeUntracked is false, avoiding ghost queued cards after cancellation", () => {
    const olderCompleted = makeItem({
      id: "older-1",
      audit_id: 51,
      rating_key: "rk-51",
      title: "Blade Runner 2049",
      status: "completed",
      progress: 100,
      has_file: true,
      plex_url: "https://app.plex.tv/br2049",
    });
    const olderDownloading = makeItem({
      id: "older-2",
      audit_id: 52,
      rating_key: "rk-52",
      title: "Tenet",
      status: "downloading",
      progress: 20,
      download_speed: "4.0 MB/s",
      eta: "25m",
    });
    const page1Active = makeItem({
      id: "page1-active",
      audit_id: 201,
      rating_key: "rk-201",
      title: "Dune: Part Two",
      status: "downloading",
      progress: 45,
      download_speed: "12.0 MB/s",
      eta: "6m",
    });

    // 1. Live poll with only unmatched page-1 item: retained older list is untouched (same reference) and does not flag reconcile
    const unchangedOlder = [olderCompleted];
    const noMatchRes = requestsMod.mergeLiveRequests(unchangedOlder, [page1Active], {
      downloadsDegraded: false,
      includeUntracked: false,
    });
    assert.equal(noMatchRes.items, unchangedOlder);
    assert.equal(noMatchRes.needsFullReconcile, false);

    // 2. Live poll with both an unmatched page-1 item and a matching older item:
    //    matching older item updates in place, unmatched page-1 item is NOT prepended
    const retainedOlder = [olderCompleted, olderDownloading];
    const mergedOlder = requestsMod.mergeLiveRequests(
      retainedOlder,
      [
        page1Active,
        makeItem({
          id: "older-2",
          audit_id: 52,
          rating_key: null,
          poster: null,
          title: "Tenet",
          status: "downloading",
          progress: 68,
          download_speed: "9.5 MB/s",
          eta: "8m",
        }),
      ],
      { downloadsDegraded: false, includeUntracked: false },
    );
    assert.equal(mergedOlder.needsFullReconcile, false);
    assert.equal(mergedOlder.items.length, 2);
    assert.deepEqual(
      mergedOlder.items.map((item) => item.id),
      ["older-1", "older-2"],
    );
    assert.equal(mergedOlder.items[1].progress, 68);
    assert.equal(mergedOlder.items[1].download_speed, "9.5 MB/s");
    assert.equal(mergedOlder.items[1].poster, "https://img.example/dune2.jpg");

    // 3. Page-1 active item is cancelled and absent from the next fresh page-1 response:
    //    reconcileRetainedOlderRequests does not fabricate a ghost queued card or trigger older-page refetch
    const retainedAfterOnlyPage1Live = requestsMod.mergeLiveRequests(
      [olderCompleted],
      [page1Active],
      { downloadsDegraded: false, includeUntracked: false },
    ).items;
    const freshPage1AfterCancel = [
      makeItem({
        id: "page1-other",
        audit_id: 200,
        title: "Arrival",
        status: "completed",
        progress: 100,
        has_file: true,
      }),
    ];
    const reconciled = requestsMod.reconcileRetainedOlderRequests(
      retainedAfterOnlyPage1Live,
      freshPage1AfterCancel,
      { downloadsDegraded: false },
    );
    assert.equal(reconciled.hasDepartedMoving, false);
    assert.deepEqual(
      reconciled.items.map((item) => item.id),
      ["older-1"],
    );
    const mergedPages = requestsMod.mergeRequestPages(freshPage1AfterCancel, reconciled.items);
    assert.equal(
      mergedPages.some((item) => item.id === "page1-active"),
      false,
      "Cancelled page-1 download must not reappear as a ghost card from retained older pages",
    );
  });

  it("mergeLiveServiceHealth preserves unrelated full-load notices while updating live-checked services", () => {
    const merged = requestsMod.mergeLiveServiceHealth(
      { pulsarr: "Quota API timeout", radarr: "Old radarr error" },
      ["plex", "qbittorrent"],
      { sonarr: "Sonarr unreachable" },
      ["radarr"],
    );

    assert.deepEqual(merged.degraded, {
      pulsarr: "Quota API timeout",
      sonarr: "Sonarr unreachable",
    });
    assert.deepEqual(merged.maintenance, ["plex", "radarr"]);
  });
});

describe("RequestsPage mount -> live 10s polls -> disappearance reconciliation -> manual refresh flow", () => {
  it("loads scope=full on mount and manual refresh, uses scope=live on 10s polls, and reconciles to completed with plex_url and quota when active download disappears", async () => {
    const calls = [];
    let phase = "mount";

    const mockFetchMyRequests = async (opts = {}) => {
      const scope = opts.scope ?? "full";
      calls.push({ scope, force: Boolean(opts.force) });

      if (phase === "mount") {
        return {
          requests: [
            makeItem({ id: "101", title: "Dune: Part Two", status: "downloading", progress: 35, eta: "12m" }),
            makeItem({
              id: "100",
              title: "Arrival",
              status: "completed",
              progress: 100,
              has_file: true,
              plex_url: "https://app.plex.tv/arrival",
            }),
          ],
          quota: { any_exceeded: false, movie: { used: 3, limit: 10, exceeded: false }, show: null },
          has_more: false,
          degraded: { pulsarr: "Slow quota" },
          maintenance: ["plex"],
        };
      }
      if (phase === "tick1") {
        assert.equal(scope, "live");
        return {
          requests: [
            makeItem({
              id: "101",
              title: "Dune: Part Two",
              poster: null,
              status: "downloading",
              progress: 78,
              download_speed: "20 MB/s",
              eta: "2m",
            }),
          ],
          quota: null,
          has_more: false,
          degraded: {},
          maintenance: [],
          scope: "live",
        };
      }
      if (phase === "finished") {
        if (scope === "live") {
          return {
            requests: [],
            quota: null,
            has_more: false,
            degraded: {},
            maintenance: [],
            scope: "live",
          };
        }
        return {
          requests: [
            makeItem({
              id: "101",
              title: "Dune: Part Two",
              status: "completed",
              progress: 100,
              has_file: true,
              plex_url: "https://app.plex.tv/dune2",
              download_speed: null,
              eta: null,
            }),
            makeItem({
              id: "100",
              title: "Arrival",
              status: "completed",
              progress: 100,
              has_file: true,
              plex_url: "https://app.plex.tv/arrival",
            }),
          ],
          quota: { any_exceeded: false, movie: { used: 2, limit: 10, exceeded: false }, show: null },
          has_more: false,
          degraded: {},
          maintenance: [],
        };
      }
      return {
        requests: [
          makeItem({
            id: "101",
            title: "Dune: Part Two",
            status: "completed",
            progress: 100,
            has_file: true,
            plex_url: "https://app.plex.tv/dune2",
          }),
        ],
        quota: { any_exceeded: false, movie: { used: 2, limit: 10, exceeded: false }, show: null },
        has_more: false,
        degraded: {},
        maintenance: [],
      };
    };

    // Simulate Requests.tsx state machine using its exported helpers
    let hasLoadedFull = false;
    let requests = [];
    let quota = null;
    let degraded = {};
    let maintenance = [];

    const runFetch = async (forceOrSignal) => {
      const force = forceOrSignal === true;
      const signal = forceOrSignal instanceof AbortSignal ? forceOrSignal : undefined;
      let reconcileFull = false;
      if (!force && signal !== undefined && hasLoadedFull) {
        const liveRes = await mockFetchMyRequests({ scope: "live", signal, revalidate: "await" });
        const merged = requestsMod.mergeLiveRequests(requests, liveRes.requests, {
          downloadsDegraded: requestsMod.isDownloadsTelemetryDegraded(
            liveRes.degraded,
            liveRes.maintenance,
          ),
        });
        requests = merged.items;
        const nextHealth = requestsMod.mergeLiveServiceHealth(
          degraded,
          maintenance,
          liveRes.degraded,
          liveRes.maintenance,
        );
        degraded = nextHealth.degraded;
        maintenance = nextHealth.maintenance;
        if (!merged.needsFullReconcile) return;
        reconcileFull = true;
      }
      const fullRes = await mockFetchMyRequests(
        force ? { force: true } : reconcileFull ? { force: true, signal } : { signal },
      );
      hasLoadedFull = true;
      requests = fullRes.requests;
      quota = fullRes.quota ?? null;
      degraded = fullRes.degraded ?? {};
      maintenance = fullRes.maintenance ?? [];
    };

    // 1. Mount: scope=full
    await runFetch(new AbortController().signal);
    assert.deepEqual(calls, [{ scope: "full", force: false }]);
    assert.equal(requests[0].progress, 35);
    assert.equal(quota.movie.used, 3);

    // 2. Active 10s poll: scope=live updates progress & ETA in place, preserves quota & pulsarr/plex notices
    phase = "tick1";
    await runFetch(new AbortController().signal);
    assert.deepEqual(calls, [
      { scope: "full", force: false },
      { scope: "live", force: false },
    ]);
    assert.equal(requests[0].progress, 78);
    assert.equal(requests[0].eta, "2m");
    assert.equal(requests[0].poster, "https://img.example/dune2.jpg");
    assert.equal(quota.movie.used, 3);
    assert.deepEqual(degraded, { pulsarr: "Slow quota" });
    assert.deepEqual(maintenance, ["plex"]);

    // 3. Download finishes and disappears from live response -> triggers 1 scope=full reconciliation
    phase = "finished";
    await runFetch(new AbortController().signal);
    assert.deepEqual(calls, [
      { scope: "full", force: false },
      { scope: "live", force: false },
      { scope: "live", force: false },
      { scope: "full", force: true },
    ]);
    assert.equal(requests[0].status, "completed");
    assert.equal(requests[0].plex_url, "https://app.plex.tv/dune2");
    assert.equal(quota.movie.used, 2);

    // 4. Manual refresh: scope=full with force=true
    phase = "manual";
    await runFetch(true);
    assert.deepEqual(calls.at(-1), { scope: "full", force: true });
  });
});
