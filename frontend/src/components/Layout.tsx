import {
  Suspense,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { useTranslation } from "react-i18next";
import { NavLink, useLocation, useNavigate } from "react-router-dom";

import {
  api,
  peekApiCache,
  setApiCache,
  subscribeApiCache,
  type AdminAttention,
  type PlaybackSession,
} from "../api";
import { useAppConfig } from "../appConfig";
import { useAuth } from "../auth";
import { usePolling } from "../hooks/usePolling";
import { PulseProvider, usePulseBadges, usePulseStore } from "../hooks/usePulse";
import { announceTabReselect } from "../hooks/useTabReselect";
import {
  TabSwipeLeadingContext,
  tabsForRole,
  type TabRoute,
  type TabSwipeLeadingHandler,
} from "../hooks/tabSwipeShared";
import { setOwnerNameVariable } from "../i18n";
import {
  createHoverPrefetchController,
  isSameRouteTarget,
  type HoverPrefetchController,
  type RouteIntentPrefetchOptions,
} from "../prefetch";
import { isIOS, isTouchDevice } from "../utils/platform";
import { clearPushSyncFingerprint, syncPush } from "../utils/push";
import { retryableLazy as lazy } from "../utils/retryableLazy";
import { scrollElementTo } from "../utils/scroll";
import { Ambient } from "./Ambient";
import { Avatar } from "./Avatar";
import { DetailSlotProvider } from "./DetailSurface";
import { QuietChunkBoundary } from "./QuietChunkBoundary";
import { BookIcon, BookmarkIcon, ChatIcon, ShieldIcon, SubtitlesIcon } from "./Icons";
import type { ReportIssueContext, ReportIssueResult } from "./ReportIssueSheet";
import { SidebarSlotProvider } from "./SidebarSlot";
import { SkipToContentLink } from "./SkipToContentLink";
import { StatusBannerSlot, useActiveStatusBanner } from "./StatusBannerSlot";
import { useToast } from "./ToastProvider";

const LayoutReportHost = lazy(() => import("./LayoutReportHost"));

export interface OpenReportIssueOptions {
  initialSummary?: string;
  conversationId?: number | null;
  fallbackSession?: PlaybackSession | null;
  context?: ReportIssueContext | null;
  description?: string;
  placeholder?: string;
  onSubmit?: (summary: string) => Promise<ReportIssueResult>;
  onSubmitted?: (result: ReportIssueResult) => void;
  successToastTitle?: string;
}

interface ReportIssueController {
  openReportIssue: (options?: OpenReportIssueOptions) => void;
}

const ReportIssueContextValue = createContext<ReportIssueController>({
  openReportIssue: () => {},
});

export function useReportIssue(): ReportIssueController {
  return useContext(ReportIssueContextValue);
}

export { tabsForRole };

type Tab = {
  to: Exclude<TabRoute, "/account">;
  labelKey: "nav.chat" | "nav.requests" | "nav.subtitles" | "nav.guides" | "nav.admin";
  end: boolean;
  icon: (props: { className?: string }) => JSX.Element;
};

/** Every tab but Profile, which draws the user's avatar instead of an icon. */
const TABS: readonly Tab[] = [
  { to: "/", icon: ChatIcon, labelKey: "nav.chat", end: true },
  { to: "/requests", icon: BookmarkIcon, labelKey: "nav.requests", end: false },
  { to: "/subtitles", icon: SubtitlesIcon, labelKey: "nav.subtitles", end: false },
  { to: "/guides", icon: BookIcon, labelKey: "nav.guides", end: false },
  { to: "/admin", icon: ShieldIcon, labelKey: "nav.admin", end: false },
];

interface LayoutProps {
  children: ReactNode;
  /** Warms a tab's code and primary data on navigation intent or swipe. */
  prefetchRoute?: (path: string, options?: RouteIntentPrefetchOptions) => void;
}

export default function Layout(props: LayoutProps) {
  const { user, sessionExpired } = useAuth();
  return (
    <PulseProvider userId={user?.id} paused={sessionExpired}>
      <LayoutShell {...props} />
    </PulseProvider>
  );
}

function LayoutShell({ children, prefetchRoute }: LayoutProps) {
  const { t } = useTranslation();
  const { user, sessionExpired } = useAuth();
  const hasStatusBanner = useActiveStatusBanner() !== null;
  const { owner_name: ownerName } = useAppConfig();
  useEffect(() => {
    setOwnerNameVariable(ownerName);
  }, [ownerName]);
  const [reportOpen, setReportOpen] = useState(false);
  const [hasOpenedReport, setHasOpenedReport] = useState(false);
  const [reportRequestKey, setReportRequestKey] = useState(0);
  const [reportOptions, setReportOptions] = useState<OpenReportIssueOptions>({});
  const { showToast } = useToast();

  const openReportIssue = useCallback((options: OpenReportIssueOptions = {}) => {
    LayoutReportHost.reset();
    setReportOptions(options);
    setReportRequestKey((k) => k + 1);
    setHasOpenedReport(true);
    setReportOpen(true);
  }, []);

  const closeReportIssue = useCallback(() => {
    setReportOpen(false);
  }, []);

  // The sheet's own chunk failed (usually offline): close it and say so,
  // so the button is never a dead end and the page behind stays put.
  const handleReportLoadError = useCallback(() => {
    setReportOpen(false);
    showToast({
      id: `report-load-${Date.now()}`,
      type: "error",
      title: t("errorBoundary.chunkLoadTitle"),
      message: t("errorBoundary.chunkLoadFailed"),
    });
  }, [showToast, t]);

  const handleReportSubmitted = useCallback(
    (result: ReportIssueResult) => {
      LayoutReportHost.reset();
      setReportOpen(false);
      const message =
        result.message ||
        t("triage.reportSuccess", { owner: ownerName });
      showToast({
        id: `report-${Date.now()}`,
        type: "success",
        title: reportOptions.successToastTitle || t("triage.reportSentTitle"),
        message,
      });
      reportOptions.onSubmitted?.(result);
    },
    [ownerName, reportOptions, showToast, t],
  );

  const reportIssueController = useMemo<ReportIssueController>(
    () => ({ openReportIssue }),
    [openReportIssue],
  );
  const location = useLocation();
  const navigate = useNavigate();
  const shellRef = useRef<HTMLDivElement>(null);
  const mainRef = useRef<HTMLElement>(null);
  const keyboardOpen = useSoftKeyboard();
  useVisualViewportFit(shellRef);

  // Pages render into this through <SidebarSlot>. Held in state rather than a
  // ref so a page mounting alongside the sidebar re-renders once the node
  // actually exists.
  const [slotNode, setSlotNode] = useState<HTMLElement | null>(null);
  const slotRef = useCallback((node: HTMLDivElement | null) => setSlotNode(node), []);
  const [detailSlotNode, setDetailSlotNode] = useState<HTMLElement | null>(null);

  // Every screen shares one scroller except Chat, which owns its own pinned
  // header, scrolling thread, and pinned composer. Locking `<main>` to
  // `overflow-hidden` on Chat stops drags on the composer or header from ever
  // scrolling the outer shell and trapping the thread.
  const section = location.pathname.split("/")[1] ?? "";
  const isChatPane = location.pathname === "/";
  useEffect(() => {
    // Every pathname, not just every section: a guide opened from the bottom of
    // the Help list must not start scrolled halfway down.
    mainRef.current?.scrollTo({ top: 0 });
  }, [location.pathname]);

  // Mobile browsers can still nudge window scroll when focusing an input even
  // with overflow hidden on html/body; snap it straight back so the shell stays
  // anchored to the screen.
  useEffect(() => {
    const resetRootScroll = () => {
      if (window.scrollX !== 0 || window.scrollY !== 0) {
        window.scrollTo(0, 0);
      }
    };
    window.addEventListener("scroll", resetRootScroll, { passive: true });
    return () => window.removeEventListener("scroll", resetRootScroll);
  }, []);

  const isAdmin = user?.role === "admin";
  const badges: Partial<Record<TabRoute, number>> = {
    "/subtitles": useSubtitlesBadge(section),
    "/admin": useAdminBadge(isAdmin, section),
  };
  const badgeLabel = (to: TabRoute, count: number) =>
    to === "/admin" ? t("admin.tabBadge", { count }) : t("subtitles.tabBadge", { count });

  // Keep this device's notification subscription filed under whoever is
  // signed in on it now, and self-heal after SW updates or app resumes.
  useEffect(() => {
    if (!user?.id || sessionExpired) return;
    const userId = user.id;
    let cancelled = false;
    let lastSync = Date.now();
    let idleId: number | undefined;
    let timerId: number | undefined;

    const triggerInitialSync = () => {
      if (cancelled) return;
      lastSync = Date.now();
      void syncPush({ userId });
    };

    if (typeof window.requestIdleCallback === "function") {
      idleId = window.requestIdleCallback(triggerInitialSync, { timeout: 2000 });
    } else {
      timerId = window.setTimeout(triggerInitialSync, 1500);
    }

    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      if (Date.now() - lastSync < 15 * 60 * 1000) return;
      lastSync = Date.now();
      void syncPush({ userId });
    };
    const onControllerChange = () => {
      lastSync = Date.now();
      clearPushSyncFingerprint();
      void syncPush({ userId, force: true });
    };

    document.addEventListener("visibilitychange", onVisible);
    navigator.serviceWorker?.addEventListener("controllerchange", onControllerChange);
    return () => {
      cancelled = true;
      if (idleId !== undefined && typeof window.cancelIdleCallback === "function") {
        window.cancelIdleCallback(idleId);
      }
      if (timerId !== undefined) {
        window.clearTimeout(timerId);
      }
      document.removeEventListener("visibilitychange", onVisible);
      navigator.serviceWorker?.removeEventListener("controllerchange", onControllerChange);
    };
  }, [user?.id, sessionExpired]);

  // A tapped notification opens its screen inside the running app (see the
  // service worker) rather than reloading it.
  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;
    const onMessage = (event: MessageEvent) => {
      const data = event.data as { type?: string; path?: string } | null;
      if (data?.type === "open-path" && typeof data.path === "string" && data.path.startsWith("/")) {
        navigate(data.path);
      }
    };
    navigator.serviceWorker.addEventListener("message", onMessage);
    return () => navigator.serviceWorker.removeEventListener("message", onMessage);
  }, [navigate]);

  // Five tabs at most, as on iOS, Profile always last. The role comes from the
  // cached user on the first paint, so the bar does not change under a thumb.
  const tabRoutes = tabsForRole(user?.role);
  const tabs = TABS.filter((tab) => tabRoutes.includes(tab.to));
  // The sidebar has room to keep Help for the owner as well.
  const sidebarLinks = isAdmin ? [...tabs, ...TABS.filter((tab) => tab.to === "/guides")] : tabs;

  const matches = (tab: Tab) =>
    tab.end ? location.pathname === tab.to : location.pathname.startsWith(tab.to);
  // Help sits under Profile for the owner, who has no Help tab.
  const accountActive = (isAdmin ? ["/account", "/guides"] : ["/account"]).some((p) =>
    location.pathname.startsWith(p),
  );
  const activeIndex = accountActive ? tabs.length : tabs.findIndex(matches);
  const sidebarActiveIndex = sidebarLinks.findIndex(matches);
  const lastSidebarIndexRef = useRef(0);
  if (sidebarActiveIndex >= 0) {
    lastSidebarIndexRef.current = sidebarActiveIndex;
  }
  const lastMobileIndexRef = useRef(0);
  if (activeIndex >= 0) {
    lastMobileIndexRef.current = activeIndex;
  }
  const mobileTabCount = tabs.length + 1;

  // Swiping between tabs follows the tab bar's order. Only on a tab's own
  // first screen: deeper screens (a guide) keep their drags.
  const mobilePillRef = useRef<HTMLSpanElement>(null);
  const swipeLeadingRef = useRef<TabSwipeLeadingHandler | null>(null);
  const hoverPrefetchRef = useRef<HoverPrefetchController | null>(null);
  useEffect(() => () => hoverPrefetchRef.current?.cancel(), []);

  const triggerPrefetch = useCallback(
    (to: string) => {
      if (!prefetchRoute) return;
      if (isSameRouteTarget(to, location.pathname, location.search)) return;
      prefetchRoute(to, { isAdmin });
    },
    [prefetchRoute, location.pathname, location.search, isAdmin],
  );

  const getNavPrefetchHandlers = (to: string) => ({
    onPointerEnter: (event: PointerEvent<HTMLAnchorElement>) => {
      if (event.pointerType === "touch") return;
      if (!prefetchRoute || isSameRouteTarget(to, location.pathname, location.search)) return;
      if (!hoverPrefetchRef.current) {
        hoverPrefetchRef.current = createHoverPrefetchController();
      }
      hoverPrefetchRef.current.schedule(to, triggerPrefetch);
    },
    onPointerLeave: () => {
      hoverPrefetchRef.current?.cancel(to);
    },
    onFocus: () => {
      hoverPrefetchRef.current?.cancel();
      triggerPrefetch(to);
    },
    onTouchStart: () => {
      hoverPrefetchRef.current?.cancel();
      triggerPrefetch(to);
    },
  });

  const swipeIndex = tabRoutes.findIndex((to) => to === location.pathname);
  const swipeStateRef = useRef({
    routes: tabRoutes,
    index: swipeIndex,
    navigate,
    prefetch: triggerPrefetch,
  });
  swipeStateRef.current = {
    routes: tabRoutes,
    index: swipeIndex,
    navigate,
    prefetch: triggerPrefetch,
  };
  const swipeEnabled = swipeIndex >= 0;
  const tabSwipeTouchAction = swipeEnabled && isTouchDevice() ? "touch-pan-y lg:touch-auto" : "";

  useEffect(() => {
    const main = mainRef.current;
    if (!swipeEnabled || !main || typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    const narrow = window.matchMedia("(max-width: 1023px)");
    let cancelled = false;
    let loading = false;
    let detach: (() => void) | null = null;

    const loadAndAttach = () => {
      if (cancelled || loading || detach || !narrow.matches) return;
      loading = true;
      void import("../hooks/useTabSwipe")
        .then(({ attachTabSwipe }) => {
          loading = false;
          if (cancelled || !narrow.matches || detach) return;
          detach = attachTabSwipe({
            main,
            getPill: () => mobilePillRef.current,
            getState: () => swipeStateRef.current,
            leading: swipeLeadingRef,
          });
        })
        .catch(() => {
          loading = false;
        });
    };

    const onMediaChange = () => {
      if (narrow.matches) {
        loadAndAttach();
      } else if (detach) {
        detach();
        detach = null;
      }
    };

    if (narrow.matches) {
      loadAndAttach();
    }
    if (typeof narrow.addEventListener === "function") {
      narrow.addEventListener("change", onMediaChange);
    } else if (typeof narrow.addListener === "function") {
      narrow.addListener(onMediaChange);
    }

    return () => {
      cancelled = true;
      if (typeof narrow.removeEventListener === "function") {
        narrow.removeEventListener("change", onMediaChange);
      } else if (typeof narrow.removeListener === "function") {
        narrow.removeListener(onMediaChange);
      }
      detach?.();
      detach = null;
    };
  }, [swipeEnabled]);

  // Tapping the tab you are already on goes back to the top of it, as on
  // iOS. From a screen deeper in the section (a guide, Server under Profile)
  // the link's own navigation already returns to the section's first screen.
  const onTabClick = (to: string) => (event: MouseEvent<HTMLAnchorElement>) => {
    if (location.pathname !== to) return;
    event.preventDefault();
    scrollElementTo(mainRef.current, { top: 0 });
    announceTabReselect(to);
  };

  return (
    <div
      ref={shellRef}
      data-keyboard={keyboardOpen ? "open" : "closed"}
      className="fixed inset-0 flex w-full overflow-hidden bg-canvas text-label"
      style={{ paddingLeft: "var(--safe-left)", paddingRight: "var(--safe-right)" }}
    >
      <Ambient />
      <SkipToContentLink targetRef={mainRef} />
      {/* ---------------------------------------------------------------
          Desktop sidebar. Replaces the tab bar from `lg` up: a bottom bar is
          a thumb pattern, and on a mouse-driven screen it puts navigation as
          far from the eye as possible.
         --------------------------------------------------------------- */}
      <aside className="relative z-[1] hidden w-[272px] shrink-0 flex-col border-r border-sep bg-[rgb(23_21_20/0.6)] backdrop-blur-xl lg:flex">
        <NavLink
          to="/"
          onClick={onTabClick("/")}
          {...getNavPrefetchHandlers("/")}
          className="flex items-center gap-3 px-5 pb-4 pt-6 transition-opacity hover:opacity-80"
        >
          <BrandMark />
          <span className="text-title3 font-bold text-label">
            Morpice<span className="text-accent-text">Hub</span>
          </span>
        </NavLink>

        <nav aria-label={t("nav.primaryAria", { defaultValue: "Primary" })} className="px-3">
          <div className="relative">
            <span
              aria-hidden="true"
              data-sidebar-active-pill=""
              className={`pointer-events-none absolute inset-x-0 top-0 h-11 rounded-xl bg-fill-2 shadow-[inset_0_0.5px_0_rgb(255_255_255/0.09)] transition-[transform,opacity] duration-300 ease-spring ${
                sidebarActiveIndex >= 0 ? "opacity-100" : "opacity-0"
              }`}
              style={{
                transform: `translate3d(0, calc(${lastSidebarIndexRef.current} * 2.875rem), 0)`,
              }}
            />
            <ul className="relative z-10 space-y-0.5">
              {sidebarLinks.map(({ to, icon: Icon, labelKey, end }) => (
                <li key={to}>
                  <NavLink
                    to={to}
                    end={end}
                    onClick={onTabClick(to)}
                    {...getNavPrefetchHandlers(to)}
                    className={({ isActive }) =>
                      [
                        "relative flex h-11 items-center gap-3 rounded-xl px-3 text-callout font-medium transition-colors duration-200",
                        isActive ? "text-label" : "text-label-2 hover:bg-fill hover:text-label",
                      ].join(" ")
                    }
                  >
                    {({ isActive }) => (
                      <>
                        <Icon
                          className={`h-5 w-5 transition-transform duration-200 ${
                            isActive ? "scale-105 text-accent-text [stroke-width:2.1]" : ""
                          }`}
                        />
                        <span className="flex-1">{t(labelKey)}</span>
                        <TabBadge count={badges[to]} label={badgeLabel} to={to} />
                      </>
                    )}
                  </NavLink>
                </li>
              ))}
            </ul>
          </div>
        </nav>

        {/* Pages contribute here — the chat puts its conversation list in it. */}
        <div ref={slotRef} className="mt-3 flex min-h-0 flex-1 flex-col overflow-hidden" />

        <div className="border-t border-sep p-3">
          <NavLink
            to="/account"
            {...getNavPrefetchHandlers("/account")}
            className={({ isActive }) =>
              `flex items-center gap-3 rounded-xl px-2.5 py-2 transition-colors ${
                isActive ? "bg-fill-2" : "hover:bg-fill"
              }`
            }
          >
            <Avatar user={user} size={34} />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-subhead font-semibold text-label">
                {user?.username}
              </span>
              <span className="block truncate text-footnote text-label-2">
                {isAdmin ? t("account.owner") : t("account.member")}
              </span>
            </span>
          </NavLink>
        </div>
      </aside>

      <div
        data-status-banner={hasStatusBanner ? "active" : undefined}
        className="relative z-[1] flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
      >
        <StatusBannerSlot />
        <main
          id="main-content"
          ref={mainRef}
          tabIndex={-1}
          className={[
            isChatPane
              ? "relative flex min-h-0 flex-1 flex-col overflow-hidden overscroll-none focus:outline-none"
              : "relative flex min-h-0 flex-1 flex-col overflow-y-auto overflow-x-hidden overscroll-contain focus:outline-none",
            tabSwipeTouchAction,
          ]
            .filter(Boolean)
            .join(" ")}
        >
          <ReportIssueContextValue.Provider value={reportIssueController}>
            <TabSwipeLeadingContext.Provider value={swipeLeadingRef}>
              <SidebarSlotProvider value={slotNode}>
                <DetailSlotProvider value={detailSlotNode}>{children}</DetailSlotProvider>
              </SidebarSlotProvider>
            </TabSwipeLeadingContext.Provider>
          </ReportIssueContextValue.Provider>
        </main>

        {/* Floating glass tab bar — phones and portrait tablets. */}
        <nav
          aria-label={t("nav.tabBarAria", { defaultValue: "Tabs" })}
          className={[
            "pointer-events-none absolute inset-x-0 bottom-0 z-40 flex justify-center px-3 transition-[transform,opacity] duration-300 ease-smooth min-[375px]:px-4 sm:px-6 lg:hidden",
            keyboardOpen ? "translate-y-[calc(100%+24px)] opacity-0" : "translate-y-0 opacity-100",
          ].join(" ")}
          style={{ paddingBottom: "var(--tabbar-bottom)" }}
          aria-hidden={keyboardOpen || undefined}
        >
          <div
            className="glass pointer-events-auto relative flex w-full max-w-[460px] touch-none rounded-full p-1 md:max-w-2xl"
            style={{ height: "var(--tabbar-h)" }}
          >
            <span aria-hidden="true" className="pointer-events-none absolute inset-1">
              <span
                ref={mobilePillRef}
                data-mobile-tab-pill=""
                className={`block h-full rounded-full bg-gradient-to-b from-[rgb(255_246_236/0.2)] to-[rgb(255_246_236/0.09)] shadow-[inset_0_1px_0_rgb(255_255_255/0.14)] transition-[transform,opacity] duration-300 ease-spring ${
                  activeIndex >= 0 ? "opacity-100" : "opacity-0"
                }`}
                style={{
                  width: `${100 / mobileTabCount}%`,
                  transform: `translate3d(${lastMobileIndexRef.current * 100}%, 0, 0)`,
                }}
              />
            </span>
            {tabs.map(({ to, icon: Icon, labelKey, end }, index) => {
              const active = index === activeIndex;
              return (
                <NavLink
                  key={to}
                  to={to}
                  end={end}
                  tabIndex={keyboardOpen ? -1 : undefined}
                  onClick={onTabClick(to)}
                  {...getNavPrefetchHandlers(to)}
                  className="tab-item relative"
                  data-active={active}
                >
                  <span className="relative">
                    <Icon className={`tab-icon transition-transform duration-200 ${active ? "scale-105" : ""}`} />
                    <TabBadge
                      count={badges[to]}
                      label={badgeLabel}
                      to={to}
                      compact
                      className="absolute -right-2 -top-1"
                    />
                  </span>
                  <span className="tab-label">{t(labelKey)}</span>
                </NavLink>
              );
            })}
            <NavLink
              to="/account"
              tabIndex={keyboardOpen ? -1 : undefined}
              onClick={onTabClick("/account")}
              {...getNavPrefetchHandlers("/account")}
              className="tab-item relative"
              data-active={accountActive}
              aria-current={accountActive ? "page" : undefined}
            >
              <span className="relative">
                <span className="tab-icon flex items-center justify-center">
                  <Avatar
                    user={user}
                    size={20}
                    className={accountActive ? "ring-[1.5px] !ring-accent-text" : ""}
                  />
                </span>
              </span>
              <span className="tab-label">{t("nav.account")}</span>
            </NavLink>
          </div>
        </nav>
      </div>

      {/* Third column from `xl` up: a page's <DetailSurface> opens in it. It
          has no width of its own, so it takes none while empty. */}
      <div ref={setDetailSlotNode} className="relative z-[1] hidden shrink-0 xl:flex" />

      {hasOpenedReport && (
        <QuietChunkBoundary
          resetKey={reportRequestKey}
          onRetry={LayoutReportHost.reset}
          onError={handleReportLoadError}
        >
          <Suspense fallback={null}>
            <LayoutReportHost
              reportOpen={reportOpen}
              reportRequestKey={reportRequestKey}
              reportOptions={reportOptions}
              username={user?.username || ""}
              ownerName={ownerName}
              closeReportIssue={closeReportIssue}
              handleReportSubmitted={handleReportSubmitted}
            />
          </Suspense>
        </QuietChunkBoundary>
      )}
    </div>
  );
}

