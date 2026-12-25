import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import React from "react";
import { createServer } from "vite";

// A hub restart makes requests fail while the device itself stays online, so
// no browser "online" event ever arrives. These tests cover the way back.

const docListeners = new Set();
globalThis.window = globalThis;
globalThis.document = {
  hidden: false,
  documentElement: { lang: "en" },
  addEventListener: (type, fn) => type === "visibilitychange" && docListeners.add(fn),
  removeEventListener: (type, fn) => docListeners.delete(fn),
};
const store = new Map();
globalThis.localStorage = {
  get length() {
    return store.size;
  },
  key: (i) => [...store.keys()][i] ?? null,
  getItem: (k) => store.get(k) ?? null,
  setItem: (k, v) => void store.set(k, String(v)),
  removeItem: (k) => void store.delete(k),
};
globalThis.sessionStorage = globalThis.localStorage;

let clock = 1_700_000_000_000;
let nextId = 1;
const timers = new Map();
const real = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, now: Date.now };

async function flush() {
  for (let i = 0; i < 6; i++) await new Promise((resolve) => setImmediate(resolve));
}

async function advance(ms) {
  const target = clock + ms;
  for (;;) {
    const due = [...timers.entries()].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
    if (!due) break;
    timers.delete(due[0]);
    clock = due[1].at;
    due[1].fn();
    await flush();
  }
  clock = target;
  await flush();
}

/** Run one hook that only needs refs and effects. Returns its cleanup. */
function mount(hook) {
  const internals = React.__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED;
  const cleanups = [];
  const previous = internals.ReactCurrentDispatcher.current;
  const effects = [];
  internals.ReactCurrentDispatcher.current = {
    useRef: (initial) => ({ current: initial }),
    useEffect: (create) => effects.push(create),
  };
  try {
    hook();
  } finally {
    internals.ReactCurrentDispatcher.current = previous;
  }
  for (const create of effects) cleanups.push(create());
  return () => cleanups.forEach((fn) => fn?.());
}

let server;
let api;
let usePolling;
let useReconnectCheck;
let offlineStore;

before(async () => {
  server = await createServer({
    server: { middlewareMode: true, hmr: false },
    appType: "custom",
    logLevel: "silent",
  });
  api = await server.ssrLoadModule("./src/api.ts");
  ({ usePolling } = await server.ssrLoadModule("./src/hooks/usePolling.ts"));
  ({ useReconnectCheck } = await server.ssrLoadModule("./src/hooks/useReconnectCheck.ts"));
  offlineStore = await server.ssrLoadModule("./src/utils/offlineStore.ts");
  globalThis.setTimeout = (fn, ms = 0) => {
    timers.set(nextId, { fn, at: clock + ms });
    return nextId++;
  };
  globalThis.clearTimeout = (id) => void timers.delete(id);
  Date.now = () => clock;
});

after(async () => {
  globalThis.setTimeout = real.setTimeout;
  globalThis.clearTimeout = real.clearTimeout;
  Date.now = real.now;
  await server?.close();
});

async function loseHub() {
  globalThis.fetch = async () => {
    throw new TypeError("connection refused");
  };
  await api.api.me().catch(() => {});
  assert.equal(api.isTransportOffline(), true);
}

