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

const defaultAppConfig = {
  app_name: "MorpiceHub",
  owner_name: "Thanos",
  default_locale: "el",
};
globalThis.__TEST_APP_CONFIG__ = { ...defaultAppConfig };

const server = await createServer({
  server: { middlewareMode: true },
  appType: "custom",
  logLevel: "silent",
  plugins: [
    {
      name: "test-app-config-override",
      enforce: "pre",
      load(id) {
        if (id.endsWith("/src/appConfig.ts")) {
          return "export function useAppConfig() { return globalThis.__TEST_APP_CONFIG__; }";
        }
      },
    },
  ],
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
const { MobileRequestsAlertStrip } = await server.ssrLoadModule("./src/pages/requests/QuotaAlerts.tsx");
const { MobileChatNoticeSlot } = await server.ssrLoadModule("./src/pages/Chat.tsx");
const {
  OwnerReplyNoticeCard,
  PlaybackCheckupNoticeCard,
  buildCheckupTranslationParams,
} = await server.ssrLoadModule("./src/components/ChatNoticeCards.tsx");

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

async function renderEl(element, lang = "en", configOverrides = {}) {
  globalThis.__TEST_APP_CONFIG__ = { ...defaultAppConfig, ...configOverrides };
  await i18n.changeLanguage(lang);
  return renderToStaticMarkup(
    React.createElement(
      I18nextProvider,
      { i18n },
      React.createElement(MemoryRouter, null, element),
    ),
  );
}

test("MobileRequestsAlertStrip prioritizes stuck download over quota and exposes accessible two-line unwrapped disclosure in EN and EL", async () => {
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

    const t = i18n.getFixedT(lang);
    const quotaTitle = t("requests.quotaBannerTitle");
    const expectedDisclosureTitle = t("requests.mobileAlert.secondaryNotice", {
      count: 1,
      summary: quotaTitle,
    });
    const expectedCompactCounts = t("requests.mobileAlert.quotaCompactPair", {
      mUsed: 3,
      mLimit: 5,
      sUsed: 3,
      sLimit: 3,
    });

    assert.match(html, /class="[^"]*\bsm:hidden\b/, "Mobile alert strip must only show below sm");
    assert.ok(
      html.includes(t("status.stuck.bannerTitle", { count: 1 })),
      `Expected stuck banner title as lead in ${lang}`,
    );
    assert.ok(
      html.includes(t("status.stuck.badge")),
      `Expected compact stuck status badge in ${lang}`,
    );
    assert.match(html, /aria-expanded="false"/, "Collapsed strip disclosure button must expose aria-expanded=false");
    assert.match(html, /min-h-\[44px\]/, "Controls must meet 44px minimum height");
    assert.match(html, /\bline-clamp-2\b/, `Collapsed stuck blurb must use line-clamp-2 in ${lang}`);
    assert.doesNotMatch(html, /\bline-clamp-1\b/, `Collapsed stuck blurb must not use line-clamp-1 in ${lang}`);
    assert.doesNotMatch(
      html,
      /\btruncate\b/,
      `Stuck-plus-quota disclosure row must not truncate quota summary in ${lang}`,
    );
    assert.ok(
      html.includes(expectedDisclosureTitle),
      `Expected unwrapped secondaryNotice title in ${lang}`,
    );
    assert.ok(
      !html.includes(`${quotaTitle} (${expectedCompactCounts})`),
      `Disclosure label must not concatenate quotaTitle and quotaCompact into one parenthesized string in ${lang}`,
    );
    assert.match(
      html,
      new RegExp(`tabular-nums[^>]*>${expectedCompactCounts.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}<`),
      `Expected quotaCompact on its own tabular-nums line in ${lang}`,
    );
  }
});

