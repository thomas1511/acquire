/**
 * Makes the key pair for web push (VAPID, RFC 8292): writes the private key to secrets/vapid-private.pem (mode 600, never
 * in git) and prints the public key and the lines for config.php. Refuses to replace an existing key (every browser
 * subscribed with the old public key would stop getting pushes) unless you pass --force.
 *
 *   npm run vapid              (npm run vapid -- --force to make a new pair anyway)
 */
import { createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const file = resolve(root, 'secrets/vapid-private.pem');

/** base64url of the raw public point (0x04 | x | y): what browsers subscribe with and LIQUIDATE_VAPID_PUBLIC holds. */
function rawPublic(publicKey) {
  const jwk = publicKey.export({ format: 'jwk' });
  return Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]).toString('base64url');
}

function printConfig(publicKey) {
  console.log(`Public key: ${publicKey}

For config.php on the server (copy the key file outside the web root first, e.g.
  scp secrets/vapid-private.pem <host>:/tmp/ && ssh -t <host> 'sudo install -m 640 -o root -g liquidate /tmp/vapid-private.pem /srv/liquidate/vapid-private.pem && rm /tmp/vapid-private.pem'):

define('LIQUIDATE_VAPID_PUBLIC', '${publicKey}');
define('LIQUIDATE_VAPID_PRIVATE', '/srv/liquidate/vapid-private.pem');
define('LIQUIDATE_VAPID_SUBJECT', 'mailto:you@example.com'); // who push services may contact

To try real pushes in development (php/config.php, git-ignored):

define('LIQUIDATE_VAPID_PUBLIC', '${publicKey}');
define('LIQUIDATE_VAPID_PRIVATE', '${file}');`);
}

if (existsSync(file) && !process.argv.includes('--force')) {
  const existing = createPublicKey(createPrivateKey(readFileSync(file, 'utf8')));
  console.error(`${file} exists already; not replaced (npm run vapid -- --force makes a new pair, and every browser has to subscribe again).\n`);
  printConfig(rawPublic(existing));
  process.exit(1);
}

const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
writeFileSync(file, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
chmodSync(file, 0o600);
console.log(`Wrote ${file}\n`);
printConfig(rawPublic(publicKey));
