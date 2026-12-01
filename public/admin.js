// The Liquidate admin page (admin.html): tabs Overzicht, Potjes (with one game at #potjes/<id>), Spelers and Server
// behind one password. Plain JavaScript without a build step. Every request is POST { t: 'admin', password, action, … }
// to api.php; the actions are listed in admin.html.
'use strict';

const API = 'api.php';
const KEY_PASSWORD = 'liquidate.admin.password';
const KEY_TAB = 'liquidate.admin.tab';
const KEY_PERIOD = 'liquidate.admin.period';
const KEY_STATUS = 'liquidate.admin.status';
const REFRESH_MS = 5 * 60 * 1000; // the open tab reloads this often, and when you come back to it after this long
const OFFLINE = 'De server is niet bereikbaar. Probeer het straks nog eens.';
const OUTDATED = 'Deze api.php kent dit nog niet: upload de nieuwe versie.';

/** The tabs, and the data each one shows (see SOURCES); Potjes shows `game` instead of `games` when one is open. */
const TABS = [
  { key: 'overzicht', title: 'Overzicht', needs: ['overview'] },
  { key: 'potjes', title: 'Potjes', needs: ['games'] },
  { key: 'spelers', title: 'Spelers', needs: ['players'] },
  { key: 'server', title: 'Server', needs: ['server'] },
];
const PERIODS = [
  ['30', '30 dagen'],
  ['90', '90 dagen'],
  ['365', '1 jaar'],
  ['0', 'Alles'],
];

// ─── The game (copied from src/config.ts; only what this page draws) ─────

const COLS = 12;
const ROW_LETTERS = 'ABCDEFGHI';
const ROWS = ROW_LETTERS.length;
const LOOSE = 7; // a building that belongs to no company yet; -1 is an empty cell, 0–6 a company
const SHARES = 25; // shares of each company in the bank at the start
const SAFE_SIZE = 11; // a company this big can no longer be taken over
const BRACKETS = [2, 3, 4, 5, 6, 11, 21, 31, 41];
// The company sets a game can be played with (options.companies, CHAIN_SETS in src/config.ts): same tiers, other names.
const CHAIN_SETS = {
  liquidate: [
    { name: 'idirect', mark: 'i', tier: 0, color: '#e4572e' },
    { name: 'JobQ', mark: 'Q', tier: 0, color: '#e8a317' },
    { name: 'Buro Eigenwijs', mark: 'B', tier: 1, color: '#2f9e5a' },
    { name: 'Yournalist', mark: 'Y', tier: 1, color: '#d13f7a' },
    { name: 'Keydesign', mark: 'K', tier: 1, color: '#7a4fd3' },
    { name: 'Linku', mark: 'L', tier: 2, color: '#2a6be0' },
    { name: 'Notizy', mark: 'N', tier: 2, color: '#0f9ea3' },
  ],
  classic: [
    { name: 'Airport', mark: 'A', tier: 0, color: '#8291a5' },
    { name: 'Festival', mark: 'F', tier: 0, color: '#1db5ae' },
    { name: 'Oriental', mark: 'O', tier: 1, color: '#ee7a1c' },
    { name: 'Imperial', mark: 'I', tier: 1, color: '#d6372f' },
    { name: 'Luxor', mark: 'L', tier: 1, color: '#eec21b' },
    { name: 'Prestige', mark: 'P', tier: 2, color: '#8250c8' },
    { name: 'Continental', mark: 'C', tier: 2, color: '#24449c' },
  ],
};
/** The companies of the game on screen (renderGame switches them). */
let CHAINS = CHAIN_SETS.liquidate;

/** A tile's name: column number and row letter, e.g. 5C (tile t lies in column t % 12, row t / 12). */
const tileLabel = (t) => (Number.isInteger(t) && t >= 0 && t < COLS * ROWS ? `${(t % COLS) + 1}${ROW_LETTERS[Math.floor(t / COLS)]}` : `?${t}`);
const chainName = (c) => CHAINS[c]?.name ?? `bedrijf ${c}`;

/** Share price of company `c` with `size` buildings (0 when it doesn't exist), as sharePrice() in src/config.ts. */
function sharePrice(c, size) {
  if (size < 2 || !CHAINS[c]) return 0;
  let step = 0;
  while (step + 1 < BRACKETS.length && size >= BRACKETS[step + 1]) step++;
  return (2 + CHAINS[c].tier + step) * 100;
}

// ─── Helpers ──────────────────────────────────────────────────────────────

