import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import React, { Suspense, act, lazy } from "react";
import { createRoot } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createServer } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendDir = path.resolve(__dirname, "..");

// ---------------------------------------------------------------------------
// Minimal DOM stubs for React 18 createRoot + act in Node
// ---------------------------------------------------------------------------
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

class FakeNode {
  constructor(nodeType, nodeName, ownerDocument) {
    this.nodeType = nodeType;
    this.nodeName = nodeName;
    this.ownerDocument = ownerDocument;
    this.parentNode = null;
    this.childNodes = [];
  }
  get firstChild() {
    return this.childNodes[0] ?? null;
  }
  get lastChild() {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }
  get nextSibling() {
    if (!this.parentNode) return null;
    const i = this.parentNode.childNodes.indexOf(this);
    return i >= 0 && i + 1 < this.parentNode.childNodes.length
      ? this.parentNode.childNodes[i + 1]
      : null;
  }
  get previousSibling() {
    if (!this.parentNode) return null;
    const i = this.parentNode.childNodes.indexOf(this);
    return i > 0 ? this.parentNode.childNodes[i - 1] : null;
  }
  appendChild(child) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  insertBefore(child, beforeNode) {
    if (!beforeNode) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    const idx = this.childNodes.indexOf(beforeNode);
    if (idx === -1) return this.appendChild(child);
    child.parentNode = this;
    this.childNodes.splice(idx, 0, child);
    return child;
  }
  removeChild(child) {
    const idx = this.childNodes.indexOf(child);
    if (idx !== -1) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }
}

class FakeText extends FakeNode {
  constructor(text, ownerDocument) {
    super(3, "#text", ownerDocument);
    this._value = String(text);
  }
  get nodeValue() {
    return this._value;
  }
  set nodeValue(v) {
    this._value = String(v);
  }
  get data() {
    return this._value;
  }
  set data(v) {
    this._value = String(v);
  }
  get textContent() {
    return this._value;
  }
  set textContent(v) {
    this._value = String(v);
  }
}

class FakeElement extends FakeNode {
  constructor(tagName, ownerDocument) {
    super(1, tagName.toUpperCase(), ownerDocument);
    this.tagName = tagName.toUpperCase();
    this.attributes = new Map();
    this.style = {};
    this._listeners = new Map();
    this.disabled = false;
    this.value = "";
  }
  get className() {
    return this.attributes.get("class") ?? "";
  }
  set className(v) {
    this.attributes.set("class", String(v ?? ""));
  }
  get textContent() {
    return this.childNodes.map((c) => c.textContent).join("");
  }
  set textContent(v) {
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    if (v !== null && v !== undefined && String(v) !== "") {
      this.appendChild(new FakeText(String(v), this.ownerDocument));
    }
  }
  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }
  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }
  removeAttribute(name) {
    this.attributes.delete(name);
  }
  hasAttribute(name) {
    return this.attributes.has(name);
  }
  addEventListener(type, fn) {
    let set = this._listeners.get(type);
    if (!set) {
      set = new Set();
      this._listeners.set(type, set);
    }
    set.add(fn);
  }
  removeEventListener(type, fn) {
    this._listeners.get(type)?.delete(fn);
  }
  dispatchEvent(event) {
    event.target ??= this;
    event.currentTarget = this;
    let node = this;
    while (node) {
      if (node._listeners) {
        const set = node._listeners.get(event.type);
        if (set) {
          for (const fn of Array.from(set)) {
            fn.call(node, event);
          }
        }
      }
      node = node.parentNode;
    }
    return true;
  }
  click() {
    const event = {
      type: "click",
      bubbles: true,
      cancelable: true,
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {},
    };
    this.dispatchEvent(event);
  }
  querySelectorAll(predicate) {
    const out = [];
    const walk = (n) => {
      for (const c of n.childNodes) {
        if (c.nodeType === 1) {
          if (predicate(c)) out.push(c);
          walk(c);
        }
      }
    };
    walk(this);
    return out;
  }
}

