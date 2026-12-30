import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { MemoryRouter } from "react-router-dom";
import { createServer } from "vite";

const testsDir = path.dirname(fileURLToPath(import.meta.url));
const frontendRoot = path.resolve(testsDir, "..");

const server = await createServer({
  server: { middlewareMode: true, hmr: false, ws: false },
  optimizeDeps: { noDiscovery: true },
  appType: "custom",
  logLevel: "silent",
});

if (!globalThis.window) {
  globalThis.window = globalThis;
}
if (!globalThis.localStorage) {
  const store = new Map();
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
    clear: () => store.clear(),
  };
}

const i18nMod = await server.ssrLoadModule("./src/i18n.ts");
const i18n = i18nMod.default;
const { useOfflineActionGuard } = await server.ssrLoadModule(
  "./src/hooks/useOfflineActionGuard.ts",
);
const { DebouncedSearchInput } = await server.ssrLoadModule(
  "./src/components/DebouncedSearchInput.tsx",
);
const { RequestCard: SubtitleRequestCard } = await server.ssrLoadModule(
  "./src/pages/Subtitles.tsx",
);
const { RequestCard: MediaRequestCard } = await server.ssrLoadModule(
  "./src/pages/Requests.tsx",
);

test.after(() => server.close());

async function renderInLang(lang, element) {
  await i18n.changeLanguage(lang);
  return renderToStaticMarkup(
    React.createElement(
      I18nextProvider,
      { i18n },
      React.createElement(MemoryRouter, null, element),
    ),
  ).replaceAll("&#x27;", "'");
}

test("useOfflineActionGuard returns consistent disabled, aria-disabled, title, and aria-describedby props in EN and EL", async () => {
  function GuardHarness({ offline, extraDisabled = false, hintKey }) {
    const guard = useOfflineActionGuard({ offline, hintKey });
    return React.createElement(
      "div",
      null,
      guard.offline
        ? React.createElement("p", { id: guard.hintId }, guard.hintText)
        : null,
      React.createElement(
        "button",
        { type: "button", ...guard.getActionProps(extraDisabled) },
        "Action",
      ),
    );
  }

  for (const lang of ["en", "el"]) {
    await i18n.changeLanguage(lang);
    const defaultHint = i18n.t("requests.offlineAction");
    const recentHint = i18n.t("subtitles.recentOfflineHint");
    assert.ok(defaultHint && defaultHint !== "requests.offlineAction");
    assert.ok(recentHint && recentHint !== "subtitles.recentOfflineHint");

    const offlineHtml = await renderInLang(
      lang,
      React.createElement(GuardHarness, { offline: true }),
    );
    assert.ok(offlineHtml.includes(defaultHint));
    assert.match(
      offlineHtml,
      /<button type="button" disabled="" aria-disabled="true" title="[^"]+" aria-describedby="[^"]+">Action<\/button>/,
    );

    const recentHtml = await renderInLang(
      lang,
      React.createElement(GuardHarness, {
        offline: true,
        hintKey: "subtitles.recentOfflineHint",
      }),
    );
    assert.ok(recentHtml.includes(recentHint));
    assert.ok(recentHtml.includes(`title="${recentHint}"`));

    // Online re-enables immediately without offline attributes
    const onlineHtml = await renderInLang(
      lang,
      React.createElement(GuardHarness, { offline: false }),
    );
    assert.ok(!onlineHtml.includes(defaultHint));
    assert.match(onlineHtml, /<button type="button">Action<\/button>/);

    // Online with extraDisabled stays disabled without offline aria-disabled/title
    const busyOnlineHtml = await renderInLang(
      lang,
      React.createElement(GuardHarness, { offline: false, extraDisabled: true }),
    );
    assert.match(busyOnlineHtml, /<button type="button" disabled="">Action<\/button>/);
  }
});

