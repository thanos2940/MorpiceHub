import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { MemoryRouter } from "react-router-dom";
import { createServer } from "vite";

const SRC_DIR = path.resolve(process.cwd(), "src");

function readSrc(rel) {
  return fs.readFileSync(path.join(SRC_DIR, rel), "utf8");
}

let server;
let i18n;
let snapshotMod;
let requestsMod;
let leavingMod;
let stuckMod;
let chatMod;
let downloadDisplayMod;
let downloadsTabMod;
let pollingMod;
let apiMod;

before(async () => {
  server = await createServer({
    server: { middlewareMode: true },
    appType: "custom",
    logLevel: "silent",
  });
  const i18nMod = await server.ssrLoadModule("./src/i18n.ts");
  i18n = i18nMod.default;
  snapshotMod = await server.ssrLoadModule("./src/components/SnapshotFreshnessNotice.tsx");
  requestsMod = await server.ssrLoadModule("./src/pages/Requests.tsx");
  leavingMod = await server.ssrLoadModule("./src/pages/requests/LeavingSoonTab.tsx");
  stuckMod = await server.ssrLoadModule("./src/components/StuckNotice.tsx");
  chatMod = await server.ssrLoadModule("./src/pages/Chat.tsx");
  downloadDisplayMod = await server.ssrLoadModule("./src/pages/admin/downloadDisplay.ts");
  downloadsTabMod = await server.ssrLoadModule("./src/pages/admin/DownloadsTab.tsx");
  pollingMod = await server.ssrLoadModule("./src/hooks/usePolling.ts");
  apiMod = await server.ssrLoadModule("./src/api.ts");
});

after(async () => {
  await server?.close();
});

function renderWithProviders(element, lang = "en") {
  i18n.changeLanguage(lang);
  return renderToStaticMarkup(
    React.createElement(
      I18nextProvider,
      { i18n },
      React.createElement(MemoryRouter, null, element),
    ),
  );
}

describe("Offline snapshot freshness formatting (EN & EL)", () => {
  it("formats relative snapshot timestamps cleanly in both English and Greek", () => {
    const tEn = i18n.getFixedT("en");
    const tEl = i18n.getFixedT("el");
    const now = 1_700_000_000_000;

    assert.equal(snapshotMod.formatSnapshotFreshness(null, tEn, now), "Saved snapshot");
    assert.equal(snapshotMod.formatSnapshotFreshness(null, tEl, now), "Αποθηκευμένο στιγμιότυπο");

    assert.equal(
      snapshotMod.formatSnapshotFreshness(now - 10_000, tEn, now),
      "Saved snapshot · Updated just now",
    );
    assert.equal(
      snapshotMod.formatSnapshotFreshness(now - 10_000, tEl, now),
      "Αποθηκευμένο στιγμιότυπο · Ενημερώθηκε μόλις τώρα",
    );

    assert.equal(
      snapshotMod.formatSnapshotFreshness(now - 12 * 60_000, tEn, now),
      "Saved snapshot · Updated 12 min ago",
    );
    assert.equal(
      snapshotMod.formatSnapshotFreshness(now - 12 * 60_000, tEl, now),
      "Αποθηκευμένο στιγμιότυπο · Ενημερώθηκε πριν 12 λεπτά",
    );

    assert.equal(
      snapshotMod.formatSnapshotFreshness(now - 2 * 3_600_000, tEn, now),
      "Saved snapshot · Updated 2 hrs ago",
    );
    assert.equal(
      snapshotMod.formatSnapshotFreshness(now - 2 * 3_600_000, tEl, now),
      "Αποθηκευμένο στιγμιότυπο · Ενημερώθηκε πριν 2 ώρες",
    );
  });
});

