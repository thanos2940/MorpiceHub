import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createServer } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FRONTEND_ROOT = path.resolve(__dirname, "..");

if (!globalThis.document) {
  globalThis.document = { documentElement: { lang: "en" } };
}
if (!globalThis.window) {
  globalThis.window = {
    location: { pathname: "/", origin: "http://localhost" },
    addEventListener() {},
    removeEventListener() {},
  };
}

const server = await createServer({
  server: { middlewareMode: true },
  appType: "custom",
  logLevel: "silent",
});
const i18nMod = await server.ssrLoadModule("./src/i18n.ts");
const apiMod = await server.ssrLoadModule("./src/api.ts");
const subtitlesMod = await server.ssrLoadModule("./src/pages/Subtitles.tsx");
const i18n = i18nMod.default;
const { ApiError, NetworkError, RequestTimeoutError } = apiMod;
const {
  RequestCard,
  formatSubtitleReason,
  resolveSubtitleError,
  resolveSubtitleErrorMessage,
} = subtitlesMod;

test.after(() => server.close());

test("resolveSubtitleErrorMessage localizes timeouts, offline errors, Omnisub refusals, and structured 503/502 codes in English and Greek", async () => {
  for (const lng of ["en", "el"]) {
    await i18n.changeLanguage(lng);
    const t = i18n.t.bind(i18n);
    const fallback = t("subtitles.lookupFailed");

    // Timeout
    const timeoutErr = new RequestTimeoutError();
    assert.equal(resolveSubtitleErrorMessage(timeoutErr, t, fallback), t("common.requestTimeout"));
    assert.deepEqual(resolveSubtitleError(timeoutErr, t, fallback), {
      message: t("common.requestTimeout"),
      diagnostic: { detail: t("common.requestTimeout") },
    });

    // Offline / NetworkError
    const networkErr = new NetworkError();
    assert.equal(resolveSubtitleErrorMessage(networkErr, t, fallback), t("common.offlineBanner"));
    assert.deepEqual(resolveSubtitleError(networkErr, t, fallback), {
      message: t("common.offlineBanner"),
      diagnostic: { detail: t("common.offlineBanner") },
    });

    // Omnisub backend-localized refusal object { code, message }
    const refusalText =
      lng === "el"
        ? "Αυτός ο τίτλος δεν βρέθηκε στη βιβλιοθήκη."
        : "This title could not be found in the library.";
    const refusalErr = new ApiError(422, { code: "not_in_library", message: refusalText }, "not_in_library");
    assert.equal(resolveSubtitleErrorMessage(refusalErr, t, fallback), refusalText);
    assert.deepEqual(resolveSubtitleError(refusalErr, t, fallback), {
      message: refusalText,
      diagnostic: { code: "not_in_library" },
    });

    // Structured 503/502 error codes from backend/app/errors.py
    for (const [status, code] of [
      [503, "service_in_maintenance"],
      [503, "service_temporarily_unavailable"],
      [502, "upstream_unavailable"],
    ]) {
      const structuredErr = new ApiError(status, "Raw English upstream detail", code);
      const resolved = resolveSubtitleError(structuredErr, t, fallback);
      assert.equal(resolved.message, t(`subtitles.errors.${code}`));
      assert.notEqual(resolved.message, fallback);
      assert.notEqual(resolved.message, "Raw English upstream detail");
      assert.deepEqual(resolved.diagnostic, { code });
      if (lng === "el") {
        assert.match(resolved.message, /[\u0370-\u03FF]/, `Expected Greek copy for ${code}`);
      }
    }

    // Unknown errorCode falls back cleanly without leaking raw English detail
    const unknownCodeErr = new ApiError(500, "Raw English server failure", "unknown_future_code");
    assert.equal(resolveSubtitleErrorMessage(unknownCodeErr, t, fallback), fallback);
    assert.deepEqual(resolveSubtitleError(unknownCodeErr, t, fallback), {
      message: fallback,
      diagnostic: { code: "unknown_future_code" },
    });

    // Plain string detail without errorCode falls back cleanly without leaking raw English detail
    const stringDetailErr = new ApiError(422, "tmdb_id is required for a movie");
    assert.equal(resolveSubtitleErrorMessage(stringDetailErr, t, fallback), fallback);
    assert.deepEqual(resolveSubtitleError(stringDetailErr, t, fallback), {
      message: fallback,
      diagnostic: { code: 422 },
    });

    // Non-ApiError fallback
    const plainErr = new Error("Unexpected internal failure");
    assert.equal(resolveSubtitleErrorMessage(plainErr, t, fallback), fallback);
    assert.deepEqual(resolveSubtitleError(plainErr, t, fallback), {
      message: fallback,
      diagnostic: undefined,
    });
  }
});

