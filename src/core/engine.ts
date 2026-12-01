import { CHAIN_COUNT, COLS, type Companies, EMPTY, LOOSE, ROWS, RULES, TILES, companiesOf, majorityBonus, minorityBonus, sharePrice } from '../config';
import { absorb, adjacentChains, chainSize, chainSizes, classify, groups, playable } from './board';
import { Rng } from './rng';

/**
 * The rules of Liquidate as a state machine: newGame() deals a game from a seed, apply() plays one action of one
 * player. Pure data in, pure data out (JSON-safe, integers only), no DOM, no clock, no randomness of its own: the
 * server (php/rules.php, a line-by-line port) and the offline game in the browser get the same result from the same
 * seed and actions. `npm run parity` plays bot games through both and compares every state.
 *
 * The server keeps the whole State (with everyone's tiles and the draw pile); players get viewFor(state, seat).
 */

export type Phase =
  | 'place' // the player on turn places a tile (or declares the end)
  | 'found' // they choose which company to found
  | 'survivor' // two or more largest companies merge: they choose which one survives
  | 'order' // two or more taken-over companies are just as big: they choose which one is handled next
  | 'dispose' // merge.decider sells, trades or keeps their shares of the company being taken over
  | 'buy' // the player on turn sells shares back to the bank and buys up to three (or declares the end)
  | 'over';

export interface PlayerState {
  cash: number;
  /** Shares by company index. */
  shares: number[];
  /** Tile numbers, in the order they were drawn (secret: viewFor leaves out other players' tiles). */
  hand: number[];
}

export interface Merge {
  /** The tile that caused it. */
  tile: number;
  /** Every company involved, largest first (then lowest index). */
  chains: number[];
  /** The company that survives; -1 while the player still has to choose. */
  survivor: number;
  /** Companies still to be taken over, largest first. */
  defunct: number[];
  /** The company being taken over now (bonuses paid, shares being sold/traded/kept); -1 between companies. */
  current: number;
  /** Counts the players from the merger maker (0) around the table, for the current company. */
  step: number;
  /** Who decides on their shares of `current` now. */
  decider: number;
}

export interface Standing {
  seat: number;
  cash: number;
  /** 1 = winner; equal cash shares a place. A player who resigned is always last. */
  place: number;
}

export type Ev =
  | { k: 'start'; seat: number; tile: number }
  | { k: 'first'; seat: number }
  /** The game continues one played at a real table (see importGame); `seat` is on turn. */
  | { k: 'import'; seat: number }
  | { k: 'place'; seat: number; tile: number }
  | { k: 'noplay'; seat: number }
  | { k: 'found'; seat: number; chain: number; size: number; bonus: number }
  | { k: 'grow'; seat: number; chain: number; size: number }
  | { k: 'merge'; seat: number; tile: number; chains: number[] }
  | { k: 'survivor'; seat: number; chain: number }
  | { k: 'market'; chain: number; n: number }
  | { k: 'bonus'; chain: number; seat: number; amount: number; rank: number }
  | { k: 'dispose'; seat: number; chain: number; sell: number; trade: number; keep: number; cash: number }
  | { k: 'merged'; seat: number; chain: number; size: number; gone: number[] }
  | { k: 'sell'; seat: number; chains: number[]; cash: number }
  | { k: 'buy'; seat: number; chains: number[]; cost: number }
  | { k: 'pass'; seat: number }
  | { k: 'swap'; seat: number; tiles: number[] }
  | { k: 'draw'; seat: number; n: number }
  | { k: 'resign'; seat: number }
  | { k: 'end'; seat: number }
  | { k: 'cashout'; seat: number; chain: number; n: number; amount: number }
  | { k: 'over'; reason: 'declared' | 'stuck' | 'resign' };

export interface Options {
  /** Two players: the market is a third shareholder when bonuses are paid (the classic two-player rule). */
  market: boolean;
  /** Whose names and colours the seven companies wear (the rules don't look at it). Absent in games from before 2026-10-06. */
  companies?: Companies;
  /**
   * Other players' cash, or their shares, stay secret until the game is over: viewFor leaves them out. What they buy,
   * sell and win stays in the log, as at the table. Absent in games from before 2026-10-06: open.
   */
  hideCash?: boolean;
  hideShares?: boolean;
}

