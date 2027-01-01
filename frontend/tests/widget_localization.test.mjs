import assert from "node:assert/strict";
import test from "node:test";

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { MemoryRouter } from "react-router-dom";
import { createServer } from "vite";

if (!globalThis.document) {
  globalThis.document = { documentElement: { lang: "en" } };
}

const server = await createServer({
  server: { middlewareMode: true },
  appType: "custom",
  logLevel: "silent",
});

const i18nMod = await server.ssrLoadModule("./src/i18n.ts");
const i18n = i18nMod.default;
const { ConfirmationCard, preloadAdminConfirmationCards } = await server.ssrLoadModule(
  "./src/components/ChatConfirmationCards.tsx",
);
const { ChatWidgets, preloadAllUserChatWidgets } = await server.ssrLoadModule("./src/components/ChatWidgets.tsx");
const { AdminChatWidget, preloadAllAdminChatWidgets } = await server.ssrLoadModule("./src/components/AdminChatWidgets.tsx");
await Promise.all([
  preloadAllUserChatWidgets(),
  preloadAllAdminChatWidgets(),
  preloadAdminConfirmationCards(),
]);
const {
  localizeEscalationStatus,
  localizePlaybackReason,
  localizePlaybackState,
  localizeSubtitleSummaryNote,
  localizeWhatsNewPartial,
} = await server.ssrLoadModule("./src/utils/widgetI18n.ts");

test.after(() => server.close());

async function renderInLang(lang, element) {
  await i18n.changeLanguage(lang);
  return renderToStaticMarkup(
    React.createElement(
      I18nextProvider,
      { i18n },
      React.createElement(MemoryRouter, null, element),
    ),
  );
}

test("rescue confirmation card renders native EN and EL copy without Greek fallback or hardcoded d suffix", async () => {
  const confirmation = {
    token: "tok-1",
    kind: "rescue_leaving_soon",
    state: "pending",
    rescue: {
      title: "Arrival",
      year: 2016,
      media_type: "movie",
      days_left: 3,
      poster: null,
    },
  };

  const enHtml = await renderInLang(
    "en",
    React.createElement(ConfirmationCard, {
      confirmation,
      username: "alex",
      onConfirm: () => {},
      onCancel: () => {},
    }),
  );
  assert.match(enHtml, /Keep this title on the server\?/);
  assert.match(enHtml, /3 days left/);
  assert.match(enHtml, /Yes, keep it/);
  assert.doesNotMatch(enHtml, /Να σωθεί|3d/);

  const elHtml = await renderInLang(
    "el",
    React.createElement(ConfirmationCard, {
      confirmation,
      username: "alex",
      onConfirm: () => {},
      onCancel: () => {},
    }),
  );
  assert.match(elHtml, /Να σωθεί από διαγραφή;/);
  assert.match(elHtml, /Μένουν 3 μέρες/);
  assert.match(elHtml, /Ναι, σώσε το/);

  // Singular day and leaving today
  const oneDayConf = { ...confirmation, rescue: { ...confirmation.rescue, days_left: 1 } };
  const oneDayEn = await renderInLang(
    "en",
    React.createElement(ConfirmationCard, {
      confirmation: oneDayConf,
      username: "alex",
      onConfirm: () => {},
      onCancel: () => {},
    }),
  );
  assert.match(oneDayEn, /1 day left/);

  const todayConf = { ...confirmation, rescue: { ...confirmation.rescue, days_left: 0 } };
  const todayEn = await renderInLang(
    "en",
    React.createElement(ConfirmationCard, {
      confirmation: todayConf,
      username: "alex",
      onConfirm: () => {},
      onCancel: () => {},
    }),
  );
  assert.match(todayEn, /Leaves today/);
});

