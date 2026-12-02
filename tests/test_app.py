#!/usr/bin/env python3
"""Test dell'interfaccia con un browser vero e un'API Transitous simulata.

Uso:
    pip install playwright && python -m playwright install --with-deps chromium
    python tests/test_app.py

Variabili d'ambiente opzionali:
    CHROME_PATH   eseguibile di Chrome/Chromium da usare al posto di quello di Playwright
    LEAFLET_DIR   cartella con leaflet.js/leaflet.css (se la rete verso unpkg.com non è disponibile)
"""
import datetime as dt
import functools
import http.server
import json
import os
import pathlib
import sys
import threading

from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(__file__).resolve().parent.parent
PORT = 8799
BASE = f"http://localhost:{PORT}/"

# ------------------------------------------------------------------ dati simulati
NOW = dt.datetime.now(dt.timezone.utc)


def iso(minutes):
    return (NOW + dt.timedelta(minutes=minutes)).isoformat().replace("+00:00", "Z")


def place(name, sid, m, sm, lat=45.48, lon=12.23, track=None, alerts=None):
    p = {"name": name, "stopId": sid, "lat": lat, "lon": lon, "departure": iso(m), "scheduledDeparture": iso(sm),
         "arrival": iso(m), "scheduledArrival": iso(sm), "track": track, "scheduledTrack": track}
    if alerts:
        p["alerts"] = alerts
    return p


ALERT = [{"headerText": "Linea 2 deviata per lavori", "descriptionText": "La linea 2 non ferma in via Piave.",
          "effect": "DETOUR", "impactPeriod": [{"start": iso(-60), "end": iso(5000)}]}]


def stoptime(line, color, m, sm, head, rt=True, agency="ACTV", mode="BUS", alerts=None):
    return {"place": place("Mestre Centro", "it_1", m, sm, track="A", alerts=alerts), "mode": mode, "realTime": rt,
            "headsign": head, "tripTo": {"name": head}, "agencyName": agency, "routeShortName": line,
            "routeColor": color, "tripId": f"t-{line}-{m}", "cancelled": False, "tripCancelled": False}


DEPS = [stoptime("2", "ffcc00", 5, 3, "Venezia", alerts=ALERT), stoptime("2", "ffcc00", 15, 15, "Mirano"),
        stoptime("7", "1565c0", 8, 8, "Venezia"),
        stoptime("RV 2215", None, 20, 20, "Trieste", rt=False, agency="Trenitalia", mode="REGIONAL_RAIL")]


def enc(pts, prec):
    f = 10 ** prec
    out, plat, plon = "", 0, 0
    for lat, lon in pts:
        for v, prev in ((round(lat * f), plat), (round(lon * f), plon)):
            d = v - prev
            d = ~(d << 1) if d < 0 else d << 1
            while d >= 0x20:
                out += chr((0x20 | (d & 0x1F)) + 63)
                d >>= 5
            out += chr(d + 63)
        plat, plon = round(lat * f), round(lon * f)
    return out


STOPS = [place("Mestre Centro", "it_1", 5, 3), place("Via Cappuccina", "it_2", 10, 8, 45.47, 12.24),
         place("Via Piave", "it_3", 15, 13, 45.46, 12.26), place("Piazzale Roma", "it_9", 25, 23, 45.438, 12.318)]
LEG = {"mode": "BUS", "from": STOPS[0], "to": STOPS[-1], "intermediateStops": STOPS[1:-1], "duration": 1200,
       "startTime": iso(5), "endTime": iso(25), "realTime": True, "routeShortName": "2", "routeColor": "ffcc00",
       "headsign": "Venezia", "agencyName": "ACTV", "tripId": "t-2-5", "alerts": ALERT,
       "legGeometry": {"points": enc([(s["lat"], s["lon"]) for s in STOPS], 6), "precision": 6, "length": 4},
       "fareTransferIndex": 0, "effectiveFareLegIndex": 0, "ticketUrls": {"web": "https://example.org/biglietti"}}
ITIN = {"duration": 1200, "startTime": iso(5), "endTime": iso(25), "transfers": 0, "id": "x", "legs": [LEG],
        "fareTransfers": [{"effectiveFareLegProducts": [[[{"name": "Biglietto 75'", "amount": 1.5, "currency": "EUR"}]]]}]}
