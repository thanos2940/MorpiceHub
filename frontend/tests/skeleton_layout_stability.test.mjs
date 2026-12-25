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

const server = await createServer({
  server: { middlewareMode: true },
  appType: "custom",
  logLevel: "silent",
});

const sessionStore = new Map();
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
  const localStore = new Map();
  globalThis.localStorage = {
    getItem: (k) => (localStore.has(k) ? localStore.get(k) : null),
    setItem: (k, v) => localStore.set(k, String(v)),
    removeItem: (k) => localStore.delete(k),
    clear: () => localStore.clear(),
  };
}
globalThis.window.sessionStorage = {
  getItem: (k) => (sessionStore.has(k) ? sessionStore.get(k) : null),
  setItem: (k, v) => sessionStore.set(k, String(v)),
  removeItem: (k) => sessionStore.delete(k),
  clear: () => sessionStore.clear(),
};

const i18nMod = await server.ssrLoadModule("./src/i18n.ts");
const i18n = i18nMod.default;
const { FilterStripSkeleton } = await server.ssrLoadModule(
  "./src/components/FilterStripSkeleton.tsx",
);
const { LeavingSoonCardSkeleton, RequestCardSkeleton } = await server.ssrLoadModule(
  "./src/components/MediaSkeletons.tsx",
);
const { MobileAlertStripSkeleton } = await server.ssrLoadModule(
  "./src/pages/requests/MobileAlertStripSkeleton.tsx",
);
const { RecentWatchedSkeleton } = await server.ssrLoadModule(
  "./src/pages/subtitles/RecentWatchedSkeleton.tsx",
);
const {
  AdminCardSkeleton,
  AdminEscalationsSkeleton,
  AdminIntegrationsSkeleton,
  AdminUsersSkeleton,
} = await server.ssrLoadModule("./src/pages/admin/AdminSkeletons.tsx");
const {
  readRequestsAlertHint,
  writeRequestsAlertHint,
  resolveMobileAlertSkeletonVariant,
  resolveQuotaAlertsFallbackVariant,
} = await server.ssrLoadModule("./src/pages/Requests.tsx");

test.after(() => server.close());

async function renderEl(element, lang = "en") {
  await i18n.changeLanguage(lang);
  return renderToStaticMarkup(
    React.createElement(I18nextProvider, { i18n }, element),
  );
}

test("FilterStripSkeleton wraps pill placeholders in ScrollFadeStrip with accessible status role in EN and EL", async () => {
  for (const lang of ["en", "el"]) {
    const html = await renderEl(
      React.createElement(FilterStripSkeleton, { className: "mb-4" }),
      lang,
    );
    const loadingLabel = i18n.getFixedT(lang)("common.loading");
    assert.ok(html.includes('role="status"'), `Expected role="status" in ${lang}`);
    assert.ok(
      html.includes(`aria-label="${loadingLabel}"`),
      `Expected localized aria-label "${loadingLabel}" in ${lang}`,
    );
    assert.ok(html.includes('data-scroll-fade="right"'), "Expected ScrollFadeStrip right fade overlay");
    assert.match(html, /\bmb-4\b/, "Expected outer className forwarded to ScrollFadeStrip");
    assert.match(html, /\bpb-1\b/, "Expected scrollClassName pb-1 matching real filter strip");
    const pills = html.match(/skeleton h-11 shrink-0 rounded-full/g) ?? [];
    assert.equal(pills.length, 4, "Expected 4 pill placeholders by default");
  }
});

