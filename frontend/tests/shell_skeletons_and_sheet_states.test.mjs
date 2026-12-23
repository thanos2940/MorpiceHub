import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(__dirname, "../src");

function readSrc(relPath) {
  return fs.readFileSync(path.join(SRC, relPath), "utf8");
}

function createStubDom() {
  const listeners = new Map();
  const makeNode = (tag) => {
    const node = {
      nodeType: 1,
      nodeName: tag.toUpperCase(),
      tagName: tag.toUpperCase(),
      attrs: new Map(),
      style: {
        setProperty(k, v) {
          this[k] = v;
        },
        removeProperty(k) {
          delete this[k];
        },
      },
      children: [],
      parentNode: null,
      ownerDocument: null,
      _listeners: new Map(),
      _text: "",
      get className() {
        return this.attrs.get("class") ?? "";
      },
      set className(val) {
        this.attrs.set("class", String(val ?? ""));
      },
      get firstChild() {
        return this.children[0] ?? null;
      },
      get textContent() {
        if (this.children.length === 0) return this._text;
        return this.children.map((c) => c.textContent ?? "").join("");
      },
      set textContent(val) {
        this.children = [];
        this._text = String(val ?? "");
      },
      setAttribute(name, value) {
        this.attrs.set(name, String(value));
      },
      getAttribute(name) {
        return this.attrs.has(name) ? this.attrs.get(name) : null;
      },
      removeAttribute(name) {
        this.attrs.delete(name);
      },
      appendChild(child) {
        child.parentNode = this;
        this.children.push(child);
        return child;
      },
      insertBefore(child, ref) {
        child.parentNode = this;
        const idx = ref ? this.children.indexOf(ref) : -1;
        if (idx === -1) this.children.push(child);
        else this.children.splice(idx, 0, child);
        return child;
      },
      removeChild(child) {
        const idx = this.children.indexOf(child);
        if (idx !== -1) this.children.splice(idx, 1);
        child.parentNode = null;
        return child;
      },
      addEventListener(type, fn) {
        const list = this._listeners.get(type) ?? [];
        list.push(fn);
        this._listeners.set(type, list);
      },
      removeEventListener(type, fn) {
        const list = this._listeners.get(type) ?? [];
        this._listeners.set(
          type,
          list.filter((f) => f !== fn),
        );
      },
      dispatchEvent(ev) {
        const list = this._listeners.get(ev.type) ?? [];
        for (const fn of list) fn(ev);
        return true;
      },
      focus() {},
      contains(other) {
        let cur = other;
        while (cur) {
          if (cur === this) return true;
          cur = cur.parentNode;
        }
        return false;
      },
      querySelectorAll() {
        return [];
      },
      get offsetWidth() {
        return 320;
      },
    };
    return node;
  };

  const body = makeNode("body");
  const documentElement = makeNode("html");
  documentElement.appendChild(body);
  const stubDocument = {
    nodeType: 9,
    body,
    documentElement,
    activeElement: null,
    createElement(tag) {
      const n = makeNode(tag);
      n.ownerDocument = stubDocument;
      return n;
    },
    createElementNS(_ns, tag) {
      const n = makeNode(tag);
      n.ownerDocument = stubDocument;
      return n;
    },
    createTextNode(text) {
      return {
        nodeType: 3,
        nodeName: "#text",
        _text: String(text ?? ""),
        get nodeValue() {
          return this._text;
        },
        set nodeValue(v) {
          this._text = String(v ?? "");
        },
        get textContent() {
          return this._text;
        },
        set textContent(v) {
          this._text = String(v ?? "");
        },
        parentNode: null,
        ownerDocument: stubDocument,
      };
    },
    addEventListener(type, fn) {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    },
    getElementById() {
      return null;
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type) ?? [];
      listeners.set(
        type,
        list.filter((f) => f !== fn),
      );
    },
  };
  body.ownerDocument = stubDocument;
  documentElement.ownerDocument = stubDocument;

  function findAll(node, predicate, out = []) {
    if (!node) return out;
    if (predicate(node)) out.push(node);
    for (const child of node.children ?? []) {
      findAll(child, predicate, out);
    }
    return out;
  }

  return {
    stubDocument,
    findAll: (predicate) => findAll(body, predicate),
  };
}

let server;

test.before(async () => {
  server = await createServer({
    root: path.resolve(__dirname, ".."),
    logLevel: "silent",
    server: { middlewareMode: true, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true },
    appType: "custom",
  });
});

test.after(async () => {
  if (server) await server.close();
});