export interface State {
  seed: number;
  options: Options;
  players: PlayerState[];
  /** TILES cells: EMPTY, LOOSE or a company index. */
  board: number[];
  /** The draw pile; tiles are drawn from the end. Secret. */
  pile: number[];
  /** Whose turn it is. */
  turn: number;
  /** Turns played so far. */
  turns: number;
  phase: Phase;
  /** The tile that founds a company (phase 'found'); -1 otherwise. */
  pending: number;
  merge: Merge | null;
  /** Actions applied so far; the server uses it to refuse an action meant for an older state. */
  moves: number;
  /** State of the market's random number generator (two-player games). Secret. */
  rng: number;
  /** What happened, in order: the client shows it and animates from it. */
  log: Ev[];
  /** The seat that resigned (and ended the game), in a list so a later version can allow more. */
  resigned: number[];
  result: Standing[] | null;
}

export type Action =
  | { t: 'place'; tile: number }
  | { t: 'found'; chain: number }
  | { t: 'survivor'; chain: number }
  | { t: 'order'; chain: number }
  | { t: 'dispose'; sell: number; trade: number }
  /** `sell`: shares sold back to the bank first, one company index per share (none of the companies bought). */
  | { t: 'buy'; chains: number[]; sell?: number[]; end?: boolean }
  | { t: 'end' }
  | { t: 'resign' };

/** Why apply() refused an action (also the error codes of the server, see lang error.*). */
export const ACTION_ERRORS = ['over', 'turn', 'phase', 'bad_action', 'tile', 'unplayable', 'chain', 'shares', 'cash', 'amount', 'cannot_end'] as const;
export type ActionError = (typeof ACTION_ERRORS)[number];

const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v);

/** Deal a new game for `players` players from `seed` (the server's secret). */
export function newGame(seed: number, players: number, options: Options): State {
  const rng = new Rng(seed);
  const pile = Array.from({ length: TILES }, (_, i) => i);
  for (let i = pile.length - 1; i > 0; i--) {
    const j = rng.int(i + 1);
    const t = pile[i];
    pile[i] = pile[j];
    pile[j] = t;
  }
  const s: State = {
    seed,
    options: { market: options.market && players === 2, companies: companiesOf(options), hideCash: !!options.hideCash, hideShares: !!options.hideShares },
    players: [],
    board: new Array<number>(TILES).fill(EMPTY),
    pile,
    turn: 0,
    turns: 0,
    phase: 'place',
    pending: -1,
    merge: null,
    moves: 0,
    rng: (seed ^ 0x5bd1e995) >>> 0,
    log: [],
    resigned: [],
    result: null,
  };
  // Everyone draws a tile and puts it on the board; the one closest to 1A starts (1B is closer than 2A).
  let first = 0;
  let best = TILES;
  for (let seat = 0; seat < players; seat++) {
    const tile = s.pile.pop()!;
    s.board[tile] = LOOSE;
    s.log.push({ k: 'start', seat, tile });
    const order = (tile % COLS) * ROWS + Math.floor(tile / COLS);
    if (order < best) {
      best = order;
      first = seat;
    }
    s.players.push({ cash: RULES.startCash, shares: new Array<number>(CHAIN_COUNT).fill(0), hand: [] });
  }
  for (const p of s.players) for (let i = 0; i < RULES.handSize; i++) p.hand.push(s.pile.pop()!);
  s.turn = first;
  s.log.push({ k: 'first', seat: first });
  startTurn(s);
  return s;
}

// ─── Continuing a game from a real table ───────────────────────────────────

/** What a player has in front of them at the table: their tiles, their money and their shares by company index. */
export interface PlayerSetup {
  hand: number[];
  cash: number;
  shares: number[];
}

/** A game as it lies on a real table: the board (cells as in State.board), every player, and who is on turn. */
export interface Setup {
  board: number[];
  players: PlayerSetup[];
  first: number;
}

/** Why a setup can't be played from (also error codes of the server, see lang error.*). */
export const SETUP_ERRORS = ['setup_board', 'setup_hand', 'setup_cash', 'setup_shares', 'setup_players'] as const;
export type SetupError = (typeof SETUP_ERRORS)[number];

/** More cash than any game hands out; just a bound on what the server accepts. */
export const SETUP_MAX_CASH = 1000000;

/**
 * Whether `board` could lie on a table: every cell EMPTY, LOOSE or a company, every group of touching buildings either
 * all loose (two starting tiles may touch without being a company) or one company of two or more, and no company in
 * two places.
 */
