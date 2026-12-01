import { lang, trList } from '../i18n';
import { prefs } from '../prefs';
import { call, useToken } from './client';
import { cleanName, nameAllowed } from './names';
import { MAX_NAME_LENGTH } from './protocol';

/**
 * Who you are, without accounts or passwords (as in Rockadrop): the device keeps a random secret token, and the server
 * only stores a hash of it. Your name is claimed on the server: the first player to use a name owns it. On first use
 * you get a generated name ("Belegger482"), which you can change.
 *
 * With an e-mail address you keep your name (and your games) on other devices: the server mails a code, and once you
 * typed it in, that device plays as you too (mailRequest / verifyRequest in php/api.php). For a game that lasts days
 * that matters: start on your laptop, move on your phone.
 */

export type ClaimResult = 'ok' | 'taken' | 'refused' | 'offline';
/** Asking for a code: 'busy' = too many mails lately, 'failed' = the server couldn't send it. */
export type MailResult = 'ok' | 'invalid' | 'busy' | 'failed' | 'offline';
/** Typing in the code; 'switch': the address belongs to player `name`, going on as them needs a yes first. */
export type VerifyResult =
  | { result: 'ok'; name: string; switched: boolean }
  | { result: 'switch'; name: string }
  | { result: 'wrong' | 'expired' | 'offline' };

/** "Belegger482" / "Investor482", from the language file's `names`. */
export function randomName(): string {
  const words = trList('names');
  const word = words[Math.floor(Math.random() * words.length)];
  return `${word}${10 + Math.floor(Math.random() * 990)}`.slice(0, MAX_NAME_LENGTH);
}

const TOKEN = /^[A-Za-z0-9-]{16,64}$/;

/**
 * The token is also kept in a cookie: "Add to Home Screen" on an iPhone gives the new app a copy of Safari's cookies
 * (not its localStorage), so the home-screen app goes on as you, with your games, instead of as a new player. Only the
 * page reads it; api.php ignores it. Rewritten at every start, as Safari keeps a cookie set by a script for 7 days.
 */
const cookieToken = (): string | null => {
  try {
    return /(?:^|;\s*)lq_token=([A-Za-z0-9-]{16,64})(?:;|$)/.exec(document.cookie)?.[1] ?? null;
  } catch {
    return null; // a page without cookies (the iPhone app)
  }
};
let cookieKept = false;

function keepCookie(token: string): void {
  if (cookieKept && cookieToken() === token) return;
  cookieKept = true;
  const path = location.pathname.replace(/[^/]*$/, '');
  const secure = location.protocol === 'https:' ? '; Secure' : '';
  try {
    document.cookie = `lq_token=${token}; Max-Age=34560000; Path=${path}; SameSite=Strict${secure}`;
  } catch {
    // a page without cookies (the iPhone app)
  }
}

/** This device's secret; only a hash of it is stored on the server. */
export function deviceToken(): string {
  let token = prefs.get('lq.token');
  if (!token || !TOKEN.test(token)) {
    token = cookieToken();
    if (!token) {
      const bytes = new Uint8Array(16);
      crypto.getRandomValues(bytes);
      token = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    }
    prefs.set('lq.token', token);
  }
  keepCookie(token);
  return token;
}
useToken(deviceToken);

/** Your name (a generated one the first time). */
export function playerName(): string {
  let name = prefs.get('lq.name');
  if (!name || !nameAllowed(name)) {
    name = randomName();
    prefs.set('lq.name', name);
    prefs.set('lq.generated', '1');
  }
  return name;
}

/** Whether your name is still the one generated at the first start. */
export const nameGenerated = (): boolean => prefs.get('lq.generated') === '1';

/** Whether the server has confirmed that your current name is yours. */
export const nameClaimed = (): boolean => prefs.get('lq.claimed') === playerName();

/** The e-mail address your name is kept with ('' = none), as the server said last. */
export const accountEmail = (): string => prefs.get('lq.email') ?? '';
export const setAccountEmail = (email: string | null): void => prefs.set('lq.email', email ?? '');

/** Your name from now on: the one the server has for you (another of your devices may have changed it). */
export function useName(name: string): void {
  if (!name || name === playerName() || !nameAllowed(name)) return;
  prefs.set('lq.name', name);
  prefs.set('lq.generated', '0');
  prefs.set('lq.claimed', name);
}

