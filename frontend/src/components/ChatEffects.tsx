import { useEffect, useId, useRef, type ReactNode } from "react";
import type { ChatStagePhase } from "../hooks/useChatStagePhase";
import { DOT_LEVELS, drawChatDots, parseColor, tintTowardWhite, type Rgb } from "../utils/chatDots";

export type ChatComposerState = "idle" | "focused" | "typing" | "replying";

/**
 * Calm luminous frame around the chat composer: a soft warm gradient outline
 * (opacity-pulsed) and a static glow layer whose opacity follows focus,
 * typing and replying, without ever shifting layout geometry.
 */
export function ComposerAuraShell({
  state,
  className = "",
  children,
}: {
  state: ChatComposerState;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div
      data-chat-state={state}
      className={`chat-composer-stage mx-auto w-full max-w-3xl ${className}`}
    >
      <div className="chat-composer-shell">
        <span className="chat-rim-spinner" aria-hidden="true" />
        {children}
      </div>
    </div>
  );
}

const SPARKLE_PATH =
  "M12 2.5c.55 4.6 2.9 6.95 7.5 7.5-4.6.55-6.95 2.9-7.5 7.5-.55-4.6-2.9-6.95-7.5-7.5 4.6-.55 6.95-2.9 7.5-7.5z";

/**
 * The Assistant's four-point sparkle in a warm-to-violet gradient. It turns
 * and breathes gently while the Assistant works (opt-in under
 * prefers-reduced-motion: no-preference).
 */
export function AssistantSparkle({ size = 18, className = "" }: { size?: number; className?: string }) {
  const gradientId = `sparkle-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  return (
    <svg
      className={`chat-sparkle ${className}`}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      aria-hidden="true"
      focusable="false"
    >
      <defs>
        <linearGradient id={gradientId} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" style={{ stopColor: "var(--color-accent-glow)" }} />
          <stop offset="0.5" style={{ stopColor: "var(--color-headline-to)" }} />
          <stop offset="1" style={{ stopColor: "var(--color-violet)" }} />
        </linearGradient>
      </defs>
      <path d={SPARKLE_PATH} fill={`url(#${gradientId})`} />
    </svg>
  );
}

/**
 * Thinking indicator shown while the concierge prepares its answer: the
 * sparkle beside a status line with a soft light passing through it. No pill
 * and no dots. With `leaving`, it stays mounted briefly and crossfades away
 * while the first words of the reply fade in beneath it; a leaving indicator
 * is hidden from assistive tech so it is not announced again.
 */
export function ThinkingPill({
  label,
  showLabel = false,
  leaving = false,
}: {
  label: string;
  showLabel?: boolean;
  leaving?: boolean;
}) {
  return (
    <div
      role={leaving ? undefined : "status"}
      aria-live={leaving ? undefined : "polite"}
      aria-hidden={leaving || undefined}
      data-leaving={leaving || undefined}
      className="chat-thinking-pill inline-flex min-h-[32px] items-center gap-2.5"
    >
      <AssistantSparkle size={18} />
      {showLabel ? (
        <span className="chat-thinking-label text-subhead font-medium">{label}</span>
      ) : (
        !leaving && <span className="sr-only">{label}</span>
      )}
    </div>
  );
}

/** Palette tokens the dots pick up along the horizon, left to right. */
const DOT_TOKENS = [
  "--color-accent-glow",
  "--color-headline-to",
  "--color-violet",
  "--color-info",
  "--color-accent-grad-from",
] as const;

