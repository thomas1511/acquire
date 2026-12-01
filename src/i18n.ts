import en from '../lang/en.json';
import nl from '../lang/nl.json';
import { prefs } from './prefs';

/**
 * Every text of the game lives in one JSON file per language in lang/ (nl.json, en.json), shared with the server
 * (api.php reads them for its mails and pushes) and with future native apps. Values are strings with {placeholders}
 * and **bold** parts, or lists of strings. `npm run lang:check` checks that every language has the same keys and
 * placeholders; tsc refuses unknown keys here. Company names are not translated (src/config.ts).
 *
 * Dutch on Dutch devices, English everywhere else, unless chosen in Settings (lq.lang).
 */

export const LANGS = ['nl', 'en'] as const;
export type Lang = (typeof LANGS)[number];

type Strings = typeof nl;
const TABLES: Record<Lang, Strings> = { nl, en };
const _sameKeys: typeof en = nl; // both ways: every language has every key
void _sameKeys;

export type TextKey = { [K in keyof Strings]: Strings[K] extends string ? K : never }[keyof Strings];
export type ListKey = { [K in keyof Strings]: Strings[K] extends string[] ? K : never }[keyof Strings];

function deviceLang(): Lang {
  const saved = prefs.get('lq.lang');
  if (saved === 'nl' || saved === 'en') return saved;
  const device = (typeof navigator !== 'undefined' && (navigator.languages?.[0] ?? navigator.language)) || '';
  return device.toLowerCase().startsWith('nl') ? 'nl' : 'en';
}

let current: Lang = deviceLang();
if (typeof document !== 'undefined') document.documentElement.lang = current;

export const lang = (): Lang => current;

/** Switch language (Settings); the choice is remembered on this device. */
export function setLang(l: Lang): void {
  current = l;
  prefs.set('lq.lang', l);
  document.documentElement.lang = l;
}

/** A language's own name, for the language switch: "Nederlands", "English". */
export const langName = (l: Lang): string => TABLES[l].language;

/** The text for `key` in the current language, with {placeholders} filled in. */
export function tr(key: TextKey, vars: Record<string, string | number> = {}): string {
  return TABLES[current][key].replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m));
}

export const trList = (key: ListKey): readonly string[] => TABLES[current][key];

/** "€6.000" / "€6,000". */
export function money(amount: number): string {
  return new Intl.NumberFormat(current === 'nl' ? 'nl-NL' : 'en-GB', { style: 'currency', currency: 'EUR', maximumFractionDigits: 0 }).format(amount);
}

export const num = (n: number): string => new Intl.NumberFormat(current === 'nl' ? 'nl-NL' : 'en-GB').format(n);

/** "Bram", "Bram en Kim", "Bram, Kim en Sem". */
export function joinNames(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} ${tr('and')} ${names[names.length - 1]}`;
}

/** The server calls players without a (usable) name "Speler". */
export const displayName = (name: string): string => (!name || name === 'Speler' ? tr('player') : name);

/** "zojuist", "5 min geleden", "3 uur geleden", "gisteren", "4 dagen geleden", "12 sep". */
export function ago(unix: number): string {
  const s = Math.max(0, Date.now() / 1000 - unix);
  if (s < 60) return tr('time.now');
  if (s < 3600) return tr('time.minutes', { n: Math.floor(s / 60) });
  if (s < 86400) return tr('time.hours', { n: Math.floor(s / 3600) });
  if (s < 2 * 86400) return tr('time.yesterday');
  if (s < 7 * 86400) return tr('time.days', { n: Math.floor(s / 86400) });
  return new Date(unix * 1000).toLocaleDateString(current === 'nl' ? 'nl-NL' : 'en-GB', { day: 'numeric', month: 'short' });
}

/** 1e / 1st, 2e / 2nd, … */
export const ordinal = (n: number): string => trList('ordinals')[n - 1] ?? String(n);
