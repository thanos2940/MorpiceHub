import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import React, { useRef, useState } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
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
 * Minimal React 18 stub DOM supporting focus({ preventScroll }), isConnected,
 * sibling traversal, and requestAnimationFrame flushing without jsdom.
 */
function createStubDom() {
  let activeElement = null;
  const rafQueue = new Map();
  let nextRafId = 1;
  const focusLog = [];
  const docListeners = new Map();
  const winListeners = new Map();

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
    get nextElementSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.children.indexOf(this);
      for (let i = idx + 1; i < this.parentNode.children.length; i++) {
        if (this.parentNode.children[i]?.nodeType === 1) {
          return this.parentNode.children[i];
        }
      }
      return null;
    }
    get previousElementSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.children.indexOf(this);
      for (let i = idx - 1; i >= 0; i--) {
        if (this.parentNode.children[i]?.nodeType === 1) return this.parentNode.children[i];
      }
      return null;
    }
    closest(tag) {
      for (let node = this; node; node = node.parentNode) {
        if (node.tagName === tag.toUpperCase()) return node;
      }
      return null;
    }
    contains(target) {
      if (!target) return false;
      if (target === this) return true;
      return this.children.some((c) => c.contains?.(target));
    }
    setAttribute(name, value) {
      this.attributes.set(name, String(value));
      if (name === "class") this.className = String(value);
      if (name === "id") this.id = String(value);
      if (name === "disabled") this.disabled = true;
      if (name === "tabindex") this.tabIndex = Number(value);
    }
    removeAttribute(name) {
      this.attributes.delete(name);
      if (name === "disabled") this.disabled = false;
    }
    getAttribute(name) {
      return this.attributes.get(name) ?? null;
    }
    matches(selector) {
      if (this.tagName === "BUTTON" && !this.disabled && selector.includes("button:not([disabled])")) {
        return true;
      }
      if (this.tagName === "INPUT" && !this.disabled && selector.includes("input:not([disabled])")) {
        return true;
      }
      if (this.tagName === "A" && this.attributes.has("href") && selector.includes("a[href]")) {
        return true;
      }
      return false;
    }
    querySelectorAll(selector) {
      const results = [];
      const walk = (node) => {
        for (const child of node.children) {
          if (child instanceof StubNode) {
            if (child.matches(selector)) results.push(child);
            walk(child);
          }
        }
      };
      walk(this);
      return results;
    }
    getClientRects() {
      return [{ width: 44, height: 44 }];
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

  const body = new StubNode("body");
  body.isConnected = true;

  const mainEl = new StubNode("main");
  mainEl.id = "main-content";
  mainEl.tabIndex = -1;
  body.appendChild(mainEl);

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
      if (id === "main-content") return mainEl;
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
  body.ownerDocument = stubDocument;
  mainEl.ownerDocument = stubDocument;
  stubWindow.document = stubDocument;

  function flushRaf() {
    const entries = [...rafQueue.entries()];
    rafQueue.clear();
    for (const [, cb] of entries) {
      cb(performance.now());
    }
  }

  return {
    StubNode,
    body,
    mainEl,
    stubWindow,
    stubDocument,
    focusLog,
    flushRaf,
    pendingRafCount: () => rafQueue.size,
  };
}

async function withStubDom(fn) {
  const dom = createStubDom();
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    HTMLIFrameElement: globalThis.HTMLIFrameElement,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  };

  globalThis.window = dom.stubWindow;
  globalThis.document = dom.stubDocument;
  globalThis.HTMLElement = dom.StubNode;
  globalThis.HTMLIFrameElement = dom.stubWindow.HTMLIFrameElement;
  globalThis.requestAnimationFrame = dom.stubWindow.requestAnimationFrame;
  globalThis.cancelAnimationFrame = dom.stubWindow.cancelAnimationFrame;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;

  try {
    return await fn(dom);
  } finally {
    globalThis.window = prev.window;
    globalThis.document = prev.document;
    globalThis.HTMLElement = prev.HTMLElement;
    globalThis.HTMLIFrameElement = prev.HTMLIFrameElement;
    globalThis.requestAnimationFrame = prev.requestAnimationFrame;
    globalThis.cancelAnimationFrame = prev.cancelAnimationFrame;
    globalThis.IS_REACT_ACT_ENVIRONMENT = prev.IS_REACT_ACT_ENVIRONMENT;
  }
}

