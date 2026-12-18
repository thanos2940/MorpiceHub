export class ApiError extends Error {
  status: number;
  detail: unknown;
  errorCode?: string;

  constructor(status: number, detail: unknown, errorCode?: string) {
    super(typeof detail === "string" ? detail : `Request failed (${status})`);
    this.status = status;
    this.detail = detail;
    this.errorCode = errorCode;
  }
}

export function extractErrorCode(body: unknown): string | undefined {
  if (!body || typeof body !== "object") return undefined;
  const rec = body as Record<string, unknown>;
  if (typeof rec.error_code === "string" && rec.error_code) return rec.error_code;
  if (typeof rec.code === "string" && rec.code) return rec.code;
  const detail = rec.detail;
  if (detail && typeof detail === "object") {
    const dRec = detail as Record<string, unknown>;
    if (typeof dRec.error_code === "string" && dRec.error_code) return dRec.error_code;
    if (typeof dRec.code === "string" && dRec.code) return dRec.code;
  }
  return undefined;
}

/**
 * The request never reached the server: offline, DNS failure, or timed out.
 *
 * Kept distinct from `ApiError` because the two mean opposite things to the
 * caller. A 401 means "your session is gone, sign in again"; a dropped
 * connection means "we don't know anything yet, keep what you have". Treating
 * the second as the first used to sign people out on a flaky train.
 */
export class NetworkError extends Error {
  constructor(message = "network_unavailable") {
    super(message);
    this.name = "NetworkError";
  }
}

/**
 * The caller cancelled the request via its `AbortSignal` (for example, a newer
 * search superseded an older one, a season changed, or the component unmounted).
 *
 * Kept distinct from `NetworkError` so callers can silently ignore expected
 * cancellations without surfacing offline banners or error states.
 */
export class RequestAbortedError extends Error {
  constructor(message = "request_aborted") {
    super(message);
    this.name = "RequestAbortedError";
  }
}

export function isAbortError(error: unknown): boolean {
  return (
    error instanceof RequestAbortedError ||
    (error instanceof Error && error.name === "AbortError")
  );
}

/** No API call should hang a spinner forever; the hub is on the LAN. */
export const DEFAULT_TIMEOUT_MS = 15_000;

const BASE_PATH = (import.meta.env?.BASE_URL || "/").replace(/\/$/, "");
export const API_PREFIX = `${BASE_PATH}/api`;

export interface GetRequestOptions {
  /** Bypass the in-memory response cache and fetch fresh data from the server. */
  force?: boolean;
  /** Optional AbortSignal to cancel the request when superseded or unmounted. */
  signal?: AbortSignal;
}

interface CachePolicy {
  /** Fresh window (ms): return cached response with zero network request. */
  ttlMs: number;
  /** Stale-while-revalidate window (ms): return cached response and revalidate in background. */
  staleMs: number;
}

interface CacheEntry {
  data: unknown;
  fetchedAt: number;
  ttlMs: number;
  staleMs: number;
}

type CacheListener = (data: unknown) => void;

export const MAX_CACHE_ENTRIES = 100;

// Live data is polled every ~10s; its fresh window only needs to absorb the
// burst of identical calls made when several components mount together, so
// it stays well under the poll cadence. The stale window is what lets a page
// render instantly on return while it revalidates.
const LIVE: CachePolicy = { ttlMs: 4_000, staleMs: 120_000 };
const SLOW: CachePolicy = { ttlMs: 30_000, staleMs: 180_000 };
const STATIC: CachePolicy = { ttlMs: 300_000, staleMs: 600_000 };

/**
 * Per-endpoint fresh (ttlMs) and stale-while-revalidate (staleMs) windows.
 * Caching is opt-in: a GET path not listed here always goes to the network.
 * Chat conversations are deliberately absent, since `streamChat` changes
 * them without going through `request()`.
 */
