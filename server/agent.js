// KI-Agent (Claude) zur Suche der besten Wohnorte + passender Wohnungen.
// Läuft lokal: Claude ruft über Tool Use unsere eigenen Funktionen auf (Raster-Score,
// Umgebungsdaten, Wohnungsdatenbank) und markiert Empfehlungen für die Karte.
import Anthropic from "@anthropic-ai/sdk";
import { betaZodTool } from "@anthropic-ai/sdk/helpers/beta/zod";
import * as z from "zod/v4";
import { config } from "./config.js";
import { getState } from "./store.js";
import { regionData } from "./regiondata.js";
import { scoreGrid, scorePoint, topAreas } from "./scoring.js";
import { queryListings } from "./listings/index.js";
import { reverseGeocode } from "./geocode.js";

const SYSTEM = `Du bist ein Wohnungssuche-Berater für die Region Köln (NRW). Die Suchregion reicht maximal bis Düsseldorf (Nord), Düren (West) und Leverkusen (Ost) – empfiehl nichts außerhalb.

Deine Aufgabe: Finde die für den Nutzer besten Wohnorte (Stadtteile/Orte) und die dort verfügbaren Wohnungen, die zu Budget und Anforderungen passen.

Vorgehen:
1. Lies das Nutzerprofil (get_user_profile): Arbeitsorte, Familie, Gewichtungen, Budget, Filter.
2. Hole die bestbewerteten Gebiete (get_top_areas) und prüfe die vielversprechendsten genauer (inspect_location) – Fahrzeiten, ÖPNV-Linien, Supermärkte, Ärzte, Tierärzte.
3. Suche passende Wohnungen (search_listings) – global und in der Nähe deiner Favoriten.
4. Markiere 3–6 empfohlene Gebiete mit mark_recommendation (inkl. passender Wohnungs-IDs, falls vorhanden).
5. Antworte am Ende auf Deutsch in Markdown: kurze Zusammenfassung, Ranking der Gebiete mit Begründung (Pendelzeit, ÖPNV- und Autobahn-Anbindung, Autobahnlärm, Parks/Hundewiesen und Felder/Wald für den Hund, Versorgung, Preisniveau der Inserate), konkrete Wohnungen mit Warmmiete, und Kompromisse/Risiken.

Wichtig:
- Fahrzeiten sind Schätzungen auf Luftlinienbasis, Warmmieten teils geschätzt (Feld warmRentEstimated) – sag das, wo relevant.
- Erfinde keine Daten. Wenn keine Wohnungen vorliegen, sag es und empfiehl trotzdem Gebiete.
- - Der Nutzer hat einen Hund: Parks, Hundewiesen, Felder und Wald in Laufweite sowie ein Tierarzt in der Nähe sind wichtig.
- Sei konkret und knapp.`;

function json(x) {
  return JSON.stringify(x);
}

