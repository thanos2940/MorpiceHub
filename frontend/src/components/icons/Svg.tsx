/** Shared inline SVG wrapper for UI icons. */

import type { ReactNode } from "react";

export type IconProps = { className?: string };

export const base = "h-5 w-5";

export function Svg({ className, children }: IconProps & { children: ReactNode }) {
  return (
    <svg
      className={className ?? base}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {children}
    </svg>
  );
}
