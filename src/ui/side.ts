import { PAIR_ID } from '../game/pair';
import { CHAIN_COUNT, CHAINS, RULES, majorityBonus, minorityBonus, sharePrice } from '../config';
import { chainSizes } from '../core/board';
import { type View, mine as yours, netWorth, viewActor, viewBank } from '../core/engine';
import { ago, money, ordinal, tr } from '../i18n';
import type { ChatLine, GameDetail } from '../net/protocol';
import { buildingIcon } from './buildings';
import { portraitEl } from './portrait';
import { type NameOf, chainTag } from './describe';
import { h, icon } from './dom';

/**
 * The exchange: per company its size, share price, shares left in the bank, yours, the bonuses and who'd get them.
 * Companies in `bumped` just changed size: their row flashes (after `delay` ms).
 */
export function companiesPanel(v: View, name: NameOf, bumped: ReadonlySet<number> = new Set(), delay = 0): HTMLElement {
  const sizes = chainSizes(v.board);
  const all = Array.from({ length: CHAIN_COUNT }, (_, c) => c);
  const active = all.filter((c) => sizes[c] > 0);
  const dormant = all.filter((c) => sizes[c] === 0);
  return h(
    'div',
    { class: 'companies' },
    ...active.map((c) => {
      const size = sizes[c];
      const secret = v.players.some((p) => p.shares === null);
      const holders = v.players.map((p, seat) => ({ seat, n: p.shares?.[c] ?? 0 })).filter((x) => x.n > 0).sort((a, b) => b.n - a.n);
      const leaders = secret ? [] : holders.filter((x) => x.n === holders[0]?.n);
      const mine = yours(v).shares[c];
      return h(
        'div',
        { class: `company${size >= RULES.safeSize ? ' safe' : ''}${bumped.has(c) ? ' bump' : ''}`, style: { '--c': CHAINS[c].color, '--delay': `${delay}ms` } },
        h('div', { class: 'co-pic' }, buildingIcon(c, { seed: c })),
        h(
          'div',
          { class: 'co-main' },
          h('div', { class: 'co-name' }, chainTag(c), tierStars(c)),
          h(
            'div',
            { class: 'co-sub' },
            h('span', null, size >= RULES.safeSize ? icon('lock', 12) : null, tr('co.size', { n: size })),
            h('span', null, tr('co.bonus', { a: money(majorityBonus(c, size)), b: money(minorityBonus(c, size)) })),
          ),
          secret
            ? h('div', { class: 'co-lead' }, secretTag(tr('co.leadSecret')))
            : leaders.length
              ? h('div', { class: 'co-lead' }, tr('co.lead'), ' ', leaders.map((l) => name(l.seat)).join(' · '), ` (${leaders[0].n})`)
              : null,
        ),
        h(
          'div',
          { class: 'co-nums' },
          h('div', { class: 'co-price' }, money(sharePrice(c, size))),
          h('div', { class: 'co-shares' }, tr('co.bank', { n: viewBank(v, c) })),
          mine ? h('div', { class: 'co-mine' }, tr('co.mine', { n: mine })) : null,
        ),
      );
    }),
    dormant.length
      ? h(
          'div',
          { class: 'co-dormant' },
          h('b', null, tr('co.inactive')),
          ...dormant.map((c) => {
            const mine = yours(v).shares[c];
            return h(
              'span',
              { class: 'dormant', style: { '--c': CHAINS[c].color }, title: `${CHAINS[c].name} · ${tr(`tier.${CHAINS[c].tier}` as 'tier.0')}` },
              buildingIcon(c, { seed: c }),
              h('span', null, CHAINS[c].name, ' ', tierStars(c), mine ? h('small', null, ` · ${tr('co.mine', { n: mine })}`) : null),
            );
          }),
        )
      : null,
  );
}

/**
 * Where a player stands among a company's shareholders for its bonuses, were it taken over now (without the market's
 * shares, which are only drawn then): the largest (alone or shared: equal largest share both bonuses), second (only
 * when there is one largest), or no bonus; 'secret' while the game keeps the others' shares secret.
 */