const $ = (id) => document.getElementById(id);
const num = new Intl.NumberFormat('nl-NL');
const pct = new Intl.NumberFormat('nl-NL', { style: 'percent', maximumFractionDigits: 0 });
const dec1 = new Intl.NumberFormat('nl-NL', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const money = new Intl.NumberFormat('nl-NL', { style: 'currency', currency: 'EUR', maximumFractionDigits: 0 });
const sum = (list, f) => list.reduce((s, x) => s + f(x), 0);
const addDay = (day, n) => new Date(Date.parse(day) + n * 864e5).toISOString().slice(0, 10);
const dateText = (day, opts) => new Date(day + 'T12:00:00Z').toLocaleDateString('nl-NL', { timeZone: 'UTC', ...opts });
const clock = new Intl.DateTimeFormat('nl-NL', { timeZone: 'Europe/Amsterdam', hour: '2-digit', minute: '2-digit' });
const dayOf = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Amsterdam', year: 'numeric', month: '2-digit', day: '2-digit' });
const plural = (n, one, more) => `${num.format(n)} ${n === 1 ? one : more}`;

/** A day (2026-09-26) as "vandaag", "gisteren", "za 26 sep", or "26 sep 2025" in another year. */
function dayText(day) {
  const today = dayOf.format(new Date());
  if (day === today) return 'vandaag';
  if (day === addDay(today, -1)) return 'gisteren';
  return dateText(day, day.slice(0, 4) === today.slice(0, 4) ? { weekday: 'short', day: 'numeric', month: 'short' } : { day: 'numeric', month: 'short', year: 'numeric' });
}

/** A moment (Unix seconds) as "vandaag 14:05", "za 26 sep 09:30" (Dutch time, like the days). */
function timeText(t) {
  const d = new Date(t * 1000);
  return `${dayText(dayOf.format(d))} ${clock.format(d)}`;
}

/** How long ago a moment (Unix seconds) was: "net", "5 min geleden", "3 uur geleden", "2 dagen geleden". */
function agoText(t) {
  const s = Math.max(0, Date.now() / 1000 - t);
  if (s < 60) return 'net';
  if (s < 3600) return `${Math.floor(s / 60)} min geleden`;
  if (s < 86400) return `${Math.floor(s / 3600)} uur geleden`;
  return `${plural(Math.floor(s / 86400), 'dag', 'dagen')} geleden`;
}

/** A moment as "3 uur geleden" with the exact time on hover, or a dash without one. */
const ago = (t) => (t ? el('span', { textContent: agoText(t), title: timeText(t) }) : none());

/** A moment as "vandaag 14:05", or a dash. */
const when = (t) => (t ? timeText(t) : none());

/** A grey dash for a cell without a value (with an explanation on hover). */
const none = (title = '') => el('span', { className: 'muted', textContent: '–', title });

/** A size in bytes as 812 B, 34 kB or 2,5 MB. */
const bytes = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${num.format(Math.round(n / 1024))} kB` : `${dec1.format(n / 1048576)} MB`);

// Storage can be missing or throw (private windows, blocked site data): the page works without it.
const store = {
  get(key) {
    try {
      return localStorage.getItem(key) ?? sessionStorage.getItem(key);
    } catch {
      return null;
    }
  },
  set(key, value, remember = true) {
    try {
      (remember ? localStorage : sessionStorage).setItem(key, value);
    } catch {}
  },
  remove(key) {
    try {
      localStorage.removeItem(key);
      sessionStorage.removeItem(key);
    } catch {}
  },
};

/** An element with properties and children (null, undefined and false children are left out). */
function el(tag, props = {}, ...children) {
  const e = document.createElement(tag);
  Object.assign(e, props);
  e.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
  return e;
}

/** A right-aligned column of numbers, and a column whose text may wrap, for table(). */
const numCol = (label) => ({ label, num: true });
const wrapCol = (label) => ({ label, wrap: true });

/**
 * A table from column titles and rows. A title is text, numCol(text) or wrapCol(text); null leaves the column out
 * (and the cell at that place in every row). A row is { cells, cls, href }, a cell text, an element or a list of
 * those; `href` makes the whole row open that address (see the click handler at the bottom). Without rows the table
 * says `empty`.
 */
function table(host, head, rows, empty = '') {
  const keep = head.map((h) => h !== null);
  const cols = head.filter((h) => h !== null).map((h) => (typeof h === 'string' ? { label: h } : h));
  const cls = (c) => (c?.num ? 'num' : c?.wrap ? 'wrap' : '');
  const body = rows.map((r) => {
    const tr = el('tr', { className: r.cls ?? '' }, ...r.cells.filter((_, i) => keep[i]).map((c, i) => el('td', { className: cls(cols[i]) }, ...[c].flat())));
    if (r.href) tr.dataset.href = r.href;
    return tr;
  });
  if (!body.length) body.push(el('tr', {}, el('td', { className: 'empty', colSpan: cols.length, textContent: empty })));
  host.replaceChildren(el('thead', {}, el('tr', {}, ...cols.map((c) => el('th', { className: cls(c), textContent: c.label })))), el('tbody', {}, ...body));
}

/** Buttons of which one is on, in `host`: `options` are [key, label], `pick(key)` runs when another one is clicked. */
function segmented(host, options, pick) {
  host.replaceChildren(
    ...options.map(([key, label]) => {
      const b = el('button', { type: 'button', textContent: label });
      b.dataset.key = key;
      b.addEventListener('click', () => b.getAttribute('aria-pressed') !== 'true' && pick(key));
      return b;
    }),
  );
}

/** Turns on the button of `key` in a segmented() row. */
function press(host, key) {
  for (const b of host.children) b.setAttribute('aria-pressed', String(b.dataset.key === key));
}

/** A button that asks "Zeker?" first and only acts on the second click. */
function sureButton(label, run, cls = 'btn small') {
  const b = el('button', { type: 'button', className: cls, textContent: label });
  let timer = 0;
  b.addEventListener('click', () => {
    if (!b.classList.contains('sure')) {
      b.classList.add('sure');
      b.textContent = 'Zeker?';
      timer = setTimeout(() => {
        b.classList.remove('sure');
        b.textContent = label;
      }, 3000);
      return;
    }
    clearTimeout(timer);
    b.disabled = true;
    run();
  });
  return b;
}

/** A small button. */
function button(label, run, cls = 'btn small') {
  const b = el('button', { type: 'button', className: cls, textContent: label });
  b.addEventListener('click', () => run(b));
  return b;
}

/** Opens `hash`, also when it is already open (then nothing would fire hashchange). */
function go(hash) {
  if (location.hash === hash) openTab();
  else location.hash = hash;
}

/** A player's name that opens the Spelers tab, searched on that name. */
function playerLink(name) {
  if (!name) return el('span', { className: 'muted', textContent: '(geen naam)' });
  const a = el('a', { className: 'player', href: '#spelers', textContent: name, title: `${name} opzoeken bij Spelers` });
  a.addEventListener('click', (e) => {
    e.preventDefault();
    findPlayer(name);
  });
  return a;
}

/** A coloured square for a company. */
const swatch = (c) => el('span', { className: 'swatch', style: `background:${CHAINS[c]?.color ?? 'var(--axis)'}` });

/** A company: its colour and name. */
const chainTag = (c) => el('span', { className: 'chain' }, swatch(c), chainName(c));

/** A green dot (or grey, with `always`) for whether a player had the game open in the last minute. */
const dot = (online, always = false) =>
  online || always ? el('span', { className: 'dot' + (online ? ' on' : ''), title: online ? 'Nu online' : 'Niet online' }) : null;

/** A small label next to a name. */
const badge = (text, cls = '') => el('span', { className: 'badge ' + cls, textContent: text });

/** Facts as a <dl>: each [label, value] pair in its own <div>, so the pairs can flow in a grid. */
const factList = (facts) => el('dl', { className: 'facts' }, ...facts.map(([k, v]) => el('div', {}, el('dt', { textContent: k }), el('dd', {}, v))));

/** Dark text on a light company colour (JobQ's yellow), white on the others. */
function inkOn(hex) {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.3 ? '#151515' : '#fff';
}

/** Messages from api.php, in words. */
const ERRORS = {
  'Unknown action': OUTDATED,
  'Unknown game': 'Dit potje bestaat niet (meer).',
  'Unknown player': 'Die speler bestaat niet (meer).',
  'Bad request': 'De server begreep het verzoek niet.',
  'Bad email': 'Dat is geen geldig e-mailadres.',
};

/** What went wrong with an answer from post(), in words. */
function problem(r) {
  if (!r.status) return OFFLINE;
  return ERRORS[r.out.error] ?? `Dat lukte niet: ${r.out.error ?? 'fout ' + r.status}`;
}

/** Shows `text` in a message line; `bad` makes it red. */
function say(box, text, bad = false) {
  box.textContent = text;
  box.classList.toggle('bad', bad);
}

// ─── Server and login ─────────────────────────────────────────────────────

let password = store.get(KEY_PASSWORD);

/** An admin action at api.php: { ok, status, out }. Status 0 (and out {}) when the server can't be reached. */
async function post(action, extra = {}) {
  let res;
  try {
    res = await fetch(API, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ t: 'admin', ...extra, action, password }),
    });
  } catch {
    return { ok: false, status: 0, out: {} };
  }
  let out = null;
  try {
    out = await res.json();
  } catch {}
  if (!out || typeof out !== 'object') out = { error: `geen geldig antwoord van api.php (HTTP ${res.status}); kijk in de PHP-foutlog` };
  return { ok: res.ok, status: res.status, out };
}

/**
 * Whether an answer from api.php got through. When it didn't, says why: at the login when there's no way in (no
 * password set, a wrong one) or nothing shows yet; in the header when the server can't be reached.
 */
function gotIn(r) {
  if (r.out.error === 'No password set') {
    showLogin(
      'Er is nog geen beheerwachtwoord ingesteld. Zet dit in config.php naast api.php (op de server /srv/liquidate/site/config.php):',
      "define('LIQUIDATE_ADMIN_PASSWORD', 'kies-een-lang-wachtwoord');",
    );
    return false;
  }
  if (r.out.error === 'Wrong password') {
    store.remove(KEY_PASSWORD);
    password = null;
    showLogin('Dat wachtwoord klopt niet.');
    return false;
  }
  if (!r.status) {
    if ($('dash').hidden) showLogin(OFFLINE);
    else say($('status'), 'Server niet bereikbaar', true);
    return false;
  }
  if ($('dash').hidden) {
    $('login').hidden = true;
    $('dash').hidden = false;
    $('tabs').hidden = false;
    $('actions').hidden = false;
  }
  return true;
}

/** An action's answer, or null after saying what went wrong in `box` (or at the login, see gotIn). */
async function call(action, extra, box) {
  const r = await post(action, extra);
  if (!gotIn(r)) {
    if (!r.status) say(box, OFFLINE, true);
    return null;
  }
  if (r.ok && !r.out.error) return r.out;
  say(box, problem(r), true);
  return null;
}

/** Back to the login, with a message (and a code sample to copy). */
function showLogin(message = '', code) {
  $('dash').hidden = true;
  $('tabs').hidden = true;
  $('actions').hidden = true;
  $('login').hidden = false;
  const box = $('login-error');
  box.textContent = message;
  if (code) box.append(el('code', { textContent: code }));
}

// ─── Tabs ─────────────────────────────────────────────────────────────────

/** The data behind the tabs: how to load it, and when that last worked (0 = load it when a tab needs it). */
const SOURCES = {
  overview: { load: loadOverview, at: 0 },
  games: { load: loadGames, at: 0 },
  game: { load: loadGame, at: 0 },
  players: { load: loadPlayers, at: 0 },
  server: { load: loadServer, at: 0 },
};

let tab = TABS[0];
let gameId = 0; // the game open on the Potjes tab (#potjes/<id>), 0 = the list

/** What the open tab shows. */
const needs = () => (tab.key === 'potjes' && gameId ? ['game'] : tab.needs);

/** Opens the tab in the address (#spelers, #potjes/12), else the last one. */
function openTab() {
  const [key, arg = ''] = (location.hash.slice(1) || store.get(KEY_TAB) || '').split('/');
  tab = TABS.find((t) => t.key === key) ?? TABS[0];
  const id = tab.key === 'potjes' && /^\d+$/.test(arg) ? Number(arg) : 0;
  if (id !== gameId) {
    gameId = id;
    detail = null;
    SOURCES.game.at = 0;
    $('game-body').replaceChildren();
    say($('game-result'), '');
  }
  const hash = '#' + tab.key + (gameId ? '/' + gameId : '');
  if (location.hash !== hash) history.replaceState(null, '', hash);
  store.set(KEY_TAB, tab.key);
  document.title = `${gameId ? 'Potje' : tab.title} · Liquidate beheer`;
  for (const a of $('tabs').children) {
    if (a.dataset.key === tab.key) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }
  for (const t of TABS) $('panel-' + t.key).hidden = t !== tab;
  $('games-list').hidden = gameId > 0;
  $('game-detail').hidden = gameId === 0;
  hideTip();
  if (password) refresh(false);
}

/** Loads what the open tab shows: everything (`all`), or only what is missing or older than REFRESH_MS. */
async function refresh(all) {
  const due = needs().filter((k) => all || Date.now() - SOURCES[k].at > REFRESH_MS);
  if (!due.length) return;
  const panel = $('panel-' + tab.key);
  panel.classList.add('loading');
  $('refresh').disabled = true;
  const done = await Promise.all(due.map((k) => SOURCES[k].load()));
  panel.classList.remove('loading');
  $('refresh').disabled = false;
  if (done.every(Boolean)) say($('status'), 'Bijgewerkt ' + clock.format(new Date()));
}

/** Records that a source loaded; returns true. */
function loaded(key) {
  SOURCES[key].at = Date.now();
  return true;
}

// ─── Overzicht ────────────────────────────────────────────────────────────

const ACTIVE = [
  { label: 'Op die dag', c: 1, value: (r) => r.dau },
  { label: 'In 7 dagen', c: 2, value: (r) => r.wau },
  { label: 'In 30 dagen', c: 3, value: (r) => r.mau },
];
const STARTED = [
  { label: 'Online gestart', c: 1, value: (r) => r.online },
  { label: 'Tegen de computer', c: 2, value: (r) => r.local },
];
const FINISHED = [{ label: 'Online afgerond', c: 3, value: (r) => r.finished }];
const DEVICES = [{ label: 'Nieuwe apparaten', c: 1, value: (r) => r.devices }];
const validPeriod = (p) => (PERIODS.some(([k]) => k === p) ? p : '30');

let period = validPeriod(store.get(KEY_PERIOD));
let overview = null; // see prepare()

/** The usage counts and totals (action overview) for the chosen period. */
async function loadOverview() {
  const want = period;
  const r = await post('overview', { days: Number(want) });
  if (!gotIn(r)) return false;
  if (want !== period) return true; // another period was picked meanwhile
  if (!r.ok || !r.out.today || !r.out.totals) {
    say($('range'), r.ok ? OUTDATED : problem(r), true);
    return false;
  }
  overview = prepare(r.out, Number(want));
  renderOverview();
  return loaded('overview');
}

/**
 * One row per day up to today, with every count of that day: from the first day with any count (like api.php's
 * series), but never before the start of the period (0 days = Alles).
 */
function prepare(raw, days) {
  const active = raw.active ?? [];
  const devices = raw.newDevices ?? [];
  const games = raw.games ?? [];
  let from = raw.today;
  for (const list of [active, devices, games]) for (const r of list) if (r.day < from) from = r.day;
  if (days > 0 && from < addDay(raw.today, 1 - days)) from = addDay(raw.today, 1 - days);
  const rows = [];
  const at = new Map();
  for (let day = from; day <= raw.today; day = addDay(day, 1)) {
    at.set(day, rows.length);
    rows.push({ day, dau: 0, wau: 0, mau: 0, devices: 0, online: 0, local: 0, finished: 0 });
  }
  const row = (day) => rows[at.get(day)];
  for (const r of active) if (row(r.day)) Object.assign(row(r.day), { dau: r.dau | 0, wau: r.wau | 0, mau: r.mau | 0 });
  for (const r of devices) if (row(r.day)) row(r.day).devices += r.n | 0;
  for (const r of games) if (row(r.day)) Object.assign(row(r.day), { online: r.online | 0, local: r.local | 0, finished: r.finished | 0 });
  return { today: raw.today, totals: raw.totals, rows };
}

function renderOverview() {
  if (!overview) return;
  const rows = overview.rows;
  const days = rows.length;
  say($('range'), days === 1 ? 'alleen vandaag' : `${dateText(rows[0].day, { day: 'numeric', month: 'short', year: 'numeric' })} – vandaag (${num.format(days)} dagen)`);
  renderTiles(rows);
  legend($('legend-active'), ACTIVE.map((s) => [s, 'line']));
  legend($('legend-games'), [...STARTED.map((s) => [s, 'rect']), ...FINISHED.map((s) => [s, 'line'])]);
  chart($('chart-active'), { type: 'line', rows, series: ACTIVE, name: 'Actieve gebruikers per dag' });
  chart($('chart-games'), { type: 'bar', rows, series: STARTED, overlay: FINISHED, name: 'Potjes per dag', total: 'Gestart' });
  chart($('chart-devices'), { type: 'bar', rows, series: DEVICES, name: 'Nieuwe apparaten per dag' });
  renderDays(rows);
}

function renderTiles(rows) {
  const t = overview.totals;
  const g = t.games ?? {};
  const today = rows[rows.length - 1];
  const inPeriod = period === '0' ? 'sinds het begin' : 'in deze periode';
  const tiles = [
    ['Apparaten', t.devices, `+${num.format(sum(rows, (r) => r.devices))} ${inPeriod}`],
    ['Actief vandaag', today.dau, `7 dagen: ${num.format(today.wau)} · 30 dagen: ${num.format(today.mau)}`],
    ['Spelers met naam', t.players, 'een naam geclaimd'],
    ['E-mailadressen', t.emails, t.players ? `${pct.format((t.emails ?? 0) / t.players)} van de spelers` : ''],
    ['Pushabonnementen', t.push, 'browsers met meldingen aan'],
    ['Potjes in lobby', g.lobby, 'wachten op de start'],
    ['Potjes bezig', g.active, `${num.format(sum(rows, (r) => r.online))} online gestart ${inPeriod}`],
    ['Potjes klaar', g.over, `${num.format(sum(rows, (r) => r.finished))} afgerond ${inPeriod}`],
  ];
  $('tiles').replaceChildren(
    ...tiles.map(([label, value, note]) =>
      el(
        'section',
        { className: 'card tile' },
        el('div', { className: 'label', textContent: label }),
        el('div', { className: 'value', textContent: typeof value === 'number' ? num.format(value) : '–' }),
        el('div', { className: 'note', textContent: note }),
      ),
    ),
  );
}

/** A legend from [series, 'rect' | 'line'] pairs. */
function legend(box, items) {
  box.replaceChildren(...items.map(([s, shape]) => el('li', {}, el('span', { className: `key-${shape} b${s.c}` }), s.label)));
}

function renderDays(rows) {
  table(
    $('table-days'),
    ['Datum', ...['Nieuwe apparaten', 'Actief', '7 dagen', '30 dagen', 'Online gestart', 'Tegen de computer', 'Online afgerond'].map(numCol)],
    [...rows].reverse().map((r) => ({
      cells: [
        dateText(r.day, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }),
        ...[r.devices, r.dau, r.wau, r.mau, r.online, r.local, r.finished].map((v) => num.format(v)),
      ],
    })),
  );
}

// ─── Charts (inline SVG) ──────────────────────────────────────────────────

/** A round axis maximum with about four steps of 1, 2 or 5 × 10ⁿ (counts, so never below 1). */
function niceScale(max) {
  const rough = Math.max(max, 1) / 4;
  const pow = 10 ** Math.floor(Math.log10(rough));
  const step = Math.max(1, [1, 2, 5, 10].map((m) => m * pow).find((s) => s >= rough));
  return { step, max: Math.max(step, Math.ceil(max / step) * step) };
}

/** Rectangle with rounded top corners (the data end); square at the baseline. */
function topRounded(x, y, w, h, r) {
  r = Math.max(0, Math.min(r, w / 2, h));
  return `M${x},${y + h}V${y + r}A${r},${r} 0 0 1 ${x + r},${y}H${x + w - r}A${r},${r} 0 0 1 ${x + w},${y + r}V${y + h}Z`;
}

const charts = new Map(); // host → last options, re-drawn when the host resizes (also when its tab opens)
let hideTip = () => {}; // hides the tooltip and markers of the chart that shows them
const resize = new ResizeObserver((entries) => {
  for (const e of entries) if (charts.has(e.target)) draw(e.target, charts.get(e.target));
});

function chart(host, opts) {
  if (!charts.has(host)) resize.observe(host);
  charts.set(host, opts);
  draw(host, opts);
}

/**
 * Draws a chart: `line` (one line per series) or `bar` (the series stacked per day, plus optional `overlay` series
 * drawn as lines on the same axis). `total` labels the sum of the stacked series in the tooltip.
 */
function draw(host, { type, rows, series, overlay = [], name, total }) {
  const width = Math.floor(host.clientWidth);
  if (!width) return;
  const height = width < 520 ? 190 : 230;
  const n = rows.length;
  const lines = type === 'line' ? series : overlay;
  const totals = type === 'bar' ? rows.map((r) => sum(series, (s) => s.value(r))) : [];
  let peak = 0;
  for (const v of totals) peak = Math.max(peak, v);
  for (const r of rows) for (const s of lines) peak = Math.max(peak, s.value(r));
  const scale = niceScale(peak);
  const ticks = [];
  for (let v = 0; v <= scale.max; v += scale.step) ticks.push(v);
  const left = 10 + Math.max(...ticks.map((v) => num.format(v).length)) * 7;
  const right = lines.length ? (type === 'bar' ? 44 : 36) : 6;
  const top = 12;
  const bottom = 26;
  const pw = width - left - right;
  const ph = height - top - bottom;
  const band = pw / n;
  const x = (i) => left + band * (i + 0.5);
  const y = (v) => top + ph - (v / scale.max) * ph;
  const parts = [];

  for (const v of ticks) {
    parts.push(`<line class="${v ? 'grid' : 'base'}" x1="${left}" x2="${width - right}" y1="${y(v)}" y2="${y(v)}"/>`);
    parts.push(`<text class="tick" x="${left - 8}" y="${y(v) + 4}" text-anchor="end">${num.format(v)}</text>`);
  }
  // Date labels, counted back from today so today always has one.
  const every = Math.max(1, Math.ceil(66 / band));
  const long = n > 300;
  for (let i = n - 1; i >= 0; i -= every) {
    const tx = Math.min(Math.max(x(i), left + 24), width - 24);
    const text = dateText(rows[i].day, long ? { day: 'numeric', month: 'short', year: '2-digit' } : { day: 'numeric', month: 'short' });
    parts.push(`<text class="tick" x="${tx}" y="${height - 6}" text-anchor="middle">${text}</text>`);
  }
  parts.push(`<rect class="wash" data-r="wash" x="0" y="${top}" width="0" height="${ph}" visibility="hidden"/>`);

  // Stacked columns: ≤ 24px wide, a 2px surface gap between neighbours and between segments.
  const w = Math.max(1, Math.min(24, band - 2));
  if (type === 'bar') {
    rows.forEach((r, i) => {
      const shown = series.filter((s) => s.value(r) > 0);
      let acc = 0;
      shown.forEach((s, j) => {
        const v = s.value(r);
        const y0 = y(acc);
        const y1 = y(acc + v);
        acc += v;
        const h = y0 - y1 - (j ? 2 : 0);
        if (h <= 0) return;
        const bx = x(i) - w / 2;
        const d = j === shown.length - 1 ? topRounded(bx, y1, w, h, 4) : `M${bx},${y1}h${w}v${h}h${-w}Z`;
        parts.push(`<path class="f${s.c}" d="${d}"/>`);
      });
    });
  }
  if (lines.length) {
    for (const s of lines) {
      const pts = rows.map((r, i) => `${x(i).toFixed(1)},${y(s.value(r)).toFixed(1)}`);
      if (n > 1) parts.push(`<path class="line k${s.c}" d="M${pts.join('L')}"/>`);
    }
    // End dots, and the latest values where they don't collide.
    const ends = lines.map((s) => ({ s, v: s.value(rows[n - 1]), y: y(s.value(rows[n - 1])) })).sort((a, b) => a.y - b.y);
    let lastY = -Infinity;
    for (const e of ends) {
      parts.push(`<circle class="f${e.s.c} ring" cx="${x(n - 1)}" cy="${e.y}" r="4"/>`);
      if (e.y - lastY >= 14) {
        parts.push(`<text class="endval" x="${x(n - 1) + (type === 'bar' ? w / 2 + 5 : 8)}" y="${e.y + 4}">${num.format(e.v)}</text>`);
        lastY = e.y;
      }
    }
  }
  parts.push(`<line class="cross" data-r="cross" x1="0" x2="0" y1="${top}" y2="${top + ph}" visibility="hidden"/>`);
  parts.push(`<g data-r="dots"></g>`);
  parts.push(`<rect x="${left}" y="${top}" width="${pw}" height="${ph}" fill="transparent"/>`);

  host.innerHTML =
    `<svg viewBox="0 0 ${width} ${height}" height="${height}" tabindex="0" role="img" ` +
    `aria-label="${name}; de getallen staan ook in de tabel ‘Alle cijfers per dag’">${parts.join('')}</svg>`;
  const svg = host.firstChild;
  const wash = svg.querySelector('[data-r=wash]');
  const cross = svg.querySelector('[data-r=cross]');
  const dots = svg.querySelector('[data-r=dots]');
  let current = n - 1;

  const show = (i, clientX, clientY) => {
    if (hideTip !== hide) hideTip();
    hideTip = hide;
    current = i;
    const r = rows[i];
    if (type === 'bar') {
      const ww = Math.max(band, 6);
      wash.setAttribute('x', x(i) - ww / 2);
      wash.setAttribute('width', ww);
      wash.setAttribute('visibility', 'visible');
    } else {
      cross.setAttribute('x1', x(i));
      cross.setAttribute('x2', x(i));
      cross.setAttribute('visibility', 'visible');
    }
    dots.innerHTML = lines.map((s) => `<circle class="f${s.c} ring" cx="${x(i)}" cy="${y(s.value(r))}" r="4"/>`).join('');
    const box = svg.getBoundingClientRect();
    const px = clientX ?? box.left + (x(i) / width) * box.width;
    const py = clientY ?? box.top + top;
    tooltip(r, type, series, overlay, total, px, py);
  };
  const hide = () => {
    wash.setAttribute('visibility', 'hidden');
    cross.setAttribute('visibility', 'hidden');
    dots.innerHTML = '';
    $('tip').hidden = true;
  };
  const indexAt = (clientX) => {
    const box = svg.getBoundingClientRect();
    const px = ((clientX - box.left) / box.width) * width;
    return Math.max(0, Math.min(n - 1, Math.floor((px - left) / band)));
  };
  svg.addEventListener('pointermove', (e) => show(indexAt(e.clientX), e.clientX, e.clientY));
  svg.addEventListener('pointerdown', (e) => show(indexAt(e.clientX), e.clientX, e.clientY));
  // With a finger the tooltip stays until you tap somewhere else.
  svg.addEventListener('pointerleave', (e) => e.pointerType === 'mouse' && hide());
  svg.addEventListener('focus', () => show(current));
  svg.addEventListener('blur', hide);
  svg.addEventListener('keydown', (e) => {
    const step = { ArrowLeft: -1, ArrowRight: 1, Home: -n, End: n }[e.key];
    if (!step) return;
    e.preventDefault();
    show(Math.max(0, Math.min(n - 1, current + step)));
  });
}

function tooltip(r, type, series, overlay, total, px, py) {
  const tip = $('tip');
  const date = dateText(r.day, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }) + (r.day === overview?.today ? ' (loopt nog)' : '');
  const line = (value, label, key, cls) =>
    el('div', { className: 'row' + (cls ? ' ' + cls : '') }, el('span', { className: key }), el('b', { textContent: num.format(value) }), el('span', { textContent: label }));
  const bars = type === 'bar';
  const list = bars ? [...series].reverse() : series; // same order as the stack
  tip.replaceChildren(el('div', { className: 'date', textContent: date }), ...list.map((s) => line(s.value(r), s.label, `key-${bars ? 'rect' : 'line'} b${s.c}`)));
  if (total && series.length > 1) tip.append(line(sum(series, (s) => s.value(r)), total, 'key-none', 'total'));
  for (const s of overlay) tip.append(line(s.value(r), s.label, `key-line b${s.c}`, total ? 'apart' : ''));
  tip.hidden = false;
  const w = tip.offsetWidth;
  const h = tip.offsetHeight;
  let left = px + 14;
  if (left + w > innerWidth - 8) left = px - 14 - w;
  tip.style.left = Math.max(8, left) + 'px';
  tip.style.top = Math.max(8, Math.min(py - h / 2, innerHeight - h - 8)) + 'px';
}

// ─── Potjes: the list ─────────────────────────────────────────────────────

const STATUSES = [
  ['all', 'Alle'],
  ['lobby', 'Lobby'],
  ['active', 'Bezig'],
  ['over', 'Klaar'],
];
const STATUS_NAMES = { lobby: 'Lobby', active: 'Bezig', over: 'Klaar' };
let gamesQuery = { status: STATUSES.some(([k]) => k === store.get(KEY_STATUS)) ? store.get(KEY_STATUS) : 'all', q: '', page: 1 };
let gamesList = { games: [], total: 0, page: 1, pages: 1, error: '' };
let gamesTimer = 0;

/** One page of games (action games), filtered by status and the search box. */
async function loadGames() {
  const want = JSON.stringify(gamesQuery);
  const { status, q, page } = gamesQuery;
  const r = await post('games', { status: status === 'all' ? '' : status, q, page });
  if (!gotIn(r)) return false;
  if (want !== JSON.stringify(gamesQuery)) return true; // the filter changed meanwhile
  if (r.ok && Array.isArray(r.out.games)) {
    gamesList = { games: r.out.games, total: r.out.total ?? r.out.games.length, page: r.out.page ?? page, pages: Math.max(1, r.out.pages ?? 1), error: '' };
    gamesQuery.page = gamesList.page;
  } else gamesList = { games: [], total: 0, page: 1, pages: 1, error: r.ok ? OUTDATED : problem(r) };
  renderGames();
  return gamesList.error ? false : loaded('games');
}

/** Opens the games list searched on `q` (a name), with every status. */
function findGames(q) {
  $('game-q').value = q;
  gamesQuery = { status: 'all', q, page: 1 };
  press($('game-status'), 'all');
  SOURCES.games.at = 0;
  go('#potjes');
}

/** The seats of a game in a row: who is on turn in bold, a green dot when online, invited seats grey. */
function seatsCell(g) {
  const out = el('span', { className: 'seats' });
  (g.seats ?? []).forEach((s, i) => {
    if (i) out.append(', ');
    const turn = g.status === 'active' && s.seat === g.actor;
    const title = [s.name || '(geen naam)', turn ? 'aan zet' : '', s.joined === false ? 'uitgenodigd' : '', s.online ? 'online' : ''].filter(Boolean).join(' · ');
    out.append(el('span', { className: 'seat' + (turn ? ' turn' : '') + (s.joined === false ? ' invited' : ''), title }, dot(s.online), s.name || '(geen naam)'));
  });
  return out;
}

/** "Klaar · wint: Anna" for a finished game, else the status in a badge. */
function statusCell(g) {
  const b = badge(STATUS_NAMES[g.status] ?? g.status, g.status);
  if (g.status !== 'over' || !g.winners?.length) return b;
  const names = g.winners.map((w) => g.seats.find((s) => s.seat === w)?.name || `stoel ${w + 1}`);
  return [b, el('span', { className: 'muted', textContent: ` wint: ${names.join(' & ')}` })];
}

function renderGames() {
  const { games, total, page, pages, error } = gamesList;
  const q = gamesQuery.q;
  $('games-sub').textContent = error ? '' : `${plural(total, 'potje', 'potjes')}${q ? ` met ‘${q}’` : ''}, laatst bijgewerkt eerst. Klik op een potje voor alles erover.`;
  table(
    $('table-games'),
    ['Code', wrapCol('Spelers'), 'Status', numCol('Zetten'), 'Laatst bijgewerkt', 'Gestart'],
    games.map((g) => ({
      cells: [
        el('a', { className: 'code', href: `#potjes/${g.id}`, textContent: g.code }),
        seatsCell(g),
        statusCell(g),
        el('span', { textContent: num.format(g.moves ?? 0), title: `${plural(g.turns ?? 0, 'beurt', 'beurten')}` }),
        ago(g.updated),
        g.started ? timeText(g.started) : none(g.created ? `nog niet gestart; aangemaakt ${timeText(g.created)}` : 'nog niet gestart'),
      ],
      href: `#potjes/${g.id}`,
    })),
    error || (q ? 'Geen potjes gevonden.' : gamesQuery.status === 'all' ? 'Nog geen potjes.' : 'Geen potjes met deze status.'),
  );
  $('games-pager').hidden = pages <= 1;
  $('games-page').textContent = `Pagina ${num.format(page)} van ${num.format(pages)}`;
  $('games-prev').disabled = page <= 1;
  $('games-next').disabled = page >= pages;
}

