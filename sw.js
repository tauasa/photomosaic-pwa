/* Photomosaic service worker — offline-first app shell. */
// Bump with the ?v= on app.js and styles.css in index.html.
const CACHE = "photomosaic-v10";
const FONT_HOSTS = ["fonts.googleapis.com", "fonts.gstatic.com"];
const SHELL = [
  "./",
  "./index.html",
  "./styles.css?v=10",
  "./app.js?v=10",
  "./manifest.webmanifest",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "./icons/icon-maskable-512.png",
  "./icons/favicon-64.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    // cache: "reload" skips the browser's HTTP cache, so a new worker never stores old files.
    caches.open(CACHE)
      .then((c) => c.addAll(SHELL.map((u) => new Request(u, { cache: "reload" }))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// The app's own files. Anything else on this site, such as the privacy policy and
// terms when the app is hosted beside them, is left to the network.
const SHELL_URLS = new Set(SHELL.map((p) => new URL(p, self.location).href));
const APP_PAGES = new Set([new URL("./", self.location).href, new URL("./index.html", self.location).href]);

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  const path = url.origin + url.pathname;

  // The app's page: network first, falling back to the cached shell when offline.
  if (req.mode === "navigate") {
    if (!APP_PAGES.has(path)) return;
    event.respondWith(fetch(req).catch(() => caches.match("./index.html")));
    return;
  }

  // The app's own files: cache-first, then fill the cache.
  if (url.origin === location.origin) {
    if (!SHELL_URLS.has(path)) return;
    event.respondWith(
      caches.match(req).then((hit) =>
        hit ||
        fetch(req).then((res) => {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(req, copy));
          return res;
        }).catch(() => hit)
      )
    );
    return;
  }

  // Google sign-in, the Photos Picker and picked photos always go to the network:
  // a cached session status would never change, and a token must never be cached.
  if (!FONT_HOSTS.includes(url.hostname)) return;

  // Web fonts: stale-while-revalidate, best effort.
  event.respondWith(
    caches.match(req).then((hit) => {
      const net = fetch(req).then((res) => {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(req, copy));
        return res;
      }).catch(() => hit);
      return hit || net;
    })
  );
});
