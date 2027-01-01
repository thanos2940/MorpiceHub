import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createServer } from "vite";

// Regression suite for disambiguated Discover search status indexing,
// requestedKeys cleanup on removal/cancellation, and status-accurate Discover badges.

globalThis.window = globalThis;
if (!globalThis.document) {
  globalThis.document = { documentElement: { lang: "en" } };
}

const server = await createServer({
  server: { middlewareMode: true, hmr: false },
  appType: "custom",
});

const { default: i18n } = await server.ssrLoadModule("./src/i18n.ts");
const { default: DiscoverSearchSection } = await server.ssrLoadModule(
  "./src/pages/requests/DiscoverSearchSection.tsx",
);
const requestsMod = await server.ssrLoadModule("./src/pages/Requests.tsx");
const {
  buildDiscoverStatusIndex,
  matchDiscoverCandidateStatus,
  clearMatchingRequestedKeys,
  DISCOVER_STATUS_BADGE,
} = requestsMod;

test.after(async () => {
  await server.close();
});

test("buildDiscoverStatusIndex + matchDiscoverCandidateStatus disambiguates remakes by year within +/-1", () => {
  const requests = [
    { id: "r-dune-2021", title: "Dune (2021)", year: 2021, media_type: "movie", status: "completed" },
    { id: "r-suspiria-1977", title: "Suspiria", year: 1977, media_type: "movie", status: "downloading" },
  ];
  const index = buildDiscoverStatusIndex(requests);

  // Exact remake year match
  assert.strictEqual(
    matchDiscoverCandidateStatus(
      { rating_key: "rk-dune-2021", title: "Dune", year: 2021, media_type: "movie" },
      index,
    ),
    "completed",
  );
  // Within +/-1 year tolerance (e.g. regional release offset)
  assert.strictEqual(
    matchDiscoverCandidateStatus(
      { rating_key: "rk-dune-2022", title: "Dune", year: 2022, media_type: "movie" },
      index,
    ),
    "completed",
  );
  // Different remake year (1984 vs 2021) must NOT collide
  assert.strictEqual(
    matchDiscoverCandidateStatus(
      { rating_key: "rk-dune-1984", title: "Dune", year: 1984, media_type: "movie" },
      index,
    ),
    null,
  );
  // 2018 Suspiria remake must NOT collide with 1977 original
  assert.strictEqual(
    matchDiscoverCandidateStatus(
      { rating_key: "rk-suspiria-2018", title: "Suspiria", year: 2018, media_type: "movie" },
      index,
    ),
    null,
  );
});

test("matchDiscoverCandidateStatus separates movie vs show collisions and normalizes series/tv kinds", () => {
  const requests = [
    { id: "r-fargo-movie", title: "Fargo", year: 1996, media_type: "movie", status: "completed" },
    { id: "r-fargo-show", title: "Fargo", year: 2014, media_type: "series", status: "downloading" },
    { id: "r-shadow-show", title: "What We Do in the Shadows", year: 2019, media_type: "tv", status: "queued" },
  ];
  const index = buildDiscoverStatusIndex(requests);

  // Same-year movie vs show collision must not cross-match
  assert.strictEqual(
    matchDiscoverCandidateStatus(
      { rating_key: "rk-fargo-show-1996", title: "Fargo", year: 1996, media_type: "show" },
      index,
    ),
    null,
  );
  assert.strictEqual(
    matchDiscoverCandidateStatus(
      { rating_key: "rk-fargo-movie-2014", title: "Fargo", year: 2014, media_type: "movie" },
      index,
    ),
    null,
  );
  // Normalized series/tv -> show matches Discover show candidates
  assert.strictEqual(
    matchDiscoverCandidateStatus(
      { rating_key: "rk-fargo-show-2014", title: "Fargo", year: 2014, media_type: "show" },
      index,
    ),
    "downloading",
  );
  assert.strictEqual(
    matchDiscoverCandidateStatus(
      { rating_key: "rk-shadow-show-2019", title: "What We Do in the Shadows", year: 2019, media_type: "show" },
      index,
    ),
    "queued",
  );
});

