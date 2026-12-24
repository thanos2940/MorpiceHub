import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import React, { Suspense, createRef } from "react";
import { createServer } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const server = await createServer({
  server: { middlewareMode: true, hmr: false },
  appType: "custom",
});

test.after(async () => {
  await server.close();
});

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

function createStubDom({ reducedMotion = false } = {}) {
  const windowListeners = new Map();
  const rootEl = { id: "root", inert: false };
  const mainEl = { id: "main-content", focused: false, focus() { this.focused = true; } };
  let activeElement = null;

  class StubStyle {
    constructor() {
      this._props = new Map();
      this.transition = "";
      this.transform = "";
      this.opacity = "";
    }
    setProperty(name, value) {
      this._props.set(name, String(value));
    }
    getPropertyValue(name) {
      return this._props.get(name) ?? "";
    }
    removeProperty(name) {
      const prev = this._props.get(name) ?? "";
      this._props.delete(name);
      return prev;
    }
  }

  class StubTextNode {
    constructor(text) {
      this.nodeType = 3;
      this.nodeValue = String(text);
      this.parentNode = null;
      this.ownerDocument = null;
    }
    get textContent() {
      return this.nodeValue;
    }
    set textContent(v) {
      this.nodeValue = String(v);
    }
  }

  class StubNode {
    constructor(tag = "div") {
      this.tagName = tag.toUpperCase();
      this.nodeName = this.tagName;
      this.nodeType = 1;
      this.children = [];
      this.childNodes = this.children;
      this.parentNode = null;
      this.isConnected = true;
      this.focused = false;
      this.attributes = new Map();
      this.listeners = new Map();
      this.style = new StubStyle();
      this.ownerDocument = null;
      this.disabled = false;
      this._className = "";
      this.offsetWidth = 320;
    }
    get className() {
      return this._className;
    }
    set className(val) {
      this._className = String(val ?? "");
      this.attributes.set("class", this._className);
    }
    get id() {
      return this.attributes.get("id") ?? "";
    }
    set id(val) {
      this.attributes.set("id", String(val));
    }
    get tabIndex() {
      const v = this.attributes.get("tabindex");
      return v == null ? -1 : Number(v);
    }
    set tabIndex(val) {
      this.attributes.set("tabindex", String(val));
    }
    get firstChild() {
      return this.children[0] ?? null;
    }
    get textContent() {
      return this.children.map((c) => c.textContent ?? "").join("");
    }
    set textContent(val) {
      this.children.length = 0;
      if (val !== "" && val != null) {
        const text = new StubTextNode(val);
        text.parentNode = this;
        text.ownerDocument = this.ownerDocument;
        this.children.push(text);
      }
    }
    setAttribute(name, value) {
      this.attributes.set(name, String(value));
      if (name === "class") this._className = String(value);
    }
    getAttribute(name) {
      return this.attributes.get(name) ?? null;
    }
    removeAttribute(name) {
      this.attributes.delete(name);
    }
    appendChild(child) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      child.ownerDocument = this.ownerDocument;
      this.children.push(child);
      return child;
    }
    insertBefore(child, ref) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      child.ownerDocument = this.ownerDocument;
      const idx = ref ? this.children.indexOf(ref) : -1;
      if (idx === -1) this.children.push(child);
      else this.children.splice(idx, 0, child);
      return child;
    }
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx !== -1) this.children.splice(idx, 1);
      child.parentNode = null;
      return child;
    }
    addEventListener(type, fn) {
      let set = this.listeners.get(type);
      if (!set) {
        set = new Set();
        this.listeners.set(type, set);
      }
      set.add(fn);
    }
    removeEventListener(type, fn) {
      this.listeners.get(type)?.delete(fn);
    }
    dispatchEvent(event) {
      const ev = { target: this, currentTarget: this, preventDefault() {}, ...event };
      for (const fn of [...(this.listeners.get(ev.type) ?? [])]) {
        fn(ev);
      }
      return true;
    }
    setPointerCapture() {}
    focus() {
      this.focused = true;
      activeElement = this;
    }
    contains(other) {
      if (other === this) return true;
      for (const c of this.children) {
        if (c.contains?.(other)) return true;
      }
      return false;
    }
    getClientRects() {
      return [{ width: 44, height: 44 }];
    }
    querySelectorAll(selector) {
      const out = [];
      const walk = (node) => {
        for (const c of node.children) {
          if (c.nodeType === 1) {
            if (selector.includes("button") && c.tagName === "BUTTON") out.push(c);
            walk(c);
          }
        }
      };
      walk(this);
      return out;
    }
  }

  const body = new StubNode("body");
  const documentElement = new StubNode("html");
  const stubDocument = {
    nodeType: 9,
    body,
    documentElement,
    get activeElement() {
      return activeElement;
    },
    createElement(tag) {
      const el = new StubNode(tag);
      el.ownerDocument = stubDocument;
      return el;
    },
    createElementNS(_ns, tag) {
      return this.createElement(tag);
    },
    createTextNode(text) {
      const n = new StubTextNode(text);
      n.ownerDocument = stubDocument;
      return n;
    },
    getElementById(id) {
      if (id === "root") return rootEl;
      if (id === "main-content") return mainEl;
      return null;
    },
    querySelectorAll() {
      return [];
    },
    addEventListener(type, fn) {
      body.addEventListener(type, fn);
    },
    removeEventListener(type, fn) {
      body.removeEventListener(type, fn);
    },
  };
  body.ownerDocument = stubDocument;
  documentElement.ownerDocument = stubDocument;

  const stubWindow = {
    document: stubDocument,
    setTimeout: (...args) => globalThis.setTimeout(...args),
    clearTimeout: (...args) => globalThis.clearTimeout(...args),
    requestAnimationFrame: (fn) => globalThis.setTimeout(fn, 0),
    cancelAnimationFrame: (id) => globalThis.clearTimeout(id),
    matchMedia(query) {
      return {
        matches: query.includes("prefers-reduced-motion: reduce") ? reducedMotion : false,
        addEventListener() {},
        removeEventListener() {},
      };
    },
    addEventListener(type, fn) {
      let set = windowListeners.get(type);
      if (!set) {
        set = new Set();
        windowListeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type, fn) {
      windowListeners.get(type)?.delete(fn);
    },
    dispatchEvent(event) {
      for (const fn of [...(windowListeners.get(event.type) ?? [])]) {
        fn(event);
      }
    },
  };

  function walkBody(predicate) {
    const found = [];
    const walk = (node) => {
      for (const c of node.children) {
        if (c.nodeType === 1) {
          if (predicate(c)) found.push(c);
          walk(c);
        }
      }
    };
    walk(body);
    return found;
  }

  return {
    body,
    rootEl,
    stubDocument,
    stubWindow,
    findDialog: () => walkBody((n) => n.getAttribute("role") === "dialog")[0] ?? null,
    findScrim: () =>
      walkBody((n) => n.getAttribute("aria-hidden") === "true" && n.className.includes("bg-black"))[0] ??
      null,
    findButtons: () => walkBody((n) => n.tagName === "BUTTON"),
  };
}

