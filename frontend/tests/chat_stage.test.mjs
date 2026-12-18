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

test("Chat page hosts the stage behind its content and clears the composer bar while active", () => {
  assert.match(chatSrc, /className="relative isolate flex h-full[^"]*">\s*<ChatStage phase=\{stagePhase\}/);
  assert.match(chatSrc, /stageActive \? "bg-transparent" : "bg-canvas\/95"/);
  assert.match(cssBlock(".chat-stage"), /z-index:\s*-1/);
  assert.match(cssBlock(".chat-stage"), /pointer-events:\s*none/);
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

test("ChatPage forwards its active visibility flag to ChatStage", () => {
  assert.match(chatSrc, /<ChatStage phase=\{stagePhase\} invokeKey=\{stageInvokeKey\} active=\{active\} \/>/);
});

test("drawChatDots stays at or below 40 fill buckets across viewports and batches via Path2D on CanvasRenderingContext2D", async () => {
  const { drawChatDots, tintTowardWhite } = await server.ssrLoadModule("./src/utils/chatDots.ts");
  const palette = [
    tintTowardWhite([240, 192, 144], 0.45),
    tintTowardWhite([232, 152, 174], 0.45),
    tintTowardWhite([178, 158, 240], 0.45),
    tintTowardWhite([150, 182, 221], 0.45),
    tintTowardWhite([245, 168, 120], 0.45),
  ];
  const viewports = [
    { width: 390, height: 420, pitch: 7, maxRadius: 1.7 },
    { width: 990, height: 420, pitch: 8, maxRadius: 1.9 },
    { width: 1440, height: 420, pitch: 8, maxRadius: 1.9 },
    { width: 1920, height: 420, pitch: 8, maxRadius: 1.9 },
  ];

  for (const vp of viewports) {
    let fills = 0;
    const sink = {
      fillStyle: "",
      beginPath() {},
      moveTo() {},
      arc() {},
      fill() {
        fills += 1;
      },
    };
    const drawn = drawChatDots(sink, vp.width, vp.height, 2.5, 1, {
      pitch: vp.pitch,
      maxRadius: vp.maxRadius,
      palette,
    });
    assert.ok(drawn > 1000, `expected dense dot field at ${vp.width}x${vp.height}, got ${drawn}`);
    assert.ok(fills > 0 && fills <= 40, `expected <= 40 fill buckets at ${vp.width}x${vp.height}, got ${fills}`);
  }

  // Verify Path2D batching when drawing to a CanvasRenderingContext2D instance.
  const prevPath2D = globalThis.Path2D;
  const prevCtx2D = globalThis.CanvasRenderingContext2D;
  try {
    class FakePath2D {
      arcs = 0;
      moveTo() {}
      arc() {
        this.arcs += 1;
      }
    }
    class FakeCtx2D {
      fillStyle = "";
      filledPaths = [];
      beginPathCalls = 0;
      beginPath() {
        this.beginPathCalls += 1;
      }
      moveTo() {}
      arc() {}
      fill(path) {
        this.filledPaths.push({ fillStyle: this.fillStyle, path });
      }
    }
    globalThis.Path2D = FakePath2D;
    globalThis.CanvasRenderingContext2D = FakeCtx2D;

    const ctx2d = new FakeCtx2D();
    const drawn = drawChatDots(ctx2d, 390, 420, 2.5, 1, {
      pitch: 7,
      maxRadius: 1.7,
      palette,
    });
    assert.equal(ctx2d.beginPathCalls, 0, "Path2D path should not call ctx.beginPath()");
    assert.ok(ctx2d.filledPaths.length > 0 && ctx2d.filledPaths.length <= 40);
    assert.ok(ctx2d.filledPaths.every((entry) => entry.path instanceof FakePath2D));
    const totalArcs = ctx2d.filledPaths.reduce((sum, entry) => sum + entry.path.arcs, 0);
    assert.equal(totalArcs, drawn);
  } finally {
    globalThis.Path2D = prevPath2D;
    globalThis.CanvasRenderingContext2D = prevCtx2D;
  }
});

test("ChatStageDots caches dimensions with ResizeObserver, pauses when inactive or hidden, and cleans up", async () => {
  const { createChatStageDotsController } = await server.ssrLoadModule("./src/components/ChatEffects.tsx");
  const palette = [
    [255, 214, 176],
    [246, 190, 214],
    [204, 196, 255],
  ];

  const prevRAF = globalThis.requestAnimationFrame;
  const prevCancelRAF = globalThis.cancelAnimationFrame;
  const prevRO = globalThis.ResizeObserver;
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;

  try {
    let nextRafId = 1;
    const rafQueue = new Map();
    const cancelledIds = [];
    let rafScheduleCount = 0;
    globalThis.requestAnimationFrame = (cb) => {
      const id = nextRafId++;
      rafScheduleCount += 1;
      rafQueue.set(id, cb);
      return id;
    };
    globalThis.cancelAnimationFrame = (id) => {
      cancelledIds.push(id);
      rafQueue.delete(id);
    };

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
    globalThis.ResizeObserver = FakeResizeObserver;

    const docListeners = new Map();
    let visibilityState = "visible";
    globalThis.document = {
      get visibilityState() {
        return visibilityState;
      },
      addEventListener(type, fn) {
        docListeners.set(type, fn);
      },
      removeEventListener(type, fn) {
        if (docListeners.get(type) === fn) docListeners.delete(type);
      },
    };
    globalThis.window = { devicePixelRatio: 1 };

    let layoutReads = 0;
    const makeCanvas = (w, h) => ({
      width: 0,
      height: 0,
      get clientWidth() {
        layoutReads += 1;
        return w;
      },
      get clientHeight() {
        layoutReads += 1;
        return h;
      },
    });
    const makeCtx = () => ({
      fillStyle: "",
      draws: 0,
      setTransform() {},
      clearRect() {
        this.draws += 1;
      },
      beginPath() {},
      moveTo() {},
      arc() {},
      fill() {},
    });

    // 1. Active & visible: measures once on mount, never inside rAF frames.
    const canvas = makeCanvas(390, 420);
    const ctx = makeCtx();
    const ctrl = createChatStageDotsController(canvas, ctx, {
      initialPhase: "thinking",
      initialActive: true,
      palette,
      reduced: false,
    });
    assert.equal(layoutReads, 2, "should read clientWidth and clientHeight exactly once on mount");
    assert.equal(rafQueue.size, 1, "should schedule initial animation frame when active and visible");

    // Step 3 frames and verify zero additional layout reads.
    for (let i = 0; i < 3; i += 1) {
      const [[id, cb]] = rafQueue.entries();
      rafQueue.delete(id);
      cb(100 + i * 16);
    }
    assert.equal(layoutReads, 2, "must not read clientWidth/clientHeight inside draw or loop");
    assert.equal(ctx.draws, 3);

    // 2. Inactive pauses the loop immediately.
    ctrl.setActive(false);
    assert.equal(rafQueue.size, 0, "pausing active must cancel pending rAF");
    assert.ok(cancelledIds.length >= 1);

    // Returning active resumes the loop.
    ctrl.setActive(true);
    assert.equal(rafQueue.size, 1, "returning active must resume rAF");

    // 3. Document hidden pauses the loop; visible resumes it.
    visibilityState = "hidden";
    docListeners.get("visibilitychange")?.();
    assert.equal(rafQueue.size, 0, "hidden document must cancel pending rAF");

    visibilityState = "visible";
    docListeners.get("visibilitychange")?.();
    assert.equal(rafQueue.size, 1, "visible document must resume rAF");

    // 4. ResizeObserver updates cached dimensions to 0 -> pauses, then back -> resumes without layout reads.
    roCallback([{ contentRect: { width: 0, height: 0 } }]);
    assert.equal(rafQueue.size, 0, "zero cached dimensions must pause rAF");
    roCallback([{ contentRect: { width: 800, height: 420 } }]);
    assert.equal(canvas.width, 800);
    assert.equal(canvas.height, 420);
    assert.equal(rafQueue.size, 1, "non-zero resize must resume rAF");
    assert.equal(layoutReads, 2, "ResizeObserver must update cached size without reading clientWidth/clientHeight");

    // 5. Dispose cleans up rAF, ResizeObserver, and visibilitychange listener.
    ctrl.dispose();
    assert.equal(rafQueue.size, 0);
    assert.equal(roDisconnected, true);
    assert.equal(docListeners.size, 0);

    // 6. Mounting while inactive schedules zero animation frames.
    rafScheduleCount = 0;
    const inactiveCtrl = createChatStageDotsController(makeCanvas(390, 420), makeCtx(), {
      initialPhase: "thinking",
      initialActive: false,
      palette,
      reduced: false,
    });
    assert.equal(rafScheduleCount, 0, "inactive mount must schedule zero animation frames");
    inactiveCtrl.dispose();

    // 7. Reduced motion draws a single still frame on mount, phase change, and resize without scheduling rAF.
    rafScheduleCount = 0;
    const reducedCtx = makeCtx();
    const reducedCtrl = createChatStageDotsController(makeCanvas(390, 420), reducedCtx, {
      initialPhase: "thinking",
      initialActive: true,
      palette,
      reduced: true,
    });
    assert.equal(rafScheduleCount, 0, "reduced motion must never schedule rAF");
    assert.equal(reducedCtx.draws, 1, "reduced motion draws once on mount");
    reducedCtrl.setPhase("answering");
    assert.equal(reducedCtx.draws, 2, "reduced motion redraws on phase change");
    roCallback([{ contentRect: { width: 640, height: 420 } }]);
    assert.equal(reducedCtx.draws, 3, "reduced motion redraws once on resize");
    assert.equal(rafScheduleCount, 0);
    reducedCtrl.dispose();
  } finally {
    globalThis.requestAnimationFrame = prevRAF;
    globalThis.cancelAnimationFrame = prevCancelRAF;
    globalThis.ResizeObserver = prevRO;
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }
});
