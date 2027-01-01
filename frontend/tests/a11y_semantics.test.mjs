import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.resolve(__dirname, "../src");

function readSrc(relPath) {
  return fs.readFileSync(path.join(srcDir, relPath), "utf8");
}

test("Landmarks, skip link, and mobile Profile aria-current are wired", () => {
  const skipLink = readSrc("components/SkipToContentLink.tsx");
  assert.match(skipLink, /targetId\s*=\s*"main-content"/, "SkipToContentLink should default to #main-content");
  assert.match(skipLink, /href=\{`#\$\{targetId\}`\}/, "SkipToContentLink should render an anchor targeting targetId");

  const layout = readSrc("components/Layout.tsx");
  assert.match(layout, /<SkipToContentLink\b/, "Layout.tsx should render SkipToContentLink");
  assert.match(layout, /<main[\s\S]*?id="main-content"[\s\S]*?tabIndex=\{-1\}/, "Layout.tsx <main> must be focusable via #main-content");
  assert.match(layout, /aria-current=\{accountActive \? "page" : undefined\}/, "Mobile Profile NavLink must set aria-current when accountActive");

  const app = readSrc("App.tsx");
  assert.match(app, /<SkipToContentLink\b/, "Signed-out App routes must render SkipToContentLink");
  assert.match(app, /<main[\s\S]*?id="main-content"[\s\S]*?tabIndex=\{-1\}/, "Signed-out App routes must render focusable <main id=\"main-content\" tabIndex={-1}>");
});

test("Issue report textarea has an explicit associated label", () => {
  const reportSheet = readSrc("components/ReportIssueSheet.tsx");
  assert.match(reportSheet, /htmlFor=\{inputId\}/, "ReportIssueSheet textarea must have a matching <label htmlFor>");
  assert.match(reportSheet, /<textarea[\s\S]*?id=\{inputId\}/, "ReportIssueSheet textarea must have matching id");
});

