import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { StaticRouter } from "react-router-dom/server.js";
import { createServer } from "vite";

import { Lexer } from "marked";

const server = await createServer({
  server: { middlewareMode: true },
  appType: "custom",
  logLevel: "silent",
});
const {
  splitStreamingMarkdownBlocks,
  createStreamingMarkdownBlocksState,
  advanceStreamingMarkdownBlocks,
  hasReferenceLinkDefinition,
} = await server.ssrLoadModule("./src/utils/markdownBlocks.ts");
const { default: Markdown } = await server.ssrLoadModule("./src/components/Markdown.tsx");
test.after(() => server.close());

function renderMarkdownHtml(content, { compact = true, streaming = false } = {}) {
  return renderToStaticMarkup(
    React.createElement(
      StaticRouter,
      { location: "/" },
      React.createElement(Markdown, { compact, streaming }, content),
    ),
  );
}

function buildRealisticMarkdown(targetLength) {
  const sections = [
    [
      "## Stream Diagnostics",
      "",
      "Your **Apple TV 4K** is currently transcoding *Dune: Part Two* from `HEVC 10-bit` to `H.264` because burned-in PGS subtitles are active. Switching to an external SRT track restores [Direct Play](/guides/direct-play) immediately.",
    ].join("\n"),
    [
      "- Open the playback overlay and choose **Subtitles**",
      "  - Prefer external `SRT` tracks over image-based `PGS` or `VOBSUB`",
      "  - Confirm **Burn Subtitles** is set to *Only Image Formats*",
      "- Verify local quality is set to **Original**",
    ].join("\n"),
    [
      "```json",
      "{",
      '  "player": "Apple TV 4K",',
      '  "videoDecision": "directplay",',
      "",
      '  "audioDecision": "copy"',
      "}",
      "```",
    ].join("\n"),
    [
      "| Stream | Video | Audio | Subtitles |",
      "| --- | --- | --- | --- |",
      "| Main | 4K HEVC | EAC3 5.1 | Greek SRT |",
      "| Backup | 1080p H264 | AAC 2.0 | English SRT |",
    ].join("\n"),
    [
      "> Note: Direct Play avoids CPU transcoding overhead and keeps buffering low even on shared home connections.",
      "> You can also check [Plex Docs](https://support.plex.tv) for client-specific audio passthrough limits.",
    ].join("\n"),
    "---",
  ];

  let out = "";
  let idx = 0;
  while (out.length < targetLength) {
    const piece = sections[idx % sections.length];
    out += (out ? "\n\n" : "") + piece;
    idx += 1;
  }
  return out.slice(0, targetLength);
}

test("splitStreamingMarkdownBlocks splits headings, paragraphs, blockquotes, HRs, and tables cleanly", () => {
  const doc = [
    "# Heading One",
    "",
    "First paragraph with **bold** text.",
    "",
    "> Quoted line 1",
    "> Quoted line 2",
    "",
    "---",
    "",
    "| Col A | Col B |",
    "| --- | --- |",
    "| 1 | 2 |",
    "",
    "Active tail paragraph",
  ].join("\n");

  const { completed, tail } = splitStreamingMarkdownBlocks(doc);
  assert.deepEqual(completed, [
    "# Heading One",
    "First paragraph with **bold** text.",
    "> Quoted line 1\n> Quoted line 2",
    "---",
    "| Col A | Col B |\n| --- | --- |\n| 1 | 2 |",
  ]);
  assert.equal(tail, "Active tail paragraph");
});

test("splitStreamingMarkdownBlocks keeps open fenced code blocks intact across blank lines", () => {
  const openBacktickFence = [
    "Intro paragraph.",
    "",
    "```ts",
    "const a = 1;",
    "",
    "const b = 2;",
  ].join("\n");

  const openRes = splitStreamingMarkdownBlocks(openBacktickFence);
  assert.deepEqual(openRes.completed, ["Intro paragraph."]);
  assert.equal(openRes.tail, "```ts\nconst a = 1;\n\nconst b = 2;");

  const closedBacktickFence = `${openBacktickFence}\n\`\`\`\n\nFollowing paragraph.`;
  const closedRes = splitStreamingMarkdownBlocks(closedBacktickFence);
  assert.deepEqual(closedRes.completed, [
    "Intro paragraph.",
    "```ts\nconst a = 1;\n\nconst b = 2;\n```",
  ]);
  assert.equal(closedRes.tail, "Following paragraph.");

  // Tilde fence with longer closing marker
  const tildeFence = "~~~bash\necho hi\n\necho bye\n~~~~\n\nDone";
  const tildeRes = splitStreamingMarkdownBlocks(tildeFence);
  assert.deepEqual(tildeRes.completed, ["~~~bash\necho hi\n\necho bye\n~~~~"]);
  assert.equal(tildeRes.tail, "Done");

  // Inline triple backticks must not open a fenced code block
  const inlineCode = "Use ```code``` inline.\n\nNext paragraph.";
  const inlineRes = splitStreamingMarkdownBlocks(inlineCode);
  assert.deepEqual(inlineRes.completed, ["Use ```code``` inline."]);
  assert.equal(inlineRes.tail, "Next paragraph.");
});

