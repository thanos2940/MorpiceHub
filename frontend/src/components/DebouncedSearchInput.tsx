import { forwardRef, memo, useEffect, useImperativeHandle, useRef, useState } from "react";

import { PulseDots, SearchIcon, XIcon } from "./Icons";
import { scrollElementIntoView } from "../utils/scroll";

export type DebouncedSearchInputHandle = {
  focus: (options?: FocusOptions) => void;
  focusAndScroll: () => void;
  clear: () => void;
  setValue: (next: string) => void;
};

export type DebouncedSearchInputProps = {
  initialValue?: string;
  searching: boolean;
  debounceMs: number;
  placeholder: string;
  clearLabel: string;
  offline?: boolean;
  className?: string;
  onHasQueryChange: (hasQuery: boolean) => void;
  onCommitQuery: (query: string) => void;
  onClear: () => void;
  onTyping?: () => void;
  onPrefetch?: () => void;
};

export const DebouncedSearchInput = memo(
  forwardRef<DebouncedSearchInputHandle, DebouncedSearchInputProps>(
    function DebouncedSearchInput(
      {
        initialValue = "",
        searching,
        debounceMs,
        placeholder,
        clearLabel,
        offline = false,
        className,
        onHasQueryChange,
        onCommitQuery,
        onClear,
        onTyping,
        onPrefetch,
      },
      ref,
    ) {
      const [value, setValue] = useState(initialValue);
      const inputRef = useRef<HTMLInputElement>(null);
      const debounceTimerRef = useRef<number | null>(null);
      const wasNonEmptyRef = useRef(initialValue.trim().length > 0);

      useImperativeHandle(
        ref,
        () => ({
          focus: (options?: FocusOptions) => {
            inputRef.current?.focus(options);
          },
          focusAndScroll: () => {
            inputRef.current?.focus();
            scrollElementIntoView(inputRef.current, { block: "center" });
          },
          clear: () => {
            if (debounceTimerRef.current !== null) {
              window.clearTimeout(debounceTimerRef.current);
              debounceTimerRef.current = null;
            }
            wasNonEmptyRef.current = false;
            setValue("");
          },
          setValue: (next: string) => {
            if (debounceTimerRef.current !== null) {
              window.clearTimeout(debounceTimerRef.current);
              debounceTimerRef.current = null;
            }
            wasNonEmptyRef.current = next.trim().length > 0;
            setValue(next);
          },
        }),
        [],
      );

      useEffect(() => {
        return () => {
          if (debounceTimerRef.current !== null) {
            window.clearTimeout(debounceTimerRef.current);
            debounceTimerRef.current = null;
          }
        };
      }, []);

      const handleChange = (next: string) => {
        onPrefetch?.();
        setValue(next);
        onTyping?.();
        const trimmed = next.trim();
        const isNonEmpty = trimmed.length > 0;
        if (debounceTimerRef.current !== null) {
          window.clearTimeout(debounceTimerRef.current);
          debounceTimerRef.current = null;
        }
        if (isNonEmpty !== wasNonEmptyRef.current) {
          wasNonEmptyRef.current = isNonEmpty;
          onHasQueryChange(isNonEmpty);
        }
        if (!isNonEmpty) {
          onCommitQuery("");
          return;
        }
        debounceTimerRef.current = window.setTimeout(() => {
          debounceTimerRef.current = null;
          onCommitQuery(trimmed);
        }, debounceMs);
      };

      const handleClear = () => {
        if (debounceTimerRef.current !== null) {
          window.clearTimeout(debounceTimerRef.current);
          debounceTimerRef.current = null;
        }
        wasNonEmptyRef.current = false;
        setValue("");
        // The clear button unmounts with the text, so hand focus back first.
        inputRef.current?.focus({ preventScroll: true });
        onClear();
      };

      return (
        <div
          className={
            className ? `relative ${className} flex items-center` : "relative flex items-center"
          }
        >
          <SearchIcon
            className={`pointer-events-none absolute left-3.5 h-5 w-5 text-label-3 ${
              offline ? "opacity-60" : ""
            }`}
          />
          <input
            ref={inputRef}
            type="text"
            inputMode="search"
            enterKeyHint="search"
            value={value}
            disabled={offline}
            aria-disabled={offline || undefined}
            onFocus={offline ? undefined : onPrefetch}
            onChange={(e) => handleChange(e.target.value)}
            placeholder={placeholder}
            aria-label={placeholder}
            className="search-field"
          />
          {searching ? (
            <PulseDots className="pointer-events-none absolute right-3.5 text-accent-text" />
          ) : value ? (
            <button
              type="button"
              onClick={handleClear}
              className="absolute right-0 flex h-11 w-11 items-center justify-center transition-transform active:scale-90 animate-scale-in"
              aria-label={clearLabel}
            >
              <span className="flex h-5 w-5 items-center justify-center rounded-full bg-label-3 text-canvas">
                <XIcon className="h-3 w-3 [stroke-width:3]" />
              </span>
            </button>
          ) : null}
        </div>
      );
    },
  ),
);
