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
  clampUnclosedInlineMarkdown,
  INLINE_TOKEN_HOLD_CAP,
  useSmoothReveal,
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

/**
 * Minimal DOM + scheduler harness so `useSmoothReveal` can be exercised with
 * React 18 `createRoot` + `act` in Node without a browser dependency.
 */
function createFakeDomEnv() {
  class FakeNode {
    constructor(nodeType, nodeName) {
      this.nodeType = nodeType;
      this.nodeName = nodeName;
      this.childNodes = [];
      this.parentNode = null;
      this.ownerDocument = null;
      this.style = {};
      this.attributes = new Map();
    }
    appendChild(child) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    }
    insertBefore(child, before) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      const idx = this.childNodes.indexOf(before);
      if (idx === -1) this.childNodes.push(child);
      else this.childNodes.splice(idx, 0, child);
      return child;
    }
    removeChild(child) {
      const idx = this.childNodes.indexOf(child);
      if (idx !== -1) this.childNodes.splice(idx, 1);
      child.parentNode = null;
      return child;
    }
    get firstChild() {
      return this.childNodes[0] ?? null;
    }
    get nextSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx >= 0 ? this.parentNode.childNodes[idx + 1] ?? null : null;
    }
  }
  class FakeElement extends FakeNode {
    constructor(tag) {
      super(1, tag.toUpperCase());
      this.tagName = tag.toUpperCase();
      this.namespaceURI = "http://www.w3.org/1999/xhtml";
    }
    setAttribute(k, v) {
      this.attributes.set(k, String(v));
    }
    removeAttribute(k) {
      this.attributes.delete(k);
    }
    addEventListener() {}
    removeEventListener() {}
  }
  class FakeText extends FakeNode {
    constructor(text) {
      super(3, "#text");
      this.nodeValue = String(text);
    }
  }
  class FakeIFrame extends FakeElement {}

  const fakeDoc = {
    nodeType: 9,
    activeElement: null,
    createElement(tag) {
      const el = new FakeElement(tag);
      el.ownerDocument = fakeDoc;
      return el;
    },
    createElementNS(_ns, tag) {
      return fakeDoc.createElement(tag);
    },
    createTextNode(text) {
      const t = new FakeText(text);
      t.ownerDocument = fakeDoc;
      return t;
    },
    addEventListener() {},
    removeEventListener() {},
  };

  let nextRafId = 1;
  const rafQueue = new Map();
  let nextTimerId = 1;
  const timerQueue = new Map();

  const fakeWin = {
    document: fakeDoc,
    HTMLElement: FakeElement,
    HTMLIFrameElement: FakeIFrame,
    matchMedia: () => ({ matches: false }),
    setTimeout(fn, ms) {
      const id = nextTimerId++;
      timerQueue.set(id, { fn, ms });
      return id;
    },
    clearTimeout(id) {
      timerQueue.delete(id);
    },
    requestAnimationFrame(fn) {
      const id = nextRafId++;
      rafQueue.set(id, fn);
      return id;
    },
    cancelAnimationFrame(id) {
      rafQueue.delete(id);
    },
    addEventListener() {},
    removeEventListener() {},
  };
  fakeDoc.defaultView = fakeWin;

  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    HTMLIFrameElement: globalThis.HTMLIFrameElement,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  };

  Object.assign(globalThis, {
    window: fakeWin,
    document: fakeDoc,
    HTMLElement: FakeElement,
    HTMLIFrameElement: FakeIFrame,
    requestAnimationFrame: fakeWin.requestAnimationFrame,
    cancelAnimationFrame: fakeWin.cancelAnimationFrame,
    IS_REACT_ACT_ENVIRONMENT: true,
  });

  const container = fakeDoc.createElement("div");

  return {
    container,
    rafQueue,
    timerQueue,
    flushRaf(now) {
      const entries = [...rafQueue.entries()];
      rafQueue.clear();
      for (const [, fn] of entries) fn(now);
    },
    flushTimers() {
      const entries = [...timerQueue.entries()];
      timerQueue.clear();
      for (const [, { fn }] of entries) fn();
    },
    restore() {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete globalThis[k];
        else globalThis[k] = v;
      }
    },
  };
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