describe("RequestCard offline read-only rendering", () => {
  const noop = () => {};

  it("hides dot-live, speed, ETA, and shimmer and disables Search Now and Cancel when offline", () => {
    const item = {
      id: "req-1",
      title: "Dune: Part Two",
      year: 2024,
      media_type: "movie",
      thumb: null,
      status: "downloading",
      progress: 68,
      download_speed: "14.2 MB/s",
      eta: "12m",
      created_at: "2026-12-22T10:00:00Z",
    };

    for (const lang of ["en", "el"]) {
      const t = i18n.getFixedT(lang);
      const html = renderWithProviders(
        React.createElement(requestsMod.RequestCard, {
          item,
          ratingKey: null,
          lang,
          offline: true,
          searchingNow: false,
          kickstartCooldown: false,
          removingWatchlist: false,
          subtitlesConfigured: false,
          subBadge: "in_progress",
          onSearchNow: noop,
          onRemoveWatchlist: noop,
          onAskAssistant: noop,
          onCancel: noop,
        }),
        lang,
      );

      assert.equal(html.includes("dot-live"), false, `dot-live must be hidden offline (${lang})`);
      assert.equal(html.includes("animate-shimmer"), false, `shimmer must be frozen offline (${lang})`);
      assert.equal(html.includes("14.2 MB/s"), false, `live speed must be hidden offline (${lang})`);
      assert.equal(html.includes("12m"), false, `countdown ETA must be hidden offline (${lang})`);
      assert.ok(html.includes("68%"), `last-known percentage must remain visible (${lang})`);
      assert.ok(html.includes(t("requests.lastKnownProgress")), `lastKnownProgress label must render (${lang})`);
      assert.ok(html.includes(t("requests.offlineAction")), `offlineAction hint must render (${lang})`);
      assert.match(html, /<button[^>]*disabled=""[^>]*>[\s\S]*?(?:Cancel|Ακύρωση)/, `Cancel must be disabled offline (${lang})`);
    }
  });

  it("hides watchlist syncing hint and disables Report to owner offline", () => {
    const queuedItem = {
      id: "req-2",
      title: "Severance",
      year: 2025,
      media_type: "show",
      season: 2,
      thumb: null,
      status: "queued",
      progress: 0,
      download_speed: null,
      eta: null,
      in_library: false,
      created_at: "2026-12-22T10:00:00Z",
    };

    const htmlQueued = renderWithProviders(
      React.createElement(requestsMod.RequestCard, {
        item: queuedItem,
        ratingKey: null,
        lang: "en",
        offline: true,
        searchingNow: false,
        kickstartCooldown: false,
        removingWatchlist: false,
        subtitlesConfigured: false,
        subBadge: null,
        onSearchNow: noop,
        onRemoveWatchlist: noop,
        onAskAssistant: noop,
        onCancel: noop,
      }),
      "en",
    );

    assert.equal(
      htmlQueued.includes(i18n.getFixedT("en")("requests.syncingFromWatchlist")),
      false,
      "Watchlist syncing hint must be hidden offline",
    );
    assert.match(
      htmlQueued,
      /<button type="button" disabled="" aria-disabled="true"[^>]*aria-label="Ask Assistant — Severance"/,
      "Ask Assistant must be disabled offline",
    );

    const stuckItem = {
      ...queuedItem,
      id: "req-3",
      status: "stuck",
      needs_owner: true,
      stuck_reason: "no_space",
    };
    const htmlStuck = renderWithProviders(
      React.createElement(requestsMod.RequestCard, {
        item: stuckItem,
        ratingKey: null,
        lang: "en",
        offline: true,
        searchingNow: false,
        kickstartCooldown: false,
        removingWatchlist: false,
        subtitlesConfigured: false,
        subBadge: null,
        onSearchNow: noop,
        onRemoveWatchlist: noop,
        onAskAssistant: noop,
        onCancel: noop,
      }),
      "en",
    );
    assert.match(
      htmlStuck,
      /<button[^>]*disabled=""[^>]*aria-disabled="true"[^>]*>[\s\S]*?(?:Tell|Ενημέρωσε)/,
      "Report to owner primary button must be disabled offline",
    );
  });
});

