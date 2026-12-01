# Liquidate

Een bordspel voor 2–6 spelers naar het klassieke **Acquire** (Sid Sackson, 1964): leg tegels op een stadsplattegrond,
sticht bedrijven, koop aandelen en sluit fusies. Gemaakt om **samen online te spelen in je eigen tempo**: een potje mag
dagen duren, je krijgt een pushmelding of mail als je aan zet bent, en je speelt op je telefoon en je laptop verder
met hetzelfde potje. Tegen de computer kan ook, zonder internet.

Live (zodra het uitgerold is): **https://liquidate.titho.nl**

De opzet volgt [ARCHITECTUUR.md](ARCHITECTUUR.md): dezelfde infrastructuur als Rockadrop (web + PHP/SQLite met polling,
één VPS met Caddy en een eigen gebruiker per spel, beheerpagina, taalbestanden, identiteit zonder accounts), maar het spel
zelf is een beurtspel waarin de server de scheidsrechter is.

## Het spel

- Bord van 12 × 9 kavels (1A t/m 12I). Iedereen begint met **€ 6.000** en **6 tegels**; wie de tegel het dichtst bij 1A
  trekt, begint.
- Je beurt: **leg een tegel**, **koop tot drie aandelen**, pak een nieuwe tegel (gaat vanzelf).
- Een tegel naast een los gebouw sticht een bedrijf (jij kiest welk, één aandeel gratis). De zeven bedrijven:
  **idirect** en **JobQ** (basis), **Buro Eigenwijs**, **Yournalist** en **Keydesign** (midden), **Linku** en **Notizy**
  (top). Per potje kun je ook met de **klassieke bedrijven** spelen: **Luxor** en **Airport** (basis), **Festival**,
  **Oriental** en **Prestige** (midden), **Imperial** en **Continental** (top); alleen namen en kleuren verschillen.
  Namen, kleuren en prijsklassen staan in [`src/config.ts`](src/config.ts).
- Raakt een tegel twee of meer bedrijven, dan neemt het grootste de andere over (even groot: de legger kiest). Per
  overgenomen bedrijf krijgen de grootste en tweede aandeelhouder een bonus (10× en 5× de koers; gelijk = delen,
  afgerond op € 100 naar boven), en daarna kiest iedereen vanaf de legger: verkopen, ruilen 2 voor 1 of houden.
- Een bedrijf van 11+ is **veilig**. Een tegel die een achtste bedrijf zou stichten kan (nog) niet; een tegel die twee
  veilige bedrijven zou verbinden is **dood** en wordt aan het eind van je beurt vanzelf ingeruild.
- Einde: wie aan zet is mag stoppen zodra een bedrijf 41+ is of alle bedrijven veilig zijn. Dan alle bonussen, alle
  aandelen verkocht; meeste geld wint. Opgeven kan altijd (je wordt laatste en het potje stopt voor iedereen). Kan
  niemand meer een tegel leggen, dan eindigt het spel vanzelf.
- **Met z'n tweeën** (instelbaar per potje, standaard aan): de beurs is een derde aandeelhouder met 1–12 willekeurige
  aandelen bij elke bonus; wat de beurs wint blijft in de bank (de klassieke tweespelersregel).

De regels staan ook in het spel (Spelregels, met de koerstabel) en in de taalbestanden (`rules.*`).

## Zo zit het in elkaar

```
lang/nl.json, en.json   alle teksten (ook de mails en pushes van de server)
src/config.ts           bord, regels, de zeven bedrijven, koersen
src/core/               de regels zonder DOM: rng (mulberry32), board (classify, absorb), engine (newGame/apply/viewFor), bot
src/net/                protocol.ts (het contract met de server), client, identity (token, naam, e-mailcode), names, push, stats
src/game/host.ts        één potje voor de schermen: OnlineGame (server, polling) of LocalGame (tegen de computer, lokaal)
src/ui/                 schermen in de DOM: home, lobby, game (bord, hand, actiepaneel, zijpanelen), settings, rules
php/rules.php           de regels in PHP: een regel-voor-regel port van src/core (npm run parity bewaakt dat)
php/api.php             de hele server: potjes, namen, e-mailcodes, web push, mail, beheer, statistieken
public/                 admin.html/js/css (beheer), privacy.html, iconen, manifest
scripts/                lang-check, sim, parity, flow (e2e), vapid, sw.template.js, deploy.sh, icon/
deploy/                 setup-server.sh, add-game.sh, add-site.sh + runbook (README.md)
```

- **De server is de scheidsrechter.** Anders dan bij een realtime spel moet hier informatie geheim blijven (ieders tegels,
  de trekstapel), dus de server houdt het hele potje bij en speelt elke actie door de regels (`php/rules.php`). Spelers
  krijgen alleen `viewFor(state, stoel)`: het bord, geld en aandelen van iedereen, en alleen hun eigen tegels.