function createFakeDocument() {
  const doc = {
    nodeType: 9,
    nodeName: "#document",
    activeElement: null,
    documentElement: null,
    body: null,
    _listeners: new Map(),
    createElement(tag) {
      return new FakeElement(tag, doc);
    },
    createElementNS(_ns, tag) {
      return new FakeElement(tag, doc);
    },
    createTextNode(text) {
      return new FakeText(text, doc);
    },
    createComment(text) {
      return new FakeNode(8, "#comment", doc);
    },
    addEventListener(type, fn) {
      let set = doc._listeners.get(type);
      if (!set) {
        set = new Set();
        doc._listeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type, fn) {
      doc._listeners.get(type)?.delete(fn);
    },
  };
  doc.documentElement = new FakeElement("html", doc);
  doc.body = new FakeElement("body", doc);
  doc.documentElement.appendChild(doc.body);
  return doc;
}

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(String(k), String(v)),
    removeItem: (k) => map.delete(k),
    clear: () => map.clear(),
  };
}

const fakeDoc = createFakeDocument();
globalThis.HTMLElement = FakeElement;
globalThis.HTMLIFrameElement = FakeElement;
globalThis.Node = FakeNode;
globalThis.Element = FakeElement;
globalThis.document = fakeDoc;
globalThis.window = globalThis;
globalThis.window.HTMLElement = FakeElement;
globalThis.window.HTMLIFrameElement = FakeElement;
globalThis.window.document = fakeDoc;
globalThis.window.addEventListener ??= () => {};
globalThis.window.removeEventListener ??= () => {};
globalThis.window.localStorage = createMemoryStorage();
globalThis.window.sessionStorage = createMemoryStorage();
globalThis.localStorage = globalThis.window.localStorage;
globalThis.sessionStorage = globalThis.window.sessionStorage;

let server;
let ChatChunkBoundary;
let emitConnectivityRecovery;
let i18n;

async function flushMicrotasks() {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve();
  }
}

before(async () => {
  server = await createServer({
    root: frontendDir,
    logLevel: "silent",
    server: { middlewareMode: true, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true },
    appType: "custom",
  });
  const boundaryMod = await server.ssrLoadModule("/src/components/ChatChunkBoundary.tsx");
  const apiMod = await server.ssrLoadModule("/src/api.ts");
  const i18nMod = await server.ssrLoadModule("/src/i18n.ts");
  ChatChunkBoundary = boundaryMod.ChatChunkBoundary;
  emitConnectivityRecovery = apiMod.emitConnectivityRecovery;
  i18n = i18nMod.default;
  await i18n.changeLanguage("en");
});

after(async () => {
  if (i18n) {
    await i18n.changeLanguage("en");
  }
  await server?.close();
});

async function mountInRoot(element) {
  const container = fakeDoc.createElement("div");
  fakeDoc.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(React.createElement(I18nextProvider, { i18n }, element));
    await flushMicrotasks();
  });
  return {
    container,
    async rerender(nextEl) {
      await act(async () => {
        root.render(React.createElement(I18nextProvider, { i18n }, nextEl));
        await flushMicrotasks();
      });
    },
    async unmount() {
      try {
        await act(async () => {
          root.unmount();
        });
      } catch {
        /* ignore unmount errors in stub DOM */
      }
      if (container.parentNode) container.parentNode.removeChild(container);
    },
  };
}

