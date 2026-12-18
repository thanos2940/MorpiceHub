import {
  Suspense,
  forwardRef,
  lazy,
  memo,
  startTransition,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type ClipboardEvent,
} from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { useLocation } from "react-router-dom";

import type { PlaybackSession } from "../api";
import { useAppConfig } from "../appConfig";
import { useAuth } from "../auth";
import {
  ComposerAuraShell,
  type ChatComposerState,
} from "../components/ComposerAuraShell";
import {
  ArrowUpIcon,
  DiscordIcon,
  FilmIcon,
  HistoryIcon,
  SendIcon,
  StopIcon,
} from "../components/Icons";
import { BarButton, NavBar } from "../components/NavBar";
import { scrollElementTo } from "../utils/scroll";

// Lazy-load the active-thread module (SSE streaming, message rendering,
// history sidebar, status cards, image decoding, and canvas horizon stage)
// so the home landing shell stays tiny (< 15 kB raw) and paints immediately.
const ChatThread = lazy(() => import("./ChatThread"));

let chatThreadWarmed = false;
export function warmChatThread(): void {
  if (chatThreadWarmed) return;
  chatThreadWarmed = true;
  void import("./ChatThread").catch(() => {
    chatThreadWarmed = false;
  });
}

export interface ChatLandingHandoff {
  prompt?: string;
  draft?: string;
  imageFile?: File;
  openHistory?: boolean;
  escalate?: boolean;
  focusComposer?: boolean;
}

export function resolveConfirmationErrorText(
  result: {
    error_code?: string;
    error_params?: Record<string, string | number>;
    message?: string;
  },
  t: TFunction,
): string {
  if (result.error_code) {
    return t(`admin.errors.${result.error_code}`, {
      ...(result.error_params ?? {}),
      defaultValue: t("common.error"),
    });
  }
  return result.message || t("common.error");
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

export interface ChatComposerHandle {
  focus: () => void;
  clear: () => void;
  getValue: () => string;
  setValue: (value: string) => void;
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
    escalate?: unknown;
    subtitleContext?: unknown;
    attachedStream?: unknown;
  };
  return Boolean(
    candidate.prompt ||
      candidate.escalate ||
      candidate.subtitleContext ||
      candidate.attachedStream,
  );
}

