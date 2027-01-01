import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useModalDialog } from "../hooks/useModalDialog";
import { RemoteIcon, SearchIcon, XIcon } from "./Icons";
import { PlexMockup } from "./PlexMockups";
import type { DeviceType, PlexSceneId, SchematicType } from "../data/guidesTypes";

export type { DeviceType, PlexSceneId, SchematicType };

const LEGACY_SCENE_FALLBACK: Record<SchematicType, PlexSceneId> = {
  "tv-quality": "tv-quality-3",
  "tv-subtitles": "tv-subtitles-2",
  "tv-pin": "tv-pin-2",
  "mobile-quality": "mobile-quality-2",
  "mobile-subtitles": "mobile-subtitles-2",
  "mobile-pin": "mobile-pin-2",
  "web-quality": "web-quality-2",
  "web-subtitles": "web-subtitles-1",
  "web-pin": "web-pin-1",
  watchlist: "watchlist-2",
  "account-invite": "invite-1",
};

interface DeviceFrameProps {
  deviceType: DeviceType;
  scene?: PlexSceneId;
  schematicType?: SchematicType;
  screenshotSrc?: string;
  screenshotWidth?: number;
  screenshotHeight?: number;
  altText?: string;
  highlightLabel?: string;
  remoteTip?: string;
  lang?: "el" | "en";
  className?: string;
}

