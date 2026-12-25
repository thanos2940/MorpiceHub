import { api } from "./api";
import { prefetchAppConfig } from "./appConfig";
import { hasSignedInHint } from "./auth";
import type { LazyTab, Tab as AdminTab } from "./pages/admin/types";

export type RouteChunkKey =
  | "chat"
  | "login"
  | "requests"
  | "subtitles"
  | "account"
  | "admin"
  | "guides";

export type { AdminTab, LazyTab };

export const VALID_ADMIN_TABS: readonly AdminTab[] = [
  "escalations",
  "approvals",
  "downloads",
  "streams",
  "quotas",
  "users",
  "mutations",
  "requests",
  "integrations",
];

const VALID_ADMIN_TAB_SET = new Set<string>(VALID_ADMIN_TABS);

export const ROUTE_PREFETCHERS: Record<RouteChunkKey, () => Promise<unknown>> = {
  chat: () => import("./pages/Chat"),
  login: () => import("./pages/Login"),
  requests: () => import("./pages/Requests"),
  subtitles: () => import("./pages/Subtitles"),
  account: () => import("./pages/Account"),
  admin: () => import("./pages/Admin"),
  guides: () => import("./pages/Guides"),
};

export const ADMIN_TAB_CHUNK_PREFETCHERS: Record<LazyTab, () => Promise<unknown>> = {
  approvals: () => import("./pages/admin/ApprovalsTab"),
  downloads: () => import("./pages/admin/DownloadsTab"),
  streams: () => import("./pages/admin/StreamsTab"),
  quotas: () => import("./pages/admin/QuotasTab"),
  users: () => import("./pages/admin/UsersTab"),
  mutations: () => import("./pages/admin/MutationsTab"),
  requests: () => import("./pages/admin/RequestsTab"),
  integrations: () => import("./pages/admin/IntegrationsTab"),
};

const PUBLIC_ROUTE_CHUNK_KEYS = new Set<RouteChunkKey>(["login", "guides"]);
const DESKTOP_MEDIA_QUERY = "(min-width: 1024px)";

/** Hover delay before firing speculative pointer-enter prefetches (ms). */
export const HOVER_PREFETCH_DEBOUNCE_MS = 80;

/** Per-route speculative data prefetch cooldown aligned with `LIVE` cache TTL in `api.ts`. */
export const PREFETCH_COOLDOWN_MS = 4_000;

interface NetworkInformationLike {
  saveData?: boolean;
}

export function isNavigatorOnline(): boolean {
  return typeof navigator === "undefined" || navigator.onLine !== false;
}

export function isSaveDataEnabled(): boolean {
  if (typeof navigator === "undefined") return false;
  const conn = (navigator as Navigator & { connection?: NetworkInformationLike }).connection;
  return Boolean(conn?.saveData);
}

function isDesktopViewport(): boolean {
  return typeof window !== "undefined" && Boolean(window.matchMedia?.(DESKTOP_MEDIA_QUERY).matches);
}

export function normalizePathname(pathname: string): string {
  const withoutHash = pathname.split("#")[0] ?? "";
  const withoutQuery = withoutHash.split("?")[0] ?? "";
  if (withoutQuery.length > 1 && withoutQuery.endsWith("/")) {
    return withoutQuery.slice(0, -1);
  }
  return withoutQuery || "/";
}

export function splitPathAndSearch(
  target: string,
  explicitSearch?: string,
): { pathname: string; search: string } {
  const withoutHash = target.split("#")[0] ?? "";
  const queryIndex = withoutHash.indexOf("?");
  if (queryIndex === -1) {
    return {
      pathname: normalizePathname(withoutHash),
      search: explicitSearch ?? "",
    };
  }
  const inlineSearch = withoutHash.slice(queryIndex);
  return {
    pathname: normalizePathname(withoutHash.slice(0, queryIndex)),
    search: explicitSearch && explicitSearch.length > 0 ? explicitSearch : inlineSearch,
  };
}

