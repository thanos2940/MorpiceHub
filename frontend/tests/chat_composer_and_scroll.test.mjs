import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendDir = path.resolve(__dirname, "..");

const chatSrc = fs.readFileSync(path.join(frontendDir, "src/pages/Chat.tsx"), "utf8");
const indexCss = fs.readFileSync(path.join(frontendDir, "src/index.css"), "utf8");

// Scroll-follow resets (new chat / open conversation / jump to latest) are owned by the
// scrollFollow state machine and covered by its own tests; these checks cover the
// composer token, focus-ring and touch ergonomics contract.

test("ChatComposer uses semantic surface tokens and avoids touch-none on its textarea", () => {
  const composerStart = chatSrc.indexOf("export const ChatComposer = memo(");
  const composerEnd = chatSrc.indexOf("export const ChatHistorySidebar = memo(");
  assert.ok(composerStart !== -1 && composerEnd > composerStart, "ChatComposer block must exist");
  const composerSrc = chatSrc.slice(composerStart, composerEnd);

  const surfaceMatches = composerSrc.match(/bg-surface-composer\/\[0\.94\]/g) ?? [];
  assert.equal(surfaceMatches.length, 2, "Landing and thread composers should use bg-surface-composer");
  assert.match(composerSrc, /from-accent-grad-from to-accent-grad-to/);

  assert.doesNotMatch(composerSrc, /#[0-9a-fA-F]{3,8}/, "No raw hex colors should remain in ChatComposer");
  assert.doesNotMatch(composerSrc, /bg-\[rgb\(/, "No raw RGB surface literals should remain in ChatComposer");
  assert.doesNotMatch(composerSrc, /\btouch-none\b/, "ChatComposer textareas must not apply touch-none");
});

test("focused .chat-composer-shell draws a 2px var(--color-focus-ring) perimeter", () => {
  assert.match(
    indexCss,
    /\.chat-composer-shell:focus-within[\s\S]*?0 0 0 2px var\(--color-focus-ring\)/,
  );
});

test("ChatComposer placeholder wraps inside a single-cell grid instead of clipping", () => {
  const composerStart = chatSrc.indexOf("export const ChatComposer = memo(");
  const composerEnd = chatSrc.indexOf("export const ChatHistorySidebar = memo(");
  assert.ok(composerStart !== -1 && composerEnd > composerStart, "ChatComposer block must exist");
  const composerSrc = chatSrc.slice(composerStart, composerEnd);

  assert.match(
    composerSrc,
    /<div className="grid min-w-0 flex-1 grid-cols-1 items-center">/,
    "Composer input wrapper should use a single-column CSS grid",
  );

  const placeholderMatch = composerSrc.match(
    /\{input\.length === 0 && \([\s\S]*?<span[\s\S]*?className="([^"]+)"[\s\S]*?\{placeholderText\}/,
  );
  assert.ok(placeholderMatch, "Custom placeholder span must exist");
  const placeholderClasses = placeholderMatch[1];
  assert.match(placeholderClasses, /\bcol-start-1\b/);
  assert.match(placeholderClasses, /\brow-start-1\b/);
  assert.match(placeholderClasses, /\bwhitespace-normal\b/);
  assert.match(placeholderClasses, /\bbreak-words\b/);
  assert.match(placeholderClasses, /\bpy-2\.5\b/);
  assert.doesNotMatch(placeholderClasses, /\bwhitespace-nowrap\b/);
  assert.doesNotMatch(placeholderClasses, /\boverflow-hidden\b/);
  assert.doesNotMatch(placeholderClasses, /\btext-ellipsis\b/);
  assert.doesNotMatch(placeholderClasses, /\btruncate\b/);

  const textareaMatch = composerSrc.match(/<textarea[\s\S]*?className=\{`([^`]+)`\}/);
  assert.ok(textareaMatch, "Composer textarea must exist");
  assert.match(textareaMatch[1], /\bcol-start-1\b/);
  assert.match(textareaMatch[1], /\brow-start-1\b/);
});
