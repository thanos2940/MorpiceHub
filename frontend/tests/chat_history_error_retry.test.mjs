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

test("Chat.tsx tracks historyLoading, historyError, and request epoch with mountedRef guard", () => {
  const chat = readSrc("pages/Chat.tsx");

  assert.match(
    chat,
    /const InlineErrorBanner = retryableLazy\(\(\) =>\s*import\("\.\.\/components\/InlineErrorBanner"\)\.then\(\(m\) => \(\{ default: m\.InlineErrorBanner \}\)\),\s*\);/,
    "Chat.tsx must lazy-load InlineErrorBanner to keep ui-shared off the initial Chat chunk",
  );
  assert.match(
    chat,
    /const \[historyLoading, setHistoryLoading\] = useState\(true\);/,
    "Chat.tsx must track historyLoading state",
  );
  assert.match(
    chat,
    /const historyLoadingRef = useRef\(false\);/,
    "Chat.tsx must track historyLoadingRef for concurrent load guards",
  );
  assert.match(
    chat,
    /const \[historyError, setHistoryError\] = useState\(false\);/,
    "Chat.tsx must track historyError state",
  );
  assert.match(
    chat,
    /const historyEpochRef = useRef\(0\);/,
    "Chat.tsx must track historyEpochRef to ignore stale responses",
  );

  assert.match(
    chat,
    /const loadHistory = useCallback\(async \(options\?: \{ force\?: boolean \}\) => \{[\s\S]*?const requestEpoch = \+\+historyEpochRef\.current;[\s\S]*?historyLoadingRef\.current = true;[\s\S]*?setHistoryLoading\(true\);[\s\S]*?api\.conversations\(\s*options\?\.force \? \{ force: true \} : undefined,\s*\)[\s\S]*?if \(!mountedRef\.current \|\| requestEpoch !== historyEpochRef\.current\) return;[\s\S]*?setHistoryError\(false\);[\s\S]*?historyLoadedOkRef\.current = !fromOfflineCache;[\s\S]*?catch \{[\s\S]*?if \(!mountedRef\.current \|\| requestEpoch !== historyEpochRef\.current\) return;[\s\S]*?historyLoadedOkRef\.current = false;[\s\S]*?setHistoryError\(true\);[\s\S]*?finally \{[\s\S]*?if \(mountedRef\.current && requestEpoch === historyEpochRef\.current\) \{[\s\S]*?historyLoadingRef\.current = false;[\s\S]*?setHistoryLoading\(false\);[\s\S]*?\}/,
    "loadHistory must forward force option, guard state updates with mountedRef and requestEpoch, set historyError on failure without clearing history, preserve stale state for offline cache, and reset historyLoading in finally",
  );
});

test("Chat.tsx retries failed history loads in openHistory and historySwipe, and wires memoized retry props to both views", () => {
  const chat = readSrc("pages/Chat.tsx");

  assert.match(
    chat,
    /const retryHistory = useCallback\(\(\) => \{\s*void loadHistory\(\{ force: true \}\);\s*\}, \[loadHistory\]\);/,
    "Chat.tsx must memoize retryHistory via useCallback to preserve React.memo bailout",
  );

  assert.match(
    chat,
    /const retrying = hasLoadedHistoryRef\.current && !historyLoadedOkRef\.current;[\s\S]*?void loadHistory\(retrying \? \{ force: true \} : undefined\);/,
    "refreshHistory must go to the network when the last load failed",
  );
  assert.match(
    chat,
    /const openHistory = useCallback\(\(\) => \{\s*setHasOpenedHistory\(true\);\s*setShowHistory\(true\);\s*refreshHistory\(\);\s*\}, \[refreshHistory\]\);/,
    "openHistory must load or retry History",
  );
  assert.match(
    chat,
    /start: \(\) => \{[\s\S]*?setHasOpenedHistory\(true\);\s*setHistoryPeeking\(true\);\s*refreshHistory\(\);[\s\S]*?end:\s*\(commit\)\s*=>\s*\{[\s\S]*?if \(commit\) \{\s*setShowHistory\(true\);\s*if \(!historyLoadedOkRef\.current\) refreshHistory\(\);\s*\}\s*setHistoryPeeking\(false\);\s*\}/,
    "historySwipe must load on pull and retry a failed load when the swipe commits",
  );

  assert.match(
    chat,
    /<ChatHistorySidebar[\s\S]*?history=\{history\}[\s\S]*?loading=\{historyLoading\}[\s\S]*?error=\{historyError\}[\s\S]*?onRetry=\{retryHistory\}/,
    "Chat.tsx must pass loading, error, and onRetry to ChatHistorySidebar",
  );

  assert.match(
    chat,
    /<ChatHistoryContent[\s\S]*?history=\{history\}[\s\S]*?loading=\{historyLoading\}[\s\S]*?error=\{historyError\}[\s\S]*?onRetry=\{retryHistory\}/,
    "Chat.tsx must pass loading, error, and onRetry to ChatHistoryContent",
  );
});

test("ChatHistorySidebar renders skeleton, InlineErrorBanner, stale list with error, and empty state properly", () => {
  const chat = readSrc("pages/Chat.tsx");
  const sidebarStart = chat.indexOf("export const ChatHistorySidebar = memo(");
  assert.ok(sidebarStart > 0, "ChatHistorySidebar must exist in Chat.tsx");
  const sidebarSrc = chat.slice(sidebarStart, sidebarStart + 4400);

  assert.match(
    sidebarSrc,
    /\{error && \([\s\S]*?<ChunkErrorBoundary[\s\S]*?<Suspense fallback=\{null\}>\s*<InlineErrorBanner[\s\S]*?message=\{t\("chat\.historyLoadFailed"\)\}[\s\S]*?onRetry=\{onRetry\}[\s\S]*?retrying=\{loading\}[\s\S]*?\/>\s*<\/Suspense>\s*<\/ChunkErrorBoundary>\s*\)\}/,
    "ChatHistorySidebar must render InlineErrorBanner above list rows with t('chat.historyLoadFailed') and retrying={loading}",
  );
  assert.match(
    sidebarSrc,
    /\{loading && history\.length === 0 \? \(\s*<div role="status" aria-label=\{t\("common\.loading"\)\}/,
    "ChatHistorySidebar must render skeleton rows with role=status when loading and history is empty",
  );
  assert.match(
    sidebarSrc,
    /!loading && !error && history\.length === 0 \? \(\s*<p/,
    "ChatHistorySidebar must only render empty-state copy when not loading and not errored",
  );
  assert.match(
    sidebarSrc,
    /history\.length > 0 \? \(\s*history\.map\(/,
    "ChatHistorySidebar must keep rendering existing history rows even when a refresh errors",
  );
});

test("ChatHistorySheet renders skeleton, InlineErrorBanner, stale list with error, and empty state properly", () => {
  const sheet = readSrc("components/ChatHistorySheet.tsx");

  assert.match(
    sheet,
    /import\s*\{\s*InlineErrorBanner\s*\}\s*from\s*"\.\/InlineErrorBanner"/,
    "ChatHistorySheet.tsx must import InlineErrorBanner",
  );
  assert.match(
    sheet,
    /\{error && \(\s*<InlineErrorBanner[\s\S]*?message=\{t\("chat\.historyLoadFailed"\)\}[\s\S]*?onRetry=\{onRetry\}[\s\S]*?retrying=\{loading\}[\s\S]*?\/>\s*\)\}/,
    "ChatHistorySheet must render InlineErrorBanner with t('chat.historyLoadFailed') and retrying={loading}",
  );
  assert.match(
    sheet,
    /\{loading && history\.length === 0 \? \(\s*<div role="status" aria-label=\{t\("common\.loading"\)\}/,
    "ChatHistorySheet must render skeleton rows with role=status when loading and history is empty",
  );
  assert.match(
    sheet,
    /!loading && !error && history\.length === 0 \? \(\s*<p/,
    "ChatHistorySheet must only render empty-state copy when not loading and not errored",
  );
  assert.match(
    sheet,
    /history\.length > 0 \? \(\s*<ul/,
    "ChatHistorySheet must keep rendering existing history rows even when a refresh errors",
  );
});

test("i18n.ts defines chat.historyLoadFailed in both English and Greek", () => {
  const i18n = readSrc("i18n.ts");

  assert.match(
    i18n,
    /historyLoadFailed:\s*"Couldn't load chat history\."/,
    "i18n.ts must define English chat.historyLoadFailed",
  );
  assert.match(
    i18n,
    /historyLoadFailed:\s*"Δεν ήταν δυνατή η φόρτωση του ιστορικού συνομιλιών\."/,
    "i18n.ts must define Greek chat.historyLoadFailed",
  );
});
