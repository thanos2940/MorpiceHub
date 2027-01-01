import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { createServer } from "vite";

// ---------------------------------------------------------------------------
// In-memory Storage mock (supports quota failure simulation)
// ---------------------------------------------------------------------------
function createMemoryStorage(options = {}) {
  const map = new Map();
  let throwOnSet = Boolean(options.throwOnSet);
  let throwOnSetAfter = options.throwOnSetAfter ?? Infinity;
  let setCalls = 0;

  return {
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
      setCalls += 1;
      if (throwOnSet || setCalls > throwOnSetAfter) {
        const err = new Error("QuotaExceededError");
        err.name = "QuotaExceededError";
        throw err;
      }
      map.set(String(k), String(v));
    },
    removeItem(k) {
      map.delete(String(k));
    },
    clear() {
      map.clear();
    },
    _dump() {
      return Object.fromEntries(map.entries());
    },
    _setThrowOnSet(val) {
      throwOnSet = val;
    },
  };
}

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? "OK" : "Error",
    async json() {
      return body;
    },
  };
}

const alice = {
  id: 1,
  username: "alice",
  email: "alice@example.com",
  avatar_url: "https://example.com/a.png",
  role: "user",
  locale: "en",
  can_request: true,
};

const bob = {
  id: 2,
  username: "bob",
  email: null,
  avatar_url: null,
  role: "admin",
  locale: "el",
  can_request: true,
};

let server;
let storeMod;
let apiMod;
let storage;
const originalFetch = globalThis.fetch;

before(async () => {
  server = await createServer({
    server: { middlewareMode: true },
    appType: "custom",
    logLevel: "silent",
  });
  storeMod = await server.ssrLoadModule("./src/utils/offlineStore.ts");
  apiMod = await server.ssrLoadModule("./src/api.ts");
});

after(async () => {
  globalThis.fetch = originalFetch;
  await server?.close();
});

beforeEach(() => {
  storage = createMemoryStorage();
  globalThis.localStorage = storage;
  apiMod.clearApiCache();
});

