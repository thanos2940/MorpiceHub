import {
  Suspense,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import { Link, useNavigate, useSearchParams } from "react-router-dom";

import { subscribeApiTransport } from "../../api";
import { useAppConfig } from "../../appConfig";
import {
  AlertIcon,
  ChatIcon,
  CheckIcon,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  InfoIcon,
  LinkIcon,
  MonitorIcon,
  PhoneIcon,
  SendIcon,
  ShareIcon,
  SparklesIcon,
  TvIcon,
} from "../../components/Icons";
import {
  ChunkErrorBoundary,
  retryableLazy as lazy,
} from "../../components/ChunkErrorBoundary";
import { InlineErrorBanner } from "../../components/InlineErrorBanner";
import { useReportIssue } from "../../components/Layout";
import { BarButton, NavBar } from "../../components/NavBar";
import { ScrollFadeStrip } from "../../components/ScrollFadeStrip";
import { useToast } from "../../components/ToastProvider";
import type {
  DeviceType,
  GuideId,
  GuideIndexItem,
  GuideLang,
  LocalizedGuideContent,
} from "../../data/guidesTypes";
import { useTransitionFocus } from "../../hooks/useTransitionFocus";
import { haptic } from "../../utils/haptics";
import { scrollElementIntoView } from "../../utils/scroll";

// DeviceFrame and the 29 PlexMockups scenes are only rendered inside an active
// guide walkthrough. Defer them off the Step 1 / Step 2 wizard initial chunk
// and warm them when the user picks an issue.
const DeviceFrame = lazy(() => import("../../components/DeviceFrame"));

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

/** Scroll whichever pane this page lives in back to its top. */
function scrollPaneToTop(from: HTMLElement | null) {
  const pane = from?.closest(".overflow-y-auto") ?? document.getElementById("main-content");
  if (pane) pane.scrollTop = 0;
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

function DeviceFrameErrorBoundary({
  resetKey,
  errorMessage,
  children,
}: DeviceFrameErrorBoundaryProps) {
  return (
    <ChunkErrorBoundary
      resetKey={resetKey}
      onRetry={DeviceFrame.reset}
      className="w-full"
      renderFallback={({ retry }) => (
        <InlineErrorBanner
          message={errorMessage}
          onRetry={retry}
          className="w-full max-w-xl"
        />
      )}
    >
      {children}
    </ChunkErrorBoundary>
  );
}

export interface InteractiveGuideViewerProps {
  guide: GuideIndexItem;
  lang: GuideLang;
  signedIn: boolean;
  pageClass: string;
  guest?: ReactNode;
  guestHelp?: ReactNode;
  backTarget: string;
  loadGuideContent: (guideId: GuideId, lang: GuideLang) => Promise<LocalizedGuideContent>;
  parseStepParam: (raw: string | null, totalSteps: number) => number;
}

/**
 * Focused, Non-Overwhelming One-Step-at-a-Time Walkthrough
 */
export default function InteractiveGuideViewer({
  guide,
  lang,
  signedIn,
  pageClass,
  guest,
  guestHelp,
  backTarget,
  loadGuideContent,
  parseStepParam,
}: InteractiveGuideViewerProps) {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const { t } = useTranslation();
  const { owner_name: owner } = useAppConfig();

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
  const { showToast } = useToast();
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  const viewerRef = useRef<HTMLDivElement>(null);
  const stepHeadingRef = useRef<HTMLHeadingElement>(null);
  const celebrationHeadingRef = useRef<HTMLHeadingElement>(null);
  const { captureTrigger, scheduleFocus } = useTransitionFocus();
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
  }, [guide.id, lang, reloadToken, loadGuideContent]);

  // Reset celebration, scroll the pane to the top, and center the active device pill
  useEffect(() => {
    setShowCelebration(false);
    scrollPaneToTop(viewerRef.current);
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

  // Any step, device or finish change starts at the top of the pane, however it
  // was reached (buttons, a link, browser history).
  useEffect(() => {
    scrollPaneToTop(viewerRef.current);
  }, [platformId, safeStepIndex, showCelebration]);

  const view = showCelebration
    ? "celebration"
    : activePlatformContent && currentStep
      ? "steps"
      : loadError
        ? "error"
        : "loading";
  const prevViewRef = useRef({ view, platformId, safeStepIndex });
  useEffect(() => {
    const prev = prevViewRef.current;
    if (
      prev.view === view &&
      prev.platformId === platformId &&
      prev.safeStepIndex === safeStepIndex
    ) {
      return;
    }
    prevViewRef.current = { view, platformId, safeStepIndex };
    // Content arriving is not a move the reader made. Leaving any focus that is
    // already scheduled alone lets a quick retry still land on the step.
    if (prev.view === "loading") return;
    scheduleFocus([celebrationHeadingRef, stepHeadingRef], {
      allowFocusLost: prev.view !== "error",
    });
  }, [view, platformId, safeStepIndex, scheduleFocus]);

  const goToStep = (nextIndex: number) => {
    const clamped = Math.max(0, Math.min(totalSteps - 1, nextIndex));
    if (clamped !== safeStepIndex || showCelebration) captureTrigger();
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
      showToast({
        id: `guide-copy-${Date.now()}`,
        type: "success",
        title: t("guides.linkCopied"),
        message: t("guides.linkCopiedBody"),
        durationMs: 2500,
      });
    } catch {
      showToast({
        id: `guide-copy-err-${Date.now()}`,
        type: "error",
        title: t("guides.copyLinkFailedTitle"),
        message: t("guides.copyLinkFailedBody"),
        durationMs: 4000,
      });
    }
  };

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
        <CheckIcon className="h-4 w-4 animate-pop-in text-positive" />
      ) : (
        <LinkIcon className="h-4 w-4" />
      )}
    </button>
  ) : null;

  // Shared by the skeleton and the loaded step. On a narrow phone a long device
  // name moves to its own line instead of squeezing the step counter.
  const stepHeader = (
    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-footnote">
      <span className="shrink-0 font-semibold text-accent-text">
        {t("guides.stepOf", { current: safeStepIndex + 1, total: totalSteps })}
      </span>
      <div className="flex min-w-0 max-w-full items-center gap-2">
        <span className="min-w-0 text-label-2 [overflow-wrap:anywhere]">
          {activePlatformIndex.name[lang]}
        </span>
        {inlineShareButton}
      </div>
    </div>
  );

  return (
    <div ref={viewerRef} className={`${pageClass} animate-push-in`}>
      <NavBar
        title={guide.title[lang]}
        large
        back={{
          label: t("nav.guides"),
          onClick: () => {
            scrollPaneToTop(viewerRef.current);
            navigate(backTarget);
          },
        }}
        trailing={
          signedIn ? (
            <BarButton label={shareLabel} onClick={() => void share()}>
              {canShare ? (
                <ShareIcon className="h-5 w-5" />
              ) : copied ? (
                <CheckIcon className="h-5 w-5 animate-pop-in text-positive" />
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
          <div className="dot-field-halo relative flex flex-col items-center overflow-hidden rounded-card bg-surface px-6 py-10 text-center animate-scale-in">
            <div className="relative z-[1] flex h-20 w-20 items-center justify-center">
              <span
                aria-hidden="true"
                className="pointer-events-none absolute inset-0 rounded-full bg-positive/20 animate-ring-bloom"
              />
              <span className="relative flex h-16 w-16 items-center justify-center rounded-full tile-green animate-pop-in">
                <CheckIcon className="h-8 w-8 [stroke-width:2.6]" />
              </span>
            </div>
            <h2
              ref={celebrationHeadingRef}
              tabIndex={-1}
              className="relative z-[1] mt-5 text-title2 font-bold text-label focus:outline-none"
            >
              {t("guides.celebrationTitle")}
            </h2>
            <p className="relative z-[1] mt-2 max-w-sm text-body text-label-2">
              {t("guides.celebrationBody", { device: activePlatformIndex.name[lang] })}
            </p>
            <div className="relative z-[1] mt-8 flex w-full max-w-sm flex-col gap-2.5">
              {!signedIn && (
                <Link to="/login" className="btn btn-lg btn-filled w-full">
                  {t("guides.signInWithPlex")}
                </Link>
              )}
              <button
                type="button"
                onClick={() => {
                  scrollPaneToTop(viewerRef.current);
                  navigate("/guides");
                }}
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
            onRetry={() => {
              captureTrigger();
              setReloadToken((n) => n + 1);
            }}
          />
        ) : !activePlatformContent || !currentStep ? (
          <div
            role="status"
            aria-label={t("common.loading")}
            className="rounded-card bg-surface p-4 sm:p-6"
          >
            {stepHeader}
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
            {stepHeader}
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
                      "block h-[5px] w-full rounded-full transition-[background-color,box-shadow,opacity] duration-500",
                      idx <= safeStepIndex ? "bg-accent" : "bg-control-border",
                      idx === safeStepIndex
                        ? "shadow-[0_0_10px_color-mix(in_srgb,var(--color-accent)_55%,transparent)]"
                        : "",
                      idx < safeStepIndex ? "opacity-60" : "",
                    ].join(" ")}
                  />
                </button>
              ))}
            </div>

            <div key={`${platformId}-${safeStepIndex}`} className="animate-fade-up">
              <h2
                ref={stepHeadingRef}
                tabIndex={-1}
                className="mt-4 text-title2 font-bold text-label [overflow-wrap:anywhere] focus:outline-none"
              >
                {currentStep.action}
              </h2>

              <ul className="mt-4 space-y-3">
                {currentStep.details.map((detail, idx) => (
                  <li key={idx} className="flex items-start gap-3 text-body text-label">
                    <span className="mt-[9px] h-1.5 w-1.5 shrink-0 rounded-full bg-accent" />
                    <span className="min-w-0 break-words">{detail}</span>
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
                  className="btn btn-lg btn-filled min-w-0 flex-1"
                >
                  <span>{t("guides.nextStep")}</span>
                  <ChevronRight className="h-5 w-5 [stroke-width:2.2]" />
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    haptic();
                    captureTrigger();
                    setShowCelebration(true);
                  }}
                  className="btn btn-lg btn-filled min-w-0 flex-1"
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
            <div
              className="disclosure-panel"
              data-open={showWhy ? "true" : "false"}
            >
              <div className="overflow-hidden">
                <p id={whyPanelId} className="px-4 pb-4 text-subhead text-label-2">
                  {activeContent.whyItHappens}
                </p>
              </div>
            </div>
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
                <ChevronRight className="row-chevron h-5 w-5 shrink-0 text-label-3" />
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
                  <SendIcon className="h-[18px] w-[18px]" />
                </span>
                <span className="min-w-0 flex-1 text-body text-label">
                  {t("guides.notifyOwner", { owner })}
                </span>
                <ChevronRight className="row-chevron h-5 w-5 shrink-0 text-label-3" />
              </button>
            </div>
          </section>
        ) : (
          guestHelp
        )}
      </div>
    </div>
  );
}
