import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

const base = process.env.VITE_BASE_PATH || "/hub/";
const basePrefix = base.replace(/\/$/, "");
const normalizedBase = base.endsWith("/") ? base : `${base}/`;
const apiProxy = {
  target: "http://127.0.0.1:2940",
  changeOrigin: true,
};

/**
 * Emit a `<link rel="modulepreload">` for the lightweight Chat landing shell
 * chunk in `dist/index.html` so the browser fetches it in parallel with the
 * entry and vendor bundles instead of waiting for JS execution + auth.
 */
function preloadChatLandingShellPlugin(): Plugin {
  return {
    name: "morpicehub-preload-chat-shell",
    enforce: "post",
    transformIndexHtml: {
      order: "post",
      handler(html, ctx) {
        if (!ctx.bundle) return html;
        const chatChunk = Object.values(ctx.bundle).find(
          (item) =>
            item.type === "chunk" &&
            item.name === "Chat" &&
            item.fileName.endsWith(".js"),
        );
        if (!chatChunk) return html;
        const toPreload = [chatChunk.fileName, ...chatChunk.imports];
        const tags = [];
        for (const fileName of toPreload) {
          if (!fileName.endsWith(".js")) continue;
          const href = `${normalizedBase}${fileName}`;
          if (html.includes(href)) continue;
          tags.push({
            tag: "link",
            attrs: {
              rel: "modulepreload",
              crossorigin: "",
              href,
            },
            injectTo: "head" as const,
          });
        }
        if (tags.length === 0) return html;
        return { html, tags };
      },
    },
  };
}

export default defineConfig({
  base,
  plugins: [react(), preloadChatLandingShellPlugin()],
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
