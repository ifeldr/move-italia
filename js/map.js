// Pagina "Mappa": fermate, linee e mezzi in movimento.
import * as api from './api.js';
import { esc, h, fmtTime, decodePolyline, store, debounce, getPosition } from './util.js';
import { lineColors, lineBadge, modeLabel, timeCell } from './ui.js';
import { t, tn } from './i18n.js';
import { stopIcon, pictogram } from './icons.js';
import { VEHICLE_PROXY } from './config.js';
import {
  buildTrips, fuse, fetchGps, gpsEnabled, VehicleLayer, syncClock, now as clock, fetchTrains, trainNumber, onViaggiaTreno,
} from './vehicles.js';

const ITALIA = { center: [42.5, 12.5], zoom: 6 };
const ZOOM_STOPS = 15; // fermate visibili da questo zoom
const ZOOM_LINES = 12; // linee
const ZOOM_TRIPS = 10; // mezzi (a zoom bassi Transitous restituisce soprattutto i treni)
const ZOOM_GPS = 12; // posizioni GPS (zone più piccole: meno dati e meno richieste al proxy)
const TRIPS_REFRESH_MS = 30000; // orari aggiornati da Transitous
const GPS_REFRESH_MS = 15000; // posizioni GPS dal proxy
const TICK_MS = 1000; // ricalcolo delle posizioni

function boxOf(map) {
  const b = map.getBounds();
  return { min: `${b.getSouth()},${b.getWest()}`, max: `${b.getNorth()},${b.getEast()}` };
}

function hex(c) {
  if (!c) return null;
  const v = String(c).replace('#', '');
  return /^[0-9a-fA-F]{6}$/.test(v) ? `#${v}` : null;
}

