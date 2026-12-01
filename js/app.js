import * as api from './api.js';
import {
  esc, h, fmtTime, fmtDate, fmtDuration, minutesUntil, sameDay, localInputValue, inputToIso,
  distanceM, fmtDistance, legPoints, store, debounce, getPosition,
} from './util.js';
import {
  modeLabel, isTransit, lineColors, lineBadge, lineName, timeCell, trackOf, errorBox, loading,
} from './ui.js';
import { viewMap } from './map.js';

const main = document.getElementById('main');
const REFRESH_MS = 60000;

// Stato della vista corrente: tutto ciò che va fermato al cambio pagina.
let view = { ctrl: new AbortController(), timers: [], maps: [] };

function resetView() {
  view.ctrl.abort();
  view.timers.forEach(clearInterval);
  view.maps.forEach((m) => m.remove());
  view = { ctrl: new AbortController(), timers: [], maps: [] };
}

function signal() {
  return view.ctrl.signal;
}

function ignoreAbort(e) {
  if (e && e.name === 'AbortError') return true;
  return false;
}

// ---------------------------------------------------------------- mappa

function makeMap(el) {
  if (!window.L) { el.remove(); return null; }
  const map = L.map(el, { zoomControl: true, attributionControl: true });
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
  }).addTo(map);
  view.maps.push(map);
  return map;
}

// ---------------------------------------------------------------- preferiti e recenti

const favs = () => store.get('preferiti', []);
const isFav = (id) => favs().some((f) => f.id === id);

function toggleFav(stop) {
  const list = favs();
  const i = list.findIndex((f) => f.id === stop.id);
  if (i >= 0) list.splice(i, 1); else list.push(stop);
  store.set('preferiti', list);
  return i < 0;
}

function addRecent(stop) {
  const list = store.get('recenti', []).filter((r) => r.id !== stop.id);
  list.unshift(stop);
  store.set('recenti', list.slice(0, 8));
}

function stopLink(s, extra = '') {
  return `<a class="row" href="#/fermata/${encodeURIComponent(s.id)}?n=${encodeURIComponent(s.name)}">
    <span class="row-main">${esc(s.name)}</span>${extra}<span class="chev">›</span></a>`;
}

function areaOf(m) {
  const areas = (m.areas || []).filter((a) => a.name && a.name !== m.name);
  const main_ = areas.find((a) => a.matched) || areas.find((a) => a.default) || areas[0];
  return main_ ? main_.name : '';
}

/** Ordina i risultati mettendo prima quelli italiani. */
function italyFirst(list) {
  return [...list].sort((a, b) => (b.country === 'IT') - (a.country === 'IT'));
}

// ---------------------------------------------------------------- campo di ricerca con suggerimenti

