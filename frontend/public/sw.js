/**
 * MorpiceHub PWA Service Worker
 * Provides offline shell caching, instant load, and PWA installability on iOS and Android.
 */

// Stamped at build time by the Vite build plugin in vite.config.ts with a
// deterministic hash of the emitted dist/ assets. `activate` deletes every
// cache that is not this one, so every asset-changing deploy produces a new
// sw.js byte hash and automatically evicts stale offline shells and bundles.
const CACHE_NAME = "morpicehub-pwa-__BUILD_HASH__";
const SCOPE_PATH = new URL(self.registration.scope).pathname.replace(/\/$/, "");
const INDEX_URL = `${SCOPE_PATH}/index.html`;
const ROOT_URL = `${SCOPE_PATH}/`;
const RELOAD_ASSETS = [
  INDEX_URL,
  `${SCOPE_PATH}/manifest.webmanifest`,
];
const RELOAD_ASSET_SET = new Set(RELOAD_ASSETS);
const STATIC_ASSETS = [
  ...RELOAD_ASSETS,
  `${SCOPE_PATH}/icons/icon-192.png`,
  `${SCOPE_PATH}/icons/apple-touch-icon.png`,
  `${SCOPE_PATH}/favicon-32x32.png`,
  `${SCOPE_PATH}/favicon.ico`,
];

// Install: precache core app shell AND bundled Vite assets.
self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(async (cache) => {
      // 1. Precache static assets one at a time for resiliency.
      // Only force reload for HTML and manifest deploy pointers; icons reuse HTTP cache.
      // Fetch index.html once and populate both /index.html and / from cloned responses.
      let indexResponse = null;
      await Promise.all(
        STATIC_ASSETS.map(async (asset) => {
          try {
            if (asset === INDEX_URL) {
              const res = await fetch(new Request(asset, { cache: "reload" }));
              if (!res.ok) {
                throw new Error(`HTTP ${res.status}`);
              }
              indexResponse = res;
              await Promise.all([
                cache.put(INDEX_URL, res.clone()),
                cache.put(ROOT_URL, res.clone()),
              ]);
            } else if (RELOAD_ASSET_SET.has(asset)) {
              await cache.add(new Request(asset, { cache: "reload" }));
            } else {
              await cache.add(asset);
            }
          } catch (err) {
            console.warn("[SW] Could not precache", asset, err);
          }
        })
      );

      // 2. Discover and precache entry JS/CSS bundles referenced in index.html
      // This guarantees the app shell scripts/styles are cached before first offline use
      // while reusing the immutable HTTP cache populated during page boot.
      const cachedBundleUrls = new Set();
      try {
        if (indexResponse && indexResponse.ok) {
          const htmlText = await indexResponse.clone().text();
          const bundleUrls = new Set();
          const regex = /(?:src|href)=["']([^"']+\/assets\/[^"']+)["']/g;
          let match;
          while ((match = regex.exec(htmlText)) !== null) {
            bundleUrls.add(match[1]);
          }
          await Promise.all(
            Array.from(bundleUrls).map(async (bundleUrl) => {
              cachedBundleUrls.add(bundleUrl);
              try {
                await cache.add(bundleUrl);
              } catch (err) {
                console.warn("[SW] Could not precache discovered bundle", bundleUrl, err);
              }
            })
          );
        }
      } catch (err) {
        console.warn("[SW] Could not parse index.html for bundle precaching", err);
      }

      // 3. Precache all remaining lazy route, shared, widget, and guide chunks
      // listed in the build-generated precache-manifest.json so every tab and guide
      // works offline without having been visited online first.
      try {
        if (typeof fetch === "function") {
          const manifestRes = await fetch(`${SCOPE_PATH}/precache-manifest.json`, {
            cache: "reload",
          });
          if (manifestRes && manifestRes.ok) {
            const manifest = await manifestRes.json();
            const entries = Array.isArray(manifest)
              ? manifest
              : manifest && Array.isArray(manifest.assets)
                ? manifest.assets
                : [];
            const toCache = entries
              .filter((entry) => typeof entry === "string" && entry.length > 0)
              .map((entry) =>
                entry.startsWith("/") ? entry : `${SCOPE_PATH}/${entry.replace(/^\.?\//, "")}`
              )
              .filter((url) => !cachedBundleUrls.has(url));

            await Promise.all(
              toCache.map(async (assetUrl) => {
                try {
                  await cache.add(assetUrl);
                } catch (err) {
                  console.warn("[SW] Could not precache manifest asset", assetUrl, err);
                }
              })
            );
          }
        }
      } catch (err) {
        console.warn("[SW] Could not load precache-manifest.json", err);
      }
    })
  );
  self.skipWaiting();
});

