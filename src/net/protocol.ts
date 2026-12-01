import type { Companies } from '../config';
import type { Action, Options, PlayerSetup, View } from '../core/engine';

/**
 * The protocol between the game and its server (php/api.php). Every request is a POST of JSON to api.php with `t`
 * (the kind of request) and `token` (the device's secret, see identity.ts); every answer is JSON. A refused request
 * answers `{ error: string, code: ErrorCode }` with HTTP 200 for game errors (the app shows tr(`error.${code}`)), and
 * HTTP 4xx/5xx with `{ error }` for broken requests. New fields are always optional, so older clients keep working.
 *
 * Liquidate is a turn-based game that can take days, so unlike a real-time game the server is the referee: it keeps
 * the whole game (everyone's tiles, the draw pile) and plays every action through the rules (php/rules.php, the port
 * of src/core/engine.ts). Clients poll for changes: `game` with the version they have (every few seconds while a game
 * is open and visible), `games` for the list (every 15 s on the home screen). Pushes and mails do the rest.
 *
 * GET api.php            health check { ok, server, php, sqlite, database, mail, push }
 * GET api.php?status     { vapid } (the web push key, also in `games`)
 */

export const MAX_NAME_LENGTH = 16;
export const MAX_CHAT_LENGTH = 280;
/** Join codes: no 0/O, 1/I. */
export const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const CODE_LENGTH = 5;