test("matchDiscoverCandidateStatus matches wl- rating_key first even when title or year differs", () => {
  const requests = [
    { id: "wl-abc123", title: "Localized Title", year: 2020, media_type: "movie", status: "queued" },
    { id: "r-other", title: "Original Title", year: 2024, media_type: "movie", status: "completed" },
  ];
  const index = buildDiscoverStatusIndex(requests);

  assert.strictEqual(
    matchDiscoverCandidateStatus(
      { rating_key: "abc123", title: "Original Title", year: 2024, media_type: "movie" },
      index,
    ),
    "queued",
  );
});

test("matchDiscoverCandidateStatus allows media_type + title match when either side lacks year", () => {
  const requests = [
    { id: "r-no-year", title: "Arcane", year: null, media_type: "show", status: "downloading" },
    { id: "r-with-year", title: "Severance", year: 2022, media_type: "show", status: "queued" },
  ];
  const index = buildDiscoverStatusIndex(requests);

  // Request lacks year, candidate has year
  assert.strictEqual(
    matchDiscoverCandidateStatus(
      { rating_key: "rk-arcane", title: "Arcane", year: 2021, media_type: "show" },
      index,
    ),
    "downloading",
  );
  // Candidate lacks year, request has year
  assert.strictEqual(
    matchDiscoverCandidateStatus(
      { rating_key: "rk-sev", title: "Severance", year: null, media_type: "show" },
      index,
    ),
    "queued",
  );
  // Missing year still respects media_type
  assert.strictEqual(
    matchDiscoverCandidateStatus(
      { rating_key: "rk-arcane-movie", title: "Arcane", year: 2021, media_type: "movie" },
      index,
    ),
    null,
  );
});

test("buildDiscoverStatusIndex excludes cancelled items and hidden watchlist items filtered in visibleRequests", () => {
  const allRequests = [
    { id: "wl-hidden-1", title: "Dune", year: 2021, media_type: "movie", status: "queued" },
    { id: "r-cancelled", title: "Arrival", year: 2016, media_type: "movie", status: "cancelled" },
    { id: "wl-visible-2", title: "Blade Runner 2049", year: 2017, media_type: "movie", status: "queued" },
  ];
  const hiddenWatchlistKeys = new Set(["hidden-1"]);
  const visibleRequests = allRequests.filter(
    (r) => !(r.id.startsWith("wl-") && hiddenWatchlistKeys.has(r.id.replace(/^wl-/, "").trim())),
  );

  const index = buildDiscoverStatusIndex(visibleRequests);

  assert.strictEqual(
    matchDiscoverCandidateStatus(
      { rating_key: "hidden-1", title: "Dune", year: 2021, media_type: "movie" },
      index,
    ),
    null,
  );
  assert.strictEqual(
    matchDiscoverCandidateStatus(
      { rating_key: "rk-arrival", title: "Arrival", year: 2016, media_type: "movie" },
      index,
    ),
    null,
  );
  assert.strictEqual(
    matchDiscoverCandidateStatus(
      { rating_key: "visible-2", title: "Blade Runner 2049", year: 2017, media_type: "movie" },
      index,
    ),
    "queued",
  );
});