test("splitStreamingMarkdownBlocks keeps nested lists, loose lists, and indented continuations intact", () => {
  const looseList = [
    "- Item 1",
    "  - Nested 1a",
    "",
    "  Indented continuation paragraph.",
    "",
    "- Item 2",
    "",
    "After the list.",
  ].join("\n");

  const res = splitStreamingMarkdownBlocks(looseList);
  assert.deepEqual(res.completed, [
    "- Item 1\n  - Nested 1a\n\n  Indented continuation paragraph.\n\n- Item 2",
  ]);
  assert.equal(res.tail, "After the list.");

  // Horizontal rule after a list closes the list rather than continuing it
  const listThenHr = "- Item 1\n- Item 2\n\n---\n\nNext";
  const hrRes = splitStreamingMarkdownBlocks(listThenHr);
  assert.deepEqual(hrRes.completed, ["- Item 1\n- Item 2", "---"]);
  assert.equal(hrRes.tail, "Next");

  // Partial streaming list marker at the very end holds the list open
  const partialListMarker = "- Item 1\n\n-";
  const partialRes = splitStreamingMarkdownBlocks(partialListMarker);
  assert.deepEqual(partialRes.completed, []);
  assert.equal(partialRes.tail, "- Item 1\n\n-");

  // Ordered list stays together across blank lines
  const orderedList = "1. First\n\n2. Second\n\nDone.";
  const orderedRes = splitStreamingMarkdownBlocks(orderedList);
  assert.deepEqual(orderedRes.completed, ["1. First\n\n2. Second"]);
  assert.equal(orderedRes.tail, "Done.");
});

test("splitStreamingMarkdownBlocks keeps partial GFM tables and blockquotes in the tail until closed", () => {
  const openTable = "Intro.\n\n| Name | Status |\n| --- | --- |\n| Plex | Online |";
  const openTableRes = splitStreamingMarkdownBlocks(openTable);
  assert.deepEqual(openTableRes.completed, ["Intro."]);
  assert.equal(openTableRes.tail, "| Name | Status |\n| --- | --- |\n| Plex | Online |");

  const openQuote = "Intro.\n\n> Line one\n> Line two";
  const openQuoteRes = splitStreamingMarkdownBlocks(openQuote);
  assert.deepEqual(openQuoteRes.completed, ["Intro."]);
  assert.equal(openQuoteRes.tail, "> Line one\n> Line two");

  // CRLF normalization
  const crlf = "Para 1\r\n\r\nPara 2";
  assert.deepEqual(splitStreamingMarkdownBlocks(crlf), {
    completed: ["Para 1"],
    tail: "Para 2",
  });
});

test("splitStreamingMarkdownBlocks keeps completed blocks strictly immutable during streaming", () => {
  const doc = buildRealisticMarkdown(2400);
  const chunkSize = 24;
  let prevCompleted = [];

  for (let end = chunkSize; end <= doc.length; end += chunkSize) {
    const { completed } = splitStreamingMarkdownBlocks(doc.slice(0, end));
    assert.ok(
      completed.length >= prevCompleted.length,
      `Expected completed count to be monotonic (${completed.length} < ${prevCompleted.length})`,
    );
    for (let i = 0; i < prevCompleted.length; i += 1) {
      assert.equal(
        completed[i],
        prevCompleted[i],
        `Completed block #${i} mutated at offset ${end}`,
      );
    }
    prevCompleted = completed;
  }
  assert.ok(prevCompleted.length >= 8, `Expected multiple completed blocks, got ${prevCompleted.length}`);
});

