import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createServer } from "vite";

const testsDir = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(testsDir, "..");

const server = await createServer({
  root: frontendRoot,
  server: { middlewareMode: true },
  appType: "custom",
  logLevel: "silent",
});

const i18nMod = await server.ssrLoadModule("./src/i18n.ts");
const i18n = i18nMod.default;
const {
  formatDaysLeft,
  formatDegradedSourceName,
  localizeDownloadState,
  localizeStreamTitle,
  localizeTrackLabel,
} = await server.ssrLoadModule("./src/utils/statusMappers.ts");

test.after(() => server.close());

test("guides Assistant CTA and rescue confirmation keys exist in both EN and EL", async () => {
  const tEn = i18n.getFixedT("en");
  const tEl = i18n.getFixedT("el");

  assert.equal(tEn("guides.assistantCtaTitle"), "Still need help?");
  assert.equal(
    tEn("guides.assistantCtaSub"),
    "Ask the AI Assistant about playback, subtitles, or requests.",
  );
  assert.equal(tEl("guides.assistantCtaTitle"), "Χρειάζεσαι ακόμη βοήθεια;");
  assert.equal(
    tEl("guides.assistantCtaSub"),
    "Ρώτα τον AI Βοηθό για αναπαραγωγή, υπότιτλους ή αιτήματα.",
  );

  // Rescue leaving-soon keys are fully localized with no Greek leakage in English.
  assert.equal(tEn("chat.confirm.rescueTitle"), "Keep this title on the server?");
  assert.equal(
    tEn("chat.confirm.rescueBlurb"),
    "It will be excluded from automatic cleanup and stay on Plex.",
  );
  assert.equal(tEn("chat.confirm.rescueConfirm"), "Yes, keep it");
  assert.equal(tEl("chat.confirm.rescueTitle"), "Να σωθεί από διαγραφή;");
  assert.equal(tEl("chat.confirm.rescueConfirm"), "Ναι, σώσε το");
});

test("chat.confirm.downloadBlurbNew uses plain language without Radarr or Sonarr jargon in EN and EL", () => {
  const tEn = i18n.getFixedT("en");
  const tEl = i18n.getFixedT("el");

  const enBlurb = tEn("chat.confirm.downloadBlurbNew");
  const elBlurb = tEl("chat.confirm.downloadBlurbNew");

  assert.ok(enBlurb.trim().length > 0, "EN downloadBlurbNew must be non-empty");
  assert.ok(elBlurb.trim().length > 0, "EL downloadBlurbNew must be non-empty");
  assert.doesNotMatch(enBlurb, /radarr|sonarr/i, "EN downloadBlurbNew must not mention Radarr or Sonarr");
  assert.doesNotMatch(elBlurb, /radarr|sonarr/i, "EL downloadBlurbNew must not mention Radarr or Sonarr");
  assert.equal(enBlurb, "The server adds this title and starts searching for it now.");
  assert.equal(elBlurb, "Ο server προσθέτει αυτόν τον τίτλο και ξεκινά την αναζήτηση τώρα.");
});

test("formatDaysLeft uses existing localized requests.daysLeft* keys in EN and EL", () => {
  const tEn = i18n.getFixedT("en");
  const tEl = i18n.getFixedT("el");

  assert.equal(formatDaysLeft(0, tEn), "Leaves today");
  assert.equal(formatDaysLeft(-1, tEn), "Leaves today");
  assert.equal(formatDaysLeft(1, tEn), "1 day left");
  assert.equal(formatDaysLeft(5, tEn), "5 days left");

  assert.equal(formatDaysLeft(0, tEl), "Φεύγει σήμερα");
  assert.equal(formatDaysLeft(1, tEl), "Μένει 1 μέρα");
  assert.equal(formatDaysLeft(5, tEl), "Μένουν 5 μέρες");
});

