# Licenze e attribuzioni

Move Italia è gratuito, senza pubblicità e senza account. Il codice è sotto licenza MIT (vedi `LICENSE`).
I dati e le librerie usati appartengono ai rispettivi titolari, alle condizioni elencate qui sotto.
Tutte le attribuzioni sono visibili nella pagina **Info** dell'app; quelle delle mappe e dei dati GPS
compaiono anche sulla mappa stessa, quando quei dati sono mostrati.

Ultima verifica: dicembre 2026.

## Dati

| Fonte | Uso nell'app | Licenza / condizioni | Attribuzione |
|---|---|---|---|
| [Transitous](https://transitous.org/api/) (API MOTIS) | orari, tempo reale, percorsi, fermate | API gratuita per progetti open source e non commerciali, uso moderato; ogni feed ha la sua licenza ([elenco](https://transitous.org/sources/)) | link a Transitous e all'elenco fonti in fondo a ogni pagina e in Info |
| Elenco feed di Transitous (`feeds/it.json`) | pagina Copertura | CC0 1.0 | citato in Info |
| [OpenStreetMap](https://www.openstreetmap.org/copyright) | dati della mappa di base | ODbL 1.0 | «© contributori di OpenStreetMap» sulla mappa |
| [OpenFreeMap](https://openfreemap.org) / [OpenMapTiles](https://openmaptiles.org) | tile vettoriali | servizio gratuito; schema OpenMapTiles con attribuzione | «OpenFreeMap © OpenMapTiles» sulla mappa |
| [onData – Liberiamoli tutti](https://github.com/ondata/liberiamoli-tutti) (dati CGSSE) | pagina Scioperi | CC BY 4.0 | pagina Scioperi e Info |
| [openpolis/geojson-italy](https://github.com/openpolis/geojson-italy) | `data/regioni.geojson` (semplificato) | CC BY 4.0 | Info |

## Posizioni GPS (GTFS-Realtime)

Licenze come risultano da [Transitland Atlas](https://github.com/transitland/transitland-atlas) e dai portali open data.
Sono elencate anche in `proxy/gtfsrt.js` (campi `license`, `attribution`, `nonCommercial`).

| Feed | Licenza | Attribuzione richiesta | Note |
|---|---|---|---|
| GTT (Torino) | CC BY 4.0 (feed RT, [aperTO](http://aperto.comune.torino.it/dataset/feed-gtfs-real-time-trasporti-gtt)) | «Data source: GTT S.p.A. – Gruppo Torinese Trasporti» + link a gtt.to.it | le [condizioni GTT](https://www.gtt.to.it/gtt_gtfs_license.html) per il GTFS vietano l'uso commerciale senza autorizzazione: Move Italia è gratuito e senza pubblicità |
| Roma Servizi per la Mobilità | CC BY 3.0 IT | Roma Servizi per la Mobilità | uso gratuito con fair usage |
| TEP (Parma) | CC BY 4.0 | TEP S.p.A. | — |
| Autolinee Toscane / Regione Toscana | CC BY 4.0 (dati.toscana.it) | dati.toscana.it | — |
| ACTV (Venezia, bus e navigazione) | **non indicata** per il feed in tempo reale | ACTV S.p.A. | i dati GTFS statici ACTV sono pubblicati come CC BY sul portale del Comune di Venezia; per il feed RT non c'è una licenza esplicita |

### ACTV

Per il feed in tempo reale ACTV non è dichiarata una licenza. L'app lo usa con attribuzione, in modo
non commerciale e con una cache di 10 secondi sul proxy, come avviene per il GTFS statico. Per avere
una base certa, il titolare del progetto può chiedere conferma ad ACTV (open data / ufficio stampa).
Se ACTV chiedesse di non usarlo, basta aggiungere `actv-bus,actv-nav` alla variabile `DISABLED_FEEDS`
in `wrangler.toml` (e toglierli da `proxy/gtfsrt.js` per la lettura diretta dal browser).

### Treni (ViaggiaTreno)

Disattivato (`DISABLE_TRAINS = "1"`). I treni arrivano da Transitous.

## Software

| Componente | Licenza |
|---|---|
| Leaflet 1.9.4 | BSD-2-Clause |
| MapLibre GL JS 5.x | BSD-3-Clause |
| @maplibre/maplibre-gl-leaflet | ISC |
| Poppins (via Fontsource) | SIL Open Font License 1.1 |

Le librerie sono caricate da unpkg, non sono copiate nel repository.

## Se aggiungi una fonte

1. Controlla la licenza (Transitland Atlas, portale open data dell'azienda).
2. Aggiungi `license`, `licenseUrl`, `attribution`, `attributionUrl` (ed eventualmente `nonCommercial`) al feed in `proxy/gtfsrt.js`.
3. Aggiorna questa pagina.