test("matchDiscoverCandidateStatus enforces stuck > importing > downloading > queued > completed precedence", () => {
  const requests = [
    { id: "r1", title: "Andor", year: 2022, media_type: "show", status: "completed" },
    { id: "r2", title: "Andor", year: 2022, media_type: "show", status: "queued" },
    { id: "r3", title: "Andor", year: 2022, media_type: "show", status: "downloading" },
    { id: "r3b", title: "Andor", year: 2022, media_type: "show", status: "importing" },
    { id: "r4", title: "Andor", year: 2022, media_type: "show", status: "stuck" },
    { id: "r4b", title: "Silo", year: 2023, media_type: "show", status: "completed" },
    { id: "r4c", title: "Silo", year: 2023, media_type: "show", status: "queued" },
    { id: "r4d", title: "Silo", year: 2023, media_type: "show", status: "downloading" },
    { id: "r4e", title: "Silo", year: 2023, media_type: "show", status: "importing" },
    { id: "r5", title: "The Bear", year: 2022, media_type: "show", status: "completed" },
    { id: "r6", title: "The Bear", year: 2022, media_type: "show", status: "downloading" },
    { id: "r7", title: "The Bear", year: 2022, media_type: "show", status: "queued" },
    { id: "r8", title: "Shogun", year: 2024, media_type: "show", status: "completed" },
    { id: "r9", title: "Shogun", year: 2024, media_type: "show", status: "queued" },
  ];
  const index = buildDiscoverStatusIndex(requests);

  assert.strictEqual(
    matchDiscoverCandidateStatus(
      { rating_key: "rk-andor", title: "Andor", year: 2022, media_type: "show" },
      index,
    ),
    "stuck",
  );
  assert.strictEqual(
    matchDiscoverCandidateStatus(
      { rating_key: "rk-silo", title: "Silo", year: 2023, media_type: "show" },
      index,
    ),
    "importing",
  );
  assert.strictEqual(
    matchDiscoverCandidateStatus(
      { rating_key: "rk-bear", title: "The Bear", year: 2022, media_type: "show" },
      index,
    ),
    "downloading",
  );
  assert.strictEqual(
    matchDiscoverCandidateStatus(
      { rating_key: "rk-shogun", title: "Shogun", year: 2024, media_type: "show" },
      index,
    ),
    "queued",
  );
});

test("DISCOVER_STATUS_BADGE maps every DiscoverRequestStatus including importing and held to its semantic tone, label key, and icon", () => {
  assert.deepStrictEqual(Object.keys(DISCOVER_STATUS_BADGE).sort(), [
    "completed",
    "downloading",
    "held",
    "importing",
    "queued",
    "stuck",
  ]);
  assert.deepStrictEqual(DISCOVER_STATUS_BADGE.importing, {
    toneClass: "bg-info/[0.14] text-info",
    labelKey: "requests.status.importing",
    icon: "clock",
  });
  assert.deepStrictEqual(DISCOVER_STATUS_BADGE.held, {
    toneClass: "bg-warning/[0.14] text-warning",
    labelKey: "requests.status.held",
    icon: "clock",
  });
  assert.deepStrictEqual(DISCOVER_STATUS_BADGE.completed, {
    toneClass: "bg-positive/[0.14] text-positive",
    labelKey: "requests.status.completed",
    icon: "check",
  });
  assert.deepStrictEqual(DISCOVER_STATUS_BADGE.downloading, {
    toneClass: "bg-accent/[0.15] text-accent-text",
    labelKey: "requests.status.downloading",
    icon: "clock",
  });
  assert.deepStrictEqual(DISCOVER_STATUS_BADGE.queued, {
    toneClass: "bg-fill-2 text-label-2",
    labelKey: "requests.status.queued",
    icon: "clock",
  });
  assert.deepStrictEqual(DISCOVER_STATUS_BADGE.stuck, {
    toneClass: "bg-warning/[0.14] text-warning",
    labelKey: "requests.status.stuck",
    icon: "alert",
  });
});

