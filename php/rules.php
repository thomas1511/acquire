<?php

declare(strict_types=1);

/**
 * The rules of Liquidate for the server: a line-by-line port of src/config.ts, src/core/rng.ts, src/core/board.ts and
 * src/core/engine.ts (the source of truth). api.php runs every action through lqApply(), so the server and the game in
 * the browser get exactly the same result from the same seed and actions. Keep this file in step with every change
 * there: `npm run parity` plays seeded bot games (plus refused actions and views) through both and fails on the first
 * difference.
 *
 * - Everything is prefixed lq / LQ_ so nothing clashes with api.php. Pure functions: no I/O, no globals, no output.
 * - A State is an assoc array that json_encodes to the same JSON as JSON.stringify of the TS State: lists stay lists
 *   (array_values after array_filter), merge/result are null when absent, options is an object, every number an int.
 * - Actions come from json_decode($json, true), untrusted: is_int() where TS has isInt(), missing keys read with ??.
 *   Two differences with the TS, for hand-made requests only (the browser never sends them): `{"0":2}` decodes to a
 *   list, so `chains: {"0":2}` buys chain 2 where TS refuses it (not an Array); and JSON 5.0 is a float here but 5 in
 *   JS, so `tile: 5.0` is refused here where TS would play it.
 */

// ─── src/config.ts ─────────────────────────────────────────────────────────

/** The board: 12 columns (1–12) by 9 rows (A–I). A tile's number is row * COLS + col. */
const LQ_COLS = 12;
const LQ_ROWS = 9;
const LQ_TILES = LQ_COLS * LQ_ROWS;
const LQ_ROW_LETTERS = 'ABCDEFGHI';

/** A board cell: EMPTY, LOOSE (a building that belongs to no company yet) or a company's index (0–6). */
const LQ_EMPTY = -1;
const LQ_LOOSE = 7;

const LQ_RULES = [
    'minPlayers' => 2,
    'maxPlayers' => 6,
    'startCash' => 6000,
    'handSize' => 6,
    // Shares of each company in the bank at the start.
    'shares' => 25,
    // A company this big can no longer be taken over.
    'safeSize' => 11,
    // A company this big lets the player on turn end the game.
    'endSize' => 41,
    // Shares a player may buy per turn.
    'maxBuy' => 3,
    // Two-player games: the market holds 1 to this many shares when bonuses are paid (see lqPayBonuses).
    'marketMax' => 12,
];

/** The size at which each price step starts: 2, 3, 4, 5, 6–10, 11–20, 21–30, 31–40, 41+. */
const LQ_BRACKETS = [2, 3, 4, 5, 6, 11, 21, 31, 41];

/** The seven companies, by index. Two cheap, three mid-range, two expensive (as in the classic game). */
const LQ_CHAINS = [
    ['name' => 'idirect', 'mark' => 'i', 'tier' => 0, 'color' => '#e4572e'],
    ['name' => 'JobQ', 'mark' => 'Q', 'tier' => 0, 'color' => '#e8a317'],
    ['name' => 'Buro Eigenwijs', 'mark' => 'B', 'tier' => 1, 'color' => '#2f9e5a'],
    ['name' => 'Yournalist', 'mark' => 'Y', 'tier' => 1, 'color' => '#d13f7a'],
    ['name' => 'Keydesign', 'mark' => 'K', 'tier' => 1, 'color' => '#7a4fd3'],
    ['name' => 'Linku', 'mark' => 'L', 'tier' => 2, 'color' => '#2a6be0'],
    ['name' => 'Notizy', 'mark' => 'N', 'tier' => 2, 'color' => '#0f9ea3'],
];
define('LQ_CHAIN_COUNT', count(LQ_CHAINS));

/**
 * The names and colours a game's companies wear, per company set (Options.companies, CHAIN_SETS in config.ts). The rules
 * only use the index and the tier, which is the same in every set (LQ_CHAINS).
 */
const LQ_CHAIN_SETS = [
    'liquidate' => LQ_CHAINS,
    'classic' => [
        ['name' => 'Airport', 'mark' => 'A', 'tier' => 0, 'color' => '#8291a5'],
        ['name' => 'Festival', 'mark' => 'F', 'tier' => 0, 'color' => '#1db5ae'],
        ['name' => 'Oriental', 'mark' => 'O', 'tier' => 1, 'color' => '#ee7a1c'],
        ['name' => 'Imperial', 'mark' => 'I', 'tier' => 1, 'color' => '#d6372f'],
        ['name' => 'Luxor', 'mark' => 'L', 'tier' => 1, 'color' => '#eec21b'],
        ['name' => 'Prestige', 'mark' => 'P', 'tier' => 2, 'color' => '#8250c8'],
        ['name' => 'Continental', 'mark' => 'C', 'tier' => 2, 'color' => '#24449c'],
    ],
];

/** The company set of a game's options (games from before the choice have none: the house companies). */
function lqCompaniesOf(array $options): string
{
    return ($options['companies'] ?? null) === 'classic' ? 'classic' : 'liquidate';
}

/** Why lqApply() refused an action (the same codes as ACTION_ERRORS in engine.ts, see lang error.*). */
const LQ_ACTION_ERRORS = ['over', 'turn', 'phase', 'bad_action', 'tile', 'unplayable', 'chain', 'shares', 'cash', 'amount', 'cannot_end'];

/** Share price of a company with `size` buildings (0 when it doesn't exist). */
function lqSharePrice(int $chain, int $size): int
{
    if ($size < 2) return 0;
    $step = 0;
    while ($step + 1 < count(LQ_BRACKETS) && $size >= LQ_BRACKETS[$step + 1]) $step++;
    return (2 + LQ_CHAINS[$chain]['tier'] + $step) * 100;
}

