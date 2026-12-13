// Extrahiert Wohnungsinserate aus HTML/JSON von Immobilienportalen.
// Statt fragiler CSS-Selektoren werden eingebettete JSON-Daten (Next.js-State,
// JSON.parse(...)-Blobs, IS24 resultListModel, JSON-LD) gesucht und rekursiv nach
// "inseratähnlichen" Objekten durchsucht. Das übersteht Layout-Änderungen deutlich besser.
import * as cheerio from "cheerio";

// ---------- Zahlen ----------

/** "1.234,56 €" → 1234.56, "75 m²" → 75, 850 → 850 */
export function parseNumber(v) {
  if (v == null) return null;
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "object") return parseNumber(v.value ?? v.amount ?? v.formatted ?? null);
  let s = String(v).replace(/\s| |€|EUR|m²|m2|qm|Zi\.?|Zimmer/gi, "");
  const m = s.match(/-?[\d.,]+/);
  if (!m) return null;
  s = m[0];
  if (/,\d{1,2}$/.test(s)) s = s.replace(/\./g, "").replace(",", "."); // deutsch
  else if (/\.\d{3}(\D|$)/.test(s) && !/\.\d{1,2}$/.test(s)) s = s.replace(/\./g, ""); // 1.234
  else s = s.replace(/,/g, "");
  const n = parseFloat(s);
  return Number.isFinite(n) ? n : null;
}

// ---------- JSON-Blobs aus HTML ----------

/** Liest ab `start` (Position einer '{' oder '[') ein balanciertes JSON-Objekt. */
export function readBalanced(text, start) {
  let depth = 0, inStr = false, q = "";
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (c === "\\") i++;
      else if (c === q) inStr = false;
      continue;
    }
    if (c === '"' || c === "'") { inStr = true; q = c; }
    else if (c === "{" || c === "[") depth++;
    else if (c === "}" || c === "]") { depth--; if (depth === 0) return text.slice(start, i + 1); }
  }
  return null;
}

function tryJson(s) {
  try { return JSON.parse(s); } catch { return undefined; }
}