SEGMENTS = [{"trips": [{"tripId": "t-2-5", "displayName": "2"}], "routeColor": "ffcc00", "mode": "BUS", "distance": 900,
             "from": {"name": "Via Cappuccina", "lat": 45.47, "lon": 12.24}, "to": {"name": "Via Piave", "lat": 45.46, "lon": 12.26},
             "departure": iso(-1), "arrival": iso(2), "scheduledDeparture": iso(-1), "scheduledArrival": iso(2),
             "realTime": True, "polyline": enc([(45.47, 12.24), (45.46, 12.26)], 5)}]

# --- GTFS-RT VehiclePositions minimo, per simulare il feed di un'azienda
def _varint(n):
    out = bytearray()
    while n > 127:
        out.append((n & 127) | 128)
        n >>= 7
    out.append(n)
    return bytes(out)


def _field(num, wire, payload):
    key = _varint(num * 8 + wire)
    if wire == 2:
        return key + _varint(len(payload)) + payload
    return key + payload


def vehicle_feed(vehicles):
    import struct
    out = _field(1, 2, _field(1, 2, b"2.0") + _field(3, 0, _varint(int(NOW.timestamp()))))
    for i, (trip, lat, lon, label) in enumerate(vehicles):
        trip_msg = _field(1, 2, trip.encode())
        pos = _field(1, 5, struct.pack("<f", lat)) + _field(2, 5, struct.pack("<f", lon))
        vp = _field(1, 2, trip_msg) + _field(2, 2, pos) + _field(5, 0, _varint(int(NOW.timestamp()) - 5)) + _field(8, 2, _field(2, 2, label.encode()))
        out += _field(2, 2, _field(1, 2, str(i).encode()) + _field(4, 2, vp))
    return out


def NO_PROXY(route):
    route.fulfill(status=200, content_type="application/javascript", body="export const VEHICLE_PROXY = '';")


FEED_HOSTS = ["https://tpl.actv.it/**", "https://percorsieorari.gtt.to.it/**", "https://romamobilita.it/**",
              "https://temporeale.cl.tep.pr.it/**", "https://regionetoscana.smartregion.toscana.it/**"]

CALLS = []
STATE = {"offline": False}


def api(route):
    url = route.request.url
    CALLS.append(url)
    if STATE["offline"]:
        return route.abort()
    if "/api/v6/" in url:  # simula un server che non ha ancora la v6
        return route.fulfill(status=404, body="Not Found")
    if "geocode" in url:
        body = [{"type": "STOP", "name": "Mestre Centro", "id": "it_1", "lat": 45.48, "lon": 12.23, "country": "IT",
                 "areas": [{"name": "Venezia", "matched": True}], "score": 1, "tokens": []}]
    elif "stoptimes" in url:
        body = {"stopTimes": DEPS, "place": DEPS[0]["place"], "nextPageCursor": "n"}
    elif "/trip" in url and "map/trips" not in url:
        body = ITIN
    elif "plan" in url:
        body = {"direct": [], "itineraries": [ITIN], "nextPageCursor": ""}
    elif "map/trips" in url:
        body = SEGMENTS
    elif "map/stops" in url:
        body = [STOPS[0], STOPS[1], {"name": "Venezia Mestre", "stopId": "st_1", "lat": 45.482, "lon": 12.232, "modes": ["REGIONAL_RAIL", "BUS"]}]
    elif "map/routes" in url:
        body = {"routes": [], "polylines": [], "stops": [], "zoomFiltered": False}
    else:
        body = {}
    route.fulfill(status=200, content_type="application/json", body=json.dumps(body))


# ------------------------------------------------------------------ verifiche
FAILURES = []


def check(name, cond, detail=""):
    print(("  ok   " if cond else "  FAIL ") + name + (f" — {detail}" if detail and not cond else ""))
    if not cond:
        FAILURES.append(name)


