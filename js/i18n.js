// Traduzioni: le chiavi sono i testi italiani; per l'inglese si usa il dizionario EN.
// Segnaposto: {nome} viene sostituito con vars.nome.
import { EN } from './lang-en.js';

const KEY = 'lingua';

function detect() {
  try {
    const saved = localStorage.getItem(KEY);
    if (saved === 'it' || saved === 'en') return saved;
  } catch { /* storage non disponibile */ }
  const nav = (navigator.languages && navigator.languages[0]) || navigator.language || 'it';
  return nav.toLowerCase().startsWith('it') ? 'it' : 'en';
}

export let lang = detect();

export function setLang(l) {
  lang = l === 'en' ? 'en' : 'it';
  try { localStorage.setItem(KEY, lang); } catch { /* ignora */ }
  document.documentElement.lang = lang;
}

export function locale() {
  return lang === 'en' ? 'en-GB' : 'it-IT';
}

export function t(text, vars) {
  let s = lang === 'en' && EN[text] !== undefined ? EN[text] : text;
  if (vars) s = s.replace(/\{(\w+)\}/g, (m, k) => (vars[k] !== undefined ? vars[k] : m));
  return s;
}

/** Sceglie singolare/plurale: tn(n, 'fermata', 'fermate'). */
export function tn(n, one, many, vars = {}) {
  return t(n === 1 ? one : many, { n, ...vars });
}

/** Traduce gli elementi statici con attributo data-i18n. */
export function translateStatic(root = document) {
  root.querySelectorAll('[data-i18n]').forEach((el) => {
    if (!el.dataset.i18nSrc) el.dataset.i18nSrc = el.textContent.trim();
    el.textContent = t(el.dataset.i18nSrc);
  });
  document.documentElement.lang = lang;
}
