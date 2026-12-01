import { CHAIN_COUNT, CHAIN_SETS, COLS, type Companies, LOOSE, ROWS, RULES, companiesOf, sharePrice, withCompanies } from '../config';
import { chainSizes } from '../core/board';
import { actor } from '../core/engine';
import { LocalGame } from '../game/host';
import { replay } from '../game/pair';
import { ago, displayName, joinNames, money, tr, trList } from '../i18n';
import { LIVE_URL, call, gameOf } from '../net/client';
import { inApp } from '../net/peer';
import { type PushState, enablePush, pushState } from '../net/push';
import type { GameSummary, Opponent } from '../net/protocol';
import { CODE_CHARS, CODE_LENGTH } from '../net/protocol';
import { nameGenerated } from '../net/identity';
import { countLocalGame } from '../net/stats';
import { prefs } from '../prefs';
import type { Ctx, Screen } from './ctx';
import { type Child, dialog, fill, h, icon, rich, toast } from './dom';
import { buildingIcon } from './buildings';
import { companiesField, saveCompanies, savedCompanies } from './companies';
import { type Secrecy, secrecyFields } from './secrecy';
import { chainTag } from './describe';
import { logo } from './logo';
import { pairDialog, pairInPlay, pairOpponent } from './pair';
import { portraitEl } from './portrait';
import { tierStars } from './side';

const POLL = 15_000;

