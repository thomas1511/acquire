<?php

declare(strict_types=1);

/**
 * The PHP half of `npm run parity` (scripts/parity.ts writes the games and compares): replays every game of a JSON
 * Lines file with php/rules.php and prints its own results, one JSON line each.
 *
 *   php scripts/parity.php <file>          a config line, then per game "<error|ok>:<md5>" per step, then a summary
 *                                          (the file: a header line with the Rng seeds to check, then a game per line)
 *   php scripts/parity.php <file> <index>  that one game again with full states and views, to find the difference
 *
 * The md5 is of the canonical JSON (keys sorted, no spaces) of what parity.ts hashes the same way: the state after
 * each action (its log only from the previous action on), each view, and the full state at the start and the end.
 * Floats keep their fraction (2.0), so a float or a list that turned into an object never hashes like the TS; in the
 * full output they become "float:2.0". Warnings and notices go to stderr, which parity.ts counts as a failure.
 */

require __DIR__ . '/../php/rules.php';

const PARITY_JSON = JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_LINE_TERMINATORS | JSON_PRESERVE_ZERO_FRACTION
    | JSON_THROW_ON_ERROR;

/** Where the replay is, for error messages. */
function where(?string $set = null): string
{
    static $where = 'start';
    if ($set !== null) $where = $set;
    return $where;
}

/** Objects get sorted keys; lists keep their order. */
function canon(mixed $v): mixed
{
    if (!is_array($v)) return $v;
    if (!array_is_list($v)) ksort($v, SORT_STRING);
    foreach ($v as $k => $x) if (is_array($x)) $v[$k] = canon($x);
    return $v;
}

function digest(mixed $v): string
{
    return md5(json_encode(canon($v), PARITY_JSON));
}

/** Floats as "float:2.5" strings for the full output: JSON.parse on the TS side would turn 2.0 into 2. */
function marked(mixed $v): mixed
{
    if (is_float($v)) return 'float:' . var_export($v, true);
    if (is_array($v)) foreach ($v as $k => $x) $v[$k] = marked($x);
    return $v;
}

// The records below must match stepRecord, viewRecord, finalRecord and configRecord in parity.ts.

function stepRecord(array $s, int $from): array
{
    $len = count($s['log']);
    $s['log'] = array_slice($s['log'], $from);
    $s['logLen'] = $len;
    return $s;
}

function viewRecord(array $s, int $seat, bool $fullLog): array
{
    $v = lqViewFor($s, $seat);
    $view = $v;
    if (!$fullLog) $view['log'] = ['n' => count($v['log']), 'last' => $v['log'] === [] ? null : $v['log'][count($v['log']) - 1]];
    $bank = [];
    for ($c = 0; $c < LQ_CHAIN_COUNT; $c++) $bank[] = lqBankShares($s, $c);
    $worth = [];
    for ($seat2 = 0; $seat2 < count($v['players']); $seat2++) $worth[] = lqNetWorth($v, $seat2);
    $kinds = [];
    foreach ($s['players'] as $p) $kinds[] = array_map(fn(int $t): string => lqClassify($v['board'], $t), $p['hand']);
    return [
        'view' => $view,
        'actor' => lqActor($s),
        'canEnd' => lqCanEnd($v['board']),
        'sizes' => lqChainSizes($v['board']),
        'bank' => $bank,
        'worth' => $worth,
        'kinds' => $kinds,
    ];
}

function finalRecord(array $s): array
{
    $tiles = range(0, LQ_TILES - 1);
    return [
        'state' => $s,
        'view' => viewRecord($s, -1, true),
        'kinds' => array_map(fn(int $t): string => lqClassify($s['board'], $t), $tiles),
        'adjacent' => array_map(fn(int $t): array => lqAdjacentChains($s['board'], $t), $tiles),
    ];
}

