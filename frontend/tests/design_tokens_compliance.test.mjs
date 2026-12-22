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

  const i18nSrc = fs.readFileSync(path.join(frontendDir, "src/i18n.ts"), "utf8");
  assert.match(i18nSrc, /loadingPreview:\s*"Loading preview"/);
  assert.match(i18nSrc, /loadingPreview:\s*"Φόρτωση προεπισκόπησης"/);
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
  assert.equal(
    isLineHexExempt(
      "src/pages/Chat.tsx",
      '<span className="absolute inset-x-0.5 bottom-0 top-2 rounded-lg bg-[#c7743f] opacity-60 blur-[10px]" />',
    ),
    false,
    "Former Chat.tsx StatusCard hex exemption must stay removed",
  );
  assert.equal(
    isLineHexExempt(
      "src/pages/Chat.tsx",
      '<span className="bg-gradient-to-br from-[#5a3a2a] to-[#2a1c16] text-[#f0b58a]" />',
    ),
    false,
    "Former Chat.tsx StatusCard gradient hex exemption must stay removed",
  );
});

test("tinted danger surfaces across Admin, Chat, Guides, and Toast use text-danger-text", () => {
  const adminSrc = fs.readFileSync(path.join(frontendDir, "src/pages/Admin.tsx"), "utf8");
  const usersSrc = fs.readFileSync(path.join(frontendDir, "src/pages/admin/UsersTab.tsx"), "utf8");
  const integrationsSrc = fs.readFileSync(
    path.join(frontendDir, "src/pages/admin/IntegrationsTab.tsx"),
    "utf8",
  );
  const chatSrc = fs.readFileSync(path.join(frontendDir, "src/pages/Chat.tsx"), "utf8");
  const guidesSrc = fs.readFileSync(path.join(frontendDir, "src/pages/Guides.tsx"), "utf8");
  const toastSrc = fs.readFileSync(path.join(frontendDir, "src/components/Toast.tsx"), "utf8");

  // Admin shell + extracted tabs: sidebar danger badge, invite error feedback, integration probe error
  assert.match(adminSrc, /"bg-danger\/\[0\.15\] text-danger-text"/);
  assert.match(usersSrc, /"bg-danger\/\[0\.12\] text-danger-text"/);
  assert.match(integrationsSrc, /"border-danger\/25 bg-danger\/\[0\.09\] text-danger-text"/);
  for (const src of [adminSrc, usersSrc, integrationsSrc]) {
    assert.doesNotMatch(src, /bg-danger\/\[0\.(?:09|12|15)\][^"]*text-danger(?!-text)\b/);
  }

  // Chat.tsx: image attachment error banner and its close button
  assert.match(chatSrc, /bg-danger\/\[0\.12\] px-3\.5 py-2 text-footnote text-danger-text/);
  assert.match(chatSrc, /rounded-full text-danger-text hover:bg-danger\/\[0\.14\]/);

  // Guides.tsx: Watch Out callout icon and label inside bg-danger/[0.1]
  assert.match(
    guidesSrc,
    /bg-danger\/\[0\.1\] p-4 animate-fade-down">\s*<AlertIcon className="[^"]*text-danger-text" \/>[\s\S]*?<span className="font-semibold text-danger-text">\{t\("guides\.watchOut"\)\}/,
  );

  // Toast.tsx: diagnostics header inside bg-danger/[0.1]
  assert.match(
    toastSrc,
    /bg-danger\/\[0\.1\] px-3 py-2">\s*<div className="[^"]*text-danger-text">/,
  );
});

test("Admin consolidated degraded banner and Toast Undo buttons enforce 44px tap targets and press feedback", () => {
  const adminSrc = fs.readFileSync(path.join(frontendDir, "src/pages/Admin.tsx"), "utf8");
  const toastSrc = fs.readFileSync(path.join(frontendDir, "src/components/Toast.tsx"), "utf8");

  assert.match(
    adminSrc,
    /const handleRetryQuotas = useCallback\(\(\) => \{\s*void loadTab\("quotas", true\);\s*\}, \[loadTab\]\);/,
    "Admin.tsx must wire handleRetryQuotas to loadTab('quotas', true)",
  );
  assert.match(
    adminSrc,
    /onClick=\{handleRetryQuotas\}\s+className="[^"]*\bhit-44\b[^"]*transition-\[transform,background-color\][^"]*active:scale-\[0\.98\][^"]*"/,
    "Admin Quotas Retry button must include hit-44, transform transition, and active:scale-[0.98]",
  );
  assert.match(
    adminSrc,
    /onClick=\{\(\) => void handleRefreshDownloads\(\)\}\s+className="[^"]*\bhit-44\b[^"]*transition-\[transform,background-color\][^"]*active:scale-\[0\.98\][^"]*"/,
    "Admin Downloads Refresh button must include hit-44, transform transition, and active:scale-[0.98]",
  );
  assert.match(
    adminSrc,
    /onClick=\{\(\) => selectTab\("integrations"\)\}\s+className="[^"]*\bhit-44\b[^"]*transition-\[transform,background-color\][^"]*active:scale-\[0\.98\][^"]*"[^>]*>\s*\{t\("admin\.degradedBannerAction"\)\}/,
    "Admin Inspect integrations button must include hit-44, transform transition, and active:scale-[0.98]",
  );

  assert.match(
    toastSrc,
    /item\.onUndo\?\.\(\);\s*\}\}\s*className="[^"]*min-h-\[44px\][^"]*active:scale-95"/,
    "Toast Undo button must have at least a 44px touch target height and press feedback",
  );
});
