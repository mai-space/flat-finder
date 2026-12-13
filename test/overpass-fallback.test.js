import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "ff-op-"));
process.env.OVERPASS_URL = "https://a.example/api/interpreter,https://b.example/api/interpreter,https://c.example/api/interpreter";
const { overpass } = await import("../server/overpass.js");

test("Overpass: fällt bei Verbindungsfehler oder HTML-Fehlerseite auf den nächsten Server zurück", async () => {
  const calls = [];
  const orig = globalThis.fetch;
  globalThis.fetch = async (url) => {
    calls.push(new URL(url).host);
    if (url.includes("a.example")) throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
    if (url.includes("b.example")) return new Response("<html>Error: runtime error: open64 osm3s_osm_base</html>", { status: 200 });
    return new Response(JSON.stringify({ elements: [{ type: "node", id: 1 }] }), { status: 200 });
  };
  try {
    const r = await overpass("[out:json];node(1);out;");
    assert.equal(r.elements.length, 1);
    assert.deepEqual(calls, ["a.example", "b.example", "c.example"]);
    // zweiter Aufruf kommt aus dem Cache
    await overpass("[out:json];node(1);out;");
    assert.equal(calls.length, 3);
    globalThis.fetch = async () => { throw new TypeError("fetch failed"); };
    await assert.rejects(overpass("[out:json];node(2);out;"), /Kein Overpass-Server erreichbar/);
  } finally {
    globalThis.fetch = orig;
  }
});