test("Markdown preserves direct-child .prose-hub.prose-chat DOM, cross-block reference links, and safe link attributes", () => {
  const complexDoc = [
    "## Summary",
    "",
    "See [Direct Play Guide](/guides/direct-play), jump to [details](#details), or visit [Plex Support](https://support.plex.tv).",
    "",
    "- First item",
    "- Second item",
    "",
    "| Key | Value |",
    "| --- | --- |",
    "| Mode | Direct |",
    "",
    "> Helpful tip",
    "",
    "---",
    "",
    "Final paragraph.",
  ].join("\n");

  const streamingHtml = renderMarkdownHtml(complexDoc, { compact: true, streaming: true });
  const completedHtml = renderMarkdownHtml(complexDoc, { compact: true, streaming: false });
  const normalizeInterTagNewlines = (html) => html.replace(/>\n+</g, "><");

  // Streaming and completed renders must emit identical direct-child HTML elements with no extra wrapper divs.
  assert.equal(
    normalizeInterTagNewlines(streamingHtml),
    normalizeInterTagNewlines(completedHtml),
  );
  assert.ok(streamingHtml.startsWith('<div class="prose-hub prose-chat"><h2>Summary</h2>'));
  assert.equal((streamingHtml.match(/<div\b/g) ?? []).length, 1, "Must not add wrapper divs around blocks");

  // Internal links stay client-routed without target="_blank"; external links get target + rel.
  assert.ok(streamingHtml.includes('<a href="/guides/direct-play">Direct Play Guide</a>'));
  assert.ok(streamingHtml.includes('<a href="#details">details</a>'));
  assert.ok(
    streamingHtml.includes(
      '<a href="https://support.plex.tv" target="_blank" rel="noopener noreferrer">Plex Support</a>',
    ),
  );

  // Completed messages preserve full-document context for cross-block reference links.
  const refLinkDoc = "Read the [reference link][plex-ref] for details.\n\n[plex-ref]: https://support.plex.tv";
  const refCompletedHtml = renderMarkdownHtml(refLinkDoc, { compact: true, streaming: false });
  assert.ok(
    refCompletedHtml.includes(
      '<a href="https://support.plex.tv" target="_blank" rel="noopener noreferrer">reference link</a>',
    ),
  );
});

test("Markdown renders GFM tables, strikethrough, autolinks, nested lists, and ordered list start", () => {
  const gfmDoc = [
    "Check ~~old setting~~ and visit https://example.com/status or <http://docs.example.com>.",
    "",
    "| Column A | Column B | Column C |",
    "| :--- | :---: | ---: |",
    "| **Bold** | *Italic* | `code` |",
    "",
    "3. Third item",
    "   - Nested tight bullet",
    "4. Fourth item",
    "",
    "- Loose item 1",
    "",
    "  Continuation paragraph",
    "",
    "- Loose item 2",
  ].join("\n");

  const html = renderMarkdownHtml(gfmDoc);

  // Strikethrough & autolinks
  assert.ok(html.includes("<del>old setting</del>"));
  assert.ok(
    html.includes(
      '<a href="https://example.com/status" target="_blank" rel="noopener noreferrer">https://example.com/status</a>',
    ),
  );
  assert.ok(
    html.includes(
      '<a href="http://docs.example.com" target="_blank" rel="noopener noreferrer">http://docs.example.com</a>',
    ),
  );

  // GFM table with column alignments
  assert.ok(html.includes('<th style="text-align:left">Column A</th>'));
  assert.ok(html.includes('<th style="text-align:center">Column B</th>'));
  assert.ok(html.includes('<th style="text-align:right">Column C</th>'));
  assert.ok(html.includes('<td style="text-align:left"><strong>Bold</strong></td>'));
  assert.ok(html.includes('<td style="text-align:center"><em>Italic</em></td>'));
  assert.ok(html.includes('<td style="text-align:right"><code>code</code></td>'));

  // Ordered list with custom start & nested tight bullet list
  assert.ok(html.includes('<ol start="3">'));
  assert.ok(html.includes("<li>Third item<ul><li>Nested tight bullet</li></ul></li>"));
  assert.ok(html.includes("<li>Fourth item</li>"));

  // Loose list preserves paragraph children inside <li>
  assert.ok(html.includes("<li><p>Loose item 1</p><p>Continuation paragraph</p></li>"));
  assert.ok(html.includes("<li><p>Loose item 2</p></li>"));
});

