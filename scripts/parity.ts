/**
 * TS ↔ PHP parity of the rules: php/rules.php (what the server referees with) must play exactly like src/core/*.ts.
 *
 *   npm run parity [games] [firstSeed]     (default 300 games, seed 1)
 *
 * Plays seeded bot games through the TS engine: 2–6 players, market on/off, bot levels 0 and 1, some with odd seeds;
 * a third run until nobody can move (the bots never declare the end), a few end in a resignation (also halfway a
 * merger). Every seventh game is one continued from a table (importGame, from the setup a bot game had after a while),
 * and a list of setups, most of them impossible, goes through checkSetup on both sides. Plus a few crafted starts (drawn boards) for what bot games never get to: stuck with tiles left in the pile,
 * founding with an empty bank, a four-way merger with ties, a resignation in each phase of a merger. Mixed in: refused actions (wrong seat or phase, strings/floats/null/arrays for numbers, missing fields,
 * out-of-range tiles and chains, odd trades, selling more than held, four or unaffordable shares, `end` when not
 * allowed, unknown `t`, no object at all) and views of random seats (also -1). Everything goes to a temp JSON Lines
 * file; scripts/parity.php replays it and prints per step the error code and an md5 of the canonical JSON (sorted
 * keys) of the state or view, which must equal ours. On the first difference PHP replays that game with full states
 * and the JSON path of the first differing value is printed. Anything PHP writes to stderr (a warning, a notice)
 * fails too.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BRACKETS,
  CHAIN_COUNT,
  CHAINS,
  COLS,
  EMPTY,
  LOOSE,
  ROW_LETTERS,
  ROWS,
  RULES,
  TILES,
  majorityBonus,
  minorityBonus,
  sharePrice,
} from '../src/config';
import { adjacentChains, chainSize, chainSizes, classify, neighbors, playable, tileLabel } from '../src/core/board';
import { type BotLevel, botAction } from '../src/core/bot';
import {
  ACTION_ERRORS,
  type Action,
  type ActionError,
  type Options,
  type Phase,
  SETUP_ERRORS,
  type Setup,
  type State,
  actor,
  apply,
  bankShares,
  canEnd,
  checkSetup,
  importGame,
  netWorth,
  newGame,
  openViewFor,
  viewFor,
} from '../src/core/engine';
import { Rng } from '../src/core/rng';

const games = Number(process.argv[2] ?? 300);
const firstSeed = Number(process.argv[3] ?? 1);
if (!Number.isInteger(games) || games < 1 || !Number.isInteger(firstSeed)) {
  console.error('usage: npm run parity [games] [firstSeed]');
  process.exit(2);
}

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
/** An action (seat `s` plays `a`, which may be any JSON) or a view for seat `v`. */
type Step = { s: number; a: Json } | { v: number };
interface Game {
  seed: number;
  players: number;
  options: Options;
  /** A crafted game starts from this state instead of newGame(seed, players, options). */
  state?: State;
  /** A game continued from a real table: importGame(seed, options, setup) instead of newGame. */
  setup?: Setup;
  name?: string;
  steps: Step[];
}
/** Our results, as parity.php prints them: hashes of the state at the start and the end, a summary per step. */
interface Results {
  init: string;
  steps: string[];
  final: string;
}

/** Seeds for the Rng check, and n for its int(n): edges of the unsigned 32-bit state included. */
const RNG_SEEDS = [0, 1, 2, 42, 7919, 0x5bd1e995, 0x7fffffff, 0x80000000, 0xfffffffe, 0xffffffff, -1, -2, -123456789, 2 ** 32, 2 ** 32 + 7, 2 ** 40 + 3, 2 ** 52 + 1];
const RNG_N = [1, 2, 3, 7, 12, 108, 1000, 2 ** 20, 2 ** 21];
/** Every 25th game deals from one of these instead of firstSeed + g. */
const WILD_SEEDS = [0, 0x7fffffff, 0x80000000, 0xffffffff, -1, -987654321, 2 ** 32 + 12345, 2 ** 40 + 3];

const range = (n: number): number[] => Array.from({ length: n }, (_, i) => i);
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

// ─── Canonical JSON and the records (parity.php builds the same ones) ──────

function canon(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canon);
  if (v !== null && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v).sort()) out[k] = canon((v as Record<string, unknown>)[k]);
    return out;
  }
  return v;
}

const digest = (v: unknown): string => createHash('md5').update(JSON.stringify(canon(v))).digest('hex');

/** The state after an action; of the log only what was added since the previous action (the full log is in final). */
const stepRecord = (s: State, from: number) => ({ ...s, log: s.log.slice(from), logLen: s.log.length });

/** A view, plus what the server may compute from it. Without fullLog only the log's length and last event count. */
function viewRecord(s: State, seat: number, fullLog: boolean) {
  const v = viewFor(s, seat);
  return {
    view: fullLog ? v : { ...v, log: { n: v.log.length, last: v.log[v.log.length - 1] ?? null } },
    actor: actor(s),
    canEnd: canEnd(v.board),
    sizes: chainSizes(v.board),
    bank: range(CHAIN_COUNT).map((c) => bankShares(s, c)),
    worth: v.players.map((_, seat2) => netWorth(v, seat2)),
    kinds: s.players.map((p) => p.hand.map((t) => classify(v.board, t))),
  };
}

