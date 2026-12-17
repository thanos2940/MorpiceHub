import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const appSrc = fs.readFileSync(path.join(root, "src/App.tsx"), "utf8");
const chatSrc = fs.readFileSync(path.join(root, "src/pages/Chat.tsx"), "utf8");
const guidesSrc = fs.readFileSync(path.join(root, "src/pages/Guides.tsx"), "utf8");
const assetsDir = path.join(root, "dist/assets");

const failures = [];

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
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

function checkNoStaticChunkEdge(parentLabel, parentCode, targetName, targetFile) {
  if (!targetFile) return;
  const escaped = escapeRegex(targetFile);
  // Match static ES module imports (`import ... from "./chunk.js"` or side-effect `import"./chunk.js"`),
  // while allowing dynamic `import("./chunk.js")` calls used by React.lazy and dynamic loaders.
  const staticEdgeRe = new RegExp(`(?:from\\s*|\\bimport\\s*)["']\\./${escaped}["']`);
  if (staticEdgeRe.test(parentCode)) {
    failures.push(`${parentLabel} statically imports async chunk ${targetFile} (${targetName})`);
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
  "\\.\\./components/Markdown",
  "Markdown (../components/Markdown)",
);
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
checkNoStaticImport(
  chatSrc,
  "src/pages/Chat.tsx",
  "\\.\\./components/Toast",
  "Toast (../components/Toast)",
);
checkNoStaticImport(
  chatSrc,
  "src/pages/Chat.tsx",
  "\\.\\./components/Sheet",
  "Sheet (../components/Sheet)",
);
checkNoStaticImport(
  chatSrc,
  "src/pages/Chat.tsx",
  "\\.\\./components/Skeleton",
  "Skeleton (../components/Skeleton)",
);
checkNoStaticImport(
  chatSrc,
  "src/pages/Chat.tsx",
  "\\.\\./components/ChatThreadSkeleton",
  "ChatThreadSkeleton (../components/ChatThreadSkeleton)",
);
checkNoStaticImport(
  chatSrc,
  "src/pages/Chat.tsx",
  "\\.\\./components/ChatHistorySheet",
  "ChatHistorySheet (../components/ChatHistorySheet)",
);
checkNoStaticImport(
  chatSrc,
  "src/pages/Chat.tsx",
  "\\.\\./components/PWAInstallPrompt",
  "PWAInstallPrompt (../components/PWAInstallPrompt)",
);
checkNoStaticImport(
  chatSrc,
  "src/pages/Chat.tsx",
  "\\.\\./components/PWAInstallModal",
  "PWAInstallModal (../components/PWAInstallModal)",
);
checkNoStaticImport(
  chatSrc,
  "src/pages/Chat.tsx",
  "\\.\\./utils/media",
  "media helpers (../utils/media)",
);
checkNoStaticImport(
  chatSrc,
  "src/pages/Chat.tsx",
  "\\.\\./utils/statusMappers",
  "statusMappers (../utils/statusMappers)",
);
checkHasLazyImport(
  chatSrc,
  "src/pages/Chat.tsx",
  "\\.\\./components/Markdown",
  "Markdown (../components/Markdown)",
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

checkNoStaticImport(
  guidesSrc,
  "src/pages/Guides.tsx",
  "\\.\\./components/DeviceFrame",
  "DeviceFrame (../components/DeviceFrame)",
);
checkNoStaticImport(
  guidesSrc,
  "src/pages/Guides.tsx",
  "\\.\\./data/guidesData",
  "guidesData (../data/guidesData)",
);
checkHasLazyImport(
  guidesSrc,
  "src/pages/Guides.tsx",
  "\\.\\./components/DeviceFrame",
  "DeviceFrame (../components/DeviceFrame)",
);

// 2. Verify emitted Vite build chunks.
const guideSceneChunks = [
  "playbackQualityScenes",
  "subtitlesScenes",
  "pinLibrariesScenes",
  "gettingStartedScenes",
  "requestContentScenes",
];

const guideLocaleChunks = [
  "playback-quality.el",
  "playback-quality.en",
  "subtitles.el",
  "subtitles.en",
  "pin-libraries.el",
  "pin-libraries.en",
  "getting-started.el",
  "getting-started.en",
  "request-content.el",
  "request-content.en",
];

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
    "Markdown",
    "ChatWidgets",
    "ChatConfirmationCards",
    "ChatHistorySheet",
    "ChatThreadSkeleton",
    "Sheet",
    "useModalDialog",
    "Skeleton",
    "Toast",
    "PWAInstallPrompt",
    "PWAInstallModal",
    "media",
    "statusMappers",
    "Guides",
    "DeviceFrame",
    ...guideSceneChunks,
    ...guideLocaleChunks,
  ];
  const foundChunks = {};
  for (const name of requiredAsyncChunks) {
    const escapedName = escapeRegex(name);
    const match = files.find((f) => new RegExp(`^${escapedName}-[^.]+\\.js$`).test(f));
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
      checkNoStaticChunkEdge(`Entry chunk ${entryChunk}`, entryCode, name, chunkFile);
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
    for (const name of [
      "Markdown",
      "ChatWidgets",
      "ChatConfirmationCards",
      "ChatHistorySheet",
      "ChatThreadSkeleton",
      "Sheet",
      "useModalDialog",
      "Skeleton",
      "Toast",
      "PWAInstallPrompt",
      "PWAInstallModal",
      "media",
      "statusMappers",
    ]) {
      checkNoStaticChunkEdge(`Chat chunk ${foundChunks.Chat}`, chatCode, name, foundChunks[name]);
    }
  }

  const MAX_MARKDOWN_CHUNK_BYTES = 60 * 1024;
  if (foundChunks.Markdown) {
    const markdownBytes = fs.statSync(path.join(assetsDir, foundChunks.Markdown)).size;
    if (markdownBytes > MAX_MARKDOWN_CHUNK_BYTES) {
      failures.push(
        `Markdown chunk ${foundChunks.Markdown} is ${(markdownBytes / 1024).toFixed(2)} kB raw, exceeding ${(MAX_MARKDOWN_CHUNK_BYTES / 1024).toFixed(0)} kB ceiling`,
      );
    }
  }

  if (foundChunks.Guides) {
    const guidesCode = fs.readFileSync(path.join(assetsDir, foundChunks.Guides), "utf8");
    for (const name of ["DeviceFrame", ...guideSceneChunks, ...guideLocaleChunks]) {
      checkNoStaticChunkEdge(`Guides chunk ${foundChunks.Guides}`, guidesCode, name, foundChunks[name]);
    }
  }

  if (foundChunks.DeviceFrame) {
    const deviceFrameCode = fs.readFileSync(path.join(assetsDir, foundChunks.DeviceFrame), "utf8");
    for (const name of guideSceneChunks) {
      checkNoStaticChunkEdge(
        `DeviceFrame chunk ${foundChunks.DeviceFrame}`,
        deviceFrameCode,
        name,
        foundChunks[name],
      );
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
  "Chunk split verification passed: Chat, Login, Markdown (<=60 kB raw), ChatWidgets, ChatConfirmationCards, Guides, DeviceFrame, mockup scene groups, and per-guide locale modules are isolated async chunks.",
);
