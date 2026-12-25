import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, useNavigate } from "react-router-dom";
import { createServer } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(__dirname, "../src");

function readSrc(relPath) {
  return fs.readFileSync(path.join(SRC, relPath), "utf8");
}

const server = await createServer({
  server: { middlewareMode: true, hmr: false, ws: false },
  appType: "custom",
  optimizeDeps: { noDiscovery: true },
});

test.after(async () => {
  await server.close();
});

/**
 * Minimal React 18 stub DOM supporting document.title, focus({ preventScroll }),
 * #root.inert, [role="dialog"] querySelector, and requestAnimationFrame flushing.
 */
function createStubDom() {
  let activeElement = null;
  let documentTitle = "MorpiceHub";
  const rafQueue = new Map();
  let nextRafId = 1;
  const focusLog = [];
  const docListeners = new Map();
  const winListeners = new Map();
  const elementsById = new Map();

  class StubNode {
    constructor(tag = "div") {
      this.tagName = tag.toUpperCase();
      this.nodeName = this.tagName;
      this.nodeType = 1;
      this.children = [];
      this.childNodes = this.children;
      this.parentNode = null;
      this.parentElement = null;
      this.isConnected = false;
      this.disabled = false;
      this.inert = false;
      this.style = {};
      this.attributes = new Map();
      this.listeners = new Map();
      this.className = "";
    }
    _setConnected(connected) {
      this.isConnected = connected;
      for (const child of this.children) {
        if (child instanceof StubNode) child._setConnected(connected);
      }
    }
    appendChild(child) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      child.parentElement = this;
      this.children.push(child);
      if (child instanceof StubNode) child._setConnected(this.isConnected);
      return child;
    }
    insertBefore(child, ref) {
      if (child.parentNode) child.parentNode.removeChild(child);
      const idx = ref ? this.children.indexOf(ref) : -1;
      child.parentNode = this;
      child.parentElement = this;
      if (idx === -1) this.children.push(child);
      else this.children.splice(idx, 0, child);
      if (child instanceof StubNode) child._setConnected(this.isConnected);
      return child;
    }
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx !== -1) this.children.splice(idx, 1);
      child.parentNode = null;
      child.parentElement = null;
      if (child instanceof StubNode) {
        child._setConnected(false);
        if (activeElement && child.contains(activeElement)) {
          activeElement = body;
        }
      }
      return child;
    }
    get firstChild() {
      return this.children[0] ?? null;
    }
    get nextSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.children.indexOf(this);
      return idx >= 0 ? (this.parentNode.children[idx + 1] ?? null) : null;
    }
    contains(target) {
      if (!target) return false;
      if (target === this) return true;
      return this.children.some((c) => c.contains?.(target));
    }
    setAttribute(name, value) {
      this.attributes.set(name, String(value));
      if (name === "class") this.className = String(value);
      if (name === "id") {
        this.id = String(value);
        elementsById.set(this.id, this);
      }
      if (name === "tabindex") this.tabIndex = Number(value);
    }
    removeAttribute(name) {
      if (name === "id" && this.id) elementsById.delete(this.id);
      this.attributes.delete(name);
    }
    getAttribute(name) {
      return this.attributes.get(name) ?? null;
    }
    focus(options) {
      activeElement = this;
      focusLog.push({ target: this, options: options ?? null });
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) {
      this.listeners.get(type)?.delete(fn);
    }
    get textContent() {
      return this.children
        .map((c) => (c.nodeType === 3 ? c.nodeValue : c.textContent ?? ""))
        .join("");
    }
    set textContent(val) {
      this.children.length = 0;
      if (val) this.children.push({ nodeType: 3, nodeValue: String(val), parentNode: this });
    }
  }

  function findFirst(node, predicate) {
    for (const child of node.children) {
      if (child instanceof StubNode) {
        if (predicate(child)) return child;
        const found = findFirst(child, predicate);
        if (found) return found;
      }
    }
    return null;
  }

  const body = new StubNode("body");
  body.isConnected = true;

  const rootEl = new StubNode("div");
  rootEl.setAttribute("id", "root");
  body.appendChild(rootEl);

  const mainEl = new StubNode("main");
  mainEl.setAttribute("id", "main-content");
  mainEl.tabIndex = -1;
  rootEl.appendChild(mainEl);

  activeElement = body;

  const stubWindow = {
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      winListeners.get(type)?.delete(fn);
    },
    requestAnimationFrame(cb) {
      const id = nextRafId++;
      rafQueue.set(id, cb);
      return id;
    },
    cancelAnimationFrame(id) {
      rafQueue.delete(id);
    },
    setTimeout,
    clearTimeout,
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    HTMLElement: StubNode,
    HTMLIFrameElement: class extends StubNode {},
    Node: StubNode,
  };

  const stubDocument = {
    nodeType: 9,
    body,
    documentElement: new StubNode("html"),
    defaultView: stubWindow,
    visibilityState: "visible",
    get title() {
      return documentTitle;
    },
    set title(val) {
      documentTitle = String(val);
    },
    createElement(tag) {
      const node = new StubNode(tag);
      node.ownerDocument = stubDocument;
      return node;
    },
    createElementNS(_ns, tag) {
      const node = new StubNode(tag);
      node.ownerDocument = stubDocument;
      return node;
    },
    createTextNode(text) {
      return { nodeType: 3, nodeValue: String(text), parentNode: null, ownerDocument: stubDocument };
    },
    getElementById(id) {
      return elementsById.get(id) ?? null;
    },
    querySelector(selector) {
      if (selector.includes('[role="dialog"]')) {
        return findFirst(
          body,
          (n) =>
            n.getAttribute("role") === "dialog" ||
            n.getAttribute("role") === "alertdialog" ||
            n.getAttribute("aria-modal") === "true",
        );
      }
      if (selector.includes('data-live-announcer="polite"')) {
        return findFirst(body, (n) => n.getAttribute("data-live-announcer") === "polite");
      }
      return null;
    },
    get activeElement() {
      return activeElement;
    },
    set activeElement(val) {
      activeElement = val;
    },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn);
    },
  };

  rootEl.ownerDocument = stubDocument;
  mainEl.ownerDocument = stubDocument;
  body.ownerDocument = stubDocument;

  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    HTMLIFrameElement: globalThis.HTMLIFrameElement,
    Node: globalThis.Node,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  };

  globalThis.window = stubWindow;
  globalThis.document = stubDocument;
  globalThis.HTMLElement = StubNode;
  globalThis.HTMLIFrameElement = stubWindow.HTMLIFrameElement;
  globalThis.Node = StubNode;
  globalThis.requestAnimationFrame = stubWindow.requestAnimationFrame;
  globalThis.cancelAnimationFrame = stubWindow.cancelAnimationFrame;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;

  return {
    body,
    rootEl,
    mainEl,
    document: stubDocument,
    focusLog,
    flushRaf() {
      const entries = [...rafQueue.entries()];
      rafQueue.clear();
      for (const [, cb] of entries) cb(16);
    },
    restore() {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete globalThis[k];
        else globalThis[k] = v;
      }
    },
  };
}

