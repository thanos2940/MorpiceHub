import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const base = process.env.VITE_BASE_PATH || "/hub/";
const basePrefix = base.replace(/\/$/, "");
const apiProxy = {
  target: "http://127.0.0.1:2940",
  changeOrigin: true,
};

export default defineConfig({
  base,
  plugins: [react()],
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
        manualChunks(id) {
          // Emit predictable hashed chunks per locale and route namespace.
          const localeMatch = id.match(/[/\\]src[/\\]locales[/\\](el|en)[/\\]([^/\\]+)\.json$/);
          if (localeMatch) {
            return `locale-${localeMatch[1]}-${localeMatch[2]}`;
          }
          // `react/jsx-runtime` lives inside node_modules/react/, so matching
          // package paths keeps it in `vendor` instead of being swept into the
          // lazy markdown chunk.
          // `marked` (used by `src/components/Markdown.tsx`) is deliberately
          // NOT matched here so it stays off the critical path.
          if (
            id.includes("/node_modules/react/") ||
            id.includes("/node_modules/react-dom/") ||
            id.includes("/node_modules/react-router/") ||
            id.includes("/node_modules/react-router-dom/") ||
            id.includes("/node_modules/@remix-run/router/") ||
            id.includes("/node_modules/scheduler/")
          ) {
            return "vendor";
          }
          return undefined;
        },
      },
    },
  },
});
