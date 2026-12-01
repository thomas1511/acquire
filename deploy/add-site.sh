#!/usr/bin/env bash
# Zet een gewone website op de server (alleen bestanden, geen PHP en geen database), of vervang zijn domeinen. Na
# setup-server.sh staat dit script als `add-site` klaar:
#
#   sudo add-site rockadrop-home                    alleen de map aanmaken, zodat je alvast kunt uploaden
#   sudo FALLBACK=https://game.rockadrop.com add-site rockadrop-home rockadrop.com www.rockadrop.com rockadrop.nl www.rockadrop.nl
#
# Per site: /srv/<site>/site, de webroot (hierheen uploadt `npm run deploy:home`; eigendom van jou, de uploader), en
# een Caddy-site met HTTPS voor alle genoemde domeinen. FALLBACK: een pad dat hier niet bestaat, gaat met hetzelfde
# pad naar die site (307), zodat oude links naar /board.html, /admin.html of /api.php bij het spel uitkomen.
#
# Opnieuw draaien mag: de bestanden blijven staan, de domeinen (en FALLBACK) worden vervangen. Zet een domein pas in
# de lijst als zijn DNS naar deze server wijst, en haal het eerst weg bij een ander spel of een andere site.
set -euo pipefail

SITE=${1:-}
if [ -z "$SITE" ]; then
    echo "Gebruik: sudo [FALLBACK=https://…] add-site <site> [domein …]" >&2
    exit 1
fi
shift
if ! [[ $SITE =~ ^[a-z][a-z0-9-]{1,30}$ ]]; then
    echo "Sitenaam: kleine letters, cijfers en -, bijvoorbeeld rockadrop-home." >&2
    exit 1
fi
for d in "$@"; do
    if ! [[ $d =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$ ]] && [ "$d" != localhost ]; then
        echo "Geen geldig domein: $d" >&2
        exit 1
    fi
done
FALLBACK=${FALLBACK:-}
if [ -n "$FALLBACK" ] && ! [[ $FALLBACK =~ ^https?://[a-z0-9.-]+(:[0-9]+)?$ ]]; then
    echo "FALLBACK is een adres zonder pad, bijvoorbeeld https://game.rockadrop.com" >&2
    exit 1
fi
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

ROOT=/srv/$SITE
if id "$SITE" >/dev/null 2>&1 || [ -e "$ROOT/data" ]; then
    echo "$SITE is een spel (add-game); kies een andere naam voor de site." >&2
    exit 1
fi
install -d -m 755 -o root -g root "$ROOT"
install -d -m 755 -o "$DEPLOYER" -g "$DEPLOYER" "$ROOT/site"

if [ $# -eq 0 ]; then
    echo "Map klaar: $ROOT/site (DEPLOY_PATH=$ROOT/site). Nog geen domeinen, dus Caddy weet er nog niet van."
    exit 0
fi

CADDY=/etc/caddy/sites/$SITE.caddy
CADDY_OLD=$(cat "$CADDY" 2>/dev/null || true)
HOSTS=$(printf '%s, ' "$@")
{
    cat <<EOF
# Gemaakt door add-site (deploy/add-site.sh). Andere domeinen: add-site opnieuw draaien.
${HOSTS%, } {
	root * $ROOT/site
	encode zstd gzip

	# Bestanden met een hash in hun naam (Vite, /assets/) mogen voor altijd in de cache; de rest vraagt de browser
	# steeds opnieuw, zodat een nieuwe versie meteen aankomt.
	header /assets/* Cache-Control "public, max-age=31536000, immutable"
	header ?Cache-Control "no-cache"

	file_server
EOF
    if [ -n "$FALLBACK" ]; then
        cat <<EOF

	# Wat hier niet bestaat, staat misschien op $FALLBACK: daarheen, met hetzelfde pad en dezelfde query.
	handle_errors 404 {
		redir $FALLBACK{uri} 307
	}
EOF
    fi
    echo "}"
} > "$CADDY"

if ! runuser -u caddy -- caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null 2>&1; then
    runuser -u caddy -- caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile || true
    if [ -n "$CADDY_OLD" ]; then printf '%s\n' "$CADDY_OLD" > "$CADDY"; else rm -f "$CADDY"; fi
    echo "Caddy keurt de configuratie af (staat een domein nog bij een spel of een andere site?); de oude staat terug." >&2
    exit 1
fi
systemctl reload caddy

echo
echo "Klaar: $SITE op $*"
echo "  webroot   $ROOT/site   (DEPLOY_PATH=$ROOT/site)"
if [ -n "$FALLBACK" ]; then echo "  onbekende paden gaan naar $FALLBACK"; fi
echo
echo "Caddy haalt nu de HTTPS-certificaten (lukt alleen als de DNS al naar deze server wijst); zie: journalctl -u caddy -f"
