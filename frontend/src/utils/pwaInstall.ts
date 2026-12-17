import { useEffect, useState } from "react";

// Event interface for Chromium beforeinstallprompt
export interface BeforeInstallPromptEvent extends Event {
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

export function isStandaloneMode(): boolean {
  if (typeof window === "undefined") return false;
  return Boolean(
    window.matchMedia?.("(display-mode: standalone)").matches ||
      (window.navigator as unknown as { standalone?: boolean }).standalone === true,
  );
}

export function usePWAInstall() {
  const [deferredPrompt, setDeferredPrompt] = useState<BeforeInstallPromptEvent | null>(
    capturedPrompt,
  );
  const [isStandalone, setIsStandalone] = useState(false);
  const [isIOS, setIsIOS] = useState(false);

  useEffect(() => {
    setIsStandalone(isStandaloneMode());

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
