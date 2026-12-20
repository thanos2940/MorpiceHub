import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendDir = path.resolve(__dirname, "..");

const chatSrc = fs.readFileSync(path.join(frontendDir, "src/pages/Chat.tsx"), "utf8");
const sheetSrc = fs.readFileSync(path.join(frontendDir, "src/components/ReportIssueSheet.tsx"), "utf8");
const baseSheetSrc = fs.readFileSync(path.join(frontendDir, "src/components/Sheet.tsx"), "utf8");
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

test("ReportIssueSheet stacks mobile footer buttons with btn-wrap and shrink-0 icons", () => {
  assert.match(sheetSrc, /flex flex-col-reverse gap-2 sm:flex-row sm:items-stretch/);
  assert.match(sheetSrc, /btn btn-gray btn-wrap w-full sm:w-auto/);
  assert.match(sheetSrc, /btn btn-filled btn-wrap w-full sm:min-w-0 sm:flex-1/);
  assert.doesNotMatch(sheetSrc, /\bbtn-md\b/);
  assert.match(sheetSrc, /<Spinner className="h-\[18px\] w-\[18px\] shrink-0" \/>/);
  assert.match(sheetSrc, /<DiscordIcon className="h-\[18px\] w-\[18px\] shrink-0" \/>/);
  assert.match(sheetSrc, /<SendIcon className="h-\[18px\] w-\[18px\] shrink-0" \/>/);
});

test("Sheet exposes draggable header slot with 44px fallback grabber and wraps custom headers", () => {
  assert.match(baseSheetSrc, /header\?: ReactNode;/);
  assert.match(
    baseSheetSrc,
    /onPointerDown=\{onPointerDown\}[\s\S]*?\{header \?[\s\S]*?\{header\}/,
    "Sheet must render custom header inside the pointer-drag container",
  );
  assert.match(
    baseSheetSrc,
    /min-h-\[44px\][\s\S]*?sm:hidden/,
    "Sheet must provide a 44px minimum touch hit area around the mobile grabber when no header is rendered",
  );
  assert.match(
    sheetSrc,
    /<Sheet[\s\S]*?header=\{[\s\S]*?<h2 id=\{titleId\}/,
    "ReportIssueSheet must pass its custom header through Sheet's header prop",
  );
  assert.match(
    baseSheetSrc,
    /export function ConfirmSheet[\s\S]*?<Sheet[\s\S]*?header=\{[\s\S]*?<h2 id=\{titleId\}/,
    "ConfirmSheet must pass its title block through Sheet's header prop",
  );
});
