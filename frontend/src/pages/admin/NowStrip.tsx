import { memo, type ComponentType } from "react";
import { useTranslation } from "react-i18next";

import {
  AlertIcon,
  ChatIcon,
  CheckIcon,
  DownloadIcon,
  PlayIcon,
} from "../../components/Icons";
import type { Tab } from "./types";

export type NowTab = Extract<Tab, "escalations" | "approvals" | "streams" | "downloads">;

export interface NowStripProps {
  /** `undefined` until the first summary arrives. */
  escalations?: number;
  approvals?: number;
  streams?: number;
  stuckDownloads?: number;
  approvalsUnavailable?: boolean;
  streamsUnavailable?: boolean;
  downloadsUnavailable?: boolean;
  activeTab: Tab;
  onSelect: (tab: NowTab) => void;
}

type Tone = "warning" | "danger" | "info";

const TONE_CLASS: Record<Tone, { tile: string; icon: string; count: string }> = {
  warning: {
    tile: "border-warning/30 bg-warning/[0.1]",
    icon: "bg-warning/[0.15] text-warning",
    count: "text-warning",
  },
  danger: {
    tile: "border-danger/30 bg-danger/[0.1]",
    icon: "bg-danger/[0.15] text-danger-text",
    count: "text-danger-text",
  },
  info: {
    tile: "border-info/25 bg-info/[0.08]",
    icon: "bg-info/[0.15] text-info",
    count: "text-info",
  },
};
const CALM_CLASS = {
  tile: "border-sep bg-surface-2",
  icon: "bg-fill-2 text-label-2",
  count: "text-label-2",
};

/**
 * "What needs me now" at the top of Admin: four live counts, each a one-tap
 * jump to its section. A wrapping grid rather than a scroller, so nothing is
 * hidden off-screen and Greek labels wrap instead of clipping on 360px phones.
 */
export const NowStrip = memo(function NowStrip({
  escalations,
  approvals,
  streams,
  stuckDownloads,
  approvalsUnavailable = false,
  streamsUnavailable = false,
  downloadsUnavailable = false,
  activeTab,
  onSelect,
}: NowStripProps) {
  const { t } = useTranslation();

  const items: {
    key: NowTab;
    label: string;
    count: number | undefined;
    unavailable: boolean;
    tone: Tone;
    Icon: ComponentType<{ className?: string }>;
  }[] = [
    {
      key: "escalations",
      label: t("admin.escalations"),
      count: escalations,
      unavailable: false,
      tone: "warning",
      Icon: ChatIcon,
    },
    {
      key: "approvals",
      label: t("admin.ops.approvalsTab"),
      count: approvals,
      unavailable: approvalsUnavailable,
      tone: "warning",
      Icon: CheckIcon,
    },
    {
      key: "streams",
      label: t("status.streams"),
      count: streams,
      unavailable: streamsUnavailable,
      tone: "info",
      Icon: PlayIcon,
    },
    {
      key: "downloads",
      label: `${t("admin.ops.downloadsTab")} · ${t("status.stuck.badge")}`,
      count: stuckDownloads,
      unavailable: downloadsUnavailable,
      tone: "danger",
      Icon: DownloadIcon,
    },
  ];

  const attention = (escalations ?? 0) + (approvals ?? 0) + (stuckDownloads ?? 0);

  return (
    <nav
      aria-label={t("admin.tabBadge", { count: attention })}
      data-admin-now-strip=""
      className="mx-auto w-full max-w-3xl px-5 pb-4 pt-1 sm:px-6 lg:px-8"
    >
      <ul className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        {items.map(({ key, label, count, unavailable, tone, Icon }) => {
          const known = !unavailable && count != null;
          const toneClass = known && count > 0 ? TONE_CLASS[tone] : CALM_CLASS;
          const current = activeTab === key;
          return (
            <li key={key} className="min-w-0">
              <button
                type="button"
                aria-current={current ? "page" : undefined}
                onClick={() => onSelect(key)}
                className={`flex h-full min-h-[52px] w-full items-center gap-2.5 rounded-[14px] border px-3 py-2 text-left transition-[transform,background-color,border-color] active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring ${
                  toneClass.tile
                } ${current ? "ring-1 ring-inset ring-accent/50" : ""}`}
              >
                <span
                  aria-hidden="true"
                  className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-[10px] ${
                    unavailable ? "bg-warning/[0.15] text-warning" : toneClass.icon
                  }`}
                >
                  {unavailable ? <AlertIcon className="h-4 w-4" /> : <Icon className="h-4 w-4" />}
                </span>
                <span className="min-w-0 flex-1">
                  <span
                    className={`block text-body font-bold leading-tight tabular-nums ${toneClass.count}`}
                  >
                    {known ? (
                      count
                    ) : (
                      <>
                        <span aria-hidden="true">–</span>
                        {unavailable && <span className="sr-only">{t("admin.unavailable")}</span>}
                      </>
                    )}
                  </span>{" "}
                  <span className="block break-words text-caption leading-snug text-label-2">
                    {label}
                  </span>
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </nav>
  );
});
