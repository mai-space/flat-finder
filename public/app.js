/* global L */
// Frontend: Leaflet-Karte + Seitenleiste. Kein Build-Schritt nötig.

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const eur = (n) => (n == null ? "–" : n.toLocaleString("de-DE", { maximumFractionDigits: 0 }) + " €");

async function api(method, path, body, headers) {
  const res = await fetch(path, {
    method,
    headers: body === undefined ? headers : { "Content-Type": "application/json", ...headers },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

const WEIGHT_LABELS = {
  commute: "💼 Pendelzeit zur Arbeit",
  family: "👪 Nähe zur Familie",
  transit: "🚆 ÖPNV-Anbindung",
  station: "🚉 Bahnhof in der Nähe",
  supermarket: "🛒 Supermarkt",
  doctor: "🩺 Ärzte",
  vet: "🐾 Tierarzt",
  pharmacy: "💊 Apotheke",
  fuel: "⛽ Tankstelle",
  motorway: "🛣️ Autobahn-Anbindung",
  motorwayNoise: "🔇 Abstand zur Autobahn (Lärm)",
  park: "🌳 Park / Hundewiese",
  nature: "🌾 Felder, Wiesen & Wald",
};
const PLACE_ICONS = { work: "💼", family: "👪", other: "📍" };
const DEFAULT_POIS_ON = ["supermarket", "station", "doctor", "vet"];

let meta, state;
const map = L.map("map", { preferCanvas: true }).setView([50.9375, 6.9603], 11);
L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
  maxZoom: 19,
  attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>-Mitwirkende',
}).addTo(map);
const canvas = L.canvas({ padding: 0.3 });
// Alles auf einem Canvas (sonst blockiert das obere Canvas die Tooltips der unteren).
// Zeichenreihenfolge: Heatmap < Grünflächen < Autobahnen < ÖPNV/POIs – siehe restack().
const heatCanvas = canvas, roadCanvas = canvas, greenCanvas = canvas;

const layers = {
  region: L.layerGroup().addTo(map),
  heat: L.layerGroup(),
  transit: {},
  pois: {},
  places: L.layerGroup().addTo(map),
  listings: L.layerGroup().addTo(map),
  recs: L.layerGroup().addTo(map),
  motorways: L.layerGroup().addTo(map),
  parks: L.layerGroup().addTo(map),
  dogparks: L.layerGroup().addTo(map),
  nature: L.layerGroup(),
};
let poiData = [];
let railData = null;

// ---------- Tabs ----------
$$("#tabs button").forEach((b) =>
  b.addEventListener("click", () => {
    $$("#tabs button").forEach((x) => x.classList.toggle("active", x === b));
    $$(".tab").forEach((t) => t.classList.toggle("active", t.id === "tab-" + b.dataset.tab));
    if (b.dataset.tab === "listings") renderListings();
  }),
);

function setStatus(text, error = false) {
  const el = $("#status");
  el.textContent = text;
  el.classList.toggle("error", error);
}

// ---------- Farben ----------
function scoreColor(s) {
  const stops = [[0, [215, 25, 28]], [35, [253, 174, 97]], [55, [255, 255, 191]], [70, [166, 217, 106]], [100, [26, 150, 65]]];
  for (let i = 1; i < stops.length; i++) {
    if (s <= stops[i][0]) {
      const [a, ca] = stops[i - 1], [b, cb] = stops[i];
      const t = (s - a) / (b - a);
      return `rgb(${ca.map((c, k) => Math.round(c + (cb[k] - c) * t)).join(",")})`;
    }
  }
  return "rgb(26,150,65)";
}

// ---------- Init ----------
async function init() {
  [meta, state] = await Promise.all([api("GET", "/api/meta"), api("GET", "/api/state")]);
  drawRegion();
  buildToggles();
  buildPrefs();
  renderPlaces();
  renderUrls();
  loadListings();
  waitForData();
}

async function waitForData() {
  const m = await api("GET", "/api/meta");
  meta.data = m.data;
  if (m.data.status === "ready") {
    setStatus(`OSM-Daten: ${m.data.pois.toLocaleString("de-DE")} Orte, ${m.data.lines} Linien · ${state.listingCount} Wohnungen`);
    loadRail();
    loadMotorways();
    loadGreen();
    loadPois();
    loadListings();
  } else if (m.data.status === "error") {
    setStatus("Fehler beim Laden der OSM-Daten: " + m.data.error + " – erneuter Versuch in 30 s", true);
    setTimeout(async () => { await api("POST", "/api/region/reload").catch(() => {}); waitForData(); }, 30000);
  } else {
    setStatus("Lade OSM-Daten der Region (beim ersten Start 1–3 Minuten)…");
    setTimeout(waitForData, 3000);
  }
}

function drawRegion() {
  layers.region.clearLayers();
  L.polygon(state.region.polygon, { color: "#1d4ed8", weight: 2, dashArray: "6 6", fill: false, interactive: false }).addTo(layers.region);
}

// ---------- Layer-Schalter ----------
function buildToggles() {
  const tt = $("#transit-toggles");
  for (const [k, t] of Object.entries(meta.transitTypes)) {
    layers.transit[k] = L.layerGroup();
    if (k !== "bus") layers.transit[k].addTo(map);
    tt.insertAdjacentHTML("beforeend", `<label class="toggle"><input type="checkbox" data-transit="${k}" ${k !== "bus" ? "checked" : ""}/> <span class="swatch" style="background:${t.color}"></span> ${esc(t.label)}</label>`);
  }
  const pt = $("#poi-toggles");
  for (const [k, c] of Object.entries(meta.poiCategories)) {
    layers.pois[k] = L.layerGroup();
    if (DEFAULT_POIS_ON.includes(k)) layers.pois[k].addTo(map);
    pt.insertAdjacentHTML("beforeend", `<label class="toggle"><input type="checkbox" data-poi="${k}" ${DEFAULT_POIS_ON.includes(k) ? "checked" : ""}/> ${c.icon} ${esc(c.label)}</label>`);
  }
  tt.addEventListener("change", (e) => {
    const k = e.target.dataset.transit;
    e.target.checked ? layers.transit[k].addTo(map) : map.removeLayer(layers.transit[k]);
    if (k === "bus" && e.target.checked) loadBus();
  });
  pt.addEventListener("change", (e) => {
    const k = e.target.dataset.poi;
    e.target.checked ? layers.pois[k].addTo(map) : map.removeLayer(layers.pois[k]);
    renderPois();
  });
  $("#heat-toggle").addEventListener("change", (e) => {
    if (e.target.checked) { layers.heat.addTo(map); if (!layers.heat.getLayers().length) loadHeat(); }
    else map.removeLayer(layers.heat);
  });
  $("#heat-refresh").addEventListener("click", () => { $("#heat-toggle").checked = true; layers.heat.addTo(map); loadHeat(); });
  $("#listing-toggle").addEventListener("change", (e) => (e.target.checked ? layers.listings.addTo(map) : map.removeLayer(layers.listings)));
  for (const [id, key] of [["park-toggle", "parks"], ["dogpark-toggle", "dogparks"], ["nature-toggle", "nature"]])
    $("#" + id).addEventListener("change", (e) => { e.target.checked ? layers[key].addTo(map) : map.removeLayer(layers[key]); loadGreen(); });
  $("#motorway-toggle").addEventListener("change", (e) => (e.target.checked ? layers.motorways.addTo(map) : map.removeLayer(layers.motorways)));
  $("#region-toggle").addEventListener("change", (e) => (e.target.checked ? layers.region.addTo(map) : map.removeLayer(layers.region)));
  map.on("moveend", () => { renderPois(); loadGreen(); if (map.hasLayer(layers.transit.bus)) loadBus(); });
}

// ---------- ÖPNV ----------
function lineLayer(l) {
  const t = meta.transitTypes[l.type];
  return L.polyline(l.ways, { color: l.colour || t.color, weight: t.weight, opacity: l.type === "bus" ? 0.7 : 0.85, renderer: canvas })
    .bindTooltip(`${esc(t.label)} <b>${esc(l.ref)}</b><br>${esc(l.name)}`, { sticky: true });
}

async function loadRail() {
  try {
    railData = await api("GET", "/api/transit/rail");
    for (const k of Object.keys(layers.transit)) if (k !== "bus") layers.transit[k].clearLayers();
    // Bus/Regio zuerst, damit S/U/Tram oben liegen
    const order = { regio: 0, tram: 1, ubahn: 2, sbahn: 3 };
    for (const l of [...railData.lines].sort((a, b) => order[a.type] - order[b.type])) layers.transit[l.type]?.addLayer(lineLayer(l));
  } catch (e) {
    setStatus("ÖPNV: " + e.message, true);
  }
}

let busTimer;
function loadBus() {
  clearTimeout(busTimer);
  busTimer = setTimeout(async () => {
    if (map.getZoom() < 13) { setStatus("Buslinien: bitte weiter hineinzoomen (ab Stufe 13)."); return; }
    const b = map.getBounds();
    try {
      setStatus("Lade Buslinien…");
      const r = await api("GET", `/api/transit/bus?south=${b.getSouth()}&west=${b.getWest()}&north=${b.getNorth()}&east=${b.getEast()}`);
      layers.transit.bus.clearLayers();
      for (const l of r.lines) layers.transit.bus.addLayer(lineLayer(l));
      setStatus(`${r.lines.length} Buslinien im Ausschnitt`);
    } catch (e) {
      setStatus("Buslinien: " + e.message, true);
    }
  }, 600);
}

// ---------- Autobahnen ----------
async function loadMotorways() {
  try {
    const mws = await api("GET", "/api/roads/motorways");
    layers.motorways.clearLayers();
    for (const m of mws) {
      const tip = `🛣️ <b>${esc(m.ref)}</b>${m.name && m.name !== m.ref ? `<br>${esc(m.name)}` : ""}`;
      // weißer Rand + blaue Füllung wie auf Autobahnschildern
      L.polyline(m.ways, { color: "#fff", weight: 7, opacity: 0.9, renderer: roadCanvas, interactive: false }).addTo(layers.motorways);
      L.polyline(m.ways, { color: "#2a6ebb", weight: 4, opacity: 0.95, renderer: roadCanvas }).bindTooltip(tip, { sticky: true }).addTo(layers.motorways);
    }
    restack();
  } catch (e) {
    setStatus("Autobahnen: " + e.message, true);
  }
}

/** Ordnet Ebenen: jeder bringToBack()-Aufruf landet unter dem vorherigen → oben zuerst aufrufen. */
function restack() {
  // innerhalb einer Gruppe rückwärts, damit deren eigene Reihenfolge (z.B. Rand unter Linie) erhalten bleibt
  const back = (g) => g.getLayers().reverse().forEach((l) => l.bringToBack && map.hasLayer(l) && l.bringToBack());
  back(layers.motorways);
  back(layers.dogparks); back(layers.parks); back(layers.nature);
  back(layers.heat);
}

// Wird eine Ebene (wieder) eingeblendet, landet sie oben → Reihenfolge danach wiederherstellen
let restackPending = null;
map.on("layeradd", () => {
  restackPending ||= setTimeout(() => { restackPending = null; restack(); }, 50);
});

// ---------- Grünflächen ----------
const GREEN_STYLE = {
  park: { color: "#2e8b3a", fillColor: "#3cb44b", fillOpacity: 0.35 },
  dog_park: { color: "#8b6508", fillColor: "#b8860b", fillOpacity: 0.55 },
  nature: { color: "#6b8e23", fillColor: "#9acd32", fillOpacity: 0.25 },
};
let greenTimer;
function loadGreen() {
  clearTimeout(greenTimer);
  greenTimer = setTimeout(async () => {
    if (meta.data?.status !== "ready") return;
    const kinds = [];
    if (map.hasLayer(layers.parks)) kinds.push("park");
    if (map.hasLayer(layers.dogparks)) kinds.push("dog_park");
    if (map.hasLayer(layers.nature) && map.getZoom() >= 12) kinds.push("nature");
    for (const k of ["parks", "dogparks", "nature"]) layers[k].clearLayers();
    if (!kinds.length || map.getZoom() < 11) return;
    const b = map.getBounds().pad(0.2);
    try {
      const areas = await api("GET", `/api/green?kinds=${kinds}&south=${b.getSouth()}&west=${b.getWest()}&north=${b.getNorth()}&east=${b.getEast()}`);
      for (const g of areas) {
        const layer = g.kind === "park" ? layers.parks : g.kind === "dog_park" ? layers.dogparks : layers.nature;
        const tip = `${g.kind === "dog_park" ? "🐕" : g.kind === "park" ? "🌳" : "🌾"} ${esc(g.name || g.sub)}${g.name ? ` <span class="meta">(${esc(g.sub)})</span>` : ""}`;
        if (g.ways.length === 1 && g.ways[0].length === 1) {
          L.circleMarker(g.ways[0][0], { radius: 7, ...GREEN_STYLE[g.kind], weight: 2, renderer: greenCanvas }).bindTooltip(tip).addTo(layer);
        } else {
          L.polygon(g.ways, { ...GREEN_STYLE[g.kind], weight: 1, renderer: greenCanvas }).bindTooltip(tip, { sticky: true }).addTo(layer);
        }
      }
      restack();
    } catch (e) {
      setStatus("Grünflächen: " + e.message, true);
    }
  }, 400);
}

// ---------- POIs ----------
async function loadPois() {
  poiData = await api("GET", "/api/pois");
  renderPois();
}

function renderPois() {
  const b = map.getBounds().pad(0.2);
  const z = map.getZoom();
  for (const [cat, layer] of Object.entries(layers.pois)) {
    layer.clearLayers();
    if (!map.hasLayer(layer)) continue;
    // dichte Kategorien erst bei höherem Zoom
    const minZoom = { bus_stop: 15, tram_stop: 13, doctor: 12, pharmacy: 12 }[cat] || 10;
    if (z < minZoom) continue;
    const c = meta.poiCategories[cat];
    for (const p of poiData) {
      if (p.cat !== cat || !b.contains([p.lat, p.lon])) continue;
      L.circleMarker([p.lat, p.lon], { radius: z >= 15 ? 6 : 4, color: "#fff", weight: 1, fillColor: c.color, fillOpacity: 0.95, renderer: canvas })
        .bindPopup(`<div class="popup"><h4>${c.icon} ${esc(p.name)}</h4>${p.speciality ? `<div class="meta">${esc(p.speciality)}</div>` : ""}${p.street ? `<div>${esc(p.street)}${p.city ? ", " + esc(p.city) : ""}</div>` : ""}${p.opening_hours ? `<div class="meta">🕒 ${esc(p.opening_hours)}</div>` : ""}</div>`)
        .addTo(layer);
    }
  }
}

// ---------- Heatmap ----------
async function loadHeat() {
  setStatus("Berechne Wohnort-Scores…");
  try {
    const g = await api("POST", "/api/score/grid", { step: 750, top: 8 });
    layers.heat.clearLayers();
    for (const c of g.cells) {
      L.rectangle([[c.lat - g.dLat / 2, c.lon - g.dLon / 2], [c.lat + g.dLat / 2, c.lon + g.dLon / 2]], {
        stroke: false, fillColor: scoreColor(c.score), fillOpacity: 0.45, renderer: heatCanvas, interactive: false,
      }).addTo(layers.heat);
    }
    restack();
    renderTopAreas(g.top);
    setStatus(`${g.cells.length} Rasterzellen bewertet`);
  } catch (e) {
    setStatus("Heatmap: " + e.message, true);
  }
}

async function renderTopAreas(top) {
  const el = $("#top-areas");
  el.innerHTML = `<h3>Beste Gebiete</h3><ul class="list">${top.map((c, i) => `<li class="clickable area-item" data-lat="${c.lat}" data-lon="${c.lon}"><span>#${i + 1} <span id="area-${i}">${c.lat.toFixed(3)}, ${c.lon.toFixed(3)}</span></span><span class="badge" style="background:${scoreColor(c.score)};color:#000">${c.score}</span></li>`).join("")}</ul>`;
  $$("li", el).forEach((li) => li.addEventListener("click", () => { map.setView([+li.dataset.lat, +li.dataset.lon], 14); showPointScore(+li.dataset.lat, +li.dataset.lon); }));
  for (const [i, c] of top.entries()) {
    try {
      const r = await api("GET", `/api/reverse?lat=${c.lat}&lon=${c.lon}`);
      const span = $(`#area-${i}`);
      if (span) span.textContent = [r.suburb, r.city].filter(Boolean).join(", ") || span.textContent;
    } catch { /* offline */ }
  }
}

const legend = L.control({ position: "bottomright" });
legend.onAdd = () => {
  const d = L.DomUtil.create("div", "legend");
  d.innerHTML = `<div>Wohnort-Score</div><div class="bar"></div><div style="display:flex;justify-content:space-between"><span>0</span><span>50</span><span>100</span></div>`;
  return d;
};
legend.addTo(map);

// ---------- Punkt-Bewertung ----------
function scorePopupHtml(s, title = "Standort-Bewertung") {
  const parts = Object.entries(s.parts).map(([k, v]) => `<tr><td>${WEIGHT_LABELS[k] || k}</td><td><b>${v}</b></td></tr>`).join("");
  const near = Object.entries(s.nearest).filter(([, v]) => v).map(([k, v]) => `<tr><td>${meta.poiCategories[k]?.icon || ""} ${esc(v.name)}</td><td>${v.distance} m</td></tr>`).join("");
  const trips = [...s.commute, ...s.family].map((c) => `<tr><td>→ ${esc(c.name)}</td><td>~${c.minutes} min (${{ transit: "ÖPNV", car: "Auto", bike: "Rad" }[c.mode]})</td></tr>`).join("");
  return `<div class="popup"><h4>${esc(title)}: <span class="badge" style="background:${scoreColor(s.score)};color:#000">${s.score}</span></h4>
    <table>${trips}${parts}</table>
    ${s.green ? `<div class="meta">${[["🌳", s.green.park], ["🐕", s.green.dogPark], ["🌾", s.green.nature]].filter(([, g]) => g).map(([i, g]) => `${i} ${esc(g.name)}: ${g.distance} m`).join(" · ")}</div>` : ""}
    ${s.motorway ? `<div class="meta">🛣️ ${s.motorway.nearestAccess ? `Auffahrt ${esc(s.motorway.nearestAccess.name)}: ${(s.motorway.nearestAccess.distance / 1000).toFixed(1)} km` : "keine Auffahrt in der Nähe"}${s.motorway.nearestMotorway ? ` · ${esc(s.motorway.nearestMotorway.ref)} in ${s.motorway.nearestMotorway.distance} m` : ""}</div>` : ""}
    <div class="meta">ÖPNV: ${s.transit.railLines.slice(0, 12).map(esc).join(", ") || "keine Schiene im 800 m Umkreis"}${s.transit.busStops ? ` · ${s.transit.busStops} Bushalte` : ""}</div>
    <table>${near}</table><div class="meta">Fahrzeiten sind Schätzungen (Luftlinie).</div></div>`;
}

async function showPointScore(lat, lon) {
  if (meta.data?.status !== "ready") return;
  try {
    const s = await api("GET", `/api/score/point?lat=${lat}&lon=${lon}`);
    L.popup({ maxWidth: 340 }).setLatLng([lat, lon]).setContent(scorePopupHtml(s)).openOn(map);
  } catch (e) {
    setStatus(e.message, true);
  }
}
map.on("click", (e) => showPointScore(e.latlng.lat, e.latlng.lng));
map.on("contextmenu", (e) => {
  const { lat, lng } = e.latlng;
  const html = `<div class="popup"><b>Als Ort übernehmen</b><br>
    <input id="ctx-name" placeholder="Name" style="margin:4px 0"/>
    <div class="row"><button data-k="work">💼 Arbeit</button><button data-k="family">👪 Familie</button></div></div>`;
  const p = L.popup().setLatLng(e.latlng).setContent(html).openOn(map);
  setTimeout(() => $$(".leaflet-popup button[data-k]").forEach((b) => b.addEventListener("click", async () => {
    await api("POST", "/api/places", { kind: b.dataset.k, name: $("#ctx-name").value || (b.dataset.k === "work" ? "Arbeit" : "Familie"), lat, lon: lng });
    map.closePopup(p);
    await refreshState();
    renderPlaces();
  })), 0);
});

// ---------- Orte ----------
async function refreshState() {
  state = await api("GET", "/api/state");
}

function renderPlaces() {
  layers.places.clearLayers();
  $("#place-list").innerHTML = state.places.map((p) => `<li>
    <div class="row" style="align-items:center"><span>${PLACE_ICONS[p.kind]} <b>${esc(p.name)}</b></span>
    <select data-id="${p.id}" data-f="mode" style="flex:0 0 90px">${["transit", "car", "bike"].map((m) => `<option value="${m}" ${p.mode === m ? "selected" : ""}>${{ transit: "ÖPNV", car: "Auto", bike: "Rad" }[m]}</option>`).join("")}</select>
    <input data-id="${p.id}" data-f="weight" type="number" min="1" max="5" value="${p.weight}" style="flex:0 0 52px" title="Wichtigkeit"/>
    <button class="x" data-del="${p.id}" title="Entfernen">✕</button></div>
    <div class="meta">${esc(p.address || `${p.lat.toFixed(4)}, ${p.lon.toFixed(4)}`)}</div></li>`).join("") || `<li class="meta">Noch keine Orte – füge deine Arbeitsstätte(n) und Familie hinzu.</li>`;
  for (const p of state.places) {
    L.marker([p.lat, p.lon], { icon: L.divIcon({ className: "place-icon", html: PLACE_ICONS[p.kind], iconSize: [26, 26], iconAnchor: [13, 13] }) })
      .bindTooltip(esc(p.name)).addTo(layers.places);
  }
}
$("#place-list").addEventListener("click", async (e) => {
  const id = e.target.dataset.del;
  if (!id) return;
  await api("DELETE", `/api/places/${id}`);
  await refreshState();
  renderPlaces();
  invalidateScores();
});
$("#place-list").addEventListener("change", async (e) => {
  const { id, f } = e.target.dataset;
  if (!id) return;
  await api("PATCH", `/api/places/${id}`, { [f]: f === "weight" ? +e.target.value : e.target.value });
  await refreshState();
  invalidateScores();
});
$("#place-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const fd = Object.fromEntries(new FormData(e.target));
  const btn = $("button", e.target);
  btn.disabled = true;
  try {
    const p = await api("POST", "/api/places", fd);
    e.target.reset();
    await refreshState();
    renderPlaces();
    map.setView([p.lat, p.lon], 13);
    invalidateScores();
  } catch (err) {
    alert(err.message);
  } finally {
    btn.disabled = false;
  }
});

