/**
 * Two phones without a server (npm test): src/game/pair.ts over src/net/peer.ts, with a wire that lives in memory
 * instead of in the air. Both phones must always end up with the same game, whatever was lost on the way.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { botAction } from '../../src/core/bot';
import { type OpenView, type State, actor, apply, newGame, openViewFor, viewActor } from '../../src/core/engine';
import { Rng } from '../../src/core/rng';
import {
  type Move,
  type PairMessage,
  type PairSave,
  PAIR_VERSION,
  PairGame,
  dealPair,
  keepPair,
  mergeMoves,
  readPair,
  replay,
  sameMoves,
  savedPair,
} from '../../src/game/pair';
import { Link, type PeerInfo, type Store, type Wire, type WireEvent } from '../../src/net/peer';

/** The air between phones: every wire that is started hears the others; `cut` takes one out of reach. */
function air() {
  const phones = new Map<string, { me: PeerInfo; tell: (e: WireEvent) => void; on: boolean; reach: boolean }>();
  const sees = (a: string, b: string) => a !== b && phones.get(a)!.on && phones.get(b)!.on && phones.get(a)!.reach && phones.get(b)!.reach;
  const meet = (id: string) => {
    for (const [other, p] of phones) {
      if (!sees(id, other)) continue;
      p.tell({ t: 'join', id, name: phones.get(id)!.me.name });
      phones.get(id)!.tell({ t: 'join', id: other, name: p.me.name });
    }
  };
  const part = (id: string) => {
    for (const [other, p] of phones) {
      if (other === id || !p.on) continue;
      p.tell({ t: 'leave', id });
      phones.get(id)!.tell({ t: 'leave', id: other });
    }
  };
  return {
    wire(): Wire {
      let id = '';
      let tell: (e: WireEvent) => void = () => {};
      return {
        start(me) {
          id = me.id;
          phones.set(id, { me, tell, on: true, reach: phones.get(id)?.reach ?? true });
          meet(id);
        },
        stop() {
          part(id);
          phones.get(id)!.on = false;
        },
        send(to, text) {
          if (sees(id, to)) phones.get(to)!.tell({ t: 'msg', from: id, text });
        },
        listen(l) {
          tell = l;
        },
      };
    },
    cut(id: string) {
      part(id);
      phones.get(id)!.reach = false;
    },
    mend(id: string) {
      phones.get(id)!.reach = true;
      meet(id);
    },
    /** The phone's system refuses the search (or allows it again). */
    deny(id: string, denied = true) {
      phones.get(id)!.tell({ t: 'trouble', why: denied ? 'denied' : '' });
    },
  };
}

function memory(): Store {
  const kept = new Map<string, string>();
  return { get: (k) => kept.get(k) ?? null, set: (k, v) => void kept.set(k, v), remove: (k) => void kept.delete(k) };
}

/** Two phones in the same air, with a game dealt by `a` and kept on both. */
function table(seed = 0) {
  const sky = air();
  const a = new Link(sky.wire(), () => ({ id: 'aaa', name: 'Thomas' }), memory());
  const b = new Link(sky.wire(), () => ({ id: 'bbb', name: 'Bram' }), memory());
  const game = dealPair(a.me(), b.me(), { market: true }, '1');
  if (seed) game.seed = seed;
  keepPair(a.store, game);
  keepPair(b.store, game);
  return { sky, a, b, game };
}

/** What a computer player would do on this phone (nothing is secret in these games, so its view is an open one). */
const move = (host: PairGame, rng: Rng) => botAction(host.detail.view as OpenView, rng);

/** Let the bots play on both phones until the game is over (or `turns` actions were played). */
async function play(hosts: PairGame[], rng: Rng, turns = Infinity): Promise<void> {
  for (let n = 0; n < turns; n++) {
    const v = hosts[0].detail.view!;
    const seat = viewActor(v);
    if (seat < 0) return;
    const host = hosts.find((h) => h.detail.you === seat)!;
    assert.equal(await host.act(move(host, rng)), null);
    if (hosts.every((h) => h.connected)) same(hosts[0], hosts[1], `after move ${hosts[0].detail.view!.moves}`);
  }
}

function same(a: PairGame, b: PairGame, what: string): void {
  const [x, y] = [a.detail.view!, b.detail.view!];
  assert.deepEqual({ ...x, you: 0, hand: [] }, { ...y, you: 0, hand: [] }, what);
}

test('two phones play a whole game and agree at every move', async () => {
  for (const seed of [11, 12, 13]) {
    const { a, b } = table(seed);
    const [ha, hb] = [PairGame.open(a)!, PairGame.open(b)!];
    assert.equal(ha.detail.you, 0);
    assert.equal(hb.detail.you, 1);
    assert.ok(ha.connected && hb.connected);
    let changes = 0;
    hb.onChange(() => changes++);
    await play([ha, hb], new Rng(seed));
    assert.equal(ha.detail.status, 'over');
    assert.equal(hb.detail.status, 'over');
    assert.ok(changes > 20);
    assert.deepEqual(ha.detail.view!.result, hb.detail.view!.result);
    // Each sees their own tiles only.
    assert.notDeepEqual(ha.detail.view!.hand, hb.detail.view!.hand);
    // And what they kept is the same game.
    assert.ok(sameMoves(savedPair(a.store)!.moves, savedPair(b.store)!.moves));
  }
});

