export type GuideLang = "el" | "en";

export type GuideId =
  | "playback-quality"
  | "subtitles"
  | "pin-libraries"
  | "getting-started"
  | "request-content";

export type GuideCategory = "playback" | "subtitles" | "setup" | "requests";

export type GuidePlatformId = "tv" | "apple-tv" | "mobile" | "web";

export type DeviceType = "tv" | "mobile" | "web";

export type SchematicType =
  | "tv-quality"
  | "tv-subtitles"
  | "tv-pin"
  | "mobile-quality"
  | "mobile-subtitles"
  | "mobile-pin"
  | "web-quality"
  | "web-subtitles"
  | "web-pin"
  | "watchlist"
  | "account-invite";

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

export interface BilingualText {
  el: string;
  en: string;
}

export interface GuidePlatformIndex {
  id: GuidePlatformId;
  name: BilingualText;
  shortName?: BilingualText;
  icon: GuidePlatformId;
  deviceType: DeviceType;
  remoteTip?: BilingualText;
  schematicType: SchematicType;
  screenshotFilename: string;
  stepCount: number;
}

export interface GuideIndexItem {
  id: GuideId;
  icon: string;
  category: GuideCategory;
  badge: BilingualText;
  title: BilingualText;
  subtitle: BilingualText;
  platforms: GuidePlatformIndex[];
}

export interface LocalizedGuideStep {
  stepNumber: number;
  scene: PlexSceneId;
  action: string;
  details: string[];
  highlightLabel?: string;
}

export interface LocalizedGuidePlatformContent {
  id: GuidePlatformId;
  steps: LocalizedGuideStep[];
  proTip?: string;
  watchOut?: string;
}

export interface LocalizedGuideContent {
  id: GuideId;
  lang: GuideLang;
  summary: string;
  whyItHappens: string;
  platforms: LocalizedGuidePlatformContent[];
}

export interface GuideStep {
  stepNumber: number;
  scene: PlexSceneId;
  action: BilingualText;
  details: { el: string[]; en: string[] };
  highlightLabel?: BilingualText;
}

export interface GuidePlatform {
  id: GuidePlatformId;
  name: BilingualText;
  icon: GuidePlatformId;
  deviceType: DeviceType;
  remoteTip?: BilingualText;
  schematicType: SchematicType;
  screenshotFilename: string;
  steps: GuideStep[];
  proTip?: BilingualText;
  watchOut?: BilingualText;
}

export interface InteractiveGuide {
  id: GuideId;
  icon: string;
  category: GuideCategory;
  badge: BilingualText;
  title: BilingualText;
  subtitle: BilingualText;
  summary: BilingualText;
  whyItHappens: BilingualText;
  platforms: GuidePlatform[];
}
