import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { createRoot } from "react-dom/client";
import { createServer } from "vite";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const server = await createServer({
  server: { middlewareMode: true, hmr: false },
  appType: "custom",
  logLevel: "silent",
});

test.after(async () => {
  await server.close();
});

const { drawChatDots, createChatDotsScratch, DOT_LEVELS } = await server.ssrLoadModule(
  "./src/utils/chatDots.ts",
);
const { getPrefersReducedMotion, usePrefersReducedMotion } = await server.ssrLoadModule(
  "./src/hooks/usePrefersReducedMotion.ts",
);
const { ChatStageDots } = await server.ssrLoadModule("./src/components/ChatEffects.tsx");
const { useSmoothReveal } = await server.ssrLoadModule("./src/hooks/useSmoothReveal.ts");

const TAU = Math.PI * 2;

/**
 * Exact baseline implementation of drawChatDots before buffer reuse / hoisting,
 * used to verify identical dot count, coordinates, radii, and quantized fills.
 */
function baselineDrawChatDots(ctx, width, height, timeSec, level, { pitch, maxRadius, palette }) {
  if (level <= 0.01 || width <= 0 || height <= 0 || palette.length < 2) return 0;
  const t = timeSec;
  const vx0 = width * (0.3 + 0.18 * Math.sin(t * 0.21));
  const vx1 = width * (0.72 + 0.16 * Math.sin(t * 0.17 + 2));
  const vy0 = height * (0.72 + 0.08 * Math.sin(t * 0.3));
  const vy1 = height * (0.66 + 0.1 * Math.cos(t * 0.26));
  const spin0 = 0.9 + 0.35 * Math.sin(t * 0.5);
  const spin1 = -(0.9 + 0.35 * Math.sin(t * 0.5 + 1));
  const r2 = (Math.min(width, 520) * 0.42) ** 2;
  const rowStep = pitch * 0.866;
  const span = palette.length - 1;
  const buckets = new Map();
  let count = 0;

  for (let gy = 0, row = 0; gy < height + pitch; gy += rowStep, row += 1) {
    const ey = gy / height;
    const env = Math.pow(Math.max(0, (ey - 0.08) / 0.92), 1.9);
    if (env < 0.015) continue;
    const rippleX = 3 * Math.sin(gy * 0.045 + t * 0.9);
    for (let gx = (row % 2) * pitch * 0.5; gx < width + pitch; gx += pitch) {
      let x = gx;
      let y = gy;
      let dx = x - vx0;
      let dy = y - vy0;
      let a = spin0 * Math.exp(-(dx * dx + dy * dy) / r2);
      let c = Math.cos(a);
      let s = Math.sin(a);
      x = vx0 + dx * c - dy * s;
      y = vy0 + dx * s + dy * c;
      dx = x - vx1;
      dy = y - vy1;
      a = spin1 * Math.exp(-(dx * dx + dy * dy) / r2);
      c = Math.cos(a);
      s = Math.sin(a);
      x = vx1 + dx * c - dy * s + rippleX;
      y = vy1 + dx * s + dy * c + 2.5 * Math.cos(gx * 0.04 - t * 0.7);

      const n =
        0.5 + 0.25 * Math.sin(gx * 0.021 + t * 0.8) + 0.25 * Math.sin(gy * 0.033 - t * 0.6 + gx * 0.008);
      const edge = Math.max(Math.abs(gx / width - 0.5) * 2 - 0.55, 0) / 0.45;
      const side = edge * edge * Math.min(1, ey * 1.6) * 0.4;
      const intensity = Math.min(1, (env * (0.45 + 0.75 * n) + side) * level);
      const r = maxRadius * intensity;
      if (r < 0.28) continue;

      const pos = (((gx / width) * span * 0.75 + t * 0.06) % span + span) % span;
      const i0 = Math.floor(pos);
      const f = pos - i0;
      const c0 = palette[i0];
      const c1 = palette[Math.min(span, i0 + 1)];
      const q = (v) => (Math.round(v) >> 3) << 3;
      const alpha = Math.round((0.18 + 0.62 * intensity) * 20) / 20;
      const key = `rgba(${q(c0[0] + (c1[0] - c0[0]) * f)},${q(c0[1] + (c1[1] - c0[1]) * f)},${q(
        c0[2] + (c1[2] - c0[2]) * f,
      )},${alpha})`;
      let bucket = buckets.get(key);
      if (!bucket) {
        bucket = [];
        buckets.set(key, bucket);
      }
      bucket.push(x, y, r);
      count += 1;
    }
  }

  for (const [fill, bucket] of buckets) {
    ctx.fillStyle = fill;
    ctx.beginPath();
    for (let i = 0; i < bucket.length; i += 3) {
      ctx.moveTo(bucket[i] + bucket[i + 2], bucket[i + 1]);
      ctx.arc(bucket[i], bucket[i + 1], bucket[i + 2], 0, TAU);
    }
    ctx.fill();
  }
  return count;
}

