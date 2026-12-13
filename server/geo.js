// Geometrie-Hilfen: Distanzen, Punkt-in-Polygon, einfacher räumlicher Index.

const R = 6371000;
const toRad = (d) => (d * Math.PI) / 180;

/** Haversine-Distanz in Metern */
export function distance(lat1, lon1, lat2, lon2) {
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

/** Ray casting, polygon = [[lat, lon], ...] */
export function pointInPolygon(lat, lon, polygon) {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [yi, xi] = polygon[i];
    const [yj, xj] = polygon[j];
    if (yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/**
 * Gitter-basierter Index für schnelle Nächster-Nachbar- und Umkreis-Suchen.
 * Zellgröße ~1 km. Punkte: {lat, lon, ...}
 */
export class SpatialIndex {
  constructor(points, cellDeg = 0.01) {
    this.cell = cellDeg;
    this.buckets = new Map();
    this.size = 0;
    for (const p of points) this.add(p);
  }
  key(i, j) {
    return i * 100000 + j;
  }
  add(p) {
    const k = this.key(Math.floor(p.lat / this.cell), Math.floor(p.lon / this.cell));
    let b = this.buckets.get(k);
    if (!b) this.buckets.set(k, (b = []));
    b.push(p);
    this.size++;
  }
  /** Alle Punkte im Radius (m) */
  within(lat, lon, radius) {
    const out = [];
    const dLat = radius / 111320;
    const dLon = radius / (111320 * Math.cos(toRad(lat)));
    const i0 = Math.floor((lat - dLat) / this.cell), i1 = Math.floor((lat + dLat) / this.cell);
    const j0 = Math.floor((lon - dLon) / this.cell), j1 = Math.floor((lon + dLon) / this.cell);
    for (let i = i0; i <= i1; i++)
      for (let j = j0; j <= j1; j++) {
        const b = this.buckets.get(this.key(i, j));
        if (!b) continue;
        for (const p of b) {
          const d = distance(lat, lon, p.lat, p.lon);
          if (d <= radius) out.push({ ...p, distance: Math.round(d) });
        }
      }
    return out.sort((a, b) => a.distance - b.distance);
  }
  /** Nächster Punkt (bis maxRadius m), sonst null */
  nearest(lat, lon, maxRadius = 20000) {
    if (!this.size) return null;
    for (let r = 500; r <= maxRadius; r *= 2) {
      const hits = this.within(lat, lon, r);
      if (hits.length) return hits[0];
    }
    const last = this.within(lat, lon, maxRadius);
    return last[0] || null;
  }
}
