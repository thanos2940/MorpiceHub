import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendDir = path.resolve(__dirname, "..");
const srcDir = path.join(frontendDir, "src");

const indexCss = fs.readFileSync(path.join(srcDir, "index.css"), "utf8");
const chatSrc = fs.readFileSync(path.join(srcDir, "pages/Chat.tsx"), "utf8");
const motionSrc = fs.readFileSync(path.join(srcDir, "components/Motion.tsx"), "utf8");
const chatEffectsSrc = fs.readFileSync(path.join(srcDir, "components/ChatEffects.tsx"), "utf8");

function extractCssBlock(css, selectorPattern) {
  const match = selectorPattern.exec(css);
  assert.ok(match, `Expected CSS rule matching ${selectorPattern}`);
  const start = match.index + match[0].length;
  let depth = 1;
  let idx = start;
  while (idx < css.length && depth > 0) {
    if (css[idx] === "{") depth += 1;
    else if (css[idx] === "}") depth -= 1;
    idx += 1;
  }
  return css.slice(start, idx - 1);
}

function collectSourceFiles(dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectSourceFiles(fullPath));
    } else if (/\.(ts|tsx|css)$/.test(entry.name)) {
      results.push(fullPath);
    }
  }
  return results;
}

const server = await createServer({
  server: { middlewareMode: true, hmr: false },
  appType: "custom",
  logLevel: "silent",
});

test.after(async () => {
  await server.close();
});