test('a phone that was out of reach catches up when it is back', async () => {
  const { sky, a, b } = table(21);
  const [ha, hb] = [PairGame.open(a)!, PairGame.open(b)!];
  const rng = new Rng(5);
  await play([ha, hb], rng, 6);
  sky.cut('bbb');
  assert.ok(!ha.connected && !hb.connected);
  assert.equal(ha.detail.seats[1].online, false);
  // Whoever is on turn plays on alone, until it's the other's turn.
  const lonely = [ha, hb].find((h) => viewActor(h.detail.view!) === h.detail.you)!;
  const other = lonely === ha ? hb : ha;
  while (viewActor(lonely.detail.view!) === lonely.detail.you) assert.equal(await lonely.act(move(lonely, rng)), null);
  assert.ok(lonely.detail.view!.moves > other.detail.view!.moves);
  // The other can't play for them.
  assert.equal(await other.act({ t: 'place', tile: other.detail.view!.hand[0] }), 'turn');
  sky.mend('bbb');
  assert.ok(ha.connected && hb.connected);
  same(ha, hb, 'after reconnecting');
  await play([ha, hb], rng);
  same(ha, hb, 'at the end');
  assert.equal(hb.detail.status, 'over');
});

test('a phone that closed the game gets it back as it is now', async () => {
  const { a, b } = table(31);
  let [ha, hb] = [PairGame.open(a)!, PairGame.open(b)!];
  const rng = new Rng(7);
  await play([ha, hb], rng, 9);
  hb.close();
  const moves = savedPair(b.store)!.moves.length;
  // The other plays on while it's their turn.
  while (viewActor(ha.detail.view!) === 0) await ha.act(move(ha, rng));
  hb = PairGame.open(b)!;
  if (ha.detail.view!.moves > moves) assert.ok(hb.detail.view!.moves > moves);
  same(ha, hb, 'after opening again');
  // Even with one phone's storage a move behind, the other's copy brings it back.
  ha.close();
  ha = PairGame.open(a)!;
  same(ha, hb, 'both opened again');
});

test('giving up while out of reach ends the game on both phones', async () => {
  const { sky, a, b } = table(41);
  const [ha, hb] = [PairGame.open(a)!, PairGame.open(b)!];
  const rng = new Rng(9);
  await play([ha, hb], rng, 8);
  sky.cut('aaa');
  const onTurn = [ha, hb].find((h) => viewActor(h.detail.view!) === h.detail.you)!;
  const waiting = onTurn === ha ? hb : ha;
  // The one on turn plays on; the one waiting gives up meanwhile.
  await onTurn.act(move(onTurn, rng));
  assert.equal(await waiting.act({ t: 'resign' }), null);
  assert.equal(waiting.detail.status, 'over');
  assert.equal(onTurn.detail.status, 'active');
  sky.mend('aaa');
  assert.equal(onTurn.detail.status, 'over');
  same(ha, hb, 'after giving up');
  assert.deepEqual(onTurn.detail.view!.resigned, [waiting.detail.you]);
  assert.ok(!ha.apart && !hb.apart);
});

test('lists of moves merge the same from both sides', () => {
  const m = (seat: number, tile: number): Move => ({ seat, action: { t: 'place', tile } });
  const out = (seat: number): Move => ({ seat, action: { t: 'resign' } });
  const base = [m(0, 1), m(1, 2), m(0, 3)];
  const both = (x: Move[], y: Move[]) => {
    const [p, q] = [mergeMoves(x, y), mergeMoves(y, x)];
    assert.ok((p === null && q === null) || (p !== null && q !== null && sameMoves(p, q)));
    return p;
  };
  assert.ok(sameMoves(both(base, base)!, base));
  assert.ok(sameMoves(both(base, base.slice(0, 1))!, base));
  assert.ok(sameMoves(both([], base)!, base));
  // Gave up where the other played on: the game ends there.
  assert.ok(sameMoves(both([...base, m(1, 4), m(1, 5)], [...base, out(0)])!, [...base, out(0)]));
  // Both gave up: the lower seat's counts.
  assert.ok(sameMoves(both([...base, out(1)], [...base, out(0)])!, [...base, out(0)]));
  // Two different moves at the same point: not the same game.
  assert.equal(both([...base, m(1, 4)], [...base, m(1, 5)]), null);
  // The order of an action's fields doesn't matter.
  assert.ok(sameMoves([{ seat: 0, action: { t: 'buy', chains: [1], end: true } }], [{ seat: 0, action: { end: true, chains: [1], t: 'buy' } }]));
});

