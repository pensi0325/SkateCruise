"use strict";
/*
 * SkateCruise（スケボー地図 Web版）
 * 試作Space（sukebodi-tu-shi-zuo）のサーバー側ロジックをブラウザへ移植したもの。
 * - 地図: MapLibre GL JS + OpenFreeMap（キー不要）
 * - ルート候補: Valhalla公開サーバー（FOSSGIS）の bicycle / pedestrian
 *   プロファイル＋代替候補を集め、trace_attributes の区間属性で分類する。
 *   Valhalla単体では大通りを避けきれない（試作で実測済み）ため、候補を
 *   複数集めて滑走優先スコアで並べ替えるのが要。
 * - 分類: 道路種別を主軸に、路面タグは例外検出。歩行者混雑は車と別に、
 *   商店街名と店舗・飲食店POI密度（Overpass）から推定する。
 */

const VALHALLA = "https://valhalla1.openstreetmap.de";
const NOMINATIM = "https://nominatim.openstreetmap.org";
const OVERPASS = "https://overpass-api.de/api/interpreter";
const KOIWA = { lat: 35.7335, lng: 139.8796, label: "小岩駅北口" };
const CLASS_COLOR = { skate: "#1a9e54", caution: "#f08c00", walk: "#d43d2a" };
const CLASS_LABEL = { skate: "滑走", caution: "注意", walk: "歩行" };

const $ = (id) => document.getElementById(id);
const state = {
  start: { ...KOIWA },
  dest: null,
  me: null,
  tapMode: null, // "start" | "dest" | null
  candidates: [],
  selected: 0,
  follow: false,
  watchId: null,
  wakeLock: null,
  startTouched: false, // 手動で出発地を選んだら、遅れて届いた現在地で上書きしない
  routing: false,
  searching: false,
  loadingMore: false,
  searchTarget: "dest", // "start" | "dest"（検索結果をどちらに設定するか）
  lastResults: [], // 表示中の検索結果（近い順の先頭から shown 件）
  lastNote: null,
  searchSession: null, // 「もっと見る」用に取得済み全候補と検索範囲を保持する
};

// 検索先の切り替えは地図の初期化より前に登録する。
// MapLibre CDNの読み込み失敗等で後段が止まっても、ボタンだけは効くようにするため
// （2027-01-01、実機で「検索先ボタンが動かない」報告への対策）。
// renderResults は後方の関数宣言なので巻き上げで参照できる。
function setSearchTarget(target) {
  state.searchTarget = target;
  for (const [id, value] of [["searchTargetStartBtn", "start"], ["searchTargetDestBtn", "dest"]]) {
    $(id).classList.toggle("active", target === value);
    $(id).setAttribute("aria-pressed", String(target === value));
  }
  const label = target === "start" ? "出発地" : "目的地";
  $("searchInput").placeholder = `${label}を検索（例: コンビニ、銭湯）`;
  $("searchInput").setAttribute("aria-label", `${label}を場所・店名・カテゴリで検索`);
  // 距離の基準も検索先で変わる（出発地検索=現在地から、目的地検索=出発地から）ので
  // 表示中の結果は距離・並びごと直して描き直す
  if (state.searchSession) refreshResultDistances();
  else if (state.lastResults.length) renderResults(state.lastResults, state.lastNote);
}
$("searchTargetStartBtn").addEventListener("click", () => setSearchTarget("start"));
$("searchTargetDestBtn").addEventListener("click", () => setSearchTarget("dest"));
// 「もっと見る」も地図初期化より前に登録する。ボタン自体は index.html に
// 静的に置いてあり、結果の再描画で作り直さない。disabled にもしない
// （読み込み中は aria-disabled 表示のみで、押せば状況をステータスに出す）。
// 再生成＋disabled 判定では押せないボタンが残る事故が繰り返し起きた（2027-01-02）。
$("moreResultsBtn").addEventListener("click", () => loadMoreResults());

function setStatus(text) { $("status").textContent = text; }
function haversineKm(a, b) {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad, dLng = (b.lng - a.lng) * rad;
  const h = Math.sin(dLat / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.sqrt(h));
}
function fmtKm(km) { return km < 1 ? `${Math.round(km * 1000)}m` : `${km.toFixed(2)}km`; }
// 公開サーバーは「1ユーザー1秒1回」が目安。ホストごとに送信開始の間隔を空ける。
const MIN_INTERVAL_MS = {
  [new URL(VALHALLA).host]: 1100,
  [new URL(NOMINATIM).host]: 1100,
  [new URL(OVERPASS).host]: 1100,
};
const nextSlot = {};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitTurn(host) {
  const gap = MIN_INTERVAL_MS[host];
  if (!gap) return;
  const at = Math.max(Date.now(), nextSlot[host] || 0);
  nextSlot[host] = at + gap;
  await sleep(at - Date.now());
}
async function fetchJson(url, options = {}, timeoutMs = 30000) {
  const host = new URL(url).host;
  for (let attempt = 0; ; attempt++) {
    await waitTurn(host);
    const res = await fetch(url, { ...options, signal: AbortSignal.timeout(timeoutMs) });
    if (res.ok) return res.json();
    if (attempt >= 1 || ![429, 503, 504].includes(res.status)) throw new Error(`HTTP ${res.status} (${host})`);
    await sleep(2000);
  }
}
function postJson(url, body, timeoutMs) {
  return fetchJson(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Client-Id": "skate-map-web" },
    body: JSON.stringify(body),
  }, timeoutMs);
}

/* ---------- 地図 ---------- */
const map = new maplibregl.Map({
  container: "map",
  style: "https://tiles.openfreemap.org/styles/liberty",
  center: [KOIWA.lng, KOIWA.lat],
  zoom: 16,
  attributionControl: { compact: true },
});
map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "top-right");
map.addControl(new maplibregl.GeolocateControl({
  positionOptions: { enableHighAccuracy: true }, trackUserLocation: false,
}), "top-right");

// ラベルを日本語優先に寄せる（name:ja があれば使う）。
map.on("styledata", () => {
  const style = map.getStyle();
  if (!style) return;
  for (const layer of style.layers || []) {
    const field = layer.layout && layer.layout["text-field"];
    if (layer.type === "symbol" && field && JSON.stringify(field).includes("name")) {
      try {
        map.setLayoutProperty(layer.id, "text-field",
          ["coalesce", ["get", "name:ja"], ["get", "name"], ["get", "name:en"]]);
      } catch { /* レイヤーによっては触れない */ }
    }
  }
});

