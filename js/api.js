// Client minimale per l'API pubblica di Transitous (MOTIS 2).
// Documentazione e condizioni d'uso: https://transitous.org/api/
//
// Dal browser non si può impostare lo User-Agent: Transitous identifica l'app
// tramite l'header Referer (inviato automaticamente dal browser), quindi i
// contatti sono pubblicati nella pagina "Info".

export const API_BASE = 'https://api.transitous.org';

// Gli endpoint versionati cambiano numero di versione nel tempo (v1 … v6).
// Proviamo dalla più recente e ricordiamo quella che risponde.
const VERSIONED = {
  plan: [6, 5, 4, 3, 2, 1],
  stoptimes: [6, 5, 4, 3, 2, 1],
  trip: [6, 5, 4, 3, 2, 1],
  'map/stops': [6, 5, 4, 3, 2, 1],
  'map/trips': [6, 5, 4, 3, 2, 1],
};
const VERSION_TTL = 24 * 3600 * 1000;

export class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

function query(params) {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '') continue;
    qs.set(k, Array.isArray(v) ? v.join(',') : String(v));
  }
  return qs.toString();
}

async function get(path, params, signal) {
  let res;
  try {
    res = await fetch(`${API_BASE}${path}?${query(params)}`, {
      signal,
      headers: { Accept: 'application/json' },
    });
  } catch (e) {
    if (e.name === 'AbortError') throw e;
    throw new ApiError('Impossibile contattare il server di Transitous. Controlla la connessione e riprova.', 0);
  }
  if (!res.ok) {
    let msg = `Errore ${res.status} dal server`;
    try {
      const body = await res.json();
      if (body && body.error) msg = body.error;
    } catch { /* corpo non JSON */ }
    if (res.status === 429) msg = 'Troppe richieste al server: riprova tra poco.';
    throw new ApiError(msg, res.status);
  }
  return res.json();
}

function readVersion(name) {
  try {
    const raw = localStorage.getItem(`apiv:${name}`);
    if (!raw) return null;
    const { v, t } = JSON.parse(raw);
    return Date.now() - t < VERSION_TTL ? v : null;
  } catch { return null; }
}

function saveVersion(name, v) {
  try { localStorage.setItem(`apiv:${name}`, JSON.stringify({ v, t: Date.now() })); } catch { /* ignora */ }
}

async function versioned(name, params, signal) {
  const known = readVersion(name);
  const order = known ? [known, ...VERSIONED[name].filter((v) => v !== known)] : VERSIONED[name];
  let last;
  for (const v of order) {
    try {
      const data = await get(`/api/v${v}/${name}`, params, signal);
      if (v !== known) saveVersion(name, v);
      return data;
    } catch (e) {
      if (e instanceof ApiError && e.status === 404 && /not found|404/i.test(e.message)) {
        last = e;
        continue; // versione non disponibile su questo server
      }
      throw e;
    }
  }
  throw last || new ApiError('Endpoint non disponibile', 404);
}

/** Ricerca di fermate, indirizzi e luoghi. */
export function geocode(text, { stopsOnly = false, near, signal } = {}) {
  return get('/api/v1/geocode', {
    text,
    language: 'it',
    type: stopsOnly ? 'STOP' : undefined,
    place: near ? `${near.lat},${near.lon}` : undefined,
  }, signal);
}

/** Prossime partenze da una fermata. */
export function stoptimes(stopId, { n = 20, pageCursor, time, signal } = {}) {
  return versioned('stoptimes', { stopId, n, pageCursor, time, language: 'it' }, signal);
}

/** Dettaglio di una corsa (tutte le fermate). */
export function trip(tripId, { signal } = {}) {
  return versioned('trip', { tripId, language: 'it' }, signal);
}

/** Fermate dentro un rettangolo (min/max = "lat,lon"). */
export function stopsInBox(min, max, { signal } = {}) {
  return versioned('map/stops', { min, max, language: 'it' }, signal);
}

/** Segmenti di corsa (mezzi in movimento) nel rettangolo e nella finestra temporale. */
export function tripsInBox(min, max, zoom, startTime, endTime, { signal } = {}) {
  return versioned('map/trips', { min, max, zoom: Math.round(zoom), startTime, endTime, language: 'it' }, signal);
}

/** Tracciati delle linee nel rettangolo (endpoint sperimentale di MOTIS). */
export function routesInBox(min, max, zoom, { signal } = {}) {
  return get('/api/experimental/map/routes', { min, max, zoom: Math.round(zoom), language: 'it' }, signal);
}

/** Calcolo percorso. from/to: id fermata oppure "lat,lon". */
export function plan(fromPlace, toPlace, { time, arriveBy = false, pageCursor, signal } = {}) {
  return versioned('plan', {
    fromPlace,
    toPlace,
    time,
    arriveBy: arriveBy ? 'true' : undefined,
    pageCursor,
    language: 'it',
  }, signal);
}
