import { CHAIN_COUNT, CHAINS, sharePrice } from '../config';
import { chainSizes } from '../core/board';
import type { Ev, View } from '../core/engine';
import { money, tr } from '../i18n';
import { h, moment } from './dom';
import { still } from './fx';
import { portraitEl } from './portrait';
import { sfx } from './sound';

/**
 * What another player did with their shares (bought, sold, and at a merger sold, swapped or kept), as an order ticket
 * that slides out of the top bar under their column of the scoreboard: a line per company, typed in one by one with its
 * share certificates dealt beside it (filled: theirs now; hollow: sold), and the balance counting up. Then it slides
 * back in and their cash counts. Short, one at a time after any scene before it (dom.ts moment); a tap puts it away.
 * With reduced motion it only fades.
 */

export type TradeRow =
  | { k: 'buy' | 'sell'; chain: number; n: number; amount: number | null }
  | { k: 'swap'; chain: number; n: number; to: number }
  | { k: 'keep'; chain: number; n: number };

export interface Trade {
  seat: number;
  rows: TradeRow[];
  /** What it did to their cash: sales minus purchases. */
  cash: number;
  /** What it did to their shares, by company. */
  shares: number[];
}

/**
 * The trades of other players among the new events `fresh` of view `v` (their last events), one per player. Shares sold
 * because someone resigned don't count: nobody chose that.
 */
export function tradesOf(v: View, fresh: readonly Ev[]): Trade[] {
  if (fresh.some((e) => e.k === 'resign')) return [];
  const base = v.log.length - fresh.length;
  const sizes = chainSizes(v.board);
  const bySeat = new Map<number, Trade>();
  const of = (seat: number): Trade => {
    let t = bySeat.get(seat);
    if (!t) bySeat.set(seat, (t = { seat, rows: [], cash: 0, shares: new Array<number>(CHAIN_COUNT).fill(0) }));
    return t;
  };
  /** Shares per company, and what they cost at today's price (null when that doesn't add up to `total`). */
  const lines = (k: 'buy' | 'sell', chains: readonly number[], total: number): TradeRow[] => {
    const counts = new Map<number, number>();
    for (const c of chains) counts.set(c, (counts.get(c) ?? 0) + 1);
    const rows = [...counts].map(([chain, n]) => ({ k, chain, n, amount: n * sharePrice(chain, sizes[chain]) }));
    const known = rows.reduce((sum, r) => sum + r.amount, 0) === total;
    return rows.map((r) => ({ ...r, amount: known ? r.amount : null }));
  };
  fresh.forEach((e, i) => {
    if (e.k !== 'buy' && e.k !== 'sell' && e.k !== 'dispose') return;
    if (e.seat === v.you) return;
    const t = of(e.seat);
    if (e.k === 'buy' || e.k === 'sell') {
      const sign = e.k === 'buy' ? -1 : 1;
      t.rows.push(...lines(e.k, e.chains, e.k === 'buy' ? e.cost : e.cash));
      t.cash += sign * (e.k === 'buy' ? e.cost : e.cash);
      for (const c of e.chains) t.shares[c] -= sign;
      return;
    }
    // A merger: sold at the price before the takeover, swapped two for one into the company that took over, kept.
    let survivor = -1;
    for (let j = base + i; j >= 0 && survivor < 0; j--) {
      const x = v.log[j];
      if (x.k === 'survivor') survivor = x.chain;
    }
    if (e.sell) t.rows.push({ k: 'sell', chain: e.chain, n: e.sell, amount: e.cash });
    if (e.trade && survivor >= 0) t.rows.push({ k: 'swap', chain: e.chain, n: e.trade, to: survivor });
    if (e.keep) t.rows.push({ k: 'keep', chain: e.chain, n: e.keep });
    t.cash += e.cash;
    t.shares[e.chain] -= e.sell + e.trade;
    if (survivor >= 0) t.shares[survivor] += e.trade / 2;
  });
  return [...bySeat.values()].filter((t) => t.rows.length > 0);
}

export interface TradeHooks {
  /** The trader's column in the top bar: the ticket comes out under it. */
  from: () => DOMRect | null;
  /** The bottom of the top bar. */
  top: () => number;
  /** Against the computer it goes quicker (a trade every few seconds). */
  quick?: boolean;
  /** The ticket goes back in: time to count their cash. */
  onFile?: () => void;
  /** It's gone (also when tapped away). */
  onEnd?: () => void;
}

/** How long one line takes to type in, and the pause between lines (ms). */
const LINE = 220;
const STEP = 130;

