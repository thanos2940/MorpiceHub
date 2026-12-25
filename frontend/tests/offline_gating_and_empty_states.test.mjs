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

const testsDir = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(testsDir, "..");

const server = await createServer({
  server: { middlewareMode: true },
  appType: "custom",
  logLevel: "silent",
});

if (!globalThis.window) {
  globalThis.window = globalThis;
}
if (!globalThis.localStorage) {
  const store = new Map();
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
    clear: () => store.clear(),
  };
}

const i18nMod = await server.ssrLoadModule("./src/i18n.ts");
const i18n = i18nMod.default;
const { RequestCard } = await server.ssrLoadModule("./src/pages/Requests.tsx");
const { default: LeavingSoonTab } = await server.ssrLoadModule(
  "./src/pages/requests/LeavingSoonTab.tsx",
);

test.after(() => server.close());

function makeRequestItem(overrides = {}) {
  return {
    id: "req-offline-1",
    title: "Arrival",
    media_type: "movie",
    year: 2016,
    status: "queued",
    progress: 0,
    in_library: true,
    monitored: true,
    needs_owner: false,
    ...overrides,
  };
}

function makeLeavingItem(overrides = {}) {
  return {
    collection_id: 1,
    media_server_id: "ms-42",
    title: "Blade Runner 2049",
    media_type: "movie",
    year: 2017,
    days_left: 2,
    poster: null,
    plex_url: "https://app.plex.tv/desktop/#!/item/42",
    ...overrides,
  };
}

async function renderRequestCard(itemOverrides = {}, { lang = "en", props = {} } = {}) {
  await i18n.changeLanguage(lang);
  const noop = () => {};
  return renderToStaticMarkup(
    React.createElement(
      I18nextProvider,
      { i18n },
      React.createElement(
        MemoryRouter,
        null,
        React.createElement(RequestCard, {
          item: makeRequestItem(itemOverrides),
          ratingKey: "rk-42",
          lang,
          offline: false,
          searchingNow: false,
          kickstartCooldown: false,
          removingWatchlist: false,
          subtitlesConfigured: true,
          subBadge: null,
          onSearchNow: noop,
          onRemoveWatchlist: noop,
          onAskAssistant: noop,
          onCancel: noop,
          ...props,
        }),
      ),
    ),
  );
}

async function renderLeavingSoon(props = {}, lang = "en") {
  await i18n.changeLanguage(lang);
  const noop = () => {};
  return renderToStaticMarkup(
    React.createElement(
      I18nextProvider,
      { i18n },
      React.createElement(LeavingSoonTab, {
        loading: false,
        items: [],
        loadFailed: false,
        offline: false,
        maintenanceServices: null,
        hasDegraded: false,
        rescuingIds: {},
        onRetry: noop,
        onRescue: noop,
        onShowAll: noop,
        ...props,
      }),
    ),
  );
}

test("new offline empty-state titles and offlineAction exist in both EN and EL", async () => {
  const keys = [
    "requests.offlineAction",
    "requests.offlineEmptyTitle",
    "requests.offlineEmptyBlurb",
    "requests.leavingOfflineTitle",
    "requests.leavingOfflineBlurb",
    "subtitles.offlineEmptyTitle",
    "subtitles.offlineEmptyBlurb",
  ];
  for (const lang of ["en", "el"]) {
    await i18n.changeLanguage(lang);
    for (const key of keys) {
      const value = i18n.t(key);
      assert.ok(value && value !== key, `Missing ${lang} translation for ${key}`);
    }
  }
});