const finalRecord = (s: State) => ({
  state: s,
  view: viewRecord(s, -1, true),
  kinds: range(TILES).map((t) => classify(s.board, t)),
  adjacent: range(TILES).map((t) => adjacentChains(s.board, t)),
});

function configRecord() {
  return {
    setups: SETUPS.map((x) => checkSetup(x)),
    COLS,
    ROWS,
    TILES,
    ROW_LETTERS,
    EMPTY,
    LOOSE,
    RULES,
    BRACKETS,
    CHAINS,
    CHAIN_COUNT,
    ACTION_ERRORS,
    prices: range(CHAIN_COUNT).map((c) => range(TILES + 2).map((size) => [sharePrice(c, size), majorityBonus(c, size), minorityBonus(c, size)])),
    labels: range(TILES).map(tileLabel),
    neighbors: range(TILES).map(neighbors),
    rng: RNG_SEEDS.map((seed) => {
      const r = new Rng(seed);
      const a = r.a;
      return { a, next32: range(10).map(() => r.next32()), int: RNG_N.map((n) => r.int(n)), after: r.a };
    }),
  };
}

// ─── Games continued from a table ──────────────────────────────────────────

/** What lies on the table of a bot game after `turns` turns (when someone is about to place a tile). */
function setupFrom(seed: number, players: number, turns: number): Setup {
  const s = newGame(seed, players, { market: false });
  const r = new Rng(seed ^ 0x51ed270b);
  for (let n = 0; n < 5000 && s.phase !== 'over' && !(s.phase === 'place' && s.turns >= turns); n++) {
    let action = botAction(openViewFor(s, actor(s)), r, 1);
    if (action.t === 'end' || (action.t === 'buy' && action.end)) action = action.t === 'buy' ? { t: 'buy', chains: action.chains } : { t: 'buy', chains: [] };
    if (apply(s, actor(s), action) !== null) break;
  }
  // A finished game has no shares left; its board and hands still make a table.
  return { board: s.board.slice(), players: s.players.map((p) => ({ hand: p.hand.slice(), cash: p.cash, shares: p.shares.slice() })), first: s.turn };
}

/** Setups for checkSetup on both sides: a few that can be played from, and everything that can't. */
const SETUPS: Json[] = (() => {
  const base = (): Setup => setupFrom(5, 3, 14);
  const change = (f: (s: Setup) => void): Json => {
    const s = base();
    f(s);
    return s as unknown as Json;
  };
  const any = (f: (s: Record<string, Json>) => void): Json => {
    const s = clone(base()) as unknown as Record<string, Json>;
    f(s);
    return s;
  };
  const b = base();
  const chainTile = b.board.findIndex((c) => c >= 0 && c < CHAIN_COUNT);
  const emptyTile = b.board.findIndex((c, t) => c === EMPTY && neighbors(t).every((n) => b.board[n] === EMPTY) && !b.players.some((p) => p.hand.includes(t)));
  const missing = range(CHAIN_COUNT).find((c) => !b.board.includes(c)) ?? 0;
  return [
    b as unknown as Json,
    setupFrom(9, 2, 30) as unknown as Json,
    setupFrom(12, 6, 3) as unknown as Json,
    change((s) => (s.players[0].hand = [])),
    change((s) => (s.board[emptyTile] = LOOSE)),
    change((s) => (s.board[emptyTile] = missing)), // a company of one building
    change((s) => (s.board[emptyTile] = s.board[chainTile])), // a company in two places
    change((s) => (s.board[chainTile] = LOOSE)), // loose against a company
    change((s) => s.board.pop()),
    change((s) => (s.board[0] = 8)),
    change((s) => (s.board[0] = -2)),
    any((s) => ((s.board as Json[])[3] = '1')),
    any((s) => ((s.board as Json[])[3] = 0.5)),
    any((s) => (s.board = null)),
    any((s) => (s.board = { a: 1 })),
    change((s) => (s.players[0].hand[0] = chainTile)),
    change((s) => (s.players[1].hand[0] = s.players[0].hand[0])),
    change((s) => (s.players[1].hand[1] = s.players[1].hand[0])),
    change((s) => s.players[0].hand.push(emptyTile)),
    change((s) => (s.players[0].hand[0] = TILES)),
    change((s) => (s.players[0].hand[0] = -1)),
    any((s) => (((s.players as Json[])[0] as Record<string, Json>).hand = '5')),
    any((s) => (((s.players as Json[])[0] as Record<string, Json>).hand = { a: 5 })),
    change((s) => (s.players[2].cash = 250)),
    change((s) => (s.players[2].cash = -100)),
    change((s) => (s.players[2].cash = 1000100)),
    change((s) => (s.players[2].cash = 1000000)),
    any((s) => (((s.players as Json[])[2] as Record<string, Json>).cash = '500')),
    any((s) => (((s.players as Json[])[2] as Record<string, Json>).cash = null)),
    change((s) => (s.players[0].shares[missing] = 26)),
    change((s) => (s.players[0].shares[missing] = -1)),
    change((s) => ((s.players[0].shares[missing] = 13), (s.players[1].shares[missing] = 13))),
    change((s) => ((s.players[0].shares[missing] = 13), (s.players[1].shares[missing] = 12))),
    change((s) => s.players[0].shares.pop()),
    change((s) => s.players[0].shares.push(0)),
    any((s) => (((s.players as Json[])[1] as Record<string, Json>).shares = 3)),
    change((s) => (s.players = s.players.slice(0, 1))),
    change((s) => (s.players = [...s.players, ...s.players, ...s.players].map((p) => ({ ...p, hand: [] })))),
    change((s) => (s.first = 3)),
    change((s) => (s.first = -1)),
    any((s) => (s.first = '0')),
    any((s) => delete s.first),
    any((s) => (s.players = 'x')),
    any((s) => ((s.players as Json[])[1] = null)),
    any((s) => ((s.players as Json[])[1] = 7)),
    any((s) => ((s.players as Json[])[1] = [1, 2])),
    any((s) => ((s.players as Json[])[1] = {})),
    null,
    5,
    'setup',
    [1, 2, 3],
    {},
  ];
})();

