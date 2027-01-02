import { useTranslation } from "react-i18next";

import type { ChatWidget } from "../../api";
import { isGreekSubtitleTrack } from "../../utils/media";
import { localizeTrackLabel } from "../../utils/statusMappers";
import { localizeSubtitleSummaryNote } from "../../utils/widgetI18n";
import { ChatActionButton } from "../ChatBusyContext";
import {
  ExternalLinkIcon,
  PlayIcon,
  SlidersIcon,
  SubtitlesIcon,
} from "../Icons";
import { Poster } from "../Poster";

type SubtitlesStatusData = Extract<ChatWidget, { kind: "subtitles_status" }>;
type MediaTracksData = Extract<ChatWidget, { kind: "media_tracks" }>;

export type MediaDetailWidgetData = SubtitlesStatusData | MediaTracksData;

export function SubtitlesStatusWidget({
  widget,
  onActionPrompt,
  disabled,
}: {
  widget: SubtitlesStatusData;
  onActionPrompt?: (prompt: string) => void;
  disabled: boolean;
}) {
  const { t, i18n } = useTranslation();
  const lang = (i18n.language === "el" ? "el" : "en") as "el" | "en";
  const summaryNote = localizeSubtitleSummaryNote(
    widget.summary_note_code,
    widget.summary_note_params,
    widget.summary_note,
    t,
    lang,
  );

  return (
    <section className="rounded-card bg-surface p-4 animate-fade-up">
      <div className="flex gap-3.5">
        <Poster src={widget.poster} alt={widget.title} iconClassName="h-5 w-5" />

        <div className="min-w-0 flex-1">
          <h2 className="line-clamp-2 break-words text-body font-semibold text-label" title={widget.title}>
            {widget.title}
          </h2>
          <p className="mt-0.5 text-subhead text-label-2">
            {[
              widget.year,
              widget.media_type === "movie" ? t("chat.widgets.movie") : t("chat.widgets.show"),
            ]
              .filter(Boolean)
              .join(" · ")}
          </p>

          <div className="mt-2 flex flex-wrap gap-1.5">
            {widget.available_count > 0 && (
              <span className="tag tag-green">
                {t("chat.widgets.subAvailable", { count: widget.available_count })}
              </span>
            )}
            {widget.requestable_count > 0 && (
              <span className="tag tag-amber">
                {t("chat.widgets.subMissing", { count: widget.requestable_count })}
              </span>
            )}
            {widget.in_progress_count > 0 && (
              <span className="tag tag-orange">
                {t("chat.widgets.subInProgress", { count: widget.in_progress_count })}
              </span>
            )}
            {widget.unavailable_count > 0 && (
              <span className="tag tag-gray">
                {t("chat.widgets.subUnavailable", { count: widget.unavailable_count })}
              </span>
            )}
          </div>
        </div>
      </div>

      {widget.seasons && widget.seasons.length > 0 && (
        <ul className="mt-3 flex flex-wrap gap-1.5">
          {widget.seasons.map((s) => {
            const have = s.with_greek ?? 0;
            const total = s.downloaded ?? 0;
            const complete = total > 0 && have >= total;
            return (
              <li key={s.season}>
                <span className={`tag ${complete ? "tag-green" : "tag-gray"} tabular-nums`}>
                  {t("chat.widgets.seasonSummary", { season: s.season, have, total })}
                </span>
              </li>
            );
          })}
        </ul>
      )}

      {summaryNote && (
        <p className="mt-2.5 text-footnote text-label-2">{summaryNote}</p>
      )}

      {widget.requestable_count > 0 && onActionPrompt && (
        <div className="mt-3 border-t border-sep pt-3">
          <ChatActionButton
            type="button"
            disabled={disabled}
            onClick={() =>
              onActionPrompt(t("chat.widgets.makeGreekSubtitlesPrompt", { title: widget.title }))
            }
            aria-label={`${t("chat.widgets.makeGreekSubtitles")} — ${widget.title}`}
            className="btn btn-sm btn-filled gap-1.5"
          >
            <SubtitlesIcon className="h-4 w-4 shrink-0" />
            <span>{t("chat.widgets.makeGreekSubtitles")}</span>
          </ChatActionButton>
        </div>
      )}
    </section>
  );
}