describe("ChatChunkBoundary runtime behavior", () => {
  it("renders plain text + compact retry on Markdown failure, keeps sibling state mounted, and recovers on retry", async () => {
    const loggedErrors = [];
    const origError = console.error;
    console.error = (...args) => loggedErrors.push(args);

    let shouldFail = true;
    const makeLazyMarkdown = () =>
      lazy(() => {
        if (shouldFail) {
          return Promise.reject(new Error("ChunkLoadError: INTERNAL_SECRET_MARKDOWN_HASH"));
        }
        return Promise.resolve({
          default: ({ children }) =>
            React.createElement("article", { "data-markdown": "ok" }, `FORMATTED:${children}`),
        });
      });

    let LazyMarkdown = makeLazyMarkdown();
    let resetCalls = 0;
    const resetLazy = () => {
      resetCalls += 1;
      LazyMarkdown = makeLazyMarkdown();
    };

    const mounted = await mountInRoot(
      React.createElement(
        "div",
        { "data-chat-shell": "alive" },
        React.createElement("div", { "data-draft": "unsent" }, "Unsent user draft"),
        React.createElement(
          ChatChunkBoundary,
          {
            mode: "plain-text",
            plainText: "Hello **world** from assistant",
            retryLabel: "Retry formatting",
            onRetryChunk: resetLazy,
          },
          () => {
            const Markdown = LazyMarkdown;
            return React.createElement(
              Suspense,
              { fallback: React.createElement("span", null, "loading") },
              React.createElement(Markdown, null, "Hello **world** from assistant"),
            );
          },
        ),
      ),
    );

    try {
      // Sibling chat shell & draft stay mounted
      assert.ok(mounted.container.textContent.includes("Unsent user draft"));

      // Plain-text fallback preserves prose-hub prose-chat whitespace-pre-wrap
      const proseNodes = mounted.container.querySelectorAll((el) =>
        el.className.includes("prose-hub") &&
        el.className.includes("prose-chat") &&
        el.className.includes("whitespace-pre-wrap"),
      );
      assert.equal(proseNodes.length, 1);
      assert.equal(proseNodes[0].textContent, "Hello **world** from assistant");

      // Never leaks raw error message or internal module names
      assert.ok(!mounted.container.textContent.includes("INTERNAL_SECRET_MARKDOWN_HASH"));
      assert.ok(!mounted.container.textContent.includes("ChunkLoadError"));

      // Logged error via componentDidCatch
      assert.ok(
        loggedErrors.some((args) =>
          String(args[0] ?? "").includes("Chat chunk error caught by ChatChunkBoundary"),
        ),
      );

      // Compact retry button resets lazy factory and renders recovered Markdown
      const buttons = mounted.container.querySelectorAll((el) => el.tagName === "BUTTON");
      assert.equal(buttons.length, 1);
      assert.equal(buttons[0].textContent, "Retry formatting");

      shouldFail = false;
      await act(async () => {
        buttons[0].click();
        await flushMicrotasks();
      });

      assert.equal(resetCalls, 1);
      assert.ok(mounted.container.textContent.includes("FORMATTED:Hello **world** from assistant"));
      assert.ok(mounted.container.textContent.includes("Unsent user draft"));
    } finally {
      console.error = origError;
      await mounted.unmount();
    }
  });

  it("renders InlineErrorBanner in banner mode and recovers on manual retry and transport reconnect", async () => {
    const origError = console.error;
    console.error = () => {};

    let shouldFail = true;
    const makeLazyWidget = () =>
      lazy(() => {
        if (shouldFail) {
          return Promise.reject(new Error("Failed to fetch dynamically imported module ChatWidgets"));
        }
        return Promise.resolve({
          default: () => React.createElement("section", { "data-widget": "loaded" }, "Widget Ready"),
        });
      });

    let LazyWidget = makeLazyWidget();
    let resetCalls = 0;
    const resetLazy = () => {
      resetCalls += 1;
      LazyWidget = makeLazyWidget();
    };

    const mounted = await mountInRoot(
      React.createElement(
        ChatChunkBoundary,
        {
          mode: "banner",
          errorMessage: "Couldn't load the interactive card.",
          onRetryChunk: resetLazy,
        },
        () => {
          const Widget = LazyWidget;
          return React.createElement(
            Suspense,
            { fallback: React.createElement("span", null, "loading") },
            React.createElement(Widget),
          );
        },
      ),
    );

    try {
      const alerts = mounted.container.querySelectorAll((el) => el.getAttribute("role") === "alert");
      assert.equal(alerts.length, 1);
      assert.ok(alerts[0].textContent.includes("Couldn't load the interactive card."));
      assert.ok(!alerts[0].textContent.includes("ChatWidgets"));

      // Automatic recovery on transport reconnect event
      shouldFail = false;
      await act(async () => {
        emitConnectivityRecovery();
        await flushMicrotasks();
      });

      assert.equal(resetCalls, 1);
      assert.ok(mounted.container.textContent.includes("Widget Ready"));
    } finally {
      console.error = origError;
      await mounted.unmount();
    }
  });

  it("hides banner when showFallback is false (e.g. closed ChatHistorySheet)", async () => {
    const origError = console.error;
    console.error = () => {};

    const FailingSheet = lazy(() => Promise.reject(new Error("history chunk failed")));

    const mounted = await mountInRoot(
      React.createElement(
        ChatChunkBoundary,
        {
          mode: "banner",
          showFallback: false,
          errorMessage: "Couldn't load conversation history.",
        },
        () =>
          React.createElement(
            Suspense,
            { fallback: null },
            React.createElement(FailingSheet),
          ),
      ),
    );

    try {
      assert.equal(mounted.container.textContent, "");
      const alerts = mounted.container.querySelectorAll((el) => el.getAttribute("role") === "alert");
      assert.equal(alerts.length, 0);
    } finally {
      console.error = origError;
      await mounted.unmount();
    }
  });

  it("degrades silently in silent mode and recovers on reconnect without showing an alert", async () => {
    const origError = console.error;
    console.error = () => {};

    let shouldFail = true;
    const makeLazyChrome = () =>
      lazy(() => {
        if (shouldFail) return Promise.reject(new Error("toast chunk failed"));
        return Promise.resolve({
          default: () => React.createElement("div", { "data-toast": "ok" }, "Toast Loaded"),
        });
      });

    let LazyChrome = makeLazyChrome();
    let resetCalls = 0;

    const mounted = await mountInRoot(
      React.createElement(
        "div",
        null,
        React.createElement("span", null, "Active Chat"),
        React.createElement(
          ChatChunkBoundary,
          {
            mode: "silent",
            onRetryChunk: () => {
              resetCalls += 1;
              LazyChrome = makeLazyChrome();
            },
          },
          () => {
            const Chrome = LazyChrome;
            return React.createElement(
              Suspense,
              { fallback: null },
              React.createElement(Chrome),
            );
          },
        ),
      ),
    );

    try {
      assert.equal(mounted.container.textContent, "Active Chat");
      const alerts = mounted.container.querySelectorAll((el) => el.getAttribute("role") === "alert");
      assert.equal(alerts.length, 0);

      shouldFail = false;
      await act(async () => {
        emitConnectivityRecovery();
        await flushMicrotasks();
      });

      assert.equal(resetCalls, 1);
      assert.ok(mounted.container.textContent.includes("Toast Loaded"));
    } finally {
      console.error = origError;
      await mounted.unmount();
    }
  });
});

