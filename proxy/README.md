# Proxy GPS per Move Italia

Le aziende che pubblicano la **posizione GPS** dei mezzi (feed GTFS-RT *VehiclePositions*) lo fanno in
formato binario e senza intestazioni CORS: un browser non può leggerle direttamente. Questo piccolo proxy
le scarica, le decodifica e le restituisce in JSON, con una cache di 10 secondi per non sovraccaricare le aziende.

Senza proxy l'app funziona lo stesso, con le sole posizioni stimate da Transitous.

## Feed inclusi

| id | Azienda | Zona |
|---|---|---|
| `actv-bus` | ACTV bus | Venezia, Mestre, Chioggia |
| `actv-nav` | ACTV navigazione | Laguna di Venezia |
| `gtt` | GTT | Torino |
| `roma` | Roma Mobilità (ATAC e altri) | Roma |
| `tep` | TEP | Parma |
| `toscana` | Autolinee Toscane, linee regionali | Toscana |

Gli indirizzi vengono da [Transitland Atlas](https://github.com/transitland/transitland-atlas).
**Prima di attivare il proxy verifica le condizioni d'uso di ciascun feed**; quelli che non vuoi usare si
disattivano con `DISABLED_FEEDS` (es. `DISABLED_FEEDS=roma,toscana`).

## Opzione 1: Cloudflare Workers (gratuito, consigliato)

1. Crea un account su <https://dash.cloudflare.com> (il piano gratuito basta: 100.000 richieste al giorno).
2. Dal computer, nella cartella `proxy/`:
   ```sh
   npx wrangler login
   npx wrangler deploy
   ```
3. Wrangler stampa l'indirizzo, per esempio `https://move-italia-proxy.<tuo-account>.workers.dev`.
4. Scrivilo in `js/config.js`:
   ```js
   export const VEHICLE_PROXY = 'https://move-italia-proxy.<tuo-account>.workers.dev';
   ```
   e fai il commit: la mappa mostrerà i mezzi con il GPS (bordo verde con alone).

## Opzione 2: server tuo (Docker o Node)

```sh
cd proxy
docker build -t move-italia-proxy .
docker run -d --name move-italia-proxy -p 8787:8787 \
  -e ALLOWED_ORIGINS=https://ifeldr.github.io move-italia-proxy
```

oppure, senza Docker: `node proxy/server.mjs` (Node 18 o superiore). Il proxy deve essere raggiungibile
in **HTTPS** dal browser (es. dietro un reverse proxy), altrimenti GitHub Pages blocca le richieste.

## API

- `GET /vehicles?bbox=minLat,minLon,maxLat,maxLon` – veicoli nel rettangolo (massimo circa 200 × 200 km)
- `GET /health` – elenco dei feed attivi

## Test

```sh
node tests/test_proxy.mjs
```
