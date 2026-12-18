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
  SMOOTH_REVEAL_LINGER_MS,
} = await server.ssrLoadModule("./src/hooks/useSmoothReveal.ts");
const { balanceStreamingInlineMarkdown } = await server.ssrLoadModule(
  "./src/utils/balanceInlineMarkdown.ts",
);
const indexCss = fs.readFileSync("./src/index.css", "utf8");
const chatSrc = fs.readFileSync("./src/pages/Chat.tsx", "utf8");

// Minimal React 18 hook test harness (zero external dependencies)
const ReactInternals = React.__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED;

function depsChanged(prev, next) {
  if (!prev || !next) return true;
  if (prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

function renderHook(hookFn, initialProps) {
  const states = [];
  const effects = [];
  const effectSlots = new Map();
  let props = initialProps;
  let cursor = 0;
  let result;
  let unmounted = false;

  const dispatcher = {
    useState(initial) {
      const idx = cursor++;
      if (!(idx in states)) {
        states[idx] = typeof initial === "function" ? initial() : initial;
      }
      const setState = (next) => {
        const value = typeof next === "function" ? next(states[idx]) : next;
        if (!Object.is(value, states[idx])) {
          states[idx] = value;
        }
      };
      return [states[idx], setState];
    },
    useRef(initial) {
      const idx = cursor++;
      if (!(idx in states)) {
        states[idx] = { current: initial };
      }
      return states[idx];
    },
    useCallback(fn, deps) {
      const idx = cursor++;
      const prev = states[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        states[idx] = { fn, deps };
      }
      return states[idx].fn;
    },
    useMemo(factory, deps) {
      const idx = cursor++;
      const prev = states[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        states[idx] = { value: factory(), deps };
      }
      return states[idx].value;
    },
    useEffect(create, deps) {
      const idx = cursor++;
      effects.push({ idx, create, deps });
    },
  };

  function render(nextProps = props) {
    props = nextProps;
    cursor = 0;
    effects.length = 0;
    const prevDispatcher = ReactInternals.ReactCurrentDispatcher.current;
    ReactInternals.ReactCurrentDispatcher.current = dispatcher;
    try {
      result = hookFn(props);
    } finally {
      ReactInternals.ReactCurrentDispatcher.current = prevDispatcher;
    }
    for (const eff of effects) {
      const prev = effectSlots.get(eff.idx);
      if (!prev || depsChanged(prev.deps, eff.deps)) {
        if (typeof prev?.cleanup === "function") prev.cleanup();
        const cleanup = eff.create();
        effectSlots.set(eff.idx, { deps: eff.deps, cleanup });
      }
    }
    return result;
  }

  function unmount() {
    if (unmounted) return;
    unmounted = true;
    for (const slot of effectSlots.values()) {
      if (typeof slot.cleanup === "function") slot.cleanup();
    }
    effectSlots.clear();
  }

  render(initialProps);
  return {
    get current() {
      return result;
    },
    rerender(nextProps) {
      return render(nextProps);
    },
    unmount,
  };
}

function installFakeBrowserTimers({ reducedMotion = false } = {}) {
  const origWindow = globalThis.window;
  const origRaf = globalThis.requestAnimationFrame;
  const origCancelRaf = globalThis.cancelAnimationFrame;

  let nextRafId = 1;
  let nextTimerId = 1;
  const rafs = new Map();
  const timers = new Map();
  const canceledRafs = [];
  const clearedTimers = [];

  const requestAnimationFrame = (cb) => {
    const id = nextRafId++;
    rafs.set(id, cb);
    return id;
  };
  const cancelAnimationFrame = (id) => {
    canceledRafs.push(id);
    rafs.delete(id);
  };
  const setTimeoutFn = (cb, ms) => {
    const id = nextTimerId++;
    timers.set(id, { cb, ms });
    return id;
  };
  const clearTimeoutFn = (id) => {
    clearedTimers.push(id);
    timers.delete(id);
  };

  globalThis.requestAnimationFrame = requestAnimationFrame;
  globalThis.cancelAnimationFrame = cancelAnimationFrame;
  globalThis.window = {
    matchMedia: () => ({ matches: reducedMotion }),
    setTimeout: setTimeoutFn,
    clearTimeout: clearTimeoutFn,
  };

  return {
    rafs,
    timers,
    canceledRafs,
    clearedTimers,
    stepFrame(now) {
      const entries = [...rafs.entries()];
      rafs.clear();
      for (const [, cb] of entries) cb(now);
    },
    flushTimers() {
      const entries = [...timers.entries()];
      timers.clear();
      for (const [, entry] of entries) entry.cb();
    },
    restore() {
      globalThis.window = origWindow;
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCancelRaf;
    },
  };
}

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
    /useSmoothReveal\(cleanContent, isStreaming, \{\s*stopped: Boolean\(message\.stopped\),\s*resetKey: message\.revealGeneration,\s*\}\)/,
  );
  assert.match(chatSrc, /<Markdown compact streaming=\{revealing\} animate=\{revealing\}>\s*\{shownContent\}/);
  assert.match(chatSrc, /usePresence\(thinking && running\.length === 0, 420\)/);
  // Single [grid-area:1/1] wrapper keeps the ThinkingPill DOM node mounted across active -> leaving.
  assert.match(
    chatSrc,
    /\{thinkingPill\.mounted && \(\s*<div\s+className=\{`\[grid-area:1\/1\]\$\{thinkingPill\.leaving \? " pointer-events-none" : ""\}`\}\s*>\s*<ThinkingPill[\s\S]*?leaving=\{thinkingPill\.leaving\}[\s\S]*?\/>\s*<\/div>\s*\)\}/,
  );
  assert.equal((chatSrc.match(/<ThinkingPill\b/g) ?? []).length, 1, "only one ThinkingPill JSX node");
  // Copy waits until the reveal has finished (immediate on Stop).
  assert.match(chatSrc, /showCopy = Boolean\(cleanContent\) && !revealing/);
  // Stop marks the assistant message stopped; retry clears stopped and bumps revealGeneration.
  assert.match(chatSrc, /stopped: m\.role === "assistant" \? true : m\.stopped/);
  assert.match(chatSrc, /stopped: false,\s*revealGeneration: \(m\.revealGeneration \?\? 0\) \+ 1/);
});

