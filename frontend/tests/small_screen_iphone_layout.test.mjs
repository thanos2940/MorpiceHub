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

test("Login.tsx prevents flex collapse and logo cropping on small iPhones", () => {
  const src = readSrc("pages/Login.tsx");

  const rootMatch = src.match(/return\s*\(\s*<div className="([^"]+)">/);
  assert.ok(rootMatch, "Could not locate Login.tsx root container");
  assert.ok(
    hasClass(rootMatch[1], "shrink-0"),
    `Login.tsx root container must include "shrink-0", got: ${rootMatch[1]}`,
  );
  assert.ok(
    !hasClass(rootMatch[1], "sm:justify-center"),
    `Login.tsx root container must not use "sm:justify-center" (clips tall landscape viewports), got: ${rootMatch[1]}`,
  );

  const welcomeMatch = src.match(/\{\/\* Welcome \*\/\}\s*<div className="([^"]+)">\s*<BrandMark/);
  assert.ok(welcomeMatch, "Could not locate Login.tsx Welcome hero container");
  assert.ok(
    !hasClass(welcomeMatch[1], "overflow-hidden"),
    `Login.tsx Welcome hero must not use "overflow-hidden", got: ${welcomeMatch[1]}`,
  );
  assert.ok(
    !hasClass(welcomeMatch[1], "flex-1"),
    `Login.tsx Welcome hero must not collapse via "flex-1", got: ${welcomeMatch[1]}`,
  );

  const segmentedMatch = src.match(/<Segmented[\s\S]*?className="([^"]+)"/);
  assert.ok(segmentedMatch, "Could not locate Login.tsx language Segmented control");
  assert.ok(
    hasClass(segmentedMatch[1], "max-w-[280px]"),
    `Login.tsx language picker must allow "max-w-[280px]", got: ${segmentedMatch[1]}`,
  );
});

test("Guides.tsx keeps GuestBrand unshrunk and avoids fixed h-5 metadata tags", () => {
  const src = readSrc("pages/Guides.tsx");

  const guestBrandMatch = src.match(/function GuestBrand\(\)\s*\{[\s\S]*?<Link[\s\S]*?className="([^"]+)"/);
  assert.ok(guestBrandMatch, "Could not locate GuestBrand Link in Guides.tsx");
  assert.ok(
    hasClass(guestBrandMatch[1], "shrink-0"),
    `GuestBrand Link must include "shrink-0", got: ${guestBrandMatch[1]}`,
  );

  const devicesTag = src.match(/<span className="([^"]+)">\s*\{t\("guides\.devicesCount"/);
  assert.ok(devicesTag, "Could not locate guides.devicesCount tag in Guides.tsx");
  assert.ok(
    !hasClass(devicesTag[1], "h-5"),
    `guides.devicesCount tag must not use fixed "h-5", got: ${devicesTag[1]}`,
  );

  const stepsTag = src.match(/<span className="([^"]+)">\s*\{t\("guides\.stepsCount"/);
  assert.ok(stepsTag, "Could not locate guides.stepsCount tag in Guides.tsx");
  assert.ok(
    !hasClass(stepsTag[1], "h-5"),
    `guides.stepsCount tag must not use fixed "h-5", got: ${stepsTag[1]}`,
  );
});

test("Account.tsx identity card wraps long usernames and role tag avoids fixed h-5 for Dynamic Type", () => {
  const src = readSrc("pages/Account.tsx");

  const usernameMatch = src.match(/<p className="([^"]+)">\s*\{user\?\.username\}\s*<\/p>/);
  assert.ok(usernameMatch, "Could not locate username paragraph in Account.tsx");
  assert.ok(
    hasClass(usernameMatch[1], "min-w-0"),
    `Account username must include "min-w-0", got: ${usernameMatch[1]}`,
  );
  assert.ok(
    hasClass(usernameMatch[1], "max-w-full"),
    `Account username must include "max-w-full", got: ${usernameMatch[1]}`,
  );
  assert.ok(
    hasClass(usernameMatch[1], "[overflow-wrap:anywhere]"),
    `Account username must include "[overflow-wrap:anywhere]", got: ${usernameMatch[1]}`,
  );

  const roleTagMatch = src.match(/<span className=\{`([^`]+)`\}>\s*\{isAdmin \? t\("account\.owner"\)/);
  assert.ok(roleTagMatch, "Could not locate role tag in Account.tsx");
  const classes = roleTagMatch[1].replace(/\$\{[^}]+\}/g, "");
  assert.ok(hasClass(classes, "tag"), `Account role tag must use ".tag", got: ${classes}`);
  assert.ok(!hasClass(classes, "h-5"), `Account role tag must not use fixed "h-5", got: ${classes}`);
});

test("StreamsTab.tsx integration tags use min-h-7 instead of fixed h-7", () => {
  const src = readSrc("pages/admin/StreamsTab.tsx");
  const tagMatch = src.match(/title=\{`\$\{displayName\} — \$\{statusText\}`\}\s*className=\{`([^`]+)`\}/);
  assert.ok(tagMatch, "Could not locate integration status tag in StreamsTab.tsx");
  const classes = tagMatch[1].replace(/\$\{[^}]+\}/g, "");
  assert.ok(hasClass(classes, "min-h-7"), `StreamsTab integration tag must use "min-h-7", got: ${classes}`);
  assert.ok(!hasClass(classes, "h-7"), `StreamsTab integration tag must not use fixed "h-7", got: ${classes}`);
});

