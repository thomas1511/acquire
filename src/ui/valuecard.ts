import { BRACKETS, CHAINS, RULES, majorityBonus, minorityBonus, sharePrice } from '../config';
import { chainSizes } from '../core/board';
import { type View, mine as yours } from '../core/engine';
import { money, tr } from '../i18n';
import { type Child, dialog, fill, h, icon } from './dom';
import { still } from './fx';
import { tierStars } from './side';

/**
 * The value card ("waardekaart"), laid out like the card of the classic game: a row per share price, a column per
 * price class saying at which size a company of that class has that price, and the bonuses beside it. In a game every
 * founded company stands as a marker in its cell, with its size; tap one and its column shows, row by row, how many
 * buildings it still needs for each higher price. Under the card each company's next step. It can be opened at any
 * moment (top bar, or W) and follows the game while it's open: markers glide to their new row.
 */

const TIERS = [0, 1, 2] as const;
/** One row per price: from the cheapest class at its smallest size to the dearest class at its largest. */
const LEVELS = BRACKETS.length + TIERS.length - 1;

/** A founded company on the card: its size and its row. */
interface Spot {
  chain: number;
  size: number;
  level: number;
}

/** The companies of a price class, by index. */
const chainsOf = (tier: number): number[] => CHAINS.flatMap((c, i) => (c.tier === tier ? [i] : []));

/** The size bracket (an index into BRACKETS) a company of `size` buildings is in; -1 below the smallest. */
function bracketOf(size: number): number {
  let b = -1;
  while (b + 1 < BRACKETS.length && size >= BRACKETS[b + 1]) b++;
  return b;
}

/** "2", "6–10", "41+". */
function sizeLabel(b: number): string {
  const from = BRACKETS[b];
  const to = b + 1 < BRACKETS.length ? BRACKETS[b + 1] - 1 : 0;
  return to === 0 ? `${from}+` : to === from ? String(from) : `${from}–${to}`;
}

/** Whether bracket `b` holds `size` (to mark where a company becomes safe, or may end the game). */
const holds = (b: number, size: number): boolean => BRACKETS[b] <= size && (b + 1 >= BRACKETS.length || size < BRACKETS[b + 1]);

/**
 * Price and bonuses on row `level`. Each price class adds one price step (src/config.ts), so on a row every class has
 * the same price, at a size one bracket smaller per class.
 */
function rowValues(level: number): { price: number; major: number; minor: number } {
  const tier = TIERS.find((t) => level - t >= 0 && level - t < BRACKETS.length) ?? 0;
  const chain = chainsOf(tier)[0];
  const size = BRACKETS[level - tier];
  return { price: sharePrice(chain, size), major: majorityBonus(chain, size), minor: minorityBonus(chain, size) };
}

function spotsOf(v: View | null): Spot[] {
  if (!v) return [];
  return chainSizes(v.board).flatMap((size, chain) => (size >= BRACKETS[0] ? [{ chain, size, level: CHAINS[chain].tier + bracketOf(size) }] : []));
}

/** What the card needs to draw: where the companies stand (null: just the card, as in the rules) and the focus. */
interface Draw {
  spots: Spot[] | null;
  focus: Spot | undefined;
  pick(chain: number): void;
}

function cardTable(d: Draw): HTMLTableElement {
  return h(
    'table',
    { class: 'vc-table' },
    h('caption', { class: 'sr-only' }, tr('value.title')),
    h(
      'thead',
      null,
      h(
        'tr',
        null,
        h('th', { class: 'vc-price', scope: 'col' }, tr('value.price')),
        ...TIERS.map((t) =>
          h(
            'th',
            { class: 'vc-tier', scope: 'col' },
            h('span', { class: 'vc-tier-name' }, tr(`tier.${t}` as 'tier.0'), tierStars(chainsOf(t)[0])),
            h('span', { class: 'vc-keys' }, ...chainsOf(t).map((c) => companyKey(c, d))),
          ),
        ),
        h('th', { class: 'vc-major', scope: 'col' }, h('span', null, tr('value.bonus')), h('small', { class: 'wide-only' }, tr('value.first')), h('small', { class: 'narrow-only' }, tr('value.both'))),
        h('th', { class: 'vc-minor', scope: 'col' }, h('span', null, tr('value.bonus')), h('small', null, tr('value.second'))),
      ),
    ),
    h(
      'tbody',
      null,
      ...Array.from({ length: LEVELS }, (_, level) => {
        const { price, major, minor } = rowValues(level);
        const held = d.spots?.some((s) => s.level === level);
        const on = d.focus?.level === level;
        return h(
          'tr',
          { class: `vc-row${held ? ' held' : ''}${on ? ' on' : ''}`, style: { '--i': String(level), '--c': on ? CHAINS[d.focus!.chain].color : undefined } },
          h('th', { class: 'vc-price money', scope: 'row' }, money(price)),
          ...TIERS.map((t) => cell(t, level, price, d)),
          h('td', { class: 'vc-major money' }, money(major), h('small', { class: 'narrow-only' }, money(minor))),
          h('td', { class: 'vc-minor money' }, money(minor)),
        );
      }),
    ),
  );
}