// 操作パネルに隠れる分（PCは左、スマホは下）
function panelInset() {
  if (document.body.classList.contains("map-only")) return { left: 0, bottom: 0 };
  const r = $("panel").getBoundingClientRect();
  return window.matchMedia("(max-width: 640px)").matches
    ? { left: 0, bottom: Math.min(r.height, window.innerHeight * 0.65) }
    : { left: r.right, bottom: 0 };
}
function visibleOffset() {
  const { left, bottom } = panelInset();
  return [left / 2, -bottom / 2];
}
function makeMarker(cls, text) {
  const el = document.createElement("div");
  el.className = `marker ${cls}`;
  el.textContent = text;
  return new maplibregl.Marker({ element: el });
}
const startMarker = makeMarker("start", "S").setLngLat([state.start.lng, state.start.lat]).addTo(map);
let destMarker = null;
let meMarker = null;
const placeMarkers = [];

map.on("load", () => {
  map.addSource("route", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
  map.addLayer({
    id: "route-casing", type: "line", source: "route",
    layout: { "line-cap": "round", "line-join": "round" },
    paint: { "line-color": "#ffffff", "line-width": 9, "line-opacity": 0.85 },
  });
  map.addLayer({
    id: "route-line", type: "line", source: "route",
    layout: { "line-cap": "round", "line-join": "round" },
    paint: { "line-color": ["get", "color"], "line-width": 6 },
  });
  if (state.candidates.length) drawSelected();
});

map.on("click", (e) => {
  if (!state.tapMode) return;
  const point = { lat: e.lngLat.lat, lng: e.lngLat.lng, label: "地図で指定した地点" };
  if (state.tapMode === "start") { state.startTouched = true; setStart(point); }
  else setDest(point);
  setTapMode(null);
});

function setTapMode(mode) {
  state.tapMode = mode;
  $("tapStartBtn").classList.toggle("active", mode === "start");
  $("tapDestBtn").classList.toggle("active", mode === "dest");
  map.getCanvas().style.cursor = mode ? "crosshair" : "";
  if (mode) setStatus(mode === "start" ? "地図をタップして出発地を指定してください" : "地図をタップして目的地を指定してください");
}
$("tapStartBtn").addEventListener("click", () => setTapMode(state.tapMode === "start" ? null : "start"));
$("tapDestBtn").addEventListener("click", () => setTapMode(state.tapMode === "dest" ? null : "dest"));

function clearRoute() {
  state.candidates = [];
  state.selected = 0;
  $("candidates").innerHTML = "";
  $("segments").innerHTML = "";
  $("segmentsBox").hidden = true;
  $("currentSegment").textContent = "";
  map.getSource("route")?.setData({ type: "FeatureCollection", features: [] });
}
const moved = (a, b) => !a || haversineKm(a, b) > 0.03;
function setStart(point) {
  if (moved(state.start, point)) clearRoute();
  state.start = point;
  $("startLabel").textContent = point.label;
  startMarker.setLngLat([point.lng, point.lat]);
  updateRouteBtn();
  renderPlaces(); // 「○km先」を出発地に合わせて更新
  refreshResultDistances(); // 検索結果の距離・並びも基準点に合わせて更新
}
function setDest(point) {
  if (moved(state.dest, point)) clearRoute();
  state.dest = point;
  $("destLabel").textContent = point.label;
  $("saveDestBtn").disabled = false;
  if (!destMarker) destMarker = makeMarker("dest", "G").setLngLat([point.lng, point.lat]).addTo(map);
  else destMarker.setLngLat([point.lng, point.lat]);
  updateRouteBtn();
}
function updateRouteBtn() {
  $("routeBtn").disabled = !state.dest || state.routing;
}

/* ---------- 現在地 ---------- */
function locate(moveMap) {
  if (!navigator.geolocation) {
    setStatus("現在地が取得できないため、小岩駅北口を出発地にしています");
    return;
  }
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      state.me = { lat: pos.coords.latitude, lng: pos.coords.longitude };
      showMe();
      if (!moveMap && state.startTouched) {
        refreshResultDistances(); // 出発地検索の距離基準（現在地）が確定したので直す
        return; // 起動時の取得より手動指定を優先
      }
      setStart({ ...state.me, label: "現在地" });
      map.flyTo({ center: [state.me.lng, state.me.lat], zoom: Math.max(map.getZoom(), 16), offset: visibleOffset() });
      setStatus("出発地を現在地にしました。目的地を検索するか地図をタップしてください");
    },
    () => setStatus(state.startTouched || state.start.label !== KOIWA.label
      ? "現在地が取得できませんでした。出発地はそのままです"
      : "現在地が取得できないため、小岩駅北口を出発地にしています"),
    { enableHighAccuracy: true, timeout: 10000 },
  );
}
function showMe() {
  if (!state.me) return;
  if (!meMarker) meMarker = makeMarker("me", "").setLngLat([state.me.lng, state.me.lat]).addTo(map);
  else meMarker.setLngLat([state.me.lng, state.me.lat]);
}
$("useCurrentBtn").addEventListener("click", () => { state.startTouched = false; locate(true); });
locate(false);

/* ---------- 登録地点（localStorage） ---------- */
const PLACES_KEY = "skate-map-web:places:v1";
function loadPlaces() {
  try { return JSON.parse(localStorage.getItem(PLACES_KEY)) || []; } catch { return []; }
}
function savePlaces(places) { localStorage.setItem(PLACES_KEY, JSON.stringify(places)); }
function registerPlace(point) {
  const name = prompt("登録名を入れてください", point.label === "現在地" ? "自宅" : point.label);
  if (!name) return;
  const places = loadPlaces();
  places.push({ id: Date.now().toString(36), name, lat: point.lat, lng: point.lng });
  savePlaces(places);
  renderPlaces();
  setStatus(`「${name}」を登録しました`);
}
$("saveStartBtn").addEventListener("click", () => registerPlace(state.start));
$("saveDestBtn").addEventListener("click", () => state.dest && registerPlace(state.dest));

function renderPlaces() {
  const places = loadPlaces();
  const ul = $("places");
  ul.innerHTML = "";
  for (const marker of placeMarkers) marker.remove();
  placeMarkers.length = 0;
  if (!places.length) {
    ul.innerHTML = "<li class='hint'>まだありません。出発地・目的地の「★登録」から追加できます。</li>";
    return;
  }
  for (const place of places) {
    const li = document.createElement("li");
    li.innerHTML = `<div class="result-main"><strong></strong><span>${fmtKm(haversineKm(state.start, place))}先</span></div>`;
    li.querySelector("strong").textContent = `★ ${place.name}`;
    const toDest = document.createElement("button"); toDest.textContent = "目的地";
    toDest.addEventListener("click", () => { setDest({ ...place, label: place.name }); map.flyTo({ center: [place.lng, place.lat], offset: visibleOffset() }); });
    const toStart = document.createElement("button"); toStart.textContent = "出発地";
    toStart.addEventListener("click", () => { state.startTouched = true; setStart({ ...place, label: place.name }); });
    const rename = document.createElement("button"); rename.textContent = "名前変更";
    rename.addEventListener("click", () => {
      const name = prompt("新しい名前", place.name);
      if (!name) return;
      savePlaces(loadPlaces().map((p) => p.id === place.id ? { ...p, name } : p));
      renderPlaces();
    });
    const del = document.createElement("button"); del.textContent = "削除";
    del.addEventListener("click", () => {
      if (!confirm(`「${place.name}」を削除しますか？`)) return;
      savePlaces(loadPlaces().filter((p) => p.id !== place.id));
      renderPlaces();
    });
    li.append(toDest, toStart, rename, del);
    ul.append(li);
    // マーカーは地図の読み込み完了を待たなくてよい
    placeMarkers.push(makeMarker("place", "★").setLngLat([place.lng, place.lat])
      .setPopup(new maplibregl.Popup({ offset: 14 }).setText(place.name)).addTo(map));
  }
}

