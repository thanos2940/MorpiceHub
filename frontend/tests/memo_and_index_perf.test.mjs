import assert from "node:assert/strict";
import fs from "node:fs";
import { performance } from "node:perf_hooks";
import test from "node:test";
import React from "react";
import { createServer } from "vite";

// Regression & benchmark suite for subtitle lookup indexing, memoized filters/cards,
// and cached Intl.DateTimeFormat instances across Requests, Subtitles, and Admin pages.

globalThis.window = globalThis;
if (!globalThis.document) {
  globalThis.document = { documentElement: { lang: "en" } };
}

const server = await createServer({
  server: { middlewareMode: true, hmr: false },
  appType: "custom",
});

const requestsMod = await server.ssrLoadModule("./src/pages/Requests.tsx");
const subtitlesMod = await server.ssrLoadModule("./src/pages/Subtitles.tsx");
const adminMod = await server.ssrLoadModule("./src/pages/Admin.tsx");

const {
  normalizeTitleKey,
  buildSubtitleIndex,
  matchSubtitleStatusForCard,
  formatRequestDate,
} = requestsMod;
const { clockTime } = subtitlesMod;
const { formatDateTime, formatDateOnly, EscalationCard } = adminMod;

const ACTIVE_SUB_STATES = new Set([
  "in_progress",
  "queued",
  "extracting",
  "translating",
  "paused",
]);
const DONE_SUB_STATES = new Set(["available", "completed", "complete"]);

function naiveMatchSubtitleStatusForCard(item, mySubs) {
  const mediaType = item.media_type === "movie" ? "movie" : "show";
  const norm = normalizeTitleKey(item.title);
  const matches = mySubs.filter((sub) => {
    if (sub.media_type !== mediaType) return false;
    if (normalizeTitleKey(sub.title) !== norm) return false;
    if (item.year != null && sub.year != null && Math.abs(item.year - sub.year) > 1) {
      return false;
    }
    if (mediaType === "show" && item.season != null && !sub.whole_show) {
      if (sub.seasons?.length) return sub.seasons.includes(item.season);
      if (sub.season != null) return sub.season === item.season;
    }
    return true;
  });

  if (matches.some((m) => ACTIVE_SUB_STATES.has(m.status))) {
    return "in_progress";
  }
  if (mediaType === "movie" && matches.some((m) => DONE_SUB_STATES.has(m.status))) {
    return "available";
  }
  return null;
}

test.after(async () => {
  await server.close();
});

