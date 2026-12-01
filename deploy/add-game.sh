#!/usr/bin/env bash
# Zet een spel op de server, of vervang zijn domeinen. Na setup-server.sh staat dit script als `add-game` klaar:
#
#   sudo add-game liquidate liquidate.titho.nl
#   sudo add-game rockadrop game.rockadrop.com rockadrop.com www.rockadrop.com snoepdropper.nl www.snoepdropper.nl
#
# Per spel:
#   - een Linux-gebruiker <spel> die PHP voor dit spel draait, zodat spellen niet bij elkaars data kunnen
#   - /srv/<spel>/site     de webroot; hierheen uploadt `npm run deploy` (eigendom van jou, de uploader)
#     /srv/<spel>/data     database (BALLFUSE_DATA_DIR in config.php; Liquidate's api.php leest die als
#                          LIQUIDATE_DATA_DIR er niet staat), buiten de webroot
#     /srv/<spel>/backups  elke nacht een kopie van data/*.sqlite, 14 dagen bewaard
#     /srv/<spel>/logs     PHP-foutlog
#   - een PHP-FPM-pool op /run/php/<spel>.sock en een Caddy-site met HTTPS voor alle genoemde domeinen
#
# Opnieuw draaien mag: bestanden in site/ en data/ blijven staan, de lijst met domeinen wordt vervangen. Zet de
# domeinen pas in de lijst als hun DNS naar deze server wijst, anders kan Caddy geen certificaat halen.
set -euo pipefail

GAME=${1:-}
if [ -z "$GAME" ] || [ $# -lt 2 ]; then
    echo "Gebruik: sudo add-game <spel> <domein> [domein …]" >&2
    exit 1
fi
shift
if ! [[ $GAME =~ ^[a-z][a-z0-9-]{1,30}$ ]]; then
    echo "Spelnaam: kleine letters, cijfers en -, bijvoorbeeld liquidate." >&2
    exit 1
fi
for d in "$@"; do
    if ! [[ $d =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$ ]] && [ "$d" != localhost ]; then
        echo "Geen geldig domein: $d" >&2
        exit 1
    fi
done
if [ "$(id -u)" != 0 ]; then
    echo "Draai dit met sudo." >&2
    exit 1
fi
DEPLOYER=${DEPLOYER:-${SUDO_USER:-}}
if [ -z "$DEPLOYER" ] || [ "$DEPLOYER" = root ]; then
    echo "Wie uploadt de site? Draai dit met sudo vanaf je eigen gebruiker, of zet DEPLOYER=<gebruiker>." >&2
    exit 1
fi
id "$DEPLOYER" >/dev/null

ROOT=/srv/$GAME
PHPV=$(php -r 'echo PHP_MAJOR_VERSION . "." . PHP_MINOR_VERSION;')

if ! id "$GAME" >/dev/null 2>&1; then
    useradd --system --user-group --home-dir "$ROOT" --no-create-home --shell /usr/sbin/nologin "$GAME"
fi
# De uploader mag de database, logs en backups lezen (niet schrijven).
usermod -aG "$GAME" "$DEPLOYER"

install -d -m 755 -o root -g root "$ROOT"
install -d -m 755 -o "$DEPLOYER" -g "$GAME" "$ROOT/site"
install -d -m 750 -o "$GAME" -g "$GAME" "$ROOT/data" "$ROOT/backups" "$ROOT/logs"
# Wachtwoorden en instellingen van het spel; `npm run deploy` laat dit bestand staan. Alleen jij en PHP kunnen erbij.
if [ ! -e "$ROOT/site/config.php" ]; then
    install -m 640 -o "$DEPLOYER" -g "$GAME" /dev/null "$ROOT/site/config.php"
    cat > "$ROOT/site/config.php" <<EOF
<?php
// Instellingen van $GAME op deze server (zie README "Hosten"); staat niet in git en npm run deploy laat hem staan.
define('BALLFUSE_DATA_DIR', '$ROOT/data');
EOF
fi

# Hoeveel PHP-processen: genoeg voor ~2.000 polls/s per core (zie README "Capaciteit"), maar niet meer dan het geheugen
# toelaat (~15 MB per stuk, ruim gerekend). Zelf kiezen: CHILDREN=… sudo -E add-game …
MEM_MB=$(awk '/MemTotal/ {print int($2 / 1024)}' /proc/meminfo)
CHILDREN=${CHILDREN:-$((MEM_MB / 64))}
[ "$CHILDREN" -lt 8 ] && CHILDREN=8
[ "$CHILDREN" -gt 32 ] && CHILDREN=32

cat > "/etc/php/$PHPV/fpm/pool.d/$GAME.conf" <<EOF
; Gemaakt door add-game (deploy/add-game.sh). Opnieuw draaien overschrijft dit bestand.
[$GAME]
user = $GAME
group = $GAME
listen = /run/php/$GAME.sock
listen.owner = caddy
listen.group = caddy
listen.mode = 0660
listen.backlog = 4096
pm = dynamic
pm.max_children = $CHILDREN
pm.start_servers = 4
pm.min_spare_servers = 2
pm.max_spare_servers = 8
pm.max_requests = 10000
request_terminate_timeout = 60s
php_admin_value[error_log] = $ROOT/logs/php-error.log
php_admin_flag[log_errors] = on
php_admin_flag[display_errors] = off
EOF

SITE=/etc/caddy/sites/$GAME.caddy
SITE_OLD=$(cat "$SITE" 2>/dev/null || true)
HOSTS=$(printf '%s, ' "$@")
cat > "$SITE" <<EOF
# Gemaakt door add-game (deploy/add-game.sh). Andere domeinen: add-game opnieuw draaien.
${HOSTS%, } {
	root * $ROOT/site
	encode zstd gzip

	# Vite zet een hash in de bestandsnamen in /assets/: die mogen voor altijd in de cache. De rest (index.html,
	# sw.js, …) vraagt de browser steeds opnieuw, zodat een nieuwe versie meteen aankomt. api.php kiest zelf.
	header /assets/* Cache-Control "public, max-age=31536000, immutable"
	header ?Cache-Control "no-cache"
	# Universal links (iOS): Apple wil JSON zien.
	header /.well-known/apple-app-site-association Content-Type application/json

	# Het spel start in index.html. Zonder index off stuurt Caddy (sinds 2.11.9) ook / naar een ontbrekende index.php.
	php_fastcgi unix//run/php/$GAME.sock {
		index off
	}
	file_server
}
EOF

if ! runuser -u caddy -- caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null 2>&1; then
    runuser -u caddy -- caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile || true
    if [ -n "$SITE_OLD" ]; then printf '%s\n' "$SITE_OLD" > "$SITE"; else rm -f "$SITE"; fi
    echo "Caddy keurt de configuratie af; de oude staat terug." >&2
    exit 1
fi
"php-fpm$PHPV" -t
systemctl reload "php$PHPV-fpm"
systemctl reload caddy
systemctl enable --now "game-backup@$GAME.timer"

echo
echo "Klaar: $GAME op $*"
echo "  webroot   $ROOT/site   (npm run deploy; DEPLOY_PATH=$ROOT/site)"
echo "  database  $ROOT/data   (BALLFUSE_DATA_DIR)"
echo "  backups   $ROOT/backups, elke nacht rond 03:30"
echo "  PHP       $PHPV, max. $CHILDREN processen, fouten in $ROOT/logs/php-error.log"
echo
echo "Caddy haalt nu de HTTPS-certificaten (lukt alleen als de DNS al naar deze server wijst); zie: journalctl -u caddy -f"
echo "Wachtwoorden en SMTP: nano $ROOT/site/config.php"