async function flushTimers() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
}

const i18nMod = await server.ssrLoadModule("/src/i18n.ts");
const i18n = i18nMod.default;
const routeA11yMod = await server.ssrLoadModule("/src/hooks/useRouteAccessibility.ts");
const liveAnnouncerMod = await server.ssrLoadModule("/src/components/LiveAnnouncer.tsx");

const {
  ROUTE_METADATA,
  resolveRouteMetadata,
  formatRouteDocumentTitle,
  useRouteAccessibility,
} = routeA11yMod;
const { LiveAnnouncerProvider } = liveAnnouncerMod;

test("App.tsx mounts useRouteAccessibility and Layout.tsx preserves scroll-top reset", () => {
  const appSrc = readSrc("App.tsx");
  assert.match(
    appSrc,
    /import\s*\{[^}]*useRouteAccessibility[^}]*\}\s*from\s*"\.\/hooks\/useRouteAccessibility"/,
    "App.tsx must import useRouteAccessibility",
  );
  assert.match(
    appSrc,
    /useRouteAccessibility\(\{[\s\S]*?authenticated:\s*Boolean\(user\)[\s\S]*?\}\)/,
    "App.tsx must mount useRouteAccessibility above signed-out and signed-in routes",
  );

  const layoutSrc = readSrc("components/Layout.tsx");
  assert.match(
    layoutSrc,
    /mainRef\.current\?\.scrollTo\(\{\s*top:\s*0\s*\}\)/,
    "Layout.tsx must preserve scroll-top reset on route changes",
  );
});

