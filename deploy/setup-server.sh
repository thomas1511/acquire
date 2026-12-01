#!/usr/bin/env bash
# Eenmalige inrichting van een verse Ubuntu-VPS (26.04 LTS, 24.04 werkt ook) voor Rockadrop, Liquidate en volgende
# spellen. Op game.rockadrop.com is dit al gebeurd (vanuit de repo van Rockadrop); deze kopie staat hier zodat de repo
# op zichzelf staat, voor een nieuwe server. Zie deploy/README.md. Draai met sudo (of als root), vanaf je Mac:
#
#   scp -r deploy thomas@game.rockadrop.com:
#   ssh -t thomas@game.rockadrop.com 'sudo bash deploy/setup-server.sh thomas info@rockadrop.nl'
#
# Argumenten: je eigen gebruikersnaam (wordt aangemaakt als hij niet bestaat, met sudo en root's SSH-sleutel) en
# optioneel een e-mailadres voor Let's Encrypt (waarschuwingen over certificaten).
#
# Wat het doet: updates + automatische beveiligingsupdates, tijdzone Europe/Amsterdam, swap, firewall (alleen SSH,
# HTTP en HTTPS), niet inloggen als root, fail2ban (wie te vaak een verkeerd wachtwoord geeft, wordt een uur
# geblokkeerd), Caddy (webserver, regelt HTTPS zelf), PHP-FPM met SQLite, de commando's `add-game` en `add-site`
# (een gewone website, zoals rockadrop.com) en nachtelijke backups per spel. Opnieuw draaien mag.
#
# Inloggen met een wachtwoord blijft werken. Alleen nog met een SSH-sleutel: PASSWORD_LOGIN=no (sudo -E of
# `sudo PASSWORD_LOGIN=no bash deploy/setup-server.sh …`); dat gebeurt alleen als je gebruiker een sleutel heeft.
set -euo pipefail

ADMIN=${1:-}
ACME_EMAIL=${2:-}
PASSWORD_LOGIN=${PASSWORD_LOGIN:-yes}
HERE=$(cd "$(dirname "$0")" && pwd)

if [ -z "$ADMIN" ]; then
    echo "Gebruik: bash setup-server.sh <jouw-gebruikersnaam> [e-mail voor Let's Encrypt]" >&2
    exit 1
fi
if [ "$(id -u)" != 0 ]; then
    echo "Draai dit als root (of met sudo)." >&2
    exit 1
fi
. /etc/os-release
if [ "${ID:-}" != ubuntu ]; then
    echo "Let op: dit script is geschreven voor Ubuntu, dit is ${PRETTY_NAME:-onbekend}."
fi

step() { printf '\n\033[1;35m==> %s\033[0m\n' "$*"; }

export DEBIAN_FRONTEND=noninteractive

step "Pakketten bijwerken en installeren"
apt-get update
apt-get -y upgrade
apt-get install -y ca-certificates curl gnupg ufw fail2ban unattended-upgrades openssh-server sudo rsync sqlite3 \
    php-fpm php-cli php-sqlite3 php-curl

step "Caddy installeren"
if ! command -v caddy >/dev/null; then
    # De officiële repository heeft altijd de nieuwste Caddy; lukt die niet, dan de (oudere) versie van Ubuntu.
    if curl -fsSL https://dl.cloudsmith.io/public/caddy/stable/gpg.key \
            | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg \
        && curl -fsSL https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt \
            -o /etc/apt/sources.list.d/caddy-stable.list \
        && chmod o+r /usr/share/keyrings/caddy-stable-archive-keyring.gpg /etc/apt/sources.list.d/caddy-stable.list \
        && apt-get update && apt-get install -y caddy; then
        :
    else
        echo "De Caddy-repository lukte niet, ik neem de versie van Ubuntu."
        rm -f /etc/apt/sources.list.d/caddy-stable.list
        apt-get update
        apt-get install -y caddy
    fi
fi
caddy version

step "Tijdzone, automatische updates en swap"
timedatectl set-timezone Europe/Amsterdam || ln -sf /usr/share/zoneinfo/Europe/Amsterdam /etc/localtime
cat > /etc/apt/apt.conf.d/20auto-upgrades <<'EOF'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
EOF
# Alleen als een update erom vraagt (nieuwe kernel), 's nachts; spelers merken dat als een minuut geen verbinding.
cat > /etc/apt/apt.conf.d/52games-reboot <<'EOF'
Unattended-Upgrade::Automatic-Reboot "true";
Unattended-Upgrade::Automatic-Reboot-Time "04:30";
EOF
if [ -z "$(swapon --show --noheadings 2>/dev/null)" ] && [ ! -e /swapfile ]; then
    if fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile >/dev/null && swapon /swapfile; then
        grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
    else
        echo "Swap aanzetten lukte niet; ga verder zonder."
        rm -f /swapfile
    fi