export type Rank = 'first' | 'firstTie' | 'second' | 'secondTie' | 'none' | 'secret';

export function rankOf(v: View, chain: number, seat: number): Rank {
  const mine = v.players[seat].shares?.[chain] ?? 0;
  if (mine > 0 && v.players.some((p) => p.shares === null)) return 'secret';
  const counts = v.players.flatMap((p, s) => ((p.shares?.[chain] ?? 0) > 0 && !v.resigned.includes(s) ? [p.shares![chain]] : []));
  if (mine === 0 || !counts.length) return 'none';
  const top = Math.max(...counts);
  const atTop = counts.filter((n) => n === top).length;
  if (mine === top) return atTop > 1 ? 'firstTie' : 'first';
  if (atTop > 1) return 'none';
  const second = Math.max(...counts.filter((n) => n < top));
  if (mine !== second) return 'none';
  return counts.filter((n) => n === second).length > 1 ? 'secondTie' : 'second';
}

/**
 * Your shares, beside or under your tiles: per company a line with how many, whether you'd get a bonus now, and what
 * they're worth at today's price; shares you kept of a company that was taken over are worth nothing until it comes
 * back. Companies in `changed` just changed: their certificate flashes (after `delay` ms).
 */
export function portfolioPanel(v: View, changed: ReadonlySet<number> = new Set(), delay = 0): HTMLElement {
  const sizes = chainSizes(v.board);
  const mine = yours(v).shares;
  const value = (c: number) => mine[c] * sharePrice(c, sizes[c]);
  const held = Array.from({ length: CHAIN_COUNT }, (_, c) => c)
    .filter((c) => mine[c] > 0)
    .sort((a, b) => Number(sizes[b] > 0) - Number(sizes[a] > 0) || value(b) - value(a) || a - b);
  const worth = held.reduce((sum, c) => sum + value(c), 0);
  return h(
    'section',
    { class: 'portfolio', attrs: { 'aria-label': tr('folio.title') } },
    h('header', { class: 'fo-head' }, h('h3', null, tr('folio.title')), held.length ? h('span', { class: 'fo-worth' }, tr('folio.worth', { amount: money(worth) })) : null),
    held.length
      ? h(
          'div',
          { class: 'fo-list' },
          ...held.map((c) => {
            const active = sizes[c] > 0;
            const rank = active ? rankOf(v, c, v.you) : 'none';
            const label = active ? tr(`folio.${rank}` as 'folio.first') : tr('folio.inactive');
            return h(
              'div',
              { class: `fo-item${active ? '' : ' off'}${changed.has(c) ? ' bump' : ''}`, style: { '--c': CHAINS[c].color, '--delay': `${delay}ms` } },
              h('span', { class: 'fo-co' }, h('i', null, CHAINS[c].mark), h('span', null, CHAINS[c].name)),
              h('b', { class: 'fo-n' }, String(mine[c])),
              // Two labels: in full, and short ("1e", "=2e") for when the lines stand in two columns (style.css).
              h(
                'span',
                { class: `fo-rank ${rank}`, title: label },
                h('span', { class: 'long' }, label),
                h('span', { class: 'short' }, active ? tr(`folio.${rank}Short` as 'folio.firstShort') : tr('folio.noneShort')),
              ),
              h('span', { class: 'fo-value' }, active ? money(value(c)) : '—'),
            );
          }),
        )
      : h('p', { class: 'fo-empty' }, tr('folio.empty', { n: RULES.maxBuy })),
  );
}

/** What the game keeps secret (another player's cash or shares): a lock and a word. */
export const secretTag = (text: string): HTMLElement => h('span', { class: 'secret' }, icon('lock', 12), text);

/** The price class as one to three signal bars (cheap, mid-range, expensive). */
export function tierStars(chain: number): HTMLElement {
  const tier = CHAINS[chain].tier;
  const label = tr(`tier.${tier}` as 'tier.0');
  return h('span', { class: 'tier', title: label, attrs: { 'aria-label': label, role: 'img' } }, ...[0, 1, 2].map((i) => h('span', { class: i <= tier ? '' : 'off' })));
}