test("buildSubtitleIndex + matchSubtitleStatusForCard matches naive O(R x S) across movies, shows, years, seasons, and Unicode titles", () => {
  const mySubs = [
    { id: "s1", media_type: "movie", title: "Dune: Part Two (2024)", year: 2024, status: "completed", whole_show: false, season: null, seasons: [] },
    { id: "s2", media_type: "movie", title: "Dune", year: 1984, status: "in_progress", whole_show: false, season: null, seasons: [] },
    { id: "s3", media_type: "movie", title: "Dune", year: 2021, status: "available", whole_show: false, season: null, seasons: [] },
    { id: "s4", media_type: "movie", title: "Dune", year: 2022, status: "translating", whole_show: false, season: null, seasons: [] },
    { id: "s5", media_type: "show", title: "The Bear", year: 2022, status: "queued", whole_show: false, season: 2, seasons: [] },
    { id: "s6", media_type: "show", title: "The Bear", year: 2022, status: "completed", whole_show: false, season: 1, seasons: [] },
    { id: "s7", media_type: "show", title: "Severance", year: 2022, status: "extracting", whole_show: false, season: null, seasons: [1, 2] },
    { id: "s8", media_type: "show", title: "Shōgun", year: 2024, status: "paused", whole_show: true, season: null, seasons: [] },
    { id: "s9", media_type: "movie", title: "Η Λίμνη των Κύκνων (2023)", year: 2023, status: "complete", whole_show: false, season: null, seasons: [] },
    { id: "s10", media_type: "show", title: "Dune: Part Two", year: 2024, status: "in_progress", whole_show: true, season: null, seasons: [] },
  ];

  const requestItems = [
    // Exact movie match with year in title stripped
    { id: "r1", media_type: "movie", title: "Dune: Part Two", year: 2024, season: null },
    // Movie year tolerance: 2021 matches 2021 (available) AND 2022 (translating -> in_progress wins!)
    { id: "r2", media_type: "movie", title: "Dune", year: 2021, season: null },
    // Movie year 1984 matches 1984 (in_progress), ignores 2021/2022
    { id: "r3", media_type: "movie", title: "Dune", year: 1984, season: null },
    // Movie year 2000 outside +/-1 tolerance of 1984, 2021, 2022
    { id: "r4", media_type: "movie", title: "Dune", year: 2000, season: null },
    // Show season 2 matches s5 (queued -> in_progress)
    { id: "r5", media_type: "show", title: "The Bear", year: 2022, season: 2 },
    // Show season 1 matches s6 (completed), but shows do NOT return "available"
    { id: "r6", media_type: "show", title: "The Bear", year: 2022, season: 1 },
    // Show season 3 has no matching subtitle
    { id: "r7", media_type: "show", title: "The Bear", year: 2022, season: 3 },
    // Show with seasons array [1, 2]
    { id: "r8", media_type: "show", title: "Severance", year: 2022, season: 2 },
    { id: "r9", media_type: "show", title: "Severance", year: 2022, season: 3 },
    // Whole-show subtitle matches any requested season + Unicode title
    { id: "r10", media_type: "show", title: "Shōgun!", year: 2024, season: 4 },
    // Greek Unicode title match
    { id: "r11", media_type: "movie", title: "Η Λίμνη των Κύκνων", year: 2023, season: null },
    // Unmatched title
    { id: "r12", media_type: "movie", title: "Unknown Film", year: 2025, season: null },
    // Non-movie media_type ("series") coerces to "show"
    { id: "r13", media_type: "series", title: "Dune: Part Two", year: 2024, season: 1 },
  ];

  const index = buildSubtitleIndex(mySubs);
  for (const req of requestItems) {
    const indexed = matchSubtitleStatusForCard(req, index);
    const naive = naiveMatchSubtitleStatusForCard(req, mySubs);
    assert.strictEqual(indexed, naive, `Mismatch for request ${req.id} (${req.title})`);
  }

  // Spot-check key expected outcomes
  assert.strictEqual(matchSubtitleStatusForCard(requestItems[0], index), "available");
  assert.strictEqual(matchSubtitleStatusForCard(requestItems[1], index), "in_progress");
  assert.strictEqual(matchSubtitleStatusForCard(requestItems[3], index), null);
  assert.strictEqual(matchSubtitleStatusForCard(requestItems[4], index), "in_progress");
  assert.strictEqual(matchSubtitleStatusForCard(requestItems[5], index), null);
  assert.strictEqual(matchSubtitleStatusForCard(requestItems[7], index), "in_progress");
  assert.strictEqual(matchSubtitleStatusForCard(requestItems[8], index), null);
  assert.strictEqual(matchSubtitleStatusForCard(requestItems[9], index), "in_progress");
  assert.strictEqual(matchSubtitleStatusForCard(requestItems[10], index), "available");
  assert.strictEqual(matchSubtitleStatusForCard(requestItems[12], index), "in_progress");
});

test("indexed subtitle matching significantly outperforms naive O(R x S) on 250 x 250 items", () => {
  const N = 250;
  const mySubs = Array.from({ length: N }, (_, i) => ({
    id: `sub-${i}`,
    media_type: i % 2 === 0 ? "movie" : "show",
    title: `Title Number ${i} (${2000 + (i % 25)})`,
    year: 2000 + (i % 25),
    status: i % 3 === 0 ? "in_progress" : "completed",
    whole_show: i % 4 === 1,
    season: i % 2 === 1 ? (i % 5) + 1 : null,
    seasons: [],
  }));
  const requests = Array.from({ length: N }, (_, i) => ({
    id: `req-${i}`,
    media_type: i % 2 === 0 ? "movie" : "show",
    title: `Title Number ${i}`,
    year: 2000 + (i % 25),
    season: i % 2 === 1 ? (i % 5) + 1 : null,
  }));

  // Simulate 5 renders where mySubtitles is unchanged (index built once)
  const RENDERS = 5;

  const tNaiveStart = performance.now();
  const naiveResults = [];
  for (let r = 0; r < RENDERS; r++) {
    for (const req of requests) {
      naiveResults.push(naiveMatchSubtitleStatusForCard(req, mySubs));
    }
  }
  const naiveMs = performance.now() - tNaiveStart;

  const tIdxStart = performance.now();
  const index = buildSubtitleIndex(mySubs);
  const idxResults = [];
  for (let r = 0; r < RENDERS; r++) {
    for (const req of requests) {
      idxResults.push(matchSubtitleStatusForCard(req, index));
    }
  }
  const idxMs = performance.now() - tIdxStart;

  assert.deepStrictEqual(idxResults, naiveResults, "Benchmark results must be identical");
  assert.ok(
    idxMs < naiveMs,
    `Expected indexed lookup (${idxMs.toFixed(2)}ms) to be faster than naive (${naiveMs.toFixed(2)}ms)`,
  );
  console.log(
    `[benchmark] 250x250 x ${RENDERS} renders: naive=${naiveMs.toFixed(2)}ms vs indexed=${idxMs.toFixed(2)}ms (${(naiveMs / Math.max(idxMs, 0.01)).toFixed(1)}x faster)`,
  );
});