fi

step "Gebruiker $ADMIN"
if ! id "$ADMIN" >/dev/null 2>&1; then
    adduser --disabled-password --gecos "" "$ADMIN"
fi
usermod -aG sudo "$ADMIN"
ADMIN_HOME=$(getent passwd "$ADMIN" | cut -d: -f6)
if [ ! -s "$ADMIN_HOME/.ssh/authorized_keys" ] && [ -s /root/.ssh/authorized_keys ]; then
    install -d -m 700 -o "$ADMIN" -g "$ADMIN" "$ADMIN_HOME/.ssh"
    install -m 600 -o "$ADMIN" -g "$ADMIN" /root/.ssh/authorized_keys "$ADMIN_HOME/.ssh/authorized_keys"
    echo "De SSH-sleutel van root is gekopieerd naar $ADMIN."
fi
# sudo vraagt het wachtwoord van de gebruiker; zonder wachtwoord kan hij geen sudo.
if [ "$(passwd -S "$ADMIN" | awk '{print $2}')" != P ]; then
    if [ -t 0 ]; then
        echo "Kies een wachtwoord voor $ADMIN (dat vraagt sudo):"
        passwd "$ADMIN"
    else
        echo "LET OP: $ADMIN heeft nog geen wachtwoord, dus sudo werkt nog niet. Draai dit script met 'ssh -t' of doe als root: passwd $ADMIN"
    fi
fi

step "SSH: niet als root, fail2ban tegen wie wachtwoorden probeert"
HAS_KEY=0
[ -s "$ADMIN_HOME/.ssh/authorized_keys" ] && HAS_KEY=1
if [ "$PASSWORD_LOGIN" = no ] && [ "$HAS_KEY" = 0 ]; then
    echo "LET OP: $ADMIN heeft geen SSH-sleutel ($ADMIN_HOME/.ssh/authorized_keys), dus inloggen met een wachtwoord blijft aan."
    PASSWORD_LOGIN=yes
fi
if [ "$HAS_KEY" = 1 ] || [ "$(passwd -S "$ADMIN" | awk '{print $2}')" = P ]; then
    # 01- komt vóór 50-cloud-init.conf en 60-cloudimg-settings.conf van de VPS-image; bij sshd telt de eerste waarde.
    {
        echo "# deploy/setup-server.sh"
        echo "PermitRootLogin no"
        if [ "$PASSWORD_LOGIN" = no ]; then
            echo "PasswordAuthentication no"
            echo "KbdInteractiveAuthentication no"
        else
            echo "PasswordAuthentication yes"
        fi
    } > /etc/ssh/sshd_config.d/01-games.conf
    if ! sshd -t; then
        rm -f /etc/ssh/sshd_config.d/01-games.conf
        echo "sshd keurt de instellingen af; ik heb niets veranderd." >&2
        exit 1
    fi
    systemctl try-reload-or-restart ssh.service || true
    ROOT_LOGIN=off
else
    echo "LET OP: $ADMIN kan nog niet inloggen (geen sleutel, geen wachtwoord), dus inloggen als root blijft aan."
    ROOT_LOGIN=on
fi
# Ubuntu's eigen instelling (jail.d/defaults-debian.conf) kijkt alleen naar het proces `sshd`, maar OpenSSH 10 meldt
# verkeerde wachtwoorden vanuit `sshd-session`: zonder deze regel blokkeert fail2ban nooit iemand.
cat > /etc/fail2ban/jail.d/games.conf <<'EOF'
# deploy/setup-server.sh: wie binnen 10 minuten 5 keer verkeerd inlogt, kan een uur niet bij SSH.
[sshd]
enabled = true
backend = systemd
journalmatch = _SYSTEMD_UNIT=ssh.service + _COMM=sshd + _COMM=sshd-session
maxretry = 5
findtime = 10m
bantime = 1h
EOF
fail2ban-client -t >/dev/null
systemctl enable fail2ban
systemctl restart fail2ban

step "Firewall: alleen SSH, HTTP en HTTPS"
ufw allow OpenSSH
ufw allow 80/tcp
ufw allow 443          # tcp én udp (HTTP/3)
ufw --force enable