function invalidateScores() {
  layers.heat.clearLayers();
  if ($("#heat-toggle").checked) loadHeat();
  loadListings();
}

// ---------- Anforderungen ----------
function buildPrefs() {
  const sel = $("#filter-form select[name=maxEnergyClass]");
  for (const c of meta.energyClasses) sel.insertAdjacentHTML("beforeend", `<option value="${c}">${c} oder besser</option>`);
  const ff = $("#filter-form");
  for (const [k, v] of Object.entries(state.filters)) if (ff.elements[k]) ff.elements[k].value = v ?? "";
  $("#weight-form").innerHTML = Object.entries(WEIGHT_LABELS).map(([k, label]) => `<label class="toggle" style="justify-content:space-between">${label}
      <span style="display:flex;gap:6px;align-items:center"><input type="range" name="${k}" min="0" max="5" step="1" value="${state.weights[k] ?? 0}" style="width:120px"/><output>${state.weights[k] ?? 0}</output></span></label>`).join("");
  $("#weight-form").addEventListener("input", (e) => { if (e.target.type === "range") e.target.nextElementSibling.textContent = e.target.value; });
}
$("#save-prefs").addEventListener("click", async () => {
  const ff = $("#filter-form").elements;
  const num = (v) => (v === "" ? null : Number(v));
  const filters = { maxWarmRent: num(ff.maxWarmRent.value), minArea: num(ff.minArea.value), minRooms: num(ff.minRooms.value), maxRooms: num(ff.maxRooms.value), maxEnergyClass: ff.maxEnergyClass.value || null };
  const weights = Object.fromEntries($$("#weight-form input[type=range]").map((i) => [i.name, +i.value]));
  state = await api("PATCH", "/api/state", { filters, weights });
  setStatus("Gespeichert");
  invalidateScores();
});