// ─── Refused actions ───────────────────────────────────────────────────────

/** Not a valid number anywhere: strings, floats, null, booleans, lists, objects, out of range, too big for PHP's int. */
const JUNK: Json[] = ['5', '', 'x', 5.5, -0.5, 1e-9, null, true, false, [], [5], { a: 1 }, {}, { t: 'place' }, 1e21, 1e19, 2 ** 53 - 1, 2 ** 31, -(2 ** 31) - 1, -1, -99];

/**
 * Something the player on turn (or someone else) might send that should be refused. Mostly it is; when it happens to
 * be valid it is simply played (and compared) like any other action.
 */
function garbage(s: State, r: Rng): { seat: number; action: Json } {
  const pick = <T>(list: readonly T[]): T => list[r.int(list.length)];
  const n = s.players.length;
  const who = actor(s);
  const hand = s.players[s.turn].hand;
  const sizes = chainSizes(s.board);
  const existing = range(CHAIN_COUNT).filter((c) => sizes[c] > 0);
  const missing = range(CHAIN_COUNT).filter((c) => sizes[c] === 0);
  const roll = r.int(12);

  if (roll === 0) {
    // A sensible action from the wrong seat (resign only from seats that don't exist: from a real one it's valid).
    const outside = [-1, n, 99];
    const seat = pick([...range(n).filter((x) => x !== who), ...outside]);
    const action = botAction(openViewFor(s, who), r, 1) as unknown as Json;
    return { seat, action: outside.includes(seat) && r.int(3) === 0 ? { t: 'resign' } : action };
  }
  if (roll === 1) {
    // Not an object, from the right seat or not ('bad_action' comes before 'turn'); a list passes as one (no `t`).
    return { seat: pick([who, who, -1, 99]), action: pick([null, 0, 7, -1, 2.5, '', 'place', 'resign', true, false, [], ['place'], [{ t: 'place' }]]) };
  }
  if (roll === 2) {
    // Unknown or malformed `t` (PHP must compare strictly: `true` is not 'place').
    const t = pick<Json>(['fly', 'Place', 'place ', '', 'RESIGN', 'over', 5, 0, true, false, null, ['place'], { t: 'place' }]);
    const action: { [key: string]: Json } = { tile: hand[0] ?? 0, chain: missing[0] ?? 0, sell: 0, trade: 0, chains: [] };
    if (r.int(6) > 0) action.t = t;
    return { seat: who, action };
  }
  const m = s.merge;
  const settled = s.phase === 'place' || s.phase === 'buy';
  if (roll === 3 && (!settled || !canEnd(s.board))) {
    return { seat: who, action: pick<Json>([{ t: 'end' }, { t: 'buy', chains: [], end: true }]) };
  }
  if (roll === 4) {
    // An action of another phase.
    const all: { [key: string]: Json }[] = [
      { t: 'place', tile: hand[0] ?? 0 },
      { t: 'found', chain: missing[0] ?? 0 },
      { t: 'survivor', chain: m?.chains[0] ?? 0 },
      { t: 'order', chain: m?.defunct[0] ?? 0 },
      { t: 'dispose', sell: 0, trade: 0 },
      { t: 'buy', chains: [] },
    ];
    return { seat: who, action: pick(all.filter((a) => a.t !== s.phase)) };
  }

  // The right kind of action with wrong values.
  switch (s.phase) {
    case 'place': {
      const others = s.players.flatMap((p, seat) => (seat === s.turn ? [] : p.hand));
      const onBoard = range(TILES).filter((t) => s.board[t] !== EMPTY);
      const unplayable = hand.filter((t) => !playable(classify(s.board, t)));
      const tiles: Json[] = [
        others.length ? pick(others) : 108,
        onBoard.length ? pick(onBoard) : 108,
        s.pile.length ? pick(s.pile) : -1,
        108,
        -1,
        999,
        (hand[0] ?? 0) + 0.5,
        String(hand[0] ?? 0),
        [hand[0] ?? 0],
        pick(JUNK),
        ...(unplayable.length ? [unplayable[0], unplayable[0], unplayable[0]] : []),
      ];
      return { seat: who, action: r.int(10) === 0 ? { t: 'place' } : { t: 'place', tile: pick(tiles) } };
    }
    case 'found': {
      const chains: Json[] = [...(existing.length ? [pick(existing), pick(existing)] : []), 7, -1, 99, '0', String(missing[0]), 0.5, [missing[0]], pick(JUNK)];
      return { seat: who, action: r.int(10) === 0 ? { t: 'found' } : { t: 'found', chain: pick(chains) } };
    }
    case 'survivor':
    case 'order': {
      const list = s.phase === 'survivor' ? m!.chains : m!.defunct;
      const top = chainSize(s.board, list[0]);
      const smaller = list.filter((c) => chainSize(s.board, c) !== top);
      const outside = range(CHAIN_COUNT + 1).filter((c) => !list.includes(c));
      const chains: Json[] = [pick(outside), ...smaller, ...(s.phase === 'order' ? [m!.survivor] : []), -1, String(list[0]), [list[0]], list[0] + 0.5, pick(JUNK)];
      return { seat: who, action: r.int(10) === 0 ? { t: s.phase } : { t: s.phase, chain: pick(chains) } };
    }
    case 'dispose': {
      const held = s.players[m!.decider].shares[m!.current];
      const bank = bankShares(s, m!.survivor);
      const amounts: { [key: string]: Json }[] = [
        { sell: held + 1, trade: 0 },
        { sell: 0, trade: held + (held % 2 === 0 ? 2 : 1) },
        { sell: held, trade: 2 },
        { sell: 0, trade: 1 },
        { sell: 1, trade: 3 },
        { sell: -1, trade: 0 },
        { sell: 0, trade: -2 },
        { sell: 0.5, trade: 0 },
        { sell: '1', trade: 0 },
        { sell: 0, trade: '2' },
        { sell: 0 },
        { trade: 0 },
        {},
        { sell: null, trade: 0 },
        { sell: pick(JUNK), trade: 0 },
        { sell: 0, trade: pick(JUNK) },
        { sell: 1e21, trade: 0 },
        { sell: 0, trade: 1e21 },
        ...(2 * (bank + 1) <= held ? [{ sell: 0, trade: 2 * (bank + 1) }] : []),
      ];
      return { seat: who, action: { t: 'dispose', ...pick(amounts) } };
    }
    case 'buy': {
      const cash = s.players[s.turn].cash;
      const any = existing[0] ?? 0;
      const pricey = existing.filter((c) => 3 * sharePrice(c, sizes[c]) > cash && bankShares(s, c) >= 3);
      const scarce = existing.filter((c) => bankShares(s, c) < RULES.maxBuy);
      const mine = s.players[s.turn].shares;
      const owned = existing.filter((c) => mine[c] > 0);
      const buys: { [key: string]: Json }[] = [
        { chains: [any, any, any, any] },
        { chains: [0, 1, 2, 3, 4] },
        { chains: [missing.length ? pick(missing) : 7] },
        { chains: [7] },
        { chains: [-1] },
        { chains: [String(any)] },
        { chains: [any + 0.5] },
        { chains: [null] },
        { chains: [[any]] },
        { chains: [pick(JUNK.filter((j) => typeof j !== 'number' || !Number.isInteger(j) || j < 0 || j >= CHAIN_COUNT))] },
        { chains: 'abc' },
        { chains: any },
        { chains: null },
        {},
        { chains: { a: any } },
        { chains: true },
        ...pricey.map((c) => ({ chains: [c, c, c] })),
        ...scarce.map((c) => ({ chains: new Array<number>(bankShares(s, c) + 1).fill(c) })),
        ...(canEnd(s.board) ? [] : [{ chains: [], end: true }, { chains: [any], end: true }]),
        // Selling back to the bank: more than held, shares not held, a company that doesn't exist, junk, a company
        // sold and bought in one turn, and (valid, so played) a sale that pays for shares that cost more than the cash.
        ...owned.map((c) => ({ chains: [], sell: new Array<number>(mine[c] + 1).fill(c) })),
        ...owned.map((c) => ({ chains: [c], sell: [c] })),
        ...owned.flatMap((c) => pricey.filter((x) => x !== c).map((x) => ({ chains: [x], sell: new Array<number>(mine[c]).fill(c) }))),
        ...existing.filter((c) => mine[c] === 0).map((c) => ({ chains: [], sell: [c] })),
        ...range(CHAIN_COUNT).filter((c) => mine[c] > 0 && sizes[c] === 0).map((c) => ({ chains: [], sell: [c] })),
        { chains: [], sell: [missing.length ? pick(missing) : 7] },
        { chains: [], sell: [7] },
        { chains: [], sell: [-1] },
        { chains: [], sell: [String(owned[0] ?? any)] },
        { chains: [], sell: [(owned[0] ?? any) + 0.5] },
        { chains: [], sell: [[owned[0] ?? any]] },
        { chains: [], sell: [pick(JUNK)] },
        { chains: [], sell: 'abc' },
        { chains: [], sell: owned[0] ?? any },
        { chains: [], sell: { a: owned[0] ?? any } },
        { chains: [], sell: true },
        { chains: [], sell: null },
        { chains: 'abc', sell: [owned[0] ?? any] },
      ];
      return { seat: who, action: { t: 'buy', ...pick(buys) } };
    }
    default:
      return { seat: who, action: { t: 'place', tile: hand[0] ?? 0 } };
  }
}