function formatAudioChannels(channels: number | null | undefined): string | null {
  if (!channels || channels <= 0) return null;
  if (channels === 8) return "7.1";
  if (channels === 6) return "5.1";
  if (channels === 2) return "2.0";
  if (channels === 1) return "1.0";
  return `${channels}ch`;
}

export function MediaTracksWidget({
  widget,
  onActionPrompt,
  disabled,
}: {
  widget: MediaTracksData;
  onActionPrompt?: (prompt: string) => void;
  disabled: boolean;
}) {
  const { t } = useTranslation();
  const audioTracks = widget.audio ?? [];
  const subtitleTracks = widget.subtitles ?? [];
  const video = widget.video;
  const seasonEpisode =
    widget.season != null && widget.episode != null
      ? `S${String(widget.season).padStart(2, "0")}E${String(widget.episode).padStart(2, "0")}`
      : widget.season != null
        ? t("subtitles.season", { season: widget.season })
        : null;

  const hasGreekSub = subtitleTracks.some((sub) => isGreekSubtitleTrack(sub));

  const bitrateMbps =
    video?.bitrate && video.bitrate > 0 ? `${(video.bitrate / 1000).toFixed(1)} Mbps` : null;

  return (
    <section className="rounded-card bg-surface p-4 animate-fade-up">
      <div className="flex items-start gap-3">
        {widget.poster ? (
          <Poster
            src={widget.poster}
            alt={widget.title}
            className="h-16 w-11 rounded-lg"
            iconClassName="h-5 w-5"
          />
        ) : (
          <span className="icon-tile tile-blue h-10 w-10 rounded-[11px]">
            <SlidersIcon className="h-[18px] w-[18px]" />
          </span>
        )}
        <div className="min-w-0 flex-1">
          <h2 className="line-clamp-2 break-words text-body font-semibold text-label" title={widget.title}>
            {widget.title}
          </h2>
          <p className="mt-0.5 text-subhead text-label-2">
            {[
              widget.year,
              widget.media_type === "movie"
                ? t("chat.widgets.movie")
                : widget.media_type
                  ? t("chat.widgets.show")
                  : null,
              seasonEpisode,
            ]
              .filter(Boolean)
              .join(" · ") || t("chat.widgets.mediaTracksTitle", { defaultValue: "Media tracks" })}
          </p>
          {video && (
            <div className="mt-2 flex flex-wrap gap-1.5">
              {video.resolution && (
                <span className="tag tag-blue font-mono">{video.resolution}</span>
              )}
              {video.codec && (
                <span className="tag tag-gray font-mono">{video.codec.toUpperCase()}</span>
              )}
              {video.dovi && <span className="tag tag-orange">Dolby Vision</span>}
              {video.hdr && !video.dovi && <span className="tag tag-amber">HDR</span>}
              {bitrateMbps && <span className="tag tag-gray tabular-nums">{bitrateMbps}</span>}
            </div>
          )}
        </div>
      </div>

      <div className="mt-3.5 space-y-3 rounded-[14px] bg-surface-2 p-3">
        <div>
          <p className="text-footnote font-semibold text-label-2">
            {t("chat.widgets.audioTracks", { defaultValue: "Audio" })}
          </p>
          {audioTracks.length > 0 ? (
            <ul className="mt-1.5 flex flex-wrap gap-1.5">
              {audioTracks.map((track, idx) => {
                const ch = formatAudioChannels(track.channels);
                const meta = [track.codec?.toUpperCase(), ch].filter(Boolean).join(" ");
                return (
                  <li key={`${track.language ?? "aud"}-${idx}`}>
                    <span className={`tag ${track.selected ? "tag-green" : "tag-gray"}`}>
                      <span>{localizeTrackLabel(track, "audio", t)}</span>
                      {meta && <span className="font-mono">{meta}</span>}
                      {track.selected && (
                        <span>
                          · {t("chat.widgets.selectedTrack", { defaultValue: "Active" })}
                        </span>
                      )}
                    </span>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="mt-1 text-footnote text-label-3">
              {t("chat.widgets.noAudioTracks", { defaultValue: "No audio tracks reported." })}
            </p>
          )}
        </div>

        <div className="border-t border-sep pt-2.5">
          <p className="text-footnote font-semibold text-label-2">
            {t("chat.widgets.subtitleTracks", { defaultValue: "Subtitles" })}
          </p>
          {subtitleTracks.length > 0 ? (
            <ul className="mt-1.5 flex flex-wrap gap-1.5">
              {subtitleTracks.map((track, idx) => {
                const details = [
                  track.codec?.toUpperCase(),
                  track.external
                    ? t("chat.widgets.externalTrack", { defaultValue: "External" })
                    : t("chat.widgets.embeddedTrack", { defaultValue: "Built-in" }),
                  track.forced ? t("chat.widgets.forcedTrack", { defaultValue: "Forced" }) : null,
                ]
                  .filter(Boolean)
                  .join(" · ");
                return (
                  <li key={`${track.language ?? "sub"}-${idx}`}>
                    <span className={`tag ${track.selected ? "tag-green" : "tag-gray"}`}>
                      <span>{localizeTrackLabel(track, "subtitle", t)}</span>
                      {details && <span>({details})</span>}
                    </span>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="mt-1 text-footnote text-label-3">
              {t("chat.widgets.noSubtitleTracks", { defaultValue: "No subtitle tracks found." })}
            </p>
          )}
        </div>
      </div>

      {(widget.plex_url || (!hasGreekSub && onActionPrompt)) && (
        <div className="mt-3 flex flex-wrap gap-x-2 gap-y-3 border-t border-sep pt-3">
          {widget.plex_url && (
            <a
              href={widget.plex_url}
              target="_blank"
              rel="noopener noreferrer"
              aria-label={`${t("chat.widgets.watchOnPlex")} — ${widget.title}`}
              className="btn btn-sm btn-filled gap-1.5"
            >
              <PlayIcon className="h-3.5 w-3.5 fill-current" />
              <span>{t("chat.widgets.watchOnPlex")}</span>
              <ExternalLinkIcon className="h-3.5 w-3.5 opacity-80" />
            </a>
          )}
          {!hasGreekSub && onActionPrompt && (
            <ChatActionButton
              type="button"
              disabled={disabled}
              onClick={() =>
                onActionPrompt(t("chat.widgets.checkSubtitlesPrompt", { title: widget.title }))
              }
              aria-label={`${t("chat.widgets.checkSubtitles")} — ${widget.title}`}
              className="btn btn-sm btn-tinted gap-1.5"
            >
              <SubtitlesIcon className="h-4 w-4 shrink-0" />
              <span>{t("chat.widgets.checkSubtitles")}</span>
            </ChatActionButton>
          )}
        </div>
      )}
    </section>
  );
}

export default function ChatMediaDetailWidget({
  widget,
  onActionPrompt,
  disabled,
}: {
  widget: MediaDetailWidgetData;
  onActionPrompt?: (prompt: string) => void;
  disabled: boolean;
}) {
  if (widget.kind === "subtitles_status") {
    return (
      <SubtitlesStatusWidget
        widget={widget}
        onActionPrompt={onActionPrompt}
        disabled={disabled}
      />
    );
  }
  return (
    <MediaTracksWidget
      widget={widget}
      onActionPrompt={onActionPrompt}
      disabled={disabled}
    />
  );
}
