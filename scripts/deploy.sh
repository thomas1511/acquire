#!/usr/bin/env bash
# npm run deploy: bouwt de site en zet hem op de VPS (zie deploy/README.md), daarna de health check.
#
#   DEPLOY_HOST   ssh-bestemming, standaard game.rockadrop.com (met je eigen gebruikersnaam)
#   DEPLOY_PATH   webroot op de server, standaard /srv/liquidate/site
#   DEPLOY_URL    de site, voor de health check daarna; standaard https://liquidate.titho.nl (DEPLOY_URL= slaat hem over)
#   SKIP_BUILD=1  dist/ uploaden zoals hij is (dan ook geen nieuw versienummer)
#
# Elke deploy krijgt een nieuw versienummer (het laatste cijfer van "version" in package.json gaat omhoog). Instellingen
# toont het en vergelijkt het met dist/version.json op de server, zodat je ziet of je de nieuwste versie hebt.
set -euo pipefail
cd "$(dirname "$0")/.."

HOST=${DEPLOY_HOST:-game.rockadrop.com}
DEST=${DEPLOY_PATH:-/srv/liquidate/site}
URL=${DEPLOY_URL-https://liquidate.titho.nl}

if [ "${SKIP_BUILD:-}" != 1 ]; then
    npm version patch --no-git-tag-version >/dev/null
    npm run build
fi
for f in index.html api.php rules.php version.json; do
    if [ ! -f "dist/$f" ]; then
        echo "dist/ is niet compleet ($f ontbreekt); draai npm run build." >&2
        exit 1
    fi
done

# config.php (wachtwoorden) en een eventuele liquidate-data/ (database) bestaan alleen op de server: nooit wissen.
# --delay-updates zet alle nieuwe bestanden pas aan het eind neer, --delete-after ruimt daarna de oude op, zodat een
# speler die net laadt geen mengsel van twee versies krijgt.
rsync -rlt --delete-after --delay-updates \
    --exclude=/config.php --exclude=/liquidate-data/ --exclude=.DS_Store \
    dist/ "$HOST:$DEST/"
version=$(node -p 'const v = require("./dist/version.json"); `v${v.version} (${v.built})`')
echo "Geüpload naar $HOST:$DEST: $version"

[ -n "$URL" ] || exit 0
live=$(curl -fsS --max-time 20 "${URL%/}/version.json?$(date +%s)" || true)
if [ "$live" = "$(cat dist/version.json)" ]; then
    echo "Live: $version"
else
    echo "LET OP: ${URL%/}/version.json geeft ${live:-niets}, niet $version" >&2
fi
echo
echo "Health check: ${URL%/}/api.php"
if ! health=$(curl -fsS --max-time 20 "${URL%/}/api.php"); then
    echo "De health check lukte niet (zie hierboven). Kijk in /srv/liquidate/logs/php-error.log op de server." >&2
    exit 1
fi
echo "$health"
# Wat er moet staan: ok, database true, mail "smtp" en push "webpush"; de hints van api.php zeggen wat er mist.
node -e '
const h = JSON.parse(process.argv[1]);
const checks = [
  ["ok", h.ok === true],
  ["database", h.database === true],
  ["mail: smtp", h.mail === "smtp", `mail is "${h.mail}": zet LIQUIDATE_SMTP_* in config.php`],
  ["push: webpush", h.push === "webpush", `push is "${h.push}": zet LIQUIDATE_VAPID_* in config.php (en php-curl)`],
];
for (const [name, good, why] of checks) console.log(good ? `  goed     ${name}` : `  LET OP   ${why ?? name}`);
for (const hint of [].concat(h.hint ?? h.hints ?? [])) console.log(`  hint     ${hint}`);
process.exit(h.ok === true && h.database === true ? 0 : 1);
' "$health"
