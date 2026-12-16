import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(frontendRoot, "..");

function parseArgs(argv) {
  let i18nFile = null;
  let localesDir = path.join(frontendRoot, "src/locales");
  let srcDir = path.join(frontendRoot, "src");
  let toolsFile = path.join(repoRoot, "backend/app/agent/tools.py");
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--i18n-file" && argv[i + 1]) {
      i18nFile = path.resolve(argv[i + 1]);
      i += 1;
    } else if (argv[i] === "--locales-dir" && argv[i + 1]) {
      localesDir = path.resolve(argv[i + 1]);
      i += 1;
    } else if (argv[i] === "--src-dir" && argv[i + 1]) {
      srcDir = path.resolve(argv[i + 1]);
      i += 1;
    } else if (argv[i] === "--tools-file" && argv[i + 1]) {
      toolsFile = path.resolve(argv[i + 1]);
      i += 1;
    }
  }
  return { i18nFile, localesDir, srcDir, toolsFile };
}

function extractObjectLiteral(source, anchor) {
  const anchorIdx = source.indexOf(anchor);
  if (anchorIdx === -1) {
    throw new Error(`Could not find '${anchor}' in i18n file`);
  }
  const braceStart = source.indexOf("{", anchorIdx);
  if (braceStart === -1) {
    throw new Error(`Could not find opening '{' after '${anchor}'`);
  }

  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let inLineComment = false;
  let inBlockComment = false;
  let escaped = false;

  for (let i = braceStart; i < source.length; i += 1) {
    const ch = source[i];
    const next = source[i + 1];

    if (inLineComment) {
      if (ch === "\n") inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (inSingle) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inTemplate) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === "`") inTemplate = false;
      continue;
    }

    if (ch === "/" && next === "/") {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i += 1;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === "`") {
      inTemplate = true;
      continue;
    }

    if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return source.slice(braceStart, i + 1);
      }
    }
  }

  throw new Error(`Unbalanced braces while parsing '${anchor}'`);
}

function flattenDictionary(obj, prefix = "", out = new Map()) {
  for (const [key, value] of Object.entries(obj)) {
    const fullKey = prefix ? `${prefix}.${key}` : key;
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      flattenDictionary(value, fullKey, out);
    } else {
      out.set(fullKey, value);
    }
  }
  return out;
}

function walkTsFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkTsFiles(fullPath, out);
    } else if (/\.(ts|tsx)$/.test(entry.name) && entry.name !== "i18n.ts") {
      out.push(fullPath);
    }
  }
  return out;
}

function stripComments(source) {
  let result = "";
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let inLineComment = false;
  let inBlockComment = false;
  let escaped = false;

  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    const next = source[i + 1];

    if (inLineComment) {
      if (ch === "\n") {
        inLineComment = false;
        result += ch;
      }
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i += 1;
      } else if (ch === "\n") {
        result += "\n";
      }
      continue;
    }
    if (inSingle) {
      result += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      result += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inTemplate) {
      result += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === "`") inTemplate = false;
      continue;
    }

    if (ch === "/" && next === "/") {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i += 1;
      continue;
    }
    if (ch === "'") inSingle = true;
    else if (ch === '"') inDouble = true;
    else if (ch === "`") inTemplate = true;
    result += ch;
  }
  return result;
}

function hasKeyOrPlural(keyMap, key) {
  return keyMap.has(key) || keyMap.has(`${key}_one`) || keyMap.has(`${key}_other`);
}

function loadLocaleJsonDir(localesDir, lang) {
  const dir = path.join(localesDir, lang);
  const out = new Map();
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort()) {
    const parsed = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
    flattenDictionary(parsed, "", out);
  }
  return out;
}

