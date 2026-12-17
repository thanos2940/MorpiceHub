import type { ReactNode } from "react";

export type ChatComposerState = "idle" | "focused" | "typing" | "replying";

/**
 * Gemini-Live-inspired luminous stage around a chat composer.
 *
 * Renders three compositor-only swirling radial-gradient light orbs behind the
 * pill, a rotating conic-gradient 1.5px rim, and a gliding top-edge light
 * ribbon. Responds smoothly to focus, active typing, and assistant replying
 * states without ever shifting layout geometry.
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
 */
export function ThinkingPill({
  label,
  showLabel = false,
  decorative = false,
}: {
  label: string;
  showLabel?: boolean;
  decorative?: boolean;
}) {
  return (
    <div
      role={decorative ? undefined : "status"}
      aria-live={decorative ? undefined : "polite"}
      aria-label={decorative ? undefined : label}
      className="chat-thinking-pill inline-flex items-center gap-2.5 rounded-full px-4 py-2.5 backdrop-blur-md animate-fade-in"
    >
      <span className="chat-thinking-glow" aria-hidden="true" />
      <SwirlDots size="md" className="relative z-[1]" />
      {showLabel && (
        <span className="relative z-[1] text-footnote font-medium text-label-2">
          {label}
        </span>
      )}
    </div>
  );
}
