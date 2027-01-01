import assert from "node:assert/strict";
import { after, afterEach, before, describe, it } from "node:test";
import { createServer } from "vite";

if (!globalThis.window) {
  globalThis.window = globalThis;
}
if (!globalThis.document) {
  globalThis.document = {
    hidden: false,
    visibilityState: "visible",
    documentElement: { lang: "en" },
    addEventListener() {},
    removeEventListener() {},
  };
}

let server;
let apiMod;

const origFetch = globalThis.fetch;
const origSetTimeout = globalThis.setTimeout;
const origClearTimeout = globalThis.clearTimeout;
const encoder = new TextEncoder();

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function createFakeClock() {
  let now = 0;
  let nextId = 1;
  const activeTimers = new Map();
  const scheduled = [];
  const cleared = [];

  globalThis.setTimeout = (fn, ms = 0) => {
    const id = nextId++;
    const entry = { id, fn, ms, fireAt: now + ms };
    activeTimers.set(id, entry);
    scheduled.push(entry);
    return id;
  };

  globalThis.clearTimeout = (id) => {
    if (activeTimers.delete(id)) {
      cleared.push(id);
    }
  };

  const advance = (ms) => {
    now += ms;
    while (true) {
      let next = null;
      for (const entry of activeTimers.values()) {
        if (entry.fireAt <= now && (!next || entry.fireAt < next.fireAt)) {
          next = entry;
        }
      }
      if (!next) break;
      activeTimers.delete(next.id);
      next.fn();
    }
  };

  return { activeTimers, scheduled, cleared, advance };
}

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flushMicrotasks = async (rounds = 8) => {
  for (let i = 0; i < rounds; i++) {
    await new Promise((r) => queueMicrotask(r));
  }
};

