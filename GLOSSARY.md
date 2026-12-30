# Glossary

Domain terms used in the code, the tests and the reviews. Architecture words
(module, interface, seam, adapter, depth) keep their usual meaning.

**Stop pair**: the origin and destination stops a card is set up for. Every
departure board, journey plan and ride map answers for one stop pair.

**Departure row**: one departure from the origin towards the destination, as
the cards show it: line label, headsign, scheduled and live departure, ride
time, and where it came from (`source`: `futar`, `gtfs`, `elvira`,
`mavplusz` or `motis`). Rows from different sources are merged into one
list; a row's trip id keeps its source prefix (`gtfs:`, `elvira:`,
`mavplusz:`, `motis:`; a FUTÁR trip id has none) as a key, but decisions
read `source` (`rowRole`: a planner row counts as an ELVIRA train or a GTFS
coach or bus).

**Planner row**: a departure row of a Volán, city or MÁV card's board from
mavplusz.hu (`planner_board`), asked before the GTFS indexes and ELVIRA and
authoritative for the list, its times and delays; joined to the timetable
row of its trip, else of its line within a minute (keeping that row's
`gtfs:` trip id; an unjoined row has a `mavplusz:` one), or to ELVIRA's
train of its number, which add data but no rows. An unjoined row is left
out when the timetable shows its line calling at the card's stop but never
going on to its destination. Its route on the map is the planner's own trip's
(`planner_trip`), else the joined timetable row's.

**ELVIRA row**: a departure row built from MÁV's ELVIRA station boards by the
integration. `destHit` says the destination's arrival board confirmed the
train calls there; when ELVIRA is the board, a MÁV card lists only those
trains. `canceled` says ELVIRA's notice is that the train does not run.

**Departure board**: the ordered departure rows a hop card shows for its stop
pair at one moment, with its banner (why rows are missing or old) and its
phase (partial, board, filled: the Transitous fill of an empty board,
done, and others). Polling produces a new board from the previous one. A
source that could not answer a poll, or not for all of it (one pole, a
trip's stops), is not an empty answer: its rows still due stay beside the
other sources' (a departure another source lists too is that source's row,
with the last known delay until a live one comes), and the banner says why, unless the board does without that
source (FUTÁR on a Volán card, ELVIRA beside FUTÁR's or the timetables'
rows).

**MÁV board**: the departure board of a card in MÁV mode, built from
planner rows (mavplusz.hu) rather than FUTÁR, with ELVIRA rows as the board
when the planner cannot answer and ELVIRA's platform, booking marks and
cancellation joined by train number.

**Scheduled board**: the departures of a mavplusz.hu operator or BKK from the
timetables stored in Home Assistant (`fallback_departure.py`), shown only
while the live sources cannot be reached; its rows have no live times
(`timetable`, `timetable_only`).

**Route pattern**: the stop sequences (variants) of one route, used to tell
whether a route's trips from the origin reach the destination. Patterns
are kept in the browser (the newest 120); one proves a trip only while it
is under three hours old and from the same day.

**Served MÁV index**: the MÁV route index the integration currently serves to
the cards. A build of the same feed replaces it only by the shared
same-feed rule; one of another feed only when that feed is newer.

**Ride map**: the map of one departure row's trip between the stop pair: the
route shape, and where the rider boards and alights.

**Journey plan**: the planner card's multi-leg answer for a stop pair, either
for now (replanned as time passes) or for a chosen time.
