import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import React from "react";
import { createServer } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(__dirname, "../src");

const server = await createServer({
  server: { middlewareMode: true, hmr: false },
  appType: "custom",
});

test.after(async () => {
  await server.close();
});

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Minimal React 18 stub DOM supporting portals, attributes, inline styles
 * (including CSS custom properties like `--sheet-drag`), pointer capture,
 * event listeners, and DOM text/selector inspection without external deps.
 */
function createStubDom({ isWide = false } = {}) {
  const windowListeners = new Map();
  const rootEl = { id: "root", inert: false };
  const mainEl = { id: "main-content", focused: false, focus() { this.focused = true; } };
  let activeElement = null;

  class StubStyle {
    constructor() {
      this._props = new Map();
      this.transition = "";
      this.transform = "";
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
      const k = name.toLowerCase();
      const v = String(value);
      this.attributes.set(k, v);
      if (k === "class") this._className = v;
      if (k === "disabled") this.disabled = true;
    }
    getAttribute(name) {
      const k = name.toLowerCase();
      return this.attributes.has(k) ? this.attributes.get(k) : null;
    }
    removeAttribute(name) {
      const k = name.toLowerCase();
      this.attributes.delete(k);
      if (k === "class") this._className = "";
      if (k === "disabled") this.disabled = false;
    }
    hasAttribute(name) {
      return this.attributes.has(name.toLowerCase());
    }
    appendChild(child) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    insertBefore(child, ref) {
      if (!ref) return this.appendChild(child);
      if (child.parentNode) child.parentNode.removeChild(child);
      const idx = this.children.indexOf(ref);
      child.parentNode = this;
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
    contains(target) {
      if (!target) return false;
      if (target === this) return true;
      return this.children.some((c) => c.contains?.(target));
    }
    closest(selector) {
      const tags = selector.split(",").map((s) => s.trim().toUpperCase());
      let cur = this;
      while (cur) {
        if (tags.includes(cur.tagName)) return cur;
        cur = cur.parentNode;
      }
      return null;
    }
    setPointerCapture() {}
    releasePointerCapture() {}
    hasPointerCapture() {
      return false;
    }
    focus() {
      this.focused = true;
      activeElement = this;
    }
    getClientRects() {
      return [{ width: 40, height: 40 }];
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) {
      this.listeners.get(type)?.delete(fn);
    }
    querySelectorAll() {
      const out = [];
      const walk = (n) => {
        for (const c of n.children ?? []) {
          if (c.tagName === "BUTTON") out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
  }

  function findAll(root, predicate) {
    const out = [];
    const walk = (node) => {
      if (node.nodeType === 1 && predicate(node)) out.push(node);
      for (const child of node.children ?? []) walk(child);
    };
    walk(root);
    return out;
  }

  const stubWindow = {
    matchMedia(query) {
      return {
        matches: query.includes("min-width: 640px") ? isWide : false,
        addEventListener() {},
        removeEventListener() {},
      };
    },
    addEventListener(type, fn) {
      if (!windowListeners.has(type)) windowListeners.set(type, new Set());
      windowListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      windowListeners.get(type)?.delete(fn);
    },
    dispatchEvent(event) {
      for (const fn of [...(windowListeners.get(event.type) ?? [])]) {
        fn(event);
      }
      return true;
    },
    requestAnimationFrame(cb) {
      return setTimeout(cb, 0);
    },
    cancelAnimationFrame(id) {
      clearTimeout(id);
    },
    setTimeout,
    clearTimeout,
    HTMLElement: StubNode,
    HTMLIFrameElement: class extends StubNode {},
    Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 },
  };

  const body = new StubNode("body");
  const stubDocument = {
    nodeType: 9,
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
      const node = new StubTextNode(text);
      node.ownerDocument = stubDocument;
      return node;
    },
    getElementById(id) {
      if (id === "root") return rootEl;
      if (id === "main-content") return mainEl;
      return null;
    },
    querySelectorAll() {
      return [];
    },
    get activeElement() {
      return activeElement;
    },
    set activeElement(val) {
      activeElement = val;
    },
    body,
    documentElement: new StubNode("html"),
    defaultView: stubWindow,
    addEventListener() {},
    removeEventListener() {},
  };
  body.ownerDocument = stubDocument;

  return {
    StubNode,
    rootEl,
    mainEl,
    stubWindow,
    stubDocument,
    findAll,
    findDialog() {
      return findAll(body, (n) => {
        const r = n.getAttribute("role");
        return r === "dialog" || r === "alertdialog";
      })[0] ?? null;
    },
  };
}

function getReactProps(node) {
  const key = Object.keys(node).find((k) => k.startsWith("__reactProps$"));
  return key ? node[key] : null;
}

async function withStubDom(options, fn) {
  if (typeof options === "function") {
    fn = options;
    options = {};
  }
  const dom = createStubDom(options);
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
    await fn(dom);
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

test("Sheet latches surface props during 300ms exit, blocks pointer interaction while closing, and cleans up after EXIT_MS", async () => {
  const { Sheet } = await server.ssrLoadModule("./src/components/Sheet.tsx");
  const { createRoot } = await import("react-dom/client");
  const { act } = React;

  await withStubDom(async (dom) => {
    const container = dom.stubDocument.createElement("div");
    const root = createRoot(container);
    let closeCalls = 0;

    await act(async () => {
      root.render(
        React.createElement(
          React.StrictMode,
          null,
          React.createElement(
            Sheet,
            {
              open: true,
              onClose: () => {
                closeCalls += 1;
              },
              title: "Discord Escalation",
              footer: React.createElement("button", { type: "button" }, "Send to Discord"),
              closeLabel: "Dismiss sheet",
              role: "alertdialog",
              ariaDescribedBy: "discord-desc",
            },
            React.createElement("p", { id: "discord-desc" }, "Explain the subtitle issue"),
          ),
        ),
      );
    });

    const openDialog = dom.findDialog();
    assert.ok(openDialog, "Sheet dialog should be mounted while open");
    assert.equal(openDialog.getAttribute("role"), "alertdialog");
    assert.equal(openDialog.getAttribute("aria-describedby"), "discord-desc");
    assert.ok(openDialog.textContent.includes("Discord Escalation"));
    assert.ok(openDialog.textContent.includes("Explain the subtitle issue"));
    assert.ok(openDialog.textContent.includes("Send to Discord"));
    assert.equal(openDialog.className.includes("pointer-events-none"), false);
    assert.equal(dom.rootEl.inert, true, "#root must be inert while open");

    // Close the sheet AND immediately clear/mutate every live prop (mirroring Subtitles.tsx).
    await act(async () => {
      root.render(
        React.createElement(
          React.StrictMode,
          null,
          React.createElement(
            Sheet,
            {
              open: false,
              onClose: () => {
                closeCalls += 1;
              },
              title: "Fallback Title",
              footer: null,
              closeLabel: "Other close",
              hideClose: true,
              role: "dialog",
              ariaDescribedBy: undefined,
            },
            null,
          ),
        ),
      );
    });

    // Background interactivity returns immediately via live `open` in useModalDialog.
    assert.equal(dom.rootEl.inert, false, "#root inert must clear immediately on close");

    // During the 300ms exit animation, the latched snapshot remains rendered.
    const closingDialog = dom.findDialog();
    assert.ok(closingDialog, "Sheet must remain mounted during EXIT_MS");
    assert.equal(closingDialog.getAttribute("role"), "alertdialog");
    assert.equal(closingDialog.getAttribute("aria-describedby"), "discord-desc");
    assert.ok(closingDialog.textContent.includes("Discord Escalation"));
    assert.ok(closingDialog.textContent.includes("Explain the subtitle issue"));
    assert.ok(closingDialog.textContent.includes("Send to Discord"));
    assert.equal(closingDialog.textContent.includes("Fallback Title"), false);

    // Pointer interaction is disabled on the panel and close button / backdrop handlers are inert.
    assert.ok(
      closingDialog.className.includes("pointer-events-none"),
      "Closing Sheet panel must apply pointer-events-none",
    );
    assert.ok(
      closingDialog.className.includes("animate-sheet-out"),
      "Closing Sheet panel must apply animate-sheet-out",
    );
    const closeBtn = dom.findAll(
      closingDialog,
      (n) => n.tagName === "BUTTON" && n.getAttribute("aria-label") === "Dismiss sheet",
    )[0];
    assert.ok(closeBtn, "Latched close button and closeLabel must remain during exit");
    assert.equal(getReactProps(closeBtn)?.onClick, undefined, "Close button onClick must be disabled while closing");
    assert.equal(closeCalls, 0);

    // Wait past EXIT_MS (300ms): Sheet unmounts and clears the latched snapshot.
    await act(async () => {
      await delay(340);
    });
    assert.equal(dom.findDialog(), null, "Sheet must unmount after EXIT_MS");

    // Reopening with brand new content renders the new content cleanly.
    await act(async () => {
      root.render(
        React.createElement(
          Sheet,
          {
            open: true,
            onClose: () => {},
            title: "Fresh Sheet",
          },
          React.createElement("p", null, "Brand new body"),
        ),
      );
    });
    const reopened = dom.findDialog();
    assert.ok(reopened);
    assert.ok(reopened.textContent.includes("Fresh Sheet"));
    assert.ok(reopened.textContent.includes("Brand new body"));
    assert.equal(reopened.textContent.includes("Discord Escalation"), false);

    await act(async () => {
      root.unmount();
    });
  });
});

test("Sheet resets --sheet-drag when reopened within 300ms after drag-dismiss", async () => {
  const { Sheet } = await server.ssrLoadModule("./src/components/Sheet.tsx");
  const { createRoot } = await import("react-dom/client");
  const { act } = React;

  await withStubDom({ isWide: false }, async (dom) => {
    const container = dom.stubDocument.createElement("div");
    const root = createRoot(container);
    let closedByDrag = 0;

    await act(async () => {
      root.render(
        React.createElement(
          Sheet,
          {
            open: true,
            onClose: () => {
              closedByDrag += 1;
            },
            title: "First Sheet",
          },
          React.createElement("p", null, "First body"),
        ),
      );
    });

    const dialog = dom.findDialog();
    assert.ok(dialog);
    const dragHandle = dialog.children[0];
    const dragProps = getReactProps(dragHandle);
    assert.ok(dragProps?.onPointerDown && dragProps?.onPointerMove && dragProps?.onPointerUp);

    // Simulate a downward drag past DISMISS_DISTANCE (110px).
    await act(async () => {
      dragProps.onPointerDown({
        button: 0,
        clientY: 100,
        pointerId: 1,
        target: dragHandle,
        currentTarget: dragHandle,
      });
      dragProps.onPointerMove({
        clientY: 260,
        pointerId: 1,
      });
      dragProps.onPointerUp({
        clientY: 260,
        pointerId: 1,
      });
    });

    assert.equal(closedByDrag, 1, "Drag past threshold should call onClose");
    assert.equal(dialog.style.getPropertyValue("--sheet-drag"), "160px");

    // Parent closes the sheet, then quickly reopens it before EXIT_MS finishes.
    await act(async () => {
      root.render(
        React.createElement(
          Sheet,
          {
            open: false,
            onClose: () => {},
            title: "",
          },
          null,
        ),
      );
    });
    assert.equal(dom.findDialog()?.style.getPropertyValue("--sheet-drag"), "160px");

    await act(async () => {
      await delay(60);
      root.render(
        React.createElement(
          Sheet,
          {
            open: true,
            onClose: () => {},
            title: "Second Sheet",
          },
          React.createElement("p", null, "Second body"),
        ),
      );
    });

    const reopened = dom.findDialog();
    assert.ok(reopened);
    assert.equal(
      reopened.style.getPropertyValue("--sheet-drag"),
      "",
      "Reopening a sheet must clear any prior --sheet-drag CSS property",
    );
    assert.ok(reopened.textContent.includes("Second Sheet"));
    assert.ok(reopened.textContent.includes("Second body"));
    assert.equal(reopened.className.includes("pointer-events-none"), false);

    // Wait past the original 300ms window to ensure the cancelled close timer does not unmount the reopened sheet.
    await act(async () => {
      await delay(320);
    });
    assert.ok(dom.findDialog(), "Reopened sheet must remain mounted after cancelled exit timer");

    await act(async () => {
      root.unmount();
    });
  });
});

test("ConfirmSheet latches title, message, error, ariaDescribedBy, and button labels during exit", async () => {
  const { ConfirmSheet } = await server.ssrLoadModule("./src/components/Sheet.tsx");
  const { createRoot } = await import("react-dom/client");
  const { act } = React;

  await withStubDom(async (dom) => {
    const container = dom.stubDocument.createElement("div");
    const root = createRoot(container);

    await act(async () => {
      root.render(
        React.createElement(ConfirmSheet, {
          open: true,
          onClose: () => {},
          onConfirm: () => {},
          title: "Blocklist & search again?",
          message: "Dune: Part Two will be blocklisted and re-searched.",
          confirmLabel: "Blocklist & Re-search",
          cancelLabel: "Cancel",
          destructive: true,
          busy: false,
          error: "Radarr temporarily unavailable",
        }),
      );
    });

    const openDialog = dom.findDialog();
    assert.ok(openDialog);
    const openDescId = openDialog.getAttribute("aria-describedby");
    assert.ok(openDescId, "ConfirmSheet should set aria-describedby when message is present");
    assert.ok(openDialog.textContent.includes("Blocklist & search again?"));
    assert.ok(openDialog.textContent.includes("Dune: Part Two will be blocklisted"));
    assert.ok(openDialog.textContent.includes("Blocklist & Re-search"));
    assert.ok(openDialog.textContent.includes("Radarr temporarily unavailable"));

    // Mirror Admin.tsx clearing pendingConfirm: live props fall through to subtitle revert copy and drop message/error.
    await act(async () => {
      root.render(
        React.createElement(ConfirmSheet, {
          open: false,
          onClose: () => {},
          onConfirm: () => {},
          title: "Revert subtitle timing?",
          message: undefined,
          confirmLabel: "Revert Timing",
          cancelLabel: "Cancel",
          destructive: false,
          busy: false,
          error: null,
        }),
      );
    });

    const closingDialog = dom.findDialog();
    assert.ok(closingDialog, "ConfirmSheet must stay mounted during exit");
    assert.equal(closingDialog.getAttribute("aria-describedby"), openDescId);
    assert.ok(closingDialog.textContent.includes("Blocklist & search again?"));
    assert.ok(closingDialog.textContent.includes("Dune: Part Two will be blocklisted"));
    assert.ok(closingDialog.textContent.includes("Blocklist & Re-search"));
    assert.ok(closingDialog.textContent.includes("Radarr temporarily unavailable"));
    assert.equal(closingDialog.textContent.includes("Revert subtitle timing?"), false);
    assert.equal(closingDialog.textContent.includes("Revert Timing"), false);

    // Wait past EXIT_MS to verify cleanup and unmount.
    await act(async () => {
      await delay(340);
    });
    assert.equal(dom.findDialog(), null);

    await act(async () => {
      root.unmount();
    });
  });
});

test("ChatHistorySheet removes SHEET_EXIT_MS timer and relies on Sheet latching during exit", async () => {
  const src = fs.readFileSync(path.join(SRC, "components/ChatHistorySheet.tsx"), "utf8");
  assert.equal(src.includes("SHEET_EXIT_MS"), false, "ChatHistorySheet must not define SHEET_EXIT_MS");
  assert.equal(src.includes("keepContent"), false, "ChatHistorySheet must not maintain local keepContent state");

  const { ChatHistorySheet } = await server.ssrLoadModule("./src/components/ChatHistorySheet.tsx");
  const { createRoot } = await import("react-dom/client");
  const { act } = React;

  await withStubDom(async (dom) => {
    const container = dom.stubDocument.createElement("div");
    const root = createRoot(container);
    const history = [
      { id: 1, title: "Find 4K sci-fi movies", updated_at: "2026-12-19T12:00:00Z" },
      { id: 2, title: "Fix Greek subtitles", updated_at: "2026-12-19T13:00:00Z" },
    ];

    // Closed initially: nothing rendered in portal.
    await act(async () => {
      root.render(
        React.createElement(ChatHistorySheet, {
          open: false,
          onClose: () => {},
          history,
          conversationId: 1,
          lang: "en",
          onNewChat: () => {},
          onOpenConversation: () => {},
          onRemoveConversation: () => {},
        }),
      );
    });
    assert.equal(dom.findDialog(), null);

    // Open: conversation list is rendered.
    await act(async () => {
      root.render(
        React.createElement(ChatHistorySheet, {
          open: true,
          onClose: () => {},
          history,
          conversationId: 1,
          lang: "en",
          onNewChat: () => {},
          onOpenConversation: () => {},
          onRemoveConversation: () => {},
        }),
      );
    });
    const openDialog = dom.findDialog();
    assert.ok(openDialog);
    assert.ok(openDialog.textContent.includes("Find 4K sci-fi movies"));
    assert.ok(openDialog.textContent.includes("Fix Greek subtitles"));

    // Close: ChatHistorySheet passes null children, but Sheet preserves the conversation list during exit.
    await act(async () => {
      root.render(
        React.createElement(ChatHistorySheet, {
          open: false,
          onClose: () => {},
          history,
          conversationId: 1,
          lang: "en",
          onNewChat: () => {},
          onOpenConversation: () => {},
          onRemoveConversation: () => {},
        }),
      );
    });
    const closingDialog = dom.findDialog();
    assert.ok(closingDialog, "ChatHistorySheet must remain mounted during Sheet exit");
    assert.ok(closingDialog.textContent.includes("Find 4K sci-fi movies"));
    assert.ok(closingDialog.textContent.includes("Fix Greek subtitles"));

    await act(async () => {
      await delay(340);
    });
    assert.equal(dom.findDialog(), null, "ChatHistorySheet must unmount after EXIT_MS");

    await act(async () => {
      root.unmount();
    });
  });
});

test("Sheet caches (min-width: 640px) via change listener, coalesces drag pointermoves into rAF, and cancels pending rAF on release, cancel, and unmount", async () => {
  const { Sheet } = await server.ssrLoadModule("./src/components/Sheet.tsx");
  const { createRoot } = await import("react-dom/client");
  const { act } = React;

  await withStubDom({ isWide: false }, async (dom) => {
    let wideMatches = false;
    let wideMatchMediaCalls = 0;
    const mqlListeners = new Set();
    let nextRafId = 1;
    const activeRafs = new Map();
    let rafScheduled = 0;
    let rafCancelled = 0;

    const prevMatchMedia = dom.stubWindow.matchMedia;
    dom.stubWindow.matchMedia = (query) => {
      if (query.includes("min-width: 640px")) {
        wideMatchMediaCalls += 1;
        return {
          get matches() {
            return wideMatches;
          },
          addEventListener(type, fn) {
            if (type === "change") mqlListeners.add(fn);
          },
          removeEventListener(type, fn) {
            if (type === "change") mqlListeners.delete(fn);
          },
        };
      }
      return prevMatchMedia(query);
    };
    dom.stubWindow.requestAnimationFrame = (cb) => {
      rafScheduled += 1;
      const id = nextRafId++;
      activeRafs.set(id, cb);
      return id;
    };
    dom.stubWindow.cancelAnimationFrame = (id) => {
      if (activeRafs.delete(id)) rafCancelled += 1;
    };
    globalThis.requestAnimationFrame = dom.stubWindow.requestAnimationFrame;
    globalThis.cancelAnimationFrame = dom.stubWindow.cancelAnimationFrame;

    const flushRafs = () => {
      const entries = [...activeRafs.entries()];
      activeRafs.clear();
      for (const [, cb] of entries) cb(performance.now());
    };

    const container = dom.stubDocument.createElement("div");
    const root = createRoot(container);
    let closeCalls = 0;

    await act(async () => {
      root.render(
        React.createElement(
          Sheet,
          {
            open: true,
            onClose: () => {
              closeCalls += 1;
            },
            title: "Coalesced Sheet",
          },
          React.createElement("p", null, "Body"),
        ),
      );
    });

    const dialog = dom.findDialog();
    assert.ok(dialog);
    const dragHandle = dialog.children[0];
    const dragProps = getReactProps(dragHandle);
    assert.equal(wideMatchMediaCalls, 1, "Sheet must query (min-width: 640px) once on mount");
    assert.equal(mqlListeners.size, 1, "Sheet must register a MediaQueryList change listener");

    // 1. Multiple pointermoves coalesce into a single rAF write without calling matchMedia
    rafScheduled = 0;
    rafCancelled = 0;
    activeRafs.clear();
    dragProps.onPointerDown({
      button: 0,
      clientY: 100,
      pointerId: 1,
      target: dragHandle,
      currentTarget: dragHandle,
    });
    assert.equal(wideMatchMediaCalls, 1, "onPointerDown must not call window.matchMedia");
    for (let i = 1; i <= 30; i++) {
      dragProps.onPointerMove({ clientY: 100 + i * 2, pointerId: 1 });
    }
    assert.equal(rafScheduled, 1, "30 pointermove events must schedule only 1 rAF");
    assert.equal(dialog.style.transform, "", "pointermove must not write transform synchronously");

    flushRafs();
    assert.equal(dialog.style.transform, "translateY(60px)", "rAF flush must apply latest offset");

    // 2. Short, low-velocity release snaps back to translateY(0) and cancels any queued rAF
    dragProps.onPointerMove({ clientY: 160, pointerId: 1 });
    assert.equal(activeRafs.size, 1);
    dragProps.onPointerUp({ clientY: 160, pointerId: 1 });
    assert.equal(activeRafs.size, 0, "onPointerUp must cancel pending drag rAF");
    assert.equal(rafCancelled, 1);
    assert.equal(closeCalls, 0);
    assert.equal(dialog.style.transform, "translateY(0)", "short drag must snap back to translateY(0)");

    // 3. pointercancel cancels pending rAF and snaps back without dismissing even past threshold
    dragProps.onPointerDown({
      button: 0,
      clientY: 100,
      pointerId: 2,
      target: dragHandle,
      currentTarget: dragHandle,
    });
    dragProps.onPointerMove({ clientY: 260, pointerId: 2 });
    assert.equal(activeRafs.size, 1);
    dragProps.onPointerCancel({ clientY: 260, pointerId: 2 });
    assert.equal(activeRafs.size, 0, "onPointerCancel must cancel pending drag rAF");
    assert.equal(closeCalls, 0, "onPointerCancel must never dismiss the sheet");

    // 4. MediaQueryList change to wide disables dragging without re-calling matchMedia
    wideMatches = true;
    for (const fn of mqlListeners) fn({ matches: true });
    dragProps.onPointerDown({
      button: 0,
      clientY: 100,
      pointerId: 3,
      target: dragHandle,
      currentTarget: dragHandle,
    });
    dragProps.onPointerMove({ clientY: 200, pointerId: 3 });
    assert.equal(activeRafs.size, 0, "wide viewport cached via change listener must ignore drag");
    assert.equal(wideMatchMediaCalls, 1, "wide viewport check must still not call window.matchMedia");

    // 5. Switch back to narrow, queue a drag rAF, and unmount -> pending rAF must be cancelled
    wideMatches = false;
    for (const fn of mqlListeners) fn({ matches: false });
    dragProps.onPointerDown({
      button: 0,
      clientY: 100,
      pointerId: 4,
      target: dragHandle,
      currentTarget: dragHandle,
    });
    dragProps.onPointerMove({ clientY: 150, pointerId: 4 });
    assert.equal(activeRafs.size, 1);
    await act(async () => {
      root.unmount();
    });
    assert.equal(activeRafs.size, 0, "unmount must cancel pending drag rAF");
    assert.equal(mqlListeners.size, 0, "unmount must remove MediaQueryList change listener");
  });
});
