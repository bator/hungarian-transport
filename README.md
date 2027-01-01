<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/bator/hungarian-transport/main/docs/banner/banner-en-dark.png">
  <img src="https://raw.githubusercontent.com/bator/hungarian-transport/main/docs/banner/banner-en-light.png" alt="Hungarian transport: departures, live vehicles and trip planning for Home Assistant. A map of Hungary with every MÁV line, Volán stop, city stop and BKK stop; 5,790 BKK stops, 1,150 MÁV stops, 18,681 Volán stops, 80 city and town networks." width="100%">
</picture>

# Hungarian transport

[![hacs][hacs-badge]][hacs-url]
[![release][release-badge]][release-url]

Home Assistant integration and dashboard cards for Hungarian public
transport: **BKK**, **MÁV**, **Volán**, some 20 city operators and the Volánbusz
local networks of some 60 towns. See the next
departures between two stops, follow a vehicle on the map, and plan a trip
across every network. In Hungarian and English.

| Departures | Route map |
| --- | --- |
| <picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/bator/hungarian-transport/main/docs/readme/departures-dark.webp"><img src="https://raw.githubusercontent.com/bator/hungarian-transport/main/docs/readme/departures-light.webp" alt="MÁV trains from Budapest-Kelenföld to Székesfehérvár as a ticket: the next one large with its route on a map, the later ones under it, with platforms"></picture> | <picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/bator/hungarian-transport/main/docs/readme/map-dark.webp"><img src="https://raw.githubusercontent.com/bator/hungarian-transport/main/docs/readme/map-light.webp" alt="Tram 2 on its route along the Danube, with its estimated position and the boarding and alighting stops"></picture> |

| Planner | Card editor |
| --- | --- |
| <picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/bator/hungarian-transport/main/docs/readme/planner-dark.webp"><img src="https://raw.githubusercontent.com/bator/hungarian-transport/main/docs/readme/planner-light.webp" alt="The planner with a transfer itinerary from Budapest-Keleti to Szeged, a coupon for each ride"></picture> | <picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/bator/hungarian-transport/main/docs/readme/editor-dark.webp"><img src="https://raw.githubusercontent.com/bator/hungarian-transport/main/docs/readme/editor-light.webp" alt="The card editor with its live preview"></picture> |

📖 **[User manual][manual-en]** · **[Felhasználói kézikönyv][manual-hu]**:
every screen, step by step, with screenshots.

## Features

- **Departure card:** the next departures between two stops, with live
  delays, platforms, seat-reservation and national-pass marks, accessibility
  and bike icons, and the ride time to the destination.
- **Four modes:** Budapest (BKK FUTÁR, live), MÁV trains, Volán coaches, and
  city networks (Debrecen, Miskolc, Pécs, Szeged, Kecskemét, Szombathely,
  Veszprém, the Budavári Sikló and the Zugligeti Libegő, the Balaton ferries in
  season, the Danube ferries and more).
- **Route map:** the trip's own route, where you get on and off, and the
  vehicle's live or estimated position.
- **Planner:** search any stop, street or town; live board, or itineraries
  with transfers for a time you pick, with a map and a timeline. It suggests
  the stops you use most.
- **Integration:** keeps your BKK key out of dashboards; asks mavplusz.hu
  for the Volán, city and MÁV boards and for live delays and positions
  (ELVIRA adds MÁV platforms and seat reservations); keeps the timetables
  current, with sensors and optional notifications.
- **Next departure sensors:** the next departure between two stops as a
  timestamp sensor, for automations (BKK from FUTÁR; Volán, MÁV and the
  city networks mavplusz.hu carries; the other city networks from their
  timetable; Home Assistant 2025.3 or newer), and the same board once with
  the `get_departures` action. Its delay and, for BKK, disruption events
  tell an automation when something changed. See the [manual][manual-en].
- **Service changes:** disruptions from BKK FUTÁR, the GTFS-Realtime feeds
  and Transitous, on the departure rows and the planner's rides. A BKK
  change opens on a map, with the stops and the section it closes.
