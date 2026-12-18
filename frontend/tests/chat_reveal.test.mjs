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
  SMOOTH_REVEAL_BASE_WPS,
  SMOOTH_REVEAL_CATCHUP_S,
  SMOOTH_REVEAL_COMMIT_INTERVAL_MS,
  advanceWords,
  countWords,
  createWordBacklogTracker,
} = await server.ssrLoadModule("./src/hooks/useSmoothReveal.ts");
const indexCss = fs.readFileSync("./src/index.css", "utf8");
const chatSrc = fs.readFileSync("./src/pages/Chat.tsx", "utf8");
const revealSrc = fs.readFileSync("./src/hooks/useSmoothReveal.ts", "utf8");
const markdownSrc = fs.readFileSync("./src/components/Markdown.tsx", "utf8");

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
      assert.ok(["opacity", "transform"].includes(prop), `${name} animates ${prop}`);
    }
  }
});

test("createWordBacklogTracker matches countWords across mid-word appends and replacements", () => {
  const tracker = createWordBacklogTracker();
  const full = "Hello world,  your\nApple\u00a0TV is transcoding **Dune: Part Two** right now.";
  let shownLen = 0;

  // Append in small 3-char chunks (splitting words mid-token) and advance intermittently.
  for (let end = 1; end <= full.length; end += 3) {
    const partial = full.slice(0, end);
    tracker.syncText(partial, shownLen);
    assert.equal(
      tracker.getBacklog(partial, shownLen),
      countWords(partial, shownLen),
      `backlog mismatch at end=${end}, shownLen=${shownLen}`,
    );
    if (end % 9 === 1 && shownLen < partial.length) {
      const next = advanceWords(partial, shownLen, 1);
      tracker.advance(partial, shownLen, next);
      shownLen = next;
      assert.equal(
        tracker.getBacklog(partial, shownLen),
        countWords(partial, shownLen),
        `post-advance backlog mismatch at end=${end}, shownLen=${shownLen}`,
      );
    }
  }

  // Non-append replacement (e.g. retry or edit) resets cleanly.
  const replacement = "Short retry answer.";
  shownLen = 0;
  tracker.syncText(replacement, shownLen);
  assert.equal(tracker.getBacklog(replacement, shownLen), countWords(replacement, shownLen));
  const next = advanceWords(replacement, 0, 2);
  tracker.advance(replacement, 0, next);
  assert.equal(tracker.getBacklog(replacement, next), countWords(replacement, next));
});

test("throttled reveal cadence commits <= 130 times on a 498-word stream without per-frame countWords", () => {
  assert.ok(
    SMOOTH_REVEAL_COMMIT_INTERVAL_MS >= 50 && SMOOTH_REVEAL_COMMIT_INTERVAL_MS <= 64,
    `Expected commit interval in 50-64ms, got ${SMOOTH_REVEAL_COMMIT_INTERVAL_MS}`,
  );
  // Ensure the rAF loop uses the incremental tracker instead of countWords().
  const effectIdx = revealSrc.indexOf("useEffect(() => {");
  const effectBody = revealSrc.slice(effectIdx, revealSrc.indexOf("}, [caughtUp]);", effectIdx));
  assert.doesNotMatch(effectBody, /\bcountWords\(/);

  // Build a 498-word reply streamed over 6.2s at 64ms SSE flushes, draining within ~7.93s (~476 rAF frames).
  const words = Array.from({ length: 498 }, (_, i) => `word${i + 1}`);
  const fullText = words.join(" ");
  const totalStreamMs = 6200;
  const frameMs = 1000 / 60;

  const tracker = createWordBacklogTracker();
  let target = "";
  let shownLen = 0;
  let lastCommit = 0;
  let budget = 0;
  let commits = 0;
  let multiWordCommits = 0;

  for (let now = frameMs; now <= 9000; now += frameMs) {
    // Simulate 64ms SSE flushes feeding words into target.
    const flushedWords = Math.min(
      words.length,
      Math.floor(Math.floor(now / 64) * 64 / totalStreamMs * words.length) + 4,
    );
    const nextTarget =
      flushedWords >= words.length ? fullText : words.slice(0, flushedWords).join(" ");
    if (nextTarget !== target) {
      target = nextTarget;
      tracker.syncText(target, shownLen);
    }

    if (shownLen >= target.length) {
      if (target.length === fullText.length) break;
      continue;
    }

    if (lastCommit !== 0 && now - lastCommit < SMOOTH_REVEAL_COMMIT_INTERVAL_MS) {
      continue;
    }

    const elapsedMs = lastCommit ? now - lastCommit : SMOOTH_REVEAL_COMMIT_INTERVAL_MS;
    const dt =
      elapsedMs > 250
        ? SMOOTH_REVEAL_COMMIT_INTERVAL_MS / 1000
        : Math.min(0.15, elapsedMs / 1000);
    lastCommit = now;

    const backlog = tracker.getBacklog(target, shownLen);
    const wps = Math.max(SMOOTH_REVEAL_BASE_WPS, backlog / SMOOTH_REVEAL_CATCHUP_S);
    budget += wps * dt;
    const whole = Math.floor(budget);
    if (whole > 0) {
      budget -= whole;
      const next = advanceWords(target, shownLen, whole);
      tracker.advance(target, shownLen, next);
      shownLen = next;
      commits += 1;
      if (whole > 1) multiWordCommits += 1;
    }
  }

  assert.equal(shownLen, fullText.length, "Reveal must reach the end of the 498-word reply");
  assert.ok(commits <= 130, `Expected <= 130 reveal commits, got ${commits}`);
  assert.ok(multiWordCommits > 50, `Expected multi-word chunk releases, got ${multiWordCommits}`);
});

test("Markdown defers settle with startTransition and Chat coalesces ResizeObserver pinning", () => {
  assert.match(markdownSrc, /\bstartTransition\(/);
  assert.match(markdownSrc, /\bsplitStreamingMarkdownBlocksIncremental\(/);
  const roStart = chatSrc.indexOf("new ResizeObserver(");
  assert.ok(roStart !== -1);
  const roBlock = chatSrc.slice(Math.max(0, roStart - 400), roStart + 600);
  assert.match(roBlock, /requestAnimationFrame\(/);
  assert.match(roBlock, /cancelAnimationFrame\(/);
});
