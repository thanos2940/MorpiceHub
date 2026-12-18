import assert from "node:assert/strict";
import fs from "node:fs";
import { after, before, beforeEach, describe, it } from "node:test";
import React from "react";
import { createServer } from "vite";

// ---------------------------------------------------------------------------
// Minimal React 18 hook test harness (zero external dependencies)
// ---------------------------------------------------------------------------
const ReactInternals = React.__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED;

function depsChanged(prev, next) {
  if (!prev || !next) return true;
  if (prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i++) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

function renderHook(hookFn) {
  const states = [];
  const effects = [];
  let cursor = 0;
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
      result = hookFn();
    } finally {
      ReactInternals.ReactCurrentDispatcher.current = prevDispatcher;
    }

    for (const eff of effects) {
      const prev = effectSlots.get(eff.idx);
      if (!prev || depsChanged(prev.deps, eff.deps)) {
        if (typeof prev?.cleanup === "function") prev.cleanup();
        const cleanup = eff.create();
        effectSlots.set(eff.idx, { deps: eff.deps, cleanup });
      }
    }
  }

  render();

  return {
    get current() {
      return result;
    },
    rerender() {
      render();
    },
    unmount() {
      unmounted = true;
      for (const slot of effectSlots.values()) {
        if (typeof slot.cleanup === "function") slot.cleanup();
      }
      effectSlots.clear();
    },
  };
}

const flushMicrotasks = async (turns = 6) => {
  for (let i = 0; i < turns; i++) {
    await new Promise((resolve) => queueMicrotask(resolve));
  }
};

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function encodeSSE(events) {
  const encoder = new TextEncoder();
  return encoder.encode(events.map((ev) => `data: ${JSON.stringify(ev)}\n\n`).join(""));
}

// ---------------------------------------------------------------------------
// Load TypeScript modules via Vite SSR
// ---------------------------------------------------------------------------
let viteServer;
let useChatRequestLifecycle;
let streamChat;
let api;

const originalFetch = globalThis.fetch;

before(async () => {
  globalThis.window = globalThis;
  viteServer = await createServer({
    server: { middlewareMode: true },
    appType: "custom",
    logLevel: "error",
  });
  const hookMod = await viteServer.ssrLoadModule("/src/hooks/useChatRequestLifecycle.ts");
  const apiMod = await viteServer.ssrLoadModule("/src/api.ts");
  useChatRequestLifecycle = hookMod.useChatRequestLifecycle;
  streamChat = apiMod.streamChat;
  api = apiMod.api;
});

after(async () => {
  globalThis.fetch = originalFetch;
  await viteServer?.close();
});

beforeEach(() => {
  globalThis.fetch = originalFetch;
});

