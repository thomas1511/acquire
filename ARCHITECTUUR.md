# Architectuur van Liquidate

Liquidate volgt de blauwdruk van Rockadrop (`~/Projects/ballfuse/ARCHITECTUUR.md`): web als eerste platform,
multiplayer via PHP + SQLite met HTTP-polling, één VPS voor meerdere spellen met een eigen Linux-gebruiker per spel,
een beheerpagina, één tekstbestand per taal en uitrollen met één commando. Alleen de infrastructuur komt van Rockadrop;
het spel, de vormgeving en de interface zijn nieuw. Dit document beschrijft hoe dat hier is uitgewerkt en waar en
waarom het afwijkt.

## In één oogopslag

```
                 lang/nl.json + lang/en.json  (alle teksten; ook api.php leest ze voor mails en pushes)
                                      │
   ┌──────────────────────────────────┴──────────────────────────────────┐
   │ Web (PWA): Vite + TypeScript, DOM, geen framework                   │  iPhone-app (ios/): dezelfde build in een
   │ src/core = de regels (bron van de waarheid), ook voor tegen de computer│  webview + vliegtuigmodus (hoofdstuk 3)
   └──────────────────────────────────┬──────────────────────────────────┘
                                      │  HTTP-polling met JSON: open potje ~3 s, lijst 15 s, verborgen tabblad niets
                                      ▼
        liquidate.titho.nl  (dezelfde TransIP-VPS als game.rockadrop.com: Caddy → PHP-FPM, gebruiker `liquidate`)
        /srv/liquidate/site = dist/ (index.html, assets/, sw.js, api.php, rules.php, lang/) + config.php met geheimen
        /srv/liquidate/data = liquidate.sqlite (WAL), mail.log/push.log alleen in ontwikkeling
                                      │
                   SMTP (TransIP-mailbox) · Web Push (VAPID, rechtstreeks naar Google/Mozilla/Apple)
```

## De keuze die alles bepaalt: de server is de scheidsrechter

Rockadrop laat elke speler zijn eigen bord simuleren; de server is daar doorgeefluik. Dat kan hier niet: Liquidate heeft
**geheime informatie** (ieders tegels en de trekstapel) en is een **beurtspel**. Dus:

- De server bewaart het hele potje (`games.state`, JSON van de `State` uit `src/core/engine.ts`) en speelt elke actie door
  de regels. Spelers krijgen alleen `viewFor(state, stoel)`: alles behalve de stapel, de seed en andermans tegels.
- **Determinisme**: `newGame(seed, spelers, opties)` deelt een potje uit een seed (mulberry32, `src/core/rng.ts`, met de
  toestand als unsigned 32-bit getal); `apply(state, stoel, actie)` is een pure functie. Dezelfde seed en dezelfde
  acties geven overal dezelfde toestand. De seed blijft op de server.
- **Twee implementaties, één waarheid**: `src/core/engine.ts` is de bron; `php/rules.php` is een regel-voor-regel port
  (functies met voorvoegsel `lq`). `npm run parity` speelt honderden botpotjes in TypeScript, laat PHP alles naspelen en
  vergelijkt elke toestand, elke geweigerde actie (met foutcode) en views. Dat is hetzelfde pariteitspatroon als
  Rockadrop gebruikt voor Swift en Kotlin, hier tussen TypeScript en PHP.
- De browser gebruikt dezelfde TypeScript voor het spel **tegen de computer** (lokaal, offline, in `localStorage`) en om
  online te laten zien wat een tegel zou doen (stichten, groeien, fusie, geblokkeerd, dood).

Gevolg: polling kan traag (een beurt duurt seconden tot dagen), elke poll is een kleine leesactie, en de server hoeft
geen snapshots of aanvallen te begrenzen: alles wat binnenkomt is een actie die de regels accepteren of weigeren.

## Repo-indeling

```
lang/                 nl.json, en.json: platte sleutels; gedeeld door de web-app en api.php (en later de apps)
src/
  config.ts           bord (12×9), regels (startgeld, handgrootte, 25 aandelen, veilig 11, einde 41), de 7 bedrijven (twee sets: Liquidate en klassiek), koersen
  core/               rng, board (buren, classify, absorb), engine (state machine + viewFor), bot (ziet alleen een view)
  game/host.ts        GameHost: OnlineGame (polling, acties naar de server) en LocalGame (regels + bots in de browser)
  game/pair.ts        PairGame: twee telefoons zonder server (vliegtuigmodus), elk speelt het potje na
  net/                protocol.ts (het contract), client.ts, identity.ts, names.ts, push.ts, stats.ts, peer.ts (telefoons in de buurt)
  ui/                 dom.ts (h(), iconen, dialogen, toasts, splash), app (router), home, lobby, table (verder met een echt spel), game, board, buildings, scenery, portrait, cinematic, finale (opening en slotbel), fx (effecten), sound, panels, side, describe, settings, rules, valuecard (waardekaart), pair (vliegtuigmodus)
  i18n.ts, prefs.ts   teksten (tr/trList, geld, tijd) en localStorage die nooit gooit (voorvoegsel lq.)
php/rules.php         de regels in PHP (port van src/core)
php/api.php           de hele server in één bestand
public/               admin.html/js/css, privacy.html, favicon, iconen, manifest
ios/                  de iPhone-app: Liquidate.xcodeproj, Liquidate/ (Swift), web/ (de build, door npm run ios:web)
scripts/              deploy.sh, ios-web.sh, lang-check.ts, sim.ts, parity.ts/.php, flow.ts, webpush-check.ts, vapid.mjs, sw.template.js, icon/, test/
deploy/               setup-server.sh, add-game.sh, add-site.sh (zoals Rockadrop) + runbook
```

