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

function hasClass(classList, token) {
  return classList.split(/\s+/).includes(token);
}

test("Chat.tsx tool-status pills use min-h-7 padding-driven sizing and non-shrinking icons", () => {
  const chatSrc = readSrc("pages/Chat.tsx");
  const toolsBlockMatch = chatSrc.match(
    /\{message\.tools\.length > 0 && \(([\s\S]*?)\)\}/,
  );
  assert.ok(toolsBlockMatch, "Chat.tsx must render message.tools status pills");
  const toolsBlock = toolsBlockMatch[1];

  const pillClassMatch = toolsBlock.match(/className=\{`([^`]+)`\}/);
  assert.ok(pillClassMatch, "Tool pill span must declare template-literal className");
  const pillClasses = pillClassMatch[1].replace(/\$\{[^}]+\}/g, "");

  for (const required of ["min-h-7", "max-w-full", "py-1", "leading-snug", "rounded-2xl"]) {
    assert.ok(
      hasClass(pillClasses, required),
      `Chat tool pill must include "${required}" for Dynamic Type wrapping, got: ${pillClasses}`,
    );
  }
  assert.ok(
    !hasClass(pillClasses, "h-7"),
    `Chat tool pill must not use fixed "h-7", got: ${pillClasses}`,
  );
  assert.ok(
    !hasClass(pillClasses, "rounded-full"),
    `Chat tool pill must use "rounded-2xl" instead of "rounded-full", got: ${pillClasses}`,
  );

  const spinnerMatch = toolsBlock.match(/<Spinner\s+className="([^"]+)"/);
  assert.ok(spinnerMatch, "Running tool pill must render Spinner");
  assert.ok(
    hasClass(spinnerMatch[1], "shrink-0"),
    `Tool pill Spinner must include "shrink-0", got: ${spinnerMatch[1]}`,
  );

  const checkMatch = toolsBlock.match(/<CheckIcon\s+className="([^"]+)"/);
  assert.ok(checkMatch, "Completed tool pill must render CheckIcon");
  assert.ok(
    hasClass(checkMatch[1], "shrink-0"),
    `Tool pill CheckIcon must include "shrink-0", got: ${checkMatch[1]}`,
  );
});

test("Toast.tsx badges inherit .tag min-height instead of fixed h-5", () => {
  const toastSrc = readSrc("components/Toast.tsx");

  const itemBadgeMatch = toastSrc.match(
    /\{item\.badge && \(\s*<span\s+className=\{`([^`]+)`\}/,
  );
  assert.ok(itemBadgeMatch, "Toast.tsx must render item.badge span");
  const itemBadgeClasses = itemBadgeMatch[1].replace(/\$\{[^}]+\}/g, "");
  assert.ok(hasClass(itemBadgeClasses, "tag"), "item.badge must use .tag");
  assert.ok(hasClass(itemBadgeClasses, "px-2"), "item.badge must keep px-2");
  assert.ok(
    !hasClass(itemBadgeClasses, "h-5"),
    `item.badge must not override .tag with fixed "h-5", got: ${itemBadgeClasses}`,
  );

  const actionLabelMatch = toastSrc.match(
    /\{resolveActionLabel\(item\) && \(\s*<span\s+className="([^"]+)"/,
  );
  assert.ok(actionLabelMatch, "Toast.tsx must render resolveActionLabel(item) badge span");
  const actionClasses = actionLabelMatch[1];
  assert.ok(hasClass(actionClasses, "tag"), "action label badge must use .tag");
  assert.ok(hasClass(actionClasses, "tag-gray"), "action label badge must keep tag-gray");
  assert.ok(hasClass(actionClasses, "px-2"), "action label badge must keep px-2");
  assert.ok(
    !hasClass(actionClasses, "h-5"),
    `action label badge must not override .tag with fixed "h-5", got: ${actionClasses}`,
  );

  const cssSrc = readSrc("index.css");
  const tagRuleMatch = cssSrc.match(/\.tag\s*\{\s*@apply\s+([^;]+);/);
  assert.ok(tagRuleMatch, "index.css must define .tag utility rule");
  const tagClasses = tagRuleMatch[1];
  assert.ok(hasClass(tagClasses, "min-h-[24px]"), ".tag must define min-h-[24px]");
  assert.ok(hasClass(tagClasses, "py-1"), ".tag must define py-1");
});

test("PWAInstallModal.tsx step circles use min-h-7 and scaling min-w with aspect-square instead of fixed h-7 w-7", () => {
  const modalSrc = readSrc("components/PWAInstallModal.tsx");
  const stepBlockMatch = modalSrc.match(
    /const step = \(n: number, body: ReactNode\) => \([\s\S]*?<span className="([^"]+)">\s*\{n\}\s*<\/span>/,
  );
  assert.ok(stepBlockMatch, "PWAInstallModal.tsx must render numbered step circle span");
  const circleClasses = stepBlockMatch[1];

  for (const required of [
    "min-h-7",
    "min-w-[max(1.75rem,1.75em)]",
    "aspect-square",
    "px-1.5",
    "py-1",
    "rounded-full",
    "shrink-0",
  ]) {
    assert.ok(
      hasClass(circleClasses, required),
      `Install step circle must include "${required}", got: ${circleClasses}`,
    );
  }
  assert.ok(
    !hasClass(circleClasses, "h-7"),
    `Install step circle must not use fixed "h-7", got: ${circleClasses}`,
  );
  assert.ok(
    !hasClass(circleClasses, "w-7"),
    `Install step circle must not use fixed "w-7", got: ${circleClasses}`,
  );
});
