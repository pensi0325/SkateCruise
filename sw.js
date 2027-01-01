// アプリ本体だけをキャッシュする。地図タイルとルート計算は常にネットワーク。
// 版を上げたら CACHE の番号を変えること。
const CACHE = "skate-map-web-v2";
const ASSETS = [
  ".",
  "index.html",
  "style.css",
  "app.js",
  "manifest.webmanifest",
  "icons/icon.svg",
  "icons/icon-192.png",
  "icons/icon-512.png",
  "https://unpkg.com/maplibre-gl@4.7.1/dist/maplibre-gl.css",
  "https://unpkg.com/maplibre-gl@4.7.1/dist/maplibre-gl.js",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => Promise.allSettled(ASSETS.map((url) => cache.add(url))))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(// GitHub Pages は同じドメインを他のサイトと共有するので、自分のキャッシュだけ消す
        keys.filter((k) => k.startsWith("skate-map-web-") && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  const isAppAsset = url.origin === self.location.origin || url.hostname === "unpkg.com";
  if (event.request.method !== "GET" || !isAppAsset) return; // API・タイルは素通し
  event.respondWith(
    caches.open(CACHE).then((cache) => cache.match(event.request).then((hit) => hit || fetch(event.request).then((res) => {
      if (res.ok) cache.put(event.request, res.clone()); // エラー応答は保存しない
      return res;
    }))),
  );
});
