import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { createServer } from "vite";

globalThis.window = globalThis;
if (!globalThis.document) {
  globalThis.document = { documentElement: { lang: "en" } };
}

const server = await createServer({
  server: { middlewareMode: true, hmr: false },
  appType: "custom",
});

const requestsMod = await server.ssrLoadModule("./src/pages/Requests.tsx");

const {
  buildDiscoverStatusIndex,
  matchDiscoverCandidateStatus,
  buildWatchlistKeyIndex,
  resolveItemRatingKey,
  buildWatchlistHeldItems,
} = requestsMod;

test.after(async () => {
  await server.close();
});

function makeRequest(overrides = {}) {
  return {
    id: "1",
    title: "Dune",
    year: 2021,
    media_type: "movie",
    thumb: null,
    status: "completed",
    progress: 100,
    download_speed: null,
    eta: null,
    created_at: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

test("matchDiscoverCandidateStatus matches exact rating_key and does not collide on remakes", () => {
  const index = buildDiscoverStatusIndex([
    makeRequest({
      id: "10",
      rating_key: "rk-dune-2021",
      title: "Dune",
      year: 2021,
      media_type: "movie",
      status: "completed",
    }),
  ]);

  assert.equal(
    matchDiscoverCandidateStatus(
      { rating_key: "rk-dune-2021", title: "Dune", year: 2021, media_type: "movie" },
      index,
    ),
    "completed",
  );
  // 1984 remake with same title must remain requestable
  assert.equal(
    matchDiscoverCandidateStatus(
      { rating_key: "rk-dune-1984", title: "Dune", year: 1984, media_type: "movie" },
      index,
    ),
    null,
  );
});

test("matchDiscoverCandidateStatus disambiguates movie and show pairs sharing a title", () => {
  const index = buildDiscoverStatusIndex([
    makeRequest({
      id: "20",
      rating_key: null,
      title: "Fargo",
      year: 1996,
      media_type: "movie",
      status: "queued",
    }),
    makeRequest({
      id: "21",
      rating_key: "rk-fargo-show",
      title: "Fargo",
      year: 2014,
      media_type: "show",
      status: "downloading",
    }),
  ]);

  // Movie matches movie (via composite fallback since rating_key is null)
  assert.equal(
    matchDiscoverCandidateStatus(
      { rating_key: "rk-fargo-1996", title: "Fargo", year: 1996, media_type: "movie" },
      index,
    ),
    "queued",
  );
  // Show with same year as movie does not collide with movie
  assert.equal(
    matchDiscoverCandidateStatus(
      { rating_key: "rk-fargo-show-1996", title: "Fargo", year: 1996, media_type: "show" },
      index,
    ),
    null,
  );
  // Exact show matches by rating_key
  assert.equal(
    matchDiscoverCandidateStatus(
      { rating_key: "rk-fargo-show", title: "Fargo", year: 2014, media_type: "show" },
      index,
    ),
    "downloading",
  );
});

test("matchDiscoverCandidateStatus handles null-year fallback safely without crashing", () => {
  const index = buildDiscoverStatusIndex([
    makeRequest({
      id: "30",
      rating_key: null,
      title: "Avatar",
      year: null,
      media_type: "movie",
      status: "queued",
    }),
    makeRequest({
      id: "31",
      rating_key: null,
      title: "Shogun",
      year: 2024,
      media_type: "show",
      status: "completed",
    }),
  ]);

  // Existing request has null year, candidate has year -> matches on (media_type, title)
  assert.equal(
    matchDiscoverCandidateStatus(
      { rating_key: "rk-avatar-2009", title: "Avatar", year: 2009, media_type: "movie" },
      index,
    ),
    "queued",
  );
  // Different media_type with null year does not collide
  assert.equal(
    matchDiscoverCandidateStatus(
      { rating_key: "rk-avatar-show", title: "Avatar", year: 2005, media_type: "show" },
      index,
    ),
    null,
  );
  // Candidate has null year, existing request has year -> matches on (media_type, title)
  assert.equal(
    matchDiscoverCandidateStatus(
      { rating_key: "rk-shogun", title: "Shogun", year: null, media_type: "show" },
      index,
    ),
    "completed",
  );
});

test("matchDiscoverCandidateStatus skips composite fallback when both sides have distinct rating_keys", () => {
  const index = buildDiscoverStatusIndex([
    makeRequest({
      id: "40",
      rating_key: "rk-dune-2021",
      title: "Dune",
      year: null,
      media_type: "movie",
      status: "completed",
    }),
  ]);

  assert.equal(
    matchDiscoverCandidateStatus(
      { rating_key: "rk-dune-1984", title: "Dune", year: 1984, media_type: "movie" },
      index,
    ),
    null,
  );
});

test("buildDiscoverStatusIndex ignores cancelled requests and hiddenWatchlistKeys and maps held_reason to held", () => {
  const index = buildDiscoverStatusIndex(
    [
      makeRequest({
        id: "50",
        rating_key: "rk-cancelled",
        title: "Cancelled Film",
        year: 2023,
        media_type: "movie",
        status: "cancelled",
      }),
      makeRequest({
        id: "wl-rk-hidden",
        rating_key: "rk-hidden",
        title: "Removed Watchlist Film",
        year: 2024,
        media_type: "movie",
        status: "queued",
      }),
      makeRequest({
        id: "51",
        rating_key: "rk-held-quota",
        title: "Quota Held Film",
        year: 2024,
        media_type: "movie",
        status: "queued",
        held_reason: "quota_exceeded",
      }),
      makeRequest({
        id: "52",
        rating_key: "rk-held-pending",
        title: "Pending Approval Show",
        year: 2024,
        media_type: "show",
        status: "queued",
        held_reason: "pending_approval",
      }),
    ],
    new Set(["rk-hidden"]),
  );

  assert.equal(
    matchDiscoverCandidateStatus(
      { rating_key: "rk-cancelled", title: "Cancelled Film", year: 2023, media_type: "movie" },
      index,
    ),
    null,
  );
  assert.equal(
    matchDiscoverCandidateStatus(
      { rating_key: "rk-hidden", title: "Removed Watchlist Film", year: 2024, media_type: "movie" },
      index,
    ),
    null,
  );
  assert.equal(
    matchDiscoverCandidateStatus(
      { rating_key: "rk-held-quota", title: "Quota Held Film", year: 2024, media_type: "movie" },
      index,
    ),
    "held",
  );
  assert.equal(
    matchDiscoverCandidateStatus(
      { rating_key: "rk-held-pending", title: "Pending Approval Show", year: 2024, media_type: "show" },
      index,
    ),
    "held",
  );
});

test("watchlistKeyIndex and buildWatchlistHeldItems deduplicate by rating_key and composite key", () => {
  const quota = {
    movie: null,
    show: null,
    any_exceeded: false,
    watchlist_items: [
      {
        title: "Dune",
        media_type: "movie",
        year: 2021,
        rating_key: "rk-dune-2021",
        status: "available",
        thumb: null,
      },
      {
        title: "Dune",
        media_type: "movie",
        year: 1984,
        rating_key: "rk-dune-1984",
        status: "watchlist",
        thumb: null,
      },
      {
        title: "Dune",
        media_type: "show",
        year: 2000,
        rating_key: "rk-dune-2000-show",
        status: "watchlist",
        thumb: null,
      },
    ],
    pending_items: [],
  };

  const keyIndex = buildWatchlistKeyIndex(quota);

  // Legacy audit row for Dune 1984 without rating_key resolves to rk-dune-1984, not rk-dune-2021
  assert.equal(
    resolveItemRatingKey(
      { id: "101", rating_key: null, title: "Dune", media_type: "movie", year: 1984 },
      keyIndex,
    ),
    "rk-dune-1984",
  );
  // Dune 2000 show resolves to show key
  assert.equal(
    resolveItemRatingKey(
      { id: "102", rating_key: null, title: "Dune", media_type: "show", year: 2000 },
      keyIndex,
    ),
    "rk-dune-2000-show",
  );

  const held = buildWatchlistHeldItems(
    [
      makeRequest({
        id: "100",
        rating_key: "rk-dune-2021",
        title: "Dune",
        year: 2021,
        media_type: "movie",
        status: "completed",
      }),
    ],
    quota,
    keyIndex,
  );

  // All 3 distinct releases must appear in Watchlist/Held without title-only collision
  assert.equal(held.length, 3);
  assert.deepEqual(
    held.map((item) => item.rating_key),
    ["rk-dune-2021", "rk-dune-1984", "rk-dune-2000-show"],
  );
});

test("Requests.tsx clears requestedKeys on cancel and watchlist removal and renders year/type badges", () => {
  const src = fs.readFileSync("./src/pages/Requests.tsx", "utf-8");
  const discoverSrc = fs.readFileSync("./src/pages/requests/DiscoverSearchSection.tsx", "utf-8");

  // handleConfirmCancel clears requestedKeys
  const cancelBlock = src.match(
    /const handleConfirmCancel = async \(\) => \{[\s\S]*?finally \{\s*setCancelling\(false\);\s*\}\s*\};/,
  );
  assert.ok(cancelBlock, "handleConfirmCancel must exist");
  assert.match(cancelBlock[0], /setRequestedKeys\(/, "handleConfirmCancel must clear requestedKeys");

  // commitWatchlistRemove clears requestedKeys
  const removeBlock = src.match(
    /const commitWatchlistRemove = useCallback\([\s\S]*?\[fetchMyRequests\],\s*\);/,
  );
  assert.ok(removeBlock, "commitWatchlistRemove must exist");
  assert.match(
    removeBlock[0],
    /setRequestedKeys\(/,
    "commitWatchlistRemove must clear requestedKeys",
  );

  // Discover rows use matchDiscoverCandidateStatus instead of title-only requestStatusByNorm
  assert.ok(!src.includes("requestStatusByNorm"), "title-only requestStatusByNorm must be removed");
  assert.ok(!discoverSrc.includes("requestStatusByNorm"), "title-only requestStatusByNorm must be removed");
  assert.ok(
    discoverSrc.includes("matchDiscoverCandidateStatus(c, discoverStatusIndex)"),
    "Discover rows must match via matchDiscoverCandidateStatus",
  );
  // Dedicated dot-separated year and media type metadata line
  assert.match(
    discoverSrc,
    /\[(?:c|candidate)\.year,\s*mediaTypeLabel\]\.filter\(Boolean\)\.join\(" · "\)/,
  );
  assert.match(discoverSrc, /<p[^>]*>\s*\{metadataLine\}\s*<\/p>/);
});
