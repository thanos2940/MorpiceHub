import {
  Suspense,
  forwardRef,
  lazy,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type ReactNode,
} from "react";
import { motion } from "framer-motion";
import { useTranslation } from "react-i18next";
import { Link, useLocation, useNavigate, useNavigationType } from "react-router-dom";

import { SPRING_SNAPPY } from "../components/Motion";
import { Toast, type ToastData } from "../components/Toast";

import {
  api,
  streamChat,
  type AdminApprovalConfirmation,
  type AdminInviteUserConfirmation,
  type AdminRemediateDownloadConfirmation,
  type AdminReplyEscalationConfirmation,
  type AdminRevertTimingConfirmation,
  type ChatEvent,
  type ChatOption,
  type ChatOptionObject,
  type ChatWidget,
  type ConfirmationKind,
  type ConfirmationPayload,
  type DownloadConfirmation,
  type DownloadItem,
  type MediaCandidate,
  type PersistedConfirmation,
  type PlaybackCheckupIssue,
  type PlaybackSession,
  type QuotaWarning,
  type RemoveWatchlistConfirmation,
  type RescueLeavingSoonConfirmation,
  type StreamChatOptions,
  type SubtitleConfirmation,
  type TimingConfirmation,
  type UserEscalation,
} from "../api";
import { useAppConfig } from "../appConfig";
import { useAuth } from "../auth";
import {
  AlertIcon,
  ArrowDownIcon,
  ArrowUpIcon,
  CheckIcon,
  ChevronRight,
  ClockIcon,
  ComposeIcon,
  DiscordIcon,
  FilmIcon,
  HistoryIcon,
  LightbulbIcon,
  PlayIcon,
  SendIcon,
  ShieldIcon,
  SparklesIcon,
  Spinner,
  StopIcon,
  SubtitlesIcon,
  TrashIcon,
  UserIcon,
  WrenchIcon,
  XIcon,
  ZapIcon,
} from "../components/Icons";
// react-markdown and remark-gfm are ~48kB gzipped and the landing screen — the
// most-visited view in the app — renders no markdown at all. Deferred so the
// first paint doesn't pay for it, and warmed on send so it has almost always
// arrived by the time the first token does.
const Markdown = lazy(() => import("../components/Markdown"));
const warmMarkdown = () => void import("../components/Markdown");
import { ChatWidgets } from "../components/ChatWidgets";
import { BarButton, NavBar } from "../components/NavBar";
import { NotifyPrompt } from "../components/Notifications";
import { PWAInstallBanner } from "../components/PWAInstallPrompt";
import { Sheet } from "../components/Sheet";
import { ChatThreadSkeleton, FadeImage } from "../components/Skeleton";
import { SwipeRow } from "../components/SwipeRow";
import { SidebarSlot } from "../components/SidebarSlot";
import { usePolling } from "../hooks/usePolling";
import { useTabReselect } from "../hooks/useTabReselect";
import { getCleanMediaTitle, humanTimeLeft, parseOptions } from "../utils/media";

interface Confirmation {
  token: string;
  kind: ConfirmationKind;
  candidates?: MediaCandidate[];
  download?: DownloadConfirmation;
  subtitle?: SubtitleConfirmation;
  timing?: TimingConfirmation;
  remove?: RemoveWatchlistConfirmation;
  rescue?: RescueLeavingSoonConfirmation;
  quotaWarning?: QuotaWarning | null;
  /** After a subtitle request: this account has no device set up for notifications. */
  offerPush?: boolean;
  summary?: string;
  sessionCount?: number;
  activeStream?: {
    title?: string;
    player?: string;
    is_transcoding?: boolean;
  };
  approval?: AdminApprovalConfirmation;
  remediation?: AdminRemediateDownloadConfirmation;
  escalation?: AdminReplyEscalationConfirmation;
  invite?: AdminInviteUserConfirmation;
  revert?: AdminRevertTimingConfirmation;
  state: "pending" | "sending" | "resolved" | "cancelled";
  outcome?: string;
}

interface PendingImage {
  base64: string;
  mimeType: "image/jpeg" | "image/png" | "image/webp";
  previewUrl: string;
  name: string;
}

interface RetryPayload {
  text: string;
  stream?: PlaybackSession | null;
  options?: StreamChatOptions;
  imagePreviewUrl?: string;
}

interface RetryEscalationPayload {
  summary?: string;
  forceNew?: boolean;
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
  error?: string;
  attachedStream?: PlaybackSession;
  imagePreviewUrl?: string;
  retryPayload?: RetryPayload;
  retryOpenConversationId?: number;
  retryEscalation?: RetryEscalationPayload;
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

async function compressImageFile(file: File): Promise<PendingImage> {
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
        };
      }
    }

    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("canvas_unavailable");
    ctx.fillStyle = "#141211";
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

// --- Option-chip classification -------------------------------------------
// Shared by the chip renderer and the tap handler, which used to carry their
// own copies of the owner pattern.
//
// These deliberately avoid `\b`. JavaScript's word boundary is ASCII-only, so
// `/\bάλλο\b/` can never match — every character of "άλλο" is a non-`\w`, so
// the boundary assertion fails on both sides. That silently broke the "Άλλο"
// ("Other") chip for the Greek-speaking majority of this hub: instead of
// focusing the text box so they could describe the problem, it fired the bare
// word "Άλλο" at the assistant as a message.
const SOLVED_OPTION_RE = /(?:λύθηκε|ευχαριστώ|fixed|thanks|solved)/i;
const FAILED_OPTION_RE = /(?:δεν δούλεψε|did not work|failed)/i;

// "άλλο" unaccented too: models and users both drop the tonos.
const OTHER_OPTION_WORDS = new Set(["other", "type", "άλλο", "αλλο"]);

/** Unicode-aware word split, so Greek options classify like English ones. */
function isOtherOption(option: string): boolean {
  if (option.includes("...") || option.includes("…")) return true;
  return option
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .some((word) => OTHER_OPTION_WORDS.has(word));
}

