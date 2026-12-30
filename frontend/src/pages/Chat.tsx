import {
  Suspense,
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
} from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import type { Location, NavigateFunction, NavigationType } from "react-router-dom";

import { ChatActionButton, ChatBusyContext } from "../components/ChatBusyContext";
import { ChatLink } from "../components/ChatNavigationContext";
import {
  OwnerReplyNoticeCard,
  PlaybackCheckupNoticeCard,
} from "../components/ChatNoticeCards";
import { useLiveAnnouncer } from "../components/LiveAnnouncer";
import {
  isIdleDownloadSpeedFallback,
  isImportingDownloadItem,
  isStrugglingSession,
  MobileChatNoticeSlot,
} from "../components/MobileChatNoticeSlot";
import { ScrollFadeStrip } from "../components/ScrollFadeStrip";
import { triggerInPlaceSignIn } from "../utils/inPlaceSignIn";
import { useToast } from "../components/ToastProvider";
import { SnapshotFreshnessNotice } from "../components/SnapshotFreshnessNotice";

import {
  api,
  ApiError,
  isAbortError,
  peekApiCache,
  RequestTimeoutError,
  resolveApiErrorCodeMessage,
  streamChat,
  subscribeApiTransport,
  type ChatEvent,
  type ChatOption,
  type ChatWidget,
  type ConfirmationKind,
  type ConfirmationPayload,
  type ConversationDetailResponse,
  type ConversationMessage,
  type DownloadItem,
  type DownloadTelemetry,
  type PersistedConfirmation,
  type PlaybackCheckupIssue,
  type PlaybackSession,
  type ServerLoad,
  type StreamChatOptions,
  type UserEscalation,
} from "../api";
import { readOfflineApiSnapshot } from "../utils/offlineStore";
import { useAppConfig } from "../appConfig";
import { useAuth } from "../auth";
import { useTransitionFocus } from "../hooks/useTransitionFocus";
import { useUndoableDelete } from "../hooks/useUndoableDelete";
import {
  applyScrollEvent,
  createChatScrollFollowState,
  evaluateResizePin,
  jumpToLatestState,
  openConversationScrollState,
  pinToBottomState,
  requestFollowState,
  resetThreadScrollState,
  RESIZE_CLAMP_BOTTOM_PX,
  resolvePrependScrollTop,
  resolveTabReturnScroll,
  smoothScrollToBottomState,
  syncPrependScrollState,
  syncTabReturnScrollState,
  type ChatScrollFollowState,
  type PrependScrollAnchor,
} from "../utils/chatScrollFollow";
import { getScrollBehavior, scrollElementTo } from "../utils/scroll";
import { UNDO_DELETE_DURATION_MS } from "../utils/undo";
import {
  AlertIcon,
  ArrowDownIcon,
  ArrowUpIcon,
  CheckIcon,
  ChevronDown,
  ComposeIcon,
  FilmIcon,
  HistoryIcon,
  PlayIcon,
  PulseDots,
  SendIcon,
  Spinner,
  StopIcon,
  SubtitlesIcon,
  TrashIcon,
  WrenchIcon,
  XIcon,
} from "../components/Icons";
// The Markdown renderer (with its in-repo GFM lexer) is kept in an async chunk because the
// landing screen — the most-visited view in the app — renders no markdown at
// all. Deferred so the first paint doesn't pay for it, and warmed on send so
// it has almost always arrived by the time the first token does.
// ChatWidgets and the confirmation cards only render once a reply arrives;
// like Markdown they are split off the landing screen and warmed on send.
//
// Every chunk goes through `retryableLazy` so a failed download can be retried
// in place by its `ChunkErrorBoundary`, without losing the thread or the draft.
const Markdown = retryableLazy(() => import("../components/Markdown"));
const ChatWidgets = retryableLazy(() =>
  import("../components/ChatWidgets").then((m) => ({ default: m.ChatWidgets })),
);
const ConfirmationCard = retryableLazy(() => import("../components/ChatConfirmationCards"));
const InlineErrorBanner = retryableLazy(() =>
  import("../components/InlineErrorBanner").then((m) => ({ default: m.InlineErrorBanner })),
);
const ChatHistoryContent = retryableLazy(() =>
  import("../components/ChatHistorySheet").then((m) => ({ default: m.ChatHistoryContent })),
);
const PWAInstallBanner = retryableLazy(() =>
  import("../components/PWAInstallPrompt").then((m) => ({ default: m.PWAInstallBanner })),
);
// Warming is speculative: a failure here is retried when the chunk is needed.
const warmMarkdown = () => void import("../components/Markdown").catch(() => undefined);
const warmChatWidgets = () => void import("../components/ChatWidgets").catch(() => undefined);
const warmAdminChatWidgets = () =>
  void import("../components/AdminChatWidgets").catch(() => undefined);
const warmConfirmationCards = () =>
  void import("../components/ChatConfirmationCards").catch(() => undefined);
const warmChatHistorySheet = () =>
  void import("../components/ChatHistorySheet").catch(() => undefined);

function warmOverlayChunksForMessages(items: ReadonlyArray<{ widgets?: ChatWidget[]; confirmations?: Confirmation[] }>) {
  let hasWidgets = false;
  let hasAdminWidgets = false;
  let hasConfirmations = false;
  for (const item of items) {
    if (item.widgets && item.widgets.length > 0) {
      hasWidgets = true;
      if (!hasAdminWidgets && item.widgets.some((w) => w.kind.startsWith("admin_"))) {
        hasAdminWidgets = true;
      }
    }
    if (item.confirmations && item.confirmations.length > 0) {
      hasConfirmations = true;
    }
    if (hasWidgets && hasAdminWidgets && hasConfirmations) break;
  }
  if (hasWidgets) warmChatWidgets();
  if (hasAdminWidgets) warmAdminChatWidgets();
  if (hasConfirmations) warmConfirmationCards();
}
import {
  ChunkErrorBoundary,
  retryableLazy,
} from "../components/ChunkErrorBoundary";
import type { Confirmation } from "../components/ChatConfirmationCards";
import type { ChatHistoryItem } from "../components/ChatHistorySheet";
import { ChatThreadSkeleton } from "../components/ChatThreadSkeleton";
import { Drawer, type DrawerHandle } from "../components/Drawer";
import { RowsSkeleton } from "../components/RowsSkeleton";
import type { ReportIssueResult } from "../components/ReportIssueSheet";
import {
  ChatStage,
  ComposerAuraShell,
  AssistantSparkle,
  ThinkingPill,
  type ChatComposerState,
} from "../components/ChatEffects";
import { BarButton, NavBar } from "../components/NavBar";
import { useAdminAttentionCounts, useReportIssue } from "../components/Layout";
import { SidebarSlot } from "../components/SidebarSlot";
import { useChatRequestLifecycle } from "../hooks/useChatRequestLifecycle";
import { useChatStagePhase } from "../hooks/useChatStagePhase";
import { useSmoothReveal } from "../hooks/useSmoothReveal";
import { usePresence } from "../hooks/usePresence";
import { usePolling } from "../hooks/usePolling";
import { useSnapshotSavedAt } from "../hooks/useSnapshotSavedAt";
import { useTabReselect } from "../hooks/useTabReselect";
import { useTabSwipeLeading, type TabSwipeLeadingHandler } from "../hooks/tabSwipeShared";
import { dismissPWAInstallBanner, evaluatePWAInstallBanner } from "../utils/pwaInstall";
import {
  classifyOptionIntent,
  resolveEscalationPrompt,
  type ResolvedChipIntent,
} from "../utils/chatOptions";
import {
  classifyChatActionError,
  formatCooldownDuration,
  isCooldownErrorCode,
  parseCooldownSeconds,
  resolveConfirmationApiErrorMessage,
} from "../utils/chatErrors";
import { stripStreamingOptionSuffix } from "../utils/chatOptions";
import {
  appendUniqueWidget,
  buildResolvedApprovalIdsSet,
  buildResolvedEscalationsMap,
  type ResolvedEscalationState,
} from "../utils/chatEscalations";
import {
  collectReconcilingConfirmations,
  getReconcilingConfirmationUpdate,
  hasActiveConfirmation,
  hydratePersistedConfirmationState,
  isConfirmationContextStale,
  isUncertainConfirmationError,
  reconcileConfirmationMessages,
  type HydrateConfirmationNotices,
} from "../utils/chatConfirmation";

export function resolveConfirmationErrorText(
  result: {
    error_code?: string;
    error_params?: Record<string, string | number>;
    message?: string;
    maintenance?: boolean;
    circuit_breaker_open?: boolean;
    retry_after?: number;
  },
  t: TFunction,
): string {
  const trimmedMessage = result.message?.trim() ?? "";
  if (result.maintenance || result.circuit_breaker_open) {
    if (trimmedMessage) {
      return trimmedMessage;
    }
    if (
      result.maintenance &&
      !(
        typeof result.retry_after === "number" &&
        Number.isFinite(result.retry_after) &&
        result.retry_after > 0
      )
    ) {
      return t("admin.errors.service_in_maintenance", { defaultValue: t("common.error") });
    }
    return resolveApiErrorCodeMessage(
      "service_temporarily_unavailable",
      result.retry_after,
      t,
      "admin.errors",
      t("common.error"),
    );
  }
  if (result.error_code) {
    if (
      result.error_code === "service_temporarily_unavailable" &&
      typeof result.retry_after === "number" &&
      Number.isFinite(result.retry_after) &&
      result.retry_after > 0
    ) {
      return resolveApiErrorCodeMessage(
        result.error_code,
        result.retry_after,
        t,
        "admin.errors",
        t("common.error"),
      );
    }
    return t(`admin.errors.${result.error_code}`, {
      ...(result.error_params ?? {}),
      defaultValue: t("common.error"),
    });
  }
  if (trimmedMessage) {
    return trimmedMessage;
  }
  if (
    typeof result.retry_after === "number" &&
    Number.isFinite(result.retry_after) &&
    result.retry_after > 0
  ) {
    return resolveApiErrorCodeMessage(
      "service_temporarily_unavailable",
      result.retry_after,
      t,
      "admin.errors",
      t("common.error"),
    );
  }
  return t("common.error");
}

interface PendingImage {
  base64: string;
  mimeType: "image/jpeg" | "image/png" | "image/webp";
  previewUrl: string;
  name: string;
  width?: number;
  height?: number;
}

interface RetryPayload {
  text: string;
  stream?: PlaybackSession | null;
  options?: StreamChatOptions;
  imagePreviewUrl?: string;
  imageWidth?: number;
  imageHeight?: number;
}

export type ThreadLoadErrorKind = "not_found" | "load_failed";

export interface ThreadLoadError {
  conversationId: number;
  kind: ThreadLoadErrorKind;
}

export function classifyThreadLoadError(err: unknown): ThreadLoadErrorKind {
  if (err instanceof ApiError && (err.status === 404 || err.status === 410)) {
    return "not_found";
  }
  return "load_failed";
}

interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  tools: { id: string; name: string; status: "running" | "done" }[];
  widgets?: ChatWidget[];
  options?: ChatOption[];
  confirmations?: Confirmation[];
  isThinking?: boolean;
  stopped?: boolean;
  revealGeneration?: number;
  error?: string;
  errorText?: string;
  attachedStream?: PlaybackSession;
  imagePreviewUrl?: string;
  imageWidth?: number;
  imageHeight?: number;
  retryPayload?: RetryPayload;
}

function isStreamConnectivityError(err: unknown): boolean {
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    return true;
  }
  if (err instanceof TypeError) {
    return true;
  }
  if (
    typeof DOMException !== "undefined" &&
    err instanceof DOMException &&
    (err.name === "NetworkError" || err.name === "TimeoutError")
  ) {
    return true;
  }
  if (err instanceof Error) {
    return /network|fetch|offline|connection|timeout|stream|socket|reset|closed|eof|load failed/i.test(
      err.message,
    );
  }
  return false;
}

let messageCounter = 0;
const nextId = () => `m${++messageCounter}`;
let toolCounter = 0;
const nextToolId = () => `t${++toolCounter}`;

const ALLOWED_IMAGE_MIMES = new Set(["image/jpeg", "image/png", "image/webp"]);
const MAX_IMAGE_DIM = 1280;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const KEEP_ORIGINAL_BYTES = 900 * 1024;

function dataUrlToBase64(dataUrl: string): { base64: string; byteLength: number } {
  const commaIdx = dataUrl.indexOf(",");
  const base64 = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : dataUrl;
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  const byteLength = Math.floor((base64.length * 3) / 4) - padding;
  return { base64, byteLength };
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error("read_failed"));
    reader.readAsDataURL(file);
  });
}

function loadImageElement(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("decode_failed"));
    img.src = src;
  });
}

