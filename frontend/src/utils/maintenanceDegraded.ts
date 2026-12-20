export const COMPOSITE_DEGRADED_GROUPS: Record<string, readonly string[]> = {
  downloads: ["qbittorrent", "radarr", "sonarr"],
  arr_health: ["radarr", "sonarr"],
};

/**
 * Returns true when `key` is a composite degraded group ("downloads" or "arr_health")
 * and every configured member of that group is currently in maintenance mode.
 * Unconfigured services do not count as active members.
 */
export function isCompositeDegradedKeyInMaintenance(
  key: string,
  services?: Record<string, { configured: boolean; maintenance?: boolean }>,
): boolean {
  if (!services) return false;
  const group = COMPOSITE_DEGRADED_GROUPS[key];
  if (!group) return false;
  const configuredMembers = group
    .map((svc) => services[svc])
    .filter(
      (info): info is { configured: boolean; maintenance?: boolean } =>
        Boolean(info?.configured),
    );
  return (
    configuredMembers.length > 0 &&
    configuredMembers.every((info) => Boolean(info.maintenance))
  );
}
