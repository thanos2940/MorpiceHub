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

test("StatusBannerSlot mounts in-flow above <main> in Layout and above boot/signed-out shells in App", () => {
  const layoutSrc = readSrc("components/Layout.tsx");
  const appSrc = readSrc("App.tsx");
  const slotSrc = readSrc("components/StatusBannerSlot.tsx");

  // Shared slot renders both banners and is in-flow (no fixed positioning)
  assert.match(slotSrc, /<SessionExpiredBanner\s*\/>/);
  assert.match(slotSrc, /<OfflineBanner\s*\/>/);
  assert.doesNotMatch(slotSrc, /\bfixed\b/);
  assert.match(slotSrc, /pt-\[calc\(var\(--safe-top\)\+12px\)\]/);

  // Layout mounts StatusBannerSlot above <main> with data-status-banner coordination
  assert.match(layoutSrc, /data-status-banner=\{hasStatusBanner \? "active" : undefined\}/);
  assert.match(layoutSrc, /<StatusBannerSlot\s*\/>\s*<main\b/);

  // App mounts StatusBannerSlot in both boot and signed-out shells
  const appSlotMatches = appSrc.match(/<StatusBannerSlot\s*\/>/g) ?? [];
  assert.equal(appSlotMatches.length, 2, "App.tsx must mount StatusBannerSlot in boot and signed-out shells");
  assert.doesNotMatch(appSrc, /<OfflineBanner\s*\/>/);
  assert.doesNotMatch(appSrc, /<SessionExpiredBanner\s*\/>/);
});

test("safe-top coordination omits duplicate NavBar padding when a status banner is active", () => {
  const indexCss = readSrc("index.css");
  const navBarSrc = readSrc("components/NavBar.tsx");

  assert.match(indexCss, /--nav-safe-top:\s*var\(--safe-top\);/);
  assert.match(indexCss, /\[data-status-banner="active"\]\s*\{\s*--nav-safe-top:\s*0px;\s*\}/);
  assert.match(indexCss, /\.pt-nav-safe\s*\{\s*padding-top:\s*var\(--nav-safe-top,\s*var\(--safe-top\)\);\s*\}/);
  assert.match(navBarSrc, /className="nav-bar group\/nav sticky top-0 z-30 shrink-0 pt-nav-safe"/);
});

test("SessionExpiredBanner and OfflineBanner use wrapped frosted-glass cards with >=44px hit targets", () => {
  const slotSrc = readSrc("components/StatusBannerSlot.tsx");
  const sessionSrc = readSrc("components/SessionExpiredBanner.tsx");
  const offlineSrc = readSrc("components/OfflineBanner.tsx");

  // Shared card uses rounded-card, glass, break-words, animate-banner-in, and never truncates
  assert.match(slotSrc, /\bglass\b/);
  assert.match(slotSrc, /\brounded-card\b/);
  assert.match(slotSrc, /\bbreak-words\b/);
  assert.match(slotSrc, /\banimate-banner-in\b/);
  assert.doesNotMatch(slotSrc, /\btruncate\b/);

  // Neither banner floats with fixed/top+68px or truncates copy
  for (const [name, src] of [
    ["SessionExpiredBanner", sessionSrc],
    ["OfflineBanner", offlineSrc],
  ]) {
    assert.match(src, /<StatusBannerCard\b/, `${name} must render via StatusBannerCard`);
    assert.doesNotMatch(src, /\bfixed\b/, `${name} must not use position: fixed`);
    assert.doesNotMatch(src, /top-\[calc\(var\(--safe-top\)\+68px\)\]/, `${name} must not anchor at top+68px`);
    assert.doesNotMatch(src, /\btruncate\b/, `${name} must not truncate banner text`);
    assert.match(src, /\bhit-44\b/, `${name} controls must apply .hit-44`);
    assert.match(src, /\bmin-h-\[44px\]/, `${name} controls must apply min-h-[44px]`);
    assert.match(src, /focus-visible:ring-2\s+focus-visible:ring-focus-ring/, `${name} controls must have focus rings`);
  }

  // StatusBannerCard omits live-region attributes so announcements route through the root LiveAnnouncer
  assert.doesNotMatch(slotSrc, /role=|aria-live=|ariaLive/);

  // SessionExpiredBanner preserves all 5 phases (via usePlexSignIn), root LiveAnnouncer calls, and both action controls
  const plexSignInSrc = readSrc("hooks/usePlexSignIn.ts");
  assert.match(sessionSrc, /useLiveAnnouncer/);
  assert.match(sessionSrc, /announce\(message,\s*!offline && phase === "waiting" \? "polite" : "assertive"\)/);
  assert.doesNotMatch(sessionSrc, /role="alert"|ariaLive=/);
  assert.match(sessionSrc, /usePlexSignIn\(/);
  assert.match(plexSignInSrc, /"idle"\s*\|\s*"waiting"\s*\|\s*"denied"\s*\|\s*"failed"\s*\|\s*"unavailable"/);
  assert.match(sessionSrc, /<a[\s\S]*?href=\{authUrl\}[\s\S]*?className=\{actionClass\}/);
  assert.match(sessionSrc, /<button[\s\S]*?onClick=\{\(\) => void signIn\(\)\}[\s\S]*?className=\{actionClass\}/);

  // OfflineBanner preserves root LiveAnnouncer polite call and sessionExpired suppression
  assert.match(offlineSrc, /useLiveAnnouncer/);
  assert.match(offlineSrc, /announce\(message,\s*"polite"\)/);
  assert.doesNotMatch(offlineSrc, /role="status"|ariaLive=/);
  assert.match(offlineSrc, /if\s*\(!offline\s*\|\|\s*\(user\s*&&\s*sessionExpired\)\)\s*return null;/);
});

test("OfflineBanner renders as a compact flex-wrap row on mobile while SessionExpiredBanner remains stacked", () => {
  const slotSrc = readSrc("components/StatusBannerSlot.tsx");
  const sessionSrc = readSrc("components/SessionExpiredBanner.tsx");
  const offlineSrc = readSrc("components/OfflineBanner.tsx");

  assert.match(slotSrc, /compact = false/);
  assert.match(slotSrc, /flex-wrap items-center justify-between gap-x-3 gap-y-2/);
  assert.match(slotSrc, /flex-col gap-3\.5/);
  assert.match(offlineSrc, /<StatusBannerCard\s+compact\b/);
  assert.match(offlineSrc, /\bmin-h-\[44px\] min-w-\[44px\] w-auto shrink-0\b/);
  assert.doesNotMatch(sessionSrc, /<StatusBannerCard\s+compact\b/);
});
