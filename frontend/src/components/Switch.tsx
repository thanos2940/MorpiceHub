import { haptic } from "../utils/haptics";

/**
 * iOS-style on/off switch. On is a soft green, as on iOS, rather than the
 * accent: "on" should read the same everywhere, whatever the brand colour.
 */
export function Switch({
  checked,
  onChange,
  disabled = false,
  label,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
  /** Accessible name when no visible label is associated. */
  label: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => {
        haptic();
        onChange(!checked);
      }}
      className={`hit-44 h-[31px] w-[51px] shrink-0 rounded-full transition-[background-color,box-shadow,transform] duration-300 ease-smooth active:scale-[0.96] disabled:opacity-40 ${
        checked
          ? "bg-positive shadow-[0_0_14px_-4px_rgb(146_199_164/0.5)]"
          : "bg-fill-3 ring-1 ring-inset ring-control-border"
      }`}
    >
      <span
        aria-hidden="true"
        className={`absolute left-[2px] top-[2px] h-[27px] w-[27px] rounded-full shadow-[0_3px_8px_rgb(0_0_0/0.25)] transition-[transform,background-color] duration-300 ease-spring ${
          checked ? "translate-x-5 bg-surface-solid" : "translate-x-0 bg-control-knob"
        }`}
      />
    </button>
  );
}