// ---------------------------------------------------------------------------
// 1. useChatRequestLifecycle unit tests
// ---------------------------------------------------------------------------
describe("useChatRequestLifecycle", () => {
  it("starts idle and preserves stable callback identities across busy transitions", async () => {
    const hook = renderHook(() => useChatRequestLifecycle());

    assert.equal(hook.current.busy, false);
    assert.equal(hook.current.isBusy(), false);

    const { isBusy, begin, abort, isCurrent, finish } = hook.current;

    const first = begin();
    assert.equal(first.epoch, 1);
    assert.equal(first.signal.aborted, false);
    assert.equal(isBusy(), true);
    assert.equal(isCurrent(first.epoch), true);

    await flushMicrotasks();
    assert.equal(hook.current.busy, true);

    // Callback identities must stay strictly identical so React.memo bail-outs hold.
    assert.strictEqual(hook.current.isBusy, isBusy);
    assert.strictEqual(hook.current.begin, begin);
    assert.strictEqual(hook.current.abort, abort);
    assert.strictEqual(hook.current.isCurrent, isCurrent);
    assert.strictEqual(hook.current.finish, finish);

    assert.equal(finish(first.epoch), true);
    assert.equal(isBusy(), false);
    await flushMicrotasks();
    assert.equal(hook.current.busy, false);

    hook.unmount();
  });

  it("preempts an active request on forced begin and ignores stale finish()", async () => {
    const hook = renderHook(() => useChatRequestLifecycle());

    const first = hook.current.begin();
    await flushMicrotasks();
    assert.equal(hook.current.busy, true);

    // Preempt while busy (e.g. forceNewConversation handoff or forced escalation)
    const second = hook.current.begin();
    assert.equal(second.epoch, first.epoch + 1);
    assert.equal(first.signal.aborted, true, "prior controller must be aborted immediately");
    assert.equal(second.signal.aborted, false, "new controller must remain active");
    assert.equal(hook.current.isCurrent(first.epoch), false);
    assert.equal(hook.current.isCurrent(second.epoch), true);
    assert.equal(hook.current.isBusy(), true);

    // Late finally from superseded first request must not clear busy or new controller
    assert.equal(hook.current.finish(first.epoch), false);
    assert.equal(hook.current.isBusy(), true);
    assert.equal(second.signal.aborted, false);
    await flushMicrotasks();
    assert.equal(hook.current.busy, true);

    // Completing the active second request clears busy
    assert.equal(hook.current.finish(second.epoch), true);
    assert.equal(hook.current.isBusy(), false);
    await flushMicrotasks();
    assert.equal(hook.current.busy, false);

    hook.unmount();
  });

  it("supports non-busy exclusive claims (openConversation) and abort() (reset/stop)", async () => {
    const hook = renderHook(() => useChatRequestLifecycle());

    const streamClaim = hook.current.begin();
    await flushMicrotasks();
    assert.equal(hook.current.busy, true);

    // openConversation claims a new epoch with busy: false
    const openClaim = hook.current.begin({ busy: false });
    assert.equal(streamClaim.signal.aborted, true);
    assert.equal(hook.current.isCurrent(streamClaim.epoch), false);
    assert.equal(hook.current.isCurrent(openClaim.epoch), true);
    assert.equal(hook.current.isBusy(), false);
    await flushMicrotasks();
    assert.equal(hook.current.busy, false);

    // resetChatLocal / stopGenerating aborts and advances epoch
    const resetEpoch = hook.current.abort();
    assert.equal(resetEpoch, openClaim.epoch + 1);
    assert.equal(openClaim.signal.aborted, true);
    assert.equal(hook.current.isCurrent(openClaim.epoch), false);
    assert.equal(hook.current.finish(streamClaim.epoch), false);
    assert.equal(hook.current.isBusy(), false);

    hook.unmount();
  });

  it("aborts any active controller and invalidates epoch on unmount", () => {
    const hook = renderHook(() => useChatRequestLifecycle());
    const claim = hook.current.begin();
    assert.equal(claim.signal.aborted, false);

    hook.unmount();

    assert.equal(claim.signal.aborted, true);
    assert.equal(hook.current.isCurrent(claim.epoch), false);
  });
});

// ---------------------------------------------------------------------------
// 2. streamChat abort gating tests
// ---------------------------------------------------------------------------
describe("streamChat abort gating", () => {
  it("suppresses buffered SSE done frames when aborted mid-chunk and cancels reader", async () => {
    const controller = new AbortController();
    let cancelCount = 0;

    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      body: {
        getReader() {
          let readIdx = 0;
          return {
            async read() {
              if (readIdx++ === 0) {
                return {
                  done: false,
                  value: encodeSSE([
                    { type: "text", text: "partial reply" },
                    { type: "done", conversation_id: 999 },
                  ]),
                };
              }
              return { done: true, value: undefined };
            },
            async cancel() {
              cancelCount += 1;
            },
          };
        },
      },
    });

    const received = [];
    await streamChat({
      message: "hello",
      conversationId: null,
      signal: controller.signal,
      onEvent(ev) {
        received.push(ev);
        if (ev.type === "text") {
          controller.abort();
        }
      },
    });

    assert.deepEqual(received, [{ type: "text", text: "partial reply" }]);
    assert.ok(cancelCount >= 1, "reader.cancel() must be called when aborted");
  });

  it("never dispatches events if signal aborts while awaiting reader.read()", async () => {
    const controller = new AbortController();
    const pendingRead = createDeferred();
    let cancelCount = 0;

    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      body: {
        getReader() {
          return {
            read() {
              return pendingRead.promise;
            },
            async cancel() {
              cancelCount += 1;
            },
          };
        },
      },
    });

    const received = [];
    const streamPromise = streamChat({
      message: "hello",
      conversationId: null,
      signal: controller.signal,
      onEvent(ev) {
        received.push(ev);
      },
    });

    await flushMicrotasks();
    controller.abort();
    // Simulate a chunk with a done event arriving after abort
    pendingRead.resolve({
      done: false,
      value: encodeSSE([{ type: "done", conversation_id: 777 }]),
    });

    await streamPromise;
    assert.deepEqual(received, []);
    assert.ok(cancelCount >= 1, "reader.cancel() must be called on abort");
  });

  it("returns immediately without calling fetch when signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();

    let fetchCalled = false;
    globalThis.fetch = async () => {
      fetchCalled = true;
      throw new Error("should not be called");
    };

    const received = [];
    await streamChat({
      message: "hello",
      conversationId: null,
      signal: controller.signal,
      onEvent(ev) {
        received.push(ev);
      },
    });

    assert.equal(fetchCalled, false);
    assert.deepEqual(received, []);
  });

  it("delivers all buffered SSE frames in order when not aborted", async () => {
    const controller = new AbortController();
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      body: {
        getReader() {
          let readIdx = 0;
          return {
            async read() {
              if (readIdx++ === 0) {
                return {
                  done: false,
                  value: encodeSSE([
                    { type: "text", text: "hello " },
                    { type: "text", text: "world" },
                    { type: "done", conversation_id: 42 },
                  ]),
                };
              }
              return { done: true, value: undefined };
            },
            async cancel() {},
          };
        },
      },
    });

    const received = [];
    await streamChat({
      message: "hi",
      conversationId: null,
      signal: controller.signal,
      onEvent(ev) {
        received.push(ev);
      },
    });

    assert.deepEqual(received, [
      { type: "text", text: "hello " },
      { type: "text", text: "world" },
      { type: "done", conversation_id: 42 },
    ]);
  });
});