## 1. De webclient

- Vite + TypeScript, geen framework; `base: './'`. Twee Vite-plugins: één kopieert `php/api.php`, `php/rules.php` en
  `lang/` naar `dist/` (de build is in zijn geheel uploadbaar), één schrijft `dist/sw.js` uit `scripts/sw.template.js`
  met de bestandslijst en een hash als versie.
- **Geen canvas-gameloop**: een tegelbord is een DOM-raster (108 knoppen, toegankelijk, scherp op elk scherm) met in
  elke knop een SVG-gebouw (`src/ui/buildings.ts`, kleuren uit CSS). Animaties met CSS: een nieuw gebouw rijst uit zijn
  kavel, een gesticht of overgenomen bedrijf kleurt golfsgewijs vanaf de gelegde tegel (vertraging per veld = afstand ×
  60 ms, `src/ui/board.ts`).
- Schermen zijn functies die een element en een `destroy()` teruggeven; een hash-router (`#/`, `#/game/12`, `#/local`,
  `#/rules`, `#/settings`). Links van buiten: `?join=CODE` (uitnodiging) en `?game=12` (push of mail).
- **Twee sets bedrijven**: per potje kiest de maker de eigen bedrijven (idirect … Notizy) of de klassieke (Luxor,
  Airport, Festival, Oriental, Prestige, Imperial, Continental), als `options.companies` (`'liquidate'`/`'classic'`; oude
  potjes hebben niets en zijn `liquidate`). De regels kennen alleen indexen 0–6 en hun prijsklasse (`TIER_OF`, in elke set
  gelijk), dus engine, bot en `rules.php` merken niets; de server bewaart de keuze alleen en gebruikt hem voor de naam in
  een push. In de browser is `CHAINS` een live binding: de router zet de eigen set, het spelscherm die van zijn potje
  (`useCompanies`), en wat een ander potje toont (lijstje, ticker) gebruikt `withCompanies`. Het logo houdt altijd de eigen kleuren.
- Vormgeving: een beursvloer boven een stadsblok. Het bord is een stadsblok (betonnen kavels tussen straten van asfalt), isometrisch van de hoek
  gezien: een ruit met A1 bovenaan, 12 naar rechtsonder en I naar linksonder, en gebouwen met twee gevels en een dak.
  Elk bedrijf heeft een eigen gebouw (winkel, kantoor, puntdak, koepel, schuin dak, glazen toren, trappentoren) en een
  letter op de gevel, zodat ze ook zonder kleurenzicht te onderscheiden zijn; buren van hetzelfde bedrijf staan op één
  kavel en zijn geschakeld (muren tot aan de kavelgrens, torens op een gedeelde onderbouw), dus een bedrijf is één blok.
  Goedkope bedrijven bouwen laag, dure hoog, en het hoofdkantoor groeit mee en krijgt een vlag. Geen kavel verdwijnt
  achter een gebouw: staat er direct achter een gebouw (de kavel erboven, links ervan of schuin erachter) nog een lege
  kavel, dan blijft het laag (één verdieping); pas als die bebouwd zijn mag het hoger, tot net onder de naam van de
  eerstvolgende lege kavel verder naar achteren (`room` in board.ts). Zo groeit de stad mee met het bord. Je eigen
  tegels hebben een naamlabel boven de gebouwen, en de gekozen tegel toont een doorzichtig voorbeeld van wat er komt.
  Met de knop rechtsboven op het bord (of V) draait het bord in een halve seconde naar een **bovenaanzicht**: het
  platte 12 × 9-raster waarin elke kavel de kleur en letter van zijn bedrijf heeft (het hoofdkantoor ook de grootte);
  de keuze wordt onthouden (`lq.view`). De interface is strak en zakelijk: rustige neutrale vlakken, zodat de kleuren
  van de bedrijven het spel dragen; één signaalkleur (amber) voor wat je aandacht vraagt (jouw beurt, je tegels, een
  keuze) en inkt voor acties. Kaarten hebben bijna haakse hoeken met in elke hoek een strakke lijn die langs de randen
  uitvloeit (achtergrondlagen, `--corner`/`--reach`); wat je aandacht vraagt krijgt amberen hoeken en een gloed vanuit de
  hoek, en scheidingslijnen vloeien aan de uiteinden uit. Gebouwen hebben randen in een donkere tint van hun eigen kleur
  in plaats van zwarte inktlijnen. Je tegels liggen in een bak, de beurs is een lijst waarin elke rij begint met een lijn
  in de kleur van het bedrijf en de prijsklasse als signaalstreepjes staat, de spelers staan met hun geld bovenin
  (bedragen tellen op en af), en grote
  momenten (fusie, nieuw bedrijf, winst, online ook jouw beurt) krijgen een band die als bij een uitzending over het
  scherm schuift. Het startscherm opent met de stad bij nacht (verlichte ramen) en een koersticker met de koersen uit
  het potje dat er nu toe doet (jouw beurt, anders het laatste, anders de startkoersen). Letters: Archivo (titels strak
  en vet, labels in kleine kapitalen, bedragen smal met vaste cijferbreedte als een ticker) en Instrument Sans (lopende
  tekst), allebei meegebundeld (offline). Licht is dag, donker is nacht (verlichte ramen); dat volgt het apparaat.