function readDotPalette(el: Element): Rgb[] {
  const styles = getComputedStyle(el);
  const out: Rgb[] = [];
  for (const token of DOT_TOKENS) {
    const rgb = parseColor(styles.getPropertyValue(token));
    if (rgb) out.push(tintTowardWhite(rgb, 0.45));
  }
  return out;
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

export const CHAT_DOTS_FRAME_INTERVAL_MS = 33;

export interface ChatStageDotsControllerEnv {
  reducedMotion?: boolean;
  palette?: readonly Rgb[];
  getDevicePixelRatio?: () => number;
  now?: () => number;
  requestAnimationFrame?: (cb: FrameRequestCallback) => number;
  cancelAnimationFrame?: (id: number) => void;
  ResizeObserverCtor?: typeof ResizeObserver | null;
  addWindowResizeListener?: (cb: () => void) => () => void;
  addVisibilityListener?: (cb: () => void) => () => void;
  isDocumentHidden?: () => boolean;
}

export interface ChatStageDotsController {
  update: (next: { phase: ChatStagePhase; active: boolean }) => void;
  destroy: () => void;
}

/**
 * Drives the `ChatStageDots` canvas outside React so dimensions stay cached via
 * `ResizeObserver`, frames are throttled to 30fps, and the rAF loop pauses when
 * the tab is hidden or the stage is settling.
 */
export function createChatStageDotsController(
  canvas: Pick<HTMLCanvasElement, "clientWidth" | "clientHeight" | "width" | "height" | "getContext">,
  initial: { phase: ChatStagePhase; active: boolean },
  env: ChatStageDotsControllerEnv = {},
): ChatStageDotsController | null {
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  const reduced = env.reducedMotion ?? prefersReducedMotion();
  const palette = env.palette ?? readDotPalette(canvas as unknown as Element);
  const getDpr = env.getDevicePixelRatio ?? (() => (typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1));
  const nowFn = env.now ?? (() => performance.now());
  const rafFn = env.requestAnimationFrame ?? ((cb) => requestAnimationFrame(cb));
  const cancelRafFn = env.cancelAnimationFrame ?? ((id) => cancelAnimationFrame(id));
  const isHidden =
    env.isDocumentHidden ?? (() => typeof document !== "undefined" && Boolean(document.hidden));

  const start = nowFn();
  let phase = initial.phase;
  let active = initial.active;
  let level = 0;
  let raf = 0;
  let lastDraw = -Infinity;
  let width = 0;
  let height = 0;
  let dpr = 1;
  let destroyed = false;

  const shouldAnimate = () =>
    !destroyed && !reduced && active && phase !== "settling" && phase !== "idle" && !isHidden();

  const applySize = (nextW: number, nextH: number): boolean => {
    const w = Math.max(0, Math.round(nextW));
    const h = Math.max(0, Math.round(nextH));
    const nextDpr = Math.min(2, getDpr());
    let resized = false;
    width = w;
    height = h;
    dpr = nextDpr;
    if (w > 0 && h > 0) {
      const pw = Math.round(w * nextDpr);
      const ph = Math.round(h * nextDpr);
      if (canvas.width !== pw || canvas.height !== ph) {
        canvas.width = pw;
        canvas.height = ph;
        resized = true;
      }
    }
    return resized;
  };

  const syncFromDom = (): boolean => applySize(canvas.clientWidth, canvas.clientHeight);

  const draw = (now: number) => {
    if (!width || !height) return;
    const target = DOT_LEVELS[phase];
    level = reduced ? target : level + (target - level) * 0.07;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    const wide = width >= 640;
    drawChatDots(ctx, width, height, reduced ? 4 : (now - start) / 1000, level, {
      pitch: wide ? 11 : 10,
      maxRadius: wide ? 2.1 : 1.9,
      palette,
    });
  };

  const stopLoop = () => {
    if (raf !== 0) {
      cancelRafFn(raf);
      raf = 0;
    }
  };

  const loop = (now: number) => {
    raf = 0;
    if (!shouldAnimate()) return;
    if (now - lastDraw >= CHAT_DOTS_FRAME_INTERVAL_MS) {
      lastDraw = now;
      draw(now);
    }
    raf = rafFn(loop);
  };

  const startLoop = (drawImmediately = false) => {
    if (!shouldAnimate()) return;
    if (drawImmediately && width > 0 && height > 0) {
      const now = nowFn();
      lastDraw = now;
      draw(now);
    }
    if (raf === 0) {
      raf = rafFn(loop);
    }
  };

  const handleSizeChange = (nextW: number, nextH: number) => {
    if (destroyed) return;
    const resized = applySize(nextW, nextH);
    if (!resized || width <= 0 || height <= 0) return;
    if (reduced) {
      if (active) draw(nowFn());
    } else if (shouldAnimate()) {
      const now = nowFn();
      lastDraw = now;
      draw(now);
    }
  };

  // Initial mount size read.
  syncFromDom();

  const ResizeObserverImpl =
    env.ResizeObserverCtor !== undefined
      ? env.ResizeObserverCtor
      : typeof ResizeObserver !== "undefined"
        ? ResizeObserver
        : null;

  let observer: ResizeObserver | null = null;
  let removeWindowResize: (() => void) | null = null;
  if (ResizeObserverImpl) {
    observer = new ResizeObserverImpl((entries) => {
      const entry = entries[entries.length - 1];
      if (entry?.contentRect) {
        handleSizeChange(entry.contentRect.width, entry.contentRect.height);
      } else {
        handleSizeChange(canvas.clientWidth, canvas.clientHeight);
      }
    });
    observer.observe(canvas as unknown as Element);
  } else {
    const onResize = () => handleSizeChange(canvas.clientWidth, canvas.clientHeight);
    if (env.addWindowResizeListener) {
      removeWindowResize = env.addWindowResizeListener(onResize);
    } else if (typeof window !== "undefined") {
      window.addEventListener("resize", onResize);
      removeWindowResize = () => window.removeEventListener("resize", onResize);
    }
  }

  const onVisibilityChange = () => {
    if (destroyed) return;
    if (isHidden()) {
      stopLoop();
      return;
    }
    if (reduced) {
      if (active) {
        syncFromDom();
        draw(nowFn());
      }
      return;
    }
    if (shouldAnimate()) {
      syncFromDom();
      startLoop(true);
    }
  };

  let removeVisibility: (() => void) | null = null;
  if (env.addVisibilityListener) {
    removeVisibility = env.addVisibilityListener(onVisibilityChange);
  } else if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibilityChange);
    removeVisibility = () => document.removeEventListener("visibilitychange", onVisibilityChange);
  }

  if (reduced) {
    if (active && !isHidden()) draw(start);
  } else {
    startLoop(false);
  }

  return {
    update(next) {
      if (destroyed) return;
      const wasActive = active;
      const prevPhase = phase;
      phase = next.phase;
      active = next.active;

      if (reduced) {
        if (active && !isHidden()) {
          if (!wasActive || width === 0 || height === 0) syncFromDom();
          draw(nowFn());
        }
        return;
      }

      if (!shouldAnimate()) {
        stopLoop();
        return;
      }

      const resumingFromHidden = !wasActive && active;
      const resumingFromSettling = prevPhase === "settling" && phase !== "settling";
      if (resumingFromHidden || width === 0 || height === 0) {
        syncFromDom();
      }
      if (resumingFromHidden || resumingFromSettling || raf === 0) {
        lastDraw = -Infinity;
        startLoop(resumingFromHidden);
      }
    },
    destroy() {
      destroyed = true;
      stopLoop();
      observer?.disconnect();
      removeWindowResize?.();
      removeVisibility?.();
    },
  };
}

