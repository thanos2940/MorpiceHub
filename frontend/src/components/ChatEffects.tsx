import type { CSSProperties, ReactNode } from "react";
import type { ChatStagePhase } from "../hooks/useChatStagePhase";

export type ChatComposerState = "idle" | "focused" | "typing" | "replying";

/**
 * Gemini-Live-inspired luminous stage around a chat composer.
 *
 * Renders three compositor-only swirling radial-gradient light orbs behind the
 * pill, a lightweight opacity-pulsed 1.5px gradient rim, and a gliding top-edge
 * light ribbon. Responds smoothly to focus, active typing, and assistant
 * replying states without ever shifting layout geometry.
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
      <div className="chat-aura-bloom" aria-hidden="true">
        <span className="chat-aura-orb chat-aura-orb-warm" />
        <span className="chat-aura-orb chat-aura-orb-violet" />
        <span className="chat-aura-orb chat-aura-orb-sky" />
      </div>
      <div className="chat-composer-shell">
        <span className="chat-rim-spinner" aria-hidden="true" />
        {children}
      </div>
    </div>
  );
}

/**
 * Subtle top-edge gliding light ribbon tucked inside the composer's inner pill.
 */
export function ComposerTopRibbon() {
  return (
    <span className="chat-top-ribbon" aria-hidden="true">
      <span className="chat-top-ribbon-beam" />
    </span>
  );
}

/**
 * Four luminous dots that slowly weave and swirl left and right in an orbital
 * figure-8 path (pure transform/opacity; falls back to a calm static row under
 * prefers-reduced-motion).
 */
export function SwirlDots({
  size = "md",
  className = "",
}: {
  size?: "md" | "sm";
  className?: string;
}) {
  return (
    <span
      className={`swirl-dots ${size === "sm" ? "swirl-dots-sm" : ""} ${className}`}
      aria-hidden="true"
    >
      <span className="swirl-dot swirl-dot-1" />
      <span className="swirl-dot swirl-dot-2" />
      <span className="swirl-dot swirl-dot-3" />
      <span className="swirl-dot swirl-dot-4" />
    </span>
  );
}

/**
 * Living thinking/loading pill shown while the concierge prepares its answer.
 *
 * It settles in just after the question, breathes, and a soft light sweeps
 * across it. With `leaving`, it stays mounted briefly and crossfades away
 * (lifting slightly) while the first words of the reply fade in beneath it;
 * a leaving pill is hidden from assistive tech so it is not announced again.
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
      className="chat-thinking-pill inline-flex items-center gap-2.5 rounded-full px-4 py-2.5"
    >
      <span className="chat-thinking-glow" aria-hidden="true" />
      <SwirlDots size="md" className="relative z-[1]" />
      {showLabel && (
        <span className="chat-thinking-label relative z-[1] text-footnote font-medium">
          {label}
        </span>
      )}
    </div>
  );
}

/**
 * Sparks that rise and sway up the thread while the Assistant works. Fixed
 * values (not random) so server and client markup match and every reply
 * gets the same choreography: x position, start delay, rise duration, sway
 * amplitude, dot size and palette colour.
 */
const STAGE_SPARKS: ReadonlyArray<{
  x: string;
  delay: string;
  dur: string;
  amp: string;
  size: string;
  color: string;
}> = [
  { x: "8%", delay: "0ms", dur: "4.6s", amp: "24px", size: "9px", color: "var(--color-accent-glow)" },
  { x: "17%", delay: "380ms", dur: "5.4s", amp: "32px", size: "7px", color: "var(--color-violet)" },
  { x: "26%", delay: "120ms", dur: "4.2s", amp: "22px", size: "10px", color: "var(--color-accent-grad-from)" },
  { x: "34%", delay: "620ms", dur: "5.8s", amp: "36px", size: "7px", color: "var(--color-info)" },
  { x: "42%", delay: "60ms", dur: "4.4s", amp: "26px", size: "11px", color: "var(--color-accent-glow)" },
  { x: "49%", delay: "460ms", dur: "5.1s", amp: "30px", size: "8px", color: "var(--color-headline-to)" },
  { x: "56%", delay: "220ms", dur: "4.8s", amp: "24px", size: "10px", color: "var(--color-accent-grad-from)" },
  { x: "63%", delay: "700ms", dur: "5.6s", amp: "34px", size: "7px", color: "var(--color-teal)" },
  { x: "71%", delay: "160ms", dur: "4.3s", amp: "22px", size: "9px", color: "var(--color-violet)" },
  { x: "79%", delay: "540ms", dur: "5.2s", amp: "30px", size: "8px", color: "var(--color-accent-glow)" },
  { x: "87%", delay: "300ms", dur: "4.7s", amp: "26px", size: "10px", color: "var(--color-info)" },
  { x: "94%", delay: "820ms", dur: "5.9s", amp: "32px", size: "7px", color: "var(--color-headline-to)" },
];

/**
 * Immersive, page-level aura behind the Assistant thread.
 *
 * While the Assistant is thinking, large warm light blooms swirl slowly around
 * a pivot low on the screen and luminous sparks rise and sway up the thread.
 * Once answer text streams in, the swirl dims and sinks; when the reply is
 * done it fades back to the app's normal ambient background. Unmounted while
 * idle so a quiet chat costs nothing.
 *
 * Everything animates `transform` / `opacity` only. Under
 * `prefers-reduced-motion: reduce` the blooms hold still and the sparks never
 * render, leaving a calm colour wash that fades in and out.
 *
 * The parent must establish a stacking context (`isolate`) so the stage's
 * `z-index: -1` paints above the parent background but below its content.
 */
export function ChatStage({ phase, invokeKey }: { phase: ChatStagePhase; invokeKey: number }) {
  if (phase === "idle") return null;
  return (
    <div className="chat-stage" data-phase={phase} aria-hidden="true">
      <div className="chat-stage-drift">
        <div className="chat-stage-swirl">
          <span className="chat-stage-orb chat-stage-orb-1" />
          <span className="chat-stage-orb chat-stage-orb-2" />
          <span className="chat-stage-orb chat-stage-orb-3" />
          <span className="chat-stage-orb chat-stage-orb-4" />
          <span className="chat-stage-orb chat-stage-orb-5" />
        </div>
      </div>
      <div className="chat-stage-horizon" />
      <div key={`rim-${invokeKey}`} className="chat-stage-rim" />
      <div key={invokeKey} className="chat-stage-sparks">
        {STAGE_SPARKS.map((spark) => (
          <span
            key={spark.x}
            className="chat-stage-spark"
            style={
              {
                "--spark-x": spark.x,
                "--spark-delay": spark.delay,
                "--spark-dur": spark.dur,
                "--spark-amp": spark.amp,
                "--spark-size": spark.size,
                "--spark-color": spark.color,
              } as CSSProperties
            }
          >
            <span className="chat-stage-spark-dot" />
          </span>
        ))}
      </div>
    </div>
  );
}
