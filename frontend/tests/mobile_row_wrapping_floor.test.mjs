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

function hasClass(classList, token) {
  return classList.split(/\s+/).includes(token);
}

function sliceBetween(src, startMarker, endMarker, label) {
  const start = src.indexOf(startMarker);
  assert.notEqual(start, -1, `Could not locate start marker for ${label}: ${startMarker}`);
  const end = endMarker ? src.indexOf(endMarker, start + startMarker.length) : src.length;
  assert.notEqual(end, -1, `Could not locate end marker for ${label}: ${endMarker}`);
  return src.slice(start, end);
}

test("index.css defines shared .row-wrap and .row-wrap-body primitives with 11rem title floor", () => {
  const cssSrc = readSrc("index.css");

  const rowWrapMatch = cssSrc.match(/\.row-wrap\s*\{\s*@apply\s+([^;]+);/);
  assert.ok(rowWrapMatch, "index.css must define .row-wrap utility rule");
  const rowWrapClasses = rowWrapMatch[1];
  for (const required of [
    "flex",
    "min-w-0",
    "flex-1",
    "flex-wrap",
    "justify-between",
    "gap-x-3",
    "gap-y-1.5",
    "sm:flex-nowrap",
  ]) {
    assert.ok(
      hasClass(rowWrapClasses, required),
      `.row-wrap must include "${required}", got: ${rowWrapClasses}`,
    );
  }

  const rowWrapBodyMatch = cssSrc.match(/\.row-wrap-body\s*\{\s*@apply\s+([^;]+);/);
  assert.ok(rowWrapBodyMatch, "index.css must define .row-wrap-body utility rule");
  const rowWrapBodyClasses = rowWrapBodyMatch[1];
  for (const required of ["min-w-[min(100%,11rem)]", "flex-1"]) {
    assert.ok(
      hasClass(rowWrapBodyClasses, required),
      `.row-wrap-body must include "${required}", got: ${rowWrapBodyClasses}`,
    );
  }
  assert.ok(
    !hasClass(rowWrapBodyClasses, "min-w-0"),
    `.row-wrap-body must not use bare "min-w-0", got: ${rowWrapBodyClasses}`,
  );
});

test("SubtitleLibraryPicker.tsx SeasonRow and EpisodeRow use .row-wrap and .row-wrap-body without bare min-w-0 flex-1", () => {
  const src = readSrc("pages/subtitles/SubtitleLibraryPicker.tsx");

  const seasonBlock = sliceBetween(
    src,
    "const SeasonRow = memo(",
    "const EpisodeRow = memo(",
    "SeasonRow",
  );
  const seasonPair = seasonBlock.match(
    /<span className="([^"]*row-wrap[^"]*)">\s*<span className="([^"]*)">/,
  );
  assert.ok(seasonPair, "SeasonRow must wrap its text column and badge inside a .row-wrap container");
  assert.ok(hasClass(seasonPair[1], "row-wrap"), `SeasonRow container must use row-wrap, got: ${seasonPair[1]}`);
  assert.ok(hasClass(seasonPair[1], "items-center"), `SeasonRow container must use items-center, got: ${seasonPair[1]}`);
  assert.ok(hasClass(seasonPair[2], "row-wrap-body"), `SeasonRow text column must use row-wrap-body, got: ${seasonPair[2]}`);
  assert.ok(!hasClass(seasonPair[2], "min-w-0"), `SeasonRow text column must not pair row-wrap with bare min-w-0, got: ${seasonPair[2]}`);

  const episodeBlock = sliceBetween(
    src,
    "const EpisodeRow = memo(",
    "export interface SubtitleLibraryPickerProps",
    "EpisodeRow",
  );
  const episodePair = episodeBlock.match(
    /<span className="([^"]*row-wrap[^"]*)">\s*<span className="([^"]*)">/,
  );
  assert.ok(episodePair, "EpisodeRow must wrap its text column and StateBadge inside a .row-wrap container");
  assert.ok(hasClass(episodePair[1], "row-wrap"), `EpisodeRow container must use row-wrap, got: ${episodePair[1]}`);
  assert.ok(hasClass(episodePair[1], "items-center"), `EpisodeRow container must use items-center, got: ${episodePair[1]}`);
  assert.ok(hasClass(episodePair[2], "row-wrap-body"), `EpisodeRow text column must use row-wrap-body, got: ${episodePair[2]}`);
  assert.ok(!hasClass(episodePair[2], "min-w-0"), `EpisodeRow text column must not pair row-wrap with bare min-w-0, got: ${episodePair[2]}`);
});

