// Lädt und hält die OSM-Daten der Suchregion im Speicher (POIs + Schienen-ÖPNV).
import { regionBBox } from "./config.js";
import { getState } from "./store.js";
import { getPois, getRailTransit } from "./overpass.js";
import { SpatialIndex, pointInPolygon } from "./geo.js";

const data = {
  status: "idle", // idle | loading | ready | error
  error: null,
  loadedAt: null,
  pois: [],
  rail: { lines: [], stops: [] },
  index: {}, // cat -> SpatialIndex, außerdem "railstop"
};
let loading = null;

export function regionData() {
  return data;
}

export function setRegionData(pois, rail) {
  const polygon = getState().region.polygon;
  // etwas Puffer: POIs knapp außerhalb zählen für Randlagen mit
  data.pois = pois;
  data.rail = rail;
  data.index = {};
  const byCat = {};
  for (const p of pois) (byCat[p.cat] ||= []).push(p);
  for (const [cat, arr] of Object.entries(byCat)) data.index[cat] = new SpatialIndex(arr);
  data.index.railstop = new SpatialIndex(rail.stops.filter((s) => s.types.some((t) => t !== "bus")));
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
      const [pois, rail] = await Promise.all([getPois(bbox), getRailTransit(bbox)]);
      setRegionData(pois, rail);
      console.log(`Regionsdaten geladen: ${pois.length} POIs, ${rail.lines.length} Linien, ${rail.stops.length} Halte`);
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
