import { botAction, type BotLevel } from '../core/bot';
import { type Action, type Options, type State, actor, apply, newGame, openViewFor, viewActor, viewFor } from '../core/engine';
import { Rng, randomSeed } from '../core/rng';
import { prefs } from '../prefs';
import { call, gameOf } from '../net/client';
import type { ErrorCode, GameDetail } from '../net/protocol';

/**
 * A game as the screens see it: its GameDetail (protocol.ts) and the things you can do. The same screens show an
 * online game (OnlineGame: the server is the referee, polled for changes), one against the computer (LocalGame: the
 * rules run here, the bots too, saved on this device) and one between two phones without a network (PairGame in
 * pair.ts: both phones run the rules and send each other their moves).
 */
export interface GameHost {
  readonly kind: 'online' | 'local' | 'pair';
  readonly detail: GameDetail;
  /** Called with the new and the previous detail after every change. Returns a function that stops listening. */
  onChange(listener: (now: GameDetail, before: GameDetail) => void): () => void;
  act(action: Action): Promise<ErrorCode | null>;
  /** Against the computer: let the computer players wait `ms` (a scene is playing); 0 lets them go on. */
  hold?(ms: number): void;
  close(): void;
}

type Listener = (now: GameDetail, before: GameDetail) => void;

abstract class Base {
  protected listeners = new Set<Listener>();
  abstract detail: GameDetail;

  onChange(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  protected set(next: GameDetail): void {
    const before = this.detail;
    this.detail = next;
    for (const l of this.listeners) l(next, before);
  }
}

/**
 * Poll intervals (ms): an open, visible game; one where it's your turn (only the chat and who's online can change, and
 * every request keeps a phone's radio awake); a lobby (someone may join any moment). Hidden: no polling at all. Under
 * the server's WATCH_SECONDS (php/api.php), so a player looking at a game never gets pushes about it.
 */
const POLL_GAME = 3000;
const POLL_MINE = 6000;
const POLL_LOBBY = 2500;

export class OnlineGame extends Base implements GameHost {
  readonly kind = 'online';
  detail: GameDetail;
  /** Set when the server says the game is gone or not yours. */
  error: ErrorCode | null = null;
  private timer = 0;
  private closed = false;
  private busy = false;

  constructor(detail: GameDetail) {
    super();
    this.detail = detail;
    document.addEventListener('visibilitychange', this.wake);
    window.addEventListener('focus', this.wake);
    this.schedule();
  }

  /** Fetch the game now (also after a push about it). */
  readonly wake = (): void => {
    if (document.visibilityState === 'visible') void this.poll();
  };

  private schedule(): void {
    clearTimeout(this.timer);
    if (this.closed) return;
    const v = this.detail.view;
    const mine = v !== null && v.phase !== 'over' && viewActor(v) === v.you;
    this.timer = window.setTimeout(() => void this.poll(), this.detail.status === 'lobby' ? POLL_LOBBY : mine ? POLL_MINE : POLL_GAME);
  }

  private async poll(): Promise<void> {
    if (this.closed || this.busy) return;
    if (document.visibilityState !== 'visible') {
      clearTimeout(this.timer);
      return;
    }
    this.busy = true;
    const a = await call<{ game?: GameDetail; same?: boolean; online?: boolean[] }>({ t: 'game', id: this.detail.id, v: this.detail.v });
    this.busy = false;
    if (this.closed) return;
    const game = gameOf(a);
    if (game) this.update(game);
    else if (a.ok && a.data.same && Array.isArray(a.data.online)) {
      // Unchanged game, but who's online changes without a new version.
      const online = a.data.online;
      if (this.detail.seats.some((s, i) => s.online !== (online[i] === true))) {
        this.set({ ...this.detail, seats: this.detail.seats.map((s, i) => ({ ...s, online: online[i] === true })) });
      }
    }
    else if (!a.ok && (a.code === 'no_game' || a.code === 'not_seated')) {
      this.error = a.code;
      this.set({ ...this.detail });
    }
    this.schedule();
  }

  /** Take a newer detail from any answer. */
  update(game: GameDetail): void {
    if (game.id !== this.detail.id || game.v === this.detail.v) return;
    this.set(game);
  }

  async act(action: Action): Promise<ErrorCode | null> {
    const n = this.detail.view?.moves ?? 0;
    const a = await call({ t: 'act', id: this.detail.id, n, action });
    const game = gameOf(a);
    if (game) this.update(game);
    return a.ok ? null : a.code;
  }

