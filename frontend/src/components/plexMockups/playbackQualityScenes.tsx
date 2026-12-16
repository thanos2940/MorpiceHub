import type { GuideLang, PlexSceneId } from "../../data/guidesTypes";
import {
  PlexWordmark,
  PlexGlyph,
  PlexToggle,
  PlexCheckbox,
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

export default function PlaybackQualityScenes({ scene, lang }: SceneRendererProps) {
  const isEl = lang === "el";
  const tapBadge = isEl ? "Πάτα" : "Tap";
  const selectBadge = isEl ? "Διάλεξε" : "Select";

  switch (scene) {
    // ------------------------------------------------------------------------
    // GUIDE 1: PLAYBACK QUALITY — SMART TV
    // ------------------------------------------------------------------------
    case "tv-quality-1":
      return (
        <div className="flex min-h-[225px] sm:min-h-[268px] w-full bg-[#181A1C] text-left">
          <TvLeftRail activeItem="home" highlightItem="settings" badge={selectBadge} lang={lang} />
          <div className="flex min-w-0 flex-1 flex-col justify-between bg-gradient-to-br from-[#232629] via-[#181A1C] to-[#141618] p-3">
            <div>
              <div className="flex items-center justify-between">
                <span className="text-[10px] font-semibold uppercase tracking-wider text-[#9EA4AE]">
                  Continue Watching
                </span>
                <span className="rounded bg-[#2D3035] px-1.5 py-0.5 text-[9px] font-semibold text-[#E5A00D]">
                  MorpiceServer
                </span>
              </div>
              <div className="mt-2 grid grid-cols-3 gap-2">
                <MiniPoster
                  title="Dune: Part Two"
                  meta="1080p · 42m"
                  gradient="bg-gradient-to-br from-[#7c4b21] via-[#3a2415] to-[#181A1C]"
                  progress={65}
                />
                <MiniPoster
                  title="Severance"
                  meta="S02 · E04"
                  gradient="bg-gradient-to-br from-[#1f4d57] via-[#172c36] to-[#181A1C]"
                  progress={35}
                />
                <MiniPoster
                  title="Oppenheimer"
                  meta="4K · 1h 12m"
                  gradient="bg-gradient-to-br from-[#8c3a1d] via-[#3b1c14] to-[#181A1C]"
                  progress={80}
                />
              </div>
            </div>
            <div className="mt-2.5 flex items-center gap-1.5 rounded-md border border-white/[0.06] bg-[#232629]/90 px-2.5 py-1.5 text-[10px] text-[#C8CDD5]">
              <PlexGlyph name="gear" className="h-3 w-3 shrink-0 text-[#E5A00D]" />
              <span className="truncate">
                {isEl
                  ? "Αριστερό μενού → Settings (κάτω κάτω)"
                  : "Left sidebar → Settings (at the bottom)"}
              </span>
            </div>
          </div>
        </div>
      );

    case "tv-quality-2":
      return (
        <div className="flex min-h-[225px] sm:min-h-[268px] w-full bg-[#181A1C] text-left">
          {/* TV Settings Left Category Rail */}
          <div className="w-[36%] sm:w-[33%] shrink-0 border-r border-white/[0.08] bg-[#1F2226] p-2">
            <div className="mb-2 flex items-center gap-1.5 px-1.5 text-[11px] font-bold text-white">
              <PlexGlyph name="gear" className="h-3.5 w-3.5 text-[#E5A00D]" />
              <span>Settings</span>
            </div>
            <div className="space-y-1 text-[10.5px]">
              {["Account", "Experience", "Video Quality", "Subtitles", "Audio", "Advanced"].map(
                (item) => {
                  const active = item === "Video Quality";
                  return (
                    <div
                      key={item}
                      className={`truncate rounded-md px-2 py-1.5 ${
                        active
                          ? "bg-[#2D3035] font-bold text-[#E5A00D] border-l-2 border-[#E5A00D]"
                          : "text-[#9EA4AE]"
                      }`}
                    >
                      {item}
                    </div>
                  );
                }
              )}
            </div>
          </div>

          {/* TV Settings Right Detail Pane */}
          <div className="flex min-w-0 flex-1 flex-col justify-between p-3">
            <div>
              <p className="text-[11px] font-bold uppercase tracking-wider text-[#9EA4AE]">
                Video Quality
              </p>
              <div className="mt-2 space-y-1.5">
                <div className="flex items-center justify-between rounded-lg bg-[#232629] px-2.5 py-2 text-[11px]">
                  <span className="truncate text-[#C8CDD5]">Auto Adjust Quality</span>
                  <PlexToggle on={false} />
                </div>

                <FocusRing rounded="rounded-lg" badge={selectBadge}>
                  <div className="flex items-center justify-between rounded-lg bg-[#2D3035] px-2.5 py-2 text-[11px]">
                    <span className="truncate font-bold text-white">Remote Streaming</span>
                    <span className="ml-1 flex shrink-0 items-center gap-1 font-bold text-[#E5A00D]">
                      <span>2 Mbps</span>
                      <PlexGlyph name="chevron-right" className="h-3 w-3" />
                    </span>
                  </div>
                </FocusRing>

                <div className="flex items-center justify-between rounded-lg bg-[#232629] px-2.5 py-2 text-[11px]">
                  <span className="truncate text-[#C8CDD5]">Home Streaming</span>
                  <span className="shrink-0 font-semibold text-[#9EA4AE]">Maximum</span>
                </div>

                <div className="flex items-center justify-between rounded-lg bg-[#232629] px-2.5 py-2 text-[10.5px]">
                  <span className="truncate text-[#C8CDD5]">Play smaller videos at original</span>
                  <PlexToggle on={true} />
                </div>
              </div>
            </div>
          </div>
        </div>
      );

    case "tv-quality-3":
      return (
        <div className="flex min-h-[225px] sm:min-h-[268px] w-full bg-[#181A1C] text-left">
          <div className="hidden sm:flex w-[32%] shrink-0 flex-col justify-between border-r border-white/[0.08] bg-[#1F2226] p-2.5">
            <div>
              <p className="text-[10px] font-bold uppercase tracking-wider text-[#9EA4AE]">
                Video Quality
              </p>
              <div className="mt-2 space-y-1.5 text-[10.5px]">
                <div className="rounded-md bg-[#2D3035] px-2 py-1.5 font-semibold text-[#E5A00D]">
                  Remote Streaming
                </div>
                <div className="flex items-center justify-between px-2 py-1 text-[#9EA4AE]">
                  <span>Auto Adjust</span>
                  <span className="font-semibold text-[#C8CDD5]">Off</span>
                </div>
                <div className="flex items-center justify-between px-2 py-1 text-[#9EA4AE]">
                  <span>Smaller at Orig.</span>
                  <span className="font-semibold text-[#E5A00D]">On</span>
                </div>
              </div>
            </div>
            <span className="rounded bg-emerald-500/15 px-2 py-1 text-[9.5px] font-semibold text-emerald-300">
              Direct Play Ready
            </span>
          </div>

          <div className="flex min-w-0 flex-1 flex-col justify-between p-3">
            <div>
              <div className="flex items-center justify-between border-b border-white/[0.08] pb-2">
                <span className="text-[12px] font-bold text-white">Remote Streaming</span>
                <span className="rounded-full bg-[#E5A00D]/15 px-2 py-0.5 text-[9.5px] font-bold text-[#E5A00D]">
                  Direct Play
                </span>
              </div>

              <div className="mt-2.5 space-y-1.5">
                <FocusRing rounded="rounded-lg" badge="OK">
                  <div className="flex items-center justify-between rounded-lg bg-[#E5A00D] px-3 py-2 text-[#181A1C]">
                    <div>
                      <p className="text-[12px] font-extrabold leading-tight">
                        Maximum (Original)
                      </p>
                      <p className="text-[9.5px] font-semibold text-[#181A1C]/80">
                        {isEl ? "Χωρίς transcoding · Τέλεια εικόνα" : "No transcoding · Full quality"}
                      </p>
                    </div>
                    <PlexGlyph name="check" className="h-4 w-4 shrink-0" />
                  </div>
                </FocusRing>

                <div className="flex items-center justify-between rounded-lg bg-[#232629] px-3 py-1.5 text-[11px] text-[#9EA4AE]">
                  <span>20 Mbps, 1080p HD</span>
                </div>
                <div className="flex items-center justify-between rounded-lg bg-[#232629] px-3 py-1.5 text-[11px] text-[#9EA4AE]">
                  <span>8 Mbps, 1080p HD</span>
                </div>
                <div className="flex items-center justify-between rounded-lg bg-[#232629]/60 px-3 py-1.5 text-[10.5px] text-[#7A808A]">
                  <span>2 Mbps, 720p (Default)</span>
                  <span className="rounded bg-rose-500/15 px-1.5 py-0.5 text-[9px] font-semibold text-rose-300">
                    {isEl ? "Θολό" : "Blurry"}
                  </span>
                </div>
              </div>
            </div>
          </div>
        </div>
      );

    // ------------------------------------------------------------------------
    // GUIDE 1: PLAYBACK QUALITY — APPLE TV
    // ------------------------------------------------------------------------
    case "appletv-quality-1":
      return (
        <div className="flex min-h-[225px] sm:min-h-[268px] w-full flex-col justify-between bg-gradient-to-b from-[#232629] via-[#181A1C] to-[#131517] p-3 text-left">
          {/* tvOS Top Tab Bar */}
          <div className="flex items-center justify-between gap-2 rounded-full bg-[#232629]/90 px-3 py-1.5 border border-white/[0.08]">
            <PlexWordmark compact />
            <div className="flex items-center gap-2 text-[10.5px] font-semibold">
              <span className="rounded-full bg-white/15 px-2.5 py-0.5 text-white">Home</span>
              <span className="text-[#9EA4AE]">Libraries</span>
              <span className="hidden sm:inline text-[#9EA4AE]">Discover</span>
            </div>
            <FocusRing rounded="rounded-full" badge={selectBadge} badgePosition="bottom">
              <div className="flex items-center gap-1.5 rounded-full bg-[#E5A00D] px-2 py-0.5 text-[#181A1C]">
                <span className="text-[10px] font-extrabold">M</span>
                <PlexGlyph name="gear" className="h-3 w-3" />
              </div>
            </FocusRing>
          </div>

          {/* Popover User Menu on tvOS */}
          <div className="my-2.5 grid grid-cols-12 gap-2.5 items-center">
            <div className="col-span-7 space-y-1.5 opacity-60">
              <p className="text-[10px] font-semibold uppercase tracking-wider text-[#9EA4AE]">
                Continue Watching
              </p>
              <div className="grid grid-cols-2 gap-1.5">
                <MiniPoster
                  title="Dune: Part Two"
                  meta="4K · Direct Play"
                  gradient="bg-gradient-to-br from-[#7c4b21] to-[#181A1C]"
                  progress={55}
                />
                <MiniPoster
                  title="Severance"
                  meta="S02 · E04"
                  gradient="bg-gradient-to-br from-[#1f4d57] to-[#181A1C]"
                  progress={40}
                />
              </div>
            </div>
            <div className="col-span-5 rounded-xl border border-white/[0.12] bg-[#232629] p-2 shadow-xl space-y-1">
              <div className="px-2 py-1 text-[10px] font-semibold text-[#9EA4AE]">User Menu</div>
              <div className="rounded-md bg-[#E5A00D] px-2 py-1.5 text-[11px] font-bold text-[#181A1C] flex items-center gap-1.5">
                <PlexGlyph name="gear" className="h-3 w-3" />
                <span>Settings</span>
              </div>
              <div className="rounded-md px-2 py-1 text-[10px] text-[#9EA4AE]">Switch User</div>
              <div className="rounded-md px-2 py-1 text-[10px] text-[#9EA4AE]">Sign Out</div>
            </div>
          </div>

          <div className="text-center text-[10px] text-[#9EA4AE]">
            {isEl ? "Πάτα πάνω στο Siri Remote → Προφίλ → Settings" : "Swipe up on Siri Remote → Profile → Settings"}
          </div>
        </div>
      );

    case "appletv-quality-2":
      return (
        <div className="flex min-h-[225px] sm:min-h-[268px] w-full flex-col justify-between bg-[#181A1C] p-3 text-left">
          <div className="flex items-center justify-between border-b border-white/[0.08] pb-2">
            <div className="flex items-center gap-1.5">
              <PlexGlyph name="gear" className="h-3.5 w-3.5 text-[#E5A00D]" />
              <span className="text-[12px] font-bold text-white">Settings · Video Quality</span>
            </div>
            <span className="rounded bg-[#2D3035] px-2 py-0.5 text-[9.5px] font-semibold text-[#C8CDD5]">
              Apple TV
            </span>
          </div>

          <div className="my-2.5 space-y-1.5">
            <FocusRing rounded="rounded-lg" badge="OK">
              <div className="flex items-center justify-between rounded-lg bg-[#2D3035] px-3 py-2 text-[11.5px]">
                <span className="font-bold text-white">Remote Streaming Quality</span>
                <span className="flex items-center gap-1 font-extrabold text-[#E5A00D]">
                  <span>Maximum</span>
                  <PlexGlyph name="check" className="h-3.5 w-3.5" />
                </span>
              </div>
            </FocusRing>

            <div className="flex items-center justify-between rounded-lg bg-[#232629] px-3 py-2 text-[11px]">
              <span className="text-[#C8CDD5]">Local Network Streaming</span>
              <span className="font-bold text-[#E5A00D]">Maximum</span>
            </div>

            <div className="flex items-center justify-between rounded-lg bg-[#232629] px-3 py-2 text-[11px]">
              <span className="text-[#C8CDD5]">Auto Adjust Quality</span>
              <PlexToggle on={false} />
            </div>

            <div className="flex items-center justify-between rounded-lg bg-[#232629] px-3 py-2 text-[11px]">
              <span className="truncate text-[#C8CDD5]">Play Smaller Videos at Original</span>
              <PlexToggle on={true} />
            </div>
          </div>
        </div>
      );

    // ------------------------------------------------------------------------
    // GUIDE 1: PLAYBACK QUALITY — MOBILE (2025/2026 NEW PLEX EXPERIENCE)
    // ------------------------------------------------------------------------
    case "mobile-quality-1":
      return (
        <div className="flex min-h-[345px] w-full flex-col justify-between bg-[#181A1C] text-left">
          <div>
            <MobileStatusBar />
            <MobileHeader highlightAvatar />

            {/* User Menu Preview Sheet */}
            <div className="mx-3 mt-1.5 rounded-xl border border-[#E5A00D]/40 bg-[#232629] p-2 shadow-xl">
              <div className="flex items-center gap-2 border-b border-white/[0.08] pb-1.5">
                <span className="flex h-6 w-6 items-center justify-center rounded-full bg-[#E5A00D] text-[10px] font-extrabold text-[#181A1C]">
                  M
                </span>
                <div className="min-w-0">
                  <p className="truncate text-[11px] font-bold text-white">Morpice Member</p>
                  <p className="text-[9px] text-[#9EA4AE]">User Menu</p>
                </div>
              </div>
              <div className="mt-2 space-y-1">
                <FocusRing rounded="rounded-lg" badge={tapBadge}>
                  <div className="flex items-center justify-between rounded-lg bg-[#E5A00D]/15 px-2.5 py-1.5 text-[11px] font-bold text-[#E5A00D]">
                    <span className="flex items-center gap-2">
                      <PlexGlyph name="gear" className="h-3.5 w-3.5" />
                      <span>Settings</span>
                    </span>
                    <PlexGlyph name="chevron-right" className="h-3.5 w-3.5" />
                  </div>
                </FocusRing>
                <div className="flex items-center gap-2 px-2.5 py-1 text-[10.5px] text-[#9EA4AE]">
                  <PlexGlyph name="bookmark" className="h-3 w-3" />
                  <span>Watchlist</span>
                </div>
              </div>
            </div>

            {/* Subtle Home Content underneath */}
            <div className="mt-2.5 px-3 opacity-55">
              <p className="mb-1.5 text-[10px] font-semibold uppercase tracking-wider text-[#9EA4AE]">
                Continue Watching
              </p>
              <div className="grid grid-cols-3 gap-1.5">
                <MiniPoster
                  title="Dune 2"
                  meta="1080p"
                  gradient="bg-gradient-to-br from-[#7c4b21] to-[#181A1C]"
                  progress={70}
                />
                <MiniPoster
                  title="Severance"
                  meta="S02E04"
                  gradient="bg-gradient-to-br from-[#1f4d57] to-[#181A1C]"
                  progress={40}
                />
                <MiniPoster
                  title="The Bear"
                  meta="S03E02"
                  gradient="bg-gradient-to-br from-[#523b69] to-[#181A1C]"
                  progress={25}
                />
              </div>
            </div>
          </div>

          <MobileBottomNav activeTab="home" />
        </div>
      );

    case "mobile-quality-2":
      return (
        <div className="flex min-h-[345px] w-full flex-col justify-between bg-[#181A1C] text-left">
          <div>
            <MobileStatusBar />
            {/* Mobile Settings Top Nav */}
            <div className="flex items-center gap-2 border-b border-white/[0.08] bg-[#1F2226] px-3 py-2">
              <PlexGlyph name="chevron-left" className="h-4 w-4 text-[#E5A00D]" />
              <span className="text-[12px] font-bold text-white">Video & Audio · Quality</span>
            </div>

            <div className="space-y-2 p-3">
              <p className="text-[9.5px] font-bold uppercase tracking-wider text-[#9EA4AE]">
                Streaming Quality
              </p>

              <FocusRing rounded="rounded-xl" badge={selectBadge}>
                <div className="rounded-xl bg-[#2D3035] p-2.5">
                  <div className="flex items-center justify-between">
                    <span className="text-[11px] font-semibold text-[#C8CDD5]">
                      Remote Streaming Quality
                    </span>
                    <PlexGlyph name="check" className="h-3.5 w-3.5 text-[#E5A00D]" />
                  </div>
                  <p className="mt-0.5 text-[13px] font-extrabold text-[#E5A00D]">Maximum</p>
                  <p className="text-[9.5px] text-[#9EA4AE]">
                    {isEl ? "Direct Play · Χωρίς περιορισμό" : "Direct Play · Full bitrate"}
                  </p>
                </div>
              </FocusRing>

              <div className="flex items-center justify-between rounded-xl bg-[#232629] px-3 py-2.5 border border-white/[0.06]">
                <div>
                  <p className="text-[11px] font-semibold text-white">Auto Adjust Quality</p>
                  <p className="text-[9.5px] text-[#9EA4AE]">
                    {isEl ? "Άφησέ το ανενεργό (Off)" : "Keep turned Off"}
                  </p>
                </div>
                <PlexToggle on={false} />
              </div>

              <div className="flex items-center justify-between rounded-xl bg-[#232629] px-3 py-2.5 border border-white/[0.06]">
                <span className="text-[11px] font-medium text-[#C8CDD5]">Home Streaming</span>
                <span className="text-[11px] font-bold text-[#E5A00D]">Maximum</span>
              </div>

              <div className="flex items-center justify-between rounded-xl bg-[#232629] px-3 py-2 border border-white/[0.06]">
                <span className="text-[10.5px] text-[#C8CDD5]">Play Smaller Videos at Original</span>
                <PlexToggle on={true} />
              </div>
            </div>
          </div>

          <div className="mx-3 mb-2.5 rounded-lg bg-[#232629] px-2.5 py-1.5 text-center text-[9.5px] text-[#9EA4AE]">
            {isEl
              ? "Εφαρμόζεται αυτόματα στην επόμενη αναπαραγωγή"
              : "Applies automatically on next stream"}
          </div>
        </div>
      );

    // ------------------------------------------------------------------------
    // GUIDE 1: PLAYBACK QUALITY — WEB / DESKTOP
    // ------------------------------------------------------------------------
    case "web-quality-1":
      return (
        <div className="flex min-h-[225px] sm:min-h-[268px] w-full flex-col bg-[#181A1C] text-left">
          <WebTopBar highlightSettings badge={tapBadge} />
          <div className="flex flex-1">
            {/* Web Sidebar */}
            <div className="w-[32%] sm:w-[28%] shrink-0 border-r border-white/[0.08] bg-[#1D2024] p-2 space-y-1 text-[10.5px]">
              <div className="flex items-center gap-1.5 rounded bg-[#2D3035] px-2 py-1.5 font-semibold text-white">
                <PlexGlyph name="home" className="h-3 w-3 text-[#E5A00D]" />
                <span>Home</span>
              </div>
              <div className="flex items-center gap-1.5 px-2 py-1 text-[#B8BEC7]">
                <PlexGlyph name="film" className="h-3 w-3" />
                <span className="truncate">{isEl ? "Ταινίες" : "Movies"}</span>
              </div>
              <div className="flex items-center gap-1.5 px-2 py-1 text-[#B8BEC7]">
                <PlexGlyph name="tv" className="h-3 w-3" />
                <span className="truncate">{isEl ? "Σειρές" : "TV Shows"}</span>
              </div>
              <div className="flex items-center gap-1.5 px-2 py-1 text-[#8A9099]">
                <PlexGlyph name="more" className="h-3 w-3" />
                <span>More</span>
              </div>
            </div>

            {/* Web Home Content */}
            <div className="flex min-w-0 flex-1 flex-col justify-between p-3">
              <div>
                <p className="text-[10px] font-bold uppercase tracking-wider text-[#9EA4AE]">
                  Continue Watching
                </p>
                <div className="mt-2 grid grid-cols-3 gap-2">
                  <MiniPoster
                    title="Dune: Part Two"
                    meta="2024 · 1080p"
                    gradient="bg-gradient-to-br from-[#7c4b21] to-[#181A1C]"
                    progress={50}
                  />
                  <MiniPoster
                    title="Severance"
                    meta="S02 · E04"
                    gradient="bg-gradient-to-br from-[#1f4d57] to-[#181A1C]"
                    progress={30}
                  />
                  <MiniPoster
                    title="Shōgun"
                    meta="S01 · E08"
                    gradient="bg-gradient-to-br from-[#5c2c2c] to-[#181A1C]"
                    progress={75}
                  />
                </div>
              </div>
              <div className="mt-2 flex items-center gap-1.5 rounded-md bg-[#232629] px-2.5 py-1.5 text-[10px] text-[#C8CDD5]">
                <PlexGlyph name="wrench" className="h-3 w-3 shrink-0 text-[#E5A00D]" />
                <span className="truncate">
                  {isEl
                    ? "Πάτα το κλειδί ρυθμίσεων (Settings) πάνω δεξιά"
                    : "Click the Settings wrench icon in the top-right bar"}
                </span>
              </div>
            </div>
          </div>
        </div>
      );

    case "web-quality-2":
      return (
        <div className="flex min-h-[225px] sm:min-h-[268px] w-full flex-col bg-[#181A1C] text-left">
          <WebTopBar />
          <div className="flex flex-1">
            {/* Plex Web Settings Left Nav */}
            <div className="w-[35%] sm:w-[30%] shrink-0 border-r border-white/[0.08] bg-[#1D2024] p-2 text-[10px] sm:text-[10.5px]">
              <p className="px-2 pb-1 text-[9px] font-bold uppercase tracking-wider text-[#7A808A]">
                Plex Web
              </p>
              <div className="space-y-0.5">
                <div className="rounded px-2 py-1 text-[#9EA4AE]">General</div>
                <div className="rounded bg-[#2D3035] px-2 py-1.5 font-bold text-[#E5A00D] border-l-2 border-[#E5A00D]">
                  Quality
                </div>
                <div className="rounded px-2 py-1 text-[#9EA4AE]">Player</div>
                <div className="rounded px-2 py-1 text-[#9EA4AE]">Debug</div>
              </div>
            </div>

            {/* Plex Web Quality Form */}
            <div className="flex min-w-0 flex-1 flex-col justify-between p-3">
              <div className="space-y-2">
                <p className="text-[11px] font-bold text-white border-b border-white/[0.08] pb-1">
                  Internet Streaming
                </p>

                <div>
                  <label className="block text-[9.5px] font-semibold uppercase tracking-wide text-[#9EA4AE] mb-1">
                    Video Quality
                  </label>
                  <FocusRing rounded="rounded-md" badge={selectBadge}>
                    <div className="flex items-center justify-between rounded-md bg-[#2D3035] px-2.5 py-1.5 text-[11.5px] font-bold text-white">
                      <span className="text-[#E5A00D]">Maximum</span>
                      <PlexGlyph name="chevron-down" className="h-3.5 w-3.5 text-[#E5A00D]" />
                    </div>
                  </FocusRing>
                </div>

                <div className="flex items-center gap-2 pt-0.5 text-[10.5px] text-[#C8CDD5]">
                  <PlexCheckbox checked={false} />
                  <span>
                    Automatically adjust quality{" "}
                    <span className="text-[9.5px] text-[#E5A00D] font-semibold">
                      ({isEl ? "ξετσεκαρισμένο" : "unchecked"})
                    </span>
                  </span>
                </div>

                <div className="flex items-center gap-2 text-[10.5px] text-[#C8CDD5]">
                  <PlexCheckbox checked={true} />
                  <span className="truncate">Play smaller videos at original quality</span>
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