- **Wie er aan zet is**: de bovenbalk is één console: terug en het potje links, de spelers als kolommen van een
  scorebord in het midden, het menu rechts. Wie aan zet is krijgt een amberen lijn bovenaan zijn kolom; eronder loopt
  over de volle breedte een beurtstrook ("Bram is aan zet · Koopt aandelen.") die omklapt als de beurt wisselt; denkt
  een ander na, dan loopt er een lichtje onder zijn naam. Ben jij aan
  zet, dan gloeien bord en tegelbak amber en springen je tegels op; op een telefoon scrolt het scherm terug naar het bord.
- **Effecten** (`src/ui/fx.ts`, Web Animations in één vaste laag): de gelegde tegel vliegt van de speler (of uit je rek)
  naar het bord en het gebouw rijst pas op als hij landt, munten vliegen naar wie betaald wordt, geld en aandelen zweven
  bij de spelers, de beurs licht op bij een bedrijf dat groeit, een fusie schudt het bord, een nieuw bedrijf en winst
  krijgen confetti. Bij "minder beweging" (systeeminstelling) vervalt dat allemaal. **Geluid** (`src/ui/sound.ts`): kleine
  geluidjes met Web Audio, zonder bestanden; aan/uit in het menu en bij Instellingen (`lq.sound`).
- **Orderbon** (`src/ui/trade.ts`): koopt, verkoopt, ruilt of houdt een ander aandelen (ook bij een fusie), dan schuift
  onder zijn kolom in de bovenbalk een donkere orderbon uit de console ("Order uitgevoerd"): per bedrijf een regel die
  wordt ingetikt (Koop/Verkoop/Ruil/Behoud, aantal × koers, bedrag) met de aandelenbewijzen ernaast (gevuld: nu van hem;
  hol: verkocht), en het saldo telt op. Daarna schuift de bon terug en telt zijn geld. Zolang de bon er staat, wisselt de
  beurt bovenin nog niet (`turnShown` in game.ts): de beurtstrook, wie aan zet is en "Jij bent aan zet!" komen erna. Na
  een scène, één bon tegelijk (`moment()`); tikken legt hem weg. Tegen de computer korter, en de computer wacht. Bij
  "minder beweging" alleen in- en uitfaden.
- **Jouw aandelen** (`portfolioPanel` in `src/ui/side.ts`): onder het bord ligt je bureau: je tegelbak en ernaast (als de
  kolom breed genoeg is, een container query op `.play`) of eronder je aandelen, met bovenaan hun totale waarde. Per
  bedrijf een regel in zijn kleur: letter en naam, het aantal groot, en of je nu een bonus zou krijgen (Grootste,
  Gedeeld 1e, Tweede, Gedeeld 2e, Geen bonus; `rankOf`, zonder de beurs die pas bij de uitbetaling trekt) en de waarde.
  Is er ruimte, dan staan de regels in twee kolommen met korte labels ("1e", "=2e"). Op een telefoon staat het blok na
  "wat nu", zodat tegel kiezen en bevestigen bij elkaar blijven. Verandert je aantal, dan licht de regel op.
- **Waardekaart** (`src/ui/valuecard.ts`): altijd op te roepen met de knop met het grafiekje in de bovenbalk, met W of
  onder de beurslijst; ook in de lobby (dan zonder bedrijven). Opgebouwd als de kaart van het klassieke spel: een rij per
  koers (€ 200 tot € 1.200), per prijsklasse een kolom met de groottes die die koers geven, rechts de bonus voor de
  grootste en de tweede aandeelhouder (op een telefoon onder elkaar). Elk gesticht bedrijf staat als marker met zijn
  grootte in zijn cel; rijen met een bedrijf zijn in inkt, de rest gedempt. Tik je een bedrijf aan (marker, letter in de
  kop of de lijst), dan toont zijn kolom per hogere rij hoeveel gebouwen er nog bij moeten (gestippeld, "+4"). Onder de
  kaart per bedrijf de volgende stap (koers nu → koers erna, "nog 4 tot 11"). De kaart volgt het potje zolang hij open
  is (`refresh()` bij elke wijziging): markers glijden naar hun nieuwe rij. De spelregels tonen dezelfde kaart zonder
  markers.
- **Investeerders** (`src/ui/portrait.ts`): elke speler is een getekende investeerder in de stijl van een game-cutscene
  (buste, driekwart naar links, licht van links zoals de gebouwen: fijne inktlijnen, harde celschaduwen, arcering): man of
  vrouw, leeftijd, huid, kapsel, stoppels of baard, (zonne)bril, pak met das of open boord, sieraden. Gekozen uit een hash
  van de naam, dus overal en op elk apparaat dezelfde. De hele buste staat op de voorgrond van een scène; het hoofd in een
  afgerond vierkant kader bij de spelers bovenin, in de beurtstrook, het spelerspaneel, de lobby en de eindstand.
