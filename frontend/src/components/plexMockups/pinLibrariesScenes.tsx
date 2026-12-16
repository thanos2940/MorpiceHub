import type { GuideLang, PlexSceneId } from "../../data/guidesTypes";
import {
  PlexGlyph,
  FocusRing,
  MiniPoster,
  MobileStatusBar,
  MobileBottomNav,
  MobileHeader,
  WebTopBar,
  TvLeftRail,
} from "./primitives";

export interface SceneRendererProps {
  scene: PlexSceneId;
  lang: GuideLang;
}

export default function PinLibrariesScenes({ scene, lang }: SceneRendererProps) {
  const isEl = lang === "el";
  const tapBadge = isEl ? "Πάτα" : "Tap";
  const selectBadge = isEl ? "Διάλεξε" : "Select";

  switch (scene) {

    // ------------------------------------------------------------------------
    // GUIDE 3: PIN / FAVORITE LIBRARIES — SMART TV
    // ------------------------------------------------------------------------
    case "tv-pin-1":
      return (
        <div className="flex min-h-[225px] sm:min-h-[268px] w-full bg-[#181A1C] text-left">
          <TvLeftRail
            activeItem="home"
            highlightItem="more"
            showPinnedLibraries={false}
            badge={selectBadge}
            lang={lang}
          />
          <div className="flex min-w-0 flex-1 flex-col justify-between p-3">
            <div>
              <p className="text-[10px] font-semibold uppercase tracking-wider text-[#9EA4AE]">
                Plex Free Movies & TV
              </p>
              <div className="mt-2 grid grid-cols-3 gap-2 opacity-45">
                <MiniPoster
                  title="Free Ad Film"
                  meta="On Demand"
                  gradient="bg-gradient-to-br from-[#3d4452] to-[#181A1C]"
                />
                <MiniPoster
                  title="Live Channel"
                  meta="Live TV"
                  gradient="bg-gradient-to-br from-[#4b3e52] to-[#181A1C]"
                />
                <MiniPoster
                  title="Web Show"
                  meta="On Demand"
                  gradient="bg-gradient-to-br from-[#354c46] to-[#181A1C]"
                />
              </div>
            </div>
            <div className="mt-2 rounded-md border border-white/[0.06] bg-[#232629] px-2.5 py-1.5 text-[10px] text-[#C8CDD5]">
              {isEl
                ? "Πάτα «More >» κάτω στο αριστερό μενού για να βρεις τον MorpiceServer"
                : "Select 'More >' in the left rail to find MorpiceServer"}
            </div>
          </div>
        </div>
      );

    case "tv-pin-2":
      return (
        <div className="flex min-h-[225px] sm:min-h-[268px] w-full bg-[#181A1C] text-left">
          <div className="w-[48%] sm:w-[44%] shrink-0 border-r border-white/[0.08] bg-[#1F2226] p-2.5">
            <div className="mb-2 flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-wider text-[#E5A00D]">
              <PlexGlyph name="chevron-left" className="h-3 w-3" />
              <span className="truncate">MorpiceServer</span>
            </div>
            <div className="space-y-1.5 text-[11px]">
              <div className="flex items-center justify-between rounded-md bg-[#2D3035] px-2 py-1.5 font-bold text-white border border-[#E5A00D]/50">
                <span className="flex items-center gap-1.5 truncate">
                  <PlexGlyph name="film" className="h-3.5 w-3.5 text-[#E5A00D]" />
                  <span>{isEl ? "Ταινίες" : "Movies"}</span>
                </span>
                <PlexGlyph name="dots" className="h-3.5 w-3.5 text-[#E5A00D]" />
              </div>
              <div className="flex items-center justify-between rounded-md bg-[#232629] px-2 py-1.5 text-[#C8CDD5]">
                <span className="flex items-center gap-1.5 truncate">
                  <PlexGlyph name="tv" className="h-3.5 w-3.5 text-[#9EA4AE]" />
                  <span>{isEl ? "Σειρές" : "TV Shows"}</span>
                </span>
                <PlexGlyph name="dots" className="h-3.5 w-3.5 text-[#7A808A]" />
              </div>
              <div className="flex items-center justify-between rounded-md px-2 py-1.5 text-[#8A9099]">
                <span className="flex items-center gap-1.5 truncate">
                  <PlexGlyph name="sparkle" className="h-3.5 w-3.5" />
                  <span>Anime</span>
                </span>
              </div>
            </div>
          </div>

          {/* TV Context Menu Popup */}
          <div className="flex min-w-0 flex-1 flex-col justify-center p-3">
            <div className="rounded-xl border border-white/[0.12] bg-[#232629] p-2.5 shadow-2xl space-y-1.5">
              <p className="px-1.5 text-[10px] font-semibold text-[#9EA4AE]">
                {isEl ? "Ταινίες · Επιλογές" : "Movies · Options"}
              </p>
              <FocusRing rounded="rounded-lg" badge="OK">
                <div className="flex items-center gap-2 rounded-lg bg-[#E5A00D] px-2.5 py-2 text-[11.5px] font-extrabold text-[#181A1C]">
                  <PlexGlyph name="pin" className="h-3.5 w-3.5 shrink-0" filled />
                  <span className="truncate">Pin to Sidebar</span>
                </div>
              </FocusRing>
              <div className="rounded-lg px-2.5 py-1 text-[10.5px] text-[#9EA4AE]">
                Reorder
              </div>
            </div>
          </div>
        </div>
      );

    case "tv-pin-3":
      return (
        <div className="flex min-h-[225px] sm:min-h-[268px] w-full bg-[#181A1C] text-left">
          <TvLeftRail activeItem="movies" showPinnedLibraries={true} lang={lang} />
          <div className="flex min-w-0 flex-1 flex-col justify-between p-3">
            <div>
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-bold text-white">
                  {isEl ? "Καρφιτσωμένα στην Αρχική!" : "Pinned on Home!"}
                </span>
                <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[9.5px] font-bold text-emerald-300">
                  <PlexGlyph name="check" className="h-3 w-3" />
                  {isEl ? "Καρφιτσωμένο" : "Pinned"}
                </span>
              </div>
              <div className="mt-2 grid grid-cols-3 gap-2">
                <MiniPoster
                  title="Dune 2"
                  meta={isEl ? "Ταινίες" : "Movies"}
                  gradient="bg-gradient-to-br from-[#7c4b21] to-[#181A1C]"
                />
                <MiniPoster
                  title="Severance"
                  meta={isEl ? "Σειρές" : "Series"}
                  gradient="bg-gradient-to-br from-[#1f4d57] to-[#181A1C]"
                />
                <MiniPoster
                  title="The Last of Us"
                  meta={isEl ? "Σειρές" : "Series"}
                  gradient="bg-gradient-to-br from-[#37522f] to-[#181A1C]"
                />
              </div>
            </div>
            <div className="mt-2 rounded-md bg-[#232629] px-2.5 py-1.5 text-[10px] text-[#C8CDD5]">
              {isEl
                ? "Ταινίες & Σειρές του Morpice είναι πλέον 1 πάτημα μακριά."
                : "Morpice Movies & TV Shows are now always one click away."}
            </div>
          </div>
        </div>
      );

    // ------------------------------------------------------------------------
    // GUIDE 3: FAVORITE LIBRARIES — MOBILE (2025/2026 NEW PLEX EXPERIENCE)
    // ------------------------------------------------------------------------
    case "mobile-pin-1":
      return (
        <div className="flex min-h-[345px] w-full flex-col justify-between bg-[#181A1C] text-left">
          <div>
            <MobileStatusBar />
            <MobileHeader />

            <div className="space-y-2.5 px-3 pt-1">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-bold text-white">Home</span>
                <span className="rounded-full bg-[#232629] px-2 py-0.5 text-[9px] text-[#9EA4AE]">
                  2025/2026 Plex App
                </span>
              </div>

              <div className="grid grid-cols-3 gap-1.5 opacity-75">
                <MiniPoster
                  title="Dune 2"
                  meta="Morpice"
                  gradient="bg-gradient-to-br from-[#7c4b21] to-[#181A1C]"
                  progress={60}
                />
                <MiniPoster
                  title="Severance"
                  meta="Morpice"
                  gradient="bg-gradient-to-br from-[#1f4d57] to-[#181A1C]"
                  progress={25}
                />
                <MiniPoster
                  title="Shōgun"
                  meta="Morpice"
                  gradient="bg-gradient-to-br from-[#5c2c2c] to-[#181A1C]"
                />
              </div>

              <div className="rounded-xl border border-[#E5A00D]/30 bg-[#232629] p-2.5 text-[10.5px] text-[#C8CDD5]">
                {isEl
                  ? "Πάτα «Libraries» στην κάτω μπάρα (ή κράτα το πατημένο για γρήγορη εναλλαγή)."
                  : "Tap 'Libraries' in the bottom bar (or long-press it to jump straight to favorites)."}
              </div>
            </div>
          </div>

          <MobileBottomNav activeTab="libraries" highlightTab="libraries" badge={tapBadge} />
        </div>
      );

    case "mobile-pin-2":
      return (
        <div className="flex min-h-[345px] w-full flex-col justify-between bg-[#181A1C] text-left">
          <div>
            <MobileStatusBar />
            {/* Libraries Picker Header */}
            <div className="flex items-center justify-between border-b border-white/[0.08] bg-[#1F2226] px-3 py-2">
              <span className="flex items-center gap-1 text-[12px] font-bold text-white">
                <span>Libraries</span>
                <PlexGlyph name="chevron-down" className="h-3.5 w-3.5 text-[#E5A00D]" />
              </span>
              <span className="rounded-full bg-[#2D3035] px-2 py-0.5 text-[10px] font-semibold text-[#E5A00D]">
                All Libraries
              </span>
            </div>

            <div className="space-y-2 p-3">
              <div className="flex items-center justify-between">
                <span className="text-[9.5px] font-bold uppercase tracking-wider text-[#9EA4AE]">
                  MorpiceServer
                </span>
                <span className="text-[9px] text-[#E5A00D] font-semibold">
                  {isEl ? "Αγαπημένα (♥)" : "Favorite (♥)"}
                </span>
              </div>

              <FocusRing rounded="rounded-xl" badge={tapBadge}>
                <div className="flex items-center justify-between rounded-xl bg-[#2D3035] px-3 py-2.5">
                  <div className="flex items-center gap-2.5">
                    <PlexGlyph name="film" className="h-4 w-4 text-[#E5A00D]" />
                    <span className="text-[12px] font-bold text-white">
                      {isEl ? "Ταινίες (Movies)" : "Movies"}
                    </span>
                  </div>
                  <PlexGlyph name="heart" className="h-4 w-4 text-[#E5A00D]" filled />
                </div>
              </FocusRing>

              <FocusRing rounded="rounded-xl">
                <div className="flex items-center justify-between rounded-xl bg-[#2D3035] px-3 py-2.5">
                  <div className="flex items-center gap-2.5">
                    <PlexGlyph name="tv" className="h-4 w-4 text-[#E5A00D]" />
                    <span className="text-[12px] font-bold text-white">
                      {isEl ? "Σειρές (TV Shows)" : "TV Shows"}
                    </span>
                  </div>
                  <PlexGlyph name="heart" className="h-4 w-4 text-[#E5A00D]" filled />
                </div>
              </FocusRing>

              <div className="flex items-center justify-between rounded-xl bg-[#232629] px-3 py-2 text-[#8A9099]">
                <div className="flex items-center gap-2.5">
                  <PlexGlyph name="sparkle" className="h-3.5 w-3.5" />
                  <span className="text-[11px]">Anime</span>
                </div>
                <PlexGlyph name="heart" className="h-3.5 w-3.5" />
              </div>
            </div>
          </div>

          <MobileBottomNav activeTab="libraries" />
        </div>
      );

    // ------------------------------------------------------------------------
    // GUIDE 3: PIN LIBRARIES — WEB / DESKTOP
    // ------------------------------------------------------------------------
    case "web-pin-1":
      return (
        <div className="flex min-h-[225px] sm:min-h-[268px] w-full flex-col bg-[#181A1C] text-left">
          <WebTopBar />
          <div className="flex flex-1">
            {/* Web Left Sidebar with More > expanded */}
            <div className="w-[46%] sm:w-[40%] shrink-0 border-r border-white/[0.08] bg-[#1D2024] p-2 space-y-1 text-[10.5px]">
              <div className="flex items-center gap-1.5 px-2 py-1 text-[#9EA4AE]">
                <PlexGlyph name="home" className="h-3 w-3" />
                <span>Home</span>
              </div>
              <div className="flex items-center justify-between rounded bg-[#232629] px-2 py-1 font-semibold text-[#C8CDD5]">
                <span className="flex items-center gap-1.5">
                  <PlexGlyph name="more" className="h-3 w-3 text-[#E5A00D]" />
                  <span>More</span>
                </span>
                <PlexGlyph name="chevron-down" className="h-3 w-3 text-[#E5A00D]" />
              </div>
              <p className="px-2 pt-1 text-[9px] font-bold uppercase tracking-wider text-[#7A808A]">
                MorpiceServer
              </p>
              <div className="flex items-center justify-between rounded bg-[#2D3035] px-2 py-1.5 font-bold text-white border border-[#E5A00D]/50">
                <span className="flex items-center gap-1.5 truncate">
                  <PlexGlyph name="film" className="h-3 w-3 text-[#E5A00D]" />
                  <span>{isEl ? "Ταινίες" : "Movies"}</span>
                </span>
                <PlexGlyph name="dots" className="h-3.5 w-3.5 text-[#E5A00D]" />
              </div>
              <div className="flex items-center justify-between px-2 py-1 text-[#B8BEC7]">
                <span className="flex items-center gap-1.5 truncate">
                  <PlexGlyph name="tv" className="h-3 w-3" />
                  <span>{isEl ? "Σειρές" : "TV Shows"}</span>
                </span>
                <PlexGlyph name="dots" className="h-3 w-3 text-[#7A808A]" />
              </div>
            </div>

            {/* Pin Menu Popover */}
            <div className="flex min-w-0 flex-1 flex-col justify-center p-3">
              <div className="max-w-[195px] rounded-xl border border-white/[0.12] bg-[#232629] p-2 shadow-2xl space-y-1">
                <FocusRing rounded="rounded-md" badge={tapBadge}>
                  <div className="flex items-center gap-2 rounded-md bg-[#E5A00D] px-2.5 py-1.5 text-[11px] font-extrabold text-[#181A1C]">
                    <PlexGlyph name="pin" className="h-3.5 w-3.5" filled />
                    <span>Pin</span>
                  </div>
                </FocusRing>
                <div className="px-2.5 py-1 text-[10px] text-[#9EA4AE]">Reorder</div>
                <div className="px-2.5 py-1 text-[10px] text-[#9EA4AE]">Scan Library</div>
              </div>
            </div>
          </div>
        </div>
      );
    default:
      return null;
  }
}