/**
 * The bots sell or trade every share of a company that is taken over; players may keep some (worthless until the
 * company is founded again). Keeps at least one share, or two of a trade.
 */
function keepSome(action: Extract<Action, { t: 'dispose' }>, r: Rng): Action {
  if (action.sell > 0) return { t: 'dispose', sell: r.int(action.sell), trade: action.trade };
  if (action.trade >= 2) return { t: 'dispose', sell: 0, trade: 2 * r.int(action.trade / 2) };
  return action;
}

/** Marathon games: the bots never declare the end, so the game runs until nobody can move (dead tiles, empty pile). */
function keepPlaying(s: State, action: Action, r: Rng): Action {
  if (action.t === 'end') {
    const tiles = s.players[s.turn].hand.filter((t) => playable(classify(s.board, t)));
    return { t: 'place', tile: tiles[r.int(tiles.length)] };
  }
  if (action.t === 'buy' && action.end) return action.sell ? { t: 'buy', chains: action.chains, sell: action.sell } : { t: 'buy', chains: action.chains };
  return action;
}

// ─── Crafted starts ────────────────────────────────────────────────────────

/** "5C" → tile number. */
const T = (label: string): number => ROW_LETTERS.indexOf(label.slice(-1)) * COLS + Number(label.slice(0, -1)) - 1;

