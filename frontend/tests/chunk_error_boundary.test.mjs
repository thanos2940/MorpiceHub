import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import React, { Suspense, act, forwardRef, useImperativeHandle, useState } from "react";
import { createRoot } from "react-dom/client";
import { createServer } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendDir = path.resolve(__dirname, "..");

function readSrc(relPath) {
  return fs.readFileSync(path.join(frontendDir, "src", relPath), "utf8");
}

function createFakeDom() {
  class FakeNode {
    constructor(nodeType, nodeName) {
      this.nodeType = nodeType;
      this.nodeName = nodeName;
      this.parentNode = null;
      this.childNodes = [];
      this.ownerDocument = null;
    }

    get firstChild() {
      return this.childNodes[0] ?? null;
    }

    get nextSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
    }

    get isConnected() {
      let cur = this;
      while (cur) {
        if (cur === this.ownerDocument?.documentElement) return true;
        cur = cur.parentNode;
      }
      return false;
    }

    contains(target) {
      let cur = target;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    }

    appendChild(child) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      child.ownerDocument = this.ownerDocument;
      this.childNodes.push(child);
      return child;
    }

    insertBefore(child, ref) {
      if (!ref) return this.appendChild(child);
      if (child.parentNode) child.parentNode.removeChild(child);
      const idx = this.childNodes.indexOf(ref);
      child.parentNode = this;
      child.ownerDocument = this.ownerDocument;
      if (idx === -1) this.childNodes.push(child);
      else this.childNodes.splice(idx, 0, child);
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
    constructor(data) {
      super(3, "#text");
      this._data = String(data);
    }

    get nodeValue() {
      return this._data;
    }

    set nodeValue(val) {
      this._data = String(val);
    }

    get textContent() {
      return this._data;
    }

    set textContent(val) {
      this._data = String(val);
    }
  }

  class FakeElement extends FakeNode {
    constructor(tagName) {
      super(1, tagName.toUpperCase());
      this.tagName = tagName.toUpperCase();
      this.attributes = new Map();
      this.listeners = new Map();
      this.style = {};
      this.disabled = false;
      this.type = "";
      this._inert = false;
      this._tabIndex = undefined;
    }

    get id() {
      return this.attributes.get("id") ?? "";
    }

    set id(val) {
      if (val == null || val === "") this.attributes.delete("id");
      else this.attributes.set("id", String(val));
    }

    get tabIndex() {
      if (this._tabIndex !== undefined) return this._tabIndex;
      const attr = this.attributes.get("tabindex");
      if (attr != null) return Number(attr);
      return this.tagName === "BUTTON" || this.tagName === "INPUT" || this.tagName === "SELECT" || this.tagName === "TEXTAREA"
        ? 0
        : -1;
    }

    set tabIndex(val) {
      this._tabIndex = Number(val);
      this.attributes.set("tabindex", String(val));
    }

    get inert() {
      return this._inert;
    }

    set inert(val) {
      const next = Boolean(val);
      this._inert = next;
      if (next && this.ownerDocument?.activeElement && this.contains(this.ownerDocument.activeElement)) {
        this.ownerDocument.activeElement = null;
      }
    }

    focus() {
      let cur = this;
      while (cur) {
        if (cur._inert) return;
        cur = cur.parentNode;
      }
      if (this.ownerDocument) {
        this.ownerDocument.activeElement = this;
      }
    }

    getClientRects() {
      return [{}];
    }

    querySelectorAll(selector) {
      return matchSelectorAll(this, selector);
    }

    get className() {
      return this.attributes.get("class") ?? "";
    }

    set className(val) {
      this.attributes.set("class", String(val ?? ""));
    }

    get textContent() {
      return this.childNodes.map((c) => c.textContent ?? "").join("");
    }

    set textContent(val) {
      for (const c of this.childNodes) c.parentNode = null;
      this.childNodes = [];
      if (val !== "" && val != null) {
        const text = new FakeText(String(val));
        text.ownerDocument = this.ownerDocument;
        this.appendChild(text);
      }
    }

    setAttribute(name, val) {
      this.attributes.set(name, String(val));
      if (name === "disabled") this.disabled = true;
      if (name === "tabindex") this._tabIndex = Number(val);
    }

    getAttribute(name) {
      return this.attributes.has(name) ? this.attributes.get(name) : null;
    }

    removeAttribute(name) {
      this.attributes.delete(name);
      if (name === "disabled") this.disabled = false;
    }

    hasAttribute(name) {
      return this.attributes.has(name);
    }

    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }

    removeEventListener(type, fn) {
      this.listeners.get(type)?.delete(fn);
    }

    dispatchEvent(event) {
      event.target = event.target ?? this;
      event.currentTarget = this;
      let cur = this;
      while (cur) {
        const fns = cur.listeners?.get(event.type);
        if (fns) {
          for (const fn of [...fns]) fn.call(cur, event);
        }
        if (!event.bubbles) break;
        cur = cur.parentNode;
      }
      return !event.defaultPrevented;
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
  }

  const doc = {
    nodeType: 9,
    nodeName: "#document",
    activeElement: null,
    defaultView: null,
    listeners: new Map(),
    createElement(tag) {
      const el = new FakeElement(tag);
      el.ownerDocument = doc;
      return el;
    },
    createElementNS(_ns, tag) {
      const el = new FakeElement(tag);
      el.ownerDocument = doc;
      return el;
    },
    createTextNode(text) {
      const node = new FakeText(text);
      node.ownerDocument = doc;
      return node;
    },
    createComment(text) {
      const node = new FakeNode(8, "#comment");
      node.nodeValue = String(text);
      node.ownerDocument = doc;
      return node;
    },
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      this.listeners.get(type)?.delete(fn);
    },
    getElementById(id) {
      return findAll(doc.documentElement, (el) => el.getAttribute("id") === id)[0] ?? null;
    },
    querySelectorAll(selector) {
      return matchSelectorAll(doc.documentElement, selector);
    },
  };

  doc.documentElement = doc.createElement("html");
  doc.body = doc.createElement("body");
  doc.documentElement.appendChild(doc.body);

  const winListeners = new Map();
  let rafId = 0;
  const rafTimers = new Map();
  const win = {
    document: doc,
    HTMLElement: FakeElement,
    HTMLIFrameElement: class FakeIFrame extends FakeElement {},
    Element: FakeElement,
    Node: FakeNode,
    location: { href: "http://localhost/hub/", pathname: "/hub/" },
    navigator: { userAgent: "node-test" },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      winListeners.get(type)?.delete(fn);
    },
    dispatchEvent(event) {
      const fns = winListeners.get(event.type);
      if (fns) {
        for (const fn of [...fns]) fn.call(win, event);
      }
      return !event.defaultPrevented;
    },
    requestAnimationFrame(cb) {
      const id = ++rafId;
      const timer = setTimeout(() => {
        rafTimers.delete(id);
        cb(Date.now());
      }, 0);
      rafTimers.set(id, timer);
      return id;
    },
    cancelAnimationFrame(id) {
      const timer = rafTimers.get(id);
      if (timer) {
        clearTimeout(timer);
        rafTimers.delete(id);
      }
    },
    setTimeout,
    clearTimeout,
  };
  doc.defaultView = win;

  function findAll(root, pred, out = []) {
    if (!root) return out;
    if (root.nodeType === 1 && pred(root)) out.push(root);
    for (const child of root.childNodes ?? []) {
      findAll(child, pred, out);
    }
    return out;
  }

  function matchesSimpleSelector(el, sel) {
    const s = sel.trim();
    if (!s) return false;
    if (s === '[data-toast-region="true"]') {
      return el.getAttribute("data-toast-region") === "true";
    }
    if (s.startsWith("button")) {
      if (el.tagName !== "BUTTON") return false;
      if (s.includes(":not([disabled])") && el.disabled) return false;
      return true;
    }
    if (s.startsWith("a[href]")) {
      return el.tagName === "A" && el.hasAttribute("href");
    }
    if (s.startsWith("input")) {
      if (el.tagName !== "INPUT") return false;
      if (s.includes(":not([disabled])") && el.disabled) return false;
      if (s.includes(':not([type="hidden"])') && el.type === "hidden") return false;
      return true;
    }
    if (s.startsWith("select")) {
      if (el.tagName !== "SELECT") return false;
      if (s.includes(":not([disabled])") && el.disabled) return false;
      return true;
    }
    if (s.startsWith("textarea")) {
      if (el.tagName !== "TEXTAREA") return false;
      if (s.includes(":not([disabled])") && el.disabled) return false;
      return true;
    }
    if (s.includes("[tabindex]")) {
      const attr = el.getAttribute("tabindex");
      if (attr == null) return false;
      if (s.includes(':not([tabindex="-1"])') && attr === "-1") return false;
      return true;
    }
    return false;
  }

  function matchSelectorAll(root, selector) {
    const parts = String(selector).split(",");
    const out = [];
    const walk = (node) => {
      for (const child of node.childNodes ?? []) {
        if (child.nodeType === 1) {
          if (parts.some((p) => matchesSimpleSelector(child, p))) {
            out.push(child);
          }
          walk(child);
        }
      }
    };
    walk(root);
    return out;
  }

  function dispatchKeyDown(key, opts = {}) {
    const event = {
      type: "keydown",
      key,
      shiftKey: Boolean(opts.shiftKey),
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {},
    };
    win.dispatchEvent(event);
    return event;
  }

  return { doc, win, FakeElement, FakeNode, findAll, dispatchKeyDown };
}