// ---------------------------------------------------------------------------
// 3. api.prepareEscalation AbortSignal propagation & race suppression
// ---------------------------------------------------------------------------
describe("api.prepareEscalation abort propagation", () => {
  it("aborts the underlying fetch when the caller signal aborts", async () => {
    const controller = new AbortController();
    let seenSignal = null;

    globalThis.fetch = (_url, init) => {
      seenSignal = init.signal;
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => {
          const abortErr = new Error("Aborted");
          abortErr.name = "AbortError";
          reject(abortErr);
        });
      });
    };

    const promise = api.prepareEscalation("buffering issue", 10, controller.signal);
    await flushMicrotasks();
    assert.ok(seenSignal, "fetch must receive an AbortSignal");
    assert.equal(seenSignal.aborted, false);

    controller.abort();
    assert.equal(seenSignal.aborted, true, "caller abort must propagate to fetch signal");
    await assert.rejects(promise, (err) => err.name === "AbortError" || err.name === "RequestAbortedError");
  });
});

// ---------------------------------------------------------------------------
// 4. End-to-end forced handoff preemption & late-event suppression
// ---------------------------------------------------------------------------
describe("Forced handoff preemption and stale callback isolation", () => {
  it("preempts an active stream on forceNewConversation without losing busy or corrupting conversationId", async () => {
    const hook = renderHook(() => useChatRequestLifecycle());
    const stream1Read = createDeferred();
    const stream2Read = createDeferred();
    let fetchCount = 0;

    globalThis.fetch = async () => {
      const idx = ++fetchCount;
      const deferred = idx === 1 ? stream1Read : stream2Read;
      return {
        ok: true,
        status: 200,
        body: {
          getReader() {
            let doneOnce = false;
            return {
              async read() {
                if (!doneOnce) {
                  doneOnce = true;
                  return deferred.promise;
                }
                return { done: true, value: undefined };
              },
              async cancel() {},
            };
          },
        },
      };
    };

    let activeConversationId = null;
    const eventsByStream = { 1: [], 2: [] };

    const runSend = async (streamNum, { forceNew = false } = {}) => {
      if (hook.current.isBusy() && !forceNew) return "dropped";
      const { epoch, signal } = hook.current.begin();
      if (forceNew) activeConversationId = null;
      try {
        await streamChat({
          message: `prompt-${streamNum}`,
          conversationId: forceNew ? null : activeConversationId,
          signal,
          onEvent(ev) {
            if (!hook.current.isCurrent(epoch) || signal.aborted) return;
            eventsByStream[streamNum].push(ev);
            if (ev.type === "done") {
              activeConversationId = ev.conversation_id;
            }
          },
        });
      } finally {
        hook.current.finish(epoch);
      }
      return "completed";
    };

    // Start stream 1
    const p1 = runSend(1);
    await flushMicrotasks();
    assert.equal(hook.current.isBusy(), true);

    // Non-forced send while busy is ignored
    assert.equal(await runSend(99, { forceNew: false }), "dropped");

    // Contextual Ask AI handoff arrives with forceNew: true
    const p2 = runSend(2, { forceNew: true });
    await flushMicrotasks();
    assert.equal(hook.current.isBusy(), true);
    assert.equal(fetchCount, 2, "forced handoff must start stream 2 immediately");

    // Stream 1 resolves late with a done event for conversation 101
    stream1Read.resolve({
      done: false,
      value: encodeSSE([{ type: "done", conversation_id: 101 }]),
    });
    await p1;

    // Stream 1's late done and finally must NOT clear busy or set conversationId
    assert.equal(hook.current.isBusy(), true, "stream 1 finally must preserve stream 2 busy state");
    assert.equal(activeConversationId, null, "aborted stream 1 must not overwrite conversationId");
    assert.deepEqual(eventsByStream[1], []);

    // Stream 2 finishes cleanly with conversation 202
    stream2Read.resolve({
      done: false,
      value: encodeSSE([
        { type: "text", text: "new answer" },
        { type: "done", conversation_id: 202 },
      ]),
    });
    await p2;

    assert.equal(hook.current.isBusy(), false);
    assert.equal(activeConversationId, 202);
    assert.equal(eventsByStream[2].length, 2);

    hook.unmount();
  });

  it("prevents an aborted prepareEscalation response or error from mutating state", async () => {
    const hook = renderHook(() => useChatRequestLifecycle());
    const pendingEsc = createDeferred();

    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      async json() {
        return pendingEsc.promise;
      },
    });

    let activeConversationId = 50;
    const messages = [];

    const runEscalation = async () => {
      const { epoch, signal } = hook.current.begin();
      try {
        const resp = await api.prepareEscalation("help", activeConversationId, signal);
        if (!hook.current.isCurrent(epoch) || signal.aborted) return;
        activeConversationId = resp.conversation_id;
        messages.push({ kind: "escalation", token: resp.token });
      } catch {
        if (!hook.current.isCurrent(epoch) || signal.aborted) return;
        messages.push({ kind: "error" });
      } finally {
        hook.current.finish(epoch);
      }
    };

    const escPromise = runEscalation();
    await flushMicrotasks();
    assert.equal(hook.current.isBusy(), true);

    // User resets chat while escalation is in flight
    hook.current.abort();
    activeConversationId = null;
    assert.equal(hook.current.isBusy(), false);

    // Late escalation response resolves after abort
    pendingEsc.resolve({
      token: "tok-stale",
      kind: "contact_owner",
      payload: { summary: "help" },
      conversation_id: 999,
    });
    await escPromise;

    assert.equal(activeConversationId, null, "aborted escalation must not overwrite conversationId");
    assert.deepEqual(messages, [], "aborted escalation must not append confirmation or error");
    assert.equal(hook.current.isBusy(), false);

    hook.unmount();
  });
});