function matchesOwnerOption(label: string, ownerName: string): boolean {
  if (/(?:discord|ιδιοκτήτ|owner)/i.test(label)) return true;
  const clean = ownerName.trim().toLocaleLowerCase();
  if (!clean) return false;
  const lower = label.toLocaleLowerCase();
  if (lower.includes(clean)) return true;
  if (clean.length >= 4 && lower.includes(clean.slice(0, -1))) return true;
  return false;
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

interface ChatHistoryItem {
  id: number;
  title: string;
  updated_at: string;
}

export interface ChatComposerHandle {
  focus: () => void;
  clear: () => void;
}

function formatWhen(iso: string, lang: "el" | "en"): string {
  return new Date(iso).toLocaleDateString(lang === "el" ? "el-GR" : "en-US", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function autosizeTextarea(el: HTMLTextAreaElement | null): void {
  if (!el) return;
  el.style.height = "auto";
  el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
}

const ChatPage = memo(function ChatPage({ active = true }: { active?: boolean }) {
  const { t, i18n } = useTranslation();
  const { user, refresh } = useAuth();
  const { owner_name: ownerName } = useAppConfig();
  const location = useLocation();
  const navigate = useNavigate();
  const navigationType = useNavigationType();

  /**
   * Clear the one-shot router state a hand-off arrived with.
   *
   * Not `window.history.replaceState({}, …)`: react-router keeps `{usr, key,
   * idx}` in `history.state`, and replacing the whole object drops `idx`,
   * which is what the router uses to track its position in the stack. Doing
   * that desynced back-navigation for the rest of the session.
   */
  const clearNavState = useCallback(() => {
    navigate({ pathname: location.pathname, search: location.search }, { replace: true, state: null });
  }, [navigate, location.pathname, location.search]);

  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [loadingConversation, setLoadingConversation] = useState(false);
  const [busy, setBusy] = useState(false);
  const [conversationId, setConversationId] = useState<number | null>(null);
  const [history, setHistory] = useState<ChatHistoryItem[]>([]);
  const [showHistory, setShowHistory] = useState(false);
  const [showJumpToLatest, setShowJumpToLatest] = useState(false);
  const [atTop, setAtTop] = useState(true);
  const [toast, setToast] = useState<ToastData | null>(null);

  // Live Stream Telemetry & Active Downloads State
  const [activeSession, setActiveSession] = useState<PlaybackSession | null>(null);
  const [activeDownloads, setActiveDownloads] = useState<DownloadItem[]>([]);
  const [checkup, setCheckup] = useState<PlaybackCheckupIssue | null>(null);
  const [ownerReply, setOwnerReply] = useState<UserEscalation | null>(null);

  // Attached Stream & Ephemeral Image UX State
  const [attachedStream, setAttachedStream] = useState<PlaybackSession | null>(null);
  const [pendingImage, setPendingImage] = useState<PendingImage | null>(null);
  const [imageError, setImageError] = useState<string | null>(null);
  const userDetachedRef = useRef(false);

  const scrollRef = useRef<HTMLDivElement>(null);
  const landingComposerRef = useRef<ChatComposerHandle>(null);
  const threadComposerRef = useRef<ChatComposerHandle>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const openConversationSeqRef = useRef(0);
  const loadingConversationRef = useRef(false);
  loadingConversationRef.current = loadingConversation;
  const lastHandledKeyRef = useRef<string | null>(null);

  // The page stays mounted (hidden) while another tab is open. A hidden pane
  // reports a zero scroll height, so these remember where the reader was.
  const activeRef = useRef(active);
  activeRef.current = active;
  const savedScrollRef = useRef(0);
  const nearBottomRef = useRef(true);
  // Set when the user themselves adds to the thread (sending, tapping an
  // option, escalating): the view follows them down even from far up.
  const followRef = useRef(false);

  // Read by callbacks that need the current state without changing identity
  // when it updates, preserving React.memo bail-out on MessageBubble and history views.
  const messagesRef = useRef<ChatMessage[]>(messages);
  messagesRef.current = messages;
  const pendingImageRef = useRef<PendingImage | null>(pendingImage);
  pendingImageRef.current = pendingImage;
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const conversationIdRef = useRef(conversationId);
  conversationIdRef.current = conversationId;
  const attachedStreamRef = useRef<PlaybackSession | null>(attachedStream);
  attachedStreamRef.current = attachedStream;
  const activeSessionRef = useRef<PlaybackSession | null>(activeSession);
  activeSessionRef.current = activeSession;
  const locationRef = useRef(location);
  locationRef.current = location;

  // rAF-batched SSE text buffer and scroll/auto-scroll frame handles.
  const pendingTextRef = useRef<{ messageId: string; text: string } | null>(null);
  const textFlushRafRef = useRef<number | null>(null);
  const scrollRafRef = useRef<number | null>(null);
  const autoScrollRafRef = useRef<number | null>(null);
  const pendingScrollRestoreRef = useRef(false);

  const lang = (i18n.language === "el" ? "el" : "en") as "el" | "en";

  const attachImageFile = useCallback(
    async (file: File) => {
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
    [lang, t],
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

  // Poll for active stream session & active torrent downloads
  const checkTelemetry = useCallback(async () => {
    try {
      const [mineRes, dlRes] = await Promise.allSettled([
        api.myStatus(),
        api.downloads(),
      ]);
      if (mineRes.status === "fulfilled" && mineRes.value.sessions?.length > 0) {
        const sessions = mineRes.value.sessions;
        const firstSession = sessions[0];
        setActiveSession(firstSession);
        setAttachedStream((prev) => {
          if (prev) {
            const match = sessions.find((s: PlaybackSession) => s.session_key === prev.session_key);
            return match || prev;
          }
          return userDetachedRef.current ? null : firstSession;
        });
      } else {
        setActiveSession(null);
      }
      if (dlRes.status === "fulfilled" && dlRes.value.downloads?.length > 0) {
        setActiveDownloads(dlRes.value.downloads);
      } else {
        setActiveDownloads([]);
      }
    } catch {
      setActiveSession(null);
      setActiveDownloads([]);
    }
  }, []);

  // Backs right off when there is nothing playing and nothing downloading —
  // which, for most people most of the time, is the normal state of the hub.
  // Paused entirely while another tab is in front.
  usePolling(checkTelemetry, {
    activeMs: 12_000,
    idleMs: 45_000,
    isActive: Boolean(activeSession) || activeDownloads.length > 0,
    enabled: active,
  });

  const loadHistory = useCallback(async () => {
    try {
      const { conversations } = await api.conversations();
      setHistory(conversations);
    } catch {
      /* history is a convenience; failing to load it is not worth surfacing */
    }
  }, []);

  useEffect(() => {
    void loadHistory();
  }, [loadHistory]);

  useEffect(() => {
    let mounted = true;
    void Promise.allSettled([api.playbackCheckup(), api.myEscalations()]).then(
      ([checkupRes, escalationsRes]) => {
        if (!mounted) return;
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
      },
    );
    return () => {
      mounted = false;
    };
  }, []);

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
    if (!activeRef.current || textFlushRafRef.current !== null) return;
    textFlushRafRef.current = requestAnimationFrame(() => {
      textFlushRafRef.current = null;
      if (!activeRef.current) return;
      flushPendingText();
    });
  }, [flushPendingText]);

  // Cancel any pending rAF handles on unmount.
  useEffect(() => {
    return () => {
      cancelScheduledTextFlush();
      if (scrollRafRef.current !== null) {
        cancelAnimationFrame(scrollRafRef.current);
        scrollRafRef.current = null;
      }
      if (autoScrollRafRef.current !== null) {
        cancelAnimationFrame(autoScrollRafRef.current);
        autoScrollRafRef.current = null;
      }
    };
  }, [cancelScheduledTextFlush]);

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
      return;
    }
    if (!returned) return;
    const flushed = flushPendingText();
    if (flushed) {
      pendingScrollRestoreRef.current = true;
      return;
    }
    if (!el) return;
    el.scrollTop =
      messagesRef.current.length > 0 && nearBottomRef.current
        ? el.scrollHeight
        : savedScrollRef.current;
  }, [active, cancelScheduledTextFlush, flushPendingText]);

  useLayoutEffect(() => {
    if (!pendingScrollRestoreRef.current || !activeRef.current) return;
    pendingScrollRestoreRef.current = false;
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop =
      messagesRef.current.length > 0 && nearBottomRef.current
        ? el.scrollHeight
        : savedScrollRef.current;
  }, [messages]);

  // Keep the newest message in view as tokens stream in if already near the
  // bottom. Layout reads and writes are batched into one rAF per commit.
  useEffect(() => {
    if (!activeRef.current || messages.length === 0) return;
    if (autoScrollRafRef.current !== null) {
      cancelAnimationFrame(autoScrollRafRef.current);
    }
    autoScrollRafRef.current = requestAnimationFrame(() => {
      autoScrollRafRef.current = null;
      const el = scrollRef.current;
      if (!el || !activeRef.current || messagesRef.current.length === 0) return;
      const { scrollHeight, scrollTop, clientHeight } = el;
      const isNearBottom = scrollHeight - scrollTop - clientHeight < 220;
      if (followRef.current) {
        followRef.current = false;
        el.scrollTo({ top: scrollHeight, behavior: "smooth" });
        setShowJumpToLatest((prev) => (prev ? false : prev));
      } else if (isNearBottom) {
        if (busyRef.current) {
          el.scrollTop = scrollHeight;
        } else {
          el.scrollTo({
            top: scrollHeight,
            behavior: "smooth",
          });
        }
      } else {
        setShowJumpToLatest((prev) => (prev ? prev : true));
      }
    });
    return () => {
      if (autoScrollRafRef.current !== null) {
        cancelAnimationFrame(autoScrollRafRef.current);
        autoScrollRafRef.current = null;
      }
    };
  }, [messages, busy]);

  // Scrolling back up during a long answer shouldn't strand the reader.
  // Coalesced per animation frame and only triggers state updates on boolean flips.
  const handleScroll = useCallback(() => {
    if (!activeRef.current || scrollRafRef.current !== null) return;
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = null;
      const el = scrollRef.current;
      if (!el || !activeRef.current) return;
      const scrollTop = el.scrollTop;
      const distance = el.scrollHeight - scrollTop - el.clientHeight;
      savedScrollRef.current = scrollTop;
      nearBottomRef.current = distance < 220;
      const nextAtTop = scrollTop < 4;
      const nextShowJump = distance > 220 && messagesRef.current.length > 0;
      setAtTop((prev) => (prev === nextAtTop ? prev : nextAtTop));
      setShowJumpToLatest((prev) => (prev === nextShowJump ? prev : nextShowJump));
    });
  }, []);

  const resetChatLocal = useCallback(() => {
    openConversationSeqRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    cancelScheduledTextFlush();
    pendingTextRef.current = null;
    busyRef.current = false;
    conversationIdRef.current = null;
    setBusy(false);
    setLoadingConversation(false);
    setMessages([]);
    setConversationId(null);
    setPendingImage(null);
    setImageError(null);
    setShowHistory(false);
    setShowJumpToLatest(false);
    scrollRef.current?.scrollTo({ top: 0 });
  }, [cancelScheduledTextFlush]);

  const ensureChatHistoryEntry = useCallback(() => {
    if (
      locationRef.current.pathname === "/" &&
      !locationRef.current.search.includes("chat=")
    ) {
      navigate({ pathname: "/", search: "?chat=1" });
    }
  }, [navigate]);

  const startNewChat = useCallback(() => {
    const hadChatEntry =
      locationRef.current.pathname === "/" &&
      locationRef.current.search.includes("chat=");
    resetChatLocal();
    if (hadChatEntry) {
      navigate(-1);
    }
  }, [navigate, resetChatLocal]);

  // Mobile Back button closes an open chat and returns to the landing screen
  // instead of exiting the app. Switching to another tab and back preserves
  // the conversation (PUSH, not POP) and restores the `?chat=1` entry so Back
  // still closes it cleanly afterwards.
  useEffect(() => {
    if (!active) return;
    const hasChatParam = location.search.includes("chat=");
    const hasOpenThread = messagesRef.current.length > 0 || loadingConversationRef.current;
    if (navigationType === "POP" && !hasChatParam && hasOpenThread) {
      resetChatLocal();
    } else if (navigationType !== "POP" && !hasChatParam && hasOpenThread) {
      navigate({ pathname: "/", search: "?chat=1" }, { replace: true });
    }
  }, [active, navigationType, location.search, navigate, resetChatLocal]);

  // Tapping the Assistant tab icon closes an active chat and returns home,
  // or scrolls to the top when already on the landing screen.
  useTabReselect("/", () => {
    if (messagesRef.current.length > 0 || loadingConversationRef.current) {
      startNewChat();
    } else {
      scrollRef.current?.scrollTo({ top: 0, behavior: "smooth" });
    }
  });

  const jumpToLatest = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    setShowJumpToLatest(false);
  }, []);

  const handleEventFor = useCallback(
    (assistantMessageId: string, event: ChatEvent) => {
      const targetPatch = (fn: (m: ChatMessage) => ChatMessage) =>
        patchMessageById(assistantMessageId, fn);

      switch (event.type) {
        case "thinking":
          flushPendingText(assistantMessageId);
          targetPatch((m) => ({ ...m, isThinking: true }));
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
          flushPendingText(assistantMessageId);
          targetPatch((m) => {
            const existing = m.widgets ?? [];
            const incomingTitle = "title" in event.widget ? event.widget.title : "";
            const dup = existing.some(
              (w) =>
                w.kind === event.widget.kind &&
                ("title" in w ? w.title : "") === incomingTitle,
            );
            if (dup) return m;
            return { ...m, widgets: [...existing, event.widget] };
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
          targetPatch((m) => ({ ...m, isThinking: false }));
          conversationIdRef.current = event.conversation_id;
          setConversationId(event.conversation_id);
          void loadHistory();
          break;

        case "error":
          flushPendingText(assistantMessageId);
          targetPatch((m) => ({ ...m, isThinking: false, error: event.code }));
          if (event.code === "unauthorized") {
            void refresh();
          }
          break;
      }
    },
    [patchMessageById, flushPendingText, scheduleTextFlush, loadHistory, refresh],
  );

  const send = useCallback(
    async (
      text: string,
      streamOverride?: PlaybackSession | null,
      chatOptions?: StreamChatOptions,
      extra?: {
        forceNewConversation?: boolean;
        retryMessageId?: string;
        imagePreviewUrl?: string;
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
              }
            : pendingImageRef.current;

      const hasImage = Boolean(
        imageToUse?.base64 || (chatOptions?.imageBase64 && chatOptions?.imageMimeType),
      );
      if ((!trimmed && !hasImage) || busyRef.current) return;

      openConversationSeqRef.current += 1;
      setLoadingConversation(false);

      const forceNew = Boolean(extra?.forceNewConversation);
      if (forceNew) {
        abortRef.current?.abort();
        cancelScheduledTextFlush();
        pendingTextRef.current = null;
        conversationIdRef.current = null;
        setConversationId(null);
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

      const retryPayload: RetryPayload = {
        text: trimmed,
        stream: streamToAttach ?? null,
        options: effectiveOptions,
        imagePreviewUrl: previewUrl,
      };

      ensureChatHistoryEntry();
      if (!extra?.retryMessageId) {
        landingComposerRef.current?.clear();
        threadComposerRef.current?.clear();
        setPendingImage(null);
        setImageError(null);
      }
      busyRef.current = true;
      setBusy(true);
      setShowHistory(false);
      followRef.current = true;
      warmMarkdown();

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
          error: undefined,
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

      const controller = new AbortController();
      abortRef.current = controller;

      try {
        await streamChat({
          message: trimmed,
          conversationId: forceNew ? null : conversationIdRef.current,
          onEvent: (ev) => handleEventFor(assistantId, ev),
          signal: controller.signal,
          ...effectiveOptions,
        });
      } catch (err) {
        if (!controller.signal.aborted) {
          flushPendingText(assistantId);
          patchMessageById(assistantId, (m) => ({
            ...m,
            isThinking: false,
            error: isStreamConnectivityError(err) ? "assistant_unreachable" : "assistant_error",
          }));
        }
      } finally {
        flushPendingText(assistantId);
        patchMessageById(assistantId, (m) => ({
          ...m,
          isThinking: false,
          tools: m.tools.map((tool) => ({ ...tool, status: "done" as const })),
        }));
        busyRef.current = false;
        setBusy(false);
        abortRef.current = null;
      }
    },
    [
      handleEventFor,
      patchMessageById,
      ensureChatHistoryEntry,
      flushPendingText,
      cancelScheduledTextFlush,
    ],
  );

  const stopGenerating = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    flushPendingText();
    patchLast((m) => ({
      ...m,
      isThinking: false,
      tools: m.tools.map((tool) => ({ ...tool, status: "done" as const })),
    }));
    busyRef.current = false;
    setBusy(false);
  }, [flushPendingText, patchLast]);

  const openConversation = useCallback(async (id: number) => {
    const requestSeq = ++openConversationSeqRef.current;
    abortRef.current?.abort();
    abortRef.current = null;
    busyRef.current = false;
    setBusy(false);
    cancelScheduledTextFlush();
    pendingTextRef.current = null;
    setShowHistory(false);
    setPendingImage(null);
    setImageError(null);
    setLoadingConversation(true);
    ensureChatHistoryEntry();
    warmMarkdown();
    try {
      const conversation = await api.conversation(id);
      if (openConversationSeqRef.current !== requestSeq) return;
      conversationIdRef.current = id;
      setConversationId(id);
      setMessages(
        conversation.messages.map((m) => ({
          id: nextId(),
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
          confirmations: (m.confirmations ?? []).map((c: PersistedConfirmation) =>
            toConfirmation(c, c.state),
          ),
        })),
      );
    } catch {
      if (openConversationSeqRef.current !== requestSeq) return;
      // Tapping a conversation and having nothing at all happen reads as the
      // app being broken. Show the thread as failed rather than staying put.
      setMessages([
        {
          id: nextId(),
          role: "assistant",
          content: "",
          tools: [],
          error: "conversation_load_failed",
          retryOpenConversationId: id,
        },
      ]);
    } finally {
      if (openConversationSeqRef.current === requestSeq) {
        setLoadingConversation(false);
      }
    }
  }, [cancelScheduledTextFlush, ensureChatHistoryEntry]);

  const removeConversation = useCallback(
    async (id: number) => {
      try {
        await api.deleteConversation(id);
        if (id === conversationIdRef.current) startNewChat();
        await loadHistory();
      } catch {
        setToast({
          id: `delete-chat-${id}-${Date.now()}`,
          type: "error",
          title: t("chat.deleteFailedTitle"),
          message: t("chat.deleteFailedMessage"),
        });
      }
    },
    [loadHistory, startNewChat, t],
  );

  const resolveConfirmation = useCallback(
    async (messageId: string, token: string, ratingKey?: string) => {
      const target = messagesRef.current.find((m) => m.id === messageId);
      const targetConfirm = target?.confirmations?.find((c) => c.token === token);
      if (!targetConfirm) return;

      setMessages((current) =>
        current.map((m) =>
          m.id === messageId
            ? {
                ...m,
                confirmations: (m.confirmations ?? []).map((c) =>
                  c.token === token ? { ...c, state: "sending" as const } : c,
                ),
              }
            : m,
        ),
      );

      try {
        const result = await api.confirm(token, ratingKey);
        if (result.ok) {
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
                          }
                        : c,
                    ),
                  }
                : m,
            ),
          );
        } else {
          setMessages((current) =>
            current.map((m) =>
              m.id === messageId
                ? {
                    ...m,
                    confirmations: (m.confirmations ?? []).map((c) =>
                      c.token === token ? { ...c, state: "pending" as const } : c,
                    ),
                    error: result.message,
                  }
                : m,
            ),
          );
        }
      } catch {
        setMessages((current) =>
          current.map((m) =>
            m.id === messageId
              ? {
                  ...m,
                  confirmations: (m.confirmations ?? []).map((c) =>
                    c.token === token ? { ...c, state: "pending" as const } : c,
                  ),
                  error: t("common.error"),
                }
              : m,
          ),
        );
      }
    },
    [t],
  );

  const cancelConfirmation = useCallback(async (messageId: string, token: string) => {
    setMessages((current) =>
      current.map((m) =>
        m.id === messageId
          ? {
              ...m,
              confirmations: (m.confirmations ?? []).map((c) =>
                c.token === token ? { ...c, state: "cancelled" as const } : c,
              ),
            }
          : m,
      ),
    );
    try {
      const res = await api.cancelChatConfirmation(token);
      if (res.message) {
        setMessages((current) =>
          current.map((m) =>
            m.id === messageId
              ? {
                  ...m,
                  confirmations: (m.confirmations ?? []).map((c) =>
                    c.token === token
                      ? { ...c, state: "cancelled" as const, outcome: res.message }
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
  }, []);

  const triggerDiscordEscalation = useCallback(
    async (summary?: string, forceNew = false, retryMessageId?: string) => {
      if (busyRef.current && !forceNew) return;
      if (forceNew) {
        abortRef.current?.abort();
        cancelScheduledTextFlush();
        pendingTextRef.current = null;
        conversationIdRef.current = null;
        setConversationId(null);
      }
      busyRef.current = true;
      setBusy(true);
      setShowHistory(false);
      ensureChatHistoryEntry();
      if (retryMessageId) {
        patchMessageById(retryMessageId, (m) => ({
          ...m,
          error: undefined,
          confirmations: undefined,
        }));
      }
      try {
        const resp = await api.prepareEscalation(
          summary,
          forceNew ? null : conversationIdRef.current,
        );
        conversationIdRef.current = resp.conversation_id;
        setConversationId(resp.conversation_id);
        followRef.current = true;
        const confirmation: Confirmation = {
          token: resp.token,
          kind: "contact_owner",
          summary: resp.payload.summary,
          sessionCount: resp.payload.session_count,
          activeStream: resp.payload.active_stream,
          state: "pending",
        };
        if (retryMessageId) {
          patchMessageById(retryMessageId, (m) => ({
            ...m,
            error: undefined,
            retryEscalation: undefined,
            confirmations: [confirmation],
          }));
        } else {
          const escalationMsg: ChatMessage = {
            id: nextId(),
            role: "assistant",
            content: "",
            tools: [],
            confirmations: [confirmation],
          };
          setMessages((current) => (forceNew ? [escalationMsg] : [...current, escalationMsg]));
        }
      } catch {
        followRef.current = true;
        const retryEscalation: RetryEscalationPayload = { summary, forceNew };
        if (retryMessageId) {
          patchMessageById(retryMessageId, (m) => ({
            ...m,
            error: "escalation_failed",
            retryEscalation,
          }));
        } else {
          const errorMsg: ChatMessage = {
            id: nextId(),
            role: "assistant",
            content: "",
            tools: [],
            error: "escalation_failed",
            retryEscalation,
          };
          setMessages((current) => (forceNew ? [errorMsg] : [...current, errorMsg]));
        }
      } finally {
        busyRef.current = false;
        setBusy(false);
      }
    },
    [ensureChatHistoryEntry, patchMessageById, cancelScheduledTextFlush],
  );

  // Handle incoming contextual navigation state (prompt, escalate, subtitleContext, attachedStream).
  // Contextual jumps from other pages always start a clean new conversation.
  useEffect(() => {
    const state = location.state as {
      prompt?: string;
      escalate?: string;
      attachedStream?: PlaybackSession;
      subtitleRequestId?: number;
      subtitleContext?: Record<string, unknown>;
    } | null;

    if (!state || lastHandledKeyRef.current === location.key) return;
    const hasContextualState = Boolean(
      state.prompt || state.escalate || state.subtitleContext || state.attachedStream,
    );
    if (!hasContextualState) return;

    lastHandledKeyRef.current = location.key;

    if (state.attachedStream) {
      setAttachedStream(state.attachedStream);
      userDetachedRef.current = false;
    } else if (state.prompt || state.escalate || state.subtitleContext) {
      setAttachedStream(null);
      userDetachedRef.current = false;
    }

    if (state.escalate) {
      clearNavState();
      void triggerDiscordEscalation(state.escalate, true);
      return;
    }

    if (state.prompt) {
      const options: StreamChatOptions | undefined =
        state.subtitleRequestId != null || state.subtitleContext != null
          ? {
              subtitleRequestId: state.subtitleRequestId ?? null,
              context: state.subtitleContext ?? null,
            }
          : undefined;
      clearNavState();
      void send(state.prompt, state.attachedStream ?? null, options, {
        forceNewConversation: true,
      });
      return;
    }

    // Arrived with attachedStream or subtitleContext only (no immediate prompt)
    resetChatLocal();
    clearNavState();
  }, [
    location.key,
    location.state,
    send,
    triggerDiscordEscalation,
    resetChatLocal,
    clearNavState,
  ]);

  const handleSelectOption = useCallback(
    (option: ChatOption, isOther: boolean, isDiscord: boolean) => {
      const label = typeof option === "string" ? option : option.label;
      const prompt = typeof option === "string" ? option : option.prompt || option.label;
      if (isOther) {
        threadComposerRef.current?.focus();
      } else if (isDiscord) {
        const lastUserMsg = [...messagesRef.current]
          .reverse()
          .find((m) => m.role === "user");
        const issueSummary = lastUserMsg?.content || label;
        void triggerDiscordEscalation(issueSummary);
      } else {
        void send(prompt);
      }
    },
    [send, triggerDiscordEscalation],
  );

  const handleWidgetActionPrompt = useCallback(
    (prompt: string) => {
      void send(prompt);
    },
    [send],
  );

  const handleWidgetEscalate = useCallback(
    (summary: string) => {
      void triggerDiscordEscalation(summary);
    },
    [triggerDiscordEscalation],
  );

  const handleRetryMessage = useCallback(
    (message: ChatMessage) => {
      if (busyRef.current) return;
      if (message.retryOpenConversationId != null) {
        void openConversation(message.retryOpenConversationId);
        return;
      }
      if (message.retryEscalation != null) {
        void triggerDiscordEscalation(
          message.retryEscalation.summary,
          Boolean(message.retryEscalation.forceNew),
          message.id,
        );
        return;
      }
      if (message.retryPayload) {
        const rp = message.retryPayload;
        void send(rp.text, rp.stream, rp.options, {
          retryMessageId: message.id,
          imagePreviewUrl: rp.imagePreviewUrl,
        });
      }
    },
    [openConversation, send, triggerDiscordEscalation],
  );

  const openHistory = useCallback(() => setShowHistory(true), []);
  const closeHistory = useCallback(() => setShowHistory(false), []);
  const handleAttachImageClick = useCallback(() => {
    fileInputRef.current?.click();
  }, []);
  const handleToggleStream = useCallback(() => {
    if (attachedStreamRef.current) {
      userDetachedRef.current = true;
      setAttachedStream(null);
    } else if (activeSessionRef.current) {
      userDetachedRef.current = false;
      setAttachedStream(activeSessionRef.current);
    }
  }, []);
  const handleLandingBlur = useCallback(() => {
    scrollRef.current?.scrollTo({ top: 0, behavior: "smooth" });
  }, []);
  const handleComposerSubmit = useCallback(
    (text: string) => {
      void send(text);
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

  // Three quick starts under the question. Everything else the person says
  // in their own words: the old four-row menu asked them to read and choose
  // before they had said anything.
  const quickAsks = [
    { key: "stuck", label: t("home.chipStuck"), prompt: t("triage.bufferingPrompt"), stream: true },
    { key: "subs", label: t("home.chipSubs"), prompt: t("triage.subtitlesPrompt"), stream: true },
    { key: "request", label: t("home.chipRequest"), prompt: t("triage.requestPrompt"), stream: false },
  ];

  const hour = new Date().getHours();
  const greeting = t(hour < 12 ? "home.morning" : hour < 18 ? "home.afternoon" : "home.evening", {
    name: user?.username || "",
  });

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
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
          <>
            <BarButton
              label={t("triage.discordEscalate")}
              onClick={() => void triggerDiscordEscalation()}
            >
              <DiscordIcon className="h-[21px] w-[21px]" />
            </BarButton>
            {(messages.length > 0 || loadingConversation) && (
              <BarButton
                label={t("chat.newChat")}
                onClick={startNewChat}
                className="animate-scale-in lg:hidden"
              >
                <ComposeIcon className="h-[21px] w-[21px]" />
              </BarButton>
            )}
          </>
        }
      />

      {/* Conversation history lives in the desktop sidebar rather than behind
          a button — on a wide screen there is room for it to simply be there. */}
      {active && (
        <ChatHistorySidebar
          history={history}
          conversationId={conversationId}
          lang={lang}
          onNewChat={startNewChat}
          onOpenConversation={openConversation}
          onRemoveConversation={removeConversation}
        />
      )}

      {/* History sheet (phones and tablets) */}
      <ChatHistorySheet
        open={showHistory}
        onClose={closeHistory}
        history={history}
        conversationId={conversationId}
        lang={lang}
        onNewChat={startNewChat}
        onOpenConversation={openConversation}
        onRemoveConversation={removeConversation}
      />

      <input
        ref={fileInputRef}
        type="file"
        accept="image/jpeg,image/png,image/webp"
        className="sr-only"
        aria-label={t("chat.attachImage", {
          defaultValue: lang === "el" ? "Επισύναψη εικόνας" : "Attach screenshot",
        })}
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
        className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-contain"
        style={
          !loadingConversation && messages.length === 0
            ? { paddingBottom: "var(--tabbar-space)" }
            : undefined
        }
      >
        <div className="mx-auto flex min-h-full w-full max-w-3xl flex-col px-5 pb-6 pt-2 sm:px-6 lg:px-8">
          {loadingConversation ? (
            <ChatThreadSkeleton />
          ) : messages.length === 0 ? (
            <div className="stagger flex flex-1 flex-col justify-center gap-7 pb-6 pt-4">
              <div>
                <p className="text-body text-label-2">{greeting}</p>
                <h2 className="headline-gradient mt-1.5 text-large font-bold md:text-[calc(44px*var(--dt,1))]">
                  {t("home.question")}
                </h2>
              </div>

              {/* What is happening right now, if anything — small, and only
                  when there is something to say. */}
              {activeSession || activeDownloads.length > 0 ? (
                <StatusCard
                  session={activeSession}
                  downloads={activeDownloads}
                  lang={lang}
                  onAsk={(prompt, stream) => {
                    if (stream) {
                      userDetachedRef.current = false;
                      setAttachedStream(stream);
                    }
                    void send(prompt, stream ?? undefined);
                  }}
                />
              ) : (
                <p className="flex items-center gap-2 text-subhead text-label-2">
                  <span className="h-[7px] w-[7px] rounded-full bg-positive" />
                  {t("home.readyToHelp", {
                    defaultValue: lang === "el" ? "Έτοιμος να βοηθήσω" : "Ready to help",
                  })}
                </p>
              )}

              {(ownerReply || checkup) && (
                <div className="flex flex-col gap-3">
                  {ownerReply && (
                    <div className="rounded-[22px] bg-surface p-4 shadow-[inset_0_0_0_1px_rgb(255_255_255/0.08)] backdrop-blur-xl">
                      <div className="flex items-start justify-between gap-3">
                        <div className="flex min-w-0 items-start gap-3">
                          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-accent/[0.15] text-accent-text">
                            <SparklesIcon className="h-[18px] w-[18px]" />
                          </span>
                          <div className="min-w-0">
                            <p className="text-subhead font-semibold text-label">
                              {t("home.ownerReplyTitle", { owner: ownerName })}
                            </p>
                            {ownerReply.summary && (
                              <p className="mt-0.5 line-clamp-1 text-footnote text-label-3">
                                {ownerReply.summary}
                              </p>
                            )}
                            <p className="mt-1.5 text-subhead text-label-2">
                              {ownerReply.admin_reply}
                            </p>
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => {
                            dismissReplyStorage(ownerReply);
                            setOwnerReply(null);
                          }}
                          aria-label={t("home.dismiss")}
                          className="-mr-2 -mt-2 flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-label-3 transition-colors hover:bg-fill-2 hover:text-label"
                        >
                          <XIcon className="h-4 w-4" />
                        </button>
                      </div>
                    </div>
                  )}

                  {checkup && (
                    <div className="rounded-[22px] bg-surface p-4 shadow-[inset_0_0_0_1px_rgb(255_255_255/0.08)] backdrop-blur-xl">
                      <div className="flex items-start justify-between gap-3">
                        <div className="flex min-w-0 items-start gap-3">
                          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-warning/[0.15] text-warning">
                            <LightbulbIcon className="h-[18px] w-[18px]" />
                          </span>
                          <div className="min-w-0">
                            <span className="tag tag-amber mb-1.5">{t("home.checkup.badge")}</span>
                            <p className="text-subhead font-semibold text-label">
                              {t(`home.checkup.${checkup.kind}Title`, {
                                device: checkup.device,
                                count: checkup.count,
                                from_res: checkup.from_res ?? "",
                                to_res: checkup.to_res ?? "",
                                codec: checkup.codec ?? "DTS",
                              })}
                            </p>
                            <p className="mt-1 text-footnote text-label-2">
                              {t(`home.checkup.${checkup.kind}Blurb`, {
                                device: checkup.device,
                                count: checkup.count,
                                from_res: checkup.from_res ?? "",
                                to_res: checkup.to_res ?? "",
                                codec: checkup.codec ?? "DTS",
                              })}
                            </p>
                            <Link
                              to={`/guides/${checkup.guide_id}`}
                              className="btn btn-sm btn-tinted mt-3 inline-flex gap-1"
                            >
                              <span>{t("home.checkup.openGuide")}</span>
                              <ChevronRight className="h-3.5 w-3.5" />
                            </Link>
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => {
                            dismissCheckupStorage(checkup);
                            setCheckup(null);
                          }}
                          aria-label={t("home.dismiss")}
                          className="-mr-2 -mt-2 flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-label-3 transition-colors hover:bg-fill-2 hover:text-label"
                        >
                          <XIcon className="h-4 w-4" />
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}

              <div className="flex flex-col gap-4">
                <ImageAttachmentPreview
                  image={pendingImage}
                  error={imageError}
                  onRemove={handleRemovePendingImage}
                  onDismissError={handleDismissImageError}
                  lang={lang}
                />
                <ChatComposer
                  ref={landingComposerRef}
                  variant="landing"
                  hasPendingImage={Boolean(pendingImage)}
                  onAttachImageClick={handleAttachImageClick}
                  onPaste={handlePaste}
                  onSubmit={handleComposerSubmit}
                  onBlur={handleLandingBlur}
                  lang={lang}
                />
                <div className="flex flex-wrap gap-2.5">
                  {quickAsks.map(({ key, label, prompt, stream }) => (
                    <button
                      key={key}
                      type="button"
                      onClick={() => void send(prompt, stream ? (activeSession ?? undefined) : undefined)}
                      className="min-h-[44px] rounded-full bg-surface-2 px-4 py-2.5 text-subhead font-medium text-label shadow-[inset_0_0.5px_0_rgb(255_255_255/0.12),inset_0_0_0_1px_rgb(255_255_255/0.08)] backdrop-blur-md transition-[transform,background-color] duration-500 ease-spring hover:bg-surface-3 active:scale-95"
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <PWAInstallBanner />
              </div>
            </div>
          ) : (
            <div className="space-y-6 pb-2 pt-3">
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
                  onSelectOption={handleSelectOption}
                  onActionPrompt={handleWidgetActionPrompt}
                  onEscalate={handleWidgetEscalate}
                  onRetry={handleRetryMessage}
                  isBusy={
                    busy &&
                    (idx === lastAssistantIdx ||
                      Boolean(message.error) ||
                      Boolean(message.widgets?.length))
                  }
                />
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Composer. Leaves room below for the floating tab bar, or sits right on
          the keyboard while typing (see --tabbar-space in index.css). On the
          home screen the question field above takes its place. */}
      <div
        className={`relative z-10 shrink-0 bg-gradient-to-t from-canvas via-canvas/90 to-transparent px-5 pt-3 sm:px-6 lg:px-8 ${
          !loadingConversation && messages.length === 0 ? "hidden" : "animate-rise"
        }`}
        style={{ paddingBottom: "max(var(--tabbar-space), 16px)" }}
      >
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

        {/* The stream the next answer will be about: a film button inside the
            field that lights up when attached, and one quiet line naming it.
            The old full-width chip row cost a line of screen on every small
            phone; a placeholder could not hold the title without clipping it. */}
        {attachedStream && (
          <p className="mx-auto mb-2 flex w-full max-w-3xl items-center gap-1.5 px-4 text-footnote text-label-3 animate-fade-in">
            <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-warning" />
            <span className="min-w-0 truncate">
              {t("now.askingAbout")}{" "}
              <span className="text-label-2">{attachedStream.title || "Plex"}</span>
            </span>
          </p>
        )}
        <ChatComposer
          ref={threadComposerRef}
          variant="thread"
          busy={busy}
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
      <Toast toast={toast} onClose={() => setToast(null)} />
    </div>
  );
});

export default ChatPage;

interface ChatComposerProps {
  variant: "landing" | "thread";
  busy?: boolean;
  hasPendingImage: boolean;
  attachedStream?: PlaybackSession | null;
  activeSession?: PlaybackSession | null;
  onToggleStream?: () => void;
  onAttachImageClick: () => void;
  onPaste: (event: ClipboardEvent<HTMLTextAreaElement>) => void;
  onSubmit: (text: string) => void;
  onStop?: () => void;
  onBlur?: () => void;
  lang: "el" | "en";
}

export const ChatComposer = memo(
  forwardRef<ChatComposerHandle, ChatComposerProps>(function ChatComposer(
    {
      variant,
      busy = false,
      hasPendingImage,
      attachedStream = null,
      activeSession = null,
      onToggleStream,
      onAttachImageClick,
      onPaste,
      onSubmit,
      onStop,
      onBlur,
      lang,
    },
    ref,
  ) {
    const { t } = useTranslation();
    const [input, setInput] = useState("");
    const textareaRef = useRef<HTMLTextAreaElement>(null);

    const clear = useCallback(() => {
      setInput("");
      requestAnimationFrame(() => autosizeTextarea(textareaRef.current));
    }, []);

    useImperativeHandle(
      ref,
      () => ({
        focus: () => {
          textareaRef.current?.focus();
        },
        clear,
      }),
      [clear],
    );

    const submitCurrent = useCallback(() => {
      const trimmed = input.trim();
      if ((!trimmed && !hasPendingImage) || busy) return;
      onSubmit(input);
      clear();
    }, [input, hasPendingImage, busy, onSubmit, clear]);

    const attachLabel = t("chat.attachImage", {
      defaultValue: lang === "el" ? "Επισύναψη εικόνας" : "Attach screenshot",
    });

    if (variant === "landing") {
      return (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            submitCurrent();
          }}
          className="glow-field"
        >
          <div className="flex min-h-[60px] items-end gap-1.5 rounded-[29px] bg-[rgb(26_22_20/0.78)] py-2 pl-2 pr-2 backdrop-blur-xl">
            <button
              type="button"
              onClick={onAttachImageClick}
              aria-label={attachLabel}
              title={attachLabel}
              className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-full transition-colors duration-200 active:scale-90 ${
                hasPendingImage ? "bg-accent/[0.16] text-accent-text" : "text-label-3 hover:text-label"
              }`}
            >
              <ImageAttachIcon className="h-5 w-5" />
            </button>
            <textarea
              ref={textareaRef}
              value={input}
              rows={1}
              onChange={(event) => {
                setInput(event.target.value);
                autosizeTextarea(event.target);
              }}
              onPaste={onPaste}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  submitCurrent();
                }
              }}
              onBlur={onBlur}
              placeholder={t("home.placeholder")}
              enterKeyHint="send"
              aria-label={t("home.question")}
              className="max-h-[160px] min-h-[44px] min-w-0 flex-1 resize-none bg-transparent py-2.5 text-body text-label outline-none placeholder:text-label-3"
            />
            <button
              type="submit"
              disabled={input.trim().length === 0 && !hasPendingImage}
              aria-label={t("chat.send")}
              className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-[#f0b58a] to-[#c9763f] text-accent-on shadow-[0_6px_18px_-6px_rgb(216_140_90/0.8)] transition-[transform,opacity,filter] duration-500 ease-spring active:scale-90 disabled:opacity-40 disabled:saturate-50"
            >
              <ArrowUpIcon className="h-5 w-5 [stroke-width:2.4]" />
            </button>
          </div>
        </form>
      );
    }

    return (
      <form
        onSubmit={(event) => {
          event.preventDefault();
          submitCurrent();
        }}
        className="mx-auto flex w-full max-w-3xl items-end gap-1.5 rounded-[28px] bg-surface-solid/90 py-1.5 pl-1.5 pr-1.5 shadow-[inset_0_0.5px_0_rgb(255_255_255/0.1),inset_0_0_0_1px_rgb(255_255_255/0.07),0_12px_32px_-12px_rgb(0_0_0/0.6)] backdrop-blur-xl transition-shadow duration-300 focus-within:ring-1 focus-within:ring-accent/45"
      >
        {(attachedStream || activeSession) && (
          <button
            type="button"
            onClick={onToggleStream}
            aria-pressed={Boolean(attachedStream)}
            aria-label={
              attachedStream
                ? `${t("chat.attachedStream.detach")}: ${attachedStream.title || "Plex"}`
                : t("chat.attachedStream.attachActive")
            }
            title={
              attachedStream
                ? `${t("now.askingAbout")} ${attachedStream.title || "Plex"}`
                : t("chat.attachedStream.attachActive")
            }
            className={`relative flex h-11 w-11 shrink-0 items-center justify-center rounded-full transition-colors duration-300 active:scale-90 ${
              attachedStream ? "bg-warning/[0.14] text-warning" : "text-label-3 active:bg-fill-2"
            }`}
          >
            <FilmIcon className="h-[19px] w-[19px]" />
            {attachedStream && (
              <span className="absolute right-2 top-2 h-1.5 w-1.5 rounded-full bg-warning ring-2 ring-surface-solid" />
            )}
          </button>
        )}
        <button
          type="button"
          onClick={onAttachImageClick}
          aria-label={attachLabel}
          title={attachLabel}
          className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-full transition-colors duration-200 active:scale-90 ${
            hasPendingImage ? "bg-accent/[0.16] text-accent-text" : "text-label-3 hover:text-label"
          }`}
        >
          <ImageAttachIcon className="h-[19px] w-[19px]" />
        </button>
        <textarea
          ref={textareaRef}
          value={input}
          rows={1}
          onChange={(event) => {
            setInput(event.target.value);
            autosizeTextarea(event.target);
          }}
          onPaste={onPaste}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              submitCurrent();
            }
          }}
          placeholder={t("chat.placeholder")}
          enterKeyHint="send"
          aria-label={t("chat.placeholder")}
          className="max-h-[160px] min-h-[44px] min-w-0 flex-1 resize-none bg-transparent py-2.5 text-body text-label outline-none placeholder:text-label-3"
        />
        {busy ? (
          <button
            type="button"
            onClick={onStop}
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-label text-canvas transition-transform duration-300 active:scale-90"
            aria-label={t("chat.stop")}
            title={t("chat.stop")}
          >
            <StopIcon className="h-4 w-4" />
          </button>
        ) : (
          <button
            type="submit"
            disabled={input.trim().length === 0 && !hasPendingImage}
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-accent text-accent-on transition-[transform,background-color,color] duration-300 active:scale-90 disabled:bg-fill-2 disabled:text-label-3"
            aria-label={t("chat.send")}
          >
            <ArrowUpIcon className="h-5 w-5 [stroke-width:2.4]" />
          </button>
        )}
      </form>
    );
  }),
);

export const ChatHistorySidebar = memo(function ChatHistorySidebar({
  history,
  conversationId,
  lang,
  onNewChat,
  onOpenConversation,
  onRemoveConversation,
}: {
  history: ChatHistoryItem[];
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
          {history.length === 0 ? (
            <p className="px-2 py-3 text-subhead text-label-3">
              {t("chat.historyEmpty", {
                defaultValue:
                  lang === "el"
                    ? "Οι συζητήσεις σου θα εμφανίζονται εδώ."
                    : "Your conversations will show up here.",
              })}
            </p>
          ) : (
            history.map((conversation) => (
              <div
                key={conversation.id}
                className={[
                  "group flex items-center gap-1 rounded-xl pr-1 transition-colors",
                  conversationId === conversation.id
                    ? "bg-fill-2 text-label"
                    : "text-label-2 hover:bg-fill hover:text-label",
                ].join(" ")}
              >
                <button
                  type="button"
                  onClick={() => onOpenConversation(conversation.id)}
                  className="min-w-0 flex-1 truncate px-3 py-2.5 text-left text-subhead"
                  title={conversation.title}
                >
                  {conversation.title}
                </button>
                <button
                  type="button"
                  onClick={() => onRemoveConversation(conversation.id)}
                  className="shrink-0 rounded-lg p-2 text-label-3 opacity-0 transition-all hover:text-danger focus-visible:opacity-100 group-hover:opacity-100"
                  aria-label={`${t("chat.delete", { defaultValue: lang === "el" ? "Διαγραφή" : "Delete" })} ${conversation.title}`}
                >
                  <TrashIcon className="h-4 w-4" />
                </button>
              </div>
            ))
          )}
        </div>
      </div>
    </SidebarSlot>
  );
});

const SHEET_EXIT_MS = 300;

export const ChatHistorySheet = memo(function ChatHistorySheet({
  open,
  onClose,
  history,
  conversationId,
  lang,
  onNewChat,
  onOpenConversation,
  onRemoveConversation,
}: {
  open: boolean;
  onClose: () => void;
  history: ChatHistoryItem[];
  conversationId: number | null;
  lang: "el" | "en";
  onNewChat: () => void;
  onOpenConversation: (id: number) => void;
  onRemoveConversation: (id: number) => void;
}) {
  const { t } = useTranslation();
  // Keep children mounted only while open or during Sheet's 300 ms exit
  // animation so closed sheets never run history.map or formatWhen.
  const [keepContent, setKeepContent] = useState(open);

  useEffect(() => {
    if (open) {
      setKeepContent(true);
      return;
    }
    if (!keepContent) return;
    const timer = window.setTimeout(() => setKeepContent(false), SHEET_EXIT_MS);
    return () => window.clearTimeout(timer);
  }, [open, keepContent]);

  const showContent = open || keepContent;

  return (
    <Sheet open={open} onClose={onClose} title={t("chat.history")}>
      {showContent ? (
        <>
          <div className="group-list">
            <button
              type="button"
              onClick={() => {
                onClose();
                onNewChat();
              }}
              className="row row-press text-accent-text"
            >
              <ComposeIcon className="h-[22px] w-[22px] shrink-0" />
              <span className="text-body font-medium">{t("chat.newChat")}</span>
            </button>
          </div>

          {history.length === 0 ? (
            <p className="px-4 py-10 text-center text-subhead text-label-2">
              {t("chat.historyEmptySheet", {
                defaultValue:
                  lang === "el"
                    ? "Δεν υπάρχουν προηγούμενες συνομιλίες"
                    : "No previous conversations",
              })}
            </p>
          ) : (
            <div className="group-list mt-5">
              {history.map((conversation) => {
                const current = conversationId === conversation.id;
                return (
                  <SwipeRow
                    key={conversation.id}
                    actionLabel={t("chat.delete", {
                      defaultValue: lang === "el" ? "Διαγραφή" : "Delete",
                    })}
                    onAction={() => onRemoveConversation(conversation.id)}
                    contentClassName="flex items-center bg-surface-solid-2"
                  >
                    <button
                      type="button"
                      onClick={() => {
                        onClose();
                        onOpenConversation(conversation.id);
                      }}
                      className="row row-press min-w-0 flex-1 [@media(hover:hover)]:pr-1"
                    >
                      <span className="min-w-0 flex-1">
                        <span
                          className={`block truncate text-body ${current ? "font-semibold text-accent-text" : "text-label"}`}
                        >
                          {conversation.title}
                        </span>
                        <span className="block text-footnote text-label-2">
                          {formatWhen(conversation.updated_at, lang)}
                        </span>
                      </span>
                    </button>
                    {/* With a mouse there is no swipe, so the button stays. */}
                    <button
                      type="button"
                      onClick={() => onRemoveConversation(conversation.id)}
                      className="hidden h-12 w-12 shrink-0 items-center justify-center text-label-3 transition-colors hover:text-danger [@media(hover:hover)]:flex"
                      aria-label={`${t("chat.delete", { defaultValue: lang === "el" ? "Διαγραφή" : "Delete" })} ${conversation.title}`}
                    >
                      <TrashIcon className="h-[18px] w-[18px]" />
                    </button>
                  </SwipeRow>
                );
              })}
            </div>
          )}
          {history.length > 0 && (
            <p className="group-footer [@media(hover:hover)]:hidden">
              {t("chat.historySwipeHint", {
                defaultValue:
                  lang === "el"
                    ? "Σύρε μια συζήτηση αριστερά για να τη διαγράψεις."
                    : "Swipe a conversation left to delete it.",
              })}
            </p>
          )}
        </>
      ) : null}
    </Sheet>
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
          className="flex items-center justify-between gap-2 rounded-[16px] bg-danger/[0.12] px-3.5 py-2 text-footnote text-danger"
        >
          <span>{error}</span>
          <button
            type="button"
            onClick={onDismissError}
            aria-label={t("common.close")}
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-danger hover:bg-danger/[0.14]"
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
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-label-3 transition-colors hover:bg-fill-2 hover:text-label"
          >
            <XIcon className="h-4 w-4" />
          </button>
        </div>
      )}
    </div>
  );
}

/**
 * What is happening right now, in one small glass card: the stream being
 * watched (and one button to fix it when it struggles) and what is
 * downloading. Only rendered when there is something to show.
 */
function StatusCard({
  session,
  downloads,
  lang,
  onAsk,
}: {
  session: PlaybackSession | null;
  downloads: DownloadItem[];
  lang: "el" | "en";
  onAsk: (prompt: string, stream?: PlaybackSession | null) => void;
}) {
  const { t } = useTranslation();

  const struggling = Boolean(
    session &&
      (session.diagnosis.is_transcoding ||
        session.state === "buffering" ||
        (session.diagnosis.transcode_speed !== null && session.diagnosis.transcode_speed < 1)),
  );
  // Stuck items sort first server-side, so the lead decides what this says.
  const stuckCount = downloads.filter((d) => d.stuck).length;
  const lead = downloads[0];
  const leadTime = lead && !lead.stuck ? humanTimeLeft(lead.eta, lang) : null;
  const progress = lead ? Math.max(2, Math.min(100, lead.progress)) : 0;

  return (
    <div className="overflow-hidden rounded-[24px] bg-surface shadow-[inset_0_0_0_1px_rgb(255_255_255/0.08),inset_0_1px_0_rgb(255_255_255/0.1),0_24px_48px_-24px_rgb(0_0_0/0.7)] backdrop-blur-xl">
      {session && (
        <div className="flex items-center gap-3.5 p-3.5 sm:p-4">
          <span className="relative h-[54px] w-[38px] shrink-0">
            <span className="absolute inset-x-0.5 bottom-0 top-2 rounded-lg bg-[#c7743f] opacity-60 blur-[10px]" />
            <span className="relative flex h-full w-full items-center justify-center rounded-lg bg-gradient-to-br from-[#5a3a2a] to-[#2a1c16] text-[#f0b58a] shadow-[inset_0_0_0_1px_rgb(255_255_255/0.1)]">
              <PlayIcon className="h-4 w-4 fill-current [stroke-width:1.5]" />
            </span>
          </span>
          <span className="min-w-0 flex-1">
            <span
              className={`flex items-center gap-1.5 text-footnote ${struggling ? "text-warning" : "text-positive"}`}
            >
              <span className="dot-live h-[7px] w-[7px] rounded-full bg-current" />
              {struggling ? t("home.lowQuality") : t("now.playingFine")}
            </span>
            <span className="block truncate text-callout font-semibold text-label">
              {session.title || "Plex"}
            </span>
          </span>
          <button
            type="button"
            onClick={() =>
              onAsk(
                struggling
                  ? t("triage.streamFixPrompt", { title: session.title || "Plex" })
                  : t("triage.whyTranscodingPrompt"),
                session,
              )
            }
            className={`btn btn-sm shrink-0 ${struggling ? "btn-filled" : "btn-gray"}`}
          >
            {struggling && (
              <span
                aria-hidden="true"
                className="sheen pointer-events-none absolute inset-0 rounded-full"
              />
            )}
            <span className="relative">{struggling ? t("home.fix") : t("home.ask")}</span>
          </button>
        </div>
      )}

      {session && lead && <div className="ml-[66px] h-px bg-sep sm:ml-[68px]" />}

      {lead && (
        <button
          type="button"
          onClick={() =>
            onAsk(
              stuckCount > 0
                ? t("chat.downloadsStuckPrompt", {
                    defaultValue:
                      lang === "el"
                        ? "Γιατί έχουν κολλήσει τα downloads μου;"
                        : "Why are my downloads stuck?",
                  })
                : t("chat.downloadsEtaPrompt", {
                    defaultValue:
                      lang === "el"
                        ? "Πότε θα είναι έτοιμα αυτά που κατεβαίνουν;"
                        : "When will the things being downloaded be ready?",
                  }),
            )
          }
          className={`row-press flex w-full flex-col gap-1.5 py-3.5 pr-4 text-left sm:pr-5 ${session ? "pl-[66px] sm:pl-[68px]" : "pl-4 sm:pl-5"}`}
        >
          <span className="flex w-full items-baseline justify-between gap-3 text-footnote">
            <span className="min-w-0 truncate text-label">
              {downloads.length === 1
                ? getCleanMediaTitle(lead)
                : t("now.downloadingMany", { count: downloads.length })}
            </span>
            <span className={`shrink-0 tabular-nums ${stuckCount > 0 ? "text-warning" : "text-label-2"}`}>
              {stuckCount > 0
                ? stuckCount === 1
                  ? t("now.stuckOne")
                  : t("now.stuckMany", { count: stuckCount })
                : (leadTime ?? `${lead.progress}%`)}
            </span>
          </span>
          <span className="block h-[3px] w-full overflow-hidden rounded-full bg-fill-2">
            <span
              className={`block h-full rounded-full transition-[width] duration-1000 ease-smooth ${
                lead.stuck
                  ? "bg-warning/70"
                  : "bg-gradient-to-r from-accent to-[#f0c090] shadow-[0_0_8px_rgb(240_180_130/0.6)]"
              }`}
              style={{ width: `${progress}%` }}
            />
          </span>
        </button>
      )}
    </div>
  );
}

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
  onSelectOption,
  onActionPrompt,
  onEscalate,
  onRetry,
  isBusy,
}: {
  message: ChatMessage;
  username: string;
  ownerName: string;
  attachedStreamContext?: PlaybackSession;
  isLatestAssistant?: boolean;
  onConfirm: (id: string, token: string, ratingKey?: string) => void;
  onCancel: (id: string, token: string) => void;
  onSelectOption?: (option: ChatOption, isOther: boolean, isDiscord: boolean) => void;
  onActionPrompt?: (prompt: string) => void;
  onEscalate?: (summary: string) => void;
  onRetry?: (message: ChatMessage) => void;
  isBusy?: boolean;
}) {
  const { t } = useTranslation();

  const { cleanContent, options: parsedOptions } = useMemo(
    () =>
      message.role === "assistant"
        ? parseOptions(message.content)
        : { cleanContent: "", options: [] },
    [message.role, message.content],
  );

  const handleRetry = useCallback(() => {
    onRetry?.(message);
  }, [onRetry, message]);

  if (message.role === "user") {
    return (
      <motion.div
        initial={{ opacity: 0, y: 10, scale: 0.96 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        transition={SPRING_SNAPPY}
        className="flex origin-bottom-right flex-col items-end gap-1.5"
      >
        {message.attachedStream && (
          <div className="flex max-w-[85%] items-center gap-1.5 text-footnote text-label-2">
            <FilmIcon className="h-3.5 w-3.5 shrink-0 text-warning" />
            <span className="truncate">
              {message.attachedStream.title || "Plex Stream"}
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
            className="max-h-56 max-w-[75%] rounded-[18px] object-contain ring-1 ring-white/10 shadow-[0_4px_16px_-6px_rgb(0_0_0/0.4)]"
          />
        )}
        {message.content && (
          <div className="max-w-[82%] whitespace-pre-wrap rounded-[22px] rounded-br-[8px] bg-[#443026] px-4 py-3 text-body text-label shadow-[inset_0_0.5px_0_rgb(255_255_255/0.1),0_4px_16px_-6px_rgb(0_0_0/0.35)] [overflow-wrap:anywhere] sm:max-w-[75%]">
            {message.content}
          </div>
        )}
      </motion.div>
    );
  }

  const running = message.tools.filter((tool) => tool.status === "running");
  const effectiveOptions: ChatOption[] =
    message.options && message.options.length > 0 ? message.options : parsedOptions;
  const confirmations = message.confirmations ?? [];
  const hasPendingConfirmation = confirmations.some(
    (c) => c.state === "pending" || c.state === "sending",
  );
  const thinking =
    message.content.length === 0 &&
    !message.error &&
    confirmations.length === 0 &&
    (!message.widgets || message.widgets.length === 0);
  const canRetry = Boolean(
    message.error &&
      (message.retryPayload ||
        message.retryOpenConversationId != null ||
        message.retryEscalation != null),
  );
  const showCopy = Boolean(cleanContent) && !(isLatestAssistant && isBusy);

  return (
    <motion.div
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={SPRING_SNAPPY}
      className="min-w-0 space-y-3"
    >
      {attachedStreamContext && (
        <div className="inline-flex max-w-full items-center gap-1.5 rounded-full bg-warning/[0.1] px-3 py-1 text-footnote font-medium text-warning">
          <FilmIcon className="h-3.5 w-3.5 shrink-0 text-warning" />
          <span className="truncate">
            {t("chat.attachedStream.analyzedForStream", {
              title: attachedStreamContext.title || "Plex Stream",
            })}
          </span>
        </div>
      )}
      {message.tools.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {message.tools.map((tool) => (
            <span
              key={tool.id}
              className={`inline-flex h-7 items-center gap-1.5 rounded-full bg-fill px-3 text-footnote text-label-2 ${
                tool.status === "running" ? "animate-pulse-soft" : ""
              }`}
            >
              {tool.status === "running" ? (
                <Spinner className="h-3.5 w-3.5 text-accent-text" />
              ) : (
                <CheckIcon className="h-3.5 w-3.5 text-positive [stroke-width:2.4]" />
              )}
              {t(`chat.tools.${tool.name}`, { defaultValue: t("chat.tools.generic") })}
            </span>
          ))}
        </div>
      )}

      {/* Typing / thinking indicator */}
      {thinking && running.length === 0 && (
        <div
          className="inline-flex items-center gap-2 rounded-full bg-surface px-4 py-3"
          aria-label={
            message.isThinking
              ? t("chat.thinking", { defaultValue: "Thinking…" })
              : t("common.loading")
          }
        >
          <span className="inline-flex items-center gap-1.5">
            {[0, 1, 2].map((i) => (
              <span
                key={i}
                className="h-2 w-2 animate-pulse-soft rounded-full bg-label-2"
                style={{ animationDelay: `${i * 0.2}s` }}
              />
            ))}
          </span>
          {message.isThinking && (
            <span className="text-footnote font-medium text-label-2">
              {t("chat.thinking", { defaultValue: "Thinking…" })}
            </span>
          )}
        </div>
      )}

      {cleanContent && (
        // The fallback is the same text unstyled, so a slow chunk shows the
        // answer rather than a gap.
        <div className="space-y-2">
          <Suspense
            fallback={
              <div className="prose-hub prose-chat whitespace-pre-wrap">{cleanContent}</div>
            }
          >
            <Markdown compact>{cleanContent}</Markdown>
          </Suspense>
          {showCopy && <CopyMessageButton text={cleanContent} />}
        </div>
      )}

      {message.widgets && message.widgets.length > 0 && (
        <ChatWidgets
          widgets={message.widgets}
          onActionPrompt={onActionPrompt}
          onEscalate={onEscalate}
          disabled={isBusy}
        />
      )}

      {isLatestAssistant && !hasPendingConfirmation && effectiveOptions.length > 0 && (
        <div className="flex flex-wrap gap-2.5 pt-1.5 animate-fade-up">
          {effectiveOptions.map((option, i) => {
            const label = typeof option === "string" ? option : option.label;
            const intent: ChatOptionObject["intent"] =
              typeof option === "string" ? undefined : option.intent;
            const isOther = intent === "other" || (!intent && isOtherOption(label));
            const isDiscord =
              intent === "escalate" || (!intent && matchesOwnerOption(label, ownerName));
            const isSolved = intent === "solved" || (!intent && SOLVED_OPTION_RE.test(label));
            const isFailed = intent === "failed" || (!intent && FAILED_OPTION_RE.test(label));
            return (
              <button
                key={`${label}-${i}`}
                type="button"
                disabled={isBusy}
                onClick={() => onSelectOption?.(option, isOther, isDiscord)}
                className={[
                  "btn h-auto min-h-[44px] whitespace-normal px-4 py-2.5 text-left shadow-[inset_0_0_0_1px_rgb(255_255_255/0.07)]",
                  isDiscord
                    ? "bg-violet/[0.14] text-violet hover:bg-violet/20"
                    : isSolved
                      ? "bg-positive/[0.12] text-positive hover:bg-positive/20"
                      : isFailed
                        ? "bg-warning/[0.14] text-warning hover:bg-warning/20"
                        : "btn-gray",
                ].join(" ")}
              >
                {isDiscord && <DiscordIcon className="h-4 w-4 shrink-0" />}
                {isSolved && <CheckIcon className="h-4 w-4 shrink-0 [stroke-width:2.4]" />}
                {isFailed && <AlertIcon className="h-4 w-4 shrink-0" />}
                <span>{label}</span>
              </button>
            );
          })}
        </div>
      )}

      {message.error && (
        <ErrorNotice
          code={message.error}
          onRetry={canRetry ? handleRetry : undefined}
          disabled={Boolean(isBusy)}
        />
      )}

      {confirmations.map((confirmation) => (
        <ConfirmationCard
          key={confirmation.token}
          confirmation={confirmation}
          username={username}
          onConfirm={(ratingKey) => onConfirm(message.id, confirmation.token, ratingKey)}
          onCancel={() => onCancel(message.id, confirmation.token)}
        />
      ))}
    </motion.div>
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
        aria-label={t("chat.copyMessage", { defaultValue: "Copy reply" })}
        className="btn-sm inline-flex min-h-[34px] items-center gap-1.5 rounded-full bg-fill px-3 text-footnote font-medium text-label-2 transition-colors hover:bg-fill-2 hover:text-label"
      >
        {status === "copied" ? (
          <CheckIcon className="h-3.5 w-3.5 text-positive [stroke-width:2.5]" />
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

function ErrorNotice({
  code,
  onRetry,
  disabled = false,
}: {
  code: string;
  onRetry?: () => void;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  const [base, argument] = code.split(":");

  let text: string;
  if (base === "rate_limited") {
    text = t("chat.errors.rate_limited", {
      minutes: Math.max(1, Math.ceil(Number(argument ?? 0) / 60)),
    });
  } else if (base === "assistant_unavailable") {
    text = t("chat.errors.assistant_unavailable", { seconds: Number(argument ?? 60) });
  } else if (base === "unauthorized") {
    text = t("chat.errors.unauthorized", {
      defaultValue: "Your session expired. Sign in again to continue.",
    });
  } else {
    text = t(`chat.errors.${base}`, { defaultValue: t("chat.errors.assistant_error") });
  }

  const showHelp =
    base === "assistant_unreachable" ||
    base === "assistant_not_configured" ||
    base === "assistant_rate_limited" ||
    base === "assistant_unavailable" ||
    base === "assistant_error" ||
    base === "escalation_failed" ||
    base === "rate_limited";
  const showRetry =
    Boolean(onRetry) && base !== "assistant_not_configured" && base !== "unauthorized";
  const retryLabel =
    base === "escalation_failed" ? t("chat.errors.retryEscalation") : t("common.retry");

  return (
    <div
      role="alert"
      className="flex flex-col gap-3.5 rounded-[18px] border border-warning/25 bg-warning/[0.1] p-4"
    >
      <div className="flex min-w-0 items-start gap-3">
        <AlertIcon className="mt-0.5 h-5 w-5 shrink-0 text-warning" />
        <p className="text-subhead text-label">{text}</p>
      </div>
      {(showHelp || showRetry) && (
        <div className="flex flex-wrap items-center justify-end gap-2.5">
          {showHelp && (
            <Link
              to="/guides"
              className={`btn btn-sm shrink-0 ${showRetry ? "btn-gray" : "btn-tinted"}`}
            >
              {t("chat.errors.openHelp")}
            </Link>
          )}
          {showRetry && (
            <button
              type="button"
              onClick={onRetry}
              disabled={disabled}
              className="btn btn-sm btn-tinted shrink-0 gap-1.5"
            >
              <RefreshIcon className="h-3.5 w-3.5" />
              <span>{retryLabel}</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** Shared frame for the three action cards the assistant can raise. */
function ActionCard({
  tile,
  icon,
  title,
  blurb,
  children,
}: {
  tile: string;
  icon: ReactNode;
  title: string;
  blurb?: string;
  children: ReactNode;
}) {
  return (
    <div className="rounded-card bg-surface p-4 animate-fade-up sm:p-5">
      <div className="flex items-start gap-3">
        <span className={`icon-tile h-10 w-10 rounded-[11px] ${tile}`}>{icon}</span>
        <div className="min-w-0 pt-0.5">
          <p className="text-body font-semibold text-label">{title}</p>
          {blurb && <p className="mt-0.5 text-subhead text-label-2">{blurb}</p>}
        </div>
      </div>
      {children}
    </div>
  );
}

function ActionButtons({
  confirmLabel,
  sendingLabel,
  sending,
  disabled,
  onConfirm,
  onCancel,
  confirmClass = "btn-filled",
  confirmIcon,
}: {
  confirmLabel: string;
  sendingLabel: string;
  sending: boolean;
  disabled?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  confirmClass?: string;
  confirmIcon?: ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <div className="mt-4 flex flex-col-reverse gap-2 sm:flex-row sm:items-stretch">
      <button
        type="button"
        onClick={onCancel}
        disabled={sending}
        className="btn btn-gray btn-wrap w-full sm:w-auto"
      >
        {t("chat.confirm.cancel")}
      </button>
      <button
        type="button"
        onClick={onConfirm}
        disabled={sending || disabled}
        className={`btn btn-wrap w-full sm:min-w-0 sm:flex-1 ${confirmClass}`}
      >
        {sending ? <Spinner className="h-[18px] w-[18px] shrink-0" /> : confirmIcon}
        <span>{sending ? sendingLabel : confirmLabel}</span>
      </button>
    </div>
  );
}

function formatConfirmResetDate(raw: string | null | undefined, language: string): string | null {
  if (!raw) return null;
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return raw;
  return parsed.toLocaleDateString(language.startsWith("el") ? "el-GR" : "en-US", {
    month: "short",
    day: "numeric",
  });
}

function ConfirmationCard({
  confirmation,
  username,
  onConfirm,
  onCancel,
}: {
  confirmation: Confirmation;
  username: string;
  onConfirm: (ratingKey?: string) => void;
  onCancel: () => void;
}) {
  const { t, i18n } = useTranslation();
  const candidates = confirmation.candidates ?? [];
  const [selected, setSelected] = useState<string | undefined>(
    candidates.length === 1 ? candidates[0].rating_key : undefined,
  );

  if (confirmation.state === "cancelled") {
    return (
      <div className="rounded-[18px] bg-fill px-4 py-3 text-subhead text-label-2">
        {confirmation.outcome || t("chat.confirm.cancelled")}
      </div>
    );
  }

  if (confirmation.state === "resolved") {
    return (
      <>
        <div className="flex items-center gap-3 rounded-card bg-positive/[0.1] p-4 animate-fade-up">
          <span className="icon-tile tile-green">
            <CheckIcon className="h-[18px] w-[18px] [stroke-width:2.6]" />
          </span>
          <p className="min-w-0 flex-1 text-subhead font-medium text-label">
            {confirmation.outcome || t("triage.discordSuccess")}
          </p>
        </div>
        {/* Right after asking for subtitles is when "tell me when they're
            ready" makes sense; the prompt hides itself on devices that can't. */}
        {confirmation.offerPush && (
          <div className="mt-3 [&>div]:mb-0">
            <NotifyPrompt show variant="subtitles" />
          </div>
        )}
      </>
    );
  }

  const sending = confirmation.state === "sending";

  if (confirmation.kind === "contact_owner") {
    const detailRow = (labelText: string, value: ReactNode) => (
      <div className="px-3.5 py-2.5">
        <p className="text-footnote text-label-2">{labelText}</p>
        <p className="mt-0.5 text-subhead text-label [overflow-wrap:anywhere]">{value}</p>
      </div>
    );
    return (
      <ActionCard
        tile="tile-violet"
        icon={<DiscordIcon className="h-5 w-5" />}
        title={t("triage.discordCardTitle")}
        blurb={t("triage.discordCardBlurb")}
      >
        <div className="group-list mt-4 bg-surface-2">
          {detailRow(t("triage.discordUserLabel"), username)}
          {detailRow(
            t("triage.discordIssueLabel"),
            confirmation.summary ||
              t("triage.discordDefaultIssue", { defaultValue: "Technical playback difficulty" }),
          )}
          {detailRow(
            t("triage.discordDeviceLabel"),
            confirmation.activeStream
              ? `${confirmation.activeStream.title || t("triage.discordDefaultStream", { defaultValue: "Stream" })} · ${confirmation.activeStream.player || t("triage.discordDefaultPlayer", { defaultValue: "Player" })}`
              : t("triage.discordNoDevice"),
          )}
        </div>

        {(confirmation.sessionCount ?? 0) > 0 && (
          <p className="mt-3 flex items-center gap-1.5 px-1 text-footnote text-warning">
            <ZapIcon className="h-4 w-4 shrink-0 text-warning" />
            <span>{t("chat.confirm.withDiagnostics", { count: confirmation.sessionCount ?? 1 })}</span>
          </p>
        )}

        <ActionButtons
          confirmLabel={t("triage.discordSendBtn")}
          sendingLabel={t("triage.discordSendingBtn")}
          sending={sending}
          onConfirm={() => onConfirm()}
          onCancel={onCancel}
          confirmClass="btn-filled"
          confirmIcon={<DiscordIcon className="h-[18px] w-[18px]" />}
        />
      </ActionCard>
    );
  }

  if (confirmation.kind === "download_media" && confirmation.download) {
    return (
      <DownloadConfirmationCard
        download={confirmation.download}
        sending={sending}
        onConfirm={() => onConfirm()}
        onCancel={onCancel}
      />
    );
  }

  if (confirmation.kind === "request_subtitles" && confirmation.subtitle) {
    return (
      <SubtitleConfirmationCard
        subtitle={confirmation.subtitle}
        sending={sending}
        onConfirm={() => onConfirm()}
        onCancel={onCancel}
      />
    );
  }

  if (confirmation.kind === "fix_subtitle_timing" && confirmation.timing) {
    return (
      <TimingConfirmationCard
        timing={confirmation.timing}
        sending={sending}
        onConfirm={() => onConfirm()}
        onCancel={onCancel}
      />
    );
  }

  if (confirmation.kind === "remove_from_watchlist" && confirmation.remove) {
    const rm = confirmation.remove;
    return (
      <ActionCard
        tile="tile-red"
        icon={<TrashIcon className="h-5 w-5 [stroke-width:2]" />}
        title={t("chat.confirm.removeWatchlistTitle")}
        blurb={t("chat.confirm.removeWatchlistBlurb")}
      >
        <TitleStrip poster={rm.thumb} title={rm.title} year={rm.year}>
          <p className="text-subhead text-label-2">
            {rm.media_type === "show" ? t("subtitles.show") : t("subtitles.movie")}
          </p>
        </TitleStrip>

        <ActionButtons
          confirmLabel={t("chat.confirm.removeWatchlistConfirm")}
          sendingLabel={t("chat.confirm.sending")}
          sending={sending}
          confirmClass="btn-destructive"
          confirmIcon={<TrashIcon className="h-[18px] w-[18px]" />}
          onConfirm={() => onConfirm()}
          onCancel={onCancel}
        />
      </ActionCard>
    );
  }

  if (confirmation.kind === "rescue_leaving_soon" && confirmation.rescue) {
    const r = confirmation.rescue;
    return (
      <ActionCard
        tile="tile-green"
        icon={<ShieldIcon className="h-5 w-5 [stroke-width:2]" />}
        title={t("chat.confirm.rescueTitle", { defaultValue: "Να σωθεί από διαγραφή;" })}
        blurb={t("chat.confirm.rescueBlurb", {
          defaultValue: "Θα εξαιρεθεί από την αυτόματη διαγραφή και θα παραμείνει στο Plex.",
        })}
      >
        <TitleStrip poster={r.poster ?? null} title={r.title} year={r.year ?? null}>
          <p className="text-subhead text-label-2">
            {[
              r.media_type === "show" ? t("subtitles.show") : t("subtitles.movie"),
              r.days_left != null
                ? r.days_left <= 0
                  ? t("requests.leavingToday", { defaultValue: "Διαγράφεται σήμερα" })
                  : `${r.days_left}d`
                : null,
            ]
              .filter(Boolean)
              .join(" · ")}
          </p>
        </TitleStrip>

        <ActionButtons
          confirmLabel={t("chat.confirm.rescueConfirm", { defaultValue: "Ναι, σώσε το" })}
          sendingLabel={t("chat.confirm.sending")}
          sending={sending}
          confirmClass="btn-filled"
          confirmIcon={<CheckIcon className="h-[18px] w-[18px] [stroke-width:2.5]" />}
          onConfirm={() => onConfirm()}
          onCancel={onCancel}
        />
      </ActionCard>
    );
  }

  if (confirmation.kind === "admin_review_pulsarr_approval" && confirmation.approval) {
    const app = confirmation.approval;
    const isApprove = app.decision === "approve";
    return (
      <ActionCard
        tile={isApprove ? "tile-green" : "tile-red"}
        icon={<ShieldIcon className="h-5 w-5 [stroke-width:2]" />}
        title={
          isApprove
            ? t("chat.confirm.adminApproveTitle", { defaultValue: "Approve this request?" })
            : t("chat.confirm.adminRejectTitle", { defaultValue: "Reject this request?" })
        }
        blurb={
          app.requester
            ? t("chat.confirm.requestedBy", {
                user: app.requester,
                defaultValue: `Requested by ${app.requester}`,
              })
            : undefined
        }
      >
        <div className="mt-4 space-y-1 rounded-[16px] bg-surface-2 p-3.5">
          <p className="truncate text-body font-medium text-label">
            {app.title || app.request_id}
          </p>
          <p className="text-subhead text-label-2">
            {[
              app.media_type === "show" ? t("chat.widgets.show") : app.media_type ? t("chat.widgets.movie") : null,
              `#${app.request_id}`,
            ]
              .filter(Boolean)
              .join(" · ")}
          </p>
          {app.notes && (
            <p className="pt-1 text-footnote text-label-2">
              {t("chat.confirm.adminNotes", { defaultValue: "Notes" })}: {app.notes}
            </p>
          )}
        </div>

        <ActionButtons
          confirmLabel={
            isApprove
              ? t("chat.confirm.adminApproveConfirm", { defaultValue: "Approve request" })
              : t("chat.confirm.adminRejectConfirm", { defaultValue: "Reject request" })
          }
          sendingLabel={t("chat.confirm.sending")}
          sending={sending}
          confirmClass={isApprove ? "btn-filled" : "btn-destructive"}
          confirmIcon={
            isApprove ? (
              <CheckIcon className="h-[18px] w-[18px] [stroke-width:2.5]" />
            ) : (
              <XIcon className="h-[18px] w-[18px]" />
            )
          }
          onConfirm={() => onConfirm()}
          onCancel={onCancel}
        />
      </ActionCard>
    );
  }

  if (confirmation.kind === "admin_fix_stuck_download" && confirmation.remediation) {
    const rem = confirmation.remediation;
    const actionText =
      rem.action === "resume_torrent"
        ? t("chat.confirm.adminResumeAction", {
            defaultValue: "Resume the paused torrent in qBittorrent",
          })
        : rem.action === "reannounce_torrent"
          ? t("chat.confirm.adminReannounceAction", {
              defaultValue: "Reannounce torrent to trackers",
            })
          : t("chat.confirm.adminBlocklistAction", {
              defaultValue: "Blocklist current release and search for a new one",
            });
    return (
      <ActionCard
        tile="tile-amber"
        icon={<WrenchIcon className="h-5 w-5 [stroke-width:2]" />}
        title={t("chat.confirm.adminFixDownloadTitle", { defaultValue: "Fix stuck download?" })}
        blurb={actionText}
      >
        <div className="mt-4 space-y-1 rounded-[16px] bg-surface-2 p-3.5">
          <p className="truncate text-body font-medium text-label">{rem.title}</p>
          <p className="text-subhead text-label-2">
            {[
              rem.media_type === "show"
                ? t("chat.widgets.show")
                : rem.media_type
                  ? t("chat.widgets.movie")
                  : null,
              rem.reason,
            ]
              .filter(Boolean)
              .join(" · ")}
          </p>
        </div>

        <ActionButtons
          confirmLabel={t("chat.confirm.adminFixDownloadConfirm", { defaultValue: "Apply fix" })}
          sendingLabel={t("chat.confirm.sending")}
          sending={sending}
          confirmIcon={<WrenchIcon className="h-[18px] w-[18px]" />}
          onConfirm={() => onConfirm()}
          onCancel={onCancel}
        />
      </ActionCard>
    );
  }

  if (confirmation.kind === "admin_reply_escalation" && confirmation.escalation) {
    const esc = confirmation.escalation;
    const targetUser = esc.user || t("chat.widgets.unknownUser", { defaultValue: "User" });
    return (
      <ActionCard
        tile="tile-violet"
        icon={<SendIcon className="h-5 w-5 [stroke-width:2]" />}
        title={t("chat.confirm.adminReplyEscalationTitle", {
          user: targetUser,
          defaultValue: `Send reply to ${targetUser}?`,
        })}
        blurb={t("chat.confirm.adminReplyEscalationBlurb", {
          defaultValue: "Updates the report status and notifies them on their device.",
        })}
      >
        <div className="mt-4 space-y-2 rounded-[16px] bg-surface-2 p-3.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="tag tag-gray font-mono">#{esc.escalation_id}</span>
            <span className="tag tag-orange">{esc.status}</span>
          </div>
          {esc.summary && <p className="text-footnote text-label-2">{esc.summary}</p>}
          {esc.reply && (
            <p className="border-t border-sep pt-2 text-subhead text-label [overflow-wrap:anywhere]">
              {esc.reply}
            </p>
          )}
        </div>

        <ActionButtons
          confirmLabel={t("chat.confirm.adminReplyEscalationConfirm", { defaultValue: "Send reply" })}
          sendingLabel={t("chat.confirm.sending")}
          sending={sending}
          confirmIcon={<SendIcon className="h-[18px] w-[18px]" />}
          onConfirm={() => onConfirm()}
          onCancel={onCancel}
        />
      </ActionCard>
    );
  }

  if (confirmation.kind === "admin_invite_plex_user" && confirmation.invite) {
    const inv = confirmation.invite;
    return (
      <ActionCard
        tile="tile-blue"
        icon={<UserIcon className="h-5 w-5 [stroke-width:2]" />}
        title={t("chat.confirm.adminInviteTitle", { defaultValue: "Invite user to Plex?" })}
      >
        <div className="mt-4 space-y-2 rounded-[16px] bg-surface-2 p-3.5">
          <p className="truncate text-body font-medium text-label">{inv.identifier}</p>
          {inv.email && <p className="truncate text-subhead text-label-2">{inv.email}</p>}
          <div className="flex flex-wrap gap-1.5 pt-1">
            {inv.send_plex_invite && (
              <span className="tag tag-blue">
                {t("chat.confirm.adminInvitePlex", { defaultValue: "Plex server invite" })}
              </span>
            )}
            {inv.send_welcome_email && (
              <span className="tag tag-green">
                {t("chat.confirm.adminInviteEmail", { defaultValue: "Welcome email" })}
              </span>
            )}
          </div>
          {inv.libraries && inv.libraries.length > 0 && (
            <p className="pt-1 text-footnote text-label-2">
              {t("chat.confirm.adminInviteLibraries", { defaultValue: "Libraries" })}:{" "}
              {inv.libraries.join(", ")}
            </p>
          )}
        </div>

        <ActionButtons
          confirmLabel={t("chat.confirm.adminInviteConfirm", { defaultValue: "Send invite" })}
          sendingLabel={t("chat.confirm.sending")}
          sending={sending}
          confirmIcon={<SendIcon className="h-[18px] w-[18px]" />}
          onConfirm={() => onConfirm()}
          onCancel={onCancel}
        />
      </ActionCard>
    );
  }

  if (confirmation.kind === "admin_revert_subtitle_timing" && confirmation.revert) {
    const rev = confirmation.revert;
    const offsetStr =
      rev.offset_ms != null
        ? `${rev.offset_ms > 0 ? "+" : ""}${rev.offset_ms}`
        : "?";
    return (
      <ActionCard
        tile="tile-orange"
        icon={<ClockIcon className="h-5 w-5 [stroke-width:2]" />}
        title={t("chat.confirm.adminRevertTimingTitle", {
          defaultValue: "Revert subtitle timing shift?",
        })}
        blurb={t("chat.confirm.adminRevertTimingBlurb", {
          defaultValue: "Shifts the subtitle file back by the opposite offset for everyone.",
        })}
      >
        <div className="mt-4 space-y-1 rounded-[16px] bg-surface-2 p-3.5">
          <p className="truncate text-body font-medium text-label">
            {rev.title || `#${rev.audit_id}`}
          </p>
          {rev.season != null && rev.episode != null && (
            <p className="text-subhead text-label-2">
              {t("chat.confirm.timingEpisode", { season: rev.season, episode: rev.episode })}
            </p>
          )}
          <p className="text-footnote text-label-2">
            {t("chat.confirm.adminRevertOffset", {
              offset: offsetStr,
              user: rev.user || t("chat.widgets.unknownUser", { defaultValue: "User" }),
              defaultValue: `Original shift: ${offsetStr} ms (adjusted by ${rev.user || "user"})`,
            })}
          </p>
        </div>

        <ActionButtons
          confirmLabel={t("chat.confirm.adminRevertTimingConfirm", {
            defaultValue: "Revert timing",
          })}
          sendingLabel={t("chat.confirm.sending")}
          sending={sending}
          confirmIcon={<ClockIcon className="h-[18px] w-[18px]" />}
          onConfirm={() => onConfirm()}
          onCancel={onCancel}
        />
      </ActionCard>
    );
  }

  const quotaWarn = confirmation.quotaWarning;
  const showQuotaWarning = Boolean(
    quotaWarn && (quotaWarn.exceeded || quotaWarn.watchlist_cap_exceeded),
  );
  const resetText = formatConfirmResetDate(quotaWarn?.reset_date, i18n.language);

  return (
    <ActionCard
      tile="tile-green"
      icon={<FilmIcon className="h-5 w-5 [stroke-width:2]" />}
      title={t("chat.confirm.requestTitle")}
      blurb={t("chat.confirm.requestBlurb")}
    >
      {showQuotaWarning && quotaWarn && (
        <div className="mt-3 flex items-start gap-2.5 rounded-[14px] bg-warning/[0.12] p-3 ring-1 ring-inset ring-warning/25">
          <AlertIcon className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
          <div className="min-w-0 flex-1 text-footnote">
            <p className="font-semibold text-warning">{t("chat.confirm.quotaWarningTitle")}</p>
            <p className="mt-0.5 text-label-2">
              {quotaWarn.limit != null && (
                <>
                  {t("chat.confirm.quotaWarningUsage", {
                    used: quotaWarn.used,
                    limit: quotaWarn.limit,
                  })}{" "}
                </>
              )}
              {t("chat.confirm.quotaWarningBlurb")}
              {resetText && (
                <>
                  {" "}
                  {t("chat.confirm.quotaWarningReset", { date: resetText })}
                </>
              )}
            </p>
          </div>
        </div>
      )}

      {candidates.length > 1 && (
        <p className="group-header mt-4 px-1">{t("chat.confirm.pick")}</p>
      )}
      <div
        role="radiogroup"
        className={`group-list bg-surface-2 ${candidates.length > 1 ? "" : "mt-4"}`}
      >
        {candidates.map((candidate) => {
          const active = selected === candidate.rating_key;
          return (
            <button
              key={candidate.rating_key}
              type="button"
              role="radio"
              aria-checked={active}
              onClick={() => setSelected(candidate.rating_key)}
              className="row row-press gap-3.5 py-3"
            >
              {candidate.thumb ? (
                <FadeImage
                  src={candidate.thumb}
                  className="h-[60px] w-10 rounded-lg ring-1 ring-white/10"
                />
              ) : (
                <span className="flex h-[60px] w-10 shrink-0 items-center justify-center rounded-lg bg-fill-2 text-label-3">
                  <FilmIcon className="h-5 w-5" />
                </span>
              )}
              <span className="min-w-0 flex-1">
                <span className="block truncate text-body font-medium text-label">
                  {candidate.title}
                </span>
                <span className="block text-subhead text-label-2">
                  {[
                    candidate.year,
                    candidate.media_type === "show"
                      ? t("chat.widgets.show")
                      : t("chat.widgets.movie"),
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </span>
                {candidate.summary && (
                  <span className="mt-0.5 line-clamp-1 text-footnote text-label-3">
                    {candidate.summary}
                  </span>
                )}
              </span>
              <span
                className={[
                  "flex h-6 w-6 shrink-0 items-center justify-center rounded-full transition-all duration-300 ease-spring",
                  active ? "scale-100 bg-accent text-accent-on" : "ring-[1.5px] ring-inset ring-label-3",
                ].join(" ")}
              >
                {active && <CheckIcon className="h-3.5 w-3.5 [stroke-width:3]" />}
              </span>
            </button>
          );
        })}
      </div>

      <ActionButtons
        confirmLabel={t("chat.confirm.requestConfirm")}
        sendingLabel={t("chat.confirm.sending")}
        sending={sending}
        disabled={!selected}
        onConfirm={() => onConfirm(selected)}
        onCancel={onCancel}
      />
    </ActionCard>
  );
}

function DownloadConfirmationCard({
  download,
  sending,
  onConfirm,
  onCancel,
}: {
  download: DownloadConfirmation;
  sending: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const isShow = download.media_type === "show";
  const scope = isShow
    ? download.episode != null && download.season != null
      ? t("chat.confirm.downloadEpisode", { season: download.season, episode: download.episode })
      : download.season != null
        ? t("chat.confirm.downloadSeason", { season: download.season })
        : t("chat.confirm.downloadSeries")
    : t("chat.confirm.downloadMovie");
  const again = download.in_library;

  return (
    <ActionCard
      tile="tile-blue"
      icon={<FilmIcon className="h-5 w-5 [stroke-width:2]" />}
      title={again ? t("chat.confirm.downloadTitleAgain") : t("chat.confirm.downloadTitleNew")}
      blurb={again ? t("chat.confirm.downloadBlurbAgain") : t("chat.confirm.downloadBlurbNew")}
    >
      <div className="mt-4 rounded-[16px] bg-surface-2 p-3.5">
        <p className="truncate text-body font-medium text-label">
          {download.title}
          {download.year ? ` (${download.year})` : ""}
        </p>
        <p className="text-subhead text-label-2">{scope}</p>
      </div>

      <ActionButtons
        confirmLabel={again ? t("chat.confirm.downloadConfirmAgain") : t("chat.confirm.downloadConfirmNew")}
        sendingLabel={t("chat.confirm.sending")}
        sending={sending}
        onConfirm={onConfirm}
        onCancel={onCancel}
      />
    </ActionCard>
  );
}

function SubtitleConfirmationCard({
  subtitle,
  sending,
  onConfirm,
  onCancel,
}: {
  subtitle: SubtitleConfirmation;
  sending: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const count = subtitle.episodes?.length ?? 0;
  const skipped = Object.values(subtitle.skipped ?? {}).reduce((sum, n) => sum + n, 0);
  const isShow = subtitle.media_type === "show" && subtitle.season != null;
  const redo = Boolean(subtitle.retranslate);
  const wholeShow = Boolean(subtitle.whole_show);

  const scope = wholeShow
    ? t("chat.confirm.subtitleWholeShow", { count: subtitle.total ?? 0 })
    : isShow
      ? t("chat.confirm.subtitleEpisodes", { season: subtitle.season, count })
      : t("chat.confirm.subtitleMovie");
  const detail = wholeShow
    ? (subtitle.seasons ?? [])
        .map((s) => `${t("subtitles.season", { season: s.season })} (${s.episodes})`)
        .join(" · ")
    : isShow && count > 0
      ? (subtitle.episodes ?? []).map((n) => `E${String(n).padStart(2, "0")}`).join(" · ")
      : "";

  // What a retranslation will do beyond "translate again", one quiet line each.
  const notes: string[] = [];
  if (redo && (subtitle.replaces_other ?? 0) > 0) {
    notes.push(t("chat.confirm.subtitleRedoReplaces", { count: subtitle.replaces_other }));
  }
  if (redo && (subtitle.beside_embedded ?? 0) > 0) notes.push(t("chat.confirm.subtitleRedoBeside"));
  if (redo && (subtitle.gaps ?? 0) > 0) notes.push(t("chat.confirm.subtitleRedoGaps", { count: subtitle.gaps }));
  if (redo && wholeShow) notes.push(t("chat.confirm.subtitleRedoShowNote"));
  if (skipped > 0) notes.push(t("chat.confirm.subtitleSkipped", { count: skipped }));

  return (
    <ActionCard
      tile="tile-orange"
      icon={<SubtitlesIcon className="h-5 w-5 [stroke-width:2]" />}
      title={redo ? t("chat.confirm.subtitleRedoTitle") : t("chat.confirm.subtitleTitle")}
      blurb={redo ? t("chat.confirm.subtitleRedoBlurb") : t("chat.confirm.subtitleBlurb")}
    >
      <TitleStrip poster={subtitle.poster} title={subtitle.title} year={subtitle.year}>
        <p className="text-subhead text-label-2">{scope}</p>
        {detail && (
          <p className="mt-0.5 line-clamp-2 font-mono text-footnote text-label-3">{detail}</p>
        )}
      </TitleStrip>

      {notes.length > 0 && (
        <ul className="mt-2.5 space-y-1 px-1">
          {notes.map((note) => (
            <li key={note} className="text-footnote text-label-2">
              {note}
            </li>
          ))}
        </ul>
      )}

      <ActionButtons
        confirmLabel={redo ? t("chat.confirm.subtitleRedoConfirm") : t("chat.confirm.subtitleConfirm")}
        sendingLabel={t("chat.confirm.sending")}
        sending={sending}
        onConfirm={onConfirm}
        onCancel={onCancel}
      />
    </ActionCard>
  );
}

/** Poster, title and a line or two about what the card will act on. */
function TitleStrip({
  poster,
  title,
  year,
  children,
}: {
  poster: string | null;
  title: string;
  year: number | null;
  children: ReactNode;
}) {
  return (
    <div className="mt-4 flex items-center gap-3.5 rounded-[16px] bg-surface-2 p-3">
      {poster ? (
        <FadeImage src={poster} className="h-[60px] w-10 rounded-lg ring-1 ring-white/10" />
      ) : (
        <span className="flex h-[60px] w-10 shrink-0 items-center justify-center rounded-lg bg-fill-2 text-label-3">
          <FilmIcon className="h-5 w-5" />
        </span>
      )}
      <div className="min-w-0 flex-1">
        <p className="truncate text-body font-medium text-label">
          {title}
          {year ? ` (${year})` : ""}
        </p>
        {children}
      </div>
    </div>
  );
}

/** 1500 → "1,5 s" in Greek, "1.5 s" in English. */
function formatSeconds(ms: number, language: string): string {
  const seconds = Math.abs(ms) / 1000;
  const text = new Intl.NumberFormat(language.startsWith("el") ? "el-GR" : "en-GB", {
    maximumFractionDigits: 2,
  }).format(seconds);
  return language.startsWith("el") ? `${text} δευτ.` : `${text} s`;
}

function TimingConfirmationCard({
  timing,
  sending,
  onConfirm,
  onCancel,
}: {
  timing: TimingConfirmation;
  sending: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const { t, i18n } = useTranslation();
  const amount = formatSeconds(timing.amount_ms, i18n.language);
  // Subtitles that came early are shown later, and the other way round.
  const change =
    timing.direction === "early"
      ? t("chat.confirm.timingLater", { amount })
      : t("chat.confirm.timingEarlier", { amount });

  return (
    <ActionCard
      tile="tile-orange"
      icon={<ClockIcon className="h-5 w-5 [stroke-width:2]" />}
      title={t("chat.confirm.timingTitle")}
      blurb={t("chat.confirm.timingBlurb")}
    >
      <TitleStrip poster={timing.poster} title={timing.title} year={timing.year}>
        {timing.season != null && timing.episode != null && (
          <p className="text-subhead text-label-2">
            {t("chat.confirm.timingEpisode", { season: timing.season, episode: timing.episode })}
          </p>
        )}
        <p className="mt-0.5 text-subhead font-medium text-accent-text">{change}</p>
      </TitleStrip>

      <p className="mt-2.5 px-1 text-footnote text-label-2">{t("chat.confirm.timingAfter")}</p>

      <ActionButtons
        confirmLabel={t("chat.confirm.timingConfirm")}
        sendingLabel={t("chat.confirm.sending")}
        sending={sending}
        onConfirm={onConfirm}
        onCancel={onCancel}
      />
    </ActionCard>
  );
}
