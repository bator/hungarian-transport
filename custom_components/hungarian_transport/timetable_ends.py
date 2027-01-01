"""Until which day the timetable in an index runs, for the notification.

A timetable ends on the last day with at least THIN of the trips of its
fullest day around today: a few trips that go on for longer are no
timetable. Its last day of service instead when that is at most TAIL_DAYS
later, or when nothing runs around today. The rule (and its numbers) is the
one of the Pages build, scripts/gtfs_compact.operator_ends, which needs the
whole index in memory; tests/test_timetable_ends.py compares the two.

The Volán and city indexes (tens of MB unpacked) are streamed: the stops and
the calendars come before the trips, of which only the calendar and the
first stop are read. BKK's and MÁV's (a few MB) are read whole.

Standard library only, in the executor.
"""
from __future__ import annotations

import gzip
import json
import re
import zlib
from collections import Counter
from collections.abc import Iterable
from dataclasses import dataclass, field
from datetime import date, timedelta
from pathlib import Path
from typing import Any

THIN = 0.25
PAST_DAYS = 28
NEAR_DAYS = 35
TAIL_DAYS = 2
# A timetable that still runs this many days after the first day looked at
# (today - PAST_DAYS) has no end worth telling. One whose last day is in the
# last EDGE_DAYS of them goes on: the days left are a weekend or holidays.
WITHIN_DAYS = 400
EDGE_DAYS = 14

CHUNK = 256 * 1024
TRIPS_KEY = b',"t":['
OPERATORS_KEY = b',"o":['
# A trip row: [calendar, "name", [first stop, ...], [times], ...].
TRIP_RE = re.compile(rb'\[(\d{1,9}),"(?:[^"\\]|\\.){0,400}",\[(\d{1,9})')
TRIP_OVERLAP = 1024
MAX_HEAD = 32 * 1024 * 1024
MAX_TAIL = 256 * 1024


@dataclass(frozen=True)
class Timetables:
    """An index's timetables by operator id ("" for an index of one): the
    last day of each that has one, and the city operators' names."""

    ends: dict[str, date] = field(default_factory=dict)
    names: dict[str, str] = field(default_factory=dict)


def read(path: Path, index: str, today: date) -> Timetables:
    """What the index file at path holds (index: "volan", "city", "mav" or
    "bkk"); empty when it does not read or has no timetable."""
    first = today - timedelta(days=PAST_DAYS)
    try:
        if index in ("volan", "city"):
            return _streamed(path, index == "city", first)
        data = json.loads(gzip.decompress(path.read_bytes()))
        if index == "mav":
            services, trips = data["tc"], Counter(row[0] for row in data["tt"])
        else:
            services, trips = data["c"], Counter()
            for row in data["t"]:
                trips[row[4]] += len(row[5])
        runs = [(_bit_days(services[sv], first), n) for sv, n in trips.items()]
    except (OSError, EOFError, zlib.error, ValueError, LookupError, TypeError, AttributeError, RecursionError):
        return Timetables()
    end = last_day(runs, first)
    return Timetables({"": end} if end else {})


def last_day(runs: Iterable[tuple[set[int], int]], first: date) -> date | None:
    """The day a timetable ends: runs are the days (offsets from first) of
    each of its services and the service's trips."""
    trips = [0] * WITHIN_DAYS
    for days, count in runs:
        for day in days:
            trips[day] += count
    last = max((n for n, count in enumerate(trips) if count), default=None)
    if last is None:
        return None
    most = max(trips[:PAST_DAYS + NEAR_DAYS + 1])
    if most:
        end = max(n for n, count in enumerate(trips) if count >= most * THIN)
        if last - end > TAIL_DAYS:
            last = end
    if last >= WITHIN_DAYS - EDGE_DAYS:
        return None
    return first + timedelta(days=last)


def _streamed(path: Path, city: bool, first: date) -> Timetables:
    unzip = zlib.decompressobj(16 + zlib.MAX_WBITS)
    head: bytearray | None = bytearray()
    buf = b""
    tail = b""
    trips: Counter[tuple[int, int]] = Counter()
    columns: dict[str, Any] = {}
    with path.open("rb") as fh:
        while chunk := fh.read(CHUNK):
            data = unzip.decompress(chunk)
            if head is not None:
                head += data
                at = head.find(TRIPS_KEY)
                if at < 0:
                    if len(head) > MAX_HEAD:
                        return Timetables()
                    continue
                columns = json.loads(bytes(head[:at]) + b"}")
                data, head = bytes(head[at:]), None
            tail = (tail + data)[-MAX_TAIL:]
            buf += data
            limit = len(buf) - TRIP_OVERLAP
            _count(buf, limit, trips)
            buf = buf[max(limit, 0):]
        if not unzip.eof or head is not None:
            return Timetables()
    _count(buf, len(buf), trips)

    at = tail.rfind(OPERATORS_KEY) if city else -1
    operators = json.JSONDecoder().raw_decode(tail[at + len(OPERATORS_KEY) - 1:].decode("utf-8", "ignore"))[0] \
        if at >= 0 else []
    if city and not operators:
        return Timetables()
    stops = columns["s"]
    runs: dict[str, list[tuple[set[int], int]]] = {}
    days: dict[int, set[int]] = {}
    for (service, stop), count in trips.items():
        operator = operators[stops[stop][3]][0] if city else ""
        if service not in days:
            days[service] = _service_days(columns, service, first)
        runs.setdefault(operator, []).append((days[service], count))
    ends = {operator: end for operator, of in runs.items() if (end := last_day(of, first)) is not None}
    return Timetables(ends, {str(row[0]): str(row[1]) for row in operators})


def _count(buf: bytes, limit: int, trips: Counter[tuple[int, int]]) -> None:
    for match in TRIP_RE.finditer(buf):
        if match.start() >= limit:
            break
        trips[int(match[1]), int(match[2])] += 1


def _service_days(columns: dict[str, Any], service: int, first: date) -> set[int]:
    """The days a service of the Volán or city index runs: its weekdays from
    a day to another ("c"), without the removed ("r") and with the added
    days ("a")."""
    def listed(key: str) -> set[int]:
        rows = columns.get(key) or []
        offsets = ((_date(day) - first).days for day in (rows[service] if service < len(rows) else None) or ())
        return {n for n in offsets if 0 <= n < WITHIN_DAYS}

    weekdays, start, end = columns["c"][service][:3]
    runs: set[int] = set()
    if "1" in weekdays:
        since, until = (_date(start) - first).days, (_date(end) - first).days
        runs = {n for n in range(max(0, since), min(WITHIN_DAYS, until + 1))
                if weekdays[(first.weekday() + n) % 7] == "1"}
    return (runs - listed("r")) | listed("a")


def _bit_days(service: list[Any], first: date) -> set[int]:
    """The days of a service of BKK's or MÁV's: its first day, and a hex
    number whose bit n is n days after it."""
    start, bits = (_date(service[0]) - first).days, int(service[1], 16)
    return {n for n in range(max(0, start), WITHIN_DAYS) if bits >> (n - start) & 1}


def _date(day: str) -> date:
    return date(int(day[:4]), int(day[4:6]), int(day[6:8]))
