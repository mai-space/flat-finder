// Lädt und hält die OSM-Daten der Suchregion im Speicher (POIs, Schienen-ÖPNV, Autobahnen).
import { regionBBox } from "./config.js";
import { getState } from "./store.js";
import { getPois, getRailTransit, getMotorways } from "./overpass.js";
import { SpatialIndex, pointInPolygon, distance } from "./geo.js";

const data = {
  status: "idle", // idle | loading | ready | error
  error: null,
  loadedAt: null,
  pois: [],
  rail: { lines: [], stops: [] },
  motorways: [],
  index: {}, // cat -> SpatialIndex, außerdem "railstop", "motorway_access", "motorway_line"
};
let loading = null;

export function regionData() {
  return data;
}

/** Verdichtet Linien auf Punkte im Abstand ≤ stepM (für Abstandsabfragen zur Autobahn). */
export function densify(ways, stepM = 80) {
  const out = [];
  for (const w of ways)
    for (let i = 0; i < w.length; i++) {
      const [la, lo] = w[i];
      out.push({ lat: la, lon: lo });
      if (i + 1 < w.length) {
        const [lb, lob] = w[i + 1];
        const n = Math.floor(distance(la, lo, lb, lob) / stepM);
        for (let k = 1; k <= n; k++) out.push({ lat: la + ((lb - la) * k) / (n + 1), lon: lo + ((lob - lo) * k) / (n + 1) });
      }
    }
  return out;
}

export function setRegionData(pois, rail, motorways = []) {
  const polygon = getState().region.polygon;
  // etwas Puffer: POIs knapp außerhalb zählen für Randlagen mit
  data.pois = pois;
  data.rail = rail;
  data.index = {};
  const byCat = {};
  for (const p of pois) (byCat[p.cat] ||= []).push(p);
  for (const [cat, arr] of Object.entries(byCat)) data.index[cat] = new SpatialIndex(arr);
  data.index.railstop = new SpatialIndex(rail.stops.filter((s) => s.types.some((t) => t !== "bus")));
  // Auffahrten: Kreuze/Dreiecke (Autobahn ↔ Autobahn) sind keine Zufahrt
  data.index.motorway_access = new SpatialIndex((byCat.motorway_junction || []).filter((p) => !/kreuz|dreieck/i.test(p.name)));
  data.motorways = motorways;
  data.index.motorway_line = new SpatialIndex(motorways.flatMap((m) => densify(m.ways).map((p) => ({ ...p, ref: m.ref }))));
  data.status = "ready";
  data.loadedAt = new Date().toISOString();
  data.inRegion = pois.filter((p) => pointInPolygon(p.lat, p.lon, polygon)).length;
}

export async function loadRegionData({ force = false } = {}) {
  if (data.status === "ready" && !force) return data;
  if (loading) return loading;
  data.status = "loading";
  data.error = null;
  loading = (async () => {
    try {
      const b = regionBBox(getState().region.polygon);
      const pad = 0.03;
      const bbox = { south: b.south - pad, west: b.west - pad, north: b.north + pad, east: b.east + pad };
      const [pois, rail, motorways] = await Promise.all([getPois(bbox), getRailTransit(bbox), getMotorways(bbox)]);
      setRegionData(pois, rail, motorways);
      console.log(`Regionsdaten geladen: ${pois.length} POIs, ${rail.lines.length} Linien, ${rail.stops.length} Halte, ${motorways.length} Autobahnen`);
    } catch (e) {
      data.status = "error";
      data.error = String(e.message || e);
      console.error("Regionsdaten konnten nicht geladen werden:", data.error);
    } finally {
      loading = null;
    }
    return data;
  })();
  return loading;
}
