import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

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

function unwrapObjectLiteral(expr) {
  if (!expr) return null;
  if (ts.isObjectLiteralExpression(expr)) return expr;
  if (
    ts.isAsExpression(expr) ||
    ts.isSatisfiesExpression(expr) ||
    ts.isParenthesizedExpression(expr)
  ) {
    return unwrapObjectLiteral(expr.expression);
  }
  return null;
}

function getPropName(nameNode, sourceFile) {
  if (
    ts.isIdentifier(nameNode) ||
    ts.isStringLiteral(nameNode) ||
    ts.isNumericLiteral(nameNode)
  ) {
    return nameNode.text;
  }
  return nameNode.getText(sourceFile);
}

function collectCatalog(obj, localeLabel, sourceFile, failures, prefix = "", map = new Map()) {
  const seenAtLevel = new Set();
  for (const prop of obj.properties) {
    if (!ts.isPropertyAssignment(prop)) {
      failures.push(`[${localeLabel}] Unsupported property syntax under "${prefix || "<root>"}"`);
      continue;
    }
    const name = getPropName(prop.name, sourceFile);
    const key = prefix ? `${prefix}.${name}` : name;
    if (seenAtLevel.has(name)) {
      failures.push(`[${localeLabel}] Duplicate key "${key}"`);
      continue;
    }
    seenAtLevel.add(name);

    const nested = unwrapObjectLiteral(prop.initializer);
    if (nested) {
      map.set(key, { kind: "object" });
      collectCatalog(nested, localeLabel, sourceFile, failures, key, map);
    } else if (
      ts.isStringLiteral(prop.initializer) ||
      ts.isNoSubstitutionTemplateLiteral(prop.initializer)
    ) {
      const value = prop.initializer.text;
      if (value.trim().length === 0) {
        failures.push(`[${localeLabel}] Empty translation string for "${key}"`);
      }
      map.set(key, { kind: "leaf", value });
    } else {
      failures.push(`[${localeLabel}] Non-string leaf value for "${key}"`);
    }
  }
  return map;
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

function collectJsonCatalogDir(localesDir, lang, failures) {
  const dir = path.join(localesDir, lang);
  if (!fs.existsSync(dir)) {
    failures.push(`Could not find '${lang}' locale directory at ${dir}`);
    return null;
  }
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
  if (files.length === 0) {
    failures.push(`No JSON locale files found for '${lang}' in ${dir}`);
    return null;
  }

  const map = new Map();
  for (const file of files) {
    const filePath = path.join(dir, file);
    const raw = fs.readFileSync(filePath, "utf8");
    const jsonSourceFile = ts.parseJsonText(filePath, raw);
    const rootExpr = jsonSourceFile.statements[0]?.expression;
    const obj = unwrapObjectLiteral(rootExpr);
    if (!obj) {
      failures.push(`[${lang}] Root JSON value in ${file} is not an object`);
      continue;
    }
    const fileMap = collectCatalog(obj, lang, jsonSourceFile, failures);
    for (const [key, entry] of fileMap.entries()) {
      const existing = map.get(key);
      if (existing) {
        if (existing.kind !== entry.kind) {
          failures.push(`[${lang}] Conflicting types for "${key}" across locale chunks`);
        } else if (entry.kind === "leaf") {
          failures.push(`[${lang}] Duplicate key "${key}"`);
        }
      } else {
        map.set(key, entry);
      }
    }
  }
  return map;
}

function main() {
  const { i18nFile, localesDir, srcDir, toolsFile } = parseArgs(process.argv.slice(2));
  const failures = [];

  // 1. Load en and el dictionaries from split JSON locale files (default) or --i18n-file via TypeScript AST
  let enMap = null;
  let elMap = null;
  if (i18nFile) {
    const i18nSource = fs.readFileSync(i18nFile, "utf8");
    const sourceFile = ts.createSourceFile(i18nFile, i18nSource, ts.ScriptTarget.Latest, true);

    let enObj = null;
    let elObj = null;
    sourceFile.forEachChild((node) => {
      if (!ts.isVariableStatement(node)) return;
      for (const decl of node.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name)) continue;
        const obj = unwrapObjectLiteral(decl.initializer);
        if (!obj) continue;
        if (decl.name.text === "en") enObj = obj;
        if (decl.name.text === "el") elObj = obj;
      }
    });

    if (!enObj) {
      failures.push(`Could not find 'en' catalog object literal in ${i18nFile}`);
    }
    if (!elObj) {
      failures.push(`Could not find 'el' catalog object literal in ${i18nFile}`);
    }
    if (enObj && elObj) {
      enMap = collectCatalog(enObj, "en", sourceFile, failures);
      elMap = collectCatalog(elObj, "el", sourceFile, failures);
    }
  } else {
    enMap = collectJsonCatalogDir(localesDir, "en", failures);
    elMap = collectJsonCatalogDir(localesDir, "el", failures);
  }

  const enLeafKeys = new Set();
  const elLeafKeys = new Set();
  let staticRefsCount = 0;
  let toolCount = 0;

  if (enMap && elMap) {

    // 2. Check EN <-> EL key parity and structure consistency
    for (const [key, entry] of enMap.entries()) {
      if (entry.kind === "leaf") enLeafKeys.add(key);
      const counterpart = elMap.get(key);
      if (!counterpart) {
        failures.push(`Locale parity mismatch: key '${key}' exists in 'en' but is missing in 'el'`);
      } else if (counterpart.kind !== entry.kind) {
        failures.push(
          `Structure mismatch for '${key}': 'en' is ${entry.kind}, 'el' is ${counterpart.kind}`,
        );
      }
    }
    for (const [key, entry] of elMap.entries()) {
      if (entry.kind === "leaf") elLeafKeys.add(key);
      if (!enMap.has(key)) {
        failures.push(`Locale parity mismatch: key '${key}' exists in 'el' but is missing in 'en'`);
      }
    }

    // 3. Scan static t("...") / i18n.t("...") calls across frontend/src
    const tsFiles = walkTsFiles(srcDir);
    const staticCallRe = /(?:^|[^A-Za-z0-9_$.])(?:i18n\.)?t\(\s*["']([A-Za-z0-9_.-]+)["']/gm;

    for (const file of tsFiles) {
      const raw = fs.readFileSync(file, "utf8");
      const cleaned = stripComments(raw);
      let match;
      while ((match = staticCallRe.exec(cleaned)) !== null) {
        const key = match[1];
        if (!key.includes(".")) continue;
        staticRefsCount += 1;
        const missingLocales = [];
        if (!hasKeyOrPlural(enLeafKeys, key)) missingLocales.push("en");
        if (!hasKeyOrPlural(elLeafKeys, key)) missingLocales.push("el");
        if (missingLocales.length > 0) {
          const rel = path.relative(repoRoot, file);
          failures.push(
            `Missing static translation key '${key}' referenced in ${rel} (missing in: ${missingLocales.join(", ")})`,
          );
        }
      }
    }

    // 4. Verify chat.tools.* coverage against backend/app/agent/tools.py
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
        if (!enLeafKeys.has(key)) missingLocales.push("en");
        if (!elLeafKeys.has(key)) missingLocales.push("el");
        if (missingLocales.length > 0) {
          failures.push(
            `Missing chat tool translation key '${key}' for backend tool '${toolName}' (missing in: ${missingLocales.join(", ")})`,
          );
        }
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
    `i18n verification passed: ${enLeafKeys.size} en / ${elLeafKeys.size} el keys in parity, ${staticRefsCount} static t() references verified, ${toolCount} backend chat.tools.* keys covered.`,
  );
}

main();