/**
 * A game in phase 'place' for seat 0 from a drawn board (as in rules.test.ts: '.' empty, 'x' loose, 'a'–'g' a company),
 * these hands, and a pile that deals `next` first.
 */
function crafted(rows: string[], hands: string[][], next: string[], opts: { market?: boolean; shares?: number[][] } = {}): State {
  const s = newGame(1, hands.length, { market: opts.market ?? false });
  s.board = rows.join('').split('').map((ch) => (ch === '.' ? EMPTY : ch === 'x' ? LOOSE : ch.charCodeAt(0) - 97));
  const used = new Set<number>([...range(TILES).filter((t) => s.board[t] !== EMPTY), ...hands.flat().map(T), ...next.map(T)]);
  s.players.forEach((p, i) => {
    p.hand = hands[i].map(T);
    p.shares = opts.shares?.[i] ?? new Array<number>(CHAIN_COUNT).fill(0);
  });
  s.pile = [...range(TILES).filter((t) => !used.has(t)), ...next.map(T).reverse()];
  s.turn = 0;
  s.phase = 'place';
  s.log = [];
  return s;
}

/**
 * Paths bot games (almost) never reach. Each is played a few times; `reached` must hold for at least one. `probes` are
 * tried (by whoever acts) the first time the game is in their phase, and must be refused. `resign`: a random player
 * resigns the first time the game is in that phase after `after` (bot) actions of that phase.
 */
interface Crafted {
  name: string;
  state: () => State;
  reached: (s: State) => boolean;
  probes?: { phase: Phase; action: Json }[];
  resign?: { phase: Phase; after?: number };
  /** Every takeover decision keeps some shares (see keepSome). */
  keep?: boolean;
}

/**
 * 6E joins four companies: a, b and c (4 each) tie for survivor, then the two left tie for the order, and d (2) is
 * smaller in both lists. Everyone holds shares, so each takeover has deciders.
 */
const fourWay = (): State =>
  crafted(
    ['.....a......', '.....a......', '.....a......', '.....a......', '.bbbb.cccc..', '.....d......', '.....d......', '............', '............'],
    [
      ['6E', '1A', '12A', '12C', '1I', '3I'],
      ['12I', '10I', '8I', '1G', '3G', '12G'],
      ['9A', '9C', '3A', '3C', '11H', '9H'],
    ],
    [],
    {
      shares: [
        [3, 5, 5, 4, 0, 0, 0],
        [3, 2, 2, 2, 0, 0, 0],
        [2, 1, 3, 1, 0, 0, 0],
      ],
    },
  );

