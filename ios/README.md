# Liquidate als iPhone-app

Dezelfde webbuild als liquidate.titho.nl in een webview, plus **vliegtuigmodus**: twee iPhones die elkaar zonder wifi of
internet vinden (Multipeer Connectivity) en samen een potje spelen. Hoe het werkt staat in
[ARCHITECTUUR.md](../ARCHITECTUUR.md), hoofdstuk 3.

## Bouwen

```bash
npm run ios:web
```

Dat bouwt het spel en kopieert het naar `ios/web` (staat niet in git). Daarna in Xcode `ios/Liquidate.xcodeproj` openen,
je iPhone kiezen en op Run drukken. Vanaf de opdrachtregel, voor de simulator:

```bash
xcodebuild -project ios/Liquidate.xcodeproj -scheme Liquidate -destination 'generic/platform=iOS Simulator' -derivedDataPath ios/build CODE_SIGNING_ALLOWED=NO build
```

- Bundle-id `nl.titho.liquidate`, team `73T6FQ7Z8U` (hetzelfde als Rockadrop), automatisch ondertekenen. De eerste keer
  maakt Xcode zelf het app-id aan.
- Vanaf iOS 16.
- Na een wijziging aan het spel: opnieuw `npm run ios:web` en opnieuw bouwen. De app haalt niets van de server; wat erin
  zit is wat hij speelt.

## Op twee telefoons

Zet de app op **beide** telefoons. Ze hoeven niet uit dezelfde build te komen, wel met dezelfde spelregels:
vliegtuigmodus weigert een telefoon met een ander regelnummer (`PAIR_VERSION` in `src/game/pair.ts`), omdat andere
regels de twee potjes uit elkaar zouden laten lopen. Dat nummer verandert alleen als de regels veranderen.

- Rechtstreeks vanuit Xcode (kabel of wifi): blijft een jaar werken met het betaalde ontwikkelaarsaccount.
- Of via TestFlight: Product → Archive → Distribute → TestFlight (intern). Een build blijft 90 dagen geldig.

## Spelen in het vliegtuig

1. Vliegtuigmodus aan, daarna **wifi en bluetooth weer aan** (een netwerk hoeft niet).
2. Op beide telefoons: Liquidate openen → **Vliegtuigmodus**.
3. De eerste keer vraagt iOS om toestemming voor "apparaten in het lokale netwerk": sta dat toe, anders vinden de
   telefoons elkaar niet. Zei je nee, dan zegt het venster dat en brengt de knop **Open Instellingen** je naar de
   schakelaar.
4. De ander verschijnt onder "In de buurt". Eén van de twee tikt op **Speel**, de ander op **Meedoen**.

Vinden ze elkaar na tien seconden niet, dan zegt het venster wat je kunt nalopen (wifi en bluetooth aan, het scherm
open, dicht bij elkaar). De app blijft het zelf opnieuw proberen.

Tijdens het potje blijft het scherm aan zolang de twee verbonden zijn, want een telefoon op slot verliest de
verbinding. Dat kost batterij; het kan uit in het menu van het potje ("Scherm niet aan houden"). Gaat een telefoon
toch op slot of de app naar de achtergrond, dan vinden ze elkaar daarna opnieuw en loopt het potje vanzelf bij. Het
potje blijft bewaard; op het startscherm staat het onder "Vliegtuigmodus".

## Later online verder

Ga je uit elkaar terwijl het potje nog loopt, dan kan het naar de server: in het menu van het potje **Online verder
spelen**. Dat heeft internet nodig. De ander krijgt de vraag vanzelf als de telefoons nog bij elkaar zijn; anders
kiest die later hetzelfde in het eigen menu, of doet mee met de code (dat kan ook in de PWA, waar je wel meldingen
krijgt). Daarna is het een gewoon online potje. Terug naar vliegtuigmodus kan niet.

## Testen zonder twee telefoons

- **Twee simulators** op dezelfde Mac vinden elkaar ook: de app in allebei starten en Vliegtuigmodus openen.
  Om "Online verder spelen" te proberen zonder de echte server: `npm run dev` laten draaien, de app bouwen met
  `VITE_API_URL=http://127.0.0.1:8797/api.php npm run ios:web`, en daarna weer gewoon `npm run ios:web`.
- **Twee tabbladen** op de dev-server (`npm run dev`): open `http://localhost:5173/?peer=Thomas` en `…/?peer=Bram`. Elk
  tabblad is dan een "telefoon" met eigen opslag; de berichten gaan via een BroadcastChannel.
- `npm test` speelt hele potjes tussen twee telefoons in het geheugen, ook met een verbinding die wegvalt.

## Wat de app niet doet

- Geen meldingen voor online potjes (geen web push in een webview). Daarvoor blijft de PWA op het beginscherm.
- De app is een eigen apparaat voor de server: koppel hem bij Instellingen met je e-mailcode om als dezelfde speler
  online te spelen.
- Alleen iPhone ↔ iPhone (en iPad). Android heeft een andere techniek nodig.
