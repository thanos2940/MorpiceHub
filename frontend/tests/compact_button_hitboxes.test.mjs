import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendDir = path.resolve(__dirname, "..");

function readSrc(relPath) {
  return fs.readFileSync(path.join(frontendDir, "src", relPath), "utf8");
}

function listTsxFiles(dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listTsxFiles(full));
    } else if (entry.name.endsWith(".tsx")) {
      results.push(full);
    }
  }
  return results;
}

/**
 * Parse the effective vertical row gap in pixels from a Tailwind class list.
 * Prefers `gap-y-*` over shorthand `gap-*`. Returns null if no gap token is present.
 */
function parseVerticalGapPx(classList) {
  const tokens = classList.split(/\s+/).filter(Boolean);
  let gapY = null;
  let gapAll = null;

  const scaleToPx = (val) => {
    if (val === "px") return 1;
    const arbitrary = val.match(/^\[(\d+(?:\.\d+)?)px\]$/);
    if (arbitrary) return Number(arbitrary[1]);
    const n = Number(val);
    return Number.isFinite(n) ? n * 4 : null;
  };

  for (const token of tokens) {
    if (token.startsWith("gap-y-")) {
      const px = scaleToPx(token.slice("gap-y-".length));
      if (px !== null) gapY = px;
    } else if (token.startsWith("gap-") && !token.startsWith("gap-x-")) {
      const px = scaleToPx(token.slice("gap-".length));
      if (px !== null) gapAll = px;
    }
  }

  return gapY ?? gapAll;
}

test("index.css keeps .btn-sm::after vertical bleed for 34px buttons and zeros it on .btn-wrap and .btn-plain", () => {
  const css = readSrc("index.css");

  // Guardrail: .hit-44::after stays intact for the separate mobile banner utility.
  assert.match(
    css,
    /\.hit-44::after\s*\{[\s\S]*?min-width:\s*44px;[\s\S]*?min-height:\s*44px;/,
    ".hit-44::after must remain untouched",
  );

  // Requirement 2: standalone 34px .btn-sm keeps -5px vertical and -2px horizontal hit expansion.
  assert.match(
    css,
    /\.btn-sm::after\s*\{[\s\S]*?inset:\s*-5px\s+-2px;/,
    ".btn-sm::after must preserve inset: -5px -2px for standalone 34px compact buttons",
  );

  // Requirement 1: tall 44px compact variants (.btn-wrap, .btn-plain) zero out vertical inset while preserving -2px horizontal inset.
  const overrideMatch = css.match(
    /\.btn-sm\.btn-wrap::after\s*,\s*\.btn-sm\.btn-plain::after\s*\{([^}]*)\}/,
  );
  assert.ok(
    overrideMatch,
    "index.css must define .btn-sm.btn-wrap::after, .btn-sm.btn-plain::after override",
  );
  assert.match(
    overrideMatch[1],
    /inset:\s*0(?:px)?\s+-2px;/,
    `Expected .btn-sm.btn-wrap::after and .btn-sm.btn-plain::after to set 'inset: 0 -2px;', got: ${overrideMatch[1].trim()}`,
  );
});

test("all six wrapping plain .btn-sm containers enforce gap-x-2 gap-y-3 (12px vertical row gap)", () => {
  const cases = [
    {
      file: "components/chat/ChatMediaStatusWidgets.tsx",
      label: "MediaStatusWidget action row",
      pattern: /\{hasActions && \(\s*<div className="([^"]+)">/,
    },
    {
      file: "components/chat/ChatMediaDetailWidgets.tsx",
      label: "MediaDetailWidget action row",
      pattern:
        /\{\(widget\.plex_url \|\| \(!hasGreekSub && onActionPrompt\)\) && \(\s*<div className="([^"]+)">/,
    },
    {
      file: "components/ChatConfirmationCards.tsx",
      label: "Chat error retry/sign-in row",
      pattern: /\{\(showRetry \|\| showSignIn\) && \(\s*<div className="([^"]+)">/,
    },
    {
      file: "components/ChunkErrorBoundary.tsx",
      label: "ChunkErrorBoundary retry/dismiss row",
      pattern:
        /<div className="([^"]+)">\s*<button\s+type="button"\s+onClick=\{onRetry\}\s+className="btn btn-sm btn-filled"/,
    },
    {
      file: "pages/requests/LeavingSoonTab.tsx",
      label: "LeavingSoonTab rescue/watch row",
      pattern:
        /<div className="([^"]+)">\s*<button\s+type="button"\s+disabled=\{rescuing \|\| offline\}/,
    },
    {
      file: "pages/requests/DiscoverSearchSection.tsx",
      label: "DiscoverSearchSection retry/clear row",
      pattern:
        /<div className="([^"]+)">\s*<button\s+type="button"\s+onClick=\{onRetrySearch\}/,
    },
  ];

  for (const { file, label, pattern } of cases) {
    const src = readSrc(file);
    const match = src.match(pattern);
    assert.ok(match, `Could not locate ${label} in ${file}`);
    const classes = match[1];
    assert.ok(
      classes.includes("flex-wrap"),
      `${label} (${file}) must include flex-wrap, got: ${classes}`,
    );
    assert.ok(
      classes.includes("gap-x-2") && classes.includes("gap-y-3"),
      `${label} (${file}) must use gap-x-2 gap-y-3, got: ${classes}`,
    );
    const verticalGapPx = parseVerticalGapPx(classes);
    assert.ok(
      verticalGapPx !== null && verticalGapPx >= 10,
      `${label} (${file}) vertical row gap must be >= 10px, got ${verticalGapPx}px (${classes})`,
    );
  }
});

