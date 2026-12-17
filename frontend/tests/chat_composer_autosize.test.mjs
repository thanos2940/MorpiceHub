import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

// Minimal globals required for loading Chat.tsx in Node via Vite SSR
globalThis.window = globalThis;
if (typeof globalThis.addEventListener !== "function") {
  globalThis.addEventListener = () => {};
}
if (typeof globalThis.removeEventListener !== "function") {
  globalThis.removeEventListener = () => {};
}
if (!globalThis.document) {
  globalThis.document = {
    hidden: false,
    visibilityState: "visible",
    documentElement: { lang: "en" },
    addEventListener() {},
    removeEventListener() {},
  };
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const chatSourcePath = path.resolve(__dirname, "../src/pages/Chat.tsx");

let server;
let autosizeTextarea;
let pinScrollToBottom;

/**
 * Instrumented mock textarea simulating browser layout behavior:
 * - When `style.height` is set to a fixed pixel value larger than content height,
 *   `scrollHeight` reflects `Math.max(contentHeight, appliedPx)`.
 * - When `style.height` is `"auto"` or `""`, `scrollHeight` reflects `contentHeight`.
 * - Records every `style.height` write and every `scrollHeight` read in order.
 */
function createMockTextarea(initialContentHeight = 44) {
  let contentHeight = initialContentHeight;
  let styleHeight = "";
  const ops = [];

  const style = {
    get height() {
      return styleHeight;
    },
    set height(val) {
      ops.push({ type: "write:height", value: val });
      styleHeight = val;
    },
  };

  const el = {
    style,
    get scrollHeight() {
      ops.push({ type: "read:scrollHeight" });
      if (styleHeight === "" || styleHeight === "auto") {
        return contentHeight;
      }
      const px = Number.parseFloat(styleHeight);
      return Number.isFinite(px) ? Math.max(contentHeight, px) : contentHeight;
    },
    setContentHeight(nextHeight) {
      contentHeight = nextHeight;
    },
    getOps() {
      return ops;
    },
    clearOps() {
      ops.length = 0;
    },
  };

  return el;
}

/**
 * Instrumented mock scroll container recording every read/write on
 * scrollHeight, clientHeight, and scrollTop.
 */
function createMockScrollPane({ scrollHeight, clientHeight, scrollTop = 0 }) {
  let currentScrollTop = scrollTop;
  const ops = [];

  return {
    get scrollHeight() {
      ops.push({ type: "read:scrollHeight" });
      return scrollHeight;
    },
    get clientHeight() {
      ops.push({ type: "read:clientHeight" });
      return clientHeight;
    },
    get scrollTop() {
      ops.push({ type: "read:scrollTop" });
      return currentScrollTop;
    },
    set scrollTop(val) {
      ops.push({ type: "write:scrollTop", value: val });
      currentScrollTop = Math.max(0, Math.min(val, Math.max(0, scrollHeight - clientHeight)));
    },
    getCurrentScrollTop() {
      return currentScrollTop;
    },
    getOps() {
      return ops;
    },
  };
}

describe("ChatComposer autosizeTextarea and scroll pinning", () => {
  before(async () => {
    server = await createServer({
      server: { middlewareMode: true, hmr: false },
      appType: "custom",
      logLevel: "silent",
    });
    const chatMod = await server.ssrLoadModule("./src/pages/Chat.tsx");
    autosizeTextarea = chatMod.autosizeTextarea;
    pinScrollToBottom = chatMod.pinScrollToBottom;
  });

  after(async () => {
    await server?.close();
  });

  it("performs zero style.height='auto' writes and one scrollHeight read per resize on single-line typing", () => {
    const el = createMockTextarea(44);
    let appliedHeight = null;

    for (const keystroke of ["h", "he", "hel", "hell", "hello"]) {
      void keystroke;
      el.clearOps();
      const result = autosizeTextarea(el, false, appliedHeight);
      assert.deepEqual(result, { scrollHeight: 44, height: 44 });
      appliedHeight = result.height;

      const ops = el.getOps();
      const autoWrites = ops.filter((o) => o.type === "write:height" && o.value === "auto");
      const heightWrites = ops.filter((o) => o.type === "write:height");
      const scrollReads = ops.filter((o) => o.type === "read:scrollHeight");

      assert.equal(autoWrites.length, 0, "Expected zero style.height = 'auto' writes on single-line typing");
      assert.equal(heightWrites.length, 0, "Expected zero style.height writes when staying at single-line height");
      assert.equal(scrollReads.length, 1, "Expected exactly one scrollHeight read per resize");
    }
  });

  it("grows smoothly on multi-line input, clamps at 160px, and toggles overflow without a second scrollHeight read", () => {
    const el = createMockTextarea(44);
    let appliedHeight = 44;
    let overflow = false;

    const steps = [
      { contentHeight: 68, expectedHeight: 68, expectedOverflow: false, expectWrite: true },
      { contentHeight: 116, expectedHeight: 116, expectedOverflow: false, expectWrite: true },
      { contentHeight: 160, expectedHeight: 160, expectedOverflow: false, expectWrite: true },
      { contentHeight: 162, expectedHeight: 160, expectedOverflow: false, expectWrite: false },
      { contentHeight: 164, expectedHeight: 160, expectedOverflow: true, expectWrite: false },
      { contentHeight: 220, expectedHeight: 160, expectedOverflow: true, expectWrite: false },
    ];

    for (const step of steps) {
      el.setContentHeight(step.contentHeight);
      el.clearOps();

      const result = autosizeTextarea(el, false, appliedHeight);
      assert.equal(result.scrollHeight, step.contentHeight);
      assert.equal(result.height, step.expectedHeight);
      appliedHeight = result.height;
      overflow = result.scrollHeight > 162;
      assert.equal(overflow, step.expectedOverflow);

      const ops = el.getOps();
      const autoWrites = ops.filter((o) => o.type === "write:height" && o.value === "auto");
      const heightWrites = ops.filter((o) => o.type === "write:height");
      const scrollReads = ops.filter((o) => o.type === "read:scrollHeight");

      assert.equal(autoWrites.length, 0, "Growth must never write style.height = 'auto'");
      assert.equal(scrollReads.length, 1, "Expected exactly one scrollHeight read per resize");
      assert.equal(
        heightWrites.length,
        step.expectWrite ? 1 : 0,
        `Unexpected height write count for contentHeight=${step.contentHeight}`,
      );
      if (step.expectWrite) {
        assert.equal(el.style.height, `${step.expectedHeight}px`);
      }
    }
  });

  it("shrinks accurately on deletion and equal-length selection replacement, and re-applies 160px when still overflowing", () => {
    const el = createMockTextarea(220);
    let appliedHeight = 44;

    // Expand to clamped max
    const expanded = autosizeTextarea(el, false, appliedHeight);
    assert.deepEqual(expanded, { scrollHeight: 220, height: 160 });
    appliedHeight = expanded.height;
    assert.equal(el.style.height, "160px");

    // Delete a few chars while still overflowing (220 -> 180): must reset auto, read once, and restore 160px
    el.setContentHeight(180);
    el.clearOps();
    const stillOverflow = autosizeTextarea(el, true, appliedHeight);
    assert.deepEqual(stillOverflow, { scrollHeight: 180, height: 160 });
    assert.equal(el.style.height, "160px");
    assert.equal(stillOverflow.scrollHeight > 162, true);
    assert.deepEqual(
      el.getOps().map((o) => (o.value !== undefined ? `${o.type}:${o.value}` : o.type)),
      ["write:height:auto", "read:scrollHeight", "write:height:160px"],
    );

    // Delete down to 2 lines (180 -> 68): overflow turns off, height shrinks to 68px
    el.setContentHeight(68);
    el.clearOps();
    const shrunkTwoLines = autosizeTextarea(el, true, appliedHeight);
    assert.deepEqual(shrunkTwoLines, { scrollHeight: 68, height: 68 });
    appliedHeight = shrunkTwoLines.height;
    assert.equal(el.style.height, "68px");
    assert.equal(shrunkTwoLines.scrollHeight > 162, false);
    assert.deepEqual(
      el.getOps().map((o) => (o.value !== undefined ? `${o.type}:${o.value}` : o.type)),
      ["write:height:auto", "read:scrollHeight", "write:height:68px"],
    );

    // Equal-length selection replacement collapsing 2 lines -> 1 line (68 -> 44)
    el.setContentHeight(44);
    el.clearOps();
    const shrunkOneLine = autosizeTextarea(el, true, appliedHeight);
    assert.deepEqual(shrunkOneLine, { scrollHeight: 44, height: 44 });
    appliedHeight = shrunkOneLine.height;
    assert.equal(el.style.height, "44px");
    assert.deepEqual(
      el.getOps().map((o) => (o.value !== undefined ? `${o.type}:${o.value}` : o.type)),
      ["write:height:auto", "read:scrollHeight", "write:height:44px"],
    );

    // Further deletion at single-line height (44px): must skip style.height = "auto" even with mayShrink=true
    el.clearOps();
    const singleLineDelete = autosizeTextarea(el, true, appliedHeight);
    assert.deepEqual(singleLineDelete, { scrollHeight: 44, height: 44 });
    assert.deepEqual(
      el.getOps().map((o) => o.type),
      ["read:scrollHeight"],
    );
  });

  it("pinScrollToBottom computes targetScrollTop before writing and performs zero scrollTop reads after write", () => {
    const pane = createMockScrollPane({ scrollHeight: 1240, clientHeight: 480, scrollTop: 300 });
    const target = pinScrollToBottom(pane);

    assert.equal(target, 760);
    assert.equal(pane.getCurrentScrollTop(), 760);

    const ops = pane.getOps();
    const writeIdx = ops.findIndex((o) => o.type === "write:scrollTop");
    assert.ok(writeIdx >= 0, "Expected scrollTop write");
    const readsAfterWrite = ops.slice(writeIdx + 1).filter((o) => o.type.startsWith("read:"));
    assert.equal(readsAfterWrite.length, 0, "Expected zero DOM reads after writing scrollTop");
    assert.equal(
      ops.filter((o) => o.type === "read:scrollTop").length,
      0,
      "Expected zero scrollTop reads",
    );

    // Clamps to 0 when content is shorter than viewport
    const shortPane = createMockScrollPane({ scrollHeight: 200, clientHeight: 480, scrollTop: 0 });
    assert.equal(pinScrollToBottom(shortPane), 0);
    assert.equal(shortPane.getCurrentScrollTop(), 0);
  });

  it("Chat.tsx batches composer autosize in rAF, clears directly without scrollHeight read, and has no scrollTop read-after-write", () => {
    const source = fs.readFileSync(chatSourcePath, "utf8");

    // No synchronous syncAutosize(event.target) in onChange handlers
    assert.equal(
      source.includes("syncAutosize(event.target)"),
      false,
      "onChange handlers must schedule autosize via rAF instead of calling syncAutosize synchronously",
    );

    // Both landing and thread textareas use scheduleAutosize(event.target, nextValue)
    const scheduleMatches = source.match(/scheduleAutosize\(event\.target,\s*nextValue\)/g) ?? [];
    assert.equal(
      scheduleMatches.length,
      2,
      "Expected both landing and thread textareas to call scheduleAutosize(event.target, nextValue)",
    );

    // No el.scrollTop read immediately after el.scrollTop write
    assert.equal(
      /el\.scrollTop\s*=\s*[^;\n]+;\s*lastScrollTopRef\.current\s*=\s*el\.scrollTop/.test(source),
      false,
      "Chat.tsx must not read el.scrollTop immediately after writing el.scrollTop",
    );

    // No second el.scrollHeight > 162 read after autosizeTextarea
    assert.equal(
      source.includes("setTextareaOverflow(el.scrollHeight > 162)"),
      false,
      "syncAutosize must derive overflow from autosizeTextarea's returned scrollHeight",
    );
  });
});
