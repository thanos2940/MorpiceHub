import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, "..");

globalThis.window ??= globalThis;
globalThis.document ??= {
  hidden: false,
  visibilityState: "visible",
  documentElement: { lang: "en" },
  addEventListener() {},
  removeEventListener() {},
};

const server = await createServer({
  server: { middlewareMode: true, hmr: false },
  appType: "custom",
  logLevel: "silent",
});
test.after(() => server.close());

const { shouldActivateChatThreadOnRoute } = await server.ssrLoadModule("./src/pages/Chat.tsx");
const { ComposerAuraShell } = await server.ssrLoadModule("./src/components/ComposerAuraShell.tsx");

test("shouldActivateChatThreadOnRoute activates ChatThread only for conversation deep links or contextual hand-off state", () => {
  assert.equal(shouldActivateChatThreadOnRoute("", null), false);
  assert.equal(shouldActivateChatThreadOnRoute("?foo=bar", null), false);
  assert.equal(shouldActivateChatThreadOnRoute("?chat=new", null), false);
  assert.equal(shouldActivateChatThreadOnRoute("?chat=invalid", null), false);

  assert.equal(shouldActivateChatThreadOnRoute("?chat=42", null), true);
  assert.equal(shouldActivateChatThreadOnRoute("", { prompt: "Why is it buffering?" }), true);
  assert.equal(shouldActivateChatThreadOnRoute("", { escalate: "Audio out of sync" }), true);
  assert.equal(shouldActivateChatThreadOnRoute("", { attachedStream: { title: "Dune" } }), true);
  assert.equal(shouldActivateChatThreadOnRoute("", { subtitleContext: { id: 1 } }), true);
});

test("ComposerAuraShell is isolated from ChatEffects and chatDots.ts", () => {
  const auraSrc = fs
    .readFileSync(path.join(frontendRoot, "src/components/ComposerAuraShell.tsx"), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/.*$/gm, "");
  assert.doesNotMatch(auraSrc, /chatDots|ChatStage|ThinkingPill|AssistantSparkle/);

  const html = renderToStaticMarkup(
    React.createElement(ComposerAuraShell, { state: "focused" }, React.createElement("span", null, "ok")),
  );
  assert.match(html, /data-chat-state="focused"/);
  assert.match(html, /class="chat-composer-shell"/);
});

test("Chat.tsx landing shell pre-warms ChatThread on focus, input activity, and idle, and passes hand-off to ChatThread", () => {
  const chatSrc = fs.readFileSync(path.join(frontendRoot, "src/pages/Chat.tsx"), "utf8");
  const threadSrc = fs.readFileSync(path.join(frontendRoot, "src/pages/ChatThread.tsx"), "utf8");

  assert.match(chatSrc, /onFocus=\{warmChatThread\}/);
  assert.match(chatSrc, /onInputActivity=\{warmChatThread\}/);
  assert.match(chatSrc, /requestIdleCallback/);
  assert.match(chatSrc, /initialHandoff=\{handoff\}/);
  assert.match(threadSrc, /initialHandoff\s*=\s*null/);
  assert.match(threadSrc, /consumedHandoffRef/);
});

test("built Chat landing shell chunk stays under 15 kB raw, excludes active-thread modules, and is modulepreloaded in dist/index.html", () => {
  const assetsDir = path.join(frontendRoot, "dist/assets");
  const distIndex = path.join(frontendRoot, "dist/index.html");
  if (!fs.existsSync(assetsDir) || !fs.existsSync(distIndex)) return;

  const files = fs.readdirSync(assetsDir);
  const chatChunk = files.find((f) => /^Chat-[^.]+\.js$/.test(f));
  const threadChunk = files.find((f) => /^ChatThread-[^.]+\.js$/.test(f));
  assert.ok(chatChunk, "Expected emitted Chat-*.js landing shell chunk");
  assert.ok(threadChunk, "Expected emitted ChatThread-*.js active-thread chunk");

  const chatPath = path.join(assetsDir, chatChunk);
  const chatSize = fs.statSync(chatPath).size;
  assert.ok(
    chatSize < 15 * 1024,
    `Expected Chat landing shell chunk ${chatChunk} to be < 15 kB raw, got ${(chatSize / 1024).toFixed(2)} kB`,
  );

  const chatCode = fs.readFileSync(chatPath, "utf8");
  for (const forbidden of ["chatDots", "drawChatDots", "useSmoothReveal", "chatScrollFollow", "MessageBubble"]) {
    assert.equal(
      chatCode.includes(forbidden),
      false,
      `Chat landing chunk ${chatChunk} must not contain ${forbidden}`,
    );
  }

  const indexHtml = fs.readFileSync(distIndex, "utf8");
  const base = process.env.VITE_BASE_PATH || "/hub/";
  const normalizedBase = base.endsWith("/") ? base : `${base}/`;
  const expectedHref = `${normalizedBase}assets/${chatChunk}`;
  assert.ok(
    indexHtml.includes(`rel="modulepreload"`) && indexHtml.includes(expectedHref),
    `Expected dist/index.html to modulepreload ${expectedHref}`,
  );
});