test("tall .btn-sm.btn-wrap containers in Requests.tsx and ChatQuotaWidget.tsx preserve compact gap-2", () => {
  const requestsSrc = readSrc("pages/Requests.tsx");
  assert.match(
    requestsSrc,
    /<div className="flex flex-wrap items-center justify-between gap-2">\s*<div className="flex flex-wrap items-center gap-2">/,
    "Requests.tsx .btn-sm.btn-wrap action rows should keep compact gap-2 spacing",
  );

  const chatQuotaSrc = readSrc("components/chat/ChatQuotaWidget.tsx");
  assert.match(
    chatQuotaSrc,
    /<div className="flex flex-wrap items-center gap-2 sm:shrink-0">[\s\S]{0,400}btn btn-sm btn-filled btn-wrap/,
    "ChatQuotaWidget.tsx .btn-sm.btn-wrap action row should keep compact gap-2 spacing",
  );
});

test("no wrapping multi-button plain .btn-sm container across frontend/src uses a vertical gap below 10px", () => {
  const srcRoot = path.join(frontendDir, "src");
  const violations = [];

  for (const filePath of listTsxFiles(srcRoot)) {
    const src = fs.readFileSync(filePath, "utf8");
    const relPath = path.relative(srcRoot, filePath);

    // Find every `<div className="...flex-wrap...">` opening tag and inspect its balanced block.
    const divRe = /<div\s+className="([^"]*\bflex-wrap\b[^"]*)"[^>]*>/g;
    let match;
    while ((match = divRe.exec(src)) !== null) {
      const classes = match[1];
      const startIdx = match.index + match[0].length;

      // Walk forward to find the matching closing </div>.
      let depth = 1;
      let cursor = startIdx;
      const tagRe = /<\/?div\b[^>]*>/g;
      tagRe.lastIndex = startIdx;
      let tagMatch;
      let endIdx = -1;
      while ((tagMatch = tagRe.exec(src)) !== null) {
        const tag = tagMatch[0];
        if (tag.startsWith("</div")) {
          depth -= 1;
          if (depth === 0) {
            endIdx = tagMatch.index;
            break;
          }
        } else if (!tag.endsWith("/>")) {
          depth += 1;
        }
        cursor = tagRe.lastIndex;
      }
      if (endIdx === -1) continue;

      const inner = src.slice(startIdx, endIdx);
      // Skip outer wrapper divs that contain nested flex-wrap groups of their own.
      if (inner.includes("flex-wrap")) continue;

      // Extract className attributes that include `btn-sm`.
      const btnClasses = [];
      const classAttrRe = /className=(?:"([^"]*)"|\{`([^`]*)`\})/g;
      let cm;
      while ((cm = classAttrRe.exec(inner)) !== null) {
        const cls = (cm[1] ?? cm[2] ?? "").replace(/\$\{[^}]+\}/g, " ");
        if (/\bbtn-sm\b/.test(cls)) {
          btnClasses.push(cls);
        }
      }

      if (btnClasses.length < 2) continue;

      // Plain .btn-sm buttons (without btn-wrap or btn-plain) have -5px vertical ::after bleed.
      const hasPlainBtnSm = btnClasses.some(
        (cls) => !/\bbtn-wrap\b/.test(cls) && !/\bbtn-plain\b/.test(cls),
      );
      if (!hasPlainBtnSm) continue;

      const verticalGapPx = parseVerticalGapPx(classes);
      if (verticalGapPx === null || verticalGapPx < 10) {
        const line = src.slice(0, match.index).split("\n").length;
        violations.push(
          `${relPath}:${line} has ${btnClasses.length} .btn-sm buttons with unsafe vertical gap (${verticalGapPx ?? "none"}px): className="${classes}"`,
        );
      }
    }
  }

  assert.deepEqual(
    violations,
    [],
    `Found wrapping plain .btn-sm containers with vertical gap < 10px:\n${violations.join("\n")}`,
  );
});
