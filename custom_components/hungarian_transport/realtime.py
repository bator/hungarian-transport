"""GTFS-Realtime delays and vehicle positions for the Volán, city and MÁV cards.

The cards' timetables (volan-index, city-index, the MÁV index) are static.
For the operators listed in realtime_feeds.json this module fetches their
public GTFS-Realtime feeds on demand, when a card calls the
`hungarian_transport.realtime` service, and answers with the delay at the
card's stops and the vehicle's position for the trips the card asks about.
Sources marked "mavplusz" ask MÁV's journey planner (mavplusz.py) first for
the trips a card names by trip_id, by route + start or by train number, and
read their feeds only as its backup.

Nothing is polled in the background: a feed is fetched only while a card
asks for it, at most once per its interval (60 s by default, the feeds' own
update cadence; see docs/realtime.md), and every card and browser shares the
one cached copy. The protobuf messages are read by the small decoder below:
Home Assistant does not ship the `protobuf` package (it is only a version
constraint in its package_constraints.txt), and the cards need a handful of
fields.
"""
from __future__ import annotations

import asyncio
from collections.abc import Callable, Collection, Coroutine, Iterable
import csv
from dataclasses import dataclass, field, replace
from datetime import datetime, timedelta
import io
import itertools
import json
import logging
from pathlib import Path
import re
import struct
import time
from typing import Any, NamedTuple
import zipfile
import zlib

import aiohttp

from . import gtfs_feed, mavplusz, upstream
from .cache import CallLater
from .responses import RT_NO_FEED, RT_UNAVAILABLE, error_answer

_LOGGER = logging.getLogger(__name__)

FEEDS_FILE = Path(__file__).parent / "realtime_feeds.json"
USER_AGENT = (
    "Hungarian-transport/1.0 (Home Assistant integration; realtime; "
    "+https://github.com/bator/hungarian-transport)"
)
# The feeds are regenerated about once a minute (vehicle positions every
# ~54 s, trip updates every ~60-70 s, measured 2026-11-02): asking more often
# only repeats the same bytes. Never below MIN_INTERVAL, whatever the table says.
DEFAULT_INTERVAL = 60
MIN_INTERVAL = 30
# A feed that failed is not asked again for this long.
FAIL_BACKOFF = 60
# A source's own Service Alerts feed (jbb's alerts.pb, Orosháza's
# service_alerts.pb): a disruption is announced for hours, not minutes, so
# every few minutes is enough, whatever the source's interval.
ALERTS_INTERVAL = 300
# How long an answer waits for an alerts feed being fetched: past it the
# answer goes without them (partial) and the fetch goes on for the next one.
ALERTS_WAIT = 3.0
# A decoded feed no card has asked for in this many of its intervals is
# dropped from memory (the Volán intercity one is tens of MB of objects);
# the next ask fetches it anew. Not the static feeds' train numbers (keep).
IDLE_INTERVALS = 5
# The MÁV and GYSEV static feeds (train numbers) change weekly. A refresh
# that fails keeps the copy from before: its trip ids stay valid for the
# whole timetable period, and they only name trips for the live feeds,
# which are never kept past a failure.
STATIC_INTERVAL = 12 * 3600
STATIC_FAIL_BACKOFF = 15 * 60
FETCH_TIMEOUT = aiohttp.ClientTimeout(total=20)
# Decompressed size caps: the Volán intercity trip updates are ~1.9 MB.
MAX_FEED_BYTES = 8 * 1024 * 1024
MAX_STATIC_BYTES = 30 * 1024 * 1024
MAX_STATIC_MEMBER = 40 * 1024 * 1024
MAX_ENTITIES = 30000
MAX_STOP_UPDATES = 400
# Stop updates in one feed: the Volán intercity feed has ~56,000. A few bytes
# each on the wire but an object each in memory, so a feed over this is
# refused rather than kept.
MAX_FEED_STOP_UPDATES = 200000
MAX_STRING = 256
# Service alerts: so many per feed, informed entities per alert, active
# periods per alert (one a night for over a year: an alert whose periods are
# cut is over once the kept ones are), alerts per trip in an answer, and
# characters of an alert's text (header, description).
MAX_ALERTS = 500
MAX_INFORMED = 200
MAX_ALERT_PERIODS = 400
MAX_TRIP_ALERTS = 4
MAX_ALERT_TEXT = 2000
# Upstream fetches (cache misses only) per second and the burst on top: every
# logged-in user can call the service, and a loop over feed ids must not
# turn into a stream of requests to a volunteer's server.
FETCH_RATE = 0.5
FETCH_BURST = 30
# The same for mavplusz.hu's planner, apart from the feeds' (a user calling
# the service with trips no card asks for must not use up the tokens every
# card's feed refresh needs, nor a loop over feed ids the planner's), and
# shared with the BKK boards' planner requests (mavplusz.PlannerLimiter,
# whose defaults these are): the server is one, so is its limit.
MAV_RATE = FETCH_RATE
MAV_BURST = FETCH_BURST
# Delays outside this range are a feed glitch (a vehicle logged on to the
# wrong trip), not a prediction worth showing.
MIN_DELAY = -20 * 60
MAX_DELAY = 6 * 3600
# A position older than this is not where the vehicle is; one stamped
# further ahead of now than MAX_POSITION_AHEAD (a clock off by more than a
# few minutes, or a hostile number) is no position at all: it would never
# grow old and always be the newest.
MAX_POSITION_AGE = 15 * 60
MAX_POSITION_AHEAD = 5 * 60
# A predicted time (an epoch) further from now than this either way is no
# prediction of a run on its way (a run is today's or last night's, its
# calls within two days of its service day), and a feed's timestamp further
# ahead no time it was made: neither is answered. It also keeps every
# number of the answer within 64 bits, which Home Assistant's JSON of the
# whole service response (orjson) fails on otherwise.
MAX_TIME_SKEW = 2 * 86400
# The latest epoch an alert's period is taken to name (2100-01-01): an end
# past it (2^64-1 for "until further notice") is an open one, a start past
# it stays there, a period that has not begun. Within 64 bits as above.
MAX_ALERT_EPOCH = 4102444800
# Two trips whose predictions at a card's stops are no further apart than
# this (seconds) are one train listed twice (_pick).
SAME_PREDICTION = 30
# A feed whose header is older than this is a stalled publisher still
# serving its last file, not live data.
MAX_FEED_AGE = 15 * 60
# Service request limits.
MAX_TRIPS = 40
MAX_STOPS = 120
# A card's planner round (the route list and the trips, one request at a
# time for every card): at most one request's timeout, waiting included.
PLANNER_TIMEOUT = FETCH_TIMEOUT.total
# A planner request is begun only with at least this share of the round
# left: one begun late (the round spent waiting for other cards' requests)
# would be cut before a healthy planner answers, and a cut request backs
# off as an outage. Cut after this long, it did hang.
PLANNER_MIN_SHARE = 0.5
# The vehicle request of a round (_mav_vehicles, after its trip request):
# at most this long, and only with at least VEHICLE_MIN_TIMEOUT of the
# round left after VEHICLE_MARGIN, so it never runs into the round's
# deadline, which would lose the delays already answered. After a failure
# no vehicle request for VEHICLE_FAIL_BACKOFF (not after one cut short by
# the round's deadline running out of time); the delays go on.
VEHICLE_TIMEOUT = 5.0
VEHICLE_MIN_TIMEOUT = 1.0
VEHICLE_MARGIN = 1.0
VEHICLE_FAIL_BACKOFF = 180
# The OutageLog key of mavplusz.hu (feed URLs are the others), and the one
# of its route lists alone (a run of route list requests failing, the trip
# requests answered: _mav_route_failed).
MAVPLUSZ_OUTAGE = "mavplusz"
MAVPLUSZ_ROUTE_OUTAGE = "mavplusz route lists"
# The key _query_mavplusz gives a route_name request the planner trips its
# route + start resolved to, for _find_trip (never a service field).
RESOLVED = "_resolved"
# The route ids the planner gave (_query_mavplusz) for a route_name request's
# short name, or for the trip a request names by trip_id: its alerts about the
# route are about these.
ROUTES = "_routes"
# And a train request's with a sched: the runs, (trip id without the prefix,
# service date), the planner's times show to be another day's than the row's.
OTHER_RUNS = "_other_runs"
# And a train request's sched that only tells apart the runs the planner
# answered, and whose alerts are the row's (_split_sched).
ALERT_SCHED = "_alert_sched"
# Minutes after midnight up to which a train of today may be last night's run
# for its live data as well.
NIGHT_END_MIN = 6 * 60
# A route's trip list on mavplusz.hu (for route + start) is kept this long:
# it is the day's timetable, not live data.
ROUTE_INTERVAL = 3 * 3600
# One null of the planner's (a trip, a route or an agency it does not know) can
# be its own passing trouble: a graph being reloaded answers so for a while.
# The first is kept this long, one after another ROUTE_INTERVAL
# (mavplusz_board.UNKNOWN_TTL and UNKNOWN_REPEATS for the boards).
NULL_INTERVAL = 10 * 60
# Route lists kept at most (per route and date), as MAX_MAV_ANSWERS: a loop
# over made-up routes (each kept as None for up to ROUTE_INTERVAL) must not
# grow it. The OTP city feeds have a few hundred routes between them.
MAX_MAV_ROUTES = 2000
# Agency route lists kept at most (route_name feeds: one agency each).
MAX_MAV_AGENCIES = 100
# Trip id patterns whose route a source remembers (see _learn_routes).
MAX_ROUTE_KEYS = 20000
# Rows of a static feed's calendar.txt and calendar_dates.txt read for
# TrainMap.runs: MÁV's has 9,987 calendar_dates rows for 338 services
# (2026-11-18). A feed with more is matched without its calendar.
MAX_CALENDAR_ROWS = 100000
# Rows of a static feed's trips.txt read (MÁV's has 30,152, 2026-12-27): with
# gtfs_feed.MAX_COLUMNS, what a small zip unpacking to millions of rows costs.
MAX_TRIP_ROWS = 500000
# Rows of its stop_times.txt (MÁV's has 61,000).
MAX_STOP_TIMES_ROWS = 400000
# The planner's answer for a trip kept past its expiry, used only for a
# trip the request cap left out this time (_mavplusz): every card's trips
# get their turn, one poll in a few, and are answered from the planner in
# between, at most this many intervals old.
MAV_STALE_INTERVALS = 2
# Planner answers kept at most: the ones kept for hours (_mav_ttl) are
# trips a caller names, so a loop over made-up trip ids must not grow it.
# A board of 40 trains is about 80.
MAX_MAV_ANSWERS = 20000
# A planner request of several trips or routes that failed for a reason of
# its own (an answer over the cap, a GraphQL error without a path) holds
# none of them back: each is asked in a request of half as many keys at
# most from the next round on, for this long (_mav_request_failed), down
# to the one key that fails alone, which alone is held for FAIL_BACKOFF,
# twice as long every time it fails alone again up to this long, and stays
# alone for as long as it fails (PlannerKeys).
MAV_SPLIT_TTL = 15 * 60
# This many planner requests of a scope (trips, route lists) in a row
# failing each for a reason of its own, no answer of the scope read in
# between, for at least this many trips or routes between them, are no bad
# trip's: the planner refuses every request (a schema change it answers
# with a GraphQL error without a path, an HTTP 400 for every body), and
# asking in halves only doubled the requests. Backed off as an outage from
# then on, until an answer of the scope is read again (or a bug of the
# reading code met, which is the planner answering too), what the run split
# and held undone (PlannerKeys): the trips' run is the planner's outage
# (_mav_failed: every planner request, the BKK boards' too), the route
# lists' only theirs (_mav_route_failed: the route lists asked once a
# FAIL_BACKOFF, the trips as ever; it backed every trip request off for
# good, as each route list probe failed again before the round's trips).
# A bug of the reading code is never one of them (the planner answered).
# A run (and its outage) is forgotten MAV_SPLIT_TTL after its last failure:
# one of a scope nobody asks any more (the route + start cards closed)
# held the planner's "answers again" back for good.
MAV_FAILED_IN_A_ROW = 6

FEED_ID_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,63}$")
# OTP-exported city feeds (mvkzrt, VBUSZ, debrecen) carry the trip's start
# time in its id: 10842_1943_081900_AZN starts at 08:19.
_START_IN_TRIP_ID = re.compile(r"^[^_]+_[^_]+_(\d{2})(\d{2})(\d{2})(?:_|$)")
# The part before the start time is the trip's pattern (10842_1943): every
# trip of a pattern has the same route_id (VBUSZ, mvkzrt, debrecen checked
# 2026-11-09, no pattern on two routes).
_PATTERN_IN_TRIP_ID = re.compile(r"^([^_]+_[^_]+)_\d{6}(?:_|$)")
_DIGITS = re.compile(r"\d+")
_GTFS_TIME = re.compile(r"([0-9]{1,3}):([0-5][0-9]):([0-5][0-9])")
# What a stop id begins with, up to its number: SP of Veszprém's SP1826,
# nothing of Miskolc's 638590 (_calls_elsewhere).
_STOP_KIND = re.compile(r"\D*")

TaskFactory = Callable[[Coroutine[Any, Any, Any]], "asyncio.Future[Any]"]


class RtDecodeError(ValueError):
    """Not a GTFS-Realtime FeedMessage (truncated, or not protobuf at all)."""


# --------------------------------------------------------------------------
# Protobuf wire format: just enough of it for gtfs-realtime.proto.


def _varint(buf: bytes, pos: int) -> tuple[int, int]:
    result = 0
    shift = 0
    end = len(buf)
    while True:
        if pos >= end or shift > 63:
            raise RtDecodeError("truncated varint")
        byte = buf[pos]
        pos += 1
        result |= (byte & 0x7F) << shift
        if byte < 0x80:
            return result, pos
        shift += 7


def _fields(buf: bytes):
    """(field number, wire type, value) of one message: an int for a varint,
    the bytes of a length-delimited field or of a fixed32/fixed64."""
    pos = 0
    end = len(buf)
    while pos < end:
        key, pos = _varint(buf, pos)
        num, wire = key >> 3, key & 7
        if wire == 0:
            val, pos = _varint(buf, pos)
        elif wire == 2:
            size, pos = _varint(buf, pos)
            if pos + size > end:
                raise RtDecodeError("truncated field")
            val = buf[pos:pos + size]
            pos += size
        elif wire == 5:
            if pos + 4 > end:
                raise RtDecodeError("truncated fixed32")
            val = buf[pos:pos + 4]
            pos += 4
        elif wire == 1:
            if pos + 8 > end:
                raise RtDecodeError("truncated fixed64")
            val = buf[pos:pos + 8]
            pos += 8
        else:
            raise RtDecodeError(f"unsupported wire type {wire}")
        if num == 0:
            raise RtDecodeError("field number 0")
        yield num, wire, val


def _int64(value: int) -> int:
    """A varint read as int32/int64: negative numbers are ten-byte two's
    complement on the wire."""
    value &= (1 << 64) - 1
    return value - (1 << 64) if value >= 1 << 63 else value


def _text(value: Any) -> str:
    if not isinstance(value, bytes) or len(value) > MAX_STRING:
        return ""
    return value.decode("utf-8", "replace")


def _float(value: Any) -> float | None:
    if not isinstance(value, bytes) or len(value) != 4:
        return None
    out = struct.unpack("<f", value)[0]
    return out if out == out and abs(out) != float("inf") else None


@dataclass(slots=True)
class StopUpdate:
    """One StopTimeUpdate; a delay or time is None when the feed has none."""

    stop_id: str
    seq: int | None
    arr_delay: int | None
    arr_time: int | None
    dep_delay: int | None
    dep_time: int | None
    # 0 SCHEDULED, 1 SKIPPED, 2 NO_DATA.
    relationship: int = 0


@dataclass(slots=True)
class TripUpdate:
    trip_id: str
    start_date: str
    route_id: str
    # TripDescriptor.schedule_relationship: 3 = CANCELED.
    relationship: int
    delay: int | None
    stops: list[StopUpdate]
    # route_id is one _fill_routes remembered for its pattern, not its own.
    route_learned: bool = False


@dataclass(slots=True)
class Vehicle:
    trip_id: str
    start_date: str
    route_id: str
    lat: float
    lon: float
    bearing: float | None
    speed: float | None
    timestamp: int | None
    stop_id: str
    status: int | None


@dataclass(slots=True)
class Alert:
    """One GTFS-Realtime Alert: its texts by language ("" when the feed
    names none), its active periods, and what it informs about: one
    (trip_id, route_id, stop_id) per EntitySelector, "" for a field it
    leaves out. All of a selector's fields must match, any one selector
    will do."""

    alert_id: str
    header: dict[str, str]
    description: dict[str, str]
    url: str
    periods: list[tuple[int, int]]
    selectors: tuple[tuple[str, str, str], ...]

    def active(self, now: float) -> bool:
        if not self.periods:
            return True
        return any((not a or a <= now) and (not b or now <= b) for a, b in self.periods)

    def within(self, start: float, end: float) -> bool:
        """In force at some time of the run from start (its service day's
        midnight) up to end, past the next midnight for a night train. A
        period that starts at a later midnight is a whole day's notice
        ("A vonat nem közlekedik."): that day's run is meant."""
        return not self.periods or any(
            (not a or a <= start or (a < end and not _is_midnight(a))) and (not b or start <= b) for a, b in self.periods
        )

    def concerns(self, trip_id: str, route_id: str | Iterable[str], stops: Iterable[str]) -> bool:
        """route_id: the trip's route, or every id it may have (the card's
        own, the same without the feed's prefix)."""
        stops = [s for s in stops if s]
        routes = {route_id} if isinstance(route_id, str) else {str(r) for r in route_id}
        routes.discard("")
        for trip, route, stop in self.selectors:
            if trip and trip != trip_id:
                continue
            if route and route not in routes:
                continue
            if stop and not any(_stop_hit(stop, s) for s in stops):
                continue
            return True
        return False

    def as_json(self, now: float | None = None) -> dict[str, Any]:
        """start and end of the stretch in force at now (0 = open): the
        periods joined where they touch or overlap, a gap kept out."""
        start = end = 0
        if self.periods and now is not None:
            spans = sorted(((a or 0), (b or 0)) for a, b in self.periods)
            for a, b in spans:
                if (not a or a <= now) and (not b or now <= b):
                    start, end = a, b
                    break
            # Later periods that carry it on (0 = open end), in the order
            # they start.
            for a, b in spans:
                if end and a <= end and (not b or b > end):
                    end = b
        elif self.periods:
            start = 0 if any(not a for a, _b in self.periods) else min(a for a, _b in self.periods)
            end = 0 if any(not b for _a, b in self.periods) else max(b for _a, b in self.periods)
        return {
            "id": self.alert_id,
            "header": dict(self.header),
            "description": dict(self.description),
            "url": self.url,
            "start": start,
            "end": end,
            # About one trip alone (every selector names a trip: a train's
            # delay reason): the cards show it on its row, not above them.
            **({"trip": True} if self.selectors and all(sel[0] for sel in self.selectors) else {}),
        }


