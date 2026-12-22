import { EmptyState } from "../../components/EmptyState";
import { InfoIcon } from "../../components/Icons";

export interface AdminMaintenanceStateProps {
  title: string;
  blurb: string;
  className?: string;
}

export function AdminMaintenanceState({
  title,
  blurb,
  className,
}: AdminMaintenanceStateProps) {
  return (
    <EmptyState
      framed
      tone="amber"
      icon={<InfoIcon className="h-7 w-7" />}
      title={title}
      blurb={blurb}
      className={className}
    />
  );
}
