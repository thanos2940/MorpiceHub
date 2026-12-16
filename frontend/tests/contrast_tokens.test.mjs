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
  const adminSrc = fs.readFileSync(path.join(frontendDir, "src/pages/Admin.tsx"), "utf8");
  const requestsSrc = fs.readFileSync(path.join(frontendDir, "src/pages/Requests.tsx"), "utf8");
  const subtitlesSrc = fs.readFileSync(path.join(frontendDir, "src/pages/Subtitles.tsx"), "utf8");
  const chatWidgetsSrc = fs.readFileSync(
    path.join(frontendDir, "src/components/ChatWidgets.tsx"),
    "utf8",
  );

  assert.doesNotMatch(adminSrc, /tabular-nums\s+opacity-(?:60|75)/);
  assert.doesNotMatch(requestsSrc, /tabular-nums\s+opacity-(?:60|75)/);
  assert.doesNotMatch(subtitlesSrc, /tabular-nums\s+opacity-(?:60|75)/);
  assert.doesNotMatch(chatWidgetsSrc, /<span className="opacity-85">· \{label\}<\/span>/);
});