/** The home screen: your games (yours to play first), new games, and playing against the computer. */
export function homeScreen(ctx: Ctx): Screen {
  const list = h('div', { class: 'games' });
  const pushHost = h('div');
  const ticker = h('div', { class: 'ticker', attrs: { 'aria-hidden': 'true' } });
  const el = h(
    'div',
    { class: 'screen home' },
    h(
      'header',
      { class: 'home-head' },
      logo(),
      h(
        'button',
        { class: 'name-chip', onclick: () => ctx.go('#/settings'), attrs: { 'aria-label': tr('settings.title') } },
        h('span', { class: 'avatar' }, portraitEl(ctx.me())),
        h('span', null, ctx.me()),
        icon('gear', 16),
      ),
    ),
    h(
      'section',
      { class: 'hero' },
      h('div', { class: 'hero-text' }, h('h1', null, ...rich(tr('home.heroTitle'))), h('p', null, tr('home.heroSub'))),
      skyline(),
      ticker,
    ),
    h(
      'div',
      { class: 'new-actions' },
      h('button', { class: 'big-btn primary', onclick: () => newGameDialog(ctx) }, icon('users', 22), h('span', null, h('b', null, tr('home.new')), h('small', null, tr('home.newSub')))),
      h('button', { class: 'big-btn', onclick: () => joinDialog(ctx) }, icon('key', 22), h('span', null, h('b', null, tr('home.join')), h('small', null, tr('home.joinSub')))),
      h('button', { class: 'big-btn', onclick: () => localDialog(ctx) }, icon('cpu', 22), h('span', null, h('b', null, tr('home.local')), h('small', null, tr('home.localSub')))),
      // Only in the iPhone app: phones find each other without a network.
      ctx.peer
        ? h('button', { class: 'big-btn', onclick: () => pairDialog(ctx) }, icon('plane', 22), h('span', null, h('b', null, tr('home.pair')), h('small', null, tr('home.pairSub'))))
        : null,
    ),
    nameHint(ctx),
    pushHost,
    list,
    h(
      'footer',
      { class: 'home-foot' },
      h('a', { href: '#/rules' }, icon('book', 16), tr('rules.title')),
      h('a', { href: '#/settings' }, icon('gear', 16), tr('settings.title')),
      h('a', { href: inApp() ? `${LIVE_URL}privacy.html` : 'privacy.html', target: '_blank', rel: 'noopener' }, tr('privacy')),
    ),
  );

  function render(): void {
    const answer = ctx.games();
    const games = answer?.games ?? [];
    const yourTurn = games.filter((g) => g.status === 'active' && g.actor === g.you);
    const invites = games.filter((g) => g.invited);
    const lobbies = games.filter((g) => g.status === 'lobby' && !g.invited);
    const waiting = games.filter((g) => g.status === 'active' && g.actor !== g.you);
    const over = games.filter((g) => g.status === 'over').slice(0, 8);
    const saved = LocalGame.saved();
    const sections: Child[] = [];
    if (!answer) sections.push(h('p', { class: 'notice' }, icon('refresh', 16), tr('home.offline')));
    if (yourTurn.length) sections.push(section(tr('home.yourTurn'), yourTurn.map((g) => card(g)), 'hot'));
    if (invites.length) sections.push(section(tr('home.invites'), invites.map((g) => card(g))));
    const pair = ctx.peer ? pairInPlay(ctx.peer) : null;
    if (pair) sections.push(section(tr('home.pair'), [pairCard()], 'hot'));
    if (saved && saved.state.phase !== 'over') sections.push(section(tr('home.localGame'), [localCard(saved.names, saved.updated)]));
    if (lobbies.length) sections.push(section(tr('home.lobbies'), lobbies.map((g) => card(g))));
    if (waiting.length) sections.push(section(tr('home.waiting'), waiting.map((g) => card(g))));
    if (answer && !games.length && !saved && !pair) sections.push(h('div', { class: 'empty-state' }, h('p', null, tr('home.empty'))));
    if (answer?.opponents.length) sections.push(opponentsSection(ctx, answer.opponents));
    if (over.length) sections.push(section(tr('home.over'), over.map((g) => card(g)), 'quiet'));
    fill(list, ...sections);
    renderTicker(games, saved);
    document.title = yourTurn.length ? `(${yourTurn.length}) Liquidate` : 'Liquidate';
    void renderPush(games.some((g) => g.status !== 'over'));
  }

  /** The ticker shows the share prices in the game that matters most now (yours to play, else the latest), or the starting prices. */
  function renderTicker(games: GameSummary[], saved: ReturnType<typeof LocalGame.saved>): void {
    const online = games.find((g) => g.status === 'active' && g.actor === g.you && g.board) ?? games.find((g) => g.status === 'active' && g.board);
    if (online?.board) fill(ticker, ...tickerContent(online.board, online.seats.filter((s) => s.seat !== online.you).map((s) => displayName(s.name)), companiesOf(online)));
    else if (saved && saved.state.phase !== 'over') fill(ticker, ...tickerContent(saved.state.board, saved.names.slice(1), companiesOf(saved.state.options)));
    else fill(ticker, ...tickerContent(null, [], 'liquidate'));
  }

  async function renderPush(hasOnline: boolean): Promise<void> {
    const state: PushState = await pushState();
    const vapid = ctx.games()?.vapid ?? '';
    const later = Number(prefs.get('lq.pushLater') ?? 0) > Date.now();
    if (!hasOnline || later || state === 'on' || state === 'unsupported' || state === 'denied' || (state === 'off' && !vapid)) {
      pushHost.replaceChildren();
      return;
    }
    pushHost.replaceChildren(
      h(
        'section',
        { class: 'push-card' },
        icon(state === 'install' ? 'phone' : 'bell', 22),
        h(
          'div',
          null,
          h('b', null, tr(state === 'install' ? 'push.installTitle' : 'push.cardTitle')),
          h('p', null, tr(state === 'install' ? 'push.installText' : 'push.cardText')),
          h(
            'div',
            { class: 'row' },
            state === 'off'
              ? h(
                  'button',
                  {
                    class: 'btn primary small',
                    onclick: async () => {
                      if (await enablePush(vapid)) toast(tr('push.on'), 'good');
                      else toast(tr('push.failed'), 'error');
                      void renderPush(true);
                    },
                  },
                  tr('push.enable'),
                )
              : null,
            h('button', { class: 'btn ghost small', onclick: () => (prefs.set('lq.pushLater', String(Date.now() + 7 * 864e5)), void renderPush(true)) }, tr('later')),
          ),
        ),
      ),
    );
  }

  function card(g: GameSummary): HTMLElement {
    const others = g.seats.filter((s) => s.seat !== g.you).map((s) => displayName(s.name));
    const actor = g.seats.find((s) => s.seat === g.actor);
    let status: Child;
    let cls = 'game-card';
    if (g.invited) {
      status = tr('card.invited', { name: displayName(g.seats[0]?.name ?? '') });
      cls += ' invite';
    } else if (g.status === 'lobby') status = tr('card.lobby', { code: g.code, n: g.seats.filter((s) => s.joined).length });
    else if (g.status === 'over') {
      const won = g.winners.includes(g.you);
      status = won ? tr('card.won') : tr('card.lost', { name: joinNames(g.winners.map((w) => displayName(g.seats[w]?.name ?? ''))) });
      cls += won ? ' won' : '';
    } else if (g.actor === g.you) {
      status = h('b', null, tr('card.yourTurn'));
      cls += ' hot';
    } else status = tr('card.waiting', { name: displayName(actor?.name ?? '') });
    return h(
      'a',
      { class: cls, href: `#/game/${g.id}` },
      g.board ? miniBoard(g.board, companiesOf(g)) : h('div', { class: 'mini lobby-mini' }, icon('users', 22)),
      h(
        'div',
        { class: 'gc-main' },
        h('div', { class: 'gc-title' }, others.length ? tr('vs', { names: joinNames(others) }) : tr('lobby.title')),
        h('div', { class: 'gc-status' }, status),
        h('div', { class: 'gc-meta' }, ago(g.updated), g.status === 'active' ? ` · ${tr('card.moves', { n: g.moves })}` : ''),
      ),
      g.seats.some((s) => s.seat !== g.you && s.online) ? h('span', { class: 'dot on', title: tr('online') }) : null,
    );
  }

  function localCard(names: string[], updated: number): HTMLElement {
    const v = LocalGame.saved()!.state;
    const mine = actor(v) === 0;
    return h(
      'a',
      { class: `game-card${mine ? ' hot' : ''}`, href: '#/local' },
      miniBoard(v.board, companiesOf(v.options)),
      h(
        'div',
        { class: 'gc-main' },
        h('div', { class: 'gc-title' }, tr('vs', { names: joinNames(names.slice(1)) })),
        h('div', { class: 'gc-status' }, tr('home.localStatus')),
        h('div', { class: 'gc-meta' }, ago(updated)),
      ),
    );
  }

  /** The game between two phones that is still being played (the iPhone app). */
  function pairCard(): HTMLElement {
    const save = pairInPlay(ctx.peer!)!;
    const v = replay(save)!;
    const other = pairOpponent(ctx.peer!, save);
    const mine = actor(v) === save.ids.indexOf(ctx.peer!.me().id);
    return h(
      'a',
      { class: `game-card${mine ? ' hot' : ''}`, href: '#/pair' },
      miniBoard(v.board, companiesOf(v.options)),
      h(
        'div',
        { class: 'gc-main' },
        h('div', { class: 'gc-title' }, tr('vs', { names: other })),
        h('div', { class: 'gc-status' }, mine ? h('b', null, tr('card.yourTurn')) : tr('card.waiting', { name: other })),
        h('div', { class: 'gc-meta' }, ago(save.updated)),
      ),
    );
  }

  render();
  void ctx.refreshGames().then(render);
  let timer = window.setInterval(() => {
    if (document.visibilityState === 'visible') void ctx.refreshGames().then(render);
  }, POLL);
  const wake = () => {
    if (document.visibilityState === 'visible') void ctx.refreshGames().then(render);
  };
  document.addEventListener('visibilitychange', wake);
  return {
    el,
    destroy() {
      clearInterval(timer);
      timer = 0;
      document.removeEventListener('visibilitychange', wake);
    },
  };
}