/** The log from the resignation on (empty without one). */
const sinceResign = (s: State) => {
  const i = s.log.findIndex((e) => e.k === 'resign');
  return i < 0 ? [] : s.log.slice(i);
};
/** Before the resignation someone kept shares of a company being taken over (settleMerge must leave those alone). */
const keptBefore = (s: State): boolean => {
  const i = s.log.findIndex((e) => e.k === 'resign');
  return s.log.slice(0, Math.max(i, 0)).some((e) => e.k === 'dispose' && e.keep > 0);
};
/** After the resignation the merger was completed (a 'merged' event), with `also` happening before that. */
const settled = (s: State, also: (k: string) => boolean): boolean => {
  const after = sinceResign(s);
  const merged = after.findIndex((e) => e.k === 'merged');
  return merged > 0 && after.slice(0, merged).some((e) => also(e.k));
};
const CRAFTED: Crafted[] = [
  {
    // All seven companies exist and every tile in every hand would found an eighth: once seat 0 has placed its only
    // playable tile (12E) and drawn another blocked one, nobody can move although the pile isn't empty.
    name: 'stuck with tiles left',
    state: () =>
      crafted(
        ['aa.bb.cc.dd.', '............', 'ee.ff.gg....', '............', '............', '............', 'x.x.x.x.x.x.', '............', 'x.x.x.x.x.x.'],
        [
          ['12E', '1F', '3F', '5F', '7F', '9F'],
          ['11F', '2G', '4G', '6G', '8G', '10G'],
          ['12G', '1H', '3H', '5H', '7H', '9H'],
        ],
        ['11H'],
      ),
    reached: (s) => s.pile.length > 0 && s.log.some((e) => e.k === 'over' && e.reason === 'stuck'),
  },
  {
    // The players hold all 25 shares of the one company that can be founded: the founder gets no free share.
    name: 'founding with an empty bank',
    state: () =>
      crafted(
        ['aa.bb.cc.dd.', '............', 'ee....gg....', '............', '....x.......', '............', '............', '............', '............'],
        [
          ['6E', '1I', '3I', '5I', '7I', '9I'],
          ['2G', '4G', '6G', '8G', '10G', '12G'],
        ],
        [],
        { market: true, shares: [[0, 0, 0, 0, 0, 13, 0], [0, 0, 0, 0, 0, 12, 0]] },
      ),
    reached: (s) => s.log.some((e) => e.k === 'found' && e.bonus === 0),
  },
  {
    // Choosing a smaller company (d) as survivor or next in line: the only way to be refused for that.
    name: 'four-way merger with ties',
    state: fourWay,
    reached: (s) => s.log.some((e) => e.k === 'merge' && e.chains.length === 4),
    probes: [
      { phase: 'survivor', action: { t: 'survivor', chain: 3 } },
      { phase: 'order', action: { t: 'order', chain: 3 } },
    ],
  },
  // Resigning halfway a merger completes it first (settleMerge): open choices go to the first in line, whoever still
  // had to decide sells, the companies left are taken over (bonuses, everyone sells), and only then the end.
  {
    name: 'resign while the survivor is chosen',
    state: fourWay,
    resign: { phase: 'survivor' },
    reached: (s) => settled(s, (k) => k === 'survivor'),
  },
  {
    name: 'resign while the order is chosen',
    state: fourWay,
    resign: { phase: 'order' },
    reached: (s) => settled(s, (k) => k === 'bonus') && !sinceResign(s).some((e) => e.k === 'survivor'),
  },
  {
    name: 'resign halfway a takeover of four',
    state: fourWay,
    resign: { phase: 'dispose', after: 2 },
    keep: true,
    reached: (s) => settled(s, (k) => k === 'dispose') && keptBefore(s),
  },
  {
    // Two players with the market rule: 6E joins a (5), b (3) and c (2). Seat 0 has decided on b (keeping some), seat 1
    // resigns or sees seat 0 resign before deciding: seat 1 sells b, then c is taken over (the market draws again).
    name: 'resign halfway a takeover, market rule',
    state: () =>
      crafted(
        ['.....aa.....', '.....a......', '.....a......', '.....a......', '..bbb.cc....', '............', '............', '............', '............'],
        [
          ['6E', '1I', '3I', '5I', '7I', '9I'],
          ['2G', '4G', '8G', '10G', '12G', '12I'],
        ],
        [],
        {
          market: true,
          shares: [
            [1, 3, 2, 0, 0, 0, 0],
            [0, 2, 3, 0, 0, 0, 0],
          ],
        },
      ),
    resign: { phase: 'dispose', after: 1 },
    keep: true,
    reached: (s) => settled(s, (k) => k === 'dispose') && settled(s, (k) => k === 'market') && keptBefore(s),
  },
];
const CRAFTED_RUNS = 3;

// ─── Playing ───────────────────────────────────────────────────────────────

const counts = { actions: 0, refusals: 0, views: 0 };