test("clampUnclosedInlineMarkdown holds incomplete inline tokens while streaming and releases once closed", () => {
  // Bold (**): holds before opener while unclosed, then releases atomically when closed.
  const partialBold = "Try **Direct ";
  const candBold = advanceWords(partialBold, 0, 2);
  assert.equal(partialBold.slice(0, clampUnclosedInlineMarkdown(partialBold, 0, candBold, true)), "Try ");
  assert.equal(clampUnclosedInlineMarkdown(partialBold, 4, candBold, true), 4);

  const closedBold = "Try **Direct Play** now.";
  assert.equal(
    closedBold.slice(0, clampUnclosedInlineMarkdown(closedBold, 4, advanceWords(closedBold, 4, 1), true)),
    "Try **Direct Play** ",
  );

  // Double underscore (__): holds when unclosed, ignores intraword snake__case.
  const partialUnder = "Use __Direct ";
  assert.equal(
    partialUnder.slice(0, clampUnclosedInlineMarkdown(partialUnder, 0, advanceWords(partialUnder, 0, 2), true)),
    "Use ",
  );
  const intraword = "Check snake__case now";
  assert.equal(
    intraword.slice(0, clampUnclosedInlineMarkdown(intraword, 0, advanceWords(intraword, 0, 2), true)),
    "Check snake__case ",
  );

  // Inline code (`...`) with spaces inside.
  const partialCode = "Run `npm run ";
  assert.equal(
    partialCode.slice(0, clampUnclosedInlineMarkdown(partialCode, 0, advanceWords(partialCode, 0, 3), true)),
    "Run ",
  );
  const closedCode = "Run `npm run build` now";
  assert.equal(
    closedCode.slice(0, clampUnclosedInlineMarkdown(closedCode, 4, advanceWords(closedCode, 4, 1), true)),
    "Run `npm run build` ",
  );

  // Strikethrough (~~).
  const partialStrike = "Skip ~~old ";
  assert.equal(
    partialStrike.slice(0, clampUnclosedInlineMarkdown(partialStrike, 0, advanceWords(partialStrike, 0, 2), true)),
    "Skip ",
  );
  const closedStrike = "Skip ~~old way~~ now";
  assert.equal(
    closedStrike.slice(0, clampUnclosedInlineMarkdown(closedStrike, 5, advanceWords(closedStrike, 5, 1), true)),
    "Skip ~~old way~~ ",
  );

  // Links ([label](url)): holds partial label or partial URL, ignores plain [OK] followed by space.
  const partialLink = "Open [Plex Settings](/gui";
  assert.equal(
    partialLink.slice(0, clampUnclosedInlineMarkdown(partialLink, 0, advanceWords(partialLink, 0, 3), true)),
    "Open ",
  );
  const closedLink = "Open [Plex Settings](/guides) now";
  assert.equal(
    closedLink.slice(0, clampUnclosedInlineMarkdown(closedLink, 5, advanceWords(closedLink, 5, 1), true)),
    "Open [Plex Settings](/guides) ",
  );
  const plainBracket = "Status [OK] ready";
  assert.equal(
    plainBracket.slice(0, clampUnclosedInlineMarkdown(plainBracket, 0, advanceWords(plainBracket, 0, 2), true)),
    "Status [OK] ",
  );

  // Nested bold + link releases together once both close.
  const nested = "See **[Direct Play](/settings)** now";
  assert.equal(
    nested.slice(0, clampUnclosedInlineMarkdown(nested, 4, advanceWords(nested, 4, 1), true)),
    "See **[Direct Play](/settings)** ",
  );

  // Fenced code blocks at line start are not held as inline code spans.
  const fence = "```ts\nconst x = 1;\n```";
  assert.equal(
    fence.slice(0, clampUnclosedInlineMarkdown(fence, 0, advanceWords(fence, 0, 1), true)),
    "```ts\n",
  );
});

