# Move Italia

Partenze in tempo reale, dettaglio delle corse, calcolo percorsi e scioperi del trasporto
pubblico **in tutta Italia**. È una web app statica pubblicata con GitHub Pages: niente
server, niente registrazione, nessun tracciamento.

> Progetto personale e **non ufficiale**: non è collegato a nessuna azienda di trasporto.

## Funzioni

- **Partenze** da qualunque fermata, stazione o approdo: orario, ritardo, binario, corse soppresse,
  aggiornamento automatico ogni minuto. Filtro per **linea e direzione** (anche nei preferiti).
- **Arrivi calcolati dal GPS**: dove il mezzo ha il GPS, l'orario di partenza in fermata e gli arrivi sulla pagina
  della corsa sono calcolati dalla sua posizione reale lungo il percorso (etichetta «GPS»); per i treni si usa il
  ritardo di ViaggiaTreno («RFI»). Anche «Scendo qui» usa queste previsioni.
- **Avvisi di servizio** delle aziende (deviazioni, linee sospese) sulle fermate, sulle corse e nei percorsi.
- **Scioperi collegati alla fermata**: se nei prossimi giorni c'è uno sciopero dell'azienda che passa di lì
  (o uno sciopero generale), compare un avviso sopra le partenze.
- **Tabellone a schermo intero** (`#/tabellone/<fermata>`) per monitor e tablet: caratteri grandi,
  orologio, avvisi a scorrimento, schermo sempre acceso dove il browser lo consente.
- **Corsa**: tutte le fermate di un bus/treno/battello con orari aggiornati e tracciato sulla mappa.
  Con **«Scendo qui»** si segue la corsa: conto alla rovescia all'arrivo, fermate mancanti, vibrazione quando
  è ora di prepararsi a scendere, schermo sempre acceso.
- **Linea** (`#/linea/<corsa>`): tutte le fermate con i mezzi in viaggio in quel momento, sulla lista e sulla mappa.
- **Percorso** da A a B con opzioni: cambi massimi, mezzi da usare, cammino massimo, accessibile in carrozzina.
  Dove le aziende li pubblicano: **tariffa** e link per **comprare il biglietto**. Ogni soluzione si può
  **aggiungere al calendario** (file `.ics` con promemoria 15 minuti prima).
- **Mappa** con fermate (popup con le prossime partenze), tracciati delle linee e mezzi in movimento.
  La posizione di ogni mezzo viene dalla fonte migliore disponibile:
  1. **GPS dell'azienda** (alone verde) – feed GTFS-RT VehiclePositions (ACTV bus e battelli, GTT, Roma, TEP Parma,
     Autolinee Toscane), letti direttamente dal browser quando l'azienda lo permette, altrimenti tramite il
     [proxy](proxy/README.md) facoltativo; la posizione viene agganciata al percorso;
  2. **treni: ViaggiaTreno** (alone blu, tramite il proxy) – ritardo e ultimo rilevamento RFI; *al momento disattivato*,
     perché ViaggiaTreno rifiuta le richieste da Cloudflare;
  3. **tempo reale di Transitous** (bordo pieno) – orari aggiornati con il ritardo, posizione calcolata lungo il percorso;
  4. **orario programmato** (tratteggiato, semitrasparente).

  I mezzi GPS hanno il colore della linea e una freccia con la direzione di marcia; quelli senza corsa (in deposito) non vengono mostrati.

  La stima tiene conto delle soste in fermata e di accelerazione/frenata, corregge l'orologio del dispositivo
  se è sfasato e sposta i marker in modo graduale.
- **Copertura** (`#/copertura`): mappa delle regioni colorata in base ai dati disponibili in Transitous.
- **Scioperi** nei trasporti dal calendario CGSSE, filtrabili per settore e località.
- **Condivisione** di fermate, corse e percorsi (menu di sistema, copia link, WhatsApp).
- **Italiano e inglese** (scelta in *Info*, altrimenti segue la lingua del browser).
- **Offline parziale**: se la rete cade, vengono mostrate le ultime partenze salvate con l'ora del salvataggio.
- **Diagnostica** (`#/diagnostica`): stato del server, versioni dell'API, tempi di risposta, età dei dati.
- **Preferiti** con le **prossime 2 partenze** già in home (aggiornate ogni minuto, fino a 8 preferiti);
  ricerche recenti salvate nel browser; installabile come app (PWA).

## Come funziona

