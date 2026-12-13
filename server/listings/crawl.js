// Abruf von Suchergebnisseiten (ImmoScout24 / Immowelt) + Geokodierung + Bewertung.
//
// Hinweis: Beide Portale untersagen automatisiertes Auslesen in ihren AGB und setzen
// Bot-Schutz ein. Dieses Modul ruft nur die vom Nutzer angegebene Suchseite in
// moderatem Tempo ab (wie ein Browser, ohne Umgehung von Schutzmaßnahmen). Wird eine
// Captcha-/Sperrseite erkannt, bricht es ab – dann die Seite im Browser speichern und
// über "HTML importieren" hochladen.
import { fetchWithTimeout } from "../http.js";
import { parseListingsPage, looksBlocked, detectSource } from "./parse.js";
import { withWarmRent } from "./warmrent.js";
import { geocode } from "../geocode.js";
import { upsertListings, getState } from "../store.js";

const BROWSER_HEADERS = {
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "de-DE,de;q=0.9,en;q=0.5",
};

export function pageUrl(url, source, page) {
  if (page === 1) return url;
  const u = new URL(url);
  if (source === "immoscout") u.searchParams.set("pagenumber", String(page));
  else u.searchParams.set("page", String(page));
  return u.toString();
}

/**
 * Crawlt bis zu maxPages Ergebnisseiten einer Such-URL.
 * @returns {{listings: object[], pages: number, blocked: boolean, errors: string[]}}
 */
export async function crawlSearch(url, { maxPages = 3, delayMs = 4000, userAgent } = {}) {
  const source = detectSource(url);
  if (source === "other") throw new Error("Nur Such-URLs von immobilienscout24.de oder immowelt.de werden unterstützt.");
  const all = new Map();
  const errors = [];
  let blocked = false, pages = 0;
  for (let p = 1; p <= maxPages; p++) {
    if (p > 1) await new Promise((r) => setTimeout(r, delayMs + Math.random() * 1500));
    const pu = pageUrl(url, source, p);
    let res, html;
    try {
      res = await fetchWithTimeout(pu, { headers: { ...BROWSER_HEADERS, ...(userAgent ? { "User-Agent": userAgent } : {}) } }, 30000);
      html = await res.text();
    } catch (e) {
      errors.push(`Seite ${p}: ${e.message}`);
      break;
    }
    if (looksBlocked(res.status, html)) {
      blocked = true;
      errors.push(`Seite ${p}: Zugriff durch Bot-Schutz blockiert (HTTP ${res.status}).`);
      break;
    }
    if (!res.ok) {
      errors.push(`Seite ${p}: HTTP ${res.status}`);
      break;
    }
    pages++;
    const found = parseListingsPage(html, { url: pu, source });
    const before = all.size;
    for (const l of found) all.set(l.id, l);
    if (all.size === before) break; // keine neuen Treffer → letzte Seite
  }
  return { listings: [...all.values()], pages, blocked, errors, source };
}

/** Ergänzt fehlende Koordinaten über Adress-Geokodierung (max. `limit` pro Aufruf). */
export async function geocodeMissing(listings, limit = 40) {
  let n = 0;
  for (const l of listings) {
    if (l.lat != null || n >= limit) continue;
    const q = l.address || [l.district, l.city].filter(Boolean).join(", ");
    if (!q) continue;
    n++;
    try {
      const [hit] = await geocode(q, { limit: 1 });
      if (hit) {
        l.lat = hit.lat;
        l.lon = hit.lon;
        l.geocoded = true; // ungenau, wenn nur Stadtteil/PLZ bekannt
      }
    } catch {
      /* ignorieren */
    }
  }
  return n;
}

/** Normalisiert, geokodiert und speichert Listings. */
export async function ingestListings(raw) {
  const list = raw.map(withWarmRent);
  await geocodeMissing(list);
  return upsertListings(list);
}

export async function crawlAllSaved(opts) {
  const results = [];
  for (const s of getState().searchUrls) {
    try {
      const r = await crawlSearch(s.url, opts);
      const saved = await ingestListings(r.listings);
      results.push({ url: s.url, found: r.listings.length, ...saved, pages: r.pages, blocked: r.blocked, errors: r.errors });
    } catch (e) {
      results.push({ url: s.url, error: e.message });
    }
  }
  return results;
}
