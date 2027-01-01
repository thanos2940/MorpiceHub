import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { findNextFocusableSibling, useTransitionFocus } from "../hooks/useTransitionFocus";
import {
  dismissPWAInstallBanner,
  evaluatePWAInstallBanner,
  usePWAInstall,
} from "../utils/pwaInstall";
import { LazySheetSlot, retryableLazy as lazy } from "./ChunkErrorBoundary";
import { PhoneIcon, XIcon } from "./Icons";

export { usePWAInstall };

const PWAInstallModal = lazy(() =>
  import("./PWAInstallModal").then((m) => ({ default: m.PWAInstallModal })),
);

/**
 * A quiet install nudge for the chat's home screen. First-time visitors get a
 * clean screen; it appears from the second visit, and a dismissal is final.
 */
export function PWAInstallBanner({ active = true }: { active?: boolean } = {}) {
  const { t } = useTranslation();
  const { isStandalone } = usePWAInstall();
  const [visible, setVisible] = useState(false);
  const [showModal, setShowModal] = useState(false);
  const [hasOpenedModal, setHasOpenedModal] = useState(false);
  const cardRef = useRef<HTMLDivElement>(null);
  const { captureTrigger, scheduleFocus } = useTransitionFocus();

  useEffect(() => {
    setVisible(evaluatePWAInstallBanner());
  }, []);

  useEffect(() => {
    if (!active) {
      setShowModal(false);
    }
  }, [active]);

  const modalOpen = active && showModal;

  const dismiss = () => {
    captureTrigger();
    const nextSibling = findNextFocusableSibling(cardRef.current);
    dismissPWAInstallBanner();
    setVisible(false);
    scheduleFocus(nextSibling);
  };

  const openModal = () => {
    setHasOpenedModal(true);
    setShowModal(true);
  };

  return (
    <>
      {!isStandalone && visible && (
        <div
          ref={cardRef}
          className="flex flex-col gap-3 rounded-card bg-surface px-4 py-3 animate-fade-up lg:hidden"
        >
          <div className="flex items-start justify-between gap-1">
            <div className="flex min-w-0 flex-1 items-start gap-3">
              <span className="icon-tile tile-orange mt-0.5">
                <PhoneIcon className="h-[18px] w-[18px] [stroke-width:2]" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block break-words text-subhead font-semibold text-label">
                  {t("pwa.bannerTitle")}
                </span>
                <span className="block break-words text-footnote text-label-2">
                  {t("pwa.bannerSub")}
                </span>
              </span>
            </div>
            <button
              type="button"
              onClick={dismiss}
              className="-mr-2 -mt-1.5 flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-label-3 transition-colors hover:bg-fill active:bg-fill-2"
              aria-label={t("pwa.bannerDismiss")}
            >
              <XIcon className="h-[18px] w-[18px]" />
            </button>
          </div>
          <button
            type="button"
            onClick={openModal}
            className="btn btn-sm btn-tinted w-full"
          >
            {t("pwa.bannerHow")}
          </button>
        </div>
      )}

      {hasOpenedModal && (
        <LazySheetSlot
          chunk={PWAInstallModal}
          open={modalOpen}
          onClose={() => setShowModal(false)}
        >
          <PWAInstallModal isOpen={modalOpen} onClose={() => setShowModal(false)} />
        </LazySheetSlot>
      )}
    </>
  );
}
