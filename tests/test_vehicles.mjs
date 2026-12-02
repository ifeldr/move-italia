// Test della stima di posizione dei mezzi e dell'unione con il GPS.
// Uso: node tests/test_vehicles.mjs
import assert from 'node:assert/strict';
import { buildTrips, estimate, fuse, gpsProgress, gpsEtaAt, stopIndex, trainNumber, gpsForTrip } from '../js/vehicles.js';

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
assert.ok(Math.abs(main.pos[0] - 45.0) < 1e-6, `sul percorso: ${main.pos}`);
// Il GPS è di 5 s fa: il mezzo è già un po' più avanti, ma non troppo.
assert.ok(main.pos[1] > 12.007 && main.pos[1] < 12.0085, `avanzato dal GPS: ${main.pos}`);
// All'istante del GPS la posizione coincide con quella misurata.
const atFix = fuse(trips, gps, (nowS - 5) * 1000).find((v) => v.tripId === TRIP);
assert.ok(Math.abs(atFix.pos[1] - 12.007) < 2e-4, `all'istante del GPS: ${atFix.pos}`);
// Tra un aggiornamento GPS e l'altro il mezzo continua a muoversi.
const later = fuse(trips, gps, T0 + 70000).find((v) => v.tripId === TRIP);
assert.ok(later.pos[1] > main.pos[1], 'si muove anche senza nuovi dati GPS');
assert.ok(list.some((v) => v.id === 'gps:x:v9'), 'GPS senza corsa Transitous mostrato comunque');
assert.ok(!list.some((v) => v.label === '8'), 'GPS vecchio scartato');

// Senza GPS: stima con fonte "rt".
assert.equal(fuse(trips, [], T0 + 60000)[0].source, 'rt');

// --- dati nel formato reale di ACTV (tripId con underscore, route_id con suffisso, mezzi in deposito)
const actvSeg = (tripId, label, from, to) => ({ ...seg(from, to, 0, 120, 5), trips: [{ tripId, displayName: label }] });
const trips2 = buildTrips([
  actvSeg('20261202_10:00_it-ACTV_AUT_ACTV_798_23811', '4L', A, B), // stesso codice del GPS
  actvSeg('20261202_10:00_it-busone_999999', '7', A, B), // codice diverso: abbinamento per linea e vicinanza
]);
const gps2 = [
  { src: 'actv-bus', tripId: 'AUT_ACTV_798_23811', routeId: '4L_UM', vehicleId: '33773', label: '587', lat: 45.0, lon: 12.004, ts: nowS - 5 },
  { src: 'actv-bus', tripId: 'AUT_ACTV_798_22503', routeId: '7E_EN', vehicleId: '1', label: '645', lat: 45.0, lon: 12.0058, ts: nowS - 5 },
  { src: 'actv-bus', tripId: 'AUT_ACTV_798_11111', routeId: '7_UM', vehicleId: '2', label: '646', lat: 45.0, lon: 12.0062, ts: nowS - 5 },
  { src: 'actv-bus', tripId: 'AUT_ACTV_798_20023', routeId: 'T1_UM', vehicleId: '33631', label: 'TRAM_18', lat: 45.3, lon: 12.3, ts: nowS - 5 },
  { src: 'actv-bus', tripId: null, routeId: null, vehicleId: '33532', label: '14', lat: 45.486, lon: 12.272, ts: nowS - 5 }, // deposito
];
const l2 = fuse(trips2, gps2, T0 + 60000);
const byLabel = (x) => l2.find((v) => v.label === x);
assert.equal(byLabel('4L').source, 'gps', 'abbinato per codice di corsa');
assert.equal(byLabel('4L').gps.vehicleId, '33773');
assert.equal(byLabel('7').source, 'gps', 'abbinato per linea e vicinanza');
assert.equal(byLabel('7').gps.vehicleId, '2', 'non confonde la linea 7 con la 7E');
assert.ok(byLabel('T1') && byLabel('T1').tripId === null, 'mezzo non noto a Transitous: etichetta dalla linea');
assert.ok(byLabel('7E'), 'linea 7E mostrata a parte');
assert.ok(!l2.some((v) => v.gps && v.gps.vehicleId === '33532'), 'mezzi in deposito nascosti');
assert.ok(!l2.some((v) => v.label === '587' || v.label === 'TRAM_18'), 'mai il numero di flotta come etichetta');

