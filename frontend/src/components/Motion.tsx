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

/** Smooth CSS-animated progress bar with optional active shimmer. */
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
  const clamped = Math.max(0, Math.min(100, value));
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
        style={{ width: `${clamped}%` }}
        className={`relative overflow-hidden ${toneClass}`}
      >
        {active && clamped > 0 && clamped < 100 && (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 animate-shimmer bg-gradient-to-r from-transparent via-white/25 to-transparent"
          />
        )}
      </span>
    </div>
  );
}
