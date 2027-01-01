"""Departure boards of the Volán, city and MÁV cards from mavplusz.hu.

mavplusz.hu, MÁV's OpenTripPlanner 2 (mavplusz.py), carries the Volán
coaches and the Volánbusz town networks (feed "hkir"), MÁV and GYSEV ("1")
and the city networks of Pécs, Szeged, Szombathely, Debrecen, Miskolc
("mvkzrt"), Veszprém ("VBUSZ"), Paks, Kaposvár, Tatabánya, Kecskemét, the
Bahart ferries and the Zugligeti Libegő ("BKK"), with their realtime
updates. The cards ask it first for their departure board
(services: planner_board); the shipped GTFS indexes and ELVIRA are what a
card reads when this cannot answer (docs/realtime.md "Departure boards from
mavplusz.hu"). The operators FEEDS does not name (Dombóvár, Budaörs, the
Kecskemét narrow-gauge railway, the Sikló and the small ferries among them)
are not in the planner: planner_no_feed, and the card stays on its index.

The planner's stop ids are not the index's: Volán stop hkir_665908 is the
poles hkir:hkir_665908_1 to _22 of station hkir:hkir_665908, Pécs stop pecs:27907 is pecs:27907,
Veszprém's veszprem:SP1638 is VBUSZ:SP1638, but Miskolc's Népkert
(miskolc:638644) is mvkzrt:SP283 and Szeged's stops have new numbers. So a
card's stop is looked up by where it is (stopsByRadius around the index
stop's coordinates), the planner's stops of the card's feed kept that carry
the index stop's id (as above) or its name ("Pécs, Árkád" for the city
index's "Árkád"), a city stop's poles the planner names otherwise too
(COVERED_M), and the answer kept for RESOLVE_TTL. A MÁV station is
"1:" and its nine-digit code, a station to the planner whose board holds its
platforms' departures. No lookup of a card's stop without coordinates but by
id: the name alone names a stop in eleven towns. A next departure sensor's
stops (departure.py) are names alone, typed as the planner names them
(by_name): looked up with stops(name:), only the stops of exactly that name
kept (a city feed's without its town too), a MÁV station's too.

Only what a card shows is asked: no feed, no stop list and no stop the card
does not name; a lookup only when a card renders, never in the background.
One request then asks the board of every stop of the origin (stop(id) with
stoptimesWithoutPatterns, as mavplusz_board's) for the card's horizon, its
row cap a pattern, and,
with a destination, its stops' calls over the horizon and the longest ride
(arrivals too: a terminus lists them only with omitNonPickups false): a
departure is kept only when its trip (and service day) calls at the
destination after it, and the ride time is the timetable's from one to the
other. The times do not say which call is first when both are in one minute:
that is asked once for a line, headsign and pole (build_order_query) and kept
RESOLVE_TTL; a loop line's trip that calls there again later rides to that
call when the first is before its departure. The ids go in as variables, never into the query text. Rows past the
card's cap, gone or not of its route filter are left out of the answer. The
answer is kept BOARD_TTL for every card asking the same stops, destination,
horizon and cap.

The planner is asked through the integration's one limiter
(mavplusz.PlannerLimiter, the boards' share of it, BOARD_RATE; over it the
boards take turns, _Turns, and a board's last answer stands in for
BOARD_STALE) and only while the "Live data from MÁV's planner" option is on. Every
reason it cannot answer is a code (responses.py PLANNER_*), never an
exception. No Home Assistant imports: tests/test_planner_board.py runs it
bare.
"""
from __future__ import annotations

import asyncio
from collections.abc import Callable, Mapping, Sequence
from functools import partial
from html import unescape
import json
import logging
import math
import re
import time
from typing import Any, NamedTuple
import unicodedata

import aiohttp

from . import futar, mavplusz, mavplusz_board, upstream
from .cache import CallLater, SharedTTLCache, TaskFactory, wait_shared
from .responses import (
    PLANNER_NO_FEED,
    PLANNER_NO_STOP,
    PLANNER_NO_TRIP,
    PLANNER_RATE_LIMITED,
    PLANNER_UNAVAILABLE,
    error_answer,
)

_LOGGER = logging.getLogger(__name__)

USER_AGENT = (
    "Hungarian-transport/1.0 (Home Assistant integration; departure boards; "
    "+https://github.com/bator/hungarian-transport)"
)
# The card's operator (the index's feed id: volan, a city index operator,
# mav) -> the planner's feed. Every Volánbusz town network of the city
# index (volan-…) is the Volán feed's. Checked against the planner's
# feeds { feedId agencies } on 2026-12-06.
FEEDS: dict[str, str] = {
    "volan": "hkir",
    "miskolc": "mvkzrt",
    "pecs": "pecs",
    "szeged": "szeged",
    "szombathely": "szombathely",
    "veszprem": "VBUSZ",
    "paks": "paks",
    "kaposvar": "kaposvar",
    "tatabanya": "tatabanya",
    "debrecen": "debrecen",
    "kecskemet": "kecskemet",
    "bahart": "bahart",
    "budapest-libego": "BKK",
    "mav": "1",
    "gysev": "1",
}
VOLAN_TOWN_PREFIX = "volan-"
# The realtime feeds' aliases (realtime_feeds.json).
ALIASES = {"dkv": "debrecen", "volan-helykozi": "volan"}
HKIR = "hkir"
MAV = "1"
# A card's stop: so many index stops and coordinates at most (a city stop's
# same-named poles), the planner's stops found within RESOLVE_RADIUS metres
# of them, at most MAX_PLANNER_STOPS of those (nearest first; a Volán bus
# station has 22 poles).
MAX_CARD_STOPS = 8
RESOLVE_RADIUS = 150
RESOLVE_FIRST = 100
MAX_PLANNER_STOPS = 24
# A city's planner may name one pole of a stop otherwise ("Debrecen, Honvéd
# utca, busz" beside the tram's "Debrecen, Honvéd utca", "Miskolc, LÁEV"
# for the index's "LÁEV (kisvasút)") under an id that is not the index's.
# So at a card's point with none of the stops found within COVERED_M metres
# a stop within SAME_SPOT_M is the card's whatever its name, and at one with
# none within RESOLVE_RADIUS also a stop of its name and a qualifier. No more:
# 24 m from Debrecen's Szalók utca is Tizedes utca, the other direction's
# stop, and "Vámospércsi út, forduló" is not the Vámospércsi út beside it
# (the distances are the planner's, on foot; looked up on 2026-12-27).
COVERED_M = 40
SAME_SPOT_M = 15
# A lookup is kept this long (stops move with the timetable only); one that
# found nothing this long, so a stop the planner lacks is not asked about
# on every poll.
RESOLVE_TTL = 12 * 3600
UNRESOLVED_TTL = 30 * 60
# But a stop the planner had before is asked about again after this long, for
# UNRESOLVED_TTL from when it went: a planner reloading its timetable knows
# none of its stops for a minute or two.
LOST_TTL = 2 * 60
MAX_RESOLVED = 1024
# A board is asked at most this often for the same stops, destination and
# horizon, whatever the number of cards and browsers: a card polls every 45 s
# by default, 20 s at the earliest (src/config.js).
BOARD_TTL = 30
MAX_BOARDS = 256
# Over the boards' share of the rate limit a board's last answer of so long
# ago stands in, as FUTÁR's does in a browser (src/lib/futar.js), and for so
# long a refused request keeps its place before those answered since (_Turns).
BOARD_STALE = 180
MAX_TURNS = 1024
# The card's row cap (src/config.js maxDepartureRows: 12 to 40, 80 over
# eight hours) is the departures asked per pattern (OTP counts them per
# pattern and per stop): one line alone may fill the card, more than that
# it never shows.
MIN_LIMIT = 1
MAX_LIMIT = 80
DEFAULT_LIMIT = 40
# A destination's calls are asked over the horizon and DEST_EXTRA_MIN more
# (the longest ride a card lists: Keleti to Szolnok by the TOKAJ InterCity's
# loop through Debrecen is 294 minutes), twice the row cap a pattern (and
# DEST_CALLS_PER_PATTERN at most): its first calls are trips that left the
# origin before the board starts. A trip of the origin's board whose call
# there is not among them is not listed: one of the densest lines' last
# trips over the widest horizon.
DEST_EXTRA_MIN = 300
DEST_CALLS_PER_PATTERN = 100
# Routes a card lists at most (its saved route filter).
MAX_ROUTES = 32
# The board starts this long before now (or the card's start): a departure
# a minute late still shows on the card (src/config.js DEPARTURE_GRACE_SEC).
START_BACK = 120
MIN_MINUTES = 15
MAX_MINUTES = 480
# The city feeds' times are whole minutes: a ride to the very next stop may
# arrive in the minute it leaves. Such a trip is taken for one riding there
# (not one that called there just before) when another trip of its line and
# headsign from its pole arrives within this long after leaving (_onward),
# else by the calling order of one such trip (build_order_query): of so many
# trips a request at most, the soonest first (a call is 100 to 140 bytes).
NEXT_STOP_SEC = 120
MAX_ORDER_TRIPS = 16
MAX_ORDERS = 1024
# An answer of the planner: a board stop time is some 450 bytes, a
# destination's call some 150 (Székesfehérvár to Veszprém, both bus
# stations, 90 minutes and 36 rows, 2026-12-06: some 80 kB).
BOARD_MAX_BYTES = 2 * 1024 * 1024
EXECUTOR_BYTES = futar.FUTAR_EXECUTOR_BYTES
# The planner's share of the card's wait: the card gives the call
# PLANNER_CALL_TIMEOUT_MS (src/lib/planner-board.js), more than the lookup
# and the board together.
PLANNER_TIMEOUT = aiohttp.ClientTimeout(total=8)
# The calling order's request comes after those two and must fit in that wait
# as well; without its answer the board goes without the trips it is about.
ORDER_TIMEOUT = aiohttp.ClientTimeout(total=3)
# After the planner failed (no answer, a timeout, HTTP 5xx, 429 or 403, a
# page that is not JSON) nobody asks it for this long: the realtime hub and
# the BKK fallback neither (the shared backoff).
FAIL_BACKOFF = 30
# A request that failed for its own sake (an answer over the cap, a GraphQL
# error, one of the wrong shape) is not repeated for this long.
REQUEST_FAIL_TTL = 600
MAX_FAILING = 1024
# A trip's route for a card's map (planner_trip): OTP2's tripGeometry (a
# Google encoded polyline of 1e5) and its stops' places. A trip's shape
# does not change within the day: kept this long for every card.
TRIP_SHAPE_TTL = 6 * 3600
# That the planner has no such trip is kept this long only (as
# realtime.NULL_INTERVAL): it can be its own passing trouble.
NO_TRIP_TTL = 10 * 60
MAX_TRIP_SHAPES = 256
MAX_POLYLINE_CHARS = 100_000
MAX_TRIP_STOPS = 200
# A planner trip id: its feed, a colon and the feed's own id
# ("hkir:hkir_4477_1-3", "pecs:12345"); a service date YYYYMMDD.
TRIP_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,32}:[A-Za-z0-9_.:+-]{1,96}$")
TRIP_DATE_RE = re.compile(r"^\d{8}$")

