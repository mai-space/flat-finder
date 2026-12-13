// OpenStreetMap-Daten über die Overpass API: ÖPNV-Linien und Points of Interest.
import { config } from "./config.js";
import { cacheKey, readCache, writeCache, fetchWithTimeout, throttle } from "./http.js";

const inflight = new Map();

export async function overpass(query, { ttlMs } = {}) {
  const key = cacheKey("overpass", query);
  const cached = readCache(key, ttlMs);
  if (cached) return cached;
  if (inflight.has(key)) return inflight.get(key);
  const p = (async () => {
    const errors = [];
    for (const url of config.overpassUrls) {
      try {
        await throttle(url, 1500);
        const res = await fetchWithTimeout(
          url,
          { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "data=" + encodeURIComponent(query) },
          240000,
        );
        const text = await res.text();
        // Overpass meldet manche Fehler mit HTTP 200 als HTML ("runtime error")
        if (!res.ok || !text.trimStart().startsWith("{")) throw new Error(`HTTP ${res.status}: ${text.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").slice(0, 200)}`);
        const json = JSON.parse(text);
        writeCache(key, json);
        return json;
      } catch (e) {
        errors.push(`${new URL(url).host}: ${e.cause?.code || e.message}`);
        console.error(`Overpass ${url} fehlgeschlagen, versuche nächsten Server …`);
      }
    }
    throw new Error("Kein Overpass-Server erreichbar – " + errors.join(" | "));
  })().finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

const bboxStr = (b) => `${b.south},${b.west},${b.north},${b.east}`;
const r5 = (x) => Math.round(x * 1e5) / 1e5;

// ---------- ÖPNV ----------

export const TRANSIT_TYPES = {
  sbahn: { label: "S-Bahn", color: "#008d4f", weight: 5 },
  ubahn: { label: "U-Bahn / Stadtbahn", color: "#1f5fa8", weight: 4 },
  tram: { label: "Straßenbahn", color: "#d6232a", weight: 3.5 },
  regio: { label: "Regionalbahn (RE/RB)", color: "#7a7a7a", weight: 4 },
  bus: { label: "Bus", color: "#a5027d", weight: 2 },
};

/** Ordnet eine OSM-Route-Relation einem unserer Typen zu (oder null = ignorieren). */
export function classifyRoute(tags = {}) {
  const route = tags.route;
  const ref = (tags.ref || "").trim();
  const text = `${tags.name || ""} ${tags.network || ""}`;
  const isS = /^S\s?\d/i.test(ref) || /S-Bahn/i.test(text);
  if (route === "subway") return "ubahn";
  if (route === "light_rail") return isS ? "sbahn" : "ubahn";
  if (route === "tram") return "tram";
  if (route === "bus" || route === "trolleybus") return "bus";
  if (route === "train") {
    if (isS) return "sbahn";
    if (/^(high_speed|long_distance|night)$/.test(tags.service || "")) return null;
    if (/^(ICE|IC|EC|TGV|FLX|NJ|EN)\b/i.test(ref)) return null;
    return "regio";
  }
  return null;
}

/**
 * Wandelt eine Overpass-Antwort (relations mit out geom) in Linien + Haltestellen um.
 * Linien mit gleichem Typ/Ref/Netz (Hin- und Rückrichtung) werden zusammengelegt.
 */
export function parseRoutes(json) {
  const lines = new Map();
  const stops = new Map();
  for (const el of json.elements || []) {
    if (el.type !== "relation") continue;
    const type = classifyRoute(el.tags);
    if (!type) continue;
    const t = el.tags;
    const ref = t.ref || t.name || String(el.id);
    const key = `${type}|${ref}|${t.network || t.operator || ""}`;
    let line = lines.get(key);
    if (!line) {
      line = {
        id: key,
        type,
        ref,
        name: t.name || ref,
        network: t.network || t.operator || "",
        colour: normColour(t.colour) || TRANSIT_TYPES[type].color,
        wayIds: new Set(),
        ways: [],
      };
      lines.set(key, line);
    }
    for (const m of el.members || []) {
      if (m.type === "way" && m.geometry && !/platform/.test(m.role || "")) {
        if (line.wayIds.has(m.ref)) continue;
        line.wayIds.add(m.ref);
        const pts = m.geometry.filter(Boolean).map((g) => [r5(g.lat), r5(g.lon)]);
        if (pts.length > 1) line.ways.push(pts);
      } else if (m.type === "node" && m.lat != null && /^(stop|stop_entry_only|stop_exit_only|platform|platform_entry_only|platform_exit_only)$/.test(m.role || "")) {
        let s = stops.get(m.ref);
        if (!s) stops.set(m.ref, (s = { id: m.ref, lat: r5(m.lat), lon: r5(m.lon), lines: [], types: [] }));
        if (!s.lines.includes(`${type}:${ref}`)) s.lines.push(`${type}:${ref}`);
        if (!s.types.includes(type)) s.types.push(type);
      }
    }
  }
  return {
    lines: [...lines.values()].map(({ wayIds, ...l }) => l).filter((l) => l.ways.length),
    stops: [...stops.values()],
  };
}

function normColour(c) {
  if (!c) return null;
  c = c.trim();
  if (/^#?[0-9a-f]{6}$/i.test(c)) return c.startsWith("#") ? c : "#" + c;
  if (/^#[0-9a-f]{3}$/i.test(c)) return c;
  if (/^[a-z]+$/i.test(c)) return c.toLowerCase();
  return null;
}

/** Schienenverkehr (S, U, Tram, Regio) für die ganze Region – einmal laden, dann gecacht. */
export async function getRailTransit(bbox) {
  const b = bboxStr(bbox);
  const q = `[out:json][timeout:240];
relation["type"="route"]["route"~"^(train|light_rail|subway|tram)$"](${b});
out geom(${b});`;
  return parseRoutes(await overpass(q));
}

/** Buslinien je Kachel (0.1°), damit es auch bei großen Regionen performant bleibt. */
export async function getBusTile(tileLat, tileLon) {
  const b = { south: tileLat, west: tileLon, north: r5(tileLat + 0.1), east: r5(tileLon + 0.1) };
  const s = bboxStr(b);
  const q = `[out:json][timeout:180];
relation["type"="route"]["route"~"^(bus|trolleybus)$"](${s});
out geom(${s});`;
  return parseRoutes(await overpass(q));
}

export function tilesForBBox(bbox, size = 0.1) {
  const tiles = [];
  const f = (x) => Math.round(Math.floor(x / size + 1e-9) * size * 10) / 10;
  for (let la = f(bbox.south); la < bbox.north; la = Math.round((la + size) * 10) / 10)
    for (let lo = f(bbox.west); lo < bbox.east; lo = Math.round((lo + size) * 10) / 10) tiles.push([la, lo]);
  return tiles;
}

// ---------- Points of Interest ----------

export const POI_CATEGORIES = {
  supermarket: { label: "Supermarkt", icon: "🛒", color: "#e67e22", query: ['nwr["shop"="supermarket"]'] },
  fuel: { label: "Tankstelle", icon: "⛽", color: "#34495e", query: ['nwr["amenity"="fuel"]'] },
  station: { label: "Bahnhof / S- & U-Bahn-Station", icon: "🚉", color: "#008d4f", query: ['nwr["railway"~"^(station|halt)$"]'] },
  tram_stop: { label: "Straßenbahn-/Stadtbahnhalt", icon: "🚊", color: "#d6232a", query: ['node["railway"="tram_stop"]'] },
  bus_stop: { label: "Bushaltestelle", icon: "🚏", color: "#a5027d", query: ['node["highway"="bus_stop"]'] },
  doctor: { label: "Arzt / Ärztin", icon: "🩺", color: "#2980b9", query: ['nwr["amenity"="doctors"]', 'nwr["healthcare"="doctor"]'] },
  vet: { label: "Tierarzt", icon: "🐾", color: "#8e44ad", query: ['nwr["amenity"="veterinary"]'] },
  pharmacy: { label: "Apotheke", icon: "💊", color: "#27ae60", query: ['nwr["amenity"="pharmacy"]'] },
  hospital: { label: "Krankenhaus", icon: "🏥", color: "#c0392b", query: ['nwr["amenity"="hospital"]'] },
  motorway_junction: { label: "Autobahn-Anschlussstelle", icon: "🛣️", color: "#2a6ebb", query: ['node["highway"="motorway_junction"]'] },
};

export function classifyPoi(tags = {}) {
  if (tags.shop === "supermarket") return "supermarket";
  if (tags.amenity === "fuel") return "fuel";
  if (tags.railway === "station" || tags.railway === "halt") return "station";
  if (tags.railway === "tram_stop") return "tram_stop";
  if (tags.highway === "bus_stop") return "bus_stop";
  if (tags.amenity === "veterinary") return "vet";
  if (tags.amenity === "doctors" || tags.healthcare === "doctor") return "doctor";
  if (tags.amenity === "pharmacy") return "pharmacy";
  if (tags.amenity === "hospital") return "hospital";
  if (tags.highway === "motorway_junction") return "motorway_junction";
  return null;
}

export function parsePois(json) {
  const seen = new Set();
  const out = [];
  for (const el of json.elements || []) {
    const lat = el.lat ?? el.center?.lat;
    const lon = el.lon ?? el.center?.lon;
    if (lat == null) continue;
    const cat = classifyPoi(el.tags);
    if (!cat) continue;
    const id = `${el.type[0]}${el.id}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const t = el.tags || {};
    out.push({
      id,
      cat,
      lat: r5(lat),
      lon: r5(lon),
      name: cat === "motorway_junction"
        ? `${t.name || "Anschlussstelle"}${t.ref ? ` (${t.ref})` : ""}`
        : t.name || t.brand || t.operator || POI_CATEGORIES[cat].label,
      brand: t.brand,
      speciality: t["healthcare:speciality"],
      opening_hours: t.opening_hours,
      street: [t["addr:street"], t["addr:housenumber"]].filter(Boolean).join(" ") || undefined,
      city: t["addr:city"],
    });
  }
  return out;
}

export async function getPois(bbox, cats = Object.keys(POI_CATEGORIES)) {
  const b = bboxStr(bbox);
  const parts = cats.flatMap((c) => POI_CATEGORIES[c]?.query || []).map((s) => `  ${s}(${b});`);
  const q = `[out:json][timeout:240];
(
${parts.join("\n")}
);
out center tags;`;
  return parsePois(await overpass(q));
}

// ---------- Autobahnen ----------

/**
 * Autobahn-Abschnitte aus Overpass (ways mit out geom) → je Autobahnnummer zusammengefasst.
 * Auffahrten/Abfahrten (motorway_link) werden nicht als Linie gezeigt.
 */
export function parseMotorways(json) {
  const byRef = new Map();
  for (const el of json.elements || []) {
    if (el.type !== "way" || !el.geometry || el.tags?.highway !== "motorway") continue;
    const ref = (el.tags.ref || "Autobahn").split(";")[0].trim();
    let m = byRef.get(ref);
    if (!m) byRef.set(ref, (m = { ref, name: el.tags.name || ref, ways: [] }));
    const pts = el.geometry.filter(Boolean).map((g) => [r5(g.lat), r5(g.lon)]);
    if (pts.length > 1) m.ways.push(pts);
  }
  return [...byRef.values()].sort((a, b) => a.ref.localeCompare(b.ref, "de", { numeric: true }));
}

export async function getMotorways(bbox) {
  const b = bboxStr(bbox);
  const q = `[out:json][timeout:180];
way["highway"="motorway"](${b});
out geom(${b});`;
  return parseMotorways(await overpass(q));
}

// ---------- Grünflächen (für Hunde wichtig) ----------

/** Ordnet eine Fläche ein: park | dog_park | nature (Feld/Wiese/Wald) – oder null. */
export function classifyGreen(tags = {}) {
  const l = tags.leisure, lu = tags.landuse, n = tags.natural;
  if (l === "dog_park") return { kind: "dog_park", sub: "Hundewiese" };
  if (l === "park" || l === "recreation_ground" || l === "village_green") return { kind: "park", sub: "Park" };
  if (lu === "forest" || n === "wood") return { kind: "nature", sub: "Wald" };
  if (lu === "farmland") return { kind: "nature", sub: "Feld" };
  if (lu === "meadow" || lu === "grass" || n === "grassland") return { kind: "nature", sub: "Wiese" };
  if (n === "heath" || n === "scrub") return { kind: "nature", sub: "Heide/Gebüsch" };
  if (l === "nature_reserve") return { kind: "nature", sub: "Naturschutzgebiet" };
  return null;
}

/** Overpass-Antwort (out geom) → Flächen mit Umriss-Linien. Hundewiesen als Punkt werden zu Mini-Flächen. */
export function parseGreen(json) {
  const out = [];
  for (const el of json.elements || []) {
    const c = classifyGreen(el.tags);
    if (!c) continue;
    let ways = [];
    if (el.type === "way" && el.geometry) ways = [el.geometry.filter(Boolean).map((g) => [r5(g.lat), r5(g.lon)])];
    else if (el.type === "relation")
      ways = (el.members || []).filter((m) => m.type === "way" && m.geometry && m.role !== "inner").map((m) => m.geometry.filter(Boolean).map((g) => [r5(g.lat), r5(g.lon)]));
    else if (el.type === "node" && el.lat != null) ways = [[[r5(el.lat), r5(el.lon)]]];
    ways = ways.filter((w) => w.length >= 1);
    if (!ways.length) continue;
    out.push({ id: `${el.type[0]}${el.id}`, ...c, name: el.tags.name || null, ways });
  }
  return out;
}

/**
 * Parks und Hundewiesen (auch kleine) sowie größere Felder, Wiesen und Wälder
 * (Umfang > 1,5 km, damit Straßenbegleitgrün & Co. nicht zählen).
 */
export async function getGreenAreas(bbox) {
  const b = bboxStr(bbox);
  const q = `[out:json][timeout:300];
(
  way["leisure"~"^(park|recreation_ground|village_green)$"](${b})(if:length()>300);
  relation["leisure"="park"](${b});
  nwr["leisure"="dog_park"](${b});
  way["landuse"~"^(meadow|farmland|forest|grass)$"](${b})(if:length()>1500);
  way["natural"~"^(wood|grassland|heath|scrub)$"](${b})(if:length()>1500);
  relation["type"="multipolygon"]["landuse"~"^(meadow|farmland|forest)$"](${b});
  relation["type"="multipolygon"]["natural"~"^(wood|grassland|heath)$"](${b});
  relation["leisure"="nature_reserve"](${b});
);
out geom(${b});`;
  return parseGreen(await overpass(q));
}
