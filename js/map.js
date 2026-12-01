// Pagina "Mappa": fermate, linee e mezzi in movimento.
import * as api from './api.js';
import { esc, h, fmtTime, decodePolyline, store, debounce, getPosition } from './util.js';
import { lineColors, lineBadge, modeLabel, timeCell } from './ui.js';
import { t, tn } from './i18n.js';

const ITALIA = { center: [42.5, 12.5], zoom: 6 };
const ZOOM_STOPS = 15; // fermate visibili da questo zoom
const ZOOM_LINES = 12; // linee
const ZOOM_TRIPS = 12; // mezzi
const TRIPS_REFRESH_MS = 45000;
const TRIPS_WINDOW_MS = 2 * 60000;
const ANIM_MS = 1000;

function boxOf(map) {
  const b = map.getBounds();
  return { min: `${b.getSouth()},${b.getWest()}`, max: `${b.getNorth()},${b.getEast()}` };
}

function hex(c) {
  if (!c) return null;
  const v = String(c).replace('#', '');
  return /^[0-9a-fA-F]{6}$/.test(v) ? `#${v}` : null;
}

/** Prepara un segmento: punti della polyline e distanze cumulative. */
export function prepareSegment(seg) {
  const pts = decodePolyline(seg.polyline || '', 5);
  if (pts.length < 2) {
    pts.splice(0, pts.length, [seg.from.lat, seg.from.lon], [seg.to.lat, seg.to.lon]);
  }
  const cum = [0];
  for (let i = 1; i < pts.length; i++) {
    const [a, b] = [pts[i - 1], pts[i]];
    const dx = (b[1] - a[1]) * Math.cos((a[0] * Math.PI) / 180);
    const dy = b[0] - a[0];
    cum.push(cum[i - 1] + Math.hypot(dx, dy));
  }
  return {
    seg,
    pts,
    cum,
    t0: new Date(seg.departure).getTime(),
    t1: new Date(seg.arrival).getTime(),
  };
}

/** Posizione interpolata lungo il segmento al tempo t, null se fuori finestra. */
export function positionAt(p, t) {
  if (t < p.t0 || t > p.t1) return null;
  const total = p.cum[p.cum.length - 1];
  const f = p.t1 > p.t0 ? (t - p.t0) / (p.t1 - p.t0) : 0;
  const target = total * f;
  let i = 1;
  while (i < p.cum.length - 1 && p.cum[i] < target) i++;
  const span = p.cum[i] - p.cum[i - 1] || 1;
  const k = (target - p.cum[i - 1]) / span;
  const a = p.pts[i - 1]; const b = p.pts[i];
  return [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k];
}

export function vehicleIcon(seg, label) {
  const { bg, fg } = lineColors({ routeColor: seg.routeColor, mode: seg.mode });
  return L.divIcon({
    className: `veh${seg.realTime ? ' rt' : ' sched'}`,
    html: `<span style="background:${bg};color:${fg};border-color:${seg.realTime ? fg : bg}">${esc(label)}</span>`,
    iconSize: null,
    iconAnchor: [0, 0],
  });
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
      <div class="map-legend muted"><span class="veh-demo rt">12</span> ${esc(t('tempo reale'))} · <span class="veh-demo sched">12</span> ${esc(t('posizione stimata dall\'orario'))}</div>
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
  const vehLayer = L.layerGroup().addTo(map);
  map.createPane('vehicles').style.zIndex = 650;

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
        const m = L.circleMarker([s.lat, s.lon], {
          radius: 6, color: '#0b5394', weight: 2, fillColor: '#ffffff', fillOpacity: 1,
        }).addTo(stopLayer);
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
  let segments = [];
  const markers = new Map(); // tripId -> marker

  async function loadTrips() {
    if (!opts().vehicles) { clearVehicles(); setStatus('trips', ''); return; }
    if (map.getZoom() < ZOOM_TRIPS) { clearVehicles(); setStatus('trips', t('Avvicinati per vedere i mezzi')); return; }
    const { min, max } = boxOf(map);
    const now = Date.now();
    try {
      const res = await api.tripsInBox(
        min, max, map.getZoom(),
        new Date(now - 30000).toISOString(), new Date(now + TRIPS_WINDOW_MS).toISOString(),
        { signal: freshSignal('trips') },
      );
      segments = (res || []).map(prepareSegment);
      drawVehicles();
    } catch (e) {
      if (!isAbort(e)) setStatus('trips', t('Mezzi non disponibili'));
    }
  }

  function clearVehicles() {
    segments = [];
    vehLayer.clearLayers();
    markers.clear();
  }

  function drawVehicles() {
    if (!opts().vehicles) return;
    const t = Date.now();
    const onlyRt = opts().onlyRt;
    const alive = new Set();
    let rt = 0; let est = 0;
    for (const p of segments) {
      if (onlyRt && !p.seg.realTime) continue;
      const pos = positionAt(p, t);
      if (!pos) continue;
      const trip = (p.seg.trips && p.seg.trips[0]) || {};
      const id = trip.tripId || `${p.t0}-${p.seg.from.name}`;
      if (alive.has(id)) continue;
      alive.add(id);
      if (p.seg.realTime) rt++; else est++;
      let m = markers.get(id);
      if (!m) {
        const label = trip.displayName || trip.routeShortName || modeLabel(p.seg.mode);
        m = L.marker(pos, { icon: vehicleIcon(p.seg, label), pane: 'vehicles', keyboard: false }).addTo(vehLayer);
        m.bindTooltip(() => `${esc(label)} · ${esc(modeLabel(p.seg.mode))}<br>${esc(p.seg.from.name)} → ${esc(p.seg.to.name)}<br>`
          + `${esc(t('arrivo'))} ${esc(fmtTime(p.seg.arrival))} · ${esc(p.seg.realTime ? t('tempo reale') : t('stimato'))}`);
        if (trip.tripId) m.on('click', () => { location.hash = `#/corsa/${encodeURIComponent(trip.tripId)}`; });
        markers.set(id, m);
      } else {
        m.setLatLng(pos);
      }
    }
    for (const [id, m] of markers) {
      if (!alive.has(id)) { m.remove(); markers.delete(id); }
    }
    setStatus('trips', rt + est ? tn(rt + est, '1 mezzo ({rt} in tempo reale)', '{n} mezzi ({rt} in tempo reale)', { rt }) : t('Nessun mezzo in movimento qui'));
  }

  // ---------------------------------------------------------- eventi
  const reload = debounce(() => {
    if (signal.aborted) return;
    store.set('mappa-vista', { center: [map.getCenter().lat, map.getCenter().lng], zoom: map.getZoom() });
    loadStops();
    loadLines();
    loadTrips();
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

  addTimer(setInterval(() => { if (document.visibilityState === 'visible') drawVehicles(); }, ANIM_MS));
  addTimer(setInterval(() => { if (document.visibilityState === 'visible') loadTrips(); }, TRIPS_REFRESH_MS));

  // Leaflet calcola le dimensioni dopo il layout
  setTimeout(() => { if (signal.aborted) return; map.invalidateSize(); reload(); }, 50);
}
