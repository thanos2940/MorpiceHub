import {
  Component,
  Suspense,
  lazy,
  useEffect,
  useMemo,
  useRef,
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
  ChevronRight,
  DiscordIcon,
  GuideIcon,
  MonitorIcon,
  PhoneIcon,
  TvIcon,
} from "../components/Icons";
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

// InteractiveGuideViewer and DeviceFrame are only rendered inside an active
// guide walkthrough. Defer them off the Step 1 / Step 2 wizard initial chunk
// (which also keeps ui-shared off /guides) and warm them when the user hovers,
// focuses, or picks an issue.
const createLazyGuideViewer = () => lazy(() => import("./guides/InteractiveGuideViewer"));
let LazyInteractiveGuideViewer = createLazyGuideViewer();
const resetLazyGuideViewer = () => {
  LazyInteractiveGuideViewer = createLazyGuideViewer();
};
const warmInteractiveGuideViewer = () => {
  void import("./guides/InteractiveGuideViewer").catch(() => {
    /* Chunk load failures are surfaced by GuideViewerErrorBoundary with a retry control. */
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
  from?.closest(".overflow-y-auto")?.scrollTo({ top: 0 });
}

interface GuideViewerErrorBoundaryProps {
  resetKey: string;
  title: string;
  backLabel: string;
  onBack: () => void;
  guest?: ReactNode;
  pageClass: string;
  errorTitle: string;
  retryLabel: string;
  onRetryChunk: () => void;
  children: ReactNode;
}

interface GuideViewerErrorBoundaryState {
  hasError: boolean;
  retryKey: number;
}

class GuideViewerErrorBoundary extends Component<
  GuideViewerErrorBoundaryProps,
  GuideViewerErrorBoundaryState
> {
  state: GuideViewerErrorBoundaryState = { hasError: false, retryKey: 0 };
  private unsubscribeTransport: (() => void) | null = null;

  static getDerivedStateFromError(): Partial<GuideViewerErrorBoundaryState> {
    return { hasError: true };
  }

  componentDidMount() {
    this.unsubscribeTransport = subscribeApiTransport((event) => {
      if (event.type === "reconnect" && this.state.hasError) {
        this.handleRetry();
      }
    });
  }

  componentWillUnmount() {
    this.unsubscribeTransport?.();
    this.unsubscribeTransport = null;
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("Guide viewer chunk error caught by GuideViewerErrorBoundary:", error, info);
  }

  componentDidUpdate(prevProps: GuideViewerErrorBoundaryProps) {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ hasError: false });
    }
  }

  private handleRetry = () => {
    this.props.onRetryChunk();
    this.setState((s) => ({ hasError: false, retryKey: s.retryKey + 1 }));
  };

  render() {
    if (this.state.hasError) {
      return (
        <div className={this.props.pageClass}>
          <NavBar
            title={this.props.title}
            large
            back={{ label: this.props.backLabel, onClick: this.props.onBack }}
            trailing={this.props.guest}
          />
          <div className="mx-auto w-full max-w-3xl px-5 sm:px-6 lg:px-8">
            <div
              role="alert"
              className="flex flex-col items-center rounded-card bg-surface px-6 py-10 text-center"
            >
              <span className="flex h-12 w-12 items-center justify-center rounded-full bg-warning/[0.12] text-warning">
                <AlertIcon className="h-6 w-6" />
              </span>
              <p className="mt-3 text-body font-semibold text-label">{this.props.errorTitle}</p>
              <button
                type="button"
                onClick={this.handleRetry}
                className="btn btn-sm btn-gray mt-4"
              >
                {this.props.retryLabel}
              </button>
            </div>
          </div>
        </div>
      );
    }

    return (
      <div key={`${this.props.resetKey}-${this.state.retryKey}`}>
        {this.props.children}
      </div>
    );
  }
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

  // Warm the walkthrough viewer, DeviceFrame, and locale content on deep links
  // or when entering Step 2.
  useEffect(() => {
    const targetGuide = activeGuide ?? wizardSelectedGuide;
    if (!targetGuide) return;
    warmInteractiveGuideViewer();
    warmDeviceFrame();
    warmGuideContent(targetGuide.id, lang);
  }, [activeGuide, wizardSelectedGuide, lang]);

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
    const backTarget = getGuideBackTarget(activeGuide);
    const ActiveViewer = LazyInteractiveGuideViewer;
    return (
      <GuideViewerErrorBoundary
        resetKey={activeGuide.id}
        title={activeGuide.title[lang]}
        backLabel={t("nav.guides")}
        onBack={() => navigate(backTarget)}
        guest={guest}
        pageClass={pageClass}
        errorTitle={t("guides.loadFailed")}
        retryLabel={t("common.retry")}
        onRetryChunk={resetLazyGuideViewer}
      >
        <Suspense
          fallback={
            <GuideViewerFallback
              guide={activeGuide}
              lang={lang}
              pageClass={pageClass}
              backLabel={t("nav.guides")}
              onBack={() => navigate(backTarget)}
              guest={guest}
            />
          }
        >
          <ActiveViewer
            key={activeGuide.id}
            guide={activeGuide}
            lang={lang}
            signedIn={Boolean(user)}
            pageClass={pageClass}
            guest={guest}
            guestHelp={
              !user ? (
                <GuestHelpSection owner={owner} discordInviteUrl={discordInviteUrl} />
              ) : undefined
            }
            backTarget={backTarget}
            loadGuideContent={loadGuideContent}
            parseStepParam={parseStepParam}
          />
        </Suspense>
      </GuideViewerErrorBoundary>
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
                onMouseEnter={warmWizardGuide}
                onFocus={warmWizardGuide}
                onClick={() => {
                  warmWizardGuide();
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
            {guidesIndex.map((guide) => {
              const warmGuide = () => {
                warmInteractiveGuideViewer();
                warmDeviceFrame();
                warmGuideContent(guide.id, lang);
              };
              return (
                <button
                  key={guide.id}
                  type="button"
                  onMouseEnter={warmGuide}
                  onFocus={warmGuide}
                  onClick={() => {
                    warmGuide();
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
              );
            })}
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
