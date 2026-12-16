import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Minimal browser globals for Node test execution
const storage = new Map();
globalThis.localStorage = {
  getItem: (k) => (storage.has(k) ? storage.get(k) : null),
  setItem: (k, v) => {
    storage.set(k, String(v));
  },
  removeItem: (k) => {
    storage.delete(k);
  },
  clear: () => {
    storage.clear();
  },
};
globalThis.document = {
  documentElement: { lang: "el" },
};

let vite;
let i18nMod;

before(async () => {
  vite = await createServer({
    root: frontendRoot,
    server: { middlewareMode: true, hmr: false },
    appType: "custom",
    logLevel: "silent",
  });
  i18nMod = await vite.ssrLoadModule("/src/i18n.ts");
});

after(async () => {
  await vite?.close();
});

beforeEach(() => {
  storage.clear();
  globalThis.document.documentElement.lang = "el";
});

function makeMockLoaders(fixtures, hooks = {}) {
  const namespaces = ["core", "subtitles", "requests", "status", "admin", "guides", "account"];
  const loaders = { el: {}, en: {} };
  for (const locale of ["el", "en"]) {
    for (const ns of namespaces) {
      loaders[locale][ns] = async () => {
        if (hooks.onLoad) {
          await hooks.onLoad(locale, ns);
        }
        return { default: fixtures?.[locale]?.[ns] ?? {} };
      };
    }
  }
  return loaders;
}

