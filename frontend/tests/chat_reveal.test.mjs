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
  assert.match(
    chatSrc,
    /useSmoothReveal\(cleanContent, isStreaming, \{\s*stopped: Boolean\(message\.stopped\),\s*resetKey: message\.revealGeneration,\s*\}\)/,
  );
  assert.match(chatSrc, /<Markdown compact streaming=\{revealing\} animate=\{revealing\}>\s*\{shownContent\}/);
  assert.match(chatSrc, /usePresence\(thinking && running\.length === 0, 420\)/);
  // Copy waits until the reveal has finished.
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

    // Suffix strip (e.g. stripping "[Options: A | B]" off the end of streamed text)
    // clamps shown to the shorter prefix instead of wiping the reply back to "".
    const withOptions = "Here is the answer! [Options: A | B]";
    hook.rerender({ text: withOptions, streaming: true, options: { stopped: false, resetKey: 3 } });
    for (let t = 50; t <= 500; t += 50) {
      env.stepFrame(t);
      hook.rerender({ text: withOptions, streaming: true, options: { stopped: false, resetKey: 3 } });
    }
    assert.equal(hook.current.shown, withOptions);
    hook.rerender({
      text: "Here is the answer!",
      streaming: true,
      options: { stopped: false, resetKey: 3 },
    });
    assert.equal(hook.current.shown, "Here is the answer!");

    hook.unmount();
  } finally {
    env.restore();
  }
});

test("useSmoothReveal clamps shown on prefix-preserving suffix strip without blanking", () => {
  const env = installFakeBrowserTimers();
  try {
    const hook = renderHook(
      ({ text, streaming, options }) => useSmoothReveal(text, streaming, options),
      { text: "", streaming: true, options: { stopped: false, resetKey: 0 } },
    );

    // Reply streams with a trailing option block before mediaHelpers strips it.
    const withOptions = "Try Dune or Arrival. [Options: Request Dune | Request Arrival]";
    const stripped = "Try Dune or Arrival.";
    hook.rerender({ text: withOptions, streaming: true, options: { stopped: false, resetKey: 0 } });
    for (let t = 50; t <= 600; t += 50) {
      env.stepFrame(t);
      hook.rerender({ text: withOptions, streaming: true, options: { stopped: false, resetKey: 0 } });
    }
    assert.equal(hook.current.shown, withOptions);

    // Stripping the trailing suffix must clamp shown to the prefix rather than resetting to "".
    hook.rerender({ text: stripped, streaming: true, options: { stopped: false, resetKey: 0 } });
    assert.equal(hook.current.shown, stripped);
    assert.equal(hook.current.revealing, true);

    // Stream finishes: normal linger timer still runs and completes cleanly.
    hook.rerender({ text: stripped, streaming: false, options: { stopped: false, resetKey: 0 } });
    assert.equal(env.timers.size, 1, "expected linger timeout after prefix-clamped stream finishes");
    hook.rerender({ text: stripped, streaming: false, options: { stopped: false, resetKey: 0 } });
    assert.equal(hook.current.shown, stripped);
    assert.equal(hook.current.revealing, true);
    env.flushTimers();
    hook.rerender({ text: stripped, streaming: false, options: { stopped: false, resetKey: 0 } });
    assert.equal(hook.current.revealing, false);

    // Incrementing resetKey still resets to 0 even if new text is a prefix of the previous text.
    hook.rerender({ text: "Try Dune", streaming: true, options: { stopped: false, resetKey: 1 } });
    assert.equal(hook.current.shown, "");
    assert.equal(hook.current.revealing, true);

    // Reveal the new text, then replace with shorter unrelated text: must still reset to 0.
    for (let t = 650; t <= 1000; t += 50) {
      env.stepFrame(t);
      hook.rerender({ text: "Try Dune", streaming: true, options: { stopped: false, resetKey: 1 } });
    }
    assert.equal(hook.current.shown, "Try Dune");
    hook.rerender({ text: "Other", streaming: true, options: { stopped: false, resetKey: 1 } });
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

test("useSmoothReveal keeps going when new text lands in the frame that caught up", () => {
  const env = installFakeBrowserTimers();
  try {
    const hook = renderHook(({ text, streaming }) => useSmoothReveal(text, streaming), {
      text: "",
      streaming: true,
    });
    hook.rerender({ text: "One. ", streaming: true });
    // Step without rendering until the only waiting word has been released, as
    // when React batches that update with the next piece of network text.
    for (let t = 16; t <= 200; t += 16) env.stepFrame(t);
    const full = "One. Two three four.";
    hook.rerender({ text: full, streaming: true });
    hook.rerender({ text: full, streaming: false });
    for (let t = 216; t <= 1200; t += 16) {
      env.stepFrame(t);
      hook.rerender({ text: full, streaming: false });
    }
    assert.equal(hook.current.shown, full, "the rest of the reply must not stay hidden");
    assert.equal(env.rafs.size, 0, "the loop ends once everything is shown");
    hook.unmount();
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
