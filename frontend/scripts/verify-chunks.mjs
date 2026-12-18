import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const appSrc = fs.readFileSync(path.join(root, "src/App.tsx"), "utf8");
const chatSrc = fs.readFileSync(path.join(root, "src/pages/Chat.tsx"), "utf8");
const chatThreadSrc = fs.readFileSync(path.join(root, "src/pages/ChatThread.tsx"), "utf8");
const guidesSrc = fs.readFileSync(path.join(root, "src/pages/Guides.tsx"), "utf8");
const assetsDir = path.join(root, "dist/assets");
const distIndexHtmlPath = path.join(root, "dist/index.html");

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

// Chat.tsx is the lightweight landing shell: it must lazy-load ChatThread and
// keep all active-thread streaming, animation, and interaction modules out.
checkNoStaticImport(chatSrc, "src/pages/Chat.tsx", "\\./ChatThread", "ChatThread (./ChatThread)");
checkHasLazyImport(chatSrc, "src/pages/Chat.tsx", "\\./ChatThread", "ChatThread (./ChatThread)");
for (const [pattern, desc] of [
  ["\\.\\./components/ChatEffects", "ChatEffects (../components/ChatEffects)"],
  ["\\.\\./utils/chatDots", "chatDots (../utils/chatDots)"],
  ["\\.\\./hooks/useSmoothReveal", "useSmoothReveal (../hooks/useSmoothReveal)"],
  ["\\.\\./utils/chatScrollFollow", "chatScrollFollow (../utils/chatScrollFollow)"],
  ["\\.\\./utils/chatOptions", "chatOptions (../utils/chatOptions)"],
  ["\\.\\./hooks/useChatRequestLifecycle", "useChatRequestLifecycle (../hooks/useChatRequestLifecycle)"],
  ["\\.\\./utils/chatWidgets", "chatWidgets (../utils/chatWidgets)"],
  ["\\.\\./utils/chatErrors", "chatErrors (../utils/chatErrors)"],
  ["\\.\\./hooks/useChatStagePhase", "useChatStagePhase (../hooks/useChatStagePhase)"],
  ["\\.\\./hooks/usePresence", "usePresence (../hooks/usePresence)"],
  ["\\.\\./components/Markdown", "Markdown (../components/Markdown)"],
  ["\\.\\./components/ChatWidgets", "ChatWidgets (../components/ChatWidgets)"],
  ["\\.\\./components/ChatConfirmationCards", "ChatConfirmationCards (../components/ChatConfirmationCards)"],
  ["\\.\\./components/Toast", "Toast (../components/Toast)"],
  ["\\.\\./components/Sheet", "Sheet (../components/Sheet)"],
  ["\\.\\./components/Skeleton", "Skeleton (../components/Skeleton)"],
  ["\\.\\./components/ChatThreadSkeleton", "ChatThreadSkeleton (../components/ChatThreadSkeleton)"],
  ["\\.\\./components/ChatHistorySheet", "ChatHistorySheet (../components/ChatHistorySheet)"],
  ["\\.\\./components/PWAInstallPrompt", "PWAInstallPrompt (../components/PWAInstallPrompt)"],
  ["\\.\\./components/PWAInstallModal", "PWAInstallModal (../components/PWAInstallModal)"],
  ["\\.\\./utils/media", "media helpers (../utils/media)"],
  ["\\.\\./utils/statusMappers", "statusMappers (../utils/statusMappers)"],
]) {
  checkNoStaticImport(chatSrc, "src/pages/Chat.tsx", pattern, desc);
}

