// Geokodierung über Nominatim (OSM). Max. 1 Anfrage/Sekunde, Ergebnisse werden gecacht.
import { config, DEFAULT_REGION, regionBBox } from "./config.js";
import { cacheKey, readCache, writeCache, fetchWithTimeout, throttle } from "./http.js";

const LONG = 90 * 86400000;

async function nominatim(pathAndQuery) {
  const url = `${config.nominatimUrl}${pathAndQuery}`;
  const key = cacheKey("nominatim", url);
  const cached = readCache(key, LONG);
  if (cached !== undefined) return cached;
  await throttle("nominatim", 1100);
  const res = await fetchWithTimeout(url, { headers: { "Accept-Language": "de" } }, 20000);
  if (!res.ok) throw new Error(`Nominatim HTTP ${res.status}`);
  const json = await res.json();
  writeCache(key, json);
  return json;
}

/** Sucht Adressen, bevorzugt innerhalb der Suchregion (aber nicht strikt). */
export async function geocode(q, { limit = 5 } = {}) {
  const b = regionBBox(DEFAULT_REGION.polygon);
  const params = new URLSearchParams({
    q,
    format: "jsonv2",
    addressdetails: "1",
    countrycodes: "de",
    limit: String(limit),
    viewbox: `${b.west - 0.3},${b.north + 0.3},${b.east + 0.3},${b.south - 0.3}`,
  });
  const json = await nominatim(`/search?${params}`);
  return json.map((r) => ({
    label: r.display_name,
    lat: Number(r.lat),
    lon: Number(r.lon),
    type: r.type,
  }));
}

export async function reverseGeocode(lat, lon) {
  const params = new URLSearchParams({ lat: String(lat), lon: String(lon), format: "jsonv2", zoom: "16", addressdetails: "1" });
  const r = await nominatim(`/reverse?${params}`);
  const a = r.address || {};
  return {
    label: r.display_name,
    suburb: a.suburb || a.city_district || a.quarter || a.neighbourhood || a.village,
    city: a.city || a.town || a.village || a.municipality,
    postcode: a.postcode,
  };
}