export async function compressImageFile(file: File): Promise<PendingImage> {
  if (!ALLOWED_IMAGE_MIMES.has(file.type)) {
    throw new Error("unsupported_type");
  }

  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await loadImageElement(objectUrl);
    const width = img.naturalWidth || img.width || 1;
    const height = img.naturalHeight || img.height || 1;
    const scale = Math.min(1, MAX_IMAGE_DIM / Math.max(width, height));

    if (file.type !== "image/jpeg" && scale === 1 && file.size <= KEEP_ORIGINAL_BYTES) {
      const dataUrl = await readFileAsDataUrl(file);
      const { base64, byteLength } = dataUrlToBase64(dataUrl);
      if (byteLength > 0 && byteLength < MAX_IMAGE_BYTES) {
        return {
          base64,
          mimeType: file.type as "image/png" | "image/webp",
          previewUrl: dataUrl,
          name: file.name || "screenshot",
          width,
          height,
        };
      }
    }

    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("canvas_unavailable");
    ctx.fillStyle =
      getComputedStyle(document.documentElement).getPropertyValue("--color-canvas").trim() ||
      "rgb(20, 18, 17)";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

    let dataUrl = canvas.toDataURL("image/jpeg", 0.82);
    let parsed = dataUrlToBase64(dataUrl);
    if (parsed.byteLength >= MAX_IMAGE_BYTES) {
      dataUrl = canvas.toDataURL("image/jpeg", 0.65);
      parsed = dataUrlToBase64(dataUrl);
    }
    if (parsed.byteLength <= 0 || parsed.byteLength >= MAX_IMAGE_BYTES) {
      throw new Error("too_large");
    }

    return {
      base64: parsed.base64,
      mimeType: "image/jpeg",
      previewUrl: dataUrl,
      name: file.name || "screenshot.jpg",
      width: canvas.width,
      height: canvas.height,
    };
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

function toConfirmation(
  raw: {
    token: string;
    kind: ConfirmationKind;
    payload: ConfirmationPayload;
    outcome?: string | null;
  },
  state: Confirmation["state"],
): Confirmation {
  const payload = raw.payload ?? {};
  return {
    token: raw.token,
    kind: raw.kind,
    candidates: payload.candidates,
    download: payload.download,
    subtitle: payload.subtitle,
    timing: payload.timing,
    remove: payload.remove,
    rescue: payload.rescue,
    quotaWarning: payload.quota_warning ?? null,
    summary: payload.summary,
    sessionCount: payload.session_count,
    activeStream: payload.active_stream,
    approval: payload.approval,
    remediation: payload.remediation,
    escalation: payload.escalation,
    invite: payload.invite,
    revert: payload.revert,
    state,
    outcome: raw.outcome ?? undefined,
  };
}

function mapHistoryMessage(
  m: ConversationMessage,
  notices?: HydrateConfirmationNotices,
): ChatMessage {
  return {
    id: m.id != null ? `msg-${m.id}` : nextId(),
    role: m.role === "user" ? "user" : "assistant",
    content: m.content,
    // The backend sends the tool trace back; dropping it meant a
    // reloaded conversation silently lost the "checked your stream"
    // chips that explain how the answer was reached.
    tools: (m.tools ?? []).map((tool, idx) => ({
      id: `hist-${idx}-${tool.name}`,
      name: tool.name,
      status: "done" as const,
    })),
    widgets: m.widgets ?? [],
    options: m.options ?? [],
    confirmations: (m.confirmations ?? []).map((c: PersistedConfirmation) => {
      const hydrated = hydratePersistedConfirmationState(c, notices);
      return {
        ...toConfirmation(c, hydrated.state),
        outcome: hydrated.outcome,
        reconcileExhausted: hydrated.reconcileExhausted,
      };
    }),
  };
}

const ImageAttachIcon = ({ className = "h-5 w-5" }: { className?: string }) => (
  <svg
    className={className}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.75"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <rect x="3" y="3" width="18" height="18" rx="3" />
    <circle cx="8.5" cy="8.5" r="1.5" />
    <path d="m21 15-5-5L5 21" />
  </svg>
);

const CopyIcon = ({ className = "h-4 w-4" }: { className?: string }) => (
  <svg
    className={className}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.75"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <rect x="9" y="9" width="13" height="13" rx="2" />
    <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
  </svg>
);

const RefreshIcon = ({ className = "h-4 w-4" }: { className?: string }) => (
  <svg
    className={className}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.75"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d="M21 12a9 9 0 1 1-3-6.7L21 8" />
    <path d="M21 3v5h-5" />
  </svg>
);

const CHECKUP_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function checkupStorageKey(issue: PlaybackCheckupIssue): string {
  return `morpicehub:checkup-dismiss:${issue.kind}:${issue.device}`;
}

function isCheckupDismissed(issue: PlaybackCheckupIssue): boolean {
  try {
    const raw = window.localStorage.getItem(checkupStorageKey(issue));
    if (!raw) return false;
    const ts = Number(raw);
    if (Number.isFinite(ts) && Date.now() - ts < CHECKUP_TTL_MS) return true;
    window.localStorage.removeItem(checkupStorageKey(issue));
  } catch {
    /* ignore storage errors */
  }
  return false;
}

function dismissCheckupStorage(issue: PlaybackCheckupIssue): void {
  try {
    window.localStorage.setItem(checkupStorageKey(issue), String(Date.now()));
  } catch {
    /* ignore storage errors */
  }
}

function replyStorageKey(esc: UserEscalation): string {
  return `morpicehub:reply-dismiss:${esc.id}:${esc.replied_at ?? ""}`;
}

function isReplyDismissed(esc: UserEscalation): boolean {
  try {
    return window.localStorage.getItem(replyStorageKey(esc)) === "1";
  } catch {
    return false;
  }
}

function dismissReplyStorage(esc: UserEscalation): void {
  try {
    window.localStorage.setItem(replyStorageKey(esc), "1");
  } catch {
    /* ignore storage errors */
  }
}

type MediaHelpers = Pick<
  typeof import("../utils/media"),
  "getCleanMediaTitle" | "humanTimeLeft" | "parseOptions" | "resolveDownloadPresentation"
>;
let cachedMediaHelpers: MediaHelpers | null = null;
let mediaHelpersPromise: Promise<MediaHelpers> | null = null;
function loadMediaHelpers(): Promise<MediaHelpers> {
  if (cachedMediaHelpers) return Promise.resolve(cachedMediaHelpers);
  if (!mediaHelpersPromise) {
    mediaHelpersPromise = import("../utils/media")
      .then((mod) => {
        cachedMediaHelpers = mod;
        return mod;
      })
      .catch((err) => {
        mediaHelpersPromise = null;
        throw err;
      });
  }
  return mediaHelpersPromise;
}

type StatusMapperHelpers = Pick<
  typeof import("../utils/statusMappers"),
  "localizeStreamTitle"
>;
let cachedStatusMappers: StatusMapperHelpers | null = null;
let statusMappersPromise: Promise<StatusMapperHelpers> | null = null;
function loadStatusMappers(): Promise<StatusMapperHelpers> {
  if (cachedStatusMappers) return Promise.resolve(cachedStatusMappers);
  if (!statusMappersPromise) {
    statusMappersPromise = import("../utils/statusMappers")
      .then((mod) => {
        cachedStatusMappers = mod;
        return mod;
      })
      .catch((err) => {
        statusMappersPromise = null;
        throw err;
      });
  }
  return statusMappersPromise;
}

export interface ChatComposerHandle {
  focus: () => void;
  clear: () => void;
  setDraft: (text: string) => void;
}

const COMPOSER_MIN_HEIGHT = 44;
const COMPOSER_MAX_HEIGHT = 160;
const COMPOSER_OVERFLOW_THRESHOLD = 162;

export interface AutosizeResult {
  scrollHeight: number;
  height: number;
}

export function autosizeTextarea(
  el: HTMLTextAreaElement | null,
  mayShrink = false,
  previousHeight: number | null = null,
): AutosizeResult | null {
  if (!el) return null;
  const isExpanded =
    previousHeight !== null
      ? previousHeight > COMPOSER_MIN_HEIGHT
      : el.style.height !== "" &&
        el.style.height !== "auto" &&
        Number.parseFloat(el.style.height) > COMPOSER_MIN_HEIGHT;

  let didResetAuto = false;
  if (mayShrink && isExpanded) {
    el.style.height = "auto";
    didResetAuto = true;
  }

  const scrollHeight = el.scrollHeight;
  const nextHeight = Math.min(scrollHeight, COMPOSER_MAX_HEIGHT);
  const nextHeightPx = `${nextHeight}px`;

  if (
    didResetAuto ||
    (previousHeight !== nextHeight &&
      el.style.height !== nextHeightPx &&
      (previousHeight !== null || nextHeight > COMPOSER_MIN_HEIGHT))
  ) {
    el.style.height = nextHeightPx;
  }

  return { scrollHeight, height: nextHeight };
}

export function pinScrollToBottom(
  el: Pick<HTMLElement, "scrollHeight" | "clientHeight" | "scrollTop">,
): number {
  const targetScrollTop = Math.max(0, el.scrollHeight - el.clientHeight);
  el.scrollTop = targetScrollTop;
  return targetScrollTop;
}

const STREAM_FLUSH_INTERVAL_MS = 64;

export type ParsedChatParam =
  | { kind: "none" }
  | { kind: "new" }
  | { kind: "id"; id: number }
  | { kind: "invalid"; raw: string };

export function parseChatSearchParam(search: string): ParsedChatParam {
  const params = new URLSearchParams(search);
  if (!params.has("chat")) return { kind: "none" };
  const raw = params.get("chat") ?? "";
  if (raw === "new") return { kind: "new" };
  if (/^[1-9]\d*$/.test(raw)) {
    const id = Number(raw);
    if (Number.isSafeInteger(id) && id > 0) {
      return { kind: "id", id };
    }
  }
  return { kind: "invalid", raw };
}

export function buildChatSearch(currentSearch: string, target: number | "new" | null): string {
  const params = new URLSearchParams(currentSearch);
  if (target === null) {
    params.delete("chat");
  } else {
    params.set("chat", String(target));
  }
  const serialized = params.toString();
  return serialized ? `?${serialized}` : "";
}

export function getHistoryStateIdx(historyState?: unknown): number {
  const state =
    historyState !== undefined
      ? historyState
      : typeof window !== "undefined"
        ? window.history?.state
        : null;
  if (state && typeof state === "object" && "idx" in state) {
    const idx = (state as { idx?: unknown }).idx;
    if (typeof idx === "number" && Number.isFinite(idx)) {
      return idx;
    }
  }
  return 0;
}

export function canSafelyPopChatEntry(
  pushedInSession: boolean,
  historyState?: unknown,
): boolean {
  return pushedInSession && getHistoryStateIdx(historyState) > 0;
}

export function hasContextualChatNavState(state: unknown): boolean {
  if (!state || typeof state !== "object") return false;
  const candidate = state as {
    prompt?: unknown;
    subtitleContext?: unknown;
    attachedStream?: unknown;
  };
  return Boolean(
    candidate.prompt ||
      candidate.subtitleContext ||
      candidate.attachedStream,
  );
}

export interface ReconcileAttachedStreamResult {
  nextAttachedStream: PlaybackSession | null;
  nextUserDetached: boolean;
}

export function reconcileAttachedStream(
  prev: PlaybackSession | null,
  sessions: PlaybackSession[],
  options: {
    userDetached: boolean;
    isExternalHandoff: boolean;
  },
): ReconcileAttachedStreamResult {
  if (options.isExternalHandoff && prev) {
    const match = sessions.find((s) => s.session_key === prev.session_key);
    return {
      nextAttachedStream: match ?? prev,
      nextUserDetached: options.userDetached,
    };
  }

  if (sessions.length === 0) {
    return {
      nextAttachedStream: null,
      nextUserDetached: false,
    };
  }

  const firstSession = sessions[0];
  if (prev) {
    const match = sessions.find((s) => s.session_key === prev.session_key);
    if (match) {
      return {
        nextAttachedStream: match,
        nextUserDetached: options.userDetached,
      };
    }
  }

  return {
    nextAttachedStream: options.userDetached ? null : firstSession,
    nextUserDetached: options.userDetached,
  };
}

export function resolveQuickAskStream(
  wantsStream: boolean,
  activeSession: PlaybackSession | null,
): PlaybackSession | null | undefined {
  return wantsStream ? (activeSession ?? undefined) : null;
}

export function resolveStatusCardAskStream(
  stream?: PlaybackSession | null,
): PlaybackSession | null {
  return stream ?? null;
}

function isUnauthorizedError(error: unknown): boolean {
  return error instanceof ApiError && error.status === 401;
}

export function useChatTelemetry({
  active,
  sessionExpired,
  setAttachedStream,
  userDetachedRef,
  externalStreamHandoffRef,
}: {
  active: boolean;
  sessionExpired: boolean;
  setAttachedStream: React.Dispatch<React.SetStateAction<PlaybackSession | null>>;
  userDetachedRef: React.MutableRefObject<boolean>;
  externalStreamHandoffRef: React.MutableRefObject<boolean>;
}) {
  const [initialTelemetry] = useState(() => {
    const isColdOffline = typeof navigator !== "undefined" && navigator.onLine === false;
    if (!isColdOffline) return { status: null, downloads: null };
    return {
      status: readOfflineApiSnapshot<ServerLoad>("/status/me"),
      downloads: readOfflineApiSnapshot<DownloadTelemetry>("/status/downloads"),
    };
  });
  const [statusSavedAt, noteStatusSnapshot] = useSnapshotSavedAt(
    () => initialTelemetry.status?.savedAt ?? null,
  );
  const [downloadsSavedAt, noteDownloadsSnapshot] = useSnapshotSavedAt(
    () => initialTelemetry.downloads?.savedAt ?? null,
  );
  // The card mixes both sources, so it is only as fresh as the older one.
  const snapshotSavedAt =
    statusSavedAt !== null && downloadsSavedAt !== null
      ? Math.min(statusSavedAt, downloadsSavedAt)
      : (statusSavedAt ?? downloadsSavedAt);

  const [activeSession, setActiveSession] = useState<PlaybackSession | null>(
    () => initialTelemetry.status?.data?.sessions?.[0] ?? null,
  );
  const [activeDownloads, setActiveDownloads] = useState<DownloadItem[]>(
    () => initialTelemetry.downloads?.data?.downloads ?? [],
  );
  const [streamMaintenance, setStreamMaintenance] = useState(false);

  // Poll for active stream session independently of download polling
  const checkStreamTelemetry = useCallback(async (signal?: AbortSignal) => {
    const opts = signal
      ? { signal, revalidate: "await" as const }
      : { revalidate: "await" as const };
    try {
      const mineRes = await api.myStatus(opts);
      if (signal?.aborted) return;
      noteStatusSnapshot(mineRes);
      const inMaintenance = Boolean(mineRes.maintenance);
      setStreamMaintenance(inMaintenance);
      const sessions = mineRes.sessions ?? [];
      setActiveSession(sessions[0] ?? null);
      setAttachedStream((prev) => {
        const { nextAttachedStream, nextUserDetached } = reconcileAttachedStream(prev, sessions, {
          userDetached: userDetachedRef.current,
          isExternalHandoff: externalStreamHandoffRef.current,
        });
        userDetachedRef.current = nextUserDetached;
        return nextAttachedStream;
      });
    } catch (err) {
      if (isAbortError(err) || isUnauthorizedError(err) || signal?.aborted) return;
      setActiveSession(null);
      setStreamMaintenance(false);
    }
  }, [setAttachedStream, userDetachedRef, externalStreamHandoffRef, noteStatusSnapshot]);

  // Poll for active torrent downloads independently of stream polling
  const checkDownloadTelemetry = useCallback(async (signal?: AbortSignal) => {
    const opts = signal
      ? { signal, revalidate: "await" as const }
      : { revalidate: "await" as const };
    try {
      const dlRes = await api.downloads(opts);
      if (signal?.aborted) return;
      noteDownloadsSnapshot(dlRes);
      if (dlRes.downloads?.length > 0) {
        setActiveDownloads(dlRes.downloads);
      } else {
        setActiveDownloads((prev) => (prev.length === 0 ? prev : []));
      }
    } catch (err) {
      if (isAbortError(err) || isUnauthorizedError(err) || signal?.aborted) return;
      setActiveDownloads((prev) => (prev.length === 0 ? prev : []));
    }
  }, [noteDownloadsSnapshot]);

  const checkTelemetry = useCallback(async (signal?: AbortSignal) => {
    await Promise.allSettled([
      checkStreamTelemetry(signal),
      checkDownloadTelemetry(signal),
    ]);
  }, [checkStreamTelemetry, checkDownloadTelemetry]);

  // Each domain polls at 12s only when active and backs off to 45s when idle,
  // paused entirely while another tab is in front or the session is expired.
  usePolling(checkStreamTelemetry, {
    activeMs: 12_000,
    idleMs: 45_000,
    isActive: Boolean(activeSession),
    enabled: active && !sessionExpired,
  });

  usePolling(checkDownloadTelemetry, {
    activeMs: 12_000,
    idleMs: 45_000,
    isActive: activeDownloads.length > 0,
    enabled: active && !sessionExpired,
  });

  return { activeSession, activeDownloads, streamMaintenance, snapshotSavedAt, checkTelemetry };
}

function useIsDesktop(): boolean {
  const [isDesktop, setIsDesktop] = useState(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(min-width: 1024px)").matches
      : true,
  );

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(min-width: 1024px)");
    setIsDesktop(mq.matches);
    const onChange = (event: MediaQueryListEvent) => setIsDesktop(event.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  return isDesktop;
}

function useIsSmUp(): boolean {
  const [isSmUp, setIsSmUp] = useState(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(min-width: 640px)").matches
      : false,
  );

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(min-width: 640px)");
    setIsSmUp(mq.matches);
    const onChange = (event: MediaQueryListEvent) => setIsSmUp(event.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  return isSmUp;
}

export interface ChatPageProps {
  active?: boolean;
  location: Location;
  navigationType: NavigationType;
  navigate: NavigateFunction;
}

const ChatPage = memo(function ChatPage({
  active = true,
  location,
  navigationType,
  navigate,
}: ChatPageProps) {
  const { t, i18n } = useTranslation();
  const { user, offline, sessionExpired } = useAuth();
  const offlineRef = useRef(offline);
  offlineRef.current = offline;
  const { announce } = useLiveAnnouncer();
  const isAdminRef = useRef(user?.role === "admin");
  isAdminRef.current = user?.role === "admin";
  const canRequestMedia = Boolean(user && (user.role === "admin" || user.can_request));
  const { owner_name: ownerName } = useAppConfig();

  /**
   * Clear the one-shot router state a hand-off arrived with.
   *
   * Not `window.history.replaceState({}, …)`: react-router keeps `{usr, key,
   * idx}` in `history.state`, and replacing the whole object drops `idx`,
   * which is what the router uses to track its position in the stack. Doing
   * that desynced back-navigation for the rest of the session.
   */
  const clearNavState = useCallback(() => {
    if (!activeRef.current) return;
    navigate({ pathname: location.pathname, search: location.search }, { replace: true, state: null });
  }, [navigate, location.pathname, location.search]);

  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [loadingConversation, setLoadingConversation] = useState(false);
  const [hasMoreMessages, setHasMoreMessages] = useState(false);
  const [nextBeforeId, setNextBeforeId] = useState<number | null>(null);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [loadEarlierError, setLoadEarlierError] = useState(false);
  const [threadLoadError, setThreadLoadError] = useState<ThreadLoadError | null>(null);
  const {
    busy,
    isBusy,
    begin: beginRequest,
    abort: abortRequest,
    isCurrent: isCurrentRequest,
    getEpoch: getRequestEpoch,
    finish: finishRequest,
  } = useChatRequestLifecycle();
  const isDesktop = useIsDesktop();
  const isSmUp = useIsSmUp();
  const [conversationId, setConversationId] = useState<number | null>(null);
  const [history, setHistory] = useState<ChatHistoryItem[]>(
    () => peekApiCache<{ conversations: ChatHistoryItem[] }>("/chat/conversations")?.conversations ?? [],
  );
  const [historyLoading, setHistoryLoading] = useState(true);
  const historyRef = useRef<ChatHistoryItem[]>(history);
  historyRef.current = history;
  const historyLoadingRef = useRef(false);
  const [historyError, setHistoryError] = useState(false);
  const historyEpochRef = useRef(0);
  // Dedicated thread epoch that increments only on thread switches/resets (not
  // on follow-up messages), so an in-flight confirmation in the same thread
  // settles cleanly even if the user sends a follow-up message.
  const threadEpochRef = useRef(0);
  const isConversationHiddenRef = useRef<(id: number) => boolean>(() => false);
  const hasPendingConversationDeleteRef = useRef<() => boolean>(() => false);
  const [showHistory, setShowHistory] = useState(false);
  const [hasOpenedHistory, setHasOpenedHistory] = useState(false);
  const shouldLoadHistory = isDesktop || hasOpenedHistory;
  const shouldLoadHistoryRef = useRef(shouldLoadHistory);
  shouldLoadHistoryRef.current = shouldLoadHistory;
  // Mounted closed while a swipe right on the chat decides whether to open it.
  const [historyPeeking, setHistoryPeeking] = useState(false);
  const historyDrawerRef = useRef<DrawerHandle | null>(null);
  const pendingHistoryDragRef = useRef<number | null>(null);
  const attachHistoryDrawer = useCallback((handle: DrawerHandle | null) => {
    historyDrawerRef.current = handle;
    if (handle && pendingHistoryDragRef.current !== null) {
      handle.dragTo(pendingHistoryDragRef.current);
    }
  }, []);
  const { openReportIssue } = useReportIssue();
  const [showPWABanner, setShowPWABanner] = useState(false);
  const [showJumpToLatest, setShowJumpToLatest] = useState(false);
  const [atTop, setAtTop] = useState(true);
  const { showToast, dismissToast } = useToast();
  const [liveAnnouncement, setLiveAnnouncement] = useState("");
  const pendingDoneAnnounceIdRef = useRef<string | null>(null);

  useEffect(() => {
    setShowPWABanner(evaluatePWAInstallBanner());
  }, []);

  const hasWarmedHistorySheetRef = useRef(false);
  useEffect(() => {
    if (!active || isDesktop || hasWarmedHistorySheetRef.current) return;
    let cancelled = false;
    let idleId: number | undefined;
    let timerId: number | undefined;

    const triggerWarm = () => {
      if (cancelled || hasWarmedHistorySheetRef.current) return;
      hasWarmedHistorySheetRef.current = true;
      warmChatHistorySheet();
    };

    if (typeof window !== "undefined" && typeof window.requestIdleCallback === "function") {
      idleId = window.requestIdleCallback(triggerWarm, { timeout: 2000 });
    } else {
      timerId = window.setTimeout(triggerWarm, 1200);
    }

    return () => {
      cancelled = true;
      if (idleId !== undefined && typeof window.cancelIdleCallback === "function") {
        window.cancelIdleCallback(idleId);
      }
      if (timerId !== undefined) {
        window.clearTimeout(timerId);
      }
    };
  }, [active, isDesktop]);

  // Live Stream Telemetry & Active Downloads State
  const [checkup, setCheckup] = useState<PlaybackCheckupIssue | null>(null);
  const [ownerReply, setOwnerReply] = useState<UserEscalation | null>(null);

  const handleDismissOwnerReply = useCallback(() => {
    if (!ownerReply) return;
    dismissReplyStorage(ownerReply);
    setOwnerReply(null);
  }, [ownerReply]);

  const handleDismissCheckup = useCallback(() => {
    if (!checkup) return;
    dismissCheckupStorage(checkup);
    setCheckup(null);
  }, [checkup]);

  const handleDismissInstall = useCallback(() => {
    dismissPWAInstallBanner();
    setShowPWABanner(false);
  }, []);

  const { total: adminAttentionCount } = useAdminAttentionCounts(user?.role === "admin");

  // While someone types on a phone the landing gives its room to the composer.
  const [landingComposerFocused, setLandingComposerFocused] = useState(false);

  // Attached Stream & Ephemeral Image UX State
  const [attachedStream, setAttachedStream] = useState<PlaybackSession | null>(null);
  const [pendingImage, setPendingImage] = useState<PendingImage | null>(null);
  const [imageError, setImageError] = useState<string | null>(null);
  const userDetachedRef = useRef(false);
  const externalStreamHandoffRef = useRef(false);
  const pendingSubtitleContextRef = useRef<{
    subtitleRequestId: number | null;
    context: Record<string, unknown> | null;
  } | null>(null);
  const pendingDraftRef = useRef<string | null>(null);

  const notifyOfflineAction = useCallback(() => {
    showToast({
      id: `offline-action-${Date.now()}`,
      type: "warning",
      title: t("common.offline"),
      message: t("common.offlineBanner"),
    });
  }, [showToast, t]);

  const {
    activeSession,
    activeDownloads,
    streamMaintenance,
    snapshotSavedAt: telemetrySavedAt,
  } = useChatTelemetry({
    active,
    sessionExpired,
    setAttachedStream,
    userDetachedRef,
    externalStreamHandoffRef,
  });

  const scrollRef = useRef<HTMLDivElement>(null);
  const messageLogRef = useRef<HTMLDivElement>(null);
  const { captureTrigger, scheduleFocus, clearPendingTransition } = useTransitionFocus();
  const landingScrollRef = useRef<HTMLDivElement>(null);
  const [showLandingScrollCue, setShowLandingScrollCue] = useState(false);
  const landingComposerRef = useRef<ChatComposerHandle>(null);
  const threadComposerRef = useRef<ChatComposerHandle>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const loadingConversationRef = useRef(false);
  loadingConversationRef.current = loadingConversation;
  const loadingConversationIdRef = useRef<{ id: number; epoch: number } | null>(null);
  const threadLoadErrorRef = useRef<ThreadLoadError | null>(threadLoadError);
  threadLoadErrorRef.current = threadLoadError;
  const pushedChatEntryRef = useRef(false);
  const lastHandledKeyRef = useRef<string | null>(null);

  // The page stays mounted (hidden) while another tab is open. A hidden pane
  // reports a zero scroll height, so these remember where the reader was.
  const activeRef = useRef(active);
  activeRef.current = active;
  // Tracks whether streaming output should keep pinning the viewport to the
  // newest token, plus the saved scroll position across hidden tabs and
  // explicit follow requests when the user sends/escalates.
  const scrollFollowRef = useRef<ChatScrollFollowState>(createChatScrollFollowState());

  // Read by callbacks that need the current state without changing identity
  // when it updates, preserving React.memo bail-out on MessageBubble and history views.
  const messagesRef = useRef<ChatMessage[]>(messages);
  messagesRef.current = messages;
  const pendingImageRef = useRef<PendingImage | null>(pendingImage);
  pendingImageRef.current = pendingImage;
  const conversationIdRef = useRef(conversationId);
  conversationIdRef.current = conversationId;
  const attachedStreamRef = useRef<PlaybackSession | null>(attachedStream);
  attachedStreamRef.current = attachedStream;
  const activeSessionRef = useRef<PlaybackSession | null>(activeSession);
  activeSessionRef.current = activeSession;
  const locationRef = useRef(location);
  locationRef.current = location;

  // Throttled SSE text buffer and scroll/auto-scroll frame handles.
  const pendingTextRef = useRef<{ messageId: string; text: string } | null>(null);
  const textFlushRafRef = useRef<number | null>(null);
  const textFlushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastTextFlushAtRef = useRef(0);
  const scrollRafRef = useRef<number | null>(null);
  const autoScrollRafRef = useRef<number | null>(null);
  const smoothScrollingRef = useRef(false);
  const pendingScrollUiRef = useRef<{ atTop: boolean; showJumpToLatest: boolean } | null>(null);
  const pendingScrollRestoreRef = useRef(false);
  const pendingPrependAnchorRef = useRef<PrependScrollAnchor | null>(null);
  const skipAutoScrollAfterPrependRef = useRef(false);
  const hasMoreMessagesRef = useRef(hasMoreMessages);
  hasMoreMessagesRef.current = hasMoreMessages;
  const nextBeforeIdRef = useRef(nextBeforeId);
  nextBeforeIdRef.current = nextBeforeId;
  const loadingEarlierRef = useRef(false);
  const paginationEpochRef = useRef(0);
  const earlierAbortRef = useRef<AbortController | null>(null);
  const showJumpToLatestRef = useRef(showJumpToLatest);
  showJumpToLatestRef.current = showJumpToLatest;

  const lang = (i18n.language === "el" ? "el" : "en") as "el" | "en";

  const attachImageFile = useCallback(
    async (file: File) => {
      // Covers the picker, a paste, and a picker left open as the hub dropped.
      if (offlineRef.current) {
        notifyOfflineAction();
        return;
      }
      setImageError(null);
      try {
        const prepared = await compressImageFile(file);
        setPendingImage(prepared);
      } catch (err) {
        const code = err instanceof Error ? err.message : "read_failed";
        if (code === "unsupported_type") {
          setImageError(
            t("chat.imageUnsupported", {
              defaultValue:
                lang === "el"
                  ? "Υποστηρίζονται μόνο εικόνες JPG, PNG ή WebP."
                  : "Only JPG, PNG, or WebP images are supported.",
            }),
          );
        } else if (code === "too_large") {
          setImageError(
            t("chat.imageTooLarge", {
              defaultValue:
                lang === "el"
                  ? "Η εικόνα πρέπει να είναι κάτω από 4 MB."
                  : "Image must be under 4 MB.",
            }),
          );
        } else {
          setImageError(
            t("chat.imageFailed", {
              defaultValue:
                lang === "el"
                  ? "Δεν μπόρεσα να διαβάσω αυτή την εικόνα. Δοκίμασε άλλο αρχείο."
                  : "Couldn't read that image. Try another file.",
            }),
          );
        }
      }
    },
    [lang, notifyOfflineAction, t],
  );

  const handlePaste = useCallback(
    (event: ClipboardEvent<HTMLTextAreaElement>) => {
      const items = event.clipboardData?.items;
      if (!items) return;
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (item.kind === "file" && item.type.startsWith("image/")) {
          const file = item.getAsFile();
          if (file) {
            event.preventDefault();
            void attachImageFile(file);
            return;
          }
        }
      }
    },
    [attachImageFile],
  );

  const historyLoadedOkRef = useRef(false);
  const loadHistory = useCallback(async (options?: { force?: boolean }) => {
    const requestEpoch = ++historyEpochRef.current;
    historyLoadingRef.current = true;
    setHistoryLoading(true);
    try {
      const { conversations, fromOfflineCache } = await api.conversations(
        options?.force ? { force: true } : undefined,
      );
      if (!mountedRef.current || requestEpoch !== historyEpochRef.current) return;
      setHistory(
        conversations.filter((c) => !isConversationHiddenRef.current(c.id)),
      );
      setHistoryError(false);
      historyLoadedOkRef.current = !fromOfflineCache;
    } catch {
      if (!mountedRef.current || requestEpoch !== historyEpochRef.current) return;
      historyLoadedOkRef.current = false;
      setHistoryError(true);
    } finally {
      if (mountedRef.current && requestEpoch === historyEpochRef.current) {
        historyLoadingRef.current = false;
        setHistoryLoading(false);
      }
    }
  }, []);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const hasLoadedHistoryRef = useRef(false);
  useEffect(() => {
    if (!active || !shouldLoadHistory || hasLoadedHistoryRef.current) return;
    hasLoadedHistoryRef.current = true;
    void loadHistory();
  }, [active, shouldLoadHistory, loadHistory]);

  const alertsLoadedOkRef = useRef(false);
  const applyAlertsResult = useCallback(
    ([checkupRes, escalationsRes]: [
      PromiseSettledResult<{ issue: PlaybackCheckupIssue | null }>,
      PromiseSettledResult<{ escalations: UserEscalation[] }>,
    ]) => {
      if (!mountedRef.current) return;
      if (checkupRes.status === "fulfilled" && checkupRes.value.issue) {
        const issue = checkupRes.value.issue;
        if (!isCheckupDismissed(issue)) setCheckup(issue);
      }
      if (escalationsRes.status === "fulfilled") {
        const match = (escalationsRes.value.escalations ?? []).find(
          (esc) => Boolean(esc.admin_reply?.trim()) && !isReplyDismissed(esc),
        );
        if (match) setOwnerReply(match);
      }
      alertsLoadedOkRef.current =
        checkupRes.status === "fulfilled" && escalationsRes.status === "fulfilled";
    },
    [],
  );

  const loadAlerts = useCallback(async () => {
    const results = await Promise.allSettled([api.playbackCheckup(), api.myEscalations()]);
    applyAlertsResult(results);
  }, [applyAlertsResult]);

  const hasLoadedAlertsRef = useRef(false);
  useEffect(() => {
    if (!active || hasLoadedAlertsRef.current) return;
    let cancelled = false;
    let idleId: number | undefined;
    let timerId: number | undefined;

    const triggerAlerts = () => {
      if (cancelled || hasLoadedAlertsRef.current) return;
      hasLoadedAlertsRef.current = true;
      void loadAlerts();
    };

    if (typeof window !== "undefined" && typeof window.requestIdleCallback === "function") {
      idleId = window.requestIdleCallback(triggerAlerts, { timeout: 2000 });
    } else {
      timerId = window.setTimeout(triggerAlerts, 1200);
    }

    return () => {
      cancelled = true;
      if (idleId !== undefined && typeof window.cancelIdleCallback === "function") {
        window.cancelIdleCallback(idleId);
      }
      if (timerId !== undefined) {
        window.clearTimeout(timerId);
      }
    };
  }, [active, loadAlerts]);
  const patchMessageById = useCallback(
    (messageId: string, update: (m: ChatMessage) => ChatMessage) => {
      setMessages((current) =>
        current.map((m) => (m.id === messageId ? update(m) : m)),
      );
    },
    [],
  );

  const patchLast = useCallback((update: (m: ChatMessage) => ChatMessage) => {
    setMessages((current) => {
      if (current.length === 0) return current;
      const copy = [...current];
      copy[copy.length - 1] = update(copy[copy.length - 1]);
      return copy;
    });
  }, []);

  const cancelScheduledTextFlush = useCallback(() => {
    if (textFlushTimerRef.current !== null) {
      clearTimeout(textFlushTimerRef.current);
      textFlushTimerRef.current = null;
    }
    if (textFlushRafRef.current !== null) {
      cancelAnimationFrame(textFlushRafRef.current);
      textFlushRafRef.current = null;
    }
  }, []);

  const flushPendingText = useCallback(
    (expectedMessageId?: string): boolean => {
      cancelScheduledTextFlush();
      const pending = pendingTextRef.current;
      if (!pending || !pending.text) {
        if (!expectedMessageId || pending?.messageId === expectedMessageId) {
          pendingTextRef.current = null;
        }
        return false;
      }
      if (expectedMessageId && pending.messageId !== expectedMessageId) {
        return false;
      }
      const { messageId, text } = pending;
      pendingTextRef.current = null;
      lastTextFlushAtRef.current = performance.now();
      patchMessageById(messageId, (m) => ({
        ...m,
        isThinking: false,
        content: m.content + text,
      }));
      return true;
    },
    [cancelScheduledTextFlush, patchMessageById],
  );

  const scheduleTextFlush = useCallback(() => {
    if (
      !activeRef.current ||
      textFlushTimerRef.current !== null ||
      textFlushRafRef.current !== null
    ) {
      return;
    }
    const elapsed = performance.now() - lastTextFlushAtRef.current;
    const remaining = STREAM_FLUSH_INTERVAL_MS - elapsed;
    if (remaining <= 0) {
      textFlushRafRef.current = requestAnimationFrame(() => {
        textFlushRafRef.current = null;
        if (!activeRef.current) return;
        flushPendingText();
      });
    } else {
      textFlushTimerRef.current = setTimeout(() => {
        textFlushTimerRef.current = null;
        if (!activeRef.current) return;
        flushPendingText();
      }, remaining);
    }
  }, [flushPendingText]);

  const cancelPendingScrollUi = useCallback(() => {
    pendingScrollUiRef.current = null;
    if (scrollRafRef.current !== null) {
      cancelAnimationFrame(scrollRafRef.current);
      scrollRafRef.current = null;
    }
  }, []);

  const scheduleScrollUiSync = useCallback(
    (nextUi: { atTop: boolean; showJumpToLatest: boolean }) => {
      pendingScrollUiRef.current = nextUi;
      if (scrollRafRef.current !== null) return;
      scrollRafRef.current = requestAnimationFrame(() => {
        scrollRafRef.current = null;
        const pending = pendingScrollUiRef.current;
        pendingScrollUiRef.current = null;
        if (!pending || !activeRef.current) return;
        setAtTop((prev) => (prev === pending.atTop ? prev : pending.atTop));
        setShowJumpToLatest((prev) =>
          prev === pending.showJumpToLatest ? prev : pending.showJumpToLatest,
        );
      });
    },
    [],
  );

  // Cancel any pending rAF handles on unmount.
  useEffect(() => {
    return () => {
      cancelScheduledTextFlush();
      cancelPendingScrollUi();
      if (autoScrollRafRef.current !== null) {
        cancelAnimationFrame(autoScrollRafRef.current);
        autoScrollRafRef.current = null;
      }
      paginationEpochRef.current += 1;
      earlierAbortRef.current?.abort();
      earlierAbortRef.current = null;
      loadingEarlierRef.current = false;
    };
  }, [cancelPendingScrollUi, cancelScheduledTextFlush]);

  // Coming back to the tab: flush any tokens buffered while hidden and pick up
  // where the reader left off, or at the newest message if they were following
  // along. While hidden, pause visual rAF flushes so background streams cause
  // zero hidden ChatPage renders.
  const wasActiveRef = useRef(active);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const returned = active && !wasActiveRef.current;
    wasActiveRef.current = active;
    if (!active) {
      cancelScheduledTextFlush();
      cancelPendingScrollUi();
      smoothScrollingRef.current = false;
      pendingHistoryDragRef.current = null;
      setShowHistory(false);
      setHistoryPeeking(false);
      return;
    }
    if (!returned) return;
    const flushed = flushPendingText();
    if (flushed) {
      pendingScrollRestoreRef.current = true;
      return;
    }
    if (!el) return;
    const restore = resolveTabReturnScroll(scrollFollowRef.current, {
      hasMessages: messagesRef.current.length > 0,
      scrollHeight: el.scrollHeight,
    });
    smoothScrollingRef.current = false;
    el.scrollTop = restore.targetScrollTop;
    scrollFollowRef.current = syncTabReturnScrollState(scrollFollowRef.current, {
      restoredScrollTop: el.scrollTop,
      pinnedToBottom: restore.pinnedToBottom,
    });
  }, [active, cancelPendingScrollUi, cancelScheduledTextFlush, flushPendingText]);

  useLayoutEffect(() => {
    const prependAnchor = pendingPrependAnchorRef.current;
    if (prependAnchor && activeRef.current) {
      pendingPrependAnchorRef.current = null;
      const el = scrollRef.current;
      if (el) {
        smoothScrollingRef.current = false;
        el.scrollTop = resolvePrependScrollTop(prependAnchor, el.scrollHeight);
        scrollFollowRef.current = syncPrependScrollState(
          scrollFollowRef.current,
          el.scrollTop,
        );
        skipAutoScrollAfterPrependRef.current = true;
      }
      return;
    }
    if (!pendingScrollRestoreRef.current || !activeRef.current) return;
    pendingScrollRestoreRef.current = false;
    const el = scrollRef.current;
    if (!el) return;
    const restore = resolveTabReturnScroll(scrollFollowRef.current, {
      hasMessages: messagesRef.current.length > 0,
      scrollHeight: el.scrollHeight,
    });
    smoothScrollingRef.current = false;
    el.scrollTop = restore.targetScrollTop;
    scrollFollowRef.current = syncTabReturnScrollState(scrollFollowRef.current, {
      restoredScrollTop: el.scrollTop,
      pinnedToBottom: restore.pinnedToBottom,
    });
  }, [messages]);

  // Keep the thread pinned to the bottom when the scroll pane resizes (soft
  // keyboard opening/closing, multi-line draft growing, attachment preview)
  // if the reader was already following the bottom.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const handleScrollEnd = () => {
      if (!smoothScrollingRef.current) return;
      smoothScrollingRef.current = false;
      if (!activeRef.current || messagesRef.current.length === 0) return;
      const res = evaluateResizePin(
        scrollFollowRef.current,
        {
          scrollTop: el.scrollTop,
          scrollHeight: el.scrollHeight,
          clientHeight: el.clientHeight,
          hasMessages: messagesRef.current.length > 0,
        },
        { smoothScrolling: false },
      );
      scrollFollowRef.current = res.state;
      if (res.shouldPin && !res.reachedBottom) {
        scrollFollowRef.current = pinToBottomState(
          scrollFollowRef.current,
          pinScrollToBottom(el),
        );
      }
    };
    el.addEventListener("scrollend", handleScrollEnd);
    if (typeof ResizeObserver === "undefined") {
      return () => el.removeEventListener("scrollend", handleScrollEnd);
    }
    const ro = new ResizeObserver(() => {
      if (!activeRef.current || messagesRef.current.length === 0) return;
      if (!scrollFollowRef.current.autoFollow) return;
      const res = evaluateResizePin(
        scrollFollowRef.current,
        {
          scrollTop: el.scrollTop,
          scrollHeight: el.scrollHeight,
          clientHeight: el.clientHeight,
          hasMessages: messagesRef.current.length > 0,
        },
        { smoothScrolling: smoothScrollingRef.current },
      );
      scrollFollowRef.current = res.state;
      if (res.disengaged || res.reachedBottom) {
        smoothScrollingRef.current = false;
      }
      if (res.disengaged) {
        scheduleScrollUiSync({
          atTop: res.atTop,
          showJumpToLatest: res.showJumpToLatest,
        });
        return;
      }
      if (res.shouldPin) {
        scrollFollowRef.current = pinToBottomState(
          scrollFollowRef.current,
          pinScrollToBottom(el),
        );
      }
    });
    ro.observe(el);
    // Also follow the thread content itself: a smoothly revealed reply keeps
    // growing for a moment after the last streamed chunk.
    if (el.firstElementChild) ro.observe(el.firstElementChild);
    return () => {
      el.removeEventListener("scrollend", handleScrollEnd);
      ro.disconnect();
    };
  }, [scheduleScrollUiSync]);

  // Keep the newest message in view as tokens stream in without fighting the
  // reader if they intentionally scroll up mid-reply.
  useEffect(() => {
    if (!activeRef.current || messages.length === 0) return;
    if (skipAutoScrollAfterPrependRef.current) {
      skipAutoScrollAfterPrependRef.current = false;
      return;
    }
    if (!scrollFollowRef.current.follow && !scrollFollowRef.current.autoFollow) {
      if (pendingScrollUiRef.current) {
        pendingScrollUiRef.current = { ...pendingScrollUiRef.current, showJumpToLatest: true };
      }
      if (!showJumpToLatestRef.current) {
        setShowJumpToLatest(true);
      }
      return;
    }
    if (autoScrollRafRef.current !== null) {
      cancelAnimationFrame(autoScrollRafRef.current);
    }
    autoScrollRafRef.current = requestAnimationFrame(() => {
      autoScrollRafRef.current = null;
      const el = scrollRef.current;
      if (!el || !activeRef.current || messagesRef.current.length === 0) return;
      if (!scrollFollowRef.current.follow && !scrollFollowRef.current.autoFollow) {
        if (pendingScrollUiRef.current) {
          pendingScrollUiRef.current = { ...pendingScrollUiRef.current, showJumpToLatest: true };
        }
        if (!showJumpToLatestRef.current) {
          setShowJumpToLatest(true);
        }
        return;
      }
      const { scrollHeight } = el;
      if (scrollFollowRef.current.follow) {
        cancelPendingScrollUi();
        scrollFollowRef.current = smoothScrollToBottomState(
          scrollFollowRef.current,
          el.scrollTop,
        );
        smoothScrollingRef.current =
          getScrollBehavior("smooth") === "smooth" &&
          Math.max(0, scrollHeight - el.scrollTop - el.clientHeight) > RESIZE_CLAMP_BOTTOM_PX;
        scrollElementTo(el, { top: scrollHeight });
        setShowJumpToLatest((prev) => (prev ? false : prev));
      } else if (scrollFollowRef.current.autoFollow) {
        const live = applyScrollEvent(scrollFollowRef.current, {
          scrollTop: el.scrollTop,
          scrollHeight,
          clientHeight: el.clientHeight,
          hasMessages: messagesRef.current.length > 0,
        });
        scrollFollowRef.current = live.state;
        if (!live.state.autoFollow) {
          smoothScrollingRef.current = false;
          scheduleScrollUiSync({
            atTop: live.atTop,
            showJumpToLatest: true,
          });
          return;
        }
        smoothScrollingRef.current = false;
        scrollFollowRef.current = pinToBottomState(
          scrollFollowRef.current,
          pinScrollToBottom(el),
        );
      }
    });
    return () => {
      if (autoScrollRafRef.current !== null) {
        cancelAnimationFrame(autoScrollRafRef.current);
        autoScrollRafRef.current = null;
      }
    };
  }, [messages, busy, cancelPendingScrollUi, scheduleScrollUiSync]);

  // Scrolling back up during a long answer shouldn't strand the reader or yank
  // them back down on the next streamed token.
  // Ref state updates synchronously on every scroll event so ResizeObserver
  // immediately sees disengagement; React UI state stays coalesced in rAF.
  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el || !activeRef.current) return;
    const result = applyScrollEvent(scrollFollowRef.current, {
      scrollTop: el.scrollTop,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      hasMessages: messagesRef.current.length > 0,
    });
    scrollFollowRef.current = result.state;
    if (!result.state.autoFollow || result.distance <= RESIZE_CLAMP_BOTTOM_PX) {
      smoothScrollingRef.current = false;
    }
    scheduleScrollUiSync({
      atTop: result.atTop,
      showJumpToLatest: result.showJumpToLatest,
    });
  }, [scheduleScrollUiSync]);

  const resetPaginationState = useCallback(() => {
    paginationEpochRef.current += 1;
    earlierAbortRef.current?.abort();
    earlierAbortRef.current = null;
    loadingEarlierRef.current = false;
    pendingPrependAnchorRef.current = null;
    skipAutoScrollAfterPrependRef.current = false;
    hasMoreMessagesRef.current = false;
    nextBeforeIdRef.current = null;
    setHasMoreMessages(false);
    setNextBeforeId(null);
    setLoadingEarlier(false);
    setLoadEarlierError(false);
  }, []);

  const resetChatLocal = useCallback(() => {
    threadEpochRef.current += 1;
    abortRequest();
    cancelScheduledTextFlush();
    cancelPendingScrollUi();
    smoothScrollingRef.current = false;
    pendingTextRef.current = null;
    pendingDoneAnnounceIdRef.current = null;
    conversationIdRef.current = null;
    loadingConversationIdRef.current = null;
    loadingConversationRef.current = false;
    resetPaginationState();
    threadLoadErrorRef.current = null;
    pushedChatEntryRef.current = false;
    pendingSubtitleContextRef.current = null;
    messagesRef.current = [];
    setLiveAnnouncement("");
    setLoadingConversation(false);
    setThreadLoadError(null);
    setMessages([]);
    setConversationId(null);
    setPendingImage(null);
    setImageError(null);
    setShowHistory(false);
    setShowJumpToLatest(false);
    scrollFollowRef.current = resetThreadScrollState();
    scrollRef.current?.scrollTo({ top: 0 });
    landingScrollRef.current?.scrollTo({ top: 0 });
    setAtTop(true);
  }, [abortRequest, cancelPendingScrollUi, cancelScheduledTextFlush, resetPaginationState]);

  const syncChatUrl = useCallback(
    (target: number | "new", options?: { replace?: boolean }) => {
      if (!activeRef.current || locationRef.current.pathname !== "/") return;
      const parsed = parseChatSearchParam(locationRef.current.search);
      const nextSearch = buildChatSearch(locationRef.current.search, target);
      if (locationRef.current.search === nextSearch) return;

      const shouldReplace = Boolean(options?.replace) || parsed.kind !== "none";
      if (!shouldReplace) {
        pushedChatEntryRef.current = true;
      }
      navigate({ pathname: "/", search: nextSearch }, { replace: shouldReplace });
    },
    [navigate],
  );

  const startNewChat = useCallback(() => {
    const currentSearch = locationRef.current.search;
    const hadChatEntry =
      activeRef.current &&
      locationRef.current.pathname === "/" &&
      parseChatSearchParam(currentSearch).kind !== "none";
    const shouldPop = hadChatEntry && canSafelyPopChatEntry(pushedChatEntryRef.current);
    if (externalStreamHandoffRef.current) {
      externalStreamHandoffRef.current = false;
      setAttachedStream(userDetachedRef.current ? null : activeSessionRef.current);
    }
    resetChatLocal();
    if (hadChatEntry) {
      if (shouldPop) {
        navigate(-1);
      } else {
        navigate(
          { pathname: "/", search: buildChatSearch(currentSearch, null) },
          { replace: true },
        );
      }
    }
  }, [navigate, resetChatLocal]);

  // Tapping the Assistant tab icon closes an active chat and returns home,
  // or scrolls to the top when already on the landing screen.
  useTabReselect("/", () => {
    if (
      messagesRef.current.length > 0 ||
      loadingConversationRef.current ||
      threadLoadErrorRef.current !== null
    ) {
      startNewChat();
    } else {
      // Phones scroll the landing pane, wider screens the page around it.
      scrollElementTo(scrollRef.current, { top: 0 });
      scrollElementTo(landingScrollRef.current, { top: 0 });
    }
  });

  const jumpToLatest = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    cancelPendingScrollUi();
    scrollFollowRef.current = jumpToLatestState(scrollFollowRef.current, el.scrollTop);
    smoothScrollingRef.current =
      getScrollBehavior("smooth") === "smooth" &&
      Math.max(0, el.scrollHeight - el.scrollTop - el.clientHeight) > RESIZE_CLAMP_BOTTOM_PX;
    scrollElementTo(el, { top: el.scrollHeight });
    setShowJumpToLatest(false);
  }, [cancelPendingScrollUi]);

  const handleEventFor = useCallback(
    (assistantMessageId: string, event: ChatEvent) => {
      const targetPatch = (fn: (m: ChatMessage) => ChatMessage) =>
        patchMessageById(assistantMessageId, fn);

      switch (event.type) {
        case "thinking":
          flushPendingText(assistantMessageId);
          targetPatch((m) => ({ ...m, isThinking: true }));
          setLiveAnnouncement(
            t("chat.thinking", { defaultValue: lang === "el" ? "Σκέφτομαι…" : "Thinking…" }),
          );
          break;

        case "text": {
          const current = pendingTextRef.current;
          if (current && current.messageId === assistantMessageId) {
            current.text += event.text;
          } else {
            if (current && current.text) {
              flushPendingText();
            }
            pendingTextRef.current = { messageId: assistantMessageId, text: event.text };
          }
          scheduleTextFlush();
          break;
        }

        case "tool":
          flushPendingText(assistantMessageId);
          if (event.status === "running") {
            setLiveAnnouncement(
              t(`chat.tools.${event.name}`, {
                defaultValue: t("chat.tools.generic", {
                  defaultValue: lang === "el" ? "Έλεγχος…" : "Checking…",
                }),
              }),
            );
          }
          targetPatch((m) => {
            const tools = [...m.tools];
            if (event.status === "running") {
              tools.push({ id: nextToolId(), name: event.name, status: "running" });
            } else {
              const runningIdx = tools.findIndex(
                (tool) => tool.name === event.name && tool.status === "running",
              );
              if (runningIdx !== -1) {
                tools[runningIdx] = { ...tools[runningIdx], status: "done" };
              } else {
                tools.push({ id: nextToolId(), name: event.name, status: "done" });
              }
            }
            return { ...m, isThinking: false, tools };
          });
          break;

        case "widget":
          warmChatWidgets();
          if (event.widget.kind.startsWith("admin_")) warmAdminChatWidgets();
          flushPendingText(assistantMessageId);
          targetPatch((m) => {
            const existing = m.widgets ?? [];
            const nextWidgets = appendUniqueWidget(existing, event.widget);
            if (nextWidgets === existing) return m;
            return { ...m, widgets: nextWidgets };
          });
          break;

        case "options":
          flushPendingText(assistantMessageId);
          targetPatch((m) => ({
            ...m,
            options: Array.isArray(event.options) ? event.options : [],
          }));
          break;

        case "confirmation":
          warmConfirmationCards();
          flushPendingText(assistantMessageId);
          targetPatch((m) => {
            const existing = m.confirmations ?? [];
            if (existing.some((c) => c.token === event.token)) return m;
            return {
              ...m,
              isThinking: false,
              confirmations: [...existing, toConfirmation(event, "pending")],
            };
          });
          break;

        case "done":
          flushPendingText(assistantMessageId);
          pendingDoneAnnounceIdRef.current = assistantMessageId;
          targetPatch((m) => ({ ...m, isThinking: false }));
          conversationIdRef.current = event.conversation_id;
          setConversationId(event.conversation_id);
          syncChatUrl(event.conversation_id, { replace: true });
          if (shouldLoadHistoryRef.current) {
            void loadHistory();
          }
          break;

        case "error":
          flushPendingText(assistantMessageId);
          targetPatch((m) => ({ ...m, isThinking: false, error: event.code, errorText: undefined }));
          break;
      }
    },
    [patchMessageById, flushPendingText, scheduleTextFlush, syncChatUrl, loadHistory, t, lang],
  );

  // Announce completed assistant replies once streaming finishes instead of
  // flooding screen readers on every streamed token.
  useEffect(() => {
    if (busy || !pendingDoneAnnounceIdRef.current) return;
    const targetId = pendingDoneAnnounceIdRef.current;
    pendingDoneAnnounceIdRef.current = null;
    const completed = messages.find((m) => m.id === targetId);
    if (!completed || completed.error) return;
    let cancelled = false;
    void loadMediaHelpers()
      .then(({ parseOptions }) => {
        if (cancelled) return;
        const { cleanContent } = parseOptions(completed.content);
        const trimmedReply = cleanContent.trim();
        if (trimmedReply) {
          setLiveAnnouncement(
            t("chat.assistantReplied", {
              reply: trimmedReply,
              defaultValue:
                lang === "el"
                  ? `Απάντηση βοηθού: ${trimmedReply}`
                  : `Assistant replied: ${trimmedReply}`,
            }),
          );
        } else if (completed.widgets?.length || completed.confirmations?.length) {
          setLiveAnnouncement(
            t("chat.assistantReplyReady", {
              defaultValue:
                lang === "el"
                  ? "Η απάντηση του βοηθού είναι έτοιμη."
                  : "Assistant reply ready.",
            }),
          );
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [busy, messages, t, lang]);

  const send = useCallback(
    async (
      text: string,
      streamOverride?: PlaybackSession | null,
      chatOptions?: StreamChatOptions,
      extra?: {
        forceNewConversation?: boolean;
        retryMessageId?: string;
        imagePreviewUrl?: string;
        imageWidth?: number;
        imageHeight?: number;
      },
    ) => {
      const trimmed = text.trim();
      const imageToUse =
        extra?.retryMessageId != null
          ? null
          : chatOptions?.imageBase64 && chatOptions?.imageMimeType
            ? {
                base64: chatOptions.imageBase64,
                mimeType: chatOptions.imageMimeType as PendingImage["mimeType"],
                previewUrl: extra?.imagePreviewUrl ?? "",
                name: "screenshot",
                width: extra?.imageWidth,
                height: extra?.imageHeight,
              }
            : pendingImageRef.current;

      const hasImage = Boolean(
        imageToUse?.base64 || (chatOptions?.imageBase64 && chatOptions?.imageMimeType),
      );
      if (offlineRef.current && trimmed) {
        if (landingComposerRef.current) {
          landingComposerRef.current.setDraft(trimmed);
        } else if (threadComposerRef.current) {
          threadComposerRef.current.setDraft(trimmed);
        } else {
          pendingDraftRef.current = trimmed;
        }
      }
      if (offlineRef.current) {
        notifyOfflineAction();
        return;
      }
      const forceNew = Boolean(extra?.forceNewConversation);
      if ((!trimmed && !hasImage) || (isBusy() && !forceNew)) return;

      const { epoch, signal } = beginRequest();
      pendingDoneAnnounceIdRef.current = null;
      setLiveAnnouncement("");
      loadingConversationIdRef.current = null;
      loadingConversationRef.current = false;
      threadLoadErrorRef.current = null;
      setLoadingConversation(false);
      setThreadLoadError(null);

      if (forceNew) {
        resetPaginationState();
        cancelScheduledTextFlush();
        pendingTextRef.current = null;
        conversationIdRef.current = null;
        setConversationId(null);
        setShowJumpToLatest(false);
        scrollFollowRef.current = resetThreadScrollState();
      }

      const streamToAttach =
        streamOverride !== undefined ? streamOverride : attachedStreamRef.current;
      const mergedContext: Record<string, unknown> | null =
        chatOptions?.context || streamToAttach
          ? {
              ...(chatOptions?.context ?? {}),
              ...(streamToAttach ? { attached_stream: streamToAttach } : {}),
            }
          : null;

      const effectiveOptions: StreamChatOptions = {
        subtitleRequestId: chatOptions?.subtitleRequestId ?? null,
        context: mergedContext,
        imageBase64: chatOptions?.imageBase64 ?? imageToUse?.base64 ?? null,
        imageMimeType: chatOptions?.imageMimeType ?? imageToUse?.mimeType ?? null,
      };
      const previewUrl = extra?.imagePreviewUrl ?? imageToUse?.previewUrl;
      const imageWidth = extra?.imageWidth ?? imageToUse?.width;
      const imageHeight = extra?.imageHeight ?? imageToUse?.height;

      const retryPayload: RetryPayload = {
        text: trimmed,
        stream: streamToAttach ?? null,
        options: effectiveOptions,
        imagePreviewUrl: previewUrl,
        imageWidth,
        imageHeight,
      };

      syncChatUrl(forceNew || conversationIdRef.current == null ? "new" : conversationIdRef.current);
      if (!extra?.retryMessageId) {
        landingComposerRef.current?.clear();
        threadComposerRef.current?.clear();
        setPendingImage(null);
        setImageError(null);
      }
      setShowHistory(false);
      scrollFollowRef.current = requestFollowState(scrollFollowRef.current);
      warmMarkdown();
      void loadMediaHelpers().catch(() => undefined);

      const assistantId = extra?.retryMessageId ?? nextId();
      if (extra?.retryMessageId) {
        patchMessageById(assistantId, (m) => ({
          ...m,
          content: "",
          tools: [],
          widgets: undefined,
          options: undefined,
          confirmations: undefined,
          isThinking: false,
          stopped: false,
          revealGeneration: (m.revealGeneration ?? 0) + 1,
          error: undefined,
          errorText: undefined,
          retryPayload,
        }));
      } else {
        const userMsg: ChatMessage = {
          id: nextId(),
          role: "user",
          content: trimmed,
          tools: [],
          attachedStream: streamToAttach ? { ...streamToAttach } : undefined,
          imagePreviewUrl: previewUrl,
          imageWidth,
          imageHeight,
        };
        const assistantMsg: ChatMessage = {
          id: assistantId,
          role: "assistant",
          content: "",
          tools: [],
          retryPayload,
        };
        setMessages((current) =>
          forceNew ? [userMsg, assistantMsg] : [...current, userMsg, assistantMsg],
        );
      }

      try {
        await streamChat({
          message: trimmed,
          conversationId: forceNew ? null : conversationIdRef.current,
          onEvent: (ev) => {
            if (!isCurrentRequest(epoch) || signal.aborted) return;
            handleEventFor(assistantId, ev);
          },
          signal,
          ...effectiveOptions,
        });
      } catch (err) {
        if (isCurrentRequest(epoch) && !signal.aborted) {
          flushPendingText(assistantId);
          patchMessageById(assistantId, (m) => ({
            ...m,
            isThinking: false,
            error: isStreamConnectivityError(err) ? "assistant_unreachable" : "assistant_error",
            errorText: undefined,
          }));
        }
      } finally {
        if (isCurrentRequest(epoch)) {
          flushPendingText(assistantId);
          patchMessageById(assistantId, (m) => ({
            ...m,
            isThinking: false,
            tools: m.tools.map((tool) => ({ ...tool, status: "done" as const })),
          }));
          finishRequest(epoch);
        }
      }
    },
    [
      isBusy,
      beginRequest,
      isCurrentRequest,
      finishRequest,
      handleEventFor,
      patchMessageById,
      syncChatUrl,
      flushPendingText,
      cancelScheduledTextFlush,
      resetPaginationState,
      notifyOfflineAction,
    ],
  );

  const stopGenerating = useCallback(() => {
    pendingDoneAnnounceIdRef.current = null;
    abortRequest();
    flushPendingText();
    patchLast((m) => {
      const isEmptyAssistant =
        m.role === "assistant" &&
        m.content.trim().length === 0 &&
        !m.error &&
        !m.errorText &&
        (!m.confirmations || m.confirmations.length === 0) &&
        (!m.widgets || m.widgets.length === 0) &&
        (!m.options || m.options.length === 0);
      return {
        ...m,
        isThinking: false,
        stopped: m.role === "assistant" ? true : m.stopped,
        tools: m.tools.map((tool) => ({ ...tool, status: "done" as const })),
        ...(isEmptyAssistant ? { error: "generation_stopped", errorText: undefined } : {}),
      };
    });
  }, [abortRequest, flushPendingText, patchLast]);

  const reconcilingConfirmationsRef = useRef<
    Map<
      string,
      {
        conversationId: number;
        messageId: string;
        timerId: number | null;
        controller: AbortController | null;
        attempts: number;
      }
    >
  >(new Map());

  const clearReconcilingConfirmations = useCallback(() => {
    for (const entry of reconcilingConfirmationsRef.current.values()) {
      if (entry.timerId !== null) {
        window.clearTimeout(entry.timerId);
      }
      entry.controller?.abort();
    }
    reconcilingConfirmationsRef.current.clear();
  }, []);

  const stopReconcilingToken = useCallback((token: string) => {
    const existing = reconcilingConfirmationsRef.current.get(token);
    if (existing) {
      if (existing.timerId !== null) {
        window.clearTimeout(existing.timerId);
      }
      existing.controller?.abort();
      reconcilingConfirmationsRef.current.delete(token);
    }
  }, []);

  const reconcileConfirmation = useCallback(
    async (conversationId: number, messageId: string, token: string) => {
      if (conversationIdRef.current !== conversationId) {
        stopReconcilingToken(token);
        return;
      }
      const existing = reconcilingConfirmationsRef.current.get(token);
      if (existing?.timerId !== null && existing?.timerId !== undefined) {
        window.clearTimeout(existing.timerId);
        existing.timerId = null;
      }
      if (existing?.controller) {
        existing.controller.abort();
        existing.controller = null;
      }

      const attemptsSoFar = existing?.attempts ?? 0;
      if (typeof document !== "undefined" && document.hidden) {
        reconcilingConfirmationsRef.current.set(token, {
          conversationId,
          messageId,
          timerId: null,
          controller: null,
          attempts: attemptsSoFar,
        });
        return;
      }

      const controller = new AbortController();
      reconcilingConfirmationsRef.current.set(token, {
        conversationId,
        messageId,
        timerId: null,
        controller,
        attempts: attemptsSoFar,
      });

      const notices = {
        idleNotice: t("chat.confirm.reconcilingIdle"),
        expiredNotice: t("chat.confirm.reconcilingExpired"),
      };

      try {
        const conversation = await api.conversation(conversationId, {
          force: true,
          skipOfflineCache: true,
          signal: controller.signal,
        });
        const activeEntry = reconcilingConfirmationsRef.current.get(token);
        if (
          controller.signal.aborted ||
          conversationIdRef.current !== conversationId ||
          activeEntry?.controller !== controller
        ) {
          return;
        }
        activeEntry.controller = null;
        const reconciled = reconcileConfirmationMessages(
          messagesRef.current,
          token,
          conversation.messages,
          notices,
        );
        if (reconciled.reconciled) {
          stopReconcilingToken(token);
          setMessages((current) => {
            const res = reconcileConfirmationMessages(
              current,
              token,
              conversation.messages,
              notices,
            );
            return res.reconciled ? res.messages : current;
          });
          return;
        }
      } catch (err) {
        if (isAbortError(err) || controller.signal.aborted) {
          return;
        }
        // Still offline or transiently unreachable — fall through to bounded retry / reconnect.
      }

      const currentEntry = reconcilingConfirmationsRef.current.get(token);
      if (
        controller.signal.aborted ||
        conversationIdRef.current !== conversationId ||
        !currentEntry ||
        (currentEntry.controller !== null && currentEntry.controller !== controller)
      ) {
        return;
      }
      currentEntry.controller = null;
      const nextAttempts = currentEntry.attempts + 1;
      currentEntry.attempts = nextAttempts;

      if (nextAttempts < 15) {
        if (typeof document !== "undefined" && document.hidden) {
          return;
        }
        const timerId = window.setTimeout(() => {
          void reconcileConfirmation(conversationId, messageId, token);
        }, 4_000);
        currentEntry.timerId = timerId;
      } else {
        stopReconcilingToken(token);
        setMessages((current) =>
          current.map((m) =>
            m.id === messageId
              ? {
                  ...m,
                  confirmations: (m.confirmations ?? []).map((c) =>
                    c.token === token && c.state === "reconciling"
                      ? {
                          ...c,
                          reconcileExhausted: true,
                          outcome: t("chat.confirm.reconcilingExhausted"),
                        }
                      : c,
                  ),
                }
              : m,
          ),
        );
      }
    },
    [stopReconcilingToken, t],
  );

  useEffect(() => {
    if (typeof document === "undefined") return;
    const onVisibilityChange = () => {
      if (document.hidden) {
        for (const entry of reconcilingConfirmationsRef.current.values()) {
          if (entry.timerId !== null) {
            window.clearTimeout(entry.timerId);
            entry.timerId = null;
          }
          if (entry.controller) {
            entry.controller.abort();
            entry.controller = null;
          }
        }
        return;
      }
      for (const [token, entry] of Array.from(reconcilingConfirmationsRef.current.entries())) {
        if (entry.conversationId === conversationIdRef.current) {
          void reconcileConfirmation(entry.conversationId, entry.messageId, token);
        }
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [reconcileConfirmation]);

  const openConversation = useCallback(async (id: number) => {
    threadEpochRef.current += 1;
    clearReconcilingConfirmations();
    pendingSubtitleContextRef.current = null;
    pendingDraftRef.current = null;
    const { epoch, signal } = beginRequest({ busy: false });
    resetPaginationState();
    cancelScheduledTextFlush();
    cancelPendingScrollUi();
    smoothScrollingRef.current = false;
    pendingTextRef.current = null;
    const cachedConversation = peekApiCache<ConversationDetailResponse>(
      `/chat/conversations/${id}`,
    );
    const hasCachedConversation = cachedConversation !== undefined;
    loadingConversationIdRef.current = { id, epoch };
    threadLoadErrorRef.current = null;
    setThreadLoadError(null);
    setShowHistory(false);
    setShowJumpToLatest(false);
    setPendingImage(null);
    setImageError(null);
    scrollFollowRef.current = openConversationScrollState();
    syncChatUrl(id);
    warmMarkdown();
    void loadMediaHelpers().catch(() => undefined);

    const historyNotices: HydrateConfirmationNotices = {
      inProgressNotice: t("chat.confirm.reconcilingInProgress"),
      expiredNotice: t("chat.confirm.reconcilingExpired"),
    };

    const applyConversation = (conversation: ConversationDetailResponse) => {
      conversationIdRef.current = id;
      setConversationId(id);
      setShowJumpToLatest(false);
      scrollFollowRef.current = openConversationScrollState();
      setHasMoreMessages(Boolean(conversation.has_more));
      setNextBeforeId(conversation.next_before_id ?? null);
      setLoadEarlierError(false);
      const hydratedMessages = conversation.messages.map((m) =>
        mapHistoryMessage(m, historyNotices),
      );
      warmOverlayChunksForMessages(hydratedMessages);
      messagesRef.current = hydratedMessages;
      setMessages(hydratedMessages);
      return hydratedMessages;
    };

    if (hasCachedConversation) {
      loadingConversationRef.current = false;
      setLoadingConversation(false);
      const cachedMessages = applyConversation(cachedConversation);
      for (const { messageId, token } of collectReconcilingConfirmations(cachedMessages)) {
        void reconcileConfirmation(id, messageId, token);
      }
    } else {
      conversationIdRef.current = null;
      loadingConversationRef.current = true;
      messagesRef.current = [];
      setConversationId(null);
      setMessages([]);
      setLoadingConversation(true);
    }

    try {
      const conversation = await api.conversation(
        id,
        hasCachedConversation ? { signal, revalidate: "await" } : { signal },
      );
      if (!isCurrentRequest(epoch)) return;
      if (hasCachedConversation && conversation === cachedConversation) return;
      const hydratedMessages = applyConversation(conversation);
      for (const { messageId, token } of collectReconcilingConfirmations(hydratedMessages)) {
        if (!reconcilingConfirmationsRef.current.has(token)) {
          void reconcileConfirmation(id, messageId, token);
        }
      }
    } catch (err) {
      if (isAbortError(err) || !isCurrentRequest(epoch)) return;
      const kind = classifyThreadLoadError(err);
      if (hasCachedConversation) {
        // Keep the cached thread readable through a blip, but never one the
        // server says is gone.
        if (kind === "load_failed") return;
        clearReconcilingConfirmations();
        conversationIdRef.current = null;
        messagesRef.current = [];
        setConversationId(null);
        setMessages([]);
      }
      setHasMoreMessages(false);
      setNextBeforeId(null);
      setLoadEarlierError(false);
      // Show a dedicated recovery card instead of injecting a synthetic error
      // message, keeping conversationIdRef cleared and the composer hidden.
      const nextError: ThreadLoadError = {
        conversationId: id,
        kind,
      };
      threadLoadErrorRef.current = nextError;
      setThreadLoadError(nextError);
    } finally {
      if (isCurrentRequest(epoch)) {
        loadingConversationIdRef.current = null;
        loadingConversationRef.current = false;
        setLoadingConversation(false);
      }
    }
  }, [beginRequest, isCurrentRequest, cancelScheduledTextFlush, cancelPendingScrollUi, syncChatUrl, clearReconcilingConfirmations, resetPaginationState, reconcileConfirmation, t]);

  useEffect(() => {
    if (conversationId === null) {
      clearReconcilingConfirmations();
    }
  }, [conversationId, clearReconcilingConfirmations]);

  const loadEarlierMessages = useCallback(async () => {
    if (loadingEarlierRef.current) return;
    if (offlineRef.current) {
      notifyOfflineAction();
      return;
    }
    const targetConvId = conversationIdRef.current;
    const cursor = nextBeforeIdRef.current;
    if (targetConvId == null || cursor == null || !hasMoreMessagesRef.current) {
      return;
    }

    const requestEpoch = ++paginationEpochRef.current;
    captureTrigger();
    earlierAbortRef.current?.abort();
    const controller = new AbortController();
    earlierAbortRef.current = controller;
    loadingEarlierRef.current = true;
    setLoadingEarlier(true);
    setLoadEarlierError(false);

    try {
      const page = await api.conversation(targetConvId, {
        beforeId: cursor,
        signal: controller.signal,
      });
      if (
        !mountedRef.current ||
        paginationEpochRef.current !== requestEpoch ||
        conversationIdRef.current !== targetConvId
      ) {
        clearPendingTransition();
        return;
      }

      const el = scrollRef.current;
      if (el) {
        pendingPrependAnchorRef.current = {
          prevScrollHeight: el.scrollHeight,
          prevScrollTop: el.scrollTop,
        };
      }
      const historyNotices: HydrateConfirmationNotices = {
        inProgressNotice: t("chat.confirm.reconcilingInProgress"),
        expiredNotice: t("chat.confirm.reconcilingExpired"),
      };
      const earlierMessages = page.messages.map((m) => mapHistoryMessage(m, historyNotices));
      const nextHasMore = Boolean(page.has_more);
      setHasMoreMessages(nextHasMore);
      setNextBeforeId(page.next_before_id ?? null);
      if (earlierMessages.length > 0) {
        warmOverlayChunksForMessages(earlierMessages);
        messagesRef.current = [...earlierMessages, ...messagesRef.current];
        setMessages((prev) => [...earlierMessages, ...prev]);
        for (const { messageId, token } of collectReconcilingConfirmations(earlierMessages)) {
          void reconcileConfirmation(targetConvId, messageId, token);
        }
      }
      if (!nextHasMore) {
        scheduleFocus(messageLogRef);
      } else {
        clearPendingTransition();
      }
    } catch (err) {
      clearPendingTransition();
      if (
        isAbortError(err) ||
        !mountedRef.current ||
        paginationEpochRef.current !== requestEpoch ||
        conversationIdRef.current !== targetConvId
      ) {
        return;
      }
      setLoadEarlierError(true);
      announce(t("chat.loadEarlierFailed"), "polite");
    } finally {
      if (paginationEpochRef.current === requestEpoch) {
        if (earlierAbortRef.current === controller) {
          earlierAbortRef.current = null;
        }
        loadingEarlierRef.current = false;
        if (mountedRef.current) {
          setLoadingEarlier(false);
        }
      }
    }
  }, [announce, captureTrigger, clearPendingTransition, notifyOfflineAction, reconcileConfirmation, scheduleFocus, t]);

  useEffect(
    () => () => {
      loadingConversationIdRef.current = null;
      clearReconcilingConfirmations();
    },
    [clearReconcilingConfirmations],
  );

  // Re-fetch failed non-polling loaders after OfflineBanner Retry without
  // unmounting ChatPage or discarding unsent composer drafts.
  const pendingReconnectRef = useRef(false);

  const runReconnectRecovery = useCallback(() => {
    if (shouldLoadHistoryRef.current && !historyLoadedOkRef.current) {
      void loadHistory();
    }
    if (hasLoadedAlertsRef.current && !alertsLoadedOkRef.current) {
      void loadAlerts();
    }
    const currentLoadError = threadLoadErrorRef.current;
    const retryId =
      currentLoadError && currentLoadError.kind === "load_failed"
        ? currentLoadError.conversationId
        : undefined;
    if (retryId != null && !loadingConversationRef.current) {
      void openConversation(retryId);
    }
    for (const [token, entry] of Array.from(reconcilingConfirmationsRef.current.entries())) {
      if (entry.conversationId === conversationIdRef.current) {
        void reconcileConfirmation(entry.conversationId, entry.messageId, token);
      }
    }
  }, [loadHistory, loadAlerts, openConversation, reconcileConfirmation]);

  useEffect(() => {
    return subscribeApiTransport((event) => {
      if (event.type === "offline") {
        pendingReconnectRef.current = false;
        return;
      }
      if (event.type !== "reconnect") return;
      if (!activeRef.current) {
        pendingReconnectRef.current = true;
        return;
      }
      runReconnectRecovery();
    });
  }, [runReconnectRecovery]);

  useEffect(() => {
    if (!active || !pendingReconnectRef.current) return;
    pendingReconnectRef.current = false;
    runReconnectRecovery();
  }, [active, runReconnectRecovery]);

  // Synchronize URL `?chat=<id>` with active thread state across mount hydration,
  // browser Back/Forward (`POP`), PUSH deep-links (e.g. notification taps),
  // and non-`POP` tab switches back to `/`.
  useEffect(() => {
    if (!active) return;

    // Preserve router location.state handoffs (prompt, subtitleContext,
    // attachedStream) so the contextual handoff effect can consume them intact.
    if (hasContextualChatNavState(location.state) && lastHandledKeyRef.current !== location.key) {
      return;
    }

    const parsed = parseChatSearchParam(location.search);
    const activeLoadingEntry = loadingConversationIdRef.current;
    const isActivelyLoading =
      activeLoadingEntry !== null && isCurrentRequest(activeLoadingEntry.epoch);
    const currentLoadError = threadLoadErrorRef.current;
    const hasOpenThread =
      messagesRef.current.length > 0 ||
      (loadingConversationRef.current && isActivelyLoading) ||
      currentLoadError !== null;

    if (parsed.kind === "id") {
      const alreadyLoaded = conversationIdRef.current === parsed.id;
      const alreadyLoading = isActivelyLoading && activeLoadingEntry.id === parsed.id;
      const alreadyFailed = currentLoadError?.conversationId === parsed.id;
      if (!alreadyLoaded && !alreadyLoading && !alreadyFailed) {
        void openConversation(parsed.id);
      }
      return;
    }

    if (parsed.kind === "new") {
      if (!hasOpenThread && !isBusy()) {
        pushedChatEntryRef.current = false;
        navigate(
          { pathname: "/", search: buildChatSearch(location.search, null) },
          { replace: true },
        );
      } else if (hasOpenThread && conversationIdRef.current != null) {
        navigate(
          { pathname: "/", search: buildChatSearch(location.search, conversationIdRef.current) },
          { replace: true },
        );
      }
      return;
    }

    if (parsed.kind === "invalid") {
      if (navigationType === "POP" && hasOpenThread) {
        resetChatLocal();
      } else {
        pushedChatEntryRef.current = false;
      }
      navigate(
        { pathname: "/", search: buildChatSearch(location.search, null) },
        { replace: true },
      );
      return;
    }

    // parsed.kind === "none"
    if (navigationType === "POP" && hasOpenThread) {
      resetChatLocal();
    } else if (navigationType !== "POP" && hasOpenThread) {
      const restoreTarget =
        conversationIdRef.current ??
        (isActivelyLoading ? activeLoadingEntry.id : null) ??
        currentLoadError?.conversationId ??
        "new";
      pushedChatEntryRef.current = false;
      navigate(
        { pathname: "/", search: buildChatSearch(location.search, restoreTarget) },
        { replace: true },
      );
    }
  }, [
    active,
    navigationType,
    location.search,
    location.state,
    location.key,
    navigate,
    resetChatLocal,
    openConversation,
    isBusy,
    isCurrentRequest,
  ]);

  type PendingConversationDelete = {
    item: ChatHistoryItem;
    index: number;
    toastId: string;
    wasActive: boolean;
    previousMessages: ChatMessage[];
    previousConversationId: number | null;
    previousHasMoreMessages: boolean;
    previousNextBeforeId: number | null;
  };

  const commitConversationDelete = useCallback(
    async (pending: PendingConversationDelete, options: { keepalive: boolean }) => {
      await api.deleteConversation(pending.item.id, { keepalive: options.keepalive });
      if (!options.keepalive && mountedRef.current) {
        await loadHistory();
      }
    },
    [loadHistory],
  );

  const restoreDeletedConversation = useCallback(
    (pending: PendingConversationDelete) => {
      if (mountedRef.current) {
        setHistory((prev) => {
          if (prev.some((c) => c.id === pending.item.id)) return prev;
          const next = [...prev];
          next.splice(Math.min(pending.index, next.length), 0, pending.item);
          return next;
        });
        if (
          pending.wasActive &&
          conversationIdRef.current === null &&
          messagesRef.current.length === 0
        ) {
          conversationIdRef.current = pending.previousConversationId;
          setConversationId(pending.previousConversationId);
          setHasMoreMessages(pending.previousHasMoreMessages);
          setNextBeforeId(pending.previousNextBeforeId);
          setLoadEarlierError(false);
          setMessages(pending.previousMessages);
          if (pending.previousConversationId !== null) {
            syncChatUrl(pending.previousConversationId, { replace: true });
          }
        }
      }
    },
    [syncChatUrl],
  );

  const handleConversationDeleteError = useCallback(
    (pending: PendingConversationDelete) => {
      restoreDeletedConversation(pending);
      if (!hasPendingConversationDeleteRef.current()) {
        showToast({
          id: `delete-chat-${pending.item.id}-${Date.now()}`,
          type: "error",
          title: t("chat.deleteFailedTitle"),
          message: t("chat.deleteFailedMessage"),
        });
      }
    },
    [restoreDeletedConversation, showToast, t],
  );

  const handleConversationDeleteUndo = useCallback(
    (pending: PendingConversationDelete) => {
      restoreDeletedConversation(pending);
      dismissToast(pending.toastId);
    },
    [dismissToast, restoreDeletedConversation],
  );

  const handleConversationDeleteFlush = useCallback(
    (toastId: string) => {
      dismissToast(toastId);
    },
    [dismissToast],
  );

  const {
    schedule: scheduleConversationDelete,
    undo: undoConversationDeleteById,
    isHidden: isConversationHidden,
    hasPending: hasPendingConversationDelete,
  } = useUndoableDelete<number, PendingConversationDelete>({
    scope: "conversation",
    durationMs: UNDO_DELETE_DURATION_MS,
    commit: commitConversationDelete,
    onUndo: handleConversationDeleteUndo,
    onCommitError: handleConversationDeleteError,
    onFlush: handleConversationDeleteFlush,
  });
  isConversationHiddenRef.current = isConversationHidden;
  hasPendingConversationDeleteRef.current = hasPendingConversationDelete;

  const undoConversationDelete = useCallback(
    (id: number) => {
      undoConversationDeleteById(id);
    },
    [undoConversationDeleteById],
  );

  const removeConversation = useCallback(
    (id: number) => {
      if (offlineRef.current) {
        notifyOfflineAction();
        return;
      }
      const currentHistory = historyRef.current;
      const index = currentHistory.findIndex((c) => c.id === id);
      if (index === -1) return;
      const item = currentHistory[index];
      const wasActive =
        id === conversationIdRef.current || threadLoadErrorRef.current?.conversationId === id;
      const previousMessages = wasActive ? [...messagesRef.current] : [];
      const toastId = `undo-chat-${id}-${Date.now()}`;

      if (
        !scheduleConversationDelete(
          id,
          {
            item,
            index,
            toastId,
            wasActive,
            previousMessages,
            previousConversationId: wasActive ? id : null,
            previousHasMoreMessages: wasActive ? hasMoreMessagesRef.current : false,
            previousNextBeforeId: wasActive ? nextBeforeIdRef.current : null,
          },
          toastId,
        )
      ) {
        return;
      }

      setHistory((prev) => prev.filter((c) => c.id !== id));
      if (wasActive) startNewChat();

      showToast({
        id: toastId,
        type: "info",
        title: t("chat.deletedToastTitle"),
        message: item.title,
        durationMs: UNDO_DELETE_DURATION_MS,
        undoLabel: t("common.undo"),
        onUndo: () => undoConversationDelete(id),
      });
    },
    [notifyOfflineAction, scheduleConversationDelete, showToast, startNewChat, t, undoConversationDelete],
  );

  const resolveConfirmation = useCallback(
    async (messageId: string, token: string, ratingKey?: string) => {
      if (isBusy()) return;
      if (offlineRef.current) {
        notifyOfflineAction();
        return;
      }
      const target = messagesRef.current.find((m) => m.id === messageId);
      const targetConfirm = target?.confirmations?.find((c) => c.token === token);
      if (!targetConfirm) return;

      const snapshotConversationId = conversationIdRef.current;
      const snapshotThreadEpoch = threadEpochRef.current;
      const isStaleContext = () =>
        isConfirmationContextStale({
          mounted: mountedRef.current,
          snapshotConversationId,
          currentConversationId: conversationIdRef.current,
          isEpochCurrent: threadEpochRef.current === snapshotThreadEpoch,
        });

      setMessages((current) =>
        current.map((m) =>
          m.id === messageId
            ? {
                ...m,
                confirmations: (m.confirmations ?? []).map((c) =>
                  c.token === token
                    ? {
                        ...c,
                        state: "sending" as const,
                        errorCode: undefined,
                        errorText: undefined,
                      }
                    : c,
                ),
              }
            : m,
        ),
      );

      try {
        const result = await api.confirm(token, ratingKey, targetConfirm.kind);
        if (isStaleContext()) return;
        if (result.ok) {
          stopReconcilingToken(token);
          setMessages((current) =>
            current.map((m) =>
              m.id === messageId
                ? {
                    ...m,
                    confirmations: (m.confirmations ?? []).map((c) =>
                      c.token === token
                        ? {
                            ...c,
                            state: "resolved" as const,
                            outcome: result.message,
                            offerPush: Boolean(result.offer_push),
                            errorCode: undefined,
                            errorText: undefined,
                          }
                        : c,
                    ),
                  }
                : m,
            ),
          );
        } else if (result.in_progress) {
          const reconcilingUpdate = getReconcilingConfirmationUpdate({
            conversationId: snapshotConversationId,
            pollingOutcome: result.message || t("chat.confirm.reconcilingInProgress"),
            unavailableOutcome: t("chat.confirm.reconcilingUnavailable"),
          });
          setMessages((current) =>
            current.map((m) =>
              m.id === messageId
                ? {
                    ...m,
                    confirmations: (m.confirmations ?? []).map((c) =>
                      c.token === token
                        ? {
                            ...c,
                            state: reconcilingUpdate.state,
                            outcome: reconcilingUpdate.outcome,
                            reconcileExhausted: reconcilingUpdate.reconcileExhausted,
                            errorCode: undefined,
                            errorText: undefined,
                          }
                        : c,
                    ),
                  }
                : m,
            ),
          );
          if (reconcilingUpdate.shouldPoll && snapshotConversationId != null) {
            void reconcileConfirmation(snapshotConversationId, messageId, token);
          }
        } else {
          const retryable = result.retryable !== false;
          const errorText = resolveConfirmationErrorText(result, t);
          setMessages((current) =>
            current.map((m) =>
              m.id === messageId
                ? {
                    ...m,
                    confirmations: (m.confirmations ?? []).map((c) =>
                      c.token === token
                        ? retryable
                          ? {
                              ...c,
                              state: "pending" as const,
                              errorCode: undefined,
                              errorText,
                            }
                          : {
                              ...c,
                              state: "cancelled" as const,
                              outcome: t("chat.confirm.closed"),
                              errorCode: undefined,
                              errorText,
                            }
                        : c,
                    ),
                  }
                : m,
            ),
          );
        }
      } catch (err) {
        if (isAbortError(err) || isStaleContext()) return;
        if (isUncertainConfirmationError(err)) {
          const reconcilingUpdate = getReconcilingConfirmationUpdate({
            conversationId: snapshotConversationId,
            pollingOutcome:
              err instanceof RequestTimeoutError
                ? t("chat.confirm.reconcilingTimeout")
                : t("chat.confirm.reconcilingOffline"),
            unavailableOutcome: t("chat.confirm.reconcilingUnavailable"),
          });
          setMessages((current) =>
            current.map((m) =>
              m.id === messageId
                ? {
                    ...m,
                    confirmations: (m.confirmations ?? []).map((c) =>
                      c.token === token
                        ? {
                            ...c,
                            state: reconcilingUpdate.state,
                            outcome: reconcilingUpdate.outcome,
                            reconcileExhausted: reconcilingUpdate.reconcileExhausted,
                            errorCode: undefined,
                            errorText: undefined,
                          }
                        : c,
                    ),
                  }
                : m,
            ),
          );
          if (reconcilingUpdate.shouldPoll && snapshotConversationId != null) {
            void reconcileConfirmation(snapshotConversationId, messageId, token);
          }
          return;
        }
        const classifiedCode = classifyChatActionError(err, {
          fallbackCode: "assistant_error",
        });
        const resolvedErrorText =
          classifiedCode === "unauthorized"
            ? undefined
            : resolveConfirmationApiErrorMessage(err, t, targetConfirm.kind);
        setMessages((current) =>
          current.map((m) =>
            m.id === messageId
              ? {
                  ...m,
                  confirmations: (m.confirmations ?? []).map((c) =>
                    c.token === token
                      ? {
                          ...c,
                          state: "pending" as const,
                          errorCode: classifiedCode,
                          errorText: resolvedErrorText,
                        }
                      : c,
                  ),
                }
              : m,
          ),
        );
      }
    },
    [isBusy, notifyOfflineAction, reconcileConfirmation, stopReconcilingToken, t],
  );

  const checkConfirmationStatus = useCallback(
    (messageId: string, token: string) => {
      if (offlineRef.current) {
        notifyOfflineAction();
        return;
      }
      const convId = conversationIdRef.current;
      if (convId == null) {
        stopReconcilingToken(token);
        setMessages((current) =>
          current.map((m) =>
            m.id === messageId
              ? {
                  ...m,
                  confirmations: (m.confirmations ?? []).map((c) =>
                    c.token === token && c.state === "reconciling"
                      ? {
                          ...c,
                          reconcileExhausted: true,
                          outcome: t("chat.confirm.reconcilingUnavailable"),
                        }
                      : c,
                  ),
                }
              : m,
          ),
        );
        return;
      }
      setMessages((current) =>
        current.map((m) =>
          m.id === messageId
            ? {
                ...m,
                confirmations: (m.confirmations ?? []).map((c) =>
                  c.token === token && c.reconcileExhausted
                    ? {
                        ...c,
                        reconcileExhausted: false,
                        outcome: t("chat.confirm.reconcilingTimeout"),
                      }
                    : c,
                ),
              }
            : m,
        ),
      );
      void reconcileConfirmation(convId, messageId, token);
    },
    [notifyOfflineAction, reconcileConfirmation, stopReconcilingToken, t],
  );

  const cancelConfirmation = useCallback(
    async (messageId: string, token: string) => {
      if (isBusy()) return;
      if (offlineRef.current) {
        notifyOfflineAction();
        return;
      }
      const snapshotConversationId = conversationIdRef.current;
      const snapshotEpoch = getRequestEpoch();
      stopReconcilingToken(token);
      setMessages((current) =>
      current.map((m) =>
        m.id === messageId
          ? {
              ...m,
              confirmations: (m.confirmations ?? []).map((c) =>
                c.token === token
                  ? {
                      ...c,
                      state: "cancelled" as const,
                      reconcileExhausted: false,
                      errorCode: undefined,
                      errorText: undefined,
                    }
                  : c,
              ),
            }
          : m,
      ),
    );
    try {
      const res = await api.cancelChatConfirmation(token);
      if (
        isConfirmationContextStale({
          mounted: mountedRef.current,
          snapshotConversationId,
          currentConversationId: conversationIdRef.current,
          isEpochCurrent: isCurrentRequest(snapshotEpoch),
        })
      ) {
        return;
      }
      if (res.message) {
        setMessages((current) =>
          current.map((m) =>
            m.id === messageId
              ? {
                  ...m,
                  confirmations: (m.confirmations ?? []).map((c) =>
                    c.token === token
                      ? {
                          ...c,
                          state: "cancelled" as const,
                          outcome: res.message,
                          reconcileExhausted: false,
                          errorCode: undefined,
                          errorText: undefined,
                        }
                      : c,
                  ),
                }
              : m,
          ),
        );
      }
    } catch {
      /* keep local cancelled state so the card stays dismissed */
    }
  }, [getRequestEpoch, isBusy, isCurrentRequest, notifyOfflineAction, stopReconcilingToken]);

  const isLandingVisible =
    !loadingConversation && threadLoadError === null && messages.length === 0;
  useEffect(() => {
    if (!isLandingVisible || pendingDraftRef.current == null) return;
    if (!landingComposerRef.current) return;
    const draft = pendingDraftRef.current;
    pendingDraftRef.current = null;
    landingComposerRef.current.setDraft(draft);
  }, [isLandingVisible]);

  // Handle incoming contextual navigation state (prompt, subtitleContext, attachedStream).
  // Contextual jumps from other pages always start a clean new conversation.
  useEffect(() => {
    if (!active) return;

    const state = location.state as {
      prompt?: string;
      attachedStream?: PlaybackSession;
      subtitleRequestId?: number;
      subtitleContext?: Record<string, unknown>;
    } | null;

    if (!state || lastHandledKeyRef.current === location.key) return;
    const hasContextualState = Boolean(
      state.prompt || state.subtitleContext || state.attachedStream,
    );
    if (!hasContextualState) return;

    lastHandledKeyRef.current = location.key;

    if (state.attachedStream) {
      externalStreamHandoffRef.current = true;
      setAttachedStream(state.attachedStream);
      userDetachedRef.current = false;
    } else if (state.prompt || state.subtitleContext) {
      externalStreamHandoffRef.current = false;
      setAttachedStream(null);
      userDetachedRef.current = false;
    }

    const subtitleDraftContext =
      state.subtitleRequestId != null || state.subtitleContext != null
        ? {
            subtitleRequestId: state.subtitleRequestId ?? null,
            context: state.subtitleContext ?? null,
          }
        : null;

    if (state.prompt) {
      if (offlineRef.current) {
        resetChatLocal();
        pendingSubtitleContextRef.current = subtitleDraftContext;
        if (landingComposerRef.current) {
          pendingDraftRef.current = null;
          landingComposerRef.current.setDraft(state.prompt);
        } else {
          pendingDraftRef.current = state.prompt;
        }
        clearNavState();
        showToast({
          id: `offline-draft-${Date.now()}`,
          type: "info",
          title: t("chat.offlineDraftTitle"),
          message: t("chat.offlineDraftMessage"),
        });
        return;
      }
      pendingSubtitleContextRef.current = null;
      pendingDraftRef.current = null;
      clearNavState();
      void send(state.prompt, state.attachedStream ?? null, subtitleDraftContext ?? undefined, {
        forceNewConversation: true,
      });
      return;
    }

    // Arrived with attachedStream or subtitleContext only (no immediate prompt)
    resetChatLocal();
    pendingSubtitleContextRef.current = subtitleDraftContext;
    clearNavState();
  }, [
    active,
    location.key,
    location.state,
    send,
    resetChatLocal,
    clearNavState,
    showToast,
    t,
  ]);

  const handleReportSubmitted = useCallback(
    (result: ReportIssueResult) => {
      if (
        conversationIdRef.current != null &&
        result.conversation_id === conversationIdRef.current &&
        result.message
      ) {
        scrollFollowRef.current = requestFollowState(scrollFollowRef.current);
        setMessages((current) => [
          ...current,
          {
            id: nextId(),
            role: "assistant",
            content: result.message,
            tools: [],
          },
        ]);
        if (shouldLoadHistoryRef.current) {
          void loadHistory();
        }
      }
    },
    [loadHistory],
  );

  const openChatReportSheet = useCallback(
    (summaryOverride?: string) => {
      if (offlineRef.current) {
        notifyOfflineAction();
        return;
      }
      let initialSummary = summaryOverride;
      if (initialSummary === undefined) {
        if (conversationIdRef.current != null) {
          const lastUserMsg = [...messagesRef.current]
            .reverse()
            .find((m) => m.role === "user");
          initialSummary = lastUserMsg?.content.trim() ?? "";
        } else {
          initialSummary = "";
        }
      }
      openReportIssue({
        initialSummary,
        conversationId: conversationIdRef.current,
        fallbackSession: activeSessionRef.current,
        onSubmitted: handleReportSubmitted,
      });
    },
    [handleReportSubmitted, notifyOfflineAction, openReportIssue],
  );

  const handleSelectOption = useCallback(
    (option: ChatOption, resolvedIntent: ResolvedChipIntent) => {
      const prompt = typeof option === "string" ? option : option.prompt || option.label;
      if (resolvedIntent === "other") {
        threadComposerRef.current?.focus();
      } else if (resolvedIntent === "escalate") {
        const lastUserMsg = [...messagesRef.current]
          .reverse()
          .find((m) => m.role === "user");
        const issueSummary = resolveEscalationPrompt(option, lastUserMsg?.content);
        openChatReportSheet(issueSummary);
      } else {
        void send(prompt);
      }
    },
    [openChatReportSheet, send],
  );

  const handleWidgetActionPrompt = useCallback(
    (prompt: string) => {
      void send(prompt);
    },
    [send],
  );

  const handleWidgetEscalate = useCallback(
    (summary: string) => {
      openChatReportSheet(summary);
    },
    [openChatReportSheet],
  );

  const handleRetryMessage = useCallback(
    (message: ChatMessage) => {
      if (isBusy()) return;
      if (message.retryPayload) {
        const rp = message.retryPayload;
        void send(rp.text, rp.stream, rp.options, {
          retryMessageId: message.id,
          imagePreviewUrl: rp.imagePreviewUrl,
          imageWidth: rp.imageWidth,
          imageHeight: rp.imageHeight,
        });
      }
    },
    [isBusy, send],
  );

  const retryHistory = useCallback(() => {
    void loadHistory({ force: true });
  }, [loadHistory]);

  // Loads History the first time it is needed and freshens it on later opens
  // (from cache while that is recent). A failed load always goes to the network.
  const refreshHistory = useCallback(() => {
    if (historyLoadingRef.current) return;
    const retrying = hasLoadedHistoryRef.current && !historyLoadedOkRef.current;
    hasLoadedHistoryRef.current = true;
    void loadHistory(retrying ? { force: true } : undefined);
  }, [loadHistory]);

  const openHistory = useCallback(() => {
    setHasOpenedHistory(true);
    setShowHistory(true);
    refreshHistory();
  }, [refreshHistory]);

  const closeHistory = useCallback(() => setShowHistory(false), []);

  // Swiping right on the chat pulls History out from the left: the chat is
  // the first tab, so there is no tab to its left to move to instead.
  const historySwipe = useMemo<TabSwipeLeadingHandler>(
    () => ({
      start: () => {
        pendingHistoryDragRef.current = 0;
        setHasOpenedHistory(true);
        setHistoryPeeking(true);
        refreshHistory();
      },
      move: (dx) => {
        pendingHistoryDragRef.current = dx;
        historyDrawerRef.current?.dragTo(dx);
      },
      end: (commit) => {
        pendingHistoryDragRef.current = null;
        if (commit) {
          setShowHistory(true);
          if (!historyLoadedOkRef.current) refreshHistory();
        }
        setHistoryPeeking(false);
      },
    }),
    [refreshHistory],
  );
  useTabSwipeLeading(active ? historySwipe : null);
  const handleAttachImageClick = useCallback(() => {
    if (offlineRef.current) {
      notifyOfflineAction();
      return;
    }
    if (isBusy()) return;
    fileInputRef.current?.click();
  }, [isBusy, notifyOfflineAction]);
  const handleDetachStream = useCallback(() => {
    externalStreamHandoffRef.current = false;
    userDetachedRef.current = true;
    attachedStreamRef.current = null;
    setAttachedStream(null);
  }, []);
  const handleToggleStream = useCallback(() => {
    if (attachedStreamRef.current) {
      externalStreamHandoffRef.current = false;
      userDetachedRef.current = true;
      attachedStreamRef.current = null;
      setAttachedStream(null);
    } else if (activeSessionRef.current) {
      externalStreamHandoffRef.current = false;
      userDetachedRef.current = false;
      attachedStreamRef.current = activeSessionRef.current;
      setAttachedStream(activeSessionRef.current);
    }
  }, []);
  const handleLandingBlur = useCallback(() => {
    scrollElementTo(scrollRef.current, { top: 0 });
    scrollElementTo(landingScrollRef.current, { top: 0 });
  }, []);
  const updateLandingScrollCue = useCallback(() => {
    if (isSmUp || !activeRef.current) {
      setShowLandingScrollCue(false);
      return;
    }
    const el = landingScrollRef.current;
    if (!el || el.clientHeight <= 0 || el.scrollTop > 8) {
      setShowLandingScrollCue(false);
      return;
    }
    const stack = el.firstElementChild;
    let hasUnseenBelow = el.scrollHeight - el.clientHeight - el.scrollTop > 48;
    if (stack && stack.children.length > 0) {
      const containerBottom = el.getBoundingClientRect().bottom;
      let maxChildBottom = 0;
      for (let i = 0; i < stack.children.length; i += 1) {
        const rect = stack.children[i].getBoundingClientRect();
        if (rect.height > 0 && rect.bottom > maxChildBottom) {
          maxChildBottom = rect.bottom;
        }
      }
      if (maxChildBottom > 0) {
        hasUnseenBelow = maxChildBottom > containerBottom + 4;
      }
    }
    setShowLandingScrollCue((prev) => (prev === hasUnseenBelow ? prev : hasUnseenBelow));
  }, [isSmUp]);
  const isLandingView = !loadingConversation && threadLoadError === null && messages.length === 0;
  useEffect(() => {
    if (!active || isSmUp || !isLandingView) {
      setShowLandingScrollCue(false);
      return;
    }
    const el = landingScrollRef.current;
    if (!el) return;

    let rafId: number | null = null;
    const schedule = () => {
      if (typeof requestAnimationFrame === "undefined") {
        updateLandingScrollCue();
        return;
      }
      if (rafId !== null) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        updateLandingScrollCue();
      });
    };

    schedule();
    const cleanups: Array<() => void> = [];
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", schedule);
      cleanups.push(() => window.removeEventListener("resize", schedule));
    } else {
      const ro = new ResizeObserver(schedule);
      ro.observe(el);
      if (el.firstElementChild) ro.observe(el.firstElementChild);
      cleanups.push(() => ro.disconnect());
    }
    if (typeof MutationObserver !== "undefined") {
      const mo = new MutationObserver(schedule);
      mo.observe(el, { childList: true, subtree: true, characterData: true });
      cleanups.push(() => mo.disconnect());
    }
    let cancelled = false;
    if (typeof document !== "undefined" && document.fonts?.ready) {
      void document.fonts.ready.then(() => {
        if (!cancelled) schedule();
      });
    }
    return () => {
      cancelled = true;
      if (rafId !== null && typeof cancelAnimationFrame !== "undefined") {
        cancelAnimationFrame(rafId);
      }
      for (const cleanup of cleanups) cleanup();
    };
  }, [
    active,
    isSmUp,
    isLandingView,
    activeSession,
    activeDownloads.length,
    ownerReply,
    checkup,
    showPWABanner,
    lang,
    updateLandingScrollCue,
  ]);
  const handleScrollLandingMore = useCallback(() => {
    const el = landingScrollRef.current;
    if (!el) return;
    const delta = Math.max(180, Math.round(el.clientHeight * 0.7));
    scrollElementTo(el, {
      top: el.scrollTop + delta,
      behavior: getScrollBehavior(),
    });
  }, []);
  const handleLandingContextScroll = useCallback(
    (event: React.UIEvent<HTMLDivElement>) => {
      if (!activeRef.current) return;
      const nextAtTop = event.currentTarget.scrollTop < 4;
      setAtTop((prev) => (prev === nextAtTop ? prev : nextAtTop));
      updateLandingScrollCue();
    },
    [updateLandingScrollCue],
  );
  const handleStatusCardAsk = useCallback(
    (prompt: string, stream?: PlaybackSession | null) => {
      const streamOverride = resolveStatusCardAskStream(stream);
      if (streamOverride) {
        externalStreamHandoffRef.current = false;
        userDetachedRef.current = false;
        attachedStreamRef.current = streamOverride;
        setAttachedStream(streamOverride);
      }
      void send(prompt, streamOverride);
    },
    [send],
  );
  const handleComposerSubmit = useCallback(
    (text: string) => {
      const savedSubtitleCtx = pendingSubtitleContextRef.current;
      if (!offlineRef.current && savedSubtitleCtx) {
        pendingSubtitleContextRef.current = null;
      }
      void send(text, undefined, savedSubtitleCtx ?? undefined);
    },
    [send],
  );
  const handleRemovePendingImage = useCallback(() => setPendingImage(null), []);
  const handleDismissImageError = useCallback(() => setImageError(null), []);

  let lastAssistantIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "assistant") {
      lastAssistantIdx = i;
      break;
    }
  }
  const { phase: stagePhase, invokeKey: stageInvokeKey } = useChatStagePhase(
    busy,
    lastAssistantIdx >= 0 && messages[lastAssistantIdx].content.trim().length > 0,
  );
  const stageActive = stagePhase === "thinking" || stagePhase === "answering";

  const prevResolvedApprovalIdsRef = useRef<Set<string>>(new Set());
  const resolvedApprovalIds = useMemo(() => {
    const next = buildResolvedApprovalIdsSet(messages, prevResolvedApprovalIdsRef.current);
    prevResolvedApprovalIdsRef.current = next;
    return next;
  }, [messages]);

  const prevResolvedEscalationsRef = useRef<Map<string, ResolvedEscalationState>>(new Map());
  const resolvedEscalations = useMemo(() => {
    const next = buildResolvedEscalationsMap(messages, prevResolvedEscalationsRef.current);
    prevResolvedEscalationsRef.current = next;
    return next;
  }, [messages]);

  // Three quick starts under the question. Everything else the person says
  // in their own words: the old four-row menu asked them to read and choose
  // before they had said anything.
  const isHomeVisible = !loadingConversation && threadLoadError === null && messages.length === 0;
  const canStartNewChat = !isHomeVisible;

  // A composer that unmounts or is hidden while focused never reports a blur.
  useEffect(() => {
    if (!active || !isHomeVisible) setLandingComposerFocused(false);
  }, [active, isHomeVisible]);

  // The page stays mounted behind other routes. `inert` keeps it out of reach
  // and tells closing dialogs not to hand focus back to a hidden control.
  const pageRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (pageRef.current) pageRef.current.inert = !active;
  }, [active]);

  const { quickAsks, greeting } = useChatHomePrompts({
    isHomeVisible,
    lang,
    ownerName,
    username: user?.username || "",
    t,
  });

  return (
    <div
      ref={pageRef}
      aria-hidden={active ? undefined : true}
      className="relative isolate flex h-full min-h-0 flex-1 flex-col overflow-hidden"
    >
      <ChatStage phase={stagePhase} invokeKey={stageInvokeKey} active={active} />
      {/* On phones and tablets, History and New chat live in the NavBar so the
          composer gets the full horizontal width (especially while a Plex stream
          is attached or the soft keyboard is open). On desktop (`lg`+), the
          sidebar hosts both actions and these BarButtons stay hidden. */}
      <ChatNavBar
        atTop={atTop}
        canStartNewChat={canStartNewChat}
        openHistory={openHistory}
        startNewChat={startNewChat}
      />

      {/* Conversation history lives in the desktop sidebar rather than behind
          a button — on a wide screen there is room for it to simply be there. */}
      {active && (
        <ChatHistorySidebar
          history={history}
          loading={historyLoading}
          error={historyError}
          offline={offline}
          onRetry={retryHistory}
          conversationId={conversationId}
          lang={lang}
          onNewChat={startNewChat}
          onOpenConversation={openConversation}
          onRemoveConversation={removeConversation}
        />
      )}

      {/* History drawer shell (phones and tablets): mounted eagerly so the
          very first right swipe tracks the finger at 60fps; the closed shell
          renders null and adds zero DOM nodes, while the inner list chunk
          loads lazily inside. */}
      {active && !isDesktop && (
        <ChatHistoryDrawer
          attachHistoryDrawer={attachHistoryDrawer}
          showHistory={active && showHistory}
          historyPeeking={active && historyPeeking}
          hasOpenedHistory={hasOpenedHistory}
          closeHistory={closeHistory}
          history={history}
          historyLoading={historyLoading}
          historyError={historyError}
          offline={offline}
          retryHistory={retryHistory}
          conversationId={conversationId}
          lang={lang}
          startNewChat={startNewChat}
          openConversation={openConversation}
          removeConversation={removeConversation}
        />
      )}

      <div role="status" aria-live="polite" aria-atomic="true" className="sr-only">
        {liveAnnouncement}
      </div>

      <input
        ref={fileInputRef}
        type="file"
        accept="image/jpeg,image/png,image/webp"
        className="sr-only"
        tabIndex={-1}
        aria-hidden="true"
        disabled={offline || busy}
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file) void attachImageFile(file);
        }}
      />

      {/* Conversation */}
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        className={
          !loadingConversation && threadLoadError === null && messages.length === 0
            ? "flex min-h-0 flex-1 flex-col overflow-hidden sm:touch-pan-y sm:overflow-y-auto sm:overflow-x-hidden sm:overscroll-contain sm:[-webkit-overflow-scrolling:touch]"
            : "min-h-0 flex-1 touch-pan-y overflow-y-auto overflow-x-hidden overscroll-contain [-webkit-overflow-scrolling:touch]"
        }
      >
        <div
          className={
            !loadingConversation && threadLoadError === null && messages.length === 0
              ? "flex min-h-0 flex-1 flex-col sm:mx-auto sm:min-h-full sm:w-full sm:max-w-3xl sm:flex-none sm:justify-center sm:gap-7 sm:px-6 sm:pb-6 sm:pt-4 lg:px-8"
              : "mx-auto flex min-h-full w-full max-w-3xl flex-col px-5 pb-6 pt-2 sm:px-6 lg:px-8"
          }
        >
          {loadingConversation ? (
            <ChatThreadSkeleton />
          ) : threadLoadError !== null ? (
            <ThreadLoadRecoveryCard
              error={threadLoadError}
              offline={offline}
              onRetry={openConversation}
              onNewChat={startNewChat}
            />
          ) : messages.length === 0 ? (
            <>
              <div
                ref={landingScrollRef}
                onScroll={handleLandingContextScroll}
                className="min-h-0 flex-1 touch-pan-y overflow-y-auto overflow-x-hidden overscroll-contain [-webkit-overflow-scrolling:touch] sm:flex-none sm:overflow-visible"
              >
                <div className="mx-auto flex w-full max-w-3xl flex-col gap-2.5 px-4 pb-9 pt-0.5 sm:gap-7 sm:px-0 sm:pb-0 sm:pt-0">
                  <div className={`min-w-0 px-0.5 ${landingComposerFocused ? "hidden sm:block" : ""}`}>
                    <p className="break-words [overflow-wrap:anywhere] text-subhead text-label-2 sm:text-body">{greeting}</p>
                    <h2 className="headline-gradient mt-0.5 break-words [overflow-wrap:anywhere] text-[calc(30px*var(--dt,1))] font-bold leading-[1.15] tracking-[-0.026em] sm:mt-1.5 sm:text-large md:text-[calc(44px*var(--dt,1))]">
                      {t("home.question")}
                    </h2>
                  </div>

                  {/* Phones: one strip with the most urgent notice, the rest in a sheet. */}
                  <MobileChatNoticeSlot
                    active={active}
                    hidden={landingComposerFocused}
                    streamMaintenance={streamMaintenance}
                    ownerReply={ownerReply}
                    ownerName={ownerName}
                    attentionCount={adminAttentionCount}
                    session={activeSession}
                    downloads={activeDownloads}
                    checkup={checkup}
                    showInstall={showPWABanner}
                    renderStatusCard={(part) => (
                      <StatusCard
                        session={part === "session" ? activeSession : null}
                        downloads={part === "downloads" ? activeDownloads : []}
                        offline={offline}
                        snapshotSavedAt={offline ? telemetrySavedAt : null}
                        lang={lang}
                        onAsk={handleStatusCardAsk}
                      />
                    )}
                    onDismissReply={handleDismissOwnerReply}
                    onDismissCheckup={handleDismissCheckup}
                    onDismissInstall={handleDismissInstall}
                  />

                  {/* Wider screens have room for every card. */}
                  <div className="hidden sm:contents">
                    {/* What is happening right now, if anything — small, and only
                        when there is something to say. */}
                    {activeSession || activeDownloads.length > 0 ? (
                      <StatusCard
                        session={activeSession}
                        downloads={activeDownloads}
                        streamMaintenance={streamMaintenance}
                        offline={offline}
                        snapshotSavedAt={offline ? telemetrySavedAt : null}
                        lang={lang}
                        onAsk={handleStatusCardAsk}
                      />
                    ) : streamMaintenance ? (
                      <p
                        role="status"
                        className="flex items-center gap-2 text-subhead text-warning"
                      >
                        <WrenchIcon className="h-4 w-4 shrink-0" />
                        <span>{t("home.streamTelemetryMaintenance")}</span>
                      </p>
                    ) : offline ? (
                      <p className="flex items-center gap-2 text-subhead text-label-2">
                        <span className="h-[7px] w-[7px] rounded-full bg-label-3" />
                        {t("common.offlineBanner")}
                      </p>
                    ) : (
                      <p className="flex items-center gap-2 text-subhead text-label-2">
                        <span className="h-[7px] w-[7px] rounded-full bg-positive" />
                        {t("home.readyToHelp", {
                          defaultValue: lang === "el" ? "Έτοιμος να βοηθήσω" : "Ready to help",
                        })}
                      </p>
                    )}

                    {(ownerReply || checkup) && (
                      <div className="hidden sm:flex sm:flex-col sm:gap-3">
                        {ownerReply && (
                          <OwnerReplyNoticeCard
                            ownerReply={ownerReply}
                            ownerName={ownerName}
                            onDismiss={handleDismissOwnerReply}
                          />
                        )}

                        {checkup && (
                          <PlaybackCheckupNoticeCard
                            checkup={checkup}
                            onDismiss={handleDismissCheckup}
                          />
                        )}
                      </div>
                    )}

                    {showPWABanner && (
                      <ChunkErrorBoundary variant="silent" onRetry={PWAInstallBanner.reset}>
                        <Suspense fallback={null}>
                          <PWAInstallBanner active={active} />
                        </Suspense>
                      </ChunkErrorBoundary>
                    )}
                  </div>
                </div>
              </div>

              <div
                className="relative z-10 shrink-0 touch-none select-none overscroll-none bg-canvas/95 px-4 pt-1.5 sm:static sm:z-auto sm:touch-auto sm:select-auto sm:bg-transparent sm:px-0 sm:pt-0"
                style={{ paddingBottom: "max(var(--tabbar-space), 12px)" }}
              >
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-x-0 -top-7 h-7 bg-gradient-to-t from-canvas/95 to-transparent sm:hidden"
                />
                {showLandingScrollCue && !isSmUp && !landingComposerFocused && (
                  <div className="pointer-events-none absolute inset-x-0 -top-8 z-10 flex justify-center sm:hidden">
                    <button
                      type="button"
                      onClick={handleScrollLandingMore}
                      aria-label={t("home.scrollMore")}
                      data-landing-scroll-cue=""
                      className="pointer-events-auto flex min-h-[44px] min-w-[44px] items-center justify-center rounded-full text-label-2 transition-[transform,color] hover:text-label active:scale-95"
                    >
                      <span className="flex h-6 w-9 items-center justify-center rounded-full border border-white/10 bg-surface-solid/90 shadow-sm">
                        <ChevronDown className="h-3.5 w-3.5" />
                      </span>
                    </button>
                  </div>
                )}
                <div className="mx-auto flex w-full max-w-3xl flex-col gap-2 sm:gap-4">
                  <ImageAttachmentPreview
                    image={pendingImage}
                    error={imageError}
                    onRemove={handleRemovePendingImage}
                    onDismissError={handleDismissImageError}
                    lang={lang}
                  />
                  <div className="flex flex-col gap-1.5 sm:gap-2">
                    {attachedStream && (
                      <AttachedStreamBar
                        attachedStream={attachedStream}
                        onDetach={handleDetachStream}
                        className="px-2"
                      />
                    )}
                    <div className="min-w-0">
                      <ChatComposer
                        ref={landingComposerRef}
                        variant="landing"
                        offline={offline}
                        hasPendingImage={Boolean(pendingImage)}
                        attachedStream={attachedStream}
                        activeSession={activeSession}
                        onToggleStream={handleToggleStream}
                        onAttachImageClick={handleAttachImageClick}
                        onPaste={handlePaste}
                        onSubmit={handleComposerSubmit}
                        onBlur={handleLandingBlur}
                        onFocusChange={setLandingComposerFocused}
                        lang={lang}
                      />
                    </div>
                  </div>

                  {(!offline || isSmUp) && (
                    <ScrollFadeStrip
                      bleed="dock"
                      data-horizontal-scroll=""
                      className="chat-landing-chips"
                      scrollClassName="flex-nowrap !touch-pan-x items-center overscroll-x-contain [-webkit-overflow-scrolling:touch] sm:mt-0 sm:flex-wrap sm:justify-start sm:gap-2.5 sm:overflow-visible sm:py-0 sm:!touch-auto"
                      data-no-tab-swipe=""
                    >
                      {quickAsks.map(({ key, label, prompt, stream }) => (
                        <button
                          key={key}
                          type="button"
                          disabled={offline}
                          onClick={() => {
                            if (offline) return;
                            const streamOverride = resolveQuickAskStream(stream, activeSession);
                            if (streamOverride) {
                              externalStreamHandoffRef.current = false;
                              userDetachedRef.current = false;
                              attachedStreamRef.current = streamOverride;
                              setAttachedStream(streamOverride);
                            }
                            void send(prompt, streamOverride);
                          }}
                          className={`inline-flex min-h-[44px] min-w-[44px] max-w-full shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-3.5 py-2 text-footnote font-medium transition-[transform,background-color,opacity] duration-500 ease-spring active:scale-95 disabled:opacity-45 sm:px-4 sm:py-2.5 sm:text-subhead ${
                            key === "owner"
                              ? "bg-accent/[0.14] text-accent-text shadow-[inset_0_0_0_1px_rgb(235_166_118/0.28)] hover:bg-accent/[0.2]"
                              : "bg-surface-2 text-label shadow-[inset_0_0.5px_0_rgb(255_255_255/0.12),inset_0_0_0_1px_rgb(255_255_255/0.08)] hover:bg-surface-3 disabled:hover:bg-surface-2"
                          }`}
                        >
                          {key === "stuck" && (
                            <WrenchIcon className="h-4 w-4 shrink-0 text-accent-text/90" />
                          )}
                          {key === "subs" && (
                            <SubtitlesIcon className="h-4 w-4 shrink-0 text-accent-text/90" />
                          )}
                          {key === "request" && (
                            <FilmIcon className="h-4 w-4 shrink-0 text-accent-text/90" />
                          )}
                          {key === "owner" && <SendIcon className="h-4 w-4 shrink-0" />}
                          <span className="truncate">{label}</span>
                        </button>
                      ))}
                    </ScrollFadeStrip>
                  )}
                </div>
              </div>
            </>
          ) : (
            <ChatBusyContext.Provider value={busy}>
              <div
                ref={messageLogRef}
                role="log"
                aria-live="off"
                tabIndex={-1}
                aria-label={t("chat.transcriptAria", {
                  defaultValue: lang === "el" ? "Μηνύματα συνομιλίας" : "Chat messages",
                })}
                className="space-y-6 pb-2 pt-3 focus:outline-none"
              >
              {hasMoreMessages && (
                <div className="flex flex-col items-center gap-2 pb-1">
                  {loadEarlierError && (
                    <p className="text-center text-caption text-danger-text">
                      {t("chat.loadEarlierFailed")}
                    </p>
                  )}
                  <button
                    type="button"
                    disabled={loadingEarlier || offline}
                    aria-busy={loadingEarlier}
                    aria-label={
                      offline
                        ? `${loadEarlierError ? t("chat.retryLoadEarlier") : t("chat.loadEarlier")} — ${t("common.offlineBanner")}`
                        : undefined
                    }
                    onClick={() => void loadEarlierMessages()}
                    className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-full bg-surface-2 px-4 py-2 text-footnote font-medium text-label shadow-[inset_0_0.5px_0_rgb(255_255_255/0.12),inset_0_0_0_1px_rgb(255_255_255/0.08)] backdrop-blur-md transition-[transform,background-color,opacity] duration-300 ease-spring hover:bg-surface-3 active:scale-95 disabled:pointer-events-none disabled:opacity-45"
                  >
                    {loadingEarlier ? (
                      <>
                        <Spinner className="h-4 w-4 text-accent-text" />
                        <span>{t("chat.loadingEarlier")}</span>
                      </>
                    ) : (
                      <>
                        <ArrowUpIcon className="h-4 w-4 text-label-2" />
                        <span>
                          {loadEarlierError
                            ? t("chat.retryLoadEarlier")
                            : t("chat.loadEarlier")}
                        </span>
                      </>
                    )}
                  </button>
                </div>
              )}
              {messages.map((message, idx) => (
                <MessageBubble
                  key={message.id}
                  message={message}
                  username={user?.username ?? ""}
                  ownerName={ownerName}
                  attachedStreamContext={
                    message.role === "assistant" && idx > 0
                      ? messages[idx - 1]?.attachedStream
                      : undefined
                  }
                  isLatestAssistant={idx === lastAssistantIdx}
                  onConfirm={resolveConfirmation}
                  onCancel={cancelConfirmation}
                  onCheckConfirmationStatus={checkConfirmationStatus}
                  onSelectOption={handleSelectOption}
                  onActionPrompt={handleWidgetActionPrompt}
                  onEscalate={handleWidgetEscalate}
                  onRetry={handleRetryMessage}
                  canRequest={canRequestMedia}
                  resolvedApprovalIds={
                    message.widgets?.some((w) => w.kind === "admin_approvals")
                      ? resolvedApprovalIds
                      : undefined
                  }
                  resolvedEscalations={
                    message.widgets?.some((w) => w.kind === "admin_escalations")
                      ? resolvedEscalations
                      : undefined
                  }
                  isBusy={
                    busy &&
                    (idx === lastAssistantIdx ||
                      Boolean(message.confirmations?.some((c) => c.state === "pending")))
                  }
                  offline={offline}
                />
              ))}
              </div>
            </ChatBusyContext.Provider>
          )}
        </div>
      </div>

      {/* Composer. Leaves room below for the floating tab bar, or sits right on
          the keyboard while typing (see --tabbar-space in index.css). On the
          home screen the question field above takes its place. `touch-none`
          stops drags on the bar from chaining into viewport or shell scroll. */}
      <div
        className={`relative z-10 shrink-0 touch-none select-none overscroll-none px-4 pt-2 transition-colors duration-[1600ms] sm:px-6 lg:px-8 ${
          stageActive ? "bg-transparent" : "bg-canvas/95"
        } ${(!loadingConversation && messages.length === 0) || threadLoadError !== null ? "hidden" : ""}`}
        style={{ paddingBottom: "max(var(--tabbar-space), 16px)" }}
      >
        {/* While the stage glows, the bar goes clear so the light runs
            unbroken behind the composer instead of stopping at a seam. */}
        <div
          aria-hidden="true"
          className={`pointer-events-none absolute inset-x-0 -top-7 h-7 bg-gradient-to-t from-canvas/95 to-transparent transition-opacity duration-[1600ms] ${
            stageActive ? "opacity-0" : "opacity-100"
          }`}
        />

        {showJumpToLatest && (
          <button
            type="button"
            onClick={jumpToLatest}
            className="glass absolute -top-[52px] left-1/2 z-20 flex h-11 w-11 -translate-x-1/2 items-center justify-center rounded-full text-label animate-scale-in active:scale-90"
            aria-label={t("chat.jumpToLatest")}
            title={t("chat.jumpToLatest")}
          >
            <ArrowDownIcon className="h-5 w-5 [stroke-width:2.2]" />
          </button>
        )}

        <div className="mx-auto mb-2 w-full max-w-3xl empty:mb-0">
          <ImageAttachmentPreview
            image={pendingImage}
            error={imageError}
            onRemove={handleRemovePendingImage}
            onDismissError={handleDismissImageError}
            lang={lang}
          />
        </div>

        {/* The stream the next answer will be about: shared across landing and
            active threads so users can always see the attached title and detach
            it in one tap, synced with the film button inside ChatComposer. */}
        {attachedStream && (
          <AttachedStreamBar
            attachedStream={attachedStream}
            onDetach={handleDetachStream}
            className="mx-auto mb-2 w-full max-w-3xl px-2"
          />
        )}
        <div className="mx-auto w-full max-w-3xl">
          <ChatComposer
            ref={threadComposerRef}
            variant="thread"
            busy={busy}
            offline={offline}
            hasPendingImage={Boolean(pendingImage)}
            attachedStream={attachedStream}
            activeSession={activeSession}
            onToggleStream={handleToggleStream}
            onAttachImageClick={handleAttachImageClick}
            onPaste={handlePaste}
            onSubmit={handleComposerSubmit}
            onStop={stopGenerating}
            lang={lang}
          />
        </div>
      </div>
    </div>
  );
});

