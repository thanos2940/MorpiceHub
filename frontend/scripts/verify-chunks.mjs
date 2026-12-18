import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const mainSrc = fs.readFileSync(path.join(root, "src/main.tsx"), "utf8");
const appSrc = fs.readFileSync(path.join(root, "src/App.tsx"), "utf8");
const layoutSrc = fs.readFileSync(path.join(root, "src/components/Layout.tsx"), "utf8");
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
checkNoStaticImport(appSrc, "src/App.tsx", "\\./components/Layout", "Layout (./components/Layout)");
checkNoStaticImport(appSrc, "src/App.tsx", "\\./pages/Chat", "ChatPage (./pages/Chat)");
checkNoStaticImport(appSrc, "src/App.tsx", "\\./pages/Login", "LoginPage (./pages/Login)");
checkHasLazyImport(appSrc, "src/App.tsx", "\\./components/Layout", "Layout (./components/Layout)");
checkHasLazyImport(appSrc, "src/App.tsx", "\\./pages/Chat", "ChatPage (./pages/Chat)");
checkHasLazyImport(appSrc, "src/App.tsx", "\\./pages/Login", "LoginPage (./pages/Login)");

checkNoStaticImport(
  layoutSrc,
  "src/components/Layout.tsx",
  "\\.\\./utils/push",
  "push utilities (../utils/push)",
);
if (/^\s*import\s+["']\.\/utils\/pwaInstall["']/m.test(mainSrc)) {
  failures.push("src/main.tsx must import ./utils/pwaInstallBoot instead of ./utils/pwaInstall");
}

checkNoStaticImport(
  chatSrc,
  "src/pages/Chat.tsx",
  "\\.\\./api/streamChat",
  "streamChat (../api/streamChat)",
);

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
    "Layout",
    "push",
    "streamChat",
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
  const foundChunkLists = {};
  for (const name of requiredAsyncChunks) {
    const escapedName = escapeRegex(name);
    const matches = files.filter((f) => new RegExp(`^${escapedName}-[^.]+\\.js$`).test(f));
    if (matches.length === 0) {
      failures.push(`Missing separate async chunk for ${name} (${name}-*.js) in dist/assets`);
    } else {
      foundChunks[name] = matches[0];
      foundChunkLists[name] = matches;
    }
  }

  if (entryChunk) {
    const entryCode = fs.readFileSync(path.join(assetsDir, entryChunk), "utf8");
    for (const [name, chunkFiles] of Object.entries(foundChunkLists)) {
      for (const chunkFile of chunkFiles) {
        checkNoStaticChunkEdge(`Entry chunk ${entryChunk}`, entryCode, name, chunkFile);
      }
    }
  }

  if (foundChunks.Layout && foundChunkLists.push) {
    const layoutCode = fs.readFileSync(path.join(assetsDir, foundChunks.Layout), "utf8");
    for (const pushChunk of foundChunkLists.push) {
      checkNoStaticChunkEdge(`Layout chunk ${foundChunks.Layout}`, layoutCode, "push", pushChunk);
    }
  }

  if (foundChunks.Chat) {
    const chatCode = fs.readFileSync(path.join(assetsDir, foundChunks.Chat), "utf8");
    for (const name of [
      "streamChat",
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
  "Chunk split verification passed: Layout, push, streamChat, Chat, Login, Markdown (<=60 kB raw), ChatWidgets, ChatConfirmationCards, Guides, DeviceFrame, mockup scene groups, and per-guide locale modules are isolated async chunks.",
);