export function boardValid(board: unknown): board is number[] {
  if (!Array.isArray(board) || board.length !== TILES) return false;
  for (const cell of board) if (!isInt(cell) || cell < EMPTY || cell > LOOSE) return false;
  const seen = new Array<boolean>(CHAIN_COUNT).fill(false);
  for (const group of groups(board as number[])) {
    const kind = (board as number[])[group[0]];
    for (const t of group) if ((board as number[])[t] !== kind) return false;
    if (kind === LOOSE) continue;
    if (group.length < 2 || seen[kind]) return false;
    seen[kind] = true;
  }
  return true;
}

/**
 * Whether a player's setup fits `board` (a valid one): at most a hand of tiles, each once and on an empty cell; cash in
 * whole hundreds; 0–25 shares of each company.
 */
export function checkPlayer(board: readonly number[], p: unknown): SetupError | null {
  if (!p || typeof p !== 'object') return 'setup_players';
  const { hand, cash, shares } = p as Partial<Record<keyof PlayerSetup, unknown>>;
  if (!Array.isArray(hand) || hand.length > RULES.handSize) return 'setup_hand';
  for (let i = 0; i < hand.length; i++) {
    const t: unknown = hand[i];
    if (!isInt(t) || t < 0 || t >= TILES || board[t] !== EMPTY || hand.indexOf(t) !== i) return 'setup_hand';
  }
  if (!isInt(cash) || cash < 0 || cash > SETUP_MAX_CASH || cash % 100 !== 0) return 'setup_cash';
  if (!Array.isArray(shares) || shares.length !== CHAIN_COUNT) return 'setup_shares';
  for (const n of shares) if (!isInt(n) || n < 0 || n > RULES.shares) return 'setup_shares';
  return null;
}

/** Whether a game can be played from `setup`: a valid board, 2–6 valid players, no tile twice, no more shares than exist. */
export function checkSetup(setup: unknown): SetupError | null {
  if (!setup || typeof setup !== 'object') return 'setup_board';
  const { board, players, first } = setup as Partial<Record<keyof Setup, unknown>>;
  if (!boardValid(board)) return 'setup_board';
  if (!Array.isArray(players) || players.length < RULES.minPlayers || players.length > RULES.maxPlayers) return 'setup_players';
  if (!isInt(first) || first < 0 || first >= players.length) return 'setup_players';
  const held = new Set<number>();
  const total = new Array<number>(CHAIN_COUNT).fill(0);
  for (const p of players as unknown[]) {
    const error = checkPlayer(board, p);
    if (error) return error;
    const { hand, shares } = p as PlayerSetup;
    for (const t of hand) {
      if (held.has(t)) return 'setup_hand';
      held.add(t);
    }
    for (let c = 0; c < CHAIN_COUNT; c++) {
      total[c] += shares[c];
      if (total[c] > RULES.shares) return 'setup_shares';
    }
  }
  return null;
}

/**
 * A game that goes on where a real table stopped: `setup` (checked with checkSetup) says what lies on the board and
 * what every player holds; the draw pile is every other tile, shuffled from `seed`. It is `setup.first`'s turn to place
 * a tile.
 */
export function importGame(seed: number, options: Options, setup: Setup): State {
  const rng = new Rng(seed);
  const players = setup.players.length;
  const used = new Array<boolean>(TILES).fill(false);
  for (let t = 0; t < TILES; t++) if (setup.board[t] !== EMPTY) used[t] = true;
  for (const p of setup.players) for (const t of p.hand) used[t] = true;
  const pile: number[] = [];
  for (let t = 0; t < TILES; t++) if (!used[t]) pile.push(t);
  for (let i = pile.length - 1; i > 0; i--) {
    const j = rng.int(i + 1);
    const t = pile[i];
    pile[i] = pile[j];
    pile[j] = t;
  }
  const s: State = {
    seed,
    options: { market: options.market && players === 2, companies: companiesOf(options), hideCash: !!options.hideCash, hideShares: !!options.hideShares },
    players: setup.players.map((p) => ({ cash: p.cash, shares: p.shares.slice(), hand: p.hand.slice() })),
    board: setup.board.slice(),
    pile,
    turn: setup.first,
    turns: 0,
    phase: 'place',
    pending: -1,
    merge: null,
    moves: 0,
    rng: (seed ^ 0x5bd1e995) >>> 0,
    log: [{ k: 'import', seat: setup.first }],
    resigned: [],
    result: null,
  };
  startTurn(s);
  return s;
}

