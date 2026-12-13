import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Isoliertes Datenverzeichnis für Tests
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "ff-test-"));

const { parseNumber, parseListingsPage, looksBlocked } = await import("../server/listings/parse.js");
const { withWarmRent, matchesFilters, normEnergyClass, classFromKwh } = await import("../server/listings/warmrent.js");
const { parseRoutes, classifyRoute, parsePois, tilesForBBox } = await import("../server/overpass.js");
const { pointInPolygon, SpatialIndex, distance } = await import("../server/geo.js");
const { setRegionData } = await import("../server/regiondata.js");
const { scorePoint, scoreGrid, topAreas } = await import("../server/scoring.js");
const { getState } = await import("../server/store.js");
const { DEFAULT_REGION } = await import("../server/config.js");

test("parseNumber versteht deutsche Formate", () => {
  assert.equal(parseNumber("1.234,56 €"), 1234.56);
  assert.equal(parseNumber("850 €"), 850);
  assert.equal(parseNumber("75,5 m²"), 75.5);
  assert.equal(parseNumber("1.200"), 1200);
  assert.equal(parseNumber("3"), 3);
  assert.equal(parseNumber({ value: 920 }), 920);
  assert.equal(parseNumber("k.A."), null);
});

test("IS24-artige Ergebnisseite (resultListModel) wird geparst", () => {
  const model = {
    searchResponseModel: {
      "resultlist.resultlist": {
        resultlistEntries: [{
          resultlistEntry: [
            {
              "@id": "151234567",
              "resultlist.realEstate": {
                "@xsi.type": "search:ApartmentRent",
                title: "Helle 3-Zimmer-Wohnung mit Balkon",
                address: { street: "Venloer Str.", houseNumber: "300", postcode: "50823", city: "Köln", quarter: "Ehrenfeld", wgs84Coordinate: { latitude: 50.9512, longitude: 6.9155 } },
                price: { value: 1050.0, currency: "EUR" },
                calculatedTotalRent: { totalRent: { value: 1320.0 } },
                livingSpace: 78.5,
                numberOfRooms: 3,
                energyEfficiencyClass: "C",
              },
            },
            {
              "@id": "151234568",
              "resultlist.realEstate": {
                title: "2 Zimmer Altbau",
                address: { postcode: "50674", city: "Köln", quarter: "Neustadt-Süd" },
                price: { value: 890 },
                livingSpace: 55,
                numberOfRooms: 2,
              },
            },
          ],
        }],
      },
    },
  };
  const html = `<html><head><title>ImmoScout24</title></head><body><script>
    IS24.resultList = { resultListModel: ${JSON.stringify(model)}, other: 1 };
  </script></body></html>`;
  const res = parseListingsPage(html, { url: "https://www.immobilienscout24.de/Suche/de/nordrhein-westfalen/koeln/wohnung-mieten" });
  assert.equal(res.length, 2);
  const a = res.find((l) => l.id === "151234567");
  assert.equal(a.source, "immoscout");
  assert.equal(a.coldRent, 1050);
  assert.equal(a.warmRent, 1320);
  assert.equal(a.area, 78.5);
  assert.equal(a.rooms, 3);
  assert.equal(a.lat, 50.9512);
  assert.equal(a.energyClass, "C");
  assert.equal(a.url, "https://www.immobilienscout24.de/expose/151234567");
  assert.match(a.address, /Venloer Str\. 300, 50823 Köln/);
  const b = res.find((l) => l.id === "151234568");
  assert.equal(b.lat, null);
  assert.equal(b.warmRent, null);
});

test("Immowelt-artiger JSON.parse-Blob mit facts-Arrays wird geparst", () => {
  const data = {
    "classified-serp-init-data": {
      pageProps: {
        classifieds: [
          {
            id: "2abc3",
            url: "/expose/2abc3",
            hardFacts: {
              title: "Gemütliche Wohnung in Sülz",
              price: { value: "980 €", formatted: "980 €" },
              facts: [
                { type: "numberOfRooms", value: "2,5 Zimmer" },
                { type: "livingSpace", value: "64 m²" },
              ],
            },
            location: { address: { city: "Köln", zipCode: "50937", district: "Sülz" } },
            energyClass: "B",
          },
        ],
      },
    },
  };
  const escaped = JSON.stringify(JSON.stringify(data));
  const html = `<html><body>immowelt<script>window["__UFRN_FETCHER__"]=JSON.parse(${escaped});</script></body></html>`;
  const res = parseListingsPage(html, { url: "https://www.immowelt.de/classified-search?x=1" });
  assert.equal(res.length, 1);
  const l = res[0];
  assert.equal(l.source, "immowelt");
  assert.equal(l.coldRent, 980);
  assert.equal(l.rooms, 2.5);
  assert.equal(l.area, 64);
  assert.equal(l.energyClass, "B");
  assert.equal(l.url, "https://www.immowelt.de/expose/2abc3");
  assert.equal(l.district, "Sülz");
});

