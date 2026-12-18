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

test("easeDotLevel is frame-rate-independent and clamps large delta-time spikes", async () => {
  const { easeDotLevel, MAX_DOT_DT_SEC } = await server.ssrLoadModule("./src/utils/chatDots.ts");

  // One 60Hz frame should match two 120Hz frames.
  const one60 = easeDotLevel(0, 1, 1 / 60);
  const two120 = easeDotLevel(easeDotLevel(0, 1, 1 / 120), 1, 1 / 120);
  assert.ok(Math.abs(one60 - two120) < 1e-9, `expected 60Hz (${one60}) === 2x120Hz (${two120})`);
  // Matches the previous 60Hz * 0.035 feel closely.
  assert.ok(Math.abs(one60 - 0.035) < 0.002, `expected ~0.035 at 60Hz, got ${one60}`);

  // Huge dt after resuming from background is clamped to MAX_DOT_DT_SEC.
  assert.equal(easeDotLevel(0.2, 1, 10), easeDotLevel(0.2, 1, MAX_DOT_DT_SEC));
  assert.equal(easeDotLevel(0.5, 1, 0), 0.5);
  assert.equal(easeDotLevel(0.5, 1, -1), 0.5);
});

test("getDotFieldOptions lowers mobile grid density while keeping a rich halftone field", async () => {
  const { drawChatDots, getDotFieldOptions } = await server.ssrLoadModule("./src/utils/chatDots.ts");
  const palette = [[255, 214, 176], [246, 190, 214], [204, 196, 255]];
  const mobileOpts = getDotFieldOptions(390, palette);
  const desktopOpts = getDotFieldOptions(1024, palette);
  assert.ok(mobileOpts.pitch > desktopOpts.pitch, "narrow viewports should use wider pitch to reduce dot work");

  let count = 0;
  const sink = {
    fillStyle: "",
    beginPath() {},
    moveTo() {},
    arc() {
      count += 1;
    },
    fill() {},
  };
  const drawn = drawChatDots(sink, 390, 420, 3, 1, mobileOpts);
  assert.equal(drawn, count);
  assert.ok(drawn > 400 && drawn < 1800, `expected balanced mobile dot count, got ${drawn}`);
});

test("ChatStageDots pauses when hidden/zero-sized/off-screen and redraws on resize under reduced motion", () => {
  const effectsSrc = fs.readFileSync("./src/components/ChatEffects.tsx", "utf8");
  const dotsStart = effectsSrc.indexOf("export function ChatStageDots");
  const dotsEnd = effectsSrc.indexOf("export function ChatStage(", dotsStart);
  const dotsSrc = effectsSrc.slice(dotsStart, dotsEnd);
  assert.ok(dotsStart !== -1 && dotsEnd > dotsStart);

  // Lifecycle pause/resume guards.
  assert.match(dotsSrc, /visibilitychange/);
  assert.match(dotsSrc, /document\.hidden/);
  assert.match(dotsSrc, /new ResizeObserver\(/);
  assert.match(dotsSrc, /new IntersectionObserver\(/);
  assert.match(dotsSrc, /cancelAnimationFrame\(/);
  // Delta-time easing replaces frame-rate-dependent * 0.035.
  assert.match(dotsSrc, /easeDotLevel\(/);
  assert.doesNotMatch(dotsSrc, /\*\s*0\.035/);
  // Reduced-motion branch attaches a ResizeObserver to redraw on orientation/viewport resize.
  const reducedBranch = dotsSrc.slice(dotsSrc.indexOf("if (reduced)"), dotsSrc.indexOf("let docVisible"));
  assert.match(reducedBranch, /new ResizeObserver\(/);
});
