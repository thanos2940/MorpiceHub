import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, mock, test } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";

let server;
let api;
let pulse;
let stop;

const doc = Object.assign(new EventTarget(), { hidden: false, visibilityState: "visible" });

before(async () => {
  server = await createServer({
    server: { middlewareMode: true, hmr: false, ws: false },
    appType: "custom",
    logLevel: "error",
  });
  api = await server.ssrLoadModule("./src/api.ts");
  pulse = await server.ssrLoadModule("./src/hooks/usePulse.ts");
});
after(() => server?.close());

beforeEach(() => {
  globalThis.window = Object.assign(new EventTarget(), {
    setTimeout: (...args) => globalThis.setTimeout(...args),
    clearTimeout: (...args) => globalThis.clearTimeout(...args),
  });
  globalThis.document = doc;
  doc.hidden = false;
  mock.timers.enable({ apis: ["setTimeout", "Date"] });
});
afterEach(() => {
  stop?.();
  stop = undefined;
  mock.timers.reset();
  api.emitConnectivityRecovery();
  delete globalThis.window;
  delete globalThis.document;
});

const response = (over = {}) => ({
  rev: { requests: "a", subtitles: "b", attention: "c" },
  badges: { subtitles_unseen: 2, attention: 1 },
  live: [],
  as_of: { torrents: 1, radarr_queue: 1, sonarr_queue: 1 },
  next_ms: 5000,
  ...over,
});
const settle = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};
const tick = async (ms) => {
  mock.timers.tick(ms);
  await settle();
};
const setHidden = async (hidden) => {
  doc.hidden = hidden;
  doc.dispatchEvent(new Event("visibilitychange"));
  await settle();
};

const { ReactCurrentDispatcher } = React.__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED;

/** Just enough of React to run a hook that uses refs, effects and a store. */
function mount(hook) {
  const slots = [];
  let live = true;
  const changed = (a, b) => !a || !b || a.some((v, i) => !Object.is(v, b[i]));
  const render = () => {
    if (!live) return;
    let i = 0;
    const effects = [];
    const previous = ReactCurrentDispatcher.current;
    ReactCurrentDispatcher.current = {
      useRef: (initial) => (slots[i++] ??= { current: initial }),
      useEffect: (create, deps) => effects.push([i++, create, deps]),
      useSyncExternalStore: (subscribe, read) => {
        const slot = (slots[i++] ??= {});
        slot.value = read();
        slot.cleanup ??= subscribe(() => {
          if (!Object.is(read(), slot.value)) queueMicrotask(render);
        });
        return slot.value;
      },
    };
    try {
      hook();
    } finally {
      ReactCurrentDispatcher.current = previous;
    }
    for (const [at, create, deps] of effects) {
      if (slots[at] && !changed(slots[at].deps, deps)) continue;
      slots[at]?.cleanup?.();
      slots[at] = { deps, cleanup: create() };
    }
  };
  render();
  return () => {
    live = false;
    for (const slot of slots) slot.cleanup?.();
  };
}

/** Mounts the poller and lets its startup delay run out. */
async function start(answer = () => response()) {
  const store = pulse.createPulseStore();
  const run = { store, calls: 0, signals: [] };
  api.api.pulse = async ({ signal }) => {
    run.calls += 1;
    run.signals.push(signal);
    return answer(run.calls);
  };
  stop = mount(() => pulse.usePulsePolling(store));
  assert.equal(run.calls, 0, "the first screen's requests go first");
  await tick(pulse.PULSE_INITIAL_DELAY_MS);
  return run;
}

test("polls at the server's pace, one timer at a time", async () => {
  const run = await start((n) => response({ next_ms: n === 1 ? 5000 : 15000 }));
  assert.equal(run.calls, 1);
  await tick(4999);
  assert.equal(run.calls, 1);
  await tick(1);
  assert.equal(run.calls, 2);
  await tick(14999);
  assert.equal(run.calls, 2);
  await tick(1);
  assert.equal(run.calls, 3);
});

