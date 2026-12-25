import path from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";
import { stampServiceWorkerCacheVersion } from "./scripts/stamp-sw-cache.mjs";

const base = process.env.VITE_BASE_PATH || "/hub/";
const basePrefix = base.replace(/\/$/, "");
const apiProxy = {
  target: "http://127.0.0.1:2940",
  changeOrigin: true,
};

const VENDOR_PACKAGES = new Set([
  "react",
  "react-dom",
  "react-router",
  "react-router-dom",
  "@remix-run/router",
  "i18next",
  "react-i18next",
  "scheduler",
  "html-parse-stringify",
  "void-elements",
  "@babel/runtime",
  "loose-envify",
  "js-tokens",
]);

const UI_SHEET_MODULES = new Set([
  "src/components/Sheet.tsx",
]);

const UI_NOTIFICATIONS_MODULES = new Set([
  "src/components/Notifications.tsx",
  "src/components/Switch.tsx",
]);

const UI_PRIMITIVES_MODULES = new Set([
  "src/components/EmptyState.tsx",
  "src/components/InlineErrorBanner.tsx",
  "src/components/ServiceStatusNotice.tsx",
  "src/components/ScrollFadeStrip.tsx",
  "src/components/FilterStripSkeleton.tsx",
  "src/components/PullToRefresh.tsx",
  "src/components/Motion.tsx",
]);

const MEDIA_POSTERS_MODULES = new Set([
  "src/components/DebouncedSearchInput.tsx",
  "src/components/Poster.tsx",
  "src/components/FadeImage.tsx",
  "src/utils/tmdbImage.ts",
  "src/components/MediaSkeletons.tsx",
]);

const MEDIA_REQUESTS_MODULES = new Set([
  "src/components/StuckNotice.tsx",
  "src/utils/media.ts",
  "src/utils/statusMappers.ts",
]);

// Shared core icons, scroll helper, and focusable selector (already preloaded via scroll-*.js).
// Keeping focusable.ts here avoids a static edge from lazy-shared (useModalDialog) to
// lazy-focus (useTransitionFocus) so Requests and Admin stay within 6 non-vendor chunks.
const CORE_SCROLL_MODULES = new Set([
  "src/components/Icons.tsx",
  "src/utils/scroll.ts",
  "src/utils/focusable.ts",
]);

// Minimal focus-management helper shared by Login, Chat, Subtitles, and Notifications.
// Kept separate from lazy-shared so /login never downloads the authenticated route shell.
const LAZY_FOCUS_MODULES = new Set([
  "src/hooks/useTransitionFocus.ts",
]);

// Minimal authenticated route-shell chunk (never preloaded on initial boot).
// Holds NavBar, ChunkErrorBoundary (which statically imports useModalDialog for
// offline overlay error dialogs), useModalDialog/usePresence (so Chat stays
// isolated from ui-sheet), swipe-back/haptics, ChatBusyContext (so
// ChatWidgets/AdminChatWidgets stay isolated from Chat without adding a 7th chunk
// to Chat's closure), useOfflineActionGuard, and the four Requests-shared helpers
// so Requests stays within the verify-chunks 6-chunk budget. Including dynamically
// imported LayoutReportHost.tsx marks lazy-shared as a dynamic entry in Rollup so
// entry-shared modules (api.ts, LiveAnnouncer.tsx) stay in index-*.js.
const LAZY_SHARED_MODULES = new Set([
  "src/components/NavBar.tsx",
  "src/components/ChunkErrorBoundary.tsx",
  "src/components/ChatBusyContext.tsx",
  "src/hooks/useModalDialog.ts",
  "src/hooks/usePresence.ts",
  "src/hooks/useSwipeBack.ts",
  "src/utils/dragFrame.ts",
  "src/utils/gestureLock.ts",
  "src/utils/haptics.ts",
  "src/hooks/useOfflineActionGuard.ts",
  "src/components/LayoutReportHost.tsx",
  "src/utils/maintenanceDegraded.ts",
  "src/hooks/useSnapshotSavedAt.ts",
  "src/components/SnapshotFreshnessNotice.tsx",
  "src/hooks/useUndoableDelete.ts",
]);

function getNodeModulePackageName(normalizedId: string): string | null {
  const marker = "/node_modules/";
  const idx = normalizedId.lastIndexOf(marker);
  if (idx === -1) return null;
  const rest = normalizedId.slice(idx + marker.length);
  const parts = rest.split("/");
  if (parts[0]?.startsWith("@") && parts.length >= 2) {
    return `${parts[0]}/${parts[1]}`;
  }
  return parts[0] ?? null;
}

function getFrontendSrcPath(normalizedId: string): string | null {
  const marker = "/src/";
  const idx = normalizedId.lastIndexOf(marker);
  if (idx === -1) return null;
  return normalizedId.slice(idx + 1);
}

function stampServiceWorkerPlugin(): Plugin {
  let resolvedOutDir = path.resolve(process.cwd(), "dist");
  return {
    name: "morpicehub-stamp-sw-cache",
    apply: "build",
    configResolved(config) {
      resolvedOutDir = path.resolve(config.root, config.build.outDir);
    },
    closeBundle() {
      stampServiceWorkerCacheVersion(resolvedOutDir);
    },
  };
}

export default defineConfig({
  base,
  plugins: [react(), stampServiceWorkerPlugin()],
  server: {
    port: 5173,
    proxy: {
      // In development the SPA runs on Vite and the API on uvicorn.
      // In production FastAPI serves both, so no proxy is involved.
      "/api": apiProxy,
      ...(basePrefix ? { [`${basePrefix}/api`]: apiProxy } : {}),
    },
  },
  build: {
    outDir: "dist",
    sourcemap: false,
    rollupOptions: {
      output: {
        // Keep Rollup from hoisting entry-chunk dependencies (api, Icons,
        // appConfig, haptics, etc.) into domain chunks or media chunks, and
        // avoid bare transitive static imports on lazy tabs (e.g. Admin tabs).
        onlyExplicitManualChunks: true,
        hoistTransitiveImports: false,
        manualChunks(id) {
          const cleanId = id.replace(/\\/g, "/").split("?")[0];

          // Preserve the exact vendor chunk (react, react-dom, react/jsx-runtime,
          // react-router-dom, i18next, react-i18next and their transitive deps).
          const pkgName = getNodeModulePackageName(cleanId);
          if ((pkgName && VENDOR_PACKAGES.has(pkgName)) || cleanId.includes("commonjsHelpers")) {
            return "vendor";
          }

          const srcPath = getFrontendSrcPath(cleanId);
          if (!srcPath) return undefined;

          if (UI_SHEET_MODULES.has(srcPath)) {
            return "ui-sheet";
          }
          if (UI_NOTIFICATIONS_MODULES.has(srcPath)) {
            return "ui-notifications";
          }
          if (UI_PRIMITIVES_MODULES.has(srcPath)) {
            return "ui-primitives";
          }
          if (MEDIA_POSTERS_MODULES.has(srcPath)) {
            return "media-posters";
          }
          if (MEDIA_REQUESTS_MODULES.has(srcPath)) {
            return "media-requests";
          }
          if (CORE_SCROLL_MODULES.has(srcPath)) {
            return "scroll";
          }
          if (LAZY_FOCUS_MODULES.has(srcPath)) {
            return "lazy-focus";
          }
          if (LAZY_SHARED_MODULES.has(srcPath)) {
            return "lazy-shared";
          }

          return undefined;
        },
      },
    },
  },
});