- **MOL Bubi:** bikes and free docks at a Budapest bike-sharing station, as
  a sensor. Pick the station on a map: drop a pin and the nearest stations
  are listed first, with their distance.
  The **MOL Bubi map card** (`type: custom:hungarian-transport-bubi-card`)
  is set up in its own visual editor: pick the stations it shows (none:
  every station), whether the others stay on the map, the map, the list of
  the picked stations, grouping of nearby stations, height and refresh
  (YAML: `stations`, `show_others`, `show_map`, `show_list`, `cluster`, `scroll_zoom`,
  `height`, `refresh`, `title`). `design: panels` (new cards start with it) lets the
  map fill the card, with the sum and the station nearest home floating over it;
  without the key the title is above the map. Pins show the free bikes (green, amber
  under 3, red when empty, grey when closed or not known). Tap one: a panel at the
  map's foot shows the station's docks, a mark for each bike, e-bike and free dock,
  and an admin can add a sensor for it there. A row count set in a sections view's
  Layout tab goes before `height`: the map fills the card.
- **Any other GBFS system:** "Add another GBFS system (by URL)" takes the
  `gbfs.json` URL of any public GBFS feed (a city's bike share, Lime,
  nextbike…). With stations, pick one on the map as for MOL Bubi, and the
  map card shows the system (`system: gbfs_…`, listed in its editor);
  without stations, the free vehicles within a circle around a pin are counted.
  Outside Budapest no Hungarian system publishes an open feed yet (MOL
  Bubi is Budapest's only), so this is for the feeds an operator gives you.
- **Near me:** the planner offers the stops nearest to where you are.

<!-- ha-marketplace:exclude-start -->
## Install

Needs Home Assistant 2024.10.0 or newer. It is in the default catalog of the
Home Assistant Marketplace (**Settings → Marketplace**, built in since
2026.11) and of HACS (before that): search for **Hungarian transport** there,
or use the buttons.

1. Open it in your Home Assistant, and install it (in HACS: **Download**):

   [![Open your Home Assistant instance and open this repository in HACS.](https://my.home-assistant.io/badges/hacs_repository.svg)](https://my.home-assistant.io/redirect/hacs_repository/?owner=bator&repository=hungarian-transport&category=integration)

2. With HACS, restart Home Assistant. The Marketplace needs no restart for a
   first install and goes straight on to the setup.
3. Add the integration, and enter your free
   [BKK Open Data key](https://opendata.bkk.hu/data-sources) there (BKK
   cards need it, MÁV cards for the station search in the editor; Volán and
   city cards do not):

   [![Open your Home Assistant instance and start setting up Hungarian transport.](https://my.home-assistant.io/badges/config_flow_start.svg)](https://my.home-assistant.io/redirect/config_flow_start/?domain=hungarian_transport)

4. Add the **Hungarian transport** or the **Hungarian transit stop planner**
   card to a dashboard, and pick two stops in its editor.

Without the button of step 3: **Settings → Devices & services → Add
integration → Hungarian transport**.

Installed it earlier as a HACS **Dashboard** repository? Remove that
repository first, then install the **Integration** as above.
<!-- ha-marketplace:exclude-end -->

| Budapest (BKK) | Volán | City network |
| --- | --- | --- |
| <picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/bator/hungarian-transport/main/docs/readme/bkk-dark.webp"><img src="https://raw.githubusercontent.com/bator/hungarian-transport/main/docs/readme/bkk-light.webp" alt="Metro M4 and trams from Móricz Zsigmond körtér to Fővám tér"></picture> | <picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/bator/hungarian-transport/main/docs/readme/volan-dark.webp"><img src="https://raw.githubusercontent.com/bator/hungarian-transport/main/docs/readme/volan-light.webp" alt="Coaches from Népliget to Kecskemét"></picture> | <picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/bator/hungarian-transport/main/docs/readme/city-dark.webp"><img src="https://raw.githubusercontent.com/bator/hungarian-transport/main/docs/readme/city-light.webp" alt="Miskolc trams from Tiszai pályaudvar to Felső-Majláth"></picture> |

## Configuration

The editors set everything. In YAML:

```yaml
type: custom:hungarian-transport-card
mav: true                  # or volan: true, or helyi: true with city: szeged
stopId: BKK_005501024
stopName: Budapest-Kelenföld
destKey: szekesfehervar
destName: Székesfehérvár
minutesAfter: 180          # look-ahead, 15–480 minutes
theme: operator            # optional title colours, see below
headerBadges: true         # optional: the board's line badges beside the title
design: ticket             # optional: next departure large with its map; leave out for the table
mapColor: gray             # optional: the small map in grey; leave out for colour
```

```yaml
type: custom:hungarian-transit-stop-card-plan
design: times              # optional: ticket, coupons or times; leave out for the table
```

`theme` tints the card's title band (a soft tint on the card background
with a thin brand rule under it) and its accents (buttons, focus rings)
with an operator's colour, taken from its passenger site or journey
planner: `ha` (default, Home Assistant's own look), `operator`
(follows the card's source: BKK, MÁV, Volán or the city feed), or one of
`bkk`, `mav`, `volan`, `mvk`, `szkt`, `tuke`, `vbusz`, `blaguss`, `bahart`,
`kisvasut`, `thury`, `homm`, `paksbusz`, `tbusz`, `dkv`, `kaposbusz`, `fehervar`,
`bkv`, `dunakomp`. Background, text and status colours
stay with the Home Assistant theme, so light and dark mode both work. The
planner card keeps Home Assistant's look under `operator`. In the editor,
these are the **Theme** list and the **Line badges beside the title** switch,
both under **Appearance**.

Every option: [configuration reference][manual-config]. A key on the card
(`apiKey`) still works but is deprecated and will be removed in 2.0: every
Home Assistant user can read it from the dashboard, and Repairs lists the
dashboards that still hold one. Keep it in the integration.

## Data

| What | Source |
| --- | --- |
| Budapest buses, trams, metro, HÉV, suburban trains | [BKK FUTÁR](https://opendata.bkk.hu/), live; while FUTÁR does not answer (with a BKK key), the boards and trip details from [mavplusz.hu](https://mavplusz.hu/), MÁV's journey planner ([opt out][manual-settings] in the integration's options), else Transitous. See [BKK boards when FUTÁR fails](docs/realtime.md#bkk-boards-when-futár-fails) |
| MÁV trains | [mavplusz.hu](https://mavplusz.hu/), MÁV's journey planner, first (departures, live times; [opt out][manual-settings]); MÁV ELVIRA adds platforms and seat reservations and is the board when the planner cannot answer; BKK FUTÁR only without the integration. See [Departure boards from mavplusz.hu](docs/realtime.md#departure-boards-from-mavpluszhu) |
| Volán coaches | [mavplusz.hu](https://mavplusz.hu/) first, for the card's stops only; when it cannot answer, the national Volán GTFS ([opendata.utas.hu](https://opendata.utas.hu/), [KTI](https://gtfs.kti.hu/) as fallback), shipped with each release; between releases the index rebuilt weekly, fetched from GitHub Pages when it is newer ([opt out][timetables-pages] in the integration's options) |
| Live delays and positions outside Budapest (Volán, the Volánbusz towns, Veszprém, Miskolc, Paks, Debrecen, Orosháza, MÁV and GYSEV trains) | [mavplusz.hu](https://mavplusz.hu/), MÁV's journey planner, first, asked for the trips a card shows (every operator here but Orosháza; [opt out][manual-settings] in the integration's options); as its backup, and for Orosháza, the public GTFS-Realtime feeds [Transitous](https://github.com/public-transport/transitous/blob/main/feeds/hu.json) lists, most of them from [jbb.ghsq.de](https://jbb.ghsq.de/gtfs-feeds), Orosháza's from gpspositions.net. Fetched by the integration only while a card shows them, at most once a minute. Boards from mavplusz.hu also show its live times for the other networks it carries, where it has them. See [Live delays and positions](docs/realtime.md) |
| City networks | [mavplusz.hu](https://mavplusz.hu/) first for Pécs, Szeged, Szombathely, Debrecen, Miskolc, Veszprém, Paks, Kaposvár, Tatabánya, Kecskemét, the Volánbusz towns, the Bahart ferries and the Libegő; when it cannot answer, and always for Dombóvár, Budaörs, Hódmezővásárhely (when its operator has a current timetable), Kiskunhalas, Várpalota, Orosháza, Mór, Üröm, the Kecskemét narrow-gauge railway, the Sikló, the Dunakeszi, Szentendre and Szántód–Tihany ferries and BKV's tram depot trips, each operator's GTFS, shipped with each release; between releases the index rebuilt weekly, like Volán's |
| Stop search | Planner: [Transitous](https://transitous.org/) with the Volán and city indexes and BKK FUTÁR. Card editor: the Volán and city indexes, BKK FUTÁR for BKK and MÁV stops |
| Transfers | [Transitous](https://transitous.org/), BKK FUTÁR as fallback |
| MÁV train routes on the map | [MÁV GTFS][timetables-mav] matched to the OSM rails with pfaedle, shipped with each release built with the MÁV secrets; or add the feed yourself |
| MÁV train routes, daily | The same index built every morning from MÁV's newest feed, fetched from GitHub Pages (`bator.github.io`) when it is newer; [opt out][timetables-pages] in the integration's options. The same site serves the day's MÁV GTFS and its pfaedle-matched shapes for other uses |

A release is made for new code and ships the timetables current at that
time; a published release never changes. New timetables between releases
come from GitHub Pages, not as a new version: the integration installs the
Volán and city indexes rebuilt every week and the MÁV index rebuilt every
day. To refresh the timetables daily on your own Home Assistant, add the
MÁV feed, or read what an update message means, see [Timetables, train
routes and updates][timetables].

## Development

Card sources are ES modules in `src/`; `dist/` is the esbuild bundle (CI
checks it matches `npm run build`). The GTFS scripts in `scripts/` are
standard-library Python.

```bash
npm ci && npm run lint && npm run build && npm test
for t in scripts/test_*.py; do python3 "$t"; done
pip install -r requirements_test.txt && python -m pytest   # Python 3.13
```

A release is published by the Release workflow from main: `bump: patch`
for a stable release; the default `rev` makes a `-rev.N` prerelease with a
one-line description. A stable release needs `docs/releases/<version>.md`
on the commit being released, with the version in its first line, or the
run stops (write it before running the workflow).

## Credits

Timetables and live data: [BKK Open Data](https://opendata.bkk.hu/),
[mavplusz.hu](https://mavplusz.hu/) (MÁV's journey planner), the Volán GTFS
of [opendata.utas.hu](https://opendata.utas.hu/) and
[KTI](https://gtfs.kti.hu/), [MÁV-csoport](https://www.mavcsoport.hu/gtfs-igenybejelento)
(CC0), [Transitous](https://transitous.org/) and
[its sources](https://transitous.org/sources/), the GTFS-Realtime exports of
[jbb.ghsq.de](https://jbb.ghsq.de/gtfs-feeds), and the city operators MVK,
Tüke Busz, SZKT, Blaguss, V-Busz, Paksbusz, PTKE, Kecskeméti Kisvasút, HOMM,
Bahart, HVSZ, KKZRT, Halasbusz, T-Busz, THURY-BUSZ,
DKV (Debrecen), KeKo (Kecskemét), Orosháza Önkormányzat (its
gpspositions.net export) and Mór helyi járat – M-BUSSAL Kft.
([CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)). The
timetables of the Budavári Sikló, the Zugligeti Libegő, the Dunakeszi–Horány, Pásztor (Szentendre–Szigetmonostor)
and Szántód–Tihany ferries, the Üröm minibus, Dombóvár's buses (Inter
Tan-Ker) and BKV's tram pull-outs and pull-ins (with their live updates) are
[Máté Gyöngyösi's feeds](https://github.com/gy-mate/gtfs-feeds)
([CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)). Several city
feeds are fetched through [menetbrand](https://gtfs.menetbrand.com/).
Train routes matched to the rails with
[pfaedle](https://github.com/ad-freiburg/pfaedle) on
[OpenStreetMap](https://www.openstreetmap.org/copyright) data
(© OpenStreetMap contributors, ODbL).

## Star History

<a href="https://www.star-history.com/#bator/hungarian-transport&Date">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=bator/hungarian-transport&type=Date&theme=dark" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=bator/hungarian-transport&type=Date" />
   <img alt="Star History Chart" src="https://api.star-history.com/svg?repos=bator/hungarian-transport&type=Date" />
 </picture>
</a>

## License

MIT, see [LICENSE](LICENSE).

[hacs-badge]: https://img.shields.io/badge/HACS-Default-41BDF5.svg
[hacs-url]: https://github.com/hacs/integration
[release-badge]: https://img.shields.io/github/v/release/bator/hungarian-transport
[release-url]: https://github.com/bator/hungarian-transport/releases
[manual-en]: https://github.com/bator/hungarian-transport/blob/main/docs/manual/README.md
[manual-hu]: https://github.com/bator/hungarian-transport/blob/main/docs/manual/README.hu.md
[manual-config]: https://github.com/bator/hungarian-transport/blob/main/docs/manual/README.md#11-configuration-reference
[manual-settings]: https://github.com/bator/hungarian-transport/blob/main/docs/manual/README.md#31-settings
[timetables]: https://github.com/bator/hungarian-transport/blob/main/docs/timetables.md
[timetables-mav]: https://github.com/bator/hungarian-transport/blob/main/docs/timetables.md#máv-train-routes
[timetables-pages]: https://github.com/bator/hungarian-transport/blob/main/docs/timetables.md#options-privacy-and-notifications