checkNoStaticImport(
  chatThreadSrc,
  "src/pages/ChatThread.tsx",
  "\\.\\./components/Markdown",
  "Markdown (../components/Markdown)",
);
checkNoStaticImport(
  chatThreadSrc,
  "src/pages/ChatThread.tsx",
  "\\.\\./components/ChatWidgets",
  "ChatWidgets (../components/ChatWidgets)",
);
checkNoStaticImport(
  chatThreadSrc,
  "src/pages/ChatThread.tsx",
  "\\.\\./components/ChatConfirmationCards",
  "ChatConfirmationCards (../components/ChatConfirmationCards)",
);
checkNoStaticImport(
  chatThreadSrc,
  "src/pages/ChatThread.tsx",
  "\\.\\./components/Toast",
  "Toast (../components/Toast)",
);
checkNoStaticImport(
  chatThreadSrc,
  "src/pages/ChatThread.tsx",
  "\\.\\./components/Sheet",
  "Sheet (../components/Sheet)",
);
checkNoStaticImport(
  chatThreadSrc,
  "src/pages/ChatThread.tsx",
  "\\.\\./components/Skeleton",
  "Skeleton (../components/Skeleton)",
);
checkNoStaticImport(
  chatThreadSrc,
  "src/pages/ChatThread.tsx",
  "\\.\\./components/ChatThreadSkeleton",
  "ChatThreadSkeleton (../components/ChatThreadSkeleton)",
);
checkNoStaticImport(
  chatThreadSrc,
  "src/pages/ChatThread.tsx",
  "\\.\\./components/ChatHistorySheet",
  "ChatHistorySheet (../components/ChatHistorySheet)",
);
checkNoStaticImport(
  chatThreadSrc,
  "src/pages/ChatThread.tsx",
  "\\.\\./components/PWAInstallPrompt",
  "PWAInstallPrompt (../components/PWAInstallPrompt)",
);
checkNoStaticImport(
  chatThreadSrc,
  "src/pages/ChatThread.tsx",
  "\\.\\./components/PWAInstallModal",
  "PWAInstallModal (../components/PWAInstallModal)",
);
checkNoStaticImport(
  chatThreadSrc,
  "src/pages/ChatThread.tsx",
  "\\.\\./utils/media",
  "media helpers (../utils/media)",
);
checkNoStaticImport(
  chatThreadSrc,
  "src/pages/ChatThread.tsx",
  "\\.\\./utils/statusMappers",
  "statusMappers (../utils/statusMappers)",
);
checkHasLazyImport(
  chatThreadSrc,
  "src/pages/ChatThread.tsx",
  "\\.\\./components/Markdown",
  "Markdown (../components/Markdown)",
);
checkHasLazyImport(
  chatThreadSrc,
  "src/pages/ChatThread.tsx",
  "\\.\\./components/ChatWidgets",
  "ChatWidgets (../components/ChatWidgets)",
);
checkHasLazyImport(
  chatThreadSrc,
  "src/pages/ChatThread.tsx",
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
    "ChatThread",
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

  if (entryChunk) {
    const entryCode = fs.readFileSync(path.join(assetsDir, entryChunk), "utf8");
    for (const [name, chunkFile] of Object.entries(foundChunks)) {
      checkNoStaticChunkEdge(`Entry chunk ${entryChunk}`, entryCode, name, chunkFile);
    }
  }

  const MAX_CHAT_LANDING_BYTES = 15 * 1024;
  if (foundChunks.Chat) {
    const chatPath = path.join(assetsDir, foundChunks.Chat);
    const chatBytes = fs.statSync(chatPath).size;
    if (chatBytes > MAX_CHAT_LANDING_BYTES) {
      failures.push(
        `Chat landing shell chunk ${foundChunks.Chat} is ${(chatBytes / 1024).toFixed(2)} kB raw, exceeding ${(MAX_CHAT_LANDING_BYTES / 1024).toFixed(0)} kB ceiling`,
      );
    }
    const chatCode = fs.readFileSync(chatPath, "utf8");
    for (const name of [
      "ChatThread",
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
      checkNoStaticChunkEdge(`Chat landing chunk ${foundChunks.Chat}`, chatCode, name, foundChunks[name]);
    }
    for (const forbidden of [
      "chatDots",
      "drawChatDots",
      "chat-stage-dots",
      "useSmoothReveal",
      "chatScrollFollow",
      "MessageBubble",
    ]) {
      if (chatCode.includes(forbidden)) {
        failures.push(`Chat landing chunk ${foundChunks.Chat} must not reference ${forbidden}`);
      }
    }

    if (!fs.existsSync(distIndexHtmlPath)) {
      failures.push("dist/index.html not found — run `vite build` first");
    } else {
      const distIndexHtml = fs.readFileSync(distIndexHtmlPath, "utf8");
      const base = process.env.VITE_BASE_PATH || "/hub/";
      const normalizedBase = base.endsWith("/") ? base : `${base}/`;
      const expectedHref = `${normalizedBase}assets/${foundChunks.Chat}`;
      const preloadRe = new RegExp(
        `<link\\b[^>]*rel=["']modulepreload["'][^>]*href=["']${escapeRegex(expectedHref)}["']|<link\\b[^>]*href=["']${escapeRegex(expectedHref)}["'][^>]*rel=["']modulepreload["']`,
      );
      if (!preloadRe.test(distIndexHtml)) {
        failures.push(
          `dist/index.html must include <link rel="modulepreload" href="${expectedHref}"> for the Chat landing shell`,
        );
      }
    }
  }

  if (foundChunks.ChatThread) {
    const chatThreadCode = fs.readFileSync(path.join(assetsDir, foundChunks.ChatThread), "utf8");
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
      checkNoStaticChunkEdge(
        `ChatThread chunk ${foundChunks.ChatThread}`,
        chatThreadCode,
        name,
        foundChunks[name],
      );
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
  "Chunk split verification passed: Chat landing shell (<=15 kB raw, modulepreloaded), ChatThread, Login, Markdown (<=60 kB raw), ChatWidgets, ChatConfirmationCards, Guides, DeviceFrame, mockup scene groups, and per-guide locale modules are isolated async chunks.",
);
