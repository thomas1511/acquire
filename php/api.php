<?php
/**
 * Liquidate's server: the whole online game for plain PHP hosting (PHP-FPM + SQLite, no long-running process), in this
 * one file plus rules.php (the rules: a line-by-line port of src/core/engine.ts, the source of truth).
 *
 * Liquidate is a turn-based game that can take days, so the server is the referee: it keeps every game's whole state
 * (everyone's tiles, the draw pile, the seed), plays each action through the rules (lqApply) and gives every player only
 * what they may see (lqViewFor). Clients poll: `game` with the version they have every few seconds while a game is open
 * and visible, `games` for their list every 15 s on the home screen. Someone whose turn it is and who isn't looking gets
 * a web push (RFC 8291 + RFC 8292, done here with openssl and curl, no libraries) and, if they want, an e-mail.
 *
 * The protocol is src/net/protocol.ts: THE contract. Every request is a POST of JSON with `t` (the kind of request) and
 * `token` (the device's secret, see tokenDevice); every answer is JSON:
 *   games { lang? }                           → { games, name, email, mail, pid, opponents, vapid }   (gamesRequest)
 *   create { max, options, invite? }          → { game }  a lobby; invite = pids of earlier opponents   (createRequest)
 *   join { code }, start { id }, options { id, max, options }, rematch { id }  → { game }
 *   leave { id }                              → { ok }    (the host leaving deletes the lobby)
 *   game { id, v? }                           → { game } or { same: true, online }                  (gameRequest)
 *   act { id, n, action }                     → { game }; a refused action { error, code, game }     (actRequest)
 *   chat { id, text }                         → { game }
 *   import { id, board?, first?, order? }     → { game }  the host: the lobby continues a game from a real table (importRequest)
 *   setup { id, hand, cash, shares }          → { game }  what you hold at that table                (setupRequest)
 *   scan { id, kind, image }                  → { board } or { hand, notes, shares }: a photo read by Claude (scanRequest)
 *   nudge { id }                              → { ok, sent }
 *   push { sub, lang }, notify { mail }       → { ok }    web push subscription, turn mails on/off
 *   claim, mail, verify, unmail, delete       names, kept safe with an e-mail code; deleting a player  (claimRequest …)
 *   visit, local { players }                  → { ok }    usage counts                            (statVisit, statLocal)
 *   admin { password, action, … }             the admin page public/admin.html                       (adminRequest)
 * GET api.php is a health check (healthCheck); GET api.php?status → { vapid }.
 * A refused request that the game explains answers HTTP 200 { error: <English text>, code } (the app shows
 * tr(`error.<code>`), see ERROR_TEXTS and Refusal); a broken request 4xx { error } (fail); anything unexpected goes to the
 * PHP error log as 'liquidate: …' with a 500.
 *
 * Writes are rare and short: every one goes through beginWrite/endWrite (a fair queue on a lock file, then BEGIN
 * IMMEDIATE), and the game row is read again inside the write before an action is applied. The polls only read, except
 * for noting when a player was last seen (see markSeen), which is how "online" and "watching this game" are known.
 * Pushes and mails go out after the answer (see sendNotices): fastcgi_finish_request lets the app go on meanwhile.
 *
 * config.php next to this file (only on the server; for development an optional, git-ignored php/config.php):
 *   LIQUIDATE_DATA_DIR        where liquidate.sqlite lives, outside the web root. Falls back to BALLFUSE_DATA_DIR (the
 *                             name the server's add-game writes), else liquidate-data/ next to this file (with .htaccess)
 *   LIQUIDATE_ADMIN_PASSWORD  opens admin.html; without one it stays locked
 *   LIQUIDATE_SMTP_HOST, _PORT (465 TLS, or 587 STARTTLS), _USER, _PASS, _CAFILE: the mail server (see sendMail)
 *   LIQUIDATE_MAIL_FROM       the sender (default the SMTP user, else MAIL_FROM)
 *   LIQUIDATE_MAIL_LOG        write mails to this file instead of sending them (testing; php -S does that by itself)
 *   LIQUIDATE_VAPID_PUBLIC    web push: the public key, base64url of the raw P-256 point (`npm run vapid` makes a pair)
 *   LIQUIDATE_VAPID_PRIVATE   the private key: the path of its PEM file outside the web root, or the PEM itself
 *   LIQUIDATE_VAPID_SUBJECT   'mailto:…' the push services may contact (default mailto: the sender)
 *   LIQUIDATE_PUSH_LOG        write pushes to this file instead of sending them (testing; php -S without keys does that
 *                             by itself, to push.log in the data directory)
 *   LIQUIDATE_URL             the site's address for links in mails (default: https:// + this request's host and folder)
 *   LIQUIDATE_ANTHROPIC_KEY   an Anthropic API key: lets players photograph a real board and their tiles (see scanRequest;
 *                             the photo goes to Anthropic's API). Without one they type it all in. _MODEL picks the model
 *                             (default SCAN_MODEL), _URL another endpoint (testing)
 *
 * Schema: PRAGMA user_version against SCHEMA, upgraded inside the write lock (see openDb). Every table is permanent: a
 * game lasts days, so nothing may be lost when a new version is uploaded. An upgrade only ever adds tables (CREATE TABLE
 * IF NOT EXISTS) and columns (addColumns), never drops. Bundle schema changes into one bump.
 *
 * Requires PHP 8.1+ with pdo_sqlite, openssl and (for pushes) curl. The functions can be loaded without handling a
 * request: define LIQUIDATE_NO_ROUTER before requiring this file from the command line (scripts/webpush-check.ts does).
 */

declare(strict_types=1);

const SCHEMA = 3;
const MAX_BODY = 65536;
const SCAN_BODY = 4194304; // a `scan` request carries a photo (the app scales it down first)

// Games (the numbers in src/net/protocol.ts and src/config.ts).
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // join codes: no 0/O, 1/I
const CODE_LENGTH = 5;
const MIN_PLAYERS = 2;
const MAX_PLAYERS = 6;
const MAX_NAME = 16;
const MAX_CHAT = 280;
const PID_LENGTH = 10; // a player's public id (Seat.pid): lowercase letters and digits
const PLACEHOLDER_NAME = 'Speler'; // what cleanName gives for an empty or refused name; never claimable

// Presence. A `game` poll notes the seat as seen when that is SEAT_SEEN_EVERY seconds old (the app polls an open game
// every ~3 s), so a player looking at a game always counts as watching it (seen in the last WATCH_SECONDS): they get no
// push or mail about it. The player as a whole (`games`, every 15 s on the home screen) is noted every PLAYER_SEEN_EVERY
// seconds; Seat.online = seen in the game or the list in the last ONLINE_SECONDS.
const SEAT_SEEN_EVERY = 5;
const PLAYER_SEEN_EVERY = 20;
const WATCH_SECONDS = 12;
const ONLINE_SECONDS = 60;

// Lists.
const CHAT_SHOWN = 100; // chat lines in GameDetail (all of them stay in the database, for admin.html)
const FINISHED_LISTED = 30; // finished games in `games`
const MAX_OPPONENTS = 12;

// Against abuse: wrong join codes per address, new names per address, new games per address, chat lines per player,
// one nudge per game per sender, one chat push per game per receiver.
const JOIN_FAILS = 20;
const JOIN_WINDOW = 600;
const NAME_CLAIMS = 60;
const NAME_WINDOW = 3600;
const CREATES = 30;
const CREATE_WINDOW = 3600;
const CHATS = 20;
const CHAT_WINDOW = 60;
const NUDGE_WINDOW = 21600;
const CHAT_PUSH_WINDOW = 300;

// Photos of a real table (see scanRequest): which model reads them, how long it may take, and how many per player per
// SCAN_WINDOW seconds (every photo costs a few cents).
const SCAN_MODEL = 'claude-opus-5-5';
const SCAN_TIMEOUT = 100;
const SCANS = 30;
const SCAN_WINDOW = 3600;
const SCAN_NOTES = [100, 500, 1000, 5000]; // the bank notes of the board game

// Rude names are refused (see nameAllowed). Refused anywhere in a name (also inside other words):
const NAME_BLOCKED_PARTS = [
    'fuck', 'shit', 'bitch', 'whore', 'porn', 'penis', 'vagina', 'nigger', 'nigga', 'faggot', 'hitler',
    'kanker', 'tyfus', 'klootzak', 'neuk', 'flikker', 'nikker', 'mongool', 'piemel', 'seks', 'sex',
    'hoeren', 'pedofiel', 'kutwijf', 'teringlijer',
];
/** Refused only as a whole word (they also occur inside ordinary names). */
const NAME_BLOCKED_WORDS = [
    'kut', 'lul', 'pik', 'hoer', 'cunt', 'dick', 'cock', 'anus', 'homo', 'nazi', 'pedo', 'slut', 'tering', 'neger',
];

// Web push (see sendPushes): how long a push service keeps trying to deliver (a turn: 4 days, the rest: 1 day); the
// VAPID token's lifetime (at most 24 h is allowed) and how long one is used again per push service.
const PUSH_TTL_TURN = 345600;
const PUSH_TTL = 86400;
const VAPID_EXPIRES = 43200;
const VAPID_REUSE = 3600;
const MAX_ENDPOINT = 1000;
const P256_SPKI_PREFIX = '3059301306072a8648ce3d020106082a8648ce3d030107034200'; // DER header of a P-256 public key

// E-mail (see mailRequest): a code works for MAIL_CODE_SECONDS and MAIL_TRIES guesses. At most MAIL_SENDS code mails per
// address and MAIL_PER_EMAIL to one e-mail address per MAIL_WINDOW seconds, so nobody can flood someone's inbox.
const MAIL_CODE_SECONDS = 900;
const MAIL_TRIES = 5;
const MAIL_SENDS = 10;
const MAIL_PER_EMAIL = 5;
const MAIL_WINDOW = 3600;
const MAIL_FROM = 'liquidate@titho.nl'; // unless config.php sets LIQUIDATE_MAIL_FROM (or LIQUIDATE_SMTP_USER, see mailFrom)
const MAX_EMAIL = 254;

// Usage counts (see statSeen). Days run from midnight to midnight in STATS_TIMEZONE.
const STATS_TIMEZONE = 'Europe/Amsterdam';
const STATS_WINDOWS = [1, 7, 30]; // "active" counts: today, the last 7 days, the last 30 days
const STATS_KEEP_DAYS = 30; // which device was active on which day is forgotten after this; the counts stay
const STATS_MAX_LOCAL = 300; // games against the computer one device can add to the counts per day

// admin.html
const ADMIN_GAMES_PAGE = 50;
const ADMIN_PLAYERS = 300;

/** The English text of every error code (the app shows its own text: lang error.<code>). */
const ERROR_TEXTS = [
    'no_game' => 'No such game',
    'full' => 'The game is full',
    'started' => 'Not possible at this stage of the game',
    'not_host' => 'Only the host can do that',
    'not_seated' => 'You don\'t play in this game',
    'few_players' => 'At least two players are needed',
    'stale' => 'The game changed meanwhile',
    'too_many' => 'Too many attempts, try again later',
    'blocked' => 'You can\'t play online',
    'name' => 'Choose a name first',
    'not_ready' => 'Not every player has entered what they hold',
    'pair_moves' => 'That is not a game the rules allow',
    'pair_taken' => 'That game is already played online',
    'no_scan' => 'Photos can\'t be read on this server',
    'scan_failed' => 'The photo could not be read',
    // A game continued from a real table (LQ_SETUP_ERRORS in rules.php).
    'setup_board' => 'That board isn\'t possible',
    'setup_hand' => 'Those tiles aren\'t possible',
    'setup_cash' => 'That amount of cash isn\'t possible',
    'setup_shares' => 'Those shares aren\'t possible',
    'setup_players' => 'Those players aren\'t possible',
    // The rules (LQ_ACTION_ERRORS in rules.php).
    'over' => 'The game is over',
    'turn' => 'It isn\'t your turn',
    'phase' => 'Not possible now',
    'bad_action' => 'Unknown action',
    'tile' => 'You don\'t have that tile',
    'unplayable' => 'That tile can\'t be played',
    'chain' => 'Not that company',
    'shares' => 'Not enough shares in the bank',
    'cash' => 'Not enough cash',
    'amount' => 'Wrong number of shares',
    'cannot_end' => 'The game can\'t end yet',
];

/** Texts for mails and pushes when lang/<lang>.json is missing a key (or wasn't uploaded). */
const LANG_FALLBACK = [
    'mail.subject' => 'Liquidate: your code is {code}',
    'mail.body' => "Your code for Liquidate is: {code}\n\nIt works for {minutes} minutes.",
    'mail.turnSubject' => 'Your turn against {names}',
    'mail.turnBody' => "Hi {name},\n\nIt's your turn in your game of Liquidate against {names}.\n\nPlay on: {link}",
    'mail.nudgeSubject' => '{from} is waiting for your move',
    'mail.nudgeBody' => "Hi {name},\n\n{from} is waiting for your move in Liquidate.\n\nPlay on: {link}",
    'mail.inviteSubject' => '{from} invites you to Liquidate',
    'mail.inviteBody' => "Hi {name},\n\n{from} wants to play a game of Liquidate with you.\n\nJoin: {link}",
    'push.turnTitle' => 'Your turn',
    'push.turnBody' => 'In your game against {names}.',
    'push.disposeTitle' => '{chain} is being taken over',
    'push.disposeBody' => 'Choose what to do with your shares (against {names}).',
    'push.overTitle' => 'The game is over',
    'push.overWon' => 'You beat {names}!',
    'push.overLost' => '{winner} won. See the final standings.',
    'push.inviteTitle' => 'Invitation from {from}',
    'push.inviteBody' => '{from} wants to play a game of Liquidate with you.',
    'push.joinTitle' => '{from} joined',
    'push.joinBody' => '{from} is now at the table in your game.',
    'push.startTitle' => 'The game has started',
    'push.startBody' => 'Against {names}.',
    'push.chatTitle' => '{from}',
    'push.nudgeTitle' => '{from} is waiting for you',
    'push.nudgeBody' => 'It\'s your turn in your game against {names}.',
    'push.testTitle' => 'Liquidate',
    'push.testBody' => 'Push notifications work.',
    'and' => 'and',
    'player' => 'Player',
];

/** The columns of `games` that lists need: everything but the (large) state. */
const GAME_COLUMNS = 'g.id, g.code, g.status, g.host, g.max, g.options, g.board, g.v, g.moves, g.turns, g.turn, g.actor, g.winners,
    g.autostart, g.rematch, g.created, g.started, g.ended, g.updated, g.pair';

if (is_file(__DIR__ . '/config.php')) {
    require_once __DIR__ . '/config.php';
}

/**
 * A request the game refuses, with a reason the app can show: HTTP 200 { error, code } plus `$extra` (e.g. the game, so
 * the app can catch up). Thrown inside a write it rolls the write back; returned from inWrite's function it is thrown
 * after the commit (for refusals that still count something, like a wrong join code).
 */
final class Refusal extends Exception
{
    public function __construct(public readonly string $reason, public readonly array $extra = [])
    {
        parent::__construct($reason);
    }

    public function answer(): array
    {
        return ['error' => ERROR_TEXTS[$this->reason] ?? $this->reason, 'code' => $this->reason] + $this->extra;
    }
}

/** Handle this request: CORS, the health check and ?status, or a POST of JSON (see handle). The call is at the end. */
function route(): void
{
    header('Content-Type: application/json');
    header('Cache-Control: no-store');
    // The game may be served from another origin than the API; no cookies are used, so * is safe.
    header('Access-Control-Allow-Origin: *');
    header('Access-Control-Allow-Headers: Content-Type');
    header('Access-Control-Allow-Methods: POST, GET, OPTIONS');
    $method = $_SERVER['REQUEST_METHOD'] ?? 'GET';
    if ($method === 'OPTIONS') {
        return;
    }
    if ($method !== 'POST') {
        answer(isset($_GET['status']) ? ['vapid' => vapidPublic()] : healthCheck());
        return;
    }
    $raw = file_get_contents('php://input', false, null, 0, SCAN_BODY + 1);
    if ($raw === false || strlen($raw) > SCAN_BODY) {
        fail(413, 'Request too large');
    }
    $req = json_decode($raw, true);
    if (!is_array($req)) {
        fail(400, 'Bad JSON');
    }
    // Only a photo may be big.
    if (strlen($raw) > MAX_BODY && ($req['t'] ?? '') !== 'scan') {
        fail(413, 'Request too large');
    }
    require_once __DIR__ . '/rules.php';
    $db = null;
    try {
        $db = openDb();
        $out = handle($db, $req, time());
    } catch (Refusal $r) {
        $out = $r->answer();
    } catch (Throwable $e) {
        error_log('liquidate: ' . $e->getMessage() . ' (' . basename($e->getFile()) . ':' . $e->getLine() . ')');
        fail(500, 'Server error');
    }
    answer($out);
    if ($db !== null) {
        sendNotices($db);
    }
}

/** One function per kind of request. */
function handle(PDO $db, array $req, int $now): array
{
    return match ($req['t'] ?? '') {
        'games' => gamesRequest($db, $req, $now),
        'create' => createRequest($db, $req, $now),
        'join' => joinRequest($db, $req, $now),
        'leave' => leaveRequest($db, $req, $now),
        'start' => startRequest($db, $req, $now),
        'options' => optionsRequest($db, $req, $now),
        'import' => importRequest($db, $req, $now),
        'setup' => setupRequest($db, $req, $now),
        'adopt' => adoptRequest($db, $req, $now),
        'scan' => scanRequest($db, $req, $now),
        'game' => gameRequest($db, $req, $now),
        'act' => actRequest($db, $req, $now),
        'chat' => chatRequest($db, $req, $now),
        'nudge' => nudgeRequest($db, $req, $now),
        'rematch' => rematchRequest($db, $req, $now),
        'push' => pushRequest($db, $req, $now),
        'notify' => notifyRequest($db, $req, $now),
        'claim' => claimRequest($db, $req, $now),
        'mail' => mailRequest($db, $req, $now),
        'verify' => verifyRequest($db, $req, $now),
        'unmail' => unmailRequest($db, $req),
        'delete' => deleteRequest($db, $req, $now),
        'visit' => statVisit($db, $req, $now),
        'local' => statLocal($db, $req, $now),
        'admin' => adminRequest($db, $req, $now),
        default => fail(400, 'Unknown request'),
    };
}

function answer(array $out): void
{
    echo json_encode($out, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_INVALID_UTF8_SUBSTITUTE);
}

/** A broken request (or a server error): HTTP `$status` with { error }, and stop. */
function fail(int $status, string $message): never
{
    http_response_code($status);
    echo json_encode(['error' => $message]);
    exit;
}

/**
 * Health check: open https://liquidate.titho.nl/api.php in a browser. `hint` (Dutch, for the admin) says what is missing.
 */
function healthCheck(): array
{
    $sqlite = class_exists('PDO') && in_array('sqlite', PDO::getAvailableDrivers(), true);
    $database = false;
    $schema = 0;
    if ($sqlite) {
        try {
            $schema = (int) openDb()->query('PRAGMA user_version')->fetchColumn();
            $database = true;
        } catch (Throwable $e) {
            error_log('liquidate: ' . $e->getMessage());
        }
    }
    $rules = is_file(__DIR__ . '/rules.php');
    $push = pushMethod();
    $health = ['ok' => $database && $rules, 'server' => 'liquidate', 'php' => PHP_VERSION, 'sqlite' => $sqlite,
        'database' => $database, 'rules' => $rules, 'mail' => mailMethod(), 'push' => $push, 'scan' => scanKey() !== '', 'schema' => $schema];
    $hints = [];
    if (!$sqlite) {
        $hints[] = 'Zet de PHP-extensie pdo_sqlite aan.';
    } elseif (!$database) {
        $hints[] = 'Kan de database niet aanmaken: is de map naast api.php (of LIQUIDATE_DATA_DIR) schrijfbaar voor PHP?';
    }
    if (!$rules) {
        $hints[] = 'rules.php ontbreekt naast api.php.';
    }
    if ($push === 'no_curl') {
        $hints[] = 'Pushmeldingen gaan niet weg: PHP heeft curl nodig (apt install php-curl).';
    } elseif ($push === 'no_key') {
        $hints[] = defined('LIQUIDATE_VAPID_PRIVATE') && (string) LIQUIDATE_VAPID_PRIVATE !== '' && vapidPublic() !== ''
            ? 'Pushmeldingen gaan niet weg: LIQUIDATE_VAPID_PRIVATE is niet te lezen (pad buiten de webroot, leesbaar voor PHP?).'
            : 'Pushmeldingen gaan niet weg: zet LIQUIDATE_VAPID_PUBLIC en LIQUIDATE_VAPID_PRIVATE in config.php (npm run vapid).';
    } elseif ($push === 'webpush' && vapidPublic() !== vapidPublicOf(vapidPrivatePem())) {
        $hints[] = 'LIQUIDATE_VAPID_PUBLIC hoort niet bij LIQUIDATE_VAPID_PRIVATE: pushmeldingen worden geweigerd.';
    }
    if (mailMethod() === 'mail') {
        $hints[] = 'Mails gaan via PHP\'s mail(), dat werkt alleen met sendmail op de server: zet liever LIQUIDATE_SMTP_HOST in config.php.';
    }
    if ($hints) {
        $health['hint'] = implode(' ', $hints);
    }
    return $health;
}

// ─── Database ──────────────────────────────────────────────────────────────

/** The data directory: the database, the lock file writers queue on, mail.log/push.log in development. */
function dataDir(): string
{
    if (defined('LIQUIDATE_DATA_DIR') && (string) LIQUIDATE_DATA_DIR !== '') {
        return (string) LIQUIDATE_DATA_DIR;
    }
    // The server's add-game script writes this older name into config.php.
    return defined('BALLFUSE_DATA_DIR') && (string) BALLFUSE_DATA_DIR !== '' ? (string) BALLFUSE_DATA_DIR : __DIR__ . '/liquidate-data';
}

function openDb(): PDO
{
    $dir = dataDir();
    if (!is_dir($dir)) {
        // @: a failure must not print an HTML warning into the JSON; it is reported below.
        if (!@mkdir($dir, 0775, true) && !is_dir($dir)) {
            throw new RuntimeException('Cannot create data directory');
        }
        // Keep the database out of reach of browsers (Apache; with Caddy or nginx use LIQUIDATE_DATA_DIR).
        @file_put_contents($dir . '/.htaccess', "Require all denied\nDeny from all\n");
        @file_put_contents($dir . '/index.html', '');
    }
    $db = new PDO('sqlite:' . $dir . '/liquidate.sqlite', null, null, [
        PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
        PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
        PDO::ATTR_TIMEOUT => 5,
    ]);
    $db->exec('PRAGMA busy_timeout = 5000');
    if ((int) $db->query('PRAGMA user_version')->fetchColumn() < SCHEMA) {
        try {
            $db->exec('PRAGMA journal_mode = WAL'); // faster with many small writes; not available everywhere
        } catch (Throwable $e) {
        }
        beginWrite($db);
        // Another request may have upgraded the database while this one waited for the lock.
        if ((int) $db->query('PRAGMA user_version')->fetchColumn() >= SCHEMA) {
            endWrite($db, 'COMMIT');
            return $db;
        }
        try {
            createTables($db);
            $db->exec('PRAGMA user_version = ' . SCHEMA);
            endWrite($db, 'COMMIT');
        } catch (Throwable $e) {
            endWrite($db, 'ROLLBACK');
            throw $e;
        }
    }
    // With WAL, a commit then no longer waits for the disk (only checkpoints do): a power cut can cost the last
    // commits, never a broken database. Without WAL the default (FULL) stays, as that mode needs it to be safe.
    if ($db->query('PRAGMA journal_mode')->fetchColumn() === 'wal') {
        $db->exec('PRAGMA synchronous = NORMAL');
    }
    return $db;
}