test("useTransitionFocus moves focus via rAF with preventScroll and falls back to #main-content", async () => {
  const { useTransitionFocus } = await server.ssrLoadModule("./src/hooks/useTransitionFocus.ts");
  await withStubDom(async (dom) => {

    let apiRef = null;
    function Harness() {
      const [view, setView] = useState("list");
      const [showPrimary, setShowPrimary] = useState(true);
      const backRef = useRef(null);
      const listBtnRef = useRef(null);
      const { captureTrigger, scheduleFocus } = useTransitionFocus();

      apiRef = {
        openDetail: () => {
          captureTrigger();
          setView("detail");
          scheduleFocus(backRef);
        },
        closeDetail: () => {
          captureTrigger();
          setView("list");
          scheduleFocus(listBtnRef);
        },
        closeWithoutTarget: () => {
          captureTrigger();
          setShowPrimary(false);
          setView("empty");
          scheduleFocus(listBtnRef);
        },
        backgroundUpdate: () => {
          setView("detail");
          scheduleFocus(backRef);
        },
        getBack: () => backRef.current,
        getListBtn: () => listBtnRef.current,
      };

      if (view === "detail") {
        return React.createElement("button", { key: "detail", ref: backRef, type: "button" }, "Back");
      }
      if (view === "list" && showPrimary) {
        return React.createElement("button", { key: "list", ref: listBtnRef, type: "button" }, "Open");
      }
      return React.createElement("div", { key: "empty" }, "Empty");
    }

    const container = dom.stubDocument.createElement("div");
    dom.mainEl.appendChild(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(React.createElement(Harness));
      });

      // 1. User-initiated open moves focus to Back button with preventScroll: true
      const listBtn = apiRef.getListBtn();
      listBtn.focus();
      dom.focusLog.length = 0;

      await act(async () => {
        apiRef.openDetail();
      });
      assert.equal(dom.stubDocument.activeElement, dom.body, "unmounting trigger drops focus to body before rAF");

      dom.flushRaf();
      assert.equal(dom.stubDocument.activeElement, apiRef.getBack());
      assert.deepEqual(dom.focusLog.at(-1)?.options, { preventScroll: true });

      // 2. User-initiated close returns focus to remounted list button
      await act(async () => {
        apiRef.closeDetail();
      });
      dom.flushRaf();
      assert.equal(dom.stubDocument.activeElement, apiRef.getListBtn());

      // 3. Disconnected / missing target falls back to #main-content with preventScroll: true
      dom.focusLog.length = 0;
      await act(async () => {
        apiRef.closeWithoutTarget();
      });
      dom.flushRaf();
      assert.equal(dom.stubDocument.activeElement, dom.mainEl);
      assert.deepEqual(dom.focusLog.at(-1)?.options, { preventScroll: true });

      // 4. Non-user-initiated update does NOT steal focus
      dom.stubDocument.activeElement = dom.body;
      await act(async () => {
        apiRef.backgroundUpdate();
      });
      dom.flushRaf();
      assert.equal(dom.stubDocument.activeElement, dom.body);
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });
});

