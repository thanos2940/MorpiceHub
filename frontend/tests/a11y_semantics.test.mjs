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
  const layout = readSrc("components/Layout.tsx");
  assert.match(layout, /href="#main-content"/, "Layout.tsx should render a skip-to-content link");
  assert.match(layout, /<main[\s\S]*?id="main-content"[\s\S]*?tabIndex=\{-1\}/, "Layout.tsx <main> must be focusable via #main-content");
  assert.match(layout, /aria-current=\{accountActive \? "page" : undefined\}/, "Mobile Profile NavLink must set aria-current when accountActive");

  const app = readSrc("App.tsx");
  assert.match(app, /<main[\s\S]*?id="main-content"/, "Signed-out App routes must render inside a <main> landmark");
});

test("Discord escalation textarea has an explicit associated label", () => {
  const subtitles = readSrc("pages/Subtitles.tsx");
  assert.match(subtitles, /htmlFor=\{discordMessageId\}/, "Discord escalation textarea must have a matching <label htmlFor>");
  assert.match(subtitles, /<textarea[\s\S]*?id=\{discordMessageId\}/, "Discord escalation textarea must have matching id");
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
  assert.match(admin, /role="tab"[\s\S]*?aria-selected=\{selected\}[\s\S]*?aria-controls=\{`admin-panel-\$\{key\}`\}/, "Admin tabs must expose role=tab, aria-selected, and aria-controls");
  assert.match(admin, /role="tabpanel"[\s\S]*?id=\{`admin-panel-\$\{tab\}`\}[\s\S]*?aria-labelledby=\{`admin-tab-\$\{tab\}`\}/, "Admin content must use role=tabpanel linked to active tab");
  for (const key of ["ArrowRight", "ArrowDown", "ArrowLeft", "ArrowUp", "Home", "End"]) {
    assert.ok(admin.includes(`"${key}"`), `Admin tablist must handle ${key}`);
  }

  const css = readSrc("index.css");
  assert.match(css, /\.pill\[aria-selected="true"\]/, "Active tab pill styles must match aria-selected=true");

  const guides = readSrc("pages/Guides.tsx");
  assert.match(guides, /aria-controls=\{whyPanelId\}/, "Guides whyThisHappens button must set aria-controls");
  assert.match(guides, /<p id=\{whyPanelId\}/, "Guides explanation paragraph must expose matching id");
});

test("All visual progress bars expose progressbar role, value bounds, and accessible names", () => {
  const motion = readSrc("components/Motion.tsx");
  assert.match(motion, /role="progressbar"[\s\S]*?aria-valuemin=\{0\}[\s\S]*?aria-valuemax=\{100\}[\s\S]*?aria-valuenow=/, "AnimatedProgress must expose progressbar ARIA semantics");

  const chat = readSrc("pages/Chat.tsx");
  assert.match(chat, /role="progressbar"[\s\S]*?aria-valuemin=\{0\}[\s\S]*?aria-valuemax=\{100\}[\s\S]*?aria-valuenow=[\s\S]*?aria-label=/, "Chat inline download progress bar must expose progressbar ARIA semantics");

  const requests = readSrc("pages/Requests.tsx");
  assert.match(requests, /<AnimatedProgress[\s\S]*?ariaLabel=\{t\("chat\.widgets\.progressLabel"/, "Requests AnimatedProgress must pass localized ariaLabel");

  const subtitles = readSrc("pages/Subtitles.tsx");
  assert.match(subtitles, /<AnimatedProgress[\s\S]*?ariaLabel=\{t\("subtitles\.progressAria"/, "Subtitles AnimatedProgress must pass localized ariaLabel");
});

test("Heading levels are normalized with no skipped ranks and no headings in Toast", () => {
  const toast = readSrc("components/Toast.tsx");
  assert.doesNotMatch(toast, /<h[1-6]\b/, "Toast.tsx must not render document heading tags");

  const chatWidgets = readSrc("components/ChatWidgets.tsx");
  assert.doesNotMatch(chatWidgets, /<h[3-6]\b/, "ChatWidgets.tsx must not skip down to h3-h6");

  const stuckNotice = readSrc("components/StuckNotice.tsx");
  assert.doesNotMatch(stuckNotice, /<h[3-6]\b/, "StuckNotice.tsx must use h2 without skipping from h1");

  const emptyState = readSrc("components/EmptyState.tsx");
  assert.doesNotMatch(emptyState, /<h[3-6]\b/, "EmptyState.tsx must use h2 without skipping from h1");

  const admin = readSrc("pages/Admin.tsx");
  assert.doesNotMatch(admin, /<h[3-6]\b/, "Admin.tsx tab panels must not skip from h1 to h3");

  const requests = readSrc("pages/Requests.tsx");
  assert.doesNotMatch(requests, /<h[3-6]\b/, "Requests.tsx cards must not skip from h1 to h3");
});

test("Status indicators pair non-color icons with localized screen-reader text in EN and EL", () => {
  const status = readSrc("pages/Status.tsx");
  assert.match(status, /status\.integrationState\./, "Status.tsx must use localized integrationState text");
  assert.match(status, /<span className="sr-only"> — \{statusText\}<\/span>/, "Status.tsx must expose sr-only integration state");

  const admin = readSrc("pages/Admin.tsx");
  assert.match(admin, /admin\.linkedState\.linked/, "Admin.tsx must use localized linkedState text");
  assert.match(admin, /<span className="sr-only"> — \{linkedStatus\}<\/span>/, "Admin.tsx must expose sr-only linked status");

  const subtitles = readSrc("pages/Subtitles.tsx");
  assert.match(subtitles, /<span className="sr-only"> — \{stateSummary\}<\/span>/, "Subtitles.tsx episode chips must expose sr-only state summary");

  const localeTexts = ["en", "el"]
    .flatMap((lang) =>
      ["core", "subtitles", "requests", "status", "admin", "guides", "account"].map((ns) =>
        readSrc(`locales/${lang}/${ns}.json`),
      ),
    )
    .join("\n");
  for (const token of [
    "Skip to main content",
    "Μετάβαση στο κύριο περιεχόμενο",
    "Message to admin",
    "Μήνυμα προς τον διαχειριστή",
    "Subtitle progress for {{title}}",
    "Πρόοδος υποτίτλων για {{title}}",
    "Admin sections",
    "Ενότητες διαχείρισης",
    "Not linked",
    "Μη συνδεδεμένο",
  ]) {
    assert.ok(localeTexts.includes(token), `Split locale files must contain bilingual string: ${token}`);
  }
});
