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

  for (const rel of adminFiles) {
    const src = fs.readFileSync(path.join(frontendDir, rel), "utf8");
    assert.doesNotMatch(src, /tabular-nums\s+opacity-(?:60|75)/, `${rel} must not compound opacity`);
  }
  assert.doesNotMatch(requestsSrc, /tabular-nums\s+opacity-(?:60|75)/);
  assert.doesNotMatch(subtitlesSrc, /tabular-nums\s+opacity-(?:60|75)/);
  assert.doesNotMatch(chatWidgetsSrc, /<span className="opacity-85">· \{label\}<\/span>/);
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

  const dangerRgb = parseColor(colors.danger.DEFAULT).slice(0, 3);
  const dangerText = parseColor(colors.danger.text);
  const label2 = parseColor(colors.label[2]);
  const label3 = parseColor(colors.label[3]);
  const positive = parseColor(colors.positive);

  const tagRedNestedBg = composite([...dangerRgb, 0.14], surface2OnSurface);
  const btnDestructiveTintedRestBg = composite([...dangerRgb, 0.12], surface2OnSurface);
  const btnDestructiveTintedHoverBg = composite([...dangerRgb, 0.18], surface2OnSurface);
  const btnDestructiveRestBg = composite([...dangerRgb, 0.16], surface2OnSurface);
  const btnDestructiveHoverBg = composite([...dangerRgb, 0.22], surface2OnSurface);
  const tagGrayNestedBg = composite(parseColor(colors.fill[2]), surface2OnSurface);
  const tagGreenNestedBg = composite([...positive.slice(0, 3), 0.14], surface2OnSurface);

  const tagRedNested = contrastRatio(dangerText, tagRedNestedBg);
  const btnDestructiveTintedRest = contrastRatio(dangerText, btnDestructiveTintedRestBg);
  const btnDestructiveTintedHover = contrastRatio(dangerText, btnDestructiveTintedHoverBg);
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
    btnDestructiveTintedRest >= 4.5 && Number(btnDestructiveTintedRest.toFixed(2)) >= 5.43,
    `expected nested .btn-destructive-tinted resting >= 5.43, got ${btnDestructiveTintedRest.toFixed(2)}`,
  );
  assert.ok(
    btnDestructiveTintedHover >= 4.5 && Number(btnDestructiveTintedHover.toFixed(2)) >= 4.86,
    `expected nested .btn-destructive-tinted hover >= 4.86, got ${btnDestructiveTintedHover.toFixed(2)}`,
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
  assert.match(indexCss, /\.btn-destructive\s*\{[^}]*text-danger-text/);
  assert.match(indexCss, /\.btn-destructive-tinted\s*\{[^}]*text-danger-text/);
  assert.match(indexCss, /\.tag-red\s*\{[^}]*text-danger-text/);
  assert.match(indexCss, /\.field\s*\{[^}]*(?:focus:)?placeholder:text-label-2/);

  const chatWidgetsSrc = fs.readFileSync(
    path.join(frontendDir, "src/components/ChatWidgets.tsx"),
    "utf8",
  );
  const mediaTracksStart = chatWidgetsSrc.indexOf("function MediaTracksWidget");
  assert.ok(mediaTracksStart !== -1, "Expected MediaTracksWidget in ChatWidgets.tsx");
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

test("Admin degraded-banner warning buttons stay >= 4.5:1 at rest and hover and reject hover:bg-warning/30", () => {
  const colors = tailwindConfig.theme.extend.colors;
  const canvas = parseColor(colors.canvas);
  const warning = parseColor(colors.warning);
  const warningRgb = warning.slice(0, 3);

  const bannerBg = composite([...warningRgb, 0.11], canvas);
  const restBg = composite([...warningRgb, 0.15], bannerBg);
  const hoverBg = composite([...warningRgb, 0.25], bannerBg);

  const restContrast = contrastRatio(warning, restBg);
  const hoverContrast = contrastRatio(warning, hoverBg);

  assert.ok(
    restContrast >= 4.5,
    `expected text-warning on bg-warning/15 over bg-warning/[0.11] >= 4.5, got ${restContrast.toFixed(2)}`,
  );
  assert.ok(
    hoverContrast >= 4.5,
    `expected text-warning on bg-warning/25 over bg-warning/[0.11] >= 4.5, got ${hoverContrast.toFixed(2)}`,
  );

  const adminSrc = fs.readFileSync(path.join(frontendDir, "src/pages/Admin.tsx"), "utf8");
  const quotasTabSrc = fs.readFileSync(
    path.join(frontendDir, "src/pages/admin/QuotasTab.tsx"),
    "utf8",
  );
  for (const [label, src] of [
    ["Admin.tsx", adminSrc],
    ["QuotasTab.tsx", quotasTabSrc],
  ]) {
    assert.doesNotMatch(
      src,
      /hover:bg-warning\/30/,
      `${label} must not stack hover:bg-warning/30 over bg-warning/[0.11] warning banners`,
    );
    assert.match(src, /bg-warning\/15[^\n"]*hover:bg-warning\/25/);
  }
});