test("admin.ops.timingOffset formats signed offsets with a single ms unit", () => {
  const tEn = i18n.getFixedT("en");
  const tEl = i18n.getFixedT("el");

  const formatOffset = (offsetMs) => (offsetMs > 0 ? `+${offsetMs}` : `${offsetMs}`);

  assert.equal(tEn("admin.ops.timingOffset", { offset: formatOffset(500) }), "Offset: +500 ms");
  assert.equal(tEn("admin.ops.timingOffset", { offset: formatOffset(-250) }), "Offset: -250 ms");
  assert.equal(tEn("admin.ops.timingOffset", { offset: formatOffset(0) }), "Offset: 0 ms");

  assert.equal(
    tEl("admin.ops.timingOffset", { offset: formatOffset(500) }),
    "Μετατόπιση: +500 ms",
  );
  assert.equal(
    tEl("admin.ops.timingOffset", { offset: formatOffset(-250) }),
    "Μετατόπιση: -250 ms",
  );
});

test("localizeDownloadState maps known and unknown states to plain language in EN and EL", () => {
  const tEn = i18n.getFixedT("en");
  const tEl = i18n.getFixedT("el");

  assert.equal(localizeDownloadState("downloading", tEn), "Downloading");
  assert.equal(localizeDownloadState("importing", tEn), "Importing");
  assert.equal(localizeDownloadState("importPending", tEn), "Importing");
  assert.equal(localizeDownloadState("stalled", tEn), "Stalled");
  assert.equal(localizeDownloadState("paused", tEn), "Paused");
  assert.equal(localizeDownloadState("delay", tEn), "Queued");
  assert.equal(localizeDownloadState("checking", tEn), "Checking");
  assert.equal(localizeDownloadState("moving", tEn), "Moving");
  assert.equal(localizeDownloadState("warning", tEn), "Error");
  assert.equal(localizeDownloadState("weird_backend_enum", tEn), "In progress");
  assert.equal(localizeDownloadState(null, tEn), "In progress");

  assert.equal(localizeDownloadState("downloading", tEl), "Λήψη");
  assert.equal(localizeDownloadState("importing", tEl), "Εισαγωγή");
  assert.equal(localizeDownloadState("importPending", tEl), "Εισαγωγή");
  assert.equal(localizeDownloadState("stalled", tEl), "Στάσιμη");
  assert.equal(localizeDownloadState("paused", tEl), "Σε παύση");
  assert.equal(localizeDownloadState("queued", tEl), "Στην ουρά");
  assert.equal(localizeDownloadState("checking", tEl), "Έλεγχος");
  assert.equal(localizeDownloadState("moving", tEl), "Μετακίνηση");
  assert.equal(localizeDownloadState("weird_backend_enum", tEl), "Σε εξέλιξη");
});

test("localizeTrackLabel and localizeStreamTitle fall back to localized labels", () => {
  const tEn = i18n.getFixedT("en");
  const tEl = i18n.getFixedT("el");

  assert.equal(localizeTrackLabel({ language: "Greek", title: "AC3" }, "audio", tEn), "Greek");
  assert.equal(localizeTrackLabel({ language: "", title: "Surround" }, "audio", tEn), "Surround");
  assert.equal(localizeTrackLabel({}, "audio", tEn), "Audio");
  assert.equal(localizeTrackLabel({}, "subtitle", tEn), "Subtitles");
  assert.equal(localizeTrackLabel({}, "audio", tEl), "Ήχος");
  assert.equal(localizeTrackLabel({}, "subtitle", tEl), "Υπότιτλοι");

  assert.equal(localizeStreamTitle("Dune: Part Two", tEn), "Dune: Part Two");
  assert.equal(localizeStreamTitle("", tEn), "Plex stream");
  assert.equal(localizeStreamTitle(undefined, tEl), "Ροή Plex");
});