describe("LeavingSoonTab and StuckNotice offline read-only rendering", () => {
  it("LeavingSoonTab shows snapshot notice and disables Keep it offline", () => {
    const html = renderWithProviders(
      React.createElement(leavingMod.default, {
        loading: false,
        items: [
          {
            collection_id: 1,
            collection_title: "Leaving Soon",
            media_server_id: "m1",
            title: "Interstellar",
            year: 2014,
            media_type: "movie",
            days_left: 2,
            delete_at: null,
            poster: null,
            plex_url: null,
          },
        ],
        loadFailed: false,
        maintenanceServices: null,
        hasDegraded: false,
        rescuingIds: {},
        offline: true,
        snapshotSavedAt: Date.now() - 5 * 60_000,
        onRetry: () => {},
        onRescue: () => {},
        onShowAll: () => {},
      }),
      "en",
    );

    assert.ok(html.includes("Saved snapshot · Updated 5 min ago"));
    assert.ok(html.includes("Reconnect to make changes."));
    assert.match(html, /<button[^>]*disabled=""[^>]*>[\s\S]*?Keep it/);
  });

  it("ContactOwnerAction disables its button and shows offlineAction hint when offline", () => {
    const html = renderWithProviders(
      React.createElement(stuckMod.ContactOwnerAction, {
        summary: "Stuck download",
        offline: true,
      }),
      "en",
    );
    assert.ok(html.includes("Reconnect to make changes."));
    assert.match(html, /<button[^>]*disabled=""/);
  });
});

