/**
 * Checks the language files in lang/ (see src/i18n.ts):
 * - every language has the same keys, value types, list lengths and {placeholders} as nl.json;
 * - every error code (protocol.ts ERROR_CODES, which includes the rules' ACTION_ERRORS) has an error.<code> text;
 * - lists the game relies on have the right size (ordinals per seat, a computer name per possible opponent);
 * - generated player names pass the name filter;
 * - every key php/api.php asks for (langText($lang, 'key', …)) exists.
 * The TypeScript side needs no check here: tsc refuses unknown keys.
 *
 * npm run lang:check (also part of npm run build)
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { RULES } from '../src/config';
import { ACTION_ERRORS } from '../src/core/engine';
import { nameAllowed } from '../src/net/names';
import { ERROR_CODES, MAX_NAME_LENGTH } from '../src/net/protocol';

type Table = Record<string, string | string[]>;

const root = join(import.meta.dirname, '..');
const errors: string[] = [];
const fail = (msg: string) => errors.push(msg);

const load = (file: string): Table => JSON.parse(readFileSync(join(root, 'lang', file), 'utf8')) as Table;
const files = readdirSync(join(root, 'lang')).filter((f) => f.endsWith('.json'));
const ref = load('nl.json');
const tables = new Map(files.map((f) => [f.replace('.json', ''), load(f)]));

const placeholders = (v: string | string[]): string => [...new Set([v].flat().flatMap((s) => s.match(/\{\w+\}/g) ?? []))].sort().join(' ');
const kind = (v: unknown): string => (typeof v === 'string' ? 'text' : Array.isArray(v) && v.every((x) => typeof x === 'string') ? 'list' : 'invalid');

for (const code of ACTION_ERRORS) if (!(ERROR_CODES as readonly string[]).includes(code)) fail(`protocol.ts ERROR_CODES lacks the rules' error "${code}"`);

for (const [lang, table] of tables) {
  for (const key of Object.keys(ref)) {
    if (!(key in table)) {
      fail(`${lang}.json: missing "${key}"`);
      continue;
    }
    const a = ref[key];
    const b = table[key];
    if (kind(b) === 'invalid') fail(`${lang}.json: "${key}" must be a string or a list of strings`);
    else if (kind(a) !== kind(b)) fail(`${lang}.json: "${key}" is a ${kind(b)}, nl.json has a ${kind(a)}`);
    else if (Array.isArray(a) && a.length !== b.length && key !== 'names') fail(`${lang}.json: "${key}" has ${b.length} items, nl.json ${a.length}`);
    else if (placeholders(a) !== placeholders(b)) fail(`${lang}.json: "${key}" uses {${placeholders(b)}}, nl.json {${placeholders(a)}}`);
  }
  for (const key of Object.keys(table)) if (!(key in ref)) fail(`${lang}.json: "${key}" is not in nl.json`);

  const size = (key: string, n: number) => {
    if ((table[key]?.length ?? 0) !== n) fail(`${lang}.json: "${key}" needs ${n} items`);
  };
  size('ordinals', RULES.maxPlayers);
  size('botNames', RULES.maxPlayers - 1);
  for (const code of ERROR_CODES) if (!(`error.${code}` in table)) fail(`${lang}.json: missing "error.${code}"`);
  for (const name of [table.names].flat()) {
    const longest = `${name}999`;
    if (longest.length > MAX_NAME_LENGTH || !nameAllowed(longest)) fail(`${lang}.json: generated name "${name}" is too long or refused by the name filter`);
  }
}

// Keys the server uses for its mails and pushes.
let serverKeys = 0;
const api = join(root, 'php', 'api.php');
if (existsSync(api)) {
  const src = readFileSync(api, 'utf8');
  for (const m of src.matchAll(/langText\(\s*\$\w+\s*,\s*'([\w.]+)'/g)) {
    serverKeys++;
    if (!(m[1] in ref)) fail(`php/api.php uses unknown key "${m[1]}"`);
  }
}

if (errors.length) {
  for (const e of errors) console.error(`✗ ${e}`);
  console.error(`lang check FAILED (${errors.length} problem${errors.length === 1 ? '' : 's'})`);
  process.exit(1);
}
console.log(`lang OK: ${[...tables.keys()].join(', ')} · ${Object.keys(ref).length} keys · ${serverKeys} uses in api.php`);
