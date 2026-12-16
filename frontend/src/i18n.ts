import { useEffect, useMemo, useState } from "react";

export type Locale = "el" | "en";
export type LocaleNamespace =
  | "core"
  | "subtitles"
  | "requests"
  | "status"
  | "admin"
  | "guides"
  | "account";

export type TranslationDict = { [key: string]: string | TranslationDict };
export type TranslateParams = Record<string, unknown> & {
  count?: number;
  defaultValue?: string;
};
export type TFunction = (key: string, params?: TranslateParams) => string;
export type LocaleLoaderMap = Record<
  Locale,
  Record<LocaleNamespace, () => Promise<{ default: TranslationDict } | TranslationDict>>
>;

export const LOCALE_STORAGE_KEY = "morpicehub:locale";
const DEFAULT_OWNER = "Thanos";

export const META_DESCRIPTION = {
  el: "Ο κόμβος του Plex server σου — κάνε ερωτήσεις, ζήτησε ταινίες και σειρές, βρες βοήθεια.",
  en: "Your Plex server's hub — ask questions, request content, find help.",
} as const;
const LAZY_NAMESPACES = new Set<LocaleNamespace>([
  "subtitles",
  "requests",
  "status",
  "admin",
  "guides",
  "account",
]);

const DEFAULT_LOADERS: LocaleLoaderMap = {
  el: {
    core: () => import("./locales/el/core.json"),
    subtitles: () => import("./locales/el/subtitles.json"),
    requests: () => import("./locales/el/requests.json"),
    status: () => import("./locales/el/status.json"),
    admin: () => import("./locales/el/admin.json"),
    guides: () => import("./locales/el/guides.json"),
    account: () => import("./locales/el/account.json"),
  },
  en: {
    core: () => import("./locales/en/core.json"),
    subtitles: () => import("./locales/en/subtitles.json"),
    requests: () => import("./locales/en/requests.json"),
    status: () => import("./locales/en/status.json"),
    admin: () => import("./locales/en/admin.json"),
    guides: () => import("./locales/en/guides.json"),
    account: () => import("./locales/en/account.json"),
  },
};

export function normalizeLocale(lng?: string | null): Locale {
  return lng?.toLowerCase().startsWith("en") ? "en" : "el";
}

function readStoredLocale(): Locale {
  try {
    if (typeof localStorage !== "undefined") {
      const stored = localStorage.getItem(LOCALE_STORAGE_KEY);
      if (stored === "en" || stored === "el") return stored;
    }
  } catch {
    /* ignore storage errors in restricted environments */
  }
  return "el";
}

function writeStoredLocale(locale: Locale): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(LOCALE_STORAGE_KEY, locale);
    }
  } catch {
    /* ignore storage errors in restricted environments */
  }
}

export function syncDocumentLang(lng?: string): void {
  if (typeof document === "undefined") return;
  const normalized = normalizeLocale(lng);
  if (document.documentElement) {
    document.documentElement.lang = normalized;
  }
  const meta =
    typeof document.querySelector === "function"
      ? document.querySelector('meta[name="description"]')
      : null;
  if (meta) {
    meta.setAttribute("content", META_DESCRIPTION[normalized]);
  }
}

function deepMerge(target: TranslationDict, source: TranslationDict): TranslationDict {
  for (const [key, value] of Object.entries(source)) {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const existing = target[key];
      if (!existing || typeof existing !== "object" || Array.isArray(existing)) {
        target[key] = {};
      }
      deepMerge(target[key] as TranslationDict, value);
    } else if (typeof value === "string") {
      target[key] = value;
    }
  }
  return target;
}

function lookupPath(dict: TranslationDict, key: string): string | undefined {
  let cursor: string | TranslationDict | undefined = dict;
  const parts = key.split(".");
  for (let i = 0; i < parts.length; i++) {
    if (!cursor || typeof cursor !== "object") return undefined;
    cursor = cursor[parts[i]];
  }
  return typeof cursor === "string" ? cursor : undefined;
}

function resolveInDict(
  dict: TranslationDict,
  key: string,
  count?: number,
): string | undefined {
  if (typeof count === "number") {
    const suffix = count === 1 ? "_one" : "_other";
    const pluralMatch = lookupPath(dict, `${key}${suffix}`);
    if (pluralMatch !== undefined) return pluralMatch;
  }
  return lookupPath(dict, key);
}

function interpolate(
  template: string,
  params: TranslateParams | undefined,
  defaultOwner: string,
): string {
  return template.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_match, name: string) => {
    const raw = params && name in params ? params[name] : undefined;
    if (raw !== undefined && raw !== null) return String(raw);
    if (name === "owner") return defaultOwner;
    return "";
  });
}

export interface I18nInstance {
  readonly language: Locale;
  readonly isInitialized: boolean;
  t: TFunction;
  exists: (key: string) => boolean;
  getFixedT: (locale: string) => TFunction;
  changeLanguage: (locale: string) => Promise<void>;
  init: () => Promise<void>;
  loadNamespaces: (namespaces: LocaleNamespace[]) => Promise<void>;
  setOwnerNameVariable: (owner?: string) => void;
  subscribe: (listener: () => void) => () => void;
  getVersion: () => number;
}

