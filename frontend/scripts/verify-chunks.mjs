import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const appSrc = fs.readFileSync(path.join(root, "src/App.tsx"), "utf8");
const chatSrc = fs.readFileSync(path.join(root, "src/pages/Chat.tsx"), "utf8");
const assetsDir = path.join(root, "dist/assets");

const failures = [];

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

// 1. Guard source files against reverting to eager static imports.
checkNoStaticImport(appSrc, "src/App.tsx", "\\./pages/Chat", "ChatPage (./pages/Chat)");
checkNoStaticImport(appSrc, "src/App.tsx", "\\./pages/Login", "LoginPage (./pages/Login)");
checkHasLazyImport(appSrc, "src/App.tsx", "\\./pages/Chat", "ChatPage (./pages/Chat)");
checkHasLazyImport(appSrc, "src/App.tsx", "\\./pages/Login", "LoginPage (./pages/Login)");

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

  const requiredAsyncChunks = ["Chat", "Login", "ChatWidgets", "ChatConfirmationCards"];
  const foundChunks = {};
  for (const name of requiredAsyncChunks) {
    const match = files.find((f) => new RegExp(`^${name}-[^.]+\\.js$`).test(f));
    if (!match) {
      failures.push(`Missing separate async chunk for ${name} (${name}-*.js) in dist/assets`);
    } else {
      foundChunks[name] = match;
    }
  }

  const localeNames = ["el", "en"];
  const localeNamespaces = ["core", "subtitles", "requests", "status", "admin", "guides", "account"];
  const localeChunks = [];
  for (const lng of localeNames) {
    for (const ns of localeNamespaces) {
      const prefix = `locale-${lng}-${ns}`;
      const match = files.find((f) => new RegExp(`^${prefix}-[^.]+\\.js$`).test(f));
      if (!match) {
        failures.push(`Missing split locale chunk ${prefix}-*.js in dist/assets`);
      } else {
        localeChunks.push(match);
      }
    }
  }

  const vendorChunk = files.find((f) => /^vendor-[^.]+\.js$/.test(f));
  if (!vendorChunk) {
    failures.push("Missing vendor chunk (vendor-*.js) in dist/assets");
  }

  if (entryChunk) {
    const entryPath = path.join(assetsDir, entryChunk);
    const entryCode = fs.readFileSync(entryPath, "utf8");
    const entryBytes = fs.statSync(entryPath).size;
    // Regression budget: monolithic i18n pushed index-*.js to ~285 kB; split entry is ~202 kB.
    const MAX_ENTRY_BYTES = 235 * 1024;
    if (entryBytes > MAX_ENTRY_BYTES) {
      failures.push(
        `Entry chunk ${entryChunk} is ${(entryBytes / 1024).toFixed(1)} kB (limit ${(MAX_ENTRY_BYTES / 1024).toFixed(0)} kB) — check for monolithic locale bundling`,
      );
    }
    if (/i18next|react-i18next/i.test(entryCode)) {
      failures.push(`Entry chunk ${entryChunk} unexpectedly references i18next/react-i18next`);
    }
    for (const [name, chunkFile] of Object.entries(foundChunks)) {
      const escaped = chunkFile.replace(/\./g, "\\.");
      // Match static ES module imports (`import ... from "./chunk.js"` or side-effect `import"./chunk.js"`),
      // while allowing dynamic `import("./chunk.js")` calls used by React.lazy.
      const staticEdgeRe = new RegExp(`(?:from\\s*|\\bimport\\s*)["']\\./${escaped}["']`);
      if (staticEdgeRe.test(entryCode)) {
        failures.push(`Entry chunk ${entryChunk} statically imports async chunk ${chunkFile} (${name})`);
      }
    }
    for (const localeFile of localeChunks) {
      const escaped = localeFile.replace(/\./g, "\\.");
      const staticEdgeRe = new RegExp(`(?:from\\s*|\\bimport\\s*)["']\\./${escaped}["']`);
      if (staticEdgeRe.test(entryCode)) {
        failures.push(`Entry chunk ${entryChunk} statically imports locale chunk ${localeFile}`);
      }
    }
  }

  if (vendorChunk) {
    const vendorPath = path.join(assetsDir, vendorChunk);
    const vendorCode = fs.readFileSync(vendorPath, "utf8");
    const vendorBytes = fs.statSync(vendorPath).size;
    // Regression budget: vendor with i18next/react-i18next was ~218 kB; without them it is ~165 kB.
    const MAX_VENDOR_BYTES = 185 * 1024;
    if (vendorBytes > MAX_VENDOR_BYTES) {
      failures.push(
        `Vendor chunk ${vendorChunk} is ${(vendorBytes / 1024).toFixed(1)} kB (limit ${(MAX_VENDOR_BYTES / 1024).toFixed(0)} kB) — check for i18next/react-i18next regression`,
      );
    }
    if (/i18next|react-i18next/i.test(vendorCode)) {
      failures.push(`Vendor chunk ${vendorChunk} unexpectedly contains i18next/react-i18next`);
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

console.log("Chunk split verification passed: Chat, Login, ChatWidgets, and ChatConfirmationCards are isolated async chunks.");