test("clampUnclosedInlineMarkdown falls back on character cap and end of stream", () => {
  const unclosed = "Check `never closes";
  // End-of-stream fallback releases immediately when streaming is false.
  assert.equal(
    clampUnclosedInlineMarkdown(unclosed, 6, unclosed.length, false),
    unclosed.length,
  );

  // Character cap fallback releases once held span exceeds INLINE_TOKEN_HOLD_CAP.
  const longMalformed = `Check \`${"word ".repeat(Math.ceil(INLINE_TOKEN_HOLD_CAP / 5) + 5)}`;
  assert.ok(longMalformed.length - 6 > INLINE_TOKEN_HOLD_CAP);
  const cand = advanceWords(longMalformed, 6, 2);
  assert.equal(clampUnclosedInlineMarkdown(longMalformed, 6, cand, true), cand);
});

test("useSmoothReveal resets on Retry, snaps immediately on Stop, and holds unclosed inline Markdown", async () => {
  const env = createFakeDomEnv();
  const { createRoot } = await import("react-dom/client");
  const { act } = React;

  let latest = null;
  function Harness({ text, streaming, snap }) {
    latest = useSmoothReveal(text, streaming, { snap });
    return null;
  }

  const root = createRoot(env.container);
  try {
    // 1. Stream with an unclosed inline bold token: holds before `**` until closed.
    act(() => {
      root.render(React.createElement(Harness, { text: "Try **Direct ", streaming: true, snap: false }));
    });
    assert.equal(latest.shown, "");
    assert.equal(latest.revealing, true);

    act(() => {
      env.flushRaf(100);
      env.flushRaf(200);
      env.flushRaf(300);
    });
    assert.equal(latest.shown, "Try ");
    assert.equal(env.rafQueue.size, 0, "rAF pauses while held on unclosed inline token");

    // Closing delimiter arrives -> rAF resumes and releases the complete bold token.
    act(() => {
      root.render(
        React.createElement(Harness, {
          text: "Try **Direct Play** now please",
          streaming: true,
          snap: false,
        }),
      );
    });
    assert.equal(env.rafQueue.size, 1, "rAF resumes once new text arrives");
    act(() => {
      env.flushRaf(400);
      env.flushRaf(500);
      env.flushRaf(600);
    });
    assert.equal(latest.shown, "Try **Direct Play** now please");

    // 2. Retry clears text in place -> shownLen resets to 0 so new reply animates from word 1.
    act(() => {
      root.render(React.createElement(Harness, { text: "", streaming: true, snap: false }));
    });
    assert.equal(latest.shown, "");
    act(() => {
      root.render(
        React.createElement(Harness, {
          text: "Second attempt one two three four five",
          streaming: true,
          snap: false,
        }),
      );
    });
    assert.equal(latest.shown, "", "Retry starts from word 1 rather than reusing old shownLen");
    assert.equal(latest.revealing, true);

    // Advance two frames (partial reveal), then trigger Stop (`snap: true`).
    act(() => {
      env.flushRaf(700);
      env.flushRaf(750);
    });
    assert.ok(latest.shown.length > 0 && latest.shown.length < "Second attempt one two three four five".length);

    // 3. Stop snaps immediately: cancels rAF/linger, shows full text, clears revealing.
    act(() => {
      root.render(
        React.createElement(Harness, {
          text: "Second attempt one two three four five",
          streaming: false,
          snap: true,
        }),
      );
    });
    assert.equal(latest.shown, "Second attempt one two three four five");
    assert.equal(latest.revealing, false);
    assert.equal(env.rafQueue.size, 0, "Stop cancels pending rAF");
    assert.equal(env.timerQueue.size, 0, "Stop skips the 650ms linger timer");

    // 4. Rapid Retry right after Stop clears `snap` and animates from word 1.
    act(() => {
      root.render(React.createElement(Harness, { text: "", streaming: true, snap: false }));
    });
    act(() => {
      root.render(
        React.createElement(Harness, {
          text: "Third attempt starts fresh",
          streaming: true,
          snap: false,
        }),
      );
    });
    assert.equal(latest.shown, "");
    assert.equal(latest.revealing, true);

    // 5. Direct prefix replacement during streaming also resets shownLen to 0.
    act(() => {
      env.flushRaf(800);
      env.flushRaf(860);
    });
    assert.ok(latest.shown.length > 0);
    act(() => {
      root.render(
        React.createElement(Harness, {
          text: "Completely different reply text",
          streaming: true,
          snap: false,
        }),
      );
    });
    assert.equal(latest.shown, "", "prefix change during streaming resets reveal to 0");
  } finally {
    act(() => root.unmount());
    env.restore();
  }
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

test("MessageBubble reveals streamed text smoothly, snaps on Stop, and keeps one stable ThinkingPill wrapper", () => {
  assert.match(
    chatSrc,
    /useSmoothReveal\(cleanContent, isStreaming, \{\s*snap: Boolean\(message\.stopped\),\s*\}\)/,
  );
  assert.match(chatSrc, /<Markdown compact streaming=\{revealing\} animate=\{revealing\}>\s*\{shownContent\}/);
  assert.match(chatSrc, /usePresence\(thinking && running\.length === 0, 420\)/);
  // Single [grid-area:1/1] wrapper keeps the ThinkingPill DOM node mounted across active -> leaving.
  assert.match(
    chatSrc,
    /\{thinkingPill\.mounted && \(\s*<div\s+className=\{`\[grid-area:1\/1\]\$\{thinkingPill\.leaving \? " pointer-events-none" : ""\}`\}\s*>\s*<ThinkingPill[\s\S]*?leaving=\{thinkingPill\.leaving\}[\s\S]*?\/>\s*<\/div>\s*\)\}/,
  );
  assert.equal((chatSrc.match(/<ThinkingPill\b/g) ?? []).length, 1, "only one ThinkingPill JSX node");
  // Stop marks message as stopped; Retry clears it.
  assert.match(chatSrc, /stopped: m\.role === "assistant" \? true : m\.stopped/);
  assert.match(chatSrc, /stopped: false/);
  // Copy waits until the reveal has finished (immediate on Stop).
  assert.match(chatSrc, /showCopy = Boolean\(cleanContent\) && !revealing/);
});

test("word and pill motion is compositor-friendly and opt-in under reduced motion", () => {
  const blockStart = indexCss.indexOf(".prose-reveal .chat-word {");
  assert.ok(blockStart !== -1);
  const mqStart = indexCss.lastIndexOf("@media (prefers-reduced-motion: no-preference)", blockStart);
  assert.ok(mqStart !== -1 && mqStart < blockStart, "word animation sits inside the no-preference block");
  // No animation is attached to words or the pill sheen outside that block,
  // and .chat-thinking-pill[data-leaving] transition/transform is opt-in inside it.
  const outside = indexCss.slice(0, mqStart);
  assert.doesNotMatch(outside, /\.chat-word\s*\{[^}]*animation/);
  assert.doesNotMatch(
    outside,
    /\.chat-thinking-pill\[data-leaving\]\s*\{[^}]*(?:transition|transform)/,
    "thinking pill leaving transition/transform must be opt-in under prefers-reduced-motion: no-preference",
  );
  const inside = indexCss.slice(mqStart);
  assert.match(
    inside,
    /\.chat-thinking-pill\[data-leaving\]\s*\{[^}]*transform:\s*translate3d\(0,\s*-6px,\s*0\)[^}]*transition:/,
  );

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