function gamesPage(step) {
  gamesQuery.page = Math.max(1, gamesQuery.page + step);
  SOURCES.games.at = 0;
  refresh(false);
}

// ─── Potjes: one game ─────────────────────────────────────────────────────

let detail = null; // { game, state, moves, chat } of the open game (action game)

/** The open game (#potjes/<id>). */
async function loadGame() {
  const id = gameId;
  if (!id) return true;
  const r = await post('game', { id });
  if (!gotIn(r)) return false;
  if (id !== gameId) return true; // another game was opened meanwhile
  if (!r.ok || !r.out.game) {
    detail = null;
    $('game-body').replaceChildren(el('section', { className: 'card' }, el('p', { className: 'empty', textContent: r.ok ? OUTDATED : problem(r) })));
    return false;
  }
  detail = r.out;
  renderGame();
  return loaded('game');
}

/** The seat that has to act (-1 when the game is over), as actor() in src/core/engine.ts. */
const actorOf = (s) => (s.phase === 'over' ? -1 : s.phase === 'dispose' ? (s.merge?.decider ?? -1) : s.turn);

function renderGame() {
  const { game: g, state: s } = detail;
  CHAINS = g.options?.companies === 'classic' ? CHAIN_SETS.classic : CHAIN_SETS.liquidate;
  const name = (seat) => g.seats.find((x) => x.seat === seat)?.name || `stoel ${seat + 1}`;
  document.title = `Potje ${g.code} · Liquidate beheer`;
  const moves = detail.moves ?? [];
  $('game-body').replaceChildren(
    ...[
      gameHead(g, s, name),
      s ? boardCard(s) : null,
      s ? playersCard(g, s, name) : seatsCard(g),
      s || moves.length ? movesCard(moves, name) : null,
      chatCard(detail.chat ?? [], name),
      rawCard(),
    ].filter(Boolean),
  );
}