/** A company's letter in its column's heading: dimmed while it isn't founded; a founded one can be tapped. */
function companyKey(chain: number, d: Draw): HTMLElement {
  const c = CHAINS[chain];
  const founded = !d.spots || d.spots.some((s) => s.chain === chain);
  const label = founded ? c.name : `${c.name} · ${tr('co.inactive')}`;
  const style = { '--c': c.color };
  if (!d.spots || !founded) return h('span', { class: `vc-key${founded ? '' : ' off'}`, style, title: label, attrs: { 'aria-label': label, role: 'img' } }, c.mark);
  const on = d.focus?.chain === chain;
  return h(
    'button',
    { type: 'button', class: `vc-key${on ? ' on' : ''}`, style, title: label, data: { key: `k${chain}` }, attrs: { 'aria-label': label, 'aria-pressed': on }, onclick: () => d.pick(chain) },
    c.mark,
  );
}

/** One class's cell on one row: the sizes that give this price, the companies standing there, the focus's way up. */
function cell(tier: number, level: number, price: number, d: Draw): HTMLElement {
  const b = level - tier;
  if (b < 0 || b >= BRACKETS.length) return h('td', { class: 'vc-cell none' });
  const here = (d.spots ?? []).filter((s) => s.level === level && CHAINS[s.chain].tier === tier);
  const f = d.focus && CHAINS[d.focus.chain].tier === tier && level >= d.focus.level ? d.focus : undefined;
  const more = f && level > f.level ? BRACKETS[b] - f.size : 0;
  return h(
    'td',
    { class: `vc-cell${f ? ' path' : ''}`, style: { '--c': f ? CHAINS[f.chain].color : undefined } },
    h(
      'div',
      { class: 'vc-in' },
      h(
        'span',
        { class: 'vc-size' },
        sizeLabel(b),
        holds(b, RULES.safeSize) ? h('span', { title: tr('value.safe', { n: RULES.safeSize }) }, icon('lock', 11)) : null,
        holds(b, RULES.endSize) ? h('span', { title: tr('value.end', { n: RULES.endSize }) }, icon('flag', 11)) : null,
      ),
      here.length || more > 0
        ? h(
            'span',
            { class: 'vc-marks' },
            ...here.map((s) => marker(s, d)),
            f && more > 0
              ? h(
                  'span',
                  { class: 'vc-ghost', style: { '--c': CHAINS[f.chain].color }, title: tr('value.ghost', { chain: CHAINS[f.chain].name, n: more, price: money(price) }) },
                  h('i', null, CHAINS[f.chain].mark),
                  `+${more}`,
                )
              : null,
          )
        : null,
    ),
  );
}

/** Where a company stands: its letter and size, in its colour. */
function marker(s: Spot, d: Draw): HTMLElement {
  const c = CHAINS[s.chain];
  const on = d.focus?.chain === s.chain;
  const label = `${c.name}: ${tr('co.size', { n: s.size })}, ${money(sharePrice(s.chain, s.size))}`;
  return h(
    'button',
    {
      type: 'button',
      class: `vc-mark${on ? ' on' : ''}`,
      style: { '--c': c.color },
      title: label,
      data: { c: s.chain, size: s.size, key: `m${s.chain}` },
      attrs: { 'aria-label': label, 'aria-pressed': on },
      onclick: () => d.pick(s.chain),
    },
    h('i', null, c.mark),
    String(s.size),
  );
}

function legend(d: Draw): HTMLElement {
  const f = d.focus;
  return h(
    'p',
    { class: 'vc-legend' },
    h('span', null, icon('lock', 12), tr('value.safe', { n: RULES.safeSize })),
    h('span', null, icon('flag', 12), tr('value.end', { n: RULES.endSize })),
    d.spots?.length ? h('span', { class: 'vc-tip' }, f ? tr('value.focus', { chain: CHAINS[f.chain].name }) : tr('value.hint')) : null,
  );
}