test("RecentWatchedSkeleton renders heading and horizontal poster shelf cards inside ScrollFadeStrip with accessible status role", async () => {
  for (const lang of ["en", "el"]) {
    const html = await renderEl(React.createElement(RecentWatchedSkeleton), lang);
    const loadingLabel = i18n.getFixedT(lang)("common.loading");
    assert.ok(html.includes('role="status"'), `Expected role="status" in ${lang}`);
    assert.ok(
      html.includes(`aria-label="${loadingLabel}"`),
      `Expected localized aria-label "${loadingLabel}" in ${lang}`,
    );
    assert.ok(html.includes('data-no-tab-swipe=""'), "Expected ScrollFadeStrip with data-no-tab-swipe");
    assert.ok(html.includes('data-scroll-fade="right"'), "Expected ScrollFadeStrip right fade overlay");
    const cards = html.match(/w-\[118px\] shrink-0 rounded-\[14px\] bg-surface p-2 sm:w-\[132px\]/g) ?? [];
    assert.equal(cards.length, 4, "Expected 4 compact poster card placeholders");
    const posters = html.match(/skeleton aspect-\[2\/3\] w-full rounded-\[9px\]/g) ?? [];
    assert.equal(posters.length, 4, "Expected 4 aspect-[2/3] poster placeholders");
  }
});

test("MobileAlertStripSkeleton is mobile-only (sm:hidden) and supports stuck and quota variants", async () => {
  for (const lang of ["en", "el"]) {
    const loadingLabel = i18n.getFixedT(lang)("common.loading");

    const stuckHtml = await renderEl(
      React.createElement(MobileAlertStripSkeleton, { variant: "stuck" }),
      lang,
    );
    assert.ok(stuckHtml.includes('role="status"'));
    assert.ok(stuckHtml.includes(`aria-label="${loadingLabel}"`));
    assert.match(stuckHtml, /\bsm:hidden\b/, "MobileAlertStripSkeleton must be sm:hidden");
    assert.match(stuckHtml, /ring-warning\/25/, "Stuck skeleton should include subtle amber ring");
    assert.match(stuckHtml, /h-11 w-full rounded-full/, "Stuck skeleton should include compact action bar");

    const stuckQuotaHtml = await renderEl(
      React.createElement(MobileAlertStripSkeleton, { variant: "stuck-with-quota" }),
      lang,
    );
    assert.match(stuckQuotaHtml, /border-t border-sep/, "stuck-with-quota should include disclosure row divider");

    const quotaHtml = await renderEl(
      React.createElement(MobileAlertStripSkeleton, { variant: "quota" }),
      lang,
    );
    assert.match(quotaHtml, /\bsm:hidden\b/);
    assert.doesNotMatch(quotaHtml, /ring-warning\/25/, "Non-exceeded quota skeleton should not have warning ring");
    assert.doesNotMatch(quotaHtml, /h-11 w-full rounded-full/, "Quota-only skeleton should stay compact");

    const quotaExceededHtml = await renderEl(
      React.createElement(MobileAlertStripSkeleton, { variant: "quota-exceeded" }),
      lang,
    );
    assert.match(quotaExceededHtml, /ring-warning\/25/, "Exceeded quota skeleton should include warning ring");
  }
});

test("RequestCardSkeleton supports default, compact, and explicit showProgress/showFooter combinations", async () => {
  const defaultHtml = await renderEl(
    React.createElement(RequestCardSkeleton, { count: 2, variant: "default" }),
    "en",
  );
  assert.ok(defaultHtml.includes("border-t border-sep pt-3"), "Default variant must render action footer");
  assert.ok(defaultHtml.includes("h-1.5 w-full rounded-full"), "Default variant must render progress track");

  const compactHtml = await renderEl(
    React.createElement(RequestCardSkeleton, { count: 2, variant: "compact" }),
    "en",
  );
  assert.ok(compactHtml.includes('role="status"'));
  assert.ok(compactHtml.includes('aria-label="Loading…"'));
  assert.doesNotMatch(compactHtml, /border-t border-sep pt-3/, "Compact variant must omit dual footer pills");
  assert.doesNotMatch(compactHtml, /h-1\.5 w-full rounded-full/, "Compact variant must omit progress track");
  const posters = compactHtml.match(/skeleton h-24 w-16 shrink-0 rounded-\[10px\]/g) ?? [];
  assert.equal(posters.length, 2, "Compact variant must keep poster placeholders");

  const progressOnlyHtml = await renderEl(
    React.createElement(RequestCardSkeleton, { count: 2, showProgress: true, showFooter: false }),
    "en",
  );
  assert.ok(progressOnlyHtml.includes("h-1.5 w-full rounded-full"), "showProgress=true must render progress track");
  assert.doesNotMatch(progressOnlyHtml, /border-t border-sep pt-3/, "showFooter=false must omit action footer");

  const footerOnlyHtml = await renderEl(
    React.createElement(RequestCardSkeleton, { count: 2, showProgress: false, showFooter: true }),
    "en",
  );
  assert.doesNotMatch(footerOnlyHtml, /h-1\.5 w-full rounded-full/, "showProgress=false must omit progress track");
  assert.ok(footerOnlyHtml.includes("border-t border-sep pt-3"), "showFooter=true must render action footer");

  const compactWithProgressHtml = await renderEl(
    React.createElement(RequestCardSkeleton, { count: 2, variant: "compact", showProgress: true }),
    "en",
  );
  assert.ok(compactWithProgressHtml.includes("h-1.5 w-full rounded-full"), "Explicit showProgress=true overrides compact default");
  assert.doesNotMatch(compactWithProgressHtml, /border-t border-sep pt-3/, "Omitted showFooter inherits compact default");
});

