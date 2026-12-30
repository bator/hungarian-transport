"""MÁV's timetable inside the route index (mav-index.json.gz), for the
departures shown while neither mavplusz.hu nor ELVIRA answers.

mav_index reads MÁV's GTFS once; its rows pass through a Collector here on
the way, and tables() adds the timetable to the index as lists of its own.
Readers of the routes alone (the cards, older versions) ignore them, so they
are no new schema:

  "ts": stops     [stop_id, name]
  "tc": services  [first day (YYYYMMDD), days as a hex number: bit n is n
                   days after the first]
  "tr": routes    [short name, GTFS route_type, color, text color]
  "tp": patterns  [stop index, …]: the calls of a trip, in order
  "tm": times     [arrival, departure, arrival, …] of the calls, in minutes
                  after the trip's first departure
  "tt": trips     [service, route, trip_id, short name, headsign, pattern,
                   times, first departure (minutes from noon minus 12 hours)]
                  and, only where there are any, the positions nobody may
                  board at and alight at

Every trip of the feed is kept, replacement buses and trains without a
number too, as mavplusz.hu lists them. The reader is fallback_departure.py.
Standard library only: it runs in mav_index's own process and in the scripts.
"""
from __future__ import annotations

from collections import defaultdict
from datetime import date, timedelta
import re
from typing import Any

try:
    from . import gtfs_feed
except ImportError:  # as mav_index, which has put this folder on sys.path
    import gtfs_feed  # type: ignore[no-redef]

# A service's days run at most this long after its first one: a feed covers
# a year, a wrong date must not make a number of a million bits.
MAX_SERVICE_DAYS = 800
KEYS = ("ts", "tc", "tr", "tp", "tm", "tt")
_WEEK = ("monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday")
_TIME = re.compile(r"^(\d{1,3}):(\d{2})(?::\d{2})?$")
_COLOR = re.compile(r"^[0-9A-Fa-f]{6}$")


def minutes(value: str) -> int | None:
    match = _TIME.match(value or "")
    return int(match.group(1)) * 60 + int(match.group(2)) if match else None


def _day(value: str) -> date | None:
    try:
        return date(int(value[:4]), int(value[4:6]), int(value[6:8])) if len(value) == 8 else None
    except ValueError:
        return None


def _color(value: str) -> str:
    return value.upper() if _COLOR.match(value or "") else ""