// ---------- Wohnungen ----------
let listings = [];
async function loadListings() {
  const sort = $("#listing-sort").value;
  const all = $("#listing-all").checked ? "&all=1" : "";
  try {
    listings = await api("GET", `/api/listings?sort=${sort}${all}`);
  } catch { listings = []; }
  drawListings();
  renderListings();
}
$("#listing-sort").addEventListener("change", loadListings);
$("#listing-all").addEventListener("change", loadListings);

function listingPopup(l) {
  const commute = (l.commute || []).map((c) => `${esc(c.name)}: ~${c.minutes} min`).join(" · ");
  return `<div class="popup">${l.image ? `<img src="${esc(l.image)}" style="width:100%;max-height:150px;object-fit:cover;border-radius:4px" referrerpolicy="no-referrer"/>` : ""}
    <h4>${esc(l.title)}</h4>
    <div><span class="price">${eur(l.warmRent)} warm</span> ${l.warmRentEstimated ? '<span class="est">(geschätzt)</span>' : ""} · kalt ${eur(l.coldRent)}</div>
    <div>${l.rooms ?? "?"} Zi. · ${l.area ?? "?"} m² · Energieklasse ${esc(l.energyClass || "k.A.")}</div>
    <div class="meta">${esc(l.address || "")}${l.geocoded ? " (Lage ungefähr)" : ""}</div>
    ${l.locationScore != null ? `<div>Lage-Score: <span class="badge" style="background:${scoreColor(l.locationScore)};color:#000">${l.locationScore}</span></div>` : ""}
    ${commute ? `<div class="meta">${commute}</div>` : ""}
    ${l.url ? `<a href="${esc(l.url)}" target="_blank" rel="noopener">Zum Inserat (${esc(l.source)}) ↗</a>` : ""}</div>`;
}

