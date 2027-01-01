# Live delays and positions outside Budapest (GTFS-Realtime)

Volán coaches, the Volánbusz local networks, several city networks and MÁV
trains outside BKK FUTÁR's area used to show only the timetable: the row's
time as printed, and on the map a position estimated from the timetable. For
the operators below the integration now reads their public **GTFS-Realtime**
feeds, and the cards show the reported delay on the row (the same red or
green time as a BKK live delay) and the vehicle's reported position on the
map (**Live position** instead of **Estimated position (timetable)**).

When a feed has nothing for a trip, the card falls back to the timetable,
exactly as before.

## Sources

For the MÁV and GYSEV trains and the Volán, Volánbusz local, Paks,
Debrecen, Veszprém and Miskolc cards the **primary source is mavplusz.hu**,
MÁV's own journey planner, asked for just the trips the card shows (see
[mavplusz.hu first](#mavpluszhu-first-jbbghsqde-as-backup)). The
GTFS-Realtime feeds below are its **backup** for those operators, and the
only source for Orosháza.

The feeds are the ones Transitous lists in
[`feeds/hu.json`](https://github.com/public-transport/transitous/blob/main/feeds/hu.json).
Most of them are exported from MÁV's journey planner (OpenTripPlanner) by
Jonah Brüchert and served from his server at `jbb.ghsq.de`:

| Operator in the card | Feed | Matched by | Live match rate, 2026-11-02 09:23 |
| --- | --- | --- | --- |
| Volán coaches (`volan`, alias `volan-helykozi`) | `jbb.ghsq.de/gtfs/hu/hkir/` | trip_id, else route name + start (mavplusz.hu only) | 835 of 857 running trips (97 %), all with a vehicle |
| Volánbusz local networks (59, `volan-*`) | `jbb.ghsq.de/gtfs/hu/hkir_hkir_V-<KSH code>/` | trip_id, else route name + start (mavplusz.hu only) | every feed trip and stop id is in the Volán GTFS (Székesfehérvár, Szeged, Győr checked) |
| Paks (`paks`) | `jbb.ghsq.de/gtfs/hu/paks/` | trip_id | 4 of 4 |
| Debrecen, DKV (`debrecen`, alias `dkv`) | `jbb.ghsq.de/gtfs/hu/debrecen/` | trip_id, else route + start | 56 of 56 trip ids are in menetbrand's `debrecen` GTFS |
| Orosháza (`oroshaza`) | `gtfs.gpspositions.net/storage/realtime/OROSH_V_ONK/` | trip_id | 1 of 1 (its own GTFS) |
| BKV tram pull-outs and pull-ins (`budapest-villamos-kiallas`) | `gy-mate.hu/gtfs/rt/hu_bkv_depot-trips/` (TripUpdates only) | trip_id | its trip ids are always the static zip's (gy-mate/gtfs-feeds) |
| Veszprém, V-Busz (`veszprem`) | `jbb.ghsq.de/gtfs/hu/VBUSZ/` | trip_id, else route + start (the card's trip ids are not the feed's: route + start in practice) | 10 of 11 |
| Miskolc, MVK (`miskolc`) | `jbb.ghsq.de/gtfs/hu/mvkzrt/` | trip_id, else route + start (the card's trip ids are not the feed's: route + start in practice) | 29 of 40; the delay is the vehicle's current one, none without the vehicle |
| MÁV trains (`mav`) | `jbb.ghsq.de/gtfs/hu/1_198/`, `…/1_134/` (GYSEV) | train number | 137 of 151 running trains |
| GYSEV as its own feed (`gysev`) | `jbb.ghsq.de/gtfs/hu/1_134/` | trip_id, else train number | — |

The table is data: `custom_components/hungarian_transport/realtime_feeds.json`
(static operator id → feed URLs, the feed's id prefix and how its trips are
matched). An operator that is not in it is simply not asked about. Kecskemét,
Pécs, Szeged (SZKT), Szombathely, Tatabánya, Kaposvár and BAHART have paths
on the server, but they were empty when this was written.

### mavplusz.hu first, jbb.ghsq.de as backup

`mavplusz.hu` runs OpenTripPlanner 2 with the timetables and realtime
updates of the operators above; the `jbb.ghsq.de` feeds are exported from
it, so its ids are the feeds' ids with their prefix kept (feed trip
`hkir_2036_1-3` of the `hkir:` feed is the planner's `hkir:hkir_2036_1-3`,
its stops likewise; MÁV trip `1:36166415` of the `1:` feeds is the
planner's `1:36166415`, Budapest-Keleti `1:005510017` with its platforms
`1:005510017_9`). Sources marked `"mavplusz": true` in
`realtime_feeds.json` (all 67: the 64 with the prefixes `hkir:`, `paks:`,
`debrecen:`, `VBUSZ:` and `mvkzrt:`, and the three with `1:`, MÁV's two
and GYSEV's own) are read this way:

- **What is asked.** Requests with a `trip_id` on a feed matched by
  trip_id, requests with a `route` and `start` on a feed matched by
  route + start (Veszprém, Miskolc, Debrecen), and requests with a `train`
  on a feed matched by train number (`mav`, `gysev`). One GraphQL request (`POST
  https://mavplusz.hu/otp2-backend/otp/routers/default/index/graphql`, no key)
  per action call, for the trips of that call not cached yet: per trip its
  route, its calls on the service date (the card's `date`, else today in
  Budapest) with realtime delays and times, and the positions of the
  vehicles on its pattern. Almost every MÁV trip of the day sits on a
  realtime pattern of its own (`1:V3775_106::rt#2972`), not only the ones
  the realtime data changed (`MODIFIED`, `UPDATED`, with delay 0 too,
  checked on 2026-11-18 and 2026-11-19; other planner sources have some),
  and such a pattern lists no vehicle: its vehicle is on its route's
  scheduled patterns. So when a live trip's answer names such a pattern
  and its first call is at most 5 minutes ahead (the trains not yet
  departed had no vehicle on any pattern) and its last call at most 15
  minutes past (a finished run's id would take the next run's vehicle),
  its route's vehicles are asked right after, in a request of their own (`route(id:) { patterns {
  vehiclePositions } }`, one alias per route, at most 20), and the trip
  has its vehicle from its first answer on. That request never costs the
  delays: it is made after the trip request has let other cards' trip
  requests go, and has its own cap (256 KiB), timeout (5 s, and
  never past the card's round), token share (one every 10 s, burst 6,
  within the planner limit) and backoff (3 minutes; not after a timeout
  the round's deadline cut below the 5 s, which is no sign of an outage;
  a round cancelled before its request ran gives the token back); when it
  is not made or fails, the trips simply have no vehicle that round, logged once at
  debug level, and the planner is not backed off. Each route's answer
  size is remembered for three hours, reckoned from its patterns and
  vehicles (250 bytes a vehicle; the answer is not encoded again to weigh
  it): a request takes the routes that fit
  192 KiB by that reckoning (an unseen route counted as 8 KiB), and a
  route that alone went over the cap is left out until its size is
  forgotten (an alias the planner answered with an error teaches no
  size). One request per route: a round does not ask a route another
  round is asking, it waits for that answer (within its own round), and
  a route's answer gives its vehicles to every trip of the round on that
  route, those answered from the cache too. Only trips the round fetched
  start a vehicle request; a round of cached trips only waits. The same
  gates hold for every trip given a vehicle, also from another trip's
  route answer. Measured in the daytime on 2026-11-19: 207–326 bytes a
  vehicle, 1.75 kB a route at most, 12.5 kB for 17 MÁV routes together;
  the code does not depend on those sizes
  (`tests/fixtures/realtime/mavplusz_rt_pattern.json` is an evening
  answer). Each position names its trip, and is kept for that trip's live
  run whichever alias it came with. The
  ids go in as GraphQL variables; vehicle ids (plate numbers) are not
  asked for. At most 40 trips a request, of the ones not cached yet; the
  rest are cut, not split. What a row needs goes in whole or not at all (a
  route + start row's resolved trips, a train's trips), the least
  recently asked first, so every row gets its turn on a board of more; a
  row left for a later poll is answered from its last answer while that
  is at most two intervals past its expiry, else matched on the feeds
  until a later poll asks for it. 20 trips take
  0.2–0.5 s and about 5 KiB gzipped, against 1.9 MB of trip updates for the
  Volán intercity feed. On 2026-11-14, 25 of 25 sampled feed trips were in
  the planner with delays within 60 s of the feed's, and their vehicles 20
  of 20.
- **Route + start.** The planner's trip ids are the feeds' ones, start
  time included (`VBUSZ:1131_2084_073400_SZ` starts at 07:34), and its
  route ids are the prefix plus the card's route (`VBUSZ:2`, `mvkzrt:14`;
  checked live on 2026-11-14 for four lines of each). So a route + start
  request is first resolved to the planner's trips: one more request lists
  the trip ids of every asked route on the service date (`route(id:) {
  patterns { tripsForDate(serviceDate:) { gtfsId } } }`, at most 40 routes;
  about 40 bytes a trip, 8 routes about 16 kB), kept for three hours per route and date. The
  trips whose id starts at the card's minute (modulo a day, as on the
  feeds) are then asked for with the trip ids. Two trips of a line at the
  same minute (both ends of Miskolc line 14 at 07:10) are both asked for
  and told apart by the card's stops exactly as on the feeds, else neither
  is used; when only one of the two is in the planner's answer or the
  feeds, it is used only if it calls at the card's stops. The planner's
  trip updates count as ones whose route was learned from a vehicle, as
  the feeds' are, so a Miskolc trip without its vehicle still gets no
  delay; its delay is the vehicle's current one.
- **Train number.** The planner names a train's trips by the ids the
  feeds use (`tripShortName` is the train number, "3311 személyvonat"),
  but cannot be asked by number. So a train request is first resolved with
  the same static MÁV and GYSEV GTFS the feeds are matched with (see
  [Train number](#how-trips-are-matched) below): every trip id of the
  number, per source, is asked for the row's `date` when it has one, else
  for today and for yesterday (Budapest), the two runs a train row without
  a date can mean (for the day of its `sched` and the day before when it
  has that, see [The action](#the-action)), but for the trips that
  zip's calendar (`calendar.txt`, `calendar_dates.txt`) does not run that
  day. The planner lists a trip's scheduled calls on any day, run or not
  (`1:36777783` on 2030-01-05: 10 calls), so only the calendar tells a
  variant of another weekday from a run; a zip without one asks for every
  trip, and so does a day outside the first and last day its calendar
  names (a copy kept from an older download says nothing of today). A train's trips go in one request together (a number has 2 trips
  in the median, 12 at most). The answer is then matched exactly as on
  the feeds: today's run, else last night's; a number with several trips
  that day is told apart by the card's stations. Several calling there
  that give the card the same answer (within 30 s at its boarding and
  destination stop) are one train listed twice (741 ran as `1:36777783`,
  `UPDATED`, and `1:36391307`, `MODIFIED`, on 2026-11-18, the same calls
  and delays): the one with the vehicle answers, else the first by trip
  id. Ones that differ there are not answered. Both `UPDATED` and
  `MODIFIED` trips carry the delays. A run no date
  names is used only until 15 minutes after its last call: the planner
  keeps a finished run's realtime data for hours (runs that left
  Budapest-Keleti four hours earlier still had it, checked 2026-11-18),
  and last night's would otherwise answer for a train whose run today has
  not started, this morning's for tomorrow's train on a board past
  midnight. With a `sched`, a run whose first and last call leave no room
  for it (the delay of a run on its way, up to 6 hours, allowed for) is
  not used either. A train
  is answered from the planner when it answered every one of those trips
  and knew one, or answered today's live run calling at the card's
  stations with only last night's runs missing (today's run is taken over
  last night's anyway, but for a row with a `sched`); a train it has no answer for, or one whose
  numbers the static feed could not give (its download failing with no
  copy kept), is matched on the feeds as before, which are then read for
  its source. A number the static feed lacks reads no feed: the feeds
  could not match it either. One whose trips the calendar runs on neither
  day is not asked of the planner, but matched on the feeds, which never
  read the calendar (it may be wrong, or the train an added one). A
  source the call has no train of (GYSEV's for a MÁV train) is not read
  at all.
- **Route name (Volán rows without a trip id).** A Volán or Volánbusz town card whose index has no trip ids (one built
  before they were kept, or from a GTFS of your own without them) sends
  the line number and the trip's first time only. The planner's route ids
  are not the line number (`hkir:hkir_V-R-200-3870` is line 3870, Győr's
  line 1 is `hkir:hkir_V-25584-H-3-1`), nor do its trip ids carry the
  start (`hkir_3870_545-4`). So the `hkir:` sources (`"match"` has
  `route_name`) name the planner's agencies their routes are looked up
  among: `hkir:hkir_V` for the intercity coaches (about 2,800 routes,
  160 kB), and for each town network its own (`hkir:hkir_V-<KSH code>`,
  the code of its jbb feed: 3 kB for Győr), so line 1 of Győr is never
  line 1 of Szeged. Three requests resolve a row: the agency's routes by
  short name (`agency(id:) { routes { gtfsId shortName } }`, kept for
  three hours per agency; two routes of one name are both used), those
  routes' trips on the service date with each trip's first scheduled
  departure (`tripsForDate { gtfsId departureStoptime(serviceDate:) {
  scheduledDeparture } }`, kept for three hours per route and date, as
  route + start's lists), and the trips that start at the card's minute
  (modulo a day) as trip ids, as above. Once the lists are kept, a poll is
  the trip request alone. The agency and route lists are asked, held and
  backed off as route + start's route lists. A trip found so is used only
  when it calls at the card's boarding stop and, when the card names its
  destination, there after it: both ends of Székesfehérvár line 44 start
  at 11:45 and call at Csapó utca (each at a platform of its own), and on
  2026-11-27 the card's way had no realtime data and the other one,
  calling at Csapó utca too, would have taken its place. Several calling
  so are told apart as two trips at a shared start above. The jbb feeds
  know these trips by their trip id only, so they are not read for such a
  row: the planner answers it or the card keeps its timetable (a planner
  that does not answer is `rt_unavailable` when nothing else was asked).
  Measured on 2026-11-27 11:50–12:10 CET with the trip ids taken out of
  the release index: 17 and 24 of 40 intercity trips about to leave or
  running (two samples), and 19, 21 and 16 of 40 of Győr, Nyíregyháza and
  Székesfehérvár got their delay, each the trip the index named; with the
  trip ids, about as many. A row with a trip id is asked by it as ever, and asks no list.
- **What it answers.** A call without realtime data has no delay (the
  planner's scheduled time is no prediction). Every call CANCELED is a
  canceled trip, one CANCELED call among updated ones a skipped stop. A
  trip with no realtime call on the date has no update and no vehicle (the
  pattern's vehicle is then another day's run of it). The answer has the
  same shape as from the feeds; `updated` is the time of the planner's
  answer, or the newest feed header when a feed was read too.
- **When the feeds are read instead.** For the trips of a source whose
  planner request fails, is refused by the integration's rate limit, or
  falls in the minute's backoff after a failure, but for the trips
  answered within their interval or still kept (see Caching): those stay
  the planner's. The planner failing (no answer, a timeout, HTTP 5xx, 429
  or 403, an answer that is not JSON) backs every planner request off for
  a minute, the BKK boards' too (see Outages). A request failing for its
  own sake (an answer over its cap, a GraphQL error not tied to one trip,
  another HTTP 4xx, an answer its decoding in the executor did not finish
  within the request's timeout) backs nothing off and is logged at debug
  level only. A request of one trip (or route list) holds that one back
  for a minute, matched on the feeds meanwhile, and for twice as long
  every time it fails alone again, up to 15 minutes (an answer for it
  starts that again at a minute); one of several holds none
  back: for the next 15 minutes each of its trips goes in a request of
  half as many trips at most, down to the one that fails it alone, which
  alone is held, and asked alone from then on for as long as it fails
  (each failure renews that for 15 minutes past its hold, so it never
  rejoins a full request to fail it again); a trip that had no answer
  lately goes after the ones never asked, so it never takes every round
  from them; another card's trips are asked as before. Six requests of a
  kind (trips, route lists: the route lists answering do not hide that
  every trip request fails) in a row failing so, for six trips or route
  lists at least, no answer of that kind in between, are no bad trip's
  but the planner refusing every request (a schema change it answers
  with a GraphQL error without a path, an HTTP 400 for any body): that is
  an outage from then on, one warning naming the kind ("trips: 6 requests
  or more in a row failed ..."), until a request of that kind is answered.
  The trips' outage is the planner's, the shared minute's backoff, the
  BKK boards' too; the route lists' is theirs alone: route lists asked
  once a minute, the trips every interval as ever, nothing shared backed
  off, and "answers route lists again" when one is answered (before, it
  backed every planner request off, and each route list probe failing
  before the round's trips set it again: no trip asked at all). What
  those six split and held is undone then, and the outage's probes ask
  as many trips as ever, so the first request after the planner is back
  answers every trip (before, every trip was left at one a request for
  15 minutes, a trip a poll answered). An answer the planner gives that
  still fails (over the cap, not decoded in time, a bug of the reading
  code) is no part of the six and ends such an outage: its request is
  asked in halves as ever (before, an outage's probe of every trip too
  large together, or meeting a bug, kept it for good). Six failing are
  forgotten 15 minutes after the last of them, so an outage of a kind
  nobody asks any more (the route + start cards closed) does not keep
  "answers again", and the warning of a later outage, back for good. A
  trip of the wrong shape in an answer is that trip's failure alone
  (held for the minute, twice as long every time again, as one failing
  alone), the others are answered. A bug of the integration's own
  reading of an answer (a `TypeError`, `KeyError` and the like, which no
  answer causes) met by one trip's data is that trip's failure alone the
  same way (before, it failed the whole request, which only halving split
  again), met by the answer as a whole it fails its request as one
  failing for its own sake; either is logged as a warning with its
  traceback once an hour per kind of request (trips, route lists,
  vehicles) and place in the code, rather than moving all MÁV realtime to
  the feeds without a word, or warning again after every other answer
  read. It is never part of the six (the planner answered): a release
  whose reading code fails on every answer is that warning, not "Realtime
  source unavailable" and a backoff of the BKK boards too. The feeds are
  also read when the call's planner round,
  waiting for other cards' requests and, after a restart, the static train
  numbers' download included, takes over 20 s (a request is begun only
  with at least 10 s of that left, so waiting alone is no outage; numbers
  not loaded by then leave the trains to the feeds, which wait for the
  same download). A GraphQL error the planner ties to one trip (its `path`
  begins with that trip's alias: a trip id or date it cannot serve) is no
  answer for that trip alone, matched on the feeds, and backs nothing
  off (the trip is held for a minute, twice as long every time again up
  to 15 minutes; before, a minute every time, a request a minute for
  nothing); so is a trip id the request cap left out, with no answer kept. And
  when the planner knows **none** of
  the requested trips (a null answer for every one: ids the card's
  timetable does not share with the planner). A trip the planner does not
  know among ones it does is simply not answered: reading the 1.9 MB feeds
  every minute for it would undo the point, and the feeds, exported from
  the planner, would not know it either. A trip the planner knows but has
  no realtime data for is no reason to read the feeds either. A route +
  start the planner does not resolve (a route it does not know, no trip at
  that minute, or the route list failing) is matched on the feeds, which
  are then read too; the route lists cached already still answer when the
  request for the others fails. A train likewise, as above.
- **Caching.** Each trip's answer is kept per trip and service date for
  the feed's `interval` (60 s), each route's trip list for three hours,
  shared by every card and browser; one trip or route-list request at a
  time (the vehicle requests go beside them). An answer that
  no longer changes is kept three hours too: a trip the planner does not
  know (its first such answer, a trip's, a route's or an agency's, only ten
  minutes: a planner reloading its data gives it for ones it has) or lists
  without a call that day, a run without realtime data whose
  last call was over six hours ago (the most a delay is taken to be), and
  a run of an earlier service day over for 15 minutes, so last night's
  runs of the trains asked by number are asked once in a while, not every
  minute all day. At most 20,000 answers are kept, the least recently
  asked dropped first. On a board of 40 trains of two live trips each (80
  trips a minute against 40 a request) every train is answered from the
  planner on every poll once each was asked, and asked again every second
  poll at a 40 s poll (`test_a_big_board_is_answered_by_the_planner_poll_after_poll`).

### How trips are matched

- **trip_id.** The Volán, Paks and Orosháza feeds name trips and
  stops with the ids of the static GTFS the card's timetable is built from
  (`hkir_1010_10-5`, stop `hkir_109755_2` of station `hkir_109755`).
  Debrecen's trip ids are the timetable's too, its stop ids are not (`SP643`
  there, `ST573` in the feed and on mavplusz.hu): its card also sends where
  in the trip its stops are, and the delay is taken by that position when
  the feed has as many calls of the trip as the timetable, else it is the
  vehicle's current one, as in Miskolc below. The
  release indexes now carry each trip's `trip_id` as the seventh element of
  its row, so the card sends it and the integration looks it up. An index
  without trip ids (built before this change, or from a GTFS of your own
  without them) is looked up on mavplusz.hu by its line number and start
  instead, for the Volán coaches and the Volánbusz town networks (see
  Route name in [mavplusz.hu first](#mavpluszhu-first-jbbghsqde-as-backup)
  above); the
  other operators' cards keep the timetable until they get a newer index
  (a release, or the weekly one from GitHub Pages).
- **route + start.** (The same rule on mavplusz.hu, see above.) The
  Veszprém and Miskolc feeds use other trip ids than the GTFS the card
  ships, but their ids carry the start time
  (`1140_1446_084500_A_HP` starts at 08:45) and their `route_id` is the line
  number. The card sends the line and its trip's first time; two trips of a
  line starting at the same minute (both ends of the line) are told apart by
  the card's stops, else neither is used. The only one in the feeds must
  call at one of them too (the card's own may be missing), where the feed's
  stop ids are the card's. Miskolc's and Debrecen's are not, so there the
  card asks a trip whose line starts at the same minute from its other end
  that day without its start: a Miskolc one keeps the timetable, a Debrecen
  one is found by its trip id alone. Only the positions feed names the
  route, in each vehicle; the trip updates do not. The integration remembers
  the route of each trip id's pattern (`1140_1446` of
  `1140_1446_084500_A_HP`) from the vehicles it has seen, and a trip update
  without a route takes it from there: a trip whose vehicle is not on the
  map, or every trip while the positions feed is down, still matches. A
  pattern seen on two routes is used for neither. Nothing is remembered
  until the positions feed has answered once since Home Assistant started:
  if it has been down since then, route + start finds no trip update and
  those cards keep the timetable (Debrecen's trip ids still match).
  Veszprém's stop ids are the card's, so its delay is the one at your stop;
  Miskolc's are not, so its delay is the vehicle's current one: the update
  at the stop the vehicle is at. A Miskolc trip without its vehicle (the
  positions feed down or stale, or the vehicle not in it) gets no delay and
  keeps the timetable and the delay the card remembers. Its trip update
  alone cannot say where the bus is, since it reports 0 for every stop
  already served. A cancellation still comes through.
- **Train number.** The MÁV feed's trip ids are not the MÁV GTFS's
  (`1:36166415` against `28178227_2158.`), and its trip updates carry no
  train number. The integration reads the train numbers from the same
  server's static MÁV and GYSEV GTFS (`trip_short_name`, "SZ 4510"; 1.4 MB
  and 0.1 MB, refreshed every 12 hours with a conditional request) and the
  station codes from the stop ids (`005501024_5` is a platform of
  Budapest-Kelenföld, 005501024). A mavplusz.hu row's train is matched by
  its service date. The other sources' rows do not have one: only a run of
  today or yesterday (Budapest; a night train still on its way) is matched,
  or, for a row leaving on another day (a board past midnight), a run of
  that day or the one before. An answer whose predicted time is more than 6
  hours from the row's is another day's run, and the card takes its service
  alerts only. The zip's calendar is kept too: the planner is asked
  only for the trips that run that day. A refresh that fails, or a zip
  that does not read, keeps the train numbers from before: they still match the live
  feeds. It is asked again after 15 minutes, conditionally for the copy
  kept, not for the zip that did not read. The planner is asked for the
  trips of the same train numbers first (see
  [Train number](#mavpluszhu-first-jbbghsqde-as-backup) above), so the
  static zips are read whichever source answers.

A stop without its own update takes the nearest earlier stop's delay
(GTFS-Realtime delays propagate down the trip). At a station the trip calls
at from two stands in a row (a Volán coach sets down at one and takes on at
another), the departure is the last stand's and an arrival the first one's,
as in the card's timetable. Delays more than 20 minutes
early or six hours late are dropped as feed glitches (a vehicle logged on to
the wrong trip reports -85 minutes on every stop), and a position older than
15 minutes, or stamped more than 5 minutes ahead of now (it would never
grow old), is not shown. A predicted time more than two days from now is
no prediction, and a feed header's timestamp that far ahead is no
`updated`; from the planner, a service day outside 2000-2100, a time more
than a day before or two days after it, a delay over two days either way
and a vehicle timestamp outside those years are no number at all. An
alert's end past 2100 is an open one, and a vehicle status other than the
three GTFS-Realtime has is none. So no
answer has a number Home Assistant's JSON cannot hold (past 64 bits),
which failed the whole action's response.

A Volán or city card whose rows are the timetable's (Orosháza, which
mavplusz.hu does not carry; any other while the planner does not answer, or
gives none of the card's rows) also asks the feed about the departures of
the last 30 minutes, 40 at most, of the chosen lines when the card has them:
a card just opened, or one that refreshes rarely, has not heard which of
them are late. The late ones still to come are added after the first paint.
An `approx` delay (where the vehicle is now, maybe past the stop) does not
count there, nor does a card ask while the planner's last answer stands.

### Cancelled trips and skipped stops

A trip the answer marks `canceled` stays on the departure card, struck
through and dimmed at its timetable time, with **Cancelled** (*Törölve*) in
place of its countdown. One marked `skipped` (it passes the card's boarding
or destination stop by) keeps its line and headsign, its timetable time is
struck through, and **Not stopping** (*Nem áll meg*) takes the countdown's
place. Neither claims a delay. The mark comes from the feed or the planner
whatever other live data the row has (FUTÁR, ELVIRA, the planner board), is
kept for three minutes so the next poll's rows show it from their first
paint (a cancellation per trip, a skipped stop per trip and the card's
boarding and destination stops, since another card's destination on the
same departure is another answer), and an answer without it clears it.

A train whose ELVIRA notice says it does not run ("Nem közlekedik.") is
cancelled the same way, on ELVIRA's own rows and on the FUTÁR or planner row
of the same train. That mark is ELVIRA's: an answer of the feed or the planner
without one does not clear it (mavplusz.hu can list such a train as running),
only ELVIRA's next answer does. Its other notices (a missing coach, a train
that runs on a part of its way) are no cancellation.

### Precedence

Live data the card already has stays: BKK FUTÁR's own predictions and
vehicles, ELVIRA's delays, the planner board's live times (below), the
`bkk_stop` companion's coach positions and the EMMA train positions from
its sensors. The feed fills in rows that have none.

### The planner card

The planner card's journey for **now** or a chosen time comes from
Transitous or BKK FUTÁR when they have one, both of which plan with their
own live data. When neither does, the card plans from the timetables: a
city ride (or several) to a railway station, then the train. Those city
rides now ask the same `hungarian_transport.realtime` action as the
departure card, with the same trip descriptor and row key (so a delay one
of them learns keeps the other's row on the board too), for the rides
up to three hours ahead, at most 40 trips a call:

- A ride the feed answers shows its live departure and arrival in the
  timeline, red when late and green when early, as on the departure board.
- Every path to a station is timed (none is left out because the
  timetable's best beats it) and timed again with those times before the
  train is looked up: a late bus reaches the station, and the train,
  later, and an on-time path the timetable put second can win. Each
  ride also weighs other trips of its lines: up to three before it, due
  at the stop at most 30 minutes before the path gets there (one running
  late enough to catch), and up to three in the 30 minutes after it (one
  on time while the timetable's is late). It takes the one that arrives
  first live among those it can still catch, and when none of them can
  be, the lines' next trip however much later. A trip the feed cancelled
  or that passes its stop by is not taken, as far as it was asked about. A bus serving two stations is
  asked once per station, each with its own arrival.
- The earliest paths' rides go into the first call. When the best path
  then takes a trip that was not in it (over the 40, or a later one), that
  trip is asked too and the paths are chosen again, at most four times, so
  no plan costs more than five calls. When the best path still takes one
  nobody asked about, the best path of asked trips is shown instead. Only
  when there is none does the plan show a ride at its timetable time that
  the feed may have cancelled: the next poll asks for it, and if it is, the
  new plan leaves out every ride the feeds called off in the last minutes.
- When no path can be ridden at all (the last bus of the feed's days is
  cancelled), the timetable's plan stays with the ride marked: **Cancelled**
  or **Not stopping**, its times struck through, or **Missed** when it leaves
  before the ride ahead of it arrives.
- The train leg keeps ELVIRA's time, which carries its delay already.
- While the card is shown the journey keeps following the feeds, as the
  departure card's rows do: every poll interval (the card's `refresh`,
  45 s by default), on the countdown tick and never in a background tab,
  its city rides are asked again (one call per feed, a chosen time's
  itineraries together) and the journey retimed in place: the ride's
  live times, the walks after it and the waits before the next ride,
  the journey's start, end and length. A ride without an answer this
  time keeps the times it has. A ride is asked until ten minutes after its
  arrival as last known, so a late bus is followed for as long as it is
  still to come. When a ride is cancelled or passes its stop by, or its
  new times miss one of the journey's own changes, it is marked as above
  and the plan for **now** is made again (at most once in two minutes); a
  chosen time's itinerary keeps the mark, until a later answer has the
  ride run after all or the time is picked again.

## Departure boards from mavplusz.hu

The departure board of a **Volán**, **city** (`helyi`) or **MÁV** card is
read from mavplusz.hu first, through the `hungarian_transport.planner_board`
action (`planner_board.py`, `src/lib/planner-board.js`); the shipped GTFS
indexes (Volán, city) and ELVIRA (MÁV) are the fallback. **BKK cards are
not affected**: FUTÁR stays their source, with the mavplusz.hu and
Transitous fallbacks of [BKK boards when FUTÁR fails](#bkk-boards-when-futár-fails)
exactly as before.

**Coverage.** The planner carries the Volán coaches and the Volánbusz town
networks (its feed `hkir`), MÁV and GYSEV (`1`), and the city networks of
Pécs, Szeged, Szombathely, Debrecen, Miskolc (`mvkzrt`), Veszprém
(`VBUSZ`), Paks, Kaposvár, Tatabánya, Kecskemét, the Bahart ferries and
the Zugligeti Libegő (`BKK`). It lacks Dombóvár, Budaörs, Hódmezővásárhely,
Kiskunhalas, Várpalota, Orosháza, Mór, Üröm, the Kecskemét narrow-gauge railway,
the Sikló, the Dunakeszi, Szentendre and Szántód–Tihany ferries and BKV's
tram pull-outs and pull-ins: those cards read only their GTFS index (the
action answers `planner_no_feed`, and the card does not ask again for six
hours).

**Stops.** The planner's stop ids are not the index's. A card's stop (the
index stops it boards at, at most eight: a city stop's same-named poles)
is looked up once by where it is (`stopsByRadius`, 150 m around each of
its coordinates; a Volán stop without coordinates by its own name), and
the planner's stops of the card's feed kept that carry the index stop's id
or its name. A city's planner may name one pole of a stop otherwise (Debrecen's
"Honvéd utca, busz" beside the tram's "Honvéd utca", Miskolc's "LÁEV" for
"LÁEV (kisvasút)"): once a stop is found, at a point of the card's with
none of its stops within 40 m, one within 15 m is kept whatever its name, and
at a point with none within the 150 m also one of the name and a qualifier. A
pole of a station is asked as its station (every Volán pole
of a bus station answers the station's board). MÁV stations are the
planner's `1:` and their nine-digit code. The lookup is kept 12 hours (one
that found nothing 30 minutes, but two for the first half hour of a stop the
planner had before: it knows none while it reloads its timetable; one the
planner answered in part 10 minutes). A destination is named the same way, when
it is at most eight index stops. One picked as a stop of the index (its
saved id) is that stop and its poles, on the timetable and in the request
alike: the stops of its very name, or of the same place within 150 m
("Honvéd tér" and "Honvéd tér (Tisza Lajos körút)"). So is a station saved
by its whole name without an id ("Csorna, vasútállomás"), as older cards
did. A town's name ("Csorna") saved without a stop of the index is any stop
of that town; more than eight stops are not asked for, and the card stays
on its timetable.

**The board.** One request asks the origin's departures over the card's
look-ahead, its row cap a pattern, and the destination's calls over the
look-ahead and five hours more (arrivals too): a departure is listed only
when its trip calls at the destination after it, with the timetable's ride
time. A trip at both stops in one timetable minute (the city feeds' times
are whole minutes) rides to the destination when another trip of its line,
headsign and pole does so in a minute or two; else the calls of one such
trip are asked for, and their order is kept 12 hours for the line, headsign
and pole. Until the planner has answered that (asked again with the next
board, or ten minutes after a failure), those trips are left out; one of a
loop line that calls at the destination again later is listed with the ride
to that call, as it is when the first call turns out to be before the
departure. Cancelled
departures are left out, a train listed twice (a through coach's own trip,
under the train's number or, as an international train's coach groups are,
under one of its own: 462 KÁLMÁN IMRE, 40462 and 50462) once, by its lowest
number (groups with numbers of their own are told by a name in common, the
minute and the platform; where the planner gives no platform, by the minute
they reach the destination, or without a destination by one headsign or
numbers both even or both odd, as two trains of one name may leave a station
both ways in one minute, and those have one of each), and so is a city run
listed several times under ids alike but for their last part (Miskolc's line
14): its live trip, else the first. Over the row cap, the departures of a station's
poles that are not the card's stop (the card leaves them out) give way
first. The answer is kept 30 seconds for every card asking the same, and
stands in for up to three minutes when there are more boards than the rate
limit carries (see [Polling](#polling)).

**Precedence.** The planner's rows are the board: its list, times and
delays (its live time is not replaced by the GTFS-Realtime feed; that
still gives positions). One exception: a Volán or city row joined to no
timetable row is left out when the timetable shows its line calling at the
card's stop but never going on to its destination (the planner answers both
ends by their whole station, so it also lists a line of a sibling pole). A
Volán or city row is joined to the timetable
row of its trip (else of its line within a minute) and takes that row's
trip id and realtime descriptor; its route on the map is the planner's own
trip's (`planner_trip`), else the joined timetable row's. A MÁV row takes, by train
number within five minutes, ELVIRA's line or name (painted in that line's
colour), train kind, platform (where the planner gave none),
seat-reservation, reservation-free section, pass, bike and wheelchair
marks. The joins themselves add and remove no row, and an ELVIRA failure is no banner
over the planner's trains. Every planner row is `source: 'mavplusz'`.

**Fallback.** The card reads its GTFS index (Volán, city) or ELVIRA (MÁV)
as without the planner when the action is not there (an older or unloaded
integration), when it answers no departures, or answers `planner_off` (the
option is off; not asked again for five minutes), `planner_no_feed`,
`planner_no_stop` (not asked again for ten minutes), `planner_rate_limited`
or `planner_unavailable` (mavplusz.hu down, backing off or without an answer
for one of the card's stops or poles, Home Assistant starting), when the
destination is more than eight stops or the stop not in the index, and when
the call throws or takes over 20 seconds (three failed rounds in a row pause
it for two minutes; the calls of several cards failing in the same moment are
one round). A Volán or city card also stays on its timetable
when the planner answered but none of its rows is a ride from the card's
stop to its destination. The timetable's rows are painted while the planner
answers. When the planner did not answer (`planner_rate_limited`,
`planner_unavailable`, a call that threw, the pause, or the action gone
while Home Assistant restarts), a Volán or city card keeps what it last
told for five minutes: the late departures whose time in the timetable has
passed, the trips the timetable lacks, and the delays of the others (the
realtime feed may replace those). A timetable trip that the last answer
left out though it covered its time (cancelled, or with another id and time
in a timetable newer than the index) does not come back beside them; one
that enters the card's window meanwhile is listed. After that, and once no
departure of the last answer is left, the board is the plain timetable, as
it is at once for `planner_off`, `planner_no_feed` and `planner_no_stop`.

## Without internet

While mavplusz.hu or FUTÁR cannot be reached, the departures come from the
timetables stored in Home Assistant (`www/`). Nothing has to be switched:
every poll asks the live source first, so its first answer after the outage
is the board again.

- **Volán and city cards** read `volan-index.json.gz` and
  `city-index.json.gz` in the browser, as in the fallback above.
- **MÁV cards** ask ELVIRA, then, for an empty board, Transitous. When none
  answers, the card asks the integration for MÁV's scheduled trains
  (`planner_board` with `timetable: true`), under a banner that says so. The
  trains known from the last live board stay with their delays; for the first
  three minutes they stand alone. The trains are in `mav-index.json.gz`,
  beside the routes ([its timetable](timetables.md#máv-train-routes)).
- **BKK cards** ask FUTÁR, then, for an empty board, Transitous, then the
  integration for BKK's scheduled departures, the same way as MÁV's: at once
  for an empty board, else three minutes after FUTÁR's last answer, beside
  the departures known. They are in `bkk-index.json.gz`.
- **Next departure sensors and `get_departures`**
  read the same four indexes in Home Assistant (`fallback_departure.py`): a
  sensor three minutes after the last answer, or at once when it knows no
  departure still to come. The scheduled departures have
  `timetable_only: true`, `realtime: false` and no delay. MÁV's feed names
  many trains by number alone: one of four digits or more is `Sz`, of
  another (`367 HARGITA`) the kind is not known, its `line` is empty, and a
  filter on a long-distance kind (`IC`, `IR`, `EC`, …) keeps it. `get_departures`
  may read an index for 20 new stops in a row and one more every ten seconds,
  of the networks only the timetable has too; the sensors are not limited.

Only an outage (`planner_unavailable`, `elvira_unavailable`, FUTÁR out of
reach, a call that failed or timed out) switches to the timetable, not a refusal (a rate limit,
an unknown stop, a refused API key, the option off). A timetable whose last day has passed is
not used, except for that day's trips after midnight: a sensor of a network
only the timetable has is unavailable then, not empty. A sensor on the
timetable stays on it while the integration's own request limit refuses its
polls, which requests that hang can use up. The first scheduled board reads a whole index, which takes up to
200 MB of memory for a moment; afterwards only the trips of the stops asked
for are kept.

All four indexes come with the integration, so they are there from the first
start on; releases up to 1.11.5 had no `bkk-index.json.gz`. The weekly
timetables from GitHub ([the Volán and city
indexes](timetables.md#the-volán-and-city-indexes)) bring newer ones, 10–20
minutes after Home Assistant starts. With that option off, BKK's timetable is
the release's until its last day; after it a BKK card shows the last known
departures while they are due. The planner card's journeys come
from Transitous and need a connection.

## BKK boards when FUTÁR fails

A Budapest departure board is read from BKK FUTÁR first, then from
mavplusz.hu, then from Transitous. When the integration holds the FUTÁR key
and FUTÁR does not answer `arrivals-and-departures-for-stop.json` or
`trip-details.json` (an outage, a timeout, an HTTP error, FUTÁR's own HTTP
429, or a rejected key), the `hungarian_transport.futar` action answers from
the planner's BKK feed instead (`mavplusz_board.py`), in FUTÁR's own shape,
with `"source": "mavplusz"` at the top of the answer. The planner has
FUTÁR's ids with `BKK:` for `BKK_` (stop `BKK_F00940` is `BKK:F00940`). When
the planner cannot answer either, the action returns FUTÁR's error as
before, and the card fills the board from Transitous.

- **What the rows carry.** Departure time, the prediction for a live trip
  (none for a scheduled one: no delay shown), headsign, route number,
  colours and type, the trip's wheelchair and bicycle flags, booking, the
  pole of a station's departure and its platform code. Not the vehicle's
  GPS position and plate: the rows show no live marker. HÉV is not in the
  planner's BKK feed, so a HÉV board fails over to Transitous. A trip's
  details (where it goes, the ride's length) come from the planner too, on
  the service date the trip's board gave (FUTÁR's own board or the
  planner's); a trip no board dated is asked for today in Budapest, and
  before 05:00 for yesterday's service day as well, the run under way
  being the answer (a night bus after midnight). They carry the trip's
  shape as FUTÁR's do (`entry.polyline.points`, OTP2's `tripGeometry`, the
  same Google encoding of 1e5; checked on 2026-11-19), so the ride map
  draws the trip's own line. The card discovers no further routes from a
  planner board: their route details would go to the FUTÁR that just
  failed.
- **How much of a board.** The planner gives 60 departures a pattern over
  eight hours. A board is not cut to its earliest rows across every
  pattern (a hub's metro lines filled 80 rows within 22 minutes at
  Keleti, 42 at Deák tér, on 2026-11-19): each route and headsign keeps
  its earliest 80 rows (the card's widest page of one destination), and
  a card's answer, cut to its horizon, holds 400 rows at most (some
  160 kB), the patterns with the most rows giving way first past that.
  So a three-hour card, or one filtered to a sparse line's destination,
  still gets its rows.
- **Stops the planner lacks.** A stop (or station, or a station's poles)
  the planner answers null for is remembered for 10 minutes, and once it
  answered null twice in a row for 12 hours (one null can be the planner's
  own, a graph being reloaded): FUTÁR keeps its whole budget there and the
  planner is not asked again meanwhile (HÉV stops; the MÁV
  stations on FUTÁR's boards, `BKK_005510017` and `BKK_005501024` at
  Kelenföld, which the planner has only as MÁV's `1:005510017`: a MÁV
  board in FUTÁR's shape would carry MÁV trip and route ids the card's
  BKK follow-ups cannot use, so they are not mapped).
- **Stations.** A GTFS parent station (`BKK_CS056233`, Keleti's metro) is
  one planner stop whose board holds its child stops' departures. One of
  its poles (`BKK_F00955`, a metro platform at Deák tér) is answered with
  the whole station's departures as well; its board keeps its own only. So are
  the 38 of FUTÁR's combined stations (`BKK_CSF…`) that BKK's GTFS has
  (`BKK_CSF00062`, Batthyány tér): the first board of such a station
  FUTÁR cannot give asks the planner for the station itself, and whether
  it knew it is kept as for a stop (12 hours, a null 10 minutes until it
  was two in a row). The others are FUTÁR's alone
  (`BKK_CSF01131`, the Keleti preset, and the parent station
  `BKK_CS007896`, the Kelenföld one, are null in the planner): their
  board is merged from their child poles' boards, the poles FUTÁR's own
  answers named (a station board's departures and references; for a
  combined station any answer's stop references too, not for a parent
  station, which nearly every stop has), at most 24 poles and 20
  departures a pattern each, for at most 512 stations. A combined station
  is asked by its poles first; a
  parent station (`BKK_CS…`) by itself first, by its poles once the
  planner said it does not know it. Those are kept in
  `.storage/hungarian_transport.bkk_stations` (written five minutes after
  a change, at once when the entry unloads or reloads, and when Home
  Assistant stops; removed with the integration, and never written again
  by a FUTÁR answer landing after that), so they have a fallback right
  after a restart during an outage too. Each pole and station carries
  when FUTÁR last named it (a station FUTÁR keeps naming is news for the
  store once a day, so its stored time is never more than a day old; a
  stored time in the future counts as the restore's): one not named for
  30 days goes, and at the
  limits the least recently named goes first (a record of before this,
  poles alone, counts as named at the update). Keleti has a seed until
  FUTÁR names its own: the 15 BKK surface stops the planner names
  "Keleti pályaudvar M" (and "… M (Garay utca)"), as on 2026-11-18. A
  FUTÁR-only station FUTÁR has named no pole of has no fallback. FUTÁR's
  ad-hoc trips (ids of ten or more digits) are not in the planner either.
- **Not asked when.** The integration's own FUTÁR rate limit, an error
  status FUTÁR gave for the request, and a request never sent are not
  outages; nor are search, route details, plans and timetables, which the
  planner does not answer. A rejected key still opens the reauthentication,
  also when only a BKK next departure sensor asks.
- **No key, no planner.** Without a FUTÁR key the action does not exist and
  the cards read Budapest from Transitous; the planner alone would not
  answer the searches and route patterns a card with the action asks for.
- **Limits.** One planner request per stop per 35 s for every card and
  horizon together (a request the limit or a backoff kept from being sent
  does not count; one sent that failed leaves FUTÁR its whole budget for
  that stop for those 35 s), while FUTÁR fails (the widest window, eight hours, is
  asked, 60 departures a pattern, and each card's horizon cut from it at
  the time it is given, so a cached board stays right for its timetable
  and its delays are at most 35 s old; the cards poll every 20 s at the
  earliest, 45 s by default, so a shorter time only shared one poll among
  the viewers asking at once; an answer of up to 2 MB, one of 512 kB or
  more decoded and made into rows in Home Assistant's executor, not on its
  event loop); the trip details asked within 50 ms go in one
  request of up to 40 trips, cached 60 s, a trip never waiting for an
  earlier request. These requests have a share of the integration's one
  planner limit (see [Polling](#polling)): 0.25 a second with a burst of
  15, within the total's 0.5 and 30. A call failing fast on a rejected key,
  or answered by the planner first in FUTÁR's outage, first takes a token
  of FUTÁR's own rate limit, as a call to FUTÁR would; one the planner
  cannot take after all (its share used up, or no answer) asks FUTÁR with
  that same token: one request, one token. The cards asking one board or
  trip at once in FUTÁR's outage share the planner asked first, one token
  of FUTÁR's and one of the planner's for them all, as they share one
  FUTÁR request outside it; a token taken for a request that was not sent
  after all (it joined one under way, or the key was rejected meanwhile)
  goes back; one whose planner request was sent stays spent, also when
  the card that asked left (a websocket closed, a page reloaded) while
  that request was under way. A board or trip details the planner holds (its 35 s and
  60 s caches, or a request under way) are answered from there without a
  planner token, also once the share is used up: a second card, horizon
  or browser asking a board the planner just gave does not wait for FUTÁR
  then.
- **Failures.** The planner failing (no answer, a timeout, HTTP 5xx, 429
  or 403, a page that is not JSON: a maintenance or Cloudflare page) is
  not asked for 30 s, by the realtime hub either, logged once. A
  request failing for its own sake (an answer over its cap, a GraphQL
  error, an answer of the wrong shape, another HTTP 4xx) is
  that stop's or those trips' alone: they are not asked for 10 minutes,
  nobody backs off, and it is logged at debug level only. A GraphQL error
  that names one trip of a batch (OTP's `DataFetchingException` of a bad
  id or date has the alias as its path), or one trip of the wrong shape,
  makes that trip no answer (not asked for 10 minutes) and leaves the
  others'. An answer decoded in the executor gets what is left of the
  request's timeout, and a second at least (the answer is waited for a
  second less than the timeout, so the whole stays within it): past it
  the stop is asked again after the board's 35 s, as when the planner
  times out, not held for 10 minutes, and nobody backs off. A bug of the
  integration's reading of a board's answer is that request's failure; a
  bug met by one trip of a batch of trip details fails that trip alone
  (not asked for 10 minutes), the others are answered. Either is a warning
  with its traceback once an hour per kind (boards, trip details) and
  place in the code, however many answers are read meanwhile.
- **FUTÁR's outage.** Once FUTÁR failed, or refused the key's calls as
  too many (its HTTP 429: asking it less is the point then), and until it
  answers again, a
  board or trip details the planner can answer is asked of the planner
  first, at once, and FUTÁR is not waited for: before, every poll waited
  8 s for a FUTÁR that was down (18 s once the planner's share was used
  up), holding a planner token meanwhile. FUTÁR itself is asked by one
  request at most every 30 s (the probe; any other request sent to FUTÁR
  meanwhile, a search or route details, counts as one), as below: FUTÁR
  first, cut short, the planner after it. A probe for a board or trip
  details the planner holds (its caches, or its request under way) is
  answered from the planner at once instead, and FUTÁR is asked behind
  it with its whole budget and a token of FUTÁR's limit of its own,
  nobody waiting for it (a card asking the same meanwhile asks the
  planner first, not join it); its answer goes in FUTÁR's 15 s cache.
  Before, that card waited 8 s for a FUTÁR most likely still down, and
  the planner's board could expire meanwhile. Its answer ends the outage, and
  every request asks FUTÁR first again. A board FUTÁR's own cache holds
  (answered within 15 s), or whose FUTÁR request is under way (the
  cut-short probe; not the one asked behind a planner answer), is answered
  from it or joins it, as outside the outage, for no token.
  What the planner cannot answer (a
  stop it lacks, its share used up, no answer from it) asks FUTÁR as
  before, with what is left of the card's 20 s. So once the planner's BKK
  share is used up, every board and trip detail of every card goes to
  FUTÁR directly with its whole budget, as a search or route details does,
  and no probe is needed then (each of them is one). They are not capped
  beyond FUTÁR's own rate limit (5 a second, a burst of 400, a token waited
  for 4 s at most) and the card's own gate (4 to 24 calls under way per
  dashboard): until its budget runs out the integration cannot tell a slow
  FUTÁR from a hanging one, and a slow one (10 s a board) still answers
  them, which a cap on the calls under way would refuse.
- **Logged once, also when it flaps.** FUTÁR's outage is one warning when
  it starts failing and one info line when it answers again. Its HTTP 429
  is a warning and an info line of its own ("takes the configured key's
  calls again"), so FUTÁR failing after a 429 is still warned about. FUTÁR failing
  again within 5 minutes of either line is not warned about at once: a
  FUTÁR down and up every few seconds logged a pair of lines every few
  seconds (58 of each in ten minutes). Such a failure is warned about once
  the 5 minutes have passed and it still stands (on the next request), and
  its end is said only then; one that ended before is the outage said
  before, still under way. The lines still alternate, a flapping FUTÁR logs
  a pair every 5 minutes at most, and an outage lasting that long is said
  5 minutes late at most. None of this waits for the log: the planner is
  asked first from the failure on, said or not, until FUTÁR answers.
- **The card's 20 s.** FUTÁR gets 8 s of the card's 20 s only while its
  outage stands (it failed, or refused the key's calls as too many with
  HTTP 429, and has not answered since; while it answers,
  no token is reserved and FUTÁR keeps its whole budget, and a request
  failing fast still falls back with a token taken then; the first
  request hanging for FUTÁR's whole budget gets no planner answer and
  starts the outage), only when the wait for FUTÁR's own token leaves
  room for both (wait + 8 s + 6 s within 18.5 s, else FUTÁR gets 18 s
  less the wait, at least 1 s), only where the planner can answer (a BKK stop it has not said it lacks, a FUTÁR station
  the planner knows or has not been asked about yet, or whose poles are
  known, a timetable trip, none of them failed lately, the planner not
  backing off) and a token of the boards' share is reserved for its
  answer before FUTÁR is asked (none for an answer the planner's caches
  hold for FUTÁR's 8 s and the planner's 6 s more: it asks the planner
  nothing; one expiring sooner reserves a token as any other, since the
  planner would be asked again once FUTÁR failed): a dashboard's boards at once (40 poles)
  cut FUTÁR short for as many as the share holds, and the rest keep
  FUTÁR's whole budget, so a slow FUTÁR still answers them. The trip
  details reserved within 50 ms of each other share one token (up to one
  request's 40 trips; 20 at night, when a trip no board dated is asked for
  two days), as their one batched request spends one: a card's 40 trip
  details are all cut short on one token, and the rest of the share is
  left for the other cards' boards; a trip that lands in a later batch
  than the one that spent it takes a token when its request goes, if one
  is left. The token goes back when FUTÁR answers (a shared one once FUTÁR
  answered every trip on it), when every card that saw that request fail
  is done without spending it (a card asking the same again later does
  not hold it), and when every card that asked has left before FUTÁR
  failed, if that is within a second of its reservation; held longer, it
  counts as spent (the share refills meanwhile: 15 tokens given back after
  FUTÁR's 8 s let 18 requests go at once, past the burst of 15). Unloading the entry ends the trip-detail requests under way at
  once (their callers get no answer), and a fallback under way then asks
  the planner nothing. The planner then has 6 s. Elsewhere FUTÁR keeps
  the whole budget, and after it failed the planner is asked only if its
  answer still reaches the card (each card timed from its own ask, also
  one that joined a request under way), with half a second of slack.

## Licence and terms

- **The server.** `jbb.ghsq.de` states no licence or terms for its GTFS and
  GTFS-Realtime files (the site's text is CC BY-SA 4.0; nothing about the
  data), and no rate limit. It is one person's server: on 2026-11-01 its
  owner moved Transitous's own polling behind Transitous's feed proxy with
  the commit message "Reduce load on my poor server". The integration
  therefore asks as little as it can (below) and names itself in every
  request. Contact: Jonah Brüchert, `jbb at kaidan dot im`, or
  [@jbb@social.tchncs.de](https://social.tchncs.de/@jbb).
- **The data.** The feeds are exports of MÁV-Volán's public journey planner.
  MÁV hands out its static GTFS free of charge after a registration
  ([mavcsoport.hu/gtfs-igenybejelento](https://www.mavcsoport.hu/gtfs-igenybejelento));
  the request page names no licence or terms for redistribution or for
  real-time data. Transitous lists MÁV's own feed as CC0-1.0. Orosháza's feed
  (`gtfs.gpspositions.net`) also states no terms.
- **mavplusz.hu.** MÁV's legal notice
  ([mavcsoport.hu/mav-csoport/bemutatkozas/jogi-utmutatas](https://www.mavcsoport.hu/mav-csoport/bemutatkozas/jogi-utmutatas)),
  which covers mav.hu and its subdomains and mavplusz.hu, requires MÁV's
  prior written permission for downloading or reusing its content. The
  planner's GraphQL endpoint states no terms of its own and asks for no
  key. The integration asks it, while a card is shown, for the delays of
  the trips the card shows, at most once a minute per trip; for the
  Volán, city and MÁV cards shown, for their stops (looked up once per
  12 hours) and departure boards (once per 30 s per stop set); for the
  route of a Volán or city trip whose map is opened (once per trip per six
  hours); for each next departure sensor of an operator it carries, with or
  without a card shown, for its stops (looked up by name, once per 12 hours)
  and their departure board (once a minute); and, only while BKK FUTÁR
  fails, for the departure boards of the Budapest stops the cards and the
  BKK sensors show (once per stop per 35 s) and their trips' details (once
  a minute per trip). All of it counts against one limit of one request
  every two seconds with a burst of 30 per Home Assistant, of which the
  BKK boards may use 15 and one every four seconds, the Volán, city and
  MÁV boards 12 and one every five seconds, and the vehicle requests 6
  and one every ten seconds. It keeps the answers in memory only, for those
  intervals, and republishes nothing. **Opting out:** Settings → Devices &
  services → Hungarian transport → Configure → *Live data from MÁV's planner
  (mavplusz.hu)*, on by default. Off, Home Assistant sends nothing to
  mavplusz.hu: no delays, no vehicles, no departure boards, no routes for the
  maps (they draw the timetable's `shapes.txt`). The trains and buses then read
  only the GTFS-Realtime feeds (`jbb.ghsq.de`; Orosháza:
  `gtfs.gpspositions.net`), as before 1.10.19, the Volán, city and MÁV
  cards their boards from their GTFS indexes and ELVIRA, and a
  Budapest board or trip FUTÁR cannot answer gets FUTÁR's error, so the
  card fills it from Transitous. Saving the option reloads the entry; the
  next card poll follows it, and the one rate limit every planner request
  takes its token from reads the option too, so a request already on its
  way (a poll queued behind another card's) is not sent after it either. Removing the `"mavplusz": true` keys from
  `realtime_feeds.json` turns only the delays off; without a FUTÁR key no
  BKK board is asked of the planner either way.
- **Not redistributed.** The integration does not republish any feed or
  planner answer: each Home Assistant fetches it for its own cards, keeps
  it in memory only, and shows the derived delay and position.

Should either side object, removing the operator from `realtime_feeds.json`
(or the whole file) turns the feature off without touching the cards.

## Polling

- **On demand.** Without a card open, only the next departure sensors ask for
  anything (their boards, see **Departure boards** below); the feeds and the
  planner's live delays are fetched only for a card. A card calls the
  `hungarian_transport.realtime` action as part of its normal refresh (every
  45 seconds by default), only while it is shown (a hidden browser tab
  stops polling), and only for the operator of its own rows.
- **Once a minute at most.** The feeds are regenerated about once a minute
  (vehicle positions every ~54 s, trip updates every ~60–70 s, measured on
  2026-11-02), so each feed is fetched at most every 60 seconds (never under
  30), the Volán intercity trip updates (~500 kB compressed, 1.9 MB
  decoded) every 120 seconds. Every card and browser of one Home Assistant
  shares the copy. A copy no card has asked for in five of its intervals
  is dropped from memory (the static zips' train numbers are kept), also
  when the planner answers every call meanwhile or no card asks at all;
  the next ask fetches the feed anew.
- **Polite requests.** A descriptive User-Agent with the project's address;
  gzip; `If-None-Match` / `If-Modified-Since` where the server sends an ETag
  or Last-Modified (`gtfs.gpspositions.net` and the static zips do; the
  `jbb.ghsq.de` feeds do not); no redirects; a 20-second timeout; 8 MB per
  feed and 30 MB per static zip at most; at most 30 fetches in a burst and
  one every two seconds after that, whatever the cards ask.
- **The planner.** One request per action call at most for the trips not
  cached (each kept for the feed's interval), plus one for the route lists
  of route + start requests not cached (each kept three hours, at most
  2000 route lists, the least recently asked going first), one for the
  agencies' route lists of rows without a trip id (route name; each kept
  three hours, at most 100 agencies) and one for the vehicles of the live
  realtime-pattern trips' routes; JSON in,
  gzip, the same User-Agent, no redirects, a 20-second timeout, 1 MB per
  answer at most. While BKK FUTÁR fails, also the BKK boards (per stop per
  35 s) and trip details (see [BKK boards when FUTÁR
  fails](#bkk-boards-when-futár-fails)), with a User-Agent of their own.
  All planner requests of one Home Assistant share one rate limit, apart
  from the feeds' (asking the planner for many trips does not hold back
  the feeds' fetches) and as strict: 30 in a burst and one every two
  seconds after that, of which the BKK boards may use 15 and one every
  four seconds (a user asking for stops no card shows does not hold back
  the delays) and the vehicle requests of realtime-pattern trips 6 and one
  every ten seconds. A request one of these refuses spends no token of the
  others (every one is checked before any is taken from).
- **Departure boards.** Only what a card or a next departure sensor shows is
  asked, and only when it polls (no prefetch): a card while it is shown, a
  sensor of an operator the planner carries once a minute for as long as it
  exists, with or without a card open (and a `get_departures` call once;
  for a BKK stop with a destination it looks at 48 trips at most, and answers
  `futar_rate_limited`, not an empty board, when none of those goes there and
  there are more; when one of the stop's areas did not answer it says
  `partial: true`, or `futar_unavailable` with no departure at the others).
  Each asks for its own stops and destination, never a feed, a route list or
  a stop list; a stop lookup only for those stops (`stopsByRadius` around
  each, or one name), kept 12 hours; a board for the card's look-ahead
  (`timeRange`) and its row cap (`numberOfDepartures`), with only the
  fields a row shows, answered at most the card's row cap (and with the
  action's `routes`, only those routes; the cards send none, since their
  Volán and city timetables list every route at the stop too). No vehicle or position request: those
  stay the realtime hub's. These share the planner's rate limit, with a
  share of their own (12 in a burst and one every five seconds), so the
  boards never take a token the delays need. That carries twelve different
  boards a minute, the next departure sensors' (one a minute each) included:
  some nine cards at the default refresh of 45 seconds. Over it they take
  turns, the one longest without an answer first (a refused one keeps its
  place three minutes, at most half a burst held for such), and a board
  whose turn it is not is answered as it was last for up to three minutes;
  one without such an answer is refused and leaves the
  card on its timetable. A board is asked at most every 30 seconds for the
  same stops, window and cap, whatever the number of cards; an 8-second
  timeout per request, 2 MB per answer at most.
- **Outages.** A failing feed is not asked again for a minute (a static zip
  for 15 minutes), is logged once when it starts failing and once when it
  answers again, and the cards keep the timetable meanwhile (a static zip's
  train numbers from before stay in use, see above). A failing planner
  likewise: a minute's backoff, one warning, one line when it answers
  again, and the feeds meanwhile. The backoff is shared: the planner
  failing the BKK boards' requests (30 s; not a board's own failure, see
  [BKK boards when FUTÁR fails](#bkk-boards-when-futár-fails)) holds back
  the delays' requests too, and the other way round (not a delay
  request's own failure either: that holds back its own trips only). The vehicle requests
  alone back off on their own (3 minutes) and set no shared backoff. The
  planner failing a departure board's request (no answer, a timeout, HTTP
  5xx, 429 or 403, an answer that is not JSON) sets the shared backoff for
  30 s too; a board or stop lookup failing for its own sake (an answer
  over the cap, a GraphQL error, one of the wrong shape) backs nothing
  off, and that request is not repeated for 10 minutes: the action
  answers `planner_unavailable` meanwhile, and the card reads its
  timetable.

## The action

`hungarian_transport.realtime` (response only; any logged-in user, like the
timetables the cards read anyway):

```yaml
action: hungarian_transport.realtime
data:
  feed: volan-szekesfehervar
  trips:
    - key: "1"
      trip_id: hkir_H6112_607-1
      date: "20261102"
      stops: [hkir_666060, hkir_665955, hkir_666225]
      from: 1
      to: 2
      repeat: []        # indices of stops the trip calls at more than once
      # first, calls: position of stops[0] in the trip and the trip's number
      # of calls, for a feed with other stop ids (Debrecen); with a trip_id
