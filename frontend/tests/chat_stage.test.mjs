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
  assert.equal((html.match(/class="chat-stage-lobe /g) ?? []).length, 2);
  assert.doesNotMatch(html, /chat-stage-grain/);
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

test("Chat page hosts the stage behind its content and clears the composer bar while active", () => {
  assert.match(chatSrc, /className="relative isolate flex h-full[^"]*">\s*<ChatStage phase=\{stagePhase\} invokeKey=\{stageInvokeKey\} active=\{active\}/);
  assert.match(chatSrc, /stageActive \? "bg-transparent" : "bg-canvas\/95"/);
  assert.match(cssBlock(".chat-stage"), /z-index:\s*-1/);
  assert.match(cssBlock(".chat-stage"), /pointer-events:\s*none/);
});

test("drawChatDots bounds ctx.fill() calls to the quantized bucket cap across viewports", async () => {
  const { drawChatDots, MAX_DOT_BUCKETS } = await server.ssrLoadModule("./src/utils/chatDots.ts");
  assert.equal(MAX_DOT_BUCKETS, 50);

  const palette = [
    [255, 214, 176],
    [246, 190, 214],
    [204, 196, 255],
    [186, 210, 240],
    [250, 198, 170],
  ];

  for (const [width, height, pitch, maxRadius] of [
    [390, 420, 14, 1.9],
    [768, 420, 11, 2.1],
    [990, 420, 11, 2.1],
  ]) {
    let fills = 0;
    const fillStyles = new Set();
    const ctx = {
      fillStyle: "",
      beginPath() {},
      moveTo() {},
      arc() {},
      fill() {
        fills += 1;
        fillStyles.add(this.fillStyle);
      },
    };
    const drawn = drawChatDots(ctx, width, height, 2.5, 1, { pitch, maxRadius, palette });
    assert.ok(drawn > 0, `expected dots at ${width}x${height}`);
    assert.ok(fills > 0 && fills <= MAX_DOT_BUCKETS, `expected <= ${MAX_DOT_BUCKETS} fills at ${width}x${height}, got ${fills}`);
    for (const style of fillStyles) {
      assert.match(String(style), /^rgba\(\d+,\d+,\d+,(0(\.\d+)?|1)\)$/);
    }
  }
});

test("ChatStageDots caches size via ResizeObserver, applies mobile DPR/pitch/20fps caps under 640px, keeps desktop at 30fps, and pauses when settling or inactive", async () => {
  const {
    createChatStageDotsController,
    CHAT_DOTS_FRAME_INTERVAL_MS,
    CHAT_DOTS_MOBILE_FRAME_INTERVAL_MS,
    CHAT_DOTS_MOBILE_BREAKPOINT,
  } = await server.ssrLoadModule("./src/components/ChatEffects.tsx");
  assert.equal(CHAT_DOTS_FRAME_INTERVAL_MS, 33);
  assert.equal(CHAT_DOTS_MOBILE_FRAME_INTERVAL_MS, 50);
  assert.equal(CHAT_DOTS_MOBILE_BREAKPOINT, 640);

  const palette = [
    [255, 214, 176],
    [246, 190, 214],
    [204, 196, 255],
  ];

  let clientWidthReads = 0;
  let clientHeightReads = 0;
  let domW = 390;
  let domH = 420;
  let clearCount = 0;
  let fillCount = 0;
  const ctx = {
    fillStyle: "",
    setTransform() {},
    clearRect() {
      clearCount += 1;
    },
    beginPath() {},
    moveTo() {},
    arc() {},
    fill() {
      fillCount += 1;
    },
  };
  const canvas = {
    width: 0,
    height: 0,
    get clientWidth() {
      clientWidthReads += 1;
      return domW;
    },
    get clientHeight() {
      clientHeightReads += 1;
      return domH;
    },
    getContext() {
      return ctx;
    },
  };

  let now = 1000;
  let nextRafId = 1;
  const rafQueue = new Map();
  let roCallback = null;
  let roDisconnected = false;
  class FakeResizeObserver {
    constructor(cb) {
      roCallback = cb;
    }
    observe() {}
    disconnect() {
      roDisconnected = true;
    }
  }
  let hidden = false;
  let onVisibility = null;

  const controller = createChatStageDotsController(
    canvas,
    { phase: "thinking", active: true },
    {
      reducedMotion: false,
      palette,
      getDevicePixelRatio: () => 2,
      now: () => now,
      requestAnimationFrame: (cb) => {
        const id = nextRafId++;
        rafQueue.set(id, cb);
        return id;
      },
      cancelAnimationFrame: (id) => {
        rafQueue.delete(id);
      },
      ResizeObserverCtor: FakeResizeObserver,
      isDocumentHidden: () => hidden,
      addVisibilityListener: (cb) => {
        onVisibility = cb;
        return () => {
          onVisibility = null;
        };
      },
    },
  );
  assert.ok(controller);
  // Narrow mobile viewport (< 640px) caps canvas DPR to 1.
  assert.equal(canvas.width, 390);
  assert.equal(canvas.height, 420);
  assert.equal(clientWidthReads, 1);
  assert.equal(clientHeightReads, 1);
  assert.equal(rafQueue.size, 1);

  const stepRaf = (ts) => {
    now = ts;
    const entries = [...rafQueue.entries()];
    rafQueue.clear();
    for (const [, cb] of entries) cb(ts);
  };

  // First rAF tick draws immediately without reading layout.
  stepRaf(1016);
  assert.equal(clearCount, 1);
  assert.equal(clientWidthReads, 1);
  assert.equal(clientHeightReads, 1);
  assert.equal(rafQueue.size, 1);

  // Tick 34ms later is skipped on mobile by the 50ms (20fps) timestamp gate.
  stepRaf(1050);
  assert.equal(clearCount, 1);
  assert.equal(clientWidthReads, 1);
  assert.equal(clientHeightReads, 1);

  // Tick 50ms after last draw renders the next mobile frame with zero layout reads.
  stepRaf(1066);
  assert.equal(clearCount, 2);
  assert.equal(clientWidthReads, 1);
  assert.equal(clientHeightReads, 1);

  // ResizeObserver switches to desktop (>= 640px): DPR scales to 2 and cadence becomes 33ms.
  roCallback([{ contentRect: { width: 768, height: 420 } }]);
  assert.equal(canvas.width, 1536);
  assert.equal(canvas.height, 840);
  assert.equal(clearCount, 3);
  assert.equal(clientWidthReads, 1);
  assert.equal(clientHeightReads, 1);

  // Desktop tick 34ms after resize draw renders (33ms cadence).
  stepRaf(1100);
  assert.equal(clearCount, 4);

  // Entering settling cancels rAF and stops redrawing (CSS fades the last frame).
  controller.update({ phase: "settling", active: true });
  assert.equal(rafQueue.size, 0);
  const clearsAtSettling = clearCount;

  // Sending a follow-up while settling restarts the loop immediately.
  controller.update({ phase: "thinking", active: true });
  assert.equal(rafQueue.size, 1);
  stepRaf(1140);
  assert.equal(clearCount, clearsAtSettling + 1);

  // Switching to another tab (active=false) pauses rAF.
  controller.update({ phase: "answering", active: false });
  assert.equal(rafQueue.size, 0);
  const clearsWhileInactive = clearCount;

  // Returning to the chat tab refreshes dimensions and draws immediately (no blank frame).
  domW = 990;
  domH = 420;
  now = 1200;
  controller.update({ phase: "answering", active: true });
  assert.equal(canvas.width, 1980);
  assert.equal(canvas.height, 840);
  assert.equal(clearCount, clearsWhileInactive + 1);
  assert.equal(rafQueue.size, 1);

  // Browser tab hidden pauses rAF; returning visible resumes.
  hidden = true;
  onVisibility();
  assert.equal(rafQueue.size, 0);
  hidden = false;
  now = 1300;
  onVisibility();
  assert.equal(rafQueue.size, 1);
  assert.ok(fillCount > 0);

  controller.destroy();
  assert.equal(rafQueue.size, 0);
  assert.equal(roDisconnected, true);
  assert.equal(onVisibility, null);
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

  // Lights are 2 normal-blended flat ellipses centred below the screen with a soft falloff.
  const lobeBase = cssBlock(".chat-stage-lobe");
  assert.match(lobeBase, /bottom:\s*-\d+%/);
  assert.doesNotMatch(lobeBase, /mix-blend-mode:\s*screen/);
  for (let i = 1; i <= 2; i += 1) {
    const lobe = cssBlock(`.chat-stage-lobe-${i}`);
    assert.ok((lobe.match(/color-mix\(in oklab/g) ?? []).length >= 6, `lobe ${i} needs a gradual falloff`);
  }
  assert.doesNotMatch(indexCss, /\.chat-stage-lobe-[345]\b/);
  assert.doesNotMatch(indexCss, /\.chat-stage-grain\b|feTurbulence/);
  assert.match(cssBlock(".chat-stage-glow"), /mask-image:\s*linear-gradient/);

  for (const name of ["chat-glow-swell", "chat-glow-breathe", "chat-lobe-a", "chat-lobe-b", "chat-stage-in"]) {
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
