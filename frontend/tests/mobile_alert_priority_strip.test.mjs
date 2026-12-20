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

const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const server = await createServer({
  server: { middlewareMode: true },
  appType: "custom",
  logLevel: "silent",
});

if (!globalThis.window) {
  globalThis.window = globalThis;
}
if (!globalThis.window.addEventListener) {
  globalThis.window.addEventListener = () => {};
}
if (!globalThis.window.removeEventListener) {
  globalThis.window.removeEventListener = () => {};
}
if (!globalThis.window.matchMedia) {
  globalThis.window.matchMedia = () => ({
    matches: false,
    media: "",
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  });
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
const { MobileRequestsAlertStrip } = await server.ssrLoadModule("./src/pages/Requests.tsx");
const { MobileChatNoticeSlot } = await server.ssrLoadModule("./src/pages/Chat.tsx");

test.after(() => server.close());

const sampleQuota = {
  any_exceeded: true,
  movie: {
    used: 3,
    limit: 5,
    exceeded: false,
    watchlist_usage: 4,
    watchlist_cap: 10,
    watchlist_cap_exceeded: false,
    reset_date: "2026-12-22T00:00:00Z",
  },
  show: {
    used: 3,
    limit: 3,
    exceeded: true,
    watchlist_usage: 4,
    watchlist_cap: 10,
    watchlist_cap_exceeded: false,
    reset_date: "2026-12-22T00:00:00Z",
  },
};

const sampleOwnerReply = {
  id: 42,
  summary: "Dune: Part Two stuck",
  status: "replied",
  admin_reply: "Restarted the download — should finish in 10 minutes.",
  replied_at: "2026-12-17T10:00:00Z",
  created_at: "2026-12-17T09:00:00Z",
};

const sampleCheckup = {
  kind: "quality_downscale",
  device: "Living Room TV",
  count: 4,
  from_res: "4K",
  to_res: "720p",
  guide_id: "remote-quality",
};

async function renderEl(element, lang = "en") {
  await i18n.changeLanguage(lang);
  return renderToStaticMarkup(
    React.createElement(
      I18nextProvider,
      { i18n },
      React.createElement(MemoryRouter, null, element),
    ),
  );
}

test("MobileRequestsAlertStrip prioritizes stuck download over quota and exposes accessible disclosure in EN and EL", async () => {
  for (const lang of ["en", "el"]) {
    const html = await renderEl(
      React.createElement(MobileRequestsAlertStrip, {
        quota: sampleQuota,
        showQuota: true,
        stuckCount: 1,
        stuckSummary: "Stopped items: Dune: Part Two",
        showStuck: true,
        lang,
      }),
      lang,
    );

    assert.match(html, /class="[^"]*\bsm:hidden\b/, "Mobile alert strip must only show below sm");
    assert.ok(
      html.includes(i18n.getFixedT(lang)("status.stuck.bannerTitle", { count: 1 })),
      `Expected stuck banner title as lead in ${lang}`,
    );
    assert.ok(
      html.includes(i18n.getFixedT(lang)("status.stuck.badge")),
      `Expected compact stuck status badge in ${lang}`,
    );
    assert.match(html, /aria-expanded="false"/, "Collapsed strip disclosure button must expose aria-expanded=false");
    assert.match(html, /min-h-\[44px\]/, "Controls must meet 44px minimum height");
    assert.ok(
      html.includes("+1"),
      `Expected secondary notice count in disclosure row for ${lang}`,
    );
  }
});

test("MobileRequestsAlertStrip expanded state reveals full movie and series quota progress bars", async () => {
  const html = await renderEl(
    React.createElement(MobileRequestsAlertStrip, {
      quota: sampleQuota,
      showQuota: true,
      stuckCount: 1,
      stuckSummary: "Stopped items: Dune: Part Two",
      showStuck: true,
      lang: "en",
      initialExpanded: true,
    }),
    "en",
  );

  assert.match(html, /aria-expanded="true"/, "Expanded strip disclosure button must expose aria-expanded=true");
  assert.ok(html.includes('aria-label="Movies: 3/5"'), "Expanded panel must include movie quota progress bar");
  assert.ok(html.includes('aria-label="Series: 3/3"'), "Expanded panel must include series quota progress bar");
  assert.ok(html.includes(i18n.getFixedT("en")("requests.quotaBannerBody")), "Expanded panel must include quota body copy");
});

test("MobileRequestsAlertStrip renders compact quota-only strip when no downloads are stuck", async () => {
  const html = await renderEl(
    React.createElement(MobileRequestsAlertStrip, {
      quota: sampleQuota,
      showQuota: true,
      stuckCount: 0,
      stuckSummary: "",
      showStuck: false,
      lang: "en",
    }),
    "en",
  );

  assert.ok(html.includes("Request limit reached"), "Quota-only strip should lead with quota title");
  assert.ok(html.includes("Movies 3/5 · Series 3/3"), "Quota-only strip should show compact counts");
  assert.match(html, /aria-expanded="false"/, "Quota-only strip should be collapsible");
});

