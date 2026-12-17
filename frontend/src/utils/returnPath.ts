const RETURN_PATH_KEY = "morpicehub:return_path";

const DISALLOWED_EXACT_OR_PREFIX = ["/login", "/auth/callback"];

/**
 * Validate a candidate post-sign-in return path.
 *
 * Accepts only same-origin relative paths starting with `/` (and never `//`),
 * without backslashes or control characters, and excludes `/login` and
 * `/auth/callback` to prevent redirect loops.
 */
export function validateReturnPath(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) return null;
  if (trimmed.includes("\\") || /[\x00-\x1f\x7f]/.test(trimmed)) return null;

  const queryOrHashIdx = trimmed.search(/[?#]/);
  const pathname = queryOrHashIdx === -1 ? trimmed : trimmed.slice(0, queryOrHashIdx);
  const normalizedPathname =
    pathname.length > 1 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;

  for (const blocked of DISALLOWED_EXACT_OR_PREFIX) {
    if (normalizedPathname === blocked || normalizedPathname.startsWith(`${blocked}/`)) {
      return null;
    }
  }

  return trimmed;
}

function getSessionStorage(): Storage | null {
  try {
    return typeof window !== "undefined" ? window.sessionStorage : null;
  } catch {
    return null;
  }
}

/** Save a validated relative path (`pathname + search`) to sessionStorage. */
export function saveReturnPath(path: string): boolean {
  const valid = validateReturnPath(path);
  if (!valid) return false;
  const storage = getSessionStorage();
  if (!storage) return false;
  try {
    storage.setItem(RETURN_PATH_KEY, valid);
    return true;
  } catch {
    return false;
  }
}

/** Read and validate the stored return path without removing it. */
export function peekReturnPath(): string | null {
  const storage = getSessionStorage();
  if (!storage) return null;
  try {
    return validateReturnPath(storage.getItem(RETURN_PATH_KEY));
  } catch {
    return null;
  }
}

/** Remove any stored return path from sessionStorage. */
export function clearReturnPath(): void {
  const storage = getSessionStorage();
  if (!storage) return;
  try {
    storage.removeItem(RETURN_PATH_KEY);
  } catch {
    /* ignore restricted storage */
  }
}

/** Read, remove, and validate the stored return path, falling back to `/`. */
export function consumeReturnPath(fallback = "/"): string {
  const valid = peekReturnPath();
  clearReturnPath();
  return valid ?? fallback;
}