test("ChatMediaStatusWidgets.tsx DownloadsWidget and ChatListWidgets.tsx PlaybackHistoryWidget use .row-wrap items-start and .row-wrap-body", () => {
  const downloadsSrc = readSrc("components/chat/ChatMediaStatusWidgets.tsx");

  const downloadsBlock = sliceBetween(
    downloadsSrc,
    "export function DownloadsWidget(",
    "export default function ChatMediaStatusWidget(",
    "DownloadsWidget",
  );
  const downloadsPair = downloadsBlock.match(
    /<div className="([^"]*)">\s*<p className="([^"]*)" title=\{item\.title\}>/,
  );
  assert.ok(downloadsPair, "DownloadsWidget must render a title row header above the download item");
  assert.ok(hasClass(downloadsPair[1], "row-wrap"), `DownloadsWidget header must use row-wrap, got: ${downloadsPair[1]}`);
  assert.ok(hasClass(downloadsPair[1], "items-start"), `DownloadsWidget header must use items-start, got: ${downloadsPair[1]}`);
  assert.ok(hasClass(downloadsPair[2], "row-wrap-body"), `DownloadsWidget title must use row-wrap-body, got: ${downloadsPair[2]}`);
  assert.ok(!hasClass(downloadsPair[2], "min-w-0"), `DownloadsWidget title must not use bare min-w-0, got: ${downloadsPair[2]}`);

  const listSrc = readSrc("components/chat/ChatListWidgets.tsx");
  const playbackHistoryBlock = sliceBetween(
    listSrc,
    "export function PlaybackHistoryWidget(",
    "export default function ChatListWidget(",
    "PlaybackHistoryWidget",
  );
  const playbackPair = playbackHistoryBlock.match(
    /<div className="([^"]*)">\s*<p className="([^"]*)" title=\{item\.title\}>/,
  );
  assert.ok(playbackPair, "PlaybackHistoryWidget must render a title row header for each watched item");
  assert.ok(hasClass(playbackPair[1], "row-wrap"), `PlaybackHistoryWidget header must use row-wrap, got: ${playbackPair[1]}`);
  assert.ok(hasClass(playbackPair[1], "items-start"), `PlaybackHistoryWidget header must use items-start, got: ${playbackPair[1]}`);
  assert.ok(hasClass(playbackPair[2], "row-wrap-body"), `PlaybackHistoryWidget title must use row-wrap-body, got: ${playbackPair[2]}`);
  assert.ok(!hasClass(playbackPair[2], "min-w-0"), `PlaybackHistoryWidget title must not use bare min-w-0, got: ${playbackPair[2]}`);
});

test("AdminStatusWidgets.tsx AdminSessionsWidget uses .row-wrap items-start and .row-wrap-body", () => {
  const src = readSrc("components/chat/AdminStatusWidgets.tsx");

  const sessionsBlock = sliceBetween(
    src,
    "export function AdminSessionsWidget(",
    "export function AdminHealthWidget(",
    "AdminSessionsWidget",
  );
  const sessionsPair = sessionsBlock.match(
    /<div className="([^"]*row-wrap[^"]*)">\s*<div className="([^"]*)">\s*<p className="[^"]*" title=\{streamTitle\}>/,
  );
  assert.ok(sessionsPair, "AdminSessionsWidget must wrap its stream title block and transcoding pill in .row-wrap");
  assert.ok(hasClass(sessionsPair[1], "row-wrap"), `AdminSessionsWidget header must use row-wrap, got: ${sessionsPair[1]}`);
  assert.ok(hasClass(sessionsPair[1], "items-start"), `AdminSessionsWidget header must use items-start, got: ${sessionsPair[1]}`);
  assert.ok(hasClass(sessionsPair[2], "row-wrap-body"), `AdminSessionsWidget title block must use row-wrap-body, got: ${sessionsPair[2]}`);
  assert.ok(!hasClass(sessionsPair[2], "min-w-0"), `AdminSessionsWidget title block must not use bare min-w-0, got: ${sessionsPair[2]}`);
});
