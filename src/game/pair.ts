import { companiesOf } from '../config';
import { type Action, type Options, type State, apply, newGame, viewFor } from '../core/engine';
import { randomSeed } from '../core/rng';
import type { Peer, PeerEvent, PeerInfo, Store } from '../net/peer';
import type { ErrorCode, GameDetail } from '../net/protocol';
import type { GameHost } from './host';

/**
 * A game between two phones without a server ("airplane mode"): no wifi network, no internet, only the link between
 * the phones (src/net/peer.ts).
 *
 * There is no referee here. Both phones hold the same PairGame: the seed it was dealt from and every move so far. The
 * rules are deterministic (src/core/engine.ts), so both replay the same moves to the same state, and each shows its
 * own player's view of it. A phone that makes a move adds it to its list and sends the other the whole game; the other
 * takes over what it didn't have yet. The same happens whenever the phones find each other again, so a phone that was
 * asleep or out of reach catches up by itself.
 *
 * What that costs: both phones know the seed, so the draw pile and the other player's tiles are in each phone's memory.
 * The game never shows them, but nothing stops someone who goes looking. Fine for two people side by side.
 */

/** One move: who did what. */
export interface Move {
  seat: number;
  action: Action;
}

/** The game as both phones keep it and send it to each other; nothing in it differs between the two. */
export interface PairSave {
  /** Random, the same on both phones. */
  id: string;
  /** The PAIR_VERSION of the app that dealt it: phones only play together on the same one (the same rules). */
  v: string;
  seed: number;
  options: Options;
  /** By seat; seat 0 dealt the game. */
  names: string[];
  /** The players' link ids (PeerInfo.id), by seat. */
  ids: string[];
  moves: Move[];
  /** Unix seconds. */
  created: number;
  updated: number;
}

/** What the phones say to each other. */
export type PairMessage =
  /** Seat 0 asks seat 1 to play this (still empty) game. */
  | { t: 'invite'; game: PairSave }
  /** Yes: the inviter answers with `game`, and from then on the game exists on both phones. */
  | { t: 'accept'; id: string }
  /** No, or not any more (the inviter took the invitation back). `why: 'version'`: the phones run different versions. */
  | { t: 'decline'; id: string; why?: 'version' }
  /** The sender took game `id` to the server to go on online (src/ui/pair.ts, goOnline): the other phone can follow. */
  | { t: 'online'; id: string }
  /** The whole game as the sender has it. */
  | { t: 'game'; game: PairSave };

export const PAIR_ID = -2;
/**
 * The version of the rules and of what the phones say to each other. Two phones only start a game on the same one, so
 * raise it whenever a game dealt by the app before would no longer play out the same: a change to the rules
 * (src/core, src/config.ts) or to PairSave / PairMessage. Not with every build: two phones built a week apart from
 * the same rules play together. scripts/test/pair.test.ts keeps a game per version and fails when it forgets.
 */
export const PAIR_VERSION = '1';
const SAVE_KEY = 'lq.pair';
/** More moves than any game has; a bound on what a phone accepts from another. */
const MAX_MOVES = 4000;

const now = (): number => Math.floor(Date.now() / 1000);
const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v);

/** A new game between `me` (seat 0) and `other`, not yet played or sent. */
export function dealPair(me: PeerInfo, other: PeerInfo, options: Options, version: string = PAIR_VERSION): PairSave {
  const at = now();
  return {
    id: `${randomSeed().toString(36)}${randomSeed().toString(36)}`,
    v: version,
    seed: randomSeed(),
    options: { market: options.market, companies: companiesOf(options), hideCash: !!options.hideCash, hideShares: !!options.hideShares },
    names: [me.name, other.name],
    ids: [me.id, other.id],
    moves: [],
    created: at,
    updated: at,
  };
}