test("date formatters reuse cached Intl.DateTimeFormat instances and match locale output for en and el", () => {
  const OriginalDTF = Intl.DateTimeFormat;
  let constructCount = 0;

  // Compute expected outputs with original uncached formatter
  const sampleIso = "2026-03-15T14:30:00.000Z";
  const todayIso = new Date().toISOString();
  const yesterdayDate = new Date(Date.now() - 86_400_000);
  const yesterdayIso = yesterdayDate.toISOString();

  const expectedReqEn = new Date(sampleIso).toLocaleDateString("en-US", { month: "short", day: "numeric" });
  const expectedReqEl = new Date(sampleIso).toLocaleDateString("el-GR", { month: "short", day: "numeric" });

  const expectedDtEn = new OriginalDTF("en-US", { dateStyle: "medium", timeStyle: "short" }).format(new Date(sampleIso));
  const expectedDtEl = new OriginalDTF("el-GR", { dateStyle: "medium", timeStyle: "short" }).format(new Date(sampleIso));

  const expectedDateOnlyEn = new OriginalDTF("en-US", { dateStyle: "medium" }).format(new Date(sampleIso));
  const expectedDateOnlyEl = new OriginalDTF("el-GR", { dateStyle: "medium" }).format(new Date(sampleIso));

  const expectedClockTodayEn = new OriginalDTF("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(todayIso));
  const expectedClockTodayEl = new OriginalDTF("el-GR", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(todayIso));
  const expectedClockWeekEn = new OriginalDTF("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", weekday: "short" }).format(yesterdayDate);
  const expectedClockWeekEl = new OriginalDTF("el-GR", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", weekday: "short" }).format(yesterdayDate);

  Intl.DateTimeFormat = function (...args) {
    constructCount++;
    return new OriginalDTF(...args);
  };
  Intl.DateTimeFormat.prototype = OriginalDTF.prototype;

  try {
    // Warm up caches across en and el
    assert.strictEqual(formatRequestDate(sampleIso, "en"), expectedReqEn);
    assert.strictEqual(formatRequestDate(sampleIso, "el"), expectedReqEl);

    assert.strictEqual(formatDateTime(sampleIso, "en"), expectedDtEn);
    assert.strictEqual(formatDateTime(sampleIso, "el"), expectedDtEl);
    assert.strictEqual(formatDateTime(null, "en"), "—");
    assert.strictEqual(formatDateTime("not-a-date", "en"), "not-a-date");

    assert.strictEqual(formatDateOnly(sampleIso, "en"), expectedDateOnlyEn);
    assert.strictEqual(formatDateOnly(sampleIso, "el"), expectedDateOnlyEl);
    assert.strictEqual(formatDateOnly(undefined, "el"), "—");

    assert.strictEqual(clockTime(todayIso, "en"), expectedClockTodayEn);
    assert.strictEqual(clockTime(todayIso, "el"), expectedClockTodayEl);
    assert.strictEqual(clockTime(yesterdayIso, "en"), expectedClockWeekEn);
    assert.strictEqual(clockTime(yesterdayIso, "el"), expectedClockWeekEl);

    const afterWarmupCount = constructCount;
    assert.ok(afterWarmupCount <= 10, `Expected <= 10 cached formatters created, got ${afterWarmupCount}`);

    // Invoke 100 times each — must allocate ZERO new Intl.DateTimeFormat instances
    for (let i = 0; i < 100; i++) {
      formatRequestDate(sampleIso, "en");
      formatRequestDate(sampleIso, "el");
      formatDateTime(sampleIso, "en");
      formatDateTime(sampleIso, "el");
      formatDateOnly(sampleIso, "en");
      formatDateOnly(sampleIso, "el");
      clockTime(todayIso, "en");
      clockTime(todayIso, "el");
      clockTime(yesterdayIso, "en");
      clockTime(yesterdayIso, "el");
    }
    assert.strictEqual(
      constructCount,
      afterWarmupCount,
      "Repeated formatting calls must not allocate new Intl.DateTimeFormat instances",
    );
  } finally {
    Intl.DateTimeFormat = OriginalDTF;
  }
});

test("memoization and indexing regressions are guarded in Requests.tsx, Subtitles.tsx, and Admin.tsx", () => {
  const reqSrc = fs.readFileSync("./src/pages/Requests.tsx", "utf-8");
  const reqRowSrc = fs.readFileSync("./src/components/RequestRow.tsx", "utf-8");
  const reqDiscoverSrc = fs.readFileSync("./src/pages/requests/DiscoverSearchSection.tsx", "utf-8");
  const reqLeavingSrc = fs.readFileSync("./src/pages/requests/LeavingSoonTab.tsx", "utf-8");
  const subSrc = fs.readFileSync("./src/pages/Subtitles.tsx", "utf-8");
  const subPickerSrc = fs.readFileSync("./src/pages/subtitles/SubtitleLibraryPicker.tsx", "utf-8");
  const searchInputSrc = fs.readFileSync("./src/components/DebouncedSearchInput.tsx", "utf-8");
  const adminSrc = fs.readFileSync("./src/pages/Admin.tsx", "utf-8");

  // Shared DebouncedSearchInput guard
  assert.match(searchInputSrc, /export const DebouncedSearchInput = memo\(\s*forwardRef</);

  // Requests.tsx guards
  const reqPageStart = reqSrc.indexOf("export default function RequestsPage()");
  assert.ok(reqPageStart !== -1, "RequestsPage body boundaries must exist");
  const reqPageBody = reqSrc.slice(reqPageStart);

  assert.match(reqPageBody, /const \[initialCache\] = useState\(\(\) => \(\{[\s\S]*?peekApiCache/);
  assert.ok(!reqPageBody.includes("const cachedRequests = peekApiCache"), "Must not call peekApiCache unconditionally in RequestsPage render body");
  assert.ok(!reqPageBody.includes("const [query, setQuery]"), "Live search query state must be isolated inside DebouncedSearchInput");
  assert.match(reqSrc, /const subtitleIndex = useMemo\(\(\) => buildSubtitleIndex\(mySubtitles\), \[mySubtitles\]\)/);
  assert.match(reqDiscoverSrc, /const candidateStatuses = useMemo\(/);
  assert.match(reqSrc, /const \{ countDownloading, countQueued, countCompleted, stuckRequests \} = useMemo\(/);
  assert.match(reqSrc, /const filteredRequests = useMemo<RequestItemWithKey\[\]>/);
  assert.match(reqSrc, /const stuckSummary = useMemo\(/);
  assert.match(reqSrc, /const requestsDegradedServices = useMemo\(/);
  assert.match(reqSrc, /const tabs = useMemo</);
  assert.ok(reqSrc.includes("<DebouncedSearchInput"), "Requests.tsx must use shared DebouncedSearchInput");
  assert.match(reqDiscoverSrc, /const DiscoverCandidateRow = memo\(function DiscoverCandidateRow/);
  assert.match(reqRowSrc, /export const RequestRow = memo\(function RequestRow/);
  assert.match(reqLeavingSrc, /const LeavingSoonCard = memo\(function LeavingSoonCard/);
  assert.ok(reqSrc.includes("onHasQueryChange={handleHasQueryChange}"), "Must pass stable handleHasQueryChange to DebouncedSearchInput");
  assert.ok(reqSrc.includes("onCommitQuery={handleCommitQuery}"), "Must pass stable handleCommitQuery to DebouncedSearchInput");
  assert.ok(reqSrc.includes("onClear={handleClearSearch}"), "Must pass stable handleClearSearch to DebouncedSearchInput");
  assert.ok(reqSrc.includes("onRequest={handleCreateRequest}"), "Must pass stable handleCreateRequest to DiscoverSearchSection");
  assert.ok(reqDiscoverSrc.includes("onRequest={onRequest}"), "Must pass stable onRequest to DiscoverCandidateRow");
  assert.ok(!reqDiscoverSrc.includes("onClick={() => void handleCreateRequest(c)}"), "Must not allocate inline onClick arrow function for DiscoverCandidateRow");
  assert.ok(reqLeavingSrc.includes("onRescue={handleRescue}"), "Must pass stable onRescue to LeavingSoonCard");
  assert.ok(!reqLeavingSrc.includes("onRescue={() => void handleRescue(item)}"), "Must not allocate inline onRescue arrow function for LeavingSoonCard");
  assert.ok(reqSrc.includes("<div hidden={searchActive}>"), "Browse list container must stay mounted with hidden attribute while search is active");
  assert.ok(!reqSrc.includes("item={{ ...item, rating_key: rk }}"), "Must not allocate fresh item object literal per card render");
  assert.ok(reqSrc.includes("ratingKey={rk}"), "Must pass primitive ratingKey prop to RequestCard");
  assert.ok(reqSrc.includes("onSearchNow={handleCardSearchNow}"), "Must pass stable handleCardSearchNow");
  assert.ok(reqSrc.includes("onRemoveWatchlist={handleCardRemoveWatchlist}"), "Must pass stable handleCardRemoveWatchlist");
  assert.ok(reqSrc.includes("onOpenActions={handleOpenCardActions}"), "Must pass stable handleOpenCardActions for lifted overflow Sheet");

  // Subtitles.tsx guards
  const subPageStart = subSrc.indexOf("export default function SubtitlesPage()");
  const subPageEnd = subSrc.indexOf("function WaitNote(");
  assert.ok(subPageStart !== -1 && subPageEnd > subPageStart, "SubtitlesPage body boundaries must exist");
  const subPageBody = subSrc.slice(subPageStart, subPageEnd);

  assert.match(subSrc, /const allRequests = useMemo\(\(\) => mine\?\.requests \?\? \[\], \[mine\]\)/);
  assert.match(subSrc, /const \{ countInProgress, countCompleted, countFailed \} = useMemo\(/);
  assert.match(subSrc, /const hasActive = countInProgress > 0;/);
  assert.match(subSrc, /const filteredRequests = useMemo\(/);
  assert.match(subSrc, /const requestable = useMemo\(/);
  assert.match(subSrc, /const redoCandidates = useMemo\(/);
  assert.match(subSrc, /const \{ missingInShow, greekInShow, downloadedInShow \} = useMemo\(/);
  assert.match(subSrc, /const selectedSeasonEpisodes = useMemo\(/);
  assert.match(subSrc, /const downloadedSeasons = useMemo\(/);
  assert.ok(subSrc.includes("<DebouncedSearchInput"), "Subtitles.tsx must use shared DebouncedSearchInput");
  assert.match(subPickerSrc, /const SeasonRow = memo\(function SeasonRow/);
  assert.match(subPickerSrc, /const EpisodeRow = memo\(function EpisodeRow/);
  assert.match(subSrc, /const RequestCard = memo\(function RequestCard/);
  assert.ok(!subPageBody.includes("const [query, setQuery]"), "Live search query state must be isolated inside DebouncedSearchInput");
  assert.ok(!subPageBody.includes("setDiscordMessage"), "Escalation message state must not live in SubtitlesPage");
  assert.ok(!subPageBody.includes("setDiscordSending"), "Escalation sending state must not live in SubtitlesPage");
  assert.ok(!subPageBody.includes("setDiscordError"), "Escalation error state must not live in SubtitlesPage");
  assert.ok(subSrc.includes("onHasQueryChange={handleHasQueryChange}"), "Must pass stable handleHasQueryChange to DebouncedSearchInput");
  assert.ok(subSrc.includes("onCommitQuery={handleCommitQuery}"), "Must pass stable handleCommitQuery to DebouncedSearchInput");
  assert.ok(subSrc.includes("onClear={handleClearSearch}"), "Must pass stable handleClearSearch to DebouncedSearchInput");
  assert.ok(subSrc.includes("onToggleSeason={toggleSeason}"), "Must pass stable toggleSeason to SubtitleLibraryPicker");
  assert.ok(subSrc.includes("onPickScope={pickScope}"), "Must pass stable pickScope to SubtitleLibraryPicker");
  assert.ok(subSrc.includes("onTogglePick={togglePick}"), "Must pass stable togglePick to SubtitleLibraryPicker");
  assert.ok(subPickerSrc.includes("onToggle={onToggleSeason}"), "Must pass stable onToggleSeason to SeasonRow");
  assert.ok(subPickerSrc.includes("onOpen={onPickScope}"), "Must pass stable onPickScope to SeasonRow");
  assert.ok(!subPickerSrc.includes("onToggle={() => toggleSeason("), "Must not allocate inline onToggle arrow function for SeasonRow");
  assert.ok(!subPickerSrc.includes("onOpen={() => pickScope("), "Must not allocate inline onOpen arrow function for SeasonRow");
  assert.ok(subPickerSrc.includes("onToggle={onTogglePick}"), "Must pass stable onTogglePick to EpisodeRow");
  assert.ok(subSrc.includes("onRetry={handleRetryRequest}"), "Must pass stable handleRetryRequest to RequestCard");
  assert.ok(subSrc.includes("onCancel={handleCancelRequest}"), "Must pass stable handleCancelRequest to RequestCard");

  // Motion.tsx & ScrollFadeStrip.tsx guards
  const motionSrc = fs.readFileSync("./src/components/Motion.tsx", "utf-8");
  const stripSrc = fs.readFileSync("./src/components/ScrollFadeStrip.tsx", "utf-8");
  assert.match(motionSrc, /export const StaggerItem = memo\(function StaggerItem/);
  assert.match(stripSrc, /useEffect\(\(\) => \{\s*scheduleUpdateScrollCue\(\);\s*\}, \[scheduleUpdateScrollCue, lang\]\);/);
  assert.ok(!stripSrc.includes("[scheduleUpdateScrollCue, children, lang]"), "ScrollFadeStrip must not depend on children in layout effect");

  // Admin.tsx + extracted tab guards
  const approvalsSrc = fs.readFileSync("./src/pages/admin/ApprovalsTab.tsx", "utf-8");
  const usersSrc = fs.readFileSync("./src/pages/admin/UsersTab.tsx", "utf-8");
  assert.match(adminSrc, /const \[initialCache\] = useState\(\(\) => \(\{[\s\S]*?peekApiCache/);
  assert.ok(!adminSrc.includes("const cachedOverview = peekApiCache"), "Must not call peekApiCache unconditionally in AdminPage render body");
  assert.match(adminSrc, /const \{\s*degradedKeys,\s*degradedNames,\s*approvalsDegraded,\s*downloadsDegraded,\s*streamsDegraded,?\s*\} = useMemo\(/);
  assert.match(adminSrc, /const \{ sectionGroups, tabs, tabIndexByKey \} = useMemo\(/);
  assert.match(adminSrc, /const \{ openEscalationsCount, resolvedEscalationsCount \} = useMemo\(/);
  assert.match(adminSrc, /const filteredEscalations = useMemo\(/);
  assert.match(adminSrc, /const EscalationCard = memo\(function EscalationCard/);
  assert.match(approvalsSrc, /const ApprovalCard = memo\(function ApprovalCard/);
  assert.match(usersSrc, /const UserInviteForm = memo\(function UserInviteForm/);
  assert.match(usersSrc, /const UserRow = memo\(function UserRow/);
  assert.ok(!adminSrc.includes("setApprovalNotes") && !approvalsSrc.includes("setApprovalNotes"), "Approval note state must be isolated inside ApprovalCard");
  assert.ok(!adminSrc.includes("setReplies"), "Escalation reply state must be isolated inside EscalationCard");
  assert.ok(!adminSrc.includes("onReplyChange={handleReplyChange}"), "AdminPage must not pass parent onReplyChange to EscalationCard");
  assert.ok(adminSrc.includes("draftsRef={replyDraftsRef}"), "AdminPage must pass stable replyDraftsRef to EscalationCard");
  assert.ok(adminSrc.includes("onUpdateStatus={handleUpdateEscalation}"), "Must pass stable handleUpdateEscalation to EscalationCard");
  assert.ok(approvalsSrc.includes("onApprove={handleApproveItem}"), "Must pass stable handleApproveItem to ApprovalCard");
  assert.ok(approvalsSrc.includes("onRequestReject={handleRequestRejectApproval}"), "Must pass stable handleRequestRejectApproval to ApprovalCard");
  assert.ok(adminSrc.includes("onToggleLibrary={toggleLibrary}"), "Must pass stable toggleLibrary to UsersTab");
  assert.ok(usersSrc.includes("onToggleLibrary={onToggleLibrary}"), "Must pass stable onToggleLibrary to UserInviteForm");
  assert.ok(usersSrc.includes("onToggleCanRequest={handleToggleCanRequest}"), "Must pass stable handleToggleCanRequest to UserRow");
  assert.ok(!adminSrc.includes("[replies, t, loadOverview]"), "updateEscalation must not depend on replies state");
});

function createMinimalDom() {
  class StubElement {
    constructor(tag) {
      this.tagName = tag.toUpperCase();
      this.nodeName = this.tagName;
      this.nodeType = 1;
      this.children = [];
      this.childNodes = this.children;
      this.parentNode = null;
      this.style = {};
      this.attributes = new Map();
      this._value = "";
      this.defaultValue = "";
      this.disabled = false;
    }
    get firstChild() {
      return this.children[0] ?? null;
    }
    get value() {
      return this._value;
    }
    set value(v) {
      this._value = v == null ? "" : String(v);
    }
    get textContent() {
      return this.children.map((c) => c.textContent ?? c.nodeValue ?? "").join("");
    }
    set textContent(val) {
      this.children.length = 0;
      if (val !== "" && val != null) {
        const text = new StubTextNode(val);
        text.parentNode = this;
        text.ownerDocument = this.ownerDocument;
        this.children.push(text);
      }
    }
    appendChild(child) {
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    insertBefore(child, ref) {
      child.parentNode = this;
      const idx = ref ? this.children.indexOf(ref) : -1;
      if (idx === -1) this.children.push(child);
      else this.children.splice(idx, 0, child);
      return child;
    }
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx !== -1) this.children.splice(idx, 1);
      child.parentNode = null;
      return child;
    }
    setAttribute(name, val) {
      this.attributes.set(name, String(val));
    }
    removeAttribute(name) {
      this.attributes.delete(name);
    }
    getAttribute(name) {
      return this.attributes.get(name) ?? null;
    }
    addEventListener() {}
    removeEventListener() {}
  }

  class StubTextNode {
    constructor(text) {
      this.nodeType = 3;
      this.nodeValue = String(text);
      this.parentNode = null;
    }
  }

  const stubDocument = {
    nodeType: 9,
    documentElement: { lang: "en" },
    body: new StubElement("body"),
    activeElement: null,
    createElement(tag) {
      const el = new StubElement(tag);
      el.ownerDocument = stubDocument;
      return el;
    },
    createElementNS(_ns, tag) {
      const el = new StubElement(tag);
      el.ownerDocument = stubDocument;
      return el;
    },
    createTextNode(text) {
      const node = new StubTextNode(text);
      node.ownerDocument = stubDocument;
      return node;
    },
    addEventListener() {},
    removeEventListener() {},
  };

  class StubIFrameElement extends StubElement {}

  const stubWindow = {
    document: stubDocument,
    HTMLElement: StubElement,
    HTMLIFrameElement: StubIFrameElement,
    addEventListener() {},
    removeEventListener() {},
    requestAnimationFrame: (cb) => setTimeout(cb, 0),
    cancelAnimationFrame: (id) => clearTimeout(id),
  };
  stubDocument.defaultView = stubWindow;
  return { stubDocument, stubWindow, StubElement, StubIFrameElement };
}

function findNodes(root, predicate, out = []) {
  if (!root) return out;
  if (predicate(root)) out.push(root);
  if (Array.isArray(root.children)) {
    for (const child of root.children) findNodes(child, predicate, out);
  }
  return out;
}

function getText(node) {
  if (!node) return "";
  if (node.nodeType === 3) return node.nodeValue ?? "";
  if (!Array.isArray(node.children)) return "";
  return node.children.map(getText).join("");
}

function getReactProps(node) {
  const key = Object.keys(node).find((k) => k.startsWith("__reactProps$"));
  return key ? node[key] : null;
}

test("EscalationCard isolates reply typing from parent renders while preserving drafts across filter switches and failed submits", async () => {
  const { createRoot } = await import("react-dom/client");
  // Other suites in this file can load the real i18n instance; pin English and
  // accept either the raw key or its English label.
  const { default: i18nInstance } = await server.ssrLoadModule("./src/i18n.ts");
  if (i18nInstance?.changeLanguage) await i18nInstance.changeLanguage("en");
  const hasLabel = (text, key) =>
    text.includes(key) || Boolean(i18nInstance?.t && text.includes(i18nInstance.t(key)));
  const { act, useCallback, useMemo, useRef, useState } = React;
  const dom = createMinimalDom();

  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevHTMLElement = globalThis.HTMLElement;
  const prevHTMLIFrameElement = globalThis.HTMLIFrameElement;
  const prevActEnv = globalThis.IS_REACT_ACT_ENVIRONMENT;

  globalThis.window = dom.stubWindow;
  globalThis.document = dom.stubDocument;
  globalThis.HTMLElement = dom.StubElement;
  globalThis.HTMLIFrameElement = dom.StubIFrameElement;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;

  const container = dom.stubDocument.createElement("div");
  const root = createRoot(container);

  try {
    let parentRenderCount = 0;
    let setFilterExternal = null;
    let nextSubmitSucceeds = true;
    const submitCalls = [];

    const initialItems = [
      {
        id: 101,
        user: "alice",
        summary: "Playback buffering on Apple TV",
        status: "open",
        created_at: "2026-03-15T14:30:00.000Z",
        admin_reply: null,
        replied_at: null,
        context: { sessions: [] },
      },
      {
        id: 102,
        user: "bob",
        summary: "Subtitles out of sync",
        status: "open",
        created_at: "2026-03-15T15:00:00.000Z",
        admin_reply: null,
        replied_at: null,
        context: { sessions: [] },
      },
    ];

    let exposedDraftsRef = null;

    function AdminPageHarness() {
      parentRenderCount += 1;
      const [filter, setFilter] = useState("open");
      const [escalations, setEscalations] = useState(initialItems);
      const replyDraftsRef = useRef({});
      exposedDraftsRef = replyDraftsRef;
      setFilterExternal = setFilter;

      const filteredEscalations = useMemo(() => {
        if (filter === "open") return escalations.filter((e) => e.status !== "resolved");
        if (filter === "resolved") return escalations.filter((e) => e.status === "resolved");
        return escalations;
      }, [escalations, filter]);

      const handleUpdateEscalation = useCallback(async (id, status, reply) => {
        const replyText = reply.trim();
        submitCalls.push({ id, status, reply: replyText || undefined });
        if (!nextSubmitSucceeds) {
          return false;
        }
        setEscalations((prev) =>
          prev.map((e) =>
            e.id === id
              ? { ...e, status, admin_reply: replyText || e.admin_reply }
              : e,
          ),
        );
        delete replyDraftsRef.current[id];
        return true;
      }, []);

      return React.createElement(
        "div",
        null,
        filteredEscalations.map((item) =>
          React.createElement(EscalationCard, {
            key: item.id,
            item,
            lang: "en",
            draftsRef: replyDraftsRef,
            saving: false,
            onUpdateStatus: handleUpdateEscalation,
          }),
        ),
      );
    }

    await act(async () => {
      root.render(React.createElement(AdminPageHarness));
    });

    assert.strictEqual(parentRenderCount, 1, "Initial mount renders parent once");

    const getTextareas = () => findNodes(container, (n) => n.tagName === "TEXTAREA");
    const getButtons = () => findNodes(container, (n) => n.tagName === "BUTTON");

    assert.strictEqual(getTextareas().length, 2, "Both open escalation cards render textareas");
    assert.ok(
      hasLabel(getText(getButtons()[0]), "admin.markResolved"),
      "Resolve button shows markResolved when reply is empty",
    );

    // 1. Type multiple keystrokes into the first EscalationCard — parent render count must stay flat
    for (const draft of ["F", "Fi", "Fix", "Fixed", "Fixed the transcode profile"]) {
      await act(async () => {
        const textarea = getTextareas()[0];
        getReactProps(textarea).onChange({ target: { value: draft } });
      });
    }

    assert.strictEqual(
      parentRenderCount,
      1,
      "Typing in EscalationCard must NOT trigger AdminPage re-renders",
    );
    assert.strictEqual(getTextareas()[0].value, "Fixed the transcode profile");
    assert.strictEqual(exposedDraftsRef.current[101], "Fixed the transcode profile");

    // Verify resolve button switches label when reply is non-empty
    assert.ok(
      hasLabel(getText(getButtons()[0]), "admin.sendReplyAndResolve"),
      "Resolve button switches to sendReplyAndResolve when reply is non-empty",
    );

    // 2. Switch filter to 'resolved' (unmounts card 101) and back to 'open' (remounts card 101)
    await act(async () => {
      setFilterExternal("resolved");
    });
    assert.strictEqual(getTextareas().length, 0, "Open cards unmount under resolved filter");
    assert.strictEqual(
      exposedDraftsRef.current[101],
      "Fixed the transcode profile",
      "Draft stays in replyDraftsRef while unmounted",
    );

    await act(async () => {
      setFilterExternal("open");
    });
    assert.strictEqual(
      getTextareas()[0].value,
      "Fixed the transcode profile",
      "Draft is restored when EscalationCard remounts after filter switch",
    );

    // 3. Failed submit must preserve both local textarea value and replyDraftsRef
    nextSubmitSucceeds = false;
    await act(async () => {
      await getReactProps(getButtons()[0]).onClick({ currentTarget: null });
    });
    assert.strictEqual(submitCalls.length, 1);
    assert.deepStrictEqual(submitCalls[0], {
      id: 101,
      status: "resolved",
      reply: "Fixed the transcode profile",
    });
    assert.strictEqual(
      getTextareas()[0].value,
      "Fixed the transcode profile",
      "Local reply draft must be preserved after failed submit",
    );
    assert.strictEqual(
      exposedDraftsRef.current[101],
      "Fixed the transcode profile",
      "replyDraftsRef must be preserved after failed submit",
    );

    // 4. Successful acknowledge keeps card mounted under 'open' filter and clears local reply + ref
    nextSubmitSucceeds = true;
    await act(async () => {
      // Second button in card 101 is Acknowledge
      await getReactProps(getButtons()[1]).onClick({ currentTarget: null });
    });
    assert.strictEqual(submitCalls.length, 2);
    assert.deepStrictEqual(submitCalls[1], {
      id: 101,
      status: "acknowledged",
      reply: "Fixed the transcode profile",
    });
    assert.strictEqual(
      getTextareas()[0].value,
      "",
      "Local reply must clear after successful acknowledge while card stays mounted",
    );
    assert.strictEqual(
      exposedDraftsRef.current[101],
      undefined,
      "replyDraftsRef must delete entry after successful acknowledge",
    );

    // 5. Type a draft on card 102 and resolve it under 'open' filter (card unmounts) — ref must still be deleted
    const rendersBeforeCard2Type = parentRenderCount;
    await act(async () => {
      getReactProps(getTextareas()[1]).onChange({ target: { value: "Resynced subs" } });
    });
    assert.strictEqual(
      parentRenderCount,
      rendersBeforeCard2Type,
      "Typing in sibling EscalationCard must not re-render parent",
    );
    assert.strictEqual(exposedDraftsRef.current[102], "Resynced subs");

    // Card 101 is now acknowledged (1 button: Resolve), so card 102's Resolve button is index 1
    await act(async () => {
      await getReactProps(getButtons()[1]).onClick({ currentTarget: null });
    });
    assert.strictEqual(
      exposedDraftsRef.current[102],
      undefined,
      "replyDraftsRef must delete entry after successful resolve even when card unmounts",
    );
  } finally {
    try {
      await act(async () => {
        root.unmount();
      });
    } catch {
      // Ignore unmount cleanup errors if the test body threw during render
    }
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.HTMLElement = prevHTMLElement;
    globalThis.HTMLIFrameElement = prevHTMLIFrameElement;
    globalThis.IS_REACT_ACT_ENVIRONMENT = prevActEnv;
  }
});
