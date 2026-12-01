import { MAX_NAME_LENGTH } from './protocol';

/**
 * Player names are shown to other players, so rude names are refused. The server is the authority (php/api.php
 * replaces a refused name with "Speler"); the client uses the same check to warn while you type. Keep BLOCKED_PARTS /
 * BLOCKED_WORDS and the matching identical in php/api.php (taken over from Rockadrop's names.ts).
 */

/** Refused anywhere in a name (also inside other words). */
export const BLOCKED_PARTS = [
  'fuck', 'shit', 'bitch', 'whore', 'porn', 'penis', 'vagina', 'nigger', 'nigga', 'faggot', 'hitler',
  'kanker', 'tyfus', 'klootzak', 'neuk', 'flikker', 'nikker', 'mongool', 'piemel', 'seks', 'sex',
  'hoeren', 'pedofiel', 'kutwijf', 'teringlijer',
];

/** Refused only as a whole word (they also occur inside ordinary names). */
export const BLOCKED_WORDS = [
  'kut', 'lul', 'pik', 'hoer', 'cunt', 'dick', 'cock', 'anus', 'homo', 'nazi', 'pedo', 'slut', 'tering', 'neger',
];

const LEET: Record<string, string> = { '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't', '8': 'b', '@': 'a', $: 's', '!': 'i', '|': 'i' };

/** Accented letters by base letter (an explicit table, so PHP without intl/mbstring folds the same way). */
const ACCENTS: Record<string, string> = {
  a: 'àáâãäåāăąÀÁÂÃÄÅĀĂĄ', c: 'çćĉċčÇĆĈĊČ', d: 'ďđĎĐ', e: 'èéêëēĕėęěÈÉÊËĒĔĖĘĚ', g: 'ĝğġģĜĞĠĢ', h: 'ĥħĤĦ',
  i: 'ìíîïĩīĭįıÌÍÎÏĨĪĬĮ', j: 'ĵĴ', k: 'ķĶ', l: 'ĺļľŀłĹĻĽĿŁ', n: 'ñńņňŉÑŃŅŇ', o: 'òóôõöøōŏőÒÓÔÕÖØŌŎŐ',
  r: 'ŕŗřŔŖŘ', s: 'śŝşšŚŜŞŠ', t: 'ţťŧŢŤŦ', u: 'ùúûüũūŭůűųÙÚÛÜŨŪŬŮŰŲ', w: 'ŵŴ', y: 'ýÿŷÝŸŶ', z: 'źżžŹŻŽ',
};
const BASE = new Map<string, string>();
for (const [base, chars] of Object.entries(ACCENTS)) for (const ch of chars) BASE.set(ch, base);

/** Letters only, lower case, accents removed, look-alike digits and symbols turned into letters; anything else a space. */
function fold(name: string): string {
  let out = '';
  for (const raw of name) {
    const ch = raw >= 'A' && raw <= 'Z' ? raw.toLowerCase() : raw;
    out += ch >= 'a' && ch <= 'z' ? ch : (LEET[ch] ?? BASE.get(ch) ?? ' ');
  }
  return out;
}

/** "fuuuck" → "fuck". */
const squash = (s: string): string => s.replace(/(.)\1+/g, '$1');

export function nameAllowed(name: string): boolean {
  const words = fold(name).split(' ').filter(Boolean);
  const joined = words.join('');
  for (const part of BLOCKED_PARTS) {
    // Stretched letters only count for words without double letters, so "Nigeria" stays allowed.
    if (joined.includes(part) || (squash(part) === part && squash(joined).includes(part))) return false;
  }
  for (const word of BLOCKED_WORDS) {
    if (squash(joined) === word || words.some((w) => squash(w) === word)) return false;
  }
  return true;
}

/**
 * The name as others will see it: no control characters or invisible ones (zero-width spaces, text
 * direction overrides: Unicode format characters), no spaces around it, at most MAX_NAME_LENGTH,
 * '' if refused.
 */
export function cleanName(raw: unknown): string {
  const visible = String(raw ?? '')
    .replace(/[\x00-\x1f\x7f\p{Cf}]/gu, '')
    .replace(/^\p{Z}+|\p{Z}+$/gu, '');
  const name = Array.from(visible).slice(0, MAX_NAME_LENGTH).join('');
  return nameAllowed(name) ? name : '';
}

/** Letters from other scripts that look like Latin ones (Cyrillic, Greek). */
const LOOKALIKES: Record<string, string> = {
  а: 'a', в: 'b', е: 'e', ё: 'e', з: '3', і: 'i', ї: 'i', ј: 'j', к: 'k', м: 'm', н: 'h', о: 'o', р: 'p', с: 'c', т: 't',
  у: 'y', х: 'x', ѕ: 's', һ: 'h', ԁ: 'd', ԛ: 'q', ԝ: 'w', А: 'a', В: 'b', Е: 'e', Ё: 'e', З: '3', І: 'l', Ї: 'i', Ј: 'j',
  К: 'k', М: 'm', Н: 'h', О: 'o', Р: 'p', С: 'c', Т: 't', У: 'y', Х: 'x', Ѕ: 's', Һ: 'h', Ԁ: 'd', Ԛ: 'q', Ԝ: 'w',
  α: 'a', β: 'b', ε: 'e', ι: 'i', κ: 'k', ν: 'v', ο: 'o', ρ: 'p', τ: 't', υ: 'u', χ: 'x', Α: 'a', Β: 'b', Ε: 'e',
  Ζ: 'z', Η: 'h', Ι: 'l', Κ: 'k', Μ: 'm', Ν: 'n', Ο: 'o', Ρ: 'p', Τ: 't', Υ: 'y', Χ: 'x',
};

/**
 * Who owns a name is decided by this key (nameKey in php/api.php works exactly the same way): names that look alike
 * share it, so nobody can play under someone else's name
 * with a Cyrillic "о", an accent, a zero-width space, a full-width letter, "0" for "O", "1" or "I" for
 * "l", or an extra space, dot or dash.
 */
export function nameKey(name: string): string {
  let key = '';
  for (let ch of name) {
    const code = ch.codePointAt(0)!;
    if (code >= 0xff01 && code <= 0xff5e) ch = String.fromCodePoint(code - 0xfee0); // full-width Ａ → A
    if (/[\p{Cf}\p{M}\p{P}\p{Z}]/u.test(ch)) continue; // invisible, accents on their own, punctuation, spaces
    if (ch === 'I' || ch === '1' || ch === '|') ch = 'l';
    else if (ch >= 'A' && ch <= 'Z') ch = ch.toLowerCase();
    key += ch === '0' ? 'o' : (LOOKALIKES[ch] ?? BASE.get(ch) ?? ch);
  }
  return key;
}
