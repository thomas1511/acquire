// Filled in by vite.config.ts (`define`) when the site is built: the version from package.json (npm run deploy raises
// it with every deploy) and when the build was made, in Europe/Amsterdam. The build also writes both to version.json,
// so the app can ask the server which version is live (Settings).
declare const __APP_VERSION__: string;
declare const __APP_BUILT__: string;

export interface Version {
  /** "0.1.4" */
  version: string;
  /** "2026-10-12 14:05" */
  built: string;
}

/** This copy of the app. */
export const APP: Version = { version: __APP_VERSION__, built: __APP_BUILT__ };

/** The version that's live on the server, or null (offline, or the dev server, which has no build). */
export async function liveVersion(): Promise<Version | null> {
  try {
    const res = await fetch(`version.json?${Date.now()}`, { cache: 'no-store' });
    if (!res.ok) return null;
    const v = (await res.json()) as Partial<Version>;
    return typeof v.version === 'string' && typeof v.built === 'string' ? { version: v.version, built: v.built } : null;
  } catch {
    return null;
  }
}

/** Load the newest version: the service worker looks for its new files, the page comes fresh from the server. */
export async function updateApp(): Promise<void> {
  try {
    await (await navigator.serviceWorker?.getRegistration())?.update();
  } catch {
    // reload anyway
  }
  location.reload();
}