function TabBadge({
  count = 0,
  label,
  to,
  compact,
  className,
}: {
  count?: number;
  label: (to: TabRoute, count: number) => string;
  to: TabRoute;
  compact?: boolean;
  className?: string;
}) {
  if (count <= 0) return null;
  return (
    <CountBadge count={count} label={label(to, count)} compact={compact} className={className} />
  );
}

/** A small count on a tab, like an app-icon badge. */
export function CountBadge({
  count,
  label,
  compact = false,
  className = "",
}: {
  count: number;
  label: string;
  compact?: boolean;
  className?: string;
}) {
  return (
    <span
      role="status"
      aria-label={label}
      className={[
        "flex items-center justify-center rounded-full bg-accent px-1 font-bold leading-none tabular-nums text-accent-on animate-scale-in",
        compact
          ? "h-4 min-w-[16px] text-[10px] shadow-[0_0_0_1.5px_var(--color-surface-pill)]"
          : "h-[18px] min-w-[18px] text-[11px] shadow-[0_0_0_2px_var(--color-surface-pill)]",
        className,
      ]
        .filter(Boolean)
        .join(" ")}
    >
      {count > 9 ? "9+" : count}
    </span>
  );
}

/**
 * Finished subtitle requests not looked at yet, from the pulse. Opening
 * Subtitles is looking, so the count is cleared there at once rather than
 * reappearing on the way out until the next pulse.
 */
