// アプリ本体だけをキャッシュする。地図タイルとルート計算は常にネットワーク。
// 版を上げたら CACHE の番号を変えること。
//
// 更新の反映について:
// アプリ本体は network-first（まずネットワーク、駄目ならキャッシュ）。
// cache-first だと push しても古い index.html / app.js が返り続け、
// ?v=2 のようなクエリを付けないと新版が見えなかった（2027-01-01）。
// network-first なら通常の再読み込みで新版になり、オフライン時だけ
// キャッシュに落ちるので「最低限開ける」は維持される。
const CACHE = "skate-map-web-v6";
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
// 電波が悪い場所で network-first が固まらないよう、
// この時間を超えたらキャッシュを先に返す（取得自体は裏で続けて更新する）。
const NETWORK_TIMEOUT_MS = 3000;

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
  const network = fetch(cacheKey, { cache: "no-cache" }).then((res) => {
    if (res.ok) cache.put(cacheKey, res.clone()); // エラー応答は保存しない
    return res;
  });

  // ネットワークが速ければそれを返し、遅ければキャッシュを先に返す。
  // 遅れた取得は裏でキャッシュ更新だけ行う。
  const timeout = new Promise((resolve) => setTimeout(() => resolve(null), NETWORK_TIMEOUT_MS));
  try {
    const res = await Promise.race([network, timeout]);
    if (res) return res;
  } catch {
    // オフライン等。キャッシュへ落ちる
  }
  const hit = await cache.match(cacheKey, { ignoreSearch: true });
  if (hit) {
    network.catch(() => { /* 裏の更新失敗は無視 */ });
    return hit;
  }
  // キャッシュも無い場合はネットワークの結果を待つ（エラーならそのまま伝わる）
  return network;
}
