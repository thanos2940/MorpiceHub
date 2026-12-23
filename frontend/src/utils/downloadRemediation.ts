import type { DownloadItem, DownloadRemediatePayload } from "../api";
import { getCleanMediaTitle } from "./media";

export type DownloadRemediationAction = "blocklist_and_research" | "resume_torrent";

export function getDownloadItemKey(item: Pick<DownloadItem, "hash" | "name">): string {
  return item.hash || item.name;
}

export function getDownloadActionKey(
  item: Pick<DownloadItem, "hash" | "name">,
  action: DownloadRemediationAction,
): string {
  return `${getDownloadItemKey(item)}:${action}`;
}

export function canBlocklistDownload(
  item: Pick<DownloadItem, "queue_id" | "media_type">,
): boolean {
  return item.queue_id != null || item.media_type === "movie" || item.media_type === "show";
}

export function canResumeDownload(
  item: Pick<DownloadItem, "hash" | "state" | "stuck">,
): boolean {
  return (
    Boolean(item.hash) &&
    (item.state === "paused" || item.state === "stalled" || Boolean(item.stuck))
  );
}

export function buildDownloadRemediatePayload(
  item: DownloadItem,
  action: DownloadRemediationAction,
  cleanTitle: string = getCleanMediaTitle(item),
): DownloadRemediatePayload {
  return {
    action,
    queue_id: item.queue_id ?? null,
    queue_ids: item.queue_ids ?? null,
    item_id: item.item_id ?? null,
    episode_ids: item.episode_ids ?? null,
    torrent_hash: item.hash || null,
    media_type: item.media_type ?? null,
    title: cleanTitle,
  };
}
