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
  const hexMatch = /^#([0-9a-f]{6})$/i.exec(value.trim());
  if (hexMatch) {
    const num = Number.parseInt(hexMatch[1], 16);
    return [(num >> 16) & 255, (num >> 8) & 255, num & 255, 1];
  }
  const rgbMatch = /^rgb\(\s*(\d+)\s+(\d+)\s+(\d+)\s*\/\s*([\d.]+)\s*\)$/i.exec(value.trim());
  if (rgbMatch) {
    return [
      Number(rgbMatch[1]),
      Number(rgbMatch[2]),
      Number(rgbMatch[3]),
      Number(rgbMatch[4]),
    ];
  }
  throw new Error(`Unsupported color format: ${value}`);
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

function relativeLuminance(rgb) {
  const [r, g, b] = rgb.slice(0, 3).map((channel) => {
    const s = channel / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(fg, bg) {
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

test("label3 token is synchronized across tailwind.config.js, DESIGN.md, and index.css", () => {
  const expected = "rgb(235 229 222 / 0.60)";
  assert.equal(tailwindConfig.theme.extend.colors.label[3], expected);

  const designMd = fs.readFileSync(path.join(repoDir, "DESIGN.md"), "utf8");
  assert.match(designMd, /label3:\s*"rgb\(235 229 222 \/ 0\.60\)"/);

  const indexCss = fs.readFileSync(path.join(frontendDir, "src/index.css"), "utf8");
  assert.match(indexCss, /--color-label-3:\s*rgb\(235 229 222 \/ 0\.60\);/);
});

test("label3, pill counts, and service status tags meet WCAG 2.1 AA (>= 4.5:1)", () => {
  const colors = tailwindConfig.theme.extend.colors;
  const canvas = parseColor(colors.canvas);
  const surface = composite(parseColor(colors.surface.DEFAULT), canvas);
  const surface2OnSurface = composite(parseColor(colors.surface[2]), surface);
  const surface3 = composite(parseColor(colors.surface[3]), canvas);
  const fill2 = composite(parseColor(colors.fill[2]), canvas);
  const fill3 = composite(parseColor(colors.fill[3]), canvas);

  const label3 = parseColor(colors.label[3]);
  const accentText = parseColor(colors.accent.text);
  const accentPillBg = composite([...parseColor(colors.accent.DEFAULT).slice(0, 3), 0.18], canvas);
  const danger = parseColor(colors.danger.DEFAULT);
  const tagRedOnSurface = composite([...danger.slice(0, 3), 0.14], surface);

  const onSurface2Nested = contrastRatio(composite(label3, surface2OnSurface), surface2OnSurface);
  const onSurface3 = contrastRatio(composite(label3, surface3), surface3);
  const onFill3 = contrastRatio(composite(label3, fill3), fill3);
  const inactivePillCount = contrastRatio(composite(label3, fill2), fill2);
  const activePillCount = contrastRatio(accentText, accentPillBg);
  const tagRedSubtext = contrastRatio(danger, tagRedOnSurface);

  assert.ok(onSurface2Nested >= 4.5 && Number(onSurface2Nested.toFixed(2)) >= 4.81, `expected >= 4.81, got ${onSurface2Nested.toFixed(2)}`);
  assert.ok(onSurface3 >= 4.5 && Number(onSurface3.toFixed(2)) >= 4.87, `expected >= 4.87, got ${onSurface3.toFixed(2)}`);
  assert.ok(onFill3 >= 4.5 && Number(onFill3.toFixed(2)) >= 4.65, `expected >= 4.65, got ${onFill3.toFixed(2)}`);
  assert.ok(inactivePillCount >= 4.5 && Number(inactivePillCount.toFixed(2)) >= 5.18, `expected >= 5.18, got ${inactivePillCount.toFixed(2)}`);
  assert.ok(activePillCount >= 4.5 && Number(activePillCount.toFixed(2)) >= 6.9, `expected >= 6.90, got ${activePillCount.toFixed(2)}`);
  assert.ok(tagRedSubtext >= 4.5 && Number(tagRedSubtext.toFixed(2)) >= 5.47, `expected >= 5.47, got ${tagRedSubtext.toFixed(2)}`);
});

test("pill counts and service status subtext do not apply compounding text opacity", () => {
  const adminFiles = [
    "src/pages/Admin.tsx",
    "src/pages/admin/ApprovalsTab.tsx",
    "src/pages/admin/DownloadsTab.tsx",
    "src/pages/admin/StreamsTab.tsx",
    "src/pages/admin/QuotasTab.tsx",
    "src/pages/admin/UsersTab.tsx",
    "src/pages/admin/MutationsTab.tsx",
    "src/pages/admin/RequestsTab.tsx",
    "src/pages/admin/IntegrationsTab.tsx",
  ];
  const requestsSrc = fs.readFileSync(path.join(frontendDir, "src/pages/Requests.tsx"), "utf8");
  const subtitlesSrc = fs.readFileSync(path.join(frontendDir, "src/pages/Subtitles.tsx"), "utf8");
  const chatWidgetsSrc = fs.readFileSync(
    path.join(frontendDir, "src/components/ChatWidgets.tsx"),
    "utf8",
  );
  const adminChatWidgetsSrc = fs.readFileSync(
    path.join(frontendDir, "src/components/AdminChatWidgets.tsx"),
    "utf8",
  );

  for (const rel of adminFiles) {
    const src = fs.readFileSync(path.join(frontendDir, rel), "utf8");
    assert.doesNotMatch(src, /tabular-nums\s+opacity-(?:60|75)/, `${rel} must not compound opacity`);
  }
  assert.doesNotMatch(requestsSrc, /tabular-nums\s+opacity-(?:60|75)/);
  assert.doesNotMatch(subtitlesSrc, /tabular-nums\s+opacity-(?:60|75)/);
  assert.doesNotMatch(chatWidgetsSrc, /<span className="opacity-85">· \{label\}<\/span>/);
  assert.doesNotMatch(adminChatWidgetsSrc, /<span className="opacity-85">· \{label\}<\/span>/);
});

function walkFiles(dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(fullPath));
    } else if (/\.(?:[cm]?[jt]sx?|css|html)$/.test(entry.name)) {
      results.push(fullPath);
    }
  }
  return results;
}

test("label and label-2 meet WCAG 2.1 AA over composited surface", () => {
  const colors = tailwindConfig.theme.extend.colors;
  const canvas = parseColor(colors.canvas);
  const surface = composite(parseColor(colors.surface.DEFAULT), canvas);

  const label = parseColor(colors.label.DEFAULT);
  const label2 = composite(parseColor(colors.label[2]), surface);

  const labelOnSurface = contrastRatio(label, surface);
  const label2OnSurface = contrastRatio(label2, surface);

  assert.ok(
    labelOnSurface >= 4.5 && Number(labelOnSurface.toFixed(2)) >= 13.19,
    `expected label on surface >= 13.19, got ${labelOnSurface.toFixed(2)}`,
  );
  assert.ok(
    label2OnSurface >= 4.5 && Number(label2OnSurface.toFixed(2)) >= 7.11,
    `expected label-2 on surface >= 7.11, got ${label2OnSurface.toFixed(2)}`,
  );
});

test("translucent surface and fill tokens do not use Tailwind opacity modifiers", () => {
  const srcDir = path.join(frontendDir, "src");
  const opacityModifierPattern =
    /\b(?:[a-z0-9-]+:)*(?:bg|from|via|to|border|ring|divide|outline|decoration|accent|caret|fill|stroke|text)-(?:surface|fill)(?:-[23])?\/(?:\d|\[)/g;
  const violations = [];

  for (const filePath of walkFiles(srcDir)) {
    const relPath = path.relative(frontendDir, filePath);
    const lines = fs.readFileSync(filePath, "utf8").split(/\r?\n/);
    lines.forEach((line, index) => {
      const matches = line.match(opacityModifierPattern);
      if (matches) {
        violations.push(`${relPath}:${index + 1}: ${matches.join(", ")}`);
      }
    });
  }

  assert.deepEqual(
    violations,
    [],
    `Found Tailwind opacity modifiers overriding translucent surface/fill tokens:\n${violations.join("\n")}`,
  );
});


test("danger.text token is synchronized across tailwind.config.js, DESIGN.md, and index.css", () => {
  const expected = "#f0a9a3";
  assert.equal(tailwindConfig.theme.extend.colors.danger.text, expected);

  const designMd = fs.readFileSync(path.join(repoDir, "DESIGN.md"), "utf8");
  assert.match(designMd, /dangerText:\s*"#f0a9a3"/);

  const indexCss = fs.readFileSync(path.join(frontendDir, "src/index.css"), "utf8");
  assert.match(indexCss, /--color-danger-text:\s*#f0a9a3;/);
});

test("nested bg-surface-2 danger controls, focused .field placeholders, MediaTracksWidget tags, and Subtitles redoMode rows meet WCAG 2.1 AA (>= 4.5:1)", () => {
  const colors = tailwindConfig.theme.extend.colors;
  const canvas = parseColor(colors.canvas);
  const surface = composite(parseColor(colors.surface.DEFAULT), canvas);
  const surface2OnSurface = composite(parseColor(colors.surface[2]), surface);
  const fill3OnSurface = composite(parseColor(colors.fill[3]), surface);

  const accentRgb = parseColor(colors.accent.DEFAULT).slice(0, 3);
  const accentText = parseColor(colors.accent.text);
  const dangerRgb = parseColor(colors.danger.DEFAULT).slice(0, 3);
  const dangerText = parseColor(colors.danger.text);
  const label2 = parseColor(colors.label[2]);
  const label3 = parseColor(colors.label[3]);
  const positive = parseColor(colors.positive);

  const tagRedNestedBg = composite([...dangerRgb, 0.14], surface2OnSurface);
  const btnTintedRestBg = composite([...accentRgb, 0.12], surface2OnSurface);
  const btnTintedHoverBg = composite([...accentRgb, 0.16], surface2OnSurface);
  const btnTintedActiveBg = composite([...accentRgb, 0.2], surface2OnSurface);
  const btnDestructiveTintedRestBg = composite([...dangerRgb, 0.12], surface2OnSurface);
  const btnDestructiveTintedHoverBg = composite([...dangerRgb, 0.16], surface2OnSurface);
  const btnDestructiveTintedActiveBg = composite([...dangerRgb, 0.2], surface2OnSurface);
  const btnDestructiveRestBg = composite([...dangerRgb, 0.16], surface2OnSurface);
  const btnDestructiveHoverBg = composite([...dangerRgb, 0.22], surface2OnSurface);
  const tagGrayNestedBg = composite(parseColor(colors.fill[2]), surface2OnSurface);
  const tagGreenNestedBg = composite([...positive.slice(0, 3), 0.14], surface2OnSurface);

  const tagRedNested = contrastRatio(dangerText, tagRedNestedBg);
  const btnTintedRest = contrastRatio(accentText, btnTintedRestBg);
  const btnTintedHover = contrastRatio(accentText, btnTintedHoverBg);
  const btnTintedActive = contrastRatio(accentText, btnTintedActiveBg);
  const btnDestructiveTintedRest = contrastRatio(dangerText, btnDestructiveTintedRestBg);
  const btnDestructiveTintedHover = contrastRatio(dangerText, btnDestructiveTintedHoverBg);
  const btnDestructiveTintedActive = contrastRatio(dangerText, btnDestructiveTintedActiveBg);
  const btnDestructiveRest = contrastRatio(dangerText, btnDestructiveRestBg);
  const btnDestructiveHover = contrastRatio(dangerText, btnDestructiveHoverBg);
  const focusedFieldPlaceholder = contrastRatio(composite(label2, fill3OnSurface), fill3OnSurface);
  const mediaTrackGray = contrastRatio(composite(label2, tagGrayNestedBg), tagGrayNestedBg);
  const mediaTrackGreen = contrastRatio(positive, tagGreenNestedBg);
  const redoModeTitle = contrastRatio(composite(label2, surface), surface);
  const redoModeMeta = contrastRatio(composite(label3, surface), surface);

  assert.ok(
    tagRedNested >= 4.5 && Number(tagRedNested.toFixed(2)) >= 5.24,
    `expected nested .tag-red >= 5.24, got ${tagRedNested.toFixed(2)}`,
  );
  assert.ok(
    btnTintedRest >= 4.5 && Number(btnTintedRest.toFixed(2)) >= 5.22,
    `expected nested .btn-tinted resting >= 5.22, got ${btnTintedRest.toFixed(2)}`,
  );
  assert.ok(
    btnTintedHover >= 4.5 && Number(btnTintedHover.toFixed(2)) >= 4.89,
    `expected nested .btn-tinted hover >= 4.89, got ${btnTintedHover.toFixed(2)}`,
  );
  assert.ok(
    btnTintedActive >= 4.5 && Number(btnTintedActive.toFixed(2)) >= 4.57,
    `expected nested .btn-tinted active >= 4.57, got ${btnTintedActive.toFixed(2)}`,
  );
  assert.ok(
    btnDestructiveTintedRest >= 4.5 && Number(btnDestructiveTintedRest.toFixed(2)) >= 5.43,
    `expected nested .btn-destructive-tinted resting >= 5.43, got ${btnDestructiveTintedRest.toFixed(2)}`,
  );
  assert.ok(
    btnDestructiveTintedHover >= 4.5 && Number(btnDestructiveTintedHover.toFixed(2)) >= 5.04,
    `expected nested .btn-destructive-tinted hover >= 5.04, got ${btnDestructiveTintedHover.toFixed(2)}`,
  );
  assert.ok(
    btnDestructiveTintedActive >= 4.5 && Number(btnDestructiveTintedActive.toFixed(2)) >= 4.68,
    `expected nested .btn-destructive-tinted active >= 4.68, got ${btnDestructiveTintedActive.toFixed(2)}`,
  );
  assert.ok(
    btnDestructiveRest >= 4.5,
    `expected nested .btn-destructive resting >= 4.5, got ${btnDestructiveRest.toFixed(2)}`,
  );
  assert.ok(
    btnDestructiveHover >= 4.5,
    `expected nested .btn-destructive hover >= 4.5, got ${btnDestructiveHover.toFixed(2)}`,
  );
  assert.ok(
    focusedFieldPlaceholder >= 4.5 && Number(focusedFieldPlaceholder.toFixed(2)) >= 5.04,
    `expected focused .field placeholder >= 5.04, got ${focusedFieldPlaceholder.toFixed(2)}`,
  );
  assert.ok(
    mediaTrackGray >= 4.5 && Number(mediaTrackGray.toFixed(2)) >= 4.7,
    `expected MediaTracksWidget .tag-gray >= 4.70, got ${mediaTrackGray.toFixed(2)}`,
  );
  assert.ok(
    mediaTrackGreen >= 4.5 && Number(mediaTrackGreen.toFixed(2)) >= 5.04,
    `expected MediaTracksWidget .tag-green >= 5.04, got ${mediaTrackGreen.toFixed(2)}`,
  );
  assert.ok(
    redoModeTitle >= 4.5 && Number(redoModeTitle.toFixed(2)) >= 7.11,
    `expected Subtitles redoMode title >= 7.11, got ${redoModeTitle.toFixed(2)}`,
  );
  assert.ok(
    redoModeMeta >= 4.5 && Number(redoModeMeta.toFixed(2)) >= 5.59,
    `expected Subtitles redoMode label/note >= 5.59, got ${redoModeMeta.toFixed(2)}`,
  );
});

test("nested danger controls, focused .field, MediaTracksWidget, and Subtitles redoMode rows avoid contrast regressions", () => {
  const indexCss = fs.readFileSync(path.join(frontendDir, "src/index.css"), "utf8");
  assert.match(indexCss, /\.btn-tinted\s*\{[^}]*bg-accent\/\[0\.12\][^}]*text-accent-text[^}]*hover:bg-accent\/\[0\.16\][^}]*active:bg-accent\/\[0\.2\]/);
  assert.doesNotMatch(
    indexCss,
    /\.btn-tinted\s*\{[^}]*active:bg-accent\/\[0\.26\]/,
    ".btn-tinted must not use active:bg-accent/[0.26] (drops below 4.5:1 on nested bg-surface-2)",
  );
  assert.match(indexCss, /\.btn-destructive\s*\{[^}]*text-danger-text/);
  assert.match(indexCss, /\.btn-destructive-tinted\s*\{[^}]*bg-danger\/\[0\.12\][^}]*text-danger-text[^}]*hover:bg-danger\/\[0\.16\][^}]*active:bg-danger\/\[0\.2\]/);
  assert.doesNotMatch(
    indexCss,
    /\.btn-destructive-tinted\s*\{[^}]*active:bg-danger\/\[0\.24\]/,
    ".btn-destructive-tinted must not use active:bg-danger/[0.24] (drops below 4.5:1 on nested bg-surface-2)",
  );
  assert.match(indexCss, /\.tag-red\s*\{[^}]*text-danger-text/);
  assert.match(indexCss, /\.field\s*\{[^}]*(?:focus:)?placeholder:text-label-2/);

  const chatWidgetsSrc = fs.readFileSync(
    path.join(frontendDir, "src/components/chat/ChatMediaDetailWidgets.tsx"),
    "utf8",
  );
  const mediaTracksStart = chatWidgetsSrc.indexOf("function MediaTracksWidget");
  assert.ok(mediaTracksStart !== -1, "Expected MediaTracksWidget in ChatMediaDetailWidgets.tsx");
  const nextFnStart = chatWidgetsSrc.indexOf("\nfunction ", mediaTracksStart + 1);
  const mediaTracksBlock = chatWidgetsSrc.slice(
    mediaTracksStart,
    nextFnStart === -1 ? undefined : nextFnStart,
  );
  assert.doesNotMatch(mediaTracksBlock, /\bopacity-85\b/);

  const subtitlesSrc = fs.readFileSync(path.join(frontendDir, "src/pages/Subtitles.tsx"), "utf8");
  assert.doesNotMatch(subtitlesSrc, /<li[^>]*opacity-60/);
  assert.doesNotMatch(subtitlesSrc, /redoMode && !selectable[\s\S]{0,120}opacity-60/);
});

