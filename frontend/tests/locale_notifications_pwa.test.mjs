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
  assert.match(accountSrc, /useToast\(\)/);
  assert.match(accountSrc, /showToast\(\{[\s\S]*?type:\s*"error"[\s\S]*?account\.languageSyncFailed/);
  assert.doesNotMatch(accountSrc, /localeSyncFailed/);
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

test("getDeniedCopyKey selects standalone iOS vs browser copy and both locales define denial/retry keys", async () => {
  const { en, el } = i18nMod;
  const notifMod = await server.ssrLoadModule("./src/components/Notifications.tsx");
  const { getDeniedCopyKey } = notifMod;

  // Verify EN and EL dictionaries include all new keys with distinct standalone iOS / browser denied guidance.
  for (const catalog of [en.push, el.push]) {
    assert.ok(catalog.denied.length > 0);
    assert.ok(catalog.deniedDesktop.length > 0);
    assert.notEqual(catalog.denied, catalog.deniedDesktop);
    assert.ok(catalog.deniedTitle.length > 0);
    assert.ok(catalog.retry.length > 0);
    assert.ok(catalog.dismiss.length > 0);
  }
  assert.match(en.push.denied, /phone's Settings/i);
  assert.match(en.push.deniedDesktop, /browser's site settings/i);
  assert.match(el.push.deniedDesktop, /browser/i);

  const prevWindow = globalThis.window;
  const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");

  const setEnv = ({
    userAgent,
    coarsePointer = false,
    maxTouchPoints = coarsePointer ? 5 : 0,
    displayModeStandalone = false,
    navigatorStandalone = false,
    omitNavigator = false,
    omitMatchMedia = false,
  }) => {
    const nav = {
      userAgent,
      maxTouchPoints,
      ...(navigatorStandalone ? { standalone: true } : {}),
    };
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: nav,
    });
    const win = {};
    if (!omitMatchMedia) {
      win.matchMedia = (query) => ({
        matches:
          query === "(pointer: coarse)"
            ? coarsePointer
            : query === "(display-mode: standalone)"
              ? displayModeStandalone
              : false,
      });
    }
    if (!omitNavigator) {
      win.navigator = nav;
    }
    globalThis.window = win;
  };

  try {
    // Standalone iPhone via display-mode media query
    setEnv({
      userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)",
      coarsePointer: true,
      displayModeStandalone: true,
    });
    assert.equal(getDeniedCopyKey(), "push.denied");

    // Standalone iPhone via legacy navigator.standalone
    setEnv({
      userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)",
      coarsePointer: true,
      navigatorStandalone: true,
    });
    assert.equal(getDeniedCopyKey(), "push.denied");

    // Standalone iPadOS (reports Macintosh UA with touch points > 1)
    setEnv({
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15",
      maxTouchPoints: 5,
      displayModeStandalone: true,
    });
    assert.equal(getDeniedCopyKey(), "push.denied");

    // Non-standalone iOS tabs fall back to browser copy
    setEnv({
      userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)",
      coarsePointer: true,
      displayModeStandalone: false,
      navigatorStandalone: false,
    });
    assert.equal(getDeniedCopyKey(), "push.deniedDesktop");

    setEnv({
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15",
      maxTouchPoints: 5,
      displayModeStandalone: false,
      navigatorStandalone: false,
    });
    assert.equal(getDeniedCopyKey(), "push.deniedDesktop");

    // Android mobile browser and Android standalone PWA use browser site settings copy
    setEnv({
      userAgent: "Mozilla/5.0 (Linux; Android 14; Pixel 8)",
      coarsePointer: true,
      displayModeStandalone: false,
    });
    assert.equal(getDeniedCopyKey(), "push.deniedDesktop");

    setEnv({
      userAgent: "Mozilla/5.0 (Linux; Android 14; Pixel 8)",
      coarsePointer: true,
      displayModeStandalone: true,
    });
    assert.equal(getDeniedCopyKey(), "push.deniedDesktop");

    // Touch laptop with coarse pointer uses browser site settings copy
    setEnv({
      userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/125.0",
      coarsePointer: true,
      maxTouchPoints: 10,
    });
    assert.equal(getDeniedCopyKey(), "push.deniedDesktop");

    // Desktop browser uses browser site settings copy
    setEnv({
      userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/125.0",
      coarsePointer: false,
    });
    assert.equal(getDeniedCopyKey(), "push.deniedDesktop");

    // Partial window mocks (missing navigator or matchMedia) do not throw
    setEnv({
      userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)",
      omitNavigator: true,
      omitMatchMedia: true,
    });
    assert.equal(getDeniedCopyKey(), "push.deniedDesktop");

    setEnv({
      userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)",
      omitMatchMedia: true,
      navigatorStandalone: true,
    });
    assert.equal(getDeniedCopyKey(), "push.denied");
  } finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
    if (prevNavigator) Object.defineProperty(globalThis, "navigator", prevNavigator);
  }
});