renderPlaces();

/* ---------- 場所検索 ---------- */
// カテゴリ入力（試作の119件から主要なものを移植。増やす場合はここへ）
const CATEGORIES = {
  "コンビニ": 'nwr["shop"="convenience"]',
  "スーパー": 'nwr["shop"~"supermarket|department_store"]',
  "ドラッグストア": 'nwr["shop"~"chemist|drugstore"]',
  "100均": 'nwr["shop"="variety_store"]',
  "ホームセンター": 'nwr["shop"="doityourself"]',
  "パン屋": 'nwr["shop"="bakery"]',
  "ラーメン": 'nwr["amenity"~"restaurant|fast_food"]["cuisine"~"ramen"]',
  "寿司": 'nwr["amenity"="restaurant"]["cuisine"~"sushi"]',
  "焼肉": 'nwr["amenity"="restaurant"]["cuisine"~"yakiniku|barbecue"]',
  "カレー": 'nwr["amenity"~"restaurant|fast_food"]["cuisine"~"curry|indian"]',
  "中華": 'nwr["amenity"="restaurant"]["cuisine"~"chinese"]',
  "レストラン": 'nwr["amenity"="restaurant"]',
  "ファストフード": 'nwr["amenity"="fast_food"]',
  "カフェ": 'nwr["amenity"="cafe"]',
  "居酒屋": 'nwr["amenity"~"bar|pub"]',
  "本屋": 'nwr["shop"="books"]',
  "自転車屋": 'nwr["shop"="bicycle"]',
  "コインランドリー": 'nwr["shop"~"laundry|laundromat"]',
  "クリーニング": 'nwr["shop"="dry_cleaning"]',
  "病院": 'nwr["amenity"="hospital"]',
  "クリニック": 'nwr["amenity"="clinic"]',
  "歯医者": 'nwr["amenity"="dentist"]',
  "薬局": 'nwr["amenity"="pharmacy"]',
  "郵便局": 'nwr["amenity"="post_office"]',
  "銀行": 'nwr["amenity"="bank"]',
  "交番": 'nwr["amenity"="police"]',
  "図書館": 'nwr["amenity"="library"]',
  "役所": 'nwr["amenity"="townhall"]',
  "学校": 'nwr["amenity"="school"]',
  "公園": 'nwr["leisure"~"park|playground|garden"]',
  "神社": 'nwr["amenity"="place_of_worship"]["religion"="shinto"]',
  "寺": 'nwr["amenity"="place_of_worship"]["religion"="buddhist"]',
  "銭湯": 'nwr["amenity"="public_bath"]',
  "温泉": 'nwr["natural"="hot_spring"]',
  "サウナ": 'nwr["leisure"="sauna"]',
  "ジム": 'nwr["leisure"="fitness_centre"]',
  "プール": 'nwr["leisure"="swimming_pool"]',
  "映画館": 'nwr["amenity"="cinema"]',
  "カラオケ": 'nwr["amenity"="karaoke_box"]',
  "スケートパーク": 'nwr["leisure"="skatepark"]',
  "動物園": 'nwr["tourism"="zoo"]',
  "水族館": 'nwr["tourism"="aquarium"]',
  "博物館": 'nwr["tourism"="museum"]',
  "ホテル": 'nwr["tourism"~"hotel|guest_house|hostel"]',
  "駐車場": 'nwr["amenity"="parking"]',
  "駐輪場": 'nwr["amenity"="bicycle_parking"]',
  "トイレ": 'nwr["amenity"="toilets"]',
  "駅": 'nwr["railway"~"station|halt"]',
  "バス停": 'nwr["highway"="bus_stop"]',
  "市場": 'nwr["amenity"="marketplace"]',
};
const KIND_LABEL = {
  "railway:station": "駅", "shop:convenience": "コンビニ", "shop:supermarket": "スーパー",
  "shop:laundry": "コインランドリー", "amenity:cafe": "カフェ", "amenity:restaurant": "飲食店",
  "amenity:public_bath": "銭湯", "leisure:park": "公園", "leisure:skatepark": "スケートパーク",
  "amenity:pharmacy": "薬局", "amenity:bank": "銀行", "amenity:school": "学校",
  "amenity:hospital": "病院", "tourism:hotel": "ホテル",
};
// 正式表記と入力がずれるチェーン名のゆれ（試作から移植）
const NAME_ALIASES = [
  { match: /baluco|baluko|バルコ/i, variants: ["Baluko Laundry Place", "Baluko", "バルコ"], regex: "baluko|baluco|バルコ" },
];

