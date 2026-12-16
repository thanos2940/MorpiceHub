import { useId, useRef, type KeyboardEvent, type ReactNode } from "react";
import { motion } from "framer-motion";

import { SPRING_SNAPPY } from "./Motion";

/**
 * iOS segmented control with physics-based `layoutId` sliding thumb.
 */
export function Segmented<T extends string>({
  value,
  onChange,
  options,
  label,
  className = "",
}: {
  value: T;
  onChange: (value: T) => void;
  options: { value: T; label: ReactNode }[];
  /** Accessible name for the group. */
  label: string;
  className?: string;
}) {
  const thumbId = useId();
  const buttonRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const activeIndex = Math.max(0, options.findIndex((o) => o.value === value));

  const moveFocusAndSelect = (targetIndex: number) => {
    const nextOption = options[targetIndex];
    if (!nextOption) return;
    onChange(nextOption.value);
    buttonRefs.current[targetIndex]?.focus();
  };

  const handleKeyDown = (index: number) => (event: KeyboardEvent<HTMLButtonElement>) => {
    if (options.length === 0) return;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      event.preventDefault();
      moveFocusAndSelect((index + 1) % options.length);
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      event.preventDefault();
      moveFocusAndSelect((index - 1 + options.length) % options.length);
    } else if (event.key === "Home") {
      event.preventDefault();
      moveFocusAndSelect(0);
    } else if (event.key === "End") {
      event.preventDefault();
      moveFocusAndSelect(options.length - 1);
    }
  };

  return (
    <div
      role="radiogroup"
      aria-label={label}
      className={`relative grid min-h-[44px] auto-cols-fr grid-flow-col rounded-full bg-fill-2 p-[3px] ring-1 ring-inset ring-white/[0.05] ${className}`}
    >
      {options.map((option, index) => {
        const selected = option.value === value;
        return (
          <motion.button
            key={option.value}
            ref={(el) => {
              buttonRefs.current[index] = el;
            }}
            type="button"
            role="radio"
            aria-checked={selected}
            tabIndex={index === activeIndex ? 0 : -1}
            whileTap={{ scale: 0.97 }}
            onClick={() => onChange(option.value)}
            onKeyDown={handleKeyDown(index)}
            className={`relative z-10 flex min-h-[44px] min-w-0 items-center justify-center truncate rounded-full px-3 py-1.5 text-subhead transition-colors duration-200 ${
              selected ? "font-semibold text-label" : "font-medium text-label-2 hover:text-label"
            }`}
          >
            {selected && (
              <motion.span
                layoutId={thumbId}
                transition={SPRING_SNAPPY}
                aria-hidden="true"
                className="absolute inset-0 -z-10 rounded-full bg-control-thumb shadow-thumb ring-1 ring-inset ring-white/[0.1]"
              />
            )}
            <span className="truncate">{option.label}</span>
          </motion.button>
        );
      })}
    </div>
  );
}