export function viewMap({ main, signal, addTimer, makeMap }) {
  document.title = `${t('Mappa')} – Move Italia`;
  const prefs = store.get('mappa-opzioni', { stops: true, lines: true, vehicles: true, onlyRt: false });
  main.innerHTML = `
    <section class="map-page">
      <div class="map full" id="bigmap"></div>
      <details class="map-panel card" ${window.innerWidth > 700 ? 'open' : ''}>
        <summary>${esc(t('Livelli'))} <span class="map-status muted" id="status"></span></summary>
        <label><input type="checkbox" id="optStops" ${prefs.stops ? 'checked' : ''}> ${esc(t('Fermate'))}</label>
        <label><input type="checkbox" id="optLines" ${prefs.lines ? 'checked' : ''}> ${esc(t('Linee'))}</label>
        <label><input type="checkbox" id="optVeh" ${prefs.vehicles ? 'checked' : ''}> ${esc(t('Mezzi'))}</label>
        <label><input type="checkbox" id="optRt" ${prefs.onlyRt ? 'checked' : ''}> ${esc(t('Solo tempo reale'))}</label>
        <button class="btn small secondary" id="locate" type="button">◎ ${esc(t('Vicino a me'))}</button>
      </details>
      <div class="map-legend muted">${gpsEnabled() ? `<span class="veh-demo gps">${pictogram('bus', 11)} 12</span> GPS · ` : ''}<span class="veh-demo rt">${pictogram('train', 11)} RV</span> ${esc(t('tempo reale'))} · <span class="veh-demo sched">${pictogram('bus', 11)} 12</span> ${esc(t('posizione stimata dall\'orario'))}</div>
    </section>`;

  const statusEl = main.querySelector('#status');
  const map = makeMap(main.querySelector('#bigmap'));
  if (!map) {
    main.querySelector('#bigmap').outerHTML = `<div class="msg error">${esc(t('Impossibile caricare la libreria della mappa.'))}</div>`;
    return;
  }
  const saved = store.get('mappa-vista', null);
  map.setView(saved ? saved.center : ITALIA.center, saved ? saved.zoom : ITALIA.zoom);

  const lineLayer = L.layerGroup().addTo(map);
  const stopLayer = L.layerGroup().addTo(map);
  map.createPane('vehicles').style.zIndex = 650;
  const vehLayer = new VehicleLayer(map, {
    pane: 'vehicles',
    tooltip: (v) => vehicleTooltip(v),
    onClick: (v) => { if (v.tripId) location.hash = `#/corsa/${encodeURIComponent(v.tripId)}`; },
  });
  signal.addEventListener('abort', () => vehLayer.destroy(), { once: true });

  const opts = () => ({
    stops: main.querySelector('#optStops').checked,
    lines: main.querySelector('#optLines').checked,
    vehicles: main.querySelector('#optVeh').checked,
    onlyRt: main.querySelector('#optRt').checked,
  });

  const status = {};
  const setStatus = (key, text) => {
    status[key] = text;
    statusEl.textContent = Object.values(status).filter(Boolean).join(' · ');
  };

  let reqCtrl = { stops: null, lines: null, trips: null };
  const freshSignal = (key) => {
    reqCtrl[key] && reqCtrl[key].abort();
    const c = new AbortController();
    signal.addEventListener('abort', () => c.abort(), { once: true });
    reqCtrl[key] = c;
    return c.signal;
  };
  const isAbort = (e) => e && e.name === 'AbortError';

  // ---------------------------------------------------------- fermate
  async function loadStops() {
    stopLayer.clearLayers();
    if (!opts().stops) { setStatus('stops', ''); return; }
    if (map.getZoom() < ZOOM_STOPS) { setStatus('stops', t('Avvicinati per vedere le fermate')); return; }
    const { min, max } = boxOf(map);
    try {
      const stops = await api.stopsInBox(min, max, { signal: freshSignal('stops') });
      stopLayer.clearLayers();
      const seen = new Set();
      for (const s of stops) {
        const id = s.parentId || s.stopId;
        const key = `${s.name}|${s.lat.toFixed(4)}|${s.lon.toFixed(4)}`;
        if (!id || seen.has(key)) continue;
        seen.add(key);
        const m = L.marker([s.lat, s.lon], { icon: stopIcon(s), keyboard: false }).addTo(stopLayer);
        m.bindTooltip(s.name);
        m.bindPopup(() => stopPopup(id, s.name), { maxWidth: 280 });
      }
      setStatus('stops', '');
    } catch (e) {
      if (!isAbort(e)) setStatus('stops', t('Fermate non disponibili'));
    }
  }

  function stopPopup(id, name) {
    const el = h(`<div class="popup">
      <b>${esc(name)}</b>
      <div class="popup-deps">${esc(t('Caricamento partenze…'))}</div>
      <a href="#/fermata/${encodeURIComponent(id)}?n=${encodeURIComponent(name)}">${esc(t('Tutte le partenze'))} ›</a>
    </div>`);
    api.stoptimes(id, { n: 5, signal }).then((res) => {
      const items = res.stopTimes || [];
      el.querySelector('.popup-deps').innerHTML = items.length ? items.map((st) => `
        <a class="popup-dep" href="#/corsa/${encodeURIComponent(st.tripId)}?da=${encodeURIComponent(st.place.stopId || id)}">
          ${timeCell(st.place, 'departure', { realTime: st.realTime, cancelled: st.cancelled || st.tripCancelled })}
          ${lineBadge(st)} <span>${esc(st.headsign || '')}</span></a>`).join('')
        : `<span class="muted">${esc(t('Nessuna partenza a breve.'))}</span>`;
    }).catch((e) => {
      if (!isAbort(e)) el.querySelector('.popup-deps').textContent = e.message;
    });
    return el;
  }

  // ---------------------------------------------------------- linee
  let linesAvailable = true;
  async function loadLines() {
    lineLayer.clearLayers();
    if (!opts().lines || !linesAvailable) { setStatus('lines', ''); return; }
    if (map.getZoom() < ZOOM_LINES) { setStatus('lines', ''); return; }
    const { min, max } = boxOf(map);
    try {
      const res = await api.routesInBox(min, max, map.getZoom(), { signal: freshSignal('lines') });
      lineLayer.clearLayers();
      const routes = res.routes || [];
      for (const pl of res.polylines || []) {
        const pts = decodePolyline(pl.polyline.points, pl.polyline.precision || 6);
        if (pts.length < 2) continue;
        const color = hex(pl.colors && pl.colors[0]) || '#6d7b8a';
        const names = [...new Set((pl.routeIndexes || []).flatMap((i) => (routes[i] ? routes[i].transitRoutes : []))
          .map((r) => r.shortName || r.longName).filter(Boolean))];
        const modes = [...new Set((pl.routeIndexes || []).map((i) => routes[i] && routes[i].mode).filter(Boolean))];
        const line = L.polyline(pts, { color, weight: 4, opacity: 0.75 }).addTo(lineLayer);
        if (names.length) {
          line.bindTooltip(`${esc(modes.map(modeLabel).join(', '))}: ${esc(names.slice(0, 12).join(', '))}${names.length > 12 ? '…' : ''}`, { sticky: true });
        }
      }
      setStatus('lines', res.zoomFiltered ? t('Avvicinati per vedere tutte le linee') : '');
    } catch (e) {
      if (isAbort(e)) return;
      if (e.status === 404) {
        linesAvailable = false;
        setStatus('lines', t('Tracciati delle linee non disponibili sul server'));
      } else setStatus('lines', t('Linee non disponibili'));
    }
  }

  // ---------------------------------------------------------- mezzi
  let trips = new Map();
  let trains = new Map();
  let gps = [];

  const tripsVisible = () => opts().vehicles && map.getZoom() >= ZOOM_TRIPS;

  async function loadTrips() {
    if (!opts().vehicles) { clearVehicles(); setStatus('trips', ''); return; }
    if (map.getZoom() < ZOOM_TRIPS) { clearVehicles(); setStatus('trips', t('Avvicinati per vedere i mezzi')); return; }
    const { min, max } = boxOf(map);
    const tNow = clock();
    try {
      // Finestra ampia all'indietro: serve a sapere dove il mezzo è fermo in sosta.
      const res = await api.tripsInBox(
        min, max, map.getZoom(),
        new Date(tNow - 10 * 60000).toISOString(), new Date(tNow + 3 * 60000).toISOString(),
        { signal: freshSignal('trips') },
      );
      trips = buildTrips(res);
      loadTrains();
      drawVehicles();
    } catch (e) {
      if (!isAbort(e)) setStatus('trips', t('Mezzi non disponibili'));
    }
  }

  async function loadGps() {
    const b = map.getBounds();
    const bounds = [b.getSouth(), b.getWest(), b.getNorth(), b.getEast()].map((x) => x.toFixed(4));
    if (!tripsVisible() || map.getZoom() < ZOOM_GPS || !gpsEnabled(bounds)) { gps = []; return; }
    try {
      gps = await fetchGps(bounds, signal);
      drawVehicles();
    } catch { /* ignora */ }
  }

  function clearVehicles() {
    trips = new Map();
    gps = [];
    vehLayer.update([]);
  }

  const RAIL_MODES = new Set(['RAIL', 'HIGHSPEED_RAIL', 'LONG_DISTANCE', 'NIGHT_RAIL', 'REGIONAL_FAST_RAIL', 'REGIONAL_RAIL', 'SUBURBAN']);
  let trainsAt = 0;
  async function loadTrains() {
    if (!VEHICLE_PROXY || !tripsVisible() || Date.now() - trainsAt < 55000) return;
    trainsAt = Date.now();
    const nums = [...trips.values()].filter((tr) => RAIL_MODES.has(tr.mode) && onViaggiaTreno(tr.label)).map((tr) => trainNumber(tr.label)).filter(Boolean);
    if (!nums.length) return;
    try { trains = await fetchTrains(nums.slice(0, 10), signal); drawVehicles(); } catch { /* ignora */ }
  }

  function vehicleTooltip(v) {
    if (v.train) {
      const tv = v.train;
      const ult = tv.ultimo ? `<br>${esc(t('ultimo rilevamento: {s} alle {ora}', { s: tv.ultimo.stazione, ora: tv.ultimo.ora ? fmtTime(new Date(tv.ultimo.ora).toISOString()) : '?' }))}` : '';
      return `<b>${esc(v.label)}</b> → ${esc(tv.destinazione || '')}<br>${esc(tv.ritardo > 0 ? t('ritardo {n} min', { n: tv.ritardo }) : t('in orario'))}${ult}<br><small>ViaggiaTreno</small>`;
    }
    const src = v.source === 'gps' ? t('posizione GPS') : v.source === 'rt' ? t('tempo reale') : t('stimato');
    const e = v.est;
    let where = '';
    if (e && e.seg) where = e.moving ? `${esc(e.seg.seg.from.name)} → ${esc(e.seg.seg.to.name)}` : `${esc(t('in fermata'))}: ${esc(e.stopName || '')}`;
    const age = v.gps ? Math.max(0, Math.round((clock() - v.gps.ts * 1000) / 1000)) : null;
    return `<b>${esc(v.label || modeLabel(v.mode))}</b> · ${esc(modeLabel(v.mode))}${where ? `<br>${where}` : ''}`
      + `${e && e.seg ? `<br>${esc(t('arrivo'))} ${esc(fmtTime(e.seg.seg.arrival))}` : ''}`
      + `<br>${esc(src)}${age !== null ? ` (${esc(t('{s} s fa', { s: age }))})` : ''}`;
  }

  function drawVehicles() {
    if (!tripsVisible()) return;
    const onlyRt = opts().onlyRt;
    const list = fuse(trips, gps, clock(), trains).filter((v) => !onlyRt || v.source !== 'sched');
    vehLayer.update(list);
    const c = { gps: 0, treno: 0, rt: 0, sched: 0 };
    list.forEach((v) => { c[v.source]++; });
    const n = list.length;
    setStatus('trips', n
      ? `${tn(n, '1 mezzo', '{n} mezzi')}: ${[c.gps ? `${c.gps} GPS` : '', c.treno ? `${c.treno} RFI` : '', c.rt ? `${c.rt} ${t('tempo reale')}` : '', c.sched ? `${c.sched} ${t('stimati')}` : ''].filter(Boolean).join(', ')}`
      : t('Nessun mezzo in movimento qui'));
  }

  // ---------------------------------------------------------- eventi
  const reload = debounce(() => {
    if (signal.aborted) return;
    store.set('mappa-vista', { center: [map.getCenter().lat, map.getCenter().lng], zoom: map.getZoom() });
    loadStops();
    loadLines();
    loadTrips();
    loadGps();
  }, 400);
  map.on('moveend', reload);

  main.querySelector('.map-panel').addEventListener('change', () => {
    store.set('mappa-opzioni', opts());
    reload();
  });

  main.querySelector('#locate').addEventListener('click', async () => {
    try {
      const p = await getPosition();
      map.setView([p.lat, p.lon], 16);
    } catch (e) { alert(e.message); }
  });

  const visible = () => document.visibilityState === 'visible';
  addTimer(setInterval(() => { if (visible()) drawVehicles(); }, TICK_MS));
  addTimer(setInterval(() => { if (visible()) loadTrips(); }, TRIPS_REFRESH_MS));
  addTimer(setInterval(() => { if (visible()) loadGps(); }, GPS_REFRESH_MS));
  syncClock().then(() => drawVehicles());

  // Leaflet calcola le dimensioni dopo il layout
  setTimeout(() => { if (signal.aborted) return; map.invalidateSize(); reload(); }, 50);
}
