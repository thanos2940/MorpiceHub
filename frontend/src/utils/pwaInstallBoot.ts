/**
 * Minimal boot-time listener for Chromium's `beforeinstallprompt` event.
 *
 * `beforeinstallprompt` fires once, early, and only the captured event can
 * trigger the native installer. Keeping this listener in a tiny standalone
 * module lets `main.tsx` capture the event during startup without pulling
 * `usePWAInstall`, React hooks, or banner storage helpers into the entry chunk.
 */

export interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed"; platform: string }>;
}

let capturedPrompt: BeforeInstallPromptEvent | null = null;
const promptSubscribers = new Set<(event: BeforeInstallPromptEvent | null) => void>();

function notifySubscribers(event: BeforeInstallPromptEvent | null): void {
  promptSubscribers.forEach((notify) => notify(event));
}

if (typeof window !== "undefined") {
  window.addEventListener("beforeinstallprompt", (event) => {
    event.preventDefault();
    capturedPrompt = event as BeforeInstallPromptEvent;
    notifySubscribers(capturedPrompt);
  });
  window.addEventListener("appinstalled", () => {
    capturedPrompt = null;
    notifySubscribers(null);
  });
}

export function getCapturedPrompt(): BeforeInstallPromptEvent | null {
  return capturedPrompt;
}

export function clearCapturedPrompt(): void {
  capturedPrompt = null;
  notifySubscribers(null);
}

export function subscribeCapturedPrompt(
  listener: (event: BeforeInstallPromptEvent | null) => void,
): () => void {
  promptSubscribers.add(listener);
  return () => {
    promptSubscribers.delete(listener);
  };
}