function drawListings() {
  layers.listings.clearLayers();
  for (const l of listings) {
    if (l.lat == null) continue;
    const color = l.locationScore != null ? scoreColor(l.locationScore) : "#888";
    L.marker([l.lat, l.lon], {
      icon: L.divIcon({ className: "", html: `<div style="background:${color};border:2px solid #222;border-radius:6px;padding:1px 4px;font-size:11px;font-weight:700;white-space:nowrap">${Math.round((l.warmRent || 0) / 10) * 10}€</div>`, iconSize: null }),
    }).bindPopup(listingPopup(l), { maxWidth: 300 }).addTo(layers.listings);
  }
}

function renderListings() {
  $("#listing-count").textContent = `${listings.length} Wohnungen passen zu deinen Anforderungen`;
  $("#listing-list").innerHTML = listings.slice(0, 200).map((l, i) => `<li class="clickable" data-i="${i}">
    <div class="listing-title">${esc(l.title)}</div>
    <div><span class="price">${eur(l.warmRent)}</span> ${l.warmRentEstimated ? '<span class="est">warm geschätzt</span>' : "warm"} · ${l.rooms ?? "?"} Zi. · ${l.area ?? "?"} m² · EK ${esc(l.energyClass || "–")}
    ${l.locationScore != null ? `<span class="badge" style="background:${scoreColor(l.locationScore)};color:#000;float:right">${l.locationScore}</span>` : ""}</div>
    <div class="meta">${esc(l.address || "")} · ${esc(l.source)}</div></li>`).join("");
}
$("#listing-list").addEventListener("click", (e) => {
  const li = e.target.closest("li[data-i]");
  if (!li) return;
  const l = listings[+li.dataset.i];
  if (l.lat != null) {
    map.setView([l.lat, l.lon], 15);
    L.popup({ maxWidth: 300 }).setLatLng([l.lat, l.lon]).setContent(listingPopup(l)).openOn(map);
  } else if (l.url) window.open(l.url, "_blank");
});

