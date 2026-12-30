import { memo, type ReactNode } from "react";

/** Cap stagger delays so long episode or request lists stay snappy on mobile. */
export function staggerDelay(index: number, step = 0.035, max = 0.22): number {
  return Math.min(index * step, max);
}

/** GPU-composited staggered list/card entrance. */
export const StaggerItem = memo(function StaggerItem({
  index,
  children,
  className = "",
}: {
  index: number;
  children: ReactNode;
  className?: string;
}) {
  const delay = staggerDelay(index);
  return (
    <div
      className={className ? `animate-stagger-in ${className}` : "animate-stagger-in"}
      style={delay > 0 ? { animationDelay: `${delay}s` } : undefined}
    >
      {children}
    </div>
  );
});

/** Smooth compositor-only progress bar with optional active shimmer. */
export function AnimatedProgress({
  value,
  toneClass = "bg-accent",
  active = false,
  className = "",
  ariaLabel,
}: {
  value: number;
  toneClass?: string;
  active?: boolean;
  className?: string;
  ariaLabel?: string;
}) {
  const clamped = Math.max(0, Math.min(100, Number.isFinite(value) ? value : 0));
  const glow = active && clamped > 0 && clamped < 100;
  return (
    <div
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(clamped)}
      aria-label={ariaLabel}
      className={`progress relative ${className}`}
    >
      <span
        style={{ transform: `scaleX(${clamped / 100})` }}
        className={`relative w-full origin-left overflow-hidden ${glow && toneClass === "bg-accent" ? "progress-glow" : toneClass}`}
      >
        {glow && <span aria-hidden="true" className="progress-shimmer" />}
      </span>
    </div>
  );
}

/** Shared compositor-only progress bar using transform: scaleX(...) with full ARIA semantics. */
export function ProgressBar({
  value,
  max = 100,
  toneClass = "",
  active = false,
  className = "",
  ariaLabel,
  "aria-label": ariaLabelAttr,
}: {
  value: number;
  max?: number;
  toneClass?: string;
  active?: boolean;
  className?: string;
  ariaLabel?: string;
  "aria-label"?: string;
}) {
  const safeMax = Number.isFinite(max) && max > 0 ? max : 100;
  const clamped = Math.max(0, Math.min(safeMax, Number.isFinite(value) ? value : 0));
  const ratio = clamped / safeMax;
  return (
    <div
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={safeMax}
      aria-valuenow={safeMax === 100 ? Math.round(clamped) : Math.round(clamped * 100) / 100}
      aria-label={ariaLabelAttr ?? ariaLabel}
      className={`hub-progress ${toneClass} ${className}`.trim()}
    >
      <span
        aria-hidden="true"
        className="hub-progress-fill"
        style={{ transform: `scaleX(${ratio})` }}
      >
        {active && ratio > 0 && ratio < 1 && <span aria-hidden="true" className="progress-shimmer" />}
      </span>
    </div>
  );
}
