# 🏠 Flat Finder – Köln & Umgebung

Selbst gehostete Web-App (läuft auf deinem PC), die optimale Wohnorte und passende Wohnungen findet.
Suchregion: Köln und Umgebung, äußere Grenze **Düsseldorf (Nord), Düren (West), Leverkusen (Ost)**.

## Funktionen

| Bereich | Was es macht |
|---|---|
| **ÖPNV-Karte** | S-Bahn, U-/Stadtbahn, Straßenbahn, Regionalbahn und Bus als farbige Linien (Originalfarben aus OpenStreetMap). Buslinien werden ab Zoom 13 für den Ausschnitt nachgeladen. |
| **Autobahnen** | Autobahnen mit Nummer (A 1, A 3, A 4, A 57 …) und Anschlussstellen. Fließen zweifach in die Bewertung ein: Nähe zur nächsten Auffahrt und Abstand zur Fahrbahn (Lärm). |
| **Grünflächen (Hund)** | Parks, Hundewiesen sowie Felder, Wiesen und Wald als Flächen auf der Karte. Bewertet wird der Abstand zum **Rand** der nächsten Fläche – auch bei großen Feldern und Wäldern realistisch. |
| **Orte von Interesse** | Supermärkte, Tankstellen, Bahnhöfe, Straßenbahn-/Bushalte, Ärzte, Tierärzte, Apotheken, Krankenhäuser. |
| **Eigene Orte** | Arbeitsstätten und Familienangehörige per Adresse oder Rechtsklick auf die Karte, mit Verkehrsmittel (ÖPNV/Auto/Rad) und Wichtigkeit. |
| **Wohnort-Score** | Heatmap 0–100 über die ganze Region aus Pendelzeit, Nähe zur Familie, ÖPNV-Anbindung, Autobahn-Anbindung, Abstand zur Autobahn, Park/Hundewiese, Felder/Wiesen/Wald, Bahnhof, Supermarkt, Ärzte, Tierarzt, Apotheke, Tankstelle – mit eigenen Gewichtungen. Klick auf die Karte zeigt die Details eines Punkts. |
| **Wohnungen** | Abruf von Suchergebnissen von **ImmoScout24** und **Immowelt**, Warmmiete (aus dem Inserat oder geschätzt), Filter für Budget, Zimmer, Fläche, Energieeffizienzklasse. Jede Wohnung bekommt einen Lage-Score. |
| **KI-Agent** | Claude wertet Profil, Raster, Umgebung und Wohnungen aus, markiert die besten Gebiete auf der Karte und begründet die Empfehlung. |
| **MCP-Server** | Alles auch direkt aus Claude Desktop / Claude Code steuerbar. |

## Installation