/**
 * The schema. Every table is permanent (see the top of this file): only CREATE TABLE IF NOT EXISTS, and addColumns for
 * columns a later SCHEMA adds to an existing table. Never drop anything here.
 */
function createTables(PDO $db): void
{
    // Settings changed on admin.html (none yet), and rate limits (see overLimit): how often `key` happened since `since`.
    $db->exec('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    $db->exec('CREATE TABLE IF NOT EXISTS limits (key TEXT PRIMARY KEY, n INTEGER NOT NULL, since INTEGER NOT NULL)');
    // Claimed names: `key` is the name's nameKey (names that look alike share it), `owner` the player (see tokenOwner),
    // `at` when it was last claimed (every app start) and `since` when it was first claimed.
    $db->exec('CREATE TABLE IF NOT EXISTS names (
        key TEXT PRIMARY KEY, name TEXT NOT NULL, owner TEXT NOT NULL, at INTEGER NOT NULL, since INTEGER NOT NULL DEFAULT 0)');
    $db->exec('CREATE INDEX IF NOT EXISTS names_owner ON names (owner)');
    // Players who keep their name safe with an e-mail address (see verifyRequest); devices that logged in to a player
    // that way (`device`: see tokenDevice); codes mailed to devices, waiting to be typed in (`code` is a hash).
    $db->exec('CREATE TABLE IF NOT EXISTS emails (owner TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, since INTEGER NOT NULL)');
    $db->exec('CREATE TABLE IF NOT EXISTS logins (device TEXT PRIMARY KEY, owner TEXT NOT NULL, since INTEGER NOT NULL)');
    $db->exec('CREATE INDEX IF NOT EXISTS logins_owner ON logins (owner)');
    $db->exec('CREATE TABLE IF NOT EXISTS mail_codes (
        device TEXT PRIMARY KEY, email TEXT NOT NULL, code TEXT NOT NULL, at INTEGER NOT NULL, tries INTEGER NOT NULL DEFAULT 0)');
    // Players (see ensurePlayer): `pid` is their public id (Seat.pid, invitations, admin.html; the owner hash never
    // leaves the server), `lang` the language of their app ('nl' or 'en', for mails), `mail` whether they want turn mails,
    // `blocked` set by the admin (no new games, joining or chat), `seen` when their app last asked for its games.
    $db->exec('CREATE TABLE IF NOT EXISTS players (
        owner TEXT PRIMARY KEY, pid TEXT NOT NULL UNIQUE, lang TEXT NOT NULL DEFAULT \'en\', mail INTEGER NOT NULL DEFAULT 0,
        blocked INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL, seen INTEGER NOT NULL DEFAULT 0)');
    // Games. `status`: 'lobby', 'active' or 'over'; `host`: the owner who created it (starts it, changes the options);
    // `setup`: JSON { board, first } when the lobby continues a game from a real table (see importRequest; `first` is
    // the owner on turn), else NULL;
    // `options`: JSON ({ market, companies }); `state`: the full engine state as JSON (secret: hands, pile, seed; NULL in the lobby);
    // `board`: its board as JSON (for the lists); `v`: the version, up by one on every change the players see; `moves`,
    // `turns` and `turn` (the seat that has to act, -1 when none) and `actor` (that seat's owner, '' when none) copied from
    // the state so lists need not read it; `winners`: JSON list of the seats with place 1; `autostart`: a lobby that
    // starts by itself once every invited seat has joined (see maybeAutostart); `rematch`: the next game of the same
    // players (see rematchRequest), 0 if none.
    $db->exec('CREATE TABLE IF NOT EXISTS games (
        id INTEGER PRIMARY KEY AUTOINCREMENT, code TEXT NOT NULL UNIQUE, status TEXT NOT NULL, host TEXT NOT NULL,
        max INTEGER NOT NULL, options TEXT NOT NULL, seed INTEGER NOT NULL DEFAULT 0, state TEXT, board TEXT,
        v INTEGER NOT NULL DEFAULT 1, moves INTEGER NOT NULL DEFAULT 0, turns INTEGER NOT NULL DEFAULT 0,
        turn INTEGER NOT NULL DEFAULT -1, actor TEXT NOT NULL DEFAULT \'\', winners TEXT NOT NULL DEFAULT \'[]\',
        autostart INTEGER NOT NULL DEFAULT 0, rematch INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL,
        started INTEGER NOT NULL DEFAULT 0, ended INTEGER NOT NULL DEFAULT 0, updated INTEGER NOT NULL)');
    addColumns($db, 'games', ['setup' => 'TEXT']); // SCHEMA 2
    // `pair`: the id of the game between two phones (airplane mode) this game continues (see adoptRequest), else NULL.
    // While such a game is a lobby, `setup` is JSON { pair: { seed, moves, seat } }: what the phone brought.
    addColumns($db, 'games', ['pair' => 'TEXT']); // SCHEMA 3
    $db->exec('CREATE INDEX IF NOT EXISTS games_pair ON games (pair)');
    $db->exec('CREATE INDEX IF NOT EXISTS games_status ON games (status, updated)');
    // Who sits where. `owner` '' is a deleted player (their seats in finished games stay, without a name); `name` their
    // name when they joined (shown when they have none any more); `joined`: when they joined (0 = invited, not yet);
    // `seen`: when they last looked at this game (see markSeen); `mailed`: when they were last mailed about their turn;
    // `setup`: JSON { hand, cash, shares }, what they hold at the real table the lobby continues (secret; NULL otherwise
    // and once the game started).
    $db->exec('CREATE TABLE IF NOT EXISTS seats (
        game INTEGER NOT NULL, seat INTEGER NOT NULL, owner TEXT NOT NULL, name TEXT NOT NULL DEFAULT \'\',
        joined INTEGER NOT NULL DEFAULT 0, seen INTEGER NOT NULL DEFAULT 0, mailed INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (game, seat))');
    addColumns($db, 'seats', ['setup' => 'TEXT']); // SCHEMA 2
    $db->exec('CREATE INDEX IF NOT EXISTS seats_owner ON seats (owner)');
    // Every action played (for admin.html: the game can be replayed from the seed and these), and the chat.
    $db->exec('CREATE TABLE IF NOT EXISTS moves (
        game INTEGER NOT NULL, n INTEGER NOT NULL, seat INTEGER NOT NULL, action TEXT NOT NULL, at INTEGER NOT NULL,
        PRIMARY KEY (game, n))');
    $db->exec('CREATE TABLE IF NOT EXISTS chat (
        id INTEGER PRIMARY KEY AUTOINCREMENT, game INTEGER NOT NULL, seat INTEGER NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL)');
    $db->exec('CREATE INDEX IF NOT EXISTS chat_game ON chat (game, id)');
    // Web push subscriptions (see pushRequest): one per device (a browser has one per site), for the player the device
    // plays as (`owner`; follows the device when it logs in to another player, see verifyCode), in its language.
    $db->exec('CREATE TABLE IF NOT EXISTS push_subs (
        device TEXT PRIMARY KEY, endpoint TEXT NOT NULL UNIQUE, owner TEXT NOT NULL, p256dh TEXT NOT NULL, auth TEXT NOT NULL,
        lang TEXT NOT NULL, at INTEGER NOT NULL)');
    $db->exec('CREATE INDEX IF NOT EXISTS push_subs_owner ON push_subs (owner)');
    // Usage counts (see statSeen): devices by a hash of their token (with the player they play as, their last active day,
    // active days and games against the computer), which device was active on which day (the last STATS_KEEP_DAYS only),
    // the active counts of finished days, and games per day: kind 'online' (started here), 'local' (against the computer,
    // told by the app) and 'finished' (online games that ended).
    $db->exec('CREATE TABLE IF NOT EXISTS stat_devices (
        id TEXT PRIMARY KEY, first TEXT NOT NULL, platform TEXT NOT NULL, owner TEXT NOT NULL DEFAULT \'\',
        last TEXT NOT NULL DEFAULT \'\', days INTEGER NOT NULL DEFAULT 0, local INTEGER NOT NULL DEFAULT 0)');
    $db->exec('CREATE TABLE IF NOT EXISTS stat_active (
        day TEXT NOT NULL, id TEXT NOT NULL, local INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, id))');
    $db->exec('CREATE TABLE IF NOT EXISTS stat_days (
        day TEXT PRIMARY KEY, dau INTEGER NOT NULL, wau INTEGER NOT NULL, mau INTEGER NOT NULL)');
    $db->exec('CREATE TABLE IF NOT EXISTS stat_games (
        day TEXT NOT NULL, kind TEXT NOT NULL, players INTEGER NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (day, kind, players))');
}

/** Add the columns an older version of `$table` lacks: [name => definition]. */
function addColumns(PDO $db, string $table, array $columns): void
{
    $have = array_column($db->query('PRAGMA table_info(' . $table . ')')->fetchAll(), 'name');
    foreach ($columns as $name => $definition) {
        if (!in_array($name, $have, true)) {
            $db->exec('ALTER TABLE ' . $table . ' ADD COLUMN ' . $name . ' ' . $definition);
        }
    }
}

/**
 * Start a write transaction; end it with endWrite. SQLite has one writer at a time, and a writer that finds the
 * database busy sleeps and tries again, which leaves the lock idle meanwhile and lets others overtake it. So writers
 * first queue on a lock file (flock): a fair queue that hands the lock on as soon as it is free. Readers need neither
 * (WAL).
 */
function beginWrite(PDO $db): void
{
    $lock = writeLock();
    if ($lock !== null) {
        flock($lock, LOCK_EX);
    }
    try {
        $db->exec('BEGIN IMMEDIATE');
    } catch (Throwable $e) {
        if ($lock !== null) {
            flock($lock, LOCK_UN);
        }
        throw $e;
    }
}

/** End the write transaction beginWrite started, with 'COMMIT' or 'ROLLBACK', and let the next writer in. */
function endWrite(PDO $db, string $how): void
{
    try {
        $db->exec($how);
    } finally {
        $lock = writeLock();
        if ($lock !== null) {
            flock($lock, LOCK_UN);
        }
    }
}

/**
 * The lock file writers queue on; null when it can't be opened (SQLite's own waiting still keeps writes apart).
 * @return resource|null
 */
function writeLock()
{
    static $lock = false;
    if ($lock === false) {
        $lock = @fopen(dataDir() . '/write.lock', 'c') ?: null;
    }
    return $lock;
}

/**
 * Run `$work` in a write transaction and return what it returns. An exception rolls everything back, also the pushes and
 * mails it queued (see notify); a Refusal returned (not thrown) is thrown after the commit.
 */
function inWrite(PDO $db, callable $work): array
{
    $queued = count(notices());
    beginWrite($db);
    try {
        $out = $work();
        endWrite($db, 'COMMIT');
    } catch (Throwable $e) {
        endWrite($db, 'ROLLBACK');
        notices(null, $queued);
        throw $e;
    }
    if ($out instanceof Refusal) {
        throw $out;
    }
    return $out;
}

function q(PDO $db, string $sql, array $args = []): PDOStatement
{
    $st = $db->prepare($sql);
    $st->execute($args);
    return $st;
}

function one(PDO $db, string $sql, array $args = []): ?array
{
    $row = q($db, $sql, $args)->fetch();
    return $row === false ? null : $row;
}

function value(PDO $db, string $sql, array $args = []): mixed
{
    $v = q($db, $sql, $args)->fetchColumn();
    return $v === false ? null : $v;
}

/** `?, ?, ?` for `$n` values. */
function marks(int $n): string
{
    return implode(', ', array_fill(0, max(1, $n), '?'));
}

/** Whether `$key` (an action by one address or player) already happened `$max` times in the last `$window` seconds. */
function overLimit(PDO $db, string $key, int $max, int $window, int $now): bool
{
    return (int) value($db, 'SELECT n FROM limits WHERE key = ? AND since > ?', [$key, $now - $window]) >= $max;
}

/** One more `$key`; the count starts again once `$window` seconds have passed since its first. */
function countLimit(PDO $db, string $key, int $window, int $now): void
{
    $st = q($db, 'UPDATE limits SET n = n + 1 WHERE key = ? AND since > ?', [$key, $now - $window]);
    if ($st->rowCount() === 0) {
        q($db, 'INSERT OR REPLACE INTO limits (key, n, since) VALUES (?, 1, ?)', [$key, $now]);
    }
}

/** A hash of the caller's address: for the flood limits (the address itself is not kept). */
function addressHash(): string
{
    return hash('sha256', ($_SERVER['REMOTE_ADDR'] ?? '') . '|liquidate');
}

// ─── Players ───────────────────────────────────────────────────────────────

/**
 * The device behind `$token`: a hash of the app's secret (16–64 characters). Null for a bad token.
 */
function tokenDevice(mixed $token): ?string
{
    return is_string($token) && preg_match('/^[A-Za-z0-9-]{16,64}$/', $token) ? hash('sha256', $token . '|liquidate-name') : null;
}

/**
 * The player behind `$token`, as every `owner` column has it: the device itself, or the player it logged in to with
 * their e-mail address (see verifyRequest). Null for a bad token.
 */
function tokenOwner(PDO $db, mixed $token): ?string
{
    $device = tokenDevice($token);
    return $device === null ? null : deviceOwner($db, $device);
}

/** The player `$device` (see tokenDevice) plays as: itself, or the player it logged in to. */
function deviceOwner(PDO $db, string $device): string
{
    return (string) (value($db, 'SELECT owner FROM logins WHERE device = ?', [$device]) ?? $device);
}

/** The player behind the request's token; a bad token is a broken request. */
function requireOwner(PDO $db, array $req): string
{
    $owner = tokenOwner($db, $req['token'] ?? null);
    if ($owner === null) {
        fail(400, 'Bad token');
    }
    return $owner;
}

/** The players row of `$owner`, made now (with a new public id) if they have none yet. Call inside a write. */
function ensurePlayer(PDO $db, string $owner, int $now, ?string $lang = null): array
{
    $row = one($db, 'SELECT * FROM players WHERE owner = ?', [$owner]);
    if ($row !== null) {
        return $row;
    }
    do {
        $pid = randomId(PID_LENGTH);
    } while (value($db, 'SELECT 1 FROM players WHERE pid = ?', [$pid]) !== null);
    q($db, 'INSERT INTO players (owner, pid, lang, created) VALUES (?, ?, ?, ?)', [$owner, $pid, $lang ?? 'en', $now]);
    return one($db, 'SELECT * FROM players WHERE owner = ?', [$owner]);
}

/**
 * Inside a write: `$owner` may start or join games (has a name, isn't blocked); else a Refusal ('name', 'blocked').
 * Returns their name.
 */
function playerCheck(PDO $db, string $owner, int $now): string
{
    $player = ensurePlayer($db, $owner, $now);
    if ((int) $player['blocked'] === 1) {
        throw new Refusal('blocked');
    }
    $name = ownerName($db, $owner);
    if ($name === null) {
        throw new Refusal('name');
    }
    touchPlayer($db, $owner, $now);
    return $name;
}

/** `$owner` is here now (Seat.online); not the same as looking at a game (see markSeen). Call inside a write. */
function touchPlayer(PDO $db, string $owner, int $now): void
{
    q($db, 'UPDATE players SET seen = ? WHERE owner = ?', [$now, $owner]);
}

/** `$length` random lowercase letters and digits. */
function randomId(int $length): string
{
    $chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
    $id = '';
    for ($i = 0; $i < $length; $i++) {
        $id .= $chars[random_int(0, strlen($chars) - 1)];
    }
    return $id;
}

/** The owner with public id `$pid`, or null. */
function pidOwner(PDO $db, mixed $pid): ?string
{
    return is_string($pid) ? value($db, 'SELECT owner FROM players WHERE pid = ?', [$pid]) : null;
}

/** The language the player's app last told ('en' when unknown). */
function playerLang(PDO $db, string $owner): string
{
    return (string) (value($db, 'SELECT lang FROM players WHERE owner = ?', [$owner]) ?? 'en');
}

/** The request's `lang` ('nl' or 'en'), or null. */
function reqLang(array $req): ?string
{
    return in_array($req['lang'] ?? null, ['nl', 'en'], true) ? $req['lang'] : null;
}

/** The name `$owner` has claimed, or null. */
function ownerName(PDO $db, string $owner): ?string
{
    return $owner === '' ? null : value($db, 'SELECT name FROM names WHERE owner = ?', [$owner]);
}

/** The e-mail address `$owner` keeps their name safe with, or null. */
function ownerEmail(PDO $db, string $owner): ?string
{
    return $owner === '' ? null : value($db, 'SELECT email FROM emails WHERE owner = ?', [$owner]);
}

// ─── Names ─────────────────────────────────────────────────────────────────

/**
 * The name as others will see it: no control characters or invisible ones (zero-width spaces, text direction
 * overrides: Unicode format characters), no spaces around it, at most MAX_NAME characters; PLACEHOLDER_NAME if refused.
 */
function cleanName(mixed $name): string
{
    $name = is_string($name) ? preg_replace(['/[\x00-\x1F\x7F\p{Cf}]/u', '/^\p{Z}+|\p{Z}+$/u'], '', $name) ?? '' : '';
    preg_match_all('/./u', $name, $chars);
    $name = implode('', array_slice($chars[0], 0, MAX_NAME));
    return $name !== '' && nameAllowed($name) ? $name : PLACEHOLDER_NAME;
}

/**
 * Names are claimed per player: the app keeps a random secret token and the first player to use a name owns it (see
 * tokenOwner). { t: 'claim', name, token, sync? } → { ok: true, name, email } or { ok: false, reason: 'taken' |
 * 'refused' | 'busy', email }. A player owns one name; claiming a new one releases the old one, and their seats show it
 * at once. With `sync` (the app at start-up) a player who has a name keeps it and hears it back: another of their
 * devices (or the admin) may have changed it. `email`: the address the player keeps their name safe with, or null.
 */
function claimRequest(PDO $db, array $req, int $now): array
{
    $owner = requireOwner($db, $req);
    $name = cleanName($req['name'] ?? '');
    if (!empty($req['sync'])) {
        $name = ownerName($db, $owner) ?? $name;
    }
    if (in_array(nameKey($name), [nameKey(PLACEHOLDER_NAME), nameKey(LANG_FALLBACK['player'])], true)) {
        // Empty, refused, or the word shown for players without a name.
        return ['ok' => false, 'reason' => 'refused', 'email' => ownerEmail($db, $owner)];
    }
    $result = inWrite($db, function () use ($db, $req, $owner, $name, $now): array {
        $result = claimName($db, $name, $owner, $now);
        ensurePlayer($db, $owner, $now, reqLang($req));
        if ($result === 'ok') {
            q($db, 'UPDATE seats SET name = ? WHERE owner = ?', [$name, $owner]);
        }
        statSeen($db, $req['token'], $now);
        return [$result];
    })[0];
    // 'busy': this address claimed too many new names lately; the app keeps the name and tries again later.
    $email = ownerEmail($db, $owner);
    return $result === 'ok' ? ['ok' => true, 'name' => $name, 'email' => $email] : ['ok' => false, 'reason' => $result, 'email' => $email];
}

/**
 * Who owns a name is decided by this key: names that look alike share it, so nobody can play under someone else's
 * name with a Cyrillic "о", an accent, a zero-width space, a full-width letter, "0" for "O", "1" or "I" for "l", or an
 * extra space, dot or dash.
 */
function nameKey(string $name): string
{
    static $map = null;
    if ($map === null) {
        $map = nameAccents();
        $lookalikes = [
            'a' => 'аαАΑ', 'b' => 'вВβΒ', 'e' => 'еёЕЁεΕ', '3' => 'зЗ', 'i' => 'іїЇι', 'l' => 'ІΙ', 'j' => 'јЈ',
            'k' => 'кКκΚ', 'm' => 'мМΜ', 'h' => 'нНһҺΗ', 'o' => 'оОοΟ', 'p' => 'рРρΡ', 'c' => 'сС', 't' => 'тТτΤ',
            'y' => 'уУΥ', 'x' => 'хХχΧ', 's' => 'ѕЅ', 'd' => 'ԁԀ', 'q' => 'ԛԚ', 'w' => 'ԝԜ', 'v' => 'ν', 'u' => 'υ',
            'z' => 'Ζ', 'n' => 'Ν',
        ];
        foreach ($lookalikes as $latin => $chars) {
            preg_match_all('/./u', $chars, $m);
            foreach ($m[0] as $ch) {
                $map[$ch] = (string) $latin;
            }
        }
        for ($c = 0x21; $c <= 0x7E; $c++) {
            // Full-width forms (U+FF01..U+FF5E) are their ASCII letter
            $full = 0xFEE0 + $c;
            $map[chr(0xE0 | ($full >> 12)) . chr(0x80 | (($full >> 6) & 0x3F)) . chr(0x80 | ($full & 0x3F))] = chr($c);
        }
    }
    preg_match_all('/./us', $name, $m);
    $key = '';
    foreach ($m[0] as $ch) {
        if (strlen($ch) === 3 && isset($map[$ch]) && ord($ch[0]) === 0xEF) {
            $ch = $map[$ch]; // full-width -> ASCII, then on as that character
        }
        if (preg_match('/^[\p{Cf}\p{M}\p{P}\p{Z}]$/u', $ch)) {
            continue; // invisible, accents on their own, punctuation, spaces
        }
        if ($ch === 'I' || $ch === '1' || $ch === '|') {
            $ch = 'l';
        } elseif (strlen($ch) === 1 && $ch >= 'A' && $ch <= 'Z') {
            $ch = strtolower($ch);
        }
        $key .= $ch === '0' ? 'o' : ($map[$ch] ?? $ch);
    }
    return $key;
}

function nameOwner(PDO $db, string $name): ?string
{
    return value($db, 'SELECT owner FROM names WHERE key = ?', [nameKey($name)]);
}

/**
 * Claim `name` for `owner` unless someone else has it (or one that looks like it, see nameKey); releases the
 * owner's previous name. Returns 'ok', 'taken', or 'busy' when this address claimed too many new names lately.
 */
function claimName(PDO $db, string $name, string $owner, int $now): string
{
    $key = nameKey($name);
    $current = nameOwner($db, $name);
    if ($current !== null && $current !== $owner) {
        return 'taken';
    }
    if ($current === null) {
        $claims = 'claim:' . addressHash();
        if (overLimit($db, $claims, NAME_CLAIMS, NAME_WINDOW, $now)) {
            return 'busy';
        }
        countLimit($db, $claims, NAME_WINDOW, $now);
    }
    setName($db, $owner, $name, $now);
    return 'ok';
}

/** Give `$owner` the name `$name` (checked by the caller), releasing their previous one. */
function setName(PDO $db, string $owner, string $name, int $now): void
{
    $key = nameKey($name);
    q($db, 'DELETE FROM names WHERE owner = ? AND key <> ?', [$owner, $key]);
    // Their own name (also spelled differently, "bram" -> "Bram") keeps its claim date.
    $st = q($db, 'UPDATE names SET name = ?, at = ? WHERE key = ? AND owner = ?', [$name, $now, $key, $owner]);
    if ($st->rowCount() === 0) {
        q($db, 'INSERT INTO names (key, name, owner, at, since) VALUES (?, ?, ?, ?, ?)', [$key, $name, $owner, $now, $now]);
    }
}

