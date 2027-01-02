import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { StaticRouter } from "react-router-dom/server.js";
import { createServer } from "vite";

const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const readSrc = (rel) => fs.readFileSync(path.join(frontendRoot, "src", rel), "utf8");

const depsChanged = (prev, next) =>
  !prev || !next || prev.length !== next.length || prev.some((v, i) => !Object.is(v, next[i]));

/** Runs a hook or component through a minimal dispatcher; re-renders on setState. */
function mount(fn, ...initialArgs) {
  const internals = React.__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED;
  const slots = [];
  const cleanups = new Map();
  let args = initialArgs;
  let cursor = 0;
  let pending = [];
  let renders = 0;
  let result;
  const memo = (factory, deps) => {
    const i = cursor++;
    if (!slots[i] || depsChanged(slots[i].deps, deps)) slots[i] = { value: factory(), deps };
    return slots[i].value;
  };
  const dispatcher = {
    useState(initial) {
      const i = cursor++;
      if (!(i in slots)) slots[i] = typeof initial === "function" ? initial() : initial;
      return [
        slots[i],
        (next) => {
          const value = typeof next === "function" ? next(slots[i]) : next;
          if (Object.is(value, slots[i])) return;
          slots[i] = value;
          render();
        },
      ];
    },
    useRef(initial) {
      const i = cursor++;
      return (slots[i] ??= { current: initial });
    },
    useMemo: memo,
    useCallback: (cb, deps) => memo(() => cb, deps),
    useContext: (ctx) => ctx._currentValue,
    useEffect(create, deps) {
      const i = cursor++;
      if (!slots[i] || depsChanged(slots[i], deps)) {
        slots[i] = deps;
        pending.push([i, create]);
      }
    },
  };
  dispatcher.useLayoutEffect = dispatcher.useEffect;
  function render() {
    cursor = 0;
    pending = [];
    renders += 1;
    const previous = internals.ReactCurrentDispatcher.current;
    internals.ReactCurrentDispatcher.current = dispatcher;
    try {
      result = fn(...args);
    } finally {
      internals.ReactCurrentDispatcher.current = previous;
    }
    for (const [i, create] of pending) {
      cleanups.get(i)?.();
      cleanups.set(i, create());
    }
  }
  render();
  return {
    get result() {
      return result;
    },
    get renders() {
      return renders;
    },
    rerender(...next) {
      args = next;
      render();
    },
    unmount() {
      for (const cleanup of cleanups.values()) cleanup?.();
    },
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

let server;
let i18n;
let load;

before(async () => {
  server = await createServer({
    root: frontendRoot,
    server: { middlewareMode: true, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true },
    appType: "custom",
    logLevel: "silent",
  });
  load = (rel) => server.ssrLoadModule(`./src/${rel}`);
  i18n = (await load("i18n.ts")).default;
  await i18n.changeLanguage("en");
});
after(() => server.close());

describe("usePerKeyBusy", () => {
  it("keeps overlapping rows independent and ignores a repeat on the same row", async () => {
    const { usePerKeyBusy } = await load("hooks/usePerKeyBusy.ts");
    const hook = mount(usePerKeyBusy);
    const a = deferred();
    const b = deferred();
    let repeats = 0;

    const runA = hook.result.runWithKey(1, () => a.promise);
    const runB = hook.result.runWithKey("b", () => b.promise);
    assert.equal(await hook.result.runWithKey(1, () => (repeats += 1)), undefined);
    assert.equal(repeats, 0);
    assert.ok(hook.result.isBusy(1) && hook.result.isBusy("1") && hook.result.isBusy("b"));

    a.resolve("done");
    assert.equal(await runA, "done");
    assert.equal(hook.result.isBusy(1), false);
    assert.equal(hook.result.isBusy("b"), true, "finishing one row must not unlock another");
    assert.equal(hook.result.hasAnyBusy, true);

    b.reject(new Error("nope"));
    await assert.rejects(runB, /nope/);
    assert.equal(hook.result.hasAnyBusy, false);
  });

  it("does not set state after unmount", async () => {
    const { usePerKeyBusy } = await load("hooks/usePerKeyBusy.ts");
    const hook = mount(usePerKeyBusy);
    const a = deferred();
    const run = hook.result.runWithKey("a", () => a.promise);
    const renders = hook.renders;
    hook.unmount();
    a.resolve();
    await run;
    assert.equal(hook.renders, renders);
  });
});

describe("useVisibilityCountdown", () => {
  it("stops ticking while hidden and resumes from the deadline", async () => {
    const { useVisibilityCountdown } = await load("hooks/useVisibilityCountdown.ts");
    const real = {
      now: Date.now,
      set: globalThis.setInterval,
      clear: globalThis.clearInterval,
      document: globalThis.document,
    };
    const timers = new Map();
    const listeners = new Set();
    let nextId = 1;
    let now = 50_000;
    Date.now = () => now;
    globalThis.setInterval = (fn) => (timers.set(nextId, fn), nextId++);
    globalThis.clearInterval = (id) => timers.delete(id);
    globalThis.document = {
      visibilityState: "visible",
      addEventListener: (_, fn) => listeners.add(fn),
      removeEventListener: (_, fn) => listeners.delete(fn),
    };
    const setVisibility = (state) => {
      globalThis.document.visibilityState = state;
      for (const fn of [...listeners]) fn();
    };
    const tick = () => [...timers.values()].forEach((fn) => fn());

    try {
      const hook = mount(useVisibilityCountdown, now + 30_000);
      assert.equal(hook.result, 30);
      now += 1_000;
      tick();
      assert.equal(hook.result, 29);

      setVisibility("hidden");
      assert.equal(timers.size, 0, "no background ticks");
      now += 20_000;
      setVisibility("visible");
      assert.equal(hook.result, 9, "resyncs from the deadline, not from missed ticks");
      assert.equal(timers.size, 1);

      setVisibility("hidden");
      now += 60_000;
      setVisibility("visible");
      assert.equal(hook.result, 0);
      assert.equal(timers.size, 0, "an expired countdown must not restart");

      hook.rerender(now + 5_000);
      assert.equal(hook.result, 5);
      assert.equal(timers.size, 1);
      hook.rerender(null);
      assert.equal(hook.result, 0);
      assert.equal(timers.size + listeners.size, 0);
      hook.unmount();
    } finally {
      Date.now = real.now;
      globalThis.setInterval = real.set;
      globalThis.clearInterval = real.clear;
      if (real.document === undefined) delete globalThis.document;
      else globalThis.document = real.document;
    }
  });
});

describe("shareStructure", () => {
  it("returns the previous reference when equal and reuses unchanged branches otherwise", async () => {
    const { shareStructure } = await load("pages/admin/structuralShare.ts");
    const prev = { plex: { ok: true, breaker: { n: 0 } }, disks: [{ p: "C" }, { p: "D" }] };
    assert.equal(shareStructure(prev, structuredClone(prev)), prev);

    const next = structuredClone(prev);
    next.disks[1].p = "E";
    const shared = shareStructure(prev, next);
    assert.deepEqual(shared, next);
    assert.notEqual(shared, prev);
    assert.equal(shared.plex, prev.plex);
    assert.equal(shared.disks[0], prev.disks[0]);

    assert.deepEqual(shareStructure(prev, { plex: prev.plex }), { plex: prev.plex });
    assert.deepEqual(shareStructure([1, 2], [1]), [1]);
    assert.deepEqual(shareStructure({ a: undefined }, { b: undefined }), { b: undefined });
    assert.equal(shareStructure({ a: 1 }, null), null);
  });
});

describe("NowStrip", () => {
  const render = async (lang, props) => {
    const { NowStrip } = await load("pages/admin/NowStrip.tsx");
    await i18n.changeLanguage(lang);
    try {
      return renderToStaticMarkup(
        React.createElement(NowStrip, { activeTab: "users", onSelect() {}, ...props }),
      );
    } finally {
      await i18n.changeLanguage("en");
    }
  };

  it("shows four 44px+ jump buttons, toned only when there is something to see", async () => {
    const html = await render("en", {
      escalations: 2,
      approvals: 0,
      streams: 3,
      stuckDownloads: 1,
      activeTab: "streams",
    });
    const buttons = html.match(/<button[\s\S]*?<\/button>/g);
    assert.equal(buttons.length, 4);
    for (const button of buttons) assert.match(button, /min-h-\[52px\]/);
    assert.match(buttons[0], /bg-warning[\s\S]*Escalations/);
    assert.match(buttons[1], /bg-surface-2[\s\S]*Approvals/);
    assert.match(buttons[2], /aria-current="page"[\s\S]*bg-info[\s\S]*Active streams/);
    assert.match(buttons[3], /bg-danger[\s\S]*Downloads · Stuck/);
    assert.match(html, /aria-label="3 items need attention"/, "streams are not attention items");
  });

  it("never presents an unavailable or unloaded source as zero, and wraps Greek labels", async () => {
    const html = await render("el", { stuckDownloads: 0, downloadsUnavailable: true });
    assert.ok(html.includes(i18n.getFixedT("el")("admin.unavailable")));
    assert.doesNotMatch(html, />0</);
    assert.doesNotMatch(html, /truncate|whitespace-nowrap/);
  });

  it("jumps to the section that was tapped", async () => {
    const { NowStrip } = await load("pages/admin/NowStrip.tsx");
    const picked = [];
    const strip = mount(NowStrip.type, { activeTab: "users", onSelect: (tab) => picked.push(tab) });
    const visit = (node) => {
      if (Array.isArray(node)) return node.forEach(visit);
      if (!node?.props) return;
      if (node.type === "button") node.props.onClick();
      visit(node.props.children);
    };
    visit(strip.result);
    assert.deepEqual(picked, ["escalations", "approvals", "streams", "downloads"]);
  });
});

describe("StreamsTab health hero", () => {
  const load0 = {
    available: true,
    stream_count: 0,
    direct_play_count: 0,
    transcode_count: 0,
    total_bandwidth_mbps: 0,
    buffering_count: 0,
    load: "light",
  };
  const sessions = (telemetry_state) => ({
    available: true,
    sessions: [],
    server_load: { ...load0, telemetry_state },
  });
  const base = { overview: null, hasStreamsError: false, retrying: false, onRetry() {} };

  it("announces transitions once, stays silent on polls, and leaves outages to role=alert", async () => {
    const { default: StreamsTab } = await load("pages/admin/StreamsTab.tsx");
    const { LiveAnnouncerProvider } = await load("components/LiveAnnouncer.tsx");
    const { UNSAFE_NavigationContext, UNSAFE_LocationContext, UNSAFE_RouteContext } =
      await import("react-router-dom");
    // Drive the component directly: contexts are read through _currentValue.
    const spoken = [];
    const announcer = { announce: (text) => spoken.push(text) };
    const provider = mount(LiveAnnouncerProvider, { children: null }).result;
    const announcerCtx = provider.type._context;
    const contexts = [
      [announcerCtx, announcer],
      [UNSAFE_NavigationContext, { basename: "/", navigator: {}, future: {} }],
      [UNSAFE_LocationContext, { location: { pathname: "/admin" } }],
      [UNSAFE_RouteContext, { outlet: null, matches: [], isDataRoute: false }],
    ];
    const saved = contexts.map(([ctx]) => ctx._currentValue);
    contexts.forEach(([ctx, value]) => (ctx._currentValue = value));
    try {
      const tab = mount(StreamsTab, { ...base, sessionsData: sessions("online") });
      tab.rerender({ ...base, sessionsData: sessions("online") });
      assert.deepEqual(spoken, [], "mount and unchanged polls stay silent");

      tab.rerender({ ...base, sessionsData: sessions("degraded") });
      tab.rerender({ ...base, sessionsData: sessions("degraded") });
      assert.equal(spoken.length, 1);
      assert.match(spoken[0], /busy/i);

      tab.rerender({ ...base, sessionsData: sessions("error") });
      assert.equal(spoken.length, 1, "role=alert already speaks the outage");
      tab.rerender({ ...base, sessionsData: sessions("online") });
      assert.equal(spoken.length, 2, "recovery is announced");
    } finally {
      contexts.forEach(([ctx], i) => (ctx._currentValue = saved[i]));
    }
  });

  const render = async (props) => {
    const { default: StreamsTab } = await load("pages/admin/StreamsTab.tsx");
    return renderToStaticMarkup(
      React.createElement(
        StaticRouter,
        { location: "/admin" },
        React.createElement(StreamsTab, { ...base, ...props }),
      ),
    );
  };

  it("keeps counts and service chips outside the live region", async () => {
    const html = await render({
      sessionsData: sessions("online"),
      overview: { services: { plex: { configured: true, reachable: true } }, disks: [] },
    });
    assert.match(html, /role="status" aria-live="off"/);
    assert.doesNotMatch(html, /role="alert"/);
    const outage = await render({ sessionsData: sessions("error") });
    const region = outage.match(/role="alert"[^>]*>([\s\S]*?)<\/h2>/);
    assert.ok(region);
    assert.doesNotMatch(region[1], /<button|Retry/);
  });

  it("reports a failed refresh once, in the hero, and never beside an all-good verdict", async () => {
    const html = await render({
      sessionsData: sessions("online"),
      hasStreamsError: true,
      streamsErrorMessage: "Could not load live streams.",
    });
    assert.equal((html.match(/role="alert"/g) ?? []).length, 1);
    assert.ok(html.includes("Could not load live streams."));
    assert.doesNotMatch(html, /All systems operational|No active streams/);
  });

  it("shows no verdict before the first response, but does say so when offline", async () => {
    assert.doesNotMatch(await render({ sessionsData: null }), /role="alert"/);
    assert.match(await render({ sessionsData: null, offline: true }), /role="alert"/);
  });

  it("tolerates partial or missing arr_health, sessions, and session.diagnosis fields", async () => {
    const html = await render({
      overview: { services: { plex: { configured: true, reachable: true } }, arr_health: {} },
      sessionsData: {
        available: true,
        sessions: [{ session_key: "s1", user: "nikos", title: "Dune", progress_percent: 42 }],
        server_load: load0,
      },
    });
    assert.ok(html.includes("Dune"));
    assert.ok(html.includes("nikos"));
  });
});

describe("Admin offline guards and tokens", () => {
  const guard = {
    offline: true,
    hint: "h",
    hintText: "h",
    hintId: "hint-1",
    getActionProps: () => ({
      disabled: true,
      "aria-disabled": true,
      title: "h",
      "aria-describedby": "hint-1",
    }),
  };

  it("disables approval, revert and permission controls offline and points at the hint", async () => {
    const approvals = (await load("pages/admin/ApprovalsTab.tsx")).default;
    const mutations = (await load("pages/admin/MutationsTab.tsx")).default;
    const integrations = (await load("pages/admin/IntegrationsTab.tsx")).default;
    const users = (await load("pages/admin/UsersTab.tsx")).default;
    const noop = () => {};
    const shared = { lang: "en", offlineGuard: guard, onToast: noop, onRequestConfirm: noop };
    const cases = [
      [approvals, { approvals: [{ id: "1", title: "Dune", media_type: "movie", status: "pending" }], approvalsConfigured: true }],
      [mutations, { mutations: [{ id: 1, kind: "subtitle_timing", title: "Dune", username: "a", detail: {}, created_at: null }] }],
      [integrations, { integrations: { plex: { configured: true, reachable: true } }, onSetIntegrations: noop }],
      [users, { users: [{ id: 1, username: "a", role: "user", can_request: true, linked: {} }], libraries: [], selectedLibs: new Set(), librariesError: null }],
    ];
    for (const [Tab, props] of cases) {
      const html = renderToStaticMarkup(React.createElement(Tab, { ...shared, ...props }));
      const buttons = html.match(/<button[^>]*>/g);
      assert.ok(buttons.length > 0);
      for (const button of buttons) assert.match(button, /disabled=""/, button);
      assert.match(html, /aria-describedby="hint-1"/);
    }
  });

  it("renders the hint the guard points at and one snapshot notice in Admin", () => {
    const admin = readSrc("pages/Admin.tsx");
    assert.match(admin, /<p id=\{offlineGuard\.hintId\}/);
    assert.match(admin, /<SnapshotFreshnessNotice savedAt=\{snapshots\.savedAt\(tab\)\} \/>/);
    assert.ok(admin.indexOf("<NowStrip") < admin.indexOf("<AdminPanelContainer isDesktop"));
  });

  it("references only custom properties that index.css defines", () => {
    const css = readSrc("index.css");
    const files = [
      "pages/Admin.tsx",
      ...fs
        .readdirSync(path.join(frontendRoot, "src/pages/admin"))
        .map((name) => `pages/admin/${name}`),
    ];
    for (const file of files) {
      for (const [, name] of readSrc(file).matchAll(/var\((--[\w-]+)/g)) {
        assert.ok(css.includes(`${name}:`), `${file} uses undefined ${name}`);
      }
    }
  });
});
