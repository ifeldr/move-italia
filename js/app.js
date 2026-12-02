import * as api from './api.js';
import {
  esc, h, fmtTime, fmtDate, fmtDuration, minutesUntil, sameDay, localInputValue, inputToIso,
  distanceM, fmtDistance, legPoints, store, debounce, getPosition, shareLink, whatsappUrl, offline,
} from './util.js';
import {
  modeLabel, isTransit, lineColors, lineBadge, lineName, timeCell, trackOf, errorBox, loading,
  collectAlerts, alertsBox, offlineNote,
} from './ui.js';
import { viewMap } from './map.js';
import {
  buildTrips, fuse, fetchGps, gpsEnabled, gpsStatus, VehicleLayer, syncClock, now as clock,
  gpsProgress, gpsEtaAt, stopIndex, gpsForTrip, fetchTrains, trainNumber, onViaggiaTreno, syncAttribution,
} from './vehicles.js';
import { loadStrikes, isoDay, strikesForStop, strikeNotice } from './scioperi.js';
import { t, tn, lang, setLang, locale, translateStatic } from './i18n.js';
import { VEHICLE_PROXY } from './config.js';
import { addBaseLayer, STYLES, getStyleChoice, setStyleChoice, basemapInfo } from './basemap.js';
import { stopIcon, uiIcon, stopKind, pictogram } from './icons.js';
import { FEEDS as GPS_FEEDS } from '../proxy/gtfsrt.js';

const main = document.getElementById('main');
const REFRESH_MS = 60000;
const BOARD_REFRESH_MS = 30000;

// Stato della vista corrente: tutto ciò che va fermato al cambio pagina.
let view = { ctrl: new AbortController(), timers: [], maps: [], cleanup: [] };

function resetView() {
  view.ctrl.abort();
  view.timers.forEach(clearInterval);
  view.maps.forEach((m) => m.remove());
  view.cleanup.forEach((fn) => { try { fn(); } catch { /* ignora */ } });
  view = { ctrl: new AbortController(), timers: [], maps: [], cleanup: [] };
}

const signal = () => view.ctrl.signal;
const isAbort = (e) => e && e.name === 'AbortError';

/** Aggiornamento periodico: solo con pagina visibile e senza blocco per troppe richieste. */
function every(ms, fn) {
  view.timers.push(setInterval(() => {
    if (document.visibilityState === 'visible' && !api.isBackingOff()) fn();
  }, ms));
}

// ---------------------------------------------------------------- mappa

function makeMap(el) {
  if (!window.L) { el.remove(); return null; }
  const map = L.map(el, { zoomControl: true, attributionControl: true });
  addBaseLayer(map);
  view.maps.push(map);
  return map;
}

// ---------------------------------------------------------------- condivisione

function shareButtons(title) {
  const el = h(`<div class="share">
    <button type="button" class="btn small secondary" data-act="share">⤴ ${esc(t('Condividi'))}</button>
    <a class="btn small secondary" data-act="wa" target="_blank" rel="noopener">WhatsApp</a>
  </div>`);
  const wa = el.querySelector('[data-act=wa]');
  const refresh = () => { wa.href = whatsappUrl(title()); };
  refresh();
  wa.addEventListener('mouseenter', refresh);
  wa.addEventListener('focus', refresh);
  wa.addEventListener('click', refresh);
  el.querySelector('[data-act=share]').addEventListener('click', async (e) => {
    const b = e.currentTarget;
    const r = await shareLink(title());
    if (r === 'copied') {
      const old = b.textContent;
      b.textContent = `✓ ${t('Link copiato')}`;
      setTimeout(() => { b.textContent = old; }, 2000);
    }
  });
  return el;
}

// ---------------------------------------------------------------- preferiti e recenti

const favKey = (f) => `${f.id}|${f.line || ''}|${f.dir || ''}`;
const favs = () => store.get('preferiti', []);
const isFav = (f) => favs().some((x) => favKey(x) === favKey(f));

function toggleFav(f) {
  const list = favs();
  const i = list.findIndex((x) => favKey(x) === favKey(f));
  if (i >= 0) list.splice(i, 1); else list.push(f);
  store.set('preferiti', list);
  return i < 0;
}

function addRecent(stop) {
  const list = store.get('recenti', []).filter((r) => r.id !== stop.id);
  list.unshift({ id: stop.id, name: stop.name });
  store.set('recenti', list.slice(0, 8));
}

function stopHref(s) {
  const q = new URLSearchParams({ n: s.name });
  if (s.line) q.set('linea', s.line);
  if (s.dir) q.set('dir', s.dir);
  return `#/fermata/${encodeURIComponent(s.id)}?${q}`;
}

function stopLink(s, extra = '') {
  const sub = s.line ? `<small class="muted">${esc(t('linea'))} ${esc(s.line)}${s.dir ? ` → ${esc(s.dir)}` : ''}</small>` : '';
  return `<a class="row" href="${stopHref(s)}">
    <span class="row-main">${esc(s.name)}${sub}</span>${extra}<span class="chev">›</span></a>`;
}

function areaOf(m) {
  const areas = (m.areas || []).filter((a) => a.name && a.name !== m.name);
  const a = areas.find((x) => x.matched) || areas.find((x) => x.default) || areas[0];
  return a ? a.name : '';
}

const italyFirst = (list) => [...list].sort((a, b) => (b.country === 'IT') - (a.country === 'IT'));

// ---------------------------------------------------------------- campo di ricerca con suggerimenti

function placeInput(container, { placeholder, stopsOnly, value, onPick, allowPosition }) {
  const el = h(`<div class="ac">
    <div class="ac-field">
      <input type="search" autocomplete="off" enterkeyhint="search" placeholder="${esc(placeholder)}" aria-label="${esc(placeholder)}">
      ${allowPosition ? `<button type="button" class="icon-btn" title="${esc(t('Usa la mia posizione'))}" aria-label="${esc(t('Usa la mia posizione'))}">◎</button>` : ''}
    </div>
    <ul class="ac-list" hidden></ul>
  </div>`);
  container.append(el);
  const input = el.querySelector('input');
  const list = el.querySelector('.ac-list');
  let picked = value || null;
  if (picked) input.value = picked.name;
  let ctrl;

  const show = (items) => {
    list.innerHTML = '';
    if (!items.length) { list.hidden = true; return; }
    for (const m of items) {
      const li = h(`<li tabindex="0"><b>${esc(m.name)}</b><small>${esc(m.sub || '')}</small></li>`);
      const choose = () => {
        picked = { name: m.name, place: m.place, id: m.id, lat: m.lat, lon: m.lon };
        input.value = m.name;
        list.hidden = true;
        onPick && onPick(picked);
      };
      li.addEventListener('click', choose);
      li.addEventListener('keydown', (e) => { if (e.key === 'Enter') choose(); });
      list.append(li);
    }
    list.hidden = false;
  };

  const search = debounce(async () => {
    const q = input.value.trim();
    if (q.length < 3) { show([]); return; }
    ctrl && ctrl.abort();
    ctrl = new AbortController();
    signal().addEventListener('abort', () => ctrl.abort(), { once: true });
    try {
      const res = await api.geocode(q, { stopsOnly, signal: ctrl.signal });
      const kind = (m) => (m.type === 'STOP' ? t('Fermata') : m.type === 'ADDRESS' ? t('Indirizzo') : t('Luogo'));
      show(italyFirst(res).slice(0, 8).map((m) => ({
        name: m.name,
        id: m.id,
        lat: m.lat,
        lon: m.lon,
        place: m.type === 'STOP' ? m.id : `${m.lat},${m.lon}`,
        sub: [kind(m), areaOf(m)].filter(Boolean).join(' · '),
      })));
    } catch (e) {
      if (!isAbort(e)) { list.innerHTML = `<li class="err">${esc(e.message)}</li>`; list.hidden = false; }
    }
  }, 300);

  input.addEventListener('input', () => { picked = null; search(); });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') { const f = list.querySelector('li'); f && f.focus(); e.preventDefault(); }
    if (e.key === 'Escape') list.hidden = true;
  });
  document.addEventListener('click', (e) => { if (!el.contains(e.target)) list.hidden = true; }, { signal: signal() });

  if (allowPosition) {
    el.querySelector('.icon-btn').addEventListener('click', async () => {
      input.value = t('Ricerca posizione…');
      try {
        const p = await getPosition();
        picked = { name: t('La mia posizione'), place: `${p.lat},${p.lon}`, lat: p.lat, lon: p.lon };
        input.value = picked.name;
        onPick && onPick(picked);
      } catch (e) {
        input.value = '';
        alert(e.message);
      }
    });
  }

  return {
    get value() { return picked; },
    set value(v) { picked = v; input.value = v ? v.name : ''; },
    focus() { input.focus(); },
  };
}

// ---------------------------------------------------------------- HOME

async function strikeBanner(el) {
  try {
    const data = await loadStrikes();
    const d = isoDay(0);
    const oggi = data.scioperi.filter((s) => s.dal <= d && s.al >= d);
    if (!oggi.length) return;
    const naz = oggi.filter((s) => /nazional/i.test(s.ambito)).length;
    el.innerHTML = `<a class="alert-row danger" href="#/scioperi">
      <span class="ar-ico">${uiIcon('flag')}</span>
      <span class="ar-text"><b>${esc(tn(oggi.length, 'Oggi è previsto 1 sciopero nei trasporti', 'Oggi sono previsti {n} scioperi nei trasporti'))}</b>
        <small>${naz ? `${esc(tn(naz, '1 nazionale', '{n} nazionali'))} · ` : ''}${esc(t('Guarda cosa cambia'))}</small></span>
      <span class="chev">›</span></a>`;
  } catch { /* nessun banner */ }
}

function viewHome() {
  document.title = `Move Italia – ${t('orari e partenze')}`;
  main.innerHTML = `
    <section class="hero">
      <h1>${esc(t('Dove vuoi andare?'))}</h1>
      <p class="hero-sub"><i></i>${esc(t('Partenze in tempo reale in tutta Italia'))}</p>
      <div id="search"></div>
    </section>
    <div class="cta-row">
      <a class="cta" href="#/percorso">${uiIcon('route', 18)} ${esc(t('Cerca percorso'))}</a>
      <a class="cta primary" href="#/mappa">${uiIcon('pin', 18)} ${esc(t('Mappa live'))}</a>
    </div>
    <div id="strike"></div>
    <h2 class="sec-title teal">${pictogram('train', 18)} ${esc(t('Tabelloni delle stazioni'))}</h2>
    <div id="boards" class="boards"></div>
    <button class="alert-row" id="near" type="button">
      <span class="ar-ico">${uiIcon('near')}</span>
      <span class="ar-text"><b>${esc(t('Fermate vicino a me'))}</b><small>${esc(t('Usa la posizione del dispositivo'))}</small></span>
      <span class="chev">›</span>
    </button>
    <div id="nearList"></div>
    <div class="home-grid">
      <div>
        <h2 class="sec-title">${uiIcon('heart', 18)} ${esc(t('Le mie fermate'))}</h2>
        <div id="favBox"></div>
      </div>
      <div id="recWrap">
        <h2 class="sec-title teal">${uiIcon('clock', 18)} ${esc(t('Recenti'))}</h2>
        <section class="card" id="recBox"></section>
      </div>
    </div>
    <a class="alert-row info" href="#/copertura">
      <span class="ar-ico">${uiIcon('map')}</span>
      <span class="ar-text"><b>${esc(t('Dove funziona'))}</b><small>${esc(t('Copertura per regione'))}</small></span>
      <span class="chev">›</span>
    </a>`;

  strikeBanner(main.querySelector('#strike'));
  placeInput(main.querySelector('#search'), {
    placeholder: t('Cerca fermata, stazione o approdo'),
    stopsOnly: true,
    onPick: (p) => { location.hash = stopHref({ id: p.id, name: p.name }); },
  }).focus();

  const fav = favs();
  main.querySelector('#favBox').innerHTML = fav.length
    ? fav.map((s, i) => favRow(s, i)).join('')
    : `<section class="card"><p class="hint">${esc(t('Apri una fermata e tocca ☆ per aggiungerla qui. Se filtri una linea, salvi solo quella.'))}</p></section>`;

  const favIds = new Set(fav.filter((f) => !f.line).map((f) => f.id));
  const rec = store.get('recenti', []).filter((r) => !favIds.has(r.id));
  const recBox = main.querySelector('#recBox');
  if (rec.length) recBox.innerHTML = `<div class="list">${rec.map((s) => stopLink(s)).join('')}</div>`;
  else main.querySelector('#recWrap').remove();

  main.querySelector('#near').addEventListener('click', () => nearby(main.querySelector('#nearList')));
  homeBoards(main.querySelector('#boards'));
  if (fav.length) {
    loadFavNext(fav);
    every(REFRESH_MS, () => loadFavNext(fav));
  }
}

const FAV_LIVE_MAX = 8; // oltre questo numero i preferiti non vengono aggiornati in automatico