/** What the largest shareholder gets when the company is taken over or the game ends. */
function lqMajorityBonus(int $chain, int $size): int
{
    return lqSharePrice($chain, $size) * 10;
}

/** What the second-largest shareholder gets. */
function lqMinorityBonus(int $chain, int $size): int
{
    return lqSharePrice($chain, $size) * 5;
}

// ─── src/core/rng.ts ───────────────────────────────────────────────────────

/**
 * mulberry32, as the TS Rng class: the state is an unsigned 32-bit int passed by reference (TS: rng.a). Masks stand in
 * for `>>> 0` and products stay below 2^53, so nothing ever turns into a float.
 */
function lqRngSeed(int $seed): int
{
    return $seed & 0xFFFFFFFF;
}

/** Math.imul for unsigned 32-bit ints: (a * b) mod 2^32, multiplied in 16-bit halves so it never leaves 64 bits. */
function lqImul(int $a, int $b): int
{
    return (($a & 0xFFFF) * $b + (((($a >> 16) & 0xFFFF) * $b & 0xFFFF) << 16)) & 0xFFFFFFFF;
}

/** The next unsigned 32-bit number. */
function lqRngNext32(int &$a): int
{
    $a = ($a + 0x6D2B79F5) & 0xFFFFFFFF;
    $t = lqImul($a ^ ($a >> 15), 1 | $a);
    $t = (($t + lqImul($t ^ ($t >> 7), 61 | $t)) & 0xFFFFFFFF) ^ $t;
    return ($t ^ ($t >> 14)) & 0xFFFFFFFF;
}

/** An integer from 0 to n - 1 (n up to 2^21, so the product stays exact). */
function lqRngInt(int &$a, int $n): int
{
    return intdiv(lqRngNext32($a) * $n, 4294967296);
}

// ─── src/core/board.ts ─────────────────────────────────────────────────────

/** "5C": column number then row letter, as printed on the tiles ('?' for a number that is no tile). */
function lqTileLabel(int $tile): string
{
    if ($tile < 0 || $tile >= LQ_TILES) return '?';
    return ($tile % LQ_COLS + 1) . LQ_ROW_LETTERS[intdiv($tile, LQ_COLS)];
}

/** The (up to four) tiles next to `tile`, in a fixed order: up, left, right, down. */
function lqNeighbors(int $tile): array
{
    $col = $tile % LQ_COLS;
    $row = intdiv($tile, LQ_COLS);
    $out = [];
    if ($row > 0) $out[] = $tile - LQ_COLS;
    if ($col > 0) $out[] = $tile - 1;
    if ($col < LQ_COLS - 1) $out[] = $tile + 1;
    if ($row < LQ_ROWS - 1) $out[] = $tile + LQ_COLS;
    return $out;
}

/** How many buildings company `chain` has (0 = it doesn't exist right now). */
function lqChainSize(array $board, int $chain): int
{
    $n = 0;
    foreach ($board as $cell) if ($cell === $chain) $n++;
    return $n;
}

/** Every company's size, by index. */
function lqChainSizes(array $board): array
{
    $sizes = array_fill(0, LQ_CHAIN_COUNT, 0);
    foreach ($board as $cell) if ($cell >= 0 && $cell < LQ_CHAIN_COUNT) $sizes[$cell]++;
    return $sizes;
}

/** The companies next to `tile`, each once, by index (lowest first). */
function lqAdjacentChains(array $board, int $tile): array
{
    $out = [];
    foreach (lqNeighbors($tile) as $n) {
        $c = $board[$n];
        if ($c >= 0 && $c < LQ_CHAIN_COUNT && !in_array($c, $out, true)) $out[] = $c;
    }
    sort($out);
    return $out;
}

/**
 * What placing `tile` would do: 'single', 'found', 'grow', 'merge', 'blocked' (it would found an eighth company),
 * 'dead' (it would join two safe companies) or 'taken' (the cell is not empty, or no cell at all). See board.ts.
 */
function lqClassify(array $board, int $tile): string
{
    if (($board[$tile] ?? null) !== LQ_EMPTY) return 'taken';
    $chains = lqAdjacentChains($board, $tile);
    if (count($chains) >= 2) {
        $safe = 0;
        foreach ($chains as $c) if (lqChainSize($board, $c) >= LQ_RULES['safeSize']) $safe++;
        return $safe >= 2 ? 'dead' : 'merge';
    }
    if (count($chains) === 1) return 'grow';
    foreach (lqNeighbors($tile) as $n) {
        if ($board[$n] === LQ_LOOSE) {
            foreach (lqChainSizes($board) as $s) if (!($s > 0)) return 'found';
            return 'blocked';
        }
    }
    return 'single';
}

function lqPlayable(string $kind): bool
{
    return $kind === 'single' || $kind === 'found' || $kind === 'grow' || $kind === 'merge';
}

/**
 * Turn the loose buildings connected to `tile` (and `tile` itself) into company `chain`. Loose buildings never touch
 * a company (they would have joined it), so this only reaches the tile's own loose group.
 */
function lqAbsorb(array &$board, int $tile, int $chain): void
{
    $todo = [$tile];
    $board[$tile] = $chain;
    while (count($todo) > 0) {
        $t = array_pop($todo);
        foreach (lqNeighbors($t) as $n) {
            if ($board[$n] === LQ_LOOSE) {
                $board[$n] = $chain;
                $todo[] = $n;
            }
        }
    }
}

/**
 * The groups of buildings on the board: tiles that touch (not diagonally), each group lowest tile first, the groups in
 * the order of their lowest tile.
 */
function lqGroups(array $board): array
{
    $seen = [];
    $out = [];
    for ($start = 0; $start < count($board); $start++) {
        if (isset($seen[$start]) || $board[$start] === LQ_EMPTY) continue;
        $group = [];
        $todo = [$start];
        $seen[$start] = true;
        while (count($todo) > 0) {
            $t = array_pop($todo);
            $group[] = $t;
            foreach (lqNeighbors($t) as $n) {
                if (!isset($seen[$n]) && $board[$n] !== LQ_EMPTY) {
                    $seen[$n] = true;
                    $todo[] = $n;
                }
            }
        }
        sort($group);
        $out[] = $group;
    }
    return $out;
}