test("chat-stage-glow opacity keeps label, label-2, and bg-fill tool chips >= 4.5:1 over both peak glow lobes", () => {
  const indexCss = fs.readFileSync(path.join(frontendDir, "src/index.css"), "utf8");
  const baseGlowMatch = /\.chat-stage-glow\s*\{([^}]*)\}/.exec(indexCss);
  assert.ok(baseGlowMatch, "Expected .chat-stage-glow rule in index.css");
  const baseOpacityMatch = /\bopacity:\s*([\d.]+)\s*;/.exec(baseGlowMatch[1]);
  assert.ok(baseOpacityMatch, "Expected opacity declaration in .chat-stage-glow");
  const glowOpacity = Number(baseOpacityMatch[1]);
  assert.ok(Number.isFinite(glowOpacity) && glowOpacity > 0 && glowOpacity <= 1);

  const answeringGlowMatch = /\.chat-stage\[data-phase="answering"\]\s+\.chat-stage-glow\s*\{([^}]*)\}/.exec(
    indexCss,
  );
  assert.ok(answeringGlowMatch, 'Expected .chat-stage[data-phase="answering"] .chat-stage-glow rule');
  const answeringOpacityMatch = /\bopacity:\s*([\d.]+)\s*;/.exec(answeringGlowMatch[1]);
  assert.ok(answeringOpacityMatch, "Expected opacity declaration in answering .chat-stage-glow");
  const answeringOpacity = Number(answeringOpacityMatch[1]);
  assert.ok(
    answeringOpacity > 0 && answeringOpacity < glowOpacity,
    `expected answering glow opacity (${answeringOpacity}) to dim below base glow opacity (${glowOpacity})`,
  );

  const colors = tailwindConfig.theme.extend.colors;
  const canvas = parseColor(colors.canvas);
  const label = parseColor(colors.label.DEFAULT);
  const label2 = parseColor(colors.label[2]);
  const fill = parseColor(colors.fill.DEFAULT);

  // Peak screen-blended lobe colors at opacity: 1 from the dark-theme WCAG 2.1 audit.
  const peakLobes = [
    { name: "warm lobe (#a55b25)", color: parseColor("#a55b25") },
    { name: "cool lobe (#797593)", color: parseColor("#797593") },
  ];

  for (const lobe of peakLobes) {
    const glowBg = composite([...lobe.color.slice(0, 3), glowOpacity], canvas);
    const fillBg = composite(fill, glowBg);

    const labelContrast = contrastRatio(label, glowBg);
    const label2Contrast = contrastRatio(composite(label2, glowBg), glowBg);
    const chipContrast = contrastRatio(composite(label2, fillBg), fillBg);

    assert.ok(
      labelContrast >= 4.5,
      `expected label on ${lobe.name} at opacity ${glowOpacity} >= 4.5, got ${labelContrast.toFixed(2)}`,
    );
    assert.ok(
      label2Contrast >= 4.5,
      `expected label-2 on ${lobe.name} at opacity ${glowOpacity} >= 4.5, got ${label2Contrast.toFixed(2)}`,
    );
    assert.ok(
      chipContrast >= 4.5,
      `expected label-2 on bg-fill over ${lobe.name} at opacity ${glowOpacity} >= 4.5, got ${chipContrast.toFixed(2)}`,
    );
  }
});