test("Kaufpreise und Nicht-Inserate werden ignoriert", () => {
  const res = parseListingsPage(JSON.stringify({ items: [{ id: 1, price: 450000, livingSpace: 90 }, { id: 2, price: 20 }] }), { source: "immowelt" });
  assert.equal(res.length, 0);
});

test("Bot-Schutz wird erkannt", () => {
  assert.ok(looksBlocked(403, ""));
  assert.ok(looksBlocked(200, "<html>Ich bin kein Roboter</html>"));
  assert.ok(!looksBlocked(200, "<html>ok</html>"));
});

test("Warmmiete: explizit, aus NK, geschätzt", () => {
  assert.deepEqual([withWarmRent({ warmRent: 1000, coldRent: 800 }).warmRent, withWarmRent({ warmRent: 1000 }).warmRentEstimated], [1000, false]);
  const a = withWarmRent({ coldRent: 800, serviceCharge: 150, heatingCosts: 80 });
  assert.equal(a.warmRent, 1030);
  assert.equal(a.warmRentEstimated, false);
  const b = withWarmRent({ coldRent: 800, area: 60, energyClass: "B" });
  assert.equal(b.warmRent, Math.round(800 + 60 * (2.6 + 0.8)));
  assert.equal(b.warmRentEstimated, true);
  assert.equal(normEnergyClass("A_PLUS"), "A+");
  assert.equal(normEnergyClass("Klasse d"), "D");
  assert.equal(classFromKwh(120), "D");
  assert.equal(classFromKwh(140), "E");
});

test("Filter", () => {
  const l = { warmRent: 1100, rooms: 3, area: 70, energyClass: "D" };
  assert.ok(matchesFilters(l, { maxWarmRent: 1200, minRooms: 2, minArea: 60, maxEnergyClass: "D" }));
  assert.ok(!matchesFilters(l, { maxEnergyClass: "C" }));
  assert.ok(!matchesFilters(l, { maxWarmRent: 1000 }));
  assert.ok(matchesFilters({ ...l, energyClass: null }, { maxEnergyClass: "B" }), "unbekannte Klasse wird nicht ausgeschlossen");
});

test("ÖPNV: Klassifizierung und Zusammenlegen der Richtungen", () => {
  assert.equal(classifyRoute({ route: "train", ref: "S 11" }), "sbahn");
  assert.equal(classifyRoute({ route: "train", ref: "RE 1" }), "regio");
  assert.equal(classifyRoute({ route: "train", ref: "ICE 10", service: "high_speed" }), null);
  assert.equal(classifyRoute({ route: "tram", ref: "13" }), "tram");
  assert.equal(classifyRoute({ route: "light_rail", ref: "U79" }), "ubahn");
  assert.equal(classifyRoute({ route: "subway", ref: "U1" }), "ubahn");
  assert.equal(classifyRoute({ route: "bus", ref: "136" }), "bus");
  const json = {
    elements: [
      { type: "relation", id: 1, tags: { route: "train", ref: "S 11", network: "VRS", colour: "008d4f" }, members: [
        { type: "way", ref: 10, role: "", geometry: [{ lat: 50.94, lon: 6.95 }, { lat: 50.95, lon: 6.96 }] },
        { type: "node", ref: 100, role: "stop", lat: 50.94, lon: 6.95 },
      ] },
      { type: "relation", id: 2, tags: { route: "train", ref: "S 11", network: "VRS" }, members: [
        { type: "way", ref: 10, role: "", geometry: [{ lat: 50.95, lon: 6.96 }, { lat: 50.94, lon: 6.95 }] },
        { type: "way", ref: 11, role: "", geometry: [{ lat: 50.95, lon: 6.96 }, { lat: 50.96, lon: 6.97 }] },
      ] },
    ],
  };
  const r = parseRoutes(json);
  assert.equal(r.lines.length, 1);
  assert.equal(r.lines[0].ways.length, 2);
  assert.equal(r.lines[0].colour, "#008d4f");
  assert.deepEqual(r.stops[0].lines, ["sbahn:S 11"]);
  assert.ok(tilesForBBox({ south: 50.9, west: 6.9, north: 51.05, east: 7.05 }).length === 4);
});

