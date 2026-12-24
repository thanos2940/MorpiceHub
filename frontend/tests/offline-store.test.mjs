import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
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
    assert.equal(storeMod.readOfflineApiResponse("/requests/me"), null);
    assert.equal(storage.getItem(apiKey), null);

    storage.setItem(convKey, "truncated");
    assert.equal(storeMod.readOfflineConversation(42), null);
    assert.equal(storage.getItem(convKey), null);
  });

  it("degrades gracefully when localStorage throws quota or access errors", () => {
    storage._setThrowOnSet(true);
    assert.equal(storeMod.saveOfflineUser(alice), false);
    assert.equal(storeMod.saveOfflineApiResponse("/config", { app_name: "Hub" }), false);
    assert.equal(storeMod.saveOfflineConversations({ conversations: [] }), false);
    assert.equal(storeMod.saveOfflineConversation(1, { id: 1, title: "t", messages: [] }), false);
    assert.equal(storeMod.readOfflineUser(), null);

    // Oversized entry exceeding MAX_OFFLINE_ENTRY_BYTES is rejected.
    storage._setThrowOnSet(false);
    storeMod.saveOfflineUser(alice);
    const huge = "x".repeat(storeMod.MAX_OFFLINE_ENTRY_BYTES + 1024);
    assert.equal(storeMod.saveOfflineApiResponse("/requests/me", { blob: huge }), false);
    assert.equal(storeMod.readOfflineApiResponse("/requests/me"), null);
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
    assert.equal(storeMod.readOfflineApiResponse("/auth/me"), null);
  });

  it("scopes cached API and conversation snapshots by user ID and clears on user switch", () => {
    storeMod.saveOfflineUser(alice);
    storeMod.saveOfflineApiResponse("/config", { app_name: "MorpiceHub" });
    storeMod.saveOfflineApiResponse("/requests/me", { requests: [{ id: "a1", title: "Alice Movie" }] });
    storeMod.saveOfflineConversations({ conversations: [{ id: 10, title: "Alice Chat", updated_at: "" }] });
    storeMod.saveOfflineConversation(10, { id: 10, title: "Alice Chat", messages: [] });

    // Switching to Bob clears Alice's user-scoped snapshots but preserves public /config.
    storeMod.saveOfflineUser(bob);
    assert.deepEqual(storeMod.readOfflineApiResponse("/config"), { app_name: "MorpiceHub" });
    assert.equal(storeMod.readOfflineApiResponse("/requests/me"), null);
    assert.equal(storeMod.readOfflineConversations(), null);
    assert.equal(storeMod.readOfflineConversation(10), null);

    // Even if a stale Alice-owned entry somehow remained, ownerId check blocks Bob from reading it.
    storage.setItem(
      `${storeMod.OFFLINE_STORE_PREFIX}api:/subtitles/me`,
      JSON.stringify({ v: 1, ownerId: alice.id, savedAt: Date.now(), data: { requests: [] } }),
    );
    assert.equal(storeMod.readOfflineApiResponse("/subtitles/me"), null);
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
      assert.strictEqual(storeMod.readOfflineApiResponse("/requests/me"), snap1.data);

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
      assert.equal(storeMod.readOfflineApiResponse("/requests/me"), null);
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
      assert.equal(apiMod.getLastOfflineSnapshotAt("/requests/me"), reqMeta.savedAt);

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
      assert.equal(apiMod.getLastOfflineSnapshotAt("/requests/me"), null);
      assert.equal(storeMod.readOfflineUser(), null);
      assert.equal(storeMod.readOfflineConversations(), null);
      assert.equal(storeMod.readOfflineConversation(7), null);
      assert.equal(storeMod.readOfflineApiResponse("/requests/me"), null);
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
});