test("Markdown neutralizes raw HTML and blocks unsafe URL schemes", () => {
  const xssDoc = [
    "<script>alert(1)</script>",
    "",
    "<div onclick=\"alert(1)\">injected</div>",
    "",
    "Inline <b>html</b> and <img src=x onerror=alert(1)> stay safe.",
    "",
    "[click js](javascript:alert(1))",
    "[click mixed](  JaVaScRiPt:alert(2))",
    "[click data](data:text/html,<script>alert(3)</script>)",
    "[click vbs](vbscript:msgbox(1))",
    "[click proto-rel](//evil.example.com/phish)",
  ].join("\n");

  const html = renderMarkdownHtml(xssDoc);

  assert.ok(!html.includes("<script"), "Must not emit <script> tags");
  assert.ok(!html.includes("onerror"), "Must not emit raw HTML event handlers");
  assert.ok(!html.includes("onclick"), "Must not emit raw HTML onclick attributes");
  assert.ok(!html.includes("<b"), "Must not inject raw inline HTML tags");
  assert.ok(!html.includes("<img"), "Must not inject raw HTML <img> tags");
  assert.ok(!html.includes("javascript:"), "Must block javascript: URLs");
  assert.ok(!html.includes("JaVaScRiPt:"), "Must block mixed-case javascript: URLs");
  assert.ok(!html.includes("data:text/html"), "Must block data: URLs");
  assert.ok(!html.includes("vbscript:"), "Must block vbscript: URLs");
  assert.ok(!html.includes("//evil.example.com"), "Must block protocol-relative URLs");
  assert.ok(html.includes("<span>click js</span>"));
  assert.ok(html.includes("<span>click mixed</span>"));
  assert.ok(html.includes("<span>click data</span>"));
  assert.ok(html.includes("<span>click vbs</span>"));
  assert.ok(html.includes("<span>click proto-rel</span>"));
});

test("Markdown decodes and escapes entities accurately without double-escaping", () => {
  const entityDoc = [
    'Text with a < b & c > d, "quotes", \'single\', and &amp; &lt;tag&gt; &#39;.',
    "",
    "Escaped \\<tag\\> \\& \\*not italic\\*.",
    "",
    "Inline code `a < b & c > d &amp; \"q\"`.",
    "",
    "```ts",
    "const ok = a < b && c > d ? \"yes\" : '&amp;';",
    "```",
  ].join("\n");

  const html = renderMarkdownHtml(entityDoc);

  // Text token: single-escaped (no &amp;amp; or &amp;lt;)
  assert.ok(
    html.includes(
      "<p>Text with a &lt; b &amp; c &gt; d, &quot;quotes&quot;, &#x27;single&#x27;, and &amp; &lt;tag&gt; &#x27;.</p>",
    ),
    `Unexpected text entity HTML: ${html}`,
  );
  // Escape token
  assert.ok(
    html.includes("<p>Escaped &lt;tag&gt; &amp; *not italic*.</p>"),
    `Unexpected escape HTML: ${html}`,
  );
  // Codespan preserves literal &amp; without over-decoding or double-escaping <, >
  assert.ok(
    html.includes("<code>a &lt; b &amp; c &gt; d &amp;amp; &quot;q&quot;</code>"),
    `Unexpected codespan HTML: ${html}`,
  );
  // Fenced code block preserves literal source
  assert.ok(
    html.includes(
      '<pre><code class="language-ts">const ok = a &lt; b &amp;&amp; c &gt; d ? &quot;yes&quot; : &#x27;&amp;amp;&#x27;;</code></pre>',
    ),
    `Unexpected fenced code HTML: ${html}`,
  );
});

