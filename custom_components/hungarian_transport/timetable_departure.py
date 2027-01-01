"""Next departure boards from the city timetable index, for the networks
mavplusz.hu does not carry (departure.py's sensors and get_departures).

The cards read the same index (www/city-index.json.gz, kept current by
weekly_timetables.py) in the browser (src/lib/gtfs.js gtfsDepartures). Here
a sensor names its stops as the index does ("Hősök tere", "Autóbusz-
állomás"; the town may be left out), compared folded (planner_board.fold):
only the trips that call at a sensor's origin (then its destination) are
kept, so a sensor costs a few hundred trips of memory, not the 56,000 of the
whole index. The index is read when a stop is first asked for and after a
change of the file; the queries waiting for it then (every sensor's, at a
start) share one read.

The board has no live times: realtime is False and delay 0 on every row.
"""
from __future__ import annotations

from collections.abc import Callable, Sequence
from dataclasses import dataclass
from datetime import date, datetime, timedelta
import gzip
import logging
from pathlib import Path
import threading
import time
from typing import Any
from zoneinfo import ZoneInfo
import zlib

from .jsonsafe import loads_by_row
from .planner_board import LOOP_GAP, fold
from .responses import PLANNER_NO_FEED, PLANNER_NO_STOP, PLANNER_RATE_LIMITED, PLANNER_UNAVAILABLE

_LOGGER = logging.getLogger(__name__)

# The city index operators (its "o" list) mavplusz.hu has no board for: a
# sensor of theirs reads the timetable. Their labels are
# selector.departure_feed's in translations/.
FEEDS: tuple[str, ...] = (
    "hodmezovasarhely",
    "budaors",
    "dombovar",
    "kiskunhalas",
    "varpalota",
    "kecskemet-kisvasut",
    "oroshaza",
    "mor",
    "urom",
    "budapest-siklo",
    "dunakeszi-komp",
    "szentendre-rev",
    "balaton-komp",
    "budapest-villamos-kiallas",
)
TZ = ZoneInfo("Europe/Budapest")
INDEX_NAME = "city-index.json.gz"
# The index compressed is ~1.5 MB; one far larger is not read. The same
# ceiling as the weekly updater's (weekly_timetables.MAX_INDEX), so an index
# it installs is one this reads.
MAX_INDEX_BYTES = 48 * 1024 * 1024
# Boards kept (one per sensor's stops), the least recently used dropped.
MAX_BOARDS = 64


@dataclass(slots=True)
class _Trip:
    service: int
    route: str
    stops: list[str]
    mins: list[int]
    # When it reaches each stop: earlier than mins where it waits.
    arrs: list[int]
    board: list[int]
    dest: list[int]


@dataclass(slots=True)
class _Board:
    """The trips of one origin (and destination) and the index's calendar."""

    trips: list[_Trip]
    calendar: list[Any]
    added: list[Any]
    removed: list[Any]
    # The last day (YYYYMMDD) of the network's timetable: "" when not asked
    # for (extract gives it).
    last: str = ""


def _stop_names(name: str) -> set[str]:
    """A stop name folded, with and without its town ("Pécs, Árkád")."""
    folded = fold(name)
    out = {folded} if folded else set()
    head, sep, tail = str(name or "").partition(", ")
    if sep and head and fold(tail):
        out.add(fold(tail))
    return out


def _full_name(name: str) -> set[str]:
    """A stop name folded, town and all: a network of the whole country
    (Volán) has an "autóbusz-állomás" in every town."""
    folded = fold(name)
    return {folded} if folded else set()


def last_day(index: dict[str, Any], services: set[int]) -> str:
    """The last day (YYYYMMDD) any of the services runs on, "" for none."""
    out = ""
    for si in services:
        cal = index["c"][si] if 0 <= si < len(index.get("c") or []) else None
        if not cal:
            continue
        if "1" in str(cal[0] or ""):
            out = max(out, str(cal[2] or ""))
        added = (index.get("a") or [])[si:si + 1]
        out = max([out, *(str(day) for day in (added[0] if added else None) or ())])
    return out


