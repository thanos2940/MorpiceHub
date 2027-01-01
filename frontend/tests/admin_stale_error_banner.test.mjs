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

test("Admin.tsx renders InlineErrorBanner above loaded tab panels when currentTabError is set", () => {
  const admin = readSrc("pages/Admin.tsx");

  assert.match(
    admin,
    /import\s*\{\s*InlineErrorBanner\s*\}\s*from\s*"\.\.\/components\/InlineErrorBanner"/,
    "Admin.tsx must import InlineErrorBanner",
  );

  assert.match(
    admin,
    /\{tab !== "streams" && currentTabError && loadedTabs\.has\(tab\) && \(\s*<InlineErrorBanner[\s\S]*?message=\{currentTabError\.message\}[\s\S]*?onRetry=\{\(\) => void loadTab\(tab, true\)\}[\s\S]*?retrying=\{refreshing \|\| tabLoading\}[\s\S]*?\/>\s*\)\}/,
    "Admin.tsx must render InlineErrorBanner with currentTabError.message, loadTab(tab, true), and retrying={refreshing || tabLoading} for loaded tabs",
  );
});

test("Admin.tsx exempts streams from the generic initial-load error card and adds Try again to the unreachable hero", () => {
  const admin = readSrc("pages/Admin.tsx");
  const streamsTab = readSrc("pages/admin/StreamsTab.tsx");

  assert.match(
    admin,
    /tab !== "streams" && currentTabError && !loadedTabs\.has\(tab\) \? \(\s*<div role="alert"/,
    "Admin.tsx must exempt streams from the generic initial-load error card while keeping it for non-streams tabs",
  );

  assert.match(
    admin,
    /hasStreamsError=\{Boolean\(tabErrors\.streams\)\}/,
    "Admin.tsx must pass Boolean(tabErrors.streams) to StreamsTab",
  );
  assert.match(
    admin,
    /const handleRetryStreams = useCallback\(\(\) => \{\s*void Promise\.all\(\[loadTab\("streams", true\), loadOverview\(true\)\]\);\s*\}, \[loadTab, loadOverview\]\);/,
    "Admin.tsx must wire handleRetryStreams to loadTab('streams', true) and loadOverview(true) without loadSummary(true)",
  );
  assert.match(
    streamsTab,
    /const streamsUnreachable = Boolean\(hasStreamsError\) && !sessionsData;/,
    "StreamsTab.tsx must compute streamsUnreachable from hasStreamsError and !sessionsData",
  );

  assert.match(
    streamsTab,
    /\{\(heroIsAlert \|\| isMaintenance\) && \([\s\S]*?<button[\s\S]*?disabled=\{retrying\}[\s\S]*?onClick=\{onRetry\}[\s\S]*?\{t\("common\.retry"\)\}[\s\S]*?<\/button>[\s\S]*?\)\}/,
    "StreamsTab.tsx alert and maintenance hero must include a Try again button wired to onRetry",
  );
});

test("Admin.tsx keeps background polls toast-free and clears tabErrors on success", () => {
  const admin = readSrc("pages/Admin.tsx");

  assert.match(
    admin,
    /const pollLiveTab = useCallback\([\s\S]*?await loadTab\(current, false, signal, loadedTabsRef\.current\.has\(current\)(?:,\s*"await")?\);/,
    "pollLiveTab must call loadTab with force=false and silent=loadedTabsRef.current.has(current)",
  );

  assert.match(
    admin,
    /if \(force\) \{\s*showToast\(/,
    "loadTab must only emit error toasts when force is true",
  );

  assert.match(
    admin,
    /setTabErrors\(\(prev\) => \{\s*if \(!\(targetTab in prev\)\) return prev;\s*const next = \{ \.\.\.prev \};\s*delete next\[targetTab\];\s*return next;\s*\}\);/,
    "loadTab must clear tabErrors[targetTab] automatically on success",
  );
});
