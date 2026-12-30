import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createServer } from "vite";

const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const chatSrc = fs.readFileSync(path.join(frontendRoot, "src/pages/Chat.tsx"), "utf8");
const noticeCardsSrc = fs.readFileSync(
  path.join(frontendRoot, "src/components/ChatNoticeCards.tsx"),
  "utf8",
);
const i18nSrc = fs.readFileSync(path.join(frontendRoot, "src/i18n.ts"), "utf8");

if (!globalThis.window) globalThis.window = globalThis;
globalThis.window.addEventListener = globalThis.window.addEventListener ?? (() => {});
globalThis.window.removeEventListener = globalThis.window.removeEventListener ?? (() => {});
globalThis.window.matchMedia =
  globalThis.window.matchMedia ??
  (() => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
globalThis.document = globalThis.document ?? {
  hidden: false,
  visibilityState: "visible",
  documentElement: { lang: "en" },
  querySelector() {
    return null;
  },
  addEventListener() {},
  removeEventListener() {},
};

let viteServer;
let StatusCard;
let resolveStatusCardDownloadPromptKey;
let i18n;

test.before(async () => {
  viteServer = await createServer({
    root: frontendRoot,
    server: { middlewareMode: true },
    appType: "custom",
    logLevel: "error",
  });
  const [chatMod, i18nMod] = await Promise.all([
    viteServer.ssrLoadModule("/src/pages/Chat.tsx"),
    viteServer.ssrLoadModule("/src/i18n.ts"),
  ]);
  StatusCard = chatMod.StatusCard;
  resolveStatusCardDownloadPromptKey = chatMod.resolveStatusCardDownloadPromptKey;
  i18n = i18nMod.default;
});

test.after(async () => {
  await viteServer?.close();
});

function makeDownload(overrides = {}) {
  return {
    hash: "dl-1",
    name: "Dune.Part.Two.2024.2160p",
    title: "Dune: Part Two",
    clean_title: "Dune: Part Two",
    progress: 100,
    download_speed: 0,
    download_speed_human: "0 B/s",
    upload_speed: 0,
    upload_speed_human: "0 B/s",
    eta: null,
    eta_human: "",
    state: "importing",
    raw_state: "importing",
    size: 1000,
    size_human: "1 GB",
    stuck: false,
    ...overrides,
  };
}

async function renderStatusCard(lang, downloads) {
  await i18n.changeLanguage(lang);
  return renderToStaticMarkup(
    React.createElement(
      I18nextProvider,
      { i18n },
      React.createElement(StatusCard, {
        session: null,
        downloads,
        lang,
        onAsk: () => {},
      }),
    ),
  );
}

test("empty-conversation landing layout docks composer and quick prompts above --tabbar-space on mobile and centers on sm+", () => {
  assert.match(
    chatSrc,
    /ref=\{landingScrollRef\}[\s\S]*?min-h-0 flex-1 touch-pan-y overflow-y-auto[\s\S]*?sm:flex-none sm:overflow-visible/,
    "Top landing context region should scroll independently on mobile and flatten into the centered stack on sm+",
  );
  assert.match(
    chatSrc,
    /sm:mx-auto sm:min-h-full sm:w-full sm:max-w-3xl sm:flex-none sm:justify-center sm:gap-7/,
    "Tablet/desktop landing stack should remain vertically centered",
  );
  assert.match(
    chatSrc,
    /style=\{\{\s*paddingBottom:\s*"max\(var\(--tabbar-space\), 12px\)"\s*\}\}/,
    "Docked landing action region should reserve --tabbar-space with a 12px fallback for open keyboards",
  );
  assert.match(
    chatSrc,
    /ref=\{landingScrollRef\}[\s\S]*?<div className="mx-auto flex w-full max-w-3xl flex-col gap-2\.5 px-4 pb-9 pt-0\.5 sm:gap-7 sm:px-0 sm:pb-0 sm:pt-0">/,
    "Mobile landing scroll stack should apply tightened vertical rhythm and pb-9 (36px) bottom clearance above the -top-7 h-7 (28px) composer gradient fade while preserving sm:pb-0 on desktop",
  );
});

test("mobile quick-ask pills render in a single-row ScrollFadeStrip with touch-pan-x and desktop wrapping", () => {
  assert.match(
    chatSrc,
    /<ScrollFadeStrip\s+bleed="dock"\s+data-horizontal-scroll=""\s+className="chat-landing-chips"\s+scrollClassName="[^"]*touch-pan-x[^"]*sm:flex-wrap[^"]*sm:overflow-visible[^"]*"/,
    "Quick-ask pills should use ScrollFadeStrip with dock bleed, horizontal touch panning, and sm+ wrapping",
  );
  assert.match(
    chatSrc,
    /min-h-\[44px\] min-w-\[44px\] max-w-full shrink-0 items-center/,
    "Quick-ask pill buttons should keep shrink-0 and 44x44px minimum tap targets inside the horizontal strip",
  );
});

test("StatusCard stream row wraps action button full-width on narrow or scaled viewports and preserves inline sm+ layout", () => {
  assert.match(
    chatSrc,
    /flex flex-wrap items-center gap-x-3\.5 gap-y-2\.5 p-3\.5 sm:gap-y-3 sm:p-4/,
    "StatusCard stream row should wrap cleanly when space is constrained",
  );
  assert.match(
    chatSrc,
    /min-w-\[min\(100%,calc\(12\.5rem\*var\(--dt,1\)\)\)\] grow-\[999\] basis-0/,
    "StatusCard poster and title block should enforce a --dt-aware minimum width before wrapping the action button",
  );
  assert.match(
    chatSrc,
    /btn min-h-\[44px\] min-w-\[44px\] shrink-0 grow px-4 py-2 text-subhead sm:grow-0/,
    "StatusCard action button should grow full-width when wrapped on mobile while staying compact on sm+",
  );
});

test("mobile landing overflow scroll cue has accessible 44x44px target and bilingual labels", () => {
  assert.match(
    chatSrc,
    /data-landing-scroll-cue=""[\s\S]*?min-h-\[44px\] min-w-\[44px\]/,
    "Landing scroll cue button should preserve a 44x44px minimum touch target",
  );
  assert.match(
    chatSrc,
    /aria-label=\{t\("home\.scrollMore"\)\}/,
    "Landing scroll cue button should use localized home.scrollMore aria-label",
  );
  assert.match(i18nSrc, /scrollMore:\s*"Scroll down for more"/, "English home.scrollMore label must exist");
  assert.match(
    i18nSrc,
    /scrollMore:\s*"Κύλιση προς τα κάτω για περισσότερα"/,
    "Greek home.scrollMore label must exist",
  );
});

test("StatusCard removes mobile left indent on download row/divider and allows flex-wrap without truncating counts", () => {
  assert.doesNotMatch(
    chatSrc,
    /pl-\[66px\]/,
    "StatusCard download row should not apply 66px mobile left indent",
  );
  assert.doesNotMatch(
    chatSrc,
    /ml-\[66px\]/,
    "StatusCard divider should not apply 66px mobile left margin",
  );
  assert.match(
    chatSrc,
    /mx-4 h-px bg-sep sm:ml-\[68px\] sm:mr-0/,
    "StatusCard divider should span card inner width on mobile and restore sm:ml-[68px] on wider screens",
  );
  assert.match(
    chatSrc,
    /px-4 py-3 text-left sm:pr-5 \$\{session \? "sm:pl-\[68px\]" : "sm:pl-5"\}/,
    "StatusCard download button should use full px-4 on mobile and restore sm:pl-[68px] on wider screens",
  );
  assert.match(
    chatSrc,
    /flex w-full flex-wrap items-baseline justify-between gap-x-3 gap-y-0\.5 text-footnote/,
    "StatusCard download count and stuck status row should wrap cleanly",
  );
});

test("playback checkup card and quick-prompt chips preserve 44px minimum tap targets", () => {
  assert.match(
    noticeCardsSrc,
    /to=\{`\/guides\/\$\{checkup\.guide_id\}`\}[\s\S]{0,200}btn btn-tinted mt-2\.5 flex min-h-\[44px\] w-full/,
    "Playback checkup guide link should be full-width and at least 44px tall on mobile",
  );
  assert.match(
    chatSrc,
    /min-h-\[44px\] min-w-\[44px\][^"`]*whitespace-nowrap rounded-full/,
    "Quick-prompt chips should preserve 44x44px minimum tap targets",
  );
});

test("Greek landing composer placeholder is concise enough for single-line mobile rendering", () => {
  assert.match(
    i18nSrc,
    /placeholder:\s*"Ρώτα ό,τι θες…"/,
    "Greek home.placeholder should use concise single-line phrasing",
  );
});

test("landing cards and StatusCard use rounded-card without backdrop blur and semantic play badge tokens", () => {
  assert.match(
    chatSrc,
    /\{ownerReply && \(\s*<OwnerReplyNoticeCard[\s\S]{0,220}onDismiss=\{handleDismissOwnerReply\}/,
    "Chat.tsx desktop stack should render OwnerReplyNoticeCard",
  );
  assert.match(
    chatSrc,
    /\{checkup && \(\s*<PlaybackCheckupNoticeCard[\s\S]{0,220}onDismiss=\{handleDismissCheckup\}/,
    "Chat.tsx desktop stack should render PlaybackCheckupNoticeCard",
  );
  const desktopCardWrappers =
    noticeCardsSrc.match(/<div className="rounded-card bg-surface p-3\.5 sm:p-4">/g) ?? [];
  assert.equal(
    desktopCardWrappers.length,
    2,
    "Both OwnerReplyNoticeCard and PlaybackCheckupNoticeCard should use rounded-card bg-surface without backdrop blur or duplicate inset border",
  );
  assert.match(
    chatSrc,
    /return \(\s*<div className="overflow-hidden rounded-card bg-surface">/,
    "StatusCard should use rounded-card bg-surface without backdrop blur or duplicate inset border",
  );
  assert.doesNotMatch(
    chatSrc,
    /min-h-\[44px\] min-w-\[44px\] whitespace-nowrap rounded-full bg-surface-2[^"]*backdrop-blur-md/,
    "Quick-ask chips should not apply backdrop-blur-md",
  );
  assert.match(
    chatSrc,
    /bg-accent-grad-to opacity-60 blur-\[10px\]/,
    "StatusCard play badge glow should use bg-accent-grad-to",
  );
  assert.match(
    chatSrc,
    /bg-gradient-to-br from-surface-bubble to-surface-solid text-accent-grad-from/,
    "StatusCard play badge should use semantic surface and accent gradient tokens",
  );
});

test("landing card dismiss buttons provide active:scale-90 press feedback with transform transitions", () => {
  const dismissButtons =
    noticeCardsSrc.match(
      /aria-label=\{t\("home\.dismiss"\)\}\s+className="[^"]*"/g,
    ) ?? [];
  assert.equal(dismissButtons.length, 2, "Expected both ownerReply and checkup dismiss buttons");
  for (const btn of dismissButtons) {
    assert.match(btn, /\bh-11 w-11\b/, "Dismiss button must preserve 44x44px touch target");
    assert.match(
      btn,
      /transition-\[transform,background-color,color\]/,
      "Dismiss button must animate transform along with colors",
    );
    assert.match(btn, /\bactive:scale-90\b/, "Dismiss button must provide active:scale-90 press feedback");
  }
});

test("StatusCard renders importing copy with text-info and bg-info for importing and importpending items in EN and EL", async () => {
  for (const state of ["importing", "importpending"]) {
    const enHtml = await renderStatusCard("en", [makeDownload({ state, stuck: false, progress: 100 })]);
    assert.match(enHtml, /text-info[^>]*>Importing into library…<\/span>/);
    assert.match(enHtml, /\bbg-info\b/);
    assert.doesNotMatch(enHtml, /from-accent to-accent-glow/);
    assert.doesNotMatch(enHtml, />100%<\/span>/);

    const elHtml = await renderStatusCard("el", [makeDownload({ state, stuck: false, progress: 100 })]);
    assert.match(elHtml, /text-info[^>]*>Εισαγωγή στη βιβλιοθήκη…<\/span>/);
    assert.match(elHtml, /\bbg-info\b/);
    assert.doesNotMatch(elHtml, /from-accent to-accent-glow/);
  }
});

test("StatusCard preserves stuck-priority precedence over importing items and keeps downloading styling for active downloads", async () => {
  const mixedStuckFirst = await renderStatusCard("en", [
    makeDownload({ hash: "dl-stuck", state: "stalled", stuck: true, progress: 40 }),
    makeDownload({ hash: "dl-imp", state: "importing", stuck: false, progress: 100 }),
  ]);
  assert.match(mixedStuckFirst, /text-warning[^>]*>1 of these is stuck<\/span>/);
  assert.match(mixedStuckFirst, /bg-warning\/70/);
  assert.doesNotMatch(mixedStuckFirst, /\btext-info\b/);
  assert.doesNotMatch(mixedStuckFirst, /\bbg-info\b/);

  const mixedImportingFirst = await renderStatusCard("en", [
    makeDownload({ hash: "dl-imp", state: "importing", stuck: false, progress: 100 }),
    makeDownload({ hash: "dl-stuck", state: "stalled", stuck: true, progress: 40 }),
  ]);
  assert.match(mixedImportingFirst, /text-warning[^>]*>1 of these is stuck<\/span>/);
  assert.match(mixedImportingFirst, /bg-warning\/70/);
  assert.doesNotMatch(mixedImportingFirst, /\btext-info\b/);
  assert.doesNotMatch(mixedImportingFirst, /\bbg-info\b/);

  const activeDownloading = await renderStatusCard("en", [
    makeDownload({ hash: "dl-active", state: "downloading", stuck: false, progress: 62 }),
  ]);
  assert.match(activeDownloading, /text-label-2[^>]*>62%<\/span>/);
  assert.match(activeDownloading, /from-accent to-accent-glow/);
  assert.doesNotMatch(activeDownloading, /\btext-info\b/);
  assert.doesNotMatch(activeDownloading, /\bbg-info\b/);
});

test("resolveStatusCardDownloadPromptKey selects importing prompt only when all active items are importing and none are stuck", () => {
  assert.equal(
    resolveStatusCardDownloadPromptKey([makeDownload({ state: "importing", stuck: false })]),
    "chat.downloadsImportingPrompt",
  );
  assert.equal(
    resolveStatusCardDownloadPromptKey([
      makeDownload({ state: "importing", stuck: false }),
      makeDownload({ state: "importpending", stuck: false }),
    ]),
    "chat.downloadsImportingPrompt",
  );
  assert.equal(
    resolveStatusCardDownloadPromptKey([
      makeDownload({ state: "importing", stuck: false }),
      makeDownload({ state: "downloading", stuck: false }),
    ]),
    "chat.downloadsEtaPrompt",
  );
  assert.equal(
    resolveStatusCardDownloadPromptKey([
      makeDownload({ state: "importing", stuck: false }),
      makeDownload({ state: "stalled", stuck: true }),
    ]),
    "chat.downloadsStuckPrompt",
  );
  assert.equal(
    resolveStatusCardDownloadPromptKey([makeDownload({ state: "importing", stuck: true })]),
    "chat.downloadsStuckPrompt",
  );
});

test("StatusCard renders waitingToStart, 0% track width, and no orange glow for idle lead downloads in EN and EL before lazy helpers load", async () => {
  const idleDownload = makeDownload({
    hash: "dl-idle",
    state: "downloading",
    raw_state: "downloading",
    progress: 0,
    download_speed: 0,
    download_speed_human: "0 B/s",
    eta: null,
    eta_human: "",
    stuck: false,
  });

  const enHtml = await renderStatusCard("en", [idleDownload]);
  assert.match(enHtml, /text-label-2[^>]*>Waiting to start<\/span>/);
  assert.doesNotMatch(enHtml, />0%<\/span>/);
  assert.match(enHtml, /scaleX\(0\)/);
  assert.doesNotMatch(enHtml, /from-accent to-accent-glow/);
  assert.doesNotMatch(enHtml, /shadow-\[0_0_8px_rgb\(240_180_130\/0\.6\)\]/);

  const elHtml = await renderStatusCard("el", [idleDownload]);
  assert.match(elHtml, /text-label-2[^>]*>Αναμονή εκκίνησης<\/span>/);
  assert.doesNotMatch(elHtml, />0%<\/span>/);
  assert.match(elHtml, /scaleX\(0\)/);
  assert.doesNotMatch(elHtml, /from-accent to-accent-glow/);

  // Non-zero speed at 0% is active and keeps the 2% minimum glowing bar
  const activeZeroPct = await renderStatusCard("en", [
    makeDownload({
      hash: "dl-starting",
      state: "downloading",
      progress: 0,
      download_speed: 102400,
      download_speed_human: "100 KB/s",
      stuck: false,
    }),
  ]);
  assert.match(activeZeroPct, /from-accent to-accent-glow/);
  assert.match(activeZeroPct, /scaleX\(0\.02\)/);
});
