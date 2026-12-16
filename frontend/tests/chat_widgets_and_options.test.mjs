import assert from "node:assert/strict";
import test from "node:test";

import { createServer } from "vite";

// Load the TS sources through Vite so plain `node --test` can run this file.
const server = await createServer({
  server: { middlewareMode: true },
  appType: "custom",
  logLevel: "silent",
});
const { isGreekSubtitleTrack, parseOptions, stripDiacritics } = await server.ssrLoadModule(
  "./src/utils/media.ts",
);
const { classifyOptionIntent, isOtherOption, matchesOwnerOption, resolveEscalationPrompt } =
  await server.ssrLoadModule("./src/utils/chatOptions.ts");
test.after(() => server.close());

test("stripDiacritics removes Greek tonos and preserves base letters", () => {
  assert.equal(stripDiacritics("Επιλογές"), "Επιλογες");
  assert.equal(stripDiacritics("Λύθηκε, ευχαριστώ!"), "Λυθηκε, ευχαριστω!");
  assert.equal(stripDiacritics("Δεν δούλεψε"), "Δεν δουλεψε");
});

test("parseOptions strips accented and unaccented Greek option blocks cleanly", () => {
  const unaccentedPlural = parseOptions("Δοκίμασε ξανά. [Επιλογες: Λυθηκε | Δεν δουλεψε]");
  assert.equal(unaccentedPlural.cleanContent, "Δοκίμασε ξανά.");
  assert.deepEqual(unaccentedPlural.options, ["Λυθηκε", "Δεν δουλεψε"]);

  const unaccentedSingular = parseOptions("Έτοιμο. [Επιλογη: Συνέχεια]");
  assert.equal(unaccentedSingular.cleanContent, "Έτοιμο.");
  assert.deepEqual(unaccentedSingular.options, ["Συνέχεια"]);

  const accented = parseOptions("ΟΚ. [Επιλογές: Ναι | Όχι]");
  assert.equal(accented.cleanContent, "ΟΚ.");
  assert.deepEqual(accented.options, ["Ναι", "Όχι"]);

  const partialStreaming = parseOptions("Περίμενε λίγο. [Επιλογες: Ενημέρωσε");
  assert.equal(partialStreaming.cleanContent, "Περίμενε λίγο.");
  assert.deepEqual(partialStreaming.options, []);

  const unrelatedBrackets = parseOptions("Δες [Info: 1080p] εδώ. [Options: Retry | Other]");
  assert.equal(unrelatedBrackets.cleanContent, "Δες [Info: 1080p] εδώ.");
  assert.deepEqual(unrelatedBrackets.options, ["Retry", "Other"]);
});

test("classifyOptionIntent handles unaccented Greek, English contractions, and combined labels", () => {
  // Unaccented Greek
  assert.equal(classifyOptionIntent("Λυθηκε", "Θάνος"), "solved");
  assert.equal(classifyOptionIntent("Ευχαριστω", "Θάνος"), "solved");
  assert.equal(classifyOptionIntent("Δεν δουλεψε", "Θάνος"), "failed");
  assert.equal(classifyOptionIntent("Αλλο", "Θάνος"), "other");
  assert.equal(classifyOptionIntent("Επικοινωνια με ιδιοκτητη", "Θάνος"), "escalate");
  assert.equal(classifyOptionIntent("Ενημερωσε τον Θανο", "Θάνος"), "escalate");

  // English contractions (straight & curly apostrophe)
  assert.equal(classifyOptionIntent("Didn't work", "Thanos"), "failed");
  assert.equal(classifyOptionIntent("Didn’t work", "Thanos"), "failed");
  assert.equal(classifyOptionIntent("Did not work", "Thanos"), "failed");

  // Combined label resolves to single mutually exclusive intent (escalate)
  assert.equal(classifyOptionIntent("Didn't work, contact owner", "Thanos"), "escalate");

  // Explicit intent overrides heuristics
  assert.equal(
    classifyOptionIntent({ label: "Didn't work", intent: "escalate", prompt: "Escalate now" }, "Thanos"),
    "escalate",
  );
  assert.equal(
    classifyOptionIntent({ label: "Something else", intent: "prompt" }, "Thanos"),
    "prompt",
  );

  // Helpers
  assert.equal(isOtherOption("Αλλο"), true);
  assert.equal(matchesOwnerOption("Ρωτα τον ιδιοκτητη", "Θάνος"), true);
});

test("resolveEscalationPrompt prefers option.prompt over lastUserContent and label", () => {
  assert.equal(
    resolveEscalationPrompt(
      {
        label: "Notify Thanos",
        prompt: "Notify Thanos about a playback issue with Dune.",
        intent: "escalate",
      },
      "why is it buffering?",
    ),
    "Notify Thanos about a playback issue with Dune.",
  );

  assert.equal(
    resolveEscalationPrompt(
      { label: "Notify Thanos", intent: "escalate" },
      "why is it buffering?",
    ),
    "why is it buffering?",
  );

  assert.equal(resolveEscalationPrompt("Contact owner", undefined), "Contact owner");
});

test("isGreekSubtitleTrack detects el, ell, gre codes and Greek language names accurately", () => {
  assert.equal(isGreekSubtitleTrack({ language: null, language_code: "ell" }), true);
  assert.equal(isGreekSubtitleTrack({ language: null, language_code: "el" }), true);
  assert.equal(isGreekSubtitleTrack({ language: null, language_code: "gre" }), true);
  assert.equal(isGreekSubtitleTrack({ language: null, language_code: " EL " }), true);
  assert.equal(isGreekSubtitleTrack({ language: "Greek", language_code: null }), true);
  assert.equal(isGreekSubtitleTrack({ language: "Ελληνικά", language_code: null }), true);
  assert.equal(isGreekSubtitleTrack({ language: "Ελληνικα", language_code: null }), true);

  // Non-Greek tracks must not false-positive
  assert.equal(isGreekSubtitleTrack({ language: "English", language_code: "eng" }), false);
  assert.equal(isGreekSubtitleTrack({ language: "Belarusian", language_code: "bel" }), false);
  assert.equal(isGreekSubtitleTrack({ language: null, language_code: null }), false);
});
