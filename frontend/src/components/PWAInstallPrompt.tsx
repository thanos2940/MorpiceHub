import { useEffect, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";

import { PhoneIcon, PlusIcon, ShareIcon, XIcon } from "./Icons";
import { Sheet } from "./Sheet";

// Event interface for Chromium beforeinstallprompt
interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed"; platform: string }>;
}

/**
 * `beforeinstallprompt` fires once, early, and only the captured event can
 * trigger the native installer. Holding it module-side (rather than in each
 * hook instance) means a modal mounted *after* the event still sees it —
 * otherwise Android users fall through to the "use the ⋮ menu" instructions
 * even though a one-tap install was available.
 */
let capturedPrompt: BeforeInstallPromptEvent | null = null;
const promptSubscribers = new Set<(event: BeforeInstallPromptEvent | null) => void>();

if (typeof window !== "undefined") {
  window.addEventListener("beforeinstallprompt", (event) => {
    event.preventDefault();
    capturedPrompt = event as BeforeInstallPromptEvent;
    promptSubscribers.forEach((notify) => notify(capturedPrompt));
  });
  window.addEventListener("appinstalled", () => {
    capturedPrompt = null;
    promptSubscribers.forEach((notify) => notify(null));
  });
}

export function usePWAInstall() {
  const [deferredPrompt, setDeferredPrompt] = useState<BeforeInstallPromptEvent | null>(
    capturedPrompt,
  );
  const [isStandalone, setIsStandalone] = useState(false);
  const [isIOS, setIsIOS] = useState(false);

  useEffect(() => {
    // Check if already running as standalone PWA
    const checkStandalone =
      window.matchMedia("(display-mode: standalone)").matches ||
      (window.navigator as unknown as { standalone?: boolean }).standalone === true;
    setIsStandalone(Boolean(checkStandalone));

    // Detect iOS (including iPadOS where userAgent reports as Macintosh with multi-touch)
    const userAgent = window.navigator.userAgent.toLowerCase();
    const isIosDevice =
      (/iphone|ipad|ipod/.test(userAgent) ||
        (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)) &&
      !(window as unknown as { MSStream?: unknown }).MSStream;
    setIsIOS(isIosDevice);

    promptSubscribers.add(setDeferredPrompt);
    setDeferredPrompt(capturedPrompt);
    return () => {
      promptSubscribers.delete(setDeferredPrompt);
    };
  }, []);

  const installPWA = async (): Promise<boolean> => {
    if (deferredPrompt) {
      try {
        await deferredPrompt.prompt();
        const choice = await deferredPrompt.userChoice;
        capturedPrompt = null;
        promptSubscribers.forEach((notify) => notify(null));
        return choice.outcome === "accepted";
      } catch (err) {
        console.warn("[PWA] Install prompt failed", err);
        capturedPrompt = null;
        promptSubscribers.forEach((notify) => notify(null));
        return false;
      }
    }
    return false;
  };

  return {
    isStandalone,
    isIOS,
    canInstall: Boolean(deferredPrompt),
    installPWA,
  };
}

