import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  extractDeclaredCssVars,
  findUndefinedCssVars,
  isLineHexExempt,
  runTokenChecks,
  scanSourceForViolations,
} from "../scripts/check-tokens.mjs";
import tailwindConfig from "../tailwind.config.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendDir = path.resolve(__dirname, "..");

test("check-tokens passes with zero non-exempt hex literals, legacy scales, or vh units", () => {
  const { failures, tokenCount } = runTokenChecks();
  assert.deepEqual(failures, []);
  assert.ok(tokenCount >= 30, `expected >= 30 synced semantic tokens, got ${tokenCount}`);
});

test("new semantic color tokens are registered in tailwind.config.js", () => {
  const colors = tailwindConfig.theme.extend.colors;
  assert.equal(colors.surface.bubble, "#443026");
  assert.equal(colors.surface.composer, "#1b1816");
  assert.equal(colors.accent["grad-from"], "#f0b58a");
  assert.equal(colors.accent["grad-to"], "#c9763f");
  assert.equal(colors.accent.glow, "#f0c090");
  assert.equal(colors.headline.from, "#fff5ec");
  assert.equal(colors.headline.via, "#f3c39c");
  assert.equal(colors.headline.to, "#d9a6c4");
  assert.equal(colors.teal, "#86c5bf");
  assert.equal(colors.tangerine.DEFAULT, "#f27212");
});

test("unused legacy palettes and tangerine sub-tokens stay removed from tailwind.config.js", () => {
  const colors = tailwindConfig.theme.extend.colors;
  for (const legacyKey of ["cocoa", "sand", "sage", "ink", "haze", "iris", "mint", "amber"]) {
    assert.equal(colors[legacyKey], undefined, `expected legacy palette "${legacyKey}" to be removed`);
  }
  assert.deepEqual(Object.keys(colors.tangerine), ["DEFAULT"]);
  assert.equal(colors.tangerine.DEFAULT, "#f27212");
  assert.ok(colors.rose && typeof colors.rose === "object", "expected rose palette to remain defined");
  assert.equal(colors.rose.DEFAULT, "#f43f5e");
  assert.equal(colors.rose[500], "#f43f5e");
  assert.equal(colors.rose[300], "#fda4af");
});