function placeInput(container, { placeholder, stopsOnly, value, onPick, allowPosition }) {
  const el = h(`<div class="ac">
    <div class="ac-field">
      <input type="search" autocomplete="off" enterkeyhint="search" placeholder="${esc(placeholder)}" aria-label="${esc(placeholder)}">
      ${allowPosition ? '<button type="button" class="icon-btn" title="Usa la mia posizione" aria-label="Usa la mia posizione">◎</button>' : ''}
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
    view.ctrl.signal.addEventListener('abort', () => ctrl.abort(), { once: true });
    try {
      const res = await api.geocode(q, { stopsOnly, signal: ctrl.signal });
      show(italyFirst(res).slice(0, 8).map((m) => ({
        name: m.name,
        id: m.id,
        lat: m.lat,
        lon: m.lon,
        place: m.type === 'STOP' ? m.id : `${m.lat},${m.lon}`,
        sub: [m.type === 'STOP' ? 'Fermata' : m.type === 'ADDRESS' ? 'Indirizzo' : 'Luogo', areaOf(m)].filter(Boolean).join(' · '),
      })));
    } catch (e) {
      if (!ignoreAbort(e)) { list.innerHTML = `<li class="err">${esc(e.message)}</li>`; list.hidden = false; }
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
      input.value = 'Ricerca posizione…';
      try {
        const p = await getPosition();
        picked = { name: 'La mia posizione', place: `${p.lat},${p.lon}`, lat: p.lat, lon: p.lon };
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

// ---------------------------------------------------------------- banner scioperi

let strikesCache;
async function loadStrikes() {
  if (!strikesCache) {
    strikesCache = fetch('data/scioperi.json', { cache: 'no-cache' }).then((r) => {
      if (!r.ok) throw new Error('Dati scioperi non disponibili');
      return r.json();
    }).catch((e) => { strikesCache = null; throw e; });
  }
  return strikesCache;
}

function todayIso() {
  return new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Rome' });
}

async function strikeBanner(el) {
  try {
    const data = await loadStrikes();
    const t = todayIso();
    const oggi = data.scioperi.filter((s) => s.dal <= t && s.al >= t);
    if (!oggi.length) return;
    const naz = oggi.filter((s) => /nazional/i.test(s.ambito)).length;
    el.innerHTML = `<a class="banner" href="#/scioperi">⚠ Oggi ${oggi.length === 1 ? 'è previsto 1 sciopero' : `sono previsti ${oggi.length} scioperi`} nei trasporti${naz ? ` (${naz} nazional${naz === 1 ? 'e' : 'i'})` : ''}. Dettagli ›</a>`;
  } catch { /* nessun banner */ }
}

// ---------------------------------------------------------------- HOME

function viewHome() {
  document.title = 'Move Italia – orari e partenze';
  main.innerHTML = `
    <div id="strike"></div>
    <section class="card">
      <h1>Partenze in tempo reale</h1>
      <p class="hint">Cerca una fermata, una stazione o un approdo in tutta Italia.</p>
      <div id="search"></div>
      <button class="btn secondary" id="near">◎ Fermate vicino a me</button>
      <div id="nearList"></div>
    </section>
    <section class="card" id="favBox"></section>
    <section class="card" id="recBox"></section>`;

  strikeBanner(main.querySelector('#strike'));
  placeInput(main.querySelector('#search'), {
    placeholder: 'Es. Venezia Mestre, Duomo, Termini…',
    stopsOnly: true,
    onPick: (p) => { location.hash = `#/fermata/${encodeURIComponent(p.id)}?n=${encodeURIComponent(p.name)}`; },
  }).focus();

  const fav = favs();
  main.querySelector('#favBox').innerHTML = `<h2>Preferiti</h2>${fav.length
    ? `<div class="list">${fav.map((s) => stopLink(s)).join('')}</div>`
    : '<p class="hint">Apri una fermata e tocca ☆ per aggiungerla qui.</p>'}`;

  const rec = store.get('recenti', []).filter((r) => !isFav(r.id));
  const recBox = main.querySelector('#recBox');
  if (rec.length) recBox.innerHTML = `<h2>Recenti</h2><div class="list">${rec.map((s) => stopLink(s)).join('')}</div>`;
  else recBox.remove();

  main.querySelector('#near').addEventListener('click', () => nearby(main.querySelector('#nearList')));
}

async function nearby(box) {
  box.innerHTML = loading('Ricerca della posizione…');
  try {
    const me = await getPosition();
    box.innerHTML = loading('Ricerca fermate vicine…');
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
      : '<p class="hint">Nessuna fermata trovata nel raggio di circa 500 m.</p>';
  } catch (e) {
    if (!ignoreAbort(e)) box.innerHTML = errorBox(e);
  }
}

// ---------------------------------------------------------------- FERMATA

