import { CHAINS, RULES, sharePrice } from '../config';
import { tileLabel } from '../core/board';
import type { View } from '../core/engine';
import { money, ordinal, tr } from '../i18n';
import { ACCENT, type Frame, heading, playFrame, slideIn } from './cinematic';
import type { NameOf } from './describe';
import { chainTag } from './describe';
import { h, icon } from './dom';
import { confetti, still } from './fx';
import { portraitEl } from './portrait';
import { sfx } from './sound';

/**
 * The two bookends of a game, in the scenes' frame (cinematic.ts), with the players side by side as columns.
 *
 * The opening: everyone draws a tile, the tiles turn over one by one, and the one closest to 1A starts.
 *
 * The closing bell: the end is settled company by company, smallest first, and you see it happen: per company the
 * bonuses and then the shares sold land in the players' columns. Each column is a bar that grows by a block in that
 * company's colour (on top of the cash they had), with its amount counting along, so you see the scores being worked
 * out, not just the outcome. Then the places, and the columns move into their order. The first tap fast-forwards to the
 * standings, the next one closes.
 */

export interface Opening {
  players: { seat: number; name: string; tile: number }[];
  first: number;
  you: number;
}

/** The draw for who starts, from the log. */
export function openingOf(v: View, name: NameOf): Opening | null {
  const players = v.log.flatMap((e) => (e.k === 'start' ? [{ seat: e.seat, name: name(e.seat), tile: e.tile }] : []));
  const first = v.log.find((e) => e.k === 'first');
  return players.length && first?.k === 'first' ? { players, first: first.seat, you: v.you } : null;
}

/** What one company paid one player at the end: a bonus (`rank` 1 or 2, 0 both) or `n` shares sold. */
interface Payment {
  seat: number;
  amount: number;
  kind: 'bonus' | 'sold';
  rank: number;
  n: number;
}

export interface Finale {
  reason: 'declared' | 'stuck' | 'resign';
  /** Who ended the game, or resigned ('' when nobody could play). */
  by: string;
  you: number;
  /** In seat order: cash before the end was settled, after it, and the place. */
  players: { seat: number; name: string; start: number; cash: number; place: number; out: boolean }[];
  /** Per company, smallest first. */
  steps: { chain: number; size: number; pays: Payment[] }[];
}

/** How the end was settled, from the log of a game that's over. */
export function finaleOf(v: View, name: NameOf): Finale | null {
  const last = v.log.length - 1;
  const over = v.log[last];
  if (v.phase !== 'over' || over?.k !== 'over' || !v.result) return null;
  // The settling: the bonuses and the shares sold just before the end.
  let from = last;
  while (from > 0 && ['bonus', 'market', 'cashout'].includes(v.log[from - 1].k)) from--;
  const settled = v.log.slice(from, last);
  const sizes = new Array<number>(CHAINS.length).fill(0);
  for (const c of v.board) if (c >= 0 && c < CHAINS.length) sizes[c]++;
  const steps: Finale['steps'] = [];
  for (let c = 0; c < CHAINS.length; c++) {
    const minor = settled.some((e) => e.k === 'bonus' && e.chain === c && e.rank === 2);
    const pays: Payment[] = [];
    for (const e of settled) {
      if (e.k === 'bonus' && e.chain === c && e.seat >= 0) pays.push({ seat: e.seat, amount: e.amount, kind: 'bonus', rank: minor ? e.rank : 0, n: 0 });
      if (e.k === 'cashout' && e.chain === c) pays.push({ seat: e.seat, amount: e.amount, kind: 'sold', rank: 0, n: e.n });
    }
    if (pays.length) steps.push({ chain: c, size: sizes[c], pays });
  }
  steps.sort((a, b) => a.size - b.size || a.chain - b.chain);
  const got = new Map<number, number>();
  for (const s of steps) for (const p of s.pays) got.set(p.seat, (got.get(p.seat) ?? 0) + p.amount);
  const players = v.result
    .map((r) => ({ seat: r.seat, name: name(r.seat), start: r.cash - (got.get(r.seat) ?? 0), cash: r.cash, place: r.place, out: v.resigned.includes(r.seat) }))
    .sort((a, b) => a.seat - b.seat);
  let by = '';
  const before = v.log.slice(0, from);
  if (over.reason === 'declared') {
    const end = [...before].reverse().find((e) => e.k === 'end');
    if (end?.k === 'end') by = name(end.seat);
  } else if (over.reason === 'resign') {
    const resign = [...before].reverse().find((e) => e.k === 'resign');
    if (resign?.k === 'resign') by = name(resign.seat);
  }
  return { reason: over.reason, by, you: v.you, players, steps };
}

