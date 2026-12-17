import {
  Component,
  Suspense,
  lazy,
  useCallback,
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
  GuideIcon,
  InfoIcon,
  MonitorIcon,
  PhoneIcon,
  ShareIcon,
  SparklesIcon,
  TvIcon,
} from "../components/Icons";
import { InlineErrorBanner } from "../components/InlineErrorBanner";
import { BrandMark } from "../components/Layout";
import { BarButton, NavBar } from "../components/NavBar";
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

// DeviceFrame and the 29 PlexMockups scenes are only rendered inside an active
// guide walkthrough. Defer them off the Step 1 / Step 2 wizard initial chunk
// and warm them when the user picks an issue.
const DeviceFrame = lazy(() => import("../components/DeviceFrame"));
const warmDeviceFrame = () => void import("../components/DeviceFrame");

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
function DeviceFramePlaceholder({ deviceType }: { deviceType: DeviceType }) {
  if (deviceType === "mobile") {
    return (
      <div
        role="status"
        aria-label="Loading preview"
        className="flex w-full justify-center select-none"
      >
        <div className="w-full max-w-[304px]">
          <div className="mx-auto min-h-[420px] rounded-[36px] border-[2.5px] border-white/[0.1] bg-[#0D0F12] p-2 shadow-2xl shadow-black/50">
            <div className="h-[396px] w-full rounded-[28px] border border-white/[0.06] bg-[#181A1C] p-4">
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
      aria-label="Loading preview"
      className="flex w-full justify-center select-none"
    >
      <div className="w-full max-w-xl">
        <div className="mx-auto min-h-[268px] sm:min-h-[312px] rounded-2xl sm:rounded-3xl border border-white/[0.1] bg-[#0D0F12] p-2 sm:p-2.5 shadow-2xl shadow-black/50">
          <div className="flex min-h-[225px] sm:min-h-[268px] w-full flex-col justify-between rounded-xl sm:rounded-2xl border border-white/[0.06] bg-[#181A1C] p-4">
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

  static getDerivedStateFromError(): Partial<DeviceFrameErrorBoundaryState> {
    return { hasError: true };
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

/** Scroll whichever pane this page lives in back to its top. */
function scrollPaneToTop(from: HTMLElement | null) {
  from?.closest(".overflow-y-auto")?.scrollTo({ top: 0 });
}

export default function GuidesPage() {
  const { t, i18n } = useTranslation();
  const { user, setLocale } = useAuth();
  const { guideId } = useParams();
  const navigate = useNavigate();
  const rootRef = useRef<HTMLDivElement>(null);

  // Wizard state for /guides
  const [wizardStep, setWizardStep] = useState<"issue" | "device">("issue");
  const [selectedGuideId, setSelectedGuideId] = useState<string | null>(null);

  const lang = (i18n.language === "el" ? "el" : "en") as GuideLang;

  // Tapping the Help tab again goes back to the list of issues.
  useTabReselect("/guides", () => {
    setWizardStep("issue");
    setSelectedGuideId(null);
  });

  // Check if current guideId matches our structured guides index synchronously
  const activeGuide = useMemo<GuideIndexItem | undefined>(
    () => getGuideIndexById(guideId),
    [guideId],
  );

  const wizardSelectedGuide = useMemo<GuideIndexItem | undefined>(
    () => getGuideIndexById(selectedGuideId ?? undefined),
    [selectedGuideId],
  );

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
  if (wizardStep === "device" && wizardSelectedGuide) {
    return (
      <div ref={rootRef} className={`${pageClass} animate-push-in`}>
        <NavBar
          title={wizardSelectedGuide.title[lang]}
          large
          back={{
            label: t("nav.guides"),
            onClick: () => {
              setWizardStep("issue");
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

      <div className="stagger mx-auto w-full max-w-3xl space-y-8 px-5 sm:px-6 lg:px-8">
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
                    setSelectedGuideId(guide.id);
                    setWizardStep("device");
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

        {/* The assistant is the fallback for anything a guide doesn't cover. */}
        {user && (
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
        )}
      </div>
    </div>
  );
}

function GuestBrand() {
  return (
    <Link
      to="/"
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
  setLocale: (l: string) => Promise<void> | void;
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
      <Link to="/" className="bar-btn bg-accent px-4 text-subhead text-accent-on hover:bg-accent-hover">
        {t("guides.signIn")}
      </Link>
    </>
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
  const { owner_name: owner } = useAppConfig();

  // Pick initial platform from URL ?device=... if present and valid
  const initialDeviceParam = searchParams.get("device");
  const defaultPlatformId = useMemo(() => {
    if (initialDeviceParam && guide.platforms.some((p) => p.id === initialDeviceParam)) {
      return initialDeviceParam;
    }
    return guide.platforms[0].id;
  }, [guide.platforms, initialDeviceParam]);

  // Selected platform tab
  const [platformId, setPlatformId] = useState<string>(defaultPlatformId);

  // Active step index (0-based) for the current platform
  const [activeStepIndex, setActiveStepIndex] = useState(0);

  // Celebration state when user completes the guide
  const [showCelebration, setShowCelebration] = useState(false);

  // Collapsible explanation toggle
  const [showWhy, setShowWhy] = useState(false);
  const whyPanelId = useId();

  // Lazily loaded localized guide content
  const [loadedContent, setLoadedContent] = useState<LocalizedGuideContent | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [reloadToken, setReloadToken] = useState(0);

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

  // Sync state if device query param changes
  useEffect(() => {
    if (initialDeviceParam && guide.platforms.some((p) => p.id === initialDeviceParam)) {
      setPlatformId(initialDeviceParam);
      setActiveStepIndex(0);
      setShowCelebration(false);
    }
  }, [initialDeviceParam, guide.platforms]);

  const platformsScrollRef = useRef<HTMLDivElement | null>(null);
  const platformButtonRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const [platformsScrollCue, setPlatformsScrollCue] = useState({ left: false, right: false });

  const updatePlatformsScrollCue = useCallback(() => {
    const el = platformsScrollRef.current;
    if (!el) return;
    const left = el.scrollLeft > 2;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 2;
    setPlatformsScrollCue((prev) =>
      prev.left === left && prev.right === right ? prev : { left, right },
    );
  }, []);

  useEffect(() => {
    if (guide.platforms.length <= 1) return;
    updatePlatformsScrollCue();
    const el = platformsScrollRef.current;
    if (!el) return;
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", updatePlatformsScrollCue);
      return () => window.removeEventListener("resize", updatePlatformsScrollCue);
    }
    const ro = new ResizeObserver(() => updatePlatformsScrollCue());
    ro.observe(el);
    return () => ro.disconnect();
  }, [updatePlatformsScrollCue, guide.id, guide.platforms.length, lang]);

  useEffect(() => {
    if (guide.platforms.length <= 1) return;
    const container = platformsScrollRef.current;
    const btn = platformButtonRefs.current[platformId];
    if (!container || !btn || container.scrollWidth <= container.clientWidth) return;
    if (typeof btn.scrollIntoView !== "function") return;
    const prefersReducedMotion =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    btn.scrollIntoView({
      behavior: prefersReducedMotion ? "auto" : "smooth",
      block: "nearest",
      inline: "center",
    });
  }, [guide.id, guide.platforms.length, platformId]);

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
  const safeStepIndex = Math.min(activeStepIndex, Math.max(0, totalSteps - 1));
  const currentStep = activePlatformContent
    ? activePlatformContent.steps[safeStepIndex] || activePlatformContent.steps[0]
    : null;
  const isLast = safeStepIndex === totalSteps - 1;

  // The system share sheet, so a guide can go straight to whoever needs it
  // (Messages, Viber, WhatsApp) with the right device already picked.
  const canShare = typeof navigator !== "undefined" && typeof navigator.share === "function";
  const share = async () => {
    try {
      await navigator.share({
        title: guide.title[lang],
        text: guide.subtitle[lang],
        url: window.location.href,
      });
    } catch {
      /* dismissed */
    }
  };

  return (
    <div className={`${pageClass} animate-push-in`}>
      <NavBar
        title={guide.title[lang]}
        large
        back={{ label: t("nav.guides"), onClick: () => navigate("/guides") }}
        trailing={
          <>
            {canShare && (
              <BarButton label={t("guides.share")} onClick={() => void share()}>
                <ShareIcon className="h-5 w-5" />
              </BarButton>
            )}
            {guest}
          </>
        }
      >
        <p className="mt-1 text-body text-label-2">{guide.subtitle[lang]}</p>
      </NavBar>

      <div className="stagger mx-auto w-full max-w-3xl space-y-6 px-5 sm:px-6 lg:px-8">
        {/* Device picker (if more than 1 platform is supported) */}
        {guide.platforms.length > 1 && (
          <div className="relative -mx-5 sm:mx-0">
            <div
              ref={platformsScrollRef}
              onScroll={updatePlatformsScrollCue}
              className="flex gap-2 overflow-x-auto px-5 pb-1 scrollbar-none sm:flex-wrap sm:overflow-visible sm:px-0 sm:pb-0"
            >
              {guide.platforms.map((p) => (
                <button
                  key={p.id}
                  ref={(node) => {
                    platformButtonRefs.current[p.id] = node;
                  }}
                  type="button"
                  aria-pressed={platformId === p.id}
                  title={p.name[lang]}
                  onClick={() => {
                    setPlatformId(p.id);
                    setActiveStepIndex(0);
                    setShowCelebration(false);
                    setSearchParams({ device: p.id }, { replace: true });
                  }}
                  className="pill"
                >
                  <PlatformIcon icon={p.icon} className="h-4 w-4" />
                  <span>{p.shortName?.[lang] ?? p.name[lang]}</span>
                </button>
              ))}
            </div>
            <div
              aria-hidden="true"
              className={`pointer-events-none absolute inset-y-0 left-0 w-10 bg-gradient-to-r from-canvas via-canvas/80 to-transparent transition-opacity duration-200 sm:hidden ${
                platformsScrollCue.left ? "opacity-100" : "opacity-0"
              }`}
            />
            <div
              aria-hidden="true"
              className={`pointer-events-none absolute inset-y-0 right-0 w-10 bg-gradient-to-l from-canvas via-canvas/80 to-transparent transition-opacity duration-200 sm:hidden ${
                platformsScrollCue.right ? "opacity-100" : "opacity-0"
              }`}
            />
          </div>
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
              <button
                type="button"
                onClick={() => navigate("/guides")}
                className="btn btn-lg btn-filled w-full"
              >
                {t("guides.allGuides")}
              </button>
              <button
                type="button"
                onClick={() => {
                  setActiveStepIndex(0);
                  setShowCelebration(false);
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
              <span className="font-semibold text-accent-text">
                {t("guides.stepOf", { current: safeStepIndex + 1, total: totalSteps })}
              </span>
              <span className="truncate text-label-2">{activePlatformIndex.name[lang]}</span>
            </div>
            <div className="-my-2.5 mt-0.5 flex gap-2">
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
              <DeviceFramePlaceholder deviceType={activePlatformIndex.deviceType} />
            </div>
          </div>
        ) : (
          <div className="rounded-card bg-surface p-4 sm:p-6">
            {/* Step progress */}
            <div className="flex items-baseline justify-between gap-3 text-footnote">
              <span className="shrink-0 font-semibold text-accent-text">
                {t("guides.stepOf", { current: safeStepIndex + 1, total: totalSteps })}
              </span>
              <span className="min-w-0 break-words text-right text-label-2">
                {activePlatformIndex.name[lang]}
              </span>
            </div>
            <div className="-my-2.5 mt-0.5 flex gap-2">
              {activePlatformContent.steps.map((_, idx) => (
                <button
                  key={idx}
                  type="button"
                  onClick={() => setActiveStepIndex(idx)}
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
                    fallback={<DeviceFramePlaceholder deviceType={activePlatformIndex.deviceType} />}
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
                  <AlertIcon className="mt-0.5 h-5 w-5 shrink-0 text-danger" />
                  <p className="text-subhead text-label">
                    <span className="font-semibold text-danger">{t("guides.watchOut")} </span>
                    <span className="text-label-2">{activePlatformContent.watchOut}</span>
                  </p>
                </div>
              )}
            </div>

            <div className="mt-6 flex items-center gap-2.5">
              <button
                type="button"
                disabled={safeStepIndex === 0}
                onClick={() => setActiveStepIndex((prev) => Math.max(0, prev - 1))}
                className="btn btn-lg btn-gray w-14 shrink-0 px-0"
                aria-label={t("guides.previous")}
                title={t("guides.previous")}
              >
                <ChevronLeft className="h-6 w-6 [stroke-width:2.2]" />
              </button>
              {!isLast ? (
                <button
                  type="button"
                  onClick={() => setActiveStepIndex((prev) => Math.min(totalSteps - 1, prev + 1))}
                  className="btn btn-lg btn-filled flex-1"
                >
                  <span>{t("guides.nextStep")}</span>
                  <ChevronRight className="h-5 w-5 [stroke-width:2.2]" />
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => setShowCelebration(true)}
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
        {signedIn && (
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
              <Link
                to="/"
                state={{
                  escalate: t("guides.escalateSummary", {
                    guide: guide.title[lang],
                    device: activePlatformIndex.name[lang],
                  }),
                }}
                className="row row-press"
              >
                <span className="icon-tile tile-violet">
                  <DiscordIcon className="h-[18px] w-[18px]" />
                </span>
                <span className="min-w-0 flex-1 text-body text-label">
                  {t("guides.notifyOwner", { owner })}
                </span>
                <ChevronRight className="h-5 w-5 shrink-0 text-label-3" />
              </Link>
            </div>
          </section>
        )}
      </div>
    </div>
  );
}