/** What happens now, in words. */
function phaseText(g, s, name) {
  if (!s) return g.status === 'over' ? 'Afgelopen zonder te beginnen.' : 'In de lobby: wacht tot de host op Start drukt.';
  if (s.phase === 'over') {
    const end = [...(s.log ?? [])].reverse().find((e) => e.k === 'over');
    const why =
      end?.reason === 'declared'
        ? 'het einde werd verklaard'
        : end?.reason === 'stuck'
          ? 'niemand kon nog een tegel leggen'
          : end?.reason === 'resign'
            ? `${(s.resigned ?? []).map(name).join(' en ') || 'iemand'} gaf op`
            : '';
    return 'Afgelopen' + (why ? `: ${why}.` : '.');
  }
  const who = name(actorOf(s));
  const m = s.merge;
  switch (s.phase) {
    case 'place':
      return `${who} is aan zet en legt een tegel.`;
    case 'found':
      return `${who} kiest welk bedrijf er wordt opgericht (met ${tileLabel(s.pending)}).`;
    case 'survivor':
      return `${who} kiest welk bedrijf overblijft: ${(m?.chains ?? []).map(chainName).join(', ')}.`;
    case 'order':
      return `${who} kiest welk bedrijf het eerst wordt overgenomen: ${(m?.defunct ?? []).map(chainName).join(', ')}.`;
    case 'dispose':
      return `${who} kiest: aandelen ${chainName(m?.current)} verkopen, ruilen of houden (overname door ${chainName(m?.survivor)}).`;
    case 'buy':
      return `${who} koopt of verkoopt aandelen (of slaat over).`;
    default:
      return `Fase: ${s.phase}.`;
  }
}