test("clearMatchingRequestedKeys removes cancelled entries without touching unrelated remakes or media types", () => {
  const prev = {
    "rk-dune-2021": { title: "Dune", media_type: "movie", year: 2021 },
    "rk-dune-1984": { title: "Dune", media_type: "movie", year: 1984 },
    "rk-fargo-show": { title: "Fargo", media_type: "show", year: 2014 },
  };

  // Non-watchlist cancel (no rating_key) clears only matching remake
  const afterDuneCancel = clearMatchingRequestedKeys(prev, {
    id: "radarr-42",
    title: "Dune (2021)",
    media_type: "movie",
    year: 2021,
  });
  assert.deepStrictEqual(Object.keys(afterDuneCancel), ["rk-dune-1984", "rk-fargo-show"]);

  // Watchlist cancel by wl- id clears by exact key
  const afterWlCancel = clearMatchingRequestedKeys(afterDuneCancel, {
    id: "wl-rk-fargo-show",
    title: "Different Localized Title",
    media_type: "series",
    year: 2014,
  });
  assert.deepStrictEqual(Object.keys(afterWlCancel), ["rk-dune-1984"]);

  // Unrelated cancel preserves object identity
  const unchanged = clearMatchingRequestedKeys(afterWlCancel, {
    id: "sonarr-99",
    title: "Dune",
    media_type: "show",
    year: 1984,
  });
  assert.strictEqual(unchanged, afterWlCancel);
});

test("Requests.tsx wires discoverStatusIndex to visibleRequests, syncs requestedKeys, and renders status-specific badges", () => {
  const src = fs.readFileSync("./src/pages/Requests.tsx", "utf-8");
  const discoverSrc = fs.readFileSync("./src/pages/requests/DiscoverSearchSection.tsx", "utf-8");

  assert.match(
    discoverSrc,
    /buildDiscoverStatusIndex\([\s\S]*watchlistHeldItems[\s\S]*hiddenWatchlistKeys/,
  );
  assert.match(src, /watchlistHeldItems=\{watchlistHeldItems\}/);
  assert.ok(!src.includes("requestStatusByNorm"), "Old title-only requestStatusByNorm map must be removed");
  assert.ok(!discoverSrc.includes("requestStatusByNorm"), "Old title-only requestStatusByNorm map must be removed");
  assert.match(discoverSrc, /!hiddenWatchlistKeys\.has\(c\.rating_key\)/);
  assert.match(src, /clearMatchingRequestedKeys\(prev,\s*cancelledItem\)/);
  assert.match(src, /delete next\[payload\.ratingKey\]/);

  // Status-specific semantic badge classes & localized labels
  assert.ok(src.includes('bg-positive/[0.14] text-positive'), "completed/requested badge must use positive token");
  assert.ok(src.includes('bg-info/[0.14] text-info'), "importing badge must use info token");
  assert.ok(src.includes('bg-accent/[0.15] text-accent-text'), "downloading badge must use accent token");
  assert.ok(src.includes('bg-fill-2 text-label-2'), "queued badge must use neutral fill-2/label-2 token");
  assert.ok(src.includes('bg-warning/[0.14] text-warning'), "stuck/held badge must use warning token");
  assert.ok(src.includes('"requests.status.completed"'));
  assert.ok(src.includes('"requests.status.downloading"'));
  assert.ok(src.includes('"requests.status.importing"'));
  assert.ok(src.includes('"requests.status.held"'));
  assert.ok(src.includes('"requests.status.queued"'));
  assert.ok(src.includes('"requests.status.stuck"'));
  assert.ok(discoverSrc.includes('t("requests.requested")'));
  assert.ok(discoverSrc.includes('btn btn-sm shrink-0 disabled:opacity-100'));
});

function decodeHtml(html) {
  return html
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");
}

function renderDiscoverSection(overrides = {}) {
  const props = {
    searchType: "all",
    onSearchTypeChange: () => {},
    searching: false,
    hasSearched: true,
    searchError: false,
    searchMaintenance: false,
    committedQuery: "dune",
    candidates: [],
    visibleRequests: [],
    requestingKeys: {},
    requestedKeys: {},
    hiddenWatchlistKeys: new Set(),
    onRetrySearch: () => {},
    onClearSearch: () => {},
    onRequest: () => {},
    ...overrides,
  };
  return renderToStaticMarkup(React.createElement(DiscoverSearchSection, props));
}

test("Requests.tsx clears stale candidates on new Discover search and resets searchMaintenance on clear", () => {
  const src = fs.readFileSync("./src/pages/Requests.tsx", "utf-8");

  assert.match(
    src,
    /const handleClearSearch = useCallback\(\(\) => \{[\s\S]*?setCandidates\(\[\]\);[\s\S]*?setSearchError\(false\);[\s\S]*?setSearchMaintenance\(false\);[\s\S]*?setSearching\(false\);[\s\S]*?\}, \[\]\);/,
    "handleClearSearch must clear searchMaintenance alongside candidates and searchError",
  );
  assert.match(
    src,
    /\} else \{[^}]*?if \(!isForcedRetry\) setCandidates\(\[\]\);\s*setSearching\(true\);\s*setSearchError\(false\);\s*setSearchMaintenance\(false\);/,
    "Discover search effect must clear prior candidates before starting a new request",
  );
});

