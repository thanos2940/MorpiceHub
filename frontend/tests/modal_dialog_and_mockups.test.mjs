import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { createServer } from "vite";

const server = await createServer({
  server: { middlewareMode: true, hmr: false },
  appType: "custom",
});

test.after(async () => {
  await server.close();
});

test("useModalDialog, Sheet, and DeviceFrame compile cleanly via Vite SSR", async () => {
  globalThis.window = globalThis;
  const hookMod = await server.ssrLoadModule("./src/hooks/useModalDialog.ts");
  const sheetMod = await server.ssrLoadModule("./src/components/Sheet.tsx");
  const deviceFrameMod = await server.ssrLoadModule("./src/components/DeviceFrame.tsx");

  assert.equal(typeof hookMod.useModalDialog, "function");
  assert.equal(typeof sheetMod.Sheet, "function");
  assert.equal(typeof sheetMod.ConfirmSheet, "function");
  assert.equal(typeof deviceFrameMod.default, "function");
});

test("Sheet delegates modal focus/inert/Escape handling to useModalDialog", () => {
  const src = fs.readFileSync("./src/components/Sheet.tsx", "utf-8");

  assert.match(src, /import\s+\{\s*useModalDialog\s*\}\s+from\s+"\.\.\/hooks\/useModalDialog"/);
  assert.match(src, /useModalDialog\(\{\s*open,\s*onClose,\s*panelRef\s*\}\)/);
  assert.equal(
    src.includes("activeSheetCount"),
    false,
    "Sheet.tsx must use the shared reference counter in useModalDialog instead of a local activeSheetCount",
  );
  assert.match(src, /EXIT_MS/, "Sheet.tsx must preserve EXIT_MS exit animation timing");
  assert.match(src, /role=\{role\}/, "Sheet.tsx must preserve role prop");
  assert.match(src, /aria-labelledby=\{resolvedLabelledBy\}/, "Sheet.tsx must preserve aria-labelledby");
});

test("DeviceFrame portals lightbox, separates backdrop, names dialog, and encapsulates PlexMockup", () => {
  const src = fs.readFileSync("./src/components/DeviceFrame.tsx", "utf-8");

  // Shared hook & portal
  assert.match(src, /import\s+\{\s*createPortal\s*\}\s+from\s+"react-dom"/);
  assert.match(src, /import\s+\{\s*useModalDialog\s*\}\s+from\s+"\.\.\/hooks\/useModalDialog"/);
  assert.match(src, /createPortal\([\s\S]*document\.body/);
  assert.match(src, /useModalDialog\(\{\s*open:\s*zoomed,/);

  // Separated aria-hidden backdrop and accessible dialog panel with no non-semantic click handler on dialog
  const dialogTagMatch = src.match(/<div\b[^>]*role="dialog"[^>]*>/);
  assert.ok(dialogTagMatch, "DeviceFrame must render a role=\"dialog\" panel");
  const dialogTag = dialogTagMatch[0];
  assert.match(dialogTag, /aria-modal="true"/);
  assert.match(dialogTag, /tabIndex=\{-1\}/);
  assert.match(dialogTag, /aria-labelledby=/);
  assert.match(dialogTag, /aria-label=/);
  assert.equal(
    /onClick=/.test(dialogTag),
    false,
    "The role=\"dialog\" panel must not carry a non-semantic onClick handler",
  );
  assert.match(
    src,
    /<div\s+aria-hidden="true"\s+onClick=\{\(\) => setZoomed\(false\)\}/,
    "Lightbox backdrop must be aria-hidden=\"true\" and handle outside clicks",
  );

  // Semantic figure/img wrapper with aria-hidden PlexMockup
  assert.match(
    src,
    /<figure[\s\S]*?<div\s+role="img"\s+aria-label=\{resolvedAltText\}[\s\S]*?<div\s+aria-hidden="true">[\s\S]*?<PlexMockup/,
    "PlexMockup must be encapsulated in <figure> -> role=\"img\" -> aria-hidden=\"true\"",
  );

  // Decorative app.plex.tv address bar hidden from screen readers
  assert.match(
    src,
    /<div[\s\S]*?aria-hidden="true"[\s\S]*?>\s*app\.plex\.tv\s*<\/div>/,
    "Static app.plex.tv address bar must be aria-hidden=\"true\"",
  );
});

test("useModalDialog uses a shared stack and clears #root inert before restoring focus", () => {
  const src = fs.readFileSync("./src/hooks/useModalDialog.ts", "utf-8");

  assert.match(src, /activeModalStack/);
  assert.match(src, /rootEl\.inert\s*=\s*true/);
  assert.match(src, /rootEl\.inert\s*=\s*false/);

  const captureFocusIdx = src.indexOf("restoreFocusRef.current = document.activeElement");
  const setInertIdx = src.indexOf("rootEl.inert = true");
  assert.ok(captureFocusIdx !== -1 && setInertIdx !== -1);
  assert.ok(
    captureFocusIdx < setInertIdx,
    "Must capture restoreFocusRef.current before setting #root.inert = true",
  );

  const clearInertIdx = src.indexOf("rootEl.inert = false");
  const restoreFocusIdx = src.indexOf("restoreFocusRef.current?.focus");
  assert.ok(clearInertIdx !== -1 && restoreFocusIdx !== -1);
  assert.ok(
    clearInertIdx < restoreFocusIdx,
    "Cleanup must clear #root inert before calling restoreFocusRef.current.focus()",
  );

  // Disabled and hidden form controls must be excluded from focus trapping.
  assert.match(src, /textarea:not\(\[disabled\]\)/);
  assert.match(src, /input:not\(\[disabled\]\):not\(\[type="hidden"\]\)/);
  assert.match(src, /select:not\(\[disabled\]\)/);

  // Disconnected trigger restoration must fall back to #main-content.
  assert.match(src, /restoreFocusRef\.current\?\.isConnected/);
  assert.match(src, /document\.getElementById\("main-content"\)/);
});

test("scroll helper switches smooth to auto when prefers-reduced-motion: reduce matches", async () => {
  const prevWindow = globalThis.window;
  try {
    const scrollMod = await server.ssrLoadModule("./src/utils/scroll.ts");

    let reduced = false;
    globalThis.window = {
      matchMedia: (query) => ({
        matches: query === "(prefers-reduced-motion: reduce)" && reduced,
      }),
    };

    assert.equal(scrollMod.getScrollBehavior("smooth"), "smooth");
    const calls = [];
    const fakeEl = {
      scrollTo: (opts) => calls.push(["scrollTo", opts]),
      scrollIntoView: (opts) => calls.push(["scrollIntoView", opts]),
    };
    scrollMod.scrollElementTo(fakeEl, { top: 0 });
    scrollMod.scrollElementIntoView(fakeEl, { block: "center" });
    assert.deepEqual(calls, [
      ["scrollTo", { top: 0, behavior: "smooth" }],
      ["scrollIntoView", { block: "center", behavior: "smooth" }],
    ]);

    reduced = true;
    calls.length = 0;
    assert.equal(scrollMod.getScrollBehavior("smooth"), "auto");
    scrollMod.scrollElementTo(fakeEl, { top: 120 });
    scrollMod.scrollElementIntoView(fakeEl, { block: "center" });
    assert.deepEqual(calls, [
      ["scrollTo", { top: 120, behavior: "auto" }],
      ["scrollIntoView", { block: "center", behavior: "auto" }],
    ]);
  } finally {
    globalThis.window = prevWindow;
  }
});