| Parte | Dove |
|---|---|
| Orari, tempo reale, percorsi | API pubblica di [Transitous](https://transitous.org) (MOTIS 2), chiamata direttamente dal browser |
| Interfaccia | HTML/CSS/JavaScript senza build, servito da GitHub Pages |
| Mappe | [Leaflet](https://leafletjs.com) + [MapLibre GL](https://maplibre.org) con le mappe vettoriali di [OpenFreeMap](https://openfreemap.org) (schema [OpenMapTiles](https://www.openmaptiles.org/), dati [OpenStreetMap](https://www.openstreetmap.org/copyright)); se il browser non supporta WebGL, tile raster di OpenStreetMap. Stile scelto in *Info* |
| Scioperi | GitHub Actions (`scripts/scioperi.py`) genera `data/scioperi.json` tre volte al giorno dal CSV di [onData](https://github.com/ondata/liberiamoli-tutti) |
| Copertura | GitHub Actions (`scripts/copertura.py`) genera `data/copertura.json` ogni lunedì da `feeds/it.json` di Transitous; confini regionali da [openpolis](https://github.com/openpolis/geojson-italy) |

La copertura e la presenza del tempo reale dipendono dai feed che le aziende pubblicano e che
Transitous importa. Per aggiungere un'azienda mancante il modo giusto è proporre il suo feed
GTFS / GTFS-RT al [repository di Transitous](https://github.com/public-transport/transitous):
un elenco di candidati è in [`docs/FEED-MANCANTI.md`](docs/FEED-MANCANTI.md).

### Carico sul server

L'app tiene in memoria le risposte per qualche secondo, unisce le richieste identiche, aggiorna
solo con la pagina visibile e, se Transitous risponde «troppe richieste» (429), si ferma con
attese crescenti.

## Controlli automatici

| Workflow | Quando | Cosa fa |
|---|---|---|
| **Test** | a ogni push e pull request | sintassi JS, traduzioni complete, stima dei mezzi e proxy GPS (`tests/*.mjs`), test dell'interfaccia in Chromium con API simulata (`tests/test_app.py`) |
| **Controllo API Transitous** | ogni giorno | poche chiamate reali all'API (`scripts/controllo_api.py`); se qualcosa non va apre una issue con etichetta `controllo-api`, che si chiude da sola quando torna tutto a posto |
| **Aggiorna scioperi** | tre volte al giorno | `data/scioperi.json` |
| **Aggiorna copertura** | ogni lunedì | `data/copertura.json` |

Test in locale:

```sh
node tests/check_i18n.mjs
pip install playwright && python -m playwright install chromium
python tests/test_app.py
```

## Pubblicazione

1. *Settings → Pages → Build and deployment*: **Deploy from a branch**, branch `main`, cartella `/ (root)`.
2. *Settings → Actions → General → Workflow permissions*: **Read and write permissions**
   (serve al workflow degli scioperi per salvare il JSON).
3. Il sito sarà su `https://ifeldr.github.io/move-italia/`.

Prova in locale:

```sh
python3 -m http.server 8000
# poi apri http://localhost:8000
```

## Costi: zero, per chi pubblica e per chi usa

Il sito è gratuito per tutti, senza pubblicità né abbonamenti, ed è pensato per restare gratuito anche
se cresce:

| Parte | Dove | Se arriva al limite |
|---|---|---|
| Sito (pagine, scioperi, copertura) | GitHub Pages | nessun limite pratico per un sito statico |
| Orari e percorsi | API pubblica di Transitous, chiamata dal browser con cache e pause automatiche | oltre l'uso "leggero" va concordato con Transitous |
| GPS letto direttamente | server delle aziende, dal browser | — |
| GPS tramite proxy (facoltativo) | Cloudflare Workers, piano gratuito | si ferma fino a mezzanotte UTC; l'app mostra le posizioni stimate |

Sito e proxy stanno su servizi separati apposta: se il proxy esaurisce la quota, il sito resta in linea.

## Condizioni d'uso di Transitous

L'API è gratuita per progetti **open source e non commerciali** con un uso moderato delle risorse,
è offerta "best effort" e richiede l'attribuzione visibile delle fonti (link in fondo a ogni pagina).
Se l'uso cresce (più di ~720 calcoli di percorso al giorno) va concordato con il team di Transitous.
Dettagli: <https://transitous.org/api/>.

## Struttura

```
index.html            pagina unica
css/style.css         stile (tema chiaro/scuro automatico)
js/api.js             client API Transitous (con rilevamento della versione degli endpoint)
js/app.js             viste e router (#/fermata, #/corsa, #/percorso, #/mappa, #/scioperi, #/info)
js/map.js             pagina mappa (fermate, linee, mezzi)
js/scioperi.js        dati scioperi e collegamento con le fermate
js/vehicles.js        posizione dei mezzi: stima, GPS, animazione
js/config.js          configurazione (indirizzo del proxy GPS)
proxy/                proxy GPS (Cloudflare Worker o Node/Docker)
js/i18n.js            traduzioni (js/lang-en.js: inglese)
data/copertura.json   generato dal workflow «Aggiorna copertura»
data/regioni.geojson  confini regionali semplificati
docs/FEED-MANCANTI.md feed italiani candidati per Transitous
js/ui.js, js/util.js  componenti e funzioni di supporto
sw.js                 service worker (cache della sola interfaccia)
data/scioperi.json    generato dal workflow
scripts/scioperi.py   generatore scioperi
scripts/copertura.py  generatore copertura
```

## Licenza

Codice: MIT (vedi `LICENSE`). I dati appartengono ai rispettivi titolari: licenze e attribuzioni di
ogni fonte (Transitous, OpenStreetMap, feed GPS delle aziende, scioperi, confini) sono in
[docs/LICENZE.md](docs/LICENZE.md) e nella pagina *Info* dell'app.