/** Who has to act now (-1 when the game is over). */
export function actor(s: State): number {
  if (s.phase === 'over') return -1;
  return s.phase === 'dispose' ? s.merge!.decider : s.turn;
}

/** Shares of `chain` still in the bank. */
export function bankShares(s: State, chain: number): number {
  let n = RULES.shares;
  for (const p of s.players) n -= p.shares[chain];
  return n;
}

/** Whether the player on turn may end the game now: a company of 41+, or every company safe. */
export function canEnd(board: readonly number[]): boolean {
  const sizes = chainSizes(board).filter((n) => n > 0);
  return sizes.length > 0 && (sizes.some((n) => n >= RULES.endSize) || sizes.every((n) => n >= RULES.safeSize));
}

/** Whether the player on turn holds a share they could sell (one of a company that exists, so it has a price). */
function canSell(s: State): boolean {
  const p = s.players[s.turn];
  for (let c = 0; c < CHAIN_COUNT; c++) if (p.shares[c] > 0 && chainSize(s.board, c) > 0) return true;
  return false;
}

/** Whether the player on turn could buy at least one share. */
function canBuy(s: State): boolean {
  const cash = s.players[s.turn].cash;
  for (let c = 0; c < CHAIN_COUNT; c++) {
    const price = sharePrice(c, chainSize(s.board, c));
    if (price > 0 && price <= cash && bankShares(s, c) > 0) return true;
  }
  return false;
}

/**
 * Play `action` for `seat`. Returns null when done (the state has changed), or why it was refused (the state is
 * untouched: every check comes before the first change).
 */
export function apply(s: State, seat: number, action: Action): ActionError | null {
  if (s.phase === 'over') return 'over';
  if (!action || typeof action !== 'object') return 'bad_action';
  if (!isInt(seat) || seat < 0 || seat >= s.players.length) return 'turn';
  if (action.t === 'resign') {
    // Anyone may resign, at any moment: the game ends for everyone (they come last, see finish).
    s.moves++;
    s.resigned.push(seat);
    s.log.push({ k: 'resign', seat });
    finish(s, 'resign');
    return null;
  }
  if (seat !== actor(s)) return 'turn';
  let error: ActionError | null;
  switch (action.t) {
    case 'place':
      error = place(s, action.tile);
      break;
    case 'found':
      error = found(s, action.chain);
      break;
    case 'survivor':
      error = chooseSurvivor(s, action.chain);
      break;
    case 'order':
      error = chooseOrder(s, action.chain);
      break;
    case 'dispose':
      error = dispose(s, action.sell, action.trade);
      break;
    case 'buy':
      error = buy(s, action.chains, action.sell ?? [], action.end === true);
      break;
    case 'end':
      error = declareEnd(s);
      break;
    default:
      return 'bad_action';
  }
  if (error === null) s.moves++;
  return error;
}

function place(s: State, tile: unknown): ActionError | null {
  if (s.phase !== 'place') return 'phase';
  const p = s.players[s.turn];
  if (!isInt(tile) || !p.hand.includes(tile)) return 'tile';
  const kind = classify(s.board, tile);
  if (!playable(kind)) return 'unplayable';
  p.hand.splice(p.hand.indexOf(tile), 1);
  s.board[tile] = LOOSE;
  s.log.push({ k: 'place', seat: s.turn, tile });
  if (kind === 'found') {
    s.pending = tile;
    s.phase = 'found';
  } else if (kind === 'grow') {
    const chain = adjacentChains(s.board, tile)[0];
    absorb(s.board, tile, chain);
    s.log.push({ k: 'grow', seat: s.turn, chain, size: chainSize(s.board, chain) });
    enterBuy(s);
  } else if (kind === 'merge') {
    startMerge(s, tile);
  } else {
    enterBuy(s);
  }
  return null;
}

function found(s: State, chain: unknown): ActionError | null {
  if (s.phase !== 'found') return 'phase';
  if (!isInt(chain) || chain < 0 || chain >= CHAIN_COUNT || chainSize(s.board, chain) > 0) return 'chain';
  absorb(s.board, s.pending, chain);
  const bonus = bankShares(s, chain) > 0 ? 1 : 0; // the founder gets a share for free, if the bank has one
  s.players[s.turn].shares[chain] += bonus;
  s.log.push({ k: 'found', seat: s.turn, chain, size: chainSize(s.board, chain), bonus });
  s.pending = -1;
  enterBuy(s);
  return null;
}