test("Requests RequestCard disables Report to owner, Cancel, Search Now, and Remove from watchlist offline with localized offlineAction hint", async () => {
  for (const lang of ["en", "el"]) {
    await i18n.changeLanguage(lang);
    const hint = i18n.t("requests.offlineAction");

    // 1. Stuck card needing owner: Report to owner disabled with hint, More actions stays enabled
    const stuckOwnerHtml = await renderRequestCard(
      { status: "stuck", needs_owner: true, stuck_reason: "DISK_FULL" },
      { lang, props: { offline: true } },
    );
    const reportBtn = stuckOwnerHtml.match(/<button[^>]*>[^]*?status\.stuck|(<button[^>]*>[^]*?<\/button>)/);
    assert.ok(reportBtn, "Expected buttons in stuck card");
    const stuckButtons = [...stuckOwnerHtml.matchAll(/<button\b[^>]*>[\s\S]*?<\/button>/g)].map((m) => m[0]);
    const reportButton = stuckButtons.find((b) => b.includes(i18n.t("status.stuck.reportInApp", { owner: "Thanos" })));
    const moreButton = stuckButtons.find((b) => b.includes(i18n.t("common.moreActions")));
    assert.ok(reportButton && reportButton.includes("disabled"), `Report to owner should be disabled offline (${lang})`);
    assert.ok(reportButton.includes(`title="${hint}"`), `Report to owner should expose offlineAction title (${lang})`);
    assert.ok(reportButton.includes("aria-describedby="), `Report to owner should expose aria-describedby (${lang})`);
    assert.ok(moreButton && !moreButton.includes("disabled"), `Requests More actions stays enabled offline (${lang})`);

    // 2. Queued card: Search Now and Cancel disabled with hint
    const queuedHtml = await renderRequestCard(
      { status: "queued", in_library: true },
      { lang, props: { offline: true } },
    );
    const queuedButtons = [...queuedHtml.matchAll(/<button\b[^>]*>[\s\S]*?<\/button>/g)].map((m) => m[0]);
    for (const label of [
      i18n.t("requests.searchNow"),
      i18n.t("requests.cancelRequest"),
    ]) {
      const btn = queuedButtons.find((b) => b.includes(label));
      assert.ok(btn, `Expected button "${label}" (${lang})`);
      assert.ok(btn.includes("disabled"), `"${label}" must be disabled offline (${lang})`);
      assert.ok(btn.includes(`title="${hint}"`), `"${label}" must carry offlineAction title (${lang})`);
      assert.ok(btn.includes("aria-describedby="), `"${label}" must carry aria-describedby (${lang})`);
    }

    // Ask Assistant is also disabled offline via useOfflineActionGuard
    const offlineAsk = queuedButtons.find((b) => b.includes(i18n.t("requests.askAssistant")));
    assert.ok(offlineAsk && offlineAsk.includes("disabled"), `Ask Assistant must be disabled offline (${lang})`);
    assert.ok(offlineAsk.includes(`title="${hint}"`), `Ask Assistant must carry offlineAction title (${lang})`);
    assert.ok(offlineAsk.includes("aria-describedby="), `Ask Assistant must carry aria-describedby (${lang})`);

    // 3. Completed card: Watch on Plex & Subtitles links remain active; Remove from watchlist disabled with hint
    const completedHtml = await renderRequestCard(
      {
        status: "completed",
        has_file: true,
        plex_url: "https://app.plex.tv/desktop/#!/item/99",
      },
      { lang, props: { offline: true } },
    );
    assert.ok(completedHtml.includes('href="https://app.plex.tv/desktop/#!/item/99"'), "Watch on Plex link stays enabled offline");
    assert.ok(completedHtml.includes(i18n.t("requests.requestSubtitles")), "Subtitles link stays enabled offline");
    const completedButtons = [...completedHtml.matchAll(/<button\b[^>]*>[\s\S]*?<\/button>/g)].map((m) => m[0]);
    const removeBtn = completedButtons.find((b) => b.includes(i18n.t("requests.removeFromWatchlist")));
    assert.ok(removeBtn && removeBtn.includes("disabled"), `Remove from watchlist must be disabled offline (${lang})`);
    assert.ok(removeBtn.includes(`title="${hint}"`), `Remove from watchlist must carry offlineAction title (${lang})`);

    // 4. Online queued card: Ask Assistant and Cancel remain enabled without offline hint
    const onlineQueuedHtml = await renderRequestCard(
      { status: "queued", in_library: true },
      { lang, props: { offline: false } },
    );
    assert.ok(!onlineQueuedHtml.includes(hint), `Online card must not render offlineAction hint (${lang})`);
    const onlineButtons = [...onlineQueuedHtml.matchAll(/<button\b[^>]*>[\s\S]*?<\/button>/g)].map((m) => m[0]);
    const onlineCancel = onlineButtons.find((b) => b.includes(i18n.t("requests.cancelRequest")));
    const onlineAsk = onlineButtons.find((b) => b.includes(i18n.t("requests.askAssistant")));
    assert.ok(onlineCancel && !onlineCancel.includes("disabled"), `Cancel stays enabled online (${lang})`);
    assert.ok(onlineAsk && !onlineAsk.includes("disabled"), `Ask Assistant stays enabled online (${lang})`);
  }
});

