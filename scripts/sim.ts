/**
 * Headless bot games: checks that the rules engine never breaks its own invariants, and how long games take.
 *
 *   npm run sim [games] [players] [firstSeed]     (default 300 games, 2 players, seed 1)
 *
 * After every action: shares are never negative and never more than 25 per company in total, cash never goes below
 * 0, every tile is somewhere (board, a hand, the pile or swapped out), loose buildings never touch a company, every
 * company is one connected block, and the game always ends.
 */
import { CHAIN_COUNT, EMPTY, LOOSE, RULES, TILES } from '../src/config';
import { chainSizes, neighbors } from '../src/core/board';
import { botAction, type BotLevel } from '../src/core/bot';
import { type State, actor, apply, newGame, openViewFor } from '../src/core/engine';
import { Rng } from '../src/core/rng';

const games = Number(process.argv[2] ?? 300);
const players = Number(process.argv[3] ?? 2);
const firstSeed = Number(process.argv[4] ?? 1);

function check(s: State, where: string): void {
  const fail = (msg: string) => {
    throw new Error(`${where}: ${msg}`);
  };
  for (let c = 0; c < CHAIN_COUNT; c++) {
    let held = 0;
    for (const p of s.players) {
      if (p.shares[c] < 0) fail(`negative shares of ${c}`);
      held += p.shares[c];
    }
    if (held > RULES.shares) fail(`${held} shares of ${c} held`);
  }
  for (const p of s.players) if (p.cash < 0) fail('negative cash');
  const swapped = s.log.flatMap((e) => (e.k === 'swap' ? e.tiles : []));
  const seen = new Set<number>([...s.pile, ...s.players.flatMap((p) => p.hand), ...swapped]);
  s.board.forEach((cell, t) => {
    if (cell !== EMPTY) {
      if (seen.has(t)) fail(`tile ${t} on the board and elsewhere`);
      seen.add(t);
    }
  });
  if (seen.size !== TILES) fail(`${seen.size} tiles accounted for`);
  const settled = s.phase !== 'found' && s.phase !== 'survivor' && s.phase !== 'order' && s.phase !== 'dispose';
  if (settled) {
    s.board.forEach((cell, t) => {
      if (cell === LOOSE && neighbors(t).some((n) => s.board[n] >= 0 && s.board[n] < CHAIN_COUNT)) fail(`loose ${t} touches a company`);
    });
    const sizes = chainSizes(s.board);
    for (let c = 0; c < CHAIN_COUNT; c++) {
      if (sizes[c] === 0) continue;
      if (sizes[c] === 1) fail(`company ${c} has one building`);
      const start = s.board.indexOf(c);
      const todo = [start];
      const reached = new Set([start]);
      while (todo.length) {
        for (const n of neighbors(todo.pop()!)) {
          if (s.board[n] === c && !reached.has(n)) {
            reached.add(n);
            todo.push(n);
          }
        }
      }
      if (reached.size !== sizes[c]) fail(`company ${c} is not one block`);
    }
  }
}

const t0 = performance.now();
let actions = 0;
let turns = 0;
const reasons: Record<string, number> = {};
const wins = new Array<number>(players).fill(0);
for (let g = 0; g < games; g++) {
  const seed = firstSeed + g;
  const levels: BotLevel[] = Array.from({ length: players }, (_, i) => (i === 0 && g % 3 === 2 ? 0 : 1));
  const s = newGame(seed, players, { market: g % 2 === 0 });
  const rng = new Rng(seed * 7919);
  check(s, `seed ${seed} start`);
  let n = 0;
  while (s.phase !== 'over') {
    const seat = actor(s);
    const action = botAction(openViewFor(s, seat), rng, levels[seat]);
    const error = apply(s, seat, action);
    if (error) throw new Error(`seed ${seed}: bot action ${JSON.stringify(action)} refused: ${error}`);
    check(s, `seed ${seed} move ${s.moves}`);
    if (++n > 5000) throw new Error(`seed ${seed}: game does not end`);
  }
  actions += n;
  turns += s.turns;
  const over = s.log[s.log.length - 1];
  if (over.k === 'over') reasons[over.reason] = (reasons[over.reason] ?? 0) + 1;
  for (const r of s.result!) if (r.place === 1) wins[r.seat]++;
}
const ms = performance.now() - t0;
console.log(
  `sim OK: ${games} games, ${players} players · ${(turns / games).toFixed(1)} turns and ${(actions / games).toFixed(1)} actions per game · ` +
    `ends ${JSON.stringify(reasons)} · wins by seat ${wins.join('/')} · ${(ms / games).toFixed(1)} ms per game`,
);