test("Admin degraded-banner warning buttons stay >= 4.5:1 at rest, hover, and active and reject bg-warning/30", () => {
  const colors = tailwindConfig.theme.extend.colors;
  const canvas = parseColor(colors.canvas);
  const warning = parseColor(colors.warning);
  const warningRgb = warning.slice(0, 3);

  const bannerBg = composite([...warningRgb, 0.11], canvas);
  const restBg = composite([...warningRgb, 0.15], bannerBg);
  const hoverBg = composite([...warningRgb, 0.2], bannerBg);
  const activeBg = composite([...warningRgb, 0.25], bannerBg);

  const restContrast = contrastRatio(warning, restBg);
  const hoverContrast = contrastRatio(warning, hoverBg);
  const activeContrast = contrastRatio(warning, activeBg);

  assert.ok(
    restContrast >= 4.5,
    `expected text-warning on bg-warning/15 over bg-warning/[0.11] >= 4.5, got ${restContrast.toFixed(2)}`,
  );
  assert.ok(
    hoverContrast >= 4.5,
    `expected text-warning on bg-warning/20 over bg-warning/[0.11] >= 4.5, got ${hoverContrast.toFixed(2)}`,
  );
  assert.ok(
    activeContrast >= 4.5,
    `expected text-warning on bg-warning/25 over bg-warning/[0.11] >= 4.5, got ${activeContrast.toFixed(2)}`,
  );

  const adminSrc = fs.readFileSync(path.join(frontendDir, "src/pages/Admin.tsx"), "utf8");
  assert.doesNotMatch(
    adminSrc,
    /hover:bg-warning\/30/,
    "Admin.tsx must not stack hover:bg-warning/30 over bg-warning/[0.11] warning banners",
  );
  assert.doesNotMatch(
    adminSrc,
    /active:bg-warning\/30/,
    "Admin.tsx must not stack active:bg-warning/30 over bg-warning/[0.11] warning banners",
  );
  assert.match(adminSrc, /bg-warning\/15[^\n"]*hover:bg-warning\/20[^\n"]*active:bg-warning\/25/);
});

