import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.resolve(__dirname, "../src");

function readSrc(relPath) {
  return fs.readFileSync(path.join(srcDir, relPath), "utf8");
}

test("ScrollFadeStrip encapsulates scroll-fade overlays, observers, and ARIA passthrough", () => {
  const strip = readSrc("components/ScrollFadeStrip.tsx");

  assert.match(strip, /new ResizeObserver\(/, "ScrollFadeStrip must observe container size changes");
  assert.match(strip, /new MutationObserver\(/, "ScrollFadeStrip must observe child/text mutations");
  assert.match(strip, /i18n\.language/, "ScrollFadeStrip must react to active language changes");
  assert.match(strip, /\{\.\.\.rest\}/, "ScrollFadeStrip must forward HTML/ARIA attributes to the inner scrolling container");
  assert.match(strip, /-mx-5 sm:-mx-6 lg:-mx-8/, "ScrollFadeStrip must preserve full-bleed mobile gutters");
  assert.match(strip, /overflow-x-auto px-5 scrollbar-none sm:px-6 lg:px-8/, "ScrollFadeStrip must preserve hidden scrollbar and horizontal padding");
  assert.match(strip, /aria-hidden="true"[\s\S]*?data-scroll-fade="left"[\s\S]*?pointer-events-none[\s\S]*?bg-gradient-to-r from-canvas/, "Left fade overlay must be pointer-events-none and aria-hidden");
  assert.match(strip, /aria-hidden="true"[\s\S]*?data-scroll-fade="right"[\s\S]*?pointer-events-none[\s\S]*?bg-gradient-to-l from-canvas/, "Right fade overlay must be pointer-events-none and aria-hidden");
});

test("Mobile horizontal pill strips use ScrollFadeStrip instead of raw overflow-x-auto containers", () => {
  for (const relPath of [
    "pages/Requests.tsx",
    "pages/Subtitles.tsx",
    "pages/Guides.tsx",
  ]) {
    const content = readSrc(relPath);
    assert.match(
      content,
      /import \{ ScrollFadeStrip \} from "\.\.\/components\/ScrollFadeStrip";/,
      `${relPath} must import ScrollFadeStrip`,
    );
    assert.doesNotMatch(
      content,
      /overflow-x-auto/,
      `${relPath} must not render raw overflow-x-auto pill containers`,
    );
  }

  const subtitles = readSrc("pages/Subtitles.tsx");
  const subtitleStripMatches = subtitles.match(/<ScrollFadeStrip\b/g) ?? [];
  assert.equal(
    subtitleStripMatches.length,
    2,
    "Subtitles.tsx must wrap both the season selector and request filter bars with ScrollFadeStrip",
  );

  // Admin.tsx uses a grouped desktop SidebarSlot and wrapping mobile selector
  // rather than a horizontally scrolling pill strip, so it must not have raw overflow-x-auto.
  const admin = readSrc("pages/Admin.tsx");
  assert.doesNotMatch(
    admin,
    /overflow-x-auto/,
    "Admin.tsx must not render raw overflow-x-auto pill containers",
  );
});

test("Admin stuck downloads use break-words and Greek approval placeholder is concise", () => {
  const downloadsTab = readSrc("pages/admin/DownloadsTab.tsx");
  assert.doesNotMatch(
    downloadsTab,
    /break-all/,
    "DownloadsTab.tsx stuck download errors must not use break-all",
  );
  assert.match(
    downloadsTab,
    /break-words font-mono text-caption text-label-3/,
    "DownloadsTab.tsx stuck download errors must use break-words",
  );

  const i18n = readSrc("i18n.ts");
  assert.match(
    i18n,
    /approvalNotesPlaceholder:\s*"Προαιρετική σημείωση…"/,
    "Greek admin.ops.approvalNotesPlaceholder must be shortened to fit 375px inputs",
  );
});