function startMerge(s: State, tile: number): void {
  const sizes = chainSizes(s.board);
  const chains = adjacentChains(s.board, tile).sort((a, b) => sizes[b] - sizes[a] || a - b);
  s.merge = { tile, chains, survivor: -1, defunct: [], current: -1, step: 0, decider: s.turn };
  s.log.push({ k: 'merge', seat: s.turn, tile, chains: chains.slice() });
  const largest = chains.filter((c) => sizes[c] === sizes[chains[0]]);
  if (largest.length > 1) s.phase = 'survivor';
  else setSurvivor(s, chains[0]);
}

function chooseSurvivor(s: State, chain: unknown): ActionError | null {
  if (s.phase !== 'survivor') return 'phase';
  const m = s.merge!;
  const top = chainSize(s.board, m.chains[0]);
  if (!isInt(chain) || !m.chains.includes(chain) || chainSize(s.board, chain) !== top) return 'chain';
  setSurvivor(s, chain);
  return null;
}

function setSurvivor(s: State, chain: number): void {
  const m = s.merge!;
  m.survivor = chain;
  m.defunct = m.chains.filter((c) => c !== chain); // still largest first
  s.log.push({ k: 'survivor', seat: s.turn, chain });
  nextDefunct(s);
}

/** Take over the next company, or ask the player which one when the largest left are just as big. */
function nextDefunct(s: State): void {
  const m = s.merge!;
  m.current = -1;
  if (m.defunct.length === 0) {
    finishMerge(s);
    return;
  }
  const top = chainSize(s.board, m.defunct[0]);
  if (m.defunct.filter((c) => chainSize(s.board, c) === top).length > 1) {
    s.phase = 'order';
    return;
  }
  startDefunct(s, m.defunct[0]);
}

function chooseOrder(s: State, chain: unknown): ActionError | null {
  if (s.phase !== 'order') return 'phase';
  const m = s.merge!;
  const top = chainSize(s.board, m.defunct[0]);
  if (!isInt(chain) || !m.defunct.includes(chain) || chainSize(s.board, chain) !== top) return 'chain';
  startDefunct(s, chain);
  return null;
}

function startDefunct(s: State, chain: number): void {
  const m = s.merge!;
  m.defunct.splice(m.defunct.indexOf(chain), 1);
  m.current = chain;
  payBonuses(s, chain);
  m.step = 0;
  nextDecider(s);
}

/** The next player (from the merger maker around the table) with shares of the company being taken over. */
function nextDecider(s: State): void {
  const m = s.merge!;
  const n = s.players.length;
  while (m.step < n) {
    const seat = (s.turn + m.step) % n;
    if (s.players[seat].shares[m.current] > 0) {
      m.decider = seat;
      s.phase = 'dispose';
      return;
    }
    m.step++;
  }
  m.decider = s.turn;
  nextDefunct(s);
}

function dispose(s: State, sell: unknown, trade: unknown): ActionError | null {
  if (s.phase !== 'dispose') return 'phase';
  const m = s.merge!;
  const p = s.players[m.decider];
  const held = p.shares[m.current];
  if (!isInt(sell) || !isInt(trade) || sell < 0 || trade < 0 || trade % 2 !== 0 || sell + trade > held) return 'amount';
  if (trade / 2 > bankShares(s, m.survivor)) return 'shares';
  const cash = sell * sharePrice(m.current, chainSize(s.board, m.current));
  p.cash += cash;
  p.shares[m.current] -= sell + trade;
  p.shares[m.survivor] += trade / 2;
  s.log.push({ k: 'dispose', seat: m.decider, chain: m.current, sell, trade, keep: held - sell - trade, cash });
  m.step++;
  nextDecider(s);
  return null;
}

function finishMerge(s: State): void {
  joinMerged(s);
  enterBuy(s);
}

/** The merged companies' buildings (and the tile that merged them) become the survivor's. */
function joinMerged(s: State): void {
  const m = s.merge!;
  const gone = m.chains.filter((c) => c !== m.survivor);
  for (let t = 0; t < TILES; t++) if (gone.includes(s.board[t])) s.board[t] = m.survivor;
  absorb(s.board, m.tile, m.survivor);
  s.log.push({ k: 'merged', seat: s.turn, chain: m.survivor, size: chainSize(s.board, m.survivor), gone });
  s.merge = null;
}

