// Abfrage + Anreicherung von Wohnungen (Filter, Lage-Score).
import { getState } from "../store.js";
import { matchesFilters, withWarmRent } from "./warmrent.js";
import { scorePoint } from "../scoring.js";
import { regionData } from "../regiondata.js";
import { distance, pointInPolygon } from "../geo.js";

/**
 * Liefert gefilterte, bewertete Wohnungen.
 * opts: { filters, near: {lat, lon, radius}, sort: "score"|"price"|"value", limit }
 */
export function queryListings(opts = {}) {
  const st = getState();
  const filters = { ...st.filters, ...(opts.filters || {}) };
  const ready = regionData().status === "ready";
  let list = st.listings.map(withWarmRent).filter((l) => matchesFilters(l, filters));
  if (opts.near) {
    const { lat, lon, radius = 2000 } = opts.near;
    list = list.filter((l) => l.lat != null && distance(lat, lon, l.lat, l.lon) <= radius);
  }
  if (opts.onlyInRegion) list = list.filter((l) => l.lat == null || pointInPolygon(l.lat, l.lon, st.region.polygon));
  list = list.map((l) => {
    if (l.lat == null || !ready) return { ...l, locationScore: null };
    const s = scorePoint(l.lat, l.lon);
    return { ...l, locationScore: s.score, locationParts: s.parts, commute: s.commute, family: s.family };
  });
  // "value": Lage-Score pro 100 € Warmmiete
  for (const l of list) l.valueScore = l.locationScore != null && l.warmRent ? Math.round((l.locationScore / l.warmRent) * 1000) / 10 : null;
  const sort = opts.sort || "score";
  const key = { score: (l) => -(l.locationScore ?? -1), price: (l) => l.warmRent ?? 1e9, value: (l) => -(l.valueScore ?? -1) }[sort] || ((l) => 0);
  list.sort((a, b) => key(a) - key(b));
  return opts.limit ? list.slice(0, opts.limit) : list;
}

// Demo-Inserate zum Ausprobieren, solange noch nichts gecrawlt wurde.
const DEMO_SPOTS = [
  ["Köln-Ehrenfeld", 50.9500, 6.9170], ["Köln-Sülz", 50.9220, 6.9230], ["Köln-Nippes", 50.9650, 6.9560],
  ["Köln-Deutz", 50.9370, 6.9750], ["Köln-Kalk", 50.9390, 7.0050], ["Köln-Lindenthal", 50.9300, 6.9100],
  ["Köln-Mülheim", 50.9650, 7.0100], ["Köln-Porz", 50.8820, 7.0570], ["Köln-Bocklemünd", 50.9750, 6.8700],
  ["Frechen", 50.9120, 6.8130], ["Hürth", 50.8770, 6.8760], ["Pulheim", 51.0000, 6.8030],
  ["Bergheim", 50.9550, 6.6400], ["Kerpen", 50.8700, 6.6960], ["Düren", 50.8040, 6.4920],
  ["Leverkusen-Opladen", 51.0680, 7.0050], ["Leverkusen-Wiesdorf", 51.0300, 6.9850], ["Dormagen", 51.0950, 6.8400],
  ["Neuss", 51.2000, 6.6900], ["Düsseldorf-Bilk", 51.2090, 6.7740], ["Düsseldorf-Benrath", 51.1630, 6.8730],
  ["Monheim am Rhein", 51.0910, 6.8890], ["Langenfeld", 51.1080, 6.9480], ["Brühl", 50.8290, 6.9050],
];

export function demoListings(n = 60) {
  let seed = 42;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const classes = ["A+", "A", "B", "C", "C", "D", "D", "E", "F", "G", null];
  const out = [];
  for (let i = 0; i < n; i++) {
    const [name, lat, lon] = DEMO_SPOTS[Math.floor(rnd() * DEMO_SPOTS.length)];
    const rooms = [1, 1.5, 2, 2, 2.5, 3, 3, 3.5, 4, 5][Math.floor(rnd() * 10)];
    const area = Math.round(25 + rooms * 20 + rnd() * 20);
    const perSqm = (name.startsWith("Köln") || name.startsWith("Düsseldorf") ? 12.5 : 9.5) + rnd() * 5;
    const coldRent = Math.round(area * perSqm);
    const hasWarm = rnd() > 0.4;
    out.push({
      id: `demo-${i + 1}`,
      source: "demo",
      title: `${rooms}-Zimmer-Wohnung in ${name} (Demo)`,
      url: null,
      address: name,
      district: name,
      city: name.split("-")[0],
      lat: +(lat + (rnd() - 0.5) * 0.02).toFixed(5),
      lon: +(lon + (rnd() - 0.5) * 0.03).toFixed(5),
      coldRent,
      warmRent: hasWarm ? Math.round(coldRent + area * (2.8 + rnd() * 1.2)) : null,
      area,
      rooms,
      energyClass: classes[Math.floor(rnd() * classes.length)],
      fetchedAt: new Date().toISOString(),
    });
  }
  return out;
}