function createRecordingSink() {
  const batches = [];
  let current = null;
  return {
    batches,
    fillStyle: "",
    beginPath() {
      current = { fillStyle: this.fillStyle, dots: [] };
    },
    moveTo() {},
    arc(x, y, r) {
      current.dots.push([x, y, r]);
    },
    fill() {
      batches.push(current);
      current = null;
    },
  };
}

test("drawChatDots matches baseline dot count, coordinates, radii, and quantized fill styles", () => {
  const palette = [
    [255, 214, 176],
    [246, 190, 214],
    [204, 196, 255],
    [168, 212, 245],
    [255, 200, 160],
  ];
  const cases = [
    { width: 390, height: 400, timeSec: 3, level: 1, pitch: 7, maxRadius: 1.7 },
    { width: 390, height: 400, timeSec: 4, level: 0.42, pitch: 7, maxRadius: 1.7 },
    { width: 1280, height: 420, timeSec: 12.5, level: 1, pitch: 8, maxRadius: 1.9 },
  ];

  const scratch = createChatDotsScratch();
  for (const c of cases) {
    const opts = { pitch: c.pitch, maxRadius: c.maxRadius, palette };
    const expectedSink = createRecordingSink();
    const actualSink = createRecordingSink();
    const expectedCount = baselineDrawChatDots(expectedSink, c.width, c.height, c.timeSec, c.level, opts);
    const actualCount = drawChatDots(actualSink, c.width, c.height, c.timeSec, c.level, opts, scratch);

    assert.equal(actualCount, expectedCount, `dot count mismatch for ${c.width}x${c.height}`);
    assert.equal(actualSink.batches.length, expectedSink.batches.length, "bucket count mismatch");
    for (let b = 0; b < expectedSink.batches.length; b += 1) {
      const eb = expectedSink.batches[b];
      const ab = actualSink.batches[b];
      assert.equal(ab.fillStyle, eb.fillStyle, `fillStyle mismatch at batch ${b}`);
      assert.equal(ab.dots.length, eb.dots.length, `dot count mismatch at batch ${b}`);
      for (let i = 0; i < eb.dots.length; i += 1) {
        assert.ok(Math.abs(ab.dots[i][0] - eb.dots[i][0]) < 1e-9, `x mismatch at batch ${b} dot ${i}`);
        assert.ok(Math.abs(ab.dots[i][1] - eb.dots[i][1]) < 1e-9, `y mismatch at batch ${b} dot ${i}`);
        assert.ok(Math.abs(ab.dots[i][2] - eb.dots[i][2]) < 1e-9, `r mismatch at batch ${b} dot ${i}`);
      }
    }
  }
});

