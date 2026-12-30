import { useRef, type KeyboardEvent, type ReactNode } from "react";

import { haptic } from "../utils/haptics";

/**
 * iOS segmented control with CSS-translated sliding thumb.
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
  const buttonRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const selectedIndex = options.findIndex((o) => o.value === value);
  const activeIndex = Math.max(0, selectedIndex);

  const selectValue = (nextValue: T) => {
    if (nextValue === value) return;
    haptic();
    onChange(nextValue);
  };

  const moveFocusAndSelect = (targetIndex: number) => {
    const nextOption = options[targetIndex];
    if (!nextOption) return;
    selectValue(nextOption.value);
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
      className={`relative grid min-h-[44px] auto-cols-fr grid-flow-col rounded-full bg-fill-2 p-[3px] ring-1 ring-inset ring-control-border ${className}`}
    >
      {options.length > 0 && selectedIndex >= 0 && (
        <span aria-hidden="true" className="pointer-events-none absolute inset-[3px]">
          <span
            data-segmented-thumb=""
            className="block h-full rounded-full bg-control-thumb shadow-thumb ring-1 ring-inset ring-control-border transition-transform duration-300 ease-spring"
            style={{
              width: `${100 / options.length}%`,
              transform: `translate3d(${activeIndex * 100}%, 0, 0)`,
            }}
          />
        </span>
      )}
      {options.map((option, index) => {
        const selected = option.value === value;
        return (
          <button
            key={option.value}
            ref={(el) => {
              buttonRefs.current[index] = el;
            }}
            type="button"
            role="radio"
            aria-checked={selected}
            tabIndex={index === activeIndex ? 0 : -1}
            onClick={() => selectValue(option.value)}
            onKeyDown={handleKeyDown(index)}
            className={`relative z-10 flex min-h-[44px] min-w-0 items-center justify-center truncate rounded-full px-2.5 py-1.5 text-subhead transition-[color,transform] duration-200 active:scale-[0.97] ${
              selected ? "font-semibold text-label" : "font-medium text-label-2 hover:text-label"
            }`}
          >
            <span className="truncate">{option.label}</span>
          </button>
        );
      })}
    </div>
  );
}
