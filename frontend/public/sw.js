/**
 * MorpiceHub PWA Service Worker
 * Provides offline shell caching, instant load, and PWA installability on iOS and Android.
 */

// Stamped at build time by the Vite build plugin in vite.config.ts with a
// deterministic hash of the emitted dist/ assets. `activate` deletes outdated
// shell caches while preserving IMMUTABLE_ASSETS_CACHE so unchanged content-
// hashed /assets/ bundles survive across deploys.
const CACHE_NAME = "morpicehub-pwa-__BUILD_HASH__";
const IMMUTABLE_ASSETS_CACHE = "morpicehub-assets-v1";
const MAX_IMMUTABLE_ASSETS_ENTRIES = 120;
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

function isImmutableAssetPath(pathname) {
  return pathname.includes("/assets/");
}

function extractBundleUrls(htmlText) {
  const bundleUrls = new Set();
  const regex = /(?:src|href)=["']([^"']+\/assets\/[^"']+)["']/g;
  let match;
  while ((match = regex.exec(htmlText)) !== null) {
    bundleUrls.add(match[1]);
  }
  return bundleUrls;
}

function normalizePathname(urlOrPath) {
  try {
    return new URL(urlOrPath, self.registration.scope).pathname;
  } catch {
    return urlOrPath;
  }
}

// Install: precache core app shell in CACHE_NAME and entry bundles from index.html in IMMUTABLE_ASSETS_CACHE.
self.addEventListener("install", (event) => {
  event.waitUntil(
    Promise.all([caches.open(CACHE_NAME), caches.open(IMMUTABLE_ASSETS_CACHE)]).then(
      async ([cache, assetsCache]) => {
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

        // 2. Discover and precache entry JS/CSS bundles referenced in index.html.
        // Store content-hashed /assets/ bundles in IMMUTABLE_ASSETS_CACHE and skip
        // entries already cached from a previous deploy. Lazy route, widget, and
        // guide chunks are cached on demand by the runtime cache-first fetch handler.
        try {
          if (indexResponse && indexResponse.ok) {
            const htmlText = await indexResponse.clone().text();
            const bundleUrls = extractBundleUrls(htmlText);
            await Promise.all(
              Array.from(bundleUrls).map(async (bundleUrl) => {
                try {
                  const existing = await assetsCache.match(bundleUrl);
                  if (!existing) {
                    await assetsCache.add(bundleUrl);
                  }
                } catch (err) {
                  console.warn("[SW] Could not precache discovered bundle", bundleUrl, err);
                }
              })
            );
          }
        } catch (err) {
          console.warn("[SW] Could not parse index.html for bundle precaching", err);
        }
      }
    )
  );
  self.skipWaiting();
});

