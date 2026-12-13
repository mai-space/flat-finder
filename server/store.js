// Persistenz in data/state.json (Einstellungen, eigene Orte, Wohnungen).
import fs from "node:fs";
import path from "node:path";
import { config, DEFAULT_REGION } from "./config.js";

const file = path.join(config.dataDir, "state.json");

export const DEFAULT_STATE = {
  region: DEFAULT_REGION,
  filters: {
    maxWarmRent: 1300, // € warm
    minRooms: 2,
    maxRooms: null,
    minArea: 50, // m²
    maxEnergyClass: "E", // A+ … H, null = egal
    onlyWithCoordinates: false,
  },
  // Gewichte 0–5: wie wichtig ist mir …
  weights: {
    commute: 5,
    family: 3,
    transit: 4,
    station: 3,
    supermarket: 3,
    doctor: 2,
    vet: 1,
    pharmacy: 1,
    fuel: 1,
    motorway: 2, // Autobahn-Anbindung (nahe Auffahrt)
    motorwayNoise: 2, // Abstand zur Autobahn (Lärm)
    park: 4, // Park / Hundewiese in Laufweite
    nature: 4, // Felder, Wiesen, Wald für längere Hunderunden
  },
  places: [
    // { id, kind: "work"|"family"|"other", name, address, lat, lon, weight: 1-5, mode: "transit"|"car"|"bike" }
  ],
  searchUrls: [
    // { id, source: "immowelt"|"immoscout", url }
  ],
  listings: [],
};

let state;

export function getState() {
  if (!state) {
    try {
      state = { ...structuredClone(DEFAULT_STATE), ...JSON.parse(fs.readFileSync(file, "utf8")) };
      state.filters = { ...DEFAULT_STATE.filters, ...state.filters };
      state.weights = { ...DEFAULT_STATE.weights, ...state.weights };
    } catch {
      state = structuredClone(DEFAULT_STATE);
    }
  }
  return state;
}

export function saveState() {
  fs.writeFileSync(file + ".tmp", JSON.stringify(state, null, 2));
  fs.renameSync(file + ".tmp", file);
}

export function patchState(patch) {
  const s = getState();
  for (const k of ["filters", "weights"]) if (patch[k]) s[k] = { ...s[k], ...patch[k] };
  for (const k of ["places", "searchUrls", "region"]) if (patch[k]) s[k] = patch[k];
  saveState();
  return s;
}

/** Fügt Wohnungen hinzu bzw. aktualisiert sie (Schlüssel: source+id). */
export function upsertListings(items) {
  const s = getState();
  const byKey = new Map(s.listings.map((l) => [`${l.source}:${l.id}`, l]));
  let added = 0;
  for (const it of items) {
    const k = `${it.source}:${it.id}`;
    if (!byKey.has(k)) added++;
    byKey.set(k, { ...byKey.get(k), ...it });
  }
  s.listings = [...byKey.values()];
  saveState();
  return { added, total: s.listings.length };
}
