// Zentrale Konfiguration. Werte können über Umgebungsvariablen (.env) überschrieben werden.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Minimaler .env-Loader (keine extra Abhängigkeit)
const envFile = path.join(ROOT, ".env");
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}

export const config = {
  port: Number(process.env.PORT || 3000),
  host: process.env.HOST || "127.0.0.1",
  dataDir: process.env.DATA_DIR || path.join(ROOT, "data"),
  // mehrere Server kommasepariert möglich – fällt einer aus, wird der nächste versucht
  overpassUrls: (process.env.OVERPASS_URL || "https://overpass-api.de/api/interpreter,https://overpass.kumi.systems/api/interpreter,https://overpass.private.coffee/api/interpreter")
    .split(",").map((s) => s.trim()).filter(Boolean),
  nominatimUrl: process.env.NOMINATIM_URL || "https://nominatim.openstreetmap.org",
  userAgent: process.env.HTTP_USER_AGENT || "flat-finder/1.0 (private, self-hosted)",
  cacheTtlDays: Number(process.env.CACHE_TTL_DAYS || 7),
  claudeModel: process.env.CLAUDE_MODEL || "claude-opus-5-5",
  claudeEffort: process.env.CLAUDE_EFFORT || "high",
};

// Suchregion: Köln und Umgebung. Äußere Grenze: Düsseldorf (Nord), Düren (West),
// Leverkusen (Ost). Polygon als [lat, lon], im Uhrzeigersinn.
export const DEFAULT_REGION = {
  name: "Köln & Umgebung (bis Düsseldorf / Düren / Leverkusen)",
  center: [50.9375, 6.9603],
  polygon: [
    [51.275, 6.70], // nördlich Düsseldorf
    [51.275, 6.86], // Düsseldorf Ost
    [51.07, 7.10], // Leverkusen Ost
    [50.92, 7.13], // Köln Ost (Rath/Heumar)
    [50.80, 7.05], // Köln Süd (Porz/Wahn)
    [50.76, 6.85], // Brühl/Hürth Süd
    [50.74, 6.50], // südlich Düren
    [50.80, 6.42], // westlich Düren
    [50.92, 6.45], // nordwestlich Düren
    [51.15, 6.62], // Neuss/Dormagen West
  ],
};

export function regionBBox(polygon) {
  const lats = polygon.map((p) => p[0]);
  const lons = polygon.map((p) => p[1]);
  return { south: Math.min(...lats), west: Math.min(...lons), north: Math.max(...lats), east: Math.max(...lons) };
}

fs.mkdirSync(path.join(config.dataDir, "cache"), { recursive: true });