test("NotifyPrompt keeps mounted on error and denial with aria-live feedback, retry, and visibilitychange recovery", () => {
  const notifSrc = fs.readFileSync(
    path.join(frontendRoot, "src/components/Notifications.tsx"),
    "utf8",
  );

  // NotificationSettings shares device-aware denied copy.
  assert.match(notifSrc, /state\s*===\s*"denied"\s*\?\s*t\(getDeniedCopyKey\(\)\)/);

  // NotifyPrompt tracks inline error, retry label, and post-interaction denial via root LiveAnnouncer without nagging on initial mount.
  assert.match(notifSrc, /useLiveAnnouncer/);
  assert.match(notifSrc, /const showDenied = state === "denied" && deniedFromPrompt;/);
  assert.match(notifSrc, /announce\(t\(getDeniedCopyKey\(\)\),\s*"polite"\)/);
  assert.match(notifSrc, /announce\(t\("push\.failed"\),\s*"assertive"\)/);
  assert.match(notifSrc, /t\("push\.failed"\)/);
  assert.match(notifSrc, /failedAttempt \? t\("push\.retry"\) : t\("push\.enable"\)/);
  assert.match(notifSrc, /t\("push\.deniedTitle"\)/);
  assert.match(notifSrc, /t\("push\.dismiss"\)/);

  // visibilitychange listener refreshes push state while showing denied recovery.
  assert.match(
    notifSrc,
    /if\s*\(!show \|\| dismissed \|\| !deniedFromPrompt \|\| state !== "denied"\)\s*return;[\s\S]*?document\.addEventListener\("visibilitychange", onVisible\)/,
  );
  assert.match(notifSrc, /getPushState\(\{\s*heal:\s*true\s*\}\)/);
});

test("Account.tsx lazy-loads PWAInstallModal inside Suspense only after first open", () => {
  const accountSrc = fs.readFileSync(path.join(frontendRoot, "src/pages/Account.tsx"), "utf8");

  assert.doesNotMatch(
    accountSrc,
    /^\s*import\s+(?!type\b)[^;]*from\s+["']\.\.\/components\/PWAInstallModal["']/m,
    "Account.tsx must not statically import PWAInstallModal",
  );
  assert.match(
    accountSrc,
    /lazy\(\s*\(\)\s*=>[\s\S]*?import\(\s*["']\.\.\/components\/PWAInstallModal["']\s*\)/,
    "Account.tsx must lazy-load PWAInstallModal",
  );
  assert.match(
    accountSrc,
    /\{\(hasOpenedInstall \|\| showInstall\)\s*&&\s*\(\s*<LazySheetSlot\s+chunk=\{PWAInstallModal\}\s+open=\{showInstall\}[\s\S]*?>\s*<PWAInstallModal\s+isOpen=\{showInstall\}\s+onClose=\{\(\)\s*=>\s*setShowInstall\(false\)\}\s*\/>\s*<\/LazySheetSlot>\s*\)\}/,
    "Account.tsx must gate PWAInstallModal behind hasOpenedInstall inside LazySheetSlot",
  );
});

