import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(__dirname, "../src");

function readSrc(relPath) {
  return fs.readFileSync(path.join(SRC, relPath), "utf8");
}

const server = await createServer({
  server: { middlewareMode: true, hmr: false },
  appType: "custom",
});

test.after(async () => {
  await server.close();
});

test("Toast renders interactive Undo pill button when undoLabel and onUndo are provided", async () => {
  const { Toast } = await server.ssrLoadModule("./src/components/Toast.tsx");

  const withUndoHtml = renderToStaticMarkup(
    React.createElement(Toast, {
      toast: {
        id: "undo-1",
        type: "info",
        title: "Conversation deleted",
        message: "Buffering on Dune Part Two",
        durationMs: 5000,
        undoLabel: "Undo",
        onUndo: () => {},
      },
      onClose: () => {},
    }),
  );

  assert.match(withUndoHtml, />Undo<\/button>/, "Toast must render the interactive Undo button");
  assert.match(
    withUndoHtml,
    /aria-keyshortcuts="Control\+Z Meta\+Z"/,
    "Undo button must advertise Control+Z Meta+Z via aria-keyshortcuts",
  );
  assert.match(withUndoHtml, /(?:\bmin-h-11\b|\bmin-h-\[44px\])/, "Undo button must meet 44px minimum height");
  assert.match(
    withUndoHtml,
    /animation-duration:10000ms/,
    "Toast must enforce a 10000ms minimum duration for onUndo toasts even when 5000ms is passed",
  );
  assert.match(withUndoHtml, /Conversation deleted/);
  assert.match(withUndoHtml, /Buffering on Dune Part Two/);
  assert.match(withUndoHtml, /bg-accent\/85/, "Undo toast progress bar should use warm accent tone");

  const defaultUndoHtml = renderToStaticMarkup(
    React.createElement(Toast, {
      toast: {
        id: "undo-default",
        type: "info",
        title: "Conversation deleted",
        message: "Default duration",
        undoLabel: "Undo",
        onUndo: () => {},
      },
      onClose: () => {},
    }),
  );
  assert.match(
    defaultUndoHtml,
    /animation-duration:10000ms/,
    "Toast must default to 10000ms when durationMs is omitted on an Undo toast",
  );

  const withoutUndoHtml = renderToStaticMarkup(
    React.createElement(Toast, {
      toast: {
        id: "plain-1",
        type: "success",
        title: "Saved",
        message: "Settings updated",
      },
      onClose: () => {},
    }),
  );

  assert.doesNotMatch(withoutUndoHtml, />Undo<\/button>/, "Plain toast must not render Undo button");
});

test("Toast stacks Undo action onto a dedicated row below sm and clamps only undo messages to 2 lines", async () => {
  const { Toast } = await server.ssrLoadModule("./src/components/Toast.tsx");

  const withUndoHtml = renderToStaticMarkup(
    React.createElement(Toast, {
      toast: {
        id: "undo-layout-1",
        type: "info",
        title: "Η συζήτηση διαγράφηκε",
        message: "Γιατί κάνει transcoding το Dune Part Two στο σαλόνι;",
        undoLabel: "Αναίρεση",
        onUndo: () => {},
      },
      onClose: () => {},
    }),
  );

  const undoButtonMatches = withUndoHtml.match(/<button\b[^>]*>Αναίρεση<\/button>/g) ?? [];
  assert.equal(undoButtonMatches.length, 1, "Undo toast must render exactly one interactive Undo button");

  assert.match(
    withUndoHtml,
    /<div class="[^"]*\bflex\b[^"]*\bmin-w-0\b[^"]*\bflex-1\b[^"]*\bflex-col\b[^"]*\bsm:flex-row\b[^"]*">[\s\S]*?<button\b[^>]*>Αναίρεση<\/button><\/div>/,
    "Undo button must live inside the responsive flex-col sm:flex-row container alongside the text column",
  );

  const closeContainerMatch = withUndoHtml.match(
    /<div class="-mr-1\.5 -mt-1\.5 flex shrink-0 items-center">([\s\S]*?)<\/div>/,
  );
  assert.ok(closeContainerMatch, "Close button must stay in its dedicated top-right container");
  assert.match(closeContainerMatch[1], /aria-label="Close"/);
  assert.doesNotMatch(
    closeContainerMatch[1],
    /Αναίρεση/,
    "Undo button must be rendered outside the close-button container",
  );

  assert.match(
    withUndoHtml,
    /<p class="[^"]*\bbreak-words\b[^"]*\bline-clamp-2\b[^"]*">Γιατί κάνει transcoding το Dune Part Two στο σαλόνι;<\/p>/,
    "Undo toast message must apply break-words and line-clamp-2",
  );

  const errorToastHtml = renderToStaticMarkup(
    React.createElement(Toast, {
      toast: {
        id: "err-layout-1",
        type: "error",
        title: "Error",
        message: "A detailed error message that must stay readable in full without clamping.",
        diagnostic: { code: 502, detail: "Upstream timeout" },
      },
      onClose: () => {},
      showDiagnostics: true,
    }),
  );
  assert.doesNotMatch(
    errorToastHtml,
    /\bline-clamp-2\b/,
    "Non-undo toasts must not apply line-clamp-2 so error messages remain readable in full",
  );
});