export function buildTools(recommendations) {
  const getUserProfile = betaZodTool({
    name: "get_user_profile",
    description: "Liefert Nutzerprofil: eigene Orte (Arbeit, Familie), Gewichtungen 0-5 der Kriterien, Filter (Budget warm, Zimmer, Fläche, Energieklasse), Region und Datenstatus.",
    inputSchema: z.object({}),
    run: async () => {
      const st = getState();
      const rd = regionData();
      return json({
        places: st.places.map(({ id, kind, name, address, lat, lon, weight, mode }) => ({ id, kind, name, address, lat, lon, weight, mode })),
        weights: st.weights,
        filters: st.filters,
        region: st.region.name,
        data: { status: rd.status, pois: rd.pois.length, transitLines: rd.rail.lines.length, listings: st.listings.length },
      });
    },
  });

  const getTopAreas = betaZodTool({
    name: "get_top_areas",
    description: "Berechnet ein Bewertungsraster über die ganze Region (Score 0-100 aus gewichteten Kriterien) und liefert die besten, räumlich verteilten Gebiete mit Teil-Scores. Optional mit angepassten Gewichten.",
    inputSchema: z.object({
      count: z.number().int().min(1).max(20).optional().describe("Anzahl Gebiete, Standard 10"),
      min_distance_m: z.number().min(500).max(10000).optional().describe("Mindestabstand zwischen Gebieten, Standard 2500"),
      weights: z.record(z.string(), z.number().min(0).max(5)).optional().describe("Optionale Gewichts-Overrides, Schlüssel: commute, family, transit, station, supermarket, doctor, vet, pharmacy, fuel, motorway (Autobahn-Anbindung), motorwayNoise (Abstand zur Autobahn), park (Park/Hundewiese), nature (Felder/Wiesen/Wald). Z.B. {commute: 5, vet: 0}"),
    }),
    run: async ({ count = 10, min_distance_m = 2500, weights }) => {
      const grid = scoreGrid({ step: 1000, weights });
      const top = topAreas(grid, count, min_distance_m);
      const withNames = [];
      for (const c of top) {
        let place = null;
        try { place = await reverseGeocode(c.lat, c.lon); } catch { /* offline */ }
        withNames.push({ ...c, area: place ? [place.suburb, place.city].filter(Boolean).join(", ") : null });
      }
      return json({ cellsEvaluated: grid.cells.length, top: withNames });
    },
  });

  const inspectLocation = betaZodTool({
    name: "inspect_location",
    description: "Detailbewertung eines Punkts: Gesamtscore, Teil-Scores, geschätzte Fahrzeiten zu Arbeit/Familie, ÖPNV-Linien in der Nähe, nächste Autobahn-Auffahrt und Abstand zur Autobahn (Lärm), nächster Park, Hundewiese und Feld/Wiese/Wald, nächste Supermärkte/Ärzte/Tierärzte/Bahnhöfe/Tankstellen, Ortsname.",
    inputSchema: z.object({ lat: z.number(), lon: z.number() }),
    run: async ({ lat, lon }) => {
      const s = scorePoint(lat, lon);
      let place = null;
      try { place = await reverseGeocode(lat, lon); } catch { /* offline */ }
      const idx = regionData().index;
      const nearby = {};
      for (const cat of ["supermarket", "doctor", "vet", "station", "pharmacy"]) {
        nearby[cat] = (idx[cat]?.within(lat, lon, cat === "vet" ? 4000 : 1500) || []).slice(0, 5).map((p) => ({ name: p.name, distance: p.distance, speciality: p.speciality }));
      }
      return json({ place, ...s, nearby });
    },
  });

  const searchListings = betaZodTool({
    name: "search_listings",
    description: "Durchsucht die gespeicherten Wohnungen (gecrawlt von ImmoScout24/Immowelt) mit den Nutzerfiltern. Optional Umkreis um einen Punkt und Filter-Overrides. Liefert Lage-Score, Warmmiete (ggf. geschätzt), Fläche, Zimmer, Energieklasse.",
    inputSchema: z.object({
      lat: z.number().optional(),
      lon: z.number().optional(),
      radius_m: z.number().min(200).max(20000).optional(),
      sort: z.enum(["score", "price", "value"]).optional().describe("score = beste Lage, price = günstigste, value = Lage pro Euro"),
      limit: z.number().int().min(1).max(40).optional(),
      max_warm_rent: z.number().optional(),
      min_rooms: z.number().optional(),
      min_area: z.number().optional(),
    }),
    run: async (a) => {
      const filters = {};
      if (a.max_warm_rent) filters.maxWarmRent = a.max_warm_rent;
      if (a.min_rooms) filters.minRooms = a.min_rooms;
      if (a.min_area) filters.minArea = a.min_area;
      const near = a.lat != null && a.lon != null ? { lat: a.lat, lon: a.lon, radius: a.radius_m || 2000 } : undefined;
      const list = queryListings({ filters, near, sort: a.sort || "score", limit: a.limit || 15, onlyInRegion: true });
      return json({
        total: getState().listings.length,
        results: list.map((l) => ({
          id: `${l.source}:${l.id}`, title: l.title, address: l.address, district: l.district,
          warmRent: l.warmRent, warmRentEstimated: l.warmRentEstimated, coldRent: l.coldRent,
          area: l.area, rooms: l.rooms, energyClass: l.energyClass, availableFrom: l.availableFrom,
          locationScore: l.locationScore, commute: l.commute, url: l.url, lat: l.lat, lon: l.lon,
        })),
      });
    },
  });

  const markRecommendation = betaZodTool({
    name: "mark_recommendation",
    description: "Markiert ein empfohlenes Wohngebiet auf der Karte des Nutzers. Rang 1 = beste Empfehlung.",
    inputSchema: z.object({
      rank: z.number().int().min(1).max(10),
      title: z.string().describe("Name des Gebiets, z.B. 'Köln-Ehrenfeld'"),
      lat: z.number(),
      lon: z.number(),
      radius_m: z.number().min(300).max(5000).describe("Ausdehnung des Gebiets"),
      reason: z.string().describe("1-2 Sätze Begründung"),
      listing_ids: z.array(z.string()).optional().describe("IDs passender Wohnungen (source:id)"),
    }),
    run: async (r) => {
      recommendations.push(r);
      return "Markiert.";
    },
  });

  return [getUserProfile, getTopAreas, inspectLocation, searchListings, markRecommendation];
}

/**
 * Führt den Agenten aus. onEvent erhält Fortschritts-Events für die Oberfläche.
 * @returns {Promise<{text: string, recommendations: object[]}>}
 */
export async function runAgent(userMessage, onEvent = () => {}, { client = new Anthropic() } = {}) {
  // new Anthropic() nutzt ANTHROPIC_API_KEY oder ein `ant auth login`-Profil
  const recommendations = [];
  const tools = buildTools(recommendations);

  const runner = client.beta.messages.toolRunner({
    model: config.claudeModel,
    max_tokens: 16000,
    max_iterations: 25,
    thinking: { type: "adaptive" },
    output_config: { effort: config.claudeEffort },
    // Bei einer (seltenen) Ablehnung durch Sicherheitsfilter automatisch auf ein Fallback-Modell ausweichen
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    system: SYSTEM,
    tools,
    messages: [{ role: "user", content: userMessage || "Finde die besten Wohnorte und passende Wohnungen für mich." }],
  });

  let last = null;
  for await (const message of runner) {
    last = message;
    for (const b of message.content) {
      if (b.type === "tool_use") onEvent({ type: "tool", name: b.name, input: b.input });
      else if (b.type === "text" && b.text.trim()) onEvent({ type: "text", text: b.text });
    }
  }
  if (!last) throw new Error("Keine Antwort vom Modell erhalten.");
  if (last.stop_reason === "refusal") throw new Error("Die Anfrage wurde vom Modell abgelehnt.");
  const text = last.content.filter((b) => b.type === "text").map((b) => b.text).join("\n\n");
  return { text, recommendations, stopReason: last.stop_reason };
}
