import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const subtitlesSrc = fs.readFileSync(
  path.resolve(__dirname, "../src/pages/Subtitles.tsx"),
  "utf8",
);

test("Subtitles selected picker uses compact pushed NavBar without duplicate swipe-back", () => {
  assert.match(
    subtitlesSrc,
    /<NavBar[\s\S]*?title=\{selected \? selected\.title : t\("subtitles\.title"\)\}[\s\S]*?large=\{!selected\}[\s\S]*?back=\{selected \? \{ label: t\("subtitles\.back"\), onClick: closeSelection \} : undefined\}/,
    "Subtitles.tsx must switch NavBar to compact pushed mode with selected.title and back prop",
  );
  assert.doesNotMatch(
    subtitlesSrc,
    /\buseSwipeBack\b/,
    "Subtitles.tsx must not duplicate useSwipeBack now that NavBar handles back swipe",
  );
});

test("Subtitles selected picker uses compact 44x64 poster strip and frosted docked submit tray", () => {
  assert.match(
    subtitlesSrc,
    /<Poster[\s\S]*?src=\{selected\.poster\}[\s\S]*?className="[^"]*\bh-16\b[^"]*\bw-11\b[^"]*"/,
    "Selected show summary strip must render a compact 44x64 (h-16 w-11) poster thumbnail",
  );
  assert.match(
    subtitlesSrc,
    /data-subtitle-dock=""[\s\S]*?className="[^"]*\bmaterial-thick\b[^"]*\bsticky\b[^"]*\bbottom-0\b[^"]*\bborder-t\b[^"]*\bborder-sep\b[^"]*"/,
    "Docked submit tray must use .material-thick, sticky bottom-0, and border-sep hairline top border",
  );
  assert.match(
    subtitlesSrc,
    /paddingBottom:\s*"max\(var\(--tabbar-space\),\s*12px\)"/,
    "Docked submit tray must extend its backing through --tabbar-space while preserving desktop padding",
  );
});