test("Toast preserves hover/focus pause synced with countdown timer and wires Ctrl+Z/Meta+Z + Escape shortcuts", () => {
  const toastSrc = readSrc("components/Toast.tsx");
  assert.match(toastSrc, /undoLabel\?: string/);
  assert.match(toastSrc, /onUndo\?: \(\) => void/);
  assert.match(toastSrc, /onMouseEnter=\{\(\) => setIsPaused\(true\)\}/);
  assert.match(toastSrc, /onFocus=\{\(\) => setIsPaused\(true\)\}/);
  assert.match(toastSrc, /e\.currentTarget\.contains\(e\.relatedTarget as Node \| null\)/);
  assert.match(toastSrc, /window\.addEventListener\("keydown", handleKeyDown\)/);
  assert.match(toastSrc, /event\.key === "Escape"[\s\S]*?onCloseRef\.current\(\)/);
  assert.match(
    toastSrc,
    /\(event\.ctrlKey \|\| event\.metaKey\)[\s\S]*?event\.key\.toLowerCase\(\) === "z"[\s\S]*?isEditableElement\(document\.activeElement\)[\s\S]*?onUndo\(\)/,
  );
  assert.match(toastSrc, /tag === "INPUT" \|\| tag === "TEXTAREA"/);
  assert.match(toastSrc, /isContentEditable/);
});

test("SwipeRow removes full-swipe auto-trigger and preserves a11y attributes", () => {
  const swipeRowSrc = readSrc("components/SwipeRow.tsx");
  assert.equal(
    swipeRowSrc.includes("ACTION_WIDTH * 1.9"),
    false,
    "SwipeRow must not auto-trigger onAction on full left swipe",
  );
  assert.match(swipeRowSrc, /const toOpen = d\.dx < -ACTION_WIDTH \/ 2;/);
  assert.match(swipeRowSrc, /tabIndex=\{-1\}\s+aria-hidden="true"/);
});

test("SwipeRow hides idle reveal button and .group-list divider paints above opaque rows", async () => {
  const indexCss = readSrc("index.css");
  const dividerRule = indexCss.match(/\.group-list\s*>\s*\*\s*\+\s*\*::before\s*\{([^}]*)\}/);
  assert.ok(dividerRule, ".group-list > * + *::before rule must exist in index.css");
  const zIndexMatch = dividerRule[1].match(/z-index:\s*(\d+)\s*;/);
  assert.ok(zIndexMatch && Number(zIndexMatch[1]) > 0, "grouped list divider must set a positive z-index");
  assert.match(dividerRule[1], /pointer-events:\s*none\s*;/);

  const swipeRowSrc = readSrc("components/SwipeRow.tsx");
  assert.match(swipeRowSrc, /invisible pointer-events-none/);
  assert.match(swipeRowSrc, /onTransitionEnd=/);
  assert.match(swipeRowSrc, /HIDE_FALLBACK_MS\s*=\s*400/);

  const { SwipeRow } = await server.ssrLoadModule("./src/components/SwipeRow.tsx");
  const idleHtml = renderToStaticMarkup(
    React.createElement(
      SwipeRow,
      {
        actionLabel: "Delete",
        onAction: () => {},
        contentClassName: "flex items-center bg-surface-solid-2",
      },
      React.createElement("span", null, "Conversation row"),
    ),
  );
  assert.match(
    idleHtml,
    /<button[^>]*tabindex="-1"[^>]*aria-hidden="true"[^>]*class="[^"]*bg-danger[^"]*invisible pointer-events-none[^"]*"/i,
    "Idle SwipeRow must hide the behind-row delete button with invisible pointer-events-none while keeping a11y attributes",
  );
});