```

```yaml
feed: volan-szekesfehervar
updated: 1793605797
trips:
  "1":
    trip_id: hkir_H6112_607-1
    delay: 190          # seconds, at stops[from]
    time: null          # predicted epoch, when the feed gives one
    dest_delay: 181     # at stops[to]
    dest_time: null
    approx: false       # true: the vehicle's current delay, not at your stop
    canceled: false     # the trip is CANCELED or DELETED in the feed
    skipped: false      # true: the trip passes stops[from] or stops[to] by
    vehicle: {lat: 47.19302, lon: 18.403648, bearing: 327.0, speed: 1.9, timestamp: 1793605748, stop_id: hkir_665955_2, status: 1}
```

A stop without an update of its own takes the nearest earlier stop's delay,
the one the vehicle left it with.
A stop the feed marks SKIPPED has no delay (`skipped`), and one marked
NO_DATA (or after a NO_DATA stop) has none either, not even the approximate
one. A stop a loop trip calls at twice (listed in `repeat`) takes its first
update after the previous stop's, or its first one when there is none after
it (a feed that dropped the calls already served); a stop the trip calls at
once sets the order. Of the updates a station's stands have in a row,
`stops[from]` takes the last and `stops[to]` the first; a stand that is the
next of `stops` itself (a far platform the index lists apart) is not one of
them, so the card names it even without a destination. A stop with a predicted time but no delay answers
with `time` and a null `delay` (`dest_time` and `dest_delay` for the
destination): the card counts the departure and the ride time from the
times then. A feed whose
header timestamp is more than 15 minutes old is a stalled publisher, not live
data: it answers as unavailable.

A trip may also be asked by `route` and `start` (minutes after the service
day's midnight, up to 2880) or by `train` (digits). A `train` without a
`date` may carry `sched`, its scheduled departure at `stops[from]` as an
epoch: the run of that day, or of the night before, is meant instead of
today's. The card sends it for every such row: a night train is still on its
way in the morning. For a row leaving today from 6:00 on it only picks the
run whose alerts are shown; the live data is today's run's, if it has any. An
integration updated
but not restarted yet refuses `sched`, `first` and `calls`: the card then
repeats the call without them, so until the restart such a row may get
another night's run, and a Debrecen row the vehicle's current delay. A
`date` is eight
digits (YYYYMMDD); a row whose date is no calendar day (20261131) fails
no call and is never asked of the planner, not even for today: the feeds
match it as they can (a `train` row reads the feeds, a `trip_id` or
`route` + `start` row reads none). A `trip_id` or `route` that is only the
feed's prefix (`1:`) is never asked of the planner. Up to 40 trips of up to
120 stops per call; anything longer is refused before a feed is touched.
When nothing can be looked up the answer has no trips and an `error`:
`rt_no_feed` (no feed for that operator) or `rt_unavailable` (the feed cannot
be reached now).

### planner_board

`hungarian_transport.planner_board` (response only) answers a Volán, city
or MÁV card's [departure board from mavplusz.hu](#departure-boards-from-mavpluszhu):

```yaml
action: hungarian_transport.planner_board
data:
  feed: volan-szekesfehervar   # the card's operator id (dkv, volan-helykozi: aliases)
  origin:
    stops: [hkir_666060]       # the card's index stop ids, at most 8
    points: [{lat: 47.19, lon: 18.41}]   # their coordinates, at most 8
    name: Székesfehérvár, autóbusz-állomás   # at most 100 characters
    code: ""                   # MÁV: the station's nine-digit code
  # dest: optional, the same fields (a departure is listed only when its trip calls there after)
  minutes_after: 180           # look-ahead, 15–480 minutes
  limit: 40                    # row cap, 1–80
  routes: []                   # route short names, at most 32 (the cards send none)
  at: 1793605797               # optional start (epoch), a day back to eight days ahead
  timetable: false             # true: the scheduled departures from now, from the timetables in Home Assistant