/** `sync`: keep the name the server has for you, if any. */
async function claim(name: string, sync = false): Promise<ClaimResult> {
  const a = await call<{ ok: boolean; name?: string; reason?: string; email?: string | null }>({ t: 'claim', name, sync });
  if (!a.ok || typeof a.data.ok !== 'boolean') return 'offline';
  const data = a.data;
  if (data.email !== undefined) setAccountEmail(data.email ?? '');
  if (data.ok) {
    if (typeof data.name === 'string' && nameAllowed(data.name)) name = data.name;
    if (sync && name !== playerName()) {
      prefs.set('lq.name', name);
      prefs.set('lq.generated', '0');
    }
    prefs.set('lq.claimed', name);
    prefs.set('lq.pending', '');
    return 'ok';
  }
  if (data.reason === 'taken' && prefs.get('lq.claimed') === name) prefs.set('lq.claimed', '');
  return data.reason === 'refused' ? 'refused' : data.reason === 'busy' ? 'offline' : 'taken';
}

/**
 * Make sure the server knows your name is yours, at every start. A generated name that turns out to be taken is
 * simply replaced; a name you chose yourself is reported as 'taken'.
 */
export async function ensureClaimed(): Promise<ClaimResult> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const result = await claim(playerName(), prefs.get('lq.pending') !== '1');
    if (result !== 'taken' || !nameGenerated()) return result;
    prefs.set('lq.name', randomName());
  }
  return 'taken';
}

/** Change your name. Offline the new name is kept and claimed at the next start. */
export async function renameTo(raw: string): Promise<ClaimResult> {
  const name = cleanName(raw);
  if (!name || name === 'Speler') return 'refused';
  if (name === playerName() && nameClaimed()) return 'ok';
  const result = await claim(name);
  if (result === 'ok' || result === 'offline') {
    prefs.set('lq.name', name);
    prefs.set('lq.generated', '0');
  }
  if (result === 'offline') prefs.set('lq.pending', '1');
  return result;
}

/** Mail a code to `email`, in the game's language. */
export async function sendCode(email: string): Promise<MailResult> {
  const a = await call<{ ok: boolean; reason?: string }>({ t: 'mail', email: email.trim(), lang: lang() });
  if (!a.ok || typeof a.data.ok !== 'boolean') return 'offline';
  if (a.data.ok) return 'ok';
  return a.data.reason === 'invalid' || a.data.reason === 'busy' ? a.data.reason : 'failed';
}

/** Type in the code mailed to `email`; with `switchTo` this device becomes the player the address belongs to. */
export async function verifyCode(email: string, code: string, switchTo = false): Promise<VerifyResult> {
  const a = await call<{ ok: boolean; reason?: string; name?: string | null; email?: string; switched?: boolean }>({
    t: 'verify',
    email: email.trim(),
    code,
    switch: switchTo,
  });
  if (!a.ok || typeof a.data.ok !== 'boolean') return { result: 'offline' };
  const data = a.data;
  const name = typeof data.name === 'string' && nameAllowed(data.name) ? data.name : '';
  if (!data.ok) {
    if (data.reason === 'switch') return { result: 'switch', name: name || 'Speler' };
    return { result: data.reason === 'wrong' ? 'wrong' : 'expired' };
  }
  setAccountEmail(typeof data.email === 'string' ? data.email : '');
  if (name) {
    prefs.set('lq.name', name);
    prefs.set('lq.generated', '0');
    prefs.set('lq.claimed', name);
    prefs.set('lq.pending', '');
  } else await claim(playerName());
  return { result: 'ok', name: playerName(), switched: data.switched === true };
}

/** Stop keeping your name with an e-mail address; false when the server can't be reached. */
export async function removeEmail(): Promise<boolean> {
  const a = await call<{ ok: boolean }>({ t: 'unmail' });
  if (!a.ok || a.data.ok !== true) return false;
  setAccountEmail('');
  return true;
}

/**
 * Delete your player on the server: name, e-mail address, games (running ones end as if you resigned). You go on as
 * a new player with a new generated name. False when the server can't be reached (then nothing changed).
 */
export async function deletePlayer(): Promise<boolean> {
  const a = await call<{ ok: boolean }>({ t: 'delete' });
  if (!a.ok || a.data.ok !== true) return false;
  for (const key of ['lq.claimed', 'lq.email', 'lq.pending', 'lq.push']) prefs.set(key, '');
  prefs.set('lq.name', randomName());
  prefs.set('lq.generated', '1');
  await ensureClaimed();
  return true;
}

export { cleanName, nameAllowed };
