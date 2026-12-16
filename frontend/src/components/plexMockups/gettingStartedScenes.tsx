import type { GuideLang, PlexSceneId } from "../../data/guidesTypes";
import {
  PlexWordmark,
  PlexGlyph,
  FocusRing,
} from "./primitives";

export interface SceneRendererProps {
  scene: PlexSceneId;
  lang: GuideLang;
}

export default function GettingStartedScenes({ scene, lang }: SceneRendererProps) {
  const isEl = lang === "el";
  const tapBadge = isEl ? "Πάτα" : "Tap";

  switch (scene) {

    // ------------------------------------------------------------------------
    // GUIDE 4: GETTING STARTED (NEW USER)
    // ------------------------------------------------------------------------
    case "invite-1":
      return (
        <div className="flex min-h-[225px] sm:min-h-[268px] w-full flex-col justify-between bg-[#181A1C] p-3 text-left">
          <div className="flex items-center justify-between border-b border-white/[0.08] pb-2">
            <PlexWordmark />
            <span className="rounded-full bg-emerald-500/15 border border-emerald-500/30 px-2 py-0.5 text-[9.5px] font-bold text-emerald-300">
              {isEl ? "100% Δωρεάν" : "100% Free"}
            </span>
          </div>

          <div className="my-2.5 rounded-xl border border-white/[0.08] bg-[#232629] p-3.5 text-center space-y-2.5">
            <div className="mx-auto flex h-9 w-9 items-center justify-center rounded-full bg-[#E5A00D]/20 text-[15px] font-extrabold text-[#E5A00D] border border-[#E5A00D]/40">
              M
            </div>
            <div>
              <p className="text-[12.5px] font-bold text-white">
                {isEl
                  ? "Ο Morpice μοιράστηκε βιβλιοθήκες μαζί σου"
                  : "Morpice shared libraries with you"}
              </p>
              <p className="mt-0.5 text-[10px] text-[#9EA4AE]">
                {isEl ? "Ταινίες · Σειρές · 1080p & 4K" : "Movies · TV Shows · 1080p & 4K"}
              </p>
            </div>
            <div className="inline-block">
              <FocusRing rounded="rounded-lg" badge={tapBadge}>
                <div className="inline-flex items-center gap-1.5 rounded-lg bg-[#E5A00D] px-4 py-2 text-[11.5px] font-extrabold text-[#181A1C]">
                  <PlexGlyph name="check" className="h-3.5 w-3.5" />
                  <span>Accept Invitation</span>
                </div>
              </FocusRing>
            </div>
          </div>

          <p className="text-center text-[10px] text-[#9EA4AE]">
            {isEl
              ? "Δεν χρειάζεται ποτέ πληρωμή ή Plex Pass."
              : "No payment or Plex Pass is ever required."}
          </p>
        </div>
      );

    case "invite-2":
      return (
        <div className="flex min-h-[225px] sm:min-h-[268px] w-full flex-col justify-between bg-[#181A1C] p-3 text-left">
          <div className="flex items-center justify-between border-b border-white/[0.08] pb-2">
            <span className="text-[11px] font-bold text-[#C8CDD5]">App Store / Smart TV Store</span>
            <span className="text-[10px] text-[#9EA4AE]">FREE</span>
          </div>

          <div className="my-2.5 flex items-center gap-3 rounded-xl border border-white/[0.08] bg-[#232629] p-3">
            <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl bg-[#181A1C] border border-[#E5A00D]/40 shadow-md">
              <svg viewBox="0 0 24 24" className="h-7 w-7" fill="none" aria-hidden="true">
                <path d="M6 3h5.5L19 12l-7.5 9H6l7.5-9L6 3z" fill="#E5A00D" />
              </svg>
            </div>
            <div className="min-w-0 flex-1">
              <p className="truncate text-[12.5px] font-bold text-white">Plex: Stream Movies & TV</p>
              <p className="text-[10px] text-[#9EA4AE]">Plex, Inc. · ★ 4.7 · Free</p>
            </div>
            <FocusRing rounded="rounded-full" badge={tapBadge}>
              <span className="inline-flex rounded-full bg-[#E5A00D] px-3.5 py-1.5 text-[11px] font-extrabold text-[#181A1C]">
                {isEl ? "Λήψη" : "Install"}
              </span>
            </FocusRing>
          </div>

          <div className="flex flex-wrap items-center justify-center gap-1.5 text-[9.5px] text-[#C8CDD5]">
            {["Samsung TV", "LG webOS", "Android TV", "Apple TV", "iOS", "Android", "Windows"].map(
              (d) => (
                <span key={d} className="rounded-md bg-[#232629] border border-white/[0.06] px-2 py-0.5">
                  {d}
                </span>
              )
            )}
          </div>
        </div>
      );

    case "invite-3":
      return (
        <div className="flex min-h-[225px] sm:min-h-[268px] w-full flex-col items-center justify-between bg-gradient-to-b from-[#232629] to-[#141618] p-4 text-center">
          <PlexWordmark />

          <div className="my-2 space-y-2.5">
            <p className="text-[11px] font-semibold text-[#C8CDD5]">
              {isEl
                ? "Μπες από το κινητό σου στη σελίδα:"
                : "On your phone or computer, visit:"}
            </p>
            <div className="inline-block">
              <FocusRing rounded="rounded-lg">
                <span className="inline-block rounded-lg bg-[#2D3035] px-4 py-1.5 font-mono text-[13px] font-extrabold text-[#E5A00D]">
                  plex.tv/link
                </span>
              </FocusRing>
            </div>
            <div className="flex items-center justify-center gap-2 pt-1">
              {["M", "7", "K", "P"].map((ch) => (
                <span
                  key={ch}
                  className="flex h-10 w-10 items-center justify-center rounded-lg border border-white/15 bg-[#181A1C] font-mono text-[17px] font-extrabold text-white shadow-inner"
                >
                  {ch}
                </span>
              ))}
            </div>
          </div>

          <p className="text-[10px] text-[#9EA4AE]">
            {isEl
              ? "Πληκτρολόγησε τον 4ψήφιο κωδικό της τηλεόρασής σου και είσαι έτοιμος!"
              : "Enter the 4-character code shown on your TV and you're in!"}
          </p>
        </div>
      );
    default:
      return null;
  }
}
