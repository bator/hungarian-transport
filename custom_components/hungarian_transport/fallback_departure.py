"""Departure boards from the timetables on this Home Assistant, for the
operators mavplusz.hu answers for, while it cannot be reached (no internet).

The indexes in www/ hold every operator's timetable (kept current by the
weekly and daily updates while there is a connection): Volán's
volan-index.json.gz and the Volánbusz town networks of city-index.json.gz,
the city networks' part of the latter, MÁV's in mav-index.json.gz
(mav_timetable.py) and BKK's in bkk-index.json.gz
(scripts/build_bkk_index.py), for while FUTÁR does not answer. query() answers with the rows planner_board gives, all
of them scheduled: realtime False, delay 0.

Who asks: the next departure sensors and get_departures (departure.py) once
the planner is unavailable, and a MÁV card (planner_board with timetable)
when ELVIRA does not answer either, or a BKK card. The Volán and city cards read the same
indexes in the browser. Every caller goes on asking the live source first,
each time, so live times are back with the first answer after an outage.

An index is read when a board of it is first needed; only the trips of the
stops asked for stay in memory. A timetable whose last day has passed is no
answer: "no departures" would be untrue.
"""
from __future__ import annotations

from collections.abc import Callable, Sequence
from datetime import datetime, timedelta
import logging
from pathlib import Path
import time
import zlib
from typing import Any, NamedTuple

from . import bkk_departure, mav_index, mav_timetable, planner_board
from .responses import (
    PLANNER_NO_FEED,
    PLANNER_NO_STOP,
    PLANNER_RATE_LIMITED,
    PLANNER_UNAVAILABLE,
    error_answer,
)
from .stop_names import CITY_INDEX, MAV_INDEX, VOLAN_INDEX
from .timetable_departure import (
    TZ,
    IndexBoards,
    ReadLimit,
    _Board,
    _full_name,
    _stop_names,
    board_rows,
    day_base,
    extract_trips,
    last_day,
    network_services,
)

_LOGGER = logging.getLogger(__name__)

RAIL_FEEDS = ("mav", "gysev")
BKK_INDEX = "bkk-index.json.gz"


class _Dated(NamedTuple):
    """A Volán or city board and the last day of its network's timetable."""

    board: _Board
    last: str

    def rows(self, now: float, minutes: int, limit: int, routes: Sequence[str]) -> list[dict[str, Any]]:
        return board_rows(self.board, now, minutes, limit, routes)


def _extract_dated(
    index: dict[str, Any], feed: str, origin: str, dest: str
) -> tuple[_Dated | None, str | None]:
    """The board of feed in the Volán or the city index; Volán's part of the
    city index is every Volánbusz town network."""
    ops: set[int] | None = None
    if "o" in index:
        ops = {
            i
            for i, op in enumerate(index["o"] or ())
            if isinstance(op, list)
            and op
            and (str(op[0]).startswith(planner_board.VOLAN_TOWN_PREFIX) if feed == "volan" else op[0] == feed)
        }
        if not ops:
            return None, "feed"
    names_of = _full_name if feed == "volan" else _stop_names
    board, missing = extract_trips(index, ops, origin, dest or None, names_of)
    if board is None:
        return None, missing
    services = network_services(index, ops)
    return _Dated(board, last_day(index, services)), None


# The kinds a train named only by its number and name may be ("367 HARGITA"),
# folded: a filter on one of them keeps such a train (_line).
NAMED_KINDS = frozenset({"ic", "ir", "ec", "en", "ex", "gy", "rj", "rjx"})


def _line(name: str, train: str) -> tuple[str, str]:
    """(line, train) of a train by its route's name and its own. MÁV names
    many routes by the train's number: "8140" is a stopping train, as
    mavplusz.hu has it ("Sz"); of "367 HARGITA", or a short number alone, the
    feed does not say the kind, so the line is "" and the name the train's."""
    number, _, rest = name.partition(" ")
    if not number.isdecimal() or number != train.split(" ", 1)[0]:
        return planner_board.train_line(name), train
    if rest:
        return "", train if " " in train else name
    return "Sz" if len(number) >= 4 else "", train


class _RailTrip(NamedTuple):
    service: tuple[Any, int]
    route: list[Any]
    trip_id: str
    train: str
    headsign: str
    # (stop id, departure, arrival at the destination or None), in minutes.
    calls: list[tuple[str, int, int | None]]


