import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

import {
  collectCssVarDefinitions,
  findUndefinedCssVars,
  isCssVarDeferred,
  runTokenChecks,
} from "../scripts/check-tokens.mjs";

const read = (rel) => fs.readFileSync(new URL(`../${rel}`, import.meta.url), "utf8");

test("collectCssVarDefinitions finds CSS, inline style, setProperty and arbitrary-class definitions", () => {
  const defined = collectCssVarDefinitions(`
    :root { --color-accent: red; }
    /* --in-comment: 1px; */
    style={{ "--inline": x, ["--computed" as string]: y }}
    el.style.setProperty("--set", v);
    className="[--arbitrary:4px] w-[var(--only-used)]"
  `);
  for (const name of ["--color-accent", "--inline", "--set", "--arbitrary"]) {
    assert.ok(defined.has(name), `expected ${name}`);
  }
  assert.ok(!defined.has("--in-comment"));
  assert.ok(!defined.has("--only-used"));
});

test("findUndefinedCssVars flags unknown references and allows fallbacks and comments", () => {
  const violations = findUndefinedCssVars({
    relPath: "src/Example.tsx",
    content: [
      "/* var(--comment) */",
      '"shadow-[0_0_10px_color-mix(in_srgb,var(--accent)_55%,transparent)]"',
      '"var(--color-accent)"',
      '"var(--drag, 0px)"',
    ].join("\n"),
    defined: new Set(["--color-accent"]),
  });
  assert.equal(violations.length, 1);
  assert.match(violations[0], /^src\/Example\.tsx:2: .*\(--accent\)/);
});

test("the app has no undefined custom properties outside the deferred Admin files", () => {
  const { failures, deferred } = runTokenChecks();
  assert.deepEqual(failures, []);
  for (const msg of deferred) assert.ok(isCssVarDeferred(msg.split(":")[0]), msg);
  assert.ok(!isCssVarDeferred("src/pages/Requests.tsx"));
  assert.match(read("src/pages/guides/InteractiveGuideViewer.tsx"), /var\(--color-accent\)_55%/);
});
