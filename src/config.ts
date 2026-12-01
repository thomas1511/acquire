/**
 * Everything that defines the game's rules and its companies. php/rules.php has the same numbers (RULES, CHAINS,
 * BRACKETS there); `npm run parity` plays games in both and fails when they differ.
 */

/** The board: 12 columns (1–12) by 9 rows (A–I). A tile's number is row * COLS + col. */
export const COLS = 12;
export const ROWS = 9;
export const TILES = COLS * ROWS;
export const ROW_LETTERS = 'ABCDEFGHI';

/** A board cell: EMPTY, LOOSE (a building that belongs to no company yet) or a company's index (0–6). */
export const EMPTY = -1;
export const LOOSE = 7;

export const RULES = {
  minPlayers: 2,
  maxPlayers: 6,
  startCash: 6000,
  handSize: 6,
  /** Shares of each company in the bank at the start. */
  shares: 25,
  /** A company this big can no longer be taken over. */
  safeSize: 11,
  /** A company this big lets the player on turn end the game. */
  endSize: 41,
  /** Shares a player may buy per turn. */
  maxBuy: 3,
  /** Two-player games: the market holds 1 to this many shares when bonuses are paid (see payBonuses). */
  marketMax: 12,
} as const;

/** The size at which each price step starts: 2, 3, 4, 5, 6–10, 11–20, 21–30, 31–40, 41+. */
export const BRACKETS = [2, 3, 4, 5, 6, 11, 21, 31, 41] as const;

export type Tier = 0 | 1 | 2;

export interface Chain {
  /** Shown as is in every language (company names). */
  readonly name: string;
  /** One letter on the board, so companies differ by more than their colour. */
  readonly mark: string;
  /** 0 = cheapest, 2 = most expensive: each tier adds €100 to the share price. */
  readonly tier: Tier;
  readonly color: string;
}

/**
 * The tier of each company index: two cheap, three mid-range, two expensive (as in the classic game). The rules only
 * know indexes and these tiers; which names and colours the seven wear is the game's company set (Options.companies).
 */
const TIER_OF: readonly Tier[] = [0, 0, 1, 1, 1, 2, 2];
export const CHAIN_COUNT = TIER_OF.length;

/** The company sets a game can be played with: the house companies, or the hotels of the classic board game. */
export type Companies = 'liquidate' | 'classic';
export const COMPANY_SETS: readonly Companies[] = ['liquidate', 'classic'];

const set = (list: Omit<Chain, 'tier'>[]): readonly Chain[] => list.map((c, i) => ({ ...c, tier: TIER_OF[i] }));

/** Each set's seven companies, by index (php/rules.php LQ_CHAIN_SETS has the same). */
export const CHAIN_SETS: Readonly<Record<Companies, readonly Chain[]>> = {
  liquidate: set([
    { name: 'idirect', mark: 'i', color: '#e4572e' },
    { name: 'JobQ', mark: 'Q', color: '#e8a317' },
    { name: 'Buro Eigenwijs', mark: 'B', color: '#2f9e5a' },
    { name: 'Yournalist', mark: 'Y', color: '#d13f7a' },
    { name: 'Keydesign', mark: 'K', color: '#7a4fd3' },
    { name: 'Linku', mark: 'L', color: '#2a6be0' },
    { name: 'Notizy', mark: 'N', color: '#0f9ea3' },
  ]),
  classic: set([
    { name: 'Airport', mark: 'A', color: '#8291a5' },
    { name: 'Festival', mark: 'F', color: '#1db5ae' },
    { name: 'Oriental', mark: 'O', color: '#ee7a1c' },
    { name: 'Imperial', mark: 'I', color: '#d6372f' },
    { name: 'Luxor', mark: 'L', color: '#eec21b' },
    { name: 'Prestige', mark: 'P', color: '#8250c8' },
    { name: 'Continental', mark: 'C', color: '#24449c' },
  ]),
};

/** The seven companies, by index, as the screen shows them now (see useCompanies). A live binding: read it, don't keep it. */
export let CHAINS: readonly Chain[] = CHAIN_SETS.liquidate;

/** The company set of a game's options (games from before the choice have none: the house companies). */
export const companiesOf = (options: { companies?: string } | null | undefined): Companies => (options?.companies === 'classic' ? 'classic' : 'liquidate');

/** Show the companies of `companies` from now on: the game screen for its game, every other screen the house set. */
export function useCompanies(companies: Companies): void {
  CHAINS = CHAIN_SETS[companies];
}

/** `make()` with the companies of `companies` (a small board of another game, say), then the current ones again. */
export function withCompanies<T>(companies: Companies, make: () => T): T {
  const before = CHAINS;
  CHAINS = CHAIN_SETS[companies];
  try {
    return make();
  } finally {
    CHAINS = before;
  }
}

/** Share price of a company with `size` buildings (0 when it doesn't exist). */
export function sharePrice(chain: number, size: number): number {
  if (size < 2) return 0;
  let step = 0;
  while (step + 1 < BRACKETS.length && size >= BRACKETS[step + 1]) step++;
  return (2 + TIER_OF[chain] + step) * 100;
}

/** What the largest shareholder gets when the company is taken over or the game ends. */
export const majorityBonus = (chain: number, size: number): number => sharePrice(chain, size) * 10;
/** What the second-largest shareholder gets. */
export const minorityBonus = (chain: number, size: number): number => sharePrice(chain, size) * 5;
