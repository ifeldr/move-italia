#!/usr/bin/env python3
"""Genera data/copertura.json: quali aziende italiane sono in Transitous, per regione,
e se hanno il tempo reale.

Fonte: l'elenco dei feed italiani di Transitous (feeds/it.json nel loro repository).
I feed sono raggruppati per regione in base al prefisso del nome (es. "Veneto-ATV-Verona").

Uso:  python scripts/copertura.py              (scarica it.json da GitHub)
      python scripts/copertura.py it.json      (file locale, per test)
"""
import json
import sys
import time
import urllib.request
from datetime import datetime, timezone

URL = "https://raw.githubusercontent.com/public-transport/transitous/main/feeds/it.json"
OUT_FILE = "data/copertura.json"

REGIONI = [
    "Abruzzo", "Basilicata", "Calabria", "Campania", "Emilia-Romagna", "Friuli-Venezia Giulia", "Lazio",
    "Liguria", "Lombardia", "Marche", "Molise", "Piemonte", "Puglia", "Sardegna", "Sicilia", "Toscana",
    "Trentino-Alto Adige", "Umbria", "Valle d'Aosta", "Veneto",
]
# prefisso del nome del feed (minuscolo) -> regione
PREFISSI = {r.lower().replace(" ", "-").replace("'", ""): r for r in REGIONI}
PREFISSI.update({
    "trentino": "Trentino-Alto Adige", "bolzano": "Trentino-Alto Adige", "alto-adige": "Trentino-Alto Adige",
    "sudtirol": "Trentino-Alto Adige", "friuli": "Friuli-Venezia Giulia", "valle-daosta": "Valle d'Aosta",
    "aosta": "Valle d'Aosta", "emilia": "Emilia-Romagna",
})
NAZIONALI = {"trenitalia": "Trenitalia (treni in tutta Italia)", "skyalps": "SkyAlps (voli)", "italo": "Italo (treni AV)"}
RT_SPECS = {"gtfs-rt", "siri", "siri-et", "siri-vm"}


def scarica():
    ultimo = None
    for tentativo in range(1, 4):
        try:
            req = urllib.request.Request(URL, headers={"User-Agent": "move-italia (github.com/ifeldr/move-italia)"})
            with urllib.request.urlopen(req, timeout=60) as r:
                return json.loads(r.read().decode("utf-8"))
        except Exception as e:  # noqa: BLE001
            ultimo = e
            print(f"Tentativo {tentativo} fallito: {e}", file=sys.stderr)
            time.sleep(5)
    raise SystemExit(f"Impossibile scaricare {URL}: {ultimo}")


def regione_di(nome):
    n = nome.lower()
    for pref in sorted(PREFISSI, key=len, reverse=True):
        if n == pref or n.startswith(pref + "-") or n.startswith(pref + "_"):
            return PREFISSI[pref], nome[len(pref) + 1:]
    return None, nome


def main():
    if len(sys.argv) > 1:
        with open(sys.argv[1], encoding="utf-8") as f:
            dati = json.load(f)
    else:
        dati = scarica()
    sources = dati.get("sources") if isinstance(dati, dict) else None
    if not sources:
        raise SystemExit("Formato inatteso di it.json: non sovrascrivo il file esistente.")

    feed = {}  # nome -> {"rt": bool, "tipi": set}
    for s in sources:
        nome = s.get("name") or ""
        spec = (s.get("spec") or "gtfs").lower()
        if spec in ("gbfs",) or not nome:
            continue  # bike/car sharing: non riguarda gli orari
        f = feed.setdefault(nome, {"rt": False, "orari": False})
        tl = s.get("transitland-atlas-id") or ""
        if spec in RT_SPECS or tl.endswith("~rt"):
            f["rt"] = True
        else:
            f["orari"] = True

    regioni = {r: {"stato": "treni", "aziende": []} for r in REGIONI}
    nazionali, altri = [], []
    for nome, f in sorted(feed.items()):
        voce = {"rt": f["rt"]}
        if nome.lower() in NAZIONALI:
            nazionali.append({"nome": NAZIONALI[nome.lower()], **voce})
            continue
        reg, resto = regione_di(nome)
        voce["nome"] = resto.replace("-", " ").replace("_", " ").strip() or nome
        if reg:
            regioni[reg]["aziende"].append(voce)
        else:
            altri.append({"nome": nome, **voce})

    for r in regioni.values():
        if r["aziende"]:
            r["stato"] = "rt" if any(a["rt"] for a in r["aziende"]) else "orari"

    out = {
        "aggiornato": datetime.now(timezone.utc).replace(microsecond=0).isoformat(),
        "fonte": "https://github.com/public-transport/transitous/blob/main/feeds/it.json",
        "nazionali": nazionali,
        "regioni": regioni,
        "altri": altri,
    }
    with open(OUT_FILE, "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, indent=1)
        f.write("\n")
    conteggio = {s: sum(1 for r in regioni.values() if r["stato"] == s) for s in ("rt", "orari", "treni")}
    print(f"Scritto {OUT_FILE}: {conteggio}, {len(nazionali)} nazionali, {len(altri)} non assegnati")


if __name__ == "__main__":
    main()