function useSubtitlesBadge(section: string): number {
  const store = usePulseStore();
  const { subtitles_unseen: unseen } = usePulseBadges();
  const onSubtitles = section === "subtitles";
  useEffect(() => {
    if (onSubtitles && unseen > 0) store.clearSubtitlesUnseen();
  }, [onSubtitles, unseen, store]);
  return onSubtitles ? 0 : unseen;
}

/** Longest the approvals count goes unchecked while the owner is elsewhere. */
const ATTENTION_REFRESH_MS = 180_000;

/**
 * Everything waiting for the owner. The pulse counts open escalations and
 * stuck downloads; pending approvals are only in `/admin/attention`. That is
 * refreshed on the back of a pulse, when the pulse says attention changed or
 * the last check is old, and also feeds the breakdown in Account. On `/admin`
 * the page keeps it fresh itself.
 */
function useAdminBadge(isAdmin: boolean, section: string): number {
  const store = usePulseStore();
  const { attention } = usePulseBadges();
  const { openEscalations, pendingApprovals } = useAdminAttentionCounts(isAdmin);
  const checkedRef = useRef<{ rev: string; at: number } | null>(null);

  useEffect(() => {
    if (!isAdmin || section === "admin") return;
    const controller = new AbortController();
    const onPulse = () => {
      const { data } = store.getSnapshot();
      if (!data) return;
      const rev = data.rev.attention;
      const last = checkedRef.current;
      if (last && last.rev === rev && Date.now() - last.at < ATTENTION_REFRESH_MS) return;
      checkedRef.current = { rev, at: Date.now() };
      api.adminAttention({ force: true, signal: controller.signal }).catch(() => {
        // Try again on the next pulse.
        checkedRef.current = last;
      });
    };
    onPulse();
    const unsubscribe = store.subscribe(onPulse);
    return () => {
      unsubscribe();
      controller.abort();
    };
  }, [isAdmin, section, store]);

  // Resolving an escalation in Admin updates its count first; don't leave the
  // badge behind until the next tick.
  const escalationsRef = useRef(openEscalations);
  useEffect(() => {
    if (escalationsRef.current === openEscalations) return;
    escalationsRef.current = openEscalations;
    store.refresh();
  }, [openEscalations, store]);

  if (!isAdmin) return 0;
  return (store.getSnapshot().data ? attention : openEscalations) + pendingApprovals;
}

