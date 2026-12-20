/* Taiwan Stock Tracer service worker：只快取 app 殼，行情一律走網路（不快取價格，避免舊價冒充新價）。
   v0.5.1 起殼改 network-first：先抓網路最新版，失敗（離線）才用快取。
   舊版 stale-while-revalidate 會先回舊殼再背景更新，造成 index.html 與 app.js
   新舊混搭（新頁面配舊程式，按鈕 handler 綁不上、點了沒反應）。 */
const CACHE = "ghmd-shell-v0.5.3";
const SHELL = [
  ".", "index.html", "styles.css?v=0.5.3", "app.js?v=0.5.3", "manifest.webmanifest",
  "icons/icon.svg"
];
self.addEventListener("install", (e) => {
  e.waitUntil(
    caches.open(CACHE)
      .then((c) => c.addAll(SHELL.map((u) => new Request(u, { cache: "reload" }))))
      .then(() => self.skipWaiting())
  );
});
self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== self.location.origin) return; // 跨域行情不攔截
  e.respondWith(
    fetch(e.request).then((res) => {
      if (res.ok) {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(e.request, copy));
      }
      return res;
    }).catch(() =>
      caches.match(e.request).then((hit) =>
        hit || (e.request.mode === "navigate" ? caches.match("index.html") : undefined))
    )
  );
});
