import assert from "node:assert/strict";
import fs from "node:fs";
import { after, before, test } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createServer } from "vite";

let server;
let detail;
let i18n;
before(async () => {
  server = await createServer({
    server: { middlewareMode: true, hmr: false, ws: false },
    appType: "custom",
    logLevel: "error",
  });
  i18n = (await server.ssrLoadModule("./src/i18n.ts")).default;
  detail = await server.ssrLoadModule("./src/components/DetailSurface.tsx");
  await i18n.changeLanguage("en");
});
after(() => server?.close());

const render = (el) => renderToStaticMarkup(React.createElement(I18nextProvider, { i18n }, el));

test("the desktop pane is a named, non-modal 360px region with a close button", () => {
  const html = render(
    React.createElement(
      detail.DetailPane,
      { onClose() {}, title: "Dune", footer: "Actions" },
      "Body",
    ),
  );
  const id = html.match(/<aside aria-labelledby="([^"]+)"/)[1];
  assert.ok(html.includes(`<h2 id="${id}"`));
  assert.match(html, /<aside[^>]*class="[^"]*w-\[360px\] shrink-0/);
  assert.match(html, /<header class="sticky top-0/);
  assert.match(html, /<button type="button" aria-label="Close"/);
  assert.match(html, /Body[\s\S]*Actions/);
  assert.doesNotMatch(html, /aria-modal|role="dialog"/);
});

test("a closed surface renders nothing", () => {
  assert.equal(
    render(React.createElement(detail.DetailSurface, { open: false, onClose() {}, title: "x" }, "y")),
    "",
  );
});

test("Sheet stays out of the entry bundle, and Layout hosts the xl column", () => {
  const src = fs.readFileSync("./src/components/DetailSurface.tsx", "utf8");
  assert.doesNotMatch(src, /from "\.\/(Sheet|ChunkErrorBoundary)"/);
  assert.match(src, /lazy\(\(\) => import\("\.\/Sheet"\)/);
  assert.equal(detail.DETAIL_SURFACE_QUERY, "(min-width: 1280px)");
  const layout = fs.readFileSync("./src/components/Layout.tsx", "utf8");
  assert.match(layout, /ref=\{setDetailSlotNode\} className="[^"]*hidden shrink-0 xl:flex"/);
});
