import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendDir = path.resolve(__dirname, "..");

const chatSrc = fs.readFileSync(path.join(frontendDir, "src/pages/Chat.tsx"), "utf8");
const sheetSrc = fs.readFileSync(path.join(frontendDir, "src/components/ReportIssueSheet.tsx"), "utf8");
const cardsSrc = fs.readFileSync(path.join(frontendDir, "src/components/ChatConfirmationCards.tsx"), "utf8");
const apiSrc = fs.readFileSync(path.join(frontendDir, "src/api.ts"), "utf8");
const i18nSrc = fs.readFileSync(path.join(frontendDir, "src/i18n.ts"), "utf8");

test("Chat.tsx header report button opens ReportIssueSheet instead of calling triggerDiscordEscalation", () => {
  assert.match(chatSrc, /const ReportIssueSheet = lazy\(\(\) => import\("\.\.\/components\/ReportIssueSheet"\)\)/);
  assert.match(chatSrc, /onClick=\{openReportSheet\}/);
  assert.doesNotMatch(chatSrc, /onClick=\{\(\) => void triggerDiscordEscalation\(\)\}/);
  assert.match(chatSrc, /<ReportIssueSheet[\s\S]*initialSummary=\{reportInitialSummary\}/);
});

test("ReportIssueSheet uses Sheet, read-only preview, editable textarea, and disables empty submissions", () => {
  assert.match(sheetSrc, /import \{ Sheet \} from "\.\/Sheet"/);
  assert.match(sheetSrc, /api\s*\.\s*escalationPreview\(/);
  assert.match(sheetSrc, /api\.submitEscalation\(trimmedSummary, conversationId\)/);
  assert.match(sheetSrc, /<textarea[\s\S]*value=\{summary\}/);
  assert.match(sheetSrc, /const canSubmit = trimmedSummary\.length > 0 && !submitting;/);
  assert.match(sheetSrc, /disabled=\{!canSubmit\}/);
});

test("api.ts exposes read-only escalationPreview and direct submitEscalation endpoints", () => {
  assert.match(apiSrc, /escalationPreview:\s*\(signal\?: AbortSignal\)/);
  assert.match(apiSrc, /"\/chat\/escalation-preview"/);
  assert.match(apiSrc, /submitEscalation:\s*\(summary: string, conversationId\?: number \| null\)/);
  assert.match(apiSrc, /"\/chat\/escalate"/);
});

test("in-thread contact_owner confirmation card is preserved in ChatConfirmationCards.tsx", () => {
  assert.match(cardsSrc, /if \(confirmation\.kind === "contact_owner"\)/);
  assert.match(cardsSrc, /t\("triage\.discordSendBtn"\)/);
});

test("bilingual i18n keys for ReportIssueSheet exist in both en and el", () => {
  for (const key of [
    "reportIssuePlaceholder",
    "reportIssueHint",
    "reportDiagnosticsLoading",
    "reportSendFailed",
    "reportSentTitle",
  ]) {
    const matches = i18nSrc.match(new RegExp(`\\b${key}:`, "g")) ?? [];
    assert.equal(matches.length, 2, `Expected ${key} in both en and el dictionaries`);
  }
});
