import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createServer } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.resolve(__dirname, "../src");

// i18n.ts calls syncDocumentLang at import time.
if (!globalThis.document) {
  globalThis.document = { documentElement: { lang: "en" } };
}

const server = await createServer({
  server: { middlewareMode: true },
  appType: "custom",
  logLevel: "silent",
});
const i18nMod = await server.ssrLoadModule("./src/i18n.ts");
const i18n = i18nMod.default;
test.after(() => server.close());

function flattenKeys(obj, prefix = "", out = new Map()) {
  for (const [k, v] of Object.entries(obj)) {
    const full = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === "object" && !Array.isArray(v)) {
      flattenKeys(v, full, out);
    } else {
      out.set(full, v);
    }
  }
  return out;
}

function walkTsFiles(dir, files = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkTsFiles(full, files);
    } else if (entry.isFile() && /\.(ts|tsx)$/.test(entry.name)) {
      files.push(full);
    }
  }
  return files;
}

/**
 * Extract all static string-literal keys passed to `t(...)` or `i18n.t(...)`
 * across `frontend/src/`.
 */
function extractStaticTKeys(filePath) {
  const source = fs.readFileSync(filePath, "utf8");
  const matches = [];
  // Matches `t("key.path"` or `t('key.path'` or `i18n.t("key.path"`, allowing multiline whitespace.
  const re = /(?:^|[^A-Za-z0-9_$])(?:i18n\.)?t\(\s*(["'])([A-Za-z0-9_.-]+)\1/gm;
  let m;
  while ((m = re.exec(source)) !== null) {
    const key = m[2];
    const line = source.slice(0, m.index).split("\n").length;
    matches.push({ key, line, file: path.relative(SRC_DIR, filePath) });
  }
  return matches;
}

function loadSplitLocale(lang) {
  const dir = path.join(SRC_DIR, "locales", lang);
  const out = new Map();
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort()) {
    const parsed = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
    flattenKeys(parsed, "", out);
  }
  return out;
}

const enKeys = loadSplitLocale("en");
const elKeys = loadSplitLocale("el");

test("EN and EL translation catalogs have 100% key parity and non-empty strings", () => {
  const missingInEl = [...enKeys.keys()].filter((k) => !elKeys.has(k));
  const missingInEn = [...elKeys.keys()].filter((k) => !enKeys.has(k));

  assert.deepEqual(missingInEl, [], `Keys present in EN but missing in EL: ${missingInEl.join(", ")}`);
  assert.deepEqual(missingInEn, [], `Keys present in EL but missing in EN: ${missingInEn.join(", ")}`);

  const emptyEn = [...enKeys.entries()].filter(([, v]) => typeof v !== "string" || v.trim() === "");
  const emptyEl = [...elKeys.entries()].filter(([, v]) => typeof v !== "string" || v.trim() === "");
  assert.deepEqual(emptyEn, [], `Empty EN values: ${emptyEn.map(([k]) => k).join(", ")}`);
  assert.deepEqual(emptyEl, [], `Empty EL values: ${emptyEl.map(([k]) => k).join(", ")}`);
});

test("every static t() key across frontend/src exists in both EN and EL catalogs", () => {
  const files = walkTsFiles(SRC_DIR);
  const missing = [];

  for (const file of files) {
    for (const ref of extractStaticTKeys(file)) {
      const hasEn = enKeys.has(ref.key) || enKeys.has(`${ref.key}_other`);
      const hasEl = elKeys.has(ref.key) || elKeys.has(`${ref.key}_other`);
      if (!hasEn || !hasEl) {
        missing.push(
          `${ref.file}:${ref.line} -> "${ref.key}" (en=${hasEn}, el=${hasEl})`,
        );
      }
    }
  }

  assert.deepEqual(
    missing,
    [],
    `Found missing i18n keys referenced in frontend/src:\n${missing.join("\n")}`,
  );
});
