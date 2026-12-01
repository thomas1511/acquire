import { CHAIN_COUNT, CHAINS, RULES, companiesOf, useCompanies } from '../config';
import { adjacentChains, classify, playable, tileLabel } from '../core/board';
import type { BotLevel } from '../core/bot';
import { type Action, type Ev, type View, canEnd, mine, netWorth, viewActor } from '../core/engine';
import { type GameHost, LocalGame, OnlineGame } from '../game/host';
import { PAIR_ID, PairGame } from '../game/pair';
import { askGoOnline, deniedNotice, pairDialog } from './pair';
import { displayName, joinNames, money, ordinal, tr } from '../i18n';
import { LIVE_URL, call, gameOf } from '../net/client';
import { inApp } from '../net/peer';
import { prefs } from '../prefs';
import { BoardView } from './board';
import type { Ctx, Screen } from './ctx';
import { type NameOf, describe, turnsOf } from './describe';
import { stir } from './calm';
import { type Bonus, type Scene, playScene } from './cinematic';
import { finaleOf, openingOf, playFinale, playOpening } from './finale';
import { castSeats, portrait, portraitEl } from './portrait';
import { type Child, clearMoments, confirmDialog, dialog, fill, h, icon, splash, toast } from './dom';
import { FLIGHT_MS, clearFx, coinsTo, confetti, floatAt, flyTile, landRing, shake, still } from './fx';
import { lobbyView } from './lobby';
import { emblem } from './logo';
import { actionPanel, canNudge, previewOf, sortTiles } from './panels';
import { logPanel } from './log';
import { chatPanel, companiesPanel, playersPanel, portfolioPanel } from './side';
import { setSound, sfx, soundOn } from './sound';
import { playTrade, tradesOf } from './trade';
import { type ValueCard, openValueCard } from './valuecard';

type Tab = 'companies' | 'players' | 'log' | 'chat';

/** A player in the bar at the top: name, cash (counting up or down when it changes), whose turn. */
interface Pod {
  el: HTMLElement;
  dot: HTMLElement;
  avatar: HTMLElement;
  name: HTMLElement;
  cash: HTMLElement;
  amount: Text;
  place: HTMLElement;
  /** Whose portrait the avatar shows. */
  face: string;
  value: number;
  raf: number;
  timer: number;
}

