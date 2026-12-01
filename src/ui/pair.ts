import { PAIR_VERSION, type PairMessage, type PairSave, dealPair, dropPair, keepPair, readPair, replay, savedPair } from '../game/pair';
import { tr } from '../i18n';
import { call, gameOf } from '../net/client';
import { ensureClaimed } from '../net/identity';
import type { Peer, PeerInfo } from '../net/peer';
import type { GameSummary } from '../net/protocol';
import { prefs } from '../prefs';
import { companiesField, saveCompanies, savedCompanies } from './companies';
import type { Ctx } from './ctx';
import { type Dialog, confirmDialog, dialog, fill, h, icon, toast } from './dom';
import { portraitEl } from './portrait';
import { type Secrecy, secrecyFields } from './secrecy';

/**
 * Airplane mode (the iPhone app): two phones find each other without a network and play a game (src/game/pair.ts).
 * Both open this dialog; each sees the other in "Nearby"; one taps the other, the other says yes, and the game opens
 * on both (#/pair).
 *
 * A game can leave the phones later: "Go on online" (goOnline) takes it to the server, where it goes on as an ordinary
 * online game for when the two are no longer together.
 *
 * An invitation is not a game yet. The inviter deals one and sends it (`invite`); the other answers `accept`; only
 * then does the inviter keep the game and send it back (`game`), and the other keeps it when it arrives. So a game
 * never exists on one phone only because a message got lost: whoever misses a step simply has no game.
 */

/** The game I dealt and sent, waiting for a yes. */
let pending: PairSave | null = null;
/** The game I said yes to, waiting for the inviter to start it; the link is held meanwhile. */
let accepted: { id: string; release: () => void } | null = null;
/** The open dialog (if it is). */
let sheet: { d: Dialog; draw: () => void } | null = null;
/** The open question "… wants to play". */
let asking: { id: string; d: Dialog } | null = null;

const send = (peer: Peer, to: string, m: PairMessage): void => peer.send(to, m);

/** The game on this device that is still being played between the phones, if any (not one that went online). */
export function pairInPlay(peer: Peer): PairSave | null {
  const save = savedPair(peer.store);
  if (!save || !save.ids.includes(peer.me().id) || pairOnline(peer) !== null) return null;
  const state = replay(save);
  return state && state.phase !== 'over' ? save : null;
}

// ─── Going on online ─────────────────────────────────────────────────────────

/** "<pair id>:<game id>": the game on this device waits on the server, as that lobby, for the other phone. */
const ONLINE_KEY = 'lq.pair.online';

/** The id of the online lobby the game on this device moved to, or null if it is still the phones'. */
export function pairOnline(peer: Peer): number | null {
  const save = savedPair(peer.store);
  const [pair, game] = (peer.store.get(ONLINE_KEY) ?? '').split(':');
  return save && pair === save.id && Number(game) > 0 ? Number(game) : null;
}

/**
 * Your online games as the server has them now, against the game on this device: once it goes on online it is no
 * longer the phones' (it would run apart from the server's), and a lobby that was cancelled gives it back to them.
 */
export function settlePair(peer: Peer, games: readonly GameSummary[]): void {
  const save = savedPair(peer.store);
  const game = save ? games.find((g) => g.pair === save.id) : undefined;
  if (save && game && game.status !== 'lobby') dropPair(peer.store);
  if (save && game && game.status === 'lobby') peer.store.set(ONLINE_KEY, `${save.id}:${game.id}`);
  else if (peer.store.get(ONLINE_KEY) !== null) peer.store.remove(ONLINE_KEY);
}

/**
 * Take the game on this device to the server and open it there. The first phone gets a lobby that waits for the
 * other; the second one makes it go on (php/api.php, adoptRequest). The other phone hears it if it is in reach.
 */
export async function goOnline(ctx: Ctx): Promise<void> {
  const peer = ctx.peer;
  const save = peer ? savedPair(peer.store) : null;
  const seat = peer && save ? save.ids.indexOf(peer.me().id) : -1;
  if (!peer || !save || seat < 0) return;
  await ensureClaimed(); // a phone that was never online has no player yet
  const a = await call({ t: 'adopt', pair: { id: save.id, seed: save.seed, options: save.options, moves: save.moves }, seat });
  const game = gameOf(a);
  if (!game) {
    const code = a.ok ? 'no_game' : a.code;
    toast(tr(`error.${code}` as 'error.offline'), 'error');
    if (code === 'pair_taken') {
      // It goes on without this device: nothing to play here any more.
      dropPair(peer.store);
      peer.store.remove(ONLINE_KEY);
      ctx.go('#/');
    }
    return;
  }
  peer.send(save.ids[1 - seat], { t: 'online', id: save.id });
  if (game.status === 'lobby') peer.store.set(ONLINE_KEY, `${save.id}:${game.id}`);
  else {
    dropPair(peer.store);
    peer.store.remove(ONLINE_KEY);
  }
  void ctx.refreshGames();
  ctx.go(`#/game/${game.id}`);
}

