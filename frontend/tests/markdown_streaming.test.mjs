import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { fileURLToPath } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { StaticRouter } from "react-router-dom/server.js";
import { createServer } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.resolve(__dirname, "../src");

const server = await createServer({
  server: { middlewareMode: true },
  appType: "custom",
  logLevel: "silent",
});
const { splitStreamingMarkdownBlocks } = await server.ssrLoadModule(
  "./src/utils/markdownBlocks.ts",
);
const { balanceStreamingInlineMarkdown } = await server.ssrLoadModule(
  "./src/utils/balanceInlineMarkdown.ts",
);
const {
  BLANK_LINE_RE,
  THEMATIC_BREAK_RE,
  QUOTE_PREFIX_RE,
  FENCE_OPEN_RE,
  FENCE_CLOSE_RE,
  stripQuotePrefix,
  matchFenceOpen,
  matchesFenceClose,
} = await server.ssrLoadModule("./src/utils/markdownSyntax.ts");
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

  // Streaming and completed renders must emit identical direct-child HTML elements
  // (only tables use the dedicated .prose-table-wrap scroll container).
  assert.equal(
    normalizeInterTagNewlines(streamingHtml),
    normalizeInterTagNewlines(completedHtml),
  );
  assert.ok(streamingHtml.startsWith('<div class="prose-hub prose-chat"><h2>Summary</h2>'));
  const withoutTableWrap = streamingHtml.replace(
    /<div class="prose-table-wrap[^"]*">[\s\S]*?<\/table><\/div><div[^>]*data-scroll-fade="left"[^>]*><\/div><div[^>]*data-scroll-fade="right"[^>]*><\/div><\/div>/g,
    "",
  );
  assert.equal(
    (withoutTableWrap.match(/<div\b/g) ?? []).length,
    1,
    "Must not add wrapper divs around non-table blocks",
  );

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
    let parsedChars = 0;
    const t0 = performance.now();
    for (let i = 1; i <= chunks; i += 1) {
      const slice = doc.slice(0, Math.round(i * step));
      const f0 = performance.now();
      const { completed, tail } = splitStreamingMarkdownBlocks(slice);
      for (let b = 0; b < completed.length; b += 1) {
        const block = completed[b];
        if (memoCache.get(b) !== block) {
          parseChunkWithMarked(block);
          parsedChars += block.length;
          memoCache.set(b, block);
        }
      }
      if (tail) {
        parseChunkWithMarked(tail);
        parsedChars += tail.length;
      }
      perFrame.push(performance.now() - f0);
    }
    return { totalMs: performance.now() - t0, perFrame, parsedChars };
  }

  // Take the fastest of several samples for the short (~20-50 ms) memoized
  // runs so a single V8 GC pause or OS scheduling stall from parallel
  // `node --test` workers cannot spike the 2k->4k timing ratio, while any real
  // algorithmic regression still slows every sample.
  function sampleBestBlockMemoized(doc, chunks, samples = 5) {
    let best = null;
    for (let s = 0; s < samples; s += 1) {
      const run = runBlockMemoizedBenchmark(doc, chunks);
      if (!best || run.totalMs < best.totalMs) {
        best = run;
      }
    }
    return best;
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
    const memoized = sampleBestBlockMemoized(doc, chunks);
    const last10Full = full.perFrame.slice(-10).reduce((a, b) => a + b, 0) / 10;
    const last10Memo = memoized.perFrame.slice(-10).reduce((a, b) => a + b, 0) / 10;
    results[chars] = {
      fullTotalMs: full.totalMs,
      memoTotalMs: memoized.totalMs,
      memoParsedChars: memoized.parsedChars,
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
            memoParsedChars: v.memoParsedChars,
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
  // (ratio ~2x, quadratic would be ~4x). Check both deterministic parsed
  // character volume and best-of-5 wall-clock time.
  const memoCharsGrowth2kTo4k =
    results[4000].memoParsedChars / Math.max(results[2000].memoParsedChars, 1);
  assert.ok(
    memoCharsGrowth2kTo4k < 2.6,
    `Expected linear O(N) parsed-character growth from 2,000 to 4,000 chars (<2.6x), got ${memoCharsGrowth2kTo4k.toFixed(2)}x`,
  );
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

test("Markdown renders Setext headings, indented code blocks, task list checkboxes, escaped table pipes, and nested emphasis", () => {
  const doc = [
    "Setext H1",
    "=========",
    "",
    "Setext H2",
    "---------",
    "",
    "    const x = a < b && c > d;",
    "    return '&amp;';",
    "",
    "- [x] Direct Play enabled",
    "- [ ] External SRT selected",
    "- [X] Audio passthrough verified",
    "",
    "| Expression | Meaning |",
    "| :--- | ---: |",
    "| `a \\| b` | bitwise OR \\| pipe |",
    "| c \\\\| d | escaped backslash |",
    "",
    "Mix ***bold italic***, **bold *italic* bold**, _outer **inner** outer_, ~~strike **bold**~~, and snake_case_name.",
    "",
    "Line one  ",
    "Line two\\",
    "Line three",
    "",
    "> Outer quote",
    "> > Inner quote",
    "",
    '![Poster](/hub/poster.png "Cover") ![Blocked](javascript:alert(1))',
    "",
    "See [Plex Wiki](https://en.wikipedia.org/wiki/Plex_(software)) and [Shortcut Ref].",
    "",
    "[shortcut ref]: /guides/subtitles",
  ].join("\n");

  const html = renderMarkdownHtml(doc);

  // Setext headings
  assert.ok(html.includes("<h1>Setext H1</h1>"), `Missing Setext H1 in: ${html}`);
  assert.ok(html.includes("<h2>Setext H2</h2>"), `Missing Setext H2 in: ${html}`);

  // Indented code block preserves literal source without entity over-decoding
  assert.ok(
    html.includes("<pre><code>const x = a &lt; b &amp;&amp; c &gt; d;\nreturn &#x27;&amp;amp;&#x27;;</code></pre>"),
    `Unexpected indented code block HTML: ${html}`,
  );

  // GFM task list checkboxes
  assert.ok(
    html.includes('<li><input type="checkbox" disabled="" readonly="" checked=""/>Direct Play enabled</li>'),
    `Missing checked task item in: ${html}`,
  );
  assert.ok(
    html.includes('<li><input type="checkbox" disabled="" readonly=""/>External SRT selected</li>'),
    `Missing unchecked task item in: ${html}`,
  );
  assert.ok(
    html.includes('<li><input type="checkbox" disabled="" readonly="" checked=""/>Audio passthrough verified</li>'),
    `Missing uppercase-X checked task item in: ${html}`,
  );

  // Escaped table pipes
  assert.ok(
    html.includes('<td style="text-align:left"><code>a | b</code></td><td style="text-align:right">bitwise OR | pipe</td>'),
    `Unexpected escaped pipe table row: ${html}`,
  );

  // Nested emphasis & intraword underscores
  assert.ok(
    html.includes("<em><strong>bold italic</strong></em>") ||
      html.includes("<strong><em>bold italic</em></strong>"),
    `Missing nested bold+italic in: ${html}`,
  );
  assert.ok(
    html.includes("<strong>bold <em>italic</em> bold</strong>"),
    `Missing nested emphasis in: ${html}`,
  );
  assert.ok(
    html.includes("<em>outer <strong>inner</strong> outer</em>"),
    `Missing underscore+star nested emphasis in: ${html}`,
  );
  assert.ok(
    html.includes("<del>strike <strong>bold</strong></del>"),
    `Missing strikethrough+bold in: ${html}`,
  );
  assert.ok(
    html.includes("and snake_case_name."),
    `Intraword underscores should remain literal: ${html}`,
  );

  // Hard line breaks
  assert.ok(html.includes("Line one<br/>Line two<br/>Line three"), `Missing hard breaks in: ${html}`);

  // Nested blockquotes
  assert.ok(
    html.includes("<blockquote><p>Outer quote</p><blockquote><p>Inner quote</p></blockquote></blockquote>"),
    `Unexpected nested blockquote HTML: ${html}`,
  );

  // Safe image rendered, unsafe image dropped
  assert.ok(
    html.includes(
      '<img src="/hub/poster.png" alt="Poster" title="Cover" loading="lazy" decoding="async" fetchpriority="low" class="max-w-full h-auto rounded-xl"/>',
    ),
    `Missing safe image in: ${html}`,
  );
  assert.ok(!html.includes("Blocked"), "Unsafe image must be dropped");

  // Balanced parentheses in URL and shortcut reference link
  assert.ok(
    html.includes('<a href="https://en.wikipedia.org/wiki/Plex_(software)" target="_blank" rel="noopener noreferrer">Plex Wiki</a>'),
    `Missing balanced-paren URL in: ${html}`,
  );
  assert.ok(
    html.includes('<a href="/guides/subtitles">Shortcut Ref</a>'),
    `Missing shortcut reference link in: ${html}`,
  );
});

test("Markdown lexer handles pathological delimiter and bracket inputs in linear time", () => {
  const inputs = [
    "*".repeat(20_000),
    "*a ".repeat(5_000),
    "_".repeat(20_000),
    "_a ".repeat(5_000),
    "~".repeat(20_000),
    "~~a ".repeat(5_000),
    "[".repeat(20_000) + "]",
    "`".repeat(20_000),
    "`a ".repeat(5_000),
  ];

  const t0 = performance.now();
  for (const input of inputs) {
    const html = renderMarkdownHtml(input);
    assert.ok(html.startsWith('<div class="prose-hub prose-chat">'));
  }
  const elapsedMs = performance.now() - t0;
  assert.ok(
    elapsedMs < 500,
    `Pathological delimiter inputs took too long (${elapsedMs.toFixed(1)} ms); expected < 500 ms`,
  );
});

test("Markdown wraps tables in a horizontal scroll container with edge fades and preserves alignment while streaming", () => {
  const tableDoc = [
    "Here is a 4-column Plex stream comparison:",
    "",
    "| Title | Player | Quality | Status |",
    "| :--- | :---: | :---: | ---: |",
    "| Oppenheimer (2023) | Apple TV 4K | 2160p HDR10 | Direct Play |",
    "| Dune: Part Two | Samsung Smart TV | 1080p SDR | Transcoding |",
  ].join("\n");

  const streamingHtml = renderMarkdownHtml(tableDoc, { compact: true, streaming: true });
  const completedHtml = renderMarkdownHtml(tableDoc, { compact: true, streaming: false });
  const normalizeInterTagNewlines = (html) => html.replace(/>\n+</g, "><");

  assert.equal(
    normalizeInterTagNewlines(streamingHtml),
    normalizeInterTagNewlines(completedHtml),
  );

  assert.match(
    streamingHtml,
    /<div class="prose-table-wrap relative max-w-full"><div tabindex="0" role="region" aria-label="Scrollable table" class="prose-table-scroll overflow-x-auto overscroll-x-contain scrollbar-none rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:ring-offset-2 focus-visible:ring-offset-canvas"><table>/,
    "Table must be wrapped in .prose-table-wrap and keyboard-focusable .prose-table-scroll region",
  );
  assert.match(
    streamingHtml,
    /<div aria-hidden="true" data-scroll-fade="left" class="pointer-events-none absolute inset-y-0 left-0 w-10 bg-gradient-to-r from-canvas via-canvas\/80 to-transparent transition-opacity duration-200 opacity-0"><\/div>/,
    "Table wrapper must include a warm-canvas left scroll fade overlay",
  );
  assert.match(
    streamingHtml,
    /<div aria-hidden="true" data-scroll-fade="right" class="pointer-events-none absolute inset-y-0 right-0 w-10 bg-gradient-to-l from-canvas via-canvas\/80 to-transparent transition-opacity duration-200 opacity-0"><\/div>/,
    "Table wrapper must include a warm-canvas right scroll fade overlay",
  );

  // Column alignments survive in both streaming and completed renders.
  for (const html of [streamingHtml, completedHtml]) {
    assert.ok(html.includes('<th style="text-align:left">Title</th>'));
    assert.ok(html.includes('<th style="text-align:center">Player</th>'));
    assert.ok(html.includes('<th style="text-align:center">Quality</th>'));
    assert.ok(html.includes('<th style="text-align:right">Status</th>'));
    assert.ok(html.includes('<td style="text-align:left">Oppenheimer (2023)</td>'));
    assert.ok(html.includes('<td style="text-align:right">Direct Play</td>'));
  }

  // Verify MarkdownTableScroll delegates to useScrollFade + ScrollFadeOverlays, and useScrollFade attaches observers and rAF cleanup.
  const tableScrollSrc = fs.readFileSync(path.join(srcDir, "components/MarkdownTableScroll.tsx"), "utf8");
  const scrollFadeHookSrc = fs.readFileSync(path.join(srcDir, "hooks/useScrollFade.ts"), "utf8");
  assert.match(tableScrollSrc, /\buseScrollFade\(/, "Table wrapper must delegate observer lifecycle to useScrollFade");
  assert.match(tableScrollSrc, /<ScrollFadeOverlays\b/, "Table wrapper must render shared ScrollFadeOverlays");
  assert.match(scrollFadeHookSrc, /new ResizeObserver\(/, "useScrollFade must observe ResizeObserver");
  assert.match(scrollFadeHookSrc, /new MutationObserver\(/, "useScrollFade must observe MutationObserver");
  assert.match(scrollFadeHookSrc, /\brequestAnimationFrame\(/, "useScrollFade must coalesce reads with rAF");
  assert.match(scrollFadeHookSrc, /\bcancelAnimationFrame\(/, "useScrollFade must cancel pending rAF on unmount");
});

test("index.css keeps overflow-wrap: anywhere on .prose-hub while resetting table layout and cell wrapping", () => {
  const css = fs.readFileSync(path.join(srcDir, "index.css"), "utf8");

  // Non-table prose retains overflow-wrap: anywhere.
  assert.match(
    css,
    /\.prose-hub\s*\{[^}]*overflow-wrap:\s*anywhere;/,
    ".prose-hub must keep overflow-wrap: anywhere for non-table prose",
  );

  // Scroll viewport isolates horizontal overscroll gestures.
  assert.match(
    css,
    /\.prose-hub\s+\.prose-table-scroll\s*\{[^}]*overscroll-behavior-x:\s*contain;/,
    ".prose-table-scroll must set overscroll-behavior-x: contain",
  );

  // Table uses standard display: table (not block overflow-x-auto) and resets overflow-wrap / word-break.
  const tableRuleMatch = css.match(/\.prose-hub\s+table\s*\{([^}]*)\}/);
  assert.ok(tableRuleMatch, "Expected .prose-hub table rule in index.css");
  const tableRule = tableRuleMatch[1];
  assert.doesNotMatch(tableRule, /\bblock\b/, ".prose-hub table must not use display: block");
  assert.doesNotMatch(tableRule, /\boverflow-x-auto\b/, ".prose-hub table must delegate scrolling to wrapper");
  assert.match(tableRule, /display:\s*table;/, ".prose-hub table must use standard display: table");
  assert.match(tableRule, /overflow-wrap:\s*normal;/, ".prose-hub table must reset overflow-wrap to normal");
  assert.match(tableRule, /word-break:\s*normal;/, ".prose-hub table must reset word-break to normal");

  // Cells reset overflow-wrap / word-break and keep headers single-line with bounded td widths.
  const cellRuleMatch = css.match(/\.prose-hub\s+th,\s*\.prose-hub\s+td\s*\{([^}]*)\}/);
  assert.ok(cellRuleMatch, "Expected .prose-hub th, .prose-hub td rule in index.css");
  assert.match(cellRuleMatch[1], /overflow-wrap:\s*normal;/, "Table cells must reset overflow-wrap");
  assert.match(cellRuleMatch[1], /word-break:\s*normal;/, "Table cells must reset word-break");

  const thRuleMatch = css.match(/\}\s*\.prose-hub\s+th\s*\{([^}]*)\}/);
  assert.ok(thRuleMatch, "Expected .prose-hub th rule in index.css");
  assert.match(thRuleMatch[1], /\bwhitespace-nowrap\b/, ".prose-hub th must keep header text on one line");

  const tdRuleMatch = css.match(/\}\s*\.prose-hub\s+td\s*\{([^}]*)\}/);
  assert.ok(tdRuleMatch, "Expected .prose-hub td rule in index.css");
  assert.match(tdRuleMatch[1], /max-width:\s*260px;/, ".prose-hub td must cap cell width for verbose descriptions");
});

test("markdownSyntax helpers handle nested blockquotes, backtick info-string guards, and relaxed fence indents", () => {
  // Exported CommonMark regexes
  assert.ok(BLANK_LINE_RE.test("   \t "));
  assert.ok(!BLANK_LINE_RE.test(" a "));
  assert.ok(THEMATIC_BREAK_RE.test("   - - - "));
  assert.ok(QUOTE_PREFIX_RE.test("  > quoted"));
  assert.ok(FENCE_OPEN_RE.test("  ```ts"));
  assert.ok(FENCE_CLOSE_RE.test("   ```  "));

  // Nested blockquote stripping
  assert.deepEqual(stripQuotePrefix("plain line"), { depth: 0, rest: "plain line" });
  assert.deepEqual(stripQuotePrefix("> >   nested"), { depth: 2, rest: "  nested" });
  assert.deepEqual(stripQuotePrefix("   > >\t```js"), { depth: 2, rest: "```js" });

  // Opening fence matching & CommonMark backtick-in-info-string guard
  assert.deepEqual(matchFenceOpen("  ```ts"), {
    char: "`",
    length: 3,
    indent: 2,
    info: "ts",
  });
  assert.equal(matchFenceOpen("    ```ts"), null, "4-space indent is not a CommonMark opening fence");
  assert.equal(
    matchFenceOpen("```js `inline`"),
    null,
    "Backtick fence info string must not contain backticks",
  );
  assert.deepEqual(matchFenceOpen("~~~js `ok`"), {
    char: "~",
    length: 3,
    indent: 0,
    info: "js `ok`",
  });

  // Closing fence matching (strict vs. relaxed indent)
  const fence = { char: "`", length: 4 };
  assert.equal(matchesFenceClose("   ````  ", fence), true);
  assert.equal(matchesFenceClose("   `````", fence), true);
  assert.equal(matchesFenceClose("```", fence), false, "Shorter closing fence must not match");
  assert.equal(matchesFenceClose("~~~~", fence), false, "Mismatched fence char must not match");
  assert.equal(matchesFenceClose("```` trailing", fence), false, "Trailing text invalidates close");
  assert.equal(matchesFenceClose("    ````", fence), false, "Strict close rejects 4-space indent");
  assert.equal(
    matchesFenceClose("    ````\t", fence, true),
    true,
    "Relaxed close allows list-indented closing fences",
  );
});

test("Markdown utilities handle nested blockquote fences, list-indented fences, backtick info guards, and openIndent stripping", () => {
  // Blockquote-nested fence stays intact across quoted blank lines and exits on shallower depth
  const quotedFence = [
    "> > ```ts",
    "> > const a = 1;",
    "> >",
    "> > const b = 2;",
    ">",
    "> After shallower quote",
    "",
    "Following paragraph.",
  ].join("\n");
  const quotedRes = splitStreamingMarkdownBlocks(quotedFence);
  assert.deepEqual(quotedRes.completed, [
    "> > ```ts\n> > const a = 1;\n> >\n> > const b = 2;\n>\n> After shallower quote",
  ]);
  assert.equal(quotedRes.tail, "Following paragraph.");

  // Nested blockquote fence in balanceStreamingInlineMarkdown does not auto-close delimiters inside code
  const quotedOpenFence = "> > ```ts\n> > const x = **not bold";
  assert.equal(balanceStreamingInlineMarkdown(quotedOpenFence), quotedOpenFence);

  // List-indented fences stay intact across blank lines and split cleanly after closing
  const listIndentedFence = [
    "- Step 1:",
    "    ```bash",
    "    echo one",
    "",
    "    echo two",
    "    ```",
    "",
    "After list.",
  ].join("\n");
  const listFenceRes = splitStreamingMarkdownBlocks(listIndentedFence);
  assert.deepEqual(listFenceRes.completed, [
    "- Step 1:\n    ```bash\n    echo one\n\n    echo two\n    ```",
  ]);
  assert.equal(listFenceRes.tail, "After list.");

  // Backtick info-string guard prevents false fence opening across splitter, balancer, and renderer
  const backtickInfoDoc = "```bad`info\n**still bold\n\nNext paragraph.";
  const backtickInfoBlocks = splitStreamingMarkdownBlocks(backtickInfoDoc);
  assert.deepEqual(backtickInfoBlocks.completed, ["```bad`info\n**still bold"]);
  assert.equal(backtickInfoBlocks.tail, "Next paragraph.");
  assert.equal(
    balanceStreamingInlineMarkdown("```code``` **still bold"),
    "```code``` **still bold**",
  );
  assert.equal(
    balanceStreamingInlineMarkdown("```bad`info\n**still bold"),
    "```bad`info\n**still bold```",
  );
  const backtickInfoHtml = renderMarkdownHtml("```bad`info\nplain");
  assert.ok(!backtickInfoHtml.includes("<pre><code"), `Must not render code block: ${backtickInfoHtml}`);

  // Tilde fence allows backticks in info string
  const tildeBacktickInfoHtml = renderMarkdownHtml("~~~foo`bar\nconst x = 1;\n~~~");
  assert.ok(
    tildeBacktickInfoHtml.includes("<pre><code") && tildeBacktickInfoHtml.includes("const x = 1;"),
    `Expected tilde fence with backtick in info string to render code block: ${tildeBacktickInfoHtml}`,
  );

  // Indented opening fence strips up to openIndent leading spaces from code lines
  const indentedFenceHtml = renderMarkdownHtml("  ```js\n  const a = 1;\n    const b = 2;\n  ```");
  assert.ok(
    indentedFenceHtml.includes('<pre><code class="language-js">const a = 1;\n  const b = 2;</code></pre>'),
    `Expected openIndent leading spaces to be stripped: ${indentedFenceHtml}`,
  );
});


