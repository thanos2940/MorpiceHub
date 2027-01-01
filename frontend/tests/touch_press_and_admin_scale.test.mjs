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

test("tailwind.config.js preserves hoverOnlyWhenSupported: true", () => {
  const cfg = fs.readFileSync(path.join(frontendDir, "tailwind.config.js"), "utf8");
  assert.match(cfg, /hoverOnlyWhenSupported:\s*true/);
});

test("index.css defines explicit active: background states on .btn-gray, .btn-destructive, and .btn-destructive-tinted", () => {
  const css = readSrc("index.css");
  assert.match(
    css,
    /\.btn-gray\s*\{[^}]*hover:bg-fill-3[^}]*active:bg-/,
    ".btn-gray must define an explicit active: background state",
  );
  assert.match(
    css,
    /\.btn-destructive\s*\{[^}]*hover:bg-danger\/\[0\.22\][^}]*active:bg-danger\/\[0\.28\]/,
    ".btn-destructive must define active:bg-danger/[0.28]",
  );
  assert.match(
    css,
    /\.btn-destructive-tinted\s*\{[^}]*hover:bg-danger\/\[0\.16\][^}]*active:bg-danger\/\[0\.2\]/,
    ".btn-destructive-tinted must define hover:bg-danger/[0.16] and active:bg-danger/[0.2]",
  );
});