/** The game screen: the board, your tiles, what to do now, and beside it the companies, players, log and chat. */
export function gameScreen(host: GameHost, ctx: Ctx): Screen {
  useCompanies(companiesOf(host.detail.options));
  let selected = -1;
  let cart: number[] = [];
  let sales: number[] = [];
  let sell = 0;
  let trade = 0;
  let endAfter = false;
  let busy = false;
  let tab: Tab = (prefs.get('lq.tab') as Tab) || 'companies';
  if (tab === 'chat' && host.kind !== 'online') tab = 'log';
  const seenKey = `lq.seen.${host.detail.id}`;
  // Where you were in the log when you opened the game (an end you haven't seen yet plays when you open it), whether
  // you've seen this game's opening and its end.
  const seenAtStart = Number(prefs.get(seenKey) ?? -1);
  const openKey = host.kind === 'local' ? 'lq.open.local' : `lq.open.${host.detail.id}`;
  const finKey = `lq.fin.${host.detail.id}`;
  let sinceShown = false;
  // Effects of the latest change: how long the board waits for a flying tile, when cash starts counting, which
  // companies changed size (their row on the exchange flashes), whether your rack should hop (your turn began).
  let wait = 0;
  let countDelay = 0;
  let bumped = new Set<number>();
  /** Cash a player's column doesn't show yet (paid during a scene, or a trade still on its ticket): it counts later. */
  const held = new Map<number, number>();
  /** While another player's trade is on screen the turn hasn't passed yet: the top bar still shows this view's turn. */
  let turnShown: View | null = null;
  /** While the closing bell plays the top bar stays on the turn before the end: the places come with its standings. */
  let closingShown: View | null = null;
  let trading = 0;
  let turnTimer = 0;
  let hop = false;
  let shownHand: number[] | null = null;
  let shownShares: number[] | null = null;
  let bannerKey = '';
  /** Which panel the action host shows (renderAction). */
  let panelKey = '';
  const timers = new Set<number>();
  const later = (ms: number, fn: () => void): number => {
    const id = window.setTimeout(() => {
      timers.delete(id);
      fn();
    }, ms);
    timers.add(id);
    return id;
  };

  const board = new BoardView((t) => pick(t));
  const title = h('div', { class: 'tb-title' });
  const chip = h('span', { class: 'status-chip' });
  const pods = h('div', { class: 'pods', attrs: { role: 'list', 'aria-label': tr('tab.players') } });
  const banner = h('div', { class: 'turn-banner', attrs: { role: 'status' } });
  let podList: Pod[] = [];
  const since = h('div', { class: 'since-host' });
  const handEl = h('div', { class: 'hand', attrs: { 'aria-label': tr('hand') } });
  const folio = h('div', { class: 'folio-host' });
  const actionHost = h('div', { class: 'action-host', attrs: { 'aria-live': 'polite' } });
  // Choosing a company (found, survivor, order) stops the game: the panel then sits over the board, not beside it.
  const chooser = h('div', { class: 'chooser', hidden: true, attrs: { role: 'dialog', 'aria-modal': 'true' } });
  const tabs = h('nav', { class: 'tabs', attrs: { role: 'tablist' } });
  const panels = {
    companies: h('section', { class: 'side-panel p-companies' }),
    players: h('section', { class: 'side-panel p-players' }),
    log: h('section', { class: 'side-panel p-log' }),
    chat: h('section', { class: 'side-panel p-chat' }),
  };
  const side = h('aside', { class: 'side' }, tabs, ...Object.values(panels));
  // Over your tiles a head; on mid-sized screens, once you've picked a tile, a short confirm button sits in it, so you
  // needn't scroll down to what to do now (renderAction). Phones have the dock for that (placeAction).
  const confirmBtn = h('button', { class: 'btn primary small rack-go', type: 'button', hidden: true, onclick: () => selected >= 0 && void act({ t: 'place', tile: selected }) }, icon('check', 16), tr('confirm'));
  const rack = h('div', { class: 'rack' }, h('header', { class: 'rack-head' }, h('h3', null, tr('hand')), confirmBtn), handEl);
  // Your desk under the board: your tiles and your shares (beside each other when there's room, style.css).
  const desk = h('div', { class: 'desk' }, rack, folio);
  const play = h('main', { class: 'play' }, since, h('div', { class: 'board-wrap' }, board.el), desk);
  // V switches the board between the city and the top view, W opens or closes the value card (not while typing, e.g. in
  // the chat).
  const viewKey = (e: KeyboardEvent) => {
    const key = e.key.toLowerCase();
    if ((key !== 'v' && key !== 'w') || e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
    if ((e.target as HTMLElement | null)?.closest('input, textarea, select, [contenteditable]')) return;
    if (key === 'w') toggleCard();
    else board.toggleView();
  };
  document.addEventListener('keydown', viewKey);
  const lobbyHost = h('div', { class: 'lobby-host' });
  const grid = h('div', { class: 'game-grid' }, play, side);
  // The top bar is one console: back and the game on the left, the players as a scoreboard, the menu; under it a strip
  // with whose turn it is.
  const header = h(
    'header',
    { class: 'topbar game-top' },
    h(
      'div',
      { class: 'tb-row' },
      h('button', { class: 'icon-btn tb-btn', onclick: () => ctx.go('#/'), attrs: { 'aria-label': tr('back') } }, icon('back')),
      title,
      pods,
      chip,
      h('button', { class: 'icon-btn tb-btn', onclick: () => toggleCard(), title: tr('value.open'), attrs: { 'aria-label': tr('value.title') } }, icon('chart')),
      h('button', { class: 'icon-btn tb-btn', onclick: () => menu(), attrs: { 'aria-label': tr('menu') } }, icon('gear')),
    ),
    banner,
  );
  const el = h('div', { class: 'screen game-screen' }, header, lobbyHost, grid, chooser);
  // What to do now: on wide screens at the top of the right column, beside the board; on mid-sized ones right under your
  // tiles, your shares after it. On phones it docks at the bottom of the screen, where your thumb is, and only while
  // there's something for you to do: as it comes and goes and changes size nothing on the page moves (the page gets
  // room for it at the end, --dock). Outside .play, whose container query would hold a fixed element.
  const wide = matchMedia('(min-width: 1000px)');
  const phone = matchMedia('(max-width: 640px)');
  const placeAction = () => {
    el.classList.toggle('docking', phone.matches);
    if (wide.matches) side.prepend(actionHost);
    else if (phone.matches) chooser.before(actionHost);
    else rack.after(actionHost);
  };
  placeAction();
  wide.addEventListener('change', placeAction);
  phone.addEventListener('change', placeAction);
  const dockSize = new ResizeObserver(() => el.style.setProperty('--dock', `${phone.matches ? actionHost.offsetHeight : 0}px`));
  dockSize.observe(actionHost);

  const name: NameOf = (seat) => displayName(host.detail.seats[seat]?.name ?? '');
  castSeats(() => host.detail.seats.map((s) => displayName(s.name))); // no two players at this table share a face

  function pick(tile: number): void {
    const v = host.detail.view;
    if (!v || v.phase !== 'place' || viewActor(v) !== v.you || !v.hand.includes(tile)) return;
    const kind = classify(v.board, tile);
    if (!playable(kind)) {
      toast(tr(kind === 'dead' ? 'tip.dead' : 'tip.blocked', { tile: tileLabel(tile) }));
      return;
    }
    selected = selected === tile ? -1 : tile;
    if (selected >= 0) sfx('pick');
    render();
  }

  async function act(action: Action): Promise<void> {
    if (busy) return;
    busy = true;
    render();
    const error = await host.act(action);
    busy = false;
    // The new state was drawn while busy (buttons off): draw what to do now again.
    if (host.detail.status !== 'lobby' && host.detail.view) renderAction();
    if (error) {
      toast(tr(`error.${error}` as 'error.offline'), 'error');
      return;
    }
    markSeen();
  }

  /**
   * Note that you've seen the game as it is. The "since you were away" card stays until you put it away: taking it away
   * by itself would move the whole board up under your finger.
   */
  function markSeen(): void {
    const v = host.detail.view;
    if (v) prefs.set(seenKey, String(v.log.length));
  }

  async function nudge(): Promise<void> {
    const a = await call<{ ok: boolean; sent: boolean }>({ t: 'nudge', id: host.detail.id });
    if (!a.ok) toast(tr(`error.${a.code}` as 'error.offline'), 'error');
    else toast(a.data.sent ? tr('nudge.sent', { name: name(viewActor(host.detail.view!)) }) : tr('nudge.none'), a.data.sent ? 'good' : 'info');
  }

  async function again(): Promise<void> {
    if (host instanceof LocalGame) {
      const d = host.detail;
      const level = (Number(prefs.get('lq.level') ?? 1) as BotLevel) ?? 1;
      LocalGame.create(ctx.me(), d.seats.slice(1).map((s) => s.name), level, d.options);
      ctx.go(`#/local?${Date.now()}`);
      return;
    }
    if (host.kind === 'pair') {
      // Back to "Nearby": whoever taps the other first deals the next game.
      ctx.go('#/');
      pairDialog(ctx);
      return;
    }
    const a = await call({ t: 'rematch', id: host.detail.id });
    const game = gameOf(a);
    if (game) ctx.go(`#/game/${game.id}`);
    else toast(tr(`error.${a.ok ? 'no_game' : a.code}` as 'error.offline'), 'error');
  }

  function menu(): void {
    const d = host.detail;
    dialog(tr('menu'), (dlg) => [
      h(
        'div',
        { class: 'menu-list' },
        h('button', { class: 'menu-item', onclick: () => (dlg.close(), ctx.go('#/rules')) }, icon('book'), tr('rules.title')),
        h('button', { class: 'menu-item', onclick: () => (dlg.close(), ctx.go('#/settings')) }, icon('gear'), tr('settings.title')),
        h(
          'button',
          { class: 'menu-item', onclick: () => (setSound(!soundOn()), dlg.close()) },
          icon(soundOn() ? 'mute' : 'sound'),
          tr(soundOn() ? 'sound.off' : 'sound.on'),
        ),
        host instanceof PairGame
          ? h(
              'button',
              {
                class: 'menu-item',
                onclick: () => {
                  prefs.set('lq.awake', awakeOn() ? '0' : '1');
                  dlg.close();
                  toast(tr(awakeOn() ? 'awake.onHint' : 'awake.offHint'));
                  render();
                },
              },
              icon('phone'),
              tr(awakeOn() ? 'awake.off' : 'awake.on'),
            )
          : null,
        host instanceof PairGame && d.status === 'active'
          ? h('button', { class: 'menu-item', onclick: () => (dlg.close(), void askGoOnline(ctx)) }, icon('users'), tr('online.go'))
          : null,
        d.code ? h('button', { class: 'menu-item', onclick: () => (dlg.close(), shareCode(d.code)) }, icon('share'), tr('lobby.share')) : null,
        d.status === 'active' && d.you >= 0
          ? h(
              'button',
              {
                class: 'menu-item danger',
                onclick: async () => {
                  dlg.close();
                  if (await confirmDialog(tr('resign.title'), tr('resign.text'), tr('resign.yes'), tr('cancel'), true)) void act({ t: 'resign' });
                },
              },
              icon('flag'),
              tr('resign.title'),
            )
          : null,
      ),
    ]);
  }

  /** The value card, while it's open: it follows the game (refreshed on every change). */
  let card: ValueCard | null = null;
  function toggleCard(): void {
    if (card) return card.close();
    card = openValueCard(
      () => (host.detail.status !== 'lobby' ? (host.detail.view ?? null) : null),
      () => (card = null),
    );
  }

  function setTab(t: Tab): void {
    tab = t;
    prefs.set('lq.tab', t);
    renderSide();
  }

  /** The top bar; a turn that passed flips the banner over after `delay` ms. */
  function renderTitle(delay = wait): void {
    const d = host.detail;
    const inGame = d.status !== 'lobby' && !!d.view;
    header.classList.toggle('in-game', inGame);
    chip.hidden = inGame;
    pods.hidden = !inGame;
    if (inGame) renderPods();
    renderBanner(delay);
    const others = d.seats.filter((s) => s.seat !== d.you).map((s) => displayName(s.name));
    title.replaceChildren(
      emblem(22),
      h(
        'span',
        { class: 'tb-name' },
        h('h1', null, 'Liquidate'),
        h('span', { class: 'tb-sub' }, host.kind === 'local' ? tr('vsComputer') : others.length ? tr('vs', { names: joinNames(others) }) : tr('lobby.title')),
      ),
    );
    const v = turnShown ?? closingShown ?? d.view;
    let text = '';
    let cls = 'status-chip';
    if (d.status === 'lobby') text = tr('chip.lobby');
    else if (v && v.phase === 'over') text = tr('chip.over');
    else if (v && viewActor(v) === v.you) {
      text = tr('chip.you');
      cls += ' mine';
    } else if (v) text = tr('chip.other', { name: name(viewActor(v)) });
    chip.className = cls;
    chip.textContent = text;
    document.title = cls.includes('mine') ? `● ${tr('chip.you')} · Liquidate` : 'Liquidate';
  }

  /** The bar under the players: whose turn it is and what they're doing; it flips over when the turn passes. */
  function renderBanner(delay: number): void {
    const d = host.detail;
    const v = turnShown ?? closingShown ?? d.view;
    const inGame = d.status !== 'lobby' && !!v;
    banner.hidden = !inGame;
    const playing = inGame && v!.phase !== 'over' && !closingShown;
    el.classList.toggle('my-turn', playing && viewActor(v!) === v!.you);
    el.classList.toggle('waiting', playing && viewActor(v!) !== v!.you);
    if (!inGame) return;
    const act = viewActor(v!);
    let cls = 'turn-banner';
    let who = act;
    let main: string;
    let sub = '';
    if (closingShown) {
      // The closing bell is on: who won comes with its standings.
      who = -1;
      cls += ' over';
      main = tr('cine.final');
    } else if (v!.phase === 'over') {
      const winners = (v!.result ?? []).filter((r) => r.place === 1);
      who = winners[0]?.seat ?? -1;
      cls += ' over';
      main = winners.some((r) => r.seat === v!.you) ? tr(winners.length > 1 ? 'over.tie' : 'over.won') : tr('over.title', { name: winners.map((r) => name(r.seat)).join(' & ') });
    } else if (act === v!.you) {
      cls += ' mine';
      main = tr('toast.yourTurn');
      sub = task(v!);
    } else {
      cls += ' other';
      main = tr('chip.other', { name: name(act) });
      sub = v!.phase === 'dispose' ? tr('wait.dispose', { chain: CHAINS[v!.merge!.current].name }) : tr(`wait.${v!.phase}` as 'wait.place');
    }
    banner.className = cls;
    fill(
      banner,
      closingShown
        ? h('span', { class: 'tb-avatar' }, icon('bell', 18))
        : v!.phase === 'over' && who < 0
          ? h('span', { class: 'tb-avatar' }, icon('crown', 18))
          : h('span', { class: 'tb-avatar' }, who >= 0 ? portraitEl(name(who)) : null),
      h('span', { class: 'tb-text' }, h('b', null, main), sub ? h('span', null, sub) : null),
      cls.includes('other') ? h('span', { class: 'dots', attrs: { 'aria-hidden': 'true' } }, h('i'), h('i'), h('i')) : null,
    );
    const key = closingShown ? 'closing' : v!.phase === 'over' ? 'over' : String(act);
    if (bannerKey && key !== bannerKey && !still()) {
      banner.animate(
        [
          { transform: 'perspective(400px) rotateX(90deg)', opacity: 0.2 },
          { transform: 'perspective(400px) rotateX(-14deg)', opacity: 1, offset: 0.65 },
          { transform: 'perspective(400px) rotateX(0deg)' },
        ],
        { duration: 480, delay, easing: 'ease-out', fill: 'backwards' },
      );
    }
    bannerKey = key;
  }

  function renderPods(): void {
    const d = host.detail;
    const v = d.view!;
    if (podList.length !== v.players.length) {
      for (const pod of podList) cancelAnimationFrame(pod.raf);
      podList = v.players.map((p) => {
        const amount = document.createTextNode(p.cash === null ? masked() : money(p.cash));
        const pod: Pod = {
          el: h('div', { class: 'pod', attrs: { role: 'listitem' } }),
          dot: h('span', { class: 'dot' }),
          avatar: h('span', { class: 'avatar', attrs: { 'aria-hidden': 'true' } }),
          name: h('span', { class: 'pod-name' }),
          cash: h('span', { class: 'pod-cash' }, h('span', { class: 'coin' }), amount),
          amount,
          place: h('span', { class: 'place' }),
          face: '',
          value: p.cash ?? 0,
          raf: 0,
          timer: 0,
        };
        pod.el.append(pod.dot, pod.avatar, h('span', { class: 'pod-text' }, pod.name, pod.cash), pod.place);
        return pod;
      });
      pods.replaceChildren(...podList.map((p) => p.el));
    }
    const act = viewActor(turnShown ?? closingShown ?? v);
    const places = new Map(((turnShown ?? closingShown ?? v).result ?? []).map((r) => [r.seat, r.place]));
    v.players.forEach((p, seat) => {
      const pod = podList[seat];
      const info = d.seats[seat];
      pod.el.className = `pod${seat === act ? ' acting' : ''}${seat === v.you ? ' me' : ''}${v.resigned.includes(seat) ? ' out' : ''}`;
      const worth = netWorth(v, seat);
      pod.el.title = `${name(seat)}${seat === act ? ` · ${tr('turn.tag')}` : ''}${worth === null ? '' : ` · ${tr('worth', { amount: money(worth) })}`}`;
      pod.dot.hidden = !((d.id > 0 || d.id === PAIR_ID) && info);
      pod.dot.className = `dot${info?.online ? ' on' : ''}`;
      if (pod.face !== name(seat)) {
        pod.face = name(seat);
        pod.avatar.innerHTML = `<span class="portrait">${portrait(pod.face)}</span>`;
      }
      pod.name.textContent = name(seat);
      const place = places.get(seat);
      pod.place.hidden = place === undefined;
      if (place !== undefined) {
        pod.place.className = `place p${place}`;
        pod.place.textContent = ordinal(place);
      }
      pod.cash.classList.toggle('masked', p.cash === null);
      if (p.cash === null) {
        // The game keeps it secret: a masked amount; at the end it counts up from nothing.
        cancelAnimationFrame(pod.raf);
        pod.amount.textContent = masked();
        pod.value = 0;
        return;
      }
      const cash = p.cash - (held.get(seat) ?? 0);
      if (cash !== pod.value) countTo(pod, cash, countDelay);
    });
    if (act >= 0) podList[act]?.el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  /** Hold back `amount` of a player's cash: their column shows it when showCash() says so. */
  function holdCash(seat: number, amount: number): void {
    if (amount) held.set(seat, (held.get(seat) ?? 0) + amount);
  }

  /** Show `amount` of the cash held back for a player: their column counts to it. */
  function showCash(seat: number, amount: number): void {
    const left = held.get(seat);
    if (left === undefined) return; // let go already
    if (left - amount) held.set(seat, left - amount);
    else held.delete(seat);
    const pod = podList[seat];
    const known = host.detail.view?.players[seat]?.cash;
    if (known === null || known === undefined) return; // secret
    const cash = known - (held.get(seat) ?? 0);
    if (pod && cash !== pod.value) countTo(pod, cash);
  }

  /**
   * A trade by someone else is on screen: the top bar stays on `view`'s turn (whose turn, the banner, your glowing
   * board) until releaseTurn(). Should a ticket never end, everything shows after 15 s anyway.
   */
  function holdTurn(view: View): void {
    turnShown ??= view;
    trading++;
    clearTimeout(turnTimer);
    turnTimer = later(15_000, () => {
      trading = 1;
      held.clear();
      releaseTurn();
    });
  }

  /** The trade is done: the turn passes in the top bar, and your tiles hop if it's yours now. */
  function releaseTurn(): void {
    if (--trading > 0) return;
    trading = 0;
    clearTimeout(turnTimer);
    turnShown = null;
    if (host.detail.view && host.detail.status !== 'lobby') renderTitle(0);
    hopRack();
  }

  /** Let a pod's cash count to `to` after `delay` ms, green going up and red going down. */
  function countTo(pod: Pod, to: number, delay = 0): void {
    const from = Number(pod.amount.textContent?.replace(/\D/g, '')) || pod.value;
    pod.value = to;
    cancelAnimationFrame(pod.raf);
    clearTimeout(pod.timer);
    pod.timer = window.setTimeout(() => {
      pod.cash.classList.remove('up', 'down');
      pod.cash.classList.add(to > from ? 'up' : 'down');
      const start = performance.now();
      const step = (now: number) => {
        const k = Math.min(1, (now - start) / 900);
        const eased = 1 - (1 - k) ** 3;
        pod.amount.textContent = money(k < 1 ? Math.round((from + (to - from) * eased) / 100) * 100 : to);
        if (k < 1) pod.raf = requestAnimationFrame(step);
        else pod.timer = window.setTimeout(() => pod.cash.classList.remove('up', 'down'), 700);
      };
      pod.raf = requestAnimationFrame(step);
    }, delay);
  }

  function renderHand(): void {
    const v = host.detail.view!;
    rack.hidden = v.you < 0 || v.phase === 'over';
    if (rack.hidden) {
      handEl.replaceChildren();
      return;
    }
    const myTurn = v.phase === 'place' && viewActor(v) === v.you;
    const drawn = shownHand ? v.hand.filter((t) => !shownHand!.includes(t)) : [];
    shownHand = v.hand.slice();
    handEl.replaceChildren(
      ...sortTiles(v.hand).map((t, i) => {
        const kind = classify(v.board, t);
        const near = adjacentChains(v.board, t);
        let tag: Child = tr(`kind.${kind}` as 'kind.single');
        if (kind === 'grow') tag = h('span', { class: 'mini-tag', style: { '--c': CHAINS[near[0]].color } }, '+', h('i', null, CHAINS[near[0]].mark));
        return h(
          'button',
          {
            class: `tile k-${kind}${t === selected ? ' selected' : ''}${myTurn && playable(kind) ? ' can' : ''}${drawn.includes(t) ? ' drawn' : ''}`,
            type: 'button',
            disabled: !myTurn,
            data: { t },
            style: { '--i': String(i), '--delay': `${wait}ms` },
            onclick: () => pick(t),
            attrs: { 'aria-pressed': t === selected, 'aria-label': `${tileLabel(t)} · ${tr(`kind.${kind}` as 'kind.single')}` },
          },
          h('span', { class: 't-label' }, tileLabel(t)),
          h('span', { class: 't-kind' }, tag),
        );
      }),
      ...Array.from({ length: Math.max(0, 6 - v.hand.length) }, () => h('span', { class: 'tile empty' })),
    );
    hopRack();
  }

  /** Your shares, under your tiles; a company whose count just changed flashes. */
  function renderFolio(): void {
    const v = host.detail.view!;
    folio.hidden = v.you < 0 || v.phase === 'over';
    if (folio.hidden) {
      folio.replaceChildren();
      return;
    }
    const now = mine(v).shares;
    const before = shownShares;
    const changed = new Set(before ? now.flatMap((n, c) => (n !== before[c] ? [c] : [])) : []);
    shownShares = now.slice();
    folio.replaceChildren(portfolioPanel(v, changed, wait));
  }

  /** Your turn began: your tiles hop (once the top bar shows it's your turn). */
  function hopRack(): void {
    if (!hop || turnShown) return;
    hop = false;
    handEl.classList.add('hop');
    later(1600, () => handEl.classList.remove('hop'));
  }

  function renderBoard(origin = -1): void {
    const v = host.detail.view!;
    const hand = new Map<number, string>();
    if (v.you >= 0) for (const t of v.hand) hand.set(t, classify(v.board, t));
    const myPlace = v.phase === 'place' && viewActor(v) === v.you;
    const last = [...v.log].reverse().find((e) => e.k === 'place');
    board.update(
      {
        board: v.board,
        hand,
        selected: myPlace ? selected : -1,
        preview: myPlace && selected >= 0 ? previewOf(v, selected).color : -1,
        last: last && last.k === 'place' ? last.tile : -1,
        interactive: myPlace,
      },
      origin,
      wait,
    );
  }

  function renderAction(): void {
    const d = host.detail;
    const v = d.view!;
    // The confirm button over your tiles: shown while a tile is picked (redrawn here as that and busy change).
    confirmBtn.hidden = !(v.phase === 'place' && viewActor(v) === v.you && selected >= 0 && playable(classify(v.board, selected)));
    confirmBtn.disabled = busy;
    if (selected >= 0) confirmBtn.setAttribute('aria-label', tr('place.do', { tile: tileLabel(selected) }));
    const choosing = viewActor(v) === v.you && (v.phase === 'found' || v.phase === 'survivor' || v.phase === 'order');
    const fresh = choosing && chooser.hidden;
    if (fresh) {
      // It comes in once the tile has landed, under the top bar (whose turn it is stays in view).
      chooser.style.setProperty('--top', `${header.getBoundingClientRect().bottom}px`);
      chooser.style.setProperty('--delay', `${wait}ms`);
    }
    chooser.classList.toggle('settled', choosing && !fresh);
    chooser.hidden = !choosing;
    if (!choosing) chooser.replaceChildren();
    // The same panel drawn again (a tile picked, a share added, busy) comes in only once; waiting for someone is one
    // panel however many moves they make.
    const waiting = v.phase !== 'over' && viewActor(v) !== v.you;
    const key = choosing ? '' : waiting ? `wait ${viewActor(v)}` : `${v.phase} ${v.moves}`;
    actionHost.classList.toggle('settled', key !== '' && key === panelKey);
    panelKey = key;
    // The dock (phones) is away while you're only waiting; it slides up when there's something to do again, once the
    // last move has landed.
    const shown = actionHost.childElementCount > 0 && !actionHost.classList.contains('quiet');
    // Two phones: the dock also says so when the other phone is out of reach.
    const link = host instanceof PairGame ? (host.apart ? 'apart' : host.connected ? 'ok' : host.denied ? 'denied' : 'away') : undefined;
    const quiet = waiting && !(host.kind === 'online' && canNudge(d)) && (link === undefined || link === 'ok');
    // A locked phone drops the link, so the screen stays on while the two are playing (unless switched off in the menu).
    if (host instanceof PairGame) ctx.peer?.awake(awakeOn() && d.status === 'active' && host.connected);
    actionHost.classList.toggle('arrive', !quiet && !shown);
    actionHost.classList.toggle('quiet', quiet);
    actionHost.style.setProperty('--delay', `${wait}ms`);
    (choosing ? chooser : actionHost).replaceChildren(
      actionPanel({
        d,
        v,
        name,
        online: host.kind === 'online',
        link,
        denied: ctx.peer ? () => deniedNotice(ctx.peer!) : undefined,
        busy,
        selected,
        select: (t) => ((selected = t), render()),
        cart,
        sales,
        setCart: (c, s) => ((cart = c), (sales = s), renderAction()),
        sell,
        trade,
        setDispose: (s, t) => ((sell = s), (trade = t), renderAction()),
        endAfter,
        setEndAfter: (on) => ((endAfter = on), renderAction()),
        act: (a) => void act(a),
        nudge: () => void nudge(),
        again: () => void again(),
      }),
    );
    if (choosing) actionHost.replaceChildren();
  }

  function renderSide(): void {
    const d = host.detail;
    const v = d.view!;
    const items: [Tab, string][] = [
      ['companies', tr('tab.companies')],
      ['players', tr('tab.players')],
      ['log', tr('tab.log')],
    ];
    if (host.kind === 'online') items.push(['chat', d.chat.length ? `${tr('tab.chat')} · ${d.chat.length}` : tr('tab.chat')]);
    tabs.replaceChildren(
      ...items.map(([key, label]) =>
        h('button', { class: `tab t-${key}${tab === key ? ' on' : ''}`, attrs: { role: 'tab', 'aria-selected': tab === key }, onclick: () => setTab(key) }, label),
      ),
    );
    side.dataset.tab = tab;
    panels.companies.replaceChildren(
      h('h3', { class: 'side-title' }, tr('tab.companies')),
      companiesPanel(v, name, bumped, wait),
      h('button', { class: 'vc-link', type: 'button', onclick: () => toggleCard() }, icon('chart', 16), tr('value.title'), h('kbd', null, 'W')),
    );
    bumped = new Set();
    panels.players.replaceChildren(h('h3', { class: 'side-title' }, tr('tab.players')), playersPanel(d, v, name));
    panels.log.replaceChildren(logPanel(v, name));
    if (host.kind === 'online' && host instanceof OnlineGame) {
      panels.chat.replaceChildren(
        chatPanel(d, name, async (text) => {
          const error = await host.send({ t: 'chat', id: d.id, text });
          if (error) toast(tr(`error.${error}` as 'error.offline'), 'error');
          return !error;
        }),
      );
    }
  }

  /** "Since you were last here": the turns others played while you were away (a game can take days). */
  function renderSince(): void {
    const v = host.detail.view;
    if (!v || sinceShown || host.kind !== 'online') return;
    sinceShown = true;
    const seen = Number(prefs.get(seenKey) ?? -1);
    if (seen < 0) {
      prefs.set(seenKey, String(v.log.length));
      return;
    }
    if (seen >= v.log.length) return;
    const turns = turnsOf(v.log).filter((t) => t.from + t.events.length > seen && t.seat !== v.you);
    const lines = turns.flatMap((t) => t.events.filter((_, i) => t.from + i >= seen).map((e: Ev) => describe(e, name, v.you))).filter((x): x is Child[] => x !== null);
    if (!lines.length) return;
    since.replaceChildren(
      h(
        'section',
        { class: 'since' },
        h('h3', null, icon('history', 18), tr('since.title')),
        h('ul', null, ...lines.slice(-8).map((l) => h('li', null, ...l))),
        lines.length > 8 ? h('p', { class: 'muted small' }, tr('since.more', { n: lines.length - 8 })) : null,
        h('button', { class: 'btn ghost small', onclick: () => (markSeen(), since.replaceChildren()) }, tr('since.ok')),
      ),
    );
  }

  function render(origin = -1): void {
    const d = host.detail;
    renderTitle();
    if (d.status === 'lobby' || !d.view) {
      grid.hidden = true;
      actionHost.hidden = true;
      lobbyHost.hidden = false;
      lobbyHost.replaceChildren(lobbyView(host as OnlineGame, ctx));
      return;
    }
    grid.hidden = false;
    actionHost.hidden = false;
    lobbyHost.hidden = true;
    lobbyHost.replaceChildren();
    renderBoard(origin);
    renderHand();
    renderFolio();
    renderAction();
    renderSide();
    renderSince();
  }

  const stop = host.onChange((now, before) => {
    stir();
    if (host instanceof OnlineGame && host.error) {
      toast(tr(`error.${host.error}` as 'error.offline'), 'error');
      void ctx.refreshGames();
      ctx.go('#/');
      return;
    }
    useCompanies(companiesOf(now.options)); // the host may change them in the lobby
    const v = now.view;
    const old = before.view;
    let origin = -1;
    wait = 0;
    countDelay = 0;
    let effects: (() => void) | null = null;
    if (v && (!old || v.moves !== old.moves)) {
      selected = -1;
      cart = [];
      sales = [];
      sell = 0;
      trade = 0;
      endAfter = false;
      const fresh = old ? v.log.slice(old.log.length) : [];
      // The bonuses at the end are in the closing bell (finale.ts).
      const closing = v.phase === 'over' && !still();
      for (const e of fresh) {
        if (e.k === 'bonus' && e.seat === v.you && !closing) toast(tr('toast.bonus', { amount: money(e.amount), chain: CHAINS[e.chain].name }), 'good');
      }
      const mine = viewActor(v) === v.you && v.phase !== 'over';
      if (old) effects = playEffects(v, old, fresh);
      const placed = [...fresh].reverse().find((e) => e.k === 'place');
      if (placed?.k === 'place') origin = placed.tile;
      if (mine && old && viewActor(old) !== old.you) hop = true;
      if (host.kind === 'online' && fresh.length && mine) markSeen();
    }
    render(origin);
    effects?.();
    card?.refresh();
    // The game just started (it was in the lobby): the draw for who starts.
    if (v && !old) opening();
  });

  /** The opening (finale.ts), once per game on this device, while the first round is still being played. */
  function opening(): void {
    const d = host.detail;
    const v = d.view;
    if (!v || d.status === 'lobby' || v.phase === 'over' || v.turns >= v.players.length) return;
    if (prefs.get(openKey) === String(d.created)) return;
    prefs.set(openKey, String(d.created));
    const o = openingOf(v, name);
    if (!o || still()) return;
    // The computer players wait for it.
    host.hold?.(60_000);
    playOpening(o, { top: () => header.getBoundingClientRect().bottom, onEnd: () => host.hold?.(0) });
  }

  /** An online game that ended while you were away: its closing bell plays when you open it (once). */
  function closingOnOpen(): void {
    const v = host.detail.view;
    if (host.kind !== 'online' || !v || v.phase !== 'over' || prefs.get(finKey)) return;
    if (seenAtStart < 0 || seenAtStart >= v.log.length) return;
    prefs.set(finKey, '1');
    const fin = finaleOf(v, name);
    if (fin) playFinale(fin, { top: () => header.getBoundingClientRect().bottom });
  }

  /**
   * The show for one change: the placed tile flies in from whoever placed it, money and shares float at the players,
   * coins fly to whoever got paid, the exchange flashes, a merger shakes the board, a new company gets confetti,
   * another player's trade gets an order ticket out of their column (trade.ts; the turn passes after it), and your
   * turn, a merger, a new company and winning get a splash and a sound. Sets `wait` and `countDelay` for the render
   * that follows; the returned function starts the effects once the new state is drawn.
   */
  function playEffects(v: View, old: View, fresh: Ev[]): () => void {
    const podAt = podList.map((p) => p.el.getBoundingClientRect());
    const rackAt = new Map([...handEl.querySelectorAll<HTMLElement>('.tile[data-t]')].map((e) => [Number(e.dataset.t), e.getBoundingClientRect()]));
    const placed = [...fresh].reverse().find((e) => e.k === 'place');
    const from = placed?.k === 'place' ? (rackAt.get(placed.tile) ?? podAt[placed.seat]) : undefined;
    if (from && !still()) wait = FLIGHT_MS;
    const sizesBefore = sizesOf(old);
    const sizesNow = sizesOf(v);
    bumped = new Set(sizesNow.map((n, c) => (n !== sizesBefore[c] ? c : -1)).filter((c) => c >= 0));
    // Shares other players bought, sold, swapped or kept get a ticket of their own; the rest floats at the players.
    const trades = tradesOf(v, fresh);
    const traded = new Map(trades.map((t) => [t.seat, t]));
    // What each player got besides their trades: from their cash, or while that's secret from the log (bonuses and the
    // final cash-out are public). That also keeps the reveal at the end from looking like a windfall.
    const gains = v.players.map((p, seat) => {
      const was = old.players[seat]?.cash;
      if (p.cash !== null && was !== null) return p.cash - (was ?? p.cash) - (traded.get(seat)?.cash ?? 0);
      return fresh.reduce((sum, e) => sum + ((e.k === 'bonus' || e.k === 'cashout') && e.seat === seat ? e.amount : 0), 0);
    });
    const scenes = v.phase === 'over' ? [] : scenesOf(v, old, fresh, sizesBefore, sizesNow);
    // The scene that pays (a company founded, a takeover): the money comes from there.
    const paying = scenes.findIndex((s) => s.kind === 'found' || s.kind === 'merge' || s.kind === 'takeover');
    // The end: the closing bell settles it company by company, and the scoreboard counts along with it.
    const finale = v.phase === 'over' && old.phase !== 'over' && !still() ? finaleOf(v, name) : null;
    if (finale) {
      for (const p of finale.players) {
        gains[p.seat] -= p.cash - p.start;
        holdCash(p.seat, p.cash - p.start);
      }
      if (host.kind === 'online') prefs.set(finKey, '1');
      closingShown = old;
    }
    // Money waits for the scene (it pays from the bonuses on screen) and for the tickets; so do the computer players,
    // and while there's a ticket the turn doesn't pass yet in the top bar.
    if (paying >= 0) for (const [seat, g] of gains.entries()) holdCash(seat, g);
    else countDelay = wait + (gains.some((g) => g > 0) ? 700 : 0);
    for (const t of trades) holdCash(t.seat, t.cash);
    if (trades.length) holdTurn(old);
    if (scenes.length || trades.length) host.hold?.(60_000);

    /** Coins to whoever got paid, money and shares floating at each player, cash counting (what was held back). */
    const payout = (fromOf: (seat: number) => DOMRect | null, delay: number) => {
      const boardAt = placed?.k === 'place' ? board.cellRect(placed.tile) : board.el.getBoundingClientRect();
      // Floating amounts start under the top bar (players and turn banner), so they don't hide whose turn it is.
      const under = banner.parentElement!.getBoundingClientRect().bottom - 6;
      v.players.forEach((p, seat) => {
        const pod = podList[seat];
        if (!pod) return;
        const at = pod.el.getBoundingClientRect();
        const below = new DOMRect(at.x, at.y, at.width, Math.max(at.height, under - at.y));
        const shares: Child[] = [];
        const now = p.shares;
        const was = old.players[seat]?.shares ?? now;
        for (let c = 0; now && was && c < CHAIN_COUNT; c++) {
          const n = now[c] - was[c] - (traded.get(seat)?.shares[c] ?? 0);
          if (n) shares.push(h('span', { class: 'share-chip', style: { '--c': CHAINS[c].color } }, h('i', null, CHAINS[c].mark), `${n > 0 ? '+' : '−'}${Math.abs(n)}`));
        }
        const g = gains[seat];
        const arrive = delay + (g > 0 ? 650 : 0);
        if (g > 0) {
          coinsTo(fromOf(seat) ?? boardAt, at, Math.max(4, Math.min(14, Math.round(g / 1000))), delay);
          later(arrive, () => sfx('coin'));
        } else if (g < 0) later(delay, () => sfx('spend'));
        if (g || shares.length) floatAt(below, g > 0 || (g === 0 && shares.length > 0), arrive, g ? h('b', { class: 'money' }, `${g > 0 ? '+' : '−'}${money(Math.abs(g))}`) : null, ...shares);
        if (paying >= 0 && g) later(arrive, () => showCash(seat, g));
      });
    };

    /** The tickets of other players' trades, one after the other, each from their column; then `next`. */
    const playTrades = (i: number, next: () => void): void => {
      const t = trades[i];
      if (!t) return next();
      playTrade(t, name(t.seat), {
        from: () => podList[t.seat]?.el.getBoundingClientRect() ?? null,
        top: () => banner.parentElement!.getBoundingClientRect().bottom,
        quick: host.kind === 'local',
        onFile: () => showCash(t.seat, t.cash),
        onEnd: () => playTrades(i + 1, next),
      });
    };

    /** The top bar shows the end: the winner, the places. */
    const showEnd = () => {
      if (!closingShown) return;
      closingShown = null;
      renderTitle(0);
    };

    /** Your turn began, or the game ended. */
    const turnAndEnd = (delay: number) => {
      if (viewActor(v) === v.you && v.phase !== 'over' && viewActor(old) !== old.you) {
        later(delay, () => {
          // Online a turn can take days (and between two phones you look away): a splash. Against the computer it's your turn every few seconds: the banner,
          // the glowing board and the hopping rack say enough.
          if (host.kind !== 'local') splash(tr('toast.yourTurn'), 'gold');
          sfx('turn');
          navigator.vibrate?.(30);
          // Scrolled away from the board (phones)? Bring it back.
          const r = board.el.getBoundingClientRect();
          if (r.top < 0 || r.top > innerHeight * 0.6) window.scrollTo({ top: 0, behavior: still() ? 'auto' : 'smooth' });
        });
      }
      if (v.phase === 'over' && old.phase !== 'over' && finale) {
        later(delay, () =>
          playFinale(finale, {
            top: () => banner.parentElement!.getBoundingClientRect().bottom,
            onCash: (seat, amount) => showCash(seat, amount),
            onStandings: showEnd,
            // Whatever the scoreboard didn't count yet (skipped), it counts now.
            onEnd: () => {
              showEnd();
              for (const [seat, left] of [...held]) showCash(seat, left);
            },
          }),
        );
      } else if (v.phase === 'over' && old.phase !== 'over') {
        const won = v.result?.find((r) => r.seat === v.you)?.place === 1;
        later(delay + 400, () => {
          if (won) {
            splash(tr('over.won'), 'gold');
            sfx('win');
          }
          confetti(null, CHAINS.map((c) => c.color), won ? 90 : 40);
        });
      }
    };

    return () => {
      if (placed?.k === 'place' && from) {
        flyTile(tileLabel(placed.tile), from, board.cellRect(placed.tile));
        later(wait, () => {
          landRing(board.cellRect(placed.tile));
          sfx('place');
        });
      }
      for (const e of fresh) {
        if (e.k === 'grow') later(wait + 140, () => sfx('rise'));
        // A merger where the survivor still has to be chosen: only the bang (the scene comes with the choice).
        if (e.k === 'merge') later(wait + 120, () => (shake(board.el), scenes.length ? null : sfx('merge')));
      }
      // After the scenes and the tickets the turn passes: the top bar flips over, your turn, the end.
      const after = () =>
        playTrades(0, () => {
          if (!scenes.length && !trades.length) return turnAndEnd(wait + 200);
          host.hold?.(0);
          if (trades.length) releaseTurn();
          turnAndEnd(150);
        });
      if (!scenes.length) {
        payout(() => null, wait + 150);
        if (trades.length) later(wait + 150, after);
        else after();
        return;
      }
      if (paying < 0) payout(() => null, wait + 150);
      // The scenes one after the other; the one that pays lets the money fly from its bonuses.
      const sceneAt = (i: number): void => {
        if (i >= scenes.length) return after();
        playScene(scenes[i], {
          top: () => banner.parentElement!.getBoundingClientRect().bottom,
          onPay: i === paying ? (fromOf) => payout(fromOf, 0) : undefined,
          onEnd: () => sceneAt(i + 1),
        });
      };
      later(wait + 250, () => sceneAt(0));
    };
  }

  /**
   * The scenes for this change, in order: a company founded; a merger once its survivor is known (with the bonuses of
   * the first company taken over); each next company taken over in a merger of three or four, once its bonuses are
   * paid; a company that became safe; and the end coming within reach.
   */
  function scenesOf(v: View, old: View, fresh: Ev[], before: number[], now: number[]): Scene[] {
    const out: Scene[] = [];
    const bonusesOf = (chain: number): Bonus[] =>
      fresh.flatMap((b) => (b.k === 'bonus' && b.chain === chain ? [{ seat: b.seat, name: b.seat >= 0 ? name(b.seat) : tr('market'), amount: b.amount }] : []));
    const shown = new Set<number>();
    for (const e of fresh) {
      if (e.k === 'found') out.push({ kind: 'found', chain: e.chain, size: e.size, owner: name(e.seat) });
      else if (e.k === 'survivor') {
        const merge = [...v.log].reverse().find((x) => x.k === 'merge');
        if (merge?.k !== 'merge') continue;
        const gone = merge.chains.filter((c) => c !== e.chain);
        const paid = gone.find((c) => fresh.some((b) => b.k === 'bonus' && b.chain === c)) ?? -1;
        shown.add(paid);
        out.push({ kind: 'merge', survivor: e.chain, gone, owner: name(merge.seat), paid, bonuses: paid >= 0 ? bonusesOf(paid) : [] });
      } else if (e.k === 'bonus' && !shown.has(e.chain)) {
        shown.add(e.chain);
        const survivor = v.merge?.survivor ?? [...v.log].reverse().find((x) => x.k === 'survivor');
        const chain = typeof survivor === 'number' ? survivor : survivor?.k === 'survivor' ? survivor.chain : -1;
        if (chain >= 0) out.push({ kind: 'takeover', survivor: chain, chain: e.chain, bonuses: bonusesOf(e.chain) });
      }
    }
    const safe = now.flatMap((n, c) => (n >= RULES.safeSize && before[c] < RULES.safeSize ? [c] : []));
    const reach = canEnd(v.board) && !canEnd(old.board);
    const big = now.findIndex((n) => n >= RULES.endSize);
    // Every company safe now: the last one to get there says the end may come.
    safe.forEach((c, i) => out.push({ kind: 'safe', chain: c, size: now[c], end: reach && big < 0 && i === safe.length - 1 }));
    if (reach && (big >= 0 || !safe.length)) {
      const chain = big >= 0 ? big : now.indexOf(Math.max(...now));
      out.push({ kind: 'end', chain, size: now[chain], big: big >= 0 });
    }
    return out;
  }

  render();
  // Once the screen is on the page (the scenes start under the top bar).
  later(50, () => {
    opening();
    closingOnOpen();
  });
  return {
    el,
    destroy() {
      stop();
      if (host instanceof PairGame) ctx.peer?.awake(false);
      card?.close();
      clearMoments();
      clearFx();
      for (const id of timers) clearTimeout(id);
      for (const pod of podList) {
        cancelAnimationFrame(pod.raf);
        clearTimeout(pod.timer);
      }
      wide.removeEventListener('change', placeAction);
      phone.removeEventListener('change', placeAction);
      dockSize.disconnect();
      document.removeEventListener('keydown', viewKey);
      host.close();
      document.title = 'Liquidate';
    },
  };
}

/** What you're asked to do now, for the turn banner. */
function task(v: View): string {
  switch (v.phase) {
    case 'found':
      return tr('found.title');
    case 'survivor':
      return tr('survivor.title');
    case 'order':
      return tr('order.title');
    case 'dispose':
      return tr('dispose.title', { a: CHAINS[v.merge!.survivor].name, b: CHAINS[v.merge!.current].name });
    case 'buy':
      return tr('buy.title');
    default:
      return tr('place.title');
  }
}

/** Buildings per company. */
/** A cash amount the game keeps secret, as the scoreboard shows it ("€ ••••"). */
const masked = (): string => money(0).replace('0', '••••');

/** Two phones: keep the screen on while they are connected (the menu switches it off). */
const awakeOn = (): boolean => prefs.get('lq.awake') !== '0';

function sizesOf(v: View): number[] {
  const sizes = new Array<number>(CHAIN_COUNT).fill(0);
  for (const c of v.board) if (c >= 0 && c < CHAIN_COUNT) sizes[c]++;
  return sizes;
}

/** Share the join link (Web Share where there is one, else copy). */
export async function shareCode(code: string): Promise<void> {
  const url = `${inApp() ? LIVE_URL : `${location.origin}${location.pathname}`}?join=${code}`;
  const text = tr('lobby.shareText', { code });
  try {
    if (navigator.share) {
      await navigator.share({ title: 'Liquidate', text, url });
      return;
    }
  } catch {
    return; // cancelled
  }
  try {
    await navigator.clipboard.writeText(`${text} ${url}`);
    toast(tr('lobby.copied'), 'good');
  } catch {
    toast(url);
  }
}