test("LeavingSoonTab disables Rescue offline with hint, keeps Plex link active, and shows offline empty state without Retry", async () => {
  for (const lang of ["en", "el"]) {
    await i18n.changeLanguage(lang);
    const hint = i18n.t("requests.offlineAction");

    // Cached items while offline
    const cachedOfflineHtml = await renderLeavingSoon(
      { items: [makeLeavingItem()], offline: true },
      lang,
    );
    const rescueBtn = cachedOfflineHtml.match(/<button\b[^>]*>[\s\S]*?<\/button>/)?.[0];
    assert.ok(rescueBtn, `Expected Rescue button (${lang})`);
    assert.ok(rescueBtn.includes("disabled"), `Rescue must be disabled offline (${lang})`);
    assert.ok(rescueBtn.includes(`title="${hint}"`), `Rescue must expose offlineAction title (${lang})`);
    assert.ok(rescueBtn.includes("aria-describedby="), `Rescue must expose aria-describedby (${lang})`);
    assert.ok(
      cachedOfflineHtml.includes('href="https://app.plex.tv/desktop/#!/item/42"'),
      `Watch on Plex link stays active offline (${lang})`,
    );

    // Cached items while online: Rescue stays enabled
    const cachedOnlineHtml = await renderLeavingSoon(
      { items: [makeLeavingItem()], offline: false },
      lang,
    );
    const onlineRescueBtn = cachedOnlineHtml.match(/<button\b[^>]*>[\s\S]*?<\/button>/)?.[0];
    assert.ok(onlineRescueBtn && !onlineRescueBtn.includes("disabled"), `Rescue stays enabled online (${lang})`);
    assert.ok(!cachedOnlineHtml.includes(hint), `No offlineAction hint online (${lang})`);

    // Uncached offline (even if loadFailed is true): dedicated offline title, blurb, All tab switch, NO Retry
    const uncachedOfflineHtml = (
      await renderLeavingSoon({ items: [], offline: true, loadFailed: true }, lang)
    ).replaceAll("&#x27;", "'");
    assert.ok(
      uncachedOfflineHtml.includes(i18n.t("requests.leavingOfflineTitle")),
      `Uncached offline must render leavingOfflineTitle (${lang})`,
    );
    assert.ok(
      uncachedOfflineHtml.includes(i18n.t("requests.leavingOfflineBlurb")),
      `Uncached offline must render leavingOfflineBlurb (${lang})`,
    );
    assert.ok(
      !uncachedOfflineHtml.includes(i18n.t("common.retry")),
      `Uncached offline must not render Retry (${lang})`,
    );
    assert.ok(
      uncachedOfflineHtml.includes(i18n.t("requests.tabs.all")),
      `Uncached offline keeps local All tab switch (${lang})`,
    );

    // Online loadFailed still shows Retry
    const onlineErrorHtml = await renderLeavingSoon(
      { items: [], offline: false, loadFailed: true },
      lang,
    );
    assert.ok(
      onlineErrorHtml.includes(i18n.t("common.retry")),
      `Online loadFailed preserves Retry button (${lang})`,
    );
  }
});

