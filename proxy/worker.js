// Proxy delle posizioni GPS dei mezzi per Move Italia.
//
// Scarica i feed GTFS-RT "VehiclePositions" delle aziende (protobuf, senza CORS), li decodifica e
// restituisce JSON leggero al browser.
//
// Pensato per il piano gratuito di Cloudflare Workers (10 ms di CPU per richiesta):
//  - ogni feed viene scaricato e decodificato al massimo una volta ogni 10 secondi per data center;
//    il risultato decodificato resta nella cache di Cloudflare ed è condiviso da tutti gli utenti;
//  - le altre richieste leggono la copia già pronta e filtrano solo la zona visibile;
//  - un feed in errore non blocca gli altri e conserva l'ultimo dato buono.
//
// Gira anche in Node 18+ con server.mjs (senza cache di Cloudflare, solo memoria).
//
// GET /vehicles?bbox=minLat,minLon,maxLat,maxLon[&feeds=id1,id2]
//   -> { generated, sources: [{ id, name, ok, count, age }], vehicles: [{ src, tripId, routeId, vehicleId, label, lat, lon, bearing, speed, ts }] }
// GET /health -> { ok: true, feeds: [...] }
import { FEEDS, decodeVehiclePositions, UA, intersects, vehiclesInBox } from './gtfsrt.js';
import { VT_BASE, MAX_TRAINS, parseLookup, compactStatus } from './treni.js';

export { FEEDS, decodeVehiclePositions };

const FEED_TTL_S = 10; // ogni quanto riscaricare un feed
const MAX_BBOX_DEG2 = 4; // rettangolo massimo richiedibile (circa 200 x 200 km)
const CACHE_HOST = 'https://cache.move-italia.internal';

// ------------------------------------------------------------------ cache a due livelli

const memo = new Map(); // id -> { at, data, error, pending }

/** Solo per i test: svuota la memoria del processo. */
export function _resetMemo() { memo.clear(); small.clear(); }

function edgeCache() {
  try { return typeof caches !== 'undefined' && caches.default ? caches.default : null; } catch { return null; }
}

async function readEdge(feed) {
  const c = edgeCache();
  if (!c) return null;
  const hit = await c.match(`${CACHE_HOST}/feed/${feed.id}`);
  if (!hit) return null;
  const entry = await hit.json();
  return entry;
}

function writeEdge(feed, entry, ctx) {
  const c = edgeCache();
  if (!c || !entry.data) return;
  const res = new Response(JSON.stringify(entry), {
    headers: { 'Content-Type': 'application/json', 'Cache-Control': `max-age=${FEED_TTL_S}` },
  });
  const p = c.put(`${CACHE_HOST}/feed/${feed.id}`, res);
  if (ctx && ctx.waitUntil) ctx.waitUntil(p);
}

async function download(feed, previous) {
  const entry = { at: Date.now(), data: null, error: null };
  try {
    const res = await fetch(feed.url, {
      headers: { 'User-Agent': UA, Accept: 'application/x-protobuf, application/octet-stream, */*' },
      signal: AbortSignal.timeout(8000),
      cf: { cacheTtl: FEED_TTL_S, cacheEverything: true }, // ignorato fuori da Cloudflare
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    entry.data = decodeVehiclePositions(new Uint8Array(await res.arrayBuffer()));
  } catch (e) {
    entry.error = String(e.message || e);
    if (previous && previous.data) entry.data = previous.data; // conserva l'ultimo dato buono
  }
  return entry;
}

async function loadFeed(feed, ctx) {
  const fresh = (e) => e && Date.now() - e.at < FEED_TTL_S * 1000;
  const hit = memo.get(feed.id);
  if (fresh(hit)) return hit;
  if (hit && hit.pending) return hit.pending; // richieste contemporanee: un solo download

  const pending = (async () => {
    // 1. copia già decodificata da un'altra richiesta nello stesso data center
    const edge = await readEdge(feed).catch(() => null);
    if (fresh(edge)) { memo.set(feed.id, edge); return edge; }
    // 2. download e decodifica
    const entry = await download(feed, hit || edge);
    memo.set(feed.id, entry);
    writeEdge(feed, entry, ctx);
    return entry;
  })();
  memo.set(feed.id, { ...(hit || {}), pending });
  try {
    return await pending;
  } catch (e) {
    const entry = { at: Date.now(), data: hit && hit.data, error: String(e) };
    memo.set(feed.id, entry);
    return entry;
  }
}

// ------------------------------------------------------------------ treni (ViaggiaTreno)

const TRAIN_TTL_S = 60;
const LOOKUP_TTL_S = 6 * 3600;
const small = new Map(); // chiave -> { at, ttl, value }

/** Cache generica a due livelli (memoria del processo + cache di Cloudflare) per piccoli JSON. */
async function cachedJson(key, ttlS, producer, ctx) {
  const m = small.get(key);
  if (m && Date.now() - m.at < ttlS * 1000) return m.value;
  const c = edgeCache();
  const url = `${CACHE_HOST}/k/${encodeURIComponent(key)}`;
  if (c) {
    const hit = await c.match(url).catch(() => null);
    if (hit) {
      const value = await hit.json();
      small.set(key, { at: Date.now(), value });
      return value;
    }
  }
  const value = await producer();
  small.set(key, { at: Date.now(), value });
  if (small.size > 2000) small.delete(small.keys().next().value);
  if (c) {
    const p = c.put(url, new Response(JSON.stringify(value), { headers: { 'Content-Type': 'application/json', 'Cache-Control': `max-age=${ttlS}` } }));
    if (ctx && ctx.waitUntil) ctx.waitUntil(p.catch(() => {}));
  }
  return value;
}

async function vt(path, as = 'json') {
  const res = await fetch(`${VT_BASE}${path}`, {
    headers: { 'User-Agent': UA, Accept: as === 'json' ? 'application/json' : 'text/plain' },
    signal: AbortSignal.timeout(6000),
  });
  if (!res.ok) throw new Error(`ViaggiaTreno HTTP ${res.status}`);
  return as === 'json' ? res.json() : res.text();
}

async function trainStatus(numero, ctx) {
  const day = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Rome' });
  const found = await cachedJson(`lookup:${day}:${numero}`, LOOKUP_TTL_S, async () => parseLookup(await vt(`/cercaNumeroTrenoTrenoAutocomplete/${numero}`, 'text')), ctx);
  const first = found && found[0];
  if (!first) return null;
  return cachedJson(`treno:${first.origine}:${numero}:${first.data}`, TRAIN_TTL_S,
    async () => compactStatus(await vt(`/andamentoTreno/${first.origine}/${numero}/${first.data}`)), ctx);
}

// ------------------------------------------------------------------ HTTP

function corsHeaders(request, env) {
  const allowed = (env.ALLOWED_ORIGINS || 'https://lorenzogarbi.it,https://www.lorenzogarbi.it,https://ifeldr.github.io,http://localhost:8000,http://127.0.0.1:8000')
    .split(',').map((s) => s.trim());
  const origin = request.headers.get('Origin') || '';
  return {
    'Access-Control-Allow-Origin': allowed.includes('*') ? '*' : (allowed.includes(origin) ? origin : allowed[0]),
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    Vary: 'Origin',
  };
}

function json(body, status, headers) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=5', ...headers },
  });
}