- **Scènes** (`src/ui/cinematic.ts`, `src/ui/finale.ts`): stichten en fusies krijgen een filmscène die elke speler ziet, als een game-cutscene:
  zwarte balken, een studioband (ruitjespapier, de kleur van het bedrijf als lijn bovenaan) met de titel ("Bedrijf
  opgericht!" / "Fusie!"), het gebouw van het bedrijf dat uit
  de grond verrijst, de naam, en de investeerder op de voorgrond (oprichter of dealmaker). De gebouwen
  (`src/ui/scenery.ts`) zijn getekend in tweepuntsperspectief met een lage camera: dozen en prisma's in 3D, geprojecteerd
  en van ver naar dichtbij geschilderd, in de kleur van het bedrijf (CSS). Bij een fusie botsen de gebouwen en vliegen de bonussen als munten naar de spelers.
  Tikken slaat over. De spelers en de beurtstrook blijven zichtbaar; de computer wacht (`LocalGame.hold`), en grote momenten
  komen na elkaar (`moment()` in `dom.ts`).
  Verder: bij een fusie van drie of vier bedrijven krijgt elk volgend overgenomen bedrijf een korte overnamescène (met zijn
  bonussen); een bedrijf dat veilig wordt (11+) krijgt hoeklijnen die zich om het gebouw sluiten en een zegel "Veilig";
  komt het einde binnen bereik (41+ of alles veilig) dan luidt een bel ("Eindspel"). De opening (`finale.ts`, één keer per
  potje per apparaat, in de eerste ronde): de spelers naast elkaar, de getrokken tegels draaien om, wie het dichtst bij 1A
  zit begint. De slotbel: per bedrijf (klein naar groot) landen eerst de bonussen en dan de verkochte aandelen in de
  kolommen van de spelers; elke kolom is een staaf die per bedrijf met een blok in zijn kleur groeit, het bedrag telt mee
  (ook bovenin), daarna de plaatsen en schuiven de kolommen op volgorde. Eerste tik spoelt door naar de eindstand, de
  tweede sluit. Een online potje dat eindigde terwijl je weg was, speelt de slotbel één keer af als je het opent.
- **Offline**: de service worker cachet de build (pagina eerst van het netwerk, 4 s; bestanden met hash eerst uit de
  cache; `.php` nooit) en toont pushmeldingen. Staat het potje open in een venster met focus, dan geen melding maar een
  toast in de pagina. Behalve in Safari (en elke browser op een iPhone): die ziet een push zonder melding als "silent
  push" en schrapt het abonnement na drie keer, dus daar komt de melding er altijd, naast de toast.

## 2. Multiplayer

### Het protocol (`src/net/protocol.ts`)

Elk verzoek is `POST api.php` met `{ t, token, … }`. Geen `pid`, inbox of `ack` zoals bij Rockadrop: een beurtspel heeft
genoeg aan een versie per potje.

| Verzoek | Antwoord |
| --- | --- |
| `games` | `GamesAnswer`: je potjes (nieuwste wijziging eerst), naam, e-mail, mailvoorkeur, `pid`, recente tegenstanders, VAPID-sleutel |
| `create { max, options, invite? }`, `join { code }`, `leave`, `options`, `start` | `{ game: GameDetail }` |
| `game { id, v }` | `{ game }`, of `{ same: true }` als de versie niet veranderde |
| `act { id, n, action }` | `{ game }`; `n` = het aantal zetten dat je zag (anders `stale`); een geweigerde actie geeft `{ error, code, game }` |
| `chat`, `nudge`, `rematch` | `{ game }` / `{ ok, sent }` |
| `import { id, board?, first?, order? }`, `setup { id, hand, cash, shares }` | `{ game }`: een lobby die verdergaat vanaf een echt bord (zie hieronder) |
| `scan { id, kind, image }` | `{ board }` of `{ hand, notes, shares }`: wat een foto laat zien (alleen met een Anthropic-sleutel) |
| `push { sub }`, `notify { mail }` | `{ ok }` |
| `claim`, `mail`, `verify`, `unmail`, `delete` | zoals Rockadrop (naam claimen, e-mailcode, verwijderen) |
| `visit`, `local` | statistieken |
| `admin { password, action, … }` | de beheerpagina |

Fouten hebben een `code` (`ERROR_CODES`, met daarin de foutcodes van de regels); de app toont `tr('error.<code>')`.
Nieuwe velden zijn altijd optioneel.

- **Niets dubbel**: een actie bevat `n`; komt hetzelfde verzoek twee keer binnen, dan is de tweede `stale` (of de fase
  klopt niet meer). Een geweigerde actie verandert niets (alle controles vóór de eerste wijziging, in beide talen).
- **Tempo**: open en zichtbaar potje elke 3 s (lobby 2,5 s), startscherm 15 s, verborgen tabblad niets; bij terugkomst
  (focus, zichtbaar) meteen. Pushmeldingen en mails vangen de rest op.

### Kamers, uitnodigen en meldingen

- Een potje begint als **lobby** met een code van 5 tekens (`CODE_CHARS`, geen 0/O/1/I) en een link `?join=CODE`. De maker
  kiest 2–6 spelers en de beursregel, en start (minstens twee). Spelers die je eerder trof kun je direct uitnodigen
  (`invite` met hun publieke `pid`); **rematch** maakt een lobby met dezelfde spelers die vanzelf start als iedereen ja
  zegt.
- **"Kijkt mee"**: wie het potje in de laatste ~12 s pollde, krijgt geen push of mail voor dat potje.
- **Alleen voor spelers**: `game` geeft een potje alleen aan wie een stoel heeft (ook uitgenodigd). Potjes hebben
  oplopende nummers; zo kan niemand door te raden lobby's (met hun code) vinden. Meedoen gaat met de code of link.
- **Aan zet**: push naar al je apparaten (`Topic` per potje, dus een nieuwere vervangt een oudere die nog niet bezorgd
  is); plus hooguit één mail per potje tot je het weer opent (als je mails aanzette en een adres hebt).
- Verder: uitnodiging, iemand doet mee, het potje begint, chat (hooguit één push per 5 minuten), herinnering
  (`nudge`, één per 6 uur per potje), einde.

### Verder met een echt spel

Wie met het bordspel aan tafel zit, kan digitaal verdergaan. In de lobby zet de maker het bord over (`import`): 108
vakjes zoals `View.board`, waarbij elke groep aanliggende tegels één hotel is of (nog) geen. Daarna voert elke speler in
wat er voor hem ligt (`setup`: tegels, geld in biljetten, aandelen per hotel); de anderen zien alleen wie klaar is en
hoeveel aandelen er per hotel nog over zijn. De maker zet de spelers in de volgorde van de tafel (`order`) en kiest wie
aan zet is (`first`). `start` bouwt het potje dan met `importGame(seed, opties, setup)` in plaats van `newGame`: het
bord en ieders bezit zoals ingevoerd, de trekstapel is elke andere tegel, geschud uit de seed, en het logboek begint
met `{ k: 'import' }`. `checkSetup` weigert wat niet kan (een hotel op twee plekken, een tegel twee keer, meer dan 25
aandelen van één hotel); TypeScript en PHP delen ook dit (`npm run parity` speelt zulke potjes en legt een lijst
onmogelijke tafels aan beide voor).

**Foto's** zijn een hulpmiddel, geen waarheid. Heeft de server een Anthropic-sleutel (`LIQUIDATE_ANTHROPIC_KEY`), dan
toont de lobby een fotoknop (`GameDetail.scan`): de app verkleint de foto, `scan` stuurt hem met één verzoek naar de
Messages API (curl, geen SDK: de server heeft geen bibliotheken, net als bij Web Push) en vraagt een antwoord volgens
een JSON-schema (labels van de vakjes met een tegel, per hotelmarker één tegel; of iemands tegels, biljetten en
aandelen). De server maakt daar altijd een mogelijk bord van (`scanBoard`) en slaat niets op: de speler ziet het
resultaat in dezelfde editor als bij handmatig invoeren en verbetert wat niet klopt. Zonder sleutel bestaat de knop
niet en voert iedereen alles met de hand in. Schermen: `src/ui/table.ts`.

## 3. Vliegtuigmodus: twee iPhones zonder netwerk

In een vliegtuig is er geen server om scheidsrechter te zijn. Een browser kan zonder netwerk ook geen andere telefoon
bereiken (geen bluetooth op een iPhone, en WebRTC heeft een gedeeld netwerk nodig). Daarom is er een iPhone-app
(`ios/`): dezelfde webbuild in een webview, plus het ene dat alleen een echte app kan: **Multipeer Connectivity**, de
techniek achter AirDrop. Die werkt met wifi en bluetooth aan en verder niets.

### Geen scheidsrechter, wel dezelfde regels

Beide telefoons bewaren hetzelfde `PairSave` (`src/game/pair.ts`): de seed waaruit het potje gedeeld is en elke zet
tot nu toe. De regels zijn deterministisch, dus beide spelen dezelfde zetten na tot dezelfde toestand en tonen elk
`viewFor(state, eigen stoel)`. Het spelscherm merkt geen verschil: `PairGame` is een derde `GameHost`.

- **Een zet**: de telefoon past hem toe, zet hem in zijn lijst en stuurt het **hele potje** (`{ t: 'game' }`, hooguit
  een paar KB). De ander neemt over wat hij nog niet had.
- **Weer in beeld**: hetzelfde bericht zodra de telefoons elkaar (opnieuw) zien. Een telefoon die sliep, of een app die
  dicht was, loopt zo vanzelf bij; een zet doen terwijl de ander weg is kan gewoon.
- **Samenvoegen** (`mergeMoves`): meestal is de ene lijst het begin van de andere. Ze verschillen alleen als iemand
  opgaf terwijl de telefoons elkaar niet zagen en de ander doorspeelde (opgeven is het enige dat buiten je beurt kan);
  dan eindigt de lijst bij het opgeven. Beide telefoons komen op hetzelfde uit, wie er ook `mine` is. Iets anders kan
  niet hetzelfde potje zijn: het potje staat dan vast (`apart`) en het spelscherm zegt dat.
- **Uitnodigen** (`src/ui/pair.ts`): beide openen "Vliegtuigmodus" en zien elkaar onder "In de buurt". De een tikt de
  ander aan (`invite` met een vers gedeeld potje), de ander zegt ja (`accept`), en pas dan bewaart de uitnodiger het
  potje en stuurt het terug (`game`). Zo bestaat een potje nooit op maar één telefoon doordat een bericht wegviel.
- **Dezelfde regels**: een potje draagt `PAIR_VERSION` (`src/game/pair.ts`) van de app die het deelde; een telefoon
  met een ander nummer weigert de uitnodiging (andere regels zouden de potjes uit elkaar laten lopen). Dat nummer is
  niet de versie van de build: het gaat alleen omhoog als de regels of de berichten veranderen, dus twee telefoons die
  een week na elkaar gebouwd zijn spelen gewoon samen. `scripts/test/pair-games.json` bewaart per nummer acht hele
  potjes met hun afloop; `npm test` speelt ze na en faalt als de regels van nu ze anders laten aflopen. Het is een
  vangnet, geen bewijs: een regel die in geen van die potjes voorkomt, merkt het niet.

**Wat het kost**: beide telefoons kennen de seed, dus de trekstapel en andermans tegels zitten in het geheugen van
elke telefoon. Het spel toont ze niet, maar een scheidsrechter is er niet. Prima voor twee mensen naast elkaar.

### Online verder: van de telefoons naar de server

Een vliegtuigpotje hoeft niet op de telefoons te blijven. Ga je uit elkaar, dan kiest een van de twee in het menu van
het potje **Online verder spelen** (`goOnline` in `src/ui/pair.ts`) en gaat het verder als gewoon online potje, met
de server als scheidsrechter.

- **`adopt`** (`adoptRequest` in `api.php`): de telefoon stuurt het potje zoals hij het heeft (id, seed, opties, alle
  zetten) en zijn stoel. De server speelt de zetten na met zijn eigen regels; klopt er een niet, of is het potje
  afgelopen, dan weigert hij (`pair_moves`).
- **De eerste telefoon** krijgt een lobby voor twee die alleen wacht (`games.pair` is het id van het vliegtuigpotje,
  `games.setup` bewaart `{ pair: { seed, moves, seat } }`). Er valt niets in te stellen.
- **De tweede telefoon** doet hetzelfde met hetzelfde potje: id en seed samen zijn wat alleen die twee telefoons
  weten, en gelden als toegangsbewijs. Hij krijgt de andere stoel en het potje gaat meteen verder. Zijn de telefoons
  nog bij elkaar, dan hoort de tweede het via de verbinding (`{ t: 'online' }`) en hoeft hij alleen ja te zeggen.
  Meedoen kan ook met de code van de lobby, bijvoorbeeld vanuit de PWA op een ander toestel.
- **Wie meer zetten heeft, wint**: speelde een telefoon nog door terwijl de ander al online ging, dan brengt hij zijn
  langere lijst mee, zolang die begint met wat de server al had.
- **Bij het begin** (`pairStart`): iedereen zit op de stoel van zijn telefoon, de zetten staan in `moves`, en omdat
  beide telefoons de seed kenden schudt de server de trekstapel opnieuw en krijgt de beurs een nieuwe koers. Vanaf
  hier is alles wat nog komt weer geheim; de tegels die je al had, kende de andere telefoon al.
- **Op de telefoon**: zolang de lobby wacht, is het potje daar niet meer te spelen (`lq.pair.online`); annuleer je de
  lobby, dan is het weer van de telefoons. Loopt het online, dan verdwijnt de kopie (`settlePair`).

Terug van de server naar de telefoons kan niet: de server geeft de seed en de stapel niet prijs.

### De verbinding (`src/net/peer.ts`)

`Peer` is wat het spel ziet: wie er in de buurt verbonden is, en JSON-berichten naar één van hen. Hoe die reizen is
een `Wire`, en die is verwisselbaar:

| Wire | Waar | Hoe |
| --- | --- | --- |
| `appWire` | de iPhone-app | `webkit.messageHandlers.lqPeer` ↔ `ios/Liquidate/PeerLink.swift` (Multipeer Connectivity) |
| `tabWire` | de dev-server, met `?peer=Naam` in het adres | BroadcastChannel tussen tabbladen; elk tabblad is een "telefoon" met eigen opslag |
| in het geheugen | `npm test` | `scripts/test/pair.test.ts`: lucht die je kunt doorknippen |

In een gewone browser is er geen link (`peerLink()` geeft `null`) en bestaan de knop en de route `#/pair` niet.
`Peer.hold()` houdt de radio aan zolang het venster of het potje open is, en laat hem los zodra niemand hem meer
vasthoudt.

`PeerLink.swift` is alleen de draad: elke telefoon die gestart is verbindt met elke andere in de buurt; wie met wie
speelt is aan de pagina. De Multipeer-naam is `<link-id>|<spelernaam>`; alleen de telefoon met het laagste id nodigt
uit (twee die elkaar tegelijk uitnodigen komen nergens). Is er een telefoon verbonden, dan stopt het zoeken (radio,
warmte). Gaat de app naar de achtergrond, dan laat hij netjes los (de ander ziet meteen een grijs bolletje) en begint
opnieuw als hij terugkomt.

Multipeer komt er niet altijd vanzelf: een uitnodiging raakt zoek, of een sessie blijft "bezig met verbinden". Zolang
er niemand verbonden is loopt daarom een wacht (`check`, elke 5 seconden): hij nodigt de telefoons die hij ziet
opnieuw uit, en begint na 4 tot 6 vruchteloze rondes helemaal opnieuw (nieuwe sessie, nieuwe zoektocht; het aantal is
willekeurig, zodat de twee telefoons dat niet tegelijk doen).

Wat de pagina verder van de telefoon hoort en vraagt, langs dezelfde brug:

- **Geen toestemming** (`trouble`): weigert iOS de toegang tot het lokale netwerk, dan start het zoeken niet (fout
  -72008). De pagina toont dan in plaats van "Zoeken…" wat er aan de hand is, met een knop naar Instellingen
  (`settings`). Dat wifi of bluetooth uit staat krijgt de app niet te horen; daarom zegt het venster na 10 seconden
  zonder resultaat wat je kunt nalopen.
- **Scherm aan** (`awake`): een telefoon op slot verliest de verbinding. Zolang het potje loopt en de ander verbonden
  is, blijft het scherm aan; uit te zetten in het menu van het potje (`lq.awake`).

### De app (`ios/`)

- `GameViewController.swift`: een `WKWebView` over het hele scherm. De pagina's komen uit de app zelf (`ios/web`, de
  build zonder server, service worker en beheerpagina) via het adres `liquidate://app/…`, dus de app start ook zonder
  netwerk. Andere links openen in Safari.