test("Geo-Helfer", () => {
  assert.ok(pointInPolygon(50.94, 6.96, DEFAULT_REGION.polygon), "Köln liegt in der Region");
  assert.ok(pointInPolygon(51.22, 6.78, DEFAULT_REGION.polygon), "Düsseldorf liegt in der Region");
  assert.ok(pointInPolygon(50.80, 6.49, DEFAULT_REGION.polygon), "Düren liegt in der Region");
  assert.ok(pointInPolygon(51.04, 7.00, DEFAULT_REGION.polygon), "Leverkusen liegt in der Region");
  assert.ok(!pointInPolygon(50.73, 7.10, DEFAULT_REGION.polygon), "Bonn liegt außerhalb");
  assert.ok(!pointInPolygon(51.45, 7.01, DEFAULT_REGION.polygon), "Essen liegt außerhalb");
  const d = distance(50.9375, 6.9603, 51.2277, 6.7735);
  assert.ok(d > 34000 && d < 36000);
  const idx = new SpatialIndex([{ lat: 50.94, lon: 6.96 }, { lat: 50.95, lon: 6.97 }]);
  assert.equal(idx.within(50.94, 6.96, 100).length, 1);
  assert.ok(idx.nearest(50.9401, 6.9601).distance < 20);
});

test("Scoring bevorzugt gut versorgte Lage nahe Arbeit", () => {
  const pois = parsePois({ elements: [
    { type: "node", id: 1, lat: 50.9400, lon: 6.9600, tags: { shop: "supermarket", name: "REWE" } },
    { type: "node", id: 2, lat: 50.9405, lon: 6.9610, tags: { amenity: "doctors", name: "Praxis" } },
    { type: "node", id: 3, lat: 50.9410, lon: 6.9590, tags: { amenity: "veterinary", name: "Tierarzt" } },
    { type: "node", id: 4, lat: 50.9420, lon: 6.9580, tags: { railway: "station", name: "Köln Hbf" } },
    { type: "node", id: 5, lat: 50.9401, lon: 6.9605, tags: { highway: "bus_stop", name: "Halt" } },
  ] });
  assert.equal(pois.length, 5);
  setRegionData(pois, { lines: [], stops: [{ id: 9, lat: 50.942, lon: 6.958, lines: ["sbahn:S 11", "regio:RE 1"], types: ["sbahn", "regio"] }] });
  getState().places = [{ id: "w", kind: "work", name: "Büro", lat: 50.945, lon: 6.965, weight: 5, mode: "transit" }];
  const good = scorePoint(50.9402, 6.9602);
  const bad = scorePoint(50.80, 6.60);
  assert.ok(good.score > 70, `gut: ${good.score}`);
  assert.ok(bad.score < 25, `schlecht: ${bad.score}`);
  assert.equal(good.commute[0].name, "Büro");
  assert.ok(good.transit.railLines.includes("sbahn S 11"));
  const grid = scoreGrid({ step: 3000 });
  assert.ok(grid.cells.length > 50);
  const top = topAreas(grid, 3);
  assert.equal(top.length, 3);
  assert.ok(top[0].score >= top[1].score);
});