test(".nav-bar transitions only opacity on ::before and .bar-btn omits backdrop-filter and box-shadow transitions", () => {
  const navBarCss = extractCssBlock(indexCss, /\.nav-bar\s*\{/);
  assert.doesNotMatch(
    navBarCss,
    /transition\s*:/,
    ".nav-bar itself must not transition backdrop-filter, background-color, or box-shadow",
  );
  assert.doesNotMatch(
    indexCss,
    /\.nav-bar\[data-scrolled="true"\]\s*\{/,
    ".nav-bar[data-scrolled=\"true\"] should toggle ::before opacity rather than mutating .nav-bar directly",
  );

  const navBeforeCss = extractCssBlock(indexCss, /\.nav-bar::before\s*\{/);
  assert.match(navBeforeCss, /position\s*:\s*absolute/);
  assert.match(navBeforeCss, /inset\s*:\s*0/);
  assert.match(navBeforeCss, /pointer-events\s*:\s*none/);
  assert.match(navBeforeCss, /backdrop-filter\s*:/);
  assert.match(navBeforeCss, /-webkit-backdrop-filter\s*:/);
  assert.match(navBeforeCss, /background-color\s*:/);
  assert.match(navBeforeCss, /box-shadow\s*:/);
  assert.match(navBeforeCss, /opacity\s*:\s*0/);
  assert.match(navBeforeCss, /transition\s*:\s*opacity\b[^;]*;/);

  const navScrolledBeforeCss = extractCssBlock(
    indexCss,
    /\.nav-bar\[data-scrolled="true"\]::before\s*\{/,
  );
  assert.match(navScrolledBeforeCss, /opacity\s*:\s*1/);

  const barBtnCss = extractCssBlock(indexCss, /\.bar-btn\s*\{/);
  assert.doesNotMatch(barBtnCss, /backdrop-filter/, ".bar-btn must not apply backdrop-filter");
  assert.doesNotMatch(
    barBtnCss,
    /transition-\[[^\]]*box-shadow[^\]]*\]/,
    ".bar-btn must not transition box-shadow",
  );
  assert.match(barBtnCss, /background-color\s*:/);
  assert.match(barBtnCss, /box-shadow\s*:/);
});

test(".prose-reveal .chat-word and @keyframes chat-word-in remain intact", () => {
  assert.match(indexCss, /\.prose-reveal\s+\.chat-word\s*\{[\s\S]*?animation:\s*chat-word-in\b/);
  assert.match(indexCss, /@keyframes\s+chat-word-in\s*\{/);
});

test("the approved chat aura keeps all five lights, their grain and the dense dots", () => {
  assert.equal((chatEffectsSrc.match(/chat-stage-lobe chat-stage-lobe-\d/g) ?? []).length, 5);
  assert.match(chatEffectsSrc, /chat-stage-grain/);
  assert.match(indexCss, /\.chat-stage-lobe\s*\{[^}]*mix-blend-mode\s*:\s*screen/);
  assert.match(chatEffectsSrc, /pitch:\s*wide\s*\?\s*11\s*:\s*10/);
});

test("zero progress bars animate width or inline-size and all use scaleX with ARIA progressbar semantics", async () => {
  // CSS must not transition width or inline-size on progress bars
  assert.doesNotMatch(indexCss, /\.progress\s*>\s*span\s*\{[^}]*transition-\[width\]/);
  assert.doesNotMatch(indexCss, /progress\.hub-progress/);
  assert.doesNotMatch(indexCss, /transition\s*:\s*inline-size/);

  const progressFillCss = extractCssBlock(indexCss, /\.progress\s*>\s*span\s*\{/);
  assert.match(progressFillCss, /origin-left/);
  assert.match(progressFillCss, /transition-transform/);

  const hubFillCss = extractCssBlock(indexCss, /\.hub-progress-fill\s*\{/);
  assert.match(hubFillCss, /origin-left/);
  assert.match(hubFillCss, /transition-transform/);

  // No native <progress> elements or width-animated progress bars remain in frontend/src
  for (const filePath of collectSourceFiles(srcDir)) {
    const content = fs.readFileSync(filePath, "utf8");
    const relPath = path.relative(frontendDir, filePath);
    assert.doesNotMatch(
      content,
      /<progress\b/,
      `Found native <progress> element in ${relPath}; use compositor-only ProgressBar instead`,
    );
    assert.doesNotMatch(
      content,
      /transition-\[width\]/,
      `Found layout-triggering transition-[width] in ${relPath}`,
    );
  }

  // Chat.tsx live download strip uses scaleX + origin-left + transition-transform
  assert.match(
    chatSrc,
    /role="progressbar"[\s\S]*?origin-left[\s\S]*?transition-transform[\s\S]*?scaleX\(/,
    "Chat.tsx download strip must animate via scaleX with origin-left and transition-transform",
  );

  // Motion.tsx exports both AnimatedProgress and ProgressBar with scaleX + ARIA attributes
  assert.match(motionSrc, /export function AnimatedProgress\b/);
  assert.match(motionSrc, /export function ProgressBar\b/);

  const React = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { AnimatedProgress, ProgressBar } = await server.ssrLoadModule("./src/components/Motion.tsx");

  const animatedHtml = renderToStaticMarkup(
    React.createElement(AnimatedProgress, {
      value: 42,
      active: true,
      ariaLabel: "Download progress",
    }),
  );
  assert.match(animatedHtml, /role="progressbar"/);
  assert.match(animatedHtml, /aria-valuemin="0"/);
  assert.match(animatedHtml, /aria-valuemax="100"/);
  assert.match(animatedHtml, /aria-valuenow="42"/);
  assert.match(animatedHtml, /aria-label="Download progress"/);
  assert.match(animatedHtml, /transform:scaleX\(0\.42\)/);
  assert.doesNotMatch(animatedHtml, /width:\s*42%/);

  const barHtml = renderToStaticMarkup(
    React.createElement(ProgressBar, {
      value: 3,
      max: 5,
      toneClass: "hub-progress-ok",
      ariaLabel: "Movies: 3 / 5",
    }),
  );
  assert.match(barHtml, /role="progressbar"/);
  assert.match(barHtml, /aria-valuemin="0"/);
  assert.match(barHtml, /aria-valuemax="5"/);
  assert.match(barHtml, /aria-valuenow="3"/);
  assert.match(barHtml, /aria-label="Movies: 3 \/ 5"/);
  assert.match(barHtml, /hub-progress hub-progress-ok/);
  assert.match(barHtml, /hub-progress-fill/);
  assert.match(barHtml, /transform:scaleX\(0\.6\)/);
});