def _service_ok(board: _Board, si: int, ymd: str, dow: int) -> bool:
    """gtfs.js volanServiceOk: the week pattern and range, then the added
    and removed dates."""
    cal = board.calendar[si] if 0 <= si < len(board.calendar) else None
    if not cal:
        return False
    days, start, end = str(cal[0] or "0000000"), str(cal[1] or ""), str(cal[2] or "")
    ok = start <= ymd <= end and len(days) > dow and days[dow] == "1"
    if 0 <= si < len(board.added) and ymd in {str(x) for x in board.added[si] or ()}:
        ok = True
    if 0 <= si < len(board.removed) and ymd in {str(x) for x in board.removed[si] or ()}:
        ok = False
    return ok


def day_base(day: date) -> int:
    """GTFS times count from noon minus 12 hours (gtfs.js gtfsDayBase)."""
    noon = datetime(day.year, day.month, day.day, 12, tzinfo=TZ)
    return int(noon.timestamp()) - 12 * 3600


def _call_notes(t: list[Any], mins: list[int]) -> tuple[list[int], set[int], set[int]]:
    """A trip row's arrival minutes and the positions nobody boards or
    alights at, from its optional eighth element (gtfs.js gtfsArrMin,
    gtfsBoards, gtfsAlights); an index built before it has none."""
    notes = t[7] if len(t) > 7 and isinstance(t[7], list) else []
    waits, no_board, no_alight = ([*notes, [], [], []])[:3]
    arrs = list(mins)
    for i, wait in zip(waits[::2], waits[1::2]):
        if 0 <= i < len(arrs):
            arrs[i] -= wait
    return arrs, set(no_board), set(no_alight)


def extract(
    index: dict[str, Any], feed: str, origin: str, dest: str | None
) -> tuple[_Board | None, str | None]:
    """The trips of `feed` calling at the stop named origin (and after it at
    dest); (None, which end was not found) when a stop is not in the index."""
    op = next((i for i, o in enumerate(index.get("o") or []) if isinstance(o, list) and o and o[0] == feed), None)
    if op is None:
        return None, "feed"
    board, missing = extract_trips(index, {op}, origin, dest)
    if board is not None:
        board.last = last_day(index, network_services(index, {op}))
    return board, missing


def network_services(index: dict[str, Any], ops: set[int] | None) -> set[int]:
    """The services of the operators ops' trips (every trip's for None)."""
    own = None if ops is None else {i for i, s in enumerate(index.get("s") or ()) if len(s) > 3 and s[3] in ops}
    return {
        t[0]
        for t in index.get("t") or ()
        if isinstance(t, list) and len(t) > 3 and t[2] and (own is None or t[2][0] in own)
    }


def extract_trips(
    index: dict[str, Any],
    ops: set[int] | None,
    origin: str,
    dest: str | None,
    names_of: Callable[[str], set[str]] = _stop_names,
) -> tuple[_Board | None, str | None]:
    """extract's board of the operators ops (positions in the index's "o"),
    None for an index of one network; names_of gives the names a stop
    answers to."""
    want = names_of(origin)
    want_dest = names_of(dest) if dest else set()
    stops = index.get("s") or []
    names: dict[int, str] = {}
    at_origin: set[int] = set()
    at_dest: set[int] = set()
    for i, s in enumerate(stops):
        if not isinstance(s, list) or len(s) < 2 or (ops is not None and (len(s) < 4 or s[3] not in ops)):
            continue
        folded = names_of(str(s[1] or ""))
        names[i] = str(s[1] or "")
        if want & folded or str(s[0]) == origin:
            at_origin.add(i)
        if want_dest and (want_dest & folded or str(s[0]) == dest):
            at_dest.add(i)
    if not at_origin:
        return None, "origin"
    if want_dest and not at_dest:
        return None, "destination"
    trips: list[_Trip] = []
    for t in index.get("t") or []:
        if not isinstance(t, list) or len(t) < 4:
            continue
        ps, ms = t[2] or [], t[3] or []
        if not any(p in at_origin for p in ps):
            continue
        mins = [int(m) for m in ms]
        arrs, no_board, no_alight = _call_notes(t, mins)
        board = [o for o, p in enumerate(ps) if p in at_origin and o not in no_board]
        if not board:
            continue
        hits: list[int] = []
        if want_dest:
            hits = [j for j, p in enumerate(ps) if p in at_dest and j > board[0] and j not in no_alight]
            if not hits:
                continue
        trips.append(
            _Trip(int(t[0]), str(t[1]), [names.get(p, "") for p in ps], mins, arrs, board, hits)
        )
    return _Board(trips, index.get("c") or [], index.get("a") or [], index.get("r") or []), None