test("rests while hidden and asks at once on return", async () => {
  const run = await start();
  await setHidden(true);
  await tick(600_000);
  assert.equal(run.calls, 1);
  await setHidden(false);
  assert.equal(run.calls, 2);
  await tick(5000);
  assert.equal(run.calls, 3, "one chain survives, not two");
});

test("rests while offline and asks once on reconnect", async () => {
  const run = await start();
  window.dispatchEvent(new Event("offline"));
  await tick(600_000);
  assert.equal(run.calls, 1);
  api.emitConnectivityRecovery();
  await settle();
  assert.equal(run.calls, 2);
});

test("backs off on errors, keeps the last data, and recovers the pace", async () => {
  const run = await start((n) => {
    if (n === 2 || n === 3) throw new Error("502");
    return response();
  });
  await tick(5000);
  assert.equal(run.calls, 2);
  assert.equal(run.store.getSnapshot().data.badges.subtitles_unseen, 2);
  await tick(9999);
  assert.equal(run.calls, 2);
  await tick(1);
  assert.equal(run.calls, 3);
  await tick(20_000);
  assert.equal(run.calls, 4);
  assert.equal(run.store.getSnapshot().failures, 0);
  await tick(5000);
  assert.equal(run.calls, 5);
});

test("refresh asks now without starting a second timer, and only while mounted", async () => {
  const run = await start();
  run.store.refresh();
  await settle();
  assert.equal(run.calls, 2);
  await tick(5000);
  assert.equal(run.calls, 3);
  stop();
  run.store.refresh();
  await settle();
  assert.equal(run.calls, 3);
});

test("stopping aborts the request and drops its late answer", async () => {
  let release;
  const run = await start(() => new Promise((r) => (release = r)));
  stop();
  assert.equal(run.signals[0].aborted, true);
  release(response());
  await settle();
  await tick(600_000);
  assert.equal(run.calls, 1);
  assert.equal(run.store.getSnapshot().data, null);
});

test("nextPulseDelay bounds the server's value and the backoff", () => {
  const { nextPulseDelay, PULSE_DEFAULT_MS, PULSE_MAX_MS, PULSE_MIN_MS } = pulse;
  for (const bad of [undefined, NaN, 0, -5, Infinity]) {
    assert.equal(nextPulseDelay(bad), PULSE_DEFAULT_MS);
  }
  assert.equal(nextPulseDelay(1), PULSE_MIN_MS);
  assert.equal(nextPulseDelay(9e9), PULSE_MAX_MS);
  assert.equal(nextPulseDelay(5000, 1), 10_000);
  assert.equal(nextPulseDelay(5000, 500), PULSE_MAX_MS);
});

test("unchanged parts keep their identity so their readers don't re-render", () => {
  const store = pulse.createPulseStore();
  store.receive(response());
  const first = store.getSnapshot().data;
  store.receive(response({ live: [{ request_id: "x", pct: 4 }] }));
  const second = store.getSnapshot().data;
  assert.equal(second.badges, first.badges);
  assert.equal(second.rev, first.rev);
  assert.notEqual(second.live, first.live);
  store.clearSubtitlesUnseen();
  assert.deepEqual(store.getSnapshot().data.badges, { subtitles_unseen: 0, attention: 1 });
});

test("the hooks have safe values before the first pulse and outside a provider", () => {
  const Probe = () =>
    JSON.stringify([
      pulse.usePulseBadges(),
      pulse.usePulseRev("requests"),
      pulse.usePulseLive(),
      pulse.usePulse().data,
    ]);
  const expected = JSON.stringify([{ subtitles_unseen: 0, attention: 0 }, null, [], null]);
  const probe = React.createElement(Probe);
  for (const el of [probe, React.createElement(pulse.PulseProvider, { userId: 1 }, probe)]) {
    assert.equal(renderToStaticMarkup(el).replaceAll("&quot;", '"'), expected);
  }
});
