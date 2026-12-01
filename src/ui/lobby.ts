import { RULES, companiesOf } from '../config';
import type { Options } from '../core/engine';
import type { OnlineGame } from '../game/host';
import { displayName, tr } from '../i18n';
import { call, gameOf } from '../net/client';
import type { Ctx } from './ctx';
import { companiesChoice, companyRow, saveCompanies } from './companies';
import { h, icon, toast } from './dom';
import { portraitEl } from './portrait';
import { secrecyFields } from './secrecy';
import { secretTag } from './side';
import { shareCode } from './game';
import { tableReady, tableSection } from './table';

/** Before the game starts: the code to share, who's at the table, the options, a real table to continue from (table.ts), and Start for the host. */
export function lobbyView(host: OnlineGame, ctx: Ctx): HTMLElement {
  const d = host.detail;
  const me = d.seats.find((s) => s.seat === d.you);
  const isHost = d.you === d.host && d.you >= 0;
  const joined = d.seats.filter((s) => s.joined);
  const err = (code: string) => toast(tr(`error.${code}` as 'error.offline'), 'error');
  const companies = companiesOf(d.options);
  // A game from two phones (airplane mode) that goes on here: it only waits for the other phone.
  const pair = d.pair !== undefined;

  const join = async () => {
    const a = await call({ t: 'join', code: d.code });
    const game = gameOf(a);
    if (game) host.update(game);
    else err(a.ok ? 'no_game' : a.code);
    void ctx.refreshGames();
  };
  const leave = async () => {
    const a = await call({ t: 'leave', id: d.id });
    if (!a.ok) return err(a.code);
    void ctx.refreshGames();
    ctx.go('#/');
  };
  const setOptions = async (max: number, options: Partial<Options>) => {
    const error = await host.send({ t: 'options', id: d.id, max, options: { ...d.options, companies, ...options } });
    if (error) err(error);
  };
  const start = async () => {
    const error = await host.send({ t: 'start', id: d.id });
    if (error) err(error);
  };

  const code = h(
    'div',
    { class: 'code-tiles', attrs: { 'aria-label': d.code } },
    ...d.code.split('').map((ch) => h('span', { class: 'code-tile' }, ch)),
  );

  return h(
    'section',
    { class: 'lobby' },
    h('p', { class: 'eyebrow' }, tr(pair ? 'home.pair' : 'lobby.title')),
    h('h2', null, pair ? tr('online.lobbyTitle') : isHost ? tr('lobby.yours') : tr('lobby.of', { name: displayName(d.seats.find((s) => s.seat === d.host)?.name ?? '') })),
    code,
    h(
      'div',
      { class: 'row center' },
      h('button', { class: 'btn primary', onclick: () => void shareCode(d.code) }, icon('share', 18), tr('lobby.share')),
    ),
    h('p', { class: 'hint center' }, tr(pair ? 'online.lobby' : 'lobby.hint')),
    h(
      'ul',
      { class: 'seats' },
      ...d.seats.map((s) =>
        h(
          'li',
          { class: `${s.joined ? 'joined' : 'invited'}${s.seat === d.you ? ' me' : ''}` },
          h('span', { class: `dot${s.online ? ' on' : ''}` }),
          portraitEl(displayName(s.name), 'seat-face'),
          h('span', { class: 'seat-name' }, displayName(s.name)),
          s.seat === d.host ? h('span', { class: 'host-tag' }, icon('crown', 14), tr('lobby.host')) : null,
          !s.joined ? h('span', { class: 'muted small' }, tr('lobby.invited')) : null,
        ),
      ),
      ...Array.from({ length: Math.max(0, d.max - d.seats.length) }, () => h('li', { class: 'free' }, h('span', { class: 'dot' }), tr('lobby.free'))),
    ),
    isHost && !pair
      ? h(
          'div',
          { class: 'options' },
          h(
            'div',
            { class: 'opt' },
            h('span', null, tr('lobby.max')),
            h(
              'div',
              { class: 'seg' },
              ...Array.from({ length: RULES.maxPlayers - 1 }, (_, i) => i + 2).map((n) =>
                h('button', { class: n === d.max ? 'on' : '', disabled: n < d.seats.length, onclick: () => void setOptions(n, {}) }, String(n)),
              ),
            ),
          ),
          d.max === 2
            ? h(
                'label',
                { class: 'switch' },
                h('input', { type: 'checkbox', checked: d.options.market, onchange: (e: Event) => void setOptions(d.max, { market: (e.target as HTMLInputElement).checked }) }),
                h('span', null, tr('lobby.market'), h('small', null, tr('lobby.marketHint'))),
              )
            : null,
          h(
            'div',
            { class: 'opt' },
            h('span', null, tr('lobby.companies')),
            companiesChoice(companies, (c) => (saveCompanies(c), void setOptions(d.max, { companies: c }))),
          ),
          companyRow(companies),
          ...secrecyFields(d.options, (change) => void setOptions(d.max, change)),
        )
      : h(
          'div',
          { class: 'options' },
          h('div', { class: 'opt' }, h('span', null, tr('lobby.companies')), h('span', { class: 'muted' }, tr(`companies.${companies}`))),
          companyRow(companies),
          d.options.hideCash || d.options.hideShares
            ? h('div', { class: 'secrets' }, d.options.hideCash ? secretTag(tr('secret.cash')) : null, d.options.hideShares ? secretTag(tr('secret.shares')) : null)
            : null,
        ),
    pair ? null : tableSection(host),
    d.import && isHost && !tableReady(host) ? h('p', { class: 'hint center' }, tr('error.not_ready')) : null,
    h(
      'div',
      { class: 'row center' },
      d.you < 0 ? h('button', { class: 'btn primary', onclick: () => void join() }, tr('lobby.join')) : null,
      me && !me.joined ? h('button', { class: 'btn primary', onclick: () => void join() }, tr('lobby.accept')) : null,
      pair
        ? h('p', { class: 'muted' }, h('span', { class: 'pulse' }), tr('online.waiting'))
        : isHost
        ? h(
            'button',
            { class: 'btn primary', disabled: joined.length < RULES.minPlayers || !tableReady(host), onclick: () => void start() },
            icon('play', 16),
            tr(d.import ? 'table.start' : 'lobby.start', { n: joined.length }),
          )
        : d.you >= 0 && me?.joined
          ? h('p', { class: 'muted' }, h('span', { class: 'pulse' }), tr('lobby.waitHost'))
          : null,
      d.you >= 0 ? h('button', { class: 'btn ghost', onclick: () => void leave() }, me?.joined ? (isHost ? tr('lobby.cancel') : tr('lobby.leave')) : tr('lobby.decline')) : null,
    ),
  );
}