export function playTrade(trade: Trade, name: string, hooks: TradeHooks): void {
  moment((done) => {
    const calm = still();
    const timers: number[] = [];
    let raf = 0;
    const at = (ms: number, fn: () => void) => timers.push(window.setTimeout(fn, ms));
    const stop = () => {
      for (const t of timers) clearTimeout(t);
      cancelAnimationFrame(raf);
    };

    // A line per company: what, the company, how many at what price, the certificates (filled: theirs now; hollow: sold),
    // and the amount.
    const chips: HTMLElement[][] = [];
    const rows = trade.rows.map((r) => {
      const mark = (chain: number) => h('i', { style: { '--c': CHAINS[chain].color } }, CHAINS[chain].mark);
      const company = r.k === 'swap' ? r.to : r.chain;
      const n = r.k === 'swap' ? r.n / 2 : r.n;
      let qty = `${r.n}`;
      let amount = '';
      if (r.k === 'swap') qty = `${r.n} → ${r.n / 2}`;
      else if (r.k !== 'keep' && r.amount !== null) {
        qty = `${r.n} × ${money(r.amount / r.n)}`;
        amount = `${r.k === 'buy' ? '−' : '+'}${money(r.amount)}`;
      }
      const certs = Array.from({ length: Math.min(n, 6) }, () => h('i', { class: 'tk-chip' }));
      chips.push(certs);
      return h(
        'li',
        { class: `tk-row ${r.k}`, style: { '--c': CHAINS[company].color } },
        h('span', { class: 'tk-side' }, tr(`trade.${r.k}` as 'trade.buy')),
        h(
          'span',
          { class: 'tk-what' },
          h('span', { class: 'tk-co' }, r.k === 'swap' ? [mark(r.chain), h('span', { class: 'tk-arrow', attrs: { 'aria-hidden': 'true' } }, '→')] : null, mark(company), h('b', null, CHAINS[company].name)),
          h('span', { class: 'tk-qty' }, qty),
        ),
        h('span', { class: 'tk-stack', attrs: { 'aria-hidden': 'true' } }, ...certs),
        h('span', { class: 'tk-amt' }, amount),
      );
    });
    const net = h('b', { class: `tk-net${trade.cash < 0 ? ' down' : trade.cash > 0 ? ' up' : ''}` }, money(0));
    const ticket = h(
      'div',
      { class: 'ticket', attrs: { role: 'status', 'aria-live': 'polite' } },
      h('header', { class: 'tk-head' }, portraitEl(name, 'tiny'), h('b', null, name), h('small', null, tr('trade.title'))),
      h('ul', { class: 'tk-rows' }, ...rows),
      trade.rows.some((r) => r.k === 'buy' || r.k === 'sell') ? h('footer', { class: 'tk-total' }, h('span', null, tr('trade.net')), net) : null,
    );
    // The slot hides the ticket while it's still "in" the top bar; its padding leaves room for the shadow.
    const slot = h('div', { class: 'ticket-slot' }, ticket);
    document.body.append(slot);
    const place = () => {
      const width = ticket.offsetWidth;
      const pod = hooks.from();
      const middle = pod ? pod.left + pod.width / 2 : innerWidth / 2;
      const left = Math.max(12, Math.min(innerWidth - 12 - width, middle - width / 2));
      slot.style.left = `${left - 24}px`;
      slot.style.top = `${hooks.top()}px`;
    };
    place();

    const go = (el: Element, frames: Keyframe[], duration: number, delay: number, easing = 'cubic-bezier(.2,.8,.2,1)') =>
      el.animate(frames, { duration, delay, easing, fill: 'both' });
    const slideIn = calm ? [{ opacity: 0 }, { opacity: 1 }] : [{ transform: 'translateY(-104%)' }, { transform: 'none' }];
    const slideOut = calm ? [{ opacity: 1 }, { opacity: 0 }] : [{ transform: 'none' }, { transform: 'translateY(-104%)' }];
    go(ticket, slideIn, calm ? 200 : 380, 0);

    // The lines type in one by one, their certificates are dealt, then the balance counts.
    const first = calm ? 0 : 220;
    rows.forEach((row, i) => {
      const delay = first + i * STEP;
      if (calm) return;
      go(row, [{ clipPath: 'inset(0 100% 0 0)', opacity: 0.4 }, { clipPath: 'inset(0 0 0 0)', opacity: 1 }], LINE, delay, 'cubic-bezier(.4,0,.2,1)');
      chips[i].forEach((chip, j) =>
        go(chip, [{ transform: 'translateY(-7px) scale(.6)', opacity: 0 }, { transform: 'none', opacity: 1 }], 240, delay + 120 + j * 55, 'cubic-bezier(.3,1.3,.5,1)'),
      );
      at(delay, () => sfx('tick'));
    });
    const totalAt = first + rows.length * STEP + 60;
    at(totalAt, () => {
      const start = performance.now();
      const count = (now: number) => {
        const k = calm ? 1 : Math.min(1, (now - start) / 420);
        const value = Math.round((trade.cash * (1 - (1 - k) ** 3)) / 100) * 100;
        net.textContent = `${value < 0 ? '−' : value > 0 ? '+' : ''}${money(Math.abs(value))}`;
        if (k < 1) raf = requestAnimationFrame(count);
      };
      count(start);
    });

    let leaving = false;
    const leave = () => {
      if (leaving) return;
      leaving = true;
      stop();
      net.textContent = `${trade.cash < 0 ? '−' : trade.cash > 0 ? '+' : ''}${money(Math.abs(trade.cash))}`;
      go(ticket, slideOut, calm ? 200 : 300, 0, 'cubic-bezier(.6,0,.8,.4)');
      hooks.onFile?.();
      if (trade.cash) sfx(trade.cash > 0 ? 'coin' : 'spend');
      window.setTimeout(
        () => {
          slot.remove();
          hooks.onEnd?.();
          done();
        },
        calm ? 200 : 300,
      );
    };
    ticket.addEventListener('click', leave);
    // Long enough to read: a bit longer for every line.
    at(totalAt + (hooks.quick ? 500 + rows.length * 200 : 1100 + rows.length * 350), leave);

    return () => {
      stop();
      slot.remove();
    };
  });
}