function favRow(s, i) {
  const sub = s.line ? `<small>${esc(t('linea'))} ${esc(s.line)}${s.dir ? ` → ${esc(s.dir)}` : ''}</small>` : '';
  return `<section class="card fav-card">
    <a class="fav-head" href="${stopHref(s)}"><span>${esc(s.name)} ${sub}</span><span class="chev">›</span></a>
    ${i < FAV_LIVE_MAX ? `<div class="fav-next" data-i="${i}"><small class="muted">…</small></div>` : ''}
  </section>`;
}

function nextChip(st) {
  const tt = st.place.departure || st.place.scheduledDeparture;
  const mins = minutesUntil(tt);
  const when = mins <= 0 ? t('ora') : mins < 60 ? `${mins} min` : fmtTime(tt);
  const cancelled = st.cancelled || st.tripCancelled;
  let tag = '';
  if (cancelled) tag = `<span class="tag bad">${esc(t('Soppressa'))}</span>`;
  else if (st.realTime) {
    const d = Math.round((new Date(st.place.departure) - new Date(st.place.scheduledDeparture)) / 60000);
    if (d > 0) tag = `<span class="tag ${d >= 5 ? 'bad' : 'warn'}">+${d}′</span>`;
  }
  return `<span class="next${cancelled ? ' is-cancelled' : ''}">${lineBadge(st)} <span class="next-dest">${esc(dirOf(st))}</span>
    <b class="${st.realTime ? 'live' : ''}">${esc(when)}</b>${tag}</span>`;
}

async function loadFavNext(list) {
  await Promise.all(list.slice(0, FAV_LIVE_MAX).map(async (f, i) => {
    const el = main.querySelector(`.fav-next[data-i="${i}"]`);
    if (!el) return;
    try {
      const res = await api.stoptimes(f.id, { n: f.line ? 30 : 10, signal: signal() });
      const limit = Date.now() - 30000;
      const next = (res.stopTimes || [])
        .filter((st) => (!f.line || lineKey(st) === f.line) && (!f.dir || dirOf(st) === f.dir))
        .filter((st) => new Date(st.place.departure || st.place.scheduledDeparture).getTime() > limit)
        .slice(0, 2);
      el.innerHTML = next.length ? next.map(nextChip).join('') : `<small class="muted">${esc(t('Nessuna partenza a breve.'))}</small>`;
    } catch (e) {
      if (!isAbort(e)) el.innerHTML = `<small class="muted">${esc(t('non disponibili'))}</small>`;
    }
  }));
}

async function nearby(box) {
  box.innerHTML = loading(t('Ricerca della posizione…'));
  try {
    const me = await getPosition();
    box.innerHTML = loading(t('Ricerca fermate vicine…'));
    const d = 0.006; // circa 500-650 m
    const stops = await api.stopsInBox(`${me.lat - d},${me.lon - d}`, `${me.lat + d},${me.lon + d}`, { signal: signal() });
    const byName = new Map();
    for (const s of stops) {
      if (!s.stopId) continue;
      const dist = distanceM(me, s);
      const prev = byName.get(s.name);
      if (!prev || dist < prev.dist) byName.set(s.name, { id: s.parentId || s.stopId, name: s.name, dist });
    }
    const list = [...byName.values()].sort((a, b) => a.dist - b.dist).slice(0, 15);
    box.innerHTML = list.length
      ? `<div class="list">${list.map((s) => stopLink(s, `<span class="muted">${fmtDistance(s.dist)}</span>`)).join('')}</div>`
      : `<p class="hint">${esc(t('Nessuna fermata trovata nel raggio di circa 500 m.'))}</p>`;
  } catch (e) {
    if (!isAbort(e)) box.innerHTML = errorBox(e);
  }
}

// ---------------------------------------------------------------- TABELLONI DELLE STAZIONI (home)

const RAIL_MODES_ALL = ['RAIL', 'HIGHSPEED_RAIL', 'LONG_DISTANCE', 'NIGHT_RAIL', 'REGIONAL_FAST_RAIL', 'REGIONAL_RAIL', 'SUBURBAN'];
const HOME_POS_KEY = 'home-posizione';

/** Stazioni ferroviarie più vicine: prima entro ~6 km, poi entro ~18 km. */
async function nearestStations(me, max = 2) {
  for (const d of [0.055, 0.16]) {
    const stops = await api.stopsInBox(`${me.lat - d},${me.lon - d * 1.4}`, `${me.lat + d},${me.lon + d * 1.4}`, { signal: signal() });
    const best = new Map();
    for (const s of stops || []) {
      if (stopKind(s) !== 'train') continue;
      const id = s.parentId || s.stopId;
      if (!id) continue;
      const dist = distanceM(me, s);
      const key = s.name;
      const prev = best.get(key);
      if (!prev || dist < prev.dist) best.set(key, { id, name: s.name, dist, lat: s.lat, lon: s.lon });
    }
    const list = [...best.values()].sort((a, b) => a.dist - b.dist).slice(0, max);
    if (list.length) return list;
  }
  return [];
}

function boardCard(st, deps) {
  const rail = deps.filter((x) => RAIL_MODES_ALL.includes(x.mode));
  const rows = (rail.length ? rail : deps).filter((x) => new Date(x.place.departure || x.place.scheduledDeparture).getTime() > Date.now() - 30000).slice(0, 5);
  const row = (x) => {
    const sched = x.place.scheduledDeparture || x.place.departure;
    const d = x.realTime ? Math.round((new Date(x.place.departure) - new Date(x.place.scheduledDeparture)) / 60000) : 0;
    const cancelled = x.cancelled || x.tripCancelled;
    const state = cancelled ? `<span class="tag bad">${esc(t('Soppressa'))}</span>`
      : d > 0 ? `<span class="hb-late">+${d}′</span>` : x.realTime ? `<span class="hb-ok">${esc(t('in orario'))}</span>` : '';
    const track = x.place.track || x.place.scheduledTrack;
    return `<a class="hb-row${cancelled ? ' is-cancelled' : ''}" href="#/corsa/${encodeURIComponent(x.tripId)}?da=${encodeURIComponent(x.place.stopId || st.id)}">
      <span class="hb-time">${esc(fmtTime(sched))}</span>
      ${lineBadge(x)}
      <span class="hb-dest">${esc(dirOf(x))}</span>
      <span class="hb-side">${track ? `<span class="hb-track">${esc(track)}</span>` : ''}${state}</span>
    </a>`;
  };
  return `<section class="card home-board">
    <a class="hb-head" href="${stopHref({ id: st.id, name: st.name })}">
      <span class="hb-ico">${pictogram('train', 18)}</span>
      <span class="hb-title"><b>${esc(st.name)}</b><small>${esc(fmtDistance(st.dist))} · ${esc(t('Partenze'))}</small></span>
      <span class="chev">›</span>
    </a>
    ${rows.length ? `<div class="hb-cols"><span>${esc(t('Ora'))}</span><span></span><span>${esc(t('Destinazione'))}</span><span>${esc(t('Bin.'))}</span></div>${rows.map(row).join('')}`
      : `<p class="hint">${esc(t('Nessuna partenza nelle prossime ore.'))}</p>`}
    <a class="hb-more" href="#/tabellone/${encodeURIComponent(st.id)}?n=${encodeURIComponent(st.name)}">${esc(t('Tabellone a schermo intero'))} ›</a>
  </section>`;
}

/** Sezione della home con i tabelloni delle stazioni vicine. */
async function homeBoards(box) {
  const ask = () => {
    box.innerHTML = `<button class="alert-row" type="button" id="boardsGo">
      <span class="ar-ico">${uiIcon('locate')}</span>
      <span class="ar-text"><b>${esc(t('Mostra le stazioni vicino a te'))}</b><small>${esc(t('Partenze dei treni dalle stazioni più vicine alla tua posizione'))}</small></span>
      <span class="chev">›</span></button>`;
    box.querySelector('#boardsGo').addEventListener('click', () => { store.set(HOME_POS_KEY, true); run(); });
  };
  let stations = null;
  const refresh = async () => {
    if (!stations || !stations.length) return;
    const html = await Promise.all(stations.map(async (st) => {
      try {
        const res = await api.stoptimes(st.id, { n: 30, signal: signal() });
        return boardCard(st, res.stopTimes || []);
      } catch (e) {
        if (isAbort(e)) throw e;
        return `<section class="card home-board"><b>${esc(st.name)}</b>${errorBox(e)}</section>`;
      }
    }));
    box.innerHTML = html.join('');
  };
  const run = async () => {
    box.innerHTML = loading(t('Ricerca delle stazioni vicine…'));
    try {
      const me = await getPosition();
      stations = await nearestStations(me);
      if (!stations.length) { box.innerHTML = `<section class="card"><p class="hint">${esc(t('Nessuna stazione ferroviaria entro circa 15 km.'))}</p></section>`; return; }
      await refresh();
      every(REFRESH_MS, refresh);
    } catch (e) {
      if (isAbort(e)) return;
      box.innerHTML = `<section class="card">${errorBox(e)}</section>`;
    }
  };
  // Se il permesso di posizione è già stato dato, i tabelloni compaiono subito; altrimenti si chiede con un pulsante.
  let granted = false;
  try { granted = navigator.permissions && (await navigator.permissions.query({ name: 'geolocation' })).state === 'granted'; } catch { /* non supportato */ }
  if (granted || store.get(HOME_POS_KEY, false)) run(); else ask();
}

// ---------------------------------------------------------------- FERMATA

const lineKey = (st) => lineName(st);
const dirOf = (st) => st.headsign || (st.tripTo && st.tripTo.name) || '';

