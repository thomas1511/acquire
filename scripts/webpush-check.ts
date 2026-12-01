/**
 * Checks api.php's web push against the standards, with Node's own crypto as the other side:
 * - RFC 8291/8188: a subscriber key pair and auth secret made here; PHP (webpushEncrypt) encrypts payloads for it, and
 *   they are decrypted here and compared (also the header: record size, key id, padding delimiter);
 * - RFC 8292: VAPID tokens signed by PHP (vapidSign) are verified here with the public key (200 of them, so r and s
 *   with leading zero bytes come by too), and vapidPublicOf must give the same public key as Node;
 * - sendPushes for real: PHP posts to a small HTTP server here, which checks the headers (Authorization: vapid, TTL,
 *   Urgency, Topic, Content-Encoding) and decrypts the body; a 410 answer must come back as a subscription to forget.
 * api.php is copied to a temporary folder, so a php/config.php of your own doesn't get in the way.
 *
 *   npm run push:check
 */
import { execFile } from 'node:child_process';
import { createDecipheriv, createECDH, createPublicKey, generateKeyPairSync, hkdfSync, randomBytes, verify } from 'node:crypto';
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function fail(message: string): never {
  console.error(`push:check FAILED: ${message}`);
  process.exit(1);
}

function check(ok: boolean, message: string): void {
  if (!ok) fail(message);
}

/** Run `code` with php -r (api.php's functions loaded, constants from `defines`), `input` on stdin; its stdout as JSON. */
function php(dir: string, defines: Record<string, string>, code: string, input: unknown): Promise<any> {
  const prelude = Object.entries(defines)
    .map(([k, v]) => `define(${JSON.stringify(k)}, ${JSON.stringify(v)});`)
    .join('');
  const script = `define('LIQUIDATE_NO_ROUTER', true); ${prelude} require ${JSON.stringify(join(dir, 'api.php'))};
    $in = json_decode(stream_get_contents(STDIN), true); ${code}`;
  return new Promise((done, reject) => {
    const child = execFile('php', ['-d', 'display_errors=stderr', '-d', 'error_reporting=-1', '-r', script], (error, stdout, stderr) => {
      if (stderr.trim()) return reject(new Error(`PHP said: ${stderr.trim()}`));
      if (error) return reject(error);
      try {
        done(JSON.parse(stdout));
      } catch {
        reject(new Error(`PHP printed no JSON: ${stdout.slice(0, 500)}`));
      }
    });
    child.stdin!.end(JSON.stringify(input));
  });
}

/** RFC 8291 decryption by the subscriber: returns the payload. */
function decrypt(body: Buffer, ua: ReturnType<typeof createECDH>, auth: Buffer): string {
  check(body.length > 21 + 65 + 16, 'body too short');
  const salt = body.subarray(0, 16);
  const rs = body.readUInt32BE(16);
  const idlen = body[20];
  check(rs === 4096, `record size ${rs}, expected 4096`);
  check(idlen === 65, `key id length ${idlen}, expected 65`);
  const asPublic = body.subarray(21, 21 + idlen);
  check(asPublic[0] === 4, 'the sender key is not an uncompressed point');
  const ciphertext = body.subarray(21 + idlen);
  check(ciphertext.length <= rs, 'more than one record');
  const uaPublic = ua.getPublicKey();
  const secret = ua.computeSecret(asPublic);
  const ikm = Buffer.from(hkdfSync('sha256', secret, auth, Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]), 32));
  const cek = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const decipher = createDecipheriv('aes-128-gcm', cek, nonce);
  decipher.setAuthTag(ciphertext.subarray(ciphertext.length - 16));
  const plain = Buffer.concat([decipher.update(ciphertext.subarray(0, ciphertext.length - 16)), decipher.final()]);
  let end = plain.length - 1;
  while (end >= 0 && plain[end] === 0) end--;
  check(end >= 0 && plain[end] === 2, 'the last record does not end with the delimiter 0x02');
  return plain.subarray(0, end).toString('utf8');
}

/** Verify a VAPID JWT with the raw public key; returns its claims. */
function verifyJwt(jwt: string, publicRaw: Buffer): { aud: string; exp: number; sub: string } {
  const parts = jwt.split('.');
  check(parts.length === 3, 'a JWT has three parts');
  const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString());
  check(header.alg === 'ES256' && header.typ === 'JWT', `JWT header ${JSON.stringify(header)}`);
  const signature = Buffer.from(parts[2], 'base64url');
  check(signature.length === 64, `signature of ${signature.length} bytes, expected r|s of 64`);
  const key = createPublicKey({
    key: { kty: 'EC', crv: 'P-256', x: publicRaw.subarray(1, 33).toString('base64url'), y: publicRaw.subarray(33).toString('base64url') },
    format: 'jwk',
  });
  const ok = verify('sha256', Buffer.from(`${parts[0]}.${parts[1]}`), { key, dsaEncoding: 'ieee-p1363' }, signature);
  check(ok, `the VAPID signature does not verify: ${jwt}`);
  return JSON.parse(Buffer.from(parts[1], 'base64url').toString());
}

