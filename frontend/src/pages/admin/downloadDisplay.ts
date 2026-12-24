import type { TFunction } from "i18next";

import type { DownloadItem } from "../../api";
import {
  getActiveDownloadSpeed,
  humanEtaLabel,
  isIdleDownloadState,
} from "../../utils/media";
import { localizeDownloadState } from "../../utils/statusMappers";

export function getAdminDownloadDisplay(
  item: Pick<
    DownloadItem,
    "progress" | "download_speed_human" | "eta_human" | "size_human" | "state" | "stuck"
  >,
  lang: "el" | "en",
  t: TFunction,
  options?: { offline?: boolean },
) {
  const offline = Boolean(options?.offline);
  const pct = Math.max(0, Math.min(100, Number(item.progress || 0)));
  const activeSpeed = offline ? null : getActiveDownloadSpeed(item.download_speed_human);
  const eta = offline ? null : humanEtaLabel(item.eta_human, lang);
  const stateLabel = localizeDownloadState(item.state, t);
  const isImporting =
    !item.stuck &&
    ["importing", "importpending"].includes(String(item.state || "").trim().toLowerCase());
  const isIdle =
    !isImporting &&
    isIdleDownloadState({
      progress: item.progress,
      speed: item.download_speed_human,
      stuck: item.stuck,
    });
  const metadataLine =
    [activeSpeed, eta, item.size_human].filter(Boolean).join(" · ") || stateLabel;
  const badgeClass = item.stuck
    ? "tag-amber"
    : isImporting
      ? "tag-blue"
      : isIdle
        ? "tag-gray"
        : "tag-orange";
  const badgeLabel = item.stuck
    ? t("status.stuck.badge")
    : isImporting || isIdle
      ? stateLabel
      : `${Math.round(pct)}%`;

  return {
    pct,
    activeSpeed,
    eta,
    stateLabel,
    isImporting,
    isIdle,
    metadataLine,
    badgeClass,
    badgeLabel,
  };
}