test("drawChatDots reuses scratch buffers and cached fill styles with zero steady-state buffer allocations", () => {
  const palette = [
    [255, 214, 176],
    [246, 190, 214],
    [204, 196, 255],
  ];
  const opts = { pitch: 7, maxRadius: 1.7, palette };
  const scratch = createChatDotsScratch();
  const seenFills = [];
  const sink = {
    fillStyle: "",
    beginPath() {},
    moveTo() {},
    arc() {},
    fill() {
      seenFills.push(this.fillStyle);
    },
  };

  // Warmup frame
  const warmupDots = drawChatDots(sink, 390, 400, 4, 1, opts, scratch);
  assert.ok(warmupDots > 400);

  const bucketCountAfterWarmup = scratch.bucketData.length;
  const bucketArrayRefs = scratch.bucketData.slice();
  const fillRefs = scratch.bucketFills.slice();
  const colGx0Ref = scratch.colGx0;
  const colRgb0Ref = scratch.colRgb0;
  const lengthsRef = scratch.bucketLengths;
  const activeRef = scratch.activeBuckets;

  // Steady-state frames at the same time & dimensions must perform zero new bucket or column allocations.
  for (let i = 0; i < 20; i += 1) {
    seenFills.length = 0;
    const count = drawChatDots(sink, 390, 400, 4, 1, opts, scratch);
    assert.equal(count, warmupDots);
    assert.equal(scratch.bucketData.length, bucketCountAfterWarmup);
    assert.equal(scratch.colGx0, colGx0Ref);
    assert.equal(scratch.colRgb0, colRgb0Ref);
    assert.equal(scratch.bucketLengths, lengthsRef);
    assert.equal(scratch.activeBuckets, activeRef);
    for (let b = 0; b < bucketCountAfterWarmup; b += 1) {
      assert.equal(scratch.bucketData[b], bucketArrayRefs[b]);
      assert.equal(scratch.bucketFills[b], fillRefs[b]);
      assert.equal(scratch.bucketLengths[b], 0, "bucket length must reset to 0 after draw");
    }
    for (const fill of seenFills) {
      assert.ok(fillRefs.includes(fill), `expected cached fill string, got ${fill}`);
    }
  }

  // Scratch bucket lengths still reset if ctx.fill() throws.
  const throwingSink = {
    fillStyle: "",
    beginPath() {},
    moveTo() {},
    arc() {},
    fill() {
      throw new Error("boom");
    },
  };
  assert.throws(() => drawChatDots(throwingSink, 390, 400, 4, 1, opts, scratch), /boom/);
  for (let b = 0; b < scratch.bucketData.length; b += 1) {
    assert.equal(scratch.bucketLengths[b], 0);
  }
});

/**
 * Minimal browser-like DOM/Canvas/rAF/ResizeObserver/matchMedia harness so we
 * can mount real React components (`ChatStageDots` and `useSmoothReveal`) in
 * `node --test` without external DOM packages.
 */
