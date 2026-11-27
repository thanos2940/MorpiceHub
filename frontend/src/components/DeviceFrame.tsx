import { useEffect, useState } from "react";
import {
  RemoteIcon,
  SubtitlesIcon,
  SlidersIcon,
  HeartIcon,
  PinIcon,
  CheckIcon,
  SparklesIcon,
  XIcon,
  SearchIcon,
  FilmIcon,
  TvIcon,
  BookmarkIcon,
} from "./Icons";

export type DeviceType = "tv" | "mobile" | "web";
export type SchematicType =
  | "tv-quality"
  | "tv-subtitles"
  | "tv-pin"
  | "mobile-quality"
  | "mobile-subtitles"
  | "mobile-pin"
  | "web-quality"
  | "web-subtitles"
  | "web-pin"
  | "watchlist"
  | "account-invite";

interface DeviceFrameProps {
  deviceType: DeviceType;
  schematicType?: SchematicType;
  screenshotSrc?: string;
  altText?: string;
  highlightLabel?: string;
  remoteTip?: string;
  lang?: "el" | "en";
  className?: string;
}

export default function DeviceFrame({
  deviceType,
  schematicType = "tv-quality",
  screenshotSrc,
  altText = "Plex interface diagram",
  highlightLabel,
  remoteTip,
  lang = "el",
  className = "",
}: DeviceFrameProps) {
  const [imageFailed, setImageFailed] = useState(false);
  const [zoomed, setZoomed] = useState(false);

  // Reset image error state whenever screenshotSrc changes so subsequent valid images can display
  useEffect(() => {
    setImageFailed(false);
  }, [screenshotSrc]);

  // Handle Escape key and lock body scroll when zoom modal is active
  useEffect(() => {
    if (!zoomed) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setZoomed(false);
    };
    window.addEventListener("keydown", handleKeyDown);
    const originalOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      document.body.style.overflow = originalOverflow;
    };
  }, [zoomed]);

  const hasScreenshot = Boolean(screenshotSrc && !imageFailed);

  return (
    <div className={`flex flex-col items-center select-none ${className}`}>
      {/* Smart TV Viewport */}
      {deviceType === "tv" && (
        <div className="w-full max-w-lg">
          <div className="relative mx-auto rounded-3xl border border-white/[0.08] bg-cocoa-950/90 p-2.5 shadow-2xl shadow-black/50 backdrop-blur-xl">
            {/* Top glare reflection */}
            <div className="absolute inset-x-0 top-0 h-1 rounded-t-2xl bg-gradient-to-r from-transparent via-white/10 to-transparent pointer-events-none" />

            {/* TV Screen Viewport */}
            <div className="relative min-h-[260px] sm:min-h-[280px] md:min-h-[310px] w-full overflow-hidden rounded-2xl bg-cocoa-900/90 border border-white/[0.05]">
              {hasScreenshot ? (
                <>
                  <img
                    src={screenshotSrc}
                    alt={altText}
                    onError={() => setImageFailed(true)}
                    onClick={() => setZoomed(true)}
                    className="h-full w-full object-cover cursor-zoom-in rounded-2xl"
                  />
                  <div className="absolute bottom-2.5 right-2.5 rounded-full bg-black/70 px-2.5 py-1 text-[10px] font-semibold text-white backdrop-blur-md pointer-events-none flex items-center gap-1.5 border border-white/10 shadow-lg">
                    <SearchIcon className="h-3 w-3 text-white" />
                    <span>{lang === "el" ? "Μεγέθυνση" : "Tap to zoom"}</span>
                  </div>
                </>
              ) : (
                <div className="h-full w-full p-3 sm:p-4 flex flex-col justify-between">
                  <SchematicDiagram
                    type={schematicType}
                    highlightLabel={highlightLabel}
                    lang={lang}
                  />
                </div>
              )}
            </div>

            {/* Smart TV Bezel with Subtle Power Dot */}
            <div className="mt-2 flex items-center justify-between px-2.5 pt-0.5">
              <span className="text-[10px] font-semibold tracking-wider text-sand-400 uppercase">
                Smart TV
              </span>
              <span className="h-1.5 w-1.5 rounded-full bg-amber-500/80 shadow-sm shadow-amber-500/50" />
            </div>
          </div>

          {/* TV Stand Legs */}
          <div className="mx-auto h-1.5 w-20 rounded-t-sm bg-cocoa-700/60 shadow" />
          <div className="mx-auto h-1 w-36 rounded-full bg-cocoa-800/60 shadow" />

          {/* Remote Control Hint */}
          {remoteTip && (
            <div className="mt-3.5 flex items-center justify-center gap-2 rounded-2xl border border-white/[0.06] bg-cocoa-900/60 backdrop-blur-xl px-4 py-2.5 text-xs text-sand-300 shadow-lg shadow-black/10">
              <RemoteIcon className="h-4 w-4 text-amber-400 shrink-0" />
              <span className="leading-relaxed">{remoteTip}</span>
            </div>
          )}
        </div>
      )}

      {/* Smartphone Viewport */}
      {deviceType === "mobile" && (
        <div className="w-full max-w-xs">
          <div className="relative mx-auto rounded-[40px] border-[3px] border-white/[0.08] bg-cocoa-950/95 p-2 shadow-2xl shadow-black/50 backdrop-blur-xl">
            {/* Dynamic Island / Notch */}
            <div className="absolute left-1/2 top-3.5 h-3.5 w-20 -translate-x-1/2 rounded-full bg-cocoa-900 z-10 flex items-center justify-end px-2 border border-white/[0.04]">
              <span className="h-1.5 w-1.5 rounded-full bg-cocoa-950" />
            </div>

            {/* Screen Viewport */}
            <div className="relative aspect-[9/16] w-full overflow-hidden rounded-[30px] bg-cocoa-900/90 border border-white/[0.05]">
              {hasScreenshot ? (
                <>
                  <img
                    src={screenshotSrc}
                    alt={altText}
                    onError={() => setImageFailed(true)}
                    onClick={() => setZoomed(true)}
                    className="h-full w-full object-cover cursor-zoom-in rounded-[30px]"
                  />
                  <div className="absolute bottom-2.5 right-2.5 rounded-full bg-black/70 px-2.5 py-1 text-[10px] font-semibold text-white backdrop-blur-md pointer-events-none flex items-center gap-1.5 border border-white/10 shadow-lg">
                    <SearchIcon className="h-3 w-3 text-white" />
                    <span>{lang === "el" ? "Μεγέθυνση" : "Tap to zoom"}</span>
                  </div>
                </>
              ) : (
                <div className="h-full w-full pt-7 pb-3.5 px-3 flex flex-col justify-between">
                  <SchematicDiagram
                    type={schematicType}
                    highlightLabel={highlightLabel}
                    lang={lang}
                  />
                </div>
              )}
            </div>

            {/* Home indicator bar */}
            <div className="mt-1.5 flex justify-center pb-0.5">
              <div className="h-1 w-20 rounded-full bg-sand-400/30" />
            </div>
          </div>
        </div>
      )}

      {/* Desktop Web Viewport */}
      {deviceType === "web" && (
        <div className="w-full max-w-lg">
          <div className="overflow-hidden rounded-3xl border border-white/[0.08] bg-cocoa-950/95 shadow-2xl shadow-black/50 backdrop-blur-xl">
            {/* Window Title Bar */}
            <div className="flex items-center gap-2 border-b border-white/[0.06] bg-cocoa-900/80 px-4 py-2.5">
              <div className="flex gap-1.5">
                <span className="h-2.5 w-2.5 rounded-full bg-rose-500/60" />
                <span className="h-2.5 w-2.5 rounded-full bg-amber-500/60" />
                <span className="h-2.5 w-2.5 rounded-full bg-sage-500/60" />
              </div>
              <div className="mx-auto flex h-5 max-w-xs flex-1 items-center justify-center rounded-lg bg-cocoa-950/80 px-3 text-[10px] font-mono text-sand-400 border border-white/[0.06]">
                app.plex.tv
              </div>
            </div>

            {/* Screen Viewport */}
            <div className="relative aspect-[16/10] w-full overflow-hidden bg-cocoa-900/90 border-t border-white/[0.05]">
              {hasScreenshot ? (
                <img
                  src={screenshotSrc}
                  alt={altText}
                  onError={() => setImageFailed(true)}
                  onClick={() => setZoomed(true)}
                  className="h-full w-full object-cover cursor-zoom-in"
                />
              ) : (
                <div className="h-full w-full p-3.5 flex flex-col justify-between">
                  <SchematicDiagram
                    type={schematicType}
                    highlightLabel={highlightLabel}
                    lang={lang}
                  />
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Accessible Zoom Modal for Screenshot Inspection */}
      {zoomed && hasScreenshot && (
        <div
          role="dialog"
          aria-modal="true"
          onClick={() => setZoomed(false)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/85 p-4 backdrop-blur-md cursor-zoom-out animate-fade-up"
        >
          <div className="relative max-h-[92vh] max-w-[92vw]" onClick={(e) => e.stopPropagation()}>
            <button
              type="button"
              onClick={() => setZoomed(false)}
              className="absolute -top-3 -right-3 flex h-10 w-10 items-center justify-center rounded-full bg-cocoa-800 text-white border border-white/20 shadow-2xl hover:bg-tangerine-500 transition-all duration-350 ease-spring active:scale-95"
              aria-label="Close zoomed image"
            >
              <XIcon className="h-4 w-4" />
            </button>
            <img
              src={screenshotSrc}
              alt={altText}
              className="max-h-[88vh] max-w-[90vw] rounded-2xl border border-white/10 shadow-2xl object-contain"
            />
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * Responsive, clean schematic diagrams of Plex's interface.
 * Shows users exactly where the buttons, dropdowns, and pins are located.
 */
function SchematicDiagram({
  type,
  highlightLabel,
  lang = "el",
}: {
  type: SchematicType;
  highlightLabel?: string;
  lang?: "el" | "en";
}) {
  const isEl = lang === "el";

  switch (type) {
    case "tv-quality":
    case "web-quality":
      return (
        <div className="h-full w-full flex flex-col justify-between text-xs py-1">
          {/* Header */}
          <div className="flex items-center justify-between border-b border-cocoa-800/80 pb-2.5">
            <div className="flex items-center gap-2">
              <SlidersIcon className="h-4 w-4 text-amber-400/90" />
              <span className="font-semibold text-sand-100">
                {isEl ? "Ρυθμίσεις Ποιότητας Αναπαραγωγής" : "Playback Quality Settings"}
              </span>
            </div>
            <span className="rounded-full border border-amber-500/30 bg-amber-500/10 px-2.5 py-0.5 text-[10px] font-semibold text-amber-300">
              Plex Video
            </span>
          </div>

          {/* Options with Target Highlighted */}
          <div className="my-auto space-y-2 py-1">
            <div className="flex items-center justify-between rounded-xl bg-cocoa-850/40 border border-cocoa-800/60 px-3.5 py-2 text-sand-400 opacity-60">
              <span className="text-sand-400">
                {isEl ? "Αυτόματο (Προσαρμογή αυτόματα)" : "Auto (Adjust Automatically)"}
              </span>
              <span className="text-[10px] text-sand-500">{isEl ? "Ανενεργό" : "Off"}</span>
            </div>

            <div className="flex items-center justify-between rounded-xl border border-amber-500/60 bg-amber-500/10 px-3.5 py-2.5 shadow-sm text-sand-50 transition-all">
              <div className="flex items-center gap-2.5">
                <span className="h-2 w-2 rounded-full bg-amber-400 shrink-0" />
                <span className="font-bold text-white text-xs md:text-sm">
                  {highlightLabel || (isEl ? "Remote Quality: Maximum / Original" : "Remote Quality: Maximum / Original")}
                </span>
              </div>
              <CheckIcon className="h-4 w-4 text-amber-400 shrink-0" />
            </div>

            <div className="flex items-center justify-between rounded-xl bg-cocoa-850/40 border border-cocoa-800/60 px-3.5 py-2 text-sand-400 opacity-60">
              <span className="text-sand-400">Convert to 720p (2 Mbps)</span>
              <span className="text-[10px] text-amber-400/80 font-medium">
                {isEl ? "Προκαλεί κόλλημα & θολούρα" : "Causes lag & blur"}
              </span>
            </div>
          </div>

          {/* Bottom Callout */}
          <div className="rounded-xl bg-cocoa-850/60 px-3 py-2 text-[11px] text-sand-300 border border-cocoa-800/70 flex items-center gap-2">
            <SparklesIcon className="h-3.5 w-3.5 text-amber-400/80 shrink-0" />
            <span className="leading-snug">
              {isEl
                ? "Επιτρέπει 4K & 1080p Direct Play με 0% επιβάρυνση στον server"
                : "Allows 4K & 1080p Direct Play with 0% server stress"}
            </span>
          </div>
        </div>
      );

    case "mobile-quality":
      return (
        <div className="h-full w-full flex flex-col justify-between text-xs">
          {/* Mobile Top Bar */}
          <div>
            <div className="flex items-center justify-between text-[10px] text-sand-400 px-1 pb-1 border-b border-cocoa-800">
              <span className="font-mono">9:41</span>
              <span>5G ▮▮▮ 100%</span>
            </div>
            <div className="flex items-center gap-2 py-2">
              <span className="text-amber-400 font-bold">‹</span>
              <span className="font-bold text-white text-xs">
                {isEl ? "Ποιότητα (Quality)" : "Quality Settings"}
              </span>
            </div>
          </div>

          {/* Mobile List Items */}
          <div className="space-y-2 my-auto">
            <div className="rounded-xl bg-cocoa-850/50 p-2.5 border border-cocoa-800/60 opacity-60">
              <p className="text-[10px] text-sand-400">
                {isEl ? "Αυτόματη προσαρμογή ποιότητας" : "Automatically Adjust Quality"}
              </p>
              <p className="text-sand-300 font-semibold">{isEl ? "Ανενεργό" : "Off"}</p>
            </div>

            {/* Target item */}
            <div className="rounded-xl border border-amber-500/60 bg-amber-500/10 p-3 shadow-sm transition-all">
              <p className="text-[10px] font-bold text-amber-400 uppercase tracking-wider">
                {isEl ? "ΡΟΗ ΕΞΩΤΕΡΙΚΟΥ ΔΙΚΤΥΟΥ" : "REMOTE STREAMING QUALITY"}
              </p>
              <div className="flex items-center justify-between mt-1">
                <span className="font-bold text-white text-sm">
                  {highlightLabel || (isEl ? "Maximum / Original" : "Maximum / Original")}
                </span>
                <CheckIcon className="h-4 w-4 text-amber-400" />
              </div>
            </div>

            <div className="rounded-xl bg-cocoa-850/50 p-2.5 border border-cocoa-800/60 opacity-60">
              <p className="text-[10px] text-sand-400">
                {isEl ? "Τοπική ποιότητα (Home Streaming)" : "Home Streaming"}
              </p>
              <p className="text-sand-300 font-semibold">Maximum</p>
            </div>
          </div>

          {/* Bottom status note */}
          <div className="rounded-xl bg-cocoa-850/70 p-2 text-[10px] text-sand-400 text-center border border-cocoa-800/60">
            {isEl ? "Απαιτείται επανεκκίνηση αναπαραγωγής" : "Takes effect on next stream"}
          </div>
        </div>
      );

    case "tv-subtitles":
    case "web-subtitles":
      return (
        <div className="h-full w-full flex flex-col justify-between text-xs">
          {/* Video Player Preview */}
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <span className="h-2 w-2 rounded-full bg-sage-400 animate-pulse" />
              <span className="font-semibold text-sand-100 truncate">
                {isEl ? "Τώρα Παίζει" : "Now Playing"}
              </span>
            </div>
            <span className="badge-sage">Direct Stream</span>
          </div>

          {/* Subtitle Selector Modal overlay */}
          <div className="my-auto rounded-2xl border border-cocoa-750 bg-cocoa-950/95 p-3 shadow-xl">
            <div className="flex items-center justify-between border-b border-cocoa-800 pb-1.5 mb-2">
              <div className="flex items-center gap-1.5 text-amber-400 font-semibold">
                <SubtitlesIcon className="h-3.5 w-3.5" />
                <span>{isEl ? "Υπότιτλοι" : "Subtitles"}</span>
              </div>
              <span className="text-[10px] text-sand-400">
                {isEl ? "Ελληνικά" : "Greek (Ελληνικά)"}
              </span>
            </div>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between rounded-xl border border-amber-500/50 bg-amber-500/10 px-2.5 py-1.5 text-white font-medium">
                <div className="flex items-center gap-2">
                  <CheckIcon className="h-3.5 w-3.5 text-amber-400" />
                  <span>{isEl ? "Ελληνικά (SRT - Κείμενο)" : "Greek (SRT - Text)"}</span>
                </div>
                <span className="rounded bg-sage-500/20 px-1.5 py-0.5 text-[9px] text-sage-300 font-bold border border-sage-500/30">
                  BEST
                </span>
              </div>
              <div className="flex items-center justify-between rounded-xl bg-cocoa-850/50 border border-cocoa-800/60 px-2.5 py-1.5 text-sand-400 opacity-60">
                <span>{isEl ? "Ελληνικά (PGS - Εικόνα)" : "Greek (PGS - Image / Burns in)"}</span>
                <span className="rounded bg-rose-500/20 px-1 text-[9px] text-rose-300">Lag</span>
              </div>
              <div className="flex items-center justify-between rounded-xl border border-dashed border-cocoa-700/80 px-2.5 py-1.5 text-sand-300">
                <span className="flex items-center gap-1.5">
                  <SearchIcon className="h-3 w-3 text-sand-400" />
                  <span>{isEl ? "Αναζήτηση υποτίτλων" : "Search for Subtitles"}</span>
                </span>
                <span className="text-[9px] text-amber-400 font-semibold">{isEl ? "Δωρεάν" : "Free"}</span>
              </div>
            </div>
          </div>

          {/* Player Controls Bar */}
          <div className="rounded-xl bg-cocoa-850/70 px-3 py-1.5 border border-cocoa-800 flex items-center justify-between">
            <span className="text-[10px] text-sand-400">12:34 / 1:45:00</span>
            <div className="h-1 flex-1 mx-3 rounded bg-cocoa-700">
              <div className="h-full w-1/4 rounded bg-amber-500" />
            </div>
            <div className="rounded-lg bg-amber-500/15 p-1 text-amber-400 border border-amber-500/30">
              <SubtitlesIcon className="h-3.5 w-3.5" />
            </div>
          </div>
        </div>
      );

    case "mobile-subtitles":
      return (
        <div className="h-full w-full flex flex-col justify-between text-xs">
          {/* Top Video Preview */}
          <div>
            <div className="flex items-center justify-between text-[10px] text-sand-400 px-1 pb-1 border-b border-cocoa-800">
              <span className="font-mono">9:41</span>
              <span>100%</span>
            </div>
            <div className="mt-1 aspect-video w-full rounded-xl bg-cocoa-800/60 flex items-center justify-center border border-cocoa-700/60 relative">
              <span className="text-[10px] text-sand-400">Plex Media Player</span>
              <div className="absolute bottom-1 right-1 rounded-md bg-amber-500/90 p-0.5 text-white">
                <SubtitlesIcon className="h-3 w-3" />
              </div>
            </div>
          </div>

          {/* Bottom Sheet Subtitle Picker */}
          <div className="rounded-2xl border border-cocoa-750 bg-cocoa-950 p-2.5 shadow-xl">
            <div className="flex items-center justify-between border-b border-cocoa-800 pb-1 mb-1.5">
              <span className="font-bold text-white text-[11px]">
                {isEl ? "Επιλογή Υποτίτλων" : "Select Subtitles"}
              </span>
              <span className="text-[9px] text-amber-400 font-semibold">Plex Mobile</span>
            </div>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between rounded-xl bg-amber-500/15 border border-amber-500/40 px-2.5 py-1.5 text-white font-semibold text-xs">
                <span>{isEl ? "Ελληνικά (SRT)" : "Greek (SRT)"}</span>
                <CheckIcon className="h-3.5 w-3.5 text-amber-400" />
              </div>
              <div className="flex items-center justify-between rounded-xl bg-cocoa-850/50 border border-cocoa-800/60 px-2.5 py-1 text-sand-400 text-[10px]">
                <span>{isEl ? "Αναζήτηση στο OpenSubtitles…" : "Search OpenSubtitles…"}</span>
                <SearchIcon className="h-3 w-3 text-sand-400" />
              </div>
            </div>
          </div>

          {/* Bottom Bar */}
          <div className="text-[10px] text-sand-400 text-center">
            {isEl ? "Πάτα στην οθόνη για να εμφανιστεί το CC" : "Tap screen to toggle player HUD"}
          </div>
        </div>
      );

    case "tv-pin":
    case "web-pin":
      return (
        <div className="h-full w-full flex text-xs">
          {/* Sidebar */}
          <div className="w-2/5 border-r border-cocoa-800 pr-2.5 flex flex-col justify-between">
            <div>
              <div className="font-bold text-amber-400/90 text-[10px] uppercase tracking-wider mb-2">
                {isEl ? "SERVER MORPICE" : "MORPICE SERVER"}
              </div>
              <div className="space-y-1.5">
                <div className="flex items-center justify-between rounded-xl border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 text-white font-semibold">
                  <span>{isEl ? "Ταινίες" : "Movies"}</span>
                  <PinIcon className="h-3 w-3 text-amber-400 fill-amber-400" />
                </div>
                <div className="flex items-center justify-between rounded-xl border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 text-white font-semibold">
                  <span>{isEl ? "Σειρές" : "TV Shows"}</span>
                  <PinIcon className="h-3 w-3 text-amber-400 fill-amber-400" />
                </div>
                <div className="flex items-center justify-between rounded-xl bg-cocoa-850/50 border border-cocoa-800/60 px-2.5 py-1.5 text-sand-400 opacity-60">
                  <span>Anime</span>
                  <PinIcon className="h-3 w-3 text-cocoa-600" />
                </div>
              </div>
            </div>
            <div className="rounded-lg bg-cocoa-850/70 p-1 text-[9px] text-sand-400 border border-cocoa-800">
              {isEl ? "Τα καρφιτσωμένα μένουν στην Αρχική!" : "Pinned items stay on your Home screen!"}
            </div>
          </div>

          {/* Main Grid View */}
          <div className="w-3/5 pl-3 flex flex-col justify-between">
            <div className="flex items-center justify-between">
              <span className="font-bold text-white">{isEl ? "Αρχική Οθόνη" : "Home Screen"}</span>
              <span className="rounded-md border border-cocoa-750 bg-cocoa-800/80 px-2 py-0.5 text-[10px] font-semibold text-amber-300">
                {isEl ? "Μόνιμα Ορατό" : "Always Visible"}
              </span>
            </div>
            <div className="grid grid-cols-2 gap-1.5 my-auto">
              <div className="aspect-[2/3] rounded-xl bg-cocoa-800/60 border border-cocoa-700/60 flex items-center justify-center text-[10px] text-sand-400 font-medium text-center p-1">
                {isEl ? "Ταινίες" : "Movies"}
              </div>
              <div className="aspect-[2/3] rounded-xl bg-cocoa-800/60 border border-cocoa-700/60 flex items-center justify-center text-[10px] text-sand-400 font-medium text-center p-1">
                {isEl ? "Σειρές" : "TV Shows"}
              </div>
            </div>
            <div className="text-[10px] text-sand-400">
              {highlightLabel || (isEl ? "More → Pin to Sidebar" : "Select More → Pin to Sidebar")}
            </div>
          </div>
        </div>
      );

    case "mobile-pin":
      // Mirrors the redesigned Plex mobile app: no hamburger, no "More" tab —
      // a five-tab bottom bar, and libraries are favourited with a heart.
      return (
        <div className="h-full w-full flex flex-col justify-between text-xs">
          {/* Top Bar */}
          <div>
            <div className="flex items-center justify-between text-[10px] text-sand-400 px-1 pb-1 border-b border-cocoa-800">
              <span className="font-mono">9:41</span>
              <span>100%</span>
            </div>
            <div className="flex items-center justify-between py-1.5">
              <span className="font-bold text-white">{isEl ? "Βιβλιοθήκες" : "Libraries"}</span>
              <span className="text-amber-400 font-semibold text-[11px]">All Libraries</span>
            </div>
          </div>

          {/* Library list with favourite hearts */}
          <div className="space-y-1.5 my-auto">
            <p className="text-[9px] uppercase tracking-wider text-sand-500">Morpice</p>
            <div className="flex items-center justify-between rounded-xl border border-amber-500/40 bg-amber-500/10 px-2.5 py-2 text-white font-semibold">
              <div className="flex items-center gap-2">
                <FilmIcon className="h-3.5 w-3.5 text-amber-400" />
                <span>Movies</span>
              </div>
              <HeartIcon className="h-3.5 w-3.5 text-amber-400 fill-amber-400" />
            </div>

            <div className="flex items-center justify-between rounded-xl border border-amber-500/40 bg-amber-500/10 px-2.5 py-2 text-white font-semibold">
              <div className="flex items-center gap-2">
                <TvIcon className="h-3.5 w-3.5 text-amber-400" />
                <span>TV Shows</span>
              </div>
              <HeartIcon className="h-3.5 w-3.5 text-amber-400 fill-amber-400" />
            </div>

            <div className="flex items-center justify-between rounded-xl bg-cocoa-850/50 border border-cocoa-800/60 px-2.5 py-1.5 text-sand-400 opacity-60">
              <div className="flex items-center gap-2">
                <SparklesIcon className="h-3.5 w-3.5 text-sand-400" />
                <span>Music</span>
              </div>
              <HeartIcon className="h-3.5 w-3.5 text-sand-500" />
            </div>
          </div>

          {/* Bottom navigation, as the app actually shows it */}
          <div className="flex items-end justify-between rounded-xl border border-cocoa-800/60 bg-cocoa-850/70 px-1.5 py-1 text-[8px]">
            {[
              { label: "Home", on: false },
              { label: "Libraries", on: true },
              { label: "Live TV", on: false },
              { label: "On Demand", on: false },
              { label: "Discover", on: false },
            ].map(({ label, on }) => (
              <span
                key={label}
                className={`flex flex-col items-center gap-0.5 px-0.5 ${
                  on ? "text-amber-400 font-bold" : "text-sand-500"
                }`}
              >
                <span
                  className={`h-1 w-1 rounded-full ${on ? "bg-amber-400" : "bg-sand-600"}`}
                />
                <span className="truncate">{label}</span>
              </span>
            ))}
          </div>
        </div>
      );

    case "watchlist":
      return (
        <div className="h-full w-full flex flex-col justify-between text-xs">
          <div className="flex items-center justify-between border-b border-cocoa-800 pb-1.5">
            <div className="flex items-center gap-2">
              <span className="font-bold text-white">Plex Discover</span>
            </div>
            <span className="rounded-md border border-cocoa-750 bg-cocoa-800/80 px-2 py-0.5 text-[10px] font-semibold text-amber-300">
              {isEl ? "Αυτοματοποιημένο" : "Automated"}
            </span>
          </div>

          <div className="my-auto flex gap-3.5 items-center">
            {/* Poster Mockup */}
            <div className="w-16 aspect-[2/3] rounded-xl bg-gradient-to-br from-cocoa-750 to-cocoa-900 border border-cocoa-700/60 shrink-0 flex items-center justify-center text-[10px] text-sand-300 text-center font-bold p-1 shadow-md">
              {isEl ? "Αφίσα" : "Poster"}
            </div>
            <div className="min-w-0 flex-1 space-y-2">
              <div>
                <p className="font-bold text-white text-sm">
                  {isEl ? "Τίτλος Ταινίας ή Σειράς" : "Movie or Show Title"}
                </p>
                <p className="text-[10px] text-sand-400">2024 · 4K HDR</p>
              </div>

              {/* Target Watchlist Button */}
              <div className="inline-flex items-center gap-2 rounded-xl border border-amber-500/50 bg-amber-500/15 px-3 py-1.5 text-white font-semibold shadow-sm">
                <BookmarkIcon className="h-4 w-4 text-amber-400" />
                <span>{isEl ? "Προσθήκη στο Watchlist" : "Add to Watchlist"}</span>
              </div>
            </div>
          </div>

          <div className="rounded-xl bg-cocoa-850/70 px-2.5 py-1 text-[11px] text-sand-300 border border-cocoa-700/70 flex items-center gap-1.5">
            <SparklesIcon className="h-3.5 w-3.5 text-amber-400 shrink-0" />
            <span>
              {isEl
                ? "Ο server ανιχνεύει το watchlist σε λιγότερο από 2 λεπτά!"
                : "Morpice server detects watchlist additions within 2 minutes!"}
            </span>
          </div>
        </div>
      );

    case "account-invite":
    default:
      return (
        <div className="h-full w-full flex flex-col justify-between text-xs">
          <div className="flex items-center justify-between border-b border-cocoa-800 pb-1.5">
            <span className="font-bold text-white">{isEl ? "Πρόσκληση Plex" : "Plex Invitation"}</span>
            <span className="badge-sage">{isEl ? "Δωρεάν Πρόσβαση" : "Free Access"}</span>
          </div>

          <div className="my-auto space-y-2 rounded-2xl border border-cocoa-750 bg-cocoa-850/90 p-3 text-center shadow-sm">
            <div className="flex justify-center">
              <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-amber-500/20 text-amber-300 font-bold border border-amber-500/30">
                M
              </span>
            </div>
            <p className="font-semibold text-white">
              {isEl ? "Ο Morpice μοιράστηκε βιβλιοθήκες μαζί σου" : "Morpice shared libraries with you"}
            </p>
            <div className="inline-flex items-center gap-1.5 rounded-xl bg-sage-500/20 text-sage-300 border border-sage-500/30 px-3 py-1 font-semibold text-xs shadow-sm">
              <CheckIcon className="h-3.5 w-3.5" />
              <span>{isEl ? "Αποδοχή Πρόσκλησης" : "Accept Invitation"}</span>
            </div>
          </div>

          <div className="text-[10px] text-sand-400 text-center">
            {isEl
              ? "Δεν απαιτείται ποτέ συνδρομή Plex Pass."
              : "No Plex Pass subscription is ever needed."}
          </div>
        </div>
      );
  }
}
