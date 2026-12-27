import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createServer } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FRONTEND_ROOT = path.resolve(__dirname, "..");
const SRC_DIR = path.resolve(FRONTEND_ROOT, "src");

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
  server: { middlewareMode: true, hmr: false },
  appType: "custom",
  logLevel: "silent",
});

const i18nMod = await server.ssrLoadModule("./src/i18n.ts");
const i18n = i18nMod.default;
const {
  excludeMaintenanceFromDegraded,
  formatServiceNames,
  formatDegradedServices,
} = await server.ssrLoadModule("./src/utils/statusMappers.ts");
const { InlineErrorBanner } = await server.ssrLoadModule(
  "./src/components/InlineErrorBanner.tsx",
);
const {
  ServiceStatusNotice,
  resolveEmptyStatePrecedence,
  resolveStatusBanner,
} = await server.ssrLoadModule("./src/components/ServiceStatusNotice.tsx");
const { default: LeavingSoonTab } = await server.ssrLoadModule(
  "./src/pages/requests/LeavingSoonTab.tsx",
);
const { default: SubtitleLibraryPicker } = await server.ssrLoadModule(
  "./src/pages/subtitles/SubtitleLibraryPicker.tsx",
);
const { default: DiscoverSearchSection } = await server.ssrLoadModule(
  "./src/pages/requests/DiscoverSearchSection.tsx",
);
const { default: DownloadsTab } = await server.ssrLoadModule(
  "./src/pages/admin/DownloadsTab.tsx",
);
const { fetchRequestsWindow } = await server.ssrLoadModule("./src/pages/Requests.tsx");

test.after(async () => {
  await server.close();
});

async function renderInLang(lang, element) {
  await i18n.changeLanguage(lang);
  return renderToStaticMarkup(
    React.createElement(I18nextProvider, { i18n }, element),
  );
}

test("resolveEmptyStatePrecedence enforces error > maintenance > degraded > empty", () => {
  // Error beats everything
  assert.equal(
    resolveEmptyStatePrecedence({
      hasError: true,
      maintenance: ["radarr"],
      degraded: { sonarr: "502" },
    }),
    "error",
  );

  // Maintenance array beats degraded and empty
  assert.equal(
    resolveEmptyStatePrecedence({
      hasError: false,
      maintenance: ["maintainerr"],
      degraded: { maintainerr: "paused" },
    }),
    "maintenance",
  );

  // Maintenance boolean beats degraded and empty
  assert.equal(
    resolveEmptyStatePrecedence({
      hasError: false,
      maintenance: true,
      degraded: { tautulli: "paused" },
    }),
    "maintenance",
  );

  // Degraded beats empty when no error or maintenance
  assert.equal(
    resolveEmptyStatePrecedence({
      hasError: false,
      maintenance: [],
      degraded: { radarr: "503" },
    }),
    "degraded",
  );

  // Empty fallback when all clear
  assert.equal(
    resolveEmptyStatePrecedence({
      hasError: false,
      maintenance: [],
      degraded: {},
    }),
    "empty",
  );
  assert.equal(resolveEmptyStatePrecedence({}), "empty");
});

