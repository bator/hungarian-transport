# User manual

**English** · [Magyar](README.hu.md)

This manual walks through every screen of the Hungarian transport
integration and its two dashboard cards: the **departure card**, which lists
the next departures between two stops, and the **planner**, which finds a
route between any two places in Hungary.

The screenshots show the real cards with the departures of an evening in
January 2027. Three things in them are not live: the sample in the editor's
preview, the vehicle on the BKK maps (its place comes from the timetable) and
the ♿, 🚲, **H** and **OB** marks of the MÁV rows, which are examples. Times,
delays and vehicles in your dashboard will of course differ.

## Contents

1. [What you get](#1-what-you-get)
2. [Installation](#2-installation)
3. [The integration](#3-the-integration)
4. [The departure card](#4-the-departure-card)
5. [Reading a departure row](#5-reading-a-departure-row)
6. [The route map](#6-the-route-map)
7. [The planner](#7-the-planner)
8. [Layout, language and themes](#8-layout-language-and-themes)
9. [Keeping timetables current](#9-keeping-timetables-current)
10. [Troubleshooting](#10-troubleshooting)
11. [Configuration reference](#11-configuration-reference)

---

## 1. What you get

| Part | What it does |
| --- | --- |
| **Hungarian transport integration** | Loads the cards into Home Assistant, keeps the BKK key out of your dashboards, asks MÁV's journey planner (mavplusz.hu) for the Volán, city and MÁV boards and live times, adds MÁV platforms and seat reservations (ELVIRA), and keeps the timetables current. |
| **Departure card** (`custom:hungarian-transport-card`) | The next departures between an origin and a destination: BKK, MÁV, Volán coaches or a city's local network. |
| **Planner** (`custom:hungarian-transit-stop-card-plan`) | Search any stop, street or town in Hungary, then see the live board between them, or itineraries with transfers for a chosen time. |

Where the data comes from:

| Service | Source | Live? |
| --- | --- | --- |
| Budapest buses, trams, trolleybuses, metro, HÉV, suburban trains | BKK FUTÁR; when FUTÁR fails, MÁV's journey planner (mavplusz.hu, with the mavplusz option on); when neither answers, BKK's timetable, updated weekly from GitHub | Yes, real-time positions and delays; without internet the timetable |
| MÁV trains | MÁV's journey planner (mavplusz.hu) first: departures, live times and platforms; MÁV ELVIRA adds seat reservations (and a platform the planner lacks), and is the board when the planner cannot answer (BKK FUTÁR only without the integration); when neither answers, MÁV's timetable in the integration's own index | Delays and platforms; without internet the timetable |
| Volán coaches | MÁV's journey planner (mavplusz.hu) first; when it cannot answer, the national Volán GTFS (opendata.utas.hu, KTI as fallback), shipped with the card and updated weekly from GitHub | Live times from the planner, delays and positions from the GTFS-Realtime feed, else the timetable |
| City networks (Szeged, Pécs, Miskolc, …) | MÁV's journey planner (mavplusz.hu) first for the networks it carries; each operator's GTFS, shipped with the card and updated weekly from GitHub, when it cannot answer and for the networks it lacks (Dombóvár, Budaörs, Hódmezővásárhely when its operator has a current timetable, Kiskunhalas, Várpalota, Orosháza, Mór, Üröm, the Kecskemét narrow-gauge railway, the Sikló, the Dunakeszi, Szentendre and Szántód–Tihany ferries and BKV's tram depot trips) | Live times from the planner, else the timetable (Szombathely real-time with the companion services) |
| Stop search and transfers | [Transitous](https://transitous.org/) ([its sources](https://transitous.org/sources/)), BKK FUTÁR as fallback | — |

Volán coaches, the Volánbusz town networks, Veszprém, Miskolc, Paks,
Debrecen, Orosháza and MÁV trains outside BKK's area also get live delays and
vehicle positions from public GTFS-Realtime feeds, through the integration
(the `hungarian_transport.realtime` action). Rows without live data keep the
timetable. Sources, terms and how often the feeds are asked:
[Live delays and positions](../realtime.md).

**Without internet** the BKK, Volán, city and MÁV cards, their next departure
sensors and the `get_departures` action go on from the timetables stored in
Home Assistant, without delays; the live boards are back by themselves with
the first answer after the outage. All four timetables come with the
installation, and the weekly timetables from GitHub keep them up to date
([3.1](#31-settings)). The planner needs a connection. Details:
[Without internet](../realtime.md#without-internet).

---

## 2. Installation

### 2.1 From the Marketplace or HACS

**Hungarian transport** is in the default catalog, no custom repository is
needed. From Home Assistant 2026.11 the catalog is built in as **Settings →
Marketplace**; before that it is HACS.

This button opens it in your own Home Assistant (the first time,
my.home-assistant.io asks for its address):

[![Open your Home Assistant instance and open this repository in HACS.](https://my.home-assistant.io/badges/hacs_repository.svg)](https://my.home-assistant.io/redirect/hacs_repository/?owner=bator&repository=hungarian-transport&category=integration)

- **Marketplace (2026.11 or newer):** install it. The setup starts by
  itself, without a restart. Later updates do need a restart.
- **HACS (older Home Assistant):** click **Download**, restart Home
  Assistant, then start the setup:

  [![Open your Home Assistant instance and start setting up Hungarian transport.](https://my.home-assistant.io/badges/config_flow_start.svg)](https://my.home-assistant.io/redirect/config_flow_start/?domain=hungarian_transport)

Without the buttons: search for **Hungarian transport** in the Marketplace or
in HACS; the setup is at **Settings → Devices & services → Add integration**.

> Upgrading from a version installed as a HACS **Dashboard** repository?
> Remove that repository first, then install the **Integration** as above.

The integration loads the card for you. You do **not** need to add a
Lovelace resource by hand.

### 2.2 The BKK key

BKK (Budapest) cards need a free BKK Open Data key. MÁV cards need it only
for the station search in the editor. Volán and city cards and the planner
work without one.

1. Sign up at <https://opendata.bkk.hu/data-sources> and copy your key.
2. Enter it when you add the integration, or later under
   **Settings → Devices & services → Hungarian transport → Configure**.

The recommended place for the key is the integration. Cards then reach BKK
through Home Assistant, so the key never appears in a dashboard
configuration or in the browser, and several cards share one request.

You can also give one card its own key in the card editor (see
[4.2](#42-the-bkk-key-in-the-editor)). A card's own key wins over the
integration's. It is deprecated and will be removed in 2.0.

### 2.3 Manual install (card only)

Unzip `hungarian-transport-frontend.zip` from a
[GitHub release](https://github.com/bator/hungarian-transport/releases) into
`/config/www/hungarian-transport/`, then add the resource
`/local/hungarian-transport/hungarian-transport.js` with type **JavaScript
module**. This installs the cards and timetables only, without the integration's
services (mavplusz.hu boards, MÁV platforms and seat reservations, live
delays).

---

## 3. The integration

### 3.1 Settings

**Settings → Devices & services → Hungarian transport → Configure** opens
the options: the BKK key, the live data switch, and the closed groups
**Timetable updates** and **Notifications**.

- **BKK key**: enter it and save; the integration reloads and every card
  uses it. The field hides the key while you type. Once a key is stored, the
  field moves into the closed **BKK key, saved** group and only replaces it:
  left empty, the stored key stays (it is never shown).
- **Live data from MÁV's planner (mavplusz.hu)** (on by default): while a
  card is shown, the integration asks MÁV's journey planner at
  `mavplusz.hu` for the departure board of a Volán, city or MÁV card
  first (only the card's stops, its look-ahead and its row count; the
  timetables and ELVIRA when it cannot answer), and for the live delays
  and vehicle positions of the trips it shows: MÁV and GYSEV trains, Volán intercity and Volánbusz local buses,
  Paks, Debrecen, Veszprém and Miskolc. Each
  [next departure sensor](#35-next-departure-sensors-automations) of an
  operator mavplusz.hu carries also asks for its own stops once a minute,
  with or without a card open.
  The boards of the other city
  networks carry the planner's live times where it has them (Szeged and
  Szombathely when this was written; Pécs, Kaposvár, Tatabánya and
  Kecskemét had none). It sends stop ids with their
  coordinates and names, trip ids, route ids and service dates, no
  personal data and no key; with a BKK key, and only
  while BKK FUTÁR does not answer, also the ids of the Budapest stops and
  trips the cards and the BKK sensors show, so their boards still come with live times.
  Untick it and Home Assistant sends nothing more to `mavplusz.hu`:
  the boards come from the timetables and ELVIRA, trains and buses read
  only the GTFS-Realtime feeds, and a Budapest
  board FUTÁR cannot answer is filled from Transitous. A request still
  waiting to go when you save (one queued behind another card's) is not
  sent either; one already sent gets its answer. See
  [Live delays and positions](../realtime.md).
- **Timetable updates**, **Trains, every day** (on by default): once a day the
  integration checks `bator.github.io` for the train route index built that
  day from MÁV's newest timetable, and uses it when it is newer than the
  one in use. Untick it to stay on the release's index; Home
  Assistant then makes no such request. See
  [The daily MÁV index](../timetables.md#the-daily-máv-index).
- **Buses and town lines, every week** (on by default): in the
  same daily check, right after the MÁV index, the integration reads which
  Volán and city timetables `bator.github.io` has (rebuilt there every
  week) and installs those that are newer than the ones in use, so new
  timetables arrive without an update of the integration. BKK's timetable
  comes the same way (0.6 MB), only for the departures shown without
  internet; releases do not ship it. Only what a signed manifest lists is
  installed, and the city timetables of a newer release stay until the site
  has been rebuilt with it. A timetable you
  built yourself from newer feeds stays. Untick it to stay on the
  release's timetables; Home Assistant then makes no such request. See
  [The Volán and city indexes](../timetables.md#the-volán-and-city-indexes).
- **Time of the check** (06:00 by default): the local time of that check
  (up to 5 minutes later); it also runs once 10–20 minutes after Home
  Assistant starts and after you save these options. A MÁV check that
  fails (GitHub unreachable, a build of your own feed running) is tried
  again every 20 minutes, up to 6 times; the Volán and city part every 30
  minutes, up to 3 times. The day's index is usually on GitHub
  around midday, so while the one there is still of an earlier day the
  check looks again every 2–3 hours, up to 4 times, until midnight.
- **Notifications**, **Notify me about new timetables** (off by default): a
  persistent notification when a new daily MÁV index is installed, when new
  Volán or city timetables are installed from GitHub, when an update of the
  integration ships new Volán, city or MÁV timetables, and once when the daily
  index fails on 3 consecutive days (an index on GitHub not rebuilt for 3 days
  counts as failing).
- **Send it here too** (optional): a service such as `script.ertesit`
  or `notify.mobile_app_iphone`, called with `title` and `message` next to
  the notifications about shipped timetables, timetables installed from
  GitHub and failures; the title starts with Hungarian transport. Pick it from the
  list of scripts and notify services, or type another one; only
  **— none —** means persistent notifications only. The form refuses a name
  that is not `domain.service` (a typed `None` too) or a service Home
  Assistant does not have. A stored service that is gone shows as
  *(missing)* and stays until you pick another, so the other options can
  still be saved.
- **Send the daily train timetable there too** (off by default): MÁV
  publishes almost every day, so a new daily index only creates the
  persistent notification unless this is on; then the service is called for
  it too.

When BKK rejects the stored key (revoked or expired), Home Assistant asks
for a new one: a **BKK key rejected** prompt appears under
**Settings → Devices & services**. Enter a new key there, or leave it empty
to switch BKK access off. Until then the cards show the error instead of
sending the rejected key again and again. The key is tried again every 15
minutes: if BKK takes it again (the rejection was a passing error), the
prompt goes away by itself.

### 3.2 Repairs messages

These appear under **Settings → Repairs**.

| Message | Meaning | What to do |
| --- | --- | --- |
| **Frontend assets missing** | The card files are not where the integration expects them. | Reinstall the release from HACS (or the `hungarian-transport.zip` release asset), then restart. |
| **MÁV route index not built** | The MÁV timetable you added could not be turned into train routes. | Add a new feed, upload one, or run the **Rebuild MÁV route index** action. |
| **BKK key on a dashboard card** | A card on the dashboards it names still holds its own key (`apiKey`), which every logged-in user can read. | Enter the key under **Configure** and remove `apiKey` from those cards; the message goes once none is left. |

### 3.3 Actions

You can try these under **Developer tools → Actions**.

| Action | What it does |
| --- | --- |
| `hungarian_transport.elvira_between` | MÁV departures between two stations, with platforms, seat-reservation flags and cancelled trains marked. Takes two nine-digit MÁV station codes and a look-ahead in minutes (15–480), optionally from a later start (`at`, Unix time) instead of now. |
| `hungarian_transport.futar` | A BKK FUTÁR request with the integration's key. The cards use it; it exists only while a key is set. |
| `hungarian_transport.rebuild_mav_index` | Builds the train route index from `/config/hungarian-transport/mav-gtfs.zip` and checks every trip against it. |
| `hungarian_transport.planner_board` | **Get a departure board from mavplusz.hu**: the departures of a Volán, city or MÁV card's stop (to its destination) from MÁV's journey planner, with live times. The cards use it first; see [Departure boards from mavplusz.hu](../realtime.md#departure-boards-from-mavpluszhu). |
| `hungarian_transport.realtime` | **Get live delays and positions**: the delay at given stops and the vehicle's position for up to 40 trips of one operator, from its GTFS-Realtime feed. The cards use it; see [Live delays and positions](../realtime.md). |
| `hungarian_transport.get_departures` | **Get the next departures** between two stops once, as a next departure sensor (see [3.5](#35-next-departure-sensors-automations)) would show them, without creating one: for scripts, notifications and voice assistants. Takes the operator, the stops, the look-ahead, the lines and how many (1–10). |

### 3.4 Train routes on the map (optional)

Releases ship a train route index, and with the **Daily MÁV route index**
option on (see [3.1](#31-settings)) the integration keeps it at most a day
behind MÁV's timetable: nothing to do. The steps below are for a timetable
of your own, or with that option off. Without any index, a train's map uses
a live lookup that sometimes finds nothing. MÁV publishes its full timetable
(GTFS, CC0 licence) to registered users. With it, every train in Hungary
draws its own route.

1. Register at <https://www.mavcsoport.hu/gtfs-igenybejelento>. MÁV emails a
   download address and a login.
2. Download `gtfsMavMenetrend.zip`.
3. Put it at `/config/hungarian-transport/mav-gtfs.zip`, for example with
   the **File editor** app: open (or create) the `hungarian-transport`
   folder, upload the file, rename it to `mav-gtfs.zip`.
4. Run **Rebuild MÁV route index**, or upload the feed. A restart is enough
   only when your feed is newer than the index that came with the release:
   at startup the newer feed wins, and an older or expired feed is not built.

The build checks every trip: each station must lie within 300 m of the
drawn route. If the check fails, the previous index stays in use and a
notification tells you why. For routes that follow the tracks exactly, see
[MÁV train routes](../timetables.md#máv-train-routes).

### 3.5 Next departure sensors (automations)

From Home Assistant 2025.3 the integration can keep a sensor with the next
departure between two stops, for automations and notifications. Go to
**Settings → Devices & services → Hungarian transport** and click **Add next
departure sensor**. Pick the operator (Volán, MÁV / GYSEV, or a city network
that mavplusz.hu carries), then type the stops as mavplusz.hu names them:
`Székesfehérvár, autóbusz-állomás`, `Budapest-Kelenföld`; for a city network
the town can be left out (`Árkád`). The destination, the look-ahead
(15–480 minutes, 180 by default) and the lines (comma-separated) are
optional. The stops are checked with mavplusz.hu before the sensor is saved.
To change the stops, the look-ahead or the lines later, click the cog beside
the sensor there: its entities, their history and your automations stay. For
another operator add a new sensor.

Each sensor is a device of its own with one timestamp sensor: its state is
the next departure (live when the planner has the delay), and its attributes
are `line`, `train`, `headsign`, `platform`, `scheduled`, `delay` (minutes),
`realtime`, `arrival`, `travel_time` (minutes), `alerts` (BKK only: FUTÁR's
service changes for the departure or the stop) and `departures`, the next
five. It asks mavplusz.hu once a minute, through the same limit as the
cards, and needs the **Live data from MÁV's planner** option on. While
mavplusz.hu is busy, the departures already known stand in for up to 15
minutes. When mavplusz.hu cannot be reached for three minutes (no internet),
the sensor goes on from the timetable stored in Home Assistant: those
departures have
`timetable_only: true` and no delays, until mavplusz.hu answers again. It is
unavailable only when there is no valid timetable of the operator. The limit is twelve different boards a minute, about
twelve sensors, or nine open cards at the default refresh. With more of them
they take turns, so each is refreshed less often.

**BKK (Budapest):** pick **BKK (Budapest, FUTÁR)** and name the stops as
FUTÁR (the BKK app) does, `Móricz Zsigmond körtér M`, `Széll Kálmán tér M`,
or give a FUTÁR stop id (`BKK_F00941`). It needs a BKK Open Data key in the
integration's options, but not the **Live data from MÁV's planner** option. The
sensor reads FUTÁR's live board through the same key, cache and limit as the
cards, and with a destination keeps only the trips that stop there later (each
trip's stops are read once and kept for half an hour). While FUTÁR fails, its
mavplusz.hu fallback answers as it does for the cards. When a name is several
stops of the city and only some of their boards fail, the departures already
known from those stand in for up to 15 minutes. A very busy stop's board ends
after about 60 departures, so with a far look-ahead its last rows may be
missing.

**City networks mavplusz.hu does not carry** (the entries marked
*timetable* in the list, such as Dombóvár, Orosháza or the Szántód–Tihany
ferry): the sensor reads the city timetable the cards use, kept current by
the weekly timetables. Name the stops as the departure card's editor lists
them (`Autóbusz-állomás`, `Városi uszoda`). These sensors have no live times
and need neither a key nor the **Live data from MÁV's planner** option. Once
the stored timetable has ended, the sensor is unavailable until a newer one
arrives. The `timetable_until` attribute is the timetable's last day
(`2027-01-06`).

```yaml
triggers:
  - trigger: template
    value_template: >-
      {{ ((as_timestamp(states('sensor.szekesfehervar_autobusz_allomas_veszprem_autobusz_allomas_next_departure'), 0)
          - as_timestamp(now())) / 60) | int == 15 }}
actions:
  - action: notify.notify
    data:
      message: >-
        {{ state_attr('sensor.szekesfehervar_autobusz_allomas_veszprem_autobusz_allomas_next_departure', 'line') }}
        leaves in 15 minutes.
```

**Delays and disruptions as events.** Next to the sensor its device has event
entities, for a notification only when something changed:

- **Delay:** one of the next five departures got 5 minutes late, and again at
  each further 5 minutes (10, 15, …). A delay that shrinks sends nothing.
  Networks read from a timetable have no live times, so no such event.
- **Disruption** (BKK only): FUTÁR published a new service change about one of
  those departures or the stop.

The event's attributes are the departure's, as on the sensor; `departures`
lists every departure that got late at once, `alerts` the new texts. A
disruption of the stop itself is sent with no departure on the board too, then
with the texts alone. What is late already when Home Assistant starts, or the
integration reloads, is not sent again; nor is a service change known in the
last eight days, of a line that runs on weekdays only for one. Only delays of 10 minutes or more:

```yaml
triggers:
  - trigger: state
    entity_id: event.szekesfehervar_autobusz_allomas_veszprem_autobusz_allomas_delay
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
        {{ d.line }} is {{ d.delay }} minutes late.
        {% endfor %}
```

The same board without a sensor, for a script or a voice assistant:

```yaml
action: hungarian_transport.get_departures
data:
  feed: bkk
  origin: Móricz Zsigmond körtér M
  destination: Széll Kálmán tér M
  limit: 3
response_variable: board
```

`board.departures` lists the departures with the sensor's attributes; with no
board it is empty and `board.error` says why (the action's description lists
the codes).

### 3.6 MOL Bubi stations

From Home Assistant 2025.3, **Add MOL Bubi station** on the same page adds a
sensor with the bikes available at one MOL Bubi (Budapest bike sharing)
station. Type the station's name as the MOL Bubi app shows it (part of it is
enough when only one station has it) or its station id. The state is the
bikes there; the attributes are `ebikes`, `docks` (free docks), `capacity`,
`renting`, `returning` and the station's `latitude` and `longitude`, so it
shows on the map. The integration reads MOL Bubi's public GBFS feed
(`gbfs.urbansharing.com`, no key) once a minute for all stations together;
nothing but the requests is sent. A station that has not reported for 30
minutes is unavailable.

Donkey Republic's Budapest feed lists no station since December 2026, so
**Add Donkey Republic station** is no longer offered; a sensor or card
added before stays. Such a sensor reads Donkey Republic's public GBFS 3.0
feed (`stables.donkey.bike`, no key), and a map card with `system: donkey`
still shows its stations. The editor's **System** field offers Donkey only
on a card that already shows it, not on a new one.

Dott's Budapest feed has answered "region offline" since December 2026, so
**Add Dott vehicles nearby** is no longer offered; a sensor added before
stays. The same sensor for any other free-floating GBFS feed is added by
its URL. It counts the free e-scooters and e-bikes
within a circle: drag the pin and size the circle (at most 5 km in radius), and
optionally name it (Home, Office). The state is the vehicles inside; the
attributes are `scooters`, `bikes`, `radius`, and the nearest one's
distance (`nearest_m`), kind, range and place. Until the feed's vehicle
types have been read once, `scooters`, `bikes` and the kind are left out
rather than given as 0. A sensor added by URL reads
that system's feed; one of the Dott sensors added before reads Dott's
public GBFS feed for Hungary (`gbfs.api.ridedott.com`, no key). Each feed
is read once a minute for all its sensors together; reserved and disabled
vehicles are left out.

---

## 4. The departure card

### 4.1 Adding the card

1. Open a dashboard, choose **Edit dashboard → Add card**.
2. Search for **Hungarian transport** and pick it.

From Home Assistant 2026.6 there is a shorter way when you have a
[next departure sensor](#35-next-departure-sensors-automations): choose the
sensor in the same window instead of a card, and the card is offered for it
under *Community*, with the sensor's operator and stops. A sensor without a destination,
or one set by a FUTÁR stop id, has no such offer; nor has a MÁV or GYSEV
sensor while the integration has no BKK key, which the card needs to find
the stations by name.

The editor opens with the card's live preview next to it, which shows every
choice at once. Until you pick two stops, a sample stands there, so the theme,
the layout and the map colour show on it too. The dashboard never shows the
sample.

![The card editor for a new card, with a sample in the preview](images/en/editor-empty.webp)

The editor fields, from top to bottom:

| Field | What it does |
| --- | --- |
| **BKK / MÁV / Volán / Local** | Whose departures the card shows. |
| **City** | Only with Local: which city's network. |
| **BKK key** | Only while there is no working key ([4.2](#42-the-bkk-key-in-the-editor)). |
| **From** | The stop you leave from, with the main hubs as buttons until you pick one. With Local a click lists every stop of the city; typing filters it. MÁV, Volán and BKK need two letters of the name first. |
| **To** | Only stops that a vehicle from the first one actually reaches. A click lists them, the first 50 when there are more; type a name to find the rest. The cross in either field clears it. |
| **Look-ahead** | How far ahead to list departures: 30 minutes to 8 hours, 3 hours by default. In YAML any value from 15 to 480 minutes works. |
| **Walk to the stop** | Hides the departures you would no longer catch: with 8 minutes set, one leaving in 7 minutes is not shown. The live time counts, so a late bus stays on the list longer. The look-ahead counts from when you get to the stop. *Show all* by default: every departure is shown. In YAML up to 60. |

The rest is how the card looks, folded away under **Appearance**:

| Field | What it does |
| --- | --- |
| *Ticket, with a map* or *Table* | The card's layout ([8.2](#82-ticket-or-table)). |
| **Grey map** | The small map on the card without its colours. Shown only when the layout has a map. |
| **Name (optional)** | The card title. Empty means "origin → destination". The editor fills it in when you pick stops, and keeps a title you typed yourself. |
| **Line badges beside the title** | Shows the board's lines as badges next to the card title. Off by default. |
| **Theme** | *Home Assistant theme* keeps the card as it is. *By operator* colours the title like the source's passenger site (BKK, MÁV, Volán, city operator); or pick one operator. |
| **Language** | *Automatic* follows your Home Assistant language. You can pin Hungarian or English. |

### 4.2 The BKK key in the editor

When the integration holds the key, a line at the bottom of the editor says
so. Without one, a **BKK key** field appears with a link to the free
sign-up. **Show** reveals what you typed.

![The editor asking for a BKK key, with the sign-up link](images/en/editor-key.webp)

Once the key works, the field folds away and a **Change** link stays. If BKK
rejects the key, the field comes back with an error.

Without a key in the integration, the editor borrows the key of another card
on the same dashboard for its searches and says so; it does not save that key
into the new card. A key on a card is deprecated and will be removed in 2.0:
the editor shows a note while the card's YAML holds one, in every mode, and
**Settings → Repairs** names the dashboards that still hold one.

### 4.3 The four modes

| Mode | Shows | Needs the BKK key |
| --- | --- | --- |
| **BKK** | Budapest buses, trams, trolleybuses, metro, HÉV | Yes |
| **MÁV** | Trains between two stations | Only for the station search in the editor |
| **Volán** | Long-distance and regional coaches | No |
| **Local** | One city's own network | No |

### 4.4 Step by step: a MÁV card

Pick **MÁV**, then type part of the station name into **From**.

![Typing "Kelenföld" into From in MÁV mode](images/en/editor-mav-search.webp)

Click the station. Then click into **To**: it lists every
station a train from the origin reaches directly. Type to filter the list.

![The list of stations reachable from Budapest-Kelenföld](images/en/editor-mav-dests.webp)

Pick the destination. The card title becomes "origin → destination", and the
preview fills with the next trains.

![The finished MÁV card in the editor, with the live preview](images/en/editor-mav-done.webp)

Click **Save**. The card on the dashboard looks like this:

![MÁV card: trains from Budapest-Kelenföld to Székesfehérvár](images/en/card-mav.webp)

Every train that stops at both stations is listed: suburban trains (Z30,
G43), InterCity trains and named trains (TÓPART, BAKONY) that run further.
Each row shows the train's own terminus. A train MÁV lists only by its
number shows its kind: **SV** sebesvonat, **Gy** gyorsvonat, **Sz**
személyvonat. When MÁV does not answer a refresh, the card keeps the trains
that are still due and says why above them.

### 4.5 A BKK card

With **BKK**, the card shows Budapest public transport. Here: every
line from Móricz Zsigmond körtér to Fővám tér (M4 metro, trams 47 and 49):

![BKK card: M4 metro and trams from Móricz Zsigmond körtér to Fővám tér](images/en/card-bkk.webp)

A red time means the vehicle runs late; the scheduled time is struck
through next to it. When BKK does not answer a refresh, or only for some of
the stop's platforms, the card keeps the departures that are still due and
says why above them.

### 4.6 A Volán card

Pick **Volán** and two coach stops. Coach timetables come from the
national GTFS, so they work without a BKK key, and the editor hides the key
line in this mode.

![Volán mode in the editor: Népliget to Kecskemét bus station](images/en/editor-volan-done.webp)

With a 240-minute look-ahead, the card on the dashboard:

![Volán card: coaches from Budapest Népliget to Kecskemét](images/en/card-volan.webp)

### 4.7 A local city card

Pick **Local**, choose the city, then the two stops.

![Local mode with Miskolc selected, typing a stop into From](images/en/editor-city-search.webp)

**Look-ahead** sets how far ahead the card lists departures. Here
*1 hour* keeps the list of trams short:

![Local card in the editor: trams in Miskolc, 60-minute look-ahead](images/en/editor-city-done.webp)

The available cities include Debrecen, Miskolc, Pécs, Szeged, Kecskemét,
Szombathely, Veszprém, Paks, Dombóvár, Budaörs, Hódmezővásárhely (when its operator has a current
timetable), Kaposvár,
Kiskunhalas, Mór, Orosháza, Székesfehérvár, Tatabánya, Várpalota, Üröm, the
Kecskemét narrow-gauge railway, the Budavári Sikló and the Zugligeti Libegő
(under Budapest), the Bahart Balaton ferries, the Dunakeszi–Horány and the
Pásztor (Szentendre–Szigetmonostor) ferries, and Volánbusz local networks such
as Sopron or Eger.

![Miskolc trams from Tiszai pályaudvar to Felső-Majláth](images/en/card-city.webp)

---

## 5. Reading a departure row

This section shows the **Table** layout; the ticket has the same data
arranged differently ([8.2](#82-ticket-or-table)).

![Close-up of a MÁV row with the seat-reservation tooltip](images/en/card-mav-tooltip.webp)

From left to right:

| Part | Meaning |
| --- | --- |
| Vehicle icon | Bus, tram, trolleybus, metro, train, ferry or aerial lift (the Libegő; the Sikló shows the tram). |
| Line badge | The line in its own colours (Budapest suburban train colours for S, G and Z lines). |
| Headsign | Where the vehicle goes. Trains add their number in grey, unless the badge shows it already. |
| Blue box | The platform (MÁV: from mavplusz.hu, else from ELVIRA). |
| Outlined code | On a tram, bus or metro row, the stop's stand code from FUTÁR (B1, say). |
| ♿ | Wheelchair accessible, low-floor vehicle. |
| 🚲 | Bikes allowed. |
| **H** | Seat reservation required. The tooltip says when 2nd class needs none on a domestic section. |
| **OB** | Next to **H**: the train is valid with the national pass (Országbérlet). |
| ⚠ | A service change (disruption, diversion, replacement bus) for this departure. The tooltip names it; the yellow box above the rows lists the board's. Where BKK says where the change is, a click on the mark opens [its map](#the-map-of-a-service-change). |
| Map pin | Opens the route map (see [section 6](#6-the-route-map)). Clicking anywhere on the row does the same. |
| Time | Departure time. **Red** when late, with the scheduled time struck through and the delay under it (*+2 min*); from 5 minutes on, a red bar marks the row's edge too. **Green** when early. |
| Countdown | Minutes until departure, or *now*. |
| Grey minutes below | Travel time to your destination. |

Hover over (or focus with the keyboard) any mark to see its explanation, as with **H** above.

How the card refreshes:

- Departures reload every 45 seconds (`refresh`, at least 20).
- The countdowns update every 15 seconds without a new request.
- A departure stays for one minute after it was due, then drops off.
- When the browser tab is hidden, the card stops polling and catches up when
  you come back.

---

## 6. The route map

Click a row or its map pin. A map opens with the vehicle's route. The
pictures show it from a **Table** card; from a ticket
([8.2](#82-ticket-or-table)) the map fills the window, with the ride's
details on a panel over it.

![Map of tram 49 with its estimated position, boarding and alighting stops](images/en/map-bkk.webp)

| On the map | Meaning |
| --- | --- |
| Coloured line | The trip's full route, in the line's colour. |
| Dot with the line's badge and stop name | Where you board. |
| White ring with the stop name | Where you get off. |
| Round vehicle marker with a halo | Live GPS position (BKK FUTÁR, or the operator's GTFS-Realtime feed for Volán, city and MÁV rows). |
| Vehicle marker with a dashed border | Position estimated from the timetable; before its first departure the vehicle waits at its first stop ("Waiting to depart"). |

The header names the line, its destination and the vehicle type (and model,
when BKK knows it). The footer sums up the map: route, boarding, alighting,
live or estimated position, how far the vehicle is to your stop, its
expected time and the scheduled one.

Trains draw their own route (best with the MÁV timetable added, see
[3.4](#34-train-routes-on-the-map-optional)):

![Map of a MÁV train from Kelenföld](images/en/map-mav.webp)

Volán coaches and city lines draw the trip's route from `mavplusz.hu` while
the **Live data from MÁV's planner** option is on. Without it, or when
`mavplusz.hu` has no answer, the route comes from the operator's own timetable
data, without any third-party service:

![Map of a Volán coach from Népliget to Kecskemét](images/en/map-volan.webp)

![Map of a Miskolc tram](images/en/map-city.webp)

The background of every map, the planner's too, comes from OpenStreetMap
France: your browser loads its tiles from `tile.openstreetmap.fr`, whatever
the **Live data from MÁV's planner** option is. When those tiles fail, Home
Assistant's own tile proxy stands in (Home Assistant 2026.9 or newer).

Close the map with **×** or the **Escape** key. Zoom with the **+** and
**−** buttons, the mouse wheel or two fingers. The map's credit line folds into
the **i** button in the corner after five seconds; point at it (or tap it) to
see it again. With Home Assistant's tile proxy the line always stays.

### The map of a service change

BKK says which lines and stops a service change affects. Open the yellow box
above the rows and click **Map** at the change, or click the ⚠ mark of a row:

| On the map | Meaning |
| --- | --- |
| Yellow disc with a red × | The affected line does not stop here. |
| Yellow disc with an exclamation mark | An affected stop where the line still calls. |
| Strong line | The affected section of the line. |
| Pale line | The rest of the line, for orientation. |

The header shows when the change is in force, the line below it which lines it
affects. Up to four stops are named on the map; with more, click a stop and
its name appears in the corner of the map. Changes from the other operators have no map:
the card shows them as text.

---

## 7. The planner

The planner searches every operator at once: BKK, MÁV, Volán and the city
networks. It needs no mode and no BKK key; with a key it also finds BKK
stops by name.

### 7.1 Adding the planner

Add the card **Hungarian transit stop planner**. Its editor sets only the
language, the theme, the layout and the name (the Theme list has no *By operator*).
Origin, destination and look-ahead are picked on the card itself. In YAML,
`stopId`, `destKey`, `destName` and `minutesAfter` still set what the card
opens with. `destKey` is needed: without it the card waits for a
destination and lists nothing. It is the key the card stores when you pick
a destination; pick one once, then copy `destKey` from the card's YAML
(**Show code editor**).

![The planner's editor](images/en/planner-editor.webp)

### 7.2 Picking places

A new planner has a **From** and a **To** field. Type a stop,
a street with house number, a town or a place.

![A new, empty planner](images/en/planner-new.webp)

The hits show the town, and mark addresses and places, so stops with the
same name in different towns stay apart. Type the town as well to get its
stops first ("Pécs Kossuth tér"). City stops and map hits have the
town in brackets ("Kossuth tér (Pécs)"); Volán stops keep their own name,
which starts with the town ("Abony, Kossuth tér"):

![Searching for "Fő tér" lists squares in many towns](images/en/planner-search.webp)

Once both are picked, the fields fold away and the card's title becomes the
route itself ("Budapest-Keleti → Szeged"), with a small line under it saying
what the card shows: the live board or the itineraries for a time. The swap
button (⇅) beside the title exchanges origin and destination. The pencil (✎)
opens the fields again; the tick (✓), a new destination or a swap folds them
back. **Clear** clears both.

### 7.3 Your own suggestions

Under **From**, the planner suggests the stops *you* pick most often. The
letter in front shows the network: **B** BKK, **M** MÁV, **V** Volán,
**H** city network.

![Origin suggestions from the user's own history](images/en/planner-suggestions.webp)

- Every origin and destination you pick counts. Frequent and recent stops
  come first; an old count halves every 30 days.
- The list is stored per Home Assistant user, so your phone and tablet show
  the same suggestions, and other users do not see yours.
- A new user sees no suggestions until they pick a stop.
- **Near me** (first in the row) lists the stops within 1 km of where your
  Home Assistant person is (the Companion app's location; or the card's
  `nearEntity`), nearest first, with the distance. It shows only while that
  place has coordinates. Clicking it sends those exact coordinates from your
  browser to Transitous (`api.transitous.org`), which finds the BKK and MÁV
  stops there; nothing is sent before the click. The planner also sends
  Transitous the text you type into the search fields and the places of the
  trips it plans. Each of these requests carries your Home Assistant's address
  (the host, not the dashboard's path) as its `Referer`: Transitous asks
  browser apps for one and slows or refuses requests without it.

A ride of an itinerary with a service change (from Transitous) shows it in a
yellow box under the ride, linked where the operator gives a link.

### 7.4 Now: the live board

Sections 7.4 and 7.5 show the **Table** layout
([8.2](#82-ticket-or-table)). On a ticket, tap the map on top instead of
**Map**, and **Details** unfolds the timeline. In the **Departure and
arrival** layout the time is one line on top of the card ("Leaving now"): a
tap on it opens the pills. The **Coupons** have no pills: tap the departure
or the arrival time on the ticket, scroll to the day, hour and minute, then
**Done**. The × beside the time you set, or **Now** under the wheels, goes
back to leaving now. The look-ahead and **Clear route** are under the pencil.
Until two stops are picked, the ticket is blank: tap your frequent stops, the
first is where you start, the second where you go. A stop goes into the
framed field, and the × in a field empties it.

The row of pills under the title picks what the planner shows: **Now**,
**Depart** or **Arrive**, then the look-ahead or the time.

With **Now** selected, the planner shows every direct departure between the
two places as a striped table, with the same columns as the departure card,
whichever operator runs it. The drop-down beside the pills (such as **3 h**)
sets how far ahead it looks. **Map** draws the first departure's route.

![The planner's live board from Kelenföld to Székesfehérvár](images/en/planner-now.webp)

When there is no direct service, or a route with a transfer arrives
earlier, the planner shows that itinerary (titled **With a transfer**,
**Direct** or **On foot**), with a small map and every leg on a timeline:

![A transfer itinerary from Budapest-Keleti to Szeged](images/en/planner-transfer.webp)

The timeline lists each walk, wait and ride: the time, the stop, the line
badge and its destination, the ride time, and where you get off.

**Map** opens the large map with every leg in its own colour:

![The full itinerary map](images/en/planner-fullmap.webp)

### 7.5 Depart and Arrive: itineraries for a time

Choose **Depart** or **Arrive**, then pick the day (today, tomorrow or the
next days) and the time (24-hour clock, five-minute steps) in the card's
language. The planner lists up to six itineraries leaving at or after that
time, or arriving by it. An itinerary that another one beats on both
departure and arrival is left out.

![Itineraries leaving at 16:00, folded](images/en/planner-depart.webp)

The itineraries are a striped table, one row each: **Dep.**, the **Lines**
as coloured badges, the number of transfers (**Chg**), **Arr.** (marked +1
after midnight) and **Time**. Click a row: it opens in place with a summary
of transfers, walking and waiting, a small map and the timeline:

![One itinerary opened with its map and timeline](images/en/planner-itinerary.webp)

**Arrive** works the same way, counting back from the time you set; for a
time still ahead it lists only what you can still catch. The itinerary that
arrives closest to your time comes first:

![Itineraries arriving in Esztergom by 18:00](images/en/planner-arrive.webp)

The chosen time stays on the card until you change it. It is not saved in
the dashboard configuration; after a reload the planner starts on **Now**.

### 7.6 Across the country

The planner combines every network in one itinerary. From Kossuth tér in
Pécs to Budapest-Keleti, the first itinerary takes city bus 14 to the
railway station, coach 1135 from there to Budapest-Kelenföld, then the M4
metro. The next one takes the same bus, InterCity 803 to Budapest and the M4
metro:

![From Kossuth tér in Pécs to Budapest-Keleti: bus, coach and metro](images/en/planner-cityrail.webp)

A city ride to the station that the planner takes from the timetable shows
its live delay as the departure card does. When it is cancelled, skips its
stop, or would leave before the ride ahead of it arrives, the timeline marks
it **Cancelled**, **Not stopping** or **Missed**; on **Now** the card then
looks for another route.

---

## 8. Layout, language and themes

### 8.1 Phones and narrow columns

On a narrow card each departure takes two lines, so the headsign stays
readable. The time columns stay aligned. On a card of half a phone's width
the headsign gets a line of its own.

![The MÁV card at phone width](images/en/card-narrow.webp)

In a **sections** dashboard the card can be resized freely; resizing does
not reload its data. With fewer rows than the departures or the planner
need, the card scrolls inside.

### 8.2 Ticket or table

**Appearance** in the card's editor offers two layouts, for the departure card and
the planner (which has two more, see below):

- **Ticket, with a map**: the next departure is large, with its ride on a
  small map (and the vehicle, once it is near), the rest of the board is
  under it. In the planner the open itinerary is the ticket; **Details**
  unfolds its timeline, which opens by itself when a ride is cancelled or
  has a service change. New cards start with this one, also the card Home
  Assistant suggests for a departure sensor.
- **Table**: a row for every departure. Cards made before the ticket stay
  tables until you switch them.

![The same departures as a ticket and as a table](images/en/card-ticket.webp)

A tap on the map or on a departure opens the large map, as in the table. A
departure that is cancelled or skips your stop is never the large one; when
none runs, the list stands alone. The MOL Bubi map card has a
**Layout** of its own: the map fills the card with panels over it, or a
title, the map and the list one under the other.

**Grey map** in the editor (`mapColor: gray`) takes the colour out of the
small map on the card, in every layout that has one; on a dark theme it turns
dark. The route keeps its colour, and the large map stays in colour.

The planner has two quieter layouts as well. In these a line's colour is only
on its badge and on a thin line:

- **Coupons, with a map** (`design: coupons`): a narrow map on top, and
  under it a coupon for every ride. What lies between two rides is on the
  perforation: the walk, the wait, or in red that you miss the connection.
- **Departure and arrival** (`design: times`): both are large, with the rides
  on a line between them, and under it the changes and any delay. There is no
  map on the card, **Map** opens it. **Details** shows every stop and time,
  and opens by itself when a ride is cancelled or has a service change.

![The same trip as coupons and as departure and arrival](images/en/planner-quiet.webp)

Both have one itinerary open. Under it are the times when the same lines take
you there as well, and other routes in a row of their own; tap the one you
want to see. A line that is cancelled or that you would miss is struck through
there, with the reason beside it. On **Now** the card also says in how many
minutes to leave.

Trains have the MÁV timetable's names and colours on every card: their line
(G43, Z30) or their own name (TÓPART), with the train number beside it. The
names come from MÁV through the integration. A train it has no name for
keeps its kind (Sz, Gy, IC).

### 8.3 Language

The cards and editors speak Hungarian and English. With **Automatic** they
follow the Home Assistant user's language. Error messages follow the
language too.

### 8.4 Dark theme

The cards use your Home Assistant theme colours:

![The BKK card with a dark theme](images/en/card-dark.webp)

### 8.5 Operator colours

The **Theme** field tints the card's title band with an operator's colour,
taken from its passenger site: a soft tint on the card background, the title
in your theme's text colour and a thin rule in the brand colour. BKK purple,
MÁV blue with the yellow rule, Volán coach yellow, and the city operators (MVK, SZKT, Tüke Busz, V-Busz,
Blaguss, Bahart, Kecskeméti Kisvasút, Thury-Busz, HOMM, Paksbusz, T-Busz,
DKV, Kaposbusz, Székesfehérvár, BKV for the Sikló and the Libegő, Dunakomp).
*By operator* follows the card's own source; a Volánbusz town network gets
the Volán colours (Székesfehérvár its own blue), a city without a theme of
its own keeps Home Assistant's.
The card body stays with your Home Assistant theme, light or dark.

---

## 9. Keeping timetables current

Each release ships the Volán and city timetables current when it was cut;
a release, once out, never changes, and a new one comes only with new code.
Between releases the timetables are rebuilt on GitHub every week, and the
integration installs them when they are newer than the ones in use (the
**Buses and town lines, every week** option,
[3.1](#31-settings)). There is nothing to update in HACS for new
timetables.

Train routes follow MÁV's timetable daily the same way: the integration
fetches the index built every morning (the **Daily MÁV route index**
option, [3.1](#31-settings)).

For daily Volán and city updates on your own Home Assistant, follow
[Keeping the GTFS indexes current](../timetables.md#keeping-the-gtfs-indexes-current)
in the timetables guide. In short:

1. Copy the files `scripts/*.py` and `scripts/run_update.sh` straight into
   `/config/hungarian-transport/` (the files, not the `scripts` folder).
2. Copy `packages/hungarian_transport.yaml` into your packages folder, and
   replace `notify.admins` in it (twice) with your own notifier.
3. Restart. The update runs every day at 04:30 and five minutes after each
   start, and rebuilds only the feeds that changed.

A failed update keeps the previous timetable and sends a notification (see
[When an update fails](../timetables.md#when-an-update-fails)).

### 9.1 Timetable sensors

The integration's device, *Hungarian transport*, has four sensors that
say which timetables the cards use:

- **MÁV route index**: the date of the MÁV timetable on the maps, with
  its source (`daily`, `local` or `release`), install time, trains and lines.
- **Volán timetable**: the date of the Volán timetable, with its trips,
  stops, build time and source (`pages` when it was installed from GitHub,
  `local_updater` or `release`), and the result of the last GitHub check.
- **City timetables**: when the city timetables were built, with the
  number of operators and trips, their source and the result of the last
  GitHub check, as for Volán.
- **Daily MÁV check**: when the daily MÁV index last ran, its result
  (`installed`, `up_to_date`, `failed`, `disabled` …) and the next run.

An entities card for them:

```yaml
type: entities
title: Timetables
entities:
  - sensor.hungarian_transport_mav_route_index
  - sensor.hungarian_transport_volan_timetable
  - entity: sensor.hungarian_transport_city_timetables
    format: relative
  - entity: sensor.hungarian_transport_daily_mav_check
    format: relative
  - type: attribute
    entity: sensor.hungarian_transport_daily_mav_check
    attribute: result
    name: Daily MÁV check result
```

The ids follow the language Home Assistant had when the sensors were
created, and do not change by themselves later. On a Hungarian Home Assistant they
are `sensor.hungarian_transport_mav_utvonal_index`, `…_volan_menetrend`,
`…_varosi_menetrendek` and `…_napi_mav_ellenorzes`.

Every attribute is listed in
[Timetable sensors](../timetables.md#timetable-sensors).

---

## 10. Troubleshooting

![The error line shown when no BKK key is available](images/en/card-nokey.webp)

| You see | Cause | Fix |
| --- | --- | --- |
| *No BKK key: set it in the Hungarian transport integration or in the card.* | A BKK card, or the MÁV station search in the editor, has no key. | Add the key under the integration's **Configure**, or in the card editor. |
| *The BKK key is invalid (401/403).* | BKK rejects the key. | Get a new key and enter it in the **BKK key rejected** prompt or under **Configure**. |
| *No upcoming departures.* | Nothing runs in the look-ahead window (often at night). | Raise **Look-ahead**, or check the stops. |
| *No direct service to that destination. Reachable destinations: …* | The destination has no direct service from the origin. | Pick one of the listed destinations, or use the planner. |
| *Could not download the timetable index (timeout or network error). The card tries again on the next refresh.* | The browser could not load the Volán or city timetable. | Reload the page. If it persists, reinstall the release (HACS → Redownload) and restart Home Assistant. |
| *The timetable index is newer (vN) than this card understands.* | The browser still runs an old card. | Reload the page with the cache cleared, or update the integration. |
| *MÁV ELVIRA did not answer (…). The card tries again on the next refresh.* | MÁV's server was slow or down, the integration held back a request, or Home Assistant was restarting, and MÁV's journey planner (mavplusz.hu) had no answer either. | Nothing to do: the trains still due stay on the card, and the line goes with the next good answer. |
| *Győr: no MÁV station code. Pick the station in the card editor.* | A card written in YAML names a station without its id, and with no BKK key the card cannot look it up. | Pick the station in the card editor, or add its id (`destStopId: BKK_005…`). |
| No **H** or **OB** marks on MÁV rows | MÁV ELVIRA did not answer; the trains and platforms come from mavplusz.hu. | Nothing to do: the marks come back with ELVIRA's next answer. |
| A train's map is a straight line between stations | No route data for that train. | Add the MÁV timetable ([3.4](#34-train-routes-on-the-map-optional)). |
| "Custom element doesn't exist" after an update | The browser loaded the page before the new card. | Restart Home Assistant after updating, then reload the page. |
| "Configuration error" on every card after a Home Assistant restart | The page was loaded while Home Assistant was still starting, before the integration had added the cards. | The integration also keeps the cards as a Lovelace resource (Settings → Dashboards → Resources, a `/hungarian-transport/` entry), which such a page still loads; it is set after every start. With resources in YAML mode, add `/hungarian-transport/hungarian-transport-loader.js` as a module yourself, or reload the page. |
| A coach connection you know of is missing | The official timetable has no such direct service (for example, coaches to Székesfehérvár leave from Népliget, not Kelenföld). | The card shows the official timetable only. Try the planner for a route with a transfer. |

---

## 11. Configuration reference

Everything the editor sets can also be written in YAML.

### Departure card

```yaml
type: custom:hungarian-transport-card
language: auto            # auto, hu or en
mav: true                 # or volan: true, or helyi: true with city: szeged
stopId: BKK_005501024
stopName: Budapest-Kelenföld
destKey: szekesfehervar
destName: Székesfehérvár
minutesAfter: 180         # 15–480
refresh: 45               # seconds, at least 20
```

| Option | Default | Description |
| --- | --- | --- |
| `language` | `auto` | `auto`, `hu` or `en`. |
| `design` | `table` | `ticket`: the next departure large with its map, the rest under it. The planner also has `coupons` and `times` ([8.2](#82-ticket-or-table)). The MOL Bubi map card has `panels` here. |
| `mapColor` | – | `gray`: the small map on the card in grey, dark on a dark theme. Leave it out for the map's own colours. |
| `headerBadges` | `false` | Shows the board's lines as badges beside the title, in their own colours (four, then "+N"). |
| `theme` | `ha` | Title colours: `ha`, `operator` or `bkk`, `mav`, `volan`, `mvk`, `szkt`, `tuke`, `vbusz`, `blaguss`, `bahart`, `kisvasut`, `thury`, `homm`, `paksbusz`, `tbusz`, `dkv`, `kaposbusz`, `fehervar`, `bkv`, `dunakomp`. |
| `name` | origin → destination | Card title. |
| `apiKey` | — | The card's own BKK key. Deprecated, removed in 2.0: keep the key in the integration. |
| `mav` / `volan` / `helyi` | `false` | Mode. At most one is on; none means BKK. |
| `city` | — | City network id for `helyi` (`szeged`, `pecs`, `miskolc`, `szombathely`, …). |
| `stopId`, `stopName` | — | Origin, set by the editor. With `stopName` and `destName` alone the card looks the ids up by name. |
| `destKey`, `destName` | — | Destination, set by the editor. |
| `routeIds` | filled by the editor | Lines that serve the destination. |
| `minutesAfter` | `180` | Look-ahead in minutes (15–480). |
| `walkMinutes` | `0` | The walk to the stop in minutes (up to 60): departures you would no longer catch are not shown, and the look-ahead counts from when you get there. The planner ignores it. |
| `refresh` | `45` | Seconds between reloads (at least 20). |
| `favorites` | main hubs | Your own shortcut chips: a list of `{ id, name }`. |
| `volanIndex`, `cityIndex`, `mavIndex` | next to the card | Other timetable index URLs. |

### Planner

```yaml
type: custom:hungarian-transit-stop-card-plan
language: auto
minutesAfter: 180
```

The planner takes the same `language`, `design`, `mapColor`, `theme`, `name`, `apiKey` and
`minutesAfter` options. `nearEntity` (a `person.`, `device_tracker.` or `zone.` entity) is
where **Near me** looks from; without it, the person of the user looking at
the dashboard. Origin and destination are picked on the card itself, not in
the editor; in YAML, `stopId`, `destKey` and `destName` preset them (see
[7.1](#71-adding-the-planner)).
The planner spans every operator, so its editor does not offer
*By operator*: pick one operator's colours or keep Home Assistant's.
