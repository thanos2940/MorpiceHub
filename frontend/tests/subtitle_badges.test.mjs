import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FRONTEND_ROOT = path.resolve(__dirname, "..");

if (!globalThis.document) {
  globalThis.document = { documentElement: { lang: "en" } };
}
if (!globalThis.window) {
  globalThis.window = {
    location: { pathname: "/", origin: "http://localhost" },
    addEventListener() {},
    removeEventListener() {},
  };
}

const server = await createServer({
  server: { middlewareMode: true },
  appType: "custom",
  logLevel: "silent",
});

const i18nMod = await server.ssrLoadModule("./src/i18n.ts");
const badgesMod = await server.ssrLoadModule("./src/pages/subtitles/subtitleBadges.tsx");
const i18n = i18nMod.default;
const {
  DONE_TONE,
  WORKING_TONE,
  WAITING_TONE,
  BAD_TONE,
  QUIET_TONE,
  TONE,
  episodeLabel,
  redoable,
  StateBadge,
} = badgesMod;

test.after(() => server.close());

test("episodeLabel zero-pads season and episode numbers and returns null when either is missing", () => {
  assert.equal(episodeLabel({ season: 1, episode: 2 }), "S01E02");
  assert.equal(episodeLabel({ season: 0, episode: 1 }), "S00E01");
  assert.equal(episodeLabel({ season: 12, episode: 34 }), "S12E34");
  assert.equal(episodeLabel({ season: 3, episode: 105 }), "S03E105");
  assert.equal(episodeLabel({ season: null, episode: 1 }), null);
  assert.equal(episodeLabel({ season: 1, episode: null }), null);
  assert.equal(episodeLabel({ season: null, episode: null }), null);
});

test("redoable returns true only for available episodes that are not marked non-retranslatable", () => {
  assert.equal(redoable({ state: "available", retranslatable: true }), true);
  assert.equal(redoable({ state: "available" }), true);
  assert.equal(redoable({ state: "available", retranslatable: false }), false);
  assert.equal(redoable({ state: "requestable", retranslatable: true }), false);
  assert.equal(redoable({ state: "in_progress" }), false);
  assert.equal(redoable({ state: "unavailable", retranslatable: true }), false);
  assert.equal(redoable({ state: "not_downloaded" }), false);
});

test("TONE maps all known subtitle states and StateBadge falls back to QUIET_TONE for unknown states", async () => {
  assert.equal(DONE_TONE, "tag-green");
  assert.equal(WORKING_TONE, "tag-orange");
  assert.equal(WAITING_TONE, "tag-amber");
  assert.equal(BAD_TONE, "tag-red");
  assert.equal(QUIET_TONE, "tag-gray");

  assert.deepEqual(TONE, {
    available: DONE_TONE,
    completed: DONE_TONE,
    complete: DONE_TONE,
    requestable: WAITING_TONE,
    in_progress: WORKING_TONE,
    queued: WORKING_TONE,
    extracting: WORKING_TONE,
    translating: WORKING_TONE,
    paused: WAITING_TONE,
    partial: WAITING_TONE,
    unavailable: BAD_TONE,
    failed: BAD_TONE,
    errored: BAD_TONE,
    cancelled: QUIET_TONE,
    not_downloaded: QUIET_TONE,
  });

  await i18n.changeLanguage("en");

  // Unknown state falls back to QUIET_TONE and raw state label without a live dot
  const unknownMarkup = renderToStaticMarkup(
    React.createElement(StateBadge, { state: "mystery_state" }),
  );
  assert.equal(unknownMarkup, `<span class="tag ${QUIET_TONE}">mystery_state</span>`);

  // Live states render the dot-live indicator
  for (const liveState of ["translating", "extracting", "in_progress"]) {
    const liveMarkup = renderToStaticMarkup(
      React.createElement(StateBadge, { state: liveState }),
    );
    assert.match(liveMarkup, new RegExp(`class="tag ${WORKING_TONE}"`));
    assert.match(liveMarkup, /class="dot-live h-1\.5 w-1\.5 rounded-full bg-current"/);
    assert.match(liveMarkup, new RegExp(i18n.t(`subtitles.state.${liveState}`)));
  }

  // Non-live known status with group="status" omits the live dot and resolves status i18n key
  const statusMarkup = renderToStaticMarkup(
    React.createElement(StateBadge, { state: "completed", group: "status" }),
  );
  assert.equal(
    statusMarkup,
    `<span class="tag ${DONE_TONE}">${i18n.t("subtitles.status.completed")}</span>`,
  );
});

test("Subtitles.tsx and SubtitleLibraryPicker.tsx share subtitleBadges without local duplicates or parent coupling", () => {
  const subtitlesSrc = fs.readFileSync(
    path.join(FRONTEND_ROOT, "src/pages/Subtitles.tsx"),
    "utf8",
  );
  const pickerSrc = fs.readFileSync(
    path.join(FRONTEND_ROOT, "src/pages/subtitles/SubtitleLibraryPicker.tsx"),
    "utf8",
  );

  assert.match(subtitlesSrc, /from "\.\/subtitles\/subtitleBadges"/);
  assert.match(pickerSrc, /from "\.\/subtitleBadges"/);
  assert.doesNotMatch(pickerSrc, /from "\.\.\/Subtitles"/);

  for (const [name, src] of [
    ["Subtitles.tsx", subtitlesSrc],
    ["SubtitleLibraryPicker.tsx", pickerSrc],
  ]) {
    assert.doesNotMatch(src, /\bconst DONE_TONE\b/, `${name} must not redefine DONE_TONE`);
    assert.doesNotMatch(src, /\bconst TONE\s*:/, `${name} must not redefine TONE`);
    assert.doesNotMatch(src, /\bfunction episodeLabel\b/, `${name} must not redefine episodeLabel`);
    assert.doesNotMatch(src, /\bfunction redoable\b/, `${name} must not redefine redoable`);
    assert.doesNotMatch(src, /\bfunction StateBadge\b/, `${name} must not redefine StateBadge`);
  }
});
