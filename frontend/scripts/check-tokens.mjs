import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import tailwindConfig from "../tailwind.config.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const frontendDir = path.resolve(__dirname, "..");
const repoDir = path.resolve(frontendDir, "..");

const HEX_LITERAL_RE = /#[0-9a-fA-F]{3,8}\b/g;
const LEGACY_VH_RE = /(?<![a-zA-Z])\d+(?:\.\d+)?vh\b/g;
const LEGACY_COLOR_CLASS_RE =
  /\b(?:bg|text|border|ring|from|via|to|fill|stroke|divide|outline|decoration|accent|caret|shadow)-(?:(?:cocoa|sand|ink|haze)-\d+|(?:sage|iris|tangerine)-(?:\d+|soft)|(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink)-\d+|(?:mint|amber|rose)(?=\b|\/))/g;

const BUILTIN_TEXT_UTILITIES = new Set([
  // Alignment
  "left",
  "center",
  "right",
  "justify",
  "start",
  "end",
  // Wrapping
  "wrap",
  "nowrap",
  "balance",
  "pretty",
  // Overflow
  "ellipsis",
  "clip",
  // Special CSS color keywords built into Tailwind
  "inherit",
  "current",
  "transparent",
  "black",
  "white",
]);

function collectTailwindColorTokens(colorsObj, prefix = "") {
  const tokens = [];
  if (!colorsObj || typeof colorsObj !== "object") return tokens;
  for (const [key, value] of Object.entries(colorsObj)) {
    if (key === "DEFAULT") {
      if (prefix) tokens.push(prefix);
      continue;
    }
    const next = prefix ? `${prefix}-${key}` : key;
    if (typeof value === "string") {
      tokens.push(next);
    } else if (value && typeof value === "object") {
      tokens.push(...collectTailwindColorTokens(value, next));
    }
  }
  return tokens;
}

export const VALID_TEXT_TOKENS = new Set([
  ...BUILTIN_TEXT_UTILITIES,
  ...Object.keys(tailwindConfig.theme?.extend?.fontSize ?? {}),
  ...collectTailwindColorTokens(tailwindConfig.theme?.extend?.colors ?? {}),
]);

const TEXT_UTILITY_RE =
  /(?<![a-zA-Z0-9_-])text-(?:\[[^\]]+\]|([a-zA-Z0-9-]+)(?:\/(?:\[[^\]]+\]|[a-zA-Z0-9_.]+))?)(?!\s*:)/g;