/** Game g: dealt from a seed with everything varied by g, or (start) from a crafted state with level-1 bots. */
function play(g: number, start?: Pick<Crafted, 'name' | 'probes' | 'resign' | 'keep'> & { state: State }): { game: Game; results: Results; end: State } {
  // Every seventh game goes on from a table: what a bot game looked like after a while.
  const setup = !start && g % 7 === 3 ? setupFrom(firstSeed + g * 31, 2 + (g % 5), 2 + ((g * 13) % 60)) : null;
  const seed = start ? start.state.seed : g % 25 === 24 ? WILD_SEEDS[Math.floor(g / 25) % WILD_SEEDS.length] : firstSeed + g;
  const players = start ? start.state.players.length : 2 + (g % 5);
  // Also asked for with 3–6 players: newGame drops it.
  const options: Options = start
    ? { ...start.state.options }
    : { market: Math.floor(g / 5) % 2 === 0, companies: g % 3 === 1 ? 'classic' : 'liquidate', hideCash: g % 4 === 2, hideShares: g % 3 === 2 };
  const r = new Rng(Math.imul(firstSeed + g, 0x9e3779b1) ^ 0x2545f491); // levels, refused actions, views
  const botRng = new Rng(seed * 7919 + g);
  const levels = range(players).map(() => (start ? 1 : (r.int(2) as BotLevel)));
  const marathon = !start && g % 3 === 1;
  // 3: resign halfway a merger; 6: while founding; 8: at a random moment.
  const resign = start ? -1 : g % 10;
  const resignAt = resign === 8 ? 10 + r.int(200) : -1;

  const s = start ? clone(start.state) : setup ? importGame(seed, options, clone(setup)) : newGame(seed, players, options);
  const game: Game = start
    ? { seed, players, options, name: start.name, state: clone(start.state), steps: [] }
    : setup
      ? { seed, players, options, setup, steps: [] }
      : { seed, players, options, steps: [] };
  const results: Results = { init: digest(s), steps: [], final: '' };
  let from = s.log.length;
  const act = (seat: number, action: Json): ActionError | null => {
    const a = clone(action);
    game.steps.push({ s: seat, a });
    const error = apply(s, seat, a as unknown as Action);
    results.steps.push(`${error ?? 'ok'}:${digest(stepRecord(s, from))}`);
    from = s.log.length;
    if (error) counts.refusals++;
    else counts.actions++;
    return error;
  };
  const look = (seat: number): void => {
    game.steps.push({ v: seat });
    results.steps.push(`v:${digest(viewRecord(s, seat, false))}`);
    counts.views++;
  };

  const probes = [...(start?.probes ?? [])];
  const quit = start?.resign;
  let quitAfter = quit?.after ?? 0;
  let n = 0;
  while (s.phase !== 'over') {
    if (++n > 10000) throw new Error(`seed ${seed}: game does not end`);
    if (r.next() < 0.12) look(r.int(players + 2) - 1);
    const probe = probes.findIndex((p) => p.phase === s.phase);
    if (probe >= 0) {
      const { action } = probes.splice(probe, 1)[0];
      if (act(actor(s), action) === null) fail(`crafted game '${start?.name}': probe ${JSON.stringify(action)} was not refused`);
      continue;
    }
    if (
      (resign === 3 && (s.phase === 'dispose' || s.phase === 'survivor' || s.phase === 'order')) ||
      (resign === 6 && s.phase === 'found' && s.turns > 8) ||
      n === resignAt ||
      (quit?.phase === s.phase && quitAfter <= 0)
    ) {
      act(r.int(players), { t: 'resign' });
      continue;
    }
    if (r.next() < 0.25) {
      const x = garbage(s, r);
      act(x.seat, x.action);
      continue;
    }
    const seat = actor(s);
    let action = botAction(openViewFor(s, seat), botRng, levels[seat]);
    if (marathon) action = keepPlaying(s, action, r);
    if (action.t === 'dispose' && (start?.keep || r.next() < 0.25)) action = keepSome(action, r);
    const error = act(seat, action as unknown as Json);
    if (error) throw new Error(`seed ${seed}: bot action ${JSON.stringify(action)} refused: ${error}`);
    if (action.t === quit?.phase) quitAfter--;
  }
  // The game is over: a last look, and everything is refused with 'over'.
  look(r.int(players + 2) - 1);
  act(r.int(players), { t: 'resign' });
  act(actor(s), { t: 'place', tile: s.players[0].hand[0] ?? 0 });
  act(99, null);
  results.final = digest(finalRecord(s));
  if (probes.length > 0) fail(`crafted game '${start?.name}': never in phase ${probes[0].phase} for probe ${JSON.stringify(probes[0].action)}`);
  return { game, results, end: s };
}

/** The full states and views of one game, as `php scripts/parity.php <file> <index>` prints them. */
function replayFull(game: Game) {
  const s = game.state ? clone(game.state) : game.setup ? importGame(game.seed, game.options, clone(game.setup)) : newGame(game.seed, game.players, game.options);
  const init = clone(s);
  const steps = game.steps.map((step) => {
    if ('v' in step) return { view: clone(viewRecord(s, step.v, true)) };
    const e = apply(s, step.s, step.a as unknown as Action);
    return { e, state: clone(s) };
  });
  return { init, steps, final: clone(finalRecord(s)) };
}

// ─── Comparing ─────────────────────────────────────────────────────────────

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const MISSING = Symbol('missing');

/** The first place where two JSON values differ (keys in sorted order), or null. */
function firstDiff(a: unknown, b: unknown, path: string): { path: string; ts: unknown; php: unknown } | null {
  if (Array.isArray(a) && Array.isArray(b)) {
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      const d = firstDiff(i < a.length ? a[i] : MISSING, i < b.length ? b[i] : MISSING, `${path}[${i}]`);
      if (d) return d;
    }
    return null;
  }
  if (isObject(a) && isObject(b)) {
    for (const k of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) {
      const d = firstDiff(k in a ? a[k] : MISSING, k in b ? b[k] : MISSING, `${path}.${k}`);
      if (d) return d;
    }
    return null;
  }
  return a === b ? null : { path, ts: a, php: b };
}

function show(v: unknown): string {
  if (v === MISSING) return '(missing)';
  const text = JSON.stringify(v);
  const kind = Array.isArray(v) ? ' (list)' : isObject(v) ? ' (object)' : '';
  return (text.length > 300 ? `${text.slice(0, 300)}…` : text) + kind;
}

const root = fileURLToPath(new URL('..', import.meta.url));
const file = join(tmpdir(), `liquidate-parity-${process.pid}.jsonl`);