@dataclass(slots=True)
class Feed:
    timestamp: int | None = None
    trip_updates: dict[str, TripUpdate] = field(default_factory=dict)
    vehicles: dict[str, Vehicle] = field(default_factory=dict)
    # A trip id with runs on two service days (last night's run past
    # midnight beside today's): each run by (trip id, start_date) here too,
    # the first one seen also under the plain id.
    trip_days: dict[tuple[str, str], TripUpdate] = field(default_factory=dict)
    vehicle_days: dict[tuple[str, str], Vehicle] = field(default_factory=dict)
    # Service alerts (Alert entities), in feed order. Last: callers build a
    # Feed by position.
    alerts: list[Alert] = field(default_factory=list)

    def add_trip_update(self, tu: TripUpdate) -> None:
        _keep(self.trip_updates, self.trip_days, tu)

    def add_vehicle(self, v: Vehicle) -> None:
        _keep(self.vehicles, self.vehicle_days, v)

    def trip_update(self, trip_id: str, date: str = "") -> TripUpdate | None:
        """The trip's update; with a date, only that day's run (or one that
        names no day)."""
        return _run(self.trip_updates, self.trip_days, trip_id, date)

    def vehicle(self, trip_id: str, date: str = "") -> Vehicle | None:
        return _run(self.vehicles, self.vehicle_days, trip_id, date)


def _run(plain: dict[str, Any], days: dict[tuple[str, str], Any], trip_id: str, date: str) -> Any:
    """The run of trip_id on date. The days are only filled for an id with
    two runs in this feed, so the plain entry can be another day's run while
    the other feed holds this day's: today's trip update beside last night's
    vehicle is not one trip."""
    if not date:
        return plain.get(trip_id)
    item = days.get((trip_id, date)) if days else None
    if item is None:
        item = plain.get(trip_id)
    return item if item is None or not item.start_date or item.start_date == date else None


def _keep(plain: dict[str, Any], days: dict[tuple[str, str], Any], item: TripUpdate | Vehicle) -> None:
    tid = item.trip_id
    have = plain.get(tid)
    if have is None:
        plain[tid] = item
    elif have.start_date == item.start_date:
        # The same run again: the later one, as before.
        plain[tid] = item
        if (tid, item.start_date) in days:
            days[tid, item.start_date] = item
    else:
        days.setdefault((tid, have.start_date), have)
        days[tid, item.start_date] = item


def _strip(value: str, prefix: str) -> str:
    return value[len(prefix):] if prefix and value.startswith(prefix) else value


def _trip_descriptor(buf: bytes, prefix: str) -> dict[str, Any]:
    out: dict[str, Any] = {"trip_id": "", "start_date": "", "route_id": "", "rel": 0}
    for num, wire, val in _fields(buf):
        if num == 1 and wire == 2:
            out["trip_id"] = _strip(_text(val), prefix)
        elif num == 3 and wire == 2:
            out["start_date"] = _text(val)
        elif num == 4 and wire == 0:
            out["rel"] = val
        elif num == 5 and wire == 2:
            out["route_id"] = _strip(_text(val), prefix)
    return out


def _stop_time_event(buf: bytes) -> tuple[int | None, int | None]:
    delay = when = None
    for num, wire, val in _fields(buf):
        if num == 1 and wire == 0:
            delay = _int64(val)
        elif num == 2 and wire == 0:
            when = _int64(val)
    return delay, when


def _stop_time_update(buf: bytes, prefix: str) -> StopUpdate:
    seq = None
    stop_id = ""
    arr = dep = (None, None)
    rel = 0
    for num, wire, val in _fields(buf):
        if num == 1 and wire == 0:
            seq = val
        elif num == 2 and wire == 2:
            arr = _stop_time_event(val)
        elif num == 3 and wire == 2:
            dep = _stop_time_event(val)
        elif num == 4 and wire == 2:
            stop_id = _strip(_text(val), prefix)
        elif num == 5 and wire == 0:
            rel = val
    return StopUpdate(stop_id, seq, arr[0], arr[1], dep[0], dep[1], rel)


def _trip_update(buf: bytes, prefix: str) -> TripUpdate | None:
    desc: dict[str, Any] | None = None
    stops: list[StopUpdate] = []
    delay = None
    for num, wire, val in _fields(buf):
        if num == 1 and wire == 2:
            desc = _trip_descriptor(val, prefix)
        elif num == 2 and wire == 2:
            if len(stops) < MAX_STOP_UPDATES:
                stops.append(_stop_time_update(val, prefix))
        elif num == 5 and wire == 0:
            delay = _int64(val)
    if not desc or not desc["trip_id"]:
        return None
    return TripUpdate(
        desc["trip_id"], desc["start_date"], desc["route_id"], desc["rel"], delay, stops
    )


def _vehicle_position(buf: bytes, prefix: str) -> Vehicle | None:
    desc: dict[str, Any] | None = None
    lat = lon = bearing = speed = None
    ts = status = None
    stop_id = ""
    for num, wire, val in _fields(buf):
        if num == 1 and wire == 2:
            desc = _trip_descriptor(val, prefix)
        elif num == 2 and wire == 2:
            for pnum, pwire, pval in _fields(val):
                if pwire != 5:
                    continue
                if pnum == 1:
                    lat = _float(pval)
                elif pnum == 2:
                    lon = _float(pval)
                elif pnum == 3:
                    bearing = _float(pval)
                elif pnum == 5:
                    speed = _float(pval)
        elif num == 4 and wire == 0:
            # INCOMING_AT, STOPPED_AT, IN_TRANSIT_TO; any other number (a
            # varint can be past 64 bits) says nothing.
            status = val if val in (0, 1, 2) else None
        elif num == 5 and wire == 0:
            ts = val
        elif num == 7 and wire == 2:
            stop_id = _strip(_text(val), prefix)
    if not desc or not desc["trip_id"] or lat is None or lon is None:
        return None
    if not (-90.0 <= lat <= 90.0 and -180.0 <= lon <= 180.0) or (lat == 0.0 and lon == 0.0):
        return None
    return Vehicle(
        desc["trip_id"], desc["start_date"], desc["route_id"], lat, lon, bearing, speed, ts, stop_id, status
    )


def _translated(buf: bytes) -> dict[str, str]:
    """A TranslatedString: text by language (two letters, "" for none)."""
    out: dict[str, str] = {}
    for num, wire, val in _fields(buf):
        if num != 1 or wire != 2:
            continue
        text = lang = ""
        for tnum, twire, tval in _fields(val):
            if twire != 2 or not isinstance(tval, bytes):
                continue
            if tnum == 1 and len(tval) <= MAX_ALERT_TEXT * 4:
                text = " ".join(tval.decode("utf-8", "replace").split())[:MAX_ALERT_TEXT]
            elif tnum == 2:
                lang = _text(tval).strip().lower()[:2]
        if text and lang not in out:
            out[lang] = text
    return out


def _alert(buf: bytes, alert_id: str, prefix: str, agency: str = "") -> Alert | None:
    """agency: the one whose alerts about it as a whole are about every trip
    of the feed (Source.alert_agency); any other's are left out."""
    periods: list[tuple[int, int]] = []
    selectors: dict[tuple[str, str, str], None] = {}
    header: dict[str, str] = {}
    description: dict[str, str] = {}
    url = ""
    informed = 0
    for num, wire, val in _fields(buf):
        if num == 1 and wire == 2:
            start = end = 0
            for pnum, pwire, pval in _fields(val):
                if pnum == 1 and pwire == 0:
                    start = min(pval, MAX_ALERT_EPOCH)
                elif pnum == 2 and pwire == 0:
                    end = pval if pval <= MAX_ALERT_EPOCH else 0
            if len(periods) < MAX_ALERT_PERIODS:
                periods.append((start, end))
        elif num == 5 and wire == 2:
            informed += 1
            if informed > MAX_INFORMED:
                continue
            trip = route = stop = whole = ""
            kind = False
            for enum, ewire, eval_ in _fields(val):
                if enum == 1 and ewire == 2:
                    whole = _strip(_text(eval_), prefix)
                elif enum == 3 and ewire == 0:
                    kind = True
                elif enum == 2 and ewire == 2:
                    route = _strip(_text(eval_), prefix)
                elif enum == 4 and ewire == 2:
                    desc = _trip_descriptor(eval_, prefix)
                    trip = desc["trip_id"]
                    route = route or desc["route_id"]
                elif enum == 5 and ewire == 2:
                    stop = _strip(_text(eval_), prefix)
            # One naming only an agency or a route type: no card asks, but
            # for a one-agency feed's own agency (("", "", "") is any trip).
            if trip or route or stop or (agency and whole == agency and not kind):
                selectors[(trip, route, stop)] = None
        elif num == 8 and wire == 2:
            link = next(iter(_translated(val).values()), "")
            url = link if link.startswith("https://") else ""
        elif num == 10 and wire == 2:
            header = _translated(val)
        elif num == 11 and wire == 2:
            description = _translated(val)
    # One about nothing a card asks for (an agency or a route type only)
    # or without a word to show is left out.
    if not (header or description) or not selectors:
        return None
    return Alert(alert_id, header, description, url, periods, tuple(selectors))


def trip_alerts(
    loaded, trip_id: str | Iterable[str], route_id: str | Iterable[str], stops: Iterable[str], now: float,
    day: tuple[float, float] | None = None,
) -> list[dict[str, Any]]:
    """The alerts in force of the loaded feeds about this trip (any of
    its ids), its route (any of its ids) or the card's stops, as the
    realtime service answers them. day: the start of the run's service
    day and the end of the run, between which an alert naming the trip must
    be in force too (Alert.within)."""
    out: list[dict[str, Any]] = []
    seen: set[str] = set()
    route_id = route_id if isinstance(route_id, str) else tuple(dict.fromkeys(route_id))
    stops = [str(s) for s in stops or () if s]
    tids = [trip_id] if isinstance(trip_id, str) else list(dict.fromkeys(trip_id)) or [""]
    for entry in loaded:
        for feed in entry[1:3]:
            for alert in getattr(feed, "alerts", None) or ():
                if not isinstance(alert, Alert):
                    continue
                key = alert.alert_id or repr(sorted(alert.header.items()))
                if key in seen or not alert.active(now):
                    continue
                named = tids if day is None or alert.within(*day) else [""]
                if not any(alert.concerns(tid, route_id, stops) for tid in named):
                    continue
                seen.add(key)
                out.append(alert.as_json(now))
                if len(out) >= MAX_TRIP_ALERTS:
                    return out
    return out


def decode_feed(data: bytes, prefix: str = "", agency: str = "") -> Feed:
    """A FeedMessage's trip updates and vehicle positions, keyed by
    trip id with the feed's own prefix (hkir:, 1:) taken off. agency: as
    _alert's. Raises RtDecodeError on anything that is not a well-formed
    message."""
    if not isinstance(data, (bytes, bytearray)):
        raise RtDecodeError("not bytes")
    feed = Feed()
    count = 0
    stop_updates = 0
    has_header = False
    for num, wire, val in _fields(bytes(data)):
        if num == 1 and wire == 2:
            has_header = True
            for hnum, hwire, hval in _fields(val):
                if hnum == 3 and hwire == 0:
                    feed.timestamp = hval
        elif num == 2 and wire == 2:
            count += 1
            if count > MAX_ENTITIES:
                break
            deleted = False
            entity_id = ""
            for enum, ewire, eval_ in _fields(val):
                if enum == 1 and ewire == 2:
                    entity_id = _text(eval_)
                elif enum == 2 and ewire == 0:
                    deleted = bool(eval_)
                elif deleted:
                    continue
                elif enum == 3 and ewire == 2:
                    tu = _trip_update(eval_, prefix)
                    if tu is not None:
                        stop_updates += len(tu.stops)
                        if stop_updates > MAX_FEED_STOP_UPDATES:
                            raise RtDecodeError(f"over {MAX_FEED_STOP_UPDATES} stop updates")
                        feed.add_trip_update(tu)
                elif enum == 4 and ewire == 2:
                    vp = _vehicle_position(eval_, prefix)
                    if vp is not None:
                        feed.add_vehicle(vp)
                elif enum == 5 and ewire == 2 and len(feed.alerts) < MAX_ALERTS:
                    alert = _alert(eval_, entity_id, prefix, agency)
                    if alert is not None:
                        feed.alerts.append(alert)
    if not has_header:
        raise RtDecodeError("no FeedHeader")
    return feed


class TrainMap(dict):
    """Train number -> trip ids (prefix taken off), the days each of those
    trips runs on by the static feed's calendar (runs), and its hours
    (times). A dict, so the matching reads it as a plain map."""

    def __init__(self) -> None:
        super().__init__()
        # Trip id -> its service_id; per service_id its calendar.txt rows
        # (weekday bits, Monday the lowest; first and last day) and its
        # calendar_dates.txt days added and removed, YYYYMMDD as ints.
        self.service: dict[str, str] = {}
        self.weekly: dict[str, list[tuple[int, int, int]]] = {}
        self.added: dict[str, set[int]] = {}
        self.removed: dict[str, set[int]] = {}
        # False: no calendar read (none in the zip, or over the caps).
        self.calendar = False
        # The first and the last day any row of the calendar names (every
        # service's): a date outside is one it says nothing of.
        self.first: int | None = None
        self.last: int | None = None
        # Trip id -> its first and last call, seconds from noon less 12
        # hours of its service day (GTFS time, over 86400 past midnight).
        self.times: dict[str, tuple[int, int]] = {}

    def runs(self, trip_id: str, date: str) -> bool | None:
        """Whether the trip runs on date (YYYYMMDD) by the calendar; None
        when that is not known (no calendar, a trip it lacks, a date outside
        the calendar's first..last day: a copy kept from an older download
        knows nothing of today)."""
        svc = self.service.get(trip_id)
        if not self.calendar or svc is None or not (len(date) == 8 and date.isdigit()):
            return None
        day = int(date)
        if self.first is None or self.last is None or not self.first <= day <= self.last:
            return None
        if day in self.removed.get(svc, ()):
            return False
        if day in self.added.get(svc, ()):
            return True
        try:
            weekday = datetime.strptime(date, "%Y%m%d").weekday()
        except ValueError:
            return None
        return any(first <= day <= last and bits >> weekday & 1 for bits, first, last in self.weekly.get(svc, ()))


_WEEKDAYS = ("monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday")


def _day(value: str) -> int | None:
    return int(value) if len(value) == 8 and value.isdigit() else None


def _read_calendar(zf: zipfile.ZipFile, trains: TrainMap) -> None:
    """calendar.txt and calendar_dates.txt into trains, for the services its
    trips have. Neither in the zip, one over MAX_STATIC_MEMBER or the two
    over MAX_CALENDAR_ROWS: no calendar (runs is None), the trains are then
    asked for every trip of their number as before."""
    wanted = set(trains.service.values())
    members = []
    for name in ("calendar.txt", "calendar_dates.txt"):
        try:
            real = gtfs_feed.member(zf, name)
        except FileNotFoundError:
            continue
        if zf.getinfo(real).file_size > MAX_STATIC_MEMBER:
            return
        members.append((name, real))
    if not members:
        return
    rows = 0
    weekly: dict[str, list[tuple[int, int, int]]] = {}
    added: dict[str, set[int]] = {}
    removed: dict[str, set[int]] = {}
    days: list[int] = []
    for name, real in members:
        for row in gtfs_feed.csv_rows(zf, real):
            rows += 1
            if rows > MAX_CALENDAR_ROWS:
                return
            svc = row.get("service_id") or ""
            if name == "calendar.txt":
                first, last = _day(row.get("start_date") or ""), _day(row.get("end_date") or "")
                if first is None or last is None:
                    continue
                days += (first, last)
                if svc not in wanted:
                    continue
                bits = sum(1 << i for i, wd in enumerate(_WEEKDAYS) if row.get(wd) == "1")
                weekly.setdefault(svc, []).append((bits, first, last))
            else:
                day = _day(row.get("date") or "")
                kind = row.get("exception_type")
                if day is None or kind not in ("1", "2"):
                    continue
                days.append(day)
                if svc in wanted:
                    (added if kind == "1" else removed).setdefault(svc, set()).add(day)
    trains.weekly, trains.added, trains.removed = weekly, added, removed
    trains.first, trains.last = (min(days), max(days)) if days else (None, None)
    trains.calendar = True


def _gtfs_seconds(value: str) -> int | None:
    """H:MM:SS (the hours may be 24 or more) in seconds, None for anything
    else: an hour of hundreds of digits is no time to calculate with."""
    match = _GTFS_TIME.fullmatch(value)
    if match is None:
        return None
    hours, minutes, seconds = map(int, match.groups())
    return hours * 3600 + minutes * 60 + seconds


