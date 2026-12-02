// Controlla che ogni testo passato a t()/tn() abbia la traduzione inglese.
// Uso: node tests/check_i18n.mjs
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const { EN } = await import(join(root, 'js', 'lang-en.js'));
const keys = new Set();
const unq = (s) => s.replace(/\\'/g, "'");

for (const f of readdirSync(join(root, 'js'))) {
  if (!f.endsWith('.js') || f === 'lang-en.js') continue;
  const src = readFileSync(join(root, 'js', f), 'utf8');
  for (const m of src.matchAll(/\bt\(\s*'((?:[^'\\]|\\.)*)'/g)) keys.add(unq(m[1]));
  for (const m of src.matchAll(/\btn\([^,]+,\s*'((?:[^'\\]|\\.)*)',\s*'((?:[^'\\]|\\.)*)'/g)) { keys.add(unq(m[1])); keys.add(unq(m[2])); }
  // valori di tabelle passati a t(VARIABILE)
  for (const table of ['MODE_LABEL', 'EFFECT', 'GROUP_LABEL']) {
    const block = src.match(new RegExp(`${table} = \\{([\\s\\S]*?)\\};`));
    if (block) for (const m of block[1].matchAll(/:\s*'([^']+)'/g)) keys.add(m[1]);
  }
  for (const m of src.matchAll(/label: '([^']+)'/g)) keys.add(m[1]);
  for (const m of src.matchAll(/\bname: '([^']+)', url:/g)) keys.add(m[1]);
}
const html = readFileSync(join(root, 'index.html'), 'utf8');
for (const m of html.matchAll(/data-i18n[^>]*>([^<]+)</g)) keys.add(m[1].trim());

const missing = [...keys].filter((k) => k && !(k in EN));
if (missing.length) {
  console.error(`Traduzioni inglesi mancanti (${missing.length}):\n  ${missing.join('\n  ')}`);
  process.exit(1);
}
console.log(`OK: ${keys.size} testi tradotti`);