/** Error codes of refused requests (lang: error.<code>). The rules' own refusals are in ACTION_ERRORS. */
export const ERROR_CODES = [
  'no_game', // unknown game or join code
  'full', // the game has as many players as it allows
  'started', // the game already started (joining) or hasn't (playing)
  'not_host', // only the host may start or change the game
  'not_seated', // you don't play in this game
  'few_players', // at least two players are needed
  'stale', // the game changed meanwhile (another action came first): fetch it and try again
  'too_many', // too many attempts (wrong codes, chat, nudges): try later
  'blocked', // the admin blocked this player
  'name', // claim a name first
  'offline', // (client side) the server can't be reached
  'not_ready', // a game continued from a real table: not every player has entered what they hold
  'no_scan', // this server can't read photos (no API key)
  'scan_failed', // the photo could not be read
  'pair_moves', // a game from two phones (airplane mode) that the rules refuse, or that is over
  'pair_taken', // that game already goes on online, without you
  // a game continued from a real table (SETUP_ERRORS in src/core/engine.ts)
  'setup_board',
  'setup_hand',
  'setup_cash',
  'setup_shares',
  'setup_players',
  // the rules (ACTION_ERRORS in src/core/engine.ts)
  'over',
  'turn',
  'phase',
  'bad_action',
  'tile',
  'unplayable',
  'chain',
  'shares',
  'cash',
  'amount',
  'cannot_end',
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

export type GameStatus = 'lobby' | 'active' | 'over';

/** A seat at a game's table. Seats are numbered in join order; when the game starts, unjoined seats go. */
export interface Seat {
  seat: number;
  name: string;
  /** false: invited (rematch or "play again"), hasn't said yes yet. */
  joined: boolean;
  /** Seen in this game (or the list) in the last minute. */
  online: boolean;
  /** Public id of the player (for inviting them again); never the owner hash. */
  pid: string;
}

/** A game in your list (`games`). */
export interface GameSummary {
  id: number;
  code: string;
  status: GameStatus;
  seats: Seat[];
  /** Your seat (-1 never happens in your own list). */
  you: number;
  /** Seat that has to act (-1: lobby or over). */
  actor: number;
  /** You are invited and haven't joined yet. */
  invited: boolean;
  /** Changes on every move, join and chat message. */
  v: number;
  /** Unix seconds of the last change. */
  updated: number;
  /** Actions played. */
  moves: number;
  /** Over: the seats with place 1. */
  winners: number[];
  /** Board cells (as in View.board), for the small picture in the list; null in the lobby. */
  board: number[] | null;
  /** The company set it is played with (its colours in the small picture); absent from servers before 2026-10-06. */
  companies?: Companies;
  /** The id of the game between two phones (airplane mode) it continues (see `adopt`); absent otherwise. */
  pair?: string;
}

/**
 * A lobby that continues a game from a real table (see the `import` request): the host entered the board, every player
 * enters what they hold (`setup`), and `start` builds the game from that instead of dealing a new one.
 */
export interface ImportDetail {
  /** What lies on the table (cells as in View.board). */
  board: number[];
  /** The seat that is on turn when the game goes on. */
  first: number;
  /** Per seat (in the order of GameDetail.seats): they entered what they hold, and it fits the board. */
  ready: boolean[];
  /** What you entered; null if nothing yet, or it no longer fits the board. */
  mine: PlayerSetup | null;
  /** Shares of each hotel the other players left for you (25 minus what they entered). */
  left: number[];
}

/** The bank notes of the board game, smallest first (what a player counts when they enter their cash). */
export const NOTES = [100, 500, 1000, 5000] as const;

/**
 * What a photo of a player's things showed (`scan`, kind 'hand'): their tiles, and only when it showed bank notes or
 * share cards how many of each note (as NOTES) and of each hotel's shares.
 */
export interface HandScan {
  hand: number[];
  notes: number[] | null;
  shares: number[] | null;
}

export interface ChatLine {
  id: number;
  seat: number;
  text: string;
  /** Unix seconds. */
  at: number;
}

/** A game as you see it (`game`, and the answer to every request about one game). */
export interface GameDetail {
  id: number;
  code: string;
  status: GameStatus;
  v: number;
  /** Seat of the host (who created it; starts it). */
  host: number;
  /** Your seat, -1 if you don't play in it (you can still look: e.g. via a link). */
  you: number;
  /** Most players the host allows (2–6). */
  max: number;
  options: Options;
  seats: Seat[];
  /** The game through your eyes; null in the lobby. */
  view: View | null;
  /** The last 100 chat lines. */
  chat: ChatLine[];
  /** The id of the next game with the same players (rematch), 0 if none. */
  rematch: number;
  /** A lobby that continues a game from a real table; absent otherwise. */
  import?: ImportDetail;
  /** A lobby on a server that can read photos (`scan`). */
  scan?: boolean;
  /**
   * The id of the game between two phones (airplane mode) this one continues (see `adopt`); absent otherwise. As a
   * lobby it waits for the other phone and has nothing to set.
   */
  pair?: string;
  created: number;
  updated: number;
}

export interface Opponent {
  pid: string;
  name: string;
}

// ─── Requests ──────────────────────────────────────────────────────────────

export type Request =
  /** Your games, newest change first, plus who you are. → GamesAnswer */
  | { t: 'games'; lang?: string }
  /** A new game; `invite` = pids of earlier opponents (they get a seat as invited). → { game } */
  | { t: 'create'; max: number; options: Options; invite?: string[] }
  /** Join by code (also accepts an invitation). → { game } */
  | { t: 'join'; code: string }
  /** Leave a lobby (the host leaving deletes it), or decline an invitation. → { ok } */
  | { t: 'leave'; id: number }
  /** Host: start (2+ joined). → { game } */
  | { t: 'start'; id: number }
  /** Host in the lobby: change the options. → { game } */
  | { t: 'options'; id: number; max: number; options: Options }
  /**
   * Host in the lobby: continue a game from a real table. `board` = what lies on it (null: an ordinary lobby again),
   * `order` = the seats in the order the turn goes round, `first` = the seat on turn. → { game }
   */
  | { t: 'import'; id: number; board?: number[] | null; first?: number; order?: number[] }
  /** In such a lobby: the tiles, cash and shares you hold at the table. → { game } */
  | { t: 'setup'; id: number; hand: number[]; cash: number; shares: number[] }
  /**
   * Go on online with a game two phones played between them (airplane mode, src/game/pair.ts): `pair` is that game as
   * this phone has it, `seat` the seat this phone plays. The first phone gets a lobby, the second one (or whoever joins
   * with its code) makes it go on. → { game }
   */
  | { t: 'adopt'; pair: { id: string; seed: number; options: Options; moves: { seat: number; action: Action }[] }; seat: number }
  /** A photo (JPEG, base64) of the board (host → { board }) or of your things (→ HandScan), read by the server. */
  | { t: 'scan'; id: number; kind: 'board' | 'hand'; image: string }
  /** The game, if its version isn't `v` any more. → { game } or { same: true } */
  | { t: 'game'; id: number; v?: number }
  /** Play an action; `n` = view.moves you saw (else 'stale'). Resign is { t: 'resign' } at any time. → { game } */
  | { t: 'act'; id: number; n: number; action: Action }
  /** → { game } */
  | { t: 'chat'; id: number; text: string }
  /** Remind the player on turn (push, else mail); once per 6 hours per game. → { ok, sent: boolean } */
  | { t: 'nudge'; id: number }
  /** Same players again: a new lobby with them invited (or the one that already exists). → { game } */
  | { t: 'rematch'; id: number }
  /** Web push subscription (PushSubscription.toJSON()), or null to stop. → { ok } */
  | { t: 'push'; sub: { endpoint: string; keys: { p256dh: string; auth: string } } | null; lang: string }
  /** Mail me when it's my turn (needs an e-mail address, see mail/verify). → { ok } */
  | { t: 'notify'; mail: boolean }
  /** Names and e-mail (as in the blueprint): claim a name, keep it with an e-mail code, unlink, delete everything. */
  | { t: 'claim'; name: string; sync?: boolean }
  | { t: 'mail'; email: string; lang: string }
  | { t: 'verify'; email: string; code: string; switch?: boolean }
  | { t: 'unmail' }
  | { t: 'delete' }
  /** Usage counts: the app was opened; a game against the computer started. → { ok } */
  | { t: 'visit' }
  | { t: 'local'; players: number };

export interface GamesAnswer {
  games: GameSummary[];
  /** Your name as the server has it ('' if none claimed yet). */
  name: string;
  email: string | null;
  /** Turn mails on (see notify). */
  mail: boolean;
  /** Your public id. */
  pid: string;
  /** Players you played with lately (for "play again"), most recent first, at most 12. */
  opponents: Opponent[];
  /** VAPID public key (base64url) for web push, '' when the server has none. */
  vapid: string;
}
