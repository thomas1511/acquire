import { CHAINS } from '../config';
import { tileLabel } from '../core/board';
import type { Ev } from '../core/engine';
import { joinNames, money, tr } from '../i18n';
import { type Child, h } from './dom';

/**
 * The game log in words. Events come from the rules engine (Ev in src/core/engine.ts); names from the seats. Your
 * own name is shown like any other (simpler in both languages than "you"), but highlighted.
 */

export type NameOf = (seat: number) => string;

/** A company's name in its colour. */
export const chainTag = (chain: number): HTMLElement =>
  h('span', { class: 'chain-tag', style: { '--c': CHAINS[chain].color } }, h('i', null, CHAINS[chain].mark), CHAINS[chain].name);

/** Just a company's letter in its colour (its name in the tooltip), where names would make a line too long. */
export const chainChip = (chain: number): HTMLElement =>
  h('span', { class: 'chain-tag letter', style: { '--c': CHAINS[chain].color }, title: CHAINS[chain].name, attrs: { 'aria-label': CHAINS[chain].name } }, h('i', null, CHAINS[chain].mark));

/**
 * One event as a line of nodes, or null for events not worth a line (drawing tiles). With `actor` (the log, log.ts: a
 * turn under that player's name) passing and swapping tiles are said without their name.
 */
export function describe(e: Ev, name: NameOf, you: number, actor = -1): Child[] | null {
  const who = (seat: number) => h('b', { class: seat === you ? 'me' : '' }, name(seat));
  const own = 'seat' in e && e.seat === actor;
  const fill = (text: string, parts: Record<string, Child>): Child[] =>
    text.split(/(\{\w+\})/g).map((piece) => {
      const m = /^\{(\w+)\}$/.exec(piece);
      return m && m[1] in parts ? parts[m[1]] : piece;
    });
  const tile = (t: number) => h('span', { class: 'tile-tag' }, tileLabel(t));
  switch (e.k) {
    case 'start':
      return fill(tr('log.start'), { name: who(e.seat), tile: tile(e.tile) });
    case 'first':
      return fill(tr('log.first'), { name: who(e.seat) });
    case 'import':
      return fill(tr('log.import'), { name: who(e.seat) });
    case 'place':
      return fill(tr('log.place'), { name: who(e.seat), tile: tile(e.tile) });
    case 'noplay':
      return fill(tr('log.noplay'), { name: who(e.seat) });
    case 'found':
      return fill(tr(e.bonus ? 'log.foundBonus' : 'log.found'), { name: who(e.seat), chain: chainTag(e.chain) });
    case 'grow':
      return fill(tr('log.grow'), { chain: chainTag(e.chain), size: String(e.size) });
    case 'merge':
      return fill(tr('log.merge'), { chains: list(e.chains.map(chainTag)) });
    case 'survivor':
      return fill(tr('log.survivor'), { chain: chainTag(e.chain) });
    case 'market':
      return fill(tr('log.market'), { n: String(e.n), chain: chainTag(e.chain) });
    case 'bonus':
      if (e.seat < 0) return fill(tr(e.rank === 1 ? 'log.marketBonus1' : 'log.marketBonus2'), { chain: chainTag(e.chain) });
      return fill(tr(e.rank === 1 ? 'log.bonus1' : 'log.bonus2'), { name: who(e.seat), amount: h('b', { class: 'money' }, money(e.amount)), chain: chainTag(e.chain) });
    case 'dispose': {
      const parts: string[] = [];
      if (e.sell) parts.push(tr('log.sold', { n: e.sell, cash: money(e.cash) }));
      if (e.trade) parts.push(tr('log.traded', { n: e.trade, m: e.trade / 2 }));
      if (e.keep) parts.push(tr('log.kept', { n: e.keep }));
      return fill(tr('log.dispose'), { name: who(e.seat), chain: chainTag(e.chain), what: joinNames(parts) });
    }
    case 'merged':
      return fill(tr(e.gone.length > 1 ? 'log.mergedMany' : 'log.merged'), { gone: list(e.gone.map(chainTag)), chain: chainTag(e.chain), size: String(e.size) });
    case 'sell':
      return fill(tr('log.sell'), { name: who(e.seat), shares: shareList(e.chains), cash: h('b', { class: 'money' }, money(e.cash)) });
    case 'buy':
      return fill(tr('log.buy'), { name: who(e.seat), shares: shareList(e.chains), cost: h('b', { class: 'money' }, money(e.cost)) });
    case 'pass':
      return own ? [tr('log.short.pass')] : fill(tr('log.pass'), { name: who(e.seat) });
    case 'swap':
      return fill(tr(own ? 'log.short.swap' : 'log.swap'), { name: who(e.seat), tiles: list(e.tiles.map(tile)) });
    case 'draw':
      return null;
    case 'resign':
      return fill(tr('log.resign'), { name: who(e.seat) });
    case 'end':
      return fill(tr('log.end'), { name: who(e.seat) });
    case 'cashout':
      return fill(tr('log.cashout'), { name: who(e.seat), n: String(e.n), chain: chainTag(e.chain), amount: h('b', { class: 'money' }, money(e.amount)) });
    case 'over':
      return [tr(e.reason === 'stuck' ? 'log.overStuck' : 'log.over')];
  }
}

/** Shares as "2× Linku en 1× JobQ" (one company index per share). */
export function shareList(chains: readonly number[]): Child[] {
  const counts = new Map<number, number>();
  for (const c of chains) counts.set(c, (counts.get(c) ?? 0) + 1);
  return list([...counts].map(([c, n]) => h('span', null, `${n}× `, chainTag(c))));
}

/** Nodes joined with commas and "en"/"and". */
export function list(items: Child[]): Child[] {
  const out: Child[] = [];
  items.forEach((item, i) => {
    if (i > 0) out.push(i === items.length - 1 ? ` ${tr('and')} ` : ', ');
    out.push(item);
  });
  return out;
}

/** A turn's worth of events: who played, and the lines. */
export interface Turn {
  seat: number;
  /** Index in the log of the turn's first event. */
  from: number;
  events: Ev[];
  final: boolean;
}

/**
 * The log in turns (oldest first): a turn starts with a placed tile or "no tile"; the start tiles and the first player
 * form one group, the end of the game (declared, resigned, or nobody could place a tile) another.
 */
export function turnsOf(log: readonly Ev[]): Turn[] {
  // Where the final settlement starts: at 'end' or 'resign', else (stuck) at the trailing run of bonuses and cashouts.
  let finalFrom = log.findIndex((e) => e.k === 'end' || e.k === 'resign');
  if (finalFrom < 0 && log.length > 0 && log[log.length - 1].k === 'over') {
    finalFrom = log.length - 1;
    while (finalFrom > 0 && ['bonus', 'market', 'cashout'].includes(log[finalFrom - 1].k)) finalFrom--;
  }
  const turns: Turn[] = [];
  let cur: Turn | null = null;
  log.forEach((e, i) => {
    const fresh = !cur || i === finalFrom || (!cur.final && (e.k === 'place' || e.k === 'noplay'));
    if (fresh) {
      cur = { seat: 'seat' in e ? e.seat : 0, from: i, events: [], final: i === finalFrom };
      turns.push(cur);
    }
    cur!.events.push(e);
  });
  return turns;
}
