// Posizione dei mezzi: stima dall'orario (Transitous) + posizioni GPS (proxy facoltativo), con animazione fluida.
//
// Fonti, in ordine di affidabilità:
//  1. GPS dell'azienda (GTFS-RT VehiclePositions) tramite il proxy configurato in config.js;
//  2. tempo reale di Transitous (orari aggiornati con il ritardo): posizione calcolata lungo il percorso;
//  3. solo orario programmato: posizione stimata.
import { decodePolyline, esc, legPoints } from './util.js';
import { VEHICLE_PROXY } from './config.js';
import { FEEDS, decodeVehiclePositions, intersects, vehiclesInBox } from '../proxy/gtfsrt.js';
import { lineColors } from './ui.js';
import { kindOf, pictogram } from './icons.js';

// ------------------------------------------------------------------ orologio
// Se l'orologio del dispositivo è sbagliato, i mezzi finiscono nel posto sbagliato:
// confrontiamo con l'ora del server che ospita il sito (stessa origine, header Date leggibile).
let clockOffset = 0;
let clockChecked = false;
export async function syncClock() {
  if (clockChecked) return clockOffset;
  clockChecked = true;
  try {
    const t0 = Date.now();
    const res = await fetch(`./?orologio=${t0}`, { method: 'HEAD', cache: 'no-store' });
    const t1 = Date.now();
    const d = res.headers.get('Date');
    if (d) {
      const off = new Date(d).getTime() + 500 - (t0 + t1) / 2; // Date ha risoluzione di 1 s
      if (Math.abs(off) > 5000) clockOffset = off;
    }
  } catch { /* nessuna correzione */ }
  return clockOffset;
}
export const now = () => Date.now() + clockOffset;
export const clockSkew = () => clockOffset;

// ------------------------------------------------------------------ geometria
const RAIL = new Set(['RAIL', 'HIGHSPEED_RAIL', 'LONG_DISTANCE', 'NIGHT_RAIL', 'REGIONAL_FAST_RAIL', 'REGIONAL_RAIL', 'SUBURBAN', 'SUBWAY', 'METRO']);

function near(a, b, tol) {
  return Math.abs(a[0] - b[0]) < tol && Math.abs(a[1] - b[1]) < tol;
}

/** Decodifica la polyline scegliendo la precisione che combacia con la fermata di partenza. */
function segPoints(seg) {
  const from = [seg.from.lat, seg.from.lon];
  const to = [seg.to.lat, seg.to.lon];
  if (!seg.polyline) return [from, to];
  for (const p of [5, 6, 7]) {
    const pts = decodePolyline(seg.polyline, p);
    if (pts.length >= 2 && near(pts[0], from, 0.01)) return pts;
  }
  return [from, to];
}

export function cumulative(pts) {
  const cum = [0];
  for (let i = 1; i < pts.length; i++) {
    const [a, b] = [pts[i - 1], pts[i]];
    const dx = (b[1] - a[1]) * Math.cos((a[0] * Math.PI) / 180);
    cum.push(cum[i - 1] + Math.hypot(dx, b[0] - a[0]));
  }
  return cum;
}

function pointAt(pts, cum, frac) {
  const total = cum[cum.length - 1];
  const target = total * Math.min(1, Math.max(0, frac));
  let i = 1;
  while (i < cum.length - 1 && cum[i] < target) i++;
  const span = cum[i] - cum[i - 1] || 1;
  const k = (target - cum[i - 1]) / span;
  const a = pts[i - 1]; const b = pts[i];
  return [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k];
}

