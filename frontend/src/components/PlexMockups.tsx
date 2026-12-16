import type { ReactNode } from "react";

export type PlexSceneId =
  // Guide 1: Playback Quality
  | "tv-quality-1"
  | "tv-quality-2"
  | "tv-quality-3"
  | "appletv-quality-1"
  | "appletv-quality-2"
  | "mobile-quality-1"
  | "mobile-quality-2"
  | "web-quality-1"
  | "web-quality-2"
  // Guide 2: Subtitles & Burn Subtitles
  | "tv-subtitles-1"
  | "tv-subtitles-2"
  | "tv-subtitles-3"
  | "mobile-subtitles-1"
  | "mobile-subtitles-2"
  | "mobile-subtitles-3"
  | "web-subtitles-1"
  | "web-subtitles-2"
  // Guide 3: Favorite / Pin Libraries
  | "tv-pin-1"
  | "tv-pin-2"
  | "tv-pin-3"
  | "mobile-pin-1"
  | "mobile-pin-2"
  | "web-pin-1"
  // Guide 4: Getting Started
  | "invite-1"
  | "invite-2"
  | "invite-3"
  // Guide 5: Request Content
  | "watchlist-1"
  | "watchlist-2"
  | "assistant-request-1";

interface PlexMockupProps {
  scene: PlexSceneId;
  lang: "el" | "en";
}

// ============================================================================
// Shared Plex Icons & Brand Primitives (Exact 2025/2026 Plex Dark Theme)
// Canvas: #181A1C | Surface: #232629 | Elevated: #2D3035 | Gold: #E5A00D
// ============================================================================

function PlexWordmark({ compact = false }: { compact?: boolean }) {
  return (
    <span className="inline-flex items-center select-none font-bold tracking-tight leading-none">
      <span className={compact ? "text-[13px] text-white" : "text-[15px] text-white"}>plex</span>
      <svg
        viewBox="0 0 12 16"
        className={compact ? "ml-[1px] h-3 w-2.5" : "ml-[1px] h-3.5 w-3"}
        fill="none"
        aria-hidden="true"
      >
        <path d="M2 1.5L9.5 8L2 14.5H5.4L12 8L5.4 1.5H2Z" fill="#E5A00D" />
      </svg>
    </span>
  );
}