export function shouldActivateChatThreadOnRoute(search: string, state: unknown): boolean {
  if (hasContextualChatNavState(state)) return true;
  return parseChatSearchParam(search).kind === "id";
}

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
  onFocus?: () => void;
  onInputActivity?: () => void;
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
      onFocus,
      onInputActivity,
      lang,
    },
    ref,
  ) {
    const { t } = useTranslation();
    const [input, setInput] = useState("");
    const [focused, setFocused] = useState(false);
    const [textareaOverflow, setTextareaOverflow] = useState(false);
    const textareaRef = useRef<HTMLTextAreaElement>(null);
    const inputRef = useRef("");
    inputRef.current = input;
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
      inputRef.current = "";
      appliedHeightRef.current = null;
      const el = textareaRef.current;
      if (el) {
        el.style.height = "";
      }
      setInput("");
      setTextareaOverflow((prev) => (prev ? false : prev));
    }, [cancelPendingAutosize]);

    const setValue = useCallback(
      (value: string) => {
        inputRef.current = value;
        setInput(value);
        scheduleAutosize(textareaRef.current, value);
      },
      [scheduleAutosize],
    );

    useImperativeHandle(
      ref,
      () => ({
        focus: () => {
          textareaRef.current?.focus();
        },
        clear,
        getValue: () => inputRef.current,
        setValue,
      }),
      [clear, setValue],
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

    const composerState: ChatComposerState = busy
      ? "replying"
      : focused && (input.trim().length > 0 || hasPendingImage)
        ? "typing"
        : focused
          ? "focused"
          : "idle";

    const isLanding = variant === "landing";
    const placeholderText = isLanding ? t("home.placeholder") : t("chat.placeholder");
    const textareaAriaLabel = isLanding ? t("home.inputLabel") : t("chat.inputLabel");
    const iconSizeClass = isLanding ? "h-5 w-5" : "h-[19px] w-[19px]";

    return (
      <ComposerAuraShell state={composerState}>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            submitCurrent();
          }}
          onFocus={() => {
            setFocused(true);
            onFocus?.();
          }}
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
              setFocused(false);
            }
          }}
          className={`relative z-[1] flex w-full items-end gap-1.5 rounded-[28px] ring-1 ring-inset ring-control-border ${
            isLanding
              ? "min-h-[60px] bg-surface-composer/[0.94] p-2"
              : "bg-surface-composer/[0.94] p-1.5"
          }`}
        >
          {!isLanding && (attachedStream || activeSession) && (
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
            <ImageAttachIcon className={iconSizeClass} />
          </button>
          <div className="relative flex min-w-0 flex-1 items-center">
            {input.length === 0 && (
              <span
                aria-hidden="true"
                className="pointer-events-none absolute inset-x-0 top-1/2 block -translate-y-1/2 select-none overflow-hidden text-ellipsis whitespace-nowrap text-body text-label-3"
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
                onInputActivity?.();
              }}
              onPaste={onPaste}
              onKeyDown={(event) => {
                onInputActivity?.();
                if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  submitCurrent();
                }
              }}
              onBlur={onBlur}
              enterKeyHint="send"
              aria-label={textareaAriaLabel}
              className={`block max-h-[160px] min-h-[44px] w-full min-w-0 resize-none select-text bg-transparent py-2.5 text-body text-label outline-none ${
                textareaOverflow
                  ? "touch-pan-y overflow-y-auto overscroll-contain"
                  : isLanding
                    ? "overflow-y-hidden overscroll-none"
                    : "overflow-y-hidden overscroll-none"
              }`}
            />
          </div>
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
              disabled={input.trim().length === 0 && !hasPendingImage}
              aria-label={t("chat.send")}
              className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-accent-grad-from to-accent-grad-to text-accent-on active:scale-90 ${
                isLanding
                  ? "shadow-[0_6px_18px_-6px_rgb(216_140_90/0.8)] transition-[transform,opacity,filter] duration-500 ease-spring disabled:opacity-40 disabled:saturate-50"
                  : "shadow-[0_6px_18px_-6px_rgb(216_140_90/0.75)] transition-[transform,background-color,color,opacity,box-shadow] duration-300 disabled:bg-fill-2 disabled:bg-none disabled:text-label-3 disabled:shadow-none"
              }`}
            >
              <ArrowUpIcon className="h-5 w-5 [stroke-width:2.4]" />
            </button>
          )}
        </form>
      </ComposerAuraShell>
    );
  }),
);

/**
 * Lightweight landing shell for `/`.
 *
 * Paints the navigation bar, greeting hero, ready status line, composer, and
 * three quick-ask chips immediately after auth resolves while deferring all
 * active-thread streaming, history, status card, and canvas animation code to
 * the lazy `ChatThread` chunk.
 */
const ChatPage = memo(function ChatPage({ active = true }: { active?: boolean }) {
  const { t, i18n } = useTranslation();
  const { user } = useAuth();
  const { owner_name: ownerName, discord_configured: discordConfigured } = useAppConfig();
  const location = useLocation();

  const [threadMounted, setThreadMounted] = useState(() =>
    shouldActivateChatThreadOnRoute(location.search, location.state),
  );
  const [handoff, setHandoff] = useState<ChatLandingHandoff | null>(null);
  const [atTop, setAtTop] = useState(true);

  const scrollRef = useRef<HTMLDivElement>(null);
  const landingScrollRef = useRef<HTMLDivElement>(null);
  const landingComposerRef = useRef<ChatComposerHandle>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const activeRef = useRef(active);
  activeRef.current = active;

  // Activate the full thread module immediately when arriving with a deep-link
  // conversation (?chat=<id>) or contextual hand-off state from another tab.
  useEffect(() => {
    if (threadMounted) return;
    if (shouldActivateChatThreadOnRoute(location.search, location.state)) {
      warmChatThread();
      setThreadMounted(true);
    }
  }, [threadMounted, location.search, location.state]);

  // Pre-warm the active-thread chunk on browser idle after the landing greeting
  // has painted so the first send feels instant without competing with LCP.
  useEffect(() => {
    if (!active || threadMounted) return;
    let cancelled = false;
    let rafId1: number | null = null;
    let rafId2: number | null = null;
    let idleId: number | null = null;
    let timerId: ReturnType<typeof setTimeout> | null = null;

    const scheduleIdleWarm = () => {
      if (cancelled) return;
      const win = window as Window & {
        requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
        cancelIdleCallback?: (id: number) => void;
      };
      if (typeof win.requestIdleCallback === "function") {
        idleId = win.requestIdleCallback(
          () => {
            if (!cancelled) warmChatThread();
          },
          { timeout: 2500 },
        );
      } else {
        timerId = setTimeout(() => {
          if (!cancelled) warmChatThread();
        }, 800);
      }
    };

    rafId1 = requestAnimationFrame(() => {
      rafId2 = requestAnimationFrame(scheduleIdleWarm);
    });

    return () => {
      cancelled = true;
      if (rafId1 !== null) cancelAnimationFrame(rafId1);
      if (rafId2 !== null) cancelAnimationFrame(rafId2);
      const win = window as Window & { cancelIdleCallback?: (id: number) => void };
      if (idleId !== null && typeof win.cancelIdleCallback === "function") {
        win.cancelIdleCallback(idleId);
      }
      if (timerId !== null) clearTimeout(timerId);
    };
  }, [active, threadMounted]);

  const activateWithHandoff = useCallback((next: ChatLandingHandoff) => {
    warmChatThread();
    setHandoff((prev) => ({ ...(prev ?? {}), ...next }));
    startTransition(() => {
      setThreadMounted(true);
    });
  }, []);

  const handleConsumeHandoff = useCallback(() => {
    setHandoff(null);
  }, []);

  const handleComposerSubmit = useCallback(
    (text: string) => {
      activateWithHandoff({ prompt: text });
    },
    [activateWithHandoff],
  );

  const handleAttachImageClick = useCallback(() => {
    warmChatThread();
    fileInputRef.current?.click();
  }, []);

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
            activateWithHandoff({
              imageFile: file,
              draft: landingComposerRef.current?.getValue() ?? "",
              focusComposer: true,
            });
            return;
          }
        }
      }
    },
    [activateWithHandoff],
  );

  const handleOpenHistory = useCallback(() => {
    activateWithHandoff({
      openHistory: true,
      draft: landingComposerRef.current?.getValue() ?? "",
    });
  }, [activateWithHandoff]);

  const handleEscalate = useCallback(() => {
    activateWithHandoff({ escalate: true });
  }, [activateWithHandoff]);

  const handleLandingBlur = useCallback(() => {
    scrollElementTo(scrollRef.current, { top: 0 });
    scrollElementTo(landingScrollRef.current, { top: 0 });
  }, []);

  const handleLandingContextScroll = useCallback((event: React.UIEvent<HTMLDivElement>) => {
    if (!activeRef.current) return;
    const nextAtTop = event.currentTarget.scrollTop < 4;
    setAtTop((prev) => (prev === nextAtTop ? prev : nextAtTop));
  }, []);

  const lang = (i18n.language === "el" ? "el" : "en") as "el" | "en";

  const quickAsks = [
    { key: "stuck", label: t("home.chipStuck"), prompt: t("triage.bufferingPrompt") },
    { key: "subs", label: t("home.chipSubs"), prompt: t("triage.subtitlesPrompt") },
    { key: "request", label: t("home.chipRequest"), prompt: t("triage.requestPrompt") },
  ];

  const hour = new Date().getHours();
  const greeting = t(hour < 12 ? "home.morning" : hour < 18 ? "home.afternoon" : "home.evening", {
    name: user?.username || "",
  });

  const landingShell = (
    <div className="relative isolate flex h-full min-h-0 flex-1 flex-col overflow-hidden">
      <NavBar
        title={t("chat.title")}
        scrolled={!atTop}
        leading={
          <BarButton
            label={t("chat.history")}
            onClick={handleOpenHistory}
            className="lg:hidden"
          >
            <HistoryIcon className="h-[22px] w-[22px]" />
          </BarButton>
        }
        trailing={
          <BarButton
            label={
              discordConfigured
                ? t("triage.discordEscalate")
                : t("triage.reportEscalate", { owner: ownerName })
            }
            onClick={handleEscalate}
          >
            {discordConfigured ? (
              <DiscordIcon className="h-[21px] w-[21px]" />
            ) : (
              <SendIcon className="h-[21px] w-[21px]" />
            )}
          </BarButton>
        }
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
          if (file) {
            activateWithHandoff({
              imageFile: file,
              draft: landingComposerRef.current?.getValue() ?? "",
              focusComposer: true,
            });
          }
        }}
      />

      <div
        ref={scrollRef}
        className="flex min-h-0 flex-1 flex-col overflow-hidden sm:touch-pan-y sm:overflow-y-auto sm:overflow-x-hidden sm:overscroll-contain sm:[-webkit-overflow-scrolling:touch]"
      >
        <div className="flex min-h-0 flex-1 flex-col sm:mx-auto sm:min-h-full sm:w-full sm:max-w-3xl sm:flex-none sm:justify-center sm:gap-7 sm:px-6 sm:pb-6 sm:pt-4 lg:px-8">
          <div
            ref={landingScrollRef}
            onScroll={handleLandingContextScroll}
            className="min-h-0 flex-1 touch-pan-y overflow-y-auto overflow-x-hidden overscroll-contain [-webkit-overflow-scrolling:touch] sm:flex-none sm:overflow-visible"
          >
            <div className="mx-auto flex w-full max-w-3xl flex-col gap-3.5 px-4 pb-4 pt-1.5 sm:gap-7 sm:px-0 sm:pb-0 sm:pt-0">
              <div className="min-w-0 px-0.5">
                <p className="break-words [overflow-wrap:anywhere] text-subhead text-label-2 sm:text-body">{greeting}</p>
                <h2 className="headline-gradient mt-1 text-[calc(31px*var(--dt,1))] font-bold leading-[1.15] tracking-[-0.026em] sm:mt-1.5 sm:text-large md:text-[calc(44px*var(--dt,1))]">
                  {t("home.question")}
                </h2>
              </div>

              <p className="flex items-center gap-2 text-subhead text-label-2">
                <span className="h-[7px] w-[7px] rounded-full bg-positive" />
                {t("home.readyToHelp", {
                  defaultValue: lang === "el" ? "Έτοιμος να βοηθήσω" : "Ready to help",
                })}
              </p>
            </div>
          </div>

          <div
            className="relative z-10 shrink-0 touch-none select-none overscroll-none bg-canvas/95 px-4 pt-2 sm:static sm:z-auto sm:touch-auto sm:select-auto sm:bg-transparent sm:px-0 sm:pt-0"
            style={{ paddingBottom: "max(var(--tabbar-space), 12px)" }}
          >
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-x-0 -top-7 h-7 bg-gradient-to-t from-canvas/95 to-transparent sm:hidden"
            />
            <div className="mx-auto flex w-full max-w-3xl flex-col gap-2.5 sm:gap-4">
              <ChatComposer
                ref={landingComposerRef}
                variant="landing"
                busy={Boolean(handoff?.prompt || handoff?.escalate)}
                hasPendingImage={Boolean(handoff?.imageFile)}
                onAttachImageClick={handleAttachImageClick}
                onPaste={handlePaste}
                onSubmit={handleComposerSubmit}
                onBlur={handleLandingBlur}
                onFocus={warmChatThread}
                onInputActivity={warmChatThread}
                lang={lang}
              />

              <div className="flex flex-wrap items-center justify-center gap-2 sm:justify-start sm:gap-2.5">
                {quickAsks.map(({ key, label, prompt }) => (
                  <button
                    key={key}
                    type="button"
                    onClick={() => activateWithHandoff({ prompt })}
                    className="min-h-[44px] min-w-[44px] whitespace-nowrap rounded-full bg-surface-2 px-3.5 py-2 text-footnote font-medium text-label shadow-[inset_0_0.5px_0_rgb(255_255_255/0.12),inset_0_0_0_1px_rgb(255_255_255/0.08)] backdrop-blur-md transition-[transform,background-color] duration-500 ease-spring hover:bg-surface-3 active:scale-95 sm:px-4 sm:py-2.5 sm:text-subhead"
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );

  if (threadMounted) {
    return (
      <Suspense fallback={landingShell}>
        <ChatThread
          active={active}
          initialHandoff={handoff}
          onConsumeHandoff={handleConsumeHandoff}
        />
      </Suspense>
    );
  }

  return landingShell;
});

export default ChatPage;