/** Punto della polyline più vicino a p, con la frazione di percorso corrispondente. */
export function snap(pts, cum, p) {
  const total = cum[cum.length - 1] || 1;
  const kx = Math.cos((p[0] * Math.PI) / 180);
  let best = { d: Infinity, pt: pts[0], frac: 0 };
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1]; const b = pts[i];
    const ax = a[1] * kx; const ay = a[0]; const bx = b[1] * kx; const by = b[0];
    const px = p[1] * kx; const py = p[0];
    const dx = bx - ax; const dy = by - ay;
    const len2 = dx * dx + dy * dy || 1e-12;
    const u = Math.min(1, Math.max(0, ((px - ax) * dx + (py - ay) * dy) / len2));
    const qx = ax + u * dx; const qy = ay + u * dy;
    const d = Math.hypot(px - qx, py - qy);
    if (d < best.d) best = { d, pt: [qy, qx / kx], frac: (cum[i - 1] + u * (cum[i] - cum[i - 1])) / total };
  }
  best.meters = best.d * 111320;
  return best;
}

/**
 * Profilo di velocità a trapezio: accelera, viaggia, frena.
 * Un mezzo passa più tempo vicino alle fermate che a metà tratta: con l'interpolazione
 * lineare sembrerebbe sempre in anticipo all'uscita e in ritardo all'arrivo.
 */
function travelled(f, mode) {
  const a = RAIL.has(mode) ? 0.25 : 0.18; // quota di tempo in accelerazione (e in frenata)
  if (f <= 0) return 0;
  if (f >= 1) return 1;
  const k = 1 / (1 - a); // velocità di crociera normalizzata
  if (f < a) return (k * f * f) / (2 * a);
  if (f > 1 - a) return 1 - (k * (1 - f) * (1 - f)) / (2 * a);
  return k * (f - a / 2);
}

/** Inverso di travelled(): frazione di tempo dato lo spazio percorso. */
function timeFraction(d, mode) {
  const a = RAIL.has(mode) ? 0.25 : 0.18;
  const k = 1 / (1 - a);
  if (d <= 0) return 0;
  if (d >= 1) return 1;
  if (d < (k * a) / 2) return Math.sqrt((2 * a * d) / k);
  if (d > 1 - (k * a) / 2) return 1 - Math.sqrt((2 * a * (1 - d)) / k);
  return d / k + a / 2;
}

/**
 * Di quanto il mezzo è in ritardo (ms) rispetto alla tabella oraria che Transitous usa per la stima,
 * calcolato dalla posizione GPS. Serve a far muovere il mezzo in modo continuo tra un aggiornamento
 * GPS e l'altro (ogni 15 s), invece di farlo saltare: posizione = stima(adesso - ritardo).
 */
function gpsOffset(tr, g) {
  const p = [g.lat, g.lon];
  let best = null;
  for (const s of tr.segs) {
    const sn = snap(s.pts, s.cum, p);
    if (!best || sn.meters < best.sn.meters) best = { s, sn };
  }
  if (!best || best.sn.meters > 150) return null;
  const f = timeFraction(best.sn.frac, tr.mode);
  const tEq = best.s.t0 + f * (best.s.t1 - best.s.t0);
  const off = g.ts * 1000 - tEq;
  return Math.abs(off) > 20 * 60000 ? null : off;
}

// ------------------------------------------------------------------ corse dai segmenti di Transitous

/** Raggruppa i segmenti per corsa (un segmento = tratta tra due fermate). */
export function buildTrips(segments) {
  const trips = new Map();
  for (const seg of segments || []) {
    const info = (seg.trips && seg.trips[0]) || {};
    const id = info.tripId || `${seg.departure}|${seg.from.name}|${seg.routeColor}`;
    if (!trips.has(id)) {
      trips.set(id, {
        id,
        tripId: info.tripId,
        label: info.displayName || info.routeShortName || '',
        mode: seg.mode,
        routeColor: seg.routeColor,
        segs: [],
      });
    }
    const pts = segPoints(seg);
    trips.get(id).segs.push({
      seg, pts, cum: cumulative(pts),
      t0: new Date(seg.departure).getTime(), t1: new Date(seg.arrival).getTime(),
      realTime: !!seg.realTime,
    });
  }
  for (const tr of trips.values()) {
    tr.segs.sort((a, b) => a.t0 - b.t0);
    tr.realTime = tr.segs.some((s) => s.realTime);
  }
  return trips;
}