_STOP_TIME_FIELDS = (
    "scheduledDeparture realtimeDeparture departureDelay realtime realtimeState serviceDay headsign "
    "stop { gtfsId platformCode } "
    "trip { gtfsId tripShortName tripHeadsign route { gtfsId shortName longName color textColor type } }"
)
# A destination stop's calls (with omitNonPickups false: a terminus lists
# its arrivals only so), for the trips that reach it.
_DEST_FIELDS = "scheduledArrival serviceDay dropoffType realtimeState trip { gtfsId }"
_RESOLVE_STOP = "gtfsId name parentStation { gtfsId }"
# MÁV's route short names wrap the line's icon glyph in a span
# ('<span class="MNR2007">&#542;</span> IR87'); since the end of 2026 the
# glyph is all of it, and the long name says which line it is (_line_name).
_TAG_WITH_TEXT = re.compile(r"<([a-zA-Z]+)\b[^>]*>[^<]*</\1\s*>")
_TAG = re.compile(r"<[^>]*>")
_HKIR_STOP = re.compile(r"^hkir_(\d+)$")
_MAV_CODE = re.compile(r"^\d{9}$")
# A trip id of Miskolc, Debrecen or Veszprém: its timetable, its run, its
# start (HHMMSS) and a suffix ("mvkzrt:10949_731_122300_AWD"). The planner
# may list one run two or three times, alike but for the suffix (Miskolc's
# line 14, 2026-12-27: _AWD, _B2F and _B9P, only _AWD ever live).
_RUN_ID = re.compile(r"^([^:]+:\d+_\d+_\d{6})_[^_]+$")
# An alias of build_resolve_query: its endpoint's number.
_RESOLVE_ALIAS = re.compile(r"^e(\d+)[rsn]")


class _NotSent(Exception):
    """No request went: over the boards' share of the rate limit."""


class _Backoff(_NotSent):
    """No request went: the planner failed within FAIL_BACKOFF, the option
    is off, or this was closed."""


class _Failed(Exception):
    """The planner did not answer (logged once, backoff set by _post)."""


class _RequestFailed(_Failed):
    """This request failed for its own sake (REQUEST_FAIL_TTL)."""


class Endpoint(NamedTuple):
    """A card's origin or destination: its index stop ids, their
    coordinates (lat, lon), its name and, for MÁV, its station code."""

    stops: tuple[str, ...] = ()
    points: tuple[tuple[float, float], ...] = ()
    name: str = ""
    code: str = ""
    # Known by its name alone (a departure sensor's, by_name): looked up
    # with stops(name:). Never a card's: its name alone names a stop in
    # eleven towns.
    named: bool = False


def planner_feed(feed: Any) -> str | None:
    """The planner's feed of a card's operator, None for one it lacks."""
    text = str(feed or "")
    text = ALIASES.get(text, text)
    if text.startswith(VOLAN_TOWN_PREFIX):
        return HKIR
    return FEEDS.get(text)


def endpoint(data: Any) -> Endpoint | None:
    """The Endpoint of a service call's origin or destination (validated by
    the service schema), None for none."""
    if not isinstance(data, dict):
        return None
    points = []
    for point in data.get("points") or ():
        lat, lon = point.get("lat"), point.get("lon")
        if isinstance(lat, (int, float)) and isinstance(lon, (int, float)):
            points.append((round(float(lat), 6), round(float(lon), 6)))
    return Endpoint(
        tuple(dict.fromkeys(str(s) for s in data.get("stops") or ()))[:MAX_CARD_STOPS],
        tuple(dict.fromkeys(points))[:MAX_CARD_STOPS],
        str(data.get("name") or ""),
        str(data.get("code") or ""),
    )


def fold(text: Any) -> str:
    """A name compared without case, accents and punctuation."""
    norm = unicodedata.normalize("NFKD", str(text or "").lower())
    plain = "".join(c for c in norm if not unicodedata.combining(c))
    return " ".join(re.sub(r"[^0-9a-z]+", " ", plain).split())


def _tail(name: str) -> str:
    """The name without its town ("Pécs, Árkád" -> "Árkád")."""
    head, sep, tail = name.partition(", ")
    return tail if sep and head else name


def _unqualified(name: Any) -> str:
    """The name without its last part ("Debrecen, Honvéd utca, busz" ->
    "Debrecen, Honvéd utca"), the whole of one of a single part."""
    text = str(name or "")
    return text.rpartition(", ")[0] or text


def same_name(planner_name: Any, card_name: Any) -> bool:
    """Whether the planner's stop name is the card's: the same, or one of
    them with its "Town, " before it (the planner names "Pécs, Árkád" what
    the city index names "Árkád")."""
    a, b = str(planner_name or ""), str(card_name or "")
    fa, fb = fold(a), fold(b)
    if not fa or not fb:
        return False
    return fa == fb or fold(_tail(a)) == fb or fa == fold(_tail(b))


def _named(prefix: str, planner_name: Any, typed: str) -> bool:
    """Whether a planner stop is the stop a name alone names (by_name): the
    same name, without case and accents. Volán and MÁV cover the whole
    country, so their names must match in full ("Pécs, Árkád"); a city
    feed's may leave its town out ("Árkád")."""
    if prefix in (HKIR, MAV):
        fa, fb = fold(planner_name), fold(typed)
        return bool(fa) and fa == fb
    return same_name(planner_name, typed)


def by_name(name: str) -> Endpoint:
    """An endpoint known by its name alone (a departure sensor's origin or
    destination, as mavplusz.hu names the stop): looked up with the
    planner's stops(name:), the stops of exactly that name kept."""
    return Endpoint(name=" ".join(str(name or "").split())[:100], named=True)


