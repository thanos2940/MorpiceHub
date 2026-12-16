import type { ReactNode } from "react";

// ============================================================================
// Shared Plex Icons & Brand Primitives (Exact 2025/2026 Plex Dark Theme)
// Canvas: #181A1C | Surface: #232629 | Elevated: #2D3035 | Gold: #E5A00D
// ============================================================================

export function PlexWordmark({ compact = false }: { compact?: boolean }) {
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

export function PlexGlyph({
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
export function PlexToggle({ on }: { on: boolean }) {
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
export function PlexCheckbox({ checked }: { checked: boolean }) {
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
export function FocusRing({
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
export function MiniPoster({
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
export function MobileStatusBar() {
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
export function MobileBottomNav({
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
export function MobileHeader({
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
export function WebTopBar({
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
export function TvLeftRail({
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