// 検索の中心・距離・並びの基準は検索先で変わる（2027-01-02、Pensi指定）:
// 目的地検索は出発地から、出発地検索は自分の位置（現在地）から。
// 現在地が取れていない間は出発地で代用し、表示も「出発地から」と正直に出す。
function nearPoint() {
  return state.searchTarget === "start" && state.me ? state.me : state.start;
}
function distanceBaseLabel() {
  return state.searchTarget === "start" && state.me ? "現在地" : "出発地";
}
// 「もっと見る」: 1回に足す件数と、候補が尽きたときに広げる検索範囲。
// カテゴリは半径、名前検索は Nominatim の範囲拡大→Overpass の名前一致（半径拡大）。
const SEARCH_PAGE_SIZE = 12;
const CATEGORY_RADII = [1500, 4000, 12000, 30000];
const NAME_OVERPASS_RADII = [8000, 20000, 40000];
function sortPlaces(places, limit = Infinity) {
  const near = nearPoint();
  const seen = new Set();
  return places
    .map((p) => ({ ...p, distanceKm: haversineKm(near, p) }))
    .sort((a, b) => a.distanceKm - b.distanceKm)
    .filter((p) => {
      const key = `${p.name}:${p.lat.toFixed(3)},${p.lng.toFixed(3)}`;
      if (seen.has(key)) return false;
      seen.add(key); return true;
    })
    .slice(0, limit);
}
async function nominatimSearch(query, { limit = 20, scale = 1 } = {}) {
  const near = nearPoint();
  const params = new URLSearchParams({
    q: query, format: "jsonv2", limit: String(limit), "accept-language": "ja", countrycodes: "jp",
    viewbox: [near.lng - 0.09 * scale, near.lat + 0.06 * scale,
      near.lng + 0.09 * scale, near.lat - 0.06 * scale].join(","),
    bounded: "0",
  });
  const raw = await fetchJson(`${NOMINATIM}/search?${params}`, {}, 20000);
  return raw.map((r) => ({
    name: r.name || (r.display_name || "").split(",")[0],
    displayName: r.display_name || "",
    kind: KIND_LABEL[`${r.category}:${r.type}`] || null,
    lat: Number(r.lat), lng: Number(r.lon),
  })).filter((p) => p.name && Number.isFinite(p.lat) && Number.isFinite(p.lng));
}
async function overpassPlaces(selectors, radius, fallbackName = "") {
  const near = nearPoint();
  const query = `[out:json][timeout:25];(${selectors.map((s) => `${s}(around:${radius},${near.lat},${near.lng});`).join("")});out center tags;`; // 件数を切るとID順になり近い店が落ちるので全件取る
  const raw = await fetchJson(OVERPASS, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ data: query }).toString(),
  });
  checkOverpass(raw);
  const places = [];
  for (const el of raw.elements || []) {
    const tags = el.tags || {};
    const name = (tags["name:ja"] || tags.name || tags.brand || fallbackName).trim();
    const lat = el.lat ?? el.center?.lat, lng = el.lon ?? el.center?.lon;
    if (!name || typeof lat !== "number" || typeof lng !== "number") continue;
    places.push({ name, displayName: tags["addr:full"] || tags.brand || "", kind: null, lat, lng });
  }
  return places;
}
// Overpass はサーバー側のタイムアウトでも 200 を返し、remark にエラーを書く
function checkOverpass(raw) {
  if (/runtime error/i.test(raw.remark || "")) throw new Error("Overpassが時間切れになりました");
}
async function categorySearch(label) {
  // 候補が少ないカテゴリは半径を自動で広げる（初回は12kmまで）。
  // 取得した全件を保持し、「もっと見る」で残りを出し、尽きたら半径を広げて取り直す。
  for (let i = 0; i < CATEGORY_RADII.length; i++) {
    const places = sortPlaces(await overpassPlaces([CATEGORIES[label]], CATEGORY_RADII[i], label));
    if (places.length >= 5 || CATEGORY_RADII[i] === 12000) {
      return { places: places.map((p) => ({ ...p, kind: label })), radiusIndex: i };
    }
  }
  return { places: [], radiusIndex: CATEGORY_RADII.length - 1 };
}
function escapeRegExp(text) { return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }
async function nameOverpassPlaces(query, alias, radius) {
  // Overpass の文字列リテラルを壊さないよう、引用符とバックスラッシュを逃がす
  const pattern = (alias ? alias.regex : escapeRegExp(query)).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return overpassPlaces([
    `nwr["name"~"${pattern}",i]`, `nwr["name:ja"~"${pattern}",i]`, `nwr["brand"~"${pattern}",i]`,
  ], radius);
}
async function nameSearch(query) {
  const alias = NAME_ALIASES.find((g) => g.match.test(query));
  const variants = alias ? alias.variants : [query];
  const jobs = variants.map((v) => nominatimSearch(v));
  if (alias) jobs.push(nameOverpassPlaces(query, alias, NAME_OVERPASS_RADII[0]));
  const settled = await Promise.allSettled(jobs);
  const ok = settled.filter((r) => r.status === "fulfilled");
  if (!ok.length) throw settled[0].reason; // 全滅は「0件」ではなく失敗
  const results = sortPlaces(ok.flatMap((r) => r.value));
  // 「もっと見る」で範囲を広げる段取り: Nominatimを広く多く→Overpass名前一致の半径拡大。
  // 表記ゆれ対応で初回に取った半径は飛ばす。
  const stages = [{ nominatim: { limit: 40, scale: 3 } },
    ...NAME_OVERPASS_RADII.filter((r) => !(alias && r === NAME_OVERPASS_RADII[0]))
      .map((radius) => ({ overpassRadius: radius }))];
  return { results, alias: Boolean(alias), stages };
}
// まだ出していない取得済み候補があるか、検索範囲をさらに広げられるか
function searchHasMore(session) {
  if (!session) return false;
  if (session.shown < session.places.length) return true;
  return session.type === "category"
    ? session.radiusIndex < CATEGORY_RADII.length - 1
    : session.stageIndex < session.stages.length;
}
// 範囲を1段広げて再取得し、既存候補と混ぜる。失敗時は段を進めない（再試行できる）。
async function widenSearch(session) {
  const before = session.places.length;
  if (session.type === "category") {
    const next = session.radiusIndex + 1;
    const found = await overpassPlaces([CATEGORIES[session.query]], CATEGORY_RADII[next], session.query);
    session.radiusIndex = next;
    session.places = sortPlaces([...session.places,
      ...found.map((p) => ({ ...p, kind: session.query }))]);
  } else {
    const stage = session.stages[session.stageIndex];
    const alias = NAME_ALIASES.find((g) => g.match.test(session.query));
    let found;
    if (stage.nominatim) {
      const variants = alias ? alias.variants : [session.query];
      const settled = await Promise.allSettled(
        variants.map((v) => nominatimSearch(v, stage.nominatim)));
      const ok = settled.filter((r) => r.status === "fulfilled");
      if (!ok.length) throw settled[0].reason;
      found = ok.flatMap((r) => r.value);
    } else {
      found = await nameOverpassPlaces(session.query, alias, stage.overpassRadius);
    }
    session.stageIndex++;
    session.places = sortPlaces([...session.places, ...found]);
  }
  return session.places.length - before;
}