function viewStop(stopId, params) {
  let name = params.get('n') || t('Fermata');
  const filter = { line: params.get('linea') || '', dir: params.get('dir') || '' };
  document.title = `${name} – Move Italia`;
  main.innerHTML = `
    <div id="strikeBox"></div>
    <section class="card">
      <div class="head">
        <div class="stop-head"><span class="sh-ico">${uiIcon('pin', 22)}</span><h1 id="stopName">${esc(name)}</h1></div>
        <button class="icon-btn star" id="fav" aria-label="${esc(t('Preferito'))}">☆</button>
      </div>
      <div class="toolbar">
        <span class="muted" id="updated"></span>
        <button class="btn small secondary" id="refresh">↻ ${esc(t('Aggiorna'))}</button>
      </div>
      <div class="toolbar">
        <a class="btn small secondary" id="toPlan" href="#/percorso">${esc(t('Percorso da qui'))}</a>
        <a class="btn small secondary" id="toBoard" href="#/">${esc(t('Tabellone'))}</a>
        <span id="shareSlot"></span>
      </div>
      <div class="filters" id="lineChips"></div>
      <div class="filters" id="dirChips"></div>
      <div id="alertsBox"></div>
      <div id="offlineBox"></div>
      <div id="deps">${loading()}</div>
      <button class="btn secondary" id="more" hidden>${esc(t('Mostra altre partenze'))}</button>
    </section>
    <section class="card map-card"><div class="map" id="map"></div></section>`;

  const depsEl = main.querySelector('#deps');
  const moreBtn = main.querySelector('#more');
  const favBtn = main.querySelector('#fav');
  let cursor = null;
  let map = null;
  let all = [];
  let strikesDone = false;
  let extraPages = false;
  let stopPlace = null;
  let gpsEta = new Map(); // tripId -> { eta, delayMin, passed } calcolati dal GPS

  main.querySelector('#shareSlot').append(shareButtons(() => `${name}${filter.line ? ` – ${t('linea')} ${filter.line}` : ''}: ${t('prossime partenze')}`));

  const syncUrl = () => {
    const href = stopHref({ id: stopId, name, line: filter.line, dir: filter.dir });
    history.replaceState(null, '', href);
    main.querySelector('#toBoard').href = `#/tabellone/${encodeURIComponent(stopId)}?${href.split('?')[1]}`;
    favBtn.textContent = isFav({ id: stopId, line: filter.line, dir: filter.dir }) ? '★' : '☆';
    favBtn.title = filter.line ? t('Salva la linea {l} in questa fermata', { l: filter.line }) : t('Salva la fermata');
  };

  const updateHeader = (place) => {
    if (place && place.name && !params.get('n')) {
      name = place.name;
      main.querySelector('#stopName').textContent = name;
      document.title = `${name} – Move Italia`;
    }
    const from = encodeURIComponent(JSON.stringify({ name, place: stopId }));
    main.querySelector('#toPlan').href = `#/percorso?da=${from}`;
    syncUrl();
  };
  updateHeader();

  favBtn.addEventListener('click', () => {
    toggleFav({ id: stopId, name, line: filter.line || undefined, dir: filter.dir || undefined });
    syncUrl();
  });

  const gpsCell = (st, g) => {
    const sched = st.place.scheduledDeparture || st.place.departure;
    const d = g.delayMin;
    const tag = d > 0 ? `<span class="tag gps ${d >= 5 ? 'bad' : 'warn'}">GPS +${d}′</span>` : `<span class="tag gps ok">GPS ${esc(t('in orario'))}</span>`;
    return `<span class="time rt">${esc(fmtTime(new Date(g.eta).toISOString()))}</span>${d ? `<s class="sched">${esc(fmtTime(sched))}</s>` : ''}${tag}`;
  };

  const rowHtml = (st) => {
    const cancelled = st.cancelled || st.tripCancelled;
    const g = !cancelled && gpsEta.get(st.tripId);
    if (g && g.passed) return '';
    const sched = st.place.scheduledDeparture || st.place.departure;
    const when = g ? new Date(g.eta).toISOString() : (st.place.departure || sched);
    const mins = Math.round((new Date(when) - clock()) / 60000);
    const delay = g ? g.delayMin : (st.realTime ? Math.round((new Date(st.place.departure) - new Date(st.place.scheduledDeparture)) / 60000) : 0);
    let state; let cls;
    if (cancelled) { state = t('Soppressa'); cls = 'bad'; }
    else if (g) { state = delay > 0 ? `GPS +${delay}′` : `GPS · ${t('in orario')}`; cls = delay >= 3 ? 'late' : 'gps'; }
    else if (st.realTime) { state = delay > 0 ? t('+{n}′ di ritardo', { n: delay }) : t('In tempo reale'); cls = delay >= 3 ? 'late' : 'rt'; }
    else { state = t('Programmato'); cls = ''; }
    const big = cancelled ? `<span class="mins gone">${esc(fmtTime(sched))}</span>`
      : mins <= 0 ? `<span class="mins ${cls}">${esc(t('ora'))}</span>`
        : mins < 60 ? `<span class="mins ${cls}">${mins}<small>min</small></span>`
          : `<span class="mins ${cls}">${esc(fmtTime(when))}</span>`;
    const day = sameDay(sched, Date.now()) ? '' : ` · ${esc(fmtDate(sched))}`;
    const track = st.place.track || st.place.scheduledTrack;
    return `<a class="dep${cancelled ? ' is-cancelled' : ''}" href="#/corsa/${encodeURIComponent(st.tripId)}?da=${encodeURIComponent(st.place.stopId || stopId)}">
      <div class="dep-line">${lineBadge(st)}</div>
      <div class="dep-main"><span class="dest">${esc(dirOf(st))}</span>
        <small>${esc(t('Orario ufficiale'))} ${esc(fmtTime(sched))}${day}${track ? ` · ${esc(t('Bin.'))} ${esc(track)}` : ''} · ${esc(st.agencyName || modeLabel(st.mode))}</small></div>
      <div class="dep-right">${big}<span class="dep-state ${cls}">${esc(state)}</span></div>
    </a>`;
  };

  const renderChips = () => {
    const lines = new Map();
    for (const st of all) if (!lines.has(lineKey(st))) lines.set(lineKey(st), st);
    if (filter.line && !lines.has(filter.line)) lines.set(filter.line, { routeShortName: filter.line, mode: 'BUS' });
    const chipsEl = main.querySelector('#lineChips');
    chipsEl.innerHTML = lines.size > 1 || filter.line
      ? `<button type="button" class="chip${filter.line ? '' : ' on'}" data-line="">${esc(t('Tutte'))}</button>${[...lines.entries()]
        .sort((a, b) => a[0].localeCompare(b[0], undefined, { numeric: true }))
        .map(([k, st]) => `<button type="button" class="chip line-chip${filter.line === k ? ' on' : ''}" data-line="${esc(k)}">${lineBadge(st)}</button>`).join('')}`
      : '';
    const dirEl = main.querySelector('#dirChips');
    if (filter.line) {
      const dirs = [...new Set(all.filter((st) => lineKey(st) === filter.line).map(dirOf).filter(Boolean))];
      if (filter.dir && !dirs.includes(filter.dir)) dirs.push(filter.dir);
      dirEl.innerHTML = dirs.length > 1 || filter.dir
        ? `<button type="button" class="chip${filter.dir ? '' : ' on'}" data-dir="">${esc(t('Tutte le direzioni'))}</button>${dirs.map((d) => `<button type="button" class="chip${filter.dir === d ? ' on' : ''}" data-dir="${esc(d)}">→ ${esc(d)}</button>`).join('')}`
        : '';
    } else dirEl.innerHTML = '';
  };

  const render = () => {
    renderChips();
    const shown = all.filter((st) => (!filter.line || lineKey(st) === filter.line) && (!filter.dir || dirOf(st) === filter.dir));
    depsEl.innerHTML = shown.map(rowHtml).join('')
      || `<p class="hint">${esc(filter.line ? t('Nessuna partenza di questa linea tra quelle caricate: prova «Mostra altre partenze».') : t('Nessuna partenza nelle prossime ore.'))}</p>`;
    main.querySelector('#alertsBox').innerHTML = alertsBox(collectAlerts(filter.line ? all.filter((st) => lineKey(st) === filter.line) : all));
  };

  main.querySelector('#lineChips').addEventListener('click', (e) => {
    const b = e.target.closest('[data-line]');
    if (!b) return;
    filter.line = b.dataset.line;
    filter.dir = '';
    syncUrl();
    render();
  });
  main.querySelector('#dirChips').addEventListener('click', (e) => {
    const b = e.target.closest('[data-dir]');
    if (!b) return;
    filter.dir = b.dataset.dir;
    syncUrl();
    render();
  });

  const drawMap = (place) => {
    if (map || !place || place.lat == null) return;
    map = makeMap(main.querySelector('#map'));
    if (!map) return;
    map.setView([place.lat, place.lon], 16);
    L.marker([place.lat, place.lon], { icon: stopIcon({ ...place, name, importance: 1 }) }).addTo(map).bindTooltip(name);
  };

  const showStrikes = async () => {
    if (strikesDone || !all.length) return;
    strikesDone = true;
    try {
      const agencies = [...new Set(all.map((st) => st.agencyName).filter(Boolean))];
      const modes = [...new Set(all.map((st) => st.mode))];
      main.querySelector('#strikeBox').innerHTML = strikeNotice(await strikesForStop(agencies, modes));
    } catch { /* niente avviso */ }
  };

  const applyResponse = (res, append) => {
    const items = res.stopTimes || [];
    const place = res.place || (items[0] && items[0].place);
    if (place && place.lat != null) stopPlace = place;
    updateHeader(place);
    drawMap(place);
    cursor = res.nextPageCursor;
    all = append ? all.concat(items) : items;
    render();
    moreBtn.hidden = !cursor || !items.length;
  };

  const load = async (append, force) => {
    try {
      const res = await api.stoptimes(stopId, {
        n: filter.line ? 40 : 20, pageCursor: append ? cursor : undefined, signal: signal(), force,
      });
      main.querySelector('#offlineBox').innerHTML = '';
      if (!append) {
        addRecent({ id: stopId, name });
        offline.save(`stop:${stopId}`, res);
        extraPages = false;
      }
      applyResponse(res, append);
      main.querySelector('#updated').textContent = t('Aggiornato alle {ora}', { ora: fmtTime(new Date().toISOString()) });
      showStrikes();
      if (!append) enhanceGps();
    } catch (e) {
      if (isAbort(e)) return;
      const saved = !append && !all.length && offline.load(`stop:${stopId}`);
      if (saved) {
        const limit = Date.now() - 60000;
        const res = { ...saved.data, stopTimes: (saved.data.stopTimes || []).filter((st) => new Date(st.place.departure || st.place.scheduledDeparture).getTime() > limit) };
        applyResponse(res, false);
        main.querySelector('#offlineBox').innerHTML = offlineNote(saved.at);
      } else if (!all.length) depsEl.innerHTML = errorBox(e);
      else main.querySelector('#offlineBox').innerHTML = errorBox(e);
    }
  };

  // Arrivi calcolati dal GPS: per le prossime corse con il mezzo localizzato.
  const enhanceGps = async () => {
    if (!stopPlace) return;
    const bbox = [stopPlace.lat - 0.12, stopPlace.lon - 0.17, stopPlace.lat + 0.12, stopPlace.lon + 0.17];
    if (!gpsEnabled(bbox)) return;
    try {
      const gps = await fetchGps(bbox.map((x) => x.toFixed(4)), signal());
      if (!gps.length) return;
      const soon = clock() + 60 * 60000;
      const cand = all
        .filter((st) => !(st.cancelled || st.tripCancelled) && new Date(st.place.scheduledDeparture || st.place.departure).getTime() < soon)
        .map((st) => [st, gpsForTrip(gps, st.tripId)])
        .filter(([, g]) => g)
        .slice(0, 6);
      const res = new Map();
      await Promise.all(cand.map(async ([st, g]) => {
        try {
          const it = await api.trip(st.tripId, { signal: signal() });
          const leg = (it.legs || []).find((l) => isTransit(l.mode)) || it.legs[0];
          const e = gpsEtaAt(gpsProgress(leg, g), stopIndex(leg, st.place.stopId || stopId, st.place.name), clock());
          if (e) res.set(st.tripId, e);
        } catch (e) { if (isAbort(e)) throw e; }
      }));
      gpsEta = res;
      render();
    } catch { /* senza GPS restano i tempi di Transitous */ }
  };

  main.querySelector('#refresh').addEventListener('click', () => load(false, true));
  moreBtn.addEventListener('click', () => { extraPages = true; load(true); });
  load(false);
  // Non aggiorna da solo se l'utente sta scorrendo o ha caricato altre pagine.
  every(REFRESH_MS, () => { if (window.scrollY < 400 && !extraPages) load(false); });
}

// ---------------------------------------------------------------- TABELLONE