const BADGE_INITIAL_DELAY_MS = 1_500;
const BADGE_POLL_MS = 60_000;
const BADGE_IDLE_POLL_MS = 180_000;

/**
 * Finished subtitle requests the user hasn't looked at yet — the in-app
 * signal for people who never turned notifications on. Polls via `usePolling`
 * while signed in and away from `/subtitles`, pauses on `/subtitles` while
 * clearing the cached count to zero, and stays synchronized via cache
 * subscription without restarting on tab switches.
 *
 * `Layout` now reads the pulse instead; nothing mounts this any more.
 */
export function useUnseenSubtitles(signedIn: boolean, section: string, paused = false): number {
  const onSubtitles = section === "subtitles";
  const [count, setCount] = useState(() => {
    if (!signedIn || onSubtitles) return 0;
    return peekApiCache<{ unseen: number }>("/subtitles/unseen")?.unseen ?? 0;
  });
  const lastPayloadRef = useRef<{ unseen: number } | undefined>(
    signedIn && !onSubtitles ? peekApiCache<{ unseen: number }>("/subtitles/unseen") : undefined,
  );

  useEffect(() => {
    if (!signedIn) {
      lastPayloadRef.current = undefined;
      setCount(0);
      return;
    }
    if (onSubtitles) {
      lastPayloadRef.current = undefined;
      setCount(0);
      setApiCache("/subtitles/unseen", { unseen: 0 });
    }
  }, [signedIn, onSubtitles]);

  useEffect(() => {
    if (!signedIn) return;
    return subscribeApiCache<{ unseen: number }>("/subtitles/unseen", (data) => {
      if (data === undefined || onSubtitles) {
        lastPayloadRef.current = undefined;
        setCount(0);
      } else {
        lastPayloadRef.current = data;
        setCount(data.unseen);
      }
    });
  }, [signedIn, onSubtitles]);

  const poll = useCallback(async (signal: AbortSignal) => {
    const res = await api.unseenSubtitles({ signal, revalidate: "await" });
    if (signal.aborted || lastPayloadRef.current === res) return;
    lastPayloadRef.current = res;
    setCount(res.unseen);
  }, []);

  usePolling(poll, {
    activeMs: BADGE_POLL_MS,
    idleMs: BADGE_IDLE_POLL_MS,
    isActive: count > 0,
    enabled: signedIn && !onSubtitles && !paused,
    initialDelayMs: BADGE_INITIAL_DELAY_MS,
  });

  return onSubtitles ? 0 : count;
}

