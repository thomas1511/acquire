import type { Peer } from '../net/peer';
import type { GamesAnswer } from '../net/protocol';

/** What every screen gets from the app (src/ui/app.ts). */
export interface Ctx {
  /** Go to a route: '#/', '#/game/12', '#/local', '#/pair', '#/rules', '#/settings'. */
  go(route: string): void;
  /** Your current name. */
  me(): string;
  /** Your games and account as the server said last (null: not yet / offline). */
  games(): GamesAnswer | null;
  refreshGames(): Promise<void>;
  /** The link to phones nearby (airplane mode); null where there is none: every browser. */
  peer: Peer | null;
}

export interface Screen {
  el: HTMLElement;
  destroy(): void;
}