Voraussetzung: [Node.js](https://nodejs.org) ≥ 20.

```bash
git clone https://github.com/mai-space/flat-finder.git
cd flat-finder
npm install
cp .env.example .env      # optional anpassen
npm start
```

Dann im Browser **http://localhost:3000** öffnen. Beim ersten Start werden die OpenStreetMap-Daten der Region geladen (1–3 Minuten) und danach 7 Tage lang in `data/cache/` gecacht. Einstellungen, Orte und Wohnungen liegen in `data/state.json`.

### KI-Agent einrichten

Der Agent nutzt die Claude API (Modell `claude-opus-5-5`, einstellbar in `.env`). Anmeldung:

```bash
ant auth login        # oder ANTHROPIC_API_KEY in .env setzen
```

> Hinweis für Claude-Code-Nutzer: Falls Claude Code meldet, dass dein `/login` abläuft oder abgelaufen ist, führe zuerst `/login` aus – sonst kann Claude Code ohne Nachfrage auf diese `ant`-Anmeldung wechseln und die Unterhaltung über die Console-Organisation abrechnen.

Es gibt eine serverseitige Fallback-Option: Lehnt das Modell eine Anfrage aus Sicherheitsgründen ab (sehr selten), springt automatisch ein Fallback-Modell ein. Kosten fallen pro Agent-Lauf an (einige Cent, je nach Datenmenge).

## Wohnungen abrufen

1. Auf immobilienscout24.de oder immowelt.de eine Suche mit deinen Filtern einstellen (Ort, Preis, Zimmer …).
2. Die URL der Ergebnisliste im Tab **Wohnungen** einfügen → **Abrufen** (oder **URL merken** für später).
3. Fehlende Koordinaten werden über die Adresse ergänzt (bei nur Stadtteil/PLZ ungefähr).

**Wichtig:** Beide Portale schützen ihre Seiten gegen automatisierte Abrufe und untersagen das in ihren AGB. Die App ruft nur die von dir angegebene Seite in langsamem Tempo ab und umgeht keine Schutzmaßnahmen. Wird eine Captcha-/Sperrseite erkannt, bricht sie ab. Dann:

- **HTML importieren:** Ergebnisseite im Browser öffnen → *Seite speichern unter… (HTML)* → im Tab *Wohnungen* unter „Blockiert? Seite manuell importieren“ hochladen. Der Parser liest die in der Seite eingebetteten Daten (inkl. Koordinaten, Warmmiete, Energieklasse).
- Oder einzelne Wohnungen per MCP-Tool `add_listing` erfassen.

Nutze das nur für deine private Wohnungssuche.

**Warmmiete:** Wenn das Inserat keine Warmmiete nennt, wird sie geschätzt: Kaltmiete + Nebenkosten (falls angegeben, sonst ~2,60 €/m²) + Heizkosten nach Energieklasse (0,45 €/m² bei A+ bis 2,30 €/m² bei H). Geschätzte Werte sind markiert.

## Steuerung per MCP (Claude Desktop / Claude Code)

Der MCP-Server ist ein schlanker Client der laufenden Web-App – Karte und Claude sehen denselben Stand. Die Web-App muss laufen (`npm start`).

**Claude Code:**

```bash
claude mcp add flat-finder -- node /PFAD/ZU/flat-finder/server/mcp.js
```

**Claude Desktop** (`claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "flat-finder": {
      "command": "node",
      "args": ["C:\\Pfad\\zu\\flat-finder\\server\\mcp.js"],
      "env": { "FLAT_FINDER_URL": "http://127.0.0.1:3000" }
    }
  }
}
```

Verfügbare Tools:

| Tool | Zweck |
|---|---|
| `get_profile` | Orte, Gewichtungen, Filter, Datenstatus |
| `add_place` / `remove_place` | Arbeit/Familie/Sonstiges hinzufügen/entfernen |
| `set_filters` | Budget (warm), Zimmer, Fläche, Energieklasse |
| `set_weights` | Gewichtung der Kriterien (0–5) |
| `top_areas` | Beste Gebiete der Region |
| `inspect_location` | Detailbewertung einer Adresse/Koordinate |
| `search_listings` | Wohnungen filtern/sortieren (Lage, Preis, Lage pro €) |
| `add_search_url` / `crawl_listings` | Such-URLs merken und abrufen |
| `import_listings_html` | Gespeicherte Ergebnisseite (HTML-Datei) importieren |
| `add_listing` | Wohnung manuell erfassen |
| `run_builtin_agent` | Eingebauten Agenten der Web-App starten |
| `reload_osm_data` | OSM-Daten neu laden |

Beispiel-Prompt in Claude: *„Ich arbeite am Mediapark in Köln (4×/Woche, ÖPNV), meine Eltern wohnen in Frechen. Budget 1.200 € warm, mind. 2 Zimmer, Energieklasse D oder besser, wir haben einen Hund und brauchen Felder oder einen Park in der Nähe. Welche Gegenden passen und welche Wohnungen gibt es dort?“*

## Wie wird bewertet?

- **Einrichtungen:** volle Punkte bis zu einer „guten“ Distanz, linear abnehmend bis zu einer „schlechten“ (Supermarkt 300 m → 1,5 km, Ärzte 400 m → 2 km plus Anzahl Praxen im 1-km-Umkreis, Tierarzt 800 m → 5 km, Bahnhof 500 m → 2,5 km).
- **ÖPNV-Anbindung:** Schienenlinien mit Halt im 800-m-Umkreis (S-Bahn > U-/Stadtbahn/Regio > Tram) plus Bushalte im 400-m-Umkreis.
- **Park / Hundewiese:** volle Punkte bis 200 m zum Parkrand, 0 ab 1,2 km; zu 25 % zählt die nächste Hundewiese mit (500 m → 3 km).
- **Felder, Wiesen & Wald:** volle Punkte bis 300 m zum Rand, 0 ab 2 km. Berücksichtigt werden Flächen mit mehr als 1,5 km Umfang (Feld, Wiese, Wald, Heide, Naturschutzgebiet), damit Straßenbegleitgrün nicht zählt.
- **Autobahn-Anbindung:** volle Punkte bis 2 km zur nächsten Auffahrt, 0 ab 10 km (Autobahnkreuze/-dreiecke zählen nicht als Auffahrt).
- **Abstand zur Autobahn (Lärm):** 0 Punkte bis 150 m Abstand zur Fahrbahn, volle Punkte ab 600 m.
- **Pendelzeit:** Schätzung ohne externe Routing-API: Auto als schnellere Variante aus Stadtverkehr oder nächste Auffahrt → Autobahn → Abfahrt; Rad über Luftlinie × Umwegfaktor; ÖPNV als schnellere Variante aus Bus direkt oder Zubringer → Bahn → Fußweg. Volle Punkte bis 15 min (Familie: 10 min), 0 Punkte ab 60 min. Das ist eine Näherung – für die engere Auswahl lohnt der Blick in die DB-/KVB-App.

Die Region lässt sich in `server/config.js` (`DEFAULT_REGION.polygon`) anpassen; danach `data/state.json` löschen oder `region` dort ändern.

## Entwicklung

```bash
npm test        # Parser, Warmmiete, ÖPNV, Scoring, REST-API, MCP, Agent-Loop (mit simulierter API)
```

Aufbau:

```
server/
  index.js        REST-API + statisches Frontend
  config.js       Konfiguration + Suchregion
  overpass.js     OSM: ÖPNV-Linien, Autobahnen, Grünflächen und POIs
  geocode.js      Nominatim (Adresse ↔ Koordinate)
  regiondata.js   OSM-Daten der Region im Speicher
  scoring.js      Wohnort-Score
  agent.js        KI-Agent (Claude, Tool Use)
  mcp.js          MCP-Server (stdio)
  listings/       Abruf, Parser, Warmmiete, Filter
public/           Karte + Oberfläche (Leaflet, ohne Build-Schritt)
```

Datenquellen: © OpenStreetMap-Mitwirkende (ODbL). Overpass und Nominatim sind öffentliche, kostenlose Dienste – die App cacht aggressiv und hält deren Nutzungsregeln (≤ 1 Anfrage/s bei Nominatim) ein.
