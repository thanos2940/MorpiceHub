import {
  Component,
  Suspense,
  lazy,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ErrorInfo,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";

import { subscribeApiTransport } from "../api";
import { useAppConfig } from "../appConfig";
import { useAuth } from "../auth";
import {
  AlertIcon,
  ChatIcon,
  CheckIcon,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  DiscordIcon,
  SendIcon,
  GuideIcon,
  InfoIcon,
  LinkIcon,
  MonitorIcon,
  PhoneIcon,
  ShareIcon,
  SparklesIcon,
  TvIcon,
} from "../components/Icons";
import { InlineErrorBanner } from "../components/InlineErrorBanner";
import { BrandMark, useReportIssue } from "../components/Layout";
import { BarButton, NavBar } from "../components/NavBar";
import { ScrollFadeStrip } from "../components/ScrollFadeStrip";
import type { ToastData } from "../components/Toast";
import {
  getGuideIndexById,
  guidesIndex,
  loadGuideContent,
  warmGuideContent,
} from "../data/guidesIndex";
import type {
  DeviceType,
  GuideIndexItem,
  GuideLang,
  GuidePlatformIndex,
  LocalizedGuideContent,
} from "../data/guidesTypes";
import { useTabReselect } from "../hooks/useTabReselect";
import { scrollElementIntoView } from "../utils/scroll";

// DeviceFrame and the 29 PlexMockups scenes are only rendered inside an active
// guide walkthrough. Defer them off the Step 1 / Step 2 wizard initial chunk
// and warm them when the user picks an issue.
const DeviceFrame = lazy(() => import("../components/DeviceFrame"));
const warmDeviceFrame = () => void import("../components/DeviceFrame");
const Toast = lazy(() =>
  import("../components/Toast").then((m) => ({ default: m.Toast })),
);

const CATEGORY_TILE: Record<GuideIndexItem["category"], string> = {
  playback: "tile-amber",
  subtitles: "tile-orange",
  setup: "tile-blue",
  requests: "tile-green",
};

const PLATFORM_TILE: Record<GuidePlatformIndex["icon"], string> = {
  tv: "tile-violet",
  "apple-tv": "tile-gray",
  mobile: "tile-blue",
  web: "tile-teal",
};

function PlatformIcon({ icon, className }: { icon: string; className: string }) {
  switch (icon) {
    case "tv":
    case "apple-tv":
      return <TvIcon className={className} />;
    case "mobile":
      return <PhoneIcon className={className} />;
    default:
      return <MonitorIcon className={className} />;
  }
}

/** Fixed-height placeholder matching DeviceFrame bezels to prevent layout shift. */
export function DeviceFramePlaceholder({ deviceType }: { deviceType: DeviceType }) {
  const { t } = useTranslation();
  const loadingLabel = t("guides.loadingPreview");

  if (deviceType === "mobile") {
    return (
      <div
        role="status"
        aria-label={loadingLabel}
        className="flex w-full justify-center select-none"
      >
        <div className="w-full max-w-[304px]">
          <div className="mx-auto min-h-[420px] rounded-[36px] border-[2.5px] border-sep bg-canvas p-2 shadow-2xl shadow-black/50">
            <div className="h-[396px] w-full rounded-[28px] border border-sep bg-surface-solid p-4">
              <div className="skeleton mx-auto h-3 w-16 rounded-full" />
              <div className="skeleton mt-6 h-4 w-3/4" />
              <div className="skeleton mt-3 h-3 w-1/2" />
              <div className="skeleton mt-6 h-32 w-full rounded-xl" />
              <div className="skeleton mt-4 h-10 w-full rounded-xl" />
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div
      role="status"
      aria-label={loadingLabel}
      className="flex w-full justify-center select-none"
    >
      <div className="w-full max-w-xl">
        <div className="mx-auto min-h-[268px] sm:min-h-[312px] rounded-2xl sm:rounded-3xl border border-sep bg-canvas p-2 sm:p-2.5 shadow-2xl shadow-black/50">
          <div className="flex min-h-[225px] sm:min-h-[268px] w-full flex-col justify-between rounded-xl sm:rounded-2xl border border-sep bg-surface-solid p-4">
            <div className="flex items-center justify-between gap-3">
              <div className="skeleton h-3.5 w-24" />
              <div className="skeleton h-3.5 w-16" />
            </div>
            <div className="space-y-3 py-4">
              <div className="skeleton h-4 w-2/3" />
              <div className="skeleton h-3 w-1/2" />
              <div className="skeleton h-12 w-full rounded-lg" />
            </div>
            <div className="flex items-center justify-between">
              <div className="skeleton h-3 w-20" />
              <div className="skeleton h-5 w-16 rounded-full" />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

interface DeviceFrameErrorBoundaryProps {
  resetKey: string;
  errorMessage: string;
  children: ReactNode;
}

interface DeviceFrameErrorBoundaryState {
  hasError: boolean;
  retryKey: number;
}

class DeviceFrameErrorBoundary extends Component<
  DeviceFrameErrorBoundaryProps,
  DeviceFrameErrorBoundaryState
> {
  state: DeviceFrameErrorBoundaryState = { hasError: false, retryKey: 0 };
  private unsubscribeTransport: (() => void) | null = null;

  static getDerivedStateFromError(): Partial<DeviceFrameErrorBoundaryState> {
    return { hasError: true };
  }

  componentDidMount() {
    this.unsubscribeTransport = subscribeApiTransport((event) => {
      if (event.type === "reconnect" && this.state.hasError) {
        this.setState((s) => ({ hasError: false, retryKey: s.retryKey + 1 }));
      }
    });
  }

  componentWillUnmount() {
    this.unsubscribeTransport?.();
    this.unsubscribeTransport = null;
  }

  componentDidCatch(_error: Error, _info: ErrorInfo) {
    // Handled via inline retry banner below.
  }

  componentDidUpdate(prevProps: DeviceFrameErrorBoundaryProps) {
    if (prevProps.resetKey !== this.props.resetKey && this.state.hasError) {
      this.setState({ hasError: false });
    }
  }

  render() {
    if (this.state.hasError) {
      return (
        <InlineErrorBanner
          message={this.props.errorMessage}
          onRetry={() => this.setState((s) => ({ hasError: false, retryKey: s.retryKey + 1 }))}
          className="w-full max-w-xl"
        />
      );
    }

    return <div key={this.state.retryKey} className="w-full">{this.props.children}</div>;
  }
}

/** Clamp a 1-based `?step=<n>` query param to a valid 0-based step index. */
export function parseStepParam(raw: string | null, totalSteps: number): number {
  const maxIndex = Math.max(0, totalSteps - 1);
  if (!raw || maxIndex === 0) return 0;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 1) return 0;
  return Math.min(parsed - 1, maxIndex);
}

/** Back destination from a guide walkthrough: Step 2 for multi-platform guides, Step 1 otherwise. */
export function getGuideBackTarget(
  guide: Pick<GuideIndexItem, "id" | "platforms">,
): string {
  return guide.platforms.length > 1 ? `/guides?issue=${guide.id}` : "/guides";
}

/** Scroll whichever pane this page lives in back to its top. */
function scrollPaneToTop(from: HTMLElement | null) {
  from?.closest(".overflow-y-auto")?.scrollTo({ top: 0 });
}

export default function GuidesPage() {
  const { t, i18n } = useTranslation();
  const { user, setLocale } = useAuth();
  const { owner_name: owner, discord_invite_url: discordInviteUrl } = useAppConfig();
  const { guideId } = useParams();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const rootRef = useRef<HTMLDivElement>(null);

  const lang = (i18n.language === "el" ? "el" : "en") as GuideLang;

  // Tapping the Help tab again resets /guides?issue=<guideId> (or a deep guide) back to /guides.
  useTabReselect("/guides", () => {
    if (guideId || searchParams.has("issue")) {
      navigate("/guides");
    }
    scrollPaneToTop(rootRef.current);
  });

  // Check if current guideId matches our structured guides index synchronously
  const activeGuide = useMemo<GuideIndexItem | undefined>(
    () => getGuideIndexById(guideId),
    [guideId],
  );

  // Wizard Step 2 selection synced via ?issue=<guideId>
  const issueParam = searchParams.get("issue");
  const wizardSelectedGuide = useMemo<GuideIndexItem | undefined>(() => {
    const found = getGuideIndexById(issueParam ?? undefined);
    return found && found.platforms.length > 1 ? found : undefined;
  }, [issueParam]);

  // Signed-out visitors have no tab bar, only the home indicator to clear.
  const pageClass = user ? "pb-tabbar" : "pb-[calc(var(--safe-bottom)+32px)]";
  const guest = !user ? <GuestActions lang={lang} setLocale={setLocale} /> : undefined;

  // 404 Guide Not Found fallback
  if (guideId && !activeGuide) {
    return (
      <div ref={rootRef} className={pageClass}>
        <NavBar
          title={t("nav.guides")}
          back={{ label: t("nav.guides"), onClick: () => navigate("/guides") }}
          trailing={guest}
        />
        <div className="mx-auto flex max-w-md flex-col items-center px-6 py-16 text-center animate-fade-up">
          <span className="flex h-16 w-16 items-center justify-center rounded-full bg-warning/[0.12] text-warning">
            <AlertIcon className="h-8 w-8" />
          </span>
          <h2 className="mt-5 text-title3 font-semibold text-label">{t("guides.notFoundTitle")}</h2>
          <p className="mt-2 text-body text-label-2">{t("guides.notFoundBlurb")}</p>
          <Link to="/guides" className="btn btn-filled mt-7">
            {t("guides.back")}
          </Link>
        </div>
      </div>
    );
  }

  // Active guide walkthrough
  if (guideId && activeGuide) {
    return (
      <InteractiveGuideViewer
        key={activeGuide.id}
        guide={activeGuide}
        lang={lang}
        signedIn={Boolean(user)}
        pageClass={pageClass}
        guest={guest}
      />
    );
  }

  // ==========================================
  // STEP 2 OF WIZARD: CHOOSE DEVICE
  // ==========================================
  if (wizardSelectedGuide) {
    return (
      <div ref={rootRef} className={`${pageClass} animate-push-in`}>
        <NavBar
          title={wizardSelectedGuide.title[lang]}
          large
          back={{
            label: t("nav.guides"),
            onClick: () => {
              setSearchParams({});
              scrollPaneToTop(rootRef.current);
            },
          }}
          trailing={guest}
        >
          <p className="mt-1 text-body text-label-2">{t("guides.wizardStep2Title")}</p>
        </NavBar>

        <div className="mx-auto w-full max-w-3xl px-5 sm:px-6 lg:px-8">
          <div className="group-list group-list-icons">
            {wizardSelectedGuide.platforms.map((platform) => (
              <button
                key={platform.id}
                type="button"
                onClick={() => navigate(`/guides/${wizardSelectedGuide.id}?device=${platform.id}`)}
                className="row row-press py-3"
              >
                <span className={`icon-tile ${PLATFORM_TILE[platform.icon]}`}>
                  <PlatformIcon icon={platform.icon} className="h-[18px] w-[18px] [stroke-width:2]" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-body font-medium text-label">
                    {platform.name[lang]}
                  </span>
                  <span className="mt-0.5 line-clamp-2 text-subhead text-label-2">
                    {platform.remoteTip?.[lang] || t("guides.defaultPlatformSub")}
                  </span>
                  <span className="mt-1 block text-footnote text-label-3">
                    {t("guides.stepsCount", { count: platform.stepCount })}
                  </span>
                </span>
                <ChevronRight className="h-5 w-5 shrink-0 text-label-3" />
              </button>
            ))}
          </div>
        </div>
      </div>
    );
  }

  // ==========================================
  // STEP 1 OF WIZARD: CHOOSE ISSUE
  // ==========================================
  return (
    <div ref={rootRef} className={pageClass}>
      <NavBar
        title={t("guides.title")}
        large
        leading={!user ? <GuestBrand /> : undefined}
        trailing={guest}
      >
        <p className="mt-1 text-body text-label-2">{t("guides.wizardStep1Sub")}</p>
      </NavBar>

      <div className="mx-auto w-full max-w-3xl space-y-8 px-5 sm:px-6 lg:px-8">
        <section>
          <h2 className="group-header">{t("guides.wizardStep1Title")}</h2>
          <div className="group-list group-list-icons">
            {guidesIndex.map((guide) => (
              <button
                key={guide.id}
                type="button"
                onClick={() => {
                  warmDeviceFrame();
                  warmGuideContent(guide.id, lang);
                  if (guide.platforms.length === 1) {
                    navigate(`/guides/${guide.id}?device=${guide.platforms[0].id}`);
                  } else {
                    setSearchParams({ issue: guide.id });
                    scrollPaneToTop(rootRef.current);
                  }
                }}
                className="row row-press py-3"
              >
                <span className={`icon-tile ${CATEGORY_TILE[guide.category]}`}>
                  <GuideIcon name={guide.icon} className="h-[18px] w-[18px] [stroke-width:2]" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-body font-medium text-label">{guide.title[lang]}</span>
                  <span className="mt-0.5 line-clamp-2 text-subhead text-label-2">
                    {guide.subtitle[lang]}
                  </span>
                </span>
                <ChevronRight className="h-5 w-5 shrink-0 text-label-3" />
              </button>
            ))}
          </div>
        </section>

        {/* The assistant is the fallback for signed-in users; guests get Discord + Sign in recovery. */}
        {user ? (
          <section className="group-list group-list-icons">
            <Link to="/" className="row row-press py-3">
              <span className="icon-tile tile-orange">
                <ChatIcon className="h-[18px] w-[18px] [stroke-width:2]" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-body font-medium text-label">
                  {t("guides.assistantCtaTitle")}
                </span>
                <span className="mt-0.5 block text-subhead text-label-2">
                  {t("guides.assistantCtaSub")}
                </span>
              </span>
              <ChevronRight className="h-5 w-5 shrink-0 text-label-3" />
            </Link>
          </section>
        ) : (
          <GuestHelpSection owner={owner} discordInviteUrl={discordInviteUrl} />
        )}
      </div>
    </div>
  );
}

function GuestBrand() {
  return (
    <Link
      to="/login"
      className="hit-44 -ml-1.5 flex h-11 w-11 items-center justify-center rounded-full"
      aria-label="MorpiceHub"
    >
      <BrandMark size={32} />
    </Link>
  );
}

/** Signed-out bar actions: language and a way in. */
function GuestActions({
  lang,
  setLocale,
}: {
  lang: GuideLang;
  setLocale: (l: string) => Promise<unknown> | void;
}) {
  const { t } = useTranslation();
  return (
    <>
      <button
        type="button"
        onClick={() => void setLocale(lang === "el" ? "en" : "el")}
        className="bar-btn bar-btn-icon text-subhead font-semibold"
        aria-label={t("guides.switchLanguageAria")}
      >
        {t("guides.switchLanguageShort")}
      </button>
      <Link
        to="/login"
        className="bar-btn whitespace-nowrap bg-accent px-3.5 text-subhead text-accent-on hover:bg-accent-hover sm:px-4"
      >
        {t("guides.signIn")}
      </Link>
    </>
  );
}

/** Signed-out recovery actions: Discord invite (when configured) and Sign in with Plex. */
function GuestHelpSection({
  owner,
  discordInviteUrl,
}: {
  owner: string;
  discordInviteUrl: string | null;
}) {
  const { t } = useTranslation();
  const discordUrl = discordInviteUrl?.trim() || null;

  return (
    <section>
      <h2 className="group-header">{t("guides.stillTrouble")}</h2>
      <div className="group-list group-list-icons">
        {discordUrl && (
          <a
            href={discordUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="row row-press py-3"
          >
            <span className="icon-tile tile-violet">
              <DiscordIcon className="h-[18px] w-[18px]" />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block text-body font-medium text-label">
                {t("guides.guestDiscordTitle", { owner })}
              </span>
              <span className="mt-0.5 block text-subhead text-label-2">
                {t("guides.guestDiscordSub")}
              </span>
            </span>
            <ChevronRight className="h-5 w-5 shrink-0 text-label-3" />
          </a>
        )}
        <Link to="/login" className="row row-press py-3">
          <span className="icon-tile tile-orange">
            <ChatIcon className="h-[18px] w-[18px] [stroke-width:2]" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block text-body font-medium text-label">
              {t("guides.guestSignInTitle")}
            </span>
            <span className="mt-0.5 block text-subhead text-label-2">
              {t("guides.guestSignInSub")}
            </span>
          </span>
          <ChevronRight className="h-5 w-5 shrink-0 text-label-3" />
        </Link>
      </div>
    </section>
  );
}

/**
 * Focused, Non-Overwhelming One-Step-at-a-Time Walkthrough
 */
function InteractiveGuideViewer({
  guide,
  lang,
  signedIn,
  pageClass,
  guest,
}: {
  guide: GuideIndexItem;
  lang: GuideLang;
  signedIn: boolean;
  pageClass: string;
  guest?: ReactNode;
}) {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const { t } = useTranslation();
  const {
    owner_name: owner,
    discord_invite_url: discordInviteUrl,
    discord_configured: discordConfigured,
  } = useAppConfig();

  // Derive active platform from URL ?device=... if present and valid
  const deviceParam = searchParams.get("device");
  const stepParam = searchParams.get("step");
  const platformId = useMemo(() => {
    if (deviceParam && guide.platforms.some((p) => p.id === deviceParam)) {
      return deviceParam;
    }
    return guide.platforms[0].id;
  }, [guide.platforms, deviceParam]);

  // Celebration state when user completes the guide
  const [showCelebration, setShowCelebration] = useState(false);

  // Copy-link feedback state
  const { openReportIssue } = useReportIssue();
  const [copied, setCopied] = useState(false);
  const [toast, setToast] = useState<ToastData | null>(null);
  const [hasShownToast, setHasShownToast] = useState(false);
  useEffect(() => {
    if (toast) setHasShownToast(true);
  }, [toast]);
  const copyTimerRef = useRef<number | null>(null);
  const viewerRef = useRef<HTMLDivElement>(null);
  const platformButtonRefs = useRef<Record<string, HTMLButtonElement | null>>({});

  // Collapsible explanation toggle
  const [showWhy, setShowWhy] = useState(false);
  const whyPanelId = useId();

  // Lazily loaded localized guide content
  const [loadedContent, setLoadedContent] = useState<LocalizedGuideContent | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [reloadToken, setReloadToken] = useState(0);
  const loadErrorRef = useRef(loadError);
  loadErrorRef.current = loadError;

  useEffect(() => {
    return subscribeApiTransport((event) => {
      if (event.type === "reconnect" && loadErrorRef.current) {
        setReloadToken((n) => n + 1);
      }
    });
  }, []);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    setLoadError(false);

    void loadGuideContent(guide.id, lang)
      .then((data) => {
        if (cancelled) return;
        setLoadedContent(data);
        setLoadError(false);
      })
      .catch(() => {
        if (cancelled) return;
        setLoadError(true);
      });

    return () => {
      cancelled = true;
    };
  }, [guide.id, lang, reloadToken]);

  // Reset celebration when switching platforms and scroll the active device pill into view
  useEffect(() => {
    setShowCelebration(false);
    scrollElementIntoView(platformButtonRefs.current[platformId], {
      inline: "center",
      block: "nearest",
    });
  }, [platformId, guide.id]);

  const activePlatformIndex = useMemo(() => {
    return guide.platforms.find((p) => p.id === platformId) || guide.platforms[0];
  }, [guide.platforms, platformId]);

  const activeContent =
    loadedContent && loadedContent.id === guide.id && loadedContent.lang === lang
      ? loadedContent
      : null;

  const activePlatformContent = useMemo(() => {
    if (!activeContent) return null;
    return (
      activeContent.platforms.find((p) => p.id === activePlatformIndex.id) ||
      activeContent.platforms[0] ||
      null
    );
  }, [activeContent, activePlatformIndex.id]);

  const totalSteps = activePlatformContent?.steps.length ?? activePlatformIndex.stepCount;
  const safeStepIndex = parseStepParam(stepParam, totalSteps);
  const currentStep = activePlatformContent
    ? activePlatformContent.steps[safeStepIndex] || activePlatformContent.steps[0]
    : null;
  const isLast = safeStepIndex === totalSteps - 1;

  const goToStep = (nextIndex: number) => {
    const clamped = Math.max(0, Math.min(totalSteps - 1, nextIndex));
    setSearchParams(
      { device: activePlatformIndex.id, step: String(clamped + 1) },
      { replace: true },
    );
    scrollPaneToTop(viewerRef.current);
  };

  // Use native Web Share sheet when available, otherwise copy the link with confirmation feedback.
  const canShare = typeof navigator !== "undefined" && typeof navigator.share === "function";
  const share = async () => {
    if (canShare) {
      try {
        await navigator.share({
          title: guide.title[lang],
          text: guide.subtitle[lang],
          url: window.location.href,
        });
      } catch {
        /* dismissed */
      }
      return;
    }

    try {
      if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) {
        throw new Error("Clipboard API unavailable");
      }
      await navigator.clipboard.writeText(window.location.href);
      setCopied(true);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopied(false);
        copyTimerRef.current = null;
      }, 2000);
      setToast({
        id: `guide-copy-${Date.now()}`,
        type: "success",
        title: t("guides.linkCopied"),
        message: t("guides.linkCopiedBody"),
        durationMs: 2500,
      });
    } catch {
      setToast({
        id: `guide-copy-err-${Date.now()}`,
        type: "error",
        title: t("guides.copyLinkFailedTitle"),
        message: t("guides.copyLinkFailedBody"),
        durationMs: 4000,
      });
    }
  };

  const backTarget = getGuideBackTarget(guide);
  const shareLabel = canShare
    ? t("guides.share")
    : copied
      ? t("guides.linkCopied")
      : t("guides.copyLink");

  const inlineShareButton = !signedIn ? (
    <button
      type="button"
      onClick={() => void share()}
      aria-label={shareLabel}
      title={shareLabel}
      className="hit-44 relative z-[1] inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-sep bg-fill text-label-2 transition-[background-color,color,transform] duration-200 hover:bg-fill-2 hover:text-label active:scale-95"
    >
      {canShare ? (
        <ShareIcon className="h-4 w-4" />
      ) : copied ? (
        <CheckIcon className="h-4 w-4 text-positive" />
      ) : (
        <LinkIcon className="h-4 w-4" />
      )}
    </button>
  ) : null;

  return (
    <div ref={viewerRef} className={`${pageClass} animate-push-in`}>
      {(hasShownToast || toast !== null) && (
        <Suspense fallback={null}>
          <Toast toast={toast} onClose={() => setToast(null)} />
        </Suspense>
      )}
      <NavBar
        title={guide.title[lang]}
        large
        back={{ label: t("nav.guides"), onClick: () => navigate(backTarget) }}
        trailing={
          signedIn ? (
            <BarButton label={shareLabel} onClick={() => void share()}>
              {canShare ? (
                <ShareIcon className="h-5 w-5" />
              ) : copied ? (
                <CheckIcon className="h-5 w-5 text-positive" />
              ) : (
                <LinkIcon className="h-5 w-5" />
              )}
            </BarButton>
          ) : (
            guest
          )
        }
      >
        <p className="mt-1 text-body text-label-2">{guide.subtitle[lang]}</p>
      </NavBar>

      <div className="mx-auto w-full max-w-3xl space-y-6 px-5 sm:px-6 lg:px-8">
        {/* Device picker (if more than 1 platform is supported) */}
        {guide.platforms.length > 1 && (
          <ScrollFadeStrip>
            {guide.platforms.map((p) => (
              <button
                key={p.id}
                ref={(el) => {
                  platformButtonRefs.current[p.id] = el;
                }}
                type="button"
                aria-pressed={platformId === p.id}
                title={p.name[lang]}
                onClick={() => {
                  setShowCelebration(false);
                  setSearchParams({ device: p.id, step: "1" }, { replace: true });
                  scrollPaneToTop(viewerRef.current);
                }}
                className="pill"
              >
                <PlatformIcon icon={p.icon} className="h-4 w-4" />
                <span>{p.shortName?.[lang] ?? p.name[lang]}</span>
              </button>
            ))}
          </ScrollFadeStrip>
        )}

        {showCelebration ? (
          <div className="flex flex-col items-center rounded-card bg-surface px-6 py-10 text-center animate-scale-in">
            <span className="flex h-16 w-16 items-center justify-center rounded-full tile-green">
              <CheckIcon className="h-8 w-8 [stroke-width:2.6]" />
            </span>
            <h2 className="mt-5 text-title2 font-bold text-label">
              {t("guides.celebrationTitle")}
            </h2>
            <p className="mt-2 max-w-sm text-body text-label-2">
              {t("guides.celebrationBody", { device: activePlatformIndex.name[lang] })}
            </p>
            <div className="mt-8 flex w-full max-w-sm flex-col gap-2.5">
              {!signedIn && (
                <Link to="/login" className="btn btn-lg btn-filled w-full">
                  {t("guides.signInWithPlex")}
                </Link>
              )}
              <button
                type="button"
                onClick={() => navigate("/guides")}
                className={`btn btn-lg ${signedIn ? "btn-filled" : "btn-gray"} w-full`}
              >
                {t("guides.allGuides")}
              </button>
              <button
                type="button"
                onClick={() => {
                  setShowCelebration(false);
                  goToStep(0);
                }}
                className="btn btn-lg btn-gray w-full"
              >
                {t("guides.reviewSteps")}
              </button>
            </div>
          </div>
        ) : loadError && !activePlatformContent ? (
          <InlineErrorBanner
            message={t("guides.loadFailed")}
            onRetry={() => setReloadToken((n) => n + 1)}
          />
        ) : !activePlatformContent || !currentStep ? (
          <div
            role="status"
            aria-label={t("common.loading")}
            className="rounded-card bg-surface p-4 sm:p-6"
          >
            <div className="flex items-center justify-between gap-3 text-footnote">
              <span className="shrink-0 font-semibold text-accent-text">
                {t("guides.stepOf", { current: safeStepIndex + 1, total: totalSteps })}
              </span>
              <div className="flex min-w-0 items-center gap-2">
                <span className="truncate text-label-2">{activePlatformIndex.name[lang]}</span>
                {inlineShareButton}
              </div>
            </div>
            <div className="-my-2.5 mt-1 flex gap-2">
              {Array.from({ length: totalSteps }, (_, idx) => (
                <div key={idx} className="flex min-h-[44px] flex-1 items-center">
                  <span
                    className={[
                      "block h-[5px] w-full rounded-full",
                      idx <= safeStepIndex ? "bg-accent" : "bg-fill-2",
                    ].join(" ")}
                  />
                </div>
              ))}
            </div>
            <div className="mt-4 space-y-3">
              <div className="skeleton h-7 w-3/4" />
              <div className="skeleton h-4 w-full" />
              <div className="skeleton h-4 w-5/6" />
            </div>
            <div className="mt-6 flex w-full justify-center">
              <DeviceFramePlaceholder
                deviceType={activePlatformIndex.deviceType}
              />
            </div>
          </div>
        ) : (
          <div className="rounded-card bg-surface p-4 sm:p-6">
            {/* Step progress */}
            <div className="flex items-center justify-between gap-3 text-footnote">
              <span className="shrink-0 font-semibold text-accent-text">
                {t("guides.stepOf", { current: safeStepIndex + 1, total: totalSteps })}
              </span>
              <div className="flex min-w-0 items-center gap-2">
                <span className="min-w-0 break-words text-right text-label-2">
                  {activePlatformIndex.name[lang]}
                </span>
                {inlineShareButton}
              </div>
            </div>
            <div className="-my-2.5 mt-1 flex gap-2">
              {activePlatformContent.steps.map((_, idx) => (
                <button
                  key={idx}
                  type="button"
                  onClick={() => goToStep(idx)}
                  aria-label={t("guides.stepOf", { current: idx + 1, total: totalSteps })}
                  aria-current={idx === safeStepIndex ? "step" : undefined}
                  className="flex min-h-[44px] flex-1 items-center"
                >
                  <span
                    className={[
                      "block h-[5px] w-full rounded-full transition-colors duration-500",
                      idx <= safeStepIndex ? "bg-accent" : "bg-control-border",
                      idx < safeStepIndex ? "opacity-60" : "",
                    ].join(" ")}
                  />
                </button>
              ))}
            </div>

            <div key={`${platformId}-${safeStepIndex}`} className="animate-fade-up">
              <h2 className="mt-4 text-title2 font-bold text-label">{currentStep.action}</h2>

              <ul className="mt-4 space-y-3">
                {currentStep.details.map((detail, idx) => (
                  <li key={idx} className="flex items-start gap-3 text-body text-label">
                    <span className="mt-[9px] h-1.5 w-1.5 shrink-0 rounded-full bg-accent" />
                    <span>{detail}</span>
                  </li>
                ))}
              </ul>

              <div className="mt-6 flex w-full justify-center">
                <DeviceFrameErrorBoundary
                  resetKey={`${guide.id}-${platformId}-${currentStep.scene}`}
                  errorMessage={t("guides.mockupLoadFailed")}
                >
                  <Suspense
                    fallback={
                      <DeviceFramePlaceholder
                        deviceType={activePlatformIndex.deviceType}
                      />
                    }
                  >
                    <DeviceFrame
                      deviceType={activePlatformIndex.deviceType}
                      scene={currentStep.scene}
                      schematicType={activePlatformIndex.schematicType}
                      altText={currentStep.action}
                      highlightLabel={currentStep.highlightLabel}
                      remoteTip={activePlatformIndex.remoteTip?.[lang]}
                      lang={lang}
                      className="w-full"
                    />
                  </Suspense>
                </DeviceFrameErrorBoundary>
              </div>

              {/* Pro tip & watch-out on the final step */}
              {activePlatformContent.proTip && isLast && (
                <div className="mt-6 flex gap-3 rounded-[16px] bg-warning/[0.1] p-4 animate-fade-down">
                  <SparklesIcon className="mt-0.5 h-5 w-5 shrink-0 text-warning" />
                  <p className="text-subhead text-label">
                    <span className="font-semibold text-warning">{t("guides.proTip")} </span>
                    <span className="text-label-2">{activePlatformContent.proTip}</span>
                  </p>
                </div>
              )}

              {activePlatformContent.watchOut && isLast && (
                <div className="mt-3 flex gap-3 rounded-[16px] bg-danger/[0.1] p-4 animate-fade-down">
                  <AlertIcon className="mt-0.5 h-5 w-5 shrink-0 text-danger-text" />
                  <p className="text-subhead text-label">
                    <span className="font-semibold text-danger-text">{t("guides.watchOut")} </span>
                    <span className="text-label-2">{activePlatformContent.watchOut}</span>
                  </p>
                </div>
              )}
            </div>

            <div className="mt-6 flex items-center gap-2.5">
              <button
                type="button"
                disabled={safeStepIndex === 0}
                onClick={() => goToStep(safeStepIndex - 1)}
                className="btn btn-lg btn-gray w-14 shrink-0 px-0"
                aria-label={t("guides.previous")}
                title={t("guides.previous")}
              >
                <ChevronLeft className="h-6 w-6 [stroke-width:2.2]" />
              </button>
              {!isLast ? (
                <button
                  type="button"
                  onClick={() => goToStep(safeStepIndex + 1)}
                  className="btn btn-lg btn-filled flex-1"
                >
                  <span>{t("guides.nextStep")}</span>
                  <ChevronRight className="h-5 w-5 [stroke-width:2.2]" />
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    setShowCelebration(true);
                    scrollPaneToTop(viewerRef.current);
                  }}
                  className="btn btn-lg btn-filled flex-1"
                >
                  <CheckIcon className="h-5 w-5 [stroke-width:2.4]" />
                  <span>{t("guides.finishGuide")}</span>
                </button>
              )}
            </div>
          </div>
        )}

        {/* Why this happens — quiet, collapsed by default */}
        {activeContent && (
          <div className="group-list">
            <button
              type="button"
              onClick={() => setShowWhy((v) => !v)}
              aria-expanded={showWhy}
              aria-controls={whyPanelId}
              className="row row-press"
            >
              <InfoIcon className="h-5 w-5 shrink-0 text-accent-text" />
              <span className="min-w-0 flex-1 text-body text-label">{t("guides.whyThisHappens")}</span>
              <ChevronDown
                className={`h-5 w-5 shrink-0 text-label-3 transition-transform duration-300 ${
                  showWhy ? "rotate-180" : ""
                }`}
              />
            </button>
            {showWhy && (
              <p id={whyPanelId} className="px-4 pb-4 text-subhead text-label-2 animate-fade-down">
                {activeContent.whyItHappens}
              </p>
            )}
          </div>
        )}

        {/* Still stuck? */}
        {signedIn ? (
          <section>
            <h2 className="group-header">{t("guides.stillTrouble")}</h2>
            <div className="group-list group-list-icons">
              <Link
                to="/"
                state={{
                  prompt: currentStep
                    ? `${guide.title[lang]}: ${currentStep.action}`
                    : guide.title[lang],
                }}
                className="row row-press"
              >
                <span className="icon-tile tile-orange">
                  <ChatIcon className="h-[18px] w-[18px] [stroke-width:2]" />
                </span>
                <span className="min-w-0 flex-1 text-body text-label">{t("guides.askAboutStep")}</span>
                <ChevronRight className="h-5 w-5 shrink-0 text-label-3" />
              </Link>
              <button
                type="button"
                onClick={() =>
                  openReportIssue({
                    initialSummary: t("guides.escalateSummary", {
                      guide: guide.title[lang],
                      device: activePlatformIndex.name[lang],
                    }),
                  })
                }
                className="row row-press w-full text-left"
              >
                <span className="icon-tile tile-violet">
                  {discordConfigured ? (
                    <DiscordIcon className="h-[18px] w-[18px]" />
                  ) : (
                    <SendIcon className="h-[18px] w-[18px]" />
                  )}
                </span>
                <span className="min-w-0 flex-1 text-body text-label">
                  {t("guides.notifyOwner", { owner })}
                </span>
                <ChevronRight className="h-5 w-5 shrink-0 text-label-3" />
              </button>
            </div>
          </section>
        ) : (
          <GuestHelpSection owner={owner} discordInviteUrl={discordInviteUrl} />
        )}
      </div>
    </div>
  );
}
