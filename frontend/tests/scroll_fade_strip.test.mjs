import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import React, { act } from "react";
import i18next from "i18next";
import { I18nextProvider } from "react-i18next";
import { createServer } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.resolve(__dirname, "../src");

function readSrc(relPath) {
  return fs.readFileSync(path.join(srcDir, relPath), "utf8");
}

test("ScrollFadeStrip encapsulates scroll-fade overlays, observers, and ARIA passthrough", () => {
  const strip = readSrc("components/ScrollFadeStrip.tsx");
  const hook = readSrc("hooks/useScrollFade.ts");
  const overlays = readSrc("components/ScrollFadeOverlays.tsx");

  assert.match(strip, /\buseScrollFade\(/, "ScrollFadeStrip must delegate observer lifecycle to useScrollFade");
  assert.match(strip, /<ScrollFadeOverlays\b/, "ScrollFadeStrip must render shared ScrollFadeOverlays");
  assert.match(hook, /new ResizeObserver\(/, "useScrollFade must observe container size changes");
  assert.match(hook, /new MutationObserver\(/, "useScrollFade must observe child/text mutations");
  assert.match(strip, /i18n\.language/, "ScrollFadeStrip must react to active language changes");
  assert.match(strip, /\{\.\.\.rest\}/, "ScrollFadeStrip must forward HTML/ARIA attributes to the inner scrolling container");
  assert.match(strip, /-mx-5 sm:-mx-6 lg:-mx-8/, "ScrollFadeStrip must preserve full-bleed mobile gutters");
  assert.match(strip, /overflow-x-auto px-5 scrollbar-none sm:px-6 lg:px-8 -mt-1 pt-1 pb-1/, "ScrollFadeStrip must preserve hidden scrollbar, horizontal padding, and focus-ring block padding");
  assert.match(strip, /scrollClassName\?\.includes\("scroll-px-"\)/, "ScrollFadeStrip must let caller scroll-px-* classes override the default scroll-px-10");
  assert.match(strip, /<ScrollFadeOverlays[\s\S]*?widthClassName="w-5 sm:w-6 lg:w-8"/, "ScrollFadeStrip must pass gutter-matched fade widths to ScrollFadeOverlays");
  assert.match(overlays, /aria-hidden="true"[\s\S]*?data-scroll-fade="left"[\s\S]*?pointer-events-none[\s\S]*?bg-gradient-to-r from-canvas/, "Left fade overlay must be pointer-events-none and aria-hidden");
  assert.match(overlays, /aria-hidden="true"[\s\S]*?data-scroll-fade="right"[\s\S]*?pointer-events-none[\s\S]*?bg-gradient-to-l from-canvas/, "Right fade overlay must be pointer-events-none and aria-hidden");
  assert.match(hook, /\brequestAnimationFrame\(/, "useScrollFade must coalesce layout reads with requestAnimationFrame");
  assert.match(hook, /\bcancelAnimationFrame\(/, "useScrollFade must cancel pending animation frames on unmount");
  assert.doesNotMatch(
    strip,
    /useEffect\([\s\S]*?\},\s*\[[^\]]*\bchildren\b[^\]]*\]\)/,
    "ScrollFadeStrip must not include children in a useEffect dependency array",
  );
});

test("Subtitles Recently Watched shelf cards top-align posters and clamp titles without line-clamp/block conflict", () => {
  const subtitles = readSrc("pages/Subtitles.tsx");

  assert.match(
    subtitles,
    /<ScrollFadeStrip\s+data-no-tab-swipe=""\s+scrollClassName="snap-x snap-mandatory scroll-px-5 items-start gap-2\.5 pb-1\.5 sm:scroll-px-6 lg:scroll-px-8"/,
    "Recently Watched ScrollFadeStrip must align cards to the top edge with gutter-matched snap padding",
  );
  assert.match(
    subtitles,
    /card-interactive group flex w-\[calc\(118px\*var\(--dt,1\)\)\] shrink-0 snap-start flex-col items-stretch justify-start rounded-\[14px\] bg-surface p-2 text-left sm:w-\[calc\(132px\*var\(--dt,1\)\)\]/,
    "Recently Watched card buttons must use flex-col top alignment with Dynamic Type width scaling",
  );
  assert.match(
    subtitles,
    /<span className="mt-2 line-clamp-2 text-footnote font-medium text-label \[overflow-wrap:anywhere\]">\s*\{item\.title\}\s*<\/span>/,
    "Recently Watched card titles must clamp cleanly without display: block",
  );
  assert.doesNotMatch(
    subtitles,
    /\b(?:line-clamp-\d+\s+[^"]*?\bblock\b|\bblock\s+[^"]*?\bline-clamp-\d+)\b/,
    "Subtitles.tsx must not pair line-clamp-* with display: block",
  );
});

/**
 * Lightweight stub DOM + controlled rAF queue so ScrollFadeStrip hooks and
 * scroll/observer interactions can be verified deterministically without jsdom.
 */
function createStripHarness({ withRaf = true } = {}) {
  let nextRafId = 1;
  const rafQueue = new Map();
  let cancelCount = 0;
  const resizeCallbacks = [];
  const mutationCallbacks = [];

  class StubNode {
    constructor(tag = "div") {
      this.tagName = tag.toUpperCase();
      this.nodeName = this.tagName;
      this.nodeType = 1;
      this.style = {};
      this.children = [];
      this.parentNode = null;
      this.isConnected = true;
      this.attributes = new Map();
      this.listeners = new Map();
      this._scrollLeft = 0;
      this._clientWidth = 200;
      this._scrollWidth = 500;
      this.scrollWidthReads = 0;
    }
    get scrollLeft() {
      return this._scrollLeft;
    }
    set scrollLeft(v) {
      this._scrollLeft = v;
    }
    get clientWidth() {
      return this._clientWidth;
    }
    get scrollWidth() {
      this.scrollWidthReads += 1;
      return this._scrollWidth;
    }
    get childNodes() {
      return this.children;
    }
    get firstChild() {
      return this.children[0] ?? null;
    }
    get lastChild() {
      return this.children[this.children.length - 1] ?? null;
    }
    get nextSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.children.indexOf(this);
      return idx >= 0 ? (this.parentNode.children[idx + 1] ?? null) : null;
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
    get className() {
      return this.attributes.get("class") ?? "";
    }
    set className(v) {
      this.attributes.set("class", String(v));
    }
    setAttribute(k, v) {
      this.attributes.set(k, String(v));
    }
    removeAttribute(k) {
      this.attributes.delete(k);
    }
    getAttribute(k) {
      return this.attributes.get(k) ?? null;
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
      if (event.bubbles && this.parentNode) {
        this.parentNode.dispatchEvent(event);
      }
      return true;
    }
  }

  const requestAnimationFrameFn = (cb) => {
    const id = nextRafId++;
    rafQueue.set(id, cb);
    return id;
  };
  const cancelAnimationFrameFn = (id) => {
    if (rafQueue.delete(id)) cancelCount += 1;
  };

  const stubWindow = {
    addEventListener() {},
    removeEventListener() {},
    HTMLElement: StubNode,
    HTMLIFrameElement: class extends StubNode {},
    Element: StubNode,
    Node: StubNode,
    ...(withRaf
      ? {
          requestAnimationFrame: requestAnimationFrameFn,
          cancelAnimationFrame: cancelAnimationFrameFn,
        }
      : {}),
  };

  const stubDocument = {
    nodeType: 9,
    activeElement: null,
    documentElement: new StubNode("html"),
    body: new StubNode("body"),
    createElement(tag) {
      const node = new StubNode(tag);
      node.ownerDocument = stubDocument;
      return node;
    },
    createTextNode(text) {
      return { nodeType: 3, nodeValue: String(text), ownerDocument: stubDocument, parentNode: null };
    },
    addEventListener() {},
    removeEventListener() {},
  };
  stubDocument.defaultView = stubWindow;
  stubWindow.document = stubDocument;

  const saved = {
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    HTMLIFrameElement: globalThis.HTMLIFrameElement,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    ResizeObserver: globalThis.ResizeObserver,
    MutationObserver: globalThis.MutationObserver,
  };

  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.window = stubWindow;
  globalThis.document = stubDocument;
  globalThis.HTMLElement = StubNode;
  globalThis.HTMLIFrameElement = stubWindow.HTMLIFrameElement;
  if (withRaf) {
    globalThis.requestAnimationFrame = requestAnimationFrameFn;
    globalThis.cancelAnimationFrame = cancelAnimationFrameFn;
  } else {
    delete globalThis.requestAnimationFrame;
    delete globalThis.cancelAnimationFrame;
  }
  globalThis.ResizeObserver = class {
    constructor(cb) {
      this._cb = cb;
      resizeCallbacks.push(cb);
    }
    observe() {}
    disconnect() {
      const idx = resizeCallbacks.indexOf(this._cb);
      if (idx !== -1) resizeCallbacks.splice(idx, 1);
    }
  };
  globalThis.MutationObserver = class {
    constructor(cb) {
      this._cb = cb;
      mutationCallbacks.push(cb);
    }
    observe() {}
    disconnect() {
      const idx = mutationCallbacks.indexOf(this._cb);
      if (idx !== -1) mutationCallbacks.splice(idx, 1);
    }
  };

  return {
    stubDocument,
    rafQueue,
    resizeCallbacks,
    mutationCallbacks,
    getCancelCount: () => cancelCount,
    async flushRaf() {
      const entries = [...rafQueue.entries()];
      rafQueue.clear();
      for (const [, cb] of entries) {
        await act(async () => {
          cb(16);
        });
      }
    },
    restore() {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete globalThis[key];
        else globalThis[key] = value;
      }
    },
  };
}

test("ScrollFadeStrip coalesces rapid scroll/observer bursts with rAF and skips reads on unrelated parent re-renders", async () => {
  const harness = createStripHarness({ withRaf: true });
  const server = await createServer({
    server: { middlewareMode: true, hmr: false },
    appType: "custom",
    logLevel: "silent",
  });

  try {
    const { createRoot } = await import("react-dom/client");
    const { ScrollFadeStrip } = await server.ssrLoadModule("./src/components/ScrollFadeStrip.tsx");
    const i18n = i18next.createInstance();
    await i18n.init({ lng: "en", resources: { en: { translation: {} }, el: { translation: {} } } });

    const container = harness.stubDocument.createElement("div");
    const root = createRoot(container);
    let onScrollCalls = 0;

    function Host({ tick }) {
      const pills = ["All", "Movies", "TV"].map((label) =>
        React.createElement("button", { key: label, type: "button" }, label),
      );
      return React.createElement(
        I18nextProvider,
        { i18n },
        React.createElement(
          ScrollFadeStrip,
          {
            "data-tick": tick,
            onScroll: () => {
              onScrollCalls += 1;
            },
          },
          pills,
        ),
      );
    }

    // Initial mount + initial lang effect must coalesce into a single rAF read.
    await act(async () => {
      root.render(React.createElement(Host, { tick: 0 }));
    });
    const outer = container.children[0];
    const scrollEl = outer.children[0];
    const leftFade = outer.children[1];
    const rightFade = outer.children[2];

    assert.equal(scrollEl.scrollWidthReads, 0, "Mount should defer layout read until rAF");
    assert.equal(harness.rafQueue.size, 1, "Mount and lang effect should coalesce into one pending rAF");

    await harness.flushRaf();
    assert.equal(scrollEl.scrollWidthReads, 1, "Initial mount should perform exactly 1 scrollWidth read");
    assert.match(leftFade.className, /\bopacity-0\b/, "Left fade should be hidden at scrollLeft=0");
    assert.match(rightFade.className, /\bopacity-100\b/, "Right fade should be visible when overflowing");

    // 20 rapid scroll events within one animation frame must coalesce into 1 read
    // while keeping onScroll synchronous on every event.
    scrollEl.scrollWidthReads = 0;
    await act(async () => {
      for (let i = 1; i <= 20; i += 1) {
        scrollEl.scrollLeft = i * 10;
        scrollEl.dispatchEvent({ type: "scroll", bubbles: false });
      }
    });
    assert.equal(onScrollCalls, 20, "Caller onScroll must remain synchronous for every scroll event");
    assert.equal(scrollEl.scrollWidthReads, 0, "Scroll burst must not read scrollWidth synchronously");
    assert.equal(harness.rafQueue.size, 1, "Rapid scroll burst must queue at most 1 rAF");

    await harness.flushRaf();
    assert.equal(scrollEl.scrollWidthReads, 1, "Rapid scroll burst must coalesce into 1 scrollWidth read");
    assert.match(leftFade.className, /\bopacity-100\b/, "Left fade should appear after scrolling right");
    assert.match(rightFade.className, /\bopacity-100\b/, "Right fade should stay visible mid-scroll");

    // 10 unrelated parent re-renders passing fresh JSX arrays must trigger 0 layout reads.
    scrollEl.scrollWidthReads = 0;
    for (let i = 1; i <= 10; i += 1) {
      await act(async () => {
        root.render(React.createElement(Host, { tick: i }));
      });
    }
    assert.equal(harness.rafQueue.size, 0, "Unrelated parent re-renders must not schedule rAF");
    await harness.flushRaf();
    assert.equal(scrollEl.scrollWidthReads, 0, "Unrelated parent re-renders must trigger 0 scrollWidth reads");

    // Simultaneous ResizeObserver + MutationObserver + scroll triggers coalesce into 1 read.
    scrollEl.scrollWidthReads = 0;
    await act(async () => {
      for (const cb of harness.resizeCallbacks) cb([]);
      for (const cb of harness.mutationCallbacks) cb([]);
      scrollEl.scrollLeft = 300;
      scrollEl.dispatchEvent({ type: "scroll", bubbles: false });
    });
    assert.equal(harness.rafQueue.size, 1, "Resize + mutation + scroll in one frame must coalesce into 1 rAF");
    await harness.flushRaf();
    assert.equal(scrollEl.scrollWidthReads, 1, "Combined observer/scroll burst must perform 1 scrollWidth read");
    assert.match(rightFade.className, /\bopacity-0\b/, "Right fade should hide at the right edge");

    // Language switch still schedules a re-measure.
    scrollEl.scrollWidthReads = 0;
    await act(async () => {
      await i18n.changeLanguage("el");
    });
    assert.equal(harness.rafQueue.size, 1, "Language change must schedule a rAF re-measure");
    await harness.flushRaf();
    assert.equal(scrollEl.scrollWidthReads, 1, "Language change must trigger 1 scrollWidth read");

    // Unmounting with a pending rAF cancels the frame and performs no post-unmount reads.
    scrollEl.scrollWidthReads = 0;
    await act(async () => {
      scrollEl.scrollLeft = 100;
      scrollEl.dispatchEvent({ type: "scroll", bubbles: false });
    });
    assert.equal(harness.rafQueue.size, 1, "Scroll event before unmount should queue a rAF");
    await act(async () => {
      root.unmount();
    });
    assert.equal(harness.getCancelCount(), 1, "Unmount must cancel any pending rAF");
    assert.equal(harness.rafQueue.size, 0, "No rAF callbacks should remain queued after unmount");
    assert.equal(scrollEl.scrollWidthReads, 0, "No scrollWidth reads should occur on unmount");
  } finally {
    await server.close();
    harness.restore();
  }
});

test("ScrollFadeStrip falls back to synchronous measurement when requestAnimationFrame is unavailable", async () => {
  const harness = createStripHarness({ withRaf: false });
  const server = await createServer({
    server: { middlewareMode: true, hmr: false },
    appType: "custom",
    logLevel: "silent",
  });

  try {
    const { createRoot } = await import("react-dom/client");
    const { ScrollFadeStrip } = await server.ssrLoadModule("./src/components/ScrollFadeStrip.tsx");
    const i18n = i18next.createInstance();
    await i18n.init({ lng: "en", resources: { en: { translation: {} } } });

    const container = harness.stubDocument.createElement("div");
    const root = createRoot(container);

    await act(async () => {
      root.render(
        React.createElement(
          I18nextProvider,
          { i18n },
          React.createElement(ScrollFadeStrip, null, React.createElement("button", { type: "button" }, "All")),
        ),
      );
    });

    const outer = container.children[0];
    const scrollEl = outer.children[0];
    const rightFade = outer.children[2];
    assert.ok(scrollEl.scrollWidthReads >= 1, "Fallback without rAF must still read scrollWidth");
    assert.match(rightFade.className, /\bopacity-100\b/, "Fallback without rAF must still update scroll cues");

    await act(async () => {
      root.unmount();
    });
  } finally {
    await server.close();
    harness.restore();
  }
});

test("Mobile horizontal pill strips use ScrollFadeStrip instead of raw overflow-x-auto containers", () => {
  for (const relPath of [
    "pages/Requests.tsx",
    "pages/Subtitles.tsx",
    "pages/subtitles/SubtitleLibraryPicker.tsx",
    "pages/guides/InteractiveGuideViewer.tsx",
  ]) {
    const content = readSrc(relPath);
    assert.match(
      content,
      /import \{ ScrollFadeStrip \} from "(?:\.\.\/)+components\/ScrollFadeStrip";/,
      `${relPath} must import ScrollFadeStrip`,
    );
    assert.doesNotMatch(
      content,
      /overflow-x-auto/,
      `${relPath} must not render raw overflow-x-auto pill containers`,
    );
  }
  assert.doesNotMatch(
    readSrc("pages/Guides.tsx"),
    /overflow-x-auto/,
    "pages/Guides.tsx must not render raw overflow-x-auto pill containers",
  );

  const subtitles =
    readSrc("pages/Subtitles.tsx") + "\n" + readSrc("pages/subtitles/SubtitleLibraryPicker.tsx");
  const subtitleStripMatches = subtitles.match(/<ScrollFadeStrip\b/g) ?? [];
  // Recently Watched poster shelf + request filter bar + season selector
  assert.equal(
    subtitleStripMatches.length,
    3,
    "Subtitles.tsx + SubtitleLibraryPicker.tsx must wrap the Recently Watched shelf, request filter bar, and season selector with ScrollFadeStrip",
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
  const downloadsTab = readSrc("pages/admin/DownloadsTab.tsx");
  assert.doesNotMatch(
    downloadsTab,
    /break-all/,
    "DownloadsTab.tsx stuck download errors must not use break-all",
  );
  assert.match(
    downloadsTab,
    /break-words font-mono text-caption text-label-3/,
    "DownloadsTab.tsx stuck download errors must use break-words",
  );

  const i18n = readSrc("i18n.ts");
  assert.match(
    i18n,
    /approvalNotesPlaceholder:\s*"Προαιρετική σημείωση…"/,
    "Greek admin.ops.approvalNotesPlaceholder must be shortened to fit 375px inputs",
  );
});
