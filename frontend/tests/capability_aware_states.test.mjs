import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const SRC_DIR = path.resolve(import.meta.dirname, "../src");

function readSrc(relPath) {
  return fs.readFileSync(path.join(SRC_DIR, relPath), "utf8");
}

test("The interface never links to or names Discord", () => {
  const files = fs
    .readdirSync(SRC_DIR, { recursive: true })
    .map(String)
    .filter((f) => /\.(tsx?|css)$/.test(f))
    // Recognises "Discord" in quick replies the assistant wrote before, and
    // maps canonical admin-only integration display names for IntegrationsTab.
    .filter(
      (f) =>
        path.basename(f) !== "chatOptions.ts" &&
        path.basename(f) !== "maintenanceDegraded.ts",
    );
  assert.ok(files.length > 50);
  const naming = files.filter((f) => /discord/i.test(readSrc(f)));
  assert.deepEqual(naming, []);
});

test("Subtitles.tsx unifies unconfigured empty state with role-aware actions and neutral escalation", () => {
  const subtitlesTsx = readSrc("pages/Subtitles.tsx");
  assert.match(subtitlesTsx, /const \{ user(, sessionExpired)? \} = useAuth\(\);/);
  assert.match(subtitlesTsx, /const showUnifiedUnconfigured = !configured && mine !== null && allRequests\.length === 0;/);
  assert.match(subtitlesTsx, /t\("subtitles\.unconfiguredTitle"\)/);
  assert.match(subtitlesTsx, /t\("subtitles\.unconfiguredAdminBlurb"\)/);
  assert.match(subtitlesTsx, /t\("subtitles\.unconfiguredMemberBlurb"\)/);
  assert.match(subtitlesTsx, /to="\/admin\?tab=integrations"/);
  assert.match(subtitlesTsx, /to="\/"/);
  const reportSheetTsx = readSrc("components/ReportIssueSheet.tsx");
  assert.match(reportSheetTsx, /t\("triage\.reportCardTitle", \{ owner: ownerName \}\)/);
  assert.match(reportSheetTsx, /t\("triage\.reportCardBlurb", \{ owner: ownerName \}\)/);
  assert.match(subtitlesTsx, /t\("subtitles\.messageOwner", \{ owner \}\)/);
});

test("Chat.tsx and ChatConfirmationCards.tsx reach the owner with neutral icons and copy", () => {
  const chatTsx = readSrc("pages/Chat.tsx");
  const cardsTsx = readSrc("components/ChatConfirmationCards.tsx");
  // No report button in the chat header: the owner is reached by
  // asking the Assistant, starting from the "Message <owner>" chip.
  assert.doesNotMatch(chatTsx, /<BarButton[\s\S]{0,400}<SendIcon/);
  assert.match(chatTsx, /t\("home\.chipMessageOwner", \{ owner: ownerName \}\)/);
  assert.match(chatTsx, /t\("triage\.messageOwnerPrompt", \{ owner: ownerName \}\)/);
  assert.match(cardsTsx, /t\("triage\.reportCardTitle"\)/);
  assert.match(cardsTsx, /t\("triage\.reportCardBlurb"\)/);
  assert.match(cardsTsx, /t\("triage\.reportSuccess"\)/);
});

test("i18n.ts provides EN and EL strings without Discord promises for neutral escalation", () => {
  const i18nTs = readSrc("i18n.ts");
  for (const key of [
    "reportEscalate:",
    "reportCardTitle:",
    "reportCardBlurb:",
    "reportSuccess:",
    "unconfiguredTitle:",
    "unconfiguredAdminBlurb:",
    "unconfiguredMemberBlurb:",
    "openAdminSettings:",
    "askAssistant:",
    "messageOwner:",
  ]) {
    const matches = i18nTs.match(new RegExp(key, "g")) ?? [];
    assert.ok(matches.length >= 2 && matches.length % 2 === 0, `Expected paired EN and EL entries for ${key}`);
  }
});
