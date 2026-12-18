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

test("Owner navigation consolidates to one Admin entry and redirects /status to /admin?tab=streams", () => {
  const app = readSrc("App.tsx");
  assert.match(
    app,
    /path="\/status"[\s\S]*?user\.role === "admin"\s*\?\s*\(\s*<Navigate to="\/admin\?tab=streams" replace \/>\s*\)\s*:\s*\(\s*<Navigate to="\/" replace \/>\s*\)/,
    "App.tsx must redirect admin /status visits to /admin?tab=streams and non-admins to /",
  );
  assert.match(
    app,
    /path="\/admin"[\s\S]*?user\.role === "admin"\s*\?\s*<AdminPage \/>\s*:\s*<Navigate to="\/" replace \/>/,
    "App.tsx must keep /admin gated behind user.role === 'admin'",
  );

  const layout = readSrc("components/Layout.tsx");
  assert.doesNotMatch(
    layout,
    /to:\s*"\/status"/,
    "Layout.tsx desktop sidebar must not expose a separate /status link",
  );
  assert.match(
    layout,
    /to:\s*"\/admin"/,
    "Layout.tsx desktop sidebar must keep the Admin link",
  );

  const account = readSrc("pages/Account.tsx");
  assert.doesNotMatch(
    account,
    /to="\/status"/,
    "Account.tsx Owner tools must not duplicate a separate /status row",
  );
  assert.match(
    account,
    /to="\/admin"/,
    "Account.tsx Owner tools must render the single Admin row",
  );
});

test("Admin.tsx renders grouped SidebarSlot navigation, compact mobile picker, and removes KPI cards & scrollbar-none strip", () => {
  const admin = readSrc("pages/Admin.tsx");

  assert.match(admin, /<SidebarSlot>/, "Admin.tsx must render grouped desktop sections via SidebarSlot");
  assert.doesNotMatch(
    admin,
    /scrollbar-none/,
    "Admin.tsx must not render an overflowing scrollbar-none horizontal tab strip",
  );
  assert.doesNotMatch(
    admin,
    /grid-cols-2 gap-2 sm:grid-cols-4/,
    "Admin.tsx must remove the four redundant KPI summary cards above the content area",
  );
  assert.doesNotMatch(
    admin,
    /<Link to="\/status"/,
    "Admin.tsx Server & Streams view must not link back out to /status",
  );

  // Verify all 9 deep-link tab keys and 3 group headers are wired.
  for (const key of [
    "escalations",
    "approvals",
    "requests",
    "streams",
    "downloads",
    "integrations",
    "users",
    "quotas",
    "mutations",
  ]) {
    assert.ok(admin.includes(`"${key}"`), `Admin.tsx must preserve ?tab=${key}`);
  }
  for (const groupKey of [
    "admin.groups.inbox",
    "admin.groups.liveServer",
    "admin.groups.governance",
  ]) {
    assert.ok(admin.includes(groupKey), `Admin.tsx must render localized group header ${groupKey}`);
  }

  // Below lg the section switcher is a tactile bordered pill trigger that opens
  // a grouped Sheet modal with per-section badges and degraded indicators.
  assert.doesNotMatch(
    admin,
    /<select\s+aria-label=\{t\("admin\.tabsAria"\)\}/,
    "Mobile picker must replace the invisible native <select> overlay",
  );
  assert.match(
    admin,
    /aria-haspopup="dialog"[\s\S]*?aria-expanded=\{sectionSheetOpen\}[\s\S]*?border-control-border bg-surface[\s\S]*?focus-visible:ring-focus-ring/,
    "Mobile picker trigger must be a tactile pill button with dialog ARIA attributes and focus-ring",
  );
  assert.match(
    admin,
    /admin\.attentionElsewhere/,
    "Mobile picker trigger must include localized sr-only text for attentionElsewhere",
  );
  assert.match(
    admin,
    /<Sheet\s+open=\{sectionSheetOpen\}\s+onClose=\{\(\) => setSectionSheetOpen\(false\)\}\s+title=\{t\("admin\.tabsAria"\)\}/,
    "Mobile section picker must render a Sheet modal titled with admin.tabsAria",
  );
  assert.match(
    admin,
    /isDesktop \? \(\s*<div\s+role="tabpanel"/,
    "Admin.tsx must gate role=tabpanel on isDesktop",
  );
  assert.match(
    admin,
    /<section\s+id=\{`admin-panel-\$\{tab\}`\}\s+aria-labelledby=\{mobileHeadingId\}/,
    "Admin.tsx mobile content must render a semantic <section> labeled by the active section heading",
  );
  assert.doesNotMatch(
    admin,
    /className="truncate font-medium">\s*\{t\("admin\.degradedBannerTitle"/,
    "Degraded service banner title must not truncate on narrow viewports",
  );
  assert.match(
    admin,
    /<ScrollFadeStrip scrollClassName="pb-1">/,
    "Escalations filter chips must be wrapped in ScrollFadeStrip",
  );
  assert.match(
    admin,
    /flex flex-col gap-2 border-t border-sep pt-3 sm:flex-row sm:flex-wrap/,
    "Downloads remediation action container must stack full-width on narrow mobile viewports",
  );
  assert.doesNotMatch(
    admin,
    /\btext-\[(?:10|11|13)px\]/,
    "Admin navigation must use Dynamic Type utilities instead of hardcoded px text sizes",
  );
  assert.doesNotMatch(
    admin,
    /className="mt-4 space-y-3 lg:hidden"/,
    "The tall wrapping pill selector must not return on mobile",
  );
});

test("Admin.tsx merges server health & load metrics and gates usePolling to live operational tabs", () => {
  const admin = readSrc("pages/Admin.tsx");

  assert.match(
    admin,
    /const LIVE_TABS = new Set<Tab>\(\["streams", "downloads", "integrations"\]\)/,
    "Admin.tsx must restrict live polling to streams, downloads, and integrations",
  );
  assert.match(
    admin,
    /usePolling\(pollLiveTab,[\s\S]*?enabled:\s*isLiveTab/,
    "Admin.tsx must gate usePolling with enabled: isLiveTab so non-live tabs stop polling",
  );
  for (const key of [
    "status.serverOperational",
    "status.serverDegraded",
    "status.bandwidth",
    "status.transcodes",
    "status.load",
  ]) {
    assert.ok(admin.includes(key), `Admin.tsx Server & Streams must include ${key}`);
  }
});

test("i18n.ts includes EN and EL labels for all admin groups and Server & Streams", () => {
  const i18n = readSrc("i18n.ts");
  for (const token of [
    'inbox: "Inbox"',
    'liveServer: "Live server"',
    'governance: "Governance"',
    'serverStreamsTab: "Server & Streams"',
    'inbox: "Εισερχόμενα"',
    'liveServer: "Ζωντανός server"',
    'governance: "Διακυβέρνηση"',
    'serverStreamsTab: "Server & Προβολές"',
  ]) {
    assert.ok(i18n.includes(token), `i18n.ts must contain ${token}`);
  }
});