/** Posizione stimata dall'orario: in movimento lungo il segmento o ferma alla fermata. */
export function estimate(trip, t) {
  const segs = trip.segs;
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i];
    if (t >= s.t0 && t <= s.t1) {
      const f = s.t1 > s.t0 ? (t - s.t0) / (s.t1 - s.t0) : 1;
      return { pos: pointAt(s.pts, s.cum, travelled(f, trip.mode)), seg: s, moving: true };
    }
    const next = segs[i + 1];
    // Sosta in fermata tra l'arrivo di un segmento e la partenza del successivo.
    if (next && t > s.t1 && t < next.t0) return { pos: s.pts[s.pts.length - 1], seg: next, moving: false, stopName: s.seg.to.name };
  }
  // Pochi secondi prima della partenza: fermo alla prima fermata.
  if (segs.length && t < segs[0].t0 && segs[0].t0 - t < 90000) return { pos: segs[0].pts[0], seg: segs[0], moving: false, stopName: segs[0].seg.from.name };
  return null;
}

// ------------------------------------------------------------------ GPS: lettura diretta + proxy
//
// Per ogni azienda il browser prova prima a leggere il feed direttamente (gratis, nessun intermediario).
// Se l'azienda non lo permette (CORS) o il file è troppo pesante per il telefono, usa il proxy, se configurato.
// Se il proxy non risponde (per esempio limite giornaliero raggiunto) si mette in pausa per qualche minuto:
// nel frattempo i mezzi vengono mostrati con le posizioni stimate.

const DIRECT_KEY = 'gps-diretto'; // id feed -> { ok: bool, big: bool, at }
const DIRECT_RETRY_MS = 24 * 3600000; // un feed che blocca il browser viene ritentato dopo un giorno
const DIRECT_TTL_MS = 12000; // ogni quanto riscaricare un feed letto direttamente
const DIRECT_MAX_BYTES = 1500000; // oltre questa dimensione, se c'è il proxy, meglio lui (consumo dati)
const PROXY_PAUSE_MS = 5 * 60000;

export const gpsStatus = { last: null, count: 0, error: null, sources: [], pausedUntil: 0 };
const directData = new Map(); // id -> { at, data, pending }

function directState() {
  try { return JSON.parse(localStorage.getItem(DIRECT_KEY) || '{}'); } catch { return {}; }
}
function saveDirectState(id, v) {
  const all = directState();
  all[id] = { ...v, at: Date.now() };
  try { localStorage.setItem(DIRECT_KEY, JSON.stringify(all)); } catch { /* ignora */ }
}

/** Il feed va provato direttamente dal browser? */
function tryDirect(feed) {
  const st = directState()[feed.id];
  if (!st) return true;
  if (st.ok === false) return Date.now() - st.at > DIRECT_RETRY_MS;
  if (st.big && VEHICLE_PROXY) return false;
  return true;
}