/** The count running in each amount: a newer one (or setting the amount) stops the one before. */
const counting = new WeakMap<HTMLElement, number>();

/** A number counting from `from` to `to` in `el` (in whole hundreds, like the scoreboard). */
function countUp(el: HTMLElement, from: number, to: number, ms = 650): void {
  const run = (counting.get(el) ?? 0) + 1;
  counting.set(el, run);
  const start = performance.now();
  const step = (now: number) => {
    const k = Math.min(1, (now - start) / ms);
    const eased = 1 - (1 - k) ** 3;
    if (counting.get(el) !== run) return;
    el.textContent = money(k < 1 ? Math.round((from + (to - from) * eased) / 100) * 100 : to);
    if (k < 1 && el.isConnected) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

/** Set an amount at once (stopping a count in it). */
function setAmount(el: HTMLElement, amount: number): void {
  counting.set(el, (counting.get(el) ?? 0) + 1);
  el.textContent = money(amount);
}

/** A player's column: who, and under it what the scene puts there. */
function column(seat: number, who: string, you: number, i: number): HTMLElement {
  return h(
    'div',
    { class: `fb-col${seat === you ? ' me' : ''}`, style: { '--i': String(i) } },
    h('div', { class: 'fb-who' }, portraitEl(who, 'fb-face'), h('b', null, who)),
  );
}

export interface OpeningHooks {
  top: () => number;
  onEnd?: () => void;
}

export function playOpening(o: Opening, hooks: OpeningHooks): void {
  if (still()) return hooks.onEnd?.();
  playFrame('opening', ACCENT, { top: hooks.top, onEnd: hooks.onEnd }, (f) => {
    const rule = h('div', { class: 'cine-note' }, tr('cine.openRule'));
    const tiles = new Map<number, HTMLElement>();
    const cols = o.players.map((p, i) => {
      const col = column(p.seat, p.name, o.you, i);
      const tile = h('div', { class: 'op-tile' }, h('span', { class: 'back' }), h('span', { class: 'face' }, tileLabel(p.tile)));
      tiles.set(p.seat, tile);
      col.prepend(h('div', { class: 'fb-place' }, tr('cine.starts')), tile);
      col.append(h('span', { class: 'fb-cash' }, money(RULES.startCash)));
      return col;
    });
    const first = o.players.find((p) => p.seat === o.first)!;
    const sub = h('div', { class: 'cine-sub' }, tr('cine.first', { name: first.name, tile: tileLabel(first.tile) }));
    f.band.append(heading(f, tr('cine.open')), rule, h('div', { class: `cine-stage fb-cols n${cols.length}` }, ...cols), sub);
    f.go(rule, [{ opacity: 0 }, { opacity: 1 }], 400, 650);
    cols.forEach((col, i) => f.go(col, [{ transform: 'translateY(40px)', opacity: 0 }, { transform: 'none', opacity: 1 }], 480, 600 + i * 110));
    // The tiles turn over one by one; then the one closest to 1A steps forward.
    const flipAt = 1300 + cols.length * 110;
    o.players.forEach((p, i) => {
      const tile = tiles.get(p.seat)!;
      f.at(flipAt + i * 280, () => {
        tile.classList.add('open');
        sfx('tick');
      });
    });
    const pickAt = flipAt + o.players.length * 280 + 350;
    f.at(pickAt, () => {
      cols.forEach((col, i) => col.classList.add(o.players[i].seat === o.first ? 'lead' : 'dim'));
      sfx('turn');
    });
    slideIn(f, sub, pickAt + 150, true);
    f.at(pickAt + 2600, () => f.leave());
  });
}

export interface FinaleHooks {
  top: () => number;
  /** A player got `amount` in the scene: the scoreboard can count it now. */
  onCash?: (seat: number, amount: number) => void;
  /** The standings are up (also when fast-forwarded to them). */
  onStandings?: () => void;
  onEnd?: () => void;
}

/** How long each company takes to settle (ms): quicker when there are many. */
const stepMs = (n: number) => (n > 5 ? 1150 : 1350);

export function playFinale(fin: Finale, hooks: FinaleHooks): void {
  if (still()) return hooks.onEnd?.();
  playFrame('finale', ACCENT, { top: hooks.top, onEnd: hooks.onEnd }, (f) => finale(f, fin, hooks));
}

function finale(f: Frame, fin: Finale, hooks: FinaleHooks): void {
  const top = Math.max(1, ...fin.players.map((p) => p.cash));
  const pct = (amount: number) => `${(Math.max(0, amount) / top) * 100}%`;
  interface Col {
    el: HTMLElement;
    bar: HTMLElement;
    track: HTMLElement;
    cash: HTMLElement;
    place: HTMLElement;
    shown: number;
    /** The label floating over the bar, if any. */
    pill: HTMLElement | null;
    /** The block of each company in the bar. */
    blocks: Map<number, { el: HTMLElement; amount: number }>;
  }
  const cols = new Map<number, Col>();
  fin.players.forEach((p, i) => {
    const el = column(p.seat, p.name, fin.you, i);
    if (p.out) el.classList.add('out');
    const base = h('i', { class: 'fb-block base' });
    const bar = h('div', { class: 'fb-bar' }, base);
    const track = h('div', { class: 'fb-track' }, bar);
    const cash = h('span', { class: 'fb-cash' }, money(0));
    const place = h('div', { class: 'fb-place' }, '');
    el.prepend(place, track, cash);
    cols.set(p.seat, { el, bar, track, cash, place, shown: 0, pill: null, blocks: new Map([[-1, { el: base, amount: p.start }]]) });
  });
  const now = h('div', { class: 'fb-now' });
  const why =
    fin.reason === 'declared' && fin.by ? tr('cine.bellBy', { name: fin.by }) : fin.reason === 'resign' && fin.by ? tr('cine.resigned', { name: fin.by }) : tr('log.overStuck');
  const sub = h('div', { class: 'cine-note' }, why);
  const board = h('div', { class: `cine-stage fb-cols bars n${cols.size}` }, ...[...cols.values()].map((c) => c.el));
  f.band.append(heading(f, tr('cine.final')), sub, now, board);
  f.hint.textContent = tr('cine.ffwd');

  /** Show `amount` more in a player's column: its block for `chain` grows, the amount counts, a label floats up. */
  const credit = (seat: number, chain: number, amount: number, label: string | null, quick = false) => {
    const col = cols.get(seat);
    if (!col || !amount) return;
    let block = col.blocks.get(chain);
    if (!block) {
      block = { el: h('i', { class: 'fb-block', style: { '--c': chain >= 0 ? CHAINS[chain].color : '' } }), amount: 0 };
      col.blocks.set(chain, block);
      col.bar.append(block.el);
    }
    block.amount += amount;
    block.el.style.height = pct(block.amount);
    const from = col.shown;
    col.shown += amount;
    if (quick) setAmount(col.cash, col.shown);
    else countUp(col.cash, from, col.shown);
    if (chain >= 0) hooks.onCash?.(seat, amount);
    if (!label || quick) return;
    const total = [...col.blocks.values()].reduce((sum, b) => sum + b.amount, 0);
    const tag = h('div', { class: 'fb-pill', style: { bottom: pct(total) } }, h('b', null, `+${money(amount)}`), h('small', null, label));
    // A label still floating there (the bonus, when the shares sold come in) makes way.
    const prev = col.pill;
    if (prev) prev.animate([{ opacity: 0 }], { duration: 150, fill: 'forwards' }).finished.then(() => prev.remove(), () => prev.remove());
    col.pill = tag;
    col.track.append(tag);
    tag.animate(
      [
        { transform: 'translate(-50%, 14px) scale(.7)', opacity: 0 },
        { transform: 'translate(-50%, -2px) scale(1.06)', opacity: 1, offset: 0.15 },
        { transform: 'translate(-50%, -4px)', opacity: 1, offset: 0.75 },
        { transform: 'translate(-50%, -18px)', opacity: 0 },
      ],
      { duration: 1300, easing: 'ease-out', fill: 'both' },
    ).finished.then(
      () => tag.remove(),
      () => tag.remove(),
    );
  };

  /** The company being settled, over the columns. */
  const showNow = (chain: number, size: number) => {
    const el = h(
      'div',
      { class: 'fb-company' },
      chainTag(chain),
      h('span', null, tr('co.size', { n: size })),
      h('span', null, tr('cine.perShare', { price: money(sharePrice(chain, size)) })),
    );
    now.replaceChildren(el);
    f.go(el, [{ transform: 'translateY(10px)', opacity: 0 }, { transform: 'none', opacity: 1 }], 320, 0);
  };

  // Once the standings are up (also when fast-forwarded to them) what was still to come is shown already.
  let standing = false;
  const until = (ms: number, fn: () => void) => f.at(ms, () => standing || fn());

  // The columns come in with the cash everyone had; their bars grow to it.
  fin.players.forEach((p, i) => {
    const col = cols.get(p.seat)!;
    f.go(col.el, [{ transform: 'translateY(40px)', opacity: 0 }, { transform: 'none', opacity: 1 }], 480, 550 + i * 90);
    until(800 + i * 90, () => {
      col.blocks.get(-1)!.el.style.height = pct(p.start);
      countUp(col.cash, 0, p.start, 700);
      col.shown = p.start;
    });
  });
  f.go(sub, [{ opacity: 0 }, { opacity: 1 }], 400, 650);
  // The closing bell rings three times.
  [500, 850, 1200].forEach((ms) => f.at(ms, () => sfx('bell')));

  const paid = new Set<Payment>();
  const label = (p: Payment) =>
    p.kind === 'sold' ? tr('log.cell.sold', { n: p.n }) : p.rank === 0 ? tr('cine.bonusBoth') : tr(p.rank === 1 ? 'cine.bonusMajor' : 'cine.bonusMinor');
  const settle = (pays: Payment[], chain: number, quick = false) => {
    for (const p of pays) {
      if (paid.has(p)) continue;
      paid.add(p);
      credit(p.seat, chain, p.amount, label(p), quick);
    }
  };
  const step = stepMs(fin.steps.length);
  const first = 1500 + fin.players.length * 90;
  fin.steps.forEach((s, i) => {
    const t = first + i * step;
    until(t, () => {
      showNow(s.chain, s.size);
      sfx('tick');
    });
    const bonuses = s.pays.filter((p) => p.kind === 'bonus');
    const sold = s.pays.filter((p) => p.kind === 'sold');
    if (bonuses.length)
      until(t + 250, () => {
        settle(bonuses, s.chain);
        sfx('coin');
      });
    if (sold.length)
      until(t + (bonuses.length ? 700 : 250), () => {
        settle(sold, s.chain);
        sfx('coin');
      });
  });

  /** The standings: the places from last to first, the winners lit, the columns into their order. */
  const standings = () => {
    if (standing) return;
    standing = true;
    hooks.onStandings?.();
    // Whatever wasn't shown yet (fast-forwarded) lands at once.
    for (const p of fin.players) {
      const col = cols.get(p.seat)!;
      if (col.shown === 0 && p.start) {
        col.blocks.get(-1)!.el.style.height = pct(p.start);
        col.shown = p.start;
      }
    }
    for (const s of fin.steps) settle(s.pays, s.chain, true);
    for (const p of fin.players) setAmount(cols.get(p.seat)!.cash, p.cash);
    const title = h('div', { class: 'fb-company' }, icon('crown', 18), tr('cine.standing'));
    now.replaceChildren(title);
    f.go(title, [{ transform: 'translateY(10px)', opacity: 0 }, { transform: 'none', opacity: 1 }], 320, 0);
    f.hint.textContent = tr('cine.close');
    f.tap = () => f.leave();
    const order = [...fin.players].sort((a, b) => b.place - a.place || b.seat - a.seat);
    order.forEach((p, i) => {
      f.at(300 + i * 260, () => {
        const col = cols.get(p.seat)!;
        col.place.textContent = ordinal(p.place);
        col.el.classList.add('placed', `p${Math.min(p.place, 3)}`);
        sfx(p.place === 1 ? 'found' : 'tick');
      });
    });
    const crown = 300 + order.length * 260 + 150;
    f.at(crown, () => {
      const won = fin.players.filter((p) => p.place === 1);
      for (const p of fin.players) cols.get(p.seat)!.el.classList.add(p.place === 1 ? 'won' : 'dim');
      sfx(won.some((p) => p.seat === fin.you) ? 'win' : 'turn');
      for (const p of won) confetti(cols.get(p.seat)!.el.getBoundingClientRect(), [ACCENT, '#ffffff', ...CHAINS.map((c) => c.color)], 50);
    });
    // The columns move into their order (first on the left).
    f.at(crown + 700, () => {
      const ranked = [...fin.players].sort((a, b) => a.place - b.place || a.seat - b.seat).map((p) => cols.get(p.seat)!.el);
      const before = new Map(ranked.map((el) => [el, el.getBoundingClientRect().left]));
      board.append(...ranked);
      for (const el of ranked) {
        const dx = before.get(el)! - el.getBoundingClientRect().left;
        if (dx) el.animate([{ transform: `translateX(${dx}px)` }, { transform: 'none' }], { duration: 650, easing: 'cubic-bezier(.3,.8,.3,1)' });
      }
    });
    f.at(crown + 5200, () => f.leave());
  };
  f.at(first + fin.steps.length * step + 300, standings);
  f.tap = () => standings();
}
