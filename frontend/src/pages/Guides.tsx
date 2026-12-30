import {
  Suspense,
  useEffect,
  useMemo,
  useRef,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import { Link, useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";

import { useAuth } from "../auth";
import {
  AlertIcon,
  ChatIcon,
  ChevronRight,
  GuideIcon,
  MonitorIcon,
  PhoneIcon,
  TvIcon,
  UserIcon,
} from "../components/Icons";
import { ChunkErrorBoundary, retryableLazy as lazy } from "../components/ChunkErrorBoundary";
import { BrandMark } from "../components/Layout";
import { NavBar } from "../components/NavBar";
import {
  getGuideIndexById,
  guidesIndex,
  loadGuideContent,
  warmGuideContent,
} from "../data/guidesIndex";
import type {
  GuideIndexItem,
  GuideLang,
  GuidePlatformIndex,
} from "../data/guidesTypes";
import { useTabReselect } from "../hooks/useTabReselect";
import { useTransitionFocus } from "../hooks/useTransitionFocus";

// InteractiveGuideViewer and DeviceFrame are only rendered inside an active
// guide walkthrough. Defer them off the Step 1 / Step 2 wizard initial chunk
// (which also keeps ui-shared off /guides) and warm them when the user hovers,
// focuses, or picks an issue.
const LazyInteractiveGuideViewer = lazy(() => import("./guides/InteractiveGuideViewer"));
const warmInteractiveGuideViewer = () => {
  void import("./guides/InteractiveGuideViewer").catch(() => {
    /* Chunk load failures are surfaced by ChunkErrorBoundary with a retry control. */
  });
};
const warmDeviceFrame = () => {
  void import("../components/DeviceFrame").catch(() => {
    /* Chunk load failures are surfaced by DeviceFrameErrorBoundary with a retry control. */
  });
};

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
  const pane = from?.closest(".overflow-y-auto") ?? document.getElementById("main-content");
  if (pane) pane.scrollTop = 0;
}

function GuideViewerFallback({
  guide,
  lang,
  pageClass,
  backLabel,
  onBack,
  guest,
}: {
  guide: GuideIndexItem;
  lang: GuideLang;
  pageClass: string;
  backLabel: string;
  onBack: () => void;
  guest?: ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <div className={pageClass}>
      <NavBar
        title={guide.title[lang]}
        large
        back={{ label: backLabel, onClick: onBack }}
        trailing={guest}
      >
        <p className="mt-1 text-body text-label-2">{guide.subtitle[lang]}</p>
      </NavBar>
      <div className="mx-auto w-full max-w-3xl px-5 sm:px-6 lg:px-8">
        <div
          role="status"
          aria-label={t("common.loading")}
          className="rounded-card bg-surface p-4 sm:p-6"
        >
          <div className="skeleton h-4 w-28" />
          <div className="mt-4 space-y-3">
            <div className="skeleton h-7 w-3/4" />
            <div className="skeleton h-4 w-full" />
            <div className="skeleton h-4 w-5/6" />
          </div>
          <div className="skeleton mt-6 h-64 w-full rounded-2xl" />
        </div>
      </div>
    </div>
  );
}

export default function GuidesPage() {
  const { t, i18n } = useTranslation();
  const { user, setLocale } = useAuth();
  const { guideId } = useParams();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const rootRef = useRef<HTMLDivElement>(null);
  const issueListRef = useRef<HTMLHeadingElement>(null);
  const deviceListRef = useRef<HTMLDivElement>(null);
  const issueRowRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const { captureTrigger, scheduleFocus, clearPendingTransition } = useTransitionFocus();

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

  // Warm the walkthrough viewer, DeviceFrame, and locale content on deep links
  // or when entering Step 2.
  useEffect(() => {
    const targetGuide = activeGuide ?? wizardSelectedGuide;
    if (!targetGuide) return;
    warmInteractiveGuideViewer();
    warmDeviceFrame();
    warmGuideContent(targetGuide.id, lang);
  }, [activeGuide, wizardSelectedGuide, lang]);

  // Every view starts at its top. Moving between the wizard's two steps only
  // changes the query, so it also needs its focus placed here; a new pathname
  // gets that from useRouteAccessibility.
  const wizardIssueId = wizardSelectedGuide?.id ?? null;
  const prevViewRef = useRef({ pathname, wizardIssueId });
  useEffect(() => {
    const prev = prevViewRef.current;
    if (prev.pathname === pathname && prev.wizardIssueId === wizardIssueId) return;
    prevViewRef.current = { pathname, wizardIssueId };
    scrollPaneToTop(rootRef.current);

    if (prev.pathname !== pathname) {
      clearPendingTransition();
      return;
    }
    scheduleFocus(
      wizardIssueId
        ? deviceListRef
        : [() => issueRowRefs.current[prev.wizardIssueId ?? ""], issueListRef],
      { allowFocusLost: true },
    );
  }, [pathname, wizardIssueId, scheduleFocus, clearPendingTransition]);

  // Signed-out visitors have no tab bar, only the home indicator to clear.
  const pageClass = user ? "pb-tabbar" : "pb-[calc(var(--safe-bottom)+32px)]";
  const guest = !user ? <GuestActions lang={lang} setLocale={setLocale} /> : undefined;

  // 404 Guide Not Found fallback
  if (guideId && !activeGuide) {
    return (
      <div ref={rootRef} className={pageClass}>
        <NavBar
          title={t("nav.guides")}
          back={{
            label: t("nav.guides"),
            onClick: () => {
              scrollPaneToTop(rootRef.current);
              navigate("/guides");
            },
          }}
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
    const backTarget = getGuideBackTarget(activeGuide);
    return (
      <ChunkErrorBoundary
        resetKey={activeGuide.id}
        onRetry={LazyInteractiveGuideViewer.reset}
        renderFallback={({ retry }) => (
          <div ref={rootRef} className={pageClass}>
            <NavBar
              title={activeGuide.title[lang]}
              large
              back={{
                label: t("nav.guides"),
                onClick: () => {
                  scrollPaneToTop(rootRef.current);
                  navigate(backTarget);
                },
              }}
              trailing={guest}
            />
            <div className="mx-auto w-full max-w-3xl px-5 sm:px-6 lg:px-8">
              <div
                role="alert"
                className="flex flex-col items-center rounded-card bg-surface px-6 py-10 text-center"
              >
                <span className="flex h-12 w-12 items-center justify-center rounded-full bg-warning/[0.12] text-warning">
                  <AlertIcon className="h-6 w-6" />
                </span>
                <p className="mt-3 text-body font-semibold text-label">{t("guides.loadFailed")}</p>
                <button type="button" onClick={retry} className="btn btn-sm btn-gray mt-4">
                  {t("common.retry")}
                </button>
              </div>
            </div>
          </div>
        )}
      >
        <Suspense
          fallback={
            <GuideViewerFallback
              guide={activeGuide}
              lang={lang}
              pageClass={pageClass}
              backLabel={t("nav.guides")}
              onBack={() => {
                scrollPaneToTop(rootRef.current);
                navigate(backTarget);
              }}
              guest={guest}
            />
          }
        >
          <LazyInteractiveGuideViewer
            key={activeGuide.id}
            guide={activeGuide}
            lang={lang}
            signedIn={Boolean(user)}
            pageClass={pageClass}
            guest={guest}
            guestHelp={
              !user ? (
                <GuestHelpSection />
              ) : undefined
            }
            backTarget={backTarget}
            loadGuideContent={loadGuideContent}
            parseStepParam={parseStepParam}
          />
        </Suspense>
      </ChunkErrorBoundary>
    );
  }

  // ==========================================
  // STEP 2 OF WIZARD: CHOOSE DEVICE
  // ==========================================
  if (wizardSelectedGuide) {
    const warmWizardGuide = () => {
      warmInteractiveGuideViewer();
      warmDeviceFrame();
      warmGuideContent(wizardSelectedGuide.id, lang);
    };
    return (
      <div ref={rootRef} data-no-tab-swipe="" className={`${pageClass} animate-push-in`}>
        <NavBar
          title={wizardSelectedGuide.title[lang]}
          large
          back={{
            label: t("nav.guides"),
            onClick: () => {
              captureTrigger();
              setSearchParams({});
            },
          }}
          trailing={guest}
        >
          <p className="mt-1 text-body text-label-2">{t("guides.wizardStep2Title")}</p>
        </NavBar>

        <div className="mx-auto w-full max-w-3xl px-5 sm:px-6 lg:px-8">
          <div
            ref={deviceListRef}
            role="group"
            aria-label={t("guides.wizardStep2Title")}
            tabIndex={-1}
            className="group-list group-list-icons focus:outline-none"
          >
            {wizardSelectedGuide.platforms.map((platform) => (
              <button
                key={platform.id}
                type="button"
                onMouseEnter={warmWizardGuide}
                onFocus={warmWizardGuide}
                onClick={() => {
                  warmWizardGuide();
                  scrollPaneToTop(rootRef.current);
                  navigate(`/guides/${wizardSelectedGuide.id}?device=${platform.id}`);
                }}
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
                <ChevronRight className="row-chevron h-5 w-5 shrink-0 text-label-3" />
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
          <h2 ref={issueListRef} tabIndex={-1} className="group-header focus:outline-none">
            {t("guides.wizardStep1Title")}
          </h2>
          <div className="group-list group-list-icons">
            {guidesIndex.map((guide) => {
              const warmGuide = () => {
                warmInteractiveGuideViewer();
                warmDeviceFrame();
                warmGuideContent(guide.id, lang);
              };
              const hasMultiplePlatforms = guide.platforms.length > 1;
              const firstStepCount = guide.platforms[0]?.stepCount ?? 0;
              const uniformStepCount = guide.platforms.every(
                (platform) => platform.stepCount === firstStepCount,
              );
              return (
                <button
                  key={guide.id}
                  ref={(el) => {
                    issueRowRefs.current[guide.id] = el;
                  }}
                  type="button"
                  onMouseEnter={warmGuide}
                  onFocus={warmGuide}
                  onClick={() => {
                    warmGuide();
                    if (guide.platforms.length === 1) {
                      scrollPaneToTop(rootRef.current);
                      navigate(`/guides/${guide.id}?device=${guide.platforms[0].id}`);
                    } else {
                      captureTrigger();
                      setSearchParams({ issue: guide.id });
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
                    <span className="mt-1.5 flex flex-wrap items-center gap-1.5">
                      {hasMultiplePlatforms && (
                        <span className="tag tag-gray px-2 text-caption2 tabular-nums">
                          {t("guides.devicesCount", { count: guide.platforms.length })}
                        </span>
                      )}
                      {uniformStepCount && firstStepCount > 0 && (
                        <span className="tag tag-gray px-2 text-caption2 tabular-nums">
                          {t("guides.stepsCount", { count: firstStepCount })}
                        </span>
                      )}
                    </span>
                  </span>
                  <ChevronRight className="row-chevron h-5 w-5 shrink-0 text-label-3" />
                </button>
              );
            })}
          </div>
        </section>

        {/* The assistant is the fallback for signed-in users; guests are pointed at signing in. */}
        {user ? (
          <section className="group-list group-list-icons dot-field-corner relative overflow-hidden">
            <Link to="/" className="row row-press relative z-[1] py-3">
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
              <ChevronRight className="row-chevron h-5 w-5 shrink-0 text-label-3" />
            </Link>
          </section>
        ) : (
          <GuestHelpSection />
        )}
      </div>
    </div>
  );
}

function GuestBrand() {
  return (
    <Link
      to="/login"
      className="hit-44 -ml-1.5 flex h-11 w-11 shrink-0 items-center justify-center rounded-full"
      aria-label="MorpiceHub"
    >
      <BrandMark size={32} />
    </Link>
  );
}

/**
 * Signed-out bar actions: language and a way in.
 *
 * Guide titles are long and phones are narrow, so there Sign in is an icon
 * and the language button leaves once the title moves into the bar (unless it
 * has keyboard focus). It is back as soon as the page is scrolled to the top.
 */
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
        className="bar-btn bar-btn-icon text-subhead font-semibold max-sm:group-data-[scrolled=true]/nav:[&:not(:focus-visible)]:hidden"
        aria-label={t("guides.switchLanguageAria")}
      >
        {t("guides.switchLanguageShort")}
      </button>
      <Link
        to="/login"
        aria-label={t("guides.signIn")}
        className="bar-btn bar-btn-icon bg-accent text-accent-on hover:bg-accent-hover sm:hidden"
      >
        <UserIcon className="h-5 w-5" />
      </Link>
      <Link
        to="/login"
        data-nav-wide=""
        className="bar-btn hidden whitespace-nowrap bg-accent px-4 text-subhead text-accent-on hover:bg-accent-hover sm:flex"
      >
        {t("guides.signIn")}
      </Link>
    </>
  );
}

/** Signed-out recovery: signing in with Plex opens the assistant. */
function GuestHelpSection() {
  const { t } = useTranslation();

  return (
    <section>
      <h2 className="group-header">{t("guides.stillTrouble")}</h2>
      <div className="group-list group-list-icons">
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
          <ChevronRight className="row-chevron h-5 w-5 shrink-0 text-label-3" />
        </Link>
      </div>
    </section>
  );
}