test("LeavingSoonCardSkeleton matches LeavingSoonCard geometry in EN and EL", async () => {
  for (const lang of ["en", "el"]) {
    const html = await renderEl(
      React.createElement(LeavingSoonCardSkeleton, { count: 2 }),
      lang,
    );
    const loadingLabel = i18n.getFixedT(lang)("common.loading");
    assert.ok(html.includes('role="status"'), `Expected role="status" in ${lang}`);
    assert.ok(
      html.includes(`aria-label="${loadingLabel}"`),
      `Expected localized aria-label "${loadingLabel}" in ${lang}`,
    );
    assert.match(html, /\bbg-surface\b/, "Expected warm dark OLED bg-surface card shell");
    const posters = html.match(/skeleton h-24 w-16 shrink-0 rounded-\[10px\]/g) ?? [];
    assert.equal(posters.length, 2, "Expected 2 poster placeholders");
    const tagPills = html.match(/skeleton h-6 w-24 rounded-full/g) ?? [];
    assert.equal(tagPills.length, 2, "Expected 1 countdown tag pill per card");
    assert.doesNotMatch(html, /h-1\.5 w-full rounded-full/, "LeavingSoonCardSkeleton must omit progress track");
    assert.doesNotMatch(html, /skeleton h-9 flex-1 rounded-full/, "LeavingSoonCardSkeleton must not render full-width flex-1 footer buttons");
    const footers = html.match(/border-t border-sep pt-3/g) ?? [];
    assert.equal(footers.length, 2, "Expected bordered footer on each card");
    const primaryPills = html.match(/skeleton h-\[34px\] w-24 rounded-full/g) ?? [];
    const secondaryPills = html.match(/skeleton h-\[34px\] w-32 rounded-full/g) ?? [];
    assert.equal(primaryPills.length, 2, "Expected compact primary btn-sm pill per card");
    assert.equal(secondaryPills.length, 2, "Expected compact secondary btn-sm pill per card");
  }
});

test("resolveQuotaAlertsFallbackVariant resolves all four LazyQuotaAlerts Suspense fallback variants", () => {
  assert.equal(resolveQuotaAlertsFallbackVariant(true, true, false), "stuck-with-quota");
  assert.equal(resolveQuotaAlertsFallbackVariant(true, true, true), "stuck-with-quota");
  assert.equal(resolveQuotaAlertsFallbackVariant(true, false, false), "stuck");
  assert.equal(resolveQuotaAlertsFallbackVariant(true, false, true), "stuck");
  assert.equal(resolveQuotaAlertsFallbackVariant(false, true, true), "quota-exceeded");
  assert.equal(resolveQuotaAlertsFallbackVariant(false, true, false), "quota");
  assert.equal(resolveQuotaAlertsFallbackVariant(false, false, false), "quota");
});