test("InteractiveGuideViewer.tsx DeviceFramePlaceholder uses warm semantic tokens and localized aria-label", () => {
  const guidesSrc = fs.readFileSync(path.join(frontendDir, "src/pages/guides/InteractiveGuideViewer.tsx"), "utf8");
  assert.doesNotMatch(guidesSrc, /#0D0F12|#181A1C/);
  assert.doesNotMatch(guidesSrc, /aria-label="Loading preview"/);

  const ariaMatches = guidesSrc.match(/aria-label=\{(?:t\("guides\.loadingPreview"\)|loadingLabel)\}/g) ?? [];
  assert.equal(ariaMatches.length, 2, "Both mobile and TV placeholders must use t('guides.loadingPreview')");

  const i18nSrc = fs.readFileSync(path.join(frontendDir, "src/i18n.ts"), "utf8");
  assert.match(i18nSrc, /loadingPreview:\s*"Loading preview"/);
  assert.match(i18nSrc, /loadingPreview:\s*"Φόρτωση προεπισκόπησης"/);
});

test("DeviceFrame.tsx uses max-h-[84dvh] instead of legacy max-h-[84vh]", () => {
  const deviceFrameSrc = fs.readFileSync(
    path.join(frontendDir, "src/components/DeviceFrame.tsx"),
    "utf8",
  );
  assert.match(deviceFrameSrc, /max-h-\[84dvh\]/);
  assert.doesNotMatch(deviceFrameSrc, /max-h-\[84vh\]/);
});

test("check-tokens scanner catches non-exempt hex literals, legacy color scales, and legacy vh units", () => {
  const hexViolations = scanSourceForViolations({
    relPath: "src/pages/Example.tsx",
    content: '<div className="bg-[#123456]" />',
  });
  assert.equal(hexViolations.length, 1);
  assert.match(hexViolations[0], /#123456/);

  const legacyScaleViolations = scanSourceForViolations({
    relPath: "src/pages/Example.tsx",
    content: '<div className="bg-emerald-500/15 text-cocoa-800 border-rose-400" />',
  });
  assert.equal(legacyScaleViolations.length, 1);
  assert.match(legacyScaleViolations[0], /bg-emerald-500/);

  const vhViolations = scanSourceForViolations({
    relPath: "src/components/Example.tsx",
    content: '<img className="max-h-[84vh]" />',
  });
  assert.equal(vhViolations.length, 1);
  assert.match(vhViolations[0], /84vh/);

  const dvhViolations = scanSourceForViolations({
    relPath: "src/components/Example.tsx",
    content: '<img className="max-h-[84dvh] min-h-[100svh]" />',
  });
  assert.deepEqual(dvhViolations, []);

  assert.equal(
    isLineHexExempt("src/components/Layout.tsx", '<stop offset="0%" stopColor="#f27212" />'),
    true,
  );
  assert.equal(
    isLineHexExempt("src/components/Layout.tsx", '<span className="bg-[#141211]" />'),
    false,
  );
  assert.equal(
    isLineHexExempt(
      "src/pages/Chat.tsx",
      '<span className="absolute inset-x-0.5 bottom-0 top-2 rounded-lg bg-[#c7743f] opacity-60 blur-[10px]" />',
    ),
    false,
    "Former Chat.tsx StatusCard hex exemption must stay removed",
  );
  assert.equal(
    isLineHexExempt(
      "src/pages/Chat.tsx",
      '<span className="bg-gradient-to-br from-[#5a3a2a] to-[#2a1c16] text-[#f0b58a]" />',
    ),
    false,
    "Former Chat.tsx StatusCard gradient hex exemption must stay removed",
  );
});

test("tinted danger surfaces across Admin, Chat, Guides, and Toast use text-danger-text", () => {
  const adminSrc = fs.readFileSync(path.join(frontendDir, "src/pages/Admin.tsx"), "utf8");
  const usersSrc = fs.readFileSync(path.join(frontendDir, "src/pages/admin/UsersTab.tsx"), "utf8");
  const integrationsSrc = fs.readFileSync(
    path.join(frontendDir, "src/pages/admin/IntegrationsTab.tsx"),
    "utf8",
  );
  const chatSrc = fs.readFileSync(path.join(frontendDir, "src/pages/Chat.tsx"), "utf8");
  const guidesSrc = fs.readFileSync(
    path.join(frontendDir, "src/pages/guides/InteractiveGuideViewer.tsx"),
    "utf8",
  );
  const toastSrc = fs.readFileSync(path.join(frontendDir, "src/components/Toast.tsx"), "utf8");

  // Admin shell + extracted tabs: sidebar danger badge, invite error feedback, integration probe error
  assert.match(adminSrc, /"bg-danger\/\[0\.15\] text-danger-text"/);
  assert.match(usersSrc, /"bg-danger\/\[0\.12\] text-danger-text"/);
  assert.match(integrationsSrc, /"border-danger\/25 bg-danger\/\[0\.09\] text-danger-text"/);
  for (const src of [adminSrc, usersSrc, integrationsSrc]) {
    assert.doesNotMatch(src, /bg-danger\/\[0\.(?:09|12|15)\][^"]*text-danger(?!-text)\b/);
  }

  // Chat.tsx: image attachment error banner and its close button
  assert.match(chatSrc, /bg-danger\/\[0\.12\] px-3\.5 py-2 text-footnote text-danger-text/);
  assert.match(chatSrc, /rounded-full text-danger-text hover:bg-danger\/\[0\.14\]/);

  // Guides.tsx: Watch Out callout icon and label inside bg-danger/[0.1]
  assert.match(
    guidesSrc,
    /bg-danger\/\[0\.1\] p-4 animate-fade-down">\s*<AlertIcon className="[^"]*text-danger-text" \/>[\s\S]*?<span className="font-semibold text-danger-text">\{t\("guides\.watchOut"\)\}/,
  );

  // Toast.tsx: diagnostics header inside bg-danger/[0.1]
  assert.match(
    toastSrc,
    /bg-danger\/\[0\.1\] px-3 py-2">\s*<div className="[^"]*text-danger-text">/,
  );
});

test("Admin consolidated degraded banner and Toast Undo buttons enforce 44px tap targets and press feedback", () => {
  const adminSrc = fs.readFileSync(path.join(frontendDir, "src/pages/Admin.tsx"), "utf8");
  const toastSrc = fs.readFileSync(path.join(frontendDir, "src/components/Toast.tsx"), "utf8");

  assert.match(
    adminSrc,
    /const handleRetryQuotas = useCallback\(\(\) => \{\s*void Promise\.all\(\[loadTab\("quotas", true\), loadSummary\(true\)\]\);\s*\}, \[loadTab, loadSummary\]\);/,
    "Admin.tsx must wire handleRetryQuotas to loadTab('quotas', true) and loadSummary(true)",
  );
  assert.match(
    adminSrc,
    /onClick=\{handleRetryQuotas\}\s+className="[^"]*\bhit-44\b[^"]*transition-\[transform,background-color\][^"]*active:scale-\[0\.98\][^"]*"/,
    "Admin Quotas Retry button must include hit-44, transform transition, and active:scale-[0.98]",
  );
  assert.match(
    adminSrc,
    /onClick=\{\(\) => void handleRefreshDownloads\(\)\}\s+className="[^"]*\bhit-44\b[^"]*transition-\[transform,background-color\][^"]*active:scale-\[0\.98\][^"]*"/,
    "Admin Downloads Refresh button must include hit-44, transform transition, and active:scale-[0.98]",
  );
  assert.match(
    adminSrc,
    /onClick=\{\(\) => selectTab\("integrations"\)\}\s+className="[^"]*\bhit-44\b[^"]*transition-\[transform,background-color\][^"]*active:scale-\[0\.98\][^"]*"[^>]*>\s*\{t\("admin\.degradedBannerAction"\)\}/,
    "Admin Inspect integrations button must include hit-44, transform transition, and active:scale-[0.98]",
  );

  assert.match(
    toastSrc,
    /item\.onUndo\?\.\(\);\s*\}\}\s*className="[^"]*min-h-\[44px\][^"]*active:scale-95"/,
    "Toast Undo button must have at least a 44px touch target height and press feedback",
  );
});

test("check-tokens validates text-* typography and color utilities against tailwind.config.js", () => {
  const validSnippet = `
    <div className="text-caption2 text-caption text-footnote text-subhead text-callout text-body text-title3 text-title2 text-title1 text-large">
      <span className="text-label text-label-2 text-label-3 text-warning text-warning/80 text-danger-text text-accent-text hover:text-positive sm:text-info" />
      <p className="text-left text-center text-right text-justify text-start text-end text-wrap text-nowrap text-balance text-pretty text-ellipsis text-clip text-transparent" />
      <span className="text-[11px] text-[calc(31px*var(--dt,1))]" />
    </div>
  `;
  assert.deepEqual(
    scanSourceForViolations({
      relPath: "src/components/Example.tsx",
      content: validSnippet,
    }),
    [],
  );

  const undefinedTypography = scanSourceForViolations({
    relPath: "src/components/Example.tsx",
    content: '<p className="text-caption1 sm:text-headline text-label-2" />',
  });
  assert.equal(undefinedTypography.length, 1);
  assert.match(undefinedTypography[0], /text-caption1/);
  assert.match(undefinedTypography[0], /text-headline/);

  const undefinedColor = scanSourceForViolations({
    relPath: "src/pages/Example.tsx",
    content: '<p className="text-footnote text-tint-amber hover:text-brand-gold" />',
  });
  assert.equal(undefinedColor.length, 1);
  assert.match(undefinedColor[0], /text-tint-amber/);
  assert.match(undefinedColor[0], /text-brand-gold/);
});

test("Chat, ChatWidgets, AdminChatWidgets, and Requests use canonical caption/warning tokens and alert roles", () => {
  const chatWidgetsSrc = fs.readFileSync(path.join(frontendDir, "src/components/ChatWidgets.tsx"), "utf8");
  const adminChatWidgetsSrc = fs.readFileSync(
    path.join(frontendDir, "src/components/AdminChatWidgets.tsx"),
    "utf8",
  );
  const chatSrc = fs.readFileSync(path.join(frontendDir, "src/pages/Chat.tsx"), "utf8");
  const requestsSrc = fs.readFileSync(path.join(frontendDir, "src/pages/Requests.tsx"), "utf8");

  for (const src of [chatWidgetsSrc, adminChatWidgetsSrc, chatSrc, requestsSrc]) {
    assert.doesNotMatch(src, /\btext-caption1\b/);
    assert.doesNotMatch(src, /\btext-tint-amber\b/);
  }

  assert.match(
    chatSrc,
    /onClick=\{onDetach\}[\s\S]{0,300}min-h-\[44px\] min-w-\[44px\][\s\S]{0,120}text-caption/,
    "Chat stream detach button must keep its 44px touch target and use text-caption",
  );

  const alertMatches =
    requestsSrc.match(
      /<p role="alert" className="text-footnote text-warning">\s*\{t\("requests\.loadOlderFailed"\)\}\s*<\/p>/g,
    ) ?? [];
  assert.equal(
    alertMatches.length,
    2,
    "Both requests.loadOlderFailed error paragraphs must use text-warning and role='alert'",
  );
});

test("check-tokens indexes CSS custom properties and catches undefined var(--...) references", () => {
  const indexCss = fs.readFileSync(path.join(frontendDir, "src/index.css"), "utf8");
  const declared = extractDeclaredCssVars(indexCss, { isCss: true });

  // Index inline TSX and programmatic setProperty declarations
  const tsxSample = `
    const elStyle = { "--dot-field-color": "var(--color-danger)", '--custom-inline': "12px" };
    document.documentElement.style.setProperty("--dt", "1");
  `;
  for (const v of extractDeclaredCssVars(tsxSample, { isCss: false })) {
    declared.add(v);
  }

  assert.ok(declared.has("--color-accent"));
  assert.ok(declared.has("--color-danger"));
  assert.ok(declared.has("--color-warning"));
  assert.ok(declared.has("--color-label-3"));
  assert.ok(declared.has("--color-positive"));
  assert.ok(declared.has("--dot-field-color"));
  assert.ok(declared.has("--custom-inline"));
  assert.ok(declared.has("--dt"));

  const validContent = `
    <div
      className="shadow-[inset_0_1px_0_color-mix(in_srgb,var(--color-accent)_25%,transparent)] text-[calc(31px*var(--dt,1))]"
      style={{
        "--dot-field-color": "var(--color-positive)",
        paddingLeft: "var(--custom-inline)",
      }}
    />
  `;
  assert.deepEqual(
    scanSourceForViolations({
      relPath: "src/pages/Example.tsx",
      content: validContent,
      declaredCssVars: declared,
    }),
    [],
  );

  const undefinedViolations = scanSourceForViolations({
    relPath: "src/pages/Example.tsx",
    content: [
      '<div className="shadow-[0_0_10px_color-mix(in_srgb,var(--accent)_55%,transparent)]" />',
      '<div style={{ "--dot-field-color": "var(--danger)" }} />',
      '<div style={{ color: "var(--dot-field-color, var(--missing-fallback))" }} />',
    ].join("\n"),
    declaredCssVars: declared,
  });
  assert.equal(undefinedViolations.length, 3);
  assert.match(undefinedViolations[0], /src\/pages\/Example\.tsx:1:.*--accent/);
  assert.match(undefinedViolations[1], /src\/pages\/Example\.tsx:2:.*--danger/);
  assert.match(undefinedViolations[2], /src\/pages\/Example\.tsx:3:.*--missing-fallback/);

  assert.deepEqual(
    findUndefinedCssVars("// comment mentioning var(--not-real)", declared),
    [],
  );
});

test("StreamsTab, InteractiveGuideViewer, and Admin use --color-* custom properties instead of unprefixed tokens", () => {
  const streamsTabSrc = fs.readFileSync(
    path.join(frontendDir, "src/pages/admin/StreamsTab.tsx"),
    "utf8",
  );
  const guidesSrc = fs.readFileSync(
    path.join(frontendDir, "src/pages/guides/InteractiveGuideViewer.tsx"),
    "utf8",
  );
  const adminSrc = fs.readFileSync(path.join(frontendDir, "src/pages/Admin.tsx"), "utf8");

  assert.match(streamsTabSrc, /var\(--color-danger\)/);
  assert.match(streamsTabSrc, /var\(--color-warning\)/);
  assert.match(streamsTabSrc, /var\(--color-label-3\)/);
  assert.match(streamsTabSrc, /var\(--color-positive\)/);
  assert.doesNotMatch(streamsTabSrc, /var\(--(?:danger|warning|label-3|positive)\)/);

  assert.match(
    guidesSrc,
    /shadow-\[0_0_10px_color-mix\(in_srgb,var\(--color-accent\)_55%,transparent\)\]/,
  );
  assert.doesNotMatch(guidesSrc, /var\(--accent\)/);

  assert.match(
    adminSrc,
    /shadow-\[inset_0_1px_0_color-mix\(in_srgb,var\(--color-accent\)_25%,transparent\)\]/,
  );
  assert.doesNotMatch(adminSrc, /var\(--accent\)/);
});
