// Elenco dei feed GPS e decodifica GTFS-RT (VehiclePositions).
// Modulo condiviso: lo usano sia il proxy (worker.js, server.mjs) sia il browser (js/vehicles.js),
// che legge direttamente i feed delle aziende che lo permettono (CORS).

// Feed elencati in Transitland Atlas, con licenza e attribuzione richiesta.
// license: null = l'azienda non dichiara una licenza per il feed in tempo reale (vedi docs/LICENZE.md).
// nonCommercial: l'azienda vieta l'uso commerciale senza autorizzazione.
export const FEEDS = [
  {
    id: 'actv-bus', name: 'ACTV bus (Venezia)', url: 'https://tpl.actv.it/aut/GTFSRT/vehiclePositions', bbox: [45.15, 11.95, 45.70, 12.65],
    license: null, licenseUrl: null, attribution: 'Dati: ACTV S.p.A.', attributionUrl: 'https://actv.avmspa.it',
  },
  {
    id: 'actv-nav', name: 'ACTV navigazione (Venezia)', url: 'https://tpl.actv.it/nav/GTFSRT/vehiclePositions', bbox: [45.15, 12.05, 45.60, 12.65],
    license: null, licenseUrl: null, attribution: 'Dati: ACTV S.p.A.', attributionUrl: 'https://actv.avmspa.it',
  },
  {
    id: 'gtt', name: 'GTT (Torino)', url: 'https://percorsieorari.gtt.to.it/das_gtfsrt/vehicle_position.aspx', bbox: [44.80, 7.30, 45.35, 8.00],
    license: 'CC BY 4.0', licenseUrl: 'http://aperto.comune.torino.it/dataset/feed-gtfs-real-time-trasporti-gtt',
    attribution: 'Data source: GTT S.p.A. – Gruppo Torinese Trasporti', attributionUrl: 'https://www.gtt.to.it',
    nonCommercial: true,
  },
  {
    id: 'roma', name: 'Roma Mobilità (ATAC e altri)', url: 'https://romamobilita.it/sites/default/files/rome_rtgtfs_vehicle_positions_feed.pb', bbox: [41.55, 12.15, 42.20, 12.95],
    license: 'CC BY 3.0 IT', licenseUrl: 'https://romamobilita.it/it/tecnologie/open-data',
    attribution: 'Dati: Roma Servizi per la Mobilità', attributionUrl: 'https://romamobilita.it',
  },
  {
    id: 'tep', name: 'TEP (Parma)', url: 'https://temporeale.cl.tep.pr.it/temporeale/vehicle_positions.pb', bbox: [44.55, 9.95, 45.05, 10.65],
    license: 'CC BY 4.0', licenseUrl: 'https://temporeale.cl.tep.pr.it/',
    attribution: 'Dati: TEP S.p.A.', attributionUrl: 'https://www.tep.pr.it',
  },
  {
    id: 'toscana', name: 'Autolinee Toscane (linee regionali)', url: 'https://regionetoscana.smartregion.toscana.it/mobility/artifacts/gtfs-rt/vehicle-positions', bbox: [42.20, 9.60, 44.50, 12.40],
    license: 'CC BY 4.0', licenseUrl: 'https://dati.toscana.it/dataset/rt-oraritr',
    attribution: 'Dati: Regione Toscana – dati.toscana.it', attributionUrl: 'https://dati.toscana.it/',
  },
];

export const MAX_AGE_S = 300; // posizioni più vecchie di 5 minuti vengono scartate
export const UA = 'move-italia-proxy/1.0 (+https://github.com/ifeldr/move-italia)';

// ------------------------------------------------------------------ decodifica protobuf minima

class Reader {
  constructor(buf) {
    this.b = buf;
    this.v = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    this.p = 0;
  }

  get done() { return this.p >= this.b.length; }

  varint() {
    let r = 0; let mul = 1; let byte;
    do {
      if (this.p >= this.b.length) throw new Error('varint troncato');
      byte = this.b[this.p++];
      r += (byte & 0x7f) * mul;
      mul *= 128;
    } while (byte & 0x80);
    return r;
  }

  bytes() {
    const n = this.varint();
    const s = this.b.subarray(this.p, this.p + n);
    this.p += n;
    return s;
  }

  float() { const f = this.v.getFloat32(this.p, true); this.p += 4; return f; }

  double() { const f = this.v.getFloat64(this.p, true); this.p += 8; return f; }

