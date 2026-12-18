import assert from "node:assert";
import fs from "node:fs";
import { createServer } from "vite";

// Regression suite for RequestsPage window refresh, hardened mergeRequestPages,
// cache subscriber safety, and empty filtered tab Load Older controls.
// Run via: cd frontend && npm test

console.log("=== RequestsPage Window Refresh & Empty-Tab Pagination Suite ===");

const server = await createServer({
  server: { middlewareMode: true },
  appType: "custom",
});

try {
  globalThis.window = globalThis;
  const requestsMod = await server.ssrLoadModule("./src/pages/Requests.tsx");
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

  // 2. fetchRequestsWindow refreshes full loaded window on poll, manual refresh, and cancel
  {
    const calls = [];
    // Simulated backend state: 100 items initially; item #60 on page 2 transitions on poll/cancel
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

    // Initial page 1 (limit=50): omits limit/offset so /requests/me cache key is preserved
    const p1 = await requestsMod.fetchRequestsWindow(50, undefined, fakeFetchPage);
    assert.strictEqual(p1.requests.length, 50);
    assert.strictEqual(p1.has_more, true);
    assert.deepStrictEqual(calls[0], {});

    // Expanded window (limit=100): single request with offset=0, limit=100
    const p2 = await requestsMod.fetchRequestsWindow(100, undefined, fakeFetchPage);
    assert.strictEqual(p2.requests.length, 100);
    assert.strictEqual(p2.requests[60].status, "queued");
    assert.deepStrictEqual(calls[1], { limit: 100, offset: 0 });

    // Polling tick after item #60 transitions to completed updates page-2 item in-place
    page2ItemStatus = "completed";
    const polled = await requestsMod.fetchRequestsWindow(100, undefined, fakeFetchPage);
    assert.strictEqual(polled.requests[60].status, "completed");

    // Manual refresh passes force: true across the full loaded window
    const refreshed = await requestsMod.fetchRequestsWindow(100, { force: true }, fakeFetchPage);
    assert.deepStrictEqual(calls[3], { limit: 100, offset: 0, force: true });
    assert.strictEqual(refreshed.requests[60].status, "completed");

    // Cancelling item #180 (index 60, on page 2) and refreshing removes/updates it immediately
    page2ItemRemoved = true;
    const afterCancel = await requestsMod.fetchRequestsWindow(100, undefined, fakeFetchPage);
    assert.strictEqual(
      afterCancel.requests.some((r) => r.id === "180"),
      false,
      "Cancelled page-2 item must be removed after window refresh",
    );

    // Multi-page window when loadedLimit > 200 (API max limit)
    calls.length = 0;
    const expanded = await requestsMod.fetchRequestsWindow(250, { force: true }, fakeFetchPage);
    assert.deepStrictEqual(calls, [
      { limit: 200, offset: 0, force: true },
      { limit: 50, offset: 200, force: true },
    ]);
    assert.strictEqual(expanded.requests.length, 239);
    assert.strictEqual(expanded.has_more, false);
  }
  console.log("✓ fetchRequestsWindow refreshes full window on poll, manual refresh, cancel, and >200 chunks");

  // 3. Static wiring checks on Requests.tsx
  const src = fs.readFileSync("./src/pages/Requests.tsx", "utf-8").replace(/\r\n/g, "\n");

  assert(!src.includes("olderRequestsRef"), "olderRequestsRef must be removed in favor of loadedLimitRef");
  assert(!src.includes("nextOffsetRef"), "nextOffsetRef must be removed in favor of loadedLimitRef");
  assert(src.includes("loadedLimitRef"), "Requests.tsx must track loaded window via loadedLimitRef");

  // Cache subscriber must not overwrite expanded windows with page-1 cache payloads
  const subMatch = src.match(/subscribeApiCache<[\s\S]*?>\("\/requests\/me", \(data\) => \{([\s\S]*?)\n    \}\);/);
  assert(subMatch, "Must find /requests/me cache subscriber");
  assert(
    subMatch[1].includes("loadedLimitRef.current <= REQUESTS_PAGE_SIZE"),
    "Cache subscriber must guard against overwriting expanded loadedLimitRef windows",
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
  console.log("✓ Requests.tsx wiring for loadedLimitRef, cache subscriber, and empty-tab EmptyState verified");

  // 4. i18n parity check for emptyFilteredHasMoreBlurb in EN and EL
  const i18n = i18nMod.default;
  const enVal = i18n.getResource("en", "translation", "requests.emptyFilteredHasMoreBlurb");
  const elVal = i18n.getResource("el", "translation", "requests.emptyFilteredHasMoreBlurb");
  assert(typeof enVal === "string" && enVal.length > 0, "EN requests.emptyFilteredHasMoreBlurb must be defined");
  assert(typeof elVal === "string" && elVal.length > 0, "EL requests.emptyFilteredHasMoreBlurb must be defined");
  assert.notStrictEqual(enVal, elVal, "EL translation must be localized, not copied from EN");
  console.log("✓ EN and EL i18n translations for emptyFilteredHasMoreBlurb verified");

  console.log("\nALL WINDOW REFRESH & PAGINATION CHECKS PASSED!");
} finally {
  await server.close();
}