export default function DeviceFrame({
  deviceType,
  scene,
  schematicType = "tv-quality",
  screenshotSrc,
  screenshotWidth,
  screenshotHeight,
  altText,
  highlightLabel,
  remoteTip,
  lang = "el",
  className = "",
}: DeviceFrameProps) {
  const [imageFailed, setImageFailed] = useState(false);
  const [zoomed, setZoomed] = useState(false);
  const lightboxPanelRef = useRef<HTMLDivElement>(null);
  const lightboxTitleId = useId();

  const resolvedScene: PlexSceneId = scene ?? LEGACY_SCENE_FALLBACK[schematicType];
  const resolvedAltText =
    altText?.trim() || (lang === "el" ? "Ενδεικτική οθόνη Plex" : "Plex interface mockup");
  const trimmedHighlightLabel = highlightLabel?.trim() || undefined;
  const lightboxAriaLabel = trimmedHighlightLabel
    ? undefined
    : altText?.trim() || (lang === "el" ? "Μεγεθυμένη προεπισκόπηση" : "Expanded preview");

  useEffect(() => {
    setImageFailed(false);
  }, [screenshotSrc]);

  useModalDialog({
    open: zoomed,
    onClose: () => setZoomed(false),
    panelRef: lightboxPanelRef,
  });

  const hasScreenshot = Boolean(screenshotSrc && !imageFailed);

  const renderScreenContent = (expanded = false) =>
    hasScreenshot ? (
      <img
        src={screenshotSrc}
        alt={resolvedAltText}
        loading={expanded ? undefined : "lazy"}
        decoding="async"
        width={screenshotWidth}
        height={screenshotHeight}
        onError={() => setImageFailed(true)}
        className={
          expanded
            ? "max-h-[84dvh] max-w-full rounded-2xl object-contain"
            : "h-full w-full object-cover"
        }
      />
    ) : (
      <figure className="m-0 w-full">
        <div role="img" aria-label={resolvedAltText} className="w-full">
          <div aria-hidden="true">
            <PlexMockup scene={resolvedScene} lang={lang} />
          </div>
        </div>
      </figure>
    );

  return (
    <div className={`flex flex-col items-center select-none ${className}`}>
      {/* ================================================================
          SMART TV / APPLE TV BEZEL
         ================================================================ */}
      {deviceType === "tv" && (
        <div className="w-full max-w-xl">
          <div className="relative mx-auto rounded-2xl sm:rounded-3xl border border-white/[0.1] bg-[#0D0F12] p-2 sm:p-2.5 shadow-2xl shadow-black/60">
            {/* Subtle top bezel highlight */}
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-x-6 top-0 h-[1px] bg-gradient-to-r from-transparent via-white/20 to-transparent"
            />

            {/* Screen Viewport */}
            <div
              className={`relative w-full overflow-hidden rounded-xl sm:rounded-2xl border border-white/[0.08] bg-[#181A1C]${hasScreenshot ? " aspect-video" : ""}`}
            >
              {renderScreenContent()}
            </div>

            {/* TV Bottom Chin */}
            <div className="mt-1.5 flex flex-wrap items-center justify-between gap-x-3 gap-y-2 px-2">
              <div className="flex min-w-0 max-w-full items-center gap-2">
                <span
                  aria-hidden="true"
                  className="h-1.5 w-1.5 shrink-0 rounded-full bg-[#E5A00D] shadow-[0_0_6px_rgba(229,160,13,0.8)]"
                />
                <span className="min-w-0 text-[10px] font-semibold uppercase leading-snug tracking-wider text-[#8A9099] [overflow-wrap:anywhere]">
                  {trimmedHighlightLabel || "Plex TV"}
                </span>
              </div>
              <button
                type="button"
                onClick={() => setZoomed(true)}
                className="hit-44 ml-auto inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full bg-white/[0.06] px-3 py-1 text-[11px] font-semibold text-[#C8CDD5] hover:bg-white/[0.12] transition-colors"
              >
                <SearchIcon className="h-3 w-3 text-accent-text" />
                <span>{lang === "el" ? "Μεγέθυνση" : "Expand"}</span>
              </button>
            </div>
          </div>

          {/* Minimalist TV Stand */}
          <div aria-hidden="true" className="mx-auto h-1.5 w-16 rounded-b-sm bg-[#232629]" />
          <div aria-hidden="true" className="mx-auto h-1 w-32 rounded-full bg-[#1C1F23] shadow" />

          {/* Remote Control Hint */}
          {remoteTip && (
            <div className="mt-3.5 flex items-center justify-center gap-2 rounded-2xl border border-white/[0.08] bg-[#1C1F23]/90 px-3.5 py-2.5 text-xs text-[#C8CDD5] shadow-md">
              <RemoteIcon className="h-4 w-4 text-[#E5A00D] shrink-0" />
              <span className="leading-relaxed">{remoteTip}</span>
            </div>
          )}
        </div>
      )}

      {/* ================================================================
          SMARTPHONE BEZEL (2025/2026 PLEX MOBILE EXPERIENCE)
         ================================================================ */}
      {deviceType === "mobile" && (
        <div className="w-full max-w-[304px]">
          <div className="relative mx-auto rounded-[36px] border-[2.5px] border-white/[0.12] bg-[#0D0F12] p-2 shadow-2xl shadow-black/60">
            {/* Dynamic Island */}
            <div
              aria-hidden="true"
              className="pointer-events-none absolute left-1/2 top-3 z-20 flex h-3.5 w-[72px] -translate-x-1/2 items-center justify-end rounded-full bg-black px-2 border border-white/[0.06]"
            >
              <span className="h-1.5 w-1.5 rounded-full bg-[#182230]" />
            </div>

            {/* Screen Viewport — fluid height so Greek text never clips */}
            <div
              className={`relative w-full overflow-hidden rounded-[28px] border border-white/[0.08] bg-[#181A1C] pt-4${hasScreenshot ? " aspect-[9/16]" : ""}`}
            >
              {renderScreenContent()}
            </div>

            {/* Home Indicator */}
            <div aria-hidden="true" className="mt-1.5 flex justify-center pb-0.5">
              <div className="h-1 w-20 rounded-full bg-white/25" />
            </div>
          </div>

          {remoteTip && (
            <div className="mt-3 flex items-center justify-center gap-2 rounded-2xl border border-white/[0.08] bg-[#1C1F23]/90 px-3.5 py-2 text-center text-xs text-[#C8CDD5]">
              <span className="leading-relaxed">{remoteTip}</span>
            </div>
          )}
        </div>
      )}

      {/* ================================================================
          DESKTOP / WEB BROWSER WINDOW (app.plex.tv / Plex Desktop)
         ================================================================ */}
      {deviceType === "web" && (
        <div className="w-full max-w-xl">
          <div className="rounded-2xl sm:rounded-3xl border border-white/[0.1] bg-[#0D0F12] shadow-2xl shadow-black/60">
            {/* Desktop Window Chrome */}
            <div className="flex items-center justify-between gap-2 rounded-t-2xl sm:rounded-t-3xl border-b border-white/[0.08] bg-[#16181B] px-3 py-2">
              <div aria-hidden="true" className="flex items-center gap-1.5">
                <span className="h-2.5 w-2.5 rounded-full bg-[#FF5F56]/80" />
                <span className="h-2.5 w-2.5 rounded-full bg-[#FFBD2E]/80" />
                <span className="h-2.5 w-2.5 rounded-full bg-[#27C93F]/80" />
              </div>
              <div
                aria-hidden="true"
                className="mx-auto flex h-5 max-w-[200px] flex-1 items-center justify-center rounded-md bg-[#0D0F12] px-2.5 font-mono text-[10px] text-[#9EA4AE] border border-white/[0.06]"
              >
                app.plex.tv
              </div>
              <button
                type="button"
                onClick={() => setZoomed(true)}
                className="hit-44 inline-flex items-center gap-1 rounded-full bg-white/[0.06] px-2.5 py-1 text-[10px] font-semibold text-[#C8CDD5] hover:bg-white/[0.12] transition-colors"
                aria-label={lang === "el" ? "Μεγέθυνση" : "Expand"}
              >
                <SearchIcon className="h-3 w-3 text-accent-text" />
                <span className="hidden sm:inline">{lang === "el" ? "Μεγέθυνση" : "Expand"}</span>
              </button>
            </div>

            {/* Viewport */}
            <div
              className={`relative w-full overflow-hidden rounded-b-2xl sm:rounded-b-3xl bg-[#181A1C]${hasScreenshot ? " aspect-video" : ""}`}
            >
              {renderScreenContent()}
            </div>
          </div>
        </div>
      )}

      {/* ================================================================
          EXPANDED LIGHTBOX MODAL (Works for both mockups & screenshots)
         ================================================================ */}
      {zoomed &&
        typeof document !== "undefined" &&
        createPortal(
          <div className="fixed inset-0 z-50 flex items-center justify-center pt-[max(16px,var(--safe-top))] pb-[max(16px,var(--safe-bottom))] pl-[max(16px,var(--safe-left))] pr-[max(16px,var(--safe-right))] animate-fade-in">
            <div
              aria-hidden="true"
              onClick={() => setZoomed(false)}
              className="absolute inset-0 bg-black/85 backdrop-blur-md"
            />
            <div
              ref={lightboxPanelRef}
              role="dialog"
              aria-modal="true"
              aria-labelledby={trimmedHighlightLabel ? lightboxTitleId : undefined}
              aria-label={lightboxAriaLabel}
              tabIndex={-1}
              className="relative z-10 flex max-h-[calc(100dvh-var(--safe-top)-var(--safe-bottom)-32px)] w-full max-w-2xl flex-col outline-none"
            >
              {/* In flow, above the preview, so it never covers the zoomed screen. */}
              <div className="flex shrink-0 items-center justify-end pb-2">
                <button
                  type="button"
                  onClick={() => setZoomed(false)}
                  className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full active:scale-90"
                  aria-label={lang === "el" ? "Κλείσιμο" : "Close"}
                >
                  <span className="flex h-9 w-9 items-center justify-center rounded-full bg-[#232629] text-white border border-white/20 shadow-2xl hover:bg-[#E5A00D] hover:text-[#181A1C] transition-colors">
                    <XIcon className="h-4 w-4" />
                  </span>
                </button>
              </div>
              <div className="min-h-0 overflow-y-auto overscroll-contain rounded-2xl border border-white/15 bg-[#181A1C] shadow-2xl">
                {renderScreenContent(true)}
              </div>
              {trimmedHighlightLabel && (
                <p
                  id={lightboxTitleId}
                  className="mt-3 shrink-0 text-center text-xs font-semibold text-[#E5A00D]"
                >
                  {trimmedHighlightLabel}
                </p>
              )}
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}
