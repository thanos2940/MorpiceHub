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
        manualChunks: {
          // `react/jsx-runtime` must be named explicitly. Listing only "react"
          // left it unassigned, so it was swept into whichever chunk reached
          // it first — the markdown chunk — which made 48kB of gzipped
          // markdown parser a hard dependency of the entry chunk and undid
          // its lazy loading.
          vendor: [
            "react",
            "react-dom",
            "react/jsx-runtime",
            "react-router-dom",
            "i18next",
            "react-i18next",
          ],
          // `marked` (used by `src/components/Markdown.tsx`) is deliberately NOT
          // named here: it is reached only through the dynamic import in Chat,
          // and letting Rollup split it keeps it off the critical path.
        },
      },
    },
  },
});