describe("lightweight i18n runtime", () => {
  it("supports dot-path lookup, interpolation, default owner fallback, and live owner updates", async () => {
    const loaders = makeMockLoaders({
      en: {
        core: {
          home: { morning: "Good morning, {{name}}" },
          errorBoundary: { blurb: "Message {{owner}} if this continues." },
        },
      },
      el: {
        core: {
          home: { morning: "Καλημέρα, {{name}}" },
          errorBoundary: { blurb: "Πες το στον {{owner}}." },
        },
      },
    });

    const instance = i18nMod.createI18nInstance(loaders, "en");
    assert.equal(instance.isInitialized, false);
    assert.equal(instance.t("home.morning", { defaultValue: "Fallback {{name}}", name: "Alex" }), "Fallback Alex");

    await instance.init();
    assert.equal(instance.isInitialized, true);
    assert.equal(instance.t("home.morning", { name: "Alex" }), "Good morning, Alex");
    assert.equal(instance.t("errorBoundary.blurb"), "Message Thanos if this continues.");

    let notified = 0;
    const unsubscribe = instance.subscribe(() => {
      notified += 1;
    });
    instance.setOwnerNameVariable("Nikos");
    assert.equal(notified, 1);
    assert.equal(instance.t("errorBoundary.blurb"), "Message Nikos if this continues.");
    assert.equal(instance.t("errorBoundary.blurb", { owner: "Maria" }), "Message Maria if this continues.");

    instance.setOwnerNameVariable("   ");
    assert.equal(instance.t("errorBoundary.blurb"), "Message Thanos if this continues.");
    unsubscribe();
  });

  it("handles _one, base singular, and _other pluralization in both el and en", async () => {
    const loaders = makeMockLoaders({
      en: {
        core: {
          admin: {
            tabBadge: "{{count}} item waiting",
            tabBadge_other: "{{count}} items waiting",
          },
          status: {
            stuck: {
              bannerTitle_one: "1 download is stuck",
              bannerTitle_other: "{{count}} downloads are stuck",
            },
          },
        },
      },
      el: {
        core: {
          admin: {
            tabBadge: "{{count}} εκκρεμότητα",
            tabBadge_other: "{{count}} εκκρεμότητες",
          },
          status: {
            stuck: {
              bannerTitle_one: "1 λήψη έχει κολλήσει",
              bannerTitle_other: "{{count}} λήψεις έχουν κολλήσει",
            },
          },
        },
      },
    });

    const instance = i18nMod.createI18nInstance(loaders, "el");
    await instance.init();

    assert.equal(instance.t("admin.tabBadge", { count: 1 }), "1 εκκρεμότητα");
    assert.equal(instance.t("admin.tabBadge", { count: 0 }), "0 εκκρεμότητες");
    assert.equal(instance.t("admin.tabBadge", { count: 3 }), "3 εκκρεμότητες");
    assert.equal(instance.t("status.stuck.bannerTitle", { count: 1 }), "1 λήψη έχει κολλήσει");
    assert.equal(instance.t("status.stuck.bannerTitle", { count: 4 }), "4 λήψεις έχουν κολλήσει");

    await instance.changeLanguage("en");
    assert.equal(instance.t("admin.tabBadge", { count: 1 }), "1 item waiting");
    assert.equal(instance.t("admin.tabBadge", { count: 5 }), "5 items waiting");
    assert.equal(instance.t("status.stuck.bannerTitle", { count: 1 }), "1 download is stuck");
    assert.equal(instance.t("status.stuck.bannerTitle", { count: 2 }), "2 downloads are stuck");
  });

  it("falls back to English when a Greek key is missing without fetching English on normal hits", async () => {
    const loaded = [];
    const loaders = makeMockLoaders(
      {
        el: {
          core: {
            nav: { chat: "Βοηθός" },
          },
        },
        en: {
          core: {
            nav: { chat: "Assistant", onlyEnglish: "English fallback value" },
          },
        },
      },
      {
        onLoad: (locale, ns) => {
          loaded.push(`${locale}:${ns}`);
        },
      },
    );

    const instance = i18nMod.createI18nInstance(loaders, "el");
    await instance.init();
    assert.deepEqual(loaded, ["el:core"]);
    assert.equal(instance.t("nav.chat"), "Βοηθός");
    // Normal Greek key hit must NEVER download English
    assert.deepEqual(loaded, ["el:core"]);

    // Missing Greek key triggers background English fallback load
    const initial = instance.t("nav.onlyEnglish");
    assert.equal(initial, "nav.onlyEnglish");
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(loaded, ["el:core", "en:core"]);
    assert.equal(instance.t("nav.onlyEnglish"), "English fallback value");
  });

  it("deep-merges lazy route namespaces with core keys and reloads active namespaces on language switch", async () => {
    const loaded = [];
    const loaders = makeMockLoaders(
      {
        el: {
          core: { requests: { tabs: { all: "Όλα" } } },
          requests: { requests: { tabs: { queued: "Σε ουρά" } } },
        },
        en: {
          core: { requests: { tabs: { all: "All" } } },
          requests: { requests: { tabs: { queued: "Queued" } } },
        },
      },
      {
        onLoad: (locale, ns) => {
          loaded.push(`${locale}:${ns}`);
        },
      },
    );

    const instance = i18nMod.createI18nInstance(loaders, "el");
    await instance.init();
    assert.equal(instance.t("requests.tabs.all"), "Όλα");
    assert.deepEqual(loaded, ["el:core"]);

    await instance.loadNamespaces(["requests"]);
    assert.equal(instance.t("requests.tabs.all"), "Όλα");
    assert.equal(instance.t("requests.tabs.queued"), "Σε ουρά");

    await instance.changeLanguage("en");
    assert.equal(instance.language, "en");
    assert.equal(globalThis.document.documentElement.lang, "en");
    assert.equal(globalThis.localStorage.getItem(i18nMod.LOCALE_STORAGE_KEY), "en");
    assert.equal(instance.t("requests.tabs.all"), "All");
    assert.equal(instance.t("requests.tabs.queued"), "Queued");
    assert.ok(loaded.includes("en:core"));
    assert.ok(loaded.includes("en:requests"));
  });

  it("handles concurrent changeLanguage calls so slower earlier requests never overwrite newer ones", async () => {
    let resolveSlowEn;
    const loaders = makeMockLoaders(
      {
        el: { core: { nav: { chat: "Βοηθός" } } },
        en: { core: { nav: { chat: "Assistant" } } },
      },
      {
        onLoad: async (locale) => {
          if (locale === "en") {
            await new Promise((resolve) => {
              resolveSlowEn = resolve;
            });
          }
        },
      },
    );

    const instance = i18nMod.createI18nInstance(loaders, "el");
    await instance.init();

    // Start slow switch to "en", then immediately switch back to "el"
    const pEn = instance.changeLanguage("en");
    const pEl = instance.changeLanguage("el");
    await pEl;
    assert.equal(instance.language, "el");

    // Now let the stale "en" load finish; language must stay "el"
    resolveSlowEn();
    await pEn;

    assert.equal(instance.language, "el");
    assert.equal(globalThis.document.documentElement.lang, "el");
    assert.equal(globalThis.localStorage.getItem(i18nMod.LOCALE_STORAGE_KEY), "el");
    assert.equal(instance.t("nav.chat"), "Βοηθός");
  });

  it("boots directly into the saved localStorage locale hint", async () => {
    const loaded = [];
    globalThis.localStorage.setItem(i18nMod.LOCALE_STORAGE_KEY, "en");
    const loaders = makeMockLoaders(
      {
        el: { core: { login: { signIn: "Σύνδεση" } } },
        en: { core: { login: { signIn: "Sign in" } } },
      },
      {
        onLoad: (locale, ns) => loaded.push(`${locale}:${ns}`),
      },
    );

    const instance = i18nMod.createI18nInstance(loaders);
    assert.equal(instance.language, "en");
    assert.equal(globalThis.document.documentElement.lang, "en");
    await instance.init();
    assert.deepEqual(loaded, ["en:core"]);
    assert.equal(instance.t("login.signIn"), "Sign in");
  });
});