async function withStubDom(opts, fn) {
  const dom = createStubDom(opts);
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevHTMLElement = globalThis.HTMLElement;
  const prevHTMLIFrameElement = globalThis.HTMLIFrameElement;
  const prevRAF = globalThis.requestAnimationFrame;
  const prevCancelRAF = globalThis.cancelAnimationFrame;
  const prevMatchMedia = globalThis.matchMedia;
  const prevAct = globalThis.IS_REACT_ACT_ENVIRONMENT;

  class StubHTMLElement {}
  class StubHTMLIFrameElement extends StubHTMLElement {}

  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.HTMLElement = StubHTMLElement;
  globalThis.HTMLIFrameElement = StubHTMLIFrameElement;
  globalThis.document = dom.stubDocument;
  globalThis.window = {
    ...dom.stubWindow,
    HTMLElement: StubHTMLElement,
    HTMLIFrameElement: StubHTMLIFrameElement,
  };
  globalThis.requestAnimationFrame = dom.stubWindow.requestAnimationFrame;
  globalThis.cancelAnimationFrame = dom.stubWindow.cancelAnimationFrame;
  globalThis.matchMedia = dom.stubWindow.matchMedia;

  try {
    return await fn(dom);
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.HTMLElement = prevHTMLElement;
    globalThis.HTMLIFrameElement = prevHTMLIFrameElement;
    globalThis.requestAnimationFrame = prevRAF;
    globalThis.cancelAnimationFrame = prevCancelRAF;
    globalThis.matchMedia = prevMatchMedia;
    globalThis.IS_REACT_ACT_ENVIRONMENT = prevAct;
  }
}

