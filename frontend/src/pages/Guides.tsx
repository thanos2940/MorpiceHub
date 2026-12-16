import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";

import { useAppConfig } from "../appConfig";
import { useAuth } from "../auth";
import DeviceFrame from "../components/DeviceFrame";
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
import { BrandMark } from "../components/Layout";
import { useTabReselect } from "../hooks/useTabReselect";
import { BarButton, NavBar } from "../components/NavBar";
import { guidesData, type GuidePlatform, type InteractiveGuide } from "../data/guidesData";

const CATEGORY_TILE: Record<InteractiveGuide["category"], string> = {
  playback: "tile-amber",
  subtitles: "tile-orange",
  setup: "tile-blue",
  requests: "tile-green",
};

const PLATFORM_TILE: Record<GuidePlatform["icon"], string> = {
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

  const lang = (i18n.language === "el" ? "el" : "en") as "el" | "en";

  // Tapping the Help tab again goes back to the list of issues.
  useTabReselect("/guides", () => {
    setWizardStep("issue");
    setSelectedGuideId(null);
  });

  // Check if current guideId matches our rich structured guides
  const activeGuide = useMemo<InteractiveGuide | undefined>(() => {
    if (!guideId) return undefined;
    return guidesData.find((g) => g.id === guideId);
  }, [guideId]);

  const wizardSelectedGuide = useMemo<InteractiveGuide | undefined>(() => {
    if (!selectedGuideId) return undefined;
    return guidesData.find((g) => g.id === selectedGuideId);
  }, [selectedGuideId]);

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
                    {t("guides.stepsCount", { count: platform.steps.length })}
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
            {guidesData.map((guide) => (
              <button
                key={guide.id}
                type="button"
                onClick={() => {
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
                  {t("guides.fallbackTitle")}
                </span>
                <span className="mt-0.5 block text-subhead text-label-2">
                  {t("guides.fallbackSub")}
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
  lang: "el" | "en";
  setLocale: (l: string) => Promise<void> | void;
}) {
  return (
    <>
      <button
        type="button"
        onClick={() => void setLocale(lang === "el" ? "en" : "el")}
        className="bar-btn bar-btn-icon text-subhead font-semibold"
        aria-label={lang === "el" ? "Switch to English" : "Αλλαγή σε Ελληνικά"}
      >
        {lang === "el" ? "EN" : "ΕΛ"}
      </button>
      <Link to="/" className="bar-btn bg-accent px-4 text-subhead text-accent-on hover:bg-accent-hover">
        {lang === "el" ? "Σύνδεση" : "Sign in"}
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
  guide: InteractiveGuide;
  lang: "el" | "en";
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

  // Sync state if device query param changes
  useEffect(() => {
    if (initialDeviceParam && guide.platforms.some((p) => p.id === initialDeviceParam)) {
      setPlatformId(initialDeviceParam);
      setActiveStepIndex(0);
      setShowCelebration(false);
    }
  }, [initialDeviceParam, guide.platforms]);

  const activePlatform = useMemo(() => {
    return guide.platforms.find((p) => p.id === platformId) || guide.platforms[0];
  }, [guide.platforms, platformId]);

  const totalSteps = activePlatform.steps.length;
  const safeStepIndex = Math.min(activeStepIndex, totalSteps - 1);
  const currentStep = activePlatform.steps[safeStepIndex] || activePlatform.steps[0];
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
              <BarButton label={lang === "el" ? "Κοινοποίηση" : "Share"} onClick={() => void share()}>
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
          <div className="-mx-5 flex gap-2 overflow-x-auto px-5 scrollbar-none sm:-mx-6 sm:px-6 lg:-mx-8 lg:px-8">
            {guide.platforms.map((p) => (
              <button
                key={p.id}
                type="button"
                aria-pressed={platformId === p.id}
                onClick={() => {
                  setPlatformId(p.id);
                  setActiveStepIndex(0);
                  setShowCelebration(false);
                  setSearchParams({ device: p.id }, { replace: true });
                }}
                className="pill"
              >
                <PlatformIcon icon={p.icon} className="h-4 w-4" />
                <span>{p.name[lang]}</span>
              </button>
            ))}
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
              {t("guides.celebrationBody", { device: activePlatform.name[lang] })}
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
        ) : (
          <div className="rounded-card bg-surface p-4 sm:p-6">
            {/* Step progress */}
            <div className="flex items-baseline justify-between gap-3 text-footnote">
              <span className="shrink-0 font-semibold text-accent-text">
                {t("guides.stepOf", { current: safeStepIndex + 1, total: totalSteps })}
              </span>
              <span className="min-w-0 break-words text-right text-label-2">
                {activePlatform.name[lang]}
              </span>
            </div>
            <div className="-my-2.5 mt-0.5 flex gap-2">
              {activePlatform.steps.map((_, idx) => (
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
              <h2 className="mt-4 text-title2 font-bold text-label">{currentStep.action[lang]}</h2>

              <ul className="mt-4 space-y-3">
                {currentStep.details[lang].map((detail, idx) => (
                  <li key={idx} className="flex items-start gap-3 text-body text-label">
                    <span className="mt-[9px] h-1.5 w-1.5 shrink-0 rounded-full bg-accent" />
                    <span>{detail}</span>
                  </li>
                ))}
              </ul>

              <div className="mt-6 flex w-full justify-center">
                <DeviceFrame
                  deviceType={activePlatform.deviceType}
                  scene={currentStep.scene}
                  schematicType={activePlatform.schematicType}
                  altText={currentStep.action[lang]}
                  highlightLabel={currentStep.highlightLabel?.[lang]}
                  remoteTip={activePlatform.remoteTip?.[lang]}
                  lang={lang}
                  className="w-full"
                />
              </div>

              {/* Pro tip & watch-out on the final step */}
              {activePlatform.proTip && isLast && (
                <div className="mt-6 flex gap-3 rounded-[16px] bg-warning/[0.1] p-4 animate-fade-down">
                  <SparklesIcon className="mt-0.5 h-5 w-5 shrink-0 text-warning" />
                  <p className="text-subhead text-label">
                    <span className="font-semibold text-warning">{t("guides.proTip")} </span>
                    <span className="text-label-2">{activePlatform.proTip[lang]}</span>
                  </p>
                </div>
              )}

              {activePlatform.watchOut && isLast && (
                <div className="mt-3 flex gap-3 rounded-[16px] bg-danger/[0.1] p-4 animate-fade-down">
                  <AlertIcon className="mt-0.5 h-5 w-5 shrink-0 text-danger" />
                  <p className="text-subhead text-label">
                    <span className="font-semibold text-danger">{t("guides.watchOut")} </span>
                    <span className="text-label-2">{activePlatform.watchOut[lang]}</span>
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
              {guide.whyItHappens[lang]}
            </p>
          )}
        </div>

        {/* Still stuck? */}
        {signedIn && (
          <section>
            <h2 className="group-header">{t("guides.stillTrouble")}</h2>
            <div className="group-list group-list-icons">
              <Link
                to="/"
                state={{ prompt: `${guide.title[lang]}: ${currentStep.action[lang]}` }}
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
                    device: activePlatform.name[lang],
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