function gameHead(g, s, name) {
  const joined = g.seats.filter((x) => x.joined !== false).length;
  const winners = (g.winners ?? []).map(name);
  const facts = [
    ['Status', statusCell(g)],
    ['Spelers', `${joined}${g.max ? ` van max. ${g.max}` : ''}${joined < g.seats.length ? ` (+${g.seats.length - joined} uitgenodigd)` : ''}`],
    ['Host', g.host >= 0 ? playerLink(name(g.host)) : none()],
    ['Regels', g.options?.market ? 'beurs als derde aandeelhouder (twee spelers)' : 'gewoon'],
    ['Bedrijven', g.options?.companies === 'classic' ? 'klassiek (Airport … Continental)' : 'Liquidate (idirect … Notizy)'],
    ['Beurten', num.format(s?.turns ?? g.turns ?? 0)],
    ['Zetten', num.format(s?.moves ?? g.moves ?? 0)],
    ['Aangemaakt', when(g.created)],
    ['Gestart', g.started ? timeText(g.started) : none()],
    ['Laatst bijgewerkt', g.updated ? [timeText(g.updated), el('span', { className: 'muted', textContent: ` (${agoText(g.updated)})` })] : none()],
    g.ended ? ['Afgelopen', timeText(g.ended)] : null,
    winners.length ? [winners.length > 1 ? 'Winnaars' : 'Winnaar', winners.join(' & ')] : null,
    ['Chat', plural(detail.chat?.length ?? g.chat ?? 0, 'bericht', 'berichten')],
    ['Id', String(g.id)],
  ].filter(Boolean);
  return el(
    'section',
    { className: 'card' },
    el('h2', { className: 'game-title' }, `Potje ${g.code}`),
    el('p', { className: 'sub phase', textContent: phaseText(g, s, name) }),
    factList(facts),
  );
}

/** Sizes of the seven companies on `board`. */
function chainSizes(board) {
  const sizes = CHAINS.map(() => 0);
  for (const v of board) if (v >= 0 && v < CHAINS.length) sizes[v]++;
  return sizes;
}

