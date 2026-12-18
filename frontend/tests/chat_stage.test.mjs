import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { createServer } from "vite";

const server = await createServer({
  server: { middlewareMode: true, hmr: false },
  appType: "custom",
  logLevel: "silent",
});

test.after(async () => {
  await server.close();
});

const indexCss = fs.readFileSync("./src/index.css", "utf8");
const chatSrc = fs.readFileSync("./src/pages/Chat.tsx", "utf8");

function cssBlock(selector) {
  const start = indexCss.indexOf(`${selector} {`);
  assert.ok(start !== -1, `Expected CSS rule ${selector}`);
  return indexCss.slice(start, indexCss.indexOf("}", start));
}

test("resolveChatStagePhase maps the request lifecycle onto stage moods", async () => {
  const { resolveChatStagePhase } = await server.ssrLoadModule("./src/hooks/useChatStagePhase.ts");
  assert.equal(resolveChatStagePhase(true, false, false), "thinking");
  assert.equal(resolveChatStagePhase(true, true, false), "answering");
  assert.equal(resolveChatStagePhase(true, false, true), "thinking");
  assert.equal(resolveChatStagePhase(false, true, true), "settling");
  assert.equal(resolveChatStagePhase(false, false, false), "idle");
});

test("ChatStage unmounts while idle and renders a horizon glow with a dot canvas otherwise", async () => {
  const React = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { ChatStage } = await server.ssrLoadModule("./src/components/ChatEffects.tsx");

  assert.equal(renderToStaticMarkup(React.createElement(ChatStage, { phase: "idle", invokeKey: 0 })), "");
  const html = renderToStaticMarkup(React.createElement(ChatStage, { phase: "thinking", invokeKey: 1 }));
  assert.match(html, /class="chat-stage" data-phase="thinking" aria-hidden="true"/);
  assert.equal((html.match(/class="chat-stage-lobe /g) ?? []).length, 5);
  assert.match(html, /<canvas class="chat-stage-dots" aria-hidden="true">/);
  // The old floating blobs, sparks and edge rim are gone.
  assert.doesNotMatch(html, /chat-stage-orb|chat-stage-spark|chat-stage-rim/);
  assert.doesNotMatch(html, /#[0-9a-f]{3,8}\b/i, "stage references palette tokens, not raw hex");
});

test("the dot field swirls, grows from the bottom and fades with the stage level", async () => {
  const { drawChatDots, parseColor, tintTowardWhite, DOT_LEVELS } = await server.ssrLoadModule(
    "./src/utils/chatDots.ts",
  );
  assert.deepEqual(parseColor("#f0c090"), [240, 192, 144]);
  assert.deepEqual(parseColor(" rgb(150 182 221) "), [150, 182, 221]);
  assert.equal(parseColor("nope"), null);
  assert.deepEqual(tintTowardWhite([0, 0, 0], 0.5), [128, 128, 128]);
  assert.deepEqual(DOT_LEVELS, { idle: 0, thinking: 1, answering: 0.42, settling: 0 });

  const palette = [[255, 214, 176], [246, 190, 214], [204, 196, 255]];
  const sink = () => {
    const dots = [];
    return {
      dots,
      fillStyle: "",
      beginPath() {},
      moveTo() {},
      arc(x, y, r) {
        dots.push({ x, y, r });
      },
      fill() {},
    };
  };
  const opts = { pitch: 7, maxRadius: 1.7, palette };
  const full = sink();
  const n = drawChatDots(full, 390, 400, 3, 1, opts);
  assert.equal(n, full.dots.length);
  assert.ok(n > 400, `expected a dense field, got ${n}`);
  // No dots in the top band: the field has no hard top edge.
  assert.ok(full.dots.every((d) => d.y > 400 * 0.08 - 8));
  // Dots near the bottom are larger than dots high up.
  const avg = (list) => list.reduce((acc, d) => acc + d.r, 0) / Math.max(1, list.length);
  assert.ok(avg(full.dots.filter((d) => d.y > 320)) > avg(full.dots.filter((d) => d.y < 160)) * 1.5);
  assert.ok(full.dots.every((d) => d.r <= 1.7 + 1e-9));
  // Dimmer while answering, nothing when the level is zero.
  const dim = sink();
  assert.ok(drawChatDots(dim, 390, 400, 3, 0.42, opts) < n);
  assert.equal(drawChatDots(sink(), 390, 400, 3, 0, opts), 0);
  // The field moves over time.
  const later = sink();
  drawChatDots(later, 390, 400, 6, 1, opts);
  assert.notDeepEqual(later.dots.slice(0, 50), full.dots.slice(0, 50));
});

test("Chat page hosts the stage behind its content and keeps a readability scrim while active", () => {
  assert.match(chatSrc, /className="relative isolate flex h-full[^"]*">\s*<ChatStage phase=\{stagePhase\}/);
  assert.match(chatSrc, /stageActive \? "bg-canvas\/75" : "bg-canvas\/95"/);
  assert.doesNotMatch(chatSrc, /stageActive \? "bg-transparent"/);
  assert.match(chatSrc, /stageActive \? "opacity-80" : "opacity-100"/);
  assert.doesNotMatch(chatSrc, /stageActive \? "opacity-0"/);
  assert.match(cssBlock(".chat-stage"), /z-index:\s*-1/);
  assert.match(cssBlock(".chat-stage"), /pointer-events:\s*none/);
});

test("glow and dot layers use container-relative percentage heights instead of fixed svh", () => {
  const glowBlock = cssBlock(".chat-stage-glow");
  const dotsBlock = cssBlock(".chat-stage-dots");
  assert.doesNotMatch(glowBlock, /\bsvh\b/, ".chat-stage-glow must not use fixed svh");
  assert.doesNotMatch(dotsBlock, /\bsvh\b/, ".chat-stage-dots must not use fixed svh");
  assert.match(glowBlock, /height:\s*min\(56%,\s*520px\)/);
  assert.match(dotsBlock, /height:\s*min\(42%,\s*340px\)/);
});

test("all five lobe radial centers sit strictly below the bottom edge with restrained peak opacities", () => {
  const bottomMatch = /bottom:\s*-(\d+)%/.exec(cssBlock(".chat-stage-lobe"));
  assert.ok(bottomMatch, "Expected negative percentage bottom offset on .chat-stage-lobe");
  const bottomOffset = Number(bottomMatch[1]);

  for (let i = 1; i <= 5; i += 1) {
    const lobe = cssBlock(`.chat-stage-lobe-${i}`);
    const heightMatch = /height:\s*(\d+)%/.exec(lobe);
    assert.ok(heightMatch, `Expected percentage height on .chat-stage-lobe-${i}`);
    const heightPct = Number(heightMatch[1]);
    const centerFromBottom = -bottomOffset + heightPct / 2;
    assert.ok(
      centerFromBottom < 0,
      `lobe ${i} radial center must sit below the bottom edge (got ${centerFromBottom}%)`,
    );

    const peakMatch = /color-mix\(in oklab,[^,]+?([\d.]+)%,\s*transparent\)\s*0%/.exec(lobe);
    assert.ok(peakMatch, `Expected 0% color-mix stop on .chat-stage-lobe-${i}`);
    const peakPct = Number(peakMatch[1]);
    assert.ok(
      peakPct <= 50,
      `lobe ${i} peak opacity (${peakPct}%) must be restrained to prevent near-white clipping`,
    );
  }
});

test("ChatStageDots throttles to <=30fps on mobile viewports and pauses on visibilitychange", async () => {
  const effectsSrc = fs.readFileSync("./src/components/ChatEffects.tsx", "utf8");
  assert.doesNotMatch(effectsSrc, /420_000/, "throttling must not depend on viewport area threshold");
  assert.match(effectsSrc, /visibilitychange/);
  assert.match(effectsSrc, /document\.visibilityState\s*===\s*"hidden"/);

  const { DOT_FRAME_INTERVAL_MS } = await server.ssrLoadModule("./src/components/ChatEffects.tsx");
  assert.ok(
    DOT_FRAME_INTERVAL_MS >= 1000 / 30 - 1e-6,
    `expected frame interval >= 33.33ms, got ${DOT_FRAME_INTERVAL_MS}`,
  );

  // Verify the actual component effect lifecycle by mounting ChatStageDots with minimal DOM stubs.
  const React = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { act } = await import("react");

  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCaf = globalThis.cancelAnimationFrame;
  const prevGetComputedStyle = globalThis.getComputedStyle;
  const prevHtmlElement = globalThis.HTMLElement;
  const prevHtmlIframe = globalThis.HTMLIFrameElement;

  let drawCount = 0;
  let nextRafId = 1;
  const rafQueue = new Map();
  let visibilityState = "visible";
  const docListeners = new Map();

  class StubElement {
    constructor(tag) {
      this.tagName = tag.toUpperCase();
      this.nodeType = 1;
      this.children = [];
      this.childNodes = this.children;
      this.parentNode = null;
      this.ownerDocument = fakeDoc;
      this.style = {};
      this.attributes = {};
      this.clientWidth = 390;
      this.clientHeight = 340;
      this.width = 0;
      this.height = 0;
    }
    setAttribute(k, v) { this.attributes[k] = v; }
    removeAttribute(k) { delete this.attributes[k]; }
    addEventListener() {}
    removeEventListener() {}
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
    getContext() {
      return {
        fillStyle: "",
        setTransform() {},
        clearRect() { drawCount += 1; },
        beginPath() {},
        moveTo() {},
        arc() {},
        fill() {},
      };
    }
  }

  const fakeDoc = {
    nodeType: 9,
    activeElement: null,
    get visibilityState() { return visibilityState; },
    createElement(tag) { return new StubElement(tag); },
    createTextNode(text) { return { nodeType: 3, nodeValue: text, ownerDocument: fakeDoc }; },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn);
    },
    dispatchVisibility(next) {
      visibilityState = next;
      for (const fn of docListeners.get("visibilitychange") ?? []) fn();
    },
  };

  try {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    globalThis.HTMLElement = StubElement;
    globalThis.HTMLIFrameElement = class extends StubElement {};
    globalThis.document = fakeDoc;
    globalThis.window = {
      devicePixelRatio: 2,
      matchMedia: () => ({ matches: false }),
      HTMLElement: StubElement,
      HTMLIFrameElement: globalThis.HTMLIFrameElement,
    };
    globalThis.getComputedStyle = () => ({
      getPropertyValue: () => "#f0c090",
    });
    globalThis.requestAnimationFrame = (cb) => {
      const id = nextRafId++;
      rafQueue.set(id, cb);
      return id;
    };
    globalThis.cancelAnimationFrame = (id) => {
      rafQueue.delete(id);
    };

    const { ChatStageDots } = await server.ssrLoadModule("./src/components/ChatEffects.tsx");
    const container = new StubElement("div");
    const root = createRoot(container);

    await act(async () => {
      root.render(React.createElement(ChatStageDots, { phase: "thinking" }));
    });

    // Simulate 1 full second of 60Hz animation frames on a 390x844 mobile viewport.
    for (let i = 0; i < 60; i += 1) {
      const entries = [...rafQueue.entries()];
      rafQueue.clear();
      const now = i * (1000 / 60);
      for (const [, cb] of entries) cb(now);
    }
    assert.ok(drawCount > 0 && drawCount <= 30, `expected 1..30 draws/sec at 60Hz, got ${drawCount}`);

    // Hide the document: pending rAF must be cancelled immediately.
    fakeDoc.dispatchVisibility("hidden");
    assert.equal(rafQueue.size, 0, "rAF loop must cancel when document becomes hidden");

    // Return to visible: loop resumes and draws again.
    const drawsBeforeResume = drawCount;
    fakeDoc.dispatchVisibility("visible");
    assert.equal(rafQueue.size, 1, "rAF loop must resume when document becomes visible");
    const [resumeCb] = [...rafQueue.values()];
    rafQueue.clear();
    resumeCb(2000);
    assert.equal(drawCount, drawsBeforeResume + 1, "should draw after returning to visible");

    // Unmount: loop cancels and visibilitychange listener is removed.
    await act(async () => {
      root.unmount();
    });
    assert.equal(rafQueue.size, 0, "rAF loop must cancel on unmount");
    fakeDoc.dispatchVisibility("visible");
    assert.equal(rafQueue.size, 0, "rAF loop must not restart after unmount");
  } finally {
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCaf;
    globalThis.getComputedStyle = prevGetComputedStyle;
    globalThis.HTMLElement = prevHtmlElement;
    globalThis.HTMLIFrameElement = prevHtmlIframe;
  }
});

test("stage motion is compositor-only and opt-in under prefers-reduced-motion", () => {
  const start = indexCss.indexOf("/* --- Immersive chat stage");
  const end = indexCss.indexOf("/* Inset grouped list", start);
  const stageCss = indexCss.slice(start, end);
  assert.ok(start !== -1 && end > start);

  const motionBlockStart = stageCss.indexOf("@media (prefers-reduced-motion: no-preference)");
  assert.ok(motionBlockStart !== -1);
  const outsideMotion = stageCss.slice(0, motionBlockStart);
  assert.doesNotMatch(outsideMotion, /animation:/, "stage animations must be opt-in");

  // Lights are flat ellipses centred below the screen with a soft falloff.
  assert.match(cssBlock(".chat-stage-lobe"), /bottom:\s*-\d+%/);
  for (let i = 1; i <= 5; i += 1) {
    const lobe = cssBlock(`.chat-stage-lobe-${i}`);
    assert.ok((lobe.match(/color-mix\(in oklab/g) ?? []).length >= 6, `lobe ${i} needs a gradual falloff`);
  }
  assert.match(cssBlock(".chat-stage-glow"), /mask-image:\s*linear-gradient/);

  for (const name of ["chat-glow-swell", "chat-glow-breathe", "chat-lobe-a", "chat-lobe-b", "chat-lobe-c", "chat-stage-in"]) {
    const kf = new RegExp(`@keyframes ${name} \\{([\\s\\S]*?)\\n  \\}`).exec(indexCss);
    assert.ok(kf, `missing @keyframes ${name}`);
    const props = [...kf[1].matchAll(/^\s*([a-z-]+):/gm)].map((m) => m[1]);
    for (const prop of props) {
      assert.ok(["transform", "opacity"].includes(prop), `non-compositor property in ${name}: ${prop}`);
    }
  }
  assert.doesNotMatch(stageCss, /backdrop-filter|filter:\s*blur/);
  // The old swirling blobs, sparks and dot rows are gone for good.
  assert.doesNotMatch(indexCss, /chat-stage-orb|chat-spark-rise|swirl-dot|chat-aura-orb|chat-top-ribbon/);
});
