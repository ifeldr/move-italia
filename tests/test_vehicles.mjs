// Test della stima di posizione dei mezzi e dell'unione con il GPS.
// Uso: node tests/test_vehicles.mjs
import assert from 'node:assert/strict';
import { buildTrips, estimate, fuse } from '../js/vehicles.js';

function enc(pts, prec) {
  const f = 10 ** prec;
  let out = ''; let plat = 0; let plon = 0;
  for (const [lat, lon] of pts) {
    for (const [v, prev] of [[Math.round(lat * f), plat], [Math.round(lon * f), plon]]) {
      let d = v - prev;
      d = d < 0 ? ~(d << 1) : d << 1;
      while (d >= 0x20) { out += String.fromCharCode((0x20 | (d & 0x1f)) + 63); d >>= 5; }
      out += String.fromCharCode(d + 63);
    }
    plat = Math.round(lat * f); plon = Math.round(lon * f);
  }
  return out;
}

const T0 = Date.UTC(2026, 11, 1, 10, 0, 0);
const iso = (s) => new Date(T0 + s * 1000).toISOString();
const A = { name: 'A', lat: 45.0, lon: 12.0 };
const B = { name: 'B', lat: 45.0, lon: 12.01 };
const C = { name: 'C', lat: 45.0, lon: 12.02 };
const TRIP = '20261201_10:00_it-Test_T1';
const seg = (from, to, dep, arr, prec) => ({
  trips: [{ tripId: TRIP, displayName: '5' }], routeColor: 'ff0000', mode: 'BUS', distance: 800,
  from, to, departure: iso(dep), arrival: iso(arr), scheduledDeparture: iso(dep), scheduledArrival: iso(arr),
  realTime: true, polyline: enc([[from.lat, from.lon], [to.lat, to.lon]], prec),
});

// Secondo segmento con precisione 6: deve essere riconosciuta automaticamente.
const trips = buildTrips([seg(B, C, 150, 270, 6), seg(A, B, 0, 120, 5)]);
assert.equal(trips.size, 1);
const tr = trips.get(TRIP);
assert.equal(tr.segs[0].seg.from.name, 'A', 'segmenti ordinati per orario');
assert.ok(Math.abs(tr.segs[1].pts[0][1] - 12.01) < 1e-6, 'precisione 6 riconosciuta');

// A metà tempo il mezzo è a metà tratta (profilo simmetrico).
let e = estimate(tr, T0 + 60000);
assert.ok(e.moving);
assert.ok(Math.abs(e.pos[1] - 12.005) < 1e-4, `metà tratta: ${e.pos[1]}`);

// Partenza: accelera, quindi al 10% del tempo ha fatto meno del 10% della strada.
e = estimate(tr, T0 + 12000);
assert.ok(e.pos[1] - 12.0 < 0.001 * 0.6, `partenza lenta: ${e.pos[1]}`);

// Sosta in fermata tra arrivo (120 s) e ripartenza (150 s).
e = estimate(tr, T0 + 135000);
assert.equal(e.moving, false);
assert.equal(e.stopName, 'B');
assert.ok(Math.abs(e.pos[1] - 12.01) < 1e-6);

// Dopo la fine della corsa: nessuna posizione.
assert.equal(estimate(tr, T0 + 400000), null);

// Unione con il GPS: stesso trip_id finale, posizione agganciata al percorso.
const nowS = (T0 + 60000) / 1000;
const gps = [
  { src: 'x', tripId: 'T1', lat: 45.0003, lon: 12.007, ts: nowS - 5, label: '5' }, // 33 m fuori dalla strada
  { src: 'x', tripId: 'ALTRO', vehicleId: 'v9', lat: 45.1, lon: 12.1, ts: nowS - 5, label: '9' },
  { src: 'x', tripId: 'VECCHIO', lat: 45.2, lon: 12.2, ts: nowS - 600, label: '8' },
];
const list = fuse(trips, gps, T0 + 60000);
const main = list.find((v) => v.tripId === TRIP);
assert.equal(main.source, 'gps');
assert.ok(Math.abs(main.pos[0] - 45.0) < 1e-6 && Math.abs(main.pos[1] - 12.007) < 1e-4, `agganciato: ${main.pos}`);
assert.ok(list.some((v) => v.id === 'gps:x:v9'), 'GPS senza corsa Transitous mostrato comunque');
assert.ok(!list.some((v) => v.label === '8'), 'GPS vecchio scartato');

// Senza GPS: stima con fonte "rt".
assert.equal(fuse(trips, [], T0 + 60000)[0].source, 'rt');
console.log('Tutti i test dei mezzi superati');