function viewBoard(stopId, params) {
  let name = params.get('n') || t('Fermata');
  const line = params.get('linea') || '';
  const dir = params.get('dir') || '';
  document.body.classList.add('board-mode');
  view.cleanup.push(() => document.body.classList.remove('board-mode'));
  document.title = `${name} – ${t('Tabellone')}`;
  main.innerHTML = `<section class="board">
    <header class="board-head">
      <div>
        <h1 id="bName">${esc(name)}</h1>
        <div class="board-sub">${line ? `${esc(t('linea'))} ${esc(line)}${dir ? ` → ${esc(dir)}` : ''} · ` : ''}${esc(t('Partenze'))}</div>
      </div>
      <div class="board-clock" id="clock"></div>
    </header>
    <table class="board-table">
      <thead><tr><th>${esc(t('Ora'))}</th><th>${esc(t('Linea'))}</th><th>${esc(t('Destinazione'))}</th><th>${esc(t('Bin.'))}</th><th>${esc(t('Stato'))}</th></tr></thead>
      <tbody id="rows"><tr><td colspan="5">${esc(t('Caricamento…'))}</td></tr></tbody>
    </table>
    <div class="board-alerts" id="bAlerts"></div>
    <footer class="board-foot">
      <span id="bUpd"></span>
      <span class="board-actions">
        <button type="button" class="btn small secondary" id="fs">⛶ ${esc(t('Schermo intero'))}</button>
        <a class="btn small secondary" href="${stopHref({ id: stopId, name, line, dir })}">✕ ${esc(t('Chiudi'))}</a>
      </span>
      <span>Move Italia · ${esc(t('dati'))} Transitous</span>
    </footer>
  </section>`;

  const clock = main.querySelector('#clock');
  const tick = () => { clock.textContent = new Date().toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit', second: '2-digit', timeZone: 'Europe/Rome' }); };
  tick();
  view.timers.push(setInterval(tick, 1000));

  main.querySelector('#fs').addEventListener('click', () => {
    const el = document.documentElement;
    if (document.fullscreenElement) document.exitFullscreen();
    else if (el.requestFullscreen) el.requestFullscreen().catch(() => {});
  });

  // Tiene acceso lo schermo (dove supportato).
  let lock = null;
  const keepAwake = async () => {
    try { if ('wakeLock' in navigator && document.visibilityState === 'visible') lock = await navigator.wakeLock.request('screen'); } catch { /* non supportato */ }
  };
  keepAwake();
  document.addEventListener('visibilitychange', keepAwake, { signal: signal() });
  view.cleanup.push(() => { if (lock) lock.release().catch(() => {}); });

  const status = (st) => {
    if (st.cancelled || st.tripCancelled) return `<span class="tag bad">${esc(t('Soppressa'))}</span>`;
    if (!st.realTime) return `<span class="muted">${esc(t('programmato'))}</span>`;
    const d = Math.round((new Date(st.place.departure) - new Date(st.place.scheduledDeparture)) / 60000);
    if (!d) return `<span class="tag ok">${esc(t('in orario'))}</span>`;
    return `<span class="tag ${d >= 5 ? 'bad' : 'warn'}">${d > 0 ? '+' : ''}${d}′</span>`;
  };

  const draw = (res, savedAt) => {
    if (res.place && res.place.name && !params.get('n')) {
      name = res.place.name;
      main.querySelector('#bName').textContent = name;
    }
    const limit = Date.now() - 30000;
    const rows = (res.stopTimes || [])
      .filter((st) => (!line || lineKey(st) === line) && (!dir || dirOf(st) === dir))
      .filter((st) => new Date(st.place.departure || st.place.scheduledDeparture).getTime() > limit)
      .slice(0, 14);
    main.querySelector('#rows').innerHTML = rows.length ? rows.map((st) => {
      const mins = minutesUntil(st.place.departure || st.place.scheduledDeparture);
      return `<tr class="${st.cancelled || st.tripCancelled ? 'is-cancelled' : ''}">
        <td class="b-time">${esc(fmtTime(st.place.departure || st.place.scheduledDeparture))}${mins >= 0 && mins < 60 ? `<small>${mins <= 0 ? esc(t('ora')) : `${mins}′`}</small>` : ''}</td>
        <td>${lineBadge(st)}</td>
        <td class="b-dest">${esc(dirOf(st))}</td>
        <td>${esc(st.place.track || st.place.scheduledTrack || '')}</td>
        <td>${status(st)}</td>
      </tr>`;
    }).join('') : `<tr><td colspan="5">${esc(t('Nessuna partenza nelle prossime ore.'))}</td></tr>`;
    const al = collectAlerts(res.stopTimes || []);
    main.querySelector('#bAlerts').innerHTML = al.length
      ? `<div class="ticker"><span>⚠ ${al.map(({ alert: a }) => esc(a.headerText || a.descriptionText)).join(' ◆ ')}</span></div>` : '';
    main.querySelector('#bUpd').textContent = savedAt
      ? t('Dati salvati alle {ora} (server non raggiungibile)', { ora: fmtTime(new Date(savedAt).toISOString()) })
      : t('Aggiornato alle {ora}', { ora: fmtTime(new Date().toISOString()) });
  };

  const load = async () => {
    try {
      const res = await api.stoptimes(stopId, { n: line ? 40 : 20, signal: signal() });
      offline.save(`stop:${stopId}`, res);
      draw(res, null);
    } catch (e) {
      if (isAbort(e)) return;
      const saved = offline.load(`stop:${stopId}`);
      if (saved) draw(saved.data, saved.at);
      else main.querySelector('#rows').innerHTML = `<tr><td colspan="5">${esc(e.message)}</td></tr>`;
    }
  };

  load();
  every(BOARD_REFRESH_MS, load);
}

// ---------------------------------------------------------------- CORSA

function viewTrip(tripId, params) {
  const fromStop = params.get('da');
  let follow = params.get('scendi') !== null && params.get('scendi') !== '' ? Number(params.get('scendi')) : null;
  document.title = `${t('Corsa')} – Move Italia`;
  main.innerHTML = `<div id="followBox"></div>
    <section class="card" id="tripBox">${loading()}</section>
    <section class="card map-card"><div class="map" id="map"></div></section>`;
  const box = main.querySelector('#tripBox');
  const followBox = main.querySelector('#followBox');
  let map = null;
  let scrolled = false;
  let title = t('Corsa');
  let last = null; // { it, savedAt }
  let vibrated = false;
  let gpsInfo = null; // { prog, g } posizione GPS del mezzo di questa corsa
  let trainInfo = null; // stato ViaggiaTreno, per i treni

  const RAIL_MODES = new Set(['RAIL', 'HIGHSPEED_RAIL', 'LONG_DISTANCE', 'NIGHT_RAIL', 'REGIONAL_FAST_RAIL', 'REGIONAL_RAIL', 'SUBURBAN']);
  const schedOf = (s, i, n) => new Date(i === n - 1 ? (s.scheduledArrival || s.scheduledDeparture) : (s.scheduledDeparture || s.scheduledArrival)).getTime();

  /** Orario previsto alla fermata i dalla fonte migliore: GPS, poi ViaggiaTreno. */
  const predicted = (stops, i) => {
    if (gpsInfo) {
      const e = gpsEtaAt(gpsInfo.prog, i, clock());
      if (e) return e.passed ? { passed: true, src: 'GPS' } : { time: e.eta, src: 'GPS' };
    }
    if (trainInfo && !trainInfo.arrivato && !trainInfo.soppresso) {
      const tt = schedOf(stops[i], i, stops.length) + trainInfo.ritardo * 60000;
      return { time: tt, src: 'RFI', past: tt < clock() - 60000 };
    }
    return null;
  };

  const enhance = async (leg) => {
    let changed = false;
    try {
      const pts = legPoints(leg);
      const lats = pts.map((p) => p[0]); const lons = pts.map((p) => p[1]);
      const bbox = [Math.min(...lats) - 0.02, Math.min(...lons) - 0.02, Math.max(...lats) + 0.02, Math.max(...lons) + 0.02];
      if (gpsEnabled(bbox) && (bbox[2] - bbox[0]) * (bbox[3] - bbox[1]) < 4) {
        const gps = await fetchGps(bbox.map((x) => x.toFixed(4)), signal());
        const g = gpsForTrip(gps, tripId);
        const prog = g ? gpsProgress(leg, g) : null;
        gpsInfo = prog ? { prog, g } : null;
        changed = true;
      }
      if (VEHICLE_PROXY && RAIL_MODES.has(leg.mode) && onViaggiaTreno(leg.displayName)) {
        const num = trainNumber(leg.displayName) || trainNumber(leg.tripShortName) || trainNumber(leg.routeShortName);
        if (num) { trainInfo = (await fetchTrains([num], signal())).get(num) || null; changed = true; }
      }
    } catch (e) { if (isAbort(e)) return; }
    if (changed && last) draw(last.it, last.savedAt, true);
  };

  // Schermo acceso mentre si segue la corsa.
  let lock = null;
  const keepAwake = async () => {
    if (follow === null || lock) return;
    try { if ('wakeLock' in navigator && document.visibilityState === 'visible') lock = await navigator.wakeLock.request('screen'); lock.addEventListener('release', () => { lock = null; }); } catch { /* non supportato */ }
  };
  const releaseAwake = () => { if (lock) { lock.release().catch(() => {}); lock = null; } };
  document.addEventListener('visibilitychange', keepAwake, { signal: signal() });
  view.cleanup.push(releaseAwake);

  const setFollow = (i) => {
    follow = i;
    vibrated = false;
    const q = new URLSearchParams(params);
    if (i === null) q.delete('scendi'); else q.set('scendi', String(i));
    history.replaceState(null, '', `#/corsa/${encodeURIComponent(tripId)}?${q}`);
    if (i === null) releaseAwake(); else keepAwake();
    if (last) draw(last.it, last.savedAt);
  };

  const legOf = (it) => (it.legs || []).find((l) => isTransit(l.mode)) || it.legs[0];
  const stopsOf = (leg) => [leg.from, ...(leg.intermediateStops || []), leg.to];
  const timeOf = (s) => s.arrival || s.departure || s.scheduledArrival || s.scheduledDeparture;

  const drawFollow = () => {
    if (follow === null || !last) { followBox.innerHTML = ''; return; }
    const leg = legOf(last.it);
    const stops = stopsOf(leg);
    const target = stops[follow];
    if (!target) { followBox.innerHTML = ''; return; }
    const now = clock();
    const pred = predicted(stops, follow);
    const arr = pred && pred.time ? new Date(pred.time).toISOString() : (target.arrival || target.scheduledArrival || target.departure);
    const mins = minutesUntil(arr);
    let nextIdx = stops.findIndex((s) => new Date(timeOf(s)).getTime() > now - 30000);
    if (nextIdx < 0) nextIdx = stops.length;
    const left = follow - nextIdx + 1;
    const arrived = mins < -1 || nextIdx > follow;
    const soon = !arrived && (left <= 1 || mins <= 2);
    if (soon && !vibrated && navigator.vibrate) { navigator.vibrate([200, 100, 200]); vibrated = true; }
    const prev = stops[Math.max(0, nextIdx - 1)];
    const next = stops[Math.min(stops.length - 1, nextIdx)];
    followBox.innerHTML = `<section class="card follow${soon ? ' soon' : ''}${arrived ? ' done' : ''}">
      <div class="follow-main">
        <div>
          <div class="muted">${esc(t('Scendi a'))}</div>
          <div class="follow-stop">${esc(target.name)}</div>
          <div>${pred && pred.time ? `<span class="time rt">${esc(fmtTime(arr))}</span> <span class="tag gps">${pred.src}</span>` : timeCell(target, 'arrival', { realTime: leg.realTime })}</div>
        </div>
        <div class="follow-count">${arrived ? esc(t('Arrivato')) : soon ? esc(t('Preparati a scendere')) : `<b>${Math.max(0, mins)}</b> min`}</div>
      </div>
      ${arrived ? '' : `<div class="muted">${esc(tn(left, 'manca 1 fermata', 'mancano {n} fermate'))}${nextIdx > 0 && nextIdx < stops.length ? ` · ${esc(t('il mezzo è tra {a} e {b}', { a: prev.name, b: next.name }))}` : ''}${leg.realTime ? '' : ` · ${esc(t('stima dall\'orario'))}`}</div>`}
      <button type="button" class="btn small secondary" id="unfollow">${esc(t('Smetti di seguire'))}</button>
    </section>`;
    followBox.querySelector('#unfollow').addEventListener('click', () => setFollow(null));
  };

  const draw = (it, savedAt, fromEnhance) => {
    last = { it, savedAt };
    if (!fromEnhance) enhance((it.legs || []).find((l) => isTransit(l.mode)) || it.legs[0]);
    const leg = legOf(it);
    const stops = stopsOf(leg);
    const now = Date.now();
    const dest = leg.headsign || (leg.tripTo && leg.tripTo.name) || leg.to.name;
    title = `${lineName(leg)} → ${dest}`;
    document.title = `${title} – Move Italia`;
    box.innerHTML = `
      ${savedAt ? offlineNote(savedAt) : ''}
      <div class="head"><h1>${lineBadge(leg)} <span>→ ${esc(dest)}</span></h1></div>
      <p class="muted">${esc([leg.agencyName, modeLabel(leg.mode), leg.tripShortName && leg.tripShortName !== lineName(leg) ? `${t('corsa')} ${leg.tripShortName}` : ''].filter(Boolean).join(' · '))}
        · ${leg.realTime ? `<span class="live">● ${esc(t('tempo reale'))}</span>` : esc(t('orario programmato'))}</p>
      ${gpsInfo ? `<p class="src-line"><span class="live gpslive">● GPS</span> ${esc(gpsInfo.prog.delayMs > 60000 ? t('ritardo {n} min', { n: Math.round(gpsInfo.prog.delayMs / 60000) }) : t('in orario'))} · ${esc(t('posizione di {s} s fa', { s: Math.max(0, Math.round((clock() - gpsInfo.prog.ts) / 1000)) }))}</p>` : ''}
      ${trainInfo ? `<p class="src-line"><span class="live">● ViaggiaTreno</span> ${esc(trainInfo.soppresso ? t('treno soppresso') : trainInfo.ritardo > 0 ? t('ritardo {n} min', { n: trainInfo.ritardo }) : t('in orario'))}${trainInfo.ultimo ? ` · ${esc(t('ultimo rilevamento: {s} alle {ora}', { s: trainInfo.ultimo.stazione, ora: trainInfo.ultimo.ora ? fmtTime(new Date(trainInfo.ultimo.ora).toISOString()) : '?' }))}` : ''}</p>` : ''}
      <div class="toolbar">
        <a class="btn small secondary" href="#/linea/${encodeURIComponent(tripId)}">${esc(t('Tutta la linea'))} ›</a>
        ${follow === null ? `<span class="muted">${esc(t('Tocca «Scendo qui» per seguire la corsa fino alla tua fermata.'))}</span>` : ''}
      </div>
      ${alertsBox(collectAlerts([leg, ...stops]))}
      <ol class="timeline">${stops.map((s, i) => {
        const tt = timeOf(s);
        const past = tt && new Date(tt).getTime() < now - 60000;
        const here = fromStop && (s.stopId === fromStop || s.parentId === fromStop);
        const kind = i === stops.length - 1 ? 'arrival' : 'departure';
        const btn = follow === i
          ? `<span class="tag ok">${esc(t('scendi qui'))}</span>`
          : !past && i > 0 ? `<button type="button" class="mini" data-off="${i}">${esc(t('Scendo qui'))}</button>` : '';
        const pr = predicted(stops, i);
        const prTag = pr && pr.time && !pr.past ? `<span class="tag gps">${pr.src} ${esc(fmtTime(new Date(pr.time).toISOString()))}</span>` : '';
        return `<li class="${past || (pr && pr.passed) ? 'past' : ''}${here ? ' here' : ''}${follow === i ? ' target' : ''}${s.cancelled ? ' is-cancelled' : ''}">
          <div class="tl-time">${timeCell(s, kind, { realTime: leg.realTime })}${prTag}</div>
          <a class="tl-name" href="${stopHref({ id: s.parentId || s.stopId || '', name: s.name })}">${esc(s.name)}</a>
          <span class="tl-side">${trackOf(s)}${btn}</span>
        </li>`;
      }).join('')}</ol>
      <div class="toolbar"><button class="btn small secondary" id="refresh">↻ ${esc(t('Aggiorna'))}</button><span id="shareSlot"></span></div>`;
    box.querySelector('#refresh').addEventListener('click', () => render(true));
    box.querySelector('#shareSlot').append(shareButtons(() => title));
    box.querySelectorAll('[data-off]').forEach((b) => b.addEventListener('click', () => {
      setFollow(Number(b.dataset.off));
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }));
    const here = box.querySelector('.here');
    if (here && !scrolled && follow === null) { here.scrollIntoView({ block: 'center' }); scrolled = true; }
    drawFollow();

    if (!map) {
      map = makeMap(main.querySelector('#map'));
      if (map) {
        const { bg } = lineColors(leg);
        const line = L.polyline(legPoints(leg), { color: bg, weight: 5 }).addTo(map);
        stops.forEach((s) => L.circleMarker([s.lat, s.lon], { radius: 4, color: bg, fillColor: '#fff', fillOpacity: 1 }).addTo(map).bindTooltip(s.name));
        map.fitBounds(line.getBounds(), { padding: [20, 20] });
      }
    }
  };

  const render = async (force) => {
    try {
      const it = await api.trip(tripId, { signal: signal(), force });
      offline.save(`trip:${tripId}`, it);
      draw(it, null);
    } catch (e) {
      if (isAbort(e)) return;
      const saved = offline.load(`trip:${tripId}`);
      if (saved) draw(saved.data, saved.at);
      else box.innerHTML = errorBox(e);
    }
  };
  render();
  keepAwake();
  let ticks = 0;
  // Ogni 30 s se si sta seguendo la corsa, altrimenti ogni minuto.
  every(30000, () => { ticks++; if (follow !== null || ticks % 2 === 0) render(); });
  view.timers.push(setInterval(drawFollow, 15000));
}

// ---------------------------------------------------------------- LINEA

function viewLine(tripId) {
  document.title = `${t('Linea')} – Move Italia`;
  main.innerHTML = `<section class="card" id="lineBox">${loading()}</section>
    <section class="card map-card"><div class="map" id="map"></div></section>`;
  const box = main.querySelector('#lineBox');
  let map = null;
  let vehLayer = null;
  let trips = new Map();
  let gps = [];
  let attr = { current: [] };
  let leg = null;
  let stops = [];
  let bbox = null;

  const sameLine = (seg) => (seg.trips || []).some((tr) => (tr.displayName || tr.routeShortName) === lineName(leg))
    && (!seg.routeColor || !leg.routeColor || seg.routeColor.toLowerCase() === leg.routeColor.toLowerCase());

  const current = () => fuse(trips, gps, clock()).filter((v) => v.tripId);

  const drawList = (list) => {
    const pos = new Map();
    stops.forEach((s, i) => { if (!pos.has(s.name)) pos.set(s.name, i); });
    const at = stops.map(() => []);
    for (const v of list) {
      const e = v.est;
      if (!e || !e.seg) continue;
      const seg = e.seg.seg;
      const a = pos.get(e.moving ? seg.from.name : e.stopName);
      const b = pos.get(seg.to.name);
      if (a === undefined) continue;
      at[a].push({ source: v.source, down: b === undefined ? true : b > a, moving: e.moving });
    }
    box.querySelector('#lineStops').innerHTML = stops.map((s, i) => `<li>
        <a class="tl-name" href="${stopHref({ id: s.parentId || s.stopId || '', name: s.name })}">${esc(s.name)}</a>
        <span class="veh-list">${at[i].map((v) => `<span class="veh-pill ${v.source}" title="${esc(v.source === 'gps' ? t('posizione GPS') : v.source === 'rt' ? t('tempo reale') : t('stimato'))}${v.moving ? '' : ` · ${esc(t('in fermata'))}`}">${v.moving ? (v.down ? '↓' : '↑') : '■'}</span>`).join('')}</span>
      </li>`).join('');
    const c = { gps: 0, rt: 0, sched: 0 };
    list.forEach((v) => { c[v.source]++; });
    box.querySelector('#lineCount').textContent = list.length
      ? `${tn(list.length, '1 mezzo in viaggio', '{n} mezzi in viaggio')}: ${[c.gps ? `${c.gps} GPS` : '', c.rt ? `${c.rt} ${t('tempo reale')}` : '', c.sched ? `${c.sched} ${t('stimati')}` : ''].filter(Boolean).join(', ')}`
      : t('Nessun mezzo in viaggio in questo momento');
  };

  const tick = () => {
    if (!leg) return;
    const list = current();
    if (vehLayer) vehLayer.update(list);
    drawList(list);
  };

  const loadVehicles = async () => {
    if (!leg) return;
    const tNow = clock();
    try {
      const res = await api.tripsInBox(`${bbox[0]},${bbox[1]}`, `${bbox[2]},${bbox[3]}`, 14,
        new Date(tNow - 10 * 60000).toISOString(), new Date(tNow + 3 * 60000).toISOString(), { signal: signal() });
      trips = buildTrips((res || []).filter(sameLine));
      tick();
    } catch (e) {
      if (!isAbort(e)) box.querySelector('#lineCount').textContent = e.message;
    }
  };

  const loadGps = async () => {
    if (!bbox || !gpsEnabled(bbox)) return;
    try { gps = await fetchGps(bbox.map((x) => x.toFixed(4)), signal()); if (map) attr = syncAttribution(map, gps, attr); tick(); } catch { /* ignora */ }
  };

  const init = async () => {
    try {
      const it = await api.trip(tripId, { signal: signal() });
      leg = (it.legs || []).find((l) => isTransit(l.mode)) || it.legs[0];
      stops = [leg.from, ...(leg.intermediateStops || []), leg.to];
      const pts = legPoints(leg);
      const lats = pts.map((p) => p[0]); const lons = pts.map((p) => p[1]);
      bbox = [Math.min(...lats) - 0.01, Math.min(...lons) - 0.01, Math.max(...lats) + 0.01, Math.max(...lons) + 0.01];
      const dest = leg.headsign || leg.to.name;
      document.title = `${t('Linea')} ${lineName(leg)} – Move Italia`;
      box.innerHTML = `<div class="head"><h1>${lineBadge(leg)} <span>${esc(leg.routeLongName || `${leg.from.name} – ${dest}`)}</span></h1></div>
        <p class="muted">${esc([leg.agencyName, modeLabel(leg.mode)].filter(Boolean).join(' · '))}</p>
        <p><b id="lineCount">${esc(t('Caricamento…'))}</b></p>
        <p class="hint">${esc(t('Fermate nella direzione verso {d}. ↓ ↑ = mezzo in viaggio in questa direzione o in quella opposta, ■ = fermo in fermata.', { d: dest }))}</p>
        <p class="legend-inline">${gpsEnabled(bbox) ? '<span class="veh-pill gps">↓</span> GPS ' : ''}<span class="veh-pill rt">↓</span> ${esc(t('tempo reale'))} <span class="veh-pill sched">↓</span> ${esc(t('stimato'))}</p>
        <ol class="timeline line-stops" id="lineStops"></ol>`;
      drawList([]);
      map = makeMap(main.querySelector('#map'));
      if (map) {
        const { bg } = lineColors(leg);
        const line = L.polyline(pts, { color: bg, weight: 5, opacity: 0.8 }).addTo(map);
        stops.forEach((s) => L.circleMarker([s.lat, s.lon], { radius: 4, color: bg, fillColor: '#fff', fillOpacity: 1 }).addTo(map).bindTooltip(s.name));
        map.fitBounds(line.getBounds(), { padding: [20, 20] });
        map.createPane('vehicles').style.zIndex = 650;
        vehLayer = new VehicleLayer(map, {
          pane: 'vehicles',
          tooltip: (v) => `${esc(v.label)} · ${esc(v.source === 'gps' ? t('posizione GPS') : v.source === 'rt' ? t('tempo reale') : t('stimato'))}`,
          onClick: (v) => { if (v.tripId) location.hash = `#/corsa/${encodeURIComponent(v.tripId)}`; },
        });
        view.cleanup.push(() => vehLayer.destroy());
      }
      await syncClock();
      loadVehicles();
      loadGps();
    } catch (e) {
      if (!isAbort(e)) box.innerHTML = errorBox(e);
    }
  };
  init();
  view.timers.push(setInterval(() => { if (document.visibilityState === 'visible') tick(); }, 1000));
  every(30000, loadVehicles);
  every(15000, loadGps);
}

// ---------------------------------------------------------------- PERCORSO

function parseJson(raw) {
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

const GROUP_LABEL = { treni: 'Treni', bus: 'Bus e pullman', metro: 'Tram e metro', battelli: 'Battelli', impianti: 'Funivie e funicolari' };
const DEFAULT_OPTS = { maxTransfers: null, groups: Object.keys(GROUP_LABEL), wheelchair: false, maxWalkMin: null };

function viewPlan(params) {
  document.title = `${t('Percorso')} – Move Italia`;
  const opts = { ...DEFAULT_OPTS, ...(parseJson(params.get('o')) || store.get('percorso-opzioni', {})) };
  main.innerHTML = `
    <section class="page-head"><h1>${esc(t('Calcola percorso'))}</h1><p>${esc(t('Da fermate, indirizzi o dalla tua posizione'))}</p></section>
    <section class="card">
      <form id="planForm" class="plan-form">
        <div id="from"></div>
        <button type="button" class="icon-btn swap" id="swap" title="${esc(t('Inverti partenza e arrivo'))}" aria-label="${esc(t('Inverti partenza e arrivo'))}">⇅</button>
        <div id="to"></div>
        <div class="row-inline">
          <select id="arriveBy" aria-label="${esc(t('Tipo di orario'))}">
            <option value="0">${esc(t('Partenza alle'))}</option>
            <option value="1">${esc(t('Arrivo entro le'))}</option>
          </select>
          <input type="datetime-local" id="when" aria-label="${esc(t('Data e ora'))}">
        </div>
        <details class="opts" id="opts">
          <summary>${esc(t('Opzioni'))} <small class="muted" id="optsSummary"></small></summary>
          <div class="opts-grid">
            <label>${esc(t('Cambi'))}
              <select id="oTransfers">
                <option value="">${esc(t('Qualsiasi'))}</option>
                <option value="0">${esc(t('Solo diretti'))}</option>
                <option value="1">${esc(t('Al massimo 1'))}</option>
                <option value="2">${esc(t('Al massimo 2'))}</option>
              </select>
            </label>
            <label>${esc(t('A piedi al massimo'))}
              <select id="oWalk">
                <option value="">${esc(t('Predefinito'))}</option>
                <option value="5">5 min</option>
                <option value="10">10 min</option>
                <option value="15">15 min</option>
                <option value="25">25 min</option>
              </select>
            </label>
          </div>
          <fieldset class="opts-modes"><legend>${esc(t('Mezzi'))}</legend>
            ${Object.keys(GROUP_LABEL).map((g) => `<label class="chip"><input type="checkbox" name="g" value="${g}"> ${esc(t(GROUP_LABEL[g]))}</label>`).join('')}
          </fieldset>
          <label class="chk"><input type="checkbox" id="oWheel"> ${esc(t('Accessibile in carrozzina'))}</label>
        </details>
        <button class="btn" type="submit">${esc(t('Cerca'))}</button>
      </form>
    </section>
    <section id="results"></section>
    <section class="card map-card" id="mapCard" hidden><div class="map" id="map"></div></section>`;

  const from = placeInput(main.querySelector('#from'), { placeholder: t('Da: fermata, indirizzo, luogo'), value: parseJson(params.get('da')), allowPosition: true });
  const to = placeInput(main.querySelector('#to'), { placeholder: t('A: fermata, indirizzo, luogo'), value: parseJson(params.get('a')) });
  const when = main.querySelector('#when');
  const arriveBy = main.querySelector('#arriveBy');
  when.value = params.get('t') || localInputValue();
  arriveBy.value = params.get('arr') === '1' ? '1' : '0';

  const oT = main.querySelector('#oTransfers');
  const oW = main.querySelector('#oWalk');
  const oWh = main.querySelector('#oWheel');
  oT.value = opts.maxTransfers ?? '';
  oW.value = opts.maxWalkMin ?? '';
  oWh.checked = !!opts.wheelchair;
  main.querySelectorAll('input[name=g]').forEach((c) => { c.checked = opts.groups.includes(c.value); });
  const readOpts = () => ({
    maxTransfers: oT.value === '' ? null : Number(oT.value),
    maxWalkMin: oW.value === '' ? null : Number(oW.value),
    wheelchair: oWh.checked,
    groups: [...main.querySelectorAll('input[name=g]:checked')].map((c) => c.value),
  });
  const summarize = () => {
    const o = readOpts();
    const parts = [];
    if (o.maxTransfers !== null) parts.push(o.maxTransfers === 0 ? t('solo diretti') : tn(o.maxTransfers, 'max 1 cambio', 'max {n} cambi'));
    if (o.groups.length < Object.keys(GROUP_LABEL).length) parts.push(o.groups.map((g) => t(GROUP_LABEL[g])).join(', ') || t('nessun mezzo'));
    if (o.maxWalkMin) parts.push(t('a piedi ≤ {n} min', { n: o.maxWalkMin }));
    if (o.wheelchair) parts.push(t('accessibile'));
    main.querySelector('#optsSummary').textContent = parts.length ? `(${parts.join(' · ')})` : '';
  };
  summarize();
  main.querySelector('#opts').addEventListener('change', () => { store.set('percorso-opzioni', readOpts()); summarize(); });

  main.querySelector('#swap').addEventListener('click', () => {
    const a = from.value; from.value = to.value; to.value = a;
  });

  main.querySelector('#planForm').addEventListener('submit', (e) => {
    e.preventDefault();
    if (!from.value || !to.value) { alert(t('Scegli partenza e arrivo dai suggerimenti.')); return; }
    const o = readOpts();
    if (!o.groups.length) { alert(t('Scegli almeno un tipo di mezzo.')); return; }
    const q = new URLSearchParams({
      da: JSON.stringify(from.value), a: JSON.stringify(to.value), t: when.value, arr: arriveBy.value, o: JSON.stringify(o),
    });
    const target = `#/percorso?${q}`;
    if (location.hash === target) runPlan(); else location.hash = target;
  });

  const runPlan = async (cursor, append) => {
    const res = main.querySelector('#results');
    if (!append) res.innerHTML = `<div class="card">${loading(t('Calcolo del percorso…'))}</div>`;
    try {
      const data = await api.plan(from.value.place, to.value.place, {
        time: inputToIso(when.value),
        arriveBy: arriveBy.value === '1',
        pageCursor: cursor,
        signal: signal(),
        opts: readOpts(),
      });
      const its = (data.itineraries || []).concat(append ? [] : (data.direct || []).filter((d) => d.duration < 1800));
      if (!append) {
        res.innerHTML = '';
        const bar = h(`<div class="toolbar results-bar"><b>${esc(from.value.name)} → ${esc(to.value.name)}</b></div>`);
        bar.append(shareButtons(() => `${t('Percorso')}: ${from.value.name} → ${to.value.name}`));
        res.append(bar);
      }
      if (!its.length && !append) {
        res.insertAdjacentHTML('beforeend', `<div class="card"><p class="hint">${esc(t('Nessuna soluzione trovata. Prova un altro orario, meno vincoli nelle opzioni o un punto vicino.'))}</p></div>`);
        return;
      }
      const old = res.querySelector('.later');
      old && old.remove();
      its.forEach((it) => res.append(itineraryCard(it, { from: from.value.name, to: to.value.name })));
      if (data.nextPageCursor) {
        const btn = h(`<button class="btn secondary later">${esc(t('Soluzioni successive'))}</button>`);
        btn.addEventListener('click', () => runPlan(data.nextPageCursor, true));
        res.append(btn);
      }
      if (!append) {
        const first = res.querySelector('.itin');
        first && first.click();
      }
    } catch (e) {
      if (!isAbort(e)) res.innerHTML = `<div class="card">${errorBox(e)}</div>`;
    }
  };

  if (from.value && to.value) runPlan();
}

let planMap; let planLayer;
function showItineraryOnMap(it) {
  const card = main.querySelector('#mapCard');
  card.hidden = false;
  if (!planMap || !document.body.contains(planMap.getContainer())) {
    planMap = makeMap(main.querySelector('#map'));
    planLayer = null;
  }
  if (!planMap) return;
  planMap.invalidateSize();
  planLayer && planLayer.remove();
  planLayer = L.featureGroup().addTo(planMap);
  for (const leg of it.legs) {
    const color = isTransit(leg.mode) ? lineColors(leg).bg : '#757575';
    L.polyline(legPoints(leg), { color, weight: isTransit(leg.mode) ? 5 : 3, dashArray: isTransit(leg.mode) ? null : '4 6' }).addTo(planLayer);
  }
  const first = it.legs[0].from; const last = it.legs[it.legs.length - 1].to;
  L.circleMarker([first.lat, first.lon], { radius: 7, color: '#2e7d32', fillOpacity: 1 }).addTo(planLayer);
  L.circleMarker([last.lat, last.lon], { radius: 7, color: '#c62828', fillOpacity: 1 }).addTo(planLayer);
  planMap.fitBounds(planLayer.getBounds(), { padding: [20, 20] });
}

function placeName(p) {
  if (p.name === 'START') return t('partenza');
  if (p.name === 'END') return t('destinazione');
  return p.name;
}

function fmtMoney(amount, currency) {
  try { return new Intl.NumberFormat(locale(), { style: 'currency', currency: currency || 'EUR' }).format(amount); } catch { return `${amount} ${currency || ''}`; }
}

/** Prodotti tariffari della tratta (prima alternativa, categoria predefinita). */
function legFare(it, l, seen) {
  if (l.fareTransferIndex == null || l.effectiveFareLegIndex == null || !it.fareTransfers) return '';
  const key = `${l.fareTransferIndex}-${l.effectiveFareLegIndex}`;
  if (seen.has(key)) return '';
  seen.add(key);
  const ft = it.fareTransfers[l.fareTransferIndex];
  const alts = ft && ft.effectiveFareLegProducts && ft.effectiveFareLegProducts[l.effectiveFareLegIndex];
  const combo = alts && alts[0];
  if (!combo || !combo.length) return '';
  const def = combo.filter((p) => !p.riderCategory || p.riderCategory.isDefaultFareCategory);
  return (def.length ? def : combo).map((p) => `${esc(p.name)} ${esc(fmtMoney(p.amount, p.currency))}`).join(' + ');
}

function legLinks(it, l, seen) {
  const parts = [];
  const fare = legFare(it, l, seen);
  if (fare) parts.push(`<span>🎫 ${fare}</span>`);
  const tu = l.ticketUrls || {};
  const isApple = /iPhone|iPad|Macintosh/.test(navigator.userAgent);
  const ticket = (isApple ? tu.ios : /Android/.test(navigator.userAgent) ? tu.android : null) || tu.web;
  if (ticket) parts.push(`<a class="small-link" href="${esc(ticket)}" target="_blank" rel="noopener">${esc(t('Compra il biglietto'))} ›</a>`);
  if (l.agencyFareUrl) parts.push(`<a class="small-link" href="${esc(l.agencyFareUrl)}" target="_blank" rel="noopener">${esc(t('Tariffe'))} ›</a>`);
  return parts.length ? `<div class="leg-links">${parts.join('')}</div>` : '';
}

// ---- calendario (.ics)
function icsDate(iso) {
  return new Date(iso).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
}
function icsEsc(x) {
  return String(x).replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
}
function icsFold(line) {
  const out = [];
  let rest = line;
  while (rest.length > 74) { out.push(rest.slice(0, 74)); rest = ` ${rest.slice(74)}`; }
  out.push(rest);
  return out.join('\r\n');
}
function itineraryIcs(it, ctx) {
  const lines = it.legs.map((l) => (isTransit(l.mode)
    ? `${fmtTime(l.startTime)} ${lineName(l)} → ${l.headsign || l.to.name}: ${l.from.name} → ${l.to.name} (${fmtTime(l.endTime)})`
    : `${fmtTime(l.startTime)} ${l.mode === 'WALK' ? t('A piedi') : modeLabel(l.mode)} ${Math.max(1, Math.round(l.duration / 60))} min → ${placeName(l.to)}`));
  const first = it.legs.find((l) => isTransit(l.mode)) || it.legs[0];
  const ev = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Move Italia//IT', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH',
    'BEGIN:VEVENT',
    `UID:${it.id || Date.now()}-${icsDate(it.startTime)}@move-italia`,
    `DTSTAMP:${icsDate(new Date().toISOString())}`,
    `DTSTART:${icsDate(it.startTime)}`,
    `DTEND:${icsDate(it.endTime)}`,
    `SUMMARY:${icsEsc(`${ctx.from} → ${ctx.to}`)}`,
    `LOCATION:${icsEsc(placeName(first.from))}`,
    `DESCRIPTION:${icsEsc(`${lines.join('\n')}\n\n${t('Orari indicativi: controlla le partenze aggiornate prima di uscire.')}\n${location.href}`)}`,
    'BEGIN:VALARM', 'ACTION:DISPLAY', `DESCRIPTION:${icsEsc(`${t('Tra 15 minuti')}: ${lineName(first)} ${t('da')} ${placeName(first.from)}`)}`, 'TRIGGER:-PT15M', 'END:VALARM',
    'END:VEVENT', 'END:VCALENDAR',
  ];
  return `${ev.map(icsFold).join('\r\n')}\r\n`;
}
function downloadIcs(it, ctx) {
  const blob = new Blob([itineraryIcs(it, ctx)], { type: 'text/calendar;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `viaggio-${new Date(it.startTime).toISOString().slice(0, 10)}.ics`;
  document.body.append(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}

function itineraryCard(it, ctx = { from: '', to: '' }) {
  const mins = (l) => Math.max(1, Math.round(l.duration / 60));
  const chips = it.legs.map((l) => (isTransit(l.mode) ? lineBadge(l)
    : `<span class="walk" title="${esc(modeLabel(l.mode))}">${l.mode === 'WALK' ? '🚶' : esc(modeLabel(l.mode))} ${mins(l)}′</span>`)).join('<span class="sep">›</span>');
  const rt = it.legs.some((l) => l.realTime);
  const day = sameDay(it.startTime, Date.now()) ? '' : `${fmtDate(it.startTime)} · `;
  const transfers = it.transfers === 0 ? t('diretto') : tn(it.transfers, '1 cambio', '{n} cambi');
  const el = h(`<div class="card itin" tabindex="0">
    <div class="itin-head">
      <span class="itin-time">${esc(day)}${esc(fmtTime(it.startTime))} – ${esc(fmtTime(it.endTime))}</span>
      <span class="muted">${fmtDuration(it.duration)} · ${esc(transfers)}${rt ? ' · <span class="live">●</span>' : ''}</span>
    </div>
    <div class="chips">${chips}</div>
    <div class="legs" hidden></div>
  </div>`);
  const legsEl = el.querySelector('.legs');
  const seenFares = new Set();
  legsEl.innerHTML = alertsBox(collectAlerts(it.legs)) + it.legs.map((l) => {
    if (!isTransit(l.mode)) {
      return `<div class="leg walkleg">${esc(t('{modo} {n} min fino a', { modo: l.mode === 'WALK' ? t('A piedi') : modeLabel(l.mode), n: mins(l) }))}${l.distance ? ` (${fmtDistance(l.distance)})` : ''} <b>${esc(placeName(l.to))}</b></div>`;
    }
    const n = (l.intermediateStops || []).length;
    return `<div class="leg">
      <div class="leg-line">${lineBadge(l)} <span>→ ${esc(l.headsign || l.to.name)}</span>
        ${l.tripId ? `<a class="small-link" href="#/corsa/${encodeURIComponent(l.tripId)}?da=${encodeURIComponent(l.from.stopId || '')}">${esc(t('corsa'))} ›</a>` : ''}</div>
      <div class="leg-stop">${timeCell(l.from, 'departure', { realTime: l.realTime, cancelled: l.cancelled })} <b>${esc(l.from.name)}</b> ${trackOf(l.from)}</div>
      <div class="leg-mid muted">${n ? `${esc(tn(n, '1 fermata intermedia', '{n} fermate intermedie'))} · ` : ''}${fmtDuration(l.duration)}${l.agencyName ? ` · ${esc(l.agencyName)}` : ''}</div>
      <div class="leg-stop">${timeCell(l.to, 'arrival', { realTime: l.realTime, cancelled: l.cancelled })} <b>${esc(l.to.name)}</b> ${trackOf(l.to)}</div>
      ${legLinks(it, l, seenFares)}
    </div>`;
  }).join('') + `<div class="toolbar itin-actions"><button type="button" class="btn small secondary" data-act="ics">📅 ${esc(t('Aggiungi al calendario'))}</button></div>`;
  legsEl.querySelector('[data-act=ics]').addEventListener('click', () => downloadIcs(it, ctx));
  const toggle = () => {
    const open = legsEl.hidden;
    main.querySelectorAll('.itin .legs').forEach((x) => { x.hidden = true; });
    main.querySelectorAll('.itin').forEach((x) => x.classList.remove('open'));
    legsEl.hidden = !open;
    el.classList.toggle('open', open);
    if (open) showItineraryOnMap(it);
  };
  el.addEventListener('click', (e) => { if (!e.target.closest('a, details, button')) toggle(); });
  el.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target === el) toggle(); });
  return el;
}

// ---------------------------------------------------------------- SCIOPERI

async function viewStrikes() {
  document.title = `${t('Scioperi')} – Move Italia`;
  main.innerHTML = `<section class="page-head"><h1>${esc(t('Scioperi nei trasporti'))}</h1></section>
    <section class="card">
      <p class="hint">${esc(t('Fonte: calendario della Commissione di Garanzia Scioperi (CGSSE), tramite i dati aperti di onData.'))} (<a href="https://creativecommons.org/licenses/by/4.0/deed.it" target="_blank" rel="noopener">CC BY 4.0</a>)</p>
      <input type="search" id="q" placeholder="${esc(t('Filtra per città, azienda, settore…'))}" aria-label="${esc(t('Filtra scioperi'))}">
      <div class="filters" id="filters"></div>
      <p class="muted" id="agg"></p>
    </section>
    <div id="list">${loading()}</div>`;
  const listEl = main.querySelector('#list');
  try {
    const data = await loadStrikes();
    const sectors = [...new Set(data.scioperi.map((s) => s.settore))].sort();
    const active = new Set(store.get('scioperi-settori', sectors).filter((s) => sectors.includes(s)));
    if (!active.size) sectors.forEach((s) => active.add(s));
    main.querySelector('#agg').textContent = t('Dati aggiornati al {data}', { data: new Date(data.aggiornato).toLocaleString(locale(), { timeZone: 'Europe/Rome' }) });
    const filters = main.querySelector('#filters');
    filters.innerHTML = sectors.map((s) => `<label class="chip"><input type="checkbox" value="${esc(s)}" ${active.has(s) ? 'checked' : ''}> ${esc(s)}</label>`).join('');
    const q = main.querySelector('#q');

    const render = () => {
      const text = q.value.trim().toLowerCase();
      const rows = data.scioperi.filter((s) => active.has(s.settore)
        && (!text || [s.settore, s.azienda, s.ambito, s.sindacato, s.modalita].join(' ').toLowerCase().includes(text)));
      if (!rows.length) { listEl.innerHTML = `<div class="card"><p class="hint">${esc(t('Nessuno sciopero con questi filtri.'))}</p></div>`; return; }
      const byDay = new Map();
      for (const s of rows) {
        if (!byDay.has(s.dal)) byDay.set(s.dal, []);
        byDay.get(s.dal).push(s);
      }
      const today = isoDay(0);
      const dayLabel = (d) => new Date(`${d}T12:00:00`).toLocaleDateString(locale(), { weekday: 'long', day: 'numeric', month: 'long' });
      listEl.innerHTML = [...byDay.entries()].map(([day, items]) => `
        <section class="card">
          <h2>${esc(dayLabel(day))}${day === today ? ` <span class="tag bad">${esc(t('oggi'))}</span>` : ''}</h2>
          ${items.map((s) => `<div class="strike">
            <div><b>${esc(s.azienda || s.settore)}</b> <span class="tag ${/nazional/i.test(s.ambito) ? 'bad' : 'warn'}">${esc(s.ambito)}</span></div>
            <div class="muted">${esc(s.settore)}${s.sindacato ? ` · ${esc(s.sindacato)}` : ''}${s.al !== s.dal ? ` · ${esc(t('fino al {data}', { data: new Date(`${s.al}T12:00:00`).toLocaleDateString(locale()) }))}` : ''}</div>
            ${s.modalita ? `<div>${esc(s.modalita)}</div>` : ''}
            ${s.link ? `<a class="small-link" href="${esc(s.link)}" target="_blank" rel="noopener">${esc(t('Dettaglio CGSSE'))} ›</a>` : ''}
          </div>`).join('')}
        </section>`).join('');
    };
    filters.addEventListener('change', (e) => {
      if (e.target.checked) active.add(e.target.value); else active.delete(e.target.value);
      store.set('scioperi-settori', [...active]);
      render();
    });
    q.addEventListener('input', debounce(render, 150));
    render();
  } catch (e) {
    listEl.innerHTML = `<div class="card">${errorBox(e)}</div>`;
  }
}

// ---------------------------------------------------------------- COPERTURA

const COVER = {
  rt: { color: '#2e7d32', label: 'Bus e altri mezzi con tempo reale' },
  orari: { color: '#f9a825', label: 'Bus e altri mezzi con solo orari' },
  treni: { color: '#9e9e9e', label: 'Solo treni' },
};
const regId = (n) => `reg-${n.replace(/\W+/g, '-')}`;

async function viewCoverage() {
  document.title = `${t('Copertura')} – Move Italia`;
  main.innerHTML = `<section class="page-head"><h1>${esc(t('Dove funziona'))}</h1></section>
    <section class="card">
      <p class="hint">${esc(t('Aziende di trasporto presenti in Transitous, per regione. I treni Trenitalia, con tempo reale, sono disponibili in tutta Italia.'))}</p>
      <div class="legend">${Object.values(COVER).map((c) => `<span><i style="background:${c.color}"></i>${esc(t(c.label))}</span>`).join('')}</div>
    </section>
    <section class="card map-card"><div class="map tall" id="map"></div></section>
    <div id="cov">${loading()}</div>`;
  try {
    const [cov, geo] = await Promise.all([
      fetch('data/copertura.json', { cache: 'no-cache' }).then((r) => r.json()),
      fetch('data/regioni.geojson').then((r) => r.json()),
    ]);
    const map = makeMap(main.querySelector('#map'));
    if (map) {
      const layer = L.geoJSON(geo, {
        style: (f) => {
          const r = cov.regioni[f.properties.nome];
          return { color: '#ffffff', weight: 1, fillColor: COVER[r ? r.stato : 'treni'].color, fillOpacity: 0.75 };
        },
        onEachFeature: (f, l) => {
          const r = cov.regioni[f.properties.nome];
          l.bindTooltip(`<b>${esc(f.properties.nome)}</b><br>${esc(t(COVER[r ? r.stato : 'treni'].label))}${r && r.aziende.length ? `<br>${esc(r.aziende.map((a) => a.nome).join(', '))}` : ''}`, { sticky: true });
          l.on('click', () => {
            const el = document.getElementById(regId(f.properties.nome));
            el && el.scrollIntoView({ behavior: 'smooth', block: 'center' });
          });
        },
      }).addTo(map);
      map.fitBounds(layer.getBounds());
    }
    const regions = Object.entries(cov.regioni).sort((a, b) => a[0].localeCompare(b[0]));
    main.querySelector('#cov').innerHTML = `
      <section class="card">
        <h2>${esc(t('In tutta Italia'))}</h2>
        ${cov.nazionali.map((a) => `<div>${esc(a.nome)} ${a.rt ? `<span class="live">● ${esc(t('tempo reale'))}</span>` : ''}</div>`).join('')}
      </section>
      <section class="card">
        <h2>${esc(t('Per regione'))}</h2>
        ${regions.map(([nome, r]) => `<div class="cov-row" id="${regId(nome)}">
          <div><i class="dot" style="background:${COVER[r.stato].color}"></i><b>${esc(nome)}</b></div>
          <div class="muted">${r.aziende.length ? r.aziende.map((a) => `${esc(a.nome)}${a.rt ? ' <span class="live">●</span>' : ''}`).join(', ') : esc(t('nessuna azienda locale: solo treni'))}</div>
        </div>`).join('')}
        <p class="muted">${esc(t('Aggiornato al {data}. Fonte: elenco dei feed di Transitous.', { data: new Date(cov.aggiornato).toLocaleDateString(locale()) }))}
          <a href="${esc(cov.fonte)}" target="_blank" rel="noopener">feeds/it.json</a></p>
        <p class="hint">${esc(t('Manca la tua azienda? Se pubblica i dati in formato GTFS si può proporre a Transitous: ne beneficiano tutte le app.'))}
          <a href="https://github.com/ifeldr/move-italia/blob/main/docs/FEED-MANCANTI.md" target="_blank" rel="noopener">${esc(t('Elenco dei candidati'))}</a></p>
      </section>`;
  } catch (e) {
    main.querySelector('#cov').innerHTML = `<div class="card">${errorBox(e)}</div>`;
  }
}

// ---------------------------------------------------------------- DIAGNOSTICA

function viewDiag() {
  document.title = `${t('Diagnostica')} – Move Italia`;
  main.innerHTML = `<section class="page-head"><h1>${esc(t('Diagnostica'))}</h1></section>
    <section class="card">
      <p class="hint">${esc(t('Controlli rapidi per capire se il problema è del server, della rete o del browser.'))}</p>
      <table class="diag" id="diag"><tbody></tbody></table>
      <div class="toolbar">
        <button class="btn small secondary" id="again">↻ ${esc(t('Ripeti i controlli'))}</button>
        <button class="btn small secondary" id="copy">${esc(t('Copia risultato'))}</button>
        <button class="btn small secondary" id="clear">${esc(t('Svuota la cache locale'))}</button>
      </div>
    </section>`;
  const body = main.querySelector('#diag tbody');
  const rows = [];
  const row = (k, v, ok) => {
    rows.push(`${k}: ${v}`);
    body.insertAdjacentHTML('beforeend', `<tr><th>${esc(k)}</th><td class="${ok === true ? 'ok' : ok === false ? 'ko' : ''}">${ok === true ? '✓ ' : ok === false ? '✗ ' : ''}${esc(v)}</td></tr>`);
  };
  const timed = async (fn) => {
    const t0 = performance.now();
    try { const r = await fn(); return { ok: true, ms: Math.round(performance.now() - t0), r }; } catch (e) { return { ok: false, ms: Math.round(performance.now() - t0), e }; }
  };

  const run = async () => {
    body.innerHTML = '';
    rows.length = 0;
    row(t('Ora'), new Date().toISOString());
    row(t('Connessione'), navigator.onLine ? t('online') : t('offline'), navigator.onLine);
    const hl = await timed(() => api.health({ signal: signal() }));
    row(t('Server Transitous'), hl.ok ? t('raggiungibile ({ms} ms)', { ms: hl.ms }) : hl.e.message, hl.ok);
    const gc = await timed(() => api.geocode('Venezia Santa Lucia', { stopsOnly: true, signal: signal() }));
    row(t('Ricerca fermate'), gc.ok ? t('{n} risultati in {ms} ms', { n: gc.r.length, ms: gc.ms }) : gc.e.message, gc.ok && gc.r.length > 0);
    const stop = gc.ok && italyFirst(gc.r)[0];
    if (stop) {
      const st = await timed(() => api.stoptimes(stop.id, { n: 5, signal: signal(), force: true }));
      const items = st.ok ? (st.r.stopTimes || []) : [];
      row(t('Partenze ({s})', { s: stop.name }), st.ok ? t('{n} partenze, {rt} in tempo reale, {ms} ms', { n: items.length, rt: items.filter((x) => x.realTime).length, ms: st.ms }) : st.e.message, st.ok);
      if (VEHICLE_PROXY) {
        const RAIL = ['RAIL', 'HIGHSPEED_RAIL', 'LONG_DISTANCE', 'NIGHT_RAIL', 'REGIONAL_FAST_RAIL', 'REGIONAL_RAIL', 'SUBURBAN'];
        const railOf = (list) => list.filter((x) => RAIL.includes(x.mode) && !x.cancelled && onViaggiaTreno(x.displayName))
          .map((x) => ({ x, n: trainNumber(x.displayName) || trainNumber(x.tripShortName) || trainNumber(x.routeShortName) }))
          .find((r) => r.n);
        let rail = railOf(items);
        if (!rail) {
          // La fermata trovata può essere quella dei battelli: prova la stazione di Mestre.
          try {
            const ms = italyFirst(await api.geocode('Venezia Mestre', { stopsOnly: true, signal: signal() }))[0];
            if (ms) rail = railOf((await api.stoptimes(ms.id, { n: 20, signal: signal() })).stopTimes || []);
          } catch { /* nessun treno */ }
        }
        if (rail) {
          const x = rail.x;
          const desc = `${rail.n} [${[x.displayName, x.tripShortName, x.routeShortName, x.agencyName].filter(Boolean).join(' / ')}]`;
          // Chiamata diretta al proxy per vedere anche l'eventuale errore di ViaggiaTreno.
          const tr = await timed(async () => (await fetch(`${VEHICLE_PROXY.replace(/\/$/, '')}/trains?numbers=${rail.n}`, { cache: 'no-store' })).json());
          if (tr.ok && tr.r.disabled) row(t('Treni (ViaggiaTreno)'), t('disattivati nel proxy (DISABLE_TRAINS)'));
          else {
          const info = tr.ok && tr.r.trains ? tr.r.trains[rail.n] : null;
          const err = tr.ok ? (tr.r.errors && tr.r.errors[rail.n]) || t('treno non trovato su ViaggiaTreno') : tr.e.message;
          row(t('Treni (ViaggiaTreno)'), info
            ? t('{n}: ritardo {r} min, ultimo rilevamento {s}', { n: desc, r: info.ritardo, s: info.ultimo ? info.ultimo.stazione : '—' })
            : `${desc}: ${err}`, info ? true : false);
          }
        } else row(t('Treni (ViaggiaTreno)'), t('nessun treno da controllare'));
      }
    }
    const v = api.knownVersions();
    row(t('Versioni API in uso'), Object.entries(v).map(([k, x]) => `${k}=${x ? `v${x}` : '?'}`).join(', '));
    row(t('Richieste in questa sessione'), t('{r} al server, {c} dalla cache, {e} errori', { r: api.diag.requests, c: api.diag.cacheHits, e: api.diag.errors }), api.diag.errors === 0 ? true : null);
    row(t('Limite richieste'), api.isBackingOff() ? t('in pausa per troppe richieste') : t('nessun blocco'), !api.isBackingOff());
    for (const [file, label] of [['data/scioperi.json', t('Dati scioperi')], ['data/copertura.json', t('Dati copertura')]]) {
      try {
        const d = await fetch(file, { cache: 'no-cache' }).then((r) => r.json());
        const age = Math.round((Date.now() - new Date(d.aggiornato)) / 3600000);
        row(label, t('aggiornati {h} ore fa', { h: age }), age < 24 * 8);
      } catch { row(label, t('non disponibili'), false); }
    }
    const sw = 'serviceWorker' in navigator ? await navigator.serviceWorker.getRegistration() : null;
    row(t('App installabile / offline'), sw ? t('service worker attivo') : t('service worker non attivo'), !!sw);
    row(t('Mappa'), window.L ? `Leaflet ${L.version}${window.maplibregl ? ` + MapLibre ${maplibregl.getVersion ? maplibregl.getVersion() : ''}` : ''}` : t('libreria non caricata'), !!window.L);
    row(t('Mappa di base'), basemapInfo.engine ? `${basemapInfo.engine}${basemapInfo.style ? ` · ${basemapInfo.style}` : ''}${basemapInfo.error ? ` · ${basemapInfo.error}` : ''}` : t('non ancora aperta in questa sessione'), basemapInfo.engine ? !basemapInfo.error : null);
    const skew = await syncClock();
    row(t('Orologio del dispositivo'), Math.abs(skew) < 5000 ? t('corretto') : t('sfasato di {s} secondi (corretto in automatico sulla mappa)', { s: Math.round(skew / 1000) }), Math.abs(skew) < 5000 ? true : null);
    if (VEHICLE_PROXY) {
      const ph = await timed(async () => {
        const r = await fetch(`${VEHICLE_PROXY.replace(/\/$/, '')}/health`, { cache: 'no-store' });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const j = await r.json().catch(() => null);
        if (!j || !Array.isArray(j.feeds)) throw new Error(t('risponde, ma non è il proxy di Move Italia'));
        return j;
      });
      row(t('Proxy GPS'), ph.ok
        ? t('{u} risponde ({n} feed attivi, {ms} ms)', { u: VEHICLE_PROXY, n: ph.r.feeds.length, ms: ph.ms })
        : `${VEHICLE_PROXY}: ${ph.e.message === 'Failed to fetch' ? t('non raggiungibile o bloccato dal browser (CORS)') : ph.e.message}. ${t('Controlla che ALLOWED_ORIGINS in wrangler.toml contenga {o}.', { o: location.origin })}`, ph.ok);
    } else {
      row(t('Proxy GPS'), t('non configurato: solo feed leggibili direttamente dal browser'));
    }
    const gp = await timed(() => fetchGps([45.40, 12.15, 45.55, 12.40], signal()));
    row(t('Mezzi GPS a Venezia/Mestre'), gp.ok ? t('{n} mezzi, {ms} ms', { n: gp.r.length, ms: gp.ms }) : gp.e.message, gp.ok && gp.r.length > 0 ? true : null);
    if (gpsStatus.sources.length) {
      const modeLabel_ = (m) => (m === 'diretto' ? t('diretto') : m === 'proxy' ? 'proxy' : t('non disponibile'));
      row(t('Fonti GPS'), gpsStatus.sources.map((x) => `${x.name}: ${modeLabel_(x.mode)}${x.ok ? `, ${x.count}` : ` ✗ ${x.error || ''}`}`).join(' · '), gpsStatus.sources.every((x) => x.ok) ? true : null);
    }
    if (Date.now() < gpsStatus.pausedUntil) row(t('Proxy GPS'), t('in pausa fino alle {ora} dopo un errore', { ora: fmtTime(new Date(gpsStatus.pausedUntil).toISOString()) }), false);
    row(t('Lingua'), lang);
    row('Browser', navigator.userAgent);
  };

  main.querySelector('#again').addEventListener('click', run);
  main.querySelector('#copy').addEventListener('click', async (e) => {
    const b = e.currentTarget;
    try { await navigator.clipboard.writeText(rows.join('\n')); b.textContent = `✓ ${t('Copiato')}`; } catch { window.prompt(t('Copia il testo:'), rows.join('\n')); }
  });
  main.querySelector('#clear').addEventListener('click', () => {
    try {
      Object.keys(localStorage).filter((k) => k.startsWith('apiv:') || k.startsWith('offline')).forEach((k) => localStorage.removeItem(k));
    } catch { /* ignora */ }
    run();
  });
  run();
}

// ---------------------------------------------------------------- INFO

function viewInfo() {
  document.title = `${t('Info')} – Move Italia`;
  const it = lang === 'it';
  main.innerHTML = `<section class="page-head"><h1>${esc(t('Informazioni'))}</h1><p>Move Italia · ${esc(t('non ufficiale'))}</p></section>
  <section class="card">
    <h2>${esc(t('Lingua'))}</h2>
    <div class="toolbar">
      <button class="btn small ${it ? '' : 'secondary'}" data-lang="it">Italiano</button>
      <button class="btn small ${it ? 'secondary' : ''}" data-lang="en">English</button>
    </div>
  </section>
  <section class="card">
    <h2>${esc(t('Stile della mappa'))}</h2>
    <select id="mapStyle" aria-label="${esc(t('Stile della mappa'))}">
      <option value="auto">${esc(t('Automatico (chiaro o scuro come il dispositivo)'))}</option>
      ${Object.entries(STYLES).map(([k, v]) => `<option value="${k}">${esc(t(v.name))}</option>`).join('')}
    </select>
    <p class="hint">${esc(t('Mappe vettoriali di OpenFreeMap: gratuite, senza registrazione e senza limiti di visualizzazioni.'))}</p>
  </section>
  <section class="card prose">
    ${it ? `<p><b>Move Italia</b> è un progetto personale, gratuito e open source per consultare partenze, corse e percorsi
    del trasporto pubblico in Italia. <b>Non è un'app ufficiale</b> di nessuna azienda di trasporto: per informazioni
    vincolanti fanno fede i canali ufficiali degli operatori.</p>` : `<p><b>Move Italia</b> is a free, open-source personal project to check departures, trips and journeys
    on public transport in Italy. <b>It is not an official app</b> of any transport company: for binding information
    always refer to the operators' official channels.</p>`}
    <h2>${esc(t('Da dove vengono i dati'))}</h2>
    <ul>
      <li>${esc(t('Orari, tempo reale e calcolo dei percorsi:'))} <a href="https://transitous.org" target="_blank" rel="noopener">Transitous</a>,
        ${esc(t('servizio comunitario basato su'))} <a href="https://github.com/motis-project/motis" target="_blank" rel="noopener">MOTIS</a>.
        ${esc(t('Elenco delle fonti e licenze:'))} <a href="https://transitous.org/sources/" target="_blank" rel="noopener">transitous.org/sources</a>.</li>
      <li>${esc(t('Mappe:'))} <a href="https://openfreemap.org" target="_blank" rel="noopener">OpenFreeMap</a>,
        ${esc(t('tile vettoriali nello schema'))} <a href="https://www.openmaptiles.org/" target="_blank" rel="noopener">© OpenMapTiles</a>,
        ${esc(t('dati'))} © <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">${esc(t('contributori di OpenStreetMap'))}</a>.</li>
      <li>${esc(t('Scioperi:'))} <a href="https://www.cgsse.it/calendario-scioperi" target="_blank" rel="noopener">${esc(t('Commissione di Garanzia Scioperi'))}</a>,
        ${esc(t('dati raccolti da'))} <a href="https://github.com/ondata/liberiamoli-tutti" target="_blank" rel="noopener">onData – Liberiamoli tutti</a>
        (<a href="https://creativecommons.org/licenses/by/4.0/deed.it" target="_blank" rel="noopener">CC BY 4.0</a>).</li>
      <li>${esc(t('Confini delle regioni:'))} <a href="https://github.com/openpolis/geojson-italy" target="_blank" rel="noopener">openpolis/geojson-italy</a>
        (<a href="https://creativecommons.org/licenses/by/4.0/deed.it" target="_blank" rel="noopener">CC BY 4.0</a>), ${esc(t('semplificati'))}.</li>
      <li>${esc(t('Elenco dei feed italiani per la pagina Copertura:'))} <a href="https://github.com/public-transport/transitous" target="_blank" rel="noopener">Transitous</a> (CC0).</li>
    </ul>
    <h2>${esc(t('Posizioni GPS dei mezzi'))}</h2>
    <p>${esc(t('Quando sono disponibili, le posizioni GPS arrivano direttamente dai feed pubblici delle aziende. Sulla mappa compare la fonte dei dati mostrati.'))}</p>
    <ul>${GPS_FEEDS.map((f) => `<li>${esc(f.name)}: <a href="${f.attributionUrl}" target="_blank" rel="noopener">${esc(f.attribution)}</a>
      ${f.license ? `(<a href="${f.licenseUrl}" target="_blank" rel="noopener">${esc(f.license)}</a>)` : `(${esc(t('licenza non indicata dall\'azienda'))})`}${f.nonCommercial ? ` – ${esc(t('solo uso non commerciale'))}` : ''}</li>`).join('')}</ul>
    <h2>${esc(t('Software e caratteri'))}</h2>
    <ul>
      <li><a href="https://leafletjs.com" target="_blank" rel="noopener">Leaflet</a> (BSD-2-Clause),
        <a href="https://maplibre.org" target="_blank" rel="noopener">MapLibre GL JS</a> (BSD-3-Clause),
        <a href="https://github.com/maplibre/maplibre-gl-leaflet" target="_blank" rel="noopener">maplibre-gl-leaflet</a> (ISC).</li>
      <li>${esc(t('Carattere'))} <a href="https://github.com/itfoundry/Poppins" target="_blank" rel="noopener">Poppins</a> (SIL Open Font License 1.1), ${esc(t('tramite'))} Fontsource.</li>
    </ul>
    <p>${esc(t('La copertura dipende dai dati che le aziende pubblicano: dove non esiste un feed in tempo reale vengono mostrati gli orari programmati (indicati come «programmato»). Il pallino verde indica i dati in tempo reale.'))}
      <a href="#/copertura">${esc(t('Vedi la copertura per regione'))}</a>.</p>
    <p>${esc(t('Se Transitous ti è utile, valuta una'))} <a href="https://transitous.org/donate/" target="_blank" rel="noopener">${esc(t('donazione'))}</a> ${esc(t('al progetto.'))}</p>
    <h2>${esc(t('Contatti'))}</h2>
    <p>${esc(t('Segnalazioni e suggerimenti:'))} <a href="https://github.com/ifeldr/move-italia/issues" target="_blank" rel="noopener">github.com/ifeldr/move-italia/issues</a>.<br>
    ${esc(t('Codice sorgente:'))} <a href="https://github.com/ifeldr/move-italia" target="_blank" rel="noopener">github.com/ifeldr/move-italia</a> (${esc(t('licenza MIT'))}).<br>
    ${esc(t('Qualcosa non funziona?'))} <a href="#/diagnostica">${esc(t('Apri la diagnostica'))}</a>.</p>
    <h2>Privacy</h2>
    <p>${esc(t('Nessuna registrazione, nessun tracciamento. Preferiti e ricerche recenti restano solo nel tuo browser. Le ricerche vengono inviate a Transitous per ottenere i risultati; la posizione viene usata solo quando la richiedi.'))}</p>
  </section>`;
  const ms = main.querySelector('#mapStyle');
  ms.value = getStyleChoice();
  ms.addEventListener('change', () => setStyleChoice(ms.value));
  main.querySelectorAll('[data-lang]').forEach((b) => b.addEventListener('click', () => {
    setLang(b.dataset.lang);
    translateStatic();
    route();
  }));
}

// ---------------------------------------------------------------- router

function route() {
  resetView();
  const raw = location.hash.replace(/^#\/?/, '');
  const [path, qs] = raw.split('?');
  const params = new URLSearchParams(qs || '');
  const parts = path.split('/').map((p) => { try { return decodeURIComponent(p); } catch { return p; } });
  const section = parts[0] || '';

  document.querySelectorAll('nav.tabs a:not(.nav-brand)').forEach((a) => {
    const target = a.getAttribute('href').replace(/^#\/?/, '');
    const on = target === section || (target === '' && ['fermata', 'corsa', 'tabellone', 'linea'].includes(section))
      || (target === 'info' && ['diagnostica', 'copertura'].includes(section));
    a.classList.toggle('active', on);
    if (on) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  });
  document.body.classList.toggle('on-map', section === 'mappa');

  const rest = parts.slice(1).join('/');
  if (section === 'fermata' && rest) viewStop(rest, params);
  else if (section === 'tabellone' && rest) viewBoard(rest, params);
  else if (section === 'corsa' && rest) viewTrip(rest, params);
  else if (section === 'linea' && rest) viewLine(rest);
  else if (section === 'percorso') viewPlan(params);
  else if (section === 'mappa') viewMap({ main, signal: signal(), addTimer: (tm) => view.timers.push(tm), makeMap });
  else if (section === 'scioperi') viewStrikes();
  else if (section === 'copertura') viewCoverage();
  else if (section === 'diagnostica') viewDiag();
  else if (section === 'info') viewInfo();
  else viewHome();
  window.scrollTo(0, 0);
}

translateStatic();
window.addEventListener('hashchange', route);
route();

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch(() => {}));
}
