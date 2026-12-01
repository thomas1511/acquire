import { CHAIN_COUNT, CHAINS, RULES, majorityBonus, minorityBonus, sharePrice } from '../config';
import { adjacentChains, chainSizes, classify, playable } from './board';
import { type Action, type OpenView as View, canEnd, netWorth, viewActor, viewBank } from './engine';
import type { Rng } from './rng';

/**
 * The computer player. It sees what a player may see, but always with open books (an OpenView: its own tiles, not the
 * others', but everyone's cash and shares, which a computer would piece together from the log anyway). Its randomness
 * is its own Rng (the game stays reproducible from the seed and the actions). `level` 0 is easy (it mostly guesses), 1
 * is normal. Used offline (against the computer), by `npm run sim` and `npm run parity`.
 */
export type BotLevel = 0 | 1;

export function botAction(v: View, rng: Rng, level: BotLevel = 1): Action {
  const me = v.you;
  if (viewActor(v) !== me) throw new Error('not my turn');
  switch (v.phase) {
    case 'place':
      return placeAction(v, rng, level);
    case 'found':
      return { t: 'found', chain: pickFound(v, rng, level) };
    case 'survivor':
      return { t: 'survivor', chain: best(largest(v, v.merge!.chains), (c) => lead(v, c), rng) };
    case 'order': {
      const ties = largest(v, v.merge!.defunct);
      return { t: 'order', chain: best(ties, (c) => lead(v, c), rng) };
    }
    case 'dispose':
      return disposeAction(v, level);
    case 'buy':
      return buyAction(v, rng, level);
    default:
      throw new Error(`no action in phase ${v.phase}`);
  }
}

/** My shares minus the most anyone else holds. */
function lead(v: View, chain: number): number {
  let other = 0;
  v.players.forEach((p, seat) => {
    if (seat !== v.you) other = Math.max(other, p.shares[chain]);
  });
  return v.players[v.you].shares[chain] - other;
}

/** The chains in `list` with the largest size. */
function largest(v: View, list: number[]): number[] {
  const sizes = chainSizes(v.board);
  const top = Math.max(...list.map((c) => sizes[c]));
  return list.filter((c) => sizes[c] === top);
}

function best<T>(list: T[], score: (x: T) => number, rng: Rng): T {
  let pick = list[0];
  let top = -Infinity;
  for (const x of list) {
    const s = score(x) + rng.next() * 0.01; // random tie-break
    if (s > top) {
      top = s;
      pick = x;
    }
  }
  return pick;
}

/** What I would get in bonuses if `chain` were taken over now, and what the best other player would get. */
function bonusFor(v: View, chain: number, size: number): { mine: number; theirs: number } {
  const holders = v.players.map((p, seat) => ({ seat, n: p.shares[chain] })).filter((h) => h.n > 0);
  if (holders.length === 0) return { mine: 0, theirs: 0 };
  holders.sort((a, b) => b.n - a.n);
  const major = majorityBonus(chain, size);
  const minor = minorityBonus(chain, size);
  const got = new Map<number, number>();
  const top = holders.filter((h) => h.n === holders[0].n);
  if (top.length > 1 || holders.length === 1) {
    for (const h of top) got.set(h.seat, (major + minor) / top.length);
  } else {
    got.set(top[0].seat, major);
    const rest = holders.slice(1);
    const second = rest.filter((h) => h.n === rest[0].n);
    for (const h of second) got.set(h.seat, minor / second.length);
  }
  let theirs = 0;
  for (const [seat, amount] of got) if (seat !== v.you) theirs = Math.max(theirs, amount);
  return { mine: got.get(v.you) ?? 0, theirs };
}

function placeAction(v: View, rng: Rng, level: BotLevel): Action {
  const tiles = v.hand.filter((t) => playable(classify(v.board, t)));
  if (canEnd(v.board) && wantsEnd(v)) return { t: 'end' };
  if (tiles.length === 0) throw new Error('no playable tile');
  if (level === 0) return { t: 'place', tile: tiles[Math.floor(rng.next() * tiles.length)] };
  const sizes = chainSizes(v.board);
  const me = v.players[v.you];
  const score = (tile: number): number => {
    const kind = classify(v.board, tile);
    const near = adjacentChains(v.board, tile);
    let s = rng.next() * 60;
    if (kind === 'found') {
      s += 500 + Math.min(me.cash, 3000) / 10;
    } else if (kind === 'grow') {
      const c = near[0];
      const l = lead(v, c);
      s += l > 0 ? 150 + l * 40 : l < 0 ? -80 : 40;
      if (sizes[c] + 1 >= RULES.safeSize && sizes[c] < RULES.safeSize && l < 0) s -= 150; // don't make their company safe
    } else if (kind === 'merge') {
      const survivor = near.reduce((a, b) => (sizes[b] > sizes[a] ? b : a));
      for (const c of near) {
        if (c === survivor) continue;
        const b = bonusFor(v, c, sizes[c]);
        s += (b.mine - b.theirs * 0.7) / 10;
      }
      s += lead(v, survivor) * 30;
    }
    return s;
  };
  return { t: 'place', tile: best(tiles, score, rng) };
}