describe("offlineStore unit behavior", () => {
  it("saves and reads minimal User snapshot and strips unexpected secret fields", () => {
    const dirtyUser = {
      ...alice,
      access_token: "super-secret",
      cookie: "session=xyz",
      password_hash: "nope",
    };

    assert.equal(storeMod.saveOfflineUser(dirtyUser), true);
    const loaded = storeMod.readOfflineUser();
    assert.deepEqual(loaded, alice);
    assert.equal("access_token" in loaded, false);
    assert.equal("cookie" in loaded, false);
    assert.equal("password_hash" in loaded, false);

    const raw = storage.getItem(`${storeMod.OFFLINE_STORE_PREFIX}user`);
    assert.ok(raw && !raw.includes("super-secret") && !raw.includes("session=xyz"));
  });

  it("handles corrupt JSON and invalid envelopes cleanly by removing bad keys", () => {
    storeMod.saveOfflineUser(alice);
    const userKey = `${storeMod.OFFLINE_STORE_PREFIX}user`;
    const apiKey = `${storeMod.OFFLINE_STORE_PREFIX}api:/requests/me`;
    const convKey = `${storeMod.OFFLINE_STORE_PREFIX}conv:42`;

    storage.setItem(userKey, "{not-valid-json");
    assert.equal(storeMod.readOfflineUser(), null);
    assert.equal(storage.getItem(userKey), null);

    storeMod.saveOfflineUser(alice);
    storage.setItem(apiKey, JSON.stringify({ v: 99, data: {} }));
    assert.equal(storeMod.readOfflineApiSnapshot("/requests/me")?.data ?? null, null);
    assert.equal(storage.getItem(apiKey), null);

    storage.setItem(convKey, "truncated");
    assert.equal(storeMod.readOfflineConversation(42), null);
    assert.equal(storage.getItem(convKey), null);
  });

  it("degrades gracefully when localStorage throws quota or access errors", () => {
    storage._setThrowOnSet(true);
    assert.equal(storeMod.saveOfflineUser(alice), false);
    // Writes are queued, so a full disk only shows once they are flushed.
    storeMod.saveOfflineApiResponse("/config", { app_name: "Hub" });
    storeMod.flushPendingOfflineWrites();
    assert.equal(storeMod.readOfflineApiSnapshot("/config"), null);
    assert.equal(storeMod.saveOfflineConversations({ conversations: [] }), false);
    assert.equal(storeMod.saveOfflineConversation(1, { id: 1, title: "t", messages: [] }), false);
    assert.equal(storeMod.readOfflineUser(), null);

    // Oversized entry exceeding MAX_OFFLINE_ENTRY_BYTES is rejected.
    storage._setThrowOnSet(false);
    storeMod.saveOfflineUser(alice);
    const huge = "x".repeat(storeMod.MAX_OFFLINE_ENTRY_BYTES + 1024);
    assert.equal(storeMod.saveOfflineApiResponse("/requests/me", { blob: huge }), false);
    assert.equal(storeMod.readOfflineApiSnapshot("/requests/me")?.data ?? null, null);
  });

  it("enforces path allowlist and excludes /auth/* and force=true URLs", () => {
    storeMod.saveOfflineUser(alice);

    assert.equal(storeMod.isOfflineEligiblePath("/auth/me"), false);
    assert.equal(storeMod.isOfflineEligiblePath("/auth/pin"), false);
    assert.equal(storeMod.isOfflineEligiblePath("/requests/me?force=true"), false);
    assert.equal(storeMod.isOfflineEligiblePath("/admin/overview"), false);
    assert.equal(storeMod.isOfflineEligiblePath("/config"), true);
    assert.equal(storeMod.isOfflineEligiblePath("/requests/me"), true);
    assert.equal(storeMod.isOfflineEligiblePath("/requests/me?limit=100"), true);
    assert.equal(storeMod.isOfflineEligiblePath("/subtitles/me"), true);
    assert.equal(storeMod.isOfflineEligiblePath("/status/playback-checkup"), true);

    assert.equal(storeMod.saveOfflineApiResponse("/auth/me", alice), false);
    assert.equal(storeMod.readOfflineApiSnapshot("/auth/me")?.data ?? null, null);
  });

  it("scopes cached API and conversation snapshots by user ID and clears on user switch", () => {
    storeMod.saveOfflineUser(alice);
    storeMod.saveOfflineApiResponse("/config", { app_name: "MorpiceHub" });
    storeMod.saveOfflineApiResponse("/requests/me", { requests: [{ id: "a1", title: "Alice Movie" }] });
    storeMod.saveOfflineConversations({ conversations: [{ id: 10, title: "Alice Chat", updated_at: "" }] });
    storeMod.saveOfflineConversation(10, { id: 10, title: "Alice Chat", messages: [] });

    // Switching to Bob clears Alice's user-scoped snapshots but preserves public /config.
    storeMod.saveOfflineUser(bob);
    assert.deepEqual(storeMod.readOfflineApiSnapshot("/config")?.data ?? null, { app_name: "MorpiceHub" });
    assert.equal(storeMod.readOfflineApiSnapshot("/requests/me")?.data ?? null, null);
    assert.equal(storeMod.readOfflineConversations(), null);
    assert.equal(storeMod.readOfflineConversation(10), null);

    // Even if a stale Alice-owned entry somehow remained, ownerId check blocks Bob from reading it.
    storage.setItem(
      `${storeMod.OFFLINE_STORE_PREFIX}api:/subtitles/me`,
      JSON.stringify({ v: 1, ownerId: alice.id, savedAt: Date.now(), data: { requests: [] } }),
    );
    assert.equal(storeMod.readOfflineApiSnapshot("/subtitles/me")?.data ?? null, null);
  });

  it("enforces LRU cap on cached conversations and refreshes recency on read", async () => {
    storeMod.saveOfflineUser(alice);
    const originalNow = Date.now;
    let clock = 1_000;
    Date.now = () => (clock += 10);

    try {
      for (let i = 1; i <= storeMod.MAX_CACHED_CONVERSATIONS; i++) {
        storeMod.saveOfflineConversation(i, { id: i, title: `Chat ${i}`, messages: [] });
      }
      // Touch conversation 1 so it becomes the most recently accessed.
      assert.equal(storeMod.readOfflineConversation(1)?.id, 1);

      // Adding one more conversation should evict conversation 2 (oldest), keeping 1.
      const overflowId = storeMod.MAX_CACHED_CONVERSATIONS + 1;
      storeMod.saveOfflineConversation(overflowId, {
        id: overflowId,
        title: `Chat ${overflowId}`,
        messages: [],
      });

      assert.equal(storeMod.readOfflineConversation(2), null);
      assert.equal(storeMod.readOfflineConversation(1)?.id, 1);
      assert.equal(storeMod.readOfflineConversation(overflowId)?.id, overflowId);

      // Removing a conversation deletes it from storage.
      storeMod.removeOfflineConversation(1);
      assert.equal(storeMod.readOfflineConversation(1), null);
    } finally {
      Date.now = originalNow;
    }
  });

  it("clearOfflineStore wipes only morpice_offline_v1: keys and preserves unrelated keys", () => {
    storage.setItem("morpice_signed_in_hint", "1");
    storage.setItem("theme", "dark");
    storeMod.saveOfflineUser(alice);
    storeMod.saveOfflineApiResponse("/config", { app_name: "Hub" });
    storeMod.saveOfflineConversations({ conversations: [] });
    storeMod.saveOfflineConversation(5, { id: 5, title: "c5", messages: [] });

    storeMod.clearOfflineStore();

    assert.equal(storage.getItem("morpice_signed_in_hint"), "1");
    assert.equal(storage.getItem("theme"), "dark");
    for (const key of Object.keys(storage._dump())) {
      assert.equal(key.startsWith(storeMod.OFFLINE_STORE_PREFIX), false, `leftover key: ${key}`);
    }
  });

  it("readOfflineApiSnapshot preserves savedAt, memoizes object references, and expires stale entries", () => {
    const originalNow = Date.now;
    let clock = 1_700_000_000_000;
    Date.now = () => clock;

    try {
      storeMod.saveOfflineUser(alice);
      const savedTime = clock;
      assert.equal(
        storeMod.saveOfflineApiResponse("/requests/me", { requests: [{ id: "r1", title: "Dune" }] }),
        true,
      );

      const snap1 = storeMod.readOfflineApiSnapshot("/requests/me");
      assert.ok(snap1, "snapshot should exist before expiry");
      assert.equal(snap1.savedAt, savedTime);
      assert.deepEqual(snap1.data, { requests: [{ id: "r1", title: "Dune" }] });

      // Repeated reads return the exact same memoized object reference.
      clock += 60_000;
      const snap2 = storeMod.readOfflineApiSnapshot("/requests/me");
      assert.strictEqual(snap2, snap1);
      assert.strictEqual(snap2.data, snap1.data);
      assert.strictEqual(storeMod.readOfflineApiSnapshot("/requests/me")?.data ?? null, snap1.data);

      // Saving a newer snapshot invalidates the memoized reference and updates savedAt.
      clock += 60_000;
      const updatedTime = clock;
      storeMod.saveOfflineApiResponse("/requests/me", { requests: [{ id: "r2", title: "Arrival" }] });
      const snap3 = storeMod.readOfflineApiSnapshot("/requests/me");
      assert.ok(snap3);
      assert.equal(snap3.savedAt, updatedTime);
      assert.notStrictEqual(snap3.data, snap1.data);
      assert.equal(snap3.data.requests[0].id, "r2");

      // Advancing past MAX_OFFLINE_API_AGE_MS rejects and removes the expired entry.
      clock = updatedTime + storeMod.MAX_OFFLINE_API_AGE_MS + 1;
      assert.equal(storeMod.readOfflineApiSnapshot("/requests/me"), null);
      assert.equal(storeMod.readOfflineApiSnapshot("/requests/me")?.data ?? null, null);
      assert.equal(storage.getItem(`${storeMod.OFFLINE_STORE_PREFIX}api:/requests/me`), null);
    } finally {
      Date.now = originalNow;
    }
  });
});