function PlexGlyph({
  name,
  className = "h-3.5 w-3.5",
  filled = false,
}: {
  name:
    | "home"
    | "libraries"
    | "livetv"
    | "ondemand"
    | "discover"
    | "search"
    | "cast"
    | "bookmark"
    | "gear"
    | "wrench"
    | "activity"
    | "film"
    | "tv"
    | "more"
    | "dots"
    | "pin"
    | "heart"
    | "check"
    | "cc"
    | "audio"
    | "play"
    | "chevron-right"
    | "chevron-down"
    | "chevron-left"
    | "sliders"
    | "sparkle"
    | "user";
  className?: string;
  filled?: boolean;
}) {
  const strokeProps = {
    viewBox: "0 0 24 24",
    fill: filled ? "currentColor" : "none",
    stroke: "currentColor",
    strokeWidth: 2,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    className,
    "aria-hidden": true,
  };

  switch (name) {
    case "home":
      return (
        <svg {...strokeProps}>
          <path d="M3 10.5L12 3l9 7.5V20a1 1 0 0 1-1 1h-5.5v-6.5h-5V21H4a1 1 0 0 1-1-1v-9.5z" />
        </svg>
      );
    case "libraries":
      return (
        <svg {...strokeProps}>
          <rect x="3" y="4" width="18" height="14" rx="2" />
          <path d="M7 20h10" />
          <path d="M10 9l5 2.5-5 2.5V9z" fill="currentColor" stroke="none" />
        </svg>
      );
    case "livetv":
      return (
        <svg {...strokeProps}>
          <rect x="2.5" y="6" width="19" height="14" rx="2" />
          <path d="M8.5 2.5L12 6l3.5-3.5" />
        </svg>
      );
    case "ondemand":
      return (
        <svg {...strokeProps}>
          <rect x="3" y="4" width="18" height="16" rx="2" />
          <path d="M7 4v16M17 4v16M3 9h4M3 15h4M17 9h4M17 15h4" />
        </svg>
      );
    case "discover":
      return (
        <svg {...strokeProps}>
          <circle cx="12" cy="12" r="9" />
          <polygon points="15.5 8.5 13.8 13.8 8.5 15.5 10.2 10.2 15.5 8.5" fill="currentColor" />
        </svg>
      );
    case "search":
      return (
        <svg {...strokeProps}>
          <circle cx="11" cy="11" r="7.5" />
          <path d="M20.5 20.5L16.5 16.5" />
        </svg>
      );
    case "cast":
      return (
        <svg {...strokeProps}>
          <path d="M2 16.5A4.5 4.5 0 0 1 6.5 21M2 12.5A8.5 8.5 0 0 1 10.5 21M2 20.5h.01" />
          <path d="M2 8V5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-5" />
        </svg>
      );
    case "bookmark":
      return (
        <svg {...strokeProps}>
          <path d="M6 3h12a1 1 0 0 1 1 1v17l-7-4.5L5 21V4a1 1 0 0 1 1-1z" />
        </svg>
      );
    case "gear":
      return (
        <svg {...strokeProps}>
          <circle cx="12" cy="12" r="3" />
          <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.08a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.08a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
        </svg>
      );
    case "wrench":
      return (
        <svg {...strokeProps}>
          <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z" />
        </svg>
      );
    case "activity":
      return (
        <svg {...strokeProps}>
          <polyline points="22 12 18 12 15 21 9 3 6 12 2 12" />
        </svg>
      );
    case "film":
      return (
        <svg {...strokeProps}>
          <rect x="3" y="4" width="18" height="16" rx="2" />
          <path d="M7 4v16M17 4v16M3 12h18" />
        </svg>
      );
    case "tv":
      return (
        <svg {...strokeProps}>
          <rect x="2" y="4" width="20" height="14" rx="2" />
          <path d="M8 21h8M12 18v3" />
        </svg>
      );
    case "more":
      return (
        <svg {...strokeProps}>
          <line x1="4" y1="7" x2="20" y2="7" />
          <line x1="4" y1="12" x2="20" y2="12" />
          <line x1="4" y1="17" x2="14" y2="17" />
        </svg>
      );
    case "dots":
      return (
        <svg {...strokeProps} fill="currentColor" stroke="none">
          <circle cx="12" cy="5" r="1.8" />
          <circle cx="12" cy="12" r="1.8" />
          <circle cx="12" cy="19" r="1.8" />
        </svg>
      );
    case "pin":
      return (
        <svg {...strokeProps}>
          <path d="M12 17v5" />
          <path d="M6 17h12v-1.7a2 2 0 0 0-1.1-1.8L15 12.6V6h1V3H8v3h1v6.6l-1.9.9A2 2 0 0 0 6 15.3V17z" />
        </svg>
      );
    case "heart":
      return (
        <svg {...strokeProps}>
          <path d="M20.4 4.8a5.3 5.3 0 0 0-7.5 0L12 5.7l-.9-.9a5.3 5.3 0 0 0-7.5 7.5l.9.9L12 20.7l7.5-7.5.9-.9a5.3 5.3 0 0 0 0-7.5z" />
        </svg>
      );
    case "check":
      return (
        <svg {...strokeProps} strokeWidth={2.5}>
          <polyline points="20 6 9 17 4 12" />
        </svg>
      );
    case "cc":
      return (
        <svg {...strokeProps}>
          <rect x="2.5" y="4.5" width="19" height="15" rx="2.5" />
          <path d="M7 10.5h4M7 14.5h3M13 10.5h4M12.5 14.5h4.5" />
        </svg>
      );
    case "audio":
      return (
        <svg {...strokeProps}>
          <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
          <path d="M15.5 8.5a5 5 0 0 1 0 7" />
          <path d="M18.5 5.5a9 9 0 0 1 0 13" />
        </svg>
      );
    case "play":
      return (
        <svg {...strokeProps} fill="currentColor" stroke="none">
          <polygon points="6 4 20 12 6 20 6 4" />
        </svg>
      );
    case "chevron-right":
      return (
        <svg {...strokeProps}>
          <polyline points="9 18 15 12 9 6" />
        </svg>
      );
    case "chevron-down":
      return (
        <svg {...strokeProps}>
          <polyline points="6 9 12 15 18 9" />
        </svg>
      );
    case "chevron-left":
      return (
        <svg {...strokeProps}>
          <polyline points="15 18 9 12 15 6" />
        </svg>
      );
    case "sliders":
      return (
        <svg {...strokeProps}>
          <line x1="4" y1="20" x2="4" y2="14" />
          <line x1="4" y1="10" x2="4" y2="4" />
          <line x1="12" y1="20" x2="12" y2="12" />
          <line x1="12" y1="8" x2="12" y2="4" />
          <line x1="20" y1="20" x2="20" y2="16" />
          <line x1="20" y1="12" x2="20" y2="4" />
          <line x1="2" y1="14" x2="6" y2="14" />
          <line x1="10" y1="8" x2="14" y2="8" />
          <line x1="18" y1="16" x2="22" y2="16" />
        </svg>
      );
    case "sparkle":
      return (
        <svg {...strokeProps}>
          <path d="M12 3l1.8 5.6L19.5 10.5l-5.7 1.9L12 18l-1.8-5.6-5.7-1.9 5.7-1.9L12 3z" />
        </svg>
      );
    case "user":
    default:
      return (
        <svg {...strokeProps}>
          <circle cx="12" cy="8" r="4" />
          <path d="M4 20a8 8 0 0 1 16 0" />
        </svg>
      );
  }
}