test("Chat.tsx landing headline wraps and quick-ask chips prevent narrow overflow", () => {
  const src = readSrc("pages/Chat.tsx");

  const headlineMatch = src.match(/<h2 className="([^"]+)">\s*\{t\("home\.question"\)\}/);
  assert.ok(headlineMatch, "Could not locate Chat.tsx landing headline");
  assert.ok(
    hasClass(headlineMatch[1], "break-words"),
    `Chat.tsx landing headline must include "break-words", got: ${headlineMatch[1]}`,
  );

  const chipsContainerMatch = src.match(
    /\{\(!offline \|\| isSmUp\) && \(\s*<div\s+data-no-tab-swipe=""\s+className="([^"]+)"\s*>\s*\{quickAsks\.map/,
  );
  assert.ok(chipsContainerMatch, "Could not locate Chat.tsx quick-ask chips container");
  assert.ok(
    hasClass(chipsContainerMatch[1], "chat-landing-chips"),
    `Chat.tsx quick-ask chips container must include "chat-landing-chips", got: ${chipsContainerMatch[1]}`,
  );

  const chipButtonMatch = src.match(/\{quickAsks\.map[\s\S]*?className=\{`([^`]+)`\}/);
  assert.ok(chipButtonMatch, "Could not locate Chat.tsx quick-ask chip button");
  const chipClasses = chipButtonMatch[1].replace(/\$\{[^}]+\}/g, "");
  assert.ok(
    hasClass(chipClasses, "max-w-full"),
    `Chat.tsx quick-ask chip button must include "max-w-full", got: ${chipClasses}`,
  );
});

test("InteractiveGuideViewer.tsx footer action buttons include min-w-0", () => {
  const src = readSrc("pages/guides/InteractiveGuideViewer.tsx");

  const nextMatch = src.match(/onClick=\{\(\) => goToStep\(safeStepIndex \+ 1\)\}\s*className="([^"]+)"/);
  assert.ok(nextMatch, "Could not locate Next button in InteractiveGuideViewer.tsx");
  assert.ok(
    hasClass(nextMatch[1], "min-w-0"),
    `Next button must include "min-w-0", got: ${nextMatch[1]}`,
  );

  const finishMatch = src.match(/setShowCelebration\(true\);[\s\S]*?className="([^"]+)"/);
  assert.ok(finishMatch, "Could not locate Finish button in InteractiveGuideViewer.tsx");
  assert.ok(
    hasClass(finishMatch[1], "min-w-0"),
    `Finish button must include "min-w-0", got: ${finishMatch[1]}`,
  );
});

test("DiscoverSearchSection.tsx action button allows wrapping on narrow screens", () => {
  const src = readSrc("pages/requests/DiscoverSearchSection.tsx");
  const btnMatch = src.match(/onRequest\(candidate\);[\s\S]*?className=\{\[([\s\S]*?)\]\.join\(" "\)\}/);
  assert.ok(btnMatch, "Could not locate action button in DiscoverSearchSection.tsx");
  assert.ok(
    !btnMatch[1].includes("whitespace-nowrap"),
    `DiscoverSearchSection action button must not force "whitespace-nowrap", got: ${btnMatch[1]}`,
  );
  assert.ok(
    btnMatch[1].includes("max-w-full"),
    `DiscoverSearchSection action button must include "max-w-full", got: ${btnMatch[1]}`,
  );
});

test("Requests.tsx load-older buttons clamp min-width to 100%", () => {
  const src = readSrc("pages/Requests.tsx");
  assert.ok(
    !src.includes("min-w-[200px]"),
    "Requests.tsx must not use unclamped min-w-[200px] on load-older buttons",
  );
  assert.ok(
    src.includes("min-w-[min(200px,100%)]"),
    "Requests.tsx load-older buttons should use min-w-[min(200px,100%)]",
  );
});

test("SubtitleLibraryPicker.tsx wraps row text and status badges on narrow screens", () => {
  const src = readSrc("pages/subtitles/SubtitleLibraryPicker.tsx");
  const wraps = src.match(/flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1\.5 sm:flex-nowrap/g) ?? [];
  assert.ok(
    wraps.length >= 2,
    `SubtitleLibraryPicker.tsx SeasonRow and EpisodeRow must wrap text and badge on narrow screens (found ${wraps.length})`,
  );
});