  /** A request about this game that answers { game }: start, options, chat. */
  async send(req: Parameters<typeof call>[0]): Promise<ErrorCode | null> {
    const a = await call(req);
    const game = gameOf(a);
    if (game) this.update(game);
    return a.ok ? null : a.code;
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.timer);
    document.removeEventListener('visibilitychange', this.wake);
    window.removeEventListener('focus', this.wake);
    this.listeners.clear();
  }
}

/** Fetch an online game once (for opening it); null with the reason when that fails. */
export async function loadOnline(id: number): Promise<GameDetail | ErrorCode> {
  const a = await call({ t: 'game', id });
  return gameOf(a) ?? (a.ok ? 'no_game' : a.code);
}

// ─── Against the computer ────────────────────────────────────────────────────

interface Saved {
  state: State;
  names: string[];
  level: BotLevel;
  created: number;
  updated: number;
}

const SAVE_KEY = 'lq.local';
/** Pause between the computer's actions (ms), so you can follow what it does. */
const BOT_PAUSE = 900;

export const LOCAL_ID = -1;

export class LocalGame extends Base implements GameHost {
  readonly kind = 'local';
  detail: GameDetail;
  private saved: Saved;
  private rng = new Rng(randomSeed());
  private timer = 0;
  private closed = false;
  private holdUntil = 0;

  private constructor(saved: Saved) {
    super();
    this.saved = saved;
    this.detail = this.build();
    this.runBots();
  }

  /** A new game against `bots` computer players (replacing the saved one). */
  static create(you: string, botNames: string[], level: BotLevel, options: Options): LocalGame {
    const players = botNames.length + 1;
    const now = Math.floor(Date.now() / 1000);
    const saved: Saved = { state: newGame(randomSeed(), players, options), names: [you, ...botNames], level, created: now, updated: now };
    prefs.set(SAVE_KEY, JSON.stringify(saved));
    return new LocalGame(saved);
  }

  /** The saved game, if there is one. */
  static resume(you: string): LocalGame | null {
    const saved = LocalGame.saved();
    if (!saved) return null;
    saved.names[0] = you;
    return new LocalGame(saved);
  }

  static saved(): Saved | null {
    try {
      const saved = JSON.parse(prefs.get(SAVE_KEY) ?? 'null') as Saved | null;
      return saved && saved.state && Array.isArray(saved.state.board) ? saved : null;
    } catch {
      return null;
    }
  }

  static discard(): void {
    prefs.remove(SAVE_KEY);
  }

  private build(): GameDetail {
    const s = this.saved.state;
    return {
      id: LOCAL_ID,
      code: '',
      status: s.phase === 'over' ? 'over' : 'active',
      v: s.moves,
      host: 0,
      you: 0,
      max: s.players.length,
      options: { ...s.options },
      seats: this.saved.names.map((name, seat) => ({ seat, name, joined: true, online: true, pid: '' })),
      view: viewFor(s, 0),
      chat: [],
      rematch: 0,
      created: this.saved.created,
      updated: this.saved.updated,
    };
  }

  private changed(): void {
    this.saved.updated = Math.floor(Date.now() / 1000);
    prefs.set(SAVE_KEY, JSON.stringify(this.saved));
    this.set(this.build());
  }

  async act(action: Action): Promise<ErrorCode | null> {
    const error = apply(this.saved.state, 0, action);
    if (error) return error;
    this.changed();
    this.runBots();
    return null;
  }

  hold(ms: number): void {
    this.holdUntil = Date.now() + ms;
    this.runBots();
  }

  /** Let the computer players act, one action per BOT_PAUSE (or later while held), until it's your turn or the end. */
  private runBots(): void {
    clearTimeout(this.timer);
    const s = this.saved.state;
    const seat = actor(s);
    if (this.closed || seat <= 0) return;
    this.timer = window.setTimeout(() => {
      if (Date.now() < this.holdUntil) return this.runBots();
      if (this.closed) return;
      const action = botAction(openViewFor(s, seat), this.rng, this.saved.level);
      if (apply(s, seat, action) === null) this.changed();
      this.runBots();
    }, Math.max(BOT_PAUSE, this.holdUntil - Date.now()));
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.timer);
    this.listeners.clear();
  }
}