// --- arrivi calcolati dal GPS
const stopAt = (name, id, lon, secs) => ({ name, stopId: id, lat: 45.0, lon, scheduledDeparture: iso(secs), scheduledArrival: iso(secs), departure: iso(secs), arrival: iso(secs) });
const leg = {
  mode: 'BUS', from: stopAt('A', 'a', 12.00, 0), to: stopAt('D', 'd', 12.03, 360),
  intermediateStops: [stopAt('B', 'b', 12.01, 120), stopAt('C', 'c', 12.02, 240)],
  legGeometry: { points: enc([[45, 12.0], [45, 12.03]], 6), precision: 6 },
};
// Il mezzo è a metà tra B e C (orario: 180 s) ma il GPS è delle 10:05 (300 s): 2 minuti di ritardo.
const gBus = { tripId: 'X', lat: 45.0, lon: 12.015, ts: (T0 + 300000) / 1000 };
const prog = gpsProgress(leg, gBus);
assert.ok(Math.abs(prog.delayMs - 120000) < 5000, `ritardo dal GPS: ${prog.delayMs}`);
assert.equal(gpsEtaAt(prog, stopIndex(leg, 'b'), T0 + 300000).passed, true, 'fermata B già passata');
const eC = gpsEtaAt(prog, stopIndex(leg, 'c'), T0 + 300000);
assert.ok(Math.abs(eC.eta - (T0 + 360000)) < 5000 && eC.delayMin === 2, `arrivo a C: ${new Date(eC.eta).toISOString()}`);
assert.equal(stopIndex(leg, null, 'D'), 3, 'ricerca per nome');
// Al capolinea prima dell'orario: nessun anticipo.
const early = gpsProgress(leg, { lat: 45.0, lon: 12.0, ts: (T0 - 120000) / 1000 });
assert.equal(early.delayMs, 0);
// GPS lontano dal percorso: ignorato.
assert.equal(gpsProgress(leg, { lat: 45.01, lon: 12.015, ts: T0 / 1000 }), null);
assert.ok(gpsForTrip([{ tripId: 'AUT_1', ts: T0 / 1000, lat: 0, lon: 0 }], '20261202_10:00_it_AUT_1', T0), 'corsa trovata dal codice');

// --- treni
assert.equal(trainNumber('RV 2215'), '2215');
assert.equal(trainNumber('R 5814'), '5814');
assert.equal(trainNumber('Bus'), null);
const railSeg = { ...seg(A, B, 0, 120, 5), mode: 'REGIONAL_RAIL', trips: [{ tripId: 'T-R', displayName: 'RV 2215' }], realTime: true };
const rt = buildTrips([railSeg]);
const tv = new Map([['2215', { ritardo: 1, arrivato: false, nonPartito: false, soppresso: false, ultimo: { stazione: 'A' } }]]);
const withTrain = fuse(rt, [], T0 + 90000, tv)[0];
assert.equal(withTrain.source, 'treno');
const plain = fuse(rt, [], T0 + 90000)[0];
assert.ok(withTrain.pos[1] < plain.pos[1], 'con 1 minuto di ritardo il treno è più indietro');
assert.equal(fuse(rt, [], T0 + 90000, new Map([['2215', { ritardo: 0, soppresso: true }]]))[0].source, 'rt', 'treno soppresso: nessun dato RFI');

// --- colore della linea per i mezzi GPS non abbinati
const colored = fuse(trips2, [{ src: 'actv-bus', tripId: 'Z', routeId: '4L_UM', lat: 45.3, lon: 12.3, ts: nowS - 5 }], T0 + 60000).find((v) => v.gps && v.gps.tripId === 'Z');
assert.equal(colored.routeColor, 'ff0000', 'colore preso dalla linea 4L di Transitous');
console.log('Tutti i test dei mezzi superati');
