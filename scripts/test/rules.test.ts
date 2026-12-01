/**
 * The rules, case by case (npm test). Boards are drawn as 9 rows of 12 characters: '.' empty, 'x' a loose building,
 * 'a'–'g' a company (index 0–6). Positions are tiles like '5C'.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CHAIN_COUNT, COLS, EMPTY, LOOSE, ROW_LETTERS, RULES, sharePrice } from '../../src/config';
import { chainSize, classify, groups, settle } from '../../src/core/board';
import { type Action, type Setup, type State, actor, apply, boardValid, checkSetup, importGame, newGame, viewFor } from '../../src/core/engine';

const T = (label: string): number => {
  const m = /^(\d+)([A-I])$/.exec(label)!;
  return ROW_LETTERS.indexOf(m[2]) * COLS + Number(m[1]) - 1;
};

/** A game in phase 'place' for player 0, with this board, these hands and an untouched draw pile. */
function game(rows: string[], hands: string[][], opts: { market?: boolean; cash?: number[]; shares?: number[][] } = {}): State {
  const s = newGame(1, hands.length, { market: opts.market ?? false });
  s.board = rows.join('').split('').map((ch) => (ch === '.' ? EMPTY : ch === 'x' ? LOOSE : ch.charCodeAt(0) - 97));
  assert.equal(s.board.length, 108);
  const used = new Set<number>(s.board.flatMap((c, t) => (c === EMPTY ? [] : [t])));
  s.players.forEach((p, i) => {
    p.hand = hands[i].map(T);
    p.hand.forEach((t) => used.add(t));
    p.cash = opts.cash?.[i] ?? RULES.startCash;
    p.shares = opts.shares?.[i] ?? new Array(CHAIN_COUNT).fill(0);
  });
  s.pile = Array.from({ length: 108 }, (_, t) => t).filter((t) => !used.has(t));
  s.turn = 0;
  s.phase = 'place';
  s.log = [];
  return s;
}

const play = (s: State, seat: number, action: Action) => {
  const error = apply(s, seat, action);
  assert.equal(error, null, `${JSON.stringify(action)} refused: ${error}`);
};

const empty = '............';

test('share prices follow the classic table', () => {
  assert.equal(sharePrice(0, 1), 0);
  assert.equal(sharePrice(0, 2), 200);
  assert.equal(sharePrice(0, 5), 500);
  assert.equal(sharePrice(0, 6), 600);
  assert.equal(sharePrice(0, 10), 600);
  assert.equal(sharePrice(0, 11), 700);
  assert.equal(sharePrice(0, 41), 1000);
  assert.equal(sharePrice(2, 2), 300);
  assert.equal(sharePrice(5, 2), 400);
  assert.equal(sharePrice(6, 60), 1200);
});

test('a new game deals everyone six tiles and starts with the tile closest to 1A', () => {
  for (let seed = 1; seed < 50; seed++) {
    const s = newGame(seed, 4, { market: true });
    assert.equal(s.options.market, false, 'market rule is for two players only');
    for (const p of s.players) assert.equal(p.hand.length, 6);
    const starts = s.log.filter((e) => e.k === 'start').map((e) => (e.k === 'start' ? e.tile : 0));
    const key = (t: number) => (t % COLS) * 9 + Math.floor(t / COLS);
    const first = starts.indexOf(starts.reduce((a, b) => (key(b) < key(a) ? b : a)));
    assert.equal(s.turn, first);
    assert.equal(s.pile.length, 108 - 4 - 24);
  }
});

test('classify: single, found, grow, merge, blocked, dead', () => {
  const s = game([`x${empty.slice(1)}`, `aa${empty.slice(2)}`, empty, empty, empty, empty, empty, empty, empty], [[]]);
  assert.equal(classify(s.board, T('5E')), 'single');
  assert.equal(classify(s.board, T('2A')), 'grow'); // touches a (and the loose 1A)
  // all seven companies exist: founding is blocked
  const full = game(
    ['aa.bb.cc.dd.', '............', 'ee.ff.gg....', '..........x.', empty, empty, empty, empty, empty],
    [['11D']],
  );
  assert.equal(classify(full.board, T('12D')), 'blocked');
  assert.equal(classify(full.board, T('11E')), 'blocked');
  assert.equal(classify(full.board, T('10E')), 'single');
  assert.equal(classify(full.board, T('3A')), 'merge');
  // two safe companies (11+) can never merge
  const safe = game(['aaaaaaaaaaa.', 'bbbbbbbbbbb.', empty, empty, empty, empty, empty, empty, empty], [[]]);
  assert.equal(classify(safe.board, T('12A')), 'grow');
  const dead = game(['aaaaaaaaaaaa', '...........b', 'bbbbbbbbbbbb', empty, empty, empty, empty, empty, empty], [[]]);
  assert.equal(chainSize(dead.board, 1), 13);
  assert.equal(classify(dead.board, T('1B')), 'dead');
});

