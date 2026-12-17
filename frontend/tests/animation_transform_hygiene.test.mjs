import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import tailwindConfig from "../tailwind.config.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendDir = path.resolve(__dirname, "..");
const srcDir = path.join(frontendDir, "src");

const EXIT_ANIMATIONS = new Set(["sheet-out", "dialog-out", "fade-out", "toast-out"]);
const PROGRESS_ANIMATIONS = new Set(["toast-progress"]);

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

function getFinalKeyframe(frames) {
  if ("to" in frames) return frames.to;
  if ("100%" in frames) return frames["100%"];
  return null;
}

function keyframeUsesTransform(frames) {
  return Object.values(frames).some(
    (styles) => styles && typeof styles === "object" && "transform" in styles,
  );
}

test("every entrance animation in tailwind.config.js enforces DESIGN.md transform hygiene", () => {
  const { animation = {}, keyframes = {} } = tailwindConfig.theme.extend;

  const entranceNames = Object.entries(animation)
    .filter(([name, value]) => {
      if (EXIT_ANIMATIONS.has(name) || PROGRESS_ANIMATIONS.has(name)) return false;
      if (/\binfinite\b/.test(value)) return false;
      return true;
    })
    .map(([name]) => name);

  assert.ok(entranceNames.length > 0, "expected at least one entrance animation");

  for (const name of entranceNames) {
    const shorthand = animation[name];
    assert.match(
      shorthand,
      /\bbackwards\b/,
      `entrance animation "${name}" must use fill-mode backwards (got: ${shorthand})`,
    );
    assert.doesNotMatch(
      shorthand,
      /\b(both|forwards)\b/,
      `entrance animation "${name}" must not pin final state with both/forwards (got: ${shorthand})`,
    );

    const frames = keyframes[name];
    assert.ok(frames, `entrance animation "${name}" must have matching keyframes`);

    if (keyframeUsesTransform(frames)) {
      const finalFrame = getFinalKeyframe(frames);
      assert.ok(finalFrame, `entrance keyframe "${name}" must define a final "to" or "100%" frame`);
      assert.equal(
        finalFrame.transform,
        "none",
        `entrance keyframe "${name}" must end on transform: "none" (got: ${finalFrame.transform})`,
      );
    }
  }
});

test("exit animations retain both fill mode so elements stay hidden until unmounted", () => {
  const { animation = {} } = tailwindConfig.theme.extend;
  for (const name of EXIT_ANIMATIONS) {
    assert.ok(name in animation, `expected exit animation "${name}" to exist`);
    assert.match(
      animation[name],
      /\bboth\b/,
      `exit animation "${name}" must retain both fill mode (got: ${animation[name]})`,
    );
  }
});

test("removed legacy CSS rules (slide-up-sheet, bubble-in, glow-field) have zero references", () => {
  const { animation = {}, keyframes = {} } = tailwindConfig.theme.extend;
  for (const legacyName of ["slide-up-sheet", "bubble-in"]) {
    assert.equal(legacyName in keyframes, false, `unused keyframe "${legacyName}" should be removed`);
    assert.equal(legacyName in animation, false, `unused animation "${legacyName}" should be removed`);
  }

  const forbiddenPattern = /\b(slide-up-sheet|bubble-in|glow-field)\b/;
  for (const filePath of collectSourceFiles(srcDir)) {
    const content = fs.readFileSync(filePath, "utf8");
    const relPath = path.relative(frontendDir, filePath);
    assert.doesNotMatch(
      content,
      forbiddenPattern,
      `found legacy CSS reference in ${relPath}`,
    );
  }
});

test("prefers-reduced-motion handling is preserved in frontend/src/index.css", () => {
  const indexCss = fs.readFileSync(path.join(srcDir, "index.css"), "utf8");
  assert.match(indexCss, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
  assert.match(indexCss, /animation-duration:\s*0\.01ms\s*!important;/);
});