function renderResults(places, note) {
  state.lastResults = places;
  state.lastNote = note || null;
  const ul = $("searchResults");
  ul.innerHTML = "";
  if (note) {
    const li = document.createElement("li");
    li.className = "hint"; li.textContent = note;
    ul.append(li);
  }
  if (!places.length) {
    ul.innerHTML += "<li class='hint'>近くでは見つかりませんでした。OpenStreetMapに未登録の店は出ないことがあります。</li>";
  }
  for (const place of places) {
    const li = document.createElement("li");
    li.innerHTML = `<div class="result-main"><strong></strong><span></span></div>`;
    li.querySelector("strong").textContent = place.name;
    li.querySelector("span").textContent =
      [place.kind, `${distanceBaseLabel()}から${fmtKm(place.distanceKm)}`, place.displayName].filter(Boolean).join(" ・ ");
    const btn = document.createElement("button");
    const target = state.searchTarget;
    btn.textContent = target === "start" ? "出発地にする" : "目的地にする";
    btn.addEventListener("click", () => {
      if (target === "start") {
        state.startTouched = true; // 遅れて届いた現在地で上書きしない
        setStart({ lat: place.lat, lng: place.lng, label: place.name });
        setStatus(`出発地を「${place.name}」にしました`);
      } else {
        setDest({ lat: place.lat, lng: place.lng, label: place.name });
        setStatus(`目的地を「${place.name}」にしました。「ルートを出す」を押してください`);
      }
      map.flyTo({ center: [place.lng, place.lat], zoom: Math.max(map.getZoom(), 15), offset: visibleOffset() });
    });
    li.append(btn);
    ul.append(li);
  }
  updateMoreButton();
}

// 静的に置いた「もっと見る」ボタンの表示だけを更新する。
// disabled には決してしない（押せないボタンが残る事故の再発防止）。
// 読み込み中は文字と aria-disabled で示し、押されたら loadMoreResults が
// ステータスで状況を返す。
function updateMoreButton() {
  const session = state.searchSession;
  const btn = $("moreResultsBtn");
  btn.disabled = false;
  btn.hidden = !searchHasMore(session);
  btn.textContent = state.loadingMore ? "読み込み中…" : "もっと見る（さらに遠くの候補）";
  btn.setAttribute("aria-disabled", String(Boolean(state.loadingMore)));
  $("moreResultsEnd").hidden = !(session && !searchHasMore(session) && session.shown > SEARCH_PAGE_SIZE);
}

async function loadMoreResults() {
  const session = state.searchSession;
  // 無言で戻らない: 押したのに何も起きない、が一番分かりにくい
  if (state.loadingMore) { setStatus("候補を読み込み中です。少し待ってください"); return; }
  if (state.searching) { setStatus("検索中です。終わってから押してください"); return; }
  if (!session || !searchHasMore(session)) {
    setStatus("追加で表示できる候補はありません");
    updateMoreButton();
    return;
  }
  state.searching = true;
  state.loadingMore = true;
  const submit = $("searchForm").querySelector("button");
  submit.disabled = true;
  renderResults(session.places.slice(0, session.shown), state.lastNote); // ボタンを無効化して再描画
  try {
    if (session.shown < session.places.length) {
      session.shown = Math.min(session.places.length, session.shown + SEARCH_PAGE_SIZE);
      setStatus(`${session.shown}件表示中（距離は${distanceBaseLabel()}から近い順）`);
    } else {
      setStatus("検索範囲を広げて、さらに遠くの候補を探しています…");
      const added = await widenSearch(session);
      if (added > 0) {
        session.shown = Math.min(session.places.length, session.shown + SEARCH_PAGE_SIZE);
        setStatus(`${session.shown}件表示中（距離は${distanceBaseLabel()}から近い順）`);
      } else {
        setStatus(searchHasMore(session)
          ? "この範囲では新しい候補がありませんでした。もう一度押すとさらに広げます"
          : "これ以上遠くの候補は見つかりませんでした");
      }
    }
  } catch (err) {
    setStatus(`候補の追加取得に失敗しました（${err.message}）。時間をおいて試してください`);
  } finally {
    state.searching = false;
    state.loadingMore = false;
    submit.disabled = false;
    if (state.searchSession === session) {
      renderResults(session.places.slice(0, session.shown), state.lastNote);
    }
  }
}

// 基準点（出発地／現在地／検索先）が変わったら、検索結果の距離と並びを直す（未表示分も含め全体）
function refreshResultDistances() {
  const session = state.searchSession;
  if (!session) return;
  session.places = sortPlaces(session.places);
  renderResults(session.places.slice(0, session.shown), state.lastNote);
}
// setSearchTarget と検索先ボタンの登録は、地図初期化より前（ファイル冒頭）にある。

const RECENT_KEY = "skate-map-web:recent-categories:v1";
function renderChips() {
  let recent = [];
  try { recent = JSON.parse(localStorage.getItem(RECENT_KEY)) || []; } catch { /* ignore */ }
  const chips = [...new Set([...recent, "コンビニ", "銭湯", "公園"])].slice(0, 6);
  const box = $("categoryChips");
  box.innerHTML = "";
  for (const label of chips) {
    const btn = document.createElement("button");
    btn.type = "button"; btn.textContent = label;
    btn.addEventListener("click", () => { $("searchInput").value = label; runSearch(label); });
    box.append(btn);
  }
}
async function runSearch(query) {
  query = query.trim();
  if (!query || state.searching) return; // 連打・追い越し防止
  state.searching = true;
  const submit = $("searchForm").querySelector("button");
  submit.disabled = true;
  $("searchResults").innerHTML = "";
  state.lastResults = []; state.lastNote = null; state.searchSession = null;
  updateMoreButton(); // 前回の「もっと見る」を残さない
  setStatus(`「${query}」を検索中…`);
  try {
    let note = null;
    if (CATEGORIES[query]) {
      const recent = [query, ...(JSON.parse(localStorage.getItem(RECENT_KEY) || "[]"))].filter((v, i, a) => a.indexOf(v) === i).slice(0, 3);
      localStorage.setItem(RECENT_KEY, JSON.stringify(recent));
      renderChips();
      const { places, radiusIndex } = await categorySearch(query);
      state.searchSession = {
        type: "category", query, places, radiusIndex,
        shown: Math.min(SEARCH_PAGE_SIZE, places.length),
      };
    } else {
      const { results, alias, stages } = await nameSearch(query);
      const near = results[0];
      note = alias && (!near || near.distanceKm > 3)
        ? "近くの店舗がOpenStreetMapに未登録の可能性があります。カテゴリ「コインランドリー」でも探せます。"
        : null;
      state.searchSession = {
        type: "name", query, places: results, stages, stageIndex: 0,
        shown: Math.min(SEARCH_PAGE_SIZE, results.length),
      };
    }
    const session = state.searchSession;
    renderResults(session.places.slice(0, session.shown), note);
    setStatus(session.shown
      ? `検索結果から${state.searchTarget === "start" ? "出発地" : "目的地"}を選んでください（距離は${distanceBaseLabel()}から）`
      : searchHasMore(session)
        ? "近くでは見つかりませんでした。「もっと見る」で検索範囲を広げられます"
        : "見つかりませんでした");
  } catch (err) {
    setStatus(`検索に失敗しました（${err.message}）。時間をおいて試してください`);
  } finally {
    state.searching = false;
    submit.disabled = false;
    // 失敗時も「もっと見る」の表示を実態に合わせる（成功時は描画済み）
    updateMoreButton();
  }
}
$("searchForm").addEventListener("submit", (e) => { e.preventDefault(); runSearch($("searchInput").value); });
renderChips();

