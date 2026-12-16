import {
  Suspense,
  lazy,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ClipboardEvent,
} from "react";
import { motion } from "framer-motion";
import { useTranslation } from "react-i18next";
import { Link, useLocation, useNavigate, useNavigationType } from "react-router-dom";

import { SPRING_SNAPPY } from "../components/Motion";

import {
  api,
  streamChat,
  type ChatEvent,
  type ChatOption,
  type ChatOptionObject,
  type ChatWidget,
  type ConfirmationKind,
  type ConfirmationPayload,
  type DownloadItem,
  type PersistedConfirmation,
  type PlaybackCheckupIssue,
  type PlaybackSession,
  type StreamChatOptions,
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
  ComposeIcon,
  DiscordIcon,
  FilmIcon,
  HistoryIcon,
  LightbulbIcon,
  PlayIcon,
  SparklesIcon,
  Spinner,
  StopIcon,
  TrashIcon,
  XIcon,
} from "../components/Icons";
// react-markdown, ChatWidgets, and confirmation cards never render on the
// landing screen — the most-visited view in the app. Defer them so first
// paint doesn't pay for them, and warm them on send / conversation open so
// they have almost always arrived by the time the first token or card lands.
const Markdown = lazy(() => import("../components/Markdown"));
const warmMarkdown = () => void import("../components/Markdown");
const ChatWidgets = lazy(() =>
  import("../components/ChatWidgets").then((m) => ({ default: m.ChatWidgets })),
);
const warmChatWidgets = () => void import("../components/ChatWidgets");
const ConfirmationCard = lazy(() => import("../components/ChatConfirmationCards"));
const warmConfirmationCards = () => void import("../components/ChatConfirmationCards");
import type { Confirmation } from "../components/ChatConfirmationCards";
import { BarButton, NavBar } from "../components/NavBar";
import { PWAInstallBanner } from "../components/PWAInstallPrompt";
import { Sheet } from "../components/Sheet";
import { SwipeRow } from "../components/SwipeRow";
import { SidebarSlot } from "../components/SidebarSlot";
import { usePolling } from "../hooks/usePolling";
import { useTabReselect } from "../hooks/useTabReselect";
import { getCleanMediaTitle, humanTimeLeft, parseOptions } from "../utils/media";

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

