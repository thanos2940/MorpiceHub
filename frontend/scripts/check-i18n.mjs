import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const localesDir = path.join(root, "src/locales");

function collectJsonCatalog(obj, localeLabel, failures, prefix = "", map = new Map()) {
  for (const [name, value] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${name}` : name;
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      map.set(key, { kind: "object" });
      collectJsonCatalog(value, localeLabel, failures, key, map);
    } else if (typeof value === "string") {
      if (value.trim().length === 0) {
        failures.push(`[${localeLabel}] Empty translation string for "${key}"`);
      }
      if (map.has(key)) {
        failures.push(`[${localeLabel}] Duplicate key "${key}" across locale chunks`);
      }
      map.set(key, { kind: "leaf", value });
    } else {
      failures.push(`[${localeLabel}] Non-string leaf value for "${key}"`);
    }
  }
  return map;
}

function loadLocaleDir(lang, failures) {
  const dir = path.join(localesDir, lang);
  if (!fs.existsSync(dir)) {
    failures.push(`Missing locale directory: src/locales/${lang}`);
    return { files: [], map: new Map() };
  }
  const files = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort();
  if (files.length === 0) {
    failures.push(`No JSON locale files found in src/locales/${lang}`);
  }
  const map = new Map();
  for (const file of files) {
    const fullPath = path.join(dir, file);
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(fullPath, "utf8"));
    } catch (err) {
      failures.push(`[${lang}/${file}] Invalid JSON: ${err.message}`);
      continue;
    }
    collectJsonCatalog(parsed, `${lang}/${file}`, failures, "", map);
  }
  return { files, map };
}

const failures = [];
const en = loadLocaleDir("en", failures);
const el = loadLocaleDir("el", failures);

if (JSON.stringify(en.files) !== JSON.stringify(el.files)) {
  failures.push(
    `Locale chunk file mismatch: en=[${en.files.join(", ")}] vs el=[${el.files.join(", ")}]`,
  );
}

let enLeafCount = 0;
let elLeafCount = 0;

for (const [key, entry] of en.map.entries()) {
  if (entry.kind === "leaf") enLeafCount++;
  const counterpart = el.map.get(key);
  if (!counterpart) {
    failures.push(`Missing in el: "${key}"`);
  } else if (counterpart.kind !== entry.kind) {
    failures.push(`Structure mismatch for "${key}": en is ${entry.kind}, el is ${counterpart.kind}`);
  }
}

for (const [key, entry] of el.map.entries()) {
  if (entry.kind === "leaf") elLeafCount++;
  if (!en.map.has(key)) {
    failures.push(`Extra key in el (missing in en): "${key}"`);
  }
}

if (failures.length > 0) {
  console.error("i18n key parity check FAILED:");
  for (const msg of failures) {
    console.error(`  - ${msg}`);
  }
  process.exit(1);
}

console.log(`i18n key parity check passed: ${enLeafCount} EN keys match ${elLeafCount} EL keys across ${en.files.length} chunks.`);
