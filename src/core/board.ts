import { CHAIN_COUNT, COLS, EMPTY, LOOSE, ROW_LETTERS, ROWS, RULES } from '../config';

/** "5C": column number then row letter, as printed on the tiles. */
export const tileLabel = (tile: number): string => `${(tile % COLS) + 1}${ROW_LETTERS[Math.floor(tile / COLS)]}`;

export const tileCol = (tile: number): number => tile % COLS;
export const tileRow = (tile: number): number => Math.floor(tile / COLS);

/** The (up to four) tiles next to `tile`, in a fixed order: up, left, right, down. */
export function neighbors(tile: number): number[] {
  const col = tile % COLS;
  const row = Math.floor(tile / COLS);
  const out: number[] = [];
  if (row > 0) out.push(tile - COLS);
  if (col > 0) out.push(tile - 1);
  if (col < COLS - 1) out.push(tile + 1);
  if (row < ROWS - 1) out.push(tile + COLS);
  return out;
}

/** How many buildings company `chain` has (0 = it doesn't exist right now). */
export function chainSize(board: readonly number[], chain: number): number {
  let n = 0;
  for (const cell of board) if (cell === chain) n++;
  return n;
}

/** Every company's size, by index. */
export function chainSizes(board: readonly number[]): number[] {
  const sizes = new Array<number>(CHAIN_COUNT).fill(0);
  for (const cell of board) if (cell >= 0 && cell < CHAIN_COUNT) sizes[cell]++;
  return sizes;
}

/** The companies next to `tile`, each once, by index (lowest first). */
export function adjacentChains(board: readonly number[], tile: number): number[] {
  const out: number[] = [];
  for (const n of neighbors(tile)) {
    const c = board[n];
    if (c >= 0 && c < CHAIN_COUNT && !out.includes(c)) out.push(c);
  }
  return out.sort((a, b) => a - b);
}

/**
 * What placing `tile` would do:
 * - single: nothing next to it;
 * - found: it joins loose buildings into a new company;
 * - grow: it joins one company (with any loose buildings it touches);
 * - merge: it joins two or more companies, so the largest takes the others over;
 * - blocked: it would found an eighth company: not now, maybe later (when a company is taken over);
 * - dead: it would join two safe companies: never, and it is swapped at the end of your turn;
 * - taken: the cell is not empty (never for a tile in someone's hand).
 */
export type TileKind = 'single' | 'found' | 'grow' | 'merge' | 'blocked' | 'dead' | 'taken';

export function classify(board: readonly number[], tile: number): TileKind {
  if (board[tile] !== EMPTY) return 'taken';
  const chains = adjacentChains(board, tile);
  if (chains.length >= 2) {
    let safe = 0;
    for (const c of chains) if (chainSize(board, c) >= RULES.safeSize) safe++;
    return safe >= 2 ? 'dead' : 'merge';
  }
  if (chains.length === 1) return 'grow';
  if (neighbors(tile).some((n) => board[n] === LOOSE)) {
    return chainSizes(board).every((s) => s > 0) ? 'blocked' : 'found';
  }
  return 'single';
}

export const playable = (kind: TileKind): boolean => kind === 'single' || kind === 'found' || kind === 'grow' || kind === 'merge';

/**
 * Turn the loose buildings connected to `tile` (and `tile` itself) into company `chain`. Loose buildings never touch
 * a company (they would have joined it), so this only reaches the tile's own loose group.
 */
export function absorb(board: number[], tile: number, chain: number): void {
  const todo = [tile];
  board[tile] = chain;
  while (todo.length) {
    const t = todo.pop()!;
    for (const n of neighbors(t)) {
      if (board[n] === LOOSE) {
        board[n] = chain;
        todo.push(n);
      }
    }
  }
}

/**
 * The groups of buildings on the board: tiles that touch (not diagonally), each group lowest tile first, the groups in
 * the order of their lowest tile.
 */
export function groups(board: readonly number[]): number[][] {
  const seen = new Array<boolean>(board.length).fill(false);
  const out: number[][] = [];
  for (let start = 0; start < board.length; start++) {
    if (seen[start] || board[start] === EMPTY) continue;
    const group: number[] = [];
    const todo = [start];
    seen[start] = true;
    while (todo.length) {
      const t = todo.pop()!;
      group.push(t);
      for (const n of neighbors(t)) {
        if (!seen[n] && board[n] !== EMPTY) {
          seen[n] = true;
          todo.push(n);
        }
      }
    }
    out.push(group.sort((a, b) => a - b));
  }
  return out;
}

/**
 * A board someone is drawing (the editor for a game continued from a real table), made possible: a building on its own
 * is loose, and a group of two or more is the company most of its buildings have, or loose (no company chosen yet) when
 * it has none or a larger group already is that company. Not in rules.php: the server only checks (boardValid).
 */
export function settle(board: readonly number[]): number[] {
  const out = board.slice();
  const taken = new Set<number>();
  for (const group of groups(board).sort((a, b) => b.length - a.length || a[0] - b[0])) {
    const counts = new Array<number>(CHAIN_COUNT).fill(0);
    for (const t of group) if (board[t] >= 0 && board[t] < CHAIN_COUNT) counts[board[t]]++;
    let chain = LOOSE;
    for (let c = 0; c < CHAIN_COUNT; c++) if (counts[c] > 0 && !taken.has(c) && (chain === LOOSE || counts[c] > counts[chain])) chain = c;
    if (group.length < 2) chain = LOOSE;
    if (chain !== LOOSE) taken.add(chain);
    for (const t of group) out[t] = chain;
  }
  return out;
}
