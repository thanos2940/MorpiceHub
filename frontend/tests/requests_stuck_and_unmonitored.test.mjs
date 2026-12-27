import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { MemoryRouter } from "react-router-dom";
import { createServer } from "vite";

const server = await createServer({
  server: { middlewareMode: true },
  appType: "custom",
  logLevel: "silent",
});

// Minimal browser globals for Vite SSR module loading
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
const { RequestCard, canKickstart, isIdleDownload } = await server.ssrLoadModule(
  "./src/pages/Requests.tsx",
);

test.after(() => server.close());

function makeItem(overrides = {}) {
  return {
    id: "req-1",
    title: "Dune: Part Two",
    media_type: "movie",
    year: 2024,
    status: "stuck",
    progress: 42,
    in_library: true,
    monitored: true,
    needs_owner: false,
    stuck_reason: "STALLED",
    stuck_message: "Download has no active peers.",
    stuck_for_seconds: 1800,
    ...overrides,
  };
}

async function renderCard(itemOverrides = {}, { lang = "en", props = {} } = {}) {
  await i18n.changeLanguage(lang);
  const item = makeItem(itemOverrides);
  const noop = () => {};
  return renderToStaticMarkup(
    React.createElement(
      I18nextProvider,
      { i18n },
      React.createElement(
        MemoryRouter,
        null,
        React.createElement(RequestCard, {
          item,
          ratingKey: "rk-1",
          lang,
          searchingNow: false,
          kickstartCooldown: false,
          removingWatchlist: false,
          subtitlesConfigured: false,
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

test("canKickstart allows soft stalls and blocks hard stalls requiring owner", () => {
  assert.equal(canKickstart(makeItem({ status: "stuck", needs_owner: false, in_library: true })), true);
  assert.equal(canKickstart(makeItem({ status: "stuck", needs_owner: undefined, in_library: true })), true);
  assert.equal(canKickstart(makeItem({ status: "stuck", needs_owner: true, in_library: true })), false);
  assert.equal(canKickstart(makeItem({ status: "stuck", needs_owner: false, in_library: false })), false);
  assert.equal(
    canKickstart(makeItem({ status: "stuck", needs_owner: false, in_library: true, held_reason: "pending_approval" })),
    false,
  );
});

test("hard-stuck card (needs_owner: true) renders owner escalation primary CTA and hides Search Now", async () => {
  const html = await renderCard({
    status: "stuck",
    needs_owner: true,
    stuck_reason: "DISK_FULL",
    in_library: true,
  });

  const reportText = i18n.t("status.stuck.reportInApp", { owner: "Thanos" });
  assert.match(html, /class="btn btn-filled btn-wrap min-w-\[180px\] flex-1 px-4"/);
  assert.ok(html.includes(reportText), "Expected owner escalation primary CTA for needs_owner: true");
  assert.ok(!html.includes(i18n.t("requests.searchNow")), "Must not render Search Now when needs_owner is true");
  assert.ok(html.includes(i18n.t("common.moreActions")), "Expected More actions button");
});

test("soft-stuck card (needs_owner: false or undefined) promotes Search Now to filled primary CTA and omits owner escalation", async () => {
  for (const needsOwnerVal of [false, undefined]) {
    const html = await renderCard({
      status: "stuck",
      needs_owner: needsOwnerVal,
      stuck_reason: "STALLED",
      in_library: true,
    });

    assert.match(
      html,
      /aria-label="Search Now — Dune: Part Two" class="btn btn-filled btn-wrap min-w-\[180px\] flex-1 px-4"/,
      `Expected promoted filled Search Now CTA for needs_owner=${String(needsOwnerVal)}`,
    );
    assert.ok(html.includes(">Search Now<"), "Expected Search Now label");
    assert.ok(
      !html.includes("Notify ") && !html.includes("Report to "),
      "Must not render owner escalation CTA on soft stalls",
    );
    assert.ok(html.includes(i18n.t("common.moreActions")), "Expected More actions button for cancel");
  }
});

test("promoted Search Now CTA respects searchingNow and kickstartCooldown states in EN and EL", async () => {
  const enCooldown = await renderCard(
    { status: "stuck", needs_owner: false, in_library: true },
    { lang: "en", props: { kickstartCooldown: true } },
  );
  assert.ok(enCooldown.includes("disabled=\"\""), "Cooldown button must be disabled");
  assert.ok(enCooldown.includes(i18n.t("requests.searchDispatched")), "Expected EN searchDispatched label");

  const elSoft = await renderCard(
    { status: "stuck", needs_owner: false, in_library: true },
    { lang: "el" },
  );
  assert.ok(elSoft.includes("Αναζήτηση τώρα"), "Expected EL Search Now label");
  assert.ok(elSoft.includes('aria-label="Αναζήτηση τώρα — Dune: Part Two"'), "Expected EL aria-label");
});

test("soft-stuck card without canSearchNow omits both primary CTAs but keeps More actions", async () => {
  for (const overrides of [
    { status: "stuck", needs_owner: false, in_library: false },
    { status: "stuck", needs_owner: false, in_library: true, held_reason: "pending_approval" },
  ]) {
    const html = await renderCard(overrides);
    assert.ok(!html.includes("btn-filled"), "Must not render any filled primary CTA");
    assert.ok(!html.includes(i18n.t("requests.searchNow")), "Must not render Search Now");
    assert.ok(html.includes(i18n.t("common.moreActions")), "Must keep More actions for cancel");
  }
});

test("Unmonitored badge is hidden on completed and cancelled items and shown on active items", async () => {
  const completedHtml = await renderCard({ status: "completed", monitored: false });
  assert.ok(!completedHtml.includes(i18n.t("requests.unmonitored")), "Completed card must hide Unmonitored badge");
  assert.ok(!completedHtml.includes(i18n.t("requests.unmonitoredNote")), "Completed card must hide Unmonitored note");

  const cancelledHtml = await renderCard({ status: "cancelled", monitored: false });
  assert.ok(!cancelledHtml.includes(i18n.t("requests.unmonitored")), "Cancelled card must hide Unmonitored badge");
  assert.ok(!cancelledHtml.includes(i18n.t("requests.unmonitoredNote")), "Cancelled card must hide Unmonitored note");

  const queuedHtml = await renderCard({ status: "queued", monitored: false });
  assert.ok(queuedHtml.includes(i18n.t("requests.unmonitored")), "Queued unmonitored card must show Unmonitored badge");
  assert.ok(queuedHtml.includes(i18n.t("requests.unmonitoredNote")), "Queued unmonitored card must show Unmonitored note");

  const stuckHtml = await renderCard({ status: "stuck", monitored: false, needs_owner: false });
  assert.ok(stuckHtml.includes(i18n.t("requests.unmonitored")), "Stuck unmonitored card must show Unmonitored badge");
});

test("Requests.tsx deduplicates Search Now from overflow Sheet and guards empty stuck footer", () => {
  const src = fs.readFileSync("./src/pages/Requests.tsx", "utf-8").replace(/\r\n/g, "\n");
  const cardStart = src.indexOf("export const RequestCard = memo(function RequestCard(");
  assert.ok(cardStart !== -1, "Must find RequestCard");
  const cardSrc = src.slice(cardStart);

  // Unmonitored badge uses showUnmonitoredNote rather than raw item.monitored === false
  assert.ok(
    !cardSrc.includes('{item.monitored === false && (\n              <span className="tag tag-gray">{t("requests.unmonitored")}</span>'),
    "Unmonitored badge must not bypass showUnmonitoredNote",
  );
  assert.ok(
    cardSrc.includes('{showUnmonitoredNote && (\n              <span className="tag tag-gray">{t("requests.unmonitored")}</span>'),
    "Unmonitored badge must be guarded by showUnmonitoredNote",
  );

  // hasStuckOverflow excludes canSearchNow
  const overflowMatch = cardSrc.match(/const hasStuckOverflow =([\s\S]*?);/);
  assert.ok(overflowMatch, "Must define hasStuckOverflow");
  assert.ok(!overflowMatch[1].includes("canSearchNow"), "hasStuckOverflow must not include canSearchNow");

  // Stuck action row is guarded by hasStuckActions
  assert.ok(
    cardSrc.includes("const hasStuckActions = needsOwner || canSearchNow || hasStuckOverflow;"),
    "Must compute hasStuckActions from needsOwner || canSearchNow || hasStuckOverflow",
  );
  assert.ok(
    cardSrc.includes("{hasStuckActions && ("),
    "Stuck action footer must only render when hasStuckActions is true",
  );

  // RequestCard renders zero per-card <Sheet> instances; overflow Sheet is lifted to RequestsPage
  assert.doesNotMatch(cardSrc, /<Sheet\b/, "RequestCard must not mount a per-card <Sheet>");
  const pageSrc = src.slice(0, cardStart);
  const sheetMatch = pageSrc.match(/<Sheet[\s\S]*?<\/Sheet>/);
  assert.ok(sheetMatch, "Must find lifted page-level stuck overflow Sheet");
  assert.ok(!sheetMatch[0].includes("canSearchNow"), "Overflow Sheet must not duplicate canSearchNow");
  assert.ok(!sheetMatch[0].includes("requests.searchNow"), "Overflow Sheet must not duplicate Search Now label");
});

test("canKickstart returns false for importing items and RequestCard renders calm blue Importing UI without Search Now", async () => {
  assert.equal(
    canKickstart(
      makeItem({
        status: "importing",
        progress: 100,
        download_speed: "0 B/s",
        in_library: true,
        monitored: true,
        stuck_reason: null,
        stuck_message: null,
      }),
    ),
    false,
  );
  assert.equal(
    canKickstart(
      makeItem({
        status: "importing",
        progress: 100,
        download_speed: "0 B/s",
        in_library: true,
        monitored: false,
        stuck_reason: null,
        stuck_message: null,
      }),
    ),
    false,
  );

  const enHtml = await renderCard({
    status: "importing",
    progress: 100,
    download_speed: "0 B/s",
    eta: null,
    in_library: true,
    monitored: true,
    stuck_reason: null,
    stuck_message: null,
    stuck_for_seconds: null,
  });
  assert.match(enHtml, /class="tag tag-blue">Importing<\/span>/);
  assert.ok(!enHtml.includes("dot-live"), "Importing badge must not render a pulsing transfer dot");
  assert.ok(enHtml.includes("Importing into library…"), "Expected localized EN library import copy");
  assert.ok(enHtml.includes("100%"), "Expected 100% progress text");
  assert.ok(enHtml.includes("bg-info"), "Expected blue info progress bar tone");
  assert.ok(!enHtml.includes(i18n.t("requests.searchNow")), "Must not render Search Now during healthy import");

  const elHtml = await renderCard(
    {
      status: "importing",
      progress: 100,
      download_speed: "0 B/s",
      eta: null,
      in_library: true,
      monitored: true,
      stuck_reason: null,
      stuck_message: null,
      stuck_for_seconds: null,
    },
    { lang: "el" },
  );
  assert.match(elHtml, /class="tag tag-blue">Εισαγωγή<\/span>/);
  assert.ok(elHtml.includes("Εισαγωγή στη βιβλιοθήκη…"), "Expected localized EL library import copy");
  assert.ok(!elHtml.includes("Αναζήτηση τώρα"), "Must not render EL Search Now during healthy import");
});

test("EN and EL i18n dictionaries define stuck escalation, search, and unmonitored keys", () => {
  const keys = [
    "requests.searchNow",
    "requests.searchDispatched",
    "requests.unmonitored",
    "requests.unmonitoredNote",
    "status.stuck.reportInApp",
  ];
  for (const lang of ["en", "el"]) {
    for (const key of keys) {
      const value = i18n.getFixedT(lang)(key, { owner: "Thanos" });
      assert.ok(typeof value === "string" && value.trim().length > 0 && value !== key, `Missing ${lang}:${key}`);
    }
  }
});

test("Requests progress status labels omit truncate and allow wrapping on mobile", async () => {
  const cases = [
    {
      name: "downloading",
      item: {
        status: "downloading",
        progress: 42,
        eta: "14m",
        download_speed: "12.4 MB/s",
        stuck_reason: null,
        stuck_message: null,
      },
      expectedText: "μένουν ",
      toneClass: "text-label-2",
    },
    {
      name: "importing",
      item: {
        status: "importing",
        progress: 100,
        eta: null,
        download_speed: "0 B/s",
        stuck_reason: null,
        stuck_message: null,
      },
      expectedText: "Εισαγωγή στη βιβλιοθήκη…",
      toneClass: "text-label-2",
    },
    {
      name: "stuck",
      item: {
        status: "stuck",
        progress: 42,
        needs_owner: false,
      },
      expectedText: "Σταμάτησε στο 42%",
      toneClass: "text-warning",
    },
  ];

  for (const { name, item, expectedText, toneClass } of cases) {
    const html = await renderCard(item, { lang: "el" });
    const labelMatch = html.match(
      new RegExp(`<span class="([^"]*${toneClass}[^"]*)">${expectedText.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`),
    );
    assert.ok(labelMatch, `Expected ${name} progress status label containing "${expectedText}"`);
    const classList = labelMatch[1].split(/\s+/);
    assert.ok(!classList.includes("truncate"), `${name} status label must not use truncate`);
    assert.ok(classList.includes("min-w-0"), `${name} status label must keep min-w-0`);
    assert.ok(classList.includes("break-words"), `${name} status label must include break-words`);
    assert.ok(classList.includes("leading-snug"), `${name} status label must include leading-snug`);
    assert.match(
      html,
      /<span class="shrink-0 font-semibold tabular-nums [^"]*">\d+%<\/span>/,
      `${name} percentage span must stay shrink-0`,
    );
  }
});

test("Watchlist syncing hint is hidden on active downloading, idle downloading, importing, and stuck cards with in_library: false", async () => {
  const cases = [
    {
      name: "active downloading",
      item: {
        status: "downloading",
        progress: 42,
        eta: "14m",
        download_speed: "12.4 MB/s",
        in_library: false,
        held_reason: null,
        stuck_reason: null,
        stuck_message: null,
      },
      expectedActionKey: "requests.cancelRequest",
    },
    {
      name: "idle downloading",
      item: {
        status: "downloading",
        progress: 0,
        eta: null,
        download_speed: "0 B/s",
        in_library: false,
        held_reason: null,
        stuck_reason: null,
        stuck_message: null,
      },
      expectedActionKey: "requests.cancelRequest",
    },
    {
      name: "importing",
      item: {
        status: "importing",
        progress: 100,
        eta: null,
        download_speed: "0 B/s",
        in_library: false,
        held_reason: null,
        stuck_reason: null,
        stuck_message: null,
      },
      expectedActionKey: "requests.cancelRequest",
    },
    {
      name: "stuck",
      item: {
        status: "stuck",
        progress: 42,
        in_library: false,
        held_reason: null,
        needs_owner: false,
      },
      expectedActionKey: "common.moreActions",
    },
  ];

  for (const lang of ["en", "el"]) {
    const syncingHint = i18n.getFixedT(lang)("requests.syncingFromWatchlist");
    for (const { name, item, expectedActionKey } of cases) {
      const html = await renderCard(item, { lang });
      assert.ok(
        !html.includes(syncingHint),
        `${name} card (${lang}) with in_library: false must not render syncingFromWatchlist hint`,
      );
      assert.ok(
        html.includes(i18n.getFixedT(lang)(expectedActionKey)),
        `${name} card (${lang}) must keep its valid footer action`,
      );
    }
  }
});

test("Watchlist syncing hint renders on unheld queued cards outside the library in EN and EL", async () => {
  for (const lang of ["en", "el"]) {
    const syncingHint = i18n.getFixedT(lang)("requests.syncingFromWatchlist");

    const queuedHtml = await renderCard(
      {
        status: "queued",
        progress: 0,
        in_library: false,
        held_reason: null,
        stuck_reason: null,
        stuck_message: null,
      },
      { lang },
    );
    assert.ok(
      queuedHtml.includes(syncingHint),
      `Unheld queued card (${lang}) with in_library: false must render syncingFromWatchlist hint`,
    );

    const heldQueuedHtml = await renderCard(
      {
        status: "queued",
        progress: 0,
        in_library: false,
        held_reason: "pending_approval",
        stuck_reason: null,
        stuck_message: null,
      },
      { lang },
    );
    assert.ok(
      !heldQueuedHtml.includes(syncingHint),
      `Held queued card (${lang}) must not render syncingFromWatchlist hint`,
    );

    const inLibraryQueuedHtml = await renderCard(
      {
        status: "queued",
        progress: 0,
        in_library: true,
        held_reason: null,
        stuck_reason: null,
        stuck_message: null,
      },
      { lang },
    );
    assert.ok(
      !inLibraryQueuedHtml.includes(syncingHint),
      `Queued card (${lang}) already in library must not render syncingFromWatchlist hint`,
    );
  }
});

test("RequestCard hides Search Now when canRequest is false on stuck and queued cards while keeping other actions", async () => {
  for (const lang of ["en", "el"]) {
    const searchNowLabel = i18n.getFixedT(lang)("requests.searchNow");
    const moreActionsLabel = i18n.getFixedT(lang)("common.moreActions");
    const askAssistantLabel = i18n.getFixedT(lang)("requests.askAssistant");
    const cancelLabel = i18n.getFixedT(lang)("requests.cancelRequest");

    // Soft-stuck card with canRequest=false hides promoted Search Now and keeps More actions
    const stuckHtml = await renderCard(
      {
        status: "stuck",
        needs_owner: false,
        in_library: true,
        stuck_reason: "STALLED",
      },
      { lang, props: { canRequest: false } },
    );
    assert.ok(!stuckHtml.includes(searchNowLabel), `Stuck card (${lang}) must hide Search Now when canRequest is false`);
    assert.ok(!stuckHtml.includes("btn-filled"), `Stuck card (${lang}) must not render filled primary CTA when canRequest is false`);
    assert.ok(stuckHtml.includes(moreActionsLabel), `Stuck card (${lang}) must keep More actions when canRequest is false`);

    // Queued card in library with canRequest=false hides Search Now and keeps Ask Assistant + Cancel
    const queuedDisabledHtml = await renderCard(
      {
        status: "queued",
        progress: 0,
        in_library: true,
        held_reason: null,
        stuck_reason: null,
        stuck_message: null,
      },
      { lang, props: { canRequest: false } },
    );
    assert.ok(!queuedDisabledHtml.includes(searchNowLabel), `Queued card (${lang}) must hide Search Now when canRequest is false`);
    assert.ok(queuedDisabledHtml.includes(askAssistantLabel), `Queued card (${lang}) must keep Ask Assistant when canRequest is false`);
    assert.ok(queuedDisabledHtml.includes(cancelLabel), `Queued card (${lang}) must keep Cancel when canRequest is false`);

    // Queued card in library with default canRequest=true still shows Search Now
    const queuedEnabledHtml = await renderCard(
      {
        status: "queued",
        progress: 0,
        in_library: true,
        held_reason: null,
        stuck_reason: null,
        stuck_message: null,
      },
      { lang },
    );
    assert.ok(queuedEnabledHtml.includes(searchNowLabel), `Queued card (${lang}) must show Search Now when canRequest is true`);
  }
});

test("RequestsPage gates mutations and renders status banner when user.can_request is false without admin bypass", () => {
  const src = fs.readFileSync("./src/pages/Requests.tsx", "utf-8").replace(/\r\n/g, "\n");

  assert.ok(
    src.includes("const requestsDisabled = user?.can_request === false;"),
    "Must derive requestsDisabled strictly from user?.can_request === false so auth hydration does not flash the banner",
  );
  assert.ok(
    src.includes("const canRequest = Boolean(user?.can_request);"),
    "Must derive canRequest from Boolean(user?.can_request) without an admin bypass",
  );
  assert.ok(
    src.includes('role="status"') && src.includes('t("requests.disabledBannerTitle")') && src.includes('t("requests.disabledBannerBody")'),
    "Must render a role=\"status\" banner with localized disabled title and body",
  );
  assert.match(
    src,
    /const handleAutoSearch = useCallback\([\s\S]*?if \(!canRequest\) return;/,
    "handleAutoSearch must guard early on !canRequest",
  );
  assert.match(
    src,
    /const handleCreateRequest = useCallback\([\s\S]*?if \(!canRequest\) return;/,
    "handleCreateRequest must guard early on !canRequest",
  );
  assert.ok(
    src.includes("canRequest={canRequest}"),
    "RequestsPage must pass canRequest to DiscoverSearchSection and RequestCard",
  );

  for (const lang of ["en", "el"]) {
    for (const key of [
      "requests.disabledBannerTitle",
      "requests.disabledBannerBody",
      "requests.requestsDisabledButton",
    ]) {
      const value = i18n.getFixedT(lang)(key);
      assert.ok(typeof value === "string" && value.trim().length > 0 && value !== key, `Missing ${lang}:${key}`);
    }
  }
});

test("isIdleDownload, canKickstart, and RequestCard distinguish Arr-only has_live_speed=false from live zero-speed downloads", async () => {
  const arrOnlyDownloadingZero = makeItem({
    status: "downloading",
    progress: 0,
    download_speed: null,
    has_live_speed: false,
    in_library: true,
    monitored: true,
    stuck_reason: null,
    stuck_message: null,
    stuck_for_seconds: null,
  });
  const arrOnlyDownloadingMid = makeItem({
    status: "downloading",
    progress: 45,
    download_speed: null,
    has_live_speed: false,
    in_library: true,
    monitored: true,
    stuck_reason: null,
    stuck_message: null,
    stuck_for_seconds: null,
  });
  const liveZeroSpeed = makeItem({
    status: "downloading",
    progress: 0,
    download_speed: "0 B/s",
    has_live_speed: true,
    in_library: true,
    monitored: true,
    stuck_reason: null,
    stuck_message: null,
    stuck_for_seconds: null,
  });
  const legacyOmittedSpeedFlag = makeItem({
    status: "downloading",
    progress: 0,
    download_speed: null,
    in_library: true,
    monitored: true,
    stuck_reason: null,
    stuck_message: null,
    stuck_for_seconds: null,
  });

  // Arr-only downloads (has_live_speed: false) are neither idle nor kickstartable mid-download
  assert.equal(isIdleDownload(arrOnlyDownloadingZero), false);
  assert.equal(isIdleDownload(arrOnlyDownloadingMid), false);
  assert.equal(canKickstart(arrOnlyDownloadingZero), false);
  assert.equal(canKickstart(arrOnlyDownloadingMid), false);

  // Confirmed zero-speed qBittorrent transfers (has_live_speed: true) and legacy omitted payloads stay idle & kickstartable
  assert.equal(isIdleDownload(liveZeroSpeed), true);
  assert.equal(canKickstart(liveZeroSpeed), true);
  assert.equal(isIdleDownload(legacyOmittedSpeedFlag), true);
  assert.equal(canKickstart(legacyOmittedSpeedFlag), true);

  // Stuck, queued, and unmonitored Arr-only items still allow kickstart
  assert.equal(
    canKickstart(makeItem({ status: "stuck", has_live_speed: false, needs_owner: false, in_library: true })),
    true,
  );
  assert.equal(
    canKickstart(makeItem({ status: "queued", has_live_speed: false, in_library: true, stuck_reason: null })),
    true,
  );
  assert.equal(
    canKickstart(
      makeItem({
        status: "downloading",
        progress: 25,
        download_speed: null,
        has_live_speed: false,
        monitored: false,
        in_library: true,
        stuck_reason: null,
      }),
    ),
    true,
  );

  // RequestCard keeps 0%-progress Arr-only download active without Search Now
  const arrOnlyHtml = await renderCard(arrOnlyDownloadingZero);
  assert.match(arrOnlyHtml, /class="tag tag-orange">/);
  assert.ok(arrOnlyHtml.includes(i18n.t("requests.status.downloading")));
  assert.ok(!arrOnlyHtml.includes(i18n.t("requests.waitingToStart")));
  assert.ok(!arrOnlyHtml.includes(i18n.t("requests.searchNow")));

  // RequestCard labels confirmed live 0 B/s 0%-progress transfer as Waiting to start and shows Search Now
  const liveZeroHtml = await renderCard(liveZeroSpeed);
  assert.match(liveZeroHtml, /class="tag tag-gray">/);
  assert.ok(liveZeroHtml.includes(i18n.t("requests.waitingToStart")));
  assert.ok(liveZeroHtml.includes(i18n.t("requests.searchNow")));
});