/* ---------- ルート分類（試作から移植） ---------- */
function classifyEdge(edge) {
  const roadClass = edge.road_class || "unclassified";
  const use = edge.use || "road";
  const surface = edge.surface || "paved_smooth";
  if (["steps", "escalator", "elevator", "ladder"].includes(use)) return { cls: "walk", reason: "階段" };
  if (["ferry", "rail-ferry"].includes(use)) return { cls: "walk", reason: "渡し船・フェリー" };
  if (["dirt", "gravel", "path", "impassable"].includes(surface)) return { cls: "walk", reason: "未舗装" };
  if (["motorway", "trunk", "primary", "secondary"].includes(roadClass))
    return { cls: "walk", reason: "大通り（車の交通量）" };
  if (use === "pedestrian") return { cls: "walk", reason: "歩行者専用路（混雑の推定）" };
  if (roadClass === "tertiary" || ["footway", "sidewalk", "pedestrian_crossing", "path", "parking_aisle", "driveway", "drive_through"].includes(use)
      || ["paved_rough", "compacted"].includes(surface)
      || (roadClass === "unclassified" && (edge.speed || 0) >= 40)) {
    return {
      cls: "caution",
      reason: ["footway", "sidewalk", "pedestrian_crossing", "path"].includes(use) ? "歩行者路"
        : (surface === "paved_rough" || surface === "compacted") ? "粗い路面" : null,
    };
  }
  return { cls: "skate", reason: null };
}
function poiDensity(crowd, lat, lng) {
  let count = 0;
  for (const p of crowd.poi) {
    const dy = (p.lat - lat) * 111320;
    const dx = (p.lng - lng) * 111320 * Math.cos(lat * Math.PI / 180);
    if (dx * dx + dy * dy <= 3600) count++;
  }
  return count;
}
function distanceToPolylineM(lat, lng, coords) {
  const kx = 111320 * Math.cos(lat * Math.PI / 180), ky = 111320;
  let best = Infinity;
  for (let i = 0; i + 1 < coords.length; i++) {
    const ax = (coords[i][0] - lng) * kx, ay = (coords[i][1] - lat) * ky;
    const bx = (coords[i + 1][0] - lng) * kx, by = (coords[i + 1][1] - lat) * ky;
    const dx = bx - ax, dy = by - ay, lenSq = dx * dx + dy * dy;
    const t = lenSq === 0 ? 0 : Math.max(0, Math.min(1, -(ax * dx + ay * dy) / lenSq));
    best = Math.min(best, Math.hypot(ax + t * dx, ay + t * dy));
  }
  return best;
}
// 線の長さで等分した点（頂点の数に左右されないように）
function pointsAlong(coords, fractions) {
  const kx = Math.cos(coords[0][1] * Math.PI / 180);
  const lens = coords.slice(1).map((c, i) => Math.hypot((c[0] - coords[i][0]) * kx, c[1] - coords[i][1]));
  const total = lens.reduce((a, b) => a + b, 0);
  return fractions.map((f) => {
    let rest = total * f, i = 0;
    while (i < lens.length - 1 && rest > lens[i]) rest -= lens[i++];
    const t = lens[i] ? Math.min(1, rest / lens[i]) : 0;
    return [0, 1].map((k) => coords[i][k] + (coords[i + 1][k] - coords[i][k]) * t);
  });
}
function applyCrowd(base, use, coords, crowd) {
  if (!crowd.available || base.cls === "walk") return base;
  const samples = [coords[0], coords[Math.floor(coords.length / 2)], coords[coords.length - 1]].filter(Boolean);
  const along = pointsAlong(coords, [0, 0.25, 0.5, 0.75, 1]);
  for (const street of crowd.shoppingStreets) {
    // 交差点で触れるだけの区間は除き、商店街に「沿っている」区間だけを一致にする
    const near = along.filter((c) => distanceToPolylineM(c[1], c[0], street.coords) <= 12).length;
    if (near >= 4) {
      return { cls: "walk", reason: `歩行者混雑の推定（${street.name}）` };
    }
  }
  const density = Math.max(...samples.map((c) => poiDensity(crowd, c[1], c[0])));
  if (density >= 8) return { cls: "walk", reason: "歩行者混雑の推定（店舗密度が高い）" };
  if (density >= 4) {
    if (use === "footway" || use === "sidewalk" || use === "path")
      return { cls: "walk", reason: "歩行者混雑の推定（歩行者路・店舗密度）" };
    if (base.cls === "skate") return { cls: "caution", reason: "歩行者が多めの推定（店舗密度）" };
    return { cls: base.cls, reason: base.reason || "歩行者が多めの推定（店舗密度）" };
  }
  return base;
}
async function fetchCrowdData(start, dest) {
  const centerLat = (start.lat + dest.lat) / 2, centerLng = (start.lng + dest.lng) / 2;
  const radius = Math.round(Math.max(600, Math.min(4000, haversineKm(start, dest) * 500 + 400)) / 100) * 100;
  const query = "[out:json][timeout:25];(" +
    `nwr["shop"](around:${radius},${centerLat},${centerLng});` +
    `nwr["amenity"~"restaurant|cafe|fast_food|bar|pub|bank|pharmacy|marketplace"](around:${radius},${centerLat},${centerLng});` +
    `way["highway"]["name"~"商店街|アーケード|繁華街|駅前"](around:${radius},${centerLat},${centerLng});` +
    ");out geom tags;";
  try {
    const raw = await fetchJson(OVERPASS, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ data: query }).toString(),
    });
    checkOverpass(raw);
    const poi = [], shoppingStreets = [];
    for (const el of raw.elements || []) {
      const tags = el.tags || {};
      if (tags.shop || tags.amenity) {
        if (typeof el.lat === "number") poi.push({ lat: el.lat, lng: el.lon });
        else if (el.geometry?.length) {
          poi.push({
            lat: el.geometry.reduce((a, g) => a + g.lat, 0) / el.geometry.length,
            lng: el.geometry.reduce((a, g) => a + g.lon, 0) / el.geometry.length,
          });
        }
      } else if (tags.highway && tags.name && el.geometry?.length > 1) {
        shoppingStreets.push({ name: tags.name, coords: el.geometry.map((g) => [g.lon, g.lat]) });
      }
    }
    return { available: true, poi, shoppingStreets };
  } catch {
    return { available: false, poi: [], shoppingStreets: [] };
  }
}
function decodeShape(encoded) {
  const coords = [];
  let index = 0, lat = 0, lng = 0;
  while (index < encoded.length) {
    for (let axis = 0; axis < 2; axis++) {
      let shift = 0, result = 0, byte = 0;
      do {
        byte = encoded.charCodeAt(index++) - 63;
        result |= (byte & 0x1f) << shift;
        shift += 5;
      } while (byte >= 0x20);
      const delta = result & 1 ? ~(result >> 1) : result >> 1;
      if (axis === 0) lat += delta; else lng += delta;
    }
    coords.push([lng / 1e6, lat / 1e6]);
  }
  return coords;
}
function pickName(names) {
  if (!names?.length) return null;
  return names.find((n) => /[぀-ヿ一-鿿]/.test(n)) || names.find((n) => !/^\d+$/.test(n.trim())) || null;
}
async function buildCandidate(label, costing, options, shape, crowd) {
  const trace = await postJson(`${VALHALLA}/trace_attributes`, {
    encoded_polyline: shape, costing, costing_options: { [costing]: options },
    shape_match: "map_snap", units: "kilometers",
    filters: {
      attributes: ["edge.road_class", "edge.use", "edge.surface", "edge.length",
        "edge.speed", "edge.names", "edge.begin_shape_index", "edge.end_shape_index", "shape"],
      action: "include",
    },
  });
  if (!trace.shape || !trace.edges?.length) return null;
  const points = decodeShape(trace.shape);
  if (points.length < 2) return null;
  const segments = [];
  for (const edge of trace.edges) {
    const begin = Math.max(0, Math.min(edge.begin_shape_index ?? 0, points.length - 1));
    const end = Math.max(begin, Math.min(edge.end_shape_index ?? begin, points.length - 1));
    const coords = points.slice(begin, end + 1);
    if (coords.length < 2) continue;
    const { cls, reason } = applyCrowd(classifyEdge(edge), edge.use || "road", coords, crowd);
    const name = pickName(edge.names);
    const roadClass = edge.road_class || "unclassified";
    const prev = segments[segments.length - 1];
    if (prev && prev.cls === cls && prev.name === name && prev.roadClass === roadClass && prev.reason === reason) {
      prev.lengthKm += edge.length || 0;
      prev.coords.push(...coords.slice(1));
    } else {
      segments.push({ cls, reason, name, roadClass, lengthKm: edge.length || 0, coords });
    }
  }
  if (!segments.length) return null;
  const sum = (cls) => segments.filter((s) => s.cls === cls).reduce((a, s) => a + s.lengthKm, 0);
  const skateKm = sum("skate"), cautionKm = sum("caution"), walkKm = sum("walk");
  return {
    label, segments, skateKm, cautionKm, walkKm,
    crowdKm: segments.filter((s) => s.reason?.includes("混雑")).reduce((a, s) => a + s.lengthKm, 0),
    lengthKm: skateKm + cautionKm + walkKm,
    // クルーザーの目安: 滑走12km/h・注意7km/h・歩行4.5km/h
    estMinutes: (skateKm / 12 + cautionKm / 7 + walkKm / 4.5) * 60,
  };
}
const PROFILES = [
  { label: "自転車プロファイル", costing: "bicycle", alternates: 2,
    options: { bicycle_type: "hybrid", use_roads: 0.0, use_living_streets: 1.0, avoid_bad_surfaces: 1.0 } },
  { label: "歩行プロファイル", costing: "pedestrian", alternates: 2,
    options: { use_living_streets: 1.0 } },
  { label: "最短寄り", costing: "bicycle", alternates: 1,
    options: { bicycle_type: "hybrid", use_roads: 0.0, avoid_bad_surfaces: 1.0, shortest: true } },
];