/** A game from storage or from another phone, checked field by field; null if it isn't one. */
export function readPair(x: unknown): PairSave | null {
  if (!x || typeof x !== 'object') return null;
  const g = x as Partial<Record<keyof PairSave, unknown>>;
  if (typeof g.id !== 'string' || !g.id || g.id.length > 40 || typeof g.v !== 'string' || g.v.length > 40) return null;
  if (!isInt(g.seed) || g.seed <= 0 || !isInt(g.created) || !isInt(g.updated)) return null;
  if (!g.options || typeof g.options !== 'object') return null;
  const o = g.options as Partial<Options>;
  const two = (list: unknown): list is string[] => Array.isArray(list) && list.length === 2 && list.every((s) => typeof s === 'string' && s.length > 0 && s.length <= 64);
  if (!two(g.names) || !two(g.ids) || g.ids[0] === g.ids[1]) return null;
  if (!Array.isArray(g.moves) || g.moves.length > MAX_MOVES) return null;
  const moves: Move[] = [];
  for (const m of g.moves as unknown[]) {
    if (!m || typeof m !== 'object') return null;
    const { seat, action } = m as Partial<Move>;
    if (!isInt(seat) || !action || typeof action !== 'object') return null;
    moves.push({ seat, action });
  }
  return {
    id: g.id,
    v: g.v,
    seed: g.seed,
    options: { market: !!o.market, companies: companiesOf(o), hideCash: !!o.hideCash, hideShares: !!o.hideShares },
    names: g.names.slice(),
    ids: g.ids.slice(),
    moves,
    created: g.created,
    updated: g.updated,
  };
}

/** The state after every move of `game`, or null if the rules refuse one of them. */
export function replay(game: PairSave): State | null {
  const s = newGame(game.seed, game.names.length, game.options);
  for (const m of game.moves) if (apply(s, m.seat, m.action) !== null) return null;
  return s;
}

/** A move as text, the same whatever order its fields came in. */
const moveKey = (m: Move): string => {
  const a = m.action as unknown as Record<string, unknown>;
  return JSON.stringify([m.seat, ...Object.keys(a).sort().flatMap((k) => (a[k] === undefined ? [] : [k, a[k]]))]);
};

export const sameMoves = (a: readonly Move[], b: readonly Move[]): boolean => a.length === b.length && a.every((m, i) => moveKey(m) === moveKey(b[i]));

/**
 * Two phones' lists of moves of the same game, made one. Usually one is the start of the other (the longer one knows
 * more). They only differ when someone gave up while the phones couldn't reach each other and the other played on:
 * giving up is the one thing you can do when it isn't your turn, and it ends the game, so the list ends there (if both
 * gave up at the same point, the lower seat's counts). Anything else can't be the same game: null.
 *
 * Both phones get the same answer, whichever list they call `mine`.
 */
export function mergeMoves(mine: readonly Move[], theirs: readonly Move[]): Move[] | null {
  const n = Math.min(mine.length, theirs.length);
  let i = 0;
  while (i < n && moveKey(mine[i]) === moveKey(theirs[i])) i++;
  if (i === n) return (theirs.length > mine.length ? theirs : mine).slice();
  const a = mine[i];
  const b = theirs[i];
  const gaveUp = (m: Move): boolean => m.action.t === 'resign';
  if (gaveUp(a) && gaveUp(b)) return [...mine.slice(0, i), a.seat <= b.seat ? a : b];
  if (gaveUp(a)) return mine.slice(0, i + 1);
  if (gaveUp(b)) return theirs.slice(0, i + 1);
  return null;
}

/** The game kept on this device (one at a time, like the game against the computer), if there is one and it plays. */
export function savedPair(store: Store): PairSave | null {
  try {
    return readPair(JSON.parse(store.get(SAVE_KEY) ?? 'null'));
  } catch {
    return null;
  }
}

export const keepPair = (store: Store, game: PairSave): void => store.set(SAVE_KEY, JSON.stringify(game));
export const dropPair = (store: Store): void => store.remove(SAVE_KEY);

type Listener = (now: GameDetail, before: GameDetail) => void;