function main() {
  const { i18nFile, localesDir, srcDir, toolsFile } = parseArgs(process.argv.slice(2));
  const failures = [];

  // 1. Load en and el dictionaries from split JSON locale files (or legacy --i18n-file)
  let enKeys;
  let elKeys;
  if (i18nFile) {
    const i18nSource = fs.readFileSync(i18nFile, "utf8");
    const enLiteral = extractObjectLiteral(i18nSource, "const en =");
    const elLiteral = extractObjectLiteral(i18nSource, "const el");
    const enObj = new Function(`return (${enLiteral});`)();
    const elObj = new Function(`return (${elLiteral});`)();
    enKeys = flattenDictionary(enObj);
    elKeys = flattenDictionary(elObj);
  } else {
    enKeys = loadLocaleJsonDir(localesDir, "en");
    elKeys = loadLocaleJsonDir(localesDir, "el");
  }

  // 2. Check EN <-> EL key parity and non-empty strings
  for (const [key, val] of enKeys.entries()) {
    if (!elKeys.has(key)) {
      failures.push(`Locale parity mismatch: key '${key}' exists in 'en' but is missing in 'el'`);
    }
    if (typeof val !== "string" || val.trim().length === 0) {
      failures.push(`Empty or non-string translation value in 'en' for key '${key}'`);
    }
  }
  for (const [key, val] of elKeys.entries()) {
    if (!enKeys.has(key)) {
      failures.push(`Locale parity mismatch: key '${key}' exists in 'el' but is missing in 'en'`);
    }
    if (typeof val !== "string" || val.trim().length === 0) {
      failures.push(`Empty or non-string translation value in 'el' for key '${key}'`);
    }
  }

  // 3. Scan static t("...") / i18n.t("...") calls across frontend/src
  const tsFiles = walkTsFiles(srcDir);
  const staticCallRe = /(?:^|[^A-Za-z0-9_$.])(?:i18n\.)?t\(\s*["']([A-Za-z0-9_.-]+)["']/gm;
  let staticRefsCount = 0;

  for (const file of tsFiles) {
    const raw = fs.readFileSync(file, "utf8");
    const cleaned = stripComments(raw);
    let match;
    while ((match = staticCallRe.exec(cleaned)) !== null) {
      const key = match[1];
      if (!key.includes(".")) continue;
      staticRefsCount += 1;
      const missingLocales = [];
      if (!hasKeyOrPlural(enKeys, key)) missingLocales.push("en");
      if (!hasKeyOrPlural(elKeys, key)) missingLocales.push("el");
      if (missingLocales.length > 0) {
        const rel = path.relative(repoRoot, file);
        failures.push(
          `Missing static translation key '${key}' referenced in ${rel} (missing in: ${missingLocales.join(", ")})`,
        );
      }
    }
  }

  // 4. Verify chat.tools.* coverage against backend/app/agent/tools.py
  let toolCount = 0;
  if (!fs.existsSync(toolsFile)) {
    failures.push(`Backend tools file not found at ${toolsFile}`);
  } else {
    const toolsPy = fs.readFileSync(toolsFile, "utf8");
    const toolNames = [...toolsPy.matchAll(/"name":\s*"([a-z0-9_]+)"/g)].map((m) => m[1]);
    const uniqueTools = [...new Set(toolNames)];
    toolCount = uniqueTools.length;
    if (toolCount === 0) {
      failures.push(`No backend agent tool names found in ${toolsFile}`);
    }
    for (const toolName of uniqueTools) {
      const key = `chat.tools.${toolName}`;
      const missingLocales = [];
      if (!enKeys.has(key)) missingLocales.push("en");
      if (!elKeys.has(key)) missingLocales.push("el");
      if (missingLocales.length > 0) {
        failures.push(
          `Missing chat tool translation key '${key}' for backend tool '${toolName}' (missing in: ${missingLocales.join(", ")})`,
        );
      }
    }
  }

  if (failures.length > 0) {
    console.error(`i18n verification FAILED (${failures.length} issue${failures.length === 1 ? "" : "s"}):`);
    for (const msg of failures) {
      console.error(`  - ${msg}`);
    }
    process.exit(1);
  }

  console.log(
    `i18n verification passed: ${enKeys.size} en / ${elKeys.size} el keys in parity, ${staticRefsCount} static t() references verified, ${toolCount} backend chat.tools.* keys covered.`,
  );
}

main();