// ─── src/core/engine.ts ────────────────────────────────────────────────────

/** Deal a new game for `players` players from `seed` (the server's secret). $options = ['market' => bool, 'companies' => set, 'hideCash' => bool, 'hideShares' => bool]. */
function lqNewGame(int $seed, int $players, array $options): array
{
    $rng = lqRngSeed($seed);
    $pile = range(0, LQ_TILES - 1);
    for ($i = count($pile) - 1; $i > 0; $i--) {
        $j = lqRngInt($rng, $i + 1);
        $t = $pile[$i];
        $pile[$i] = $pile[$j];
        $pile[$j] = $t;
    }
    $s = [
        'seed' => $seed,
        'options' => [
            'market' => (bool) ($options['market'] ?? false) && $players === 2,
            'companies' => lqCompaniesOf($options),
            'hideCash' => !empty($options['hideCash']),
            'hideShares' => !empty($options['hideShares']),
        ],
        'players' => [],
        'board' => array_fill(0, LQ_TILES, LQ_EMPTY),
        'pile' => $pile,
        'turn' => 0,
        'turns' => 0,
        'phase' => 'place',
        'pending' => -1,
        'merge' => null,
        'moves' => 0,
        'rng' => ($seed ^ 0x5BD1E995) & 0xFFFFFFFF,
        'log' => [],
        'resigned' => [],
        'result' => null,
    ];
    // Everyone draws a tile and puts it on the board; the one closest to 1A starts (1B is closer than 2A).
    $first = 0;
    $best = LQ_TILES;
    for ($seat = 0; $seat < $players; $seat++) {
        $tile = array_pop($s['pile']);
        $s['board'][$tile] = LQ_LOOSE;
        $s['log'][] = ['k' => 'start', 'seat' => $seat, 'tile' => $tile];
        $order = ($tile % LQ_COLS) * LQ_ROWS + intdiv($tile, LQ_COLS);
        if ($order < $best) {
            $best = $order;
            $first = $seat;
        }
        $s['players'][] = ['cash' => LQ_RULES['startCash'], 'shares' => array_fill(0, LQ_CHAIN_COUNT, 0), 'hand' => []];
    }
    for ($seat = 0; $seat < count($s['players']); $seat++) {
        for ($i = 0; $i < LQ_RULES['handSize']; $i++) $s['players'][$seat]['hand'][] = array_pop($s['pile']);
    }
    $s['turn'] = $first;
    $s['log'][] = ['k' => 'first', 'seat' => $first];
    lqStartTurn($s);
    return $s;
}

// Continuing a game from a real table.

/** Why a setup can't be played from (the same codes as SETUP_ERRORS in engine.ts). */
const LQ_SETUP_ERRORS = ['setup_board', 'setup_hand', 'setup_cash', 'setup_shares', 'setup_players'];

/** More cash than any game hands out; just a bound on what the server accepts. */
const LQ_SETUP_MAX_CASH = 1000000;

/**
 * Whether `$board` could lie on a table: every cell EMPTY, LOOSE or a company, every group of touching buildings either
 * all loose (two starting tiles may touch without being a company) or one company of two or more, and no company in
 * two places.
 */
function lqBoardValid(mixed $board): bool
{
    if (!is_array($board) || !array_is_list($board) || count($board) !== LQ_TILES) return false;
    foreach ($board as $cell) if (!is_int($cell) || $cell < LQ_EMPTY || $cell > LQ_LOOSE) return false;
    $seen = [];
    foreach (lqGroups($board) as $group) {
        $kind = $board[$group[0]];
        foreach ($group as $t) if ($board[$t] !== $kind) return false;
        if ($kind === LQ_LOOSE) continue;
        if (count($group) < 2 || isset($seen[$kind])) return false;
        $seen[$kind] = true;
    }
    return true;
}

/**
 * Whether a player's setup fits `$board` (a valid one): at most a hand of tiles, each once and on an empty cell; cash in
 * whole hundreds; 0–25 shares of each company. Returns the error code, or null.
 */
function lqCheckPlayer(array $board, mixed $p): ?string
{
    if (!is_array($p)) return 'setup_players';
    $hand = $p['hand'] ?? null;
    $cash = $p['cash'] ?? null;
    $shares = $p['shares'] ?? null;
    if (!is_array($hand) || !array_is_list($hand) || count($hand) > LQ_RULES['handSize']) return 'setup_hand';
    foreach ($hand as $i => $t) {
        if (!is_int($t) || $t < 0 || $t >= LQ_TILES || $board[$t] !== LQ_EMPTY || array_search($t, $hand, true) !== $i) return 'setup_hand';
    }
    if (!is_int($cash) || $cash < 0 || $cash > LQ_SETUP_MAX_CASH || $cash % 100 !== 0) return 'setup_cash';
    if (!is_array($shares) || !array_is_list($shares) || count($shares) !== LQ_CHAIN_COUNT) return 'setup_shares';
    foreach ($shares as $n) if (!is_int($n) || $n < 0 || $n > LQ_RULES['shares']) return 'setup_shares';
    return null;
}

