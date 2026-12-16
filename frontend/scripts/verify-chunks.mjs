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

  if (entryChunk) {
    const entryCode = fs.readFileSync(path.join(assetsDir, entryChunk), "utf8");
    for (const [name, chunkFile] of Object.entries(foundChunks)) {
      const escaped = chunkFile.replace(/\./g, "\\.");
      // Match static ES module imports (`import ... from "./chunk.js"` or side-effect `import"./chunk.js"`),
      // while allowing dynamic `import("./chunk.js")` calls used by React.lazy.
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

console.log("Chunk split verification passed: Chat, Login, ChatWidgets, and ChatConfirmationCards are isolated async chunks.");