describe("aligned frontend timeouts and SSE streamChat watchdogs", () => {
  before(async () => {
    server = await createServer({
      server: { middlewareMode: true, hmr: false, ws: false },
      optimizeDeps: { noDiscovery: true },
      appType: "custom",
      logLevel: "silent",
    });
    apiMod = await server.ssrLoadModule("./src/api.ts");
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
    apiMod?.clearApiCache();
  });

  after(async () => {
    await server?.close();
  });

  it("assigns dedicated timeout tiers to lookupSubtitles and multi-hop mutations while preserving 15s default", async () => {
    const clock = createFakeClock();
    globalThis.fetch = async () => jsonResponse({ ok: true, status: "ok" });

    await apiMod.api.lookupSubtitles({ media_type: "movie", title: "Dune" });
    await apiMod.api.createRequest({ rating_key: "rk-1", title: "Dune", media_type: "movie" });
    await apiMod.api.autoSearch({ rating_key: "rk-1", title: "Dune", media_type: "movie" });
    await apiMod.api.cancelRequest(42);
    await apiMod.api.remediateDownload({
      service: "sonarr",
      queue_id: 99,
      action: "blocklist_and_research",
    });
    await apiMod.api.cancelSubtitles(7);
    // Standard read preserves DEFAULT_TIMEOUT_MS (15_000 ms).
    await apiMod.api.me();

    assert.deepEqual(
      clock.scheduled.map((t) => t.ms),
      [
        apiMod.SUBTITLE_LOOKUP_TIMEOUT_MS,
        apiMod.MULTI_HOP_MUTATION_TIMEOUT_MS,
        apiMod.MULTI_HOP_MUTATION_TIMEOUT_MS,
        apiMod.MULTI_HOP_MUTATION_TIMEOUT_MS,
        apiMod.MULTI_HOP_MUTATION_TIMEOUT_MS,
        apiMod.MULTI_HOP_MUTATION_TIMEOUT_MS,
        apiMod.DEFAULT_TIMEOUT_MS,
      ],
    );
    assert.equal(apiMod.SUBTITLE_LOOKUP_TIMEOUT_MS, 70_000);
    assert.equal(apiMod.MULTI_HOP_MUTATION_TIMEOUT_MS, 45_000);
    assert.equal(apiMod.MULTI_STEP_READ_TIMEOUT_MS, 25_000);
    assert.equal(apiMod.DEFAULT_TIMEOUT_MS, 15_000);
    assert.equal(clock.activeTimers.size, 0, "all request timers must be cleared");
  });

  it("aligns multi-step read and mutation timeouts above their backend shared deadlines", async () => {
    const clock = createFakeClock();
    globalThis.fetch = async () =>
      jsonResponse({
        ok: true,
        delivered: 1,
        rating_key: "rk-1",
        media_server_id: "42",
        collection_id: 7,
        issue: null,
        items: [],
      });

    await apiMod.api.removeWatchlistItem("rk-1", "Dune");
    await apiMod.api.rescueLeavingSoon({
      media_server_id: "42",
      collection_id: 7,
      title: "Dune",
    });
    await apiMod.api.pushTest();
    await apiMod.api.playbackCheckup({ force: true });
    await apiMod.api.recentSubtitles({ force: true });
    // Single-hop read retains 15s DEFAULT_TIMEOUT_MS.
    await apiMod.api.me();

    const observed = clock.scheduled.map((t) => t.ms);
    assert.deepEqual(observed, [
      apiMod.MULTI_HOP_MUTATION_TIMEOUT_MS,
      apiMod.MULTI_HOP_MUTATION_TIMEOUT_MS,
      apiMod.MULTI_HOP_MUTATION_TIMEOUT_MS,
      apiMod.MULTI_STEP_READ_TIMEOUT_MS,
      apiMod.MULTI_STEP_READ_TIMEOUT_MS,
      apiMod.DEFAULT_TIMEOUT_MS,
    ]);
    // Ensure >= 5s transport headroom above backend deadlines:
    // removeWatchlistItem (17s), rescueLeavingSoon (30s), pushTest (25s),
    // playbackCheckup (18s), recentSubtitles (18s).
    assert.ok(apiMod.MULTI_HOP_MUTATION_TIMEOUT_MS - 30_000 >= 5_000);
    assert.ok(apiMod.MULTI_HOP_MUTATION_TIMEOUT_MS - 25_000 >= 5_000);
    assert.ok(apiMod.MULTI_STEP_READ_TIMEOUT_MS - 18_000 >= 5_000);
    assert.equal(clock.activeTimers.size, 0, "all request timers must be cleared");
  });

  it("schedules MULTI_HOP_MUTATION_TIMEOUT_MS for multi-hop api.confirm kinds while preserving 30s fallback", async () => {
    const clock = createFakeClock();
    globalThis.fetch = async () => jsonResponse({ ok: true, message: "done" });

    await apiMod.api.confirm("tok-req", "rk-1", "request_media");
    await apiMod.api.confirm("tok-dl", undefined, "download_media");
    await apiMod.api.confirm("tok-fix", undefined, "admin_fix_stuck_download");
    // Unmapped kinds and omitted kind keep the 30s confirmation fallback.
    await apiMod.api.confirm("tok-contact", undefined, "contact_owner");
    await apiMod.api.confirm("tok-rescue", undefined, "rescue_leaving_soon");
    await apiMod.api.confirm("tok-none");
    // Existing dedicated confirmation tiers remain intact.
    await apiMod.api.confirm("tok-sub", undefined, "request_subtitles");
    await apiMod.api.confirm("tok-timing", undefined, "fix_subtitle_timing");
    await apiMod.api.confirm("tok-revert", undefined, "admin_revert_subtitle_timing");
    await apiMod.api.confirm("tok-invite", undefined, "admin_invite_plex_user");

    assert.deepEqual(
      clock.scheduled.map((t) => t.ms),
      [
        apiMod.MULTI_HOP_MUTATION_TIMEOUT_MS,
        apiMod.MULTI_HOP_MUTATION_TIMEOUT_MS,
        apiMod.MULTI_HOP_MUTATION_TIMEOUT_MS,
        30_000,
        30_000,
        30_000,
        apiMod.SUBTITLE_REQUEST_TIMEOUT_MS,
        apiMod.SUBTITLE_TIMING_TIMEOUT_MS,
        apiMod.SUBTITLE_TIMING_TIMEOUT_MS,
        apiMod.INVITE_USER_TIMEOUT_MS,
      ],
    );
    assert.equal(clock.activeTimers.size, 0, "all confirm timers must be cleared");
  });

  it("keeps lookupSubtitles open past 60s so backend 503 Omnisub errors surface instead of client timeout", async () => {
    const clock = createFakeClock();
    const pendingFetch = createDeferred();
    let seenSignal = null;

    globalThis.fetch = (_url, init) => {
      seenSignal = init.signal;
      init.signal.addEventListener(
        "abort",
        () => pendingFetch.reject(new DOMException("Aborted", "AbortError")),
        { once: true },
      );
      return pendingFetch.promise;
    };

    const lookupPromise = apiMod.api.lookupSubtitles({
      media_type: "show",
      title: "Severance",
      season: 1,
    });

    // Advance past Omnisub's 60s LOOKUP_TIMEOUT — client must still be waiting.
    clock.advance(61_000);
    assert.equal(seenSignal.aborted, false, "lookupSubtitles must not abort at 61s");

    pendingFetch.resolve(
      jsonResponse(
        {
          detail: "Omnisub timed out while probing subtitles.",
          error_code: "omnisub_unreachable",
        },
        503,
      ),
    );

    await assert.rejects(
      () => lookupPromise,
      (err) => {
        assert.ok(err instanceof apiMod.ApiError, "must surface backend ApiError");
        assert.equal(err.status, 503);
        assert.equal(err.errorCode, "omnisub_unreachable");
        return true;
      },
    );
    assert.equal(clock.activeTimers.size, 0);
  });

  it("allows multi-hop mutations to survive a 20s upstream chain without aborting or emitting offline", async () => {
    const clock = createFakeClock();
    const transportEvents = [];
    const unsub = apiMod.subscribeApiTransport((ev) => transportEvents.push(ev));

    const pending = [];
    globalThis.fetch = (_url, init) =>
      new Promise((resolve, reject) => {
        init.signal.addEventListener(
          "abort",
          () => reject(new DOMException("Aborted", "AbortError")),
          { once: true },
        );
        pending.push({ resolve, signal: init.signal });
      });

    try {
      const promises = [
        apiMod.api.createRequest({ rating_key: "rk-1", title: "Dune", media_type: "movie" }),
        apiMod.api.autoSearch({ rating_key: "rk-1", title: "Dune", media_type: "movie" }),
        apiMod.api.cancelRequest(10),
        apiMod.api.remediateDownload({
          service: "sonarr",
          queue_id: 12,
          action: "blocklist_and_research",
        }),
      ];

      clock.advance(20_000);
      for (const entry of pending) {
        assert.equal(entry.signal.aborted, false, "multi-hop mutation must not abort at 20s");
        entry.resolve(jsonResponse({ ok: true, status: "ok" }));
      }

      const results = await Promise.all(promises);
      assert.equal(results.length, 4);
      assert.equal(
        transportEvents.some((e) => e.type === "offline"),
        false,
      );
      assert.equal(clock.activeTimers.size, 0);
    } finally {
      unsub();
    }
  });

  it("aborts streamChat with assistant_unreachable when initial connection stalls past connect timeout", async () => {
    const clock = createFakeClock();
    const transportEvents = [];
    const unsub = apiMod.subscribeApiTransport((ev) => transportEvents.push(ev));
    const callerController = new AbortController();
    let removeCount = 0;
    const origRemove = callerController.signal.removeEventListener.bind(callerController.signal);
    callerController.signal.removeEventListener = (...args) => {
      removeCount += 1;
      return origRemove(...args);
    };

    let fetchSignal = null;
    globalThis.fetch = (_url, init) => {
      fetchSignal = init.signal;
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener(
          "abort",
          () => reject(new DOMException("Aborted", "AbortError")),
          { once: true },
        );
      });
    };

    const events = [];
    try {
      const streamPromise = apiMod.streamChat({
        message: "hello",
        signal: callerController.signal,
        onEvent: (ev) => events.push(ev),
      });

      assert.equal(clock.scheduled.length, 1);
      assert.equal(clock.scheduled[0].ms, apiMod.CHAT_STREAM_CONNECT_TIMEOUT_MS);
      assert.equal(fetchSignal.aborted, false);

      clock.advance(apiMod.CHAT_STREAM_CONNECT_TIMEOUT_MS);
      await streamPromise;

      assert.equal(fetchSignal.aborted, true, "connect timeout must abort underlying fetch");
      assert.deepEqual(events, [{ type: "error", code: "assistant_unreachable" }]);
      assert.equal(
        transportEvents.some((e) => e.type === "offline"),
        false,
        "connect timeout must not emit offline transport event",
      );
      assert.equal(clock.activeTimers.size, 0, "connect timer must be cleaned up");
      assert.equal(removeCount, 1, "caller abort listener must be removed in finally");
    } finally {
      unsub();
    }
  });

  it("gives a message with a photo longer to connect, since the wait covers its upload", async () => {
    const clock = createFakeClock();
    globalThis.fetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), {
          once: true,
        });
      });
    const events = [];
    const streamPromise = apiMod.streamChat({
      message: "what is this?",
      imageBase64: "AAAA",
      imageMimeType: "image/jpeg",
      onEvent: (ev) => events.push(ev),
    });
    assert.equal(clock.scheduled[0].ms, apiMod.CHAT_STREAM_IMAGE_CONNECT_TIMEOUT_MS);
    clock.advance(apiMod.CHAT_STREAM_CONNECT_TIMEOUT_MS);
    assert.deepEqual(events, [], "a photo still uploading after 15s must not be cut off");
    clock.advance(apiMod.CHAT_STREAM_IMAGE_CONNECT_TIMEOUT_MS);
    await streamPromise;
    assert.deepEqual(events, [{ type: "error", code: "assistant_unreachable" }]);
  });

  it("resets streamChat idle timer on 12s : ping keepalive frames and completes when data arrives", async () => {
    const clock = createFakeClock();
    const pendingReads = [];
    let cancelCount = 0;

    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      body: {
        getReader() {
          return {
            read() {
              const d = createDeferred();
              pendingReads.push(d);
              return d.promise;
            },
            async cancel() {
              cancelCount += 1;
            },
          };
        },
      },
    });

    const events = [];
    const streamPromise = apiMod.streamChat({
      message: "long thinking turn",
      onEvent: (ev) => events.push(ev),
    });

    await flushMicrotasks();
    // Simulate four 12s keepalives (48s total > 30s idle timeout).
    for (let i = 0; i < 4; i++) {
      clock.advance(12_000);
      assert.equal(pendingReads.length, i + 1);
      pendingReads[i].resolve({ done: false, value: encoder.encode(": ping\n\n") });
      await flushMicrotasks();
    }

    assert.deepEqual(events, [], "keepalives alone should not emit errors or user events");

    // Now deliver the real response and terminal done frame.
    clock.advance(12_000);
    pendingReads[4].resolve({
      done: false,
      value: encoder.encode(
        'data: {"type":"text","text":"Ready!"}\n\ndata: {"type":"done","conversation_id":7}\n\n',
      ),
    });
    await flushMicrotasks();
    pendingReads[5].resolve({ done: true, value: undefined });

    await streamPromise;

    assert.deepEqual(events, [
      { type: "text", text: "Ready!" },
      { type: "done", conversation_id: 7 },
    ]);
    assert.equal(cancelCount, 0);
    assert.equal(clock.activeTimers.size, 0, "all idle timers must be cleared on completion");
  });

  it("aborts streamChat with assistant_unreachable and cancels reader when idle timeout expires after a keepalive", async () => {
    const clock = createFakeClock();
    const pendingReads = [];
    let cancelCount = 0;
    let fetchSignal = null;

    globalThis.fetch = async (_url, init) => {
      fetchSignal = init.signal;
      return {
        ok: true,
        status: 200,
        body: {
          getReader() {
            return {
              read() {
                const d = createDeferred();
                pendingReads.push(d);
                return d.promise;
              },
              async cancel() {
                cancelCount += 1;
              },
            };
          },
        },
      };
    };

    const events = [];
    const streamPromise = apiMod.streamChat({
      message: "stalled stream",
      onEvent: (ev) => events.push(ev),
    });

    await flushMicrotasks();
    // First keepalive arrives at 12s, resetting the 30s idle watchdog.
    clock.advance(12_000);
    pendingReads[0].resolve({ done: false, value: encoder.encode(": ping\n\n") });
    await flushMicrotasks();

    // Advance 29s — must still be open because the keepalive reset the idle timer.
    clock.advance(29_000);
    await flushMicrotasks();
    assert.equal(fetchSignal.aborted, false);
    assert.deepEqual(events, []);

    // Advance the remaining 1s to hit the 30s idle timeout.
    clock.advance(1_000);
    await streamPromise;

    assert.equal(fetchSignal.aborted, true, "idle timeout must abort streamController");
    assert.ok(cancelCount >= 1, "idle timeout must cancel the stream reader");
    assert.deepEqual(events, [{ type: "error", code: "assistant_unreachable" }]);
    assert.equal(clock.activeTimers.size, 0, "idle timer must be cleared");
  });

  it("exits cleanly on manual caller AbortSignal during connect or mid-stream without emitting connectivity error", async () => {
    const clock = createFakeClock();

    // 1. Caller aborts during initial fetch (connect phase).
    const connectAbort = new AbortController();
    let connectFetchSignal = null;
    globalThis.fetch = (_url, init) => {
      connectFetchSignal = init.signal;
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener(
          "abort",
          () => reject(new DOMException("Aborted", "AbortError")),
          { once: true },
        );
      });
    };

    const connectEvents = [];
    const connectPromise = apiMod.streamChat({
      message: "cancel during connect",
      signal: connectAbort.signal,
      onEvent: (ev) => connectEvents.push(ev),
    });

    connectAbort.abort();
    await connectPromise;

    assert.equal(connectFetchSignal.aborted, true);
    assert.deepEqual(connectEvents, [], "manual stop during connect must not emit error");
    assert.equal(clock.activeTimers.size, 0, "connect timer must be cleared on caller abort");

    // 2. Caller aborts mid-stream while awaiting reader.read().
    const streamAbort = new AbortController();
    let streamCancelCount = 0;
    let streamFetchSignal = null;
    const stalledRead = createDeferred();

    globalThis.fetch = async (_url, init) => {
      streamFetchSignal = init.signal;
      return {
        ok: true,
        status: 200,
        body: {
          getReader() {
            return {
              read() {
                return stalledRead.promise;
              },
              async cancel() {
                streamCancelCount += 1;
              },
            };
          },
        },
      };
    };

    const streamEvents = [];
    const streamPromise = apiMod.streamChat({
      message: "cancel mid-stream",
      signal: streamAbort.signal,
      onEvent: (ev) => streamEvents.push(ev),
    });

    await flushMicrotasks();
    streamAbort.abort();
    await streamPromise;

    assert.equal(streamFetchSignal.aborted, true);
    assert.ok(streamCancelCount >= 1, "manual stop mid-stream must cancel reader");
    assert.deepEqual(streamEvents, [], "manual stop mid-stream must not emit error");
    assert.equal(clock.activeTimers.size, 0, "idle timer must be cleared on caller abort");
  });
});