test("resolveRouteMetadata maps every signed-in, signed-out, and fallback route cleanly", () => {
  assert.equal(resolveRouteMetadata("/", { authenticated: true }).key, "chat");
  assert.equal(resolveRouteMetadata("/requests", { authenticated: true }).key, "requests");
  assert.equal(resolveRouteMetadata("/subtitles", { authenticated: true }).key, "subtitles");
  assert.equal(resolveRouteMetadata("/account", { authenticated: true }).key, "account");
  assert.equal(resolveRouteMetadata("/guides", { authenticated: true }).key, "guides");
  assert.equal(resolveRouteMetadata("/guides/plex-setup", { authenticated: true }).key, "guideDetail");
  assert.equal(resolveRouteMetadata("/admin", { authenticated: true, isAdmin: true }).key, "admin");
  assert.equal(resolveRouteMetadata("/admin", { authenticated: true, isAdmin: false }).key, "chat");
  assert.equal(resolveRouteMetadata("/status", { authenticated: true, isAdmin: true }).key, "admin");
  assert.equal(resolveRouteMetadata("/login", { authenticated: false }).key, "login");
  assert.equal(resolveRouteMetadata("/", { authenticated: false }).key, "login");
  assert.equal(resolveRouteMetadata("/guides", { authenticated: false }).key, "guides");
  assert.equal(resolveRouteMetadata("/guides/tv-quality", { authenticated: false }).key, "guideDetail");
  assert.equal(resolveRouteMetadata("/unknown-path", { authenticated: true }).key, "fallback");

  // Every route has distinct localized titles in both el and en
  const nonFallbackKeys = Object.keys(ROUTE_METADATA).filter((k) => k !== "fallback");
  for (const lng of ["el", "en"]) {
    const t = i18n.getFixedT(lng);
    const seen = new Set();
    for (const key of nonFallbackKeys) {
      const title = formatRouteDocumentTitle(ROUTE_METADATA[key], t);
      assert.ok(title.includes("MorpiceHub"), `Expected ${lng} title for ${key} to include MorpiceHub, got "${title}"`);
      assert.ok(!seen.has(title), `Duplicate ${lng} document.title "${title}" for route ${key}`);
      seen.add(title);
    }
    assert.equal(formatRouteDocumentTitle(ROUTE_METADATA.fallback, t), "MorpiceHub");
  }
});