test("MobileRequestsAlertStrip expanded state reveals full movie and series quota progress bars without repeating quotaTitle", async () => {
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
  assert.doesNotMatch(html, /\bline-clamp-/, "Expanded stuck blurb must not be line-clamped");
  assert.ok(html.includes('aria-label="Movies: 3/5"'), "Expanded panel must include movie quota progress bar");
  assert.ok(html.includes('aria-label="Series: 3/3"'), "Expanded panel must include series quota progress bar");
  assert.ok(html.includes(i18n.getFixedT("en")("requests.quotaBannerBody")), "Expanded panel must include quota body copy");
  const titleOccurrences = html.split(i18n.getFixedT("en")("requests.quotaBannerTitle")).length - 1;
  assert.equal(titleOccurrences, 1, "QuotaMeterDetails must use hideTitle so quotaTitle is not repeated inside expanded panel");
});

test("MobileRequestsAlertStrip offers only the in-app report and an unclamped blurb when there is no quota", async () => {
  const stuckOnlyHtml = await renderEl(
    React.createElement(MobileRequestsAlertStrip, {
      quota: null,
      showQuota: false,
      stuckCount: 1,
      stuckSummary: "Stopped items: Dune: Part Two",
      showStuck: true,
      lang: "en",
      initialExpanded: false,
    }),
    "en",
  );

  assert.doesNotMatch(stuckOnlyHtml, /aria-expanded=/, "No disclosure row should render without a quota");
  assert.doesNotMatch(stuckOnlyHtml, /<a\b/, "The report button is the only way to reach the owner");
  assert.doesNotMatch(stuckOnlyHtml, /\bline-clamp-/, "Stuck blurb must not be clamped without a disclosure row");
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
    const switcherButtonMatch = checkupFirstHtml.match(
      new RegExp(`<button[^>]*aria-label="${expectedOwnerAriaLabel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"[^>]*>`),
    );
    assert.ok(
      switcherButtonMatch,
      `Switcher must expose localized ownerReply switch aria-label when checkup is active in ${lang}`,
    );
    assert.doesNotMatch(
      switcherButtonMatch[0],
      /\baria-expanded=/,
      `Switcher must not expose aria-expanded when checkup is active in ${lang}`,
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

test("MobileChatNoticeSlot omits inline expand toggle for short one-line ownerReply", async () => {
  for (const lang of ["en", "el"]) {
    const html = await renderEl(
      React.createElement(MobileChatNoticeSlot, {
        ownerReply: sampleOwnerReply,
        checkup: null,
        ownerName: "Thanos",
        onDismissReply: () => {},
        onDismissCheckup: () => {},
      }),
      lang,
    );

    const t = i18n.getFixedT(lang);
    assert.ok(!html.includes(t("home.mobileNotice.showMore")), `Short reply should not render showMore in ${lang}`);
    assert.ok(!html.includes(t("home.mobileNotice.showLess")), `Short reply should not render showLess in ${lang}`);
  }
});

test("MobileChatNoticeSlot toggles line-clamp-3 for long ownerReply in EN and EL", async () => {
  const longOwnerReply = {
    ...sampleOwnerReply,
    id: 99,
    admin_reply:
      "I checked the server queue and replaced the stalled release with a verified 4K HDR rip.\n\nIt should finish importing into Plex within 15 minutes, and Greek SRT subtitles have been queued automatically.",
  };

  for (const lang of ["en", "el"]) {
    const t = i18n.getFixedT(lang);

    const collapsedHtml = await renderEl(
      React.createElement(MobileChatNoticeSlot, {
        ownerReply: longOwnerReply,
        checkup: null,
        ownerName: "Thanos",
        onDismissReply: () => {},
        onDismissCheckup: () => {},
      }),
      lang,
    );

    assert.match(collapsedHtml, /\bline-clamp-3\b/, `Collapsed long ownerReply must apply line-clamp-3 in ${lang}`);
    assert.match(collapsedHtml, /\bwhitespace-pre-line\b/, `Long ownerReply must preserve newlines in ${lang}`);
    assert.match(collapsedHtml, /aria-expanded="false"/, `Collapsed toggle must expose aria-expanded=false in ${lang}`);
    assert.match(collapsedHtml, /min-h-\[44px\]/, `Expand toggle must meet 44px touch height in ${lang}`);
    assert.ok(
      collapsedHtml.includes(t("home.mobileNotice.showMore")),
      `Collapsed long ownerReply must show localized showMore label in ${lang}`,
    );
    const collapsedBodyId = collapsedHtml.match(/<p id="([^"]+)"[^>]*line-clamp-3/)?.[1];
    assert.ok(collapsedBodyId, `Expected body paragraph id on collapsed ownerReply in ${lang}`);
    assert.ok(
      collapsedHtml.includes(`aria-controls="${collapsedBodyId}"`),
      `Expand toggle aria-controls must match ownerReply body id in ${lang}`,
    );

    const expandedHtml = await renderEl(
      React.createElement(MobileChatNoticeSlot, {
        ownerReply: longOwnerReply,
        checkup: null,
        ownerName: "Thanos",
        onDismissReply: () => {},
        onDismissCheckup: () => {},
        initialExpanded: true,
      }),
      lang,
    );

    assert.doesNotMatch(expandedHtml, /\bline-clamp-3\b/, `Expanded ownerReply must remove line-clamp-3 in ${lang}`);
    assert.match(expandedHtml, /\bwhitespace-pre-line\b/, `Expanded ownerReply must preserve newlines in ${lang}`);
    assert.match(expandedHtml, /aria-expanded="true"/, `Expanded toggle must expose aria-expanded=true in ${lang}`);
    assert.ok(
      expandedHtml.includes(t("home.mobileNotice.showLess")),
      `Expanded ownerReply must show localized showLess label in ${lang}`,
    );
    assert.ok(
      expandedHtml.includes("Greek SRT subtitles have been queued automatically."),
      `Expanded ownerReply must render full reply text in ${lang}`,
    );
  }
});

test("MobileChatNoticeSlot toggles line-clamp-2 for checkup blurbs in EN and EL", async () => {
  for (const lang of ["en", "el"]) {
    const t = i18n.getFixedT(lang);

    const collapsedHtml = await renderEl(
      React.createElement(MobileChatNoticeSlot, {
        ownerReply: null,
        checkup: sampleCheckup,
        ownerName: "Thanos",
        onDismissReply: () => {},
        onDismissCheckup: () => {},
      }),
      lang,
    );

    assert.match(collapsedHtml, /\bline-clamp-2\b/, `Collapsed checkup blurb must apply line-clamp-2 in ${lang}`);
    assert.match(collapsedHtml, /aria-expanded="false"/, `Collapsed checkup toggle must expose aria-expanded=false in ${lang}`);
    assert.match(collapsedHtml, /min-h-\[44px\]/, `Checkup expand toggle must meet 44px touch height in ${lang}`);
    assert.ok(
      collapsedHtml.includes(t("home.mobileNotice.showMore")),
      `Collapsed checkup must show localized showMore label in ${lang}`,
    );
    const collapsedBodyId = collapsedHtml.match(/<p id="([^"]+)"[^>]*line-clamp-2/)?.[1];
    assert.ok(collapsedBodyId, `Expected body paragraph id on collapsed checkup blurb in ${lang}`);
    assert.ok(
      collapsedHtml.includes(`aria-controls="${collapsedBodyId}"`),
      `Expand toggle aria-controls must match checkup blurb id in ${lang}`,
    );

    const expandedHtml = await renderEl(
      React.createElement(MobileChatNoticeSlot, {
        ownerReply: null,
        checkup: sampleCheckup,
        ownerName: "Thanos",
        onDismissReply: () => {},
        onDismissCheckup: () => {},
        initialExpanded: true,
      }),
      lang,
    );

    assert.doesNotMatch(expandedHtml, /\bline-clamp-2\b/, `Expanded checkup blurb must remove line-clamp-2 in ${lang}`);
    assert.match(expandedHtml, /aria-expanded="true"/, `Expanded checkup toggle must expose aria-expanded=true in ${lang}`);
    assert.ok(
      expandedHtml.includes(t("home.mobileNotice.showLess")),
      `Expanded checkup must show localized showLess label in ${lang}`,
    );
  }
});

test("Desktop sm+ expanded alert layouts remain preserved in Requests.tsx, QuotaAlerts.tsx, and Chat.tsx", () => {
  const requestsSrc = fs.readFileSync(path.join(frontendRoot, "src/pages/Requests.tsx"), "utf8");
  const quotaAlertsSrc = fs.readFileSync(path.join(frontendRoot, "src/pages/requests/QuotaAlerts.tsx"), "utf8");
  const chatSrc = fs.readFileSync(path.join(frontendRoot, "src/pages/Chat.tsx"), "utf8");

  assert.match(
    quotaAlertsSrc,
    /<div className="hidden sm:block">\s*<QuotaMeterBanner quota=\{quota\} lang=\{lang\} \/>\s*<\/div>/,
    "QuotaAlerts.tsx must preserve desktop QuotaMeterBanner on sm+",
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

test("MobileRequestsAlertStrip and MobileChatNoticeSlot wrap disclosure and switcher labels without truncate", async () => {
  for (const lang of ["en", "el"]) {
    const stuckHtml = await renderEl(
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
    assert.doesNotMatch(
      stuckHtml,
      /\btruncate\b/,
      `MobileRequestsAlertStrip stuck disclosure must not use truncate in ${lang}`,
    );
    assert.match(
      stuckHtml,
      /whitespace-normal break-words/,
      `MobileRequestsAlertStrip stuck disclosure label must wrap in ${lang}`,
    );

    const quotaOnlyHtml = await renderEl(
      React.createElement(MobileRequestsAlertStrip, {
        quota: sampleQuota,
        showQuota: true,
        stuckCount: 0,
        stuckSummary: "",
        showStuck: false,
        lang,
      }),
      lang,
    );
    assert.doesNotMatch(
      quotaOnlyHtml,
      /\btruncate\b/,
      `MobileRequestsAlertStrip quota-only strip must not use truncate in ${lang}`,
    );

    const chatNoticeHtml = await renderEl(
      React.createElement(MobileChatNoticeSlot, {
        ownerReply: sampleOwnerReply,
        checkup: sampleCheckup,
        ownerName: "Thanos",
        onDismissReply: () => {},
        onDismissCheckup: () => {},
      }),
      lang,
    );
    assert.doesNotMatch(
      chatNoticeHtml,
      /\btruncate\b/,
      `MobileChatNoticeSlot switcher label must not use truncate in ${lang}`,
    );
    assert.match(
      chatNoticeHtml,
      /whitespace-normal break-words leading-snug|whitespace-normal break-words text-caption font-medium leading-snug/,
      `MobileChatNoticeSlot switcher label must wrap cleanly in ${lang}`,
    );
  }
});

test("buildCheckupTranslationParams populates defaults and preserves explicit values", () => {
  assert.deepEqual(
    buildCheckupTranslationParams({
      kind: "audio_transcode",
      device: "Apple TV",
      count: 2,
      guide_id: "audio-passthrough",
    }),
    {
      device: "Apple TV",
      count: 2,
      from_res: "",
      to_res: "",
      codec: "DTS",
    },
  );

  assert.deepEqual(
    buildCheckupTranslationParams({
      kind: "quality_downscale",
      device: "Living Room TV",
      count: 4,
      from_res: "4K",
      to_res: "720p",
      codec: "TrueHD",
      guide_id: "remote-quality",
    }),
    {
      device: "Living Room TV",
      count: 4,
      from_res: "4K",
      to_res: "720p",
      codec: "TrueHD",
    },
  );
});

test("Desktop OwnerReplyNoticeCard preserves whitespace-pre-line, break-words, and desktop typography in EN and EL", async () => {
  const multiLineReply = {
    ...sampleOwnerReply,
    admin_reply: "Line one of reply.\n\nSecond line with superlongtokenwithoutspaces1234567890.",
  };

  for (const lang of ["en", "el"]) {
    const t = i18n.getFixedT(lang);
    const html = await renderEl(
      React.createElement(OwnerReplyNoticeCard, {
        ownerReply: multiLineReply,
        ownerName: "Thanos",
        onDismiss: () => {},
        variant: "desktop",
      }),
      lang,
    );

    assert.match(html, /class="rounded-card bg-surface p-3\.5 sm:p-4"/, `Desktop card wrapper expected in ${lang}`);
    assert.match(html, /\bgap-3\b/, `Desktop ownerReply card must use gap-3 in ${lang}`);
    assert.ok(
      html.includes(t("home.ownerReplyTitle", { owner: "Thanos" })),
      `Desktop ownerReply card must render localized title in ${lang}`,
    );
    assert.ok(html.includes(multiLineReply.summary), `Desktop ownerReply card must render summary in ${lang}`);
    assert.ok(html.includes(multiLineReply.admin_reply), `Desktop ownerReply card must render reply body in ${lang}`);
    assert.match(
      html,
      /class="mt-1\.5 whitespace-pre-line break-words text-subhead text-label-2"/,
      `Desktop ownerReply body must apply whitespace-pre-line break-words and text-subhead in ${lang}`,
    );
    assert.doesNotMatch(html, /\bline-clamp-3\b/, `Desktop ownerReply card must not clamp reply body in ${lang}`);
    assert.doesNotMatch(html, /aria-expanded=/, `Desktop ownerReply card must not render mobile expand toggle in ${lang}`);
    assert.ok(html.includes(`aria-label="${t("home.dismiss")}"`), `Desktop ownerReply card must render dismiss button in ${lang}`);
  }
});

test("Desktop PlaybackCheckupNoticeCard renders localized copy with leading-[1.4] and desktop CTA in EN and EL", async () => {
  for (const lang of ["en", "el"]) {
    const t = i18n.getFixedT(lang);
    const params = buildCheckupTranslationParams(sampleCheckup);
    const html = await renderEl(
      React.createElement(PlaybackCheckupNoticeCard, {
        checkup: sampleCheckup,
        onDismiss: () => {},
        variant: "desktop",
      }),
      lang,
    );

    assert.match(html, /class="rounded-card bg-surface p-3\.5 sm:p-4"/, `Desktop checkup card wrapper expected in ${lang}`);
    assert.ok(html.includes(t("home.checkup.badge")), `Desktop checkup card must render badge in ${lang}`);
    assert.ok(
      html.includes(t(`home.checkup.${sampleCheckup.kind}Title`, params)),
      `Desktop checkup card must render localized title in ${lang}`,
    );
    assert.ok(
      html.includes(t(`home.checkup.${sampleCheckup.kind}Blurb`, params)),
      `Desktop checkup card must render localized blurb in ${lang}`,
    );
    assert.ok(html.includes("leading-[1.4]"), `Desktop checkup blurb must use leading-[1.4] in ${lang}`);
    assert.ok(!html.includes("leading-[1.42]"), `Desktop checkup blurb must not use drifted leading-[1.42] in ${lang}`);
    assert.doesNotMatch(html, /\bline-clamp-2\b/, `Desktop checkup blurb must not clamp in ${lang}`);
    assert.doesNotMatch(html, /aria-expanded=/, `Desktop checkup card must not render mobile expand toggle in ${lang}`);
    assert.match(
      html,
      /sm:mt-3 sm:inline-flex sm:w-auto sm:text-subhead/,
      `Desktop checkup guide CTA must preserve responsive desktop classes in ${lang}`,
    );
    assert.ok(html.includes('href="/guides/remote-quality"'), `Desktop checkup guide CTA must link to guide in ${lang}`);
    assert.ok(html.includes(t("home.checkup.openGuide")), `Desktop checkup guide CTA must render localized label in ${lang}`);
  }
});
