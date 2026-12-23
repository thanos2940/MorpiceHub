import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(__dirname, "..");
const srcDir = path.join(frontendRoot, "src");

function readSrc(relPath) {
  return fs.readFileSync(path.join(srcDir, relPath), "utf8");
}

const LAZY_TAB_MODULES = [
  "ApprovalsTab",
  "DownloadsTab",
  "StreamsTab",
  "QuotasTab",
  "UsersTab",
  "MutationsTab",
  "RequestsTab",
  "IntegrationsTab",
];

test("Admin.tsx does not statically import non-default tab dependencies or lazy tab modules", () => {
  const adminSrc = readSrc("pages/Admin.tsx");

  const forbiddenStaticImports = [
    ["../components/StuckNotice", "StuckNotice"],
    ["../utils/media", "media"],
    ["../components/QuotaMeterRow", "QuotaMeterRow"],
    ["../utils/statusMappers", "statusMappers"],
    ["../components/Switch", "Switch"],
    ["../hooks/useDownloadRemediation", "useDownloadRemediation"],
    ["./admin/downloadDisplay", "downloadDisplay"],
    ...LAZY_TAB_MODULES.map((name) => [`./admin/${name}`, name]),
  ];

  for (const [specifier, label] of forbiddenStaticImports) {
    const escaped = specifier.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const staticImportRe = new RegExp(
      `^\\s*import\\s+(?!type\\b)[^;]*from\\s+["']${escaped}["']`,
      "m",
    );
    assert.doesNotMatch(
      adminSrc,
      staticImportRe,
      `Admin.tsx must not statically import ${label} (${specifier})`,
    );
  }
});

test("Admin.tsx lazy-loads and prefetches all 8 non-default tabs with ErrorBoundary and skeleton Suspense fallback", () => {
  const adminSrc = readSrc("pages/Admin.tsx");

  for (const name of LAZY_TAB_MODULES) {
    assert.match(
      adminSrc,
      new RegExp(`retryableLazy\\(\\s*\\(\\)\\s*=>\\s*import\\(["']\\./admin/${name}["']\\)\\s*\\)`),
      `Admin.tsx must lazy-load ./admin/${name} with retryableLazy`,
    );
    assert.match(
      adminSrc,
      new RegExp(`\\(\\)\\s*=>\\s*import\\(["']\\./admin/${name}["']\\)`),
      `Admin.tsx must provide a prefetcher for ./admin/${name}`,
    );
    assert.ok(
      fs.existsSync(path.join(srcDir, `pages/admin/${name}.tsx`)),
      `Expected extracted tab module src/pages/admin/${name}.tsx to exist`,
    );
  }

  assert.match(
    adminSrc,
    /class AdminTabErrorBoundary extends Component/,
    "Admin.tsx must define a tab-scoped ErrorBoundary",
  );
  assert.match(
    adminSrc,
    /<AdminTabErrorBoundary[\s\S]*?resetKey=\{tab\}[\s\S]*?<Suspense fallback=\{renderTabSkeleton\(tab\)\}>/,
    "Admin.tsx must wrap lazy tabs in AdminTabErrorBoundary and Suspense with renderTabSkeleton(tab)",
  );
  assert.match(
    adminSrc,
    /function renderTabSkeleton\(target: Tab\)[\s\S]*?<StatusGridSkeleton \/>[\s\S]*?<AdminCardSkeleton \/>[\s\S]*?<RowsSkeleton \/>/,
    "renderTabSkeleton must reuse StatusGridSkeleton, AdminCardSkeleton, and RowsSkeleton",
  );
  assert.match(
    adminSrc,
    /useEffect\(\(\) => \{\s*prefetchAdminTab\(tab\);\s*\}, \[tab\]\);/,
    "Admin.tsx must prefetch deep-linked and selected lazy tabs in parallel with loadTab",
  );
});

test("getAdminDownloadDisplay lives in pages/admin/downloadDisplay.ts and is not exported from Admin.tsx", () => {
  const adminSrc = readSrc("pages/Admin.tsx");
  const displaySrc = readSrc("pages/admin/downloadDisplay.ts");

  assert.doesNotMatch(
    adminSrc,
    /export\s+function\s+getAdminDownloadDisplay\b/,
    "Admin.tsx must not define getAdminDownloadDisplay",
  );
  assert.match(
    displaySrc,
    /export\s+function\s+getAdminDownloadDisplay\(/,
    "pages/admin/downloadDisplay.ts must export getAdminDownloadDisplay",
  );
});