test("admin remediation and escalation confirmation cards localize stuck reason and escalation status", async () => {
  const remConf = {
    token: "tok-rem",
    kind: "admin_fix_stuck_download",
    state: "pending",
    remediation: {
      title: "Dune",
      media_type: "movie",
      action: "resume_torrent",
      reason: "no_space",
    },
  };

  const remEl = await renderInLang(
    "el",
    React.createElement(ConfirmationCard, {
      confirmation: remConf,
      username: "admin",
      onConfirm: () => {},
      onCancel: () => {},
    }),
  );
  assert.doesNotMatch(remEl, /no_space/);
  assert.match(remEl, /Ο server γέμισε/);

  const remEn = await renderInLang(
    "en",
    React.createElement(ConfirmationCard, {
      confirmation: remConf,
      username: "admin",
      onConfirm: () => {},
      onCancel: () => {},
    }),
  );
  assert.doesNotMatch(remEn, /no_space/);
  assert.match(remEn, /The server has run out of space/);

  const rawDiagConf = {
    ...remConf,
    token: "tok-rem-raw",
    remediation: {
      ...remConf.remediation,
      reason: "No files found are eligible for import in /downloads/Dune",
    },
  };
  const rawDiagEn = await renderInLang(
    "en",
    React.createElement(ConfirmationCard, {
      confirmation: rawDiagConf,
      username: "admin",
      onConfirm: () => {},
      onCancel: () => {},
    }),
  );
  assert.match(rawDiagEn, /No files found are eligible for import in \/downloads\/Dune/);
  assert.doesNotMatch(rawDiagEn, /Something is wrong with this one/);

  const rawDiagEl = await renderInLang(
    "el",
    React.createElement(ConfirmationCard, {
      confirmation: rawDiagConf,
      username: "admin",
      onConfirm: () => {},
      onCancel: () => {},
    }),
  );
  assert.match(rawDiagEl, /No files found are eligible for import in \/downloads\/Dune/);
  assert.doesNotMatch(rawDiagEl, /Κάτι δεν πάει καλά με αυτό/);

  const blankReasonConf = {
    ...remConf,
    token: "tok-rem-blank",
    remediation: {
      ...remConf.remediation,
      reason: "   ",
    },
  };
  const blankReasonEn = await renderInLang(
    "en",
    React.createElement(ConfirmationCard, {
      confirmation: blankReasonConf,
      username: "admin",
      onConfirm: () => {},
      onCancel: () => {},
    }),
  );
  assert.doesNotMatch(blankReasonEn, /Something is wrong with this one/);
  assert.doesNotMatch(blankReasonEn, /Movie · /);

  const escConf = {
    token: "tok-esc",
    kind: "admin_reply_escalation",
    state: "pending",
    escalation: {
      escalation_id: 7,
      user: "nikos",
      status: "acknowledged",
      summary: "Buffering on TV",
      reply: "Looking into it now",
    },
  };

  const escEl = await renderInLang(
    "el",
    React.createElement(ConfirmationCard, {
      confirmation: escConf,
      username: "admin",
      onConfirm: () => {},
      onCancel: () => {},
    }),
  );
  assert.match(escEl, /Σε εξέλιξη/);
  assert.doesNotMatch(escEl, />acknowledged</);

  const escEn = await renderInLang(
    "en",
    React.createElement(ConfirmationCard, {
      confirmation: escConf,
      username: "admin",
      onConfirm: () => {},
      onCancel: () => {},
    }),
  );
  assert.match(escEn, />Acknowledged</);
});

test("PlaybackWidget and AdminSessionsWidget localize state and structured reason_codes in EN and EL, with legacy fallback", async () => {
  const structuredPlayback = {
    kind: "playback",
    title: "Dune: Part Two",
    player: "Apple TV",
    state: "buffering",
    is_transcoding: true,
    source_resolution: "4k",
    stream_resolution: "1080p",
    transcode_speed: 0.7,
    severity: "problem",
    reasons: [
      "the stream is currently buffering",
      "subtitles are being burned into the picture, which forces a full video re-encode",
    ],
    reason_codes: [
      { code: "buffering" },
      { code: "subtitles_burned" },
      { code: "video_downscaled", source: "4k", target: "1080p" },
      { code: "audio_transcoding", codec: "TRUEHD", channels: 8 },
    ],
  };

  const elHtml = await renderInLang(
    "el",
    React.createElement(ChatWidgets, { widgets: [structuredPlayback] }),
  );
  assert.match(elHtml, /Φόρτωση/);
  assert.match(elHtml, /ενσωματώνονται στην εικόνα/);
  assert.match(elHtml, /4k σε 1080p/);
  assert.match(elHtml, /TRUEHD \(8 κανάλια\)/);
  assert.doesNotMatch(elHtml, /the stream is currently buffering/);
  assert.doesNotMatch(elHtml, /· buffering</);

  const enHtml = await renderInLang(
    "en",
    React.createElement(ChatWidgets, { widgets: [structuredPlayback] }),
  );
  assert.match(enHtml, /Buffering/);
  assert.match(enHtml, /Subtitles are being burned into the picture/);
  assert.match(enHtml, /downscaled from 4k to 1080p/);
  assert.match(enHtml, /TRUEHD audio track \(8 channels\)/);

  // Legacy payload without reason_codes falls back gracefully to reasons
  const legacyPlayback = { ...structuredPlayback, reason_codes: undefined };
  const legacyHtml = await renderInLang(
    "el",
    React.createElement(ChatWidgets, { widgets: [legacyPlayback] }),
  );
  assert.match(legacyHtml, /Φόρτωση/);
  assert.match(legacyHtml, /the stream is currently buffering/);

  // AdminSessionsWidget
  const adminSessions = {
    kind: "admin_sessions",
    sessions: [
      {
        session_key: "1",
        state: "paused",
        progress_percent: 45,
        player: "Plex Web",
        product: "Plex Web",
        platform: "Chrome",
        location: "wan",
        bandwidth_kbps: 8000,
        quality_profile: "Original",
        source_resolution: "4k",
        stream_resolution: "1080p",
        title: "Oppenheimer",
        user: "nikos",
        diagnosis: {
          decision: "transcode",
          is_transcoding: true,
          hardware_accelerated: true,
          throttled: false,
          transcode_speed: 0.65,
          severity: "problem",
          reasons: ["the server is transcoding at 0.65x, slower than real time, so playback will stall"],
          reason_codes: [{ code: "slow_transcode", speed: "0.65" }],
        },
      },
    ],
  };

  const adminEl = await renderInLang(
    "el",
    React.createElement(AdminChatWidget, { widget: adminSessions }),
  );
  assert.match(adminEl, /Παύση/);
  assert.match(adminEl, /0\.65x/);
  assert.match(adminEl, /πιο αργά από πραγματικό χρόνο/);
  assert.doesNotMatch(adminEl, /slower than real time/);
  assert.doesNotMatch(adminEl, /· paused ·/);
});

