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

test("ChatStage unmounts while idle and renders a decorative stage otherwise", async () => {
  const React = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { ChatStage } = await server.ssrLoadModule("./src/components/ChatEffects.tsx");

  assert.equal(renderToStaticMarkup(React.createElement(ChatStage, { phase: "idle", invokeKey: 0 })), "");
  const html = renderToStaticMarkup(React.createElement(ChatStage, { phase: "thinking", invokeKey: 1 }));
  assert.match(html, /class="chat-stage" data-phase="thinking" aria-hidden="true"/);
  assert.equal((html.match(/chat-stage-orb /g) ?? []).length, 5);
  assert.ok((html.match(/class="chat-stage-spark"/g) ?? []).length >= 8);
  assert.doesNotMatch(html, /#[0-9a-f]{3,8}\b/i, "sparks reference palette tokens, not raw hex");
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

  // Spatial animations are only attached inside the no-preference block.
  const motionBlockStart = stageCss.indexOf("@media (prefers-reduced-motion: no-preference)");
  assert.ok(motionBlockStart !== -1);
  const outsideMotion = stageCss.slice(0, motionBlockStart);
  for (const name of ["chat-stage-swirl", "chat-stage-orb-", "chat-spark-rise", "chat-spark-sway", "chat-horizon-breathe"]) {
    assert.doesNotMatch(outsideMotion, new RegExp(`animation:\\s*${name}`), `${name} must be opt-in`);
  }
  // Sparks are not rendered at all for reduced-motion users.
  assert.match(cssBlock(".chat-stage-sparks"), /display:\s*none/);

  // Keyframes only touch transform and opacity.
  const keyframes = [...stageCss.matchAll(/@keyframes [\w-]+ \{([\s\S]*?)\n  \}/g)].map((m) => m[1]);
  assert.ok(keyframes.length >= 8);
  for (const body of keyframes) {
    const props = [...body.matchAll(/^\s*([a-z-]+):/gm)].map((m) => m[1]);
    for (const prop of props) {
      assert.ok(["transform", "opacity"].includes(prop), `non-compositor property in stage keyframes: ${prop}`);
    }
  }
  assert.doesNotMatch(stageCss, /backdrop-filter|filter:\s*blur/);
});