describe("api.ts offline fallback integration", () => {
  it("persists eligible GETs and conversations on success, falls back on NetworkError, and emits offline", async () => {
    storeMod.saveOfflineUser(alice);
    const events = [];
    const unsubscribe = apiMod.subscribeApiTransport((ev) => events.push(ev));

    try {
      globalThis.fetch = async (url) => {
        if (url.endsWith("/requests/me")) {
          return jsonResponse({ requests: [{ id: "r1", title: "Dune" }] });
        }
        if (url.endsWith("/chat/conversations")) {
          return jsonResponse({
            conversations: [{ id: 7, title: "Test Chat", updated_at: "2026-01-01T00:00:00Z" }],
          });
        }
        if (url.includes("/chat/conversations/7?limit=40&before_id=100")) {
          return jsonResponse({
            id: 7,
            title: "Test Chat",
            has_more: false,
            next_before_id: null,
            messages: [{ id: 1, role: "user", content: "Old page", tools: [], created_at: "" }],
          });
        }
        if (url.includes("/chat/conversations/7")) {
          return jsonResponse({
            id: 7,
            title: "Test Chat",
            has_more: true,
            next_before_id: 100,
            messages: [{ id: 101, role: "assistant", content: "Latest", tools: [], created_at: "" }],
          });
        }
        return jsonResponse({ ok: true });
      };

      const liveReq = await apiMod.api.myRequests();
      assert.equal(apiMod.getOfflineSnapshotMeta(liveReq), null);
      assert.equal(apiMod.isTransportOffline(), false);
      const liveList = await apiMod.api.conversations();
      assert.equal("fromOfflineCache" in liveList, false);
      await apiMod.api.conversation(7);
      // Paginating older messages must NOT overwrite the latest page snapshot.
      await apiMod.api.conversation(7, { limit: 40, beforeId: 100 });

      // Simulate going offline. In-memory cache expires/is bypassed via force: true.
      events.length = 0;
      globalThis.fetch = async () => {
        throw new TypeError("Failed to fetch");
      };

      const reqFallback = await apiMod.api.myRequests({ force: true });
      assert.deepEqual(reqFallback, { requests: [{ id: "r1", title: "Dune" }] });
      assert.deepEqual(events.at(-1), { type: "offline" });
      assert.equal(apiMod.isTransportOffline(), true);
      const reqMeta = apiMod.getOfflineSnapshotMeta(reqFallback);
      assert.ok(reqMeta && reqMeta.offline === true && typeof reqMeta.savedAt === "number");
      assert.equal(reqMeta.path, "/requests/me");

      // Repeated offline fallback returns the same object reference (memoized).
      const reqFallback2 = await apiMod.api.myRequests({ force: true });
      assert.strictEqual(reqFallback2, reqFallback);

      const listFallback = await apiMod.api.conversations({ force: true });
      assert.equal(listFallback.conversations[0].id, 7);
      assert.equal(listFallback.fromOfflineCache, true);

      const convFallback = await apiMod.api.conversation(7);
      assert.equal(convFallback.messages[0].content, "Latest");

      // /auth/me must NEVER fall back offline.
      await assert.rejects(() => apiMod.api.me(), apiMod.NetworkError);

      // HTTP 401 wipes both in-memory and persistent offline snapshots.
      globalThis.fetch = async () => jsonResponse({ detail: "Unauthorized" }, 401);
      await assert.rejects(() => apiMod.api.me(), apiMod.ApiError);
      assert.equal(apiMod.isTransportOffline(), false);
      assert.equal(storeMod.readOfflineUser(), null);
      assert.equal(storeMod.readOfflineConversations(), null);
      assert.equal(storeMod.readOfflineConversation(7), null);
      assert.equal(storeMod.readOfflineApiSnapshot("/requests/me")?.data ?? null, null);
    } finally {
      unsubscribe();
    }
  });

  it("bypasses cached conversation on NetworkError when skipOfflineCache is true, while preserving normal fallback and online cache refresh", async () => {
    storeMod.saveOfflineUser(alice);
    const events = [];
    const unsubscribe = apiMod.subscribeApiTransport((ev) => events.push(ev));

    const cachedSnapshot = {
      id: 42,
      title: "Confirm Chat",
      has_more: false,
      next_before_id: null,
      messages: [
        {
          id: 201,
          role: "assistant",
          content: "Confirm subtitle request?",
          tools: [],
          confirmations: [
            {
              token: "tok-idle-cache",
              kind: "request_subtitles",
              payload: {},
              state: "pending",
              outcome: null,
              live_status: "idle",
            },
          ],
          created_at: "2026-01-01T00:00:00Z",
        },
      ],
    };

    try {
      globalThis.fetch = async () => jsonResponse(cachedSnapshot);
      await apiMod.api.conversation(42);
      assert.equal(
        storeMod.readOfflineConversation(42)?.messages?.[0]?.confirmations?.[0]?.live_status,
        "idle",
      );

      // Drop connectivity: skipOfflineCache: true must reject with NetworkError instead of returning cached live_status: "idle".
      events.length = 0;
      globalThis.fetch = async () => {
        throw new TypeError("Failed to fetch");
      };

      await assert.rejects(
        () => apiMod.api.conversation(42, { skipOfflineCache: true }),
        apiMod.NetworkError,
      );
      assert.deepEqual(events.at(-1), { type: "offline" });

      // Normal reads (omitted or skipOfflineCache: false) still return the cached snapshot.
      const defaultFallback = await apiMod.api.conversation(42);
      assert.equal(defaultFallback.messages[0].confirmations[0].live_status, "idle");

      const explicitFalseFallback = await apiMod.api.conversation(42, { skipOfflineCache: false });
      assert.equal(explicitFalseFallback.messages[0].confirmations[0].live_status, "idle");

      // Once connectivity returns, skipOfflineCache: true fetches live state and refreshes localStorage.
      const liveResolvedSnapshot = {
        ...cachedSnapshot,
        messages: [
          {
            ...cachedSnapshot.messages[0],
            confirmations: [
              {
                token: "tok-idle-cache",
                kind: "request_subtitles",
                payload: {},
                state: "resolved",
                outcome: "Subtitles requested.",
              },
            ],
          },
        ],
      };
      globalThis.fetch = async () => jsonResponse(liveResolvedSnapshot);

      const live = await apiMod.api.conversation(42, { skipOfflineCache: true });
      assert.equal(live.messages[0].confirmations[0].state, "resolved");
      assert.equal(
        storeMod.readOfflineConversation(42)?.messages?.[0]?.confirmations?.[0]?.state,
        "resolved",
      );
    } finally {
      unsubscribe();
    }
  });

  it("skips chat offline writes on fresh hits, SWR hits, unchanged revalidations, and epoch changes, and coalesces changed writes onto idle flush", async () => {
    const origWindow = globalThis.window;
    const origDocument = globalThis.document;
    const origDateNow = Date.now;
    const origJsonStringify = JSON.stringify;

    let now = 1_700_000_000_000;
    Date.now = () => now;

    const idleQueue = [];
    let nextIdleId = 1;
    const windowListeners = new Map();
    const documentListeners = new Map();
    const mockWindow = {
      requestIdleCallback(cb) {
        const id = nextIdleId++;
        idleQueue.push({ id, cb });
        return id;
      },
      cancelIdleCallback(id) {
        const idx = idleQueue.findIndex((item) => item.id === id);
        if (idx !== -1) idleQueue.splice(idx, 1);
      },
      addEventListener(type, fn) {
        if (!windowListeners.has(type)) windowListeners.set(type, new Set());
        windowListeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        windowListeners.get(type)?.delete(fn);
      },
      dispatchEvent(ev) {
        for (const fn of windowListeners.get(ev.type) ?? []) fn(ev);
      },
    };
    const mockDocument = {
      visibilityState: "visible",
      addEventListener(type, fn) {
        if (!documentListeners.has(type)) documentListeners.set(type, new Set());
        documentListeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        documentListeners.get(type)?.delete(fn);
      },
      dispatchEvent(ev) {
        for (const fn of documentListeners.get(ev.type) ?? []) fn(ev);
      },
    };

    let setItemCalls = 0;
    const setItemKeys = [];
    const trackedStorage = {
      get length() {
        return storage.length;
      },
      key(i) {
        return storage.key(i);
      },
      getItem(k) {
        return storage.getItem(k);
      },
      setItem(k, v) {
        setItemCalls += 1;
        setItemKeys.push(k);
        return storage.setItem(k, v);
      },
      removeItem(k) {
        return storage.removeItem(k);
      },
      clear() {
        return storage.clear();
      },
    };

    const rawTextResponse = (text, status = 200) => ({
      ok: status >= 200 && status < 300,
      status,
      statusText: status === 200 ? "OK" : "Error",
      async text() {
        return text;
      },
      async json() {
        return JSON.parse(text);
      },
    });

    globalThis.window = mockWindow;
    globalThis.document = mockDocument;
    globalThis.localStorage = trackedStorage;

    let stringifyCalls = 0;
    const resetCounters = () => {
      setItemCalls = 0;
      setItemKeys.length = 0;
      stringifyCalls = 0;
    };

    try {
      storeMod.saveOfflineUser(alice);
      JSON.stringify = (...args) => {
        stringifyCalls += 1;
        return origJsonStringify(...args);
      };

      let listRaw = origJsonStringify({
        conversations: [{ id: 11, title: "Thread 11", updated_at: "2026-01-01T00:00:00Z" }],
      });
      let convRaw = origJsonStringify({
        id: 11,
        title: "Thread 11",
        has_more: false,
        next_before_id: null,
        messages: [{ id: 1, role: "assistant", content: "Hello", tools: [], created_at: "" }],
      });

      let fetchCount = 0;
      globalThis.fetch = async (url) => {
        fetchCount += 1;
        if (url.endsWith("/chat/conversations")) return rawTextResponse(listRaw);
        if (url.endsWith("/chat/conversations/11")) return rawTextResponse(convRaw);
        return rawTextResponse(origJsonStringify({ ok: true }));
      };

      // 1. Cold fetches queue coalesced idle writes with ZERO synchronous localStorage.setItem calls.
      resetCounters();
      await apiMod.api.conversations();
      await apiMod.api.conversation(11);
      assert.equal(setItemCalls, 0, "changed chat reads must defer localStorage.setItem off the interaction frame");
      assert.equal(stringifyCalls, 0, "changed chat reads must defer JSON.stringify until idle flush");
      assert.equal(idleQueue.length, 1, "multiple chat writes must coalesce into a single idle callback");

      // Running the idle callback flushes both snapshots and writes CONV_INDEX_KEY once.
      const firstIdle = idleQueue.shift();
      firstIdle.cb();
      assert.deepEqual(setItemKeys, [
        `${storeMod.OFFLINE_STORE_PREFIX}conversations`,
        `${storeMod.OFFLINE_STORE_PREFIX}conv:11`,
        `${storeMod.OFFLINE_STORE_PREFIX}conv_index`,
      ]);

      // 2. Fresh responseCache hits -> 0 network fetches, 0 idle writes, 0 storage writes.
      resetCounters();
      const fetchesBeforeFresh = fetchCount;
      await apiMod.api.conversations();
      await apiMod.api.conversation(11);
      assert.equal(fetchCount, fetchesBeforeFresh);
      assert.equal(idleQueue.length, 0, "fresh cache hits must not schedule offline writes");
      assert.equal(setItemCalls, 0);
      assert.equal(stringifyCalls, 0);

      // 3. Stale-while-revalidate hits with unchanged payload -> 0 idle writes, 0 storage writes.
      now += 45_000; // past SLOW ttlMs (30s), within staleMs (180s)
      resetCounters();
      await apiMod.api.conversations();
      await apiMod.api.conversation(11);
      // Let background revalidations settle.
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(idleQueue.length, 0, "SWR hits with unchanged payload must not schedule offline writes");
      assert.equal(setItemCalls, 0);
      assert.equal(stringifyCalls, 0);

      // 4. Unchanged-fingerprint forced poll (confirmation reconciliation) -> 0 idle writes, 0 storage writes.
      resetCounters();
      await apiMod.api.conversation(11, { force: true });
      await apiMod.api.conversations({ revalidate: "await", force: true });
      assert.equal(idleQueue.length, 0, "unchanged forced polls must not schedule offline writes");
      assert.equal(setItemCalls, 0);
      assert.equal(stringifyCalls, 0);

      // 5. Changed network response schedules one idle write and flushes cleanly on pagehide.
      convRaw = origJsonStringify({
        id: 11,
        title: "Thread 11",
        has_more: false,
        next_before_id: null,
        messages: [{ id: 2, role: "assistant", content: "Updated", tools: [], created_at: "" }],
      });
      resetCounters();
      await apiMod.api.conversation(11, { force: true });
      assert.equal(setItemCalls, 0, "changed fetch must defer write until flush");
      assert.equal(idleQueue.length, 1);

      mockWindow.dispatchEvent({ type: "pagehide" });
      assert.equal(idleQueue.length, 0, "pagehide must cancel scheduled idle callback after flushing");
      assert.equal(setItemKeys.includes(`${storeMod.OFFLINE_STORE_PREFIX}conv:11`), true);
      assert.equal(storeMod.readOfflineConversation(11)?.messages?.[0]?.content, "Updated");

      // 6. visibilitychange (hidden) flushes pending writes while visible does not.
      listRaw = origJsonStringify({
        conversations: [{ id: 11, title: "Renamed Thread 11", updated_at: "2026-01-02T00:00:00Z" }],
      });
      resetCounters();
      await apiMod.api.conversations({ force: true });
      assert.equal(setItemCalls, 0);
      assert.equal(idleQueue.length, 1);

      mockDocument.visibilityState = "visible";
      mockDocument.dispatchEvent({ type: "visibilitychange" });
      assert.equal(setItemCalls, 0, "visibilitychange while visible must not flush");

      mockDocument.visibilityState = "hidden";
      mockDocument.dispatchEvent({ type: "visibilitychange" });
      assert.equal(setItemKeys.includes(`${storeMod.OFFLINE_STORE_PREFIX}conversations`), true);
      assert.equal(idleQueue.length, 0);

      // 7. Epoch change while fetch is in flight skips persisting chat snapshot.
      let releaseFetch;
      globalThis.fetch = () =>
        new Promise((resolve) => {
          releaseFetch = () =>
            resolve(
              rawTextResponse(
                origJsonStringify({
                  conversations: [{ id: 99, title: "Stale Epoch", updated_at: "2026-01-03T00:00:00Z" }],
                }),
              ),
            );
        });
      resetCounters();
      const inFlightReq = apiMod.api.conversations({ force: true });
      apiMod.clearApiCache();
      releaseFetch();
      await inFlightReq;
      assert.equal(idleQueue.length, 0, "stale-epoch response must not schedule chat snapshot write");
      assert.equal(setItemCalls, 0);
      assert.equal(
        storeMod.readOfflineConversations(),
        null,
        "stale-epoch response must not repopulate offline conversations after clearApiCache()",
      );
    } finally {
      storeMod.clearOfflineStore();
      JSON.stringify = origJsonStringify;
      Date.now = origDateNow;
      globalThis.window = origWindow;
      globalThis.document = origDocument;
    }
  });
});

