import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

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
const { resolveSubtitleError, resolveSubtitleErrorMessage } = subtitlesMod;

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
    /const showDiagnostics = auth\?\.user\?\.role === "admin";[\s\S]*?<LazyToastSlot[\s\S]*?showDiagnostics=\{showDiagnostics\}/,
    "Root ToastProvider must derive showDiagnostics from admin role",
  );
  assert.match(src, /if\s*\(isAbortError\(err\)\)/, "fetchMine must preserve isAbortError filtering");
});