/** Per founded company: where it stands now and what its next price step takes. */
function nextSteps(v: View, d: Draw): Child {
  const spots = d.spots ?? [];
  if (!spots.length) return h('p', { class: 'hint vc-none' }, tr('value.none'));
  return h(
    'section',
    { class: 'vc-next' },
    h('h3', { class: 'vc-h' }, tr('value.next')),
    h(
      'div',
      { class: 'vc-list' },
      ...spots.map((s) => {
        const c = CHAINS[s.chain];
        const b = s.level - c.tier;
        const next = b + 1 < BRACKETS.length ? BRACKETS[b + 1] : 0;
        const mine = yours(v).shares[s.chain];
        const on = d.focus?.chain === s.chain;
        return h(
          'button',
          { type: 'button', class: `vc-co${on ? ' on' : ''}`, style: { '--c': c.color }, data: { key: `l${s.chain}` }, attrs: { 'aria-pressed': on }, onclick: () => d.pick(s.chain) },
          h('i', { class: 'vc-letter' }, c.mark),
          h(
            'span',
            { class: 'vc-co-main' },
            h('b', null, c.name),
            h('small', null, s.size >= RULES.safeSize ? icon('lock', 11) : null, tr('co.size', { n: s.size }), mine ? ` · ${tr('co.mine', { n: mine })}` : ''),
          ),
          h('span', { class: 'vc-co-now money' }, money(sharePrice(s.chain, s.size))),
          next
            ? h(
                'span',
                { class: 'vc-co-next' },
                h('b', { class: 'money' }, icon('arrow', 13), money(sharePrice(s.chain, next))),
                h('small', null, tr('value.need', { n: next - s.size, size: next }), next === RULES.safeSize ? icon('lock', 11) : null),
              )
            : h('span', { class: 'vc-co-next top' }, h('small', null, tr('value.max'))),
        );
      }),
    ),
  );
}

/** The card alone, without a game (the rules). */
export function valueCardStatic(): HTMLElement {
  const d: Draw = { spots: null, focus: undefined, pick: () => {} };
  return h('div', { class: 'vc static' }, h('div', { class: 'vc-scroll' }, cardTable(d)), legend(d));
}

export interface ValueCard {
  /** Draw again (the game changed); markers that moved glide to their new place. */
  refresh(): void;
  close(): void;
}

/** The company in focus, kept while the page is open (also when the card is closed and opened again). */
let focusChain = -1;

/** Open the value card as a sheet; `view` returns the game as it is now (null: none, e.g. in the lobby). */
export function openValueCard(view: () => View | null, onClose?: () => void): ValueCard {
  const root = h('div', { class: 'vc enter' });
  let first = true;
  /** The focus last drawn: a company's way up only comes in row by row when the focus changes. */
  let drawnFocus = -1;

  const draw = () => {
    const v = view();
    const spots = spotsOf(v);
    const focus = spots.find((s) => s.chain === focusChain);
    // Where every marker was, and which control had the keyboard focus, to carry both over to the new drawing.
    const was = new Map([...root.querySelectorAll<HTMLElement>('.vc-mark')].map((m) => [m.dataset.c!, { at: m.getBoundingClientRect(), size: m.dataset.size }]));
    const active = document.activeElement instanceof HTMLElement && root.contains(document.activeElement) ? document.activeElement.dataset.key : undefined;
    const d: Draw = {
      spots: v ? spots : null,
      focus,
      pick: (chain) => {
        focusChain = focusChain === chain ? -1 : chain;
        draw();
      },
    };
    fill(root, h('div', { class: 'vc-scroll' }, cardTable(d)), legend(d), v ? nextSteps(v, d) : null);
    root.classList.toggle('focusing', !!focus);
    root.classList.toggle('refocus', (focus?.chain ?? -1) !== drawnFocus);
    drawnFocus = focus?.chain ?? -1;
    if (!first) root.classList.remove('enter');
    first = false;
    if (active) root.querySelector<HTMLElement>(`[data-key="${active}"]`)?.focus();
    if (still()) return;
    for (const m of root.querySelectorAll<HTMLElement>('.vc-mark')) {
      const before = was.get(m.dataset.c!);
      if (!before) continue;
      const now = m.getBoundingClientRect();
      const dx = before.at.left - now.left;
      const dy = before.at.top - now.top;
      if (Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5) {
        m.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'none' }], { duration: 650, easing: 'cubic-bezier(0.2, 0.7, 0.2, 1)' });
      }
      if (before.size !== m.dataset.size) m.classList.add('grew');
    }
  };

  draw();
  const d = dialog(tr('value.title'), () => [root], onClose);
  d.el.classList.add('value-sheet');
  return { refresh: draw, close: () => d.close() };
}
