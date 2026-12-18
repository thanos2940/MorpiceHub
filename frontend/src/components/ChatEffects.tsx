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
      aria-label={leaving ? undefined : label}
      aria-hidden={leaving || undefined}
      data-leaving={leaving || undefined}
      className="chat-thinking-pill inline-flex min-h-[32px] items-center gap-2.5"
    >
      <AssistantSparkle size={18} />
      {showLabel && (
        <span className="chat-thinking-label text-subhead font-medium">{label}</span>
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

interface ChatStageDotsCanvas {
  readonly clientWidth: number;
  readonly clientHeight: number;
  width: number;
  height: number;
}

interface ChatStageDotsContext {
  fillStyle: string | CanvasGradient | CanvasPattern;
  setTransform(a: number, b: number, c: number, d: number, e: number, f: number): void;
  clearRect(x: number, y: number, w: number, h: number): void;
  beginPath(): void;
  moveTo(x: number, y: number): void;
  arc(x: number, y: number, r: number, start: number, end: number): void;
  fill(): void;
}

export interface ChatStageDotsController {
  setPhase(next: ChatStagePhase): void;
  setActive(next: boolean): void;
  dispose(): void;
}

export function createChatStageDotsController(
  canvas: ChatStageDotsCanvas,
  ctx: ChatStageDotsContext,
  {
    initialPhase,
    initialActive = true,
    palette,
    reduced = prefersReducedMotion(),
  }: {
    initialPhase: ChatStagePhase;
    initialActive?: boolean;
    palette: readonly Rgb[];
    reduced?: boolean;
  },
): ChatStageDotsController {
  const start = performance.now();
  let phase = initialPhase;
  let active = initialActive;
  let level = 0;
  let raf = 0;
  let frame = 0;
  let disposed = false;

  // Measure once on mount; subsequent size changes come from ResizeObserver.
  let width = canvas.clientWidth;
  let height = canvas.clientHeight;
  let dpr = Math.min(2, (typeof window !== "undefined" ? window.devicePixelRatio : 1) || 1);

  const syncCanvasBuffer = () => {
    if (width <= 0 || height <= 0) return;
    dpr = Math.min(2, (typeof window !== "undefined" ? window.devicePixelRatio : 1) || 1);
    const pw = Math.round(width * dpr);
    const ph = Math.round(height * dpr);
    if (canvas.width !== pw || canvas.height !== ph) {
      canvas.width = pw;
      canvas.height = ph;
    }
  };

  const isDocumentVisible = () =>
    typeof document === "undefined" || document.visibilityState === "visible";

  const canRun = () => !disposed && active && isDocumentVisible() && width > 0 && height > 0;

  const draw = (now: number) => {
    if (width <= 0 || height <= 0) return;
    const target = DOT_LEVELS[phase];
    level = reduced ? target : level + (target - level) * 0.035;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    const wide = width >= 640;
    drawChatDots(ctx, width, height, reduced ? 4 : (now - start) / 1000, level, {
      pitch: wide ? 8 : 7,
      maxRadius: wide ? 1.9 : 1.7,
      palette,
    });
  };

  const stopLoop = () => {
    if (raf) {
      cancelAnimationFrame(raf);
      raf = 0;
    }
  };

  const loop = (now: number) => {
    raf = 0;
    if (!canRun()) return;
    frame += 1;
    // Very wide screens draw at half rate: the motion is slow enough.
    if (width * height < 420_000 || frame % 2 === 0) draw(now);
    raf = requestAnimationFrame(loop);
  };

  const syncLoop = () => {
    if (reduced) {
      if (canRun()) draw(performance.now());
      return;
    }
    if (canRun()) {
      if (!raf) raf = requestAnimationFrame(loop);
    } else {
      stopLoop();
    }
  };

  const updateSize = (nextWidth: number, nextHeight: number) => {
    const w = Math.max(0, Math.round(nextWidth));
    const h = Math.max(0, Math.round(nextHeight));
    if (w === width && h === height) return;
    width = w;
    height = h;
    syncCanvasBuffer();
    syncLoop();
  };

  let observer: ResizeObserver | null = null;
  if (typeof ResizeObserver !== "undefined") {
    observer = new ResizeObserver((entries) => {
      const entry = entries[entries.length - 1];
      if (!entry) return;
      updateSize(entry.contentRect.width, entry.contentRect.height);
    });
    observer.observe(canvas as unknown as Element);
  }

  const handleVisibilityChange = () => {
    syncLoop();
  };
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", handleVisibilityChange);
  }

  syncCanvasBuffer();
  if (reduced) {
    if (canRun()) draw(start);
  } else {
    syncLoop();
  }

  return {
    setPhase(next: ChatStagePhase) {
      if (next === phase) return;
      phase = next;
      if (reduced && canRun()) draw(performance.now());
    },
    setActive(next: boolean) {
      if (next === active) return;
      active = next;
      syncLoop();
    },
    dispose() {
      disposed = true;
      stopLoop();
      observer?.disconnect();
      observer = null;
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", handleVisibilityChange);
      }
    },
  };
}

/**
 * Gemini-style halftone dots over the horizon glow, drawn on one canvas. The
 * field grows with the glow while thinking, dims while answering and fades
 * with the stage. Under reduced motion it is drawn once per phase, still.
 */
export function ChatStageDots({
  phase,
  active = true,
}: {
  phase: ChatStagePhase;
  active?: boolean;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const controllerRef = useRef<ChatStageDotsController | null>(null);
  const initialPhaseRef = useRef(phase);
  const initialActiveRef = useRef(active);

  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    const controller = createChatStageDotsController(canvas, ctx, {
      initialPhase: initialPhaseRef.current,
      initialActive: initialActiveRef.current,
      palette: readDotPalette(canvas),
    });
    controllerRef.current = controller;
    return () => {
      controller.dispose();
      controllerRef.current = null;
    };
  }, []);

  useEffect(() => {
    controllerRef.current?.setPhase(phase);
  }, [phase]);

  useEffect(() => {
    controllerRef.current?.setActive(active);
  }, [active]);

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