- De pagina merkt dat ze in de app draait (`inApp()` in `peer.ts`): de server is dan `https://liquidate.titho.nl/api.php`
  (CORS staat open), er is geen web push (geen service worker) en de versiekaart verwijst naar een app-update.
- Online spelen werkt in de app ook, maar de app is een eigen "apparaat" met een eigen token: koppel hem met de
  e-mailcode aan je speler. Meldingen voor online potjes blijven bij de PWA op het beginscherm.
- Bouwen en op een telefoon zetten: [ios/README.md](ios/README.md).

## 4. De server: `php/api.php`

Opgebouwd zoals die van Rockadrop: één bestand, `declare(strict_types=1)`, GET voor de health check, POST met een router
op `t`, CORS `*` (geen cookies), verzoeken tot 64 KB, `fail(status, message)`, uitzonderingen naar `error_log` met
voorvoegsel `liquidate:`. Werk na het antwoord (pushes, mails) na `fastcgi_finish_request()`.

- **Database**: SQLite in de datamap (`LIQUIDATE_DATA_DIR`, anders `BALLFUSE_DATA_DIR` die `add-game` op de server schrijft,
  anders `liquidate-data/` naast api.php met een afscherming), WAL, `busy_timeout` 5 s, `PRAGMA user_version` tegen
  `const SCHEMA`.
