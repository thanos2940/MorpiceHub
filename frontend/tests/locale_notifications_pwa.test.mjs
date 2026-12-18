import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function createMemoryStorage() {
  const store = new Map();
  return {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => {
      store.set(String(k), String(v));
    },
    removeItem: (k) => {
      store.delete(k);
    },
    clear: () => store.clear(),
  };
}

const server = await createServer({
  root: frontendRoot,
  server: { middlewareMode: true },
  appType: "custom",
  logLevel: "silent",
});

const i18nMod = await server.ssrLoadModule("./src/i18n.ts");

test.after(() => server.close());

test("readStoredLocale and persistLocale validate values and handle blocked localStorage safely", () => {
  const { LOCALE_STORAGE_KEY, readStoredLocale, persistLocale } = i18nMod;
  const prevStorage = globalThis.localStorage;

  try {
    // 1. Missing localStorage falls back to "el" and persistLocale does not throw.
    delete globalThis.localStorage;
    assert.equal(readStoredLocale(), "el");
    assert.doesNotThrow(() => persistLocale("en"));

    // 2. Empty and invalid values fall back to "el".
    const mem = createMemoryStorage();
    globalThis.localStorage = mem;
    assert.equal(readStoredLocale(), "el");

    for (const invalid of ["", "fr", "english", "en-US", "el-GR", "123"]) {
      mem.setItem(LOCALE_STORAGE_KEY, invalid);
      assert.equal(readStoredLocale(), "el", `Expected "${invalid}" to fall back to "el"`);
    }

    // 3. Valid values ("en" / "el") are read back accurately.
    mem.setItem(LOCALE_STORAGE_KEY, "en");
    assert.equal(readStoredLocale(), "en");
    mem.setItem(LOCALE_STORAGE_KEY, "el");
    assert.equal(readStoredLocale(), "el");

    // 4. persistLocale normalizes and writes valid locales, ignoring unknown values.
    persistLocale("en-US");
    assert.equal(mem.getItem(LOCALE_STORAGE_KEY), "en");
    persistLocale("el-GR");
    assert.equal(mem.getItem(LOCALE_STORAGE_KEY), "el");
    persistLocale("de");
    assert.equal(mem.getItem(LOCALE_STORAGE_KEY), "el");

    // 5. Blocked storage (private browsing) throws are caught safely.
    globalThis.localStorage = {
      getItem() {
        throw new DOMException("SecurityError");
      },
      setItem() {
        throw new DOMException("QuotaExceededError");
      },
      removeItem() {},
      clear() {},
    };
    assert.equal(readStoredLocale(), "el");
    assert.doesNotThrow(() => persistLocale("en"));
  } finally {
    if (prevStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prevStorage;
  }
});

test("i18n.changeLanguage persists guest locale to localStorage and initializes from readStoredLocale", async () => {
  const { default: i18n, LOCALE_STORAGE_KEY } = i18nMod;
  const prevStorage = globalThis.localStorage;
  const mem = createMemoryStorage();
  globalThis.localStorage = mem;

  try {
    await i18n.changeLanguage("en");
    assert.equal(mem.getItem(LOCALE_STORAGE_KEY), "en");

    await i18n.changeLanguage("el");
    assert.equal(mem.getItem(LOCALE_STORAGE_KEY), "el");

    const i18nSrc = fs.readFileSync(path.join(frontendRoot, "src/i18n.ts"), "utf8");
    assert.match(i18nSrc, /lng:\s*readStoredLocale\(\)/);
    assert.doesNotMatch(i18nSrc, /lng:\s*["']el["']/);
  } finally {
    if (prevStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prevStorage;
  }
});

test("auth.tsx setLocale returns persistence status and Account.tsx surfaces offline sync note", () => {
  const { en, el } = i18nMod;
  assert.ok(en.account.languageSyncFailed.length > 0);
  assert.ok(el.account.languageSyncFailed.length > 0);

  const authSrc = fs.readFileSync(path.join(frontendRoot, "src/auth.tsx"), "utf8");
  assert.match(authSrc, /setLocale:\s*\(locale:\s*string\)\s*=>\s*Promise<boolean>/);
  assert.match(authSrc, /if\s*\(!user\)\s*return\s*true;/);
  assert.match(authSrc, /setUser\(await api\.setLocale\(locale\)\);\s*return\s*true;/);
  assert.match(authSrc, /catch\s*\{[\s\S]*?return\s*false;/);

  const accountSrc = fs.readFileSync(path.join(frontendRoot, "src/pages/Account.tsx"), "utf8");
  assert.match(accountSrc, /account\.languageSyncFailed/);
  assert.match(accountSrc, /aria-live="polite"/);
});

test("Notifications.tsx uses distinct push error copy and wires inline install button for needs-install", () => {
  const { en, el } = i18nMod;

  // Distinct English copy for enable, disable, and test failures
  assert.notEqual(en.push.failed, en.push.disableFailed);
  assert.notEqual(en.push.failed, en.push.testFailed);
  assert.notEqual(en.push.disableFailed, en.push.testFailed);

  // Distinct Greek copy for enable, disable, and test failures
  assert.notEqual(el.push.failed, el.push.disableFailed);
  assert.notEqual(el.push.failed, el.push.testFailed);
  assert.notEqual(el.push.disableFailed, el.push.testFailed);

  const notifSrc = fs.readFileSync(
    path.join(frontendRoot, "src/components/Notifications.tsx"),
    "utf8",
  );
  assert.match(notifSrc, /onRequestInstall\?:\s*\(\)\s*=>\s*void/);
  assert.match(notifSrc, /t\(next\s*\?\s*"push\.failed"\s*:\s*"push\.disableFailed"\)/);
  assert.match(notifSrc, /res\.delivered\s*>\s*0\s*\?\s*t\("push\.testSent"\)\s*:\s*t\("push\.testFailed"\)/);
  assert.match(notifSrc, /catch\s*\{\s*setNote\(t\("push\.testFailed"\)\);/);
  assert.match(notifSrc, /state\s*===\s*"needs-install"\s*&&\s*onRequestInstall/);
  assert.match(notifSrc, /onClick=\{onRequestInstall\}/);

  const accountSrc = fs.readFileSync(path.join(frontendRoot, "src/pages/Account.tsx"), "utf8");
  assert.match(
    accountSrc,
    /<NotificationSettings\s+onRequestInstall=\{\(\)\s*=>\s*setShowInstall\(true\)\}\s*\/>/,
  );
});

test("PWAInstallModal uses browser-neutral fallback steps without Chrome-specific menu assumptions", async () => {
  const { default: i18n, en, el } = i18nMod;

  // Chrome-only keys must be removed from both locales.
  for (const catalog of [en.pwa, el.pwa]) {
    for (const key of Object.keys(catalog)) {
      assert.ok(!key.startsWith("chromeStep"), `Unexpected Chrome-specific key pwa.${key}`);
    }
  }

  const modalSrc = fs.readFileSync(
    path.join(frontendRoot, "src/components/PWAInstallModal.tsx"),
    "utf8",
  );
  assert.doesNotMatch(modalSrc, /chromeStep/);
  assert.doesNotMatch(modalSrc, /⋮/);
  assert.match(modalSrc, /t\("pwa\.browserStep1"\)/);
  assert.match(modalSrc, /t\("pwa\.browserStep2Before"\)/);
  assert.match(modalSrc, /t\("pwa\.browserStep2Action"\)/);
  assert.match(modalSrc, /t\("pwa\.browserStep2Or"\)/);
  assert.match(modalSrc, /t\("pwa\.browserStep2AltAction"\)/);

  // Verify English and Greek fallback copy is browser-neutral.
  await i18n.changeLanguage("en");
  const enCopy = [
    i18n.t("pwa.browserStep1"),
    i18n.t("pwa.browserStep2Before"),
    i18n.t("pwa.browserStep2Action"),
    i18n.t("pwa.browserStep2Or"),
    i18n.t("pwa.browserStep2AltAction"),
  ].join(" ");
  assert.match(enCopy, /browser's menu/i);
  assert.match(enCopy, /Install app/);
  assert.match(enCopy, /Add to Home Screen/);
  assert.doesNotMatch(enCopy, /Chrome/);
  assert.doesNotMatch(enCopy, /⋮/);

  await i18n.changeLanguage("el");
  const elCopy = [
    i18n.t("pwa.browserStep1"),
    i18n.t("pwa.browserStep2Before"),
    i18n.t("pwa.browserStep2Action"),
    i18n.t("pwa.browserStep2Or"),
    i18n.t("pwa.browserStep2AltAction"),
  ].join(" ");
  assert.match(elCopy, /μενού του browser/);
  assert.match(elCopy, /Εγκατάσταση εφαρμογής/);
  assert.match(elCopy, /Προσθήκη στην αρχική οθόνη/);
  assert.doesNotMatch(elCopy, /Chrome/);
  assert.doesNotMatch(elCopy, /⋮/);
});