export default ChatPage;

interface AttachedStreamBarProps {
  attachedStream: PlaybackSession;
  onDetach: () => void;
  className?: string;
}

/**
 * Shared stream context bar rendered above both the landing and active thread
 * composers when a Plex stream is attached.
 */
export const AttachedStreamBar = memo(function AttachedStreamBar({
  attachedStream,
  onDetach,
  className = "",
}: AttachedStreamBarProps) {
  const { t } = useTranslation();
  const title = attachedStream.title?.trim() || t("chat.attachedStream.defaultTitle");

  return (
    <div
      className={`flex items-center justify-between gap-2 text-footnote text-label-2 animate-fade-in ${className}`.trim()}
    >
      <p className="flex min-w-0 items-center gap-1.5">
        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-warning" />
        <span className="min-w-0 truncate">
          {t("now.askingAbout")}{" "}
          <span className="font-medium text-label">{title}</span>
        </span>
      </p>
      <button
        type="button"
        onClick={onDetach}
        aria-label={`${t("chat.attachedStream.detach")}: ${title}`}
        className="group -my-2 -mr-1 inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-end px-1 text-caption font-medium text-label-2 transition-[transform,color] active:scale-95"
      >
        <span className="inline-flex items-center gap-1 rounded-full bg-surface-2 px-2.5 py-1 ring-1 ring-inset ring-sep transition-colors group-hover:bg-surface-3 group-hover:text-label">
          <XIcon className="h-3 w-3 shrink-0" />
          <span>{t("chat.attachedStream.detach")}</span>
        </span>
      </button>
    </div>
  );
});