test("Subtitles.tsx wires typed error resolution across action handlers, list loads, and searches while preserving abort filtering", () => {
  const src = fs.readFileSync(path.join(FRONTEND_ROOT, "src/pages/Subtitles.tsx"), "utf8");

  assert.doesNotMatch(src, /\brefusalMessage\b/, "refusalMessage should be replaced by resolveSubtitleError*");
  assert.match(src, /\bRequestTimeoutError\b/, "Subtitles.tsx must import/use RequestTimeoutError");
  assert.match(src, /\bNetworkError\b/, "Subtitles.tsx must import/use NetworkError");
  assert.match(src, /useState<string \| null>\(null\)/, "mineError and searchError should be string | null");
  assert.match(src, /setMineError\(resolveSubtitleErrorMessage\(err,\s*t,\s*t\("subtitles\.loadFailed"\)\)\)/);
  assert.match(src, /setSearchError\(resolveSubtitleErrorMessage\(err,\s*t,\s*t\("subtitles\.searchFailed"\)\)\)/);
  assert.match(src, /setLookupError\(resolveSubtitleErrorMessage\(err,\s*t,\s*t\("subtitles\.lookupFailed"\)\)\)/);
  assert.match(src, /setCancelError\(resolveSubtitleErrorMessage\(err,\s*t,\s*t\("subtitles\.cancelFailedToast"\)\)\)/);
  assert.match(src, /diagnostic:\s*resolved\.diagnostic/, "Error toasts must attach ToastDiagnostic");
  const toastProviderSrc = fs.readFileSync(
    path.join(FRONTEND_ROOT, "src/components/ToastProvider.tsx"),
    "utf8",
  );
  assert.match(src, /\buseToast\(\)/, "Subtitles.tsx must emit toasts through root useToast()");
  assert.match(
    toastProviderSrc,
    /const showDiagnostics = auth\?\.user\?\.role === "admin";[\s\S]*?<ToastHost[\s\S]*?showDiagnostics=\{showDiagnostics\}/,
    "Root ToastProvider must derive showDiagnostics from admin role",
  );
  assert.match(src, /if\s*\(isAbortError\(err\)\)/, "fetchMine must preserve isAbortError filtering");
});

const SUBTITLE_REASON_KEYS = [
  "image_subtitles_only",
  "no_subtitles",
  "no_source_language",
  "media_unreachable",
  "ffmpeg_unavailable",
  "probe_failed",
  "embedded_text",
  "embedded_image",
  "daily_quota",
  "postponed",
];