test('founding a company gives a free share, if the bank has one', () => {
  const s = game([`x${empty.slice(1)}`, empty, empty, empty, empty, empty, empty, empty, empty], [['2A', '9I'], ['5E']]);
  play(s, 0, { t: 'place', tile: T('2A') });
  assert.equal(s.phase, 'found');
  assert.equal(apply(s, 0, { t: 'found', chain: 7 }), 'chain');
  play(s, 0, { t: 'found', chain: 5 });
  assert.equal(chainSize(s.board, 5), 2);
  assert.equal(s.players[0].shares[5], 1);
  assert.equal(s.phase, 'buy');

  const none = game([`x${empty.slice(1)}`, empty, empty, empty, empty, empty, empty, empty, empty], [['2A'], ['5E']], {
    shares: [new Array(7).fill(0), [0, 0, 0, 0, 0, 25, 0]],
  });
  play(none, 0, { t: 'place', tile: T('2A') });
  play(none, 0, { t: 'found', chain: 5 });
  assert.equal(none.players[0].shares[5], 0);
});

test('a merger: largest survives, bonuses, sell / trade / keep in turn order', () => {
  // a (index 0) has 3, b (index 1) has 4, both cheap: placing 4A merges them, b survives.
  const s = game(['aaa.bbbb....', empty, empty, empty, empty, empty, empty, empty, empty], [['4A'], ['9I'], ['8I']], {
    shares: [
      [4, 0, 0, 0, 0, 0, 0],
      [4, 0, 0, 0, 0, 0, 0],
      [1, 0, 0, 0, 0, 0, 0],
    ],
    cash: [1000, 1000, 1000],
  });
  play(s, 0, { t: 'place', tile: T('4A') });
  // a is size 3: price 300 (tier 0), majority 3000, minority 1500; seats 0 and 1 tie: (3000 + 1500) / 2 = 2250 -> 2300
  const bonuses = s.log.filter((e) => e.k === 'bonus');
  assert.deepEqual(
    bonuses.map((e) => (e.k === 'bonus' ? [e.seat, e.amount, e.rank] : [])),
    [
      [0, 2300, 1],
      [1, 2300, 1],
    ],
  );
  assert.equal(s.phase, 'dispose');
  assert.equal(actor(s), 0);
  assert.equal(apply(s, 0, { t: 'dispose', sell: 1, trade: 1 }), 'amount', 'odd trades are refused');
  assert.equal(apply(s, 0, { t: 'dispose', sell: 3, trade: 2 }), 'amount', 'more than held');
  play(s, 0, { t: 'dispose', sell: 2, trade: 2 });
  assert.equal(s.players[0].cash, 1000 + 2300 + 600);
  assert.equal(s.players[0].shares[0], 0);
  assert.equal(s.players[0].shares[1], 1);
  assert.equal(actor(s), 1);
  play(s, 1, { t: 'dispose', sell: 0, trade: 0 }); // keeps all 4
  assert.equal(actor(s), 2);
  play(s, 2, { t: 'dispose', sell: 1, trade: 0 });
  assert.equal(s.phase, 'buy');
  assert.equal(s.turn, 0);
  assert.equal(chainSize(s.board, 1), 8);
  assert.equal(chainSize(s.board, 0), 0);
  assert.equal(s.players[1].shares[0], 4, 'kept shares of a company that is gone');
});