describe("recovering from an unreachable hub", () => {
  it("runs the first poll offline, pauses, then polls once on reconnect and resumes", async () => {
    await loseHub();
    let polls = 0;
    const unmount = mount(() => usePolling(async () => void polls++, { activeMs: 10_000 }));
    await flush();
    assert.equal(polls, 1, "the first poll must run, or pages wait on their spinner forever");

    await advance(60_000);
    assert.equal(polls, 1, "scheduled polls pause while the hub cannot be reached");

    api.emitConnectivityRecovery();
    await flush();
    assert.equal(polls, 2, "a reconnect reloads once");
    await advance(10_000);
    assert.equal(polls, 3, "and the normal cadence resumes");
    unmount();
  });

  it("keeps asking the hub while offline and visible, and only then", async () => {
    let checks = 0;
    const refresh = async () => void checks++;
    const idle = mount(() => useReconnectCheck(false, refresh));
    await advance(60_000);
    assert.equal(checks, 0, "no checks while online");
    idle();

    const unmount = mount(() => useReconnectCheck(true, refresh));
    await advance(30_000);
    assert.equal(checks, 3, "one check every 10 seconds");

    document.hidden = true;
    for (const fn of docListeners) fn();
    await advance(60_000);
    assert.equal(checks, 3, "a hidden tab rests");

    document.hidden = false;
    for (const fn of docListeners) fn();
    await flush();
    assert.equal(checks, 4, "coming back checks straight away");

    unmount();
    await advance(60_000);
    assert.equal(checks, 4);
  });

  it("moves an unchanged snapshot's saved time forward at most once a minute", () => {
    offlineStore.saveOfflineUser({ id: 1, username: "alex", role: "user", locale: "en", can_request: true });
    const data = { requests: [] };
    offlineStore.saveOfflineApiResponse("/requests/me", data);
    const savedAt = () => offlineStore.readOfflineApiSnapshot("/requests/me").savedAt;
    const first = savedAt();

    clock += 30_000;
    offlineStore.touchOfflineApiResponse("/requests/me", data);
    assert.equal(savedAt(), first, "no rewrite within the minute");

    clock += 31_000;
    offlineStore.touchOfflineApiResponse("/requests/me", data);
    assert.equal(savedAt(), clock);
  });

  it("reloads Requests supplementary fetches on reconnect, aborts superseded controllers, and skips when sessionExpired", async () => {
    const fetchCalls = [];
    const active = new Set();
    const realFetch = globalThis.fetch;

    globalThis.fetch = (url, init = {}) => {
      const signal = init.signal;
      let resolveFetch;
      const entry = {
        url: String(url),
        signal,
        settled: false,
        resolve(body) {
          if (entry.settled) return;
          entry.settled = true;
          active.delete(entry);
          resolveFetch({
            ok: true,
            status: 200,
            statusText: "OK",
            async json() {
              return body;
            },
          });
        },
      };
      fetchCalls.push(entry);
      active.add(entry);
      return new Promise((resolve, reject) => {
        resolveFetch = resolve;
        const onAbort = () => {
          if (entry.settled) return;
          entry.settled = true;
          active.delete(entry);
          const err = new Error("The operation was aborted.");
          err.name = "AbortError";
          reject(err);
        };
        if (signal?.aborted) {
          onAbort();
          return;
        }
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    };

    try {
      api.clearApiCache();
      let errors = 0;

      const mountSupplementary = (sessionExpired) =>
        mount(() => {
          React.useEffect(() => {
            if (sessionExpired) return;
            let controller = new AbortController();
            const loadSupplementary = (signal) => {
              void api.api.mySubtitles({ readOnly: true, signal }).catch((err) => {
                if (!api.isAbortError(err)) errors += 1;
              });
              void api.api.leavingSoon({ signal }).catch((err) => {
                if (!api.isAbortError(err)) errors += 1;
              });
            };
            loadSupplementary(controller.signal);

            const unsubscribeTransport = api.subscribeApiTransport((event) => {
              if (event.type !== "reconnect") return;
              controller?.abort();
              controller = new AbortController();
              loadSupplementary(controller.signal);
            });

            return () => {
              unsubscribeTransport();
              controller?.abort();
              controller = null;
            };
          }, [sessionExpired]);
        });

      // 1. When sessionExpired is true, neither mount nor reconnect fires requests
      const unmountExpired = mountSupplementary(true);
      api.emitConnectivityRecovery();
      await flush();
      assert.equal(fetchCalls.length, 0, "sessionExpired must suppress mount and reconnect supplementary fetches");
      unmountExpired();

      // 2. When authenticated, mount starts both fetches; reconnect aborts prior controller and reruns both
      const unmountActive = mountSupplementary(false);
      await flush();
      assert.equal(fetchCalls.length, 2, "mount must fire /subtitles/me?read_only=true and /requests/leaving-soon");
      assert.equal(active.size, 2);

      api.emitConnectivityRecovery();
      await flush();
      assert.equal(fetchCalls[0].signal.aborted, true, "reconnect must abort prior mySubtitles fetch");
      assert.equal(fetchCalls[1].signal.aborted, true, "reconnect must abort prior leavingSoon fetch");
      assert.equal(fetchCalls.length, 4, "reconnect must rerun both supplementary fetches");
      assert.equal(active.size, 2);

      // 3. Unmount aborts active reconnect fetches and unsubscribes from future reconnect events
      unmountActive();
      await flush();
      assert.equal(fetchCalls[2].signal.aborted, true, "unmount must abort mySubtitles fetch");
      assert.equal(fetchCalls[3].signal.aborted, true, "unmount must abort leavingSoon fetch");
      assert.equal(active.size, 0, "unmount must leave zero active supplementary fetches");

      api.emitConnectivityRecovery();
      await flush();
      assert.equal(fetchCalls.length, 4, "unmounted Requests view must not react to later reconnect events");
      assert.equal(errors, 0, "aborted supplementary fetches must never count as errors");
    } finally {
      globalThis.fetch = realFetch;
      api.clearApiCache();
    }
  });
});