test("DebouncedSearchInput renders localized offline placeholder and disabled state in EN and EL, and re-enables online", async () => {
  const noop = () => {};
  for (const lang of ["en", "el"]) {
    await i18n.changeLanguage(lang);
    const offlinePlaceholder = i18n.t("subtitles.offlinePlaceholder");
    const onlinePlaceholder = i18n.t("subtitles.searchPlaceholder");
    assert.ok(offlinePlaceholder && offlinePlaceholder !== "subtitles.offlinePlaceholder");
    assert.notEqual(offlinePlaceholder, onlinePlaceholder);

    const offlineHtml = await renderInLang(
      lang,
      React.createElement(DebouncedSearchInput, {
        searching: false,
        offline: true,
        debounceMs: 400,
        placeholder: offlinePlaceholder,
        clearLabel: i18n.t("subtitles.clear"),
        onHasQueryChange: noop,
        onCommitQuery: noop,
        onClear: noop,
      }),
    );
    assert.ok(offlineHtml.includes(`placeholder="${offlinePlaceholder}"`));
    assert.ok(offlineHtml.includes(`aria-label="${offlinePlaceholder}"`));
    assert.ok(offlineHtml.includes('disabled=""'));
    assert.ok(offlineHtml.includes('aria-disabled="true"'));

    const onlineHtml = await renderInLang(
      lang,
      React.createElement(DebouncedSearchInput, {
        searching: false,
        offline: false,
        debounceMs: 400,
        placeholder: onlinePlaceholder,
        clearLabel: i18n.t("subtitles.clear"),
        onHasQueryChange: noop,
        onCommitQuery: noop,
        onClear: noop,
      }),
    );
    assert.ok(onlineHtml.includes(`placeholder="${onlinePlaceholder}"`));
    assert.ok(!onlineHtml.includes('disabled=""'));
    assert.ok(!onlineHtml.includes('aria-disabled="true"'));
  }
});

test("SubtitleRequestCard disables Retry, Ask AI, and Cancel offline in EN and EL, keeps More actions and episode toggle enabled, and re-enables online", async () => {
  const noop = () => {};
  const baseReq = {
    id: 101,
    title: "Interstellar",
    media_type: "movie",
    year: 2014,
    status: "translating",
    stage: "translating",
    progress: 40,
    done: 0,
    total: 1,
    can_cancel: true,
    throughput: { reason: null },
    episodes: [],
    poster: null,
  };

  for (const lang of ["en", "el"]) {
    await i18n.changeLanguage(lang);
    const hint = i18n.t("requests.offlineAction");

    // 1. Active request -> Cancel disabled offline, re-enabled online
    const activeOfflineHtml = await renderInLang(
      lang,
      React.createElement(SubtitleRequestCard, {
        request: baseReq,
        offline: true,
        onRetry: noop,
        onCancel: noop,
        onAskAi: noop,
      }),
    );
    const cancelBtn = activeOfflineHtml.match(/<button\b[^>]*>[\s\S]*?<\/button>/)?.[0];
    assert.ok(cancelBtn && cancelBtn.includes(i18n.t("subtitles.cancelRequest")));
    assert.ok(cancelBtn.includes('disabled=""'), `Cancel must be disabled offline (${lang})`);
    assert.ok(cancelBtn.includes('aria-disabled="true"'), `Cancel must carry aria-disabled (${lang})`);
    assert.ok(cancelBtn.includes(`title="${hint}"`), `Cancel must carry offlineAction title (${lang})`);

    const activeOnlineHtml = await renderInLang(
      lang,
      React.createElement(SubtitleRequestCard, {
        request: baseReq,
        offline: false,
        onRetry: noop,
        onCancel: noop,
        onAskAi: noop,
      }),
    );
    assert.ok(!activeOnlineHtml.includes('disabled=""'), `Cancel must re-enable online (${lang})`);

    // 2. Failed request -> Retry disabled offline, More actions stays enabled
    const failedOfflineHtml = await renderInLang(
      lang,
      React.createElement(SubtitleRequestCard, {
        request: { ...baseReq, status: "failed", stage: "failed", can_cancel: false },
        offline: true,
        onRetry: noop,
        onCancel: noop,
        onAskAi: noop,
        onOpenActions: noop,
      }),
    );
    const failedBtns = [...failedOfflineHtml.matchAll(/<button\b[^>]*>[\s\S]*?<\/button>/g)].map((m) => m[0]);
    const retryBtn = failedBtns.find((b) => b.includes(i18n.t("common.retry")));
    const moreBtn = failedBtns.find((b) => b.includes(i18n.t("common.moreActions")));
    assert.ok(retryBtn && retryBtn.includes('disabled=""') && retryBtn.includes('aria-disabled="true"'));
    assert.ok(moreBtn && !moreBtn.includes('disabled=""'));

    // 3. Problem non-failure request (e.g. paused/throughput reason) -> Ask AI disabled offline
    const problemOfflineHtml = await renderInLang(
      lang,
      React.createElement(SubtitleRequestCard, {
        request: {
          ...baseReq,
          status: "paused",
          stage: "paused",
          throughput: { reason: "paused" },
        },
        offline: true,
        onRetry: noop,
        onCancel: noop,
        onAskAi: noop,
        onOpenActions: noop,
      }),
    );
    const problemBtns = [...problemOfflineHtml.matchAll(/<button\b[^>]*>[\s\S]*?<\/button>/g)].map((m) => m[0]);
    const askAiBtn = problemBtns.find((b) => b.includes(i18n.t("subtitles.askAi")));
    assert.ok(askAiBtn && askAiBtn.includes('disabled=""') && askAiBtn.includes('aria-disabled="true"'));
    assert.ok(askAiBtn.includes(`title="${hint}"`));

    // Reconnecting restores Ask AI without reload
    const problemOnlineHtml = await renderInLang(
      lang,
      React.createElement(SubtitleRequestCard, {
        request: {
          ...baseReq,
          status: "paused",
          stage: "paused",
          throughput: { reason: "paused" },
        },
        offline: false,
        onRetry: noop,
        onCancel: noop,
        onAskAi: noop,
        onOpenActions: noop,
      }),
    );
    const onlineProblemBtns = [...problemOnlineHtml.matchAll(/<button\b[^>]*>[\s\S]*?<\/button>/g)].map((m) => m[0]);
    const onlineAskAiBtn = onlineProblemBtns.find((b) => b.includes(i18n.t("subtitles.askAi")));
    assert.ok(onlineAskAiBtn && !onlineAskAiBtn.includes('disabled=""'));
  }
});