test("useTransitionFocus does not steal focus when user moved focus to an unrelated control during async transition", async () => {
  const { useTransitionFocus } = await server.ssrLoadModule("./src/hooks/useTransitionFocus.ts");
  await withStubDom(async (dom) => {

    const unrelated = dom.stubDocument.createElement("input");
    dom.mainEl.appendChild(unrelated);

    let apiRef = null;
    function Harness() {
      const targetRef = useRef(null);
      const triggerRef = useRef(null);
      const { captureTrigger, scheduleFocus } = useTransitionFocus();
      apiRef = {
        triggerFocus: () => triggerRef.current.focus(),
        startAsync: () => captureTrigger(),
        finishAsync: () => scheduleFocus(targetRef),
        getTarget: () => targetRef.current,
      };
      return React.createElement(
        "div",
        null,
        React.createElement("button", { ref: triggerRef, type: "button" }, "Load"),
        React.createElement("div", { ref: targetRef, tabIndex: -1 }, "Log"),
      );
    }

    const container = dom.stubDocument.createElement("div");
    dom.mainEl.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(React.createElement(Harness));
    });

    apiRef.triggerFocus();
    apiRef.startAsync();
    // User explicitly tabs to an unrelated input while async work is in flight
    unrelated.focus();
    apiRef.finishAsync();
    dom.flushRaf();

    assert.equal(dom.stubDocument.activeElement, unrelated);

    await act(async () => {
      root.unmount();
    });
  });
});

test("useTransitionFocus supports allowFocusLost for async phase exits and cancels pending rAF on unmount", async () => {
  const { useTransitionFocus } = await server.ssrLoadModule("./src/hooks/useTransitionFocus.ts");
  await withStubDom(async (dom) => {
    const otherLink = dom.stubDocument.createElement("a");
    otherLink.setAttribute("href", "/guides");
    dom.mainEl.appendChild(otherLink);

    let apiRef = null;
    function Harness() {
      const signInRef = useRef(null);
      const { scheduleFocus } = useTransitionFocus();
      apiRef = {
        exitWaiting: () => scheduleFocus(signInRef, { allowFocusLost: true }),
        getSignIn: () => signInRef.current,
      };
      return React.createElement("button", { ref: signInRef, type: "button" }, "Sign in");
    }

    const container = dom.stubDocument.createElement("div");
    dom.mainEl.appendChild(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(React.createElement(Harness));
      });

      // When activeElement dropped to body (e.g. Cancel button unmounted), allowFocusLost recovers focus
      dom.stubDocument.activeElement = dom.body;
      apiRef.exitWaiting();
      dom.flushRaf();
      assert.equal(dom.stubDocument.activeElement, apiRef.getSignIn());

      // When user focused another control (e.g. Guest guides link), allowFocusLost does NOT steal focus
      otherLink.focus();
      apiRef.exitWaiting();
      dom.flushRaf();
      assert.equal(dom.stubDocument.activeElement, otherLink);

      // Unmounting cancels any pending rAF
      dom.stubDocument.activeElement = dom.body;
      apiRef.exitWaiting();
      assert.equal(dom.pendingRafCount(), 1);
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
    assert.equal(dom.pendingRafCount(), 0);
  });
});

test("findNextFocusableSibling locates direct, nested, and wrapper-adjacent focusable controls", async () => {
  const { findNextFocusableSibling } = await server.ssrLoadModule(
    "./src/hooks/useTransitionFocus.ts",
  );
  await withStubDom(async (dom) => {

    const section = dom.stubDocument.createElement("section");
    dom.mainEl.appendChild(section);

    // Direct focusable sibling
    const card1 = dom.stubDocument.createElement("div");
    const directBtn = dom.stubDocument.createElement("button");
    section.appendChild(card1);
    section.appendChild(directBtn);
    assert.equal(findNextFocusableSibling(card1), directBtn);

    // Nested focusable inside next sibling container
    const section2 = dom.stubDocument.createElement("section");
    dom.mainEl.appendChild(section2);
    const card2 = dom.stubDocument.createElement("div");
    const grid = dom.stubDocument.createElement("div");
    const nestedBtn = dom.stubDocument.createElement("button");
    grid.appendChild(nestedBtn);
    section2.appendChild(card2);
    section2.appendChild(grid);
    assert.equal(findNextFocusableSibling(card2), nestedBtn);

    // Single-child wrapper (like ChatConfirmationCards)
    const section3 = dom.stubDocument.createElement("section");
    dom.mainEl.appendChild(section3);
    const wrapper = dom.stubDocument.createElement("div");
    const card3 = dom.stubDocument.createElement("div");
    wrapper.appendChild(card3);
    const afterWrapper = dom.stubDocument.createElement("button");
    section3.appendChild(wrapper);
    section3.appendChild(afterWrapper);
    assert.equal(findNextFocusableSibling(card3), afterWrapper);
  });
});