export default function ChatPage({ active = true }: { active?: boolean }) {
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
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [conversationId, setConversationId] = useState<number | null>(null);
  const [history, setHistory] = useState<
    { id: number; title: string; updated_at: string }[]
  >([]);
  const [showHistory, setShowHistory] = useState(false);
  const [showJumpToLatest, setShowJumpToLatest] = useState(false);
  const [atTop, setAtTop] = useState(true);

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
  const landingTextareaRef = useRef<HTMLTextAreaElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const abortRef = useRef<AbortController | null>(null);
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

  // Read by callbacks that need the current transcript but must not change
  // identity when it does. Listing `messages` as a dependency gave every
  // handler a new identity on every streamed token, which defeated the
  // memoisation on `MessageBubble` and re-rendered the whole thread each time.
  const messagesRef = useRef<ChatMessage[]>(messages);
  messagesRef.current = messages;
  const pendingImageRef = useRef<PendingImage | null>(pendingImage);
  pendingImageRef.current = pendingImage;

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

  // Coming back to the tab: pick up where the reader left off, or at the
  // newest message if they were following along (an answer may have finished
  // streaming in the meantime). Only on a return — never on first mount.
  const wasActiveRef = useRef(active);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const returned = active && !wasActiveRef.current;
    wasActiveRef.current = active;
    if (!returned || !el) return;
    el.scrollTop =
      messagesRef.current.length > 0 && nearBottomRef.current
        ? el.scrollHeight
        : savedScrollRef.current;
  }, [active]);

  // Keep the newest message in view as tokens stream in if already near the bottom.
  useEffect(() => {
    const el = scrollRef.current;
    // The landing screen is read from the top; only a conversation follows
    // its newest message.
    if (!el || !activeRef.current || messages.length === 0) return;
    const isNearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 220;
    if (followRef.current) {
      followRef.current = false;
      el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
      setShowJumpToLatest(false);
    } else if (isNearBottom) {
      if (busy) {
        el.scrollTop = el.scrollHeight;
      } else {
        el.scrollTo({
          top: el.scrollHeight,
          behavior: "smooth",
        });
      }
    } else if (messages.length > 0) {
      setShowJumpToLatest(true);
    }
  }, [messages, busy]);

  // Scrolling back up during a long answer shouldn't strand the reader.
  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el || !activeRef.current) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    savedScrollRef.current = el.scrollTop;
    nearBottomRef.current = distance < 220;
    setAtTop(el.scrollTop < 4);
    setShowJumpToLatest(distance > 220 && messages.length > 0);
  }, [messages.length]);

  const resetChatLocal = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    setBusy(false);
    setMessages([]);
    setConversationId(null);
    setPendingImage(null);
    setImageError(null);
    setShowHistory(false);
    setShowJumpToLatest(false);
    scrollRef.current?.scrollTo({ top: 0 });
  }, []);

  const ensureChatHistoryEntry = useCallback(() => {
    if (location.pathname === "/" && !location.search.includes("chat=")) {
      navigate({ pathname: "/", search: "?chat=1" });
    }
  }, [location.pathname, location.search, navigate]);

  const startNewChat = useCallback(() => {
    const hadChatEntry = location.pathname === "/" && location.search.includes("chat=");
    resetChatLocal();
    if (hadChatEntry) {
      navigate(-1);
    }
  }, [location.pathname, location.search, navigate, resetChatLocal]);

  // Mobile Back button closes an open chat and returns to the landing screen
  // instead of exiting the app. Switching to another tab and back preserves
  // the conversation (PUSH, not POP) and restores the `?chat=1` entry so Back
  // still closes it cleanly afterwards.
  useEffect(() => {
    if (!active) return;
    const hasChatParam = location.search.includes("chat=");
    if (navigationType === "POP" && !hasChatParam && messagesRef.current.length > 0) {
      resetChatLocal();
    } else if (navigationType !== "POP" && !hasChatParam && messagesRef.current.length > 0) {
      navigate({ pathname: "/", search: "?chat=1" }, { replace: true });
    }
  }, [active, navigationType, location.search, navigate, resetChatLocal]);

  // Tapping the Assistant tab icon closes an active chat and returns home,
  // or scrolls to the top when already on the landing screen.
  useTabReselect("/", () => {
    if (messagesRef.current.length > 0) {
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

  const autosizeEl = useCallback((el: HTMLTextAreaElement | null) => {
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }, []);

  const autosize = useCallback(() => {
    autosizeEl(textareaRef.current);
    autosizeEl(landingTextareaRef.current);
  }, [autosizeEl]);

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

  const handleEventFor = useCallback(
    (assistantMessageId: string, event: ChatEvent) => {
      const targetPatch = (fn: (m: ChatMessage) => ChatMessage) =>
        patchMessageById(assistantMessageId, fn);

      switch (event.type) {
        case "thinking":
          targetPatch((m) => ({ ...m, isThinking: true }));
          break;

        case "text":
          targetPatch((m) => ({ ...m, isThinking: false, content: m.content + event.text }));
          break;

        case "tool":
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
          targetPatch((m) => ({
            ...m,
            options: Array.isArray(event.options) ? event.options : [],
          }));
          break;

        case "confirmation":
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
          targetPatch((m) => ({ ...m, isThinking: false }));
          setConversationId(event.conversation_id);
          void loadHistory();
          break;

        case "error":
          targetPatch((m) => ({ ...m, isThinking: false, error: event.code }));
          if (event.code === "unauthorized") {
            void refresh();
          }
          break;
      }
    },
    [patchMessageById, loadHistory, refresh],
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
      if ((!trimmed && !hasImage) || busy) return;

      const forceNew = Boolean(extra?.forceNewConversation);
      if (forceNew) {
        abortRef.current?.abort();
        setConversationId(null);
      }

      const streamToAttach = streamOverride !== undefined ? streamOverride : attachedStream;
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
        setInput("");
        setPendingImage(null);
        setImageError(null);
      }
      setBusy(true);
      setShowHistory(false);
      followRef.current = true;
      warmMarkdown();
      warmChatWidgets();
      warmConfirmationCards();
      requestAnimationFrame(autosize);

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
          conversationId: forceNew ? null : conversationId,
          onEvent: (ev) => handleEventFor(assistantId, ev),
          signal: controller.signal,
          ...effectiveOptions,
        });
      } catch {
        if (!controller.signal.aborted) {
          patchMessageById(assistantId, (m) => ({
            ...m,
            isThinking: false,
            error: "assistant_error",
          }));
        }
      } finally {
        patchMessageById(assistantId, (m) => ({
          ...m,
          isThinking: false,
          tools: m.tools.map((tool) => ({ ...tool, status: "done" as const })),
        }));
        setBusy(false);
        abortRef.current = null;
      }
    },
    [
      busy,
      conversationId,
      handleEventFor,
      patchMessageById,
      autosize,
      attachedStream,
      ensureChatHistoryEntry,
    ],
  );

  const stopGenerating = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    patchLast((m) => ({
      ...m,
      isThinking: false,
      tools: m.tools.map((tool) => ({ ...tool, status: "done" as const })),
    }));
    setBusy(false);
  }, [patchLast]);

  const openConversation = useCallback(async (id: number) => {
    abortRef.current?.abort();
    setShowHistory(false);
    setPendingImage(null);
    setImageError(null);
    ensureChatHistoryEntry();
    warmMarkdown();
    warmChatWidgets();
    warmConfirmationCards();
    try {
      const conversation = await api.conversation(id);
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
    }
  }, [ensureChatHistoryEntry]);

  const removeConversation = useCallback(
    async (id: number) => {
      try {
        await api.deleteConversation(id);
        if (id === conversationId) startNewChat();
        await loadHistory();
      } catch {
        /* ignore */
      }
    },
    [conversationId, loadHistory, startNewChat],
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
    async (summary?: string, forceNew = false) => {
      if (busy && !forceNew) return;
      if (forceNew) {
        abortRef.current?.abort();
        setConversationId(null);
      }
      setBusy(true);
      setShowHistory(false);
      ensureChatHistoryEntry();
      let delegated = false;
      try {
        const resp = await api.prepareEscalation(summary, forceNew ? null : conversationId);
        setConversationId(resp.conversation_id);
        followRef.current = true;
        const escalationMsg: ChatMessage = {
          id: nextId(),
          role: "assistant",
          content: "",
          tools: [],
          confirmations: [
            {
              token: resp.token,
              kind: "contact_owner",
              summary: resp.payload.summary,
              sessionCount: resp.payload.session_count,
              activeStream: resp.payload.active_stream,
              state: "pending",
            },
          ],
        };
        setMessages((current) => (forceNew ? [escalationMsg] : [...current, escalationMsg]));
      } catch {
        delegated = true;
        setBusy(false);
        void send(t("triage.discordEscalatePrompt"), undefined, undefined, {
          forceNewConversation: forceNew,
        });
      } finally {
        if (!delegated) setBusy(false);
      }
    },
    [busy, conversationId, send, t, ensureChatHistoryEntry],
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
        textareaRef.current?.focus();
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
      if (busy) return;
      if (message.retryOpenConversationId != null) {
        void openConversation(message.retryOpenConversationId);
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
    [busy, openConversation, send],
  );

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

  const formatWhen = (iso: string) =>
    new Date(iso).toLocaleDateString(lang === "el" ? "el-GR" : "en-US", {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <NavBar
        title={t("chat.title")}
        scrolled={!atTop}
        leading={
          <BarButton
            label={t("chat.history")}
            onClick={() => setShowHistory(true)}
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
            {messages.length > 0 && (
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
        <SidebarSlot>
          <div className="flex min-h-0 flex-1 flex-col">
            <div className="flex items-center justify-between px-5 pb-2 pt-2">
              <span className="text-footnote font-medium uppercase tracking-[0.04em] text-label-2">
                {t("chat.history")}
              </span>
              <button
                type="button"
                onClick={startNewChat}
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
                      onClick={() => void openConversation(conversation.id)}
                      className="min-w-0 flex-1 truncate px-3 py-2.5 text-left text-subhead"
                      title={conversation.title}
                    >
                      {conversation.title}
                    </button>
                    <button
                      type="button"
                      onClick={() => void removeConversation(conversation.id)}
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
      )}

      {/* History sheet (phones and tablets) */}
      <Sheet
        open={showHistory}
        onClose={() => setShowHistory(false)}
        title={t("chat.history")}
      >
        <div className="group-list">
          <button
            type="button"
            onClick={() => {
              setShowHistory(false);
              startNewChat();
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
                  actionLabel={t("chat.delete", { defaultValue: lang === "el" ? "Διαγραφή" : "Delete" })}
                  onAction={() => void removeConversation(conversation.id)}
                  contentClassName="flex items-center bg-surface-solid-2"
                >
                  <button
                    type="button"
                    onClick={() => {
                      setShowHistory(false);
                      void openConversation(conversation.id);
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
                        {formatWhen(conversation.updated_at)}
                      </span>
                    </span>
                  </button>
                  {/* With a mouse there is no swipe, so the button stays. */}
                  <button
                    type="button"
                    onClick={() => void removeConversation(conversation.id)}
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
      </Sheet>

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
        style={messages.length === 0 ? { paddingBottom: "var(--tabbar-space)" } : undefined}
      >
        <div className="mx-auto flex min-h-full w-full max-w-3xl flex-col px-5 pb-6 pt-2 sm:px-6 lg:px-8">
          {messages.length === 0 ? (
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
                  onRemove={() => setPendingImage(null)}
                  onDismissError={() => setImageError(null)}
                  lang={lang}
                />
                <form
                  onSubmit={(event) => {
                    event.preventDefault();
                    void send(input);
                  }}
                  className="glow-field"
                >
                  <div className="flex min-h-[60px] items-end gap-1.5 rounded-[29px] bg-[rgb(26_22_20/0.78)] py-2 pl-2 pr-2 backdrop-blur-xl">
                    <button
                      type="button"
                      onClick={() => fileInputRef.current?.click()}
                      aria-label={t("chat.attachImage", {
                        defaultValue: lang === "el" ? "Επισύναψη εικόνας" : "Attach screenshot",
                      })}
                      title={t("chat.attachImage", {
                        defaultValue: lang === "el" ? "Επισύναψη εικόνας" : "Attach screenshot",
                      })}
                      className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-full transition-colors duration-200 active:scale-90 ${
                        pendingImage ? "bg-accent/[0.16] text-accent-text" : "text-label-3 hover:text-label"
                      }`}
                    >
                      <ImageAttachIcon className="h-5 w-5" />
                    </button>
                    <textarea
                      ref={landingTextareaRef}
                      value={input}
                      rows={1}
                      onChange={(event) => {
                        setInput(event.target.value);
                        autosizeEl(event.target);
                      }}
                      onPaste={handlePaste}
                      onKeyDown={(event) => {
                        if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                          event.preventDefault();
                          void send(input);
                        }
                      }}
                      onBlur={() => scrollRef.current?.scrollTo({ top: 0, behavior: "smooth" })}
                      placeholder={t("home.placeholder")}
                      enterKeyHint="send"
                      aria-label={t("home.question")}
                      className="max-h-[160px] min-h-[44px] min-w-0 flex-1 resize-none bg-transparent py-2.5 text-body text-label outline-none placeholder:text-label-3"
                    />
                    <button
                      type="submit"
                      disabled={input.trim().length === 0 && !pendingImage}
                      aria-label={t("chat.send")}
                      className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-[#f0b58a] to-[#c9763f] text-accent-on shadow-[0_6px_18px_-6px_rgb(216_140_90/0.8)] transition-[transform,opacity,filter] duration-500 ease-spring active:scale-90 disabled:opacity-40 disabled:saturate-50"
                    >
                      <ArrowUpIcon className="h-5 w-5 [stroke-width:2.4]" />
                    </button>
                  </div>
                </form>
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
                  onRetry={() => handleRetryMessage(message)}
                  isBusy={busy}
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
          messages.length === 0 ? "hidden" : "animate-rise"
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
            onRemove={() => setPendingImage(null)}
            onDismissError={() => setImageError(null)}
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
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void send(input);
          }}
          className="mx-auto flex w-full max-w-3xl items-end gap-1.5 rounded-[28px] bg-surface-solid/90 py-1.5 pl-1.5 pr-1.5 shadow-[inset_0_0.5px_0_rgb(255_255_255/0.1),inset_0_0_0_1px_rgb(255_255_255/0.07),0_12px_32px_-12px_rgb(0_0_0/0.6)] backdrop-blur-xl transition-shadow duration-300 focus-within:ring-1 focus-within:ring-accent/45"
        >
          {(attachedStream || activeSession) && (
            <button
              type="button"
              onClick={() => {
                if (attachedStream) {
                  userDetachedRef.current = true;
                  setAttachedStream(null);
                } else if (activeSession) {
                  userDetachedRef.current = false;
                  setAttachedStream(activeSession);
                }
              }}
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
            onClick={() => fileInputRef.current?.click()}
            aria-label={t("chat.attachImage", {
              defaultValue: lang === "el" ? "Επισύναψη εικόνας" : "Attach screenshot",
            })}
            title={t("chat.attachImage", {
              defaultValue: lang === "el" ? "Επισύναψη εικόνας" : "Attach screenshot",
            })}
            className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-full transition-colors duration-200 active:scale-90 ${
              pendingImage ? "bg-accent/[0.16] text-accent-text" : "text-label-3 hover:text-label"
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
              autosizeEl(event.target);
            }}
            onPaste={handlePaste}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                void send(input);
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
              onClick={stopGenerating}
              className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-label text-canvas transition-transform duration-300 active:scale-90"
              aria-label={t("chat.stop")}
              title={t("chat.stop")}
            >
              <StopIcon className="h-4 w-4" />
            </button>
          ) : (
            <button
              type="submit"
              disabled={input.trim().length === 0 && !pendingImage}
              className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-accent text-accent-on transition-[transform,background-color,color] duration-300 active:scale-90 disabled:bg-fill-2 disabled:text-label-3"
              aria-label={t("chat.send")}
            >
              <ArrowUpIcon className="h-5 w-5 [stroke-width:2.4]" />
            </button>
          )}
        </form>
      </div>
    </div>
  );
}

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
            className={`btn btn-sm shrink-0 ${struggling ? "btn-filled sheen" : "btn-gray"}`}
          >
            {struggling ? t("home.fix") : t("home.ask")}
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
const MessageBubble = memo(function MessageBubble({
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
  onRetry?: () => void;
  isBusy?: boolean;
}) {
  const { t } = useTranslation();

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
  const { cleanContent, options: parsedOptions } = parseOptions(message.content);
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
    message.error && (message.retryPayload || message.retryOpenConversationId != null),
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
        <Suspense fallback={<ChatWidgetsFallback count={message.widgets.length} />}>
          <ChatWidgets
            widgets={message.widgets}
            onActionPrompt={onActionPrompt}
            onEscalate={onEscalate}
            disabled={isBusy}
          />
        </Suspense>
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
          onRetry={canRetry ? onRetry : undefined}
          disabled={Boolean(isBusy)}
        />
      )}

      {confirmations.map((confirmation) => (
        <Suspense
          key={confirmation.token}
          fallback={
            <ConfirmationCardFallback
              compact={confirmation.state === "cancelled" || confirmation.state === "resolved"}
            />
          }
        >
          <ConfirmationCard
            confirmation={confirmation}
            username={username}
            onConfirm={(ratingKey) => onConfirm(message.id, confirmation.token, ratingKey)}
            onCancel={() => onCancel(message.id, confirmation.token)}
          />
        </Suspense>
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

  return (
    <div
      role="alert"
      className="flex flex-wrap items-center justify-between gap-3 rounded-[18px] bg-warning/[0.1] p-4"
    >
      <div className="flex min-w-0 flex-1 items-start gap-3">
        <AlertIcon className="mt-0.5 h-5 w-5 shrink-0 text-warning" />
        <p className="text-subhead text-label">{text}</p>
      </div>
      {onRetry && (
        <button
          type="button"
          onClick={onRetry}
          disabled={disabled}
          className="btn btn-sm btn-tinted shrink-0 gap-1.5"
        >
          <RefreshIcon className="h-3.5 w-3.5" />
          <span>{t("common.retry")}</span>
        </button>
      )}
    </div>
  );
}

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
