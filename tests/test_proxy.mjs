// Test del proxy GPS: decodifica protobuf e risposta /vehicles con feed simulati.
// Uso: node tests/test_proxy.mjs
import assert from 'node:assert/strict';
import { decodeVehiclePositions, handle, FEEDS, _resetMemo } from '../proxy/worker.js';

// --- piccolo codificatore protobuf, solo per il test
const varint = (n) => { const out = []; while (n > 127) { out.push((n % 128) | 128); n = Math.floor(n / 128); } out.push(n); return out; };
const key = (f, w) => varint(f * 8 + w);
const bytesField = (f, arr) => [...key(f, 2), ...varint(arr.length), ...arr];
const strField = (f, s) => bytesField(f, [...new TextEncoder().encode(s)]);
const floatField = (f, x) => { const b = new Uint8Array(4); new DataView(b.buffer).setFloat32(0, x, true); return [...key(f, 5), ...b]; };
const varField = (f, n) => [...key(f, 0), ...varint(n)];

function vehicleEntity(id, tripId, lat, lon, ts, label) {
  const trip = [...strField(1, tripId), ...strField(5, 'R2')];
  const pos = [...floatField(1, lat), ...floatField(2, lon), ...floatField(3, 90)];
  const veh = [...strField(1, `bus-${id}`), ...strField(2, label)];
  const vp = [...bytesField(1, trip), ...bytesField(2, pos), ...varField(5, ts), ...bytesField(8, veh), ...strField(7, 'S1')];
  return [...strField(1, id), ...bytesField(4, vp)];
}

const nowS = Math.floor(Date.now() / 1000);
const header = [...strField(1, '2.0'), ...varField(3, nowS)];
const feed = new Uint8Array([
  ...bytesField(1, header),
  ...bytesField(2, vehicleEntity('1', 'TRIP_A', 45.4801, 12.2302, nowS - 10, '2')),
  ...bytesField(2, vehicleEntity('2', 'TRIP_B', 45.10, 12.90, nowS - 10, '7')), // fuori dal rettangolo
  ...bytesField(2, vehicleEntity('3', 'TRIP_C', 45.481, 12.231, nowS - 3600, '9')), // troppo vecchio
  ...bytesField(2, [...strField(1, '4'), ...bytesField(3, [1, 2, 3])]), // trip update: ignorato
]);

// 1. decodifica
const d = decodeVehiclePositions(feed);
assert.equal(d.headerTs, nowS);
assert.equal(d.vehicles.length, 3);
const a = d.vehicles[0];
assert.equal(a.tripId, 'TRIP_A');
assert.equal(a.routeId, 'R2');
assert.equal(a.label, '2');
assert.equal(a.vehicleId, 'bus-1');
assert.ok(Math.abs(a.lat - 45.4801) < 1e-4 && Math.abs(a.lon - 12.2302) < 1e-4);
assert.equal(a.bearing, 90);
console.log('ok decodifica');

// 2. /vehicles con fetch simulato
let calls = 0;
globalThis.fetch = async (url) => {
  calls++;
  if (String(url).includes('actv.it/aut')) return new Response(feed, { status: 200 });
  return new Response('errore', { status: 503 });
};
const req = (path, origin = 'https://ifeldr.github.io') => new Request(`https://proxy.test${path}`, { headers: { Origin: origin } });

let res = await handle(req('/vehicles?bbox=45.45,12.20,45.50,12.26'));
assert.equal(res.status, 200);
assert.equal(res.headers.get('Access-Control-Allow-Origin'), 'https://ifeldr.github.io');
let body = await res.json();
assert.deepEqual(body.vehicles.map((v) => v.tripId), ['TRIP_A']);
assert.equal(body.vehicles[0].src, 'actv-bus');
const actv = body.sources.find((s) => s.id === 'actv-bus');
assert.ok(actv.ok && actv.count === 1);
const nav = body.sources.find((s) => s.id === 'actv-nav');
assert.ok(nav && !nav.ok, 'un feed in errore non blocca gli altri');
assert.ok(!body.sources.some((s) => s.id === 'gtt'), 'feed fuori zona non scaricati');
console.log('ok /vehicles');

// 3. cache: una seconda richiesta non riscarica
const before = calls;
await (await handle(req('/vehicles?bbox=45.45,12.20,45.50,12.26'))).json();
assert.equal(calls - before, 0, 'entro 10 secondi i feed (anche quelli in errore) non vengono riscaricati');
console.log('ok cache');