test("NavBar exposes optional backButtonRef and forwards it to BackButton", async () => {
  const navBarSrc = readSrc("components/NavBar.tsx");
  assert.match(navBarSrc, /backButtonRef\?:\s*Ref<HTMLButtonElement>/);
  assert.match(navBarSrc, /<BackButton[\s\S]*backButtonRef=\{backButtonRef\}/);
  assert.match(navBarSrc, /export function BackButton\([\s\S]*backButtonRef/);
  assert.match(navBarSrc, /<button[\s\S]*ref=\{backButtonRef\}/);

  const { BackButton } = await server.ssrLoadModule("./src/components/NavBar.tsx");
  await withStubDom(async (dom) => {
    const btnRef = React.createRef();
    const container = dom.stubDocument.createElement("div");
    dom.mainEl.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        React.createElement(BackButton, {
          label: "Back",
          onClick: () => {},
          backButtonRef: btnRef,
        }),
      );
    });

    assert.ok(btnRef.current, "BackButton must populate backButtonRef");
    assert.equal(btnRef.current.tagName, "BUTTON");

    await act(async () => {
      root.unmount();
    });
  });
});

test("Subtitles wires chooseFromUi and BackButton return focus without stealing deep-link focus", () => {
  const src = readSrc("pages/Subtitles.tsx");

  assert.match(src, /import\s+\{\s*useTransitionFocus\s*\}\s+from\s+"\.\.\/hooks\/useTransitionFocus"/);
  assert.match(src, /const backButtonRef = useRef<HTMLButtonElement>\(null\)/);
  assert.match(src, /backButtonRef=\{backButtonRef\}/);
  assert.match(
    src,
    /const chooseFromUi = useCallback\([\s\S]*?captureTrigger\(\);[\s\S]*?choose\(candidate\);[\s\S]*?scheduleFocus\(backButtonRef\);/,
  );
  assert.match(
    src,
    /const closeSelection = \(\) => \{[\s\S]*?captureTrigger\(\);[\s\S]*?setSelected\(null\);[\s\S]*?scheduleFocus\(\[[\s\S]*?candidateButtonRefs\.current\.get\(lastKey\)[\s\S]*?searchInputRef/,
  );
  assert.match(src, /back=\{selected \? \{ label: t\("subtitles\.back"\), onClick: closeSelection \} : undefined\}/);

  // Query-parameter deep link must still call choose(match) directly, not chooseFromUi
  assert.match(src, /if \(match\) \{\s*choose\(match\);\s*\}/);
});

test("Chat wires loadEarlierMessages final-page focus handoff to role='log' with tabIndex={-1}", () => {
  const src = readSrc("pages/Chat.tsx");

  assert.match(src, /import\s+\{\s*useTransitionFocus\s*\}\s+from\s+"\.\.\/hooks\/useTransitionFocus"/);
  assert.match(src, /const messageLogRef = useRef<HTMLDivElement>\(null\)/);
  assert.match(
    src,
    /const loadEarlierMessages = useCallback\(async \(\) => \{[\s\S]*?captureTrigger\(\);[\s\S]*?const nextHasMore = Boolean\(page\.has_more\);[\s\S]*?if \(!nextHasMore\) \{\s*scheduleFocus\(messageLogRef\);/,
  );
  assert.match(
    src,
    /<div\s+ref=\{messageLogRef\}\s+role="log"\s+aria-live="off"\s+tabIndex=\{-1\}/,
  );
  // Scroll restoration via resolvePrependScrollTop must remain intact
  assert.match(src, /el\.scrollTop = resolvePrependScrollTop\(prependAnchor, el\.scrollHeight\)/);
});

test("Login wires phase transitions between Sign in, Cancel, handoff, and error states", () => {
  const src = readSrc("pages/Login.tsx");

  assert.match(src, /import\s+\{\s*useTransitionFocus\s*\}\s+from\s+"\.\.\/hooks\/useTransitionFocus"/);
  assert.match(src, /const signInButtonRef = useRef<HTMLButtonElement>\(null\)/);
  assert.match(src, /const cancelButtonRef = useRef<HTMLButtonElement>\(null\)/);
  assert.match(src, /const handoffButtonRef = useRef<HTMLButtonElement>\(null\)/);
  assert.match(src, /const cancelSignIn = useCallback\(\(\) => \{\s*captureTrigger\(\);/);
  assert.match(src, /const signIn = useCallback\(async \(\) => \{\s*(?:if \(offline\) return;\s*)?captureTrigger\(\);/);
  assert.match(
    src,
    /useEffect\(\(\) => \{[\s\S]*?if \(prevPhase === phase\) return;[\s\S]*?phase === "waiting"\s*\?\s*cancelButtonRef\s*:\s*phase === "handoff"\s*\?\s*handoffButtonRef\s*:\s*signInButtonRef;[\s\S]*?scheduleFocus\(target,\s*\{\s*[\s\S]*?allowFocusLost:\s*prevPhase === "waiting"/,
  );
  assert.match(src, /ref=\{handoffButtonRef\}/);
  assert.match(src, /ref=\{cancelButtonRef\}/);
  assert.match(src, /ref=\{signInButtonRef\}/);
});

test("NotifyPrompt wires showDenied -> Dismiss and Later/Dismiss -> fallback/sibling/#main-content", () => {
  const src = readSrc("components/Notifications.tsx");

  assert.match(
    src,
    /import\s+\{\s*findNextFocusableSibling,\s*useTransitionFocus\s*\}\s+from\s+"\.\.\/hooks\/useTransitionFocus"/,
  );
  assert.match(src, /fallbackFocusRef\?:\s*RefObject<HTMLElement \| null>/);
  assert.match(src, /const dismiss = \(\) => \{\s*captureTrigger\(\);\s*const nextSibling = findNextFocusableSibling\(cardRef\.current\);[\s\S]*?scheduleFocus\(\[fallbackFocusRef,\s*nextSibling\]\);/);
  assert.match(src, /const dismissDenied = \(\) => \{\s*captureTrigger\(\);\s*const nextSibling = findNextFocusableSibling\(cardRef\.current\);[\s\S]*?scheduleFocus\(\[fallbackFocusRef,\s*nextSibling\]\);/);
  assert.match(src, /if \(next === "denied"\) \{[\s\S]*?setDeniedFromPrompt\(true\);[\s\S]*?scheduleFocus\(dismissButtonRef\);/);
  assert.match(src, /ref=\{cardRef\}/);
  assert.match(src, /ref=\{dismissButtonRef\}/);
  assert.match(src, /ref=\{enableButtonRef\}/);
});

/** Calls a rendered element's React click handler the way a tap would. */
function press(node) {
  const key = Object.keys(node).find((k) => k.startsWith("__reactProps$"));
  return node[key].onClick({ currentTarget: node });
}

test("LeavingSoonTab moves focus to the next card, then the previous one, then Show all", async () => {
  const { default: LeavingSoonTab } = await server.ssrLoadModule(
    "./src/pages/requests/LeavingSoonTab.tsx",
  );
  await withStubDom(async (dom) => {
    const container = new dom.StubNode("div");
    container.ownerDocument = dom.stubDocument;
    dom.body.appendChild(container);
    const root = createRoot(container);
    const noop = () => {};
    let kept = true;
    let onRescuing = noop;

    function Harness() {
      const [items, setItems] = useState(
        ["a", "b", "c"].map((id) => ({
          collection_id: 1,
          media_server_id: id,
          title: id,
          media_type: "movie",
          days_left: 5,
          poster: null,
        })),
      );
      const rescue = React.useCallback(async (item) => {
        // The real button is disabled while it works, which drops focus.
        dom.stubDocument.activeElement = dom.body;
        await Promise.resolve();
        onRescuing();
        if (kept) setItems((prev) => prev.filter((other) => other !== item));
        return kept;
      }, []);
      return React.createElement(LeavingSoonTab, {
        loading: false,
        items,
        loadFailed: false,
        maintenanceServices: null,
        hasDegraded: false,
        rescuingIds: {},
        onRetry: noop,
        onRescue: rescue,
        onShowAll: noop,
      });
    }

    await act(async () => root.render(React.createElement(Harness)));
    const cards = () => container.children[0].children.flatMap((el) => el.children).filter((el) => el.tagName === "ARTICLE");
    const keep = async (card) => {
      const button = card.querySelectorAll("button:not([disabled])")[0];
      button.focus();
      await act(async () => press(button));
      await act(async () => dom.flushRaf());
      return button;
    };
    const [a, b, c] = cards();

    await keep(b);
    assert.ok(dom.stubDocument.activeElement === c, "the next card takes focus");
    assert.deepEqual(dom.focusLog.at(-1).options, { preventScroll: true });

    kept = false;
    const button = await keep(c);
    assert.ok(dom.stubDocument.activeElement === button, "a failure returns to the button");
    kept = true;

    await keep(c);
    assert.ok(dom.stubDocument.activeElement === a, "the last card hands back to the previous one");

    await keep(a);
    assert.equal(cards().length, 0);
    const showAll = container.querySelectorAll("button:not([disabled])")[0];
    assert.ok(showAll && dom.stubDocument.activeElement === showAll, "an empty list offers Show all");

    await act(async () => root.unmount());
  });
});

test("a finished rescue leaves focus alone if the user moved on meanwhile", async () => {
  const { useTransitionFocus, findNeighborCard } = await server.ssrLoadModule(
    "./src/hooks/useTransitionFocus.ts",
  );
  await withStubDom(async (dom) => {
    assert.equal(findNeighborCard(null), null);
    const make = (tag) => {
      const node = new dom.StubNode(tag);
      dom.body.appendChild(node);
      return node;
    };
    const [card, neighbor, elsewhere] = [make("article"), make("article"), make("input")];
    const button = new dom.StubNode("button");
    card.appendChild(button);
    assert.ok(findNeighborCard(button) === neighbor);

    let focus;
    const host = make("div");
    host.ownerDocument = dom.stubDocument;
    const root = createRoot(host);
    await act(async () =>
      root.render(
        React.createElement(function Host() {
          focus = useTransitionFocus();
          return null;
        }),
      ),
    );
    dom.body.removeChild(card);
    elsewhere.focus();
    focus.captureTrigger(button);
    focus.scheduleFocus(neighbor);
    dom.flushRaf();
    assert.ok(dom.stubDocument.activeElement === elsewhere);
    await act(async () => root.unmount());
  });
});

test("search clears and inline actions hand focus on instead of dropping it", () => {
  assert.match(
    readSrc("components/DebouncedSearchInput.tsx"),
    /const handleClear = \(\) => \{[\s\S]*?inputRef\.current\?\.focus\(\{ preventScroll: true \}\);\s*onClear\(\);/,
  );
  for (const page of ["pages/Requests.tsx", "pages/Subtitles.tsx"]) {
    assert.match(
      readSrc(page),
      /const handleClearSearch = useCallback\(\(\) => \{\s*captureTrigger\(\);[\s\S]*?scheduleFocus\(searchInputRef\);/,
    );
  }
  assert.match(readSrc("pages/Admin.tsx"), /scheduleFocus\(\[button, resolveButton, card, neighbor, escalationsRef\]\)/);
  assert.match(readSrc("pages/admin/ApprovalsTab.tsx"), /scheduleFocus\(approved \? \[neighbor, listRef\] : button\)/);
  assert.match(readSrc("pages/admin/IntegrationsTab.tsx"), /scheduleFocus\(\[button, \.\.\.fallbacks\]\)/);
  const picker = readSrc("pages/subtitles/SubtitleLibraryPicker.tsx");
  assert.match(picker, /scheduleFocus\(next \? redoCancelRef : redoLinkRef\)/);
  assert.equal(picker.match(/ref=\{selectAllRef\}/g)?.length, 2);
  assert.match(readSrc("components/PWAInstallPrompt.tsx"), /findNextFocusableSibling\(cardRef\.current\);[\s\S]*?scheduleFocus\(nextSibling\)/);
});
