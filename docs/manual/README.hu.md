<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/bator/hungarian-transport/main/docs/banner/banner-hu-dark.png">
  <img src="https://raw.githubusercontent.com/bator/hungarian-transport/main/docs/banner/banner-hu-light.png" alt="Hungarian transport: indulások, élő járművek és útvonaltervezés Home Assistantban. Magyarország térképe az összes MÁV-vonallal, Volán-, városi és BKK-megállóval; 5 790 BKK-megálló, 1 150 MÁV-megálló, 18 681 Volán-megálló, 80 városi és helyi hálózat." width="100%">
</picture>

# Felhasználói kézikönyv

[English](README.md) · **Magyar**

Ez a kézikönyv végigveszi a Hungarian transport integráció és a két
dashboard-kártya minden képernyőjét. Az **indulási kártya** két megálló között listázza a
következő indulásokat, a **tervező** pedig útvonalat keres Magyarország
bármely két pontja között.

A képek a valódi kártyákról készültek, egy 2027. januári este indulásaival.
Három dolog nem élő rajtuk: a minta a szerkesztő előnézetében, a jármű a BKK
térképein (a helye a menetrendből számolt), valamint a MÁV-sorok ♿, 🚲, **H**
és **OB** jelei, amelyek példák. A te dashboardodon természetesen más idők,
késések és járművek látszanak.

## Tartalom