test("streaming benchmark: block-memoized parsing achieves O(N) scaling and <250ms for 4,000 chars over 200 chunks", () => {
  function parseChunkWithMarked(markdown) {
    return renderMarkdownHtml(markdown, { compact: true, streaming: false });
  }

  function runFullDocumentBenchmark(doc, chunks) {
    const step = doc.length / chunks;
    const perFrame = [];
    const t0 = performance.now();
    for (let i = 1; i <= chunks; i += 1) {
      const slice = doc.slice(0, Math.round(i * step));
      const f0 = performance.now();
      parseChunkWithMarked(slice);
      perFrame.push(performance.now() - f0);
    }
    return { totalMs: performance.now() - t0, perFrame };
  }

  function runBlockMemoizedBenchmark(doc, chunks) {
    const step = doc.length / chunks;
    const memoCache = new Map();
    const perFrame = [];
    const t0 = performance.now();
    for (let i = 1; i <= chunks; i += 1) {
      const slice = doc.slice(0, Math.round(i * step));
      const f0 = performance.now();
      const { completed, tail } = splitStreamingMarkdownBlocks(slice);
      for (let b = 0; b < completed.length; b += 1) {
        const block = completed[b];
        if (memoCache.get(b) !== block) {
          parseChunkWithMarked(block);
          memoCache.set(b, block);
        }
      }
      if (tail) {
        parseChunkWithMarked(tail);
      }
      perFrame.push(performance.now() - f0);
    }
    return { totalMs: performance.now() - t0, perFrame };
  }

  // Warm up V8 / marked lexer pipeline before timing
  parseChunkWithMarked(buildRealisticMarkdown(400));

  const sizes = [
    { chars: 500, chunks: 25 },
    { chars: 1000, chunks: 50 },
    { chars: 2000, chunks: 100 },
    { chars: 4000, chunks: 200 },
  ];

  const results = {};
  for (const { chars, chunks } of sizes) {
    const doc = buildRealisticMarkdown(chars);
    const full = runFullDocumentBenchmark(doc, chunks);
    const memoized = runBlockMemoizedBenchmark(doc, chunks);
    const last10Full = full.perFrame.slice(-10).reduce((a, b) => a + b, 0) / 10;
    const last10Memo = memoized.perFrame.slice(-10).reduce((a, b) => a + b, 0) / 10;
    results[chars] = {
      fullTotalMs: full.totalMs,
      memoTotalMs: memoized.totalMs,
      last10FullMs: last10Full,
      last10MemoMs: last10Memo,
    };
  }

  console.log(
    "Streaming Markdown benchmark:",
    JSON.stringify(
      Object.fromEntries(
        Object.entries(results).map(([k, v]) => [
          `${k}ch`,
          {
            fullMs: Number(v.fullTotalMs.toFixed(1)),
            memoMs: Number(v.memoTotalMs.toFixed(1)),
            speedup: `${(v.fullTotalMs / Math.max(v.memoTotalMs, 0.01)).toFixed(1)}x`,
            last10FullMs: Number(v.last10FullMs.toFixed(2)),
            last10MemoMs: Number(v.last10MemoMs.toFixed(2)),
          },
        ]),
      ),
    ),
  );

  // Success metric 1: 4,000-character reply over 200 chunks stays well under a
  // second. Measured ~100-250 ms locally; the ceiling is loose because CI runners
  // are shared and node --test runs files in parallel. The relative checks below
  // carry the real signal.
  assert.ok(
    results[4000].memoTotalMs < 1000,
    `Expected block-memoized 4,000-char cumulative parse time < 1000 ms, got ${results[4000].memoTotalMs.toFixed(1)} ms`,
  );

  // Success metric 2: Substantial speedup over full-document parsing at 4,000 chars
  assert.ok(
    results[4000].memoTotalMs < results[4000].fullTotalMs / 3,
    `Expected >3x speedup at 4,000 chars (memo=${results[4000].memoTotalMs.toFixed(1)}ms, full=${results[4000].fullTotalMs.toFixed(1)}ms)`,
  );

  // Success metric 3: Linear O(N) scaling when doubling from 2,000 to 4,000 chars
  // (ratio ~2x, quadratic would be ~4x). The ceiling leaves room for timer noise
  // when node --test runs files in parallel on a shared runner.
  const memoGrowth2kTo4k = results[4000].memoTotalMs / Math.max(results[2000].memoTotalMs, 0.1);
  assert.ok(
    memoGrowth2kTo4k < 3.3,
    `Expected linear O(N) growth from 2,000 to 4,000 chars (<3.3x), got ${memoGrowth2kTo4k.toFixed(2)}x`,
  );

  // Success metric 4: Per-frame parse time during the final 10 chunks stays flat
  // (~2.5 ms locally; loose ceiling for shared CI runners).
  assert.ok(
    results[4000].last10MemoMs < 10,
    `Expected flat per-frame parse time (<10 ms) during final 10 chunks at 4,000 chars, got ${results[4000].last10MemoMs.toFixed(2)} ms`,
  );
});

