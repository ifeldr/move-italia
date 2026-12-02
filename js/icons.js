// Pittogrammi SVG per mezzi e fermate (disegnati a mano, nessuna libreria esterna).

const RAIL = new Set(['RAIL', 'HIGHSPEED_RAIL', 'LONG_DISTANCE', 'NIGHT_RAIL', 'REGIONAL_FAST_RAIL', 'REGIONAL_RAIL', 'SUBURBAN']);

/** Categoria grafica di un modo di trasporto. */
export function kindOf(mode) {
  if (RAIL.has(mode)) return 'train';
  if (mode === 'SUBWAY' || mode === 'METRO') return 'metro';
  if (mode === 'TRAM') return 'tram';
  if (mode === 'FERRY') return 'ferry';
  if (mode === 'FUNICULAR' || mode === 'AERIAL_LIFT' || mode === 'AREAL_LIFT' || mode === 'CABLE_CAR') return 'cable';
  if (mode === 'AIRPLANE') return 'plane';
  return 'bus';
}

const PATHS = {
  bus: '<path d="M5 2h14a3 3 0 0 1 3 3v12a2 2 0 0 1-2 2v1.5a1.5 1.5 0 0 1-3 0V19H7v1.5a1.5 1.5 0 0 1-3 0V19a2 2 0 0 1-2-2V5a3 3 0 0 1 3-3zm0 3v6h14V5H5zm1.5 8.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3zm11 0a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3z"/>',
  train: '<path d="M7 1h10a4 4 0 0 1 4 4v10a4 4 0 0 1-3 3.9l2.2 3.1h-2.5l-2-3h-7.4l-2 3H3.8L6 18.9A4 4 0 0 1 3 15V5a4 4 0 0 1 4-4zm-1 4v5h12V5H6zm1.5 8a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3zm9 0a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3z"/>',
  tram: '<path d="M8 1h8v2h-3v2h3a4 4 0 0 1 4 4v8a3 3 0 0 1-2.5 3l1.8 3h-2.4l-1.7-3H8.8l-1.7 3H4.7l1.8-3A3 3 0 0 1 4 17V9a4 4 0 0 1 4-4h3V3H8V1zm-1 7v5h10V8H7zm1 7.5a1.3 1.3 0 1 0 0 2.6 1.3 1.3 0 0 0 0-2.6zm8 0a1.3 1.3 0 1 0 0 2.6 1.3 1.3 0 0 0 0-2.6z"/>',
  metro: '<path d="M3 3h4.2L12 12.3 16.8 3H21v18h-3.6V9.5l-4.1 7.9h-2.6L6.6 9.5V21H3z"/>',
  ferry: '<path d="M9 2h6v3h3v5.3l3 1-2.4 6.2A4.5 4.5 0 0 1 12 18a4.5 4.5 0 0 1-6.6-.5L3 11.3l3-1V5h3V2zm-1 5v2.6l4-1.3 4 1.3V7H8zM2 20.3c1.7 0 2.6-.6 3.6-1.2 1 .6 2 1.2 3.4 1.2s2.4-.6 3.4-1.2c1 .6 2 1.2 3.4 1.2s2.4-.6 3.4-1.2c1 .6 1.9 1.2 3.6 1.2V22c-1.6 0-2.7-.5-3.6-1-1 .5-2 1-3.4 1s-2.4-.5-3.4-1c-1 .5-2 1-3.4 1s-2.4-.5-3.4-1c-.9.5-2 1-3.6 1z"/>',
  cable: '<path d="M1 2l22 4-.4 2L13 6.3V9h4a3 3 0 0 1 3 3v7a3 3 0 0 1-3 3H7a3 3 0 0 1-3-3v-7a3 3 0 0 1 3-3h4V5.9L.6 4zM7 12v4h10v-4z"/>',
  plane: '<path d="M21 16v-2l-8-5V3.5a1.5 1.5 0 0 0-3 0V9l-8 5v2l8-2.5V19l-2 1.5V22l3.5-1 3.5 1v-1.5L13 19v-5.5z"/>',
};