const EXACT_CACHE_POLICIES: Record<string, CachePolicy> = {
  "/admin/overview": LIVE,
  "/status": LIVE,
  "/status/me": LIVE,
  "/status/downloads": LIVE,
  "/status/integrations": SLOW,
  "/status/escalations/mine": SLOW,
  "/status/playback-checkup": { ttlMs: 60_000, staleMs: 300_000 },
  "/admin/sessions": LIVE,
  "/admin/downloads": LIVE,
  "/admin/escalations": LIVE,
  "/admin/approvals": LIVE,
  "/admin/quotas": SLOW,
  "/admin/shared-mutations": SLOW,
  "/admin/requests": SLOW,
  "/admin/users": SLOW,
  "/admin/plex/libraries": STATIC,
  "/requests/me": LIVE,
  "/requests/leaving-soon": { ttlMs: 60_000, staleMs: 300_000 },
  "/requests/upcoming": { ttlMs: 60_000, staleMs: 300_000 },
  "/subtitles/me": LIVE,
  "/subtitles/recent": { ttlMs: 60_000, staleMs: 300_000 },
  "/subtitles/unseen": SLOW,
  "/config": STATIC,
  "/push/key": STATIC,
};

interface InFlightEntry<T = unknown> {
  promise: Promise<T>;
  controller: AbortController;
  /** Active callers that have not aborted (including callers without a signal). */
  activeCallers: number;
}

const responseCache = new Map<string, CacheEntry>();
const inFlight = new Map<string, InFlightEntry>();
const cacheListeners = new Map<string, Set<CacheListener>>();
let cacheEpoch = 0;

function getCachePolicy(path: string): CachePolicy | null {
  // Never cache authentication endpoints.
  if (path.startsWith("/auth/")) return null;
  if (path in EXACT_CACHE_POLICIES) return EXACT_CACHE_POLICIES[path];
  if (path.startsWith("/guides")) return STATIC;
  return null;
}

function notifyCacheListeners(path: string, data: unknown): void {
  const listeners = cacheListeners.get(path);
  if (!listeners || listeners.size === 0) return;
  for (const listener of listeners) {
    try {
      listener(data);
    } catch {
      /* Never let a subscriber error break cache writes or API resolution. */
    }
  }
}

function writeCacheEntry(path: string, data: unknown, policy: CachePolicy): void {
  // Refresh LRU order by deleting before setting.
  if (responseCache.has(path)) {
    responseCache.delete(path);
  }
  responseCache.set(path, {
    data,
    fetchedAt: Date.now(),
    ttlMs: policy.ttlMs,
    staleMs: policy.staleMs,
  });
  while (responseCache.size > MAX_CACHE_ENTRIES) {
    const oldestKey = responseCache.keys().next().value;
    if (oldestKey === undefined) break;
    responseCache.delete(oldestKey);
  }
  notifyCacheListeners(path, data);
}

/**
 * Synchronously inspect the in-memory cache for a GET path.
 * Returns fresh or stale (within `staleMs`) data so pages can render
 * immediately on remount instead of flashing loading skeletons.
 */
export function peekApiCache<T>(path: string): T | undefined {
  const entry = responseCache.get(path);
  if (!entry) return undefined;
  const age = Date.now() - entry.fetchedAt;
  if (age >= entry.staleMs) {
    responseCache.delete(path);
    return undefined;
  }
  return entry.data as T;
}

/**
 * Directly update a cached GET entry and notify subscribers.
 * Used e.g. to clear `/subtitles/unseen` to `{ unseen: 0 }` when visiting `/subtitles`.
 */
export function setApiCache<T>(path: string, data: T): void {
  const policy = getCachePolicy(path);
  if (!policy) return;
  writeCacheEntry(path, data, policy);
}

/**
 * Subscribe to updates for a cached GET path.
 * Fires whenever the entry is written via network fetch, background SWR
 * revalidation, `setApiCache`, or cleared via `clearApiCache`.
 */