test("Requests mobile alert session hint persists and resolves per active tab", () => {
  sessionStore.clear();
  assert.equal(readRequestsAlertHint(), null);

  const sampleQuota = {
    any_exceeded: true,
    movie: { limit: 5, used: 5, exceeded: true, watchlist_cap_exceeded: false, pending_held: 0 },
    show: { limit: 3, used: 1, exceeded: false, watchlist_cap_exceeded: false, pending_held: 0 },
  };
  const stuckReq = [{ id: "1", title: "Dune", year: 2024, media_type: "movie", thumb: null, status: "stuck", progress: 10, download_speed: null, eta: null, created_at: null }];

  writeRequestsAlertHint(stuckReq, sampleQuota);
  const hint = readRequestsAlertHint();
  assert.deepEqual(hint, { hasQuota: true, quotaExceeded: true, hasStuck: true });

  assert.equal(resolveMobileAlertSkeletonVariant(hint, "all"), "stuck-with-quota");
  assert.equal(resolveMobileAlertSkeletonVariant(hint, "watchlist"), "quota-exceeded");
  assert.equal(resolveMobileAlertSkeletonVariant(hint, "completed"), "quota-exceeded");
  assert.equal(resolveMobileAlertSkeletonVariant(hint, "leaving"), null);

  // Clearing when neither quota nor stuck is present removes the hint.
  writeRequestsAlertHint([], null);
  assert.equal(readRequestsAlertHint(), null);
});

test("Requests.tsx, LeavingSoonTab.tsx, and Subtitles.tsx wire geometry-matched skeletons in expected slots", () => {
  const requestsSrc = fs.readFileSync(path.join(frontendRoot, "src/pages/Requests.tsx"), "utf8");
  const leavingSoonSrc = fs.readFileSync(
    path.join(frontendRoot, "src/pages/requests/LeavingSoonTab.tsx"),
    "utf8",
  );
  const subtitlesSrc = fs.readFileSync(path.join(frontendRoot, "src/pages/Subtitles.tsx"), "utf8");

  assert.match(requestsSrc, /loading \?\s*\(\s*<FilterStripSkeleton \/>\s*\)/);
  assert.match(requestsSrc, /<MobileAlertStripSkeleton variant=\{mobileAlertSkeletonVariant\} \/>/);
  assert.match(
    requestsSrc,
    /<Suspense fallback=\{<MobileAlertStripSkeleton variant=\{quotaAlertsFallbackVariant\} \/>\}>/,
  );
  assert.match(requestsSrc, /<Suspense fallback=\{<LeavingSoonCardSkeleton \/>\}>/);
  assert.match(requestsSrc, /<RequestCardSkeleton variant="compact" \/>/);

  assert.match(leavingSoonSrc, /return <LeavingSoonCardSkeleton \/>;/);

  assert.match(subtitlesSrc, /const \[recentLoading, setRecentLoading\] = useState/);
  assert.match(subtitlesSrc, /recentLoading \?\s*\(\s*<RecentWatchedSkeleton \/>\s*\)/);
  assert.match(subtitlesSrc, /mine === null && !mineError \?\s*\(\s*<FilterStripSkeleton className="mb-4" \/>\s*\)/);
  assert.match(subtitlesSrc, /<RequestCardSkeleton count=\{2\} showProgress showFooter=\{false\} \/>/);
});

test("AdminEscalationsSkeleton composes FilterStripSkeleton (3 pills) above AdminCardSkeleton with a single role=status in EN and EL", async () => {
  for (const lang of ["en", "el"]) {
    const html = await renderEl(React.createElement(AdminEscalationsSkeleton), lang);
    const loadingLabel = i18n.getFixedT(lang)("common.loading");
    const statusMatches = html.match(/role="status"/g) ?? [];
    assert.equal(statusMatches.length, 1, `Expected exactly 1 role="status" in ${lang}`);
    assert.ok(
      html.includes(`aria-label="${loadingLabel}"`),
      `Expected localized aria-label "${loadingLabel}" in ${lang}`,
    );
    assert.match(html, /\bspace-y-4\b/, "Expected space-y-4 between filter strip and cards");
    const pills = html.match(/skeleton h-11 shrink-0 rounded-full/g) ?? [];
    assert.equal(pills.length, 3, "Expected 3 filter strip pill placeholders");
    const cards = html.match(/rounded-card bg-surface p-4 sm:p-5/g) ?? [];
    assert.equal(cards.length, 3, "Expected 3 escalation card placeholders");
  }

  // Standalone decorative flag on AdminCardSkeleton omits role="status"
  const decoCards = await renderEl(
    React.createElement(AdminCardSkeleton, { count: 2, decorative: true }),
    "en",
  );
  assert.equal((decoCards.match(/role="status"/g) ?? []).length, 0);
});