- **Eén regelset, twee talen.** `src/core/engine.ts` is de bron van de waarheid; de PHP-versie is een port, en
  `npm run parity` speelt honderden botpotjes door beide en vergelijkt elke toestand en elke weigering. De browser
  gebruikt dezelfde TypeScript voor het spel tegen de computer en om te laten zien wat een tegel doet.
- **Polling, geen sockets.** Een open potje vraagt elke ~3 s of er een nieuwere versie is (`{ t: 'game', id, v }`, meestal
  `{ same: true }`), het startscherm elke 15 s de lijst. Een verborgen tabblad pollt niet; pushmeldingen (Web Push met
  VAPID) en mails doen de rest. Een actie stuurt het aantal gespeelde zetten mee (`n`), zodat een dubbel verzoek of een
  achterhaalde toestand nooit twee keer telt (`stale`).
- **Geen accounts.** Elk apparaat heeft een geheim token; de server bewaart alleen een hash. De eerste die een naam
  gebruikt, heeft hem. Met een e-mailcode koppel je een tweede apparaat aan dezelfde speler.
- **Meldingen.** Aan zet: een push (en, als je dat aanzet en een e-mailadres hebt, hooguit één mail per potje tot je het
  weer opent). Niet als je het potje op dat moment open hebt. Verder: uitnodigingen, iemand doet mee, het potje begint,
  chatberichten (hooguit één per 5 minuten), herinneringen ("Herinner"), einde.
- **Offline**: een service worker (`scripts/sw.template.js`) cachet de hele build; tegen de computer werkt zonder
  internet, het potje staat in `localStorage`.

## Ontwikkelen

```bash
npm install
npm run dev
```

Dat start Vite (http://localhost:5173) en `php -S` op poort 8797 met `php/api.php`; Vite stuurt `/api.php` door. De
PHP-server logt geen verzoeken (`-q`), alleen waarschuwingen en fouten. De
database komt in `php/liquidate-data/` (staat niet in git); mails en pushes worden daar alleen in `mail.log` en
`push.log` geschreven. Online testen in je eentje: twee browsers (of een privévenster), allebei met een eigen naam.

| Commando | Wat |
| --- | --- |
| `npm run dev` | Vite + PHP-server, zie hierboven |
| `npm run build` | typecheck + taalcontrole + Vite-build naar `dist/` (met `api.php`, `rules.php`, `lang/` en `sw.js`) |
| `npm test` | de spelregels, geval voor geval (`scripts/test/*.test.ts`, met `node:test`) |
| `npm run sim [potjes] [spelers]` | botpotjes met controles na elke actie (aandelen, geld, tegels, bedrijven aaneengesloten) |
| `npm run parity [potjes]` | TypeScript-regels tegen PHP-regels: elke toestand, weigering en view moet gelijk zijn |
| `npm run flow [-- url wachtwoord]` | loopt het hele protocol na tegen een draaiende `api.php` (twee/drie nepspelers spelen een potje uit) |
| `npm run push:check` | controleert de Web Push-versleuteling (PHP versleutelt, Node ontsleutelt) |
| `npm run lang:check` | beide talen dezelfde sleutels en placeholders, elke foutcode een tekst, elke sleutel van `api.php` bestaat |
| `npm run vapid` | maakt de sleutels voor pushmeldingen (`secrets/vapid-private.pem` + regels voor `config.php`) |
| `npm run deploy` | nieuw versienummer, bouwen en uploaden naar de VPS, zie [deploy/README.md](deploy/README.md) |

Iconen: `scripts/icon/render.sh` tekent `scripts/icon/icon.html` met headless Chrome naar `public/*.png`.

## Hosten

Op dezelfde VPS als Rockadrop (game.rockadrop.com, Caddy + PHP 8.5-FPM), als eigen spel `liquidate` met eigen
Linux-gebruiker, database en backups. Stap voor stap: [deploy/README.md](deploy/README.md). In het kort:

```bash
ssh -t game.rockadrop.com 'sudo add-game liquidate liquidate.titho.nl'
npm run deploy
```

Geheimen (beheerwachtwoord, SMTP, VAPID-sleutel) staan alleen in `config.php` op de server; `npm run deploy` laat dat
bestand en de database staan. Beheer: https://liquidate.titho.nl/admin.html.

## Wat (nog) niet

- **Native apps**: bewust eerst een installeerbare web-app (op een iPhone werken pushmeldingen zodra Liquidate op het
  beginscherm staat). `src/core` heeft geen DOM en het protocol staat in één bestand, zodat iOS/Android later een port
  kunnen worden zoals bij Rockadrop.
- Geen Node-tweeling van de server en geen willekeurige tegenstanders: je speelt met mensen die je uitnodigt (code,
  link, of "speel opnieuw tegen").
