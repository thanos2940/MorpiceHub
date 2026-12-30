import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.resolve(__dirname, "../src");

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

describe("chat stream EOF detection and cooldown helpers", () => {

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
    assert.equal(isCooldownErrorCode("rate_limited:0"), false);
    assert.equal(isCooldownErrorCode("rate_limited"), false);
    assert.equal(isCooldownErrorCode("assistant_unavailable:30"), true);
    assert.equal(isCooldownErrorCode("assistant_unavailable:0"), false);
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

describe("chat reconnect recovery queueing and offline history flagging", () => {
  it("flags offline-cached api.conversations responses while leaving live responses unflagged", async () => {
    const storeMod = await server.ssrLoadModule("./src/utils/offlineStore.ts");
    const apiMod = await server.ssrLoadModule("./src/api.ts");

    const map = new Map();
    const prevStorage = globalThis.localStorage;
    const origFetch = globalThis.fetch;
    globalThis.localStorage = {
      get length() {
        return map.size;
      },
      key(i) {
        return Array.from(map.keys())[i] ?? null;
      },
      getItem(k) {
        return map.has(k) ? map.get(k) : null;
      },
      setItem(k, v) {
        map.set(String(k), String(v));
      },
      removeItem(k) {
        map.delete(String(k));
      },
      clear() {
        map.clear();
      },
    };

    try {
      apiMod.clearApiCache();
      storeMod.saveOfflineUser({
        id: 42,
        username: "tester",
        email: null,
        avatar_url: null,
        role: "user",
        locale: "en",
        can_request: true,
      });

      globalThis.fetch = async () =>
        new Response(
          JSON.stringify({
            conversations: [{ id: 9, title: "Saved Thread", updated_at: "2026-01-01T00:00:00Z" }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );

      const live = await apiMod.api.conversations({ force: true });
      assert.equal(live.conversations.length, 1);
      assert.equal(live.conversations[0].id, 9);
      assert.equal("fromOfflineCache" in live, false);

      globalThis.fetch = async () => {
        throw new TypeError("Failed to fetch");
      };

      const offline = await apiMod.api.conversations({ force: true });
      assert.equal(offline.conversations.length, 1);
      assert.equal(offline.conversations[0].id, 9);
      assert.equal(offline.fromOfflineCache, true);
    } finally {
      globalThis.fetch = origFetch;
      globalThis.localStorage = prevStorage;
      apiMod.clearApiCache();
    }
  });

  it("Chat.tsx queues missed reconnect events while inactive, clears them on offline, and replays recovery on becoming active", () => {
    const chatSrc = fs.readFileSync(path.join(srcDir, "pages/Chat.tsx"), "utf8");

    // 1. Offline-cached history preserves stale state for reconnect and manual refresh
    assert.match(
      chatSrc,
      /const \{ conversations, fromOfflineCache \} = await api\.conversations\(/,
      "loadHistory must read fromOfflineCache from api.conversations",
    );
    assert.match(
      chatSrc,
      /setHistoryError\(false\);\s*historyLoadedOkRef\.current = !fromOfflineCache;/,
      "loadHistory must keep setHistoryError(false) and set historyLoadedOkRef.current = !fromOfflineCache",
    );

    // 2. Memoized runReconnectRecovery covers all four recovery paths
    assert.match(
      chatSrc,
      /const runReconnectRecovery = useCallback\(\(\) => \{[\s\S]*?if \(shouldLoadHistoryRef\.current && !historyLoadedOkRef\.current\)\s*\{\s*void loadHistory\(\);\s*\}[\s\S]*?if \(hasLoadedAlertsRef\.current && !alertsLoadedOkRef\.current\)\s*\{\s*void loadAlerts\(\);\s*\}[\s\S]*?currentLoadError && currentLoadError\.kind === "load_failed"[\s\S]*?void openConversation\(retryId\);[\s\S]*?reconcilingConfirmationsRef\.current\.entries\(\)[\s\S]*?void reconcileConfirmation\(entry\.conversationId, entry\.messageId, token\);[\s\S]*?\}, \[loadHistory, loadAlerts, openConversation, reconcileConfirmation\]\);/,
      "runReconnectRecovery must memoize all four reconnect recovery paths",
    );

    // 3. Transport listener resets pendingReconnectRef on offline, queues when inactive, and runs when active
    assert.match(
      chatSrc,
      /const pendingReconnectRef = useRef\(false\);/,
      "Chat.tsx must declare pendingReconnectRef",
    );
    assert.match(
      chatSrc,
      /subscribeApiTransport\(\(event\) => \{\s*if \(event\.type === "offline"\) \{\s*pendingReconnectRef\.current = false;\s*return;\s*\}\s*if \(event\.type !== "reconnect"\) return;\s*if \(!activeRef\.current\) \{\s*pendingReconnectRef\.current = true;\s*return;\s*\}\s*runReconnectRecovery\(\);\s*\}\);/,
      "subscribeApiTransport must clear pendingReconnectRef on offline, queue reconnect when inactive, and run immediately when active",
    );

    // 4. Active effect replays queued reconnect recovery once when returning to Chat
    assert.match(
      chatSrc,
      /useEffect\(\(\) => \{\s*if \(!active \|\| !pendingReconnectRef\.current\) return;\s*pendingReconnectRef\.current = false;\s*runReconnectRecovery\(\);\s*\}, \[active, runReconnectRecovery\]\);/,
      "Chat.tsx must replay queued reconnect recovery when active becomes true",
    );
  });
});
