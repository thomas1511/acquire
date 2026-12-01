import type { Ev, View } from '../core/engine';
import { tileLabel } from '../core/board';
import { money, ordinal, tr } from '../i18n';
import { type NameOf, type Turn, chainChip, chainTag, describe, list, turnsOf } from './describe';
import { type Child, h, icon } from './dom';
import { portraitEl } from './portrait';

/**
 * The log: the game turn by turn, newest first, laid out like a trade blotter. Each turn has a head (who, which turn,
 * the tile on the right and the company it went to) and under it a row per thing that followed: what (buys, sells,
 * founds), the companies, the money in its own column. A merger is a statement of its own: who took over whom, and per player their bonus and
 * what they did with their shares; the end of the game settles every company the same way. The "since you were away"
 * card (game.ts) keeps the plain sentences of describe.ts.
 */
export function logPanel(v: View, name: NameOf): HTMLElement {
  const turns = turnsOf(v.log);
  let n = 0;
  const items = turns.map((t, i) => {
    const opening = i === 0 && (t.events[0]?.k === 'start' || t.events[0]?.k === 'import');
    if (!opening && !t.final) n++;
    return logTurn(t, opening ? 'opening' : t.final ? 'final' : n, v, name);
  });
  return h('ol', { class: 'log' }, ...items.reverse());
}

function logTurn(t: Turn, no: number | 'opening' | 'final', v: View, name: NameOf): HTMLElement | null {
  const actor = typeof no === 'number' ? t.seat : -1;
  const body = rows(t.events, actor, no === 'final', v, name);
  let head: Child[];
  if (no === 'opening') head = [icon('flag', 15), h('b', null, tr('log.opening'))];
  else if (no === 'final') {
    const over = t.events.find((e) => e.k === 'over');
    head = [icon('crown', 15), h('b', null, tr(over?.k === 'over' && over.reason === 'stuck' ? 'log.overStuck' : 'log.over'))];
  } else {
    const placed = t.events.find((e) => e.k === 'place');
    const grew = t.events.find((e) => e.k === 'grow');
    head = [
      portraitEl(name(t.seat), 'lt-face'),
      h('b', { class: t.seat === v.you ? 'me' : '' }, name(t.seat)),
      h('span', { class: 'lt-no' }, tr('log.turn', { n: no })),
      placed?.k === 'place'
        ? h(
            'span',
            { class: 'lt-placed' },
            h('span', { class: 'tile-tag' }, tileLabel(placed.tile)),
            // The tile went to a company: which, and how big it is now.
            grew?.k === 'grow' ? [h('span', { class: 'lt-to' }, '→'), chainChip(grew.chain), h('span', { class: 'lt-size', title: tr('log.buildings', { n: grew.size }) }, String(grew.size))] : null,
          )
        : h('span', { class: 'lt-none' }, tr('log.noTile')),
    ];
  }
  if (!body.length && typeof no !== 'number') return null;
  return h(
    'li',
    { class: `turn${typeof no === 'number' ? '' : ` ${no}`}${actor >= 0 && actor === v.you ? ' mine' : ''}` },
    h('div', { class: 'lt-head' }, ...head),
    body.length ? h('div', { class: 'lt-body' }, ...body) : null,
  );
}

/** A row: what was done, to what, and the money in its own column; `weight` minor (a detail) or key (what matters). */
const row = (what: string, object: Child, amount: Child = null, weight = ''): HTMLElement =>
  h(
    'div',
    { class: `lt-row${weight ? ` ${weight}` : ''}` },
    h('span', { class: 'lt-verb' }, what),
    h('span', { class: 'lt-what' }, object),
    h('span', { class: 'lt-amt' }, amount),
  );

/** Shares as "2× [O] 1× [L]": a count and the company's letter each, on one line. */
function shares(chains: readonly number[]): HTMLElement {
  const counts = new Map<number, number>();
  for (const c of chains) counts.set(c, (counts.get(c) ?? 0) + 1);
  return h('span', { class: 'lt-shares' }, ...[...counts].map(([c, n]) => h('span', null, `${n}× `, chainChip(c))));
}

/** A line across all columns (the start, a pass, the end). */
const line = (nodes: Child[], weight = ''): HTMLElement => h('div', { class: `lt-row lt-line${weight ? ` ${weight}` : ''}` }, h('span', null, ...nodes));

const SETTLED = new Set(['bonus', 'market', 'cashout']);

function rows(events: readonly Ev[], actor: number, final: boolean, v: View, name: NameOf): HTMLElement[] {
  const out: HTMLElement[] = [];
  for (let i = 0; i < events.length; i++) {
    const e = events[i];
    if (e.k === 'over' || e.k === 'draw' || (actor >= 0 && (e.k === 'place' || e.k === 'noplay' || e.k === 'grow'))) continue; // the head says it
    if (final && SETTLED.has(e.k)) continue; // the settlement below
    if (e.k === 'merge') {
      let end = i + 1;
      while (end < events.length && events[end - 1].k !== 'merged') end++;
      out.push(merger(events.slice(i, end), v, name));
      i = end - 1;
      continue;
    }
    if (e.k === 'found') out.push(row(tr('log.v.found'), chainTag(e.chain), e.bonus ? h('span', { class: 'lt-note' }, tr('log.freeShare')) : null, 'key'));
    else if (e.k === 'buy') out.push(row(tr('log.v.buy'), shares(e.chains), money(e.cost)));
    else if (e.k === 'sell') out.push(row(tr('log.v.sell'), shares(e.chains), money(e.cash)));
    else {
      const nodes = describe(e, name, v.you, actor);
      if (nodes) out.push(line(nodes, e.k === 'end' || e.k === 'resign' ? 'key' : ''));
    }
  }
  if (final) {
    // The end: every company pays its bonuses and buys back its shares, one statement per company.
    const settled = events.filter((e) => SETTLED.has(e.k));
    const chains = [...new Set(settled.map((e) => ('chain' in e ? e.chain : -1)))].filter((c) => c >= 0);
    for (const c of chains) out.push(h('div', { class: 'lt-deal' }, h('div', { class: 'ld-sub' }, chainTag(c)), statement(c, settled, v, name)));
  }
  return out;
}