/** Whether a game can be played from `$setup`: a valid board, 2–6 valid players, no tile twice, no more shares than exist. */
function lqCheckSetup(mixed $setup): ?string
{
    if (!is_array($setup)) return 'setup_board';
    $board = $setup['board'] ?? null;
    $players = $setup['players'] ?? null;
    $first = $setup['first'] ?? null;
    if (!lqBoardValid($board)) return 'setup_board';
    if (!is_array($players) || !array_is_list($players) || count($players) < LQ_RULES['minPlayers'] || count($players) > LQ_RULES['maxPlayers']) return 'setup_players';
    if (!is_int($first) || $first < 0 || $first >= count($players)) return 'setup_players';
    $held = [];
    $total = array_fill(0, LQ_CHAIN_COUNT, 0);
    foreach ($players as $p) {
        $error = lqCheckPlayer($board, $p);
        if ($error !== null) return $error;
        foreach ($p['hand'] as $t) {
            if (isset($held[$t])) return 'setup_hand';
            $held[$t] = true;
        }
        for ($c = 0; $c < LQ_CHAIN_COUNT; $c++) {
            $total[$c] += $p['shares'][$c];
            if ($total[$c] > LQ_RULES['shares']) return 'setup_shares';
        }
    }
    return null;
}

/**
 * A game that goes on where a real table stopped: `$setup` (checked with lqCheckSetup) says what lies on the board and
 * what every player holds; the draw pile is every other tile, shuffled from `$seed`. It is `$setup['first']`'s turn to
 * place a tile.
 */
function lqImportGame(int $seed, array $options, array $setup): array
{
    $rng = lqRngSeed($seed);
    $count = count($setup['players']);
    $used = [];
    for ($t = 0; $t < LQ_TILES; $t++) if ($setup['board'][$t] !== LQ_EMPTY) $used[$t] = true;
    foreach ($setup['players'] as $p) foreach ($p['hand'] as $t) $used[$t] = true;
    $pile = [];
    for ($t = 0; $t < LQ_TILES; $t++) if (!isset($used[$t])) $pile[] = $t;
    for ($i = count($pile) - 1; $i > 0; $i--) {
        $j = lqRngInt($rng, $i + 1);
        $t = $pile[$i];
        $pile[$i] = $pile[$j];
        $pile[$j] = $t;
    }
    $players = [];
    foreach ($setup['players'] as $p) {
        $players[] = ['cash' => $p['cash'], 'shares' => array_values($p['shares']), 'hand' => array_values($p['hand'])];
    }
    $s = [
        'seed' => $seed,
        'options' => [
            'market' => (bool) ($options['market'] ?? false) && $count === 2,
            'companies' => lqCompaniesOf($options),
            'hideCash' => !empty($options['hideCash']),
            'hideShares' => !empty($options['hideShares']),
        ],
        'players' => $players,
        'board' => array_values($setup['board']),
        'pile' => $pile,
        'turn' => $setup['first'],
        'turns' => 0,
        'phase' => 'place',
        'pending' => -1,
        'merge' => null,
        'moves' => 0,
        'rng' => ($seed ^ 0x5BD1E995) & 0xFFFFFFFF,
        'log' => [['k' => 'import', 'seat' => $setup['first']]],
        'resigned' => [],
        'result' => null,
    ];
    lqStartTurn($s);
    return $s;
}

/** Who has to act now (-1 when the game is over). */
function lqActor(array $s): int
{
    if ($s['phase'] === 'over') return -1;
    return $s['phase'] === 'dispose' ? $s['merge']['decider'] : $s['turn'];
}

/** Shares of `chain` still in the bank. */
function lqBankShares(array $s, int $chain): int
{
    $n = LQ_RULES['shares'];
    foreach ($s['players'] as $p) $n -= $p['shares'][$chain];
    return $n;
}

/** Whether the player on turn may end the game now: a company of 41+, or every company safe. */
function lqCanEnd(array $board): bool
{
    $sizes = array_values(array_filter(lqChainSizes($board), fn(int $n): bool => $n > 0));
    if (count($sizes) === 0) return false;
    $some = false;
    $every = true;
    foreach ($sizes as $n) {
        if ($n >= LQ_RULES['endSize']) $some = true;
        if (!($n >= LQ_RULES['safeSize'])) $every = false;
    }
    return $some || $every;
}

/** Whether the player on turn holds a share they could sell (one of a company that exists, so it has a price). */
function lqCanSell(array $s): bool
{
    $p = $s['players'][$s['turn']];
    for ($c = 0; $c < LQ_CHAIN_COUNT; $c++) {
        if ($p['shares'][$c] > 0 && lqChainSize($s['board'], $c) > 0) return true;
    }
    return false;
}

/** Whether the player on turn could buy at least one share. */
function lqCanBuy(array $s): bool
{
    $cash = $s['players'][$s['turn']]['cash'];
    for ($c = 0; $c < LQ_CHAIN_COUNT; $c++) {
        $price = lqSharePrice($c, lqChainSize($s['board'], $c));
        if ($price > 0 && $price <= $cash && lqBankShares($s, $c) > 0) return true;
    }
    return false;
}

/**
 * Play `action` for `seat`. Returns null when done (the state has changed), or why it was refused (the state is
 * untouched: every check comes before the first change). `action` is the client's decoded JSON, untrusted.
 */
function lqApply(array &$s, int $seat, mixed $action): ?string
{
    if ($s['phase'] === 'over') return 'over';
    if (!is_array($action)) return 'bad_action';
    if ($seat < 0 || $seat >= count($s['players'])) return 'turn';
    $t = $action['t'] ?? null;
    if ($t === 'resign') {
        // Anyone may resign, at any moment: the game ends for everyone (they come last, see lqFinish).
        $s['moves']++;
        $s['resigned'][] = $seat;
        $s['log'][] = ['k' => 'resign', 'seat' => $seat];
        lqFinish($s, 'resign');
        return null;
    }
    if ($seat !== lqActor($s)) return 'turn';
    // match compares strictly (a switch would let `true` match 'place').
    $error = match ($t) {
        'place' => lqPlace($s, $action['tile'] ?? null),
        'found' => lqFound($s, $action['chain'] ?? null),
        'survivor' => lqChooseSurvivor($s, $action['chain'] ?? null),
        'order' => lqChooseOrder($s, $action['chain'] ?? null),
        'dispose' => lqDispose($s, $action['sell'] ?? null, $action['trade'] ?? null),
        'buy' => lqBuy($s, $action['chains'] ?? null, $action['sell'] ?? [], ($action['end'] ?? null) === true),
        'end' => lqDeclareEnd($s),
        default => 'bad_action',
    };
    if ($error === null) $s['moves']++;
    return $error;
}