test("all seven audited dark-theme surface stacks meet WCAG 2.1 AA across resting, thinking, hover, and active states", () => {
  const colors = tailwindConfig.theme.extend.colors;
  const canvas = parseColor(colors.canvas);
  const surface = composite(parseColor(colors.surface.DEFAULT), canvas);
  const surfaceSolid = parseColor(colors.surface.solid);
  const sheetGroupList = composite(parseColor(colors.surface[2]), surfaceSolid);
  const glass = composite([48, 43, 40, 0.66], canvas);

  const fill = parseColor(colors.fill.DEFAULT);
  const fill2 = parseColor(colors.fill[2]);
  const accent = parseColor(colors.accent.DEFAULT);
  const accentRgb = accent.slice(0, 3);
  const accentText = parseColor(colors.accent.text);
  const accentOn = parseColor(colors.accent.on);
  const warning = parseColor(colors.warning);
  const warningRgb = warning.slice(0, 3);
  const label2 = parseColor(colors.label[2]);
  const label3 = parseColor(colors.label[3]);

  // 1. Mobile Admin selected section count badge (opaque bg-accent text-accent-on inside .sheet .group-list)
  const sheetSelectedRow = composite([...accentRgb, 0.12], sheetGroupList);
  const adminSelectedBadgeBg = composite(accent, sheetSelectedRow);
  const adminSelectedBadge = contrastRatio(accentOn, adminSelectedBadgeBg);
  assert.ok(
    adminSelectedBadge >= 4.5 && Number(adminSelectedBadge.toFixed(2)) >= 6.49,
    `expected Admin selected badge >= 6.49, got ${adminSelectedBadge.toFixed(2)}`,
  );

  // 2. Chat attached-stream caption (text-label-2 over .chat-stage-glow cool & warm lobes at 0.40 opacity)
  const coolLobeGlow = composite([...parseColor("#797593").slice(0, 3), 0.4], canvas);
  const warmLobeGlow = composite([...parseColor("#a55b25").slice(0, 3), 0.4], canvas);
  const chatCaptionCool = contrastRatio(composite(label2, coolLobeGlow), coolLobeGlow);
  const chatCaptionWarm = contrastRatio(composite(label2, warmLobeGlow), warmLobeGlow);
  assert.ok(
    chatCaptionCool >= 4.5 && Number(chatCaptionCool.toFixed(2)) >= 5.31,
    `expected Chat attached-stream caption over cool lobe >= 5.31, got ${chatCaptionCool.toFixed(2)}`,
  );
  assert.ok(
    chatCaptionWarm >= 4.5 && Number(chatCaptionWarm.toFixed(2)) >= 5.58,
    `expected Chat attached-stream caption over warm lobe >= 5.58, got ${chatCaptionWarm.toFixed(2)}`,
  );

  // 3. .btn-plain active:bg-fill-2 and hover:bg-fill on bg-surface for text-accent-text and text-label-2
  const fill2OnSurface = composite(fill2, surface);
  const btnPlainAccentActive = contrastRatio(accentText, fill2OnSurface);
  const btnPlainLabel2Active = contrastRatio(composite(label2, fill2OnSurface), fill2OnSurface);
  const btnPlainHoverBg = composite(fill, surface);
  const btnPlainAccentHover = contrastRatio(accentText, btnPlainHoverBg);
  const btnPlainLabel2Hover = contrastRatio(composite(label2, btnPlainHoverBg), btnPlainHoverBg);
  assert.ok(
    btnPlainAccentActive >= 4.5 && Number(btnPlainAccentActive.toFixed(2)) >= 6.02,
    `expected .btn-plain text-accent-text active >= 6.02, got ${btnPlainAccentActive.toFixed(2)}`,
  );
  assert.ok(
    btnPlainLabel2Active >= 4.5 && Number(btnPlainLabel2Active.toFixed(2)) >= 5.73,
    `expected .btn-plain text-label-2 active >= 5.73, got ${btnPlainLabel2Active.toFixed(2)}`,
  );
  assert.ok(
    btnPlainAccentHover >= 4.5,
    `expected .btn-plain text-accent-text hover >= 4.5, got ${btnPlainAccentHover.toFixed(2)}`,
  );
  assert.ok(
    btnPlainLabel2Hover >= 4.5,
    `expected .btn-plain text-label-2 hover >= 4.5, got ${btnPlainLabel2Hover.toFixed(2)}`,
  );

  // 4. PWAInstallPrompt dismiss button (text-label-3 XIcon with hover:bg-fill and active:bg-fill-2 on bg-surface)
  const fillOnSurface = composite(fill, surface);
  const pwaDismissHover = contrastRatio(composite(label3, fillOnSurface), fillOnSurface);
  const pwaDismissActive = contrastRatio(composite(label3, fill2OnSurface), fill2OnSurface);
  assert.ok(
    pwaDismissHover >= 3.0 && Number(pwaDismissHover.toFixed(2)) >= 5.06,
    `expected PWAInstallPrompt dismiss hover >= 5.06, got ${pwaDismissHover.toFixed(2)}`,
  );
  assert.ok(
    pwaDismissActive >= 3.0 && Number(pwaDismissActive.toFixed(2)) >= 4.66,
    `expected PWAInstallPrompt dismiss active >= 4.66, got ${pwaDismissActive.toFixed(2)}`,
  );

  // 5. OfflineBanner retry button inside StatusBannerCard (.glass)
  const offlineRestBg = composite([...warningRgb, 0.14], glass);
  const offlineHoverBg = composite([...warningRgb, 0.22], glass);
  const offlineActiveBg = composite([...warningRgb, 0.24], glass);
  assert.ok(contrastRatio(warning, offlineRestBg) >= 4.5);
  assert.ok(contrastRatio(warning, offlineHoverBg) >= 4.5);
  const offlineActive = contrastRatio(warning, offlineActiveBg);
  assert.ok(
    offlineActive >= 4.5 && Number(offlineActive.toFixed(2)) >= 4.96,
    `expected OfflineBanner retry active >= 4.96, got ${offlineActive.toFixed(2)}`,
  );

  // 6. SessionExpiredBanner action buttons inside StatusBannerCard (.glass)
  const sessionRestBg = composite([...accentRgb, 0.15], glass);
  const sessionHoverBg = composite([...accentRgb, 0.24], glass);
  const sessionActiveBg = composite([...accentRgb, 0.26], glass);
  assert.ok(contrastRatio(accentText, sessionRestBg) >= 4.5);
  assert.ok(contrastRatio(accentText, sessionHoverBg) >= 4.5);
  const sessionActive = contrastRatio(accentText, sessionActiveBg);
  assert.ok(
    sessionActive >= 4.5 && Number(sessionActive.toFixed(2)) >= 4.85,
    `expected SessionExpiredBanner action active >= 4.85, got ${sessionActive.toFixed(2)}`,
  );

  // 7. PlaybackHistoryWidget checkup link inside bg-warning/[0.11] over bg-surface
  const checkupNoticeBg = composite([...warningRgb, 0.11], surface);
  const checkupRestBg = composite([...warningRgb, 0.15], checkupNoticeBg);
  const checkupHoverBg = composite([...warningRgb, 0.18], checkupNoticeBg);
  const checkupActiveBg = composite([...warningRgb, 0.2], checkupNoticeBg);
  assert.ok(contrastRatio(warning, checkupRestBg) >= 4.5);
  assert.ok(contrastRatio(warning, checkupHoverBg) >= 4.5);
  const checkupActive = contrastRatio(warning, checkupActiveBg);
  assert.ok(
    checkupActive >= 4.5 && Number(checkupActive.toFixed(2)) >= 4.62,
    `expected PlaybackHistoryWidget checkup link active >= 4.62, got ${checkupActive.toFixed(2)}`,
  );
});