function viewStop(stopId, params) {
  let name = params.get('n') || 'Fermata';
  document.title = `${name} – Move Italia`;
  main.innerHTML = `
    <section class="card">
      <div class="head">
        <h1 id="stopName">${esc(name)}</h1>
        <button class="icon-btn star" id="fav" aria-label="Preferito">${isFav(stopId) ? '★' : '☆'}</button>
      </div>
      <div class="toolbar">
        <span class="muted" id="updated"></span>
        <a class="btn small secondary" id="toPlan" href="#/percorso">Percorso da qui</a>
        <button class="btn small secondary" id="refresh">↻ Aggiorna</button>
      </div>
      <div id="deps">${loading()}</div>
      <button class="btn secondary" id="more" hidden>Mostra altre partenze</button>
    </section>
    <section class="card map-card"><div class="map" id="map"></div></section>`;

  const depsEl = main.querySelector('#deps');
  const moreBtn = main.querySelector('#more');
  let cursor = null;
  let map = null;

  const updateHeader = (place) => {
    if (place && place.name && !params.get('n')) {
      name = place.name;
      main.querySelector('#stopName').textContent = name;
      document.title = `${name} – Move Italia`;
    }
    const from = encodeURIComponent(JSON.stringify({ name, place: stopId }));
    main.querySelector('#toPlan').href = `#/percorso?da=${from}`;
  };
  updateHeader();

  main.querySelector('#fav').addEventListener('click', (e) => {
    const added = toggleFav({ id: stopId, name });
    e.currentTarget.textContent = added ? '★' : '☆';
  });

  const rowHtml = (st) => {
    const cancelled = st.cancelled || st.tripCancelled;
    const mins = minutesUntil(st.place.departure || st.place.scheduledDeparture);
    const soon = !cancelled && mins >= 0 && mins < 60 ? `<span class="soon">${mins <= 0 ? 'ora' : `${mins} min`}</span>` : '';
    const day = sameDay(st.place.scheduledDeparture || st.place.departure, Date.now()) ? ''
      : `<span class="muted">${esc(fmtDate(st.place.scheduledDeparture || st.place.departure))}</span>`;
    return `<a class="dep${cancelled ? ' is-cancelled' : ''}" href="#/corsa/${encodeURIComponent(st.tripId)}?da=${encodeURIComponent(st.place.stopId || stopId)}">
      <div class="dep-time">${timeCell(st.place, 'departure', { realTime: st.realTime, cancelled })}${day}</div>
      <div class="dep-line">${lineBadge(st)}</div>
      <div class="dep-dest"><span class="dest">${esc(st.headsign || (st.tripTo && st.tripTo.name) || '')}</span>
        <small class="muted">${esc(st.agencyName || modeLabel(st.mode))}${st.realTime ? ' · <span class="live">● tempo reale</span>' : ' · programmato'}</small></div>
      <div class="dep-side">${soon}${trackOf(st.place)}</div>
    </a>`;
  };

  const drawMap = (place) => {
    if (map || !place || place.lat == null) return;
    map = makeMap(main.querySelector('#map'));
    if (!map) return;
    map.setView([place.lat, place.lon], 16);
    L.circleMarker([place.lat, place.lon], { radius: 9, color: '#0b5394', fillOpacity: 0.8 }).addTo(map).bindTooltip(name);
  };

  const load = async (append) => {
    try {
      const res = await api.stoptimes(stopId, { n: 20, pageCursor: append ? cursor : undefined, signal: signal() });
      const items = res.stopTimes || [];
      const place = res.place || (items[0] && items[0].place);
      updateHeader(place);
      drawMap(place);
      if (!append) addRecent({ id: stopId, name });
      cursor = res.nextPageCursor;
      const html = items.map(rowHtml).join('');
      if (append) depsEl.insertAdjacentHTML('beforeend', html);
      else depsEl.innerHTML = html || '<p class="hint">Nessuna partenza nelle prossime ore.</p>';
      moreBtn.hidden = !cursor || !items.length;
      main.querySelector('#updated').textContent = `Aggiornato alle ${fmtTime(new Date().toISOString())}`;
    } catch (e) {
      if (!ignoreAbort(e)) depsEl.innerHTML = errorBox(e);
    }
  };

  main.querySelector('#refresh').addEventListener('click', () => load(false));
  moreBtn.addEventListener('click', () => load(true));
  load(false);
  view.timers.push(setInterval(() => { if (document.visibilityState === 'visible' && window.scrollY < 400) load(false); }, REFRESH_MS));
}

// ---------------------------------------------------------------- CORSA

