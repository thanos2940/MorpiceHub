import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";

import { usePWAInstall } from "../utils/pwaInstall";
import { PhoneIcon, PlusIcon, ShareIcon } from "./Icons";
import { Sheet } from "./Sheet";

export function PWAInstallModal({
  isOpen,
  onClose,
}: {
  isOpen: boolean;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const { isIOS, canInstall, installPWA } = usePWAInstall();

  const step = (n: number, body: ReactNode) => (
    <li className="row items-start py-3.5">
      <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-accent/[0.16] text-subhead font-bold text-accent-text">
        {n}
      </span>
      <span className="min-w-0 flex-1 text-body text-label">{body}</span>
    </li>
  );

  return (
    <Sheet
      open={isOpen}
      onClose={onClose}
      title={t("pwa.modalTitle")}
      footer={
        !isIOS && canInstall ? (
          <button
            type="button"
            onClick={async () => {
              const success = await installPWA();
              if (success) onClose();
            }}
            className="btn btn-lg btn-filled w-full"
          >
            <PhoneIcon className="h-5 w-5" />
            <span>{t("pwa.installNow")}</span>
          </button>
        ) : undefined
      }
    >
      <p className="px-1 text-subhead text-label-2">
        {isIOS ? t("pwa.iosSubtitle") : t("pwa.defaultSubtitle")}
      </p>

      {isIOS ? (
        <ol className="group-list mt-4">
          {step(
            1,
            <>
              {t("pwa.iosStep1Before")} <strong>{t("pwa.iosStep1Action")}</strong>{" "}
              <ShareIcon className="inline h-5 w-5 align-[-4px] text-accent-text" />{" "}
              {t("pwa.iosStep1After")}
            </>,
          )}
          {step(
            2,
            <>
              {t("pwa.iosStep2Before")} <strong>{t("pwa.iosStep2Action")}</strong>{" "}
              <PlusIcon className="inline h-5 w-5 align-[-4px] text-accent-text" />.
            </>,
          )}
        </ol>
      ) : (
        !canInstall && (
          <ol className="group-list mt-4">
            {step(
              1,
              <>
                {t("pwa.chromeStep1Before")} <strong>⋮</strong> {t("pwa.chromeStep1After")}
              </>,
            )}
            {step(
              2,
              <>
                {t("pwa.chromeStep2Before")} <strong>{t("pwa.chromeStep2Action")}</strong>.
              </>,
            )}
          </ol>
        )
      )}
    </Sheet>
  );
}