- **Afwijking van Rockadrop: alle tabellen zijn blijvend.** Bij Rockadrop worden de matchtabellen bij een nieuw schema
  weggegooid (potjes duren minuten). Hier duren potjes dagen, dus nooit droppen: alleen `CREATE TABLE IF NOT EXISTS` en
  `addColumns()`.
- **Polls lezen alleen**, behalve `seen`: de stoel in dat potje hooguit eens per 5 s (zo werkt de regel "kijkt mee" van
  12 s), de speler als geheel hooguit eens per 20 s. Elke schrijfactie via `beginWrite`/`endWrite`
  (eerst een `flock` op `write.lock`, dan `BEGIN IMMEDIATE`), en een actie laadt het potje opnieuw binnen die transactie.
- Rate limits generiek in `limits` (`overLimit`/`countLimit`): verkeerde codes, chat, potjes maken, nieuwe namen, mails.
- **Web Push zonder bibliotheken**: RFC 8291 (aes128gcm) met `openssl_pkey_derive`, `hash_hkdf` en `openssl_encrypt`,
  VAPID-JWT (ES256) met `openssl_sign`, versturen met curl; een dode abonnement (404/410) wordt meteen gewist.
  `npm run push:check` laat Node ontsleutelen wat PHP versleutelde.

### config.php (naast api.php, alleen op de server)