test("DiscoverSearchSection exposes aria-busy, searching header, and dimmed non-interactive list while searching", async () => {
  await i18n.changeLanguage("en");
  const tEn = i18n.getFixedT("en");
  const sampleCandidate = {
    rating_key: "rk-dune-2021",
    title: "Dune",
    year: 2021,
    media_type: "movie",
    thumb: null,
    summary: "Paul Atreides arrives on Arrakis.",
  };

  const html = renderDiscoverSection({
    searching: true,
    candidates: [sampleCandidate],
  });

  assert.match(html, /<section[^>]*aria-busy="true"/);
  assert.ok(
    html.includes(tEn("requests.searching")),
    "Header must show searching text even if candidates are still present",
  );
  assert.match(html, /<ul[^>]*class="[^"]*opacity-50[^"]*pointer-events-none[^"]*"/);
});

test("DiscoverSearchSection renders maintenance and degraded banners with Retry above partial results", async () => {
  await i18n.changeLanguage("en");
  const tEn = i18n.getFixedT("en");
  const sampleCandidate = {
    rating_key: "rk-dune-2021",
    title: "Dune",
    year: 2021,
    media_type: "movie",
    thumb: null,
    summary: "Paul Atreides arrives on Arrakis.",
  };

  const maintHtml = renderDiscoverSection({
    candidates: [sampleCandidate],
    searchMaintenance: true,
  });
  assert.match(maintHtml, /role="status"/);
  assert.ok(maintHtml.includes(tEn("requests.searchMaintenanceBlurb")));
  assert.ok(maintHtml.includes(tEn("common.retry")));
  assert.ok(maintHtml.includes("Dune"));

  const degradedHtml = renderDiscoverSection({
    candidates: [sampleCandidate],
    searchError: true,
  });
  assert.match(degradedHtml, /role="alert"/);
  assert.ok(decodeHtml(degradedHtml).includes(tEn("requests.searchFailed")));
  assert.ok(degradedHtml.includes(tEn("common.retry")));
  assert.ok(degradedHtml.includes("Dune"));
});

test("DiscoverSearchSection renders framed ServiceStatusNotice maintenance recovery actions and preserves searchError precedence", async () => {
  for (const lang of ["en", "el"]) {
    await i18n.changeLanguage(lang);
    const tFixed = i18n.getFixedT(lang);

    const maintHtml = renderDiscoverSection({
      searchMaintenance: true,
      searchError: false,
      candidates: [],
    });
    assert.match(maintHtml, /role="status"/);
    assert.match(maintHtml, /card px-6 py-10/);
    assert.ok(decodeHtml(maintHtml).includes(tFixed("requests.searchMaintenanceTitle")));
    assert.ok(decodeHtml(maintHtml).includes(tFixed("requests.searchMaintenanceBlurb")));
    assert.ok(decodeHtml(maintHtml).includes(tFixed("common.retry")));
    assert.ok(decodeHtml(maintHtml).includes(tFixed("requests.clearSearch")));

    // When both searchError and searchMaintenance are true, searchError takes precedence
    const bothHtml = renderDiscoverSection({
      searchMaintenance: true,
      searchError: true,
      candidates: [],
    });
    assert.match(bothHtml, /role="alert"/);
    assert.ok(decodeHtml(bothHtml).includes(tFixed("requests.searchFailed")));
    assert.ok(decodeHtml(bothHtml).includes(tFixed("common.retry")));
    assert.ok(decodeHtml(bothHtml).includes(tFixed("requests.clearSearch")));
    assert.ok(!decodeHtml(bothHtml).includes(tFixed("requests.searchMaintenanceTitle")));
  }
});