export async function handle(request, env = {}, ctx = undefined) {
  const url = new URL(request.url);
  const cors = corsHeaders(request, env);
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  if (request.method !== 'GET') return json({ error: 'metodo non consentito' }, 405, cors);

  const disabled = new Set((env.DISABLED_FEEDS || '').split(',').map((s) => s.trim()).filter(Boolean));
  const feeds = FEEDS.filter((f) => !disabled.has(f.id));

  if (url.pathname === '/health' || url.pathname === '/') {
    return json({ ok: true, app: 'move-italia-proxy', feeds: feeds.map((f) => ({ id: f.id, name: f.name, bbox: f.bbox, license: f.license, attribution: f.attribution })) }, 200, cors);
  }
  if (url.pathname === '/trains') {
    if ((env.DISABLE_TRAINS || '') === '1') return json({ generated: Date.now(), trains: {}, disabled: true }, 200, { ...cors, 'Cache-Control': 'public, max-age=3600' });
    const numbers = [...new Set((url.searchParams.get('numbers') || '').split(',').map((x) => x.trim()).filter((x) => /^\d{1,6}$/.test(x)))].slice(0, MAX_TRAINS);
    const trains = {};
    const errors = {};
    await Promise.all(numbers.map(async (n) => {
      try { trains[n] = await trainStatus(n, ctx); } catch (e) { trains[n] = null; errors[n] = String(e.message || e); }
    }));
    return json({ generated: Date.now(), trains, errors: Object.keys(errors).length ? errors : undefined }, 200, { ...cors, 'Cache-Control': 'public, max-age=30' });
  }
  if (url.pathname !== '/vehicles') return json({ error: 'non trovato' }, 404, cors);

  const bbox = (url.searchParams.get('bbox') || '').split(',').map(Number);
  if (bbox.length !== 4 || bbox.some((x) => !Number.isFinite(x)) || bbox[0] > bbox[2] || bbox[1] > bbox[3]) {
    return json({ error: 'bbox=minLat,minLon,maxLat,maxLon richiesto' }, 400, cors);
  }
  if ((bbox[2] - bbox[0]) * (bbox[3] - bbox[1]) > MAX_BBOX_DEG2) {
    return json({ generated: Date.now(), sources: [], vehicles: [], note: 'area troppo grande' }, 200, cors);
  }
  // Il browser può chiedere solo alcuni feed (quelli che non riesce a leggere da solo).
  const only = url.searchParams.get('feeds');
  const wanted = only ? new Set(only.split(',')) : null;

  const relevant = feeds.filter((f) => intersects(f.bbox, bbox) && (!wanted || wanted.has(f.id)));
  const nowS = Date.now() / 1000;
  const results = await Promise.all(relevant.map(async (f) => [f, await loadFeed(f, ctx)]));
  const vehicles = [];
  const sources = [];
  for (const [f, entry] of results) {
    const list = vehiclesInBox(entry.data, bbox, f.id, nowS);
    vehicles.push(...list);
    sources.push({
      id: f.id,
      name: f.name,
      license: f.license,
      attribution: f.attribution,
      ok: !entry.error,
      error: entry.error || undefined,
      count: list.length,
      age: entry.data && entry.data.headerTs ? Math.round(nowS - entry.data.headerTs) : null,
    });
  }
  return json({ generated: Date.now(), sources, vehicles }, 200, cors);
}

/** Come handle(), ma un errore imprevisto diventa comunque una risposta JSON con le intestazioni CORS. */
export async function safeHandle(request, env = {}, ctx = undefined) {
  try {
    return await handle(request, env, ctx);
  } catch (e) {
    return json({ error: `errore interno: ${e && e.message ? e.message : e}` }, 500, corsHeaders(request, env));
  }
}

export default {
  fetch: (request, env, ctx) => safeHandle(request, env, ctx),
};