test("RouteFallback renders shell-preserving signed-in and signed-out skeletons without bare Spinner", async () => {
  const appSrc = readSrc("App.tsx");
  const start = appSrc.indexOf("export function RouteFallback");
  const end = appSrc.indexOf("export default function App");
  const fallbackBlock = start >= 0 && end > start ? appSrc.slice(start, end) : "";
  assert.ok(fallbackBlock, "App.tsx must export RouteFallback");
  assert.doesNotMatch(fallbackBlock, /<Spinner\b/, "RouteFallback must not render bare Spinner");
  assert.match(fallbackBlock, /pt-nav-safe/, "RouteFallback must preserve pt-nav-safe");
  assert.match(fallbackBlock, /pb-tabbar/, "RouteFallback must reserve --tabbar-space via pb-tabbar");
  assert.match(fallbackBlock, /<RowsSkeleton\b/, "RouteFallback must reuse RowsSkeleton");
  assert.match(
    appSrc,
    /<Suspense fallback=\{<RouteFallback variant="signed-out" \/>\}>/,
    "Signed-out Suspense boundary must use signed-out RouteFallback variant",
  );

  // SSR render both variants and verify geometry + accessibility attributes.
  const { RouteFallback } = await server.ssrLoadModule("/src/App.tsx");
  const signedInHtml = renderToStaticMarkup(React.createElement(RouteFallback));
  assert.match(signedInHtml, /role="status"/);
  assert.match(signedInHtml, /aria-label="/);
  assert.match(signedInHtml, /pt-nav-safe/);
  assert.match(signedInHtml, /pb-tabbar/);
  assert.match(signedInHtml, /class="group-list"/);
  assert.equal((signedInHtml.match(/class="row"/g) ?? []).length, 4);

  const signedOutHtml = renderToStaticMarkup(
    React.createElement(RouteFallback, { variant: "signed-out" }),
  );
  assert.match(signedOutHtml, /role="status"/);
  assert.match(signedOutHtml, /pt-nav-safe/);
  assert.doesNotMatch(
    signedOutHtml,
    /pb-tabbar/,
    "Signed-out RouteFallback must not reserve bottom tab bar space",
  );
  assert.equal((signedOutHtml.match(/class="row"/g) ?? []).length, 3);
});

test("Chat.tsx statically imports ChatThreadSkeleton and uses framed Suspense fallback for ChatHistorySheet", () => {
  const chatSrc = readSrc("pages/Chat.tsx");
  assert.match(
    chatSrc,
    /^import \{ ChatThreadSkeleton \} from "\.\.\/components\/ChatThreadSkeleton";/m,
    "Chat.tsx must statically import ChatThreadSkeleton",
  );
  assert.doesNotMatch(
    chatSrc,
    /warmChatThreadSkeleton/,
    "Chat.tsx must remove warmChatThreadSkeleton",
  );
  assert.match(
    chatSrc,
    /\{loadingConversation \?\s*\(\s*<ChatThreadSkeleton \/>\s*\)\s*:\s*threadLoadError !== null \?/,
    "Chat.tsx must render ChatThreadSkeleton directly without an empty Suspense wrapper",
  );
  assert.match(
    chatSrc,
    /<Drawer[\s\S]*?title=\{t\("chat\.history"\)\}[\s\S]*?<Suspense fallback=\{<ChatHistoryBodySkeleton \/>\}>[\s\S]*?<ChatHistoryContent\b/,
    "Chat.tsx must mount eager Drawer with ChatHistoryBodySkeleton Suspense fallback around ChatHistoryContent",
  );
  assert.doesNotMatch(
    chatSrc,
    /function ChatHistorySheetFallback/,
    "Chat.tsx must remove ChatHistorySheetFallback once Drawer owns the lifecycle",
  );
  assert.match(
    chatSrc,
    /function ChatHistoryBodySkeleton[\s\S]*?<RowsSkeleton\b/,
    "ChatHistoryBodySkeleton must render RowsSkeleton",
  );
  assert.match(
    chatSrc,
    /const \[historyLoading, setHistoryLoading\] = useState\(true\);/,
    "Chat.tsx must track reactive historyLoading state",
  );
  assert.match(
    chatSrc,
    /const \[historyError, setHistoryError\] = useState\(false\);/,
    "Chat.tsx must track reactive historyError state",
  );
});

test("ChatHistorySheet distinguishes loading, error with retry (EN & EL), and empty states", async () => {
  const { createRoot } = await import("react-dom/client");
  const { act } = React;
  const { default: i18n } = await server.ssrLoadModule("/src/i18n.ts");
  const { ChatHistorySheet } = await server.ssrLoadModule("/src/components/ChatHistorySheet.tsx");

  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevHTMLElement = globalThis.HTMLElement;
  const prevHTMLIFrameElement = globalThis.HTMLIFrameElement;
  const prevRAF = globalThis.requestAnimationFrame;
  const prevMatchMedia = globalThis.matchMedia;
  const prevActEnv = globalThis.IS_REACT_ACT_ENVIRONMENT;

  const dom = createStubDom();
  class StubHTMLElement {}
  class StubHTMLIFrameElement extends StubHTMLElement {}
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.HTMLElement = StubHTMLElement;
  globalThis.HTMLIFrameElement = StubHTMLIFrameElement;
  globalThis.document = dom.stubDocument;
  globalThis.window = {
    document: dom.stubDocument,
    HTMLElement: StubHTMLElement,
    HTMLIFrameElement: StubHTMLIFrameElement,
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    addEventListener() {},
    removeEventListener() {},
    setTimeout,
    clearTimeout,
  };
  globalThis.matchMedia = globalThis.window.matchMedia;
  globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0);

  const container = dom.stubDocument.createElement("div");
  const root = createRoot(container);
  let retryCalls = 0;

  try {
    await i18n.changeLanguage("en");

    // 1. Loading state: shows RowsSkeleton, not "No previous conversations"
    await act(async () => {
      root.render(
        React.createElement(ChatHistorySheet, {
          open: true,
          onClose: () => {},
          history: [],
          loading: true,
          error: false,
          onRetry: () => {
            retryCalls += 1;
          },
          conversationId: null,
          lang: "en",
          onNewChat: () => {},
          onOpenConversation: () => {},
          onRemoveConversation: () => {},
        }),
      );
    });
    const statusNodes = dom.findAll((n) => n.getAttribute?.("role") === "status");
    assert.ok(statusNodes.length >= 1, "Loading state must render RowsSkeleton with role=status");
    assert.equal(
      dom.stubDocument.body.textContent.includes("No previous conversations"),
      false,
      "Loading state must not show empty-state message",
    );

    // 2. Error state (EN): shows localized error card and working Try again button
    await act(async () => {
      root.render(
        React.createElement(ChatHistorySheet, {
          open: true,
          onClose: () => {},
          history: [],
          loading: false,
          error: true,
          onRetry: () => {
            retryCalls += 1;
          },
          conversationId: null,
          lang: "en",
          onNewChat: () => {},
          onOpenConversation: () => {},
          onRemoveConversation: () => {},
        }),
      );
    });
    const alertNode = dom.findAll((n) => n.getAttribute?.("role") === "alert")[0];
    assert.ok(alertNode, "Error state must render role=alert recovery card");
    assert.ok(alertNode.textContent.includes("Couldn't load chat history."));
    const retryBtn = dom.findAll(
      (n) => n.tagName === "BUTTON" && n.textContent.includes(i18n.t("common.retry")),
    )[0];
    assert.ok(retryBtn, "Error state must render a retry button");
    assert.equal(
      dom.stubDocument.body.textContent.includes("No previous conversations"),
      false,
      "Error state must not show empty-state message",
    );

    // Trigger click via React props handler or dispatchEvent
    const reactPropsKey = Object.keys(retryBtn).find((k) => k.startsWith("__reactProps$"));
    assert.ok(reactPropsKey, "Retry button should have React props attached");
    await act(async () => {
      retryBtn[reactPropsKey].onClick();
    });
    assert.equal(retryCalls, 1, "Clicking Try again must invoke onRetry");

    // 3. Error state (EL): Greek localization
    await i18n.changeLanguage("el");
    await act(async () => {
      root.render(
        React.createElement(ChatHistorySheet, {
          open: true,
          onClose: () => {},
          history: [],
          loading: false,
          error: true,
          onRetry: () => {
            retryCalls += 1;
          },
          conversationId: null,
          lang: "el",
          onNewChat: () => {},
          onOpenConversation: () => {},
          onRemoveConversation: () => {},
        }),
      );
    });
    const elAlert = dom.findAll((n) => n.getAttribute?.("role") === "alert")[0];
    assert.ok(elAlert.textContent.includes("Δεν ήταν δυνατή η φόρτωση του ιστορικού συνομιλιών."));
    assert.ok(elAlert.textContent.includes(i18n.t("common.retry")));

    // 4. Empty state: only shown when !loading && !error && history.length === 0
    await i18n.changeLanguage("en");
    await act(async () => {
      root.render(
        React.createElement(ChatHistorySheet, {
          open: true,
          onClose: () => {},
          history: [],
          loading: false,
          error: false,
          onRetry: () => {},
          conversationId: null,
          lang: "en",
          onNewChat: () => {},
          onOpenConversation: () => {},
          onRemoveConversation: () => {},
        }),
      );
    });
    assert.ok(
      dom.stubDocument.body.textContent.includes("No previous conversations"),
      "Empty state must render when loading=false, error=false, and history=[]",
    );
  } finally {
    await i18n.changeLanguage("en");
    try {
      await act(async () => {
        root.unmount();
      });
    } catch {
      // ignore teardown errors in stub DOM
    }
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.HTMLElement = prevHTMLElement;
    globalThis.HTMLIFrameElement = prevHTMLIFrameElement;
    globalThis.requestAnimationFrame = prevRAF;
    globalThis.matchMedia = prevMatchMedia;
    globalThis.IS_REACT_ACT_ENVIRONMENT = prevActEnv;
  }
});