test('sole holder gets both bonuses; a tie for second splits the minority bonus', () => {
  const sole = game(['aa.bbb......', empty, empty, empty, empty, empty, empty, empty, empty], [['3A'], ['9I']], {
    shares: [[2, 0, 0, 0, 0, 0, 0], new Array(7).fill(0)],
  });
  play(sole, 0, { t: 'place', tile: T('3A') });
  const b = sole.log.filter((e) => e.k === 'bonus');
  assert.equal(b.length, 1);
  assert.equal(b[0].k === 'bonus' && b[0].amount, 2000 + 1000); // size 2, tier 0: 2000 + 1000

  const second = game(['aa.bbb......', empty, empty, empty, empty, empty, empty, empty, empty], [['3A'], ['9I'], ['8I'], ['7I']], {
    shares: [
      [5, 0, 0, 0, 0, 0, 0],
      [2, 0, 0, 0, 0, 0, 0],
      [2, 0, 0, 0, 0, 0, 0],
      [2, 0, 0, 0, 0, 0, 0],
    ],
  });
  play(second, 0, { t: 'place', tile: T('3A') });
  const paid = second.log.flatMap((e) => (e.k === 'bonus' ? [[e.seat, e.amount, e.rank]] : []));
  // minority 1000 / 3 = 333.33 -> 400 each
  assert.deepEqual(paid, [
    [0, 2000, 1],
    [1, 400, 2],
    [2, 400, 2],
    [3, 400, 2],
  ]);
});

test('equal largest companies: the merger maker picks the survivor; equal defunct ones: the order', () => {
  const s = game(['aa.bb.......', '..c.........', '..c.........', empty, empty, empty, empty, empty, empty], [['3A'], ['9I']]);
  play(s, 0, { t: 'place', tile: T('3A') });
  assert.equal(s.phase, 'survivor');
  assert.equal(apply(s, 0, { t: 'survivor', chain: 5 }), 'chain');
  play(s, 0, { t: 'survivor', chain: 1 });
  assert.equal(s.phase, 'order');
  assert.equal(apply(s, 0, { t: 'order', chain: 1 }), 'chain');
  play(s, 0, { t: 'order', chain: 2 });
  // nobody holds shares: straight on to the next, and then to buying
  assert.equal(s.phase, 'buy');
  assert.equal(chainSize(s.board, 1), 7);
  const merged = s.log.find((e) => e.k === 'merged');
  assert.deepEqual(merged?.k === 'merged' && merged.gone, [0, 2]);
});

test('trading is limited by the shares left in the bank', () => {
  const s = game(['aa.bbb......', empty, empty, empty, empty, empty, empty, empty, empty], [['3A'], ['9I']], {
    shares: [
      [6, 0, 0, 0, 0, 0, 0],
      [0, 24, 0, 0, 0, 0, 0],
    ],
  });
  play(s, 0, { t: 'place', tile: T('3A') });
  assert.equal(apply(s, 0, { t: 'dispose', sell: 0, trade: 4 }), 'shares');
  play(s, 0, { t: 'dispose', sell: 4, trade: 2 });
  assert.equal(s.players[0].shares[1], 1);
});

test('two players with the market rule: the market holds 1–12 shares and keeps what it wins', () => {
  let marketWon = 0;
  for (let seed = 1; seed <= 30; seed++) {
    const s = game(['aa.bbb......', empty, empty, empty, empty, empty, empty, empty, empty], [['3A'], ['9I']], {
      market: true,
      shares: [[3, 0, 0, 0, 0, 0, 0], new Array(7).fill(0)],
    });
    s.options.market = true;
    s.rng = seed;
    const cash = s.players[0].cash;
    play(s, 0, { t: 'place', tile: T('3A') });
    const market = s.log.find((e) => e.k === 'market');
    assert.ok(market && market.k === 'market' && market.n >= 1 && market.n <= 12);
    const got = s.players[0].cash - cash;
    const n = market.k === 'market' ? market.n : 0;
    if (n > 3) assert.equal(got, 1000); // market majority, player minority
    if (n < 3) assert.equal(got, 2000);
    if (n === 3) assert.equal(got, 1500);
    if (n > 3) marketWon++;
  }
  assert.ok(marketWon > 0);
});

test('ending: only with a company of 41+ or all companies safe; final payout and standings', () => {
  const rows = ['aaaaaaaaaaaa', 'aaaaaaaaaaaa', 'aaaaaaaaaaaa', 'aaaa........', empty, '.bb.........', empty, empty, empty];
  const s = game(rows, [['9I'], ['8I']], {
    cash: [1000, 1000],
    shares: [
      [3, 1, 0, 0, 0, 0, 0],
      [3, 0, 0, 0, 0, 0, 0],
    ],
  });
  assert.equal(apply(s, 0, { t: 'end' }), 'cannot_end', 'a is 40 and b is not safe');
  s.board[T('5D')] = 0; // a: 41
  play(s, 0, { t: 'end' });
  assert.equal(s.phase, 'over');
  // a: 41, tier 0, price 1000: tie -> (10000 + 5000) / 2 = 7500 each, plus 3 x 1000
  // b: 2, tier 0, price 200: seat 0 sole holder gets 2000 + 1000, plus 200 for the share
  assert.equal(s.players[0].cash, 1000 + 7500 + 3000 + 3000 + 200);
  assert.equal(s.players[1].cash, 1000 + 7500 + 3000);
  assert.deepEqual(s.result, [
    { seat: 0, cash: 14700, place: 1 },
    { seat: 1, cash: 11500, place: 2 },
  ]);
});