interface ChatComposerProps {
  variant: "landing" | "thread";
  busy?: boolean;
  offline?: boolean;
  hasPendingImage: boolean;
  attachedStream?: PlaybackSession | null;
  activeSession?: PlaybackSession | null;
  onToggleStream?: () => void;
  onAttachImageClick: () => void;
  onPaste: (event: ClipboardEvent<HTMLTextAreaElement>) => void;
  onSubmit: (text: string) => void;
  onStop?: () => void;
  onBlur?: () => void;
  /** Focus entering or leaving the whole composer, buttons included. */
  onFocusChange?: (focused: boolean) => void;
  lang: "el" | "en";
}

export const ChatComposer = memo(
  forwardRef<ChatComposerHandle, ChatComposerProps>(function ChatComposer(
    {
      variant,
      busy = false,
      offline = false,
      hasPendingImage,
      attachedStream = null,
      activeSession = null,
      onToggleStream,
      onAttachImageClick,
      onPaste,
      onSubmit,
      onStop,
      onBlur,
      onFocusChange,
      lang,
    },
    ref,
  ) {
    const { t } = useTranslation();
    const [input, setInput] = useState("");
    const [focused, setFocused] = useState(false);
    const [textareaOverflow, setTextareaOverflow] = useState(false);
    const [isMultiline, setIsMultiline] = useState(false);
    const offlineHintId = useId();
    const textareaRef = useRef<HTMLTextAreaElement>(null);
    const prevInputRef = useRef("");
    const appliedHeightRef = useRef<number | null>(null);
    const autosizeRafRef = useRef<number | null>(null);
    const pendingMayShrinkRef = useRef(false);

    const cancelPendingAutosize = useCallback(() => {
      if (autosizeRafRef.current !== null) {
        cancelAnimationFrame(autosizeRafRef.current);
        autosizeRafRef.current = null;
      }
      pendingMayShrinkRef.current = false;
    }, []);

    useEffect(() => {
      cancelPendingAutosize();
      appliedHeightRef.current = null;
      return () => {
        cancelPendingAutosize();
        appliedHeightRef.current = null;
      };
    }, [variant, cancelPendingAutosize]);

    const syncAutosize = useCallback((el: HTMLTextAreaElement | null, mayShrink = false) => {
      if (!el) return;
      const measured = autosizeTextarea(el, mayShrink, appliedHeightRef.current);
      if (!measured) return;
      appliedHeightRef.current = measured.height;
      const nextOverflow = measured.scrollHeight > COMPOSER_OVERFLOW_THRESHOLD;
      setTextareaOverflow((prev) => (prev === nextOverflow ? prev : nextOverflow));
      const nextMultiline = measured.height > COMPOSER_MIN_HEIGHT;
      setIsMultiline((prev) => (prev === nextMultiline ? prev : nextMultiline));
    }, []);

    const scheduleAutosize = useCallback(
      (el: HTMLTextAreaElement | null, nextValue: string) => {
        const prevValue = prevInputRef.current;
        prevInputRef.current = nextValue;
        const isExpanded =
          appliedHeightRef.current !== null && appliedHeightRef.current > COMPOSER_MIN_HEIGHT;
        if (isExpanded && !nextValue.startsWith(prevValue)) {
          pendingMayShrinkRef.current = true;
        }
        if (autosizeRafRef.current !== null) return;
        autosizeRafRef.current = requestAnimationFrame(() => {
          autosizeRafRef.current = null;
          const mayShrink = pendingMayShrinkRef.current;
          pendingMayShrinkRef.current = false;
          syncAutosize(textareaRef.current ?? el, mayShrink);
        });
      },
      [syncAutosize],
    );

    const clear = useCallback(() => {
      cancelPendingAutosize();
      prevInputRef.current = "";
      appliedHeightRef.current = null;
      const el = textareaRef.current;
      if (el) {
        el.style.height = "";
      }
      setInput("");
      setTextareaOverflow((prev) => (prev ? false : prev));
      setIsMultiline((prev) => (prev ? false : prev));
    }, [cancelPendingAutosize]);

    const setDraft = useCallback(
      (text: string) => {
        cancelPendingAutosize();
        prevInputRef.current = text;
        appliedHeightRef.current = null;
        setInput(text);
        if (typeof requestAnimationFrame === "function") {
          requestAnimationFrame(() => {
            const el = textareaRef.current;
            if (el) {
              syncAutosize(el, true);
            }
          });
        }
      },
      [cancelPendingAutosize, syncAutosize],
    );

    useImperativeHandle(
      ref,
      () => ({
        focus: () => {
          textareaRef.current?.focus();
        },
        clear,
        setDraft,
      }),
      [clear, setDraft],
    );

    const submitCurrent = useCallback(() => {
      const trimmed = input.trim();
      if ((!trimmed && !hasPendingImage) || busy || offline) return;
      onSubmit(input);
      clear();
    }, [input, hasPendingImage, busy, offline, onSubmit, clear]);

    const attachLabel = t("chat.attachImage", {
      defaultValue: lang === "el" ? "Επισύναψη εικόνας" : "Attach screenshot",
    });

    const composerState: ChatComposerState = busy
      ? "replying"
      : focused && (input.trim().length > 0 || hasPendingImage)
        ? "typing"
        : focused
          ? "focused"
          : "idle";

    const isLanding = variant === "landing";
    const isExpandedMultiline = input.length > 0 && isMultiline;
    const placeholderText = offline
      ? t("chat.offlinePlaceholder")
      : isLanding
        ? t("home.placeholder")
        : t("chat.placeholder");
    const textareaAriaLabel = isLanding ? t("home.inputLabel") : t("chat.inputLabel");
    const iconSizeClass = isLanding ? "h-5 w-5" : "h-[19px] w-[19px]";
    const attachedStreamTitle =
      attachedStream?.title?.trim() || t("chat.attachedStream.defaultTitle");

    return (
      <>
        <ComposerAuraShell state={composerState}>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              submitCurrent();
            }}
            onFocus={() => {
              setFocused(true);
              onFocusChange?.(true);
            }}
            onBlur={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                setFocused(false);
                onFocusChange?.(false);
              }
            }}
            className={`relative z-[1] flex w-full rounded-[28px] ring-1 ring-inset ring-control-border ${
              offline
                ? `flex-row gap-1.5 ${isExpandedMultiline ? "items-end" : "items-center"}`
                : `flex-col gap-1.5 px-3.5 pb-2.5 pt-2 lg:flex-row ${
                    isExpandedMultiline ? "lg:items-end" : "lg:items-center"
                  } lg:gap-1.5`
            } ${
              isLanding
                ? `bg-surface-composer/[0.94] ${offline ? "min-h-[60px] p-2" : "lg:min-h-[60px] lg:p-2"}`
                : `bg-surface-composer/[0.94] ${offline ? "p-1.5" : "lg:p-1.5"}`
            }`}
          >
            <div
              className={
                offline
                  ? "order-2 min-w-0 flex-1 px-0"
                  : "w-full px-0.5 lg:order-2 lg:min-w-0 lg:flex-1 lg:px-0"
              }
            >
              <div className="grid min-w-0 flex-1 grid-cols-1 items-center">
                {input.length === 0 && (
                  <span
                    aria-hidden="true"
                    className={`pointer-events-none col-start-1 row-start-1 min-w-0 select-none py-2.5 text-body text-label-3 ${
                      offline ? "truncate" : "whitespace-normal break-words"
                    }`}
                  >
                    {placeholderText}
                  </span>
                )}
                <textarea
                  ref={textareaRef}
                  value={input}
                  rows={1}
                  onChange={(event) => {
                    const nextValue = event.target.value;
                    setInput(nextValue);
                    scheduleAutosize(event.target, nextValue);
                  }}
                  onPaste={onPaste}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                      event.preventDefault();
                      submitCurrent();
                    }
                  }}
                  onBlur={onBlur}
                  enterKeyHint="send"
                  aria-label={textareaAriaLabel}
                  aria-describedby={offline ? offlineHintId : undefined}
                  className={`col-start-1 row-start-1 block max-h-[160px] min-h-[44px] w-full min-w-0 resize-none select-text bg-transparent py-2.5 text-body text-label outline-none ${
                    textareaOverflow
                      ? "touch-pan-y overflow-y-auto overscroll-contain"
                      : isLanding
                        ? "overflow-y-hidden overscroll-none"
                        : "overflow-y-hidden overscroll-none"
                  }`}
                />
              </div>
            </div>
            <div
              className={
                offline
                  ? "contents"
                  : "flex items-center justify-between gap-2 lg:contents"
              }
            >
              <div
                className={
                  offline
                    ? "order-1 flex items-center gap-1.5"
                    : "flex items-center gap-2 lg:order-1 lg:gap-1.5"
                }
              >
                <button
                  type="button"
                  disabled={offline || busy}
                  onClick={onAttachImageClick}
                  aria-label={attachLabel}
                  title={attachLabel}
                  className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-full transition-[transform,background-color,color] duration-200 active:scale-90 disabled:opacity-40 ${
                    hasPendingImage
                      ? "bg-accent/[0.16] text-accent-text ring-1 ring-inset ring-accent/30 lg:ring-0"
                      : offline
                        ? "bg-transparent text-label-3 ring-0"
                        : "bg-surface-2 text-label-2 ring-1 ring-inset ring-sep hover:bg-surface-3 hover:text-label lg:bg-transparent lg:text-label-3 lg:ring-0 lg:hover:bg-transparent lg:hover:text-label"
                  }`}
                >
                  <ImageAttachIcon className={iconSizeClass} />
                </button>
                {(attachedStream || activeSession) && (
                  <button
                    type="button"
                    onClick={onToggleStream}
                    aria-pressed={Boolean(attachedStream)}
                    aria-label={
                      attachedStream
                        ? `${t("chat.attachedStream.detach")}: ${attachedStreamTitle}`
                        : t("chat.attachedStream.attachActive")
                    }
                    title={
                      attachedStream
                        ? `${t("now.askingAbout")} ${attachedStreamTitle}`
                        : t("chat.attachedStream.attachActive")
                    }
                    className={`relative flex h-11 w-11 shrink-0 items-center justify-center rounded-full transition-[transform,background-color,color] duration-300 active:scale-90 ${
                      attachedStream
                        ? "bg-warning/[0.14] text-warning ring-1 ring-inset ring-warning/30 hover:bg-warning/[0.2] lg:ring-0"
                        : offline
                          ? "bg-transparent text-label-3 ring-0 hover:text-label"
                          : "bg-surface-2 text-label-2 ring-1 ring-inset ring-sep hover:bg-surface-3 hover:text-label active:bg-fill-2 lg:bg-transparent lg:text-label-3 lg:ring-0 lg:hover:bg-transparent lg:hover:text-label"
                    }`}
                  >
                    <FilmIcon className={iconSizeClass} />
                    {attachedStream && (
                      <span className="absolute right-2 top-2 h-1.5 w-1.5 rounded-full bg-warning ring-2 ring-surface-solid" />
                    )}
                  </button>
                )}
              </div>
              <div
                className={
                  offline
                    ? "order-3 flex items-center gap-1.5"
                    : "flex items-center gap-2 lg:order-3 lg:gap-1.5"
                }
              >
                {!isLanding && busy ? (
                  <button
                    type="button"
                    onClick={onStop}
                    className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-label text-canvas shadow-[0_6px_18px_-6px_rgb(235_229_222/0.45)] transition-transform duration-300 active:scale-90"
                    aria-label={t("chat.stop")}
                    title={t("chat.stop")}
                  >
                    <StopIcon className="h-4 w-4" />
                  </button>
                ) : (
                  <button
                    type="submit"
                    disabled={offline || (input.trim().length === 0 && !hasPendingImage)}
                    aria-label={offline ? t("chat.offlinePlaceholder") : t("chat.send")}
                    className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-accent-grad-from to-accent-grad-to text-accent-on active:scale-90 ${
                      isLanding
                        ? "shadow-[0_6px_18px_-6px_rgb(216_140_90/0.8)] transition-[transform,opacity,filter] duration-500 ease-spring disabled:opacity-40 disabled:saturate-50"
                        : "shadow-[0_6px_18px_-6px_rgb(216_140_90/0.75)] transition-[transform,background-color,color,opacity,box-shadow] duration-300 disabled:bg-fill-2 disabled:bg-none disabled:text-label-3 disabled:shadow-none"
                    }`}
                  >
                    <ArrowUpIcon className="h-5 w-5 [stroke-width:2.4]" />
                  </button>
                )}
              </div>
            </div>
          </form>
        </ComposerAuraShell>
        {offline && (
          <p id={offlineHintId} className="px-3 pt-1.5 text-footnote text-label-2">
            {input.trim().length > 0 || hasPendingImage
              ? t("chat.offlineDraftKept")
              : t("chat.offlineComposerHint")}
          </p>
        )}
      </>
    );
  }),
);