test("useSmoothReveal resets reveal state on in-place retry via resetKey or text shrink", () => {
  const env = installFakeBrowserTimers();
  try {
    const hook = renderHook(
      ({ text, streaming, options }) => useSmoothReveal(text, streaming, options),
      { text: "", streaming: true, options: { stopped: false, resetKey: 0 } },
    );

    // First response streams and finishes completely.
    const firstReply = "One two three four five six.";
    hook.rerender({ text: firstReply, streaming: true, options: { stopped: false, resetKey: 0 } });
    assert.equal(hook.current.shown, "");
    assert.equal(hook.current.revealing, true);

    // Advance enough frames to reveal the full first reply.
    for (let t = 50; t <= 500; t += 50) {
      env.stepFrame(t);
      hook.rerender({ text: firstReply, streaming: true, options: { stopped: false, resetKey: 0 } });
    }
    assert.equal(hook.current.shown, firstReply);

    // Stream finishes and lingers.
    hook.rerender({ text: firstReply, streaming: false, options: { stopped: false, resetKey: 0 } });
    hook.rerender({ text: firstReply, streaming: false, options: { stopped: false, resetKey: 0 } });
    assert.equal(hook.current.revealing, true);
    env.flushTimers();
    hook.rerender({ text: firstReply, streaming: false, options: { stopped: false, resetKey: 0 } });
    assert.equal(hook.current.revealing, false);

    // In-place retry: content is cleared and revealGeneration increments.
    hook.rerender({ text: "", streaming: true, options: { stopped: false, resetKey: 1 } });
    assert.equal(hook.current.shown, "");
    assert.equal(hook.current.revealing, true);

    // New reply arrives — must animate from character 0 rather than snapping in.
    const secondReply = "Alpha beta gamma delta epsilon.";
    hook.rerender({ text: secondReply, streaming: true, options: { stopped: false, resetKey: 1 } });
    assert.equal(hook.current.shown, "");
    assert.equal(hook.current.revealing, true);
    assert.ok(env.rafs.size > 0, "expected rAF reveal loop to start for retried reply");

    // Step one frame (~50ms) and confirm only a prefix of words is revealed.
    env.stepFrame(16);
    env.stepFrame(66);
    hook.rerender({ text: secondReply, streaming: true, options: { stopped: false, resetKey: 1 } });
    assert.ok(hook.current.shown.length > 0 && hook.current.shown.length < secondReply.length);
    assert.ok(hook.current.shown.startsWith("Alpha "));

    // Also test retry when resetKey increments while new text is already >= old length.
    const thirdReply = "Fresh long reply that exceeds the previous shown length immediately.";
    hook.rerender({ text: thirdReply, streaming: true, options: { stopped: false, resetKey: 2 } });
    assert.equal(hook.current.shown, "");
    assert.equal(hook.current.revealing, true);

    // Also test text shrinking below shownLen without resetKey change.
    for (let t = 50; t <= 500; t += 50) {
      env.stepFrame(t);
      hook.rerender({ text: thirdReply, streaming: true, options: { stopped: false, resetKey: 2 } });
    }
    assert.equal(hook.current.shown, thirdReply);
    hook.rerender({ text: "Short new", streaming: true, options: { stopped: false, resetKey: 2 } });
    assert.equal(hook.current.shown, "");
    assert.equal(hook.current.revealing, true);

    hook.unmount();
  } finally {
    env.restore();
  }
});

