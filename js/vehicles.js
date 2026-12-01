// Posizione dei mezzi: stima dall'orario (Transitous) + posizioni GPS (proxy facoltativo), con animazione fluida.
//
// Fonti, in ordine di affidabilità:
//  1. GPS dell'azienda (GTFS-RT VehiclePositions) tramite il proxy configurato in config.js;
//  2. tempo reale di Transitous (orari aggiornati con il ritardo): posizione calcolata lungo il percorso;
//  3. solo orario programmato: posizione stimata.
import { decodePolyline, esc } from './util.js';
import { VEHICLE_PROXY } from './config.js';
import { lineColors } from './ui.js';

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

function cumulative(pts) {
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
function snap(pts, cum, p) {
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

// ------------------------------------------------------------------ GPS dal proxy

export const gpsEnabled = () => !!VEHICLE_PROXY;
export const gpsStatus = { last: null, count: 0, error: null, sources: [] };

/** Posizioni GPS nel rettangolo (array di veicoli) o [] se il proxy non è configurato. */
export async function fetchGps(bounds, signal) {
  if (!VEHICLE_PROXY) return [];
  const url = `${VEHICLE_PROXY.replace(/\/$/, '')}/vehicles?bbox=${bounds.join(',')}`;
  try {
    const res = await fetch(url, { signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    gpsStatus.last = Date.now();
    gpsStatus.count = data.vehicles.length;
    gpsStatus.sources = data.sources || [];
    gpsStatus.error = null;
    return data.vehicles;
  } catch (e) {
    if (e.name === 'AbortError') throw e;
    gpsStatus.error = e.message;
    return [];
  }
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
export function fuse(trips, gps, t) {
  const index = gpsIndex(gps);
  const used = new Set();
  const out = [];
  for (const tr of trips.values()) {
    const est = estimate(tr, t);
    const g = matchGps(index, tr.tripId);
    const fresh = g && t - g.ts * 1000 < GPS_MAX_AGE;
    if (fresh) {
      used.add(g);
      // Aggancia il GPS al percorso se è vicino (elimina lo "sbandamento" del segnale).
      let pos = [g.lat, g.lon];
      const s = est ? est.seg : tr.segs[0];
      if (s) {
        const sn = snap(s.pts, s.cum, pos);
        if (sn.meters < 120) pos = sn.pt;
      }
      out.push({ id: tr.id, pos, label: tr.label, mode: tr.mode, routeColor: tr.routeColor, source: 'gps', tripId: tr.tripId, gps: g, est });
    } else if (est) {
      out.push({ id: tr.id, pos: est.pos, label: tr.label, mode: tr.mode, routeColor: tr.routeColor, source: tr.realTime ? 'rt' : 'sched', tripId: tr.tripId, est });
    }
  }
  // Veicoli GPS che Transitous non conosce (o fuori dalla finestra): mostrati comunque.
  for (const g of gps) {
    if (used.has(g) || t - g.ts * 1000 > GPS_MAX_AGE) continue;
    out.push({ id: `gps:${g.src}:${g.vehicleId || g.tripId}`, pos: [g.lat, g.lon], label: g.label || g.routeId || '', mode: 'BUS', routeColor: null, source: 'gps', gps: g, tripId: null });
  }
  return out;
}

// ------------------------------------------------------------------ livello Leaflet con animazione fluida

function icon(v) {
  const { bg, fg } = lineColors({ routeColor: v.routeColor, mode: v.mode });
  return L.divIcon({
    className: `veh ${v.source}`,
    html: `<span style="background:${bg};color:${fg};border-color:${v.source === 'sched' ? bg : fg}">${esc(v.label || '•')}</span>`,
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
      const key = `${v.source}|${v.label}`;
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
    const c = { gps: 0, rt: 0, sched: 0 };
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
