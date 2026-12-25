import { useTranslation } from "react-i18next";

import type { SubtitleEpisode } from "../../api";

export const DONE_TONE = "tag-green";
export const WORKING_TONE = "tag-orange";
export const WAITING_TONE = "tag-amber";
export const BAD_TONE = "tag-red";
export const QUIET_TONE = "tag-gray";

export const TONE: Record<string, string> = {
  available: DONE_TONE,
  completed: DONE_TONE,
  complete: DONE_TONE,
  requestable: WAITING_TONE,
  in_progress: WORKING_TONE,
  queued: WORKING_TONE,
  extracting: WORKING_TONE,
  translating: WORKING_TONE,
  paused: WAITING_TONE,
  partial: WAITING_TONE,
  unavailable: BAD_TONE,
  failed: BAD_TONE,
  errored: BAD_TONE,
  cancelled: QUIET_TONE,
  not_downloaded: QUIET_TONE,
};

export function episodeLabel(e: { season: number | null; episode: number | null }): string | null {
  if (e.season == null || e.episode == null) return null;
  return `S${String(e.season).padStart(2, "0")}E${String(e.episode).padStart(2, "0")}`;
}

/** An episode that has Greek now and could be translated again. */
export function redoable(e: SubtitleEpisode): boolean {
  return e.state === "available" && e.retranslatable !== false;
}

export function StateBadge({ state, group = "state" }: { state: string; group?: "state" | "status" }) {
  const { t } = useTranslation();
  const isLive = state === "translating" || state === "extracting" || state === "in_progress";
  return (
    <span className={`tag ${TONE[state] ?? QUIET_TONE}`}>
      {isLive && (
        <span
          aria-hidden="true"
          className="dot-live h-1.5 w-1.5 rounded-full bg-current"
        />
      )}
      {t(`subtitles.${group}.${state}`, { defaultValue: state })}
    </span>
  );
}
