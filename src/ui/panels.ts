import { CHAIN_COUNT, CHAINS, LOOSE, RULES, sharePrice } from '../config';
import { adjacentChains, chainSizes, classify, neighbors, tileLabel } from '../core/board';
import { type Action, type View, canEnd, mine, viewActor, viewBank } from '../core/engine';
import { ago, money, ordinal, tr } from '../i18n';
import type { GameDetail } from '../net/protocol';
import { buildingIcon } from './buildings';
import { portraitEl } from './portrait';
import { type NameOf, chainTag } from './describe';
import { type Child, h, icon, rich } from './dom';

/** What the action panel needs from the game screen. */
export interface PanelCtx {
  d: GameDetail;
  v: View;
  name: NameOf;
  online: boolean;
  /**
   * Two phones without a network: the other phone is connected ('ok'), out of reach ('away'; 'denied' when iOS doesn't
   * let this one search), or the two games differ.
   */
  link?: 'ok' | 'away' | 'denied' | 'apart';
  /** What to show for 'denied'. */
  denied?: () => HTMLElement;
  busy: boolean;
  selected: number;
  select(tile: number): void;
  /** Shares to buy and to sell back to the bank this turn, one company index per share. */
  cart: number[];
  sales: number[];
  setCart(cart: number[], sales: number[]): void;
  sell: number;
  trade: number;
  setDispose(sell: number, trade: number): void;
  endAfter: boolean;
  setEndAfter(on: boolean): void;
  act(action: Action): void;
  nudge(): void;
  again(): void;
}

/** Seconds since the last move before "Remind" shows. */
const NUDGE_AFTER = 30 * 60;

/** Whether you may remind the player whose turn it is (the server allows one per 6 hours per game). */
export const canNudge = (d: GameDetail): boolean => Date.now() / 1000 - d.updated >= NUDGE_AFTER;

/** Tiles sorted as players sort them: by number, then letter. */
export const sortTiles = (tiles: readonly number[]): number[] => tiles.slice().sort((a, b) => (a % 12) - (b % 12) || a - b);

/** What placing `tile` would do, in words, and the colour the board preview should show (-1 none, 99 new company). */
export function previewOf(v: View, tile: number): { text: Child[]; color: number } {
  const kind = classify(v.board, tile);
  const label = tileLabel(tile);
  const sizes = chainSizes(v.board);
  const near = adjacentChains(v.board, tile);
  switch (kind) {
    case 'found':
      return { text: rich(tr('preview.found', { tile: label })), color: 99 };
    case 'grow':
      return { text: fillTag(tr('preview.grow', { tile: label, n: sizes[near[0]] + 1 + looseGroup(v.board, tile) }), near[0]), color: near[0] };
    case 'merge': {
      const top = Math.max(...near.map((c) => sizes[c]));
      const largest = near.filter((c) => sizes[c] === top);
      if (largest.length > 1) return { text: rich(tr('preview.mergeTie', { tile: label, chains: near.map((c) => CHAINS[c].name).join(', ') })), color: largest[0] };
      const others = near.filter((c) => c !== largest[0]).map((c) => CHAINS[c].name);
      return { text: rich(tr('preview.merge', { tile: label, chain: CHAINS[largest[0]].name, others: others.join(', ') })), color: largest[0] };
    }
    case 'blocked':
      return { text: rich(tr('preview.blocked', { tile: label })), color: -1 };
    case 'dead':
      return { text: rich(tr('preview.dead', { tile: label })), color: -1 };
    default:
      return { text: rich(tr('preview.single', { tile: label })), color: -1 };
  }
}

function fillTag(text: string, chain: number): Child[] {
  return text.split('{chain}').flatMap((part, i) => (i ? [chainTag(chain), ...rich(part)] : rich(part)));
}

/** Loose buildings that `tile` would pull into a company (not counting itself). */
function looseGroup(board: readonly number[], tile: number): number {
  const seen = new Set<number>([tile]);
  const todo = [tile];
  let n = 0;
  while (todo.length) {
    for (const x of neighbors(todo.pop()!)) {
      if (!seen.has(x) && board[x] === LOOSE) {
        seen.add(x);
        todo.push(x);
        n++;
      }
    }
  }
  return n;
}