```

With `timetable: true` no request leaves Home Assistant ([Without
internet](#without-internet)): the answer has `timetable: true` and only
scheduled rows, whatever the mavplusz.hu option is, or `planner_unavailable`
when no valid timetable of the operator is stored, or `planner_rate_limited`
after 20 stops not asked for before in a short time (one more every 10
seconds): each reads a whole index. `at` is ignored. A stop is
found by its `name`, a MÁV station by its `code`, else by its `name`.

The answer is `feed` and its `departures`, at most `limit`. A departure
at a stop the lookup took for the card's own (by id or name; of a
station, only those of its poles) carries `at_origin: true`: the card keeps it although the
planner's stop id is not the index's (Miskolc). One that
cannot be given has no departures, an `error` and a `detail`:
`planner_off` (the mavplusz.hu option is off), `planner_no_feed` (the
operator is not in the planner), `planner_no_stop` (the origin or the
destination is no planner stop), `planner_rate_limited` (over the boards'
share of the rate limit, and no answer of the last three minutes) or
`planner_unavailable` (mavplusz.hu down or backing off, an error in place of
a stop's board, the same request failed for its own sake within 10 minutes,
Home Assistant starting).

## Privacy

The requests carry no personal data: the User-Agent names the project, not
the installation. A feed is asked for as a whole, not for the trips a card
shows. The planner is asked for what the cards and the next departure
sensors show, and nothing else:
the stops of their departure boards (ids, coordinates, names),
trip ids with their service dates (a row's own trip, the resolved trips of
a route + start row, and every trip of a train's number for the row's
service date, or for today and yesterday, so last night's runs too, or for
the day the row leaves and the one before), route ids with a date for the route
lists of route + start rows, agency ids and route ids with a date for
the rows of an index without trip ids (route name), and route ids for the vehicles of live
realtime-pattern trips (and while BKK FUTÁR fails, the BKK ids below).
So mavplusz.hu can tell
which stops and timetable rows some Home Assistant displays, as it can for anyone
using its own site. The vehicles' plate numbers in the feeds are not
passed on to the cards, and are not asked of the planner.

The planner fixtures are real answers to the module's own queries:
`tests/fixtures/realtime/mavplusz_trips.json` (2026-11-14, four Volán
trips, calls trimmed), `mavplusz_routes.json` (2026-11-14, the route
lists of Veszprém 2 and Miskolc 32 and 14 and two running trips),
`mavplusz_trains.json` (2026-11-18, four train runs, unedited),
`mavplusz_rt_pattern.json` (2026-11-18, three MODIFIED trains and their
routes' vehicles, unedited: one request of both kinds as the code asked
then, split in two by the tests) and `mavplusz_bkk.json` (2026-11-18, a
BKK board and trip details). Tests edit copies of them in memory only.
The other fixtures (`tests/fixtures/realtime/`) are real feeds of
2026-11-02 trimmed to a few trips, with the vehicle descriptors and entity
ids (plates) removed.

- **Departure boards.** For a Volán, city or MÁV card the planner is asked
  the card's stops (their ids, coordinates and name, or a MÁV station's
  code), its destination's the same way, its look-ahead and row cap,
  nothing else: mavplusz.hu can tell which stops
  some Home Assistant displays, as it can for anyone using its own site.
  `tests/fixtures/realtime/planner_board.json` holds real answers of
  2026-12-06 to these requests (four cards, unedited).
- **A ride's map.** Opening the map of a Volán or city row asks the planner
  for that trip's route (`planner_trip`): its trip id and service date,
  nothing else. mavplusz.hu can tell which trip's map some Home Assistant
  opens.
- **BKK boards while FUTÁR fails.** The planner is asked for the BKK stop,
  station and pole ids a card shows (and the poles FUTÁR named for a
  station) and the BKK trip ids of its rows with their service date,
  nothing else: mavplusz.hu can tell which Budapest stops and trips some
  Home Assistant displays while FUTÁR fails, as it can for anyone using
  its own site. Nothing is asked of it while FUTÁR answers.

## Decoding

Home Assistant does not ship the `protobuf` package: from 2024.10 to 2026.2
it is only a version pin in `package_constraints.txt`, not a dependency. The
integration reads the fields it needs with a small wire-format decoder in
`realtime.py` (FeedHeader timestamp; TripUpdate trip, stop_time_update
delays and times, schedule relationships; VehiclePosition trip, position,
timestamp, current stop; Alert texts, periods and the trips, routes and
stops they inform about), run in the
executor: the Volán intercity trip updates (1,584 trips, 48,000 stop updates)
take about 0.3 s on a laptop.

## Service alerts

A feed's Alert entities are kept with its trip updates (at most 500 a feed,
200 informed entities and 400 active periods each). The `realtime` service's answer for a trip
carries, under `alerts`, up to four alerts in force now that are about the
trip, its route or one of the card's stops from the boarding one on (the
earlier ones a request names are there for the delays). Each informed entity is matched
whole: one about route R at stop S is shown on R's trips at S only. An alert
about an agency or a route type alone is left out (but for Mór's, below). A trip the feed has no
update or position for gets an answer with `alerts_only: true` and its
alerts alone, so a card keeps the rest of what it knew. Its route
alerts are matched on the feed's route id: the card's route with and
without the source's prefix, or for a route_name request (whose route is a
short name) the route ids the planner found it on, none without them.
The Volán index has the line's number for a route too (`1131` for
`hkir_V-O-200-1131`), so a row with a trip id is also matched on the route
the planner gives for the trip, live or not. With the planner off or down
only a live coach's route is known: the others get no route alerts.
A train row names no trip, and MÁV's alerts name nothing else ("A vonat nem
közlekedik."): they are matched on the trips of its number in the static
GTFS that run on the row's service day by its calendar (often two: an
InterCity and a gyorsvonat trip of the same train). For a row with a
`sched` the first and last call of those trips (`stop_times.txt`, read with
the numbers) tell last night's run from tonight's, with the planner down
too. The alert must be in force on that day as well, so today's cancellation
is not shown on tomorrow's run of the same trip id. A run past midnight also
takes one that starts before it is over, but not one starting at midnight
sharp: a whole day's notice about the next night's run, whether the train is
live or not. An alert that names
a stop and no trip is shown whichever day's run the row is.
While a feed of the answer failed or is stale the answer has
`partial: true`: the cards then add its alerts to the realtime ones they
have rather than replace them, since the failed feed's are missing, not
withdrawn. One no answer had for ten minutes goes all the same, and a
departure or a ride keeps at most four of them. Each alert has `id`, `header` and `description` by language,
`url` (https only), `start` and `end`. The departure card shows them with
FUTÁR's and Transitous' (src/lib/alerts.js). Alerts come only with the
GTFS-Realtime feeds.

Most sources also have a Service Alerts feed of their own, apart from the
trip updates and positions: jbb serves `alerts.pb` beside them for MÁV,
GYSEV, the Volán intercity coaches and every Volán town network, DKV, MVK,
V-Busz and Paksbusz, Orosháza's publisher `service_alerts.pb`, and Mór's
`helyi.morikozlekedes.hu/gtfs-rt/alerts.pb` (the list is Transitous'
`feeds/hu.json`). Mór publishes nothing else live, so its source has no
trip updates or positions: its cards keep the timetable's times and get the
alerts. That file is written only when an alert changes, days apart, so its
age is no sign of an outage (`"alerts_on_change": true`; any other feed over
15 minutes old counts as stale), and its notices about the whole network name
the agency `mhj` alone, which is shown on every trip (`"alert_agency"`). A source names it under `alerts` in
`realtime_feeds.json`. It is read at most every 5 minutes
(`ALERTS_INTERVAL`), also when mavplusz.hu answers the trips, which carry
no alerts of their own; its alerts join those of the trip updates (the same
id once) and are matched the same way. While it fails or is stale the
answer is `partial`.

## Limits

- mavplusz.hu answers train numbers only through the static MÁV and
  GYSEV GTFS: while neither a copy of it nor its download is there, trains
  are matched on the feeds, which cannot match them either. The planner's
  vehicle names its trip but not the run's day: a daily train with
  realtime data on both last night's run and today's (a night train on its
  way while the next one already has predictions) shows the one vehicle on
  today's run.

- Cards with an index from before this change (no trip ids) get live data
  for Veszprém, Miskolc, Debrecen (route + start) and MÁV, and with the
  mavplusz.hu option on for the Volán coaches and the Volánbusz town
  networks (route name); Paks and Orosháza keep the timetable until they
  get a newer index.
- The weekly index from GitHub Pages (or the release's) can be a few days
  older than the live feed: a trip the operator renamed since has no live
  data until the next weekly index (or the local daily timetable update).
- Debrecen's city operator is `debrecen` (menetbrand's slug; `dkv`, the
  Transitous name, is an alias, as `volan-helykozi` is of `volan`). The
  `gysev` feed has no card operator: GYSEV trains are read through the
  `mav` feed's second source.
- In the planner card only the timetable journeys (a city ride to a
  railway station, then the train) are retimed by the feeds; a journey
  from Transitous or BKK FUTÁR comes with that planner's own live times.
  Between plans (made again on the card's reload or after five minutes)
  only the rides it chose follow the feeds: a ride the feed has no answer
  for keeps its last times, and a better trip that turns up live is taken
  only at the next plan.