test("closed Drawer renders zero DOM nodes in document.body while buffering pre-mount dragTo(dx) for first swipe", async () => {
  const { Drawer } = await server.ssrLoadModule("./src/components/Drawer.tsx");
  const { createRoot } = await import("react-dom/client");
  const { act } = React;

  await withStubDom({ reducedMotion: false }, async (dom) => {
    const container = dom.stubDocument.createElement("div");
    const root = createRoot(container);
    const drawerRef = createRef();

    // 1. Mount closed Drawer shell eagerly: zero DOM nodes in document.body, ref attached immediately.
    await act(async () => {
      root.render(
        React.createElement(Drawer, {
          ref: drawerRef,
          open: false,
          peeking: false,
          onClose: () => {},
          title: "History",
          children: React.createElement("div", null, "Body"),
        }),
      );
    });
    assert.equal(dom.body.children.length, 0, "Closed Drawer must add zero DOM nodes to document.body");
    assert.ok(drawerRef.current, "DrawerHandle ref must be attached immediately on mount");

    // 2. First right swipe calls dragTo(dx) BEFORE peeking mounts the portal.
    drawerRef.current.dragTo(96);
    assert.equal(dom.body.children.length, 0, "Portal stays unmounted until peeking turns true");

    // 3. peeking turns true: useLayoutEffect must apply the buffered dx=96 on the initial paint frame.
    await act(async () => {
      root.render(
        React.createElement(Drawer, {
          ref: drawerRef,
          open: false,
          peeking: true,
          onClose: () => {},
          title: "History",
          children: React.createElement("div", null, "Body"),
        }),
      );
    });
    const dialog = dom.findDialog();
    const scrim = dom.findScrim();
    assert.ok(dialog, "Drawer portal must mount when peeking is true");
    assert.equal(dialog.style.transform, "translate3d(-224px, 0, 0)", "Initial paint frame must apply buffered dx=96 (96 - 320 = -224)");
    assert.equal(dialog.style.transition, "none");
    assert.ok(Number(scrim.style.opacity) > 0, "Scrim opacity must reflect buffered finger position");

    // 4. Subsequent dragTo calls move the drawer live on the next animation frame without React re-renders.
    drawerRef.current.dragTo(180);
    await delay(10);
    assert.equal(dialog.style.transform, "translate3d(-140px, 0, 0)");

    await act(async () => {
      root.unmount();
    });
  });
});

test("open Drawer clears panel.style.transform to none on transitionend and via timeout fallback, and re-anchors on close", async () => {
  const { Drawer, DRAWER_EXIT_MS } = await server.ssrLoadModule("./src/components/Drawer.tsx");
  const { createRoot } = await import("react-dom/client");
  const { act } = React;

  await withStubDom({ reducedMotion: false }, async (dom) => {
    const container = dom.stubDocument.createElement("div");
    const root = createRoot(container);

    // Open drawer -> animates to translate3d(0px, 0, 0)
    await act(async () => {
      root.render(
        React.createElement(Drawer, {
          open: true,
          onClose: () => {},
          title: "History",
          children: React.createElement("div", null, "List"),
        }),
      );
    });
    const dialog = dom.findDialog();
    assert.ok(dialog);
    assert.equal(dialog.style.transform, "translate3d(0px, 0, 0)");
    assert.match(dialog.style.transition, /transform 320ms/);

    // Non-transform transitionend must NOT prematurely clear transform.
    dialog.dispatchEvent({ type: "transitionend", target: dialog, propertyName: "opacity" });
    assert.equal(dialog.style.transform, "translate3d(0px, 0, 0)");

    // Transform transitionend clears transform to "none" and resets transition.
    dialog.dispatchEvent({ type: "transitionend", target: dialog, propertyName: "transform" });
    assert.equal(dialog.style.transform, "none");
    assert.equal(dialog.style.transition, "");

    // Close drawer from settled transform: none -> re-anchors and slides out to -320px.
    await act(async () => {
      root.render(
        React.createElement(Drawer, {
          open: false,
          onClose: () => {},
          title: "History",
          children: React.createElement("div", null, "List"),
        }),
      );
    });
    assert.equal(dialog.style.transform, "translate3d(-320px, 0, 0)");
    assert.match(dialog.style.transition, /transform 320ms/);

    // Wait for exit unmount, then re-open and test timeout fallback (no transitionend fired).
    await act(async () => {
      await delay(DRAWER_EXIT_MS + 30);
    });
    assert.equal(dom.findDialog(), null);

    await act(async () => {
      root.render(
        React.createElement(Drawer, {
          open: true,
          onClose: () => {},
          title: "History",
          children: React.createElement("div", null, "List"),
        }),
      );
    });
    const reopened = dom.findDialog();
    assert.ok(reopened);
    assert.equal(reopened.style.transform, "translate3d(0px, 0, 0)");

    await act(async () => {
      await delay(DRAWER_EXIT_MS + 100);
    });
    assert.equal(reopened.style.transform, "none", "Timeout fallback must clear transform to none");
    assert.equal(reopened.style.transition, "", "Timeout fallback must reset inline transition");

    await act(async () => {
      root.unmount();
    });
  });
});