// Activate: clean up outdated caches and enable navigation preload
self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))
      );
      if (
        self.registration &&
        self.registration.navigationPreload &&
        typeof self.registration.navigationPreload.enable === "function"
      ) {
        try {
          await self.registration.navigationPreload.enable();
        } catch (err) {
          console.warn("[SW] Could not enable navigation preload", err);
        }
      }
      await self.clients.claim();
    })()
  );
});

// Fetch routing
self.addEventListener("fetch", (event) => {
  const { request } = event;
  const url = new URL(request.url);

  // Skip non-GET requests, non-HTTP protocols, or cross-origin requests
  // (e.g. TMDB posters, Plex avatars, external fonts) so the native browser HTTP cache handles them directly.
  if (
    request.method !== "GET" ||
    !url.protocol.startsWith("http") ||
    url.origin !== self.location.origin
  ) {
    return;
  }

  // 1. API calls & SSE streams: Bypass SW so native browser fetch handles them directly
  if (
    url.pathname.includes("/api/") ||
    url.pathname.endsWith("/api") ||
    url.pathname === `${SCOPE_PATH}/api`
  ) {
    return;
  }

  // 2. Navigation requests (SPA page loads): Preload / network-first with /index.html fallback
  if (request.mode === "navigate") {
    event.respondWith(
      (async () => {
        try {
          const preloadResponse = event.preloadResponse ? await event.preloadResponse : null;
          const response = preloadResponse || (await fetch(request));
          if (response && response.ok) {
            const contentType = response.headers.get("content-type") || "";
            // Only cache valid HTML pages under navigation requests
            if (contentType.includes("text/html")) {
              const clone = response.clone();
              caches
                .open(CACHE_NAME)
                .then((cache) => cache.put(request, clone))
                .catch(() => {});
            }
          }
          return response;
        } catch {
          const cached = await caches.match(request, { ignoreSearch: true });
          if (cached) return cached;
          const fallback =
            (await caches.match(`${SCOPE_PATH}/index.html`, { ignoreSearch: true })) ||
            (await caches.match(`${SCOPE_PATH}/`, { ignoreSearch: true })) ||
            (await caches.match("/index.html", { ignoreSearch: true })) ||
            (await caches.match("/", { ignoreSearch: true }));
          if (fallback) return fallback;
          return new Response(
            "Το MorpiceHub δεν είναι διαθέσιμο εκτός σύνδεσης αυτή τη στιγμή.\nMorpiceHub is currently offline.",
            {
              status: 503,
              headers: { "Content-Type": "text/plain; charset=utf-8" },
            },
          );
        }
      })()
    );
    return;
  }

  // 3. Static assets (same-origin Vite /assets/ bundle, icons, fonts, images): Cache-first with network fallback
  const isStaticAsset =
    url.pathname.includes("/assets/") ||
    url.pathname.includes("/icons/") ||
    /\.(?:js|css|png|jpg|jpeg|svg|webp|woff2?|ico)$/i.test(url.pathname);

  const isExcludedFromCacheFirst =
    url.pathname.endsWith("/sw.js") ||
    url.pathname.includes("manifest.");

  if (isStaticAsset && !isExcludedFromCacheFirst) {
    event.respondWith(
      caches.match(request, { ignoreSearch: true }).then((cached) => {
        if (cached) return cached;
        return fetch(request)
          .then((networkResponse) => {
            const contentType = networkResponse.headers.get("content-type") || "";
            // Never cache HTML responses as static JS/CSS/image assets
            if (networkResponse.ok && !contentType.includes("text/html")) {
              const clone = networkResponse.clone();
              caches.open(CACHE_NAME).then((cache) => cache.put(request, clone));
            }
            return networkResponse;
          })
          .catch(() => {
            return new Response(null, { status: 503, statusText: "Offline" });
          });
      })
    );
    return;
  }

  // 4. Default: Stale-while-revalidate with offline resilience (manifests, etc.)
  event.respondWith(
    caches.match(request, { ignoreSearch: true }).then((cached) => {
      const fetchPromise = fetch(request)
        .then((networkResponse) => {
          if (networkResponse.ok) {
            const contentType = networkResponse.headers.get("content-type") || "";
            // Guard against caching HTML responses for non-HTML/manifest requests
            if (
              !contentType.includes("text/html") ||
              url.pathname.endsWith(".html") ||
              url.pathname.endsWith("/")
            ) {
              const clone = networkResponse.clone();
              caches.open(CACHE_NAME).then((cache) => cache.put(request, clone));
            }
          }
          return networkResponse;
        })
        .catch(() => {
          return cached || new Response(null, { status: 503, statusText: "Offline" });
        });
      return cached || fetchPromise;
    })
  );
});

