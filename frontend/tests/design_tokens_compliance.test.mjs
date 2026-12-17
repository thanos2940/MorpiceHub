import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  isLineHexExempt,
  runTokenChecks,
  scanSourceForViolations,
} from "../scripts/check-tokens.mjs";
import tailwindConfig from "../tailwind.config.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendDir = path.resolve(__dirname, "..");

test("check-tokens passes with zero non-exempt hex literals, legacy scales, or vh units", () => {
  const { failures, tokenCount } = runTokenChecks();
  assert.deepEqual(failures, []);
  assert.ok(tokenCount >= 30, `expected >= 30 synced semantic tokens, got ${tokenCount}`);
});

test("new semantic color tokens are registered in tailwind.config.js", () => {
  const colors = tailwindConfig.theme.extend.colors;
  assert.equal(colors.surface.bubble, "#443026");
  assert.equal(colors.surface.composer, "#1b1816");
  assert.equal(colors.accent["grad-from"], "#f0b58a");
  assert.equal(colors.accent["grad-to"], "#c9763f");
  assert.equal(colors.accent.glow, "#f0c090");
  assert.equal(colors.headline.from, "#fff5ec");
  assert.equal(colors.headline.via, "#f3c39c");
  assert.equal(colors.headline.to, "#d9a6c4");
  assert.equal(colors.teal, "#86c5bf");
  assert.equal(colors.tangerine.DEFAULT, "#f27212");
});

test("Guides.tsx DeviceFramePlaceholder uses warm semantic tokens and localized aria-label", () => {
  const guidesSrc = fs.readFileSync(path.join(frontendDir, "src/pages/Guides.tsx"), "utf8");
  assert.doesNotMatch(guidesSrc, /#0D0F12|#181A1C/);
  assert.doesNotMatch(guidesSrc, /aria-label="Loading preview"/);

  const ariaMatches = guidesSrc.match(/aria-label=\{(?:t\("guides\.loadingPreview"\)|loadingLabel)\}/g) ?? [];
  assert.equal(ariaMatches.length, 2, "Both mobile and TV placeholders must use t('guides.loadingPreview')");

  const enGuides = JSON.parse(
    fs.readFileSync(path.join(frontendDir, "src/locales/en/guides.json"), "utf8"),
  );
  const elGuides = JSON.parse(
    fs.readFileSync(path.join(frontendDir, "src/locales/el/guides.json"), "utf8"),
  );
  assert.equal(enGuides.guides?.loadingPreview, "Loading preview");
  assert.equal(elGuides.guides?.loadingPreview, "Φόρτωση προεπισκόπησης");
});

test("DeviceFrame.tsx uses max-h-[84dvh] instead of legacy max-h-[84vh]", () => {
  const deviceFrameSrc = fs.readFileSync(
    path.join(frontendDir, "src/components/DeviceFrame.tsx"),
    "utf8",
  );
  assert.match(deviceFrameSrc, /max-h-\[84dvh\]/);
  assert.doesNotMatch(deviceFrameSrc, /max-h-\[84vh\]/);
});

test("check-tokens scanner catches non-exempt hex literals, legacy color scales, and legacy vh units", () => {
  const hexViolations = scanSourceForViolations({
    relPath: "src/pages/Example.tsx",
    content: '<div className="bg-[#123456]" />',
  });
  assert.equal(hexViolations.length, 1);
  assert.match(hexViolations[0], /#123456/);

  const legacyScaleViolations = scanSourceForViolations({
    relPath: "src/pages/Example.tsx",
    content: '<div className="bg-emerald-500/15 text-cocoa-800 border-rose-400" />',
  });
  assert.equal(legacyScaleViolations.length, 1);
  assert.match(legacyScaleViolations[0], /bg-emerald-500/);

  const vhViolations = scanSourceForViolations({
    relPath: "src/components/Example.tsx",
    content: '<img className="max-h-[84vh]" />',
  });
  assert.equal(vhViolations.length, 1);
  assert.match(vhViolations[0], /84vh/);

  const dvhViolations = scanSourceForViolations({
    relPath: "src/components/Example.tsx",
    content: '<img className="max-h-[84dvh] min-h-[100svh]" />',
  });
  assert.deepEqual(dvhViolations, []);

  assert.equal(
    isLineHexExempt("src/components/Layout.tsx", '<stop offset="0%" stopColor="#f27212" />'),
    true,
  );
  assert.equal(
    isLineHexExempt("src/components/Layout.tsx", '<span className="bg-[#141211]" />'),
    false,
  );
});
