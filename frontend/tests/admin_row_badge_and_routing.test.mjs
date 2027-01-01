import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { createServer } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.resolve(__dirname, "../src");

if (!globalThis.document) {
  globalThis.document = {
    hidden: false,
    visibilityState: "visible",
    documentElement: { lang: "en" },
    addEventListener() {},
    removeEventListener() {},
  };
}
if (!globalThis.window) {
  globalThis.window = globalThis;
}
if (typeof globalThis.window.addEventListener !== "function") {
  globalThis.window.addEventListener = () => {};
}
if (typeof globalThis.window.removeEventListener !== "function") {
  globalThis.window.removeEventListener = () => {};
}
if (typeof globalThis.window.matchMedia !== "function") {
  globalThis.window.matchMedia = () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
  });
}

const ReactInternals = React.__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED;

function depsChanged(prev, next) {
  if (!prev || !next) return true;
  if (prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i++) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

function renderHook(hookFn, initialProps) {
  const states = [];
  const effects = [];
  let cursor = 0;
  let currentProps = initialProps;
  let result;
  let pendingRerender = false;
  let unmounted = false;

  const scheduleRerender = () => {
    if (unmounted || pendingRerender) return;
    pendingRerender = true;
    queueMicrotask(() => {
      pendingRerender = false;
      if (!unmounted) render();
    });
  };

  const dispatcher = {
    useState(initial) {
      const idx = cursor++;
      if (!(idx in states)) {
        states[idx] = typeof initial === "function" ? initial() : initial;
      }
      const setState = (next) => {
        const value = typeof next === "function" ? next(states[idx]) : next;
        if (!Object.is(value, states[idx])) {
          states[idx] = value;
          scheduleRerender();
        }
      };
      return [states[idx], setState];
    },
    useRef(initial) {
      const idx = cursor++;
      if (!(idx in states)) {
        states[idx] = { current: initial };
      }
      return states[idx];
    },
    useCallback(fn, deps) {
      const idx = cursor++;
      const prev = states[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        states[idx] = { fn, deps };
      }
      return states[idx].fn;
    },
    useMemo(factory, deps) {
      const idx = cursor++;
      const prev = states[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        states[idx] = { value: factory(), deps };
      }
      return states[idx].value;
    },
    useEffect(create, deps) {
      const idx = cursor++;
      effects.push({ idx, create, deps });
    },
  };

  const effectSlots = new Map();

  function render() {
    cursor = 0;
    effects.length = 0;
    const prevDispatcher = ReactInternals.ReactCurrentDispatcher.current;
    ReactInternals.ReactCurrentDispatcher.current = dispatcher;
    try {
      result = hookFn(currentProps);
    } finally {
      ReactInternals.ReactCurrentDispatcher.current = prevDispatcher;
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
    get current() {
      return result;
    },
    rerender(nextProps) {
      currentProps = nextProps;
      render();
    },
    unmount() {
      unmounted = true;
      for (const slot of effectSlots.values()) {
        if (slot.cleanup) slot.cleanup();
      }
      effectSlots.clear();
    },
  };
}

const flushMicrotasks = async (rounds = 6) => {
  for (let i = 0; i < rounds; i++) {
    await new Promise((r) => queueMicrotask(r));
  }
};

let server;
let apiMod;
let layoutMod;
let accountMod;
let adminMod;
let i18n;

before(async () => {
  server = await createServer({
    server: { middlewareMode: true },
    appType: "custom",
    logLevel: "error",
  });
  apiMod = await server.ssrLoadModule("./src/api.ts");
  layoutMod = await server.ssrLoadModule("./src/components/Layout.tsx");
  accountMod = await server.ssrLoadModule("./src/pages/Account.tsx");
  adminMod = await server.ssrLoadModule("./src/pages/Admin.tsx");
  const i18nMod = await server.ssrLoadModule("./src/i18n.ts");
  i18n = i18nMod.default;
});

after(async () => {
  await server?.close();
});

function makeOverview(openEscalations, pendingApprovals) {
  return {
    open_escalations: openEscalations,
    unresolved_escalations: openEscalations,
    pending_approvals: pendingApprovals,
    stuck_downloads: 0,
    active_streams: 0,
    services: {},
    disks: [],
    arr_health: { radarr: [], sonarr: [] },
  };
}

describe("useAdminAttentionCounts shared cache hook", () => {
  let fetchCalls;

  beforeEach(() => {
    apiMod.clearApiCache();
    fetchCalls = [];
    globalThis.fetch = async (url) => {
      fetchCalls.push(url);
      throw new Error(`Unexpected network fetch: ${url}`);
    };
  });

  it("exposes openEscalations, pendingApprovals, and total from /admin/attention cache (and /admin/overview sync) without polling", async () => {
    apiMod.setApiCache("/admin/attention", { open_escalations: 0, pending_approvals: 1 });

    const hook = renderHook(({ enabled }) => layoutMod.useAdminAttentionCounts(enabled), {
      enabled: true,
    });

    assert.deepEqual(hook.current, {
      openEscalations: 0,
      pendingApprovals: 1,
      total: 1,
    });
    assert.equal(fetchCalls.length, 0, "useAdminAttentionCounts must not trigger network fetches");

    // Live /admin/overview cache write propagates into /admin/attention without extra API calls
    apiMod.setApiCache("/admin/overview", makeOverview(1, 2));
    await flushMicrotasks();
    assert.deepEqual(hook.current, {
      openEscalations: 1,
      pendingApprovals: 2,
      total: 3,
    });
    assert.equal(fetchCalls.length, 0);

    // Clearing cache resets counts to zero
    apiMod.clearApiCache();
    await flushMicrotasks();
    assert.deepEqual(hook.current, {
      openEscalations: 0,
      pendingApprovals: 0,
      total: 0,
    });

    // Disabled hook always returns zeroes even when cache is populated
    apiMod.setApiCache("/admin/attention", { open_escalations: 2, pending_approvals: 3 });
    hook.rerender({ enabled: false });
    await flushMicrotasks();
    assert.deepEqual(hook.current, {
      openEscalations: 0,
      pendingApprovals: 0,
      total: 0,
    });

    hook.unmount();
  });
});

describe("AccountPage Admin row target and localized breakdown", () => {
  it("routes to /admin?tab=approvals only when escalations === 0 and approvals > 0", () => {
    assert.equal(accountMod.getAdminRowTarget(0, 1), "/admin?tab=approvals");
    assert.equal(accountMod.getAdminRowTarget(0, 4), "/admin?tab=approvals");
    assert.equal(accountMod.getAdminRowTarget(1, 2), "/admin");
    assert.equal(accountMod.getAdminRowTarget(1, 0), "/admin");
    assert.equal(accountMod.getAdminRowTarget(0, 0), "/admin");
  });

  it("formats localized EN and EL subtitles and falls back to static subtitle when counts are 0", () => {
    const tEn = i18n.getFixedT("en");
    const tEl = i18n.getFixedT("el");

    assert.equal(
      accountMod.formatAdminRowSubtitle(0, 0, tEn),
      "Reports, server health, requests and users",
    );
    assert.equal(accountMod.formatAdminRowSubtitle(0, 1, tEn), "1 pending approval");
    assert.equal(accountMod.formatAdminRowSubtitle(0, 3, tEn), "3 pending approvals");
    assert.equal(accountMod.formatAdminRowSubtitle(1, 0, tEn), "1 escalation");
    assert.equal(accountMod.formatAdminRowSubtitle(2, 0, tEn), "2 escalations");
    assert.equal(
      accountMod.formatAdminRowSubtitle(1, 2, tEn),
      "1 escalation · 2 pending approvals",
    );

    assert.equal(
      accountMod.formatAdminRowSubtitle(0, 0, tEl),
      "Αναφορές, server, αιτήματα και χρήστες",
    );
    assert.equal(accountMod.formatAdminRowSubtitle(0, 1, tEl), "1 προς έγκριση");
    assert.equal(accountMod.formatAdminRowSubtitle(1, 0, tEl), "1 αναφορά");
    assert.equal(accountMod.formatAdminRowSubtitle(2, 0, tEl), "2 αναφορές");
    assert.equal(accountMod.formatAdminRowSubtitle(1, 2, tEl), "1 αναφορά · 2 προς έγκριση");
  });

  it("renders LinkRow with CountBadge when attention count > 0 and omits it when 0", () => {
    const accountSource = fs.readFileSync(path.join(srcDir, "pages/Account.tsx"), "utf8");
    assert.match(
      accountSource,
      /useAdminAttentionCounts\(isAdmin\)/,
      "AccountPage must read live counts from useAdminAttentionCounts without polling",
    );
    assert.doesNotMatch(
      accountSource,
      /usePolling|adminOverview/,
      "AccountPage must not start its own /admin/overview polling loop",
    );
    assert.match(
      accountSource,
      /<CountBadge[\s\S]*?count=\{badge\.count\}[\s\S]*?label=\{badge\.label\}/,
      "LinkRow must render the shared CountBadge component in its trailing slot",
    );

    // Verify CountBadge markup inside a MemoryRouter link context
    const badgeHtml = renderToStaticMarkup(
      React.createElement(
        MemoryRouter,
        null,
        React.createElement(layoutMod.CountBadge, {
          count: 1,
          label: "1 item needs attention",
          className: "shrink-0 !shadow-none",
        }),
      ),
    );
    assert.match(badgeHtml, /role="status"/);
    assert.match(badgeHtml, /aria-label="1 item needs attention"/);
    assert.match(badgeHtml, />1<\/span>/);
  });
});

describe("AdminPage smart approval routing", () => {
  it("shouldAutoRouteToApprovals returns true only when open_escalations === 0 and pending_approvals > 0", () => {
    assert.equal(adminMod.shouldAutoRouteToApprovals(null), false);
    assert.equal(adminMod.shouldAutoRouteToApprovals(undefined), false);
    assert.equal(adminMod.shouldAutoRouteToApprovals(makeOverview(0, 0)), false);
    assert.equal(adminMod.shouldAutoRouteToApprovals(makeOverview(0, 1)), true);
    assert.equal(adminMod.shouldAutoRouteToApprovals(makeOverview(0, 5)), true);
    assert.equal(adminMod.shouldAutoRouteToApprovals(makeOverview(1, 1)), false);
    assert.equal(adminMod.shouldAutoRouteToApprovals(makeOverview(2, 0)), false);
  });

  it("preserves explicit ?tab= params and manual tab picks while auto-routing untargeted /admin visits", () => {
    const adminSource = fs.readFileSync(path.join(srcDir, "pages/Admin.tsx"), "utf8");
    assert.match(
      adminSource,
      /const hasExplicitInitialTab = Boolean\(initialTabParam && VALID_TABS\.includes\(initialTabParam\)\);/,
      "AdminPage must detect explicit valid ?tab= params on mount",
    );
    assert.match(
      adminSource,
      /const autoRoutedRef = useRef\(hasExplicitInitialTab\);/,
      "AdminPage must disable auto-routing when an explicit ?tab= param is present",
    );
    assert.match(
      adminSource,
      /const selectTab = useCallback\(\s*\(next: Tab\) => \{[\s\S]*?userPickedTabRef\.current = true;/,
      "Manual tab selection must prevent subsequent auto-routing overrides",
    );
    assert.match(
      adminSource,
      /shouldAutoRouteToApprovals\(\s*initialCache\.summary \?\? initialCache\.overview \?\? initialCache\.attention,?\s*\)/,
      "AdminPage must fall back to cached /admin/attention counts on mount when /admin/summary and /admin/overview are not cached",
    );
    assert.match(
      adminSource,
      /if \(!shellSummary \|\| autoRoutedRef\.current \|\| userPickedTabRef\.current\) return;[\s\S]*?if \(shouldAutoRouteToApprovals\(shellSummary\)\)[\s\S]*?setTab\("approvals"\)[\s\S]*?next\.set\("tab", "approvals"\)/,
      "AdminPage must switch untargeted visits to approvals and sync the query param once summary shows only pending approvals",
    );
  });

  it("auto-routes immediately to approvals on mount when only /admin/attention is cached with 0 escalations and pending approvals", () => {
    apiMod.clearApiCache();
    apiMod.setApiCache("/admin/attention", { open_escalations: 0, pending_approvals: 2 });
    assert.equal(apiMod.peekApiCache("/admin/overview"), undefined);
    assert.equal(
      adminMod.shouldAutoRouteToApprovals(
        apiMod.peekApiCache("/admin/overview") ?? apiMod.peekApiCache("/admin/attention"),
      ),
      true,
    );
  });
});