async function withDom(fn) {
  const dom = createFakeDom();
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    HTMLIFrameElement: globalThis.HTMLIFrameElement,
    Element: globalThis.Element,
    Node: globalThis.Node,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  };
  globalThis.window = dom.win;
  globalThis.document = dom.doc;
  globalThis.HTMLElement = dom.FakeElement;
  globalThis.HTMLIFrameElement = dom.win.HTMLIFrameElement;
  globalThis.Element = dom.FakeElement;
  globalThis.Node = dom.FakeNode;
  globalThis.requestAnimationFrame = dom.win.requestAnimationFrame;
  globalThis.cancelAnimationFrame = dom.win.cancelAnimationFrame;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;

  const container = dom.doc.createElement("div");
  container.id = "root";
  dom.doc.body.appendChild(container);
  const root = createRoot(container);

  const origConsoleError = console.error;
  console.error = () => {};

  try {
    return await fn({ dom, container, root });
  } finally {
    console.error = origConsoleError;
    try {
      await act(async () => {
        root.unmount();
      });
    } catch {
      // Ignore teardown warnings from synthetic DOM
    }
    globalThis.window = prev.window;
    globalThis.document = prev.document;
    globalThis.HTMLElement = prev.HTMLElement;
    globalThis.HTMLIFrameElement = prev.HTMLIFrameElement;
    globalThis.Element = prev.Element;
    globalThis.Node = prev.Node;
    globalThis.requestAnimationFrame = prev.requestAnimationFrame;
    globalThis.cancelAnimationFrame = prev.cancelAnimationFrame;
    globalThis.IS_REACT_ACT_ENVIRONMENT = prev.IS_REACT_ACT_ENVIRONMENT;
  }
}

let viteServer;
async function getModules() {
  if (!viteServer) {
    viteServer = await createServer({
      root: frontendDir,
      server: { middlewareMode: true, hmr: false, ws: false },
      optimizeDeps: { noDiscovery: true },
      appType: "custom",
      logLevel: "silent",
    });
  }
  const chunkMod = await viteServer.ssrLoadModule("/src/components/ChunkErrorBoundary.tsx");
  const errorBoundaryMod = await viteServer.ssrLoadModule("/src/components/ErrorBoundary.tsx");
  const liveAnnouncerMod = await viteServer.ssrLoadModule("/src/components/LiveAnnouncer.tsx");
  const apiMod = await viteServer.ssrLoadModule("/src/api.ts");
  const i18nMod = await viteServer.ssrLoadModule("/src/i18n.ts");
  return {
    ...chunkMod,
    ErrorBoundary: errorBoundaryMod.default,
    LiveAnnouncerProvider: liveAnnouncerMod.LiveAnnouncerProvider,
    emitConnectivityRecovery: apiMod.emitConnectivityRecovery,
    i18n: i18nMod.default,
  };
}

test.after(async () => {
  await viteServer?.close();
});

test("retryableLazy clears rejected dynamic imports on reset() and forwards ref when resolved", async () => {
  const { ChunkErrorBoundary, retryableLazy, i18n } = await getModules();
  await i18n.changeLanguage("en");

  let attempts = 0;
  let capturedHandle = null;

  const Inner = forwardRef((props, ref) => {
    useImperativeHandle(ref, () => ({ ping: () => `ok:${props.label}` }), [props.label]);
    return React.createElement("div", { "data-loaded": "true" }, `Loaded ${props.label}`);
  });

  const FlakyLazy = retryableLazy(() => {
    attempts += 1;
    if (attempts === 1) {
      return Promise.reject(new Error("503 Offline"));
    }
    return Promise.resolve({ default: Inner });
  });

  await withDom(async ({ dom, container, root }) => {
    const refObj = { current: null };

    await act(async () => {
      root.render(
        React.createElement(
          ChunkErrorBoundary,
          { variant: "overlay", onRetry: FlakyLazy.reset },
          React.createElement(
            Suspense,
            { fallback: React.createElement("div", { role: "status" }, "Loading...") },
            React.createElement(FlakyLazy, { ref: refObj, label: "History" }),
          ),
        ),
      );
    });

    // Wait a tick for the rejected import promise to settle into the boundary.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });

    assert.equal(attempts, 1);
    const dialogs = dom.findAll(dom.doc.body, (el) => el.getAttribute("role") === "alertdialog");
    assert.equal(dialogs.length, 1, "overlay alertdialog fallback should render on rejection");
    assert.match(dialogs[0].textContent, /Couldn't load this view/);
    assert.doesNotMatch(dialogs[0].textContent, /503 Offline/, "must not expose raw error text");

    // Click Retry button -> resets lazy wrapper and reloads cleanly.
    const retryBtn = dom.findAll(
      dom.doc.body,
      (el) => el.tagName === "BUTTON" && el.textContent.includes("Try again"),
    )[0];
    assert.ok(retryBtn, "Retry button should be rendered");

    await act(async () => {
      retryBtn.click();
      await new Promise((r) => setTimeout(r, 10));
    });

    assert.equal(attempts, 2, "reset() must trigger a fresh dynamic import");
    const loaded = dom.findAll(container, (el) => el.getAttribute("data-loaded") === "true");
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0].textContent, "Loaded History");
    capturedHandle = refObj.current;
    assert.equal(capturedHandle?.ping(), "ok:History", "ref must forward through retryableLazy");
  });
});

test("ChunkErrorBoundary auto-retries on subscribeApiTransport reconnect and supports onDismiss + resetKey", async () => {
  const { ChunkErrorBoundary, retryableLazy, emitConnectivityRecovery, i18n } = await getModules();
  await i18n.changeLanguage("en");

  let attempts = 0;
  const FlakySheet = retryableLazy(() => {
    attempts += 1;
    if (attempts === 1) {
      return Promise.reject(new Error("ChunkLoadError"));
    }
    return Promise.resolve({
      default: () => React.createElement("div", { "data-sheet": "ready" }, "Sheet ready"),
    });
  });

  await withDom(async ({ dom, container, root }) => {
    await act(async () => {
      root.render(
        React.createElement(
          ChunkErrorBoundary,
          { variant: "overlay", resetKey: "open-1", onRetry: FlakySheet.reset },
          React.createElement(
            Suspense,
            { fallback: null },
            React.createElement(FlakySheet),
          ),
        ),
      );
      await new Promise((r) => setTimeout(r, 10));
    });

    assert.equal(attempts, 1);
    assert.equal(
      dom.findAll(dom.doc.body, (el) => el.getAttribute("role") === "alertdialog").length,
      1,
    );

    // Emit transport reconnect -> boundary auto-retries and mounts the recovered chunk.
    await act(async () => {
      emitConnectivityRecovery();
      await new Promise((r) => setTimeout(r, 10));
    });

    assert.equal(attempts, 2, "reconnect event should auto-retry the failed lazy chunk");
    assert.equal(
      dom.findAll(container, (el) => el.getAttribute("data-sheet") === "ready").length,
      1,
    );
  });

  // Verify onDismiss and resetKey reset behavior.
  let dismissCalls = 0;
  let shouldThrow = true;
  function ToggleThrow() {
    if (shouldThrow) throw new Error("Boom");
    return React.createElement("div", { "data-recovered": "true" }, "Recovered");
  }

  await withDom(async ({ dom, container, root }) => {
    await act(async () => {
      root.render(
        React.createElement(
          ChunkErrorBoundary,
          {
            variant: "overlay",
            resetKey: "k1",
            onDismiss: () => {
              dismissCalls += 1;
            },
          },
          React.createElement(ToggleThrow),
        ),
      );
    });

    const closeBtn = dom.findAll(
      dom.doc.body,
      (el) => el.tagName === "BUTTON" && el.textContent === "Close",
    )[0];
    assert.ok(closeBtn, "Close button should render when onDismiss is provided");

    shouldThrow = false;
    await act(async () => {
      closeBtn.click();
    });
    assert.equal(dismissCalls, 1);

    // Trigger error again and verify resetKey clears it without clicking Retry.
    shouldThrow = true;
    await act(async () => {
      root.render(
        React.createElement(
          ChunkErrorBoundary,
          { variant: "compact", resetKey: "k2" },
          React.createElement(ToggleThrow),
        ),
      );
    });
    assert.equal(dom.findAll(container, (el) => el.getAttribute("role") === "alert").length, 1);

    shouldThrow = false;
    await act(async () => {
      root.render(
        React.createElement(
          ChunkErrorBoundary,
          { variant: "compact", resetKey: "k3" },
          React.createElement(ToggleThrow),
        ),
      );
    });
    assert.equal(
      dom.findAll(container, (el) => el.getAttribute("data-recovered") === "true").length,
      1,
      "changing resetKey must reset ChunkErrorBoundary",
    );
  });
});