function avoidWeight() { return Number($("avoidSlider").value); }
function score(c) {
  // 回避スライダーが強いほど歩行・注意区間への罰を重くする
  const w = avoidWeight();
  return c.lengthKm + c.walkKm * (0.5 + w * 0.45) + c.cautionKm * (0.15 + w * 0.12);
}
function rankCandidates() {
  state.candidates.sort((a, b) => score(a) - score(b));
  state.selected = 0;
}
$("avoidSlider").addEventListener("input", () => {
  const v = avoidWeight();
  $("avoidValue").textContent = v <= 2 ? "弱め" : v <= 5 ? "中くらい" : v <= 8 ? "強め" : "最強";
  if (state.candidates.length) { rankCandidates(); renderCandidates(); drawSelected(); }
});

$("routeBtn").addEventListener("click", async () => {
  if (!state.dest || state.routing) return;
  const start = state.start, dest = state.dest; // 計算中に変更されても混ざらないように固定
  const stale = () => state.start !== start && moved(start, state.start) || moved(dest, state.dest);
  const straight = haversineKm(start, dest);
  if (straight < 0.03) { setStatus("出発地と目的地が近すぎます"); return; }
  if (straight > 30) { setStatus("直線30kmまでが対象です（長距離は重くなります）"); return; }
  state.routing = true;
  updateRouteBtn();
  setStatus("ルート候補を集めています…（公開サーバーなので少し時間がかかります）");
  try {
    const crowd = await fetchCrowdData(start, dest);
    let failures = 0, lastError = null;
    const note = (r) => { if (r.status === "rejected") { failures++; lastError = r.reason; } };
    const jobs = PROFILES.map(async (profile) => {
      const data = await postJson(`${VALHALLA}/route`, {
        locations: [
          { lat: start.lat, lon: start.lng },
          { lat: dest.lat, lon: dest.lng },
        ],
        costing: profile.costing,
        costing_options: { [profile.costing]: profile.options },
        alternates: profile.alternates, units: "kilometers", language: "ja-JP",
      });
      const shapes = [data.trip, ...(data.alternates || []).map((a) => a.trip)]
        .map((t) => t?.legs?.[0]?.shape).filter(Boolean);
      const built = await Promise.allSettled(
        shapes.map((s) => buildCandidate(profile.label, profile.costing, profile.options, s, crowd)));
      built.forEach(note);
      return built.filter((r) => r.status === "fulfilled").map((r) => r.value).filter(Boolean);
    });
    const settled = await Promise.allSettled(jobs);
    settled.forEach(note);
    const all = settled.filter((r) => r.status === "fulfilled").flatMap((r) => r.value);
    // ほぼ同じ経路の重複を落とす
    const unique = [];
    for (const c of all) {
      if (!unique.some((u) => Math.abs(u.lengthKm - c.lengthKm) < 0.02 &&
          Math.abs(u.walkKm - c.walkKm) < 0.02 && Math.abs(u.skateKm - c.skateKm) < 0.02)) {
        unique.push(c);
      }
    }
    if (stale()) { setStatus("出発地か目的地が変わったので、もう一度「ルートを出す」を押してください"); return; }
    if (!unique.length) throw new Error(lastError?.message || "候補が取れませんでした");
    state.candidates = unique;
    rankCandidates();
    renderCandidates();
    drawSelected();
    const notes = [];
    if (!crowd.available) notes.push("混雑推定のデータが取れず、道路種別だけで分類しています");
    else if (straight > 7.2) notes.push("長距離のため混雑推定は中間地点の周辺4kmだけです");
    if (failures) notes.push("一部の候補は取得できませんでした");
    setStatus([`候補${unique.length}件。おすすめは全長${fmtKm(state.candidates[0].lengthKm)}・歩行${fmtKm(state.candidates[0].walkKm)}です`, ...notes].join("。"));
  } catch (err) {
    setStatus(`ルート計算に失敗しました（${err.message}）。公開サーバーが混んでいる可能性があります`);
  } finally {
    state.routing = false;
    updateRouteBtn();
  }
});

