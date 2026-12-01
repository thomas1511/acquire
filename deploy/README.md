# Liquidate op de server: liquidate.titho.nl

Liquidate draait op dezelfde TransIP-VPS als Rockadrop: **game.rockadrop.com** (93.119.5.230, Ubuntu 26.04). Die
server is al ingericht met `setup-server.sh` uit de repo van Rockadrop, dus Caddy (HTTPS vanzelf via Let's Encrypt),
PHP 8.5-FPM met SQLite en curl, de firewall, fail2ban, automatische updates en de commando's `add-game`, `add-site` en
`game-backup` staan er al. Elk spel heeft een eigen Linux-gebruiker en PHP-pool, dus Liquidate kan niet bij de data van
Rockadrop en andersom.

```
/srv/liquidate/site      webroot: de inhoud van dist/ (index.html, assets/, sw.js, api.php, rules.php, lang/,
                         admin.html, privacy.html, …) plus config.php           (van jou, de uploader)
/srv/liquidate/data      liquidate.sqlite (+ -wal), alleen het spel schrijft hier (BALLFUSE_DATA_DIR)
/srv/liquidate/backups   elke nacht rond 03:30 een kopie van data/*.sqlite, 14 dagen bewaard
/srv/liquidate/logs      php-error.log
/srv/liquidate/vapid-private.pem   de geheime sleutel voor pushmeldingen (naast de site, niet erin)
/etc/caddy/sites/liquidate.caddy   de domeinen van het spel
```

| Script | Waar | Wat |
| --- | --- | --- |
| [`setup-server.sh`](setup-server.sh) | server, eenmalig | een verse server inrichten (op game.rockadrop.com al gedaan) |
| [`add-game.sh`](add-game.sh) | server, als `sudo add-game` | een spel aanmaken of zijn domeinen vervangen |
| [`add-site.sh`](add-site.sh) | server, als `sudo add-site` | een gewone website (alleen bestanden), zoals een homepage |
| [`../scripts/deploy.sh`](../scripts/deploy.sh) | je Mac, als `npm run deploy` | bouwen, uploaden met rsync en de health check tonen |

De drie serverscripts zijn kopieën van die van Rockadrop (alleen de voorbeelden in het commentaar verschillen), zodat
deze repo op zichzelf staat. Op de server draaien de versies die `setup-server.sh` daar heeft geïnstalleerd.

## 1. DNS

Bij TransIP (*Domeinen › titho.nl › DNS*): `liquidate` A `93.119.5.230`. Controleer vanaf je Mac:

```bash
dig +short liquidate.titho.nl                  # moet 93.119.5.230 zeggen
dig +short liquidate.titho.nl @ns0.transip.net # hetzelfde, rechtstreeks bij TransIP (als je eigen DNS nog oud is)
```

Zegt de eerste niets? Kijk dan of het domein zelf bestaat: `dig +norec titho.nl NS @ns1.dns.nl` moet de nameservers
van TransIP noemen (`ns0.transip.net` …), niet `NXDOMAIN`. Zolang de naam niet naar de VPS wijst, kan Caddy geen
certificaat halen.

## 2. Het spel aanmaken

```bash
ssh -t game.rockadrop.com 'sudo add-game liquidate liquidate.titho.nl'
```

Dat maakt de gebruiker `liquidate`, de mappen hierboven, een PHP-pool, de Caddy-site en de nachtelijke backup, en een
`config.php` met alleen `BALLFUSE_DATA_DIR` (api.php leest die naam als er geen `LIQUIDATE_DATA_DIR` staat; laat hem
staan). Caddy haalt meteen het certificaat; volg het eventueel met `ssh game.rockadrop.com journalctl -u caddy -f` tot
er `certificate obtained successfully` staat.

**Log daarna een keer opnieuw in**: je bent lid geworden van de groep `liquidate`, en pas in een nieuwe sessie mag je
de database, de logs en de backups lezen.

Opnieuw draaien mag: `add-game` vervangt dan de domeinen en de PHP-pool, en laat `config.php` en de database staan.

## 3. config.php invullen

```bash
ssh -t game.rockadrop.com nano /srv/liquidate/site/config.php
```

```php
<?php
// Instellingen van liquidate op deze server (zie README "Hosten"); staat niet in git en npm run deploy laat hem staan.
define('BALLFUSE_DATA_DIR', '/srv/liquidate/data');

define('LIQUIDATE_ADMIN_PASSWORD', 'kies-een-lang-wachtwoord');   // admin.html; zonder blijft die dicht
define('LIQUIDATE_URL', 'https://liquidate.titho.nl/');           // voor links in mails en pushes

define('LIQUIDATE_SMTP_HOST', 'smtp.transip.email');
define('LIQUIDATE_SMTP_PORT', 465);
define('LIQUIDATE_SMTP_USER', 'liquidate@titho.nl');              // de mailbox bij TransIP
define('LIQUIDATE_SMTP_PASS', 'het-wachtwoord-van-die-mailbox');
define('LIQUIDATE_MAIL_FROM', 'liquidate@titho.nl');

define('LIQUIDATE_VAPID_PUBLIC', '…');                            // zie hieronder
define('LIQUIDATE_VAPID_PRIVATE', '/srv/liquidate/vapid-private.pem');
define('LIQUIDATE_VAPID_SUBJECT', 'mailto:info@titho.nl');
```

Een wijziging werkt binnen een paar seconden, zonder herstart.

### Mail voor titho.nl

De codes voor *Naam bewaren* en de beurtmails gaan via de mailserver van TransIP. Regel vóór je erop rekent:

- **Een echte mailbox** bij TransIP voor het afzenderadres (hierboven `liquidate@titho.nl`; dat is ook de standaard
  in api.php als je `LIQUIDATE_MAIL_FROM` weglaat). Het wachtwoord daarvan is `LIQUIDATE_SMTP_PASS`.
- **SPF**: een TXT-record op `titho.nl` met `include:_spf.transip.email`, bijvoorbeeld
  `v=spf1 include:_spf.transip.email ~all`. Zonder belanden de mails in de spam of worden ze geweigerd.
- **MX** naar `mx.transip.email.` als je antwoorden op die mails (en mail aan info@titho.nl) wilt ontvangen.

Controleren:

```bash
dig +short TXT titho.nl   # moet include:_spf.transip.email bevatten
dig +short MX titho.nl    # 10 mx.transip.email.
```

Daarna: *admin.html › Server › E-mail testen* (zie stap 4).

### Pushmeldingen (web push, VAPID)

Eenmalig, op je Mac in deze repo:

```bash
npm run vapid
```

Dat schrijft de geheime sleutel naar `secrets/vapid-private.pem` (niet in git) en print de publieke sleutel en de
regels voor `config.php`. Zet de sleutel naast de site, leesbaar voor PHP (groep `liquidate`) maar niet voor de
wereld:

```bash
scp secrets/vapid-private.pem game.rockadrop.com:/tmp/
ssh -t game.rockadrop.com 'sudo install -m 640 -o root -g liquidate /tmp/vapid-private.pem /srv/liquidate/vapid-private.pem && rm /tmp/vapid-private.pem'
```

Zet daarna `LIQUIDATE_VAPID_PUBLIC` (de publieke sleutel die `npm run vapid` printte), `LIQUIDATE_VAPID_PRIVATE` en
`LIQUIDATE_VAPID_SUBJECT` in `config.php` zoals hierboven. php-curl staat al op deze server.

**Bewaar dit sleutelpaar goed** (bijvoorbeeld in je wachtwoordmanager) en maak geen nieuw: elke browser die
meldingen aanzette, is aangemeld met de publieke sleutel; met een nieuw paar krijgt niemand nog meldingen tot hij ze
opnieuw aanzet. Daarom weigert `npm run vapid` een bestaande sleutel te vervangen (behalve met `-- --force`).

### Foto's van een echt bord (optioneel)

In de lobby kan de maker een potje laten verdergaan vanaf een echt bord ("Verder met een echt spel"): het bord, en per
speler de tegels, het geld en de aandelen. Dat kan altijd met de hand. Met een Anthropic-sleutel in `config.php` komt
er een fotoknop bij: de server laat Claude de foto lezen en de speler verbetert wat niet klopt.

```php
define('LIQUIDATE_ANTHROPIC_KEY', 'sk-ant-…');          // console.anthropic.com → API keys
// define('LIQUIDATE_ANTHROPIC_MODEL', 'claude-opus-5-5'); // standaard; een ander model kan hier
```

Een foto kost een paar cent; een speler kan er hooguit 30 per uur laten lezen. De foto gaat naar Anthropic en wordt
hier niet bewaard (dat staat in `privacy.html`). De health check (`GET api.php`) toont `"scan": true` als de sleutel
er staat.

## 4. Uploaden en controleren

```bash
npm run deploy
```

Dat hoogt het versienummer op (het laatste cijfer van `version` in `package.json`), bouwt de site (`npm run build`:
typecheck, taalcontrole, Vite), zet `dist/` met rsync in `/srv/liquidate/site`, kijkt of `version.json` op de site die
versie geeft en laat daarna de health check van `https://liquidate.titho.nl/api.php` zien. Instellingen in de app
toont de versie en vergelijkt hem met `version.json` op de server: "Je hebt de nieuwste versie", of een knop
Bijwerken. Nieuwe bestanden komen pas aan het eind op hun plek en oude verdwijnen daarna, zodat niemand een halve
versie laadt; `config.php` en een eventuele `liquidate-data/` blijven altijd staan. Instelbaar: `DEPLOY_HOST`
(standaard `game.rockadrop.com`), `DEPLOY_PATH` (`/srv/liquidate/site`), `DEPLOY_URL` (`https://liquidate.titho.nl`;
`DEPLOY_URL=` slaat de health check over) en `SKIP_BUILD=1` (dist/ uploaden zoals hij is, zonder nieuw versienummer).

De health check moet zeggen: `"ok":true`, `"database":true`, `"mail":"smtp"` en `"push":"webpush"`. Het script zet
er `goed` of `LET OP` bij, en de `hint` van api.php zegt wat er nog mist.

Daarna:

- **Het hele protocol nalopen**: `npm run flow -- https://liquidate.titho.nl/api.php <beheerwachtwoord>`. Let op: dat
  maakt testspelers en testpotjes in de **echte** database. Haal ze daarna weg op admin.html (*Potjes* en *Spelers*,
  *Verwijderen*), of doe het vóór er echte spelers zijn.
- **Beheer**: open https://liquidate.titho.nl/admin.html, log in met `LIQUIDATE_ADMIN_PASSWORD`, en kijk op *Server*:
  mail `smtp`, push `webpush`, VAPID-sleutels `ja`, geen waarschuwingen. Stuur bij *E-mail testen* een testmail naar
  jezelf; je ziet het hele gesprek met de mailserver, dus ook waar het misgaat.
- **Spelen**: een potje in twee browsers (of op je telefoon), meldingen aan, en kijk of de beurtmelding komt.

## 5. Beheer

- **Logs**: `journalctl -u caddy` (webserver, certificaten), `/srv/liquidate/logs/php-error.log` (PHP-fouten van
  api.php), `journalctl -u game-backup@liquidate` (backups).
- **Backups** staan elke nacht rond 03:30 in `/srv/liquidate/backups/liquidate-JJJJ-MM-DD.sqlite.gz` en blijven 14
  dagen. Nu meteen een maken: `ssh -t game.rockadrop.com sudo systemctl start game-backup@liquidate`. Een kopie naar
  je Mac (de backups staan op dezelfde server):

  ```bash
  rsync -a game.rockadrop.com:/srv/liquidate/backups/ ~/Backups/liquidate/
  ```

  De automatische backups van TransIP (een optie bij de VPS) bewaren de hele server ergens anders.
- **Backup terugzetten** (PHP-FPM ligt dan even stil, ook voor Rockadrop):

  ```bash
  ssh -t game.rockadrop.com
  gunzip -c /srv/liquidate/backups/liquidate-2026-10-03.sqlite.gz > /tmp/liquidate.sqlite
  sudo systemctl stop php8.5-fpm
  sudo rm -f /srv/liquidate/data/liquidate.sqlite-wal /srv/liquidate/data/liquidate.sqlite-shm
  sudo install -o liquidate -g liquidate -m 644 /tmp/liquidate.sqlite /srv/liquidate/data/liquidate.sqlite
  sudo systemctl start php8.5-fpm
  rm /tmp/liquidate.sqlite
  ```

- **Verhuizen naar een andere server**: richt die in met `setup-server.sh` (zie de kop van dat script), draai
  `sudo add-game liquidate liquidate.titho.nl`, zet `config.php` en **dezelfde** `vapid-private.pem` terug, en kopieer
  `/srv/liquidate/data/liquidate.sqlite` (plus `-wal`) terwijl PHP-FPM op de oude server stilligt (of neem de backup
  van die nacht); zet hem neer zoals hierboven bij *terugzetten*. Zet daarna het A-record om en `npm run deploy` met
  `DEPLOY_HOST=<nieuwe server>`.
- **Aantal PHP-processen**: `add-game` kiest er 8 tot 32 naar het geheugen van de server. Zelf kiezen:
  `sudo CHILDREN=48 add-game liquidate liquidate.titho.nl`.
- **Wachtwoord van de beheerpagina vergeten?** Het staat in `config.php` (`LIQUIDATE_ADMIN_PASSWORD`).