def candidates(prefix: str, ep: Endpoint) -> tuple[frozenset[str], tuple[str, ...]]:
    """The planner ids an index stop may have: its own id in the planner's
    feed (pecs:27907, VBUSZ:SP1638), and for a Volán stop the prefix of its
    poles (hkir_665908 -> hkir:hkir_665908_…)."""
    direct: set[str] = set()
    poles: list[str] = []
    for stop in ep.stops:
        raw = stop.split(":", 1)[1] if ":" in stop else stop
        if not raw or len(raw) > 64:
            continue
        direct.add(f"{prefix}:{raw}")
        hkir = _HKIR_STOP.match(raw)
        if prefix == HKIR and hkir:
            poles.append(f"{HKIR}:hkir_{hkir.group(1)}_")
    return frozenset(direct), tuple(dict.fromkeys(poles))


def _id_hit(gid: str, direct: frozenset[str], poles: Sequence[str]) -> bool:
    return gid in direct or any(gid.startswith(p) for p in poles)


def mav_ids(ep: Endpoint) -> tuple[str, ...]:
    """A MÁV station's planner id: "1:" and its nine-digit code."""
    code = ep.code.strip()
    return (f"{MAV}:{code}",) if _MAV_CODE.match(code) else ()


def build_resolve_query(prefix: str, endpoints: Sequence[Endpoint]) -> dict[str, Any] | None:
    """One request looking up each endpoint's stops (alias e{N}r{M}: the
    stops within RESOLVE_RADIUS of its point M; e{N}s{M}: its index stop
    M's own id in the planner's feed, for an endpoint without coordinates;
    e{N}n: the planner's stops of its name, for a Volán stop without
    coordinates, whose poles carry its id). None when there is nothing to
    ask."""
    decl: list[str] = []
    parts: list[str] = []
    variables: dict[str, Any] = {}
    for n, ep in enumerate(endpoints):
        direct, poles = candidates(prefix, ep)
        if ep.points:
            for m, (lat, lon) in enumerate(ep.points):
                la, lo = f"e{n}la{m}", f"e{n}lo{m}"
                decl += [f"${la}: Float!", f"${lo}: Float!"]
                variables[la], variables[lo] = lat, lon
                parts.append(
                    f"e{n}r{m}: stopsByRadius(lat: ${la}, lon: ${lo}, radius: {RESOLVE_RADIUS}, "
                    f"first: {RESOLVE_FIRST}) {{ edges {{ node {{ distance stop {{ {_RESOLVE_STOP} }} }} }} }}"
                )
        elif ep.name and (poles or ep.named):
            # A Volán stop without coordinates (its poles carry its id), or
            # an endpoint by name alone (a departure sensor's, by_name).
            decl.append(f"$e{n}name: String!")
            variables[f"e{n}name"] = ep.name
            parts.append(f"e{n}n: stops(name: $e{n}name) {{ {_RESOLVE_STOP} }}")
        else:
            for m, gid in enumerate(sorted(direct)):
                decl.append(f"$e{n}id{m}: String!")
                variables[f"e{n}id{m}"] = gid
                parts.append(f"e{n}s{m}: stop(id: $e{n}id{m}) {{ {_RESOLVE_STOP} }}")
    if not parts:
        return None
    return {"query": f"query({', '.join(decl)}) {{ {' '.join(parts)} }}", "variables": variables}


def _num(value: Any) -> float | None:
    return mavplusz._num(value)


def parse_resolve(
    doc: Any, prefix: str, endpoints: Sequence[Endpoint], own: list[set[str]] | None = None
) -> list[tuple[str, ...]]:
    """Per endpoint of build_resolve_query(prefix, endpoints): the planner
    stops of the card's feed that are its stop, nearest first, a pole of a
    station as its station. Near one of its points: one carrying the index
    stop's id (candidates) or its name (same_name), and of a city stop with
    one found so, at its points without one, the poles of another name
    (COVERED_M). Asked by id, one of
    that name; by name, a Volán pole of the stop. A GraphQL error naming an alias leaves that alias out; any
    other error or an answer of the wrong shape is a ValueError. own, a set
    per endpoint, gets the stops found themselves: of a station its poles
    that are the card's stop."""
    data = mavplusz._data(doc) if not (isinstance(doc, dict) and doc.get("errors")) else _partial(doc)
    out: list[tuple[str, ...]] = []
    feed = prefix + ":"
    for n, ep in enumerate(endpoints):
        direct, poles = candidates(prefix, ep)
        found: dict[str, float] = {}

        def keep(
            stop: Any,
            distance: float,
            by_id: bool,
            by_name: bool,
            by_place: bool = False,
            found: dict[str, float] = found,
            direct: frozenset[str] = direct,
            poles: tuple[str, ...] = poles,
            ep: Endpoint = ep,
            n: int = n,
        ) -> bool:
            if not isinstance(stop, dict):
                return False
            gid = mavplusz._str(stop.get("gtfsId"))
            if not gid.startswith(feed):
                return False
            hit = (by_id and _id_hit(gid, direct, poles)) or (by_name and same_name(stop.get("name"), ep.name))
            if not hit and not by_place:
                return False
            if own is not None:
                own[n].add(gid)
            # A pole's board is its station's (every Volán pole of a bus
            # station answers the station's 70 departures): the station is
            # asked once instead.
            parent = stop.get("parentStation")
            station = mavplusz._str(parent.get("gtfsId")) if isinstance(parent, dict) else ""
            if station.startswith(feed):
                gid = station
            if distance < found.get(gid, math.inf):
                found[gid] = distance
            return True

        if ep.points:
            # Per point its stops, and how near the nearest of the card's is.
            around: list[tuple[list[tuple[Any, float]], float]] = []
            for m in range(len(ep.points)):
                node = data.get(f"e{n}r{m}")
                edges = node.get("edges") if isinstance(node, dict) else None
                if node is not None and not isinstance(edges, list):
                    raise ValueError(f"e{n}r{m} is not a stop list")
                near: list[tuple[Any, float]] = []
                nearest = math.inf
                for edge in edges or ():
                    inner = edge.get("node") if isinstance(edge, dict) else None
                    if not isinstance(inner, dict):
                        continue
                    distance = _num(inner.get("distance"))
                    if distance is None:
                        distance = RESOLVE_RADIUS
                    if keep(inner.get("stop"), distance, True, True):
                        nearest = min(nearest, distance)
                    near.append((inner.get("stop"), distance))
                around.append((near, nearest))
            # A Volán stop's poles carry its id: none is named otherwise.
            for near, nearest in around if found and prefix != HKIR else ():
                for stop, distance in near:
                    name = stop.get("name") if isinstance(stop, dict) else None
                    if (nearest > COVERED_M and distance <= SAME_SPOT_M) or (
                        nearest == math.inf and same_name(_unqualified(name), ep.name)
                    ):
                        keep(stop, distance, False, False, True)
        elif ep.name and (poles or ep.named):
            stops = data.get(f"e{n}n")
            if stops is not None and not isinstance(stops, list):
                raise ValueError(f"e{n}n is not a stop list")
            for stop in stops or ():
                if poles:
                    keep(stop, 0.0, True, False)
                elif isinstance(stop, dict) and _named(prefix, stop.get("name"), ep.name):
                    keep(stop, 0.0, False, True)
        else:
            for m in range(len(direct)):
                keep(data.get(f"e{n}s{m}"), 0.0, False, True)
        ranked = sorted(found, key=lambda gid: (found[gid], gid))
        out.append(tuple(ranked[:MAX_PLANNER_STOPS]))
    return out


class TripShape(NamedTuple):
    """A planner trip's route: its encoded polyline ("" without one) and
    its stops (id, name, lat, lon), in order; known False for a trip the
    planner does not have."""

    known: bool
    points: str = ""
    stops: tuple[tuple[str, str, float, float], ...] = ()


def failed_lookups(doc: Any) -> frozenset[int]:
    """The endpoints of build_resolve_query (by their number) that a GraphQL
    error left without one of their aliases: parse_resolve's stops of them
    may lack a pole."""
    errors = doc.get("errors") if isinstance(doc, dict) else None
    out = set()
    for err in errors if isinstance(errors, list) else [errors]:
        path = err.get("path") if isinstance(err, dict) else None
        alias = _RESOLVE_ALIAS.match(path[0]) if isinstance(path, list) and path and isinstance(path[0], str) else None
        if alias:
            out.add(int(alias.group(1)))
    return frozenset(out)


