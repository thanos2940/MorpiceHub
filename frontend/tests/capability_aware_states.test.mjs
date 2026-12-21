import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const SRC_DIR = path.resolve(import.meta.dirname, "../src");

function readSrc(relPath) {
  return fs.readFileSync(path.join(SRC_DIR, relPath), "utf8");
}

test("AppConfig and DEFAULTS expose discord_configured boolean defaulting to false", () => {
  const apiTs = readSrc("api.ts");
  const appConfigTs = readSrc("appConfig.ts");
  assert.match(apiTs, /interface AppConfig \{[\s\S]*discord_configured:\s*boolean;/);
  assert.match(appConfigTs, /const DEFAULTS:\s*AppConfig\s*=\s*\{[\s\S]*discord_configured:\s*false,/);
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

test("Chat.tsx and ChatConfirmationCards.tsx adapt escalation icons and copy to discord_configured", () => {
  const chatTsx = readSrc("pages/Chat.tsx");
  const cardsTsx = readSrc("components/ChatConfirmationCards.tsx");
  assert.match(chatTsx, /discord_configured:\s*discordConfigured/);
  // No Discord or report button in the chat header: the owner is reached by
  // asking the Assistant, starting from the "Message <owner>" chip.
  assert.doesNotMatch(chatTsx, /<BarButton[\s\S]{0,400}<DiscordIcon/);
  assert.match(chatTsx, /t\("home\.chipMessageOwner", \{ owner: ownerName \}\)/);
  assert.match(chatTsx, /t\("triage\.messageOwnerPrompt", \{ owner: ownerName \}\)/);
  assert.match(cardsTsx, /discord_configured:\s*discordConfigured/);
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
    "reportTitle:",
    "reportSend:",
  ]) {
    const matches = i18nTs.match(new RegExp(key, "g")) ?? [];
    assert.ok(matches.length >= 2 && matches.length % 2 === 0, `Expected paired EN and EL entries for ${key}`);
  }
});