test("useSmoothReveal halts immediately on stop and preserves drain + linger on normal completion", () => {
  const env = installFakeBrowserTimers();
  try {
    // 1. Explicit Stop during active reveal cancels rAF, snaps shown, and sets revealing=false immediately.
    const stoppedHook = renderHook(
      ({ text, streaming, options }) => useSmoothReveal(text, streaming, options),
      { text: "", streaming: true, options: { stopped: false, resetKey: 0 } },
    );
    const partial = "First second third fourth fifth sixth seventh eighth.";
    stoppedHook.rerender({ text: partial, streaming: true, options: { stopped: false, resetKey: 0 } });
    assert.equal(stoppedHook.current.shown, "");
    assert.equal(stoppedHook.current.revealing, true);
    assert.equal(env.rafs.size, 1);

    // User clicks Stop: streaming becomes false, stopped becomes true, flushed text arrives.
    const flushed = `${partial} Flushed tail.`;
    stoppedHook.rerender({ text: flushed, streaming: false, options: { stopped: true, resetKey: 0 } });
    assert.equal(stoppedHook.current.shown, flushed);
    assert.equal(stoppedHook.current.revealing, false);
    assert.equal(env.rafs.size, 0, "Stop must cancel pending requestAnimationFrame");
    assert.ok(env.canceledRafs.length > 0, "cancelAnimationFrame must be invoked");
    assert.equal(env.timers.size, 0, "Stop must not schedule linger timeout");

    // Retrying after Stop clears stopped and resumes word-by-word reveal.
    stoppedHook.rerender({ text: "Retried reply words.", streaming: true, options: { stopped: false, resetKey: 1 } });
    assert.equal(stoppedHook.current.shown, "");
    assert.equal(stoppedHook.current.revealing, true);
    assert.equal(env.rafs.size, 1);
    stoppedHook.unmount();

    // 2. Normal completion (stopped=false) drains remaining words and lingers for SMOOTH_REVEAL_LINGER_MS.
    const normalHook = renderHook(
      ({ text, streaming, options }) => useSmoothReveal(text, streaming, options),
      { text: "", streaming: true, options: { stopped: false, resetKey: 0 } },
    );
    const full = "Alpha beta gamma delta.";
    normalHook.rerender({ text: full, streaming: true, options: { stopped: false, resetKey: 0 } });
    normalHook.rerender({ text: full, streaming: false, options: { stopped: false, resetKey: 0 } });
    assert.equal(normalHook.current.revealing, true, "normal completion must drain backlog");
    assert.ok(env.rafs.size > 0);

    for (let t = 50; t <= 500; t += 50) {
      env.stepFrame(t);
      normalHook.rerender({ text: full, streaming: false, options: { stopped: false, resetKey: 0 } });
    }
    assert.equal(normalHook.current.shown, full);
    assert.equal(env.timers.size, 1, "normal completion must schedule linger timeout");
    const lingerEntry = [...env.timers.values()][0];
    assert.equal(lingerEntry.ms, SMOOTH_REVEAL_LINGER_MS);
    // Rerender to pick up lingering=true state set inside effect.
    normalHook.rerender({ text: full, streaming: false, options: { stopped: false, resetKey: 0 } });
    assert.equal(normalHook.current.revealing, true, "revealing stays true during linger");

    // If stopped becomes true during linger, clearTimeout fires and revealing becomes false immediately.
    normalHook.rerender({ text: full, streaming: false, options: { stopped: true, resetKey: 0 } });
    assert.equal(normalHook.current.revealing, false);
    assert.equal(env.timers.size, 0);
    assert.ok(env.clearedTimers.length > 0);
    normalHook.unmount();
  } finally {
    env.restore();
  }
});

test("useSmoothReveal respects prefers-reduced-motion: reduce", () => {
  const env = installFakeBrowserTimers({ reducedMotion: true });
  try {
    const hook = renderHook(
      ({ text, streaming, options }) => useSmoothReveal(text, streaming, options),
      { text: "Instant text.", streaming: true, options: { stopped: false, resetKey: 0 } },
    );
    assert.equal(hook.current.shown, "Instant text.");
    assert.equal(hook.current.revealing, true);
    assert.equal(env.rafs.size, 0);

    hook.rerender({ text: "Instant text.", streaming: false, options: { stopped: true, resetKey: 0 } });
    assert.equal(hook.current.shown, "Instant text.");
    assert.equal(hook.current.revealing, false);
    hook.unmount();
  } finally {
    env.restore();
  }
});