def build_trip_shape_query(trip_id: str, date: str) -> dict[str, Any]:
    """The request for one trip's route and its stops on date. The ids go in
    as variables, never into the query text."""
    return {
        "query": (
            "query($t: String!, $d: String) { trip(id: $t) { tripGeometry { points length } "
            "stoptimesForDate(serviceDate: $d) { stop { gtfsId name lat lon } } } }"
        ),
        "variables": {"t": trip_id, "d": date},
    }


def parse_trip_shape(doc: Any) -> TripShape:
    """build_trip_shape_query's answer: the trip's polyline and stops, or
    known False when the planner has no such trip. An answer of the wrong
    shape is a ValueError."""
    data = mavplusz._data(doc)
    trip = data.get("trip")
    if trip is None:
        return TripShape(False)
    if not isinstance(trip, dict):
        raise ValueError("trip is not an object")
    geometry = trip.get("tripGeometry")
    points = geometry.get("points") if isinstance(geometry, dict) else None
    points = points if isinstance(points, str) and len(points) <= MAX_POLYLINE_CHARS else ""
    calls = trip.get("stoptimesForDate")
    stops: list[tuple[str, str, float, float]] = []
    for call in calls if isinstance(calls, list) else ():
        stop = call.get("stop") if isinstance(call, dict) else None
        if not isinstance(stop, dict):
            continue
        lat, lon = _num(stop.get("lat")), _num(stop.get("lon"))
        if lat is None or lon is None or not (-90 <= lat <= 90 and -180 <= lon <= 180):
            continue
        stops.append((mavplusz._str(stop.get("gtfsId"))[:100], mavplusz._str(stop.get("name"))[:100], lat, lon))
        if len(stops) >= MAX_TRIP_STOPS:
            break
    return TripShape(True, points, tuple(stops))


def build_order_query(trips: Sequence[tuple[str, str]]) -> dict[str, Any]:
    """The request for the calls of trips ((id, service date) each, alias
    t{N}), in calling order. The ids go in as variables."""
    decl: list[str] = []
    parts: list[str] = []
    variables: dict[str, Any] = {}
    for n, (trip_id, date) in enumerate(trips):
        decl += [f"$t{n}: String!", f"$d{n}: String"]
        variables[f"t{n}"], variables[f"d{n}"] = trip_id, date
        parts.append(
            f"t{n}: trip(id: $t{n}) {{ stoptimesForDate(serviceDate: $d{n}) {{ scheduledArrival "
            "scheduledDeparture stop { gtfsId parentStation { gtfsId } } } }"
        )
    return {"query": f"query({', '.join(decl)}) {{ {' '.join(parts)} }}", "variables": variables}


def parse_order(doc: Any, poles: Sequence[str], dest: Sequence[str]) -> list[bool | None]:
    """Per trip of build_order_query's answer, poles[N] the pole trip N
    leaves in the minute it calls at the destination: whether the
    destination's call is the later one, None when the answer has no such
    two calls. The times tell a loop line's calls at one stop apart. A trip
    a GraphQL error names is None; any other error is a ValueError."""
    data = _partial(doc) if isinstance(doc, dict) and doc.get("errors") else mavplusz._data(doc)
    out: list[bool | None] = []
    for n, pole in enumerate(poles):
        trip = data.get(f"t{n}")
        calls = trip.get("stoptimesForDate") if isinstance(trip, dict) else None
        leaves: list[tuple[int, int]] = []
        arrives: list[tuple[int, int]] = []
        for at, call in enumerate(calls if isinstance(calls, list) else ()):
            stop = call.get("stop") if isinstance(call, dict) else None
            if not isinstance(stop, dict):
                continue
            gid = mavplusz._str(stop.get("gtfsId"))
            parent = stop.get("parentStation")
            station = mavplusz._str(parent.get("gtfsId")) if isinstance(parent, dict) else ""
            dep = mavplusz._seconds(call.get("scheduledDeparture"))
            arr = mavplusz._seconds(call.get("scheduledArrival"))
            if gid == pole and dep is not None:
                leaves.append((at, dep))
            if (gid in dest or station in dest) and arr is not None:
                arrives.append((at, arr))
        after = [there > here for here, dep in leaves for there, arr in arrives if arr == dep and there != here]
        out.append(any(after) if after else None)
    return out


def _partial(doc: dict[str, Any]) -> dict[str, Any]:
    """The data of an answer whose GraphQL errors each name one alias
    (those aliases are null then); an error naming none is a ValueError."""
    data = doc.get("data")
    if not isinstance(data, dict):
        raise ValueError("answer without data")
    errors = doc.get("errors")
    for err in errors if isinstance(errors, list) else [errors]:
        path = err.get("path") if isinstance(err, dict) else None
        if not (isinstance(path, list) and path and isinstance(path[0], str) and path[0] in data):
            msg = err.get("message") if isinstance(err, dict) else err
            raise ValueError(f"GraphQL error: {str(msg)[:200]}")
        data[path[0]] = None
    return data


def build_board_query(
    origin: Sequence[str], dest: Sequence[str], start: int, minutes: int, limit: int = DEFAULT_LIMIT
) -> dict[str, Any]:
    """The request for the origin stops' departures from start (epoch
    seconds) for minutes, limit a pattern (alias o{N} is origin[N]) and,
    with a destination, its stops' calls from start for DEST_EXTRA_MIN
    more (alias d{N} is dest[N]). Only these stops, only this window, only
    the fields a row needs; the ids go in as variables."""
    limit = max(MIN_LIMIT, min(MAX_LIMIT, int(limit)))
    decl = ["$start: Long!", "$range: Int!", "$n: Int!"]
    variables: dict[str, Any] = {"start": int(start), "range": int(minutes) * 60, "n": limit}
    parts = []
    for i, stop in enumerate(origin):
        decl.append(f"$o{i}: String!")
        variables[f"o{i}"] = stop
        parts.append(
            f"o{i}: stop(id: $o{i}) {{ gtfsId stoptimesWithoutPatterns(startTime: $start, timeRange: $range, "
            f"numberOfDepartures: $n, omitNonPickups: true) {{ {_STOP_TIME_FIELDS} }} }}"
        )
    if dest:
        decl += ["$drange: Int!", "$dn: Int!"]
        variables["drange"] = (int(minutes) + DEST_EXTRA_MIN) * 60
        variables["dn"] = min(DEST_CALLS_PER_PATTERN, 2 * limit)
    for i, stop in enumerate(dest):
        decl.append(f"$d{i}: String!")
        variables[f"d{i}"] = stop
        parts.append(
            f"d{i}: stop(id: $d{i}) {{ gtfsId stoptimesWithoutPatterns(startTime: $start, timeRange: $drange, "
            f"numberOfDepartures: $dn, omitNonPickups: false) {{ {_DEST_FIELDS} }} }}"
        )
    return {"query": f"query({', '.join(decl)}) {{ {' '.join(parts)} }}", "variables": variables}


def route_filter(routes: Sequence[str]) -> frozenset[str]:
    """The card's route filter (its routes' short names) as folded names;
    empty for none."""
    return frozenset(f for f in (fold(r) for r in list(routes)[:MAX_ROUTES]) if f)


def route_name(value: Any) -> str:
    """A route's short name as text: MÁV's icon span and HTML entities out."""
    text = mavplusz._str(value)
    if "<" in text or "&" in text:
        text = unescape(_TAG.sub("", _TAG_WITH_TEXT.sub("", text)))
    return " ".join(text.split())


def train_line(name: str) -> str:
    """A train's line from its route's name: "S10" is one; of "IC TOKAJ" and
    "Sz 5011", a kind and the trains' own names or numbers, the kind."""
    first, _, rest = name.partition(" ")
    return first if rest and first.isalpha() else name


def _line_name(route: Mapping[str, Any]) -> str:
    """The line of a planner route: its short name, or for one that is only
    an icon its long name's (train_line)."""
    short = mavplusz._str(route.get("shortName"))
    return route_name(short) or (train_line(route_name(route.get("longName"))) if "<" in short else "")


class Board(NamedTuple):
    """One planner answer: the departures (rows, in time order), whether
    the planner knew any of the origin's stops, whether any of the
    destination's (True without one), the departures whose times do not say
    whether they ride to the destination or come from it (_onward; "later"
    in one: its trip's next call there after that minute), and the
    aliases (o0, d1) a GraphQL error left without an answer: such a stop is
    not known here, though the planner may well have it."""

    rows: tuple[dict[str, Any], ...]
    known: bool
    dest_known: bool = True
    unsure: tuple[dict[str, Any], ...] = ()
    failed: tuple[str, ...] = ()