/** The panel under the board: what you can do now, or who you're waiting for. */
export function actionPanel(c: PanelCtx): HTMLElement {
  const { v } = c;
  if (v.phase === 'over') return overPanel(c);
  if (viewActor(v) !== v.you) return waitPanel(c);
  switch (v.phase) {
    case 'place':
      return placePanel(c);
    case 'found':
      return foundPanel(c);
    case 'survivor':
      return choosePanel(c, tr('survivor.title'), tr('survivor.text'), largestOf(v, v.merge!.chains), (chain) => ({ t: 'survivor', chain }));
    case 'order':
      return choosePanel(c, tr('order.title'), tr('order.text'), largestOf(v, v.merge!.defunct), (chain) => ({ t: 'order', chain }));
    case 'dispose':
      return disposePanel(c);
    case 'buy':
      return buyPanel(c);
  }
}

function largestOf(v: View, list: number[]): number[] {
  const sizes = chainSizes(v.board);
  const top = Math.max(...list.map((x) => sizes[x]));
  return list.filter((x) => sizes[x] === top);
}

const panel = (phase: string, title: Child, ...body: Child[]) => h('section', { class: `action ph-${phase}` }, h('h3', null, title), ...body);

function placePanel(c: PanelCtx): HTMLElement {
  const { v } = c;
  const end = canEnd(v.board);
  const sel = c.selected;
  const playableTile = sel >= 0 && ['single', 'found', 'grow', 'merge'].includes(classify(v.board, sel));
  return panel(
    'place',
    tr('place.title'),
    sel >= 0
      ? h('p', { class: 'preview-text' }, ...previewOf(v, sel).text)
      : h('p', { class: 'hint' }, tr('place.hint')),
    h(
      'div',
      { class: 'row' },
      sel >= 0 ? h('button', { class: 'btn ghost', onclick: () => c.select(-1) }, tr('cancel')) : null,
      sel >= 0 && playableTile
        ? h('button', { class: 'btn primary grow', disabled: c.busy, onclick: () => c.act({ t: 'place', tile: sel }) }, tr('place.do', { tile: tileLabel(sel) }))
        : null,
    ),
    end ? endBox(c, true) : null,
  );
}

/** The game may end: a button (place phase) or a switch for after buying. */
function endBox(c: PanelCtx, now: boolean): HTMLElement {
  return h(
    'div',
    { class: 'end-box' },
    h('p', null, icon('flag', 16), ' ', tr('end.can')),
    now
      ? h('button', { class: 'btn outline', disabled: c.busy, onclick: () => c.act({ t: 'end' }) }, tr('end.now'))
      : h(
          'label',
          { class: 'switch' },
          h('input', { type: 'checkbox', checked: c.endAfter, onchange: (e: Event) => c.setEndAfter((e.target as HTMLInputElement).checked) }),
          h('span', null, tr('end.after')),
        ),
  );
}

function foundPanel(c: PanelCtx): HTMLElement {
  const { v } = c;
  const sizes = chainSizes(v.board);
  const size = 1 + looseGroup(v.board, v.pending);
  const free = Array.from({ length: CHAIN_COUNT }, (_, x) => x).filter((x) => sizes[x] === 0);
  return panel(
    'found',
    tr('found.title'),
    h('p', { class: 'hint' }, tr('found.text', { n: size })),
    h(
      'div',
      { class: 'chain-cards' },
      ...free.map((x, i) =>
        h(
          'button',
          { class: 'chain-card', style: { '--c': CHAINS[x].color, '--n': String(i) }, disabled: c.busy, onclick: () => c.act({ t: 'found', chain: x }) },
          companyPic(x),
          h('span', { class: 'cc-name' }, CHAINS[x].name),
          h('span', { class: 'cc-sub' }, tr(`tier.${CHAINS[x].tier}` as 'tier.0'), ' · ', money(sharePrice(x, size))),
          mine(v).shares[x] ? h('span', { class: 'cc-own' }, tr('found.own', { n: mine(v).shares[x] })) : null,
          h('span', { class: 'cc-go' }, tr('found.pick')),
        ),
      ),
    ),
  );
}

