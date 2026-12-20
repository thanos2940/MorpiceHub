import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendDir = path.resolve(__dirname, "..");

const layoutSrc = fs.readFileSync(path.join(frontendDir, "src/components/Layout.tsx"), "utf8");
const chatSrc = fs.readFileSync(path.join(frontendDir, "src/pages/Chat.tsx"), "utf8");
const requestsSrc = fs.readFileSync(path.join(frontendDir, "src/pages/Requests.tsx"), "utf8");
const guidesSrc = fs.readFileSync(path.join(frontendDir, "src/pages/Guides.tsx"), "utf8");
const subtitlesSrc = fs.readFileSync(path.join(frontendDir, "src/pages/Subtitles.tsx"), "utf8");
const stuckSrc = fs.readFileSync(path.join(frontendDir, "src/components/StuckNotice.tsx"), "utf8");
const sheetSrc = fs.readFileSync(path.join(frontendDir, "src/components/ReportIssueSheet.tsx"), "utf8");
const cardsSrc = fs.readFileSync(path.join(frontendDir, "src/components/ChatConfirmationCards.tsx"), "utf8");
const apiSrc = fs.readFileSync(path.join(frontendDir, "src/api.ts"), "utf8");
const i18nSrc = fs.readFileSync(path.join(frontendDir, "src/i18n.ts"), "utf8");

test("Layout.tsx provides global useReportIssue hook with lazy-loaded ReportIssueSheet and Toast", () => {
  assert.match(layoutSrc, /const ReportIssueSheet = lazy\(\(\) => import\("\.\/ReportIssueSheet"\)\)/);
  assert.match(layoutSrc, /const LazyToast = lazy\(/);
  assert.match(layoutSrc, /export function useReportIssue\(/);
  assert.match(layoutSrc, /<ReportIssueSheet[\s\S]*onSubmitted=\{handleReportSubmitted\}/);
  assert.match(layoutSrc, /<LazyToast toast=\{reportToast\}/);
});

test("Chat.tsx routes header button, escalation chips, and widgets to global report sheet without prepareEscalation or location.state.escalate", () => {
  assert.match(chatSrc, /const \{ openReportIssue \} = useReportIssue\(\)/);
  assert.match(chatSrc, /onClick=\{openReportSheet\}/);
  assert.match(chatSrc, /else if \(resolvedIntent === "escalate"\)[\s\S]*openChatReportSheet\(issueSummary\)/);
  assert.match(chatSrc, /const handleWidgetEscalate = useCallback\([\s\S]*openChatReportSheet\(summary\)/);
  assert.doesNotMatch(chatSrc, /api\.prepareEscalation/);
  assert.doesNotMatch(chatSrc, /triggerDiscordEscalation/);
  assert.doesNotMatch(chatSrc, /state\.escalate/);
});

test("Requests, Guides, StuckNotice, and Subtitles open the unified report sheet in place", () => {
  assert.match(stuckSrc, /const \{ openReportIssue \} = useReportIssue\(\)/);
  assert.match(stuckSrc, /openReportIssue\(\{ initialSummary: summary \}\)/);
  assert.doesNotMatch(stuckSrc, /state:\s*\{\s*escalate/);

  assert.match(requestsSrc, /const \{ openReportIssue \} = useReportIssue\(\)/);
  assert.match(requestsSrc, /openReportIssue\(\{ initialSummary: stuckSummary \}\)/);
  assert.doesNotMatch(requestsSrc, /state:\s*\{\s*escalate/);

  assert.match(guidesSrc, /const \{ openReportIssue \} = useReportIssue\(\)/);
  assert.match(guidesSrc, /openReportIssue\(\{\s*initialSummary: t\("guides\.escalateSummary"/);
  assert.doesNotMatch(guidesSrc, /escalate:\s*t\("guides\.escalateSummary"/);

  assert.match(subtitlesSrc, /const \{ openReportIssue \} = useReportIssue\(\)/);
  assert.match(subtitlesSrc, /api\.escalateSubtitleRequest\(req\.id, summary\)/);
  assert.doesNotMatch(subtitlesSrc, /discordTarget/);
});

test("ReportIssueSheet uses Sheet, read-only preview, optional context/onSubmit, editable textarea, and disables empty submissions", () => {
  assert.match(sheetSrc, /import \{ Sheet \} from "\.\/Sheet"/);
  assert.match(sheetSrc, /api\s*\.\s*escalationPreview\(/);
  assert.match(sheetSrc, /onSubmit\s*\?\s*await onSubmit\(trimmedSummary\)\s*:\s*await api\.submitEscalation\(trimmedSummary, conversationId\)/);
  assert.match(sheetSrc, /\{context && \(/);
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
