import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { StaticRouter } from "react-router-dom/server.js";
import { createServer } from "vite";

const server = await createServer({
  server: { middlewareMode: true, hmr: false },
  appType: "custom",
  logLevel: "silent",
});
test.after(() => server.close());

const { default: Markdown } = await server.ssrLoadModule("./src/components/Markdown.tsx");
const { advanceWords, countWords } = await server.ssrLoadModule("./src/hooks/useSmoothReveal.ts");
const indexCss = fs.readFileSync("./src/index.css", "utf8");
const chatSrc = fs.readFileSync("./src/pages/ChatThread.tsx", "utf8");

function render(content, props) {
  return renderToStaticMarkup(
    React.createElement(
      StaticRouter,
      { location: "/" },
      React.createElement(Markdown, { compact: true, ...props }, content),
    ),
  );
}

test("advanceWords always stops on a word boundary", () => {
  const text = "Your  movie is\ntranscoding now.";
  assert.equal(text.slice(0, advanceWords(text, 0, 1)), "Your  ");
  assert.equal(text.slice(0, advanceWords(text, 0, 3)), "Your  movie is\n");
  assert.equal(advanceWords(text, 0, 99), text.length);
  assert.equal(advanceWords(text, text.length, 2), text.length);
  assert.equal(countWords(text, 0), 5);
  assert.equal(countWords(text, advanceWords(text, 0, 2)), 3);
  assert.equal(countWords("   ", 0), 0);
});

test("animated streaming Markdown wraps each word and keeps formatting", () => {
  const html = render("Try **Direct Play** or [settings](/settings).\n\nNext", {
    streaming: true,
    animate: true,
  });
  assert.match(html, /^<div class="prose-hub prose-chat prose-reveal">/);
  assert.match(html, /<strong><span class="chat-word">Direct<\/span> <span class="chat-word">Play<\/span><\/strong>/);
  assert.match(html, /<a href="\/settings"><span class="chat-word">settings<\/span><\/a>/);
  assert.match(html, /<span class="chat-word">Next<\/span>/);
});

test("finished Markdown renders plain text with no word spans", () => {
  const html = render("Try **Direct Play** now.", { streaming: false, animate: false });
  assert.doesNotMatch(html, /chat-word|prose-reveal/);
  assert.match(html, /<strong>Direct Play<\/strong>/);
});

test("MessageBubble reveals streamed text smoothly and crossfades the thinking pill", () => {
  assert.match(chatSrc, /useSmoothReveal\(cleanContent, isStreaming\)/);
  assert.match(chatSrc, /<Markdown compact streaming=\{revealing\} animate=\{revealing\}>\s*\{shownContent\}/);
  assert.match(chatSrc, /usePresence\(thinking && running\.length === 0, 420\)/);
  // Copy waits until the reveal has finished.
  assert.match(chatSrc, /showCopy = Boolean\(cleanContent\) && !revealing/);
});

test("word and pill motion is compositor-friendly and opt-in under reduced motion", () => {
  const blockStart = indexCss.indexOf(".prose-reveal .chat-word {");
  assert.ok(blockStart !== -1);
  const mqStart = indexCss.lastIndexOf("@media (prefers-reduced-motion: no-preference)", blockStart);
  assert.ok(mqStart !== -1 && mqStart < blockStart, "word animation sits inside the no-preference block");
  // No animation is attached to words or the pill sheen outside that block.
  const outside = indexCss.slice(0, mqStart);
  assert.doesNotMatch(outside, /\.chat-word\s*\{[^}]*animation/);

  for (const name of ["chat-word-in", "chat-block-in", "chat-thinking-in", "chat-sparkle-turn"]) {
    const start = indexCss.indexOf(`@keyframes ${name} {`);
    assert.ok(start !== -1, `missing @keyframes ${name}`);
    let depth = 0;
    let end = start;
    for (let i = indexCss.indexOf("{", start); i < indexCss.length; i += 1) {
      if (indexCss[i] === "{") depth += 1;
      if (indexCss[i] === "}") depth -= 1;
      if (depth === 0) {
        end = i;
        break;
      }
    }
    const props = [...indexCss.slice(start, end).matchAll(/([a-z-]+)\s*:/g)].map((m) => m[1]);
    for (const prop of props) {
      assert.ok(["opacity", "transform", "color"].includes(prop), `${name} animates ${prop}`);
    }
  }
});
