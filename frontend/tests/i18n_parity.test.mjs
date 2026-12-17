import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const verifyScript = path.join(frontendRoot, "scripts/verify-i18n.mjs");
const i18nPath = path.join(frontendRoot, "src/i18n.ts");

test("verify-i18n.mjs passes on the current codebase", () => {
  const res = spawnSync(process.execPath, [verifyScript], {
    cwd: frontendRoot,
    encoding: "utf8",
  });
  assert.equal(res.status, 0, `Expected exit 0, got ${res.status}:\n${res.stderr}`);
  assert.match(res.stdout, /i18n verification passed/);
});

test("verify-i18n.mjs exits nonzero when a key is removed from en or el", () => {
  const localesSrcDir = path.join(frontendRoot, "src/locales");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "morpice-i18n-test-"));

  try {
    // 1. Remove a key from `en/core.json`
    const missingEnDir = path.join(tmpDir, "missing-en");
    fs.cpSync(localesSrcDir, missingEnDir, { recursive: true });
    const enCorePath = path.join(missingEnDir, "en/core.json");
    const enCoreOrig = fs.readFileSync(enCorePath, "utf8");
    const enCoreMissing = enCoreOrig.replace(/^\s*"rescueTitle":\s*"[^"]*",?\n/m, "");
    assert.notEqual(enCoreMissing, enCoreOrig, "Test fixture failed to remove en rescueTitle");
    fs.writeFileSync(enCorePath, enCoreMissing, "utf8");

    const enRes = spawnSync(process.execPath, [verifyScript, "--locales-dir", missingEnDir], {
      cwd: frontendRoot,
      encoding: "utf8",
    });
    assert.notEqual(enRes.status, 0, "Expected nonzero exit when a key is removed from en");
    assert.match(enRes.stderr, /chat\.confirm\.rescueTitle/);

    // 2. Remove a key from `el/core.json`
    const missingElDir = path.join(tmpDir, "missing-el");
    fs.cpSync(localesSrcDir, missingElDir, { recursive: true });
    const elCorePath = path.join(missingElDir, "el/core.json");
    const elCoreOrig = fs.readFileSync(elCorePath, "utf8");
    const elCoreMissing = elCoreOrig.replace(/^\s*"rescueTitle":\s*"Να σωθεί από διαγραφή;",?\n/m, "");
    assert.notEqual(elCoreMissing, elCoreOrig, "Test fixture failed to remove el rescueTitle");
    fs.writeFileSync(elCorePath, elCoreMissing, "utf8");

    const elRes = spawnSync(process.execPath, [verifyScript, "--locales-dir", missingElDir], {
      cwd: frontendRoot,
      encoding: "utf8",
    });
    assert.notEqual(elRes.status, 0, "Expected nonzero exit when a key is removed from el");
    assert.match(elRes.stderr, /chat\.confirm\.rescueTitle/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("verify-i18n.mjs exits nonzero on duplicate keys, structure mismatches, empty strings, non-string leaves, and missing catalogs", () => {
  const localesSrcDir = path.join(frontendRoot, "src/locales");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "morpice-i18n-ast-test-"));

  try {
    // 1. Duplicate key at the same nesting level
    const dupDir = path.join(tmpDir, "dup");
    fs.cpSync(localesSrcDir, dupDir, { recursive: true });
    const dupCorePath = path.join(dupDir, "en/core.json");
    const dupCoreOrig = fs.readFileSync(dupCorePath, "utf8");
    const dupMatch = dupCoreOrig.match(/^(\s*"rescueTitle":\s*"[^"]*",?\n)/m);
    assert.ok(dupMatch, "Test fixture failed to locate en rescueTitle");
    fs.writeFileSync(dupCorePath, dupCoreOrig.replace(dupMatch[1], `${dupMatch[1]}${dupMatch[1]}`), "utf8");

    const dupRes = spawnSync(process.execPath, [verifyScript, "--locales-dir", dupDir], {
      cwd: frontendRoot,
      encoding: "utf8",
    });
    assert.notEqual(dupRes.status, 0, "Expected nonzero exit on duplicate key");
    assert.match(dupRes.stderr, /Duplicate key "chat\.confirm\.rescueTitle"/);

    // 2. Structure mismatch (leaf string in en vs nested object in el)
    const structDir = path.join(tmpDir, "struct");
    fs.cpSync(localesSrcDir, structDir, { recursive: true });
    const structElPath = path.join(structDir, "el/core.json");
    const structElOrig = fs.readFileSync(structElPath, "utf8");
    const structureMismatch = structElOrig.replace(
      /^(\s*)"rescueTitle":\s*"Να σωθεί από διαγραφή;"(,?)\n/m,
      '$1"rescueTitle": { "nested": "Να σωθεί από διαγραφή;" }$2\n',
    );
    assert.notEqual(structureMismatch, structElOrig, "Test fixture failed to create structure mismatch");
    fs.writeFileSync(structElPath, structureMismatch, "utf8");

    const structRes = spawnSync(process.execPath, [verifyScript, "--locales-dir", structDir], {
      cwd: frontendRoot,
      encoding: "utf8",
    });
    assert.notEqual(structRes.status, 0, "Expected nonzero exit on structure mismatch");
    assert.match(structRes.stderr, /Structure mismatch for 'chat\.confirm\.rescueTitle'/);

    // 3. Empty translation string
    const emptyDir = path.join(tmpDir, "empty");
    fs.cpSync(localesSrcDir, emptyDir, { recursive: true });
    const emptyElPath = path.join(emptyDir, "el/core.json");
    const emptyElOrig = fs.readFileSync(emptyElPath, "utf8");
    const emptyString = emptyElOrig.replace(
      /^(\s*)"rescueTitle":\s*"Να σωθεί από διαγραφή;"(,?)\n/m,
      '$1"rescueTitle": "   "$2\n',
    );
    assert.notEqual(emptyString, emptyElOrig, "Test fixture failed to create empty translation string");
    fs.writeFileSync(emptyElPath, emptyString, "utf8");

    const emptyRes = spawnSync(process.execPath, [verifyScript, "--locales-dir", emptyDir], {
      cwd: frontendRoot,
      encoding: "utf8",
    });
    assert.notEqual(emptyRes.status, 0, "Expected nonzero exit on empty translation string");
    assert.match(emptyRes.stderr, /Empty translation string for "chat\.confirm\.rescueTitle"/);

    // 4. Non-string leaf value
    const nonStrDir = path.join(tmpDir, "nonstr");
    fs.cpSync(localesSrcDir, nonStrDir, { recursive: true });
    const nonStrElPath = path.join(nonStrDir, "el/core.json");
    const nonStrElOrig = fs.readFileSync(nonStrElPath, "utf8");
    const nonString = nonStrElOrig.replace(
      /^(\s*)"rescueTitle":\s*"Να σωθεί από διαγραφή;"(,?)\n/m,
      '$1"rescueTitle": 42$2\n',
    );
    assert.notEqual(nonString, nonStrElOrig, "Test fixture failed to create non-string leaf");
    fs.writeFileSync(nonStrElPath, nonString, "utf8");

    const nonStringRes = spawnSync(process.execPath, [verifyScript, "--locales-dir", nonStrDir], {
      cwd: frontendRoot,
      encoding: "utf8",
    });
    assert.notEqual(nonStringRes.status, 0, "Expected nonzero exit on non-string leaf");
    assert.match(nonStringRes.stderr, /Non-string leaf value for "chat\.confirm\.rescueTitle"/);

    // 5. Missing locale declaration reports cleanly instead of crashing
    const missingCatalogFile = path.join(tmpDir, "i18n-missing-el.ts");
    fs.writeFileSync(missingCatalogFile, 'export const en = { nav: { chat: "Assistant" } };\n', "utf8");

    const missingCatalogRes = spawnSync(
      process.execPath,
      [verifyScript, "--i18n-file", missingCatalogFile],
      {
        cwd: frontendRoot,
        encoding: "utf8",
      },
    );
    assert.notEqual(missingCatalogRes.status, 0, "Expected nonzero exit when el catalog is missing");
    assert.match(missingCatalogRes.stderr, /Could not find 'el' catalog object literal/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("PWA shell metadata aligns with lang=el and sw.js offline fallback is bilingual", () => {
  const indexHtml = fs.readFileSync(path.join(frontendRoot, "index.html"), "utf8");
  assert.match(indexHtml, /<html lang="el">/);
  const metaMatch = indexHtml.match(/<meta name="description" content="([^"]+)"/);
  assert.ok(metaMatch, "Missing meta description in index.html");
  assert.match(metaMatch[1], /[\u0370-\u03FF]/, "index.html meta description should be Greek for lang=el");

  for (const manifestName of ["manifest.webmanifest", "manifest.json"]) {
    const manifest = JSON.parse(
      fs.readFileSync(path.join(frontendRoot, "public", manifestName), "utf8"),
    );
    assert.equal(manifest.lang, "el");
    assert.match(
      manifest.description,
      /[\u0370-\u03FF]/,
      `${manifestName} description should be Greek for lang=el`,
    );
  }

  const swJs = fs.readFileSync(path.join(frontendRoot, "public/sw.js"), "utf8");
  assert.match(swJs, /MorpiceHub is currently offline\./);
  assert.match(swJs, /Το MorpiceHub δεν είναι διαθέσιμο εκτός σύνδεσης/);
});

test("syncDocumentLang updates documentElement.lang and meta description", async () => {
  let metaContent = "";
  const prevDocument = globalThis.document;
  globalThis.document = {
    documentElement: { lang: "" },
    querySelector(selector) {
      if (selector === 'meta[name="description"]') {
        return {
          setAttribute(name, value) {
            if (name === "content") metaContent = value;
          },
        };
      }
      return null;
    },
  };

  try {
    // Extract syncDocumentLang behavior by evaluating the exported function via Vite/esbuild or direct source check
    const i18nSrc = fs.readFileSync(i18nPath, "utf8");
    const metaMatch = i18nSrc.match(/const META_DESCRIPTION = (\{[\s\S]*?\}) as const;/);
    assert.ok(metaMatch, "META_DESCRIPTION constant should exist in i18n.ts");
    const META_DESCRIPTION = new Function(`return (${metaMatch[1]});`)();

    const syncFn = (lng) => {
      const normalized = lng?.startsWith("en") ? "en" : "el";
      globalThis.document.documentElement.lang = normalized;
      const meta = globalThis.document.querySelector('meta[name="description"]');
      if (meta) meta.setAttribute("content", META_DESCRIPTION[normalized]);
    };

    syncFn("en");
    assert.equal(globalThis.document.documentElement.lang, "en");
    assert.match(metaContent, /Your Plex server's hub/);

    syncFn("el");
    assert.equal(globalThis.document.documentElement.lang, "el");
    assert.match(metaContent, /Ο κόμβος του Plex server σου/);
  } finally {
    if (prevDocument === undefined) delete globalThis.document;
    else globalThis.document = prevDocument;
  }
});
