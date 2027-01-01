// アプリ本体だけをキャッシュする。地図タイルとルート計算は常にネットワーク。
// 版を上げたら CACHE の番号を変えること。
//
// 更新の反映について:
// アプリ本体は network-first（まずネットワーク、駄目ならキャッシュ）。
// cache-first だと push しても古い index.html / app.js が返り続け、
// ?v=2 のようなクエリを付けないと新版が見えなかった（2027-01-01）。
// network-first なら通常の再読み込みで新版になり、オフライン時だけ
// キャッシュに落ちるので「最低限開ける」は維持される。
const CACHE = "skate-map-web-v8";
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
// ネットワーク取得の上限。これを超えたらキャッシュに落ちる。
// 以前は3秒でキャッシュを先に返していたが、それだと新しい index.html に
// 古い app.js が組み合わさる混在が起き、「直したのに直っていない」に
// なった（2027-01-02）。新旧混在を避けるため、応答が来るまでは待つ。
const NETWORK_TIMEOUT_MS = 8000;

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE)
      // cache: "reload" でHTTPキャッシュを迂回し、必ず最新を取りに行く
      .then((cache) => Promise.allSettled(
        ASSETS.map((url) => cache.add(new Request(url, { cache: "reload" }))),
      ))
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
  event.respondWith(networkFirst(event));
});

async function networkFirst(event) {
  const cache = await caches.open(CACHE);
  // クエリ付き（?v=2 等）でも同じ資産として扱い、キャッシュを汚さない
  const cacheKey = event.request.mode === "navigate"
    ? new URL("index.html", self.registration.scope).href
    : event.request.url.split("?")[0];

  // navigate リクエストは init 付きで複製できないため、URL文字列で取りに行く。
  // cache: "no-cache" でHTTPキャッシュの古い応答をそのまま使わない。
  // 応答が来るまではキャッシュを返さない（新旧混在の防止）。上限を超えた
  // 場合とオフラインの場合だけキャッシュに落ちる。
  try {
    const res = await fetch(cacheKey, {
      cache: "no-cache",
      signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS),
    });
    if (res.ok) cache.put(cacheKey, res.clone()); // エラー応答は保存しない
    return res;
  } catch (err) {
    const hit = await cache.match(cacheKey, { ignoreSearch: true });
    if (hit) return hit;
    throw err; // キャッシュも無い場合はエラーをそのまま伝える
  }
}