function renderCandidates() {
  const box = $("candidates");
  box.innerHTML = "";
  state.candidates.forEach((c, i) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "candidate" + (i === state.selected ? " selected" : "");
    const pct = (km) => c.lengthKm ? (km / c.lengthKm * 100).toFixed(1) : 0;
    btn.innerHTML =
      `<strong>${i === 0 ? "おすすめ" : `候補${i + 1}`}</strong>（${c.label}） ` +
      `全長${fmtKm(c.lengthKm)}・約${Math.round(c.estMinutes)}分<br>` +
      `滑走${fmtKm(c.skateKm)} / 注意${fmtKm(c.cautionKm)} / 歩行${fmtKm(c.walkKm)}` +
      (c.crowdKm > 0.01 ? `（うち混雑推定${fmtKm(c.crowdKm)}）` : "") +
      `<span class="bar"><i style="width:${pct(c.skateKm)}%;background:${CLASS_COLOR.skate}"></i>` +
      `<i style="width:${pct(c.cautionKm)}%;background:${CLASS_COLOR.caution}"></i>` +
      `<i style="width:${pct(c.walkKm)}%;background:${CLASS_COLOR.walk}"></i></span>`;
    btn.addEventListener("click", () => { state.selected = i; renderCandidates(); drawSelected(); });
    box.append(btn);
  });
  const c = state.candidates[state.selected];
  const list = $("segments");
  list.innerHTML = "";
  for (const seg of c.segments) {
    const li = document.createElement("li");
    li.innerHTML = `<span class="cls-${seg.cls}">● ${CLASS_LABEL[seg.cls]}</span> `;
    li.append(document.createTextNode(
      `${seg.name || "名前のない道"} ${fmtKm(seg.lengthKm)}` + (seg.reason ? `（${seg.reason}）` : "")));
    list.append(li);
  }
  $("segmentsBox").hidden = false;
}
function drawSelected() {
  const c = state.candidates[state.selected];
  if (!c || !map.getSource("route")) return;
  map.getSource("route").setData({
    type: "FeatureCollection",
    features: c.segments.map((seg) => ({
      type: "Feature",
      properties: { color: CLASS_COLOR[seg.cls] },
      geometry: { type: "LineString", coordinates: seg.coords },
    })),
  });
  const bounds = new maplibregl.LngLatBounds();
  for (const seg of c.segments) for (const coord of seg.coords) bounds.extend(coord);
  const inset = panelInset();
  map.fitBounds(bounds, { padding: { top: 60, bottom: 40 + inset.bottom, left: 40 + inset.left, right: 50 } });
}

/* ---------- 地図だけ表示＋現在地追従 ---------- */
async function keepAwake() {
  try {
    const lock = await navigator.wakeLock?.request("screen");
    if (document.body.classList.contains("map-only")) state.wakeLock = lock;
    else lock?.release(); // 取得を待つ間に「戻る」された
  } catch { /* 非対応端末 */ }
}
// 画面ロックやアプリ切り替えで WakeLock は自動解除されるので、戻ったら取り直す
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && document.body.classList.contains("map-only")) keepAwake();
});
async function setMapOnly(on) {
  document.body.classList.toggle("map-only", on);
  $("mapTools").hidden = !on;
  map.resize();
  if (on) {
    await keepAwake();
  } else {
    state.wakeLock?.release().catch(() => {});
    state.wakeLock = null;
    setFollow(false);
  }
}
$("fullscreenBtn").addEventListener("click", () => setMapOnly(true));
$("exitFullscreenBtn").addEventListener("click", () => setMapOnly(false));

function setFollow(on) {
  state.follow = on;
  $("followBtn").textContent = `現在地追従 ${on ? "ON" : "OFF"}`;
  $("followBtn").classList.toggle("active", on);
  $("followBtn").setAttribute("aria-pressed", String(on));
  if (on && navigator.geolocation) {
    state.watchId = navigator.geolocation.watchPosition((pos) => {
      state.me = { lat: pos.coords.latitude, lng: pos.coords.longitude };
      showMe();
      map.easeTo({ center: [state.me.lng, state.me.lat] });
      updateCurrentSegment();
    }, (err) => {
      if (err.code === 1) setFollow(false); // 許可なし
      $("currentSegment").textContent = "現在地を追従できませんでした";
    }, { enableHighAccuracy: true });
  } else if (state.watchId !== null) {
    navigator.geolocation.clearWatch(state.watchId);
    state.watchId = null;
  }
}
$("followBtn").addEventListener("click", () => setFollow(!state.follow));
map.on("dragstart", () => { if (state.follow) setFollow(false); });
function updateCurrentSegment() {
  const c = state.candidates[state.selected];
  const el = $("currentSegment");
  if (!c || !state.me) { el.textContent = ""; return; }
  let best = null, bestDist = Infinity;
  for (const seg of c.segments) {
    const d = distanceToPolylineM(state.me.lat, state.me.lng, seg.coords);
    if (d < bestDist) { bestDist = d; best = seg; }
  }
  el.textContent = best && bestDist < 60
    ? `いま: ${CLASS_LABEL[best.cls]}${best.name ? `（${best.name}）` : ""}`
    : "ルートから離れています";
}

/* ---------- PWA ---------- */
if ("serviceWorker" in navigator && location.protocol.startsWith("http")) {
  // 新版が出たら通常の再読み込みで切り替わるようにする。
  // updateViaCache: "none" で sw.js 自体をHTTPキャッシュから読まない。
  const hadController = Boolean(navigator.serviceWorker.controller);
  let reloading = false;
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    // 初回登録（旧版なし）ではリロードしない。新版への交代時だけ1回だけ。
    if (!hadController || reloading) return;
    reloading = true;
    location.reload();
  });
  navigator.serviceWorker.register("sw.js", { updateViaCache: "none" })
    .then((reg) => reg.update())
    .catch(() => { /* 登録失敗でも通常表示は続く */ });
}