// 4. validazione e limiti
assert.equal((await handle(req('/vehicles?bbox=1,2'))).status, 400);
body = await (await handle(req('/vehicles?bbox=36,6,47,19'))).json();
assert.equal(body.vehicles.length, 0);
assert.equal((await handle(req('/health'))).status, 200);
assert.equal((await handle(new Request('https://proxy.test/vehicles', { method: 'OPTIONS' }))).status, 204);
assert.equal(FEEDS.length >= 5, true);
console.log('ok limiti');

// 5. cache condivisa (Cache API di Cloudflare simulata): un'altra istanza non riscarica né ridecodifica
const store = new Map();
globalThis.caches = { default: {
  match: async (k) => (store.has(k) ? new Response(store.get(k)) : undefined),
  put: async (k, r) => { store.set(k, await r.text()); },
} };
_resetMemo();
await (await handle(req('/vehicles?bbox=45.45,12.20,45.50,12.26&feeds=actv-bus'))).json();
assert.ok(store.size >= 1, 'feed decodificato salvato nella cache condivisa');
_resetMemo(); // nuova istanza del worker
const fetchBefore = calls;
body = await (await handle(req('/vehicles?bbox=45.45,12.20,45.50,12.26&feeds=actv-bus'))).json();
assert.equal(calls, fetchBefore, 'servito dalla cache condivisa senza scaricare');
assert.deepEqual(body.vehicles.map((v) => v.tripId), ['TRIP_A']);
assert.deepEqual(body.sources.map((s) => s.id), ['actv-bus'], 'parametro feeds rispettato');
console.log('ok cache condivisa');

// 6. treni (ViaggiaTreno simulato)
delete globalThis.caches;
_resetMemo();
const { romeMidnight, parseLookup } = await import('../proxy/treni.js');
const mid = romeMidnight(Date.UTC(2026, 11, 2, 10, 0));
assert.equal(new Date(mid).toISOString(), '2026-12-01T23:00:00.000Z', 'mezzanotte di Roma in inverno');
assert.equal(new Date(romeMidnight(Date.UTC(2026, 6, 2, 10, 0))).toISOString(), '2026-07-01T22:00:00.000Z', 'mezzanotte di Roma in estate');
assert.deepEqual(parseLookup('2215 - VENEZIA S. LUCIA|2215-S02593-1764630000000\n').map((x) => [x.numero, x.origine, x.data]), [['2215', 'S02593', 1764630000000]]);
assert.equal(parseLookup('2215 - VENEZIA S. LUCIA|2215-S02593')[0].origine, 'S02593', 'data mancante: usa la mezzanotte');

let vtCalls = 0;
globalThis.fetch = async (url) => {
  url = String(url);
  vtCalls++;
  if (url.includes('cercaNumeroTrenoTrenoAutocomplete/2215')) return new Response('2215 - VENEZIA S. LUCIA|2215-S02593-1764630000000\n');
  if (url.includes('cercaNumeroTrenoTrenoAutocomplete/9999')) return new Response('');
  if (url.includes('andamentoTreno/S02593/2215/1764630000000')) {
    return new Response(JSON.stringify({
      numeroTreno: 2215, categoria: 'REG', origine: 'VENEZIA S. LUCIA', destinazione: 'TRIESTE C.LE', ritardo: 7,
      stazioneUltimoRilevamento: 'MESTRE', oraUltimoRilevamento: 1764670000000, nonPartito: false, arrivato: false, provvedimento: 0,
      fermate: [{ id: 'S02593', stazione: 'VENEZIA S. LUCIA', programmata: 1764669000000, partenzaReale: 1764669420000, binarioEffettivoPartenzaDescrizione: '5' }],
    }));
  }
  return new Response('errore', { status: 500 });
};
body = await (await handle(req('/trains?numbers=2215,9999,abc,2215'))).json();
assert.equal(body.trains['2215'].ritardo, 7);
assert.equal(body.trains['2215'].ultimo.stazione, 'MESTRE');
assert.equal(body.trains['2215'].fermate[0].binario, '5');
assert.equal(body.trains['9999'], null, 'treno non trovato');
assert.ok(!('abc' in body.trains), 'numeri non validi ignorati');
const vtBefore = vtCalls;
await (await handle(req('/trains?numbers=2215'))).json();
assert.equal(vtCalls, vtBefore, 'secondo accesso dalla cache');
const off = await (await handle(req('/trains?numbers=2215'), { DISABLE_TRAINS: '1' })).json();
assert.equal(off.disabled, true, 'treni disattivabili');
console.log('ok treni');
console.log('Tutti i test del proxy superati');