/** A company's building with its letter, on the cards you choose a company with. */
const companyPic = (chain: number): HTMLElement =>
  h('span', { class: 'cc-pic' }, buildingIcon(chain, { hq: 1, seed: chain }), h('span', { class: 'cc-letter' }, CHAINS[chain].mark));

function choosePanel(c: PanelCtx, title: string, text: string, options: number[], action: (chain: number) => Action): HTMLElement {
  const sizes = chainSizes(c.v.board);
  return panel(
    'choose',
    title,
    h('p', { class: 'hint' }, text),
    h(
      'div',
      { class: 'chain-cards' },
      ...options.map((x, i) =>
        h(
          'button',
          { class: 'chain-card', style: { '--c': CHAINS[x].color, '--n': String(i) }, disabled: c.busy, onclick: () => c.act(action(x)) },
          companyPic(x),
          h('span', { class: 'cc-name' }, CHAINS[x].name),
          h('span', { class: 'cc-sub' }, tr('co.size', { n: sizes[x] }), ' · ', tr('co.mine', { n: mine(c.v).shares[x] })),
          h('span', { class: 'cc-go' }, tr('choose.pick')),
        ),
      ),
    ),
  );
}

function disposePanel(c: PanelCtx): HTMLElement {
  const { v } = c;
  const m = v.merge!;
  const sizes = chainSizes(v.board);
  const held = mine(v).shares[m.current];
  const price = sharePrice(m.current, sizes[m.current]);
  const bank = viewBank(v, m.survivor);
  const maxTrade = Math.min(Math.floor(held / 2) * 2, bank * 2);
  const sell = Math.min(c.sell, held);
  const trade = Math.min(c.trade, maxTrade, Math.floor((held - sell) / 2) * 2);
  const keep = held - sell - trade;
  // The bonuses just paid for this company.
  const lastMerge = v.log.map((e) => e.k).lastIndexOf('merge');
  const bonuses = v.log.slice(lastMerge).filter((e) => e.k === 'bonus' && e.chain === m.current);
  const stepper = (label: Child, value: number, max: number, step: number, set: (n: number) => void, note: Child) =>
    h(
      'div',
      { class: 'stepper' },
      h('div', { class: 'st-label' }, label, h('small', null, note)),
      h(
        'div',
        { class: 'st-ctl' },
        h('button', { class: 'icon-btn', disabled: value <= 0, onclick: () => set(Math.max(0, value - step)), attrs: { 'aria-label': '−' } }, icon('minus', 16)),
        h('output', null, String(value)),
        h('button', { class: 'icon-btn', disabled: value + step > max, onclick: () => set(value + step), attrs: { 'aria-label': '+' } }, icon('plus', 16)),
      ),
    );
  return panel(
    'dispose',
    h('span', null, ...fillTwo(tr('dispose.title'), m.survivor, m.current)),
    bonuses.length
      ? h(
          'ul',
          { class: 'bonus-list' },
          ...bonuses.map((e) =>
            e.k === 'bonus' ? h('li', null, e.seat < 0 ? tr('market') : c.name(e.seat), ': ', h('b', { class: 'money' }, money(e.amount)), e.seat < 0 ? ` (${tr('market.keeps')})` : '') : null,
          ),
        )
      : null,
    h('p', { class: 'hint' }, tr('dispose.text', { n: held, chain: CHAINS[m.current].name })),
    stepper(tr('dispose.sell'), sell, held - trade, 1, (n) => c.setDispose(n, trade), money(price)),
    stepper(tr('dispose.trade'), trade, Math.min(maxTrade, held - sell), 2, (n) => c.setDispose(sell, n), tr('dispose.tradeNote', { n: bank, chain: CHAINS[m.survivor].name })),
    h('div', { class: 'stepper static' }, h('div', { class: 'st-label' }, tr('dispose.keep'), h('small', null, tr('dispose.keepNote'))), h('output', null, String(keep))),
    h(
      'div',
      { class: 'row' },
      h('button', { class: 'btn ghost small', onclick: () => c.setDispose(held, 0) }, tr('dispose.allSell')),
      maxTrade > 0 ? h('button', { class: 'btn ghost small', onclick: () => c.setDispose(0, maxTrade) }, tr('dispose.maxTrade')) : null,
      h('button', { class: 'btn ghost small', onclick: () => c.setDispose(0, 0) }, tr('dispose.allKeep')),
    ),
    h('p', { class: 'sum' }, tr('dispose.sum', { cash: money(sell * price), m: trade / 2, chain: CHAINS[m.survivor].name })),
    h('button', { class: 'btn primary wide', disabled: c.busy, onclick: () => c.act({ t: 'dispose', sell, trade }) }, tr('confirm')),
  );
}