def board_rows(
    board: _Board, now: float, minutes: int, limit: int, routes: Sequence[str] = ()
) -> list[dict[str, Any]]:
    """The departures within minutes from now, as planner_board's rows."""
    keep = {fold(r) for r in routes if fold(r)}
    today = datetime.fromtimestamp(now, TZ).date()
    rows: list[dict[str, Any]] = []
    # One row per (route, minute, terminus): two trips to different ends are
    # two departures.
    seen: set[tuple[str, int, str]] = set()
    for off in (-1, 0, 1):
        day = today + timedelta(days=off)
        ymd, dow = day.strftime("%Y%m%d"), day.weekday()
        base = day_base(day)
        # From now on: a visit just gone would hide the trip's next one
        # within LOOP_GAP (a loop calling at the stop twice).
        earliest, latest = now, now + minutes * 60
        for trip in board.trips:
            if keep and fold(trip.route) not in keep:
                continue
            if not _service_ok(board, trip.service, ymd, dow):
                continue
            last_dep: int | None = None
            for o in trip.board:
                # The last stop is the trip's arrival, no departure.
                if o >= len(trip.mins) or o >= len(trip.stops) - 1:
                    continue
                dep = base + trip.mins[o] * 60
                if dep < earliest or dep > latest:
                    continue
                to = next((j for j in trip.dest if j > o), None) if trip.dest else None
                if trip.dest and to is None:
                    continue
                if last_dep is not None and dep - last_dep < LOOP_GAP:
                    continue
                last_dep = dep
                last = to if to is not None else len(trip.stops) - 1
                headsign = trip.stops[last] if 0 <= last < len(trip.stops) else ""
                if (trip.route, dep, headsign) in seen:
                    continue
                seen.add((trip.route, dep, headsign))
                arrival = base + trip.arrs[to] * 60 if to is not None and to < len(trip.arrs) else None
                rows.append(
                    {
                        "trip_id": f"gtfs:{trip.route}:{ymd}:{trip.mins[o]}:{headsign}",
                        "route": trip.route,
                        "headsign": headsign,
                        "sched": dep,
                        "dep": dep,
                        "delay": 0,
                        "realtime": False,
                        **(
                            {"arrival": arrival, "travel": round((arrival - dep) / 60)}
                            if arrival is not None and arrival >= dep
                            else {}
                        ),
                    }
                )
    rows.sort(key=lambda r: r["dep"])
    return rows[:limit]


# What the actions may read: any user may call planner_board (timetable) and
# get_departures with any stop, and a board not extracted yet reads a whole
# index (seconds and up to 200 MB on a small machine). A dashboard's cards
# opened together fit in the burst; the boards extracted are free.
READ_BURST = 20
READ_EVERY = 10.0


class ReadLimit:
    """READ_BURST index reads for the actions, one more every READ_EVERY s."""

    def __init__(self, monotonic: Callable[[], float] = time.monotonic) -> None:
        self._monotonic = monotonic
        self._reads = float(READ_BURST)
        self._at = monotonic()

    def take(self) -> bool:
        """Whether one more read is allowed; it is counted then."""
        now = self._monotonic()
        self._reads = min(READ_BURST, self._reads + (now - self._at) / READ_EVERY)
        self._at = now
        if self._reads < 1:
            return False
        self._reads -= 1
        return True


# One index in memory at a time, whichever file it is: an outage makes the
# sensors and cards of every operator read theirs in the same minute, and one
# takes up to 200 MB. Always taken after an IndexBoards' own lock.
_READING = threading.Lock()


