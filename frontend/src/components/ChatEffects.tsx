import { useEffect, useId, useRef, type ReactNode } from "react";
import type { ChatStagePhase } from "../hooks/useChatStagePhase";
import { usePrefersReducedMotion } from "../hooks/usePrefersReducedMotion";
import {
  createChatDotsScratch,
  DOT_LEVELS,
  drawChatDots,
  parseColor,
  tintTowardWhite,
  type ChatDotsScratch,
  type Rgb,
} from "../utils/chatDots";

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

/**
 * Gemini-style halftone dots over the horizon glow, drawn on one canvas. The
 * field grows with the glow while thinking, dims while answering and fades
 * with the stage. Under reduced motion it is drawn once per phase, still.
 */
export function ChatStageDots({ phase }: { phase: ChatStagePhase }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const reduced = usePrefersReducedMotion();
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  const scratchRef = useRef<ChatDotsScratch | null>(null);
  const levelRef = useRef(0);
  const syncRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    const scratch = (scratchRef.current ??= createChatDotsScratch());
    const palette = readDotPalette(canvas);
    const start = performance.now();
    let width = canvas.clientWidth;
    let height = canvas.clientHeight;
    let raf = 0;
    let frame = 0;

    const isVisibleAndSized = () =>
      (typeof document === "undefined" || !document.hidden) && width > 0 && height > 0;

    const isSettledToZero = () => DOT_LEVELS[phaseRef.current] === 0 && levelRef.current <= 0.01;

    const stop = () => {
      if (raf) {
        cancelAnimationFrame(raf);
        raf = 0;
      }
    };

    const draw = (now: number) => {
      if (width <= 0 || height <= 0) return;
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const pw = Math.round(width * dpr);
      const ph = Math.round(height * dpr);
      if (canvas.width !== pw || canvas.height !== ph) {
        canvas.width = pw;
        canvas.height = ph;
      }
      const target = DOT_LEVELS[phaseRef.current];
      if (reduced) {
        levelRef.current = target;
      } else {
        levelRef.current = levelRef.current + (target - levelRef.current) * 0.035;
        if (target === 0 && levelRef.current <= 0.01) {
          levelRef.current = 0;
        }
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);
      if (levelRef.current <= 0.01) return;
      const wide = width >= 640;
      drawChatDots(
        ctx,
        width,
        height,
        reduced ? 4 : (now - start) / 1000,
        levelRef.current,
        {
          pitch: wide ? 8 : 7,
          maxRadius: wide ? 1.9 : 1.7,
          palette,
        },
        scratch,
      );
    };

    const loop = (now: number) => {
      raf = 0;
      if (!isVisibleAndSized()) return;
      frame += 1;
      // Very wide screens draw at half rate: the motion is slow enough.
      if (width * height < 420_000 || frame % 2 === 0) draw(now);
      if (!isSettledToZero() && isVisibleAndSized()) {
        raf = requestAnimationFrame(loop);
      }
    };

    const sync = () => {
      if (!isVisibleAndSized()) {
        stop();
        return;
      }
      if (reduced) {
        stop();
        draw(performance.now());
        return;
      }
      if (isSettledToZero()) {
        stop();
        return;
      }
      if (!raf) {
        raf = requestAnimationFrame(loop);
      }
    };

    syncRef.current = sync;

    const ro =
      typeof ResizeObserver === "function"
        ? new ResizeObserver((entries) => {
            const entry = entries[entries.length - 1];
            if (!entry) return;
            const nextWidth = Math.max(0, Math.round(entry.contentRect.width));
            const nextHeight = Math.max(0, Math.round(entry.contentRect.height));
            if (nextWidth === width && nextHeight === height) return;
            width = nextWidth;
            height = nextHeight;
            sync();
          })
        : null;
    ro?.observe(canvas);

    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", sync);
    }

    sync();

    return () => {
      stop();
      syncRef.current = null;
      ro?.disconnect();
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", sync);
      }
    };
  }, [reduced]);

  useEffect(() => {
    syncRef.current?.();
  }, [phase]);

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
export function ChatStage({ phase, invokeKey }: { phase: ChatStagePhase; invokeKey: number }) {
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
      <ChatStageDots phase={phase} />
    </div>
  );
}