test("Requests.tsx and Subtitles.tsx gate overflow sheets, load older buttons, and uncached offline empty states", () => {
  const requestsSrc = fs.readFileSync(path.join(frontendRoot, "src/pages/Requests.tsx"), "utf8");
  const subtitlesSrc = fs.readFileSync(path.join(frontendRoot, "src/pages/Subtitles.tsx"), "utf8");

  // Requests.tsx passes offline to LazyLeavingSoonTab
  assert.match(requestsSrc, /<LazyLeavingSoonTab[\s\S]*?offline=\{offline\}/);

  // Requests.tsx disables both Load older requests buttons via useOfflineActionGuard(loadingMore)
  const loadOlderDisabledMatches =
    requestsSrc.match(/loadOlderOfflineGuard\.getActionProps\(loadingMore\)/g) ?? [];
  assert.equal(loadOlderDisabledMatches.length, 2, "Both Load older requests buttons must disable on loadingMore || offline");

  // Requests.tsx disables overflow sheet mutating actions via sheetOfflineGuard and renders offlineAction hint
  assert.match(requestsSrc, /sheetOfflineGuard\.getActionProps\(activeSheetRemovingWatchlist\)/);
  assert.match(requestsSrc, /activeSheetShowCancel\s*\?\s*\(\s*<button[\s\S]*?sheetOfflineGuard\.getActionProps\(\)/);
  assert.match(requestsSrc, /offline && \(activeSheetShowRemoveWatchlist \|\| activeSheetShowCancel\)/);

  // Requests.tsx uncached offline empty state renders offlineEmptyTitle + offlineEmptyBlurb without Search CTA
  assert.match(
    requestsSrc,
    /offline && requests\.length === 0 \? \(\s*<EmptyState\s+title=\{t\("requests\.offlineEmptyTitle"\)\}\s+blurb=\{t\("requests\.offlineEmptyBlurb"\)\}\s+icon=\{<BookmarkIcon[^/]+\/>\s*\}\s*\/>/,
  );

  // Subtitles.tsx uncached offline empty state uses subtitles.offlineEmptyTitle
  assert.match(subtitlesSrc, /title=\{t\("subtitles\.offlineEmptyTitle"\)\}/);
  assert.match(subtitlesSrc, /blurb=\{t\("subtitles\.offlineEmptyBlurb"\)\}/);

  // Subtitles.tsx disables Retry, Ask AI, and Cancel request in RequestCard via useOfflineActionGuard
  const cardSlice = subtitlesSrc.slice(subtitlesSrc.indexOf("{(canCancel || hasProblem) && ("));
  assert.match(cardSlice, /offlineGuard\.getActionProps\(retrying\)/);
  const cardOfflineDisabled = cardSlice.match(/offlineGuard\.getActionProps\(\)/g) ?? [];
  assert.equal(cardOfflineDisabled.length, 2, "Ask AI and Cancel request in Subtitles RequestCard must disable offline");

  // Subtitles.tsx disables Ask AI, Message owner, and Cancel in the overflow sheet offline and displays hintText
  const sheetStart = subtitlesSrc.indexOf("{activeSheetRequest && (");
  const sheetEnd = subtitlesSrc.indexOf("</Sheet>", sheetStart);
  const sheetSlice = subtitlesSrc.slice(sheetStart, sheetEnd);
  const sheetOfflineDisabled = sheetSlice.match(/sheetOfflineGuard\.getActionProps\(\)/g) ?? [];
  assert.equal(sheetOfflineDisabled.length, 3, "Ask AI, Message owner, and Cancel request in Subtitles overflow sheet must disable offline");
  assert.ok(sheetSlice.includes("sheetOfflineGuard.hintText"), "Subtitles overflow sheet must display offline hint when offline");
});
