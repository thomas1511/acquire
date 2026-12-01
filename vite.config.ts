import { createHash } from 'node:crypto';
import { cpSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { defineConfig } from 'vite';

// The version under Settings (src/version.ts): package.json's version and when this build was made.
const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as { version: string };
const built = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Amsterdam', dateStyle: 'short', timeStyle: 'short' }).format(new Date()); // "2026-10-12 14:05"

/** Pages that stay out of the offline cache (the admin page talks to the server anyway). */
const NOT_CACHED = ['sw.js', 'admin.html', 'admin.js', 'admin.css'];

export default defineConfig({
  // Relative asset paths, so the build works from any folder on a web host.
  base: './',
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
    __APP_BUILT__: JSON.stringify(built),
  },
  server: {
    host: true,
    watch: { ignored: ['**/php/liquidate-data/**'] }, // the PHP dev server's SQLite files
    proxy: { '/api.php': { target: 'http://127.0.0.1:8797' } }, // php -S (npm run dev)
  },
  build: { target: 'es2022' },
  plugins: [
    {
      // The server next to index.html: api.php, the rules it plays by, and the language files for its mails and pushes.
      name: 'copy-php',
      apply: 'build',
      closeBundle() {
        cpSync('php/api.php', 'dist/api.php');
        cpSync('php/rules.php', 'dist/rules.php');
        cpSync('lang', 'dist/lang', { recursive: true });
      },
    },
    {
      // Which version this is, for the app to compare with (Settings, src/version.ts). Not in the offline cache.
      name: 'version-file',
      apply: 'build',
      closeBundle() {
        writeFileSync('dist/version.json', JSON.stringify({ version: pkg.version, built }));
      },
    },
    {
      // Offline play and push notifications: a service worker that caches every file of the build (scripts/sw.template.js).
      name: 'service-worker',
      apply: 'build',
      closeBundle() {
        const files = (readdirSync('dist', { recursive: true }) as string[])
          .map((f) => f.split('\\').join('/'))
          .filter((f) => /\.(html|js|css|woff2?|svg|png|webmanifest)$/.test(f) && !NOT_CACHED.includes(f) && !f.startsWith('lang/'))
          .filter((f) => !/(vietnamese|cyrillic|greek)/.test(f)) // fonts for other scripts load only when a text needs them
          .sort();
        const hash = createHash('sha256');
        for (const f of files) hash.update(f).update(readFileSync(`dist/${f}`));
        const sw = readFileSync('scripts/sw.template.js', 'utf8')
          .replace('__VERSION__', hash.digest('hex').slice(0, 12))
          .replace('__FILES__', JSON.stringify(['./', ...files]));
        writeFileSync('dist/sw.js', sw);
      },
    },
  ],
});