test("DiscoverCandidateRow stacks action pill below metadata on mobile and aligns title/metadata hierarchy with RequestCard", () => {
  const discoverSrc = fs.readFileSync("./src/pages/requests/DiscoverSearchSection.tsx", "utf-8");
  const i18nSrc = fs.readFileSync("./src/i18n.ts", "utf-8");

  const rowStart = discoverSrc.indexOf("const DiscoverCandidateRow = memo(");
  const rowEnd = discoverSrc.indexOf("export default function DiscoverSearchSection");
  assert.ok(rowStart !== -1 && rowEnd > rowStart, "DiscoverCandidateRow definition must exist");
  const rowSrc = discoverSrc.slice(rowStart, rowEnd);

  // Top-align poster on mobile, center on sm:+
  assert.match(rowSrc, /<li className="row items-start gap-3\.5 py-3 sm:items-center">/);
  // Responsive content-and-action wrapper stacks below sm: and aligns horizontally on sm:+
  assert.match(
    rowSrc,
    /className="flex min-w-0 flex-1 flex-col gap-2\.5 sm:flex-row sm:items-center sm:gap-3\.5"/,
  );
  // Full-width two-line title instead of single-line truncate
  assert.ok(
    rowSrc.includes('className="line-clamp-2 text-body font-semibold text-label"'),
    "DiscoverCandidateRow title must use line-clamp-2",
  );
  assert.ok(
    !rowSrc.includes("truncate text-body font-semibold"),
    "DiscoverCandidateRow title must not use single-line truncate",
  );
  // Dedicated dot-separated metadata line omitting empty segments cleanly
  assert.match(
    rowSrc,
    /\[candidate\.year,\s*mediaTypeLabel\]\.filter\(Boolean\)\.join\(" · "\)/,
  );
  assert.ok(
    rowSrc.includes('className="mt-0.5 text-subhead tabular-nums text-label-2"'),
    "Metadata line must use subhead tabular-nums text-label-2 styling",
  );
  // Two-line summary on mobile, one-line on sm:+
  assert.ok(
    rowSrc.includes('className="mt-1 line-clamp-2 text-footnote text-label-3 sm:line-clamp-1"'),
    "Summary must clamp to 2 lines on mobile and 1 line on sm:+",
  );
  // Left-aligned action button below metadata on mobile (wrapping on narrow screens), centered on sm:+, keeping btn-sm 44px touch target
  assert.ok(rowSrc.includes("btn btn-sm shrink-0 disabled:opacity-100"));
  assert.ok(rowSrc.includes("max-w-full self-start whitespace-normal sm:self-center"));
  // Existing EN/EL status keys remain intact in i18n
  assert.ok(i18nSrc.includes('downloading: "Downloading"'));
  assert.ok(i18nSrc.includes('importing: "Importing"'));
  assert.ok(i18nSrc.includes('downloading: "Σε λήψη"'));
  assert.ok(i18nSrc.includes('importing: "Εισαγωγή"'));
});