/**
 * Resolve the route chunk key for a router-relative pathname so we can
 * prefetch the target lazy module in parallel with GET /api/auth/me or on intent.
 */
export function resolveRouteChunkKey(pathname: string): RouteChunkKey | null {
  const normalized = normalizePathname(pathname);

  if (normalized === "/") return "chat";
  if (normalized === "/login") return "login";
  if (normalized === "/requests") return "requests";
  if (normalized === "/subtitles") return "subtitles";
  if (normalized === "/account") return "account";
  if (normalized === "/status") return "admin";
  if (normalized === "/admin") return "admin";
  if (normalized === "/guides" || normalized.startsWith("/guides/")) return "guides";
  return null;
}

/**
 * Resolve the active admin tab for `/admin` (from `?tab=`, defaulting to
 * `"escalations"` when absent or invalid) and `/status` (mapped to `"streams"`).
 */
export function resolveAdminTab(pathname: string, search = ""): AdminTab | null {
  const parsed = splitPathAndSearch(pathname, search);
  if (parsed.pathname === "/status") return "streams";
  if (parsed.pathname !== "/admin") return null;

  const raw = new URLSearchParams(parsed.search).get("tab");
  if (raw && VALID_ADMIN_TAB_SET.has(raw)) {
    return raw as AdminTab;
  }
  return "escalations";
}

export function isSameRouteTarget(
  target: string,
  currentPathname: string,
  currentSearch = "",
): boolean {
  const next = splitPathAndSearch(target);
  const current = splitPathAndSearch(currentPathname, currentSearch);
  if (next.pathname !== current.pathname) return false;
  if (!next.search) return true;
  return next.search === current.search;
}

export function prefetchRouteChunk(
  pathname: string,
  prefetchers: Partial<Record<RouteChunkKey, () => Promise<unknown>>> = ROUTE_PREFETCHERS,
  signedInHint: boolean = hasSignedInHint(),
): Promise<unknown> | null {
  const key = resolveRouteChunkKey(pathname);
  if (!key) return null;

  let targetKey: RouteChunkKey | null = key;
  if (!PUBLIC_ROUTE_CHUNK_KEYS.has(key) && !signedInHint) {
    // Signed-out visits to "/" land on Login once /api/auth/me returns 401;
    // skip Chat and other authenticated chunks to avoid bandwidth contention.
    targetKey = key === "chat" ? "login" : null;
  }
  if (!targetKey) return null;

  const loader = prefetchers[targetKey];
  if (!loader) return null;
  // Swallow network/offline rejections during speculative prefetch; React.lazy
  // and ErrorBoundary will handle real load failures once auth settles.
  return loader().catch(() => undefined);
}

export function prefetchAdminTabChunk(
  tab: AdminTab,
  tabChunkPrefetchers: Partial<Record<LazyTab, () => Promise<unknown>>> = ADMIN_TAB_CHUNK_PREFETCHERS,
): Promise<unknown> | null {
  if (tab === "escalations") return null;
  const loader = tabChunkPrefetchers[tab];
  if (!loader) return null;
  return loader().catch(() => undefined);
}

function enqueueAdminTabDataTasks(tasks: Promise<unknown>[], tab: AdminTab): void {
  if (tab === "streams") {
    tasks.push(
      api.adminOverview().catch(() => undefined),
      api.adminSessions().catch(() => undefined),
    );
    return;
  }
  tasks.push(api.adminSummary().catch(() => undefined));
  if (tab === "escalations") {
    tasks.push(api.escalations().catch(() => undefined));
  } else if (tab === "approvals") {
    tasks.push(api.adminApprovals().catch(() => undefined));
  } else if (tab === "downloads") {
    tasks.push(api.adminDownloads().catch(() => undefined));
  } else if (tab === "quotas") {
    tasks.push(api.adminQuotas().catch(() => undefined));
  } else if (tab === "mutations") {
    tasks.push(api.adminSharedMutations().catch(() => undefined));
  } else if (tab === "requests") {
    tasks.push(api.requestAudit().catch(() => undefined));
  } else if (tab === "users") {
    tasks.push(
      api.adminUsers().catch(() => undefined),
      api.plexLibraries().catch(() => undefined),
    );
  } else if (tab === "integrations") {
    tasks.push(api.integrations().catch(() => undefined));
  }
}

