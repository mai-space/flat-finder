#!/usr/bin/env node
// MCP-Server (stdio) – steuert die laufende Flat-Finder-Web-App aus Claude Desktop /
// Claude Code heraus. Er ist ein dünner Client der REST-API, damit Karte und MCP
// immer denselben Stand haben. Die Web-App muss laufen (npm start).
//
// Wichtig: Bei stdio-MCP darf nichts auf stdout geloggt werden → console.error nutzen.
import fs from "node:fs/promises";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import * as z from "zod/v4";

const BASE = (process.env.FLAT_FINDER_URL || "http://127.0.0.1:3000").replace(/\/$/, "");

async function api(method, path, body, headers = {}) {
  let res;
  try {
    res = await fetch(BASE + path, {
      method,
      headers: body === undefined ? headers : { "Content-Type": "application/json", ...headers },
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    });
  } catch {
    throw new Error(`Flat-Finder-Server unter ${BASE} nicht erreichbar. Läuft "npm start"?`);
  }
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
  return data;
}

const ok = (data) => ({ content: [{ type: "text", text: typeof data === "string" ? data : JSON.stringify(data, null, 2) }] });
const tool = (fn) => async (args) => {
  try {
    return ok(await fn(args || {}));
  } catch (e) {
    return { content: [{ type: "text", text: `Fehler: ${e.message}` }], isError: true };
  }
};

function slimListing(l) {
  return {
    id: `${l.source}:${l.id}`, title: l.title, address: l.address, warmRent: l.warmRent, warmRentEstimated: l.warmRentEstimated,
    coldRent: l.coldRent, area: l.area, rooms: l.rooms, energyClass: l.energyClass, locationScore: l.locationScore,
    commute: l.commute, url: l.url, lat: l.lat, lon: l.lon,
  };
}

