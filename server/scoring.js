// Standort-Bewertung: Für einen Punkt (oder ein Raster über die Region) wird ein
// Score 0–100 aus Nähe zu Einrichtungen, ÖPNV-Anbindung und Fahrzeit zu eigenen Orten berechnet.
import { distance, pointInPolygon } from "./geo.js";
import { regionData } from "./regiondata.js";
import { getState, DEFAULT_STATE } from "./store.js";

// gut = volle Punkte bis zu dieser Distanz (m), schlecht = 0 Punkte ab dieser Distanz
const AMENITY_RANGES = {
  supermarket: [300, 1500],
  doctor: [400, 2000],
  vet: [800, 5000],
  pharmacy: [400, 2000],
  fuel: [800, 5000],
  station: [500, 2500], // Bahnhof / S-Bahn-Halt
};

const MODE_WEIGHT = { sbahn: 1.0, ubahn: 0.9, regio: 0.9, tram: 0.7, bus: 0.25 };

const clamp01 = (x) => Math.max(0, Math.min(1, x));
const linear = (d, good, bad) => (d == null ? 0 : clamp01(1 - (d - good) / (bad - good)));

/** Bewertet die ÖPNV-Anbindung: Schienenlinien im 800-m-Umkreis + Bushalte im 400-m-Umkreis. */
export function transitAt(lat, lon) {
  const idx = regionData().index;
  const railStops = idx.railstop ? idx.railstop.within(lat, lon, 800) : [];
  const lines = new Map();
  for (const s of railStops) {
    for (const l of s.lines) {
      const type = l.split(":")[0];
      // nähere Halte zählen mehr
      const v = (MODE_WEIGHT[type] || 0.5) * (s.distance < 400 ? 1 : 0.7);
      lines.set(l, Math.max(lines.get(l) || 0, v));
    }
  }
  const busStops = idx.bus_stop ? idx.bus_stop.within(lat, lon, 400) : [];
  const busValue = Math.min(busStops.length, 6) * MODE_WEIGHT.bus;
  const total = [...lines.values()].reduce((a, b) => a + b, 0) + busValue;
  return {
    score: clamp01(1 - Math.exp(-total / 2.2)),
    railLines: [...lines.keys()].map((l) => l.replace(":", " ")).sort(),
    busStops: busStops.length,
    nearestRailStop: railStops[0]?.distance ?? null,
  };
}

/**
 * Grobe Reisezeit-Schätzung in Minuten (Luftlinie × Umwegfaktor / Geschwindigkeit + Zugangszeit).
 * Ohne externe Routing-API – bewusst eine Näherung.
 */
export function estimateTravel(lat, lon, place) {
  const d = distance(lat, lon, place.lat, place.lon) / 1000; // km
  const mode = place.mode || "transit";
  if (mode === "car") return carMinutes(lat, lon, place.lat, place.lon);
  if (mode === "bike") return Math.round(2 + (d * 1.25) / 16 * 60);
  // ÖPNV: Variante A = nur Bus/Fußweg, Variante B = Zubringer zur Schiene + Bahnfahrt. Die schnellere zählt.
  const busOnly = 10 + (d * 1.3) / 17 * 60;
  const idx = regionData().index.railstop;
  const railA = idx?.nearest(lat, lon, 6000);
  const railB = idx?.nearest(place.lat, place.lon, 6000);
  if (!railA || !railB) return Math.round(busOnly);
  // bis 1,2 km zu Fuß (80 m/min), darüber Zubringerbus (~250 m/min + 5 min Warten)
  const access = (m) => (m <= 1200 ? m / 80 : m / 250 + 5);
  const railKm = distance(railA.lat, railA.lon, railB.lat, railB.lon) / 1000;
  const viaRail = access(railA.distance) + access(railB.distance) + 6 + (railKm * 1.2) / 42 * 60;
  return Math.round(Math.min(busOnly, viaRail));
}

/**
 * Auto: schnellere Variante aus Stadtverkehr (~28 km/h) oder
 * Anfahrt zur nächsten Auffahrt → Autobahn (~85 km/h) → Abfahrt → Ziel.
 */
export function carMinutes(lat, lon, lat2, lon2) {
  const d = distance(lat, lon, lat2, lon2) / 1000;
  const urban = 4 + (d * 1.35) / 28 * 60;
  const idx = regionData().index.motorway_access;
  const a = idx?.nearest(lat, lon, 15000);
  const b = idx?.nearest(lat2, lon2, 15000);
  if (!a || !b || a.id === b.id) return Math.round(urban);
  const local = (m) => ((m / 1000) * 1.35) / 30 * 60;
  const mwKm = distance(a.lat, a.lon, b.lat, b.lon) / 1000;
  const viaMotorway = 4 + local(a.distance) + local(b.distance) + (mwKm * 1.15) / 85 * 60;
  return Math.round(Math.min(urban, viaMotorway));
}

function commuteScore(lat, lon, places, kind, good, bad) {
  const rel = places.filter((p) => p.kind === kind && p.lat != null);
  if (!rel.length) return null;
  let sum = 0, wsum = 0;
  const details = [];
  for (const p of rel) {
    const min = estimateTravel(lat, lon, p);
    const w = p.weight || 3;
    sum += w * linear(min, good, bad);
    wsum += w;
    details.push({ name: p.name, minutes: min, mode: p.mode || "transit" });
  }
  return { score: sum / wsum, details };
}

