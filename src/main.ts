import '@fontsource-variable/archivo/wdth.css';
import '@fontsource-variable/instrument-sans';
import './style.css';
import { startApp } from './ui/app';

// Liquidate: see README.md. The service worker (scripts/sw.template.js, built to dist/sw.js) keeps the game working
// offline and shows push notifications; it only exists in a build.
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  void navigator.serviceWorker.register('sw.js').catch(() => {});
}

startApp(document.getElementById('app')!);
