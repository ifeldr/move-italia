#!/usr/bin/env python3
"""Controllo quotidiano dell'API di Transitous.

Fa poche chiamate reali (ricerca, partenze, corsa, percorso, mezzi sulla mappa) e verifica
che le risposte abbiano i campi usati dall'app. Scrive un resoconto in Markdown
(controllo-api.md) e termina con codice 1 se qualcosa di essenziale non va.

Uso:  python scripts/controllo_api.py
      API_BASE=http://localhost:9000 python scripts/controllo_api.py   (server di prova)
"""
import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone

BASE = os.environ.get("API_BASE", "https://api.transitous.org").rstrip("/")
UA = "move-italia-controllo/1.0 (+https://github.com/ifeldr/move-italia)"
VERSIONI = [6, 5, 4, 3, 2, 1]
REPORT = "controllo-api.md"

risultati = []  # (esito, nome, dettaglio)  esito: ok | warn | ko


def chiama(path, **params):
    q = urllib.parse.urlencode({k: v for k, v in params.items() if v is not None})
    req = urllib.request.Request(f"{BASE}{path}?{q}", headers={"User-Agent": UA, "Accept": "application/json"})
    t0 = time.monotonic()
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            return r.status, json.loads(r.read().decode("utf-8")), round((time.monotonic() - t0) * 1000)
    except urllib.error.HTTPError as e:
        return e.code, None, round((time.monotonic() - t0) * 1000)
    except Exception as e:  # noqa: BLE001
        return 0, str(e), round((time.monotonic() - t0) * 1000)


def versioned(nome, **params):
    for v in VERSIONI:
        st, data, ms = chiama(f"/api/v{v}/{nome}", **params)
        if st == 404:
            continue
        return v, st, data, ms
    return None, 404, None, 0


def esito(ok, nome, dettaglio, essenziale=True):
    risultati.append(("ok" if ok else ("ko" if essenziale else "warn"), nome, dettaglio))
    return ok


def ha_campi(obj, campi):
    mancanti = [c for c in campi if not isinstance(obj, dict) or c not in obj]
    return mancanti


def main():
    # 1. ricerca fermate
    st, data, ms = chiama("/api/v1/geocode", text="Venezia Mestre", language="it", type="STOP")
    ok = st == 200 and isinstance(data, list) and data and not ha_campi(data[0], ["id", "name", "lat", "lon"])
    esito(ok, "Ricerca fermate (v1/geocode)", f"HTTP {st}, {len(data) if isinstance(data, list) else 0} risultati, {ms} ms")
    if not ok:
        return
    da = next((m for m in data if m.get("country") == "IT"), data[0])
    st2, data2, _ = chiama("/api/v1/geocode", text="Venezia Santa Lucia", language="it", type="STOP")
    a = data2[0] if st2 == 200 and isinstance(data2, list) and data2 else None

    # 2. partenze
    v, st, data, ms = versioned("stoptimes", stopId=da["id"], n=10, language="it", withAlerts="true")
    items = data.get("stopTimes") if isinstance(data, dict) else None
    ok = st == 200 and isinstance(items, list)
    if ok and items:
        manc = ha_campi(items[0], ["place", "mode", "realTime", "tripId", "headsign"]) + \
            [f"place.{c}" for c in ha_campi(items[0].get("place"), ["name", "departure", "scheduledDeparture"])]
        ok = not manc
        det = f"v{v}, {len(items)} partenze ({sum(1 for x in items if x.get('realTime'))} in tempo reale), {ms} ms" + (f", campi mancanti: {manc}" if manc else "")
    else:
        det = f"v{v}, HTTP {st}, {len(items) if isinstance(items, list) else 'nessuna'} partenze"
    esito(ok, f"Partenze da {da['name']} (stoptimes)", det)
    n_rt = sum(1 for x in (items or []) if x.get("realTime"))
    esito(n_rt > 0, f"Tempo reale presente a {da['name']}",
          f"{n_rt} partenze in tempo reale" if n_rt else "nessuna partenza in tempo reale tra le prime 10", essenziale=False)

    # 3. corsa
    if items:
        v, st, data, ms = versioned("trip", tripId=items[0]["tripId"], language="it")
        legs = data.get("legs") if isinstance(data, dict) else None
        ok = st == 200 and isinstance(legs, list) and legs and not ha_campi(legs[0], ["from", "to", "legGeometry"])
        esito(ok, "Dettaglio corsa (trip)", f"v{v}, HTTP {st}, {ms} ms")

    # 4. percorso
    if a:
        when = (datetime.now(timezone.utc) + timedelta(hours=1)).isoformat()
        v, st, data, ms = versioned("plan", fromPlace=da["id"], toPlace=a["id"], time=when, language="it", withFares="true")
        its = data.get("itineraries") if isinstance(data, dict) else None
        ok = st == 200 and isinstance(its, list) and its and not ha_campi(its[0], ["startTime", "endTime", "legs", "transfers"])
        esito(ok, f"Percorso {da['name']} → {a['name']} (plan)", f"v{v}, HTTP {st}, {len(its) if isinstance(its, list) else 0} soluzioni, {ms} ms")

    # 5. mezzi sulla mappa
    now = datetime.now(timezone.utc)
    v, st, data, ms = versioned("map/trips", min="45.47,12.20", max="45.50,12.26", zoom=14,
                                startTime=now.isoformat(), endTime=(now + timedelta(minutes=2)).isoformat())
    ok = st == 200 and isinstance(data, list) and (not data or not ha_campi(data[0], ["trips", "from", "to", "departure", "arrival", "polyline"]))
    esito(ok, "Mezzi sulla mappa (map/trips)", f"v{v}, HTTP {st}, {len(data) if isinstance(data, list) else 0} segmenti, {ms} ms")

    # 6. fermate sulla mappa
    v, st, data, ms = versioned("map/stops", min="45.47,12.20", max="45.50,12.26")
    esito(st == 200 and isinstance(data, list), "Fermate sulla mappa (map/stops)", f"v{v}, HTTP {st}, {len(data) if isinstance(data, list) else 0} fermate")

    # 7. tracciati linee (sperimentale: solo avviso)
    st, data, ms = chiama("/api/experimental/map/routes", min="45.47,12.20", max="45.50,12.26", zoom=14)
    esito(st == 200 and isinstance(data, dict) and "polylines" in data, "Tracciati linee (experimental/map/routes)",
          f"HTTP {st}", essenziale=False)


if __name__ == "__main__":
    try:
        main()
    except Exception as e:  # noqa: BLE001
        risultati.append(("ko", "Errore imprevisto nello script", repr(e)))
    simbolo = {"ok": "✅", "warn": "⚠️", "ko": "❌"}
    righe = [
        f"Controllo dell'API di Transitous ({BASE}) del {datetime.now(timezone.utc):%Y-%m-%d %H:%M} UTC",
        "",
        "| | Controllo | Dettaglio |",
        "|---|---|---|",
    ] + [f"| {simbolo[e]} | {n} | {d} |" for e, n, d in risultati]
    falliti = [r for r in risultati if r[0] == "ko"]
    righe += ["", "Se un controllo essenziale fallisce più giorni di fila, probabilmente l'API è cambiata: "
              "controllare https://transitous.org/api/ e le note di rilascio di MOTIS."]
    testo = "\n".join(righe) + "\n"
    with open(REPORT, "w", encoding="utf-8") as f:
        f.write(testo)
    print(testo)
    sys.exit(1 if falliti or not risultati else 0)