/** Vollständige Bewertung eines Punkts. */
export function scorePoint(lat, lon, opts = {}) {
  const st = getState();
  const weights = { ...DEFAULT_STATE.weights, ...st.weights, ...(opts.weights || {}) };
  const places = opts.places || st.places;
  const idx = regionData().index;
  const parts = {};
  const nearest = {};

  for (const [cat, [good, bad]] of Object.entries(AMENITY_RANGES)) {
    const n = idx[cat]?.nearest(lat, lon, bad * 2);
    nearest[cat] = n ? { name: n.name, distance: n.distance } : null;
    parts[cat] = linear(n?.distance, good, bad);
  }
  // Ärzte: Vielfalt zählt mit (Anzahl Praxen im 1-km-Umkreis)
  const docCount = idx.doctor ? idx.doctor.within(lat, lon, 1000).length : 0;
  parts.doctor = clamp01(0.6 * parts.doctor + 0.4 * Math.min(docCount, 10) / 10);

  const transit = transitAt(lat, lon);
  parts.transit = transit.score;

  // Grünflächen für den Hund: Park/Hundewiese in Laufweite + Feld/Wiese/Wald für lange Runden
  let green = null;
  if (idx.park_edge?.size || idx.nature_edge?.size) {
    const park = idx.park_edge?.nearest(lat, lon, 4000);
    const dog = idx.dog_park?.nearest(lat, lon, 6000);
    const nature = idx.nature_edge?.nearest(lat, lon, 6000);
    const parkScore = linear(park?.distance, 200, 1200);
    parts.park = idx.dog_park?.size ? clamp01(0.75 * parkScore + 0.25 * linear(dog?.distance, 500, 3000)) : parkScore;
    parts.nature = linear(nature?.distance, 300, 2000);
    const fmt = (p) => (p ? { name: p.name || p.sub, type: p.sub, distance: p.distance } : null);
    green = { park: fmt(park), dogPark: fmt(dog), nature: fmt(nature) };
  }

  // Autobahn: Anbindung (nächste Auffahrt) und Lärm (Abstand zur Fahrbahn)
  let motorway = null;
  if (idx.motorway_access?.size) {
    const acc = idx.motorway_access.nearest(lat, lon, 20000);
    parts.motorway = linear(acc?.distance, 2000, 10000);
    motorway = { nearestAccess: acc ? { name: acc.name, distance: acc.distance } : null };
  }
  if (idx.motorway_line?.size) {
    const line = idx.motorway_line.nearest(lat, lon, 2000);
    parts.motorwayNoise = line ? linear(-line.distance, -600, -150) : 1; // ≤150 m = 0, ≥600 m = voll
    motorway = { ...motorway, nearestMotorway: line ? { ref: line.ref, distance: line.distance } : null };
  }

  const commute = commuteScore(lat, lon, places, "work", 15, 60);
  const family = commuteScore(lat, lon, places, "family", 10, 60);
  if (commute) parts.commute = commute.score;
  if (family) parts.family = family.score;

  let sum = 0, wsum = 0;
  for (const [k, v] of Object.entries(parts)) {
    const w = weights[k] ?? 0;
    sum += w * v;
    wsum += w;
  }
  const score = wsum ? Math.round((sum / wsum) * 100) : 0;
  return {
    lat,
    lon,
    score,
    parts: Object.fromEntries(Object.entries(parts).map(([k, v]) => [k, Math.round(v * 100)])),
    nearest,
    doctorsWithin1km: docCount,
    transit,
    motorway,
    green,
    commute: commute?.details || [],
    family: family?.details || [],
  };
}

/** Raster über die Suchregion. step in Metern. Gibt kompakte Zellen zurück. */
export function scoreGrid({ step = 750, weights, places } = {}) {
  const st = getState();
  const poly = st.region.polygon;
  const lats = poly.map((p) => p[0]), lons = poly.map((p) => p[1]);
  const s = Math.min(...lats), n = Math.max(...lats), w = Math.min(...lons), e = Math.max(...lons);
  const dLat = step / 111320;
  const dLon = step / (111320 * Math.cos((((s + n) / 2) * Math.PI) / 180));
  const cells = [];
  for (let lat = s + dLat / 2; lat < n; lat += dLat)
    for (let lon = w + dLon / 2; lon < e; lon += dLon) {
      if (!pointInPolygon(lat, lon, poly)) continue;
      const r = scorePoint(lat, lon, { weights, places });
      cells.push({ lat: +lat.toFixed(5), lon: +lon.toFixed(5), score: r.score, parts: r.parts });
    }
  return { step, dLat, dLon, cells };
}

/** Beste Gebiete: Top-Zellen, die mindestens minDist voneinander entfernt liegen. */
export function topAreas(grid, n = 8, minDist = 2500) {
  const sorted = [...grid.cells].sort((a, b) => b.score - a.score);
  const picked = [];
  for (const c of sorted) {
    if (picked.every((p) => distance(p.lat, p.lon, c.lat, c.lon) >= minDist)) picked.push(c);
    if (picked.length >= n) break;
  }
  return picked;
}
