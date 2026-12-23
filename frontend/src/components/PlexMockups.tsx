import { Suspense, type ComponentType } from "react";
import { useTranslation } from "react-i18next";

import type { GuideId, GuideLang, PlexSceneId } from "../data/guidesTypes";
import {
  ChunkErrorBoundary,
  retryableLazy,
  type RetryableLazyComponent,
} from "./ChunkErrorBoundary";
import type { SceneRendererProps } from "./plexMockups/playbackQualityScenes";

export type { PlexSceneId };

interface PlexMockupProps {
  scene: PlexSceneId;
  lang: GuideLang;
}

const SCENE_GROUP_MAP: Record<PlexSceneId, GuideId> = {
  // Guide 1: Playback Quality
  "tv-quality-1": "playback-quality",
  "tv-quality-2": "playback-quality",
  "tv-quality-3": "playback-quality",
  "appletv-quality-1": "playback-quality",
  "appletv-quality-2": "playback-quality",
  "mobile-quality-1": "playback-quality",
  "mobile-quality-2": "playback-quality",
  "web-quality-1": "playback-quality",
  "web-quality-2": "playback-quality",
  // Guide 2: Subtitles & Burn Subtitles
  "tv-subtitles-1": "subtitles",
  "tv-subtitles-2": "subtitles",
  "tv-subtitles-3": "subtitles",
  "mobile-subtitles-1": "subtitles",
  "mobile-subtitles-2": "subtitles",
  "mobile-subtitles-3": "subtitles",
  "web-subtitles-1": "subtitles",
  "web-subtitles-2": "subtitles",
  // Guide 3: Favorite / Pin Libraries
  "tv-pin-1": "pin-libraries",
  "tv-pin-2": "pin-libraries",
  "tv-pin-3": "pin-libraries",
  "mobile-pin-1": "pin-libraries",
  "mobile-pin-2": "pin-libraries",
  "web-pin-1": "pin-libraries",
  // Guide 4: Getting Started
  "invite-1": "getting-started",
  "invite-2": "getting-started",
  "invite-3": "getting-started",
  // Guide 5: Request Content
  "watchlist-1": "request-content",
  "watchlist-2": "request-content",
  "assistant-request-1": "request-content",
};

const SCENE_LOADERS: Record<GuideId, () => Promise<{ default: ComponentType<SceneRendererProps> }>> = {
  "playback-quality": () => import("./plexMockups/playbackQualityScenes"),
  subtitles: () => import("./plexMockups/subtitlesScenes"),
  "pin-libraries": () => import("./plexMockups/pinLibrariesScenes"),
  "getting-started": () => import("./plexMockups/gettingStartedScenes"),
  "request-content": () => import("./plexMockups/requestContentScenes"),
};

const LAZY_SCENE_GROUPS: Record<
  GuideId,
  RetryableLazyComponent<ComponentType<SceneRendererProps>>
> = {
  "playback-quality": retryableLazy(SCENE_LOADERS["playback-quality"]),
  subtitles: retryableLazy(SCENE_LOADERS.subtitles),
  "pin-libraries": retryableLazy(SCENE_LOADERS["pin-libraries"]),
  "getting-started": retryableLazy(SCENE_LOADERS["getting-started"]),
  "request-content": retryableLazy(SCENE_LOADERS["request-content"]),
};

export function getSceneGroup(scene: PlexSceneId): GuideId {
  return SCENE_GROUP_MAP[scene];
}

export function MockupFallback() {
  const { t } = useTranslation();

  return (
    <div
      role="status"
      aria-label={t("guides.loadingPreview")}
      className="flex min-h-[225px] sm:min-h-[268px] w-full flex-col justify-between bg-[#181A1C] p-4"
    >
      <div className="flex items-center justify-between gap-3">
        <div className="h-3.5 w-20 rounded bg-white/[0.08] animate-pulse" />
        <div className="h-3.5 w-14 rounded bg-white/[0.06] animate-pulse" />
      </div>
      <div className="my-auto space-y-2.5 py-4">
        <div className="h-4 w-2/3 rounded bg-white/[0.08] animate-pulse" />
        <div className="h-3 w-1/2 rounded bg-white/[0.06] animate-pulse" />
        <div className="h-10 w-full rounded-lg bg-white/[0.05] animate-pulse" />
      </div>
      <div className="flex items-center gap-2">
        <div className="h-2.5 w-16 rounded bg-[#E5A00D]/25 animate-pulse" />
        <div className="h-2.5 w-12 rounded bg-white/[0.06] animate-pulse" />
      </div>
    </div>
  );
}

export function PlexMockup({ scene, lang }: PlexMockupProps) {
  const { t } = useTranslation();
  const group = SCENE_GROUP_MAP[scene];
  const SceneGroup = LAZY_SCENE_GROUPS[group];

  return (
    <ChunkErrorBoundary
      resetKey={group}
      onRetry={SceneGroup.reset}
      message={t("guides.mockupLoadFailed")}
    >
      <Suspense fallback={<MockupFallback />}>
        <SceneGroup scene={scene} lang={lang} />
      </Suspense>
    </ChunkErrorBoundary>
  );
}
