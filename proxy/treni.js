// Stato dei treni da ViaggiaTreno (Trenitalia/RFI): ritardo e ultimo rilevamento.
//
// API non ufficiale usata dal sito viaggiatreno.it:
//   /cercaNumeroTrenoTrenoAutocomplete/{numero}      -> "2215 - VENEZIA S. LUCIA|2215-S02593-1764630000000"
//   /andamentoTreno/{codOrigine}/{numero}/{dataMs}   -> JSON con ritardo, stazioneUltimoRilevamento, fermate…
//
// Ogni treno costa al massimo 2 richieste a ViaggiaTreno; i risultati restano in cache 60 s
// (il numero → origine resta valido tutto il giorno).

export const VT_BASE = 'https://www.viaggiatreno.it/infomobilita/resteasy/viaggiatreno';
export const MAX_TRAINS = 10;

/** Mezzanotte di oggi a Roma, in millisecondi (ViaggiaTreno vuole la data di partenza così). */
export function romeMidnight(now = Date.now()) {
  const day = new Date(now).toLocaleDateString('sv-SE', { timeZone: 'Europe/Rome' }); // AAAA-MM-GG
  for (const off of [1, 2]) { // CET o CEST
    const t = Date.parse(`${day}T00:00:00+0${off}:00`);
    const check = new Date(t).toLocaleString('sv-SE', { timeZone: 'Europe/Rome' });
    if (check.startsWith(`${day} 00:00`)) return t;
  }
  return Date.parse(`${day}T00:00:00+01:00`);
}

/** Interpreta la risposta di cercaNumeroTrenoTrenoAutocomplete: [{ numero, origine, data }]. */
export function parseLookup(text, now = Date.now()) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    const right = line.split('|')[1];
    if (!right) continue;
    const [numero, origine, data] = right.trim().split('-');
    if (!numero || !origine) continue;
    out.push({ numero, origine, nome: line.split('|')[0].trim(), data: Number(data) || romeMidnight(now) });
  }
  return out;
}

/** Riduce la risposta di andamentoTreno ai campi utili all'app. */
export function compactStatus(j) {
  if (!j || typeof j !== 'object') return null;
  const fermate = (j.fermate || []).map((f) => ({
    id: f.id,
    stazione: f.stazione,
    programmata: f.programmata || null,
    effettiva: f.effettiva || f.partenzaReale || f.arrivoReale || null,
    binario: f.binarioEffettivoPartenzaDescrizione || f.binarioEffettivoArrivoDescrizione
      || f.binarioProgrammatoPartenzaDescrizione || f.binarioProgrammatoArrivoDescrizione || null,
  }));
  return {
    numero: String(j.numeroTreno || ''),
    categoria: j.categoria || j.compNumeroTreno || '',
    origine: j.origine || '',
    destinazione: j.destinazione || '',
    ritardo: Number(j.ritardo) || 0,
    ultimo: j.stazioneUltimoRilevamento && j.stazioneUltimoRilevamento !== '--'
      ? { stazione: j.stazioneUltimoRilevamento, ora: j.oraUltimoRilevamento || null } : null,
    nonPartito: !!j.nonPartito,
    arrivato: !!j.arrivato,
    soppresso: j.provvedimento === 1 || j.provvedimento === '1',
    fermate,
  };
}