def serve():
    class Quiet(http.server.SimpleHTTPRequestHandler):
        def log_message(self, *args):
            pass
    handler = functools.partial(Quiet, directory=str(ROOT))
    srv = http.server.ThreadingHTTPServer(("localhost", PORT), handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv


def main():
    srv = serve()
    errors = []
    with sync_playwright() as p:
        kw = {"executable_path": os.environ["CHROME_PATH"]} if os.environ.get("CHROME_PATH") else {}
        browser = p.chromium.launch(args=["--no-sandbox"], **kw)
        ctx = browser.new_context(viewport={"width": 420, "height": 900}, service_workers="block",
                                  timezone_id="Europe/Rome", locale="it-IT", accept_downloads=True)
        ctx.route("https://api.transitous.org/**", api)
        ctx.route("https://tile.openstreetmap.org/**", lambda r: r.fulfill(status=200, body=b"", content_type="image/png"))
        for host in FEED_HOSTS:  # di base i feed delle aziende "bloccano" il browser (CORS)
            ctx.route(host, lambda r: r.abort())
        # I test non dipendono dal proxy reale configurato in js/config.js.
        ctx.route("**/js/config.js", NO_PROXY)
        # Mappa di base: nei test si usa il ripiego raster (niente WebGL né tile vettoriali).
        ctx.route("https://unpkg.com/maplibre-gl@*/**", lambda r: r.abort())
        ctx.route("https://unpkg.com/@maplibre/**", lambda r: r.abort())
        leaflet = None
        if os.environ.get("LEAFLET_DIR"):
            lf = pathlib.Path(os.environ["LEAFLET_DIR"])

            def leaflet(r):
                url = r.request.url
                if "/leaflet@" not in url or "/dist/" not in url:
                    return r.abort()  # MapLibre e altro: nei test si usa il ripiego raster
                f = lf / url.split("/dist/")[1]
                if f.exists():
                    r.fulfill(status=200, body=f.read_bytes(), content_type="text/css" if f.suffix == ".css" else "application/javascript")
                else:
                    r.abort()
            ctx.route("https://unpkg.com/**", leaflet)
        pg = ctx.new_page()
        pg.on("pageerror", lambda e: errors.append(str(e)))
        pg.on("console", lambda m: m.type == "error" and "Failed to load resource" not in m.text and errors.append(m.text))

        print("Fermata")
        pg.goto(BASE + "#/fermata/it_1?n=Mestre%20Centro")
        pg.wait_for_selector(".dep")
        check("mostra le partenze", pg.locator(".dep").count() == 4)
        check("mostra l'avviso di servizio", "deviata" in pg.inner_text("#alertsBox"))
        check("chiede gli avvisi all'API", any("withAlerts=true" in c for c in CALLS))
        check("ritardo +2", "+2′" in pg.inner_text("#deps"))
        pg.click('#lineChips [data-line="2"]')
        check("filtro per linea", pg.locator(".dep").count() == 2)
        check("filtro nell'indirizzo", "linea=2" in pg.url)
        pg.click('#dirChips [data-dir="Venezia"]')
        check("filtro per direzione", pg.locator(".dep").count() == 1)
        pg.click("#fav")
        favs = json.loads(pg.evaluate("localStorage.getItem('preferiti')") or "[]")
        check("preferito con linea e direzione", favs and favs[0].get("line") == "2" and favs[0].get("dir") == "Venezia", str(favs))

        print("Home")
        pg.goto(BASE + "#/")
        pg.wait_for_selector(".fav-next .next")
        check("prossime partenze nei preferiti", "Venezia" in pg.inner_text(".fav-next"))

        print("Home: tabelloni delle stazioni vicine")
        ctx.grant_permissions(["geolocation"], origin=BASE.rstrip("/"))
        ctx.set_geolocation({"latitude": 45.481, "longitude": 12.231})
        pg.goto(BASE + "#/")
        pg.wait_for_selector("#boardsGo, .home-board", timeout=10000)
        if pg.locator("#boardsGo").count():
            pg.click("#boardsGo")  # primo uso: l'utente chiede di usare la posizione
        pg.wait_for_selector(".home-board .hb-row", timeout=10000)
        check("tabellone della stazione più vicina", "Venezia Mestre" in pg.inner_text(".home-board") and "Trieste" in pg.inner_text(".home-board"), pg.inner_text("#boards")[:120])
        check("solo i treni nel tabellone di stazione", pg.locator(".home-board .hb-row").count() == 1)
        check("menu: Home", "Home" in pg.inner_text("nav.tabs"))

        print("Tabellone")
        pg.goto(BASE + "#/tabellone/it_1?n=Mestre%20Centro")
        pg.wait_for_selector(".board-table .b-dest")
        check("righe del tabellone", pg.locator(".board-table tbody tr").count() == 4)
        check("avvisi a scorrimento", "deviata" in pg.inner_text("#bAlerts"))

        print("Corsa")
        pg.goto(BASE + "#/corsa/t-2-5?da=it_1")
        pg.wait_for_selector(".timeline li")
        check("fermate della corsa", pg.locator(".timeline li").count() == 4)
        pg.locator(".timeline [data-off]").last.click()
        pg.wait_for_selector(".follow")
        check("segui la corsa", "Piazzale Roma" in pg.inner_text(".follow"))
        check("segui nell'indirizzo", "scendi=3" in pg.url)
        pg.click("#unfollow")
        check("smetti di seguire", pg.locator(".follow").count() == 0)

        print("Linea")
        pg.goto(BASE + "#/linea/t-2-5")
        pg.wait_for_selector("#lineStops li")
        pg.wait_for_timeout(800)
        check("fermate della linea", pg.locator("#lineStops li").count() == 4)
        check("mezzo sulla linea", pg.locator("#lineStops .veh-pill.rt").count() == 1, pg.inner_text("#lineCount"))

        print("Percorso")
        pg.goto(BASE + "#/percorso")
        pg.fill("#from input", "Mestre")
        pg.click("#from .ac-list li")
        pg.fill("#to input", "Mestre")
        pg.click("#to .ac-list li")
        pg.click("#opts summary")
        pg.select_option("#oTransfers", "1")
        pg.uncheck("input[name=g][value=treni]")
        pg.check("#oWheel")
        pg.click("#planForm button[type=submit]")
        pg.wait_for_selector(".itin .legs:not([hidden])")
        q = [c for c in CALLS if "/plan" in c][-1]
        check("opzioni inviate", "maxTransfers=1" in q and "pedestrianProfile=WHEELCHAIR" in q and "RAIL" not in q, q)
        check("tariffa", "1,50" in pg.inner_text(".legs"))
        check("link biglietto", pg.locator('.leg-links a[href="https://example.org/biglietti"]').count() == 1)
        with pg.expect_download() as d:
            pg.click('[data-act="ics"]')
        ics = pathlib.Path(d.value.path()).read_text(encoding="utf-8")
        check("file calendario", ics.startswith("BEGIN:VCALENDAR") and "BEGIN:VALARM" in ics and "DTSTART:" in ics)

        print("Mappa, copertura, scioperi, diagnostica")
        pg.goto(BASE + "#/mappa")
        pg.wait_for_selector("#bigmap")
        check("pagina mappa", pg.locator(".map-chips").count() == 1)
        pg.goto(BASE + "#/copertura")
        pg.wait_for_selector(".cov-row")
        check("copertura per regione", pg.locator(".cov-row").count() == 20)
        pg.goto(BASE + "#/scioperi")
        pg.wait_for_selector("#agg:not(:empty)")
        check("pagina scioperi", "Dati aggiornati" in pg.inner_text("#agg"))
        pg.goto(BASE + "#/diagnostica")
        pg.wait_for_function("document.querySelectorAll('#diag tr').length > 8", timeout=15000)
        check("diagnostica", "raggiungibile" in pg.inner_text("#diag"))

        print("Offline")
        pg.goto(BASE + "#/fermata/it_1?n=Mestre%20Centro")
        pg.wait_for_selector(".dep")
        STATE["offline"] = True
        pg.reload()
        pg.wait_for_selector(".msg.warnbox")
        check("dati salvati senza rete", pg.locator(".dep").count() >= 1)
        STATE["offline"] = False

        print("Inglese")
        pg.goto(BASE + "#/info")
        pg.click("[data-lang=en]")
        check("menu in inglese", "Journey" in pg.inner_text("nav.tabs"))
        pg.goto(BASE + "#/fermata/it_1?n=Mestre%20Centro")
        pg.wait_for_selector(".dep")
        check("fermata in inglese", "Refresh" in pg.inner_text("main"))

        print("Mezzi con GPS (proxy simulato)")
        ctx.unroute("**/js/config.js")
        ctx.route("**/js/config.js", lambda r: r.fulfill(status=200, content_type="application/javascript",
                                                          body="export const VEHICLE_PROXY = 'https://proxy.test';"))
        now_s = NOW.timestamp()
        gps_body = {"generated": 0, "sources": [{"id": "actv-bus", "name": "ACTV bus", "ok": True, "count": 2}],
                    "vehicles": [{"src": "actv-bus", "tripId": "t-2-5", "lat": 45.466, "lon": 12.245, "ts": now_s - 5, "label": "2"},
                                 {"src": "actv-bus", "tripId": "sconosciuta", "vehicleId": "v7", "lat": 45.47, "lon": 12.25, "ts": now_s - 5, "label": "7"}]}
        proxy_calls = []

        def proxy(r):
            proxy_calls.append(r.request.url)
            r.fulfill(status=200, content_type="application/json", body=json.dumps(gps_body))
        ctx.route("https://proxy.test/**", proxy)
        pg2 = ctx.new_page()
        pg2.on("pageerror", lambda e: errors.append(str(e)))
        pg2.goto(BASE + "#/linea/t-2-5")
        pg2.wait_for_selector("#lineStops .veh-pill.gps", timeout=10000)
        check("mezzo con GPS sulla linea", pg2.locator("#lineStops .veh-pill.gps").count() == 1, pg2.inner_text("#lineCount"))
        check("conteggio GPS", "GPS" in pg2.inner_text("#lineCount"))
        pg2.evaluate("localStorage.setItem('mappa-vista', JSON.stringify({center:[45.465,12.25], zoom:14}))")
        pg2.goto(BASE + "#/mappa")
        pg2.wait_for_selector(".leaflet-marker-icon.veh.gps", timeout=10000, state="attached")
        check("mezzi GPS sulla mappa", pg2.locator(".leaflet-marker-icon.veh.gps").count() == 2)
        gps_calls = [c for c in proxy_calls if "/vehicles" in c]
        check("al proxy solo i feed non leggibili dal browser", gps_calls and "feeds=actv-bus" in gps_calls[-1], str(gps_calls[-1:]))
        pg2.goto(BASE + "#/corsa/t-2-5?da=it_1")
        pg2.wait_for_selector(".src-line .gpslive", timeout=10000)
        check("corsa: ritardo dal GPS", "GPS" in pg2.inner_text(".src-line"))
        check("corsa: fermate già passate secondo il GPS", pg2.locator(".timeline li.past").count() >= 2, str(pg2.locator(".timeline li.past").count()))
        check("corsa: arrivi previsti dal GPS", pg2.locator(".timeline .tag.gps").count() >= 1)
        # Il bus della linea 2 (t-2-5) secondo il GPS ha già lasciato Mestre Centro: sparisce dalle partenze.
        pg2.goto(BASE + "#/fermata/it_1?n=Mestre%20Centro")
        pg2.wait_for_function("document.querySelectorAll('.dep').length === 3", timeout=10000)
        check("partenze: corsa già passata secondo il GPS nascosta", pg2.locator('.dep[href*="t-2-5"]').count() == 0)
        pg2.close()

        print("GPS letto direttamente dal browser (nessun proxy)")
        ctx2 = browser.new_context(viewport={"width": 420, "height": 900}, service_workers="block", timezone_id="Europe/Rome", locale="it-IT")
        ctx2.route("https://api.transitous.org/**", api)
        ctx2.route("**/js/config.js", NO_PROXY)
        ctx2.route("https://unpkg.com/maplibre-gl@*/**", lambda r: r.abort())
        ctx2.route("https://unpkg.com/@maplibre/**", lambda r: r.abort())
        ctx2.route("https://tile.openstreetmap.org/**", lambda r: r.fulfill(status=200, body=b"", content_type="image/png"))
        if leaflet:
            ctx2.route("https://unpkg.com/**", leaflet)
        feed_bytes = vehicle_feed([("t-2-5", 45.466, 12.245, "2"), ("altra", 45.47, 12.25, "9")])
        ctx2.route("https://tpl.actv.it/aut/**", lambda r: r.fulfill(status=200, body=feed_bytes, content_type="application/x-protobuf",
                                                                    headers={"Access-Control-Allow-Origin": "*"}))
        for host in FEED_HOSTS[1:]:
            ctx2.route(host, lambda r: r.abort())
        ctx2.route("https://tpl.actv.it/nav/**", lambda r: r.abort())
        pg3 = ctx2.new_page()
        pg3.on("pageerror", lambda e: errors.append(str(e)))
        pg3.goto(BASE + "#/linea/t-2-5")
        pg3.wait_for_selector("#lineStops .veh-pill.gps", timeout=10000)
        check("GPS diretto sulla linea", pg3.locator("#lineStops .veh-pill.gps").count() == 1)
        state = json.loads(pg3.evaluate("localStorage.getItem('gps-diretto')") or "{}")
        check("feed diretto ricordato", state.get("actv-bus", {}).get("ok") is True and state.get("actv-nav", {}).get("ok") is False, str(state))
        ctx2.close()

        browser.close()
    srv.shutdown()
    check("nessun errore JavaScript", not errors, "; ".join(errors[:3]))
    if FAILURES:
        print(f"\n{len(FAILURES)} verifiche fallite")
        sys.exit(1)
    print("\nTutte le verifiche superate")


if __name__ == "__main__":
    main()
