import { api } from "./api";
import type { LazyTab, Tab as AdminTab } from "./pages/admin/types";
import { splitPathAndSearch } from "./prefetch";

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

export function prefetchAdminTabChunk(
  tab: AdminTab,
  tabChunkPrefetchers: Partial<Record<LazyTab, () => Promise<unknown>>> = ADMIN_TAB_CHUNK_PREFETCHERS,
): Promise<unknown> | null {
  if (tab === "escalations") return null;
  const loader = tabChunkPrefetchers[tab];
  if (!loader) return null;
  return loader().catch(() => undefined);
}

export function enqueueAdminTabDataTasks(tasks: Promise<unknown>[], tab: AdminTab): void {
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