describe("offlineStore owner memoization, deferred LRU, and quota guardrails", () => {
  it("memoizes currentOwnerId across repeated operations and invalidates on account switch, clearOfflineStore, and storage events", () => {
    const origWindow = globalThis.window;
    const origJsonParse = JSON.parse;
    const windowListeners = new Map();
    const mockWindow = {
      addEventListener(type, fn) {
        if (!windowListeners.has(type)) windowListeners.set(type, new Set());
        windowListeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        windowListeners.get(type)?.delete(fn);
      },
      dispatchEvent(ev) {
        for (const fn of windowListeners.get(ev.type) ?? []) fn(ev);
      },
    };
    globalThis.window = mockWindow;

    let userParseCalls = 0;
    JSON.parse = (text, ...rest) => {
      if (typeof text === "string" && text.includes('"username"')) {
        userParseCalls += 1;
      }
      return origJsonParse(text, ...rest);
    };

    try {
      storeMod.saveOfflineUser(alice);
      userParseCalls = 0;

      // Repeated snapshot writes and reads with unchanged USER_KEY perform zero USER_KEY JSON.parse calls.
      for (let i = 0; i < 5; i++) {
        storeMod.saveOfflineApiResponse("/requests/me", { requests: [{ id: `r${i}` }] });
        storeMod.readOfflineApiSnapshot("/requests/me");
        storeMod.saveOfflineConversation(1, { id: 1, title: `t${i}`, messages: [] });
        storeMod.readOfflineConversation(1);
      }
      assert.equal(userParseCalls, 0, "memoized currentOwnerId must avoid repeated USER_KEY JSON.parse calls");

      // Switching accounts updates memoized owner immediately and cancels Alice's queued writes.
      storeMod.saveOfflineUser(bob);
      storeMod.flushPendingChatWrites();
      assert.equal(storeMod.readOfflineConversation(1), null, "account switch must cancel previous user's queued writes");
      assert.equal(storage.getItem(`${storeMod.OFFLINE_STORE_PREFIX}conv:1`), null);

      // Bob's writes belong to Bob.
      storeMod.saveOfflineConversation(2, { id: 2, title: "Bob chat", messages: [] });
      storeMod.flushPendingChatWrites();
      assert.equal(storeMod.readOfflineConversation(2)?.id, 2);

      // clearOfflineStore invalidates memoized owner immediately.
      storeMod.clearOfflineStore();
      assert.equal(storeMod.readOfflineConversation(2), null);
      assert.equal(storeMod.saveOfflineConversations({ conversations: [] }), false);

      // Cross-tab storage event on USER_KEY invalidates memoized owner immediately.
      storeMod.saveOfflineUser(alice);
      storeMod.saveOfflineConversation(3, { id: 3, title: "Alice chat", messages: [] });
      // Simulate another tab switching USER_KEY to Bob directly in storage.
      storage.setItem(
        `${storeMod.OFFLINE_STORE_PREFIX}user`,
        JSON.stringify({ v: 1, savedAt: Date.now(), data: bob }),
      );
      mockWindow.dispatchEvent({ type: "storage", key: `${storeMod.OFFLINE_STORE_PREFIX}user` });
      storeMod.flushPendingChatWrites();
      assert.equal(storeMod.readOfflineConversation(3), null, "storage event switching user must drop previous user's queued writes");
      assert.equal(storage.getItem(`${storeMod.OFFLINE_STORE_PREFIX}conv:3`), null);
    } finally {
      storeMod.clearOfflineStore();
      JSON.parse = origJsonParse;
      globalThis.window = origWindow;
    }
  });

  it("defers read-side LRU touches, skips >256 KiB entries, and evicts oldest conversation on quota failure", () => {
    const origWindow = globalThis.window;
    const origDateNow = Date.now;
    let now = 10_000;
    Date.now = () => (now += 100);

    const idleQueue = [];
    let nextIdleId = 1;
    globalThis.window = {
      requestIdleCallback(cb) {
        const id = nextIdleId++;
        idleQueue.push({ id, cb });
        return id;
      },
      cancelIdleCallback(id) {
        const idx = idleQueue.findIndex((item) => item.id === id);
        if (idx !== -1) idleQueue.splice(idx, 1);
      },
      addEventListener() {},
      removeEventListener() {},
    };

    try {
      storeMod.saveOfflineUser(alice);

      // Persist conversations 1 and 2, then flush.
      storeMod.saveOfflineConversation(1, { id: 1, title: "Oldest", messages: [] });
      storeMod.saveOfflineConversation(2, { id: 2, title: "Newer", messages: [] });
      storeMod.flushPendingChatWrites();

      const indexBeforeTouch = storage.getItem(`${storeMod.OFFLINE_STORE_PREFIX}conv_index`);
      // Reading conversation 1 defers LRU touch instead of synchronously rewriting CONV_INDEX_KEY.
      assert.equal(storeMod.readOfflineConversation(1)?.id, 1);
      assert.equal(
        storage.getItem(`${storeMod.OFFLINE_STORE_PREFIX}conv_index`),
        indexBeforeTouch,
        "readOfflineConversation must not synchronously rewrite CONV_INDEX_KEY",
      );
      assert.equal(idleQueue.length, 1);
      idleQueue.shift().cb();
      const indexAfterTouch = JSON.parse(storage.getItem(`${storeMod.OFFLINE_STORE_PREFIX}conv_index`));
      assert.equal(indexAfterTouch[indexAfterTouch.length - 1].id, 1, "flushed touch must move conv 1 to most recent");

      // Oversized (>256 KiB) conversation payload is skipped safely on flush.
      const oversized = "x".repeat(storeMod.MAX_OFFLINE_ENTRY_BYTES + 1024);
      storeMod.saveOfflineConversation(99, { id: 99, title: "Huge", blob: oversized });
      storeMod.flushPendingChatWrites();
      assert.equal(storage.getItem(`${storeMod.OFFLINE_STORE_PREFIX}conv:99`), null);
      assert.equal(storeMod.readOfflineConversation(99), null);

      // Quota recovery: throw once on conv:3 write, expect eviction of oldest (conv:2 since conv:1 was touched) and successful retry.
      let failOnceForConv3 = true;
      const quotaStorage = {
        get length() {
          return storage.length;
        },
        key(i) {
          return storage.key(i);
        },
        getItem(k) {
          return storage.getItem(k);
        },
        setItem(k, v) {
          if (k === `${storeMod.OFFLINE_STORE_PREFIX}conv:3` && failOnceForConv3) {
            failOnceForConv3 = false;
            const err = new Error("QuotaExceededError");
            err.name = "QuotaExceededError";
            throw err;
          }
          return storage.setItem(k, v);
        },
        removeItem(k) {
          return storage.removeItem(k);
        },
        clear() {
          return storage.clear();
        },
      };
      globalThis.localStorage = quotaStorage;

      storeMod.saveOfflineConversation(3, { id: 3, title: "After quota recovery", messages: [] });
      storeMod.flushPendingChatWrites();

      assert.equal(storage.getItem(`${storeMod.OFFLINE_STORE_PREFIX}conv:2`), null, "quota recovery must evict oldest conversation");
      assert.equal(storeMod.readOfflineConversation(1)?.id, 1);
      assert.equal(storeMod.readOfflineConversation(3)?.id, 3);
    } finally {
      storeMod.clearOfflineStore();
      Date.now = origDateNow;
      globalThis.window = origWindow;
    }
  });
});