test('a refused action leaves the state untouched', () => {
  const s = newGame(7, 2, { market: true });
  const before = JSON.stringify(s);
  const other = (s.turn + 1) % 2;
  assert.equal(apply(s, other, { t: 'place', tile: s.players[other].hand[0] }), 'turn');
  assert.equal(apply(s, s.turn, { t: 'buy', chains: [] }), 'phase');
  assert.equal(apply(s, s.turn, { t: 'place', tile: 999 }), 'tile');
  assert.equal(apply(s, s.turn, { t: 'nonsense' } as unknown as Action), 'bad_action');
  assert.equal(JSON.stringify(s), before);
});

test('dead tiles are swapped at the end of the turn', () => {
  const rows = ['aaaaaaaaaaaa', '...........b', 'bbbbbbbbbbbb', empty, empty, empty, empty, empty, empty];
  const s = game(rows, [['1B', '5F'], ['9I']]);
  play(s, 0, { t: 'place', tile: T('5F') });
  play(s, 0, { t: 'buy', chains: [] });
  const swap = s.log.find((e) => e.k === 'swap');
  assert.deepEqual(swap?.k === 'swap' && swap.tiles, [T('1B')]);
  assert.equal(s.players[0].hand.length, 6);
  assert.ok(!s.players[0].hand.includes(T('1B')));
});

test('buying: at most three, only existing companies, only what you can pay', () => {
  const s = game(['aa..........', empty, empty, empty, empty, empty, empty, empty, empty], [['9I'], ['8I']], { cash: [500, 6000] });
  play(s, 0, { t: 'place', tile: T('9I') });
  assert.equal(apply(s, 0, { t: 'buy', chains: [0, 0, 0, 0] }), 'amount');
  assert.equal(apply(s, 0, { t: 'buy', chains: [3] }), 'chain');
  assert.equal(apply(s, 0, { t: 'buy', chains: [0, 0, 0] }), 'cash');
  play(s, 0, { t: 'buy', chains: [0, 0] });
  assert.equal(s.players[0].cash, 100);
  assert.equal(s.players[0].shares[0], 2);
  assert.equal(s.turn, 1);
});

test('selling back to the bank: today’s price, any number, then buying with the money', () => {
  // a (idirect) has 2 buildings: €200 a share; f (Linku) has 3: €500.
  const s = game(['aa..fff.....', empty, empty, empty, empty, empty, empty, empty, empty], [['9I'], ['1E']], {
    cash: [0, 6000],
    shares: [
      [3, 0, 0, 0, 0, 1, 0],
      [0, 0, 0, 0, 0, 0, 0],
    ],
  });
  play(s, 0, { t: 'place', tile: T('9I') });
  assert.equal(s.phase, 'buy', 'no cash, but shares to sell: the turn waits');
  assert.equal(s.turn, 0);
  assert.equal(apply(s, 0, { t: 'buy', chains: [], sell: [5, 5] }), 'shares', 'more than held');
  assert.equal(apply(s, 0, { t: 'buy', chains: [], sell: [1] }), 'chain', 'a company that does not exist');
  assert.equal(apply(s, 0, { t: 'buy', chains: [0], sell: [0] }), 'chain', 'sold and bought in one turn');
  assert.equal(apply(s, 0, { t: 'buy', chains: [5, 5], sell: [0, 0, 0] }), 'cash', '€600 from the sale is not enough for €1000');
  assert.equal(apply(s, 0, { t: 'buy', chains: [], sell: 0 as unknown as number[] }), 'amount');
  play(s, 0, { t: 'buy', chains: [5], sell: [0, 0, 0] });
  assert.equal(s.players[0].cash, 100);
  assert.deepEqual(s.players[0].shares, [0, 0, 0, 0, 0, 2, 0]);
  const tail = s.log.filter((e) => e.k === 'sell' || e.k === 'buy');
  assert.deepEqual(tail, [
    { k: 'sell', seat: 0, chains: [0, 0, 0], cash: 600 },
    { k: 'buy', seat: 0, chains: [5], cost: 500 },
  ]);
  assert.equal(s.turn, 1);
  // Selling without buying.
  play(s, 1, { t: 'place', tile: T('1E') });
  play(s, 1, { t: 'buy', chains: [] });
  s.players[0].hand = [T('12E')];
  play(s, 0, { t: 'place', tile: T('12E') });
  play(s, 0, { t: 'buy', chains: [], sell: [5] });
  assert.equal(s.players[0].cash, 600);
  assert.equal(s.players[0].shares[5], 1);
});