test("SubtitlesStatusWidget localizes summary_note_code in EN and EL and falls back for legacy payloads", async () => {
  const widget = {
    kind: "subtitles_status",
    title: "Severance",
    year: 2022,
    media_type: "show",
    poster: null,
    requestable_count: 0,
    available_count: 2,
    in_progress_count: 1,
    unavailable_count: 0,
    summary_note: "The translator has used up today's limit, so queued episodes are waiting.",
    summary_note_code: "throughput_quota_until",
    summary_note_params: { paused_until: "2026-12-16T14:00:00Z" },
  };

  const elHtml = await renderInLang("el", React.createElement(ChatWidgets, { widgets: [widget] }));
  assert.match(elHtml, /ημερήσιο όριο/);
  assert.match(elHtml, /ώρα Ελλάδας/);
  assert.doesNotMatch(elHtml, /translator has used up/);

  const enHtml = await renderInLang("en", React.createElement(ChatWidgets, { widgets: [widget] }));
  assert.match(enHtml, /today&#x27;s limit|today's limit/);
  assert.match(enHtml, /Greek time/);

  // Legacy payload without summary_note_code
  const legacyWidget = { ...widget, summary_note_code: undefined, summary_note_params: undefined };
  const legacyHtml = await renderInLang(
    "el",
    React.createElement(ChatWidgets, { widgets: [legacyWidget] }),
  );
  assert.match(legacyHtml, /translator has used up/);
});

test("WhatsNewWidget localizes partial_sources and missing title fallback in EN and EL, with legacy fallback", async () => {
  const widget = {
    kind: "whats_new",
    filter: "both",
    recently_added: [{ title: null, media_type: "movie", year: 2026 }],
    upcoming: [{ title: "", media_type: "show", year: 2026 }],
    partial: "Could not load movies calendar, series calendar.",
    partial_sources: ["radarr_calendar", "sonarr_calendar"],
  };

  const elHtml = await renderInLang("el", React.createElement(ChatWidgets, { widgets: [widget] }));
  assert.match(elHtml, /Δεν ήταν δυνατή η φόρτωση: ημερολόγιο ταινιών, ημερολόγιο σειρών\./);
  assert.match(elHtml, /Άγνωστος τίτλος/);
  assert.doesNotMatch(elHtml, /Could not load/);
  assert.doesNotMatch(elHtml, />Unknown</);

  const enHtml = await renderInLang("en", React.createElement(ChatWidgets, { widgets: [widget] }));
  assert.match(enHtml, /Could not load movies calendar, series calendar\./);
  assert.match(enHtml, /Unknown/);

  // Legacy payload without partial_sources
  const legacyWidget = { ...widget, partial_sources: undefined };
  const legacyHtml = await renderInLang(
    "el",
    React.createElement(ChatWidgets, { widgets: [legacyWidget] }),
  );
  assert.match(legacyHtml, /Could not load movies calendar, series calendar\./);
});

test("widgetI18n helper functions cover all enum values cleanly", async () => {
  await i18n.changeLanguage("el");
  const t = i18n.t.bind(i18n);
  assert.equal(localizePlaybackState("playing", t), "Αναπαραγωγή");
  assert.equal(localizePlaybackState("paused", t), "Παύση");
  assert.equal(localizePlaybackState("buffering", t), "Φόρτωση");
  assert.equal(localizePlaybackState("stopped", t), "Διακόπηκε");
  assert.equal(localizeEscalationStatus("open", t), "Ανοιχτή");
  assert.equal(localizeEscalationStatus("resolved", t), "Επιλύθηκε");
  assert.match(
    localizePlaybackReason({ code: "video_codec_unsupported", source: "HEVC", target: "H264" }, t) || "",
    /HEVC.*H264/,
  );
  assert.match(
    localizeSubtitleSummaryNote("unavailable_image_subtitles_only", null, null, t, "el") || "",
    /μορφή εικόνας/,
  );
  assert.equal(
    localizeWhatsNewPartial(["plex"], null, t),
    "Δεν ήταν δυνατή η φόρτωση: Plex.",
  );
});

test("DownloadsWidget renders tag-gray for idle 0% downloads, tag-orange for active, and tag-amber for stuck", async () => {
  const widget = {
    kind: "downloads",
    total_download_speed: "12.4 MB/s",
    items: [
      {
        title: "Idle Movie",
        progress_percent: 0,
        speed: "0 B/s",
        eta: "unknown",
        state: "queued",
        stuck: false,
      },
      {
        title: "Active Show",
        progress_percent: 42.6,
        speed: "12.4 MB/s",
        eta: "15m",
        state: "downloading",
        stuck: false,
      },
      {
        title: "Stuck Movie",
        progress_percent: 0,
        speed: "0 B/s",
        eta: "unknown",
        state: "stalled",
        stuck: true,
      },
    ],
  };

  const enHtml = await renderInLang("en", React.createElement(ChatWidgets, { widgets: [widget] }));
  assert.match(enHtml, /Idle Movie[\s\S]*?tag tag-wrap sm:shrink-0 tag-gray[^>]*>Queued</);
  assert.match(enHtml, /Active Show[\s\S]*?tag tag-wrap sm:shrink-0 tag-orange[^>]*>Downloading</);
  assert.match(enHtml, /15 min left/);
  assert.match(enHtml, />43%</);
  assert.match(enHtml, /Stuck Movie[\s\S]*?tag tag-wrap sm:shrink-0 tag-amber[^>]*>Stuck</);

  const elHtml = await renderInLang("el", React.createElement(ChatWidgets, { widgets: [widget] }));
  assert.match(elHtml, /Idle Movie[\s\S]*?tag tag-wrap sm:shrink-0 tag-gray[^>]*>Στην ουρά</);
  assert.match(elHtml, /Active Show[\s\S]*?tag tag-wrap sm:shrink-0 tag-orange[^>]*>Λήψη</);
  assert.match(elHtml, /15 λεπτά/);
  assert.match(elHtml, /Stuck Movie[\s\S]*?tag tag-wrap sm:shrink-0 tag-amber/);
});

test("ChatWidgets renders user widgets immediately while admin widgets use height-reserved fallback", async () => {
  const userWidget = {
    kind: "playback",
    title: "Arrival",
    player: "Apple TV",
    state: "playing",
    is_transcoding: false,
    severity: "ok",
    reasons: [],
  };
  const adminWidget = {
    kind: "admin_health",
    title: "Server health",
    services: { plex: { configured: true, reachable: true, maintenance: false } },
  };

  const html = await renderInLang(
    "en",
    React.createElement(ChatWidgets, { widgets: [userWidget, adminWidget] }),
  );
  assert.match(html, /Arrival/);
  assert.match(html, /role="status"/);
  assert.match(html, /min-h-\[128px\]/);
});

test("QuotaWatchlistWidget resolves on-server items to available and localizes raw or unknown status tokens in EN and EL", async () => {
  const widget = {
    kind: "quota_watchlist",
    limited: false,
    media_type_limited: null,
    movie_quota: null,
    show_quota: null,
    items: [
      {
        title: "Persisted On Server",
        year: 2024,
        media_type: "movie",
        rating_key: "rk-1",
        status: "watchlist",
        thumb: null,
        on_server: true,
        plex_url: null,
      },
      {
        title: "Synced Off Server",
        year: 2024,
        media_type: "show",
        rating_key: "rk-2",
        status: "synced",
        thumb: null,
        on_server: false,
        plex_url: null,
      },
      {
        title: "Future Token Item",
        year: 2025,
        media_type: "movie",
        rating_key: "rk-3",
        status: "unknown_future_token",
        thumb: null,
        on_server: false,
        plex_url: null,
      },
      {
        title: "Held On Server",
        year: 2024,
        media_type: "movie",
        rating_key: "rk-4",
        status: "quota_exceeded",
        thumb: null,
        on_server: true,
        plex_url: null,
      },
      {
        title: "Stuck On Server",
        year: 2024,
        media_type: "movie",
        rating_key: "rk-5",
        status: "stuck",
        thumb: null,
        on_server: true,
        plex_url: null,
      },
    ],
  };

  const enHtml = await renderInLang("en", React.createElement(ChatWidgets, { widgets: [widget] }));
  assert.match(enHtml, /Persisted On Server[\s\S]*?tag tag-wrap tag-green[^>]*>On Plex</);
  assert.match(enHtml, /Synced Off Server[\s\S]*?tag tag-wrap tag-gray[^>]*>In Watchlist</);
  assert.match(enHtml, /Future Token Item[\s\S]*?tag tag-wrap tag-gray[^>]*>In Watchlist</);
  assert.match(enHtml, /Held On Server[\s\S]*?tag tag-wrap tag-amber[^>]*>Limit reached</);
  assert.match(enHtml, /Stuck On Server[\s\S]*?tag tag-wrap tag-amber[^>]*>Stuck</);
  assert.doesNotMatch(enHtml, />watchlist<|>synced<|>unknown_future_token</);

  const elHtml = await renderInLang("el", React.createElement(ChatWidgets, { widgets: [widget] }));
  assert.match(elHtml, /Persisted On Server[\s\S]*?tag tag-wrap tag-green[^>]*>Στο Plex</);
  assert.match(elHtml, /Synced Off Server[\s\S]*?tag tag-wrap tag-gray[^>]*>Στο Watchlist</);
  assert.match(elHtml, /Future Token Item[\s\S]*?tag tag-wrap tag-gray[^>]*>Στο Watchlist</);
  assert.match(elHtml, /Held On Server[\s\S]*?tag tag-wrap tag-amber[^>]*>Όριο</);
  assert.match(elHtml, /Stuck On Server[\s\S]*?tag tag-wrap tag-amber[^>]*>Κόλλησε</);
  assert.doesNotMatch(elHtml, />watchlist<|>synced<|>unknown_future_token</);
});

test("QuotaWatchlistWidget renders tag-blue Importing badge in EN and EL with live status precedence over on_server", async () => {
  const widget = {
    kind: "quota_watchlist",
    limited: false,
    media_type_limited: null,
    movie_quota: null,
    show_quota: null,
    items: [
      {
        title: "Importing Movie",
        year: 2025,
        media_type: "movie",
        rating_key: "rk-imp-1",
        status: "importing",
        thumb: null,
        on_server: false,
        is_complete: false,
        plex_url: null,
      },
      {
        title: "Import Pending Show",
        year: 2025,
        media_type: "show",
        rating_key: "rk-imp-2",
        status: "importpending",
        thumb: null,
        on_server: false,
        is_complete: false,
        plex_url: null,
      },
      {
        title: "Partial Importing Show",
        year: 2024,
        media_type: "show",
        rating_key: "rk-imp-3",
        status: "importing",
        thumb: null,
        on_server: true,
        is_complete: false,
        plex_url: "https://plex.example/show/3",
        progress: 92,
      },
      {
        title: "Completed Movie",
        year: 2024,
        media_type: "movie",
        rating_key: "rk-comp-4",
        status: "available",
        thumb: null,
        on_server: true,
        is_complete: true,
        plex_url: "https://plex.example/movie/4",
      },
    ],
  };

  const enHtml = await renderInLang("en", React.createElement(ChatWidgets, { widgets: [widget] }));
  assert.match(enHtml, /Importing Movie[\s\S]*?tag tag-wrap tag-blue[^>]*>Importing</);
  assert.match(enHtml, /Importing Movie[\s\S]*?Importing into library…[\s\S]*?100%[\s\S]*?hub-progress-info/);
  assert.match(enHtml, /Import Pending Show[\s\S]*?tag tag-wrap tag-blue[^>]*>Importing</);
  assert.match(enHtml, /Partial Importing Show[\s\S]*?tag tag-wrap tag-blue[^>]*>Importing</);
  assert.match(enHtml, /Partial Importing Show[\s\S]*?Partial on Plex/);
  assert.match(enHtml, /Partial Importing Show[\s\S]*?Watch on Plex/);
  assert.match(enHtml, /Partial Importing Show[\s\S]*?100%/);
  assert.doesNotMatch(enHtml, />92%</);
  assert.match(enHtml, /Completed Movie[\s\S]*?tag tag-wrap tag-green[^>]*>On Plex</);
  assert.doesNotMatch(enHtml, /In Watchlist/);

  const elHtml = await renderInLang("el", React.createElement(ChatWidgets, { widgets: [widget] }));
  assert.match(elHtml, /Importing Movie[\s\S]*?tag tag-wrap tag-blue[^>]*>Εισαγωγή</);
  assert.match(elHtml, /Import Pending Show[\s\S]*?tag tag-wrap tag-blue[^>]*>Εισαγωγή</);
  assert.match(elHtml, /Partial Importing Show[\s\S]*?tag tag-wrap tag-blue[^>]*>Εισαγωγή</);
  assert.match(elHtml, /Partial Importing Show[\s\S]*?Μερικώς στο Plex/);
  assert.match(elHtml, /Completed Movie[\s\S]*?tag tag-wrap tag-green[^>]*>Στο Plex</);
  assert.doesNotMatch(elHtml, /Στο Watchlist/);
});

test("QuotaWatchlistWidget renders inline downloading progress, ETA/speed, stuck explanation, and owner escalation in EN and EL", async () => {
  const widget = {
    kind: "quota_watchlist",
    limited: true,
    media_type_limited: "show",
    movie_quota: null,
    show_quota: null,
    items: [
      {
        title: "Severance",
        year: 2022,
        media_type: "show",
        rating_key: "rk-sev",
        status: "downloading",
        thumb: null,
        on_server: true,
        is_complete: false,
        plex_url: "https://plex.example/show/sev",
        progress: 64.4,
        download_speed: "12.5 MB/s",
        eta: "8m",
      },
      {
        title: "Stuck Show",
        year: 2025,
        media_type: "show",
        rating_key: "rk-stuck",
        status: "stuck",
        thumb: null,
        on_server: true,
        is_complete: false,
        plex_url: null,
        progress: 18,
        stuck_reason: "no_disk_space",
        stuck_explanation: "Server disk is full.",
        needs_owner: true,
      },
    ],
  };

  const noopEscalate = () => {};
  const enHtml = await renderInLang(
    "en",
    React.createElement(ChatWidgets, { widgets: [widget], onEscalate: noopEscalate }),
  );
  assert.match(enHtml, /Severance[\s\S]*?tag tag-wrap tag-orange[^>]*>Downloading</);
  assert.match(enHtml, /Severance[\s\S]*?12\.5 MB\/s/);
  assert.match(enHtml, /Severance[\s\S]*?64%/);
  assert.match(enHtml, /Severance[\s\S]*?Watch on Plex/);
  assert.match(enHtml, /Stuck Show[\s\S]*?tag tag-wrap tag-amber[^>]*>Stuck</);
  assert.match(enHtml, /Stuck Show[\s\S]*?18%/);
  assert.match(enHtml, /Stuck Show[\s\S]*?Notify /);

  const elHtml = await renderInLang(
    "el",
    React.createElement(ChatWidgets, { widgets: [widget], onEscalate: noopEscalate }),
  );
  assert.match(elHtml, /Severance[\s\S]*?tag tag-wrap tag-orange[^>]*>Σε λήψη</);
  assert.match(elHtml, /Severance[\s\S]*?64%/);
  assert.match(elHtml, /Stuck Show[\s\S]*?tag tag-wrap tag-amber[^>]*>Κόλλησε</);
  assert.match(elHtml, /Stuck Show[\s\S]*?Ενημέρωσε τον /);
});

test("MediaStatusWidget and DownloadsWidget render tag-blue Importing badge without pulsing dot in EN and EL", async () => {
  const mediaWidget = {
    kind: "media_status",
    title: "Dune: Part Two",
    year: 2024,
    media_type: "movie",
    on_server: false,
    in_library: true,
    downloading: {
      status: "importing",
      progress_percent: 100,
      speed: "0 B/s",
      eta: null,
      stuck: false,
    },
  };
  const downloadsWidget = {
    kind: "downloads",
    items: [
      {
        title: "Dune: Part Two",
        progress_percent: 100,
        speed: "0 B/s",
        eta: null,
        state: "importing",
        stuck: false,
      },
    ],
  };

  const enMedia = await renderInLang("en", React.createElement(ChatWidgets, { widgets: [mediaWidget] }));
  assert.match(enMedia, /class="tag tag-blue">Importing<\/span>/);
  assert.ok(!enMedia.includes("dot-live"), "MediaStatusWidget must not show pulsing dot when importing");
  assert.ok(enMedia.includes("Importing into library…"));
  assert.ok(enMedia.includes("hub-progress-info"));

  const elMedia = await renderInLang("el", React.createElement(ChatWidgets, { widgets: [mediaWidget] }));
  assert.match(elMedia, /class="tag tag-blue">Εισαγωγή<\/span>/);
  assert.ok(elMedia.includes("Εισαγωγή στη βιβλιοθήκη…"));

  const enDownloads = await renderInLang("en", React.createElement(ChatWidgets, { widgets: [downloadsWidget] }));
  assert.match(enDownloads, /Dune: Part Two[\s\S]*?tag tag-wrap sm:shrink-0 tag-blue[^>]*>Importing</);
  assert.ok(enDownloads.includes("hub-progress-info"));

  const elDownloads = await renderInLang("el", React.createElement(ChatWidgets, { widgets: [downloadsWidget] }));
  assert.match(elDownloads, /Dune: Part Two[\s\S]*?tag tag-wrap sm:shrink-0 tag-blue[^>]*>Εισαγωγή</);
});

test("all five admin chat widgets localize titles live in EN and EL even with legacy widget.title", async () => {
  const cases = [
    {
      widget: {
        kind: "admin_sessions",
        title: "Ζωντανές προβολές",
        sessions: [],
      },
      enTitle: "Live server streams",
      elTitle: "Ενεργές προβολές διακομιστή",
      staleTitle: "Ζωντανές προβολές",
    },
    {
      widget: {
        kind: "admin_health",
        title: "Server health",
        services: { plex: { configured: true, reachable: true, maintenance: false } },
      },
      enTitle: "Server health",
      elTitle: "Υγεία διακομιστή",
      staleTitle: null,
    },
    {
      widget: {
        kind: "admin_approvals",
        title: "Pulsarr approvals",
        configured: true,
        items: [],
      },
      enTitle: "Pending approvals",
      elTitle: "Αιτήματα προς έγκριση",
      staleTitle: "Pulsarr approvals",
    },
    {
      widget: {
        kind: "admin_escalations",
        title: "Αναφορές χρηστών",
        items: [],
      },
      enTitle: "User escalations",
      elTitle: "Αναφορές χρηστών",
      staleTitle: null,
    },
    {
      widget: {
        kind: "admin_quotas",
        title: "Όρια αιτημάτων χρηστών",
        configured: true,
        users: [],
      },
      enTitle: "User request quotas",
      elTitle: "Όρια αιτημάτων χρηστών",
      staleTitle: null,
    },
  ];

  for (const { widget, enTitle, elTitle, staleTitle } of cases) {
    const enHtml = await renderInLang("en", React.createElement(AdminChatWidget, { widget }));
    assert.ok(enHtml.includes(`>${enTitle}</h2>`), `Expected EN title "${enTitle}" for ${widget.kind}`);
    if (staleTitle) {
      assert.ok(!enHtml.includes(`>${staleTitle}</h2>`), `Stale title "${staleTitle}" leaked in EN for ${widget.kind}`);
    }

    const elHtml = await renderInLang("el", React.createElement(AdminChatWidget, { widget }));
    assert.ok(elHtml.includes(`>${elTitle}</h2>`), `Expected EL title "${elTitle}" for ${widget.kind}`);
    if (staleTitle) {
      assert.ok(!elHtml.includes(`>${staleTitle}</h2>`), `Stale title "${staleTitle}" leaked in EL for ${widget.kind}`);
    }
  }
});

test("AdminApprovalsWidget distinguishes unconfigured Pulsarr from empty queue and legacy payloads", async () => {
  const unconfigured = {
    kind: "admin_approvals",
    configured: false,
    items: [],
  };
  const emptyConfigured = {
    kind: "admin_approvals",
    configured: true,
    items: [],
  };
  const legacyOmitted = {
    kind: "admin_approvals",
    items: [],
  };

  const enUnconfigured = await renderInLang(
    "en",
    React.createElement(AdminChatWidget, { widget: unconfigured }),
  );
  assert.match(enUnconfigured, /Pulsarr is not configured on this server\./);
  assert.doesNotMatch(enUnconfigured, /No pending approvals right now\./);

  const elUnconfigured = await renderInLang(
    "el",
    React.createElement(AdminChatWidget, { widget: unconfigured }),
  );
  assert.match(elUnconfigured, /Το Pulsarr δεν είναι ρυθμισμένο σε αυτόν τον διακομιστή\./);
  assert.doesNotMatch(elUnconfigured, /Δεν υπάρχουν αιτήματα προς έγκριση αυτή τη στιγμή\./);

  for (const widget of [emptyConfigured, legacyOmitted]) {
    const enEmpty = await renderInLang("en", React.createElement(AdminChatWidget, { widget }));
    assert.match(enEmpty, /No pending approvals right now\./);
    assert.doesNotMatch(enEmpty, /Pulsarr is not configured on this server\./);

    const elEmpty = await renderInLang("el", React.createElement(AdminChatWidget, { widget }));
    assert.match(elEmpty, /Δεν υπάρχουν αιτήματα προς έγκριση αυτή τη στιγμή\./);
    assert.doesNotMatch(elEmpty, /Το Pulsarr δεν είναι ρυθμισμένο σε αυτόν τον διακομιστή\./);
  }
});

test("AdminHealthWidget renders canonical qBittorrent and OmniSub brand names without CSS capitalize", async () => {
  const widget = {
    kind: "admin_health",
    services: {
      qbittorrent: { configured: true, reachable: true, maintenance: false },
      omnisub: { configured: true, reachable: false, maintenance: false },
      plex: { configured: true, reachable: true, maintenance: false },
      customsvc: { configured: true, reachable: true, maintenance: false },
    },
  };

  const enHtml = await renderInLang("en", React.createElement(AdminChatWidget, { widget }));
  assert.match(enHtml, /<span class="min-w-0 break-words">qBittorrent<\/span>/);
  assert.match(enHtml, /<span class="min-w-0 break-words">OmniSub<\/span>/);
  assert.match(enHtml, /<span class="min-w-0 break-words">Plex<\/span>/);
  assert.match(enHtml, /<span class="min-w-0 break-words">Customsvc<\/span>/);
  assert.doesNotMatch(enHtml, /class="capitalize"/);
  assert.doesNotMatch(enHtml, />qbittorrent<|>omnisub</);
});

test("Chat download widgets suppress residual ETA and speed on stuck rows and clamp importing progress to 100% in EN and EL", async () => {
  const mediaWidget = {
    kind: "media_status",
    title: "Dune: Part Two",
    year: 2024,
    media_type: "movie",
    poster: null,
    on_server: false,
    in_library: true,
    plex_url: null,
    resolution: null,
    downloading: {
      status: "stalled",
      progress_percent: 64,
      speed: "24 KB/s",
      eta: "12m",
      stuck: true,
      stuck_reason: "no_seeders",
      stuck_explanation: "No seeders available.",
    },
  };
  const watchlistWidget = {
    kind: "quota_watchlist",
    limited: false,
    media_type_limited: null,
    movie_quota: null,
    show_quota: null,
    items: [
      {
        title: "Dune: Part Two",
        year: 2024,
        media_type: "movie",
        rating_key: "rk-stuck-1",
        status: "stuck",
        thumb: null,
        on_server: false,
        progress: 64,
        download_speed: "24 KB/s",
        eta: "12m",
        stuck_reason: "no_seeders",
        stuck_explanation: "No seeders available.",
      },
      {
        title: "Zero Stuck Movie",
        year: 2025,
        media_type: "movie",
        rating_key: "rk-stuck-0",
        status: "stuck",
        thumb: null,
        on_server: false,
        progress: 0,
        download_speed: "12 KB/s",
        eta: "9m",
      },
    ],
  };
  const downloadsWidget = {
    kind: "downloads",
    total_download_speed: "14.2 MB/s",
    items: [
      {
        title: "Dune: Part Two",
        progress_percent: 64,
        speed: "24 KB/s",
        eta: "12m",
        state: "stalled",
        stuck: true,
        stuck_reason: "no_seeders",
      },
      {
        title: "Severance",
        progress_percent: 78,
        speed: "0 B/s",
        eta: null,
        state: "importing",
        stuck: false,
      },
    ],
  };

  for (const [lang, expectedStopped64, expectedStopped0, expectedImporting] of [
    ["en", "Stopped at 64%", "Stopped at 0%", "Importing into library…"],
    ["el", "Σταμάτησε στο 64%", "Σταμάτησε στο 0%", "Εισαγωγή στη βιβλιοθήκη…"],
  ]) {
    const mediaHtml = await renderInLang(lang, React.createElement(ChatWidgets, { widgets: [mediaWidget] }));
    assert.ok(mediaHtml.includes(expectedStopped64), `MediaStatusWidget (${lang}) should show stoppedAt`);
    assert.match(mediaHtml, /text-warning/);
    assert.match(mediaHtml, /hub-progress-warn/);
    assert.doesNotMatch(mediaHtml, /24 KB\/s|12 min|12 λεπτ/);

    const watchlistHtml = await renderInLang(
      lang,
      React.createElement(ChatWidgets, { widgets: [watchlistWidget] }),
    );
    assert.ok(watchlistHtml.includes(expectedStopped64), `QuotaWatchlistWidget (${lang}) should show stoppedAt 64%`);
    assert.ok(watchlistHtml.includes(expectedStopped0), `QuotaWatchlistWidget (${lang}) should show stoppedAt 0%`);
    assert.match(watchlistHtml, /text-warning/);
    assert.match(watchlistHtml, /hub-progress-warn/);
    assert.doesNotMatch(watchlistHtml, /24 KB\/s|12 KB\/s|12 min|12 λεπτ|9 min|9 λεπτ/);

    const downloadsHtml = await renderInLang(
      lang,
      React.createElement(ChatWidgets, { widgets: [downloadsWidget] }),
    );
    assert.ok(downloadsHtml.includes(expectedStopped64), `DownloadsWidget (${lang}) should show stoppedAt`);
    assert.match(downloadsHtml, /hub-progress-warn/);
    assert.doesNotMatch(downloadsHtml, /24 KB\/s|12 min|12 λεπτ/);
    assert.ok(downloadsHtml.includes(expectedImporting), `DownloadsWidget (${lang}) should show importing copy`);
    assert.match(downloadsHtml, /Severance[\s\S]*?100%[\s\S]*?hub-progress-info/);
    assert.doesNotMatch(downloadsHtml, />78%</);
  }
});