/** The menu's "Go on online": say what it does first. */
export async function askGoOnline(ctx: Ctx): Promise<void> {
  const save = ctx.peer ? savedPair(ctx.peer.store) : null;
  if (!ctx.peer || !save) return;
  const name = pairOpponent(ctx.peer, save);
  if (await confirmDialog(tr('online.title'), tr('online.text', { name }), tr('online.yes'), tr('cancel'))) await goOnline(ctx);
}

/** The game the other phone said it took online, asked about once. */
let followed = '';

/** The other phone took the game online: follow it? */
async function askFollow(ctx: Ctx, save: PairSave): Promise<void> {
  if (followed === save.id) return;
  followed = save.id;
  const name = pairOpponent(ctx.peer!, save);
  if (await confirmDialog(tr('online.askTitle', { name }), tr('online.askText', { name }), tr('online.yes'), tr('pair.no'))) await goOnline(ctx);
}

/** The other player's name in a game kept on this device. */
export const pairOpponent = (peer: Peer, save: PairSave): string => save.names[1 - save.ids.indexOf(peer.me().id)] ?? '';

function open(ctx: Ctx): void {
  sheet?.d.close();
  asking?.d.close();
  ctx.go(`#/pair?${Date.now()}`);
}

/** Listen for invitations and answers, wherever the app is (once, at start-up). */
export function watchPairing(ctx: Ctx): void {
  const peer = ctx.peer;
  if (!peer) return;
  peer.on((e) => {
    if (e.t === 'join') {
      // The game on this phone went online while the other was out of reach: say so now.
      const moved = savedPair(peer.store);
      if (moved && pairOnline(peer) !== null && moved.ids.includes(e.peer.id)) send(peer, e.peer.id, { t: 'online', id: moved.id });
    }
    if (e.t === 'join' || e.t === 'trouble') return sheet?.draw();
    if (e.t === 'leave') {
      if (pending?.ids[1] === e.id) pending = null;
      return sheet?.draw();
    }
    const m = e.data as Partial<PairMessage> | null;
    if (!m || typeof m !== 'object') return;
    if (m.t === 'invite') {
      const game = readPair(m.game);
      if (!game || game.moves.length || game.ids[0] !== e.from || game.ids[1] !== peer.me().id) return;
      if (game.v !== PAIR_VERSION) {
        send(peer, e.from, { t: 'decline', id: game.id, why: 'version' });
        toast(tr('pair.version'), 'error');
        return;
      }
      ask(peer, game);
    } else if (m.t === 'accept') {
      if (!pending || pending.id !== m.id || pending.ids[1] !== e.from) {
        if (typeof m.id === 'string') send(peer, e.from, { t: 'decline', id: m.id });
        return;
      }
      const game = pending;
      pending = null;
      keepPair(peer.store, game);
      send(peer, e.from, { t: 'game', game });
      open(ctx);
    } else if (m.t === 'decline') {
      if (pending && pending.id === m.id) {
        pending = null;
        toast(tr(m.why === 'version' ? 'pair.version' : 'pair.declined', { name: peer.peers().find((p) => p.id === e.from)?.name ?? '' }), m.why === 'version' ? 'error' : 'info');
        sheet?.draw();
      }
      const question = asking;
      if (question && question.id === m.id) {
        question.d.close();
        toast(tr('pair.withdrawn'));
      }
      const yes = accepted;
      if (yes && yes.id === m.id) {
        yes.release();
        accepted = null;
        toast(tr('pair.withdrawn'));
      }
    } else if (m.t === 'online') {
      const save = savedPair(peer.store);
      if (save && save.id === m.id && save.ids.includes(e.from) && save.ids.includes(peer.me().id) && pairOnline(peer) === null) void askFollow(ctx, save);
    } else if (m.t === 'game' && accepted) {
      const game = readPair(m.game);
      if (!game || game.id !== accepted.id || game.ids[0] !== e.from || !replay(game)) return;
      keepPair(peer.store, game);
      const { release } = accepted;
      accepted = null;
      open(ctx);
      // The game screen holds the link from here.
      setTimeout(release, 500);
    }
  });
}

/** How long "searching" goes on before the dialog says what to check (ms). */
const SLOW_AFTER = 10_000;

/** iOS doesn't let the app search: say so, with the way to Settings. */
export function deniedNotice(peer: Peer): HTMLElement {
  return h(
    'div',
    { class: 'notice denied' },
    h('p', null, tr('pair.denied')),
    h('button', { class: 'btn outline small', onclick: () => peer.openSettings() }, icon('gear', 16), tr('pair.settings')),
  );
}