function php(args: string[]) {
  const t0 = performance.now();
  const res = spawnSync(
    'php',
    ['-d', 'error_reporting=E_ALL', '-d', 'display_errors=stderr', '-d', 'log_errors=0', '-d', 'memory_limit=1G', join(root, 'scripts/parity.php'), ...args],
    { encoding: 'utf8', maxBuffer: 1 << 30 },
  );
  if (res.error) fail(`could not run php: ${res.error.message}`);
  if (res.stderr.trim() !== '') fail(`PHP wrote to stderr (exit ${res.status}):\n${res.stderr.trim().split('\n').slice(0, 20).join('\n')}`);
  if (res.status !== 0) fail(`PHP exited with ${res.status}`);
  return { lines: res.stdout.split('\n').filter((l) => l !== ''), ms: performance.now() - t0 };
}

function fail(message: string): never {
  console.error(`parity FAILED: ${message}`);
  if (existsSync(file)) console.error(`(games file kept: ${file})`);
  process.exit(1);
}

/** Replay game i in full on both sides and print where they first differ. */
function explain(i: number, game: Game, results: Results, theirs: { init: string; steps: string[]; final: string }): never {
  const label = `game #${i} (${game.name ? `crafted: ${game.name}` : `seed ${game.seed}`}${game.setup ? ', from a table' : ''}, ${game.players} players, market ${game.options.market ? 'on' : 'off'}${game.options.hideCash ? ', cash secret' : ''}${game.options.hideShares ? ', shares secret' : ''})`;
  const ours = replayFull(game);
  const full = JSON.parse(php([file, String(i)]).lines[0]) as ReturnType<typeof replayFull>;
  const at = (where: string, a: unknown, b: unknown): string | null => {
    const d = firstDiff(a, b, where);
    return d && `${label}, ${d.path}:\n  TS:  ${show(d.ts)}\n  PHP: ${show(d.php)}`;
  };
  const init = at('init', ours.init, full.init);
  if (init) fail(`${init}\n  (at the start)`);
  for (let k = 0; k < ours.steps.length; k++) {
    const step = game.steps[k];
    const what = 'v' in step ? `view for seat ${step.v}` : `seat ${step.s} plays ${JSON.stringify(step.a)}`;
    const d = at(`steps[${k}]`, ours.steps[k], full.steps[k]);
    if (d) fail(`${d}\n  (step ${k} of ${game.steps.length}: ${what})`);
  }
  const final = at('final', ours.final, full.final);
  if (final) fail(final);
  const k = results.steps.findIndex((h, j) => h !== theirs.steps[j]);
  fail(`${label}: the hashes differ (step ${k}: TS ${results.steps[k]}, PHP ${theirs.steps[k]}) but the full states don't`);
}

// ─── Main ──────────────────────────────────────────────────────────────────

{
  // The setups must cover what they are for: the first three can be played from, and every refusal occurs.
  const checked = SETUPS.map((x) => checkSetup(x));
  if (checked.slice(0, 3).some((e) => e !== null)) fail(`the first setups should be valid, got ${JSON.stringify(checked.slice(0, 3))}`);
  for (const code of SETUP_ERRORS) if (!checked.includes(code)) fail(`no setup is refused with '${code}' (see SETUPS in scripts/parity.ts)`);
}
const t0 = performance.now();
const lines = [JSON.stringify({ config: { rngSeeds: RNG_SEEDS, rngN: RNG_N, setups: SETUPS } })];
const played: { game: Game; results: Results }[] = [];
for (let g = 0; g < games; g++) {
  const x = play(g);
  lines.push(JSON.stringify(x.game));
  played.push(x);
}
CRAFTED.forEach((c, k) => {
  let reached = false;
  for (let run = 0; run < CRAFTED_RUNS; run++) {
    const x = play(games + k * CRAFTED_RUNS + run, { ...c, state: c.state() });
    lines.push(JSON.stringify(x.game));
    played.push(x);
    reached ||= c.reached(x.end);
  }
  if (!reached) fail(`the crafted game '${c.name}' no longer gets where it should (see CRAFTED in scripts/parity.ts)`);
});
const tsMs = performance.now() - t0;
writeFileSync(file, `${lines.join('\n')}\n`);

const out = php([file]);
const config = JSON.parse(out.lines[0]) as { config: unknown };
const configDiff = firstDiff(clone(configRecord()), config.config, 'config');
if (configDiff) fail(`${configDiff.path}:\n  TS:  ${show(configDiff.ts)}\n  PHP: ${show(configDiff.php)}`);
for (let i = 0; i < played.length; i++) {
  const line = out.lines[i + 1];
  if (!line) fail(`PHP printed ${out.lines.length - 1} lines for ${played.length} games`);
  const theirs = JSON.parse(line) as Results;
  const { game, results } = played[i];
  const same =
    theirs.init === results.init &&
    theirs.final === results.final &&
    theirs.steps.length === results.steps.length &&
    theirs.steps.every((h, k) => h === results.steps[k]);
  if (!same) explain(i, game, results, theirs);
}
const summary = JSON.parse(out.lines[played.length + 1] ?? '{}') as { done?: number };
if (summary.done !== played.length) fail(`PHP replayed ${summary.done} games of ${played.length}`);
rmSync(file);
console.log(
  `parity OK: ${games} games (+${played.length - games} crafted), ${counts.actions} actions, ${counts.refusals} refusals, ${counts.views} views · ` +
    `${Math.round(tsMs)} ms TS, ${Math.round(out.ms)} ms PHP`,
);
