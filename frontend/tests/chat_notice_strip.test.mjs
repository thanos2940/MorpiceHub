import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createServer } from "vite";

if (!globalThis.document) {
  globalThis.document = { documentElement: { lang: "en" } };
}

const server = await createServer({
  server: { middlewareMode: true, hmr: false, ws: false },
  optimizeDeps: { noDiscovery: true },
  appType: "custom",
  logLevel: "silent",
});
const i18n = (await server.ssrLoadModule("./src/i18n.ts")).default;
const { MobileChatNoticeSlot, buildChatNotices } = await server.ssrLoadModule(
  "./src/components/MobileChatNoticeSlot.tsx",
);
const { ChatComposer } = await server.ssrLoadModule("./src/pages/Chat.tsx");
const { DownloadsWidget } = await server.ssrLoadModule(
  "./src/components/chat/ChatMediaStatusWidgets.tsx",
);
const { AdminHealthWidget } = await server.ssrLoadModule(
  "./src/components/chat/AdminStatusWidgets.tsx",
);
const { PlaybackHistoryWidget } = await server.ssrLoadModule(
  "./src/components/chat/ChatListWidgets.tsx",
);
test.after(() => server.close());

const read = (rel) =>
  fs.readFileSync(new URL(`../src/${rel}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const chatSrc = read("pages/Chat.tsx");
const slotSrc = read("components/MobileChatNoticeSlot.tsx");

async function render(lang, element) {
  await i18n.changeLanguage(lang);
  return renderToStaticMarkup(React.createElement(I18nextProvider, { i18n }, element));
}

const quiet = {
  streamMaintenance: false,
  ownerReply: null,
  ownerName: "Thanos",
  attentionCount: 0,
  session: null,
  downloads: [],
  checkup: null,
  showInstall: false,
};
const session = (overrides = {}) => ({
  title: "Severance",
  state: "playing",
  diagnosis: { is_transcoding: true, transcode_speed: 0.7 },
  ...overrides,
});
const download = (overrides = {}) => ({
  name: "Dune.2024",
  title: "Dune: Part Two",
  clean_title: "Dune: Part Two",
  progress: 42,
  download_speed: 1000,
  download_speed_human: "1 KB/s",
  state: "downloading",
  stuck: false,
  ...overrides,
});
const everything = {
  streamMaintenance: true,
  ownerReply: { id: 1, summary: "Stuck", admin_reply: "Fixed it.", status: "replied" },
  ownerName: "Thanos",
  attentionCount: 3,
  session: session(),
  downloads: [download()],
  checkup: { kind: "quality_downscale", device: "Living Room TV", count: 4, guide_id: "remote" },
  showInstall: true,
};
const slot = (props) =>
  React.createElement(MobileChatNoticeSlot, {
    renderStatusCard: () => null,
    onDismissReply() {},
    onDismissCheckup() {},
    onDismissInstall() {},
    ...quiet,
    ...props,
  });

test("notices rank outage/escalation, then waiting on the user, download, checkup, install", () => {
  const t = i18n.getFixedT("en");
  assert.deepEqual(
    buildChatNotices(everything, t).map((n) => n.id),
    ["service", "ownerReply", "attention", "playback", "download", "checkup", "install"],
  );
  assert.deepEqual(
    buildChatNotices({ ...everything, downloads: [download({ stuck: true })] }, t).map((n) => n.id),
    ["service", "ownerReply", "attention", "playback", "stuck", "checkup", "install"],
    "a stuck download needs the user, so it outranks a moving one",
  );
});

test("healthy playback and an idle landing raise no notice", async () => {
  const healthy = session({ diagnosis: { is_transcoding: false, transcode_speed: null } });
  assert.deepEqual(buildChatNotices({ ...quiet, session: healthy }, i18n.getFixedT("en")), []);
  const html = await render("en", slot({ session: healthy }));
  assert.doesNotMatch(html, /<section|<button/, "the row must be omitted, not left empty");
});

test("download notices only show a percentage and bar for real progress", () => {
  const t = i18n.getFixedT("en");
  const one = (overrides) =>
    buildChatNotices({ ...quiet, downloads: [download(overrides)] }, t)[0];
  assert.deepEqual(one({}), {
    id: "download",
    title: "Dune: Part Two",
    detail: "42%",
    progress: 42,
  });
  for (const state of [
    { state: "importing", progress: 100 },
    { progress: 0, download_speed: 0, download_speed_human: "0 B/s" },
  ]) {
    assert.equal(one(state).detail, undefined);
    assert.equal(one(state).progress, undefined);
  }
  assert.equal(one({ stuck: true }).title, "Stuck: Dune: Part Two");
});

test("the strip is one 48px row with a +N pill only when more is waiting, in EN and EL", async () => {
  for (const lang of ["en", "el"]) {
    const full = await render(lang, slot(everything));
    const t = i18n.getFixedT(lang);
    assert.equal((full.match(/<section/g) ?? []).length, 1);
    assert.match(full, /<section[^>]*min-h-\[48px\][^>]*sm:hidden/);
    assert.ok(full.includes(t("home.mobileNotice.serviceDown")));
    assert.ok(!full.includes(t("home.checkup.badge")), "only the top notice may show");
    assert.match(full, />\+6<\/span>/);
    assert.ok(full.includes(`aria-label="${t("home.mobileNotice.moreAria", { count: 6 })}"`));
    assert.equal((full.match(/aria-haspopup="dialog"/g) ?? []).length, 2);

    const single = await render(lang, slot({ downloads: [download()] }));
    assert.doesNotMatch(single, />\+\d/);
    assert.match(single, /role="progressbar"[^>]*aria-valuenow="42"/);
  }
});

test("the strip hides while the composer has focus and recovers if the blur never comes", async () => {
  const html = await render("el", slot({ ...everything, hidden: true }));
  assert.doesNotMatch(html, /<section|<button/);
  assert.match(chatSrc, /hidden=\{landingComposerFocused\}/);
  assert.match(chatSrc, /onFocusChange=\{setLandingComposerFocused\}/);
  assert.match(chatSrc, /landingComposerFocused \? "hidden sm:block" : ""/);
  assert.match(
    chatSrc,
    /if \(!active \|\| !isHomeVisible\) setLandingComposerFocused\(false\);\n\s*\}, \[active, isHomeVisible\]\)/,
  );
});

test("the overflow sheet is lazy, lists every notice, and never outlives the route", () => {
  assert.match(slotSrc, /const Sheet = retryableLazy\(\(\) => import\("\.\/Sheet"\)/);
  assert.match(slotSrc, /\{active && hasOpenedSheet && \(/);
  assert.match(slotSrc, /\{active && hasOpenedInstall && \(/);
  assert.match(slotSrc, /notices\.map\(\(notice\) => \(\s*<li key=\{notice\.id\}>\{renderCard\(notice\)\}/);
  assert.match(slotSrc, /if \(!active \|\| isEmpty\) setSheetOpen\(false\);/);
  assert.match(chatSrc, /<MobileChatNoticeSlot\s+active=\{active\}/);
  assert.match(chatSrc, /pageRef\.current\.inert = !active/);
  assert.match(chatSrc, /ref=\{pageRef\}\s+aria-hidden=\{active \? undefined : true\}/);
});

test("quick asks stay on one scrolling row on phones that never starts a tab swipe", () => {
  const strip = chatSrc.match(
    /<ScrollFadeStrip\s+bleed="dock"\s+data-horizontal-scroll=""\s+className="(chat-landing-chips)"\s+scrollClassName="([^"]+)"\s+data-no-tab-swipe=""\s*>\s*\{quickAsks\.map/,
  );
  assert.ok(strip, "chip strip must use ScrollFadeStrip and opt out of tab swipes");
  const classes = strip[2].split(" ");
  for (const cls of ["flex-nowrap", "sm:flex-wrap"]) {
    assert.ok(classes.includes(cls), `chip strip must include ${cls}`);
  }
  assert.ok(!classes.includes("flex-wrap"));
  assert.match(read("components/ScrollFadeStrip.tsx"), /\boverflow-x-auto\b/);
  assert.match(chatSrc, /min-w-\[44px\] max-w-full shrink-0 items-center/);
});

test("reselecting Assistant scrolls both landing containers through the scroll helper", () => {
  const start = chatSrc.indexOf('useTabReselect("/"');
  const handler = chatSrc.slice(start, chatSrc.indexOf("\n  });", start));
  assert.match(handler, /scrollElementTo\(scrollRef\.current, \{ top: 0 \}\);/);
  assert.match(handler, /scrollElementTo\(landingScrollRef\.current, \{ top: 0 \}\);/);
  assert.doesNotMatch(handler, /behavior/);
});

test("the hidden file input is out of the focus order and attaching is gated offline", () => {
  const input = chatSrc.match(/<input\s+ref=\{fileInputRef\}[\s\S]*?onChange/)[0];
  assert.match(input, /tabIndex=\{-1\}/);
  assert.match(input, /aria-hidden="true"/);
  assert.match(input, /disabled=\{offline \|\| busy\}/);
  const guard = String.raw`if \(offlineRef\.current\) \{\s*notifyOfflineAction\(\);\s*return;\s*\}`;
  assert.match(chatSrc, new RegExp(String.raw`handleAttachImageClick = useCallback\(\(\) => \{\s*${guard}`));
  assert.match(
    chatSrc,
    new RegExp(String.raw`async \(file: File\) => \{\s*(?://[^\n]*\s*)?${guard}`),
    "pasted and picked files share the offline guard",
  );
});

test("the offline composer explains itself and the landing no longer claims to be ready", async () => {
  for (const lang of ["en", "el"]) {
    const composer = (offline, hasPendingImage) =>
      render(
        lang,
        React.createElement(ChatComposer, {
          variant: "landing",
          offline,
          hasPendingImage,
          onAttachImageClick() {},
          onPaste() {},
          onSubmit() {},
          lang,
        }),
      );
    const escape = (text) => text.replace(/'/g, "&#x27;");
    const t = i18n.getFixedT(lang);
    const empty = await composer(true, false);
    assert.ok(empty.includes(escape(t("chat.offlineComposerHint"))));
    const hintId = empty.match(/<p id="([^"]+)"/)[1];
    assert.ok(empty.includes(`aria-describedby="${hintId}"`));
    assert.ok((await composer(true, true)).includes(escape(t("chat.offlineDraftKept"))));
    const online = await composer(false, true);
    assert.ok(!online.includes(escape(t("chat.offlineDraftKept"))));
    assert.doesNotMatch(online, /aria-describedby/);
  }
  assert.match(
    chatSrc,
    /\) : offline \? \([\s\S]{0,260}t\("common\.offlineBanner"\)[\s\S]{0,260}t\("home\.readyToHelp"/,
  );
});

test("Greek widget rows stack below sm so badges and sizes never squeeze the title", async () => {
  const longTitle = "Ο Άρχοντας των Δαχτυλιδιών: Η Επιστροφή του Βασιλιά";
  const stacked = /class="flex flex-col items-start gap-1\.5 sm:flex-row[^"]*"><p class="([^"]*)"/;
  const downloads = await render(
    "el",
    React.createElement(DownloadsWidget, {
      widget: { kind: "downloads", items: [{ title: longTitle, progress_percent: 10, state: "downloading" }] },
      disabled: false,
    }),
  );
  const history = await render(
    "el",
    React.createElement(PlaybackHistoryWidget, {
      widget: { kind: "playback_history", items: [{ title: longTitle, is_transcoding: true }] },
      disabled: false,
    }),
  );
  for (const html of [downloads, history]) {
    const title = html.match(stacked);
    assert.ok(title, "title and badge must stack on phones");
    assert.match(title[1], /line-clamp-2 break-words/);
    assert.doesNotMatch(title[1], /truncate/);
  }

  const path = "/mnt/storage/media/very-long-volume-name/movies";
  const health = await render(
    "el",
    React.createElement(AdminHealthWidget, {
      widget: {
        kind: "admin_health",
        services: { qbittorrent: { configured: false, reachable: false } },
        disks: [{ path, total_gb: 1000, used_gb: 500, free_gb: 500, low: false }],
      },
    }),
  );
  assert.match(health, /<div class="flex flex-col gap-0\.5 text-footnote sm:flex-row[^"]*"><span class="[^"]*overflow-wrap:anywhere/);
  assert.ok(health.includes(`>${path}</span>`));
  assert.match(health, /<li class="min-w-0 max-w-full"><span class="tag tag-wrap flex-wrap/);
});
