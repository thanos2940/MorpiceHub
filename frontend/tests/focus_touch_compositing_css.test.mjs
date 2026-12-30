import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

import postcss from "postcss";
import tailwindcss from "tailwindcss";

import tailwindConfig from "../tailwind.config.js";

const read = (rel) => fs.readFileSync(new URL(`../${rel}`, import.meta.url), "utf8");
const cssPath = fileURLToPath(new URL("../src/index.css", import.meta.url));

// Compile the real stylesheet so assertions see what browsers get, @apply included.
const compiled = await postcss([
  tailwindcss({
    ...tailwindConfig,
    content: [
      {
        raw: "btn btn-sm btn-wrap btn-plain group-list row row-press glass material material-thick nav-bar chat-stage-lobe chat-stage-grain chat-composer-stage flex-wrap gap-2",
      },
    ],
  }),
]).process(read("src/index.css"), { from: cssPath });

const MOBILE_TIER = "(max-width: 1023px), (pointer: coarse)";

/** Merged declarations of every rule listing `selector`, inside `media` or outside any. */
function styles(selector, media = null) {
  const out = {};
  compiled.root.walkRules((rule) => {
    const parent = rule.parent.type === "atrule" ? rule.parent.params : null;
    if (parent !== media || !rule.selectors.includes(selector)) return;
    rule.walkDecls((decl) => {
      out[decl.prop] = decl.value;
    });
  });
  return out;
}

test(".btn-plain changes fill, never opacity, on hover and press", () => {
  const states = [];
  compiled.root.walkRules(/\.btn-plain:(hover|active)/, (rule) => {
    rule.walkDecls((decl) => states.push([rule.selector, decl.prop, decl.value]));
  });
  assert.deepEqual(
    states.map(([selector, prop]) => [selector, prop]),
    [
      [".btn-plain:hover", "background-color"],
      [".btn-plain:active", "background-color"],
    ],
  );
});

test(".btn-sm tops its target up to 44px without bleeding from taller pills", () => {
  const after = styles(".btn-sm::after");
  assert.equal(after.height, "max(100%, 44px)");
  assert.equal(after.width, "max(100%, 44px)");
  assert.equal(after.inset, undefined);
  assert.equal(styles(".btn-wrap::after").content, "none");
});

test("wrapped .btn-sm rows are spaced by at least the combined hit-target bleed", () => {
  const minHeight = parseFloat(styles(".btn-sm")["min-height"]);
  const bleedPerPill = (44 - minHeight) / 2;
  const rowGap = parseFloat(styles(".flex-wrap:has(> .btn-sm:not(.btn-wrap))")["row-gap"]);
  assert.ok(rowGap >= bleedPerPill * 2, `row gap ${rowGap}px < ${bleedPerPill * 2}px`);
});

test(".group-list draws row focus rings inside its clipped edge", () => {
  assert.equal(styles(".group-list").overflow, "hidden");
  for (const selector of [
    ".group-list > :focus-visible",
    ".group-list .row:focus-visible",
    ".group-list .row-press:focus-visible",
  ]) {
    assert.equal(styles(selector)["outline-offset"], "-2px", selector);
  }
});

test("ScrollFadeStrip reserves room for the outer focus ring and every caller keeps it", () => {
  const strip = read("src/components/ScrollFadeStrip.tsx");
  assert.match(strip, /-mt-1 pt-1 pb-1 scroll-px-10/);
  const ring = styles(":focus-visible");
  assert.equal(parseFloat(ring.outline) + parseFloat(ring["outline-offset"]), 4, "pt-1/pb-1 equal ring reach");
  const callers = [
    "src/pages/Admin.tsx",
    "src/pages/Requests.tsx",
    "src/pages/Subtitles.tsx",
    "src/pages/subtitles/SubtitleLibraryPicker.tsx",
    "src/components/FilterStripSkeleton.tsx",
  ];
  for (const file of callers) {
    assert.doesNotMatch(read(file), /scrollClassName="[^"]*\b(?:p[bty]?-(?:0|px)\b|p[bty]?-0\.5)/, file);
  }
});

test("small and touch screens drop live blur on glass but keep its rim, tone and stacking", () => {
  for (const selector of [".glass", ".material", ".material-thick"]) {
    const base = styles(selector);
    assert.equal(base.isolation, "isolate");
    assert.equal(base.contain, "layout", "paint containment would clip badges and focus rings");
    assert.match(base["backdrop-filter"], /blur/);
    const mobile = styles(selector, MOBILE_TIER);
    assert.equal(mobile["backdrop-filter"], "none");
    assert.equal(mobile["-webkit-backdrop-filter"], "none");
    const alpha = Number(/\/ ([\d.]+)\)/.exec(mobile["background-color"])[1]);
    assert.ok(alpha >= 0.9, `${selector} must stay legible without a blur`);
    assert.equal(mobile["box-shadow"], undefined);
  }
  assert.match(styles(".nav-bar::before", MOBILE_TIER)["backdrop-filter"], /blur\(12px\)/);
});

test("the mobile chat stage tier holds the lights still and wins over their drift", () => {
  assert.equal(styles(".chat-stage-lobe", MOBILE_TIER).animation, "none");
  assert.equal(styles(".chat-stage-grain", MOBILE_TIER)["mix-blend-mode"], "normal");
  const css = read("src/index.css");
  assert.ok(css.lastIndexOf("animation: chat-lobe-e") < css.indexOf(`@media ${MOBILE_TIER}`));
  assert.match(css, /--safe-top: env\(/);
  assert.match(css, /--safe-bottom: env\(/);
  assert.match(css, /--tabbar-space: calc\(/);
});
