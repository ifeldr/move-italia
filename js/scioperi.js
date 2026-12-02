// Dati scioperi (generati dal workflow) e collegamento con le fermate.
import { esc } from './util.js';
import { t, locale } from './i18n.js';

let cache;
export function loadStrikes() {
  if (!cache) {
    cache = fetch('data/scioperi.json', { cache: 'no-cache' }).then((r) => {
      if (!r.ok) throw new Error(t('Dati scioperi non disponibili'));
      return r.json();
    }).catch((e) => { cache = null; throw e; });
  }
  return cache;
}

export function isoDay(offsetDays = 0) {
  return new Date(Date.now() + offsetDays * 86400000).toLocaleDateString('sv-SE', { timeZone: 'Europe/Rome' });
}

const STOP = new Set(['SPA', 'SRL', 'SCARL', 'SCRL', 'SOC', 'COOP', 'AZIENDA', 'TRASPORTI', 'TRASPORTO', 'PUBBLICI',
  'PUBBLICO', 'MOBILITA', 'SERVIZI', 'GRUPPO', 'CONSORZIO', 'AUTOLINEE', 'DEL', 'DELLA', 'DELLE', 'DEI', 'DI', 'E', 'ED',
  'IL', 'LA', 'LE', 'GLI', 'ITALIA', 'LOCALE', 'URBANO', 'EXTRAURBANO', 'TPL', 'ATTIVITA', 'COMPRESE', 'IN', 'APPALTO',
  'SOCIETA', 'NAZIONALE', 'REGIONALE', 'PER', 'AZIONI']);

function tokens(s) {
  return new Set((s || '').toUpperCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^A-Z0-9 ]+/g, ' ').split(/\s+/)
    .filter((w) => w.length >= 3 && !STOP.has(w)));
}

const GENERIC = /TUTT|CATEGORI|SETTOR|AZIENDE|PERSONALE|LAVORATORI|GRUPPO FS|FERROVIE DELLO STATO/i;

const RAIL = ['RAIL', 'HIGHSPEED_RAIL', 'LONG_DISTANCE', 'NIGHT_RAIL', 'REGIONAL_FAST_RAIL', 'REGIONAL_RAIL', 'SUBURBAN'];

function sectorFits(settore, modes) {
  const s = settore.toLowerCase();
  if (s.includes('appalti')) return false; // pulizie, servizi in appalto: non fermano i mezzi
  if (s.includes('generale')) return true;
  const hasRail = modes.some((m) => RAIL.includes(m));
  const hasLocal = modes.some((m) => !RAIL.includes(m) && m !== 'AIRPLANE');
  if (s.includes('ferrov')) return hasRail;
  if (s.includes('aereo')) return modes.includes('AIRPLANE');
  if (s.includes('marittim') || s.includes('porti')) return modes.includes('FERRY');
  if (s.includes('trasporto pubblico locale')) return hasLocal;
  return false;
}

/**
 * Scioperi di oggi e dei prossimi giorni che riguardano una fermata.
 * agencies: nomi delle aziende che passano dalla fermata; modes: mezzi presenti.
 */
export async function strikesForStop(agencies, modes, days = 2) {
  const data = await loadStrikes();
  const from = isoDay(0);
  const to = isoDay(days);
  const agencyTokens = agencies.map(tokens);
  return data.scioperi.filter((s) => {
    if (s.al < from || s.dal > to) return false;
    if (!sectorFits(s.settore, modes)) return false;
    const st = tokens(s.azienda);
    const agencyMatch = agencyTokens.some((at) => [...at].some((w) => st.has(w)));
    if (agencyMatch) return true;
    // Sciopero nazionale di tutto il settore (non di una sola azienda, es. "ITALO NTV").
    return /nazional/i.test(s.ambito) && (!s.azienda || GENERIC.test(s.azienda));
  });
}

export function strikeNotice(list) {
  const seen = new Set();
  list = list.filter((s) => { const k = `${s.dal}|${s.azienda}|${s.ambito}`; if (seen.has(k)) return false; seen.add(k); return true; });
  if (!list.length) return '';
  const today = isoDay(0);
  const day = (d) => (d === today ? t('oggi') : new Date(`${d}T12:00:00`).toLocaleDateString(locale(), { weekday: 'long', day: 'numeric', month: 'short' }));
  return `<a class="alert-row danger strike-alert" href="#/scioperi">
    <span class="ar-ico"><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 21V4M5 4h11l-2 4 2 4H5"/></svg></span>
    <span class="ar-text"><b>${esc(list.length === 1 ? t('Sciopero che può interessare questa fermata:') : t('Scioperi che possono interessare questa fermata:'))}</b>
      ${list.slice(0, 3).map((s) => `<small><b>${esc(day(s.dal))}</b> · ${esc(s.azienda || s.settore)} (${esc(s.ambito)})${s.modalita ? ` · ${esc(s.modalita)}` : ''}</small>`).join('')}</span>
    <span class="chev">›</span></a>`;
}
