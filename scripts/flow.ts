/**
 * Walks through the whole protocol (src/net/protocol.ts) against api.php and checks every step: the health check,
 * names, e-mail codes and logging in on a second device, push subscriptions, a lobby (wrong codes, full, not the host),
 * a complete two-player game played by the bot (src/core/bot.ts) through `act` (only the actor may act, a stale `n` is
 * refused, versions go up, `game` with the current version answers `same`, views never show other players' tiles, the
 * draw pile or the seed), a game continued from a real table (the board, what each player holds, the order and who is
 * on turn, and with --local photos read through a stand-in for Anthropic's API), a game two phones played between them
 * that goes on online (`adopt`: the lobby, the second phone bringing more moves, a join by code), chat and nudges, the rematch (invited, accepted, starts by itself), a three-player game with a
 * player who resigns, a player who deletes themselves mid-game, leaving and declining in a lobby, the games list and
 * opponents, and with the admin password every admin action. Pushes and mails are checked in push.log and mail.log of
 * the server's data directory: who got which, and that players looking at a game get none.
 *
 *   npm run flow -- --local                      its own php -S in a temporary folder; any PHP warning fails the run
 *   npm run flow -- [apiUrl] [adminPassword]     a running server (default http://127.0.0.1:8797/api.php, npm run dev)
 *
 * The log checks need the server's data directory (FLOW_DATA_DIR; default php/liquidate-data, the dev server's) and its
 * mails and pushes going to the logs; otherwise they are skipped. On a server of its own the flow cleans up after
 * itself: its players are deleted at the end, and with the admin password their games too.
 */
import { type ChildProcess, spawn } from 'node:child_process';
import { createECDH, randomBytes } from 'node:crypto';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, type Server } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TILES } from '../src/config';
import { botAction } from '../src/core/bot';
import { type Action, type OpenView, type State, type View, actor, apply, newGame, openViewFor, viewActor, viewFor } from '../src/core/engine';
import { Rng } from '../src/core/rng';
import { CODE_CHARS, CODE_LENGTH, type GameDetail, type GamesAnswer, type GameSummary } from '../src/net/protocol';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const LOCAL = args[0] === '--local';
const LOCAL_PASSWORD = 'flow-admin';

let API = LOCAL ? '' : (args[0] ?? 'http://127.0.0.1:8797/api.php');
let PASSWORD = LOCAL ? LOCAL_PASSWORD : (args[1] ?? '');
let DATA = process.env.FLOW_DATA_DIR ?? (LOCAL ? '' : join(root, 'php/liquidate-data'));

let step = 'start';
let checks = 0;

class FlowError extends Error {}

function fail(message: string): never {
  throw new FlowError(`${step}: ${message}`);
}

function check(ok: unknown, message: string): asserts ok {
  checks++;
  if (!ok) fail(message);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const rand = (n: number) => randomBytes(n).toString('hex');

async function post(body: unknown): Promise<{ status: number; data: any }> {
  const res = await fetch(API, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const text = await res.text();
  try {
    return { status: res.status, data: text === '' ? null : JSON.parse(text) };
  } catch {
    fail(`HTTP ${res.status}, not JSON: ${text.slice(0, 400)}`);
  }
}

/** A device: its secret token, and the player it plays as. */
class Device {
  token = rand(16);
  name = '';
  pid = '';
  rng: Rng;
  /** When this device last polled each game (ms), to know whether it counts as watching. */
  polled = new Map<number, number>();

  constructor(
    public label: string,
    seed: number,
  ) {
    this.rng = new Rng(seed);
  }

  /** A request that must not be refused. */
  async ok(t: string, body: Record<string, unknown> = {}): Promise<any> {
    const r = await post({ t, token: this.token, ...body });
    check(r.status === 200, `${this.label} ${t}: HTTP ${r.status} ${JSON.stringify(r.data)}`);
    check(!r.data?.code && !r.data?.error, `${this.label} ${t}: refused ${JSON.stringify(r.data).slice(0, 300)}`);
    return r.data;
  }

  /** A request that must be refused with `code` (HTTP 200 { error, code }). */
  async refused(code: string, t: string, body: Record<string, unknown> = {}): Promise<any> {
    const r = await post({ t, token: this.token, ...body });
    check(r.status === 200, `${this.label} ${t}: HTTP ${r.status} ${JSON.stringify(r.data)}`);
    check(r.data?.code === code, `${this.label} ${t}: expected code ${code}, got ${JSON.stringify(r.data).slice(0, 300)}`);
    check(typeof r.data.error === 'string' && r.data.error !== '', `${this.label} ${t}: no error text`);
    return r.data;
  }

  /** A request that must be a broken one (HTTP 4xx { error }). */
  async broken(status: number, t: string, body: Record<string, unknown> = {}): Promise<void> {
    const r = await post({ t, token: this.token, ...body });
    check(r.status === status && typeof r.data?.error === 'string', `${this.label} ${t}: expected HTTP ${status}, got ${r.status} ${JSON.stringify(r.data)}`);
  }

  async game(id: number): Promise<GameDetail> {
    this.polled.set(id, Date.now());
    const d = await this.ok('game', { id });
    checkDetail(d.game, `${this.label} game ${id}`);
    return d.game;
  }

  async games(lang?: string): Promise<GamesAnswer> {
    const d: GamesAnswer = await this.ok('games', lang ? { lang } : {});
    check(Array.isArray(d.games) && typeof d.pid === 'string' && d.pid.length === 10 && typeof d.mail === 'boolean', `${this.label} games: ${JSON.stringify(d).slice(0, 300)}`);
    check(Array.isArray(d.opponents) && d.opponents.length <= 12 && typeof d.vapid === 'string', `${this.label} games: opponents/vapid`);
    for (const g of d.games) checkSummary(g, `${this.label} games`);
    this.pid = d.pid;
    return d;
  }

  /**
   * Whether the server surely counts this device as looking at game `id`: it notes a poll as seen at most every 5 s
   * (SEAT_SEEN_EVERY) and counts 12 s from there (WATCH_SECONDS), so 5 s after the last poll is safe.
   */
  watching(id: number): boolean {
    const at = this.polled.get(id);
    return at !== undefined && Date.now() - at < 5000;
  }
}

function checkSeats(seats: unknown, where: string): void {
  check(Array.isArray(seats), `${where}: seats`);
  (seats as any[]).forEach((s, i) => {
    check(s.seat === i && typeof s.name === 'string' && s.name !== '' && typeof s.joined === 'boolean' && typeof s.online === 'boolean' && typeof s.pid === 'string',
      `${where}: seat ${i} ${JSON.stringify(s)}`);
  });
}

function checkDetail(g: GameDetail, where: string): void {
  check(g && typeof g.id === 'number' && typeof g.code === 'string' && g.code.length === CODE_LENGTH, `${where}: ${JSON.stringify(g).slice(0, 200)}`);
  check([...g.code].every((c) => CODE_CHARS.includes(c)), `${where}: code ${g.code}`);
  check(['lobby', 'active', 'over'].includes(g.status) && typeof g.v === 'number' && typeof g.host === 'number' && typeof g.you === 'number', `${where}: header`);
  check(g.max >= 2 && g.max <= 6 && typeof g.options?.market === 'boolean' && ['liquidate', 'classic'].includes(g.options.companies ?? ''), `${where}: max/options`);
  check(typeof g.rematch === 'number' && typeof g.created === 'number' && typeof g.updated === 'number', `${where}: rematch/created/updated`);
  check(Array.isArray(g.chat) && g.chat.length <= 100, `${where}: chat`);
  for (const c of g.chat) check(typeof c.id === 'number' && typeof c.seat === 'number' && typeof c.text === 'string' && typeof c.at === 'number', `${where}: chat line`);
  checkSeats(g.seats, where);
  if (g.status === 'lobby') check(g.view === null, `${where}: a lobby has no view`);
  else checkView(g.view!, g.you, g.seats.length, where);
}

/** A view may show your own tiles, and of the others only how many they have: never their tiles, the pile or the seed. */
function checkView(v: View, you: number, players: number, where: string): void {
  check(v && typeof v === 'object', `${where}: no view`);
  const json = JSON.stringify(v);
  check(!/"(seed|rng)"/.test(json), `${where}: the view shows the seed`);
  check(typeof v.pile === 'number', `${where}: the view shows the pile`);
  check((json.match(/"hand"/g) ?? []).length === 1, `${where}: the view has more than one hand`);
  check(v.you === you && Array.isArray(v.hand) && v.hand.length <= 6, `${where}: view.you/hand`);
  check(v.players.length === players, `${where}: view.players`);
  for (const p of v.players) {
    check(Object.keys(p).sort().join() === 'cash,shares,tiles', `${where}: a player in the view shows ${Object.keys(p).join()}`);
  }
  check(v.board.length === TILES, `${where}: board`);
  for (const t of v.hand) check(v.board[t] === -1, `${where}: a tile in the hand is on the board`);
}

function checkSummary(g: GameSummary, where: string): void {
  check(typeof g.id === 'number' && typeof g.v === 'number' && typeof g.updated === 'number' && typeof g.moves === 'number', `${where}: summary ${JSON.stringify(g).slice(0, 200)}`);
  check(g.you >= 0 && typeof g.invited === 'boolean' && Array.isArray(g.winners), `${where}: summary you/invited/winners`);
  check(g.status === 'lobby' ? g.board === null && g.actor === -1 : Array.isArray(g.board) && g.board.length === TILES, `${where}: summary board`);
  check(g.status === 'active' ? g.actor >= 0 : g.actor === -1, `${where}: summary actor`);
  check(g.companies === 'liquidate' || g.companies === 'classic', `${where}: summary companies`);
  checkSeats(g.seats, where);
}

// ─── The logs of mails and pushes ──────────────────────────────────────────

interface Push {
  at: number;
  to: string;
  kind: string;
  endpoint: string;
  ttl: number;
  urgency: string;
  topic: string;
  payload: { title: string; body: string; tag: string; url: string };
}

interface Mail {
  to: string;
  subject: string;
  body: string;
}

/** Reads what was added to a log since the last time. */
class Tail {
  private offset = 0;

  constructor(private file: () => string) {}

  take(): string {
    const file = this.file();
    if (!file || !existsSync(file)) return '';
    const all = readFileSync(file);
    if (all.length < this.offset) this.offset = 0;
    const text = all.subarray(this.offset).toString('utf8');
    this.offset = all.length;
    return text;
  }
}

let logPushes = false;
let logMails = false;
const pushTail = new Tail(() => (DATA ? join(DATA, 'push.log') : ''));
const mailTail = new Tail(() => (DATA ? join(DATA, 'mail.log') : ''));
const pushes: Push[] = [];
const mails: Mail[] = [];

/** New pushes and mails since the last call (also kept in `pushes` and `mails`). */
function news(): { pushes: Push[]; mails: Mail[] } {
  const p = pushTail
    .take()
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l) as Push);
  const m = mailTail
    .take()
    .split(/^(?=To: )/m)
    .filter((b) => b.startsWith('To: '))
    .map((b) => {
      const [head, ...rest] = b.split('\n\n');
      const [to, subject] = head.split('\n');
      return { to: to.slice(4), subject: subject.replace(/^Subject: /, ''), body: rest.join('\n\n').trim() };
    });
  pushes.push(...p);
  mails.push(...m);
  return { pushes: p, mails: m };
}

