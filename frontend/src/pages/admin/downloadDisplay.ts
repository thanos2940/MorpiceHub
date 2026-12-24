import type { TFunction } from "i18next";

import type { DownloadItem } from "../../api";
import {
  getActiveDownloadSpeed,
  humanEtaLabel,
  resolveDownloadPresentation,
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
  const activeSpeed = offline ? null : getActiveDownloadSpeed(item.download_speed_human);
  const eta = offline ? null : humanEtaLabel(item.eta_human, lang);
  const rawPct = Number(item.progress || 0);
  const clampedPct = Number.isFinite(rawPct) ? Math.max(0, Math.min(100, rawPct)) : 0;
  const presentation = resolveDownloadPresentation(
    {
      progress: item.progress,
      speed: item.download_speed_human,
      state: item.state,
      stuck: item.stuck,
    },
    t,
    {
      preserveExplicitIdleState: true,
      stuckBadgeLabel: t("status.stuck.badge"),
      activeBadgeLabel: `${Math.round(clampedPct)}%`,
      importingSublineFallback: localizeDownloadState(item.state, t),
    },
  );
  const { pct, stateLabel, isImporting, isIdle, badgeClass, badgeLabel, sublineFallback } =
    presentation;
  const metadataLine =
    [activeSpeed, eta, item.size_human].filter(Boolean).join(" · ") || sublineFallback;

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