describe("Chat.tsx, ChatWidgets.tsx, and i18n.ts wiring contracts", () => {
  const chatSrc = fs.readFileSync(path.join(frontendDir, "src/pages/Chat.tsx"), "utf8");
  const chatWidgetsSrc = fs.readFileSync(
    path.join(frontendDir, "src/components/ChatWidgets.tsx"),
    "utf8",
  );
  const i18nSrc = fs.readFileSync(path.join(frontendDir, "src/i18n.ts"), "utf8");

  it("uses resettable lazy factories for all 7 lazy chat chunks in Chat.tsx and AdminChatWidget in ChatWidgets.tsx", () => {
    assert.match(chatSrc, /const LAZY_CHAT_FACTORIES\s*=\s*\{/);
    assert.match(chatSrc, /function resetLazyChatChunk\(/);
    for (const key of [
      "markdown",
      "chatWidgets",
      "confirmationCard",
      "toast",
      "historySheet",
      "threadSkeleton",
      "pwaInstallBanner",
    ]) {
      assert.match(chatSrc, new RegExp(`${key}:\\s*\\(\\)\\s*=>\\s*lazy\\(`));
      assert.match(chatSrc, new RegExp(`resetLazyChatChunk\\("${key}"\\)`));
    }

    assert.match(chatWidgetsSrc, /const createLazyAdminChatWidget\s*=\s*\(\)\s*=>\s*lazy\(/);
    assert.match(chatWidgetsSrc, /function resetLazyAdminChatWidget\(/);
    assert.match(chatWidgetsSrc, /onRetryChunk=\{resetLazyAdminChatWidget\}/);
  });

  it("wraps all 7 Suspense sites in Chat.tsx and AdminChatWidget in ChatWidgets.tsx with ChatChunkBoundary", () => {
    const chatBoundaries = chatSrc.match(/<ChatChunkBoundary\b/g) ?? [];
    assert.equal(chatBoundaries.length, 7, "Expected 7 ChatChunkBoundary instances in Chat.tsx");

    // Verify required fallback modes for each site
    assert.match(
      chatSrc,
      /<ChatChunkBoundary[\s\S]*?mode="plain-text"[\s\S]*?resetLazyChatChunk\("markdown"\)/,
    );
    assert.match(
      chatSrc,
      /<ChatChunkBoundary[\s\S]*?mode="banner"[\s\S]*?resetLazyChatChunk\("chatWidgets"\)/,
    );
    assert.match(
      chatSrc,
      /<ChatChunkBoundary[\s\S]*?mode="banner"[\s\S]*?resetLazyChatChunk\("confirmationCard"\)/,
    );
    assert.match(
      chatSrc,
      /<ChatChunkBoundary[\s\S]*?mode="banner"[\s\S]*?resetLazyChatChunk\("historySheet"\)/,
    );
    assert.match(
      chatSrc,
      /<ChatChunkBoundary[\s\S]*?mode="silent"[\s\S]*?resetLazyChatChunk\("threadSkeleton"\)/,
    );
    assert.match(
      chatSrc,
      /<ChatChunkBoundary[\s\S]*?mode="silent"[\s\S]*?resetLazyChatChunk\("toast"\)/,
    );
    assert.match(
      chatSrc,
      /<ChatChunkBoundary[\s\S]*?mode="silent"[\s\S]*?resetLazyChatChunk\("pwaInstallBanner"\)/,
    );

    assert.match(
      chatWidgetsSrc,
      /<ChatChunkBoundary[\s\S]*?mode="banner"[\s\S]*?onRetryChunk=\{resetLazyAdminChatWidget\}/,
    );
  });

  it("catches rejections on all 5 speculative warm* helpers and clears/catches loadMediaHelpers and loadStatusMappers", () => {
    for (const warmer of [
      "warmMarkdown",
      "warmChatWidgets",
      "warmAdminChatWidgets",
      "warmConfirmationCards",
      "warmChatThreadSkeleton",
    ]) {
      assert.match(
        chatSrc,
        new RegExp(`const ${warmer}\\s*=\\s*\\(\\)\\s*=>[\\s\\S]*?\\.catch\\(\\(\\)\\s*=>\\s*undefined\\)`),
        `${warmer} must catch rejections`,
      );
    }

    // loadMediaHelpers and loadStatusMappers clear their cached promise on rejection
    assert.match(
      chatSrc,
      /mediaHelpersPromise\s*=\s*import\("\.\.\/utils\/media"\)[\s\S]*?\.catch\(\(err\)\s*=>\s*\{\s*mediaHelpersPromise\s*=\s*null;\s*throw err;\s*\}\)/,
    );
    assert.match(
      chatSrc,
      /statusMappersPromise\s*=\s*import\("\.\.\/utils\/statusMappers"\)[\s\S]*?\.catch\(\(err\)\s*=>\s*\{\s*statusMappersPromise\s*=\s*null;\s*throw err;\s*\}\)/,
    );

    // Every `void loadMediaHelpers()` / `void loadStatusMappers()` call site catches rejections
    const checkAllCaught = (fnName, minCalls) => {
      const re = new RegExp(`void ${fnName}\\(\\)`, "g");
      let count = 0;
      let match;
      while ((match = re.exec(chatSrc)) !== null) {
        count += 1;
        const snippet = chatSrc.slice(match.index, match.index + 1200);
        assert.match(
          snippet,
          /\.catch\(\(\)\s*=>\s*undefined\)/,
          `Uncaught ${fnName}() call near offset ${match.index}`,
        );
      }
      assert.ok(count >= minCalls, `Expected at least ${minCalls} calls to void ${fnName}()`);
    };
    checkAllCaught("loadMediaHelpers", 5);
    checkAllCaught("loadStatusMappers", 1);
  });

  it("defines valid localized EN and EL strings for all chat chunk fallback keys", async () => {
    const keys = [
      "chat.errors.chunk_markdown_retry",
      "chat.errors.chunk_widgets_failed",
      "chat.errors.chunk_admin_widget_failed",
      "chat.errors.chunk_confirmation_failed",
      "chat.errors.chunk_history_failed",
    ];

    await i18n.changeLanguage("en");
    const enValues = keys.map((k) => i18n.t(k));
    await i18n.changeLanguage("el");
    const elValues = keys.map((k) => i18n.t(k));
    await i18n.changeLanguage("en");

    for (let i = 0; i < keys.length; i++) {
      assert.ok(enValues[i] && enValues[i] !== keys[i], `Missing EN translation for ${keys[i]}`);
      assert.ok(elValues[i] && elValues[i] !== keys[i], `Missing EL translation for ${keys[i]}`);
      assert.notEqual(
        enValues[i],
        elValues[i],
        `EN and EL copy for ${keys[i]} should be localized differently`,
      );
      // Confirm source file defines the key in both en and el
      const leaf = keys[i].split(".").pop();
      const matches = i18nSrc.match(new RegExp(`\\b${leaf}:`, "g")) ?? [];
      assert.equal(matches.length, 2, `Expected ${leaf} in both en and el in i18n.ts`);
    }
  });
});