/** The pushes in `list` about game `id` (to `to`, of `kind`). */
const about = (list: Push[], id: number, to?: Device, kind?: string) =>
  list.filter((p) => p.topic === `game${id}` && (!to || p.to === to.pid) && (!kind || p.kind === kind));

/** No push about game `id` went to a player who was looking at it. */
function noneToWatchers(list: Push[], id: number, devices: Device[]): void {
  for (const p of about(list, id)) {
    const d = devices.find((x) => x.pid === p.to);
    check(!d || !d.watching(id), `${d?.label} got a ${p.kind} push about game ${id} while looking at it`);
  }
}

/** A push subscription with a real P-256 key, to a push service that doesn't exist (pushes only go to push.log). */
function fakeSubscription() {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  return { endpoint: `https://push.example.invalid/flow/${rand(8)}`, keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') } };
}

// ─── Playing ───────────────────────────────────────────────────────────────

/** Seat → device of a game. */
function seating(g: GameDetail, devices: Device[]): Map<number, Device> {
  const map = new Map<number, Device>();
  for (const s of g.seats) {
    const d = devices.find((x) => x.pid === s.pid);
    if (d) map.set(s.seat, d);
  }
  return map;
}

/** The flow's games keep cash and shares open, so what a device sees is all the computer player needs. */
function open(v: View): OpenView {
  check(v.players.every((p) => p.cash !== null && p.shares !== null), 'an open game shows everyone\'s cash and shares');
  return v as OpenView;
}

/** `d` plays the bot's move in `g` (as `d` sees it); returns the answer's game and checks the version went up. */
async function play(d: Device, g: GameDetail): Promise<GameDetail> {
  const action: Action = botAction(open(g.view!), d.rng, 1);
  const r = await d.ok('act', { id: g.id, n: g.view!.moves, action });
  checkDetail(r.game, `${d.label} act`);
  check(r.game.v === g.v + 1, `${d.label} act: v ${g.v} → ${r.game.v}, expected +1`);
  check(r.game.view.moves === g.view!.moves + 1, `${d.label} act: moves ${g.view!.moves} → ${r.game.view.moves}`);
  return r.game;
}

/**
 * A game two phones played between them without a server (airplane mode, src/game/pair.ts), `actions` actions in: what
 * a phone sends with `adopt`, and the state it has.
 */
function pairGame(seed: number, actions: number): { pair: { id: string; seed: number; options: State['options']; moves: { seat: number; action: Action }[] }; state: State } {
  const options: State['options'] = { market: true, companies: 'liquidate', hideCash: false, hideShares: false };
  const state = newGame(seed, 2, options);
  const rng = new Rng(seed);
  const moves: { seat: number; action: Action }[] = [];
  while (moves.length < actions && state.phase !== 'over') {
    const seat = actor(state);
    const action = botAction(openViewFor(state, seat), rng, 1);
    check(apply(state, seat, action) === null, 'the bot plays by the rules');
    moves.push({ seat, action });
  }
  return { pair: { id: `flow${rand(6)}`, seed, options, moves }, state };
}

/** What `d` sees of the game it sits in is what the phones' game says seat `seat` sees. */
function checkAdopted(g: GameDetail, state: State, seat: number, where: string): void {
  const v = g.view!;
  const want = viewFor(state, seat);
  check(g.status === 'active' && g.you === seat && v.you === seat, `${where}: sits in seat ${seat} of a running game (${g.status}, ${g.you})`);
  check(v.moves === state.moves && v.turn === want.turn && v.phase === want.phase, `${where}: where the game was (${v.moves} moves, ${v.phase})`);
  check(JSON.stringify(v.board) === JSON.stringify(want.board), `${where}: the board`);
  check(JSON.stringify(v.hand) === JSON.stringify(want.hand), `${where}: their tiles ${JSON.stringify(v.hand)} / ${JSON.stringify(want.hand)}`);
  check(JSON.stringify(v.players) === JSON.stringify(want.players), `${where}: everyone's cash and shares`);
  check(JSON.stringify(v.log) === JSON.stringify(want.log), `${where}: the story so far`);
}

// ─── The flow ──────────────────────────────────────────────────────────────

async function flow(): Promise<string> {
  step = 'health';
  const healthRes = await fetch(API);
  const health = await healthRes.json();
  check(health.ok === true && health.server === 'liquidate' && health.database === true && health.rules === true, `health: ${JSON.stringify(health)}`);
  check(typeof health.schema === 'number' && health.schema >= 1 && typeof health.php === 'string', `health: ${JSON.stringify(health)}`);
  const status = await (await fetch(`${API}?status`)).json();
  check(typeof status.vapid === 'string', `?status: ${JSON.stringify(status)}`);
  logMails = health.mail === 'log' && DATA !== '' && existsSync(DATA);
  logPushes = health.push === 'log' && DATA !== '' && existsSync(DATA);
  if (!logMails || !logPushes) {
    console.log(`(no ${[!logMails && 'mail', !logPushes && 'push'].filter(Boolean).join('/')} log at ${DATA || '?'}: those checks are skipped; set FLOW_DATA_DIR)`);
  }
  news(); // skip what is already in the logs
  pushes.length = 0;
  mails.length = 0;

  step = 'names';
  const tag = rand(2);
  const A = new Device('A', 11);
  const B = new Device('B', 22);
  const C = new Device('C', 33);
  const N = new Device('N', 44); // never claims a name
  const all = [A, B, C];
  for (const d of all) {
    const r = await d.ok('claim', { name: `Flow${d.label}${tag}` });
    check(r.ok === true && r.name === `Flow${d.label}${tag}` && r.email === null, `${d.label} claim: ${JSON.stringify(r)}`);
    d.name = r.name;
  }
  check((await C.ok('claim', { name: `flow${'b'}${tag}` })).reason === 'taken', 'a name that looks like B\'s is taken');
  check((await C.ok('claim', { name: 'Speler' })).reason === 'refused', 'the placeholder is refused');
  check((await C.ok('claim', { name: ' ' })).reason === 'refused', 'an empty name is refused');
  const sync = await A.ok('claim', { name: 'SomethingElse', sync: true });
  check(sync.ok === true && sync.name === A.name, `claim with sync keeps the name: ${JSON.stringify(sync)}`);
  await N.refused('name', 'create', { max: 2, options: { market: false } });
  await N.broken(400, 'nonsense');
  const bad = await post({ t: 'games', token: 'short' });
  check(bad.status === 400, 'a bad token is a broken request');
  await A.games('nl');
  await B.games('en');
  await C.games('en');

  step = 'push subscriptions';
  await A.ok('push', { sub: fakeSubscription(), lang: 'nl' });
  await B.ok('push', { sub: fakeSubscription(), lang: 'en' });
  await C.ok('push', { sub: fakeSubscription(), lang: 'en' });
  const wrong = fakeSubscription();
  await N.broken(400, 'push', { sub: { ...wrong, keys: { ...wrong.keys, p256dh: wrong.keys.p256dh.slice(0, 40) } }, lang: 'en' });
  await N.broken(400, 'push', { sub: { ...wrong, endpoint: 'http://push.example.invalid/x' }, lang: 'en' });
  await N.ok('push', { sub: fakeSubscription(), lang: 'en' });
  await N.ok('push', { sub: null, lang: 'en' });

  step = 'e-mail';
  const emailC = `flow-c-${tag}-${rand(3)}@example.com`;
  if (logMails) {
    check((await C.ok('mail', { email: 'not an address', lang: 'en' })).reason === 'invalid', 'a bad address is refused');
    check((await C.ok('mail', { email: emailC, lang: 'en' })).ok === true, 'mail');
    const mail = news().mails.find((m) => m.to === emailC);
    const code = mail?.subject.match(/(\d{6})/)?.[1];
    check(code, `no code mailed to ${emailC}`);
    check((await C.ok('verify', { email: emailC, code: code === '000000' ? '111111' : '000000' })).reason === 'wrong', 'a wrong code');
    const v = await C.ok('verify', { email: emailC, code });
    check(v.ok === true && v.email === emailC && v.switched === false && v.name === C.name, `verify: ${JSON.stringify(v)}`);
    await C.ok('notify', { mail: true });
    const g = await C.games();
    check(g.email === emailC && g.mail === true && g.name === C.name, `games after verify: ${JSON.stringify(g).slice(0, 300)}`);
  }
  await A.broken(400, 'notify', { mail: 'yes' });
  await A.ok('visit');
  await A.ok('local', { players: 3 });
  await A.broken(400, 'local', { players: 9 });

  // ── Game 1: two players, played to the end by the bot ──
  step = 'game 1 lobby';
  let g1: GameDetail = (await A.ok('create', { max: 2, options: { market: true, companies: 'classic' } })).game;
  checkDetail(g1, 'create');
  check(g1.status === 'lobby' && g1.you === 0 && g1.host === 0 && g1.seats.length === 1 && g1.max === 2 && g1.options.market === true, `create: ${JSON.stringify(g1).slice(0, 300)}`);
  check(g1.options.companies === 'classic', 'create: the classic companies');
  const id1 = g1.id;
  await B.refused('not_seated', 'game', { id: id1 }); // ids are sequential: a lobby (and its code) is only for its players
  await B.refused('no_game', 'join', { code: 'Z1Z1Z' });
  let nowhere = '';
  do nowhere = Array.from({ length: CODE_LENGTH }, () => CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)]).join('');
  while (nowhere === g1.code);
  await B.refused('no_game', 'join', { code: nowhere });
  await B.refused('no_game', 'game', { id: 99999999 });
  const joined = (await B.ok('join', { code: g1.code.toLowerCase().replace(/^(..)/, '$1 ') })).game as GameDetail;
  check(joined.you === 1 && joined.seats.length === 2 && joined.seats.every((s) => s.joined) && joined.v > g1.v, `join: ${JSON.stringify(joined).slice(0, 300)}`);
  check(joined.seats[1].pid === B.pid && joined.seats[1].name === B.name, 'join: the seat shows B');
  check((await B.ok('join', { code: g1.code })).game.you === 1, 'joining again just gives the game');
  if (logPushes) {
    const p = about(news().pushes, id1, A, 'join');
    check(p.length === 1 && p[0].payload.title.includes(B.name) && p[0].payload.tag === `game-${id1}` && p[0].payload.url === `./?game=${id1}`, `the host's join push: ${JSON.stringify(p)}`);
  }
  await C.refused('full', 'join', { code: g1.code });
  await B.refused('not_host', 'start', { id: id1 });
  await B.refused('not_host', 'options', { id: id1, max: 2, options: { market: false } });
  await C.refused('not_seated', 'start', { id: id1 });
  await A.refused('started', 'act', { id: id1, n: 0, action: { t: 'end' } });

  step = 'game 1 start';
  g1 = (await A.ok('start', { id: id1 })).game;
  checkDetail(g1, 'start');
  check(g1.status === 'active' && g1.seats.length === 2 && g1.view !== null, 'start: active with a view');
  await C.refused('not_seated', 'game', { id: id1 });
  await A.refused('started', 'start', { id: id1 });
  await C.refused('started', 'join', { code: g1.code });
  const seats1 = seating(g1, all);
  const seatB = [...seats1].find(([, d]) => d === B)![0];
  // B hasn't looked at the game yet: told it started, or that it's their turn.
  if (logPushes) {
    const p = about(news().pushes, id1);
    const first = viewActor(g1.view!);
    check(p.length === 1 && p[0].to === B.pid && p[0].kind === (first === seatB ? 'turn' : 'start'), `pushes at the start: ${JSON.stringify(p)}`);
    if (p[0].kind === 'turn') check(p[0].urgency === 'high' && p[0].ttl === 345600 && p[0].topic === `game${id1}`, `a turn push: ${JSON.stringify(p[0])}`);
  }
  // A plays (from the answers, without polling) until it's B's turn: B, not looking, hears it.
  while (g1.status === 'active' && viewActor(g1.view!) !== seatB) g1 = await play(A, g1);
  if (logPushes && g1.status === 'active' && g1.view!.moves > 0) {
    const p = about(news().pushes, id1, B);
    check(p.length === 1 && ['turn'].includes(p[0].kind) && p[0].payload.title !== '', `B's turn push: ${JSON.stringify(p)}`);
  }

  step = 'game 1 play';
  let turnChecked = false;
  let staleChecked = false;
  let sameChecked = false;
  let chatted = false;
  let rounds = 0;
  for (;;) {
    const ga = await A.game(id1);
    const gb = await B.game(id1);
    check(ga.v === gb.v && ga.view?.moves === gb.view?.moves, 'both players see the same version');
    check(ga.you !== gb.you && JSON.stringify(ga.view!.board) === JSON.stringify(gb.view!.board), 'both see the same board');
    check(ga.view!.hand.every((t) => !gb.view!.hand.includes(t)), 'hands differ');
    if (ga.status === 'over') {
      g1 = ga;
      break;
    }
    const actorSeat = viewActor(ga.view!);
    const actor = seats1.get(actorSeat)!;
    const other = actor === A ? B : A;
    const mine = actor === A ? ga : gb;
    if (!turnChecked) {
      const r = await other.refused('turn', 'act', { id: id1, n: mine.view!.moves, action: { t: 'buy', chains: [] } });
      check(r.game?.view?.moves === mine.view!.moves, 'a refused action answers the game');
      turnChecked = true;
    }
    if (!staleChecked && mine.view!.moves > 0) {
      const r = await actor.refused('stale', 'act', { id: id1, n: mine.view!.moves - 1, action: botAction(open(mine.view!), new Rng(1), 1) });
      check(r.game?.view?.moves === mine.view!.moves && r.game.v === mine.v, 'a stale action answers the game as it is');
      staleChecked = true;
    }
    if (!sameChecked && rounds === 3) {
      const r = await actor.ok('game', { id: id1, v: mine.v });
      check(r.same === true && Array.isArray(r.online) && r.online.length === 2 && r.online.every((o: unknown) => o === true), `game with its version: ${JSON.stringify(r)}`);
      sameChecked = true;
    }
    if (!chatted && rounds === 5) {
      chatted = true;
      const r = await B.ok('chat', { id: id1, text: '  hallo \n wereld​ ' });
      const line = r.game.chat.at(-1);
      check(line.text === 'hallo   wereld' && line.seat === seatB && r.game.v === gb.v + 1, `chat: ${JSON.stringify(line)}`);
      await B.broken(400, 'chat', { id: id1, text: ' \n ' });
      const n = await other.ok('nudge', { id: id1 });
      check(n.ok === true && n.sent === false, `a nudge to a player looking at the game isn't sent: ${JSON.stringify(n)}`);
      await actor.refused('turn', 'nudge', { id: id1 });
      continue; // the version changed
    }
    await play(actor, mine);
    rounds++;
    check(rounds < 3000, 'the game doesn\'t end');
    if (logPushes) noneToWatchers(news().pushes, id1, all);
  }
  check(g1.view!.phase === 'over' && Array.isArray(g1.view!.result) && g1.view!.result.length === 2, 'game 1 is over, with a result');
  await A.refused('over', 'act', { id: id1, n: g1.view!.moves, action: { t: 'end' } });
  await B.refused('started', 'leave', { id: id1 });
  if (logPushes) {
    noneToWatchers(news().pushes, id1, all);
    check(about(pushes, id1, A, 'chat').length === 0, 'A was looking: no chat push');
  }
  const list1 = (await A.games()).games.find((g) => g.id === id1);
  check(list1 && list1.status === 'over' && list1.actor === -1 && list1.winners.length >= 1, 'game 1 in the list: over, with winners');
  check(JSON.stringify(list1.winners) === JSON.stringify(g1.view!.result!.filter((r) => r.place === 1).map((r) => r.seat).sort()), 'winners match the result');

  // ── Game 2: the rematch ──
  step = 'rematch';
  let g2: GameDetail = (await A.ok('rematch', { id: id1 })).game;
  checkDetail(g2, 'rematch');
  const id2 = g2.id;
  check(g2.status === 'lobby' && g2.you === 0 && g2.host === 0 && g2.seats.length === 2 && !g2.seats[1].joined && g2.seats[1].pid === B.pid, `rematch: ${JSON.stringify(g2.seats)}`);
  check(g2.max === 2 && g2.options.market === true && g2.options.companies === 'classic', 'the rematch keeps max and options');
  check((await A.ok('rematch', { id: id1 })).game.id === id2, 'asking again gives the same lobby');
  check((await A.game(id1)).rematch === id2, 'the old game points to the rematch');
  if (logPushes) {
    const p = about(news().pushes, id2, B, 'invite');
    check(p.length === 1 && p[0].payload.title.includes(A.name), `B's invitation: ${JSON.stringify(p)}`);
  }
  const listB = (await B.games()).games.find((g) => g.id === id2);
  check(listB && listB.invited === true && listB.status === 'lobby' && listB.companies === 'classic', 'B sees the invitation in the list');
  g2 = (await B.ok('rematch', { id: id1 })).game;
  check(g2.id === id2 && g2.status === 'active' && g2.seats.length === 2 && g2.view !== null, `B's yes starts the rematch: ${g2.status}`);
  check(g2.view!.options.companies === 'classic', 'the rematch is played with the classic companies');
  const r2 = await A.ok('act', { id: id2, n: 12345, action: { t: 'resign' } });
  check(r2.game.status === 'over' && r2.game.view.resigned.includes(r2.game.you), 'resigning ends the game, whatever n');
  const last = r2.game.view.result.find((r: { seat: number }) => r.seat === r2.game.you);
  check(last.place === 2, 'who resigns comes last');
  news();

  // ── Game 3: three players; pushes, mails, a nudge, and someone resigns ──
  step = 'game 3';
  let g3: GameDetail = (await A.ok('create', { max: 3, options: { market: true } })).game;
  const id3 = g3.id;
  await B.ok('join', { code: g3.code });
  await C.ok('join', { code: g3.code });
  if (logPushes) check(about(news().pushes, id3, A, 'join').length === 2, 'the host hears about both joins');
  g3 = (await A.ok('start', { id: id3 })).game;
  check(g3.options.companies === 'liquidate' && g3.view!.options.companies === 'liquidate', 'no company set asked for: the house companies');
  check(g3.status === 'active' && g3.seats.length === 3 && g3.options.market === true && g3.view!.options.market === false,
    'three players: the host\'s choice stays (for a rematch), the rules play without the market (only for two)');
  const seats3 = seating(g3, all);
  const seatOf3 = (d: Device) => [...seats3].find(([, x]) => x === d)![0];
  const first3 = seats3.get(viewActor(g3.view!))!;
  if (logPushes) {
    const n = news();
    for (const d of [B, C]) {
      const p = about(n.pushes, id3, d);
      check(p.length === 1 && p[0].kind === (d === first3 ? 'turn' : 'start'), `${d.label} at the start of game 3: ${JSON.stringify(p)}`);
    }
    check(about(n.pushes, id3, A).length === 0, 'the starter gets nothing');
    if (logMails) {
      const m = n.mails.filter((x) => x.to === emailC);
      check(m.length === (first3 === C ? 1 : 0), `C's turn mail at the start: ${JSON.stringify(m)}`);
    }
  }
  // A nudge: the player on turn hasn't looked at the game, so it goes; once per 6 hours.
  const nudger = [A, B, C].find((d) => d !== first3)!;
  const nudged = await nudger.ok('nudge', { id: id3 });
  check(nudged.sent === true, `the nudge was sent: ${JSON.stringify(nudged)}`);
  await nudger.refused('too_many', 'nudge', { id: id3 });
  await first3.refused('turn', 'nudge', { id: id3 });
  if (logPushes) {
    const p = about(news().pushes, id3, first3, 'nudge');
    check(p.length === 1 && p[0].payload.title.includes(nudger.name), `the nudge push: ${JSON.stringify(p)}`);
  }
  // Chat: the others aren't looking, so they get a push, but only one per 5 minutes.
  await A.ok('chat', { id: id3, text: 'Veel succes!' });
  await A.ok('chat', { id: id3, text: 'Nog eentje' });
  if (logPushes) {
    const n = news();
    for (const d of [B, C]) {
      const p = about(n.pushes, id3, d, 'chat');
      check(p.length === 1 && p[0].payload.body === 'Veel succes!' && p[0].payload.title === A.name, `${d.label}'s chat push: ${JSON.stringify(p)}`);
    }
  }
  // Play until C has had a turn: each player looks only when it's their turn.
  let cPlayed = first3 === C ? 0 : -1;
  for (let i = 0; i < 400 && g3.status === 'active' && cPlayed < 1; i++) {
    g3 = await A.game(id3);
    if (g3.status !== 'active') break;
    const actor = seats3.get(viewActor(g3.view!))!;
    if (actor === C && cPlayed < 0) {
      if (logPushes) {
        news(); // (the push came with the move before, so look at everything logged so far)
        check(about(pushes, id3, C, 'turn').length === 1, `C, not looking, hears it's their turn: ${JSON.stringify(about(pushes, id3, C))}`);
        if (logMails) check(mails.filter((m) => m.to === emailC && m.body.includes(`?game=${id3}`)).length === 1, 'C gets a turn mail with a link');
      }
      cPlayed = 0;
    }
    const mine = actor === A ? g3 : await actor.game(id3);
    await play(actor, mine);
    if (actor === C) cPlayed++;
    if (logPushes) noneToWatchers(news().pushes, id3, all);
  }
  check(cPlayed >= 1 || g3.status !== 'active', 'C had a turn');
  if (g3.status === 'active') {
    const r = await B.ok('act', { id: id3, n: 0, action: { t: 'resign' } });
    g3 = r.game;
    check(g3.status === 'over' && g3.view!.resigned.includes(seatOf3(B)), 'B resigned from any seat: over');
    check(g3.view!.result!.find((r) => r.seat === seatOf3(B))!.place === 3, 'B comes last');
  }
  if (logPushes) {
    const n = news();
    noneToWatchers(n.pushes, id3, all);
    check(about(n.pushes, id3, A).length === 0, 'A was looking: no game-over push');
  }

  // ── C on a second device: logs in with the e-mail address ──
  step = 'second device';
  const C2 = new Device('C2', 55);
  if (logMails) {
    await C2.ok('push', { sub: fakeSubscription(), lang: 'nl' });
    check((await C2.ok('mail', { email: emailC, lang: 'nl' })).ok === true, 'mail from the second device');
    const code = news().mails.find((m) => m.to === emailC)?.subject.match(/(\d{6})/)?.[1];
    check(code, 'a code for the second device');
    const ask = await C2.ok('verify', { email: emailC, code });
    check(ask.ok === false && ask.reason === 'switch' && ask.name === C.name, `verify without switch asks first: ${JSON.stringify(ask)}`);
    const v = await C2.ok('verify', { email: emailC, code, switch: true });
    check(v.ok === true && v.switched === true && v.name === C.name, `verify with switch: ${JSON.stringify(v)}`);
    const g = await C2.games();
    check(g.pid === C.pid && g.name === C.name && g.email === emailC && g.games.some((x) => x.id === id3), 'the second device plays as C');
    await C2.ok('unmail');
    check((await C.games()).email === null, 'unmail: no address any more');
  }

  /** More devices to delete at the end (on a server of its own). */
  const extra: Device[] = [];

  // ── Game 4: a player deletes themselves mid-game ──
  step = 'delete player';
  const D = new Device('D', 66);
  extra.push(D);
  D.name = (await D.ok('claim', { name: `FlowD${tag}` })).name;
  const oldD = (await D.games()).pid;
  let g4: GameDetail = (await A.ok('create', { max: 2, options: { market: false } })).game;
  const id4 = g4.id;
  await D.ok('join', { code: g4.code });
  await A.ok('start', { id: id4 });
  news();
  check((await D.ok('delete')).ok === true, 'delete');
  g4 = await A.game(id4);
  const seatD = g4.seats.find((s) => s.pid === '')!;
  check(g4.status === 'over' && seatD && seatD.name === 'Speler' && g4.view!.resigned.includes(seatD.seat), `the deleted player resigned and has no name: ${JSON.stringify(g4.seats)}`);
  if (logPushes) {
    const p = about(news().pushes, id4, A, 'over');
    check(p.length === 1 && p[0].payload.title === 'Het potje is afgelopen' && p[0].payload.body.includes('gewonnen'), `A's game-over push (in Dutch): ${JSON.stringify(p)}`);
  }
  const afterD = await D.games();
  check(afterD.pid !== oldD && afterD.name === '' && afterD.games.length === 0, 'the device goes on as a new player');

  // ── Game 4b: secret cash and shares: each player sees only their own, until the game is over ──
  step = 'secret';
  let gs: GameDetail = (await A.ok('create', { max: 2, options: { market: false, hideCash: true } })).game;
  const idS = gs.id;
  check(gs.options.hideCash === true && !gs.options.hideShares, `a new game keeps hideCash: ${JSON.stringify(gs.options)}`);
  gs = (await A.ok('options', { id: idS, max: 2, options: { ...gs.options, hideShares: true } })).game;
  check(gs.options.hideCash === true && gs.options.hideShares === true, `the lobby keeps both secret options: ${JSON.stringify(gs.options)}`);
  await B.ok('join', { code: gs.code });
  gs = (await A.ok('start', { id: idS })).game;
  const gsB = await B.game(idS);
  for (const [who, g] of [['A', gs], ['B', gsB]] as const) {
    const own = g.view!.players[g.you];
    const other = g.view!.players[1 - g.you];
    check(own.cash === 6000 && own.shares?.length === 7, `${who} sees their own cash and shares: ${JSON.stringify(own)}`);
    check(other.cash === null && other.shares === null && other.tiles === 6, `${who} doesn't see the other's: ${JSON.stringify(other)}`);
    check(g.view!.bank.length === 7 && g.view!.bank.every((n) => n === 25), `${who} sees the bank: ${JSON.stringify(g.view!.bank)}`);
  }
  const overS = (await A.ok('act', { id: idS, n: gs.view!.moves, action: { t: 'resign' } })).game as GameDetail;
  check(overS.status === 'over' && overS.view!.players.every((p) => p.cash !== null && p.shares !== null), 'at the end everything shows');
  news();

  // ── Game 5: a lobby with an invitation that is declined, options, and the host leaving ──
  step = 'lobby';
  let g5: GameDetail = (await A.ok('create', { max: 3, options: { market: false }, invite: [C.pid, A.pid, 'nobody'] })).game;
  const id5 = g5.id;
  check(g5.seats.length === 2 && g5.seats[1].pid === C.pid && !g5.seats[1].joined, `invited at create: ${JSON.stringify(g5.seats)}`);
  if (logPushes) check(about(news().pushes, id5, C, 'invite').length >= 1, 'C hears about the invitation (on each device)');
  check((await C.games()).games.find((g) => g.id === id5)?.invited === true, 'C sees the invitation');
  await C.ok('leave', { id: id5 });
  g5 = await A.game(id5);
  check(g5.status === 'lobby' && g5.seats.length === 1, 'declined: the seat is gone, no start with one player');
  await A.refused('few_players', 'start', { id: id5 });
  g5 = (await A.ok('options', { id: id5, max: 4, options: { market: true, companies: 'classic' } })).game;
  check(g5.max === 4 && g5.options.market === true && g5.options.companies === 'classic', 'options changed');
  g5 = (await A.ok('options', { id: id5, max: 4, options: { market: true, companies: 'monopoly' } })).game;
  check(g5.options.companies === 'liquidate', 'an unknown company set is the house one');
  await A.broken(400, 'options', { id: id5, max: 7, options: { market: true } });
  g5 = (await B.ok('join', { code: g5.code })).game;
  check(g5.status === 'lobby' && g5.seats.length === 2 && g5.you === 1, 'a join by code doesn\'t start it');
  await B.ok('chat', { id: id5, text: 'hoi' });
  await B.ok('leave', { id: id5 });
  g5 = await A.game(id5);
  check(g5.seats.length === 1 && g5.chat.length === 0, 'leaving takes your seat and chat lines along');
  await B.ok('join', { code: g5.code });
  await A.ok('leave', { id: id5 });
  await B.refused('no_game', 'game', { id: id5 });

  // ── Game P: a game two phones played between them goes on online ──
  step = 'pair';
  {
    const p = pairGame(7001, 40);
    const early = { ...p.pair, moves: p.pair.moves.slice(0, 30) };
    await A.broken(400, 'adopt', { pair: { ...early, id: 'x' }, seat: 1 });
    await A.broken(400, 'adopt', { pair: early, seat: 2 });
    await A.refused('pair_moves', 'adopt', { pair: { ...early, moves: [...early.moves, { seat: 0, action: { t: 'place', tile: 999 } }] }, seat: 1 });
    // A's phone plays seat 1, and asks first: a lobby that only waits for the other phone.
    let gp: GameDetail = (await A.ok('adopt', { pair: early, seat: 1 })).game;
    const idP = gp.id;
    check(gp.status === 'lobby' && gp.max === 2 && gp.seats.length === 1 && gp.pair === p.pair.id && gp.view === null, `the first phone gets a lobby: ${JSON.stringify(gp).slice(0, 300)}`);
    check(gp.options.market === true, 'with the options of the phones\' game');
    await A.refused('started', 'options', { id: idP, max: 3, options: { market: false } });
    await A.refused('started', 'import', { id: idP, board: null });
    await A.refused('few_players', 'start', { id: idP });
    check((await A.ok('adopt', { pair: early, seat: 1 })).game.id === idP, 'asking again gives the same lobby');
    await A.refused('pair_taken', 'adopt', { pair: early, seat: 0 });
    await B.refused('pair_taken', 'adopt', { pair: p.pair, seat: 1 });
    await C.refused('pair_taken', 'adopt', { pair: { ...p.pair, seed: p.pair.seed + 1 }, seat: 0 });
    const listed = (await A.games()).games.find((g) => g.id === idP);
    check(listed?.pair === p.pair.id && listed.status === 'lobby', 'the lobby is in the list, with the game it continues');
    news();
    // B's phone played on meanwhile: it brings ten more moves, takes seat 0, and the game goes on.
    const gpB: GameDetail = (await B.ok('adopt', { pair: p.pair, seat: 0 })).game;
    check(gpB.id === idP && gpB.pair === p.pair.id, 'the second phone lands in the same game');
    checkAdopted(gpB, p.state, 0, 'B');
    gp = await A.game(idP);
    checkAdopted(gp, p.state, 1, 'A');
    check(gp.seats[1].pid === A.pid && gp.seats[0].pid === B.pid, 'each sits where they sat on their phone');
    if (logPushes) check(about(news().pushes, idP, A).length >= 1, 'A hears the game goes on');
    check((await B.ok('adopt', { pair: p.pair, seat: 0 })).game.status === 'active', 'asking again once it runs gives the game');
    await C.refused('pair_taken', 'adopt', { pair: p.pair, seat: 0 });
    // And it plays on as any online game, to the end.
    const seatsP = seating(gp, [A, B]);
    let cur = gp;
    for (let i = 0; i < 600 && cur.status === 'active'; i++) {
      const d = seatsP.get(viewActor(cur.view!))!;
      cur = await play(d, await d.game(idP));
    }
    check(cur.status === 'over' && cur.view!.result !== null, 'the game from two phones is played to the end online');

    // The other way in: someone joins the lobby with its code (the other player on another device).
    const q = pairGame(7002, 13);
    let gq: GameDetail = (await A.ok('adopt', { pair: q.pair, seat: 0 })).game;
    check(gq.status === 'lobby', 'a second game from two phones');
    const gqC: GameDetail = (await C.ok('join', { code: gq.code })).game;
    checkAdopted(gqC, q.state, 1, 'C by code');
    gq = await A.game(gq.id);
    checkAdopted(gq, q.state, 0, 'A');
    await A.ok('act', { id: gq.id, n: gq.view!.moves, action: { t: 'resign' } });

    // A lobby that is cancelled gives the game back: it can be brought again.
    const r = pairGame(7003, 5);
    const first = (await A.ok('adopt', { pair: r.pair, seat: 0 })).game as GameDetail;
    await A.ok('leave', { id: first.id });
    const again = (await A.ok('adopt', { pair: r.pair, seat: 0 })).game as GameDetail;
    check(again.id !== first.id && again.status === 'lobby', 'after cancelling, the same game makes a new lobby');
    await A.ok('leave', { id: again.id });
    // A game that is over has nothing to go on with.
    await B.refused('pair_moves', 'adopt', { pair: pairGame(7004, Infinity).pair, seat: 0 });
    news();
  }

  // ── Game T: a game continued from a real table ──
  step = 'table';
  {
    const T = (label: string): number => 'ABCDEFGHI'.indexOf(label.slice(-1)) * 12 + Number(label.slice(0, -1)) - 1;
    const draw = (rows: string[]): number[] => rows.join('').split('').map((ch) => (ch === '.' ? -1 : ch === 'x' ? 7 : ch.charCodeAt(0) - 97));
    const none = '............';
    const board = draw(['aaa.........', none, '..bb....x...', none, none, none, none, none, none]);
    const zeros = [0, 0, 0, 0, 0, 0, 0];
    const handA = ['4A', '9I', '1I', '5E', '6E', '7E'].map(T);
    const handB = ['12A', '12I', '8G', '2E', '3E', '4E'].map(T);
    const handC = ['10E', '11E', '12E', '10G', '11G'].map(T);
    let gt: GameDetail = (await A.ok('create', { max: 3, options: { market: false, companies: 'classic' } })).game;
    const idT = gt.id;
    check(gt.import === undefined, 'an ordinary lobby continues nothing');
    await B.ok('join', { code: gt.code });
    await B.refused('not_host', 'import', { id: idT, board });
    await A.refused('setup_board', 'import', { id: idT, board: draw(['a...........', none, none, none, none, none, none, none, none]) });
    await A.refused('setup_board', 'import', { id: idT, board: board.slice(1) });
    await A.refused('setup_board', 'import', { id: idT, first: 1 });
    await B.refused('setup_board', 'setup', { id: idT, hand: handB, cash: 0, shares: zeros });
    gt = (await A.ok('import', { id: idT, board })).game;
    check(gt.status === 'lobby' && gt.import?.first === 0 && gt.import.mine === null, `the lobby continues a table: ${JSON.stringify(gt.import)}`);
    check(JSON.stringify(gt.import.board) === JSON.stringify(board) && gt.import.ready.join() === 'false,false' && gt.import.left.every((n) => n === 25), 'the board, nobody ready');
    await A.refused('not_ready', 'start', { id: idT });
    await A.refused('setup_hand', 'setup', { id: idT, hand: [T('1A')], cash: 1000, shares: zeros });
    await A.refused('setup_hand', 'setup', { id: idT, hand: [...handA, T('1B')], cash: 1000, shares: zeros });
    await A.refused('setup_cash', 'setup', { id: idT, hand: handA, cash: 150, shares: zeros });
    await A.refused('setup_shares', 'setup', { id: idT, hand: handA, cash: 100, shares: [26, 0, 0, 0, 0, 0, 0] });
    await A.refused('setup_shares', 'setup', { id: idT, hand: handA, cash: 100, shares: [1, 2] });
    gt = (await A.ok('setup', { id: idT, hand: handA, cash: 4300, shares: [3, 1, 0, 0, 0, 0, 0] })).game;
    check(JSON.stringify(gt.import?.mine) === JSON.stringify({ hand: handA, cash: 4300, shares: [3, 1, 0, 0, 0, 0, 0] }), `A sees what they entered: ${JSON.stringify(gt.import?.mine)}`);
    check(gt.import!.ready.join() === 'true,false', 'A is ready');
    let gtB = await B.game(idT);
    check(gtB.import?.mine === null && gtB.import.left.join() === '22,24,25,25,25,25,25', `B sees what is left, not what A holds: ${JSON.stringify(gtB.import)}`);
    check(!JSON.stringify(gtB).includes('4300') && !JSON.stringify(gtB).includes(JSON.stringify(handA)), 'nothing of A\'s tiles or cash reaches B');
    await B.refused('setup_hand', 'setup', { id: idT, hand: [handA[0]], cash: 0, shares: zeros });
    await B.refused('setup_shares', 'setup', { id: idT, hand: handB, cash: 0, shares: [23, 0, 0, 0, 0, 0, 0] });
    gtB = (await B.ok('setup', { id: idT, hand: handB, cash: 7100, shares: [2, 4, 0, 0, 0, 0, 1] })).game;
    check(gtB.import!.ready.join() === 'true,true', 'both ready');
    await C.ok('join', { code: gt.code });
    await A.refused('not_ready', 'start', { id: idT });
    await C.ok('setup', { id: idT, hand: handC, cash: 0, shares: zeros });
    // The order of the table: C sits between A and B; B is on turn.
    await A.refused('setup_players', 'import', { id: idT, order: [0, 1] });
    await A.refused('setup_players', 'import', { id: idT, order: [0, 1, 1] });
    await A.refused('setup_players', 'import', { id: idT, first: 5 });
    await B.refused('not_host', 'import', { id: idT, order: [1, 0, 2] });
    gt = (await A.ok('import', { id: idT, order: [0, 2, 1] })).game;
    check(gt.seats.map((x) => x.pid).join() === [A.pid, C.pid, B.pid].join() && gt.import!.ready.join() === 'true,true,true', `seats in table order: ${JSON.stringify(gt.seats)}`);
    check(gt.host === 0 && gt.import!.first === 0, 'the host is still the host, and on turn');
    gt = (await A.ok('import', { id: idT, first: 2 })).game;
    check((gt.import!.first as number) === 2, 'B is on turn');
    // A board that covers one of B's tiles: B has to enter again; back to the old board and what B entered counts again.
    const covered = board.slice();
    covered[handB[0]] = 7;
    gt = (await A.ok('import', { id: idT, board: covered })).game;
    check(gt.import!.ready.join() === 'true,true,false', `B's tiles no longer fit: ${JSON.stringify(gt.import!.ready)}`);
    check((await B.game(idT)).import!.mine === null, 'B sees nothing entered');
    await A.refused('not_ready', 'start', { id: idT });
    gt = (await A.ok('import', { id: idT, board })).game;
    check(gt.import!.ready.join() === 'true,true,true', 'the old board again: everyone ready');

    // Photos.
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0, 1, 1, 1, 0, 72, 0, 72, 0, 0, 0xff, 0xd9]).toString('base64');
    await A.broken(400, 'scan', { id: idT, kind: 'board', image: 'not a photo' });
    await A.broken(400, 'scan', { id: idT, kind: 'bord', image: jpeg });
    if (LOCAL) {
      check(gt.scan === true, 'the lobby says photos can be read');
      await B.refused('not_host', 'scan', { id: idT, kind: 'board', image: jpeg });
      await D.refused('not_seated', 'scan', { id: idT, kind: 'hand', image: jpeg });
      const seen = await A.ok('scan', { id: idT, kind: 'board', image: jpeg });
      const expected = draw(['fff.........', none, '..xx....x...', none, none, none, none, none, none]);
      check(JSON.stringify(seen.board) === JSON.stringify(expected), `the board from the photo: ${JSON.stringify(seen.board)}`);
      const mine = await B.ok('scan', { id: idT, kind: 'hand', image: jpeg });
      check(JSON.stringify(mine) === JSON.stringify({ hand: [T('12A'), T('2E')], notes: [3, 0, 2, 1], shares: [0, 4, 0, 0, 0, 0, 2] }), `B's things from the photo: ${JSON.stringify(mine)}`);
      check(scanStub.requests === 2, `the stand-in was asked twice, not ${scanStub.requests}`);
      check(scanStub.problems.length === 0, `requests to the stand-in: ${scanStub.problems.join('; ')}`);
    } else if (!gt.scan) {
      await A.refused('no_scan', 'scan', { id: idT, kind: 'board', image: jpeg });
    }

    gt = (await A.ok('start', { id: idT })).game;
    const v = gt.view!;
    check(gt.status === 'active' && gt.import === undefined, 'started');
    check(JSON.stringify(v.board) === JSON.stringify(board) && v.turn === 2 && v.phase === 'place' && v.turns === 0, `the game goes on from the table: turn ${v.turn}, ${v.phase}`);
    check(JSON.stringify(v.hand) === JSON.stringify(handA) && v.players.map((x) => x.cash).join() === '4300,0,7100', `hands and cash: ${JSON.stringify(v.players)}`);
    check(v.players[2].shares!.join() === '2,4,0,0,0,0,1' && v.bank.join() === '20,20,25,25,25,25,24', `shares and bank: ${JSON.stringify(v.bank)}`);
    check(v.pile === TILES - board.filter((c) => c !== -1).length - 17 && v.players.map((x) => x.tiles).join() === '6,5,6', `the pile is the rest: ${v.pile}`);
    check(JSON.stringify(v.log) === JSON.stringify([{ k: 'import', seat: 2 }]), `the log starts with the table: ${JSON.stringify(v.log)}`);
    gtB = await B.game(idT);
    check(gtB.you === 2 && JSON.stringify(gtB.view!.hand) === JSON.stringify(handB), 'B has their tiles');
    await A.refused('started', 'import', { id: idT, board });
    await A.refused('started', 'setup', { id: idT, hand: handA, cash: 0, shares: zeros });
    // A few turns, to see it plays.
    const table = seating(gt, [A, B, C]);
    let cur = gtB;
    for (let i = 0; i < 9 && cur.view!.phase !== 'over'; i++) {
      const who = table.get(viewActor(cur.view!))!;
      cur = await play(who, await who.game(idT));
    }
    check(cur.view!.turns >= 2, `turns were played: ${cur.view!.turns}`);
    await A.ok('act', { id: idT, n: 0, action: { t: 'resign' } });
    news();
  }

  // ── Game 6: a player without push gets mails: the invitation, their turn (once until they open the game), a nudge ──
  let id6 = 0;
  if (logMails) {
    step = 'mails';
    const F = new Device('F', 88);
    extra.push(F);
    F.name = (await F.ok('claim', { name: `FlowF${tag}` })).name;
    await F.games('en');
    const emailF = `flow-f-${tag}-${rand(3)}@example.com`;
    await F.ok('mail', { email: emailF, lang: 'en' });
    const code = news().mails.find((m) => m.to === emailF)?.subject.match(/(\d{6})/)?.[1];
    check(code, 'a code for F');
    check((await F.ok('verify', { email: emailF, code })).ok === true, 'F verified');
    await F.ok('notify', { mail: true });
    const g6: GameDetail = (await A.ok('create', { max: 2, options: { market: false }, invite: [F.pid] })).game;
    id6 = g6.id;
    const invitation = news().mails.filter((x) => x.to === emailF);
    check(invitation.length === 1 && invitation[0].subject.includes(A.name) && invitation[0].body.includes(`?game=${id6}`), `F's invitation by mail: ${JSON.stringify(invitation)}`);
    const gf: GameDetail = (await F.ok('join', { code: g6.code })).game;
    check(gf.status === 'active' && gf.view !== null, 'accepting the invitation starts the game');
    const seatF = gf.you;
    // F never polls (so never counts as looking): it gets its view from a stale action's answer, and plays from the answers.
    let becameActor = 0;
    let previous = viewActor(gf.view!);
    for (let i = 0; i < 600 && becameActor < 2; i++) {
      const a = await A.game(id6);
      if (a.status !== 'active') break;
      const actor = viewActor(a.view!);
      if (actor === seatF) {
        if (previous !== seatF) {
          becameActor++;
          news();
          const turn = mails.filter((x) => x.to === emailF && x.subject === `Your turn against ${A.name}` && x.body.includes(`?game=${id6}`));
          check(turn.length === 1, `F is mailed about their turn once, not again before opening the game (turn ${becameActor}: ${turn.length} mails)`);
          if (becameActor === 1) {
            check((await A.ok('nudge', { id: id6 })).sent === true, 'a nudge to a player without push is mailed');
            const nudge = news().mails.filter((x) => x.to === emailF && x.subject === `${A.name} is waiting for your move`);
            check(nudge.length === 1 && nudge[0].body.includes(`?game=${id6}`), `F's nudge mail: ${JSON.stringify(nudge)}`);
          }
        }
        let view = (await F.refused('stale', 'act', { id: id6, n: -1, action: { t: 'end' } })).game as GameDetail;
        while (view.status === 'active' && viewActor(view.view!) === seatF) view = await play(F, view);
      } else {
        await play(A, a);
      }
      previous = actor;
    }
    check(becameActor === 2, `F became the actor twice (${becameActor})`);
    await A.ok('act', { id: id6, n: 0, action: { t: 'resign' } });
  }

  // ── The list ──
  step = 'games list';
  const listA = await A.games();
  for (const id of [id1, id2, id3, id4]) check(listA.games.some((g) => g.id === id), `A's list has game ${id}`);
  check(!listA.games.some((g) => g.id === id5), 'a deleted lobby is gone from the list');
  for (let i = 1; i < listA.games.length; i++) check(listA.games[i - 1].updated >= listA.games[i].updated, 'newest change first');
  const opp = listA.opponents.map((o) => o.pid);
  check(opp.includes(B.pid) && opp.includes(C.pid) && !opp.includes(A.pid) && !opp.includes(oldD), `opponents: ${JSON.stringify(listA.opponents)}`);
  check(listA.opponents.find((o) => o.pid === B.pid)!.name === B.name, 'opponents have their names');

  step = 'chat limit';
  let limited = false;
  for (let i = 0; i < 25 && !limited; i++) {
    const r = await post({ t: 'chat', token: B.token, id: id1, text: `bericht ${i}` });
    limited = r.data?.code === 'too_many';
  }
  check(limited, 'at most 20 chat lines a minute');

  // ── The admin page ──
  if (PASSWORD) {
    step = 'admin';
    const admin = async (action: string, body: Record<string, unknown> = {}) => {
      const r = await post({ t: 'admin', password: PASSWORD, action, ...body });
      check(r.status === 200, `admin ${action}: HTTP ${r.status} ${JSON.stringify(r.data)}`);
      return r.data;
    };
    const denied = await post({ t: 'admin', password: 'wrong', action: 'server' });
    check(denied.status === 403 && denied.data.error === 'Wrong password', 'a wrong password');
    const o = await admin('overview', { days: 30 });
    check(o.today && o.totals.games.over >= 3 && o.totals.players >= 3 && o.totals.push >= 3, `overview: ${JSON.stringify(o.totals)}`);
    check(o.active.at(-1).day === o.today && o.active.at(-1).dau >= 1, 'overview: today is active');
    check(o.games.at(-1).day === o.today && o.games.at(-1).online >= 4 && o.games.at(-1).local >= 1 && o.games.at(-1).finished >= 3, `overview: games ${JSON.stringify(o.games.at(-1))}`);
    check(o.newDevices.at(-1).day === o.today && o.newDevices.at(-1).n >= 1, 'overview: new devices');
    check((await admin('overview', { days: 0 })).active.length >= 1, 'overview of all time');
    const list = await admin('games', { q: A.name });
    check(list.total >= 4 && list.page === 1 && list.pages >= 1 && list.games.some((g: any) => g.id === id1), `games: ${list.total}`);
    const item = list.games.find((g: any) => g.id === id1);
    check(item.seats.length === 2 && item.turns > 0 && item.moves === g1.view!.moves && item.chat >= 10 && item.ended > 0, `games item: ${JSON.stringify(item)}`);
    check((await admin('games', { status: 'over' })).games.every((g: any) => g.status === 'over'), 'games by status');
    const one = await admin('game', { id: id1 });
    check(Array.isArray(one.state.pile) && typeof one.state.seed === 'number' && one.state.players[0].hand, 'game: the whole state');
    check(one.moves.length === g1.view!.moves && one.moves[0].n === 0 && one.game.max === 2 && one.game.host === 0 && one.game.options.market === true, 'game: moves and settings');
    check(one.chat.length === item.chat, 'game: all chat lines');
    const players = await admin('players', { q: B.pid });
    check(players.total === 1 && players.players[0].name === B.name && players.players[0].push === 1 && players.players[0].devices === 1, `players: ${JSON.stringify(players)}`);
    check(players.players[0].games.over >= 2, 'players: games');
    check((await admin('rename', { pid: B.pid, name: A.name })).reason === 'taken', 'rename to a taken name');
    check((await admin('rename', { pid: B.pid, name: 'kut' })).reason === 'refused', 'rename to a rude name');
    const renamed = `FlowB${tag}x`;
    check((await admin('rename', { pid: B.pid, name: renamed })).ok === true, 'rename');
    check((await B.games()).name === renamed && (await A.game(id1)).seats.some((s) => s.name === renamed), 'the new name shows in their games');
    B.name = renamed;
    check((await admin('email', { pid: B.pid, email: 'nope' })).reason === 'invalid', 'email: invalid');
    const emailB = `flow-b-${tag}-${rand(3)}@example.com`;
    check((await admin('email', { pid: B.pid, email: emailB })).ok === true, 'email');
    check((await admin('email', { pid: A.pid, email: emailB })).reason === 'taken', 'email: taken');
    check((await B.games()).email === emailB, 'the address shows');
    check((await admin('email', { pid: B.pid, email: '' })).ok === true && (await B.games()).email === null, 'email removed');
    check((await admin('block', { pid: B.pid, on: true })).ok === true, 'block');
    await B.refused('blocked', 'create', { max: 2, options: { market: false } });
    await B.refused('blocked', 'chat', { id: id3, text: 'hoi' });
    check((await admin('block', { pid: B.pid, on: false })).ok === true, 'unblock');
    const mt = await admin('mailtest', { to: 'flow@example.com' });
    check(typeof mt.ok === 'boolean' && typeof mt.method === 'string' && Array.isArray(mt.log), `mailtest: ${JSON.stringify(mt)}`);
    const pt = await admin('pushtest', { pid: A.pid });
    check(Array.isArray(pt.results) && pt.results.length === 1 && (health.push !== 'log' || (pt.ok === true && pt.sent === 1)), `pushtest: ${JSON.stringify(pt)}`);
    const server = await admin('server');
    check(server.schema === health.schema && server.database.bytes > 0 && typeof server.vapid === 'boolean' && server.url.endsWith('/'), `server: ${JSON.stringify(server)}`);
    const E = new Device('E', 77);
    extra.push(E);
    await E.ok('claim', { name: `FlowE${tag}` });
    const pidE = (await E.games()).pid;
    check((await admin('unplayer', { pid: pidE })).ok === true, 'unplayer');
    check((await E.games()).pid !== pidE, 'unplayer: the device is a new player');
    const r = await post({ t: 'admin', password: PASSWORD, action: 'rename', pid: pidE, name: 'x' });
    check(r.status === 400, 'an unknown pid');
    check((await admin('delete_game', { id: id4 })).ok === true, 'delete_game');
    await A.refused('no_game', 'game', { id: id4 });
  }

  if (LOCAL) {
    step = 'join limit';
    let limited = false;
    for (let i = 0; i < 25 && !limited; i++) {
      const r = await post({ t: 'join', token: N.token, code: 'Z1Z1Z' });
      limited = r.data?.code === 'too_many';
    }
    check(limited, 'at most 20 wrong codes per 10 minutes');
  } else {
    step = 'clean up';
    for (const d of [A, B, C, ...extra]) await d.ok('delete');
    if (PASSWORD) {
      for (const id of [id1, id2, id3, id4, id6]) if (id > 0) await post({ t: 'admin', password: PASSWORD, action: 'delete_game', id });
    }
  }
  const counted = `${pushes.length} pushes and ${mails.length} mails checked`;
  return `flow OK: ${checks} checks; game 1 took ${g1.view!.moves} actions; ${logPushes || logMails ? counted : 'logs not checked'}${PASSWORD ? '; admin checked' : ''}`;
}

