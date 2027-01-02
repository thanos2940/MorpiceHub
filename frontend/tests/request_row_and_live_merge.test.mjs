import assert from "node:assert/strict";
import fs from "node:fs";
import { after, test } from "node:test";

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { MemoryRouter } from "react-router-dom";
import { createServer } from "vite";

const server = await createServer({
  server: { middlewareMode: true, hmr: false, ws: false },
  optimizeDeps: { noDiscovery: true },
  appType: "custom",
  logLevel: "silent",
});
after(() => server.close());

globalThis.window ??= globalThis;
const store = new Map();
globalThis.localStorage ??= {
  getItem: (k) => store.get(k) ?? null,
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
};

const i18n = (await server.ssrLoadModule("./src/i18n.ts")).default;
const row = await server.ssrLoadModule("./src/components/RequestRow.tsx");
const page = await server.ssrLoadModule("./src/pages/Requests.tsx");
const en = i18n.getFixedT("en");

function makeItem(overrides = {}) {
  return {
    id: "101",
    title: "Dune: Part Two",
    year: 2024,
    media_type: "movie",
    thumb: null,
    status: "queued",
    progress: 0,
    download_speed: null,
    eta: null,
    created_at: null,
    in_library: true,
    ...overrides,
  };
}

const downloading = (overrides = {}) =>
  makeItem({
    status: "downloading",
    progress: 40,
    download_speed: "5 MB/s",
    has_live_speed: true,
    eta: "12m",
    derived_state: {
      code: "downloading",
      params: { substate: "downloading", has_live_speed: true, progress: 40 },
    },
    ...overrides,
  });