export type AdminAttentionCounts = {
  openEscalations: number;
  pendingApprovals: number;
  total: number;
};

const ZERO_ADMIN_ATTENTION: AdminAttentionCounts = {
  openEscalations: 0,
  pendingApprovals: 0,
  total: 0,
};

function readAdminAttentionCounts(data: AdminAttention | undefined): AdminAttentionCounts {
  if (!data) return ZERO_ADMIN_ATTENTION;
  const openEscalations = Math.max(0, data.open_escalations ?? 0);
  const pendingApprovals = Math.max(0, data.pending_approvals ?? 0);
  return {
    openEscalations,
    pendingApprovals,
    total: openEscalations + pendingApprovals,
  };
}

/**
 * Read-only subscription to the shared `/admin/attention` cache entry.
 * Exposes open escalations, pending approvals, and their combined total so
 * secondary screens (like AccountPage) reuse the polling already owned by
 * `Layout` and `AdminPage` without issuing extra API calls.
 */
export function useAdminAttentionCounts(enabled: boolean): AdminAttentionCounts {
  const [counts, setCounts] = useState<AdminAttentionCounts>(() =>
    enabled
      ? readAdminAttentionCounts(peekApiCache<AdminAttention>("/admin/attention"))
      : ZERO_ADMIN_ATTENTION,
  );

  useEffect(() => {
    if (!enabled) {
      setCounts(ZERO_ADMIN_ATTENTION);
      return;
    }
    const cached = readAdminAttentionCounts(peekApiCache<AdminAttention>("/admin/attention"));
    setCounts((prev) =>
      prev.openEscalations === cached.openEscalations &&
      prev.pendingApprovals === cached.pendingApprovals
        ? prev
        : cached,
    );
    return subscribeApiCache<AdminAttention>("/admin/attention", (data) => {
      const next = readAdminAttentionCounts(data);
      setCounts((prev) =>
        prev.openEscalations === next.openEscalations &&
        prev.pendingApprovals === next.pendingApprovals
          ? prev
          : next,
      );
    });
  }, [enabled]);

  return enabled ? counts : ZERO_ADMIN_ATTENTION;
}