function enqueueRouteDataTasks(
  tasks: Promise<unknown>[],
  key: RouteChunkKey,
  adminTab: AdminTab | null,
  desktop: boolean,
): void {
  if (key === "chat") {
    tasks.push(
      api.myStatus().catch(() => undefined),
      api.downloads().catch(() => undefined),
    );
    // Only the desktop sidebar shows History straight away. Phones load it
    // when the drawer opens, and the landing alerts wait for idle time.
    if (desktop) {
      tasks.push(api.conversations().catch(() => undefined));
    }
  } else if (key === "requests") {
    tasks.push(
      api.myRequests().catch(() => undefined),
      api.mySubtitles({ readOnly: true }).catch(() => undefined),
      api.leavingSoon().catch(() => undefined),
    );
  } else if (key === "subtitles") {
    tasks.push(
      api.mySubtitles().catch(() => undefined),
      api.recentSubtitles().catch(() => undefined),
    );
  } else if (key === "admin") {
    enqueueAdminTabDataTasks(tasks, adminTab ?? "escalations");
  }
}

export interface BootDataPrefetchOptions {
  signedInHint?: boolean;
  online?: boolean;
  saveData?: boolean;
  isDesktop?: boolean;
  tabChunkPrefetchers?: Partial<Record<LazyTab, () => Promise<unknown>>>;
}

/**
 * Prefetch public app config and signed-in-hinted shell + active route GETs
 * (plus any active lazy admin tab chunk) in parallel with GET /api/auth/me so
 * mounted screens read warm cache entries or join in-flight promises instead
 * of waiting for a second round trip.
 */
export function prefetchBootData(
  pathname: string,
  searchOrOptions?: string | BootDataPrefetchOptions,
  maybeOptions?: BootDataPrefetchOptions,
): Promise<unknown> | null {
  const search = typeof searchOrOptions === "string" ? searchOrOptions : "";
  const options: BootDataPrefetchOptions =
    typeof searchOrOptions === "string" ? (maybeOptions ?? {}) : (searchOrOptions ?? {});

  const online = options.online ?? isNavigatorOnline();
  const saveData = options.saveData ?? isSaveDataEnabled();
  if (!online || saveData) return null;

  const signedInHint = options.signedInHint ?? hasSignedInHint();
  const tasks: Promise<unknown>[] = [prefetchAppConfig()];

  if (signedInHint) {
    const parsed = splitPathAndSearch(pathname, search);
    const key = resolveRouteChunkKey(parsed.pathname);
    if (key && key !== "login") {
      if (key !== "subtitles") {
        tasks.push(api.unseenSubtitles().catch(() => undefined));
      }
      const adminTab = key === "admin" ? resolveAdminTab(parsed.pathname, parsed.search) : null;
      const desktop = options.isDesktop ?? isDesktopViewport();
      enqueueRouteDataTasks(tasks, key, adminTab, desktop);
      if (adminTab) {
        const tabChunkTask = prefetchAdminTabChunk(adminTab, options.tabChunkPrefetchers);
        if (tabChunkTask) tasks.push(tabChunkTask);
      }
    }
  }

  return Promise.all(tasks).then(() => undefined);
}

export interface RouteIntentPrefetchOptions {
  /** Whether the signed-in user has `role === "admin"`. Defaults to `false`. */
  isAdmin?: boolean;
  signedInHint?: boolean;
  online?: boolean;
  saveData?: boolean;
  isDesktop?: boolean;
  currentPathname?: string;
  currentSearch?: string;
  cooldownMs?: number;
  now?: () => number;
  chunkPrefetchers?: Partial<Record<RouteChunkKey, () => Promise<unknown>>>;
  tabChunkPrefetchers?: Partial<Record<LazyTab, () => Promise<unknown>>>;
}

const lastIntentDataPrefetchAt = new Map<string, number>();