test("SilentToastAnnouncer announces toast text via LiveAnnouncer when LazyToast fails", async () => {
  const { ChunkErrorBoundary, SilentToastAnnouncer, LiveAnnouncerProvider, i18n } =
    await getModules();
  await i18n.changeLanguage("en");

  function BrokenToast() {
    throw new Error("Toast chunk 503");
  }

  await withDom(async ({ dom, container, root }) => {
    const toast = {
      id: "t1",
      type: "success",
      title: "Report sent",
      message: "Thanks for letting us know.",
    };

    await act(async () => {
      root.render(
        React.createElement(
          LiveAnnouncerProvider,
          null,
          React.createElement("div", { "data-shell": "intact" }, "App shell"),
          React.createElement(
            ChunkErrorBoundary,
            {
              variant: "silent",
              resetKey: toast.id,
              fallback: React.createElement(SilentToastAnnouncer, { toast }),
            },
            React.createElement(BrokenToast),
          ),
        ),
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    assert.equal(
      dom.findAll(container, (el) => el.getAttribute("data-shell") === "intact").length,
      1,
      "App shell must stay mounted when LazyToast fails",
    );
    const politeRegion = dom.findAll(
      container,
      (el) => el.getAttribute("data-live-announcer") === "polite",
    )[0];
    assert.ok(politeRegion);
    assert.equal(politeRegion.textContent, "Report sent. Thanks for letting us know.");
  });
});

test("ChunkOverlayLoading renders an accessible role=status loading indicator in EN and EL", async () => {
  const { ChunkOverlayLoading, i18n } = await getModules();

  await withDom(async ({ dom, container, root }) => {
    await i18n.changeLanguage("en");
    await act(async () => {
      root.render(React.createElement(ChunkOverlayLoading));
    });
    let status = dom.findAll(container, (el) => el.getAttribute("role") === "status");
    assert.equal(status.length, 1);
    assert.match(status[0].textContent, /Loading/);

    await i18n.changeLanguage("el");
    await act(async () => {
      root.render(React.createElement(ChunkOverlayLoading));
    });
    status = dom.findAll(container, (el) => el.getAttribute("role") === "status");
    assert.equal(status.length, 1);
    assert.match(status[0].textContent, /Φόρτωση/);
  });
});

test("Root ErrorBoundary catches render errors thrown inside Layout and renders bilingual recovery UI", async () => {
  const { ErrorBoundary, i18n } = await getModules();
  await i18n.changeLanguage("en");

  function BrokenLayout() {
    throw new Error("Layout render crash");
  }

  await withDom(async ({ dom, container, root }) => {
    await act(async () => {
      root.render(
        React.createElement(ErrorBoundary, null, React.createElement(BrokenLayout)),
      );
    });

    const alert = dom.findAll(container, (el) => el.getAttribute("role") === "alert")[0];
    assert.ok(alert, "Root ErrorBoundary must render role=alert fallback");
    assert.match(alert.textContent, /Something broke on this screen/);
    assert.equal(
      dom.findAll(alert, (el) => el.tagName === "BUTTON").length,
      0,
      "Recovery buttons must sit outside role=alert",
    );
    assert.match(container.textContent, /Try again/);
    assert.match(container.textContent, /Reload app/);
  });
});

test("main.tsx, Layout.tsx, ChatWidgets.tsx, Chat.tsx, PWAInstallPrompt.tsx, Admin.tsx, and InteractiveGuideViewer.tsx wire boundaries cleanly", () => {
  const mainSrc = readSrc("main.tsx");
  const layoutSrc = readSrc("components/Layout.tsx");
  const layoutReportHostSrc = readSrc("components/LayoutReportHost.tsx");
  const chatWidgetsSrc = readSrc("components/ChatWidgets.tsx");
  const chatSrc = readSrc("pages/Chat.tsx");
  const pwaPromptSrc = readSrc("components/PWAInstallPrompt.tsx");
  const adminSrc = readSrc("pages/Admin.tsx");
  const guidesSrc = readSrc("pages/guides/InteractiveGuideViewer.tsx");
  const chunkBoundarySrc = readSrc("components/ChunkErrorBoundary.tsx");
  const toastProviderSrc = readSrc("components/ToastProvider.tsx");

  // Root guard in main.tsx
  assert.match(
    mainSrc,
    /<ErrorBoundary>[\s\S]*?<LiveAnnouncerProvider>[\s\S]*?<AuthProvider>[\s\S]*?<ToastProvider>[\s\S]*?<App \/>[\s\S]*?<\/ToastProvider>[\s\S]*?<\/ErrorBoundary>/,
    "main.tsx must wrap App tree in root ErrorBoundary, LiveAnnouncerProvider, AuthProvider, and ToastProvider",
  );

  // ToastProvider.tsx loads the single root toast host lazily behind a quiet boundary
  assert.match(
    toastProviderSrc,
    /<QuietChunkBoundary[\s\S]*?onRetry=\{ToastHost\.reset\}[\s\S]*?SilentToastAnnouncer[\s\S]*?<Suspense fallback=\{null\}>[\s\S]*?<ToastHost/,
    "ToastProvider.tsx must wrap the lazy ToastHost in QuietChunkBoundary and still announce its text",
  );
  assert.match(
    readSrc("components/ToastHost.tsx"),
    /<LazyToastSlot\s+chunk=\{LazyToast\}\s+toast=\{toast\}>[\s\S]*?<LazyToast/,
    "ToastHost.tsx must wrap the root LazyToast in LazyToastSlot",
  );
  assert.doesNotMatch(
    toastProviderSrc,
    /from\s+["']\.\/ChunkErrorBoundary["']/,
    "ToastProvider.tsx is in the entry bundle and must not import ChunkErrorBoundary",
  );

  // Layout.tsx defers LayoutReportHost, which wraps ReportIssueSheet
  assert.doesNotMatch(
    layoutSrc,
    /^import\s+(?!type\b)[^;]*from\s+["']\.\/ChunkErrorBoundary["']/m,
    "Layout.tsx must not statically import ChunkErrorBoundary",
  );
  assert.match(
    layoutSrc,
    /import\s*\{\s*retryableLazy as lazy\s*\}\s*from\s*["']\.\.\/utils\/retryableLazy["']/,
    "Layout.tsx must import retryableLazy from ../utils/retryableLazy",
  );
  assert.match(
    layoutSrc,
    /const LayoutReportHost = lazy\(\(\) => import\("\.\/LayoutReportHost"\)\)/,
    "Layout.tsx must lazy-load LayoutReportHost",
  );
  assert.match(
    layoutSrc,
    /<QuietChunkBoundary[\s\S]*?onRetry=\{LayoutReportHost\.reset\}[\s\S]*?onError=\{handleReportLoadError\}[\s\S]*?<Suspense fallback=\{null\}>[\s\S]*?<LayoutReportHost/,
    "Layout.tsx must wrap lazy LayoutReportHost in QuietChunkBoundary",
  );
  assert.match(
    layoutReportHostSrc,
    /<ChunkErrorBoundary[\s\S]*?variant="overlay"[\s\S]*?onRetry=\{ReportIssueSheet\.reset\}[\s\S]*?onDismiss=\{closeReportIssue\}[\s\S]*?<Suspense fallback=\{reportOpen \? <ChunkOverlayLoading \/> : null\}>[\s\S]*?<ReportIssueSheet/,
    "LayoutReportHost.tsx must wrap ReportIssueSheet with ChunkErrorBoundary and ChunkOverlayLoading",
  );

  // ChatWidgets.tsx wraps AdminChatWidget
  assert.match(
    chatWidgetsSrc,
    /<ChunkErrorBoundary[\s\S]*?variant="compact"[\s\S]*?onRetry=\{AdminChatWidget\.reset\}[\s\S]*?<Suspense fallback=\{<AdminWidgetFallback \/>\}>[\s\S]*?<AdminChatWidget/,
    "ChatWidgets.tsx must wrap AdminChatWidget in compact ChunkErrorBoundary",
  );

  // Chat.tsx wraps ChatHistoryContent (inside eager Drawer) and PWAInstallBanner
  assert.match(
    chatSrc,
    /<Drawer[\s\S]*?<ChunkErrorBoundary[\s\S]*?onRetry=\{ChatHistoryContent\.reset\}[\s\S]*?onDismiss=\{closeHistory\}[\s\S]*?<Suspense fallback=\{<ChatHistoryBodySkeleton \/>\}>[\s\S]*?<ChatHistoryContent/,
    "Chat.tsx must wrap lazy ChatHistoryContent in ChunkErrorBoundary with a skeleton inside eager Drawer",
  );
  assert.match(
    chatSrc,
    /<ChunkErrorBoundary[\s\S]*?variant="silent"[\s\S]*?onRetry=\{PWAInstallBanner\.reset\}[\s\S]*?<PWAInstallBanner/,
    "Chat.tsx must wrap PWAInstallBanner in silent ChunkErrorBoundary",
  );

  // PWAInstallPrompt.tsx wraps PWAInstallModal in LazySheetSlot
  assert.match(
    pwaPromptSrc,
    /<LazySheetSlot[\s\S]*?chunk=\{PWAInstallModal\}[\s\S]*?open=\{modalOpen\}[\s\S]*?onClose=\{[\s\S]*?setShowModal\(false\)[\s\S]*?\}[\s\S]*?<PWAInstallModal/,
    "PWAInstallPrompt.tsx must wrap PWAInstallModal in LazySheetSlot",
  );

  // Admin.tsx and InteractiveGuideViewer.tsx reuse ChunkErrorBoundary
  assert.match(
    adminSrc,
    /class AdminTabErrorBoundary extends Component[\s\S]*?<ChunkErrorBoundary/,
    "AdminTabErrorBoundary must reuse ChunkErrorBoundary",
  );
  assert.match(
    guidesSrc,
    /function DeviceFrameErrorBoundary[\s\S]*?<ChunkErrorBoundary/,
    "DeviceFrameErrorBoundary must reuse ChunkErrorBoundary",
  );

  // Guardrail: ChunkErrorBoundary and ErrorBoundary must not statically import any UI_SHARED_MODULES at runtime.
  // ChunkErrorBoundary may import useModalDialog (which lives in lazy-shared alongside it),
  // whereas ErrorBoundary stays in the entry chunk and must not import useModalDialog.
  const errorBoundarySrc = readSrc("components/ErrorBoundary.tsx");
  for (const forbidden of [
    "Sheet",
    "InlineErrorBanner",
    "ScrollFadeStrip",
    "PullToRefresh",
    "Notifications",
    "Switch",
    "Motion",
    "PWAInstallModal",
    "PWAInstallPrompt",
    "EmptyState",
  ]) {
    assert.doesNotMatch(
      chunkBoundarySrc,
      new RegExp(`^\\s*import\\s+(?!type\\b)[^;]*["'][^"']*${forbidden}["']`, "m"),
      `ChunkErrorBoundary.tsx must not statically import ${forbidden}`,
    );
    assert.doesNotMatch(
      errorBoundarySrc,
      new RegExp(`^\\s*import\\s+(?!type\\b)[^;]*["'][^"']*${forbidden}["']`, "m"),
      `ErrorBoundary.tsx must not statically import ${forbidden}`,
    );
  }
  assert.doesNotMatch(
    errorBoundarySrc,
    /^\s*import\s+(?!type\b)[^;]*["'][^"']*useModalDialog["']/m,
    "ErrorBoundary.tsx must not statically import useModalDialog",
  );
  assert.doesNotMatch(
    chunkBoundarySrc,
    /^\s*import\s+(?!type\b)[^;]*["']\.\/Toast["']/m,
    "ChunkErrorBoundary.tsx must only type-import Toast",
  );
  assert.doesNotMatch(
    errorBoundarySrc,
    /^\s*import\s+(?!type\b)[^;]*["']\.\/Toast["']/m,
    "ErrorBoundary.tsx must not statically import Toast",
  );

  // App.tsx wires onRetry on all three route ErrorBoundary instances
  const appSrc = readSrc("App.tsx");
  assert.equal(
    (appSrc.match(/<ErrorBoundary\b[\s\S]*?onRetry=/g) ?? []).length,
    3,
    "App.tsx must wire onRetry on all three ErrorBoundary instances",
  );

  // Admin.tsx places AdminTabErrorBoundary outside <div key={tab}>
  assert.match(
    adminSrc,
    /<AdminTabErrorBoundary[\s\S]*?>\s*<div key=\{tab\}/,
    "Admin.tsx must place AdminTabErrorBoundary outside <div key={tab}> so tab switches do not unmount it",
  );

  // PlexMockups.tsx uses retryableLazy and wraps SceneGroup in ChunkErrorBoundary
  const plexMockupsSrc = readSrc("components/PlexMockups.tsx");
  for (const group of [
    "playback-quality",
    "subtitles",
    "pin-libraries",
    "getting-started",
    "request-content",
  ]) {
    assert.match(
      plexMockupsSrc,
      new RegExp(`retryableLazy\\(SCENE_LOADERS(?:\\["${group}"\\]|\\.${group})\\)`),
      `PlexMockups.tsx must wrap ${group} with retryableLazy`,
    );
  }
  assert.match(
    plexMockupsSrc,
    /<ChunkErrorBoundary[\s\S]*?resetKey=\{group\}[\s\S]*?onRetry=\{SceneGroup\.reset\}[\s\S]*?<Suspense fallback=\{<MockupFallback \/>\}>[\s\S]*?<SceneGroup/,
    "PlexMockups.tsx must wrap SceneGroup in ChunkErrorBoundary with resetKey={group} and onRetry={SceneGroup.reset}",
  );
});

test("ErrorBoundary calls onRetry on Try again, auto-retries on reconnect, cleans up on unmount/navigation, and reloads in place", async () => {
  const { ErrorBoundary, retryableLazy, emitConnectivityRecovery, i18n } = await getModules();
  await i18n.changeLanguage("en");

  let attempts = 0;
  const FlakyRoute = retryableLazy(() => {
    attempts += 1;
    if (attempts === 1) return Promise.reject(new Error("Chunk failed"));
    return Promise.resolve({
      default: () => React.createElement("div", { "data-route": "ok" }, "Requests loaded"),
    });
  });

  await withDom(async ({ dom, container, root }) => {
    const deepUrl = "http://localhost/hub/requests?status=pending#top";
    let reloadCalls = 0;
    dom.win.location = {
      href: deepUrl,
      pathname: "/hub/requests",
      reload() {
        reloadCalls += 1;
      },
    };

    await act(async () => {
      root.render(
        React.createElement(
          ErrorBoundary,
          { resetKey: "/requests", onRetry: FlakyRoute.reset },
          React.createElement(
            Suspense,
            { fallback: null },
            React.createElement(FlakyRoute),
          ),
        ),
      );
      await new Promise((r) => setTimeout(r, 10));
    });

    assert.equal(attempts, 1);
    const alert = dom.findAll(container, (el) => el.getAttribute("role") === "alert")[0];
    assert.ok(alert, "ErrorBoundary must render alert on route chunk failure");

    // Clicking secondary reload button calls window.location.reload() and preserves deep link URL.
    const reloadBtn = dom.findAll(
      container,
      (el) => el.tagName === "BUTTON" && el.textContent.includes("Reload app"),
    )[0];
    assert.ok(reloadBtn, "Reload button should be rendered");
    reloadBtn.click();
    assert.equal(reloadCalls, 1, "Reload button must call window.location.reload()");
    assert.equal(dom.win.location.href, deepUrl, "Reload must not overwrite window.location.href");

    // Clicking Try again resets the retryableLazy route and loads cleanly.
    const retryBtn = dom.findAll(
      container,
      (el) => el.tagName === "BUTTON" && el.textContent.includes("Try again"),
    )[0];
    assert.ok(retryBtn, "Try again button should be rendered");
    await act(async () => {
      retryBtn.click();
      await new Promise((r) => setTimeout(r, 10));
    });

    assert.equal(attempts, 2);
    assert.equal(
      dom.findAll(container, (el) => el.getAttribute("data-route") === "ok").length,
      1,
    );
  });

  // Reconnect auto-retry inside ErrorBoundary
  let reconnectAttempts = 0;
  const ReconnectRoute = retryableLazy(() => {
    reconnectAttempts += 1;
    if (reconnectAttempts === 1) return Promise.reject(new Error("Offline"));
    return Promise.resolve({
      default: () => React.createElement("div", { "data-reconnected": "true" }, "Back online"),
    });
  });

  await withDom(async ({ dom, container, root }) => {
    await act(async () => {
      root.render(
        React.createElement(
          ErrorBoundary,
          { resetKey: "/guides/subtitles", onRetry: ReconnectRoute.reset },
          React.createElement(
            Suspense,
            { fallback: null },
            React.createElement(ReconnectRoute),
          ),
        ),
      );
      await new Promise((r) => setTimeout(r, 10));
    });
    assert.equal(reconnectAttempts, 1);
    assert.equal(dom.findAll(container, (el) => el.getAttribute("role") === "alert").length, 1);

    await act(async () => {
      emitConnectivityRecovery();
      await new Promise((r) => setTimeout(r, 10));
    });
    assert.equal(reconnectAttempts, 2, "reconnect event must auto-retry ErrorBoundary");
    assert.equal(
      dom.findAll(container, (el) => el.getAttribute("data-reconnected") === "true").length,
      1,
    );
  });

  // Navigation resetKey change calls previous onRetry, and unmount while errored calls onRetry.
  const resetLog = [];
  function BrokenChild() {
    throw new Error("Route crash");
  }
  function HealthyChild() {
    return React.createElement("div", { "data-healthy": "true" }, "Healthy");
  }

  await withDom(async ({ dom, container, root }) => {
    await act(async () => {
      root.render(
        React.createElement(
          ErrorBoundary,
          { resetKey: "/requests", onRetry: () => resetLog.push("requests") },
          React.createElement(BrokenChild),
        ),
      );
    });
    assert.equal(dom.findAll(container, (el) => el.getAttribute("role") === "alert").length, 1);

    await act(async () => {
      root.render(
        React.createElement(
          ErrorBoundary,
          { resetKey: "/subtitles", onRetry: () => resetLog.push("subtitles") },
          React.createElement(HealthyChild),
        ),
      );
    });
    assert.deepEqual(resetLog, ["requests"], "resetKey change must reset the previously failed route only");
    assert.equal(
      dom.findAll(container, (el) => el.getAttribute("data-healthy") === "true").length,
      1,
    );

    // Trigger error again and unmount -> onRetry must run on unmount.
    await act(async () => {
      root.render(
        React.createElement(
          ErrorBoundary,
          { resetKey: "/admin", onRetry: () => resetLog.push("admin") },
          React.createElement(BrokenChild),
        ),
      );
    });
    await act(async () => {
      root.render(null);
    });
    assert.deepEqual(resetLog, ["requests", "admin"], "unmounting errored ErrorBoundary must call onRetry");
  });
});

test("ChunkErrorBoundary calls onRetry on unmount when errored and resets previous chunk on resetKey change", async () => {
  const { ChunkErrorBoundary, retryableLazy, i18n } = await getModules();
  await i18n.changeLanguage("en");

  let attempts = 0;
  const FlakyChunk = retryableLazy(() => {
    attempts += 1;
    if (attempts === 1) return Promise.reject(new Error("Transient 503"));
    return Promise.resolve({
      default: () => React.createElement("div", { "data-unmount-recovered": "true" }, "Clean"),
    });
  });

  await withDom(async ({ dom, container, root }) => {
    // First mount fails -> unmount must clear the cached rejection.
    await act(async () => {
      root.render(
        React.createElement(
          ChunkErrorBoundary,
          { resetKey: "step-1", onRetry: FlakyChunk.reset },
          React.createElement(Suspense, { fallback: null }, React.createElement(FlakyChunk)),
        ),
      );
      await new Promise((r) => setTimeout(r, 10));
    });
    assert.equal(attempts, 1);
    assert.equal(dom.findAll(container, (el) => el.getAttribute("role") === "alert").length, 1);

    await act(async () => {
      root.render(null);
    });

    // Remounting later should retry cleanly without clicking Retry.
    await act(async () => {
      root.render(
        React.createElement(
          ChunkErrorBoundary,
          { resetKey: "step-1", onRetry: FlakyChunk.reset },
          React.createElement(Suspense, { fallback: null }, React.createElement(FlakyChunk)),
        ),
      );
      await new Promise((r) => setTimeout(r, 10));
    });
    assert.equal(attempts, 2, "unmount cleanup must reset the rejected retryableLazy cache");
    assert.equal(
      dom.findAll(container, (el) => el.getAttribute("data-unmount-recovered") === "true").length,
      1,
    );

    // Unmounting while healthy must NOT invoke onRetry.
    let healthyUnmountResets = 0;
    await act(async () => {
      root.render(
        React.createElement(
          ChunkErrorBoundary,
          { resetKey: "ok", onRetry: () => { healthyUnmountResets += 1; } },
          React.createElement("div", null, "OK"),
        ),
      );
    });
    await act(async () => {
      root.render(null);
    });
    assert.equal(healthyUnmountResets, 0, "unmounting a healthy ChunkErrorBoundary must not call onRetry");
  });
});

test("PlexMockup scene retry recovers cleanly with localized message and AdminTabErrorBoundary resets failed tab on switch", async () => {
  const { ChunkErrorBoundary, retryableLazy, i18n } = await getModules();
  const adminMod = await viteServer.ssrLoadModule("/src/pages/Admin.tsx");
  const { AdminTabErrorBoundary } = adminMod;
  await i18n.changeLanguage("en");

  // 1. Guide scene group failure -> localized retry control -> Retry loads scene.
  let sceneAttempts = 0;
  const FlakySceneGroup = retryableLazy(() => {
    sceneAttempts += 1;
    if (sceneAttempts === 1) return Promise.reject(new Error("Scene chunk failed"));
    return Promise.resolve({
      default: ({ scene }) => React.createElement("div", { "data-scene": scene }, `Scene ${scene}`),
    });
  });

  await withDom(async ({ dom, container, root }) => {
    await act(async () => {
      root.render(
        React.createElement(
          ChunkErrorBoundary,
          {
            resetKey: "subtitles",
            onRetry: FlakySceneGroup.reset,
            message: i18n.t("guides.mockupLoadFailed"),
          },
          React.createElement(
            Suspense,
            { fallback: null },
            React.createElement(FlakySceneGroup, { scene: "tv-subtitles-1", lang: "en" }),
          ),
        ),
      );
      await new Promise((r) => setTimeout(r, 10));
    });

    assert.equal(sceneAttempts, 1);
    const alert = dom.findAll(container, (el) => el.getAttribute("role") === "alert")[0];
    assert.ok(alert);
    assert.match(alert.textContent, /Couldn't load the visual preview/);

    const retryBtn = dom.findAll(
      container,
      (el) => el.tagName === "BUTTON" && el.textContent.includes("Try again"),
    )[0];
    assert.ok(retryBtn);
    await act(async () => {
      retryBtn.click();
      await new Promise((r) => setTimeout(r, 10));
    });

    assert.equal(sceneAttempts, 2);
    assert.equal(
      dom.findAll(container, (el) => el.getAttribute("data-scene") === "tv-subtitles-1").length,
      1,
    );
  });

  // 2. AdminTabErrorBoundary: failed Streams tab -> switch to Downloads -> switch back to Streams recovers without clicking Retry.
  let streamsAttempts = 0;
  const FlakyStreamsTab = retryableLazy(() => {
    streamsAttempts += 1;
    if (streamsAttempts === 1) return Promise.reject(new Error("Streams chunk failed"));
    return Promise.resolve({
      default: () => React.createElement("div", { "data-admin-tab": "streams" }, "Streams live"),
    });
  });
  const HealthyDownloadsTab = retryableLazy(() =>
    Promise.resolve({
      default: () => React.createElement("div", { "data-admin-tab": "downloads" }, "Downloads live"),
    }),
  );

  const retriedTabs = [];
  const resetters = {
    streams: FlakyStreamsTab.reset,
    downloads: HealthyDownloadsTab.reset,
  };
  const onRetryChunk = (tab) => {
    retriedTabs.push(tab);
    resetters[tab]?.();
  };

  function renderAdminTab(tab) {
    return React.createElement(
      AdminTabErrorBoundary,
      {
        resetKey: tab,
        errorTitle: "Couldn't load tab",
        retryLabel: "Try again",
        onRetryChunk,
      },
      React.createElement(
        "div",
        { key: tab },
        tab === "escalations"
          ? React.createElement("div", { "data-admin-tab": "escalations" }, "Escalations")
          : React.createElement(
              Suspense,
              { fallback: null },
              tab === "streams"
                ? React.createElement(FlakyStreamsTab)
                : React.createElement(HealthyDownloadsTab),
            ),
      ),
    );
  }

  await withDom(async ({ dom, container, root }) => {
    await act(async () => {
      root.render(renderAdminTab("streams"));
      await new Promise((r) => setTimeout(r, 10));
    });
    assert.equal(streamsAttempts, 1);
    assert.equal(dom.findAll(container, (el) => el.getAttribute("role") === "alert").length, 1);

    // Switch to escalations -> resets streams, renders escalations cleanly.
    await act(async () => {
      root.render(renderAdminTab("escalations"));
      await new Promise((r) => setTimeout(r, 10));
    });
    assert.deepEqual(retriedTabs, ["streams"], "switching away from failed Streams tab must reset Streams");
    assert.equal(
      dom.findAll(container, (el) => el.getAttribute("data-admin-tab") === "escalations").length,
      1,
    );

    // Switch back to streams -> loads cleanly on attempt 2 without clicking Retry.
    await act(async () => {
      root.render(renderAdminTab("streams"));
      await new Promise((r) => setTimeout(r, 10));
    });
    assert.equal(streamsAttempts, 2, "returning to Streams after tab switch must retry chunk cleanly");
    assert.equal(
      dom.findAll(container, (el) => el.getAttribute("data-admin-tab") === "streams").length,
      1,
    );
  });
});

test("page-level lazy sheets, toasts and prompts are isolated so a failed chunk cannot take the page down", () => {
  const boundarySrc = readSrc("components/ChunkErrorBoundary.tsx");
  assert.match(
    boundarySrc,
    /function LazySheetSlot[\s\S]*?variant="overlay"\s+active=\{open\}\s+resetKey=\{open\}\s+onRetry=\{chunk\.reset\}\s+onDismiss=\{onClose\}/,
  );
  assert.match(
    boundarySrc,
    /function LazyToastSlot[\s\S]*?variant="silent"[\s\S]*?onRetry=\{chunk\.reset\}[\s\S]*?SilentToastAnnouncer/,
  );

  for (const page of [
    "pages/Admin.tsx",
    "pages/Account.tsx",
    "pages/Requests.tsx",
    "pages/Subtitles.tsx",
    "pages/guides/InteractiveGuideViewer.tsx",
  ]) {
    const src = readSrc(page);
    const count = (re) => (src.match(re) ?? []).length;
    assert.equal(
      count(/<(?:Sheet|ConfirmSheet|PWAInstallModal)\b/g),
      count(/<LazySheetSlot\b/g),
      `${page}: every lazy sheet needs its own LazySheetSlot`,
    );
    assert.equal(
      count(/<Toast\b/g),
      count(/<LazyToastSlot\b/g),
      `${page}: every lazy toast needs its own LazyToastSlot`,
    );
    assert.equal(
      count(/<NotifyPrompt\b/g),
      count(/onRetry=\{NotifyPrompt\.reset\}/g),
      `${page}: the lazy notification prompt needs a silent boundary`,
    );
  }
});

test("PWAInstallBanner shows overlay fallback on rejected PWAInstallModal load, dismisses cleanly, and retries on tap", async () => {
  const modalPath = path.join(frontendDir, "src", "components", "PWAInstallModal.tsx").replace(/\\/g, "/");
  const mockState = { attempts: 0, fail: true, invalidate: () => {} };
  globalThis.__pwaInstallModalMock = mockState;

  const mockServer = await createServer({
    root: frontendDir,
    server: { middlewareMode: true, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true },
    appType: "custom",
    logLevel: "silent",
    plugins: [
      {
        name: "mock-flaky-pwa-install-modal",
        enforce: "pre",
        load(id) {
          const cleanId = id.split("?")[0].replace(/\\/g, "/");
          if (cleanId === modalPath) {
            return `
import React from "react";
const state = globalThis.__pwaInstallModalMock;
state.attempts += 1;
if (state.fail) {
  setTimeout(() => state.invalidate(), 0);
  throw new Error("PWAInstallModal chunk 503");
}
export function PWAInstallModal({ isOpen, onClose }) {
  if (!isOpen) return null;
  return React.createElement(
    "div",
    { role: "dialog", "data-pwa-modal": "open" },
    React.createElement("button", { type: "button", onClick: onClose }, "Done"),
  );
}
`;
          }
          return null;
        },
      },
    ],
  });
  mockState.invalidate = () => {
    const mod = mockServer.moduleGraph.getModuleById(modalPath);
    if (mod) mockServer.moduleGraph.invalidateModule(mod);
  };

  const prevLocalStorage = globalThis.localStorage;
  const store = new Map([["morpice_visits", "1"]]);
  globalThis.localStorage = {
    getItem(k) {
      return store.has(k) ? store.get(k) : null;
    },
    setItem(k, v) {
      store.set(k, String(v));
    },
    removeItem(k) {
      store.delete(k);
    },
  };

  try {
    await withDom(async ({ dom, container, root }) => {
      dom.win.matchMedia = () => ({ matches: false });

      const i18nMod = await mockServer.ssrLoadModule("/src/i18n.ts");
      await i18nMod.default.changeLanguage("en");
      const { PWAInstallBanner } = await mockServer.ssrLoadModule(
        "/src/components/PWAInstallPrompt.tsx",
      );

      await act(async () => {
        root.render(React.createElement(PWAInstallBanner));
      });

      // Modal chunk must not load before the user taps the install button.
      assert.equal(mockState.attempts, 0, "PWAInstallModal should stay unloaded before first tap");

      const findHowBtn = () =>
        dom.findAll(
          container,
          (el) => el.tagName === "BUTTON" && el.textContent === "How",
        )[0];

      const howBtn = findHowBtn();
      assert.ok(howBtn, "PWAInstallBanner install button should render on second visit");

      const waitFor = async (pred, timeoutMs = 2000) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          if (pred()) return;
          await act(async () => {
            await new Promise((r) => setTimeout(r, 10));
          });
        }
      };

      // First tap: chunk fails -> overlay alertdialog renders with Retry & Close.
      await act(async () => {
        howBtn.click();
      });
      await waitFor(
        () => dom.findAll(dom.doc.body, (el) => el.getAttribute("role") === "alertdialog").length === 1,
      );

      assert.equal(mockState.attempts, 1, "first tap should attempt to load PWAInstallModal");
      let alerts = dom.findAll(dom.doc.body, (el) => el.getAttribute("role") === "alertdialog");
      assert.equal(alerts.length, 1, "rejected PWAInstallModal load must show overlay alertdialog");
      assert.match(alerts[0].textContent, /Couldn't load this view/);
      assert.doesNotMatch(alerts[0].textContent, /chunk 503/, "must not leak raw error text");

      // Dismiss overlay -> closes overlay and resets showModal so repeat tap is not a no-op.
      const closeBtn = dom.findAll(
        dom.doc.body,
        (el) => el.tagName === "BUTTON" && el.textContent === "Close",
      )[0];
      assert.ok(closeBtn, "overlay fallback must provide a Close button");

      await act(async () => {
        closeBtn.click();
      });
      await waitFor(
        () => dom.findAll(dom.doc.body, (el) => el.getAttribute("role") === "alertdialog").length === 0,
      );

      alerts = dom.findAll(dom.doc.body, (el) => el.getAttribute("role") === "alertdialog");
      assert.equal(alerts.length, 0, "dismissing overlay must hide the error card");

      // Second tap on banner button while still offline -> retries chunk load and shows overlay again.
      mockState.invalidate();
      const attemptsBeforeReopen = mockState.attempts;
      await act(async () => {
        findHowBtn().click();
      });
      await waitFor(
        () =>
          mockState.attempts > attemptsBeforeReopen &&
          dom.findAll(dom.doc.body, (el) => el.getAttribute("role") === "alertdialog").length === 1,
      );

      assert.ok(
        mockState.attempts > attemptsBeforeReopen,
        "tapping banner button after dismiss must retry chunk load",
      );
      alerts = dom.findAll(dom.doc.body, (el) => el.getAttribute("role") === "alertdialog");
      assert.equal(alerts.length, 1, "second rejection should show overlay alertdialog again");

      // Network recovers -> clicking Try again inside the overlay retries and opens the modal.
      mockState.fail = false;
      mockState.invalidate();
      const attemptsBeforeRetry = mockState.attempts;
      const retryBtn = dom.findAll(
        dom.doc.body,
        (el) => el.tagName === "BUTTON" && el.textContent === "Try again",
      )[0];
      assert.ok(retryBtn, "overlay fallback must provide a Try again button");

      await act(async () => {
        retryBtn.click();
      });
      await waitFor(
        () => dom.findAll(container, (el) => el.getAttribute("data-pwa-modal") === "open").length === 1,
      );

      assert.equal(
        mockState.attempts,
        attemptsBeforeRetry + 1,
        "clicking Try again must trigger a fresh chunk load",
      );
      alerts = dom.findAll(dom.doc.body, (el) => el.getAttribute("role") === "alertdialog");
      assert.equal(alerts.length, 0, "overlay alertdialog should clear after successful retry");
      const dialogs = dom.findAll(
        container,
        (el) => el.getAttribute("data-pwa-modal") === "open",
      );
      assert.equal(dialogs.length, 1, "PWAInstallModal must render open once chunk load succeeds");
    });
  } finally {
    delete globalThis.__pwaInstallModalMock;
    globalThis.localStorage = prevLocalStorage;
    await mockServer.close();
  }
});

test("dismissing a failed sticky-mounted LazySheetSlot does not refetch until reopened", async () => {
  const { LazySheetSlot, retryableLazy, emitConnectivityRecovery, i18n } = await getModules();
  await i18n.changeLanguage("en");

  let loaderCalls = 0;
  let dismissCalls = 0;
  const FlakySheet = retryableLazy(() => {
    loaderCalls += 1;
    if (loaderCalls === 1) {
      return Promise.reject(new Error("Offline chunk load"));
    }
    return Promise.resolve({
      default: ({ open }) =>
        open ? React.createElement("div", { "data-sheet-open": "true" }, "Loaded Sheet") : null,
    });
  });

  function StickySheetHost({ open, onClose }) {
    return React.createElement(
      LazySheetSlot,
      { chunk: FlakySheet, open, onClose },
      React.createElement(FlakySheet, { open }),
    );
  }

  await withDom(async ({ dom, container, root }) => {
    let isOpen = true;
    const renderHost = () => {
      root.render(
        React.createElement(StickySheetHost, {
          open: isOpen,
          onClose: () => {
            dismissCalls += 1;
            isOpen = false;
            renderHost();
          },
        }),
      );
    };

    await act(async () => {
      renderHost();
      await new Promise((r) => setTimeout(r, 10));
    });

    assert.equal(loaderCalls, 1, "initial open should invoke loader once");
    assert.equal(
      dom.findAll(dom.doc.body, (el) => el.getAttribute("role") === "alertdialog").length,
      1,
      "overlay error fallback should appear while open",
    );

    const closeBtn = dom.findAll(
      dom.doc.body,
      (el) => el.tagName === "BUTTON" && el.textContent === "Close",
    )[0];
    assert.ok(closeBtn, "Close button should be rendered");

    // Click Close -> hides fallback without triggering a background chunk fetch.
    await act(async () => {
      closeBtn.click();
      await new Promise((r) => setTimeout(r, 10));
    });

    assert.equal(dismissCalls, 1, "onDismiss must be invoked");
    assert.equal(
      dom.findAll(dom.doc.body, (el) => el.getAttribute("role") === "alertdialog").length,
      0,
      "error fallback must hide when sheet is dismissed",
    );
    assert.equal(
      loaderCalls,
      1,
      "dismissing a failed sticky-mounted sheet must not trigger a background refetch",
    );

    // Transport reconnect while closed must also not trigger a background refetch.
    await act(async () => {
      emitConnectivityRecovery();
      await new Promise((r) => setTimeout(r, 10));
    });
    assert.equal(
      loaderCalls,
      1,
      "transport reconnect while inactive must not trigger a background refetch",
    );

    // Reopening transitions active from false -> true, clears error, and fetches once.
    await act(async () => {
      isOpen = true;
      renderHost();
      await new Promise((r) => setTimeout(r, 10));
    });

    assert.equal(loaderCalls, 2, "reopening dismissed sheet must trigger exactly one fresh load");
    const sheetEl = dom.findAll(container, (el) => el.getAttribute("data-sheet-open") === "true");
    assert.equal(sheetEl.length, 1, "reopened sheet should render cleanly after recovery");
    assert.equal(sheetEl[0].textContent, "Loaded Sheet");
  });
});

test("retrying one failed sibling boundary preserves DOM node and local useState of already-loaded sibling", async () => {
  const { ChunkErrorBoundary, retryableLazy, i18n } = await getModules();
  await i18n.changeLanguage("en");

  let loaderCalls = 0;
  let shouldThrowForB = true;

  function StatefulCard({ id }) {
    if (id === "B" && shouldThrowForB) {
      throw new Error("Transient render error in sibling B");
    }
    const [selected, setSelected] = useState("initial");
    return React.createElement(
      "div",
      { "data-card": id },
      React.createElement("span", { "data-state": id }, selected),
      React.createElement(
        "button",
        {
          type: "button",
          "data-toggle": id,
          onClick: () => setSelected("candidate-2"),
        },
        `Select ${id}`,
      ),
    );
  }

  const SharedCard = retryableLazy(() => {
    loaderCalls += 1;
    return Promise.resolve({ default: StatefulCard });
  });

  await withDom(async ({ dom, container, root }) => {
    const renderSiblings = (tick) =>
      React.createElement(
        "div",
        { "data-tick": String(tick) },
        React.createElement(
          ChunkErrorBoundary,
          { variant: "compact", onRetry: SharedCard.reset },
          React.createElement(
            Suspense,
            { fallback: null },
            React.createElement(SharedCard, { id: "A" }),
          ),
        ),
        React.createElement(
          ChunkErrorBoundary,
          { variant: "compact", onRetry: SharedCard.reset },
          React.createElement(
            Suspense,
            { fallback: null },
            React.createElement(SharedCard, { id: "B" }),
          ),
        ),
      );

    await act(async () => {
      root.render(renderSiblings(0));
      await new Promise((r) => setTimeout(r, 10));
    });

    assert.equal(loaderCalls, 1, "shared lazy loader should be invoked once");

    // Sibling A is mounted; Sibling B is in error state.
    const cardABefore = dom.findAll(container, (el) => el.getAttribute("data-card") === "A")[0];
    assert.ok(cardABefore, "sibling A should be mounted");
    assert.equal(
      dom.findAll(container, (el) => el.getAttribute("role") === "alert").length,
      1,
      "sibling B should show error fallback",
    );

    // Mutate local useState in sibling A.
    const toggleA = dom.findAll(container, (el) => el.getAttribute("data-toggle") === "A")[0];
    await act(async () => {
      toggleA.click();
    });
    assert.equal(
      dom.findAll(container, (el) => el.getAttribute("data-state") === "A")[0].textContent,
      "candidate-2",
      "sibling A local state should update",
    );

    // Retry sibling B and also re-render parent to ensure sibling A keeps its identity.
    shouldThrowForB = false;
    const retryBtnB = dom.findAll(
      container,
      (el) => el.tagName === "BUTTON" && el.textContent.includes("Try again"),
    )[0];
    assert.ok(retryBtnB, "sibling B should render a Try again button");

    await act(async () => {
      retryBtnB.click();
      root.render(renderSiblings(1));
      await new Promise((r) => setTimeout(r, 10));
    });

    assert.equal(loaderCalls, 1, "reset() on an already-resolved lazy component must be a no-op");
    const cardAAfter = dom.findAll(container, (el) => el.getAttribute("data-card") === "A")[0];
    assert.strictEqual(
      cardAAfter,
      cardABefore,
      "sibling A DOM node must stay mounted without unmounting",
    );
    assert.equal(
      dom.findAll(container, (el) => el.getAttribute("data-state") === "A")[0].textContent,
      "candidate-2",
      "sibling A local useState must be preserved across sibling B retry",
    );
    assert.equal(
      dom.findAll(container, (el) => el.getAttribute("data-card") === "B").length,
      1,
      "sibling B should recover and render",
    );
  });
});

test("retryableLazy.reset() is a no-op while a chunk load is in flight", async () => {
  const { retryableLazy } = await getModules();

  let loaderCalls = 0;
  let resolveLoader;
  const DeferredLazy = retryableLazy(() => {
    loaderCalls += 1;
    return new Promise((resolve) => {
      resolveLoader = resolve;
    });
  });

  await withDom(async ({ dom, container, root }) => {
    await act(async () => {
      root.render(
        React.createElement(
          Suspense,
          { fallback: React.createElement("div", { "data-pending": "true" }, "Loading") },
          React.createElement(DeferredLazy),
        ),
      );
    });

    assert.equal(loaderCalls, 1);
    assert.equal(
      dom.findAll(container, (el) => el.getAttribute("data-pending") === "true").length,
      1,
    );

    // Calling reset() while pending must not discard the in-flight load.
    DeferredLazy.reset();

    await act(async () => {
      resolveLoader({
        default: () => React.createElement("div", { "data-done": "true" }, "Done"),
      });
      await new Promise((r) => setTimeout(r, 10));
    });

    assert.equal(loaderCalls, 1, "in-flight reset() must not trigger a duplicate loader call");
    assert.equal(
      dom.findAll(container, (el) => el.getAttribute("data-done") === "true").length,
      1,
    );
  });
});

test("ChunkErrorBoundary overlay renders portaled modal alertdialog, traps Tab, dismisses on Escape, restores focus, and exposes a single dismiss button", async () => {
  const { ChunkErrorBoundary, i18n } = await getModules();
  await i18n.changeLanguage("en");

  function AlwaysThrows() {
    throw new Error("Chunk 503");
  }

  await withDom(async ({ dom, container, root }) => {
    let open = false;
    let dismissCalls = 0;

    function Host({ showTrigger = true }) {
      return React.createElement(
        "main",
        { id: "main-content", tabIndex: -1 },
        showTrigger
          ? React.createElement(
              "button",
              { type: "button", id: "sheet-trigger", onClick: () => {} },
              "Open sheet",
            )
          : null,
        open
          ? React.createElement(
              ChunkErrorBoundary,
              {
                variant: "overlay",
                active: open,
                onDismiss: () => {
                  dismissCalls += 1;
                  open = false;
                  renderHost();
                },
              },
              React.createElement(AlwaysThrows),
            )
          : null,
      );
    }

    let currentShowTrigger = true;
    const renderHost = () => {
      root.render(React.createElement(Host, { showTrigger: currentShowTrigger }));
    };

    await act(async () => {
      renderHost();
    });

    const assertActive = (expected, msg) => {
      assert.equal(
        dom.doc.activeElement === expected,
        true,
        `${msg} (actual=${dom.doc.activeElement?.tagName ?? "null"}#${dom.doc.activeElement?.id ?? ""}, expected=${expected?.tagName ?? "null"}#${expected?.id ?? ""})`,
      );
    };

    const trigger = dom.doc.getElementById("sheet-trigger");
    assert.ok(trigger, "trigger button should exist");
    trigger.focus();
    assertActive(trigger, "trigger should be focused initially");
    assert.equal(container.inert, false);

    // Open overlay -> throws -> renders portaled modal alertdialog.
    await act(async () => {
      open = true;
      renderHost();
    });
    // Allow useModalDialog's requestAnimationFrame initial focus callback to run.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });

    // Must be portaled to document.body outside #root.
    assert.equal(
      dom.findAll(container, (el) => el.getAttribute("role") === "alertdialog").length,
      0,
      "overlay alertdialog must be portaled outside #root",
    );
    const dialogs = dom.findAll(dom.doc.body, (el) => el.getAttribute("role") === "alertdialog");
    assert.equal(dialogs.length, 1, "should render a single alertdialog in document.body");
    const dialog = dialogs[0];
    assert.equal(dialog.getAttribute("aria-modal"), "true");
    assert.equal(dialog.tabIndex, -1);

    const labelledBy = dialog.getAttribute("aria-labelledby");
    const describedBy = dialog.getAttribute("aria-describedby");
    assert.ok(labelledBy, "alertdialog must set aria-labelledby");
    assert.ok(describedBy, "alertdialog must set aria-describedby");
    const titleEl = dom.doc.getElementById(labelledBy);
    const descEl = dom.doc.getElementById(describedBy);
    assert.ok(titleEl && /Couldn't load this view/.test(titleEl.textContent));
    assert.ok(descEl && /Check your connection/.test(descEl.textContent));

    // #root must be inert and focus must move to the dialog panel.
    assert.equal(container.inert, true, "#root must be inert while overlay alertdialog is open");
    assertActive(dialog, "initial focus must move to the alertdialog panel");

    // Exactly one dismiss button with accessible name "Close" (no duplicate icon close button).
    const dismissButtons = dom.findAll(
      dialog,
      (el) =>
        el.tagName === "BUTTON" &&
        (el.textContent.trim() === "Close" || el.getAttribute("aria-label") === "Close"),
    );
    assert.equal(
      dismissButtons.length,
      1,
      "overlay alertdialog must expose exactly one Close button",
    );
    const retryBtn = dom.findAll(
      dialog,
      (el) => el.tagName === "BUTTON" && el.textContent.trim() === "Try again",
    )[0];
    const closeBtn = dismissButtons[0];
    assert.ok(retryBtn, "Retry button should be present");

    // Shift+Tab from dialog panel wraps to last focusable control (Close).
    let ev = dom.dispatchKeyDown("Tab", { shiftKey: true });
    assert.equal(ev.defaultPrevented, true, "Shift+Tab from panel should be trapped");
    assertActive(closeBtn, "Shift+Tab from panel should wrap to Close");

    // Tab from last focusable control (Close) wraps to first focusable control (Retry).
    ev = dom.dispatchKeyDown("Tab", { shiftKey: false });
    assert.equal(ev.defaultPrevented, true, "Tab from last button should wrap to first button");
    assertActive(retryBtn, "Tab from Close should wrap to Retry");

    // Shift+Tab from first focusable control (Retry) wraps to last focusable control (Close).
    ev = dom.dispatchKeyDown("Tab", { shiftKey: true });
    assert.equal(ev.defaultPrevented, true, "Shift+Tab from first button should wrap to last");
    assertActive(closeBtn, "Shift+Tab from Retry should wrap to Close");

    // Pressing Escape dismisses overlay, clears #root.inert, and restores focus to trigger.
    await act(async () => {
      dom.dispatchKeyDown("Escape");
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });

    assert.equal(dismissCalls, 1, "Escape must call onDismiss");
    assert.equal(
      dom.findAll(dom.doc.body, (el) => el.getAttribute("role") === "alertdialog").length,
      0,
    );
    assert.equal(container.inert, false, "#root inert must clear after Escape dismissal");
    assertActive(trigger, "focus must restore to prior triggering element after dismissal");

    // Tapping the dimmed backdrop dismisses too; tapping inside the card does not.
    await act(async () => {
      open = true;
      renderHost();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
    const reopened = dom.findAll(dom.doc.body, (el) => el.getAttribute("role") === "alertdialog")[0];
    const backdrop = dom.findAll(
      reopened.parentNode,
      (el) => el.getAttribute("aria-hidden") === "true" && /\bbg-black\/55\b/.test(el.className),
    )[0];
    assert.ok(backdrop, "overlay must dim the inert page behind it");
    assert.match(backdrop.className, /\babsolute inset-0\b/);
    await act(async () => {
      reopened.click();
    });
    assert.equal(dismissCalls, 1, "a tap inside the card must not dismiss it");
    assert.equal(container.inert, true);
    await act(async () => {
      backdrop.click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
    assert.equal(dismissCalls, 2, "a backdrop tap must call onDismiss");
    assert.equal(container.inert, false, "#root must be usable again after a backdrop tap");
    assertActive(trigger, "focus must return to the trigger after a backdrop tap");

    // Reopen, remove the trigger before closing -> focus must fall back to #main-content.
    await act(async () => {
      open = true;
      renderHost();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
    assert.equal(container.inert, true);
    assertActive(
      dom.findAll(dom.doc.body, (el) => el.getAttribute("role") === "alertdialog")[0],
      "reopened overlay should focus dialog panel",
    );

    currentShowTrigger = false;
    await act(async () => {
      dom.dispatchKeyDown("Escape");
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
    assert.equal(container.inert, false);
    assertActive(
      dom.doc.getElementById("main-content"),
      "focus must fall back to #main-content when prior trigger is disconnected",
    );
  });
});

test("ChunkErrorBoundary overlay without onDismiss treats Escape as a no-op while keeping Retry focusable", async () => {
  const { ChunkErrorBoundary, i18n } = await getModules();
  await i18n.changeLanguage("en");

  function AlwaysThrows() {
    throw new Error("Offline");
  }

  await withDom(async ({ dom, container, root }) => {
    const assertActive = (expected, msg) => {
      assert.equal(
        dom.doc.activeElement === expected,
        true,
        `${msg} (actual=${dom.doc.activeElement?.tagName ?? "null"}#${dom.doc.activeElement?.id ?? ""}, expected=${expected?.tagName ?? "null"}#${expected?.id ?? ""})`,
      );
    };

    await act(async () => {
      root.render(
        React.createElement(
          ChunkErrorBoundary,
          { variant: "overlay" },
          React.createElement(AlwaysThrows),
        ),
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });

    const dialog = dom.findAll(dom.doc.body, (el) => el.getAttribute("role") === "alertdialog")[0];
    assert.ok(dialog, "overlay alertdialog should render without onDismiss");
    assert.equal(container.inert, true);
    assertActive(dialog, "overlay alertdialog without onDismiss should focus dialog panel");

    const buttons = dom.findAll(dialog, (el) => el.tagName === "BUTTON");
    assert.equal(buttons.length, 1, "only Retry button should render when onDismiss is omitted");
    const retryBtn = buttons[0];
    assert.equal(retryBtn.textContent.trim(), "Try again");

    // Pressing Escape is a no-op and keeps the dialog mounted.
    await act(async () => {
      dom.dispatchKeyDown("Escape");
    });
    assert.equal(
      dom.findAll(dom.doc.body, (el) => el.getAttribute("role") === "alertdialog").length,
      1,
      "Escape must be a no-op when onDismiss is omitted",
    );

    // So is tapping the backdrop, which still dims the inert page.
    const backdrop = dom.findAll(
      dialog.parentNode,
      (el) => el.getAttribute("aria-hidden") === "true" && /\bbg-black\/55\b/.test(el.className),
    )[0];
    assert.ok(backdrop, "backdrop must render without onDismiss");
    await act(async () => {
      backdrop.click();
    });
    assert.equal(
      dom.findAll(dom.doc.body, (el) => el.getAttribute("role") === "alertdialog").length,
      1,
      "a backdrop tap must be a no-op when onDismiss is omitted",
    );

    // Retry button remains focusable and trapped via Tab / Shift+Tab.
    dom.dispatchKeyDown("Tab", { shiftKey: true });
    assertActive(retryBtn, "Shift+Tab should focus Retry button");
    dom.dispatchKeyDown("Tab", { shiftKey: false });
    assertActive(retryBtn, "Tab should keep focus on Retry button");
  });
});

test("ChunkErrorBoundary card and compact variants keep Retry button outside role=alert", async () => {
  const { ChunkErrorBoundary, i18n } = await getModules();
  await i18n.changeLanguage("en");

  function AlwaysThrows() {
    throw new Error("Chunk failed");
  }

  for (const variant of ["card", "compact"]) {
    await withDom(async ({ dom, container, root }) => {
      await act(async () => {
        root.render(
          React.createElement(
            ChunkErrorBoundary,
            { variant },
            React.createElement(AlwaysThrows),
          ),
        );
      });

      const alerts = dom.findAll(container, (el) => el.getAttribute("role") === "alert");
      assert.equal(alerts.length, 1, `variant=${variant} should render a single role=alert region`);
      assert.equal(
        dom.findAll(alerts[0], (el) => el.tagName === "BUTTON").length,
        0,
        `variant=${variant} must keep Retry button outside role=alert`,
      );
      const retryButtons = dom.findAll(
        container,
        (el) => el.tagName === "BUTTON" && el.textContent.includes("Try again"),
      );
      assert.equal(retryButtons.length, 1, `variant=${variant} should still render Retry button`);
    });
  }
});

test("ErrorBoundary focuses fallback heading on error and keeps recovery buttons outside role=alert", async () => {
  const { ErrorBoundary, i18n } = await getModules();
  await i18n.changeLanguage("en");

  // 1. Initial mount crash
  function BrokenOnMount() {
    throw new Error("Initial crash");
  }

  await withDom(async ({ dom, container, root }) => {
    await act(async () => {
      root.render(React.createElement(ErrorBoundary, null, React.createElement(BrokenOnMount)));
    });

    const heading = dom.findAll(container, (el) => el.tagName === "H2")[0];
    assert.ok(heading, "ErrorBoundary fallback heading should render");
    assert.equal(heading.tabIndex, -1, "ErrorBoundary fallback heading must have tabIndex=-1");
    assert.equal(
      dom.doc.activeElement === heading,
      true,
      "ErrorBoundary must move focus to fallback heading on initial mount crash",
    );

    const alerts = dom.findAll(container, (el) => el.getAttribute("role") === "alert");
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].contains(heading), true, "role=alert must wrap the status heading/text");
    assert.equal(
      dom.findAll(alerts[0], (el) => el.tagName === "BUTTON").length,
      0,
      "recovery buttons must not sit inside role=alert",
    );
    const buttons = dom.findAll(container, (el) => el.tagName === "BUTTON");
    assert.equal(buttons.length, 2, "ErrorBoundary must render both recovery buttons outside alert");
  });

  // 2. Post-mount crash (healthy -> errored transition)
  let crashNow = false;
  function ToggleCrash() {
    if (crashNow) throw new Error("Post-mount crash");
    return React.createElement("button", { type: "button", id: "healthy-btn" }, "Healthy");
  }

  await withDom(async ({ dom, container, root }) => {
    await act(async () => {
      root.render(React.createElement(ErrorBoundary, null, React.createElement(ToggleCrash)));
    });
    const healthyBtn = dom.doc.getElementById("healthy-btn");
    healthyBtn.focus();
    assert.equal(dom.doc.activeElement === healthyBtn, true);

    crashNow = true;
    await act(async () => {
      root.render(
        React.createElement(ErrorBoundary, { resetKey: "same" }, React.createElement(ToggleCrash)),
      );
    });

    const heading = dom.findAll(container, (el) => el.tagName === "H2")[0];
    assert.ok(heading);
    assert.equal(
      dom.doc.activeElement === heading,
      true,
      "ErrorBoundary must move focus to fallback heading on post-mount crash",
    );
  });
});

test("isChunkLoadError identifies dynamic-import failures and rejects ordinary TypeErrors", async () => {
  await withDom(async () => {});
  const { isChunkLoadError, attemptChunkRecoveryReload } = await viteServer.ssrLoadModule("/src/utils/chunkRecovery.ts");
  assert.equal(isChunkLoadError(new Error("Failed to fetch dynamically imported module: https://example/assets/StreamsTab-123.js")), true);
  assert.equal(isChunkLoadError(new Error("Importing a module script failed.")), true);
  assert.equal(isChunkLoadError(new Error("error loading dynamically imported module")), true);
  assert.equal(isChunkLoadError(new Error("Loading chunk 42 failed.")), true);
  assert.equal(isChunkLoadError(new Error("Unable to preload CSS for /hub/assets/StreamsTab.css")), true);
  const named = new Error("boom");
  named.name = "ChunkLoadError";
  assert.equal(isChunkLoadError(named), true);
  assert.equal(isChunkLoadError(new TypeError("Cannot read properties of undefined (reading 'map')")), false);
  assert.equal(isChunkLoadError(null), false);
  // In non-HTTP test environments, attemptChunkRecoveryReload is a safe no-op returning false.
  assert.equal(attemptChunkRecoveryReload(false), false);
});