// ---------------------------------------------------------------------------
// 5. Static wiring checks on Chat.tsx
// ---------------------------------------------------------------------------
describe("Chat.tsx lifecycle wiring", () => {
  it("routes exclusive operations through useChatRequestLifecycle", () => {
    const src = fs.readFileSync(new URL("../src/pages/ChatThread.tsx", import.meta.url), "utf-8");

    assert.match(src, /import\s+\{\s*useChatRequestLifecycle\s*\}\s+from\s+"\.\.\/hooks\/useChatRequestLifecycle"/);
    assert.match(src, /useChatRequestLifecycle\(\)/);
    assert.doesNotMatch(src, /\babortRef\b/, "Chat.tsx should not manage a separate abortRef");
    assert.doesNotMatch(src, /\bopenConversationSeqRef\b/, "Chat.tsx should use epoch instead of openConversationSeqRef");
    assert.match(
      src,
      /const forceNew = Boolean\(extra\?\.forceNewConversation\);\s*\n\s*if \(\(!trimmed && !hasImage\) \|\| \(isBusy\(\) && !forceNew\)\) return;/,
      "send() must allow forceNewConversation while busy",
    );
    assert.match(
      src,
      /api\.prepareEscalation\(\s*summary,\s*forceNew \? null : conversationIdRef\.current,\s*signal,?\s*\)/,
      "triggerDiscordEscalation must pass lifecycle signal to api.prepareEscalation",
    );
  });
});