async function viewTrip(tripId, params) {
  const fromStop = params.get('da');
  document.title = 'Corsa – Move Italia';
  main.innerHTML = `<section class="card" id="tripBox">${loading()}</section>
    <section class="card map-card"><div class="map" id="map"></div></section>`;
  const box = main.querySelector('#tripBox');

  const render = async () => {
    try {
      const it = await api.trip(tripId, { signal: signal() });
      const leg = (it.legs || []).find((l) => isTransit(l.mode)) || it.legs[0];
      const stops = [leg.from, ...(leg.intermediateStops || []), leg.to];
      const now = Date.now();
      const dest = leg.headsign || (leg.tripTo && leg.tripTo.name) || leg.to.name;
      document.title = `${lineName(leg)} → ${dest} – Move Italia`;
      box.innerHTML = `
        <div class="head"><h1>${lineBadge(leg)} <span>→ ${esc(dest)}</span></h1></div>
        <p class="muted">${esc([leg.agencyName, modeLabel(leg.mode), leg.tripShortName && leg.tripShortName !== lineName(leg) ? `corsa ${leg.tripShortName}` : ''].filter(Boolean).join(' · '))}
          ${leg.realTime ? ' · <span class="live">● tempo reale</span>' : ' · orario programmato'}</p>
        <ol class="timeline">${stops.map((s, i) => {
          const t = s.departure || s.arrival || s.scheduledDeparture || s.scheduledArrival;
          const past = t && new Date(t).getTime() < now - 60000;
          const here = fromStop && (s.stopId === fromStop || s.parentId === fromStop);
          const kind = i === stops.length - 1 ? 'arrival' : 'departure';
          return `<li class="${past ? 'past' : ''}${here ? ' here' : ''}${s.cancelled ? ' is-cancelled' : ''}">
            <div class="tl-time">${timeCell(s, kind, { realTime: leg.realTime })}</div>
            <a class="tl-name" href="#/fermata/${encodeURIComponent(s.parentId || s.stopId || '')}?n=${encodeURIComponent(s.name)}">${esc(s.name)}</a>
            ${trackOf(s)}
          </li>`;
        }).join('')}</ol>
        <button class="btn small secondary" id="refresh">↻ Aggiorna</button>`;
      box.querySelector('#refresh').addEventListener('click', render);
      const here = box.querySelector('.here');
      if (here && !render.scrolled) { here.scrollIntoView({ block: 'center' }); render.scrolled = true; }

      if (!render.map) {
        const map = makeMap(main.querySelector('#map'));
        render.map = map;
        if (map) {
          const { bg } = lineColors(leg);
          const line = L.polyline(legPoints(leg), { color: bg, weight: 5 }).addTo(map);
          stops.forEach((s) => L.circleMarker([s.lat, s.lon], { radius: 4, color: bg, fillColor: '#fff', fillOpacity: 1 }).addTo(map).bindTooltip(s.name));
          map.fitBounds(line.getBounds(), { padding: [20, 20] });
        }
      }
    } catch (e) {
      if (!ignoreAbort(e)) box.innerHTML = errorBox(e);
    }
  };
  render();
  view.timers.push(setInterval(() => { if (document.visibilityState === 'visible') render(); }, REFRESH_MS));
}

// ---------------------------------------------------------------- PERCORSO

function parsePlace(raw) {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw);
    return v && v.name && v.place ? v : null;
  } catch { return null; }
}