/**
 * Someone resigned in the middle of a merger: complete it before the end, so no company pays its bonuses twice. Choices
 * still open go to the first in line (largest first, then lowest index), and everyone who still had to decide sells.
 */
function settleMerge(s: State): void {
  const m = s.merge!;
  if (m.survivor < 0) {
    m.survivor = m.chains[0];
    m.defunct = m.chains.filter((c) => c !== m.survivor);
    s.log.push({ k: 'survivor', seat: s.turn, chain: m.survivor });
  }
  const n = s.players.length;
  const sellAll = (chain: number, from: number) => {
    for (let step = from; step < n; step++) {
      const seat = (s.turn + step) % n;
      const p = s.players[seat];
      const held = p.shares[chain];
      if (held === 0) continue;
      const cash = held * sharePrice(chain, chainSize(s.board, chain));
      p.cash += cash;
      p.shares[chain] = 0;
      s.log.push({ k: 'dispose', seat, chain, sell: held, trade: 0, keep: 0, cash });
    }
  };
  if (m.current >= 0) sellAll(m.current, m.step);
  while (m.defunct.length > 0) {
    const chain = m.defunct.shift()!;
    m.current = chain;
    payBonuses(s, chain);
    sellAll(chain, 0);
  }
  joinMerged(s);
}

/**
 * Pay the majority and minority bonus of `chain` (taken over, or at the end of the game). Equal largest holders share
 * both bonuses, equal second-largest share the minority bonus, rounded up to €100; a sole holder gets both. With the
 * two-player market rule the market holds 1–12 shares too, and keeps what it wins.
 */
function payBonuses(s: State, chain: number): void {
  const size = chainSize(s.board, chain);
  const holders: { seat: number; n: number }[] = [];
  for (let seat = 0; seat < s.players.length; seat++) {
    const n = s.players[seat].shares[chain];
    if (n > 0 && !s.resigned.includes(seat)) holders.push({ seat, n });
  }
  if (holders.length === 0) return;
  if (s.options.market) {
    const rng = new Rng(s.rng);
    const n = 1 + rng.int(RULES.marketMax);
    s.rng = rng.a;
    holders.push({ seat: -1, n });
    s.log.push({ k: 'market', chain, n });
  }
  holders.sort((a, b) => b.n - a.n || a.seat - b.seat);
  const major = majorityBonus(chain, size);
  const minor = minorityBonus(chain, size);
  const pay = (seat: number, amount: number, rank: number) => {
    if (seat >= 0) s.players[seat].cash += amount;
    s.log.push({ k: 'bonus', chain, seat, amount, rank });
  };
  const top = holders.filter((h) => h.n === holders[0].n);
  if (top.length > 1) {
    const each = ceil100(major + minor, top.length);
    for (const h of top) pay(h.seat, each, 1);
    return;
  }
  const rest = holders.slice(1);
  if (rest.length === 0) {
    pay(top[0].seat, major + minor, 1);
    return;
  }
  pay(top[0].seat, major, 1);
  const second = rest.filter((h) => h.n === rest[0].n);
  const each = ceil100(minor, second.length);
  for (const h of second) pay(h.seat, each, 2);
}

/** amount / parts, rounded up to whole hundreds. */
const ceil100 = (amount: number, parts: number): number => Math.floor((amount + 100 * parts - 1) / (100 * parts)) * 100;

/** After the tile (and what it caused): sell and buy shares, unless there is nothing to do and the game can't end. */
function enterBuy(s: State): void {
  s.phase = 'buy';
  if (!canBuy(s) && !canSell(s) && !canEnd(s.board)) {
    s.log.push({ k: 'pass', seat: s.turn });
    endTurn(s);
  }
}

/**
 * The player on turn sells shares back to the bank at today's price (any number, of companies that exist), then buys up
 * to three with what they have. A company sold this turn can't be bought in the same turn.
 */