```php
define('BALLFUSE_DATA_DIR', '/srv/liquidate/data');            // schrijft add-game er zelf in
define('LIQUIDATE_ADMIN_PASSWORD', '…');                       // beheerpagina; zonder blijft hij dicht
define('LIQUIDATE_SMTP_HOST', 'smtp.transip.email');           // + _PORT (465), _USER, _PASS; LIQUIDATE_MAIL_FROM
define('LIQUIDATE_VAPID_PUBLIC', '…');                         // npm run vapid
define('LIQUIDATE_VAPID_PRIVATE', '/srv/liquidate/vapid-private.pem'); // buiten de webroot, 640 root:liquidate
define('LIQUIDATE_VAPID_SUBJECT', 'mailto:…');
define('LIQUIDATE_URL', 'https://liquidate.titho.nl/');       // voor links in mails
define('LIQUIDATE_ANTHROPIC_KEY', '…');                        // optioneel: foto's van een echt bord laten lezen
```

## 5. Spelers en namen

Zoals Rockadrop: geen accounts. Elk apparaat maakt een geheim token (`lq.token`); de server bewaart een hash (de
*owner*). Het token staat ook in een cookie (`lq_token`, alleen voor de pagina): 'Zet op beginscherm' op een iPhone
kopieert de cookies van Safari maar niet localStorage, zo speelt de app op het beginscherm als dezelfde speler verder.
De eerste die een naam claimt heeft hem (`nameKey` maakt lookalikes één naam, `nameAllowed` weigert grove namen;
dezelfde code in TS en PHP). Met een e-mailcode van 6 cijfers wordt een ander apparaat dezelfde speler: belangrijk voor
een potje dat je op je telefoon begint en op je laptop afmaakt. Spelers hebben een publieke `pid` voor uitnodigen;
de hash gaat nooit naar buiten. **Speler verwijderen** wist alles; lopende potjes eindigen alsof je opgaf.

