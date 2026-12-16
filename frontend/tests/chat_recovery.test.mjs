import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { createServer } from "vite";

// Minimal globals required for loading api.ts in Node
globalThis.window = globalThis;
globalThis.document = {
  hidden: false,
  visibilityState: "visible",
  documentElement: { lang: "en" },
  addEventListener() {},
  removeEventListener() {},
};

let server;
let streamChat;
let parseCooldownSeconds;
let isCooldownErrorCode;
let formatCooldownDuration;

function makeSseResponse(chunks, status = 200) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status,
    headers: { "Content-Type": "text/event-stream" },
  });
}

describe("chat stream EOF detection and cooldown helpers", () => {
  before(async () => {
    server = await createServer({
      server: { middlewareMode: true },
      appType: "custom",
      logLevel: "silent",
    });
    const apiMod = await server.ssrLoadModule("./src/api.ts");
    streamChat = apiMod.streamChat;
    const errMod = await server.ssrLoadModule("./src/utils/chatErrors.ts");
    parseCooldownSeconds = errMod.parseCooldownSeconds;
    isCooldownErrorCode = errMod.isCooldownErrorCode;
    formatCooldownDuration = errMod.formatCooldownDuration;
  });

  after(async () => {
    await server?.close();
  });

  it("emits assistant_unreachable when SSE stream ends silently without done or error", async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = async () =>
      makeSseResponse([
        'data: {"type":"text","text":"Partial reply"}\n\n',
      ]);

    const events = [];
    try {
      await streamChat({
        message: "hello",
        onEvent: (ev) => events.push(ev),
      });
    } finally {
      globalThis.fetch = origFetch;
    }

    assert.deepEqual(events, [
      { type: "text", text: "Partial reply" },
      { type: "error", code: "assistant_unreachable" },
    ]);
  });

  it("emits assistant_unreachable when SSE stream closes immediately with empty body", async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = async () => makeSseResponse([": ping\n\n"]);

    const events = [];
    try {
      await streamChat({
        message: "hello",
        onEvent: (ev) => events.push(ev),
      });
    } finally {
      globalThis.fetch = origFetch;
    }

    assert.deepEqual(events, [{ type: "error", code: "assistant_unreachable" }]);
  });

  it("does not emit synthetic error when terminal done or error event arrived", async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = async () =>
      makeSseResponse([
        'data: {"type":"text","text":"All good"}\n\n',
        'data: {"type":"done","conversation_id":42}\n\n',
      ]);

    const doneEvents = [];
    try {
      await streamChat({
        message: "hello",
        onEvent: (ev) => doneEvents.push(ev),
      });
    } finally {
      globalThis.fetch = origFetch;
    }

    assert.deepEqual(doneEvents, [
      { type: "text", text: "All good" },
      { type: "done", conversation_id: 42 },
    ]);

    globalThis.fetch = async () =>
      makeSseResponse(['data: {"type":"error","code":"assistant_not_configured"}\n\n']);

    const errEvents = [];
    try {
      await streamChat({
        message: "hello",
        onEvent: (ev) => errEvents.push(ev),
      });
    } finally {
      globalThis.fetch = origFetch;
    }

    assert.deepEqual(errEvents, [{ type: "error", code: "assistant_not_configured" }]);
  });

  it("does not emit assistant_unreachable when signal was aborted before EOF", async () => {
    const controller = new AbortController();
    const origFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      controller.abort();
      return makeSseResponse([]);
    };

    const events = [];
    try {
      await streamChat({
        message: "hello",
        signal: controller.signal,
        onEvent: (ev) => events.push(ev),
      });
    } finally {
      globalThis.fetch = origFetch;
    }

    assert.deepEqual(events, []);
  });

  it("preserves HTTP 502/503/504 connectivity mapping and 429 rate_limited mapping", async () => {
    const origFetch = globalThis.fetch;
    try {
      for (const status of [502, 503, 504]) {
        globalThis.fetch = async () => new Response("gateway error", { status });
        const events = [];
        await streamChat({ message: "hi", onEvent: (ev) => events.push(ev) });
        assert.deepEqual(events, [{ type: "error", code: "assistant_unreachable" }]);
      }

      globalThis.fetch = async () =>
        new Response(JSON.stringify({ detail: { retry_after: 45 } }), {
          status: 429,
          headers: { "Content-Type": "application/json" },
        });
      const rateEvents = [];
      await streamChat({ message: "hi", onEvent: (ev) => rateEvents.push(ev) });
      assert.deepEqual(rateEvents, [{ type: "error", code: "rate_limited:45" }]);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("parses cooldown seconds and formats EN and EL countdown durations", () => {
    assert.equal(isCooldownErrorCode("rate_limited:90"), true);
    assert.equal(isCooldownErrorCode("assistant_unavailable:30"), true);
    assert.equal(isCooldownErrorCode("assistant_unreachable"), false);

    assert.equal(parseCooldownSeconds("rate_limited:90"), 90);
    assert.equal(parseCooldownSeconds("rate_limited:0"), 0);
    assert.equal(parseCooldownSeconds("assistant_unavailable:15"), 15);
    assert.equal(parseCooldownSeconds("assistant_unavailable"), 60);
    assert.equal(parseCooldownSeconds("assistant_error"), 0);

    assert.equal(formatCooldownDuration(90, "en"), "1:30");
    assert.equal(formatCooldownDuration(65, "el"), "1:05");
    assert.equal(formatCooldownDuration(12, "en"), "12s");
    assert.equal(formatCooldownDuration(12, "el"), "12δ");
    assert.equal(formatCooldownDuration(0, "en"), "0s");
  });
});