test("reduced-motion Drawer opens immediately at transform: none without sliding while keeping modal Escape/inert", async () => {
  const { Drawer } = await server.ssrLoadModule("./src/components/Drawer.tsx");
  const { createRoot } = await import("react-dom/client");
  const { act } = React;

  await withStubDom({ reducedMotion: true }, async (dom) => {
    const container = dom.stubDocument.createElement("div");
    const root = createRoot(container);
    let closed = false;

    await act(async () => {
      root.render(
        React.createElement(Drawer, {
          open: true,
          onClose: () => {
            closed = true;
          },
          title: "History",
          children: React.createElement("div", null, "Body"),
        }),
      );
    });

    const dialog = dom.findDialog();
    assert.ok(dialog);
    assert.equal(dialog.style.transform, "none", "Reduced-motion open must immediately settle at transform: none");
    assert.equal(dialog.style.transition, "", "Reduced-motion open must not leave an inline transition");
    assert.equal(dom.rootEl.inert, true, "useModalDialog must still mark #root inert");

    // Escape dismisses cleanly
    dom.stubWindow.dispatchEvent({ type: "keydown", key: "Escape", preventDefault() {} });
    assert.equal(closed, true, "Escape must invoke onClose in reduced-motion mode");

    await act(async () => {
      root.unmount();
    });
  });
});

test("lazy ChatHistoryContent inside eager Drawer shows skeleton while pending, resolves in place without re-sliding, and dismisses via Escape while pending", async () => {
  const { Drawer } = await server.ssrLoadModule("./src/components/Drawer.tsx");
  const { ChatHistoryContent } = await server.ssrLoadModule("./src/components/ChatHistorySheet.tsx");
  const { RowsSkeleton } = await server.ssrLoadModule("./src/components/RowsSkeleton.tsx");
  const { createRoot } = await import("react-dom/client");
  const { act } = React;

  await withStubDom({ reducedMotion: false }, async (dom) => {
    const container = dom.stubDocument.createElement("div");
    const root = createRoot(container);
    const drawerRef = createRef();

    let resolveChunk;
    const LazyBody = React.lazy(
      () =>
        new Promise((resolve) => {
          resolveChunk = () => resolve({ default: ChatHistoryContent });
        }),
    );

    const history = [
      { id: 1, title: "Watch Dune Part Two", updated_at: "2026-12-19T12:00:00Z" },
    ];
    let closeCount = 0;

    const renderDrawer = (open, peeking) =>
      React.createElement(
        Drawer,
        {
          ref: drawerRef,
          open,
          peeking,
          onClose: () => {
            closeCount += 1;
          },
          title: "History",
        },
        React.createElement(
          Suspense,
          {
            fallback: React.createElement(
              "div",
              { "data-testid": "history-skeleton" },
              React.createElement(RowsSkeleton, { count: 4 }),
            ),
          },
          React.createElement(LazyBody, {
            onClose: () => {},
            history,
            loading: false,
            error: false,
            conversationId: 1,
            lang: "en",
            onNewChat: () => {},
            onOpenConversation: () => {},
            onRemoveConversation: () => {},
          }),
        ),
      );

    // Swipe commit while lazy body chunk is still pending.
    await act(async () => {
      root.render(renderDrawer(false, true));
    });
    drawerRef.current.dragTo(160);
    await act(async () => {
      root.render(renderDrawer(true, false));
    });

    const dialog = dom.findDialog();
    assert.ok(dialog, "Drawer must be mounted while body chunk is pending");
    assert.ok(
      !dialog.textContent.includes("Watch Dune Part Two"),
      "Skeleton must show while chunk is pending",
    );

    // Escape works even while body chunk is still pending!
    dom.stubWindow.dispatchEvent({ type: "keydown", key: "Escape", preventDefault() {} });
    assert.equal(closeCount, 1, "Escape must dismiss Drawer even while inner body chunk is pending");

    // Settle open transform to none before resolving chunk.
    dialog.dispatchEvent({ type: "transitionend", target: dialog, propertyName: "transform" });
    assert.equal(dialog.style.transform, "none");

    // Resolve lazy chunk -> content renders IN PLACE with zero second slide-in.
    await act(async () => {
      resolveChunk();
      await Promise.resolve();
    });
    assert.equal(dom.findDialog(), dialog, "Same Drawer panel DOM node must stay mounted");
    assert.ok(
      dialog.textContent.includes("Watch Dune Part Two"),
      "Resolved ChatHistoryContent must render inside the open Drawer",
    );
    assert.equal(
      dialog.style.transform,
      "none",
      "Resolving the lazy body chunk must not trigger a second slide-in animation",
    );

    await act(async () => {
      root.unmount();
    });
  });
});
