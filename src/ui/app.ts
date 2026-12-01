import { useCompanies } from '../config';
import { LocalGame, OnlineGame, loadOnline } from '../game/host';
import { PairGame } from '../game/pair';
import { lang, tr } from '../i18n';
import { call, fetchGames, gameOf } from '../net/client';
import { ensureClaimed, nameGenerated, playerName, renameTo, setAccountEmail, useName } from '../net/identity';
import { peerLink } from '../net/peer';
import type { GamesAnswer } from '../net/protocol';
import { refreshPush } from '../net/push';
import { countVisit } from '../net/stats';
import { startCalm, stir } from './calm';
import type { Ctx, Screen } from './ctx';
import { dialog, h, icon, toast } from './dom';
import { gameScreen } from './game';
import { homeScreen, localDialog } from './home';
import { pairDialog, pairOnline, settlePair, watchPairing } from './pair';
import { rulesScreen } from './rules';
import { settingsScreen } from './settings';

/**
 * The app: a hash router over the screens (#/, #/game/12, #/local, #/pair, #/rules, #/settings), the games list everybody
 * shares, and start-up (claiming your name, invitation links ?join=CODE, links from pushes and mails ?game=12).
 */
export function startApp(root: HTMLElement): void {
  startCalm();
  // The page doesn't zoom, only the board does (zoom.ts). iOS ignores user-scalable=no in the viewport (index.html),
  // but not a cancelled pinch.
  for (const type of ['gesturestart', 'gesturechange']) document.addEventListener(type, (e) => e.preventDefault(), { passive: false });
  let games: GamesAnswer | null = null;
  let screen: Screen | null = null;
  let claimed: Promise<unknown> = Promise.resolve();
  let routeId = 0;

  const ctx: Ctx = {
    go(route) {
      if (location.hash === route) void show();
      else location.hash = route;
    },
    me: () => playerName(),
    games: () => games,
    peer: peerLink(() => playerName()),
    async refreshGames() {
      await claimed;
      const a = await fetchGames(lang());
      if (!a.ok) return;
      games = a.data;
      if (ctx.peer) settlePair(ctx.peer, games.games);
      if (games.name) useName(games.name);
      setAccountEmail(games.email);
      void refreshPush(games.vapid);
    },
  };

  function mount(next: Screen): void {
    screen?.destroy();
    screen = next;
    root.replaceChildren(next.el);
    window.scrollTo(0, 0);
    stir();
  }

  async function show(): Promise<void> {
    const id = ++routeId;
    useCompanies('liquidate'); // a game screen switches to its game's companies
    const hash = location.hash.replace(/\?.*$/, '') || '#/';
    const game = /^#\/game\/(\d+)$/.exec(hash);
    if (game) {
      mount(loading());
      await claimed;
      const detail = await loadOnline(Number(game[1]));
      if (id !== routeId) return;
      if (typeof detail === 'string') {
        toast(tr(`error.${detail}` as 'error.offline'), 'error');
        ctx.go('#/');
        return;
      }
      mount(gameScreen(new OnlineGame(detail), ctx));
    } else if (hash === '#/local') {
      const local = LocalGame.resume(playerName());
      if (!local) {
        ctx.go('#/');
        localDialog(ctx);
        return;
      }
      mount(gameScreen(local, ctx));
    } else if (hash === '#/pair') {
      // Two phones without a network (the iPhone app).
      screen?.destroy(); // the game that was open lets go of its copy first
      screen = null;
      const online = ctx.peer ? pairOnline(ctx.peer) : null;
      if (online !== null) {
        ctx.go(`#/game/${online}`); // it waits on the server for the other phone
        return;
      }
      const pair = ctx.peer ? PairGame.open(ctx.peer) : null;
      if (!pair) {
        ctx.go('#/');
        pairDialog(ctx);
        return;
      }
      mount(gameScreen(pair, ctx));
    } else if (hash === '#/rules') mount(rulesScreen(ctx));
    else if (hash === '#/settings') mount(settingsScreen(ctx));
    else mount(homeScreen(ctx));
  }

  window.addEventListener('hashchange', () => void show());
  watchPairing(ctx);

  // Links: ?join=CODE (an invitation) and ?game=12 (from a push or a mail) become routes.
  const params = new URLSearchParams(location.search);
  const joinCode = (params.get('join') ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const openGame = params.get('game');
  if (joinCode || openGame) history.replaceState(null, '', location.pathname + (openGame ? `#/game/${Number(openGame)}` : location.hash));

  claimed = ensureClaimed();
  countVisit();
  void show();
  if (joinCode) void welcomeJoin(joinCode);
  else void ctx.refreshGames();

  // The service worker: a push while the game is open (a toast instead of a notification), or a tapped notification.
  navigator.serviceWorker?.addEventListener('message', (e: MessageEvent<{ t: string; url?: string; title?: string; body?: string }>) => {
    const url = e.data.url ? new URL(e.data.url) : null;
    const target = url?.searchParams.get('game');
    const route = target ? `#/game/${Number(target)}` : '#/';
    if (e.data.t === 'open') ctx.go(route);
    if (e.data.t === 'push') {
      void ctx.refreshGames();
      if (location.hash.replace(/\?.*$/, '') === route) window.dispatchEvent(new Event('focus')); // the open game polls now
      else toast(`**${e.data.title ?? ''}** ${e.data.body ?? ''}`, 'info', () => ctx.go(route));
    }
  });

  /** Opened from an invitation link: choose a name first if you never did, then join and open the game. */
  async function welcomeJoin(code: string): Promise<void> {
    await claimed;
    const join = async () => {
      const a = await call({ t: 'join', code });
      const game = gameOf(a);
      void ctx.refreshGames();
      if (game) ctx.go(`#/game/${game.id}`);
      else toast(tr(`error.${a.ok ? 'no_game' : a.code}` as 'error.offline'), 'error');
    };
    if (!nameGenerated()) return join();
    dialog(tr('welcome.title'), (d) => {
      const input = h('input', { type: 'text', value: playerName(), maxLength: 16, attrs: { 'aria-label': tr('settings.name'), autocomplete: 'nickname' } });
      const form = h(
        'form',
        { class: 'form' },
        h('p', { class: 'lead' }, tr('welcome.text')),
        h('label', { class: 'field-label' }, tr('settings.name')),
        input,
        h('button', { class: 'btn primary wide', type: 'submit' }, icon('play', 16), tr('welcome.join')),
      );
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        if (input.value.trim() !== playerName()) {
          const r = await renameTo(input.value);
          if (r === 'taken' || r === 'refused') {
            toast(tr(r === 'taken' ? 'name.taken' : 'name.refused'), 'error');
            return;
          }
        }
        d.close();
        await join();
      });
      return [form];
    });
  }
}

function loading(): Screen {
  return { el: h('div', { class: 'screen loading' }, h('div', { class: 'spinner' }), h('p', null, tr('loading'))), destroy() {} };
}
