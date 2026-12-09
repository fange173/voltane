/* 只缓存无用户数据的应用壳；身份、账本、统计及 /api/ 响应不进缓存。 */
const CACHE = "voltane-shell-v21";
const MODULES = ["auth", "charts", "home", "icons", "local-entries", "main", "me", "outbox",
  "record-form", "records", "reminders", "router", "shell", "state", "stats", "ui", "util", "vehicles"];
const SHELL = ["/", "/static/style.css", "/static/icon.svg", "/static/icon-192.png", "/manifest.webmanifest",
  ...MODULES.map(name => "/static/js/" + name + ".js")];

self.addEventListener("install", e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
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
    e.respondWith(fetch(req).then(async res => [502, 503, 504].includes(res.status)
      ? (await (await caches.open(CACHE)).match("/")) || res : res)
      .catch(async () => (await caches.open(CACHE)).match("/")));
    return;
  }
  if (!SHELL.includes(url.pathname)) return;
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    try {
      const res = await fetch(req);
      if ([502, 503, 504].includes(res.status)) return (await cache.match(url.pathname)) || res;
      if (res.ok && !res.redirected && res.type === "basic") await cache.put(url.pathname, res.clone()).catch(() => {});
      return res;
    } catch (e) {
      const saved = await cache.match(url.pathname);
      if (saved) return saved;
      throw e;
    }
  })());
});
