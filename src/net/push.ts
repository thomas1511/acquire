import { lang } from '../i18n';
import { prefs } from '../prefs';
import { call } from './client';
import { inApp } from './peer';

/**
 * Web push ("your turn"): the browser subscribes with the server's VAPID key (from `games`), and the subscription goes
 * to api.php ({ t: 'push' }). The service worker (scripts/sw.template.js) shows the notifications. On an iPhone this
 * only works once the game is on the home screen (iOS 16.4+): pushState() says 'install' then.
 */

export type PushState = 'unsupported' | 'install' | 'denied' | 'off' | 'on';

const supported = (): boolean => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

/** An iPhone or iPad browser tab (not the home-screen app): push needs "Add to Home Screen" first. */
export function needsInstall(): boolean {
  const ios = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const standalone = window.matchMedia('(display-mode: standalone)').matches || (navigator as { standalone?: boolean }).standalone === true;
  return ios && !standalone;
}

export async function pushState(): Promise<PushState> {
  if (inApp()) return 'unsupported'; // the iPhone app: no service worker, and nothing to put on the home screen
  if (needsInstall()) return 'install';
  if (!supported()) return 'unsupported';
  if (Notification.permission === 'denied') return 'denied';
  const reg = await navigator.serviceWorker.getRegistration();
  const sub = await reg?.pushManager.getSubscription();
  return sub && Notification.permission === 'granted' ? 'on' : 'off';
}

const fromBase64Url = (s: string): Uint8Array<ArrayBuffer> => {
  const b = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4));
  return Uint8Array.from(b, (c) => c.charCodeAt(0));
};

/** Ask for permission (call from a tap) and subscribe; true when it worked. */
export async function enablePush(vapid: string): Promise<boolean> {
  if (!supported() || !vapid) return false;
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') return false;
  const reg = await navigator.serviceWorker.ready;
  let sub = await reg.pushManager.getSubscription();
  const key = fromBase64Url(vapid);
  if (sub && prefs.get('lq.vapid') !== vapid) {
    await sub.unsubscribe(); // the server has a new key: subscribe again
    sub = null;
  }
  sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  const json = sub.toJSON() as { endpoint: string; keys: { p256dh: string; auth: string } };
  const a = await call({ t: 'push', sub: json, lang: lang() });
  if (!a.ok) return false;
  prefs.set('lq.vapid', vapid);
  prefs.set('lq.push', json.endpoint);
  return true;
}

export async function disablePush(): Promise<void> {
  const reg = await navigator.serviceWorker?.getRegistration();
  const sub = await reg?.pushManager.getSubscription();
  await call({ t: 'push', sub: null, lang: lang() });
  await sub?.unsubscribe();
  prefs.set('lq.push', '');
}

/**
 * At start-up: tell the server the current subscription again (it may have changed, or the language did). Cheap,
 * and it repairs a subscription the server dropped.
 */
export async function refreshPush(vapid: string): Promise<void> {
  if (!supported() || !vapid || Notification.permission !== 'granted') return;
  const reg = await navigator.serviceWorker.getRegistration();
  const sub = await reg?.pushManager.getSubscription();
  if (!sub) return;
  if (prefs.get('lq.vapid') && prefs.get('lq.vapid') !== vapid) {
    await enablePush(vapid);
    return;
  }
  const json = sub.toJSON() as { endpoint: string; keys: { p256dh: string; auth: string } };
  const key = `${json.endpoint}|${lang()}`;
  if (prefs.get('lq.pushSent') === key) return;
  const a = await call({ t: 'push', sub: json, lang: lang() });
  if (a.ok) prefs.set('lq.pushSent', key);
}
