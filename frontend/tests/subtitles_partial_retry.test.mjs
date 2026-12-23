import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createServer } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FRONTEND_ROOT = path.resolve(__dirname, "..");

if (!globalThis.document) {
  globalThis.document = { documentElement: { lang: "en" } };
}
if (!globalThis.window) {
  globalThis.window = {
    location: { pathname: "/", origin: "http://localhost" },
    addEventListener() {},
    removeEventListener() {},
  };
}

const server = await createServer({
  server: { middlewareMode: true },
  appType: "custom",
  logLevel: "silent",
});
const subtitlesMod = await server.ssrLoadModule("./src/pages/Subtitles.tsx");
const { isRetryableFailureStatus } = subtitlesMod;

test.after(() => server.close());

test("isRetryableFailureStatus returns true for retryable failure statuses including partial and false otherwise", () => {
  assert.equal(typeof isRetryableFailureStatus, "function");

  for (const status of ["failed", "errored", "unavailable", "partial"]) {
    assert.equal(
      isRetryableFailureStatus(status),
      true,
      `Expected isRetryableFailureStatus("${status}") to be true`,
    );
  }

  for (const status of ["paused", "completed", "in_progress", "cancelled"]) {
    assert.equal(
      isRetryableFailureStatus(status),
      false,
      `Expected isRetryableFailureStatus("${status}") to be false`,
    );
  }
});

test("Subtitles.tsx shares isRetryableFailureStatus across activeSheetIsFailure and RequestCard while keeping partial out of hard-failure danger styling", () => {
  const src = fs.readFileSync(path.join(FRONTEND_ROOT, "src/pages/Subtitles.tsx"), "utf8");

  assert.match(
    src,
    /const\s+PROBLEM_STATUSES\s*=\s*new\s+Set\(\[\.\.\.RETRYABLE_FAILURE_STATUSES,\s*"paused"\]\)/,
    "PROBLEM_STATUSES should be built from RETRYABLE_FAILURE_STATUSES plus paused",
  );
  assert.match(
    src,
    /const\s+activeSheetIsFailure\s*=\s*Boolean\(\s*activeSheetRequest\s*&&\s*isRetryableFailureStatus\(activeSheetRequest\.status\),?\s*\)/,
    "activeSheetIsFailure must call isRetryableFailureStatus(activeSheetRequest.status)",
  );
  assert.match(
    src,
    /const\s+isFailure\s*=\s*isRetryableFailureStatus\(request\.status\)/,
    "RequestCard must compute isFailure via isRetryableFailureStatus(request.status)",
  );
  assert.match(
    src,
    /const\s+isHardFailure\s*=\s*isFailure\s*&&\s*request\.status\s*!==\s*"partial"/,
    "RequestCard must keep a separate hard-failure check excluding partial for danger styling",
  );
});