test("source assertions lock in all seven dark-theme contrast fixes and reject opacity press dimming", () => {
  const adminSrc = fs.readFileSync(path.join(frontendDir, "src/pages/Admin.tsx"), "utf8");
  const badgeFnStart = adminSrc.indexOf("const getSectionBadgeToneClass =");
  assert.ok(badgeFnStart !== -1, "Expected getSectionBadgeToneClass in Admin.tsx");
  const badgeFnBlock = adminSrc.slice(badgeFnStart, badgeFnStart + 450);
  assert.doesNotMatch(
    badgeFnBlock,
    /selected\s*\?\s*"bg-accent\/20 text-accent-text"/,
    "getSectionBadgeToneClass must not stack bg-accent/20 over bg-accent/[0.12] on selected badges",
  );
  assert.match(badgeFnBlock, /selected\s*\?\s*"bg-accent text-accent-on"/);

  const chatSrc = fs.readFileSync(path.join(frontendDir, "src/pages/Chat.tsx"), "utf8");
  const attachedBarStart = chatSrc.indexOf("export const AttachedStreamBar = memo(");
  const composerStart = chatSrc.indexOf("export const ChatComposer = memo(");
  assert.ok(
    attachedBarStart !== -1 && composerStart > attachedBarStart,
    "Expected shared AttachedStreamBar in Chat.tsx",
  );
  const attachedBarSrc = chatSrc.slice(attachedBarStart, composerStart);
  assert.doesNotMatch(attachedBarSrc, /\btext-label-3\b/);
  assert.match(attachedBarSrc, /\btext-label-2\b/);

  const indexCss = fs.readFileSync(path.join(frontendDir, "src/index.css"), "utf8");
  const btnPlainMatch = /\.btn-plain\s*\{([^}]*)\}/.exec(indexCss);
  assert.ok(btnPlainMatch, "Expected .btn-plain rule in index.css");
  assert.doesNotMatch(
    btnPlainMatch[1],
    /\b(?:hover|active):opacity-/,
    ".btn-plain must not dim its text on hover or press",
  );
  assert.match(btnPlainMatch[1], /\bhover:bg-fill(?!-)\b/);
  assert.match(btnPlainMatch[1], /\bactive:bg-fill-2\b/);

  const pwaSrc = fs.readFileSync(
    path.join(frontendDir, "src/components/PWAInstallPrompt.tsx"),
    "utf8",
  );
  assert.doesNotMatch(
    pwaSrc,
    /\bactive:opacity-50\b/,
    "PWAInstallPrompt.tsx must not use active:opacity-50 on the dismiss button",
  );
  assert.match(pwaSrc, /\bactive:bg-fill-2\b/);

  const offlineSrc = fs.readFileSync(
    path.join(frontendDir, "src/components/OfflineBanner.tsx"),
    "utf8",
  );
  assert.doesNotMatch(offlineSrc, /active:bg-warning\/\[0\.28\]/);
  assert.match(offlineSrc, /active:bg-warning\/\[0\.24\]/);

  const sessionSrc = fs.readFileSync(
    path.join(frontendDir, "src/components/SessionExpiredBanner.tsx"),
    "utf8",
  );
  assert.doesNotMatch(sessionSrc, /active:bg-accent\/\[0\.3\]/);
  assert.match(sessionSrc, /active:bg-accent\/\[0\.26\]/);

  const chatWidgetsSrc = fs.readFileSync(
    path.join(frontendDir, "src/components/chat/ChatListWidgets.tsx"),
    "utf8",
  );
  const checkupLinkIdx = chatWidgetsSrc.indexOf('to={`/guides/${checkup.guide_id}`}');
  assert.ok(checkupLinkIdx !== -1, "Expected PlaybackHistoryWidget checkup link in ChatListWidgets.tsx");
  const checkupLinkBlock = chatWidgetsSrc.slice(checkupLinkIdx, checkupLinkIdx + 260);
  assert.doesNotMatch(
    checkupLinkBlock,
    /\bbtn-tinted\b/,
    "PlaybackHistoryWidget checkup link must not stack .btn-tinted active:bg-accent/[0.26] over bg-warning/[0.11]",
  );
  assert.match(checkupLinkBlock, /\bbg-warning\/15\b/);
  assert.match(checkupLinkBlock, /\bactive:bg-warning\/20\b/);
  assert.match(checkupLinkBlock, /\btext-warning\b/);
});