class _RailBoard(NamedTuple):
    trips: list[_RailTrip]
    last: str

    def rows(self, now: float, minutes: int, limit: int, routes: Sequence[str]) -> list[dict[str, Any]]:
        """The trains within minutes from now, as planner_board's rows."""
        wanted = planner_board.route_filter(routes)
        unknown_too = not wanted.isdisjoint(NAMED_KINDS)
        today = datetime.fromtimestamp(now, TZ).date()
        rows: list[dict[str, Any]] = []
        seen: set[tuple[str, int]] = set()
        for off in (-1, 0, 1):
            day = today + timedelta(days=off)
            base = day_base(day)
            for trip in self.trips:
                if not mav_timetable.runs(trip.service, day):
                    continue
                route, train = _line(planner_board.route_name(trip.route[0]), trip.train)
                if wanted and not (planner_board.fold(route) in wanted if route else unknown_too):
                    continue
                for stop, dep_min, arr_min in trip.calls:
                    dep = base + dep_min * 60
                    if not now <= dep <= now + minutes * 60:
                        continue
                    number = trip.train.split(" ", 1)[0]
                    key = (number if number.isdigit() else trip.trip_id, dep)
                    if key in seen:
                        continue
                    seen.add(key)
                    arrival = None if arr_min is None else base + arr_min * 60
                    rows.append(
                        {
                            "trip_id": f"{planner_board.MAV}:{trip.trip_id}",
                            "date": day.strftime("%Y%m%d"),
                            "route": route,
                            "route_type": trip.route[1],
                            "color": trip.route[2],
                            "text_color": trip.route[3],
                            "headsign": trip.headsign,
                            "trip_headsign": trip.headsign,
                            "train": train,
                            "stop": f"{planner_board.MAV}:{stop}",
                            "platform": "",
                            "sched": dep,
                            "dep": dep,
                            "delay": 0,
                            "realtime": False,
                            "arrival": arrival,
                            "travel": None if arrival is None else round((arrival - dep) / 60),
                            "at_origin": True,
                        }
                    )
        # An international train's coach groups are one departure.
        rows = planner_board._one_train(rows)
        rows.sort(key=planner_board._in_time)
        return rows[:limit]


def _stations(stops: list[Any], code: str, name: str) -> set[int]:
    """The stops of a station: its nine-digit code's (platforms are
    "005501024_5"), else those of its name as the cards compare them."""
    own = {i for i, s in enumerate(stops) if code and str(s[0]).split("_", 1)[0] == code}
    if own or not name:
        return own
    want = mav_index.fold(name)
    return {i for i, s in enumerate(stops) if want and mav_index.fold(str(s[1])) == want}


def _extract_rail(
    index: dict[str, Any], origin: tuple[str, str], dest: tuple[str, str] | None
) -> tuple[_RailBoard | None, str | None]:
    """The trains calling at origin (code, name) and after it at dest."""
    if not index.get("tt"):
        # An index built before it carried the timetable.
        return None, "feed"
    stops, patterns, times = index["ts"], index["tp"], index["tm"]
    at_origin = _stations(stops, *origin)
    if not at_origin:
        return None, "origin"
    at_dest = _stations(stops, *dest) if dest else set()
    if dest and not at_dest:
        return None, "destination"
    services = [mav_timetable.service_days(row) for row in index["tc"]]
    # Per pattern: the positions at the origin and at the destination.
    calls = [
        (
            [i for i, p in enumerate(pattern[:-1]) if p in at_origin],
            [i for i, p in enumerate(pattern) if p in at_dest],
        )
        for pattern in patterns
    ]
    trips: list[_RailTrip] = []
    for row in index["tt"]:
        service, route, trip_id, train, headsign, pattern, profile, start = row[:8]
        boards, alights = calls[pattern]
        if not boards or services[service] is None:
            continue
        no_board, no_alight = (row[8], row[9]) if len(row) > 9 else ((), ())
        mins = times[profile]
        found = []
        for o in boards:
            if o in no_board:
                continue
            to = next((j for j in alights if j > o and j not in no_alight), None)
            if dest and to is None:
                continue
            stop = str(stops[patterns[pattern][o]][0])
            found.append((stop, start + mins[2 * o + 1], None if to is None else start + mins[2 * to]))
        if found:
            end = headsign or str(stops[patterns[pattern][-1]][1])
            trips.append(
                _RailTrip(services[service], index["tr"][route], str(trip_id), " ".join(train.split()), end, found)
            )
    return _RailBoard(trips, _last_run(services)), None


class _BkkTrips(NamedTuple):
    """The trips of one route, headsign, stops, times and days."""

    service: tuple[Any, int]
    route: list[Any]
    headsign: str
    # (stop id, departure, arrival at the destination or None), in minutes
    # after a trip's first departure.
    calls: list[tuple[str, int, int | None]]
    starts: list[int]


