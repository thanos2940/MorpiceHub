import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const appSrc = fs.readFileSync(path.join(root, "src/App.tsx"), "utf8");
const chatSrc = fs.readFileSync(path.join(root, "src/pages/Chat.tsx"), "utf8");
const chatWidgetsSrc = fs.readFileSync(path.join(root, "src/components/ChatWidgets.tsx"), "utf8");
const guidesSrc = fs.readFileSync(path.join(root, "src/pages/Guides.tsx"), "utf8");
const requestsSrc = fs.readFileSync(path.join(root, "src/pages/Requests.tsx"), "utf8");
const subtitlesSrc = fs.readFileSync(path.join(root, "src/pages/Subtitles.tsx"), "utf8");
const adminSrc = fs.readFileSync(path.join(root, "src/pages/Admin.tsx"), "utf8");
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
  "\\.\\./components/AdminChatWidgets",
  "AdminChatWidgets (../components/AdminChatWidgets)",
);
checkNoStaticImport(
  chatSrc,
  "src/pages/Chat.tsx",
  "\\.\\./utils/chatWidgets",
  "chatWidgets helpers (../utils/chatWidgets)",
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
  chatWidgetsSrc,
  "src/components/ChatWidgets.tsx",
  "\\./AdminChatWidgets",
  "AdminChatWidgets (./AdminChatWidgets)",
);
checkHasLazyImport(
  chatWidgetsSrc,
  "src/components/ChatWidgets.tsx",
  "\\./AdminChatWidgets",
  "AdminChatWidgets (./AdminChatWidgets)",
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
checkNoStaticImport(
  guidesSrc,
  "src/pages/Guides.tsx",
  "\\.\\./components/InlineErrorBanner",
  "InlineErrorBanner (../components/InlineErrorBanner)",
);
checkNoStaticImport(
  guidesSrc,
  "src/pages/Guides.tsx",
  "\\.\\./components/ScrollFadeStrip",
  "ScrollFadeStrip (../components/ScrollFadeStrip)",
);
checkNoStaticImport(
  guidesSrc,
  "src/pages/Guides.tsx",
  "\\.\\./components/Toast",
  "Toast (../components/Toast)",
);
checkNoStaticImport(
  guidesSrc,
  "src/pages/Guides.tsx",
  "\\./guides/InteractiveGuideViewer",
  "InteractiveGuideViewer (./guides/InteractiveGuideViewer)",
);
checkHasLazyImport(
  guidesSrc,
  "src/pages/Guides.tsx",
  "\\./guides/InteractiveGuideViewer",
  "InteractiveGuideViewer (./guides/InteractiveGuideViewer)",
);

const requestsLazyModules = [
  "DiscoverSearchSection",
  "LeavingSoonTab",
  "QuotaAlerts",
];
for (const modName of requestsLazyModules) {
  checkNoStaticImport(
    requestsSrc,
    "src/pages/Requests.tsx",
    `\\./requests/${modName}`,
    `${modName} (./requests/${modName})`,
  );
  checkHasLazyImport(
    requestsSrc,
    "src/pages/Requests.tsx",
    `\\./requests/${modName}`,
    `${modName} (./requests/${modName})`,
  );
}

checkNoStaticImport(
  subtitlesSrc,
  "src/pages/Subtitles.tsx",
  "\\./subtitles/SubtitleLibraryPicker",
  "SubtitleLibraryPicker (./subtitles/SubtitleLibraryPicker)",
);
checkHasLazyImport(
  subtitlesSrc,
  "src/pages/Subtitles.tsx",
  "\\./subtitles/SubtitleLibraryPicker",
  "SubtitleLibraryPicker (./subtitles/SubtitleLibraryPicker)",
);

// Guard Admin.tsx against static imports of non-default tab dependencies and tab modules.
const adminTabModules = [
  "ApprovalsTab",
  "DownloadsTab",
  "StreamsTab",
  "QuotasTab",
  "UsersTab",
  "MutationsTab",
  "RequestsTab",
  "IntegrationsTab",
];

checkNoStaticImport(
  adminSrc,
  "src/pages/Admin.tsx",
  "\\.\\./components/StuckNotice",
  "StuckNotice (../components/StuckNotice)",
);
checkNoStaticImport(
  adminSrc,
  "src/pages/Admin.tsx",
  "\\.\\./utils/media",
  "media helpers (../utils/media)",
);
checkNoStaticImport(
  adminSrc,
  "src/pages/Admin.tsx",
  "\\.\\./components/QuotaMeterRow",
  "QuotaMeterRow (../components/QuotaMeterRow)",
);
checkNoStaticImport(
  adminSrc,
  "src/pages/Admin.tsx",
  "\\.\\./utils/statusMappers",
  "statusMappers (../utils/statusMappers)",
);
checkNoStaticImport(
  adminSrc,
  "src/pages/Admin.tsx",
  "\\.\\./components/Switch",
  "Switch (../components/Switch)",
);
checkNoStaticImport(
  adminSrc,
  "src/pages/Admin.tsx",
  "\\.\\./hooks/useDownloadRemediation",
  "useDownloadRemediation (../hooks/useDownloadRemediation)",
);
checkNoStaticImport(
  adminSrc,
  "src/pages/Admin.tsx",
  "\\./admin/downloadDisplay",
  "downloadDisplay (./admin/downloadDisplay)",
);
for (const tabModule of adminTabModules) {
  checkNoStaticImport(
    adminSrc,
    "src/pages/Admin.tsx",
    `\\./admin/${tabModule}`,
    `${tabModule} (./admin/${tabModule})`,
  );
  checkHasLazyImport(
    adminSrc,
    "src/pages/Admin.tsx",
    `\\./admin/${tabModule}`,
    `${tabModule} (./admin/${tabModule})`,
  );
}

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

  const lazyRouteChunks = [
    "Chat",
    "Login",
    "Requests",
    "Admin",
    "Subtitles",
    "Account",
    "Guides",
  ];

  const requiredAsyncChunks = [
    ...lazyRouteChunks,
    "Markdown",
    "ChatWidgets",
    "AdminChatWidgets",
    "ChatConfirmationCards",
    "ChatHistorySheet",
    "ChatThreadSkeleton",
    "ui-shared",
    "media-shared",
    ...adminTabModules,
    "InteractiveGuideViewer",
    ...requestsLazyModules,
    "SubtitleLibraryPicker",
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

  if (foundChunks.Chat) {
    const chatCode = fs.readFileSync(path.join(assetsDir, foundChunks.Chat), "utf8");
    for (const name of [
      "Markdown",
      "ChatWidgets",
      "AdminChatWidgets",
      "ChatConfirmationCards",
      "ChatHistorySheet",
      "ChatThreadSkeleton",
      "ui-shared",
      "media-shared",
    ]) {
      checkNoStaticChunkEdge(`Chat chunk ${foundChunks.Chat}`, chatCode, name, foundChunks[name]);
    }
  }

  const MAX_MARKDOWN_CHUNK_BYTES = 25 * 1024;
  if (foundChunks.Markdown) {
    const markdownBytes = fs.statSync(path.join(assetsDir, foundChunks.Markdown)).size;
    if (markdownBytes > MAX_MARKDOWN_CHUNK_BYTES) {
      failures.push(
        `Markdown chunk ${foundChunks.Markdown} is ${(markdownBytes / 1024).toFixed(2)} kB raw, exceeding ${(MAX_MARKDOWN_CHUNK_BYTES / 1024).toFixed(0)} kB ceiling`,
      );
    }
  }

  const MAX_CHAT_WIDGETS_CHUNK_BYTES = 38 * 1024;
  if (foundChunks.ChatWidgets) {
    const chatWidgetsPath = path.join(assetsDir, foundChunks.ChatWidgets);
    const chatWidgetsBytes = fs.statSync(chatWidgetsPath).size;
    if (chatWidgetsBytes > MAX_CHAT_WIDGETS_CHUNK_BYTES) {
      failures.push(
        `ChatWidgets chunk ${foundChunks.ChatWidgets} is ${(chatWidgetsBytes / 1024).toFixed(2)} kB raw, exceeding ${(MAX_CHAT_WIDGETS_CHUNK_BYTES / 1024).toFixed(0)} kB ceiling`,
      );
    }
    const chatWidgetsCode = fs.readFileSync(chatWidgetsPath, "utf8");
    checkNoStaticChunkEdge(
      `ChatWidgets chunk ${foundChunks.ChatWidgets}`,
      chatWidgetsCode,
      "AdminChatWidgets",
      foundChunks.AdminChatWidgets,
    );
    checkNoStaticChunkEdge(
      `ChatWidgets chunk ${foundChunks.ChatWidgets}`,
      chatWidgetsCode,
      "Chat",
      foundChunks.Chat,
    );
  }

  if (foundChunks.AdminChatWidgets) {
    const adminChatWidgetsCode = fs.readFileSync(
      path.join(assetsDir, foundChunks.AdminChatWidgets),
      "utf8",
    );
    checkNoStaticChunkEdge(
      `AdminChatWidgets chunk ${foundChunks.AdminChatWidgets}`,
      adminChatWidgetsCode,
      "Chat",
      foundChunks.Chat,
    );
    checkNoStaticChunkEdge(
      `AdminChatWidgets chunk ${foundChunks.AdminChatWidgets}`,
      adminChatWidgetsCode,
      "ChatWidgets",
      foundChunks.ChatWidgets,
    );
  }

  if (foundChunks.Guides) {
    const guidesCode = fs.readFileSync(path.join(assetsDir, foundChunks.Guides), "utf8");
    for (const name of [
      "ui-shared",
      "InteractiveGuideViewer",
      "DeviceFrame",
      ...guideSceneChunks,
      ...guideLocaleChunks,
    ]) {
      checkNoStaticChunkEdge(`Guides chunk ${foundChunks.Guides}`, guidesCode, name, foundChunks[name]);
    }
  }

  if (foundChunks.Requests) {
    const requestsCode = fs.readFileSync(path.join(assetsDir, foundChunks.Requests), "utf8");
    for (const name of requestsLazyModules) {
      checkNoStaticChunkEdge(
        `Requests chunk ${foundChunks.Requests}`,
        requestsCode,
        name,
        foundChunks[name],
      );
    }
  }

  if (foundChunks.Subtitles) {
    const subtitlesCode = fs.readFileSync(path.join(assetsDir, foundChunks.Subtitles), "utf8");
    checkNoStaticChunkEdge(
      `Subtitles chunk ${foundChunks.Subtitles}`,
      subtitlesCode,
      "SubtitleLibraryPicker",
      foundChunks.SubtitleLibraryPicker,
    );
  }

  if (foundChunks.Admin) {
    const adminCode = fs.readFileSync(path.join(assetsDir, foundChunks.Admin), "utf8");
    for (const name of adminTabModules) {
      checkNoStaticChunkEdge(`Admin chunk ${foundChunks.Admin}`, adminCode, name, foundChunks[name]);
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

  // 3. Verify every lazy route's transitive static import closure stays at <= 6
  // non-vendor chunks (excluding the already-loaded entry chunk) so transitions
  // fit in a single HTTP/1.1 6-connection wave.
  const MAX_ROUTE_NON_VENDOR_CHUNKS = 6;
  const jsFiles = files.filter((f) => f.endsWith(".js"));
  const staticImportsByFile = new Map();
  const staticImportRe = /(?:from\s*|\bimport\s*)["']\.\/([^"']+\.js)["']/g;
  for (const file of jsFiles) {
    const code = fs.readFileSync(path.join(assetsDir, file), "utf8");
    const deps = [];
    let match;
    while ((match = staticImportRe.exec(code)) !== null) {
      deps.push(match[1]);
    }
    staticImportsByFile.set(file, deps);
  }

  function getStaticClosure(startFile) {
    const visited = new Set();
    const stack = [startFile];
    while (stack.length > 0) {
      const current = stack.pop();
      if (visited.has(current)) continue;
      visited.add(current);
      for (const dep of staticImportsByFile.get(current) ?? []) {
        if (!visited.has(dep)) stack.push(dep);
      }
    }
    return [...visited];
  }

  for (const routeName of lazyRouteChunks) {
    const routeFile = foundChunks[routeName];
    if (!routeFile) continue;
    const nonVendorClosure = getStaticClosure(routeFile).filter(
      (f) => !/^vendor-[^.]+\.js$/.test(f) && f !== entryChunk,
    );
    if (nonVendorClosure.length > MAX_ROUTE_NON_VENDOR_CHUNKS) {
      failures.push(
        `Lazy route ${routeName} (${routeFile}) static import closure has ${nonVendorClosure.length} non-vendor chunks (max ${MAX_ROUTE_NON_VENDOR_CHUNKS}): ${nonVendorClosure.join(", ")}`,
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
  "Chunk split verification passed: Chat, Login, Markdown (<=25 kB raw), ChatWidgets (<=38 kB raw), AdminChatWidgets, ChatConfirmationCards, ui-shared, media-shared, Admin + 8 lazy tabs, Guides, DeviceFrame, mockup scene groups, and per-guide locale modules are isolated async chunks, and all lazy routes stay within 6 non-vendor chunks.",
);