/** Realistic Plex toggle switch */
function PlexToggle({ on }: { on: boolean }) {
  return (
    <span
      className={`relative inline-flex h-[18px] w-[32px] shrink-0 items-center rounded-full transition-colors ${
        on ? "bg-[#E5A00D]" : "bg-[#3F434A]"
      }`}
      aria-hidden="true"
    >
      <span
        className={`h-3.5 w-3.5 rounded-full bg-white shadow-sm transition-transform ${
          on ? "translate-x-[16px]" : "translate-x-[2px]"
        }`}
      />
    </span>
  );
}

/** Realistic Plex Web checkbox */
function PlexCheckbox({ checked }: { checked: boolean }) {
  return (
    <span
      className={`inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-[4px] border ${
        checked
          ? "border-[#E5A00D] bg-[#E5A00D] text-[#181A1C]"
          : "border-[#565B64] bg-[#1F2226] text-transparent"
      }`}
      aria-hidden="true"
    >
      <PlexGlyph name="check" className="h-3 w-3" />
    </span>
  );
}

/** Crisp amber highlight ring pointing directly to the exact control to tap/select */
function FocusRing({
  children,
  className = "",
  rounded = "rounded-lg",
  badge,
  badgePosition = "top",
}: {
  children: ReactNode;
  className?: string;
  rounded?: string;
  badge?: string;
  badgePosition?: "top" | "bottom";
}) {
  return (
    <div
      className={`relative ring-2 ring-[#E5A00D] shadow-[0_0_0_4px_rgba(229,160,13,0.20),0_0_16px_rgba(229,160,13,0.28)] ${rounded} ${className}`}
    >
      {children}
      {badge && (
        <span
          className={`pointer-events-none absolute right-1.5 z-20 inline-flex items-center gap-1 rounded-full bg-[#E5A00D] px-1.5 py-[1px] text-[9px] font-extrabold uppercase tracking-wide text-[#181A1C] shadow-md ${
            badgePosition === "bottom" ? "-bottom-2.5" : "-top-2.5"
          }`}
        >
          <span className="h-1.5 w-1.5 rounded-full bg-[#181A1C] animate-pulse" />
          {badge}
        </span>
      )}
    </div>
  );
}

