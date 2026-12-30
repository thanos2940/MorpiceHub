import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createServer } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.resolve(__dirname, "../src");

const server = await createServer({
  server: { middlewareMode: true },
  appType: "custom",
  logLevel: "silent",
});
const { formatShortDate } = await server.ssrLoadModule("./src/utils/dateFormat.ts");
test.after(() => server.close());

test("formatShortDate returns null for null, undefined, and empty string", () => {
  assert.equal(formatShortDate(null, "en"), null);
  assert.equal(formatShortDate(undefined, "en"), null);
  assert.equal(formatShortDate("", "en"), null);
  assert.equal(formatShortDate("", "el"), null);
  assert.equal(formatShortDate(null, "el-GR"), null);
});

test("formatShortDate returns raw input unchanged when date string is invalid", () => {
  assert.equal(formatShortDate("not-a-date", "en"), "not-a-date");
  assert.equal(formatShortDate("invalid-date", "el"), "invalid-date");
  assert.equal(formatShortDate("soon", "el-GR"), "soon");
});

test("formatShortDate formats valid dates for en, el, and el-GR locales", () => {
  const iso = "2026-06-15T12:00:00Z";
  const parsed = new Date(iso);
  const expectedEn = parsed.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
  });
  const expectedEl = parsed.toLocaleDateString("el-GR", {
    month: "short",
    day: "numeric",
  });

  assert.equal(formatShortDate(iso, "en"), expectedEn);
  assert.equal(formatShortDate(iso, "en-US"), expectedEn);
  assert.equal(formatShortDate(iso, "el"), expectedEl);
  assert.equal(formatShortDate(iso, "el-GR"), expectedEl);
  assert.equal(formatShortDate(iso, "en"), "Jun 15");
});

test("shared formatShortDate replaces local duplicates across all four frontend modules", () => {
  const modules = [
    "components/chat/ChatListWidgets.tsx",
    "components/ChatConfirmationCards.tsx",
    "components/QuotaMeterRow.tsx",
    "pages/requests/QuotaAlerts.tsx",
  ];
  for (const relPath of modules) {
    const source = fs.readFileSync(path.join(srcDir, relPath), "utf8");
    assert.match(
      source,
      /import\s*\{\s*formatShortDate\s*\}\s*from\s*["'](?:\.\.\/)+utils\/dateFormat["']/,
      `${relPath} should import formatShortDate from utils/dateFormat`,
    );
    assert.doesNotMatch(
      source,
      /function\s+(formatShortDate|formatConfirmResetDate|formatResetDate|formatQuotaResetDate)\b/,
      `${relPath} should not define a local short-date helper`,
    );
  }
});