## 6. Beheer en statistieken

`public/admin.html` + `admin.js` + `admin.css`, één wachtwoord, tabbladen in de `#hash`: Overzicht (apparaten, actief per
dag, potjes per dag), Potjes (zoeken, het bord en ieders tegels bekijken, verwijderen), Spelers (hernoemen, e-mail,
blokkeren, testpush, verwijderen) en Server (versies, database, mail testen). Statistieken zoals Rockadrop: apparaat =
gebruiker, per dag wie actief was (30 dagen), daarna alleen tellingen. Geen trackers of diensten van derden (de enige uitzondering is een foto van een echt bord, als de server een Anthropic-sleutel heeft: zie hoofdstuk 2).

## 7. Teksten en talen

`lang/nl.json` en `lang/en.json`, platte sleutels met `{placeholders}` en `**vet**`, of lijsten (de spelregels). TypeScript
weigert onbekende sleutels; `npm run lang:check` (ook in `npm run build`) controleert beide talen, een tekst voor elke
foutcode en elke sleutel die `api.php` gebruikt. Bedrijfsnamen staan in `src/config.ts` (niet vertaald). Taal: toestel
begint met `nl` → Nederlands, anders Engels; te wisselen bij Instellingen (`lq.lang`); de server mailt en pusht in de taal
van de speler.

## 8. Hosting en deploy

Dezelfde VPS en scripts als Rockadrop (`deploy/`); het runbook staat in [deploy/README.md](deploy/README.md).

```bash
ssh -t game.rockadrop.com 'sudo add-game liquidate liquidate.titho.nl'   # eenmalig (sudo is van de eigenaar)
npm run deploy                                                           # bouwen + rsync naar /srv/liquidate/site
```

`scripts/deploy.sh`: `rsync -rlt --delete-after --delay-updates`, met `config.php` en `liquidate-data/` uitgesloten, en
daarna de health check van `DEPLOY_URL`.

## 9. Testen

| Commando | Wat |
| --- | --- |
| `npm test` | de regels geval voor geval (fusies, gelijke stand, beurs, dode tegels, einde), en twee telefoons zonder server (hele potjes, wegvallende verbinding, opgeven buiten beeld, bewaarde potjes per `PAIR_VERSION`) |
| `npm run sim` | botpotjes met invarianten na elke actie |
| `npm run parity` | TS ↔ PHP: elke toestand, weigering en view |
| `npm run flow` | het hele protocol tegen een draaiende server, met nepspelers die een potje uitspelen |
| `npm run push:check` | Web Push-versleuteling en VAPID-handtekening |
| `npm run lang:check` | taalbestanden |
| `npm run build` | typecheck + taalcontrole + build |

## 10. Bewuste verschillen met Rockadrop

| Rockadrop | Liquidate | Waarom |
| --- | --- | --- |
| elke client simuleert zijn bord, server is doorgeefluik | server houdt het potje bij en speelt de regels | geheime tegels en trekstapel; beurtspel |
| polling ~8×/s met pid/inbox/ack en snapshots | polling elke 3 s met een versie per potje | een zet duurt seconden tot dagen |
| matchtabellen weg bij een nieuw schema | alle tabellen blijvend | potjes duren dagen |
| Canvas 2D-gameloop | DOM-raster met CSS-animaties | een tegelbord is statisch; toegankelijk en scherp |
| native iOS/Android met parity | een PWA; parity TS ↔ PHP; de iPhone-app is dezelfde build in een webview | de wens: eerst samen spelen; de app is er alleen voor wat een browser niet kan (vliegtuigmodus) |
| APNs/FCM | Web Push (VAPID) | werkt in elke browser, op iPhone vanaf het beginscherm |
| Node/WebSocket-tweeling | geen | niet nodig voor een beurtspel |
| scorelijsten, tickets, willekeurige tegenstander | geen | je speelt met wie je uitnodigt |

## 11. Een wijziging aan de regels

1. `src/config.ts` / `src/core/*.ts` aanpassen, `npm test` en `npm run sim`.
2. Dezelfde wijziging in `php/rules.php`, dan `npm run parity` tot hij slaagt.
3. Teksten in beide taalbestanden (`npm run lang:check`), de spelregels in `rules.*`.
4. De iPhone-app draagt zijn eigen kopie van de regels. Verhoog `PAIR_VERSION` in `src/game/pair.ts` (`npm test`
   faalt meestal vanzelf als je het vergeet), draai `PAIR_GAMES=write npm test` om de bewaarde potjes van het nieuwe
   nummer vast te leggen, en dan `npm run ios:web` en de app opnieuw bouwen, op beide telefoons (vliegtuigmodus
   weigert een telefoon met een ander nummer).
5. Lopende potjes spelen na de deploy met de nieuwe regels verder: houd wijzigingen die een bestaande toestand
   ongeldig maken (andere velden in `State`) achterwaarts verenigbaar, of laat `api.php` oude toestanden omzetten.