/** Still the generated name: suggest choosing one, so friends recognise you. */
function nameHint(ctx: Ctx): HTMLElement | null {
  if (!nameGenerated()) return null;
  return h(
    'section',
    { class: 'push-card name-card' },
    icon('users', 22),
    h(
      'div',
      null,
      h('b', null, tr('home.nameTitle', { name: ctx.me() })),
      h('p', null, tr('home.nameText')),
      h('div', { class: 'row' }, h('button', { class: 'btn primary small', onclick: () => ctx.go('#/settings') }, tr('home.nameDo'))),
    ),
  );
}

function section(title: string, items: Child[], cls = ''): HTMLElement {
  return h('section', { class: `home-section ${cls}` }, h('h2', null, title), h('div', { class: 'cards' }, ...items));
}

function opponentsSection(ctx: Ctx, opponents: Opponent[]): HTMLElement {
  return h(
    'section',
    { class: 'home-section' },
    h('h2', null, tr('home.again')),
    h(
      'div',
      { class: 'chips' },
      ...opponents.map((o) => h('button', { class: 'chip', onclick: () => newGameDialog(ctx, [o]) }, icon('plus', 14), displayName(o.name))),
    ),
  );
}

/** A ticker line: per company of the game (`companies`) its price (active ones first, the dearest first), on a loop. */
function tickerContent(board: readonly number[] | null, names: string[], companies: Companies): Child[] {
  return withCompanies(companies, () => tickerLine(board, names));
}

