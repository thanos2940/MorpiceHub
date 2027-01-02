import React from "react";
import ReactDOM from "react-dom/client";
import { BrowserRouter } from "react-router-dom";

import App from "./App";
import { AuthProvider } from "./auth";
import { attemptChunkRecoveryReload } from "./utils/chunkRecovery";
import ErrorBoundary from "./components/ErrorBoundary";
import { LiveAnnouncerProvider } from "./components/LiveAnnouncer";
import { ToastProvider } from "./components/ToastProvider";
import { isIOS } from "./utils/platform";
import "./i18n";
import "./index.css";
import "./utils/pwaInstall";

/**
 * Follow the reader's text-size preference, as native apps do.
 *
 * On iPhone and iPad, `font: -apple-system-body` resolves to the Dynamic Type
 * body size chosen in Settings (17px at the default). Everywhere else the
 * browser's own default font size stands in for it. The ratio lands in --dt,
 * which every text style in tailwind.config.js multiplies by. It is capped:
 * past ~1.45x the layouts stop fitting a phone, and the largest accessibility
 * sizes are better served by the OS zoom.
 *
 * Re-read on return to the app, since the setting is changed in Settings.
 * macOS Safari is excluded on purpose: its "system body" is 13px, which would
 * read as a request for smaller text.
 */
let lastTextScale = "1.000";

function applyTextSize() {
  const root = document.documentElement;
  let scale = 1;
  try {
    if (isIOS() && CSS.supports("font", "-apple-system-body")) {
      const probe = document.createElement("span");
      probe.style.cssText = "font: -apple-system-body; position: absolute; visibility: hidden;";
      root.appendChild(probe);
      const size = parseFloat(getComputedStyle(probe).fontSize);
      probe.remove();
      if (size) scale = size / 17;
    } else {
      const size = parseFloat(getComputedStyle(root).fontSize);
      if (size) scale = size / 16;
    }
  } catch {
    /* keep the default scale */
  }
  const next = Math.min(1.45, Math.max(0.95, scale)).toFixed(3);
  if (next !== lastTextScale) {
    lastTextScale = next;
    root.style.setProperty("--dt", next);
  }
}
/** Opening the app counts as having seen what the icon badge was counting. */
function clearBadge() {
  const nav = navigator as Navigator & { clearAppBadge?: () => Promise<void> };
  nav.clearAppBadge?.().catch(() => undefined);
}

let pendingTextSizeRaf = 0;

applyTextSize();
clearBadge();
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") {
    clearBadge();
    if (!pendingTextSizeRaf) {
      if (typeof requestAnimationFrame === "function") {
        pendingTextSizeRaf = requestAnimationFrame(() => {
          pendingTextSizeRaf = 0;
          if (document.visibilityState === "visible") {
            applyTextSize();
          }
        });
      } else {
        applyTextSize();
      }
    }
  }
});

const basename = import.meta.env.BASE_URL ? import.meta.env.BASE_URL.replace(/\/$/, "") : "";

// If the browser loaded the subpath without a trailing slash (e.g. /hub),
// normalize the browser URL immediately to /hub/ so the document matches
// the PWA scope, manifest start_url, and relative asset resolution.
if (basename && window.location.pathname === basename) {
  window.history.replaceState(
    null,
    "",
    `${basename}/${window.location.search}${window.location.hash}`,
  );
}

// Auto-recover once when a stale cached shell fails to preload a retired Vite chunk.
window.addEventListener("vite:preloadError", (event) => {
  event.preventDefault();
  attemptChunkRecoveryReload(false);
});

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <BrowserRouter
      basename={basename}
      future={{ v7_startTransition: true, v7_relativeSplatPath: true }}
    >
      <ErrorBoundary>
        <LiveAnnouncerProvider>
          <AuthProvider>
            <ToastProvider>
              <App />
            </ToastProvider>
          </AuthProvider>
        </LiveAnnouncerProvider>
      </ErrorBoundary>
    </BrowserRouter>
  </React.StrictMode>,
);

const SW_UPDATE_COOLDOWN_MS = 15 * 60 * 1000;

// Register PWA service worker for offline shell and installability in production only;
// in Vite dev, clear any leftover localhost registration so cached SW never hijacks HMR/API.
if ("serviceWorker" in navigator) {
  if (import.meta.env.PROD) {
    const registerServiceWorker = () => {
      const base = import.meta.env.BASE_URL || "/";
      const swUrl = `${base.replace(/\/$/, "")}/sw.js`;
      const swScope = base.endsWith("/") ? base : `${base}/`;
      navigator.serviceWorker
        .register(swUrl, { scope: swScope })
        .then((reg) => {
          let swUpdateInFlight = false;
          let lastSwUpdateCheck = 0;
          const checkForUpdate = () => {
            const now = Date.now();
            if (swUpdateInFlight || now - lastSwUpdateCheck < SW_UPDATE_COOLDOWN_MS) return;
            swUpdateInFlight = true;
            lastSwUpdateCheck = now;
            try {
              Promise.resolve(reg.update())
                .catch(() => {})
                .finally(() => {
                  swUpdateInFlight = false;
                });
            } catch {
              swUpdateInFlight = false;
            }
          };
          // Check for updates on window focus and on visibility resume (crucial for iOS/Android)
          window.addEventListener("focus", checkForUpdate);
          document.addEventListener("visibilitychange", () => {
            if (document.visibilityState === "visible") {
              checkForUpdate();
            }
          });
        })
        .catch((err) => {
          console.debug("ServiceWorker registration error:", err);
        });
    };

    const scheduleServiceWorker = () => {
      if (typeof window.requestIdleCallback === "function") {
        window.requestIdleCallback(registerServiceWorker, { timeout: 1500 });
      } else {
        window.setTimeout(registerServiceWorker, 1500);
      }
    };

    if (document.readyState === "complete") {
      scheduleServiceWorker();
    } else {
      window.addEventListener("load", scheduleServiceWorker, { once: true });
    }
  } else {
    navigator.serviceWorker.getRegistrations().then((regs) => {
      for (const reg of regs) {
        reg.unregister().catch(() => {});
      }
    });
  }
}

