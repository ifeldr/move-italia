#!/usr/bin/env python3
"""Genera data/scioperi.json con gli scioperi nei trasporti.

Fonte: calendario della Commissione di Garanzia Scioperi (CGSSE), raccolto da
onData (https://github.com/ondata/liberiamoli-tutti).

Uso:  python scripts/scioperi.py            (scarica il CSV)
      python scripts/scioperi.py file.csv   (legge un CSV locale, per test)
"""
import csv
import io
import json
import sys
import time
import urllib.request
from datetime import date, datetime, timedelta, timezone

CSV_URL = ("https://raw.githubusercontent.com/ondata/liberiamoli-tutti/"
           "main/scioperi/data/cgsse/cgsse_data.csv")
OUT_FILE = "data/scioperi.json"

# Settori tenuti (confronto su testo minuscolo).
SETTORI = ("trasport", "ferrov", "taxi", "generale", "marittim", "porti", "autostrad")
ESCLUSI = ("merci",)  # es. "Trasporto merci su gomma"
GIORNI_PASSATI = 1


def scarica():
    ultimo = None
    for tentativo in range(1, 4):
        try:
            req = urllib.request.Request(CSV_URL, headers={"User-Agent": "move-italia (github.com/ifeldr/move-italia)"})
            with urllib.request.urlopen(req, timeout=60) as r:
                return r.read().decode("utf-8-sig")
        except Exception as e:  # noqa: BLE001
            ultimo = e
            print(f"Tentativo {tentativo} fallito: {e}", file=sys.stderr)
            time.sleep(5)
    raise SystemExit(f"Impossibile scaricare il CSV: {ultimo}")


def data_iso(v):
    try:
        return date.fromisoformat((v or "").strip()[:10])
    except ValueError:
        return None


def main():
    if len(sys.argv) > 1:
        with open(sys.argv[1], encoding="utf-8-sig") as f:
            testo = f.read()
    else:
        testo = scarica()

    righe = list(csv.DictReader(io.StringIO(testo)))
    if not righe or "settore" not in righe[0]:
        raise SystemExit("CSV vuoto o in formato inatteso: non sovrascrivo il file esistente.")

    limite = date.today() - timedelta(days=GIORNI_PASSATI)
    visti = set()
    out = []
    for r in righe:
        settore = (r.get("settore") or "").strip()
        if not any(k in settore.lower() for k in SETTORI) or any(k in settore.lower() for k in ESCLUSI):
            continue
        if (r.get("revocato") or "").strip().lower() in ("true", "si", "sì", "1"):
            continue
        dal = data_iso(r.get("data_dal_iso")) or data_iso(r.get("data_iso"))
        al = data_iso(r.get("data_al_iso")) or dal
        if not dal:
            continue
        if al < dal:
            al = dal
        if al < limite:
            continue
        rec = {
            "dal": dal.isoformat(),
            "al": al.isoformat(),
            "settore": settore,
            "azienda": (r.get("azienda") or "").strip(),
            "sindacato": (r.get("sindacato") or "").strip(),
            "ambito": (r.get("ambito_geografico") or "").strip(),
            "modalita": (r.get("modalita") or "").strip(),
            "link": (r.get("dettagli_link") or "").strip(),
        }
        chiave = rec["link"] or json.dumps(rec, sort_keys=True)
        if chiave in visti:
            continue
        visti.add(chiave)
        out.append(rec)

    out.sort(key=lambda x: (x["dal"], x["ambito"] != "NAZIONALE", x["settore"], x["azienda"]))

    dati = {
        "aggiornato": datetime.now(timezone.utc).replace(microsecond=0).isoformat(),
        "fonte": "https://www.cgsse.it/calendario-scioperi",
        "scioperi": out,
    }
    with open(OUT_FILE, "w", encoding="utf-8") as f:
        json.dump(dati, f, ensure_ascii=False, indent=1)
        f.write("\n")
    print(f"Scritti {len(out)} scioperi in {OUT_FILE}")


if __name__ == "__main__":
    main()