/** The board as a 12 × 9 grid (columns 1–12, rows A–I), the last tile placed outlined, next to the companies. */
function boardCard(s) {
  const board = s.board ?? [];
  const last = [...(s.log ?? [])].reverse().find((e) => e.k === 'place')?.tile ?? -1;
  const sizes = chainSizes(board);
  const grid = el('div', { className: 'board', role: 'img' });
  grid.setAttribute('aria-label', `Het bord: ${CHAINS.map((c, i) => (sizes[i] ? `${c.name} ${sizes[i]}` : '')).filter(Boolean).join(', ') || 'nog geen bedrijven'}`);
  grid.append(el('span', { className: 'corner' }));
  for (let c = 0; c < COLS; c++) grid.append(el('span', { className: 'head', textContent: String(c + 1) }));
  for (let r = 0; r < ROWS; r++) {
    grid.append(el('span', { className: 'head', textContent: ROW_LETTERS[r] }));
    for (let c = 0; c < COLS; c++) {
      const t = r * COLS + c;
      const v = board[t] ?? -1;
      const label = tileLabel(t);
      let cell;
      if (v >= 0 && v < CHAINS.length) {
        cell = el('span', { className: 'cell chain-cell', textContent: CHAINS[v].mark, title: `${label}: ${CHAINS[v].name}` });
        cell.style.background = CHAINS[v].color;
        cell.style.color = inkOn(CHAINS[v].color);
      } else if (v === LOOSE) cell = el('span', { className: 'cell loose', title: `${label}: los gebouw` });
      else cell = el('span', { className: 'cell empty', title: `${label}: leeg` }, el('i', { textContent: label }));
      if (t === last) {
        cell.classList.add('last');
        cell.title += ' (laatst gelegd)';
      }
      grid.append(cell);
    }
  }
  const players = s.players ?? [];
  const chainRows = CHAINS.map((ch, c) => {
    const size = sizes[c];
    const bank = SHARES - sum(players, (p) => p.shares?.[c] ?? 0);
    return {
      cells: [chainTag(c), size ? num.format(size) : none(), size ? money.format(sharePrice(c, size)) : none(), num.format(bank), size >= SAFE_SIZE ? 'veilig' : ''],
      cls: size ? '' : 'off',
    };
  });
  const companies = el('table');
  table(companies, ['Bedrijf', numCol('Grootte'), numCol('Koers'), numCol('Bank'), ''], chainRows);
  return el(
    'section',
    { className: 'card' },
    el('h2', {}, 'Bord'),
    el(
      'p',
      { className: 'sub' },
      `${plural(board.filter((v) => v !== -1).length, 'tegel', 'tegels')} op het bord, ${plural(s.pile?.length ?? 0, 'tegel', 'tegels')} in de stapel.`,
      last >= 0 ? ` Omlijnd: de laatst gelegde tegel (${tileLabel(last)}).` : '',
    ),
    el(
      'div',
      { className: 'board-row' },
      el('div', { className: 'board-wrap' }, grid, el('ul', { className: 'legend board-legend' }, el('li', {}, el('span', { className: 'key-rect loose-key' }), 'los gebouw'), el('li', {}, el('span', { className: 'key-rect empty-key' }), 'leeg'))),
      el('div', { className: 'table-wrap companies' }, companies),
    ),
  );
}

/** Everyone's cash, shares and tiles (the server sees all hands). */
function playersCard(g, s, name) {
  const players = s.players ?? [];
  const sizes = chainSizes(s.board ?? []);
  const actor = actorOf(s);
  const result = new Map((s.result ?? []).map((r) => [r.seat, r]));
  const resigned = new Set(s.resigned ?? []);
  const rows = players.map((p, seat) => {
    const seatInfo = g.seats.find((x) => x.seat === seat);
    const worth = (p.cash ?? 0) + CHAINS.reduce((w, _, c) => w + (p.shares?.[c] ?? 0) * sharePrice(c, sizes[c]), 0);
    const shares = CHAINS.map((ch, c) => [c, p.shares?.[c] ?? 0])
      .filter(([, n]) => n > 0)
      .map(([c, n]) => {
        const chip = el('span', { className: 'share', title: `${plural(n, 'aandeel', 'aandelen')} ${chainName(c)}` }, el('b', { textContent: CHAINS[c].mark }), String(n));
        chip.style.setProperty('--c', CHAINS[c].color);
        chip.style.setProperty('--c-ink', inkOn(CHAINS[c].color));
        return chip;
      });
    const place = result.get(seat)?.place;
    return {
      cells: [
        el('span', { className: 'muted', textContent: String(seat + 1) }),
        el(
          'span',
          { className: 'who' },
          dot(seatInfo?.online, true),
          playerLink(name(seat)),
          seat === actor ? badge('aan zet', 'turn') : null,
          seat === g.host ? badge('host') : null,
          resigned.has(seat) ? badge('gaf op', 'over') : null,
        ),
        money.format(p.cash ?? 0),
        shares.length ? el('span', { className: 'shares' }, shares) : none(),
        (p.hand ?? []).length ? el('span', { className: 'hand' }, (p.hand ?? []).map((t) => el('span', { className: 'tile-chip', textContent: tileLabel(t) }))) : none(),
        el('span', { textContent: money.format(worth), title: 'Geld plus aandelen tegen de huidige koers, zonder bonussen' }),
        s.result ? (place === 1 ? el('b', { textContent: 'winnaar' }) : place ? `${place}e` : none()) : null,
      ],
      cls: seat === actor ? 'current' : '',
    };
  });
  const host = el('table');
  table(host, [numCol('#'), 'Speler', numCol('Geld'), 'Aandelen', 'Tegels in hand', numCol('Waarde'), s.result ? 'Plaats' : null], rows, 'Geen spelers.');
  return el(
    'section',
    { className: 'card' },
    el('h2', {}, 'Spelers'),
    el('p', { className: 'sub' }, 'Geld, aandelen en tegels van iedereen; alleen de server (en dus deze pagina) ziet alle tegels. Waarde: geld plus aandelen tegen de huidige koers.'),
    el('div', { className: 'table-wrap' }, host),
  );
}

/** The seats in the lobby (no game state yet). */
function seatsCard(g) {
  const host = el('table');
  table(
    host,
    [numCol('#'), 'Speler', 'Status'],
    g.seats.map((x) => ({
      cells: [
        el('span', { className: 'muted', textContent: String(x.seat + 1) }),
        el('span', { className: 'who' }, dot(x.online, true), playerLink(x.name), x.seat === g.host ? badge('host') : null),
        x.joined === false ? el('span', { className: 'muted', textContent: 'uitgenodigd, nog niet ingegaan' }) : 'doet mee',
      ],
    })),
    'Nog niemand.',
  );
  return el('section', { className: 'card' }, el('h2', {}, 'Spelers'), el('div', { className: 'table-wrap' }, host));
}

/** An action (src/core/engine.ts Action) in words, with companies by colour and name. */
function actionText(a) {
  if (!a || typeof a !== 'object') return String(a);
  switch (a.t) {
    case 'place':
      return `legt ${tileLabel(a.tile)}`;
    case 'found':
      return ['richt ', chainTag(a.chain), ' op'];
    case 'survivor':
      return ['kiest ', chainTag(a.chain), ' als overblijver'];
    case 'order':
      return ['neemt eerst ', chainTag(a.chain), ' over'];
    case 'dispose': {
      const sell = a.sell | 0;
      const trade = a.trade | 0;
      if (!sell && !trade) return 'houdt de aandelen';
      return [sell ? `verkoopt ${sell}` : '', sell && trade ? ', ' : '', trade ? `ruilt ${trade} (2 voor 1)` : ''].filter(Boolean).join('') + ', houdt de rest';
    }
    case 'buy': {
      const shares = (list) => {
        const counts = new Map();
        for (const c of list) counts.set(c, (counts.get(c) ?? 0) + 1);
        return [...counts].flatMap(([c, n], i) => [i ? ', ' : '', `${n}× `, chainTag(c)]);
      };
      const sold = Array.isArray(a.sell) ? a.sell : [];
      const bought = Array.isArray(a.chains) ? a.chains : [];
      const parts = sold.length ? ['verkoopt ', ...shares(sold), bought.length ? ' en ' : ''] : [];
      if (bought.length) parts.push('koopt ', ...shares(bought));
      else if (!sold.length) parts.push('koopt niets');
      if (a.end) parts.push(' en verklaart het einde');
      return parts;
    }
    case 'end':
      return 'verklaart het einde';
    case 'resign':
      return 'geeft op';
    default:
      return JSON.stringify(a);
  }
}

function movesCard(moves, name) {
  const host = el('table');
  table(
    host,
    [numCol('#'), 'Speler', wrapCol('Zet'), 'Tijd'],
    [...moves].reverse().map((m) => ({
      cells: [
        el('span', { className: 'muted', textContent: String(m.n) }),
        name(m.seat),
        el('span', { title: JSON.stringify(m.action) }, actionText(m.action)),
        m.at ? timeText(m.at) : none(),
      ],
    })),
    'Nog geen zetten.',
  );
  return el(
    'section',
    { className: 'card' },
    el('h2', {}, 'Zetten'),
    el('p', { className: 'sub' }, `${plural(moves.length, 'zet', 'zetten')}, nieuwste eerst. Wijs een zet aan voor de ruwe actie.`),
    el('div', { className: 'table-wrap scroll' }, host),
  );
}

function chatCard(chat, name) {
  const host = el('table');
  table(
    host,
    ['Tijd', 'Speler', wrapCol('Bericht')],
    [...chat].reverse().map((c) => ({ cells: [c.at ? timeText(c.at) : none(), c.seat >= 0 ? name(c.seat) : el('span', { className: 'muted', textContent: '(spel)' }), c.text] })),
    'Nog niets gezegd.',
  );
  return el('section', { className: 'card' }, el('h2', {}, 'Chat'), el('p', { className: 'sub' }, `${plural(chat.length, 'bericht', 'berichten')}, nieuwste eerst.`), el('div', { className: 'table-wrap scroll' }, host));
}

/** Everything api.php sent about the game, as JSON (filled in when opened). */
function rawCard() {
  const pre = el('pre', { className: 'raw' });
  const d = el('details', { className: 'card' }, el('summary', { textContent: 'Ruwe gegevens (JSON)' }), pre);
  d.addEventListener('toggle', () => {
    if (d.open && !pre.textContent) pre.textContent = JSON.stringify({ game: detail?.game, state: detail?.state }, null, 1);
  });
  return d;
}