// Activate: clean up outdated shell caches, bound immutable asset cache, and disable navigation preload
self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((key) => key !== CACHE_NAME && key !== IMMUTABLE_ASSETS_CACHE)
          .map((key) => caches.delete(key))
      );

      // Prune stale IMMUTABLE_ASSETS_CACHE entries absent from the active build
      // manifest and index.html first so unchanged lazy chunks survive across
      // deploys, then apply FIFO eviction only if remaining entries exceed cap.
      try {
        const assetsCache = await caches.open(IMMUTABLE_ASSETS_CACHE);
        if (assetsCache && typeof assetsCache.keys === "function") {
          const cachedRequests = await assetsCache.keys();
          if (cachedRequests.length > 0) {
            const activeIndexPaths = new Set();
            try {
              const shellCache = await caches.open(CACHE_NAME);
              const cachedIndex =
                (await shellCache.match(INDEX_URL, { ignoreSearch: true })) ||
                (await shellCache.match(ROOT_URL, { ignoreSearch: true }));
              if (cachedIndex && typeof cachedIndex.clone === "function") {
                const htmlText = await cachedIndex.clone().text();
                for (const bundleUrl of extractBundleUrls(htmlText)) {
                  activeIndexPaths.add(normalizePathname(bundleUrl));
                }
              }
            } catch (err) {
              console.warn("[SW] Could not read active bundles for pruning", err);
            }

            const hasNonEntryCachedAssets = cachedRequests.some((req) => {
              const reqUrl = typeof req === "string" ? req : req.url;
              return !activeIndexPaths.has(normalizePathname(reqUrl));
            });

            const activeManifestPaths = new Set();
            if (hasNonEntryCachedAssets && typeof fetch === "function") {
              try {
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
                  for (const entry of entries) {
                    if (typeof entry !== "string" || entry.length === 0) continue;
                    const resolvedUrl = entry.startsWith("/")
                      ? entry
                      : `${SCOPE_PATH}/${entry.replace(/^\.?\//, "")}`;
                    activeManifestPaths.add(normalizePathname(resolvedUrl));
                  }
                }
              } catch (err) {
                console.warn("[SW] Could not load precache-manifest.json for pruning", err);
              }
            }

            let remainingRequests = cachedRequests;
            if (activeManifestPaths.size > 0) {
              const activeAssetPaths = new Set([...activeIndexPaths, ...activeManifestPaths]);
              const staleToDelete = [];
              const kept = [];
              for (const req of cachedRequests) {
                const reqUrl = typeof req === "string" ? req : req.url;
                const reqPath = normalizePathname(reqUrl);
                if (isImmutableAssetPath(reqPath) && !activeAssetPaths.has(reqPath)) {
                  staleToDelete.push(req);
                } else {
                  kept.push(req);
                }
              }
              if (staleToDelete.length > 0) {
                await Promise.all(staleToDelete.map((req) => assetsCache.delete(req)));
              }
              remainingRequests = kept;
            }

            if (remainingRequests.length > MAX_IMMUTABLE_ASSETS_ENTRIES) {
              let excess = remainingRequests.length - MAX_IMMUTABLE_ASSETS_ENTRIES;
              const fifoToDelete = [];
              for (const req of remainingRequests) {
                if (excess <= 0) break;
                const reqUrl = typeof req === "string" ? req : req.url;
                if (activeIndexPaths.has(normalizePathname(reqUrl))) {
                  continue;
                }
                fifoToDelete.push(req);
                excess -= 1;
              }
              if (fifoToDelete.length > 0) {
                await Promise.all(fifoToDelete.map((req) => assetsCache.delete(req)));
              }
            }
          }
        }
      } catch (err) {
        console.warn("[SW] Could not prune immutable assets cache", err);
      }

      if (
        self.registration &&
        self.registration.navigationPreload &&
        typeof self.registration.navigationPreload.disable === "function"
      ) {
        try {
          await self.registration.navigationPreload.disable();
        } catch (err) {
          console.warn("[SW] Could not disable navigation preload", err);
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

  // 2. Navigation requests (SPA page loads): Cache-first shell with network fallback
  if (request.mode === "navigate") {
    event.respondWith(
      (async () => {
        try {
          const shellCache = await caches.open(CACHE_NAME);
          const cachedShell =
            (await shellCache.match(INDEX_URL, { ignoreSearch: true })) ||
            (await shellCache.match(ROOT_URL, { ignoreSearch: true }));
          if (cachedShell) {
            return cachedShell;
          }
        } catch (err) {
          console.warn("[SW] Could not read cached shell", err);
        }

        try {
          const response = await fetch(request);
          if (response && response.ok) {
            const contentType = response.headers.get("content-type") || "";
            // Only cache valid HTML pages under canonical shell keys
            if (contentType.includes("text/html")) {
              const indexClone = response.clone();
              const rootClone = response.clone();
              caches
                .open(CACHE_NAME)
                .then((cache) =>
                  Promise.all([
                    cache.put(INDEX_URL, indexClone),
                    cache.put(ROOT_URL, rootClone),
                  ])
                )
                .catch(() => {});
            }
          }
          return response;
        } catch {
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

  // 3. Static assets (same-origin Vite /assets/ bundles in IMMUTABLE_ASSETS_CACHE, unhashed icons in CACHE_NAME): Cache-first with network fallback
  const isImmutableAsset = isImmutableAssetPath(url.pathname);
  const isStaticAsset =
    isImmutableAsset ||
    url.pathname.includes("/icons/") ||
    /\.(?:js|css|png|jpg|jpeg|svg|webp|woff2?|ico)$/i.test(url.pathname);

  const isExcludedFromCacheFirst =
    url.pathname.endsWith("/sw.js") ||
    url.pathname.includes("manifest.");

  if (isStaticAsset && !isExcludedFromCacheFirst) {
    const targetCacheName = isImmutableAsset ? IMMUTABLE_ASSETS_CACHE : CACHE_NAME;
    event.respondWith(
      caches.open(targetCacheName).then((targetCache) =>
        targetCache.match(request, { ignoreSearch: true }).then((cached) => {
          if (cached) return cached;
          return fetch(request)
            .then((networkResponse) => {
              const contentType = networkResponse.headers.get("content-type") || "";
              // Never cache HTML responses as static JS/CSS/image assets
              if (networkResponse.ok && !contentType.includes("text/html")) {
                const clone = networkResponse.clone();
                targetCache.put(request, clone).catch(() => {});
              }
              return networkResponse;
            })
            .catch(() => {
              return new Response(null, { status: 503, statusText: "Offline" });
            });
        })
      )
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