/** SVG del pittogramma (colore = currentColor). */
export function pictogram(kind, size = 14) {
  return `<svg class="pict" viewBox="0 0 24 24" width="${size}" height="${size}" fill="currentColor" aria-hidden="true">${PATHS[kind] || PATHS.bus}</svg>`;
}

const STOP_PRIORITY = ['train', 'metro', 'tram', 'ferry', 'cable', 'bus'];

/** Categoria di una fermata: dai modi serviti (MOTIS v6) o, in mancanza, dal nome. */
export function stopKind(stop) {
  const kinds = new Set((stop.modes || []).map(kindOf));
  for (const k of STOP_PRIORITY) if (kinds.has(k)) return k;
  const n = String(stop.name || '').toLowerCase();
  if (/\b(stazione|station|fs|ferrovia|bahnhof)\b/.test(n)) return 'train';
  if (/\b(metro|metropolitana)\b/.test(n)) return 'metro';
  if (/\b(pontile|imbarcadero|approdo|traghetto|molo|porto)\b/.test(n)) return 'ferry';
  return 'bus';
}

/** Icona Leaflet di una fermata. big = stazioni e nodi importanti. */
export function stopIcon(stop, withLabel = false) {
  const kind = stopKind(stop);
  const big = kind === 'train' || kind === 'metro' || (stop.importance || 0) > 0.5;
  const s = big ? 24 : 20;
  const esc = (x) => String(x || '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  return L.divIcon({
    className: 'stop-ico',
    html: `<span class="stop-pin k-${kind}${big ? ' big' : ''}">${pictogram(kind, big ? 15 : 12)}</span>${withLabel ? `<span class="stop-label">${esc(stop.name)}</span>` : ''}`,
    iconSize: [s, s],
    iconAnchor: [s / 2, s / 2],
    tooltipAnchor: [s / 2, 0],
    popupAnchor: [0, -s / 2],
  });
}

// Icone dell'interfaccia (tratto, 24x24).
const UI = {
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
  route: '<circle cx="6" cy="19" r="2.5"/><circle cx="18" cy="5" r="2.5"/><path d="M8.5 19H17a3.5 3.5 0 0 0 0-7H7a3.5 3.5 0 0 1 0-7h8.5"/>',
  pin: '<path d="M12 21s-7-6.2-7-11.5A7 7 0 0 1 19 9.5C19 14.8 12 21 12 21z"/><circle cx="12" cy="9.5" r="2.5"/>',
  flag: '<path d="M5 21V4M5 4h11l-2 4 2 4H5"/>',
  bell: '<path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.9 1.9 0 0 0 3.4 0"/>',
  heart: '<path d="M12 20s-7-4.4-9-9a5 5 0 0 1 9-3 5 5 0 0 1 9 3c-2 4.6-9 9-9 9z" fill="currentColor"/>',
  map: '<path d="M9 4 3 6v14l6-2 6 2 6-2V4l-6 2z"/><path d="M9 4v14M15 6v14"/>',
  chevron: '<path d="m9 6 6 6-6 6"/>',
  locate: '<circle cx="12" cy="12" r="3"/><circle cx="12" cy="12" r="8"/><path d="M12 2v2M12 20v2M2 12h2M20 12h2"/>',
  near: '<path d="M3 11 21 3l-8 18-2-8z"/>',
  layers: '<path d="m12 3 9 5-9 5-9-5z"/><path d="m3 13 9 5 9-5"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7.5v.5"/>',
  vehicles: '<rect x="5" y="3" width="14" height="14" rx="3"/><path d="M5 11h14M8 20l1.5-3M16 20l-1.5-3"/>',
  stops: '<rect x="7" y="3" width="10" height="11" rx="2"/><path d="M12 14v7"/>',
  lines: '<path d="M4 18c4 0 4-12 8-12s4 12 8 12"/>',
};

export function uiIcon(name, size = 20) {
  return `<svg class="ui-ico" viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${UI[name] || ''}</svg>`;
}