/** Stylized movie/show poster card for realistic Plex Home/Discover grids */
function MiniPoster({
  title,
  meta,
  gradient,
  progress,
}: {
  title: string;
  meta: string;
  gradient: string;
  progress?: number;
}) {
  return (
    <div className="min-w-0 flex-1">
      <div
        className={`relative aspect-[2/3] w-full overflow-hidden rounded-md border border-white/[0.08] ${gradient}`}
      >
        <div className="absolute inset-0 bg-gradient-to-t from-black/80 via-black/15 to-transparent" />
        <div className="absolute inset-x-1.5 bottom-1.5">
          <p className="truncate text-[9px] font-bold leading-tight text-white/95">{title}</p>
        </div>
        {typeof progress === "number" && (
          <div className="absolute inset-x-0 bottom-0 h-[3px] bg-black/50">
            <div className="h-full bg-[#E5A00D]" style={{ width: `${progress}%` }} />
          </div>
        )}
      </div>
      <p className="mt-1 truncate text-[9px] text-[#9EA4AE]">{meta}</p>
    </div>
  );
}

/** iOS/Android Status Bar for 2025/2026 Plex Mobile Experience */
function MobileStatusBar() {
  return (
    <div className="flex items-center justify-between px-3 pt-1.5 pb-1 text-[10px] font-semibold text-white/90">
      <span className="tracking-tight">9:41</span>
      <div className="flex items-center gap-1.5 text-white/85">
        <span className="text-[9px] font-bold">5G</span>
        <svg viewBox="0 0 16 12" className="h-2.5 w-3.5" fill="currentColor" aria-hidden="true">
          <rect x="0.5" y="8" width="2.5" height="3.5" rx="0.6" />
          <rect x="4.5" y="5.5" width="2.5" height="6" rx="0.6" />
          <rect x="8.5" y="3" width="2.5" height="8.5" rx="0.6" />
          <rect x="12.5" y="0.5" width="2.5" height="11" rx="0.6" />
        </svg>
        <svg viewBox="0 0 22 12" className="h-2.5 w-5" fill="none" aria-hidden="true">
          <rect x="0.75" y="1.25" width="17.5" height="9.5" rx="2.5" stroke="currentColor" strokeWidth="1.3" />
          <rect x="2.5" y="3" width="13.5" height="6" rx="1.2" fill="currentColor" />
          <path d="M20 4.2v3.6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        </svg>
      </div>
    </div>
  );
}

/** Authentic 2025/2026 Plex Mobile Bottom Navigation Bar */
function MobileBottomNav({
  activeTab,
  highlightTab,
  badge,
}: {
  activeTab: "home" | "libraries" | "livetv" | "ondemand" | "discover";
  highlightTab?: "home" | "libraries" | "livetv" | "ondemand" | "discover";
  badge?: string;
}) {
  const tabs: {
    id: "home" | "libraries" | "livetv" | "ondemand" | "discover";
    label: string;
    icon: "home" | "libraries" | "livetv" | "ondemand" | "discover";
  }[] = [
    { id: "home", label: "Home", icon: "home" },
    { id: "libraries", label: "Libraries", icon: "libraries" },
    { id: "livetv", label: "Live TV", icon: "livetv" },
    { id: "ondemand", label: "On Demand", icon: "ondemand" },
    { id: "discover", label: "Discover", icon: "discover" },
  ];

  return (
    <div className="grid grid-cols-5 items-center border-t border-white/[0.08] bg-[#141618] px-1 py-1.5">
      {tabs.map((tab) => {
        const isActive = activeTab === tab.id;
        const isHighlighted = highlightTab === tab.id;
        const inner = (
          <div
            className={`flex flex-col items-center justify-center gap-0.5 rounded-lg px-0.5 py-1 ${
              isHighlighted
                ? "bg-[#E5A00D]/20 text-[#E5A00D]"
                : isActive
                  ? "text-[#E5A00D]"
                  : "text-[#8A9099]"
            }`}
          >
            <PlexGlyph name={tab.icon} className="h-3.5 w-3.5" />
            <span className="max-w-full truncate text-[8.5px] font-semibold leading-none">
              {tab.label}
            </span>
          </div>
        );

        return isHighlighted ? (
          <FocusRing key={tab.id} rounded="rounded-lg" badge={badge}>
            {inner}
          </FocusRing>
        ) : (
          <div key={tab.id}>{inner}</div>
        );
      })}
    </div>
  );
}