class _BkkBoard(NamedTuple):
    groups: list[_BkkTrips]
    last: str

    def rows(self, now: float, minutes: int, limit: int, routes: Sequence[str]) -> list[dict[str, Any]]:
        """The departures within minutes from now, one a trip (its first
        call still to come), as bkk_departure's rows. routes: short names or
        FUTÁR's route ids."""
        wanted = planner_board.route_filter(routes)
        today = datetime.fromtimestamp(now, TZ).date()
        rows: list[dict[str, Any]] = []
        for off in (-1, 0, 1):
            day = today + timedelta(days=off)
            base = day_base(day)
            for group in self.groups:
                rid, name, kind, color, text = group.route
                if wanted and not wanted & {planner_board.fold(name), planner_board.fold(f"BKK_{rid}")}:
                    continue
                if not mav_timetable.runs(group.service, day):
                    continue
                for start in group.starts:
                    for stop, dep_min, arr_min in group.calls:
                        dep = base + (start + dep_min) * 60
                        if dep < now:
                            continue
                        if dep <= now + minutes * 60:
                            row = {
                                "trip_id": f"gtfs:bkk:{rid}:{day:%Y%m%d}:{start}:{stop}:{group.headsign}",
                                "route": name,
                                "route_id": f"BKK_{rid}",
                                "route_type": kind,
                                "color": color,
                                "text_color": text,
                                "headsign": group.headsign,
                                "stop": f"BKK_{stop}",
                                "platform": "",
                                "sched": dep,
                                "dep": dep,
                                "delay": 0,
                                "realtime": False,
                            }
                            if arr_min is not None:
                                row["arrival"] = base + (start + arr_min) * 60
                                row["travel"] = arr_min - dep_min
                            rows.append(row)
                        break
        rows.sort(key=lambda row: row["dep"])
        return rows[:limit]


def _bkk_stops(stops: list[Any], ids: tuple[str, ...], name: str, dest: bool = False) -> set[int]:
    """The stops of FUTÁR's ids (a stop's or its station's), else of the
    name: a name alone as bkk_departure finds it, exactly it, else but for a
    trailing " M"; that of ids BKK's timetable lacks (a combined station,
    BKK_CSF01131) with the " M" ones too, since the station holds them all:
    at Keleti the exact name is the metro's alone. A destination is any stop
    of the ids or of the name so."""
    if bkk_departure.is_id(name):
        ids, name = (*ids, name), ""
    own = {sid.upper().removeprefix("BKK_") for sid in ids}
    found = {i for i, s in enumerate(stops) if own & {str(s[0]).upper(), str(s[2]).upper()}}
    if not name or (found and not dest):
        return found
    want = planner_board.fold(name)
    exact = {i for i, s in enumerate(stops) if planner_board.fold(s[1]) == want}
    if exact and not dest and not ids:
        return exact
    same = bkk_departure.name_matcher(name)
    return found | {i for i, s in enumerate(stops) if same(s[1])}


def _extract_bkk(
    index: dict[str, Any], origin: tuple[tuple[str, ...], str], dest: tuple[tuple[str, ...], str] | None
) -> tuple[_BkkBoard | None, str | None]:
    """The BKK trips calling at origin (FUTÁR ids, name) and after it at dest."""
    stops, patterns, times = index["s"], index["p"], index["m"]
    at_origin = _bkk_stops(stops, *origin)
    if not at_origin:
        return None, "origin"
    at_dest = _bkk_stops(stops, *dest, dest=True) if dest else set()
    if dest and not at_dest:
        return None, "destination"
    services = [mav_timetable.service_days(row) for row in index["c"]]
    # Per pattern: the positions to board at, each with the one to alight at.
    rides: list[list[tuple[int, int | None]]] = []
    for pattern in patterns:
        path, no_board, no_alight = (pattern[0], pattern[1], pattern[2]) if len(pattern) > 2 else (pattern[0], (), ())
        found: list[tuple[int, int | None]] = []
        for o, p in enumerate(path[:-1]):
            if p not in at_origin or o in no_board:
                continue
            to = next((j for j in range(o + 1, len(path)) if path[j] in at_dest and j not in no_alight), None)
            if dest is None or to is not None:
                found.append((o, to))
        rides.append(found)
    groups = []
    for route, headsign, pattern, profile, service, starts in index["t"]:
        if rides[pattern] and services[service] is not None:
            # The arrivals are a list of their own only where the trip waits.
            path, leaves, comes = patterns[pattern][0], times[profile][0], times[profile][-1]
            calls = [(str(stops[path[o]][0]), leaves[o], None if to is None else comes[to]) for o, to in rides[pattern]]
            groups.append(_BkkTrips(services[service], index["r"][route], str(index["h"][headsign]), calls, starts))
    return _BkkBoard(groups, _last_run(services)), None