function configRecord(array $rngSeeds, array $rngN, array $setups): array
{
    $prices = [];
    for ($c = 0; $c < LQ_CHAIN_COUNT; $c++) {
        $row = [];
        for ($size = 0; $size < LQ_TILES + 2; $size++) $row[] = [lqSharePrice($c, $size), lqMajorityBonus($c, $size), lqMinorityBonus($c, $size)];
        $prices[] = $row;
    }
    $rng = [];
    foreach ($rngSeeds as $seed) {
        $a = lqRngSeed($seed);
        $start = $a;
        $next32 = [];
        for ($i = 0; $i < 10; $i++) $next32[] = lqRngNext32($a);
        $int = [];
        foreach ($rngN as $n) $int[] = lqRngInt($a, $n);
        $rng[] = ['a' => $start, 'next32' => $next32, 'int' => $int, 'after' => $a];
    }
    $tiles = range(0, LQ_TILES - 1);
    return [
        'setups' => array_map(fn(mixed $x): ?string => lqCheckSetup($x), $setups),
        'COLS' => LQ_COLS,
        'ROWS' => LQ_ROWS,
        'TILES' => LQ_TILES,
        'ROW_LETTERS' => LQ_ROW_LETTERS,
        'EMPTY' => LQ_EMPTY,
        'LOOSE' => LQ_LOOSE,
        'RULES' => LQ_RULES,
        'BRACKETS' => LQ_BRACKETS,
        'CHAINS' => LQ_CHAINS,
        'CHAIN_COUNT' => LQ_CHAIN_COUNT,
        'ACTION_ERRORS' => LQ_ACTION_ERRORS,
        'prices' => $prices,
        'labels' => array_map(fn(int $t): string => lqTileLabel($t), $tiles),
        'neighbors' => array_map(fn(int $t): array => lqNeighbors($t), $tiles),
        'rng' => $rng,
    ];
}

/** Play one recorded game (dealt from its seed, continued from a table's `setup`, or from a crafted `state`): hashes per step, or (detail) everything. */
function replay(array $g, int $index, bool $detail): array
{
    where("game #$index (seed {$g['seed']}) start");
    $s = array_key_exists('state', $g) ? $g['state']
        : (array_key_exists('setup', $g) ? lqImportGame($g['seed'], $g['options'], $g['setup']) : lqNewGame($g['seed'], $g['players'], $g['options']));
    $init = $detail ? marked($s) : digest($s);
    $from = count($s['log']);
    $steps = [];
    foreach ($g['steps'] as $k => $step) {
        where("game #$index (seed {$g['seed']}) step $k");
        if (array_key_exists('v', $step)) {
            $record = viewRecord($s, $step['v'], $detail);
            $steps[] = $detail ? ['view' => marked($record)] : 'v:' . digest($record);
        } else {
            // api.php keeps the state as JSON between requests: so do we, now and then (every time is slow).
            if ($k % 8 === 0) $s = json_decode(json_encode($s, JSON_THROW_ON_ERROR), true, 512, JSON_THROW_ON_ERROR);
            $error = lqApply($s, $step['s'], $step['a']);
            $steps[] = $detail ? ['e' => $error, 'state' => marked($s)] : ($error ?? 'ok') . ':' . digest(stepRecord($s, $from));
            $from = count($s['log']);
        }
    }
    where("game #$index (seed {$g['seed']}) end");
    $final = finalRecord($s);
    return ['init' => $init, 'steps' => $steps, 'final' => $detail ? marked($final) : digest($final)];
}

set_error_handler(function (int $level, string $message, string $file, int $line): bool {
    fwrite(STDERR, 'PHP error (' . $level . ') at ' . where() . ": $message in $file:$line\n");
    return true;
});

$file = $argv[1] ?? '';
$only = isset($argv[2]) ? (int) $argv[2] : null;
$in = $file === '' ? false : fopen($file, 'r');
if ($in === false) {
    fwrite(STDERR, "usage: php scripts/parity.php <file> [game index]\n");
    exit(2);
}
try {
    $header = json_decode((string) fgets($in), true, 512, JSON_THROW_ON_ERROR)['config'];
    if ($only === null) echo json_encode(['config' => marked(configRecord($header['rngSeeds'], $header['rngN'], $header['setups']))], PARITY_JSON), "\n";
    $t0 = hrtime(true);
    $index = 0;
    while (($line = fgets($in)) !== false) {
        if (trim($line) === '') continue;
        if ($only === null || $index === $only) {
            $result = replay(json_decode($line, true, 512, JSON_THROW_ON_ERROR), $index, $only !== null);
            echo json_encode($result, PARITY_JSON), "\n";
            if ($only !== null) break;
        }
        $index++;
    }
    if ($only === null) echo json_encode(['done' => $index, 'ms' => intdiv(hrtime(true) - $t0, 1000000)], PARITY_JSON), "\n";
} catch (Throwable $e) {
    fwrite(STDERR, 'PHP ' . get_class($e) . ' at ' . where() . ': ' . $e->getMessage() . ' in ' . $e->getFile() . ':' . $e->getLine() . "\n");
    exit(1);
}