function lqPlace(array &$s, mixed $tile): ?string
{
    if ($s['phase'] !== 'place') return 'phase';
    $hand = $s['players'][$s['turn']]['hand'];
    if (!is_int($tile) || !in_array($tile, $hand, true)) return 'tile';
    $kind = lqClassify($s['board'], $tile);
    if (!lqPlayable($kind)) return 'unplayable';
    array_splice($s['players'][$s['turn']]['hand'], array_search($tile, $hand, true), 1);
    $s['board'][$tile] = LQ_LOOSE;
    $s['log'][] = ['k' => 'place', 'seat' => $s['turn'], 'tile' => $tile];
    if ($kind === 'found') {
        $s['pending'] = $tile;
        $s['phase'] = 'found';
    } elseif ($kind === 'grow') {
        $chain = lqAdjacentChains($s['board'], $tile)[0];
        lqAbsorb($s['board'], $tile, $chain);
        $s['log'][] = ['k' => 'grow', 'seat' => $s['turn'], 'chain' => $chain, 'size' => lqChainSize($s['board'], $chain)];
        lqEnterBuy($s);
    } elseif ($kind === 'merge') {
        lqStartMerge($s, $tile);
    } else {
        lqEnterBuy($s);
    }
    return null;
}

function lqFound(array &$s, mixed $chain): ?string
{
    if ($s['phase'] !== 'found') return 'phase';
    if (!is_int($chain) || $chain < 0 || $chain >= LQ_CHAIN_COUNT || lqChainSize($s['board'], $chain) > 0) return 'chain';
    lqAbsorb($s['board'], $s['pending'], $chain);
    $bonus = lqBankShares($s, $chain) > 0 ? 1 : 0; // the founder gets a share for free, if the bank has one
    $s['players'][$s['turn']]['shares'][$chain] += $bonus;
    $s['log'][] = ['k' => 'found', 'seat' => $s['turn'], 'chain' => $chain, 'size' => lqChainSize($s['board'], $chain), 'bonus' => $bonus];
    $s['pending'] = -1;
    lqEnterBuy($s);
    return null;
}

function lqStartMerge(array &$s, int $tile): void
{
    $sizes = lqChainSizes($s['board']);
    $chains = lqAdjacentChains($s['board'], $tile);
    usort($chains, fn(int $a, int $b): int => ($sizes[$b] - $sizes[$a]) ?: ($a - $b));
    $s['merge'] = ['tile' => $tile, 'chains' => $chains, 'survivor' => -1, 'defunct' => [], 'current' => -1, 'step' => 0, 'decider' => $s['turn']];
    $s['log'][] = ['k' => 'merge', 'seat' => $s['turn'], 'tile' => $tile, 'chains' => $chains];
    $largest = array_filter($chains, fn(int $c): bool => $sizes[$c] === $sizes[$chains[0]]);
    if (count($largest) > 1) $s['phase'] = 'survivor';
    else lqSetSurvivor($s, $chains[0]);
}

function lqChooseSurvivor(array &$s, mixed $chain): ?string
{
    if ($s['phase'] !== 'survivor') return 'phase';
    $m = $s['merge'];
    $top = lqChainSize($s['board'], $m['chains'][0]);
    if (!is_int($chain) || !in_array($chain, $m['chains'], true) || lqChainSize($s['board'], $chain) !== $top) return 'chain';
    lqSetSurvivor($s, $chain);
    return null;
}

function lqSetSurvivor(array &$s, int $chain): void
{
    $s['merge']['survivor'] = $chain;
    $s['merge']['defunct'] = array_values(array_filter($s['merge']['chains'], fn(int $c): bool => $c !== $chain)); // still largest first
    $s['log'][] = ['k' => 'survivor', 'seat' => $s['turn'], 'chain' => $chain];
    lqNextDefunct($s);
}

/** Take over the next company, or ask the player which one when the largest left are just as big. */
function lqNextDefunct(array &$s): void
{
    $s['merge']['current'] = -1;
    $defunct = $s['merge']['defunct'];
    if (count($defunct) === 0) {
        lqFinishMerge($s);
        return;
    }
    $top = lqChainSize($s['board'], $defunct[0]);
    $ties = 0;
    foreach ($defunct as $c) if (lqChainSize($s['board'], $c) === $top) $ties++;
    if ($ties > 1) {
        $s['phase'] = 'order';
        return;
    }
    lqStartDefunct($s, $defunct[0]);
}

function lqChooseOrder(array &$s, mixed $chain): ?string
{
    if ($s['phase'] !== 'order') return 'phase';
    $m = $s['merge'];
    $top = lqChainSize($s['board'], $m['defunct'][0]);
    if (!is_int($chain) || !in_array($chain, $m['defunct'], true) || lqChainSize($s['board'], $chain) !== $top) return 'chain';
    lqStartDefunct($s, $chain);
    return null;
}

function lqStartDefunct(array &$s, int $chain): void
{
    array_splice($s['merge']['defunct'], array_search($chain, $s['merge']['defunct'], true), 1);
    $s['merge']['current'] = $chain;
    lqPayBonuses($s, $chain);
    $s['merge']['step'] = 0;
    lqNextDecider($s);
}