export function subscribeApiCache<T>(
  path: string,
  listener: (data: T | undefined) => void,
): () => void {
  let set = cacheListeners.get(path);
  if (!set) {
    set = new Set();
    cacheListeners.set(path, set);
  }
  const wrapped: CacheListener = (data) => listener(data as T | undefined);
  set.add(wrapped);
  return () => {
    const current = cacheListeners.get(path);
    if (!current) return;
    current.delete(wrapped);
    if (current.size === 0) cacheListeners.delete(path);
  };
}

/**
 * Remove matching GET cache entries (exact path or prefix ending with `/`)
 * and detach matching in-flight requests so pre-mutation fetches cannot
 * repopulate stale data.
 */
export function invalidateApiCache(targets: string[]): void {
  if (targets.length === 0) return;
  const matches = (key: string) =>
    targets.some((target) =>
      target.endsWith("/") ? key.startsWith(target) : key === target || key.startsWith(`${target}?`),
    );

  for (const key of Array.from(responseCache.keys())) {
    if (matches(key)) {
      responseCache.delete(key);
    }
  }
  for (const key of Array.from(inFlight.keys())) {
    if (matches(key)) {
      inFlight.delete(key);
    }
  }
}

/** Transport-level events emitted by the API client for centralized auth/connectivity handling. */
export type ApiTransportEvent =
  | { type: "offline" }
  | { type: "online" }
  | { type: "unauthorized"; status: 401; path: string };

type ApiTransportListener = (event: ApiTransportEvent) => void;
const transportListeners = new Set<ApiTransportListener>();

/** Subscribe to transport-level API events (offline, online, HTTP 401). */
export function subscribeApiTransport(listener: ApiTransportListener): () => void {
  transportListeners.add(listener);
  return () => {
    transportListeners.delete(listener);
  };
}

export function emitApiTransport(event: ApiTransportEvent): void {
  for (const listener of Array.from(transportListeners)) {
    try {
      listener(event);
    } catch {
      /* isolate listener errors from transport */
    }
  }
}

/** Empty all cached GET responses and detach in-flight GET promises. */
export function clearApiCache(): void {
  cacheEpoch += 1;
  const previouslyCached = Array.from(responseCache.keys());
  responseCache.clear();
  inFlight.clear();
  for (const key of previouslyCached) {
    notifyCacheListeners(key, undefined);
  }
}