test("useRouteAccessibility updates document.title on initial load, route navigation, and language switch without stealing focus on initial load or language change", async () => {
  const dom = createStubDom();
  const container = dom.document.createElement("div");
  dom.rootEl.appendChild(container);
  let root = null;
  let navigateFn = null;

  try {
    await i18n.changeLanguage("en");

    function Harness({ authenticated = true, isAdmin = true, loading = false }) {
      useRouteAccessibility({ authenticated, isAdmin, loading });
      navigateFn = useNavigate();
      return React.createElement("div", null, "content");
    }

    root = createRoot(container);
    await act(async () => {
      root.render(
        React.createElement(
          LiveAnnouncerProvider,
          null,
          React.createElement(
            MemoryRouter,
            { initialEntries: ["/requests"] },
            React.createElement(Harness, { authenticated: true, isAdmin: true, loading: false }),
          ),
        ),
      );
    });

    // 1. Initial load sets localized document.title, skips announcement and focus handoff
    assert.equal(dom.document.title, "Requests — MorpiceHub");
    dom.flushRaf();
    await flushTimers();
    assert.equal(dom.focusLog.length, 0, "Initial deep link must not steal focus");
    const politeRegion = dom.document.querySelector('[data-live-announcer="polite"]');
    assert.ok(politeRegion, "LiveAnnouncer polite region must be mounted");
    assert.equal(politeRegion.textContent, "", "Initial load must not emit a route announcement");

    // 2. Language switch updates document.title immediately, keeps focus on control, no announcement
    const langControl = dom.document.createElement("button");
    dom.mainEl.appendChild(langControl);
    langControl.focus();
    dom.focusLog.length = 0;

    await act(async () => {
      await i18n.changeLanguage("el");
    });
    dom.flushRaf();
    await flushTimers();

    assert.equal(dom.document.title, "Αιτήματα — MorpiceHub");
    assert.equal(dom.document.activeElement, langControl, "Language switch must keep focus on the language control");
    assert.equal(dom.focusLog.length, 0, "Language switch must not move focus");
    assert.equal(politeRegion.textContent, "", "Language switch must not fire a route announcement");

    // 3. Same-route query change does not fire announcement or move focus
    await act(async () => {
      navigateFn("/requests?q=dune");
    });
    dom.flushRaf();
    await flushTimers();
    assert.equal(dom.document.activeElement, langControl, "Query-only change must not move focus");
    assert.equal(dom.focusLog.length, 0, "Query-only change must not schedule focus");
    assert.equal(politeRegion.textContent, "", "Query-only change must not announce");

    // 4. Client-side navigation updates title, announces politely, and focuses #main-content with preventScroll
    await act(async () => {
      await i18n.changeLanguage("en");
    });
    await act(async () => {
      navigateFn("/subtitles");
    });
    assert.equal(dom.document.title, "Subtitles — MorpiceHub");
    assert.equal(dom.focusLog.length, 0, "Focus should wait for requestAnimationFrame");
    dom.flushRaf();
    await flushTimers();

    assert.equal(dom.document.activeElement, dom.mainEl, "Route transition must focus #main-content");
    assert.equal(dom.focusLog.length, 1);
    assert.deepEqual(dom.focusLog[0].options, { preventScroll: true });
    assert.equal(politeRegion.textContent, "Navigated to Subtitles");
  } finally {
    if (root) {
      await act(async () => {
        root.unmount();
      });
    }
    dom.restore();
  }
});

test("useRouteAccessibility handles signed-out navigation and skips focus handoff when a modal dialog is open", async () => {
  const dom = createStubDom();
  const container = dom.document.createElement("div");
  dom.rootEl.appendChild(container);
  let root = null;
  let navigateFn = null;

  try {
    await i18n.changeLanguage("en");

    function SignedOutHarness() {
      useRouteAccessibility({ authenticated: false, isAdmin: false, loading: false });
      navigateFn = useNavigate();
      return React.createElement("div", null, "signed-out");
    }

    root = createRoot(container);
    await act(async () => {
      root.render(
        React.createElement(
          LiveAnnouncerProvider,
          null,
          React.createElement(
            MemoryRouter,
            { initialEntries: ["/login"] },
            React.createElement(SignedOutHarness),
          ),
        ),
      );
    });

    assert.equal(dom.document.title, "Sign in — MorpiceHub");

    // Navigate from /login -> /guides (signed-out guest help link)
    await act(async () => {
      navigateFn("/guides");
    });
    dom.flushRaf();
    await flushTimers();

    const politeRegion = dom.document.querySelector('[data-live-announcer="polite"]');
    assert.equal(dom.document.title, "Help — MorpiceHub");
    assert.equal(politeRegion.textContent, "Navigated to Help");
    assert.equal(dom.document.activeElement, dom.mainEl);
    assert.deepEqual(dom.focusLog[0].options, { preventScroll: true });

    // Open a modal dialog (#root inert + dialog element) and navigate -> focus must NOT be stolen
    dom.focusLog.length = 0;
    const dialog = dom.document.createElement("div");
    dialog.setAttribute("role", "dialog");
    const dialogBtn = dom.document.createElement("button");
    dialog.appendChild(dialogBtn);
    dom.body.appendChild(dialog);
    dom.rootEl.inert = true;
    dialogBtn.focus();
    dom.focusLog.length = 0;

    await act(async () => {
      navigateFn("/guides/plex-setup");
    });
    dom.flushRaf();
    await flushTimers();

    assert.equal(dom.document.title, "Help guide — MorpiceHub");
    assert.equal(politeRegion.textContent, "Navigated to Help guide");
    assert.equal(dom.document.activeElement, dialogBtn, "Open modal dialog must keep focus");
    assert.equal(dom.focusLog.length, 0, "Focus handoff must be skipped when a modal dialog is open");
  } finally {
    if (root) {
      await act(async () => {
        root.unmount();
      });
    }
    dom.restore();
  }
});