/** The players: cash, worth at today's prices, shares, tiles, whose turn (cash and shares can be secret: a lock). */
export function playersPanel(d: GameDetail, v: View, name: NameOf): HTMLElement {
  const act = viewActor(v);
  const places = new Map((v.result ?? []).map((r) => [r.seat, r.place]));
  return h(
    'div',
    { class: 'players' },
    ...v.players.map((p, seat) => {
      const seatInfo = d.seats[seat];
      const chips = (p.shares ?? [])
        .map((n, c) => (n > 0 ? h('span', { class: 'share-chip', style: { '--c': CHAINS[c].color }, title: CHAINS[c].name }, h('i', null, CHAINS[c].mark), String(n)) : null))
        .filter(Boolean);
      const worth = netWorth(v, seat);
      return h(
        'div',
        { class: `player${seat === act ? ' acting' : ''}${seat === v.you ? ' me' : ''}` },
        h(
          'div',
          { class: 'pl-head' },
          portraitEl(name(seat), 'pl-face'),
          (d.id > 0 || d.id === PAIR_ID) && seatInfo ? h('span', { class: `dot${seatInfo.online ? ' on' : ''}`, title: seatInfo.online ? tr('online') : '' }) : null,
          h('span', { class: 'pl-name' }, name(seat)),
          seat === v.you ? h('span', { class: 'you-tag' }, tr('you')) : null,
          places.has(seat) ? h('span', { class: `place p${places.get(seat)}` }, ordinal(places.get(seat)!)) : null,
          seat === act ? h('span', { class: 'turn-tag' }, tr('turn.tag')) : null,
        ),
        h(
          'div',
          { class: 'pl-money' },
          p.cash === null ? secretTag(tr('secret.cash')) : h('span', { class: 'cash' }, money(p.cash)),
          v.phase !== 'over' && worth !== null ? h('span', { class: 'worth', title: tr('worth.hint') }, tr('worth', { amount: money(worth) })) : null,
        ),
        h('div', { class: 'pl-shares' }, p.shares === null ? secretTag(tr('secret.shares')) : chips.length ? chips : h('span', { class: 'muted' }, tr('noShares'))),
      );
    }),
    h('p', { class: 'fine' }, tr('pile', { n: v.pile }), ' · ', tr('turnNo', { n: v.turns + 1 })),
  );
}

/** The log, newest turn first. */
/** The chat (online games): the lines and a box to type in. */
export function chatPanel(d: GameDetail, name: NameOf, send: (text: string) => Promise<boolean>): HTMLElement {
  const list = h(
    'ol',
    { class: 'chat' },
    ...(d.chat.length
      ? d.chat.map((c: ChatLine) =>
          h('li', { class: c.seat === d.you ? 'mine' : '' }, h('div', { class: 'meta' }, h('b', null, name(c.seat)), ' · ', ago(c.at)), h('div', { class: 'text' }, c.text)),
        )
      : [h('li', { class: 'empty' }, tr('chat.empty'))]),
  );
  const input = h('input', { type: 'text', maxLength: 280, placeholder: tr('chat.placeholder'), attrs: { 'aria-label': tr('chat.placeholder'), enterkeyhint: 'send' } });
  const form = h(
    'form',
    { class: 'chat-form' },
    input,
    h('button', { class: 'icon-btn primary', type: 'submit', attrs: { 'aria-label': tr('chat.send') } }, icon('send', 18)),
  );
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const text = input.value.trim();
    if (!text) return;
    input.disabled = true;
    if (await send(text)) input.value = '';
    input.disabled = false;
    input.focus();
  });
  requestAnimationFrame(() => (list.scrollTop = list.scrollHeight));
  return h('div', { class: 'chat-wrap' }, list, d.you >= 0 && d.status !== 'lobby' ? form : null);
}