test("formatSubtitleReason translates all subtitles.reason.* keys in English and Greek and preserves unknown/free-text errors", async () => {
  for (const lng of ["en", "el"]) {
    await i18n.changeLanguage(lng);
    const t = i18n.t.bind(i18n);

    for (const key of SUBTITLE_REASON_KEYS) {
      const expected = t(`subtitles.reason.${key}`);
      assert.notEqual(expected, `subtitles.reason.${key}`, `Missing translation for ${key} (${lng})`);
      assert.equal(formatSubtitleReason(key, t), expected);
      assert.equal(formatSubtitleReason(`  ${key}  `, t), expected);
      if (lng === "el") {
        assert.match(expected, /[\u0370-\u03FF]/, `Expected Greek copy for subtitles.reason.${key}`);
      }
    }

    // Unknown snake_case reason code falls back to the trimmed code
    assert.equal(formatSubtitleReason("unknown_future_reason", t), "unknown_future_reason");

    // Free-form diagnostic messages (spaces, dots, colons) pass through unchanged
    for (const freeText of [
      "ffmpeg exited with code 1.",
      "Connection timed out: upstream closed",
      "file.not.found",
    ]) {
      assert.equal(formatSubtitleReason(freeText, t), freeText);
      assert.equal(formatSubtitleReason(`  ${freeText}  `, t), freeText);
    }

    // Whitespace-only returns empty string
    assert.equal(formatSubtitleReason("   ", t), "");
  }
});

test("RequestCard localizes known reason codes in inline errors and episode tooltips and applies wrapping floor to action buttons", async () => {
  const noop = () => {};

  for (const lng of ["en", "el"]) {
    await i18n.changeLanguage(lng);
    const t = i18n.t.bind(i18n);
    const expectedReason = t("subtitles.reason.image_subtitles_only");

    // Unavailable movie with machine code promoted to request.error (Retry + More actions)
    const unavailableMovie = {
      id: 101,
      title: "The Brutalist",
      year: 2024,
      media_type: "movie",
      status: "unavailable",
      done: 0,
      total: 1,
      progress: 0,
      error: "image_subtitles_only",
      episodes: [
        {
          season: null,
          episode: null,
          state: "unavailable",
          detail: "image_subtitles_only",
        },
      ],
    };

    const movieHtml = renderToStaticMarkup(
      React.createElement(
        I18nextProvider,
        { i18n },
        React.createElement(RequestCard, {
          request: unavailableMovie,
          onCancel: noop,
          onAskAi: noop,
          onRetry: noop,
          onOpenActions: noop,
          retrying: false,
          offlineOverride: false,
        }),
      ),
    );

    assert.ok(
      movieHtml.includes(expectedReason),
      `Expected localized reason "${expectedReason}" in ${lng} movie card`,
    );
    assert.ok(
      !movieHtml.includes("image_subtitles_only"),
      `Raw reason code must not leak into ${lng} movie card`,
    );
    assert.match(
      movieHtml,
      /class="[^"]*\bmin-w-\[180px\] flex-1\b[^"]*"[^>]*>[\s\S]*?(?:Retry|Ξανά)/,
      `Retry button must include min-w-[180px] flex-1 (${lng})`,
    );

    // Paused show with episode-level machine code in ep.error (Ask AI + More actions)
    const pausedShow = {
      id: 102,
      title: "Severance",
      year: 2022,
      media_type: "show",
      season: 2,
      status: "paused",
      done: 1,
      total: 2,
      progress: 50,
      error: null,
      throughput: { reason: "translator_stopped" },
      episodes: [
        { season: 2, episode: 1, state: "available" },
        { season: 2, episode: 2, state: "unavailable", error: "image_subtitles_only" },
      ],
    };

    const showHtml = renderToStaticMarkup(
      React.createElement(
        I18nextProvider,
        { i18n },
        React.createElement(RequestCard, {
          request: pausedShow,
          onCancel: noop,
          onAskAi: noop,
          onRetry: noop,
          onOpenActions: noop,
          retrying: false,
          offlineOverride: false,
        }),
      ),
    );

    assert.ok(
      showHtml.includes(expectedReason),
      `Expected localized episode reason "${expectedReason}" in ${lng} show card`,
    );
    assert.ok(
      !showHtml.includes("image_subtitles_only"),
      `Raw episode reason code must not leak into ${lng} show card`,
    );
    assert.match(
      showHtml,
      /class="[^"]*\bmin-w-\[180px\] flex-1\b[^"]*"[^>]*>[\s\S]*?(?:Ask AI|Ρώτα το AI)/,
      `Ask AI button must include min-w-[180px] flex-1 (${lng})`,
    );
  }
});