function createDomHarness({ initialReduced = false, initialWidth = 390, initialHeight = 400 } = {}) {
  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    ResizeObserver: globalThis.ResizeObserver,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    getComputedStyle: globalThis.getComputedStyle,
    HTMLElement: globalThis.HTMLElement,
    HTMLIFrameElement: globalThis.HTMLIFrameElement,
    Node: globalThis.Node,
  };
  class FakeHTMLElement {}
  class FakeHTMLIFrameElement extends FakeHTMLElement {}

  let hidden = false;
  const docListeners = new Map();
  let mediaMatches = initialReduced;
  const mediaListeners = new Set();
  let nextRafId = 1;
  const rafQueue = new Map();
  let rafScheduledCount = 0;
  let rafCancelledCount = 0;
  let roInstances = [];
  let clientWidthReads = 0;
  let clientHeightReads = 0;
  let canvasWidth = initialWidth;
  let canvasHeight = initialHeight;

  const drawStats = { clearCount: 0, fillCount: 0, arcCount: 0 };

  function makeNode(tagName) {
    const children = [];
    const attrs = new Map();
    const listeners = new Map();
    const node = {
      nodeType: 1,
      nodeName: tagName.toUpperCase(),
      tagName: tagName.toUpperCase(),
      namespaceURI: "http://www.w3.org/1999/xhtml",
      childNodes: children,
      children,
      parentNode: null,
      style: {},
      ownerDocument: null,
      width: 0,
      height: 0,
      get firstChild() {
        return children[0] ?? null;
      },
      get lastChild() {
        return children[children.length - 1] ?? null;
      },
      get nextSibling() {
        if (!this.parentNode) return null;
        const idx = this.parentNode.childNodes.indexOf(this);
        return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
      },
      appendChild(child) {
        if (child.parentNode) child.parentNode.removeChild(child);
        child.parentNode = this;
        children.push(child);
        return child;
      },
      insertBefore(child, before) {
        if (!before) return this.appendChild(child);
        if (child.parentNode) child.parentNode.removeChild(child);
        const idx = children.indexOf(before);
        child.parentNode = this;
        children.splice(idx >= 0 ? idx : children.length, 0, child);
        return child;
      },
      removeChild(child) {
        const idx = children.indexOf(child);
        if (idx >= 0) children.splice(idx, 1);
        child.parentNode = null;
        return child;
      },
      setAttribute(k, v) {
        attrs.set(k, String(v));
      },
      getAttribute(k) {
        return attrs.get(k) ?? null;
      },
      removeAttribute(k) {
        attrs.delete(k);
      },
      addEventListener(type, fn) {
        let set = listeners.get(type);
        if (!set) {
          set = new Set();
          listeners.set(type, set);
        }
        set.add(fn);
      },
      removeEventListener(type, fn) {
        listeners.get(type)?.delete(fn);
      },
      get textContent() {
        return children.map((c) => c.textContent ?? c.nodeValue ?? "").join("");
      },
      set textContent(v) {
        children.length = 0;
        if (v !== "") {
          children.push(makeTextNode(String(v)));
        }
      },
    };

    if (tagName.toLowerCase() === "canvas") {
      Object.defineProperty(node, "clientWidth", {
        get() {
          clientWidthReads += 1;
          return canvasWidth;
        },
      });
      Object.defineProperty(node, "clientHeight", {
        get() {
          clientHeightReads += 1;
          return canvasHeight;
        },
      });
      const ctx = {
        fillStyle: "",
        setTransform() {},
        clearRect() {
          drawStats.clearCount += 1;
        },
        beginPath() {},
        moveTo() {},
        arc() {
          drawStats.arcCount += 1;
        },
        fill() {
          drawStats.fillCount += 1;
        },
      };
      node.getContext = (type) => (type === "2d" ? ctx : null);
    }

    return node;
  }

  function makeTextNode(text) {
    return {
      nodeType: 3,
      nodeName: "#text",
      nodeValue: text,
      data: text,
      parentNode: null,
      ownerDocument: null,
    };
  }

  const fakeDocument = {
    nodeType: 9,
    nodeName: "#document",
    activeElement: null,
    get hidden() {
      return hidden;
    },
    createElement(tag) {
      const el = makeNode(tag);
      el.ownerDocument = fakeDocument;
      return el;
    },
    createElementNS(_ns, tag) {
      return this.createElement(tag);
    },
    createTextNode(text) {
      const n = makeTextNode(text);
      n.ownerDocument = fakeDocument;
      return n;
    },
    addEventListener(type, fn) {
      let set = docListeners.get(type);
      if (!set) {
        set = new Set();
        docListeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn);
    },
    dispatchVisibilityChange(nextHidden) {
      hidden = nextHidden;
      for (const fn of [...(docListeners.get("visibilitychange") ?? [])]) {
        fn({ type: "visibilitychange" });
      }
    },
    documentElement: null,
    body: null,
  };
  fakeDocument.documentElement = fakeDocument.createElement("html");
  fakeDocument.body = fakeDocument.createElement("body");
  fakeDocument.defaultView = null;

  const mediaQueryList = {
    media: "(prefers-reduced-motion: reduce)",
    get matches() {
      return mediaMatches;
    },
    addEventListener(type, fn) {
      if (type === "change") mediaListeners.add(fn);
    },
    removeEventListener(type, fn) {
      if (type === "change") mediaListeners.delete(fn);
    },
    dispatchChange(nextMatches) {
      mediaMatches = nextMatches;
      for (const fn of [...mediaListeners]) {
        fn({ matches: nextMatches, media: this.media });
      }
    },
  };

  class FakeResizeObserver {
    constructor(cb) {
      this.cb = cb;
      this.observed = new Set();
      this.disconnected = false;
      roInstances.push(this);
    }
    observe(el) {
      this.observed.add(el);
    }
    unobserve(el) {
      this.observed.delete(el);
    }
    disconnect() {
      this.disconnected = true;
      this.observed.clear();
    }
    trigger(width, height) {
      canvasWidth = width;
      canvasHeight = height;
      if (this.disconnected) return;
      this.cb([{ contentRect: { width, height } }]);
    }
  }

  const fakeRaf = (cb) => {
    const id = nextRafId++;
    rafScheduledCount += 1;
    rafQueue.set(id, cb);
    return id;
  };
  const fakeCancelRaf = (id) => {
    if (rafQueue.delete(id)) {
      rafCancelledCount += 1;
    }
  };

  const fakeWindow = {
    document: fakeDocument,
    devicePixelRatio: 1,
    matchMedia: () => mediaQueryList,
    requestAnimationFrame: fakeRaf,
    cancelAnimationFrame: fakeCancelRaf,
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    addEventListener() {},
    removeEventListener() {},
    getComputedStyle: () => ({
      getPropertyValue(prop) {
        const map = {
          "--color-accent-glow": "#ffb870",
          "--color-headline-to": "#f6bed6",
          "--color-violet": "#ccc4ff",
          "--color-info": "#a8d4f5",
          "--color-accent-grad-from": "#ffc8a0",
        };
        return map[prop] ?? "";
      },
    }),
  };
  fakeDocument.defaultView = fakeWindow;

  globalThis.window = fakeWindow;
  globalThis.document = fakeDocument;
  globalThis.ResizeObserver = FakeResizeObserver;
  globalThis.requestAnimationFrame = fakeRaf;
  globalThis.cancelAnimationFrame = fakeCancelRaf;
  globalThis.getComputedStyle = fakeWindow.getComputedStyle;
  globalThis.HTMLElement = FakeHTMLElement;
  globalThis.HTMLIFrameElement = FakeHTMLIFrameElement;
  globalThis.Node = { ELEMENT_NODE: 1, TEXT_NODE: 3, DOCUMENT_NODE: 9 };
  fakeWindow.HTMLElement = FakeHTMLElement;
  fakeWindow.HTMLIFrameElement = FakeHTMLIFrameElement;

  return {
    document: fakeDocument,
    mediaQueryList,
    mediaListeners,
    docListeners,
    drawStats,
    get roInstances() {
      return roInstances;
    },
    get pendingRafCount() {
      return rafQueue.size;
    },
    get rafScheduledCount() {
      return rafScheduledCount;
    },
    get rafCancelledCount() {
      return rafCancelledCount;
    },
    get clientWidthReads() {
      return clientWidthReads;
    },
    get clientHeightReads() {
      return clientHeightReads;
    },
    stepFrame(now) {
      const entries = [...rafQueue.entries()];
      rafQueue.clear();
      for (const [, cb] of entries) {
        cb(now);
      }
    },
    createContainer() {
      return fakeDocument.createElement("div");
    },
    restore() {
      globalThis.window = saved.window;
      globalThis.document = saved.document;
      globalThis.ResizeObserver = saved.ResizeObserver;
      globalThis.requestAnimationFrame = saved.requestAnimationFrame;
      globalThis.cancelAnimationFrame = saved.cancelAnimationFrame;
      globalThis.getComputedStyle = saved.getComputedStyle;
      globalThis.HTMLElement = saved.HTMLElement;
      globalThis.HTMLIFrameElement = saved.HTMLIFrameElement;
      globalThis.Node = saved.Node;
    },
  };
}

