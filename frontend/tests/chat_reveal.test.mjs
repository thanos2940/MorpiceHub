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
const {
  advanceWords,
  countWords,
  createWordCounter,
  syncWordCounter,
  remainingWordCount,
  advanceWordCounter,
} = await server.ssrLoadModule("./src/hooks/useSmoothReveal.ts");
const indexCss = fs.readFileSync("./src/index.css", "utf8");
const chatSrc = fs.readFileSync("./src/pages/Chat.tsx", "utf8");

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

test("chat-word-in animates only compositor-friendly opacity and transform (no color)", () => {
  const start = indexCss.indexOf("@keyframes chat-word-in {");
  assert.ok(start !== -1, "missing @keyframes chat-word-in");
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
  const block = indexCss.slice(start, end);
  const props = [...block.matchAll(/([a-z-]+)\s*:/g)].map((m) => m[1]);
  assert.ok(props.length > 0, "expected animated properties in chat-word-in");
  for (const prop of props) {
    assert.ok(
      prop === "opacity" || prop === "transform",
      `chat-word-in must not animate non-composited property "${prop}"`,
    );
  }
  assert.doesNotMatch(block, /\bcolor\s*:/);
});

test("incremental word counter matches countWords/advanceWords with zero split() allocations and handles replacement", () => {
  const chunks = [
    "Your ",
    "Apple TV 4K is ",
    "transcod",
    "ing Dune\n\nPart ",
    "Two because   ",
    "PGS subtitles are active.",
  ];
  const counter = createWordCounter("", 0);
  let accumulated = "";

  // Spy on String.prototype.split to ensure incremental word counting never falls back to split().
  const origSplit = String.prototype.split;
  let splitCalls = 0;
  String.prototype.split = function (...args) {
    splitCalls += 1;
    return origSplit.apply(this, args);
  };

  try {
    for (const chunk of chunks) {
      accumulated += chunk;
      syncWordCounter(counter, accumulated);
      assert.equal(
        remainingWordCount(counter),
        countWords(accumulated, counter.shownLen),
        `remaining mismatch after appending ${JSON.stringify(chunk)}`,
      );
      // Advance 1 or 2 words per simulated frame
      const expectedNext = advanceWords(accumulated, counter.shownLen, 2);
      const actualNext = advanceWordCounter(counter, 2);
      assert.equal(actualNext, expectedNext);
      assert.equal(
        remainingWordCount(counter),
        countWords(accumulated, counter.shownLen),
        `remaining mismatch after advancing in ${JSON.stringify(accumulated)}`,
      );
    }

    // Drain remaining words one at a time
    while (counter.shownLen < accumulated.length) {
      const expectedNext = advanceWords(accumulated, counter.shownLen, 1);
      const actualNext = advanceWordCounter(counter, 1);
      assert.equal(actualNext, expectedNext);
      assert.equal(remainingWordCount(counter), countWords(accumulated, counter.shownLen));
    }
    assert.equal(remainingWordCount(counter), 0);

    // Mid-stream replacement (retry/edit) resets watermarks safely
    const replacement = "Retry succeeded with Direct Play enabled.";
    syncWordCounter(counter, replacement, 0);
    assert.equal(counter.shownLen, 0);
    assert.equal(remainingWordCount(counter), countWords(replacement, 0));
    advanceWordCounter(counter, 3);
    assert.equal(remainingWordCount(counter), countWords(replacement, counter.shownLen));

    // Shorter replacement clamps shownLen cleanly
    const shorter = "Done.";
    syncWordCounter(counter, shorter);
    assert.equal(counter.shownLen, shorter.length);
    assert.equal(remainingWordCount(counter), 0);

    assert.equal(splitCalls, 0, `Expected zero String.prototype.split calls, got ${splitCalls}`);
  } finally {
    String.prototype.split = origSplit;
  }
});