function tickerLine(board: readonly number[] | null, names: string[]): Child[] {
  const sizes = board ? chainSizes(board) : null;
  const order = Array.from({ length: CHAIN_COUNT }, (_, c) => c);
  if (sizes) order.sort((a, b) => Number(sizes[b] > 0) - Number(sizes[a] > 0) || sharePrice(b, sizes[b]) - sharePrice(a, sizes[a]));
  const items = order.map((c) => {
    const size = sizes ? sizes[c] : 2;
    const live = size > 0;
    return h(
      'span',
      { class: `tick${live ? '' : ' off'}` },
      chainTag(c),
      tierStars(c),
      h('b', null, live ? money(sharePrice(c, size)) : '—'),
      sizes ? h('small', null, live ? tr('co.size', { n: size }) : tr('co.inactive')) : null,
    );
  });
  return [
    h(
      'div',
      { class: 'ticker-label' },
      h('span', null, board ? tr('home.ticker') : tr('home.tickerStart')),
      board && names.length ? h('small', null, tr('vs', { names: joinNames(names) })) : null,
    ),
    h('div', { class: 'ticker-view' }, h('div', { class: 'ticker-track' }, ...items, ...items.map((el) => el.cloneNode(true) as HTMLElement))),
  ];
}

/** The city on the home screen: every company's building on one street, the biggest in the middle. */
function skyline(): HTMLElement {
  const street: [number, number][] = [
    [LOOSE, 0],
    [0, 0],
    [2, 1],
    [5, 2],
    [6, 3],
    [3, 1],
    [1, 0],
    [4, 0],
    [LOOSE, 0],
  ];
  return h(
    'div',
    { class: 'skyline', attrs: { 'aria-hidden': 'true' } },
    ...street.map(([kind, hq], i) => {
      const el = buildingIcon(kind, { hq, seed: i + 3 });
      el.style.setProperty('--i', String(i));
      return el;
    }),
  );
}

