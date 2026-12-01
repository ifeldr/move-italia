// Client minimale per l'API pubblica di Transitous (MOTIS 2).
// Documentazione e condizioni d'uso: https://transitous.org/api/
//
// Dal browser non si può impostare lo User-Agent: Transitous identifica l'app
// tramite l'header Referer (inviato automaticamente dal browser), quindi i
// contatti sono pubblicati nella pagina "Info".
//
// Per restare leggeri sul server:
//  - le risposte vengono tenute in memoria per qualche secondo (stessa URL = nessuna nuova richiesta);
//  - richieste identiche contemporanee vengono unite;
//  - dopo un errore 429 (troppe richieste) si sospendono le chiamate con attesa crescente.
import { lang, t } from './i18n.js';

export const API_BASE = 'https://api.transitous.org';

const VERSIONED = {
  plan: [6, 5, 4, 3, 2, 1],
  stoptimes: [6, 5, 4, 3, 2, 1],
  trip: [6, 5, 4, 3, 2, 1],
  'map/stops': [6, 5, 4, 3, 2, 1],
  'map/trips': [6, 5, 4, 3, 2, 1],
};
const VERSION_TTL = 24 * 3600 * 1000;

// Durata della cache in memoria per tipo di endpoint (ms).
const TTL = {
  geocode: 10 * 60000,
  stoptimes: 20000,
  trip: 20000,
  plan: 60000,
  'map/stops': 5 * 60000,
  'map/trips': 15000,
  'map/routes': 10 * 60000,
  health: 0,
};

export class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

// --- statistiche per la pagina di diagnostica
export const diag = {
  requests: 0,
  cacheHits: 0,
  errors: 0,
  last: {}, // endpoint -> { ms, status, at }
  backoffUntil: 0,
  backoffLevel: 0,
};

const cache = new Map(); // url -> { at, data }
const inflight = new Map(); // url -> promise

export function isBackingOff() {
  return Date.now() < diag.backoffUntil;
}

function query(params) {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '') continue;
    qs.set(k, Array.isArray(v) ? v.join(',') : String(v));
  }
  return qs.toString();
}

function kindOf(path) {
  const m = path.match(/\/api\/(?:v\d+|experimental)\/(.+)$/);
  return m ? m[1] : path;
}

async function get(path, params, signal, { force = false } = {}) {
  const url = `${API_BASE}${path}?${query(params)}`;
  const kind = kindOf(path);
  const ttl = TTL[kind] ?? 15000;
  const hit = cache.get(url);
  if (!force && hit && Date.now() - hit.at < ttl) {
    diag.cacheHits++;
    return hit.data;
  }
  if (isBackingOff()) {
    const s = Math.ceil((diag.backoffUntil - Date.now()) / 1000);
    throw new ApiError(t('Troppe richieste al server: riprovo tra {s} secondi.', { s }), 429);
  }
  if (inflight.has(url)) return inflight.get(url);

  const p = (async () => {
    const t0 = performance.now();
    let res;
    diag.requests++;
    try {
      res = await fetch(url, { signal, headers: { Accept: 'application/json' } });
    } catch (e) {
      if (e.name === 'AbortError') throw e;
      diag.errors++;
      diag.last[kind] = { ms: Math.round(performance.now() - t0), status: 0, at: Date.now() };
      throw new ApiError(t('Impossibile contattare il server di Transitous. Controlla la connessione e riprova.'), 0);
    }
    diag.last[kind] = { ms: Math.round(performance.now() - t0), status: res.status, at: Date.now() };
    if (res.status === 429) {
      diag.errors++;
      diag.backoffLevel = Math.min(diag.backoffLevel + 1, 6);
      const retry = Number(res.headers.get('Retry-After')) || 0;
      const wait = Math.max(retry * 1000, 15000 * 2 ** (diag.backoffLevel - 1));
      diag.backoffUntil = Date.now() + wait;
      throw new ApiError(t('Troppe richieste al server: riprovo tra {s} secondi.', { s: Math.ceil(wait / 1000) }), 429);
    }
    if (!res.ok) {
      if (res.status !== 404) diag.errors++; // i 404 servono a scoprire la versione dell'API
      let msg = t('Errore {n} dal server', { n: res.status });
      try {
        const body = await res.json();
        if (body && body.error) msg = body.error;
      } catch { /* corpo non JSON */ }
      throw new ApiError(msg, res.status);
    }
    diag.backoffLevel = 0;
    const data = await res.json();
    cache.set(url, { at: Date.now(), data });
    if (cache.size > 300) cache.delete(cache.keys().next().value);
    return data;
  })();
  inflight.set(url, p);
  try {
    return await p;
  } finally {
    inflight.delete(url);
  }
}

