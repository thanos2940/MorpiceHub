const CHUNK_RELOAD_STORAGE_KEY = "morpice_chunk_reload_at";
const CHUNK_RELOAD_COOLDOWN_MS = 15_000;

/**
 * Identify dynamic-import / Vite preload failures that typically happen right
 * after a deployment when an older cached shell requests a retired chunk hash.
 */
export function isChunkLoadError(error: unknown): boolean {
  if (!error) return false;
  const name = error instanceof Error ? error.name : "";
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : typeof error === "object" &&
            "message" in error &&
            typeof (error as { message?: unknown }).message === "string"
          ? (error as { message: string }).message
          : "";
  if (name === "ChunkLoadError") return true;
  return /Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module|Loading chunk [\w-]+ failed|Unable to preload CSS/i.test(
    message,
  );
}

/**
 * Attempt a single guarded page reload (15s cooldown) so a stale cached shell
 * picks up the freshly deployed `index.html` and hashed chunks.
 */
export function attemptChunkRecoveryReload(force = false): boolean {
  if (typeof window === "undefined" || typeof window.location?.reload !== "function") {
    return false;
  }
  const proto = window.location.protocol;
  if (proto !== "http:" && proto !== "https:") return false;
  if (typeof navigator !== "undefined" && navigator.onLine === false) return false;

  const now = Date.now();
  if (!force) {
    try {
      const lastRaw = window.sessionStorage?.getItem(CHUNK_RELOAD_STORAGE_KEY);
      const last = lastRaw ? Number(lastRaw) : 0;
      if (Number.isFinite(last) && last > 0 && now - last < CHUNK_RELOAD_COOLDOWN_MS) {
        return false;
      }
      window.sessionStorage?.setItem(CHUNK_RELOAD_STORAGE_KEY, String(now));
    } catch {
      return false;
    }
  } else {
    try {
      window.sessionStorage?.setItem(CHUNK_RELOAD_STORAGE_KEY, String(now));
    } catch {
      /* ignore blocked sessionStorage on explicit retry */
    }
  }

  const doReload = () => {
    try {
      window.location.reload();
    } catch {
      /* ignore */
    }
  };

  try {
    const sw = typeof navigator !== "undefined" ? navigator.serviceWorker : undefined;
    if (sw && typeof sw.getRegistration === "function") {
      void Promise.race([
        sw.getRegistration().then((reg) => reg?.update()).catch(() => undefined),
        new Promise((resolve) => window.setTimeout(resolve, 400)),
      ]).finally(doReload);
      return true;
    }
  } catch {
    /* fall through to direct reload */
  }
  doReload();
  return true;
}