async function withBusy(btn, fn) {
  btn.disabled = true;
  try { await fn(); } catch (e) { alert(e.message); } finally { btn.disabled = false; }
}
function crawlReport(r) {
  const parts = [`${r.found} gefunden, ${r.added} neu, ${r.total} gesamt`];
  if (r.errors?.length) parts.push(r.errors.join(" "));
  if (r.blocked) parts.push("→ Tipp: Seite im Browser speichern und unten als HTML importieren.");
  return parts.join("\n");
}
$("#crawl-btn").addEventListener("click", (e) => withBusy(e.target, async () => {
  const url = $("#crawl-url").value.trim();
  if (!url) return;
  setStatus("Rufe Wohnungen ab…");
  const r = await api("POST", "/api/listings/crawl", { url, maxPages: +$("#crawl-pages").value });
  setStatus(crawlReport(r).split("\n")[0], r.blocked);
  alert(crawlReport(r));
  loadListings();
}));
$("#crawl-all-btn").addEventListener("click", (e) => withBusy(e.target, async () => {
  setStatus("Rufe alle gemerkten Suchen ab…");
  const r = await api("POST", "/api/listings/crawl", { maxPages: +$("#crawl-pages").value });
  alert(r.results.map((x) => `${x.url}\n${x.error || crawlReport(x)}`).join("\n\n") || "Keine URLs gemerkt.");
  loadListings();
}));
$("#save-url-btn").addEventListener("click", async () => {
  const url = $("#crawl-url").value.trim();
  if (!/immobilienscout24|immowelt/.test(url)) return alert("Bitte eine ImmoScout24- oder Immowelt-Such-URL eingeben.");
  const source = /immobilienscout24/.test(url) ? "immoscout" : "immowelt";
  state = await api("PATCH", "/api/state", { searchUrls: [...state.searchUrls.filter((s) => s.url !== url), { id: Date.now().toString(36), source, url }] });
  renderUrls();
});
function renderUrls() {
  $("#url-list").innerHTML = state.searchUrls.map((s) => `<li><span>${esc(s.source)}: ${esc(s.url.slice(0, 80))}…</span><button class="x" data-url="${esc(s.id)}">✕</button></li>`).join("");
}
$("#url-list").addEventListener("click", async (e) => {
  const id = e.target.dataset.url;
  if (!id) return;
  state = await api("PATCH", "/api/state", { searchUrls: state.searchUrls.filter((s) => s.id !== id) });
  renderUrls();
});
$("#import-file").addEventListener("change", async (e) => {
  let msg = [];
  for (const f of e.target.files) {
    const r = await api("POST", "/api/listings/import", await f.text(), { "Content-Type": "text/html" }).catch((err) => ({ error: err.message }));
    msg.push(`${f.name}: ${r.error || `${r.found} gefunden, ${r.added} neu`}`);
  }
  e.target.value = "";
  alert(msg.join("\n"));
  loadListings();
});
$("#demo-btn").addEventListener("click", async () => { await api("POST", "/api/listings/demo"); loadListings(); });
$("#clear-demo-btn").addEventListener("click", async () => { await api("DELETE", "/api/listings?source=demo"); loadListings(); });

