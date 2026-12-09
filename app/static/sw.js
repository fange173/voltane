/* ASSET_LIST is an explicit allowlist generated with the matching HTML.
 * A waiting worker must not delete lazy modules that a live old tab still needs. */
const CACHE = "__CACHE_NAME__";
const ASSETS = "__ASSET_LIST__";
const SHELL = ASSETS.find(path => path.endsWith("/shell.html"));
const FILES = new Set(ASSETS);
const PUBLIC = ["/manifest.webmanifest", "/static/icon.svg", "/static/icon-192.png"];

self.addEventListener("install", e => {
  e.waitUntil(caches.open(CACHE).then(cache => cache.addAll([...ASSETS, ...PUBLIC])));
});
self.addEventListener("activate", e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k.startsWith("voltane-shell-") && k !== CACHE)
    .map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener("fetch", e => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== location.origin || url.pathname.startsWith("/api/")) return;
  if (req.mode === "navigate") {
    e.respondWith((async () => {
      try {
        const res = await fetch(req);
        if (![502, 503, 504].includes(res.status)) return res;
        return (await (await caches.open(CACHE)).match(SHELL)) || res;
      } catch (error) {
        const saved = await (await caches.open(CACHE)).match(SHELL);
        if (saved) return saved;
        throw error;
      }
    })());
  } else if (!url.search && (FILES.has(url.pathname) || PUBLIC.includes(url.pathname))) {
    e.respondWith(caches.open(CACHE).then(async cache => (await cache.match(url.pathname)) || fetch(req)));
  }
});