/** A small picture of a board, for the game list. */
export function miniBoard(board: readonly number[], companies: Companies): HTMLCanvasElement {
  const cell = 7;
  const gap = 1;
  const canvas = h('canvas', { class: 'mini', width: COLS * (cell + gap) + gap, height: ROWS * (cell + gap) + gap });
  const ctx2 = canvas.getContext('2d');
  if (!ctx2) return canvas;
  const css = getComputedStyle(document.documentElement);
  const empty = css.getPropertyValue('--lot').trim() || '#e8e0d0';
  const loose = css.getPropertyValue('--loose').trim() || '#a59f94';
  for (let t = 0; t < board.length; t++) {
    const v = board[t];
    ctx2.fillStyle = v === LOOSE ? loose : v >= 0 && v < CHAIN_COUNT ? CHAIN_SETS[companies][v].color : empty;
    ctx2.fillRect(gap + (t % COLS) * (cell + gap), gap + Math.floor(t / COLS) * (cell + gap), cell, cell);
  }
  return canvas;
}

/**
 * A new online game: how many players, the two-player market rule, the companies, whether cash and shares are secret,
 * and earlier opponents to invite.
 */
export function newGameDialog(ctx: Ctx, invite: Opponent[] = []): void {
  let max = Math.max(2, invite.length + 1);
  let market = true;
  let companies = savedCompanies();
  let secrecy: Secrecy = {};
  const picked = new Set(invite.map((o) => o.pid));
  const opponents = ctx.games()?.opponents ?? [];
  dialog(tr('new.title'), (d) => {
    const body = h('div', { class: 'form' });
    const draw = () => {
      fill(
        body,
        h('label', { class: 'field-label' }, tr('lobby.max')),
        h(
          'div',
          { class: 'seg' },
          ...Array.from({ length: RULES.maxPlayers - 1 }, (_, i) => i + 2).map((n) =>
            h('button', { class: n === max ? 'on' : '', onclick: () => ((max = Math.max(n, picked.size + 1)), draw()) }, String(n)),
          ),
        ),
        max === 2
          ? h(
              'label',
              { class: 'switch' },
              h('input', { type: 'checkbox', checked: market, onchange: (e: Event) => (market = (e.target as HTMLInputElement).checked) }),
              h('span', null, tr('lobby.market'), h('small', null, tr('lobby.marketHint'))),
            )
          : null,
        ...companiesField(companies, (c) => ((companies = c), draw())),
        ...secrecyFields(secrecy, (c) => ((secrecy = { ...secrecy, ...c }), draw())),
        opponents.length
          ? [
              h('label', { class: 'field-label' }, tr('new.invite')),
              h(
                'div',
                { class: 'chips' },
                ...opponents.map((o) =>
                  h(
                    'button',
                    {
                      class: `chip${picked.has(o.pid) ? ' on' : ''}`,
                      onclick: () => {
                        if (picked.has(o.pid)) picked.delete(o.pid);
                        else if (picked.size < RULES.maxPlayers - 1) picked.add(o.pid);
                        max = Math.max(max, picked.size + 1);
                        draw();
                      },
                    },
                    picked.has(o.pid) ? icon('check', 14) : icon('plus', 14),
                    displayName(o.name),
                  ),
                ),
              ),
              h('p', { class: 'hint' }, tr('new.inviteHint')),
            ]
          : h('p', { class: 'hint' }, tr('new.hint')),
        h(
          'button',
          {
            class: 'btn primary wide',
            onclick: async (e: Event) => {
              (e.target as HTMLButtonElement).disabled = true;
              saveCompanies(companies);
              const a = await call({ t: 'create', max, options: { market, companies, ...secrecy }, invite: [...picked] });
              const game = gameOf(a);
              if (!game) {
                toast(tr(`error.${a.ok ? 'no_game' : a.code}` as 'error.offline'), 'error');
                (e.target as HTMLButtonElement).disabled = false;
                return;
              }
              d.close();
              void ctx.refreshGames();
              ctx.go(`#/game/${game.id}`);
            },
          },
          tr('new.create'),
        ),
      );
    };
    draw();
    return [body];
  });
}

