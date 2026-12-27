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

test("DeviceFrame lightbox applies horizontal safe-area insets and renders close button in an in-flow header row", () => {
  const src = fs.readFileSync("./src/components/DeviceFrame.tsx", "utf-8");

  // Backdrop applies all four safe-area insets (top, bottom, left, right) without bare p-4
  const portalWrapperMatch = src.match(/createPortal\(\s*<div className="([^"]+)">/);
  assert.ok(portalWrapperMatch, "DeviceFrame must render a lightbox portal wrapper div");
  const portalWrapperClass = portalWrapperMatch[1];
  assert.match(portalWrapperClass, /pt-\[max\(16px,var\(--safe-top\)\)\]/);
  assert.match(portalWrapperClass, /pb-\[max\(16px,var\(--safe-bottom\)\)\]/);
  assert.match(portalWrapperClass, /pl-\[max\(16px,var\(--safe-left\)\)\]/);
  assert.match(portalWrapperClass, /pr-\[max\(16px,var\(--safe-right\)\)\]/);
  assert.equal(
    /\bp-4\b/.test(portalWrapperClass),
    false,
    "Lightbox backdrop must use explicit horizontal safe-area padding instead of p-4",
  );

  // Close button sits inside a shrink-0 right-aligned header row above the overflow-y-auto screen container
  const headerRowMatch = src.match(
    /<div className="flex shrink-0 items-center justify-end pb-2">\s*<button\b([\s\S]*?)<\/button>\s*<\/div>\s*<div className="min-h-0 overflow-y-auto/,
  );
  assert.ok(
    headerRowMatch,
    "Lightbox close button must sit in an in-flow shrink-0 header row above the overflow-y-auto screen container",
  );
  const closeButtonMarkup = headerRowMatch[1];
  assert.equal(
    /\babsolute\b/.test(closeButtonMarkup),
    false,
    "Lightbox close button must not use absolute positioning",
  );
  assert.match(closeButtonMarkup, /\bh-11\b/, "Lightbox close button must keep 44px height (h-11)");
  assert.match(closeButtonMarkup, /\bw-11\b/, "Lightbox close button must keep 44px width (w-11)");
  assert.match(
    closeButtonMarkup,
    /aria-label=\{lang === "el" \? "Κλείσιμο" : "Close"\}/,
    "Lightbox close button must preserve bilingual EN/EL aria-label",
  );

  // Expanded screenshot images stay constrained to the safe-area-padded dialog width
  assert.match(src, /max-h-\[84dvh\] max-w-full rounded-2xl object-contain/);
  assert.equal(
    src.includes("max-w-[92vw]"),
    false,
    "Expanded screenshot images must use max-w-full instead of max-w-[92vw]",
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
  // The selector is shared from utils/focusable.ts.
  assert.match(src, /from "\.\.\/utils\/focusable"/);
  const selectorSrc = fs.readFileSync("./src/utils/focusable.ts", "utf-8");
  assert.match(selectorSrc, /textarea:not\(\[disabled\]\)/);
  assert.match(selectorSrc, /input:not\(\[disabled\]\):not\(\[type="hidden"\]\)/);
  assert.match(selectorSrc, /select:not\(\[disabled\]\)/);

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

test("subtitle mockups and preview loading placeholders localize badges and status labels", () => {
  const subtitlesSrc = fs.readFileSync(
    "./src/components/plexMockups/subtitlesScenes.tsx",
    "utf-8",
  );
  const plexMockupsSrc = fs.readFileSync("./src/components/PlexMockups.tsx", "utf-8");
  const guidesSrc = fs.readFileSync("./src/pages/guides/InteractiveGuideViewer.tsx", "utf-8");

  // subtitlesScenes.tsx must branch BEST badge, Burn / Lag pill, and Profile Avatar hint on isEl
  assert.equal(
    subtitlesSrc.includes('badge="BEST"'),
    false,
    'subtitlesScenes.tsx must not hardcode badge="BEST"',
  );
  assert.match(
    subtitlesSrc,
    /isEl\s*\?\s*"[^"]+"\s*:\s*"BEST"/,
    'subtitlesScenes.tsx must localize the "BEST" badge via isEl',
  );
  assert.match(
    subtitlesSrc,
    /isEl\s*\?\s*"[^"]+"\s*:\s*"Burn \/ Lag"/,
    'subtitlesScenes.tsx must localize "Burn / Lag" via isEl',
  );
  assert.match(
    subtitlesSrc,
    /isEl[\s\S]{0,60}\?\s*"[^"]+"\s*:\s*"Profile Avatar → Settings → Subtitles"/,
    'subtitlesScenes.tsx must localize "Profile Avatar → Settings → Subtitles" via isEl',
  );

  // PlexMockups.tsx and Guides.tsx localize their loading placeholders via i18n
  assert.equal(
    plexMockupsSrc.includes('aria-label="Loading preview"'),
    false,
    'PlexMockups.tsx must not hardcode aria-label="Loading preview"',
  );
  assert.match(
    plexMockupsSrc,
    /aria-label=\{t\("guides\.loadingPreview"\)\}/,
    "MockupFallback must localize its aria-label via guides.loadingPreview",
  );
  assert.equal(
    guidesSrc.includes('aria-label="Loading preview"'),
    false,
    'Guides.tsx must not hardcode aria-label="Loading preview"',
  );
  assert.match(
    guidesSrc,
    /const loadingLabel = t\("guides\.loadingPreview"\)/,
    "DeviceFramePlaceholder must localize its label via guides.loadingPreview",
  );
});

test("SubtitlesScenes renders localized Greek and English labels at runtime", async () => {
  const React = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { default: SubtitlesScenes } = await server.ssrLoadModule(
    "./src/components/plexMockups/subtitlesScenes.tsx",
  );

  const tvEl = renderToStaticMarkup(
    React.createElement(SubtitlesScenes, { scene: "tv-subtitles-2", lang: "el" }),
  );
  assert.ok(tvEl.includes("Ιδανικό"), "tv-subtitles-2 (el) should render Greek badge");
  assert.ok(tvEl.includes("Κολλήματα"), "tv-subtitles-2 (el) should render Greek PGS warning");
  assert.equal(tvEl.includes("BEST"), false, "tv-subtitles-2 (el) must not render BEST");
  assert.equal(tvEl.includes("Burn / Lag"), false, "tv-subtitles-2 (el) must not render Burn / Lag");

  const tvEn = renderToStaticMarkup(
    React.createElement(SubtitlesScenes, { scene: "tv-subtitles-2", lang: "en" }),
  );
  assert.ok(tvEn.includes("BEST"), "tv-subtitles-2 (en) should preserve BEST badge");
  assert.ok(tvEn.includes("Burn / Lag"), "tv-subtitles-2 (en) should preserve Burn / Lag pill");

  const mobileEl = renderToStaticMarkup(
    React.createElement(SubtitlesScenes, { scene: "mobile-subtitles-3", lang: "el" }),
  );
  assert.ok(
    mobileEl.includes("Προφίλ → Settings → Subtitles"),
    "mobile-subtitles-3 (el) should render Greek profile hint",
  );
  assert.equal(
    mobileEl.includes("Profile Avatar"),
    false,
    "mobile-subtitles-3 (el) must not render Profile Avatar",
  );

  const mobileEn = renderToStaticMarkup(
    React.createElement(SubtitlesScenes, { scene: "mobile-subtitles-3", lang: "en" }),
  );
  assert.ok(
    mobileEn.includes("Profile Avatar → Settings → Subtitles"),
    "mobile-subtitles-3 (en) should preserve English profile hint",
  );
});