const CSS_VAR_REF_RE = /(?<![a-zA-Z0-9-])var\(\s*(--[a-zA-Z0-9_-]+)/g;
const CSS_VAR_DECL_CSS_RE = /(?<![a-zA-Z0-9_-])(--[a-zA-Z0-9_-]+)\s*:/g;
const CSS_VAR_DECL_INLINE_RE = /["'](--[a-zA-Z0-9_-]+)["']\s*\]?\s*:/g;
const CSS_VAR_DECL_SET_PROPERTY_RE = /\.setProperty\(\s*["'](--[a-zA-Z0-9_-]+)["']/g;

export function extractDeclaredCssVars(content, { isCss = false } = {}) {
  const declared = new Set();
  if (isCss) {
    const stripped = content.replace(/\/\*[\s\S]*?\*\//g, "");
    for (const match of stripped.matchAll(CSS_VAR_DECL_CSS_RE)) {
      declared.add(match[1]);
    }
    return declared;
  }

  for (const line of content.split(/\r?\n/)) {
    if (/^\s*(?:\/\/|\/\*|\*)/.test(line)) continue;
    for (const match of line.matchAll(CSS_VAR_DECL_INLINE_RE)) {
      declared.add(match[1]);
    }
    for (const match of line.matchAll(CSS_VAR_DECL_SET_PROPERTY_RE)) {
      declared.add(match[1]);
    }
  }
  return declared;
}

export function findUndefinedCssVars(line, declaredCssVars) {
  if (!declaredCssVars || /^\s*(?:\/\/|\/\*|\*)/.test(line)) return [];
  const invalid = [];
  for (const match of line.matchAll(CSS_VAR_REF_RE)) {
    const varName = match[1];
    if (!declaredCssVars.has(varName) && !invalid.includes(varName)) {
      invalid.push(varName);
    }
  }
  return invalid;
}

export function findUndefinedTextTokens(line) {
  if (/^\s*(?:\/\/|\/\*|\*)/.test(line)) return [];
  const invalid = [];
  for (const match of line.matchAll(TEXT_UTILITY_RE)) {
    const [fullMatch, token] = match;
    if (!token) continue; // Arbitrary text-[...] value
    LEGACY_COLOR_CLASS_RE.lastIndex = 0;
    if (LEGACY_COLOR_CLASS_RE.test(fullMatch)) continue; // Already flagged as legacy color scale
    if (!VALID_TEXT_TOKENS.has(token)) {
      invalid.push(fullMatch);
    }
  }
  return invalid;
}

/**
 * Third-party Plex device mockup files exempt from semantic token enforcement
 * per DESIGN.md ("Documented Exemptions").
 */
const MOCKUP_EXEMPT_PREFIXES = [
  "src/components/PlexMockups.tsx",
  "src/components/plexMockups/",
  "src/components/DeviceFrame.tsx",
];

function toPosix(relPath) {
  return relPath.split(path.sep).join("/");
}

function isMockupExempt(relPath) {
  const posix = toPosix(relPath);
  return MOCKUP_EXEMPT_PREFIXES.some((prefix) =>
    prefix.endsWith("/") ? posix.startsWith(prefix) : posix === prefix,
  );
}

/**
 * Documented line-level exemptions per DESIGN.md:
 * 1. BrandMark SVG gradient stops in Layout.tsx
 */
export function isLineHexExempt(relPath, line) {
  const posix = toPosix(relPath);
  if (posix === "src/components/Layout.tsx" && /<stop\b[^>]*stopColor="/.test(line)) {
    return true;
  }
  return false;
}

/**
 * Files whose undefined custom properties are reported as deferred, not failed.
 */
const CSS_VAR_DEFERRED_PREFIXES = [];

export function isCssVarDeferred(relPath) {
  const posix = toPosix(relPath);
  return CSS_VAR_DEFERRED_PREFIXES.some((prefix) =>
    prefix.endsWith("/") ? posix.startsWith(prefix) : posix === prefix,
  );
}

/** Blank out block comments and whole-line `//` comments, keeping line numbers. */
function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "))
    .replace(/^[ \t]*\/\/.*$/gm, "");
}

/**
 * Collect custom properties a source defines: CSS declarations (`--x: …`),
 * inline style keys (`"--x": …`), `setProperty("--x", …)` and `[--x:…]` classes.
 */
export function collectCssVarDefinitions(source) {
  const defined = new Set();
  const re = /(?<![\w-])(--[a-zA-Z][\w-]*)["'`]?\]?\s*:|setProperty\(\s*["'`](--[a-zA-Z][\w-]*)/g;
  for (const match of stripComments(source).matchAll(re)) {
    defined.add(match[1] ?? match[2]);
  }
  return defined;
}

/**
 * Find `var(--x)` references to properties nothing defines. A reference with a
 * fallback (`var(--x, …)`) always resolves, so it is allowed.
 */
export function findUndefinedCssVars({ relPath, content, defined }) {
  const violations = [];
  stripComments(content)
    .split(/\r?\n/)
    .forEach((line, i) => {
      for (const [, name] of line.matchAll(/var\(\s*(--[a-zA-Z][\w-]*)\s*\)/g)) {
        if (!defined.has(name)) {
          violations.push(
            `${relPath}:${i + 1}: undefined CSS custom property (${name}) — use a --color-* token from :root in src/index.css`,
          );
        }
      }
    });
  return violations;
}

function walkFiles(dir, predicate) {
  const results = [];
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(fullPath, predicate));
    } else if (predicate(fullPath)) {
      results.push(fullPath);
    }
  }
  return results.sort();
}

/**
 * Extract the `@layer components { ... }` slice (with 1-based starting line number)
 * from index.css so `:root` definitions and base scrollbar rules are not flagged
 * as component hex literals.
 */
export function extractLayerComponents(cssText) {
  const lines = cssText.split(/\r?\n/);
  const startIdx = lines.findIndex((line) => /^\s*@layer\s+components\s*\{/.test(line));
  if (startIdx === -1) return { startLine: 1, lines: [] };

  let depth = 0;
  const bodyLines = [];
  for (let i = startIdx; i < lines.length; i++) {
    const line = lines[i];
    for (const ch of line) {
      if (ch === "{") depth++;
      else if (ch === "}") depth--;
    }
    bodyLines.push(line);
    if (depth === 0 && i > startIdx) break;
  }
  return { startLine: startIdx + 1, lines: bodyLines };
}

/**
 * Parse `tokens.colors` from DESIGN.md YAML frontmatter.
 */
export function parseDesignMdColors(designMdText) {
  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---/.exec(designMdText);
  if (!fmMatch) {
    throw new Error("DESIGN.md is missing YAML frontmatter.");
  }
  const lines = fmMatch[1].split(/\r?\n/);
  const colors = {};
  let inColors = false;
  for (const line of lines) {
    if (/^\s{2}colors:\s*$/.test(line)) {
      inColors = true;
      continue;
    }
    if (inColors) {
      if (/^\s{2}\S/.test(line) || /^\S/.test(line)) {
        break;
      }
      const entry = /^\s{4}([a-zA-Z0-9]+):\s*"([^"]+)"\s*$/.exec(line);
      if (entry) {
        colors[entry[1]] = entry[2];
      }
    }
  }
  return colors;
}

/**
 * Parse `--color-*` custom properties inside `:root { ... }` of index.css.
 */
export function parseRootCssColors(cssText) {
  const rootMatch = /:root\s*\{([\s\S]*?)\n\s*\}/.exec(cssText);
  if (!rootMatch) {
    throw new Error("src/index.css is missing a :root block.");
  }
  const colors = {};
  const re = /--color-([a-z0-9-]+):\s*([^;]+);/g;
  let match;
  while ((match = re.exec(rootMatch[1])) !== null) {
    colors[match[1]] = match[2].trim();
  }
  return colors;
}

/**
 * Map a DESIGN.md camelCase color key (e.g. `surfaceSolid2`, `separator`) to its
 * canonical CSS variable suffix (`surface-solid-2`, `sep`) and Tailwind lookup.
 */
function designKeyToCssSuffix(key) {
  if (key === "separator") return "sep";
  return key
    .replace(/([a-z])([A-Z0-9])/g, "$1-$2")
    .replace(/([A-Z])([A-Z][a-z])/g, "$1-$2")
    .toLowerCase();
}

function lookupTailwindColor(tailwindColors, cssSuffix) {
  if (typeof tailwindColors[cssSuffix] === "string") {
    return tailwindColors[cssSuffix];
  }
  if (
    tailwindColors[cssSuffix] &&
    typeof tailwindColors[cssSuffix] === "object" &&
    typeof tailwindColors[cssSuffix].DEFAULT === "string"
  ) {
    return tailwindColors[cssSuffix].DEFAULT;
  }
  const dashIdx = cssSuffix.indexOf("-");
  if (dashIdx !== -1) {
    const group = cssSuffix.slice(0, dashIdx);
    const sub = cssSuffix.slice(dashIdx + 1);
    const groupObj = tailwindColors[group];
    if (groupObj && typeof groupObj === "object" && typeof groupObj[sub] === "string") {
      return groupObj[sub];
    }
  }
  return undefined;
}

export function scanSourceForViolations({
  relPath,
  content,
  startLine = 1,
  checkColors = true,
  checkVh = true,
  checkTextTokens = checkColors,
  declaredCssVars = null,
  checkCssVars = declaredCssVars != null,
}) {
  const violations = [];
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineNo = startLine + i;

    if (checkColors) {
      if (!isLineHexExempt(relPath, line)) {
        const hexMatches = line.match(HEX_LITERAL_RE);
        if (hexMatches) {
          violations.push(
            `${relPath}:${lineNo}: non-exempt hardcoded hex literal (${hexMatches.join(", ")})`,
          );
        }
      }

      const legacyMatches = line.match(LEGACY_COLOR_CLASS_RE);
      if (legacyMatches) {
        violations.push(
          `${relPath}:${lineNo}: legacy Tailwind color scale (${legacyMatches.join(", ")})`,
        );
      }
    }

    if (checkTextTokens) {
      const undefinedTextTokens = findUndefinedTextTokens(line);
      if (undefinedTextTokens.length > 0) {
        violations.push(
          `${relPath}:${lineNo}: undefined text-* Tailwind utility (${undefinedTextTokens.join(", ")}) — not defined in tailwind.config.js`,
        );
      }
    }

    if (checkCssVars && declaredCssVars) {
      const undefinedCssVars = findUndefinedCssVars(line, declaredCssVars);
      if (undefinedCssVars.length > 0) {
        violations.push(
          `${relPath}:${lineNo}: undefined CSS custom property (${undefinedCssVars.join(", ")}) — not declared in src/index.css or inline styles`,
        );
      }
    }

    if (checkVh) {
      const vhMatches = line.match(LEGACY_VH_RE);
      if (vhMatches) {
        violations.push(
          `${relPath}:${lineNo}: legacy vh unit (${vhMatches.join(", ")}) — use dvh/svh/lvh instead`,
        );
      }
    }
  }
  return violations;
}

