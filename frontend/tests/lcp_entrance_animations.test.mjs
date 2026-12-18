import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

test("Chat.tsx signed-in empty-state hero does not apply .stagger or animate-rise", () => {
  const src = fs.readFileSync("./src/pages/Chat.tsx", "utf-8");

  // Locate the empty-state hero container immediately preceding the greeting and home.question heading.
  const heroMatch = src.match(
    /<div className="([^"]+)">\s*<div(?: className="[^"]*")?>\s*<p[^>]*>\{greeting\}<\/p>/,
  );
  assert.ok(heroMatch, "Could not locate Chat.tsx empty-state hero container");
  const heroClasses = heroMatch[1].split(/\s+/);
  assert.ok(
    !heroClasses.includes("stagger"),
    `Chat.tsx hero container must not apply .stagger (found: "${heroMatch[1]}")`,
  );
  assert.ok(
    !heroClasses.includes("animate-rise"),
    `Chat.tsx hero container must not apply animate-rise (found: "${heroMatch[1]}")`,
  );
  assert.ok(
    !heroClasses.includes("animate-page-in"),
    `Chat.tsx hero container must not apply animate-page-in (found: "${heroMatch[1]}")`,
  );
});

test("Login.tsx signed-out welcome hero does not apply animate-fade-up", () => {
  const src = fs.readFileSync("./src/pages/Login.tsx", "utf-8");

  const welcomeMatch = src.match(
    /\{\/\* Welcome \*\/\}\s*<div className="([^"]+)">\s*<BrandMark/,
  );
  assert.ok(welcomeMatch, "Could not locate Login.tsx welcome hero container");
  const welcomeClasses = welcomeMatch[1].split(/\s+/);
  assert.ok(
    !welcomeClasses.includes("animate-fade-up"),
    `Login.tsx welcome hero must not apply animate-fade-up (found: "${welcomeMatch[1]}")`,
  );
  assert.ok(
    !welcomeClasses.includes("stagger"),
    `Login.tsx welcome hero must not apply .stagger (found: "${welcomeMatch[1]}")`,
  );
});

test("App.tsx route wrappers and index.css do not contain animate-page-in", () => {
  const src = fs.readFileSync("./src/App.tsx", "utf-8");
  assert.ok(
    !src.includes("animate-page-in"),
    "App.tsx route wrappers must not apply animate-page-in so initial route paints do not defer LCP",
  );

  const css = fs.readFileSync("./src/index.css", "utf-8");
  assert.ok(
    !css.includes(".animate-page-in"),
    "index.css must not retain dead .animate-page-in rules",
  );
});

test("Secondary pages do not apply .stagger on primary above-the-fold containers", () => {
  const pages = [
    "./src/pages/Guides.tsx",
    "./src/pages/Account.tsx",
    "./src/pages/Requests.tsx",
    "./src/pages/Subtitles.tsx",
    "./src/pages/Admin.tsx",
  ];

  for (const file of pages) {
    const src = fs.readFileSync(file, "utf-8");
    const staggerClassMatches = src.match(/className="[^"]*\bstagger\b[^"]*"/g);
    assert.equal(
      staggerClassMatches,
      null,
      `${file} must not apply .stagger to primary containers (found: ${JSON.stringify(staggerClassMatches)})`,
    );
  }
});

test("Global prefers-reduced-motion accessibility rule and post-load interactive animations remain intact", () => {
  const css = fs.readFileSync("./src/index.css", "utf-8");
  assert.match(
    css,
    /@media\s*\(\s*prefers-reduced-motion:\s*reduce\s*\)/,
    "index.css must retain the global @media (prefers-reduced-motion: reduce) rule",
  );

  // Confirm post-load interactive motion remains on chat bubbles, confirmation cards, and dialogs/sheets.
  const chatSrc = fs.readFileSync("./src/pages/Chat.tsx", "utf-8");
  assert.match(chatSrc, /animate-bubble-user/, "Chat.tsx should keep animate-bubble-user on chat messages");
  assert.match(chatSrc, /animate-bubble-assistant/, "Chat.tsx should keep animate-bubble-assistant on chat messages");

  const confirmSrc = fs.readFileSync("./src/components/ChatConfirmationCards.tsx", "utf-8");
  assert.match(confirmSrc, /animate-fade-up/, "ChatConfirmationCards.tsx should keep animate-fade-up on confirmation cards");
});