/** Letters only, lower case, accents removed, look-alike digits and symbols turned into letters; anything else a space. */
function foldName(string $name): string
{
    static $map = null;
    if ($map === null) {
        $map = ['0' => 'o', '1' => 'i', '3' => 'e', '4' => 'a', '5' => 's', '7' => 't', '8' => 'b', '@' => 'a', '$' => 's', '!' => 'i', '|' => 'i']
            + nameAccents();
    }
    preg_match_all('/./us', $name, $m);
    $out = '';
    foreach ($m[0] as $ch) {
        if (strlen($ch) === 1 && $ch >= 'A' && $ch <= 'Z') {
            $ch = strtolower($ch);
        }
        if (strlen($ch) === 1 && $ch >= 'a' && $ch <= 'z') {
            $out .= $ch;
        } else {
            $out .= $map[$ch] ?? ' ';
        }
    }
    return $out;
}

/** Accented letters -> their base letter (a table, so no intl/mbstring is needed). */
function nameAccents(): array
{
    $accents = [
        'a' => 'àáâãäåāăąÀÁÂÃÄÅĀĂĄ', 'c' => 'çćĉċčÇĆĈĊČ', 'd' => 'ďđĎĐ', 'e' => 'èéêëēĕėęěÈÉÊËĒĔĖĘĚ', 'g' => 'ĝğġģĜĞĠĢ', 'h' => 'ĥħĤĦ',
        'i' => 'ìíîïĩīĭįıÌÍÎÏĨĪĬĮ', 'j' => 'ĵĴ', 'k' => 'ķĶ', 'l' => 'ĺļľŀłĹĻĽĿŁ', 'n' => 'ñńņňŉÑŃŅŇ', 'o' => 'òóôõöøōŏőÒÓÔÕÖØŌŎŐ',
        'r' => 'ŕŗřŔŖŘ', 's' => 'śŝşšŚŜŞŠ', 't' => 'ţťŧŢŤŦ', 'u' => 'ùúûüũūŭůűųÙÚÛÜŨŪŬŮŰŲ', 'w' => 'ŵŴ', 'y' => 'ýÿŷÝŸŶ', 'z' => 'źżžŹŻŽ',
    ];
    $map = [];
    foreach ($accents as $base => $chars) {
        preg_match_all('/./u', $chars, $m);
        foreach ($m[0] as $ch) {
            $map[$ch] = $base;
        }
    }
    return $map;
}

/** "fuuuck" -> "fuck". */
function squashName(string $s): string
{
    return (string) preg_replace('/(.)\1+/', '$1', $s);
}

function nameAllowed(string $name): bool
{
    $words = array_values(array_filter(explode(' ', foldName($name)), 'strlen'));
    $joined = implode('', $words);
    $squashed = squashName($joined);
    foreach (NAME_BLOCKED_PARTS as $part) {
        // Stretched letters only count for words without double letters, so "Nigeria" stays allowed.
        if (str_contains($joined, $part) || (squashName($part) === $part && str_contains($squashed, $part))) {
            return false;
        }
    }
    foreach (NAME_BLOCKED_WORDS as $word) {
        if ($squashed === $word) {
            return false;
        }
        foreach ($words as $w) {
            if (squashName($w) === $word) {
                return false;
            }
        }
    }
    return true;
}

// ─── E-mail: keep your name safe, and play as yourself on another device ───

/**
 * { t: 'mail', token, email, lang } → { ok: true } or { ok: false, reason: 'invalid' | 'busy' | 'failed' }: mails a
 * code for verifyRequest to `email`, in `lang` ('nl' or 'en'); it replaces this device's previous code. 'busy': too
 * many mails lately, from this address or to that e-mail address; 'failed': the mail could not be sent.
 */
function mailRequest(PDO $db, array $req, int $now): array
{
    $device = tokenDevice($req['token'] ?? null);
    if ($device === null) {
        fail(400, 'Bad token');
    }
    $email = cleanEmail($req['email'] ?? null);
    if ($email === null) {
        return ['ok' => false, 'reason' => 'invalid'];
    }
    $lang = reqLang($req) ?? 'en';
    $code = str_pad((string) random_int(0, 999999), 6, '0', STR_PAD_LEFT);
    $busy = inWrite($db, function () use ($db, $device, $email, $code, $now): array {
        $sends = 'mail:' . addressHash();
        $to = 'mailto:' . hash('sha256', $email . '|liquidate-mail');
        if (overLimit($db, $sends, MAIL_SENDS, MAIL_WINDOW, $now) || overLimit($db, $to, MAIL_PER_EMAIL, MAIL_WINDOW, $now)) {
            return [true];
        }
        countLimit($db, $sends, MAIL_WINDOW, $now);
        countLimit($db, $to, MAIL_WINDOW, $now);
        q($db, 'INSERT OR REPLACE INTO mail_codes (device, email, code, at, tries) VALUES (?, ?, ?, ?, 0)',
            [$device, $email, mailCodeHash($code, $device), $now]);
        return [false];
    })[0];
    if ($busy) {
        return ['ok' => false, 'reason' => 'busy'];
    }
    $vars = ['code' => $code, 'minutes' => intdiv(MAIL_CODE_SECONDS, 60)];
    return sendMail($email, langText($lang, 'mail.subject', $vars), langText($lang, 'mail.body', $vars))
        ? ['ok' => true] : ['ok' => false, 'reason' => 'failed'];
}

/**
 * { t: 'verify', token, email, code, switch? } → { ok: true, name, email, switched } or
 * { ok: false, reason: 'wrong' | 'expired' | 'switch', name? }. The code mailed to this device (see mailRequest) links
 * `email` to the device's player; when the address already belongs to another player, the device logs in to them
 * instead (`switched`; `name` is their name, null if they have none), with its push subscription. That only happens
 * with `switch`: without it the answer is 'switch' with the other player's name, so the app can ask first, and the code
 * stays valid. 'wrong': not the code; 'expired': no code (any more) for this address, also after MAIL_TRIES wrong ones.
 */
function verifyRequest(PDO $db, array $req, int $now): array
{
    $device = tokenDevice($req['token'] ?? null);
    if ($device === null) {
        fail(400, 'Bad token');
    }
    $email = cleanEmail($req['email'] ?? null);
    $code = is_string($req['code'] ?? null) ? (string) preg_replace('/\D/', '', $req['code']) : '';
    return inWrite($db, fn (): array => verifyCode($db, $device, $email, $code, !empty($req['switch']), $now));
}

/** verifyRequest inside its write transaction. */
function verifyCode(PDO $db, string $device, ?string $email, string $code, bool $switch, int $now): array
{
    $row = one($db, 'SELECT * FROM mail_codes WHERE device = ?', [$device]);
    if ($row === null || $row['email'] !== $email || (int) $row['at'] < $now - MAIL_CODE_SECONDS) {
        return ['ok' => false, 'reason' => 'expired'];
    }
    if (!hash_equals($row['code'], mailCodeHash($code, $device))) {
        if ((int) $row['tries'] + 1 >= MAIL_TRIES) {
            q($db, 'DELETE FROM mail_codes WHERE device = ?', [$device]);
            return ['ok' => false, 'reason' => 'expired'];
        }
        q($db, 'UPDATE mail_codes SET tries = tries + 1 WHERE device = ?', [$device]);
        return ['ok' => false, 'reason' => 'wrong'];
    }
    $owner = deviceOwner($db, $device);
    $other = value($db, 'SELECT owner FROM emails WHERE email = ?', [$email]);
    $switched = $other !== null && $other !== $owner;
    if ($switched && !$switch) {
        return ['ok' => false, 'reason' => 'switch', 'name' => ownerName($db, $other)];
    }
    q($db, 'DELETE FROM mail_codes WHERE device = ?', [$device]);
    if ($switched) {
        // From now on this device is that player (or itself again, when the address is its own player's).
        if ($other === $device) {
            q($db, 'DELETE FROM logins WHERE device = ?', [$device]);
        } else {
            q($db, 'INSERT OR REPLACE INTO logins (device, owner, since) VALUES (?, ?, ?)', [$device, $other, $now]);
        }
        q($db, 'UPDATE push_subs SET owner = ? WHERE device = ?', [$other, $device]); // its pushes too
        forgetOwner($db, $owner, $now);
        $owner = $other;
    } elseif ($other === null) {
        q($db, 'DELETE FROM emails WHERE owner = ?', [$owner]);
        q($db, 'INSERT INTO emails (owner, email, since) VALUES (?, ?, ?)', [$owner, $email, $now]);
    }
    return ['ok' => true, 'name' => ownerName($db, $owner), 'email' => $email, 'switched' => $switched];
}

/**
 * A player that a device just left: when nobody can play as them any more (no e-mail address to log in with, no device
 * logged in to them, and the device they started on is someone else now), they are gone, as if they deleted themselves
 * (see deletePlayer): their name is free again, and their running games end (they resign), so nobody waits for them.
 */
function forgetOwner(PDO $db, string $owner, int $now): void
{
    if (value($db, 'SELECT 1 FROM emails WHERE owner = ?', [$owner]) !== null
        || value($db, 'SELECT 1 FROM logins WHERE owner = ?', [$owner]) !== null
        || value($db, 'SELECT 1 FROM logins WHERE device = ?', [$owner]) === null) {
        return;
    }
    deletePlayer($db, $owner, $now);
}

/** { t: 'unmail', token } → { ok: true }: the player's name is no longer kept with an e-mail address. */
function unmailRequest(PDO $db, array $req): array
{
    $owner = requireOwner($db, $req);
    return inWrite($db, function () use ($db, $owner): array {
        q($db, 'DELETE FROM emails WHERE owner = ?', [$owner]);
        return ['ok' => true];
    });
}

/**
 * { t: 'delete', token } → { ok: true }: delete the player this device plays as (Settings › Delete player), see
 * deletePlayer. The app then goes on as a new player with a new name.
 */
function deleteRequest(PDO $db, array $req, int $now): array
{
    $device = tokenDevice($req['token'] ?? null);
    if ($device === null) {
        fail(400, 'Bad token');
    }
    return inWrite($db, function () use ($db, $device, $now): array {
        deletePlayer($db, deviceOwner($db, $device), $now);
        return ['ok' => true];
    });
}

/**
 * Everything the server keeps about player `$owner` goes: their name, e-mail address (and codes mailed to their
 * devices), push subscriptions, settings and chat lines. Their running games end as if they resigned (the others hear
 * the game is over), their seats in lobbies go (a lobby they host goes with them), and in finished games their seat stays
 * without a name or owner (it shows as "Player"). Devices that logged in to them with the address become themselves
 * again. The usage counts keep their devices, without a player. Call inside a write.
 */
function deletePlayer(PDO $db, string $owner, int $now): void
{
    if ($owner === '') {
        return;
    }
    $seats = q($db, 'SELECT s.game, s.seat, s.joined, g.status, g.host FROM seats s JOIN games g ON g.id = s.game WHERE s.owner = ?', [$owner])->fetchAll();
    foreach ($seats as $s) {
        $id = (int) $s['game'];
        if ($s['status'] === 'lobby') {
            if ($s['host'] === $owner) {
                deleteGame($db, $id);
            } else {
                removeSeat($db, $id, (int) $s['seat']);
                q($db, 'UPDATE games SET v = v + 1, updated = ? WHERE id = ?', [$now, $id]);
                if ((int) $s['joined'] === 0) {
                    maybeAutostart($db, $id, '', $now); // as if they declined their invitation
                }
            }
            continue;
        }
        q($db, 'DELETE FROM chat WHERE game = ? AND seat = ?', [$id, (int) $s['seat']]);
        if ($s['status'] === 'active') {
            $g = gameRow($db, $id);
            $state = json_decode((string) $g['state'], true);
            $action = ['t' => 'resign'];
            if (is_array($state) && lqApply($state, (int) $s['seat'], $action) === null) {
                saveMove($db, $g, $state, (int) $s['seat'], $action, $now);
            }
        } else {
            q($db, 'UPDATE games SET v = v + 1 WHERE id = ?', [$id]);
        }
    }
    q($db, 'UPDATE seats SET owner = \'\', name = \'\', mailed = 0 WHERE owner = ?', [$owner]);
    q($db, 'UPDATE games SET host = \'\' WHERE host = ?', [$owner]);
    q($db, 'UPDATE games SET actor = \'\' WHERE actor = ?', [$owner]);
    q($db, 'DELETE FROM mail_codes WHERE device = ? OR device IN (SELECT device FROM logins WHERE owner = ?)', [$owner, $owner]);
    q($db, 'DELETE FROM logins WHERE owner = ?', [$owner]);
    q($db, 'DELETE FROM push_subs WHERE owner = ?', [$owner]);
    q($db, 'DELETE FROM names WHERE owner = ?', [$owner]);
    q($db, 'DELETE FROM emails WHERE owner = ?', [$owner]);
    q($db, 'DELETE FROM players WHERE owner = ?', [$owner]);
    q($db, 'UPDATE stat_devices SET owner = \'\' WHERE owner = ?', [$owner]);
}

/** An e-mail address as it is kept (no spaces around it, lower case), or null when it isn't one. */
function cleanEmail(mixed $email): ?string
{
    if (!is_string($email)) {
        return null;
    }
    $email = strtolower(trim($email));
    return strlen($email) <= MAX_EMAIL && filter_var($email, FILTER_VALIDATE_EMAIL) !== false ? $email : null;
}

/** Codes are kept as a hash, and only work on the device they were mailed for. */
function mailCodeHash(string $code, string $device): string
{
    return hash('sha256', $code . '|' . $device . '|liquidate-mail');
}

// ─── Games: the list, the lobby ────────────────────────────────────────────

/**
 * { t: 'games', token, lang? } → GamesAnswer: your games (lobbies you're in or invited to, running games, the
 * FINISHED_LISTED most recent finished ones), the most recently changed first, plus who you are (name, email, the mail
 * setting, your pid), the players you played with lately (`opponents`, for "play again") and the web push key. Notes you
 * as seen (Seat.online) and your app's language (for mails) every PLAYER_SEEN_EVERY seconds.
 */