// ─── A server of its own (--local) ─────────────────────────────────────────

async function freePort(): Promise<number> {
  return new Promise((done) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => done(port));
    });
  });
}

/**
 * A stand-in for Anthropic's Messages API (api.php's claudeJson asks it instead, see LIQUIDATE_ANTHROPIC_URL): checks
 * what a request must have and answers what a model might say about a photo, sloppy labels and unknown hotels included.
 */
const SCAN_KEY = 'flow-key';
const scanStub: { server: Server | null; requests: number; problems: string[] } = { server: null, requests: 0, problems: [] };

async function startScanStub(): Promise<number> {
  const port = await freePort();
  scanStub.server = createHttpServer((req, res) => {
    let raw = '';
    req.on('data', (b: Buffer) => (raw += b.toString()));
    req.on('end', () => {
      scanStub.requests++;
      const body = JSON.parse(raw) as any;
      const content = body.messages?.[0]?.content;
      const schema = body.output_config?.format?.schema;
      const wrong = (what: string) => scanStub.problems.push(what);
      if (req.headers['x-api-key'] !== SCAN_KEY) wrong('x-api-key');
      if (!req.headers['anthropic-version']) wrong('anthropic-version');
      if (typeof body.model !== 'string' || !(body.max_tokens > 0)) wrong('model/max_tokens');
      if (content?.[0]?.type !== 'image' || content[0].source?.type !== 'base64' || content[0].source.media_type !== 'image/jpeg' || !content[0].source.data) wrong('image block');
      if (content?.[1]?.type !== 'text' || !/Acquire/.test(content[1].text) || !/0 = Airport/.test(content[1].text)) wrong('prompt');
      if (body.output_config?.format?.type !== 'json_schema' || schema?.additionalProperties !== false) wrong('output_config.format');
      const answer = schema?.properties?.chains
        ? { tiles: ['1A', '2-a', ' 3A', 'C3', '4C', '9c', 'Z9', '13A', ''], chains: [{ hotel: 9, tile: '3C' }, { hotel: 5, tile: '2A' }, { hotel: 5, tile: '4C' }, { hotel: 2, tile: '9C' }], doubts: '' }
        : {
            tiles: ['12A', '1A', '2E', '2e'],
            notes: [{ value: 100, count: 3 }, { value: 1000, count: 2 }, { value: 5000, count: 1 }],
            shares: [{ hotel: 1, count: 4 }, { hotel: 6, count: 2 }, { hotel: -1, count: 3 }],
            doubts: 'a stack',
          };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'msg_flow', type: 'message', role: 'assistant', model: body.model, stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: JSON.stringify(answer) }], usage: {} }));
    });
  });
  await new Promise<void>((done) => scanStub.server!.listen(port, '127.0.0.1', done));
  return port;
}