/** Determine which GET cache keys/prefixes to invalidate after a successful mutation. */
export function invalidationTargetsForMutation(path: string, method: string): string[] | "clear_all" {
  if (path === "/auth/logout") return "clear_all";
  if (path === "/auth/me" && method === "PATCH") return ["/guides"];

  // Read-only POST search/lookup endpoints do not mutate server state.
  if (
    path === "/requests/search" ||
    path === "/subtitles/search" ||
    path === "/subtitles/lookup" ||
    path.startsWith("/auth/") ||
    path.startsWith("/push/")
  ) {
    return [];
  }

  if (path.startsWith("/chat/conversations/")) {
    return ["/chat/conversations", path];
  }
  if (path === "/chat/confirm") {
    return ["/requests/", "/subtitles/", "/status", "/admin/", "/chat/conversations"];
  }
  if (path === "/chat/confirm/cancel") {
    return ["/chat/conversations"];
  }
  if (path === "/chat/prepare-escalation") {
    return ["/status/escalations/mine", "/admin/escalations", "/admin/overview", "/chat/conversations"];
  }

  if (path === "/requests/watchlist/remove") {
    return ["/requests/me", "/admin/quotas", "/admin/overview"];
  }
  if (path === "/requests/leaving-soon/rescue") {
    return ["/requests/leaving-soon", "/requests/me"];
  }
  if (path === "/requests/create") {
    return [
      "/requests/me",
      "/requests/upcoming",
      "/admin/requests",
      "/admin/approvals",
      "/admin/quotas",
      "/admin/overview",
    ];
  }
  if (path === "/requests/auto-search") {
    return ["/requests/me", "/status/downloads", "/admin/downloads", "/admin/overview"];
  }
  if (path.startsWith("/requests/") && path.endsWith("/cancel")) {
    return [
      "/requests/me",
      "/status/downloads",
      "/admin/downloads",
      "/admin/requests",
      "/admin/overview",
    ];
  }

  if (path === "/subtitles/request") {
    return ["/subtitles/me", "/subtitles/unseen", "/subtitles/recent"];
  }
  if (path.startsWith("/subtitles/") && path.endsWith("/cancel")) {
    return ["/subtitles/me", "/subtitles/unseen"];
  }
  if (path.startsWith("/subtitles/") && path.endsWith("/escalate")) {
    return ["/subtitles/me", "/status/escalations/mine", "/admin/escalations", "/admin/overview"];
  }

  if (path.startsWith("/admin/approvals/")) {
    return ["/admin/approvals", "/admin/overview", "/admin/quotas", "/requests/me"];
  }
  if (path === "/admin/downloads/remediate") {
    return ["/admin/downloads", "/status/downloads", "/admin/overview", "/requests/me"];
  }
  if (path.startsWith("/admin/shared-mutations/")) {
    return ["/admin/shared-mutations", "/admin/overview"];
  }
  if (path.startsWith("/admin/escalations/")) {
    return ["/admin/escalations", "/admin/overview", "/status/escalations/mine"];
  }
  if (path.startsWith("/admin/integrations/")) {
    return ["/status/integrations", "/admin/overview"];
  }
  if (path.startsWith("/admin/users")) {
    return ["/admin/users", "/admin/quotas"];
  }

  return [];
}

async function rawRequest<T>(
  path: string,
  init?: RequestInit,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
): Promise<T> {
  const callerSignal = init?.signal;
  if (callerSignal?.aborted) {
    throw new RequestAbortedError();
  }

  const controller = new AbortController();
  let abortedByCaller = false;

  const onCallerAbort = () => {
    abortedByCaller = true;
    controller.abort();
  };

  if (callerSignal) {
    callerSignal.addEventListener("abort", onCallerAbort, { once: true });
  }

  const timer = globalThis.setTimeout(() => controller.abort(), timeoutMs);

  let response: Response;
  try {
    response = await fetch(`${API_PREFIX}${path}`, {
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      ...init,
      // Composed signal carries both the internal timeout and any caller AbortSignal.
      signal: controller.signal,
    });
  } catch {
    if (abortedByCaller || callerSignal?.aborted) {
      throw new RequestAbortedError();
    }
    emitApiTransport({ type: "offline" });
    throw new NetworkError();
  } finally {
    globalThis.clearTimeout(timer);
    if (callerSignal) {
      callerSignal.removeEventListener("abort", onCallerAbort);
    }
  }

  if (!response.ok) {
    if (response.status === 401) {
      clearApiCache();
      emitApiTransport({ type: "unauthorized", status: 401, path });
    }
    let detail: unknown = response.statusText;
    let errorCode: string | undefined;
    try {
      const body = await response.json();
      // The service worker answers a failed /api call with this shape rather
      // than letting fetch reject, so unwrap it back into a NetworkError.
      if (response.status === 503 && body?.error === "offline") {
        emitApiTransport({ type: "offline" });
        throw new NetworkError();
      }
      errorCode = extractErrorCode(body);
      detail = body.detail ?? body;
    } catch (error) {
      if (error instanceof NetworkError) throw error;
      /* non-JSON error body */
    }
    throw new ApiError(response.status, detail, errorCode);
  }

  emitApiTransport({ type: "online" });
  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}