const dir = mkdtempSync(join(tmpdir(), 'liquidate-push-'));
try {
  copyFileSync(join(root, 'php/api.php'), join(dir, 'api.php'));

  // The subscriber (a browser) and the server's VAPID keys.
  const ua = createECDH('prime256v1');
  ua.generateKeys();
  const auth = randomBytes(16);
  const vapid = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const pemFile = join(dir, 'vapid.pem');
  writeFileSync(pemFile, vapid.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  const jwk = vapid.publicKey.export({ format: 'jwk' });
  const vapidRaw = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, 'base64url'), Buffer.from(jwk.y!, 'base64url')]);

  // 1. Encryption and signatures, function by function.
  const payloads = ['{"title":"Jij bent aan zet","body":"Tegen Bram en Kim."}', 'x', '€ ü 👨‍👩‍👧 '.repeat(100)];
  const out = await php(
    dir,
    {},
    `$bodies = [];
    foreach ($in['payloads'] as $p) { $bodies[] = base64_encode(webpushEncrypt($p, b64urlDecode($in['p256dh']), b64urlDecode($in['auth']))); }
    $pem = file_get_contents($in['pem']);
    $jwts = [];
    for ($i = 0; $i < 200; $i++) { $jwts[] = vapidSign('https://push.example.com', 'mailto:test@example.com', $pem, $in['exp']); }
    echo json_encode(['bodies' => $bodies, 'jwts' => $jwts, 'public' => vapidPublicOf($pem)]);`,
    { payloads, p256dh: ua.getPublicKey().toString('base64url'), auth: auth.toString('base64url'), pem: pemFile, exp: 2000000000 },
  );
  payloads.forEach((p, i) => check(decrypt(Buffer.from(out.bodies[i], 'base64'), ua, auth) === p, `payload ${i} came back different`));
  check(new Set(out.bodies).size === payloads.length, 'two bodies are the same (no fresh salt and key per push?)');
  for (const jwt of out.jwts) {
    const claims = verifyJwt(jwt, vapidRaw);
    check(claims.aud === 'https://push.example.com' && claims.sub === 'mailto:test@example.com' && claims.exp === 2000000000, `claims ${JSON.stringify(claims)}`);
  }
  check(out.public === vapidRaw.toString('base64url'), `vapidPublicOf gave ${out.public}, Node ${vapidRaw.toString('base64url')}`);

  // 2. sendPushes against a push service of our own.
  const got: { url: string; headers: IncomingMessage['headers']; body: Buffer }[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      got.push({ url: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks) });
      res.writeHead(req.url?.includes('gone') ? 410 : 201).end();
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const port = (server.address() as AddressInfo).port;
  const endpoint = (path: string) => `http://127.0.0.1:${port}/push/${path}`;
  const sub = (path: string) => ({ endpoint: endpoint(path), p256dh: ua.getPublicKey().toString('base64url'), auth: auth.toString('base64url') });
  const payload = { title: 'Your turn', body: 'In your game against Bram.', tag: 'game-7', url: './?game=7' };
  const sent = await php(
    dir,
    { LIQUIDATE_DATA_DIR: dir, LIQUIDATE_VAPID_PUBLIC: vapidRaw.toString('base64url'), LIQUIDATE_VAPID_PRIVATE: pemFile, LIQUIDATE_VAPID_SUBJECT: 'mailto:test@example.com' },
    `$pushes = [];
    foreach ($in['subs'] as $i => $s) { $pushes[] = ['sub' => $s, 'pid' => 'p' . $i, 'kind' => 'turn', 'payload' => $in['payload'], 'ttl' => 345600, 'urgency' => 'high', 'topic' => 'game7']; }
    $results = [];
    $dead = sendPushes($pushes, $results);
    echo json_encode(['method' => pushMethod(), 'dead' => $dead, 'results' => $results]);`,
    { subs: [sub('alive'), sub('gone'), sub('alive2')], payload },
  );
  server.close();
  check(sent.method === 'webpush', `pushMethod() is ${sent.method}, expected webpush`);
  check(got.length === 3, `the push service got ${got.length} pushes, expected 3`);
  check(JSON.stringify(sent.dead) === JSON.stringify([endpoint('gone')]), `dead: ${JSON.stringify(sent.dead)}`);
  for (const g of got) {
    const h = g.headers;
    check(h['content-encoding'] === 'aes128gcm', `Content-Encoding: ${h['content-encoding']}`);
    check(h['content-type'] === 'application/octet-stream', `Content-Type: ${h['content-type']}`);
    check(h.ttl === '345600' && h.urgency === 'high' && h.topic === 'game7', `TTL/Urgency/Topic: ${h.ttl} ${h.urgency} ${h.topic}`);
    const m = /^vapid t=([^,]+), k=(.+)$/.exec(String(h.authorization));
    check(m !== null, `Authorization: ${h.authorization}`);
    check(m![2] === vapidRaw.toString('base64url'), 'the k= of Authorization is not the public key');
    const claims = verifyJwt(m![1], vapidRaw);
    check(claims.aud === `http://127.0.0.1:${port}`, `aud ${claims.aud}`);
    check(claims.exp > Date.now() / 1000 + 3600 && claims.exp <= Date.now() / 1000 + 86400, `exp ${claims.exp} is not within 1–24 hours`);
    check(JSON.stringify(JSON.parse(decrypt(g.body, ua, auth))) === JSON.stringify(payload), 'the pushed payload came back different');
  }
  console.log(
    `push:check OK: ${payloads.length} payloads decrypted, 200 VAPID signatures verified, sendPushes delivered 3 pushes (headers, JWT and body checked) and reported the 410 as gone`,
  );
} catch (e) {
  fail(e instanceof Error ? e.message : String(e));
} finally {
  rmSync(dir, { recursive: true, force: true });
}
