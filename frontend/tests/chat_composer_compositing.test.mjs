import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendDir = path.resolve(__dirname, "..");

const chatSrc = fs.readFileSync(path.join(frontendDir, "src/pages/Chat.tsx"), "utf8");
const chatEffectsSrc = fs.readFileSync(
  path.join(frontendDir, "src/components/ChatEffects.tsx"),
  "utf8",
);
const indexCss = fs.readFileSync(path.join(frontendDir, "src/index.css"), "utf8");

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

test("chat composer forms inside ComposerAuraShell omit backdrop-blur-*", () => {
  const composerMatches = [
    ...chatSrc.matchAll(/<ComposerAuraShell[^>]*>\s*<form[\s\S]*?>/g),
  ];
  assert.equal(
    composerMatches.length >= 1,
    true,
    "Expected the shared composer form inside ComposerAuraShell",
  );
  for (const match of composerMatches) {
    assert.doesNotMatch(
      match[0],
      /\bbackdrop-blur(?:-[a-z0-9[\]]+)?\b/,
      `Composer form must not apply backdrop-blur: ${match[0]}`,
    );
  }
});

test("ThinkingPill omits backdrop-blur-* and uses an opaque dark warm background", () => {
  const pillMatch = /export function ThinkingPill[\s\S]*?^}/m.exec(chatEffectsSrc);
  assert.ok(pillMatch, "Expected ThinkingPill component in ChatEffects.tsx");
  assert.doesNotMatch(
    pillMatch[0],
    /\bbackdrop-blur(?:-[a-z0-9[\]]+)?\b/,
    "ThinkingPill must not apply backdrop-blur",
  );

  const pillCss = extractCssBlock(indexCss, /\.chat-thinking-pill\s*\{/);
  assert.doesNotMatch(
    pillCss,
    /background:\s*rgb\([^)]*\/\s*0\.[0-8]/,
    ".chat-thinking-pill should use an opaque background without backdrop-blur",
  );
  assert.match(
    pillCss,
    /background:\s*(?:#[0-9a-f]{6}|rgb\(\s*\d+\s+\d+\s+\d+\s*\)|var\(--color-surface-pill\))/i,
    ".chat-thinking-pill should define an opaque dark warm tint",
  );
});

test(".chat-composer-shell keeps box-shadow static and delegates active glow to composited ::after opacity", () => {
  const shellCss = extractCssBlock(indexCss, /\.chat-composer-shell\s*\{/);
  const transitionMatch = /transition\s*:([^;]+);/.exec(shellCss);
  assert.ok(transitionMatch, "Expected transition property on .chat-composer-shell");
  assert.doesNotMatch(
    transitionMatch[1],
    /\bbox-shadow\b/,
    ".chat-composer-shell must not transition box-shadow",
  );
  assert.doesNotMatch(
    transitionMatch[1],
    /\bbackground-color\b/,
    ".chat-composer-shell must not transition background-color",
  );

  // Active states should not override box-shadow or background-color on .chat-composer-shell
  assert.doesNotMatch(
    indexCss,
    /\.chat-composer-stage\[data-chat-state="[^"]+"\]\s+\.chat-composer-shell\s*\{[^}]*(?:box-shadow|background-color)/,
    ".chat-composer-shell should not mutate box-shadow or background-color across chat states",
  );

  // Outer glow should be on .chat-composer-stage::after transitioning opacity
  const glowCss = extractCssBlock(indexCss, /\.chat-composer-stage::after\s*\{/);
  assert.match(glowCss, /box-shadow\s*:/);
  assert.match(glowCss, /pointer-events\s*:\s*none/);
  assert.match(glowCss, /transition\s*:[^;]*\bopacity\b/);
  for (const state of ["focused", "typing", "replying"]) {
    assert.match(
      indexCss,
      new RegExp(`\\.chat-composer-stage\\[data-chat-state="${state}"\\]::after\\s*\\{[^}]*opacity\\s*:`),
      `Expected opacity progression on .chat-composer-stage[data-chat-state="${state}"]::after`,
    );
  }
});

test(".chat-rim-spinner uses inset linear-gradient and opacity pulse instead of 130% rotating square", () => {
  const rimCss = extractCssBlock(indexCss, /\.chat-rim-spinner\s*\{/);
  assert.doesNotMatch(rimCss, /width\s*:\s*130%/, ".chat-rim-spinner must not use width: 130%");
  assert.doesNotMatch(
    rimCss,
    /aspect-ratio\s*:\s*1/,
    ".chat-rim-spinner must not use aspect-ratio: 1",
  );
  assert.doesNotMatch(
    rimCss,
    /conic-gradient\s*\(/,
    ".chat-rim-spinner must not rasterize a rotating conic-gradient",
  );
  assert.match(rimCss, /inset\s*:\s*0/);
  assert.match(rimCss, /linear-gradient\s*\(/);

  assert.doesNotMatch(
    indexCss,
    /chat-rim-orbit/,
    "Rotating chat-rim-orbit animation should be replaced by opacity pulse",
  );
  assert.match(
    indexCss,
    /@media\s*\(prefers-reduced-motion:\s*no-preference\)[\s\S]*?\.chat-composer-stage\[data-chat-state="focused"\]\s+\.chat-rim-spinner\s*\{[^}]*animation\s*:\s*chat-rim-pulse/,
    "Expected opacity pulse animation gated behind prefers-reduced-motion: no-preference",
  );
});