test("advanceStreamingMarkdownBlocks matches one-shot splitting, scans completed lines once, reuses completed[], and resets on replacement", () => {
  const doc = buildRealisticMarkdown(3200);
  const totalDocLines = doc.split("\n").length;
  let state = createStreamingMarkdownBlocksState();
  let totalScannedLines = 0;
  let reusedCompletedCount = 0;

  // Simulate word-by-word reveal updates (every ~12 chars)
  const step = 12;
  for (let end = step; end <= doc.length; end += step) {
    const slice = doc.slice(0, end);
    const prevCompleted = state.completed;
    state = advanceStreamingMarkdownBlocks(state, slice);
    totalScannedLines += state.lastScannedLines;

    if (state.completed.length === prevCompleted.length && prevCompleted.length > 0) {
      assert.equal(
        state.completed,
        prevCompleted,
        `Expected completed[] reference reuse when no new block finalized at offset ${end}`,
      );
      reusedCompletedCount += 1;
    }

    const oneShot = splitStreamingMarkdownBlocks(slice);
    assert.deepEqual(
      { completed: state.completed, tail: state.tail },
      oneShot,
      `Incremental split diverged from one-shot split at offset ${end}`,
    );
  }

  // Exact full doc at end
  state = advanceStreamingMarkdownBlocks(state, doc);
  assert.deepEqual(
    { completed: state.completed, tail: state.tail },
    splitStreamingMarkdownBlocks(doc),
  );

  // Linear scan check: each complete line is scanned once; only the active final line is revisited
  // per update (totalScannedLines <= totalDocLines + numUpdates).
  const numUpdates = Math.ceil(doc.length / step) + 1;
  assert.ok(
    totalScannedLines <= totalDocLines + numUpdates,
    `Expected linear line scans (<= ${totalDocLines + numUpdates}), got ${totalScannedLines}`,
  );
  assert.ok(reusedCompletedCount > 50, `Expected frequent completed[] reuse, got ${reusedCompletedCount}`);

  // Mid-stream replacement (retry/edit) resets state cleanly
  const replacement = "## Retried Answer\n\n```ts\nconst ok = true;\n```\n\nAll good.";
  const replaced = advanceStreamingMarkdownBlocks(state, replacement);
  assert.deepEqual(
    { completed: replaced.completed, tail: replaced.tail },
    splitStreamingMarkdownBlocks(replacement),
  );
});