test("balanceStreamingInlineMarkdown auto-closes inline delimiters and holds back incomplete links", () => {
  // Unclosed emphasis, strikethrough, and inline code (including trailing whitespace)
  assert.equal(balanceStreamingInlineMarkdown(" **Direct  "), " **Direct**  ");
  assert.equal(balanceStreamingInlineMarkdown(" *fast  "), " *fast*  ");
  assert.equal(balanceStreamingInlineMarkdown("Try __bold "), "Try __bold__ ");
  assert.equal(balanceStreamingInlineMarkdown("Try _italic "), "Try _italic_ ");
  assert.equal(balanceStreamingInlineMarkdown("Try ~~old "), "Try ~~old~~ ");
  assert.equal(balanceStreamingInlineMarkdown("Run `cmd "), "Run `cmd` ");
  assert.equal(balanceStreamingInlineMarkdown("Use **very *fast "), "Use **very *fast*** ");
  assert.equal(balanceStreamingInlineMarkdown("Use ``foo` "), "Use ``foo` `` ");

  // Incomplete inline links and images held back at the tail
  assert.equal(balanceStreamingInlineMarkdown("[settings](/set"), "");
  assert.equal(balanceStreamingInlineMarkdown("Open [settings](/set"), "Open ");
  assert.equal(balanceStreamingInlineMarkdown("Open [settings]("), "Open ");
  assert.equal(balanceStreamingInlineMarkdown("Open [settings]"), "Open ");
  assert.equal(balanceStreamingInlineMarkdown("Open [Direct "), "Open ");
  assert.equal(balanceStreamingInlineMarkdown("See ![shot](/img.pn"), "See ");
  assert.equal(balanceStreamingInlineMarkdown("Check **bold [settings](/set"), "Check **bold** ");

  // Complete links, non-link brackets, checkboxes, intraword underscores, math, escapes, and fences stay intact
  assert.equal(
    balanceStreamingInlineMarkdown("Open [settings](/my_settings_page) now."),
    "Open [settings](/my_settings_page) now.",
  );
  assert.equal(balanceStreamingInlineMarkdown("Array [0] is ok"), "Array [0] is ok");
  assert.equal(balanceStreamingInlineMarkdown("- [ ] task item"), "- [ ] task item");
  assert.equal(balanceStreamingInlineMarkdown("- [x] done item"), "- [x] done item");
  assert.equal(balanceStreamingInlineMarkdown("Use snake_case_name here"), "Use snake_case_name here");
  assert.equal(balanceStreamingInlineMarkdown("2 * 3 = 6"), "2 * 3 = 6");
  assert.equal(balanceStreamingInlineMarkdown("* list item"), "* list item");
  assert.equal(balanceStreamingInlineMarkdown("Escaped \\*literal"), "Escaped \\*literal");
  assert.equal(
    balanceStreamingInlineMarkdown("```ts\nconst x = **raw"),
    "```ts\nconst x = **raw",
  );
});

test("streaming Markdown renders partial inline slices cleanly without flashing delimiters or changing element types", () => {
  // Bold partial slice -> closed bold
  const partialBold = render("Try **Direct  ", { streaming: true, animate: true });
  const closedBold = render("Try **Direct Play** ", { streaming: true, animate: true });
  assert.doesNotMatch(partialBold, /\*\*/);
  assert.match(partialBold, /<strong><span class="chat-word">Direct<\/span><\/strong>/);
  assert.match(
    closedBold,
    /<strong><span class="chat-word">Direct<\/span> <span class="chat-word">Play<\/span><\/strong>/,
  );

  // Italic partial slice
  const partialItalic = render("It is *fast  ", { streaming: true, animate: true });
  assert.doesNotMatch(partialItalic, /\*/);
  assert.match(partialItalic, /<em><span class="chat-word">fast<\/span><\/em>/);

  // Strikethrough partial slice
  const partialDel = render("Remove ~~old  ", { streaming: true, animate: true });
  assert.doesNotMatch(partialDel, /~~/);
  assert.match(partialDel, /<del><span class="chat-word">old<\/span><\/del>/);

  // Inline code partial slice
  const partialCode = render("Run `cmd ", { streaming: true, animate: true });
  assert.doesNotMatch(partialCode, /`/);
  assert.match(partialCode, /<code>cmd<\/code>/);

  // Incomplete link slice held back until closed
  const partialLink = render("Open [settings](/set", { streaming: true, animate: true });
  assert.doesNotMatch(partialLink, /\[settings\]|\/set/);
  assert.match(partialLink, /<p><span class="chat-word">Open<\/span> <\/p>/);

  const completeLink = render("Open [settings](/settings)", { streaming: true, animate: true });
  assert.match(completeLink, /<a href="\/settings"><span class="chat-word">settings<\/span><\/a>/);

  // Completed (non-streaming) Markdown always passes raw text to marked unchanged
  const rawFinished = render("Unclosed **raw", { streaming: false, animate: false });
  assert.match(rawFinished, /<p>Unclosed \*\*raw<\/p>/);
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
