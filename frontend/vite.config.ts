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

const UI_SHARED_MODULES = new Set([
  "src/components/Sheet.tsx",
  "src/hooks/useModalDialog.ts",
  "src/components/Toast.tsx",
  "src/components/ScrollFadeStrip.tsx",
  "src/components/PullToRefresh.tsx",
  "src/components/Notifications.tsx",
  "src/components/Switch.tsx",
  "src/components/Motion.tsx",
  "src/components/PWAInstallModal.tsx",
  "src/components/PWAInstallPrompt.tsx",
  "src/components/EmptyState.tsx",
  "src/components/InlineErrorBanner.tsx",
  "src/components/ServiceStatusNotice.tsx",
]);

const MEDIA_SHARED_MODULES = new Set([
  "src/components/Poster.tsx",
  "src/components/Skeleton.tsx",
  "src/components/QuotaMeterRow.tsx",
  "src/components/StuckNotice.tsx",
  "src/utils/media.ts",
  "src/utils/statusMappers.ts",
  "src/utils/tmdbImage.ts",
  "src/utils/maintenanceDegraded.ts",
]);

// Tiny dependency-free helpers shared by several lazy routes. Grouped so they
// ship as one small chunk instead of several, which keeps each route's static
// import closure within the verify-chunks budget.
const CORE_SHARED_MODULES = new Set([
  "src/hooks/useTransitionFocus.ts",
  "src/utils/focusable.ts",
  "src/utils/haptics.ts",
  "src/utils/dateFormat.ts",
  "src/utils/undo.ts",
  "src/hooks/usePresence.ts",
  "src/components/MarkdownTableScroll.tsx",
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
        // appConfig, haptics, etc.) into ui-shared or media-shared.
        onlyExplicitManualChunks: true,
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

          if (UI_SHARED_MODULES.has(srcPath)) {
            return "ui-shared";
          }
          if (MEDIA_SHARED_MODULES.has(srcPath)) {
            return "media-shared";
          }
          if (CORE_SHARED_MODULES.has(srcPath)) {
            return "core-shared";
          }

          return undefined;
        },
      },
    },
  },
});