async function renderDiscover({ lang = "en", props = {} } = {}) {
  await i18n.changeLanguage(lang);
  const noop = () => {};
  return renderToStaticMarkup(
    React.createElement(
      I18nextProvider,
      { i18n },
      React.createElement(DiscoverSearchSection, {
        searchType: "all",
        onSearchTypeChange: noop,
        searching: false,
        hasSearched: true,
        searchError: false,
        searchMaintenance: false,
        committedQuery: "dune",
        candidates: [
          {
            rating_key: "rk-unrequested",
            title: "Dune: Messiah",
            year: 2026,
            media_type: "movie",
            thumb: null,
            summary: "Upcoming sequel",
          },
          {
            rating_key: "rk-existing",
            title: "Dune",
            year: 2021,
            media_type: "movie",
            thumb: null,
            summary: "Already completed",
          },
          {
            rating_key: "rk-session",
            title: "Dune: Prophecy",
            year: 2024,
            media_type: "show",
            thumb: null,
            summary: "Requested this session",
          },
        ],
        visibleRequests: [
          {
            id: "r-dune-2021",
            title: "Dune",
            year: 2021,
            media_type: "movie",
            status: "completed",
          },
        ],
        requestingKeys: {},
        requestedKeys: {
          "rk-session": { title: "Dune: Prophecy", media_type: "show", year: 2024 },
        },
        hiddenWatchlistKeys: new Set(),
        onRetrySearch: noop,
        onClearSearch: noop,
        onRequest: noop,
        ...props,
      }),
    ),
  );
}

test("DiscoverSearchSection disables unrequested candidates when canRequest is false while preserving existing badges in EN and EL", async () => {
  for (const lang of ["en", "el"]) {
    const t = i18n.getFixedT(lang);
    const disabledLabel = t("requests.requestsDisabledButton");
    const requestLabel = t("requests.request");
    const completedLabel = t("requests.status.completed");
    const requestedLabel = t("requests.requested");

    const disabledHtml = await renderDiscover({ lang, props: { canRequest: false } });
    // Unrequested row renders disabled button with neutral contrast token and localized disabled label
    assert.ok(
      disabledHtml.includes(`disabled="" class="btn btn-sm shrink-0 disabled:opacity-100 max-w-full self-start whitespace-normal sm:self-center bg-fill-2 text-label-2"><span>${disabledLabel}</span>`),
      `Expected disabled unrequested button with "${disabledLabel}" in ${lang}`,
    );
    assert.ok(
      !disabledHtml.includes(`<span>${requestLabel}</span>`),
      `Must not render active "${requestLabel}" label when canRequest is false (${lang})`,
    );
    assert.ok(
      !disabledHtml.includes("btn-tinted"),
      `Must not render active btn-tinted button when canRequest is false (${lang})`,
    );
    // Existing status badge and session-requested badge remain visible
    assert.ok(
      disabledHtml.includes(`bg-positive/[0.14] text-positive`) && disabledHtml.includes(`<span>${completedLabel}</span>`),
      `Must preserve Completed status badge when canRequest is false (${lang})`,
    );
    assert.ok(
      disabledHtml.includes(`<span>${requestedLabel}</span>`),
      `Must preserve Requested session badge when canRequest is false (${lang})`,
    );

    // Permitted users (default canRequest=true) still see enabled Request button
    const enabledHtml = await renderDiscover({ lang });
    assert.ok(
      enabledHtml.includes(`class="btn btn-sm shrink-0 disabled:opacity-100 max-w-full self-start whitespace-normal sm:self-center btn-tinted"><span>${requestLabel}</span>`),
      `Expected enabled Request button when canRequest is true (${lang})`,
    );
    assert.ok(
      !enabledHtml.includes(`<span>${disabledLabel}</span>`),
      `Must not render "${disabledLabel}" when canRequest is true (${lang})`,
    );
  }
});