/** The next player (from the merger maker around the table) with shares of the company being taken over. */
function lqNextDecider(array &$s): void
{
    $n = count($s['players']);
    while ($s['merge']['step'] < $n) {
        $seat = ($s['turn'] + $s['merge']['step']) % $n;
        if ($s['players'][$seat]['shares'][$s['merge']['current']] > 0) {
            $s['merge']['decider'] = $seat;
            $s['phase'] = 'dispose';
            return;
        }
        $s['merge']['step']++;
    }
    $s['merge']['decider'] = $s['turn'];
    lqNextDefunct($s);
}

function lqDispose(array &$s, mixed $sell, mixed $trade): ?string
{
    if ($s['phase'] !== 'dispose') return 'phase';
    $m = $s['merge'];
    $seat = $m['decider'];
    $held = $s['players'][$seat]['shares'][$m['current']];
    if (!is_int($sell) || !is_int($trade) || $sell < 0 || $trade < 0 || $trade % 2 !== 0 || $sell + $trade > $held) return 'amount';
    if (intdiv($trade, 2) > lqBankShares($s, $m['survivor'])) return 'shares';
    $cash = $sell * lqSharePrice($m['current'], lqChainSize($s['board'], $m['current']));
    $s['players'][$seat]['cash'] += $cash;
    $s['players'][$seat]['shares'][$m['current']] -= $sell + $trade;
    $s['players'][$seat]['shares'][$m['survivor']] += intdiv($trade, 2);
    $s['log'][] = ['k' => 'dispose', 'seat' => $seat, 'chain' => $m['current'], 'sell' => $sell, 'trade' => $trade, 'keep' => $held - $sell - $trade, 'cash' => $cash];
    $s['merge']['step']++;
    lqNextDecider($s);
    return null;
}

function lqFinishMerge(array &$s): void
{
    lqJoinMerged($s);
    lqEnterBuy($s);
}

/** The merged companies' buildings (and the tile that merged them) become the survivor's. */
function lqJoinMerged(array &$s): void
{
    $m = $s['merge'];
    $gone = array_values(array_filter($m['chains'], fn(int $c): bool => $c !== $m['survivor']));
    for ($t = 0; $t < LQ_TILES; $t++) if (in_array($s['board'][$t], $gone, true)) $s['board'][$t] = $m['survivor'];
    lqAbsorb($s['board'], $m['tile'], $m['survivor']);
    $s['log'][] = ['k' => 'merged', 'seat' => $s['turn'], 'chain' => $m['survivor'], 'size' => lqChainSize($s['board'], $m['survivor']), 'gone' => $gone];
    $s['merge'] = null;
}

/**
 * Someone resigned in the middle of a merger: complete it before the end, so no company pays its bonuses twice. Choices
 * still open go to the first in line (largest first, then lowest index), and everyone who still had to decide sells.
 */
function lqSettleMerge(array &$s): void
{
    if ($s['merge']['survivor'] < 0) {
        $survivor = $s['merge']['chains'][0];
        $s['merge']['survivor'] = $survivor;
        $s['merge']['defunct'] = array_values(array_filter($s['merge']['chains'], fn(int $c): bool => $c !== $survivor));
        $s['log'][] = ['k' => 'survivor', 'seat' => $s['turn'], 'chain' => $survivor];
    }
    if ($s['merge']['current'] >= 0) lqSellAll($s, $s['merge']['current'], $s['merge']['step']);
    while (count($s['merge']['defunct']) > 0) {
        $chain = array_shift($s['merge']['defunct']);
        $s['merge']['current'] = $chain;
        lqPayBonuses($s, $chain);
        lqSellAll($s, $chain, 0);
    }
    lqJoinMerged($s);
}

/** The sellAll closure of settleMerge: the players from `from` on (counted as merge.step) sell all their `chain`. */
function lqSellAll(array &$s, int $chain, int $from): void
{
    $n = count($s['players']);
    for ($step = $from; $step < $n; $step++) {
        $seat = ($s['turn'] + $step) % $n;
        $held = $s['players'][$seat]['shares'][$chain];
        if ($held === 0) continue;
        $cash = $held * lqSharePrice($chain, lqChainSize($s['board'], $chain));
        $s['players'][$seat]['cash'] += $cash;
        $s['players'][$seat]['shares'][$chain] = 0;
        $s['log'][] = ['k' => 'dispose', 'seat' => $seat, 'chain' => $chain, 'sell' => $held, 'trade' => 0, 'keep' => 0, 'cash' => $cash];
    }
}

/**
 * Pay the majority and minority bonus of `chain` (taken over, or at the end of the game). Equal largest holders share
 * both bonuses, equal second-largest share the minority bonus, rounded up to €100; a sole holder gets both. With the
 * two-player market rule the market holds 1–12 shares too, and keeps what it wins.
 */
function lqPayBonuses(array &$s, int $chain): void
{
    $size = lqChainSize($s['board'], $chain);
    $holders = [];
    for ($seat = 0; $seat < count($s['players']); $seat++) {
        $n = $s['players'][$seat]['shares'][$chain];
        if ($n > 0 && !in_array($seat, $s['resigned'], true)) $holders[] = ['seat' => $seat, 'n' => $n];
    }
    if (count($holders) === 0) return;
    if ($s['options']['market']) {
        $rng = lqRngSeed($s['rng']);
        $n = 1 + lqRngInt($rng, LQ_RULES['marketMax']);
        $s['rng'] = $rng;
        $holders[] = ['seat' => -1, 'n' => $n];
        $s['log'][] = ['k' => 'market', 'chain' => $chain, 'n' => $n];
    }
    usort($holders, fn(array $a, array $b): int => ($b['n'] - $a['n']) ?: ($a['seat'] - $b['seat']));
    $major = lqMajorityBonus($chain, $size);
    $minor = lqMinorityBonus($chain, $size);
    $top = array_values(array_filter($holders, fn(array $h): bool => $h['n'] === $holders[0]['n']));
    if (count($top) > 1) {
        $each = lqCeil100($major + $minor, count($top));
        foreach ($top as $h) lqPay($s, $chain, $h['seat'], $each, 1);
        return;
    }
    $rest = array_slice($holders, 1);
    if (count($rest) === 0) {
        lqPay($s, $chain, $top[0]['seat'], $major + $minor, 1);
        return;
    }
    lqPay($s, $chain, $top[0]['seat'], $major, 1);
    $second = array_values(array_filter($rest, fn(array $h): bool => $h['n'] === $rest[0]['n']));
    $each = lqCeil100($minor, count($second));
    foreach ($second as $h) lqPay($s, $chain, $h['seat'], $each, 2);
}