class Collector:
    """The rows of a feed the timetable needs, handed over as they are read."""

    def __init__(self) -> None:
        self._routes: dict[str, list[Any]] = {}
        # route_id -> the train number in a train route's name, for a trip
        # without one of its own (as mav_index reads it).
        self._numbers: dict[str, str] = {}
        self._trips: dict[str, tuple[str, str, str, str]] = {}
        self._stops: dict[str, str] = {}
        # trip_id -> (stop_sequence, stop_id, arrival, departure, flags)
        self._calls: dict[str, list[tuple[float, str, int, int, int]]] = defaultdict(list)
        self._days: dict[str, set[date]] = defaultdict(set)

    def route(self, row: dict[str, str]) -> None:
        kind = row.get("route_type") or ""
        kind = int(kind) if kind.isdecimal() and len(kind) <= 4 else None
        short, long_name = row.get("route_short_name") or "", row.get("route_long_name") or ""
        self._routes[row.get("route_id") or ""] = [
            short or long_name, kind, _color(row.get("route_color") or ""), _color(row.get("route_text_color") or ""),
        ]
        if kind == 2 or (kind is not None and 100 <= kind < 200):
            self._numbers[row.get("route_id") or ""] = (
                gtfs_feed.train_number(long_name) or gtfs_feed.train_number(short)
            )

    def trip(self, row: dict[str, str]) -> None:
        if row.get("trip_id"):
            self._trips[row["trip_id"]] = (
                row.get("route_id") or "",
                row.get("service_id") or "",
                row.get("trip_short_name") or "",
                row.get("trip_headsign") or "",
            )

    def stop(self, row: dict[str, str]) -> None:
        if row.get("stop_id"):
            self._stops[row["stop_id"]] = row.get("stop_name") or ""

    def call(self, row: dict[str, str]) -> None:
        """A stop_times.txt row; one without a time is no call to board at."""
        arr, dep = minutes(row.get("arrival_time") or ""), minutes(row.get("departure_time") or "")
        if arr is None and dep is None:
            return
        arr, dep = dep if arr is None else arr, arr if dep is None else dep
        calls = self._calls[row.get("trip_id") or ""]
        try:
            seq = float(row.get("stop_sequence") or "")
        except ValueError:
            # No usable sequence: file order, as mav_index has it.
            seq = calls[-1][0] + 1 if calls else 0.0
        flags = (row.get("pickup_type") == "1") + 2 * (row.get("drop_off_type") == "1")
        calls.append((seq, row.get("stop_id") or "", arr, dep, flags))

    def calendar(self, row: dict[str, str]) -> None:
        start, end = _day(row.get("start_date") or ""), _day(row.get("end_date") or "")
        if start is None or end is None:
            return
        week = [row.get(name) == "1" for name in _WEEK]
        days = self._days[row.get("service_id") or ""]
        for n in range(min((end - start).days, MAX_SERVICE_DAYS) + 1):
            day = start + timedelta(days=n)
            if week[day.weekday()]:
                days.add(day)

    def calendar_date(self, row: dict[str, str]) -> None:
        """After every calendar.txt row: the days added and removed."""
        day = _day(row.get("date") or "")
        if day is None:
            return
        days = self._days[row.get("service_id") or ""]
        if row.get("exception_type") == "1":
            days.add(day)
        elif row.get("exception_type") == "2":
            days.discard(day)

    def services(self) -> dict[str, list[Any] | None]:
        """Each service's days as a "tc" row; None for one that never runs."""
        return {sid: _service(days) for sid, days in self._days.items()}

    def tables(self) -> dict[str, list[Any]]:
        """The index's timetable lists, the same for the same feed."""
        out: dict[str, list[Any]] = {key: [] for key in KEYS}
        seen: dict[str, dict[Any, int]] = {key: {} for key in KEYS}

        def ref(key: str, value: list[Any]) -> int:
            at = seen[key].setdefault(tuple(value), len(out[key]))
            if at == len(out[key]):
                out[key].append(value)
            return at

        services = self.services()
        for tid in sorted(self._trips):
            route, sid, short, headsign = self._trips[tid]
            service = services.get(sid)
            calls = [c for c in sorted(self._calls.get(tid, ()), key=lambda c: c[0]) if c[1] in self._stops]
            if service is None or route not in self._routes or len(calls) < 2:
                continue
            start = calls[0][3]
            times = [t - start for call in calls for t in (call[2], call[3])]
            trip = [
                ref("tc", service),
                ref("tr", self._routes[route]),
                tid,
                short or self._numbers.get(route, ""),
                headsign,
                ref("tp", [ref("ts", [call[1], self._stops[call[1]]]) for call in calls]),
                ref("tm", times),
                start,
            ]
            closed = [[i for i, call in enumerate(calls) if call[4] & bit] for bit in (1, 2)]
            if any(closed):
                trip += closed
            out["tt"].append(trip)
        return out


def _service(days: set[date]) -> list[Any] | None:
    """A service's days as [first day, hex number]; None for one that never runs."""
    if not days:
        return None
    first = min(days)
    mask = 0
    for day in days:
        if (day - first).days <= MAX_SERVICE_DAYS:
            mask |= 1 << (day - first).days
    return [first.strftime("%Y%m%d"), f"{mask:x}"]


def service_days(service: Any) -> tuple[date, int] | None:
    """A "tc" row read back: the first day and the days' bits."""
    try:
        first = _day(str(service[0]))
        mask = int(str(service[1]), 16)
    except (IndexError, TypeError, ValueError):
        return None
    return (first, mask) if first is not None and mask > 0 else None


def runs(service: tuple[date, int] | None, day: date) -> bool:
    if service is None:
        return False
    n = (day - service[0]).days
    return n >= 0 and bool(service[1] >> n & 1)