test('no cash and nothing to sell: the turn moves on', () => {
  // Shares of g only, which doesn't exist (kept after a takeover): no price, so nothing to sell.
  const s = game(['aa..........', empty, empty, empty, empty, empty, empty, empty, empty], [['9I'], ['8I']], {
    cash: [100, 6000],
    shares: [
      [0, 0, 0, 0, 0, 0, 4],
      [0, 0, 0, 0, 0, 0, 0],
    ],
  });
  play(s, 0, { t: 'place', tile: T('9I') });
  assert.equal(s.turn, 1);
  assert.ok(s.log.some((e) => e.k === 'pass' && e.seat === 0));
});

test('a player who resigns comes last, and the game ends', () => {
  const s = newGame(3, 3, { market: false });
  play(s, 2, { t: 'resign' });
  assert.equal(s.phase, 'over');
  assert.equal(s.result![2].seat, 2);
  assert.equal(s.result![2].place, 3);
});

test('a view hides the draw pile and the other players’ tiles', () => {
  const s = newGame(11, 3, { market: false });
  const v = viewFor(s, 1);
  assert.deepEqual(v.hand, s.players[1].hand);
  assert.equal(v.pile, s.pile.length);
  assert.ok(!('seed' in v) && !('rng' in v));
  assert.ok(v.players.every((p) => !('hand' in p) && p.tiles === 6));
  assert.ok(!JSON.stringify(v).includes('"pile":['));
});

test('resigning in the middle of a merger completes it first: no bonus is paid twice', () => {
  const s = game(['aaa.bbbb....', empty, empty, empty, empty, empty, empty, empty, empty], [['4A'], ['9I'], ['8I']], {
    shares: [
      [4, 0, 0, 0, 0, 0, 0],
      [2, 0, 0, 0, 0, 0, 0],
      new Array(7).fill(0),
    ],
    cash: [1000, 1000, 1000],
  });
  play(s, 0, { t: 'place', tile: T('4A') }); // a (3, price 300): seat 0 gets 3000, seat 1 gets 1500
  assert.equal(s.phase, 'dispose');
  play(s, 2, { t: 'resign' });
  assert.equal(s.log.filter((e) => e.k === 'bonus' && e.chain === 0).length, 2, 'bonuses of a paid once');
  // the merger completes: everyone left sells a at 300; then b (8 buildings, nobody holds it) and the end
  assert.equal(s.players[0].cash, 1000 + 3000 + 4 * 300);
  assert.equal(s.players[1].cash, 1000 + 1500 + 2 * 300);
  assert.equal(chainSize(s.board, 1), 8);
  assert.equal(chainSize(s.board, 0), 0);
  assert.equal(s.merge, null);
});

/** A table: a (3) and b (2) on the board with a loose building, two players with tiles, money and shares. */
const table = (): Setup => ({
  board: ['aaa.........', '............', '..bb....x...', empty, empty, empty, empty, empty, empty]
    .join('')
    .split('')
    .map((ch) => (ch === '.' ? EMPTY : ch === 'x' ? LOOSE : ch.charCodeAt(0) - 97)),
  players: [
    { hand: ['4A', '9I', '1I', '5E', '6E', '7E'].map(T), cash: 4300, shares: [3, 1, 0, 0, 0, 0, 0] },
    { hand: ['12A', '12I', '8G', '2E', '3E', '4E'].map(T), cash: 7100, shares: [2, 4, 0, 0, 0, 0, 1] },
  ],
  first: 1,
});

