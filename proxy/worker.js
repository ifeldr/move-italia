// Proxy delle posizioni GPS dei mezzi per Move Italia.
//
// Scarica i feed GTFS-RT "VehiclePositions" delle aziende (formato protobuf, senza CORS),
// li decodifica e restituisce JSON leggero al browser, con una cache di pochi secondi
// così che molti utenti non moltiplichino le richieste verso le aziende.
//
// Gira come Cloudflare Worker (export default) oppure in Node 18+ con server.mjs.
//
// GET /vehicles?bbox=minLat,minLon,maxLat,maxLon
//   -> { generated, sources: [{ id, name, ok, count, age }], vehicles: [{ src, tripId, routeId, vehicleId, label, lat, lon, bearing, speed, ts }] }
// GET /health -> { ok: true, feeds: [...] }

// Feed aperti elencati in Transitland Atlas. Verifica le condizioni d'uso di ciascuno prima di attivarlo.
export const FEEDS = [
  { id: 'actv-bus', name: 'ACTV bus (Venezia)', url: 'https://tpl.actv.it/aut/GTFSRT/vehiclePositions', bbox: [45.15, 11.95, 45.70, 12.65] },
  { id: 'actv-nav', name: 'ACTV navigazione (Venezia)', url: 'https://tpl.actv.it/nav/GTFSRT/vehiclePositions', bbox: [45.15, 12.05, 45.60, 12.65] },
  { id: 'gtt', name: 'GTT (Torino)', url: 'https://percorsieorari.gtt.to.it/das_gtfsrt/vehicle_position.aspx', bbox: [44.80, 7.30, 45.35, 8.00] },
  { id: 'roma', name: 'Roma Mobilità (ATAC e altri)', url: 'https://romamobilita.it/sites/default/files/rome_rtgtfs_vehicle_positions_feed.pb', bbox: [41.55, 12.15, 42.20, 12.95] },
  { id: 'tep', name: 'TEP (Parma)', url: 'https://temporeale.cl.tep.pr.it/temporeale/vehicle_positions.pb', bbox: [44.55, 9.95, 45.05, 10.65] },
  { id: 'toscana', name: 'Autolinee Toscane (linee regionali)', url: 'https://regionetoscana.smartregion.toscana.it/mobility/artifacts/gtfs-rt/vehicle-positions', bbox: [42.20, 9.60, 44.50, 12.40] },
];

const FEED_TTL_MS = 10000; // cache di ogni feed
const MAX_AGE_S = 300; // posizioni più vecchie di 5 minuti vengono scartate
const MAX_BBOX_DEG2 = 4; // rettangolo massimo richiedibile (circa 200 x 200 km)
const UA = 'move-italia-proxy/1.0 (+https://github.com/ifeldr/move-italia)';

// ------------------------------------------------------------------ decodifica protobuf minima

class Reader {
  constructor(buf) {
    this.b = buf;
    this.v = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    this.p = 0;
  }

  get done() { return this.p >= this.b.length; }

  varint() {
    let r = 0; let mul = 1; let byte;
    do {
      if (this.p >= this.b.length) throw new Error('varint troncato');
      byte = this.b[this.p++];
      r += (byte & 0x7f) * mul;
      mul *= 128;
    } while (byte & 0x80);
    return r;
  }

  bytes() {
    const n = this.varint();
    const s = this.b.subarray(this.p, this.p + n);
    this.p += n;
    return s;
  }

  float() { const f = this.v.getFloat32(this.p, true); this.p += 4; return f; }

  double() { const f = this.v.getFloat64(this.p, true); this.p += 8; return f; }

  skip(wire) {
    if (wire === 0) this.varint();
    else if (wire === 1) this.p += 8;
    else if (wire === 2) { const n = this.varint(); this.p += n; } // non "this.p += this.varint()": p verrebbe letto prima
    else if (wire === 5) this.p += 4;
    else throw new Error(`wire type ${wire} non gestito`);
  }

  *fields() {
    while (!this.done) {
      const key = this.varint();
      yield [Math.floor(key / 8), key & 7];
    }
  }
}

const td = new TextDecoder();
const str = (r) => td.decode(r.bytes());

function readMessage(buf, handlers) {
  const r = new Reader(buf);
  const out = {};
  for (const [field, wire] of r.fields()) {
    const h = handlers[field];
    if (h) h(r, out, wire); else r.skip(wire);
  }
  return out;
}

const TRIP = {
  1: (r, o) => { o.tripId = str(r); },
  2: (r, o) => { o.startTime = str(r); },
  3: (r, o) => { o.startDate = str(r); },
  5: (r, o) => { o.routeId = str(r); },
  6: (r, o) => { o.directionId = r.varint(); },
};
const VEHICLE_DESC = {
  1: (r, o) => { o.id = str(r); },
  2: (r, o) => { o.label = str(r); },
};
const POSITION = {
  1: (r, o) => { o.lat = r.float(); },
  2: (r, o) => { o.lon = r.float(); },
  3: (r, o) => { o.bearing = r.float(); },
  4: (r, o) => { o.odometer = r.double(); },
  5: (r, o) => { o.speed = r.float(); },
};
const VEHICLE_POSITION = {
  1: (r, o) => { o.trip = readMessage(r.bytes(), TRIP); },
  2: (r, o) => { o.position = readMessage(r.bytes(), POSITION); },
  3: (r, o) => { o.stopSequence = r.varint(); },
  4: (r, o) => { o.status = r.varint(); },
  5: (r, o) => { o.timestamp = r.varint(); },
  7: (r, o) => { o.stopId = str(r); },
  8: (r, o) => { o.vehicle = readMessage(r.bytes(), VEHICLE_DESC); },
};
const ENTITY = {
  1: (r, o) => { o.id = str(r); },
  2: (r, o) => { o.deleted = !!r.varint(); },
  4: (r, o) => { o.vehicle = readMessage(r.bytes(), VEHICLE_POSITION); },
};
const HEADER = { 3: (r, o) => { o.timestamp = r.varint(); } };

