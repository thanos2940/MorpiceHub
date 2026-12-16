import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const i18nPath = path.join(root, "src/i18n.ts");
const enPath = path.join(root, "src/locales/en.ts");
const i18nSourceText = fs.readFileSync(i18nPath, "utf8");
const enSourceText = fs.readFileSync(enPath, "utf8");
const i18nSourceFile = ts.createSourceFile(i18nPath, i18nSourceText, ts.ScriptTarget.Latest, true);
const enSourceFile = ts.createSourceFile(enPath, enSourceText, ts.ScriptTarget.Latest, true);

function unwrapObjectLiteral(expr) {
  if (!expr) return null;
  if (ts.isObjectLiteralExpression(expr)) return expr;
  if (ts.isAsExpression(expr) || ts.isSatisfiesExpression(expr) || ts.isParenthesizedExpression(expr)) {
    return unwrapObjectLiteral(expr.expression);
  }
  return null;
}

function getPropName(nameNode, sourceFile) {
  if (ts.isIdentifier(nameNode) || ts.isStringLiteral(nameNode) || ts.isNumericLiteral(nameNode)) {
    return nameNode.text;
  }
  return nameNode.getText(sourceFile);
}

function collectCatalog(obj, sourceFile, localeLabel, failures, prefix = "", map = new Map()) {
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
      collectCatalog(nested, sourceFile, localeLabel, failures, key, map);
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

const failures = [];
let enObj = null;
let elObj = null;

enSourceFile.forEachChild((node) => {
  if (!ts.isVariableStatement(node)) return;
  for (const decl of node.declarationList.declarations) {
    if (!ts.isIdentifier(decl.name)) continue;
    const obj = unwrapObjectLiteral(decl.initializer);
    if (!obj) continue;
    if (decl.name.text === "en") enObj = obj;
  }
});

i18nSourceFile.forEachChild((node) => {
  if (!ts.isVariableStatement(node)) return;
  for (const decl of node.declarationList.declarations) {
    if (!ts.isIdentifier(decl.name)) continue;
    const obj = unwrapObjectLiteral(decl.initializer);
    if (!obj) continue;
    if (decl.name.text === "el") elObj = obj;
  }
});

if (!enObj) failures.push("Could not find `en` catalog object literal in src/locales/en.ts");
if (!elObj) failures.push("Could not find `el` catalog object literal in src/i18n.ts");

let enLeafCount = 0;
let elLeafCount = 0;

if (enObj && elObj) {
  const enMap = collectCatalog(enObj, enSourceFile, "en", failures);
  const elMap = collectCatalog(elObj, i18nSourceFile, "el", failures);

  for (const [key, entry] of enMap.entries()) {
    if (entry.kind === "leaf") enLeafCount++;
    const counterpart = elMap.get(key);
    if (!counterpart) {
      failures.push(`Missing in el: "${key}"`);
    } else if (counterpart.kind !== entry.kind) {
      failures.push(`Structure mismatch for "${key}": en is ${entry.kind}, el is ${counterpart.kind}`);
    }
  }

  for (const [key, entry] of elMap.entries()) {
    if (entry.kind === "leaf") elLeafCount++;
    if (!enMap.has(key)) {
      failures.push(`Extra key in el (missing in en): "${key}"`);
    }
  }
}

if (failures.length > 0) {
  console.error("i18n key parity check FAILED:");
  for (const msg of failures) {
    console.error(`  - ${msg}`);
  }
  process.exit(1);
}

console.log(`i18n key parity check passed: ${enLeafCount} EN keys match ${elLeafCount} EL keys.`);