export function createI18nInstance(
  loaders: LocaleLoaderMap = DEFAULT_LOADERS,
  initialLocale: Locale = readStoredLocale(),
): I18nInstance {
  let currentLanguage: Locale = normalizeLocale(initialLocale);
  let initialized = false;
  let defaultOwner = DEFAULT_OWNER;
  let version = 0;
  let languageRequestId = 0;

  const dictionaries: Record<Locale, TranslationDict> = { el: {}, en: {} };
  const loadedNamespaces: Record<Locale, Set<LocaleNamespace>> = {
    el: new Set(),
    en: new Set(),
  };
  const activeNamespaces = new Set<LocaleNamespace>(["core"]);
  const inFlight = new Map<string, Promise<void>>();
  const listeners = new Set<() => void>();

  syncDocumentLang(currentLanguage);

  function notify(): void {
    version += 1;
    for (const listener of listeners) {
      listener();
    }
  }

  function loadNamespace(locale: Locale, ns: LocaleNamespace): Promise<void> {
    if (loadedNamespaces[locale].has(ns)) return Promise.resolve();
    const cacheKey = `${locale}:${ns}`;
    const existing = inFlight.get(cacheKey);
    if (existing) return existing;

    const promise = Promise.resolve()
      .then(() => loaders[locale][ns]())
      .then((mod) => {
        const data =
          mod && typeof mod === "object" && "default" in mod
            ? (mod.default as TranslationDict)
            : (mod as TranslationDict);
        deepMerge(dictionaries[locale], data);
        loadedNamespaces[locale].add(ns);
        if (locale === currentLanguage || (currentLanguage !== "en" && locale === "en")) {
          notify();
        }
      })
      .finally(() => {
        inFlight.delete(cacheKey);
      });

    inFlight.set(cacheKey, promise);
    return promise;
  }

  async function init(): Promise<void> {
    if (initialized && loadedNamespaces[currentLanguage].has("core")) {
      return;
    }
    await loadNamespace(currentLanguage, "core");
    if (!initialized) {
      initialized = true;
      notify();
    }
  }

  async function loadNamespaces(namespaces: LocaleNamespace[]): Promise<void> {
    const unique = Array.from(new Set(namespaces));
    for (const ns of unique) {
      activeNamespaces.add(ns);
    }
    const targetLocale = currentLanguage;
    await Promise.all(unique.map((ns) => loadNamespace(targetLocale, ns)));
  }

  async function changeLanguage(locale: string): Promise<void> {
    const next = normalizeLocale(locale);
    const reqId = ++languageRequestId;
    const namespacesToLoad = Array.from(activeNamespaces);

    await Promise.all(namespacesToLoad.map((ns) => loadNamespace(next, ns)));

    if (reqId !== languageRequestId) {
      return;
    }

    const changed = currentLanguage !== next || !initialized;
    currentLanguage = next;
    initialized = true;
    syncDocumentLang(next);
    writeStoredLocale(next);
    if (changed) {
      notify();
    }
  }

  function setOwnerNameVariable(owner?: string): void {
    const clean = owner?.trim() || DEFAULT_OWNER;
    if (clean !== defaultOwner) {
      defaultOwner = clean;
      notify();
    }
  }

  function translateForLocale(
    locale: Locale,
    key: string,
    params?: TranslateParams,
  ): string {
    const count = typeof params?.count === "number" ? params.count : undefined;
    let template = resolveInDict(dictionaries[locale], key, count);

    if (template === undefined && locale !== "en") {
      template = resolveInDict(dictionaries.en, key, count);
      if (template === undefined && initialized && typeof params?.defaultValue !== "string") {
        const prefix = key.split(".")[0] as LocaleNamespace;
        const fallbackNs: LocaleNamespace = LAZY_NAMESPACES.has(prefix) ? prefix : "core";
        if (!loadedNamespaces.en.has(fallbackNs)) {
          void loadNamespace("en", fallbackNs).catch(() => undefined);
        }
        if (fallbackNs !== "core" && !loadedNamespaces.en.has("core")) {
          void loadNamespace("en", "core").catch(() => undefined);
        }
      }
    }

    if (template === undefined) {
      if (typeof params?.defaultValue === "string") {
        return interpolate(params.defaultValue, params, defaultOwner);
      }
      return key;
    }

    return interpolate(template, params, defaultOwner);
  }

  function translate(key: string, params?: TranslateParams): string {
    return translateForLocale(currentLanguage, key, params);
  }

  function exists(key: string): boolean {
    return (
      lookupPath(dictionaries[currentLanguage], key) !== undefined ||
      (currentLanguage !== "en" && lookupPath(dictionaries.en, key) !== undefined)
    );
  }

  function getFixedT(locale: string): TFunction {
    const fixedLocale = normalizeLocale(locale);
    return (key: string, params?: TranslateParams) =>
      translateForLocale(fixedLocale, key, params);
  }

  function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  const instance: I18nInstance = {
    get language() {
      return currentLanguage;
    },
    get isInitialized() {
      return initialized;
    },
    t: translate,
    exists,
    getFixedT,
    changeLanguage,
    init,
    loadNamespaces,
    setOwnerNameVariable,
    subscribe,
    getVersion: () => version,
  };

  return instance;
}

export const i18n: I18nInstance = createI18nInstance();

export function initI18n(): Promise<void> {
  return i18n.init();
}

export function loadNamespaces(namespaces: LocaleNamespace[]): Promise<void> {
  return i18n.loadNamespaces(namespaces);
}

export function setOwnerNameVariable(owner?: string): void {
  i18n.setOwnerNameVariable(owner);
}

export function useTranslation(): {
  t: (key: string, params?: TranslateParams) => string;
  i18n: I18nInstance;
} {
  const [version, setVersion] = useState(i18n.getVersion);

  useEffect(() => {
    const sync = () => setVersion(i18n.getVersion());
    const unsubscribe = i18n.subscribe(sync);
    sync();
    return unsubscribe;
  }, []);

  const t = useMemo(
    () => (key: string, params?: TranslateParams) => i18n.t(key, params),
    [version],
  );

  return { t, i18n };
}

export default i18n;