function gamesRequest(PDO $db, array $req, int $now): array
{
    $owner = requireOwner($db, $req);
    $lang = reqLang($req);
    $player = one($db, 'SELECT * FROM players WHERE owner = ?', [$owner]);
    if ($player === null || (int) $player['seen'] < $now - PLAYER_SEEN_EVERY || ($lang !== null && $lang !== $player['lang'])) {
        $player = inWrite($db, function () use ($db, $req, $owner, $lang, $now): array {
            $p = ensurePlayer($db, $owner, $now, $lang);
            q($db, 'UPDATE players SET seen = ?, lang = ? WHERE owner = ?', [$now, $lang ?? $p['lang'], $owner]);
            statSeen($db, $req['token'], $now);
            return one($db, 'SELECT * FROM players WHERE owner = ?', [$owner]);
        });
    }
    $rows = array_merge(
        q($db, 'SELECT ' . GAME_COLUMNS . ' FROM games g JOIN seats s ON s.game = g.id WHERE s.owner = ? AND g.status <> \'over\'', [$owner])->fetchAll(),
        q($db, 'SELECT ' . GAME_COLUMNS . ' FROM games g JOIN seats s ON s.game = g.id WHERE s.owner = ? AND g.status = \'over\'
            ORDER BY g.updated DESC, g.id DESC LIMIT ' . FINISHED_LISTED, [$owner])->fetchAll(),
    );
    usort($rows, fn (array $a, array $b): int => [(int) $b['updated'], (int) $b['id']] <=> [(int) $a['updated'], (int) $a['id']]);
    $lang = (string) $player['lang'];
    $seats = seatRows($db, array_map(fn (array $g): int => (int) $g['id'], $rows));
    $games = [];
    foreach ($rows as $g) {
        $games[] = gameSummary($g, $seats[(int) $g['id']] ?? [], $owner, $lang, $now);
    }
    $opponents = [];
    $st = q($db, 'SELECT o.owner, p.pid, n.name, MAX(g.updated) AS last FROM seats me
        JOIN seats o ON o.game = me.game AND o.owner <> me.owner AND o.owner <> \'\' AND o.joined > 0
        JOIN games g ON g.id = me.game JOIN players p ON p.owner = o.owner LEFT JOIN names n ON n.owner = o.owner
        WHERE me.owner = ? GROUP BY o.owner ORDER BY last DESC LIMIT ' . MAX_OPPONENTS, [$owner]);
    foreach ($st->fetchAll() as $r) {
        $opponents[] = ['pid' => $r['pid'], 'name' => $r['name'] ?? langText($lang, 'player')];
    }
    return [
        'games' => $games,
        'name' => ownerName($db, $owner) ?? '',
        'email' => ownerEmail($db, $owner),
        'mail' => (int) $player['mail'] === 1,
        'pid' => $player['pid'],
        'opponents' => $opponents,
        'vapid' => vapidPublic(),
    ];
}

/**
 * { t: 'create', token, max, options: { market, companies }, invite?: pids } → { game }: a new lobby with you as its host (seat 0).
 * The players in `invite` (earlier opponents, by public id) get a seat as invited and a push or mail; the lobby then
 * starts by itself once they all said yes (see maybeAutostart). At most CREATES games per address per CREATE_WINDOW.
 */
function createRequest(PDO $db, array $req, int $now): array
{
    $owner = requireOwner($db, $req);
    $max = reqMax($req);
    $options = reqOptions($req);
    $invite = [];
    foreach (is_array($req['invite'] ?? null) ? $req['invite'] : [] as $pid) {
        if (is_string($pid) && !in_array($pid, $invite, true)) {
            $invite[] = $pid;
        }
    }
    return inWrite($db, function () use ($db, $owner, $max, $options, $invite, $now): array|Refusal {
        $name = playerCheck($db, $owner, $now);
        $limit = 'create:' . addressHash();
        if (overLimit($db, $limit, CREATES, CREATE_WINDOW, $now)) {
            return new Refusal('too_many');
        }
        countLimit($db, $limit, CREATE_WINDOW, $now);
        $invited = [];
        foreach ($invite as $pid) {
            $row = one($db, 'SELECT owner, blocked FROM players WHERE pid = ?', [$pid]);
            if ($row !== null && $row['owner'] !== $owner && (int) $row['blocked'] === 0 && count($invited) < $max - 1) {
                $invited[] = $row['owner'];
            }
        }
        $id = newGame($db, $owner, $max, $options, $invited !== [], $now);
        addSeat($db, $id, 0, $owner, $now);
        foreach ($invited as $i => $other) {
            addSeat($db, $id, $i + 1, $other, 0);
            notify($db, $id, $other, 'invite', ['from' => $name], $now);
        }
        return ['game' => gameDetail($db, gameRow($db, $id), $owner, $now)];
    });
}

/** A new lobby; returns its id. */
function newGame(PDO $db, string $host, int $max, array $options, bool $autostart, int $now): int
{
    do {
        $code = '';
        for ($i = 0; $i < CODE_LENGTH; $i++) {
            $code .= CODE_CHARS[random_int(0, strlen(CODE_CHARS) - 1)];
        }
    } while (value($db, 'SELECT 1 FROM games WHERE code = ?', [$code]) !== null);
    q($db, 'INSERT INTO games (code, status, host, max, options, autostart, created, updated) VALUES (?, \'lobby\', ?, ?, ?, ?, ?, ?)',
        [$code, $host, $max, optionsJson($options), $autostart ? 1 : 0, $now, $now]);
    return (int) $db->lastInsertId();
}

/** Seat `$seat` of game `$game` for `$owner`; `$joined`: when they joined (0 = invited). */
function addSeat(PDO $db, int $game, int $seat, string $owner, int $joined): void
{
    q($db, 'INSERT INTO seats (game, seat, owner, name, joined) VALUES (?, ?, ?, ?, ?)',
        [$game, $seat, $owner, ownerName($db, $owner) ?? '', $joined]);
}

/**
 * { t: 'join', token, code } → { game }: join the lobby with this code (case doesn't matter), or accept your invitation
 * to it. A player who already sits at the game just gets it (also once it started). Errors: no_game (after JOIN_FAILS
 * wrong codes from one address in JOIN_WINDOW seconds: too_many), started, full, name, blocked.
 */
function joinRequest(PDO $db, array $req, int $now): array
{
    $owner = requireOwner($db, $req);
    $code = cleanCode($req['code'] ?? null);
    $limit = 'join:' . addressHash();
    if (overLimit($db, $limit, JOIN_FAILS, JOIN_WINDOW, $now)) {
        throw new Refusal('too_many');
    }
    return inWrite($db, function () use ($db, $owner, $code, $limit, $now): array|Refusal {
        $g = $code === null ? null : one($db, 'SELECT * FROM games WHERE code = ?', [$code]);
        if ($g === null) {
            countLimit($db, $limit, JOIN_WINDOW, $now);
            return new Refusal('no_game');
        }
        $name = playerCheck($db, $owner, $now);
        $out = joinGame($db, $g, $owner, $name, $now);
        return $out instanceof Refusal ? $out : ['game' => $out];
    });
}

/** A join code as typed (any case, spaces or dashes) → as stored, or null when it can't be one. */
function cleanCode(mixed $code): ?string
{
    if (!is_string($code)) {
        return null;
    }
    $code = strtoupper((string) preg_replace('/[\s-]+/', '', $code));
    return preg_match('/^[' . CODE_CHARS . ']{' . CODE_LENGTH . '}$/', $code) ? $code : null;
}

/**
 * `$owner` (named `$name`) joins game `$g`: accepts their invitation, takes a free seat in the lobby, or (already
 * seated) nothing. The host hears about it, and an autostart lobby may start (see maybeAutostart). Returns the game as
 * `$owner` sees it, or a Refusal ('started', 'full'). Call inside a write.
 */
function joinGame(PDO $db, array $g, string $owner, string $name, int $now): array|Refusal
{
    $id = (int) $g['id'];
    $seat = one($db, 'SELECT seat, joined FROM seats WHERE game = ? AND owner = ?', [$id, $owner]);
    if ($seat !== null && (int) $seat['joined'] > 0) {
        return gameDetail($db, $g, $owner, $now);
    }
    $started = false;
    if ($seat === null) {
        if ($g['status'] !== 'lobby') {
            return new Refusal('started');
        }
        $count = (int) value($db, 'SELECT COUNT(*) FROM seats WHERE game = ?', [$id]);
        if ($count >= (int) $g['max']) {
            return new Refusal('full');
        }
        addSeat($db, $id, (int) value($db, 'SELECT COALESCE(MAX(seat), -1) + 1 FROM seats WHERE game = ?', [$id]), $owner, $now);
        q($db, 'UPDATE games SET v = v + 1, updated = ? WHERE id = ?', [$now, $id]);
        // A game from two phones needs nothing more than its second player: it goes on at once.
        if (pairSetup($g) !== null) {
            startGame($db, gameRow($db, $id), $owner, $now);
            $started = true;
        }
    } else {
        // An invitation accepted: that may complete an autostart lobby (a join by code never starts one).
        q($db, 'UPDATE seats SET joined = ?, name = ? WHERE game = ? AND seat = ?', [$now, $name, $id, (int) $seat['seat']]);
        q($db, 'UPDATE games SET v = v + 1, updated = ? WHERE id = ?', [$now, $id]);
        $started = maybeAutostart($db, $id, $owner, $now);
    }
    if (!$started && $g['host'] !== $owner) {
        notify($db, $id, (string) $g['host'], 'join', ['from' => $name], $now);
    }
    return gameDetail($db, gameRow($db, $id), $owner, $now);
}

/**
 * { t: 'leave', token, id } → { ok: true }: leave a lobby, or decline an invitation to it. The host leaving deletes the
 * lobby. The seats after yours move up one. Errors: no_game, not_seated, started (use resign in a running game).
 */
function leaveRequest(PDO $db, array $req, int $now): array
{
    $owner = requireOwner($db, $req);
    $id = reqId($req);
    return inWrite($db, function () use ($db, $owner, $id, $now): array {
        $g = gameRow($db, $id) ?? throw new Refusal('no_game');
        $seat = one($db, 'SELECT seat, joined FROM seats WHERE game = ? AND owner = ?', [$id, $owner]) ?? throw new Refusal('not_seated');
        if ($g['status'] !== 'lobby') {
            throw new Refusal('started');
        }
        if ($g['host'] === $owner) {
            deleteGame($db, $id);
        } else {
            removeSeat($db, $id, (int) $seat['seat']);
            q($db, 'UPDATE games SET v = v + 1, updated = ? WHERE id = ?', [$now, $id]);
            if ((int) $seat['joined'] === 0) {
                maybeAutostart($db, $id, '', $now); // the last open invitation declined
            }
        }
        return ['ok' => true];
    });
}

/**
 * { t: 'options', token, id, max, options } → { game }: the host changes the lobby (at least as many seats as there are
 * players in it). Errors: no_game, not_host, started.
 */
function optionsRequest(PDO $db, array $req, int $now): array
{
    $owner = requireOwner($db, $req);
    $id = reqId($req);
    $max = reqMax($req);
    $options = reqOptions($req);
    return inWrite($db, function () use ($db, $owner, $id, $max, $options, $now): array {
        $g = gameRow($db, $id) ?? throw new Refusal('no_game');
        if ($g['host'] !== $owner) {
            throw new Refusal(seatOf($db, $id, $owner) === null ? 'not_seated' : 'not_host');
        }
        if ($g['status'] !== 'lobby' || $g['pair'] !== null) {
            throw new Refusal('started'); // a game from two phones is already being played, with the options it has
        }
        $max = max($max, (int) value($db, 'SELECT COUNT(*) FROM seats WHERE game = ?', [$id]));
        q($db, 'UPDATE games SET max = ?, options = ?, v = v + 1, updated = ? WHERE id = ?',
            [$max, optionsJson($options), $now, $id]);
        return ['game' => gameDetail($db, gameRow($db, $id), $owner, $now)];
    });
}

/**
 * { t: 'start', token, id } → { game }: the host starts the game with everyone who joined (at least MIN_PLAYERS);
 * invitations nobody accepted go. Errors: no_game, not_host, started, few_players.
 */
function startRequest(PDO $db, array $req, int $now): array
{
    $owner = requireOwner($db, $req);
    $id = reqId($req);
    return inWrite($db, function () use ($db, $owner, $id, $now): array {
        $g = gameRow($db, $id) ?? throw new Refusal('no_game');
        if ($g['host'] !== $owner) {
            throw new Refusal(seatOf($db, $id, $owner) === null ? 'not_seated' : 'not_host');
        }
        if ($g['status'] !== 'lobby') {
            throw new Refusal('started');
        }
        startGame($db, $g, $owner, $now);
        return ['game' => gameDetail($db, gameRow($db, $id), $owner, $now)];
    });
}

/**
 * Start lobby `$g` (started by `$starter`, '' when it started by itself): drop the seats of invitations nobody accepted,
 * number the others 0, 1, … in the order they joined, and deal the game from a new random seed (or, in a lobby that
 * continues a game from a real table, build it from what everyone entered: see tableSetup; in one that continues a game
 * from two phones, play that game's moves again: see pairStart). Everyone else hears it started, the first to act that
 * it's their turn. A Refusal ('few_players') with fewer than MIN_PLAYERS, 'not_ready' or a
 * setup error from a real table that isn't complete. Call inside a write.
 */
function startGame(PDO $db, array $g, string $starter, int $now): void
{
    $id = (int) $g['id'];
    $joined = q($db, 'SELECT seat FROM seats WHERE game = ? AND joined > 0 ORDER BY joined, seat', [$id])->fetchAll(PDO::FETCH_COLUMN);
    if (count($joined) < MIN_PLAYERS) {
        throw new Refusal('few_players');
    }
    q($db, 'DELETE FROM seats WHERE game = ? AND joined = 0', [$id]);
    renumberSeats($db, $id, array_map('intval', $joined));
    $pair = pairSetup($g);
    if ($pair !== null && $pair['seat'] === 1) {
        renumberSeats($db, $id, [1, 0]); // the host sits where they sat on their phone
    }
    $owners = seatOwners($db, $id);
    $seed = random_int(1, 0x7fffffff);
    if ($pair !== null) {
        $state = pairStart($db, $id, $pair, gameOptions($g), $seed, $now);
    } else {
        $table = tableSetup($db, $g, $owners);
        $state = $table === null ? lqNewGame($seed, count($owners), gameOptions($g)) : lqImportGame($seed, gameOptions($g), $table);
    }
    q($db, 'UPDATE seats SET setup = NULL WHERE game = ?', [$id]);
    $actor = lqActor($state);
    q($db, 'UPDATE games SET status = \'active\', seed = ?, state = ?, board = ?, moves = ?, turns = ?, turn = ?, actor = ?,
        autostart = 0, v = v + 1, started = ?, updated = ? WHERE id = ?', [
        $seed, json_encode($state), json_encode($state['board']), (int) $state['moves'], (int) $state['turns'], $actor,
        $actor >= 0 ? ($owners[$actor] ?? '') : '', $now, $now, $id,
    ]);
    statCount($db, $now, 'online', count($owners));
    foreach ($owners as $seat => $owner) {
        if ($owner === $starter) {
            continue;
        }
        if ($seat === $actor) {
            notify($db, $id, $owner, 'turn', turnVars($state), $now);
        } else {
            notify($db, $id, $owner, 'start', [], $now);
        }
    }
}

/**
 * An autostart lobby (made by rematch, or created with invitations) starts once every seat in it has joined, with at
 * least MIN_PLAYERS. Returns whether it started. Call inside a write, after an invitation was accepted or declined (not
 * after a join by code: while invitations are open a stranger joining doesn't start it, and once they were all declined
 * the host decides).
 */
function maybeAutostart(PDO $db, int $id, string $starter, int $now): bool
{
    $g = gameRow($db, $id);
    // A game continued from a real table is started by its host, once everyone entered what they hold.
    if ($g === null || $g['status'] !== 'lobby' || (int) $g['autostart'] !== 1 || $g['setup'] !== null) {
        return false;
    }
    $c = one($db, 'SELECT COUNT(*) AS n, SUM(joined > 0) AS joined FROM seats WHERE game = ?', [$id]);
    if ((int) $c['n'] !== (int) $c['joined'] || (int) $c['joined'] < MIN_PLAYERS) {
        return false;
    }
    startGame($db, $g, $starter, $now);
    return true;
}

/** Remove seat `$seat` of lobby `$id` (with its chat lines); the seats after it move up one. */
function removeSeat(PDO $db, int $id, int $seat): void
{
    q($db, 'DELETE FROM seats WHERE game = ? AND seat = ?', [$id, $seat]);
    $rest = q($db, 'SELECT seat FROM seats WHERE game = ? ORDER BY seat', [$id])->fetchAll(PDO::FETCH_COLUMN);
    renumberSeats($db, $id, array_map('intval', $rest));
}

/**
 * Number the seats of game `$id` 0, 1, … in the order of `$order` (their old numbers), the chat lines with them;
 * chat lines of seats not in `$order` go.
 */
function renumberSeats(PDO $db, int $id, array $order): void
{
    q($db, 'UPDATE seats SET seat = seat + 1000 WHERE game = ?', [$id]);
    q($db, 'UPDATE chat SET seat = seat + 1000 WHERE game = ?', [$id]);
    foreach (array_values($order) as $new => $old) {
        q($db, 'UPDATE seats SET seat = ? WHERE game = ? AND seat = ?', [$new, $id, $old + 1000]);
        q($db, 'UPDATE chat SET seat = ? WHERE game = ? AND seat = ?', [$new, $id, $old + 1000]);
    }
    q($db, 'DELETE FROM seats WHERE game = ? AND seat >= 1000', [$id]);
    q($db, 'DELETE FROM chat WHERE game = ? AND seat >= 1000', [$id]);
}

/** Delete game `$id` and everything in it. */
function deleteGame(PDO $db, int $id): void
{
    foreach (['seats', 'moves', 'chat'] as $table) {
        q($db, 'DELETE FROM ' . $table . ' WHERE game = ?', [$id]);
    }
    q($db, 'DELETE FROM games WHERE id = ?', [$id]);
    q($db, 'UPDATE games SET rematch = 0 WHERE rematch = ?', [$id]);
}

// ─── Games: continuing one from a real table ───────────────────────────────

/** What lobby row `$g` continues from a real table: ['board' => cells, 'first' => the owner on turn], or null. */
function gameSetup(array $g): ?array
{
    $setup = ($g['setup'] ?? null) === null ? null : json_decode((string) $g['setup'], true);
    return is_array($setup) && lqBoardValid($setup['board'] ?? null) ? ['board' => $setup['board'], 'first' => (string) ($setup['first'] ?? '')] : null;
}

/** What a seat row's player entered (seats.setup) if it still fits `$board`, else null. */
function seatSetup(array $board, mixed $json): ?array
{
    $p = is_string($json) ? json_decode($json, true) : null;
    if (!is_array($p) || lqCheckPlayer($board, $p) !== null) {
        return null;
    }
    return ['hand' => array_values($p['hand']), 'cash' => $p['cash'], 'shares' => array_values($p['shares'])];
}

/**
 * The table lobby `$g` continues, for lqImportGame: its board, what the players in `$owners` ([seat => owner], numbered
 * 0, 1, …) entered, and who is on turn. Null for an ordinary lobby. A Refusal ('not_ready') while someone hasn't entered
 * what they hold (or it no longer fits the board), or the setup error when it doesn't add up.
 */
function tableSetup(PDO $db, array $g, array $owners): ?array
{
    $setup = gameSetup($g);
    if ($setup === null) {
        return null;
    }
    $entered = [];
    foreach (q($db, 'SELECT seat, setup FROM seats WHERE game = ?', [(int) $g['id']])->fetchAll() as $r) {
        $entered[(int) $r['seat']] = $r['setup'];
    }
    $players = [];
    $first = 0;
    foreach ($owners as $seat => $owner) {
        $players[] = seatSetup($setup['board'], $entered[$seat] ?? null) ?? throw new Refusal('not_ready');
        if ($owner !== '' && $owner === $setup['first']) {
            $first = $seat;
        }
    }
    $table = ['board' => $setup['board'], 'players' => $players, 'first' => $first];
    $error = lqCheckSetup($table);
    if ($error !== null) {
        throw new Refusal($error);
    }
    return $table;
}

/**
 * { t: 'import', token, id, board?, first?, order? } → { game }: the host makes the lobby continue a game that is being
 * played at a real table. `board`: what lies on it (108 cells as in View.board: -1 empty, 7 a loose tile, 0–6 a hotel),
 * or null to make it an ordinary lobby again (what the players entered goes). `order`: the seats (their numbers now) in
 * the order the turn goes round the table. `first`: the seat that is on turn. From then on every player enters what they
 * hold (setupRequest) and `start` builds the game from it. Errors: no_game, not_host, started, setup_board (not a
 * possible board, or `first`/`order` without one), setup_players.
 */
function importRequest(PDO $db, array $req, int $now): array
{
    $owner = requireOwner($db, $req);
    $id = reqId($req);
    return inWrite($db, function () use ($db, $owner, $id, $req, $now): array {
        $g = gameRow($db, $id) ?? throw new Refusal('no_game');
        if ($g['host'] !== $owner) {
            throw new Refusal(seatOf($db, $id, $owner) === null ? 'not_seated' : 'not_host');
        }
        if ($g['status'] !== 'lobby' || $g['pair'] !== null) {
            throw new Refusal('started');
        }
        $setup = gameSetup($g);
        if (array_key_exists('board', $req)) {
            if ($req['board'] === null) {
                $setup = null;
                q($db, 'UPDATE seats SET setup = NULL WHERE game = ?', [$id]);
            } elseif (lqBoardValid($req['board'])) {
                $setup = ['board' => $req['board'], 'first' => $setup['first'] ?? $owner];
            } else {
                throw new Refusal('setup_board');
            }
        }
        if ($setup !== null && array_key_exists('order', $req)) {
            $order = $req['order'];
            $seats = array_keys(seatOwners($db, $id));
            $sorted = is_array($order) ? array_values($order) : [];
            sort($sorted);
            if (!is_array($order) || !array_is_list($order) || $sorted !== $seats) {
                throw new Refusal('setup_players');
            }
            renumberSeats($db, $id, $order);
        }
        if ($setup !== null && array_key_exists('first', $req)) {
            $setup['first'] = is_int($req['first']) ? (seatOwners($db, $id)[$req['first']] ?? throw new Refusal('setup_players')) : throw new Refusal('setup_players');
        }
        if ($setup === null && (array_key_exists('order', $req) || array_key_exists('first', $req))) {
            throw new Refusal('setup_board');
        }
        q($db, 'UPDATE games SET setup = ?, v = v + 1, updated = ? WHERE id = ?', [$setup === null ? null : json_encode($setup), $now, $id]);
        return ['game' => gameDetail($db, gameRow($db, $id), $owner, $now)];
    });
}

/**
 * { t: 'setup', token, id, hand, cash, shares } → { game }: what you hold at the real table this lobby continues: your
 * tiles (numbers, at most six, none of them on the board), your cash (whole hundreds) and your shares per hotel (seven
 * numbers). Nobody else gets to see it. Errors: no_game, not_seated, started, setup_board (the lobby continues no real
 * game), setup_hand (also: a tile someone else entered), setup_cash, setup_shares (also: more than 25 of a hotel between
 * you all).
 */
function setupRequest(PDO $db, array $req, int $now): array
{
    $owner = requireOwner($db, $req);
    $id = reqId($req);
    $mine = ['hand' => $req['hand'] ?? null, 'cash' => $req['cash'] ?? null, 'shares' => $req['shares'] ?? null];
    return inWrite($db, function () use ($db, $owner, $id, $mine, $now): array {
        $g = gameRow($db, $id) ?? throw new Refusal('no_game');
        $seat = one($db, 'SELECT seat, joined FROM seats WHERE game = ? AND owner = ?', [$id, $owner]);
        if ($seat === null || (int) $seat['joined'] === 0) {
            throw new Refusal('not_seated');
        }
        if ($g['status'] !== 'lobby') {
            throw new Refusal('started');
        }
        $setup = gameSetup($g) ?? throw new Refusal('setup_board');
        $error = lqCheckPlayer($setup['board'], $mine);
        if ($error !== null) {
            throw new Refusal($error);
        }
        $total = $mine['shares'];
        foreach (q($db, 'SELECT setup FROM seats WHERE game = ? AND seat <> ?', [$id, (int) $seat['seat']])->fetchAll() as $r) {
            $other = seatSetup($setup['board'], $r['setup']);
            if ($other === null) {
                continue; // nothing entered yet, or it no longer fits the board: they enter it again, checked against yours
            }
            if (array_intersect($mine['hand'], $other['hand']) !== []) {
                throw new Refusal('setup_hand');
            }
            foreach ($other['shares'] as $c => $n) {
                $total[$c] += $n;
                if ($total[$c] > LQ_RULES['shares']) {
                    throw new Refusal('setup_shares');
                }
            }
        }
        q($db, 'UPDATE seats SET setup = ? WHERE game = ? AND seat = ?', [json_encode($mine), $id, (int) $seat['seat']]);
        q($db, 'UPDATE games SET v = v + 1, updated = ? WHERE id = ?', [$now, $id]);
        return ['game' => gameDetail($db, gameRow($db, $id), $owner, $now)];
    });
}

/** GameDetail.import of lobby row `$g` (see protocol.ts) for the player in `$you`, from its seat rows; null for an ordinary lobby. */
function importDetail(array $g, array $rows, int $you): ?array
{
    $setup = $g['status'] === 'lobby' ? gameSetup($g) : null;
    if ($setup === null) {
        return null;
    }
    $first = -1;
    $host = 0;
    $ready = [];
    $mine = null;
    $left = array_fill(0, LQ_CHAIN_COUNT, LQ_RULES['shares']);
    foreach ($rows as $r) {
        $p = (int) $r['joined'] > 0 ? seatSetup($setup['board'], $r['setup']) : null;
        $ready[] = $p !== null;
        if ($r['owner'] !== '' && $r['owner'] === $setup['first']) {
            $first = (int) $r['seat'];
        }
        if ($r['owner'] !== '' && $r['owner'] === $g['host']) {
            $host = (int) $r['seat'];
        }
        if ((int) $r['seat'] === $you) {
            $mine = $p;
        } elseif ($p !== null) {
            foreach ($p['shares'] as $c => $n) {
                $left[$c] = max(0, $left[$c] - $n);
            }
        }
    }
    return ['board' => $setup['board'], 'first' => $first >= 0 ? $first : $host, 'ready' => $ready, 'mine' => $mine, 'left' => $left];
}

// ─── Games: continuing one from two phones (airplane mode) ─────────────────

/** Most moves a game from two phones may bring (MAX_MOVES in src/game/pair.ts). */
const PAIR_MOVES = 4000;

/** What lobby row `$g` continues from two phones: ['seed', 'moves' => [['seat', 'action'], …], 'seat' => the host's], or null. */
function pairSetup(array $g): ?array
{
    if (($g['pair'] ?? null) === null || $g['status'] !== 'lobby' || ($g['setup'] ?? null) === null) {
        return null;
    }
    $pair = json_decode((string) $g['setup'], true)['pair'] ?? null;
    return is_array($pair) && is_int($pair['seed'] ?? null) && is_array($pair['moves'] ?? null) && in_array($pair['seat'] ?? null, [0, 1], true)
        ? ['seed' => $pair['seed'], 'moves' => $pair['moves'], 'seat' => $pair['seat']] : null;
}

/** A game of two dealt from `$seed` with `$moves` played, or null when the rules refuse one of them. */
function pairState(int $seed, array $options, array $moves): ?array
{
    $state = lqNewGame($seed, 2, $options);
    foreach ($moves as $m) {
        if (lqApply($state, $m['seat'], $m['action']) !== null) {
            return null;
        }
    }
    return $state;
}

/** A move as text, the same whatever order its fields came in (moveKey in src/game/pair.ts). */
function pairMoveKey(array $move): string
{
    $action = $move['action'];
    ksort($action);
    return json_encode([$move['seat'], $action]);
}

/** Whether the list `$long` starts with all of `$short`. */
function pairExtends(array $long, array $short): bool
{
    if (count($long) < count($short)) {
        return false;
    }
    foreach ($short as $i => $m) {
        if (pairMoveKey($long[$i]) !== pairMoveKey($m)) {
            return false;
        }
    }
    return true;
}

/**
 * { t: 'adopt', token, pair: { id, seed, options, moves }, seat } → { game }: go on online with a game that two phones
 * played between them without a server (airplane mode, src/game/pair.ts). `pair` is that game as the phone has it,
 * `seat` the seat the phone plays (0 or 1).
 *
 * The first phone to ask gets a lobby for two with itself in it; the game is checked by playing its moves through the
 * rules here. The second phone asks the same with the same game (its id and seed are what only those two phones know)
 * and takes the other seat, or anyone joins with the lobby's code; either way the game then goes on at once, with the
 * server as referee (see pairStart). While it is a lobby, whichever phone brings more moves of the same game brings it
 * up to date (one may have played on while the other was out of reach).
 *
 * Errors: pair_moves (not a game the rules allow, or one that is over), pair_taken (it already goes on online and you
 * are not in it, or you ask for the seat the other phone has), too_many, name, blocked.
 */
function adoptRequest(PDO $db, array $req, int $now): array
{
    $owner = requireOwner($db, $req);
    $pair = $req['pair'] ?? null;
    $seat = $req['seat'] ?? null;
    if (!is_array($pair) || !is_string($pair['id'] ?? null) || !preg_match('/^[0-9a-z]{6,40}$/', $pair['id'])
        || !is_int($pair['seed'] ?? null) || $pair['seed'] < 1 || $pair['seed'] > 0xFFFFFFFF
        || !is_array($pair['moves'] ?? null) || !array_is_list($pair['moves']) || count($pair['moves']) > PAIR_MOVES
        || !in_array($seat, [0, 1], true)) {
        fail(400, 'Bad pair');
    }
    $moves = [];
    foreach ($pair['moves'] as $m) {
        if (!is_array($m) || !in_array($m['seat'] ?? null, [0, 1], true) || !is_array($m['action'] ?? null)) {
            fail(400, 'Bad pair');
        }
        $moves[] = ['seat' => $m['seat'], 'action' => $m['action']];
    }
    $id = $pair['id'];
    $seed = $pair['seed'];
    $options = reqOptions($pair);
    return inWrite($db, function () use ($db, $owner, $id, $seed, $options, $moves, $seat, $now): array|Refusal {
        $name = playerCheck($db, $owner, $now);
        $g = one($db, 'SELECT * FROM games WHERE pair = ?', [$id]);
        if ($g === null) {
            $limit = 'create:' . addressHash();
            if (overLimit($db, $limit, CREATES, CREATE_WINDOW, $now)) {
                return new Refusal('too_many');
            }
            $state = pairState($seed, $options, $moves);
            if ($state === null || $state['phase'] === 'over') {
                return new Refusal('pair_moves');
            }
            countLimit($db, $limit, CREATE_WINDOW, $now);
            $new = newGame($db, $owner, 2, $options, false, $now);
            q($db, 'UPDATE games SET pair = ?, setup = ? WHERE id = ?',
                [$id, json_encode(['pair' => ['seed' => $seed, 'moves' => $moves, 'seat' => $seat]]), $new]);
            addSeat($db, $new, 0, $owner, $now);
            return ['game' => gameDetail($db, gameRow($db, $new), $owner, $now)];
        }
        $gid = (int) $g['id'];
        $mine = seatOf($db, $gid, $owner);
        $stored = pairSetup($g);
        if ($stored === null) {
            // It goes on online already: yours if you play in it.
            return $mine === null ? new Refusal('pair_taken') : ['game' => gameDetail($db, $g, $owner, $now)];
        }
        if ($seed !== $stored['seed'] || ($mine === null) === ($seat === $stored['seat'])) {
            return new Refusal('pair_taken'); // not the same game, or the seat the other phone plays
        }
        // More moves of the same game than the lobby has: this phone played on.
        if (count($moves) > count($stored['moves']) && pairExtends($moves, $stored['moves'])) {
            $state = pairState($seed, gameOptions($g), $moves);
            if ($state !== null && $state['phase'] !== 'over') {
                $stored['moves'] = $moves;
                q($db, 'UPDATE games SET setup = ?, v = v + 1, updated = ? WHERE id = ?', [json_encode(['pair' => $stored]), $now, $gid]);
                $g = gameRow($db, $gid);
            }
        }
        if ($mine !== null) {
            return ['game' => gameDetail($db, $g, $owner, $now)];
        }
        $out = joinGame($db, $g, $owner, $name, $now);
        return $out instanceof Refusal ? $out : ['game' => $out];
    });
}

/**
 * The state a game from two phones (`$pair`, see pairSetup) goes on with as game `$id`: its moves played again through
 * the rules, and kept as this game's moves. Both phones knew the seed, and with it the draw pile and what the market
 * would do; from here the server is the referee, so the pile is shuffled anew and the market gets a new course. The
 * tiles the players hold stay what they were. Call inside a write.
 */
function pairStart(PDO $db, int $id, array $pair, array $options, int $seed, int $now): array
{
    $state = pairState($pair['seed'], $options, $pair['moves']) ?? throw new RuntimeException('Game ' . $id . ' has moves the rules refuse');
    for ($i = count($state['pile']) - 1; $i > 0; $i--) {
        $j = random_int(0, $i);
        [$state['pile'][$i], $state['pile'][$j]] = [$state['pile'][$j], $state['pile'][$i]];
    }
    $state['seed'] = $seed;
    $state['rng'] = random_int(0, 0xFFFFFFFF);
    foreach ($pair['moves'] as $n => $m) {
        q($db, 'INSERT OR REPLACE INTO moves (game, n, seat, action, at) VALUES (?, ?, ?, ?, ?)',
            [$id, $n, $m['seat'], json_encode($m['action'], JSON_UNESCAPED_UNICODE | JSON_INVALID_UTF8_SUBSTITUTE), $now]);
    }
    q($db, 'UPDATE games SET setup = NULL WHERE id = ?', [$id]);
    return $state;
}

// ─── Photos of a real table, read by Claude ────────────────────────────────

function scanKey(): string
{
    return defined('LIQUIDATE_ANTHROPIC_KEY') ? (string) LIQUIDATE_ANTHROPIC_KEY : '';
}

/**
 * { t: 'scan', token, id, kind, image } → what a photo shows, for the lobby `id` that continues (or is about to
 * continue) a game from a real table. `image`: a JPEG, base64. `kind` 'board' (the host) → { board }: the cells as in
 * View.board, hotels only where the photo shows which one; 'hand' → { hand, notes, shares }: your tiles, and your bank
 * notes (how many of 100, 500, 1000 and 5000) and shares per hotel when the photo shows them (else null). It is a suggestion the player checks
 * and corrects in the app; nothing is stored. The photo goes to Anthropic's API (see claudeJson) and is not kept here.
 * Errors: no_scan (no LIQUIDATE_ANTHROPIC_KEY), no_game, not_seated, not_host, started, too_many (SCANS per player per
 * SCAN_WINDOW), scan_failed.
 */
function scanRequest(PDO $db, array $req, int $now): array
{
    $owner = requireOwner($db, $req);
    $id = reqId($req);
    $kind = $req['kind'] ?? null;
    $image = $req['image'] ?? null;
    if ($kind !== 'board' && $kind !== 'hand') {
        fail(400, 'Bad kind');
    }
    $start = is_string($image) ? base64_decode(substr($image, 0, 8), true) : false;
    if (!is_string($image) || $start === false || !str_starts_with($start, "\xFF\xD8")
        || strspn($image, 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=') !== strlen($image)) {
        fail(400, 'Bad image');
    }
    if (scanKey() === '') {
        throw new Refusal('no_scan');
    }
    $g = inWrite($db, function () use ($db, $owner, $id, $kind, $now): array|Refusal {
        $g = gameRow($db, $id) ?? throw new Refusal('no_game');
        $seat = one($db, 'SELECT seat, joined FROM seats WHERE game = ? AND owner = ?', [$id, $owner]);
        if ($seat === null || (int) $seat['joined'] === 0) {
            throw new Refusal('not_seated');
        }
        if ($kind === 'board' && $g['host'] !== $owner) {
            throw new Refusal('not_host');
        }
        if ($g['status'] !== 'lobby') {
            throw new Refusal('started');
        }
        playerCheck($db, $owner, $now);
        $limit = 'scan:' . $owner;
        if (overLimit($db, $limit, SCANS, SCAN_WINDOW, $now)) {
            return new Refusal('too_many');
        }
        countLimit($db, $limit, SCAN_WINDOW, $now);
        return $g;
    });
    // The write is over: reading the photo takes a while.
    $hotels = array_column(LQ_CHAIN_SETS['classic'], 'name');
    $own = array_column(LQ_CHAIN_SETS[gameOptions($g)['companies']], 'name');
    $list = implode(', ', array_map(fn (int $i): string => $i . ' = ' . $hotels[$i] . ($own[$i] !== $hotels[$i] ? ' (or ' . $own[$i] . ')' : ''), array_keys($hotels)));
    $label = ['type' => 'string', 'description' => 'A square as printed: column number then row letter, e.g. "7C"'];
    $hotel = ['type' => 'integer', 'description' => 'The number of the hotel in the list, or -1 when you can\'t tell which one it is'];
    if ($kind === 'board') {
        $data = claudeJson(
            'This photo shows the board of the board game Acquire during a game. The board is a grid of 12 columns (1–12) by 9 rows '
            . '(A–I); every square is printed with its label (1A … 12I, in some editions written 1-A), and a tile lying on the '
            . 'board carries the label of the square it covers. Hotel chains are marked with a hotel building or marker standing '
            . "on one of their tiles.\n\n"
            . 'List every square that has a tile on it: look at each of the 108 squares, and use the printed labels and the '
            . 'position in the grid to name it. Then, for every hotel marker you see, give the hotel and one tile of the group it '
            . 'stands on. The hotels: ' . $list . ". Use -1 for a marker whose hotel isn't in the list or that you can't read.\n\n"
            . 'Report only what you see; when you doubt whether a square has a tile, leave it out and mention it in `doubts`.',
            $image,
            ['type' => 'object', 'additionalProperties' => false, 'required' => ['tiles', 'chains', 'doubts'], 'properties' => [
                'tiles' => ['type' => 'array', 'items' => $label],
                'chains' => ['type' => 'array', 'items' => ['type' => 'object', 'additionalProperties' => false, 'required' => ['hotel', 'tile'],
                    'properties' => ['hotel' => $hotel, 'tile' => $label]]],
                'doubts' => ['type' => 'string'],
            ]],
        ) ?? throw new Refusal('scan_failed');
        return ['board' => scanBoard($data)];
    }
    $data = claudeJson(
        'This photo shows what one player of the board game Acquire has in front of them: their tiles (small tiles printed with '
        . 'a square of the board: a column number 1–12 and a row letter A–I, like 7C, in some editions 7-C), and maybe their '
        . "bank notes and their share cards (each share card names one hotel).\n\n"
        . 'List the labels of the tiles. If bank notes are visible, count them per value (100, 500, 1000 or 5000). If share '
        . 'cards are visible, count them per hotel: ' . $list . ". Leave out a hotel you can't tell (-1 for a card you see but "
        . "can't read).\n\n"
        . 'Count only what you can see: cards in a stack you can\'t count are a doubt, mentioned in `doubts`, not a guess.',
        $image,
        ['type' => 'object', 'additionalProperties' => false, 'required' => ['tiles', 'notes', 'shares', 'doubts'], 'properties' => [
            'tiles' => ['type' => 'array', 'items' => $label],
            'notes' => ['type' => 'array', 'items' => ['type' => 'object', 'additionalProperties' => false, 'required' => ['value', 'count'],
                'properties' => ['value' => ['type' => 'integer', 'enum' => SCAN_NOTES], 'count' => ['type' => 'integer']]]],
            'shares' => ['type' => 'array', 'items' => ['type' => 'object', 'additionalProperties' => false, 'required' => ['hotel', 'count'],
                'properties' => ['hotel' => $hotel, 'count' => ['type' => 'integer']]]],
            'doubts' => ['type' => 'string'],
        ]],
    ) ?? throw new Refusal('scan_failed');
    return scanHand($data, gameSetup($g)['board'] ?? null);
}

/** "7C", "7-c" or "C7" → the tile's number, or null. */
function tileOf(mixed $label): ?int
{
    if (!is_string($label)) {
        return null;
    }
    $label = strtoupper((string) preg_replace('/[\s.\-–_]+/u', '', $label));
    if (preg_match('/^(1[0-2]|[1-9])([A-I])$/', $label, $m) !== 1 && (preg_match('/^([A-I])(1[0-2]|[1-9])$/', $label, $n) !== 1)) {
        return null;
    }
    [$col, $row] = isset($m[2]) ? [(int) $m[1], $m[2]] : [(int) $n[2], $n[1]];
    return strpos(LQ_ROW_LETTERS, $row) * LQ_COLS + $col - 1;
}

/**
 * The board a photo showed (see scanRequest): every tile loose, and a group of two or more the hotel whose marker
 * stands on it (each hotel once). Always a possible board; what the photo didn't tell, the host fills in.
 */
function scanBoard(array $data): array
{
    $board = array_fill(0, LQ_TILES, LQ_EMPTY);
    foreach (is_array($data['tiles'] ?? null) ? $data['tiles'] : [] as $label) {
        $t = tileOf($label);
        if ($t !== null) {
            $board[$t] = LQ_LOOSE;
        }
    }
    $groups = lqGroups($board);
    $used = [];
    foreach (is_array($data['chains'] ?? null) ? $data['chains'] : [] as $c) {
        $hotel = is_array($c) ? ($c['hotel'] ?? null) : null;
        $t = is_array($c) ? tileOf($c['tile'] ?? null) : null;
        if (!is_int($hotel) || $hotel < 0 || $hotel >= LQ_CHAIN_COUNT || isset($used[$hotel]) || $t === null || $board[$t] !== LQ_LOOSE) {
            continue;
        }
        foreach ($groups as $group) {
            if (in_array($t, $group, true) && count($group) >= 2) {
                foreach ($group as $x) {
                    $board[$x] = $hotel;
                }
                $used[$hotel] = true;
            }
        }
    }
    return $board;
}

/**
 * What a photo showed of a player's things (see scanRequest): { hand, notes, shares }. Tiles that lie on `$board` (when
 * the lobby has one) are left out; `notes` (how many of each of SCAN_NOTES) and `shares` (per hotel) are null when the
 * photo showed no bank notes or share cards.
 */
function scanHand(array $data, ?array $board): array
{
    $hand = [];
    foreach (is_array($data['tiles'] ?? null) ? $data['tiles'] : [] as $label) {
        $t = tileOf($label);
        if ($t !== null && !in_array($t, $hand, true) && ($board === null || $board[$t] === LQ_EMPTY) && count($hand) < LQ_RULES['handSize']) {
            $hand[] = $t;
        }
    }
    $notes = null;
    foreach (is_array($data['notes'] ?? null) ? $data['notes'] : [] as $n) {
        $at = is_array($n) ? array_search($n['value'] ?? null, SCAN_NOTES, true) : false;
        $count = is_array($n) ? ($n['count'] ?? null) : null;
        if ($at !== false && is_int($count) && $count > 0) {
            $notes ??= array_fill(0, count(SCAN_NOTES), 0);
            $notes[$at] = min(99, $notes[$at] + $count);
        }
    }
    $shares = null;
    foreach (is_array($data['shares'] ?? null) ? $data['shares'] : [] as $n) {
        $hotel = is_array($n) ? ($n['hotel'] ?? null) : null;
        $count = is_array($n) ? ($n['count'] ?? null) : null;
        if (is_int($hotel) && $hotel >= 0 && $hotel < LQ_CHAIN_COUNT && is_int($count) && $count > 0) {
            $shares ??= array_fill(0, LQ_CHAIN_COUNT, 0);
            $shares[$hotel] = min(LQ_RULES['shares'], $shares[$hotel] + $count);
        }
    }
    return ['hand' => $hand, 'notes' => $notes, 'shares' => $shares];
}

/**
 * Ask Claude about a photo (`$image`: a JPEG, base64) and get its answer as JSON that follows `$schema` (structured
 * output): one request to Anthropic's Messages API with curl, no SDK (like the web pushes: this server has no
 * libraries). Null when it fails (no curl, an HTTP error, a refusal, a cut-off answer); the reason goes to the error log.
 */
function claudeJson(string $prompt, string $image, array $schema): ?array
{
    if (!function_exists('curl_init')) {
        error_log('liquidate: scan needs the curl extension');
        return null;
    }
    $body = json_encode([
        'model' => defined('LIQUIDATE_ANTHROPIC_MODEL') ? (string) LIQUIDATE_ANTHROPIC_MODEL : SCAN_MODEL,
        'max_tokens' => 16000,
        // Reading 108 squares right matters more than a few seconds: think it through.
        'output_config' => ['effort' => 'high', 'format' => ['type' => 'json_schema', 'schema' => $schema]],
        // Should a safety classifier decline the photo, the API tries its fallback model within the same request.
        'fallbacks' => 'default',
        'messages' => [['role' => 'user', 'content' => [
            ['type' => 'image', 'source' => ['type' => 'base64', 'media_type' => 'image/jpeg', 'data' => $image]],
            ['type' => 'text', 'text' => $prompt],
        ]]],
    ], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    @set_time_limit(SCAN_TIMEOUT + 20);
    $curl = curl_init(defined('LIQUIDATE_ANTHROPIC_URL') ? (string) LIQUIDATE_ANTHROPIC_URL : 'https://api.anthropic.com/v1/messages');
    curl_setopt_array($curl, [
        CURLOPT_POST => true,
        CURLOPT_POSTFIELDS => $body,
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_CONNECTTIMEOUT => 10,
        CURLOPT_TIMEOUT => SCAN_TIMEOUT,
        CURLOPT_HTTPHEADER => [
            'Content-Type: application/json',
            'x-api-key: ' . scanKey(),
            'anthropic-version: 2026-10-21',
            'anthropic-beta: server-side-fallback-2026-07-01',
        ],
    ]);
    $raw = curl_exec($curl);
    $status = (int) curl_getinfo($curl, CURLINFO_RESPONSE_CODE);
    $problem = $raw === false ? curl_error($curl) : '';
    $answer = is_string($raw) ? json_decode($raw, true) : null;
    if ($status !== 200 || !is_array($answer)) {
        error_log('liquidate: scan failed: HTTP ' . $status . ' ' . ($problem !== '' ? $problem : substr((string) $raw, 0, 300)));
        return null;
    }
    if (($answer['stop_reason'] ?? '') !== 'end_turn') {
        error_log('liquidate: scan stopped with ' . json_encode($answer['stop_reason'] ?? null));
        return null;
    }
    foreach (is_array($answer['content'] ?? null) ? $answer['content'] : [] as $block) {
        if (is_array($block) && ($block['type'] ?? '') === 'text') {
            $data = json_decode((string) ($block['text'] ?? ''), true);
            return is_array($data) ? $data : null;
        }
    }
    return null;
}

/**
 * { t: 'rematch', token, id } → { game }: the same players again, from a finished game. The first to ask makes a new
 * lobby (they host it, the other players are invited, same size and options, starts by itself once they all joined);
 * whoever asks after that gets that lobby, and joins it (accepting their invitation). Errors: no_game, not_seated,
 * started (the game isn't over, or the rematch began without you), full, name, blocked.
 */
function rematchRequest(PDO $db, array $req, int $now): array
{
    $owner = requireOwner($db, $req);
    $id = reqId($req);
    return inWrite($db, function () use ($db, $owner, $id, $now): array|Refusal {
        $g = gameRow($db, $id) ?? throw new Refusal('no_game');
        if (seatOf($db, $id, $owner) === null) {
            throw new Refusal('not_seated');
        }
        if ($g['status'] !== 'over') {
            throw new Refusal('started');
        }
        $name = playerCheck($db, $owner, $now);
        $next = (int) $g['rematch'] > 0 ? gameRow($db, (int) $g['rematch']) : null;
        if ($next !== null) {
            if ($next['status'] !== 'lobby' && seatOf($db, (int) $next['id'], $owner) === null) {
                throw new Refusal('started');
            }
            $out = joinGame($db, $next, $owner, $name, $now);
            return $out instanceof Refusal ? $out : ['game' => $out];
        }
        $others = [];
        foreach (seatOwners($db, $id) as $other) {
            $blocked = value($db, 'SELECT blocked FROM players WHERE owner = ?', [$other]);
            if ($other !== '' && $other !== $owner && $blocked !== null && (int) $blocked === 0) {
                $others[] = $other;
            }
        }
        $new = newGame($db, $owner, (int) $g['max'], gameOptions($g), $others !== [], $now);
        addSeat($db, $new, 0, $owner, $now);
        foreach ($others as $i => $other) {
            addSeat($db, $new, $i + 1, $other, 0);
            notify($db, $new, $other, 'invite', ['from' => $name], $now);
        }
        // The players still looking at the finished game see the new one appear (v), without it moving up their list.
        q($db, 'UPDATE games SET rematch = ?, v = v + 1 WHERE id = ?', [$new, $id]);
        return ['game' => gameDetail($db, gameRow($db, $new), $owner, $now)];
    });
}

/** The request's `max`: 2–6 players. */
function reqMax(array $req): int
{
    $max = $req['max'] ?? null;
    if (!is_int($max) || $max < MIN_PLAYERS || $max > MAX_PLAYERS) {
        fail(400, 'Bad max');
    }
    return $max;
}

/** The request's `options` ({ market, companies, hideCash, hideShares }; an unknown or missing company set is the house one). */
function reqOptions(array $req): array
{
    $options = $req['options'] ?? [];
    if (!is_array($options)) {
        fail(400, 'Bad options');
    }
    return [
        'market' => ($options['market'] ?? false) === true,
        'companies' => lqCompaniesOf($options),
        'hideCash' => ($options['hideCash'] ?? false) === true,
        'hideShares' => ($options['hideShares'] ?? false) === true,
    ];
}

/** Options (as reqOptions and gameOptions give them) as stored in games.options. */
function optionsJson(array $options): string
{
    return json_encode(['market' => $options['market'], 'companies' => $options['companies'], 'hideCash' => $options['hideCash'], 'hideShares' => $options['hideShares']]);
}

/** The request's game `id`. */
function reqId(array $req): int
{
    $id = $req['id'] ?? null;
    if (!is_int($id) || $id <= 0) {
        fail(400, 'Bad id');
    }
    return $id;
}

// ─── Games: playing ────────────────────────────────────────────────────────

/**
 * { t: 'game', token, id, v? } → { game } (GameDetail), or { same: true, online } when its version is still `v`
 * (`online`: Seat.online of every seat, which changes without a new version). Only for the game's players, invited
 * ones included: game ids are sequential, so a lobby (with its join code) must not be visible to anyone who guesses an id;
 * strangers join with the code they were given. Notes your seat as seen (see markSeen).
 * Errors: no_game, not_seated.
 */
function gameRequest(PDO $db, array $req, int $now): array
{
    $owner = requireOwner($db, $req);
    $id = reqId($req);
    $g = one($db, 'SELECT id, status, v FROM games WHERE id = ?', [$id]) ?? throw new Refusal('no_game');
    $seat = one($db, 'SELECT seat, seen FROM seats WHERE game = ? AND owner = ?', [$id, $owner]);
    if ($seat === null) {
        throw new Refusal('not_seated');
    }
    markSeen($db, $owner, $id, (int) $seat['seat'], (int) $seat['seen'], $now);
    if (($req['v'] ?? null) === (int) $g['v']) {
        return ['same' => true, 'online' => array_map(fn (array $s): bool => $s['online'], seatList(seatRows($db, [$id])[$id] ?? [], 'en', $now))];
    }
    return ['game' => gameDetail($db, gameRow($db, $id) ?? throw new Refusal('no_game'), $owner, $now)];
}

/**
 * The only write a poll does: note that `$owner` looks at seat `$seat` of game `$id` (when that was SEAT_SEEN_EVERY
 * seconds ago), and at the game as a whole (PLAYER_SEEN_EVERY).
 */
function markSeen(PDO $db, string $owner, int $id, int $seat, int $seen, int $now): void
{
    if ($seen >= $now - SEAT_SEEN_EVERY) {
        return;
    }
    inWrite($db, function () use ($db, $owner, $id, $seat, $now): array {
        q($db, 'UPDATE seats SET seen = ? WHERE game = ? AND seat = ?', [$now, $id, $seat]);
        q($db, 'UPDATE players SET seen = ? WHERE owner = ? AND seen < ?', [$now, $owner, $now - PLAYER_SEEN_EVERY]);
        return [];
    });
}

/**
 * { t: 'act', token, id, n, action } → { game }: play `action` (see Action in src/core/engine.ts) in your seat. `n` must
 * be the number of moves in the view you acted on (else 'stale': someone else came first). Resigning ({ t: 'resign' })
 * works from any seat at any moment, whatever `n`; it ends the game. A refused action answers { error, code, game } so
 * the app can catch up. Errors: no_game, not_seated, started (still a lobby), stale, and the rules' own (ACTION_ERRORS).
 */
function actRequest(PDO $db, array $req, int $now): array
{
    $owner = requireOwner($db, $req);
    $id = reqId($req);
    $n = $req['n'] ?? null;
    $action = $req['action'] ?? null;
    $resign = is_array($action) && ($action['t'] ?? null) === 'resign';
    if (!$resign && !is_int($n)) {
        fail(400, 'Bad n');
    }
    return inWrite($db, function () use ($db, $owner, $id, $n, $action, $resign, $now): array {
        $g = gameRow($db, $id) ?? throw new Refusal('no_game');
        $seat = seatOf($db, $id, $owner) ?? throw new Refusal('not_seated');
        if ($g['status'] === 'lobby') {
            throw new Refusal('started');
        }
        $state = json_decode((string) $g['state'], true);
        if (!is_array($state)) {
            throw new RuntimeException('Game ' . $id . ' has no state');
        }
        if ($g['status'] === 'over') {
            throw new Refusal('over', ['game' => gameDetail($db, $g, $owner, $now)]);
        }
        if (!$resign && $n !== (int) $state['moves']) {
            throw new Refusal('stale', ['game' => gameDetail($db, $g, $owner, $now)]);
        }
        $error = lqApply($state, $seat, $action);
        if ($error !== null) {
            throw new Refusal($error, ['game' => gameDetail($db, $g, $owner, $now)]);
        }
        touchPlayer($db, $owner, $now);
        return ['game' => gameDetail($db, saveMove($db, $g, $state, $seat, $action, $now), $owner, $now)];
    });
}

/**
 * Store game `$g` after seat `$seat` played `$action` (already applied to `$state`): the state, what the lists show, the
 * move. Whoever has to act now hears it's their turn (not the player who just acted: in a takeover they may decide
 * next); when the game is over, everyone else hears who won. Returns the stored row. Call inside a write.
 */
function saveMove(PDO $db, array $g, array $state, int $seat, mixed $action, int $now): array
{
    $id = (int) $g['id'];
    $owners = seatOwners($db, $id);
    $actor = lqActor($state);
    $over = $state['phase'] === 'over';
    $winners = [];
    foreach ($over && is_array($state['result']) ? $state['result'] : [] as $r) {
        if ((int) $r['place'] === 1) {
            $winners[] = (int) $r['seat'];
        }
    }
    q($db, 'UPDATE games SET state = ?, board = ?, v = v + 1, moves = ?, turns = ?, turn = ?, actor = ?, status = ?, winners = ?,
        ended = ?, updated = ? WHERE id = ?', [
        json_encode($state), json_encode($state['board']), (int) $state['moves'], (int) $state['turns'], $actor,
        $actor >= 0 ? ($owners[$actor] ?? '') : '', $over ? 'over' : 'active', json_encode($winners), $over ? $now : 0, $now, $id,
    ]);
    q($db, 'INSERT OR REPLACE INTO moves (game, n, seat, action, at) VALUES (?, ?, ?, ?, ?)',
        [$id, (int) $state['moves'] - 1, $seat, json_encode($action, JSON_UNESCAPED_UNICODE | JSON_INVALID_UTF8_SUBSTITUTE), $now]);
    if ($over) {
        statCount($db, $now, 'finished', count($owners));
        foreach ($owners as $s => $owner) {
            if ($s !== $seat) {
                notify($db, $id, $owner, 'over', ['won' => in_array($s, $winners, true), 'winners' => $winners], $now);
            }
        }
    } elseif ($actor >= 0 && $actor !== $seat) {
        notify($db, $id, $owners[$actor] ?? '', 'turn', turnVars($state), $now);
    }
    return gameRow($db, $id);
}

/** What a turn push needs from the state: the company being taken over when the player decides on their shares (and its set). */
function turnVars(array $state): array
{
    return $state['phase'] === 'dispose' && is_array($state['merge'])
        ? ['chain' => (int) $state['merge']['current'], 'companies' => lqCompaniesOf($state['options'] ?? [])]
        : [];
}

/**
 * { t: 'chat', token, id, text } → { game }: a chat line from a player who joined the game (any stage). No control or
 * invisible characters, no spaces around it, at most MAX_CHAT characters. The others get a push (at most one per game
 * per CHAT_PUSH_WINDOW seconds) unless they're looking. Errors: no_game, not_seated, blocked, too_many (CHATS per
 * CHAT_WINDOW seconds).
 */
function chatRequest(PDO $db, array $req, int $now): array
{
    $owner = requireOwner($db, $req);
    $id = reqId($req);
    $text = cleanChat($req['text'] ?? null);
    if ($text === '') {
        fail(400, 'Empty message');
    }
    return inWrite($db, function () use ($db, $owner, $id, $text, $now): array {
        $g = gameRow($db, $id) ?? throw new Refusal('no_game');
        $seat = one($db, 'SELECT seat, joined FROM seats WHERE game = ? AND owner = ?', [$id, $owner]);
        if ($seat === null || (int) $seat['joined'] === 0) {
            throw new Refusal('not_seated');
        }
        if ((int) ensurePlayer($db, $owner, $now)['blocked'] === 1) {
            throw new Refusal('blocked');
        }
        $limit = 'chat:' . $owner;
        if (overLimit($db, $limit, CHATS, CHAT_WINDOW, $now)) {
            throw new Refusal('too_many');
        }
        countLimit($db, $limit, CHAT_WINDOW, $now);
        touchPlayer($db, $owner, $now);
        q($db, 'INSERT INTO chat (game, seat, text, at) VALUES (?, ?, ?, ?)', [$id, (int) $seat['seat'], $text, $now]);
        q($db, 'UPDATE games SET v = v + 1, updated = ? WHERE id = ?', [$now, $id]);
        $from = ownerName($db, $owner) ?? '';
        foreach (q($db, 'SELECT owner FROM seats WHERE game = ? AND joined > 0 AND owner <> \'\' AND owner <> ?', [$id, $owner])->fetchAll(PDO::FETCH_COLUMN) as $other) {
            $key = 'chatpush:' . $id . ':' . $other;
            if (!overLimit($db, $key, 1, CHAT_PUSH_WINDOW, $now) && notify($db, $id, $other, 'chat', ['from' => $from, 'text' => $text], $now)) {
                countLimit($db, $key, CHAT_PUSH_WINDOW, $now);
            }
        }
        return ['game' => gameDetail($db, gameRow($db, $id), $owner, $now)];
    });
}

/**
 * A chat line as it is kept: control characters (also line breaks) become a space, invisible ones go (except the
 * zero-width joiner inside emoji), no spaces around it, at most MAX_CHAT characters. '' for anything else (or bad UTF-8).
 */
function cleanChat(mixed $text): string
{
    if (!is_string($text)) {
        return '';
    }
    $text = (string) preg_replace(['/[\x00-\x1F\x7F]+/u', '/(?!\x{200D})\p{Cf}/u'], [' ', ''], $text);
    $text = (string) preg_replace('/^[\p{Z}\s]+|[\p{Z}\s]+$/u', '', $text);
    preg_match_all('/./us', $text, $chars);
    return (string) preg_replace('/[\p{Z}\s]+$/u', '', implode('', array_slice($chars[0], 0, MAX_CHAT)));
}

/**
 * { t: 'nudge', token, id } → { ok: true, sent }: remind the player on turn, with a push or (without push, if they have
 * an e-mail address) a mail; `sent` false when there's no way to reach them or they're looking at the game right now.
 * Once per NUDGE_WINDOW seconds per game per sender. Errors: no_game, not_seated, started (lobby), over, turn (it's your
 * own turn), too_many.
 */
function nudgeRequest(PDO $db, array $req, int $now): array
{
    $owner = requireOwner($db, $req);
    $id = reqId($req);
    return inWrite($db, function () use ($db, $owner, $id, $now): array {
        $g = gameRow($db, $id) ?? throw new Refusal('no_game');
        $seat = seatOf($db, $id, $owner) ?? throw new Refusal('not_seated');
        if ($g['status'] !== 'active') {
            throw new Refusal($g['status'] === 'over' ? 'over' : 'started');
        }
        if ((int) $g['turn'] === $seat) {
            throw new Refusal('turn');
        }
        $key = 'nudge:' . $id . ':' . $owner;
        if (overLimit($db, $key, 1, NUDGE_WINDOW, $now)) {
            throw new Refusal('too_many');
        }
        $sent = notify($db, $id, (string) $g['actor'], 'nudge', ['from' => ownerName($db, $owner) ?? ''], $now);
        if ($sent) {
            countLimit($db, $key, NUDGE_WINDOW, $now);
        }
        return ['ok' => true, 'sent' => $sent];
    });
}

/** The game row (all columns, with the state), or null. */
function gameRow(PDO $db, int $id): ?array
{
    return one($db, 'SELECT * FROM games WHERE id = ?', [$id]);
}

/** The seat of `$owner` in game `$id`, or null. */
function seatOf(PDO $db, int $id, string $owner): ?int
{
    $seat = value($db, 'SELECT seat FROM seats WHERE game = ? AND owner = ?', [$id, $owner]);
    return $seat === null ? null : (int) $seat;
}

/** [seat => owner] of game `$id` ('' for a deleted player). */
function seatOwners(PDO $db, int $id): array
{
    $owners = [];
    foreach (q($db, 'SELECT seat, owner FROM seats WHERE game = ? ORDER BY seat', [$id])->fetchAll() as $r) {
        $owners[(int) $r['seat']] = (string) $r['owner'];
    }
    return $owners;
}

/** A game's options as stored (games from before the company sets have none: the house companies; from before the secret options: open). */
function gameOptions(array $g): array
{
    $options = json_decode((string) $g['options'], true);
    $options = is_array($options) ? $options : [];
    return [
        'market' => !empty($options['market']),
        'companies' => lqCompaniesOf($options),
        'hideCash' => !empty($options['hideCash']),
        'hideShares' => !empty($options['hideShares']),
    ];
}

/** The seats of games `$ids` with their player's pid, current name and when they were last seen: [game => rows]. */
function seatRows(PDO $db, array $ids): array
{
    if ($ids === []) {
        return [];
    }
    $st = q($db, 'SELECT s.game, s.seat, s.owner, s.name, s.joined, s.seen, s.mailed, s.setup, COALESCE(p.pid, \'\') AS pid,
        COALESCE(p.seen, 0) AS player_seen, n.name AS current FROM seats s
        LEFT JOIN players p ON p.owner = s.owner AND s.owner <> \'\' LEFT JOIN names n ON n.owner = s.owner AND s.owner <> \'\'
        WHERE s.game IN (' . marks(count($ids)) . ') ORDER BY s.game, s.seat', array_values($ids));
    $out = [];
    foreach ($st->fetchAll() as $r) {
        $out[(int) $r['game']][] = $r;
    }
    return $out;
}

/** The name shown for a seat (see seatRows): the player's name now, else the one they joined with, else "Player". */
function seatName(array $row, string $lang): string
{
    if ($row['owner'] !== '' && $row['current'] !== null) {
        return (string) $row['current'];
    }
    return $row['owner'] !== '' && $row['name'] !== '' ? (string) $row['name'] : langText($lang, 'player');
}

/** Seat[] (protocol.ts) of seat rows. */
function seatList(array $rows, string $lang, int $now): array
{
    $seats = [];
    foreach ($rows as $r) {
        $seats[] = [
            'seat' => (int) $r['seat'],
            'name' => seatName($r, $lang),
            'joined' => (int) $r['joined'] > 0,
            'online' => $r['owner'] !== '' && max((int) $r['seen'], (int) $r['player_seen']) >= $now - ONLINE_SECONDS,
            'pid' => (string) $r['pid'],
        ];
    }
    return $seats;
}

/**
 * The seat that has to act in game row `$g` (-1: lobby or over): the owner in `games.actor`, which is not always the
 * player on turn (in a merger, everyone with shares of the company taken over decides in turn).
 */
function actorSeat(array $g, array $seats): int
{
    if ($g['status'] !== 'active' || (string) $g['actor'] === '') {
        return -1;
    }
    foreach ($seats as $s) {
        if ($s['owner'] === $g['actor']) {
            return (int) $s['seat'];
        }
    }
    return -1;
}

/** GameSummary (protocol.ts) of a game row (GAME_COLUMNS) and its seats, for `$owner`. */
function gameSummary(array $g, array $seats, string $owner, string $lang, int $now): array
{
    $you = -1;
    $invited = false;
    foreach ($seats as $s) {
        if ($s['owner'] === $owner) {
            $you = (int) $s['seat'];
            $invited = (int) $s['joined'] === 0;
        }
    }
    $board = $g['board'] === null ? null : json_decode((string) $g['board'], true);
    return [
        'id' => (int) $g['id'],
        'code' => $g['code'],
        'status' => $g['status'],
        'seats' => seatList($seats, $lang, $now),
        'you' => $you,
        'actor' => actorSeat($g, $seats),
        'invited' => $invited,
        'v' => (int) $g['v'],
        'updated' => (int) $g['updated'],
        'moves' => (int) $g['moves'],
        'winners' => array_map('intval', json_decode((string) $g['winners'], true) ?: []),
        'board' => is_array($board) ? $board : null,
        'companies' => gameOptions($g)['companies'],
    ] + (($g['pair'] ?? null) === null ? [] : ['pair' => (string) $g['pair']]);
}

/** GameDetail (protocol.ts): game row `$g` (all columns) as `$owner` sees it. */
function gameDetail(PDO $db, array $g, string $owner, int $now): array
{
    $id = (int) $g['id'];
    $lang = playerLang($db, $owner);
    $rows = seatRows($db, [$id])[$id] ?? [];
    $you = -1;
    $host = -1;
    foreach ($rows as $r) {
        if ($r['owner'] !== '' && $r['owner'] === $owner) {
            $you = (int) $r['seat'];
        }
        if ($r['owner'] !== '' && $r['owner'] === $g['host']) {
            $host = (int) $r['seat'];
        }
    }
    $state = $g['state'] === null ? null : json_decode((string) $g['state'], true);
    $import = importDetail($g, $rows, $you);
    return ($import === null ? [] : ['import' => $import]) + ($g['status'] === 'lobby' && scanKey() !== '' ? ['scan' => true] : [])
        + (($g['pair'] ?? null) === null ? [] : ['pair' => (string) $g['pair']]) + [
        'id' => $id,
        'code' => $g['code'],
        'status' => $g['status'],
        'v' => (int) $g['v'],
        'host' => $host,
        'you' => $you,
        'max' => (int) $g['max'],
        'options' => gameOptions($g),
        'seats' => seatList($rows, $lang, $now),
        'view' => is_array($state) ? lqViewFor($state, $you) : null,
        'chat' => chatLines($db, $id, CHAT_SHOWN),
        'rematch' => (int) $g['rematch'],
        'created' => (int) $g['created'],
        'updated' => (int) $g['updated'],
    ];
}

/** The last `$limit` chat lines of game `$id`, oldest first (0: all). */
function chatLines(PDO $db, int $id, int $limit): array
{
    $st = q($db, 'SELECT id, seat, text, at FROM chat WHERE game = ? ORDER BY id DESC' . ($limit > 0 ? ' LIMIT ' . $limit : ''), [$id]);
    $lines = [];
    foreach (array_reverse($st->fetchAll()) as $r) {
        $lines[] = ['id' => (int) $r['id'], 'seat' => (int) $r['seat'], 'text' => $r['text'], 'at' => (int) $r['at']];
    }
    return $lines;
}

// ─── Notifications: web push and mail ──────────────────────────────────────

/**
 * { t: 'push', token, sub: PushSubscription.toJSON() | null, lang } → { ok: true }: this device's web push subscription
 * (one per device; a newer one replaces it), or null to stop. `lang`: the language of its pushes.
 */
function pushRequest(PDO $db, array $req, int $now): array
{
    $device = tokenDevice($req['token'] ?? null);
    if ($device === null) {
        fail(400, 'Bad token');
    }
    $sub = $req['sub'] ?? null;
    if ($sub !== null) {
        $endpoint = is_array($sub) ? ($sub['endpoint'] ?? null) : null;
        $p256dh = is_array($sub) && is_array($sub['keys'] ?? null) ? ($sub['keys']['p256dh'] ?? null) : null;
        $auth = is_array($sub) && is_array($sub['keys'] ?? null) ? ($sub['keys']['auth'] ?? null) : null;
        $point = is_string($p256dh) ? b64urlDecode($p256dh) : null;
        $secret = is_string($auth) ? b64urlDecode($auth) : null;
        if (!is_string($endpoint) || strlen($endpoint) > MAX_ENDPOINT || !str_starts_with($endpoint, 'https://')
            || !is_string(parse_url($endpoint, PHP_URL_HOST)) || $point === null || strlen($point) !== 65 || $point[0] !== "\x04"
            || p256Public($point) === null || $secret === null || strlen($secret) !== 16) {
            fail(400, 'Bad subscription');
        }
    }
    $lang = reqLang($req) ?? 'en';
    return inWrite($db, function () use ($db, $device, $sub, $lang, $now): array {
        q($db, 'DELETE FROM push_subs WHERE device = ?', [$device]);
        if ($sub !== null) {
            // OR REPLACE: a browser whose site data was cleared is a new device with the same subscription.
            q($db, 'INSERT OR REPLACE INTO push_subs (device, endpoint, owner, p256dh, auth, lang, at) VALUES (?, ?, ?, ?, ?, ?, ?)',
                [$device, $sub['endpoint'], deviceOwner($db, $device), b64url(b64urlDecode($sub['keys']['p256dh'])),
                    b64url(b64urlDecode($sub['keys']['auth'])), $lang, $now]);
        }
        return ['ok' => true];
    });
}

/** { t: 'notify', token, mail } → { ok: true }: turn mails on or off (they need an e-mail address, see mailRequest). */
function notifyRequest(PDO $db, array $req, int $now): array
{
    $owner = requireOwner($db, $req);
    if (!is_bool($req['mail'] ?? null)) {
        fail(400, 'Bad mail');
    }
    return inWrite($db, function () use ($db, $owner, $req, $now): array {
        ensurePlayer($db, $owner, $now);
        q($db, 'UPDATE players SET mail = ? WHERE owner = ?', [$req['mail'] ? 1 : 0, $owner]);
        return ['ok' => true];
    });
}

/**
 * The notifications waiting for sendNotices; `$add` adds one, `$keep` drops all but the first `$keep`.
 */
function notices(?array $add = null, ?int $keep = null): array
{
    static $list = [];
    if ($add !== null) {
        $list[] = $add;
    }
    if ($keep !== null) {
        $list = array_slice($list, 0, $keep);
    }
    return $list;
}

/**
 * Tell player `$owner` about game `$game` once this request has its answer (see sendNotices). `$kind`: 'turn' (with
 * `chain` while they decide on their shares in a takeover), 'over' (`won`, `winners`), 'invite', 'join', 'chat' (`from`,
 * `text`), 'start' or 'nudge' (`from`). Nothing for a player looking at that game right now (seen in the last
 * WATCH_SECONDS). Pushes go to every device they subscribed; a mail goes for a turn (with turn mails on, an e-mail
 * address, and at most one unanswered mail per game: none until they opened the game after the last one), for an
 * invitation (without push, with turn mails on) and a nudge (without push). Returns whether anything will be sent. Call
 * inside the write that caused it: a rollback forgets it.
 */
function notify(PDO $db, int $game, string $owner, string $kind, array $vars, int $now): bool
{
    if ($owner === '') {
        return false;
    }
    $seat = one($db, 'SELECT seat, seen, mailed FROM seats WHERE game = ? AND owner = ?', [$game, $owner]);
    if ($seat !== null && (int) $seat['seen'] >= $now - WATCH_SECONDS) {
        return false;
    }
    $player = one($db, 'SELECT mail FROM players WHERE owner = ?', [$owner]);
    if ($player === null) {
        return false;
    }
    $push = (int) value($db, 'SELECT COUNT(*) FROM push_subs WHERE owner = ?', [$owner]) > 0;
    $email = ownerEmail($db, $owner);
    $mail = match ($kind) {
        'turn' => $email !== null && (int) $player['mail'] === 1 && $seat !== null && (int) $seat['mailed'] <= (int) $seat['seen'],
        'invite' => !$push && $email !== null && (int) $player['mail'] === 1,
        'nudge' => !$push && $email !== null,
        default => false,
    };
    if ($mail && $kind === 'turn') {
        q($db, 'UPDATE seats SET mailed = ? WHERE game = ? AND seat = ?', [$now, $game, (int) $seat['seat']]);
    }
    if (!$push && !$mail) {
        return false;
    }
    notices(['kind' => $kind, 'game' => $game, 'owner' => $owner, 'push' => $push, 'mail' => $mail ? $email : null] + $vars);
    return true;
}

/**
 * Send what notify queued, after the answer: fastcgi_finish_request lets the app go on meanwhile (PHP's test server
 * has no such thing; there the app waits). Every push in the language of its device, every mail in the player's.
 * Subscriptions a push service says are gone are forgotten.
 */
function sendNotices(PDO $db): void
{
    $list = notices();
    if ($list === []) {
        return;
    }
    notices(null, 0);
    if (function_exists('fastcgi_finish_request')) {
        fastcgi_finish_request();
    }
    try {
        $pushes = [];
        $seats = [];
        foreach ($list as $n) {
            $seats[$n['game']] ??= seatRows($db, [$n['game']])[$n['game']] ?? [];
            $player = one($db, 'SELECT p.pid, p.lang, n.name FROM players p LEFT JOIN names n ON n.owner = p.owner WHERE p.owner = ?', [$n['owner']]);
            if ($player === null) {
                continue;
            }
            if ($n['push']) {
                foreach (q($db, 'SELECT * FROM push_subs WHERE owner = ?', [$n['owner']])->fetchAll() as $sub) {
                    [$title, $body] = noticeText($n, (string) $sub['lang'], $seats[$n['game']], (string) ($player['name'] ?? ''), false);
                    $turn = $n['kind'] === 'turn';
                    $pushes[] = [
                        'sub' => $sub, 'pid' => $player['pid'], 'kind' => $n['kind'],
                        'payload' => ['title' => $title, 'body' => $body, 'tag' => 'game-' . $n['game'], 'url' => './?game=' . $n['game']],
                        'ttl' => $turn ? PUSH_TTL_TURN : PUSH_TTL, 'urgency' => $turn || $n['kind'] === 'nudge' ? 'high' : 'normal',
                        'topic' => 'game' . $n['game'],
                    ];
                }
            }
            if ($n['mail'] !== null) {
                [$subject, $body] = noticeText($n, (string) $player['lang'], $seats[$n['game']], (string) ($player['name'] ?? ''), true);
                sendMail($n['mail'], $subject, $body);
            }
        }
        $dead = sendPushes($pushes);
        if ($dead !== []) {
            inWrite($db, function () use ($db, $dead): array {
                q($db, 'DELETE FROM push_subs WHERE endpoint IN (' . marks(count($dead)) . ')', $dead);
                return [];
            });
        }
    } catch (Throwable $e) {
        error_log('liquidate: notifications: ' . $e->getMessage() . ' (' . basename($e->getFile()) . ':' . $e->getLine() . ')');
    }
}

/**
 * [title, body] of notice `$n` (see notify) for its player, named `$name`, in `$lang`: a push, or with `$mail` the
 * subject and text of a mail. `{names}` = the other players of the game, `{link}` opens it.
 */
function noticeText(array $n, string $lang, array $seats, string $name, bool $mail): array
{
    $others = [];
    $winners = [];
    foreach ($seats as $s) {
        if (in_array((int) $s['seat'], $n['winners'] ?? [], true)) {
            $winners[] = seatName($s, $lang);
        }
        if (($s['owner'] === '' || $s['owner'] !== $n['owner']) && (int) $s['joined'] > 0) {
            $others[] = seatName($s, $lang);
        }
    }
    $vars = [
        'names' => joinNames($others, $lang),
        'name' => $name !== '' ? $name : langText($lang, 'player'),
        'from' => ($n['from'] ?? '') !== '' ? $n['from'] : langText($lang, 'player'),
        'winner' => joinNames($winners, $lang),
        'link' => siteUrl() . '?game=' . $n['game'],
        'chain' => isset($n['chain']) ? (string) (LQ_CHAIN_SETS[$n['companies'] ?? 'liquidate'][$n['chain']]['name'] ?? '') : '',
    ];
    $text = fn (string $key): string => langText($lang, $key, $vars);
    if ($mail) {
        return match ($n['kind']) {
            'invite' => [$text('mail.inviteSubject'), $text('mail.inviteBody')],
            'nudge' => [$text('mail.nudgeSubject'), $text('mail.nudgeBody')],
            default => [$text('mail.turnSubject'), $text('mail.turnBody')],
        };
    }
    return match ($n['kind']) {
        'turn' => isset($n['chain']) ? [$text('push.disposeTitle'), $text('push.disposeBody')] : [$text('push.turnTitle'), $text('push.turnBody')],
        'over' => [$text('push.overTitle'), $text(!empty($n['won']) ? 'push.overWon' : 'push.overLost')],
        'invite' => [$text('push.inviteTitle'), $text('push.inviteBody')],
        'join' => [$text('push.joinTitle'), $text('push.joinBody')],
        'start' => [$text('push.startTitle'), $text('push.startBody')],
        'chat' => [$text('push.chatTitle'), (string) ($n['text'] ?? '')],
        'nudge' => [$text('push.nudgeTitle'), $text('push.nudgeBody')],
        default => [$text('push.testTitle'), $text('push.testBody')],
    };
}

/** "Bram", "Bram en Kim", "Bram, Kim en Piet". */
function joinNames(array $names, string $lang): string
{
    if (count($names) < 2) {
        return (string) ($names[0] ?? '');
    }
    $last = array_pop($names);
    return implode(', ', $names) . ' ' . langText($lang, 'and') . ' ' . $last;
}

/** The site's address for links in mails, ending in '/': LIQUIDATE_URL, else this request's host and folder. */
function siteUrl(): string
{
    if (defined('LIQUIDATE_URL') && (string) LIQUIDATE_URL !== '') {
        return rtrim((string) LIQUIDATE_URL, '/') . '/';
    }
    $host = (string) ($_SERVER['HTTP_HOST'] ?? '');
    if (!preg_match('/^[A-Za-z0-9.-]+(:\d+)?$/', $host)) {
        $host = 'liquidate.titho.nl';
    }
    $local = (bool) preg_match('/^(localhost|127\.0\.0\.1)(:\d+)?$/', $host);
    $dir = rtrim(str_replace('\\', '/', dirname((string) ($_SERVER['SCRIPT_NAME'] ?? '/api.php'))), '/');
    return ($local ? 'http://' : 'https://') . $host . $dir . '/';
}

/**
 * How pushes go out: 'webpush' (LIQUIDATE_VAPID_PUBLIC and a readable LIQUIDATE_VAPID_PRIVATE, and curl), 'log' (to
 * a file instead: LIQUIDATE_PUSH_LOG, or PHP's test server without keys), 'no_curl' or 'no_key' (nothing goes out; the
 * health check says why).
 */
function pushMethod(): string
{
    if (defined('LIQUIDATE_PUSH_LOG')) {
        return 'log';
    }
    if (vapidPublic() !== '' && defined('LIQUIDATE_VAPID_PRIVATE') && (string) LIQUIDATE_VAPID_PRIVATE !== '') {
        if (!function_exists('curl_multi_init')) {
            return 'no_curl';
        }
        $pem = vapidPrivatePem();
        return $pem !== '' && openssl_pkey_get_private($pem) !== false ? 'webpush' : 'no_key';
    }
    return PHP_SAPI === 'cli-server' ? 'log' : 'no_key';
}

/** The VAPID public key (base64url of the raw point) the apps subscribe with; '' without one. */
function vapidPublic(): string
{
    return defined('LIQUIDATE_VAPID_PUBLIC') ? trim((string) LIQUIDATE_VAPID_PUBLIC) : '';
}

/** The VAPID private key as PEM: LIQUIDATE_VAPID_PRIVATE is the PEM itself or the path of its file; '' without one. */
function vapidPrivatePem(): string
{
    $key = defined('LIQUIDATE_VAPID_PRIVATE') ? trim((string) LIQUIDATE_VAPID_PRIVATE) : '';
    if ($key === '' || str_starts_with($key, '-----BEGIN')) {
        return $key;
    }
    return is_readable($key) ? (string) @file_get_contents($key) : '';
}

/** The public key (base64url raw point) that belongs to private key `$pem`, '' when it can't be read. */
function vapidPublicOf(string $pem): string
{
    $key = $pem === '' ? false : openssl_pkey_get_private($pem);
    $ec = $key === false ? null : (openssl_pkey_get_details($key)['ec'] ?? null);
    return is_array($ec) ? b64url("\x04" . str_pad($ec['x'], 32, "\0", STR_PAD_LEFT) . str_pad($ec['y'], 32, "\0", STR_PAD_LEFT)) : '';
}

/** Who the push services may contact about our pushes: LIQUIDATE_VAPID_SUBJECT, else mailto: the mail sender. */
function vapidSubject(): string
{
    return defined('LIQUIDATE_VAPID_SUBJECT') && (string) LIQUIDATE_VAPID_SUBJECT !== '' ? (string) LIQUIDATE_VAPID_SUBJECT : 'mailto:' . mailFrom();
}

/**
 * Send web pushes: each [sub (a push_subs row), payload (JSON for the service worker: title, body, tag, url), ttl,
 * urgency, topic, pid, kind], all at once with curl_multi. Returns the endpoints that are gone (404/410: forget them);
 * `$results` gets one line per push (for the push test on admin.html). With pushMethod 'log' they are written to the
 * push log instead, one JSON line each.
 */
function sendPushes(array $pushes, ?array &$results = null): array
{
    $results = [];
    if ($pushes === []) {
        return [];
    }
    $method = pushMethod();
    if ($method === 'log') {
        $file = defined('LIQUIDATE_PUSH_LOG') && (string) LIQUIDATE_PUSH_LOG !== '' ? (string) LIQUIDATE_PUSH_LOG : dataDir() . '/push.log';
        $lines = '';
        foreach ($pushes as $p) {
            $lines .= json_encode(['at' => time(), 'to' => $p['pid'], 'kind' => $p['kind'], 'endpoint' => $p['sub']['endpoint'], 'ttl' => $p['ttl'],
                'urgency' => $p['urgency'], 'topic' => $p['topic'], 'payload' => $p['payload']], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES) . "\n";
            $results[] = 'log ' . $p['sub']['endpoint'];
        }
        @file_put_contents($file, $lines, FILE_APPEND | LOCK_EX);
        return [];
    }
    if ($method !== 'webpush') {
        foreach ($pushes as $p) {
            $results[] = $method . ' ' . $p['sub']['endpoint'];
        }
        return [];
    }
    $multi = curl_multi_init();
    $handles = [];
    foreach ($pushes as $i => $p) {
        $endpoint = (string) $p['sub']['endpoint'];
        try {
            $body = webpushEncrypt(json_encode($p['payload'], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES),
                (string) b64urlDecode((string) $p['sub']['p256dh']), (string) b64urlDecode((string) $p['sub']['auth']));
            $parts = parse_url($endpoint);
            $audience = $parts['scheme'] . '://' . $parts['host'] . (isset($parts['port']) ? ':' . $parts['port'] : '');
            $headers = [
                'Authorization: vapid t=' . vapidJwt($audience) . ', k=' . vapidPublic(),
                'Content-Encoding: aes128gcm', 'Content-Type: application/octet-stream',
                'TTL: ' . (int) $p['ttl'], 'Urgency: ' . $p['urgency'],
            ];
            // Apple's push service (iPhone, Safari) refuses every push with a Topic header (400 BadWebPushTopic), whatever
            // its value; there the tag in the payload alone makes a newer push about a game replace the older one.
            if (!str_ends_with($parts['host'], '.push.apple.com')) {
                $headers[] = 'Topic: ' . $p['topic'];
            }
        } catch (Throwable $e) {
            $results[] = 'error ' . $endpoint . ': ' . $e->getMessage();
            error_log('liquidate: push: ' . $e->getMessage());
            continue;
        }
        $curl = curl_init($endpoint);
        curl_setopt_array($curl, [
            CURLOPT_POST => true,
            CURLOPT_POSTFIELDS => $body,
            CURLOPT_HTTPHEADER => $headers,
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_CONNECTTIMEOUT => 5,
            CURLOPT_TIMEOUT => 10,
        ]);
        curl_multi_add_handle($multi, $curl);
        $handles[$i] = $curl;
    }
    do {
        $status = curl_multi_exec($multi, $running);
        if ($running > 0) {
            curl_multi_select($multi, 1.0);
        }
    } while ($running > 0 && $status === CURLM_OK);
    $dead = [];
    foreach ($handles as $i => $curl) {
        $endpoint = (string) $pushes[$i]['sub']['endpoint'];
        $code = (int) curl_getinfo($curl, CURLINFO_HTTP_CODE);
        $answer = trim(substr((string) curl_multi_getcontent($curl), 0, 300));
        $results[] = $code . ' ' . $endpoint . ($answer !== '' ? ' ' . $answer : ($code === 0 ? ' ' . curl_error($curl) : ''));
        if ($code === 404 || $code === 410) {
            $dead[] = $endpoint;
        } elseif ($code < 200 || $code >= 300) {
            error_log('liquidate: push: ' . $code . ' from ' . (string) parse_url($endpoint, PHP_URL_HOST) . ' ' . ($code === 0 ? curl_error($curl) : $answer));
        }
        curl_multi_remove_handle($multi, $curl);
    }
    curl_multi_close($multi);
    return $dead;
}

/**
 * The body of a web push (RFC 8291, with the aes128gcm content coding of RFC 8188): `$payload` encrypted for the
 * subscriber whose public key is `$uaPublic` (the 65-byte P-256 point) and auth secret `$auth` (16 bytes). One record:
 * salt (16) | record size (4) | key id length (1) | our one-time public key (65) | ciphertext with tag.
 */
function webpushEncrypt(string $payload, string $uaPublic, string $auth): string
{
    $ours = openssl_pkey_new(['private_key_type' => OPENSSL_KEYTYPE_EC, 'curve_name' => 'prime256v1']);
    $theirs = p256Public($uaPublic);
    if ($ours === false || $theirs === null) {
        throw new RuntimeException('Bad key for web push');
    }
    $ec = openssl_pkey_get_details($ours)['ec'];
    $asPublic = "\x04" . str_pad($ec['x'], 32, "\0", STR_PAD_LEFT) . str_pad($ec['y'], 32, "\0", STR_PAD_LEFT);
    $secret = openssl_pkey_derive($theirs, $ours); // 32 bytes: the x coordinate of the shared point
    if ($secret === false || strlen($secret) !== 32) {
        throw new RuntimeException('ECDH failed');
    }
    $ikm = hash_hkdf('sha256', $secret, 32, "WebPush: info\0" . $uaPublic . $asPublic, $auth);
    $salt = random_bytes(16);
    $cek = hash_hkdf('sha256', $ikm, 16, "Content-Encoding: aes128gcm\0", $salt);
    $nonce = hash_hkdf('sha256', $ikm, 12, "Content-Encoding: nonce\0", $salt);
    $tag = '';
    $cipher = openssl_encrypt($payload . "\x02", 'aes-128-gcm', $cek, OPENSSL_RAW_DATA, $nonce, $tag);
    if ($cipher === false) {
        throw new RuntimeException('Encryption failed');
    }
    return $salt . pack('N', 4096) . chr(65) . $asPublic . $cipher . $tag;
}

/** A P-256 public key from its 65-byte uncompressed point, or null when it isn't one. */
function p256Public(string $point): ?OpenSSLAsymmetricKey
{
    if (strlen($point) !== 65 || $point[0] !== "\x04") {
        return null;
    }
    $pem = "-----BEGIN PUBLIC KEY-----\n" . chunk_split(base64_encode(hex2bin(P256_SPKI_PREFIX) . $point), 64, "\n") . "-----END PUBLIC KEY-----\n";
    $key = @openssl_pkey_get_public($pem);
    return $key === false ? null : $key;
}

/**
 * The VAPID token (RFC 8292) for push service `$audience` (scheme://host): kept in the data directory and used again
 * for VAPID_REUSE seconds, so a request with several pushes signs once per service.
 */
function vapidJwt(string $audience): string
{
    $file = dataDir() . '/vapid-jwt.json';
    $now = time();
    $kept = json_decode((string) @file_get_contents($file), true);
    $kept = is_array($kept) ? $kept : [];
    $hit = $kept[$audience] ?? null;
    if (is_array($hit) && ($hit['key'] ?? '') === vapidPublic() && (int) ($hit['at'] ?? 0) > $now - VAPID_REUSE) {
        return (string) $hit['jwt'];
    }
    $jwt = vapidSign($audience, vapidSubject(), vapidPrivatePem(), $now + VAPID_EXPIRES);
    foreach ($kept as $aud => $k) {
        if (!is_array($k) || (int) ($k['at'] ?? 0) <= $now - VAPID_REUSE) {
            unset($kept[$aud]);
        }
    }
    $kept[$audience] = ['key' => vapidPublic(), 'at' => $now, 'jwt' => $jwt];
    @file_put_contents($file, json_encode($kept, JSON_UNESCAPED_SLASHES), LOCK_EX);
    return $jwt;
}

/** A VAPID token: an ES256 JWT { aud, exp, sub } signed with private key `$pem`. */
function vapidSign(string $audience, string $subject, string $pem, int $expires): string
{
    $unsigned = b64url(json_encode(['typ' => 'JWT', 'alg' => 'ES256'])) . '.'
        . b64url(json_encode(['aud' => $audience, 'exp' => $expires, 'sub' => $subject], JSON_UNESCAPED_SLASHES));
    $key = $pem === '' ? false : openssl_pkey_get_private($pem);
    if ($key === false || !openssl_sign($unsigned, $der, $key, OPENSSL_ALGO_SHA256)) {
        throw new RuntimeException('Cannot sign with LIQUIDATE_VAPID_PRIVATE');
    }
    // openssl gives the signature as DER (a sequence of the numbers r and s); a JWT wants r and s as 32 bytes each.
    $raw = '';
    $at = (ord($der[1]) & 0x80) !== 0 ? 2 + (ord($der[1]) & 0x7f) : 2;
    for ($i = 0; $i < 2; $i++) {
        $length = ord($der[$at + 1]);
        $raw .= str_pad(ltrim(substr($der, $at + 2, $length), "\0"), 32, "\0", STR_PAD_LEFT);
        $at += 2 + $length;
    }
    return $unsigned . '.' . b64url($raw);
}

function b64url(string $bytes): string
{
    return rtrim(strtr(base64_encode($bytes), '+/', '-_'), '=');
}

/** Bytes from base64url (or plain base64), null when it isn't that. */
function b64urlDecode(string $text): ?string
{
    if (!preg_match('/^[A-Za-z0-9_\-+\/]*={0,2}$/', $text)) {
        return null;
    }
    $bytes = base64_decode(strtr(rtrim($text, '='), '-_', '+/'), true);
    return $bytes === false ? null : $bytes;
}

// ─── Mail ──────────────────────────────────────────────────────────────────

/**
 * A text from the game's language files (lang/<lang>.json next to this file, as the build puts it, or ../lang in the
 * repository): a list is lines, {placeholders} are filled in from `$vars`. Missing keys fall back to LANG_FALLBACK.
 */
function langText(string $lang, string $key, array $vars = []): string
{
    static $tables = [];
    $lang = in_array($lang, ['nl', 'en'], true) ? $lang : 'en';
    if (!isset($tables[$lang])) {
        $tables[$lang] = [];
        foreach ([__DIR__ . '/lang/', __DIR__ . '/../lang/'] as $dir) {
            if (is_file($dir . $lang . '.json')) {
                $tables[$lang] = json_decode((string) file_get_contents($dir . $lang . '.json'), true) ?: [];
                break;
            }
        }
    }
    $text = $tables[$lang][$key] ?? LANG_FALLBACK[$key] ?? $key;
    $text = is_array($text) ? implode("\n", $text) : (string) $text;
    return (string) preg_replace_callback('/\{(\w+)\}/', fn (array $m): string => isset($vars[$m[1]]) ? (string) $vars[$m[1]] : $m[0], $text);
}

/** The address mails come from (see sendMail). */
function mailFrom(): string
{
    foreach (['LIQUIDATE_MAIL_FROM', 'LIQUIDATE_SMTP_USER'] as $option) {
        if (defined($option) && filter_var(constant($option), FILTER_VALIDATE_EMAIL)) {
            return (string) constant($option);
        }
    }
    return MAIL_FROM;
}

/** How mails go out (see sendMail): 'smtp', 'log' or 'mail'. */
function mailMethod(): string
{
    if (defined('LIQUIDATE_SMTP_HOST') && (string) LIQUIDATE_SMTP_HOST !== '') {
        return 'smtp';
    }
    // PHP's own test server (npm run dev) never mails for real without a mail server set.
    return defined('LIQUIDATE_MAIL_LOG') || PHP_SAPI === 'cli-server' ? 'log' : 'mail';
}

/**
 * Send a plain-text mail and say whether it went out. config.php picks how: LIQUIDATE_SMTP_HOST through that mail
 * server (LIQUIDATE_SMTP_PORT: 465 for TLS straight away, the default, or 587 with STARTTLS; LIQUIDATE_SMTP_USER and
 * LIQUIDATE_SMTP_PASS; LIQUIDATE_SMTP_CAFILE when the host's certificate list is too old); LIQUIDATE_MAIL_LOG (a file)
 * only writes the mails there, for testing, as does PHP's test server (to mail.log in the data directory); otherwise
 * PHP's mail(), which needs a working sendmail on the host. The sender is mailFrom().
 */
function sendMail(string $to, string $subject, string $body, ?array &$log = null): bool
{
    $log = [];
    $from = mailFrom();
    $method = mailMethod();
    if ($method === 'log') {
        $file = defined('LIQUIDATE_MAIL_LOG') && (string) LIQUIDATE_MAIL_LOG !== '' ? (string) LIQUIDATE_MAIL_LOG : dataDir() . '/mail.log';
        $log[] = 'Niet verstuurd, alleen geschreven naar ' . $file;
        return @file_put_contents($file, "To: $to\nSubject: $subject\n\n$body\n\n", FILE_APPEND | LOCK_EX) !== false;
    }
    $subject = '=?UTF-8?B?' . base64_encode($subject) . '?=';
    $headers = 'From: Liquidate <' . $from . ">\r\n"
        . 'Date: ' . date('r') . "\r\n"
        . 'Message-ID: <' . bin2hex(random_bytes(12)) . strstr($from, '@') . ">\r\n"
        . "MIME-Version: 1.0\r\nContent-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n"
        . 'Auto-Submitted: auto-generated';
    $body = base64_encode(str_replace("\n", "\r\n", $body));
    if ($method === 'smtp') {
        return smtpSend($from, $to, "To: <$to>\r\nSubject: $subject\r\n$headers\r\n\r\n" . chunk_split($body, 76, "\r\n"), $log);
    }
    // -f sets the envelope sender, which is what SPF checks.
    $sent = @mail($to, $subject, chunk_split($body, 76, "\n"), $headers, '-f' . $from);
    $log[] = $sent ? 'mail() heeft de mail aan sendmail gegeven.' : 'mail() lukte niet: heeft deze server sendmail? Zet anders LIQUIDATE_SMTP_HOST in config.php.';
    return $sent;
}

/**
 * sendMail through LIQUIDATE_SMTP_HOST: a small SMTP client (STARTTLS, AUTH LOGIN). `$log` gets the conversation with
 * the mail server, the user name and password left out (for the test mail on admin.html, see adminRequest's mailtest).
 */
function smtpSend(string $from, string $to, string $message, ?array &$log = null): bool
{
    $log = [];
    $host = (string) LIQUIDATE_SMTP_HOST;
    $port = defined('LIQUIDATE_SMTP_PORT') ? (int) LIQUIDATE_SMTP_PORT : 465;
    $user = defined('LIQUIDATE_SMTP_USER') ? (string) LIQUIDATE_SMTP_USER : '';
    $url = ($port === 465 ? 'ssl://' : 'tcp://') . $host . ':' . $port;
    if ($port === 465 && !extension_loaded('openssl')) {
        $log[] = 'PHP heeft de extensie openssl niet: zonder kan er geen versleutelde verbinding gemaakt worden.';
    }
    // LIQUIDATE_SMTP_CAFILE: an up-to-date list of certificate authorities (e.g. cacert.pem from curl.se), for hosts whose
    // own list is too old to check the mail server's certificate.
    $tls = ['peer_name' => $host];
    if (defined('LIQUIDATE_SMTP_CAFILE')) {
        $tls['cafile'] = (string) LIQUIDATE_SMTP_CAFILE;
    }
    $socket = @stream_socket_client($url, $errno, $error, 10, STREAM_CLIENT_CONNECT, stream_context_create(['ssl' => $tls]));
    if ($socket === false) {
        $php = error_get_last();
        $log[] = 'Verbinden met ' . $url . ' mislukt: ' . trim($errno . ' ' . $error) . ($php !== null ? ' (' . $php['message'] . ')' : '');
        $log = array_merge($log, smtpHints($log, $port));
        error_log('liquidate: mail server: ' . implode(' | ', $log));
        return false;
    }
    $log[] = 'Verbonden met ' . $url;
    stream_set_timeout($socket, 10);
    // One reply, which can take several lines ("250-..." up to "250 ...").
    $read = function () use ($socket, &$log): string {
        $text = '';
        while (($line = fgets($socket, 1024)) !== false) {
            $text .= $line;
            if (strlen($line) < 4 || $line[3] !== '-') {
                break;
            }
        }
        $log[] = '← ' . ($text === '' ? '(geen antwoord)' : trim(str_replace("\r\n", "\n", $text)));
        return $text;
    };
    // `$shown`: how the line appears in the log (the user name and password don't).
    $say = function (string $line, string $shown = '') use ($socket, $read, &$log): string {
        $log[] = '→ ' . ($shown !== '' ? $shown : $line);
        fwrite($socket, $line . "\r\n");
        return $read();
    };
    $is = fn (string $reply, int $code): bool => (int) substr($reply, 0, 3) === $code;
    $hello = 'EHLO ' . (gethostname() ?: 'localhost');
    $sent = false;
    if ($is($read(), 220)) {
        $reply = $say($hello);
        $secure = $port === 465;
        if (!$secure && stripos($reply, 'STARTTLS') !== false && $is($say('STARTTLS'), 220)) {
            $secure = @stream_socket_enable_crypto($socket, true, STREAM_CRYPTO_METHOD_TLS_CLIENT | STREAM_CRYPTO_METHOD_TLSv1_2_CLIENT) === true;
            if (!$secure) {
                $php = error_get_last();
                $log[] = 'TLS mislukt' . ($php !== null ? ': ' . $php['message'] : '');
            } else {
                $reply = $say($hello);
            }
        }
        // The password never goes over the network unencrypted.
        $local = in_array($host, ['localhost', '127.0.0.1', '::1'], true);
        if ($user !== '' && !$secure && !$local) {
            $log[] = 'Geen versleutelde verbinding, dus het wachtwoord wordt niet verstuurd.';
        }
        $ready = $is($reply, 250) && ($user === '' || (($secure || $local) && $is($say('AUTH LOGIN'), 334)
            && $is($say(base64_encode($user), '(gebruikersnaam ' . $user . ')'), 334)
            && $is($say(base64_encode(defined('LIQUIDATE_SMTP_PASS') ? (string) LIQUIDATE_SMTP_PASS : ''), '(wachtwoord)'), 235)));
        if ($ready && $is($say('MAIL FROM:<' . $from . '>'), 250) && in_array((int) substr($say('RCPT TO:<' . $to . '>'), 0, 3), [250, 251], true)
            && $is($say('DATA'), 354)) {
            // A line with only a dot ends the mail, so lines starting with a dot get a second one.
            $sent = $is($say(preg_replace('/^\./m', '..', rtrim($message, "\r\n")) . "\r\n.", '(de mail zelf)'), 250);
        }
        $say('QUIT');
    }
    fclose($socket);
    if (!$sent) {
        $log = array_merge($log, smtpHints($log, $port));
        error_log('liquidate: mail server: ' . implode(' | ', array_slice($log, -4)));
    }
    return $sent;
}

/** What a failed conversation with the mail server (see smtpSend) probably means, for the test on admin.html. */
function smtpHints(array $log, int $port): array
{
    $text = implode("\n", $log);
    $hints = [];
    if (stripos($text, 'certificate verify failed') !== false || stripos($text, 'SSL operation failed') !== false) {
        $hints[] = 'Tip: het certificaat van de mailserver kon niet worden gecontroleerd. De lijst met certificaten op deze '
            . 'server is waarschijnlijk te oud. Zet een nieuwe lijst (cacert.pem van https://curl.se/docs/caextract.html) '
            . 'op de server en in config.php: define(\'LIQUIDATE_SMTP_CAFILE\', \'/pad/naar/cacert.pem\');';
    }
    if (preg_match('/timed out|Connection refused|Network is unreachable|Operation not permitted/i', $text)) {
        $hints[] = 'Tip: de server komt niet bij de mailserver op poort ' . $port . '. Veel hostingpartijen blokkeren uitgaande '
            . 'mailpoorten; probeer poort ' . ($port === 465 ? 587 : 465) . ' (LIQUIDATE_SMTP_PORT) of vraag de hostingpartij de poort open te zetten.';
    }
    if (stripos($text, 'getaddrinfo') !== false) {
        $hints[] = 'Tip: de naam van de mailserver (LIQUIDATE_SMTP_HOST) is niet te vinden. Staat hij goed gespeld?';
    }
    if (preg_match('/^← 535/m', $text)) {
        $hints[] = 'Tip: de mailserver weigert de gebruikersnaam of het wachtwoord (LIQUIDATE_SMTP_USER, LIQUIDATE_SMTP_PASS).';
    } elseif (preg_match('/^← 530/m', $text)) {
        $hints[] = 'Tip: de mailserver wil dat je inlogt: zet LIQUIDATE_SMTP_USER en LIQUIDATE_SMTP_PASS in config.php.';
    } elseif (preg_match('/^← 5\d\d/m', $text) && stripos($text, 'MAIL FROM') !== false) {
        $hints[] = 'Tip: de mailserver weigert de afzender of ontvanger; de afzender moet de mailbox zijn waarmee je inlogt.';
    }
    return $hints;
}

// ─── Usage counts ──────────────────────────────────────────────────────────

/*
 * Usage counts for admin.html. A "user" is a device (a browser): the server knows it by a hash of its secret token. A
 * device is active on a day when it opens the game (`visit`) or asks for its games. Which device was active on which day
 * is kept for STATS_KEEP_DAYS (enough for "active in the last 30 days"), after which only the counts per day remain.
 */

/** The day of unix time `$now` in STATS_TIMEZONE, as 'Y-m-d'. */
function statDay(int $now): string
{
    $day = new DateTime('@' . $now);
    $day->setTimezone(new DateTimeZone(STATS_TIMEZONE));
    return $day->format('Y-m-d');
}

/** `$day` ('Y-m-d') moved `$n` days. */
function dayAdd(string $day, int $n): string
{
    $d = new DateTime($day, new DateTimeZone('UTC'));
    $d->modify(($n < 0 ? '' : '+') . $n . ' days');
    return $d->format('Y-m-d');
}

/** The kind of device, from its browser's User-Agent: 'ios', 'android' or 'web' (anything else). */
function statPlatform(): string
{
    $agent = (string) ($_SERVER['HTTP_USER_AGENT'] ?? '');
    if (preg_match('/iPhone|iPad|iPod/', $agent)) {
        return 'ios';
    }
    return str_contains($agent, 'Android') ? 'android' : 'web';
}

/** The device behind `$token` in the usage counts: a hash salted differently from the name claims. */
function statId(mixed $token): ?string
{
    return is_string($token) && preg_match('/^[A-Za-z0-9-]{16,64}$/', $token) ? substr(hash('sha256', $token . '|liquidate-stats'), 0, 32) : null;
}

/**
 * Count the device behind `$token` as active today (and as a new user the first time), noting whose it is. Returns its
 * id, or null without a valid token. Call inside a write.
 */
function statSeen(PDO $db, mixed $token, int $now): ?string
{
    $id = statId($token);
    if ($id === null) {
        return null;
    }
    $day = statDay($now);
    q($db, 'INSERT OR IGNORE INTO stat_devices (id, first, platform) VALUES (?, ?, ?)', [$id, $day, statPlatform()]);
    q($db, 'INSERT OR IGNORE INTO stat_active (day, id) VALUES (?, ?)', [$day, $id]);
    // SQLite reads `last` in SET as it was, so `days` goes up once per day.
    q($db, 'UPDATE stat_devices SET owner = ?, days = days + (last <> ?), last = ? WHERE id = ?', [(string) tokenOwner($db, $token), $day, $day, $id]);
    return $id;
}

/** One more game of `$kind` ('online', 'local', 'finished') with `$players` players today. Call inside a write. */
function statCount(PDO $db, int $now, string $kind, int $players): void
{
    $key = [statDay($now), $kind, $players];
    q($db, 'INSERT OR IGNORE INTO stat_games (day, kind, players, n) VALUES (?, ?, ?, 0)', $key);
    q($db, 'UPDATE stat_games SET n = n + 1 WHERE day = ? AND kind = ? AND players = ?', $key);
}

/** How many devices were active in each of STATS_WINDOWS up to and including `$day`: [dau, wau, mau]. */
function statActiveCounts(PDO $db, string $day): array
{
    $counts = [];
    foreach (STATS_WINDOWS as $days) {
        $counts[] = (int) value($db, 'SELECT COUNT(DISTINCT id) FROM stat_active WHERE day > ? AND day <= ?', [dayAdd($day, -$days), $day]);
    }
    return $counts;
}

/**
 * Store the active counts of every finished day that has none yet, then forget per-device activity older than
 * STATS_KEEP_DAYS (no count needs it any more) and rate limits of yesterday. Call inside a write.
 */
function statRollup(PDO $db, int $now): void
{
    $today = statDay($now);
    $last = value($db, 'SELECT MAX(day) FROM stat_days');
    $day = $last !== null ? dayAdd((string) $last, 1) : value($db, 'SELECT MIN(day) FROM stat_active');
    for (; $day !== null && $day < $today; $day = dayAdd($day, 1)) {
        [$dau, $wau, $mau] = statActiveCounts($db, $day);
        q($db, 'INSERT OR REPLACE INTO stat_days (day, dau, wau, mau) VALUES (?, ?, ?, ?)', [$day, $dau, $wau, $mau]);
    }
    q($db, 'DELETE FROM stat_active WHERE day <= ?', [dayAdd($today, -STATS_KEEP_DAYS)]);
    q($db, 'DELETE FROM limits WHERE since < ?', [$now - 86400]);
}

/** { t: 'visit', token } → { ok: true }: the game was opened (or came back after a while). */
function statVisit(PDO $db, array $req, int $now): array
{
    return inWrite($db, function () use ($db, $req, $now): array {
        statSeen($db, $req['token'] ?? null, $now);
        statRollup($db, $now);
        return ['ok' => true];
    });
}

/**
 * { t: 'local', token, players } → { ok: true }: a game against the computer started, with `players` players (2–6).
 * At most STATS_MAX_LOCAL per device per day count.
 */
function statLocal(PDO $db, array $req, int $now): array
{
    $players = $req['players'] ?? null;
    if (!is_int($players) || $players < MIN_PLAYERS || $players > MAX_PLAYERS) {
        fail(400, 'Bad players');
    }
    return inWrite($db, function () use ($db, $req, $players, $now): array {
        $id = statSeen($db, $req['token'] ?? null, $now);
        if ($id !== null) {
            $st = q($db, 'UPDATE stat_active SET local = local + 1 WHERE day = ? AND id = ? AND local < ' . STATS_MAX_LOCAL, [statDay($now), $id]);
            if ($st->rowCount() === 1) {
                statCount($db, $now, 'local', $players);
                q($db, 'UPDATE stat_devices SET local = local + 1 WHERE id = ?', [$id]);
            }
        }
        return ['ok' => true];
    });
}

// ─── admin.html ────────────────────────────────────────────────────────────

/**
 * Stops unless the request carries the admin password, LIQUIDATE_ADMIN_PASSWORD in config.php. Without one the admin
 * page stays locked.
 */
function adminCheck(array $req): void
{
    if (!defined('LIQUIDATE_ADMIN_PASSWORD') || (string) LIQUIDATE_ADMIN_PASSWORD === '') {
        fail(403, 'No password set');
    }
    if (!is_string($req['password'] ?? null) || !hash_equals((string) LIQUIDATE_ADMIN_PASSWORD, $req['password'])) {
        sleep(1); // makes guessing slow
        fail(403, 'Wrong password');
    }
}

/**
 * The admin page: { t: 'admin', password, action, … }:
 * - overview { days?: 30|90|365|0 (all) } → { today, totals: { devices, players, emails, push, games: { lobby, active,
 *   over } }, active: [{ day, dau, wau, mau }] (oldest first, today still running), newDevices: [{ day, n }],
 *   games: [{ day, online, local, finished }] } (the series have every day from the first with data);
 * - games { status?: ''|'lobby'|'active'|'over', q?, page? } → { games: [item], total, page, pages }: ADMIN_GAMES_PAGE per
 *   page (page 1 first), the most recently changed first; `q` matches the code or a player's name. An item:
 *   { id, code, status, seats: [{ seat, name, pid, joined, online }], actor (seat, -1), moves, turns, created, updated,
 *   started, ended, winners, chat (number of lines) };
 * - game { id } → { game: item + { options, max, host (seat) }, state (the full engine state: hands, pile, seed),
 *   moves: [{ n, seat, action, at }], chat: [{ id, seat, text, at }] };
 * - delete_game { id } → { ok: true };
 * - players { q? } → { players: [{ pid, name, email, created, seen, devices, games: { active, over }, push (number of
 *   subscriptions), mail, blocked }], total }: at most ADMIN_PLAYERS, the most recently seen first; `q` matches name,
 *   e-mail address or pid; `total` counts all that match;
 * - rename { pid, name } → { ok: true } or { ok: false, reason: 'taken' | 'refused' };
 * - email { pid, email } → { ok: true } or { ok: false, reason: 'invalid' | 'taken' }; '' takes their address away;
 * - block { pid, on } → { ok: true }: a blocked player can't create or join games or chat ('blocked');
 * - unplayer { pid } → { ok: true }: delete the player as if they did it themselves (see deletePlayer);
 * - mailtest { to } → { ok, method, log }: a test mail with the whole conversation with the mail server;
 * - pushtest { pid } → { ok, sent (pushes the services accepted), results: [one line per device] };
 * - server → { php, sqlite, schema, database: { bytes, wal }, mail, push, vapid, url, now }.
 * Unknown players or games: 400 Unknown player / Unknown game.
 */
function adminRequest(PDO $db, array $req, int $now): array
{
    adminCheck($req);
    $action = $req['action'] ?? '';
    switch ($action) {
        case 'overview':
            return adminOverview($db, $req, $now);
        case 'games':
            return adminGames($db, $req, $now);
        case 'game':
            $g = gameRow($db, reqId($req)) ?? fail(400, 'Unknown game');
            $item = adminGameItems($db, [$g], $now)[0];
            $moves = [];
            foreach (q($db, 'SELECT n, seat, action, at FROM moves WHERE game = ? ORDER BY n', [(int) $g['id']])->fetchAll() as $m) {
                $moves[] = ['n' => (int) $m['n'], 'seat' => (int) $m['seat'], 'action' => json_decode((string) $m['action'], true), 'at' => (int) $m['at']];
            }
            $host = -1;
            foreach (seatOwners($db, (int) $g['id']) as $seat => $owner) {
                if ($owner !== '' && $owner === $g['host']) {
                    $host = $seat;
                }
            }
            return [
                'game' => $item + ['options' => gameOptions($g), 'max' => (int) $g['max'], 'host' => $host],
                'state' => $g['state'] === null ? null : json_decode((string) $g['state'], true),
                'moves' => $moves,
                'chat' => chatLines($db, (int) $g['id'], 0),
            ];
        case 'delete_game':
            $id = reqId($req);
            return inWrite($db, function () use ($db, $id): array {
                deleteGame($db, $id);
                return ['ok' => true];
            });
        case 'players':
            return adminPlayers($db, $req);
        case 'rename':
            $owner = pidOwner($db, $req['pid'] ?? null) ?? fail(400, 'Unknown player');
            $name = cleanName($req['name'] ?? '');
            if ($name === PLACEHOLDER_NAME) {
                return ['ok' => false, 'reason' => 'refused'];
            }
            return inWrite($db, function () use ($db, $owner, $name, $now): array {
                $current = nameOwner($db, $name);
                if ($current !== null && $current !== $owner) {
                    return ['ok' => false, 'reason' => 'taken'];
                }
                setName($db, $owner, $name, $now);
                q($db, 'UPDATE seats SET name = ? WHERE owner = ?', [$name, $owner]);
                return ['ok' => true];
            });
        case 'email':
            $owner = pidOwner($db, $req['pid'] ?? null) ?? fail(400, 'Unknown player');
            $email = cleanEmail($req['email'] ?? null);
            if ($email === null && ($req['email'] ?? '') !== '') {
                return ['ok' => false, 'reason' => 'invalid'];
            }
            return inWrite($db, function () use ($db, $owner, $email, $now): array {
                $other = $email === null ? null : value($db, 'SELECT owner FROM emails WHERE email = ?', [$email]);
                if ($other !== null && $other !== $owner) {
                    return ['ok' => false, 'reason' => 'taken'];
                }
                q($db, 'DELETE FROM emails WHERE owner = ?', [$owner]);
                if ($email !== null) {
                    q($db, 'INSERT INTO emails (owner, email, since) VALUES (?, ?, ?)', [$owner, $email, $now]);
                }
                return ['ok' => true];
            });
        case 'block':
            $owner = pidOwner($db, $req['pid'] ?? null) ?? fail(400, 'Unknown player');
            return inWrite($db, function () use ($db, $owner, $req): array {
                q($db, 'UPDATE players SET blocked = ? WHERE owner = ?', [!empty($req['on']) ? 1 : 0, $owner]);
                return ['ok' => true];
            });
        case 'unplayer':
            $owner = pidOwner($db, $req['pid'] ?? null) ?? fail(400, 'Unknown player');
            return inWrite($db, function () use ($db, $owner, $now): array {
                deletePlayer($db, $owner, $now);
                return ['ok' => true];
            });
        case 'mailtest':
            $to = cleanEmail($req['to'] ?? null) ?? fail(400, 'Bad email');
            $log = [];
            $ok = sendMail($to, 'Liquidate: testmail', "Dit is een testmail van Liquidate (admin.html).\nThis is a test e-mail from Liquidate.", $log);
            return ['ok' => $ok, 'method' => mailMethod(), 'log' => $log];
        case 'pushtest':
            $player = one($db, 'SELECT p.owner, p.pid, n.name FROM players p LEFT JOIN names n ON n.owner = p.owner WHERE p.pid = ?',
                [is_string($req['pid'] ?? null) ? $req['pid'] : '']) ?? fail(400, 'Unknown player');
            $pushes = [];
            foreach (q($db, 'SELECT * FROM push_subs WHERE owner = ?', [$player['owner']])->fetchAll() as $sub) {
                $lang = (string) $sub['lang'];
                $pushes[] = ['sub' => $sub, 'pid' => $player['pid'], 'kind' => 'test', 'ttl' => PUSH_TTL, 'urgency' => 'normal', 'topic' => 'test',
                    'payload' => ['title' => langText($lang, 'push.testTitle'), 'body' => langText($lang, 'push.testBody'), 'tag' => 'test', 'url' => './']];
            }
            $results = [];
            $dead = sendPushes($pushes, $results);
            if ($dead !== []) {
                inWrite($db, function () use ($db, $dead): array {
                    q($db, 'DELETE FROM push_subs WHERE endpoint IN (' . marks(count($dead)) . ')', $dead);
                    return [];
                });
            }
            $sent = count(array_filter($results, fn (string $line): bool => (bool) preg_match('/^(2\d\d|log) /', $line)));
            return ['ok' => $sent > 0, 'sent' => $sent, 'results' => $results];
        case 'server':
            $file = dataDir() . '/liquidate.sqlite';
            return [
                'php' => PHP_VERSION,
                'sqlite' => (string) $db->query('SELECT sqlite_version()')->fetchColumn(),
                'schema' => (int) $db->query('PRAGMA user_version')->fetchColumn(),
                'database' => ['bytes' => (int) @filesize($file), 'wal' => is_file($file . '-wal') ? (int) @filesize($file . '-wal') : 0],
                'mail' => mailMethod(),
                'push' => pushMethod(),
                'vapid' => vapidPublic() !== '',
                'url' => siteUrl(),
                'now' => $now,
            ];
    }
    fail(400, 'Unknown action');
}

/** adminRequest's overview. */
function adminOverview(PDO $db, array $req, int $now): array
{
    $days = in_array($req['days'] ?? 30, [30, 90, 365, 0], true) ? (int) ($req['days'] ?? 30) : 30;
    inWrite($db, function () use ($db, $now): array {
        statRollup($db, $now);
        return [];
    });
    $today = statDay($now);
    $since = $days > 0 ? dayAdd($today, 1 - $days) : '';
    $status = ['lobby' => 0, 'active' => 0, 'over' => 0];
    foreach (q($db, 'SELECT status, COUNT(*) AS n FROM games GROUP BY status')->fetchAll() as $r) {
        $status[$r['status']] = (int) $r['n'];
    }
    $active = [];
    foreach (q($db, 'SELECT day, dau, wau, mau FROM stat_days WHERE day >= ? ORDER BY day', [$since])->fetchAll() as $r) {
        $active[] = ['day' => $r['day'], 'dau' => (int) $r['dau'], 'wau' => (int) $r['wau'], 'mau' => (int) $r['mau']];
    }
    [$dau, $wau, $mau] = statActiveCounts($db, $today);
    $active[] = ['day' => $today, 'dau' => $dau, 'wau' => $wau, 'mau' => $mau];
    $devices = [];
    foreach (q($db, 'SELECT first, COUNT(*) AS n FROM stat_devices WHERE first >= ? GROUP BY first', [$since])->fetchAll() as $r) {
        $devices[$r['first']] = (int) $r['n'];
    }
    $games = [];
    foreach (q($db, 'SELECT day, kind, SUM(n) AS n FROM stat_games WHERE day >= ? GROUP BY day, kind', [$since])->fetchAll() as $r) {
        $games[$r['day']][$r['kind']] = (int) $r['n'];
    }
    // Every day from the first one with anything to show (within the period) up to today.
    $first = min(array_merge([$today, $active[0]['day']], array_keys($devices), array_keys($games)));
    $newDevices = [];
    $perDay = [];
    for ($day = $first; $day <= $today; $day = dayAdd($day, 1)) {
        $newDevices[] = ['day' => $day, 'n' => $devices[$day] ?? 0];
        $perDay[] = ['day' => $day, 'online' => $games[$day]['online'] ?? 0, 'local' => $games[$day]['local'] ?? 0, 'finished' => $games[$day]['finished'] ?? 0];
    }
    return [
        'today' => $today,
        'totals' => [
            'devices' => (int) value($db, 'SELECT COUNT(*) FROM stat_devices'),
            'players' => (int) value($db, 'SELECT COUNT(*) FROM players'),
            'emails' => (int) value($db, 'SELECT COUNT(*) FROM emails'),
            'push' => (int) value($db, 'SELECT COUNT(*) FROM push_subs'),
            'games' => $status,
        ],
        'active' => $active,
        'newDevices' => $newDevices,
        'games' => $perDay,
    ];
}

/** adminRequest's games: a page of the list. */
function adminGames(PDO $db, array $req, int $now): array
{
    $where = [];
    $args = [];
    $status = $req['status'] ?? '';
    if (in_array($status, ['lobby', 'active', 'over'], true)) {
        $where[] = 'g.status = ?';
        $args[] = $status;
    }
    $q = is_string($req['q'] ?? null) ? trim($req['q']) : '';
    if ($q !== '') {
        $like = '%' . str_replace(['\\', '%', '_'], ['\\\\', '\\%', '\\_'], $q) . '%';
        $where[] = '(g.code LIKE ? ESCAPE \'\\\' OR EXISTS (SELECT 1 FROM seats s LEFT JOIN names n ON n.owner = s.owner AND s.owner <> \'\'
            WHERE s.game = g.id AND (n.name LIKE ? ESCAPE \'\\\' OR s.name LIKE ? ESCAPE \'\\\')))';
        array_push($args, $like, $like, $like);
    }
    $sql = $where === [] ? '' : ' WHERE ' . implode(' AND ', $where);
    $total = (int) value($db, 'SELECT COUNT(*) FROM games g' . $sql, $args);
    $pages = max(1, (int) ceil($total / ADMIN_GAMES_PAGE));
    $page = is_int($req['page'] ?? null) ? max(1, min($pages, $req['page'])) : 1;
    $rows = q($db, 'SELECT ' . GAME_COLUMNS . ' FROM games g' . $sql . ' ORDER BY g.updated DESC, g.id DESC LIMIT ' . ADMIN_GAMES_PAGE
        . ' OFFSET ' . (($page - 1) * ADMIN_GAMES_PAGE), $args)->fetchAll();
    return ['games' => adminGameItems($db, $rows, $now), 'total' => $total, 'page' => $page, 'pages' => $pages];
}

/** The admin page's list items of game rows. */
function adminGameItems(PDO $db, array $rows, int $now): array
{
    $ids = array_map(fn (array $g): int => (int) $g['id'], $rows);
    $seats = seatRows($db, $ids);
    $chat = [];
    if ($ids !== []) {
        foreach (q($db, 'SELECT game, COUNT(*) AS n FROM chat WHERE game IN (' . marks(count($ids)) . ') GROUP BY game', $ids)->fetchAll() as $r) {
            $chat[(int) $r['game']] = (int) $r['n'];
        }
    }
    $items = [];
    foreach ($rows as $g) {
        $id = (int) $g['id'];
        $items[] = [
            'id' => $id,
            'code' => $g['code'],
            'status' => $g['status'],
            'seats' => seatList($seats[$id] ?? [], 'nl', $now),
            'actor' => actorSeat($g, $seats[$id] ?? []),
            'moves' => (int) $g['moves'],
            'turns' => (int) $g['turns'],
            'created' => (int) $g['created'],
            'updated' => (int) $g['updated'],
            'started' => (int) $g['started'],
            'ended' => (int) $g['ended'],
            'winners' => array_map('intval', json_decode((string) $g['winners'], true) ?: []),
            'chat' => $chat[$id] ?? 0,
        ];
    }
    return $items;
}

/** adminRequest's players. */
function adminPlayers(PDO $db, array $req): array
{
    $q = is_string($req['q'] ?? null) ? trim($req['q']) : '';
    $like = '%' . str_replace(['\\', '%', '_'], ['\\\\', '\\%', '\\_'], $q) . '%';
    $where = ' WHERE ? = \'\' OR n.name LIKE ? ESCAPE \'\\\' OR e.email LIKE ? ESCAPE \'\\\' OR p.pid LIKE ? ESCAPE \'\\\'';
    $args = [$q, $like, $like, $like];
    $from = ' FROM players p LEFT JOIN names n ON n.owner = p.owner LEFT JOIN emails e ON e.owner = p.owner';
    $st = q($db, 'SELECT p.pid, p.created, p.seen, p.mail, p.blocked, n.name, e.email,
        (SELECT COUNT(*) FROM logins l WHERE l.owner = p.owner)
            + (CASE WHEN EXISTS (SELECT 1 FROM logins l WHERE l.device = p.owner) THEN 0 ELSE 1 END) AS devices,
        (SELECT COUNT(*) FROM push_subs s WHERE s.owner = p.owner) AS push,
        (SELECT COUNT(*) FROM seats s JOIN games g ON g.id = s.game WHERE s.owner = p.owner AND g.status = \'active\') AS active,
        (SELECT COUNT(*) FROM seats s JOIN games g ON g.id = s.game WHERE s.owner = p.owner AND g.status = \'over\') AS over'
        . $from . $where . ' ORDER BY p.seen DESC, p.created DESC LIMIT ' . ADMIN_PLAYERS, $args);
    $players = [];
    foreach ($st->fetchAll() as $r) {
        $players[] = [
            'pid' => $r['pid'], 'name' => $r['name'], 'email' => $r['email'], 'created' => (int) $r['created'], 'seen' => (int) $r['seen'],
            'devices' => (int) $r['devices'], 'games' => ['active' => (int) $r['active'], 'over' => (int) $r['over']],
            'push' => (int) $r['push'], 'mail' => (int) $r['mail'] === 1, 'blocked' => (int) $r['blocked'] === 1,
        ];
    }
    return ['players' => $players, 'total' => (int) value($db, 'SELECT COUNT(*)' . $from . $where, $args)];
}

// The router runs for every web request; on the command line only without LIQUIDATE_NO_ROUTER (so the functions above
// can be loaded and tested, see scripts/webpush-check.ts).
if (PHP_SAPI !== 'cli' || !defined('LIQUIDATE_NO_ROUTER')) {
    route();
}