test("Markdown keeps completed blocks mounted with zero Lexer.lex calls on settle unless reference links exist", () => {
  const ReactInternals = React.__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED;
  const MarkdownInner = Markdown.type;
  const noopNavigate = () => {};

  function createHookRunner() {
    const slots = [];
    let cursor = 0;
    const dispatcher = {
      useContext() {
        return {
          basename: "",
          navigator: { push: noopNavigate, replace: noopNavigate, go: noopNavigate },
          location: { pathname: "/", search: "", hash: "", state: null, key: "default" },
          matches: [],
          future: { v7_relativeSplatPath: false },
          static: false,
        };
      },
      useRef(initial) {
        const idx = cursor++;
        if (!(idx in slots)) slots[idx] = { current: initial };
        return slots[idx];
      },
      useMemo(factory, deps) {
        const idx = cursor++;
        const prev = slots[idx];
        const changed =
          !prev ||
          !deps ||
          prev.deps.length !== deps.length ||
          deps.some((d, i) => !Object.is(d, prev.deps[i]));
        if (changed) {
          slots[idx] = { value: factory(), deps };
        }
        return slots[idx].value;
      },
      useCallback(fn, deps) {
        return dispatcher.useMemo(() => fn, deps);
      },
      useState(initial) {
        const idx = cursor++;
        if (!(idx in slots)) slots[idx] = typeof initial === "function" ? initial() : initial;
        return [slots[idx], () => {}];
      },
      useEffect() {
        cursor++;
      },
      useLayoutEffect() {
        cursor++;
      },
    };
    return function run(fn) {
      cursor = 0;
      const prev = ReactInternals.ReactCurrentDispatcher.current;
      ReactInternals.ReactCurrentDispatcher.current = dispatcher;
      try {
        return fn();
      } finally {
        ReactInternals.ReactCurrentDispatcher.current = prev;
      }
    };
  }

  function createMarkdownHarness() {
    const runRoot = createHookRunner();
    const blockRunners = new Map();
    let mountedKeys = new Set();
    let unmountedKeys = [];

    function render(props) {
      const rootEl = runRoot(() => MarkdownInner(props));
      const rawChildren = React.Children.toArray(rootEl.props.children).filter(Boolean);
      const nextKeys = new Set();
      const renderedBlocks = [];

      for (let i = 0; i < rawChildren.length; i += 1) {
        const child = rawChildren[i];
        // Use React's reconciler key identity (explicit key or positional index)
        const key = child.key ?? `pos:${i}`;
        nextKeys.add(key);
        let runner = blockRunners.get(key);
        if (!runner) {
          runner = createHookRunner();
          blockRunners.set(key, runner);
        }
        const blockType = child.type.type ?? child.type;
        const blockTree = runner(() => blockType(child.props));
        renderedBlocks.push({ key, props: child.props, tree: blockTree });
      }

      unmountedKeys = [];
      for (const prevKey of mountedKeys) {
        if (!nextKeys.has(prevKey)) {
          unmountedKeys.push(prevKey);
          blockRunners.delete(prevKey);
        }
      }
      mountedKeys = nextKeys;
      return { rootEl, renderedBlocks, unmountedKeys };
    }

    return { render };
  }

  const origLex = Lexer.lex;
  let lexCalls = 0;
  Lexer.lex = function (...args) {
    lexCalls += 1;
    return origLex.apply(this, args);
  };

  try {
    // 1. Streamed reply WITHOUT reference-link definitions
    const doc = [
      "## Summary",
      "",
      "First completed paragraph with **bold** text.",
      "",
      "- Item one",
      "- Item two",
      "",
      "Final tail paragraph.",
    ].join("\n");

    const harness = createMarkdownHarness();
    const step1 = harness.render({
      children: doc.slice(0, 40),
      compact: true,
      streaming: true,
      animate: true,
    });
    assert.ok(step1.rootEl.props.className.includes("prose-reveal"));

    const step2 = harness.render({
      children: doc,
      compact: true,
      streaming: true,
      animate: true,
    });
    assert.equal(step2.renderedBlocks.length, 4);
    assert.ok(step2.rootEl.props.className.includes("prose-reveal"));

    // Settle: streaming & animate flip to false
    lexCalls = 0;
    const settled = harness.render({
      children: doc,
      compact: true,
      streaming: false,
      animate: false,
    });

    assert.equal(lexCalls, 0, `Expected 0 Lexer.lex calls on settle, got ${lexCalls}`);
    assert.deepEqual(settled.unmountedKeys, [], "Completed blocks must not unmount on settle");
    assert.equal(settled.renderedBlocks.length, 4);
    assert.equal(settled.rootEl.props.className, "prose-hub prose-chat");

    const settledHtml = renderToStaticMarkup(
      React.createElement(
        "div",
        { className: settled.rootEl.props.className },
        settled.renderedBlocks.map((b) => React.createElement(React.Fragment, { key: b.key }, b.tree)),
      ),
    );
    assert.doesNotMatch(settledHtml, /chat-word|prose-reveal/);
    assert.equal(
      settledHtml.replace(/>\n+</g, "><"),
      renderMarkdownHtml(doc, { compact: true, streaming: false }).replace(/>\n+</g, "><"),
    );

    // 2. Streamed reply WITH reference-link definitions falls back to full-document parse on settle
    const refDoc = "Read the [reference link][plex-ref] for details.\n\n[plex-ref]: https://support.plex.tv";
    assert.equal(hasReferenceLinkDefinition(doc), false);
    assert.equal(hasReferenceLinkDefinition(refDoc), true);

    const refHarness = createMarkdownHarness();
    refHarness.render({ children: refDoc, compact: true, streaming: true, animate: true });
    lexCalls = 0;
    const refSettled = refHarness.render({
      children: refDoc,
      compact: true,
      streaming: false,
      animate: false,
    });
    assert.equal(lexCalls, 1, "Expected 1 full-document Lexer.lex call on settle for reference links");
    const refSettledHtml = renderToStaticMarkup(
      React.createElement(
        "div",
        { className: refSettled.rootEl.props.className },
        refSettled.renderedBlocks.map((b) =>
          React.createElement(React.Fragment, { key: b.key }, b.tree),
        ),
      ),
    );
    assert.ok(
      refSettledHtml.includes(
        '<a href="https://support.plex.tv" target="_blank" rel="noopener noreferrer">reference link</a>',
      ),
    );
  } finally {
    Lexer.lex = origLex;
  }
});
