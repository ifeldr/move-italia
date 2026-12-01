import { locale, t } from './i18n.js';

export const TZ = 'Europe/Rome';

export function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

export function h(html) {
  const t = document.createElement('template');
  t.innerHTML = html.trim();
  return t.content.firstElementChild;
}

export function fmtTime(iso, tz = TZ) {
  if (!iso) return '';
  return new Date(iso).toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit', timeZone: tz || TZ });
}

export function fmtDate(iso, tz = TZ) {
  return new Date(iso).toLocaleDateString(locale(), { weekday: 'short', day: 'numeric', month: 'short', timeZone: tz || TZ });
}

export function fmtDuration(seconds) {
  const m = Math.round(seconds / 60);
  if (m < 60) return `${m} min`;
  const hh = Math.floor(m / 60);
  const mm = m % 60;
  return mm ? `${hh} h ${mm} min` : `${hh} h`;
}

/** Ritardo in minuti (positivo = in ritardo), null se non calcolabile. */
export function delayMin(actual, scheduled) {
  if (!actual || !scheduled) return null;
  return Math.round((new Date(actual) - new Date(scheduled)) / 60000);
}

export function minutesUntil(iso) {
  return Math.round((new Date(iso) - Date.now()) / 60000);
}

export function sameDay(a, b, tz = TZ) {
  const f = (d) => new Date(d).toLocaleDateString('it-IT', { timeZone: tz });
  return f(a) === f(b);
}

/** Valore per <input type="datetime-local"> nell'ora italiana. */
export function localInputValue(date = new Date()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(date).map((p) => [p.type, p.value]));
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
}

/** Converte il valore di datetime-local (ora italiana) in ISO UTC. */
export function inputToIso(value) {
  if (!value) return undefined;
  const [d, t] = value.split('T');
  const [y, mo, da] = d.split('-').map(Number);
  const [hh, mi] = t.split(':').map(Number);
  // Stima con UTC poi correzione dell'offset di Roma in quella data.
  const guess = Date.UTC(y, mo - 1, da, hh, mi);
  const offset = tzOffsetMinutes(new Date(guess));
  return new Date(guess - offset * 60000).toISOString();
}

function tzOffsetMinutes(date) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(date).map((x) => [x.type, x.value]));
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  return Math.round((asUtc - date.getTime()) / 60000);
}

export function distanceM(a, b) {
  const R = 6371000;
  const rad = (x) => (x * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLon = rad(b.lon - a.lon);
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

export function fmtDistance(m) {
  const km = (m / 1000).toFixed(1);
  return m < 1000 ? `${Math.round(m / 10) * 10} m` : `${locale() === 'it-IT' ? km.replace('.', ',') : km} km`;
}

/** Decodifica una polyline Google con la precisione indicata. */
export function decodePolyline(str, precision) {
  const factor = 10 ** precision;
  const out = [];
  let lat = 0; let lon = 0; let i = 0;
  while (i < str.length) {
    for (const which of [0, 1]) {
      let shift = 0; let result = 0; let b;
      do {
        b = str.charCodeAt(i++) - 63;
        result |= (b & 0x1f) << shift;
        shift += 5;
      } while (b >= 0x20);
      const d = result & 1 ? ~(result >> 1) : result >> 1;
      if (which === 0) lat += d; else lon += d;
    }
    out.push([lat / factor, lon / factor]);
  }
  return out;
}

/** Decodifica la geometria di una tratta scegliendo la precisione giusta. */
export function legPoints(leg) {
  const g = leg.legGeometry;
  if (!g || !g.points) return [[leg.from.lat, leg.from.lon], [leg.to.lat, leg.to.lon]];
  const candidates = g.precision ? [g.precision] : [6, 7, 5];
  for (const p of candidates) {
    const pts = decodePolyline(g.points, p);
    if (pts.length && Math.abs(pts[0][0] - leg.from.lat) < 0.05 && Math.abs(pts[0][1] - leg.from.lon) < 0.05) return pts;
  }
  return decodePolyline(g.points, candidates[0]);
}

// --- archiviazione locale (preferiti, recenti) ---
export const store = {
  get(key, def) {
    try { const v = localStorage.getItem(key); return v ? JSON.parse(v) : def; } catch { return def; }
  },
  set(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* storage non disponibile */ }
  },
};

export function debounce(fn, ms) {
  let t;
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
}

export function getPosition() {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) { reject(new Error(t('Geolocalizzazione non supportata dal browser.'))); return; }
    navigator.geolocation.getCurrentPosition(
      (p) => resolve({ lat: p.coords.latitude, lon: p.coords.longitude }),
      () => reject(new Error(t('Posizione non disponibile: controlla i permessi del browser.'))),
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 60000 },
    );
  });
}

/** Condivide un link (menu di sistema, altrimenti copia negli appunti). */
export async function shareLink(title, url = location.href) {
  if (navigator.share) {
    try { await navigator.share({ title, url }); return 'shared'; } catch (e) { if (e.name === 'AbortError') return 'cancelled'; }
  }
  try {
    await navigator.clipboard.writeText(url);
    return 'copied';
  } catch {
    window.prompt(t('Copia il link:'), url);
    return 'prompt';
  }
}

export function whatsappUrl(text, url = location.href) {
  return `https://wa.me/?text=${encodeURIComponent(`${text} ${url}`)}`;
}

// --- copia locale delle ultime risposte, per mostrare qualcosa senza rete
const OFFLINE_MAX = 15;
export const offline = {
  save(key, data) {
    try {
      const idx = store.get('offline-idx', []).filter((k) => k !== key);
      idx.unshift(key);
      for (const old of idx.splice(OFFLINE_MAX)) localStorage.removeItem(`offline:${old}`);
      localStorage.setItem(`offline:${key}`, JSON.stringify({ at: Date.now(), data }));
      store.set('offline-idx', idx);
    } catch { /* spazio esaurito: pazienza */ }
  },
  load(key) {
    return store.get(`offline:${key}`, null);
  },
};