test("formatServiceNames formats both degraded maps and maintenance arrays by role in EN and EL", () => {
  const tEn = i18n.getFixedT("en");
  const tEl = i18n.getFixedT("el");

  // Maintenance array — admin sees canonical integration names
  assert.equal(
    formatServiceNames(["radarr", "sonarr", "maintainerr", "tautulli", "omnisub"], true, tEn),
    "Radarr, Sonarr, Maintainerr, Tautulli, OmniSub",
  );
  assert.equal(
    formatServiceNames(["radarr", "radarr", "plex_discover"], true, tEn),
    "Radarr, Plex Discover",
  );

  // Maintenance array — standard member sees plain localized labels in EN
  const memberMaintEn = formatServiceNames(
    ["radarr", "sonarr", "maintainerr", "tautulli", "omnisub"],
    false,
    tEn,
  );
  assert.equal(
    memberMaintEn,
    "movie tracking, TV tracking, cleanup schedule, playback monitoring, subtitle service",
  );
  assert.doesNotMatch(memberMaintEn, /Radarr|Sonarr|Maintainerr|Tautulli|OmniSub/i);

  // Maintenance array — standard member sees plain localized labels in EL
  const memberMaintEl = formatServiceNames(
    ["radarr", "sonarr", "maintainerr", "tautulli", "omnisub"],
    false,
    tEl,
  );
  assert.equal(
    memberMaintEl,
    "παρακολούθηση ταινιών, παρακολούθηση σειρών, πρόγραμμα εκκαθάρισης, παρακολούθηση αναπαραγωγής, υπηρεσία υποτίτλων",
  );
  assert.doesNotMatch(memberMaintEl, /Radarr|Sonarr|Maintainerr|Tautulli|OmniSub/i);

  // Degraded map via formatDegradedServices delegates identically
  assert.equal(
    formatDegradedServices({ radarr: "timeout", sonarr: "502" }, false, tEn),
    "movie tracking, TV tracking",
  );
  assert.equal(
    formatDegradedServices({ radarr: "timeout", sonarr: "502" }, true, tEn),
    "Radarr, Sonarr",
  );

  // Empty / null inputs
  assert.equal(formatServiceNames([], false, tEn), "");
  assert.equal(formatServiceNames({}, true, tEn), "");
  assert.equal(formatServiceNames(null, false, tEn), "");
});

test("ServiceStatusNotice renders distinct maintenance and degraded banners and framed empty states in EN and EL", async () => {
  for (const lang of ["en", "el"]) {
    const tFixed = i18n.getFixedT(lang);

    // Maintenance inline banner uses role="status" and amber maintenance styling
    const maintBanner = await renderInLang(
      lang,
      React.createElement(ServiceStatusNotice, {
        kind: "maintenance",
        variant: "banner",
        message: tFixed("subtitles.searchMaintenanceBanner", { services: "Radarr" }),
        onRetry: () => {},
      }),
    );
    assert.match(maintBanner, /role="status"/);
    assert.doesNotMatch(maintBanner, /role="alert"/);
    assert.match(maintBanner, /bg-warning\/\[0\.08\]/);
    assert.match(maintBanner, new RegExp(tFixed("common.retry")));

    // Degraded inline banner delegates to InlineErrorBanner with role="alert"
    const degradedBanner = await renderInLang(
      lang,
      React.createElement(ServiceStatusNotice, {
        kind: "degraded",
        variant: "banner",
        message: tFixed("subtitles.searchDegradedBanner", { services: "Sonarr" }),
        onRetry: () => {},
      }),
    );
    assert.match(degradedBanner, /role="alert"/);
    assert.match(degradedBanner, /bg-warning\/\[0\.1\]/);
    assert.match(degradedBanner, new RegExp(tFixed("common.retry")));

    // Maintenance framed empty state uses role="status" and amber tone
    const maintEmpty = await renderInLang(
      lang,
      React.createElement(ServiceStatusNotice, {
        kind: "maintenance",
        variant: "empty",
        framed: true,
        title: tFixed("subtitles.searchMaintenanceTitle"),
        message: tFixed("subtitles.searchMaintenanceBlurb", { services: "Radarr" }),
        onRetry: () => {},
        secondaryAction: React.createElement(
          "button",
          { type: "button", className: "btn btn-plain" },
          tFixed("subtitles.clearSearch"),
        ),
      }),
    );
    assert.match(maintEmpty, /role="status"/);
    assert.match(maintEmpty, /card px-6 py-10/);
    assert.match(maintEmpty, /bg-warning\/\[0\.12\] text-warning/);
    assert.match(maintEmpty, new RegExp(tFixed("subtitles.searchMaintenanceTitle")));
    assert.match(maintEmpty, new RegExp(tFixed("subtitles.clearSearch")));

    // Degraded framed empty state uses role="alert" and amber tone
    const degradedEmpty = await renderInLang(
      lang,
      React.createElement(ServiceStatusNotice, {
        kind: "degraded",
        variant: "empty",
        framed: true,
        title: tFixed("subtitles.searchDegradedTitle"),
        message: tFixed("subtitles.searchDegradedBlurb", { services: "Sonarr" }),
        onRetry: () => {},
      }),
    );
    assert.match(degradedEmpty, /role="alert"/);
    assert.match(degradedEmpty, /bg-warning\/\[0\.12\] text-warning/);
    assert.match(degradedEmpty, new RegExp(tFixed("subtitles.searchDegradedTitle")));

    // Degraded unframed empty state for Requests uses role="alert", localized title/warning, and Retry
    const requestsDegradedEmpty = await renderInLang(
      lang,
      React.createElement(ServiceStatusNotice, {
        kind: "degraded",
        variant: "empty",
        framed: false,
        title: tFixed("requests.degradedTitle"),
        message: tFixed("requests.degradedWarning", { services: "Radarr" }),
        onRetry: () => {},
      }),
    );
    assert.match(requestsDegradedEmpty, /role="alert"/);
    assert.doesNotMatch(requestsDegradedEmpty, /card px-6 py-10/);
    assert.match(requestsDegradedEmpty, /bg-warning\/\[0\.12\] text-warning/);
    assert.match(requestsDegradedEmpty, new RegExp(tFixed("requests.degradedTitle")));
    assert.match(requestsDegradedEmpty, new RegExp(tFixed("common.retry")));
  }
});