def _in_time(row: dict[str, Any]) -> tuple[int, int, str]:
    """The order of a board's rows."""
    return row["dep"], row["sched"], row["trip_id"]


def _dest_calls(data: dict[str, Any], dest: Sequence[str]) -> dict[str, list[int]]:
    """Per trip (its id and service day, "id@day"): the epochs it arrives at
    the destination's stops, in order; none of a cancelled call, nor of one
    where it may not be left."""
    calls: dict[str, list[int]] = {}
    for i in range(len(dest)):
        node = data.get(f"d{i}")
        if node is None:
            continue
        if not isinstance(node, dict):
            raise ValueError(f"d{i} is not a stop")
        times = node.get("stoptimesWithoutPatterns")
        if times is not None and not isinstance(times, list):
            raise ValueError(f"d{i} has no stop time list")
        for st in times or ():
            if not isinstance(st, dict) or st.get("realtimeState") == "CANCELED" or st.get("dropoffType") == "NONE":
                continue
            trip = st.get("trip")
            tid = mavplusz._str(trip.get("gtfsId")) if isinstance(trip, dict) else ""
            day = mavplusz._day(st.get("serviceDay"))
            arr = mavplusz._seconds(st.get("scheduledArrival"))
            if tid and day is not None and arr is not None:
                calls.setdefault(f"{tid}@{day}", []).append(day + arr)
    for times in calls.values():
        times.sort()
    return calls


def parse_board(doc: Any, origin: Sequence[str], dest: Sequence[str]) -> Board:
    """The rows of build_board_query(origin, dest, …)'s answer: one per
    departure (a trip at two of the origin's poles once), cancelled ones
    left out, a MÁV train listed twice (a through coach's own trip: one
    number, one time, or a number of its own, _one_train) once, a city run
    listed twice (_one_run) too, and with a destination only the trips that call there
    after the origin, with the timetable's ride time (those that may do so
    or not are its unsure ones). A stop a GraphQL
    error names counts as unknown, and is among its failed ones; any other
    error or an answer of the wrong shape is a ValueError."""
    failed: tuple[str, ...] = ()
    if isinstance(doc, dict) and doc.get("errors"):
        data = _partial(doc)
        errors = doc["errors"]
        failed = tuple(err["path"][0] for err in (errors if isinstance(errors, list) else [errors]))
    else:
        data = mavplusz._data(doc)
    arrivals = _dest_calls(data, dest) if dest else None
    rows: list[dict[str, Any]] = []
    known = False
    seen: set[tuple[str, int]] = set()
    # A train's number and time -> its row.
    trains: dict[tuple[str, int], int] = {}
    for i in range(len(origin)):
        node = data.get(f"o{i}")
        if node is None:
            continue
        if not isinstance(node, dict):
            raise ValueError(f"o{i} is not a stop")
        known = True
        times = node.get("stoptimesWithoutPatterns")
        if times is not None and not isinstance(times, list):
            raise ValueError(f"o{i} has no stop time list")
        for st in times or ():
            row = _row(st, arrivals)
            if row is None:
                continue
            key = (row["trip_id"], row["sched"])
            if key in seen:
                continue
            seen.add(key)
            # Only a MÁV trip's short name is its own number: Miskolc's is
            # the line's, which two trips may share in one minute.
            number = row["train"].split(" ", 1)[0] if row["trip_id"].startswith(MAV + ":") else ""
            if number.isdigit():
                at = trains.setdefault((number, row["sched"]), len(rows))
                if at < len(rows):
                    # The copy with live data is the train.
                    if row["realtime"] and not rows[at]["realtime"]:
                        rows[at] = row
                    continue
            rows.append(row)
    rows, unsure = _onward(sorted(_one_train(_one_run(rows)), key=_in_time))
    # Every row the answer holds (BOARD_MAX_BYTES bounds it): a route filter
    # and the card's cap come after (query), and a filtered line may leave
    # later than the stop's first hundreds of departures.
    dest_known = not dest or any(data.get(f"d{i}") is not None for i in range(len(dest)))
    return Board(tuple(rows), known, dest_known, tuple(unsure), failed)


# A loop trip calling at the stop again this many seconds after its last row
# is another departure; sooner, it is the same one (both sides of a street,
# or two stands of a station). LOOP_GAP_MIN in the card's config.js.
LOOP_GAP = 600


def one_call(rows: Sequence[Any]) -> list[Any]:
    """rows (in time) with a planner's trip listed at two of the stop's poles
    once, at the first: Székesfehérvár's 34 leaves the railway station's
    stand 13 and a minute later its stand 11. Asked of the rows still to
    come (departure.upcoming): the bus gone from the one may yet leave the
    other. Other sources' rows have no date and are left as they are."""
    listed: dict[tuple[str, str], int] = {}
    out: list[Any] = []
    for row in rows:
        if not row.get("date"):
            out.append(row)
            continue
        key = (row["trip_id"], row["date"])
        last = listed.get(key)
        if last is not None and abs(row["sched"] - last) < LOOP_GAP:
            continue
        listed[key] = row["sched"]
        out.append(row)
    return out