/** Authentic 2025/2026 Plex Mobile Header */
function MobileHeader({
  highlightAvatar = false,
  highlightSearch = false,
  badge,
}: {
  highlightAvatar?: boolean;
  highlightSearch?: boolean;
  badge?: string;
}) {
  return (
    <div className="flex items-center justify-between px-3 py-1.5">
      <PlexWordmark compact />
      <div className="flex items-center gap-2 text-[#B8BEC7]">
        <PlexGlyph name="bookmark" className="h-3.5 w-3.5" />
        {highlightSearch ? (
          <FocusRing rounded="rounded-full" badge={badge} badgePosition="bottom">
            <span className="flex h-6 w-6 items-center justify-center rounded-full bg-[#E5A00D]/20 text-[#E5A00D]">
              <PlexGlyph name="search" className="h-3.5 w-3.5" />
            </span>
          </FocusRing>
        ) : (
          <PlexGlyph name="search" className="h-3.5 w-3.5" />
        )}
        <PlexGlyph name="cast" className="h-3.5 w-3.5" />
        {highlightAvatar ? (
          <FocusRing rounded="rounded-full" badge={badge} badgePosition="bottom">
            <span className="flex h-6 w-6 items-center justify-center rounded-full bg-[#E5A00D] text-[10px] font-extrabold text-[#181A1C]">
              M
            </span>
          </FocusRing>
        ) : (
          <span className="flex h-5 w-5 items-center justify-center rounded-full bg-[#3A3F47] text-[9px] font-bold text-white">
            M
          </span>
        )}
      </div>
    </div>
  );
}

/** Authentic Plex Desktop / Web Top Bar (`app.plex.tv` / Plex for Windows & Mac) */
function WebTopBar({
  highlightSettings = false,
  highlightSearch = false,
  searchText = "",
  badge,
}: {
  highlightSettings?: boolean;
  highlightSearch?: boolean;
  searchText?: string;
  badge?: string;
}) {
  return (
    <div className="flex items-center justify-between gap-2 border-b border-white/[0.08] bg-[#1F2326] px-3 py-2">
      <div className="flex min-w-0 items-center gap-2.5">
        <PlexWordmark compact />
        <div
          className={`flex items-center gap-1.5 rounded-full bg-[#2D3035] px-2.5 py-1 text-[10px] text-[#9EA4AE] ${
            highlightSearch
              ? "ring-2 ring-[#E5A00D] text-white"
              : "border border-white/[0.06]"
          }`}
        >
          <PlexGlyph name="search" className="h-3 w-3 shrink-0 text-[#9EA4AE]" />
          <span className="truncate max-w-[90px] sm:max-w-[150px]">
            {searchText || "Search"}
          </span>
        </div>
      </div>
      <div className="flex items-center gap-2 text-[#B8BEC7]">
        <PlexGlyph name="activity" className="hidden h-3.5 w-3.5 sm:block" />
        <PlexGlyph name="cast" className="h-3.5 w-3.5" />
        {highlightSettings ? (
          <FocusRing rounded="rounded-md" badge={badge} badgePosition="bottom">
            <span className="flex h-6 w-6 items-center justify-center rounded-md bg-[#E5A00D] text-[#181A1C]">
              <PlexGlyph name="wrench" className="h-3.5 w-3.5" />
            </span>
          </FocusRing>
        ) : (
          <span className="flex h-6 w-6 items-center justify-center rounded-md text-[#B8BEC7]">
            <PlexGlyph name="wrench" className="h-3.5 w-3.5" />
          </span>
        )}
        <span className="flex h-5 w-5 items-center justify-center rounded-full bg-[#E5A00D]/85 text-[9px] font-extrabold text-[#181A1C]">
          M
        </span>
      </div>
    </div>
  );
}

