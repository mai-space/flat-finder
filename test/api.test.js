// End-to-End: REST-API + MCP-Server gegen eine echte Server-Instanz (ohne Netzwerkzugriffe nach außen).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "ff-api-"));
const { createApp } = await import("../server/index.js");
const { setRegionData } = await import("../server/regiondata.js");
const { parsePois } = await import("../server/overpass.js");

let server, base;
before(async () => {
  setRegionData(
    parsePois({ elements: [
      { type: "node", id: 1, lat: 50.94, lon: 6.96, tags: { shop: "supermarket", name: "REWE" } },
      { type: "node", id: 2, lat: 50.95, lon: 6.92, tags: { amenity: "veterinary", name: "Tierarzt" } },
    ] }),
    { lines: [{ id: "x", type: "sbahn", ref: "S 11", name: "S 11", colour: "#008d4f", ways: [[[50.94, 6.95], [50.95, 6.96]]] }], stops: [{ id: 1, lat: 50.94, lon: 6.95, lines: ["sbahn:S 11"], types: ["sbahn"] }] },
  );
  server = createApp().listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}`;
  process.env.FLAT_FINDER_URL = base;
});
after(() => server.close());

const j = async (method, p, body) => {
  const r = await fetch(base + p, { method, headers: { "Content-Type": "application/json" }, body: body && JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
};

test("REST: Zustand, Orte, Filter, Scores, Wohnungen", async () => {
  let r = await j("GET", "/api/meta");
  assert.equal(r.body.data.status, "ready");
  r = await j("POST", "/api/places", { kind: "work", name: "Büro", lat: 50.9413, lon: 6.9583, weight: 5 });
  assert.equal(r.status, 200);
  r = await j("PATCH", "/api/state", { filters: { maxWarmRent: 1500, minRooms: 2 } });
  assert.equal(r.body.filters.maxWarmRent, 1500);
  assert.equal(r.body.places.length, 1);
  r = await j("GET", "/api/score/point?lat=50.94&lon=6.955");
  assert.ok(r.body.score > 0);
  r = await j("POST", "/api/score/grid", { step: 3000 });
  assert.ok(r.body.cells.length > 0 && r.body.top.length > 0);
  r = await j("POST", "/api/listings/demo");
  assert.equal(r.body.added, 60);
  r = await j("GET", "/api/listings?sort=price");
  assert.ok(r.body.length > 0);
  assert.ok(r.body.every((l) => l.warmRent <= 1500 && l.rooms >= 2));
  for (let i = 1; i < r.body.length; i++) assert.ok(r.body[i - 1].warmRent <= r.body[i].warmRent);
  r = await j("GET", "/api/transit/rail");
  assert.equal(r.body.lines.length, 1);
  const html = await (await fetch(base + "/")).text();
  assert.match(html, /Flat Finder/);
  assert.equal((await fetch(base + "/vendor/leaflet/leaflet.js")).status, 200);
});

test("REST: HTML-Import", async () => {
  const data = { resultListModel: { items: [{ "@id": "77", "resultlist.realEstate": { title: "Test", price: { value: 700 }, livingSpace: 50, numberOfRooms: 2, address: { city: "Köln", wgs84Coordinate: { latitude: 50.93, longitude: 6.95 } } } }] } };
  const html = `<html>immobilienscout24<script>var x = { resultListModel: ${JSON.stringify(data.resultListModel)} };</script></html>`;
  const r = await fetch(base + "/api/listings/import", { method: "POST", headers: { "Content-Type": "text/html" }, body: html });
  const b = await r.json();
  assert.equal(b.found, 1);
  assert.equal(b.added, 1);
});

test("MCP: Tools sind gelistet und steuern die App", async () => {
  const { createMcpServer } = await import("../server/mcp.js");
  const mcp = createMcpServer();
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await mcp.connect(st);
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(ct);
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name);
  for (const n of ["get_profile", "add_place", "set_filters", "set_weights", "top_areas", "inspect_location", "search_listings", "crawl_listings", "import_listings_html"]) assert.ok(names.includes(n), n);

  let res = await client.callTool({ name: "set_filters", arguments: { maxWarmRent: 1100, maxEnergyClass: "D" } });
  assert.ok(!res.isError, res.content[0].text);
  assert.equal(JSON.parse(res.content[0].text).maxWarmRent, 1100);

  res = await client.callTool({ name: "add_place", arguments: { kind: "family", name: "Eltern", lat: 50.88, lon: 6.88, weight: 2 } });
  assert.ok(!res.isError, res.content[0].text);

  res = await client.callTool({ name: "search_listings", arguments: { sort: "price", limit: 5 } });
  const list = JSON.parse(res.content[0].text);
  assert.ok(list.length > 0 && list.every((l) => l.warmRent <= 1100));

  res = await client.callTool({ name: "inspect_location", arguments: { lat: 50.94, lon: 6.96 } });
  assert.ok(JSON.parse(res.content[0].text).score >= 0);

  res = await client.callTool({ name: "get_profile", arguments: {} });
  assert.equal(JSON.parse(res.content[0].text).places.length, 2);
  await client.close();
});

test("Agent: Tool-Loop mit simulierter Claude-API", async () => {
  const Anthropic = (await import("@anthropic-ai/sdk")).default;
  const { runAgent } = await import("../server/agent.js");
  const bodies = [];
  const replies = [
    { content: [{ type: "tool_use", id: "t1", name: "get_user_profile", input: {} }, { type: "tool_use", id: "t2", name: "mark_recommendation", input: { rank: 1, title: "Köln-Ehrenfeld", lat: 50.95, lon: 6.92, radius_m: 1200, reason: "Nah am Büro" } }], stop_reason: "tool_use" },
    { content: [{ type: "text", text: "## Empfehlung\nEhrenfeld." }], stop_reason: "end_turn" },
  ];
  const fakeFetch = async (url, init) => {
    bodies.push(JSON.parse(init.body));
    const r = replies[bodies.length - 1];
    const msg = { id: "msg_" + bodies.length, type: "message", role: "assistant", model: "claude-opus-5-5", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 }, ...r };
    return new Response(JSON.stringify(msg), { status: 200, headers: { "content-type": "application/json" } });
  };
  const client = new Anthropic({ apiKey: "test", fetch: fakeFetch });
  const events = [];
  const out = await runAgent("Hilfe", (e) => events.push(e), { client });
  assert.equal(out.recommendations.length, 1);
  assert.match(out.text, /Ehrenfeld/);
  assert.equal(bodies[0].model, "claude-opus-5-5");
  assert.equal(bodies[0].fallbacks, "default");
  assert.deepEqual(bodies[0].thinking, { type: "adaptive" });
  const results = bodies[1].messages.at(-1).content;
  assert.equal(results.length, 2);
  assert.ok(results.every((b) => b.type === "tool_result"));
  assert.ok(JSON.parse(results[0].content[0]?.text ?? results[0].content).places);
  assert.ok(events.some((e) => e.type === "tool" && e.name === "mark_recommendation"));
});
