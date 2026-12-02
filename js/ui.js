import { esc, fmtTime, delayMin, fmtDate } from './util.js';
import { t, locale } from './i18n.js';

const MODE_LABEL = {
  BUS: 'Bus', TROLLEYBUS: 'Filobus', COACH: 'Pullman', TRAM: 'Tram', SUBWAY: 'Metro', METRO: 'Metro',
  FERRY: 'Battello', RAIL: 'Treno', REGIONAL_RAIL: 'Treno reg.', REGIONAL_FAST_RAIL: 'Treno reg.',
  SUBURBAN: 'Treno sub.', HIGHSPEED_RAIL: 'Alta vel.', LONG_DISTANCE: 'Treno IC', NIGHT_RAIL: 'Treno notte',
  FUNICULAR: 'Funicolare', AERIAL_LIFT: 'Funivia', AREAL_LIFT: 'Funivia', CABLE_CAR: 'Funivia',
  AIRPLANE: 'Aereo', WALK: 'A piedi', BIKE: 'Bici', RENTAL: 'Noleggio', CAR: 'Auto', FLEX: 'A chiamata',
  ODM: 'A chiamata', TRANSIT: 'Mezzo', OTHER: 'Mezzo',
};

const MODE_COLOR = {
  BUS: '#f97316', TROLLEYBUS: '#f97316', COACH: '#475569', TRAM: '#e11d48', SUBWAY: '#9333ea', METRO: '#9333ea', FERRY: '#0891b2',
  RAIL: '#16a34a', REGIONAL_RAIL: '#16a34a', REGIONAL_FAST_RAIL: '#16a34a', SUBURBAN: '#16a34a',
  HIGHSPEED_RAIL: '#be123c', LONG_DISTANCE: '#334155', NIGHT_RAIL: '#1e3a8a', WALK: '#64748b',
};

export function modeLabel(mode) {
  return t(MODE_LABEL[mode] || 'Mezzo');
}

export function isTransit(mode) {
  return !['WALK', 'BIKE', 'CAR', 'RENTAL', 'CAR_PARKING', 'CAR_DROPOFF'].includes(mode);
}

function hex(c) {
  if (!c) return null;
  const v = c.replace('#', '');
  return /^[0-9a-fA-F]{6}$/.test(v) ? `#${v}` : null;
}