describe("offlineStore queued API snapshot writes", () => {
  const P = () => storeMod.OFFLINE_STORE_PREFIX;
  const realNow = Date.now;
  let clock;
  let writes;
  let parses;
  const realParse = JSON.parse;

  beforeEach(() => {
    clock = 1_700_000_000_000;
    Date.now = () => clock;
    storeMod.saveOfflineUser(alice);
    writes = [];
    const setItem = storage.setItem;
    storage.setItem = (k, v) => {
      setItem(k, v);
      writes.push(k.slice(P().length));
    };
    parses = 0;
    JSON.parse = (...args) => {
      parses += 1;
      return realParse(...args);
    };
  });
  afterEach(() => {
    storeMod.clearOfflineStore();
    Date.now = realNow;
    JSON.parse = realParse;
  });

  it("batches writes, updates the index once, and reads queued data back", () => {
    storeMod.saveOfflineApiResponse("/requests/me", { n: 1 });
    storeMod.saveOfflineApiResponse("/requests/me", { n: 2 });
    storeMod.saveOfflineApiResponse("/status/me", { s: 1 }, '{"s":1}');
    assert.deepEqual(writes, [], "nothing is written while the page is busy");

    const queued = storeMod.readOfflineApiSnapshot("/requests/me");
    assert.deepEqual(queued, { data: { n: 2 }, savedAt: clock });

    storeMod.flushPendingOfflineWrites();
    assert.deepEqual(writes, ["api:/requests/me", "api:/status/me", "api_index"]);
    assert.strictEqual(storeMod.readOfflineApiSnapshot("/requests/me"), queued);
    assert.deepEqual(realParse(storage.getItem(`${P()}api:/status/me`)), {
      v: 1,
      ownerId: alice.id,
      savedAt: clock,
      data: { s: 1 },
    });
  });

  it("moves an unchanged snapshot forward by writing only the index", () => {
    const data = { n: 1 };
    storeMod.saveOfflineApiResponse("/requests/me", data);
    storeMod.flushPendingOfflineWrites();
    const before = storeMod.readOfflineApiSnapshot("/requests/me");

    clock += 61_000;
    writes.length = 0;
    storeMod.touchOfflineApiResponse("/requests/me", data);
    assert.equal(storeMod.readOfflineApiSavedAt("/requests/me"), clock, "before the flush");
    storeMod.flushPendingOfflineWrites();
    assert.deepEqual(writes, ["api_index"]);

    parses = 0;
    assert.equal(storeMod.readOfflineApiSavedAt("/requests/me"), clock);
    const after = storeMod.readOfflineApiSnapshot("/requests/me");
    assert.equal(after.savedAt, clock);
    assert.strictEqual(after.data, before.data);
    assert.strictEqual(storeMod.readOfflineApiSnapshot("/requests/me"), after);
    assert.equal(parses, 0, "neither read parses the payload again");

    // The 24 hours count from the last confirmation, not the first write.
    clock += storeMod.MAX_OFFLINE_API_AGE_MS - 1_000;
    assert.ok(storeMod.readOfflineApiSnapshot("/requests/me"));
    clock += 2_000;
    assert.equal(storeMod.readOfflineApiSavedAt("/requests/me"), null);
    assert.equal(storage.getItem(`${P()}api:/requests/me`), null);
  });

  it("rewrites the payload when another tab replaced it since", () => {
    const key = `${P()}api:/requests/me`;
    storeMod.saveOfflineApiResponse("/requests/me", { n: 1 });
    storeMod.flushPendingOfflineWrites();
    storage.setItem(
      key,
      JSON.stringify({ v: 1, ownerId: alice.id, savedAt: clock + 5, data: { n: "other tab" } }),
    );
    clock += 61_000;
    storeMod.touchOfflineApiResponse("/requests/me", { n: 1 });
    storeMod.flushPendingOfflineWrites();
    assert.deepEqual(storeMod.readOfflineApiSnapshot("/requests/me"), { data: { n: 1 }, savedAt: clock });
  });

  it("reads snapshots and index entries written by older versions", () => {
    const savedAt = clock - 1_000;
    storage.setItem(
      `${P()}api:/requests/me`,
      JSON.stringify({ v: 1, ownerId: alice.id, savedAt, data: { n: 1 } }),
    );
    storage.setItem(`${P()}api_index`, JSON.stringify([{ path: "/requests/me", accessedAt: savedAt }]));
    assert.equal(storeMod.readOfflineApiSavedAt("/requests/me"), savedAt);
    assert.equal(storeMod.readOfflineApiSnapshot("/requests/me").savedAt, savedAt);
  });

  it("drops queued writes of the previous account but keeps /config", () => {
    storeMod.saveOfflineApiResponse("/config", { app_name: "Hub" });
    storeMod.saveOfflineApiResponse("/requests/me", { secret: "alice" });
    storeMod.saveOfflineUser(bob);
    assert.equal(storeMod.readOfflineApiSnapshot("/requests/me"), null);
    storeMod.flushPendingOfflineWrites();
    assert.equal(storage.getItem(`${P()}api:/requests/me`), null);
    assert.deepEqual(storeMod.readOfflineApiSnapshot("/config").data, { app_name: "Hub" });

    storeMod.saveOfflineApiResponse("/requests/me", { n: 1 });
    storeMod.clearOfflineStore();
    storeMod.flushPendingOfflineWrites();
    assert.equal(storage.length, 0, "a cleared store stays empty");
  });

  it("keeps at most 40 entries and evicts the oldest when storage is full", () => {
    for (let i = 0; i < storeMod.MAX_OFFLINE_API_ENTRIES; i++) {
      clock += 1;
      storeMod.saveOfflineApiResponse(`/requests/me?limit=${i}`, { i });
    }
    storeMod.flushPendingOfflineWrites();
    clock += 1;
    storeMod.saveOfflineApiResponse("/requests/me", { n: 1 });
    storeMod.flushPendingOfflineWrites();
    assert.equal(realParse(storage.getItem(`${P()}api_index`)).length, storeMod.MAX_OFFLINE_API_ENTRIES);
    assert.equal(storage.getItem(`${P()}api:/requests/me?limit=0`), null);

    const setItem = storage.setItem;
    let failures = 1;
    storage.setItem = (k, v) => {
      if (k.endsWith("api:/status/me") && failures-- > 0) throw new Error("QuotaExceededError");
      setItem(k, v);
    };
    clock += 1;
    storeMod.saveOfflineApiResponse("/status/me", { s: 1 });
    storeMod.flushPendingOfflineWrites();
    assert.deepEqual(storeMod.readOfflineApiSnapshot("/status/me").data, { s: 1 });
    assert.equal(storage.getItem(`${P()}api:/requests/me?limit=2`), null, "made room by evicting");
  });

  it("doesn't mark the live response as offline when a queued write is served", async () => {
    globalThis.fetch = async () => jsonResponse({ requests: [] });
    const live = await apiMod.api.myRequests();
    globalThis.fetch = async () => {
      throw new TypeError("Failed to fetch");
    };
    const served = await apiMod.api.myRequests({ force: true });
    assert.ok(apiMod.getOfflineSnapshotMeta(served));
    assert.equal(apiMod.getOfflineSnapshotMeta(live), null);
  });
});
