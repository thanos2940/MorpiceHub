/** Inline SVG icons — split into focused modules to avoid entry-chunk bloat. */

import { base, type IconProps } from "./icons/Svg";

export * from "./icons/CoreIcons";
export * from "./icons/NavIcons";
export * from "./icons/GuideIcons";
export * from "./icons/ActionIcons";

export const RefreshIcon = ({ className = base }: IconProps) => (
  <svg
    className={className}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.9"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d="M21 12a9 9 0 1 1-2.64-6.36" />
    <path d="M21 3v6h-6" />
  </svg>
);