/**
 * Gemini-style halftone dots over the horizon glow, drawn on one canvas. The
 * field grows with the glow while thinking, dims while answering and fades
 * with the stage. Under reduced motion it is drawn once per phase, still.
 */
export function ChatStageDots({ phase, active = true }: { phase: ChatStagePhase; active?: boolean }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const controllerRef = useRef<ChatStageDotsController | null>(null);
  const initialRef = useRef({ phase, active });
  initialRef.current = { phase, active };

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const controller = createChatStageDotsController(canvas, initialRef.current);
    controllerRef.current = controller;
    return () => {
      controller?.destroy();
      controllerRef.current = null;
    };
  }, []);

  useEffect(() => {
    controllerRef.current?.update({ phase, active });
  }, [phase, active]);

  return <canvas ref={canvasRef} className="chat-stage-dots" aria-hidden="true" />;
}

/**
 * Immersive, page-level light behind the Assistant thread, modelled on
 * Gemini Live: a soft horizon glow rises from the bottom edge with halftone
 * dots swirling over it. On send (`invokeKey` changes) the horizon swells up,
 * then breathes while thinking; once answer text streams in it sinks to half
 * and dims; when the reply is done it fades away. Unmounted while idle so a
 * quiet chat costs nothing.
 *
 * Every light is a wide, flat ellipse whose centre sits below the screen, so
 * no edge or bright point is ever visible. Animates `transform` / `opacity`
 * only; spatial motion is opt-in under prefers-reduced-motion: no-preference.
 *
 * The parent must establish a stacking context (`isolate`) so the stage's
 * `z-index: -1` paints above the parent background but below its content.
 */
export function ChatStage({
  phase,
  invokeKey,
  active = true,
}: {
  phase: ChatStagePhase;
  invokeKey: number;
  active?: boolean;
}) {
  if (phase === "idle") return null;
  return (
    <div className="chat-stage" data-phase={phase} aria-hidden="true">
      <div className="chat-stage-glow">
        <div key={invokeKey} className="chat-stage-swell">
          <div className="chat-stage-breath">
            <span className="chat-stage-lobe chat-stage-lobe-1" />
            <span className="chat-stage-lobe chat-stage-lobe-2" />
            <span className="chat-stage-lobe chat-stage-lobe-3" />
            <span className="chat-stage-lobe chat-stage-lobe-4" />
            <span className="chat-stage-lobe chat-stage-lobe-5" />
          </div>
          <span className="chat-stage-grain" />
        </div>
      </div>
      <ChatStageDots phase={phase} active={active} />
    </div>
  );
}
