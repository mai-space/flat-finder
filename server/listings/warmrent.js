// Grobe Warmmieten-Schätzung, falls das Inserat nur die Kaltmiete nennt.
// Werte sind bewusst einfache Richtwerte (Betriebskostenspiegel NRW ~2,5–3 €/m²,
// Heizkosten abhängig von Energieeffizienzklasse).

export const ENERGY_CLASSES = ["A+", "A", "B", "C", "D", "E", "F", "G", "H"];

const HEATING_PER_SQM = { "A+": 0.45, A: 0.6, B: 0.8, C: 1.0, D: 1.25, E: 1.5, F: 1.75, G: 2.0, H: 2.3 };
const DEFAULT_HEATING_PER_SQM = 1.3;
const SERVICE_PER_SQM = 2.6; // kalte Betriebskosten

/** Normalisiert Klasse ("a+", "Klasse B", "A_PLUS") → "A+" | null */
export function normEnergyClass(v) {
  if (!v) return null;
  const s = String(v).toUpperCase().replace("_PLUS", "+").replace("PLUS", "+");
  const m = s.match(/(?:^|[^A-Z])(A\+|[A-H])(?![A-Z])/);
  return m ? m[1] : null;
}

/** Energieverbrauch kWh/(m²a) → Klasse (GEG-Skala) */
export function classFromKwh(kwh) {
  if (!(kwh > 0)) return null;
  const limits = [30, 50, 75, 100, 130, 160, 200, 250];
  const i = limits.findIndex((x) => kwh < x);
  return ENERGY_CLASSES[i === -1 ? 8 : i];
}

/** true, wenn `cls` mindestens so gut ist wie `maxAllowed` (A+ ist am besten). Unbekannt → true. */
export function energyClassOk(cls, maxAllowed) {
  if (!maxAllowed || !cls) return true;
  return ENERGY_CLASSES.indexOf(cls) <= ENERGY_CLASSES.indexOf(maxAllowed);
}

/**
 * Ergänzt warmRent (+ warmRentEstimated) am Listing.
 * Reihenfolge: explizite Warmmiete > Kalt + NK + Heizkosten > Schätzung über Fläche.
 */
export function withWarmRent(l) {
  const out = { ...l };
  out.energyClass = normEnergyClass(out.energyClass) || classFromKwh(out.energyValue) || null;
  if (out.warmRent > 0) {
    out.warmRentEstimated = false;
    return out;
  }
  if (!(out.coldRent > 0)) return out;
  const area = out.area > 0 ? out.area : null;
  const heatingRate = HEATING_PER_SQM[out.energyClass] ?? DEFAULT_HEATING_PER_SQM;
  if (out.serviceCharge > 0) {
    // Nebenkosten bekannt: Heizkosten oft schon enthalten oder separat angegeben
    const heating = out.heatingCosts > 0 ? out.heatingCosts : out.heatingIncluded ? 0 : area ? area * heatingRate : 0;
    out.warmRent = Math.round(out.coldRent + out.serviceCharge + heating);
    out.warmRentEstimated = !(out.heatingCosts > 0 || out.heatingIncluded);
  } else if (area) {
    out.warmRent = Math.round(out.coldRent + area * (SERVICE_PER_SQM + heatingRate));
    out.warmRentEstimated = true;
  } else {
    out.warmRent = Math.round(out.coldRent * 1.3);
    out.warmRentEstimated = true;
  }
  return out;
}

/** Prüft ein Listing gegen die Filter des Nutzers. */
export function matchesFilters(l, f = {}) {
  if (f.maxWarmRent && l.warmRent > f.maxWarmRent) return false;
  if (f.minRooms && l.rooms && l.rooms < f.minRooms) return false;
  if (f.maxRooms && l.rooms && l.rooms > f.maxRooms) return false;
  if (f.minArea && l.area && l.area < f.minArea) return false;
  if (!energyClassOk(l.energyClass, f.maxEnergyClass)) return false;
  if (f.onlyWithCoordinates && (l.lat == null || l.lon == null)) return false;
  return true;
}
