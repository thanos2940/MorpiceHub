import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { createServer } from "vite";

describe("i18n lazy English locale loading", () => {
  let server;
  let i18n;
  let setOwnerNameVariable;
  let originalDocument;

  before(async () => {
    originalDocument = globalThis.document;
    globalThis.document = {
      documentElement: { lang: "" },
    };

    server = await createServer({
      root: process.cwd(),
      logLevel: "silent",
      server: { middlewareMode: true, hmr: false },
    });

    const mod = await server.ssrLoadModule("./src/i18n.ts");
    i18n = mod.default;
    setOwnerNameVariable = mod.setOwnerNameVariable;
  });

  after(async () => {
    await server?.close();
    if (originalDocument === undefined) {
      delete globalThis.document;
    } else {
      globalThis.document = originalDocument;
    }
  });

  it("initializes synchronously in Greek without preloading the English locale", () => {
    assert.equal(i18n.isInitialized, true);
    assert.equal(i18n.language, "el");
    assert.equal(globalThis.document.documentElement.lang, "el");
    assert.equal(i18n.hasResourceBundle("el", "translation"), true);
    assert.equal(i18n.hasResourceBundle("en", "translation"), false);
    assert.equal(i18n.t("nav.chat"), "Βοηθός");
  });

  it("loads English on demand via changeLanguage and syncs document lang", async () => {
    await i18n.changeLanguage("en");
    assert.equal(i18n.language, "en");
    assert.equal(globalThis.document.documentElement.lang, "en");
    assert.equal(i18n.hasResourceBundle("en", "translation"), true);
    assert.equal(i18n.t("nav.chat"), "Assistant");

    // Switch back to Greek cleanly.
    await i18n.changeLanguage("el");
    assert.equal(i18n.language, "el");
    assert.equal(globalThis.document.documentElement.lang, "el");
    assert.equal(i18n.t("nav.chat"), "Βοηθός");
  });

  it("preserves setOwnerNameVariable across both locales and handles en-US tags", async () => {
    setOwnerNameVariable("Morpice");
    await i18n.changeLanguage("en-US");
    assert.equal(globalThis.document.documentElement.lang, "en");
    assert.match(i18n.t("errorBoundary.blurb"), /Morpice/);

    await i18n.changeLanguage("el");
    assert.equal(globalThis.document.documentElement.lang, "el");
    assert.match(i18n.t("errorBoundary.blurb"), /Morpice/);

    // Reset to default owner when blank/undefined is passed.
    setOwnerNameVariable("   ");
    assert.match(i18n.t("errorBoundary.blurb"), /Thanos/);
  });
});