test("InlineErrorBanner and ServiceStatusNotice banners stack vertically on mobile in EN and EL", async () => {
  for (const lang of ["en", "el"]) {
    const tFixed = i18n.getFixedT(lang);

    // InlineErrorBanner stacks vertically on phones and aligns horizontally on sm+
    const inlineBanner = await renderInLang(
      lang,
      React.createElement(InlineErrorBanner, {
        message: tFixed("requests.degradedWarning", { services: "Radarr" }),
        onRetry: () => {},
      }),
    );
    assert.match(inlineBanner, /role="alert"/);
    assert.match(inlineBanner, /flex-col items-stretch gap-3/);
    assert.match(inlineBanner, /sm:flex-row sm:items-center sm:justify-between/);
    assert.match(inlineBanner, /items-start gap-2\.5[^"]*sm:items-center/);
    assert.match(inlineBanner, /mt-0\.5[^"]*sm:mt-0/);
    assert.match(inlineBanner, /btn btn-sm btn-gray shrink-0 w-full sm:w-auto/);
    assert.match(inlineBanner, new RegExp(tFixed("common.retry")));

    // InlineErrorBanner with a longer custom retry label preserves full-width wrapping pill
    const customLabel =
      lang === "el" ? "Επανάληψη φόρτωσης λίστας" : "Retry loading requests";
    const customRetryBanner = await renderInLang(
      lang,
      React.createElement(InlineErrorBanner, {
        message: tFixed("chat.historyLoadFailed"),
        onRetry: () => {},
        retryLabel: customLabel,
      }),
    );
    assert.match(customRetryBanner, /btn btn-sm btn-gray shrink-0 w-full sm:w-auto/);
    assert.match(customRetryBanner, new RegExp(customLabel));

    // ServiceStatusNotice (maintenance banner with retry) renders compact horizontal strip
    const maintWithRetry = await renderInLang(
      lang,
      React.createElement(ServiceStatusNotice, {
        kind: "maintenance",
        variant: "banner",
        message: tFixed("requests.statusBanner.maintenance", { services: "Radarr" }),
        submessage: tFixed("requests.statusBanner.showingAvailable"),
        onRetry: () => {},
      }),
    );
    assert.match(maintWithRetry, /role="status"/);
    assert.match(maintWithRetry, /class="status-banner bg-warning\/\[0\.08\] ring-warning\/20"/);
    assert.match(maintWithRetry, /status-banner-icon/);
    assert.match(maintWithRetry, /status-banner-retry/);
    assert.doesNotMatch(maintWithRetry, /w-full/);

    // ServiceStatusNotice (degraded banner without retry) renders compact strip with no button
    const degradedNoRetry = await renderInLang(
      lang,
      React.createElement(ServiceStatusNotice, {
        kind: "degraded",
        variant: "banner",
        message: tFixed("requests.statusBanner.degraded", { services: "Sonarr" }),
      }),
    );
    assert.match(degradedNoRetry, /role="alert"/);
    assert.match(degradedNoRetry, /class="status-banner bg-warning\/\[0\.1\] ring-warning\/25"/);
    assert.doesNotMatch(degradedNoRetry, /<button/);
  }
});

test("excludeMaintenanceFromDegraded removes paused services case-insensitively", () => {
  assert.deepEqual(
    excludeMaintenanceFromDegraded(
      { radarr: "paused", Pulsarr: "paused", sonarr: "502", omnisub: "timeout" },
      ["radarr", "pulsarr"],
    ),
    { sonarr: "502", omnisub: "timeout" },
  );

  // Full overlap returns empty map
  assert.deepEqual(
    excludeMaintenanceFromDegraded(
      { radarr: "paused", pulsarr: "paused" },
      ["Radarr", "Pulsarr"],
    ),
    {},
  );

  // Empty or null inputs
  assert.deepEqual(excludeMaintenanceFromDegraded({ sonarr: "502" }, []), { sonarr: "502" });
  assert.deepEqual(excludeMaintenanceFromDegraded({ sonarr: "502" }, null), { sonarr: "502" });
  assert.deepEqual(excludeMaintenanceFromDegraded(null, ["radarr"]), {});
  assert.deepEqual(excludeMaintenanceFromDegraded(undefined, ["radarr"]), {});
});

test("resolveStatusBanner enforces error > mixed > maintenance > degraded > null precedence", () => {
  // Error beats maintenance and degraded
  assert.deepEqual(
    resolveStatusBanner({
      hasError: true,
      errorMessage: "Load failed",
      maintenanceServices: "Radarr",
      degradedServices: "Sonarr",
      maintenanceMessage: "Paused: Radarr",
      degradedMessage: "Unavailable: Sonarr",
      mixedMessage: "Paused: Radarr · Unavailable: Sonarr",
    }),
    {
      kind: "error",
      role: "alert",
      message: "Load failed",
      submessage: undefined,
    },
  );

  // Simultaneous maintenance + degraded consolidates into mixed banner with role="alert"
  assert.deepEqual(
    resolveStatusBanner({
      hasError: false,
      maintenanceServices: "Radarr, Pulsarr",
      degradedServices: "Sonarr, OmniSub",
      maintenanceMessage: "Paused: Radarr, Pulsarr",
      degradedMessage: "Unavailable: Sonarr, OmniSub",
      mixedMessage: "Paused: Radarr, Pulsarr · Unavailable: Sonarr, OmniSub",
      mixedSubmessage: "Showing available data.",
    }),
    {
      kind: "mixed",
      role: "alert",
      message: "Paused: Radarr, Pulsarr · Unavailable: Sonarr, OmniSub",
      submessage: "Showing available data.",
    },
  );

  // Maintenance only uses role="status"
  assert.deepEqual(
    resolveStatusBanner({
      maintenanceServices: "Radarr",
      degradedServices: "",
      maintenanceMessage: "Paused: Radarr",
      maintenanceSubmessage: "Showing available data.",
    }),
    {
      kind: "maintenance",
      role: "status",
      message: "Paused: Radarr",
      submessage: "Showing available data.",
    },
  );

  // Degraded only uses role="alert"
  assert.deepEqual(
    resolveStatusBanner({
      maintenanceServices: "",
      degradedServices: "Sonarr",
      degradedMessage: "Unavailable: Sonarr",
      degradedSubmessage: "Showing available data.",
    }),
    {
      kind: "degraded",
      role: "alert",
      message: "Unavailable: Sonarr",
      submessage: "Showing available data.",
    },
  );

  // Clear state returns null
  assert.equal(resolveStatusBanner({}), null);
});

test("Consolidated status banners render once with one Retry button and deduplicated services in EN and EL", async () => {
  for (const lang of ["en", "el"]) {
    const tFixed = i18n.getFixedT(lang);

    // Mixed banner with retrying=true disables the single Retry button
    const mixedHtml = await renderInLang(
      lang,
      React.createElement(ServiceStatusNotice, {
        kind: "mixed",
        variant: "banner",
        message: tFixed("requests.statusBanner.mixed", {
          maintenance: "Radarr, Pulsarr",
          degraded: "Sonarr, OmniSub",
        }),
        submessage: tFixed("requests.statusBanner.showingAvailable"),
        retrying: true,
        onRetry: () => {},
      }),
    );
    assert.match(mixedHtml, /role="alert"/);
    assert.doesNotMatch(mixedHtml, /role="status"/);
    assert.match(mixedHtml, /disabled=""/);
    assert.equal((mixedHtml.match(/<button/g) || []).length, 1);

    // Populated LeavingSoonTab with overlapping maintenance + degraded renders exactly one banner & Retry
    const leavingHtml = await renderInLang(
      lang,
      React.createElement(LeavingSoonTab, {
        loading: false,
        items: [
          {
            collection_id: "c1",
            media_server_id: "m1",
            title: "Dune: Part Two",
            media_type: "movie",
            year: 2024,
            days_left: 5,
            poster: null,
            plex_url: null,
          },
        ],
        loadFailed: false,
        maintenanceServices: "Radarr",
        degradedServices: "Maintainerr",
        hasDegraded: true,
        retrying: false,
        rescuingIds: {},
        onRetry: () => {},
        onRescue: () => {},
        onShowAll: () => {},
      }),
    );
    assert.equal((leavingHtml.match(/class="status-banner /g) || []).length, 1);
    assert.equal((leavingHtml.match(/class="status-banner-retry"/g) || []).length, 1);
    assert.match(leavingHtml, /role="alert"/);
    assert.match(leavingHtml, /Plex/);

    // Populated LeavingSoonTab with Plex maintenance shows Plex metadata notice and active Keep it button
    const leavingMaintHtml = await renderInLang(
      lang,
      React.createElement(LeavingSoonTab, {
        loading: false,
        items: [
          {
            collection_id: "c1",
            media_server_id: "100",
            title: "Plex #100",
            media_type: "movie",
            year: null,
            days_left: 2,
            poster: "https://image.tmdb.org/t/p/w342/poster.jpg",
            plex_url: null,
          },
        ],
        loadFailed: false,
        maintenanceServices: "Plex",
        degradedServices: null,
        hasDegraded: false,
        retrying: false,
        rescuingIds: {},
        onRetry: () => {},
        onRescue: () => {},
        onShowAll: () => {},
      }),
    );
    assert.equal((leavingMaintHtml.match(/class="status-banner /g) || []).length, 1);
    assert.match(leavingMaintHtml, /role="status"/);
    assert.match(leavingMaintHtml, /Plex #100/);
    assert.match(
      leavingMaintHtml,
      new RegExp(tFixed("requests.statusBanner.leavingMetadataMaintenanceSub").slice(0, 20)),
    );
    assert.doesNotMatch(leavingMaintHtml, /disabled=""/);

    // Populated LeavingSoonTab with Plex degraded shows Plex metadata degraded notice
    const leavingDegradedHtml = await renderInLang(
      lang,
      React.createElement(LeavingSoonTab, {
        loading: false,
        items: [
          {
            collection_id: "c1",
            media_server_id: "101",
            title: "Plex #101",
            media_type: "movie",
            year: null,
            days_left: 3,
            poster: "https://image.tmdb.org/t/p/w342/poster.jpg",
            plex_url: null,
          },
        ],
        loadFailed: false,
        maintenanceServices: null,
        degradedServices: "Plex",
        hasDegraded: true,
        retrying: false,
        rescuingIds: {},
        onRetry: () => {},
        onRescue: () => {},
        onShowAll: () => {},
      }),
    );
    assert.equal((leavingDegradedHtml.match(/class="status-banner /g) || []).length, 1);
    assert.match(leavingDegradedHtml, /role="alert"/);
    assert.match(leavingDegradedHtml, /Plex #101/);
    assert.match(
      leavingDegradedHtml,
      new RegExp(tFixed("requests.statusBanner.leavingMetadataDegradedSub").slice(0, 20)),
    );

    // Populated SubtitleLibraryPicker with overlapping maintenance + degraded renders exactly one banner & Retry
    const pickerHtml = await renderInLang(
      lang,
      React.createElement(SubtitleLibraryPicker, {
        configured: true,
        hasQuery: true,
        selected: null,
        candidates: [
          {
            key: "k1",
            title: "Dune: Part Two",
            media_type: "movie",
            year: 2024,
            poster: null,
          },
        ],
        candidateButtonRefs: { current: new Map() },
        hasSearched: true,
        searching: true,
        searchError: null,
        maintenanceServices: "Radarr",
        degradedServices: "OmniSub",
        committedQuery: "Dune",
        onChooseCandidate: () => {},
        onRetrySearch: () => {},
        onClearSearch: () => {},
        isShow: false,
        downloadedSeasons: [],
        scope: null,
        onPickScope: () => {},
        lookupLoading: false,
        lookupError: null,
        onRetryLookup: () => {},
        lookup: null,
        redo: false,
        redoHint: "",
        onSetRedo: () => {},
        isWhole: true,
        workSeasons: [],
        seasons: [],
        pickedSeasons: new Set(),
        onSelectAllSeasons: () => {},
        onClearSeasons: () => {},
        onToggleSeason: () => {},
        pickable: [],
        episodes: [],
        picked: new Set(),
        onSelectAllEpisodes: () => {},
        onClearEpisodes: () => {},
        onTogglePick: () => {},
        hasWork: false,
        canOfferRedo: false,
      }),
    );
    assert.equal((pickerHtml.match(/class="status-banner /g) || []).length, 1);
    assert.equal((pickerHtml.match(/class="status-banner-retry"/g) || []).length, 1);
    assert.match(pickerHtml, /role="alert"/);
    assert.match(pickerHtml, /disabled=""/);
  }
});

test("fetchRequestsWindow merges and deduplicates maintenance arrays across multi-page windows", async () => {
  const pages = [
    {
      requests: [{ id: "1", title: "Movie A", media_type: "movie", status: "queued" }],
      quota: null,
      has_more: true,
      degraded: { radarr: "502" },
      maintenance: ["pulsarr", "sonarr"],
    },
    {
      requests: [{ id: "2", title: "Movie B", media_type: "movie", status: "completed" }],
      quota: null,
      has_more: false,
      degraded: { qbittorrent: "timeout" },
      maintenance: ["sonarr", "maintainerr"],
    },
  ];
  let idx = 0;
  const result = await fetchRequestsWindow(250, undefined, async () => pages[idx++]);
  assert.deepEqual(result.maintenance, ["pulsarr", "sonarr", "maintainerr"]);
  assert.deepEqual(result.degraded, { radarr: "502", qbittorrent: "timeout" });
  assert.equal(result.requests.length, 2);
});

test("api.ts, Subtitles.tsx, Requests.tsx, and Chat.tsx wire shared service status contracts", () => {
  const apiSrc = fs.readFileSync(path.join(SRC_DIR, "api.ts"), "utf8");
  const subtitlesSrc = fs.readFileSync(path.join(SRC_DIR, "pages/Subtitles.tsx"), "utf8");
  const requestsSrc = fs.readFileSync(path.join(SRC_DIR, "pages/Requests.tsx"), "utf8");
  const pickerSrc = fs.readFileSync(path.join(SRC_DIR, "pages/subtitles/SubtitleLibraryPicker.tsx"), "utf8");
  const leavingSrc = fs.readFileSync(path.join(SRC_DIR, "pages/requests/LeavingSoonTab.tsx"), "utf8");
  const chatSrc = fs.readFileSync(path.join(SRC_DIR, "pages/Chat.tsx"), "utf8");

  // api.ts exports ServiceHealthMeta and attaches it to the service-health endpoints
  assert.match(
    apiSrc,
    /export interface ServiceHealthMeta \{\s*degraded\?: Record<string, string>;\s*maintenance\?: string\[\];\s*retry_after\?: number \| null;\s*\}/,
  );
  assert.match(
    apiSrc,
    /myStatus:[\s\S]*?request<\{\s*available: boolean;\s*sessions: PlaybackSession\[\];\s*maintenance\?: boolean;\s*reason\?: string;\s*retry_after\?: number;\s*\}>/,
  );
  assert.match(apiSrc, /myRequests:[\s\S]*?\} & ServiceHealthMeta/);
  assert.match(apiSrc, /leavingSoon:[\s\S]*?\} & ServiceHealthMeta/);
  assert.match(apiSrc, /mySubtitles:[\s\S]*?\} & ServiceHealthMeta/);
  assert.match(
    apiSrc,
    /recentSubtitles:[\s\S]*?request<\{ items: SubtitleCandidate\[\] \} & ServiceHealthMeta>/,
  );
  assert.match(
    apiSrc,
    /searchSubtitleTitles:[\s\S]*?request<\{ candidates: SubtitleCandidate\[\] \} & ServiceHealthMeta>/,
  );

  // Subtitles.tsx tracks search/recent degraded & maintenance and checks them in retryFailedRequest
  assert.match(subtitlesSrc, /setSearchMaintenance\(res\.maintenance \?\? \[\]\)/);
  assert.match(subtitlesSrc, /setSearchDegraded\(res\.degraded \?\? \{\}\)/);
  assert.match(subtitlesSrc, /setRecentMaintenance\(res\.maintenance \?\? \[\]\)/);
  assert.match(subtitlesSrc, /setRecentDegraded\(res\.degraded \?\? \{\}\)/);
  assert.match(subtitlesSrc, /subtitles\.retryMaintenanceToast/);
  assert.match(subtitlesSrc, /subtitles\.retryDegradedToast/);
  assert.match(subtitlesSrc, /maintenanceServices=\{hasSearchMaintenance \? searchMaintenanceServices : null\}/);
  assert.match(pickerSrc, /maintenanceServices !== null \? \(\s*<ServiceStatusNotice\s+kind="maintenance"\s+variant="empty"/);
  assert.match(subtitlesSrc, /degradedServices=\{hasSearchDegraded \? searchDegradedServices : null\}/);
  assert.match(pickerSrc, /degradedServices !== null \? \(\s*<ServiceStatusNotice\s+kind="degraded"\s+variant="empty"/);

  // Requests.tsx tracks maintenance across leaving-soon, myRequests, and handleLoadOlder
  assert.match(requestsSrc, /setLeavingMaintenance\(res\.maintenance \?\? \[\]\)/);
  assert.match(requestsSrc, /setRequestsMaintenance\(res\.maintenance \?\? \[\]\)/);
  assert.match(
    requestsSrc,
    /if \(res\.maintenance && res\.maintenance\.length > 0\) \{\s*setRequestsMaintenance\(\(prev\) => Array\.from\(new Set\(\[\.\.\.prev, \.\.\.res\.maintenance!\]\)\)\);/,
  );
  assert.match(
    requestsSrc,
    /activeTab === "leaving" \|\|\s*\(leavingConfigured &&\s*\(leavingItems\.length > 0 \|\|\s*hasLeavingMaintenance \|\|\s*hasLeavingDegraded/,
  );
  assert.match(
    requestsSrc,
    /maintenanceServices=\{hasLeavingMaintenance \? leavingMaintenanceServices : null\}/,
  );
  assert.match(
    leavingSrc,
    /maintenanceServices !== null\) \{[\s\S]*?<ServiceStatusNotice[\s\S]*?requests\.leavingMaintenanceTitle/,
  );

  // Chat.tsx captures and exposes streamMaintenance from api.myStatus
  assert.match(chatSrc, /const \[streamMaintenance, setStreamMaintenance\] = useState\(false\)/);
  assert.match(chatSrc, /const inMaintenance = Boolean\(mineRes\.maintenance\)/);
  assert.match(chatSrc, /return \{ activeSession, activeDownloads, streamMaintenance, snapshotSavedAt, checkTelemetry \}/);
  assert.match(chatSrc, /home\.streamTelemetryMaintenance/);
});

test("DiscoverSearchSection renders framed ServiceStatusNotice with Retry and Clear search during maintenance in EN and EL", async () => {
  for (const lang of ["en", "el"]) {
    const tFixed = i18n.getFixedT(lang);
    const html = await renderInLang(
      lang,
      React.createElement(DiscoverSearchSection, {
        searchType: "all",
        onSearchTypeChange: () => {},
        searching: false,
        hasSearched: true,
        searchError: false,
        searchMaintenance: true,
        committedQuery: "Dune",
        candidates: [],
        visibleRequests: [],
        requestingKeys: {},
        requestedKeys: {},
        hiddenWatchlistKeys: new Set(),
        onRetrySearch: () => {},
        onClearSearch: () => {},
        onRequest: () => {},
      }),
    );

    assert.match(html, /role="status"/);
    assert.doesNotMatch(html, /role="alert"/);
    assert.match(html, /card px-6 py-10/);
    assert.match(html, new RegExp(tFixed("requests.searchMaintenanceTitle")));
    assert.match(html, new RegExp(tFixed("requests.searchMaintenanceBlurb")));
    assert.match(html, new RegExp(`>${tFixed("common.retry")}<`));
    assert.match(html, new RegExp(`>${tFixed("requests.clearSearch")}<`));
  }
});

test("DownloadsTab renders framed ServiceStatusNotice with Retry for maintenance and unavailable states in EN and EL", async () => {
  for (const lang of ["en", "el"]) {
    const tFixed = i18n.getFixedT(lang);

    const maintHtml = await renderInLang(
      lang,
      React.createElement(DownloadsTab, {
        downloads: { available: false, maintenance: true, downloads: [] },
        lang,
        onRequestConfirm: () => {},
        onToast: () => {},
        onRefreshDownloads: async () => {},
      }),
    );
    assert.match(maintHtml, /role="status"/);
    assert.doesNotMatch(maintHtml, /role="alert"/);
    assert.match(maintHtml, /card px-6 py-10/);
    assert.match(maintHtml, new RegExp(tFixed("status.downloadsMaintenanceTitle")));
    assert.match(maintHtml, new RegExp(tFixed("status.downloadsMaintenance")));
    assert.match(maintHtml, new RegExp(`>${tFixed("common.retry")}<`));

    const unavailHtml = await renderInLang(
      lang,
      React.createElement(DownloadsTab, {
        downloads: {
          available: false,
          maintenance: false,
          downloads: [],
          degraded: { qbittorrent: "timeout" },
        },
        lang,
        onRequestConfirm: () => {},
        onToast: () => {},
        onRefreshDownloads: async () => {},
      }),
    );
    assert.match(unavailHtml, /role="alert"/);
    assert.match(unavailHtml, /card px-6 py-10/);
    assert.match(unavailHtml, new RegExp(tFixed("status.downloadsUnavailableTitle")));
    assert.match(unavailHtml, /qBittorrent/);
    assert.match(unavailHtml, new RegExp(`>${tFixed("common.retry")}<`));
  }

  // DownloadsTab wires local retrying state and onRefreshDownloads
  const downloadsSrc = fs.readFileSync(path.join(SRC_DIR, "pages/admin/DownloadsTab.tsx"), "utf8");
  assert.match(downloadsSrc, /const \[retrying, setRetrying\] = useState\(false\);/);
  assert.match(downloadsSrc, /await onRefreshDownloads\(\);/);
  assert.match(downloadsSrc, /retrying=\{retrying\}/);

  // All new title keys exist in EN and EL
  for (const lang of ["en", "el"]) {
    const tFixed = i18n.getFixedT(lang);
    for (const key of [
      "requests.degradedTitle",
      "status.downloadsMaintenanceTitle",
      "status.downloadsUnavailableTitle",
    ]) {
      assert.ok(tFixed(key) && tFixed(key) !== key, `Missing ${lang} translation for ${key}`);
    }
  }
});