/** One bonus (the `pay` closure of payBonuses); seat -1 is the market, which only shows up in the log. */
function lqPay(array &$s, int $chain, int $seat, int $amount, int $rank): void
{
    if ($seat >= 0) $s['players'][$seat]['cash'] += $amount;
    $s['log'][] = ['k' => 'bonus', 'chain' => $chain, 'seat' => $seat, 'amount' => $amount, 'rank' => $rank];
}

/** amount / parts, rounded up to whole hundreds (Math.floor division, like the TS, also for negative numbers). */
function lqCeil100(int $amount, int $parts): int
{
    return lqFloorDiv($amount + 100 * $parts - 1, 100 * $parts) * 100;
}

/** Math.floor(a / b) for ints: intdiv rounds towards zero instead. */
function lqFloorDiv(int $a, int $b): int
{
    $q = intdiv($a, $b);
    return ($a % $b !== 0 && ($a < 0) !== ($b < 0)) ? $q - 1 : $q;
}

/** After the tile (and what it caused): sell and buy shares, unless there is nothing to do and the game can't end. */
function lqEnterBuy(array &$s): void
{
    $s['phase'] = 'buy';
    if (!lqCanBuy($s) && !lqCanSell($s) && !lqCanEnd($s['board'])) {
        $s['log'][] = ['k' => 'pass', 'seat' => $s['turn']];
        lqEndTurn($s);
    }
}

/**
 * The player on turn sells shares back to the bank at today's price (any number, of companies that exist), then buys up
 * to three with what they have. A company sold this turn can't be bought in the same turn.
 */
function lqBuy(array &$s, mixed $chains, mixed $sell, bool $end): ?string
{
    if ($s['phase'] !== 'buy') return 'phase';
    if (!is_array($chains) || !array_is_list($chains) || count($chains) > LQ_RULES['maxBuy']) return 'amount';
    if (!is_array($sell) || !array_is_list($sell)) return 'amount';
    if ($end && !lqCanEnd($s['board'])) return 'cannot_end';
    $seat = $s['turn'];
    $sizes = lqChainSizes($s['board']);
    $sold = array_fill(0, LQ_CHAIN_COUNT, 0);
    $income = 0;
    foreach ($sell as $c) {
        if (!is_int($c) || $c < 0 || $c >= LQ_CHAIN_COUNT || $sizes[$c] === 0) return 'chain';
        $sold[$c]++;
        if ($sold[$c] > $s['players'][$seat]['shares'][$c]) return 'shares';
        $income += lqSharePrice($c, $sizes[$c]);
    }
    $bought = array_fill(0, LQ_CHAIN_COUNT, 0);
    $cost = 0;
    foreach ($chains as $c) {
        if (!is_int($c) || $c < 0 || $c >= LQ_CHAIN_COUNT || $sizes[$c] === 0 || $sold[$c] > 0) return 'chain';
        $bought[$c]++;
        if ($bought[$c] > lqBankShares($s, $c)) return 'shares';
        $cost += lqSharePrice($c, $sizes[$c]);
    }
    if ($cost > $s['players'][$seat]['cash'] + $income) return 'cash';
    if (count($sell) > 0) {
        $s['players'][$seat]['cash'] += $income;
        foreach ($sell as $c) $s['players'][$seat]['shares'][$c]--;
        $s['log'][] = ['k' => 'sell', 'seat' => $seat, 'chains' => $sell, 'cash' => $income];
    }
    if (count($chains) > 0) {
        $s['players'][$seat]['cash'] -= $cost;
        foreach ($chains as $c) $s['players'][$seat]['shares'][$c]++;
        $s['log'][] = ['k' => 'buy', 'seat' => $seat, 'chains' => $chains, 'cost' => $cost];
    }
    if ($end) {
        $s['log'][] = ['k' => 'end', 'seat' => $seat];
        lqFinish($s, 'declared');
    } else {
        lqEndTurn($s);
    }
    return null;
}

function lqDeclareEnd(array &$s): ?string
{
    if ($s['phase'] !== 'place' && $s['phase'] !== 'buy') return 'phase';
    if (!lqCanEnd($s['board'])) return 'cannot_end';
    $s['log'][] = ['k' => 'end', 'seat' => $s['turn']];
    lqFinish($s, 'declared');
    return null;
}

/** Swap dead tiles, draw back up to a full hand, and hand the turn to the next player. */
function lqEndTurn(array &$s): void
{
    $seat = $s['turn'];
    $board = $s['board'];
    $dead = array_values(array_filter($s['players'][$seat]['hand'], fn(int $t): bool => lqClassify($board, $t) === 'dead'));
    if (count($dead) > 0 && count($s['pile']) > 0) {
        $s['players'][$seat]['hand'] = array_values(array_filter($s['players'][$seat]['hand'], fn(int $t): bool => !in_array($t, $dead, true)));
        $s['log'][] = ['k' => 'swap', 'seat' => $seat, 'tiles' => $dead];
    }
    $n = 0;
    while (count($s['players'][$seat]['hand']) < LQ_RULES['handSize'] && count($s['pile']) > 0) {
        $s['players'][$seat]['hand'][] = array_pop($s['pile']);
        $n++;
    }
    if ($n > 0) $s['log'][] = ['k' => 'draw', 'seat' => $seat, 'n' => $n];
    $s['turns']++;
    $s['turn'] = ($s['turn'] + 1) % count($s['players']);
    lqStartTurn($s);
}