step "PHP"
PHPV=$(php -r 'echo PHP_MAJOR_VERSION . "." . PHP_MINOR_VERSION;')
cat > "/etc/php/$PHPV/fpm/conf.d/90-games.ini" <<'EOF'
; deploy/setup-server.sh
expose_php = Off
opcache.enable = 1
opcache.memory_consumption = 64
; Na een upload ziet PHP de nieuwe api.php binnen 2 seconden.
opcache.validate_timestamps = 1
opcache.revalidate_freq = 2
EOF
php -m | grep -qi pdo_sqlite || { echo "pdo_sqlite ontbreekt in PHP $PHPV" >&2; exit 1; }
systemctl enable "php$PHPV-fpm"
systemctl restart "php$PHPV-fpm"
echo "PHP $PHPV"

step "Caddy-configuratie"
install -d -m 755 /etc/caddy/sites
{
    echo "# Beheerd door deploy/setup-server.sh. Elk spel heeft een eigen bestand in /etc/caddy/sites/ (add-game)."
    if [ -n "$ACME_EMAIL" ]; then
        printf '{\n\temail %s\n}\n\n' "$ACME_EMAIL"
    fi
    echo "import /etc/caddy/sites/*.caddy"
} > /etc/caddy/Caddyfile
systemctl enable caddy
systemctl restart caddy

step "add-game, add-site en nachtelijke backups"
for cmd in add-game add-site; do
    if [ -f "$HERE/$cmd.sh" ]; then
        install -m 755 "$HERE/$cmd.sh" "/usr/local/sbin/$cmd"
    else
        echo "LET OP: $cmd.sh staat niet naast dit script; kopieer de hele map deploy/ naar de server."
    fi
done
cat > /usr/local/sbin/game-backup <<'EOF'
#!/bin/sh
# Kopie van elke SQLite-database van een spel (/srv/<spel>/data/*.sqlite) naar /srv/<spel>/backups/<naam>-<datum>.sqlite.gz;
# kopieën ouder dan KEEP_DAYS dagen gaan weg. Draait elke nacht (game-backup@<spel>.timer, als gebruiker <spel>).
# `.backup` maakt een kloppende kopie terwijl het spel gewoon doordraait.
set -eu
GAME=$1
ROOT=/srv/$GAME
KEEP_DAYS=${KEEP_DAYS:-14}
STAMP=$(date +%Y-%m-%d)
for db in "$ROOT"/data/*.sqlite; do
    [ -e "$db" ] || continue
    out="$ROOT/backups/$(basename "$db" .sqlite)-$STAMP.sqlite"
    rm -f "$out" "$out.gz"
    sqlite3 "$db" ".backup '$out'"
    gzip "$out"
    echo "$out.gz"
done
find "$ROOT/backups" -name '*.sqlite.gz' -mtime +"$KEEP_DAYS" -delete
EOF
chmod 755 /usr/local/sbin/game-backup
cat > /etc/systemd/system/game-backup@.service <<'EOF'
[Unit]
Description=Backup van de database van %i

[Service]
Type=oneshot
User=%i
Group=%i
ExecStart=/usr/local/sbin/game-backup %i
Nice=10
IOSchedulingClass=idle
EOF
cat > /etc/systemd/system/game-backup@.timer <<'EOF'
[Unit]
Description=Elke nacht een backup van %i

[Timer]
OnCalendar=*-*-* 03:30
RandomizedDelaySec=15m
Persistent=true

[Install]
WantedBy=timers.target
EOF
cat > /etc/logrotate.d/games <<'EOF'
/srv/*/logs/*.log {
    weekly
    rotate 8
    compress
    missingok
    notifempty
    copytruncate
}
EOF
systemctl daemon-reload

step "Klaar"
echo "Ubuntu:  ${PRETTY_NAME:-?}, $(nproc) cores, $(awk '/MemTotal/ {printf "%.1f GB", $2/1048576}' /proc/meminfo) geheugen"
echo "PHP:     $PHPV (FPM), Caddy: $(caddy version | cut -d' ' -f1)"
echo "SSH:     als root: $ROOT_LOGIN, met wachtwoord: $([ "$PASSWORD_LOGIN" = no ] && echo off || echo on), fail2ban: $(systemctl is-active fail2ban 2>/dev/null || echo ?)"
if [ "$ROOT_LOGIN" = off ]; then
    echo
    echo "Sluit deze sessie pas als dit in een NIEUW venster werkt:"
    echo "    ssh $ADMIN@$(hostname -I | awk '{print $1}')    en daarna    sudo -v"
fi
echo
echo "Volgende stap: sudo add-game <spel> <domein> [domein …]   (zie deploy/README.md)"