test("Autobahnen: Parsing, Anbindung, Lärm und Auto-Fahrzeit", async () => {
  const { parseMotorways } = await import("../server/overpass.js");
  const { carMinutes } = await import("../server/scoring.js");
  // A 4 von Kerpen (West) nach Köln (Ost), plus Auffahrt-Rampe (wird ignoriert)
  const mws = parseMotorways({ elements: [
    { type: "way", id: 1, tags: { highway: "motorway", ref: "A 4" }, geometry: [{ lat: 50.88, lon: 6.65 }, { lat: 50.90, lon: 6.80 }] },
    { type: "way", id: 2, tags: { highway: "motorway", ref: "A 4" }, geometry: [{ lat: 50.90, lon: 6.80 }, { lat: 50.92, lon: 6.93 }] },
    { type: "way", id: 3, tags: { highway: "motorway_link" }, geometry: [{ lat: 50.9, lon: 6.8 }, { lat: 50.91, lon: 6.8 }] },
    { type: "way", id: 4, tags: { highway: "motorway", ref: "A 1;A 61" }, geometry: [{ lat: 50.95, lon: 6.85 }, { lat: 51.0, lon: 6.85 }] },
  ] });
  assert.deepEqual(mws.map((m) => m.ref), ["A 1", "A 4"]);
  assert.equal(mws.find((m) => m.ref === "A 4").ways.length, 2);

  const pois = parsePois({ elements: [
    { type: "node", id: 10, lat: 50.881, lon: 6.66, tags: { highway: "motorway_junction", name: "Kerpen", ref: "8" } },
    { type: "node", id: 11, lat: 50.919, lon: 6.92, tags: { highway: "motorway_junction", name: "Köln-Lindenthal", ref: "12" } },
    { type: "node", id: 12, lat: 50.90, lon: 6.80, tags: { highway: "motorway_junction", name: "Kreuz Köln-West", ref: "10" } },
  ] });
  assert.equal(pois.length, 3);
  assert.equal(pois[0].name, "Kerpen (8)");
  setRegionData(pois, { lines: [], stops: [] }, mws);

  // direkt an der A 4 → Lärm-Score 0; 1 km entfernt → voll
  const atMotorway = scorePoint(50.90, 6.801);
  assert.equal(atMotorway.parts.motorwayNoise, 0);
  assert.equal(atMotorway.motorway.nearestMotorway.ref, "A 4");
  // Kreuz zählt nicht als Auffahrt
  assert.notEqual(atMotorway.motorway.nearestAccess.name, "Kreuz Köln-West (10)");
  const quiet = scorePoint(50.93, 6.92);
  assert.equal(quiet.parts.motorwayNoise, 100);
  assert.ok(quiet.parts.motorway > 80, "Auffahrt Köln-Lindenthal ist nah");

  // Kerpen → Köln-Lindenthal (~20 km): über die Autobahn deutlich schneller als Stadtverkehr
  const viaA4 = carMinutes(50.885, 6.665, 50.925, 6.925);
  assert.ok(viaA4 >= 18 && viaA4 <= 35, `Kerpen→Köln: ${viaA4} min`);
  setRegionData(pois.filter((p) => false), { lines: [], stops: [] }, []);
  const noMotorway = carMinutes(50.885, 6.665, 50.925, 6.925);
  assert.ok(noMotorway > viaA4 + 10, `ohne Autobahn: ${noMotorway} min`);
});

test("Grünflächen: Parks, Hundewiesen, Felder/Wald – Abstand zum Rand", async () => {
  const { parseGreen, classifyGreen } = await import("../server/overpass.js");
  assert.equal(classifyGreen({ landuse: "farmland" }).sub, "Feld");
  assert.equal(classifyGreen({ natural: "wood" }).sub, "Wald");
  assert.equal(classifyGreen({ leisure: "dog_park" }).kind, "dog_park");
  assert.equal(classifyGreen({ landuse: "residential" }), null);
  // großer Wald: 2 km breit. Zentrum weit weg, Rand nah – zählt muss der Rand.
  const square = (s, w, n, e) => [{ lat: s, lon: w }, { lat: s, lon: e }, { lat: n, lon: e }, { lat: n, lon: w }, { lat: s, lon: w }];
  const green = parseGreen({ elements: [
    { type: "relation", id: 1, tags: { type: "multipolygon", landuse: "forest", name: "Königsforst" }, members: [
      { type: "way", role: "outer", geometry: square(50.92, 7.10, 50.94, 7.13) },
      { type: "way", role: "inner", geometry: square(50.925, 7.11, 50.93, 7.12) },
    ] },
    { type: "way", id: 2, tags: { leisure: "park", name: "Stadtgarten" }, geometry: square(50.940, 6.930, 50.942, 6.934) },
    { type: "node", id: 3, lat: 50.9435, lon: 6.935, tags: { leisure: "dog_park", name: "Hundewiese" } },
  ] });
  assert.equal(green.length, 3);
  assert.equal(green[0].ways.length, 1, "innere Ringe werden ignoriert");
  setRegionData([], { lines: [], stops: [] }, [], green);

  const nearPark = scorePoint(50.9425, 6.932); // ~55 m nördlich vom Stadtgarten
  assert.equal(nearPark.green.park.name, "Stadtgarten");
  assert.ok(nearPark.green.park.distance < 120);
  assert.ok(nearPark.parts.park > 90, `park: ${nearPark.parts.park}`);
  assert.ok(nearPark.parts.nature < 5, "Wald ist ~12 km entfernt");

  const forestEdge = scorePoint(50.93, 7.097); // ~200 m westlich vom Waldrand
  assert.equal(forestEdge.green.nature.type, "Wald");
  assert.ok(forestEdge.green.nature.distance < 300, `Rand: ${forestEdge.green.nature.distance}`);
  assert.equal(forestEdge.parts.nature, 100);
});