/** Whether any tile of `hand` can be placed on `board`. */
function lqHandPlayable(array $board, array $hand): bool
{
    foreach ($hand as $t) if (lqPlayable(lqClassify($board, $t))) return true;
    return false;
}

/**
 * Start the turn of s.turn. Nobody can ever place a tile again (no playable tile anywhere, and nothing left to swap or
 * draw): the game ends. A player without a playable tile goes straight to buying.
 */
function lqStartTurn(array &$s): void
{
    $s['phase'] = 'place';
    $board = $s['board'];
    $anyPlayable = false;
    foreach ($s['players'] as $p) {
        if (lqHandPlayable($board, $p['hand'])) {
            $anyPlayable = true;
            break;
        }
    }
    $anySwap = false;
    if (count($s['pile']) > 0) {
        foreach ($s['players'] as $p) {
            $swap = count($p['hand']) < LQ_RULES['handSize'];
            foreach ($p['hand'] as $t) if (!$swap && lqClassify($board, $t) === 'dead') $swap = true;
            if ($swap) {
                $anySwap = true;
                break;
            }
        }
    }
    if (!$anyPlayable && !$anySwap) {
        lqFinish($s, 'stuck');
        return;
    }
    if (!lqHandPlayable($board, $s['players'][$s['turn']]['hand'])) {
        $s['log'][] = ['k' => 'noplay', 'seat' => $s['turn']];
        lqEnterBuy($s);
    }
}

/** The end: bonuses for every company, all shares sold at their price, and the standings. */
function lqFinish(array &$s, string $reason): void
{
    if ($s['merge'] !== null) lqSettleMerge($s);
    $s['pending'] = -1;
    $sizes = lqChainSizes($s['board']);
    for ($c = 0; $c < LQ_CHAIN_COUNT; $c++) if ($sizes[$c] > 0) lqPayBonuses($s, $c);
    for ($seat = 0; $seat < count($s['players']); $seat++) {
        for ($c = 0; $c < LQ_CHAIN_COUNT; $c++) {
            $n = $s['players'][$seat]['shares'][$c];
            if ($sizes[$c] > 0 && $n > 0) {
                $amount = $n * lqSharePrice($c, $sizes[$c]);
                $s['log'][] = ['k' => 'cashout', 'seat' => $seat, 'chain' => $c, 'n' => $n, 'amount' => $amount];
                $s['players'][$seat]['cash'] += $amount;
            }
            $s['players'][$seat]['shares'][$c] = 0;
        }
    }
    $order = [];
    foreach ($s['players'] as $seat => $p) {
        $order[] = ['seat' => $seat, 'cash' => $p['cash'], 'out' => in_array($seat, $s['resigned'], true) ? 1 : 0];
    }
    usort($order, fn(array $a, array $b): int => ($a['out'] - $b['out']) ?: (($b['cash'] - $a['cash']) ?: ($a['seat'] - $b['seat'])));
    $result = [];
    foreach ($order as $i => $o) {
        $place = $i + 1;
        for ($j = $i - 1; $j >= 0 && $order[$j]['out'] === $o['out'] && $order[$j]['cash'] === $o['cash']; $j--) $place = $j + 1;
        $result[] = ['seat' => $o['seat'], 'cash' => $o['cash'], 'place' => $place];
    }
    $s['result'] = $result;
    $s['phase'] = 'over';
    $s['log'][] = ['k' => 'over', 'reason' => $reason];
}

/**
 * What player `seat` may see (-1: a spectator): everything but the draw pile, the seed and other players' tiles, and,
 * while the game keeps them secret (options hideCash, hideShares; not once it's over), other players' cash or shares:
 * those are null. `bank`: the shares left per company (public).
 */
function lqViewFor(array $s, int $seat): array
{
    $hideCash = !empty($s['options']['hideCash']) && $s['phase'] !== 'over';
    $hideShares = !empty($s['options']['hideShares']) && $s['phase'] !== 'over';
    $players = [];
    foreach ($s['players'] as $i => $p) {
        $players[] = [
            'cash' => $hideCash && $i !== $seat ? null : $p['cash'],
            'shares' => $hideShares && $i !== $seat ? null : $p['shares'],
            'tiles' => count($p['hand']),
        ];
    }
    $bank = [];
    for ($c = 0; $c < LQ_CHAIN_COUNT; $c++) $bank[] = lqBankShares($s, $c);
    return [
        'you' => $seat,
        'hand' => $seat >= 0 && $seat < count($s['players']) ? $s['players'][$seat]['hand'] : [],
        'options' => $s['options'],
        'players' => $players,
        'board' => $s['board'],
        'bank' => $bank,
        'pile' => count($s['pile']),
        'turn' => $s['turn'],
        'turns' => $s['turns'],
        'phase' => $s['phase'],
        'pending' => $s['pending'],
        'merge' => $s['merge'],
        'moves' => $s['moves'],
        'log' => $s['log'],
        'resigned' => $s['resigned'],
        'result' => $s['result'],
    ];
}

/** A player's cash plus their shares at today's price: a rough "who is ahead" (bonuses not counted). Takes a view; null when it doesn't show their cash or shares. */
function lqNetWorth(array $v, int $seat): ?int
{
    $sizes = lqChainSizes($v['board']);
    $p = $v['players'][$seat];
    if ($p['cash'] === null || $p['shares'] === null) return null;
    $total = $p['cash'];
    for ($c = 0; $c < LQ_CHAIN_COUNT; $c++) $total += $p['shares'][$c] * lqSharePrice($c, $sizes[$c]);
    return $total;
}