test("Custom widgets expose required ARIA roles and keyboard navigation", () => {
  const cards = readSrc("components/ChatConfirmationCards.tsx");
  assert.match(cards, /role="radiogroup"[\s\S]*?aria-label=/, "Candidate radiogroup must have an accessible name");
  assert.match(cards, /tabIndex=\{index === activeCandidateIndex \? 0 : -1\}/, "Candidate radio options must use roving tabIndex");
  for (const key of ["ArrowRight", "ArrowDown", "ArrowLeft", "ArrowUp", "Home", "End"]) {
    assert.ok(cards.includes(`"${key}"`), `Candidate radiogroup must handle ${key}`);
  }

  const admin = readSrc("pages/Admin.tsx");
  assert.match(admin, /role="tablist"[\s\S]*?aria-label=/, "Admin switcher must use role=tablist with aria-label");
  const tablistMatch = admin.match(/<div\s+role="tablist"[\s\S]*?<\/SidebarSlot>/);
  assert.ok(tablistMatch, "Admin desktop sidebar must render a role=tablist container");
  assert.match(
    tablistMatch[0],
    /sectionGroups\.map\(\(group\)\s*=>\s*\(\s*<div\b[^>]*\brole="none"[^>]*>/,
    "Admin tablist section group wrapper must use role=none",
  );
  assert.match(
    tablistMatch[0],
    /<p\b[^>]*\baria-hidden="true"[^>]*>\s*\{group\.label\}\s*<\/p>/,
    "Admin tablist visual group headings must set aria-hidden=true",
  );
  assert.match(
    tablistMatch[0],
    /<div\b[^>]*\brole="none"[^>]*>\s*\{group\.items\.map\(/,
    "Admin tablist button list wrapper must use role=none",
  );
  assert.match(admin, /role="tab"[\s\S]*?aria-selected=\{selected\}[\s\S]*?aria-controls=\{`admin-panel-\$\{key\}`\}/, "Admin tabs must expose role=tab, aria-selected, and aria-controls");
  assert.match(
    admin,
    /if \(isDesktop\)\s*\{[\s\S]*?<div[\s\S]*?role="tabpanel"[\s\S]*?id=\{`admin-panel-\$\{tab\}`\}[\s\S]*?aria-labelledby=\{`admin-tab-\$\{tab\}`\}/,
    "Desktop Admin content must use role=tabpanel linked to active tab",
  );
  assert.match(
    admin,
    /<section\s+id=\{`admin-panel-\$\{tab\}`\}\s+aria-labelledby=\{`admin-tab-\$\{tab\}`\}/,
    "Mobile Admin content must render a named <section> landmark without role=tabpanel",
  );
  for (const key of ["ArrowRight", "ArrowDown", "ArrowLeft", "ArrowUp", "Home", "End"]) {
    assert.ok(admin.includes(`"${key}"`), `Admin tablist must handle ${key}`);
  }

  const css = readSrc("index.css");
  assert.match(css, /\.pill\[aria-selected="true"\]/, "Active tab pill styles must match aria-selected=true");

  const guidesViewer = readSrc("pages/guides/InteractiveGuideViewer.tsx");
  assert.match(guidesViewer, /aria-controls=\{whyPanelId\}/, "InteractiveGuideViewer whyThisHappens button must set aria-controls");
  assert.match(guidesViewer, /<p id=\{whyPanelId\}/, "InteractiveGuideViewer explanation paragraph must expose matching id");
});

test("All visual progress bars expose progressbar role, value bounds, and accessible names", () => {
  const motion = readSrc("components/Motion.tsx");
  assert.match(motion, /role="progressbar"[\s\S]*?aria-valuemin=\{0\}[\s\S]*?aria-valuemax=\{100\}[\s\S]*?aria-valuenow=/, "AnimatedProgress must expose progressbar ARIA semantics");

  const chat = readSrc("pages/Chat.tsx");
  assert.match(chat, /role="progressbar"[\s\S]*?aria-valuemin=\{0\}[\s\S]*?aria-valuemax=\{100\}[\s\S]*?aria-valuenow=[\s\S]*?aria-label=/, "Chat inline download progress bar must expose progressbar ARIA semantics");

  const requestRow = readSrc("components/RequestRow.tsx");
  assert.match(requestRow, /<AnimatedProgress[\s\S]*?ariaLabel=\{t\("chat\.widgets\.progressLabel"/, "Requests AnimatedProgress must pass localized ariaLabel");

  const subtitles = readSrc("pages/Subtitles.tsx");
  assert.match(subtitles, /<AnimatedProgress[\s\S]*?ariaLabel=\{t\("subtitles\.progressAria"/, "Subtitles AnimatedProgress must pass localized ariaLabel");
});

test("Heading levels are normalized with no skipped ranks and no headings in Toast", () => {
  const toast = readSrc("components/Toast.tsx");
  assert.doesNotMatch(toast, /<h[1-6]\b/, "Toast.tsx must not render document heading tags");

  const chatWidgets = readSrc("components/ChatWidgets.tsx");
  assert.doesNotMatch(chatWidgets, /<h[3-6]\b/, "ChatWidgets.tsx must not skip down to h3-h6");

  const adminChatWidgets = readSrc("components/AdminChatWidgets.tsx");
  assert.doesNotMatch(adminChatWidgets, /<h[3-6]\b/, "AdminChatWidgets.tsx must not skip down to h3-h6");

  const stuckNotice = readSrc("components/StuckNotice.tsx");
  assert.doesNotMatch(stuckNotice, /<h[3-6]\b/, "StuckNotice.tsx must use h2 without skipping from h1");

  const emptyState = readSrc("components/EmptyState.tsx");
  assert.doesNotMatch(emptyState, /<h[3-6]\b/, "EmptyState.tsx must use h2 without skipping from h1");

  const admin = readSrc("pages/Admin.tsx");
  assert.doesNotMatch(admin, /<h[3-6]\b/, "Admin.tsx tab panels must not skip from h1 to h3");
  for (const tabFile of [
    "pages/admin/ApprovalsTab.tsx",
    "pages/admin/DownloadsTab.tsx",
    "pages/admin/StreamsTab.tsx",
    "pages/admin/QuotasTab.tsx",
    "pages/admin/UsersTab.tsx",
    "pages/admin/MutationsTab.tsx",
    "pages/admin/RequestsTab.tsx",
    "pages/admin/IntegrationsTab.tsx",
  ]) {
    assert.doesNotMatch(readSrc(tabFile), /<h[3-6]\b/, `${tabFile} must not skip from h1 to h3`);
  }

  const requests = readSrc("pages/Requests.tsx");
  assert.doesNotMatch(requests, /<h[3-6]\b/, "Requests.tsx cards must not skip from h1 to h3");
});

test("Status indicators pair non-color icons with localized screen-reader text in EN and EL", () => {
  const status = readSrc("pages/admin/StreamsTab.tsx");
  assert.match(status, /status\.integrationState\./, "StreamsTab.tsx Server & Streams must use localized integrationState text");
  assert.match(status, /<span className="sr-only"> — \{statusText\}<\/span>/, "StreamsTab.tsx Server & Streams must expose sr-only integration state");

  const usersTab = readSrc("pages/admin/UsersTab.tsx");
  assert.match(usersTab, /admin\.linkedState\.linked/, "UsersTab.tsx must use localized linkedState text");
  assert.match(usersTab, /<span className="sr-only"> — \{linkedStatus\}<\/span>/, "UsersTab.tsx must expose sr-only linked status");

  const subtitles = readSrc("pages/Subtitles.tsx");
  assert.match(subtitles, /<span className="sr-only"> — \{stateSummary\}<\/span>/, "Subtitles.tsx episode chips must expose sr-only state summary");

  const i18n = readSrc("i18n.ts");
  for (const token of [
    "Skip to main content",
    "Μετάβαση στο κύριο περιεχόμενο",
    "Subtitle progress for {{title}}",
    "Πρόοδος υποτίτλων για {{title}}",
    "Admin sections",
    "Ενότητες διαχείρισης",
    "{{count}} item needs attention in other sections",
    "{{count}} items need attention in other sections",
    "{{count}} εκκρεμότητα σε άλλες ενότητες",
    "{{count}} εκκρεμότητες σε άλλες ενότητες",
    "Not linked",
    "Μη συνδεδεμένο",
  ]) {
    assert.ok(i18n.includes(token), `i18n.ts must contain bilingual string: ${token}`);
  }
});

test("Zero raw behavior: smooth literals remain in frontend/src and scroll helper is used", () => {
  function walk(dir) {
    const files = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        files.push(...walk(full));
      } else if (/\.(ts|tsx)$/.test(entry.name)) {
        files.push(full);
      }
    }
    return files;
  }

  for (const file of walk(srcDir)) {
    const content = fs.readFileSync(file, "utf8");
    assert.doesNotMatch(
      content,
      /behavior:\s*["']smooth["']/,
      `${path.relative(srcDir, file)} must use utils/scroll.ts instead of raw behavior: "smooth"`,
    );
  }

  assert.match(readSrc("components/Layout.tsx"), /scrollElementTo\(/);
  assert.match(readSrc("pages/Chat.tsx"), /scrollElementTo\(/);
  assert.match(readSrc("components/DebouncedSearchInput.tsx"), /scrollElementIntoView\(/);
});

test("ChatHistorySidebar and ChatHistoryContent expose aria-current and touch-safe delete control", () => {
  const chat = readSrc("pages/Chat.tsx");
  const sheet = readSrc("components/ChatHistorySheet.tsx");
  const sidebarStart = chat.indexOf("export const ChatHistorySidebar");
  const sheetStart = sheet.indexOf("export const ChatHistoryContent");
  assert.ok(sidebarStart !== -1 && sheetStart !== -1);

  const sidebarSrc = chat.slice(sidebarStart, sidebarStart + 6000);
  const sheetSrc = sheet.slice(sheetStart);

  assert.match(
    sidebarSrc,
    /aria-current=\{current \? "(?:true|page)" : undefined\}/,
    "ChatHistorySidebar active conversation button must set aria-current",
  );
  assert.match(
    sidebarSrc,
    /hit-44[\s\S]*?\[@media\(hover:none\)\]:opacity-100/,
    "ChatHistorySidebar delete button must use .hit-44 and remain visible on hover-none touch devices",
  );
  assert.match(
    sheetSrc,
    /aria-current=\{current \? "(?:true|page)" : undefined\}/,
    "ChatHistoryContent active conversation button must set aria-current",
  );
});

test("Subtitles SeasonRow and EpisodeRow buttons contain only phrasing content", () => {
  const picker = readSrc("pages/subtitles/SubtitleLibraryPicker.tsx");
  const seasonStart = picker.indexOf("const SeasonRow = memo(");
  const episodeStart = picker.indexOf("const EpisodeRow = memo(");
  const propsStart = picker.indexOf("export interface SubtitleLibraryPickerProps");
  assert.ok(seasonStart !== -1 && episodeStart !== -1 && propsStart !== -1);

  const seasonSrc = picker.slice(seasonStart, episodeStart);
  const episodeSrc = picker.slice(episodeStart, propsStart);

  // Extract SeasonRow's row button (second button, after optional checkbox button)
  const seasonButtons = [...seasonSrc.matchAll(/<button\b[\s\S]*?<\/button>/g)].map((m) => m[0]);
  assert.ok(seasonButtons.length >= 1);
  for (const btn of seasonButtons) {
    assert.doesNotMatch(btn, /<(?:div|p)\b/, "SeasonRow <button> must not contain block <div> or <p>");
  }

  // Extract EpisodeRow's shared body rendered inside <button>
  const bodyMatch = episodeSrc.match(/const body = \(([\s\S]*?)\);/);
  assert.ok(bodyMatch, "EpisodeRow must define body");
  assert.doesNotMatch(
    bodyMatch[1],
    /<(?:div|p)\b/,
    "EpisodeRow button body must not contain block <div> or <p>",
  );
});

test("Admin degraded-service banner buttons meet 44px touch target floor", () => {
  const admin = readSrc("pages/Admin.tsx");
  const bannerMatch = admin.match(
    /\{adminDegradedBanner && tab !== "integrations" && \([\s\S]*?<\/div>\s*\)\}/,
  );
  assert.ok(bannerMatch, "Admin.tsx must render the consolidated degraded-service banner");
  const bannerButtons = [...bannerMatch[0].matchAll(/<button\b[\s\S]*?<\/button>/g)].map(
    (m) => m[0],
  );
  assert.equal(
    bannerButtons.length,
    3,
    "Admin consolidated degraded banner must render Retry, Refresh, and Inspect integrations buttons",
  );
  for (const btn of bannerButtons) {
    assert.match(
      btn,
      /\b(?:hit-44|min-h-\[44px\]|min-h-11)\b/,
      "Admin degraded-service banner buttons must include hit-44 or 44px min-height",
    );
    assert.match(
      btn,
      /focus-visible:ring-2/,
      "Admin degraded-service banner buttons must include keyboard focus-visible ring styling",
    );
  }
});

test("Toast Undo button and OfflineBanner Retry button meet 44px touch target floor", () => {
  const toast = readSrc("components/Toast.tsx");
  const undoBtnMatch = toast.match(
    /\{item\.onUndo && item\.undoLabel && \(\s*<button[\s\S]*?<\/button>\s*\)\}/,
  );
  assert.ok(undoBtnMatch, "Toast.tsx must render the Undo button");
  assert.match(
    undoBtnMatch[0],
    /(?:\bmin-h-11\b|\bmin-h-\[44px\])/,
    "Toast Undo button must use a 44px minimum height to match the close button without clipping",
  );
  assert.doesNotMatch(
    undoBtnMatch[0],
    /\bmin-h-\[36px\]/,
    "Toast Undo button must not regress to min-h-[36px]",
  );

  const offlineBanner = readSrc("components/OfflineBanner.tsx");
  const retryBtnMatch = offlineBanner.match(/<button[\s\S]*?handleRetry[\s\S]*?<\/button>/);
  assert.ok(retryBtnMatch, "OfflineBanner.tsx must render the Retry button");
  assert.match(
    retryBtnMatch[0],
    /(?:\bhit-44\b|\bmin-h-11\b|\bmin-h-\[44px\])/,
    "OfflineBanner Retry button must include hit-44 or 44px min-height",
  );
});

test("MarkdownTableScroll is keyboard focusable with localized region semantics and focus ring", () => {
  const tableScroll = readSrc("components/MarkdownTableScroll.tsx");
  assert.match(
    tableScroll,
    /t\("chat\.scrollableTable",\s*"Scrollable table"\)/,
    "MarkdownTableScroll.tsx must localize chat.scrollableTable with an SSR fallback",
  );
  assert.match(
    tableScroll,
    /<div[\s\S]*?tabIndex=\{0\}[\s\S]*?role="region"[\s\S]*?aria-label=\{tableLabel\}[\s\S]*?prose-table-scroll[\s\S]*?focus-visible:ring-2[\s\S]*?focus-visible:ring-focus-ring/,
    "MarkdownTableScroll.tsx scroll container must expose tabIndex={0}, role=region, localized aria-label, and focus-visible ring classes",
  );

  const i18n = readSrc("i18n.ts");
  for (const token of ["Scrollable table", "Κυλιόμενος πίνακας"]) {
    assert.ok(i18n.includes(token), `i18n.ts must contain bilingual string: ${token}`);
  }
});
