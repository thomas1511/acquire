import type { ErrorCode, GameDetail, GamesAnswer, Request } from './protocol';
import { inApp } from './peer';
import { ERROR_CODES } from './protocol';

/**
 * Talking to the server: one POST of JSON per request (see protocol.ts). The server is api.php next to index.html
 * (the dev server proxies it to php -S); VITE_API_URL points elsewhere, for testing against another server. The
 * iPhone app (ios/) carries the pages itself and has no server next to them: it talks to the live one.
 */
export const LIVE_URL = 'https://liquidate.titho.nl/';
export const API_URL: string = import.meta.env.VITE_API_URL ?? (inApp() ? `${LIVE_URL}api.php` : 'api.php');

const TIMEOUT = 10_000;

export type Answer<T> = { ok: true; data: T } | { ok: false; code: ErrorCode; data?: Record<string, unknown> };

let tokenOf: () => string = () => '';
/** identity.ts tells which token to send (kept apart to avoid an import cycle). */
export const useToken = (f: () => string): void => {
  tokenOf = f;
};

/** Send a request; `offline` when the server can't be reached (within `timeout` ms) or answers nonsense. */
export async function call<T = Record<string, unknown>>(req: Request, timeout = TIMEOUT): Promise<Answer<T>> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const res = await fetch(API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...req, token: tokenOf() }),
      signal: ctrl.signal,
    });
    const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!data || typeof data !== 'object') return { ok: false, code: 'offline' };
    if (typeof data.code === 'string') {
      const code = (ERROR_CODES as readonly string[]).includes(data.code) ? (data.code as ErrorCode) : 'bad_action';
      return { ok: false, code, data };
    }
    if (!res.ok || 'error' in data) return { ok: false, code: 'offline', data };
    return { ok: true, data: data as T };
  } catch {
    return { ok: false, code: 'offline' };
  } finally {
    clearTimeout(timer);
  }
}

/** The game in an answer (`{ game }`), also when the server refused the action but sent the game along. */
export function gameOf(a: Answer<unknown>): GameDetail | null {
  const g = (a.data as { game?: GameDetail } | undefined)?.game;
  return g && typeof g === 'object' && typeof g.id === 'number' ? g : null;
}

export const fetchGames = (lang: string): Promise<Answer<GamesAnswer>> => call<GamesAnswer>({ t: 'games', lang });