test("Admin.tsx guards reject, blocklist_and_research, and revert_mutation with ConfirmSheet and styles Blocklist as destructive", () => {
  const adminSrc = readSrc("pages/Admin.tsx");
  const approvalsSrc = readSrc("pages/admin/ApprovalsTab.tsx");
  const downloadsSrc = readSrc("pages/admin/DownloadsTab.tsx");
  const mutationsSrc = readSrc("pages/admin/MutationsTab.tsx");

  assert.match(
    adminSrc,
    /const ConfirmSheet = retryableLazy\(\(\) =>[\s\S]*?import\("\.\.\/components\/Sheet"\)\.then\(\(m\) => \(\{ default: m\.ConfirmSheet \}\)\)/,
  );
  assert.match(
    adminSrc,
    /const Sheet = retryableLazy\(\(\) =>[\s\S]*?import\("\.\.\/components\/Sheet"\)\.then\(\(m\) => \(\{ default: m\.Sheet \}\)\)/,
  );
  assert.match(adminSrc, /<ConfirmSheet\b/);
  assert.match(approvalsSrc, /onRequestConfirm\(\{\s*kind: "reject_approval",\s*item,\s*note,/);
  assert.match(downloadsSrc, /onRequestConfirm\(\{\s*kind: "blocklist_download",\s*item,\s*cleanTitle,/);
  assert.match(mutationsSrc, /onRequestConfirm\(\{\s*kind: "revert_mutation",\s*item,/);

  // Blocklist & Re-search button must use btn-destructive instead of btn-filled
  const blocklistBtn = downloadsSrc.match(
    /aria-label=\{\`\$\{t\("admin\.ops\.blocklistAndResearch"\)\} — \$\{cleanTitle\}\`\}\s+className="([^"]+)"/,
  );
  assert.ok(blocklistBtn, "Blocklist & Re-search button must exist");
  assert.match(blocklistBtn[1], /\bbtn-destructive\b/);
  assert.doesNotMatch(blocklistBtn[1], /\bbtn-filled\b/);
});

test("Chat.tsx and Requests.tsx implement delayed commit with 10s undo via root ToastProvider and UndoCoordinator", () => {
  const toastProviderSrc = readSrc("components/ToastProvider.tsx");
  assert.match(toastProviderSrc, /coordinator\.flushByToastId\(current\.id\)/);
  assert.match(toastProviderSrc, /onClose=\{handleClose\}/);
  assert.match(toastProviderSrc, /onPauseChange=\{handlePauseChange\}/);

  const chatSrc = readSrc("pages/Chat.tsx");
  assert.match(chatSrc, /import \{ UNDO_DELETE_DURATION_MS \} from "\.\.\/utils\/undo"/);
  assert.match(chatSrc, /useUndoableDelete/);
  assert.match(chatSrc, /scope:\s*"conversation"/);
  assert.match(chatSrc, /undoConversationDelete/);
  assert.equal(
    (chatSrc.match(/durationMs:\s*UNDO_DELETE_DURATION_MS/g) ?? []).length >= 2,
    true,
    "Chat.tsx must pass UNDO_DELETE_DURATION_MS to both useUndoableDelete and showToast",
  );
  assert.doesNotMatch(
    chatSrc,
    /useUndoableDelete<[\s\S]{0,200}durationMs:\s*5000/,
    "Chat.tsx must not pass 5000 to useUndoableDelete",
  );
  assert.match(chatSrc, /undoLabel:\s*t\("common\.undo"\)/);

  const reqSrc = readSrc("pages/Requests.tsx");
  assert.match(reqSrc, /import \{ UNDO_DELETE_DURATION_MS \} from "\.\.\/utils\/undo"/);
  assert.match(reqSrc, /useUndoableDelete/);
  assert.match(reqSrc, /scope:\s*"watchlist"/);
  assert.match(reqSrc, /undoWatchlistRemove/);
  assert.equal(
    (reqSrc.match(/durationMs:\s*UNDO_DELETE_DURATION_MS/g) ?? []).length >= 2,
    true,
    "Requests.tsx must pass UNDO_DELETE_DURATION_MS to both useUndoableDelete and showToast",
  );
  assert.doesNotMatch(
    reqSrc,
    /useUndoableDelete<[\s\S]{0,200}durationMs:\s*5000/,
    "Requests.tsx must not pass 5000 to useUndoableDelete",
  );
  assert.match(reqSrc, /undoLabel:\s*t\("common\.undo"\)/);
});

test("i18n.ts defines EN and EL translations for all new admin confirm and undo keys", async () => {
  const { en, el } = await server.ssrLoadModule("./src/i18n.ts");

  assert.equal(typeof en.common.undo, "string");
  assert.equal(typeof el.common.undo, "string");
  assert.equal(typeof en.common.cancel, "string");
  assert.equal(typeof el.common.cancel, "string");
  assert.equal(typeof en.chat.deletedToastTitle, "string");
  assert.equal(typeof el.chat.deletedToastTitle, "string");

  for (const key of [
    "confirmRejectTitle",
    "confirmRejectMessage",
    "confirmRejectAction",
    "confirmBlocklistTitle",
    "confirmBlocklistMessage",
    "confirmBlocklistAction",
    "confirmRevertTitle",
    "confirmRevertMessage",
    "confirmRevertAction",
  ]) {
    assert.equal(typeof en.admin.ops[key], "string", `Missing en.admin.ops.${key}`);
    assert.equal(typeof el.admin.ops[key], "string", `Missing el.admin.ops.${key}`);
  }
});

test("Requests.tsx maps NetworkError and ApiError.errorCode in handleConfirmCancel", async () => {
  const reqSrc = readSrc("pages/Requests.tsx");
  const cancelMatch = reqSrc.match(
    /const handleConfirmCancel = async \(\) => \{[\s\S]*?finally \{\s*setCancelling\(false\);\s*\}\s*\};/,
  );
  assert.ok(cancelMatch, "handleConfirmCancel handler must exist");
  const block = cancelMatch[0];
  assert.match(
    block,
    /resolveRequestMutationError\(err,\s*t,\s*t\("requests\.failedToCancel"\)\)/,
  );
  assert.match(block, /setCancelError\(message\)/);
  assert.match(block, /res\.partial_failure\s*\|\|\s*res\.warning/);
  assert.match(block, /type:\s*"warning"/);
  assert.match(block, /requests\.cancelPartialTitle/);
  assert.match(block, /requests\.cancelPartialWarning/);
  assert.match(
    block,
    /catch\s*\(err:\s*unknown\)\s*\{[\s\S]*?err instanceof ApiError[\s\S]*?request_already_completed[\s\S]*?request_not_found[\s\S]*?void fetchMyRequests\(/,
    "handleConfirmCancel catch block must refresh requests on request_already_completed or request_not_found",
  );

  const { en, el } = await server.ssrLoadModule("./src/i18n.ts");
  for (const key of ["cancelPartialTitle", "cancelPartialWarning"]) {
    assert.equal(typeof en.requests[key], "string", `Missing en.requests.${key}`);
    assert.equal(typeof el.requests[key], "string", `Missing el.requests.${key}`);
  }
  for (const code of [
    "plex_token_missing",
    "watchlist_remove_failed",
    "cancel_forbidden",
    "request_already_completed",
    "download_cancel_failed",
    "request_not_found",
  ]) {
    assert.equal(typeof en.requests.errors[code], "string", `Missing en.requests.errors.${code}`);
    assert.equal(typeof el.requests.errors[code], "string", `Missing el.requests.errors.${code}`);
    assert.doesNotMatch(
      en.requests.errors[code],
      /qBittorrent|Radarr|Sonarr|Pulsarr|Maintainerr/i,
      `EN requests.errors.${code} must not leak internal service names`,
    );
    assert.doesNotMatch(
      el.requests.errors[code],
      /qBittorrent|Radarr|Sonarr|Pulsarr|Maintainerr/i,
      `EL requests.errors.${code} must not leak internal service names`,
    );
  }
});

test("Requests.tsx excludes hiddenWatchlistKeys from tab counts and filteredRequests via visibleRequests", () => {
  const reqSrc = readSrc("pages/Requests.tsx");
  assert.match(
    reqSrc,
    /const visibleRequests = useMemo\(\s*\(\) =>\s*requests\.filter\([\s\S]*?hiddenWatchlistKeys\.has\(/,
  );
  assert.match(reqSrc, /for \(const r of visibleRequests\)/);
  assert.match(reqSrc, /if \(activeTab === "all"\) return visibleRequests;/);
  assert.match(reqSrc, /key: "all", label: t\("requests\.tabs\.all"\), count: visibleRequests\.length/);
});

test("Toast renders generic action pill with 8000ms minimum duration, no undo shortcuts, and no 2-line clamp", async () => {
  const { Toast } = await server.ssrLoadModule("./src/components/Toast.tsx");

  const withActionHtml = renderToStaticMarkup(
    React.createElement(Toast, {
      toast: {
        id: "action-1",
        type: "warning",
        title: "Watchlist removed — cleanup incomplete",
        message:
          'Removed "Dune: Part Two" from your Watchlist, but the active download could not be stopped automatically. The server owner can stop the remaining download for you.',
        actionLabel: "Cleanup",
        durationMs: 5000,
        action: {
          label: "Report issue",
          onClick: () => {},
        },
      },
      onClose: () => {},
    }),
  );

  assert.match(withActionHtml, />Report issue<\/button>/, "Toast must render the generic action button");
  assert.match(withActionHtml, />Cleanup<\/span>/, "Passive actionLabel badge must still render alongside action");
  assert.doesNotMatch(
    withActionHtml,
    /aria-keyshortcuts=/,
    "Generic action button must not advertise undo keyboard shortcuts",
  );
  assert.match(
    withActionHtml,
    /(?:\bmin-h-11\b|\bmin-h-\[44px\])/,
    "Generic action button must meet 44px minimum height",
  );
  assert.match(
    withActionHtml,
    /animation-duration:8000ms/,
    "Toast must enforce an 8000ms minimum duration for generic action toasts even when 5000ms is passed",
  );
  assert.doesNotMatch(
    withActionHtml,
    /\bline-clamp-2\b/,
    "Warning toast with generic action must not clamp the message to 2 lines",
  );

  const defaultActionHtml = renderToStaticMarkup(
    React.createElement(Toast, {
      toast: {
        id: "action-default",
        type: "warning",
        title: "Watchlist removed — cleanup incomplete",
        message: "Default duration check",
        action: {
          label: "Open Downloads",
          onClick: () => {},
        },
      },
      onClose: () => {},
    }),
  );
  assert.doesNotMatch(
    defaultActionHtml,
    /data-toast-progress/,
    "Toast must stay persistent by default (no auto-dismiss progress bar) when durationMs is omitted on a generic action toast",
  );

  const longerActionHtml = renderToStaticMarkup(
    React.createElement(Toast, {
      toast: {
        id: "action-10s",
        type: "warning",
        title: "Watchlist removed — cleanup incomplete",
        message: "Admin partial failure",
        durationMs: 10000,
        diagnostic: "radarr, qbittorrent",
        action: {
          label: "Open Downloads",
          onClick: () => {},
        },
      },
      onClose: () => {},
      showDiagnostics: true,
    }),
  );
  assert.match(
    longerActionHtml,
    /animation-duration:10000ms/,
    "Toast must preserve explicit durationMs longer than 8000ms",
  );
  assert.match(longerActionHtml, /radarr, qbittorrent/, "Admin toast must render diagnostic details");

  const memberHiddenDiagHtml = renderToStaticMarkup(
    React.createElement(Toast, {
      toast: {
        id: "action-member",
        type: "warning",
        title: "Watchlist removed — cleanup incomplete",
        message: "Member partial failure",
        durationMs: 10000,
        diagnostic: "radarr, qbittorrent",
        action: {
          label: "Report issue",
          onClick: () => {},
        },
      },
      onClose: () => {},
      showDiagnostics: false,
    }),
  );
  assert.doesNotMatch(
    memberHiddenDiagHtml,
    /radarr, qbittorrent/,
    "Toast must not render diagnostics when showDiagnostics is false",
  );

  for (const persistentDuration of [0, Infinity]) {
    const persistentHtml = renderToStaticMarkup(
      React.createElement(Toast, {
        toast: {
          id: `action-persistent-${persistentDuration}`,
          type: "warning",
          title: "Persistent",
          message: "Stays open",
          durationMs: persistentDuration,
          action: {
            label: "Open Downloads",
            onClick: () => {},
          },
        },
        onClose: () => {},
      }),
    );
    assert.doesNotMatch(
      persistentHtml,
      /data-toast-progress/,
      `Persistent toast with durationMs=${persistentDuration} must not render an auto-dismiss progress bar`,
    );
  }
});

test("Requests.tsx wires role-aware partial-failure cancel toast actions, diagnostics, and bilingual copy", async () => {
  const reqSrc = readSrc("pages/Requests.tsx");
  const pageHeader = reqSrc.match(/export default function RequestsPage\(\) \{[\s\S]{0,600}/);
  assert.ok(pageHeader, "RequestsPage must exist");
  assert.match(
    pageHeader[0],
    /const\s*\{\s*openReportIssue\s*\}\s*=\s*useReportIssue\(\);/,
    "RequestsPage must call useReportIssue()",
  );

  const cancelMatch = reqSrc.match(
    /const handleConfirmCancel = async \(\) => \{[\s\S]*?finally \{\s*setCancelling\(false\);\s*\}\s*\};/,
  );
  assert.ok(cancelMatch, "handleConfirmCancel must exist");
  const block = cancelMatch[0];

  assert.doesNotMatch(
    block,
    /durationMs:\s*[1-9]\d*/,
    "Partial-failure cancel toast must stay persistent instead of setting a finite auto-dismiss durationMs",
  );
  assert.match(
    block,
    /t\("requests\.cancelPartialWarningAdmin",\s*\{\s*title:\s*cancelledTitle\s*\}\)/,
    "Admin cancel toast must interpolate cancelledTitle into cancelPartialWarningAdmin",
  );
  assert.match(
    block,
    /t\("requests\.cancelPartialWarning",\s*\{\s*title:\s*cancelledTitle\s*\}\)/,
    "Member cancel toast must interpolate cancelledTitle into cancelPartialWarning",
  );
  assert.match(
    block,
    /res\.failed_services[\s\S]*?res\.warning/,
    "Admin cancel toast diagnostic must prefer res.failed_services and fall back to res.warning",
  );
  assert.match(
    block,
    /isAdmin[\s\S]*?undefined/,
    "Diagnostic must be undefined for non-admin members",
  );
  assert.match(
    block,
    /t\("requests\.cancelPartialOpenDownloads"\)[\s\S]*?dismissToast\(cancelToastId\)[\s\S]*?navigate\("\/admin\?tab=downloads"\)/,
    "Admin action must close the toast and navigate to /admin?tab=downloads",
  );
  assert.match(
    block,
    /t\("requests\.cancelPartialReportAction"\)[\s\S]*?dismissToast\(cancelToastId\)[\s\S]*?openReportIssue\(\{[\s\S]*?initialSummary:\s*t\("requests\.cancelPartialReportSummary",\s*\{[\s\S]*?title:\s*cancelledTitle[\s\S]*?\}\)[\s\S]*?context:\s*\{\s*title:\s*cancelledTitle\s*\}/,
    "Member action must close the toast and open ReportIssueSheet with initialSummary and title context",
  );

  const { en, el } = await server.ssrLoadModule("./src/i18n.ts");
  for (const key of [
    "cancelPartialWarning",
    "cancelPartialWarningAdmin",
    "cancelPartialReportAction",
    "cancelPartialOpenDownloads",
    "cancelPartialReportSummary",
  ]) {
    assert.equal(typeof en.requests[key], "string", `Missing en.requests.${key}`);
    assert.equal(typeof el.requests[key], "string", `Missing el.requests.${key}`);
    assert.doesNotMatch(
      en.requests[key],
      /qBittorrent|Radarr|Sonarr|Pulsarr|Maintainerr/i,
      `EN requests.${key} must not leak internal service names`,
    );
    assert.doesNotMatch(
      el.requests[key],
      /qBittorrent|Radarr|Sonarr|Pulsarr|Maintainerr/i,
      `EL requests.${key} must not leak internal service names`,
    );
  }
  for (const key of [
    "cancelPartialWarning",
    "cancelPartialWarningAdmin",
    "cancelPartialReportSummary",
  ]) {
    assert.match(en.requests[key], /\{\{title\}\}/, `EN requests.${key} must interpolate {{title}}`);
    assert.match(el.requests[key], /\{\{title\}\}/, `EL requests.${key} must interpolate {{title}}`);
  }
  assert.doesNotMatch(
    en.requests.cancelPartialWarning,
    /retry|manually/i,
    "EN member cancelPartialWarning must not tell regular members to retry or check manually",
  );
  assert.doesNotMatch(
    el.requests.cancelPartialWarning,
    /δοκίμασε ξανά|χειροκίνητα/i,
    "EL member cancelPartialWarning must not tell regular members to retry or check manually",
  );
});

