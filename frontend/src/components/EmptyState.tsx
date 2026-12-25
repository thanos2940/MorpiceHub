import type { ReactNode } from "react";

export interface EmptyStateProps {
  icon: ReactNode;
  title: string;
  blurb?: string;
  action?: ReactNode;
  tone?: "neutral" | "amber";
  framed?: boolean;
  className?: string;
  role?: "status" | "alert";
}

export function EmptyState({
  icon,
  title,
  blurb,
  action,
  tone,
  framed,
  className,
  role,
}: EmptyStateProps) {
  return (
    <div
      role={role}
      className={`flex flex-col items-center text-center animate-fade-up ${
        framed ? "card px-6 py-10 overflow-hidden" : "px-6 py-14"
      }${className ? ` ${className}` : ""}`}
    >
      <span
        data-tone={tone === "amber" ? "amber" : undefined}
        className={`dot-field-halo empty-halo ${
          tone === "amber" ? "bg-warning/[0.12] text-warning" : "bg-fill-2 text-label-2"
        }`}
      >
        {icon}
      </span>
      <h2 className="mt-4 text-title3 font-semibold text-label">{title}</h2>
      {blurb && <p className="mt-1.5 max-w-sm text-subhead text-label-2">{blurb}</p>}
      {action && <div className="mt-6">{action}</div>}
    </div>
  );
}