def _last_run(services: list[tuple[Any, int] | None]) -> str:
    """The last day (YYYYMMDD) any of the services runs on, "" for none."""
    days = [first + timedelta(days=mask.bit_length() - 1) for first, mask in filter(None, services)]
    return max(days).strftime("%Y%m%d") if days else ""


class FallbackDepartures:
    """The planner operators' and BKK's boards from the indexes in www/."""

    def __init__(
        self,
        www: Path,
        run: Callable[..., Any],
        clock: Callable[[], float] | None = None,
        monotonic: Callable[[], float] = time.monotonic,
    ) -> None:
        self._volan = IndexBoards(www / VOLAN_INDEX, run, _extract_dated)
        self._city = IndexBoards(www / CITY_INDEX, run, _extract_dated)
        self._mav = IndexBoards(www / MAV_INDEX, run, _extract_rail)
        self._bkk = IndexBoards(www / BKK_INDEX, run, _extract_bkk)
        self._clock = clock
        self._limit = ReadLimit(monotonic)

    async def query(
        self,
        feed: str,
        origin: planner_board.Endpoint,
        dest: planner_board.Endpoint | None,
        minutes: int,
        *,
        limit: int,
        routes: Sequence[str] = (),
        limited: bool = False,
    ) -> dict[str, Any]:
        """The scheduled departures as PlannerDepartures.query answers, with
        "timetable": True; an error when this Home Assistant has no timetable
        of the operator that is still valid, or not the stop. limited: an
        action any user may call (planner_board, get_departures), whose index
        reads are counted (ReadLimit); a sensor's are not."""
        empty: dict[str, Any] = {"feed": feed, "departures": []}
        if feed != bkk_departure.FEED and planner_board.planner_feed(feed) is None:
            return error_answer(empty, PLANNER_NO_FEED, f"{feed} has no timetable to fall back to")
        asked: list[tuple[IndexBoards, tuple[Any, ...]]]
        if feed in RAIL_FEEDS:
            end = (dest.code, dest.name) if dest else None
            asked = [(self._mav, ((origin.code, origin.name), end))]
        elif feed == bkk_departure.FEED:
            asked = [(self._bkk, ((origin.stops, origin.name), (dest.stops, dest.name) if dest else None))]
        else:
            key = (feed, origin.name, dest.name if dest else "")
            asked = [(self._volan, key), (self._city, key)] if feed == "volan" else [(self._city, key)]
        now = self._clock() if self._clock else time.time()
        today = datetime.fromtimestamp(now, TZ).strftime("%Y%m%d")
        rows: list[dict[str, Any]] = []
        valid = False
        why: list[str] = []
        for boards, board_key in asked:
            if limited and not boards.has(board_key) and not self._limit.take():
                return error_answer(empty, PLANNER_RATE_LIMITED, "too many new timetable boards at once")
            try:
                board, missing = await boards.board(board_key)
            except (OSError, ValueError, EOFError, zlib.error, LookupError, TypeError) as err:
                _LOGGER.debug("Timetable of %s not read: %s", feed, err)
                why.append("index")
                continue
            if board is None:
                why.append(str(missing))
                continue
            found = board.rows(now, minutes, limit, routes)
            if not found and board.last < today:
                # Past its last day, and that day's night trips are gone too.
                why.append("ended")
            else:
                valid = True
                rows += found
        if valid:
            # A town's coach may be in both of Volán's timetables.
            once: dict[tuple[str, int, str], dict[str, Any]] = {}
            for row in rows:
                same = row["trip_id"] if feed in (*RAIL_FEEDS, bkk_departure.FEED) else row["headsign"]
                once.setdefault((row["route"], row["dep"], same), row)
            departures = sorted(once.values(), key=lambda row: row["dep"])[:limit]
            return {**empty, "departures": departures, "timetable": True}
        for which in ("origin", "destination"):
            if which in why:
                return error_answer(empty, PLANNER_NO_STOP, f"the {which} is not a stop of {feed}'s timetable")
        return error_answer(empty, PLANNER_UNAVAILABLE, f"no valid timetable of {feed} on this Home Assistant")