function pickFound(v: View, rng: Rng, level: BotLevel): number {
  const sizes = chainSizes(v.board);
  const free = Array.from({ length: CHAIN_COUNT }, (_, c) => c).filter((c) => sizes[c] === 0);
  if (level === 0) return free[Math.floor(rng.next() * free.length)];
  // Expensive companies are worth more; one I already hold shares of (from before a takeover) even more.
  return best(free, (c) => CHAINS[c].tier * 10 + v.players[v.you].shares[c] * 4, rng);
}

function disposeAction(v: View, level: BotLevel): Action {
  const m = v.merge!;
  const me = v.players[v.you];
  const held = me.shares[m.current];
  const sizes = chainSizes(v.board);
  if (level === 0) return { t: 'dispose', sell: held, trade: 0 };
  // Trade two for one when it wins or keeps the survivor's majority; sell the rest.
  let trade = Math.min(Math.floor(held / 2) * 2, viewBank(v, m.survivor) * 2);
  const after = me.shares[m.survivor] + trade / 2;
  let other = 0;
  v.players.forEach((p, seat) => {
    if (seat !== v.you) other = Math.max(other, p.shares[m.survivor]);
  });
  const worth = sharePrice(m.survivor, sizes[m.survivor] + sizes[m.current]) >= 2 * sharePrice(m.current, sizes[m.current]);
  if (!(after >= other || worth)) trade = 0;
  return { t: 'dispose', sell: held - trade, trade };
}

function buyAction(v: View, rng: Rng, level: BotLevel): Action {
  const end = canEnd(v.board) && wantsEnd(v);
  const sizes = chainSizes(v.board);
  const me = v.players[v.you];
  const sell = salesFor(v, rng, level);
  let cash = me.cash + sell.reduce((sum, c) => sum + sharePrice(c, sizes[c]), 0);
  const bank = Array.from({ length: CHAIN_COUNT }, (_, c) => viewBank(v, c));
  const mine = me.shares.slice();
  for (const c of sell) mine[c]--;
  const chains: number[] = [];
  const reserve = level === 0 ? 0 : 600;
  for (let i = 0; i < RULES.maxBuy; i++) {
    const options = Array.from({ length: CHAIN_COUNT }, (_, c) => c).filter(
      (c) => sizes[c] > 0 && bank[c] > 0 && !sell.includes(c) && sharePrice(c, sizes[c]) <= cash - (i === 0 ? 0 : reserve),
    );
    if (options.length === 0) break;
    let pick: number;
    if (level === 0) {
      if (rng.next() < 0.3) break;
      pick = options[Math.floor(rng.next() * options.length)];
    } else {
      const score = (c: number): number => {
        let other = 0;
        v.players.forEach((p, seat) => {
          if (seat !== v.you) other = Math.max(other, p.shares[c]);
        });
        const l = mine[c] - other;
        let s = 0;
        if (l < 0 && l >= -2) s += 60; // catch up
        else if (l >= 0 && l <= 1) s += 50; // defend
        else if (l > 3) s -= 30; // enough
        else s += 10;
        if (sizes[c] < RULES.safeSize) s += 15; // likely to be taken over: bonuses soon
        s -= sharePrice(c, sizes[c]) / 100;
        return s + rng.next() * 8;
      };
      pick = best(options, score, rng);
      if (score(pick) < 0) break;
    }
    chains.push(pick);
    cash -= sharePrice(pick, sizes[pick]);
    bank[pick]--;
    mine[pick]++;
  }
  const action: Extract<Action, { t: 'buy' }> = { t: 'buy', chains };
  if (sell.length) action.sell = sell;
  if (end) action.end = true;
  return action;
}

/**
 * Shares to sell back to the bank first. Easy: now and then one at random. Normal: only when short of cash, and only
 * what it holds beyond a lead of two (the majority stays safe), at most three.
 */
function salesFor(v: View, rng: Rng, level: BotLevel): number[] {
  const sizes = chainSizes(v.board);
  const me = v.players[v.you];
  const held = Array.from({ length: CHAIN_COUNT }, (_, c) => c).filter((c) => sizes[c] > 0 && me.shares[c] > 0);
  if (held.length === 0) return [];
  if (level === 0) return rng.next() < 0.15 ? [held[Math.floor(rng.next() * held.length)]] : [];
  if (me.cash >= 1000) return [];
  const sell: number[] = [];
  for (const c of held) for (let n = lead(v, c) - 2; n > 0 && sell.length < RULES.maxBuy; n--) sell.push(c);
  return sell;
}

/** End the game when I'm ahead (cash plus shares; bonuses roughly counted). */
function wantsEnd(v: View): boolean {
  const sizes = chainSizes(v.board);
  const estimate = (seat: number): number => {
    let total = netWorth(v, seat);
    for (let c = 0; c < CHAIN_COUNT; c++) {
      if (sizes[c] === 0) continue;
      const holders = v.players.map((p, s) => ({ s, n: p.shares[c] })).filter((h) => h.n > 0).sort((a, b) => b.n - a.n);
      if (holders[0]?.s === seat) total += majorityBonus(c, sizes[c]);
      else if (holders[1]?.s === seat) total += minorityBonus(c, sizes[c]);
    }
    return total;
  };
  const mine = estimate(v.you);
  return v.players.every((_, seat) => seat === v.you || estimate(seat) < mine);
}