test("MobileChatNoticeSlot prioritizes ownerReply over checkup and promotes checkup when ownerReply is dismissed", async () => {
  for (const lang of ["en", "el"]) {
    const bothHtml = await renderEl(
      React.createElement(MobileChatNoticeSlot, {
        ownerReply: sampleOwnerReply,
        checkup: sampleCheckup,
        ownerName: "Thanos",
        onDismissReply: () => {},
        onDismissCheckup: () => {},
      }),
      lang,
    );

    const tLang = i18n.getFixedT(lang);
    const expectedVisibleLabel = tLang("home.mobileNotice.nextNotice", {
      title: tLang("home.checkup.badge"),
    });
    const expectedAriaLabel = tLang("home.mobileNotice.switchNoticeAria", {
      label: expectedVisibleLabel,
    });

    assert.match(bothHtml, /class="[^"]*\bsm:hidden\b/, "MobileChatNoticeSlot must only show below sm");
    assert.ok(
      bothHtml.includes(sampleOwnerReply.admin_reply),
      `Expected ownerReply content first in ${lang}`,
    );
    assert.ok(
      bothHtml.includes(expectedVisibleLabel),
      `Expected secondary checkup switcher label in ${lang}`,
    );
    assert.doesNotMatch(
      bothHtml,
      /\baria-expanded=/,
      `Switcher must not expose aria-expanded in ${lang}`,
    );
    const panelIdMatch = bothHtml.match(/<div id="([^"]+)" class="p-3\.5">/);
    assert.ok(panelIdMatch, `Expected notice panel id in ${lang}`);
    assert.ok(
      bothHtml.includes(`aria-controls="${panelIdMatch[1]}"`),
      `Switcher must retain aria-controls referencing the notice panel in ${lang}`,
    );
    assert.ok(
      bothHtml.includes(`aria-label="${expectedAriaLabel}"`),
      `Switcher must expose localized action aria-label in ${lang}`,
    );
    assert.ok(
      expectedAriaLabel.includes(expectedVisibleLabel),
      `Switcher aria-label must include visible label text (WCAG 2.5.3) in ${lang}`,
    );
    assert.match(
      bothHtml,
      /<div role="status" aria-live="polite" aria-atomic="true" class="sr-only"><\/div>/,
      `Expected empty polite sr-only status live region on initial render in ${lang}`,
    );
    assert.match(bothHtml, /h-11 w-11/, "Dismiss button must be at least 44x44px");

    const checkupFirstHtml = await renderEl(
      React.createElement(MobileChatNoticeSlot, {
        ownerReply: sampleOwnerReply,
        checkup: sampleCheckup,
        ownerName: "Thanos",
        onDismissReply: () => {},
        onDismissCheckup: () => {},
        initialNotice: "checkup",
      }),
      lang,
    );
    const expectedOwnerVisibleLabel = tLang("home.mobileNotice.nextNotice", {
      title: tLang("home.ownerReplyTitle", { owner: "Thanos" }),
    });
    const expectedOwnerAriaLabel = tLang("home.mobileNotice.switchNoticeAria", {
      label: expectedOwnerVisibleLabel,
    });
    assert.doesNotMatch(
      checkupFirstHtml,
      /\baria-expanded=/,
      `Switcher must not expose aria-expanded when checkup is active in ${lang}`,
    );
    assert.ok(
      checkupFirstHtml.includes(`aria-label="${expectedOwnerAriaLabel}"`),
      `Switcher must expose localized ownerReply switch aria-label when checkup is active in ${lang}`,
    );
    assert.ok(
      expectedOwnerAriaLabel.includes(expectedOwnerVisibleLabel),
      `Owner reply switcher aria-label must include visible label text (WCAG 2.5.3) in ${lang}`,
    );
  }

  // When ownerReply is null (dismissed), checkup is immediately promoted.
  const promotedHtml = await renderEl(
    React.createElement(MobileChatNoticeSlot, {
      ownerReply: null,
      checkup: sampleCheckup,
      ownerName: "Thanos",
      onDismissReply: () => {},
      onDismissCheckup: () => {},
    }),
    "en",
  );

  assert.ok(promotedHtml.includes("Living Room TV"), "Dismissing ownerReply must immediately promote checkup");
  assert.ok(promotedHtml.includes('href="/guides/remote-quality"'), "Promoted checkup must include guide CTA");
  assert.ok(!promotedHtml.includes("+1 notice"), "Single remaining notice should not render switcher row");
});

test("Desktop sm+ expanded alert layouts remain preserved in Requests.tsx and Chat.tsx", () => {
  const requestsSrc = fs.readFileSync(path.join(frontendRoot, "src/pages/Requests.tsx"), "utf8");
  const chatSrc = fs.readFileSync(path.join(frontendRoot, "src/pages/Chat.tsx"), "utf8");

  assert.match(
    requestsSrc,
    /<div className="hidden sm:block">\s*<QuotaMeterBanner quota=\{quota\} lang=\{lang\} \/>\s*<\/div>/,
    "Requests.tsx must preserve desktop QuotaMeterBanner on sm+",
  );
  assert.match(
    requestsSrc,
    /<div className="hidden sm:block">\s*<StuckBanner count=\{stuckRequests\.length\} summary=\{stuckSummary\} \/>\s*<\/div>/,
    "Requests.tsx must preserve desktop StuckBanner on sm+",
  );
  assert.match(
    chatSrc,
    /<div className="hidden sm:flex sm:flex-col sm:gap-3">/,
    "Chat.tsx must preserve desktop stacked ownerReply + checkup cards on sm+",
  );
});