const NOOP_RETRY = () => {};

function ChatHistoryBodySkeleton() {
  return (
    <>
      <div className="skeleton h-12 w-full rounded-full" aria-hidden="true" />
      <div className="mt-4">
        <RowsSkeleton count={4} />
      </div>
    </>
  );
}

export const ChatHistorySidebar = memo(function ChatHistorySidebar({
  history,
  loading = false,
  error = false,
  offline = false,
  onRetry = NOOP_RETRY,
  conversationId,
  lang,
  onNewChat,
  onOpenConversation,
  onRemoveConversation,
}: {
  history: ChatHistoryItem[];
  loading?: boolean;
  error?: boolean;
  offline?: boolean;
  onRetry?: () => void;
  conversationId: number | null;
  lang: "el" | "en";
  onNewChat: () => void;
  onOpenConversation: (id: number) => void;
  onRemoveConversation: (id: number) => void;
}) {
  const { t } = useTranslation();

  return (
    <SidebarSlot>
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="flex items-center justify-between px-5 pb-2 pt-2">
          <span className="text-footnote font-medium uppercase tracking-[0.04em] text-label-2">
            {t("chat.history")}
          </span>
          <button
            type="button"
            onClick={onNewChat}
            className="flex h-8 items-center gap-1.5 rounded-full px-2.5 text-subhead font-semibold text-accent-text transition-colors hover:bg-fill"
          >
            <ComposeIcon className="h-4 w-4" />
            <span>{t("chat.newChat")}</span>
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-0.5 overflow-y-auto px-3 pb-3">
          {error && (
            // A dead connection takes the banner's own chunk down with it, so the
            // boundary shows the same message and retry by itself.
            <ChunkErrorBoundary
              variant="compact"
              message={t("chat.historyLoadFailed")}
              onRetry={() => {
                InlineErrorBanner.reset();
                onRetry?.();
              }}
            >
              <Suspense fallback={null}>
                <InlineErrorBanner
                  message={t("chat.historyLoadFailed")}
                  onRetry={onRetry}
                  retrying={loading}
                  className="mb-2 flex-wrap px-3 py-2.5"
                />
              </Suspense>
            </ChunkErrorBoundary>
          )}
          {loading && history.length === 0 ? (
            <div role="status" aria-label={t("common.loading")} className="space-y-1">
              {Array.from({ length: 4 }, (_, i) => (
                <div key={i} className="rounded-xl px-3 py-2.5">
                  <div className={`skeleton h-4 ${i % 2 === 0 ? "w-4/5" : "w-3/5"}`} />
                </div>
              ))}
            </div>
          ) : !loading && !error && history.length === 0 ? (
            <p className="px-2 py-3 text-subhead text-label-3">
              {t("chat.historyEmpty", {
                defaultValue:
                  lang === "el"
                    ? "Οι συζητήσεις σου θα εμφανίζονται εδώ."
                    : "Your conversations will show up here.",
              })}
            </p>
          ) : history.length > 0 ? (
            history.map((conversation) => {
              const current = conversationId === conversation.id;
              return (
                <div
                  key={conversation.id}
                  className={[
                    "group flex items-center gap-1 rounded-xl pr-1 transition-colors",
                    current
                      ? "bg-fill-2 text-label"
                      : "text-label-2 hover:bg-fill hover:text-label",
                  ].join(" ")}
                >
                  <button
                    type="button"
                    aria-current={current ? "true" : undefined}
                    onClick={() => onOpenConversation(conversation.id)}
                    className="min-w-0 flex-1 truncate px-3 py-2.5 text-left text-subhead"
                    title={conversation.title}
                  >
                    {conversation.title}
                  </button>
                  <button
                    type="button"
                    disabled={offline}
                    onClick={() => onRemoveConversation(conversation.id)}
                    className={`hit-44 shrink-0 rounded-lg p-2 text-label-3 transition-all ${
                      offline
                        ? "cursor-not-allowed opacity-0 focus-visible:opacity-35 group-hover:opacity-35 [@media(hover:none)]:opacity-35"
                        : "opacity-0 hover:text-danger focus-visible:opacity-100 group-hover:opacity-100 [@media(hover:none)]:opacity-100"
                    }`}
                    aria-label={
                      offline
                        ? t("chat.deleteOffline", { title: conversation.title })
                        : `${t("chat.delete", { defaultValue: lang === "el" ? "Διαγραφή" : "Delete" })} ${conversation.title}`
                    }
                  >
                    <TrashIcon className="h-4 w-4" />
                  </button>
                </div>
              );
            })
          ) : null}
          {offline && history.length > 0 && (
            <p className="px-3 pt-2 text-footnote text-label-3">
              {t("chat.historyDeleteOffline")}
            </p>
          )}
        </div>
      </div>
    </SidebarSlot>
  );
});