/** Authentic Plex Smart TV Left Navigation Rail */
function TvLeftRail({
  activeItem,
  highlightItem,
  showPinnedLibraries = true,
  badge,
  lang,
}: {
  activeItem: "home" | "movies" | "shows" | "more" | "settings";
  highlightItem?: "home" | "movies" | "shows" | "more" | "settings";
  showPinnedLibraries?: boolean;
  badge?: string;
  lang: "el" | "en";
}) {
  const isEl = lang === "el";
  const items: {
    id: "home" | "movies" | "shows" | "more" | "settings";
    label: string;
    icon: "home" | "film" | "tv" | "more" | "gear";
    pinned?: boolean;
    dim?: boolean;
  }[] = showPinnedLibraries
    ? [
        { id: "home", label: "Home", icon: "home" },
        { id: "movies", label: isEl ? "Ταινίες" : "Movies", icon: "film", pinned: true },
        { id: "shows", label: isEl ? "Σειρές" : "TV Shows", icon: "tv", pinned: true },
        { id: "more", label: "More", icon: "more" },
        { id: "settings", label: "Settings", icon: "gear" },
      ]
    : [
        { id: "home", label: "Home", icon: "home" },
        { id: "movies", label: "Movies & TV", icon: "ondemand" as "film", dim: true },
        { id: "shows", label: "Live TV", icon: "tv", dim: true },
        { id: "more", label: "More", icon: "more" },
        { id: "settings", label: "Settings", icon: "gear" },
      ];

  return (
    <div className="flex w-[36%] sm:w-[31%] shrink-0 flex-col justify-between border-r border-white/[0.08] bg-[#1F2226] p-2">
      <div>
        <div className="mb-2 flex items-center justify-between px-1">
          <PlexWordmark compact />
          <span className="flex h-4 w-4 items-center justify-center rounded-full bg-[#E5A00D]/90 text-[8px] font-extrabold text-[#181A1C]">
            M
          </span>
        </div>
        <div className="space-y-1">
          {items.slice(0, 4).map((item) => {
            const isHighlighted = highlightItem === item.id;
            const isActive = activeItem === item.id;
            const row = (
              <div
                className={`flex items-center justify-between gap-1.5 rounded-md px-2 py-1.5 text-[10.5px] sm:text-[11px] font-medium ${
                  isHighlighted
                    ? "bg-[#E5A00D] font-bold text-[#181A1C]"
                    : isActive
                      ? "bg-[#2D3035] font-semibold text-white"
                      : item.dim
                        ? "text-[#767C86]"
                        : "text-[#B8BEC7]"
                }`}
              >
                <span className="flex min-w-0 items-center gap-1.5">
                  <PlexGlyph name={item.icon} className="h-3 w-3 shrink-0" />
                  <span className="truncate">{item.label}</span>
                </span>
                {item.id === "more" && (
                  <PlexGlyph name="chevron-right" className="h-3 w-3 shrink-0 opacity-80" />
                )}
                {item.pinned && !isHighlighted && (
                  <PlexGlyph name="pin" className="h-2.5 w-2.5 shrink-0 text-[#E5A00D]" filled />
                )}
              </div>
            );

            return isHighlighted ? (
              <FocusRing key={item.id} rounded="rounded-md" badge={badge}>
                {row}
              </FocusRing>
            ) : (
              <div key={item.id}>{row}</div>
            );
          })}
        </div>
      </div>

      {/* Settings anchored at bottom of TV left rail */}
      <div className="mt-2 border-t border-white/[0.06] pt-1.5">
        {highlightItem === "settings" ? (
          <FocusRing rounded="rounded-md" badge={badge}>
            <div className="flex items-center gap-1.5 rounded-md bg-[#E5A00D] px-2 py-1.5 text-[10.5px] sm:text-[11px] font-bold text-[#181A1C]">
              <PlexGlyph name="gear" className="h-3.5 w-3.5 shrink-0" />
              <span className="truncate">Settings</span>
            </div>
          </FocusRing>
        ) : (
          <div className="flex items-center gap-1.5 rounded-md px-2 py-1.5 text-[10.5px] sm:text-[11px] font-medium text-[#9EA4AE]">
            <PlexGlyph name="gear" className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">Settings</span>
          </div>
        )}
      </div>
    </div>
  );
}

// ============================================================================
// Main Scene Renderer — Every Step Shows the Exact 2025/2026 Plex Screen
// ============================================================================

export function PlexMockup({ scene, lang }: PlexMockupProps) {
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
            <FocusRing rounded="rounded-lg" badge="BEST">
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
                Burn / Lag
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
            Profile Avatar → Settings → Subtitles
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
            <div className="w-[215px] sm:w-[240px] rounded-xl border border-white/[0.12] bg-[#232629] p-2 shadow-2xl space-y-1">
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
    default:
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
  }
}