describe("split locale JSON integrity", () => {
  const namespaces = ["core", "subtitles", "requests", "status", "admin", "guides", "account"];

  function flatten(obj, prefix = "") {
    const out = {};
    for (const [k, v] of Object.entries(obj)) {
      const p = prefix ? `${prefix}.${k}` : k;
      if (v && typeof v === "object" && !Array.isArray(v)) {
        Object.assign(out, flatten(v, p));
      } else {
        out[p] = v;
      }
    }
    return out;
  }

  it("maintains exact key parity between el and en across every split JSON file", () => {
    for (const ns of namespaces) {
      const elJson = JSON.parse(
        fs.readFileSync(path.join(frontendRoot, "src/locales/el", `${ns}.json`), "utf8"),
      );
      const enJson = JSON.parse(
        fs.readFileSync(path.join(frontendRoot, "src/locales/en", `${ns}.json`), "utf8"),
      );
      const elKeys = Object.keys(flatten(elJson)).sort();
      const enKeys = Object.keys(flatten(enJson)).sort();
      assert.deepEqual(elKeys, enKeys, `Key parity mismatch in ${ns}.json`);
      assert.ok(elKeys.length > 0, `${ns}.json should not be empty`);
    }
  });

  it("resolves every static translation key referenced in frontend/src", () => {
    const allKeys = new Set();
    for (const ns of namespaces) {
      const enJson = JSON.parse(
        fs.readFileSync(path.join(frontendRoot, "src/locales/en", `${ns}.json`), "utf8"),
      );
      for (const k of Object.keys(flatten(enJson))) {
        allKeys.add(k);
      }
    }

    function walk(dir) {
      const out = [];
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, entry.name);
        if (entry.isDirectory()) out.push(...walk(p));
        else if (/\.(ts|tsx)$/.test(entry.name)) out.push(p);
      }
      return out;
    }

    const missing = [];
    for (const file of walk(path.join(frontendRoot, "src"))) {
      const src = fs.readFileSync(file, "utf8");
      const re = /\b(?:i18n\.)?t\(\s*(["'])([a-zA-Z0-9_.]+)\1(\s*,\s*\{[^)]*defaultValue)?/g;
      let m;
      while ((m = re.exec(src)) !== null) {
        const key = m[2];
        const hasDefaultValue = Boolean(m[3]);
        if (hasDefaultValue) continue;
        if (!allKeys.has(key) && !allKeys.has(`${key}_one`) && !allKeys.has(`${key}_other`)) {
          missing.push(`${path.relative(frontendRoot, file)}: ${key}`);
        }
      }
    }
    assert.deepEqual(missing, [], `Missing translation keys: ${missing.join(", ")}`);
  });
});
