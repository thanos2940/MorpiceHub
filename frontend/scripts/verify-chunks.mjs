import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const srcDir = path.join(root, "src");
const appSrc = fs.readFileSync(path.join(srcDir, "App.tsx"), "utf8");
const chatSrc = fs.readFileSync(path.join(srcDir, "pages/Chat.tsx"), "utf8");
const i18nSrc = fs.readFileSync(path.join(srcDir, "i18n.ts"), "utf8");
const assetsDir = path.join(root, "dist/assets");

const failures = [];

function walkSourceFiles(dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkSourceFiles(full));
    } else if (/\.(ts|tsx)$/.test(entry.name)) {
      results.push(full);
    }
  }
  return results;
}

function checkNoStaticImport(source, fileLabel, specifierPattern, symbolDesc) {
  // Match value imports (excluding `import type ...`) referencing the specifier.
  const re = new RegExp(
    `^\\s*import\\s+(?!type\\b)[^;]*from\\s+["']${specifierPattern}["']`,
    "m",
  );
  if (re.test(source)) {
    failures.push(`${fileLabel} must not statically import ${symbolDesc}`);
  }
}

function checkHasLazyImport(source, fileLabel, specifierPattern, symbolDesc) {
  const re = new RegExp(`lazy\\(\\s*\\(\\)\\s*=>[\\s\\S]*?import\\(\\s*["']${specifierPattern}["']\\s*\\)`);
  if (!re.test(source)) {
    failures.push(`${fileLabel} must lazy-load ${symbolDesc} with React.lazy`);
  }
}

function checkHasDynamicImport(source, fileLabel, specifierPattern, symbolDesc) {
  const re = new RegExp(`import\\(\\s*["']${specifierPattern}["']\\s*\\)`);
  if (!re.test(source)) {
    failures.push(`${fileLabel} must dynamically import ${symbolDesc}`);
  }
}

// 1. Guard source files against reverting to eager static imports.
checkNoStaticImport(appSrc, "src/App.tsx", "\\./pages/Chat", "ChatPage (./pages/Chat)");
checkNoStaticImport(appSrc, "src/App.tsx", "\\./pages/Login", "LoginPage (./pages/Login)");
checkHasLazyImport(appSrc, "src/App.tsx", "\\./pages/Chat", "ChatPage (./pages/Chat)");
checkHasLazyImport(appSrc, "src/App.tsx", "\\./pages/Login", "LoginPage (./pages/Login)");

checkNoStaticImport(appSrc, "src/App.tsx", "\\./motionFeatures", "motionFeatures (./motionFeatures)");
checkHasDynamicImport(appSrc, "src/App.tsx", "\\./motionFeatures", "motionFeatures (./motionFeatures)");
if (!/<LazyMotion\b[^>]*\bstrict\b/.test(appSrc)) {
  failures.push("src/App.tsx must wrap the app root in <LazyMotion ... strict>");
}

checkNoStaticImport(i18nSrc, "src/i18n.ts", "\\./locales/en", "English locale (./locales/en)");
checkHasDynamicImport(i18nSrc, "src/i18n.ts", "\\./locales/en", "English locale (./locales/en)");

// Guard all frontend source files against importing full `motion` from framer-motion.
const framerMotionImportRe = /import\s+(?!type\b)([^;]*?)\s+from\s+["']framer-motion["']/g;
for (const filePath of walkSourceFiles(srcDir)) {
  const rel = path.relative(root, filePath).replace(/\\/g, "/");
  const code = fs.readFileSync(filePath, "utf8");
  for (const match of code.matchAll(framerMotionImportRe)) {
    const bindings = match[1];
    if (/\bmotion\b/.test(bindings)) {
      failures.push(`${rel} must import \`m\` (not \`motion\`) from "framer-motion" for LazyMotion`);
    }
    if (rel !== "src/motionFeatures.ts" && /\bdomMax\b/.test(bindings)) {
      failures.push(`${rel} must not statically import \`domMax\` (keep it isolated in src/motionFeatures.ts)`);
    }
  }
}

checkNoStaticImport(
  chatSrc,
  "src/pages/Chat.tsx",
  "\\.\\./components/ChatWidgets",
  "ChatWidgets (../components/ChatWidgets)",
);
checkNoStaticImport(
  chatSrc,
  "src/pages/Chat.tsx",
  "\\.\\./components/ChatConfirmationCards",
  "ChatConfirmationCards (../components/ChatConfirmationCards)",
);
checkHasLazyImport(
  chatSrc,
  "src/pages/Chat.tsx",
  "\\.\\./components/ChatWidgets",
  "ChatWidgets (../components/ChatWidgets)",
);
checkHasLazyImport(
  chatSrc,
  "src/pages/Chat.tsx",
  "\\.\\./components/ChatConfirmationCards",
  "ChatConfirmationCards (../components/ChatConfirmationCards)",
);

// 2. Verify emitted Vite build chunks.
if (!fs.existsSync(assetsDir)) {
  failures.push("dist/assets directory not found — run `vite build` first");
} else {
  const files = fs.readdirSync(assetsDir);
  const entryChunk = files.find((f) => /^index-[^.]+\.js$/.test(f));
  if (!entryChunk) {
    failures.push("Missing main entry chunk (index-*.js) in dist/assets");
  }

  const requiredAsyncChunks = [
    "Chat",
    "Login",
    "ChatWidgets",
    "ChatConfirmationCards",
    "en",
    "motionFeatures",
  ];
  const foundChunks = {};
  for (const name of requiredAsyncChunks) {
    const match = files.find((f) => new RegExp(`^${name}-[^.]+\\.js$`).test(f));
    if (!match) {
      failures.push(`Missing separate async chunk for ${name} (${name}-*.js) in dist/assets`);
    } else {
      foundChunks[name] = match;
    }
  }

  if (entryChunk) {
    const entryCode = fs.readFileSync(path.join(assetsDir, entryChunk), "utf8");
    for (const [name, chunkFile] of Object.entries(foundChunks)) {
      const escaped = chunkFile.replace(/\./g, "\\.");
      // Match static ES module imports (`import ... from "./chunk.js"` or side-effect `import"./chunk.js"`),
      // while allowing dynamic `import("./chunk.js")` calls used by React.lazy / dynamic import().
      const staticEdgeRe = new RegExp(`(?:from\\s*|\\bimport\\s*)["']\\./${escaped}["']`);
      if (staticEdgeRe.test(entryCode)) {
        failures.push(`Entry chunk ${entryChunk} statically imports async chunk ${chunkFile} (${name})`);
      }
    }
  }

  if (foundChunks.Chat) {
    const chatCode = fs.readFileSync(path.join(assetsDir, foundChunks.Chat), "utf8");
    for (const name of ["ChatWidgets", "ChatConfirmationCards"]) {
      const chunkFile = foundChunks[name];
      if (!chunkFile) continue;
      const escaped = chunkFile.replace(/\./g, "\\.");
      const staticEdgeRe = new RegExp(`(?:from\\s*|\\bimport\\s*)["']\\./${escaped}["']`);
      if (staticEdgeRe.test(chatCode)) {
        failures.push(`Chat chunk ${foundChunks.Chat} statically imports async chunk ${chunkFile} (${name})`);
      }
    }
  }
}

if (failures.length > 0) {
  console.error("Chunk split verification FAILED:");
  for (const msg of failures) {
    console.error(`  - ${msg}`);
  }
  process.exit(1);
}

console.log(
  "Chunk split verification passed: Chat, Login, ChatWidgets, ChatConfirmationCards, en locale, and motionFeatures are isolated async chunks.",
);