describe("Chat StatusCard and Admin DownloadsTab offline read-only rendering", () => {
  it("StatusCard suppresses dot-live and countdown ETA, shows snapshot timestamp, and disables Ask/Fix offline", () => {
    const session = {
      session_key: "s1",
      state: "playing",
      progress_percent: 40,
      player: "Apple TV",
      product: "Plex",
      platform: "tvOS",
      location: "lan",
      bandwidth_kbps: 8000,
      quality_profile: null,
      source_resolution: "1080p",
      stream_resolution: "720p",
      title: "Andor",
      diagnosis: {
        decision: "transcode",
        is_transcoding: true,
        hardware_accelerated: false,
        throttled: false,
        transcode_speed: 0.8,
        severity: "problem",
        reasons: [],
      },
    };
    const download = {
      hash: "h1",
      name: "Dune.Part.Two.2024",
      title: "Dune: Part Two",
      progress: 68,
      download_speed: 14_000_000,
      download_speed_human: "14.0 MB/s",
      upload_speed: 0,
      upload_speed_human: "0 B/s",
      eta: 720,
      eta_human: "12m",
      state: "downloading",
      raw_state: "downloading",
      size: 100,
      size_human: "12 GB",
      downloaded: 68,
      downloaded_human: "8.1 GB",
      seeds: 5,
      peers: 2,
    };

    const html = renderWithProviders(
      React.createElement(chatMod.StatusCard, {
        session,
        downloads: [download],
        offline: true,
        snapshotSavedAt: Date.now() - 8 * 60_000,
        lang: "en",
        onAsk: () => {},
      }),
      "en",
    );

    assert.ok(html.includes("Saved snapshot · Updated 8 min ago"));
    assert.ok(html.includes("Can&#x27;t reach the hub right now."));
    assert.equal(html.includes("dot-live"), false, "StatusCard must suppress dot-live offline");
    assert.equal(html.includes("sheen"), false, "StatusCard must suppress button sheen offline");
    assert.equal(html.includes("12m"), false, "StatusCard must suppress countdown ETA offline");
    assert.ok(html.includes("68%"), "StatusCard must show last-known percentage offline");
    const disabledButtons = html.match(/<button[^>]*disabled=""/g) ?? [];
    assert.equal(disabledButtons.length, 2, "Both Fix/Ask and download row buttons must be disabled offline");
  });

  it("getAdminDownloadDisplay omits speed and ETA offline, and DownloadsTab disables remediation controls", () => {
    const tEn = i18n.getFixedT("en");
    const item = {
      hash: "h2",
      name: "Dune.Part.Two.2024",
      title: "Dune: Part Two",
      progress: 68,
      download_speed: 14_000_000,
      download_speed_human: "14.0 MB/s",
      upload_speed: 0,
      upload_speed_human: "0 B/s",
      eta: 720,
      eta_human: "12m",
      state: "pausedDL",
      raw_state: "pausedDL",
      size: 100,
      size_human: "12 GB",
      downloaded: 68,
      downloaded_human: "8.1 GB",
      seeds: 5,
      peers: 2,
      stuck: true,
      queue_id: 42,
      media_type: "movie",
    };

    const onlineDisplay = downloadDisplayMod.getAdminDownloadDisplay(item, "en", tEn);
    assert.ok(onlineDisplay.metadataLine.includes("14.0 MB/s"));

    const offlineDisplay = downloadDisplayMod.getAdminDownloadDisplay(item, "en", tEn, {
      offline: true,
    });
    assert.equal(offlineDisplay.activeSpeed, null);
    assert.equal(offlineDisplay.eta, null);
    assert.equal(offlineDisplay.metadataLine.includes("14.0 MB/s"), false);
    assert.equal(offlineDisplay.metadataLine.includes("12m"), false);
    assert.ok(offlineDisplay.metadataLine.includes("12 GB"));

    const html = renderWithProviders(
      React.createElement(downloadsTabMod.default, {
        downloads: {
          available: true,
          active_count: 1,
          total_download_speed: 14_000_000,
          total_upload_speed: 0,
          downloads: [item],
        },
        lang: "en",
        offline: true,
        snapshotSavedAt: Date.now() - 4 * 60_000,
        onRequestConfirm: () => {},
        onToast: () => {},
        onRefreshDownloads: async () => {},
      }),
      "en",
    );

    assert.ok(html.includes("Saved snapshot · Updated 4 min ago"));
    assert.ok(html.includes("Reconnect to make changes."));
    assert.equal(html.includes("14.0 MB/s"), false);
    assert.match(html, /<button[^>]*disabled=""[^>]*aria-label="Blocklist &amp; Re-search/);
    assert.match(html, /<button[^>]*disabled=""[^>]*aria-label="Resume torrent/);
  });
});

describe("usePolling offline pause and reconnect wiring", () => {
  it("pauses timers while offline and triggers a single refresh on reconnect", () => {
    const pollingSrc = readSrc("hooks/usePolling.ts");
    assert.match(pollingSrc, /isTransportOffline\(\)/, "usePolling must check isTransportOffline()");
    assert.match(pollingSrc, /navigator\.onLine === false/, "usePolling must check navigator.onLine");
    assert.match(pollingSrc, /window\.addEventListener\("offline"/, "usePolling must pause on browser offline event");
    assert.match(pollingSrc, /event\.type === "offline"/, "usePolling must pause on transport offline event");
    assert.match(pollingSrc, /event\.type !== "reconnect"/, "usePolling must trigger one refresh on reconnect");
    assert.strictEqual(typeof pollingMod.usePolling, "function");
    assert.strictEqual(typeof apiMod.emitConnectivityRecovery, "function");

    const requestsSrc = readSrc("pages/Requests.tsx");
    assert.match(requestsSrc, /tab\.live && !offline/, "Downloading pill must suppress animate-ping offline");
    assert.match(
      requestsSrc,
      /loadOlderOfflineGuard\.getActionProps\(loadingMore\)/,
      "Load older buttons must disable offline",
    );
    assert.match(
      requestsSrc,
      /sheetOfflineGuard\.getActionProps\(activeSheetRemovingWatchlist\)/,
      "Overflow Remove from Watchlist must disable offline",
    );

    const adminSrc = readSrc("pages/Admin.tsx");
    assert.match(adminSrc, /<DownloadsTab[\s\S]*?offline=\{offline\}/, "Admin.tsx must pass offline to DownloadsTab");
  });
});
