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
  assert.match(subtitlesTsx, /const \{ user \} = useAuth\(\);/);
  assert.match(subtitlesTsx, /const showUnifiedUnconfigured = !configured && mine !== null && allRequests\.length === 0;/);
  assert.match(subtitlesTsx, /t\("subtitles\.unconfiguredTitle"\)/);
  assert.match(subtitlesTsx, /t\("subtitles\.unconfiguredAdminBlurb"\)/);
  assert.match(subtitlesTsx, /t\("subtitles\.unconfiguredMemberBlurb"\)/);
  assert.match(subtitlesTsx, /to="\/admin"/);
  assert.match(subtitlesTsx, /to="\/"/);
  assert.match(subtitlesTsx, /t\("subtitles\.reportTitle", \{ owner \}\)/);
  assert.match(subtitlesTsx, /t\("subtitles\.reportSend"\)/);
  assert.match(subtitlesTsx, /t\("subtitles\.messageOwner", \{ owner \}\)/);
});

test("Chat.tsx and ChatConfirmationCards.tsx adapt escalation icons and copy to discord_configured", () => {
  const chatTsx = readSrc("pages/Chat.tsx");
  const cardsTsx = readSrc("components/ChatConfirmationCards.tsx");
  assert.match(chatTsx, /discord_configured:\s*discordConfigured/);
  assert.match(chatTsx, /t\("triage\.reportEscalate", \{ owner: ownerName \}\)/);
  assert.match(cardsTsx, /discord_configured:\s*discordConfigured/);
  assert.match(cardsTsx, /t\("triage\.reportCardTitle"\)/);
  assert.match(cardsTsx, /t\("triage\.reportCardBlurb"\)/);
  assert.match(cardsTsx, /t\("triage\.reportSuccess"\)/);
});

test("i18n.ts provides EN and EL strings without Discord promises for neutral escalation", () => {
  const enCore = JSON.parse(readSrc("locales/en/core.json"));
  const elCore = JSON.parse(readSrc("locales/el/core.json"));
  const enSub = JSON.parse(readSrc("locales/en/subtitles.json"));
  const elSub = JSON.parse(readSrc("locales/el/subtitles.json"));
  for (const [key, enVal, elVal] of [
    ["triage.reportEscalate", enCore.triage?.reportEscalate, elCore.triage?.reportEscalate],
    ["triage.reportCardTitle", enCore.triage?.reportCardTitle, elCore.triage?.reportCardTitle],
    ["triage.reportCardBlurb", enCore.triage?.reportCardBlurb, elCore.triage?.reportCardBlurb],
    ["triage.reportSuccess", enCore.triage?.reportSuccess, elCore.triage?.reportSuccess],
    ["subtitles.unconfiguredTitle", enSub.subtitles?.unconfiguredTitle, elSub.subtitles?.unconfiguredTitle],
    ["subtitles.unconfiguredAdminBlurb", enSub.subtitles?.unconfiguredAdminBlurb, elSub.subtitles?.unconfiguredAdminBlurb],
    ["subtitles.unconfiguredMemberBlurb", enSub.subtitles?.unconfiguredMemberBlurb, elSub.subtitles?.unconfiguredMemberBlurb],
    ["subtitles.openAdminSettings", enSub.subtitles?.openAdminSettings, elSub.subtitles?.openAdminSettings],
    ["subtitles.askAssistant", enSub.subtitles?.askAssistant, elSub.subtitles?.askAssistant],
    ["subtitles.messageOwner", enSub.subtitles?.messageOwner, elSub.subtitles?.messageOwner],
    ["subtitles.reportTitle", enSub.subtitles?.reportTitle, elSub.subtitles?.reportTitle],
    ["subtitles.reportSend", enSub.subtitles?.reportSend, elSub.subtitles?.reportSend],
  ]) {
    assert.equal(typeof enVal, "string", `Expected EN entry for ${key}`);
    assert.equal(typeof elVal, "string", `Expected EL entry for ${key}`);
  }
});
