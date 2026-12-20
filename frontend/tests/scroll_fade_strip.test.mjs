import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import React from "react";
import i18next from "i18next";
import { I18nextProvider, initReactI18next } from "react-i18next";
import { createServer } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.resolve(__dirname, "../src");

function readSrc(relPath) {
  return fs.readFileSync(path.join(srcDir, relPath), "utf8");
}

test("ScrollFadeStrip encapsulates scroll-fade overlays, observers, and ARIA passthrough", () => {
  const strip = readSrc("components/ScrollFadeStrip.tsx");

  assert.match(strip, /new ResizeObserver\(/, "ScrollFadeStrip must observe container size changes");
  assert.match(strip, /new MutationObserver\(/, "ScrollFadeStrip must observe child/text mutations");
  assert.match(strip, /i18n\.language/, "ScrollFadeStrip must react to active language changes");
  assert.match(strip, /\{\.\.\.rest\}/, "ScrollFadeStrip must forward HTML/ARIA attributes to the inner scrolling container");
  assert.match(strip, /-mx-5 sm:-mx-6 lg:-mx-8/, "ScrollFadeStrip must preserve full-bleed mobile gutters");
  assert.match(strip, /overflow-x-auto px-5 scrollbar-none sm:px-6 lg:px-8/, "ScrollFadeStrip must preserve hidden scrollbar and horizontal padding");
  assert.match(strip, /aria-hidden="true"[\s\S]*?data-scroll-fade="left"[\s\S]*?pointer-events-none[\s\S]*?bg-gradient-to-r from-canvas/, "Left fade overlay must be pointer-events-none and aria-hidden");
  assert.match(strip, /aria-hidden="true"[\s\S]*?data-scroll-fade="right"[\s\S]*?pointer-events-none[\s\S]*?bg-gradient-to-l from-canvas/, "Right fade overlay must be pointer-events-none and aria-hidden");
});

test("Mobile horizontal pill strips use ScrollFadeStrip instead of raw overflow-x-auto containers", () => {
  for (const relPath of [
    "pages/Requests.tsx",
    "pages/Subtitles.tsx",
    "pages/Guides.tsx",
  ]) {
    const content = readSrc(relPath);
    assert.match(
      content,
      /import \{ ScrollFadeStrip \} from "\.\.\/components\/ScrollFadeStrip";/,
      `${relPath} must import ScrollFadeStrip`,
    );
    assert.doesNotMatch(
      content,
      /overflow-x-auto/,
      `${relPath} must not render raw overflow-x-auto pill containers`,
    );
  }

  const subtitles = readSrc("pages/Subtitles.tsx");
  const subtitleStripMatches = subtitles.match(/<ScrollFadeStrip\b/g) ?? [];
  assert.equal(
    subtitleStripMatches.length,
    2,
    "Subtitles.tsx must wrap both the season selector and request filter bars with ScrollFadeStrip",
  );

  // Admin.tsx uses a grouped desktop SidebarSlot and wrapping mobile selector
  // rather than a horizontally scrolling pill strip, so it must not have raw overflow-x-auto.
  const admin = readSrc("pages/Admin.tsx");
  assert.doesNotMatch(
    admin,
    /overflow-x-auto/,
    "Admin.tsx must not render raw overflow-x-auto pill containers",
  );
});

test("Admin stuck downloads use break-words and Greek approval placeholder is concise", () => {
  const admin = readSrc("pages/Admin.tsx");
  assert.doesNotMatch(
    admin,
    /break-all/,
    "Admin.tsx stuck download errors must not use break-all",
  );
  assert.match(
    admin,
    /break-words font-mono text-caption text-label-3/,
    "Admin.tsx stuck download errors must use break-words",
  );

  const i18n = readSrc("i18n.ts");
  assert.match(
    i18n,
    /approvalNotesPlaceholder:\s*"Προαιρετική σημείωση…"/,
    "Greek admin.ops.approvalNotesPlaceholder must be shortened to fit 375px inputs",
  );
});

test("ScrollFadeStrip removes children from useEffect dependencies and coalesces reads via requestAnimationFrame", () => {
  const strip = readSrc("components/ScrollFadeStrip.tsx");

  const effectDepMatches = [...strip.matchAll(/useEffect\([\s\S]*?,\s*\[([^\]]*)\]\s*\)/g)];
  assert.ok(effectDepMatches.length >= 2, "ScrollFadeStrip should keep observer and language effects");
  for (const [, deps] of effectDepMatches) {
    assert.doesNotMatch(
      deps,
      /\bchildren\b/,
      `ScrollFadeStrip useEffect dependency array must not include children: [${deps}]`,
    );
  }

  assert.match(strip, /\brequestAnimationFrame\(/, "ScrollFadeStrip must coalesce measurements with requestAnimationFrame");
  assert.match(strip, /\bcancelAnimationFrame\(/, "ScrollFadeStrip must cancel pending animation frames on cleanup");
});

function createInstrumentedDom() {
  const windowListeners = new Map();
  let scrollEl = null;
  let leftFadeEl = null;
  let rightFadeEl = null;
  let scrollLeftVal = 0;
  let clientWidthVal = 300;
  let scrollWidthVal = 900;
  let layoutReadCounts = { scrollLeft: 0, clientWidth: 0, scrollWidth: 0 };
  let resizeCallbacks = [];
  let mutationCallbacks = [];
  let rafIdCounter = 1;
  const rafQueue = new Map();
  let rafScheduledCount = 0;
  const cancelledRafIds = [];
  let resolveFontsReady;
  const fontsReady = new Promise((resolve) => {
    resolveFontsReady = resolve;
  });

  class StubNode {
    constructor(tag = "div") {
      this.tagName = tag.toUpperCase();
      this.nodeType = 1;
      this.children = [];
      this.parentNode = null;
      this.isConnected = true;
      this.attributes = new Map();
      this.listeners = new Map();
      this._className = "";
    }
    get className() {
      return this._className;
    }
    set className(v) {
      this._className = String(v);
      if (this._className.includes("overflow-x-auto")) {
        scrollEl = this;
      }
    }
    setAttribute(k, v) {
      const val = String(v);
      this.attributes.set(k, val);
      if (k === "class" && val.includes("overflow-x-auto")) {
        scrollEl = this;
      }
      if (k === "data-scroll-fade" && val === "left") {
        leftFadeEl = this;
      }
      if (k === "data-scroll-fade" && val === "right") {
        rightFadeEl = this;
      }
    }
    getAttribute(k) {
      return this.attributes.get(k) ?? null;
    }
    removeAttribute(k) {
      this.attributes.delete(k);
    }
    appendChild(child) {
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx !== -1) this.children.splice(idx, 1);
      child.parentNode = null;
      return child;
    }
    insertBefore(child, ref) {
      child.parentNode = this;
      const idx = ref ? this.children.indexOf(ref) : -1;
      if (idx === -1) this.children.push(child);
      else this.children.splice(idx, 0, child);
      return child;
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) {
      this.listeners.get(type)?.delete(fn);
    }
    dispatchEvent(event) {
      event.target = this;
      event.currentTarget = this;
      for (const fn of [...(this.listeners.get(event.type) ?? [])]) {
        fn(event);
      }
      return true;
    }
    get scrollLeft() {
      layoutReadCounts.scrollLeft += 1;
      return scrollLeftVal;
    }
    set scrollLeft(v) {
      scrollLeftVal = v;
    }
    get clientWidth() {
      layoutReadCounts.clientWidth += 1;
      return clientWidthVal;
    }
    get scrollWidth() {
      layoutReadCounts.scrollWidth += 1;
      return scrollWidthVal;
    }
  }

  class MockResizeObserver {
    constructor(cb) {
      this.cb = cb;
    }
    observe() {
      resizeCallbacks.push(this.cb);
    }
    disconnect() {
      resizeCallbacks = resizeCallbacks.filter((c) => c !== this.cb);
    }
  }

  class MockMutationObserver {
    constructor(cb) {
      this.cb = cb;
    }
    observe() {
      mutationCallbacks.push(this.cb);
    }
    disconnect() {
      mutationCallbacks = mutationCallbacks.filter((c) => c !== this.cb);
    }
  }

  const stubWindow = {
    addEventListener(type, fn) {
      if (!windowListeners.has(type)) windowListeners.set(type, new Set());
      windowListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      windowListeners.get(type)?.delete(fn);
    },
    requestAnimationFrame(cb) {
      rafScheduledCount += 1;
      const id = rafIdCounter++;
      rafQueue.set(id, cb);
      return id;
    },
    cancelAnimationFrame(id) {
      if (rafQueue.delete(id)) {
        cancelledRafIds.push(id);
      }
    },
    HTMLElement: StubNode,
    HTMLIFrameElement: class extends StubNode {},
    ResizeObserver: MockResizeObserver,
    MutationObserver: MockMutationObserver,
  };

  const stubDocument = {
    nodeType: 9,
    createElement(tag) {
      const node = new StubNode(tag);
      node.ownerDocument = stubDocument;
      return node;
    },
    createTextNode(text) {
      return { nodeType: 3, nodeValue: String(text), ownerDocument: stubDocument };
    },
    activeElement: null,
    body: new StubNode("body"),
    defaultView: stubWindow,
    fonts: { ready: fontsReady },
    addEventListener() {},
    removeEventListener() {},
  };

  return {
    StubNode,
    stubWindow,
    stubDocument,
    getScrollEl: () => scrollEl,
    getFadeClasses: () => ({
      left: leftFadeEl?.getAttribute("class") || leftFadeEl?.className || "",
      right: rightFadeEl?.getAttribute("class") || rightFadeEl?.className || "",
    }),
    setGeometry: ({ scrollLeft, clientWidth, scrollWidth }) => {
      if (scrollLeft !== undefined) scrollLeftVal = scrollLeft;
      if (clientWidth !== undefined) clientWidthVal = clientWidth;
      if (scrollWidth !== undefined) scrollWidthVal = scrollWidth;
    },
    getCounts: () => ({
      ...layoutReadCounts,
      totalPropReads:
        layoutReadCounts.scrollLeft + layoutReadCounts.clientWidth + layoutReadCounts.scrollWidth,
      rafScheduledCount,
      cancelledRafIds: [...cancelledRafIds],
      pendingRafs: rafQueue.size,
    }),
    resetCounts: () => {
      layoutReadCounts = { scrollLeft: 0, clientWidth: 0, scrollWidth: 0 };
      rafScheduledCount = 0;
      cancelledRafIds.length = 0;
    },
    flushRaf: () => {
      const entries = [...rafQueue.entries()];
      rafQueue.clear();
      for (const [, cb] of entries) cb(16);
    },
    triggerResize: () => {
      for (const cb of [...resizeCallbacks]) cb([]);
    },
    triggerMutation: () => {
      for (const cb of [...mutationCallbacks]) cb([]);
    },
    resolveFonts: () => resolveFontsReady(),
  };
}

test("ScrollFadeStrip avoids layout reads on parent re-renders, coalesces bursts per frame, preserves 2px threshold, and cancels rAF on unmount", async () => {
  const dom = createInstrumentedDom();
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    HTMLIFrameElement: globalThis.HTMLIFrameElement,
    ResizeObserver: globalThis.ResizeObserver,
    MutationObserver: globalThis.MutationObserver,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  };

  globalThis.window = dom.stubWindow;
  globalThis.document = dom.stubDocument;
  globalThis.HTMLElement = dom.StubNode;
  globalThis.HTMLIFrameElement = dom.stubWindow.HTMLIFrameElement;
  globalThis.ResizeObserver = dom.stubWindow.ResizeObserver;
  globalThis.MutationObserver = dom.stubWindow.MutationObserver;
  globalThis.requestAnimationFrame = dom.stubWindow.requestAnimationFrame;
  globalThis.cancelAnimationFrame = dom.stubWindow.cancelAnimationFrame;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;

  const server = await createServer({
    root: path.resolve(__dirname, ".."),
    server: { middlewareMode: true, hmr: false },
    appType: "custom",
    logLevel: "silent",
  });

  try {
    const { ScrollFadeStrip } = await server.ssrLoadModule("./src/components/ScrollFadeStrip.tsx");
    const { createRoot } = await import("react-dom/client");
    const { act } = React;

    const i18n = i18next.createInstance();
    await i18n.use(initReactI18next).init({
      lng: "en",
      resources: { en: { translation: {} }, el: { translation: {} } },
    });

    const container = dom.stubDocument.createElement("div");
    const root = createRoot(container);

    let forwardedScrolls = 0;
    function Parent({ tick }) {
      return React.createElement(
        I18nextProvider,
        { i18n },
        React.createElement(
          ScrollFadeStrip,
          {
            "data-tick": String(tick),
            onScroll: () => {
              forwardedScrolls += 1;
            },
          },
          React.createElement("button", { key: "a" }, "All"),
          React.createElement("button", { key: "b" }, "Pending"),
          React.createElement("button", { key: "c" }, "Completed"),
        ),
      );
    }

    // 1. Mount coalesces initial observer + lang effects into a single rAF.
    await act(async () => {
      root.render(React.createElement(Parent, { tick: 0 }));
    });
    assert.equal(dom.getCounts().totalPropReads, 0, "Mount must not read layout synchronously before rAF");
    assert.equal(dom.getCounts().rafScheduledCount, 1, "Mount + initial lang effect must coalesce into 1 rAF");

    await act(async () => {
      dom.flushRaf();
    });
    assert.equal(dom.getCounts().totalPropReads, 4, "Flushing mount rAF performs exactly 1 geometry read cycle");
    assert.match(dom.getFadeClasses().left, /opacity-0/);
    assert.match(dom.getFadeClasses().right, /opacity-100/);

    // 2. Unrelated parent re-renders with fresh inline JSX children perform 0 layout reads and 0 rAFs.
    dom.resetCounts();
    for (let i = 1; i <= 20; i++) {
      await act(async () => {
        root.render(React.createElement(Parent, { tick: i }));
      });
    }
    assert.equal(dom.getCounts().totalPropReads, 0, "Parent re-renders must trigger 0 synchronous layout reads");
    assert.equal(dom.getCounts().rafScheduledCount, 0, "Parent re-renders must schedule 0 rAF updates");

    // 3. Rapid scroll burst forwards every onScroll synchronously but coalesces reads to 1 rAF.
    const scrollEl = dom.getScrollEl();
    assert.ok(scrollEl, "Inner scroll element must be mounted");
    forwardedScrolls = 0;
    dom.resetCounts();

    await act(async () => {
      for (let i = 1; i <= 15; i++) {
        dom.setGeometry({ scrollLeft: i * 10 });
        scrollEl.dispatchEvent({ type: "scroll", bubbles: false });
      }
    });
    assert.equal(forwardedScrolls, 15, "All scroll events must be forwarded to onScroll");
    assert.equal(dom.getCounts().totalPropReads, 0, "Scroll burst must perform 0 synchronous layout reads");
    assert.equal(dom.getCounts().rafScheduledCount, 1, "Scroll burst in one frame must schedule only 1 rAF");

    await act(async () => {
      dom.flushRaf();
    });
    assert.equal(dom.getCounts().totalPropReads, 4, "Flushing scroll rAF performs exactly 1 geometry read cycle");
    assert.match(dom.getFadeClasses().left, /opacity-100/);
    assert.match(dom.getFadeClasses().right, /opacity-100/);

    // 4. 2px overflow threshold is preserved for both left and right edges.
    dom.resetCounts();
    await act(async () => {
      dom.setGeometry({ scrollLeft: 2, clientWidth: 300, scrollWidth: 900 });
      scrollEl.dispatchEvent({ type: "scroll", bubbles: false });
      dom.flushRaf();
    });
    assert.match(dom.getFadeClasses().left, /opacity-0/, "scrollLeft === 2 stays hidden (<= 2px threshold)");
    assert.match(dom.getFadeClasses().right, /opacity-100/);

    await act(async () => {
      dom.setGeometry({ scrollLeft: 598, clientWidth: 300, scrollWidth: 900 });
      scrollEl.dispatchEvent({ type: "scroll", bubbles: false });
      dom.flushRaf();
    });
    assert.match(dom.getFadeClasses().left, /opacity-100/);
    assert.match(dom.getFadeClasses().right, /opacity-0/, "scrollLeft + clientWidth === scrollWidth - 2 hides right fade");

    // 5. Combined ResizeObserver, MutationObserver, document.fonts.ready, and lang burst coalesces to 1 rAF.
    dom.resetCounts();
    await act(async () => {
      dom.triggerResize();
      dom.triggerMutation();
      dom.resolveFonts();
      await i18n.changeLanguage("el");
    });
    assert.equal(dom.getCounts().totalPropReads, 0, "Observer/font/lang burst must not read layout synchronously");
    assert.equal(dom.getCounts().rafScheduledCount, 1, "Observer/font/lang burst in one frame must coalesce into 1 rAF");

    await act(async () => {
      dom.flushRaf();
    });
    assert.equal(dom.getCounts().totalPropReads, 4, "Flushing combined burst performs exactly 1 geometry read cycle");

    // 6. Unmount cancels any pending rAF handle and performs no layout reads after teardown.
    dom.resetCounts();
    await act(async () => {
      dom.setGeometry({ scrollLeft: 100 });
      scrollEl.dispatchEvent({ type: "scroll", bubbles: false });
    });
    assert.equal(dom.getCounts().pendingRafs, 1, "Pending rAF should be queued before unmount");

    await act(async () => {
      root.unmount();
    });
    assert.equal(dom.getCounts().cancelledRafIds.length, 1, "Unmount must cancel pending rAF handle");
    assert.equal(dom.getCounts().pendingRafs, 0, "No pending rAFs should remain after unmount");

    dom.flushRaf();
    assert.equal(dom.getCounts().totalPropReads, 0, "No layout reads may occur after unmount");
  } finally {
    await server.close();
    globalThis.window = prev.window;
    globalThis.document = prev.document;
    globalThis.HTMLElement = prev.HTMLElement;
    globalThis.HTMLIFrameElement = prev.HTMLIFrameElement;
    globalThis.ResizeObserver = prev.ResizeObserver;
    globalThis.MutationObserver = prev.MutationObserver;
    globalThis.requestAnimationFrame = prev.requestAnimationFrame;
    globalThis.cancelAnimationFrame = prev.cancelAnimationFrame;
    globalThis.IS_REACT_ACT_ENVIRONMENT = prev.IS_REACT_ACT_ENVIRONMENT;
  }
});
