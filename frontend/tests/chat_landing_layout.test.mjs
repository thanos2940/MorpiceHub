import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const chatSrc = fs.readFileSync(path.join(frontendRoot, "src/pages/Chat.tsx"), "utf8");
const chatThreadSrc = fs.readFileSync(path.join(frontendRoot, "src/pages/ChatThread.tsx"), "utf8");
const i18nSrc = fs.readFileSync(path.join(frontendRoot, "src/i18n.ts"), "utf8");

test("empty-conversation landing layout docks composer and quick prompts above --tabbar-space on mobile and centers on sm+", () => {
  assert.match(
    chatSrc,
    /ref=\{landingScrollRef\}[\s\S]*?min-h-0 flex-1 touch-pan-y overflow-y-auto[\s\S]*?sm:flex-none sm:overflow-visible/,
    "Top landing context region should scroll independently on mobile and flatten into the centered stack on sm+",
  );
  assert.match(
    chatSrc,
    /sm:mx-auto sm:min-h-full sm:w-full sm:max-w-3xl sm:flex-none sm:justify-center sm:gap-7/,
    "Tablet/desktop landing stack should remain vertically centered",
  );
  assert.match(
    chatSrc,
    /style=\{\{\s*paddingBottom:\s*"max\(var\(--tabbar-space\), 12px\)"\s*\}\}/,
    "Docked landing action region should reserve --tabbar-space with a 12px fallback for open keyboards",
  );
});

test("StatusCard removes mobile left indent on download row/divider and allows flex-wrap without truncating counts", () => {
  assert.doesNotMatch(
    chatThreadSrc,
    /pl-\[66px\]/,
    "StatusCard download row should not apply 66px mobile left indent",
  );
  assert.doesNotMatch(
    chatThreadSrc,
    /ml-\[66px\]/,
    "StatusCard divider should not apply 66px mobile left margin",
  );
  assert.match(
    chatThreadSrc,
    /mx-4 h-px bg-sep sm:ml-\[68px\] sm:mr-0/,
    "StatusCard divider should span card inner width on mobile and restore sm:ml-[68px] on wider screens",
  );
  assert.match(
    chatThreadSrc,
    /px-4 py-3 text-left sm:pr-5 \$\{session \? "sm:pl-\[68px\]" : "sm:pl-5"\}/,
    "StatusCard download button should use full px-4 on mobile and restore sm:pl-[68px] on wider screens",
  );
  assert.match(
    chatThreadSrc,
    /flex w-full flex-wrap items-baseline justify-between gap-x-3 gap-y-0\.5 text-footnote/,
    "StatusCard download count and stuck status row should wrap cleanly",
  );
});

test("playback checkup card and quick-prompt chips preserve 44px minimum tap targets", () => {
  assert.match(
    chatThreadSrc,
    /to=\{`\/guides\/\$\{checkup\.guide_id\}`\}\s+className="btn btn-tinted mt-2\.5 flex min-h-\[44px\] w-full/,
    "Playback checkup guide link should be full-width and at least 44px tall on mobile",
  );
  assert.match(
    chatSrc,
    /min-h-\[44px\] min-w-\[44px\] whitespace-nowrap rounded-full bg-surface-2/,
    "Quick-prompt chips should preserve 44x44px minimum tap targets",
  );
});

test("Greek landing composer placeholder is concise enough for single-line mobile rendering", () => {
  assert.match(
    i18nSrc,
    /placeholder:\s*"Ρώτα ό,τι θες…"/,
    "Greek home.placeholder should use concise single-line phrasing",
  );
});