export function createMcpServer() {
  const server = new McpServer({ name: "flat-finder", version: "1.0.0" });

  server.registerTool("get_profile", {
    description: "Aktuelles Profil: eigene Orte (Arbeit/Familie), Gewichtungen, Filter (Budget, Zimmer, Fläche, Energieklasse), gespeicherte Such-URLs, Anzahl Wohnungen und Datenstatus.",
    inputSchema: z.object({}),
  }, tool(async () => ({ ...(await api("GET", "/api/state")), meta: (await api("GET", "/api/meta")).data })));

  server.registerTool("add_place", {
    description: "Fügt einen wichtigen Ort hinzu: Arbeitsstätte (kind=work), Familienangehörige (kind=family) oder Sonstiges. Adresse wird geokodiert.",
    inputSchema: z.object({
      kind: z.enum(["work", "family", "other"]),
      name: z.string().describe("z.B. 'Büro', 'Eltern'"),
      address: z.string().optional().describe("Adresse, z.B. 'Domkloster 4, Köln'"),
      lat: z.number().optional(),
      lon: z.number().optional(),
      weight: z.number().int().min(1).max(5).optional().describe("Wichtigkeit 1-5 (z.B. Pendelhäufigkeit)"),
      mode: z.enum(["transit", "car", "bike"]).optional().describe("Verkehrsmittel für Fahrzeit-Schätzung"),
    }),
  }, tool((a) => api("POST", "/api/places", a)));

  server.registerTool("remove_place", {
    description: "Entfernt einen eigenen Ort anhand der ID.",
    inputSchema: z.object({ id: z.string() }),
  }, tool(({ id }) => api("DELETE", `/api/places/${encodeURIComponent(id)}`)));

  server.registerTool("set_filters", {
    description: "Setzt Wohnungsanforderungen. Nicht angegebene Felder bleiben unverändert; null = egal.",
    inputSchema: z.object({
      maxWarmRent: z.number().nullable().optional().describe("max. Warmmiete in €"),
      minRooms: z.number().nullable().optional(),
      maxRooms: z.number().nullable().optional(),
      minArea: z.number().nullable().optional().describe("min. Wohnfläche m²"),
      maxEnergyClass: z.enum(["A+", "A", "B", "C", "D", "E", "F", "G", "H"]).nullable().optional().describe("schlechteste akzeptierte Energieeffizienzklasse"),
    }),
  }, tool(async (f) => (await api("PATCH", "/api/state", { filters: f })).filters));

  server.registerTool("set_weights", {
    description: "Setzt Gewichtungen (0-5) der Standort-Kriterien: commute, family, transit, station, supermarket, doctor, vet, pharmacy, fuel, motorway (nahe Autobahn-Auffahrt), motorwayNoise (Abstand zur Autobahn wegen Lärm), park (Park/Hundewiese in Laufweite), nature (Felder/Wiesen/Wald für Hunderunden).",
    inputSchema: z.object({
      commute: z.number().min(0).max(5).optional(), family: z.number().min(0).max(5).optional(),
      transit: z.number().min(0).max(5).optional(), station: z.number().min(0).max(5).optional(),
      supermarket: z.number().min(0).max(5).optional(), doctor: z.number().min(0).max(5).optional(),
      vet: z.number().min(0).max(5).optional(), pharmacy: z.number().min(0).max(5).optional(),
      fuel: z.number().min(0).max(5).optional(),
      motorway: z.number().min(0).max(5).optional(), motorwayNoise: z.number().min(0).max(5).optional(),
      park: z.number().min(0).max(5).optional(), nature: z.number().min(0).max(5).optional(),
    }),
  }, tool(async (w) => (await api("PATCH", "/api/state", { weights: w })).weights));

  server.registerTool("top_areas", {
    description: "Bewertet die ganze Region (Köln bis Düsseldorf/Düren/Leverkusen) im Raster und liefert die besten, räumlich verteilten Gebiete mit Score 0-100 und Teil-Scores.",
    inputSchema: z.object({
      count: z.number().int().min(1).max(20).optional(),
      step_m: z.number().min(400).max(3000).optional().describe("Rasterweite, Standard 1000"),
    }),
  }, tool(async ({ count = 8, step_m = 1000 }) => {
    const g = await api("POST", "/api/score/grid", { step: step_m, top: count });
    const top = [];
    for (const c of g.top) {
      let area = null;
      try { const r = await api("GET", `/api/reverse?lat=${c.lat}&lon=${c.lon}`); area = [r.suburb, r.city].filter(Boolean).join(", "); } catch { /* egal */ }
      top.push({ ...c, area });
    }
    return { cellsEvaluated: g.cells.length, top };
  }));

  server.registerTool("inspect_location", {
    description: "Detailbewertung eines Orts (Adresse oder Koordinaten): Score, geschätzte Fahrzeiten zu Arbeit/Familie, ÖPNV-Linien, Autobahn-Auffahrt und -Abstand, nächster Park / Hundewiese / Feld / Wald, nächste Supermärkte, Ärzte, Tierärzte, Bahnhöfe, Tankstellen.",
    inputSchema: z.object({ address: z.string().optional(), lat: z.number().optional(), lon: z.number().optional() }),
  }, tool(async ({ address, lat, lon }) => {
    if ((lat == null || lon == null) && address) {
      const [hit] = await api("GET", `/api/geocode?q=${encodeURIComponent(address)}`);
      if (!hit) throw new Error("Adresse nicht gefunden");
      ({ lat, lon } = hit);
    }
    if (lat == null || lon == null) throw new Error("address oder lat/lon angeben");
    return api("GET", `/api/score/point?lat=${lat}&lon=${lon}`);
  }));

  server.registerTool("search_listings", {
    description: "Durchsucht gespeicherte Wohnungen mit den aktuellen Filtern (optional Overrides und Umkreis). Sortierung: score (Lage), price (Warmmiete), value (Lage pro €).",
    inputSchema: z.object({
      lat: z.number().optional(), lon: z.number().optional(), radius_m: z.number().optional(),
      sort: z.enum(["score", "price", "value"]).optional(),
      limit: z.number().int().min(1).max(50).optional(),
      maxWarmRent: z.number().optional(), minRooms: z.number().optional(), minArea: z.number().optional(),
    }),
  }, tool(async (a) => {
    const p = new URLSearchParams();
    if (a.lat != null && a.lon != null) { p.set("lat", a.lat); p.set("lon", a.lon); p.set("radius", a.radius_m || 2000); }
    for (const k of ["sort", "maxWarmRent", "minRooms", "minArea"]) if (a[k] != null) p.set(k, a[k]);
    p.set("limit", a.limit || 20);
    return (await api("GET", `/api/listings?${p}`)).map(slimListing);
  }));

  server.registerTool("add_search_url", {
    description: "Speichert eine Such-URL von immobilienscout24.de oder immowelt.de (Filter vorher im Browser setzen, dann URL kopieren).",
    inputSchema: z.object({ url: z.string().url() }),
  }, tool(async ({ url }) => {
    const st = await api("GET", "/api/state");
    const source = /immobilienscout24/.test(url) ? "immoscout" : /immowelt/.test(url) ? "immowelt" : null;
    if (!source) throw new Error("Nur ImmoScout24- oder Immowelt-URLs");
    const searchUrls = [...st.searchUrls.filter((s) => s.url !== url), { id: Date.now().toString(36), source, url }];
    return (await api("PATCH", "/api/state", { searchUrls })).searchUrls;
  }));

  server.registerTool("crawl_listings", {
    description: "Ruft Suchergebnisse ab (eine URL oder alle gespeicherten) und speichert die Wohnungen. Bei Bot-Schutz: Seite im Browser speichern und import_listings_html nutzen.",
    inputSchema: z.object({ url: z.string().url().optional(), max_pages: z.number().int().min(1).max(10).optional() }),
  }, tool(({ url, max_pages }) => api("POST", "/api/listings/crawl", { url, maxPages: max_pages })));

  server.registerTool("import_listings_html", {
    description: "Importiert Wohnungen aus einer lokal gespeicherten Suchergebnis-Seite (HTML-Datei, 'Seite speichern unter' im Browser) von ImmoScout24 oder Immowelt.",
    inputSchema: z.object({ file_path: z.string(), source: z.enum(["immoscout", "immowelt"]).optional() }),
  }, tool(async ({ file_path, source }) => {
    const html = await fs.readFile(file_path, "utf8");
    return api("POST", `/api/listings/import${source ? `?source=${source}` : ""}`, html, { "Content-Type": "text/html" });
  }));

  server.registerTool("add_listing", {
    description: "Fügt eine Wohnung manuell hinzu (z.B. aus einer Anzeige, die man selbst gefunden hat).",
    inputSchema: z.object({
      title: z.string(), address: z.string().optional(), url: z.string().optional(),
      coldRent: z.number().optional(), warmRent: z.number().optional(), area: z.number().optional(), rooms: z.number().optional(),
      energyClass: z.string().optional(), lat: z.number().optional(), lon: z.number().optional(),
    }),
  }, tool((a) => api("POST", "/api/listings/manual", a)));

  server.registerTool("run_builtin_agent", {
    description: "Startet den eingebauten KI-Agenten der Web-App (benötigt Anthropic-Zugang auf dem Server). Ergebnisse erscheinen auch auf der Karte. Meist reicht es, die anderen Tools direkt zu nutzen.",
    inputSchema: z.object({ message: z.string().optional() }),
  }, tool(async ({ message }) => {
    const res = await fetch(BASE + "/api/agent", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ message }) });
    const lines = (await res.text()).trim().split("\n").map((l) => JSON.parse(l));
    const done = lines.find((l) => l.type === "done");
    const err = lines.find((l) => l.type === "error");
    if (err) throw new Error(err.error);
    return done ? `${done.text}\n\nMarkierte Gebiete: ${JSON.stringify(done.recommendations)}` : "Keine Antwort";
  }));

  server.registerTool("reload_osm_data", {
    description: "Lädt Supermärkte, Ärzte, Tierärzte, Tankstellen, Bahnhöfe, ÖPNV-Linien, Autobahnen, Parks, Hundewiesen, Felder und Wälder der Region neu aus OpenStreetMap.",
    inputSchema: z.object({}),
  }, tool(() => api("POST", "/api/region/reload")));

  return server;
}

if (process.argv[1] && process.argv[1].endsWith("mcp.js")) {
  const server = createMcpServer();
  await server.connect(new StdioServerTransport());
  console.error(`flat-finder MCP verbunden mit ${BASE}`);
}
