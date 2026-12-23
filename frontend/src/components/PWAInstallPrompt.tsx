import { Suspense, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import {
  dismissPWAInstallBanner,
  evaluatePWAInstallBanner,
  usePWAInstall,
} from "../utils/pwaInstall";
import { ChunkErrorBoundary, retryableLazy as lazy } from "./ChunkErrorBoundary";
import { PhoneIcon, XIcon } from "./Icons";

export { usePWAInstall };

const PWAInstallModal = lazy(() =>
  import("./PWAInstallModal").then((m) => ({ default: m.PWAInstallModal })),
);

/**
 * A quiet install nudge for the chat's home screen. First-time visitors get a
 * clean screen; it appears from the second visit, and a dismissal is final.
 */
export function PWAInstallBanner() {
  const { t } = useTranslation();
  const { isStandalone } = usePWAInstall();
  const [visible, setVisible] = useState(false);
  const [showModal, setShowModal] = useState(false);
  const [hasOpenedModal, setHasOpenedModal] = useState(false);

  useEffect(() => {
    setVisible(evaluatePWAInstallBanner());
  }, []);

  const dismiss = () => {
    dismissPWAInstallBanner();
    setVisible(false);
  };

  const openModal = () => {
    setHasOpenedModal(true);
    setShowModal(true);
  };

  return (
    <>
      {!isStandalone && visible && (
        <div className="flex items-center gap-3 rounded-card bg-surface py-3 pl-4 pr-2 animate-fade-up lg:hidden">
          <span className="icon-tile tile-orange">
            <PhoneIcon className="h-[18px] w-[18px] [stroke-width:2]" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block text-subhead font-semibold text-label">
              {t("pwa.bannerTitle")}
            </span>
            <span className="block text-footnote text-label-2">
              {t("pwa.bannerSub")}
            </span>
          </span>
          <button
            type="button"
            onClick={openModal}
            className="btn btn-sm btn-tinted"
          >
            {t("pwa.bannerHow")}
          </button>
          <button
            type="button"
            onClick={dismiss}
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-label-3 transition-colors hover:bg-fill active:bg-fill-2"
            aria-label={t("pwa.bannerDismiss")}
          >
            <XIcon className="h-[18px] w-[18px]" />
          </button>
        </div>
      )}

      {hasOpenedModal && (
        <ChunkErrorBoundary
          variant="silent"
          active={showModal}
          resetKey={showModal ? "open" : "closed"}
          onRetry={PWAInstallModal.reset}
        >
          <Suspense fallback={null}>
            <PWAInstallModal isOpen={showModal} onClose={() => setShowModal(false)} />
          </Suspense>
        </ChunkErrorBoundary>
      )}
    </>
  );
}