test("MobileRequestsAlertStrip and MobileChatNoticeSlot disclosure buttons use .row-press", () => {
  const requestsSrc = readSrc("pages/requests/QuotaAlerts.tsx");
  const alertStripStart = requestsSrc.indexOf("export function MobileRequestsAlertStrip");
  assert.ok(alertStripStart !== -1, "Expected MobileRequestsAlertStrip in QuotaAlerts.tsx");
  const alertStripSrc = requestsSrc.slice(alertStripStart);
  const disclosureMatches = alertStripSrc.match(/aria-expanded=\{expanded\}[\s\S]{0,220}className="row-press /g) ?? [];
  assert.equal(
    disclosureMatches.length,
    2,
    "Both MobileRequestsAlertStrip disclosure buttons must apply .row-press",
  );

  const noticeSrc = readSrc("components/MobileChatNoticeSlot.tsx");
  assert.equal(
    (noticeSrc.match(/onClick=\{openSheet\}\s*className="row-press /g) ?? []).length,
    2,
    "The MobileChatNoticeSlot strip and its +N pill must apply .row-press",
  );
});

test("Chat.tsx Copy button uses .btn .btn-sm with active: background and text feedback, and image controls define active: states", () => {
  const chatSrc = readSrc("pages/Chat.tsx");

  assert.match(
    chatSrc,
    /aria-label=\{t\("chat\.copyMessage"[\s\S]{0,160}className="btn btn-sm [^"]*active:bg-fill-3[^"]*active:text-label"/,
    "Assistant reply Copy button must include .btn, .btn-sm, and active: background + text classes",
  );

  const previewStart = chatSrc.indexOf("function ImageAttachmentPreview");
  assert.ok(previewStart !== -1, "Expected ImageAttachmentPreview in Chat.tsx");
  const previewSrc = chatSrc.slice(previewStart, previewStart + 2500);
  assert.match(
    previewSrc,
    /onClick=\{onDismissError\}[\s\S]{0,220}active:bg-danger\/\[0\.22\]/,
    "ImageAttachmentPreview error dismiss button must define active:bg-danger/[0.22]",
  );
  assert.match(
    previewSrc,
    /onClick=\{onRemove\}[\s\S]{0,400}active:bg-fill-3 active:text-label/,
    "ImageAttachmentPreview remove button must define active:bg-fill-3 active:text-label",
  );
});

test("ChatHistorySheet mobile delete button and Admin warning banner buttons define active: press feedback", () => {
  const historySheetSrc = readSrc("components/ChatHistorySheet.tsx");
  assert.match(
    historySheetSrc,
    /onClick=\{\(\) => onRemoveConversation\(conversation\.id\)\}[\s\S]{0,220}active:bg-danger\/\[0\.14\] active:text-danger-text/,
    "ChatHistorySheet delete button must define active: background and text feedback",
  );

  const adminSrc = readSrc("pages/Admin.tsx");
  assert.match(
    adminSrc,
    /onClick=\{\(\) => selectTab\("integrations"\)\}[\s\S]{0,300}active:bg-warning\/25/,
    "Admin degraded banner button must define active:bg-warning/25",
  );

  const usersTabSrc = readSrc("pages/admin/UsersTab.tsx");
  assert.match(
    usersTabSrc,
    /<InlineErrorBanner[\s\S]*?message=\{librariesError\.message\}[\s\S]*?onRetry=\{onRetryLibraries\}[\s\S]*?retrying=\{retryingLibraries\}/,
    "UsersTab librariesError alert must delegate to InlineErrorBanner (which uses .btn-gray with explicit active: feedback)",
  );
});

test("Admin Downloads stacked mobile actions use 44px .btn pills with gap-3 separation and zero btn-sm overlap", () => {
  const downloadsSrc = readSrc("pages/admin/DownloadsTab.tsx");
  const actionsStart = downloadsSrc.indexOf("{hasDownloadActions && (");
  assert.ok(actionsStart !== -1, "Expected hasDownloadActions block in DownloadsTab.tsx");
  const actionsBlock = downloadsSrc.slice(actionsStart);

  assert.match(
    actionsBlock,
    /flex flex-col gap-3 border-t border-sep pt-3 sm:flex-row sm:flex-wrap/,
    "DownloadsTab action container must use gap-3",
  );
  assert.doesNotMatch(
    actionsBlock,
    /\bbtn-sm\b/,
    "DownloadsTab stacked actions must use 44px .btn instead of .btn-sm",
  );
  assert.match(
    actionsBlock,
    /className="btn btn-destructive w-full justify-center gap-1\.5 sm:w-auto"/,
    "Blocklist & Re-search must use 44px .btn .btn-destructive",
  );
  assert.match(
    actionsBlock,
    /className="btn btn-tinted w-full justify-center gap-1\.5 sm:w-auto"/,
    "Resume torrent must use 44px .btn .btn-tinted",
  );
});

test("Admin tabs avoid ad-hoc 38px/40px heights and use gap-3 on wrapped .btn-sm action groups", () => {
  const integrationsSrc = readSrc("pages/admin/IntegrationsTab.tsx");
  assert.doesNotMatch(integrationsSrc, /min-h-\[38px\]/, "IntegrationsTab must not use min-h-[38px]");
  assert.doesNotMatch(integrationsSrc, /min-h-\[40px\]/, "IntegrationsTab must not use min-h-[40px]");

  const adminSrc = readSrc("pages/Admin.tsx");
  assert.doesNotMatch(adminSrc, /min-h-\[38px\]/, "Admin.tsx must not use min-h-[38px]");
  assert.doesNotMatch(adminSrc, /min-h-\[40px\]/, "Admin.tsx must not use min-h-[40px]");
  assert.match(
    adminSrc,
    /<div className="flex flex-wrap gap-3">\s*<button[\s\S]{0,200}handleStatusSubmit\("resolved", event\.currentTarget\)/,
    "Escalations wrapped .btn-sm action group must use gap-3",
  );

  const approvalsSrc = readSrc("pages/admin/ApprovalsTab.tsx");
  assert.match(
    approvalsSrc,
    /<div className="flex flex-wrap gap-3">\s*<button[\s\S]{0,200}onApprove\(item, note, event\.currentTarget\)/,
    "Approvals wrapped .btn-sm action group must use gap-3",
  );

  const usersSrc = readSrc("pages/admin/UsersTab.tsx");
  assert.match(
    usersSrc,
    /<div className="flex flex-wrap items-center gap-3 pt-1">\s*<button[\s\S]{0,200}type="submit"/,
    "UserInviteForm wrapped .btn-sm action group must use gap-3",
  );
});

test("NotifyPrompt separates actions with gap-3 and omits btn-sm on the plain dismiss button", () => {
  const notifSrc = readSrc("components/Notifications.tsx");
  const promptStart = notifSrc.indexOf("export function NotifyPrompt(");
  assert.ok(promptStart !== -1, "Expected NotifyPrompt in Notifications.tsx");
  const promptSrc = notifSrc.slice(promptStart);

  assert.match(
    promptSrc,
    /<div className="mt-3 flex flex-wrap items-center gap-3">\s*<button[\s\S]{0,260}className="btn btn-sm btn-filled"/,
    "NotifyPrompt action row must use gap-3 around the primary .btn-sm action",
  );

  const dismissMatch = promptSrc.match(
    /<button[^>]*onClick=\{dismiss\}[^>]*className="([^"]+)"/,
  );
  assert.ok(dismissMatch, "Expected NotifyPrompt dismiss button with onClick={dismiss}");
  const dismissClasses = dismissMatch[1].split(/\s+/);
  assert.ok(
    dismissClasses.includes("btn") && dismissClasses.includes("btn-plain"),
    "NotifyPrompt dismiss button must use .btn and .btn-plain",
  );
  assert.ok(
    !dismissClasses.includes("btn-sm"),
    "NotifyPrompt .btn-plain dismiss button must omit .btn-sm to avoid redundant ::after hit-slop",
  );
});

test("MutationsTab and AdminSessionsWidget wrap long status badges without collapsing titles", () => {
  const mutationsSrc = readSrc("pages/admin/MutationsTab.tsx");
  assert.match(
    mutationsSrc,
    /<div className="flex flex-col items-start gap-2 sm:flex-row sm:items-start sm:justify-between sm:gap-3">\s*<div className="w-full min-w-0 flex-1 sm:w-auto">/,
    "MutationsTab header row must stack vertically on mobile and use side-by-side layout on sm+",
  );
  assert.match(
    mutationsSrc,
    /<h2 className="[^"]*\bbreak-words\b[^"]*">\s*\{mutationTitle\}\s*<\/h2>/,
    "MutationsTab title must apply break-words",
  );
  assert.match(
    mutationsSrc,
    /<p className="[^"]*\bbreak-words\b[^"]*">\s*\{item\.username\}/,
    "MutationsTab metadata line must apply break-words",
  );
  assert.match(
    mutationsSrc,
    /className=\{`tag tag-wrap shrink-0 \$\{[\s\S]{0,360}admin\.ops\.mutationKind\./,
    "MutationsTab status badge must apply tag-wrap and shrink-0",
  );

  const widgetsSrc = readSrc("components/chat/AdminStatusWidgets.tsx");
  const sessionsStart = widgetsSrc.indexOf("export function AdminSessionsWidget");
  const sessionsEnd = widgetsSrc.indexOf("export function AdminHealthWidget");
  assert.ok(
    sessionsStart !== -1 && sessionsEnd !== -1 && sessionsEnd > sessionsStart,
    "Expected AdminSessionsWidget in components/chat/AdminStatusWidgets.tsx",
  );
  const sessionsSrc = widgetsSrc.slice(sessionsStart, sessionsEnd);
  assert.match(
    sessionsSrc,
    /<div className="flex flex-wrap items-start justify-between gap-2">\s*<div className="min-w-0 flex-1 basis-(?:[1-9]\d*|\[[^\]]+\])">/,
    "AdminSessionsWidget session header row must use flex-wrap and a non-zero flex basis on the title column",
  );
  assert.match(
    sessionsSrc,
    /<span className=\{`tag tag-wrap \$\{pillTone\}`\}>/,
    "AdminSessionsWidget transcoding status pill must apply tag-wrap instead of shrink-0",
  );
  assert.doesNotMatch(
    sessionsSrc,
    /className=\{`tag shrink-0 \$\{pillTone\}`\}/,
    "AdminSessionsWidget transcoding status pill must not use shrink-0",
  );
});
