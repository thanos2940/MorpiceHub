import type { ReactNode } from "react";
import { AnimatePresence, motion } from "framer-motion";

export const SPRING_SNAPPY = {
  type: "spring" as const,
  stiffness: 420,
  damping: 32,
  mass: 0.8,
};

export const SPRING_GENTLE = {
  type: "spring" as const,
  stiffness: 300,
  damping: 28,
  mass: 0.9,
};

export const EASE_OUT = [0.22, 1, 0.36, 1] as const;

/** Cap stagger delays so long episode or request lists stay snappy on mobile. */
export function staggerDelay(index: number, step = 0.035, max = 0.22): number {
  return Math.min(index * step, max);
}

/** Smooth height + opacity accordion using AnimatePresence. */
export function AnimatedCollapse({
  open,
  children,
  className = "",
}: {
  open: boolean;
  children: ReactNode;
  className?: string;
}) {
  return (
    <AnimatePresence initial={false}>
      {open && (
        <motion.div
          initial={{ height: 0, opacity: 0 }}
          animate={{ height: "auto", opacity: 1 }}
          exit={{ height: 0, opacity: 0 }}
          transition={{ duration: 0.28, ease: EASE_OUT }}
          className={`overflow-hidden ${className}`}
        >
          {children}
        </motion.div>
      )}
    </AnimatePresence>
  );
}

/** GPU-composited staggered list/card entrance. */
export function StaggerItem({
  index,
  children,
  className = "",
}: {
  index: number;
  children: ReactNode;
  className?: string;
}) {
  return (
    <motion.div
      initial={{ opacity: 0, y: 10 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.32, delay: staggerDelay(index), ease: EASE_OUT }}
      className={className}
    >
      {children}
    </motion.div>
  );
}

/** Spring-animated progress bar with optional active shimmer. */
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
      <motion.div
        initial={{ width: 0 }}
        animate={{ width: `${clamped}%` }}
        transition={SPRING_GENTLE}
        className={`relative h-full overflow-hidden rounded-full ${toneClass}`}
      >
        {active && clamped > 0 && clamped < 100 && (
          <span
            aria-hidden="true"
            className="absolute inset-0 animate-shimmer bg-gradient-to-r from-transparent via-white/25 to-transparent bg-[length:200%_100%]"
          />
        )}
      </motion.div>
    </div>
  );
}
