# Proxy GPS per Move Italia

Il proxy contiene anche il codice per leggere lo stato dei **treni** da ViaggiaTreno, ma è **disattivato**
(`DISABLE_TRAINS = "1"`): ViaggiaTreno risponde 403 alle richieste che arrivano da Cloudflare.
I treni usano quindi il tempo reale di Transitous.

Alcune aziende pubblicano la **posizione GPS** dei mezzi (feed GTFS-RT *VehiclePositions*).

- Se l'azienda permette ai browser di leggerla (CORS), **l'app la legge direttamente**: nessun proxy, nessun costo.
- Se non lo permette, serve questo proxy: scarica il feed, lo decodifica e lo restituisce in JSON al browser.

Senza proxy l'app funziona lo stesso: usa i feed leggibili direttamente e, per il resto, le posizioni stimate
da Transitous. Il proxy serve solo a vedere il GPS anche per le aziende che bloccano i browser.

## Feed inclusi

| id | Azienda | Zona |
|---|---|---|
| `actv-bus` | ACTV bus | Venezia, Mestre, Chioggia |
| `actv-nav` | ACTV navigazione | Laguna di Venezia |
| `gtt` | GTT | Torino |
| `roma` | Roma Mobilità (ATAC e altri) | Roma |
| `tep` | TEP | Parma |
| `toscana` | Autolinee Toscane, linee regionali | Toscana |

L'elenco è in [`gtfsrt.js`](gtfsrt.js) ed è condiviso tra proxy e app. Gli indirizzi vengono da
[Transitland Atlas](https://github.com/transitland/transitland-atlas).
**Prima di attivare il proxy verifica le condizioni d'uso di ciascun feed**; quelli che non vuoi usare si
disattivano con la variabile `DISABLED_FEEDS` (es. `roma,toscana`).

## Pubblicazione gratuita su Cloudflare Workers

Il piano gratuito non chiede la carta di credito e non addebita nulla: 100.000 richieste al giorno,
10 ms di CPU per richiesta. Il proxy è scritto per starci dentro:

- ogni feed viene scaricato e decodificato **al massimo una volta ogni 10 secondi per data center**;
  il risultato resta nella cache di Cloudflare ed è condiviso da tutti gli utenti;
- le altre richieste leggono la copia pronta e filtrano solo la zona visibile;
- il browser chiede al proxy solo i feed che non riesce a leggere da solo.

Se un giorno il limite viene superato, il proxy smette di rispondere fino alla mezzanotte UTC: l'app se ne
accorge, si mette in pausa per 5 minuti alla volta e nel frattempo mostra le posizioni stimate.
Il sito (GitHub Pages) non ne risente.

### Dal sito di Cloudflare (senza installare nulla)

1. Crea un account gratuito su <https://dash.cloudflare.com>.
2. **Workers & Pages → Create → Import a repository** e scegli `ifeldr/move-italia`.
3. Lascia la cartella principale del repository: Cloudflare legge il file `wrangler.toml` nella radice,
   che punta a `proxy/worker.js`. Il nome del Worker deve essere **`move-italia`**, come in quel file
   (se scegli un altro nome, cambialo anche in `wrangler.toml`, altrimenti la build fallisce).
4. Al termine Cloudflare mostra l'indirizzo, per esempio `https://move-italia.<tuo-account>.workers.dev`.
   Aprendo `…/health` deve comparire `"app": "move-italia-proxy"` con l'elenco dei feed.
   Se compare un errore 404 o la home del sito, Cloudflare ha pubblicato le pagine invece del proxy:
   controlla in *Settings → Build* che il comando di deploy sia `npx wrangler deploy` e che la cartella sia quella principale.
5. Scrivi l'indirizzo in `js/config.js`:
   ```js
   export const VEHICLE_PROXY = 'https://move-italia.<tuo-account>.workers.dev';
   ```
   e fai il commit. Da quel momento ogni push aggiorna sia il sito sia il proxy.

### Da riga di comando

```sh
npx wrangler login
npx wrangler deploy   # dalla cartella principale del repository
```

### Controllo del consumo

Nella dashboard di Cloudflare, **Workers & Pages → move-italia → Metrics**: richieste al giorno e
tempo di CPU. Se compaiono errori *Exceeded CPU Time Limits*, il colpevole è quasi certamente un feed molto
grande (Roma o Torino): disattivalo con `DISABLED_FEEDS` nel `wrangler.toml` della cartella principale o nelle impostazioni del Worker.

## In alternativa: Node o Docker

```sh
cd proxy
docker build -t move-italia-proxy .
docker run -d -p 8787:8787 -e ALLOWED_ORIGINS=https://ifeldr.github.io move-italia-proxy
# oppure, senza Docker:  node proxy/server.mjs
```

Il proxy deve essere raggiungibile in **HTTPS**, altrimenti il browser blocca le richieste dal sito.

## Indirizzi autorizzati

Il proxy risponde solo ai siti elencati in `ALLOWED_ORIGINS` (in `wrangler.toml`). Se il sito è raggiungibile da
più indirizzi, per esempio un dominio personalizzato oltre a `ifeldr.github.io`, vanno elencati tutti.
Se manca quello da cui apri il sito, la diagnostica segnala «bloccato dal browser (CORS)».

## API

- `GET /vehicles?bbox=minLat,minLon,maxLat,maxLon[&feeds=id1,id2]` – veicoli nel rettangolo
  (massimo circa 200 × 200 km), eventualmente solo dei feed indicati
- `GET /trains?numbers=2215,2217` – stato dei treni da ViaggiaTreno (ritardo, ultimo rilevamento, fermate),
  massimo 10 per richiesta, in cache 60 secondi. Si disattiva con `DISABLE_TRAINS = "1"` in `wrangler.toml`.
- `GET /health` – elenco dei feed attivi

## Test

```sh
node tests/test_proxy.mjs
```