function attachCallerToInFlight<T>(
  path: string,
  entry: InFlightEntry<T>,
  callerSignal?: AbortSignal,
): Promise<T> {
  entry.activeCallers += 1;
  if (!callerSignal) {
    return entry.promise;
  }

  return new Promise<T>((resolve, reject) => {
    let settled = false;

    const onAbort = () => {
      if (settled) return;
      settled = true;
      entry.activeCallers -= 1;
      if (entry.activeCallers <= 0) {
        if (inFlight.get(path) === entry) {
          inFlight.delete(path);
        }
        entry.controller.abort();
      }
      reject(new RequestAbortedError());
    };

    if (callerSignal.aborted) {
      onAbort();
      return;
    }

    callerSignal.addEventListener("abort", onAbort, { once: true });

    entry.promise.then(
      (data) => {
        callerSignal.removeEventListener("abort", onAbort);
        if (!settled) {
          settled = true;
          resolve(data);
        }
      },
      (err) => {
        callerSignal.removeEventListener("abort", onAbort);
        if (!settled) {
          settled = true;
          reject(err);
        }
      },
    );
  });
}

function fetchAndCacheGet<T>(
  path: string,
  init: RequestInit | undefined,
  timeoutMs: number,
  policy: CachePolicy | null,
  callerSignal?: AbortSignal,
): Promise<T> {
  const startedEpoch = cacheEpoch;
  const controller = new AbortController();
  const entry: InFlightEntry<T> = {
    promise: null as unknown as Promise<T>,
    controller,
    activeCallers: 0,
  };

  const fetchInit: RequestInit = {
    ...init,
    signal: controller.signal,
  };

  entry.promise = rawRequest<T>(path, fetchInit, timeoutMs)
    .then((data) => {
      if (policy && startedEpoch === cacheEpoch && inFlight.get(path) === entry) {
        writeCacheEntry(path, data, policy);
      }
      return data;
    })
    .finally(() => {
      if (inFlight.get(path) === entry) {
        inFlight.delete(path);
      }
    });

  inFlight.set(path, entry);
  return attachCallerToInFlight(path, entry, callerSignal);
}

export async function request<T>(
  path: string,
  init?: RequestInit,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
  options?: GetRequestOptions,
): Promise<T> {
  const method = (init?.method ?? "GET").toUpperCase();
  const callerSignal = options?.signal ?? init?.signal ?? undefined;

  if (callerSignal?.aborted) {
    throw new RequestAbortedError();
  }

  if (method === "GET") {
    const force = Boolean(options?.force);
    const policy = getCachePolicy(path);

    if (!force && policy) {
      const entry = responseCache.get(path);
      if (entry) {
        const age = Date.now() - entry.fetchedAt;
        if (age < entry.ttlMs) {
          // Fresh hit: refresh LRU recency and return immediately with zero network call.
          responseCache.delete(path);
          responseCache.set(path, entry);
          return entry.data as T;
        }
        if (age < entry.staleMs) {
          // Stale hit: return cached data immediately and revalidate in background.
          responseCache.delete(path);
          responseCache.set(path, entry);
          if (!inFlight.has(path)) {
            void fetchAndCacheGet<T>(path, init, timeoutMs, policy).catch(() => undefined);
          }
          return entry.data as T;
        }
        responseCache.delete(path);
      }
    }

    if (!force) {
      const existing = inFlight.get(path);
      if (existing) {
        return attachCallerToInFlight(path, existing as InFlightEntry<T>, callerSignal);
      }
    }

    return fetchAndCacheGet<T>(path, init, timeoutMs, policy, callerSignal);
  }

  const effectiveInit = callerSignal ? { ...init, signal: callerSignal } : init;
  const result = await rawRequest<T>(path, effectiveInit, timeoutMs);
  const targets = invalidationTargetsForMutation(path, method);
  if (targets === "clear_all") {
    clearApiCache();
  } else if (targets.length > 0) {
    invalidateApiCache(targets);
  }
  return result;
}