1. [Mit tud?](#1-mit-tud)
2. [Telepítés](#2-telepítés)
3. [Az integráció](#3-az-integráció)
4. [Az indulási kártya](#4-az-indulási-kártya)
5. [Egy indulási sor részei](#5-egy-indulási-sor-részei)
6. [Az útvonaltérkép](#6-az-útvonaltérkép)
7. [A tervező](#7-a-tervező)
8. [Elrendezés, nyelv, téma](#8-elrendezés-nyelv-téma)
9. [A menetrendek frissen tartása](#9-a-menetrendek-frissen-tartása)
10. [Hibaelhárítás](#10-hibaelhárítás)
11. [Konfigurációs referencia](#11-konfigurációs-referencia)

---

## 1. Mit tud?

| Rész | Mire való |
| --- | --- |
| **Hungarian transport integráció** | Betölti a kártyákat a Home Assistantba, távol tartja a BKK kulcsot a dashboardoktól, a MÁV útvonaltervezőjétől (mavplusz.hu) kéri a Volán-, helyi és MÁV-indulásokat és az élő időket, hozzáadja a MÁV-vágányt és -helyjegyet (ELVIRA), és frissen tartja a menetrendeket. |
| **Indulási kártya** (`custom:hungarian-transport-card`) | A következő indulások két megálló között: BKK, MÁV, Volán vagy egy város helyi hálózata. |
| **Tervező** (`custom:hungarian-transit-stop-card-plan`) | Bármely magyarországi megállót, utcát vagy települést megkereshetsz, és megkapod a köztük induló járatokat élőben, vagy egy választott időpontra az átszállásos útvonalakat. |

Honnan jönnek az adatok:

| Szolgáltatás | Forrás | Élő? |
| --- | --- | --- |
| Budapesti busz, villamos, troli, metró, HÉV, elővárosi vonat | BKK FUTÁR; ha a FUTÁR nem válaszol, a MÁV útvonaltervezője (mavplusz.hu, bekapcsolt mavplusz beállítással); ha egyik sem válaszol, a BKK menetrendje, hetente frissítve a GitHubról | Igen, valós idejű pozíció és késés; internet nélkül menetrend |
| MÁV vonatok | Elsőként a MÁV útvonaltervezője (mavplusz.hu): indulások, élő idők és vágányok; a MÁV ELVIRA hozzáadja a helyjegyet (és a vágányt, ha az útvonaltervezőnél nincs), és ő a tábla, ha az útvonaltervező nem válaszol (BKK FUTÁR csak az integráció nélkül); ha egyik sem válaszol, a MÁV menetrendje az integráció saját indexéből | Késés és vágány; internet nélkül menetrend |
| Volán buszok | Elsőként a MÁV útvonaltervezője (mavplusz.hu); ha nem válaszol, az országos Volán GTFS (opendata.utas.hu, tartalékként KTI), a kártyával együtt települ, és hetente frissül a GitHubról | Élő idő az útvonaltervezőből, késés és pozíció a GTFS-Realtime adatból, egyébként menetrend |
| Helyi hálózatok (Szeged, Pécs, Miskolc, …) | Elsőként a MÁV útvonaltervezője (mavplusz.hu) az általa ismert hálózatoknál; az üzemeltetők saját GTFS-e (a kártyával együtt települ, és hetente frissül a GitHubról), ha nem válaszol, és azoknál, amelyeket nem ismer (Dombóvár, Budaörs, Hódmezővásárhely, ha van érvényes menetrendje, Kiskunhalas, Várpalota, Orosháza, Mór, Üröm, a kecskeméti kisvasút, a Sikló, a dunakeszi, a szentendrei és a Szántód–Tihany komp, valamint a BKV villamosok be- és kiállásai) | Élő idő az útvonaltervezőből, egyébként menetrend (Szombathely élőben, a kiegészítő szolgáltatásokkal) |
| Megállókeresés és átszállás | [Transitous](https://transitous.org/) ([a forrásai](https://transitous.org/sources/)), tartalékként a BKK FUTÁR | — |

A Volán buszok, a Volánbusz városi hálózatai, Veszprém, Miskolc, Paks,
Debrecen, Orosháza és a BKK területén kívüli MÁV vonatok élő késést és
járműpozíciót is kapnak nyilvános GTFS-Realtime adatokból, az integráción át
(`hungarian_transport.realtime` művelet). Ahol nincs élő adat, a menetrend
marad. Források, feltételek, és milyen gyakran kérdezi le:
[Live delays and positions](../realtime.md).

**Internet nélkül** a BKK-, Volán-, helyi és MÁV-kártyák, a hozzájuk tartozó
következő indulás szenzorok és a `get_departures` művelet a Home Assistantban
tárolt menetrendekből folytatják, késések nélkül; amint újra van kapcsolat,
az első válasszal maguktól visszaállnak az élő táblára. Mind a négy
menetrend a telepítéssel együtt érkezik, és a GitHubról érkező heti
menetrendek frissítik. A tervezőhöz kapcsolat kell.
Részletek: [Without internet](../realtime.md#without-internet).

---

## 2. Telepítés

### 2.1 A Marketplace-ről vagy HACS-szal

A **Hungarian transport** benne van az alapkatalógusban, egyéni tároló nem
kell hozzá. A Home Assistant 2026.11-től a katalógus be van építve:
**Beállítások → Marketplace**; előtte a HACS adja.

Ez a gomb a saját Home Assistantodban nyitja meg (először a
my.home-assistant.io megkérdezi a címét):

[![A tároló megnyitása a HACS-ban a saját Home Assistantodban.](https://my.home-assistant.io/badges/hacs_repository.svg)](https://my.home-assistant.io/redirect/hacs_repository/?owner=bator&repository=hungarian-transport&category=integration)

- **Marketplace (2026.11 vagy újabb):** telepítsd. A beállítás magától
  elindul, újraindítás nélkül. A későbbi frissítésekhez már kell újraindítás.
- **HACS (régebbi Home Assistant):** kattints a **Letöltés** (Download)
  gombra, indítsd újra a Home Assistantot, majd indítsd el a beállítást:

  [![A Hungarian transport beállításának indítása a saját Home Assistantodban.](https://my.home-assistant.io/badges/config_flow_start.svg)](https://my.home-assistant.io/redirect/config_flow_start/?domain=hungarian_transport)

Gombok nélkül: keress rá a **Hungarian transport** névre a Marketplace-en
vagy a HACS-ban; a beállítás helye **Beállítások → Eszközök és
szolgáltatások → Integráció hozzáadása**.

> Korábban **Dashboard** kategóriájú HACS-tárolóként telepítetted? Előbb
> töröld azt a tárolót, aztán telepítsd az **Integrációt** a fenti módon.

Az integráció maga tölti be a kártyát, Lovelace-erőforrást **nem** kell
kézzel felvenni.

### 2.2 A BKK kulcs

A BKK (budapesti) kártyákhoz ingyenes BKK Open Data kulcs kell. A MÁV
kártyákhoz csak a szerkesztő állomáskeresője kéri. A Volán és a helyi
kártyák, valamint a tervező kulcs nélkül is működnek.

1. Regisztrálj a <https://opendata.bkk.hu/data-sources> oldalon, és másold
   ki a kulcsot.
2. Add meg az integráció hozzáadásakor, vagy később itt:
   **Beállítások → Eszközök és szolgáltatások → Hungarian transport →
   Konfigurálás**.

A kulcsot ajánlott az integrációban megadni. A kártyák így a Home Assistanton keresztül
érik el a BKK-t: a kulcs nem kerül se a dashboard konfigurációjába, se a
böngészőbe, és a kártyák közösen használnak egy-egy lekérdezést.

Egy kártyának saját kulcsot is adhatsz a kártyaszerkesztőben (lásd
[4.2](#42-a-bkk-kulcs-a-szerkesztőben)). A kártya saját kulcsa erősebb az
integrációénál. Ez elavult, a 2.0-s verzióban megszűnik.

### 2.3 Kézi telepítés (csak a kártya)

Csomagold ki egy [GitHub-kiadás](https://github.com/bator/hungarian-transport/releases)
`hungarian-transport-frontend.zip` fájlját a `/config/www/hungarian-transport/`
mappába, majd vedd fel a `/local/hungarian-transport/hungarian-transport.js`
erőforrást **JavaScript modul** típussal. Így csak a kártyák és a
menetrendek települnek, az integráció szolgáltatásai (mavplusz.hu-táblák,
MÁV vágány és helyjegy, élő késések) nem.

---

## 3. Az integráció

### 3.1 Beállítások

A **Beállítások → Eszközök és szolgáltatások → Hungarian transport →
Konfigurálás** gomb nyitja meg a beállításokat: a BKK kulcsot, az élő adatok
kapcsolóját, meg a csukott **Menetrendek frissítése** és **Értesítések**
csoportot.

- **BKK kulcs**: írd be, és ments; az integráció újratölt, és minden kártya
  ezt használja. A mező gépelés közben is elrejti a kulcsot. Ha már van
  tárolt kulcs, a mező a csukott **BKK kulcs, mentve** csoportba kerül, és
  csak cserére való: üresen hagyva a tárolt kulcs megmarad (nem jelenik meg).
- **Élő adatok a MÁV tervezőjéből (mavplusz.hu)** (alapból
  bekapcsolva): amíg egy kártya látszik, az integráció a Volán-, helyi
  és MÁV-kártyák indulási tábláját elsőként a MÁV útvonaltervezőjétől
  (`mavplusz.hu`) kéri (csak a kártya megállóit, előretekintését és
  sorlimitjét; ha nem válaszol, a menetrendekből és az ELVIRA-ból olvas),
  a rajta lévő járatok élő késését és járműpozícióját pedig szintén
  tőle kérdezi le: MÁV- és GYSEV-vonatok, a Volán helyközi és
  a Volánbusz helyi járatai, Paks, Debrecen, Veszprém és Miskolc buszai.
  A mavplusz.hu-n szereplő szolgáltatók minden
  [következő indulás szenzora](#35-következő-indulás-szenzorok-automatizálásokhoz)
  is lekérdezi percenként a saját megállóit, akár látszik kártya, akár nem.
  A többi helyi hálózat táblája az útvonaltervező élő idejét hozza, ahol
  az van (e sorok írásakor Szegeden és Szombathelyen; Pécsen,
  Kaposváron, Tatabányán és Kecskeméten nem volt).
  Megállóazonosítókat a koordinátáikkal és nevükkel, járat- és
  vonalazonosítókat meg üzemnapokat küld, személyes adatot és kulcsot
  nem. BKK kulccsal, és csak amíg a BKK FUTÁR nem válaszol, a
  kártyákon és a BKK-szenzorokban lévő budapesti megállók és járatok
  azonosítóit is, hogy a tábláikon akkor is élő idők legyenek. Kikapcsolva a Home Assistant
  többé semmit nem küld a `mavplusz.hu`-ra: a táblák a menetrendekből és
  az ELVIRA-ból jönnek, a vonatok és a buszok csak a GTFS-Realtime
  feedeket olvassák, a FUTÁR által meg nem válaszolt
  budapesti táblát pedig a Transitous tölti ki. A mentéskor még
  indulásra váró kérés (egy másik kártyáé mögött sorban álló) sem megy
  el; a már elküldött megkapja a válaszát. Részletek:
  [Live delays and positions](../realtime.md).
- **Menetrendek frissítése**, **Vonatok, naponta** (alapból bekapcsolva): az
  integráció naponta egyszer megnézi a `bator.github.io` oldalon az aznap
  a MÁV legfrissebb menetrendjéből épített vonatútvonal-indexet, és
  ha újabb a használtnál, átveszi. Kikapcsolva a kiadás indexe marad, és
  a Home Assistant ilyen kérést nem küld. Részletek:
  [The daily MÁV index](../timetables.md#the-daily-máv-index).
- **Buszok és helyi járatok, hetente** (alapból bekapcsolva):
  ugyanabban a napi ellenőrzésben, közvetlenül a MÁV index után az
  integráció megnézi, milyen Volán- és városi menetrend van a
  `bator.github.io` oldalon (ott hetente újraépülnek), és ami újabb a
  használtnál, azt telepíti. Így az új menetrendekhez nem kell frissíteni
  az integrációt. Csak azt telepíti, ami aláírt manifestben szerepel, és egy
  újabb kiadás városi menetrendjét megtartja, amíg az oldal azzal újra nem
  épül. A saját, újabb feedekből épített menetrended megmarad.
  Kikapcsolva a kiadás menetrendjei maradnak, és a Home Assistant ilyen
  kérést nem küld. Részletek:
  [The Volán and city indexes](../timetables.md#the-volán-and-city-indexes).
- **Az ellenőrzés ideje** (alapból 06:00): ennek az ellenőrzésnek a helyi
  ideje (legfeljebb 5 perccel később); a Home Assistant indulása és a
  beállítások mentése után 10–20 perccel egyszer szintén lefut. A sikertelen
  MÁV-ellenőrzést (a GitHub nem érhető el, épp a saját feeded indexe készül)
  20 percenként, legfeljebb 6-szor, a Volán- és városi részt 30 percenként,
  legfeljebb 3-szor újrapróbálja. Az aznapi index általában
  délre kerül fel a GitHubra, ezért amíg az ott lévő még egy korábbi napé,
  az ellenőrzés 2–3 óránként újra megnézi, legfeljebb 4-szer, éjfélig.
- **Értesítések**, **Szóljon, ha új menetrend érkezett** (alapból kikapcsolva):
  állandó értesítés, ha új napi MÁV index települt, ha új Volán- vagy városi
  menetrend települt a GitHubról, ha az integráció frissítése új Volán-, városi
  vagy MÁV-menetrendet hozott, és egyszer, ha a napi index 3 egymást követő
  napon nem frissült (a GitHubon 3 napja nem frissített index is hibának
  számít).
- **Küldje el ide is** (nem kötelező): például `script.ertesit`
  vagy `notify.mobile_app_iphone`, amelyet a kiadással érkező, a GitHubról
  telepített menetrendekről és a hibákról szóló értesítés mellett `title` és
  `message` mezőkkel hív meg; a cím elején a Hungarian transport név áll. A scriptek és notify szolgáltatások listájából választható, vagy
  beírható más is; csak a **— nincs —** jelent kizárólag állandó
  értesítést. Az űrlap nem fogad el `domain.service` alaktól eltérő nevet
  (a beírt `None`-t sem) vagy nem létező szolgáltatást. A már nem létező
  tárolt szolgáltatás *(hiányzik)* jelöléssel látszik, és megmarad, amíg
  mást nem választasz, így a többi beállítás továbbra is menthető.
- **A napi vonatmenetrendről is küldjön** (alapból kikapcsolva): a
  MÁV szinte minden nap új menetrendet ad ki, ezért az új napi indexről
  csak állandó értesítés készül, hacsak ez nincs bekapcsolva; akkor a
  szolgáltatást is meghívja.

Ha a BKK elutasítja a tárolt kulcsot (visszavonták vagy lejárt), a Home
Assistant újat kér: a **Beállítások → Eszközök és szolgáltatások** oldalon
megjelenik **A BKK kulcsot elutasították** ablak. Ott add meg az új
kulcsot, vagy hagyd üresen, és a BKK-elérés kikapcsol. Addig a kártyák a
hibát mutatják, és nem küldik újra meg újra az elutasított kulcsot. A kulcsot
15 percenként újra kipróbálja: ha a BKK ismét elfogadja (az elutasítás
átmeneti hiba volt), az ablak magától eltűnik.

### 3.2 Javítási üzenetek

Ezek a **Beállítások → Javítások** alatt jelennek meg.

| Üzenet | Jelentése | Teendő |
| --- | --- | --- |
| **Hiányoznak a kártya fájljai** | A kártya fájljai nincsenek ott, ahol az integráció keresi őket. | Telepítsd újra a kiadást a HACS-ból (vagy a kiadás `hungarian-transport.zip` fájljából), majd indítsd újra a rendszert. |
| **Nem készült el a MÁV útvonalindex** | A feltöltött MÁV menetrendből nem sikerült vonatútvonalakat építeni. | Tegyél be új feedet, tölts fel egyet, vagy futtasd a **MÁV útvonalindex újraépítése** műveletet. |
| **BKK kulcs egy dashboard kártyáján** | A felsorolt dashboardokon egy kártya még saját kulcsot tárol (`apiKey`), amelyet minden bejelentkezett felhasználó kiolvashat. | Add meg a kulcsot a **Konfigurálás** alatt, és töröld az `apiKey` sort ezekből a kártyákból; az üzenet eltűnik, ha már egyiken sincs. |

### 3.3 Műveletek

Ezeket a **Fejlesztői eszközök → Műveletek** alatt próbálhatod ki.

| Művelet | Mit csinál |
| --- | --- |
| `hungarian_transport.elvira_between` | **MÁV indulások lekérése** két állomás között, vágánnyal és helyjegyjelzéssel, a törölt vonatokat megjelölve. Két kilencjegyű MÁV állomáskódot és egy előretekintést vár percben (15–480), igény szerint egy későbbi kezdőidőtől (`at`, Unix-idő) a mostani helyett. |
| `hungarian_transport.futar` | **BKK FUTÁR lekérdezés** az integráció kulcsával. A kártyák használják; csak akkor létezik, ha van beállított kulcs. |
| `hungarian_transport.rebuild_mav_index` | **MÁV útvonalindex újraépítése** a `/config/hungarian-transport/mav-gtfs.zip` fájlból, minden járat ellenőrzésével. |
| `hungarian_transport.planner_board` | **Indulási tábla a mavplusz.hu-ról**: egy Volán-, helyi vagy MÁV-kártya megállójának indulásai (a céljáig) a MÁV útvonaltervezőjéből, élő időkkel. A kártyák elsőként ezt kérdezik; lásd: [Departure boards from mavplusz.hu](../realtime.md#departure-boards-from-mavpluszhu). |
| `hungarian_transport.realtime` | **Élő késések és járműpozíciók**: egy üzemeltető legfeljebb 40 járatának késése a megadott megállóknál és a jármű helyzete, a GTFS-Realtime adatából. A kártyák használják; lásd: [Live delays and positions](../realtime.md). |
| `hungarian_transport.get_departures` | **Következő indulások lekérése** két megálló között egyszer, ahogy egy következő indulás szenzor (lásd: [3.5](#35-következő-indulás-szenzorok-automatizálásokhoz)) mutatná, szenzor létrehozása nélkül: szkriptekhez, értesítésekhez és hangasszisztensekhez. A szolgáltatót, a megállókat, az előretekintést, a járatokat és a darabszámot (1–10) várja. |

### 3.4 Vonatútvonalak a térképen (opcionális)

A kiadások vonatútvonal-indexet is hoznak, és a **Vonatok, naponta**
beállítással (lásd [3.1](#31-beállítások)) az integráció legfeljebb egy
nappal marad el a MÁV menetrendjétől: nincs teendő. Az alábbi lépések saját
menetrendhez kellenek, vagy ha a beállítás ki van kapcsolva. Index nélkül
egy vonat térképe élő lekérdezésre támaszkodik, ami néha nem talál semmit.
A MÁV a teljes menetrendjét (GTFS, CC0 licenc) regisztrált felhasználóknak
adja ki. Ezzel Magyarország minden vonata a saját útvonalát rajzolja.

1. Regisztrálj a <https://www.mavcsoport.hu/gtfs-igenybejelento> oldalon.
   A MÁV e-mailben küld letöltési címet és belépési adatokat.
2. Töltsd le a `gtfsMavMenetrend.zip` fájlt.
3. Tedd ide: `/config/hungarian-transport/mav-gtfs.zip`. Például a **File
   editor** alkalmazással: nyisd meg (vagy hozd létre) a
   `hungarian-transport` mappát, töltsd fel a fájlt, és nevezd át
   `mav-gtfs.zip`-re.
4. Futtasd a **MÁV útvonalindex újraépítése** műveletet, vagy töltsd fel a
   feedet. Az újraindítás csak akkor elég, ha a feeded újabb a kiadással
   érkezett indexnél: induláskor az újabb feed nyer, a régebbi vagy lejárt
   feedből nem épül index.

Az építés minden járatot ellenőriz: minden állomásnak a kirajzolt
útvonaltól legfeljebb 300 méterre kell lennie. Ha az ellenőrzés elbukik, az
előző index marad használatban, és egy értesítés megmondja, miért. A sínen
pontosan futó útvonalakhoz lásd a menetrend-útmutató
[MÁV train routes](../timetables.md#máv-train-routes) részét.

### 3.5 Következő indulás szenzorok (automatizálásokhoz)

Home Assistant 2025.3-tól az integráció szenzort tarthat a két megálló közti
következő indulással, automatizálásokhoz és értesítésekhez. Nyisd meg a
**Beállítások → Eszközök és szolgáltatások → Hungarian transport** oldalt, és
kattints a **Következő indulás szenzor hozzáadása** gombra. Válaszd ki a
szolgáltatót (Volán, MÁV / GYSEV, vagy egy városi hálózat, amelyet a
mavplusz.hu ismer), majd add meg a megállókat úgy, ahogy a mavplusz.hu
nevezi őket: `Székesfehérvár, autóbusz-állomás`, `Budapest-Kelenföld`;
városi hálózatnál a település elhagyható (`Árkád`). A célmegálló, az
előretekintés (15–480 perc, alapból 180) és a járatok (vesszővel
elválasztva) nem kötelezők. Mentés előtt az integráció a mavplusz.hu-n
ellenőrzi a megállókat. A megállókat, az előretekintést és a járatokat később
a szenzor melletti fogaskerékkel módosíthatod: az entitásai, az előzményeik és
az automatizálásaid megmaradnak. Másik szolgáltatóhoz új szenzort adj hozzá.

Minden szenzor külön eszköz egy időbélyeg-szenzorral: az állapota a
következő indulás (élő, ha a tervező tudja a késést), az attribútumai
`line`, `train`, `headsign`, `platform`, `scheduled`, `delay` (perc),
`realtime`, `arrival`, `travel_time` (perc), `alerts` (csak BKK: a FUTÁR
forgalmi változásai az indulásra vagy a megállóra) és `departures`, a
következő öt.
Percenként kérdezi a mavplusz.hu-t, a kártyákkal közös korláton át, és
bekapcsolt **Élő adatok a MÁV tervezőjéből** beállítás kell hozzá. Amíg a
mavplusz.hu foglalt, legfeljebb 15 percig a már ismert indulásokat mutatja.
Ha a mavplusz.hu három perce nem érhető el (nincs internet), a szenzor a Home
Assistantban tárolt menetrendből folytatja: ezeknél az indulásoknál
`timetable_only: true` áll, és nincs késés, amíg a mavplusz.hu újra nem
válaszol. Csak akkor nem elérhető, ha nincs érvényes menetrend a
szolgáltatóhoz. A korlát percenként tizenkét különböző tábla: nagyjából tizenkét szenzor, vagy az alapértelmezett
frissítéssel kilenc nyitott kártya. Ha ennél több van, felváltva kerülnek sorra,
így mindegyik ritkábban frissül.

**BKK (Budapest):** válaszd a **BKK (Budapest, FUTÁR)** szolgáltatót, és add
meg a megállókat úgy, ahogy a FUTÁR (a BKK alkalmazás) nevezi őket:
`Móricz Zsigmond körtér M`, `Széll Kálmán tér M`, vagy a FUTÁR-azonosítóval
(`BKK_F00941`). BKK Open Data kulcs kell hozzá az integráció beállításaiban,
az **Élő adatok a MÁV tervezőjéből** beállítás viszont nem. A szenzor a FUTÁR
élő tábláját olvassa, a kártyákkal közös kulccsal, gyorsítótárral és korláttal;
célmegállóval csak azokat a járatokat tartja meg, amelyek később ott megállnak
(egy járat megállóit egyszer kérdezi le, és fél óráig megtartja). Amíg a FUTÁR
hibázik, a mavplusz.hu tartalék válaszol, ahogy a kártyáknak is. Ha egy név
több megállóhelyet jelöl, és csak némelyikük táblája hibázik, az onnan már
ismert indulások legfeljebb 15 percig megmaradnak. Nagyon forgalmas megálló
táblája kb. 60 indulás után véget ér, így hosszú előretekintésnél az utolsó
sorok hiányozhatnak.

**A mavplusz.hu-n nem szereplő városi hálózatok** (a listában *menetrend*
jelöléssel, például Dombóvár, Orosháza vagy a Szántód–Tihany komp): a
szenzor a kártyák városi menetrendjét olvassa, amelyet a heti
menetrendfrissítés tart naprakészen. A megállókat úgy add meg, ahogy az
indulási kártya szerkesztője listázza őket (`Autóbusz-állomás`, `Városi
uszoda`). Ezeknek a szenzoroknak nincs élő időadatuk, és sem kulcs, sem a
**Élő adatok a MÁV tervezőjéből** beállítás nem kell hozzájuk. Ha a tárolt
menetrend lejárt, a szenzor nem elérhető, amíg újabb nem érkezik. A
`timetable_until` attribútum a menetrend utolsó napja (`2027-01-06`).

```yaml
triggers:
  - trigger: template
    value_template: >-
      {{ ((as_timestamp(states('sensor.szekesfehervar_autobusz_allomas_veszprem_autobusz_allomas_kovetkezo_indulas'), 0)
          - as_timestamp(now())) / 60) | int == 15 }}
actions:
  - action: notify.notify
    data:
      message: >-
        A(z) {{ state_attr('sensor.szekesfehervar_autobusz_allomas_veszprem_autobusz_allomas_kovetkezo_indulas', 'line') }}
        15 perc múlva indul.
```

**Késés és forgalmi zavar eseményként.** A szenzor eszközén esemény
entitások is vannak, hogy csak akkor kapj értesítést, ha történt valami:

- **Késés:** a következő öt indulás egyike 5 percet késik, majd minden további
  5 percnél újra (10, 15, …). Ha a késés csökken, nem jön esemény. A
  menetrendből olvasott hálózatoknak nincs élő adatuk, így ilyen eseményük
  sem.
- **Forgalmi zavar** (csak BKK): a FUTÁR új forgalmi változást tett közzé
  valamelyik ilyen indulásról vagy a megállóról.

Az esemény attribútumai az indulás adatai, ahogy a szenzoron; a `departures`
minden egyszerre késővé vált indulást felsorol, az `alerts` az új szövegeket.
A megállóról szóló változásról akkor is jön esemény, ha épp nincs indulás a
táblán: ilyenkor csak a szövegek vannak benne.
Ami a Home Assistant indulásakor vagy az integráció újratöltésekor már késik,
arról nem jön újra esemény, és az elmúlt nyolc napban már ismert forgalmi
változásról sem, például egy csak hétköznap közlekedő járatnál. Csak a legalább 10 perces késésekről:

```yaml
triggers:
  - trigger: state
    entity_id: event.szekesfehervar_autobusz_allomas_veszprem_autobusz_allomas_keses
    not_from: unavailable
conditions:
  - condition: template
    value_template: >-
      {{ trigger.to_state.attributes.departures | default([], true)
         | selectattr('delay', 'ge', 10) | list | count > 0 }}
actions:
  - action: notify.notify
    data:
      message: >-
        {% for d in trigger.to_state.attributes.departures if d.delay >= 10 %}
        A(z) {{ d.line }} {{ d.delay }} percet késik.
        {% endfor %}
```

Ugyanez a tábla szenzor nélkül, szkripthez vagy hangasszisztenshez:

```yaml
action: hungarian_transport.get_departures
data:
  feed: bkk
  origin: Móricz Zsigmond körtér M
  destination: Széll Kálmán tér M
  limit: 3
response_variable: tabla
```

A `tabla.departures` az indulásokat sorolja a szenzor attribútumaival; ha
nincs tábla, üres, és a `tabla.error` mondja meg, miért (a művelet leírása
sorolja a kódokat).

### 3.6 MOL Bubi állomások

Home Assistant 2025.3-tól ugyanezen az oldalon a **MOL Bubi állomás
hozzáadása** egy MOL Bubi (budapesti közbringa) állomás szabad kerékpárjait
mutató szenzort ad. Írd be az állomás nevét, ahogy a MOL Bubi alkalmazás
mutatja (egy része is elég, ha csak egy állomásé), vagy az azonosítóját. Az
állapot a szabad kerékpárok száma; az attribútumok `ebikes`, `docks` (szabad
dokkok), `capacity`, `renting`, `returning`, valamint az állomás `latitude`
és `longitude` értéke, így a térképen is megjelenik. Az integráció a MOL
Bubi nyilvános GBFS adatfolyamát olvassa (`gbfs.urbansharing.com`, kulcs
nélkül) percenként egyszer, az összes állomásnak együtt; a kéréseken kívül
semmit nem küld. Az az állomás, amely 30 perce nem jelentkezett, nem
elérhető.

A Donkey Republic budapesti adatfolyama 2026 decembere óta egy állomást sem
sorol fel, ezért a **Donkey Republic állomás hozzáadása** már nem
választható; a korábban felvett szenzor és kártya megmarad. A szenzor a Donkey Republic
nyilvános GBFS 3.0 adatfolyamát olvassa (`stables.donkey.bike`, kulcs nélkül),
a `system: donkey` beállítású térképkártya pedig továbbra is mutatja az
állomásait. A szerkesztő **Rendszer** mezője a Donkeyt csak olyan kártyán
kínálja, amely már azt mutatja, újon nem.

A Dott budapesti adatfolyama 2026 decembere óta azt feleli, hogy a régió
nem működik, ezért a **Közeli Dott járművek hozzáadása** már nem választható;
a korábban felvett szenzor megmarad. Ugyanezt a szenzort bármely más
szabadon lerakható GBFS adatfolyamhoz az URL-jével lehet felvenni. Egy körön
belüli szabad
e-rollereket és e-bringákat számolja: húzd a jelölőt, állítsd be a kör
méretét (legfeljebb 5 km sugárral), és ha akarod, adj neki nevet (Otthon, Iroda). Az
állapot a körön belüli járművek száma; az attribútumok `scooters`, `bikes`,
`radius`, valamint a legközelebbi jármű távolsága (`nearest_m`), fajtája,
hatótávja és helye. Amíg az adatfolyam járműtípusait egyszer sem sikerült
beolvasni, a `scooters`, a `bikes` és a fajta kimarad, nem 0. Az URL-lel felvett szenzor annak a rendszernek az
adatfolyamát olvassa; a korábban felvett Dott szenzor a Dott magyarországi
nyilvános GBFS adatfolyamát (`gbfs.api.ridedott.com`, kulcs nélkül). Minden
adatfolyamot percenként egyszer olvas, az összes szenzorának együtt; a
lefoglalt és a hibás járműveket kihagyja.

---

## 4. Az indulási kártya

### 4.1 A kártya hozzáadása

1. Nyiss meg egy dashboardot: **Irányítópult szerkesztése → Kártya
   hozzáadása**.
2. Keress rá a **Hungarian transport** kártyára, és válaszd ki.

A Home Assistant 2026.6-tól van rövidebb út is, ha már van
[következő indulás szenzorod](#35-következő-indulás-szenzorok-automatizálásokhoz):
ugyanebben az ablakban kártya helyett a szenzort válaszd ki, és a közösségi
kártyák közt felkínálja hozzá ezt a kártyát, a szenzor szolgáltatójával és
megállóival. Cél nélküli vagy
FUTÁR-azonosítóval megadott szenzorhoz nincs ilyen ajánlat, és MÁV- vagy
GYSEV-szenzorhoz sincs, amíg az integrációban nincs BKK kulcs: a kártya
azzal keresi meg az állomásokat a nevük alapján.

A szerkesztő mellett ott a kártya élő előnézete, és minden választást azonnal
mutat. Amíg nincs kiválasztva két megálló, egy minta áll ott: azon látszik a
téma, a megjelenés és a térkép színe is. Az irányítópultra a minta nem kerül.

![Az új kártya szerkesztője; az előnézetben minta áll](images/hu/editor-empty.webp)

A szerkesztő mezői fentről lefelé:

| Mező | Mire való |
| --- | --- |
| **BKK / MÁV / Volán / Helyi** | Kinek az indulásait mutassa a kártya. |
| **Város** | Csak Helyi módban: melyik város hálózata. |
| **BKK kulcs** | Csak amíg nincs működő kulcs ([4.2](#42-a-bkk-kulcs-a-szerkesztőben)). |
| **Honnan** | A megálló, ahonnan indulsz; amíg nem választottál, a fő csomópontok gombjaival. Helyi módban egy kattintásra kilistázza a város összes megállóját, gépeléssel szűrhető. MÁV, Volán és BKK módban előbb két betűt kell beírni a névből. |
| **Hová** | Csak azok a megállók, ahová az elsőből tényleg eljut egy jármű. Egy kattintásra megjelennek, ha több van, az első 50; a többit a nevük beírásával találod meg. Bármelyik mezőt a benne lévő kereszt törli. |
| **Előretekintés** | Milyen messzire nézzen előre a kártya: 30 perctől 8 óráig, alapból 3 óra. YAML-ben bármely érték 15 és 480 perc között megadható. |
| **Séta a megállóig** | Elrejti azokat az indulásokat, amelyeket már nem érnél el: 8 percre állítva a 7 perc múlva induló járat nem látszik. Az élő idő számít, ezért a késő busz tovább marad a listán. Az előretekintés attól számít, hogy a megállóhoz érsz. Alapból *Nem számít*: minden indulás látszik. YAML-ben legfeljebb 60. |

A többi a kártya kinézete, a **Megjelenés** alatt összecsukva:

| Mező | Mire való |
| --- | --- |
| *Jegy, térképpel* vagy *Táblázat* | A kártya elrendezése ([8.2](#82-jegy-vagy-táblázat)). |
| **Szürke térkép** | A kártyán lévő kis térkép színek nélkül. Csak akkor látszik, ha az elrendezésben van térkép. |
| **Név (opcionális)** | A kártya címe. Üresen „honnan → hová”. A szerkesztő kitölti a megállók kiválasztásakor, de a magad írta címet megtartja. |
| **Járatjelvények a cím mellett** | A kártya címe mellé kiteszi a táblán szereplő járatok jelvényeit. Alapból kikapcsolva. |
| **Téma** | A *Home Assistant téma* változatlanul hagyja a kártyát. A *Szolgáltató szerint* a forrás utasoldalának színeit adja a fejlécnek (BKK, MÁV, Volán, városi szolgáltató); vagy választhatsz egy szolgáltatót. |
| **Nyelv** | Az *Automatikus* a Home Assistant nyelvét követi. Rögzítheted a magyart vagy az angolt. |

### 4.2 A BKK kulcs a szerkesztőben

Ha az integrációban van kulcs, a szerkesztő alján egy sor jelzi. Ha nincs, megjelenik a **BKK kulcs** mező, mellette az ingyenes
regisztráció linkje. A **Mutat** gombbal láthatod, amit beírtál.

![A szerkesztő BKK kulcsot kér, a regisztrációs linkkel](images/hu/editor-key.webp)

Ha a kulcs működik, a mező összecsukódik, és egy **Módosítás** link marad.
Ha a BKK elutasítja, a mező hibaüzenettel visszajön.

Ha az integrációban nincs kulcs, a szerkesztő a keresésekhez kölcsönveszi egy
másik kártya kulcsát ugyanezen a műszerfalon, és ezt ki is írja; az új
kártyába nem menti el. A kártyán megadott kulcs elavult, a 2.0-s verzióban
megszűnik: amíg a kártya YAML-jében van kulcs, a szerkesztő minden módban
figyelmeztet erre, a **Beállítások → Javítások** pedig felsorolja azokat a
dashboardokat, amelyeken még van ilyen kártya.

### 4.3 A négy üzemmód

| Mód | Mit mutat | Kell BKK kulcs? |
| --- | --- | --- |
| **BKK** | Budapesti busz, villamos, troli, metró, HÉV | Igen |
| **MÁV** | Vonatok két állomás között | Csak a szerkesztő állomáskeresőjéhez |
| **Volán** | Távolsági és regionális buszok | Nem |
| **Helyi** | Egy város saját hálózata | Nem |

### 4.4 Lépésről lépésre: egy MÁV kártya

Válaszd a **MÁV**-ot, és kezdd el beírni az állomás nevét a **Honnan**
mezőbe.

![A „Kelenföld” beírása a Honnan mezőbe MÁV módban](images/hu/editor-mav-search.webp)

Kattints az állomásra. Utána kattints a **Hová** mezőbe: a lista
minden olyan állomást mutat, ahová az elsőből közvetlen vonat megy.
Gépeléssel szűrheted.

![A Budapest-Kelenföldről elérhető állomások listája](images/hu/editor-mav-dests.webp)

Válaszd ki, hová mész. A kártya címe „honnan → hová” lesz, és az előnézetben
megjelennek a következő vonatok.

![A kész MÁV kártya a szerkesztőben, élő előnézettel](images/hu/editor-mav-done.webp)

Kattints a **Mentés** gombra. A kártya a dashboardon így néz ki:

![MÁV kártya: vonatok Budapest-Kelenföldről Székesfehérvárra](images/hu/card-mav.webp)

Minden vonat szerepel, amely mindkét állomáson megáll: az elővárosiak (Z30,
G43), az InterCityk és a tovább közlekedő nevesített vonatok (TÓPART,
BAKONY) is. Minden sorban a vonat saját végállomása áll. Ha a MÁV egy
vonatot csak a számával ad meg, a kártya a fajtáját mutatja: **SV**
sebesvonat, **Gy** gyorsvonat, **Sz** személyvonat. Ha a MÁV útvonaltervezője
és az ELVIRA sem válaszol egy frissítésre, a még el nem ment vonatok
maradnak, fölöttük az ok. Ha csak az ELVIRA nem válaszol, a vonatok a
mavplusz.hu-ról jönnek, H és OB jel nélkül.

### 4.5 BKK kártya

**BKK** módban a kártya a budapesti közösségi közlekedést
mutatja. Itt a Móricz Zsigmond körtér és a Fővám tér közötti összes járat
(M4-es metró, 47-es és 49-es villamos):

![BKK kártya: M4-es metró és villamosok a Móricz Zsigmond körtérről a Fővám térre](images/hu/card-bkk.webp)

A piros idő késést jelez, mellette áthúzva a menetrend szerinti idő. Ha a
BKK egy frissítésre nem, vagy a megállónak csak néhány kocsiállására
válaszol, a kártya megtartja a még el nem ment járatokat, és föléjük írja az
okot.

### 4.6 Volán kártya

Válaszd a **Volánt**, és két buszmegállót. A Volán
menetrend az országos GTFS-ből jön, ezért BKK kulcs nélkül is működik, és
ebben a módban a szerkesztő el is rejti a kulcs sorát.

![Volán mód a szerkesztőben: a Népligetről a kecskeméti autóbusz-állomásra](images/hu/editor-volan-done.webp)

240 perces előretekintéssel a kártya a dashboardon:

![Volán kártya: buszok a Népligetről Kecskemétre](images/hu/card-volan.webp)

### 4.7 Helyi kártya

Válaszd a **Helyit**, utána a várost, majd a két megállót.

![Helyi mód, Miskolc kiválasztva, egy megálló beírása a Honnan mezőbe](images/hu/editor-city-search.webp)

Az **Előretekintés** állítja, milyen messzire nézzen előre a kártya. Itt az
*1 óra* röviden tartja a villamosok listáját:

![Helyi kártya a szerkesztőben: a miskolci villamosok, 60 perces előretekintéssel](images/hu/editor-city-done.webp)

Választható többek között Debrecen, Miskolc, Pécs, Szeged, Kecskemét,
Szombathely, Veszprém, Paks, Dombóvár, Budaörs, Hódmezővásárhely (ha van
érvényes menetrendje), Kaposvár, Kiskunhalas, Mór, Orosháza, Székesfehérvár, Tatabánya, Várpalota, Üröm, a
Kecskeméti Kisvasút, a Budavári Sikló és a Zugligeti Libegő (Budapest alatt),
a Bahart balatoni hajói, a Dunakeszi–Horány és a Pásztor-rév
(Szentendre–Szigetmonostor) kompja, valamint a Volánbusz helyi hálózatai,
például Sopron vagy Eger.

![A miskolci villamosok a Tiszai pályaudvarról Felső-Majláthra](images/hu/card-city.webp)

---

## 5. Egy indulási sor részei

Ez a fejezet a **Táblázat** megjelenést mutatja; a jegyen ugyanezek az
adatok más elrendezésben látszanak ([8.2](#82-jegy-vagy-táblázat)).

![Egy MÁV sor közelről, a helyjegy magyarázatával](images/hu/card-mav-tooltip.webp)

Balról jobbra:

| Elem | Jelentése |
| --- | --- |
| Járműikon | Busz, villamos, troli, metró, vonat, hajó vagy kötélpálya (a Libegő; a Sikló villamosként látszik). |
| Vonaljelzés | A vonal a saját színeiben (az S, G és Z vonatoknál a budapesti elővárosi színekkel). |
| Célállomás | Merre megy a jármű. Vonatoknál szürkével a vonatszám is, ha a vonaljelzés nem azt mutatja. |
| Kék doboz | A vágány (MÁV: a mavplusz.hu-ról, egyébként az ELVIRA-ból). |
| Keretes kód | Villamos-, busz- vagy metrósornál a megállóhely jele a FUTÁR-ból (pl. B1). |
| ♿ | Akadálymentes, alacsonypadlós jármű. |
| 🚲 | Kerékpár szállítható. |
| **H** | Helyjegy váltása kötelező. A magyarázat azt is megmondja, ha belföldi szakaszon 2. osztályon nem kell. |
| **OB** | A **H** mellett: a vonat Országbérlettel igénybe vehető. |
| ⚠ | Forgalmi változás (zavar, terelés, pótlóbusz) erre az indulásra. A magyarázat megnevezi; a sorok fölötti sárga doboz a tábla összes változását sorolja. Ha a BKK megadja a változás helyét, a jelre kattintva [a térképe](#egy-forgalmi-változás-térképe) nyílik meg. |
| Térképgomb | Megnyitja az útvonaltérképet (lásd a [6. fejezetet](#6-az-útvonaltérkép)). A sorra kattintás ugyanezt teszi. |
| Idő | Az indulás ideje. **Piros**, ha késik, mellette áthúzva a menetrend szerinti, alatta a késés (*+2 perc*); 5 perctől a sor szélén piros csík is jelzi. **Zöld**, ha korábban indul. |
| Visszaszámlálás | Hány perc múlva indul, vagy *most*. |
| Alatta szürkével | A menetidő a célig. |

Ha egy jelre viszed az egeret (vagy rálépsz a billentyűzettel), megjelenik a
magyarázata, mint fent a **H**-nál.

Így frissül a kártya:

- Az indulásokat 45 másodpercenként tölti újra (`refresh`, legalább 20).
- A visszaszámlálás 15 másodpercenként frissül, új lekérdezés nélkül.
- Egy indulás az esedékessége után még egy percig látszik, aztán eltűnik.
- Ha a böngészőfül háttérbe kerül, a kártya leáll, és visszatéréskor
  behozza a lemaradást.

---

## 6. Az útvonaltérkép

Kattints egy sorra vagy a térképgombjára. Megnyílik a térkép a jármű
útvonalával. A képeken egy **Táblázat** megjelenésű kártya térképe látszik;
jegyről nyitva ([8.2](#82-jegy-vagy-táblázat)) a térkép kitölti az ablakot,
az út adatai pedig egy rajta lévő panelen vannak.

![A 49-es villamos térképe becsült pozícióval, fel- és leszállási megállóval](images/hu/map-bkk.webp)

| A térképen | Jelentése |
| --- | --- |
| Színes vonal | A járat teljes útvonala, a vonal színében. |
| Pötty a vonaljelzéssel és a megálló nevével | Itt szállsz fel. |
| Fehér karika a megálló nevével | Itt szállsz le. |
| Kerek járműjel udvarral | Élő GPS-pozíció (BKK FUTÁR, vagy Volán-, helyi és MÁV-soroknál az üzemeltető GTFS-Realtime adata). |
| Szaggatott szélű járműjel | A menetrendből becsült pozíció; az első indulása előtt a jármű a kiindulási megállójában vár („Vár az indulásra”). |

A fejléc a vonalat, a célt és a jármű fajtáját mutatja (a BKK-nál a
jármű típusát is, például Ganz csuklós). A lábléc összefoglal: útvonal, felszállás, leszállás, élő
vagy becsült pozíció, milyen messze van a jármű a megállódtól, a várható
és a menetrend szerinti idő.

A vonatok a saját útvonalukat rajzolják (a MÁV menetrenddel a legjobban,
lásd [3.4](#34-vonatútvonalak-a-térképen-opcionális)):

![Egy MÁV vonat térképe Kelenföldről](images/hu/map-mav.webp)

A Volán buszok és a helyi járatok a járat útvonalát a `mavplusz.hu`-ról
rajzolják, amíg az **Élő adatok a MÁV tervezőjéből** beállítás be van kapcsolva.
Nélküle, vagy ha a `mavplusz.hu` nem ad választ, az útvonal az üzemeltető
saját menetrendi adataiból jön, külső szolgáltatás nélkül:

![Egy Volán busz térképe a Népligetről Kecskemétre](images/hu/map-volan.webp)

![Egy miskolci villamos térképe](images/hu/map-city.webp)

Minden térkép háttere, a tervezőé is, az OpenStreetMap France-tól jön: a
böngésződ a `tile.openstreetmap.fr` címről tölti le a csempéit, a
**Élő adatok a MÁV tervezőjéből** beállítástól függetlenül. Ha ezek a csempék
nem érhetők el, a Home Assistant saját csempeproxyja lép a helyükre (Home
Assistant 2026.9-től).

A térképet a **×** gombbal vagy az **Esc** billentyűvel zárhatod be.
Nagyítani a **+** és **−** gombbal, az egérgörgővel vagy két ujjal lehet.
A térkép forrását jelző felirat öt másodperc után a sarokban lévő **i**
gombba húzódik vissza; vidd rá az egeret (vagy koppints rá), és újra megjelenik. A Home Assistant
csempeproxyjával a felirat mindig látszik.

### Egy forgalmi változás térképe

A BKK a forgalmi változásaihoz megadja, mely vonalakat és megállókat érintik.
Nyisd le a sorok fölötti sárga dobozt, és a változásnál kattints a **Térkép**
gombra, vagy kattints a sor ⚠ jelére:

| A térképen | Jelentése |
| --- | --- |
| Sárga kör piros ×-szel | Itt nem áll meg az érintett járat. |
| Sárga kör felkiáltójellel | Érintett megálló, de a járat megáll. |
| Erős vonal | A vonal érintett szakasza. |
| Halvány vonal | A vonal többi része, tájékozódáshoz. |

A fejléc a változás idejét, alatta a sor az érintett vonalakat mutatja. Négy
megállóig a nevek is ott vannak; ennél többnél kattints egy megállóra, és a
neve megjelenik a térkép sarkában. A többi szolgáltató változásainál nincs
térkép: ezeket a kártya szövegként mutatja.

---

## 7. A tervező

A tervező egyszerre keres minden üzemeltetőnél: BKK, MÁV, Volán és a helyi
hálózatok. Üzemmódot és BKK kulcsot nem kér; kulccsal a BKK megállóit is
megtalálja név szerint.

### 7.1 A tervező hozzáadása

Add hozzá a **Hungarian transit stop planner** kártyát. A szerkesztőjében
csak a nyelv, a téma, a megjelenés és a név állítható (a **Téma** listájában nincs
*Szolgáltató szerint*). Az indulást, a célt és az előretekintést magán a
kártyán választod ki. YAML-ben a `stopId`, `destKey`, `destName` és
`minutesAfter` továbbra is megadja, mivel nyíljon meg a kártya. A `destKey`
kell: nélküle a kártya célra vár, és nem listáz semmit. Ez az a kulcs, amit
a kártya egy cél kiválasztásakor eltárol: válassz egyszer célt, aztán
másold ki a `destKey` értékét a kártya YAML-jéből (**Kódszerkesztő
megjelenítése**).

![A tervező szerkesztője](images/hu/planner-editor.webp)

### 7.2 Helyek kiválasztása

Az új tervezőn egy **Honnan** és egy **Hová** mező van. Írhatsz megállót,
utcát házszámmal, települést vagy helyet.

![Új, üres tervező](images/hu/planner-new.webp)

A találatok a települést is mutatják, a címeket és a helyeket pedig külön
jelölik. Így a különböző városok azonos nevű megállói nem keverednek. Ha a
települést is beírod („Pécs Kossuth tér”), az ottani megállók jönnek elöl. A
városi megállóknál és a térképes találatoknál a település zárójelben áll
(„Kossuth tér (Pécs)”), a Volán-megállók a saját nevüket viszik, amely a
településsel kezdődik („Abony, Kossuth tér”):

![A „Fő tér” keresése sok település főterét hozza](images/hu/planner-search.webp)

Ha a **Honnan** és a **Hová** is megvan, a mezők összecsukódnak, és a kártya címe
maga az útvonal lesz („Budapest-Keleti → Szeged”). Alatta kis betűvel áll,
hogy mit mutat a kártya: az élő indulásokat vagy egy választott időpont
útvonalait. A cím melletti csere gomb (⇅) megfordítja az irányt. A
ceruza (✎) újra kinyitja a mezőket; a pipa (✓), egy új cél vagy egy csere
ismét összecsukja őket. A **Törlés** mindkettőt törli.

### 7.3 A saját javaslataid

A **Honnan** alatt a tervező azokat a megállókat ajánlja, amelyeket *te*
választasz a leggyakrabban. Az előttük álló betű a hálózatot jelzi:
**B** BKK, **M** MÁV, **V** Volán, **H** helyi hálózat.

![Javaslatok a felhasználó saját előzményeiből](images/hu/planner-suggestions.webp)

- Minden kiválasztott megálló számít, a **Honnan** és a **Hová** mezőben
  is. A gyakori és a friss megállók kerülnek előre; egy régi találat súlya
  30 naponta feleződik.
- A lista Home Assistant felhasználónként tárolódik: a telefonod és a
  tableted ugyanazt mutatja, más felhasználók pedig nem látják a tiédet.
- Egy új felhasználó addig nem lát javaslatot, amíg nem választ megállót.
- A **Közelben** (a sor elején) az 1 km-en belüli megállókat sorolja ahhoz
  képest, ahol a Home Assistant személyed van (a Companion alkalmazás
  helyzete; vagy a kártya `nearEntity` kulcsa), a legközelebbivel kezdve, a
  távolsággal. Csak akkor látszik, ha annak a helynek van koordinátája. A
  kattintás ezt a pontos koordinátát küldi el a böngésződből a Transitousnak
  (`api.transitous.org`), amely az ottani BKK- és MÁV-megállókat keresi meg;
  kattintás előtt semmi nem megy el. A tervező a keresőmezőkbe írt szöveget
  és a megtervezett utak helyeit is a Transitousnak küldi. Mindegyik ilyen
  kérés a Home Assistantod címét is viszi `Referer`-ként (csak a gépnevet, az
  irányítópult útvonalát nem): a Transitous ezt kéri a böngészős
  alkalmazásoktól, és nélküle lassítja vagy elutasítja a kérést.

Ha egy útvonal egyik szakaszán forgalmi változás van (a Transitous
szerint), az a szakasz alatt sárga dobozban látszik, hivatkozással, ha a
szolgáltató ad ilyet.

### 7.4 Most: élő indulások

A 7.4 és a 7.5 a **Táblázat** megjelenést mutatja
([8.2](#82-jegy-vagy-táblázat)). A jegyen a **Térkép** gomb helyett a felül
lévő térképre koppints, az idővonalat pedig a **Részletek** nyitja ki.
A **Két időpont** megjelenésen az időpont egyetlen sor a kártya tetején
(„Indulás most”): rákoppintva nyílnak ki a tabletták. A **Szelvények**
megjelenésen tabletták sincsenek: koppints a jegyen az indulás vagy az
érkezés idejére, görgesd be a napot, az órát és a percet, majd **Kész**. Az
× mellette, vagy a görgetők alatt a **Most**, visszavált a mostani
indulásra. Az előretekintés és az **Útvonal törlése** a ceruza alatt van.
Amíg nincs két megálló, a jegy kitöltetlen: a gyakori megállóidra koppintva
az első az indulás lesz, a második a cél. A megálló a bekeretezett mezőbe
kerül, a mező melletti × üríti.

A cím alatti tablettasor választja ki, mit mutat a tervező: **Most**,
**Indulás** vagy **Érkezés**, mellette az előretekintés vagy az időpont.

**Most** állásban a tervező a két hely közötti összes közvetlen indulást
mutatja csíkos táblában, ugyanazokkal az oszlopokkal, mint az indulási
kártya, bármelyik üzemeltetőé is. A tabletták melletti legördülő (például
**3 óra**) állítja, milyen messzire néz előre. A **Térkép** az első indulás
útvonalát rajzolja ki.

![A tervező élő indulásai Kelenföldről Székesfehérvárra](images/hu/planner-now.webp)

Ha nincs közvetlen járat, vagy egy átszállásos út hamarabb ér oda, a
tervező azt az útvonalat is mutatja (**Átszállással**, **Átszállás nélkül**
vagy **Gyalog** címmel), kis térképpel és idővonalon az összes szakasszal:

![Átszállásos útvonal Budapest-Keletiből Szegedre](images/hu/planner-transfer.webp)

Az idővonalon minden gyaloglás, várakozás és utazás szerepel: az idő, a
megálló, a vonaljelzés és a cél, a menetidő, és hogy hol kell leszállni.

A **Térkép** gomb megnyitja a nagy térképet, minden szakasz a saját
színében:

![Az útvonal nagy térképe](images/hu/planner-fullmap.webp)

### 7.5 Indulás és Érkezés: útvonalak egy időpontra

Válaszd az **Indulás** vagy az **Érkezés** gombot, majd válaszd ki a napot
(ma, holnap vagy a következő napok) és az időt (24 órás formában, ötperces
lépésekben), a kártya nyelvén. A tervező legfeljebb hat útvonalat
listáz, amelyek ekkor vagy később indulnak, illetve addig megérkeznek. Ha
egy útvonalat egy másik indulásban és érkezésben is megelőz, az kimarad.

![16:00 után induló útvonalak, összecsukva](images/hu/planner-depart.webp)

Az útvonalak csíkos táblában állnak, soronként egy útvonal: **Indul**, a
**Járatok** színes jelzéssel, az átszállások száma (**Át**), az **Érk.**
(éjfél után +1 jelöléssel) és az **Idő**. Kattints egy sorra: helyben
kinyílik, és mutatja az átszállások, a gyaloglás és a várakozás összegzését,
a kis térképet és az idővonalat:

![Egy kinyitott útvonal térképpel és idővonallal](images/hu/planner-itinerary.webp)

Az **Érkezés** ugyanígy működik, a megadott időponttól visszafelé számolva;
jövőbeli időpontnál csak azt sorolja fel, amit még elérsz.
Az az útvonal áll elöl, amelyik a legközelebb ér oda a megadott időhöz:

![Esztergomba 18:00-ig érkező útvonalak](images/hu/planner-arrive.webp)

A választott időpont a kártyán marad, amíg meg nem változtatod. A dashboard
konfigurációjába nem kerül bele; újratöltés után a tervező **Most** állásban
indul.

### 7.6 Országon át

A tervező egy útvonalban köti össze az összes hálózatot. A pécsi Kossuth
térről Budapest-Keletibe az első útvonal a 14-es helyi busszal megy a
vasútállomásra, onnan az 1135-ös távolsági busszal Kelenföldre, majd az M4-es
metróval tovább. A következő ugyanezzel a helyi busszal indul, onnan a 803-as
InterCityvel megy Budapestre, és az M4-es metróval tovább:

![A pécsi Kossuth térről Budapest-Keletibe: helyi busz, távolsági busz és metró](images/hu/planner-cityrail.webp)

Az állomásig vezető helyi járat, amelyet a tervező a menetrendből vesz, az
indulási kártyához hasonlóan mutatja az élő késést. Ha a járat elmarad, nem
áll meg a megállóban, vagy elindulna, mielőtt az előző odaér, az idővonal
**Törölve**, **Nem áll meg** vagy **Nem éred el** jelzést ír mellé; a
**Most** nézetben ilyenkor a kártya másik útvonalat keres.

---

## 8. Elrendezés, nyelv, téma

### 8.1 Telefon és keskeny oszlop

Keskeny kártyán minden indulás két sorba törik, így a cél olvasható marad.
Az időoszlopok egymás alatt maradnak. Fél telefonszélességű kártyán a cél
külön sort kap.

![A MÁV kártya telefonszélességben](images/hu/card-narrow.webp)

**Szekciós** (sections) dashboardon a kártya szabadon átméretezhető; az
átméretezés nem tölti újra az adatokat. Ha kevesebb sort kap, mint amennyi
az indulásoknak vagy a tervezőnek kell, a kártya belül görgethető.

### 8.2 Jegy vagy táblázat

A kártya szerkesztőjében a **Megjelenés** két értéket vehet fel, az
indulási kártyán és a tervezőn is (a tervezőnek van még kettő, lásd lent):

- **Jegy, térképpel**: a következő járat nagyban látszik, kis térképen az
  úttal (és a járművel, ha már közel van), alatta a többi indulás. A
  tervezőben a nyitott útvonal a jegy; az idővonalát a **Részletek** nyitja
  ki, és magától kinyílik, ha egy járat elmarad vagy forgalmi változás van
  rajta. Az új kártyák így indulnak, az is, amelyet a Home Assistant egy
  indulás szenzorhoz kínál fel.
- **Táblázat**: minden indulásnak egy sor. A korábban készült kártyák
  táblázatok maradnak, amíg át nem állítod őket.

![Ugyanazok az indulások jegyként és táblázatként](images/hu/card-ticket.webp)

A térképre vagy egy indulásra koppintva a nagy térkép nyílik meg, mint a
táblázatban. Törölt járat, vagy amelyik nem áll meg a megállódban, sosem
kerül a kiemelt helyre; ha egyik sem jár, csak a lista látszik. A MOL Bubi
térképkártyának saját **Megjelenés** beállítása van: a térkép kitölti a
kártyát, rajta panelekkel, vagy egymás alatt a cím, a térkép és a lista.

A szerkesztő **Szürke térkép** kapcsolója (`mapColor: gray`) szürkére veszi a
kártyán lévő kis térképet, minden megjelenésben, amelyikben van; sötét témán
sötét lesz. Az útvonal megtartja a színét, a nagy térkép pedig színes marad.

A tervezőnek két halkabb megjelenése is van. Ezeken a vonal színe csak a
jelvényén és egy vékony vonalon látszik:

- **Szelvények, térképpel** (`design: coupons`): felül keskeny
  térkép, alatta minden járatnak saját szelvénye van. A perforáción áll, mi
  van a járatok között: séta, várakozás, vagy pirosan, hogy nem éred el a
  csatlakozást.
- **Két időpont** (`design: times`): nagyban az indulás és az érkezés,
  közöttük a járatok egy vonalon, alatta az átszállások és a késés. Térkép
  nincs a kártyán, a **Térkép** gomb nyitja meg. A **Részletek** mutatja az
  összes megállót és időt, és magától kinyílik, ha egy járat elmarad vagy
  forgalmi változás van rajta.

![Ugyanaz az út szelvényeken és két időponttal](images/hu/planner-quiet.webp)

Mindkettőn egy útvonal van nyitva. Alatta azok az időpontok állnak,
amikor ugyanígy, ugyanezekkel a járatokkal is eljutsz a célhoz, a más
útvonalak pedig külön sorban; koppints arra, amelyiket látni szeretnéd.
Az elmaradó vagy nem elérhető járat itt is áthúzva látszik, mellette az okkal.
**Most** állásban a kártya azt is kiírja, hány perc múlva indulj.

A vonatok minden kártyán a MÁV menetrendje szerinti nevet és színt kapják: a
vonaluk jelét (G43, Z30) vagy a saját nevüket (TÓPART), mellettük a
vonatszámmal. A nevek a MÁV-tól jönnek, az integráción át. Amelyik vonathoz
nincs név, az a vonatnemével (Sz, Gy, IC) látszik.

### 8.3 Nyelv

A kártyák és a szerkesztők magyarul és angolul beszélnek. **Automatikus**
beállítással a Home Assistant felhasználó nyelvét követik. A hibaüzenetek
is.

### 8.4 Sötét téma

A kártyák a Home Assistant témád színeit használják:

![A BKK kártya sötét témával](images/hu/card-dark.webp)

### 8.5 Szolgáltatói színek

A **Téma** mező a kártya fejlécsávját egy szolgáltató utasoldalának színével
árnyalja: halvány árnyalat a kártya hátterén, a cím a témád szövegszínében,
alatta vékony vonal a márkaszínben. BKK lila, MÁV kék a sárga vonallal, Volán
sárga, és a városi
szolgáltatók (MVK, SZKT, Tüke Busz, V-Busz, Blaguss, Bahart, Kecskeméti
Kisvasút, Thury-Busz, HOMM, Paksbusz, T-Busz, DKV, Kaposbusz, Székesfehérvár,
a Sikló és a Libegő BKV-színben, Dunakomp). A *Szolgáltató szerint* a kártya
saját forrását követi; a Volánbusz városi hálózatai a Volán színeit kapják
(Székesfehérvár a saját kékjét), a saját téma nélküli városok a Home
Assistant kinézetét. A kártya törzse a Home
Assistant témádat követi, világosban és sötétben is.

---

## 9. A menetrendek frissen tartása

Minden kiadás a megjelenésekor érvényes Volán- és helyi menetrendet hozza;
egy kiadás, ha egyszer kint van, már nem változik, és új kiadás csak új
kóddal jön. A két kiadás között a menetrendek hetente újraépülnek a
GitHubon, és az integráció telepíti őket, ha újabbak a használtnál (**Buszok és
helyi járatok, hetente** beállítás, [3.1](#31-beállítások)). Az új
menetrendekhez a HACS-ban nincs mit frissíteni.

A vonatútvonalak ugyanígy naponta követik a MÁV menetrendjét: az
integráció letölti a minden reggel épített indexet (**Vonatok, naponta**
beállítás, [3.1](#31-beállítások)).

A Volán és a helyi menetrendek napi frissítéséhez a saját Home
Assistantodon kövesd a menetrend-útmutató
[Keeping the GTFS indexes current](../timetables.md#keeping-the-gtfs-indexes-current)
részét. Röviden:

1. Másold a `scripts/*.py` és a `scripts/run_update.sh` fájlokat közvetlenül a
   `/config/hungarian-transport/` mappába (a fájlokat, ne a `scripts` mappát).
2. Másold a `packages/hungarian_transport.yaml` fájlt a packages mappádba, és
   írd át benne a `notify.admins` nevet (két helyen) a saját értesítődre.
3. Indítsd újra. A frissítés minden nap 04:30-kor és minden indulás után öt
   perccel fut, és csak a megváltozott feedeket építi újra.

Egy sikertelen frissítés megtartja az előző menetrendet, és értesítést küld
(lásd [When an update fails](../timetables.md#when-an-update-fails)).

### 9.1 Menetrend-szenzorok

Az integráció *Hungarian transport* eszközén négy szenzor mutatja, melyik
menetrendet használják a kártyák:

- **MÁV útvonal-index**: a térképek MÁV menetrendjének dátuma, a forrása
  (`daily`, `local` vagy `release`), a telepítés ideje, a vonatok és a
  vonalak száma.
- **Volán menetrend**: a Volán menetrend dátuma, a járatok és a megállók
  száma, az index készítésének ideje, a forrása (`pages`, ha a GitHubról
  települt, `local_updater` vagy `release`) és a legutóbbi GitHub-ellenőrzés
  eredménye.
- **Városi menetrendek**: mikor készültek a helyi menetrendek, a
  szolgáltatók és a járatok számával, a forrásukkal és a legutóbbi
  GitHub-ellenőrzés eredményével, mint a Volánnál.
- **Napi MÁV ellenőrzés**: mikor futott utoljára a napi MÁV index, az
  eredménye (`installed`, `up_to_date`, `failed`, `disabled` …) és a
  következő futás.

Egy entitáskártya hozzájuk:

```yaml
type: entities
title: Menetrendek
entities:
  - sensor.hungarian_transport_mav_utvonal_index
  - sensor.hungarian_transport_volan_menetrend
  - entity: sensor.hungarian_transport_varosi_menetrendek
    format: relative
  - entity: sensor.hungarian_transport_napi_mav_ellenorzes
    format: relative
  - type: attribute
    entity: sensor.hungarian_transport_napi_mav_ellenorzes
    attribute: result
    name: Napi MÁV ellenőrzés eredménye
```

Ezek a magyar nyelvű Home Assistant azonosítói. Az azonosítók a szenzorok
létrejöttekor beállított nyelvet követik, és később maguktól nem változnak:
ha a Home Assistant akkor nem magyar volt, angolok
(`sensor.hungarian_transport_mav_route_index`, `…_volan_timetable`,
`…_city_timetables`, `…_daily_mav_check`).

Az összes attribútum leírása:
[Timetable sensors](../timetables.md#timetable-sensors).

---

## 10. Hibaelhárítás

![A hibasor, ha nincs elérhető BKK kulcs](images/hu/card-nokey.webp)

| Ezt látod | Ok | Megoldás |
| --- | --- | --- |
| *Nincs BKK kulcs: add meg a Hungarian transport integrációban vagy a kártyában.* | Egy BKK kártyának vagy a szerkesztő MÁV-állomáskeresőjének nincs kulcsa. | Add meg a kulcsot az integráció **Konfigurálás** pontjában vagy a kártyaszerkesztőben. |
| *A BKK kulcs érvénytelen (401/403).* | A BKK elutasítja a kulcsot. | Kérj új kulcsot, és add meg **A BKK kulcsot elutasították** ablakban vagy a **Konfigurálás** alatt. |
| *Nincs közelgő indulás.* | Az előretekintési időben nem indul semmi (gyakran éjjel). | Növeld az **Előretekintés** értékét, vagy ellenőrizd a megállókat. |
| *Nincs közvetlen járat erre a célra. Elérhető célok: …* | A célba nem megy közvetlen járat az indulási megállóból. | Válassz a felsorolt célok közül, vagy használd a tervezőt. |
| *A menetrend-index nem töltődött le (időtúllépés vagy hálózati hiba). A kártya a következő frissítésnél újra próbálja.* | A böngésző nem tudta letölteni a Volán vagy a helyi menetrendet. | Töltsd újra az oldalt. Ha marad, telepítsd újra a kiadást (HACS → Újraletöltés), és indítsd újra a Home Assistantot. |
| *A menetrend-index újabb (vN), mint amit ez a kártya ismer. Frissítsd a kártyát.* | A böngésző még a régi kártyát futtatja. | Töltsd újra az oldalt üres gyorsítótárral, vagy frissítsd az integrációt. |
| *A MÁV ELVIRA most nem válaszolt (…). A kártya a következő frissítésnél újra próbálja.* | A MÁV szervere lassú volt vagy nem érhető el, az integráció visszatartott egy kérést, vagy a Home Assistant éppen újraindult, és a MÁV útvonaltervezője (mavplusz.hu) sem adott vonatot. | Nincs teendő: a még el nem ment vonatok a kártyán maradnak, a sor a következő jó válasszal eltűnik. |
| *Győr: nincs MÁV állomáskód. Válaszd ki az állomást a kártyaszerkesztőben.* | Egy YAML-ben írt kártya azonosító nélkül nevez meg egy állomást, és BKK kulcs nélkül a kártya nem tudja kikeresni. | Válaszd ki az állomást a kártyaszerkesztőben, vagy add meg az azonosítóját (`destStopId: BKK_005…`). |
| Nincs **H** vagy **OB** jel a MÁV-sorokon | Az ELVIRA nem válaszolt; a vonatok és vágányok a mavplusz.hu-ról jönnek. | Nincs teendő: a jelek az ELVIRA következő válaszával visszajönnek. |
| Egy vonat térképe egyenes vonal az állomások között | Ehhez a vonathoz nincs útvonaladat. | Add hozzá a MÁV menetrendet ([3.4](#34-vonatútvonalak-a-térképen-opcionális)). |
| „Custom element doesn't exist” frissítés után | A böngésző az új kártya előtt töltötte be az oldalt. | Frissítés után indítsd újra a Home Assistantot, aztán töltsd újra az oldalt. |
| „Configuration error” minden kártyán egy Home Assistant-újraindítás után | Az oldal még az indulás közben töltődött be, mielőtt az integráció hozzáadta a kártyákat. | Az integráció a kártyákat Lovelace-erőforrásként is felveszi (Beállítások → Irányítópultok → Erőforrások, egy `/hungarian-transport/` bejegyzés), ezt az ilyen oldal is betölti; minden indulás után beállítja. Ha az erőforrások YAML-módban vannak, vedd fel kézzel a `/hungarian-transport/hungarian-transport-loader.js` modult, vagy töltsd újra az oldalt. |
| Hiányzik egy buszjárat, amiről tudsz | A hivatalos menetrendben nincs ilyen közvetlen járat (például a székesfehérvári buszok a Népligetről indulnak, nem Kelenföldről). | A kártya csak a hivatalos menetrendet mutatja. Átszállásos útért próbáld a tervezőt. |

---

## 11. Konfigurációs referencia

Mindent, amit a szerkesztő beállít, YAML-ban is megadhatsz.

### Indulási kártya

```yaml
type: custom:hungarian-transport-card
language: auto            # auto, hu vagy en
mav: true                 # vagy volan: true, vagy helyi: true és city: szeged
stopId: BKK_005501024
stopName: Budapest-Kelenföld
destKey: szekesfehervar
destName: Székesfehérvár
minutesAfter: 180         # 15–480
refresh: 45               # másodperc, legalább 20
```

| Kulcs | Alapérték | Leírás |
| --- | --- | --- |
| `language` | `auto` | `auto`, `hu` vagy `en`. |
| `design` | `table` | `ticket`: a következő járat nagyban, térképpel, alatta a többi. A tervezőn `coupons` és `times` is ([8.2](#82-jegy-vagy-táblázat)). A MOL Bubi térképkártyán itt `panels` adható meg. |
| `mapColor` | – | `gray`: a kártyán lévő kis térkép szürke, sötét témán sötét. Ha kihagyod, a térkép színes. |
| `headerBadges` | `false` | A cím mellett a táblán szereplő járatok jelvényei, a saját színükben (négy, utána „+N”). |
| `theme` | `ha` | Fejlécszínek: `ha`, `operator` vagy `bkk`, `mav`, `volan`, `mvk`, `szkt`, `tuke`, `vbusz`, `blaguss`, `bahart`, `kisvasut`, `thury`, `homm`, `paksbusz`, `tbusz`, `dkv`, `kaposbusz`, `fehervar`, `bkv`, `dunakomp`. |
| `name` | honnan → hová | A kártya címe. |
| `apiKey` | — | A kártya saját BKK kulcsa. Elavult, a 2.0-s verzióban megszűnik: a kulcs helye az integráció. |
| `mav` / `volan` / `helyi` | `false` | Üzemmód. Legfeljebb egy lehet bekapcsolva; ha egyik sem, BKK. |
| `city` | — | A helyi hálózat azonosítója `helyi` módhoz (`szeged`, `pecs`, `miskolc`, `szombathely`, …). |
| `stopId`, `stopName` | — | Az indulási megálló, a szerkesztő állítja be. Ha csak `stopName` és `destName` van megadva, a kártya név szerint keresi meg az azonosítókat. |
| `destKey`, `destName` | — | A cél, a szerkesztő állítja be. |
| `routeIds` | a szerkesztő tölti ki | A célba menő vonalak. |
| `minutesAfter` | `180` | Előretekintés percben (15–480). |
| `walkMinutes` | `0` | Séta a megállóig percben (legfeljebb 60): amelyik járatot már nem érnéd el, az nem látszik, és az előretekintés attól számít, hogy odaérsz. A tervező nem veszi figyelembe. |
| `refresh` | `45` | Ennyi másodpercenként tölt újra (legalább 20). |
| `favorites` | fő csomópontok | Saját gyorsgombok: `{ id, name }` elemek listája. |
| `volanIndex`, `cityIndex`, `mavIndex` | a kártya mellett | Más menetrend-indexek címe. |

### Tervező

```yaml
type: custom:hungarian-transit-stop-card-plan
language: auto
minutesAfter: 180
```

A tervező ugyanazokat a `language`, `design`, `mapColor`, `theme`, `name`, `apiKey` és
`minutesAfter` kulcsokat fogadja. A `nearEntity` (egy `person.`, `device_tracker.` vagy
`zone.` entitás) az, ahonnan a **Közelben** keres; nélküle a dashboardot
néző felhasználó személye. A két megállót magán a kártyán választod ki,
nem a szerkesztőben; YAML-ben a `stopId`, a `destKey` és a `destName` adja meg
őket előre (lásd [7.1](#71-a-tervező-hozzáadása)). A tervező minden szolgáltatót átfog, ezért a
szerkesztője nem kínálja a *Szolgáltató szerint* témát: válassz egy
szolgáltatót, vagy maradj a Home Assistant témájánál.