test("AdminUsersSkeleton reserves invite form card above multi-line user rows with a single role=status in EN and EL", async () => {
  for (const lang of ["en", "el"]) {
    const html = await renderEl(React.createElement(AdminUsersSkeleton), lang);
    const loadingLabel = i18n.getFixedT(lang)("common.loading");
    const statusMatches = html.match(/role="status"/g) ?? [];
    assert.equal(statusMatches.length, 1, `Expected exactly 1 role="status" in ${lang}`);
    assert.ok(
      html.includes(`aria-label="${loadingLabel}"`),
      `Expected localized aria-label "${loadingLabel}" in ${lang}`,
    );
    assert.match(html, /\bspace-y-4\b/, "Expected space-y-4 vertical rhythm");
    assert.match(html, /rounded-card bg-surface p-4 sm:p-5/, "Expected invite form card placeholder");
    const fields = html.match(/skeleton h-12 w-full rounded-\[14px\]/g) ?? [];
    assert.equal(fields.length, 2, "Expected 2 invite input field placeholders");
    const optionPills = html.match(/skeleton h-11 w-(?:28|24) rounded-full/g) ?? [];
    assert.equal(optionPills.length, 4, "Expected library and locale pill placeholders");
    assert.match(html, /class="group-list"/, "Expected .group-list container for user rows");
    const switches = html.match(/skeleton h-\[31px\] w-\[51px\] shrink-0 rounded-full/g) ?? [];
    assert.equal(switches.length, 3, "Expected 3 user row switch placeholders");
  }
});

test("AdminIntegrationsSkeleton reserves summary bar above multi-line diagnostic rows with a single role=status in EN and EL", async () => {
  for (const lang of ["en", "el"]) {
    const html = await renderEl(React.createElement(AdminIntegrationsSkeleton), lang);
    const loadingLabel = i18n.getFixedT(lang)("common.loading");
    const statusMatches = html.match(/role="status"/g) ?? [];
    assert.equal(statusMatches.length, 1, `Expected exactly 1 role="status" in ${lang}`);
    assert.ok(
      html.includes(`aria-label="${loadingLabel}"`),
      `Expected localized aria-label "${loadingLabel}" in ${lang}`,
    );
    assert.match(html, /\bspace-y-3\b/, "Expected space-y-3 vertical rhythm");
    assert.match(html, /min-h-\[46px\]/, "Expected summary header placeholder bar");
    assert.match(html, /class="group-list"/, "Expected .group-list container for diagnostic rows");
    const switches = html.match(/skeleton h-\[31px\] w-\[51px\] shrink-0 rounded-full/g) ?? [];
    assert.equal(switches.length, 4, "Expected 4 diagnostic row switch placeholders");
  }
});

test("Admin.tsx maps escalations, users, and integrations to geometry-matched skeletons in renderTabSkeleton", () => {
  const adminSrc = fs.readFileSync(path.join(frontendRoot, "src/pages/Admin.tsx"), "utf8");
  assert.match(
    adminSrc,
    /function renderTabSkeleton\(target: Tab\)[\s\S]*?target === "streams"[\s\S]*?<StatusGridSkeleton \/>[\s\S]*?target === "escalations"[\s\S]*?<AdminEscalationsSkeleton \/>[\s\S]*?target === "users"[\s\S]*?<AdminUsersSkeleton \/>[\s\S]*?target === "integrations"[\s\S]*?<AdminIntegrationsSkeleton \/>[\s\S]*?CARD_TABS\.has\(target\)[\s\S]*?<AdminCardSkeleton \/>[\s\S]*?<RowsSkeleton \/>/,
    "Admin.tsx renderTabSkeleton must map streams, escalations, users, integrations, card tabs, and rows tabs",
  );
});
