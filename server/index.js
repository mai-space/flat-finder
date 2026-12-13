// Web-Server: REST-API + statisches Frontend.
import express from "express";
import path from "node:path";
import crypto from "node:crypto";
import { config, ROOT, regionBBox } from "./config.js";
import { getState, patchState, saveState, upsertListings } from "./store.js";
import { loadRegionData, regionData } from "./regiondata.js";
import { getBusTile, tilesForBBox, TRANSIT_TYPES, POI_CATEGORIES } from "./overpass.js";
import { geocode, reverseGeocode } from "./geocode.js";
import { scoreGrid, scorePoint, topAreas } from "./scoring.js";
import { queryListings, demoListings } from "./listings/index.js";
import { crawlSearch, ingestListings, crawlAllSaved } from "./listings/crawl.js";
import { parseListingsPage } from "./listings/parse.js";
import { ENERGY_CLASSES } from "./listings/warmrent.js";
import { runAgent } from "./agent.js";

export function createApp() {
  const app = express();
  app.use(express.json({ limit: "20mb" }));
  app.use(express.text({ type: ["text/html", "text/plain"], limit: "20mb" }));

  const wrap = (fn) => (req, res) =>
    Promise.resolve(fn(req, res)).catch((e) => {
      console.error(e);
      res.status(e.status || 500).json({ error: String(e.message || e) });
    });

  // ---- Meta / Status ----
  app.get("/api/meta", (req, res) => {
    const rd = regionData();
    res.json({
      transitTypes: TRANSIT_TYPES,
      poiCategories: Object.fromEntries(Object.entries(POI_CATEGORIES).map(([k, v]) => [k, { label: v.label, icon: v.icon, color: v.color }])),
      energyClasses: ENERGY_CLASSES,
      data: { status: rd.status, error: rd.error, loadedAt: rd.loadedAt, pois: rd.pois.length, lines: rd.rail.lines.length },
      agentAvailable: true,
    });
  });

  // ---- Zustand ----
  app.get("/api/state", (req, res) => {
    const { listings, ...rest } = getState();
    res.json({ ...rest, listingCount: listings.length });
  });
  app.patch("/api/state", (req, res) => {
    const { listings, ...rest } = patchState(req.body || {});
    res.json({ ...rest, listingCount: listings.length });
  });

  // ---- eigene Orte (Arbeit, Familie, …) ----
  app.post("/api/places", wrap(async (req, res) => {
    const b = req.body || {};
    let { lat, lon } = b;
    let address = b.address;
    if ((lat == null || lon == null) && address) {
      const [hit] = await geocode(address, { limit: 1 });
      if (!hit) return res.status(404).json({ error: `Adresse nicht gefunden: ${address}` });
      ({ lat, lon } = hit);
      address = hit.label;
    }
    if (lat == null || lon == null) return res.status(400).json({ error: "lat/lon oder address erforderlich" });
    const place = {
      id: crypto.randomUUID().slice(0, 8),
      kind: ["work", "family", "other"].includes(b.kind) ? b.kind : "other",
      name: b.name || address || "Ort",
      address: address || null,
      lat: Number(lat),
      lon: Number(lon),
      weight: Math.max(1, Math.min(5, Number(b.weight) || 3)),
      mode: ["transit", "car", "bike"].includes(b.mode) ? b.mode : "transit",
    };
    const st = getState();
    st.places.push(place);
    saveState();
    res.json(place);
  }));
  app.patch("/api/places/:id", (req, res) => {
    const st = getState();
    const p = st.places.find((x) => x.id === req.params.id);
    if (!p) return res.status(404).json({ error: "nicht gefunden" });
    Object.assign(p, req.body, { id: p.id });
    saveState();
    res.json(p);
  });
  app.delete("/api/places/:id", (req, res) => {
    const st = getState();
    st.places = st.places.filter((x) => x.id !== req.params.id);
    saveState();
    res.json({ ok: true });
  });

  // ---- Geokodierung ----
  app.get("/api/geocode", wrap(async (req, res) => res.json(await geocode(String(req.query.q || "")))));
  app.get("/api/reverse", wrap(async (req, res) => res.json(await reverseGeocode(+req.query.lat, +req.query.lon))));

  // ---- OSM-Daten ----
  app.post("/api/region/reload", wrap(async (req, res) => {
    const rd = await loadRegionData({ force: true });
    res.json({ status: rd.status, error: rd.error, pois: rd.pois.length, lines: rd.rail.lines.length });
  }));
  app.get("/api/transit/rail", wrap(async (req, res) => {
    const rd = await loadRegionData();
    if (rd.status !== "ready") return res.status(503).json({ error: rd.error || "Daten werden geladen" });
    res.json(rd.rail);
  }));
  app.get("/api/roads/motorways", wrap(async (req, res) => {
    const rd = await loadRegionData();
    if (rd.status !== "ready") return res.status(503).json({ error: rd.error || "Daten werden geladen" });
    res.json(rd.motorways);
  }));
  // Grünflächen im Ausschnitt: ?kinds=park,dog_park|nature&south=&west=&north=&east=
  app.get("/api/green", wrap(async (req, res) => {
    const rd = await loadRegionData();
    if (rd.status !== "ready") return res.status(503).json({ error: rd.error || "Daten werden geladen" });
    const kinds = String(req.query.kinds || "park,dog_park").split(",");
    const b = ["south", "west", "north", "east"].map((k) => Number(req.query[k]));
    const inView = b.every(Number.isFinite) ? (g) => g.bb[0] <= b[2] && g.bb[2] >= b[0] && g.bb[1] <= b[3] && g.bb[3] >= b[1] : () => true;
    res.json(rd.green.filter((g) => kinds.includes(g.kind) && inView(g)).map(({ bb, ...g }) => g));
  }));
  app.get("/api/transit/bus", wrap(async (req, res) => {
    const b = ["south", "west", "north", "east"].map((k) => Number(req.query[k]));
    if (b.some((x) => !Number.isFinite(x))) return res.status(400).json({ error: "bbox fehlt" });
    const [south, west, north, east] = b;
    const tiles = tilesForBBox({ south, west, north, east });
    if (tiles.length > 12) return res.status(400).json({ error: "Ausschnitt zu groß – bitte weiter hineinzoomen" });
    const lines = new Map();
    for (const [la, lo] of tiles) {
      const t = await getBusTile(la, lo);
      for (const l of t.lines) {
        const ex = lines.get(l.id);
        if (ex) ex.ways.push(...l.ways);
        else lines.set(l.id, { ...l, ways: [...l.ways] });
      }
    }
    res.json({ lines: [...lines.values()] });
  }));
  app.get("/api/pois", wrap(async (req, res) => {
    const rd = await loadRegionData();
    if (rd.status !== "ready") return res.status(503).json({ error: rd.error || "Daten werden geladen" });
    const cats = String(req.query.cats || "").split(",").filter(Boolean);
    let pois = cats.length ? rd.pois.filter((p) => cats.includes(p.cat)) : rd.pois;
    const b = ["south", "west", "north", "east"].map((k) => Number(req.query[k]));
    if (b.every(Number.isFinite)) pois = pois.filter((p) => p.lat >= b[0] && p.lat <= b[2] && p.lon >= b[1] && p.lon <= b[3]);
    res.json(pois);
  }));

  // ---- Bewertung ----
  app.post("/api/score/grid", wrap(async (req, res) => {
    const rd = await loadRegionData();
    if (rd.status !== "ready") return res.status(503).json({ error: rd.error || "Daten werden geladen" });
    const step = Math.max(400, Math.min(3000, Number(req.body?.step) || 750));
    const grid = scoreGrid({ step, weights: req.body?.weights });
    res.json({ ...grid, top: topAreas(grid, Number(req.body?.top) || 8) });
  }));
  app.get("/api/score/point", wrap(async (req, res) => {
    const rd = await loadRegionData();
    if (rd.status !== "ready") return res.status(503).json({ error: rd.error || "Daten werden geladen" });
    res.json(scorePoint(+req.query.lat, +req.query.lon));
  }));

  // ---- Wohnungen ----
  app.get("/api/listings", (req, res) => {
    const q = req.query;
    const near = q.lat && q.lon ? { lat: +q.lat, lon: +q.lon, radius: +q.radius || 2000 } : undefined;
    const filters = {};
    if (q.maxWarmRent) filters.maxWarmRent = +q.maxWarmRent;
    if (q.minRooms) filters.minRooms = +q.minRooms;
    if (q.minArea) filters.minArea = +q.minArea;
    if (q.all === "1") Object.assign(filters, { maxWarmRent: null, minRooms: null, maxRooms: null, minArea: null, maxEnergyClass: null });
    res.json(queryListings({ near, filters, sort: q.sort, limit: q.limit ? +q.limit : undefined }));
  });
  app.post("/api/listings/crawl", wrap(async (req, res) => {
    const { url, maxPages } = req.body || {};
    if (url) {
      const r = await crawlSearch(url, { maxPages: Math.min(Number(maxPages) || 3, 10) });
      const saved = await ingestListings(r.listings);
      return res.json({ found: r.listings.length, ...saved, pages: r.pages, blocked: r.blocked, errors: r.errors });
    }
    res.json({ results: await crawlAllSaved({ maxPages: Math.min(Number(maxPages) || 3, 10) }) });
  }));
  app.post("/api/listings/import", wrap(async (req, res) => {
    const body = typeof req.body === "string" ? req.body : req.body?.html || "";
    const url = req.query.url || req.body?.url || "";
    const found = parseListingsPage(body, { url, source: req.query.source || req.body?.source });
    const saved = await ingestListings(found);
    res.json({ found: found.length, ...saved });
  }));
  app.post("/api/listings/manual", wrap(async (req, res) => {
    const l = { id: crypto.randomUUID().slice(0, 8), source: "manual", fetchedAt: new Date().toISOString(), ...req.body };
    const saved = await ingestListings([l]);
    res.json({ listing: l, ...saved });
  }));
  app.post("/api/listings/demo", (req, res) => res.json(upsertListings(demoListings())));
  app.delete("/api/listings", (req, res) => {
    const st = getState();
    const src = req.query.source;
    st.listings = src ? st.listings.filter((l) => l.source !== src) : [];
    saveState();
    res.json({ total: st.listings.length });
  });

  // ---- KI-Agent (Antwort als NDJSON-Stream mit Fortschritt) ----
  app.post("/api/agent", async (req, res) => {
    res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache");
    const send = (o) => res.write(JSON.stringify(o) + "\n");
    try {
      const rd = await loadRegionData();
      if (rd.status !== "ready") throw new Error("OSM-Daten noch nicht geladen: " + (rd.error || rd.status));
      const result = await runAgent(String(req.body?.message || ""), send);
      send({ type: "done", ...result });
    } catch (e) {
      send({ type: "error", error: String(e.message || e) });
    }
    res.end();
  });

  app.get("/api/region", (req, res) => res.json({ ...getState().region, bbox: regionBBox(getState().region.polygon) }));

  // ---- Frontend ----
  app.use("/vendor/leaflet", express.static(path.join(ROOT, "node_modules/leaflet/dist")));
  app.use(express.static(path.join(ROOT, "public")));
  return app;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(ROOT, "server/index.js")) {
  const app = createApp();
  app.listen(config.port, config.host, () => {
    console.log(`Flat Finder läuft auf http://${config.host}:${config.port}`);
    if (process.env.SKIP_REGION_LOAD !== "1") loadRegionData(); // OSM-Daten im Hintergrund laden
  });
}