export function resetPrefetchCooldowns(): void {
  lastIntentDataPrefetchAt.clear();
}

function getCooldownKey(key: RouteChunkKey, adminTab: AdminTab | null): string {
  if (key === "admin") {
    return `admin:${adminTab ?? "escalations"}`;
  }
  return key;
}

/**
 * Unified navigation-intent prefetcher for desktop sidebar hover/focus,
 * mobile tab bar touch/focus, and mobile tab swipes.
 * Warms both the target route chunk (plus any lazy admin tab chunk) and
 * primary SWR-cached GET endpoints while enforcing offline, saveData, role,
 * active-route, and per-route cooldown guardrails.
 */
export function prefetchRouteIntent(
  target: string,
  options: RouteIntentPrefetchOptions = {},
): Promise<unknown> | null {
  if (
    options.currentPathname !== undefined &&
    isSameRouteTarget(target, options.currentPathname, options.currentSearch ?? "")
  ) {
    return null;
  }

  const parsed = splitPathAndSearch(target);
  const key = resolveRouteChunkKey(parsed.pathname);
  if (!key) return null;

  const isAdmin = options.isAdmin === true;
  if (key === "admin" && !isAdmin) {
    return null;
  }

  const online = options.online ?? isNavigatorOnline();
  const saveData = options.saveData ?? isSaveDataEnabled();
  if (!online || saveData) {
    return null;
  }

  const signedInHint = options.signedInHint ?? hasSignedInHint();
  const isPublic = PUBLIC_ROUTE_CHUNK_KEYS.has(key);
  if (!isPublic && !signedInHint) {
    return null;
  }

  const tasks: Promise<unknown>[] = [];
  const chunkTask = prefetchRouteChunk(
    parsed.pathname,
    options.chunkPrefetchers ?? ROUTE_PREFETCHERS,
    signedInHint,
  );
  if (chunkTask) tasks.push(chunkTask);

  const adminTab = key === "admin" ? resolveAdminTab(parsed.pathname, parsed.search) : null;
  if (adminTab) {
    const tabChunkTask = prefetchAdminTabChunk(adminTab, options.tabChunkPrefetchers);
    if (tabChunkTask) tasks.push(tabChunkTask);
  }

  const cooldownMs = options.cooldownMs ?? PREFETCH_COOLDOWN_MS;
  const now = (options.now ?? Date.now)();
  const cooldownKey = getCooldownKey(key, adminTab);
  const lastAt = lastIntentDataPrefetchAt.get(cooldownKey);
  if (lastAt === undefined || now - lastAt >= cooldownMs) {
    lastIntentDataPrefetchAt.set(cooldownKey, now);
    const desktop = options.isDesktop ?? isDesktopViewport();
    enqueueRouteDataTasks(tasks, key, adminTab, desktop);
  }

  if (tasks.length === 0) return null;
  return Promise.all(tasks).then(() => undefined);
}

export interface HoverPrefetchController {
  schedule: (target: string, trigger: (target: string) => void) => void;
  cancel: (target?: string) => void;
}

/**
 * Debounces desktop pointer-enter prefetches so rapid pointer sweeps across
 * navigation links fire zero speculative requests until the pointer pauses.
 */
export function createHoverPrefetchController(
  delayMs: number = HOVER_PREFETCH_DEBOUNCE_MS,
): HoverPrefetchController {
  let timerId: ReturnType<typeof setTimeout> | null = null;
  let pendingTarget: string | null = null;

  const cancel = (target?: string) => {
    if (target !== undefined && pendingTarget !== target) return;
    if (timerId !== null) {
      clearTimeout(timerId);
      timerId = null;
    }
    pendingTarget = null;
  };

  const schedule = (target: string, trigger: (target: string) => void) => {
    cancel();
    pendingTarget = target;
    timerId = setTimeout(() => {
      timerId = null;
      const next = pendingTarget;
      pendingTarget = null;
      if (next !== null) {
        trigger(next);
      }
    }, delayMs);
  };

  return { schedule, cancel };
}
