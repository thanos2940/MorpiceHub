import { useEffect, useState } from "react";

import { isIOS as detectIOS, isStandalone } from "./platform";
import {
  clearCapturedPrompt,
  getCapturedPrompt,
  subscribeCapturedPrompt,
  type BeforeInstallPromptEvent,
} from "./pwaInstallBoot";

export type { BeforeInstallPromptEvent } from "./pwaInstallBoot";

export function isStandaloneMode(): boolean {
  return isStandalone();
}

export function usePWAInstall() {
  const [deferredPrompt, setDeferredPrompt] = useState<BeforeInstallPromptEvent | null>(
    getCapturedPrompt,
  );
  const [isStandalone, setIsStandalone] = useState(false);
  const [isIOS, setIsIOS] = useState(false);

  useEffect(() => {
    setIsStandalone(isStandaloneMode());

    setIsIOS(detectIOS());

    setDeferredPrompt(getCapturedPrompt());
    return subscribeCapturedPrompt(setDeferredPrompt);
  }, []);

  const installPWA = async (): Promise<boolean> => {
    if (deferredPrompt) {
      try {
        await deferredPrompt.prompt();
        const choice = await deferredPrompt.userChoice;
        clearCapturedPrompt();
        return choice.outcome === "accepted";
      } catch (err) {
        console.warn("[PWA] Install prompt failed", err);
        clearCapturedPrompt();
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

let visitEvaluated = false;
let shouldShowBanner = false;

/**
 * Record this session visit once per page load and return whether the quiet
 * install nudge should appear (second visit or later, not dismissed, not
 * already running as a standalone PWA).
 */
export function evaluatePWAInstallBanner(): boolean {
  if (isStandaloneMode() || readStore(DISMISS_KEY) === "true") {
    visitEvaluated = true;
    shouldShowBanner = false;
    return false;
  }
  if (!visitEvaluated) {
    visitEvaluated = true;
    const visits = Number(readStore(VISITS_KEY) ?? "0") + 1;
    writeStore(VISITS_KEY, String(visits));
    shouldShowBanner = visits >= 2;
  }
  return shouldShowBanner;
}

export function dismissPWAInstallBanner(): void {
  writeStore(DISMISS_KEY, "true");
  visitEvaluated = true;
  shouldShowBanner = false;
}