function render(item, { lang = "en", ...props } = {}) {
  const noop = () => {};
  return renderToStaticMarkup(
    React.createElement(
      I18nextProvider,
      { i18n },
      React.createElement(
        MemoryRouter,
        null,
        React.createElement(row.RequestRow, {
          item,
          ratingKey: null,
          lang,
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

test("each derived_state code maps to one localized label and tone", () => {
  const cases = [
    [{ code: "stuck", params: { reason: "no_seeds" } }, "danger", "Stuck · Nobody is sharing this one"],
    [{ code: "failed", params: {} }, "danger", "Failed"],
    [{ code: "held", params: { reason: "quota_exceeded" } }, "warning", en("requests.heldTag")],
    [{ code: "held", params: {} }, "warning", en("requests.heldPendingApprovalTag")],
    [{ code: "searching", params: {} }, "neutral", en("requests.waitingForDownload")],
    [{ code: "missing_subtitles", params: {} }, "warning", "Greek subtitles: Missing"],
    [{ code: "available", params: { partial: false } }, "positive", "Available"],
    [{ code: "available", params: { partial: true } }, "positive", en("chat.widgets.partialEpisodes")],
    [{ code: "cancelled", params: {} }, "neutral", "Cancelled"],
    [{ code: "quantum_limbo", params: {} }, "neutral", "Queued"],
  ];
  for (const [derived_state, tone, label] of cases) {
    const status = row.resolveRequestRowStatus(makeItem({ derived_state }), en);
    assert.deepEqual([status.tone, status.label], [tone, label], derived_state.code);
  }
});

test("a queued request filed under downloading reads as waiting until data has moved", () => {
  const derived_state = { code: "downloading", params: { substate: "queued", has_live_speed: false } };
  const waiting = row.resolveRequestRowStatus(makeItem({ derived_state }), en);
  assert.deepEqual([waiting.code, waiting.progress], ["searching", null]);
  const moved = row.resolveRequestRowStatus(makeItem({ derived_state, progress: 12 }), en);
  assert.deepEqual([moved.code, moved.label, moved.progress], ["downloading", "Queued", 12]);
});

test("rows without derived_state fall back to raw fields", () => {
  const codes = [
    [{ status: "stuck" }, "stuck"],
    [{ held_reason: "pending_approval" }, "held"],
    [{ status: "downloading", progress: 5 }, "downloading"],
    [{ status: "importing" }, "downloading"],
    [{ status: "queued" }, "searching"],
    [{ status: "completed" }, "available"],
    [{ status: "cancelled" }, "cancelled"],
  ];
  for (const [overrides, code] of codes) {
    assert.equal(row.resolveRequestState(makeItem(overrides)).code, code);
  }
});

test("unknown speed is never presented as idle or offered a nudge; a measured zero is", () => {
  const base = { progress: 0, download_speed: "0 B/s", derived_state: null };
  const measured = downloading({ ...base, has_live_speed: true });
  assert.equal(row.isIdleDownload(measured), true);
  assert.equal(row.canKickstart(measured), true);
  assert.equal(row.resolveRequestRowStatus(measured, en).label, en("requests.waitingToStart"));

  const unknown = [
    downloading({ ...base, has_live_speed: false }),
    downloading({ ...base, has_live_speed: true, download_speed: null }),
    downloading({
      ...base,
      has_live_speed: undefined,
      derived_state: { code: "downloading", params: { substate: "downloading", has_live_speed: false } },
    }),
  ];
  for (const item of unknown) {
    assert.equal(row.isIdleDownload(item), false);
    assert.equal(row.canKickstart(item), false);
    assert.equal(row.resolveRequestRowStatus(item, en).label, en("requests.status.downloading"));
  }
});

test("row keeps the title uncrushed, shows one status line and hides telemetry in the disclosure", async () => {
  await i18n.changeLanguage("en");
  const html = render(downloading({ title: "The Lord of the Rings: The Fellowship of the Ring" }));
  const [visible, details] = html.split('class="disclosure-panel"');
  assert.ok(details, "row must have a disclosure");
  assert.match(visible, /h-\[72px\] w-12 shrink-0/);
  assert.match(visible, /<div class="min-w-0 flex-1"><h2 class="[^"]*min-w-0 break-words/);
  assert.equal((visible.match(/data-state=/g) ?? []).length, 1);
  assert.doesNotMatch(html, /class="tag\b/);
  assert.match(visible, /role="progressbar"/);
  assert.ok(!visible.includes("5 MB/s"));
  assert.ok(details.includes("5 MB/s"));
  assert.ok(details.includes(en("requests.cancelRequest")));
  assert.match(visible, /aria-expanded="false" aria-controls=/);
  assert.match(visible, /h-11 w-11/);
});

test("at most one primary action is visible per state", async () => {
  await i18n.changeLanguage("en");
  const visibleActions = (item, props) => {
    const visible = render(item, props).split('class="disclosure-panel"')[0];
    return ["requests.searchNow", "requests.askAssistant", "requests.requestSubtitles", "requests.watchOnPlex", "requests.cancelRequest"]
      .filter((key) => visible.includes(`<span>${en(key)}</span>`));
  };
  const plex_url = "https://app.plex.tv/x";
  assert.deepEqual(visibleActions(makeItem()), ["requests.searchNow"]);
  assert.deepEqual(visibleActions(makeItem({ held_reason: "quota_exceeded" })), ["requests.askAssistant"]);
  assert.deepEqual(visibleActions(downloading()), []);
  assert.deepEqual(visibleActions(makeItem({ status: "completed", plex_url })), ["requests.watchOnPlex"]);
  assert.deepEqual(
    visibleActions(makeItem({ status: "completed", plex_url, derived_state: { code: "missing_subtitles", params: {} } })),
    ["requests.requestSubtitles"],
  );
});

test("an unchanged live poll returns the same references", () => {
  const existing = [downloading(), makeItem({ id: "7", title: "Arrival", status: "completed", progress: 100 })];
  const same = page.mergeLiveRequests(existing, [structuredClone(existing[0])]);
  assert.equal(same.items, existing);

  const degraded = { pulsarr: "slow" };
  const maintenance = ["plex", "radarr"];
  const health = page.mergeLiveServiceHealth(degraded, maintenance, {}, ["radarr"]);
  assert.equal(health.degraded, degraded);
  assert.equal(health.maintenance, maintenance);
  const changed = page.mergeLiveServiceHealth(degraded, maintenance, { sonarr: "down" }, ["radarr"]);
  assert.notEqual(changed.degraded, degraded);
  assert.equal(changed.maintenance, maintenance);
});

test("a change in only derived_state, has_live_speed or monitored updates just that row", () => {
  const other = makeItem({ id: "7", title: "Arrival", status: "completed", progress: 100 });
  const existing = [downloading({ monitored: true }), other];
  for (const patch of [
    { derived_state: { code: "stuck", params: { reason: "stalled" } } },
    { has_live_speed: false },
    { monitored: false },
  ]) {
    const { items } = page.mergeLiveRequests(existing, [{ ...existing[0], ...patch }]);
    assert.notEqual(items[0], existing[0]);
    assert.deepEqual(items[0], { ...items[0], ...patch });
    assert.equal(items[1], other);
  }
});

test("a known hold survives a live tick that does not report it", () => {
  const held = makeItem({
    held_reason: "quota_exceeded",
    derived_state: { code: "held", params: { reason: "quota_exceeded" } },
  });
  const live = makeItem({ derived_state: { code: "downloading", params: { substate: "queued" } } });
  const { items } = page.mergeLiveRequests([held], [live]);
  assert.equal(row.resolveRequestState(items[0]).code, "held");
});

test("updateOnly never prepends and asks for each untracked item only once", () => {
  const older = [makeItem({ id: "7", title: "Arrival", status: "completed", progress: 100 })];
  const first = page.mergeLiveRequests(older, [downloading()], { updateOnly: true });
  assert.equal(first.items, older);
  assert.equal(first.needsFullReconcile, true);
  const second = page.mergeLiveRequests(older, [downloading()], {
    updateOnly: true,
    knownUntrackedIds: new Set(first.untrackedIds),
  });
  assert.equal(second.needsFullReconcile, false);
});

test("live polls do not revive a cancelled history row or duplicate its id", () => {
  const cancelled = makeItem({ status: "cancelled" });
  const res = page.mergeLiveRequests([cancelled], [makeItem()]);
  assert.equal(res.items[0], cancelled);
  assert.equal(res.items.length, 1);
  assert.equal(res.needsFullReconcile, true);
});

test("withoutCancelledRequests hides lagging copies, but not other seasons, settled rows or later re-requests", () => {
  const cancelled = [
    { item: makeItem({ id: "55", title: "Severance", media_type: "show", season: 1 }), expiresAt: 1_000 },
  ];
  const lagging = makeItem({ id: "sonarr-q-9", title: "Severance", media_type: "tv", season: 1 });
  const otherSeason = makeItem({ id: "56", title: "Severance", media_type: "show", season: 2 });
  const history = makeItem({ id: "55", title: "Severance", media_type: "show", season: 1, status: "cancelled" });
  const items = [lagging, otherSeason, history];
  assert.deepEqual(page.withoutCancelledRequests(items, cancelled, 500), [otherSeason, history]);
  assert.equal(page.withoutCancelledRequests(items, cancelled, 1_000), items);
  assert.equal(page.withoutCancelledRequests([otherSeason], cancelled, 500).length, 1);
});

test("known auto-search warning codes localize without raw backend text", () => {
  for (const lang of ["en", "el"]) {
    const t = i18n.getFixedT(lang);
    assert.deepEqual(page.resolveAutoSearchWarning("monitored_state_update_failed", t), {
      message: t("requests.kickstartDispatched"),
      diagnostic: { code: "monitored_state_update_failed" },
    });
    assert.equal(page.resolveAutoSearchWarning("something_new", t), null);
    assert.equal(page.resolveAutoSearchWarning(undefined, t), null);
  }
});

test("describeCancelOutcome separates Watchlist from download cleanup", () => {
  const outcome = (failed_services, maintenance_services) =>
    Object.values(page.describeCancelOutcome({ failed_services, maintenance_services }));
  assert.deepEqual(outcome(undefined, undefined), [false, false]);
  assert.deepEqual(outcome(["qbittorrent"]), [false, true]);
  assert.deepEqual(outcome(["plex_watchlist"]), [true, false]);
  assert.deepEqual(outcome([], ["plex_watchlist"]), [true, false]);
  assert.deepEqual(outcome(["radarr"], ["plex_watchlist"]), [true, true]);
});

test("RequestsPage wires tombstones, update-only polling and warning codes", () => {
  const src = fs.readFileSync("./src/pages/Requests.tsx", "utf-8");
  assert.match(src, /updateOnly:\s*loadedLimitRef\.current > REQUESTS_PAGE_SIZE \|\|/);
  assert.match(src, /\{ downloadsDegraded, updateOnly: true \}/);
  assert.match(src, /resolveAutoSearchWarning\(res\.warning_code, t\)/);
  assert.match(src, /const \{ watchlistKept, downloadsKept \} = describeCancelOutcome\(res\)/);
});