export function lineColors(x) {
  const bg = hex(x.routeColor) || MODE_COLOR[x.mode] || '#424242';
  let fg = hex(x.routeTextColor);
  if (!fg || fg.toLowerCase() === bg.toLowerCase()) {
    const n = parseInt(bg.slice(1), 16);
    const lum = (0.299 * (n >> 16) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255;
    fg = lum > 0.6 ? '#000000' : '#ffffff';
  }
  return { bg, fg };
}

export function lineName(x) {
  return x.routeShortName || x.displayName || x.tripShortName || modeLabel(x.mode);
}

export function lineBadge(x) {
  const { bg, fg } = lineColors(x);
  return `<span class="badge" style="background:${bg};color:${fg}" title="${esc(modeLabel(x.mode))}">${esc(lineName(x))}</span>`;
}

/** Orario con eventuale ritardo. kind = 'departure' | 'arrival'. */
export function timeCell(place, kind, { realTime, cancelled } = {}) {
  const actual = place[kind] || place[kind === 'departure' ? 'arrival' : 'departure'];
  const sched = place[`scheduled${kind[0].toUpperCase()}${kind.slice(1)}`]
    || place[kind === 'departure' ? 'scheduledArrival' : 'scheduledDeparture'];
  const tz = place.tz;
  if (cancelled || place.cancelled) {
    return `<span class="time cancelled">${esc(fmtTime(sched || actual, tz))}</span><span class="tag bad">${esc(t('Soppressa'))}</span>`;
  }
  const d = delayMin(actual, sched);
  let tag = '';
  if (realTime) {
    if (d === null || d === 0) tag = `<span class="tag ok">${esc(t('in orario'))}</span>`;
    else if (d > 0) tag = `<span class="tag ${d >= 5 ? 'bad' : 'warn'}">+${d}′</span>`;
    else tag = `<span class="tag ok">${d}′</span>`;
  }
  const old = realTime && d ? `<s class="sched">${esc(fmtTime(sched, tz))}</s>` : '';
  return `<span class="time${realTime ? ' rt' : ''}">${esc(fmtTime(actual || sched, tz))}</span>${old}${tag}`;
}

export function trackOf(place) {
  const tr = place.track || place.scheduledTrack;
  if (!tr) return '';
  const changed = place.track && place.scheduledTrack && place.track !== place.scheduledTrack;
  return `<span class="track${changed ? ' changed' : ''}">${esc(t('Bin.'))} ${esc(tr)}</span>`;
}

export function errorBox(e) {
  return `<div class="msg error">${esc(e.message || String(e))}</div>`;
}

export function loading(text) {
  return `<div class="msg loading"><span class="spinner"></span>${esc(text || t('Caricamento…'))}</div>`;
}

// ------------------------------------------------------------ avvisi di servizio

function alertKey(a) {
  return `${a.headerText}|${a.descriptionText}`.slice(0, 300);
}

/** Raccoglie avvisi unici da una lista di oggetti che hanno .alerts o .place.alerts. */
export function collectAlerts(items) {
  const map = new Map();
  for (const it of items) {
    const lists = [it.alerts, it.place && it.place.alerts, it.from && it.from.alerts, it.to && it.to.alerts];
    for (const list of lists) {
      for (const a of list || []) {
        if (!a || !(a.headerText || a.descriptionText)) continue;
        const k = alertKey(a);
        if (!map.has(k)) map.set(k, { alert: a, lines: new Set() });
        if (it.routeShortName || it.displayName) map.get(k).lines.add(it.routeShortName || it.displayName);
      }
    }
  }
  return [...map.values()];
}

const EFFECT = {
  NO_SERVICE: 'Servizio sospeso', REDUCED_SERVICE: 'Servizio ridotto', SIGNIFICANT_DELAYS: 'Ritardi',
  DETOUR: 'Deviazione', ADDITIONAL_SERVICE: 'Servizio aggiuntivo', MODIFIED_SERVICE: 'Servizio modificato',
  STOP_MOVED: 'Fermata spostata', ACCESSIBILITY_ISSUE: 'Accessibilità',
};

export function alertsBox(alerts) {
  if (!alerts.length) return '';
  const period = (a) => {
    const p = (a.impactPeriod || [])[0];
    if (!p || (!p.start && !p.end)) return '';
    const f = (x) => (x ? `${fmtDate(x)} ${fmtTime(x)}` : '…');
    return `<small class="muted">${esc(f(p.start))} → ${esc(f(p.end))}</small>`;
  };
  return `<details class="alerts"${alerts.length <= 2 ? ' open' : ''}>
    <summary>⚠ ${esc(alerts.length === 1 ? t('1 avviso di servizio') : t('{n} avvisi di servizio', { n: alerts.length }))}</summary>
    ${alerts.map(({ alert: a, lines }) => `<div class="alert">
      <div><b>${esc(a.headerText || t(EFFECT[a.effect] || 'Avviso'))}</b>
        ${a.effect && EFFECT[a.effect] && a.headerText ? `<span class="tag warn">${esc(t(EFFECT[a.effect]))}</span>` : ''}
        ${lines.size ? `<small class="muted">${esc(t('Linee'))}: ${esc([...lines].slice(0, 8).join(', '))}</small>` : ''}</div>
      ${a.descriptionText && a.descriptionText !== a.headerText ? `<p>${esc(a.descriptionText).replace(/\n/g, '<br>')}</p>` : ''}
      ${period(a)}
      ${a.url ? `<a class="small-link" href="${esc(a.url)}" target="_blank" rel="noopener">${esc(t('Maggiori informazioni'))} ›</a>` : ''}
    </div>`).join('')}
  </details>`;
}

export function offlineNote(at) {
  return `<div class="msg warnbox">${esc(t('Sei offline o il server non risponde: mostro i dati salvati alle {ora}.', {
    ora: new Date(at).toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' }),
  }))}</div>`;
}
