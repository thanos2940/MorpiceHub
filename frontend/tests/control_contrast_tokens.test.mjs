import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import tailwindConfig from "../tailwind.config.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendDir = path.resolve(__dirname, "..");
const repoDir = path.resolve(frontendDir, "..");

function parseColor(value) {
  const trimmed = value.trim();
  if (trimmed.startsWith("#")) {
    const hex = trimmed.slice(1);
    const n = Number.parseInt(hex, 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255, 1];
  }
  const match = trimmed.match(/^rgb\(\s*(\d+)\s+(\d+)\s+(\d+)\s*\/\s*([\d.]+)\s*\)$/);
  if (!match) {
    throw new Error(`Unsupported color syntax: ${value}`);
  }
  return [
    Number.parseInt(match[1], 10),
    Number.parseInt(match[2], 10),
    Number.parseInt(match[3], 10),
    Number.parseFloat(match[4]),
  ];
}

function composite(fg, bg) {
  const a = fg[3];
  return [
    fg[0] * a + bg[0] * (1 - a),
    fg[1] * a + bg[1] * (1 - a),
    fg[2] * a + bg[2] * (1 - a),
    1,
  ];
}

function relativeLuminance(rgba) {
  const [r, g, b] = rgba.slice(0, 3).map((channel) => {
    const s = channel / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(a, b) {
  const l1 = relativeLuminance(a);
  const l2 = relativeLuminance(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

test("semantic control-border and focus-ring tokens are synchronized across Tailwind, CSS, and DESIGN.md", () => {
  const colors = tailwindConfig.theme.extend.colors;
  assert.equal(colors.control.border, "rgb(235 229 222 / 0.45)");
  assert.equal(colors["focus-ring"], "#eba676");

  const designMd = fs.readFileSync(path.join(repoDir, "DESIGN.md"), "utf8");
  assert.match(designMd, /controlBorder:\s*"rgb\(235 229 222 \/ 0\.45\)"/);
  assert.match(designMd, /focusRing:\s*"#eba676"/);

  const indexCss = fs.readFileSync(path.join(frontendDir, "src/index.css"), "utf8");
  assert.match(indexCss, /--color-control-border:\s*rgb\(235 229 222 \/ 0\.45\);/);
  assert.match(indexCss, /--color-focus-ring:\s*#eba676;/);
});

test("all non-text UI control pairings meet WCAG 2.1 AA SC 1.4.11 (>= 3.0:1)", () => {
  const colors = tailwindConfig.theme.extend.colors;
  const canvas = parseColor(colors.canvas);
  const surface = composite(parseColor(colors.surface.DEFAULT), canvas);
  const surfaceSolid = parseColor(colors.surface.solid);
  const surfaceSolid90 = composite([surfaceSolid[0], surfaceSolid[1], surfaceSolid[2], 0.9], canvas);
  const landingBg = composite([26, 22, 20, 0.78], canvas);
  const landingPillBg = composite([26, 22, 20, 0.88], canvas);
  const activePillBg = composite([27, 24, 22, 0.94], canvas);
  const fill2OnCanvas = composite(parseColor(colors.fill[2]), canvas);
  const fill3OnCanvas = composite(parseColor(colors.fill[3]), canvas);
  const fill2OnSurface = composite(parseColor(colors.fill[2]), surface);
  const fill3OnSurface = composite(parseColor(colors.fill[3]), surface);
  const fillOnSurface = composite(parseColor(colors.fill.DEFAULT), surface);
  const positive = parseColor(colors.positive);
  const warning = parseColor(colors.warning);
  const warningRgb = warning.slice(0, 3);
  const warningAlertOnSurface = composite([...warningRgb, 0.1], surface);
  const warningBorder60 = [...warningRgb, 0.6];
  const warningHoverOnAlert = composite([...warningRgb, 0.15], warningAlertOnSurface);
  const warningActiveOnAlert = composite([...warningRgb, 0.2], warningAlertOnSurface);
  const label = parseColor(colors.label.DEFAULT);
  const controlThumb = parseColor(colors.control.thumb);
  const controlBorder = parseColor(colors.control.border);
  const focusRing = parseColor(colors["focus-ring"]);

  const cases = [
    ["Guides upcoming step bar over canvas", composite(controlBorder, canvas), canvas],
    ["Switch unchecked track ring over surface", composite(controlBorder, surface), surface],
    ["Switch checked thumb over positive track", surfaceSolid, positive],
    [".search-field/.field resting border on canvas", composite(controlBorder, fill2OnCanvas), fill2OnCanvas],
    ["Admin .field resting border on surface card", composite(controlBorder, fill2OnSurface), fill2OnSurface],
    [".search-field/.field focus ring on canvas", focusRing, fill3OnCanvas],
    ["Admin .field focus ring on surface card", focusRing, fill3OnSurface],
    ["Chat active composer focus ring over surface-solid/90", focusRing, surfaceSolid90],
    ["Chat landing composer focus ring over landing glass", focusRing, landingBg],
    ["Chat landing composer resting border over landing pill", composite(controlBorder, landingPillBg), landingPillBg],
    ["Chat landing composer resting border against canvas", composite(controlBorder, landingPillBg), canvas],
    ["Chat active composer resting border over active pill", composite(controlBorder, activePillBg), activePillBg],
    ["Chat active composer resting border against canvas", composite(controlBorder, activePillBg), canvas],
    ["Chat landing composer focus ring over landing pill", focusRing, landingPillBg],
    ["Chat active composer focus ring over active pill", focusRing, activePillBg],
    ["Segmented track border over fill-2", composite(controlBorder, fill2OnCanvas), fill2OnCanvas],
    ["Segmented track border against canvas", composite(controlBorder, fill2OnCanvas), canvas],
    ["Segmented active thumb border over fill-2", composite(controlBorder, controlThumb), fill2OnCanvas],
    ["Subtitles report textarea resting border", composite(controlBorder, fillOnSurface), fillOnSurface],
    [
      "UsersTab Retry button border-warning/60 over bg-warning/[0.1] on surface",
      composite(warningBorder60, warningAlertOnSurface),
      warningAlertOnSurface,
    ],
  ];

  for (const [labelText, fg, bg] of cases) {
    const ratio = contrastRatio(fg, bg);
    assert.ok(ratio >= 3.0, `${labelText} contrast ${ratio.toFixed(2)}:1 is below 3.0:1`);
  }

  const thumbLabelRatio = contrastRatio(label, controlThumb);
  assert.ok(thumbLabelRatio >= 4.5, `Segmented active label on control-thumb contrast ${thumbLabelRatio.toFixed(2)}:1 is below 4.5:1`);

  const retryRestTextRatio = contrastRatio(warning, warningAlertOnSurface);
  const retryHoverTextRatio = contrastRatio(warning, warningHoverOnAlert);
  const retryActiveTextRatio = contrastRatio(warning, warningActiveOnAlert);
  assert.ok(
    retryRestTextRatio >= 4.5,
    `UsersTab Retry resting text contrast ${retryRestTextRatio.toFixed(2)}:1 is below 4.5:1`,
  );
  assert.ok(
    retryHoverTextRatio >= 4.5,
    `UsersTab Retry hover text contrast ${retryHoverTextRatio.toFixed(2)}:1 is below 4.5:1`,
  );
  assert.ok(
    retryActiveTextRatio >= 4.5,
    `UsersTab Retry active text contrast ${retryActiveTextRatio.toFixed(2)}:1 is below 4.5:1`,
  );
});

test("interactive UI controls reference semantic control-border and focus-ring tokens", () => {
  const indexCss = fs.readFileSync(path.join(frontendDir, "src/index.css"), "utf8");
  assert.match(indexCss, /\.search-field\s*\{[\s\S]*?var\(--color-control-border\)/);
  assert.match(indexCss, /\.field\s*\{[\s\S]*?var\(--color-control-border\)/);
  assert.match(indexCss, /\.search-field:focus,\s*\.field:focus\s*\{[\s\S]*?2px var\(--color-focus-ring\)/);

  assert.match(indexCss, /\.chat-composer-shell:focus-within[\s\S]*?2px var\(--color-focus-ring\)/);

  const chatTsx = fs.readFileSync(path.join(frontendDir, "src/pages/Chat.tsx"), "utf8");
  const composerSectionMatch = chatTsx.match(/export const ChatComposer = memo\([\s\S]*?export const ChatHistorySidebar/);
  assert.ok(composerSectionMatch, "ChatComposer definition should exist in Chat.tsx");
  const composerSection = composerSectionMatch[0];
  const shellMatches = composerSection.match(/<ComposerAuraShell\b/g) ?? [];
  const formMatches = composerSection.match(/<form\b/g) ?? [];
  const textareaMatches = composerSection.match(/<textarea\b/g) ?? [];
  assert.equal(shellMatches.length, 1, "ChatComposer should share a single ComposerAuraShell");
  assert.equal(formMatches.length, 1, "ChatComposer should share a single <form>");
  assert.equal(textareaMatches.length, 1, "ChatComposer should share a single <textarea>");
  assert.match(composerSection, /whitespace-normal break-words/);
  assert.match(composerSection, /ring-1 ring-inset ring-control-border/, "ChatComposer form should keep a resting control-border");
  assert.doesNotMatch(chatTsx, /focus-within:ring-1 focus-within:ring-accent\/45/);

  const segmentedTsx = fs.readFileSync(path.join(frontendDir, "src/components/Segmented.tsx"), "utf8");
  const segmentedBorderMatches = segmentedTsx.match(/ring-1 ring-inset ring-control-border/g) ?? [];
  assert.ok(segmentedBorderMatches.length >= 2, "Segmented track and active thumb should use ring-control-border");
  assert.doesNotMatch(segmentedTsx, /ring-white\/\[0\.05\]/);
  assert.doesNotMatch(segmentedTsx, /ring-white\/\[0\.1\]/);
  assert.match(segmentedTsx, /bg-control-thumb/);
  assert.match(segmentedTsx, /text-label/);
  assert.doesNotMatch(segmentedTsx, /outline-none/);

  const switchTsx = fs.readFileSync(path.join(frontendDir, "src/components/Switch.tsx"), "utf8");
  assert.match(switchTsx, /ring-1 ring-inset ring-control-border/);
  assert.match(switchTsx, /checked \? "translate-x-5 bg-surface-solid"/);

  const guidesTsx = fs.readFileSync(path.join(frontendDir, "src/pages/guides/InteractiveGuideViewer.tsx"), "utf8");
  assert.match(guidesTsx, /idx <= safeStepIndex \? "bg-accent" : "bg-control-border"/);

  const usersTabTsx = fs.readFileSync(path.join(frontendDir, "src/pages/admin/UsersTab.tsx"), "utf8");
  const retryBtnMatch = /onClick=\{onRetryLibraries\}\s+className="([^"]+)"/.exec(usersTabTsx);
  assert.ok(retryBtnMatch, "Expected onRetryLibraries Retry button in UsersTab.tsx");
  assert.match(retryBtnMatch[1], /\bborder-warning\/60\b/);
  assert.match(retryBtnMatch[1], /\bhover:bg-warning\/15\b/);
  assert.match(retryBtnMatch[1], /\bactive:bg-warning\/20\b/);
  assert.doesNotMatch(
    retryBtnMatch[1],
    /\bborder-warning\/45\b/,
    "UsersTab Retry button must use border-warning/60 instead of border-warning/45",
  );
  assert.doesNotMatch(
    retryBtnMatch[1],
    /\bhover:bg-warning\/25\b/,
    "UsersTab Retry button must not use hover:bg-warning/25 over bg-warning/[0.1]",
  );
  assert.doesNotMatch(
    retryBtnMatch[1],
    /\bactive:bg-warning\/25\b/,
    "UsersTab Retry button must not use active:bg-warning/25 over bg-warning/[0.1]",
  );
});