async function loadDirect(feed, signal) {
  const hit = directData.get(feed.id);
  if (hit && hit.data && Date.now() - hit.at < DIRECT_TTL_MS) return hit.data;
  if (hit && hit.pending) return hit.pending;
  const pending = (async () => {
    const res = await fetch(feed.url, { mode: 'cors', cache: 'no-store', signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const buf = new Uint8Array(await res.arrayBuffer());
    const data = decodeVehiclePositions(buf);
    saveDirectState(feed.id, { ok: true, big: buf.byteLength > DIRECT_MAX_BYTES });
    directData.set(feed.id, { at: Date.now(), data });
    return data;
  })();
  directData.set(feed.id, { ...(hit || {}), pending });
  try {
    return await pending;
  } catch (e) {
    directData.delete(feed.id);
    if (e.name !== 'AbortError') saveDirectState(feed.id, { ok: false });
    throw e;
  }
}

/** Il GPS può funzionare in questa zona? (proxy configurato o feed leggibili direttamente) */
export function gpsEnabled(bounds) {
  const feeds = bounds ? FEEDS.filter((f) => intersects(f.bbox, bounds.map(Number))) : FEEDS;
  if (!feeds.length) return false;
  return !!VEHICLE_PROXY || feeds.some(tryDirect);
}

/** Posizioni GPS nel rettangolo [minLat, minLon, maxLat, maxLon], da tutte le fonti disponibili. */
export async function fetchGps(bounds, signal) {
  const bbox = bounds.map(Number);
  const feeds = FEEDS.filter((f) => intersects(f.bbox, bbox));
  if (!feeds.length) return [];
  const vehicles = [];
  const sources = [];
  const viaProxy = [];

  await Promise.all(feeds.map(async (f) => {
    if (!tryDirect(f)) { viaProxy.push(f); return; }
    try {
      const data = await loadDirect(f, signal);
      const list = vehiclesInBox(data, bbox, f.id);
      vehicles.push(...list);
      sources.push({ id: f.id, name: f.name, ok: true, count: list.length, mode: 'diretto' });
    } catch (e) {
      if (e.name === 'AbortError') throw e;
      viaProxy.push(f);
    }
  }));

  if (viaProxy.length && VEHICLE_PROXY) {
    if (Date.now() < gpsStatus.pausedUntil) {
      viaProxy.forEach((f) => sources.push({ id: f.id, name: f.name, ok: false, count: 0, mode: 'proxy', error: 'proxy in pausa' }));
    } else {
      const url = `${VEHICLE_PROXY.replace(/\/$/, '')}/vehicles?bbox=${bbox.map((x) => x.toFixed(4)).join(',')}&feeds=${viaProxy.map((f) => f.id).join(',')}`;
      try {
        const res = await fetch(url, { signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        vehicles.push(...data.vehicles);
        (data.sources || []).forEach((x) => sources.push({ ...x, mode: 'proxy' }));
        gpsStatus.error = null;
      } catch (e) {
        if (e.name === 'AbortError') throw e;
        // Limite raggiunto o proxy irraggiungibile: pausa, poi si riprova.
        gpsStatus.pausedUntil = Date.now() + PROXY_PAUSE_MS;
        gpsStatus.error = e.message;
        viaProxy.forEach((f) => sources.push({ id: f.id, name: f.name, ok: false, count: 0, mode: 'proxy', error: e.message }));
      }
    }
  } else {
    viaProxy.forEach((f) => sources.push({ id: f.id, name: f.name, ok: false, count: 0, mode: 'nessuno', error: 'non leggibile dal browser e proxy non configurato' }));
  }
  gpsStatus.last = Date.now();
  gpsStatus.count = vehicles.length;
  gpsStatus.sources = sources;
  return vehicles;
}

// ------------------------------------------------------------------ treni: ViaggiaTreno tramite il proxy

const trainCache = new Map(); // numero -> { at, data }
const TRAIN_TTL_MS = 60000;
export const trainStatus = { last: null, error: null, count: 0, disabled: false };

// Solo le categorie Trenitalia sono su ViaggiaTreno (non Railjet, Italo, ecc.).
const VT_CATEGORIES = /^(R|RV|REG|IC|ICN|FR|FA|FB|EC|EN|EXP|MET)\b/i;
export const onViaggiaTreno = (label) => !label || VT_CATEGORIES.test(String(label).trim());

/** Stato dei treni (ritardo, ultimo rilevamento) per i numeri indicati. Map numero -> dati. */
export async function fetchTrains(numbers, signal) {
  const out = new Map();
  if (!VEHICLE_PROXY || trainStatus.disabled) return out;
  const wanted = [...new Set(numbers.filter(Boolean))];
  const missing = [];
  for (const n of wanted) {
    const c = trainCache.get(n);
    if (c && Date.now() - c.at < TRAIN_TTL_MS) { if (c.data) out.set(n, c.data); } else missing.push(n);
  }
  if (missing.length && Date.now() >= gpsStatus.pausedUntil) {
    try {
      const res = await fetch(`${VEHICLE_PROXY.replace(/\/$/, '')}/trains?numbers=${missing.slice(0, 10).join(',')}`, { signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (data.disabled) { trainStatus.disabled = true; return out; }
      for (const n of missing.slice(0, 10)) {
        const d = data.trains ? data.trains[n] : null;
        trainCache.set(n, { at: Date.now(), data: d || null });
        if (d) out.set(n, d);
      }
      trainStatus.error = null;
    } catch (e) {
      if (e.name === 'AbortError') throw e;
      trainStatus.error = e.message;
    }
  }
  trainStatus.last = Date.now();
  trainStatus.count = out.size;
  return out;
}

/** Attribuzioni (HTML) delle aziende i cui dati GPS sono mostrati. */
export function gpsAttributions(gps) {
  const ids = new Set(gps.map((g) => g.src));
  return FEEDS.filter((f) => ids.has(f.id)).map((f) => `<a href="${f.attributionUrl}" target="_blank" rel="noopener">${esc(f.attribution)}</a>${f.license ? ` (${esc(f.license)})` : ''}`);
}

/** Aggiorna le attribuzioni GPS sul controllo Leaflet della mappa. */
export function syncAttribution(map, gps, state = { current: [] }) {
  if (!map.attributionControl) return state;
  const next = gpsAttributions(gps);
  for (const a of state.current) if (!next.includes(a)) map.attributionControl.removeAttribution(a);
  for (const a of next) if (!state.current.includes(a)) map.attributionControl.addAttribution(a);
  state.current = next;
  return state;
}

const GPS_MAX_AGE = 120000;

/** Indice dei veicoli GPS per id di corsa GTFS. */
function gpsIndex(gps) {
  const m = new Map();
  for (const v of gps) if (v.tripId) m.set(v.tripId, v);
  return m;
}

/** L'id di corsa di Transitous è "data_ora_dataset_tripid": cerca il GPS con lo stesso trip_id finale. */
function matchGps(index, tripId) {
  if (!tripId || !index.size) return null;
  for (let cut = tripId.indexOf('_'); cut >= 0; cut = tripId.indexOf('_', cut + 1)) {
    const v = index.get(tripId.slice(cut + 1));
    if (v) return v;
  }
  return index.get(tripId) || null;
}

/**
 * Unisce stime e GPS. Restituisce l'elenco dei veicoli da disegnare:
 * { id, pos, label, mode, routeColor, source: 'gps'|'rt'|'sched', tripId, info }
 */
export function fuse(trips, gps, t, trains = null) {
  // Solo mezzi in servizio: senza corsa assegnata sono in deposito o fuori servizio
  // (nei dati ACTV sono decine, fermi nelle rimesse) e confonderebbero la mappa.
  const live = gps.filter((g) => g.tripId && t - g.ts * 1000 < GPS_MAX_AGE);
  const index = gpsIndex(live);
  const used = new Set();
  const out = [];
  const pending = []; // corse senza GPS abbinato per codice: candidate all'abbinamento per vicinanza

  const withGps = (tr, est, g) => {
    used.add(g);
    // 1. Mezzo in movimento continuo: stima lungo il percorso spostata del ritardo misurato dal GPS.
    const off = gpsOffset(tr, g);
    if (off !== null) {
      const moving = estimate(tr, t - off);
      if (moving) return { id: tr.id, pos: moving.pos, label: tr.label, mode: tr.mode, routeColor: tr.routeColor, source: 'gps', tripId: tr.tripId, gps: g, est: moving };
    }
    // 2. Altrimenti posizione GPS agganciata al percorso (elimina lo "sbandamento" del segnale).
    let pos = [g.lat, g.lon];
    const s = est ? est.seg : tr.segs[0];
    if (s) {
      const sn = snap(s.pts, s.cum, pos);
      if (sn.meters < 120) pos = sn.pt;
    }
    return { id: tr.id, pos, label: tr.label, mode: tr.mode, routeColor: tr.routeColor, source: 'gps', tripId: tr.tripId, gps: g, est };
  };

  for (const tr of trips.values()) {
    const est = estimate(tr, t);
    const g = matchGps(index, tr.tripId);
    if (g && !used.has(g)) { out.push(withGps(tr, est, g)); continue; }
    // Treni: ritardo reale da ViaggiaTreno (ultimo rilevamento), se disponibile.
    const tv = trains && RAIL.has(tr.mode) ? trains.get(trainNumber(tr.label)) : null;
    if (tv && !tv.arrivato && !tv.nonPartito && !tv.soppresso && est) {
      const shifted = shiftForDelay(tr, est, t, tv.ritardo);
      out.push({ id: tr.id, pos: shifted.pos, label: tr.label, mode: tr.mode, routeColor: tr.routeColor, source: 'treno', tripId: tr.tripId, est: shifted, train: tv });
      continue;
    }
    if (est) pending.push({ tr, est });
  }

  // Secondo passaggio: se i codici delle corse non coincidono (Transitous può riceverli da un'altra fonte),
  // abbina per linea e vicinanza. Coppie più vicine prima, massimo 500 m.
  const free = live.filter((g) => !used.has(g) && gpsLine(g));
  const pairs = [];
  for (const p of pending) {
    const line = normLine(p.tr.label);
    if (!line) continue;
    for (const g of free) {
      if (normLine(gpsLine(g)) !== line) continue;
      const d = meters(p.est.pos, [g.lat, g.lon]);
      if (d < 500) pairs.push({ p, g, d });
    }
  }
  pairs.sort((x, y) => x.d - y.d);
  const done = new Set();
  for (const { p, g } of pairs) {
    if (done.has(p) || used.has(g)) continue;
    done.add(p);
    out.push(withGps(p.tr, p.est, g));
  }
  for (const p of pending) {
    if (done.has(p)) continue;
    out.push({ id: p.tr.id, pos: p.est.pos, label: p.tr.label, mode: p.tr.mode, routeColor: p.tr.routeColor, source: p.tr.realTime ? 'rt' : 'sched', tripId: p.tr.tripId, est: p.est });
  }

  // Mezzi in servizio che Transitous non conosce: mostrati comunque, con il numero di linea
  // e il colore della stessa linea, se Transitous la conosce in zona.
  const colors = new Map();
  for (const tr of trips.values()) if (tr.routeColor && tr.label) colors.set(normLine(tr.label), tr.routeColor);
  for (const g of live) {
    if (used.has(g)) continue;
    const line = gpsLine(g);
    out.push({ id: `gps:${g.src}:${g.vehicleId || g.tripId}`, pos: [g.lat, g.lon], label: line || '', mode: g.src === 'actv-nav' ? 'FERRY' : 'BUS', routeColor: colors.get(normLine(line)) || null, source: 'gps', gps: g, tripId: null });
  }
  return out;
}

/** Numero del treno dall'etichetta di Transitous ("RV 2215" -> "2215"). */
export function trainNumber(label) {
  const m = String(label || '').match(/(?:^|\D)(\d{3,5})\s*$/);
  return m ? m[1] : null;
}

/** Sposta la stima di un treno in base al ritardo reale (minuti) rispetto a quello che Transitous conosce. */
function shiftForDelay(tr, est, t, delayMin) {
  const s = est.seg && est.seg.seg;
  const known = s && s.scheduledDeparture ? new Date(s.departure) - new Date(s.scheduledDeparture) : 0;
  const shift = delayMin * 60000 - known;
  return estimate(tr, t - shift) || est;
}

// ------------------------------------------------------------------ arrivi calcolati dal GPS

/**
 * Dove si trova un mezzo lungo la sua corsa e con quanto ritardo, partendo dalla posizione GPS.
 * leg: tratta di Transitous (/trip) con fermate e tracciato; g: veicolo GPS.
 * Restituisce null se il GPS è lontano dal percorso (dato inaffidabile).
 */
export function gpsProgress(leg, g) {
  const pts = legPoints(leg);
  const cum = cumulative(pts);
  const total = (cum[cum.length - 1] || 1e-9) * 111320; // lunghezza in metri (at e dist sono in metri)
  const sn = snap(pts, cum, [g.lat, g.lon]);
  if (sn.meters > 300) return null;
  const stops = [leg.from, ...(leg.intermediateStops || []), leg.to];
  const dist = [];
  for (const st of stops) {
    let d = snap(pts, cum, [st.lat, st.lon]).frac * total;
    if (dist.length && d < dist[dist.length - 1]) d = dist[dist.length - 1]; // percorso monotono
    dist.push(d);
  }
  const at = sn.frac * total;
  const sched = (st, kind) => new Date(kind === 'arr' ? (st.scheduledArrival || st.scheduledDeparture) : (st.scheduledDeparture || st.scheduledArrival)).getTime();
  let tSched;
  if (at <= dist[0]) tSched = sched(stops[0], 'dep');
  else if (at >= dist[dist.length - 1]) tSched = sched(stops[stops.length - 1], 'arr');
  else {
    let i = 0;
    while (i < dist.length - 2 && dist[i + 1] < at) i++;
    const span = dist[i + 1] - dist[i] || 1;
    const f = (at - dist[i]) / span;
    const a = sched(stops[i], 'dep');
    const b = sched(stops[i + 1], 'arr');
    tSched = a + (b - a) * f;
  }
  let delayMs = g.ts * 1000 - tSched;
  // Al capolinea un mezzo non parte in anticipo; in viaggio l'anticipo resta piccolo.
  if (at <= dist[0] + 30) delayMs = Math.max(0, delayMs);
  delayMs = Math.max(-3 * 60000, delayMs);
  return { delayMs, at, dist, stops, meters: sn.meters, ts: g.ts * 1000 };
}

/** Arrivo previsto alla fermata di indice idx (ms), oppure { passed: true }. */
export function gpsEtaAt(prog, idx, nowMs = now()) {
  if (!prog || idx < 0 || idx >= prog.stops.length) return null;
  if (prog.at > prog.dist[idx] + 60) return { passed: true };
  const st = prog.stops[idx];
  const sched = new Date(idx === prog.stops.length - 1 ? (st.scheduledArrival || st.scheduledDeparture) : (st.scheduledDeparture || st.scheduledArrival)).getTime();
  return { eta: Math.max(nowMs, sched + prog.delayMs), delayMin: Math.round(prog.delayMs / 60000), passed: false };
}

/** Indice della fermata nella tratta (per id o, in mancanza, per nome). */
export function stopIndex(leg, stopId, name) {
  const stops = [leg.from, ...(leg.intermediateStops || []), leg.to];
  let i = stops.findIndex((s) => stopId && (s.stopId === stopId || s.parentId === stopId));
  if (i < 0 && name) i = stops.findIndex((s) => s.name === name);
  return i;
}

/** Veicolo GPS della corsa indicata, se c'è. */
export function gpsForTrip(gps, tripId, t = now()) {
  const live = gps.filter((g) => g.tripId && t - g.ts * 1000 < GPS_MAX_AGE);
  return matchGps(gpsIndex(live), tripId);
}

/** Linea dal route_id GTFS: "4L_UM" -> "4L", "T1_UM" -> "T1", "4.1_UN" -> "4.1", "53E_ES" -> "53E". */
export function gpsLine(g) {
  if (!g.routeId) return '';
  return g.routeId.replace(/_[A-Z]{1,3}$/, '');
}

const normLine = (x) => String(x || '').trim().toUpperCase().replace(/\s+/g, '');

function meters(a, b) {
  const kx = Math.cos((a[0] * Math.PI) / 180);
  return Math.hypot((b[1] - a[1]) * kx, b[0] - a[0]) * 111320;
}

// ------------------------------------------------------------------ livello Leaflet con animazione fluida

function heading(v) {
  const b = v.gps && typeof v.gps.bearing === 'number' ? v.gps.bearing : null;
  return b === null || b === 0 ? null : Math.round(b / 15) * 15; // 0 = spesso "sconosciuto" nei feed
}

const MODE_BG = { bus: '#f97316', tram: '#e11d48', ferry: '#0891b2', train: '#16a34a', metro: '#9333ea', cable: '#78716c', plane: '#475569' };

function icon(v) {
  const kind = kindOf(v.mode);
  const bg = MODE_BG[kind] || '#f97316';
  const fg = '#ffffff';
  const h = heading(v);
  const dir = h === null ? '' : `<i class="vdir" style="color:${bg};transform:translate(-50%,-50%) rotate(${h}deg) translateY(-22px)"></i>`;
  const label = String(v.label || '').replace(/^(RV|REG|R|IC|ICN|FR|FA|FB|EC|EN|RJ)\s+(\d+)$/i, '$1 $2');
  return L.divIcon({
    className: `veh ${v.source} k-${kind}`,
    html: `<div class="vehm">${dir}<div class="vc" style="background:${bg};color:${fg}">${pictogram(kind, 16)}</div>${label ? `<div class="vl">${esc(label)}</div>` : ''}${v.source === 'gps' ? '<i class="vgps" title="GPS"></i>' : ''}</div>`,
    iconSize: null,
    iconAnchor: [0, 0],
  });
}

export class VehicleLayer {
  constructor(map, { pane, tooltip, onClick } = {}) {
    this.layer = L.layerGroup().addTo(map);
    this.pane = pane;
    this.tooltip = tooltip;
    this.onClick = onClick;
    this.markers = new Map(); // id -> { m, from, to, t0, key }
    this.raf = null;
    this.alive = true;
  }

  /** Imposta le nuove posizioni: i marker si spostano in modo graduale (700 ms). */
  update(list) {
    const seen = new Set();
    const t = performance.now();
    for (const v of list) {
      seen.add(v.id);
      const key = `${v.source}|${v.label}|${v.routeColor}|${heading(v)}`;
      let e = this.markers.get(v.id);
      if (!e) {
        const m = L.marker(v.pos, { icon: icon(v), keyboard: false, pane: this.pane }).addTo(this.layer);
        if (this.tooltip) m.bindTooltip(() => this.tooltip(e.v));
        if (this.onClick) m.on('click', () => this.onClick(e.v));
        e = { m, from: v.pos, to: v.pos, t0: t, key, v };
        this.markers.set(v.id, e);
      } else {
        const cur = e.m.getLatLng();
        e.from = [cur.lat, cur.lng];
        e.to = v.pos;
        e.t0 = t;
        e.v = v;
        if (e.key !== key) { e.m.setIcon(icon(v)); e.key = key; }
      }
    }
    for (const [id, e] of this.markers) if (!seen.has(id)) { e.m.remove(); this.markers.delete(id); }
    this.animate();
  }

  animate() {
    if (this.raf || !this.alive) return;
    const step = () => {
      this.raf = null;
      if (!this.alive) return;
      const t = performance.now();
      let moving = false;
      for (const e of this.markers.values()) {
        const k = Math.min(1, (t - e.t0) / 700);
        if (k < 1) moving = true;
        const s = k * k * (3 - 2 * k);
        e.m.setLatLng([e.from[0] + (e.to[0] - e.from[0]) * s, e.from[1] + (e.to[1] - e.from[1]) * s]);
      }
      if (moving) this.raf = requestAnimationFrame(step);
    };
    this.raf = requestAnimationFrame(step);
  }

  stats() {
    const c = { gps: 0, treno: 0, rt: 0, sched: 0 };
    for (const e of this.markers.values()) c[e.v.source]++;
    return c;
  }

  destroy() {
    this.alive = false;
    if (this.raf) cancelAnimationFrame(this.raf);
    this.layer.remove();
    this.markers.clear();
  }
}