/** "… wants to play": yes or no. */
function ask(peer: Peer, game: PairSave): void {
  asking?.d.close();
  let answered = false;
  const current = pairInPlay(peer);
  const d = dialog(
    tr('pair.askTitle', { name: game.names[0] }),
    (dlg) => [
      h('p', { class: 'lead' }, tr('pair.askText', { name: game.names[0] })),
      current ? h('p', { class: 'hint' }, tr('pair.replaces', { name: pairOpponent(peer, current) })) : null,
      h(
        'div',
        { class: 'row end' },
        h('button', { class: 'btn ghost', onclick: () => dlg.close() }, tr('pair.no')),
        h(
          'button',
          {
            class: 'btn primary',
            onclick: () => {
              answered = true;
              accepted?.release();
              accepted = { id: game.id, release: peer.hold() };
              send(peer, game.ids[0], { t: 'accept', id: game.id });
              dlg.close();
            },
          },
          icon('play', 16),
          tr('pair.yes'),
        ),
      ),
    ],
    () => {
      if (asking?.d === d) asking = null;
      if (!answered) send(peer, game.ids[0], { t: 'decline', id: game.id });
    },
  );
  asking = { id: game.id, d };
}

/** Airplane mode: who is nearby, and the rules of the game you'd start. */
export function pairDialog(ctx: Ctx): void {
  const peer = ctx.peer;
  if (!peer || sheet) return;
  const release = peer.hold();
  let market = prefs.get('lq.market') !== '0';
  let companies = savedCompanies();
  let secrecy: Secrecy = {};

  const invite = (other: PeerInfo): void => {
    prefs.set('lq.market', market ? '1' : '0');
    saveCompanies(companies);
    pending = dealPair(peer.me(), other, { market, companies, ...secrecy });
    send(peer, other.id, { t: 'invite', game: pending });
    draw();
  };
  const withdraw = (): void => {
    if (pending) send(peer, pending.ids[1], { t: 'decline', id: pending.id });
    pending = null;
  };

  // Nobody found after a while: say what to check (the app isn't told that wifi or bluetooth is off).
  let slow = false;
  let patience: ReturnType<typeof setTimeout> | undefined;

  const body = h('div', { class: 'form pair' });
  function draw(): void {
    const current = pairInPlay(peer!);
    const near = peer!.peers();
    if (near.length) {
      clearTimeout(patience);
      patience = undefined;
      slow = false;
    } else if (!slow && patience === undefined) patience = setTimeout(() => ((slow = true), draw()), SLOW_AFTER);
    fill(
      body,
      current
        ? h('button', { class: 'btn outline wide', onclick: () => open(ctx) }, icon('play', 16), tr('pair.resume', { name: pairOpponent(peer!, current) }))
        : null,
      h('p', { class: 'hint' }, tr('pair.how')),
      h('label', { class: 'field-label' }, tr('pair.nearby')),
      near.length
        ? h(
            'ul',
            { class: 'seats nearby' },
            ...near.map((p) => {
              const waiting = pending?.ids[1] === p.id;
              return h(
                'li',
                { class: 'joined' },
                h('span', { class: 'dot on' }),
                portraitEl(p.name, 'seat-face'),
                h('span', { class: 'seat-name' }, h('span', { class: 'near-name' }, p.name), waiting ? h('small', null, tr('pair.waiting')) : null),
                waiting
                  ? h('button', { class: 'btn ghost small', onclick: () => (withdraw(), draw()) }, tr('cancel'))
                  : h('button', { class: 'btn primary small', disabled: pending !== null, onclick: () => invite(p) }, icon('play', 14), tr('pair.play')),
              );
            }),
          )
        : peer!.trouble() === 'denied'
          ? deniedNotice(peer!)
          : h('p', { class: 'nearby-none' }, h('span', { class: 'pulse' }), tr('pair.searching')),
      !near.length && slow && !peer!.trouble() ? h('p', { class: 'hint nearby-check' }, tr('pair.check')) : null,
      current && near.length ? h('p', { class: 'hint' }, tr('pair.replaces', { name: pairOpponent(peer!, current) })) : null,
      h(
        'label',
        { class: 'switch' },
        h('input', { type: 'checkbox', checked: market, onchange: (e: Event) => (market = (e.target as HTMLInputElement).checked) }),
        h('span', null, tr('lobby.market'), h('small', null, tr('lobby.marketHint'))),
      ),
      ...companiesField(companies, (c) => ((companies = c), draw())),
      ...secrecyFields(secrecy, (c) => ((secrecy = { ...secrecy, ...c }), draw())),
    );
  }

  const d = dialog(
    tr('pair.title'),
    () => [body],
    () => {
      if (sheet?.d === d) sheet = null;
      clearTimeout(patience);
      withdraw();
      release();
    },
  );
  sheet = { d, draw };
  draw();
}