export function PWAInstallModal({
  isOpen,
  onClose,
}: {
  isOpen: boolean;
  onClose: () => void;
}) {
  const { i18n } = useTranslation();
  const { isIOS, canInstall, installPWA } = usePWAInstall();
  const isEl = i18n.language === "el";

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
      title={isEl ? "Εγκατάσταση MorpiceHub" : "Install MorpiceHub"}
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
            <span>{isEl ? "Εγκατάσταση τώρα" : "Install now"}</span>
          </button>
        ) : undefined
      }
    >
      <p className="px-1 text-subhead text-label-2">
        {isIOS
          ? isEl
            ? "Στο iPhone και το iPad γίνεται από το Safari, σε δύο βήματα:"
            : "On iPhone and iPad it's done from Safari, in two steps:"
          : isEl
            ? "Άνοιξέ το σαν κανονική εφαρμογή, σε πλήρη οθόνη και χωρίς τις μπάρες του browser."
            : "Open it like a regular app — full screen, without the browser bars."}
      </p>

      {isIOS ? (
        <ol className="group-list mt-4">
          {step(
            1,
            isEl ? (
              <>
                Πάτησε <strong>Κοινοποίηση</strong>{" "}
                <ShareIcon className="inline h-5 w-5 align-[-4px] text-accent-text" /> στη μπάρα του
                Safari.
              </>
            ) : (
              <>
                Tap <strong>Share</strong>{" "}
                <ShareIcon className="inline h-5 w-5 align-[-4px] text-accent-text" /> in Safari's
                toolbar.
              </>
            ),
          )}
          {step(
            2,
            isEl ? (
              <>
                Επίλεξε <strong>Προσθήκη στην οθόνη αφετηρίας</strong>{" "}
                <PlusIcon className="inline h-5 w-5 align-[-4px] text-accent-text" />.
              </>
            ) : (
              <>
                Choose <strong>Add to Home Screen</strong>{" "}
                <PlusIcon className="inline h-5 w-5 align-[-4px] text-accent-text" />.
              </>
            ),
          )}
        </ol>
      ) : (
        !canInstall && (
          <ol className="group-list mt-4">
            {step(
              1,
              isEl ? (
                <>
                  Άνοιξε το μενού <strong>⋮</strong> του Chrome (πάνω δεξιά).
                </>
              ) : (
                <>
                  Open Chrome's <strong>⋮</strong> menu (top right).
                </>
              ),
            )}
            {step(
              2,
              isEl ? (
                <>
                  Επίλεξε <strong>Εγκατάσταση εφαρμογής</strong>.
                </>
              ) : (
                <>
                  Choose <strong>Install app</strong>.
                </>
              ),
            )}
          </ol>
        )
      )}
    </Sheet>
  );
}

const DISMISS_KEY = "morpice_pwa_dismissed";
const VISITS_KEY = "morpice_visits";

function readStore(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStore(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* private mode or blocked storage — the nudge is optional */
  }
}

/**
 * A quiet install nudge for the chat's home screen. First-time visitors get a
 * clean screen; it appears from the second visit, and a dismissal is final.
 */
export function PWAInstallBanner() {
  const { i18n } = useTranslation();
  const { isStandalone } = usePWAInstall();
  const [visible, setVisible] = useState(false);
  const [showModal, setShowModal] = useState(false);

  useEffect(() => {
    const visits = Number(readStore(VISITS_KEY) ?? "0") + 1;
    writeStore(VISITS_KEY, String(visits));
    setVisible(visits >= 2 && readStore(DISMISS_KEY) !== "true");
  }, []);

  const dismiss = () => {
    writeStore(DISMISS_KEY, "true");
    setVisible(false);
  };

  const isEl = i18n.language === "el";

  return (
    <>
      {!isStandalone && visible && (
        <div className="flex items-center gap-3 rounded-card bg-surface py-3 pl-4 pr-2 animate-fade-up lg:hidden">
          <span className="icon-tile tile-orange">
            <PhoneIcon className="h-[18px] w-[18px] [stroke-width:2]" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block text-subhead font-semibold text-label">
              {isEl ? "Βάλ' το στην αρχική οθόνη" : "Add it to your Home Screen"}
            </span>
            <span className="block text-footnote text-label-2">
              {isEl ? "Ανοίγει σαν εφαρμογή" : "Opens like an app"}
            </span>
          </span>
          <button
            type="button"
            onClick={() => setShowModal(true)}
            className="btn btn-sm btn-tinted"
          >
            {isEl ? "Πώς;" : "How"}
          </button>
          <button
            type="button"
            onClick={dismiss}
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-label-3 active:opacity-50"
            aria-label={isEl ? "Απόρριψη" : "Dismiss"}
          >
            <XIcon className="h-[18px] w-[18px]" />
          </button>
        </div>
      )}

      <PWAInstallModal isOpen={showModal} onClose={() => setShowModal(false)} />
    </>
  );
}
