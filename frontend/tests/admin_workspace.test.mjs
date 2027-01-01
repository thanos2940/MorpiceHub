import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.resolve(__dirname, "../src");

function readSrc(relPath) {
  return fs.readFileSync(path.join(srcDir, relPath), "utf8");
}

test("Owner navigation consolidates to one Admin entry and redirects /status to /admin?tab=streams", () => {
  const app = readSrc("App.tsx");
  assert.match(
    app,
    /path="\/status"[\s\S]*?user\.role === "admin"\s*\?\s*\(\s*<Navigate to="\/admin\?tab=streams" replace \/>\s*\)\s*:\s*\(\s*<Navigate to="\/" replace \/>\s*\)/,
    "App.tsx must redirect admin /status visits to /admin?tab=streams and non-admins to /",
  );
  assert.match(
    app,
    /path="\/admin"[\s\S]*?user\.role === "admin"\s*\?\s*<AdminPage \/>\s*:\s*<Navigate to="\/" replace \/>/,
    "App.tsx must keep /admin gated behind user.role === 'admin'",
  );

  const layout = readSrc("components/Layout.tsx");
  assert.doesNotMatch(
    layout,
    /to:\s*"\/status"/,
    "Layout.tsx desktop sidebar must not expose a separate /status link",
  );
  assert.match(
    layout,
    /to:\s*"\/admin"/,
    "Layout.tsx desktop sidebar must keep the Admin link",
  );

  const account = readSrc("pages/Account.tsx");
  assert.doesNotMatch(
    account,
    /to="\/status"/,
    "Account.tsx Owner tools must not duplicate a separate /status row",
  );
  assert.match(
    account,
    /<LinkRow[\s\S]*?to=\{adminRowTarget\}/,
    "Account.tsx Owner tools must render the single Admin row targeting adminRowTarget",
  );
  assert.match(
    account,
    /getAdminRowTarget\([\s\S]*?"\/admin\?tab=approvals"\s*:\s*"\/admin"/,
    "Account.tsx getAdminRowTarget must route to /admin or /admin?tab=approvals",
  );
});

test("Admin.tsx renders grouped SidebarSlot navigation, compact mobile picker, and removes KPI cards & scrollbar-none strip", () => {
  const admin = readSrc("pages/Admin.tsx");

  assert.match(admin, /<SidebarSlot>/, "Admin.tsx must render grouped desktop sections via SidebarSlot");
  assert.doesNotMatch(
    admin,
    /scrollbar-none/,
    "Admin.tsx must not render an overflowing scrollbar-none horizontal tab strip",
  );
  assert.doesNotMatch(
    admin,
    /grid-cols-2 gap-2 sm:grid-cols-4/,
    "Admin.tsx must remove the four redundant KPI summary cards above the content area",
  );
  assert.doesNotMatch(
    admin,
    /<Link to="\/status"/,
    "Admin.tsx Server & Streams view must not link back out to /status",
  );

  // Verify all 9 deep-link tab keys and 3 group headers are wired.
  for (const key of [
    "escalations",
    "approvals",
    "requests",
    "streams",
    "downloads",
    "integrations",
    "users",
    "quotas",
    "mutations",
  ]) {
    assert.ok(admin.includes(`"${key}"`), `Admin.tsx must preserve ?tab=${key}`);
  }
  for (const groupKey of [
    "admin.groups.inbox",
    "admin.groups.liveServer",
    "admin.groups.governance",
  ]) {
    assert.ok(admin.includes(groupKey), `Admin.tsx must render localized group header ${groupKey}`);
  }

  // Below lg the section switcher is a tactile bordered pill trigger that opens
  // a grouped Sheet modal with per-section badges and degraded indicators.
  assert.doesNotMatch(
    admin,
    /<select\s+aria-label=\{t\("admin\.tabsAria"\)\}/,
    "Mobile picker must replace the invisible native <select> overlay",
  );
  assert.match(
    admin,
    /aria-haspopup="dialog"[\s\S]*?aria-expanded=\{sectionSheetOpen\}[\s\S]*?border-control-border bg-surface[\s\S]*?focus-visible:ring-focus-ring/,
    "Mobile picker trigger must be a tactile pill button with dialog ARIA attributes and focus-ring",
  );
  assert.match(
    admin,
    /<h2\s+id=\{`admin-tab-\$\{tab\}`\}/,
    "Mobile picker heading must label the section landmark",
  );
  assert.match(
    admin,
    /admin\.attentionElsewhere/,
    "Mobile picker trigger must include localized sr-only text for attentionElsewhere",
  );
  assert.doesNotMatch(
    admin,
    /className="block truncate text-title3 font-semibold text-label">\s*\{activeSectionLabel\}/,
    "Mobile picker active section title must not truncate beside the attentionElsewhere badge",
  );
  assert.match(
    admin,
    /className="block whitespace-normal break-words text-title3 font-semibold leading-snug text-label">\s*\{activeSectionLabel\}/,
    "Mobile picker active section title must wrap cleanly with leading-snug",
  );
  assert.match(
    admin,
    /<Sheet\s+open=\{sectionSheetOpen\}\s+onClose=\{\(\) => setSectionSheetOpen\(false\)\}\s+title=\{t\("admin\.tabsAria"\)\}/,
    "Mobile section picker must render a Sheet modal titled with admin.tabsAria",
  );
  assert.match(
    admin,
    /<AdminPanelContainer isDesktop=\{isDesktop\} tab=\{tab\}>/,
    "Admin content container must switch between desktop tabpanel and mobile section",
  );
  assert.match(
    admin,
    /if \(isDesktop\)\s*\{[\s\S]*?<div[\s\S]*?role="tabpanel"[\s\S]*?id=\{`admin-panel-\$\{tab\}`\}[\s\S]*?aria-labelledby=\{`admin-tab-\$\{tab\}`\}/,
    "Desktop Admin content must render a role=tabpanel div",
  );
  assert.match(
    admin,
    /<section\s+id=\{`admin-panel-\$\{tab\}`\}\s+aria-labelledby=\{`admin-tab-\$\{tab\}`\}/,
    "Mobile Admin content must render a named <section> without role=tabpanel",
  );
  assert.doesNotMatch(
    admin,
    /className="truncate font-medium">\s*\{t\("admin\.degradedBannerTitle"/,
    "Degraded service banner title must not truncate on narrow viewports",
  );
  assert.match(
    admin,
    /<ScrollFadeStrip scrollClassName="pb-1">/,
    "Escalations filter chips must be wrapped in ScrollFadeStrip",
  );
  const downloadsTab = readSrc("pages/admin/DownloadsTab.tsx");
  assert.match(
    downloadsTab,
    /flex flex-col gap-3 border-t border-sep pt-3 sm:flex-row sm:flex-wrap/,
    "Downloads remediation action container must stack full-width on narrow mobile viewports",
  );
  assert.doesNotMatch(
    admin,
    /\btext-\[(?:10|11|13)px\]/,
    "Admin navigation must use Dynamic Type utilities instead of hardcoded px text sizes",
  );
  assert.doesNotMatch(
    admin,
    /className="mt-4 space-y-3 lg:hidden"/,
    "The tall wrapping pill selector must not return on mobile",
  );
});

test("Admin.tsx merges server health & load metrics and gates usePolling to live operational tabs", () => {
  const admin = readSrc("pages/Admin.tsx");

  assert.match(
    admin,
    /const LIVE_TABS = new Set<Tab>\(\["streams", "downloads", "integrations"\]\)/,
    "Admin.tsx must restrict live polling to streams, downloads, and integrations",
  );
  assert.match(
    admin,
    /usePolling\(pollLiveTab,[\s\S]*?enabled:\s*isLiveTab/,
    "Admin.tsx must gate usePolling with enabled: isLiveTab so non-live tabs stop polling",
  );
  assert.match(
    admin,
    /const OVERVIEW_POLL_MS = 60_000;/,
    "Admin.tsx must define a 60-second overview polling interval",
  );
  assert.match(
    admin,
    /const SUMMARY_POLL_MS = 60_000;/,
    "Admin.tsx must define a 60-second summary polling interval",
  );
  assert.match(
    admin,
    /const pollShell = useCallback\([\s\S]*?if \(tabRef\.current === "streams"\) \{\s*await loadOverview\(false, signal, "await"\);\s*\} else \{\s*await loadSummary\(false, signal, "await"\);\s*\}/,
    "Admin.tsx must unify shell polling so streams polls overview and all other tabs poll lightweight summary",
  );
  assert.match(
    admin,
    /usePolling\(pollShell,\s*\{\s*activeMs:\s*SUMMARY_POLL_MS,\s*enabled:\s*!sessionExpired,\s*\}\)/,
    "Admin.tsx must run a single 60-second shell poller via usePolling and pause on sessionExpired",
  );

  // Extract downloads and streams branches inside loadTab and verify neither calls api.adminOverview.
  const downloadsBranch = admin.match(
    /else if \(targetTab === "downloads"\) \{([\s\S]*?)\} else if \(targetTab === "streams"\)/,
  );
  assert.ok(downloadsBranch, "Admin.tsx must have a downloads branch in loadTab");
  assert.doesNotMatch(
    downloadsBranch[1],
    /api\.adminOverview/,
    "loadTab downloads branch must not call api.adminOverview",
  );

  const streamsBranch = admin.match(
    /else if \(targetTab === "streams"\) \{([\s\S]*?)\} else if \(targetTab === "quotas"\)/,
  );
  assert.ok(streamsBranch, "Admin.tsx must have a streams branch in loadTab");
  assert.doesNotMatch(
    streamsBranch[1],
    /api\.adminOverview/,
    "loadTab streams branch must not call api.adminOverview",
  );

  const layout = readSrc("components/Layout.tsx");
  assert.match(
    layout,
    /useAdminBadge\(isAdmin, section\)/,
    "Layout.tsx must pass section to useAdminBadge",
  );
  assert.match(
    layout,
    /if \(!isAdmin \|\| section === "admin"\) return;/,
    "Layout.tsx must leave /admin/attention to AdminPage while on /admin",
  );
  const streamsTab = readSrc("pages/admin/StreamsTab.tsx");
  for (const key of [
    "status.serverOperational",
    "status.serverDegraded",
    "status.bandwidth",
    "status.transcodes",
    "status.load",
  ]) {
    assert.ok(streamsTab.includes(key), `StreamsTab.tsx Server & Streams must include ${key}`);
  }
});

test("i18n.ts includes EN and EL labels for all admin groups and Server & Streams", () => {
  const i18n = readSrc("i18n.ts");
  for (const token of [
    'inbox: "Inbox"',
    'liveServer: "Live server"',
    'governance: "Governance"',
    'serverStreamsTab: "Server & Streams"',
    'inbox: "Εισερχόμενα"',
    'liveServer: "Ζωντανός server"',
    'governance: "Διακυβέρνηση"',
    'serverStreamsTab: "Server & Προβολές"',
    'configuredViaEnv: "Configured via server environment"',
    'configuredViaEnv: "Ρυθμίζεται από το περιβάλλον του server"',
    'attentionElsewhere: "{{count}} item needs attention in other sections"',
    'attentionElsewhere_other: "{{count}} items need attention in other sections"',
    'attentionElsewhere: "{{count}} εκκρεμότητα σε άλλες ενότητες"',
    'attentionElsewhere_other: "{{count}} εκκρεμότητες σε άλλες ενότητες"',
  ]) {
    assert.ok(i18n.includes(token), `i18n.ts must contain ${token}`);
  }
});

test("Admin.tsx Integrations tab uses formatIntegrationName and suppresses controls on unconfigured rows", () => {
  const section = readSrc("pages/admin/IntegrationsTab.tsx");

  assert.match(
    section,
    /const displayName = formatIntegrationName\(name\);/,
    "Integrations tab must format integration keys with formatIntegrationName",
  );
  assert.doesNotMatch(
    section,
    /\bcapitalize\b/,
    "Integrations tab must not rely on CSS capitalize for service names",
  );
  assert.match(
    section,
    /label=\{`\$\{t\("admin\.integrationDiag\.maintenance"\)\} — \$\{displayName\}`\}/,
    "Maintenance switch accessible label must use canonical displayName",
  );
  assert.match(
    section,
    /\{state\.configured \? \([\s\S]*?admin\.integrationDiag\.lastChecked[\s\S]*?admin\.integrationDiag\.testNow[\s\S]*?<Switch[\s\S]*?\) : \(\s*<p[^>]*>\s*\{t\("admin\.integrationDiag\.configuredViaEnv"\)\}\s*<\/p>\s*\)\}/,
    "Unconfigured integration rows must hide Last checked, Test now, and Maintenance controls and show configuredViaEnv",
  );
});

test("Admin.tsx stacks Users and Requests rows on mobile and wraps metadata lines without truncating", () => {
  const usersTab = readSrc("pages/admin/UsersTab.tsx");
  const requestsTab = readSrc("pages/admin/RequestsTab.tsx");
  const indexCss = readSrc("index.css");

  // Users rows stack vertically below sm and wrap username/badge + last-seen metadata.
  assert.match(
    usersTab,
    /className="row flex-col items-stretch justify-between gap-3 py-3 sm:flex-row sm:items-center"/,
    "Users rows must stack vertically below sm and return to horizontal alignment at sm:",
  );
  assert.match(
    usersTab,
    /className="flex min-w-0 flex-wrap items-center gap-2 text-body text-label"[\s\S]*?whitespace-normal break-words font-medium">\s*\{item\.username\}/,
    "Users username/badge header must wrap and allow unbroken usernames to break cleanly",
  );
  assert.match(
    usersTab,
    /className="min-w-0 whitespace-normal break-words text-footnote text-label-2">\s*\{t\("admin\.lastSeen"\)\}/,
    "Users last-seen date must wrap instead of truncating",
  );

  // Requests rows stack vertically below sm and wrap title + user/timestamp metadata.
  assert.match(
    requestsTab,
    /className="row flex-col items-start gap-2 py-3 sm:flex-row sm:items-center sm:gap-3 sm:py-2\.5"/,
    "Requests rows must stack vertically below sm and align horizontally at sm:",
  );
  assert.match(
    requestsTab,
    /whitespace-normal break-words text-body text-label">\s*\{item\.title\}[\s\S]*?whitespace-normal break-words text-footnote text-label-2">\s*\{item\.user\}/,
    "Requests title and user/timestamp metadata must wrap instead of truncating",
  );

  // Streams active session title and telemetry wrap cleanly.
  const streamsTab = readSrc("pages/admin/StreamsTab.tsx");
  const downloadsTab = readSrc("pages/admin/DownloadsTab.tsx");
  const quotasTab = readSrc("pages/admin/QuotasTab.tsx");
  const admin = readSrc("pages/Admin.tsx");
  assert.match(
    streamsTab,
    /whitespace-normal break-words text-body font-semibold text-label">\s*\{session\.title \|\| "Plex"\}[\s\S]*?whitespace-normal break-words text-subhead text-label-2">\s*\{\[session\.player, session\.product/,
    "Streams session title and joined telemetry line must wrap instead of truncating",
  );

  // Downloads, Quotas, and Escalations headers wrap instead of truncating.
  assert.match(
    downloadsTab,
    /whitespace-normal break-words text-body font-semibold text-label">\s*\{cleanTitle\}/,
    "Downloads title must wrap instead of truncating",
  );
  assert.match(
    quotasTab,
    /whitespace-normal break-words text-body font-semibold text-label">\s*\{qUser\.username\}/,
    "Quotas username must wrap instead of truncating",
  );
  assert.match(
    admin,
    /whitespace-normal break-words text-body font-semibold text-label">\s*\{item\.user\}/,
    "Escalations username must wrap instead of truncating",
  );

  // Shared .row utility in index.css remains intact for non-Admin screens.
  assert.match(
    indexCss,
    /\.row\s*\{\s*@apply flex min-h-\[52px\] w-full items-center gap-3 px-4 py-2\.5 text-left;\s*\}/,
    "Shared .row utility in index.css must remain intact",
  );
});

test("Admin.tsx useIsDesktop registers MediaQueryList change listeners directly without deprecated fallbacks", () => {
  const admin = readSrc("pages/Admin.tsx");
  const hookMatch = admin.match(/function useIsDesktop\(\): boolean \{[\s\S]*?\n\}/);
  assert.ok(hookMatch, "Admin.tsx must define useIsDesktop");
  const hook = hookMatch[0];

  assert.match(
    hook,
    /mq\.addEventListener\("change",\s*onChange\)/,
    "useIsDesktop must register MediaQueryList change listeners with mq.addEventListener",
  );
  assert.match(
    hook,
    /mq\.removeEventListener\("change",\s*onChange\)/,
    "useIsDesktop must clean up MediaQueryList change listeners with mq.removeEventListener",
  );
  assert.doesNotMatch(
    admin,
    /\b(?:addListener|removeListener)\b/,
    "Admin.tsx must not call deprecated MediaQueryList addListener/removeListener methods",
  );
});

test("Admin.tsx escalations tab distinguishes global empty state from filtered-empty state with a Show all reset action", () => {
  const admin = readSrc("pages/Admin.tsx");
  const i18n = readSrc("i18n.ts");

  assert.match(
    admin,
    /\{escalations\.length === 0 \? \(\s*<EmptyState\s+framed\s+icon=\{<ChatIcon className="h-7 w-7" \/>\}\s+title=\{t\("admin\.noEscalations"\)\}\s+blurb=\{t\("admin\.noEscalationsBlurb"\)\}\s*\/>\s*\) : filteredEscalations\.length === 0 && escalationFilter !== "all" \? \(\s*<EmptyState\s+framed\s+icon=\{<ChatIcon className="h-7 w-7" \/>\}\s+title=\{t\("admin\.noEscalationsForFilter"\)\}\s+blurb=\{t\("admin\.noEscalationsForFilterBlurb"\)\}\s+action=\{\s*<button\s+type="button"\s+onClick=\{\(\) => setEscalationFilter\("all"\)\}\s+className="btn btn-sm btn-gray"\s*>\s*\{t\("admin\.showAllEscalations"\)\}\s*<\/button>\s*\}\s*\/>/,
    "Admin.tsx must check escalations.length === 0 before rendering the filtered-empty state with a Show all reset action",
  );

  for (const token of [
    'noEscalationsForFilter: "Nothing under this filter"',
    'noEscalationsForFilterBlurb: "No escalations match this filter."',
    'showAllEscalations: "Show all"',
    'noEscalationsForFilter: "Τίποτα σε αυτό το φίλτρο"',
    'noEscalationsForFilterBlurb: "Καμία αναφορά δεν ταιριάζει με αυτό το φίλτρο."',
    'showAllEscalations: "Εμφάνιση όλων"',
  ]) {
    assert.ok(i18n.includes(token), `i18n.ts must contain ${token}`);
  }
});

test("Admin.tsx enables active 10s polling on Integrations tab when any configured non-maintenance service is unreachable or tripped", async () => {
  const { createServer } = await import("vite");
  const frontendRoot = path.resolve(__dirname, "..");
  if (!globalThis.document) {
    globalThis.document = {
      documentElement: { lang: "en" },
      visibilityState: "visible",
      addEventListener() {},
      removeEventListener() {},
    };
  }
  const server = await createServer({
    root: frontendRoot,
    server: { middlewareMode: true, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true },
    appType: "custom",
    logLevel: "silent",
  });
  try {
    const { hasUnhealthyIntegration } = await server.ssrLoadModule("./src/pages/Admin.tsx");

    assert.equal(
      hasUnhealthyIntegration({
        plex: { configured: true, reachable: true, circuit_breaker: { state: "closed", failures: 0, threshold: 3, retry_after_seconds: 0 } },
        sonarr: { configured: false, reachable: false },
        radarr: { configured: true, reachable: false, maintenance: true, circuit_breaker: { state: "open", failures: 3, threshold: 3, retry_after_seconds: 20 } },
      }),
      false,
      "healthy, unconfigured, and maintenance services must keep idle 45s polling",
    );

    assert.equal(
      hasUnhealthyIntegration({
        plex: { configured: true, reachable: false },
      }),
      true,
      "configured non-maintenance unreachable service must activate 10s polling",
    );

    assert.equal(
      hasUnhealthyIntegration({
        radarr: { configured: true, reachable: true, circuit_breaker: { state: "open", failures: 3, threshold: 3, retry_after_seconds: 15 } },
      }),
      true,
      "configured non-maintenance open breaker must activate 10s polling",
    );

    assert.equal(
      hasUnhealthyIntegration({
        radarr: { configured: true, reachable: true, circuit_breaker: { state: "half_open", failures: 3, threshold: 3, retry_after_seconds: 0 } },
      }),
      true,
      "configured non-maintenance half_open breaker must activate 10s polling",
    );
  } finally {
    await server.close();
  }
});

test("IntegrationsTab ticks open breaker countdown every second, stops at zero/close, and guards Force Refresh against per-service races", async () => {
  const src = readSrc("pages/admin/IntegrationsTab.tsx");

  // Controls lock while Force Refresh is active and handlers guard against overlapping Force Refresh
  assert.match(
    src,
    /const rowLocked = forceRefreshingIntegrations \|\| isBusy\(name\);[\s\S]*?\{\.\.\.guardedActionProps\(offlineGuard, rowLocked\)\}\s*onClick=\{\(\) => void handleResetBreaker\(name\)\}/,
    "Reset Breaker must be disabled during Force Refresh",
  );
  assert.match(
    src,
    /\{\.\.\.guardedActionProps\(offlineGuard, rowLocked \|\| inMaintenance\)\}\s*onClick=\{\(\) => void handleTestIntegration\(name\)\}/,
    "Test Now must be disabled during Force Refresh",
  );
  assert.match(
    src,
    /disabled=\{rowLocked \|\| Boolean\(offlineGuard\?\.offline\)\}/,
    "Maintenance Switch must be disabled during Force Refresh",
  );
  assert.match(
    src,
    /const controller = new AbortController\(\);[\s\S]*?const refreshGen = beginIntegrationAction\(controller\);[\s\S]*?const fresh = await api\.integrations\(true, \{ signal: controller\.signal \}\);[\s\S]*?if \(controller\.signal\.aborted \|\| !isCurrentIntegrationGeneration\(refreshGen\)\) return;/,
    "handleForceRefreshIntegrations must pass an AbortSignal and guard state updates with the shared generation check",
  );

  // Runtime verification of live 1s countdown and Force Refresh sequence guard via React hook harness
  const React = (await import("react")).default;
  const { createServer } = await import("vite");
  const frontendRoot = path.resolve(__dirname, "..");
  if (!globalThis.document) {
    globalThis.document = {
      documentElement: { lang: "en" },
      visibilityState: "visible",
      addEventListener() {},
      removeEventListener() {},
    };
  }
  const server = await createServer({
    root: frontendRoot,
    server: { middlewareMode: true, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true },
    appType: "custom",
    logLevel: "silent",
  });

  const realSetInterval = globalThis.setInterval;
  const realClearInterval = globalThis.clearInterval;
  const intervals = new Map();
  let nextTimerId = 1;

  globalThis.setInterval = (fn, ms) => {
    const id = nextTimerId++;
    intervals.set(id, { fn, ms, cleared: false });
    return id;
  };
  globalThis.clearInterval = (id) => {
    const entry = intervals.get(id);
    if (entry) entry.cleared = true;
    intervals.delete(id);
  };

  try {
    const i18nMod = await server.ssrLoadModule("./src/i18n.ts");
    await i18nMod.default.changeLanguage("en");
    const apiMod = await server.ssrLoadModule("./src/api.ts");
    const { default: IntegrationsTab, BreakerBadge } = await server.ssrLoadModule("./src/pages/admin/IntegrationsTab.tsx");

    const ReactInternals = React.__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED;
    const depsChanged = (prev, next) =>
      !prev || !next || prev.length !== next.length || prev.some((v, i) => !Object.is(v, next[i]));

    function mountComponent(ComponentFn, initialProps) {
      const states = [];
      const effects = [];
      const effectSlots = new Map();
      let cursor = 0;
      let props = initialProps;
      let tree;

      const dispatcher = {
        useState(initial) {
          const idx = cursor++;
          if (!(idx in states)) states[idx] = typeof initial === "function" ? initial() : initial;
          const setState = (next) => {
            const val = typeof next === "function" ? next(states[idx]) : next;
            if (!Object.is(val, states[idx])) {
              states[idx] = val;
              render();
            }
          };
          return [states[idx], setState];
        },
        useRef(initial) {
          const idx = cursor++;
          if (!(idx in states)) states[idx] = { current: initial };
          return states[idx];
        },
        useEffect(create, deps) {
          const idx = cursor++;
          effects.push({ idx, create, deps });
        },
        useCallback(fn, deps) {
          const idx = cursor++;
          const prev = states[idx];
          if (!prev || depsChanged(prev.deps, deps)) states[idx] = { fn, deps };
          return states[idx].fn;
        },
        useMemo(factory, deps) {
          const idx = cursor++;
          const prev = states[idx];
          if (!prev || depsChanged(prev.deps, deps)) states[idx] = { value: factory(), deps };
          return states[idx].value;
        },
        useContext(ctx) {
          return ctx._currentValue;
        },
      };

      function render() {
        cursor = 0;
        effects.length = 0;
        const prevDisp = ReactInternals.ReactCurrentDispatcher.current;
        ReactInternals.ReactCurrentDispatcher.current = dispatcher;
        try {
          tree = ComponentFn(props);
        } finally {
          ReactInternals.ReactCurrentDispatcher.current = prevDisp;
        }
        for (const eff of effects) {
          const prev = effectSlots.get(eff.idx);
          if (!prev || depsChanged(prev.deps, eff.deps)) {
            if (prev?.cleanup) prev.cleanup();
            const cleanup = eff.create();
            effectSlots.set(eff.idx, {
              deps: eff.deps,
              cleanup: typeof cleanup === "function" ? cleanup : undefined,
            });
          }
        }
      }

      render();
      return {
        get tree() {
          return tree;
        },
        rerender(nextProps) {
          props = nextProps;
          render();
        },
        unmount() {
          for (const slot of effectSlots.values()) {
            if (slot.cleanup) slot.cleanup();
          }
          effectSlots.clear();
        },
      };
    }

    function collectText(node) {
      if (node == null || typeof node === "boolean") return "";
      if (typeof node === "string" || typeof node === "number") return String(node);
      if (Array.isArray(node)) return node.map(collectText).join(" ");
      if (typeof node === "object" && node.props) return collectText(node.props.children);
      return "";
    }

    function findElements(node, predicate, out = []) {
      if (!node || typeof node !== "object") return out;
      if (Array.isArray(node)) {
        for (const child of node) findElements(child, predicate, out);
        return out;
      }
      if (predicate(node)) out.push(node);
      if (node.props?.children) findElements(node.props.children, predicate, out);
      return out;
    }

    let currentIntegrations = {
      radarr: {
        configured: true,
        reachable: false,
        maintenance: false,
        checked_at: "2026-12-23T10:00:00Z",
        circuit_breaker: { state: "open", failures: 3, threshold: 3, retry_after_seconds: 2 },
      },
    };
    let overviewReloads = 0;
    const baseProps = () => ({
      integrations: currentIntegrations,
      lang: "en",
      onSetIntegrations: (updater) => {
        currentIntegrations =
          typeof updater === "function" ? updater(currentIntegrations) : updater;
      },
      onMarkLoaded: () => {},
      onReloadOverview: () => {
        overviewReloads += 1;
      },
      onToast: () => {},
    });

    const mounted = mountComponent(IntegrationsTab, baseProps());

    // The tab itself never owns a timer; only the isolated badge ticks.
    assert.equal(intervals.size, 0, "IntegrationsTab must not register an interval");
    const [badge] = findElements(mounted.tree, (el) => el.type === BreakerBadge);
    assert.ok(badge, "an open breaker must render BreakerBadge");
    const realNow = Date.now;
    let now = 1_000_000;
    Date.now = () => now;
    try {
      const mountedBadge = mountComponent(BreakerBadge.type, badge.props);
      assert.match(collectText(mountedBadge.tree), /2s/, "initial open breaker countdown must show 2s");
      assert.equal(intervals.size, 1, "active open breaker must register one 1s interval");
      const [activeTimer] = Array.from(intervals.values());
      assert.equal(activeTimer.ms, 1_000);

      now += 1_000;
      activeTimer.fn();
      assert.match(collectText(mountedBadge.tree), /1s/, "countdown must decrement to 1s after 1s");
      assert.equal(intervals.size, 1, "interval must remain active while countdown > 0");

      now += 1_000;
      activeTimer.fn();
      assert.doesNotMatch(collectText(mountedBadge.tree), /\b1s\b|\b2s\b/, "countdown must clear retry seconds at 0");
      assert.equal(intervals.size, 0, "interval must stop when countdown reaches 0");

      // A new open reading restarts the timer; closing the breaker stops it.
      const open = { state: "open", failures: 3, threshold: 3, retry_after_seconds: 10 };
      mountedBadge.rerender({ breaker: open, checkedAt: "2026-12-23T10:01:00Z" });
      assert.match(collectText(mountedBadge.tree), /10s/);
      assert.equal(intervals.size, 1, "new open breaker must restart 1s interval");
      mountedBadge.rerender({
        breaker: { ...open, state: "half_open", retry_after_seconds: 0 },
        checkedAt: "2026-12-23T10:01:05Z",
      });
      assert.equal(intervals.size, 0, "leaving the open state must stop the 1s interval");
      mountedBadge.unmount();
    } finally {
      Date.now = realNow;
    }

    currentIntegrations = {
      radarr: {
        configured: true,
        reachable: true,
        maintenance: false,
        checked_at: "2026-12-23T10:01:05Z",
        circuit_breaker: { state: "closed", failures: 0, threshold: 3, retry_after_seconds: 0 },
      },
    };
    mounted.rerender(baseProps());
    assert.equal(
      findElements(mounted.tree, (el) => el.type === BreakerBadge).length,
      0,
      "a closed breaker must not render BreakerBadge",
    );

    // Force Refresh race guard: an in-flight Test Now finishing after Force Refresh starts must not be overwritten by the slower Force Refresh
    let resolveTest;
    let resolveForce;
    const origTest = apiMod.api.testIntegration;
    const origIntegrations = apiMod.api.integrations;
    apiMod.api.testIntegration = () => new Promise((r) => { resolveTest = r; });
    apiMod.api.integrations = () => new Promise((r) => { resolveForce = r; });

    try {
      const buttons = findElements(mounted.tree, (el) => el.type === "button");
      const forceBtn = buttons.find((b) => collectText(b).includes("Force refresh"));
      const testBtn = buttons.find((b) => collectText(b).includes("Test now"));
      assert.ok(forceBtn && testBtn, "Force refresh and Test now buttons must be present");

      // Start Test Now first, then Force Refresh while Test Now is in flight
      const testPromise = testBtn.props.onClick();
      const forcePromise = forceBtn.props.onClick();

      // While Force Refresh is in flight, Test Now button is disabled
      const buttonsDuringForce = findElements(mounted.tree, (el) => el.type === "button");
      const testBtnDuringForce = buttonsDuringForce.find((b) =>
        collectText(b).includes("Test now") || collectText(b).includes("Testing"),
      );
      assert.equal(testBtnDuringForce?.props.disabled, true, "Test now must be disabled while Force Refresh runs");

      // Newer Test Now resolves first with reachable: true
      resolveTest({
        ok: true,
        service: "radarr",
        configured: true,
        reachable: true,
        maintenance: false,
        latency_ms: 42,
        checked_at: "2026-12-23T10:02:00Z",
        circuit_breaker: { state: "closed", failures: 0, threshold: 3, retry_after_seconds: 0 },
      });
      await testPromise;
      assert.equal(currentIntegrations.radarr.reachable, true);
      assert.equal(currentIntegrations.radarr.latency_ms, 42);
      const reloadsAfterTest = overviewReloads;

      // Slower Force Refresh resolves afterwards with stale reachable: false — must be ignored!
      resolveForce({
        radarr: {
          configured: true,
          reachable: false,
          maintenance: false,
          checked_at: "2026-12-23T10:01:50Z",
          circuit_breaker: { state: "open", failures: 3, threshold: 3, retry_after_seconds: 30 },
        },
      });
      await forcePromise;
      await new Promise((resolve) => setImmediate(resolve)); // let the busy key release
      assert.equal(
        currentIntegrations.radarr.reachable,
        true,
        "stale Force Refresh must not overwrite newer Test Now result",
      );
      assert.equal(currentIntegrations.radarr.latency_ms, 42);
      assert.equal(overviewReloads, reloadsAfterTest, "stale Force Refresh must not trigger duplicate overview reload");

      // Non-stale Force Refresh updates integrations and marks loaded without calling onReloadOverview
      let markLoadedCalls = 0;
      mounted.rerender({
        ...baseProps(),
        onMarkLoaded: () => {
          markLoadedCalls += 1;
        },
      });
      const buttonsAfterRace = findElements(mounted.tree, (el) => el.type === "button");
      const forceBtnClean = buttonsAfterRace.find((b) => collectText(b).includes("Force refresh"));
      assert.ok(forceBtnClean, "Force refresh button must remain available after race");
      const reloadsBeforeCleanForce = overviewReloads;
      const cleanForcePromise = forceBtnClean.props.onClick();
      resolveForce({
        radarr: {
          configured: true,
          reachable: true,
          maintenance: false,
          latency_ms: 19,
          checked_at: "2026-12-23T10:03:00Z",
          circuit_breaker: { state: "closed", failures: 0, threshold: 3, retry_after_seconds: 0 },
        },
      });
      await cleanForcePromise;
      await new Promise((resolve) => setImmediate(resolve)); // let the busy key release
      assert.equal(currentIntegrations.radarr.latency_ms, 19);
      assert.equal(markLoadedCalls, 1, "clean Force Refresh must call onMarkLoaded");
      assert.equal(
        overviewReloads,
        reloadsBeforeCleanForce,
        "clean Force Refresh must not trigger a serial onReloadOverview request",
      );
    } finally {
      apiMod.api.testIntegration = origTest;
      apiMod.api.integrations = origIntegrations;
      mounted.unmount();
    }
  } finally {
    globalThis.setInterval = realSetInterval;
    globalThis.clearInterval = realClearInterval;
    await server.close();
  }
});

test("Admin.tsx subscribes to background SWR cache revalidation for all non-live Admin tabs", () => {
  const admin = readSrc("pages/Admin.tsx");
  const expectedSubscriptions = [
    ["/admin/summary", "applySummary"],
    ["/admin/overview", "applyOverview"],
    ["/admin/escalations", "setEscalations"],
    ["/admin/approvals", "setApprovals"],
    ["/admin/quotas", "setQuotas"],
    ["/admin/shared-mutations", "setMutations"],
    ["/admin/requests", "setRequests"],
    ["/admin/users", "setUsers"],
    ["/admin/plex/libraries", "applyLibrariesResponse"],
  ];

  for (const [endpoint, setter] of expectedSubscriptions) {
    const escaped = endpoint.replace(/\//g, "\\/");
    assert.match(
      admin,
      new RegExp(`subscribeApiCache<[\\s\\S]*?>\\("${escaped}",[\\s\\S]*?${setter}`),
      `Admin.tsx must subscribe to ${endpoint} and update state via ${setter}`,
    );
  }
});

test("non-Streams Admin tabs and handlers never invoke api.adminOverview or loadOverview", () => {
  const admin = readSrc("pages/Admin.tsx");
  const prefetch = readSrc("prefetch.ts");
  const prefetchAdmin = readSrc("prefetchAdmin.ts");

  // Only tab === "streams" may prefetch api.adminOverview; all other Admin tabs prefetch api.adminSummary.
  assert.doesNotMatch(
    prefetch,
    /api\.adminOverview/,
    "prefetch.ts must not call api.adminOverview on /admin boot",
  );
  assert.match(
    prefetchAdmin,
    /function enqueueAdminTabDataTasks[^{]*\{\s*if \(tab === "streams"\) \{\s*tasks\.push\(\s*api\.adminOverview\(\)\.catch\(\(\) => undefined\),\s*api\.adminSessions\(\)\.catch\(\(\) => undefined\),\s*\);\s*return;\s*\}\s*tasks\.push\(api\.adminSummary\(\)\.catch/,
    "prefetchAdmin.ts must prefetch api.adminOverview() + api.adminSessions() only for streams and api.adminSummary() for all other tabs",
  );

  // Every direct call to loadOverview in Admin.tsx must be gated to StreamsTab.
  const nonStreamsHandlers = [
    ["onIntegrationActionComplete", /const onIntegrationActionComplete = useCallback\(([\s\S]*?)\n  \);/],
    ["updateEscalation", /const updateEscalation = useCallback\(([\s\S]*?)\n  \);/],
    ["handleReloadOverview", /const handleReloadOverview = useCallback\(([\s\S]*?)\n  \);/],
    ["handleRefreshDownloads", /const handleRefreshDownloads = useCallback\(([\s\S]*?)\n  \}, \[/],
  ];
  for (const [name, pattern] of nonStreamsHandlers) {
    const match = admin.match(pattern);
    assert.ok(match, `Admin.tsx must define ${name}`);
    assert.doesNotMatch(
      match[1],
      /loadOverview|api\.adminOverview/,
      `${name} must use loadSummary and must not call loadOverview or api.adminOverview`,
    );
  }
});

test("Admin.tsx coordinates Integrations polling (60 req/hr healthy, 360 req/hr outage) without duplicating overview requests", () => {
  const admin = readSrc("pages/Admin.tsx");

  // 1. Integrations state and loadedTabs initialize from overview.services when /status/integrations cache is absent
  assert.match(
    admin,
    /initialCache\.integrations \?\? initialCache\.overview\?\.services \?\? \{\}/,
    "integrations state must initialize from initialCache.integrations ?? initialCache.overview?.services ?? {}",
  );
  assert.match(
    admin,
    /if \(initialCache\.integrations \|\| initialCache\.overview\?\.services\) initial\.add\("integrations"\);/,
    "loadedTabs must include integrations when initialCache.overview?.services is available",
  );

  // 2. loadOverview and /admin/overview subscriber sync integrations and loadedTabs from ov.services
  assert.match(
    admin,
    /subscribeApiCache<AdminOverview>\("\/admin\/overview",[\s\S]*?if \(applyOverview\(ov\)\) \{[\s\S]*?markTabRevalidated\("integrations"\);/,
    "/admin/overview cache subscriber must sync integrations and markTabRevalidated('integrations')",
  );
  assert.match(
    admin,
    /const applyOverview = useCallback\([\s\S]*?applyIntegrations\(ov\.services\);[\s\S]*?const loadOverview = useCallback\([\s\S]*?if \(applyOverview\(ov\)\)/,
    "loadOverview must sync integrations from ov.services",
  );

  // 3. The Integrations tab polls /status/integrations alone: 60s while healthy, 10s during an outage
  assert.match(
    admin,
    /usePolling\(pollLiveTab,\s*\{\s*activeMs:\s*LIVE_ACTIVE_POLL_MS,[\s\S]*?idleMs:\s*tab === "integrations" \? OVERVIEW_POLL_MS : LIVE_IDLE_POLL_MS,\s*isActive:\s*isLiveActive,\s*enabled:\s*isLiveTab && !sessionExpired,\s*\}\)/,
    "a healthy Integrations tab must poll on the 60-second cadence and speed up during outages",
  );
  assert.match(
    admin,
    /else if \(targetTab === "integrations"\) \{[\s\S]*?applyIntegrations\(fresh\);\s*if \(i !== known\) \{\s*setOverview\(\(prev\) => \(prev \? \{ \.\.\.prev, services: i \} : prev\)\);/,
    "loadTab('integrations') must patch overview.services in-place so recovery leaves no stale degraded entries",
  );

  // 4. Reconnect listener reloads only non-live tabs and does not duplicate loadOverview()
  const reconnectMatch = admin.match(
    /useEffect\(\(\) => \{\s*return subscribeApiTransport\(\(event\) => \{([\s\S]*?)\}\);\s*\}, \[[^\]]*\]\);/,
  );
  assert.ok(reconnectMatch, "Admin.tsx must subscribe to subscribeApiTransport reconnect events");
  assert.doesNotMatch(
    reconnectMatch[1],
    /loadOverview|loadSummary/,
    "Admin.tsx reconnect listener must not call loadOverview() or loadSummary() because usePolling owns those reconnects",
  );
});