async function deleteGame() {
  if (!detail) return;
  const g = detail.game;
  const who = g.seats.map((x) => x.name || '(geen naam)').join(', ');
  if (!confirm(`Potje ${g.code} verwijderen (${who})?\n\nHet bord, alle zetten en de chat verdwijnen, ook uit de lijst van de spelers. Dit kan niet ongedaan worden gemaakt.`)) return;
  const b = $('game-delete');
  b.disabled = true;
  const out = await call('delete_game', { id: g.id }, $('game-result'));
  b.disabled = false;
  if (!out) return;
  SOURCES.games.at = 0;
  say($('games-result'), `Potje ${g.code} is verwijderd.`);
  history.replaceState(null, '', '#potjes'); // so Back doesn't lead to the deleted game
  openTab();
}

// ─── Spelers ──────────────────────────────────────────────────────────────

let playerQuery = '';
let playerList = { players: [], total: 0 };
let playersTimer = 0;
let editing = null; // the pid whose row is open for editing

/** Searches the Spelers tab for `name` (a link elsewhere on the page opens that tab too). */
function findPlayer(name) {
  $('player-q').value = name;
  playerQuery = name;
  editing = null;
  SOURCES.players.at = 0;
  go('#spelers');
}

/** A message under the players, or several lines (an element). */
function sayPlayers(text, bad = false) {
  say($('players-result'), text, bad);
}

/** The players (action players), narrowed by the search box. */
async function loadPlayers() {
  const q = playerQuery;
  const out = await call('players', { q }, $('players-result'));
  if (!out) return false;
  if (q !== playerQuery) return true; // searched for something else meanwhile
  if (!Array.isArray(out.players)) {
    sayPlayers(OUTDATED, true);
    return false;
  }
  playerList = { players: out.players, total: out.total ?? out.players.length };
  renderPlayers();
  return loaded('players');
}

function renderPlayers() {
  const { players, total } = playerList;
  const q = playerQuery;
  // `total` counts everyone who matches the search; the list holds the most recently seen of them.
  const more = players.length < total ? `; hier de ${num.format(players.length)} die het laatst gezien zijn, zoek om verder te kijken` : ', laatst gezien eerst';
  $('players-sub').textContent = q ? `${plural(total, 'speler', 'spelers')} gevonden met ‘${q}’${more}.` : `${plural(total, 'speler', 'spelers')}${more}.`;
  table(
    $('table-players'),
    ['Naam', 'E-mailadres', 'Aangemaakt', 'Laatst gezien', numCol('Apparaten'), numCol('Potjes'), numCol('Push'), 'Mails', 'Geblokkeerd', ''],
    players.map((p) => (p.pid === editing ? editRow(p) : playerRow(p))),
    q ? 'Niemand gevonden.' : 'Nog geen spelers.',
  );
}

const pushCount = (p) => (typeof p.push === 'number' ? p.push : p.push ? 1 : 0);
const shown = (p) => p.name || p.email || 'deze speler';

/** The cells every player row has, before the actions. */
function playerCells(p) {
  const g = p.games ?? {};
  const games = (g.active ?? 0) + (g.over ?? 0);
  const gamesCell = games
    ? el('a', { className: 'player', href: '#potjes', textContent: `${num.format(g.active ?? 0)} / ${num.format(g.over ?? 0)}`, title: 'Bezig / klaar: bekijk ze bij Potjes' })
    : none('Nog geen potjes');
  if (games) gamesCell.addEventListener('click', (e) => (e.preventDefault(), p.name && findGames(p.name)));
  const push = pushCount(p);
  return [
    p.created ? timeText(p.created) : none(),
    p.seen ? ago(p.seen) : none(),
    num.format(p.devices ?? 0),
    gamesCell,
    push ? num.format(push) : none('Geen pushabonnement'),
    p.mail ? 'aan' : none(p.email ? 'Beurtmails uit' : 'Geen e-mailadres'),
    p.blocked ? el('span', { className: 'bad', textContent: 'geblokkeerd' }) : none(),
  ];
}

function playerRow(p) {
  const edit = button('Wijzig', () => {
    editing = p.pid;
    sayPlayers('');
    renderPlayers();
  });
  const block = p.blocked ? button('Deblokkeer', (b) => setBlock(p, false, b)) : sureButton('Blokkeer', () => setBlock(p, true));
  const push = button('Testpush', (b) => pushTest(p, b));
  push.disabled = !pushCount(p);
  if (push.disabled) push.title = 'Deze speler heeft geen pushabonnement';
  const remove = button('Verwijder', (b) => removePlayer(p, b), 'btn small danger-outline');
  return {
    cells: [p.name || el('span', { className: 'muted', textContent: '(geen naam)' }), p.email || none(), ...playerCells(p), el('div', { className: 'row-actions' }, edit, block, push, remove)],
    cls: p.blocked ? 'blocked' : '',
  };
}

function editRow(p) {
  const name = el('input', { value: p.name ?? '', maxLength: 16, placeholder: 'Naam', autocomplete: 'off', ariaLabel: 'Naam' });
  const email = el('input', { type: 'email', value: p.email ?? '', placeholder: 'Geen e-mailadres', autocomplete: 'off', ariaLabel: 'E-mailadres' });
  const save = button('Opslaan', () => submit(), 'btn small primary');
  const cancel = button('Annuleer', () => {
    sayPlayers('');
    done();
  });
  const done = () => {
    editing = null;
    loadPlayers();
  };
  const submit = async () => {
    const newName = name.value.trim();
    const newEmail = email.value.trim().toLowerCase();
    const before = shown(p);
    const said = [];
    // A refusal keeps the row open; what did work before it is said too (and isn't sent again).
    const refuse = (why) => {
      sayPlayers(said.length ? `${before} ${said.join(' en ')}, maar ${why}` : why.charAt(0).toUpperCase() + why.slice(1), true);
      save.disabled = false;
    };
    save.disabled = true;
    if (newName && newName !== (p.name ?? '')) {
      const out = await call('rename', { pid: p.pid, name: newName }, $('players-result'));
      if (!out) return void (save.disabled = false);
      if (out.ok === false) return refuse(out.reason === 'taken' ? 'Die naam (of een naam die erop lijkt) is al van iemand anders.' : 'Die naam kan niet (te lang, vreemde tekens of een grof woord).');
      p.name = out.name ?? newName;
      said.push(`heet nu ${p.name}`);
    }
    if (newEmail !== (p.email ?? '')) {
      const out = await call('email', { pid: p.pid, email: newEmail }, $('players-result'));
      if (!out) return void (save.disabled = false);
      if (out.ok === false) return refuse(out.reason === 'taken' ? 'dat e-mailadres hoort al bij een andere speler.' : 'dat is geen geldig e-mailadres.');
      p.email = newEmail || null;
      said.push(newEmail ? `is gekoppeld aan ${newEmail}` : 'heeft geen e-mailadres meer');
    }
    sayPlayers(said.length ? `${before} ${said.join(' en ')}.` : '');
    done();
  };
  for (const input of [name, email]) {
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') submit();
      if (e.key === 'Escape') cancel.click();
    });
  }
  setTimeout(() => name.focus());
  return { cells: [name, email, ...playerCells(p), el('div', { className: 'row-actions' }, save, cancel)], cls: 'editing' };
}

async function setBlock(p, on, b) {
  if (b) b.disabled = true;
  const out = await call('block', { pid: p.pid, on }, $('players-result'));
  if (b) b.disabled = false;
  if (!out) return loadPlayers();
  sayPlayers(on ? `${shown(p)} is geblokkeerd.` : `${shown(p)} is niet meer geblokkeerd.`);
  loadPlayers();
}

async function pushTest(p, b) {
  b.disabled = true;
  sayPlayers(`Testpush naar ${shown(p)} sturen…`);
  const out = await call('pushtest', { pid: p.pid }, $('players-result'));
  b.disabled = false;
  if (!out) return;
  const sent = Number(out.sent) || 0;
  const box = $('players-result');
  box.classList.remove('bad');
  box.replaceChildren(
    el(
      'p',
      {},
      el('span', { className: out.ok ? 'ok' : 'bad', textContent: out.ok ? 'Verstuurd. ' : 'Niet verstuurd. ' }),
      `${shown(p)}: ${plural(sent, 'melding', 'meldingen')} afgeleverd bij de pushdienst${pushCount(p) ? ` (${plural(pushCount(p), 'abonnement', 'abonnementen')})` : ''}.`,
    ),
    out.results?.length ? el('pre', { textContent: out.results.join('\n') }) : '',
  );
}

