import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { MemoryRouter } from "react-router-dom";
import { createServer } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendDir = path.resolve(__dirname, "..");
const srcDir = path.join(frontendDir, "src");

function readSrc(relPath) {
  return fs.readFileSync(path.join(srcDir, relPath), "utf8");
}

test("Guides.tsx lazily splits InteractiveGuideViewer with ErrorBoundary, Suspense fallback, prefetching, and no ui-shared imports", () => {
  const guidesSrc = readSrc("pages/Guides.tsx");

  assert.match(
    guidesSrc,
    /lazy\(\(\)\s*=>\s*import\("\.\/guides\/InteractiveGuideViewer"\)\)/,
    "Guides.tsx must lazy-load ./guides/InteractiveGuideViewer",
  );
  assert.match(guidesSrc, /warmInteractiveGuideViewer/);
  assert.match(guidesSrc, /onRetry=\{LazyInteractiveGuideViewer\.reset\}/);
  assert.match(guidesSrc, /<ChunkErrorBoundary[\s\S]*?<Suspense[\s\S]*?fallback=\{\s*<GuideViewerFallback/);
  assert.match(guidesSrc, /onMouseEnter=\{[\s\S]*?warmInteractiveGuideViewer/);
  assert.match(guidesSrc, /onFocus=\{[\s\S]*?warmInteractiveGuideViewer/);
  assert.match(guidesSrc, /from "\.\.\/data\/guidesIndex"/, "Guides.tsx must keep guidesIndex synchronous");

  // Ensure heavy ui-shared components are not statically imported by Guides.tsx
  for (const forbidden of [
    "components/InlineErrorBanner",
    "components/ScrollFadeStrip",
    "components/Toast",
    "components/DeviceFrame",
  ]) {
    assert.doesNotMatch(
      guidesSrc,
      new RegExp(`^import\\s+[\\s\\S]*?from\\s+["'][^"']*${forbidden}["']`, "m"),
      `Guides.tsx must not statically import ${forbidden}`,
    );
  }
});

test("Requests.tsx lazily splits DiscoverSearchSection, LeavingSoonTab, and QuotaAlerts with ErrorBoundary and prefetching", () => {
  const requestsSrc = readSrc("pages/Requests.tsx");

  assert.match(requestsSrc, /lazy\(\(\)\s*=>\s*import\("\.\/requests\/DiscoverSearchSection"\)\)/);
  assert.match(requestsSrc, /lazy\(\(\)\s*=>\s*import\("\.\/requests\/LeavingSoonTab"\)\)/);
  assert.match(requestsSrc, /lazy\(\(\)\s*=>\s*import\("\.\/requests\/QuotaAlerts"\)\)/);
  assert.match(requestsSrc, /function prefetchDiscoverSearch\(/);
  assert.match(requestsSrc, /function prefetchLeavingSoonTab\(/);
  assert.match(requestsSrc, /function prefetchQuotaAlerts\(/);
  assert.match(requestsSrc, /onRetry=\{LazyDiscoverSearchSection\.reset\}[\s\S]*onRetry=\{LazyQuotaAlerts\.reset\}[\s\S]*onRetry=\{LazyLeavingSoonTab\.reset\}/);
  assert.match(requestsSrc, /<LazyDiscoverSearchSection\b/);
  assert.match(requestsSrc, /<LazyLeavingSoonTab\b/);
  assert.match(requestsSrc, /<LazyQuotaAlerts\b/);

  // Ensure extracted lazy sub-views are not statically imported
  assert.doesNotMatch(
    requestsSrc,
    /^import\s+[\s\S]*?from\s+["']\.\/requests\/(?:DiscoverSearchSection|LeavingSoonTab|QuotaAlerts)["']/m,
  );
});

test("Subtitles.tsx lazily splits SubtitleLibraryPicker with ErrorBoundary, Suspense fallback, and prefetching", () => {
  const subtitlesSrc = readSrc("pages/Subtitles.tsx");

  assert.match(subtitlesSrc, /lazy\(\(\)\s*=>\s*import\("\.\/subtitles\/SubtitleLibraryPicker"\)\)/);
  assert.match(subtitlesSrc, /function prefetchSubtitlePicker\(/);
  assert.match(subtitlesSrc, /onRetry=\{LazySubtitleLibraryPicker\.reset\}/);
  assert.match(subtitlesSrc, /<ChunkErrorBoundary[\s\S]*?<Suspense/);
  assert.match(subtitlesSrc, /<LazySubtitleLibraryPicker\b/);
  assert.doesNotMatch(
    subtitlesSrc,
    /^import\s+[\s\S]*?from\s+["']\.\/subtitles\/SubtitleLibraryPicker["']/m,
  );
});

test("RequestCard in Requests.tsx and Subtitles.tsx renders zero <Sheet> instances while each page mounts a single lifted overflow <Sheet>", () => {
  const requestsSrc = readSrc("pages/Requests.tsx");
  const reqCardStart = requestsSrc.indexOf("export const RequestCard = memo(function RequestCard(");
  assert.ok(reqCardStart !== -1, "Requests.tsx must export RequestCard");
  const reqCardSrc = requestsSrc.slice(reqCardStart);
  const reqPageSrc = requestsSrc.slice(0, reqCardStart);

  assert.doesNotMatch(reqCardSrc, /<Sheet\b/, "Requests.tsx RequestCard must render zero <Sheet> elements");
  assert.match(reqCardSrc, /aria-expanded=\{actionsOpen\}/, "Requests.tsx RequestCard overflow trigger must expose aria-expanded={actionsOpen}");
  assert.match(reqCardSrc, /onOpenActions\?\.\(item\)/, "Requests.tsx RequestCard overflow trigger must delegate to onOpenActions");
  assert.equal((reqPageSrc.match(/<Sheet\b/g) ?? []).length, 1, "RequestsPage must mount exactly one lifted overflow <Sheet>");

  const subtitlesSrc = readSrc("pages/Subtitles.tsx");
  const subCardStart = subtitlesSrc.indexOf("const RequestCard = memo(function RequestCard(");
  assert.ok(subCardStart !== -1, "Subtitles.tsx must define RequestCard");
  const subCardSrc = subtitlesSrc.slice(subCardStart);
  const subPageSrc = subtitlesSrc.slice(0, subCardStart);

  assert.doesNotMatch(subCardSrc, /<Sheet\b/, "Subtitles.tsx RequestCard must render zero <Sheet> elements");
  assert.match(subCardSrc, /aria-expanded=\{actionsOpen\}/, "Subtitles.tsx RequestCard overflow trigger must expose aria-expanded={actionsOpen}");
  assert.match(subCardSrc, /onOpenActions\?\.\(request\)/, "Subtitles.tsx RequestCard overflow trigger must delegate to onOpenActions");
  assert.equal((subPageSrc.match(/<Sheet\b/g) ?? []).length, 1, "SubtitlesPage must mount exactly one lifted overflow <Sheet>");
});

test("Requests RequestCard SSR renders zero dialog/Sheet nodes and reflects actionsOpen via aria-expanded", async () => {
  const server = await createServer({
    root: frontendDir,
    server: { middlewareMode: true, hmr: false },
    appType: "custom",
    logLevel: "silent",
  });
  try {
    const i18nMod = await server.ssrLoadModule("./src/i18n.ts");
    const i18n = i18nMod.default;
    await i18n.changeLanguage("en");
    const { RequestCard } = await server.ssrLoadModule("./src/pages/Requests.tsx");

    const stuckItem = {
      id: "radarr-42",
      media_type: "movie",
      title: "Dune: Part Two",
      year: 2024,
      status: "stuck",
      monitored: true,
      needs_owner: true,
      can_cancel: true,
      can_kickstart: true,
      source: "radarr",
      poster: null,
      progress: 0,
      eta: null,
      episode_count: null,
      episodes_downloaded: null,
      rating_key: null,
      tmdb_id: 693134,
      tvdb_id: null,
      added_at: null,
      requested_at: null,
      issue_reason: "No releases found",
      issue_reason_code: "no_releases_found",
    };

    const renderWith = (actionsOpen) =>
      renderToStaticMarkup(
        React.createElement(
          I18nextProvider,
          { i18n },
          React.createElement(
            MemoryRouter,
            null,
            React.createElement(RequestCard, {
              item: stuckItem,
              ratingKey: null,
              subtitleState: null,
              searchingNow: false,
              removingWatchlist: false,
              actionsOpen,
              onSearchNow: () => {},
              onRemoveWatchlist: () => {},
              onOpenActions: () => {},
            }),
          ),
        ),
      );

    const closedHtml = renderWith(false);
    assert.ok(!closedHtml.includes('role="dialog"'), "RequestCard must not render any dialog/Sheet markup");
    assert.match(closedHtml, /aria-expanded="false"/, "Closed card overflow button must have aria-expanded=false");

    const openHtml = renderWith(true);
    assert.ok(!openHtml.includes('role="dialog"'), "RequestCard must still not render any dialog/Sheet markup when actionsOpen=true");
    assert.match(openHtml, /aria-expanded="true"/, "Active card overflow button must have aria-expanded=true");
  } finally {
    await server.close();
  }
});
