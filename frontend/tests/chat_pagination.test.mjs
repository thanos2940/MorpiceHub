import assert from "node:assert/strict";
import fs from "node:fs";
import { after, before, beforeEach, describe, it } from "node:test";
import { createServer } from "vite";

globalThis.window = globalThis;
globalThis.document = {
  hidden: false,
  visibilityState: "visible",
  documentElement: { lang: "en" },
  addEventListener() {},
  removeEventListener() {},
};

let viteServer;
let apiMod;
let requestedUrls = [];

before(async () => {
  viteServer = await createServer({
    server: { middlewareMode: true },
    appType: "custom",
    logLevel: "error",
  });
  apiMod = await viteServer.ssrLoadModule("/src/api.ts");
});

after(async () => {
  await viteServer?.close();
});

beforeEach(() => {
  requestedUrls = [];
  apiMod.clearApiCache();
  globalThis.fetch = async (url, init) => {
    const urlStr = String(url);
    requestedUrls.push({ url: urlStr, method: init?.method ?? "GET" });
    if (urlStr.includes("/chat/conversations/42")) {
      return new Response(
        JSON.stringify({
          id: 42,
          title: "Long thread",
          has_more: true,
          next_before_id: 161,
          messages: [
            {
              id: 161,
              role: "user",
              content: "Hello",
              tools: [],
              widgets: [],
              options: [],
              confirmations: [],
              created_at: "2026-01-01T00:00:00Z",
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(JSON.stringify({ ok: true, status: "ok", message: "done" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
});

describe("api.conversation cursor pagination and cache invalidation", () => {
  it("builds base and paginated conversation URLs with limit and before_id", async () => {
    const first = await apiMod.api.conversation(42);
    assert.equal(first.has_more, true);
    assert.equal(first.next_before_id, 161);
    assert.equal(first.messages[0].id, 161);
    assert.match(requestedUrls[0].url, /\/api\/chat\/conversations\/42$/);

    await apiMod.api.conversation(42, { limit: 40, beforeId: 161 });
    assert.match(
      requestedUrls[1].url,
      /\/api\/chat\/conversations\/42\?limit=40&before_id=161$/,
    );

    await apiMod.api.conversation(42, { beforeId: 121 });
    assert.match(requestedUrls[2].url, /\/api\/chat\/conversations\/42\?before_id=121$/);
  });

  it("detaches in-flight base and paginated conversation requests after chat mutations", async () => {
    let releaseFirst;
    let paginatedFetchCount = 0;
    globalThis.fetch = async (url, init) => {
      const urlStr = String(url);
      requestedUrls.push({ url: urlStr, method: init?.method ?? "GET" });
      if (urlStr.includes("/chat/conversations/42?limit=40&before_id=161")) {
        paginatedFetchCount += 1;
        if (paginatedFetchCount === 1) {
          await new Promise((resolve) => {
            releaseFirst = resolve;
          });
        }
        return new Response(
          JSON.stringify({
            id: 42,
            title: "Long thread",
            has_more: false,
            next_before_id: null,
            messages: [],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true, status: "ok", message: "done" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    // Start an in-flight paginated fetch; a concurrent identical call deduplicates to it.
    const inFlight1 = apiMod.api.conversation(42, { limit: 40, beforeId: 161 });
    const inFlightDup = apiMod.api.conversation(42, { limit: 40, beforeId: 161 });
    assert.equal(paginatedFetchCount, 1);

    // A chat mutation must invalidate `/chat/conversations/` and detach the in-flight entry
    // so a post-mutation paginated call starts a fresh network request.
    await apiMod.api.confirm("tok-1");
    const postMutation = apiMod.api.conversation(42, { limit: 40, beforeId: 161 });
    assert.equal(paginatedFetchCount, 2);

    releaseFirst();
    await Promise.all([inFlight1, inFlightDup, postMutation]);
  });
});

describe("Chat.tsx pagination and load-earlier wiring", () => {
  it("tracks pagination state, guards stale responses with epoch, and renders load-earlier control", () => {
    const src = fs.readFileSync(new URL("../src/pages/Chat.tsx", import.meta.url), "utf-8");

    assert.match(src, /const \[hasMoreMessages, setHasMoreMessages\] = useState\(false\)/);
    assert.match(src, /const \[nextBeforeId, setNextBeforeId\] = useState<number \| null>\(null\)/);
    assert.match(src, /const \[loadingEarlier, setLoadingEarlier\] = useState\(false\)/);
    assert.match(src, /const \[loadEarlierError, setLoadEarlierError\] = useState\(false\)/);
    assert.match(src, /paginationEpochRef\.current/);
    assert.match(src, /beforeId:\s*cursor/);
    assert.match(src, /t\("chat\.loadEarlier"\)/);
    assert.match(src, /t\("chat\.loadingEarlier"\)/);
    assert.match(src, /t\("chat\.loadEarlierFailed"\)/);
    assert.match(src, /t\("chat\.retryLoadEarlier"\)/);
    assert.match(src, /disabled=\{loadingEarlier \|\| offline\}/);
  });

  it("resets pagination state via resetPaginationState on resetChatLocal, openConversation, and forceNew sends", () => {
    const src = fs.readFileSync(new URL("../src/pages/Chat.tsx", import.meta.url), "utf-8");

    const helperMatch = src.match(
      /const resetPaginationState = useCallback\(\(\) => \{([\s\S]*?)\n  \}, \[\]\);/,
    );
    assert.ok(helperMatch, "Chat.tsx must define a resetPaginationState useCallback helper");
    const helperBody = helperMatch[1];
    assert.match(helperBody, /paginationEpochRef\.current \+= 1;/);
    assert.match(helperBody, /earlierAbortRef\.current\?\.abort\(\);/);
    assert.match(helperBody, /earlierAbortRef\.current = null;/);
    assert.match(helperBody, /loadingEarlierRef\.current = false;/);
    assert.match(helperBody, /pendingPrependAnchorRef\.current = null;/);
    assert.match(helperBody, /skipAutoScrollAfterPrependRef\.current = false;/);
    assert.match(helperBody, /hasMoreMessagesRef\.current = false;/);
    assert.match(helperBody, /nextBeforeIdRef\.current = null;/);
    assert.match(helperBody, /setHasMoreMessages\(false\);/);
    assert.match(helperBody, /setNextBeforeId\(null\);/);
    assert.match(helperBody, /setLoadingEarlier\(false\);/);
    assert.match(helperBody, /setLoadEarlierError\(false\);/);

    const resetChatLocalMatch = src.match(
      /const resetChatLocal = useCallback\(\(\) => \{([\s\S]*?)\n  \}, \[[^\]]*\]\);/,
    );
    assert.ok(resetChatLocalMatch, "resetChatLocal must be defined");
    assert.match(
      resetChatLocalMatch[1],
      /\bresetPaginationState\(\);/,
      "resetChatLocal must invoke resetPaginationState()",
    );

    const openConversationMatch = src.match(
      /const openConversation = useCallback\(async \(id: number\) => \{([\s\S]*?)\n  \}, \[[^\]]*\]\);/,
    );
    assert.ok(openConversationMatch, "openConversation must be defined");
    assert.match(
      openConversationMatch[1],
      /\bresetPaginationState\(\);/,
      "openConversation must invoke resetPaginationState()",
    );

    const sendForceNewMatch = src.match(
      /const forceNew = Boolean\(extra\?\.forceNewConversation\);[\s\S]*?if \(forceNew\) \{([\s\S]*?)\n      \}/,
    );
    assert.ok(sendForceNewMatch, "send must handle if (forceNew)");
    assert.match(
      sendForceNewMatch[1],
      /\bresetPaginationState\(\);/,
      "send must invoke resetPaginationState() when forceNew is true",
    );

    // Ensure send() only calls resetPaginationState() inside the forceNew branch
    // so normal sends within an existing thread preserve pagination state.
    const sendMatch = src.match(/const send = useCallback\(([\s\S]*?)\n  const stopGenerating =/);
    assert.ok(sendMatch, "send callback must be present");
    const sendResetCalls = sendMatch[1].match(/\bresetPaginationState\(\)/g) ?? [];
    assert.equal(
      sendResetCalls.length,
      1,
      "send() must only call resetPaginationState() inside the forceNew branch",
    );
  });
});