/** A merger: who took over whom (and how big it is now), then per company taken over its statement. */
function merger(events: readonly Ev[], v: View, name: NameOf): HTMLElement {
  const m = events[0];
  const survivor = events.find((e) => e.k === 'survivor' || e.k === 'merged');
  const merged = events.find((e) => e.k === 'merged');
  const chains = m.k === 'merge' ? m.chains : [];
  const top = survivor && 'chain' in survivor ? survivor.chain : -1;
  const gone = merged?.k === 'merged' ? merged.gone : chains.filter((c) => c !== top);
  const what =
    top >= 0
      ? fill(tr('log.takeover'), { chain: chainTag(top), gone: list(gone.map(chainTag)) })
      : fill(tr('log.between'), { chains: list(chains.map(chainTag)) });
  // In the order they were settled (the largest first).
  const order = [...new Set(events.flatMap((e) => ((e.k === 'bonus' || e.k === 'dispose' || e.k === 'market') && e.chain !== top ? [e.chain] : [])))];
  return h(
    'div',
    { class: 'lt-deal' },
    h(
      'div',
      { class: 'ld-head' },
      h('span', { class: 'ld-label' }, tr('log.v.merger')),
      h('span', { class: 'ld-what' }, ...what),
      merged?.k === 'merged' ? h('span', { class: 'ld-size' }, tr('log.buildings', { n: merged.size })) : null,
    ),
    ...order.flatMap((c) => [order.length > 1 ? h('div', { class: 'ld-sub' }, chainTag(c)) : null, statement(c, events, v, name)]),
  );
}

/**
 * What company `chain` paid out: a row per shareholder (the market too, in a two-player game) with their bonus and
 * what they did with their shares (sold, traded, kept; at the end: sold to the bank).
 */
function statement(chain: number, events: readonly Ev[], v: View, name: NameOf): HTMLElement {
  const holders = new Map<number, { rank: number; bonus: Child; shares: Child[] }>();
  const at = (seat: number) => {
    let r = holders.get(seat);
    if (!r) holders.set(seat, (r = { rank: 9, bonus: null, shares: [] }));
    return r;
  };
  for (const e of events) {
    if (!('chain' in e) || e.chain !== chain) continue;
    if (e.k === 'bonus') {
      const rank = h('small', null, ` ${ordinal(e.rank)}`);
      const r = at(e.seat);
      r.rank = Math.min(r.rank, e.rank);
      r.bonus = e.seat < 0 ? rank : [h('b', { class: 'money' }, money(e.amount)), rank];
    } else if (e.k === 'market') at(-1).shares.push(tr('log.marketHeld', { n: e.n }));
    else if (e.k === 'dispose') {
      const r = at(e.seat);
      if (e.sell) r.shares.push(tr('log.cell.sold', { n: e.sell }), h('small', null, money(e.cash)));
      if (e.trade) r.shares.push(tr('log.cell.traded', { n: e.trade, m: e.trade / 2 }));
      if (e.keep) r.shares.push(tr('log.cell.kept', { n: e.keep }));
    } else if (e.k === 'cashout') at(e.seat).shares.push(tr('log.cell.sold', { n: e.n }), h('small', null, money(e.amount)));
  }
  // The largest shareholder first, then the second, then the rest.
  const ordered = [...holders].sort((a, b) => a[1].rank - b[1].rank);
  return h(
    'div',
    { class: 'ld-table' },
    h('span', { class: 'ld-th' }),
    h('span', { class: 'ld-th num' }, tr('log.col.bonus')),
    h('span', { class: 'ld-th' }, tr('log.col.shares')),
    ...ordered.flatMap(([seat, r]) => [
      seat < 0 ? h('span', { class: 'ld-name muted' }, tr('market')) : h('b', { class: `ld-name${seat === v.you ? ' me' : ''}` }, name(seat)),
      h('span', { class: 'ld-bonus num' }, r.bonus ?? '–'),
      h('span', { class: 'ld-shares' }, ...(r.shares.length ? r.shares.map((s) => (typeof s === 'string' ? h('span', null, s) : s)) : ['–'])),
    ]),
  );
}

/** A text with {placeholders} filled with nodes. */
function fill(text: string, parts: Record<string, Child>): Child[] {
  return text.split(/(\{\w+\})/g).map((piece) => {
    const m = /^\{(\w+)\}$/.exec(piece);
    return m && m[1] in parts ? parts[m[1]] : piece;
  });
}