function buy(s: State, chains: unknown, sell: unknown, end: boolean): ActionError | null {
  if (s.phase !== 'buy') return 'phase';
  if (!Array.isArray(chains) || chains.length > RULES.maxBuy) return 'amount';
  if (!Array.isArray(sell)) return 'amount';
  if (end && !canEnd(s.board)) return 'cannot_end';
  const p = s.players[s.turn];
  const sizes = chainSizes(s.board);
  const sold = new Array<number>(CHAIN_COUNT).fill(0);
  let income = 0;
  for (const c of sell) {
    if (!isInt(c) || c < 0 || c >= CHAIN_COUNT || sizes[c] === 0) return 'chain';
    sold[c]++;
    if (sold[c] > p.shares[c]) return 'shares';
    income += sharePrice(c, sizes[c]);
  }
  const bought = new Array<number>(CHAIN_COUNT).fill(0);
  let cost = 0;
  for (const c of chains) {
    if (!isInt(c) || c < 0 || c >= CHAIN_COUNT || sizes[c] === 0 || sold[c] > 0) return 'chain';
    bought[c]++;
    if (bought[c] > bankShares(s, c)) return 'shares';
    cost += sharePrice(c, sizes[c]);
  }
  if (cost > p.cash + income) return 'cash';
  if (sell.length > 0) {
    p.cash += income;
    for (const c of sell as number[]) p.shares[c]--;
    s.log.push({ k: 'sell', seat: s.turn, chains: (sell as number[]).slice(), cash: income });
  }
  if (chains.length > 0) {
    p.cash -= cost;
    for (const c of chains as number[]) p.shares[c]++;
    s.log.push({ k: 'buy', seat: s.turn, chains: (chains as number[]).slice(), cost });
  }
  if (end) {
    s.log.push({ k: 'end', seat: s.turn });
    finish(s, 'declared');
  } else {
    endTurn(s);
  }
  return null;
}

function declareEnd(s: State): ActionError | null {
  if (s.phase !== 'place' && s.phase !== 'buy') return 'phase';
  if (!canEnd(s.board)) return 'cannot_end';
  s.log.push({ k: 'end', seat: s.turn });
  finish(s, 'declared');
  return null;
}

/** Swap dead tiles, draw back up to a full hand, and hand the turn to the next player. */
function endTurn(s: State): void {
  const p = s.players[s.turn];
  const dead = p.hand.filter((t) => classify(s.board, t) === 'dead');
  if (dead.length > 0 && s.pile.length > 0) {
    p.hand = p.hand.filter((t) => !dead.includes(t));
    s.log.push({ k: 'swap', seat: s.turn, tiles: dead });
  }
  let n = 0;
  while (p.hand.length < RULES.handSize && s.pile.length > 0) {
    p.hand.push(s.pile.pop()!);
    n++;
  }
  if (n > 0) s.log.push({ k: 'draw', seat: s.turn, n });
  s.turns++;
  s.turn = (s.turn + 1) % s.players.length;
  startTurn(s);
}

/**
 * Start the turn of s.turn. Nobody can ever place a tile again (no playable tile anywhere, and nothing left to swap or
 * draw): the game ends. A player without a playable tile goes straight to buying.
 */
function startTurn(s: State): void {
  s.phase = 'place';
  const anyPlayable = s.players.some((p) => p.hand.some((t) => playable(classify(s.board, t))));
  const anySwap =
    s.pile.length > 0 && s.players.some((p) => p.hand.length < RULES.handSize || p.hand.some((t) => classify(s.board, t) === 'dead'));
  if (!anyPlayable && !anySwap) {
    finish(s, 'stuck');
    return;
  }
  if (!s.players[s.turn].hand.some((t) => playable(classify(s.board, t)))) {
    s.log.push({ k: 'noplay', seat: s.turn });
    enterBuy(s);
  }
}

/** The end: bonuses for every company, all shares sold at their price, and the standings. */
function finish(s: State, reason: 'declared' | 'stuck' | 'resign'): void {
  if (s.merge) settleMerge(s);
  s.pending = -1;
  const sizes = chainSizes(s.board);
  for (let c = 0; c < CHAIN_COUNT; c++) if (sizes[c] > 0) payBonuses(s, c);
  for (let seat = 0; seat < s.players.length; seat++) {
    const p = s.players[seat];
    for (let c = 0; c < CHAIN_COUNT; c++) {
      if (sizes[c] > 0 && p.shares[c] > 0) {
        const amount = p.shares[c] * sharePrice(c, sizes[c]);
        s.log.push({ k: 'cashout', seat, chain: c, n: p.shares[c], amount });
        p.cash += amount;
      }
      p.shares[c] = 0;
    }
  }
  const order = s.players.map((p, seat) => ({ seat, cash: p.cash, out: s.resigned.includes(seat) ? 1 : 0 }));
  order.sort((a, b) => a.out - b.out || b.cash - a.cash || a.seat - b.seat);
  s.result = order.map((o, i) => {
    let place = i + 1;
    for (let j = i - 1; j >= 0 && order[j].out === o.out && order[j].cash === o.cash; j--) place = j + 1;
    return { seat: o.seat, cash: o.cash, place };
  });
  s.phase = 'over';
  s.log.push({ k: 'over', reason });
}