def _read_times(zf: zipfile.ZipFile, trains: TrainMap, prefix: str) -> None:
    """The first and last call of the trains' trips from stop_times.txt
    (its rows in any order). None in the zip, over MAX_STATIC_MEMBER or
    over MAX_STOP_TIMES_ROWS: no times."""
    try:
        real = gtfs_feed.member(zf, "stop_times.txt")
    except FileNotFoundError:
        return
    too_big = "The static GTFS's stop_times.txt is over %s %s: alerts can't tell last night's train from tonight's by it"
    if zf.getinfo(real).file_size > MAX_STATIC_MEMBER:
        _LOGGER.warning(too_big, MAX_STATIC_MEMBER, "bytes")
        return
    wanted = {tid for tids in trains.values() for tid in tids}
    times: dict[str, tuple[int, int]] = {}
    for n, row in enumerate(gtfs_feed.csv_rows(zf, real)):
        if n >= MAX_STOP_TIMES_ROWS:
            _LOGGER.warning(too_big, MAX_STOP_TIMES_ROWS, "rows")
            return
        trip_id = _strip(row.get("trip_id") or "", prefix)
        if trip_id not in wanted:
            continue
        arr = _gtfs_seconds(row.get("arrival_time") or "")
        dep = _gtfs_seconds(row.get("departure_time") or "")
        for t in (arr, dep):
            if t is not None:
                first, last = times.get(trip_id, (t, t))
                times[trip_id] = (min(first, t), max(last, t))
    trains.times = times


def train_numbers_from_static(data: bytes, prefix: str = "") -> TrainMap:
    """Train number -> trip ids (prefix taken off) from a GTFS zip's
    trips.txt trip_short_name (SZ 4510, InterCity 181), read as every
    builder reads a feed (gtfs_feed), with the days they run on
    (TrainMap.runs) and their hours (TrainMap.times). A zip without trips.txt
    raises FileNotFoundError, one of over MAX_TRIP_ROWS or
    gtfs_feed.MAX_COLUMNS ValueError."""
    out = TrainMap()
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as zf:
            real = gtfs_feed.member(zf, "trips.txt")
            if zf.getinfo(real).file_size > MAX_STATIC_MEMBER:
                raise ValueError("trips.txt too large")
            for rows, row in enumerate(gtfs_feed.csv_rows(zf, real), 1):
                if rows > MAX_TRIP_ROWS:
                    raise ValueError(f"trips.txt has over {MAX_TRIP_ROWS} rows")
                trip_id = _strip(row.get("trip_id") or "", prefix)
                found = _DIGITS.findall(row.get("trip_short_name") or "")
                if not trip_id or not found:
                    continue
                number = found[-1].lstrip("0") or found[-1]
                out.setdefault(number, []).append(trip_id)
                if row.get("service_id"):
                    out.service[trip_id] = row["service_id"]
            _read_calendar(zf, out)
            _read_times(zf, out, prefix)
    # A member that is corrupt, encrypted or packed with a method zipfile
    # lacks, or a CSV line it can't read: an outage like a bad download.
    except (zlib.error, EOFError, RuntimeError, NotImplementedError, csv.Error) as err:
        raise ValueError(f"unreadable static GTFS: {err or type(err).__name__}") from err
    return out


# --------------------------------------------------------------------------
# The feed table.


@dataclass(frozen=True, slots=True)
class Source:
    trip_updates: str
    vehicle_positions: str
    prefix: str
    static: str
    # Ask mavplusz.hu first for the trips a card names by trip_id, route +
    # start or train number, these feeds only when it fails (mavplusz.py,
    # docs/realtime.md).
    mavplusz: bool = False
    # The planner's agencies whose routes a route_name request's route is
    # looked up among by its short name (hkir:hkir_V, the intercity
    # coaches; hkir:hkir_V-25584, Győr's town network).
    agencies: tuple[str, ...] = ()
    # The source's Service Alerts feed, apart from its trip updates and
    # positions (jbb serves alerts.pb beside them): read even when the
    # planner answers the trips, its alerts added to the source's.
    alerts: str = ""
    # That feed is written only when an alert changes, not every minute
    # (Mór's: days apart), so its header's age is no sign of an outage; its
    # alerts end by their own periods.
    alerts_on_change: bool = False
    # The agency whose alerts naming it alone are about every trip of the
    # source (Mór's "mhj", its feed's only one). Elsewhere such an alert is
    # left out: a feed of several networks would show it on all of them.
    alert_agency: str = ""


@dataclass(frozen=True, slots=True)
class FeedConfig:
    feed_id: str
    sources: tuple[Source, ...]
    match: frozenset[str]
    interval: int
    trip_updates_interval: int


def _https(url: Any) -> str:
    text = str(url or "")
    return text if text.startswith("https://") else ""


def parse_feed_table(doc: dict[str, Any]) -> dict[str, FeedConfig]:
    """realtime_feeds.json as FeedConfigs; aliases point at another id.
    Malformed entries are skipped (and logged), not fatal."""
    out: dict[str, FeedConfig] = {}
    for feed_id, raw in (doc.get("feeds") or {}).items():
        try:
            if not FEED_ID_RE.match(feed_id):
                raise ValueError("bad id")
            sources = []
            for src in raw.get("sources") or []:
                tu, vp = _https(src.get("trip_updates")), _https(src.get("vehicle_positions"))
                al = _https(src.get("alerts"))
                # Alerts alone will do: Mór publishes nothing else live.
                if not tu and not vp and not al:
                    raise ValueError("source without https URLs")
                sources.append(
                    Source(
                        tu,
                        vp,
                        str(src.get("prefix") or ""),
                        _https(src.get("static")),
                        src.get("mavplusz") is True,
                        tuple(
                            dict.fromkeys(
                                str(a) for a in src.get("agencies") or () if isinstance(a, str) and a.strip()
                            )
                        ),
                        al,
                        src.get("alerts_on_change") is True,
                        str(src.get("alert_agency") or ""),
                    )
                )
            match = frozenset(str(m) for m in raw.get("match") or ()) & {"trip", "route_start", "route_name", "train"}
            if not sources or not match:
                raise ValueError("no sources or match")
            interval = max(MIN_INTERVAL, int(raw.get("interval") or DEFAULT_INTERVAL))
            tu_interval = max(interval, int(raw.get("trip_updates_interval") or interval))
            out[feed_id] = FeedConfig(feed_id, tuple(sources), match, interval, tu_interval)
        except (AttributeError, TypeError, ValueError) as err:
            _LOGGER.warning("Skipping realtime feed %r in %s: %s", feed_id, FEEDS_FILE.name, err)
    for alias, target in (doc.get("aliases") or {}).items():
        if FEED_ID_RE.match(str(alias)) and target in out and alias not in out:
            out[alias] = out[target]
    return out


def _planner_answered(err: BaseException) -> bool:
    """Whether a planner request's own failure is an answer the planner
    gave, too large for the cap (mavplusz.TooLarge) or not decoded in time
    (mavplusz.DecodeTimeout): as a bug of the reading code, no part of a
    run of failures taken for an outage and the end of one (PlannerKeys,
    counts=False), its keys split in halves as ever. Counted, a probe
    after the planner was back whose trips' answer together was over the
    cap asked as many again every FAIL_BACKOFF, the outage standing for
    good. (Not a module constant: mavplusz imports this module first.)"""
    return isinstance(err, (mavplusz.TooLarge, mavplusz.DecodeTimeout))


def load_feed_table(path: Path = FEEDS_FILE) -> dict[str, FeedConfig]:
    with path.open(encoding="utf-8") as fh:
        return parse_feed_table(json.load(fh))


# --------------------------------------------------------------------------
# Fetching and caching.


class RealtimeRateLimited(Exception):
    """Over FETCH_RATE: the feed was not asked for."""


@dataclass(slots=True)
class _Entry:
    at: float = -1e18
    ok: bool = False
    data: Any = None
    etag: str = ""
    last_modified: str = ""
    # When a card last asked for it, its interval and keep (_drop_idle).
    asked: float = -1e18
    interval: float = 0.0
    keep: bool = False


class _MavAnswer(NamedTuple):
    """The planner's answer for one (trip, date) in RealtimeHub._mav_cache:
    monotonic expiry, until when it is kept for a trip the request cap left
    out (_mavplusz), when it was asked (monotonic), the wall time of the
    request, and the trip's result (None: one the planner does not know)."""

    expiry: float
    keep: float
    asked: float
    at: float
    result: mavplusz.TripResult | None


PlannerKey = tuple[str, str, str]


@dataclass
class _FailedRun:
    """One scope's run of requests failing each for a reason of its own,
    none answered in between (PlannerKeys): how many, what the tables held
    for each key of it before the run wrote over it (held, split, tried;
    None for nothing), whether it was taken for an outage (storm), and
    until when it is kept."""

    in_a_row: int = 0
    saved: dict[PlannerKey, tuple[Any, Any, Any]] = field(default_factory=dict)
    storm: bool = False
    # Monotonic: MAV_SPLIT_TTL after its last failure counted, gone then.
    until: float = 0.0


class PlannerKeys:
    """What the hub keeps of the planner requests that failed for a reason
    of their own (RealtimeHub._mav_request_failed), per key ("trip" |
    "route", planner id, date). Each entry has its own expiry, read as gone
    once past it (an expired one ordered the keys for good, since only a
    failure purged them) and purged on every write, at most `max_keys` of
    each kind, the oldest dropped first:

    - held (is_held): a key that failed alone, or that an error named, is
      not asked for FAIL_BACKOFF (hold), and a key failing alone again
      after its hold for twice as long, up to MAV_SPLIT_TTL (it was asked
      alone every FAIL_BACKOFF for as long as it failed, a request a minute
      for nothing); an answer for it starts it again at FAIL_BACKOFF, and
      so does its not failing for MAV_SPLIT_TTL after its hold;
    - split (cap): the keys of a request that failed are asked in requests
      of half as many keys at most for MAV_SPLIT_TTL, renewed by each
      failure, the one key that fails alone too (in a request of its own
      from then on: once its cap ran out it went back into a request of
      MAX_TRIPS_PER_REQUEST, which failed and began the halving again every
      MAV_SPLIT_TTL, the others' answers missing for rounds of it);
      not ended by an answer, as the keys too large for one answer
      together (TooLarge) would be again;
    - tried (last_tried): when a request last had no answer for a key, for
      MAV_SPLIT_TTL: such a key goes after the ones never asked, so the one
      that fails alone never takes every round from the others;
    - the requests failing in a row per scope (the kind of their keys: the
      route lists answering never hid that every trip request failed),
      until one of the scope is answered (answered), or MAV_SPLIT_TTL
      after the last of them (a scope nobody asks any more): failing()
      once MAV_FAILED_IN_A_ROW of them did, for that many keys at least.
      That is the planner refusing every request, not a bad key: what the
      run split and held is undone then (its probes went on in halves down
      to one key each, every key at a cap of one for MAV_SPLIT_TTL after
      the planner was back, a key a round answered), and a failure while
      it lasts is only counted, its probes asking as many keys as ever. A
      failure counts=False (a bug of the reading code: the planner
      answered) ends its scope's run, an outage too, as an answer does,
      and splits and holds as ever: while it left the outage standing, the
      full request of a probe met the same bug every round, nothing split
      or held, no key of it answered for good.

    A run's saved keys are bounded: it adds keys only while not failing(),
    so at most MAV_FAILED_IN_A_ROW requests' worth of them."""

    def __init__(self, monotonic: upstream.Monotonic, max_keys: int = MAX_MAV_ANSWERS) -> None:
        self._monotonic = monotonic
        self._max = max_keys
        # Key -> (monotonic expiry, a value). held: (until, its hold in
        # seconds), kept MAV_SPLIT_TTL past until for the next one to
        # double; split: the cap; tried: the time.
        self.held: dict[PlannerKey, tuple[float, tuple[float, float]]] = {}
        self.split: dict[PlannerKey, tuple[float, int]] = {}
        self.tried: dict[PlannerKey, tuple[float, float]] = {}
        self._runs: dict[str, _FailedRun] = {}

    def _get(self, table: dict[PlannerKey, Any], key: PlannerKey) -> Any:
        hit = table.get(key)
        if hit is not None and hit[0] <= self._monotonic():
            del table[key]
            return None
        return hit

    def _trim(self, table: dict[PlannerKey, Any]) -> None:
        while len(table) > self._max:
            del table[next(iter(table))]

    def _put(self, table: dict[PlannerKey, Any], items: Iterable[tuple[PlannerKey, tuple[float, Any]]]) -> None:
        now = self._monotonic()
        for k in [k for k, (until, _v) in table.items() if until <= now]:
            del table[k]
        for k, value in items:
            # To the end: the oldest go first.
            table.pop(k, None)
            table[k] = value
        self._trim(table)

    def is_held(self, key: PlannerKey) -> bool:
        hit = self._get(self.held, key)
        return hit is not None and hit[1][0] > self._monotonic()

    def cap(self, keys: Iterable[PlannerKey]) -> int:
        """The most keys a request with all of keys may have."""
        cap = mavplusz.MAX_TRIPS_PER_REQUEST
        for k in keys:
            hit = self._get(self.split, k)
            if hit is not None:
                cap = min(cap, hit[1])
        return cap

    def last_tried(self, key: PlannerKey) -> float:
        """When a request last had no answer for key; -1e18 for never (or
        MAV_SPLIT_TTL ago)."""
        hit = self._get(self.tried, key)
        return -1e18 if hit is None else hit[1]

    def hold(self, keys: Collection[PlannerKey]) -> None:
        """keys are not asked for FAIL_BACKOFF, or twice their last hold
        (up to MAV_SPLIT_TTL) while it is remembered, and had no answer now."""
        now = self._monotonic()
        items = []
        for k in keys:
            last = self._get(self.held, k)
            secs = min(last[1][1] * 2, MAV_SPLIT_TTL) if last is not None else FAIL_BACKOFF
            items.append((k, (now + secs + MAV_SPLIT_TTL, (now + secs, secs))))
        self._put(self.held, items)
        self._put(self.tried, ((k, (now + MAV_SPLIT_TTL, now)) for k in keys))

    def held_for(self, key: PlannerKey) -> float:
        """The seconds of key's hold (0 when it is not held)."""
        hit = self._get(self.held, key)
        return hit[1][1] if hit is not None and hit[1][0] > self._monotonic() else 0

    def _run(self, kind: str) -> _FailedRun | None:
        """kind's run of failures, if one is kept (_FailedRun.until)."""
        run = self._runs.get(kind)
        if run is not None and run.until <= self._monotonic():
            del self._runs[kind]
            return None
        return run

    def failed(self, keys: Collection[PlannerKey], counts: bool = True) -> int:
        """A request of keys failed for a reason of its own: each of them is
        asked in a request of half as many keys at most (one alone is held,
        and asked alone); the cap they have now. Unless counts is False,
        it is one more of its scope's run (failing): while that is an
        outage, nothing else. counts False (the planner answered) ends the
        scope's run."""
        keys = list(dict.fromkeys(keys))
        if not keys:
            return mavplusz.MAX_TRIPS_PER_REQUEST
        kind = keys[0][0]
        run = self._run(kind)
        if not counts:
            self._runs.pop(kind, None)
        elif run is not None and run.storm:
            # The planner refuses every request: no key's fault.
            run.in_a_row += 1
            run.until = self._monotonic() + MAV_SPLIT_TTL
            return mavplusz.MAX_TRIPS_PER_REQUEST
        if counts:
            run = self._runs.setdefault(kind, _FailedRun())
            run.in_a_row += 1
            run.until = self._monotonic() + MAV_SPLIT_TTL
            for k in keys:
                if k not in run.saved:
                    run.saved[k] = (self.held.get(k), self.split.get(k), self.tried.get(k))
            if run.in_a_row >= MAV_FAILED_IN_A_ROW and len(run.saved) >= MAV_FAILED_IN_A_ROW:
                run.storm = True
                self._undo(run)
                return mavplusz.MAX_TRIPS_PER_REQUEST
        now = self._monotonic()
        if len(keys) == 1:
            # Alone from the end of its hold on, too: a cap running out
            # with a hold as long sent it back into a full request.
            self.hold(keys)
            self._put(self.split, [(keys[0], (now + self.held_for(keys[0]) + MAV_SPLIT_TTL, 1))])
            return 1
        cap = (len(keys) + 1) // 2
        self._put(self.split, ((k, (now + MAV_SPLIT_TTL, cap)) for k in keys))
        self._put(self.tried, ((k, (now + MAV_SPLIT_TTL, now)) for k in keys))
        return cap

    def _undo(self, run: _FailedRun) -> None:
        """The tables as they were before run wrote over its keys."""
        for k, before in run.saved.items():
            for table, entry in zip((self.held, self.split, self.tried), before):
                table.pop(k, None)
                if entry is not None:
                    table[k] = entry
        for table in (self.held, self.split, self.tried):
            self._trim(table)
        run.saved.clear()

    def failing(self, kind: str | None = None) -> bool:
        """Whether MAV_FAILED_IN_A_ROW requests of kind's scope (any, for
        None) in a row failed, for that many keys at least, none of it
        answered since (nor MAV_SPLIT_TTL past the last of them)."""
        return any(
            run is not None and run.storm
            for run in (self._run(k) for k in list(self._runs) if kind is None or k == kind)
        )

    def answered(self, keys: Iterable[PlannerKey], named: Collection[PlannerKey] = ()) -> None:
        """A request of keys was answered: the run of failures of their
        scope is over (of every scope for no keys), and keys had an answer,
        but for the ones in named (an error named them, or they were of the
        wrong shape: held after this), whose holds go on doubling (hold:
        their history dropped here, every hold of a key the planner cannot
        serve was FAIL_BACKOFF, a request a minute for nothing)."""
        keys = list(keys)
        kinds = {k[0] for k in keys}
        for kind in [kind for kind in self._runs if not keys or kind in kinds]:
            del self._runs[kind]
        now = self._monotonic()
        for k in [k for k, (until, _v) in self.tried.items() if until <= now]:
            del self.tried[k]
        for k in keys:
            if k not in named:
                self.tried.pop(k, None)
                self.held.pop(k, None)