export function runTokenChecks() {
  const failures = [];

  // 1. Verify token contract sync across DESIGN.md, tailwind.config.js, and index.css (:root)
  const designMdText = fs.readFileSync(path.join(repoDir, "DESIGN.md"), "utf8");
  const indexCssText = fs.readFileSync(path.join(frontendDir, "src/index.css"), "utf8");
  const designColors = parseDesignMdColors(designMdText);
  const rootColors = parseRootCssColors(indexCssText);
  const tailwindColors = tailwindConfig.theme.extend.colors;

  const expectedCssKeys = new Set();
  for (const [designKey, expectedValue] of Object.entries(designColors)) {
    const cssSuffix = designKeyToCssSuffix(designKey);
    expectedCssKeys.add(cssSuffix);

    const cssValue = rootColors[cssSuffix];
    if (cssValue !== expectedValue) {
      failures.push(
        `Token sync mismatch for "${designKey}" (--color-${cssSuffix}): DESIGN.md has "${expectedValue}", src/index.css has "${cssValue ?? "<missing>"}"`,
      );
    }

    const twValue = lookupTailwindColor(tailwindColors, cssSuffix);
    if (twValue !== expectedValue) {
      failures.push(
        `Token sync mismatch for "${designKey}" (${cssSuffix}): DESIGN.md has "${expectedValue}", tailwind.config.js has "${twValue ?? "<missing>"}"`,
      );
    }
  }

  for (const cssSuffix of Object.keys(rootColors)) {
    if (!expectedCssKeys.has(cssSuffix)) {
      failures.push(
        `Extra CSS token --color-${cssSuffix} in src/index.css is missing from DESIGN.md`,
      );
    }
  }

  // 2. Scan all non-mockup .tsx files under src/ for hex literals, legacy scales, & undefined text-* tokens
  const tsxFiles = walkFiles(path.join(frontendDir, "src"), (p) => /\.tsx$/.test(p));

  for (const fullPath of tsxFiles) {
    const relPath = toPosix(path.relative(frontendDir, fullPath));
    if (isMockupExempt(relPath)) continue;
    const content = fs.readFileSync(fullPath, "utf8");
    failures.push(
      ...scanSourceForViolations({
        relPath,
        content,
        checkColors: true,
        checkVh: false,
        checkTextTokens: true,
      }),
    );
  }

  // 3. Scan @layer components in src/index.css for hex literals & legacy scales
  const layerComponents = extractLayerComponents(indexCssText);
  failures.push(
    ...scanSourceForViolations({
      relPath: "src/index.css",
      content: layerComponents.lines.join("\n"),
      startLine: layerComponents.startLine,
      checkColors: true,
      checkVh: false,
    }),
  );

  // 4. Index declared CSS custom properties across src/index.css and inline/programmatic TSX/TS styles,
  //    then scan ALL .ts/.tsx/.css files under src/ for legacy vh units and undefined var(--...) references
  const allSrcFiles = walkFiles(path.join(frontendDir, "src"), (p) => /\.(tsx?|css)$/.test(p));
  const declaredCssVars = extractDeclaredCssVars(indexCssText, { isCss: true });
  const loadedSrcFiles = [];

  for (const fullPath of allSrcFiles) {
    const relPath = toPosix(path.relative(frontendDir, fullPath));
    const content = fs.readFileSync(fullPath, "utf8");
    const isCss = relPath.endsWith(".css");
    for (const varName of extractDeclaredCssVars(content, { isCss })) {
      declaredCssVars.add(varName);
    }
    loadedSrcFiles.push({ relPath, content });
  }

  for (const { relPath, content } of loadedSrcFiles) {
    failures.push(
      ...scanSourceForViolations({
        relPath,
        content,
        checkColors: false,
        checkVh: true,
        declaredCssVars,
        checkCssVars: true,
      }),
    );
  }

  // 5. Every var(--x) without a fallback must be defined somewhere in the app
  const varSources = [...allSrcFiles, path.join(frontendDir, "tailwind.config.js")].map((fullPath) => ({
    relPath: toPosix(path.relative(frontendDir, fullPath)),
    content: fs.readFileSync(fullPath, "utf8"),
  }));
  const definedCssVars = new Set(
    varSources.flatMap(({ content }) => [...collectCssVarDefinitions(content)]),
  );
  const deferred = [];
  for (const { relPath, content } of varSources) {
    const target = isCssVarDeferred(relPath) ? deferred : failures;
    target.push(...findUndefinedCssVars({ relPath, content, defined: definedCssVars }));
  }

  return {
    failures,
    deferred,
    tokenCount: Object.keys(designColors).length,
    scannedFiles: allSrcFiles.length,
  };
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const { failures, deferred, tokenCount, scannedFiles } = runTokenChecks();
  if (failures.length > 0) {
    console.error("Design token compliance check FAILED:");
    for (const msg of failures) {
      console.error(`  - ${msg}`);
    }
    process.exit(1);
  }
  console.log(
    `Design token compliance check passed: ${tokenCount} semantic tokens synced across DESIGN.md, tailwind.config.js, and src/index.css (${scannedFiles} source files scanned).`,
  );
  if (deferred.length > 0) {
    console.log(`Deferred to the Admin token cleanup (${deferred.length}):`);
    for (const msg of deferred) console.log(`  - ${msg}`);
  }
}