test("Requests.tsx Remove from Watchlist button hover:text-danger-text meets WCAG 2.1 AA over .btn-gray on unhovered and hovered cards", () => {
  const colors = tailwindConfig.theme.extend.colors;
  const canvas = parseColor(colors.canvas);
  const surface = composite(parseColor(colors.surface.DEFAULT), canvas);
  const surface2 = composite(parseColor(colors.surface[2]), canvas);
  const fill3 = parseColor(colors.fill[3]);
  const dangerText = parseColor(colors.danger.text);

  const hoverBgUnhoveredCard = composite(fill3, surface);
  const hoverBgHoveredCard = composite(fill3, surface2);

  const contrastUnhoveredCard = contrastRatio(dangerText, hoverBgUnhoveredCard);
  const contrastHoveredCard = contrastRatio(dangerText, hoverBgHoveredCard);

  assert.ok(
    contrastUnhoveredCard >= 4.5 && Number(contrastUnhoveredCard.toFixed(2)) >= 5.44,
    `expected Remove from Watchlist hover:text-danger-text on unhovered card >= 5.44, got ${contrastUnhoveredCard.toFixed(2)}`,
  );
  assert.ok(
    contrastHoveredCard >= 4.5 && Number(contrastHoveredCard.toFixed(2)) >= 4.96,
    `expected Remove from Watchlist hover:text-danger-text on hovered card >= 4.96, got ${contrastHoveredCard.toFixed(2)}`,
  );

  const requestsSrc = fs.readFileSync(path.join(frontendDir, "src/components/RequestRow.tsx"), "utf8");
  const removeBtnMatch =
    /aria-label=\{\`\$\{t\("requests\.removeFromWatchlist"\)\} — \$\{item\.title\}\`\}\s+className="([^"]+)"/.exec(
      requestsSrc,
    );
  assert.ok(removeBtnMatch, "Expected Remove from Watchlist button in RequestRow.tsx");
  assert.match(removeBtnMatch[1], /\bbtn-gray\b/);
  assert.match(removeBtnMatch[1], /\bhover:text-danger-text\b/);
  assert.doesNotMatch(
    removeBtnMatch[1],
    /\bhover:text-danger\b(?!-)/,
    "Remove from Watchlist button must use hover:text-danger-text instead of hover:text-danger",
  );
});