/**
 * What player `seat` may see (-1: a spectator): everything but the draw pile, the seed and other players' tiles, and,
 * while the game keeps them secret (Options.hideCash, hideShares), other players' cash or shares: those are null.
 */
export interface View {
  you: number;
  hand: number[];
  options: Options;
  players: { cash: number | null; shares: number[] | null; tiles: number }[];
  board: number[];
  /** Shares of each company still in the bank (public, also when the players' shares are secret). */
  bank: number[];
  pile: number;
  turn: number;
  turns: number;
  phase: Phase;
  pending: number;
  merge: Merge | null;
  moves: number;
  log: Ev[];
  resigned: number[];
  result: Standing[] | null;
}

export function viewFor(s: State, seat: number): View {
  // At the end everything is shown (the final standings count it all anyway).
  const hideCash = !!s.options.hideCash && s.phase !== 'over';
  const hideShares = !!s.options.hideShares && s.phase !== 'over';
  return {
    you: seat,
    hand: seat >= 0 && seat < s.players.length ? s.players[seat].hand.slice() : [],
    options: { ...s.options },
    players: s.players.map((p, i) => ({
      cash: hideCash && i !== seat ? null : p.cash,
      shares: hideShares && i !== seat ? null : p.shares.slice(),
      tiles: p.hand.length,
    })),
    board: s.board.slice(),
    bank: Array.from({ length: CHAIN_COUNT }, (_, c) => bankShares(s, c)),
    pile: s.pile.length,
    turn: s.turn,
    turns: s.turns,
    phase: s.phase,
    pending: s.pending,
    merge: s.merge ? { ...s.merge, chains: s.merge.chains.slice(), defunct: s.merge.defunct.slice() } : null,
    moves: s.moves,
    log: s.log.slice(),
    resigned: s.resigned.slice(),
    result: s.result ? s.result.map((r) => ({ ...r })) : null,
  };
}

/** Who has to act in a view (-1 when over). */
export const viewActor = (v: View): number => (v.phase === 'over' ? -1 : v.phase === 'dispose' ? v.merge!.decider : v.turn);

/**
 * A view with nothing secret but the tiles: what the computer players play with. They remember every trade anyway (it's
 * all in the log), so open books are what a computer would know.
 */
export interface OpenView extends View {
  players: { cash: number; shares: number[]; tiles: number }[];
}
export const openViewFor = (s: State, seat: number): OpenView =>
  viewFor({ ...s, options: { ...s.options, hideCash: false, hideShares: false } }, seat) as OpenView;

/** Your own cash and shares, which your view always shows (a spectator has none). */
export function mine(v: View): { cash: number; shares: number[] } {
  const p = v.players[v.you];
  return { cash: p?.cash ?? 0, shares: p?.shares ?? new Array<number>(CHAIN_COUNT).fill(0) };
}

/** Shares of `chain` still in the bank, from a view. */
export const viewBank = (v: View, chain: number): number => v.bank[chain];

type Holdings = { board: readonly number[]; players: readonly { cash: number; shares: readonly number[] }[] };
type Seen = { board: readonly number[]; players: readonly { cash: number | null; shares: readonly number[] | null }[] };

/**
 * A player's cash plus their shares at today's price: a rough "who is ahead" (bonuses not counted). null when the view
 * doesn't show their cash or shares.
 */
export function netWorth(v: Holdings, seat: number): number;
export function netWorth(v: Seen, seat: number): number | null;
export function netWorth(v: Seen, seat: number): number | null {
  const sizes = chainSizes(v.board);
  const p = v.players[seat];
  if (p.cash === null || p.shares === null) return null;
  let total = p.cash;
  for (let c = 0; c < CHAIN_COUNT; c++) total += p.shares[c] * sharePrice(c, sizes[c]);
  return total;
}
