/* Voltane Service Worker — 只缓存应用壳；/api/** 一律走网络，离线时由前端发件箱兜底 */
const CACHE = "voltane-shell-v18";
const SHELL = [
  "/",
  "/static/style.css",
  "/static/js/main.js",
  "/static/js/home.js",
  "/static/js/shell.js",
  "/static/js/state.js",
  "/static/js/router.js",
  "/static/js/ui.js",
  "/static/js/util.js",
  "/static/js/icons.js",
  "/static/icon.svg",
  "/static/icon-192.png",
  "/manifest.webmanifest",
];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== location.origin || url.pathname.startsWith("/api/")) return;
  // 页面导航：网络优先，离线时回退到缓存的应用壳
  if (req.mode === "navigate") {
    e.respondWith(fetch(req).catch(() => caches.match("/")));
    return;
  }
  // 带版本戳的静态资源及图片/图标：缓存优先，未命中再拉网络
  if (url.searchParams.has("v") || /\.(?:svg|png|webp|ico)$/.test(url.pathname)) {
    e.respondWith(
      caches.match(req).then((hit) => hit || fetch(req).then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(req, copy));
        }
        return res;
      }))
    );
    return;
  }
  // 无版本号 JS 模块：网络优先（保证同批更新），离线时用缓存
  e.respondWith(
    fetch(req)
      .then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(req, copy));
        }
        return res;
      })
      .catch(() => caches.match(req, { ignoreSearch: true }))
  );
});