export function extractJsonBlobs(html) {
  const blobs = [];
  const $ = cheerio.load(html);
  $('script[type="application/json"], script[type="application/ld+json"], script#__NEXT_DATA__').each((_, el) => {
    const j = tryJson($(el).text());
    if (j !== undefined) blobs.push(j);
  });
  $("script:not([src])").each((_, el) => {
    const text = $(el).text();
    if (!text || text.length < 50) return;
    // JSON.parse("…escaped…")
    for (const m of text.matchAll(/JSON\.parse\(\s*("(?:[^"\\]|\\.)*")\s*\)/g)) {
      const inner = tryJson(m[1]);
      if (typeof inner === "string") { const j = tryJson(inner); if (j !== undefined) blobs.push(j); }
    }
    // bekannte Variablen: IS24 resultListModel, window.__INITIAL_STATE__ etc.
    for (const m of text.matchAll(/(resultListModel|__INITIAL_STATE__|__PRELOADED_STATE__|__NUXT__|keyValues|searchResponseModel)\s*[:=]\s*(?=[{[])/g)) {
      const s = readBalanced(text, m.index + m[0].length);
      const j = s && tryJson(s);
      if (j !== undefined) blobs.push(j);
    }
    // reines JSON in Script
    const t = text.trim();
    if ((t.startsWith("{") || t.startsWith("[")) && t.length > 100) { const j = tryJson(t); if (j !== undefined) blobs.push(j); }
  });
  return blobs;
}

// ---------- Inserate erkennen ----------

const KEYS = {
  id: ["id", "@id", "exposeid", "realestateid", "onlineid", "globalobjectkey", "estateid", "classifiedid", "listingid"],
  cold: ["baserent", "coldrent", "kaltmiete", "netrent", "rentcold", "nettokaltmiete"],
  warm: ["totalrent", "warmrent", "warmmiete", "calculatedtotalrent", "rentwarm", "gesamtmiete", "totalprice"],
  price: ["price", "rent", "miete", "pricevalue"],
  service: ["servicecharge", "nebenkosten", "additionalcosts", "operatingcosts", "utilities"],
  heating: ["heatingcosts", "heizkosten"],
  area: ["livingspace", "livingarea", "wohnflaeche", "wohnfläche", "area", "surface", "space", "size"],
  rooms: ["numberofrooms", "rooms", "zimmer", "roomcount", "nbrooms"],
  lat: ["latitude", "lat"],
  lon: ["longitude", "lon", "lng"],
  energyClass: ["energyefficiencyclass", "energyclass", "energieeffizienzklasse", "efficiencyclass", "energyefficiency"],
  energyValue: ["energyconsumption", "thermalcharacteristic", "endenergiebedarf", "energyconsumptionvalue", "finalenergydemand"],
  title: ["title", "headline", "name"],
  url: ["url", "link", "href", "exposeurl", "detailurl"],
  city: ["city", "ort", "town", "locality", "addresslocality"],
  zip: ["postcode", "zipcode", "zip", "plz", "postalcode"],
  street: ["street", "streetaddress", "strasse"],
  houseNumber: ["housenumber"],
  district: ["quarter", "district", "suburb", "stadtteil", "neighbourhood", "region"],
  available: ["freefrom", "availablefrom", "bezugsfrei", "availability"],
  image: ["titlepicture", "image", "picture", "mainimage", "thumbnail"],
  heatingType: ["heatingtype", "heizungsart", "firingtypes"],
  year: ["constructionyear", "baujahr", "yearconstructed"],
};

/**
 * Flacht ein Objekt (bis Tiefe 4) zu lowercase-key → Wert ab. Arrays wie
 * [{type:"numberOfRooms", value:"3"}] oder [{label:"Zimmer", value:"3"}] werden aufgelöst.
 */
function flatten(obj, depth = 0, out = new Map()) {
  if (!obj || typeof obj !== "object" || depth > 4) return out;
  if (Array.isArray(obj)) {
    for (const it of obj) {
      if (it && typeof it === "object" && !Array.isArray(it)) {
        const k = it.type ?? it.key ?? it.label ?? it.name;
        if (typeof k === "string" && (it.value != null || it.formatted != null) && typeof (it.value ?? it.formatted) !== "object") {
          const kk = k.toLowerCase().replace(/[\s_-]/g, "");
          if (!out.has(kk)) out.set(kk, it.value ?? it.formatted);
        }
        // Arrays von Listings nicht flachklopfen
        if (depth < 3 && !looksLikeListingCandidate(it)) flatten(it, depth + 1, out);
      }
    }
    return out;
  }
  for (const [k, v] of Object.entries(obj)) {
    const kk = k.toLowerCase().replace(/[\s_-]/g, "").replace(/^.*\./, "");
    if (v !== null && typeof v === "object") {
      // Objekte mit value-Feld (z.B. price: {value: 850}) direkt nutzbar machen
      if (!Array.isArray(v) && (v.value != null || v.amount != null) && !out.has(kk)) out.set(kk, v.value ?? v.amount);
      if (!Array.isArray(v) && v.latitude != null && !out.has("latitude")) { out.set("latitude", v.latitude); out.set("longitude", v.longitude); }
      flatten(v, depth + 1, out);
    } else if (!out.has(kk)) out.set(kk, v);
  }
  return out;
}

function pick(flat, keys) {
  for (const k of keys) if (flat.has(k) && flat.get(k) !== "" && flat.get(k) != null) return flat.get(k);
  return null;
}

function looksLikeListingCandidate(o) {
  if (!o || typeof o !== "object" || Array.isArray(o)) return false;
  const keys = Object.keys(o).map((k) => k.toLowerCase());
  return keys.some((k) => /price|rent|miete|realestate|hardfacts/.test(k));
}

/** Versucht, aus einem Objekt ein Inserat zu machen. Gibt null zurück, wenn es keins ist. */
export function toListing(obj, source) {
  if (!looksLikeListingCandidate(obj)) return null;
  const flat = flatten(obj);
  const cold = parseNumber(pick(flat, KEYS.cold));
  let warm = parseNumber(pick(flat, KEYS.warm));
  const price = parseNumber(pick(flat, KEYS.price));
  const area = parseNumber(pick(flat, KEYS.area));
  const rooms = parseNumber(pick(flat, KEYS.rooms));
  const id = pick(flat, KEYS.id);
  const coldRent = cold ?? (price && price !== warm ? price : null);
  if (!(coldRent > 0 || warm > 0)) return null;
  if (!(area > 0 || rooms > 0)) return null;
  if (id == null) return null;
  // Plausibilität (Miete, keine Kaufpreise)
  const rent = warm || coldRent;
  if (rent < 100 || rent > 15000) return null;
  if (area && (area < 8 || area > 1000)) return null;
  if (rooms && rooms > 20) return null;
  if (warm && coldRent && warm < coldRent) warm = null;

  let lat = parseNumber(pick(flat, KEYS.lat));
  let lon = parseNumber(pick(flat, KEYS.lon));
  if (!(Math.abs(lat) > 0 && Math.abs(lon) > 0)) { lat = null; lon = null; }

  const street = [pick(flat, KEYS.street), pick(flat, KEYS.houseNumber)].filter((x) => typeof x === "string" || typeof x === "number").join(" ");
  const zip = pick(flat, KEYS.zip);
  const city = pick(flat, KEYS.city);
  const district = pick(flat, KEYS.district);
  let url = pick(flat, KEYS.url);
  if (typeof url !== "string" || !/^(https?:)?\//.test(url)) url = null;
  let image = pick(flat, KEYS.image);
  if (image && typeof image === "object") image = image.url || image.href || null;
  if (typeof image === "string") image = image.replace("%WIDTH%", "400").replace("%HEIGHT%", "300");
  const str = (v) => (typeof v === "string" || typeof v === "number" ? String(v).trim() : null);

  const sid = String(id).replace(/^.*\//, "");
  return {
    id: sid,
    source,
    title: str(pick(flat, KEYS.title)) || "Wohnung",
    url: url ? absoluteUrl(url, source) : defaultExposeUrl(source, sid),
    address: [str(street), [str(zip), str(city)].filter(Boolean).join(" ")].filter(Boolean).join(", ") || null,
    district: str(district),
    city: str(city),
    lat, lon,
    coldRent: coldRent || null,
    warmRent: warm || null,
    serviceCharge: parseNumber(pick(flat, KEYS.service)),
    heatingCosts: parseNumber(pick(flat, KEYS.heating)),
    area, rooms,
    energyClass: str(pick(flat, KEYS.energyClass)),
    energyValue: parseNumber(pick(flat, KEYS.energyValue)),
    heatingType: str(pick(flat, KEYS.heatingType)),
    constructionYear: parseNumber(pick(flat, KEYS.year)),
    availableFrom: str(pick(flat, KEYS.available)),
    image: typeof image === "string" ? image : null,
    fetchedAt: new Date().toISOString(),
  };
}

function absoluteUrl(u, source) {
  if (u.startsWith("//")) return "https:" + u;
  if (u.startsWith("/")) return (source === "immoscout" ? "https://www.immobilienscout24.de" : "https://www.immowelt.de") + u;
  return u;
}

function defaultExposeUrl(source, id) {
  if (source === "immoscout") return `https://www.immobilienscout24.de/expose/${id}`;
  if (source === "immowelt") return `https://www.immowelt.de/expose/${id}`;
  return null;
}

/** Durchsucht beliebiges JSON rekursiv nach Inseraten. */
export function findListings(json, source, out = new Map(), depth = 0) {
  if (!json || typeof json !== "object" || depth > 25) return out;
  if (!Array.isArray(json)) {
    const l = toListing(json, source);
    if (l) {
      if (!out.has(l.id)) out.set(l.id, l);
      return out;
    }
  }
  for (const v of Array.isArray(json) ? json : Object.values(json)) {
    if (v && typeof v === "object") findListings(v, source, out, depth + 1);
  }
  return out;
}

export function detectSource(url = "", html = "") {
  if (/immobilienscout24/i.test(url) || /immobilienscout24/i.test(html.slice(0, 5000))) return "immoscout";
  if (/immowelt/i.test(url) || /immowelt/i.test(html.slice(0, 5000))) return "immowelt";
  return "other";
}

/** Hauptfunktion: HTML (oder JSON-Text) → Inserate */
export function parseListingsPage(content, { url = "", source } = {}) {
  source ||= detectSource(url, content);
  const out = new Map();
  const trimmed = content.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    const j = tryJson(trimmed);
    if (j !== undefined) findListings(j, source, out);
  } else {
    for (const blob of extractJsonBlobs(content)) findListings(blob, source, out);
  }
  return [...out.values()];
}

/** Erkennt Bot-Schutz-/Captcha-Seiten */
export function looksBlocked(status, html) {
  if ([401, 403, 405, 429, 503].includes(status)) return true;
  return /captcha|Ich bin kein Roboter|are you a robot|Zugriff verweigert|px-captcha|cf-chl|incapsula/i.test(html.slice(0, 20000));
}