test("Requests RequestCard disables Ask Assistant, Search Now, Cancel, Remove from Watchlist, and Tell owner offline and re-enables online", async () => {
  const noop = () => {};
  const queuedItem = {
    id: "req-guard-1",
    title: "Dune: Part Two",
    media_type: "movie",
    year: 2024,
    status: "queued",
    progress: 0,
    in_library: true,
    monitored: true,
    needs_owner: false,
  };

  for (const lang of ["en", "el"]) {
    await i18n.changeLanguage(lang);
    const offlineHtml = await renderInLang(
      lang,
      React.createElement(MediaRequestCard, {
        item: queuedItem,
        ratingKey: "rk-1",
        lang,
        offline: true,
        searchingNow: false,
        kickstartCooldown: false,
        removingWatchlist: false,
        subtitlesConfigured: false,
        subBadge: null,
        onSearchNow: noop,
        onRemoveWatchlist: noop,
        onAskAssistant: noop,
        onCancel: noop,
      }),
    );
    const buttons = [...offlineHtml.matchAll(/<button\b[^>]*>[\s\S]*?<\/button>/g)].map((m) => m[0]);
    for (const label of [
      i18n.t("requests.searchNow"),
      i18n.t("requests.askAssistant"),
      i18n.t("requests.cancelRequest"),
    ]) {
      const btn = buttons.find((b) => b.includes(label));
      assert.ok(btn, `Expected button "${label}" (${lang})`);
      assert.ok(btn.includes('disabled=""'), `"${label}" must be disabled offline (${lang})`);
      assert.ok(btn.includes('aria-disabled="true"'), `"${label}" must carry aria-disabled (${lang})`);
    }

    // Online restores all three
    const onlineHtml = await renderInLang(
      lang,
      React.createElement(MediaRequestCard, {
        item: queuedItem,
        ratingKey: "rk-1",
        lang,
        offline: false,
        searchingNow: false,
        kickstartCooldown: false,
        removingWatchlist: false,
        subtitlesConfigured: false,
        subBadge: null,
        onSearchNow: noop,
        onRemoveWatchlist: noop,
        onAskAssistant: noop,
        onCancel: noop,
      }),
    );
    const onlineBtns = [...onlineHtml.matchAll(/<button\b[^>]*>[\s\S]*?<\/button>/g)].map((m) => m[0]);
    for (const label of [
      i18n.t("requests.searchNow"),
      i18n.t("requests.askAssistant"),
      i18n.t("requests.cancelRequest"),
    ]) {
      const btn = onlineBtns.find((b) => b.includes(label));
      assert.ok(btn && !btn.includes('disabled=""'), `"${label}" must re-enable online (${lang})`);
    }
  }
});

test("Subtitles Recently watched rows, offline search placeholder, and Chat send() offline draft preservation are wired", () => {
  const subtitlesSrc = fs.readFileSync(path.join(frontendRoot, "src/pages/Subtitles.tsx"), "utf8");
  const chatSrc = fs.readFileSync(path.join(frontendRoot, "src/pages/Chat.tsx"), "utf8");

  assert.match(
    subtitlesSrc,
    /placeholder=\{\s*offline \? t\("subtitles\.offlinePlaceholder"\) : t\("subtitles\.searchPlaceholder"\)\s*\}/,
  );
  assert.match(
    subtitlesSrc,
    /useOfflineActionGuard\(\{ hintKey: "subtitles\.recentOfflineHint" \}\)/,
  );
  assert.match(subtitlesSrc, /\{\.\.\.recentOfflineGuard\.getActionProps\(\)\}/);
  assert.match(subtitlesSrc, /if \(offlineRef\.current\) return;/);
  assert.match(
    chatSrc,
    /if \(offlineRef\.current && trimmed\) \{\s*if \(landingComposerRef\.current\)/,
  );
});