test("getPrefersReducedMotion guards against missing window.matchMedia", () => {
  const savedWindow = globalThis.window;
  try {
    globalThis.window = undefined;
    assert.equal(getPrefersReducedMotion(), false);
    globalThis.window = {};
    assert.equal(getPrefersReducedMotion(), false);
  } finally {
    globalThis.window = savedWindow;
  }
});

test("ChatStageDots caches layout via ResizeObserver, pauses on hidden/0x0, stops on settling fade-out, and reacts live to reduced motion", async () => {
  const env = createDomHarness({ initialReduced: false, initialWidth: 390, initialHeight: 400 });
  const container = env.createContainer();
  const root = createRoot(container);

  try {
    await React.act(async () => {
      root.render(React.createElement(ChatStageDots, { phase: "thinking" }));
    });

    // Should schedule one rAF and read initial clientWidth/clientHeight once on mount.
    assert.equal(env.pendingRafCount, 1);
    const initialWReads = env.clientWidthReads;
    const initialHReads = env.clientHeightReads;
    assert.equal(initialWReads, 1);
    assert.equal(initialHReads, 1);

    // Run several animation frames: must NOT read clientWidth/clientHeight again!
    for (let i = 0; i < 10; i += 1) {
      env.stepFrame(100 + i * 16);
    }
    assert.equal(env.clientWidthReads, initialWReads, "must not read clientWidth during rAF");
    assert.equal(env.clientHeightReads, initialHReads, "must not read clientHeight during rAF");
    assert.ok(env.drawStats.arcCount > 0, "expected dots to be drawn");
    assert.equal(env.pendingRafCount, 1);

    // 1. Visibility gating: document.hidden = true cancels rAF and schedules no frames.
    const scheduledBeforeHide = env.rafScheduledCount;
    env.document.dispatchVisibilityChange(true);
    assert.equal(env.pendingRafCount, 0, "must cancel pending rAF when document becomes hidden");
    assert.equal(env.rafScheduledCount, scheduledBeforeHide);

    // Returning to visible resumes rAF.
    env.document.dispatchVisibilityChange(false);
    assert.equal(env.pendingRafCount, 1, "must resume rAF when document becomes visible");

    // 2. Zero-size gating via ResizeObserver: 0x0 cancels rAF and schedules no frames.
    const ro = env.roInstances[env.roInstances.length - 1];
    assert.ok(ro, "expected ResizeObserver instance");
    const scheduledBeforeZero = env.rafScheduledCount;
    ro.trigger(0, 0);
    assert.equal(env.pendingRafCount, 0, "must cancel pending rAF on 0x0 resize");
    assert.equal(env.rafScheduledCount, scheduledBeforeZero);

    // Restoring non-zero size resumes rAF.
    ro.trigger(390, 400);
    assert.equal(env.pendingRafCount, 1, "must resume rAF when resized back to non-zero");

    // 3. Settling phase stops rAF once level fades to <= 0.01.
    await React.act(async () => {
      root.render(React.createElement(ChatStageDots, { phase: "settling" }));
    });
    let t = 200;
    let steps = 0;
    while (env.pendingRafCount > 0 && steps < 400) {
      t += 16;
      env.stepFrame(t);
      steps += 1;
    }
    assert.equal(env.pendingRafCount, 0, "must stop scheduling rAF once settling fades level to 0");
    assert.ok(steps > 0 && steps < 400, `expected fade to converge, took ${steps} frames`);

    // Returning to thinking wakes up the loop again.
    await React.act(async () => {
      root.render(React.createElement(ChatStageDots, { phase: "thinking" }));
    });
    assert.equal(env.pendingRafCount, 1, "must restart rAF if phase becomes active again");

    // 4. Live prefers-reduced-motion toggle: immediately cancels rAF and draws 1 static frame.
    const clearsBeforeToggle = env.drawStats.clearCount;
    const arcsBeforeToggle = env.drawStats.arcCount;
    await React.act(async () => {
      env.mediaQueryList.dispatchChange(true);
    });
    assert.equal(env.pendingRafCount, 0, "must cancel active rAF on reduced motion toggle");
    assert.equal(env.drawStats.clearCount, clearsBeforeToggle + 1, "must draw one static frame");
    assert.ok(env.drawStats.arcCount > arcsBeforeToggle, "static frame must render dots");

    // Toggling reduced motion back off resumes animation.
    await React.act(async () => {
      env.mediaQueryList.dispatchChange(false);
    });
    assert.equal(env.pendingRafCount, 1, "must resume rAF when reduced motion turns off");

    // 5. Cleanup on unmount.
    await React.act(async () => {
      root.unmount();
    });
    assert.equal(env.pendingRafCount, 0);
    assert.equal(env.mediaListeners.size, 0, "must remove matchMedia listener on unmount");
    assert.equal(env.docListeners.get("visibilitychange")?.size ?? 0, 0, "must remove visibilitychange listener");
    assert.ok(env.roInstances.every((instance) => instance.disconnected), "must disconnect ResizeObserver");
  } finally {
    env.restore();
  }
});