/** "{a} neemt {b} over" with both company tags. */
function fillTwo(text: string, a: number, b: number): Child[] {
  return text.split(/(\{a\}|\{b\})/g).map((p) => (p === '{a}' ? chainTag(a) : p === '{b}' ? chainTag(b) : p));
}

function buyPanel(c: PanelCtx): HTMLElement {
  const { v } = c;
  const sizes = chainSizes(v.board);
  const held = mine(v).shares;
  const cash = mine(v).cash;
  const count = (list: number[], x: number) => list.filter((y) => y === x).length;
  const cost = c.cart.reduce((sum, x) => sum + sharePrice(x, sizes[x]), 0);
  const income = c.sales.reduce((sum, x) => sum + sharePrice(x, sizes[x]), 0);
  const active = Array.from({ length: CHAIN_COUNT }, (_, x) => x).filter((x) => sizes[x] > 0);
  const end = canEnd(v.board);
  const rows = active.map((x) => {
    const price = sharePrice(x, sizes[x]);
    const bought = count(c.cart, x);
    const sold = count(c.sales, x);
    const n = bought - sold;
    // One stepper per company, below zero is selling: − takes back a share you'd buy, or else sells one of yours; +
    // takes back a sale (as long as what you buy stays paid for), or else buys one.
    const canLess = bought > 0 || sold < held[x];
    const canMore = sold > 0 ? cost <= cash + income - price : c.cart.length < RULES.maxBuy && bought < viewBank(v, x) && cost + price <= cash + income;
    const less = () => (bought > 0 ? c.setCart(removeOne(c.cart, x), c.sales) : c.setCart(c.cart, [...c.sales, x]));
    const more = () => (sold > 0 ? c.setCart(c.cart, removeOne(c.sales, x)) : c.setCart([...c.cart, x], c.sales));
    return h(
      'div',
      { class: `buy-row${n < 0 ? ' selling' : ''}`, style: { '--c': CHAINS[x].color } },
      chainTag(x),
      h('span', { class: 'br-price' }, money(price)),
      h('span', { class: 'br-bank' }, tr('co.bank', { n: viewBank(v, x) - n }), held[x] + n > 0 || held[x] > 0 ? ` · ${tr('co.mine', { n: held[x] + n })}` : ''),
      h(
        'div',
        { class: 'st-ctl' },
        h('button', { class: 'icon-btn', disabled: !canLess, onclick: less, attrs: { 'aria-label': '−' } }, icon('minus', 16)),
        h('output', null, n < 0 ? `−${-n}` : String(n)),
        h('button', { class: 'icon-btn', disabled: !canMore, onclick: more, attrs: { 'aria-label': '+' } }, icon('plus', 16)),
      ),
    );
  });
  const ending = c.endAfter && end;
  const s = c.sales.length;
  const label = s
    ? c.cart.length
      ? tr(ending ? 'buy.sellBuyEnd' : 'buy.sellBuy', { s, n: c.cart.length })
      : tr(ending ? 'buy.sellEnd' : 'buy.sell', { s, cash: money(income) })
    : c.cart.length
      ? tr(ending ? 'buy.doEnd' : 'buy.do', { n: c.cart.length, cost: money(cost) })
      : tr(ending ? 'buy.noneEnd' : 'buy.none');
  const action: Action = { t: 'buy', chains: c.cart };
  if (s) action.sell = c.sales;
  if (ending) action.end = true;
  return panel(
    'buy',
    tr('buy.title'),
    active.some((x) => held[x] > 0) ? h('p', { class: 'hint' }, tr('buy.sellHint')) : null,
    active.length ? h('div', { class: 'buy-list' }, ...rows) : h('p', { class: 'hint' }, tr('buy.nothing')),
    h(
      'p',
      { class: 'sum' },
      s
        ? tr('buy.sumSell', { cash: money(cash), income: money(income), left: money(cash + income - cost), n: RULES.maxBuy - c.cart.length })
        : tr('buy.sum', { cash: money(cash), left: money(cash - cost), n: RULES.maxBuy - c.cart.length }),
    ),
    end ? endBox(c, false) : null,
    h('button', { class: `btn ${ending ? 'danger' : 'primary'} wide`, disabled: c.busy, onclick: () => c.act(action) }, label),
  );
}