class IndexBoards:
    """Boards extracted from one index in www/, kept until its file changes."""

    def __init__(
        self,
        path: Path,
        run: Callable[..., Any],
        extract_board: Callable[..., tuple[Any, str | None]],
    ) -> None:
        self._path = path
        # extract_board(index, *key): the board of key, or None and why not.
        self._extract = extract_board
        # hass.async_add_executor_job: the index is read off the event loop.
        self._run = run
        self._lock = threading.Lock()
        self._stamp: tuple[int, int] | None = None
        self._boards: dict[tuple[Any, ...], tuple[Any, str | None]] = {}
        # The boards queries wait for: whichever reads the index extracts all.
        self._wanted: set[tuple[Any, ...]] = set()

    def _stat(self) -> tuple[int, int] | None:
        try:
            st = self._path.stat()
        except OSError:
            return None
        return st.st_mtime_ns, st.st_size

    def _load(self, keys: list[tuple[Any, ...]]) -> dict[tuple[Any, ...], tuple[Any, str | None]]:
        """The boards of keys, read from the index (in the executor) when
        not yet extracted, with those other queries wait for. Returned under the lock: a reload by another
        query after it cannot take them away."""
        with self._lock:
            stamp = self._stat()
            if stamp != self._stamp:
                self._boards.clear()
                self._stamp = stamp
            missing = [k for k in keys if k not in self._boards]
            if not missing or stamp is None:
                return {k: self._boards[k] for k in keys if k in self._boards}
            if stamp[1] > MAX_INDEX_BYTES:
                raise ValueError(f"{self._path.name} is over {MAX_INDEX_BYTES} bytes")
            with _READING:
                with gzip.open(self._path, "rt", encoding="utf-8") as fh:
                    index = loads_by_row(fh.read())
                # copy() is one step: the event loop adds to the set meanwhile.
                missing += [k for k in self._wanted.copy() if k not in self._boards and k not in missing]
                for key in missing:
                    self._boards[key] = self._extract(index, *key)
                del index
            got = {k: self._boards[k] for k in keys}
            while len(self._boards) > MAX_BOARDS:
                # A stop the index lacks goes first: an action's made-up ones
                # must not push out the sensors' boards.
                self._boards.pop(next((k for k, (b, _why) in self._boards.items() if b is None), next(iter(self._boards))))
            return got

    def has(self, key: tuple[Any, ...]) -> bool:
        """Whether the board of key is extracted: asking for it reads no
        index, unless the file has changed."""
        return key in self._boards

    async def board(self, key: tuple[Any, ...]) -> tuple[Any, str | None]:
        """The board of key, or None and why not ("index": there is no such
        file). OSError, ValueError or EOFError for an index not readable."""
        self._wanted.add(key)
        try:
            boards = await self._run(self._load, [key])
        finally:
            self._wanted.discard(key)
        return boards.get(key, (None, "index"))


class TimetableDepartures(IndexBoards):
    """The boards of the timetable feeds: query() as planner_board's
    PlannerDepartures.query, read from the city index in www/."""

    def __init__(
        self,
        www: Path,
        run: Callable[..., Any],
        clock: Callable[[], float] = time.time,
        monotonic: Callable[[], float] = time.monotonic,
    ) -> None:
        super().__init__(
            www / INDEX_NAME, run, lambda index, feed, origin, dest: extract(index, feed, origin, dest or None)
        )
        self._clock = clock
        self._limit = ReadLimit(monotonic)

    async def query(
        self,
        feed: str,
        origin: str,
        dest: str | None,
        minutes: int,
        *,
        limit: int,
        routes: Sequence[str] = (),
        limited: bool = False,
    ) -> dict[str, Any]:
        """The answer has "until" too, the timetable's last day (YYYY-MM-DD).
        limited: an action any user may call (get_departures), whose index
        reads are counted (ReadLimit); a sensor's are not."""
        empty: dict[str, Any] = {"feed": feed, "departures": []}
        if feed not in FEEDS:
            return {**empty, "error": PLANNER_NO_FEED, "detail": f"{feed} has no timetable board"}
        key = (feed, origin, dest or "")
        if limited and not self.has(key) and not self._limit.take():
            return {**empty, "error": PLANNER_RATE_LIMITED, "detail": "too many new timetable boards at once"}
        try:
            board, missing = await self.board(key)
        except (OSError, ValueError, EOFError, zlib.error) as err:
            _LOGGER.debug("City index not read: %s", err)
            return {**empty, "error": PLANNER_UNAVAILABLE, "detail": "the city timetable cannot be read"}
        if board is None:
            if missing in ("origin", "destination"):
                return {**empty, "error": PLANNER_NO_STOP, "detail": f"the {missing} is not a stop of {feed}"}
            return {**empty, "error": PLANNER_UNAVAILABLE, "detail": "the city timetable has no such network"}
        now = self._clock()
        rows = board_rows(board, now, minutes, limit, routes)
        if not rows and board.last < datetime.fromtimestamp(now, TZ).strftime("%Y%m%d"):
            # "No departures" would be untrue: what runs now is not known.
            return {
                **empty,
                "error": PLANNER_UNAVAILABLE,
                "detail": f"the timetable of {feed} on this Home Assistant ended on {board.last or 'an earlier day'}",
            }
        return {**empty, "departures": rows, "until": f"{board.last[:4]}-{board.last[4:6]}-{board.last[6:]}"}