// ---------- KI-Agent ----------
function md(text) {
  const lines = esc(text).split("\n");
  let html = "", inList = false;
  const inline = (s) => s
    .replace(/\*\*(.+?)\*\*/g, "<b>$1</b>")
    .replace(/(^|[^*])\*(?!\s)(.+?)\*/g, "$1<i>$2</i>")
    .replace(/`(.+?)`/g, "<code>$1</code>")
    .replace(/\[(.+?)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
  for (const line of lines) {
    const li = line.match(/^\s*(?:[-*]|\d+\.)\s+(.*)/);
    if (li) { if (!inList) { html += "<ul>"; inList = true; } html += `<li>${inline(li[1])}</li>`; continue; }
    if (inList) { html += "</ul>"; inList = false; }
    const h = line.match(/^(#{1,4})\s+(.*)/);
    if (h) html += `<h${h[1].length + 1}>${inline(h[2])}</h${h[1].length + 1}>`;
    else if (line.trim() === "---") html += "<hr>";
    else if (line.trim()) html += `<p>${inline(line)}</p>`;
  }
  return html + (inList ? "</ul>" : "");
}

const TOOL_LABELS = {
  get_user_profile: "Lese Profil",
  get_top_areas: "Bewerte Region",
  inspect_location: "Prüfe Standort",
  search_listings: "Durchsuche Wohnungen",
  mark_recommendation: "Markiere Empfehlung",
};

function drawRecommendations(recs) {
  layers.recs.clearLayers();
  const ids = new Set(recs.flatMap((r) => r.listing_ids || []));
  for (const r of recs) {
    L.circle([r.lat, r.lon], { radius: r.radius_m, color: "#1d4ed8", weight: 3, fillOpacity: 0.08 }).bindPopup(`<b>#${r.rank} ${esc(r.title)}</b><br>${esc(r.reason)}`).addTo(layers.recs);
    L.marker([r.lat, r.lon], { icon: L.divIcon({ className: "", html: `<span class="rec-label">#${r.rank} ${esc(r.title)}</span>`, iconSize: null }) }).addTo(layers.recs);
  }
  if (recs.length) map.fitBounds(L.featureGroup(layers.recs.getLayers().filter((l) => l instanceof L.Circle)).getBounds().pad(0.2));
  return ids;
}

$("#agent-btn").addEventListener("click", (e) => withBusy(e.target, async () => {
  const log = $("#agent-log");
  log.innerHTML = "<div>⏳ Agent startet…</div>";
  $("#agent-out").innerHTML = "";
  const res = await fetch("/api/agent", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ message: $("#agent-msg").value }) });
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      const ev = JSON.parse(line);
      if (ev.type === "tool") {
        const detail = ev.name === "mark_recommendation" ? `: ${ev.input.title}` : ev.name === "inspect_location" ? ` (${(+ev.input.lat).toFixed(3)}, ${(+ev.input.lon).toFixed(3)})` : "";
        log.insertAdjacentHTML("beforeend", `<div>🔧 ${esc(TOOL_LABELS[ev.name] || ev.name)}${esc(detail)}</div>`);
      } else if (ev.type === "done") {
        log.insertAdjacentHTML("beforeend", "<div>✅ fertig</div>");
        $("#agent-out").innerHTML = md(ev.text);
        drawRecommendations(ev.recommendations || []);
      } else if (ev.type === "error") {
        log.insertAdjacentHTML("beforeend", `<div style="color:#b3261e">❌ ${esc(ev.error)}</div>`);
      }
    }
  }
}));

init().catch((e) => setStatus("Start fehlgeschlagen: " + e.message, true));