function readVersion(name) {
  try {
    const raw = localStorage.getItem(`apiv:${name}`);
    if (!raw) return null;
    const { v, t: at } = JSON.parse(raw);
    return Date.now() - at < VERSION_TTL ? v : null;
  } catch { return null; }
}

function saveVersion(name, v) {
  try { localStorage.setItem(`apiv:${name}`, JSON.stringify({ v, t: Date.now() })); } catch { /* ignora */ }
}

export function knownVersions() {
  return Object.fromEntries(Object.keys(VERSIONED).map((k) => [k, readVersion(k)]));
}

async function versioned(name, params, signal, opts) {
  const known = readVersion(name);
  const order = known ? [known, ...VERSIONED[name].filter((v) => v !== known)] : VERSIONED[name];
  let last;
  for (const v of order) {
    try {
      const data = await get(`/api/v${v}/${name}`, params, signal, opts);
      if (v !== known) saveVersion(name, v);
      return data;
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) { last = e; continue; } // versione assente
      throw e;
    }
  }
  throw last || new ApiError(t('Servizio non disponibile'), 404);
}

/** Ricerca di fermate, indirizzi e luoghi. */
export function geocode(text, { stopsOnly = false, near, signal } = {}) {
  return get('/api/v1/geocode', {
    text,
    language: lang,
    type: stopsOnly ? 'STOP' : undefined,
    place: near ? `${near.lat},${near.lon}` : undefined,
  }, signal);
}

/** Prossime partenze da una fermata (con avvisi di servizio). */
export function stoptimes(stopId, { n = 20, pageCursor, time, signal, force } = {}) {
  return versioned('stoptimes', {
    stopId, n, pageCursor, time, language: lang, withAlerts: 'true',
  }, signal, { force });
}

/** Dettaglio di una corsa (tutte le fermate). */
export function trip(tripId, { signal, force } = {}) {
  return versioned('trip', { tripId, language: lang }, signal, { force });
}

/** Fermate dentro un rettangolo (min/max = "lat,lon"). */
export function stopsInBox(min, max, { signal } = {}) {
  return versioned('map/stops', { min, max, language: lang }, signal);
}

/** Segmenti di corsa (mezzi in movimento) nel rettangolo e nella finestra temporale. */
export function tripsInBox(min, max, zoom, startTime, endTime, { signal } = {}) {
  return versioned('map/trips', { min, max, zoom: Math.round(zoom), startTime, endTime, language: lang }, signal);
}

/** Tracciati delle linee nel rettangolo (endpoint sperimentale di MOTIS). */
export function routesInBox(min, max, zoom, { signal } = {}) {
  return get('/api/experimental/map/routes', { min, max, zoom: Math.round(zoom), language: lang }, signal);
}

/** Stato del server. */
export function health({ signal } = {}) {
  return get('/api/v1/health', {}, signal, { force: true });
}

// Gruppi di mezzi per le opzioni del percorso.
export const MODE_GROUPS = {
  treni: ['RAIL', 'HIGHSPEED_RAIL', 'LONG_DISTANCE', 'NIGHT_RAIL', 'REGIONAL_FAST_RAIL', 'REGIONAL_RAIL', 'SUBURBAN'],
  bus: ['BUS', 'COACH'],
  metro: ['TRAM', 'SUBWAY'],
  battelli: ['FERRY'],
  impianti: ['FUNICULAR', 'AERIAL_LIFT', 'CABLE_CAR'],
};

/**
 * Calcolo percorso. from/to: id fermata oppure "lat,lon".
 * opts: { maxTransfers, groups (array di chiavi di MODE_GROUPS), wheelchair, maxWalkMin }
 */
export function plan(fromPlace, toPlace, { time, arriveBy = false, pageCursor, signal, opts = {} } = {}) {
  const all = Object.keys(MODE_GROUPS);
  const groups = opts.groups && opts.groups.length && opts.groups.length < all.length ? opts.groups : null;
  const walk = opts.maxWalkMin ? opts.maxWalkMin * 60 : undefined;
  return versioned('plan', {
    fromPlace,
    toPlace,
    time,
    arriveBy: arriveBy ? 'true' : undefined,
    pageCursor,
    language: lang,
    maxTransfers: opts.maxTransfers ?? undefined,
    transitModes: groups ? groups.flatMap((g) => MODE_GROUPS[g]) : undefined,
    pedestrianProfile: opts.wheelchair ? 'WHEELCHAIR' : undefined,
    maxPreTransitTime: walk,
    maxPostTransitTime: walk,
    maxDirectTime: walk,
    withFares: 'true',
  }, signal);
}
