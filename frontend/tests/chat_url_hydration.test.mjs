import assert from "node:assert/strict";
import fs from "node:fs";
import { after, before, describe, it } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";

// Minimal DOM/browser stubs for Vite SSR loading of Chat.tsx in Node
globalThis.window = globalThis;
globalThis.window.addEventListener = globalThis.window.addEventListener ?? (() => {});
globalThis.window.removeEventListener = globalThis.window.removeEventListener ?? (() => {});
globalThis.window.matchMedia =
  globalThis.window.matchMedia ??
  (() => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
globalThis.document = globalThis.document ?? {
  hidden: false,
  visibilityState: "visible",
  documentElement: { lang: "en" },
  querySelector() {
    return null;
  },
  addEventListener() {},
  removeEventListener() {},
};

let viteServer;
let parseChatSearchParam;
let buildChatSearch;
let getHistoryStateIdx;
let canSafelyPopChatEntry;
let hasContextualChatNavState;
let classifyThreadLoadError;
let ThreadLoadRecoveryCard;
let ApiError;
let i18n;

before(async () => {
  viteServer = await createServer({
    server: { middlewareMode: true },
    appType: "custom",
    logLevel: "error",
  });
  const [chatMod, apiMod, i18nMod] = await Promise.all([
    viteServer.ssrLoadModule("/src/pages/Chat.tsx"),
    viteServer.ssrLoadModule("/src/api.ts"),
    viteServer.ssrLoadModule("/src/i18n.ts"),
  ]);
  parseChatSearchParam = chatMod.parseChatSearchParam;
  buildChatSearch = chatMod.buildChatSearch;
  getHistoryStateIdx = chatMod.getHistoryStateIdx;
  canSafelyPopChatEntry = chatMod.canSafelyPopChatEntry;
  hasContextualChatNavState = chatMod.hasContextualChatNavState;
  classifyThreadLoadError = chatMod.classifyThreadLoadError;
  ThreadLoadRecoveryCard = chatMod.ThreadLoadRecoveryCard;
  ApiError = apiMod.ApiError;
  i18n = i18nMod.default;
});

after(async () => {
  await viteServer?.close();
});

// ---------------------------------------------------------------------------
// 1. Pure URL & history-guard helpers
// ---------------------------------------------------------------------------
describe("Chat URL query parsing and building helpers", () => {
  it("parses valid positive integer IDs, new, missing, and invalid chat params", () => {
    assert.deepEqual(parseChatSearchParam(""), { kind: "none" });
    assert.deepEqual(parseChatSearchParam("?foo=bar"), { kind: "none" });

    assert.deepEqual(parseChatSearchParam("?chat=new"), { kind: "new" });
    assert.deepEqual(parseChatSearchParam("?tab=1&chat=new"), { kind: "new" });

    assert.deepEqual(parseChatSearchParam("?chat=1"), { kind: "id", id: 1 });
    assert.deepEqual(parseChatSearchParam("?chat=42"), { kind: "id", id: 42 });
    assert.deepEqual(parseChatSearchParam("?foo=bar&chat=987654"), {
      kind: "id",
      id: 987654,
    });

    for (const bad of ["?chat=", "?chat=0", "?chat=-5", "?chat=abc", "?chat=12abc", "?chat=01", "?chat=1.5"]) {
      const parsed = parseChatSearchParam(bad);
      assert.equal(parsed.kind, "invalid", `expected ${bad} to be invalid`);
    }
  });

  it("builds and removes ?chat= while preserving unrelated query parameters", () => {
    assert.equal(buildChatSearch("", 42), "?chat=42");
    assert.equal(buildChatSearch("?chat=new", 42), "?chat=42");
    assert.equal(buildChatSearch("", "new"), "?chat=new");
    assert.equal(buildChatSearch("?chat=42", null), "");
    assert.equal(buildChatSearch("?foo=bar&chat=42", null), "?foo=bar");
    assert.equal(buildChatSearch("?foo=bar", 99), "?foo=bar&chat=99");
  });

  it("guards Back pop using both pushedInSession and history.state.idx > 0", () => {
    assert.equal(getHistoryStateIdx({ usr: null, key: "k0", idx: 0 }), 0);
    assert.equal(getHistoryStateIdx({ usr: null, key: "k2", idx: 2 }), 2);
    assert.equal(getHistoryStateIdx(null), 0);
    assert.equal(getHistoryStateIdx({}), 0);
    assert.equal(getHistoryStateIdx({ idx: "2" }), 0);

    // Reloaded / direct-visit thread (idx === 0) must never pop
    assert.equal(canSafelyPopChatEntry(false, { idx: 0 }), false);
    assert.equal(canSafelyPopChatEntry(true, { idx: 0 }), false);

    // Deep link or restored tab entry (idx > 0, not pushed from "/" in this session) must not pop
    assert.equal(canSafelyPopChatEntry(false, { idx: 2 }), false);

    // Thread pushed from "/" within this session (idx > 0) can safely pop
    assert.equal(canSafelyPopChatEntry(true, { idx: 1 }), true);
    assert.equal(canSafelyPopChatEntry(true, { idx: 3 }), true);
  });

  it("identifies contextual router location.state handoffs", () => {
    assert.equal(hasContextualChatNavState(null), false);
    assert.equal(hasContextualChatNavState(undefined), false);
    assert.equal(hasContextualChatNavState({}), false);
    assert.equal(hasContextualChatNavState({ unrelated: true }), false);

    assert.equal(hasContextualChatNavState({ prompt: "Why is Plex buffering?" }), true);
    assert.equal(hasContextualChatNavState({ escalate: "Audio out of sync" }), true);
    assert.equal(hasContextualChatNavState({ subtitleContext: { title: "Dune" } }), true);
    assert.equal(hasContextualChatNavState({ attachedStream: { title: "Dune" } }), true);
  });

  it("classifies 404/410 ApiError as not_found and all other errors as load_failed", () => {
    assert.equal(classifyThreadLoadError(new ApiError(404, "Not found")), "not_found");
    assert.equal(classifyThreadLoadError(new ApiError(410, "Gone")), "not_found");
    assert.equal(classifyThreadLoadError(new ApiError(500, "Server error")), "load_failed");
    assert.equal(classifyThreadLoadError(new ApiError(503, "Unavailable")), "load_failed");
    assert.equal(classifyThreadLoadError(new Error("Network error")), "load_failed");
    assert.equal(classifyThreadLoadError(null), "load_failed");
  });
});

describe("ThreadLoadRecoveryCard rendering", () => {
  it("renders Retry and New chat for load_failed, and only New chat for not_found", async () => {
    await i18n.changeLanguage("en");

    const loadFailedHtml = renderToStaticMarkup(
      React.createElement(ThreadLoadRecoveryCard, {
        error: { conversationId: 42, kind: "load_failed" },
        onRetry: () => {},
        onNewChat: () => {},
      }),
    );
    assert.match(loadFailedHtml, /role="alert"/);
    assert.match(loadFailedHtml, /Couldn&#x27;t load this conversation/);
    assert.match(loadFailedHtml, /Retry/);
    assert.match(loadFailedHtml, /New chat/);

    const notFoundHtml = renderToStaticMarkup(
      React.createElement(ThreadLoadRecoveryCard, {
        error: { conversationId: 404, kind: "not_found" },
        onRetry: () => {},
        onNewChat: () => {},
      }),
    );
    assert.match(notFoundHtml, /role="alert"/);
    assert.match(notFoundHtml, /Conversation unavailable/);
    assert.match(notFoundHtml, /no longer available/i);
    assert.match(notFoundHtml, /New chat/);
    assert.doesNotMatch(notFoundHtml, /Retry/);

    await i18n.changeLanguage("el");
    const elNotFoundHtml = renderToStaticMarkup(
      React.createElement(ThreadLoadRecoveryCard, {
        error: { conversationId: 404, kind: "not_found" },
        onRetry: () => {},
        onNewChat: () => {},
      }),
    );
    assert.match(elNotFoundHtml, /Η συζήτηση δεν είναι διαθέσιμη/);
    assert.doesNotMatch(elNotFoundHtml, /Επανάληψη/);

    await i18n.changeLanguage("en");
  });
});

// ---------------------------------------------------------------------------
// 2. Navigation, hydration, and history-stack state machine verification
// ---------------------------------------------------------------------------
function createChatNavHarness({
  initialPath = "/",
  initialSearch = "",
  initialState = null,
  initialIdx = 0,
  fetchConversation = async (id) => ({
    id,
    messages: [
      { role: "user", content: `Prompt for ${id}` },
      {
        role: "assistant",
        content: `Answer for ${id}`,
        tools: [{ name: "check_stream" }],
        widgets: [{ kind: "status", title: "Online" }],
        confirmations: [{ token: `tok-${id}`, state: "pending" }],
      },
    ],
  }),
} = {}) {
  const stack = [
    { pathname: initialPath, search: initialSearch, state: initialState, key: "k0", idx: initialIdx },
  ];
  let cursor = 0;
  let keySeq = 1;
  let navigationType = "POP";
  let active = initialPath === "/";

  let conversationId = null;
  let loadingConversation = false;
  let loadingConversationId = null;
  let threadLoadError = null;
  let busy = false;
  let messages = [];
  let pushedChatEntry = false;
  let lastHandledKey = null;
  let exitedApp = false;
  const openCalls = [];

  const currentLocation = () => stack[cursor];
  const currentHistoryState = () => ({
    usr: currentLocation().state,
    key: currentLocation().key,
    idx: currentLocation().idx,
  });

  function navigate(to, opts = {}) {
    if (typeof to === "number") {
      const nextCursor = cursor + to;
      if (nextCursor < 0) {
        exitedApp = true;
        return;
      }
      cursor = nextCursor;
      navigationType = "POP";
      active = currentLocation().pathname === "/";
      runNavEffect();
      return;
    }

    const nextEntry = {
      pathname: to.pathname ?? currentLocation().pathname,
      search: to.search ?? "",
      state: opts.state !== undefined ? opts.state : null,
      key: `k${keySeq++}`,
      idx: opts.replace ? currentLocation().idx : currentLocation().idx + 1,
    };

    if (opts.replace) {
      stack[cursor] = nextEntry;
      navigationType = "REPLACE";
    } else {
      stack.splice(cursor + 1);
      stack.push(nextEntry);
      cursor = stack.length - 1;
      navigationType = "PUSH";
    }
    active = currentLocation().pathname === "/";
    runNavEffect();
  }

  function resetChatLocal() {
    conversationId = null;
    loadingConversation = false;
    loadingConversationId = null;
    threadLoadError = null;
    busy = false;
    pushedChatEntry = false;
    messages = [];
  }

  function syncChatUrl(target, options = {}) {
    if (currentLocation().pathname !== "/") return;
    const parsed = parseChatSearchParam(currentLocation().search);
    const nextSearch = buildChatSearch(currentLocation().search, target);
    if (currentLocation().search === nextSearch) return;

    const shouldReplace = Boolean(options.replace) || parsed.kind !== "none";
    if (!shouldReplace) {
      pushedChatEntry = true;
    }
    navigate({ pathname: "/", search: nextSearch }, { replace: shouldReplace });
  }

  function startNewChat() {
    const currentSearch = currentLocation().search;
    const hadChatEntry =
      currentLocation().pathname === "/" &&
      parseChatSearchParam(currentSearch).kind !== "none";
    const shouldPop = hadChatEntry && canSafelyPopChatEntry(pushedChatEntry, currentHistoryState());
    resetChatLocal();
    if (hadChatEntry) {
      if (shouldPop) {
        navigate(-1);
      } else {
        navigate(
          { pathname: "/", search: buildChatSearch(currentSearch, null) },
          { replace: true },
        );
      }
    }
  }

  async function openConversation(id) {
    openCalls.push(id);
    conversationId = null;
    messages = [];
    threadLoadError = null;
    loadingConversationId = id;
    loadingConversation = true;
    syncChatUrl(id);
    try {
      const conv = await fetchConversation(id);
      conversationId = id;
      messages = conv.messages;
    } catch (err) {
      threadLoadError = {
        conversationId: id,
        kind: classifyThreadLoadError(err),
      };
    } finally {
      loadingConversationId = null;
      loadingConversation = false;
    }
  }

  function runNavEffect() {
    if (!active) return;

    const loc = currentLocation();
    if (hasContextualChatNavState(loc.state) && lastHandledKey !== loc.key) {
      return;
    }

    const parsed = parseChatSearchParam(loc.search);
    const hasOpenThread = messages.length > 0 || loadingConversation || threadLoadError !== null;

    if (parsed.kind === "id") {
      const alreadyLoaded = conversationId === parsed.id;
      const alreadyLoading = loadingConversationId === parsed.id;
      const alreadyFailed = threadLoadError?.conversationId === parsed.id;
      if (!alreadyLoaded && !alreadyLoading && !alreadyFailed) {
        void openConversation(parsed.id);
      }
      return;
    }

    if (parsed.kind === "new") {
      if (!hasOpenThread && !busy) {
        pushedChatEntry = false;
        navigate(
          { pathname: "/", search: buildChatSearch(loc.search, null) },
          { replace: true },
        );
      } else if (hasOpenThread && conversationId != null) {
        navigate(
          { pathname: "/", search: buildChatSearch(loc.search, conversationId) },
          { replace: true },
        );
      }
      return;
    }

    if (parsed.kind === "invalid") {
      if (navigationType === "POP" && hasOpenThread) {
        resetChatLocal();
      } else {
        pushedChatEntry = false;
      }
      navigate(
        { pathname: "/", search: buildChatSearch(loc.search, null) },
        { replace: true },
      );
      return;
    }

    if (navigationType === "POP" && hasOpenThread) {
      resetChatLocal();
    } else if (navigationType !== "POP" && hasOpenThread) {
      const restoreTarget =
        conversationId ??
        loadingConversationId ??
        threadLoadError?.conversationId ??
        "new";
      pushedChatEntry = false;
      navigate(
        { pathname: "/", search: buildChatSearch(loc.search, restoreTarget) },
        { replace: true },
      );
    }
  }

  return {
    mount: () => runNavEffect(),
    navigate,
    openConversation,
    startNewChat,
    beginSend(text, { forceNew = false } = {}) {
      busy = true;
      if (forceNew) conversationId = null;
      syncChatUrl(forceNew || conversationId == null ? "new" : conversationId);
      messages = forceNew
        ? [{ role: "user", content: text }]
        : [...messages, { role: "user", content: text }];
    },
    finishSendDone(id) {
      busy = false;
      conversationId = id;
      syncChatUrl(id, { replace: true });
    },
    beginEscalation({ forceNew = false } = {}) {
      busy = true;
      if (forceNew) conversationId = null;
      syncChatUrl(forceNew || conversationId == null ? "new" : conversationId);
    },
    finishEscalation(id) {
      busy = false;
      conversationId = id;
      syncChatUrl(id, { replace: true });
      messages = [...messages, { role: "assistant", confirmations: [{ token: "esc" }] }];
    },
    get state() {
      return {
        location: currentLocation(),
        stackLength: stack.length,
        cursor,
        conversationId,
        threadLoadError,
        composerVisible: !((!loadingConversation && messages.length === 0) || threadLoadError !== null),
        messages,
        pushedChatEntry,
        exitedApp,
        openCalls,
      };
    },
  };
}

describe("Chat URL hydration and guarded history flows", () => {
  it("hydrates an existing conversation on mount from ?chat=<id> without pushing a duplicate entry", async () => {
    const h = createChatNavHarness({ initialSearch: "?chat=42", initialIdx: 0 });
    h.mount();
    await new Promise((r) => setTimeout(r, 0));

    assert.deepEqual(h.state.openCalls, [42]);
    assert.equal(h.state.conversationId, 42);
    assert.equal(h.state.messages.length, 2);
    assert.equal(h.state.messages[1].tools[0].name, "check_stream");
    assert.equal(h.state.messages[1].widgets[0].kind, "status");
    assert.equal(h.state.messages[1].confirmations[0].token, "tok-42");
    assert.equal(h.state.location.search, "?chat=42");
    assert.equal(h.state.stackLength, 1);
  });

  it("shows not_found recovery state on mount 404 and lets startNewChat replace to / cleanly", async () => {
    const h = createChatNavHarness({
      initialSearch: "?chat=404",
      initialIdx: 0,
      fetchConversation: async () => {
        throw new ApiError(404, "Conversation not found");
      },
    });
    h.mount();
    await new Promise((r) => setTimeout(r, 0));

    assert.deepEqual(h.state.openCalls, [404]);
    assert.deepEqual(h.state.threadLoadError, { conversationId: 404, kind: "not_found" });
    assert.equal(h.state.conversationId, null);
    assert.equal(h.state.messages.length, 0);
    assert.equal(h.state.composerVisible, false);

    // Clicking New chat after a reloaded 404 replaces to "/" without exiting app
    h.startNewChat();
    assert.equal(h.state.exitedApp, false);
    assert.equal(h.state.location.search, "");
    assert.equal(h.state.threadLoadError, null);
    assert.equal(h.state.messages.length, 0);
  });

  it("clears previous conversationId and hides composer when opening thread B fails while thread A is active", async () => {
    const h = createChatNavHarness({
      initialSearch: "",
      initialIdx: 0,
      fetchConversation: async (id) => {
        if (id === 20) {
          throw new ApiError(500, "Internal Server Error");
        }
        return {
          id,
          messages: [
            { role: "user", content: `Prompt for ${id}` },
            { role: "assistant", content: `Answer for ${id}` },
          ],
        };
      },
    });
    h.mount();

    await h.openConversation(10);
    assert.equal(h.state.conversationId, 10);
    assert.equal(h.state.messages.length, 2);
    assert.equal(h.state.composerVisible, true);

    await h.openConversation(20);
    assert.equal(h.state.conversationId, null, "stale conversationId 10 must be cleared on failure");
    assert.equal(h.state.messages.length, 0, "prior thread messages must be cleared");
    assert.deepEqual(h.state.threadLoadError, { conversationId: 20, kind: "load_failed" });
    assert.equal(h.state.composerVisible, false, "thread composer must be hidden during recovery");

    // Tab switch away and back preserves the recovery state without refetching
    h.navigate({ pathname: "/requests", search: "" });
    h.navigate({ pathname: "/", search: "" });
    assert.equal(h.state.location.search, "?chat=20");
    assert.deepEqual(h.state.openCalls, [10, 20]);
  });

  it("hydrates PUSH deep-links (e.g. notification taps) on an already-mounted ChatPage without duplicate fetches", async () => {
    const h = createChatNavHarness({ initialSearch: "", initialIdx: 0 });
    h.mount();

    await h.openConversation(10);
    assert.equal(h.state.conversationId, 10);
    assert.deepEqual(h.state.openCalls, [10]);

    // Switch to /requests while ChatPage remains mounted
    h.navigate({ pathname: "/requests", search: "" });

    // Service-worker open-path triggers PUSH navigate("/?chat=77")
    h.navigate({ pathname: "/", search: "?chat=77" });
    await new Promise((r) => setTimeout(r, 0));

    assert.deepEqual(h.state.openCalls, [10, 77]);
    assert.equal(h.state.conversationId, 77);
    assert.equal(h.state.location.search, "?chat=77");
    assert.equal(h.state.messages[0].content, "Prompt for 77");
  });

  it("pushes ?chat=new on first send and replaces with ?chat=<id> on stream done without duplicate history entries", () => {
    const h = createChatNavHarness({ initialSearch: "", initialIdx: 0 });
    h.mount();

    h.beginSend("Hello Plex");
    assert.equal(h.state.location.search, "?chat=new");
    assert.equal(h.state.stackLength, 2);
    assert.equal(h.state.pushedChatEntry, true);

    h.finishSendDone(105);
    assert.equal(h.state.location.search, "?chat=105");
    assert.equal(h.state.stackLength, 2, "stream done must replace ?chat=new rather than pushing");
    assert.equal(h.state.pushedChatEntry, true);

    // Pressing Back closes the pushed thread cleanly to "/"
    h.navigate(-1);
    assert.equal(h.state.location.search, "");
    assert.equal(h.state.messages.length, 0);
    assert.equal(h.state.conversationId, null);
  });

  it("updates URL to ?chat=<id> on Discord escalation completion", () => {
    const h = createChatNavHarness({ initialSearch: "", initialIdx: 0 });
    h.mount();

    h.beginEscalation();
    assert.equal(h.state.location.search, "?chat=new");
    assert.equal(h.state.stackLength, 2);

    h.finishEscalation(88);
    assert.equal(h.state.location.search, "?chat=88");
    assert.equal(h.state.stackLength, 2);
  });

  it("avoids duplicate history entries when switching between threads", async () => {
    const h = createChatNavHarness({ initialSearch: "", initialIdx: 0 });
    h.mount();

    await h.openConversation(10);
    assert.equal(h.state.location.search, "?chat=10");
    assert.equal(h.state.stackLength, 2);

    await h.openConversation(20);
    assert.equal(h.state.location.search, "?chat=20");
    assert.equal(h.state.stackLength, 2, "switching threads must replace rather than push");

    // startNewChat pops cleanly back to "/"
    h.startNewChat();
    assert.equal(h.state.exitedApp, false);
    assert.equal(h.state.location.search, "");
    assert.equal(h.state.cursor, 0);
  });

  it("guards startNewChat after hard reload (idx === 0) so it replaces to / instead of exiting", async () => {
    const h = createChatNavHarness({ initialSearch: "?chat=42", initialIdx: 0 });
    h.mount();
    await new Promise((r) => setTimeout(r, 0));

    h.startNewChat();
    assert.equal(h.state.exitedApp, false);
    assert.equal(h.state.location.pathname, "/");
    assert.equal(h.state.location.search, "");
    assert.equal(h.state.messages.length, 0);
  });

  it("restores ?chat=<id> on non-POP tab return and guards startNewChat from popping back to another tab", async () => {
    const h = createChatNavHarness({ initialSearch: "", initialIdx: 0 });
    h.mount();

    await h.openConversation(42);
    assert.equal(h.state.location.search, "?chat=42");

    // Switch to /requests tab, then return to / via tab click (PUSH)
    h.navigate({ pathname: "/requests", search: "" });
    h.navigate({ pathname: "/", search: "" });

    assert.equal(h.state.location.pathname, "/");
    assert.equal(h.state.location.search, "?chat=42");
    assert.equal(h.state.pushedChatEntry, false);

    // Clicking New chat must replace to "/" rather than navigating back to /requests
    h.startNewChat();
    assert.equal(h.state.location.pathname, "/");
    assert.equal(h.state.location.search, "");
  });

  it("preserves contextual location.state handoffs when returning to / while a thread is open", async () => {
    const h = createChatNavHarness({ initialSearch: "", initialIdx: 0 });
    h.mount();
    await h.openConversation(42);

    h.navigate({ pathname: "/requests", search: "" });
    h.navigate({ pathname: "/", search: "" }, { state: { prompt: "Check my request" } });

    assert.deepEqual(h.state.location.state, { prompt: "Check my request" });
    assert.equal(h.state.location.search, "");
  });

  it("normalizes ?chat=new and invalid ?chat=abc on reload to / landing screen", () => {
    for (const search of ["?chat=new", "?chat=abc", "?chat=0", "?chat=-1"]) {
      const h = createChatNavHarness({ initialSearch: search, initialIdx: 0 });
      h.mount();
      assert.equal(h.state.location.pathname, "/");
      assert.equal(h.state.location.search, "", `expected ${search} to normalize to /`);
      assert.equal(h.state.messages.length, 0);
      assert.equal(h.state.openCalls.length, 0);
    }
  });
});

// ---------------------------------------------------------------------------
// 3. Static wiring checks on Chat.tsx
// ---------------------------------------------------------------------------
describe("Chat.tsx URL hydration & history guard wiring", () => {
  it("removes hardcoded ?chat=1, avoids window.history.replaceState, and wires syncChatUrl + guards", () => {
    const src = fs.readFileSync(new URL("../src/pages/Chat.tsx", import.meta.url), "utf-8");

    const codeOnly = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    assert.doesNotMatch(codeOnly, /\?chat=1/, "Chat.tsx must not hardcode ?chat=1");
    assert.doesNotMatch(
      codeOnly,
      /window\.history\.replaceState\(/,
      "Chat.tsx must use navigate(..., { replace: true }) instead of window.history.replaceState",
    );
    assert.match(src, /syncChatUrl\(event\.conversation_id,\s*\{\s*replace:\s*true\s*\}\)/);
    assert.match(src, /syncChatUrl\(resp\.conversation_id,\s*\{\s*replace:\s*true\s*\}\)/);
    assert.match(src, /syncChatUrl\(id\)/);
    assert.match(src, /canSafelyPopChatEntry\(pushedChatEntryRef\.current\)/);
    assert.match(src, /hasContextualChatNavState\(location\.state\)/);
    assert.match(src, /classifyThreadLoadError\(err\)/);
    assert.match(src, /<ThreadLoadRecoveryCard/);
    assert.match(src, /threadLoadError !== null \? "hidden" : ""/);
    assert.doesNotMatch(
      codeOnly,
      /isInitialActiveMount \|\| navigationType === "POP"/,
      "Chat.tsx must hydrate PUSH ?chat=<id> deep-links on mounted ChatPage",
    );
  });
});