/** Decodifica un FeedMessage GTFS-RT tenendo solo le posizioni dei veicoli. */
export function decodeVehiclePositions(buf) {
  const r = new Reader(buf);
  let headerTs = 0;
  const vehicles = [];
  for (const [field, wire] of r.fields()) {
    if (field === 1 && wire === 2) headerTs = readMessage(r.bytes(), HEADER).timestamp || 0;
    else if (field === 2 && wire === 2) {
      const e = readMessage(r.bytes(), ENTITY);
      const v = e.vehicle;
      if (e.deleted || !v || !v.position || typeof v.position.lat !== 'number') continue;
      const p = v.position;
      if (!Number.isFinite(p.lat) || !Number.isFinite(p.lon) || (p.lat === 0 && p.lon === 0)) continue;
      vehicles.push({
        tripId: (v.trip && v.trip.tripId) || null,
        routeId: (v.trip && v.trip.routeId) || null,
        startDate: (v.trip && v.trip.startDate) || null,
        vehicleId: (v.vehicle && v.vehicle.id) || e.id || null,
        label: (v.vehicle && v.vehicle.label) || null,
        lat: Math.round(p.lat * 1e6) / 1e6,
        lon: Math.round(p.lon * 1e6) / 1e6,
        bearing: typeof p.bearing === 'number' ? Math.round(p.bearing) : null,
        speed: typeof p.speed === 'number' ? Math.round(p.speed * 10) / 10 : null,
        ts: v.timestamp || headerTs || null,
      });
    } else r.skip(wire);
  }
  return { headerTs, vehicles };
}

// ------------------------------------------------------------------ scaricamento con cache

const memo = new Map(); // id -> { at, data, error }

async function loadFeed(feed, ctx) {
  const hit = memo.get(feed.id);
  if (hit && Date.now() - hit.at < FEED_TTL_MS) return hit;
  // Unisce le richieste contemporanee per lo stesso feed.
  if (hit && hit.pending) return hit.pending;
  const pending = (async () => {
    const entry = { at: Date.now(), data: null, error: null };
    try {
      const res = await fetch(feed.url, {
        headers: { 'User-Agent': UA, Accept: 'application/x-protobuf, application/octet-stream, */*' },
        signal: AbortSignal.timeout(8000),
        cf: { cacheTtl: 10, cacheEverything: true }, // ignorato fuori da Cloudflare
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      entry.data = decodeVehiclePositions(new Uint8Array(await res.arrayBuffer()));
    } catch (e) {
      entry.error = String(e.message || e);
      if (hit && hit.data) entry.data = hit.data; // tiene l'ultimo dato buono
    }
    memo.set(feed.id, entry);
    return entry;
  })();
  memo.set(feed.id, { ...(hit || {}), pending });
  if (ctx && ctx.waitUntil) ctx.waitUntil(pending);
  return pending;
}

const intersects = (a, b) => a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];

// ------------------------------------------------------------------ HTTP

function corsHeaders(request, env) {
  const allowed = (env.ALLOWED_ORIGINS || 'https://ifeldr.github.io,http://localhost:8000,http://127.0.0.1:8000')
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
    return json({ ok: true, feeds: feeds.map((f) => ({ id: f.id, name: f.name, bbox: f.bbox })) }, 200, cors);
  }
  if (url.pathname !== '/vehicles') return json({ error: 'non trovato' }, 404, cors);

  const bbox = (url.searchParams.get('bbox') || '').split(',').map(Number);
  if (bbox.length !== 4 || bbox.some((x) => !Number.isFinite(x)) || bbox[0] > bbox[2] || bbox[1] > bbox[3]) {
    return json({ error: 'bbox=minLat,minLon,maxLat,maxLon richiesto' }, 400, cors);
  }
  if ((bbox[2] - bbox[0]) * (bbox[3] - bbox[1]) > MAX_BBOX_DEG2) {
    return json({ generated: Date.now(), sources: [], vehicles: [], note: 'area troppo grande' }, 200, cors);
  }

  const relevant = feeds.filter((f) => intersects(f.bbox, bbox));
  const nowS = Date.now() / 1000;
  const results = await Promise.all(relevant.map(async (f) => [f, await loadFeed(f, ctx)]));
  const vehicles = [];
  const sources = [];
  for (const [f, entry] of results) {
    let count = 0;
    for (const v of (entry.data && entry.data.vehicles) || []) {
      if (v.ts && nowS - v.ts > MAX_AGE_S) continue;
      if (v.lat < bbox[0] || v.lat > bbox[2] || v.lon < bbox[1] || v.lon > bbox[3]) continue;
      vehicles.push({ src: f.id, ...v });
      count++;
    }
    sources.push({
      id: f.id,
      name: f.name,
      ok: !entry.error,
      error: entry.error || undefined,
      count,
      age: entry.data && entry.data.headerTs ? Math.round(nowS - entry.data.headerTs) : null,
    });
  }
  return json({ generated: Date.now(), sources, vehicles }, 200, cors);
}

export default {
  fetch: (request, env, ctx) => handle(request, env, ctx),
};