  skip(wire) {
    if (wire === 0) this.varint();
    else if (wire === 1) this.p += 8;
    else if (wire === 2) { const n = this.varint(); this.p += n; } // non "this.p += this.varint()": p verrebbe letto prima
    else if (wire === 5) this.p += 4;
    else throw new Error(`wire type ${wire} non gestito`);
  }

  *fields() {
    while (!this.done) {
      const key = this.varint();
      yield [Math.floor(key / 8), key & 7];
    }
  }
}

const td = new TextDecoder();
const str = (r) => td.decode(r.bytes());

function readMessage(buf, handlers) {
  const r = new Reader(buf);
  const out = {};
  for (const [field, wire] of r.fields()) {
    const h = handlers[field];
    if (h) h(r, out, wire); else r.skip(wire);
  }
  return out;
}

const TRIP = {
  1: (r, o) => { o.tripId = str(r); },
  2: (r, o) => { o.startTime = str(r); },
  3: (r, o) => { o.startDate = str(r); },
  5: (r, o) => { o.routeId = str(r); },
  6: (r, o) => { o.directionId = r.varint(); },
};
const VEHICLE_DESC = {
  1: (r, o) => { o.id = str(r); },
  2: (r, o) => { o.label = str(r); },
};
const POSITION = {
  1: (r, o) => { o.lat = r.float(); },
  2: (r, o) => { o.lon = r.float(); },
  3: (r, o) => { o.bearing = r.float(); },
  4: (r, o) => { o.odometer = r.double(); },
  5: (r, o) => { o.speed = r.float(); },
};
const VEHICLE_POSITION = {
  1: (r, o) => { o.trip = readMessage(r.bytes(), TRIP); },
  2: (r, o) => { o.position = readMessage(r.bytes(), POSITION); },
  3: (r, o) => { o.stopSequence = r.varint(); },
  4: (r, o) => { o.status = r.varint(); },
  5: (r, o) => { o.timestamp = r.varint(); },
  7: (r, o) => { o.stopId = str(r); },
  8: (r, o) => { o.vehicle = readMessage(r.bytes(), VEHICLE_DESC); },
};
const ENTITY = {
  1: (r, o) => { o.id = str(r); },
  2: (r, o) => { o.deleted = !!r.varint(); },
  4: (r, o) => { o.vehicle = readMessage(r.bytes(), VEHICLE_POSITION); },
};
const HEADER = { 3: (r, o) => { o.timestamp = r.varint(); } };

/** Decodifica un FeedMessage GTFS-RT tenendo solo le posizioni dei veicoli. */
export function decodeVehiclePositions(buf) {
  const r = new Reader(buf);
  let headerTs = 0;
  const vehicles = [];
  for (const [field, wire] of r.fields()) {
    if (field === 1 && wire === 2) headerTs = readMessage(r.bytes(), HEADER).timestamp || 0;
    else if (field === 2 && wire === 2) {
      const e = readMessage(r.bytes(), ENTITY);
      const v = e.vehicle;
      if (e.deleted || !v || !v.position || typeof v.position.lat !== 'number') continue;
      const p = v.position;
      if (!Number.isFinite(p.lat) || !Number.isFinite(p.lon) || (p.lat === 0 && p.lon === 0)) continue;
      vehicles.push({
        tripId: (v.trip && v.trip.tripId) || null,
        routeId: (v.trip && v.trip.routeId) || null,
        startDate: (v.trip && v.trip.startDate) || null,
        vehicleId: (v.vehicle && v.vehicle.id) || e.id || null,
        label: (v.vehicle && v.vehicle.label) || null,
        lat: Math.round(p.lat * 1e6) / 1e6,
        lon: Math.round(p.lon * 1e6) / 1e6,
        bearing: typeof p.bearing === 'number' ? Math.round(p.bearing) : null,
        speed: typeof p.speed === 'number' ? Math.round(p.speed * 10) / 10 : null,
        ts: v.timestamp || headerTs || null,
      });
    } else r.skip(wire);
  }
  return { headerTs, vehicles };
}


export const intersects = (a, b) => a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];

/** Veicoli recenti dentro il rettangolo [minLat, minLon, maxLat, maxLon]. */
export function vehiclesInBox(data, bbox, src, nowS = Date.now() / 1000) {
  const out = [];
  for (const v of (data && data.vehicles) || []) {
    if (v.ts && nowS - v.ts > MAX_AGE_S) continue;
    if (v.lat < bbox[0] || v.lat > bbox[2] || v.lon < bbox[1] || v.lon > bbox[3]) continue;
    out.push({ src, ...v });
  }
  return out;
}
