import type { GuideLang, PlexSceneId } from "../../data/guidesTypes";
import {
  PlexWordmark,
  PlexGlyph,
  FocusRing,
  MobileStatusBar,
} from "./primitives";

export interface SceneRendererProps {
  scene: PlexSceneId;
  lang: GuideLang;
}

export default function RequestContentScenes({ scene, lang }: SceneRendererProps) {
  const isEl = lang === "el";
  const tapBadge = isEl ? "Πάτα" : "Tap";
  const selectBadge = isEl ? "Διάλεξε" : "Select";

  switch (scene) {

    // ------------------------------------------------------------------------
    // GUIDE 5: REQUEST CONTENT — PLEX WATCHLIST
    // ------------------------------------------------------------------------
    case "watchlist-1":
      return (
        <div className="flex min-h-[225px] sm:min-h-[268px] w-full flex-col justify-between bg-[#181A1C] p-3 text-left">
          {/* Plex Global Search Bar */}
          <div className="flex items-center gap-2 rounded-full border border-[#E5A00D]/60 bg-[#232629] px-3 py-1.5">
            <PlexGlyph name="search" className="h-3.5 w-3.5 text-[#E5A00D]" />
            <span className="text-[11.5px] font-semibold text-white">Dune: Part Two</span>
            <span className="ml-auto rounded bg-[#2D3035] px-1.5 py-0.5 text-[9px] text-[#9EA4AE]">
              All of Plex
            </span>
          </div>

          <div className="my-2.5 space-y-1.5">
            <p className="text-[9.5px] font-bold uppercase tracking-wider text-[#9EA4AE]">
              Discover · More Ways to Watch
            </p>
            <FocusRing rounded="rounded-xl" badge={selectBadge}>
              <div className="flex items-center gap-3 rounded-xl bg-[#2D3035] p-2">
                <div className="h-14 w-10 shrink-0 rounded-md bg-gradient-to-br from-[#8c5423] via-[#3a2314] to-[#181A1C] border border-white/10" />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-[12px] font-bold text-white">Dune: Part Two</p>
                  <p className="text-[10px] text-[#9EA4AE]">2024 · Movie · Sci-Fi · 2h 46m</p>
                  <p className="mt-0.5 text-[9.5px] font-semibold text-[#E5A00D]">
                    {isEl ? "Άνοιξε τη σελίδα τίτλου →" : "Open title details →"}
                  </p>
                </div>
              </div>
            </FocusRing>
          </div>

          <p className="text-[10px] text-[#9EA4AE]">
            {isEl
              ? "Το Plex Discover βρίσκει κάθε ταινία & σειρά, ακόμα κι αν δεν υπάρχει ακόμα στον server."
              : "Plex Discover finds every movie & show, even before it's on the server."}
          </p>
        </div>
      );

    case "watchlist-2":
      return (
        <div className="flex min-h-[225px] sm:min-h-[268px] w-full flex-col justify-between bg-gradient-to-br from-[#2b1f16] via-[#181A1C] to-[#141618] p-3 text-left">
          <div className="flex items-center justify-between">
            <PlexWordmark compact />
            <span className="rounded-full bg-[#232629]/90 px-2 py-0.5 text-[9.5px] font-semibold text-[#E5A00D]">
              Discover
            </span>
          </div>

          <div className="my-2.5 flex items-center gap-3">
            <div className="flex h-24 w-16 shrink-0 flex-col justify-end rounded-lg border border-white/15 bg-gradient-to-br from-[#9e6128] via-[#4a2b14] to-[#181A1C] p-1.5 shadow-xl">
              <span className="text-[8.5px] font-extrabold leading-tight text-white">DUNE II</span>
            </div>
            <div className="min-w-0 flex-1 space-y-2">
              <div>
                <p className="truncate text-[13px] font-extrabold text-white">Dune: Part Two</p>
                <p className="text-[10px] text-[#C8CDD5]">2024 · 2h 46m · ★ 8.5</p>
              </div>
              <div className="inline-block">
                <FocusRing rounded="rounded-lg" badge={tapBadge}>
                  <div className="inline-flex items-center gap-1.5 rounded-lg bg-[#E5A00D] px-3 py-1.5 text-[11px] font-extrabold text-[#181A1C]">
                    <PlexGlyph name="bookmark" className="h-3.5 w-3.5" filled />
                    <span>Add to Watchlist</span>
                  </div>
                </FocusRing>
              </div>
            </div>
          </div>

          <div className="flex items-center gap-1.5 rounded-lg bg-[#232629]/90 border border-white/[0.06] px-2.5 py-1.5 text-[10px] text-[#C8CDD5]">
            <PlexGlyph name="sparkle" className="h-3.5 w-3.5 shrink-0 text-[#E5A00D]" />
            <span>
              {isEl
                ? "Ο server εντοπίζει το Watchlist αυτόματα και ξεκινά τη λήψη!"
                : "Morpice detects your Watchlist automatically and starts downloading!"}
            </span>
          </div>
        </div>
      );

    // ------------------------------------------------------------------------
    // GUIDE 5: REQUEST CONTENT — MORPICEHUB ASSISTANT
    // ------------------------------------------------------------------------
    case "assistant-request-1":
      return (
        <div className="flex min-h-[345px] w-full flex-col justify-between bg-[#141211] text-left">
          <div>
            <MobileStatusBar />
            <div className="flex items-center justify-between border-b border-white/[0.08] px-3 py-2">
              <span className="text-[12px] font-bold text-white">MorpiceHub</span>
              <span className="rounded-full bg-accent/15 px-2 py-0.5 text-[9.5px] font-semibold text-accent-text">
                {isEl ? "Βοηθός" : "Assistant"}
              </span>
            </div>

            <div className="space-y-2.5 p-3">
              {/* User Chat Bubble */}
              <div className="ml-auto max-w-[82%] rounded-2xl rounded-tr-sm bg-[#d88c5a] px-3 py-2 text-[11px] font-semibold text-[#24170f]">
                {isEl ? "Φέρε το Dune: Part Two!" : "Can you add Dune: Part Two?"}
              </div>

              {/* Assistant Confirmation Card */}
              <div className="rounded-2xl border border-white/[0.08] bg-[#23201e] p-2.5 space-y-2">
                <p className="text-[10.5px] text-[#ebe5de]">
                  {isEl
                    ? "Βρήκα αυτή την ταινία. Να την προσθέσω;"
                    : "I found this title. Add it to the server?"}
                </p>
                <div className="flex items-center gap-2.5 rounded-xl bg-[#1a1715] p-2">
                  <div className="h-12 w-8 shrink-0 rounded bg-gradient-to-br from-[#9e6128] to-[#1a1715]" />
                  <div className="min-w-0">
                    <p className="truncate text-[11px] font-bold text-white">Dune: Part Two</p>
                    <p className="text-[9.5px] text-[#b8ada2]">2024 · Movie · 1080p</p>
                  </div>
                </div>
                <FocusRing rounded="rounded-full" badge={tapBadge}>
                  <div className="w-full rounded-full bg-[#E5A00D] py-1.5 text-center text-[11px] font-extrabold text-[#181A1C]">
                    {isEl ? "Προσθήκη στο Watchlist" : "Add to Watchlist"}
                  </div>
                </FocusRing>
              </div>
            </div>
          </div>

          <div className="mx-3 mb-2.5 rounded-full border border-white/[0.08] bg-[#23201e] px-3 py-1.5 text-[10px] text-[#9e9184]">
            {isEl ? "Ρώτα οτιδήποτε…" : "Ask anything…"}
          </div>
        </div>
      );
    default:
      return null;
  }
}