/**
 * Open escalations and pending Pulsarr approvals needing owner action.
 * Polls `/admin/attention` via `usePolling` while away from `/admin` (slowing
 * down when idle), pauses on `/admin` where `AdminPage` owns the 60s overview
 * timer, and stays synchronized via cache subscription whenever
 * `api.adminAttention()` or `api.adminOverview()` updates from any page.
 *
 * `Layout` now reads the pulse instead; nothing mounts this any more.
 */
export function useAdminAttentionCount(enabled: boolean, section = "", paused = false): number {
  const [count, setCount] = useState(() => {
    if (!enabled) return 0;
    return readAdminAttentionCounts(peekApiCache<AdminAttention>("/admin/attention")).total;
  });
  const lastPayloadRef = useRef<AdminAttention | undefined>(
    enabled ? peekApiCache<AdminAttention>("/admin/attention") : undefined,
  );

  useEffect(() => {
    if (!enabled) {
      lastPayloadRef.current = undefined;
      setCount(0);
      return;
    }
    return subscribeApiCache<AdminAttention>("/admin/attention", (data) => {
      lastPayloadRef.current = data;
      setCount(readAdminAttentionCounts(data).total);
    });
  }, [enabled]);

  const poll = useCallback(async (signal: AbortSignal) => {
    const res = await api.adminAttention({ signal, revalidate: "await" });
    if (signal.aborted || lastPayloadRef.current === res) return;
    lastPayloadRef.current = res;
    setCount(readAdminAttentionCounts(res).total);
  }, []);

  usePolling(poll, {
    activeMs: BADGE_POLL_MS,
    idleMs: BADGE_IDLE_POLL_MS,
    isActive: count > 0,
    enabled: enabled && section !== "admin" && !paused,
    initialDelayMs: BADGE_INITIAL_DELAY_MS,
  });

  return enabled ? count : 0;
}

