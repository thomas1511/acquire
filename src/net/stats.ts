import { prefs } from '../prefs';
import { call } from './client';

/**
 * Usage counts for the admin page: the game was opened (and again after an hour away), and a game against the
 * computer started (online games are counted by the server itself). Nothing else: no trackers, no third parties.
 */
const VISIT_AGAIN = 3600_000;

export function countVisit(): void {
  const last = Number(prefs.get('lq.visit') ?? 0);
  if (Date.now() - last < VISIT_AGAIN) return;
  prefs.set('lq.visit', String(Date.now()));
  void call({ t: 'visit' });
}

export const countLocalGame = (players: number): void => void call({ t: 'local', players });