test("DiscoverSearchSection renders server-enriched Available, amber Held for quota_exceeded/watchlistHeldItems, and clears hiddenWatchlistKeys in EN and EL", async () => {
  for (const lang of ["en", "el"]) {
    const t = i18n.getFixedT(lang);
    const availableLabel = t("requests.status.completed");
    const heldLabel = t("requests.status.held");
    const requestedLabel = t("requests.requested");
    const requestLabel = t("requests.request");

    const html = await renderDiscover({
      lang,
      props: {
        candidates: [
          {
            rating_key: "rk-plex-avail",
            title: "Dune: Part Two",
            year: 2024,
            media_type: "movie",
            thumb: null,
            summary: "Already on Plex",
            available_on_server: true,
            existing_status: "completed",
            held_reason: null,
          },
          {
            rating_key: "rk-quota-held",
            title: "Dune: Prophecy",
            year: 2024,
            media_type: "show",
            thumb: null,
            summary: "Quota exceeded submission",
          },
          {
            rating_key: "rk-wl-held",
            title: "Dune Messiah",
            year: 2026,
            media_type: "movie",
            thumb: null,
            summary: "From watchlistHeldItems",
          },
          {
            rating_key: "rk-already-avail-session",
            title: "Dune",
            year: 1984,
            media_type: "movie",
            thumb: null,
            summary: "Already available on create",
          },
          {
            rating_key: "rk-std-submitted",
            title: "Children of Dune",
            year: 2003,
            media_type: "show",
            thumb: null,
            summary: "Standard watchlist submission",
          },
          {
            rating_key: "rk-removed-wl",
            title: "Removed From Watchlist",
            year: 2025,
            media_type: "movie",
            thumb: null,
            summary: "Removed by user",
            existing_status: "held",
            held_reason: "quota_exceeded",
          },
        ],
        visibleRequests: [
          {
            id: "audit-removed",
            rating_key: "rk-removed-wl",
            title: "Removed From Watchlist",
            year: 2025,
            media_type: "movie",
            status: "queued",
            held_reason: "quota_exceeded",
          },
        ],
        watchlistHeldItems: [
          {
            id: "wl-rk-wl-held",
            rating_key: "rk-wl-held",
            title: "Dune Messiah",
            year: 2026,
            media_type: "movie",
            status: "queued",
            held_reason: "watchlist_cap",
          },
        ],
        requestedKeys: {
          "rk-quota-held": {
            title: "Dune: Prophecy",
            media_type: "show",
            year: 2024,
            outcome: "quota_exceeded",
          },
          "rk-already-avail-session": {
            title: "Dune",
            media_type: "movie",
            year: 1984,
            outcome: "already_available",
          },
          "rk-std-submitted": {
            title: "Children of Dune",
            media_type: "show",
            year: 2003,
            outcome: "watchlist_submitted",
          },
        },
        hiddenWatchlistKeys: new Set(["rk-removed-wl"]),
      },
    });

    // Server-enriched Available + session already_available render green Available badge
    assert.ok(
      html.includes(`bg-positive/[0.14] text-positive`) &&
        html.includes(`<span>${availableLabel}</span>`),
      `Expected green Available badge in ${lang}`,
    );
    // quota_exceeded session + watchlistHeldItems render amber Held badge (warning token)
    const heldMatches = html.match(new RegExp(`bg-warning/\\[0\\.14\\] text-warning[^>]*><svg[^>]*>[\\s\\S]*?</svg><span>${heldLabel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}</span>`, "g")) || [];
    assert.strictEqual(
      heldMatches.length,
      2,
      `Expected 2 amber Held badges (quota_exceeded session + watchlistHeldItems) in ${lang}, got ${heldMatches.length}`,
    );
    // Standard watchlist_submitted still renders Requested!
    assert.ok(
      html.includes(`<span>${requestedLabel}</span>`),
      `Expected Requested! badge for standard watchlist_submitted in ${lang}`,
    );
    // Removed watchlist item clears both stale server & client badges and restores active Request button
    assert.ok(
      html.includes(`btn-tinted"><span>${requestLabel}</span>`),
      `Expected active Request button for hiddenWatchlistKeys item in ${lang}`,
    );
  }
});