test("formatDegradedSourceName localizes composite keys, preserves brand casing, and humanizes unknown snake_case keys", () => {
  const tEn = i18n.getFixedT("en");
  const tEl = i18n.getFixedT("el");

  // Composite subsystem keys in EN and EL
  assert.equal(formatDegradedSourceName("arr_health", tEn), "Arr health");
  assert.equal(formatDegradedSourceName("downloads", tEn), "Downloads");
  assert.equal(formatDegradedSourceName("integrations", tEn), "Integrations");

  assert.equal(formatDegradedSourceName("arr_health", tEl), "Υγεία Radarr / Sonarr");
  assert.equal(formatDegradedSourceName("downloads", tEl), "Λήψεις");
  assert.equal(formatDegradedSourceName("integrations", tEl), "Συνδέσεις");

  // Canonical integration brand names in both locales
  assert.equal(formatDegradedSourceName("qbittorrent", tEn), "qBittorrent");
  assert.equal(formatDegradedSourceName("qbittorrent", tEl), "qBittorrent");
  assert.equal(formatDegradedSourceName("omnisub", tEn), "OmniSub");
  assert.equal(formatDegradedSourceName("omnisub", tEl), "OmniSub");

  // Mixed-case and whitespace normalization
  assert.equal(formatDegradedSourceName("QBITTORRENT", tEn), "qBittorrent");
  assert.equal(formatDegradedSourceName("  Arr_Health  ", tEn), "Arr health");
  assert.equal(formatDegradedSourceName("Arr_Health", tEl), "Υγεία Radarr / Sonarr");

  // Unknown snake_case keys convert underscores to spaces
  assert.equal(formatDegradedSourceName("custom_worker", tEn), "Custom worker");
  assert.equal(formatDegradedSourceName("custom_worker", tEl), "Custom worker");
  assert.equal(formatDegradedSourceName("media__sync_job", tEn), "Media sync job");

  // Empty, whitespace-only, or underscore-only keys return safely
  assert.equal(formatDegradedSourceName("", tEn), "");
  assert.equal(formatDegradedSourceName("   ", tEl), "");
  assert.equal(formatDegradedSourceName("___", tEn), "");
});

test("requests.errors includes localized maintenance and circuit-breaker copy in EN and EL", () => {
  const tEn = i18n.getFixedT("en");
  const tEl = i18n.getFixedT("el");

  assert.equal(
    tEn("requests.errors.service_in_maintenance", { defaultValue: "FALLBACK" }),
    "This service is currently in maintenance mode. Please try again later.",
  );
  assert.equal(
    tEn("requests.errors.service_temporarily_unavailable", { defaultValue: "FALLBACK" }),
    "This service is temporarily unavailable. Please try again in a moment.",
  );
  assert.equal(
    tEl("requests.errors.service_in_maintenance", { defaultValue: "FALLBACK" }),
    "Η υπηρεσία βρίσκεται σε λειτουργία συντήρησης. Δοκίμασε ξανά αργότερα.",
  );
  assert.equal(
    tEl("requests.errors.service_temporarily_unavailable", { defaultValue: "FALLBACK" }),
    "Η υπηρεσία δεν είναι προσωρινά διαθέσιμη. Δοκίμασε ξανά σε λίγο.",
  );
});

test("PWAInstallPrompt, Login, and Guides contain no inline isEl or lang === 'el' copy ternaries", () => {
  const pwaSrc = fs.readFileSync(path.join(frontendRoot, "src/components/PWAInstallPrompt.tsx"), "utf8");
  const loginSrc = fs.readFileSync(path.join(frontendRoot, "src/pages/Login.tsx"), "utf8");
  const guidesSrc = fs.readFileSync(path.join(frontendRoot, "src/pages/Guides.tsx"), "utf8");

  assert.equal(/\bisEl\b/.test(pwaSrc), false, "PWAInstallPrompt.tsx must not use isEl");
  assert.equal(/lang\s*===\s*["']el["']/.test(pwaSrc), false, "PWAInstallPrompt.tsx must not branch on lang === 'el'");

  // Login.tsx may read i18n.language === "el" to pass value={lang} to Segmented, but not inline copy ternaries.
  assert.equal(/lang\s*===\s*["']el["']\s*\?/.test(loginSrc), false, "Login.tsx must not contain inline lang === 'el' ternaries");

  // Guides.tsx only uses lang === "el" ? "en" : "el" to toggle the locale code in setLocale().
  const guidesTernaries = guidesSrc.match(/lang\s*===\s*["']el["']\s*\?[^\n]+/g) ?? [];
  for (const match of guidesTernaries) {
    assert.match(match, /lang\s*===\s*["']el["']\s*\?\s*["']en["']\s*:\s*["']el["']/);
  }
});
