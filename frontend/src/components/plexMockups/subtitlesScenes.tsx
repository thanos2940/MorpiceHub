import type { GuideLang, PlexSceneId } from "../../data/guidesTypes";
import {
  PlexGlyph,
  FocusRing,
  MobileStatusBar,
  WebTopBar,
} from "./primitives";

export interface SceneRendererProps {
  scene: PlexSceneId;
  lang: GuideLang;
}

export default function SubtitlesScenes({ scene, lang }: SceneRendererProps) {
  const isEl = lang === "el";
  const tapBadge = isEl ? "Πάτα" : "Tap";
  const selectBadge = isEl ? "Διάλεξε" : "Select";
  const bestBadge = isEl ? "Ιδανικό" : "BEST";

  switch (scene) {

    // ------------------------------------------------------------------------
    // GUIDE 2: SUBTITLES & BURN SUBTITLES — SMART TV
    // ------------------------------------------------------------------------
    case "tv-subtitles-1":
      return (
        <div className="flex min-h-[225px] sm:min-h-[268px] w-full flex-col justify-between bg-gradient-to-b from-[#131820] via-[#181A1C] to-[#0D0E10] p-3 text-left">
          {/* Top Video Title Overlay */}
          <div className="flex items-center justify-between">
            <div>
              <p className="text-[11.5px] font-bold text-white">Dune: Part Two</p>
              <p className="text-[9.5px] text-[#9EA4AE]">1080p · Direct Play</p>
            </div>
            <span className="rounded-full bg-emerald-500/15 border border-emerald-500/30 px-2 py-0.5 text-[9.5px] font-bold text-emerald-300">
              Direct Play
            </span>
          </div>

          {/* Cinematic Frame + Sample Greek Subtitle */}
          <div className="my-3 flex flex-col items-center justify-center">
            <div className="rounded bg-black/75 px-3 py-1 text-center text-[11px] font-semibold text-white shadow">
              «Πρέπει να φύγουμε πριν ξημερώσει.»
            </div>
          </div>

          {/* Plex TV Player OSD Bar */}
          <div className="rounded-xl border border-white/[0.08] bg-[#181A1C]/95 p-2.5">
            <div className="flex items-center gap-2 text-[9.5px] text-[#9EA4AE]">
              <span>18:42</span>
              <div className="h-1 flex-1 overflow-hidden rounded-full bg-[#3A3F47]">
                <div className="h-full w-1/3 rounded-full bg-[#E5A00D]" />
              </div>
              <span>2:46:00</span>
            </div>
            <div className="mt-2 flex items-center justify-between">
              <div className="flex items-center gap-2 text-[#C8CDD5]">
                <span className="flex h-6 w-6 items-center justify-center rounded-full bg-white/10">
                  <PlexGlyph name="play" className="h-3 w-3" />
                </span>
                <span className="text-[10px] text-[#9EA4AE]">Audio: EN 5.1</span>
              </div>
              <div className="flex items-center gap-2">
                <span className="flex h-6 w-6 items-center justify-center rounded-md bg-[#2D3035] text-[#C8CDD5]">
                  <PlexGlyph name="audio" className="h-3.5 w-3.5" />
                </span>
                <FocusRing rounded="rounded-md" badge={selectBadge}>
                  <span className="flex h-7 w-8 items-center justify-center rounded-md bg-[#E5A00D] text-[#181A1C]">
                    <PlexGlyph name="cc" className="h-4 w-4" />
                  </span>
                </FocusRing>
                <span className="flex h-6 w-6 items-center justify-center rounded-md bg-[#2D3035] text-[#C8CDD5]">
                  <PlexGlyph name="gear" className="h-3.5 w-3.5" />
                </span>
              </div>
            </div>
          </div>
        </div>
      );

    case "tv-subtitles-2":
      return (
        <div className="flex min-h-[225px] sm:min-h-[268px] w-full flex-col justify-between bg-[#141618] p-3 text-left">
          <div className="flex items-center justify-between border-b border-white/[0.08] pb-2">
            <div className="flex items-center gap-2">
              <span className="rounded-md bg-[#E5A00D]/20 px-2 py-0.5 text-[11px] font-bold text-[#E5A00D]">
                Subtitles
              </span>
              <span className="rounded-md px-2 py-0.5 text-[11px] font-medium text-[#9EA4AE]">
                Audio (EAC3 5.1)
              </span>
            </div>
            <span className="text-[9.5px] text-[#9EA4AE]">Plex Player</span>
          </div>

          <div className="my-2 space-y-1.5">
            <FocusRing rounded="rounded-lg" badge={bestBadge}>
              <div className="flex items-center justify-between rounded-lg bg-[#2D3035] px-2.5 py-2 text-[11px]">
                <div className="flex min-w-0 items-center gap-2">
                  <PlexGlyph name="check" className="h-3.5 w-3.5 shrink-0 text-[#E5A00D]" />
                  <span className="truncate font-bold text-white">
                    Ελληνικά (Greek · SRT External)
                  </span>
                </div>
                <span className="ml-1 shrink-0 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[9px] font-bold text-emerald-300">
                  Direct Play
                </span>
              </div>
            </FocusRing>

            <div className="flex items-center justify-between rounded-lg bg-[#232629]/70 px-2.5 py-1.5 text-[10.5px] text-[#8A9099]">
              <span className="truncate">Ελληνικά (Greek · PGS Image)</span>
              <span className="ml-1 shrink-0 rounded bg-rose-500/15 px-1.5 py-0.5 text-[9px] font-semibold text-rose-300">
                {isEl ? "Κολλήματα" : "Burn / Lag"}
              </span>
            </div>

            <div className="flex items-center justify-between rounded-lg bg-[#232629]/70 px-2.5 py-1.5 text-[10.5px] text-[#9EA4AE]">
              <span>English (SRT)</span>
            </div>

            <div className="flex items-center justify-between rounded-lg border border-dashed border-white/15 bg-[#1F2226] px-2.5 py-1.5 text-[10.5px] text-[#C8CDD5]">
              <span className="flex items-center gap-1.5">
                <PlexGlyph name="search" className="h-3 w-3 text-[#E5A00D]" />
                <span>Search for Subtitles…</span>
              </span>
              <span className="text-[9px] font-semibold text-[#E5A00D]">OpenSubtitles</span>
            </div>
          </div>
        </div>
      );

    case "tv-subtitles-3":
      return (
        <div className="flex min-h-[225px] sm:min-h-[268px] w-full bg-[#181A1C] text-left">
          <div className="w-[36%] sm:w-[32%] shrink-0 border-r border-white/[0.08] bg-[#1F2226] p-2">
            <div className="mb-2 flex items-center gap-1.5 px-1.5 text-[11px] font-bold text-white">
              <PlexGlyph name="gear" className="h-3.5 w-3.5 text-[#E5A00D]" />
              <span>Settings</span>
            </div>
            <div className="space-y-1 text-[10.5px]">
              {["Video Quality", "Subtitles", "Audio", "Advanced"].map((item) => (
                <div
                  key={item}
                  className={`truncate rounded-md px-2 py-1.5 ${
                    item === "Subtitles"
                      ? "bg-[#2D3035] font-bold text-[#E5A00D] border-l-2 border-[#E5A00D]"
                      : "text-[#9EA4AE]"
                  }`}
                >
                  {item}
                </div>
              ))}
            </div>
          </div>

          <div className="flex min-w-0 flex-1 flex-col justify-between p-3">
            <div>
              <p className="text-[11px] font-bold uppercase tracking-wider text-[#9EA4AE]">
                Subtitles · Burn Subtitles
              </p>
              <div className="mt-2 space-y-1.5">
                <div className="flex items-center justify-between rounded-lg bg-[#232629] px-2.5 py-1.5 text-[10.5px] text-[#9EA4AE]">
                  <span>Automatic</span>
                </div>

                <FocusRing rounded="rounded-lg" badge="OK">
                  <div className="flex items-center justify-between rounded-lg bg-[#E5A00D] px-2.5 py-2 text-[#181A1C]">
                    <div className="min-w-0">
                      <p className="truncate text-[11.5px] font-extrabold">Only Image Formats</p>
                      <p className="truncate text-[9px] font-semibold text-[#181A1C]/80">
                        {isEl ? "Οι SRT παίζουν Direct Play!" : "Text SRT stays Direct Play!"}
                      </p>
                    </div>
                    <PlexGlyph name="check" className="h-4 w-4 shrink-0" />
                  </div>
                </FocusRing>

                <div className="flex items-center justify-between rounded-lg bg-[#232629]/60 px-2.5 py-1.5 text-[10.5px] text-[#7A808A]">
                  <span>Always</span>
                  <span className="text-[9px] text-rose-300">Transcode</span>
                </div>
              </div>
            </div>
          </div>
        </div>
      );

    // ------------------------------------------------------------------------
    // GUIDE 2: SUBTITLES — MOBILE (2025/2026 NEW PLEX EXPERIENCE)
    // ------------------------------------------------------------------------
    case "mobile-subtitles-1":
      return (
        <div className="flex min-h-[345px] w-full flex-col justify-between bg-[#141618] text-left">
          <MobileStatusBar />
          {/* Video Player Viewport */}
          <div className="mx-3 my-auto space-y-2.5">
            <div className="relative flex aspect-video w-full flex-col justify-between overflow-hidden rounded-xl border border-white/[0.08] bg-gradient-to-b from-[#1a222d] via-[#13171d] to-black p-2.5">
              <div className="flex items-center justify-between text-[10px]">
                <span className="font-bold text-white truncate">Dune: Part Two</span>
                <span className="rounded bg-emerald-500/20 px-1.5 py-0.5 text-[8.5px] font-bold text-emerald-300">
                  Direct Play
                </span>
              </div>
              <div className="mx-auto rounded bg-black/80 px-2 py-0.5 text-[9.5px] font-semibold text-white">
                «Πρέπει να φύγουμε πριν ξημερώσει.»
              </div>
              <div className="space-y-1.5">
                <div className="h-1 w-full rounded-full bg-white/20">
                  <div className="h-full w-2/5 rounded-full bg-[#E5A00D]" />
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-[9px] text-white/75">24:10 / 2:46:00</span>
                  <div className="flex items-center gap-1.5">
                    <FocusRing rounded="rounded-md" badge={tapBadge}>
                      <span className="flex h-6 w-7 items-center justify-center rounded-md bg-[#E5A00D] text-[#181A1C]">
                        <PlexGlyph name="cc" className="h-3.5 w-3.5" />
                      </span>
                    </FocusRing>
                    <span className="flex h-6 w-6 items-center justify-center rounded-md bg-white/15 text-white">
                      <PlexGlyph name="gear" className="h-3 w-3" />
                    </span>
                  </div>
                </div>
              </div>
            </div>

            <div className="rounded-xl border border-white/[0.06] bg-[#232629] p-2.5 text-[10.5px] text-[#C8CDD5]">
              {isEl
                ? "Πάτα μία φορά στην οθόνη όσο παίζει το βίντεο → εικονίδιο Υποτίτλων (CC) ή Ρυθμίσεις (⚙)"
                : "Tap once on the video while playing → Subtitles (CC) or Settings (⚙) icon"}
            </div>
          </div>
          <div className="h-3" />
        </div>
      );

    case "mobile-subtitles-2":
      return (
        <div className="flex min-h-[345px] w-full flex-col justify-between bg-[#141618] text-left">
          <div>
            <MobileStatusBar />
            <div className="mx-3 mt-1 h-16 rounded-xl bg-gradient-to-b from-[#1f2630] to-[#111315] border border-white/[0.06] flex items-center justify-center text-[10px] text-[#9EA4AE]">
              Dune: Part Two · 24:10
            </div>
          </div>

          {/* Native 2025/2026 Mobile Bottom Sheet */}
          <div className="mt-2 flex-1 rounded-t-2xl border-t border-white/[0.12] bg-[#232629] p-3">
            <div className="mx-auto mb-2 h-1 w-9 rounded-full bg-white/20" />
            <div className="flex items-center justify-between pb-2 border-b border-white/[0.08]">
              <span className="text-[12px] font-bold text-white">Subtitles</span>
              <span className="text-[10px] font-semibold text-[#E5A00D]">Offset: 0.0s</span>
            </div>

            <div className="mt-2 space-y-1.5">
              <FocusRing rounded="rounded-xl" badge="SRT">
                <div className="flex items-center justify-between rounded-xl bg-[#2D3035] px-3 py-2 text-[11.5px]">
                  <span className="font-bold text-white">Ελληνικά (SRT)</span>
                  <PlexGlyph name="check" className="h-4 w-4 text-[#E5A00D]" />
                </div>
              </FocusRing>

              <div className="flex items-center justify-between rounded-xl bg-[#1C1E22] px-3 py-2 text-[11px] text-[#9EA4AE]">
                <span>English (SRT)</span>
              </div>

              <div className="flex items-center justify-between rounded-xl bg-[#1C1E22] px-3 py-2 text-[11px] text-[#9EA4AE]">
                <span>None</span>
              </div>

              <div className="flex items-center justify-between rounded-xl border border-dashed border-white/15 px-3 py-2 text-[11px] text-[#C8CDD5]">
                <span className="flex items-center gap-1.5">
                  <PlexGlyph name="search" className="h-3.5 w-3.5 text-[#E5A00D]" />
                  <span>Search OpenSubtitles…</span>
                </span>
              </div>
            </div>
          </div>
        </div>
      );

    case "mobile-subtitles-3":
      return (
        <div className="flex min-h-[345px] w-full flex-col justify-between bg-[#181A1C] text-left">
          <div>
            <MobileStatusBar />
            <div className="flex items-center gap-2 border-b border-white/[0.08] bg-[#1F2226] px-3 py-2">
              <PlexGlyph name="chevron-left" className="h-4 w-4 text-[#E5A00D]" />
              <span className="text-[12px] font-bold text-white">Settings · Subtitles</span>
            </div>

            <div className="space-y-2 p-3">
              <p className="text-[9.5px] font-bold uppercase tracking-wider text-[#9EA4AE]">
                Subtitle Rendering
              </p>

              <FocusRing rounded="rounded-xl" badge={selectBadge}>
                <div className="rounded-xl bg-[#2D3035] p-3">
                  <div className="flex items-center justify-between">
                    <span className="text-[11px] font-semibold text-[#C8CDD5]">Burn Subtitles</span>
                    <PlexGlyph name="check" className="h-4 w-4 text-[#E5A00D]" />
                  </div>
                  <p className="mt-0.5 text-[13px] font-extrabold text-[#E5A00D]">
                    Only Image Formats
                  </p>
                  <p className="mt-0.5 text-[9.5px] text-[#9EA4AE]">
                    {isEl
                      ? "Αποτρέπει άσκοπο transcoding σε SRT υπότιτλους"
                      : "Prevents unnecessary transcoding on SRT text subs"}
                  </p>
                </div>
              </FocusRing>

              <div className="flex items-center justify-between rounded-xl bg-[#232629] px-3 py-2.5 text-[11px] text-[#C8CDD5]">
                <span>Subtitle Size</span>
                <span className="font-semibold text-[#9EA4AE]">Normal</span>
              </div>

              <div className="flex items-center justify-between rounded-xl bg-[#232629] px-3 py-2.5 text-[11px] text-[#C8CDD5]">
                <span>Subtitle Language</span>
                <span className="font-semibold text-[#E5A00D]">Greek</span>
              </div>
            </div>
          </div>
          <div className="mx-3 mb-2.5 rounded-lg bg-[#232629] px-2.5 py-1.5 text-center text-[9.5px] text-[#9EA4AE]">
            {isEl
              ? "Προφίλ → Settings → Subtitles"
              : "Profile Avatar → Settings → Subtitles"}
          </div>
        </div>
      );

    // ------------------------------------------------------------------------
    // GUIDE 2: SUBTITLES — WEB / DESKTOP
    // ------------------------------------------------------------------------
    case "web-subtitles-1":
      return (
        <div className="flex min-h-[225px] sm:min-h-[268px] w-full flex-col justify-between bg-gradient-to-b from-[#131820] via-[#181A1C] to-[#0D0E10] p-3 text-left">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-bold text-white">Dune: Part Two</span>
            <span className="rounded bg-[#2D3035] px-2 py-0.5 text-[9.5px] text-[#C8CDD5]">
              Plex Desktop / Web
            </span>
          </div>

          {/* Floating Subtitle Popover anchored above [CC] */}
          <div className="my-2 flex justify-end">
            <div className="w-[215px] max-w-full sm:w-[240px] rounded-xl border border-white/[0.12] bg-[#232629] p-2 shadow-2xl space-y-1">
              <div className="flex items-center justify-between border-b border-white/[0.08] px-1.5 pb-1 text-[10px] font-bold text-[#9EA4AE]">
                <span>Subtitles</span>
                <span>Greek</span>
              </div>
              <FocusRing rounded="rounded-md" badge="SRT">
                <div className="flex items-center justify-between rounded-md bg-[#E5A00D] px-2 py-1.5 text-[11px] font-bold text-[#181A1C]">
                  <span className="truncate">Ελληνικά (SRT)</span>
                  <PlexGlyph name="check" className="h-3.5 w-3.5 shrink-0" />
                </div>
              </FocusRing>
              <div className="rounded-md px-2 py-1 text-[10.5px] text-[#9EA4AE]">English (SRT)</div>
              <div className="flex items-center gap-1.5 rounded-md px-2 py-1 text-[10.5px] text-[#C8CDD5]">
                <PlexGlyph name="search" className="h-3 w-3 text-[#E5A00D]" />
                <span>More… (Search)</span>
              </div>
            </div>
          </div>

          {/* Bottom Control Bar */}
          <div className="flex items-center gap-2 rounded-lg bg-[#1F2226]/95 border border-white/[0.08] px-2.5 py-1.5">
            <PlexGlyph name="play" className="h-3 w-3 text-white" />
            <div className="h-1 flex-1 rounded-full bg-[#3A3F47]">
              <div className="h-full w-1/3 rounded-full bg-[#E5A00D]" />
            </div>
            <span className="flex h-6 w-7 items-center justify-center rounded bg-[#E5A00D]/20 text-[#E5A00D] border border-[#E5A00D]/50">
              <PlexGlyph name="cc" className="h-3.5 w-3.5" />
            </span>
            <PlexGlyph name="sliders" className="h-3.5 w-3.5 text-[#9EA4AE]" />
          </div>
        </div>
      );

    case "web-subtitles-2":
      return (
        <div className="flex min-h-[225px] sm:min-h-[268px] w-full flex-col bg-[#181A1C] text-left">
          <WebTopBar />
          <div className="flex flex-1">
            <div className="w-[35%] sm:w-[30%] shrink-0 border-r border-white/[0.08] bg-[#1D2024] p-2 text-[10px] sm:text-[10.5px]">
              <p className="px-2 pb-1 text-[9px] font-bold uppercase tracking-wider text-[#7A808A]">
                Plex Web
              </p>
              <div className="space-y-0.5">
                <div className="rounded px-2 py-1 text-[#9EA4AE]">General</div>
                <div className="rounded px-2 py-1 text-[#9EA4AE]">Quality</div>
                <div className="rounded bg-[#2D3035] px-2 py-1.5 font-bold text-[#E5A00D] border-l-2 border-[#E5A00D]">
                  Player
                </div>
                <div className="rounded px-2 py-1 text-[#9EA4AE]">Debug</div>
              </div>
            </div>

            <div className="flex min-w-0 flex-1 flex-col justify-between p-3">
              <div className="space-y-2">
                <p className="text-[11px] font-bold text-white border-b border-white/[0.08] pb-1">
                  Player · Subtitles
                </p>

                <div>
                  <label className="block text-[9.5px] font-semibold uppercase tracking-wide text-[#9EA4AE] mb-1">
                    Burn Subtitles
                  </label>
                  <FocusRing rounded="rounded-md" badge={selectBadge}>
                    <div className="flex items-center justify-between rounded-md bg-[#2D3035] px-2.5 py-1.5 text-[11px] font-bold text-[#E5A00D]">
                      <span className="truncate">Only Image Formats</span>
                      <PlexGlyph name="chevron-down" className="h-3.5 w-3.5 shrink-0" />
                    </div>
                  </FocusRing>
                </div>

                <div className="flex items-center justify-between rounded-md bg-[#232629] px-2.5 py-1.5 text-[10.5px] text-[#C8CDD5]">
                  <span>Subtitle Size</span>
                  <span className="text-[#9EA4AE]">Normal</span>
                </div>
              </div>

              <div className="mt-2.5 flex justify-end">
                <span className="rounded-md bg-[#E5A00D] px-3 py-1 text-[10.5px] font-extrabold text-[#181A1C]">
                  Save Changes
                </span>
              </div>
            </div>
          </div>
        </div>
      );
    default:
      return null;
  }
}