def _one_run(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """rows with a run the planner lists several times (_RUN_ID) once: its
    live trip, else the first by id. Two live ones are two vehicles, and two
    trips of a line in one minute with runs of their own two departures."""

    def run(row: dict[str, Any]) -> tuple[str, int] | None:
        match = _RUN_ID.match(row["trip_id"])
        return (match.group(1), row["sched"]) if match else None

    listed = {run(row) for row in rows if row["realtime"]}
    out: list[dict[str, Any]] = []
    for row in sorted(rows, key=lambda row: row["trip_id"]):
        key = run(row)
        if key is not None and not row["realtime"]:
            if key in listed:
                continue
            listed.add(key)
        out.append(row)
    return out


def _train_names(row: dict[str, Any]) -> set[str]:
    """The names of a MÁV row's train: "146 TISZA - SZAMOS EuroCity" is TISZA
    and SZAMOS, "3316 személyvonat" none (the planner writes a name in
    capitals, a kind not)."""
    if not row["trip_id"].startswith(MAV + ":"):
        return set()
    words = [word for word in row["train"].split(" ")[1:] if word == word.upper()]
    return {name for name in (part.strip() for part in " ".join(words).split(" - ")) if fold(name)}


def _one_train(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """rows with an international train's coach groups once: each is a trip
    with a number of its own (462 KÁLMÁN IMRE to Salzburg, 40462 to Zürich,
    50462 to Stuttgart; 146 TISZA - SZAMOS and 687 SZAMOS), leaving one
    platform in one minute with a name in common. The lowest number is the
    train's, the one ELVIRA lists; without live data of its own it has the
    times of a group that has them. Trains without a name are left alone.
    Where the planner gives no platform (most stations' next day) the stop
    is the whole station, and the two directions of a clock-face line share
    a name and often a minute (953 GÖCSEJ to Budapest-Déli, 964 to
    Zalaegerszeg): there only those that also reach the destination in one
    minute are one train, or without a destination those of one headsign or
    of numbers both even or both odd (trains of one direction)."""

    def number(row: dict[str, Any]) -> int:
        first = row["train"].split(" ", 1)[0]
        return int(first) if first.isdecimal() else 10**9

    out: list[dict[str, Any]] = []
    listed: dict[tuple[str, int, str | int], list[tuple[set[str], set[str], int, int]]] = {}
    for row in sorted(rows, key=number):
        names = _train_names(row)
        if names:
            way = row["platform"] or row["arrival"] or ""
            trains = listed.setdefault((row["stop"], row["sched"], way), [])
            for theirs, headsigns, first, at in trains:
                if names & theirs and (way or row["headsign"] in headsigns or (number(row) - first) % 2 == 0):
                    headsigns.add(row["headsign"])
                    if row["realtime"] and not out[at]["realtime"]:
                        out[at] = {**out[at], **{key: row[key] for key in ("dep", "delay", "realtime")}}
                    break
            else:
                trains.append((names, {row["headsign"]}, number(row), len(out)))
                out.append(row)
            continue
        out.append(row)
    return out


def _way(row: dict[str, Any]) -> tuple[str, str, str]:
    """A departure's line, headsign and pole."""
    return row["route"], row["headsign"], row["stop"]


def _onward(rows: list[dict[str, Any]]) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """rows, and apart from them those arriving at the destination in the
    very minute they leave the origin: the planner's times alone do not say
    which of the two calls is first (PlannerDepartures._ordered asks), unless
    another trip of the same line, headsign and pole shows the destination
    is the next stop on (NEXT_STOP_SEC)."""
    if all(row["arrival"] != row["sched"] for row in rows):
        return rows, []
    onward = {_way(row) for row in rows if row["arrival"] and 0 < row["arrival"] - row["sched"] <= NEXT_STOP_SEC}
    sure: list[dict[str, Any]] = []
    unsure: list[dict[str, Any]] = []
    for row in rows:
        if row["arrival"] != row["sched"]:
            sure.append(row)
        elif _way(row) in onward:
            row.pop("later", None)
            sure.append(row)
        else:
            unsure.append(row)
    return sure, unsure


def _row(st: Any, arrivals: dict[str, list[int]] | None) -> dict[str, Any] | None:
    """One departure of a board, None for one to leave out (with arrivals,
    the destination's calls, one whose trip never arrives there after it or,
    for _onward to set apart, in its very minute)."""
    if not isinstance(st, dict) or st.get("realtimeState") == "CANCELED":
        return None
    trip = st.get("trip")
    if not isinstance(trip, dict):
        return None
    tid = mavplusz._str(trip.get("gtfsId"))
    day = mavplusz._day(st.get("serviceDay"))
    sched_s = mavplusz._seconds(st.get("scheduledDeparture"))
    if not tid or day is None or sched_s is None:
        return None
    sched = day + sched_s
    arrival = later = travel = None
    if arrivals is not None:
        calls = arrivals.get(f"{tid}@{day}", ())
        later = next((t for t in calls if t > sched), None)
        arrival = sched if sched in calls else later
        if arrival is None:
            return None
        travel = _ride_min(sched, arrival)
    live = st.get("realtime") is True
    rt_s = mavplusz._seconds(st.get("realtimeDeparture")) if live else None
    dep_s = rt_s if rt_s is not None else sched_s
    stop = st.get("stop") if isinstance(st.get("stop"), dict) else {}
    route = trip.get("route") if isinstance(trip.get("route"), dict) else {}
    route_type = mavplusz._int(route.get("type"))
    row = {
        "trip_id": tid,
        "date": mavplusz_board._date(day),
        "route": _line_name(route),
        "route_type": route_type if route_type is not None and 0 <= route_type <= 9999 else None,
        "color": mavplusz_board._color(route.get("color")),
        "text_color": mavplusz_board._color(route.get("textColor")),
        "headsign": mavplusz._str(st.get("headsign")) or mavplusz._str(trip.get("tripHeadsign")),
        "trip_headsign": mavplusz._str(trip.get("tripHeadsign")),
        "train": " ".join(mavplusz._str(trip.get("tripShortName")).split()),
        "stop": mavplusz._str(stop.get("gtfsId")),
        "platform": mavplusz._str(stop.get("platformCode")),
        "sched": sched,
        "dep": day + dep_s,
        "delay": dep_s - sched_s,
        "realtime": live,
        "arrival": arrival,
        "travel": travel,
    }
    if later is not None and later != arrival:
        row["later"] = later
    return row


def _ride_min(sched: int, arrival: int) -> int:
    return round((arrival - sched) / 60)


def _decode_parse(parse: Callable[[Any], Any], body: bytearray) -> Any:
    try:
        return mavplusz_board._decode_parse(parse, body)
    except mavplusz_board._Unparsed as err:
        raise _RequestFailed(str(err)) from None


class _Turns:
    """Whose turn a token of the boards' share is. Cards and sensors ask
    again on a clock and in the same order each time, so first come, first
    served would refuse the same ones every time. Here the request that has
    waited longest since its last token (or since it was first asked) goes
    first: one answered since leaves the tokens for those refused."""

    def __init__(self) -> None:
        # A request's key -> when it last got a token, or was first asked.
        self._since: dict[Any, float] = {}
        # A refused request's key -> until when its place is kept.
        self._waiting: dict[Any, float] = {}

    def ahead(self, key: Any, now: float) -> int:
        """How many refused requests have waited longer than key's."""
        since = self._since.setdefault(key, now)
        while len(self._since) > MAX_TURNS:
            self._waiting.pop(next(iter(self._since)), None)
            del self._since[next(iter(self._since))]
        for gone in [k for k, until in self._waiting.items() if until <= now]:
            del self._waiting[gone]
        return sum(self._since[k] < since for k in self._waiting if k != key)

    def refused(self, key: Any, now: float) -> None:
        self._waiting[key] = now + BOARD_STALE

    def answered(self, key: Any, now: float) -> None:
        self._waiting.pop(key, None)
        self._since.pop(key, None)
        self._since[key] = now


class PlannerDepartures:
    """The cards' departure boards from the planner (services:
    planner_board): query(feed, origin, dest, minutes, at) is the
    service's answer, {"feed", "departures"} or the same with an "error"
    code (responses.py) and its "detail". It never raises but for
    cancellation.

    `limiter` is the integration's one planner limit
    (mavplusz.PlannerLimiter, its boards' share), also its "Ask
    mavplusz.hu" option (read at every request). `executor` decodes and
    parses the answers of EXECUTOR_BYTES or more. `monotonic` is the clock
    of the caches, `wall` the epoch clock of the boards' start."""

    def __init__(
        self,
        session: aiohttp.ClientSession,
        *,
        limiter: mavplusz.PlannerLimiter | None = None,
        executor: futar.Executor | None = None,
        task_factory: TaskFactory | None = None,
        call_later: CallLater | None = None,
        monotonic: upstream.Monotonic = upstream.monotonic,
        wall: Callable[[], float] | None = None,
    ) -> None:
        self._session = session
        self._executor = executor
        self._monotonic = monotonic
        self._wall = wall or time.time
        self._task_factory: TaskFactory = task_factory or asyncio.ensure_future
        self._rate = (limiter or mavplusz.PlannerLimiter(monotonic=monotonic)).client(
            lambda: _NotSent("over the boards' share of the rate limit"), boards=True
        )
        self._turns = _Turns()
        self._boards = SharedTTLCache(
            BOARD_TTL, MAX_BOARDS, task_factory, call_later, monotonic, keep=BOARD_STALE - BOARD_TTL
        )
        self._shapes = SharedTTLCache(TRIP_SHAPE_TTL, MAX_TRIP_SHAPES, task_factory, call_later, monotonic)
        # The trips the planner did not have -> monotonic when (NO_TRIP_TTL).
        self._no_trips: dict[Any, float] = {}
        # (feed, Endpoint) -> (monotonic expiry, the planner's stop ids to
        # ask, the stops found themselves: parse_resolve's own).
        self._resolved: dict[tuple[str, Endpoint], tuple[float, tuple[str, ...], frozenset[str]]] = {}
        # The stops ever found: (feed, Endpoint) -> monotonic when the planner
        # first did not know it since, None while it does (LOST_TTL).
        self._lost: dict[tuple[str, Endpoint], float | None] = {}
        # (feed, Endpoint) -> the lookup under way that it is part of
        # (_resolve): its task, for every caller that needs the stop.
        self._resolving: dict[tuple[str, Endpoint], asyncio.Future[dict[Endpoint, tuple[str, ...]]]] = {}
        # (the destination's planner stops, a departure's _way) -> (monotonic
        # expiry, whether a trip leaving in the minute it calls at the
        # destination rides there: _ordered).
        self._orders: dict[tuple[tuple[str, ...], tuple[str, str, str]], tuple[float, bool]] = {}
        # A board key or a lookup -> monotonic when its request failed for
        # its own sake (REQUEST_FAIL_TTL).
        self._failing: dict[Any, float] = {}
        self._outages = upstream.OutageLog(_LOGGER, monotonic=monotonic)
        self._parse_bugs = mavplusz.ParseBugLog(_LOGGER, monotonic=monotonic)
        self._closed = False

    def close(self) -> None:
        """The board cache's timer goes; nothing is asked after this."""
        self._closed = True
        self._boards.close()
        self._shapes.close()

    async def query(
        self,
        feed: str,
        origin: Endpoint,
        dest: Endpoint | None,
        minutes: int,
        at: int | None = None,
        limit: int = DEFAULT_LIMIT,
        routes: Sequence[str] = (),
    ) -> dict[str, Any]:
        """The departures of the card's stops (origin, and dest when the card
        has one) over its window (minutes from now or at), at most limit of
        them, of its routes only when it names some."""
        empty = {"feed": feed, "departures": []}
        prefix = planner_feed(feed)
        if prefix is None:
            return error_answer(empty, PLANNER_NO_FEED, f"{feed} is not in mavplusz.hu's journey planner")
        if self._closed:
            return error_answer(empty, PLANNER_UNAVAILABLE, "closed")
        try:
            origin_ids, dest_ids = await self._stops(prefix, origin, dest)
            if not origin_ids or (dest is not None and not dest_ids):
                which = "origin" if not origin_ids else "destination"
                return error_answer(empty, PLANNER_NO_STOP, f"the {which} is not a stop of mavplusz.hu")
            now = self._wall()
            start = int(max(now, at or 0)) - START_BACK
            minutes = max(MIN_MINUTES, min(MAX_MINUTES, int(minutes)))
            limit = max(MIN_LIMIT, min(MAX_LIMIT, int(limit)))
            # Asked for now: one board for every card within BOARD_TTL. Asked
            # for a later start: that start's minute.
            when = None if at is None or at <= now else int(at) // 60
            key = (origin_ids, dest_ids, minutes, limit, when)
            if self._is_failing(key):
                return error_answer(empty, PLANNER_UNAVAILABLE, "the last such request failed")
            try:
                board = await self._boards.get(
                    key, lambda: self._fetch_board(key, origin_ids, dest_ids, start, minutes, limit)
                )
            except _Backoff:
                raise
            except _NotSent:
                # Not its turn (_Turns): what it was told last.
                board = self._boards.last(key)
                if board is None:
                    raise
        except _Backoff as err:
            return error_answer(empty, PLANNER_UNAVAILABLE, str(err))
        except _NotSent as err:
            return error_answer(empty, PLANNER_RATE_LIMITED, str(err))
        except _Failed as err:
            return error_answer(empty, PLANNER_UNAVAILABLE, str(err) or type(err).__name__)
        for which, ep, known in (("origin", origin, board.known), ("destination", dest, board.dest_known)):
            if any(alias.startswith(which[0]) for alias in board.failed):
                # An error in place of a stop, not that there is none; of one
                # pole of several too: the next departure may be that one's,
                # and the card would take the rest for the whole board.
                return error_answer(empty, PLANNER_UNAVAILABLE, f"no answer for a stop of the {which}")
            if known:
                continue
            # The planner no longer has the stops looked up: looked up again.
            self._forget(prefix, ep)
            return error_answer(empty, PLANNER_NO_STOP, f"the {which} is not a stop of mavplusz.hu")
        cut = self._wall() - START_BACK
        wanted = route_filter(routes)
        rows = [row for row in board.rows if row["dep"] >= cut and (not wanted or fold(row["route"]) in wanted)]
        if origin.named:
            # A sensor's: a trip at two poles is one departure to the cap,
            # both kept for departure.upcoming to choose from.
            calls = one_call(rows)
            if len(calls) > limit:
                rows = rows[: rows.index(calls[limit])]
            limit = len(rows)
        # A row at a stop the lookup took for the card's own (by id or by
        # name, not a station's other pole): at the origin, whatever its id.
        # The card cannot tell from the id alone where the planner numbers
        # the stops anew (Miskolc's Népkert miskolc:638644 is mvkzrt:SP283).
        hit = self._resolved.get((prefix, origin))
        own = frozenset(origin_ids) | (hit[2] if hit is not None else frozenset())
        direct, poles = candidates(prefix, origin)

        def at_origin(row: dict[str, Any]) -> bool:
            return row["stop"] in own or _id_hit(row["stop"], direct, poles)

        if len(rows) > limit and not origin.named:
            # The card leaves out a station's departures from its other
            # poles: over the cap they give way to the card's own stop's,
            # which would else end early (a station of eight poles).
            rows = sorted(rows, key=lambda row: not at_origin(row))[:limit]
            rows.sort(key=_in_time)
        return {
            "feed": feed,
            "departures": [{**row, "at_origin": True} if at_origin(row) else dict(row) for row in rows[:limit]],
        }

    async def trip_shape(self, trip_id: str, date: str) -> dict[str, Any]:
        """A trip's route for a card's map: {"trip_id", "points", "stops"}
        (points the encoded polyline, "" without one; stops [{id, name, lat,
        lon}]), or the same empty with an "error" code and its "detail"."""
        empty: dict[str, Any] = {"trip_id": trip_id, "points": "", "stops": []}
        if not TRIP_ID_RE.match(trip_id or "") or not TRIP_DATE_RE.match(date or ""):
            return error_answer(empty, PLANNER_NO_TRIP, "not a trip id and date of mavplusz.hu")
        if self._closed:
            return error_answer(empty, PLANNER_UNAVAILABLE, "closed")
        key = ("trip", trip_id, date)
        if self._is_failing(key):
            return error_answer(empty, PLANNER_UNAVAILABLE, "the last such request failed")
        if self._monotonic() - self._no_trips.get(key, float("-inf")) >= NO_TRIP_TTL:
            if self._no_trips.pop(key, None) is not None:
                self._shapes.drop(key)
        try:
            shape = await self._shapes.get(key, lambda: self._fetch_shape(key, trip_id, date))
        except _Backoff as err:
            return error_answer(empty, PLANNER_UNAVAILABLE, str(err))
        except _NotSent as err:
            return error_answer(empty, PLANNER_RATE_LIMITED, str(err))
        except _Failed as err:
            return error_answer(empty, PLANNER_UNAVAILABLE, str(err) or type(err).__name__)
        if not shape.known:
            return error_answer(empty, PLANNER_NO_TRIP, "mavplusz.hu has no such trip")
        return {
            "trip_id": trip_id,
            "points": shape.points,
            "stops": [{"id": i, "name": n, "lat": la, "lon": lo} for i, n, la, lo in shape.stops],
        }

    async def _fetch_shape(self, key: Any, trip_id: str, date: str) -> TripShape:
        try:
            shape = await self._post(build_trip_shape_query(trip_id, date), parse_trip_shape, "trip", shared=False)
        except _RequestFailed:
            self._fail(key)
            raise
        if not shape.known:
            self._no_trips[key] = self._monotonic()
            while len(self._no_trips) > MAX_TRIP_SHAPES:
                gone = next(iter(self._no_trips))
                del self._no_trips[gone]
                self._shapes.drop(gone)
        return shape

    # Stop lookup

    async def _stops(
        self, prefix: str, origin: Endpoint, dest: Endpoint | None
    ) -> tuple[tuple[str, ...], tuple[str, ...]]:
        wanted = [origin] + ([dest] if dest is not None else [])
        now = self._monotonic()
        found: dict[Endpoint, tuple[str, ...]] = {}
        ask: list[Endpoint] = []
        waits: dict[Endpoint, asyncio.Future[dict[Endpoint, tuple[str, ...]]]] = {}
        for ep in wanted:
            if prefix == MAV and not ep.named:
                # A MÁV station by its code; one by name alone (a departure
                # sensor's) is looked up like any other stop.
                found[ep] = mav_ids(ep)
                continue
            hit = self._resolved.get((prefix, ep))
            if hit is not None and hit[0] > now:
                found[ep] = hit[1]
            elif (prefix, ep) in self._resolving:
                waits[ep] = self._resolving[(prefix, ep)]
            elif ep not in ask:
                ask.append(ep)
        if ask:
            # A task of its own, as a board's (SharedTTLCache): the caller
            # that needed the stops first giving up must not cancel the
            # lookup the others are waiting for.
            task = self._task_factory(self._resolve(prefix, ask))
            for ep in ask:
                self._resolving[(prefix, ep)] = waits[ep] = task
            task.add_done_callback(partial(self._resolve_done, prefix, ask))
        for ep, task in waits.items():
            found[ep] = (await wait_shared(task))[ep]
        return found[origin], found[dest] if dest is not None else ()

    def _resolve_done(self, prefix: str, endpoints: list[Endpoint], task: asyncio.Future[Any]) -> None:
        for ep in endpoints:
            self._resolving.pop((prefix, ep), None)
        # Retrieved here: a lookup whose callers all gave up is no
        # "exception never retrieved".
        if not task.cancelled():
            task.exception()

    async def _resolve(self, prefix: str, endpoints: list[Endpoint]) -> dict[Endpoint, tuple[str, ...]]:
        """Looks the endpoints up in one request, into _resolved."""
        body = build_resolve_query(prefix, endpoints)
        fail_key = ("resolve", prefix, tuple(endpoints))
        own: list[set[str]] = [set() for _ep in endpoints]
        if body is None:
            results: list[tuple[str, ...]] = [() for _ep in endpoints]
            in_part: frozenset[int] = frozenset()
        elif self._is_failing(fail_key):
            raise _Failed("the last such lookup failed")
        else:
            try:
                results, in_part = await self._post(
                    body, lambda doc: (parse_resolve(doc, prefix, endpoints, own), failed_lookups(doc)), "stop lookup",
                    turn=fail_key,
                )
            except _RequestFailed:
                self._fail(fail_key)
                raise
        now = self._monotonic()
        for n, (ep, ids) in enumerate(zip(endpoints, results)):
            # A failure is no fact about the stop: asked again as soon as a
            # request that failed is.
            ttl = REQUEST_FAIL_TTL if n in in_part else self._resolve_ttl((prefix, ep), bool(ids), now)
            self._resolved.pop((prefix, ep), None)
            self._resolved[(prefix, ep)] = (now + ttl, ids, frozenset(own[n]))
        while len(self._resolved) > MAX_RESOLVED:
            del self._resolved[next(iter(self._resolved))]
        return dict(zip(endpoints, results))

    def _resolve_ttl(self, key: tuple[str, Endpoint], found: bool, now: float) -> float:
        """How long a lookup's answer is kept (RESOLVE_TTL, UNRESOLVED_TTL,
        LOST_TTL)."""
        if found:
            self._lost.pop(key, None)
            self._lost[key] = None
            while len(self._lost) > MAX_RESOLVED:
                del self._lost[next(iter(self._lost))]
            return RESOLVE_TTL
        if key not in self._lost:
            return UNRESOLVED_TTL
        since = self._lost[key]
        if since is None:
            since = self._lost[key] = now
        return LOST_TTL if now - since < UNRESOLVED_TTL else UNRESOLVED_TTL

    def _forget(self, prefix: str, ep: Endpoint) -> None:
        self._resolved.pop((prefix, ep), None)

    # Boards

    async def _fetch_board(
        self, key: Any, origin: tuple[str, ...], dest: tuple[str, ...], start: int, minutes: int, limit: int
    ) -> Board:
        body = build_board_query(origin, dest, start, minutes, limit)
        try:
            board = await self._post(body, lambda doc: parse_board(doc, origin, dest), "board", turn=key)
        except _RequestFailed:
            self._fail(key)
            raise
        return await self._ordered(board, dest) if board.unsure else board

    async def _ordered(self, board: Board, dest: tuple[str, ...]) -> Board:
        """board with those of its unsure departures that ride to the
        destination: what one trip's calls show holds for its line, headsign
        and pole, and is kept RESOLVE_TTL. One not known is left out: asked
        again with the next board when no request went, after
        REQUEST_FAIL_TTL when it failed or did not tell. One not riding
        there in that minute, or not known to, whose trip calls there again
        rides to that later call (a loop line). Never raises for
        the planner: the board has answered."""
        now = self._monotonic()
        ask: dict[tuple[tuple[str, ...], tuple[str, str, str]], dict[str, Any]] = {}
        for row in board.unsure:
            hit = self._orders.get((dest, _way(row)))
            if (hit is None or hit[0] <= now) and len(ask) < MAX_ORDER_TRIPS:
                ask.setdefault((dest, _way(row)), row)
        if ask:
            body = build_order_query([(row["trip_id"], row["date"]) for row in ask.values()])
            poles = [row["stop"] for row in ask.values()]
            try:
                found = await self._post(
                    body, lambda doc: parse_order(doc, poles, dest), "calling order",
                    turn=("order", dest), shared=False, timeout=ORDER_TIMEOUT,
                )
            except _NotSent:
                found = []
            except _Failed:
                found = [None] * len(ask)
            now = self._monotonic()
            for key, after in zip(ask, found):
                # What was known before holds until the planner tells again.
                last = self._orders.pop(key, (0.0, False))[1]
                self._orders[key] = (now + REQUEST_FAIL_TTL, last) if after is None else (now + RESOLVE_TTL, after)
            while len(self._orders) > MAX_ORDERS:
                del self._orders[next(iter(self._orders))]
        riding = []
        for unsure in board.unsure:
            row = dict(unsure)
            later = row.pop("later", None)
            if not self._orders.get((dest, _way(row)), (0.0, False))[1]:
                if later is None:
                    continue
                row.update(arrival=later, travel=_ride_min(row["sched"], later))
            riding.append(row)
        return board._replace(rows=tuple(sorted([*board.rows, *riding], key=_in_time)), unsure=())

    def _is_failing(self, key: Any) -> bool:
        at = self._failing.get(key)
        if at is None:
            return False
        if self._monotonic() - at >= REQUEST_FAIL_TTL:
            del self._failing[key]
            return False
        return True

    def _fail(self, key: Any) -> None:
        self._failing.pop(key, None)
        self._failing[key] = self._monotonic()
        while len(self._failing) > MAX_FAILING:
            del self._failing[next(iter(self._failing))]

    async def _post(
        self,
        body: dict[str, Any],
        parse: Callable[[Any], Any],
        scope: str,
        *,
        turn: Any = None,
        shared: bool = True,
        timeout: aiohttp.ClientTimeout = PLANNER_TIMEOUT,
    ) -> Any:
        """One planner request: parse of its decoded answer. _NotSent when
        it is not made (backoff, the option off, the boards' share),
        raised before anything is awaited. The planner failing (no answer,
        a timeout, HTTP 5xx, 429 or 403, an answer that is not JSON) backs
        every planner request off (FAIL_BACKOFF) and is logged once per
        outage: _Failed. A failure of this request alone (an answer over
        the cap, another HTTP status, one parse cannot read, a bug of the
        reading code: warned about once an hour) is _RequestFailed, with
        no backoff; one not decoded in time is _Failed, with none either.
        turn is the request's key in _Turns, None for one asked once (a
        map's trip route), which waits for nobody.
        shared=False (a map's trip route, a board's calling order): the
        planner failing fails this request alone (_RequestFailed), so an
        optional lookup never backs the departure boards off."""
        if self._closed:
            raise _Backoff("closed")
        if self._rate.backing_off():
            raise _Backoff("mavplusz.hu is not asked now (it failed just now, or the option is off)")
        if turn is None:
            self._rate.take()
        else:
            now = self._monotonic()
            try:
                self._rate.take(self._turns.ahead(turn, now))
            except _NotSent:
                self._turns.refused(turn, now)
                raise
            self._turns.answered(turn, now)

        async def decode(data: bytearray) -> Any:
            if len(data) < EXECUTOR_BYTES:
                return _decode_parse(parse, data)
            return await futar._in_executor(self._executor, _decode_parse, parse, data)

        try:
            out = await mavplusz.fetch(
                self._session, body, user_agent=USER_AGENT, timeout=timeout, cap=BOARD_MAX_BYTES,
                decode=decode,
            )
        except _RequestFailed:
            raise
        except mavplusz.PARSE_BUGS as err:
            self._parse_bugs.warn(
                scope, err,
                "mavplusz.hu answer for a departure %s not read (%s), a bug of this integration; "
                "not logged again for an hour",
                scope, str(err)[:200] or type(err).__name__,
            )
            raise _RequestFailed(str(err)[:200] or type(err).__name__) from None
        except mavplusz.DecodeTimeout as err:
            raise _Failed(str(err)) from None
        except mavplusz.TooLarge as err:
            raise _RequestFailed(str(err)) from None
        except (json.JSONDecodeError, UnicodeDecodeError) as err:
            raise self._down(ValueError(f"an answer that is not JSON ({err})"), shared) from None
        except ValueError as err:
            if mavplusz.planner_down(err):
                raise self._down(err, shared) from None
            raise _RequestFailed(str(err)[:200]) from None
        except (aiohttp.ClientError, asyncio.TimeoutError, OSError) as err:
            raise self._down(err, shared) from None
        self._outages.answered(None, "mavplusz.hu answers for departure boards again")
        return out

    def _down(self, err: BaseException, shared: bool = True) -> _Failed | _RequestFailed:
        detail = str(err) or type(err).__name__
        if not shared:
            return _RequestFailed(detail[:200])
        self._rate.failed(FAIL_BACKOFF)
        self._outages.failed(
            None,
            "mavplusz.hu unavailable for departure boards (%s); the cards read their timetables; "
            "not logged again until it answers",
            detail,
        )
        return _Failed(detail)