function ImageAttachmentPreview({
  image,
  error,
  onRemove,
  onDismissError,
  lang,
}: {
  image: PendingImage | null;
  error: string | null;
  onRemove: () => void;
  onDismissError: () => void;
  lang: "el" | "en";
}) {
  const { t } = useTranslation();
  if (!image && !error) return null;

  return (
    <div className="space-y-2">
      {error && (
        <div
          role="alert"
          className="flex items-center justify-between gap-2 rounded-[16px] bg-danger/[0.12] px-3.5 py-2 text-footnote text-danger-text"
        >
          <span>{error}</span>
          <button
            type="button"
            onClick={onDismissError}
            aria-label={t("common.close")}
            className="flex h-11 w-11 shrink-0 items-center justify-center transition-colors rounded-full text-danger-text hover:bg-danger/[0.14] active:bg-danger/[0.22]"
          >
            <XIcon className="h-4 w-4" />
          </button>
        </div>
      )}
      {image && (
        <div className="inline-flex max-w-full items-center gap-2.5 rounded-[18px] bg-surface-2 py-1.5 pl-2 pr-1 ring-1 ring-inset ring-white/10 animate-fade-up">
          <img
            src={image.previewUrl}
            alt={t("chat.attachedImageAlt", {
              defaultValue:
                lang === "el" ? "Προεπισκόπηση συνημμένης εικόνας" : "Attached screenshot preview",
            })}
            width={44}
            height={44}
            decoding="async"
            className="h-11 w-11 shrink-0 rounded-[10px] object-cover ring-1 ring-white/10"
          />
          <span className="min-w-0 max-w-[180px] truncate text-footnote font-medium text-label-2">
            {image.name}
          </span>
          <button
            type="button"
            onClick={onRemove}
            aria-label={t("chat.removeImage", {
              defaultValue: lang === "el" ? "Αφαίρεση εικόνας" : "Remove image",
            })}
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-label-3 transition-colors hover:bg-fill-2 hover:text-label active:bg-fill-3 active:text-label"
          >
            <XIcon className="h-4 w-4" />
          </button>
        </div>
      )}
    </div>
  );
}