test('a phone refuses what is not a game, and says so when the games cannot be made one', async () => {
  const { a, b, game } = table(51);
  assert.equal(readPair(null), null);
  assert.equal(readPair({ ...game, ids: ['x', 'x'] }), null);
  assert.equal(readPair({ ...game, moves: [{ seat: 0 }] }), null);
  assert.equal(readPair({ ...game, seed: 'abc' }), null);
  assert.deepEqual(readPair(JSON.parse(JSON.stringify(game))), game);
  // A move the rules refuse.
  assert.equal(replay({ ...game, moves: [{ seat: 0, action: { t: 'found', chain: 0 } }] }), null);
  const [ha, hb] = [PairGame.open(a)!, PairGame.open(b)!];
  const before = hb.detail.view!.moves;
  a.send('bbb', { t: 'game', game: { ...game, moves: [{ seat: 0, action: { t: 'found', chain: 0 } }] } } satisfies PairMessage);
  assert.equal(hb.detail.view!.moves, before);
  assert.ok(hb.apart);
  // Another game's moves are not this game's.
  a.send('bbb', { t: 'game', game: { ...game, id: 'other', moves: [] } } satisfies PairMessage);
  // The real game goes on, and that clears it.
  await play([ha, hb], new Rng(3), 4);
  same(ha, hb, 'after a bad message');
  assert.ok(!hb.apart || hb.detail.view!.moves === before);
});

test('a game is only opened by the two phones it was dealt to', () => {
  const { a, game } = table(61);
  const sky = air();
  const c = new Link(sky.wire(), () => ({ id: 'ccc', name: 'Carla' }), memory());
  keepPair(c.store, game);
  assert.equal(PairGame.open(c), null);
  assert.ok(PairGame.open(a));
});

test('a phone that may not search says so, until it may again', () => {
  const { sky, a, b } = table(71);
  const [ha, hb] = [PairGame.open(a)!, PairGame.open(b)!];
  let heard = 0;
  a.on((e) => e.t === 'trouble' && heard++);
  let drawn = 0;
  ha.onChange(() => drawn++);
  assert.equal(a.trouble(), null);
  sky.deny('aaa');
  sky.deny('aaa');
  assert.equal(a.trouble(), 'denied');
  assert.ok(ha.denied && !hb.denied);
  assert.equal(heard, 1);
  assert.equal(drawn, 1);
  sky.deny('aaa', false);
  assert.equal(a.trouble(), null);
  assert.ok(!ha.denied);
  assert.equal(heard, 2);
  // A link that stopped starts without trouble.
  sky.deny('aaa');
  ha.close();
  hb.close();
});

/**
 * The games kept in pair-games.json: for every PAIR_VERSION, whole games as an app of that version dealt and played
 * them, with what they came to. Today's rules must play this version's games to the same end; if they don't, an app
 * built now and one built before would let a game run apart, and PAIR_VERSION has to go up so they refuse each other.
 *
 *   PAIR_GAMES=write npm test     after raising PAIR_VERSION: plays and keeps this version's games
 */
interface Kept {
  v: string;
  game: PairSave;
  end: string;
}
const KEPT = new URL('./pair-games.json', import.meta.url);

/** What a game came to, as a short fingerprint of everything the rules decide. */
const endOf = (s: State): string =>
  createHash('sha256')
    .update(JSON.stringify([s.board, s.players.map((p) => [p.cash, p.shares, p.hand]), s.pile, s.phase, s.moves, s.resigned, s.result]))
    .digest('hex')
    .slice(0, 16);

function playedOut(seed: number, market: boolean): Kept {
  const game: PairSave = { ...dealPair({ id: 'aaa', name: 'Thomas' }, { id: 'bbb', name: 'Bram' }, { market }), id: `kept-${seed}`, seed, created: 0, updated: 0 };
  const s = newGame(seed, 2, game.options);
  const rng = new Rng(seed);
  while (s.phase !== 'over') {
    const seat = actor(s);
    const action = botAction(openViewFor(s, seat), rng);
    assert.equal(apply(s, seat, action), null);
    game.moves.push({ seat, action });
  }
  return { v: PAIR_VERSION, game, end: endOf(s) };
}

test("this version's kept games still play out the same", () => {
  let kept: Kept[] = existsSync(KEPT) ? JSON.parse(readFileSync(KEPT, 'utf8')) : [];
  if (process.env.PAIR_GAMES === 'write') {
    kept = [...kept.filter((k) => k.v !== PAIR_VERSION), ...[101, 102, 103, 104, 105, 106, 107, 108].map((seed) => playedOut(seed, seed % 2 === 1))];
    writeFileSync(KEPT, `[\n${kept.map((k) => `  ${JSON.stringify(k)}`).join(',\n')}\n]\n`);
  }
  const mine = kept.filter((k) => k.v === PAIR_VERSION);
  const how = 'the rules changed: raise PAIR_VERSION in src/game/pair.ts, then run PAIR_GAMES=write npm test';
  assert.ok(mine.length >= 8, `no kept games for version ${PAIR_VERSION}: run PAIR_GAMES=write npm test`);
  for (const k of mine) {
    const game = readPair(k.game);
    assert.ok(game, 'a kept game is no game any more');
    const state = replay(game);
    assert.ok(state, `${k.game.id}: a move is refused now; ${how}`);
    assert.equal(state.phase, 'over');
    assert.equal(endOf(state), k.end, `${k.game.id} ends differently now; ${how}`);
  }
});