export class PairGame implements GameHost {
  readonly kind = 'pair';
  detail: GameDetail;
  /** The other phone is connected now. */
  connected: boolean;
  /**
   * The two phones' games can't be made one (a move one of them refuses, or lists that differ where they can't): the
   * game is stuck. Only different versions of the rules or a tampered phone get here.
   */
  apart = false;
  private listeners = new Set<Listener>();
  private readonly release: () => void;
  private readonly off: () => void;
  private readonly you: number;

  private constructor(
    private save: PairSave,
    private state: State,
    private readonly peer: Peer,
  ) {
    this.you = save.ids.indexOf(peer.me().id);
    this.release = peer.hold();
    this.off = peer.on((e) => this.heard(e));
    this.connected = peer.peers().some((p) => p.id === this.other);
    this.detail = this.build();
    this.push();
  }

  /** The game kept on this device, opened; null if there is none (or it isn't this device's). */
  static open(peer: Peer): PairGame | null {
    const save = savedPair(peer.store);
    if (!save || !save.ids.includes(peer.me().id)) return null;
    const state = replay(save);
    return state ? new PairGame(save, state, peer) : null;
  }

  /** iOS doesn't let the app look for the other phone (see Trouble in src/net/peer.ts). */
  get denied(): boolean {
    return this.peer.trouble() === 'denied';
  }

  /** The other phone's link id. */
  get other(): string {
    return this.save.ids[1 - this.you];
  }

  onChange(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private build(): GameDetail {
    const s = this.state;
    return {
      id: PAIR_ID,
      code: '',
      status: s.phase === 'over' ? 'over' : 'active',
      v: s.moves * 8 + (this.connected ? 1 : 0) + (this.apart ? 2 : 0) + (this.denied ? 4 : 0),
      host: 0,
      you: this.you,
      max: this.save.names.length,
      options: { ...s.options },
      seats: this.save.names.map((name, seat) => ({ seat, name, joined: true, online: seat === this.you || this.connected, pid: '' })),
      view: viewFor(s, this.you),
      chat: [],
      rematch: 0,
      created: this.save.created,
      updated: this.save.updated,
    };
  }

  private changed(): void {
    const before = this.detail;
    this.detail = this.build();
    for (const l of [...this.listeners]) l(this.detail, before);
  }

  /** Send the other phone the whole game (if it's there). */
  private push(): void {
    if (this.connected) this.peer.send(this.other, { t: 'game', game: this.save } satisfies PairMessage);
  }

  async act(action: Action): Promise<ErrorCode | null> {
    const error = apply(this.state, this.you, action);
    if (error) return error;
    this.save = { ...this.save, moves: [...this.save.moves, { seat: this.you, action }], updated: now() };
    keepPair(this.peer.store, this.save);
    this.changed();
    this.push();
    return null;
  }

  private heard(e: PeerEvent): void {
    if (e.t === 'join' && e.peer.id === this.other) {
      this.connected = true;
      this.changed();
      this.push();
    } else if (e.t === 'leave' && e.id === this.other) {
      this.connected = false;
      this.changed();
    } else if (e.t === 'trouble') {
      this.changed();
    } else if (e.t === 'msg' && e.from === this.other) {
      const m = e.data as Partial<{ t: string; game: unknown }> | null;
      if (!m || m.t !== 'game') return;
      const theirs = readPair(m.game);
      if (theirs && theirs.id === this.save.id) this.take(theirs.moves);
    }
  }

  /** The other phone's moves: take over what's new, and tell it what it doesn't know yet. */
  private take(theirs: Move[]): void {
    const merged = mergeMoves(this.save.moves, theirs);
    if (!merged) return this.stuck();
    if (!sameMoves(merged, this.save.moves)) {
      const next = { ...this.save, moves: merged, updated: now() };
      const state = replay(next);
      if (!state) return this.stuck();
      this.save = next;
      this.state = state;
      this.apart = false;
      keepPair(this.peer.store, next);
      this.changed();
    }
    if (!sameMoves(merged, theirs)) this.push();
  }

  private stuck(): void {
    if (this.apart) return;
    this.apart = true;
    this.changed();
  }

  close(): void {
    this.off();
    this.release();
    this.listeners.clear();
  }
}