test('a game continued from a real table: the board, hands, money and shares as given, the rest in the pile', () => {
  const setup = table();
  assert.equal(checkSetup(setup), null);
  const s = importGame(7, { market: true }, setup);
  assert.equal(s.turn, 1);
  assert.equal(s.phase, 'place');
  assert.deepEqual(s.board, setup.board);
  assert.deepEqual(s.players.map((p) => p.cash), [4300, 7100]);
  assert.deepEqual(s.players[1].shares, [2, 4, 0, 0, 0, 0, 1]);
  assert.deepEqual(s.players[0].hand, setup.players[0].hand);
  assert.deepEqual(s.log, [{ k: 'import', seat: 1 }]);
  // Every tile is in exactly one place.
  const all = [...s.pile, ...s.players.flatMap((p) => p.hand), ...s.board.flatMap((c, t) => (c === EMPTY ? [] : [t]))].sort((a, b) => a - b);
  assert.deepEqual(all, Array.from({ length: 108 }, (_, t) => t));
  assert.notDeepEqual(s.pile, [...s.pile].sort((a, b) => a - b), 'the pile is shuffled');
  assert.deepEqual(importGame(7, { market: true }, table()), s, 'the same seed deals the same game');
  // And it plays on: seat 1 grows b, buys, and seat 0 is next.
  play(s, 1, { t: 'place', tile: T('2E') });
  play(s, 1, { t: 'buy', chains: [0] });
  assert.equal(s.players[1].cash, 7100 - 300);
  assert.equal(s.turn, 0);
  assert.equal(s.players[1].hand.length, 6);
});

test('a setup that can not lie on a table is refused', () => {
  const bad = (change: (s: Setup) => void) => {
    const s = table();
    change(s);
    return checkSetup(s);
  };
  assert.equal(bad((s) => (s.board[T('5A')] = 0)), 'setup_board', 'a company in two places');
  assert.equal(bad((s) => (s.board[T('9C')] = 3)), 'setup_board', 'a company of one building');
  assert.equal(bad((s) => (s.board[T('4A')] = LOOSE)), 'setup_board', 'a loose building against a company');
  assert.equal(bad((s) => (s.board[T('5C')] = 0)), 'setup_board', 'two companies touching');
  assert.equal(bad((s) => s.board.pop()), 'setup_board');
  assert.equal(bad((s) => (s.board[T('10C')] = LOOSE)), null, 'two loose buildings may touch (starting tiles)');
  assert.equal(bad((s) => (s.players[0].hand[0] = T('1A'))), 'setup_hand', 'a tile that is on the board');
  assert.equal(bad((s) => (s.players[1].hand[0] = T('4A'))), 'setup_hand', 'a tile two players hold');
  assert.equal(bad((s) => s.players[0].hand.push(T('1B'))), 'setup_hand', 'seven tiles');
  assert.equal(bad((s) => (s.players[0].hand = [])), null, 'no tiles is fine');
  assert.equal(bad((s) => (s.players[0].cash = 250)), 'setup_cash');
  assert.equal(bad((s) => (s.players[0].cash = -100)), 'setup_cash');
  assert.equal(bad((s) => (s.players[0].shares[2] = 26)), 'setup_shares');
  assert.equal(bad((s) => ((s.players[0].shares[1] = 20), (s.players[1].shares[1] = 6))), 'setup_shares', 'more than 25 of one company');
  assert.equal(bad((s) => s.players.pop()), 'setup_players');
  assert.equal(bad((s) => (s.first = 2)), 'setup_players');
  assert.equal(boardValid(table().board), true);
});

test('drawing a board: groups, and settle keeps it possible', () => {
  const draw = (rows: string[]) => rows.join('').split('').map((ch) => (ch === '.' ? EMPTY : ch === 'x' ? LOOSE : ch.charCodeAt(0) - 97));
  const board = draw(['aax.b.......', '....b.......', empty, '..x.....cc..', empty, empty, empty, empty, 'x..........a']);
  assert.deepEqual(groups(board).map((g) => g.length), [3, 2, 1, 2, 1, 1]);
  const s = settle(board);
  assert.deepEqual(s.slice(0, 3), [0, 0, 0], 'a loose building against a company joins it');
  assert.equal(s[T('12I')], LOOSE, 'a company of one building is a loose one');
  assert.equal(s[T('5A')], 1);
  assert.equal(boardValid(s), true);
  // Two groups of the same company: the larger keeps it, the other has none yet.
  const two = settle(draw(['aaa..aa.....', empty, empty, empty, empty, empty, empty, empty, empty]));
  assert.deepEqual([two[0], two[5], two[6]], [0, LOOSE, LOOSE]);
  assert.equal(boardValid(two), true);
  // Joining two companies with a tile: the one with most buildings names the group.
  const joined = settle(draw(['aaaxbb......', empty, empty, empty, empty, empty, empty, empty, empty]));
  assert.deepEqual(joined.slice(0, 6), [0, 0, 0, 0, 0, 0]);
});