async function removePlayer(p, b) {
  const active = p.games?.active ?? 0;
  const running = active
    ? `\n\nLet op: ${p.name || 'deze speler'} speelt nu ${plural(active, 'potje', 'potjes')}. Verwijderen telt daar als opgeven, dus ${active === 1 ? 'is dat potje' : 'zijn die potjes'} dan voor iedereen afgelopen (wie opgeeft wordt laatste).`
    : '';
  if (!confirm(`${shown(p)} verwijderen?\n\nAlles wat de server over deze speler bewaart gaat weg, zoals bij Instellingen › Speler verwijderen in het spel: naam, e-mailadres, potjes, apparaten en pushabonnementen. De apparaten gaan verder als een nieuwe speler.${running}\n\nDit kan niet ongedaan worden gemaakt.`)) return;
  b.disabled = true;
  const out = await call('unplayer', { pid: p.pid }, $('players-result'));
  b.disabled = false;
  if (!out) return;
  sayPlayers(`${shown(p)} is verwijderd${active ? ` en gaf op in ${plural(active, 'potje', 'potjes')}` : ''}.`);
  SOURCES.games.at = 0;
  SOURCES.overview.at = 0;
  loadPlayers();
}

// ─── Server ───────────────────────────────────────────────────────────────

const MAIL_METHODS = {
  smtp: 'SMTP (LIQUIDATE_SMTP_HOST)',
  mail: 'PHP mail(), geen LIQUIDATE_SMTP_HOST',
  log: 'niet echt: alleen naar een logbestand',
  none: 'uit',
};
const PUSH_METHODS = {
  webpush: 'Web Push (VAPID)',
  log: 'niet echt: alleen naar een logbestand',
  no_curl: 'uit: PHP heeft geen curl',
  no_key: 'uit: geen (leesbare) VAPID-sleutels',
};

/** What api.php says about itself (action server). */
async function loadServer() {
  const out = await call('server', {}, $('server-sub'));
  if (!out) return false;
  if (!out.php) {
    say($('server-sub'), OUTDATED, true);
    return false;
  }
  say($('server-sub'), 'Wat api.php over zichzelf zegt.');
  const db = out.database ?? {};
  const skew = out.now ? Math.round(out.now - Date.now() / 1000) : 0;
  const yes = (on, text = on ? 'ja' : 'nee') => el('span', { className: on ? 'ok' : 'bad', textContent: text });
  const facts = [
    ['PHP', out.php],
    ['SQLite', out.sqlite === true ? 'ja' : out.sqlite === false ? yes(false) : String(out.sqlite ?? '–')],
    ['Schema', String(out.schema ?? '–')],
    ['Database', typeof db.bytes === 'number' ? `${bytes(db.bytes)}${db.wal ? ` + ${bytes(db.wal)} WAL` : ''}` : '–'],
    ['Mail', [yes(out.mail === 'smtp', out.mail || 'geen'), el('span', { className: 'muted', textContent: MAIL_METHODS[out.mail] ? ` · ${MAIL_METHODS[out.mail]}` : '' })]],
    ['Push', [yes(out.push === 'webpush', out.push || 'geen'), el('span', { className: 'muted', textContent: PUSH_METHODS[out.push] ? ` · ${PUSH_METHODS[out.push]}` : '' })]],
    ['VAPID-sleutels', yes(!!out.vapid)],
    ['Site-URL', out.url ? el('a', { href: out.url, textContent: out.url, target: '_blank', rel: 'noopener' }) : yes(false, 'niet ingesteld')],
    ['Servertijd', out.now ? [timeText(out.now), Math.abs(skew) > 120 ? el('span', { className: 'bad', textContent: ` (${skew > 0 ? 'voor' : 'achter'} op deze computer: ${Math.abs(skew)} s)` }) : null] : '–'],
  ];
  $('server-facts').replaceWith(Object.assign(factList(facts), { id: 'server-facts' }));
  const warnings = [
    out.mail === 'log' && 'Mails gaan alleen naar een logbestand (LIQUIDATE_MAIL_LOG, of php -S): er komt niets aan.',
    out.mail !== 'smtp' && out.mail !== 'log' && 'Zonder SMTP komen de codes voor Naam bewaren en de beurtmails niet (of in de spam) aan: zet LIQUIDATE_SMTP_HOST, _PORT, _USER, _PASS en LIQUIDATE_MAIL_FROM in config.php.',
    !out.vapid && 'Zonder VAPID-sleutels krijgt niemand pushmeldingen: maak ze met npm run vapid en zet LIQUIDATE_VAPID_PUBLIC, _PRIVATE en _SUBJECT in config.php.',
    out.push === 'no_curl' && 'Pushmeldingen gaan niet weg: PHP heeft geen curl (sudo apt-get install php-curl en herstart php-fpm).',
    out.vapid && out.push === 'no_key' && 'Pushmeldingen gaan niet weg: LIQUIDATE_VAPID_PRIVATE is niet te lezen (pad buiten de webroot, leesbaar voor de groep liquidate?) of hoort niet bij de publieke sleutel.',
    out.push === 'log' && 'Pushmeldingen gaan alleen naar een logbestand (LIQUIDATE_PUSH_LOG, of php -S zonder sleutels).',
    !out.url && 'LIQUIDATE_URL ontbreekt: links in mails en pushes weten dan niet waar het spel staat.',
  ].filter(Boolean);
  $('server-warnings').replaceChildren(...warnings.map((w) => el('li', {}, el('b', { textContent: 'Let op: ' }), w)));
  return loaded('server');
}

async function mailTest(e) {
  e.preventDefault();
  const box = $('mailtest-result');
  say(box, 'Bezig… (kan tot 20 seconden duren)');
  const out = await call('mailtest', { to: $('mailtest-to').value.trim() }, box);
  if (!out) return;
  box.classList.remove('bad');
  box.replaceChildren(
    el(
      'p',
      {},
      out.method === 'log'
        ? el('span', { className: 'bad', textContent: 'Niet echt verstuurd: ' })
        : el('span', { className: out.ok ? 'ok' : 'bad', textContent: out.ok ? 'Verstuurd. ' : 'Niet verstuurd. ' }),
      `Manier: ${MAIL_METHODS[out.method] ?? out.method ?? 'onbekend'}.`,
      out.ok && out.method === 'smtp' ? ' Komt hij niet aan, kijk dan in de spam en of het SPF-record van het afzenderdomein klopt.' : '',
    ),
    el('pre', { textContent: (out.log ?? []).join('\n') || '(geen log)' }),
  );
}

// ─── Start ────────────────────────────────────────────────────────────────

$('tabs').replaceChildren(
  ...TABS.map((t) => {
    const a = el('a', { href: '#' + t.key, textContent: t.title });
    a.dataset.key = t.key;
    return a;
  }),
);

// The filters; each one remembers its choice (see store).
for (const [host, options, current, pick] of [
  [
    $('periods'),
    PERIODS,
    period,
    (k) => {
      period = k;
      store.set(KEY_PERIOD, k);
      SOURCES.overview.at = 0;
      refresh(false);
    },
  ],
  [
    $('game-status'),
    STATUSES,
    gamesQuery.status,
    (k) => {
      gamesQuery = { ...gamesQuery, status: k, page: 1 };
      store.set(KEY_STATUS, k);
      SOURCES.games.at = 0;
      refresh(false);
    },
  ],
]) {
  segmented(host, options, (k) => {
    press(host, k);
    pick(k);
  });
  press(host, current);
}

$('login').addEventListener('submit', (e) => {
  e.preventDefault();
  password = $('password').value;
  store.remove(KEY_PASSWORD);
  store.set(KEY_PASSWORD, password, $('remember').checked);
  $('login-error').textContent = 'Even kijken…';
  for (const s of Object.values(SOURCES)) s.at = 0;
  refresh(true);
});
$('logout').addEventListener('click', () => {
  store.remove(KEY_PASSWORD);
  password = null;
  overview = null;
  detail = null;
  for (const s of Object.values(SOURCES)) s.at = 0;
  $('password').value = '';
  say($('status'), '');
  showLogin();
});
$('refresh').addEventListener('click', () => refresh(true));
$('games-prev').addEventListener('click', () => gamesPage(-1));
$('games-next').addEventListener('click', () => gamesPage(1));
$('game-delete').addEventListener('click', deleteGame);
$('game-q').addEventListener('input', () => {
  clearTimeout(gamesTimer);
  gamesTimer = setTimeout(() => {
    gamesQuery = { ...gamesQuery, q: $('game-q').value.trim(), page: 1 };
    SOURCES.games.at = 0;
    refresh(false);
  }, 250);
});
$('player-q').addEventListener('input', () => {
  clearTimeout(playersTimer);
  playersTimer = setTimeout(() => {
    playerQuery = $('player-q').value.trim();
    editing = null;
    SOURCES.players.at = 0;
    refresh(false);
  }, 250);
});
// A click anywhere on a game's row opens it (the code in the first cell is the link for the keyboard).
$('table-games').addEventListener('click', (e) => {
  const tr = e.target.closest('tr[data-href]');
  if (tr && !e.target.closest('a, button') && !getSelection()?.toString()) location.hash = tr.dataset.href;
});
$('mailtest').addEventListener('submit', mailTest);
document.addEventListener('pointerdown', (e) => {
  if (!e.target.closest('.chart svg')) hideTip();
});
addEventListener('hashchange', openTab);
setInterval(() => {
  // Not while a player is being edited: that would throw away what was typed.
  if (password && !$('dash').hidden && !document.hidden && editing === null) refresh(false);
}, 60_000);

openTab();
if (!password) showLogin();