const removeOne = (list: number[], x: number) => {
  const i = list.lastIndexOf(x);
  return i < 0 ? list : [...list.slice(0, i), ...list.slice(i + 1)];
};

function waitPanel(c: PanelCtx): HTMLElement {
  const { v, d } = c;
  const who = viewActor(v);
  const doing =
    v.phase === 'dispose'
      ? tr('wait.dispose', { chain: CHAINS[v.merge!.current].name })
      : tr(`wait.${v.phase}` as 'wait.place');
  return panel(
    'wait',
    h('span', null, h('span', { class: 'pulse' }), tr('wait.title', { name: c.name(who) })),
    h('p', { class: 'hint' }, doing),
    c.online
      ? h(
          'div',
          { class: 'row' },
          h('span', { class: 'muted small' }, tr('wait.since', { ago: ago(d.updated) })),
          // A reminder only after a while.
          canNudge(d) ? h('button', { class: 'btn ghost small', onclick: () => c.nudge() }, icon('bell', 16), tr('nudge')) : null,
        )
      : c.link
        ? c.link === 'ok'
          ? null
          : c.link === 'denied' && c.denied
            ? c.denied()
            : h('p', { class: 'notice' }, icon('refresh', 16), tr(c.link === 'apart' ? 'pair.apart' : 'pair.away', { name: c.name(who) }))
        : h('p', { class: 'muted small' }, tr('wait.computer')),
  );
}

function overPanel(c: PanelCtx): HTMLElement {
  const { v } = c;
  const result = v.result ?? [];
  const mine = result.find((r) => r.seat === v.you);
  const winners = result.filter((r) => r.place === 1).map((r) => c.name(r.seat));
  return panel(
    'over',
    mine?.place === 1 ? tr(winners.length > 1 ? 'over.tie' : 'over.won') : tr('over.title', { name: winners.join(' & ') }),
    h(
      'ol',
      { class: 'standings' },
      ...result.map((r) =>
        h(
          'li',
          { class: `p${r.place}${r.seat === v.you ? ' me' : ''}` },
          h('span', { class: 'medal' }, r.place === 1 ? icon('crown', 16) : ordinal(r.place)),
          portraitEl(c.name(r.seat), 'st-face'),
          h('span', { class: 'st-name' }, c.name(r.seat), v.resigned.includes(r.seat) ? h('small', null, ` · ${tr('resigned')}`) : null),
          h('span', { class: 'st-cash money' }, money(r.cash)),
        ),
      ),
    ),
    h('div', { class: 'row' }, h('button', { class: 'btn primary grow', onclick: () => c.again() }, icon('refresh', 18), tr('again'))),
  );
}