test("useSmoothReveal cancels rAF and reveals full streamed text immediately on live reduced-motion toggle", async () => {
  const env = createDomHarness({ initialReduced: false });
  const container = env.createContainer();
  const root = createRoot(container);
  let latest = null;

  function Harness({ text, streaming }) {
    latest = useSmoothReveal(text, streaming);
    return React.createElement("span", null, latest.shown);
  }

  const fullText = "One two three four five six seven eight nine ten eleven twelve.";

  try {
    await React.act(async () => {
      root.render(React.createElement(Harness, { text: fullText, streaming: true }));
    });

    assert.equal(latest.shown, "", "starts empty while streaming without reduced motion");
    assert.equal(latest.revealing, true);
    assert.equal(env.pendingRafCount, 1, "schedules rAF loop to advance words");

    // Advance one frame: partially revealed, loop still active.
    await React.act(async () => {
      env.stepFrame(100);
    });
    assert.ok(latest.shown.length < fullText.length, "only partial text revealed after one frame");
    assert.equal(env.pendingRafCount, 1);

    // Toggle reduced motion on live: rAF must cancel immediately and full text must appear.
    await React.act(async () => {
      env.mediaQueryList.dispatchChange(true);
    });
    assert.equal(env.pendingRafCount, 0, "must cancel active rAF immediately on reduced motion");
    assert.equal(latest.shown, fullText, "must reveal full streamed text immediately");
    assert.equal(latest.revealing, true, "revealing tracks streaming while still streaming");

    // Unmount cleans up media query listener.
    await React.act(async () => {
      root.unmount();
    });
    assert.equal(env.mediaListeners.size, 0, "must clean up matchMedia listener on unmount");
  } finally {
    env.restore();
  }
});
