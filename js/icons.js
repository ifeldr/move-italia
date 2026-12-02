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
export function stopIcon(stop) {
  const kind = stopKind(stop);
  const big = kind === 'train' || kind === 'metro' || (stop.importance || 0) > 0.5;
  const s = big ? 24 : 20;
  return L.divIcon({
    className: 'stop-ico',
    html: `<span class="stop-pin k-${kind}${big ? ' big' : ''}">${pictogram(kind, big ? 15 : 12)}</span>`,
    iconSize: [s, s],
    iconAnchor: [s / 2, s / 2],
    tooltipAnchor: [s / 2, 0],
    popupAnchor: [0, -s / 2],
  });
}