function viewPlan(params) {
  document.title = 'Percorso – Move Italia';
  main.innerHTML = `
    <section class="card">
      <h1>Calcola percorso</h1>
      <form id="planForm" class="plan-form">
        <div id="from"></div>
        <button type="button" class="icon-btn swap" id="swap" title="Inverti" aria-label="Inverti partenza e arrivo">⇅</button>
        <div id="to"></div>
        <div class="row-inline">
          <select id="arriveBy" aria-label="Tipo di orario">
            <option value="0">Partenza alle</option>
            <option value="1">Arrivo entro le</option>
          </select>
          <input type="datetime-local" id="when" aria-label="Data e ora">
        </div>
        <button class="btn" type="submit">Cerca</button>
      </form>
    </section>
    <section id="results"></section>
    <section class="card map-card" id="mapCard" hidden><div class="map" id="map"></div></section>`;

  const from = placeInput(main.querySelector('#from'), { placeholder: 'Da: fermata, indirizzo, luogo', value: parsePlace(params.get('da')), allowPosition: true });
  const to = placeInput(main.querySelector('#to'), { placeholder: 'A: fermata, indirizzo, luogo', value: parsePlace(params.get('a')) });
  const when = main.querySelector('#when');
  const arriveBy = main.querySelector('#arriveBy');
  when.value = params.get('t') || localInputValue();
  arriveBy.value = params.get('arr') === '1' ? '1' : '0';

  main.querySelector('#swap').addEventListener('click', () => {
    const a = from.value; from.value = to.value; to.value = a;
  });

  main.querySelector('#planForm').addEventListener('submit', (e) => {
    e.preventDefault();
    if (!from.value || !to.value) { alert('Scegli partenza e arrivo dai suggerimenti.'); return; }
    const q = new URLSearchParams({
      da: JSON.stringify(from.value),
      a: JSON.stringify(to.value),
      t: when.value,
      arr: arriveBy.value,
    });
    const target = `#/percorso?${q}`;
    if (location.hash === target) runPlan(); else location.hash = target;
  });

  const runPlan = async (cursor, append) => {
    const res = main.querySelector('#results');
    if (!append) res.innerHTML = `<div class="card">${loading('Calcolo del percorso…')}</div>`;
    try {
      const data = await api.plan(from.value.place, to.value.place, {
        time: inputToIso(when.value),
        arriveBy: arriveBy.value === '1',
        pageCursor: cursor,
        signal: signal(),
      });
      const its = (data.itineraries || []).concat(append ? [] : (data.direct || []).filter((d) => d.duration < 1800));
      if (!append) res.innerHTML = '';
      if (!its.length && !append) {
        res.innerHTML = '<div class="card"><p class="hint">Nessuna soluzione trovata. Prova un altro orario o un punto vicino.</p></div>';
        return;
      }
      its.forEach((it) => res.append(itineraryCard(it)));
      const old = res.querySelector('.later');
      old && old.remove();
      if (data.nextPageCursor) {
        const btn = h('<button class="btn secondary later">Soluzioni successive</button>');
        btn.addEventListener('click', () => runPlan(data.nextPageCursor, true));
        res.append(btn);
      }
      if (!append) {
        const first = res.querySelector('.itin');
        first && first.click();
      }
    } catch (e) {
      if (!ignoreAbort(e)) res.innerHTML = `<div class="card">${errorBox(e)}</div>`;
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

function itineraryCard(it) {
  const chips = it.legs.map((l) => (isTransit(l.mode) ? lineBadge(l)
    : `<span class="walk" title="${esc(modeLabel(l.mode))}">${l.mode === 'WALK' ? '🚶' : esc(modeLabel(l.mode))} ${Math.max(1, Math.round(l.duration / 60))}′</span>`)).join('<span class="sep">›</span>');
  const rt = it.legs.some((l) => l.realTime);
  const day = sameDay(it.startTime, Date.now()) ? '' : `${fmtDate(it.startTime)} · `;
  const el = h(`<div class="card itin" tabindex="0">
    <div class="itin-head">
      <span class="itin-time">${esc(day)}${esc(fmtTime(it.startTime))} – ${esc(fmtTime(it.endTime))}</span>
      <span class="muted">${fmtDuration(it.duration)} · ${it.transfers === 0 ? 'diretto' : `${it.transfers} camb${it.transfers === 1 ? 'io' : 'i'}`}${rt ? ' · <span class="live">●</span>' : ''}</span>
    </div>
    <div class="chips">${chips}</div>
    <div class="legs" hidden></div>
  </div>`);
  const legsEl = el.querySelector('.legs');
  legsEl.innerHTML = it.legs.map((l) => {
    if (!isTransit(l.mode)) {
      return `<div class="leg walkleg">${l.mode === 'WALK' ? 'A piedi' : esc(modeLabel(l.mode))} ${Math.max(1, Math.round(l.duration / 60))} min${l.distance ? ` (${fmtDistance(l.distance)})` : ''} fino a <b>${esc(l.to.name === 'END' ? 'destinazione' : l.to.name)}</b></div>`;
    }
    const n = (l.intermediateStops || []).length;
    return `<div class="leg">
      <div class="leg-line">${lineBadge(l)} <span>→ ${esc(l.headsign || l.to.name)}</span>
        ${l.tripId ? `<a class="small-link" href="#/corsa/${encodeURIComponent(l.tripId)}?da=${encodeURIComponent(l.from.stopId || '')}">corsa ›</a>` : ''}</div>
      <div class="leg-stop">${timeCell(l.from, 'departure', { realTime: l.realTime, cancelled: l.cancelled })} <b>${esc(l.from.name)}</b> ${trackOf(l.from)}</div>
      <div class="leg-mid muted">${n ? `${n} ${n === 1 ? 'fermata intermedia' : 'fermate intermedie'} · ` : ''}${fmtDuration(l.duration)}${l.agencyName ? ` · ${esc(l.agencyName)}` : ''}</div>
      <div class="leg-stop">${timeCell(l.to, 'arrival', { realTime: l.realTime, cancelled: l.cancelled })} <b>${esc(l.to.name)}</b> ${trackOf(l.to)}</div>
    </div>`;
  }).join('');
  const toggle = () => {
    const open = legsEl.hidden;
    main.querySelectorAll('.itin .legs').forEach((x) => { x.hidden = true; });
    main.querySelectorAll('.itin').forEach((x) => x.classList.remove('open'));
    legsEl.hidden = !open;
    el.classList.toggle('open', open);
    if (open) showItineraryOnMap(it);
  };
  el.addEventListener('click', (e) => { if (!e.target.closest('a')) toggle(); });
  el.addEventListener('keydown', (e) => { if (e.key === 'Enter') toggle(); });
  return el;
}

// ---------------------------------------------------------------- SCIOPERI

async function viewStrikes() {
  document.title = 'Scioperi – Move Italia';
  main.innerHTML = `<section class="card">
      <h1>Scioperi nei trasporti</h1>
      <p class="hint">Fonte: calendario della Commissione di Garanzia Scioperi (CGSSE), tramite i dati aperti di onData.</p>
      <input type="search" id="q" placeholder="Filtra per città, azienda, settore…" aria-label="Filtra scioperi">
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
    main.querySelector('#agg').textContent = `Dati aggiornati al ${new Date(data.aggiornato).toLocaleString('it-IT', { timeZone: 'Europe/Rome' })}`;
    const filters = main.querySelector('#filters');
    filters.innerHTML = sectors.map((s) => `<label class="chip"><input type="checkbox" value="${esc(s)}" ${active.has(s) ? 'checked' : ''}> ${esc(s)}</label>`).join('');
    const q = main.querySelector('#q');

    const render = () => {
      const text = q.value.trim().toLowerCase();
      const rows = data.scioperi.filter((s) => active.has(s.settore)
        && (!text || [s.settore, s.azienda, s.ambito, s.sindacato, s.modalita].join(' ').toLowerCase().includes(text)));
      if (!rows.length) { listEl.innerHTML = '<div class="card"><p class="hint">Nessuno sciopero con questi filtri.</p></div>'; return; }
      const byDay = new Map();
      for (const s of rows) {
        if (!byDay.has(s.dal)) byDay.set(s.dal, []);
        byDay.get(s.dal).push(s);
      }
      const t = todayIso();
      listEl.innerHTML = [...byDay.entries()].map(([day, items]) => `
        <section class="card">
          <h2>${esc(new Date(`${day}T12:00:00`).toLocaleDateString('it-IT', { weekday: 'long', day: 'numeric', month: 'long' }))}${day === t ? ' <span class="tag bad">oggi</span>' : ''}</h2>
          ${items.map((s) => `<div class="strike">
            <div><b>${esc(s.azienda || s.settore)}</b> <span class="tag ${/nazional/i.test(s.ambito) ? 'bad' : 'warn'}">${esc(s.ambito)}</span></div>
            <div class="muted">${esc(s.settore)}${s.sindacato ? ` · ${esc(s.sindacato)}` : ''}${s.al !== s.dal ? ` · fino al ${esc(new Date(`${s.al}T12:00:00`).toLocaleDateString('it-IT'))}` : ''}</div>
            ${s.modalita ? `<div>${esc(s.modalita)}</div>` : ''}
            ${s.link ? `<a class="small-link" href="${esc(s.link)}" target="_blank" rel="noopener">Dettaglio CGSSE ›</a>` : ''}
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

// ---------------------------------------------------------------- INFO

function viewInfo() {
  document.title = 'Info – Move Italia';
  main.innerHTML = `<section class="card prose">
    <h1>Informazioni</h1>
    <p><b>Move Italia</b> è un progetto personale, gratuito e open source per consultare partenze, corse e percorsi
    del trasporto pubblico in Italia. <b>Non è un'app ufficiale</b> di nessuna azienda di trasporto: per informazioni
    vincolanti fanno fede i canali ufficiali degli operatori.</p>
    <h2>Da dove vengono i dati</h2>
    <ul>
      <li>Orari, tempo reale e calcolo dei percorsi: <a href="https://transitous.org" target="_blank" rel="noopener">Transitous</a>,
        servizio comunitario basato su <a href="https://github.com/motis-project/motis" target="_blank" rel="noopener">MOTIS</a>.
        Elenco delle fonti e licenze: <a href="https://transitous.org/sources/" target="_blank" rel="noopener">transitous.org/sources</a>.</li>
      <li>Mappe: © <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">contributori di OpenStreetMap</a>.</li>
      <li>Scioperi: <a href="https://www.cgsse.it/calendario-scioperi" target="_blank" rel="noopener">Commissione di Garanzia Scioperi</a>,
        dati raccolti da <a href="https://github.com/ondata/liberiamoli-tutti" target="_blank" rel="noopener">onData – Liberiamoli tutti</a>.</li>
    </ul>
    <p>La copertura dipende dai dati che le aziende pubblicano: dove non esiste un feed in tempo reale vengono mostrati
    gli orari programmati (indicati come «programmato»). Il pallino <span class="live">●</span> indica i dati in tempo reale.</p>
    <p>Se Transitous ti è utile, valuta una <a href="https://transitous.org/donate/" target="_blank" rel="noopener">donazione</a> al progetto.</p>
    <h2>Contatti</h2>
    <p>Segnalazioni e suggerimenti: <a href="https://github.com/ifeldr/move-italia/issues" target="_blank" rel="noopener">github.com/ifeldr/move-italia/issues</a>.<br>
    Codice sorgente: <a href="https://github.com/ifeldr/move-italia" target="_blank" rel="noopener">github.com/ifeldr/move-italia</a> (licenza MIT).</p>
    <h2>Privacy</h2>
    <p>Nessuna registrazione, nessun tracciamento. Preferiti e ricerche recenti restano solo nel tuo browser.
    Le ricerche vengono inviate a Transitous per ottenere i risultati; la posizione viene usata solo quando la richiedi.</p>
  </section>`;
}

// ---------------------------------------------------------------- router

function route() {
  resetView();
  const raw = location.hash.replace(/^#\/?/, '');
  const [path, qs] = raw.split('?');
  const params = new URLSearchParams(qs || '');
  const parts = path.split('/').map(decodeURIComponent);
  const section = parts[0] || '';

  document.querySelectorAll('nav.tabs a').forEach((a) => {
    const target = a.getAttribute('href').replace(/^#\/?/, '');
    const on = target === section || (target === '' && ['fermata', 'corsa'].includes(section));
    a.classList.toggle('active', on);
    if (on) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  });

  if (section === 'fermata' && parts[1]) viewStop(parts.slice(1).join('/'), params);
  else if (section === 'corsa' && parts[1]) viewTrip(parts.slice(1).join('/'), params);
  else if (section === 'percorso') viewPlan(params);
  else if (section === 'mappa') viewMap({ main, signal: signal(), addTimer: (t) => view.timers.push(t), makeMap });
  else if (section === 'scioperi') viewStrikes();
  else if (section === 'info') viewInfo();
  else viewHome();
  document.body.classList.toggle('on-map', section === 'mappa');
  window.scrollTo(0, 0);
}

window.addEventListener('hashchange', route);
route();

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch(() => {}));
}