/** The brand glyph: a play triangle on a warm rounded tile. */
export function BrandMark({ size = 36 }: { size?: number }) {
  const uid = useId().replace(/:/g, "");
  const gradId = `bm-grad-${uid}`;
  const bloomId = `bm-bloom-${uid}`;
  const coneId = `bm-cone-${uid}`;
  const rimId = `bm-rim-${uid}`;
  const clipId = `bm-clip-${uid}`;
  const pathId = `bm-path-${uid}`;

  return (
    <span
      className="relative flex shrink-0 items-center justify-center overflow-hidden rounded-[26%] bg-canvas shadow-[0_8px_20px_-10px_rgb(242_114_18/0.45),inset_0_0.5px_0_rgb(255_240_226/0.22),inset_0_0_0_0.5px_rgb(216_140_90/0.22)]"
      style={{ width: size, height: size }}
    >
      <svg viewBox="0 0 512 512" className="h-full w-full" aria-hidden="true">
        <defs>
          <radialGradient id={bloomId} cx="54%" cy="50%" r="58%">
            <stop offset="0%" stopColor="#f27212" stopOpacity="0.24" />
            <stop offset="50%" stopColor="#d88c5a" stopOpacity="0.07" />
            <stop offset="100%" stopColor="#141211" stopOpacity="0" />
          </radialGradient>
          <linearGradient id={gradId} x1="10%" y1="45%" x2="94%" y2="55%">
            <stop offset="0%" stopColor="#fff8f2" />
            <stop offset="22%" stopColor="#f7ccb0" />
            <stop offset="56%" stopColor="#f27212" />
            <stop offset="86%" stopColor="#d88c5a" />
            <stop offset="100%" stopColor="#b04a14" />
          </linearGradient>
          <radialGradient id={coneId} cx="18%" cy="50%" r="82%">
            <stop offset="0%" stopColor="#fff8f2" stopOpacity="0.45" />
            <stop offset="44%" stopColor="#f27212" stopOpacity="0.22" />
            <stop offset="100%" stopColor="#141211" stopOpacity="0" />
          </radialGradient>
          <linearGradient id={rimId} x1="10%" y1="20%" x2="90%" y2="80%">
            <stop offset="0%" stopColor="#fff8f2" stopOpacity="0.62" />
            <stop offset="50%" stopColor="#fff8f2" stopOpacity="0.18" />
            <stop offset="100%" stopColor="#f27212" stopOpacity="0.08" />
          </linearGradient>
          <path
            id={pathId}
            d="M 112 188 C 112 162, 136 148, 160 160 C 190 176, 218 210, 240 232 C 246 238, 254 238, 260 231 C 288 198, 324 144, 354 122 C 376 106, 404 120, 404 150 L 404 362 C 404 388, 384 400, 366 400 C 348 400, 336 384, 336 360 L 336 244 C 336 236, 330 235, 325 241 C 302 270, 280 298, 262 314 C 252 321, 242 320, 232 312 C 212 295, 192 270, 175 248 C 170 242, 166 243, 166 251 L 166 328 C 166 348, 152 360, 138 360 C 122 360, 112 346, 112 328 Z"
          />
          <clipPath id={clipId}>
            <use href={`#${pathId}`} />
          </clipPath>
        </defs>
        <rect width="512" height="512" fill={`url(#${bloomId})`} />
        <use href={`#${pathId}`} fill={`url(#${gradId})`} />
        <g clipPath={`url(#${clipId})`}>
          <path d="M 100 182 L 425 96 L 425 416 L 100 330 Z" fill={`url(#${coneId})`} />
        </g>
        <use href={`#${pathId}`} fill="none" stroke={`url(#${rimId})`} strokeWidth="2.4" />
      </svg>
    </span>
  );
}