/** Join a game with its code. */
export function joinDialog(ctx: Ctx, prefill = ''): void {
  dialog(tr('join.title'), (d) => {
    const input = h('input', {
      class: 'code-input',
      value: prefill,
      maxLength: CODE_LENGTH,
      placeholder: 'ABCDE',
      autocomplete: 'off',
      attrs: { autocapitalize: 'characters', spellcheck: 'false', 'aria-label': tr('join.title'), inputmode: 'text' },
    });
    input.addEventListener('input', () => {
      input.value = input.value
        .toUpperCase()
        .split('')
        .filter((ch) => CODE_CHARS.includes(ch))
        .join('');
    });
    const form = h('form', { class: 'form' }, h('p', { class: 'hint' }, tr('join.text')), input, h('button', { class: 'btn primary wide', type: 'submit' }, tr('join.do')));
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const a = await call({ t: 'join', code: input.value });
      const game = gameOf(a);
      if (!game) {
        toast(tr(`error.${a.ok ? 'no_game' : a.code}` as 'error.offline'), 'error');
        return;
      }
      d.close();
      void ctx.refreshGames();
      ctx.go(`#/game/${game.id}`);
    });
    requestAnimationFrame(() => input.focus());
    return [form];
  });
}

/** A game against the computer: how many opponents and how good, the market rule, the companies, what's secret. */
export function localDialog(ctx: Ctx): void {
  const saved = LocalGame.saved();
  let bots = Number(prefs.get('lq.bots') ?? 1);
  let level = Number(prefs.get('lq.level') ?? 1) as 0 | 1;
  let market = prefs.get('lq.market') !== '0';
  let companies = savedCompanies();
  let secrecy: Secrecy = {};
  dialog(tr('local.title'), (d) => {
    const body = h('div', { class: 'form' });
    const draw = () =>
      fill(
        body,
        saved && saved.state.phase !== 'over'
          ? h('button', { class: 'btn outline wide', onclick: () => (d.close(), ctx.go('#/local')) }, icon('play', 16), tr('local.resume'))
          : null,
        h('label', { class: 'field-label' }, tr('local.bots')),
        h('div', { class: 'seg' }, ...[1, 2, 3, 4, 5].map((n) => h('button', { class: n === bots ? 'on' : '', onclick: () => ((bots = n), draw()) }, String(n)))),
        h('label', { class: 'field-label' }, tr('local.level')),
        h(
          'div',
          { class: 'seg' },
          h('button', { class: level === 0 ? 'on' : '', onclick: () => ((level = 0), draw()) }, tr('local.easy')),
          h('button', { class: level === 1 ? 'on' : '', onclick: () => ((level = 1), draw()) }, tr('local.normal')),
        ),
        bots === 1
          ? h(
              'label',
              { class: 'switch' },
              h('input', { type: 'checkbox', checked: market, onchange: (e: Event) => (market = (e.target as HTMLInputElement).checked) }),
              h('span', null, tr('lobby.market'), h('small', null, tr('lobby.marketHint'))),
            )
          : null,
        ...companiesField(companies, (c) => ((companies = c), draw())),
        ...secrecyFields(secrecy, (c) => ((secrecy = { ...secrecy, ...c }), draw())),
        h(
          'button',
          {
            class: 'btn primary wide',
            onclick: () => {
              prefs.set('lq.bots', String(bots));
              prefs.set('lq.level', String(level));
              prefs.set('lq.market', market ? '1' : '0');
              saveCompanies(companies);
              const names = trList('botNames').slice(0, bots);
              LocalGame.create(ctx.me(), names, level, { market, companies, ...secrecy });
              countLocalGame(bots + 1);
              d.close();
              ctx.go(`#/local?${Date.now()}`);
            },
          },
          saved && saved.state.phase !== 'over' ? tr('local.newReplace') : tr('local.start'),
        ),
      );
    draw();
    return [body];
  });
}
