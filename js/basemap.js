// Mappa di base: OpenFreeMap (tile vettoriali, schema OpenMapTiles, dati OpenStreetMap)
// disegnata con MapLibre GL dentro Leaflet. Gratuita, senza chiavi né limiti di visualizzazioni.
// Se il browser non supporta WebGL o MapLibre non si carica, si usano le tile raster di OpenStreetMap.
import { store } from './util.js';

export const STYLES = {
  positron: { name: 'Chiaro', url: 'https://tiles.openfreemap.org/styles/positron' },
  liberty: { name: 'Dettagliato', url: 'https://tiles.openfreemap.org/styles/liberty' },
  bright: { name: 'Colorato', url: 'https://tiles.openfreemap.org/styles/bright' },
  dark: { name: 'Scuro', url: 'https://tiles.openfreemap.org/styles/dark' },
  fiord: { name: 'Blu notte', url: 'https://tiles.openfreemap.org/styles/fiord' },
};

const KEY = 'stile-mappa';

const VECTOR_ATTRIBUTION = '<a href="https://openfreemap.org" target="_blank" rel="noopener">OpenFreeMap</a> '
  + '<a href="https://www.openmaptiles.org/" target="_blank" rel="noopener">© OpenMapTiles</a> '
  + 'Data from <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>';
const RASTER_ATTRIBUTION = '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>';

/** Stile scelto dall'utente: 'auto' segue il tema chiaro/scuro del dispositivo. */
export function getStyleChoice() {
  const v = store.get(KEY, 'auto');
  return v === 'auto' || STYLES[v] ? v : 'auto';
}

export function setStyleChoice(v) {
  store.set(KEY, v === 'auto' || STYLES[v] ? v : 'auto');
}

function styleId() {
  const v = getStyleChoice();
  if (v !== 'auto') return v;
  return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'positron';
}

let webgl;
function hasWebGL() {
  if (webgl !== undefined) return webgl;
  try {
    const c = document.createElement('canvas');
    webgl = !!(c.getContext('webgl2') || c.getContext('webgl'));
  } catch { webgl = false; }
  return webgl;
}

/** Quale motore sta disegnando la mappa (per la diagnostica). */
export const basemapInfo = { engine: null, style: null, error: null };

/** Aggiunge la mappa di base a una mappa Leaflet. */
export function addBaseLayer(map) {
  const id = styleId();
  if (window.maplibregl && L.maplibreGL && hasWebGL()) {
    try {
      const layer = L.maplibreGL({
        style: STYLES[id].url,
        attributionControl: { customAttribution: VECTOR_ATTRIBUTION },
        interactive: false,
      }).addTo(map);
      // Se lo stile non si carica (rete, server), passa alle tile raster.
      const gl = layer.getMaplibreMap && layer.getMaplibreMap();
      if (gl) {
        let loaded = false;
        gl.once('load', () => { loaded = true; });
        gl.on('error', (e) => {
          basemapInfo.error = (e && e.error && e.error.message) || 'errore';
          if (!loaded && map.hasLayer(layer)) {
            map.removeLayer(layer);
            addRaster(map);
          }
        });
      }
      // Ridimensiona il livello vettoriale quando la mappa Leaflet ha centro e dimensioni definitive.
      const fit = () => {
        try {
          if (layer._resizeContainer) layer._resizeContainer();
          if (gl) gl.resize();
          if (layer._update) layer._update();
        } catch { /* mappa già rimossa */ }
      };
      map.whenReady(() => setTimeout(fit, 60));
      map.on('resize', fit);
      basemapInfo.engine = 'OpenFreeMap (MapLibre)';
      basemapInfo.style = id;
      return layer;
    } catch (e) {
      basemapInfo.error = e.message;
    }
  }
  return addRaster(map);
}

function addRaster(map) {
  basemapInfo.engine = 'OpenStreetMap (raster)';
  basemapInfo.style = null;
  return L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: RASTER_ATTRIBUTION,
  }).addTo(map);
}