async function startServer(): Promise<{ child: ChildProcess; dir: string; stderr: () => string }> {
  const dir = mkdtempSync(join(tmpdir(), 'liquidate-flow-'));
  const site = join(dir, 'site');
  DATA = join(dir, 'data');
  mkdirSync(site);
  mkdirSync(DATA);
  copyFileSync(join(root, 'php/api.php'), join(site, 'api.php'));
  copyFileSync(join(root, 'php/rules.php'), join(site, 'rules.php'));
  cpSync(join(root, 'lang'), join(site, 'lang'), { recursive: true });
  const scanPort = await startScanStub();
  writeFileSync(
    join(site, 'config.php'),
    `<?php\ndefine('LIQUIDATE_DATA_DIR', ${JSON.stringify(DATA)});\ndefine('LIQUIDATE_ADMIN_PASSWORD', '${LOCAL_PASSWORD}');\n` +
      `define('LIQUIDATE_ANTHROPIC_KEY', '${SCAN_KEY}');\ndefine('LIQUIDATE_ANTHROPIC_URL', 'http://127.0.0.1:${scanPort}/v1/messages');\n`,
  );
  const port = await freePort();
  API = `http://127.0.0.1:${port}/api.php`;
  let err = '';
  const child = spawn('php', ['-d', 'display_errors=1', '-d', 'log_errors=1', '-d', 'error_reporting=-1', '-S', `127.0.0.1:${port}`, '-t', site], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr!.on('data', (b: Buffer) => (err += b.toString()));
  child.stdout!.on('data', (b: Buffer) => (err += b.toString()));
  for (let i = 0; i < 50; i++) {
    try {
      if ((await fetch(API)).ok) break;
    } catch {
      await sleep(100);
    }
  }
  return { child, dir, stderr: () => err };
}

/** What php -S printed besides its own request lines: warnings, notices, error_log(). */
function phpComplaints(stderr: string): string[] {
  return stderr
    .split('\n')
    .map((l) => l.replace(/^\[[^\]]+\] /, ''))
    .filter((l) => l.trim() !== '' && !/^(127\.0\.0\.1:\d+ (Accepted|Closing|\[\d+\]: )|PHP [\d.]+ Development Server)/.test(l));
}

let server: Awaited<ReturnType<typeof startServer>> | null = null;
let exitCode = 0;
try {
  if (LOCAL) server = await startServer();
  console.log(await flow());
} catch (e) {
  console.error(e instanceof FlowError ? `flow FAILED at ${e.message}` : e);
  exitCode = 1;
} finally {
  scanStub.server?.close();
  if (server) {
    server.child.kill();
    await sleep(100);
    const complaints = phpComplaints(server.stderr());
    if (complaints.length > 0) {
      console.error(`PHP complained:\n${complaints.slice(0, 30).join('\n')}`);
      exitCode = 1;
    } else {
      console.log('php -S: no warnings or errors');
    }
    rmSync(server.dir, { recursive: true, force: true });
  }
}
process.exit(exitCode);
