# Feed italiani candidati per Transitous

Confronto (dicembre 2026) tra i feed italiani elencati in
[Transitland Atlas](https://github.com/transitland/transitland-atlas) e quelli già presenti in
[`feeds/it.json` di Transitous](https://github.com/public-transport/transitous/blob/main/feeds/it.json).
È un punto di partenza: **ogni voce va controllata a mano** prima di proporla.

## Prima di proporre qualcosa: la policy di Transitous

Transitous ha una [AI policy](https://github.com/public-transport/transitous/blob/main/AI_POLICY.md) esplicita:

- le modifiche (commit, issue, pull request, messaggi) vanno scritte e fatte **da te**, non generate;
- le **licenze dei dati vanno verificate da una persona**, non ricercate con un'AI;
- non si propongono modifiche che non si capiscono fino in fondo.

Per questo qui sotto non ci sono pull request pronte né valutazioni delle licenze: solo l'elenco
dei candidati e dove guardare. Il formato delle voci è descritto nel loro
[README](https://github.com/public-transport/transitous#adding-a-feed) e si vede bene negli esempi già presenti in `feeds/it.json`.

## Candidati più interessanti

| Regione | Azienda | Tipo | Dove | Nota |
|---|---|---|---|---|
| Veneto | Alilaguna (Venezia) | GTFS | Transitland `f-u20f-alilagunaspa` | Non presente. Utile per i collegamenti con l'aeroporto. |
| Toscana | Autolinee Toscane – linee regionali | GTFS-RT | Transitland `f-s-lineeregionali~rt` | Transitous ha l'orario (`f-s-lineeregionali`) ma non il tempo reale. |
| Piemonte | ATAP Biella e Vercelli | GTFS | Transitland `f-u0j-atap` | Non presente. Verificare che il link sia ancora aggiornato. |
| Puglia | Kyma Mobilità (Taranto) | GTFS | Transitland `f-taranto~amat~it` | Non presente. Il file in Atlas è del 2022: controllare che ce ne sia uno recente. |
| Puglia | MTM Molfetta, STC Cerignola | GTFS | Transitland `f-sr7f3-…`, `f-s-societàtrasportocerignola` | Piccoli operatori; link da verificare. |
| Basilicata | Miccolis (Matera) | GTFS | Transitland `f-sr5z3-miccolisspa` | Unica fonte trovata per la Basilicata. |
| Calabria | Regione Calabria (feed regionale) | GTFS | Transitland `f-s-regionecalabria` | Transitous usa già un feed Calabria da Mobility Database: verificare se è lo stesso. |
| Marche | Trasporti Marche (Contram, Conerobus, Start, Adriabus…) | GTFS | Transitland `f-sr-trenitalia~contrammobilita…` | Licenza indicata in Atlas con clausole restrittive: da controllare con attenzione. |

## Probabilmente già coperti

Questi compaiono in Atlas con un indirizzo diverso, ma Transitous li riceve già tramite il proxy
di BusOne o un'altra fonte: ACTV bus e navigazione, AMTAB Bari, ANM Napoli, Cotral, GTT Torino,
TEP Parma, Trentino Trasporti, Autolinee Varesine, STP Brindisi, Trenitalia regionali
(Toscana, Liguria, Sardegna, Piemonte).

## Regioni senza feed locali in Transitous

Abruzzo, Basilicata, Friuli-Venezia Giulia, Marche, Molise, Umbria, Valle d'Aosta: oggi hanno solo i treni.
Qui conviene cercare a mano nei portali open data regionali e in quelli delle aziende (TUA Abruzzo,
TPL FVG / Arriva Udine / Trieste Trasporti, Busitalia Umbria, SVAP Valle d'Aosta…). I dati NeTEx del
NAP nazionale non sono ancora utilizzabili da Transitous.

La pagina **Copertura** dell'app (`#/copertura`) si aggiorna da sola ogni settimana: quando un feed
viene accettato in Transitous, la regione cambia colore.