export function resolveStatusCardDownloadPromptKey(
  downloads: Pick<DownloadItem, "state" | "stuck">[],
): "chat.downloadsStuckPrompt" | "chat.downloadsImportingPrompt" | "chat.downloadsEtaPrompt" {
  const stuckCount = downloads.filter((d) => d.stuck).length;
  if (stuckCount > 0) return "chat.downloadsStuckPrompt";
  if (downloads.length > 0 && downloads.every(isImportingDownloadItem)) {
    return "chat.downloadsImportingPrompt";
  }
  return "chat.downloadsEtaPrompt";
}

/**
 * What is happening right now, in one small glass card: the stream being
 * watched (and one button to fix it when it struggles) and what is
 * downloading. Only rendered when there is something to show.
 */
export function StatusCard({
  session,
  downloads,
  streamMaintenance = false,
  offline = false,
  snapshotSavedAt = null,
  lang,
  onAsk,
}: {
  session: PlaybackSession | null;
  downloads: DownloadItem[];
  streamMaintenance?: boolean;
  offline?: boolean;
  snapshotSavedAt?: number | null;
  lang: "el" | "en";
  onAsk: (prompt: string, stream?: PlaybackSession | null) => void;
}) {
  const { t } = useTranslation();
  const [mediaHelpers, setMediaHelpers] = useState<MediaHelpers | null>(() => cachedMediaHelpers);

  useEffect(() => {
    if (downloads.length === 0 || mediaHelpers) return;
    let cancelled = false;
    void loadMediaHelpers()
      .then((mod) => {
        if (!cancelled) setMediaHelpers(mod);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [downloads.length, mediaHelpers]);

  const struggling = isStrugglingSession(session);
  // Stuck items sort first server-side, so the lead decides what this says.
  const stuckCount = downloads.filter((d) => d.stuck).length;
  const lead = downloads[0];
  const leadStuck = Boolean(lead && (lead.stuck || stuckCount > 0));
  const leadSpeed = lead
    ? lead.download_speed > 0
      ? lead.download_speed
      : lead.download_speed_human
    : null;
  const leadPresentation = lead
    ? mediaHelpers
      ? mediaHelpers.resolveDownloadPresentation(
          {
            progress: lead.progress,
            speed: leadSpeed,
            state: lead.state,
            stuck: leadStuck,
          },
          t,
          { minActiveProgress: 2 },
        )
      : (() => {
          const isImporting = !leadStuck && isImportingDownloadItem(lead);
          const rawPct = Number(lead.progress ?? 0);
          const pct = Number.isFinite(rawPct) ? Math.max(0, Math.min(100, rawPct)) : 0;
          const isIdle = !leadStuck && !isImporting && pct <= 0 && isIdleDownloadSpeedFallback(leadSpeed);
          const isActive = !leadStuck && !isImporting && !isIdle;
          return {
            isImporting,
            isIdle,
            badgeLabel: isIdle ? t("requests.waitingToStart") : "",
            progress: isIdle ? 0 : isActive ? Math.max(2, pct) : pct,
            hasActiveGlow: isActive,
          };
        })()
    : null;
  const leadImporting = Boolean(leadPresentation?.isImporting);
  const leadIdle = Boolean(leadPresentation?.isIdle);
  const leadHasActiveGlow = Boolean(leadPresentation?.hasActiveGlow);
  const downloadPromptKey = resolveStatusCardDownloadPromptKey(downloads);
  const leadTime =
    !offline && lead && !leadStuck && !leadImporting && !leadIdle && mediaHelpers
      ? mediaHelpers.humanTimeLeft(lead.eta, lang)
      : null;
  const leadTitle = lead
    ? mediaHelpers
      ? mediaHelpers.getCleanMediaTitle(lead)
      : lead.clean_title || lead.title || lead.name
    : "";
  const progress = leadPresentation ? leadPresentation.progress : 0;

  return (
    <div className="overflow-hidden rounded-card bg-surface">
      {offline && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-sep px-4 py-2">
          <SnapshotFreshnessNotice savedAt={snapshotSavedAt} />
          <span className="text-caption text-label-3">{t("common.offlineBanner")}</span>
        </div>
      )}
      {session && (
        <div className="flex flex-wrap items-center gap-x-3.5 gap-y-2.5 p-3.5 sm:gap-y-3 sm:p-4">
          <div className="flex min-w-[min(100%,calc(12.5rem*var(--dt,1)))] grow-[999] basis-0 items-center gap-3.5">
            <span className="relative h-[54px] w-[38px] shrink-0">
              <span className="absolute inset-x-0.5 bottom-0 top-2 rounded-lg bg-accent-grad-to opacity-60 blur-[10px]" />
              <span className="relative flex h-full w-full items-center justify-center rounded-lg bg-gradient-to-br from-surface-bubble to-surface-solid text-accent-grad-from shadow-[inset_0_0_0_1px_rgb(255_255_255/0.1)]">
                <PlayIcon className="h-4 w-4 fill-current [stroke-width:1.5]" />
              </span>
            </span>
            <span className="min-w-0 flex-1">
              <span
                className={`flex items-center gap-1.5 text-footnote ${struggling ? "text-warning" : "text-positive"}`}
              >
                {!offline && (
                  <span className="dot-live h-[7px] w-[7px] shrink-0 rounded-full bg-current" />
                )}
                {struggling ? t("home.lowQuality") : t("now.playingFine")}
              </span>
              <span className="line-clamp-2 break-words text-callout font-semibold text-label">
                {session.title || "Plex"}
              </span>
            </span>
          </div>
          <button
            type="button"
            disabled={offline}
            aria-label={
              offline
                ? `${struggling ? t("home.fix") : t("home.ask")} — ${t("common.offlineBanner")}`
                : undefined
            }
            onClick={() => {
              if (offline) return;
              onAsk(
                struggling
                  ? t("triage.streamFixPrompt", { title: session.title || "Plex" })
                  : t("triage.whyTranscodingPrompt"),
                session,
              );
            }}
            className={`btn min-h-[44px] min-w-[44px] shrink-0 grow px-4 py-2 text-subhead sm:grow-0 ${struggling ? "btn-filled" : "btn-gray"}`}
          >
            {struggling && !offline && (
              <span
                aria-hidden="true"
                className="sheen pointer-events-none absolute inset-0 rounded-full"
              />
            )}
            <span className="relative">{struggling ? t("home.fix") : t("home.ask")}</span>
          </button>
        </div>
      )}

      {!session && streamMaintenance && (
        <div
          role="status"
          className="flex items-center gap-2.5 bg-warning/[0.08] px-4 py-2.5 text-footnote text-warning"
        >
          <WrenchIcon className="h-4 w-4 shrink-0" />
          <span className="min-w-0 break-words">{t("home.streamTelemetryMaintenance")}</span>
        </div>
      )}

      {session && lead && <div className="mx-4 h-px bg-sep sm:ml-[68px] sm:mr-0" />}

      {lead && (
        <button
          type="button"
          disabled={offline}
          aria-label={
            offline
              ? `${downloads.length === 1 ? leadTitle : t("now.downloadingMany", { count: downloads.length })} — ${t("common.offlineBanner")}`
              : undefined
          }
          onClick={() => {
            if (offline) return;
            onAsk(
              downloadPromptKey === "chat.downloadsStuckPrompt"
                ? t("chat.downloadsStuckPrompt", {
                    defaultValue:
                      lang === "el"
                        ? "Γιατί έχουν κολλήσει οι λήψεις μου;"
                        : "Why are my downloads stuck?",
                  })
                : downloadPromptKey === "chat.downloadsImportingPrompt"
                  ? t("chat.downloadsImportingPrompt", {
                      defaultValue:
                        lang === "el"
                          ? "Πότε θα ολοκληρωθεί η εισαγωγή στη βιβλιοθήκη;"
                          : "When will the library import finish?",
                    })
                  : t("chat.downloadsEtaPrompt", {
                      defaultValue:
                        lang === "el"
                          ? "Πότε θα είναι έτοιμα αυτά που κατεβαίνουν;"
                          : "When will the things being downloaded be ready?",
                    }),
            );
          }}
          className={`row-press flex min-h-[44px] w-full flex-col justify-center gap-1.5 disabled:pointer-events-none disabled:opacity-45 px-4 py-3 text-left sm:pr-5 ${session ? "sm:pl-[68px]" : "sm:pl-5"}`}
        >
          <span className="flex w-full flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 text-footnote">
            <span
              className={`min-w-0 break-words text-label ${downloads.length === 1 ? "line-clamp-2" : ""}`}
            >
              {downloads.length === 1
                ? leadTitle
                : t("now.downloadingMany", { count: downloads.length })}
            </span>
            <span
              className={`min-w-0 break-words tabular-nums ${
                stuckCount > 0 ? "text-warning" : leadImporting ? "text-info" : "text-label-2"
              }`}
            >
              {stuckCount > 0
                ? stuckCount === 1
                  ? t("now.stuckOne")
                  : t("now.stuckMany", { count: stuckCount })
                : leadImporting
                  ? t("requests.importingToLibrary")
                  : leadIdle
                    ? (leadTime ?? leadPresentation?.badgeLabel ?? t("requests.waitingToStart"))
                    : (leadTime ?? `${Math.round(lead.progress)}%`)}
            </span>
          </span>
          <span
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(lead.progress)}
            aria-label={t("chat.widgets.progressLabel", {
              title:
                downloads.length === 1
                  ? leadTitle
                  : t("now.downloadingMany", { count: downloads.length }),
            })}
            className="block h-[3px] w-full overflow-hidden rounded-full bg-fill-2"
          >
            <span
              aria-hidden="true"
              className={`block h-full w-full origin-left rounded-full transition-transform duration-1000 ease-smooth ${
                stuckCount > 0 || lead.stuck
                  ? "bg-warning/70"
                  : leadImporting
                    ? "bg-info"
                    : leadHasActiveGlow
                      ? "bg-gradient-to-r from-accent to-accent-glow shadow-[0_0_8px_rgb(240_180_130/0.6)]"
                      : "bg-fill-2"
              }`}
              style={{ transform: `scaleX(${Math.max(0, Math.min(100, progress)) / 100})` }}
            />
          </span>
        </button>
      )}
    </div>
  );
}

export interface ChatQuickAsk {
  key: string;
  label: string;
  prompt: string;
  stream: boolean;
}

export function useChatHomePrompts({
  isHomeVisible,
  lang,
  ownerName,
  username,
  t,
}: {
  isHomeVisible: boolean;
  lang: "el" | "en";
  ownerName: string;
  username: string;
  t: TFunction;
}): { quickAsks: ChatQuickAsk[]; greeting: string } {
  const quickAsks = useMemo<ChatQuickAsk[]>(
    () =>
      isHomeVisible
        ? [
            { key: "stuck", label: t("home.chipStuck"), prompt: t("triage.bufferingPrompt"), stream: true },
            { key: "subs", label: t("home.chipSubs"), prompt: t("triage.subtitlesPrompt"), stream: true },
            { key: "request", label: t("home.chipRequest"), prompt: t("triage.requestPrompt"), stream: false },
            {
              key: "owner",
              label: t("home.chipMessageOwner", { owner: ownerName }),
              prompt: t("triage.messageOwnerPrompt", { owner: ownerName }),
              stream: false,
            },
          ]
        : [],
    [isHomeVisible, lang, ownerName, t],
  );

  const greeting = useMemo(() => {
    if (!isHomeVisible) return "";
    const hour = new Date().getHours();
    return t(hour < 12 ? "home.morning" : hour < 18 ? "home.afternoon" : "home.evening", {
      name: username,
    });
  }, [isHomeVisible, lang, t, username]);

  return { quickAsks, greeting };
}

export const ChatNavBar = memo(function ChatNavBar({
  atTop,
  canStartNewChat,
  openHistory,
  startNewChat,
}: {
  atTop: boolean;
  canStartNewChat: boolean;
  openHistory: () => void;
  startNewChat: () => void;
}) {
  const { t } = useTranslation();

  return (
    <NavBar
      title={t("chat.title")}
      scrolled={!atTop}
      leading={
        <BarButton
          label={t("chat.history")}
          onClick={openHistory}
          className="lg:hidden"
        >
          <HistoryIcon className="h-[22px] w-[22px]" />
        </BarButton>
      }
      trailing={
        canStartNewChat ? (
          <BarButton
            label={t("chat.newChat")}
            onClick={startNewChat}
            className="lg:hidden"
          >
            <ComposeIcon className="h-[21px] w-[21px]" />
          </BarButton>
        ) : undefined
      }
    />
  );
});

export const ChatHistoryDrawer = memo(function ChatHistoryDrawer({
  attachHistoryDrawer,
  showHistory,
  historyPeeking,
  hasOpenedHistory,
  closeHistory,
  history,
  historyLoading,
  historyError,
  offline,
  retryHistory,
  conversationId,
  lang,
  startNewChat,
  openConversation,
  removeConversation,
}: {
  attachHistoryDrawer: (handle: DrawerHandle | null) => void;
  showHistory: boolean;
  historyPeeking: boolean;
  hasOpenedHistory: boolean;
  closeHistory: () => void;
  history: ChatHistoryItem[];
  historyLoading: boolean;
  historyError: boolean;
  offline: boolean;
  retryHistory: () => void;
  conversationId: number | null;
  lang: "el" | "en";
  startNewChat: () => void;
  openConversation: (id: number) => void;
  removeConversation: (id: number) => void;
}) {
  const { t } = useTranslation();

  return (
    <Drawer
      ref={attachHistoryDrawer}
      open={showHistory}
      peeking={historyPeeking}
      onClose={closeHistory}
      title={t("chat.history")}
      footer={
        <p className="pb-1 text-center text-footnote text-label-3 [@media(hover:hover)]:hidden">
          {t("chat.historySwipeClose")}
        </p>
      }
    >
      {hasOpenedHistory && (
        <ChunkErrorBoundary
          variant="card"
          active={showHistory || historyPeeking}
          resetKey={showHistory || historyPeeking ? "open" : "closed"}
          title={t("chat.errors.chunk_history_failed")}
          onRetry={ChatHistoryContent.reset}
          onDismiss={closeHistory}
        >
          <Suspense fallback={<ChatHistoryBodySkeleton />}>
            <ChatHistoryContent
              onClose={closeHistory}
              history={history}
              loading={historyLoading}
              error={historyError}
              offline={offline}
              onRetry={retryHistory}
              conversationId={conversationId}
              lang={lang}
              onNewChat={startNewChat}
              onOpenConversation={openConversation}
              onRemoveConversation={removeConversation}
            />
          </Suspense>
        </ChunkErrorBoundary>
      )}
    </Drawer>
  );
});

/**
 * Memoised: a streaming answer re-renders this list on every token, and
 * without a bail-out each token re-parsed the Markdown and re-ran the option
 * regexes for every message already on screen.
 */
export const MessageBubble = memo(function MessageBubble({
  message,
  username,
  ownerName,
  attachedStreamContext,
  isLatestAssistant = false,
  onConfirm,
  onCancel,
  onCheckConfirmationStatus,
  onSelectOption,
  onActionPrompt,
  onEscalate,
  onRetry,
  resolvedApprovalIds,
  resolvedEscalations,
  canRequest = false,
  isBusy,
  offline = false,
}: {
  message: ChatMessage;
  username: string;
  ownerName: string;
  attachedStreamContext?: PlaybackSession;
  isLatestAssistant?: boolean;
  onConfirm: (id: string, token: string, ratingKey?: string) => void;
  onCancel: (id: string, token: string) => void;
  onCheckConfirmationStatus?: (id: string, token: string) => void;
  onSelectOption?: (option: ChatOption, resolvedIntent: ResolvedChipIntent) => void;
  onActionPrompt?: (prompt: string) => void;
  onEscalate?: (summary: string) => void;
  onRetry?: (message: ChatMessage) => void;
  resolvedApprovalIds?: ReadonlySet<string>;
  resolvedEscalations?: ReadonlyMap<string, ResolvedEscalationState>;
  canRequest?: boolean;
  isBusy?: boolean;
  offline?: boolean;
}) {
  const { t } = useTranslation();
  const [mediaHelpers, setMediaHelpers] = useState<MediaHelpers | null>(() => cachedMediaHelpers);
  const [statusMappers, setStatusMappers] = useState<StatusMapperHelpers | null>(
    () => cachedStatusMappers,
  );

  useEffect(() => {
    if (message.role !== "assistant" || mediaHelpers) return;
    let cancelled = false;
    void loadMediaHelpers()
      .then((mod) => {
        if (!cancelled) setMediaHelpers(mod);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [message.role, mediaHelpers]);

  const hasStreamLabel = Boolean(message.attachedStream || attachedStreamContext);
  useEffect(() => {
    if (!hasStreamLabel || statusMappers) return;
    let cancelled = false;
    void loadStatusMappers()
      .then((mod) => {
        if (!cancelled) setStatusMappers(mod);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [hasStreamLabel, statusMappers]);

  const formatStreamTitle = (title: string | null | undefined) =>
    statusMappers
      ? statusMappers.localizeStreamTitle(title, t)
      : title?.trim() || t("chat.attachedStream.defaultTitle");

  const isStreaming = Boolean(isLatestAssistant && isBusy);
  const { cleanContent, options: parsedOptions } = useMemo(() => {
    if (message.role !== "assistant") {
      return { cleanContent: "", options: [] };
    }
    const parsed = mediaHelpers
      ? mediaHelpers.parseOptions(message.content)
      : { cleanContent: message.content, options: [] };
    return isStreaming
      ? {
          cleanContent: stripStreamingOptionSuffix(parsed.cleanContent),
          options: parsed.options,
        }
      : parsed;
  }, [message.role, message.content, mediaHelpers, isStreaming]);

  const handleRetry = useCallback(() => {
    onRetry?.(message);
  }, [onRetry, message]);

  // Streamed text flows in at a steady pace, word by word, rather than in
  // network-sized bursts. History and reduced-motion users get it at once.
  const { shown: shownContent, revealing } = useSmoothReveal(cleanContent, isStreaming, {
    stopped: Boolean(message.stopped),
    resetKey: message.revealGeneration,
  });

  const hasError = Boolean(message.error || message.errorText);
  const confirmations = message.confirmations ?? [];
  const running = message.tools.filter((tool) => tool.status === "running");
  const thinking =
    message.role === "assistant" &&
    Boolean(isLatestAssistant && isBusy) &&
    message.content.length === 0 &&
    !hasError &&
    confirmations.length === 0 &&
    (!message.widgets || message.widgets.length === 0);
  // The pill lingers briefly once the answer starts so it can crossfade out.
  const thinkingPill = usePresence(thinking && running.length === 0, 420);

  if (message.role === "user") {
    return (
      <div className="flex origin-bottom-right flex-col items-end gap-1.5 animate-bubble-user">
        {message.attachedStream && (
          <div className="flex max-w-[85%] items-center gap-1.5 text-footnote text-label-2">
            <FilmIcon className="h-3.5 w-3.5 shrink-0 text-warning" />
            <span className="truncate">
              {formatStreamTitle(message.attachedStream.title)}
              {" · "}
              {message.attachedStream.diagnosis.is_transcoding
                ? t("chat.attachedStream.transcoding")
                : t("chat.attachedStream.directPlay")}
            </span>
          </div>
        )}
        {message.imagePreviewUrl && (
          <img
            src={message.imagePreviewUrl}
            alt={t("chat.attachedImageAlt", { defaultValue: "Attached screenshot" })}
            loading="lazy"
            decoding="async"
            width={message.imageWidth}
            height={message.imageHeight}
            className="h-auto w-auto max-h-56 max-w-[75%] rounded-[18px] object-contain ring-1 ring-white/10 shadow-[0_4px_16px_-6px_rgb(0_0_0/0.4)]"
          />
        )}
        {message.content && (
          <div className="max-w-[82%] whitespace-pre-wrap rounded-[22px] rounded-br-[8px] bg-surface-bubble px-4 py-3 text-body text-label shadow-[inset_0_0.5px_0_rgb(255_255_255/0.1),0_4px_16px_-6px_rgb(0_0_0/0.35)] [overflow-wrap:anywhere] sm:max-w-[75%]">
            {message.content}
          </div>
        )}
      </div>
    );
  }

  const effectiveOptions: ChatOption[] =
    message.options && message.options.length > 0 ? message.options : parsedOptions;
  const hasPendingConfirmation = hasActiveConfirmation(confirmations);
  const canRetry = Boolean(message.error && message.retryPayload);
  const showCopy = Boolean(cleanContent) && !revealing;
  const thinkingLabel = message.isThinking
    ? t("chat.thinking", { defaultValue: "Thinking…" })
    : t("common.loading");

  return (
    <div className="min-w-0 space-y-3 animate-bubble-assistant">
      {attachedStreamContext && (
        <div className="inline-flex max-w-full items-center gap-1.5 rounded-full bg-warning/[0.1] px-3 py-1 text-footnote font-medium text-warning">
          <FilmIcon className="h-3.5 w-3.5 shrink-0 text-warning" />
          <span className="truncate">
            {t("chat.attachedStream.analyzedForStream", {
              title: formatStreamTitle(attachedStreamContext.title),
            })}
          </span>
        </div>
      )}
      {message.tools.length > 0 && (
        <div role="status" aria-live="polite" className="flex flex-wrap gap-1.5">
          {message.tools.map((tool) => (
            <span
              key={tool.id}
              className={`inline-flex min-h-7 max-w-full items-center gap-1.5 rounded-2xl border px-3 py-1 text-footnote leading-snug transition-colors duration-200 ${
                tool.status === "running"
                  ? "border-accent/25 bg-accent/[0.08] text-label"
                  : "border-transparent bg-fill text-label-2"
              }`}
            >
              {tool.status === "running" ? (
                <PulseDots className="shrink-0 text-accent-text" />
              ) : (
                <CheckIcon className="h-3.5 w-3.5 shrink-0 text-positive [stroke-width:2.4] animate-pop-in" />
              )}
              <span className={tool.status === "running" ? "chat-thinking-label" : undefined}>
                {t(`chat.tools.${tool.name}`, { defaultValue: t("chat.tools.generic") })}
              </span>
            </span>
          ))}
        </div>
      )}

      {/* Thinking pill and answer share one grid cell, so the pill crossfades
          away over the first words of the reply instead of the text jumping up
          when it unmounts. */}
      {(thinkingPill.mounted || cleanContent) && (
        <div className="grid">
          {thinking && running.length === 0 && (
            <ThinkingPill label={thinkingLabel} showLabel={Boolean(message.isThinking)} />
          )}
          {thinkingPill.leaving && (
            <div className="pointer-events-none [grid-area:1/1]">
              <ThinkingPill label={thinkingLabel} showLabel={Boolean(message.isThinking)} leaving />
            </div>
          )}

          {cleanContent && (
            // The fallback is the same text unstyled, so a slow chunk shows the
            // answer rather than a gap.
            <div className="min-w-0 space-y-2 [grid-area:1/1]">
              <ChunkErrorBoundary
                onRetry={Markdown.reset}
                renderFallback={({ retry }) => (
                  <div className="space-y-2">
                    <div className="prose-hub prose-chat whitespace-pre-wrap">{shownContent}</div>
                    <button type="button" onClick={retry} className="btn btn-sm btn-gray">
                      {t("chat.errors.chunk_markdown_retry")}
                    </button>
                  </div>
                )}
              >
                <Suspense
                  fallback={
                    <div className="prose-hub prose-chat whitespace-pre-wrap">{shownContent}</div>
                  }
                >
                  <Markdown compact streaming={revealing} animate={revealing}>
                    {shownContent}
                  </Markdown>
                </Suspense>
              </ChunkErrorBoundary>
              {isLatestAssistant && isBusy && running.length === 0 && (
                <div
                  role="status"
                  aria-live="polite"
                  className="flex items-center gap-2 pt-0.5 animate-fade-in"
                >
                  <AssistantSparkle size={14} />
                  <span className="sr-only">
                    {t("chat.replying", { defaultValue: "Replying…" })}
                  </span>
                </div>
              )}
              {showCopy && <CopyMessageButton text={cleanContent} />}
            </div>
          )}
        </div>
      )}

      {message.widgets && message.widgets.length > 0 && (
        <ChunkErrorBoundary
          variant="compact"
          message={t("chat.errors.chunk_widgets_failed")}
          onRetry={ChatWidgets.reset}
        >
          <Suspense fallback={<ChatWidgetsFallback count={message.widgets!.length} />}>
            <ChatWidgets
              widgets={message.widgets}
              onActionPrompt={onActionPrompt}
              onEscalate={onEscalate}
              resolvedApprovalIds={resolvedApprovalIds}
              resolvedEscalations={resolvedEscalations}
              canRequest={canRequest}
              disabled={offline}
            />
          </Suspense>
        </ChunkErrorBoundary>
      )}

      {isLatestAssistant && !hasPendingConfirmation && effectiveOptions.length > 0 && (
        <div className="flex flex-wrap gap-2.5 pt-1.5 animate-fade-up">
          {effectiveOptions.map((option, i) => {
            const label = typeof option === "string" ? option : option.label;
            const resolvedIntent = classifyOptionIntent(option, ownerName);
            const chipToneClass =
              resolvedIntent === "escalate"
                ? "bg-violet/[0.14] text-violet hover:bg-violet/20"
                : resolvedIntent === "solved"
                  ? "bg-positive/[0.12] text-positive hover:bg-positive/20"
                  : resolvedIntent === "failed"
                    ? "bg-warning/[0.14] text-warning hover:bg-warning/20"
                    : "btn-gray";
            const chipIcon =
              resolvedIntent === "escalate" ? (
                <SendIcon className="h-4 w-4 shrink-0" />
              ) : resolvedIntent === "solved" ? (
                <CheckIcon className="h-4 w-4 shrink-0 [stroke-width:2.4]" />
              ) : resolvedIntent === "failed" ? (
                <AlertIcon className="h-4 w-4 shrink-0" />
              ) : null;
            const chipDisabled = Boolean(isBusy) || (Boolean(offline) && resolvedIntent !== "other");
            return (
              <button
                key={`${label}-${i}`}
                type="button"
                disabled={chipDisabled}
                aria-label={
                  offline && resolvedIntent !== "other"
                    ? `${label} — ${t("common.offlineBanner")}`
                    : undefined
                }
                onClick={() => onSelectOption?.(option, resolvedIntent)}
                className={[
                  "btn h-auto min-h-[44px] whitespace-normal px-4 py-2.5 text-left shadow-[inset_0_0_0_1px_rgb(255_255_255/0.07)]",
                  chipToneClass,
                ].join(" ")}
              >
                {chipIcon}
                <span>{label}</span>
              </button>
            );
          })}
        </div>
      )}

      {hasError && (
        <ErrorNotice
          code={message.error}
          rawMessage={message.errorText}
          onRetry={canRetry ? handleRetry : undefined}
          disabled={offline}
        />
      )}

      {confirmations.map((confirmation) => (
        <ChunkErrorBoundary
          key={confirmation.token}
          variant="compact"
          message={t("chat.errors.chunk_confirmation_failed")}
          onRetry={ConfirmationCard.reset}
        >
          <Suspense
            fallback={
              <ConfirmationCardFallback
                compact={confirmation.state === "cancelled" || confirmation.state === "resolved"}
              />
            }
          >
            <ConfirmationCard
              confirmation={confirmation}
              username={username}
              isBusy={Boolean(isBusy)}
              offline={Boolean(offline)}
              onConfirm={(ratingKey) => onConfirm(message.id, confirmation.token, ratingKey)}
              onCancel={() => onCancel(message.id, confirmation.token)}
              onCheckStatus={
                onCheckConfirmationStatus
                  ? () => onCheckConfirmationStatus(message.id, confirmation.token)
                  : undefined
              }
            />
          </Suspense>
        </ChunkErrorBoundary>
      ))}
    </div>
  );
});

function legacyCopyText(text: string): boolean {
  if (typeof document === "undefined") return false;
  const previousFocus = document.activeElement as HTMLElement | null;
  const field = document.createElement("textarea");
  field.value = text;
  field.setAttribute("readonly", "");
  field.style.cssText = "position:fixed;inset-block-start:0;opacity:0";
  document.body.append(field);
  field.select();
  try {
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    field.remove();
    previousFocus?.focus?.({ preventScroll: true });
  }
}

let lastCopyAnnouncement = "";

function CopyMessageButton({ text }: { text: string }) {
  const { t } = useTranslation();
  const [status, setStatus] = useState<"idle" | "copied" | "failed">("idle");
  const [announcement, setAnnouncement] = useState("");
  const timerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (timerRef.current != null) window.clearTimeout(timerRef.current);
    },
    [],
  );

  const handleCopy = async () => {
    if (timerRef.current != null) window.clearTimeout(timerRef.current);
    let ok = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        ok = true;
      }
    } catch {
      ok = false;
    }
    if (!ok) {
      ok = legacyCopyText(text);
    }

    let msg = ok
      ? t("chat.copied", { defaultValue: "Copied" })
      : t("chat.copyFailed", { defaultValue: "Copy failed" });
    if (msg === lastCopyAnnouncement) msg += "\u00A0";
    lastCopyAnnouncement = msg;

    setStatus(ok ? "copied" : "failed");
    setAnnouncement("");
    requestAnimationFrame(() => setAnnouncement(msg));

    timerRef.current = window.setTimeout(() => {
      setStatus("idle");
      setAnnouncement("");
    }, 2000);
  };

  return (
    <div className="flex items-center gap-2 pt-0.5">
      <button
        type="button"
        onClick={() => void handleCopy()}
        data-copied={status === "copied" ? "true" : undefined}
        aria-label={t("chat.copyMessage", { defaultValue: "Copy reply" })}
        className="btn btn-sm gap-1.5 bg-fill px-3 text-footnote font-medium text-label-2 hover:bg-fill-2 hover:text-label data-[copied=true]:bg-positive/[0.12] data-[copied=true]:text-positive active:bg-fill-3 active:text-label"
      >
        {status === "copied" ? (
          <CheckIcon className="h-3.5 w-3.5 text-positive [stroke-width:2.5] animate-pop-in" />
        ) : (
          <CopyIcon className="h-3.5 w-3.5" />
        )}
        <span>{t("chat.copyMessage", { defaultValue: "Copy" })}</span>
      </button>
      <span
        role="status"
        className={`text-footnote transition-opacity duration-200 ${
          status === "copied"
            ? "text-positive opacity-100"
            : status === "failed"
              ? "text-danger opacity-100"
              : "sr-only opacity-0"
        }`}
      >
        {announcement}
      </span>
    </div>
  );
}

export function ThreadLoadRecoveryCard({
  error,
  offline = false,
  onRetry,
  onNewChat,
}: {
  error: ThreadLoadError;
  offline?: boolean;
  onRetry: (id: number) => void;
  onNewChat: () => void;
}) {
  const { t } = useTranslation();
  const isNotFound = error.kind === "not_found";
  const isOffline = offline && !isNotFound;
  const title = isNotFound
    ? t("chat.errors.conversation_not_found_title")
    : isOffline
      ? t("chat.errors.conversation_offline_title")
      : t("chat.errors.conversation_load_failed_title");
  const description = isNotFound
    ? t("chat.errors.conversation_not_found")
    : isOffline
      ? t("chat.errors.conversation_offline")
      : t("chat.errors.conversation_load_failed");

  return (
    <section
      aria-label={title}
      className="flex flex-1 items-center justify-center py-6"
    >
      <div
        role="alert"
        className="w-full max-w-[460px] rounded-card border border-accent/25 bg-surface-solid p-6 shadow-[0_20px_50px_rgb(0_0_0/0.45)] sm:p-7"
      >
        <div className="flex items-start gap-3.5">
          <div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-accent/25 bg-accent/[0.12] text-accent-text">
            <AlertIcon className="h-5 w-5" />
          </div>
          <div className="flex min-w-0 flex-col gap-1.5">
            <h2 className="text-body font-semibold tracking-tight text-label">
              {title}
            </h2>
            <p className="text-subhead leading-relaxed text-label-2">
              {description}
            </p>
          </div>
        </div>
        <div className="mt-6 flex flex-wrap items-center justify-end gap-3">
          {!isNotFound && (
            <button
              type="button"
              onClick={() => onRetry(error.conversationId)}
              className="btn btn-sm btn-gray shrink-0 gap-1.5 border border-sep"
            >
              <RefreshIcon className="h-3.5 w-3.5 text-label-2" />
              <span>{t("common.retry")}</span>
            </button>
          )}
          <button
            type="button"
            onClick={onNewChat}
            className="btn btn-sm btn-filled shrink-0 gap-1.5"
          >
            <ComposeIcon className="h-3.5 w-3.5" />
            <span>{t("chat.newChat")}</span>
          </button>
        </div>
      </div>
    </section>
  );
}

export function ErrorNotice({
  code,
  rawMessage,
  onRetry,
  disabled = false,
}: {
  code?: string;
  rawMessage?: string;
  onRetry?: () => void;
  disabled?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const { sessionExpired } = useAuth();
  const base = code ? code.split(":")[0] : "";
  const isCooldown = !rawMessage && isCooldownErrorCode(code);
  const initialSeconds = useMemo(
    () => (isCooldown ? parseCooldownSeconds(code) : 0),
    [code, isCooldown],
  );
  const [remainingSeconds, setRemainingSeconds] = useState(initialSeconds);

  useEffect(() => {
    setRemainingSeconds(initialSeconds);
    if (initialSeconds <= 0) return;
    const deadline = Date.now() + initialSeconds * 1000;
    const timer = window.setInterval(() => {
      const left = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
      setRemainingSeconds(left);
      if (left <= 0) {
        window.clearInterval(timer);
      }
    }, 1000);
    return () => window.clearInterval(timer);
  }, [code, initialSeconds]);

  const countdownLabel = formatCooldownDuration(remainingSeconds, i18n.language || "en");
  const isCoolingDown = isCooldown && remainingSeconds > 0;

  let text: string;
  if (rawMessage) {
    text = rawMessage;
  } else if (base === "rate_limited") {
    text =
      remainingSeconds > 0
        ? t("chat.errors.rate_limited_countdown", { time: countdownLabel })
        : initialSeconds > 0
          ? t("chat.errors.cooldown_ready")
          : t("chat.errors.rate_limited_generic", {
              defaultValue: t("chat.errors.assistant_rate_limited"),
            });
  } else if (base === "assistant_unavailable") {
    text =
      remainingSeconds > 0
        ? t("chat.errors.assistant_unavailable", { seconds: remainingSeconds })
        : initialSeconds > 0
          ? t("chat.errors.cooldown_ready")
          : t("chat.errors.assistant_unavailable_generic", {
              defaultValue: t("chat.errors.assistant_unreachable"),
            });
  } else if (base === "assistant_rate_limited" && isCooldown) {
    text =
      remainingSeconds > 0
        ? t("chat.errors.assistant_rate_limited_countdown", { seconds: remainingSeconds })
        : t("chat.errors.cooldown_ready");
  } else if (base === "unauthorized") {
    text = sessionExpired
      ? t("chat.errors.unauthorized", {
          defaultValue: "Your session expired. Sign in again to continue.",
        })
      : t("chat.errors.unauthorized_restored", {
          defaultValue: "You're signed back in. Try again to send your message.",
        });
  } else if (base === "request_timeout") {
    text = t("common.requestTimeout");
  } else if (base === "offline") {
    text = t("common.offlineBanner");
  } else {
    text = t(`chat.errors.${base}`, { defaultValue: t("chat.errors.assistant_error") });
  }

  const showHelp =
    !rawMessage &&
    (base === "assistant_unreachable" ||
      base === "assistant_not_configured" ||
      base === "assistant_rate_limited" ||
      base === "assistant_unavailable" ||
      base === "assistant_error" ||
      base === "escalation_failed" ||
      base === "rate_limited");
  const showRetry =
    Boolean(onRetry) &&
    base !== "assistant_not_configured" &&
    !(base === "unauthorized" && sessionExpired);
  const showSignIn = !rawMessage && base === "unauthorized" && sessionExpired;
  const retryLabel = isCoolingDown
    ? t("chat.errors.retryIn", { time: countdownLabel })
    : base === "escalation_failed"
      ? t("chat.errors.retryEscalation")
      : t("common.retry");

  return (
    <div
      role="alert"
      className="flex flex-col gap-3.5 rounded-[18px] border border-warning/25 bg-warning/[0.1] p-4"
    >
      <div className="flex min-w-0 items-start gap-3">
        <AlertIcon className="mt-0.5 h-5 w-5 shrink-0 text-warning" />
        <p className="text-subhead text-label">{text}</p>
      </div>
      {(showHelp || showRetry || showSignIn) && (
        <div className="flex flex-wrap items-center justify-end gap-2.5">
          {showHelp && (
            <ChatLink
              to="/guides"
              className={`btn btn-sm shrink-0 ${showRetry ? "btn-gray" : "btn-tinted"}`}
            >
              {t("chat.errors.openHelp")}
            </ChatLink>
          )}
          {showRetry && (
            <ChatActionButton
              type="button"
              onClick={onRetry}
              disabled={disabled || isCoolingDown}
              className="btn btn-sm btn-tinted shrink-0 gap-1.5"
            >
              <RefreshIcon className="h-3.5 w-3.5" />
              <span>{retryLabel}</span>
            </ChatActionButton>
          )}
          {showSignIn && (
            <button
              type="button"
              onClick={() => {
                triggerInPlaceSignIn();
              }}
              className="btn btn-sm btn-filled shrink-0"
            >
              {t("chat.errors.signIn")}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** Height-reserved stand-ins while the lazy widget/card chunks arrive. */
function ChatWidgetsFallback({ count }: { count: number }) {
  const { t } = useTranslation();
  return (
    <div role="status" aria-label={t("common.loading")} className="space-y-3 pt-1">
      {Array.from({ length: count }, (_, i) => (
        <div
          key={i}
          className="min-h-[128px] rounded-card bg-surface p-4 sm:p-5"
        >
          <div className="flex items-start gap-3">
            <div className="skeleton h-10 w-10 shrink-0 rounded-[11px]" />
            <div className="min-w-0 flex-1 space-y-2 pt-0.5">
              <div className="skeleton h-4 w-2/5" />
              <div className="skeleton h-3.5 w-3/5" />
            </div>
          </div>
          <div className="mt-4 space-y-2 rounded-[16px] bg-surface-2 p-3.5">
            <div className="skeleton h-3.5 w-3/4" />
            <div className="skeleton h-3 w-1/2" />
          </div>
        </div>
      ))}
    </div>
  );
}

function ConfirmationCardFallback({ compact = false }: { compact?: boolean }) {
  const { t } = useTranslation();
  if (compact) {
    return (
      <div
        role="status"
        aria-label={t("common.loading")}
        className="flex min-h-[56px] items-center gap-3 rounded-card bg-surface px-4 py-3"
      >
        <div className="skeleton h-8 w-8 shrink-0 rounded-[10px]" />
        <div className="skeleton h-4 w-2/3" />
      </div>
    );
  }
  return (
    <div
      role="status"
      aria-label={t("common.loading")}
      className="min-h-[216px] rounded-card bg-surface p-4 sm:p-5"
    >
      <div className="flex items-start gap-3">
        <div className="skeleton h-10 w-10 shrink-0 rounded-[11px]" />
        <div className="min-w-0 flex-1 space-y-2 pt-0.5">
          <div className="skeleton h-4 w-1/2" />
          <div className="skeleton h-3.5 w-3/4" />
        </div>
      </div>
      <div className="mt-4 flex items-center gap-3.5 rounded-[16px] bg-surface-2 p-3">
        <div className="skeleton h-[60px] w-10 shrink-0 rounded-lg" />
        <div className="min-w-0 flex-1 space-y-2">
          <div className="skeleton h-4 w-2/3" />
          <div className="skeleton h-3.5 w-1/3" />
        </div>
      </div>
      <div className="mt-4 flex gap-2.5">
        <div className="skeleton h-11 w-24 rounded-full" />
        <div className="skeleton h-11 flex-1 rounded-full" />
      </div>
    </div>
  );
}

export { MobileChatNoticeSlot };