class RealtimeHub:
    """On-demand GTFS-Realtime fetches, shared by every card and browser.

    `monotonic` is the clock of the fetch intervals and the rate limit,
    `wall` (epoch seconds) the one a feed's and a position's age is read by.
    Its own request sharing (_cached), not cache.SharedTTLCache: a feed's
    entry outlives its interval (the validators and the last good copy),
    a failure is cached too (for its backoff), and a refused fetch serves
    the copy without starting a new interval.

    `call_later` (cache.hass_call_later in Home Assistant) drops the idle
    copies (_drop_idle) once no card asks any more: every call does too,
    but none comes after the dashboards close. close() stops that timer
    for good (cache.close_on_stop).
    """

    def __init__(
        self,
        session: aiohttp.ClientSession,
        *,
        executor: Callable[..., "asyncio.Future[Any]"] | None = None,
        task_factory: TaskFactory | None = None,
        feeds: dict[str, FeedConfig] | None = None,
        monotonic: upstream.Monotonic = upstream.monotonic,
        wall: Callable[[], float] | None = None,
        call_later: CallLater | None = None,
        planner_limiter: mavplusz.PlannerLimiter | None = None,
        use_planner: Callable[[], bool] = lambda: True,
    ) -> None:
        self._session = session
        # Whether mavplusz.hu may be asked at all (the integration's option,
        # read per call): off, every source reads its feeds only.
        self._use_planner = use_planner
        self._executor = executor
        self._task_factory: TaskFactory = task_factory or asyncio.ensure_future
        self._feeds = feeds
        self._entries: dict[str, _Entry] = {}
        # Per vehicle positions URL: trip id pattern -> route (_learn_routes).
        self._routes: dict[str, dict[str, str]] = {}
        self._inflight: dict[str, asyncio.Future] = {}
        self._monotonic = monotonic
        # Looked up per call, so a frozen test clock reaches it too.
        self._wall = wall or (lambda: time.time())
        # A refused fetch serves the copy there is (_refresh).
        self._rate = upstream.TokenBucket(
            FETCH_RATE,
            FETCH_BURST,
            refused=RealtimeRateLimited,
            log_refused=lambda count: _LOGGER.warning(
                "Realtime feed requests over the integration's rate limit: %d refused since the last such line",
                count,
            ),
            monotonic=monotonic,
        )
        # The planner's (MAV_RATE), shared with the BKK boards' requests
        # (planner_limiter, Home Assistant's one): a refused request, or
        # one while either found the planner down, reads the feeds.
        limiter = planner_limiter or mavplusz.PlannerLimiter(rate=MAV_RATE, burst=MAV_BURST, monotonic=monotonic)
        self._mav_rate = limiter.client(RealtimeRateLimited)
        # The vehicle requests' share of it (mavplusz.VEHICLE_RATE), their
        # own backoff and outage flag (never the delays'), and the routes'
        # learnt answer sizes.
        self._mav_vehicle_rate = limiter.client(RealtimeRateLimited, vehicles=True)
        self._vehicle_retry_at = -1e18
        self._vehicles_down = False
        self._route_sizes = mavplusz.RouteSizes(monotonic)
        self._call_later = call_later
        self._cancel_drop: Callable[[], None] | None = None
        self._closed = False
        # Per feed URL, and MAVPLUSZ_OUTAGE for mavplusz.hu.
        self._outages = upstream.OutageLog(_LOGGER, monotonic=monotonic)
        # The bugs of the code reading the planner's answers (_mav_bug).
        self._parse_bugs = mavplusz.ParseBugLog(_LOGGER, monotonic=monotonic)
        # mavplusz.hu answers per (trip, date): _MavAnswer. One request at a
        # time, so cards polling together share it.
        self._mav_cache: dict[tuple[str, str], _MavAnswer] = {}
        self._mav_lock = asyncio.Lock()
        # Per planner route whose vehicles a round is asking for right now,
        # outside _mav_lock (_mav_vehicles): done with that request's
        # positions per route ({} when it failed). Another round needing
        # that route waits for it rather than asking it again.
        self._mav_vehicle_waits: dict[str, asyncio.Future[dict[str, list[dict[str, Any]]]]] = {}
        # Per (route, date): (monotonic expiry, its trip ids or None), the
        # least recently asked first (MAX_MAV_ROUTES).
        self._mav_route_cache: dict[tuple[str, str], tuple[float, tuple[str | mavplusz.Started, ...] | None]] = {}
        # Per planner agency (route_name feeds): (monotonic expiry, its
        # routes' ids by short name, or None for an agency it lacks).
        self._mav_agency_cache: dict[str, tuple[float, dict[str, tuple[str, ...]] | None]] = {}
        # What the planner last answered null for, and when (_mav_null_ttl).
        self._mav_nulls: dict[tuple[str, str, str], float] = {}
        self._mav_retry_at = -1e18
        # The route lists' own backoff, while their run is an outage
        # (_mav_route_failed).
        self._mav_route_retry_at = -1e18
        # The keys held back, asked in halves and lately unanswered after
        # requests that failed on their own (_mav_request_failed), not the
        # planner's failures.
        self._mav_keys = PlannerKeys(monotonic)
        # The task whose planner request was cancelled in flight (_mav_post),
        # until its bounded() reads whether the round's deadline did it.
        self._mav_cut: asyncio.Task[Any] | None = None

    async def _run(self, func: Callable[..., Any], *args: Any) -> Any:
        if self._executor is None:
            return func(*args)
        return await self._executor(func, *args)

    async def feeds(self) -> dict[str, FeedConfig]:
        if self._feeds is None:
            try:
                self._feeds = await self._run(load_feed_table)
            except (OSError, ValueError) as err:
                _LOGGER.error("Cannot read %s: %s", FEEDS_FILE, err)
                self._feeds = {}
        return self._feeds

    async def _download(self, url: str, entry: _Entry, cap: int) -> tuple[bytes | None, str, str]:
        """(body, ETag, Last-Modified), body None for 304 Not Modified. The
        validators are the caller's to keep once the body parses."""
        headers = {"User-Agent": USER_AGENT, "Accept": "application/x-protobuf, application/octet-stream, */*"}
        # Conditional only while there is a copy the validators belong to:
        # they are stored with the copy (_refresh), so a body that does not
        # parse leaves those of the copy kept.
        held = entry.data is not None
        if held and entry.etag:
            headers["If-None-Match"] = entry.etag
        if held and entry.last_modified:
            headers["If-Modified-Since"] = entry.last_modified
        async with self._session.get(url, headers=headers, timeout=FETCH_TIMEOUT, allow_redirects=False) as resp:
            if resp.status == 304 and held:
                return None, entry.etag, entry.last_modified
            if resp.status != 200:
                raise ValueError(f"HTTP {resp.status}")
            length = getattr(resp, "content_length", None)
            if length is not None and length > cap:
                raise ValueError(f"{length} bytes, over {cap}")
            chunks = []
            total = 0
            async for chunk in resp.content.iter_chunked(65536):
                total += len(chunk)
                if total > cap:
                    raise ValueError(f"over {cap} bytes")
                chunks.append(chunk)
            return (
                b"".join(chunks),
                resp.headers.get("ETag", "") or "",
                resp.headers.get("Last-Modified", "") or "",
            )

    async def _cached(
        self,
        url: str,
        interval: float,
        backoff: float,
        cap: int,
        parse: Callable[[bytes], Any],
        what: str,
        keep: bool = False,
    ) -> Any:
        """The parsed body of url, at most one fetch per interval; None while
        it fails, or with keep the last good copy (one warning when it starts
        failing, one line when it answers again)."""
        entry = self._entries.setdefault(url, _Entry())
        now = self._monotonic()
        entry.asked = now
        entry.interval = interval
        entry.keep = keep
        self._drop_idle(now)
        age = now - entry.at
        if age < (interval if entry.ok else backoff):
            return entry.data if entry.ok or keep else None
        task = self._inflight.get(url)
        if task is None:
            task = self._task_factory(self._refresh(url, entry, cap, parse, what, keep))
            self._inflight[url] = task
            task.add_done_callback(lambda _t: self._inflight.pop(url, None))
        return await asyncio.shield(task)

    def _drop_idle(self, now: float) -> None:
        """Drop the copies no card has asked for in IDLE_INTERVALS of their
        interval, with their validators; keep entries are never dropped."""
        for url, entry in self._entries.items():
            if (
                entry.data is not None and not entry.keep
                and now - entry.asked > IDLE_INTERVALS * entry.interval
                and url not in self._inflight
            ):
                entry.data = None
                entry.ok = False
                entry.etag = entry.last_modified = ""

    def close(self) -> None:
        """No idle-drop timer from now on: the pending one is cancelled and
        none is started again. Calls still drop idle copies."""
        self._closed = True
        if self._cancel_drop is not None:
            self._cancel_drop()
            self._cancel_drop = None

    def _schedule_drop(self) -> None:
        """One timer at a time, for when the first copy held goes idle (not
        sooner than MIN_INTERVAL: one being fetched waits for the next)."""
        if self._call_later is None or self._closed or self._cancel_drop is not None:
            return
        due = [
            entry.asked + IDLE_INTERVALS * entry.interval
            for entry in self._entries.values()
            if entry.data is not None and not entry.keep
        ]
        if due:
            delay = max(float(MIN_INTERVAL), min(due) - self._monotonic())
            self._cancel_drop = self._call_later(delay, self._drop_timer)

    def _drop_timer(self) -> None:
        self._cancel_drop = None
        self._drop_idle(self._monotonic())
        self._schedule_drop()

    async def _refresh(
        self, url: str, entry: _Entry, cap: int, parse: Callable[[bytes], Any], what: str, keep: bool = False
    ) -> Any:
        try:
            self._rate.take()
        except RealtimeRateLimited:
            return entry.data if entry.ok or keep else None
        try:
            body, etag, last_modified = await self._download(url, entry, cap)
            data = entry.data if body is None else await self._run(parse, body)
        except (aiohttp.ClientError, asyncio.TimeoutError, OSError, ValueError, KeyError, zipfile.BadZipFile) as err:
            entry.at = self._monotonic()
            entry.ok = False
            if not keep:
                entry.data = None
            self._outages.failed(
                url, "%s %s unavailable: %s%s", what, url, err or type(err).__name__,
                "; keeping the copy from before" if entry.data is not None else "",
            )
            return entry.data
        entry.at = self._monotonic()
        entry.ok = True
        entry.data = data
        entry.etag = etag
        entry.last_modified = last_modified
        self._outages.answered(url, "%s %s answers again", what, url)
        self._schedule_drop()
        return data

    async def _feed(self, url: str, prefix: str, interval: int, agency: str = "") -> Feed | None:
        if not url:
            return None
        return await self._cached(
            url, interval, FAIL_BACKOFF, MAX_FEED_BYTES, lambda body: decode_feed(body, prefix, agency), "Realtime feed"
        )

    async def _alerts(self, src: Source, now: float) -> list[Alert] | None:
        """The alerts of the source's own Service Alerts feed: [] without
        one, None while it fails or is stale (an answer is then partial)."""
        if not src.alerts:
            return []
        # A slow or hanging alerts feed does not hold up the trips' answer
        # (the planner's, often ready at once): it is waited for ALERTS_WAIT
        # at most, the fetch left running so the next answer has it. A source
        # with this feed alone (Mór) has no such answer: it waits for the
        # fetch, which has its own timeout.
        fetch = asyncio.ensure_future(self._feed(src.alerts, src.prefix, ALERTS_INTERVAL, src.alert_agency))
        fetch.add_done_callback(_consume)
        wait = ALERTS_WAIT if src.trip_updates or src.vehicle_positions else None
        try:
            feed = await asyncio.wait_for(asyncio.shield(fetch), wait)
        except TimeoutError:
            return None
        if not src.alerts_on_change:
            feed = _fresh(feed, now)
        return None if feed is None else list(feed.alerts)

    async def _trains(self, src: Source) -> TrainMap | None:
        if not src.static:
            return None
        return await self._cached(
            src.static,
            STATIC_INTERVAL,
            STATIC_FAIL_BACKOFF,
            MAX_STATIC_BYTES,
            lambda body: train_numbers_from_static(body, src.prefix),
            "Realtime static feed",
            keep=True,
        )

    async def query(self, feed_id: str, trips: list[dict[str, Any]]) -> dict[str, Any]:
        """The service's answer: per requested trip key, what the feed knows."""
        # Here, not only in _cached: a call the planner answers reads no
        # feed, and the copies an outage of it loaded must go all the same.
        self._drop_idle(self._monotonic())
        feeds = await self.feeds()
        cfg = feeds.get(feed_id)
        if cfg is None:
            return error_answer({"feed": feed_id, "trips": {}}, RT_NO_FEED)
        now = self._wall()
        trips = [_split_sched(r, now) for r in trips]
        if self._use_planner() and any(s.mavplusz for s in cfg.sources) and any(_planner_request(cfg, r) for r in trips):
            return await self._query_mavplusz(feed_id, cfg, trips, now)
        # Every source at once: MÁV has two, each up to FETCH_TIMEOUT cold.
        loaded, extra = await asyncio.gather(
            asyncio.gather(*(self._source(cfg, src, now) for src in cfg.sources)),
            asyncio.gather(*(self._alerts(src, now) for src in cfg.sources)),
        )
        # Every trip and position feed down: still an answer when an alerts
        # feed has some (alerts_only rows, partial), so a card shows them.
        # A source with an alerts feed alone answers with it, no alert in it
        # included.
        if all(tu is None and vp is None for _src, tu, vp, _tr in loaded) and not any(
            a or (a is not None and not src.trip_updates and not src.vehicle_positions)
            for src, a in zip(cfg.sources, extra)
        ):
            return error_answer({"feed": feed_id, "trips": {}}, RT_UNAVAILABLE)
        merged = _with_alerts(loaded, extra)
        out: dict[str, Any] = {}
        for req in trips:
            hit = _answer(cfg, merged, req, now)
            if hit is not None:
                out[req["key"]] = hit
        return _with_partial(
            {"feed": feed_id, "updated": _updated(loaded, now), "trips": out}, loaded, any(a is None for a in extra)
        )

    async def _query_mavplusz(
        self, feed_id: str, cfg: FeedConfig, trips: list[dict[str, Any]], now: float
    ) -> dict[str, Any]:
        """query() for a feed with a mavplusz source and a trip_id, a
        route + start or a train to ask for. Per mavplusz source: route +
        start requests are resolved to the planner's trip ids (_mav_routes),
        train numbers to the static feed's (_trains, the map the feeds are
        matched with), then the planner's answer for those and the requested
        trip ids. Its jbb feeds are read only when the planner failed (an
        error, the rate limit, its backoff) with no answer cached or kept,
        knew none of the trips, gave no answer for a trip id this time,
        left a route + start request unresolved, did not answer every trip
        of a train (cut, or none known), the source's train numbers are
        not loaded or run none of a train's trips that day, or a request
        has neither a trip id, a route + start nor a train on a feed
        matching some other way. Other sources as in query()."""
        by_trip = "trip" in cfg.match
        by_route = "route_start" in cfg.match
        by_train = "train" in cfg.match
        mav_idx = [i for i, src in enumerate(cfg.sources) if src.mavplusz]
        dates = [mavplusz.service_date(r.get("date"), now) for r in trips]
        # A row whose date is no calendar day (20261131: the service takes
        # any eight digits) is never asked of the planner, which would
        # answer for some other day. A train row of it is matched on the
        # feeds; a trip id or route + start row reads none (no answer).
        undated = {n for n, r in enumerate(trips) if r.get("date") and not mavplusz.valid_date(r["date"])}
        # The whole planner round, the wait for _mav_lock and a cold static
        # feed's download (the train numbers) included: past it the jbb
        # feeds answer. A request is begun only with half of it left or
        # more (_mav_post, PLANNER_MIN_SHARE), so one cut by it did hang.
        loop = asyncio.get_running_loop()
        deadline = loop.time() + PLANNER_TIMEOUT
        # Train number -> the static feed's trip ids, per source: the map the
        # feeds are matched with (cached for hours, kept through a failed
        # refresh), so a cold one is loaded once for both paths. Not loaded
        # within the round (a slow download after a restart): the trains are
        # matched on the feeds, which wait for the same download (_cached),
        # rather than the round starting only after it.
        maps: dict[int, TrainMap | None] = {}
        if by_train and any(r.get("train") for r in trips):
            loads = {i: self._task_factory(self._trains(cfg.sources[i])) for i in mav_idx}
            try:
                _done, late_maps = await asyncio.wait(loads.values(), timeout=max(0.0, deadline - loop.time()))
            finally:
                for task in loads.values():
                    # Only this wait: the download goes on (_cached shields it).
                    if not task.done():
                        task.cancel()
            if late_maps:
                _LOGGER.debug("Realtime static feeds of %s not loaded within %s s", feed_id, PLANNER_TIMEOUT)
            maps = {i: task.result() for i, task in loads.items() if task not in late_maps}
        # A train without a date is today's run or last night's still on its
        # way, or with a sched the run of that day or the night before
        # (_run_days, _find_trip): every trip id of its number on both days, but
        # for the ones the static calendar says do not run that day. The
        # planner lists a trip's scheduled calls on any day, run or not, so
        # only the calendar tells a variant of another weekday from a run.
        today, yesterday = _run_days({}, now)
        train_keys: dict[tuple[int, int], list[mavplusz.TripKey]] = {}
        for i in mav_idx:
            numbers = maps.get(i) or TrainMap()
            prefix = cfg.sources[i].prefix
            for n, r in enumerate(trips):
                ids = numbers.get(_train_number(r["train"]), ()) if r.get("train") and n not in undated else ()
                days = (dates[n],) if r.get("date") else _run_days(r, now)
                keys = [
                    mavplusz.TripKey(mavplusz.gtfs_id(t, prefix), d, prefix)
                    for d in days for t in ids if numbers.runs(t, d) is not False
                ]
                if keys:
                    train_keys[i, n] = keys
        # Route + start -> the planner's candidate trips, per source (not a
        # route that is only the prefix: no such route, asked or not).
        route_keys: dict[tuple[int, int], mavplusz.RouteKey] = {}
        if by_route:
            for i in mav_idx:
                prefix = cfg.sources[i].prefix
                for n, r in enumerate(trips):
                    route = _strip(str(r.get("route") or ""), prefix)
                    if route and r.get("start") is not None and n not in undated:
                        route_keys[i, n] = mavplusz.RouteKey(prefix + route, dates[n], prefix)

        def trip_key(i: int, n: int) -> mavplusz.TripKey | None:
            """trips[n]'s trip id for source i, None without one (or one
            that is only the prefix, "1:": no trip, asked or not)."""
            r, prefix = trips[n], cfg.sources[i].prefix
            if not (by_trip and r.get("trip_id") and _strip(r["trip_id"], prefix)) or n in undated:
                return None
            return mavplusz.TripKey(mavplusz.gtfs_id(r["trip_id"], prefix), dates[n], prefix)

        async def bounded(coro: Coroutine[Any, Any, Any]) -> Any:
            left = deadline - loop.time()
            if left <= 0:
                # Spent on the route list: no request is begun only to be
                # cut at once.
                coro.close()
                _LOGGER.debug("Realtime source %s: no answer within %s s", mavplusz.URL, PLANNER_TIMEOUT)
                return None
            task = asyncio.current_task()
            try:
                # In this task (not wait_for's), so _mav_post can say its
                # request was the one cut.
                async with asyncio.timeout(left):
                    return await coro
            except TimeoutError:
                if self._mav_cut is task:
                    # The request itself hung, which aiohttp's own timeout
                    # (as long as the round) never got to report: back off as
                    # from any failure, rather than post again every poll.
                    self._mav_failed(f"no answer within {PLANNER_TIMEOUT} s")
                else:
                    _LOGGER.debug("Realtime source %s: no answer within %s s", mavplusz.URL, PLANNER_TIMEOUT)
                return None
            finally:
                if self._mav_cut is task:
                    self._mav_cut = None

        # Route + start without a trip id on a route_name feed (an index
        # without the feed's trip ids, Volán): the route's planner ids by its
        # short name among the source's agencies (_mav_agencies), then their
        # trips that day with their first departures (_mav_routes, starts),
        # the ones starting at the card's minute asked as trip ids. The jbb
        # feeds cannot match these: the planner alone answers them.
        name_rows: dict[tuple[int, int], str] = {}
        for i in mav_idx:
            if not cfg.sources[i].agencies:
                continue
            for n, r in enumerate(trips):
                if n not in undated and _by_name(cfg, r):
                    name_rows[i, n] = _strip(str(r["route"]), cfg.sources[i].prefix).strip()
        names: dict[str, dict[str, tuple[str, ...]] | None] | None = {}
        if name_rows:
            agency_keys = [
                mavplusz.RouteKey(a, "", cfg.sources[i].prefix)
                for i in dict.fromkeys(i for i, _n in name_rows) for a in cfg.sources[i].agencies
            ]
            names = await bounded(self._mav_agencies(agency_keys, deadline))
        name_routes: dict[tuple[int, int], list[mavplusz.RouteKey]] = {}
        for (i, n), name in name_rows.items():
            src = cfg.sources[i]
            gids = [g for a in src.agencies for g in ((names or {}).get(a) or {}).get(name, ())]
            if gids:
                name_routes[i, n] = [mavplusz.RouteKey(g, dates[n], src.prefix, True) for g in dict.fromkeys(gids)]
        asked_routes = list(
            dict.fromkeys([*route_keys.values(), *(k for ks in name_routes.values() for k in ks)])
        )
        listed = await bounded(self._mav_routes(asked_routes, deadline)) if asked_routes else {}
        cands: dict[tuple[int, int], list[mavplusz.TripKey]] = {}
        for (i, n), rk in route_keys.items():
            ids = (listed or {}).get(rk)
            if ids:
                found = mavplusz.trips_starting(ids, rk.prefix, int(trips[n]["start"]))
                if found:
                    cands[i, n] = [mavplusz.TripKey(g, rk.date, rk.prefix) for g in found]
        for (i, n), rks in name_routes.items():
            found = [
                g for rk in rks
                for g in mavplusz.trips_starting((listed or {}).get(rk) or (), rk.prefix, int(trips[n]["start"]))
            ]
            if found:
                cands[i, n] = [mavplusz.TripKey(g, dates[n], cfg.sources[i].prefix) for g in dict.fromkeys(found)]
        # The planner keys only a route_name request needs: no reason to
        # read a source's jbb feeds, which cannot match it.
        name_only = {k for (i, n), ks in cands.items() if (i, n) in name_rows for k in ks}
        by_src: dict[int, list[mavplusz.TripKey]] = {}
        # The trips a request names by trip id or with a date.
        named: set[mavplusz.TripKey] = set()
        by_id: list[mavplusz.TripKey] = []
        for i in mav_idx:
            keys = [k for k in (trip_key(i, n) for n in range(len(trips))) if k is not None]
            named.update(keys)
            by_id += keys
            named.update(k for n, r in enumerate(trips) if r.get("date") for k in train_keys.get((i, n), ()))
            keys += [k for n in range(len(trips)) for k in cands.get((i, n), ())]
            keys += [k for n in range(len(trips)) for k in train_keys.get((i, n), ())]
            by_src[i] = list(dict.fromkeys(keys))
        # The runs the train rule added (no request names them): used only
        # until they are over (gone). Of them last night's.
        added = {k for ks in train_keys.values() for k in ks} - named
        late = {k for k in added if k.date == yesterday}
        # What each request needs answered at once, in this order on a tie
        # (_mavplusz takes the least recently asked first): the resolved
        # trips (a card's own trip id on a route + start feed is often not
        # the planner's: Veszprém, Miskolc), the trip ids, every trip of a
        # train (its variants are told apart by the stops, so one asked
        # without the others is no answer).
        groups = [ks for ks in cands.values()]
        groups += [[k] for k in dict.fromkeys(by_id)]
        groups += [ks for ks in train_keys.values()]
        answered = await bounded(self._mavplusz(groups, cfg.interval, deadline)) if groups else {}

        def gone(k: mavplusz.TripKey, res: mavplusz.TripResult | None) -> mavplusz.TripResult | None:
            """A run of a train no request names, over for MAX_POSITION_AGE:
            the planner keeps a finished run's realtime data for hours, and
            last night's would answer for the train's run today, today's
            for tomorrow's on a board past midnight."""
            if k in added and res is not None and res.ends is not None and res.ends + MAX_POSITION_AGE < now:
                return mavplusz.TripResult(None, None, res.ends)
            return res

        planner: dict[int, tuple[Source, Feed, Feed, TrainMap | None]] = {}
        for i, keys in by_src.items():
            got = [(answered[k][0], gone(k, answered[k][1])) for k in keys if k in answered] if answered is not None else []
            if any(res is not None for _at, res in got):
                feed = mavplusz.to_feed(
                    [res for _at, res in got], int(max(at for at, _res in got)), route_learned=by_route
                )
                planner[i] = (cfg.sources[i], feed, feed, maps.get(i))

        def covered(i: int, n: int) -> bool:
            """The planner answers trips[n] for source i: it knows its trip
            id, or resolved its route + start and answered for one of those
            trips (one cut from the request is matched on the feeds)."""
            mine = planner.get(i)
            if mine is None:
                return False
            if by_trip and trips[n].get("trip_id") and _knows(mine, trips[n]):
                return True
            got = answered or {}
            if any(k in got and got[k][1] is not None for k in cands.get((i, n), ())):
                return True
            # A train: every trip of its number answered (its variants are
            # told apart by the stops, so none may be missing), one known.
            keys = train_keys.get((i, n), ())
            if not keys or not any(k in got and got[k][1] is not None for k in keys):
                return False
            missing = [k for k in keys if k not in got]
            if not missing:
                return True
            # Or only last night's runs missing while today's calls at the
            # card's stops live: _find_trip takes a trip's run today over
            # its run last night, so these could not change the answer (but
            # for a row with a sched, which may be last night's).
            stops = trips[n].get("stops") or []
            return not trips[n].get("sched") and all(k in late for k in missing) and any(
                k.date == today and k in got and got[k][1] is not None and _has_stop(got[k][1].trip_update, stops)
                for k in keys
            )

        def other_runs(n: int) -> frozenset[tuple[str, str]]:
            """The runs of trips[n]'s train that cannot be at its stop at
            its sched: it is not between the run's first and last call,
            the delay of a run on its way allowed for. A canceled run has
            its times too (TripResult), its trip update none."""
            sched, out = trips[n].get("sched") or trips[n][ALERT_SCHED], set()
            for i in mav_idx:
                for k in train_keys.get((i, n), ()):
                    res = (answered or {}).get(k, (None, None))[1]
                    if res is None or res.starts is None or res.ends is None:
                        continue
                    if not res.starts - MAX_DELAY <= sched <= res.ends - MIN_DELAY:
                        out.add((_strip(k.gtfs_id, k.prefix), k.date))
            return frozenset(out)

        def needs_feeds(i: int, n: int) -> bool:
            """trips[n] is matched on source i's feeds: a trip id with no
            answer this round (cut, refused, or an error the planner gave
            for it alone) and none kept, a route + start the planner did
            not resolve, a train whose trips it did not all answer, whose
            numbers are not loaded or whose trips the static calendar runs
            on neither day (the feeds then match it as before, the static
            map being the same, its calendar unread), or a request with
            neither a trip id nor a route + start nor a train on a feed
            matching some other way. A trip id the planner lacks among ones
            it knows is not, nor a train number the static feed lacks (the
            feeds could not match it either)."""
            r = trips[n]
            if covered(i, n) or (i, n) in name_rows:
                return False
            k = trip_key(i, n)
            if k is not None and answered is not None and k not in answered:
                return True
            if (i, n) in route_keys or (i, n) in train_keys:
                return True
            if by_train and r.get("train"):
                numbers = maps.get(i)
                return not numbers or bool(numbers.get(_train_number(r["train"])))
            return not (by_trip and r.get("trip_id")) and bool(cfg.match - {"trip", "route_start", "route_name"})

        # A source the planner had nothing to ask of (no train of the call
        # in its static feed: GYSEV's for a MÁV train) is not read either,
        # nor one asked only for route_name requests.
        jbb_idx = [
            i for i in range(len(cfg.sources))
            if (i not in planner and (i not in by_src or any(k not in name_only for k in by_src[i])))
            or any(needs_feeds(i, n) for n in range(len(trips)))
        ]
        # Only route_name requests, and the planner did not answer them:
        # nothing else can give their times (the card keeps its timetable),
        # but the sources' alerts feeds still give their alerts.
        names_down = bool(
            not jbb_idx and name_rows and not planner and (names is None or listed is None or answered is None)
        )
        # The sources' own alerts feeds always: the planner answers no alerts.
        got_jbb, extra = await asyncio.gather(
            asyncio.gather(*(self._source(cfg, cfg.sources[i], now) for i in jbb_idx)),
            asyncio.gather(*(self._alerts(src, now) for src in cfg.sources)),
        )
        if names_down and not any(extra):
            return error_answer({"feed": feed_id, "trips": {}}, RT_UNAVAILABLE)
        jbb = dict(zip(jbb_idx, got_jbb))
        if (
            not planner and jbb and all(tu is None and vp is None for _src, tu, vp, _tr in jbb.values())
            and not any(extra)
        ):
            return error_answer({"feed": feed_id, "trips": {}}, RT_UNAVAILABLE)
        used = [*planner.values(), *jbb.values()]
        out: dict[str, Any] = {}
        for n, req in enumerate(trips):
            loaded = []
            loaded_alerts = []
            for i in range(len(cfg.sources)):
                mine, theirs = planner.get(i), jbb.get(i)
                if mine is not None and (theirs is None or covered(i, n)):
                    loaded.append(mine)
                elif theirs is not None:
                    loaded.append(theirs)
                elif extra[i]:
                    # Neither the planner nor the feeds read for this trip
                    # (the planner found no such departure): the source's
                    # own alerts still are about it, its route or stops.
                    loaded.append((cfg.sources[i], None, None, None))
                else:
                    continue
                loaded_alerts.append(extra[i])
            loaded = _with_alerts(loaded, loaded_alerts)
            # Two trips of the line at that minute: the one in the feeds must
            # call at the card's stops, the other may be the card's.
            strict = any(len(cands.get((i, n), ())) > 1 for i in mav_idx)
            if any((i, n) in name_rows for i in mav_idx):
                req = {
                    **req,
                    RESOLVED: [k.gtfs_id for i in mav_idx for k in cands.get((i, n), ())],
                    ROUTES: [rk.gtfs_id for i in mav_idx for rk in name_routes.get((i, n), ())],
                }
            else:
                # The Volán index has the line's number for a route, the
                # alerts the feed's id (hkir_V-O-200-1131): the planner says
                # it of a trip without live data too, which to_feed drops.
                named_res = [(answered or {}).get(trip_key(i, n), (None, None))[1] for i in mav_idx]
                routes = [res.route for res in named_res if res is not None and res.route]
                if routes:
                    req = {**req, ROUTES: routes}
            if req.get("train") and (req.get("sched") or req.get(ALERT_SCHED)) and not req.get("date"):
                req = {**req, OTHER_RUNS: other_runs(n)}
            hit = _answer(cfg, loaded, req, now, strict=strict)
            if hit is not None:
                out[req["key"]] = hit
        return _with_partial(
            {"feed": feed_id, "updated": _updated(used, now), "trips": out},
            jbb.values(),
            names_down or any(a is None for a in extra),
        )

    async def _mav_post(
        self,
        body: dict[str, Any],
        parse: Callable[[Any], Any],
        deadline: float | None = None,
        held: Collection[tuple[str, str, str]] = (),
        scope: str = "trips",
        bad: Collection[mavplusz.TripKey | mavplusz.RouteKey] = (),
    ) -> Any:
        """One planner request (the caller holds _mav_lock): parse(answer),
        or None when it is not made (the rate limit, the backoff after a
        failure, the option turned off: mavplusz.PlannerLimiter; under
        PLANNER_MIN_SHARE of the round left before the event loop's
        `deadline`) or fails. The planner failing (mavplusz.planner_down)
        backs every planner request off, the BKK boards' too, and is logged
        once per outage (_mav_failed); a failure of this request alone (an
        answer over the cap or of the wrong shape, a GraphQL error without a
        path, an HTTP 400) holds back or splits only its keys, `held`
        (_mav_request_failed): one bad trip neither keeps the other cards'
        trips from the planner nor the BKK fallback off. A bug of the code
        reading the answer (mavplusz.parse_bug) is a request's own failure
        as well (its keys asked in halves, so only the trip whose data
        meets the bug ends up held), and a warning with its traceback once
        an hour per `scope` (what the request asks for) and place in the
        code (_mav_bug), but no part of a run of failures taken for an
        outage: the planner is up, and a release reading every answer
        wrongly logged it "unavailable" and backed the BKK boards off.

        `bad` is what parse fills with the keys of `held` the answer had
        none for (an error named them, or they were of the wrong shape):
        those are no answered keys, so their holds go on doubling
        (PlannerKeys.hold; each answer started it again at FAIL_BACKOFF,
        a request a minute for a trip the planner cannot serve). The route
        lists' own outage backs only them off (_mav_route_failed)."""
        kind = next(iter(held))[0] if held else "trip"
        if self._monotonic() < self._mav_retry_at:
            return None
        if kind == "route" and self._monotonic() < self._mav_route_retry_at:
            return None
        if deadline is not None:
            left = deadline - asyncio.get_running_loop().time()
            if left < PLANNER_TIMEOUT * PLANNER_MIN_SHARE:
                # The round went on waiting for other cards' requests: the
                # feeds answer this one, and the planner is no worse for it.
                _LOGGER.debug("Realtime source %s: %.1f s of the round left, not asked", mavplusz.URL, left)
                return None
        try:
            self._mav_rate.take()
        except RealtimeRateLimited:
            return None
        try:
            result = parse(await mavplusz.fetch(self._session, body))
        except asyncio.CancelledError:
            # The round's deadline (bounded) or a caller gone: which one,
            # only bounded knows.
            self._mav_cut = asyncio.current_task()
            raise
        except (aiohttp.ClientError, asyncio.TimeoutError, OSError, ValueError, *mavplusz.PARSE_BUGS) as err:
            if mavplusz.planner_down(err):
                self._mav_failed(err or type(err).__name__)
            elif mavplusz.parse_bug(err) or _planner_answered(err):
                if mavplusz.parse_bug(err):
                    self._mav_bug(scope, err)
                self._mav_request_failed(err, held, answered=True)
                # The planner answered: the scope's outage is over.
                self._mav_answered(kind)
            else:
                self._mav_request_failed(err, held)
            return None
        self._mav_keys.answered(held, {(kind, k.gtfs_id, k.date) for k in bad})
        self._mav_answered(kind)
        return result

    def _mav_answered(self, kind: str) -> None:
        """The planner answered a request of kind's scope: "answers again"
        once per outage, not while the trips' run is one (PlannerKeys): the
        route lists answering said it, and the next trip request
        "unavailable", every FAIL_BACKOFF. The route lists' own outage ends
        with a route list answered only."""
        if kind == "route":
            self._mav_route_retry_at = -1e18
            self._outages.answered(MAVPLUSZ_ROUTE_OUTAGE, "Realtime source %s answers route lists again", mavplusz.URL)
        if not self._mav_keys.failing("trip"):
            self._outages.answered(MAVPLUSZ_OUTAGE, "Realtime source %s answers again", mavplusz.URL)

    def _mav_failed(self, err: Any) -> None:
        """A planner request failed: no other for FAIL_BACKOFF, one log line
        per outage."""
        self._mav_retry_at = self._monotonic() + FAIL_BACKOFF
        self._mav_rate.failed(FAIL_BACKOFF)
        self._outages.failed(
            MAVPLUSZ_OUTAGE, "Realtime source %s unavailable: %s; reading the GTFS-Realtime feeds",
            mavplusz.URL, err,
        )

    def _mav_route_failed(self, err: Any) -> None:
        """Every route list request failing on its own (PlannerKeys,
        MAV_FAILED_IN_A_ROW), the trips' answered: no route list request
        for FAIL_BACKOFF, one log line per outage of theirs. Nothing else
        backs off: as the planner's outage (_mav_failed), each route list
        probe failing again before the round's trip request backed that
        off too, every trip on the feeds and the BKK fallback off for as
        long as the route lists failed."""
        self._mav_route_retry_at = self._monotonic() + FAIL_BACKOFF
        self._outages.failed(
            MAVPLUSZ_ROUTE_OUTAGE,
            "Realtime source %s unavailable: %s; route + start rows read the GTFS-Realtime feeds",
            mavplusz.URL, err,
        )

    def _mav_bug(self, scope: str, err: BaseException) -> None:
        """Reading the planner's answer for scope raised what no answer
        makes it raise (mavplusz.parse_bug): a bug of this integration, not
        the planner's. A warning with the traceback, once an hour for this
        scope and place in the code (mavplusz.ParseBugLog): at debug level,
        as a request's own failure, a release reading every answer wrongly
        moved all MÁV realtime to the feeds without a word; once until an
        answer of scope was read again, a bug one trip's data meets warned
        again with every request of that trip. Nothing shared backs off
        (the planner is up), however many requests in a row it fails:
        _mav_request_failed(answered=True) does not count it towards
        MAV_FAILED_IN_A_ROW."""
        self._parse_bugs.warn(
            scope, err,
            "Realtime source %s: its %s could not be read (%s), a bug of this integration; "
            "not logged again for an hour",
            mavplusz.URL, scope, str(err)[:200] or type(err).__name__,
        )

    def _mav_request_failed(self, err: Any, held: Collection[PlannerKey], answered: bool = False) -> None:
        """A planner request failed for a reason of its own: every other
        request goes on, nothing is backed off for the BKK boards. Its keys
        are asked in requests of half as many keys at most from the next
        round on (PlannerKeys.failed, MAV_SPLIT_TTL), so the key that fails
        it is found, held alone (FAIL_BACKOFF, doubling while it fails) and
        asked alone, and the others are answered (one bad trip held back
        every trip asked with it, again after every backoff, for good).
        Logged at debug level: the planner is up. But for
        MAV_FAILED_IN_A_ROW requests of a scope in a row failing so: an
        outage, as the planner refuses every request then, and its keys
        are not split any more (PlannerKeys): the planner's for the trips
        (_mav_failed), the route lists' own for theirs (_mav_route_failed),
        the scope named in its warning. A failure of an answer the planner
        gave (answered: a bug of the reading code, _planner_answered) is
        never part of one, and ends it."""
        detail = str(err)[:200] or type(err).__name__
        keys = list(dict.fromkeys(held))
        cap = self._mav_keys.failed(keys, counts=not answered)
        if not answered and keys and self._mav_keys.failing(keys[0][0]):
            what = "route lists" if keys[0][0] == "route" else "trips"
            why = f"{what}: {MAV_FAILED_IN_A_ROW} requests or more in a row failed, the last: {detail}"
            if keys[0][0] == "route":
                self._mav_route_failed(why)
            else:
                self._mav_failed(why)
            return
        hold = self._mav_keys.held_for(keys[0]) if len(keys) == 1 else 0
        _LOGGER.debug(
            "Realtime source %s: a request failed (%s); its %d trips or routes are asked %d at most%s",
            mavplusz.URL, detail, len(keys), cap, f", not for {hold:.0f} s" if hold else "",
        )

    def _mav_hold(self, held: Collection[PlannerKey]) -> None:
        """held are not asked for FAIL_BACKOFF, or longer for one held
        again and again (_mav_is_held)."""
        self._mav_keys.hold(held)

    def _mav_order(self, kind: str, k: mavplusz.TripKey | mavplusz.RouteKey) -> float:
        """When k was last asked: its kept answer's request, or a later one
        that had no answer for it (PlannerKeys.last_tried); never (or so
        long ago it is forgotten) is the oldest."""
        hit = self._mav_cache.get((k.gtfs_id, k.date)) if kind == "trip" else None
        return max(hit.asked if hit is not None else -1e18, self._mav_keys.last_tried((kind, k.gtfs_id, k.date)))

    def _mav_is_held(self, kind: str, gtfs_id: str, date: str) -> bool:
        """A key that failed on its own, within its hold (PlannerKeys.hold)."""
        return self._mav_keys.is_held((kind, gtfs_id, date))

    def _mav_cap(self, kind: str, keys: Iterable[mavplusz.TripKey | mavplusz.RouteKey]) -> int:
        """The most keys a request with all of keys may have: the request
        cap, or less for a key of a request that failed on its own while it
        is asked in halves (PlannerKeys.cap)."""
        return self._mav_keys.cap((kind, k.gtfs_id, k.date) for k in keys)

    async def _mav_agencies(
        self, keys: list[mavplusz.RouteKey], deadline: float | None = None
    ) -> dict[str, dict[str, tuple[str, ...]] | None] | None:
        """Per agency id of keys (route_name feeds): its routes' planner ids
        by short name (None: no such agency), cached for ROUTE_INTERVAL (a
        first None for NULL_INTERVAL), the rest in one request of at most MAX_TRIPS_PER_REQUEST agencies.
        Asked, held and backed off as route lists (_mav_routes): a "route"
        key of the agency and no date. When that request is not made or
        fails, the cached ones only (None for none)."""
        async with self._mav_lock:
            mono = self._monotonic()
            for a in [a for a, hit in self._mav_agency_cache.items() if hit[0] <= mono]:
                del self._mav_agency_cache[a]
            out: dict[str, dict[str, tuple[str, ...]] | None] = {}
            todo = []
            for k in dict.fromkeys(keys):
                hit = self._mav_agency_cache.get(k.gtfs_id)
                if hit is not None:
                    out[k.gtfs_id] = hit[1]
                else:
                    todo.append(k)
            fit: list[mavplusz.RouteKey] = []
            for k in sorted(todo, key=lambda k: self._mav_order("route", k)):
                if not self._mav_is_held("route", k.gtfs_id, k.date) and len(fit) < self._mav_cap("route", [*fit, k]):
                    fit.append(k)
            todo = fit
            if not todo:
                return out
            bad: set[mavplusz.RouteKey] = set()
            results = await self._mav_post(
                mavplusz.build_agency_query(todo),
                lambda doc: mavplusz.parse_agencies(doc, todo, bad),
                deadline,
                [("route", k.gtfs_id, k.date) for k in todo],
                "route lists",
                bad,
            )
            if results is None:
                return out or None
            self._mav_hold([("route", k.gtfs_id, k.date) for k in bad])
            mono = self._monotonic()
            for k, names in results.items():
                ttl = self._mav_null_ttl(("agency", k.gtfs_id, ""), names is None)
                self._mav_agency_cache[k.gtfs_id] = (mono + ttl, names)
                out[k.gtfs_id] = names
            # The feed table names some 60 agencies; a bound all the same.
            while len(self._mav_agency_cache) > MAX_MAV_AGENCIES:
                del self._mav_agency_cache[next(iter(self._mav_agency_cache))]
            return out

    async def _mav_routes(
        self, keys: list[mavplusz.RouteKey], deadline: float | None = None
    ) -> dict[mavplusz.RouteKey, tuple[str | mavplusz.Started, ...] | None] | None:
        """Per route key: the planner's trip ids that day (None: no such
        route), cached for ROUTE_INTERVAL (a first None for NULL_INTERVAL;
        MAX_MAV_ROUTES at most), the rest in one request of at most MAX_TRIPS_PER_REQUEST routes. When that
        request is not made or fails, the cached ones only (None for none):
        the round's cached lists were dropped with it, so a route failing
        in every round took the planner from every card on a cached route
        asked with it."""
        async with self._mav_lock:
            mono = self._monotonic()
            for k in [k for k, (exp, _ids) in self._mav_route_cache.items() if exp <= mono]:
                del self._mav_route_cache[k]
            out: dict[mavplusz.RouteKey, tuple[str | mavplusz.Started, ...] | None] = {}
            todo = []
            for k in keys:
                hit = self._mav_route_cache.pop((k.gtfs_id, k.date), None)
                if hit is not None:
                    # To the end: the least recently asked go first.
                    self._mav_route_cache[(k.gtfs_id, k.date)] = hit
                    out[k] = hit[1]
                else:
                    todo.append(k)
            # Not a route that failed on its own (_mav_is_held); in order, as
            # many as a request takes (fewer while one of a request that
            # failed on its own is asked in halves, _mav_cap): a route that
            # does not fit goes in a later round.
            fit: list[mavplusz.RouteKey] = []
            # One that had no answer lately after the others (_mav_order).
            for k in sorted(todo, key=lambda k: self._mav_order("route", k)):
                if not self._mav_is_held("route", k.gtfs_id, k.date) and len(fit) < self._mav_cap("route", [*fit, k]):
                    fit.append(k)
            todo = fit
            if not todo:
                return out
            bad: set[mavplusz.RouteKey] = set()
            results = await self._mav_post(
                mavplusz.build_route_query(todo),
                lambda doc: mavplusz.parse_routes(doc, todo, bad),
                deadline,
                [("route", k.gtfs_id, k.date) for k in todo],
                "route lists",
                bad,
            )
            if results is None:
                # Not the route lists cached already: they answer all the same.
                return out or None
            # A route an error named or of the wrong shape: that one alone.
            self._mav_hold([("route", k.gtfs_id, k.date) for k in bad])
            mono = self._monotonic()
            for k, ids in results.items():
                ttl = self._mav_null_ttl(("route", k.gtfs_id, k.date), ids is None)
                self._mav_route_cache[(k.gtfs_id, k.date)] = (mono + ttl, ids)
                out[k] = ids
            if len(self._mav_route_cache) > MAX_MAV_ROUTES:
                # Down to three quarters, as _mav_cache: the least recently
                # asked first.
                over = len(self._mav_route_cache) - MAX_MAV_ROUTES * 3 // 4
                for c in list(itertools.islice(self._mav_route_cache, over)):
                    del self._mav_route_cache[c]
            return out

    async def _mavplusz(
        self, groups: list[list[mavplusz.TripKey]], interval: int, deadline: float | None = None
    ) -> dict[mavplusz.TripKey, tuple[float, mavplusz.TripResult | None]] | None:
        """Per key of groups: (wall time of the answer, its result), from
        the cache while within its expiry (_mav_ttl), the rest in one
        request of at most MAX_TRIPS_PER_REQUEST trips. A group (a train's
        trips) goes in whole or not at all, the least recently asked groups
        first, so every card's trips get their turn on a board of more; a
        key left for a later request, or with no answer this time (the
        request not made, failed, or an error for that trip alone), has its
        last answer while it is kept (MAV_STALE_INTERVALS), else it is not
        in the result. None when there is nothing to give at all: the
        caller reads the jbb feeds (for the keys missing, too).

        The vehicles of the trips answered are asked after _mav_lock is
        released (_mav_vehicles), so other cards' trip requests do not wait
        for them: the routes of the trips this request answered, in one
        request, but for a route another round is asking right now, whose
        answer this round waits for within its round (as for a trip
        answered from the cache). A route's answer gives every trip of out
        on it its vehicle, into out and into the cache entry the answer
        came from, unless a newer answer replaced that entry meanwhile."""
        # The cache entry of each answer in out; the ones of this request.
        entries: dict[mavplusz.TripKey, _MavAnswer] = {}
        fetched: dict[mavplusz.TripKey, _MavAnswer] = {}
        results: dict[mavplusz.TripKey, mavplusz.TripResult | None] | None = None
        async with self._mav_lock:
            mono = self._monotonic()
            for k in [k for k, a in self._mav_cache.items() if a.keep <= mono]:
                del self._mav_cache[k]
            out: dict[mavplusz.TripKey, tuple[float, mavplusz.TripResult | None]] = {}
            waiting: list[tuple[float, int, list[mavplusz.TripKey]]] = []
            # Groups with a key of a request that failed on its own
            # (_mav_is_held): not asked, their kept answers only.
            held: list[list[mavplusz.TripKey]] = []
            for order, group in enumerate(groups):
                due = []
                for k in dict.fromkeys(group):
                    hit = self._mav_cache.get((k.gtfs_id, k.date))
                    if hit is not None and hit.expiry > mono:
                        out[k] = (hit.at, hit.result)
                        entries[k] = hit
                    else:
                        due.append(k)
                if due and any(self._mav_is_held("trip", k.gtfs_id, k.date) for k in due):
                    held.append(due)
                elif due:
                    # Never asked (or so long ago it is gone) is the oldest;
                    # one that had no answer lately is not (_mav_order).
                    waiting.append((min(self._mav_order("trip", k) for k in due), order, due))
            if waiting:
                waiting.sort(key=lambda w: (w[0], w[1]))
                todo: dict[mavplusz.TripKey, None] = {}
                for _asked, _order, due in waiting:
                    new = [k for k in due if k not in todo]
                    # The request cap, or less while a key of a request that
                    # failed on its own is asked in halves (_mav_cap).
                    cap = self._mav_cap("trip", [*todo, *new])
                    if len(todo) + len(new) <= cap:
                        todo.update(dict.fromkeys(new))
                    elif not todo:
                        # One group over the whole cap: its first ones.
                        todo.update(dict.fromkeys(new[:cap]))
                keys = list(todo)
                at = self._wall()
                bad: set[mavplusz.TripKey] = set()
                bugs: list[BaseException] = []
                results = await self._mav_post(
                    mavplusz.build_query(keys),
                    lambda doc: mavplusz.parse_response(doc, keys, at, bad, bugs),
                    deadline,
                    [("trip", k.gtfs_id, k.date) for k in keys],
                    "trips",
                    bad,
                )
                # A trip an error named, of the wrong shape or whose data
                # met a bug of the reading code (warned about as a
                # request's, _mav_bug): that one alone, the others answered.
                for err in bugs if results is not None else ():
                    self._mav_bug("trips", err)
                self._mav_hold([("trip", k.gtfs_id, k.date) for k in bad])
                if results is not None:
                    mono = self._monotonic()
                    for k, res in results.items():
                        ttl = self._mav_ttl(k, res, at, interval)
                        null_ttl = self._mav_null_ttl(("trip", k.gtfs_id, k.date), res is None)
                        if res is None:
                            ttl = null_ttl
                        stale = interval * MAV_STALE_INTERVALS if ttl == interval else 0
                        entry = _MavAnswer(mono + ttl, mono + ttl + stale, mono, at, res)
                        self._mav_cache[(k.gtfs_id, k.date)] = fetched[k] = entries[k] = entry
                        out[k] = (at, res)
                    if len(self._mav_cache) > MAX_MAV_ANSWERS:
                        # The least recently asked go first, down to three
                        # quarters (not one at a time): a board's are asked
                        # every few polls.
                        ranked = sorted(self._mav_cache, key=lambda c: self._mav_cache[c].asked)
                        for c in ranked[: len(ranked) - MAX_MAV_ANSWERS * 3 // 4]:
                            del self._mav_cache[c]
            for due in [*(w[2] for w in waiting), *held]:
                for k in due:
                    hit = self._mav_cache.get((k.gtfs_id, k.date))
                    if k not in out and hit is not None:
                        out[k] = (hit.at, hit.result)
                        entries[k] = hit
            if results is None and not out:
                return None
        got = await self._mav_vehicles({k: res for k, (_at, res) in out.items()}, deadline, ask=fetched.keys())
        for k, res in got.items():
            if res is out[k][1]:
                continue
            entry = entries[k]
            ck = (k.gtfs_id, k.date)
            if self._mav_cache.get(ck) is entry:
                self._mav_cache[ck] = entry._replace(result=res)
            out[k] = (entry.at, res)
        return out

    async def _mav_vehicles(
        self,
        results: dict[mavplusz.TripKey, mavplusz.TripResult | None],
        deadline: float | None,
        ask: Collection[mavplusz.TripKey] | None = None,
    ) -> dict[mavplusz.TripKey, mavplusz.TripResult | None]:
        """results with the vehicles of the trips mavplusz.needs_route_vehicles,
        from their routes' positions, outside _mav_lock (other cards' trip
        requests do not wait for them). A route another round is asking for
        right now is not asked again: this round waits for that request
        (_mav_vehicle_waits; VEHICLE_TIMEOUT at most, never past the round's
        deadline after VEHICLE_MARGIN). The other routes of the trips in ask
        (every trip of results by default; _mavplusz: the ones its trip
        request answered, not the cached ones) go in one request of its own,
        which other rounds wait for in turn. Every route answered gives its
        vehicles to every trip of results on it, cached ones too.

        Never at the delays' cost: results come back as they are, with no
        planner backoff and no outage logged, when the request is not made
        (no route fits mavplusz.RouteSizes' budget, the vehicles' own
        backoff or token share, too little of the round left) or fails (an
        error, an answer over VEHICLE_MAX_BYTES, VEHICLE_TIMEOUT). A failure
        is logged at debug level once until a request answers again."""
        wall = self._wall()
        needy = {k: res for k, res in results.items() if mavplusz.needs_route_vehicles(res, wall)}
        if not needy:
            return results
        timeout = VEHICLE_TIMEOUT
        if deadline is not None:
            timeout = min(timeout, deadline - asyncio.get_running_loop().time() - VEHICLE_MARGIN)
        wanted = dict.fromkeys(res.route for res in needy.values())
        theirs = {self._mav_vehicle_waits[r] for r in wanted if r in self._mav_vehicle_waits}
        mine = self._mav_vehicle_ask(
            [
                res.route for k, res in needy.items()
                if (ask is None or k in ask) and res.route not in self._mav_vehicle_waits
            ],
            timeout,
        )
        found: dict[str, list[dict[str, Any]]] = {}
        try:
            jobs = []
            if mine is not None:
                jobs.append(self._mav_vehicle_request(*mine, timeout))
            if theirs and timeout > 0:
                jobs.append(self._mav_vehicle_wait(theirs, timeout))
            for part in await asyncio.gather(*jobs):
                found.update(part)
        finally:
            if mine is not None and not mine[1].done():
                # Cancelled before its request ran (the request sets the
                # future when it is over): its token was never used.
                self._mav_vehicle_rate.refund()
                self._mav_vehicles_done(mine[1], {})
        positions = [vp for route in wanted for vp in found.get(route, ())]
        if not positions:
            return results
        try:
            got = mavplusz.add_vehicles(results, positions, wall)
        except mavplusz.PARSE_BUGS as err:
            # Never at the delays' cost, a bug of matching the vehicles
            # (mavplusz.parse_bug) either: said once, the trips go on.
            self._mav_bug("vehicles of the trips", err)
            return results
        return got

    def _mav_vehicle_ask(
        self, routes: list[str], timeout: float
    ) -> tuple[list[str], asyncio.Future[dict[str, list[dict[str, Any]]]]] | None:
        """The routes of a vehicle request this round makes, and the future
        other rounds wait for it by (in _mav_vehicle_waits from now on, so
        set before the caller awaits anything); its token taken (given back
        if the round is cancelled before the request runs). None when it is
        not made (see _mav_vehicles)."""
        routes = self._route_sizes.pick(routes)
        if not routes or self._monotonic() < self._vehicle_retry_at or timeout < VEHICLE_MIN_TIMEOUT:
            return None
        try:
            self._mav_vehicle_rate.take()
        except RealtimeRateLimited:
            return None
        fut: asyncio.Future[dict[str, list[dict[str, Any]]]] = asyncio.get_running_loop().create_future()
        for route in routes:
            self._mav_vehicle_waits[route] = fut
        return routes, fut

    async def _mav_vehicle_request(
        self, routes: list[str], fut: asyncio.Future[dict[str, list[dict[str, Any]]]], timeout: float
    ) -> dict[str, list[dict[str, Any]]]:
        """The positions per route of one vehicle request ({} when it
        fails), handed to the rounds waiting by fut as soon as it is in."""
        found: dict[str, list[dict[str, Any]]] = {}
        cut = asyncio.timeout(timeout)
        try:
            async with cut:
                doc = await mavplusz.fetch(
                    self._session, mavplusz.build_vehicle_query(routes), cap=mavplusz.VEHICLE_MAX_BYTES
                )
            parsed = mavplusz.parse_vehicles(doc, routes)
            sizes = mavplusz.answer_sizes(doc, routes)
            found = parsed
        except mavplusz.TooLarge as err:
            # Each route at least its share of the cap next time: the
            # request shrinks, a route over the cap alone is left out.
            self._route_sizes.asked(routes, too_large=True)
            self._vehicles_failed(err, backoff=False)
            return found
        except (aiohttp.ClientError, asyncio.TimeoutError, OSError, ValueError, *mavplusz.PARSE_BUGS) as err:
            # Timed out on a timeout the round's deadline cut short (less
            # than VEHICLE_TIMEOUT left): no sign of an outage, no backoff.
            short = cut.expired() and timeout < VEHICLE_TIMEOUT
            self._vehicles_failed(err or type(err).__name__, backoff=not short)
            if mavplusz.parse_bug(err):
                self._mav_bug("vehicles by route", err)
            return found
        finally:
            self._mav_vehicles_done(fut, found)
        self._route_sizes.asked(routes, sizes)
        if self._vehicles_down:
            self._vehicles_down = False
            _LOGGER.debug("Realtime source %s answers for vehicles by route again", mavplusz.URL)
        return found

    @staticmethod
    async def _mav_vehicle_wait(
        futs: set[asyncio.Future[dict[str, list[dict[str, Any]]]]], timeout: float
    ) -> dict[str, list[dict[str, Any]]]:
        """The positions per route of other rounds' vehicle requests, the
        ones in within timeout."""
        await asyncio.wait(futs, timeout=timeout)
        found: dict[str, list[dict[str, Any]]] = {}
        for fut in futs:
            if fut.done() and not fut.cancelled():
                found.update(fut.result())
        return found

    def _mav_vehicles_done(
        self, fut: asyncio.Future[dict[str, list[dict[str, Any]]]], found: dict[str, list[dict[str, Any]]]
    ) -> None:
        """A vehicle request is over: its routes may be asked again, and the
        rounds waiting for it get found (the first call's, once)."""
        for route in [r for r, f in self._mav_vehicle_waits.items() if f is fut]:
            del self._mav_vehicle_waits[route]
        if not fut.done():
            fut.set_result(found)

    def _vehicles_failed(self, err: Any, *, backoff: bool = True) -> None:
        if backoff:
            self._vehicle_retry_at = self._monotonic() + VEHICLE_FAIL_BACKOFF
        if not self._vehicles_down:
            self._vehicles_down = True
            _LOGGER.debug(
                "Realtime source %s gave no vehicles by route (%s); the delays are unaffected", mavplusz.URL, err
            )

    def _mav_null_ttl(self, key: tuple[str, str, str], null: bool) -> int:
        """How long the planner's answer for key (kind, id, date) is kept
        while it does not change: ROUTE_INTERVAL, but NULL_INTERVAL for a
        null that does not follow another."""
        mono = self._monotonic()
        last = self._mav_nulls.pop(key, None)
        if not null:
            return ROUTE_INTERVAL
        self._mav_nulls[key] = mono
        while len(self._mav_nulls) > MAX_MAV_ANSWERS:
            del self._mav_nulls[next(iter(self._mav_nulls))]
        return ROUTE_INTERVAL if last is not None and mono - last < 2 * ROUTE_INTERVAL else NULL_INTERVAL

    @staticmethod
    def _mav_ttl(k: mavplusz.TripKey, res: mavplusz.TripResult | None, at: float, interval: int) -> int:
        """How long the planner's answer for k is kept: interval, or
        ROUTE_INTERVAL for one that no longer changes. That is a trip it
        does not know or that has no call that day, a run without realtime
        data whose last call is longer ago than any delay, and a past day's
        run over for MAX_POSITION_AGE (_query_mavplusz's gone: last night's
        runs of every train asked by number are asked once in a while, not
        every minute all day)."""
        if res is None or res.ends is None:
            return ROUTE_INTERVAL
        if res.trip_update is None and res.ends + MAX_DELAY < at:
            return ROUTE_INTERVAL
        if k.date < mavplusz.service_date(None, at) and res.ends + MAX_POSITION_AGE < at:
            return ROUTE_INTERVAL
        return interval

    async def _source(self, cfg: FeedConfig, src: Source, now: float):
        tu, vp, trains = await asyncio.gather(
            self._feed(src.trip_updates, src.prefix, cfg.trip_updates_interval),
            self._feed(src.vehicle_positions, src.prefix, cfg.interval),
            self._trains(src) if "train" in cfg.match else _none(),
        )
        if "route_start" in cfg.match and src.vehicle_positions:
            known = self._routes.setdefault(src.vehicle_positions, {})
            # A stalled positions feed still names the routes right.
            _learn_routes(known, vp)
            _fill_routes(known, tu)
        return src, _fresh(tu, now), _fresh(vp, now), trains


async def _none() -> None:
    return None


def _planner_request(cfg: FeedConfig, req: dict[str, Any]) -> bool:
    """A request mavplusz.hu can answer: a trip id, a route + start or a
    train number, on a feed matching that way; or a route + start without
    a trip id on a route_name feed (an index without the feed's trip ids)."""
    return bool(
        ("trip" in cfg.match and req.get("trip_id"))
        or ("route_start" in cfg.match and req.get("route") and req.get("start") is not None)
        or ("train" in cfg.match and req.get("train"))
        or _by_name(cfg, req)
    )


def _by_name(cfg: FeedConfig, req: dict[str, Any]) -> bool:
    """A route + start request without a trip id on a route_name feed with
    a planner source that names its agencies: its trip is found on
    mavplusz.hu by the route's short name and the trip's first departure
    (_query_mavplusz). The jbb feeds cannot match it (their trips are
    known by trip_id only), so only the planner answers it."""
    return bool(
        "route_name" in cfg.match
        and not req.get("trip_id")
        and req.get("route")
        and req.get("start") is not None
        and any(src.mavplusz and src.agencies for src in cfg.sources)
    )


def _is_midnight(epoch: int) -> bool:
    """The first second of a day in Budapest."""
    at = datetime.fromtimestamp(epoch, mavplusz.BUDAPEST)
    return not (at.hour or at.minute or at.second)


def _train_number(train: str) -> str:
    """A card's train number as the static map keys it: leading zeros off."""
    return train.lstrip("0") or train


def _run_days(req: dict[str, Any], now: float) -> tuple[str, str]:
    """(day, the one before) in Budapest, YYYYMMDD: the runs a train request
    without a date can mean, the later first. The day is that of the row's
    scheduled departure (sched) when the request says it, else today."""
    day = datetime.fromtimestamp(req.get("sched") or now, mavplusz.BUDAPEST).date()
    return day.strftime("%Y%m%d"), (day - timedelta(days=1)).strftime("%Y%m%d")


def _knows(entry, req: dict[str, Any]) -> bool:
    """A loaded source's feed has the request's trip id (either form)."""
    src, tu, vp, _tr = entry
    raw = req.get("trip_id") or ""
    return any(tid in tu.trip_updates or tid in vp.vehicles for tid in (raw, _strip(raw, src.prefix)))


def _fresh(feed: Feed | None, now: float) -> Feed | None:
    """The feed, or None when its header says it is MAX_FEED_AGE old."""
    if feed is None or not feed.timestamp or now - feed.timestamp <= MAX_FEED_AGE:
        return feed
    return None


# --------------------------------------------------------------------------
# Matching a card's trip to the feed's.


def _route_key(trip_id: str) -> str:
    """The pattern part of an OTP city trip id, else the whole id."""
    m = _PATTERN_IN_TRIP_ID.match(trip_id)
    return m.group(1) if m else trip_id


def _route_of(known: dict[str, str], trip_id: str) -> str:
    return known.get(_route_key(trip_id), "")


def _learn_routes(known: dict[str, str], vp: Feed | None) -> None:
    """Remember each vehicle's route by its trip id's pattern. The OTP city
    feeds name the route only in the vehicle's descriptor, so a trip update
    takes it from here while the positions feed is down, or for a trip
    whose own vehicle was never seen. A pattern seen on two routes is ""
    from then on: neither."""
    if vp is None:
        return
    if len(known) > MAX_ROUTE_KEYS:
        known.clear()
    for tid, v in vp.vehicles.items():
        if not v.route_id:
            continue
        key = _route_key(tid)
        known[key] = v.route_id if known.get(key, v.route_id) == v.route_id else ""


def _fill_routes(known: dict[str, str], tu: Feed | None) -> None:
    """The remembered route of each trip update that names none.

    Filled in on the cached copy: a pattern that becomes "" later keeps
    its route on the trips filled before until the trip updates are fetched
    again, at most trip_updates_interval on, and a vehicle's own route wins
    in _find_trip anyway. Not worth keeping a second, unfilled copy for:
    no pattern was on two routes when this was written (_PATTERN_IN_TRIP_ID)."""
    if tu is None or not known:
        return
    for t in [*tu.trip_updates.values(), *tu.trip_days.values()]:
        if not t.route_id:
            t.route_id = _route_of(known, t.trip_id)
            t.route_learned = bool(t.route_id)


def _start_minutes(trip_id: str) -> int | None:
    m = _START_IN_TRIP_ID.match(trip_id)
    if not m:
        return None
    return int(m.group(1)) * 60 + int(m.group(2))


def _stop_hit(rt_stop: str, wanted: str) -> bool:
    """A feed stop is the card's stop, or one of its platforms (hkir_334172_2
    of hkir_334172; 005501289_4 of station 005501289)."""
    return bool(wanted) and (rt_stop == wanted or rt_stop.startswith(wanted + "_"))


def _has_stop(tu: TripUpdate | None, stops: list[str]) -> bool:
    if tu is None or not stops:
        return False
    return any(_stop_hit(u.stop_id, s) for u in tu.stops for s in stops)


def _calls_elsewhere(tu: TripUpdate | None, stops: list[str]) -> bool:
    """The trip calls at none of the card's stops, though its update names
    stops the card's way (SP1826): it is another trip, the one from the
    line's other end at that minute. A feed with stop ids of its own
    (Miskolc: SP375 for the card's 638590) or no calls cannot tell."""
    if tu is None or not stops or _has_stop(tu, stops):
        return False
    kinds = {_STOP_KIND.match(s).group() for s in stops}
    return any(u.stop_id and _STOP_KIND.match(u.stop_id).group() in kinds for u in tu.stops)


def _feed_stops(loaded, tid: str, tu: TripUpdate | None, req: dict[str, Any]) -> list[str]:
    """The request's stops, by the feed's own ids where it names none of the
    card's (Debrecen: SP… in the static feed, ST… in the live ones). Only for
    the card's very trip (its trip_id) when the feed has as many calls of it
    as the card's index (calls): stops[0] is then the feed's call number
    first, and the others follow it."""
    stops = req.get("stops") or []
    first, calls = req.get("first"), req.get("calls")
    if tu is None or not stops or first is None or calls is None or _has_stop(tu, stops):
        return stops
    raw = str(req.get("trip_id") or "")
    if not raw or tid not in (raw, *(_strip(raw, entry[0].prefix) for entry in loaded)):
        return stops
    own = [u.stop_id for u in tu.stops[int(first):int(first) + len(stops)]]
    if len(tu.stops) != int(calls) or len(own) != len(stops) or not all(own):
        return stops
    return own


def _runs_card_stops(tu: TripUpdate | None, req: dict[str, Any]) -> bool:
    """A route_name candidate runs the card's way: it calls at the card's
    boarding stop (stops[from]) and, when the card names its destination
    (stops[to]), there after it. Both ends of Székesfehérvár line 44 start
    at 11:45 and call at Csapó utca, each at a platform of its own
    (hkir_665988_1, _2): the trip of the card's way had no realtime data
    on 2026-11-27, and the other one, calling there too, took its delay.
    A trip with no calls to tell is none."""
    stops = req.get("stops") or []
    if tu is None or not stops:
        return False
    frm = int(req.get("from") or 0)
    if not 0 <= frm < len(stops):
        frm = 0
    ups = tu.stops
    board = [k for k, u in enumerate(ups) if _stop_hit(u.stop_id, stops[frm])]
    if not board:
        return False
    to = req.get("to")
    if to is None or not frm < int(to) < len(stops):
        return True
    dest = stops[int(to)]
    return any(_stop_hit(u.stop_id, dest) for u in ups[board[0] + 1:])


def _same_answer(a: TripUpdate, b: TripUpdate, req: dict[str, Any]) -> bool:
    """Two trips give the card the same answer: at its boarding and its
    destination stop (from, to) the same relationship, and delays and
    times SAME_PREDICTION apart at most (a value one of them lacks is a
    difference). False for a request with neither."""
    stops = req.get("stops") or []
    repeat = frozenset(int(i) for i in req.get("repeat") or ())
    points = [(int(req[k]), k == "to") for k in ("from", "to") if req.get(k) is not None]
    if not points or a.relationship != b.relationship:
        return False
    for index, arriving in points:
        x, y = _at_stop(a, stops, index, arriving, repeat), _at_stop(b, stops, index, arriving, repeat)
        if x[2] != y[2]:
            return False
        for va, vb in zip(x[:2], y[:2]):
            if (va is None) != (vb is None) or (va is not None and abs(va - vb) > SAME_PREDICTION):
                return False
    return True


def _pick(
    cands: list[tuple[str, TripUpdate | None, Vehicle | None]],
    stops: list[str],
    strict: bool = False,
    req: dict[str, Any] | None = None,
):
    """The one candidate, or the one of several calling at the card's
    stops. strict: a trip not among cands may be the card's (the planner
    listed two at that minute), so even a single one must call there.

    Several calling there that give req the same answer are one train
    listed twice (741 on 2026-11-18: an UPDATED and a MODIFIED trip of the
    same calls and delays): the one with a vehicle, else the first by trip
    id. Ones that differ are no answer."""
    if len(cands) > 1 or strict:
        with_stop = [c for c in cands if _has_stop(c[1], stops)]
        if with_stop or strict:
            cands = with_stop
        if req is not None and len(with_stop) > 1 and all(
            _same_answer(a[1], b[1], req) for n, a in enumerate(with_stop) for b in with_stop[n + 1:]
        ):
            cands = [min(with_stop, key=lambda c: (c[2] is None, c[0]))]
    return cands[0] if len(cands) == 1 else None


def _find_trip(cfg: FeedConfig, loaded, req: dict[str, Any], now: float, strict: bool = False):
    """(trip id, TripUpdate, Vehicle) of the request's trip, or None;
    strict as in _pick, for a route + start."""
    wanted_date = req.get("date") or ""
    stops = req.get("stops") or []
    resolved = req.get(RESOLVED) or ()
    if resolved:
        # A route_name request: the planner's trips of its route starting
        # at its minute (_query_mavplusz), each one calling at the card's
        # stops in the card's order (_runs_card_stops), told apart by them.
        cands = []
        for src, tu, vp, _tr in loaded:
            for gid in resolved:
                for tid in dict.fromkeys((gid, _strip(gid, src.prefix))):
                    t = tu.trip_update(tid, wanted_date) if tu else None
                    v = vp.vehicle(tid, wanted_date) if vp else None
                    if t or v:
                        if not stops or _runs_card_stops(t, req):
                            cands.append((tid, t, v))
                        break
        hit = _pick(sorted(cands, key=lambda c: c[0]), stops, strict, req)
        if hit:
            return hit
    if "trip" in cfg.match and req.get("trip_id"):
        raw = req["trip_id"]
        for src, tu, vp, _tr in loaded:
            for tid in dict.fromkeys((raw, _strip(raw, src.prefix))):
                t = tu.trip_update(tid, wanted_date) if tu else None
                v = vp.vehicle(tid, wanted_date) if vp else None
                if t or v:
                    return tid, t, v
    if "route_start" in cfg.match and req.get("route") and req.get("start") is not None:
        route = req["route"]
        start = int(req["start"]) % 1440
        cands = []
        for _src, tu, vp, _tr in loaded:
            ids = set(tu.trip_updates if tu else ()) | set(vp.vehicles if vp else ())
            for tid in ids:
                t = tu.trip_update(tid, wanted_date) if tu else None
                v = vp.vehicle(tid, wanted_date) if vp else None
                rid = (v.route_id if v else "") or (t.route_id if t else "")
                sm = _start_minutes(tid)
                if rid == route and sm is not None and sm % 1440 == start:
                    cands.append((tid, t, v))
        hit = _pick(sorted(cands, key=lambda c: c[0]), stops, strict, req)
        # The only one in the feeds may still be the other way's (the
        # planner not asked, or down: nothing says there are two).
        if hit and not _calls_elsewhere(hit[1], stops):
            return hit
    if "train" in cfg.match and req.get("train"):
        number = _train_number(req["train"])
        # Without a date: today's run, or last night's still on its way (of
        # the day the row's sched is on, when it has one), never another
        # day's of the same trip id.
        days = (wanted_date,) if wanted_date else _run_days(req, now)
        others = req.get(OTHER_RUNS) or ()
        sched = None if wanted_date else req.get("sched") or req.get(ALERT_SCHED)
        cands = []
        for _src, tu, vp, trains in loaded:
            for tid in (trains or {}).get(number, ()):
                # One day's run from both feeds: today's update and last
                # night's vehicle are two trains.
                for d in days:
                    # Nor a run whose timetable has no call at the row's
                    # sched: with the planner down (or off) last night's
                    # train on its way is not tonight's canceled one.
                    if (tid, d) in others or _off_hours(trains, tid, d, sched):
                        continue
                    t = tu.trip_update(tid, d) if tu else None
                    v = vp.vehicle(tid, d) if vp else None
                    if t or v:
                        cands.append((tid, t, v))
                        break
        hit = _pick(sorted(cands, key=lambda c: c[0]), stops, req=req)
        if hit:
            return hit
    return None


def _plausible(delay: int | None) -> int | None:
    if delay is None or not MIN_DELAY <= delay <= MAX_DELAY:
        return None
    return int(delay)


def _near(when: int | None, now: float) -> int | None:
    """A predicted epoch within MAX_TIME_SKEW of now, else None."""
    if when is None or not -MAX_TIME_SKEW <= when - now <= MAX_TIME_SKEW:
        return None
    return int(when)


def _consume(task: asyncio.Future[Any]) -> None:
    """Reads a background fetch's outcome, so a failure of one no answer
    waited for is not logged as never retrieved."""
    if not task.cancelled():
        task.exception()


def _with_alerts(loaded, extra) -> list:
    """The loaded sources with the alerts of their own alerts feeds
    (_alerts, one list or None per entry) added to their trip updates' (or
    positions'), on copies: the cached feeds stay as decoded. A source
    whose feeds both failed carries them alone."""
    out = []
    for entry, alerts in zip(loaded, extra):
        if not alerts:
            out.append(entry)
            continue
        src, tu, vp, trains = entry
        if tu is not None:
            tu = replace(tu, alerts=[*tu.alerts, *alerts])
        elif vp is not None:
            vp = replace(vp, alerts=[*vp.alerts, *alerts])
        else:
            tu = Feed(alerts=list(alerts))
        out.append((src, tu, vp, trains))
    return out


def _partial(loaded, alerts_missing: bool = False) -> bool:
    """A feed of a loaded source failed or went stale while another
    answered: its alerts are missing from this answer, not withdrawn.
    alerts_missing: a source's own alerts feed did (_alerts gave None)."""
    return alerts_missing or any(
        (src.trip_updates and tu is None) or (src.vehicle_positions and vp is None)
        for src, tu, vp, _t in loaded
    )


def _with_partial(answer: dict[str, Any], loaded, alerts_missing: bool = False) -> dict[str, Any]:
    """partial: True when _partial (a card keeps the realtime alerts it
    has and adds this answer's, rather than replacing them)."""
    if _partial(loaded, alerts_missing):
        answer["partial"] = True
    return answer


def _updated(loaded, now: float) -> int | None:
    """The newest timestamp of the feeds answering, but for one further
    ahead of now than MAX_TIME_SKEW (_fresh only drops the old ones)."""
    stamps = [
        f.timestamp for _s, tu, vp, _t in loaded for f in (tu, vp)
        if f is not None and f.timestamp and f.timestamp - now <= MAX_TIME_SKEW
    ]
    return max(stamps) if stamps else None


def _match_stops(
    tu: TripUpdate, stops: list[str], upto: int, repeat: frozenset[int] = frozenset()
) -> list[list[StopUpdate]]:
    """The updates of each of stops[: upto + 1], in trip order: one, or one
    per stand where the trip calls at several of the station in a row (a
    Volán coach sets down at hkir_X_99 and takes on at hkir_X_5; the card's
    index has them as one call), none when the feed has none.

    A stop the trip calls at once (not in repeat, the card's indices of the
    stops its trip calls at more than once) with one update is certain: it
    sets the order wherever its update is. Any other stop takes its first
    update after the previous stop's (a loop's later call its own update),
    or its first one when there is none after it (a feed that dropped the
    calls already served)."""
    ups = tu.stops
    out: list[list[StopUpdate]] = []
    pos = 0
    for i, s in enumerate(stops[: upto + 1]):
        calls = [k for k, u in enumerate(ups) if _stop_hit(u.stop_id, s)]
        if not calls:
            out.append([])
            continue
        if len(calls) == 1 and i not in repeat:
            k, ahead = calls[0], True
        else:
            k = next((c for c in calls if c >= pos), None)
            ahead = k is not None
            if k is None:
                k = calls[0]
        end = k + 1
        # A platform the card has as its next stop (a far one, split off its
        # station by the index) is no stand of this one; nor is the same
        # stand again, for a loop whose stops between the feed leaves out.
        after = stops[i + 1] if i + 1 < len(stops) else ""
        while end in calls and not _stop_hit(ups[end].stop_id, after) and not (
            i in repeat and ups[end].stop_id == ups[end - 1].stop_id
        ):
            end += 1
        if ahead:
            pos = end
        out.append(ups[k:end])
    return out


def _at_stop(
    tu: TripUpdate, stops: list[str], index: int, arriving: bool, repeat: frozenset[int] = frozenset()
) -> tuple[int | None, int | None, int | None]:
    """(delay, predicted epoch, relationship) at stops[index]: its own
    update, else the nearest earlier one's delay, the one it left with
    (GTFS-RT delays propagate down the trip). Of a station's several
    stands (_match_stops) its own is the last, where the trip leaves from, or the first when arriving, as in
    the card's index (gtfs_compact._trip_calls). The feeds do not say which
    stands take on; in the Volán timetable no call that can be boarded has
    a set-down-only stand after the boarding one. SKIPPED stops are passed over, but a SKIPPED update of
    the stop itself is relationship 1 (the vehicle passes it by); a NO_DATA
    update, its own or the one it would take the delay from, is
    relationship 2. Neither has a delay. 0 when a delay or time was found."""
    if not 0 <= index < len(stops):
        return None, None, None
    by_stop = _match_stops(tu, stops, index, repeat)
    if arriving:
        by_stop[index] = by_stop[index][:1]
    own = by_stop[index][-1] if by_stop[index] else None
    if own is not None and own.relationship == 1:
        return None, None, 1
    for u in reversed([u for updates in by_stop for u in updates]):
        if u.relationship == 1:
            continue
        if u.relationship == 2:
            return None, None, 2
        first, second = ((u.arr_delay, u.dep_delay) if arriving and u is own else (u.dep_delay, u.arr_delay))
        raw = first if first is not None else second
        delay = _plausible(raw)
        when = None
        if u is own and (raw is None or delay is not None):
            # The predicted time, unless its delay was a glitch.
            when = (u.arr_time if arriving else u.dep_time) or (u.dep_time if arriving else u.arr_time)
        if delay is None and when is None:
            continue
        return delay, when, 0
    return None, None, None


def _current_delay(tu: TripUpdate, vehicle: Vehicle | None) -> int | None:
    """The trip's delay where the vehicle is now, for a feed whose stop ids
    are not the card's (Miskolc): its current stop's update, else the
    trip-level delay, else the first update's."""
    if vehicle is not None and vehicle.stop_id:
        for u in tu.stops:
            if u.stop_id == vehicle.stop_id and u.relationship == 0:
                d = _plausible(u.dep_delay if u.dep_delay is not None else u.arr_delay)
                if d is not None:
                    return d
    if tu.delay is not None:
        return _plausible(tu.delay)
    for u in tu.stops:
        if u.relationship == 0:
            d = _plausible(u.dep_delay if u.dep_delay is not None else u.arr_delay)
            if d is not None:
                return d
    return None


def _vehicle_json(v: Vehicle | None, now: float) -> dict[str, Any] | None:
    if v is None:
        return None
    if v.timestamp and not -MAX_POSITION_AHEAD <= now - v.timestamp <= MAX_POSITION_AGE:
        # Too old to be where it is, or stamped ahead of now (a far
        # future one would never grow old).
        return None
    return {
        "lat": round(v.lat, 6),
        "lon": round(v.lon, 6),
        "bearing": round(v.bearing, 1) if v.bearing is not None else None,
        "speed": round(v.speed, 1) if v.speed is not None else None,
        "timestamp": v.timestamp,
        "stop_id": v.stop_id,
        "status": v.status,
    }


def _request_routes(cfg: FeedConfig, loaded, req: dict[str, Any]) -> list[str]:
    """The feed route ids a request's route may be, for its alerts when the
    feeds say nothing of its trip: the card's route as the index has it
    and without each source's prefix (the feeds' alerts are stripped), and
    the one the planner gave for its trip_id (ROUTES). A route_name
    request's route is a short name, no route id: the ids the planner
    found it on (ROUTES), else none (a name matched as an id would take
    another route's alerts)."""
    found = [_strip(str(g), entry[0].prefix) for g in req.get(ROUTES) or () for entry in loaded]
    raw = str(req.get("route") or "")
    if raw and not _by_name(cfg, req):
        found = [raw, *(_strip(raw, entry[0].prefix) for entry in loaded), *found]
    return list(dict.fromkeys(found))


def _split_sched(req: dict[str, Any], now: float) -> dict[str, Any]:
    """A train request whose sched is today from NIGHT_END_MIN on, with the
    sched kept apart: a night train still on its way is not tonight's
    canceled one, by the planner's answers (other_runs) or for its alerts
    (_train_run). Its live data is matched as without a sched otherwise,
    today's run first: a run of last night missing among the planner's
    answers then sends no daytime train to the feeds."""
    if not req.get("train") or req.get("date") or not req.get("sched"):
        return req
    at = datetime.fromtimestamp(req["sched"], mavplusz.BUDAPEST)
    if at.hour * 60 + at.minute < NIGHT_END_MIN or at.date() != datetime.fromtimestamp(now, mavplusz.BUDAPEST).date():
        return req
    out = {k: v for k, v in req.items() if k != "sched"}
    out[ALERT_SCHED] = req["sched"]
    return out


def _day_base(day: str) -> float:
    """What a GTFS time of the service day (YYYYMMDD) counts from: noon less
    twelve hours."""
    noon = datetime.strptime(day, "%Y%m%d").replace(hour=12, tzinfo=mavplusz.BUDAPEST)
    return noon.timestamp() - 12 * 3600


def _off_hours(trains: TrainMap, tid: str, day: str, sched: float | None) -> bool:
    """Whether the static feed's hours say the day's run of the trip has no
    call at sched (epoch seconds), its delay allowed for: a sched may be the
    predicted time (a row without one). False when either is not known."""
    if not sched or tid not in trains.times or not mavplusz.valid_date(day):
        return False
    base = _day_base(day)
    first, last = trains.times[tid]
    return not base + first + MIN_DELAY <= sched <= base + last + MAX_DELAY


def _found_day(loaded, req: dict[str, Any], tid: str, now: float) -> str:
    """The service day of a train's run found in feeds that do not date it:
    the request's, else the only one of _run_days left by the planner, the
    calendar and the hours at the row's sched; "" when several are."""
    if req.get("date"):
        return req["date"]
    others = req.get(OTHER_RUNS) or ()
    sched = req.get("sched") or req.get(ALERT_SCHED)
    maps = [trains for *_feeds, trains in loaded if trains]
    days = [
        day for day in dict.fromkeys(_run_days(req, now))
        if (tid, day) not in others
        and not any(trains.runs(tid, day) is False or _off_hours(trains, tid, day, sched) for trains in maps)
    ]
    return days[0] if len(days) == 1 else ""


def _found_run(loaded, tid: str, day: str, now: float) -> tuple[float, float] | None:
    """(start of the service day and end) of a train's run the feeds have
    live data of, for its alerts, as _train_run's; None for a day not said.
    It is not over yet, whether or not the static feed's hours are known."""
    if not mavplusz.valid_date(day):
        return None
    start = datetime.strptime(day, "%Y%m%d").replace(tzinfo=mavplusz.BUDAPEST)
    ends = [(start + timedelta(days=1)).timestamp(), now + 1]
    for *_feeds, trains in loaded:
        if trains and tid in trains.times:
            ends.append(_day_base(day) + trains.times[tid][1] + MAX_DELAY)
    return start.timestamp(), max(ends)


def _train_run(
    loaded, req: dict[str, Any], now: float
) -> tuple[list[str], tuple[float, float] | None]:
    """(trip ids, start of the service day and end) of the run a train
    request without live data means, for its alerts (MÁV's name trips
    only): the trips of its number the static calendar does not say are off
    that day. A number has several that run on one day (714 on 2026-12-27:
    an InterCity and a gyorsvonat trip of the same calls), all one train.
    The days as in _find_trip, the later one any of them runs on, at the
    row's sched when it has one: the static feed's hours tell last night's
    run from tonight's without the planner. The end is the day's, or the
    run's (its longest delay allowed for) when that is later. It keeps
    today's "does not run" off tomorrow's run of the same trip id."""
    number = _train_number(req["train"])
    others = req.get(OTHER_RUNS) or ()
    sched = None if req.get("date") else req.get("sched") or req.get(ALERT_SCHED)
    for day in (req["date"],) if req.get("date") else _run_days(req, now):
        if not mavplusz.valid_date(day):
            continue
        start = datetime.strptime(day, "%Y%m%d").replace(tzinfo=mavplusz.BUDAPEST)
        end = (start + timedelta(days=1)).timestamp()
        tids: dict[str, None] = {}
        for *_feeds, trains in loaded:
            for tid in (trains or {}).get(number, ()):
                if (tid, day) in others or trains.runs(tid, day) is False or _off_hours(trains, tid, day, sched):
                    continue
                if tid in trains.times:
                    end = max(end, _day_base(day) + trains.times[tid][1] + MAX_DELAY)
                tids[tid] = None
        if tids:
            return list(tids), (start.timestamp(), end)
    return [], None


def _answer(
    cfg: FeedConfig, loaded, req: dict[str, Any], now: float, *, strict: bool = False
) -> dict[str, Any] | None:
    found = _find_trip(cfg, loaded, req, now, strict)
    # The stops before the boarding one are sent for the delays alone: an
    # alert about one of them is not about the ride.
    req_stops = req.get("stops") or []
    ride = max(0, int(req.get("from") or 0))
    if found is None:
        # No live word on the trip: still the alerts about it, its route or
        # the card's stops (a scheduled departure the feed says nothing of).
        raw = str(req.get("trip_id") or "")
        tids = [raw] + [_strip(raw, entry[0].prefix) for entry in loaded] if raw else []
        day = None
        if not raw and "train" in cfg.match and req.get("train"):
            tids, day = _train_run(loaded, req, now)
        alerts = trip_alerts(loaded, tids, _request_routes(cfg, loaded, req), req_stops[ride:], now, day)
        if not alerts:
            return None
        # alerts_only: nothing else is known, so a card keeps what it had.
        return {"trip_id": raw, "alerts_only": True, "alerts": alerts}
    tid, tu, vp = found
    stops = _feed_stops(loaded, tid, tu, req)
    src = req.get("from")
    dst = req.get("to")
    delay = when = dest_delay = dest_when = board_rel = dest_rel = None
    approx = False
    # TripDescriptor CANCELED (3) or DELETED (7): the trip does not run.
    canceled = bool(tu and tu.relationship in (3, 7))
    vehicle = _vehicle_json(vp, now)
    if tu is not None and not canceled:
        repeat = frozenset(int(i) for i in req.get("repeat") or ())
        if src is not None:
            delay, when, board_rel = _at_stop(tu, stops, int(src), False, repeat)
        if dst is not None:
            dest_delay, dest_when, dest_rel = _at_stop(tu, stops, int(dst), True, repeat)
        when, dest_when = _near(when, now), _near(dest_when, now)
        # A trip matched on a learned route has no vehicle naming it here
        # (the positions feed is down, stale, or without it). Its updates
        # then say nothing of where it is: mvkzrt keeps the stops already
        # served at delay 0, so the first one is an on-time it never said.
        unplaced = tu.route_learned and vehicle is None and not (vp and vp.route_id)
        if delay is None and when is None and board_rel is None and not unplaced:
            # No update at or before the boarding stop the card knows (a
            # feed with other stop ids, or a sparse one): the delay where
            # the vehicle is now, marked approximate. Not when the feed
            # said it skips the stop or has no prediction there.
            delay = _current_delay(tu, vp if vehicle is not None else None)
            approx = delay is not None
    skipped = board_rel == 1 or dest_rel == 1
    route_id = (vp.route_id if vp else "") or (tu.route_id if tu else "")
    # An alert may name a stop by the timetable's id or the feed's own.
    alert_stops = [*req_stops[ride:], *stops[ride:]]
    # A train's are those of the run found: the coming night's "does not run"
    # is not about last night's, still on its way.
    run = None
    if "train" in cfg.match and req.get("train"):
        day = (tu.start_date if tu else "") or (vp.start_date if vp else "") or _found_day(loaded, req, tid, now)
        run = _found_run(loaded, tid, day, now)
    alerts = trip_alerts(loaded, tid, route_id or _request_routes(cfg, loaded, req), alert_stops, now, run)
    if (
        delay is None and when is None and dest_delay is None and dest_when is None
        and vehicle is None and not canceled and not skipped and not alerts
    ):
        return None
    answer = {
        "trip_id": tid,
        "delay": delay,
        "time": when,
        "dest_delay": dest_delay,
        "dest_time": dest_when,
        "approx": approx,
        "canceled": canceled,
        "skipped": skipped,
        "vehicle": vehicle,
    }
    if alerts:
        answer["alerts"] = alerts
    return answer
