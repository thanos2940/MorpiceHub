import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const appSrc = fs.readFileSync(path.join(root, "src/App.tsx"), "utf8");
const layoutSrc = fs.readFileSync(path.join(root, "src/components/Layout.tsx"), "utf8");
const chatSrc = fs.readFileSync(path.join(root, "src/pages/Chat.tsx"), "utf8");
const chatWidgetsSrc = fs.readFileSync(path.join(root, "src/components/ChatWidgets.tsx"), "utf8");
const adminChatWidgetsSrc = fs.readFileSync(
  path.join(root, "src/components/AdminChatWidgets.tsx"),
  "utf8",
);
const chatConfirmationCardsSrc = fs.readFileSync(
  path.join(root, "src/components/ChatConfirmationCards.tsx"),
  "utf8",
);
const guidesSrc = fs.readFileSync(path.join(root, "src/pages/Guides.tsx"), "utf8");
const adminSrc = fs.readFileSync(path.join(root, "src/pages/Admin.tsx"), "utf8");
const accountSrc = fs.readFileSync(path.join(root, "src/pages/Account.tsx"), "utf8");
const guideViewerSrc = fs.readFileSync(path.join(root, "src/pages/guides/InteractiveGuideViewer.tsx"), "utf8");
const requestsSrc = fs.readFileSync(path.join(root, "src/pages/Requests.tsx"), "utf8");
const subtitlesSrc = fs.readFileSync(path.join(root, "src/pages/Subtitles.tsx"), "utf8");
const toastProviderSrc = fs.readFileSync(path.join(root, "src/components/ToastProvider.tsx"), "utf8");
const toastHostSrc = fs.readFileSync(path.join(root, "src/components/ToastHost.tsx"), "utf8");
const markdownSrc = fs.readFileSync(path.join(root, "src/components/Markdown.tsx"), "utf8");
const statusBannerSlotSrc = fs.readFileSync(path.join(root, "src/components/StatusBannerSlot.tsx"), "utf8");
const prefetchSrc = fs.readFileSync(path.join(root, "src/prefetch.ts"), "utf8");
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
  const re = new RegExp(`(?:\\blazy|\\bretryableLazy)\\(\\s*\\(\\)\\s*=>[\\s\\S]*?import\\(\\s*["']${specifierPattern}["']\\s*\\)`);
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
  layoutSrc,
  "src/components/Layout.tsx",
  "\\./ChunkErrorBoundary",
  "ChunkErrorBoundary (./ChunkErrorBoundary)",
);
checkNoStaticImport(
  layoutSrc,
  "src/components/Layout.tsx",
  "\\.\\./hooks/useTabSwipe",
  "useTabSwipe (../hooks/useTabSwipe)",
);
checkHasLazyImport(
  layoutSrc,
  "src/components/Layout.tsx",
  "\\./LayoutReportHost",
  "LayoutReportHost (./LayoutReportHost)",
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

const chatUserWidgetModules = [
  "ChatQuotaWidget",
  "ChatMediaStatusWidgets",
  "ChatMediaDetailWidgets",
  "ChatListWidgets",
];
const chatAdminWidgetModules = [
  "AdminQuotasWidget",
  "AdminQueueWidgets",
  "AdminStatusWidgets",
];
const chatOverlaySubChunks = [
  ...chatUserWidgetModules,
  ...chatAdminWidgetModules,
  "AdminConfirmationCards",
];

checkNoStaticImport(
  markdownSrc,
  "src/components/Markdown.tsx",
  "\\./MarkdownTableScroll",
  "MarkdownTableScroll (./MarkdownTableScroll)",
);
checkHasLazyImport(
  markdownSrc,
  "src/components/Markdown.tsx",
  "\\./MarkdownTableScroll",
  "MarkdownTableScroll (./MarkdownTableScroll)",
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
  chatWidgetsSrc,
  "src/components/ChatWidgets.tsx",
  "\\./QuotaMeterRow",
  "QuotaMeterRow (./QuotaMeterRow)",
);
checkNoStaticImport(
  chatWidgetsSrc,
  "src/components/ChatWidgets.tsx",
  "\\./Motion",
  "Motion / ui-primitives (./Motion)",
);
checkNoStaticImport(
  chatWidgetsSrc,
  "src/components/ChatWidgets.tsx",
  "\\./Poster",
  "Poster / media-posters (./Poster)",
);
for (const modName of chatUserWidgetModules) {
  checkNoStaticImport(
    chatWidgetsSrc,
    "src/components/ChatWidgets.tsx",
    `\\./chat/${modName}`,
    `${modName} (./chat/${modName})`,
  );
  checkHasLazyImport(
    chatWidgetsSrc,
    "src/components/ChatWidgets.tsx",
    `\\./chat/${modName}`,
    `${modName} (./chat/${modName})`,
  );
}

checkNoStaticImport(
  adminChatWidgetsSrc,
  "src/components/AdminChatWidgets.tsx",
  "\\./QuotaMeterRow",
  "QuotaMeterRow (./QuotaMeterRow)",
);
checkNoStaticImport(
  adminChatWidgetsSrc,
  "src/components/AdminChatWidgets.tsx",
  "\\./Motion",
  "Motion / ui-primitives (./Motion)",
);
checkNoStaticImport(
  adminChatWidgetsSrc,
  "src/components/AdminChatWidgets.tsx",
  "\\./Poster",
  "Poster / media-posters (./Poster)",
);
for (const modName of chatAdminWidgetModules) {
  checkNoStaticImport(
    adminChatWidgetsSrc,
    "src/components/AdminChatWidgets.tsx",
    `\\./chat/${modName}`,
    `${modName} (./chat/${modName})`,
  );
  checkHasLazyImport(
    adminChatWidgetsSrc,
    "src/components/AdminChatWidgets.tsx",
    `\\./chat/${modName}`,
    `${modName} (./chat/${modName})`,
  );
}

checkNoStaticImport(
  chatConfirmationCardsSrc,
  "src/components/ChatConfirmationCards.tsx",
  "\\./Notifications",
  "NotifyPrompt (./Notifications)",
);
checkHasLazyImport(
  chatConfirmationCardsSrc,
  "src/components/ChatConfirmationCards.tsx",
  "\\./Notifications",
  "NotifyPrompt (./Notifications)",
);
checkNoStaticImport(
  chatConfirmationCardsSrc,
  "src/components/ChatConfirmationCards.tsx",
  "\\.\\./utils/widgetI18n",
  "widgetI18n (../utils/widgetI18n)",
);
checkNoStaticImport(
  chatConfirmationCardsSrc,
  "src/components/ChatConfirmationCards.tsx",
  "\\./chat/AdminConfirmationCards",
  "AdminConfirmationCards (./chat/AdminConfirmationCards)",
);
checkHasLazyImport(
  chatConfirmationCardsSrc,
  "src/components/ChatConfirmationCards.tsx",
  "\\./chat/AdminConfirmationCards",
  "AdminConfirmationCards (./chat/AdminConfirmationCards)",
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
checkNoStaticImport(
  toastProviderSrc,
  "src/components/ToastProvider.tsx",
  "\\./Toast",
  "Toast (./Toast)",
);
checkNoStaticImport(
  toastProviderSrc,
  "src/components/ToastProvider.tsx",
  "\\.\\./utils/undoCoordinator",
  "UndoCoordinator (../utils/undoCoordinator)",
);
if (/\bclass\s+UndoCoordinator\b/.test(toastProviderSrc)) {
  failures.push("src/components/ToastProvider.tsx must not inline class UndoCoordinator");
}
checkHasLazyImport(
  toastProviderSrc,
  "src/components/ToastProvider.tsx",
  "\\./ToastHost",
  "ToastHost (./ToastHost)",
);
checkNoStaticImport(toastHostSrc, "src/components/ToastHost.tsx", "\\./Toast", "Toast (./Toast)");
checkHasLazyImport(toastHostSrc, "src/components/ToastHost.tsx", "\\./Toast", "Toast (./Toast)");

checkNoStaticImport(
  statusBannerSlotSrc,
  "src/components/StatusBannerSlot.tsx",
  "\\./SessionExpiredBanner",
  "SessionExpiredBanner (./SessionExpiredBanner)",
);
checkNoStaticImport(
  statusBannerSlotSrc,
  "src/components/StatusBannerSlot.tsx",
  "\\.\\./hooks/usePlexSignIn",
  "usePlexSignIn (../hooks/usePlexSignIn)",
);
checkNoStaticImport(
  statusBannerSlotSrc,
  "src/components/StatusBannerSlot.tsx",
  "\\.\\./utils/loginErrors",
  "loginErrors (../utils/loginErrors)",
);
checkHasLazyImport(
  statusBannerSlotSrc,
  "src/components/StatusBannerSlot.tsx",
  "\\./SessionExpiredBanner",
  "SessionExpiredBanner (./SessionExpiredBanner)",
);

checkNoStaticImport(
  prefetchSrc,
  "src/prefetch.ts",
  "\\./prefetchAdmin",
  "prefetchAdmin (./prefetchAdmin)",
);
if (!/\bimport\(\s*["']\.\/prefetchAdmin["']\s*\)/.test(prefetchSrc)) {
  failures.push("src/prefetch.ts must dynamically import ./prefetchAdmin for admin routes");
}
if (/["']\.\/pages\/admin\/[A-Za-z]+Tab["']/.test(prefetchSrc)) {
  failures.push("src/prefetch.ts must not directly register ./pages/admin/*Tab loaders");
}
checkNoStaticImport(
  guideViewerSrc,
  "src/pages/guides/InteractiveGuideViewer.tsx",
  "\\.\\./\\.\\./components/Toast",
  "Toast (../../components/Toast)",
);
checkHasLazyImport(
  guideViewerSrc,
  "src/pages/guides/InteractiveGuideViewer.tsx",
  "\\.\\./\\.\\./components/DeviceFrame",
  "DeviceFrame (../../components/DeviceFrame)",
);

checkNoStaticImport(
  accountSrc,
  "src/pages/Account.tsx",
  "\\.\\./components/PWAInstallModal",
  "PWAInstallModal (../components/PWAInstallModal)",
);
checkHasLazyImport(
  accountSrc,
  "src/pages/Account.tsx",
  "\\.\\./components/PWAInstallModal",
  "PWAInstallModal (../components/PWAInstallModal)",
);
checkNoStaticImport(
  accountSrc,
  "src/pages/Account.tsx",
  "\\.\\./components/Sheet",
  "Sheet/ConfirmSheet (../components/Sheet)",
);
checkHasLazyImport(
  accountSrc,
  "src/pages/Account.tsx",
  "\\.\\./components/Sheet",
  "Sheet/ConfirmSheet (../components/Sheet)",
);

for (const [pageSrc, pageLabel] of [
  [requestsSrc, "src/pages/Requests.tsx"],
  [subtitlesSrc, "src/pages/Subtitles.tsx"],
]) {
  checkNoStaticImport(pageSrc, pageLabel, "\\.\\./components/Toast", "Toast (../components/Toast)");
  checkNoStaticImport(pageSrc, pageLabel, "\\.\\./components/Sheet", "Sheet/ConfirmSheet (../components/Sheet)");
  checkHasLazyImport(pageSrc, pageLabel, "\\.\\./components/Sheet", "Sheet/ConfirmSheet (../components/Sheet)");
  checkNoStaticImport(
    pageSrc,
    pageLabel,
    "\\.\\./components/Notifications",
    "NotifyPrompt (../components/Notifications)",
  );
  checkHasLazyImport(
    pageSrc,
    pageLabel,
    "\\.\\./components/Notifications",
    "NotifyPrompt (../components/Notifications)",
  );
}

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
  "\\.\\./components/Sheet",
  "Sheet/ConfirmSheet (../components/Sheet)",
);
checkHasLazyImport(
  adminSrc,
  "src/pages/Admin.tsx",
  "\\.\\./components/Sheet",
  "Sheet/ConfirmSheet (../components/Sheet)",
);
checkNoStaticImport(
  adminSrc,
  "src/pages/Admin.tsx",
  "\\.\\./components/Toast",
  "Toast (../components/Toast)",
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

  const legacyUiShared = files.find((f) => /^ui-shared-[^.]+\.js$/.test(f));
  if (legacyUiShared) {
    failures.push(`Monolithic ui-shared chunk must not be emitted (${legacyUiShared})`);
  }

  const legacyCoreShared = files.find((f) => /^core-shared-[^.]+\.js$/.test(f));
  if (legacyCoreShared) {
    failures.push(`Legacy core-shared chunk must not be emitted (${legacyCoreShared})`);
  }

  const legacyMediaShared = files.find((f) => /^media-shared-[^.]+\.js$/.test(f));
  if (legacyMediaShared) {
    failures.push(`Monolithic media-shared chunk must not be emitted (${legacyMediaShared})`);
  }

  const uiDomainChunks = [
    "ui-primitives",
    "ui-notifications",
    "ui-sheet",
    "Toast",
    "PWAInstallPrompt",
    "PWAInstallModal",
  ];

  const mediaDomainChunks = [
    "media-posters",
    "media-requests",
    "QuotaMeterRow",
  ];

  const requiredAsyncChunks = [
    ...lazyRouteChunks,
    "lazy-shared",
    "lazy-focus",
    "lazy-dialog",
    "useTabSwipe",
    "SessionExpiredBanner",
    "usePlexSignIn",
    "prefetchAdmin",
    "Markdown",
    "MarkdownTableScroll",
    "ChatWidgets",
    "AdminChatWidgets",
    "ChatConfirmationCards",
    ...chatOverlaySubChunks,
    "ChatHistorySheet",
    ...uiDomainChunks,
    ...mediaDomainChunks,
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
    for (const tabModule of adminTabModules) {
      const tabChunkFile = foundChunks[tabModule];
      if (tabChunkFile && entryCode.includes(tabChunkFile)) {
        failures.push(
          `Entry chunk ${entryChunk} must not reference admin tab chunk ${tabChunkFile} (${tabModule})`,
        );
      }
    }
    if (entryCode.includes("setLiveHandlers") || entryCode.includes("inFlightCounts")) {
      failures.push(`Entry chunk ${entryChunk} must not inline UndoCoordinator implementation`);
    }
  }

  const distIndexHtmlPath = path.join(root, "dist/index.html");
  if (!fs.existsSync(distIndexHtmlPath)) {
    failures.push("dist/index.html not found — run `vite build` first");
  } else {
    const distIndexHtml = fs.readFileSync(distIndexHtmlPath, "utf8");
    const linkTagRe = /<link\b[^>]*>/gi;
    let linkMatch;
    while ((linkMatch = linkTagRe.exec(distIndexHtml)) !== null) {
      const tag = linkMatch[0];
      if (!/\brel=["']modulepreload["']/i.test(tag)) continue;
      const hrefMatch = /\bhref=["']([^"']+)["']/i.exec(tag);
      const href = hrefMatch?.[1] ?? "";
      if (
        /(?:^|\/)(?:core-shared|lazy-shared|lazy-focus|lazy-dialog|useTabSwipe|LayoutReportHost|SessionExpiredBanner|usePlexSignIn|prefetchAdmin)-[^./]+\.js$/.test(
          href,
        )
      ) {
        failures.push(`dist/index.html must not eagerly modulepreload ${href}`);
      }
    }
  }

  if (foundChunks.Chat) {
    const chatCode = fs.readFileSync(path.join(assetsDir, foundChunks.Chat), "utf8");
    for (const name of [
      "Markdown",
      "ChatWidgets",
      "AdminChatWidgets",
      "ChatConfirmationCards",
      ...chatOverlaySubChunks,
      "ChatHistorySheet",
      ...uiDomainChunks,
      ...mediaDomainChunks,
    ]) {
      checkNoStaticChunkEdge(`Chat chunk ${foundChunks.Chat}`, chatCode, name, foundChunks[name]);
    }
  }

  const lazySharedChunkCeilings = [
    ["lazy-shared", 19 * 1024],
    ["lazy-focus", 4 * 1024],
    ["lazy-dialog", 4 * 1024],
  ];
  const uiChunkCeilings = [
    ["ui-primitives", 10 * 1024],
    ["ui-notifications", 10 * 1024],
    ["ui-sheet", 12 * 1024],
    ["Toast", 13 * 1024],
    ["PWAInstallPrompt", 4 * 1024],
    ["PWAInstallModal", 4 * 1024],
  ];
  const mediaChunkCeilings = [
    ["media-posters", 8 * 1024],
    ["media-requests", 12 * 1024],
    ["QuotaMeterRow", 4 * 1024],
  ];
  for (const [name, maxBytes] of [
    ...lazySharedChunkCeilings,
    ...uiChunkCeilings,
    ...mediaChunkCeilings,
  ]) {
    if (!foundChunks[name]) continue;
    const bytes = fs.statSync(path.join(assetsDir, foundChunks[name])).size;
    if (bytes > maxBytes) {
      failures.push(
        `${name} chunk ${foundChunks[name]} is ${(bytes / 1024).toFixed(2)} kB raw, exceeding ${(maxBytes / 1024).toFixed(0)} kB ceiling`,
      );
    }
  }

  if (foundChunks.Login) {
    const loginCode = fs.readFileSync(path.join(assetsDir, foundChunks.Login), "utf8");
    checkNoStaticChunkEdge(
      `Login chunk ${foundChunks.Login}`,
      loginCode,
      "lazy-shared",
      foundChunks["lazy-shared"],
    );
    if (foundChunks["lazy-focus"]) {
      const escapedFocus = escapeRegex(foundChunks["lazy-focus"]);
      const focusEdgeRe = new RegExp(`(?:from\\s*|\\bimport\\s*)["']\\./${escapedFocus}["']`);
      if (!focusEdgeRe.test(loginCode)) {
        failures.push(
          `Login chunk ${foundChunks.Login} must statically import ${foundChunks["lazy-focus"]} (lazy-focus)`,
        );
      }
    }
  }

  const MAX_MARKDOWN_CHUNK_BYTES = 25 * 1024;
  if (foundChunks.Markdown) {
    const markdownPath = path.join(assetsDir, foundChunks.Markdown);
    const markdownBytes = fs.statSync(markdownPath).size;
    if (markdownBytes > MAX_MARKDOWN_CHUNK_BYTES) {
      failures.push(
        `Markdown chunk ${foundChunks.Markdown} is ${(markdownBytes / 1024).toFixed(2)} kB raw, exceeding ${(MAX_MARKDOWN_CHUNK_BYTES / 1024).toFixed(0)} kB ceiling`,
      );
    }
    const markdownCode = fs.readFileSync(markdownPath, "utf8");
    checkNoStaticChunkEdge(
      `Markdown chunk ${foundChunks.Markdown}`,
      markdownCode,
      "lazy-shared",
      foundChunks["lazy-shared"],
    );
    checkNoStaticChunkEdge(
      `Markdown chunk ${foundChunks.Markdown}`,
      markdownCode,
      "MarkdownTableScroll",
      foundChunks.MarkdownTableScroll,
    );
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
    for (const name of [
      "AdminChatWidgets",
      "Chat",
      "QuotaMeterRow",
      "ui-primitives",
      "media-posters",
      ...chatOverlaySubChunks,
    ]) {
      checkNoStaticChunkEdge(
        `ChatWidgets chunk ${foundChunks.ChatWidgets}`,
        chatWidgetsCode,
        name,
        foundChunks[name],
      );
    }
  }

  if (foundChunks.AdminChatWidgets) {
    const adminChatWidgetsCode = fs.readFileSync(
      path.join(assetsDir, foundChunks.AdminChatWidgets),
      "utf8",
    );
    for (const name of [
      "Chat",
      "ChatWidgets",
      "QuotaMeterRow",
      "ui-primitives",
      "media-posters",
      ...chatAdminWidgetModules,
    ]) {
      checkNoStaticChunkEdge(
        `AdminChatWidgets chunk ${foundChunks.AdminChatWidgets}`,
        adminChatWidgetsCode,
        name,
        foundChunks[name],
      );
    }
  }

  if (foundChunks.ChatConfirmationCards) {
    const confirmCode = fs.readFileSync(
      path.join(assetsDir, foundChunks.ChatConfirmationCards),
      "utf8",
    );
    const widgetI18nFile = files.find((f) => /^widgetI18n-[^.]+\.js$/.test(f));
    checkNoStaticChunkEdge(
      `ChatConfirmationCards chunk ${foundChunks.ChatConfirmationCards}`,
      confirmCode,
      "ui-notifications",
      foundChunks["ui-notifications"],
    );
    checkNoStaticChunkEdge(
      `ChatConfirmationCards chunk ${foundChunks.ChatConfirmationCards}`,
      confirmCode,
      "widgetI18n",
      widgetI18nFile,
    );
    checkNoStaticChunkEdge(
      `ChatConfirmationCards chunk ${foundChunks.ChatConfirmationCards}`,
      confirmCode,
      "AdminConfirmationCards",
      foundChunks.AdminConfirmationCards,
    );
  }

  if (foundChunks.Guides) {
    const guidesCode = fs.readFileSync(path.join(assetsDir, foundChunks.Guides), "utf8");
    for (const name of [
      "DeviceFrame",
      ...guideSceneChunks,
      ...guideLocaleChunks,
      "ui-notifications",
      "ui-sheet",
      "Toast",
      "PWAInstallPrompt",
      "PWAInstallModal",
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
    for (const name of [
      "SubtitleLibraryPicker",
      "media-requests",
      "QuotaMeterRow",
    ]) {
      checkNoStaticChunkEdge(
        `Subtitles chunk ${foundChunks.Subtitles}`,
        subtitlesCode,
        name,
        foundChunks[name],
      );
    }
  }

  if (foundChunks.Admin) {
    const adminCode = fs.readFileSync(path.join(assetsDir, foundChunks.Admin), "utf8");
    for (const name of [
      ...adminTabModules,
      "ui-notifications",
      "ui-sheet",
      "Toast",
      "PWAInstallPrompt",
      "PWAInstallModal",
      ...mediaDomainChunks,
    ]) {
      checkNoStaticChunkEdge(`Admin chunk ${foundChunks.Admin}`, adminCode, name, foundChunks[name]);
    }
  }

  for (const lazyName of ["ChatConfirmationCards", "IntegrationsTab", "UsersTab"]) {
    if (!foundChunks[lazyName]) continue;
    const lazyCode = fs.readFileSync(path.join(assetsDir, foundChunks[lazyName]), "utf8");
    checkNoStaticChunkEdge(
      `${lazyName} chunk ${foundChunks[lazyName]}`,
      lazyCode,
      "ui-primitives",
      foundChunks["ui-primitives"],
    );
  }

  if (foundChunks.Account) {
    const accountCode = fs.readFileSync(path.join(assetsDir, foundChunks.Account), "utf8");
    for (const name of [
      "ui-primitives",
      "ui-sheet",
      "Toast",
      "PWAInstallPrompt",
      "PWAInstallModal",
    ]) {
      checkNoStaticChunkEdge(`Account chunk ${foundChunks.Account}`, accountCode, name, foundChunks[name]);
    }
  }

  for (const routeName of ["Requests", "Subtitles"]) {
    if (!foundChunks[routeName]) continue;
    const routeCode = fs.readFileSync(path.join(assetsDir, foundChunks[routeName]), "utf8");
    for (const name of [
      "ui-notifications",
      "ui-sheet",
      "Toast",
      "PWAInstallPrompt",
      "PWAInstallModal",
    ]) {
      checkNoStaticChunkEdge(`${routeName} chunk ${foundChunks[routeName]}`, routeCode, name, foundChunks[name]);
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

  const waveCheckedChunks = [
    ...lazyRouteChunks,
    "ChatWidgets",
    "AdminChatWidgets",
    "ChatConfirmationCards",
    ...chatOverlaySubChunks,
  ];
  for (const chunkName of waveCheckedChunks) {
    const chunkFile = foundChunks[chunkName];
    if (!chunkFile) continue;
    const nonVendorClosure = getStaticClosure(chunkFile).filter(
      (f) => !/^vendor-[^.]+\.js$/.test(f) && f !== entryChunk,
    );
    if (nonVendorClosure.length > MAX_ROUTE_NON_VENDOR_CHUNKS) {
      failures.push(
        `Lazy chunk ${chunkName} (${chunkFile}) static import closure has ${nonVendorClosure.length} non-vendor chunks (max ${MAX_ROUTE_NON_VENDOR_CHUNKS}): ${nonVendorClosure.join(", ")}`,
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
  "Chunk split verification passed: Chat, Login (isolated from lazy-shared), lazy-shared (<=19 kB), lazy-focus (<=4 kB), lazy-dialog (<=4 kB), useTabSwipe, SessionExpiredBanner, usePlexSignIn, prefetchAdmin, Markdown (<=25 kB raw, isolated from lazy-shared), MarkdownTableScroll, ChatWidgets (<=38 kB raw), AdminChatWidgets, ChatConfirmationCards, ui-primitives (<=10 kB), ui-notifications (<=10 kB), ui-sheet (<=12 kB), Toast (<=13 kB), PWAInstallPrompt (<=4 kB), PWAInstallModal (<=4 kB), media-posters (<=8 kB), media-requests (<=12 kB), QuotaMeterRow (<=4 kB), Admin + 8 lazy tabs, Guides, DeviceFrame, mockup scene groups, and per-guide locale modules are isolated async chunks, dist/index.html preloads no lazy-shared/lazy-focus/lazy-dialog/core-shared/async-bridge chunk, and all lazy routes stay within 6 non-vendor chunks.",
);