/**
 * Whether a text field has focus on a touch device — i.e. whether the
 * on-screen keyboard is up. Native apps lose the tab bar behind the keyboard;
 * here it steps aside so the composer can sit directly on top of it.
 */
function useSoftKeyboard(): boolean {
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!window.matchMedia("(pointer: coarse)").matches) return;
    const isTextField = (el: Element | null) =>
      el instanceof HTMLElement &&
      el.matches(
        'textarea, [contenteditable="true"], input:not([type="checkbox"]):not([type="radio"]):not([type="button"]):not([type="submit"]):not([type="range"])',
      );

    let timer: number | undefined;
    let baselineHeight = Math.max(window.innerHeight, window.visualViewport?.height ?? 0);
    let sawShrink = false;

    const currentHeight = () => window.visualViewport?.height ?? window.innerHeight;

    const onFocusIn = (event: FocusEvent) => {
      if (!isTextField(event.target as Element)) return;
      window.clearTimeout(timer);
      sawShrink = false;
      const h = currentHeight();
      if (h > baselineHeight) baselineHeight = h;
      setOpen(true);
    };
    // Focus hopping between two fields passes through "nothing focused" for
    // a moment; waiting a beat stops the bar flickering in between.
    const onFocusOut = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        const stillFocused = isTextField(document.activeElement);
        if (!stillFocused) sawShrink = false;
        setOpen(stillFocused);
      }, 120);
    };

    // On Android, pressing the system Back button or keyboard-dismiss key
    // hides the soft keyboard WITHOUT firing `focusout` on the focused input.
    // Watching viewport height lets us detect that dismissal, blur the field,
    // and restore the bottom tab bar immediately instead of stranding the UI.
    const onViewportResize = () => {
      const h = currentHeight();
      const focused = isTextField(document.activeElement);
      if (!focused) {
        if (h > baselineHeight) baselineHeight = h;
        return;
      }
      if (h > baselineHeight) baselineHeight = h;
      const loss = baselineHeight - h;
      if (loss > 100) {
        sawShrink = true;
      } else if (sawShrink && loss < 80) {
        sawShrink = false;
        window.clearTimeout(timer);
        setOpen(false);
        (document.activeElement as HTMLElement).blur();
        if (window.scrollY !== 0) window.scrollTo(0, 0);
      }
    };

    const onOrientationChange = () => {
      sawShrink = false;
      window.setTimeout(() => {
        if (!isTextField(document.activeElement)) {
          baselineHeight = currentHeight();
        }
      }, 300);
    };

    document.addEventListener("focusin", onFocusIn);
    document.addEventListener("focusout", onFocusOut);
    window.addEventListener("resize", onViewportResize);
    window.addEventListener("orientationchange", onOrientationChange);
    window.visualViewport?.addEventListener("resize", onViewportResize);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("focusin", onFocusIn);
      document.removeEventListener("focusout", onFocusOut);
      window.removeEventListener("resize", onViewportResize);
      window.removeEventListener("orientationchange", onOrientationChange);
      window.visualViewport?.removeEventListener("resize", onViewportResize);
    };
  }, []);

  return open;
}

/**
 * Keep the whole app inside the part of the screen the iOS keyboard leaves.
 *
 * iOS does not resize a page for its keyboard; it slides the page up under
 * it. For a chat that means the header disappears off the top and the
 * conversation behind the keyboard, leaving the composer floating alone.
 * While the keyboard is up this pins the shell to the visible area instead,
 * so header, messages and composer all stay in view, as in Messages.
 *
 * Android does not need it: `interactive-widget=resizes-content` in the
 * viewport meta already makes the layout itself shrink.
 */
function useVisualViewportFit(shellRef: RefObject<HTMLElement>) {
  useEffect(() => {
    const vv = window.visualViewport;
    const shell = shellRef.current;
    if (!vv || !shell || !isIOS()) return;

    let frame = 0;
    const apply = () => {
      frame = 0;
      // A pinch-zoom also shrinks the visual viewport; only a keyboard-sized
      // loss at normal scale counts.
      const keyboardUp = window.innerHeight - vv.height > 120 && Math.abs(vv.scale - 1) < 0.01;
      if (keyboardUp) {
        if (window.scrollY !== 0) window.scrollTo(0, 0);
        shell.style.height = `${vv.height}px`;
        shell.style.bottom = "auto";
        shell.style.transform = vv.offsetTop > 0 ? `translateY(${vv.offsetTop}px)` : "";
      } else {
        shell.style.height = "";
        shell.style.bottom = "";
        shell.style.transform = "";
      }
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(apply);
    };

    vv.addEventListener("resize", schedule);
    vv.addEventListener("scroll", schedule);
    return () => {
      cancelAnimationFrame(frame);
      vv.removeEventListener("resize", schedule);
      vv.removeEventListener("scroll", schedule);
      shell.style.height = "";
      shell.style.bottom = "";
      shell.style.transform = "";
    };
  }, [shellRef]);
}
