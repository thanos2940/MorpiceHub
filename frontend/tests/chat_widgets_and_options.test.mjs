import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { MemoryRouter } from "react-router-dom";
import { StaticRouter } from "react-router-dom/server.js";
import { createServer } from "vite";

if (!globalThis.document) {
  globalThis.document = { documentElement: { lang: "en" } };
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const chatPageSrc = fs.readFileSync(
  path.resolve(__dirname, "../src/pages/Chat.tsx"),
  "utf8",
);
const chatMediaStatusWidgetsSrc = fs.readFileSync(
  path.resolve(__dirname, "../src/components/chat/ChatMediaStatusWidgets.tsx"),
  "utf8",
);
const chatListWidgetsSrc = fs.readFileSync(
  path.resolve(__dirname, "../src/components/chat/ChatListWidgets.tsx"),
  "utf8",
);

// Load the TS sources through Vite so plain `node --test` can run this file.
const server = await createServer({
  server: { middlewareMode: true },
  appType: "custom",
  logLevel: "silent",
});
const {
  getActiveDownloadSpeed,
  humanEtaLabel,
  isGreekSubtitleTrack,
  isIdleDownloadSpeed,
  isIdleDownloadState,
  parseOptions,
  resolveDownloadPresentation,
  stripDiacritics,
} = await server.ssrLoadModule("./src/utils/media.ts");
const { default: i18n } = await server.ssrLoadModule("./src/i18n.ts");
const { ChatWidgets, preloadAllUserChatWidgets } = await server.ssrLoadModule("./src/components/ChatWidgets.tsx");
await preloadAllUserChatWidgets();
const { classifyOptionIntent, isOtherOption, matchesOwnerOption, resolveEscalationPrompt } =
  await server.ssrLoadModule("./src/utils/chatOptions.ts");
const {
  appendUniqueWidget,
  buildResolvedEscalationsMap,
  serializeWidgetCanonical,
} = await server.ssrLoadModule("./src/utils/chatEscalations.ts");
const {
  WIDGET_LIST_PREVIEW_LIMIT,
  mergeEscalationState,
  resolveQuotaWatchlistStatus,
  sliceWidgetItems,
} = await server.ssrLoadModule("./src/utils/chatWidgets.ts");
test.after(() => server.close());

async function renderWidgetsInLang(lang, props) {
  await i18n.changeLanguage(lang);
  return renderToStaticMarkup(
    React.createElement(
      I18nextProvider,
      { i18n },
      React.createElement(MemoryRouter, null, React.createElement(ChatWidgets, props)),
    ),
  );
}

test("stripDiacritics removes Greek tonos and preserves base letters", () => {
  assert.equal(stripDiacritics("Επιλογές"), "Επιλογες");
  assert.equal(stripDiacritics("Λύθηκε, ευχαριστώ!"), "Λυθηκε, ευχαριστω!");
  assert.equal(stripDiacritics("Δεν δούλεψε"), "Δεν δουλεψε");
});

test("parseOptions strips accented and unaccented Greek option blocks cleanly", () => {
  const unaccentedPlural = parseOptions("Δοκίμασε ξανά. [Επιλογες: Λυθηκε | Δεν δουλεψε]");
  assert.equal(unaccentedPlural.cleanContent, "Δοκίμασε ξανά.");
  assert.deepEqual(unaccentedPlural.options, ["Λυθηκε", "Δεν δουλεψε"]);

  const unaccentedSingular = parseOptions("Έτοιμο. [Επιλογη: Συνέχεια]");
  assert.equal(unaccentedSingular.cleanContent, "Έτοιμο.");
  assert.deepEqual(unaccentedSingular.options, ["Συνέχεια"]);

  const accented = parseOptions("ΟΚ. [Επιλογές: Ναι | Όχι]");
  assert.equal(accented.cleanContent, "ΟΚ.");
  assert.deepEqual(accented.options, ["Ναι", "Όχι"]);

  const partialStreaming = parseOptions("Περίμενε λίγο. [Επιλογες: Ενημέρωσε");
  assert.equal(partialStreaming.cleanContent, "Περίμενε λίγο.");
  assert.deepEqual(partialStreaming.options, []);

  const unrelatedBrackets = parseOptions("Δες [Info: 1080p] εδώ. [Options: Retry | Other]");
  assert.equal(unrelatedBrackets.cleanContent, "Δες [Info: 1080p] εδώ.");
  assert.deepEqual(unrelatedBrackets.options, ["Retry", "Other"]);
});

test("classifyOptionIntent handles unaccented Greek, English contractions, and combined labels", () => {
  // Unaccented Greek
  assert.equal(classifyOptionIntent("Λυθηκε", "Θάνος"), "solved");
  assert.equal(classifyOptionIntent("Ευχαριστω", "Θάνος"), "solved");
  assert.equal(classifyOptionIntent("Δεν δουλεψε", "Θάνος"), "failed");
  assert.equal(classifyOptionIntent("Αλλο", "Θάνος"), "other");
  assert.equal(classifyOptionIntent("Επικοινωνια με ιδιοκτητη", "Θάνος"), "escalate");
  assert.equal(classifyOptionIntent("Ενημερωσε τον Θανο", "Θάνος"), "escalate");

  // English contractions (straight & curly apostrophe)
  assert.equal(classifyOptionIntent("Didn't work", "Thanos"), "failed");
  assert.equal(classifyOptionIntent("Didn’t work", "Thanos"), "failed");
  assert.equal(classifyOptionIntent("Did not work", "Thanos"), "failed");

  // Combined label resolves to single mutually exclusive intent (escalate)
  assert.equal(classifyOptionIntent("Didn't work, contact owner", "Thanos"), "escalate");

  // Explicit intent overrides heuristics
  assert.equal(
    classifyOptionIntent({ label: "Didn't work", intent: "escalate", prompt: "Escalate now" }, "Thanos"),
    "escalate",
  );
  assert.equal(
    classifyOptionIntent({ label: "Something else", intent: "prompt" }, "Thanos"),
    "prompt",
  );

  // Helpers
  assert.equal(isOtherOption("Αλλο"), true);
  assert.equal(matchesOwnerOption("Ρωτα τον ιδιοκτητη", "Θάνος"), true);
});

test("resolveEscalationPrompt prefers option.prompt over lastUserContent and label", () => {
  assert.equal(
    resolveEscalationPrompt(
      {
        label: "Notify Thanos",
        prompt: "Notify Thanos about a playback issue with Dune.",
        intent: "escalate",
      },
      "why is it buffering?",
    ),
    "Notify Thanos about a playback issue with Dune.",
  );

  assert.equal(
    resolveEscalationPrompt(
      { label: "Notify Thanos", intent: "escalate" },
      "why is it buffering?",
    ),
    "why is it buffering?",
  );

  assert.equal(resolveEscalationPrompt("Contact owner", undefined), "Contact owner");
});

test("isGreekSubtitleTrack detects el, ell, gre codes and Greek language names accurately", () => {
  assert.equal(isGreekSubtitleTrack({ language: null, language_code: "ell" }), true);
  assert.equal(isGreekSubtitleTrack({ language: null, language_code: "el" }), true);
  assert.equal(isGreekSubtitleTrack({ language: null, language_code: "gre" }), true);
  assert.equal(isGreekSubtitleTrack({ language: null, language_code: " EL " }), true);
  assert.equal(isGreekSubtitleTrack({ language: "Greek", language_code: null }), true);
  assert.equal(isGreekSubtitleTrack({ language: "Ελληνικά", language_code: null }), true);
  assert.equal(isGreekSubtitleTrack({ language: "Ελληνικα", language_code: null }), true);

  // Non-Greek tracks must not false-positive
  assert.equal(isGreekSubtitleTrack({ language: "English", language_code: "eng" }), false);
  assert.equal(isGreekSubtitleTrack({ language: "Belarusian", language_code: "bel" }), false);
  assert.equal(isGreekSubtitleTrack({ language: null, language_code: null }), false);
});

test("buildResolvedEscalationsMap tracks only resolved admin_reply_escalation confirmations in chronological order", () => {
  const messages = [
    {
      confirmations: [
        {
          kind: "admin_reply_escalation",
          state: "pending",
          escalation: { escalation_id: 10, status: "resolved", reply: "Pending reply" },
        },
        {
          kind: "admin_reply_escalation",
          state: "cancelled",
          escalation: { escalation_id: 11, status: "resolved", reply: "Cancelled reply" },
        },
        {
          kind: "admin_review_pulsarr_approval",
          state: "resolved",
        },
        {
          kind: "admin_reply_escalation",
          state: "resolved",
          escalation: { escalation_id: 12, status: "acknowledged", reply: "Looking into it now." },
        },
      ],
    },
    {
      confirmations: [
        {
          kind: "admin_reply_escalation",
          state: "resolved",
          escalation: { escalation_id: 12, status: "resolved", reply: "Fixed and restarted." },
        },
        {
          kind: "admin_reply_escalation",
          state: "resolved",
          escalation: { escalation_id: 13, status: "acknowledged", reply: "Investigating." },
        },
      ],
    },
    {
      confirmations: [
        {
          kind: "admin_reply_escalation",
          state: "resolved",
          escalation: { escalation_id: 13, status: "resolved", reply: null },
        },
      ],
    },
  ];

  const resolved = buildResolvedEscalationsMap(messages);
  assert.equal(resolved.has("10"), false);
  assert.equal(resolved.has("11"), false);
  assert.deepEqual(resolved.get("12"), {
    status: "resolved",
    reply: "Fixed and restarted.",
  });
  assert.deepEqual(resolved.get("13"), {
    status: "resolved",
    reply: "Investigating.",
  });
});

test("mergeEscalationState overlays tracked status and reply over static widget item fields", () => {
  const resolved = buildResolvedEscalationsMap([
    {
      confirmations: [
        {
          kind: "admin_reply_escalation",
          state: "resolved",
          escalation: { escalation_id: 42, status: "acknowledged", reply: "Working on it." },
        },
        {
          kind: "admin_reply_escalation",
          state: "resolved",
          escalation: { escalation_id: 43, status: "Resolved", reply: "All set!" },
        },
        {
          kind: "admin_reply_escalation",
          state: "resolved",
          escalation: { escalation_id: 44, status: "resolved", reply: "" },
        },
      ],
    },
  ]);

  // Untracked open escalation keeps static state
  assert.deepEqual(
    mergeEscalationState({ id: 41, status: "open", admin_reply: null }, resolved),
    { status: "open", adminReply: null, isResolved: false },
  );

  // Tracked acknowledged escalation updates status and reply, remains actionable
  assert.deepEqual(
    mergeEscalationState({ id: 42, status: "open", admin_reply: null }, resolved),
    { status: "acknowledged", adminReply: "Working on it.", isResolved: false },
  );

  // Tracked resolved escalation marks isResolved true (case-insensitive) and overrides reply
  assert.deepEqual(
    mergeEscalationState({ id: 43, status: "acknowledged", admin_reply: "Old note" }, resolved),
    { status: "Resolved", adminReply: "All set!", isResolved: true },
  );

  // Empty tracked reply preserves existing static admin_reply
  assert.deepEqual(
    mergeEscalationState({ id: 44, status: "acknowledged", admin_reply: "Previous reply" }, resolved),
    { status: "resolved", adminReply: "Previous reply", isResolved: true },
  );

  // Undefined map falls back cleanly to static item state
  assert.deepEqual(
    mergeEscalationState({ id: 45, status: "resolved", admin_reply: "Done" }, undefined),
    { status: "resolved", adminReply: "Done", isResolved: true },
  );
});

test("sliceWidgetItems previews up to 8 items and expands all items when toggled", () => {
  assert.equal(WIDGET_LIST_PREVIEW_LIMIT, 8);

  const empty = sliceWidgetItems([], false);
  assert.deepEqual(empty, { visibleItems: [], hiddenCount: 0, hasOverflow: false });

  const exact = Array.from({ length: 8 }, (_, i) => i + 1);
  assert.deepEqual(sliceWidgetItems(exact, false), {
    visibleItems: exact,
    hiddenCount: 0,
    hasOverflow: false,
  });

  const twelve = Array.from({ length: 12 }, (_, i) => i + 1);
  assert.deepEqual(sliceWidgetItems(twelve, false), {
    visibleItems: [1, 2, 3, 4, 5, 6, 7, 8],
    hiddenCount: 4,
    hasOverflow: true,
  });
  assert.deepEqual(sliceWidgetItems(twelve, true), {
    visibleItems: twelve,
    hiddenCount: 0,
    hasOverflow: true,
  });

  const twentyFive = Array.from({ length: 25 }, (_, i) => i + 1);
  const collapsed = sliceWidgetItems(twentyFive, false);
  assert.equal(collapsed.visibleItems.length, 8);
  assert.equal(collapsed.hiddenCount, 17);
  assert.equal(collapsed.hasOverflow, true);

  const expanded = sliceWidgetItems(twentyFive, true);
  assert.equal(expanded.visibleItems.length, 25);
  assert.equal(expanded.hiddenCount, 0);
  assert.equal(expanded.hasOverflow, true);
});

test("humanEtaLabel parses unit suffixes and .NET TimeSpan strings in en and el locales", () => {
  // Unit-suffixed countdowns (qBittorrent)
  assert.equal(humanEtaLabel("45s", "en"), "almost done");
  assert.equal(humanEtaLabel("45s", "el"), "σχεδόν έτοιμο");
  assert.equal(humanEtaLabel("15m", "en"), "15 min");
  assert.equal(humanEtaLabel("15m", "el"), "15 λεπτά");
  assert.equal(humanEtaLabel("1h 10m", "en"), "about 1 hour");
  assert.equal(humanEtaLabel("1h 10m", "el"), "περίπου 1 ώρα");
  assert.equal(humanEtaLabel("2d 3h", "en"), "over a day");
  assert.equal(humanEtaLabel("2d 3h", "el"), "πάνω από μια μέρα");

  // HH:MM:SS TimeSpan values (Radarr / Sonarr)
  assert.equal(humanEtaLabel("00:00:45", "en"), "almost done");
  assert.equal(humanEtaLabel("00:00:45", "el"), "σχεδόν έτοιμο");
  assert.equal(humanEtaLabel("00:15:32", "en"), "16 min");
  assert.equal(humanEtaLabel("00:15:32", "el"), "16 λεπτά");
  assert.equal(humanEtaLabel("01:00:00", "en"), "about 1 hour");
  assert.equal(humanEtaLabel("01:00:00", "el"), "περίπου 1 ώρα");
  assert.equal(humanEtaLabel("03:15:00", "en"), "about 3 hours");
  assert.equal(humanEtaLabel("03:15:00", "el"), "περίπου 3 ώρες");

  // d.HH:MM:SS TimeSpan values
  assert.equal(humanEtaLabel("1.02:30:00", "en"), "over a day");
  assert.equal(humanEtaLabel("1.02:30:00", "el"), "πάνω από μια μέρα");
  assert.equal(humanEtaLabel("0.00:20:00", "en"), "20 min");
  assert.equal(humanEtaLabel("0.00:20:00", "el"), "20 λεπτά");

  // Trailing fractional seconds and surrounding whitespace
  assert.equal(humanEtaLabel("00:15:32.5000000", "en"), "16 min");
  assert.equal(humanEtaLabel("00:15:32.5000000", "el"), "16 λεπτά");
  assert.equal(humanEtaLabel("  1.02:30:00.1234567  ", "en"), "over a day");
  assert.equal(humanEtaLabel("  15m  ", "en"), "15 min");

  // Zero, negative, out-of-range, and invalid inputs
  assert.equal(humanEtaLabel(null, "en"), null);
  assert.equal(humanEtaLabel("", "en"), null);
  assert.equal(humanEtaLabel("   ", "en"), null);
  assert.equal(humanEtaLabel("unknown", "en"), null);
  assert.equal(humanEtaLabel("UNKNOWN", "el"), null);
  assert.equal(humanEtaLabel("00:00:00", "en"), null);
  assert.equal(humanEtaLabel("00:00:00.0000000", "el"), null);
  assert.equal(humanEtaLabel("-00:15:32", "en"), null);
  assert.equal(humanEtaLabel("-1.02:30:00", "el"), null);
  assert.equal(humanEtaLabel("00:60:00", "en"), null);
  assert.equal(humanEtaLabel("00:15:60", "en"), null);
  assert.equal(humanEtaLabel("00:ab:10", "en"), null);
  assert.equal(humanEtaLabel("00:15:32s", "en"), null);
  assert.equal(humanEtaLabel("not-an-eta", "en"), null);
});

test("isIdleDownloadSpeed treats zero, negative, empty, null, and invalid speeds as idle", () => {
  assert.equal(isIdleDownloadSpeed("0 B/s"), true);
  assert.equal(isIdleDownloadSpeed("0.0 KB/s"), true);
  assert.equal(isIdleDownloadSpeed("0.00 MB/s"), true);
  assert.equal(isIdleDownloadSpeed("  0 B/s  "), true);
  assert.equal(isIdleDownloadSpeed("-1.5 KB/s"), true);
  assert.equal(isIdleDownloadSpeed(0), true);
  assert.equal(isIdleDownloadSpeed(-10), true);
  assert.equal(isIdleDownloadSpeed(Number.NaN), true);
  assert.equal(isIdleDownloadSpeed(null), true);
  assert.equal(isIdleDownloadSpeed(undefined), true);
  assert.equal(isIdleDownloadSpeed(""), true);
  assert.equal(isIdleDownloadSpeed("   "), true);

  assert.equal(isIdleDownloadSpeed("1 B/s"), false);
  assert.equal(isIdleDownloadSpeed("0.5 MB/s"), false);
  assert.equal(isIdleDownloadSpeed("  12.4 MB/s  "), false);
  assert.equal(isIdleDownloadSpeed(512), false);
});

test("getActiveDownloadSpeed returns trimmed positive speeds and null for zero or missing values", () => {
  assert.equal(getActiveDownloadSpeed("0 B/s"), null);
  assert.equal(getActiveDownloadSpeed("0.0 KB/s"), null);
  assert.equal(getActiveDownloadSpeed("   "), null);
  assert.equal(getActiveDownloadSpeed(0), null);
  assert.equal(getActiveDownloadSpeed(null), null);
  assert.equal(getActiveDownloadSpeed(undefined), null);

  assert.equal(getActiveDownloadSpeed("4.2 MB/s"), "4.2 MB/s");
  assert.equal(getActiveDownloadSpeed("  850 KB/s  "), "850 KB/s");
});

test("isIdleDownloadState detects 0% non-stuck idle downloads without overriding stuck or mid-transfer states", () => {
  assert.equal(isIdleDownloadState({ progress: 0, speed: "0 B/s", stuck: false }), true);
  assert.equal(isIdleDownloadState({ progress: 0, speed: "0.0 KB/s" }), true);
  assert.equal(isIdleDownloadState({ progress: 0, speed: 0, stuck: false }), true);
  assert.equal(isIdleDownloadState({ progress: 0, speed: null, stuck: false }), true);

  // Stuck downloads at 0% must keep the stuck badge instead of switching to idle
  assert.equal(isIdleDownloadState({ progress: 0, speed: "0 B/s", stuck: true }), false);

  // Stalled mid-transfer downloads (progress > 0) are not idle
  assert.equal(isIdleDownloadState({ progress: 25, speed: "0 B/s", stuck: false }), false);

  // Actively transferring downloads are not idle even at 0%
  assert.equal(isIdleDownloadState({ progress: 0, speed: "1.2 MB/s", stuck: false }), false);
  assert.equal(isIdleDownloadState({ progress: 42, speed: "5.8 MB/s", stuck: false }), false);
});

test("appendUniqueWidget keeps distinct widgets sharing a title (playback, media_tracks, media_status)", () => {
  // Concurrent playback streams of the same title on different players
  const playbackTv = {
    kind: "playback",
    title: "Dune: Part Two",
    player: "Living Room Apple TV",
    state: "playing",
    is_transcoding: false,
    reasons: [],
    severity: "ok",
  };
  const playbackPhone = {
    kind: "playback",
    title: "Dune: Part Two",
    player: "iPhone 15",
    state: "playing",
    is_transcoding: true,
    reasons: ["Bandwidth limit"],
    severity: "degraded",
  };
  let widgets = appendUniqueWidget([], playbackTv);
  widgets = appendUniqueWidget(widgets, playbackPhone);
  assert.equal(widgets.length, 2);
  assert.equal(widgets[0].player, "Living Room Apple TV");
  assert.equal(widgets[1].player, "iPhone 15");

  // Multiple episodes of the same series sharing a title
  const tracksEp1 = {
    kind: "media_tracks",
    title: "Severance",
    media_type: "show",
    season: 1,
    episode: 1,
    audio: [{ language: "English", codec: "eac3" }],
    subtitles: [{ language: "Greek", language_code: "ell" }],
  };
  const tracksEp2 = {
    kind: "media_tracks",
    title: "Severance",
    media_type: "show",
    season: 1,
    episode: 2,
    audio: [{ language: "English", codec: "eac3" }],
    subtitles: [],
  };
  widgets = appendUniqueWidget([], tracksEp1);
  widgets = appendUniqueWidget(widgets, tracksEp2);
  assert.equal(widgets.length, 2);
  assert.equal(widgets[0].episode, 1);
  assert.equal(widgets[1].episode, 2);

  // Same-title media_status differentiated by year and media_type
  const statusMovie = {
    kind: "media_status",
    title: "Fargo",
    year: 1996,
    media_type: "movie",
    poster: null,
    on_server: true,
    in_library: true,
    plex_url: "https://plex.example/movie",
    resolution: "1080p",
  };
  const statusShow = {
    kind: "media_status",
    title: "Fargo",
    year: 2014,
    media_type: "show",
    poster: null,
    on_server: true,
    in_library: true,
    plex_url: "https://plex.example/show",
    resolution: "4K",
  };
  widgets = appendUniqueWidget([], statusMovie);
  widgets = appendUniqueWidget(widgets, statusShow);
  assert.equal(widgets.length, 2);
  assert.equal(widgets[0].year, 1996);
  assert.equal(widgets[1].year, 2014);
});

test("appendUniqueWidget keeps distinct titleless widgets of the same kind", () => {
  const titlelessTracksA = {
    kind: "media_tracks",
    season: 2,
    episode: 1,
    audio: [{ language: "English" }],
  };
  const titlelessTracksB = {
    kind: "media_tracks",
    season: 2,
    episode: 2,
    audio: [{ language: "English" }],
  };
  let widgets = appendUniqueWidget([], titlelessTracksA);
  widgets = appendUniqueWidget(widgets, titlelessTracksB);
  assert.equal(widgets.length, 2);

  const downloadsA = {
    kind: "downloads",
    total_download_speed: "4.0 MB/s",
    items: [{ title: "Movie A", progress_percent: 45, state: "downloading" }],
  };
  const downloadsB = {
    kind: "downloads",
    total_download_speed: "8.2 MB/s",
    items: [{ title: "Movie B", progress_percent: 80, state: "downloading" }],
  };
  widgets = appendUniqueWidget([], downloadsA);
  widgets = appendUniqueWidget(widgets, downloadsB);
  assert.equal(widgets.length, 2);
});

test("appendUniqueWidget suppresses exact duplicates across key orders and preserves array reference", () => {
  const first = {
    kind: "media_tracks",
    title: "Andor",
    season: 1,
    episode: 3,
    poster: undefined,
    audio: [{ codec: "eac3", language: "English" }],
    subtitles: [{ language_code: "ell", language: "Greek" }],
  };
  const reorderedDuplicate = {
    subtitles: [{ language: "Greek", language_code: "ell" }],
    audio: [{ language: "English", codec: "eac3" }],
    episode: 3,
    season: 1,
    title: "Andor",
    kind: "media_tracks",
  };

  assert.equal(
    serializeWidgetCanonical(first),
    serializeWidgetCanonical(reorderedDuplicate),
  );

  const initial = appendUniqueWidget([], first);
  const afterDup = appendUniqueWidget(initial, reorderedDuplicate);
  assert.equal(afterDup, initial);
  assert.equal(afterDup.length, 1);

  // Array order is semantically significant and must not be collapsed
  const differentArrayOrder = {
    kind: "downloads",
    items: [
      { title: "First", progress_percent: 10, state: "downloading" },
      { title: "Second", progress_percent: 20, state: "downloading" },
    ],
  };
  const swappedArrayOrder = {
    kind: "downloads",
    items: [
      { title: "Second", progress_percent: 20, state: "downloading" },
      { title: "First", progress_percent: 10, state: "downloading" },
    ],
  };
  assert.notEqual(
    serializeWidgetCanonical(differentArrayOrder),
    serializeWidgetCanonical(swappedArrayOrder),
  );
  const withFirstOrder = appendUniqueWidget([], differentArrayOrder);
  const withSwappedOrder = appendUniqueWidget(withFirstOrder, swappedArrayOrder);
  assert.equal(withSwappedOrder.length, 2);
});

test("MediaStatusWidget and DownloadsWidget wrap download ETA and speed metadata without truncating", () => {
  const mediaStatusStart = chatMediaStatusWidgetsSrc.indexOf("function MediaStatusWidget(");
  const downloadsStart = chatMediaStatusWidgetsSrc.indexOf("function DownloadsWidget(");
  assert.ok(mediaStatusStart !== -1 && downloadsStart > mediaStatusStart, "MediaStatusWidget block must exist");
  const mediaStatusSrc = chatMediaStatusWidgetsSrc.slice(mediaStatusStart, downloadsStart);

  assert.match(
    mediaStatusSrc,
    /<div className="flex items-baseline justify-between gap-3 text-footnote">\s*<span className="min-w-0 whitespace-normal break-words text-label-2">/,
    "MediaStatusWidget download metadata span should wrap instead of truncating",
  );
  assert.doesNotMatch(
    mediaStatusSrc,
    /min-w-0 truncate text-label-2/,
    "MediaStatusWidget must not truncate download metadata",
  );
  assert.match(
    mediaStatusSrc,
    /<span className=\{`shrink-0 font-semibold tabular-nums/,
    "MediaStatusWidget percentage readout should remain shrink-0",
  );

  assert.ok(downloadsStart !== -1, "DownloadsWidget block must exist");
  const downloadsSrc = chatMediaStatusWidgetsSrc.slice(downloadsStart);

  assert.match(
    downloadsSrc,
    /<div className="mt-1\.5 flex items-baseline justify-between gap-3 text-footnote">\s*<span className="min-w-0 whitespace-normal break-words text-label-2">/,
    "DownloadsWidget download metadata span should wrap instead of truncating",
  );
  assert.doesNotMatch(
    downloadsSrc,
    /min-w-0 truncate text-label-2/,
    "DownloadsWidget must not truncate download metadata",
  );
  assert.match(
    downloadsSrc,
    /<span className=\{`shrink-0 font-semibold tabular-nums/,
    "DownloadsWidget percentage readout should remain shrink-0",
  );
});

test("PlaybackWidget stacks status badge below title on mobile and wraps long badges in EN and EL", async () => {
  const playbackStart = chatListWidgetsSrc.indexOf("export function PlaybackWidget(");
  const playbackEnd = chatListWidgetsSrc.indexOf("export function WhatsNewWidget(");
  assert.ok(playbackStart !== -1 && playbackEnd > playbackStart, "PlaybackWidget block must exist");
  const playbackSrc = chatListWidgetsSrc.slice(playbackStart, playbackEnd);

  assert.match(
    playbackSrc,
    /<div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between sm:gap-3">/,
    "PlaybackWidget header should stack vertically on mobile and switch to row on sm+",
  );
  assert.match(
    playbackSrc,
    /<h2 className="line-clamp-2 break-words text-body font-semibold text-label"/,
    "PlaybackWidget title should clamp to 2 lines with break-words instead of single-line truncate",
  );
  assert.doesNotMatch(
    playbackSrc,
    /<h2[^>]*\btruncate\b/,
    "PlaybackWidget title must not use single-line truncate",
  );
  assert.match(
    playbackSrc,
    /<span className=\{`tag tag-wrap self-start sm:shrink-0 \$\{pillTone\}`\}>/,
    "PlaybackWidget status badge should use tag-wrap, self-start, and sm:shrink-0",
  );

  const transcodingWidget = {
    kind: "playback",
    title: "Dune: Part Two — SupercalifragilisticexpialidociousEdition",
    player: "Samsung Smart TV",
    state: "playing",
    is_transcoding: true,
    severity: "degraded",
    source_resolution: "4K",
    stream_resolution: "1080p",
    transcode_speed: 1.4,
    reasons: [],
  };

  const directPlayWidget = {
    kind: "playback",
    title: "Blade Runner 2049",
    player: "Apple TV 4K",
    state: "playing",
    is_transcoding: false,
    severity: "ok",
    source_resolution: "4K",
    stream_resolution: "4K",
    reasons: [],
  };

  for (const lang of ["en", "el"]) {
    const t = i18n.getFixedT(lang);

    const transcodingHtml = await renderWidgetsInLang(lang, { widgets: [transcodingWidget] });
    assert.match(
      transcodingHtml,
      /class="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between sm:gap-3"/,
    );
    assert.match(
      transcodingHtml,
      /<h2 class="line-clamp-2 break-words text-body font-semibold text-label" title="Dune: Part Two — SupercalifragilisticexpialidociousEdition">/,
    );
    assert.doesNotMatch(transcodingHtml, /<h2[^>]*\btruncate\b/);
    assert.match(
      transcodingHtml,
      /<p class="mt-0\.5 break-words text-footnote text-label-2">/,
    );
    assert.match(
      transcodingHtml,
      /<span class="tag tag-wrap self-start sm:shrink-0 tag-amber">/,
    );
    assert.ok(transcodingHtml.includes(t("chat.widgets.transcoding")));

    const directPlayHtml = await renderWidgetsInLang(lang, { widgets: [directPlayWidget] });
    assert.match(
      directPlayHtml,
      /<span class="tag tag-wrap self-start sm:shrink-0 tag-green">/,
    );
    assert.ok(directPlayHtml.includes(t("chat.widgets.directPlay")));
  }

  await i18n.changeLanguage("en");
});

test("resolveQuotaWatchlistStatus prioritizes held, stuck, importing, and downloading over on_server", () => {
  assert.deepEqual(
    resolveQuotaWatchlistStatus({ status: "downloading", on_server: true, is_complete: false }),
    {
      resolvedStatus: "downloading",
      statusTone: "tag-orange",
      isHeld: false,
      isStuck: false,
      isImporting: false,
      isDownloading: true,
      isPartialOnServer: true,
    },
  );

  assert.deepEqual(
    resolveQuotaWatchlistStatus({ status: "importpending", on_server: true, is_complete: false }),
    {
      resolvedStatus: "importing",
      statusTone: "tag-blue",
      isHeld: false,
      isStuck: false,
      isImporting: true,
      isDownloading: false,
      isPartialOnServer: true,
    },
  );

  assert.deepEqual(
    resolveQuotaWatchlistStatus({
      status: "queued",
      on_server: true,
      is_complete: false,
      stuck_reason: "no_seeders",
    }),
    {
      resolvedStatus: "stuck",
      statusTone: "tag-amber",
      isHeld: false,
      isStuck: true,
      isImporting: false,
      isDownloading: false,
      isPartialOnServer: true,
    },
  );

  assert.deepEqual(
    resolveQuotaWatchlistStatus({ status: "pending_approval", on_server: true, is_complete: true }),
    {
      resolvedStatus: "pending_approval",
      statusTone: "tag-amber",
      isHeld: true,
      isStuck: false,
      isImporting: false,
      isDownloading: false,
      isPartialOnServer: false,
    },
  );

  // Partial TV show queued on disk never flips to available
  assert.equal(
    resolveQuotaWatchlistStatus({ status: "queued", on_server: true, is_complete: false })
      .resolvedStatus,
    "queued",
  );

  // Fully complete item resolves to available
  assert.equal(
    resolveQuotaWatchlistStatus({ status: "watchlisted", on_server: true, is_complete: true })
      .resolvedStatus,
    "available",
  );

  // Backwards compatibility: older saved messages omitting is_complete still use on_server
  assert.equal(
    resolveQuotaWatchlistStatus({ status: "watchlisted", on_server: true }).resolvedStatus,
    "available",
  );
});

test("Chat.tsx computes canRequestMedia and forwards canRequest through MessageBubble to ChatWidgets", () => {
  assert.match(
    chatPageSrc,
    /const canRequestMedia = Boolean\(user && \(user\.role === "admin" \|\| user\.can_request\)\);/,
    "ChatPage must compute canRequestMedia matching backend admin-or-can_request rule",
  );
  assert.match(
    chatPageSrc,
    /<MessageBubble[\s\S]*?canRequest=\{canRequestMedia\}/,
    "ChatPage must pass canRequest={canRequestMedia} to MessageBubble",
  );
  assert.match(
    chatPageSrc,
    /export const MessageBubble = memo\(function MessageBubble\(\{[\s\S]*?canRequest = false,/,
    "MessageBubble must default canRequest to false (fail closed)",
  );
  assert.match(
    chatPageSrc,
    /<ChatWidgets[\s\S]*?canRequest=\{canRequest\}/,
    "MessageBubble must forward canRequest to ChatWidgets",
  );
});

test("MediaStatusWidget gates Request and Search again actions on canRequest while preserving read-only actions", async () => {
  const onActionPrompt = () => {};

  const requestableWidget = {
    kind: "media_status",
    title: "Arrival",
    year: 2016,
    media_type: "movie",
    poster: null,
    on_server: false,
    in_library: false,
    held_by_limit: false,
  };

  // Default (omitted canRequest) fails closed: no Request button and no empty action bar
  const omittedHtml = await renderWidgetsInLang("en", {
    widgets: [requestableWidget],
    onActionPrompt,
  });
  assert.doesNotMatch(omittedHtml, /Request — Arrival/);
  assert.doesNotMatch(omittedHtml, /border-t border-separator px-3\.5 py-2\.5/);

  // Explicit canRequest=false also hides Request button
  const deniedHtml = await renderWidgetsInLang("en", {
    widgets: [requestableWidget],
    onActionPrompt,
    canRequest: false,
  });
  assert.doesNotMatch(deniedHtml, /Request — Arrival/);
  assert.doesNotMatch(deniedHtml, /border-t border-separator px-3\.5 py-2\.5/);

  // canRequest=true shows Request button
  const allowedHtml = await renderWidgetsInLang("en", {
    widgets: [requestableWidget],
    onActionPrompt,
    canRequest: true,
  });
  assert.match(allowedHtml, /Request — Arrival/);

  const searchAgainWidget = {
    kind: "media_status",
    title: "Blade Runner 2049",
    year: 2017,
    media_type: "movie",
    poster: null,
    on_server: false,
    in_library: true,
    downloading: null,
  };

  const deniedSearchHtml = await renderWidgetsInLang("en", {
    widgets: [searchAgainWidget],
    onActionPrompt,
    canRequest: false,
  });
  assert.doesNotMatch(deniedSearchHtml, /Search again — Blade Runner 2049/);
  assert.doesNotMatch(deniedSearchHtml, /border-t border-separator px-3\.5 py-2\.5/);

  const allowedSearchHtml = await renderWidgetsInLang("en", {
    widgets: [searchAgainWidget],
    onActionPrompt,
    canRequest: true,
  });
  assert.match(allowedSearchHtml, /Search again — Blade Runner 2049/);

  // Watch on Plex and Check subtitles remain available when canRequest=false
  const onServerWidget = {
    kind: "media_status",
    title: "Interstellar",
    year: 2014,
    media_type: "movie",
    poster: null,
    on_server: true,
    in_library: true,
    plex_url: "https://plex.example/interstellar",
  };

  const onServerDeniedHtml = await renderWidgetsInLang("en", {
    widgets: [onServerWidget],
    onActionPrompt,
    canRequest: false,
  });
  assert.match(onServerDeniedHtml, /Watch on Plex/);
  assert.match(onServerDeniedHtml, /Check subtitles — Interstellar/);
});

test("WhatsNewWidget labels unacquired upcoming items as Monitored without a Request button in EN and EL", async () => {
  const widget = {
    kind: "whats_new",
    recently_added: [
      {
        title: "Anora",
        year: 2024,
        media_type: "movie",
        added_at: "2026-12-20T12:00:00Z",
      },
    ],
    upcoming: [
      {
        title: "Severance",
        media_type: "show",
        season: 2,
        episode: 5,
        episode_title: "Trojan's Horse",
        release_date: "2026-12-27",
        has_file: false,
      },
      {
        title: "Dune: Prophecy",
        media_type: "show",
        season: 1,
        episode: 6,
        release_date: "2026-12-22",
        has_file: true,
      },
    ],
  };

  const enHtml = await renderWidgetsInLang("en", {
    widgets: [widget],
    onActionPrompt: () => {},
    canRequest: true,
  });
  assert.match(enHtml, /class="tag tag-blue">Monitored<\/span>/);
  assert.match(enHtml, /class="tag tag-green">Ready<\/span>/);
  assert.match(enHtml, /aria-label="Check — Anora"/);
  assert.match(enHtml, /aria-label="Check — Dune: Prophecy"/);
  assert.doesNotMatch(enHtml, /aria-label="Request — Severance"/);
  assert.doesNotMatch(enHtml, /btn-filled/);

  const elHtml = await renderWidgetsInLang("el", {
    widgets: [widget],
    onActionPrompt: () => {},
    canRequest: true,
  });
  assert.match(elHtml, /class="tag tag-blue">Παρακολουθείται<\/span>/);
  assert.match(elHtml, /class="tag tag-green">Διαθέσιμο<\/span>/);
  assert.doesNotMatch(elHtml, /btn-filled/);
});

test("resolveDownloadPresentation enforces stuck > importing > idle > active priority and EN/EL idle copy", () => {
  const tEn = i18n.getFixedT("en");
  const tEl = i18n.getFixedT("el");

  // Idle downloading, empty, and unknown states use waitingToStart / waitingForDownload in EN and EL
  for (const state of ["downloading", "", "mystery_state", null]) {
    const en = resolveDownloadPresentation(
      { progress: 0, speed: "0 B/s", state, stuck: false },
      tEn,
    );
    assert.equal(en.phase, "idle");
    assert.equal(en.isIdle, true);
    assert.equal(en.badgeClass, "tag-gray");
    assert.equal(en.badgeLabel, tEn("requests.waitingToStart"));
    assert.equal(en.sublineFallback, tEn("requests.waitingForDownload"));
    assert.equal(en.progress, 0);
    assert.equal(en.hasActiveGlow, false);

    const el = resolveDownloadPresentation(
      { progress: 0, speed: 0, state, stuck: false },
      tEl,
    );
    assert.equal(el.phase, "idle");
    assert.equal(el.badgeClass, "tag-gray");
    assert.equal(el.badgeLabel, tEl("requests.waitingToStart"));
    assert.equal(el.sublineFallback, tEl("requests.waitingForDownload"));
    assert.equal(el.progress, 0);
    assert.equal(el.hasActiveGlow, false);
  }

  // Operator mode preserves explicit queued/paused labels while replacing idle downloading/empty/unknown
  const opQueued = resolveDownloadPresentation(
    { progress: 0, speed: "0 B/s", state: "queued", stuck: false },
    tEn,
    { preserveExplicitIdleState: true },
  );
  assert.equal(opQueued.phase, "idle");
  assert.equal(opQueued.badgeLabel, tEn("status.stateQueued"));
  assert.equal(opQueued.sublineFallback, tEn("status.stateQueued"));

  const opPausedEl = resolveDownloadPresentation(
    { progress: 0, speed: "0 B/s", state: "paused", stuck: false },
    tEl,
    { preserveExplicitIdleState: true },
  );
  assert.equal(opPausedEl.phase, "idle");
  assert.equal(opPausedEl.badgeLabel, tEl("status.statePaused"));
  assert.equal(opPausedEl.sublineFallback, tEl("status.statePaused"));

  const opIdleDownloading = resolveDownloadPresentation(
    { progress: 0, speed: "0 B/s", state: "downloading", stuck: false },
    tEn,
    { preserveExplicitIdleState: true },
  );
  assert.equal(opIdleDownloading.phase, "idle");
  assert.equal(opIdleDownloading.badgeLabel, tEn("requests.waitingToStart"));
  assert.equal(opIdleDownloading.sublineFallback, tEn("requests.waitingForDownload"));

  // Priority: stuck > importing > idle > active
  const stuckAtZero = resolveDownloadPresentation(
    { progress: 0, speed: "0 B/s", state: "importing", stuck: true },
    tEn,
  );
  assert.equal(stuckAtZero.phase, "stuck");
  assert.equal(stuckAtZero.badgeClass, "tag-amber");
  assert.equal(stuckAtZero.isIdle, false);
  assert.equal(stuckAtZero.hasActiveGlow, false);

  const importingAtZero = resolveDownloadPresentation(
    { progress: 0, speed: "0 B/s", state: "importPending", stuck: false },
    tEn,
  );
  assert.equal(importingAtZero.phase, "importing");
  assert.equal(importingAtZero.badgeClass, "tag-blue");
  assert.equal(importingAtZero.isIdle, false);
  assert.equal(importingAtZero.hasActiveGlow, false);

  const activeAtZeroWithSpeed = resolveDownloadPresentation(
    { progress: 0, speed: "2.4 MB/s", state: "downloading", stuck: false },
    tEn,
    { minActiveProgress: 2 },
  );
  assert.equal(activeAtZeroWithSpeed.phase, "active");
  assert.equal(activeAtZeroWithSpeed.badgeClass, "tag-orange");
  assert.equal(activeAtZeroWithSpeed.progress, 2);
  assert.equal(activeAtZeroWithSpeed.hasActiveGlow, true);
});

test("isIdleDownloadState and resolveDownloadPresentation treat hasLiveSpeed=false as active while preserving idle for hasLiveSpeed=true or omitted", () => {
  const tEn = i18n.getFixedT("en");

  // Unknown speed (Arr-only telemetry: hasLiveSpeed: false) must not be classified as idle
  assert.equal(
    isIdleDownloadState({ progress: 0, speed: null, hasLiveSpeed: false, stuck: false }),
    false,
  );
  assert.equal(
    isIdleDownloadState({ progress: 0, speed: "0 B/s", hasLiveSpeed: false, stuck: false }),
    false,
  );

  // Confirmed live zero speed (qBittorrent: hasLiveSpeed: true) or legacy omitted/null stays idle at 0%
  assert.equal(
    isIdleDownloadState({ progress: 0, speed: "0 B/s", hasLiveSpeed: true, stuck: false }),
    true,
  );
  assert.equal(
    isIdleDownloadState({ progress: 0, speed: null, hasLiveSpeed: null, stuck: false }),
    true,
  );
  assert.equal(
    isIdleDownloadState({ progress: 0, speed: "0 B/s", stuck: false }),
    true,
  );
  assert.equal(
    isIdleDownloadState({ progress: 0, speed: "3.2 MB/s", hasLiveSpeed: true, stuck: false }),
    false,
  );

  const arrOnlyAtZero = resolveDownloadPresentation(
    { progress: 0, speed: null, hasLiveSpeed: false, state: "downloading", stuck: false },
    tEn,
    { activeBadgeLabel: tEn("requests.status.downloading"), minActiveProgress: 2 },
  );
  assert.equal(arrOnlyAtZero.phase, "active");
  assert.equal(arrOnlyAtZero.isIdle, false);
  assert.equal(arrOnlyAtZero.isActive, true);
  assert.equal(arrOnlyAtZero.badgeClass, "tag-orange");
  assert.equal(arrOnlyAtZero.badgeLabel, tEn("requests.status.downloading"));
  assert.equal(arrOnlyAtZero.progress, 2);
  assert.equal(arrOnlyAtZero.hasActiveGlow, true);

  const liveZeroSpeed = resolveDownloadPresentation(
    { progress: 0, speed: "0 B/s", hasLiveSpeed: true, state: "downloading", stuck: false },
    tEn,
    { activeBadgeLabel: tEn("requests.status.downloading"), minActiveProgress: 2 },
  );
  assert.equal(liveZeroSpeed.phase, "idle");
  assert.equal(liveZeroSpeed.isIdle, true);
  assert.equal(liveZeroSpeed.isActive, false);
  assert.equal(liveZeroSpeed.badgeClass, "tag-gray");
  assert.equal(liveZeroSpeed.badgeLabel, tEn("requests.waitingToStart"));
  assert.equal(liveZeroSpeed.progress, 0);
  assert.equal(liveZeroSpeed.hasActiveGlow, false);
});

test("DownloadsWidget and MediaStatusWidget render unified idle copy and 0% bar in EN and EL", async () => {
  const renderWidgets = async (lang, widgets) => {
    await i18n.changeLanguage(lang);
    return renderToStaticMarkup(
      React.createElement(
        StaticRouter,
        { location: "/" },
        React.createElement(
          I18nextProvider,
          { i18n },
          React.createElement(ChatWidgets, { widgets }),
        ),
      ),
    );
  };

  const downloadsWidget = {
    kind: "downloads",
    total_download_speed: "0 B/s",
    items: [
      {
        title: "Dune: Part Two",
        progress_percent: 0,
        speed: "0 B/s",
        eta: null,
        state: "downloading",
        stuck: false,
      },
    ],
  };

  const mediaStatusWidget = {
    kind: "media_status",
    title: "Dune: Part Two",
    year: 2024,
    media_type: "movie",
    poster: null,
    on_server: false,
    in_library: true,
    downloading: {
      progress_percent: 0,
      speed: "0 B/s",
      eta: null,
      status: "downloading",
      stuck: false,
    },
  };

  for (const lang of ["en", "el"]) {
    const t = i18n.getFixedT(lang);
    const downloadsHtml = await renderWidgets(lang, [downloadsWidget]);
    assert.match(downloadsHtml, /tag tag-wrap sm:shrink-0 tag-gray/);
    assert.ok(downloadsHtml.includes(t("requests.waitingToStart")));
    assert.ok(downloadsHtml.includes(t("requests.waitingForDownload")));
    assert.ok(!downloadsHtml.includes(`>${t("status.stateDownloading")}<`));
    assert.match(downloadsHtml, /aria-valuenow="0"/);

    const mediaHtml = await renderWidgets(lang, [mediaStatusWidget]);
    assert.match(mediaHtml, /tag tag-gray/);
    assert.ok(mediaHtml.includes(t("requests.waitingToStart")));
    assert.ok(mediaHtml.includes(t("requests.waitingForDownload")));
    assert.match(mediaHtml, /aria-valuenow="0"/);
  }
  await i18n.changeLanguage("en");
});

test("QuotaWatchlistWidget routes idle 0%, null-progress importing, and stuck rows through shared download presentation in EN and EL", async () => {
  const renderWidgets = async (lang, widgets) => {
    await i18n.changeLanguage(lang);
    return renderToStaticMarkup(
      React.createElement(
        StaticRouter,
        { location: "/" },
        React.createElement(
          I18nextProvider,
          { i18n },
          React.createElement(ChatWidgets, { widgets }),
        ),
      ),
    );
  };

  const watchlistWidget = {
    kind: "quota_watchlist",
    limited: false,
    media_type_limited: null,
    movie_quota: null,
    show_quota: null,
    items: [
      {
        title: "Idle Zero Speed Show",
        year: 2022,
        media_type: "show",
        rating_key: "rk-idle-1",
        status: "downloading",
        thumb: null,
        on_server: false,
        progress: 0,
        download_speed: "0 B/s",
        eta: null,
      },
      {
        title: "Idle Null Speed Movie",
        year: 2024,
        media_type: "movie",
        rating_key: "rk-idle-2",
        status: "downloading",
        thumb: null,
        on_server: false,
        progress: 0,
        download_speed: null,
        eta: null,
      },
      {
        title: "Null Progress Importing Show",
        year: 2022,
        media_type: "show",
        rating_key: "rk-imp-null",
        status: "importing",
        thumb: null,
        on_server: false,
        progress: null,
        download_speed: null,
        eta: null,
      },
      {
        title: "Stuck With Residual Telemetry",
        year: 2024,
        media_type: "movie",
        rating_key: "rk-stuck-res",
        status: "stuck",
        thumb: null,
        on_server: false,
        progress: 64,
        download_speed: "24 KB/s",
        eta: "12m",
        stuck_reason: "no_seeders",
      },
    ],
  };

  for (const lang of ["en", "el"]) {
    const t = i18n.getFixedT(lang);
    const html = await renderWidgets(lang, [watchlistWidget]);

    assert.match(
      html,
      new RegExp(`Idle Zero Speed Show[\\s\\S]*?tag tag-wrap tag-gray[^>]*>${t("requests.waitingToStart")}<`),
    );
    assert.match(
      html,
      new RegExp(`Idle Null Speed Movie[\\s\\S]*?tag tag-wrap tag-gray[^>]*>${t("requests.waitingToStart")}<`),
    );
    assert.ok(html.includes(t("requests.waitingForDownload")));
    assert.match(html, /Idle Zero Speed Show[\s\S]*?aria-valuenow="0"/);
    assert.match(html, /Idle Null Speed Movie[\s\S]*?aria-valuenow="0"/);

    assert.match(
      html,
      new RegExp(`Null Progress Importing Show[\\s\\S]*?tag tag-wrap tag-blue[^>]*>${t("status.stateImporting")}<`),
    );
    assert.ok(html.includes(t("requests.importingToLibrary")));
    assert.match(html, /Null Progress Importing Show[\s\S]*?100%[\s\S]*?aria-valuenow="100"[\s\S]*?hub-progress-info/);

    assert.match(
      html,
      new RegExp(`Stuck With Residual Telemetry[\\s\\S]*?tag tag-wrap tag-amber[^>]*>${t("chat.widgets.stuckLabel")}<`),
    );
    assert.ok(html.includes(t("requests.stoppedAt", { progress: 64 })));
    assert.match(html, /Stuck With Residual Telemetry[\s\S]*?aria-valuenow="64"[\s\S]*?hub-progress-warn/);
    assert.doesNotMatch(html, /24 KB\/s|12 min|12 λεπτ/);
  }
  await i18n.changeLanguage("en");
});