// ---------------------------------------------------------------------------
// Push notifications
// ---------------------------------------------------------------------------
// The hub sends {title, body, url, tag}, encrypted to this device. `url` is an
// in-app path ("/requests"). iOS requires every push to show a notification.

function urlBase64ToUint8Array(base64url) {
  const padded =
    base64url.replace(/-/g, "+").replace(/_/g, "/") +
    "=".repeat((4 - (base64url.length % 4)) % 4);
  const raw = atob(padded);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

self.addEventListener("push", (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { body: event.data ? event.data.text() : "" };
  }
  const path = typeof data.url === "string" && data.url.startsWith("/") ? data.url : "/";
  const tag = typeof data.tag === "string" && data.tag ? data.tag : undefined;

  // iOS Safari requires every push event to display a visible notification;
  // failing to call showNotification() causes iOS to revoke push permission.
  event.waitUntil(
    (async () => {
      const options = {
        body: data.body || "",
        icon: `${SCOPE_PATH}/icons/icon-192.png`,
        badge: `${SCOPE_PATH}/icons/icon-192.png`,
        data: { path },
      };
      if (tag) {
        options.tag = tag;
        // Re-alert on Android when a newer notification shares a tag (e.g. test, subs, escalations).
        options.renotify = true;
      }
      await self.registration.showNotification(data.title || "MorpiceHub", options);
      // The red number on the Home Screen icon: how many are waiting. The
      // app clears it when opened.
      if (self.navigator.setAppBadge) {
        try {
          const shown = await self.registration.getNotifications();
          await self.navigator.setAppBadge(shown.length || 1);
        } catch {
          /* badges are optional */
        }
      }
    })()
  );
});

// Android Chrome / FCM and iOS Safari can rotate or expire a push subscription
// in the background. Re-subscribe immediately and push the new endpoint to the hub.
self.addEventListener("pushsubscriptionchange", (event) => {
  event.waitUntil(
    (async () => {
      try {
        let applicationServerKey =
          event.oldSubscription && event.oldSubscription.options
            ? event.oldSubscription.options.applicationServerKey
            : null;
        if (!applicationServerKey) {
          const keyRes = await fetch(`${SCOPE_PATH}/api/push/key`, {
            credentials: "include",
            cache: "no-store",
          });
          if (!keyRes.ok) return;
          const { public_key } = await keyRes.json();
          if (!public_key) return;
          applicationServerKey = urlBase64ToUint8Array(public_key);
        }
        const subscription =
          event.newSubscription ||
          (await self.registration.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey,
          }));
        const json = subscription.toJSON();
        if (!json.endpoint || !json.keys || !json.keys.p256dh || !json.keys.auth) return;
        await fetch(`${SCOPE_PATH}/api/push/subscribe`, {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            endpoint: json.endpoint,
            keys: { p256dh: json.keys.p256dh, auth: json.keys.auth },
          }),
        });
      } catch (err) {
        console.warn("[SW] pushsubscriptionchange resubscribe failed:", err);
      }
    })()
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const path = (event.notification.data && event.notification.data.path) || "/";

  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      const open = windows.find((client) => client.url.startsWith(self.registration.scope));
      if (open) {
        try {
          // Route inside the running app instead of reloading it.
          await open.focus();
          open.postMessage({ type: "open-path", path });
          return;
        } catch {
          /* fall through to openWindow if focusing a suspended iOS/Android window fails */
        }
      }
      await self.clients.openWindow(`${SCOPE_PATH}${path}`);
    })()
  );
});
