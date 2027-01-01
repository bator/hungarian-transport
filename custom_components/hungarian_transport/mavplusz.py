"""Delays and vehicle positions from mavplusz.hu, MÁV's journey planner.

mavplusz.hu runs OpenTripPlanner 2 with the MÁV and GYSEV trains, the
Volán, Paks and city (Debrecen, Miskolc, Veszprém) timetables and their
realtime updates; jbb.ghsq.de's GTFS-Realtime feeds for those operators are
exported from this planner, so its ids are theirs with the prefix kept: jbb
trip hkir_2036_1-3 of the hkir: feed is OTP trip "hkir:hkir_2036_1-3", stop
hkir_779365_6 is "hkir:hkir_779365_6", MÁV trip 36166415 of the 1: feeds is
"1:36166415" and platform 005510017_9 of Budapest-Keleti "1:005510017_9".

For the sources that opt in (realtime_feeds.json "mavplusz": true) the hub
asks the planner first, in one GraphQL request for just the trips a card
shows, and reads the jbb feeds only when it fails (see docs/realtime.md).
This module builds that request and turns the answer into a realtime.Feed
keyed as realtime.decode_feed keys a jbb feed, so realtime's matching reads
both alike. No Home Assistant imports: tests/test_mavplusz.py runs it bare.
"""
from __future__ import annotations

import asyncio
from collections.abc import Callable, Sequence
import dataclasses
from datetime import datetime
import json
import logging
import re
from typing import Any, NamedTuple
from zoneinfo import ZoneInfo

import aiohttp

from . import jsonsafe, realtime, upstream

_LOGGER = logging.getLogger(__name__)

URL = "https://mavplusz.hu/otp2-backend/otp/routers/default/index/graphql"
# Trips in one request, of the ones not cached yet; the rest are cut, never
# split into more requests. A call of realtime.MAX_TRIPS (40) rows can need
# more: a route + start row asks for its resolved trips and its card's own
# trip id. The hub asks the resolved ones first (realtime._query_mavplusz),
# and the ones cut go out on a later poll, while the others are cached.
MAX_TRIPS_PER_REQUEST = 40
# The vehicles of the trips on a realtime pattern (_RT_PATTERN: almost every
# MÁV trip of the day, not only the changed ones), asked by their routes in
# a request of their own after the trips' (realtime's _mav_vehicles): every
# vehicle on every pattern of each route, 207-326 bytes a vehicle, at most
# 1.75 kB a route and 12.5 kB for 17 MÁV routes (daytime, 2026-11-19).
# Nothing here relies on those sizes: the request has its own cap, far
# under the trips', and a route's size is learnt from its answers
# (RouteSizes). An answer over it, or any failure, only leaves the vehicles
# out that round; the delays never wait on it.
MAX_ROUTES_PER_REQUEST = 20
VEHICLE_MAX_BYTES = 256 * 1024
# What the routes of one request may add up to by RouteSizes' reckoning
# (three quarters of the cap: the reckoning is last time's), a route not
# seen yet counted as UNSEEN_ROUTE_BYTES (30 vehicles), and a route over
# HUGE_ROUTE_BYTES alone not asked until its size is forgotten.
VEHICLE_BUDGET_BYTES = VEHICLE_MAX_BYTES * 3 // 4
UNSEEN_ROUTE_BYTES = 8 * 1024
HUGE_ROUTE_BYTES = 64 * 1024
# What a route's alias weighs, reckoned from its answer without encoding
# it again on the event loop (answer_sizes): ROUTE_BYTES for the alias
# ({"patterns":[]} and its comma), PATTERN_BYTES a pattern
# ({"vehiclePositions":[]} and its comma) and POSITION_BYTES a position.
# A position was 195-229 bytes of compact JSON in mavplusz_rt_pattern.json
# (MÁV 195-200, Volán's longer ids 209-229), so 250 with its comma and some
# room: the reckoning came out 9-23% over the real size of each of that
# answer's routes (tests/test_mavplusz.py), never under. The heaviest live
# vehicle measured (326 bytes, docs/realtime.md) is 1.3 times that, so a
# request reckoned at VEHICLE_BUDGET_BYTES of those is still under the
# cap; and an answer over it teaches RouteSizes all the same (too_large).
ROUTE_BYTES = 16
PATTERN_BYTES = 25
POSITION_BYTES = 250
# A route's learnt size is kept this long (the day's traffic changes it),
# for so many routes at most.
ROUTE_SIZE_TTL = 3 * 3600
MAX_ROUTE_SIZES = 2000
# Decompressed answer cap. The answer is decoded on the event loop, which
# json.loads holds for as long as it runs (about 11 ms a MB), so the cap is
# near the largest real answer: a call is 210 bytes and a vehicle 250, and 40
# Miskolc city trips (17 calls each) were 134 KB on 2026-11-15; 40 trips of
# 100 calls with 15 vehicles on each pattern, more than any Volán trip has,
# would be 0.96 MiB. The route lists are 40 bytes a trip, 4 KB a route.
MAX_RESPONSE_BYTES = 1024 * 1024
BUDAPEST = ZoneInfo("Europe/Budapest")
_DATE = re.compile(r"^\d{8}$")
# Every request one Home Assistant sends the planner, the realtime hub's
# and the BKK boards' together (PlannerLimiter): one every two seconds with
# a burst of 30, as docs/realtime.md "Polling" says, however many cards,
# browsers and users ask.
PLANNER_RATE = 0.5
PLANNER_BURST = 30
# Of those, the BKK boards' and trip details' while FUTÁR fails
# (mavplusz_board.py): half of either. Any logged-in user can have FUTÁR's
# failures asked of the planner for stops no card shows; that uses up this
# share, never the delays every other card's refresh needs.
FALLBACK_RATE = 0.25
FALLBACK_BURST = 15
# Of those, the realtime hub's vehicle requests (one a round at most, after
# its trip request, for the trips on a realtime pattern): one every ten
# seconds with a burst of 6, where a feed's round is a minute. Refused,
# the trips have no vehicle that round, nothing else.
VEHICLE_RATE = 0.1
VEHICLE_BURST = 6
# Of those, the departure boards of the Volán, city and MÁV cards
# (planner_board.py: their stop lookups and boards), asked first for those
# cards, every card's board shared for its own TTL: one every five seconds
# with a burst of 12. Refused, the card reads its board from the shipped
# timetables or ELVIRA as before; never a token the delays need. Over it the
# boards take turns (planner_board._Turns).
BOARD_RATE = 0.2
BOARD_BURST = 12
# A trip whose first call is further ahead than this (seconds) has no
# vehicle to ask its route for: the MÁV trains on a realtime pattern not
# yet departed had none on any pattern (2026-11-19).
VEHICLE_LEAD = 5 * 60
# stopRelationship.status -> VehiclePosition.VehicleStopStatus.
_STATUS = {"INCOMING_AT": 0, "STOPPED_AT": 1, "IN_TRANSIT_TO": 2}
# A vehicle's position, naming its trip. No vehicle ids: they are plate
# numbers, and nothing here needs them.
_POSITION_FIELDS = (
    "vehiclePositions { lat lon heading speed lastUpdated stopRelationship { status stop { gtfsId } } trip { gtfsId } }"
)
# Per trip: its route, its calls on the service date with their realtime
# times (seconds after serviceDay, an epoch), and its pattern's code and
# vehicles. Almost every MÁV trip of the day (MODIFIED, UPDATED, even
# with delay 0) has a realtime pattern ("1:V3775_106::rt#2975") that
# lists no vehicle: they are on its route's scheduled patterns, asked by
# the route in a request of their own (build_vehicle_query).
_TRIP_FIELDS = (
    "gtfsId route { gtfsId } "
    "stoptimesForDate(serviceDate: $%s) { realtime realtimeState realtimeArrival realtimeDeparture "
    "arrivalDelay departureDelay serviceDay stop { gtfsId } } "
    "pattern { code " + _POSITION_FIELDS + " }"
)
_ROUTE_FIELDS = "patterns { " + _POSITION_FIELDS + " }"
# A realtime pattern's code: the scheduled one's route plus "::rt#".
_RT_PATTERN = "::rt#"
# A serviceDay the planner can mean (2000-2100), the seconds after it a
# call can have (a day early to two days on) and a delay (two days either
# way), as mavplusz_board reads its answers; a vehicle's lastUpdated is an
# epoch of those years too. Anything else is a broken or hostile answer,
# no time: an int past 64 bits in the hub's answer fails Home Assistant's
# JSON of the whole realtime service response (orjson), every trip of it,
# every poll while the answer is cached.
DAY_MIN = 946684800
DAY_MAX = 4102444800
SECONDS_MIN = -86400
SECONDS_MAX = 2 * 86400


class TooLarge(ValueError):
    """An answer over the cap fetch() was given (read no further)."""


_HTTP_STATUS = re.compile(r"^HTTP (\d{3})$")


def planner_down(err: BaseException) -> bool:
    """Whether a planner request's error says the planner is failing, so
    that nobody should ask it for a while (PlannerLimiter.failed): no
    answer, a timeout, HTTP 5xx, 429 or 403, an HTTP 200 that is not JSON
    (a maintenance or Cloudflare page). Not so an error of that request
    alone, which the next request with other trips does not share: an
    answer over its cap (TooLarge) or nested too deep, one not decoded
    within the request's timeout (DecodeTimeout), another HTTP status, an
    answer of the wrong shape or a GraphQL error without a path
    (parse_response's ValueError), nor a bug of the code reading it
    (parse_bug: a TypeError, KeyError and the like).
    mavplusz_board's _post reads fetch()'s errors the same way."""
    if isinstance(err, (json.JSONDecodeError, UnicodeDecodeError)):
        return True
    if isinstance(err, (aiohttp.ClientError, asyncio.TimeoutError, OSError)):
        return True
    match = _HTTP_STATUS.match(str(err)) if isinstance(err, ValueError) and not isinstance(err, TooLarge) else None
    if match is None:
        return False
    status = int(match.group(1))
    return status >= 500 or status in (403, 429)


# What reading an answer raises only when the code reading it is wrong:
# every answer of the wrong shape is a ValueError of parse_response,
# parse_routes and parse_vehicles (and of mavplusz_board's parsers), and
# _num, _int and the bounds (_day, _seconds, _delay) read every number,
# however big, without raising. parse_bug.
PARSE_BUGS: tuple[type[BaseException], ...] = (TypeError, KeyError, AttributeError, IndexError, OverflowError)


def parse_bug(err: BaseException) -> bool:
    """Whether a planner request's error is a bug of this integration's
    reading of the answer (PARSE_BUGS), not the planner's nor the answer's.
    Neither an outage (planner_down) nor quiet: the request is backed off
    as one failing on its own (never counted as one of the hub's requests
    failing in a row that make an outage: the planner answered), and a
    warning with the traceback is logged once an hour for each place of
    the code it is raised at (ParseBugLog: realtime's _mav_bug,
    mavplusz_board's _post and, for one trip of a batch of trip details,
    _send_chunk), so a release that reads every answer wrongly does not
    move all MÁV realtime to the feeds without a word."""
    return isinstance(err, PARSE_BUGS)


# A bug of the reading code (parse_bug) is warned about once this long for
# each place it is raised at (ParseBugLog), at most MAX_PARSE_BUGS places.
PARSE_BUG_TTL = 3600
MAX_PARSE_BUGS = 64


class ParseBugLog:
    """The warnings of the bugs of this integration's reading of the
    planner's answers (parse_bug), the realtime hub's and the BKK boards'
    alike: warn(scope, err, message, *args) logs message % args as a
    warning with err's traceback once per (scope, err's type, the file and
    line it was raised at) per PARSE_BUG_TTL.

    Not ended by an answer read: most such bugs are a shape of one trip's
    or one stop's data only (a field the planner leaves out for that one),
    and every other answer of the scope is read meanwhile, so a warning
    "once until an answer is read again" came again with every request of
    that trip, 60 tracebacks an hour. Another bug, or the same raised
    elsewhere, is warned about at once all the same."""

    def __init__(self, logger: logging.Logger, *, monotonic: upstream.Monotonic = upstream.monotonic) -> None:
        self._log = upstream.OutageLog(logger, monotonic=monotonic, ttl=PARSE_BUG_TTL, max_entries=MAX_PARSE_BUGS)

    @staticmethod
    def where(err: BaseException) -> tuple[str, int]:
        """The file and line err was raised at (its traceback's last
        frame); ("", 0) for one never raised."""
        tb = err.__traceback__
        if tb is None:
            return "", 0
        while tb.tb_next is not None:
            tb = tb.tb_next
        return tb.tb_frame.f_code.co_filename, tb.tb_lineno

    def warn(self, scope: str, err: BaseException, message: str, *args: object) -> None:
        self._log.failed((scope, type(err), *self.where(err)), message, *args, exc_info=err)


# The least time fetch() gives a decode, whatever is left of the request's
# timeout (its answer is waited for this much less: see there).
DECODE_MIN = 1.0


class DecodeTimeout(ValueError):
    """The planner answered, but decoding the answer (fetch()'s decode,
    in the executor) took the rest of the request's timeout (DECODE_MIN
    at least): that request's failure, not the planner's (planner_down),
    and not its answer's fault either (mavplusz_board holds the stop back
    for BOARD_TTL only)."""


class _Refused(Exception):
    """A token bucket of PlannerLimiter was empty (never leaves it)."""


class PlannerLimiter:
    """The one rate limit and the one backoff of every request to the planner.

    The realtime hub and the BKK boards (mavplusz_board.PlannerBoards) ask
    the same server; with a bucket and a backoff each, they asked it twice
    as often as documented, and one kept asking while the other had found
    it down. Home Assistant makes one of these (__init__._planner_limiter)
    and hands it to both; each takes its tokens through a client().

    A request takes a token of the total; one of the BKK fallback also one
    of its share (FALLBACK_RATE), first, the hub's vehicle requests one
    of theirs (VEHICLE_RATE) and the cards' departure boards one of theirs
    (BOARD_RATE), so a refused fallback, vehicle or board request never
    spends a token the delays need; every bucket is checked before
    any is taken from, so a request the total refuses spends no token of
    its share either. A token may be reserved ahead (PlannerClient.reserve)
    and refunded when its request never goes. After a failure nobody asks for
    the seconds the failing requester gives (the longer one wins); the
    vehicle requests never set one (realtime's _mav_vehicles).

    enabled says whether the planner may be asked at all (the integration's
    "Live data from MÁV's planner" option, __init__._planner_limiter), read at every
    take(): turned off, nobody gets a token, so a request already on its
    way to one (a hub round queued for its lock, a board's trip details
    waiting for their batch) is not sent either, whoever made it.
    """

    def __init__(
        self,
        *,
        rate: float = PLANNER_RATE,
        burst: int = PLANNER_BURST,
        fallback_rate: float = FALLBACK_RATE,
        fallback_burst: int = FALLBACK_BURST,
        vehicle_rate: float = VEHICLE_RATE,
        vehicle_burst: int = VEHICLE_BURST,
        board_rate: float = BOARD_RATE,
        board_burst: int = BOARD_BURST,
        monotonic: upstream.Monotonic = upstream.monotonic,
        enabled: Callable[[], bool] = lambda: True,
    ) -> None:
        self._monotonic = monotonic
        self._enabled = enabled
        self._retry_at = -1e18
        self._total = upstream.TokenBucket(
            rate,
            burst,
            refused=_Refused,
            log_refused=lambda count: _LOGGER.warning(
                "mavplusz.hu requests over the integration's rate limit (%.2f/s, burst %d): "
                "%d refused since the last such line",
                rate,
                burst,
                count,
            ),
            monotonic=monotonic,
        )
        self._fallback = upstream.TokenBucket(
            fallback_rate,
            fallback_burst,
            refused=_Refused,
            log_refused=lambda count: _LOGGER.warning(
                "mavplusz.hu requests for BKK boards while FUTÁR fails over the integration's rate limit "
                "(%.2f/s, burst %d): %d refused since the last such line",
                fallback_rate,
                fallback_burst,
                count,
            ),
            monotonic=monotonic,
        )
        # Refused vehicle requests are expected (a busy minute): debug only.
        self._vehicles = upstream.TokenBucket(
            vehicle_rate,
            vehicle_burst,
            refused=_Refused,
            log_refused=lambda count: _LOGGER.debug(
                "mavplusz.hu vehicle requests over their share (%.2f/s, burst %d): %d refused",
                vehicle_rate,
                vehicle_burst,
                count,
            ),
            monotonic=monotonic,
        )

        # Refused board requests leave the card on its timetables: logged
        # like the fallback's, a dashboard of many boards over its share.
        self._boards = upstream.TokenBucket(
            board_rate,
            board_burst,
            refused=_Refused,
            log_refused=lambda count: _LOGGER.warning(
                "mavplusz.hu requests for departure boards over the integration's rate limit "
                "(%.2f/s, burst %d): %d refused since the last such line",
                board_rate,
                board_burst,
                count,
            ),
            monotonic=monotonic,
        )

    def backing_off(self) -> bool:
        """Nobody asks now: a request failed within the backoff it set, or
        the planner may not be asked at all (enabled)."""
        return not self._enabled() or self._monotonic() < self._retry_at

    def failed(self, seconds: float) -> None:
        """A request failed: no request for seconds (or the backoff already set, if longer)."""
        self._retry_at = max(self._retry_at, self._monotonic() + seconds)

    def _buckets(self, fallback: bool, vehicles: bool, boards: bool = False) -> list[upstream.TokenBucket]:
        shares = ((self._fallback, fallback), (self._vehicles, vehicles), (self._boards, boards), (self._total, True))
        return [b for b, on in shares if on]

    def available(self, *, fallback: bool = False, vehicles: bool = False, boards: bool = False) -> bool:
        """Whether take() would let a request go now; takes nothing."""
        return not self.backing_off() and all(b.available() for b in self._buckets(fallback, vehicles, boards))

    def take(
        self,
        *,
        fallback: bool = False,
        vehicles: bool = False,
        boards: bool = False,
        quiet: bool = False,
        ahead: int = 0,
    ) -> bool:
        """Whether a request may go now; it then has its token(s). False
        while backing off or turned off (not counted as refused) or over a
        limit (logged,
        unless quiet: a token asked for ahead, PlannerClient.reserve). Every
        bucket is checked before any is taken from: a request one of them
        refuses spends no token of the others, nor of that one (refilled
        since it was checked, it would hand one out to a request refused).
        ahead: so many requests refused before go first, and one that would
        leave no token for them is refused; half a bucket is held for them
        at most, as some may never be asked again."""
        if self.backing_off():
            return False
        buckets = self._buckets(fallback, vehicles, boards)
        for bucket in buckets:
            if not bucket.available() or (ahead and bucket.tokens() < 1 + min(ahead, bucket._burst // 2)):
                if not quiet:
                    try:
                        bucket._refuse()  # counted and logged, no token taken
                    except _Refused:
                        pass
                return False
        for bucket in buckets:
            bucket.take()
        return True

    def refund(self, *, fallback: bool = False, vehicles: bool = False, boards: bool = False) -> None:
        """The token(s) of a take() whose request was not sent go back."""
        for bucket in self._buckets(fallback, vehicles, boards):
            bucket.refund()

    def client(
        self,
        refused: Callable[[], BaseException],
        *,
        fallback: bool = False,
        vehicles: bool = False,
        boards: bool = False,
    ) -> PlannerClient:
        """The limiter as one requester sees it: take() raises refused()."""
        return PlannerClient(self, refused, fallback, vehicles, boards)


class PlannerClient:
    """One requester's handle on the shared PlannerLimiter (its client())."""

    def __init__(
        self,
        limiter: PlannerLimiter,
        refused: Callable[[], BaseException],
        fallback: bool,
        vehicles: bool = False,
        boards: bool = False,
    ) -> None:
        self.limiter = limiter
        self._refused = refused
        self._shares = {"fallback": fallback, "vehicles": vehicles, "boards": boards}

    def take(self, ahead: int = 0) -> None:
        """A token for one request now, or refused() at once; ahead: the
        requests to leave a token for (PlannerLimiter.take)."""
        if not self.limiter.take(**self._shares, ahead=ahead):
            raise self._refused()

    def available(self) -> bool:
        """Whether take() would get a token now (not backing off, every
        bucket of this requester's with one); takes none."""
        return self.limiter.available(**self._shares)

    def reserve(self) -> bool:
        """take() for a request that may follow (FUTÁR's fallback, asked
        for before FUTÁR is cut short): a refusal is no error and not
        logged. refund() gives the token(s) back if the request never goes."""
        return self.limiter.take(**self._shares, quiet=True)

    def refund(self) -> None:
        self.limiter.refund(**self._shares)

    def backing_off(self) -> bool:
        return self.limiter.backing_off()

    def failed(self, seconds: float) -> None:
        self.limiter.failed(seconds)


class TripKey(NamedTuple):
    """One trip to ask for: the planner's id, the service date (YYYYMMDD),
    and the feed prefix its ids are stripped of."""

    gtfs_id: str
    date: str
    prefix: str


class RouteKey(NamedTuple):
    """One route's trips to list: the planner's route id (prefix + the
    card's route), the service date, the feed prefix. starts: list each
    trip's first scheduled departure too (Started), for a feed whose trip
    ids do not carry their start (route_name: Volán, the route found by
    its name, build_agency_query). An agency's route list (build_agency_query)
    is keyed alike: the agency's id, no date."""

    gtfs_id: str
    date: str
    prefix: str
    starts: bool = False


class Started(NamedTuple):
    """A trip of a starts route list (RouteKey.starts): its planner id and
    its first scheduled departure, in minutes after the service day's
    midnight (past 1440 for one after midnight, as GTFS times)."""

    gtfs_id: str
    start: int


class TripResult(NamedTuple):
    """What the planner said of one trip; both None for a trip it runs with
    no realtime data on that date. ends is the epoch of the run's last call
    that date (its realtime time, the scheduled one without realtime), None
    when it lists no call: the hub tells a past day's run that is over from
    one still on its way by it (realtime._query_mavplusz)."""

    trip_update: realtime.TripUpdate | None
    vehicle: realtime.Vehicle | None
    ends: int | None = None
    # The planner's route id (prefix kept) and whether the trip's pattern
    # is a realtime one (_RT_PATTERN), whose vehicles must be asked by the
    # route (build_vehicle_query).
    route: str = ""
    rt_pattern: bool = False
    # The epoch of the run's first call that date, as ends the last one's.
    starts: int | None = None


def gtfs_id(trip_id: str, prefix: str) -> str:
    """The planner's id of a card's trip id, with or without the prefix."""
    return prefix + realtime._strip(trip_id, prefix)


def valid_date(value: Any) -> bool:
    """value is a calendar day as YYYYMMDD (20261340 is not: the planner
    answers such a date with an error)."""
    if not (isinstance(value, str) and _DATE.match(value)):
        return False
    try:
        datetime.strptime(value, "%Y%m%d")
    except ValueError:
        return False
    return True


def service_date(wanted: Any, now: float) -> str:
    """The card's date when it is a real YYYYMMDD day, else today in Budapest."""
    if valid_date(wanted):
        return wanted
    return datetime.fromtimestamp(now, BUDAPEST).strftime("%Y%m%d")


def build_query(trips: Sequence[TripKey]) -> dict[str, Any]:
    """The aliased GraphQL request body for trips: alias tN is trips[N].
    The ids and dates go in as variables, never into the query text."""
    dates: dict[str, str] = {}
    decl: list[str] = []
    parts: list[str] = []
    variables: dict[str, str] = {}
    for date in dict.fromkeys(t.date for t in trips):
        name = f"d{len(dates)}"
        dates[date] = name
        decl.append(f"${name}: String")
        variables[name] = date
    for i, t in enumerate(trips):
        decl.append(f"$t{i}: String!")
        variables[f"t{i}"] = t.gtfs_id
        parts.append(f"t{i}: trip(id: $t{i}) {{ {_TRIP_FIELDS % dates[t.date]} }}")
    return {"query": f"query({', '.join(decl)}) {{ {' '.join(parts)} }}", "variables": variables}


def build_vehicle_query(routes: Sequence[str]) -> dict[str, Any]:
    """The aliased request for the vehicles on every pattern of each route
    (planner route ids, prefix kept): alias rN is routes[N]."""
    decl = [f"$r{i}: String!" for i in range(len(routes))]
    parts = [f"r{i}: route(id: $r{i}) {{ {_ROUTE_FIELDS} }}" for i in range(len(routes))]
    variables = {f"r{i}": r for i, r in enumerate(routes)}
    return {"query": f"query({', '.join(decl)}) {{ {' '.join(parts)} }}", "variables": variables}


def parse_vehicles(doc: Any, routes: Sequence[str]) -> dict[str, list[dict[str, Any]]]:
    """Per route of build_vehicle_query(routes): the raw positions on its
    patterns (none for a route the planner does not know, nor for one an
    error names). Errors and missing aliases as in parse_response."""
    aliases = [f"r{i}" for i in range(len(routes))]
    data, failed = _alias_data(doc, aliases)
    out: dict[str, list[dict[str, Any]]] = {}
    for alias, route in zip(aliases, routes):
        if alias in failed:
            out[route] = []
            continue
        if alias not in data:
            raise ValueError(f"answer without {alias}")
        out[route] = _route_positions(data[alias])
    return out


def answer_sizes(doc: Any, routes: Sequence[str]) -> dict[str, int]:
    """Per route of a parse_vehicles answer: the bytes of its alias, as
    compact JSON (what RouteSizes learns), reckoned from its patterns and
    positions (PATTERN_BYTES, POSITION_BYTES): the answer, up to
    VEHICLE_MAX_BYTES, is not encoded again on the event loop to weigh
    it. No size for an alias it lacks or one an error names (its null says
    nothing of the route's size)."""
    aliases = [f"r{i}" for i in range(len(routes))]
    data, failed = _alias_data(doc, aliases)
    out: dict[str, int] = {}
    for alias, route in zip(aliases, routes):
        if alias not in data or alias in failed:
            continue
        patterns = data[alias].get("patterns") if isinstance(data[alias], dict) else None
        patterns = patterns if isinstance(patterns, list) else []
        positions = len(_route_positions(data[alias]))
        out[route] = ROUTE_BYTES + len(patterns) * PATTERN_BYTES + positions * POSITION_BYTES
    return out


def needs_route_vehicles(res: TripResult | None, now: float | None = None) -> bool:
    """A live trip on a realtime pattern without its vehicle: its vehicle is
    on its route's scheduled patterns (build_vehicle_query). With now (an
    epoch), not one whose first call is over VEHICLE_LEAD ahead (no
    vehicle runs it yet), nor one whose last call is over
    realtime.MAX_POSITION_AGE ago (last night's run, finished: a vehicle
    naming its trip id is today's run's, _vehicle)."""
    if now is not None and res is not None:
        if res.starts is not None and res.starts > now + VEHICLE_LEAD:
            return False
        if res.ends is not None and res.ends + realtime.MAX_POSITION_AGE < now:
            return False
    return bool(
        res is not None and res.trip_update is not None and res.vehicle is None and res.rt_pattern and res.route
    )


def add_vehicles(
    results: dict[TripKey, TripResult | None], positions: Sequence[dict[str, Any]], now: float
) -> dict[TripKey, TripResult | None]:
    """results with a vehicle from positions (a route request's) for each
    trip needs_route_vehicles at now (the round's epoch); one live run per
    vehicle, as parse_response."""
    out = dict(results)
    for key, res in results.items():
        if needs_route_vehicles(res, now):
            vehicle = _vehicle(positions, key, realtime._strip(res.route, key.prefix), now)
            if vehicle is not None:
                out[key] = res._replace(vehicle=vehicle)
    _one_run(out)
    return out


class RouteSizes:
    """What the routes' vehicle answers weighed, so a request of them stays
    under VEHICLE_MAX_BYTES whatever the hour: per route its last answer's
    bytes (answer_sizes), a route of an answer over the cap its share of
    the cap at least (one route alone over it is HUGE_ROUTE_BYTES and more,
    so it is left out), each forgotten after ROUTE_SIZE_TTL. pick() takes
    the least recently asked first, so every route gets its turn."""

    def __init__(self, monotonic: upstream.Monotonic = upstream.monotonic) -> None:
        self._monotonic = monotonic
        # route -> (bytes, when last asked); the least recently asked first.
        self._sizes: dict[str, tuple[int, float]] = {}

    def size(self, route: str) -> int:
        hit = self._sizes.get(route)
        if hit is None or self._monotonic() - hit[1] >= ROUTE_SIZE_TTL:
            return UNSEEN_ROUTE_BYTES
        return hit[0]

    def pick(self, routes: Sequence[str]) -> list[str]:
        """The routes of one request: no huge one, at most
        MAX_ROUTES_PER_REQUEST, together within VEHICLE_BUDGET_BYTES."""
        now = self._monotonic()
        for r in [r for r, (_b, at) in self._sizes.items() if now - at >= ROUTE_SIZE_TTL]:
            del self._sizes[r]
        wanted = sorted(dict.fromkeys(routes), key=lambda r: self._sizes[r][1] if r in self._sizes else -1e18)
        out: list[str] = []
        total = 0
        for route in wanted:
            size = self.size(route)
            if size > HUGE_ROUTE_BYTES or total + size > VEHICLE_BUDGET_BYTES:
                continue
            out.append(route)
            total += size
            if len(out) >= MAX_ROUTES_PER_REQUEST:
                break
        return out

    def asked(self, routes: Sequence[str], sizes: dict[str, int] | None = None, *, too_large: bool = False) -> None:
        """routes were asked: sizes is what each weighed; too_large, the
        answer went over VEHICLE_MAX_BYTES (each at least its share)."""
        now = self._monotonic()
        for route in routes:
            if too_large:
                # A route over the cap alone is huge whatever the cap.
                alone = HUGE_ROUTE_BYTES + 1 if len(routes) == 1 else 0
                size = max(self.size(route), VEHICLE_MAX_BYTES // len(routes) + 1, alone)
            elif sizes is not None and route in sizes:
                size = sizes[route]
            else:
                size = self.size(route)
            self._sizes.pop(route, None)
            self._sizes[route] = (size, now)
        while len(self._sizes) > MAX_ROUTE_SIZES:
            del self._sizes[next(iter(self._sizes))]


def build_route_query(routes: Sequence[RouteKey]) -> dict[str, Any]:
    """The aliased request listing each route's trip ids on its service
    date (alias rN is routes[N]): every pattern's tripsForDate. The OTP city
    trip ids carry their start (10842_1943_081900_AZN starts at 08:19), so
    the ids alone match a card's route + start, as on the jbb feeds."""
    dates: dict[str, str] = {}
    decl: list[str] = []
    parts: list[str] = []
    variables: dict[str, str] = {}
    for date in dict.fromkeys(r.date for r in routes):
        name = f"d{len(dates)}"
        dates[date] = name
        decl.append(f"${name}: String")
        variables[name] = date
    for i, r in enumerate(routes):
        decl.append(f"$r{i}: String!")
        variables[f"r{i}"] = r.gtfs_id
        d = dates[r.date]
        # A starts route's trips with their first departure: the Volán
        # trip ids (hkir_3870_545-4) carry no start.
        trip = f"gtfsId departureStoptime(serviceDate: ${d}) {{ scheduledDeparture }}" if r.starts else "gtfsId"
        parts.append(f"r{i}: route(id: $r{i}) {{ patterns {{ tripsForDate(serviceDate: ${d}) {{ {trip} }} }} }}")
    return {"query": f"query({', '.join(decl)}) {{ {' '.join(parts)} }}", "variables": variables}


def build_agency_query(agencies: Sequence[RouteKey]) -> dict[str, Any]:
    """The aliased request listing each agency's routes (alias aN is
    agencies[N], its gtfs_id the planner's agency id): a route_name feed's
    card names a route by its short name only ("3870"), whose planner id
    (hkir:hkir_V-R-200-3870) is not the prefix plus the name. One agency
    per Volánbusz town network (hkir:hkir_V-25584, Győr) and one for the
    intercity coaches (hkir:hkir_V, about 2,800 routes, 160 kB), kept for
    hours: the routes change with the timetable only."""
    decl: list[str] = []
    parts: list[str] = []
    variables: dict[str, str] = {}
    for i, a in enumerate(agencies):
        decl.append(f"$a{i}: String!")
        variables[f"a{i}"] = a.gtfs_id
        parts.append(f"a{i}: agency(id: $a{i}) {{ routes {{ gtfsId shortName }} }}")
    return {"query": f"query({', '.join(decl)}) {{ {' '.join(parts)} }}", "variables": variables}


def parse_agencies(
    doc: Any, agencies: Sequence[RouteKey], failed: set[RouteKey] | None = None
) -> dict[RouteKey, dict[str, tuple[str, ...]] | None]:
    """Per agency of build_agency_query(agencies): its routes' planner ids
    by short name (two routes may share one: 715 of the intercity coaches),
    or None for an agency the planner does not know; errors and the wrong
    shape as in parse_routes."""
    data, errors = _alias_data(doc, [f"a{i}" for i in range(len(agencies))])
    out: dict[RouteKey, dict[str, tuple[str, ...]] | None] = {}
    for i, key in enumerate(agencies):
        alias = f"a{i}"
        if alias in errors:
            if failed is not None:
                failed.add(key)
            continue
        if alias not in data:
            raise ValueError(f"answer without {alias}")
        agency = data[alias]
        if agency is None:
            out[key] = None
            continue
        routes = agency.get("routes") if isinstance(agency, dict) else None
        if not isinstance(routes, list):
            if failed is not None:
                failed.add(key)
            continue
        names: dict[str, list[str]] = {}
        for route in routes:
            gid = _gid(route)
            name = _str(route.get("shortName")).strip() if isinstance(route, dict) else ""
            if gid and name:
                names.setdefault(name, []).append(gid)
        out[key] = {name: tuple(dict.fromkeys(ids)) for name, ids in names.items()}
    return out


def parse_routes(
    doc: Any, routes: Sequence[RouteKey], failed: set[RouteKey] | None = None
) -> dict[RouteKey, tuple[str | Started, ...] | None]:
    """Per route of build_route_query(routes): its trip ids that day (the
    planner's, prefix kept; a starts route's as Started, a trip without
    its first departure left out), or None for a route the planner does not know;
    a route an error names or whose alias is of the wrong shape is not in
    the result, and goes into failed. Errors and missing aliases as in
    parse_response."""
    data, errors = _alias_data(doc, [f"r{i}" for i in range(len(routes))])
    out: dict[RouteKey, tuple[str, ...] | None] = {}
    for i, key in enumerate(routes):
        alias = f"r{i}"
        if alias in errors:
            if failed is not None:
                failed.add(key)
            continue
        if alias not in data:
            raise ValueError(f"answer without {alias}")
        route = data[alias]
        if route is None:
            out[key] = None
            continue
        if not isinstance(route, dict):
            # This route's answer alone: the others are still answers.
            if failed is not None:
                failed.add(key)
            continue
        ids: list[str | Started] = []
        patterns = route.get("patterns")
        for pattern in patterns if isinstance(patterns, list) else ():
            trips = pattern.get("tripsForDate") if isinstance(pattern, dict) else None
            for trip in trips if isinstance(trips, list) else ():
                gid = _gid(trip)
                if not gid:
                    continue
                if not key.starts:
                    ids.append(gid)
                    continue
                first = trip.get("departureStoptime")
                seconds = _seconds(first.get("scheduledDeparture")) if isinstance(first, dict) else None
                if seconds is not None and seconds >= 0:
                    ids.append(Started(gid, seconds // 60))
        out[key] = tuple(dict.fromkeys(ids))
    return out


def trips_starting(trip_ids: Sequence[str | Started], prefix: str, start: int) -> list[str]:
    """The trip ids whose start is start minutes after midnight, modulo a
    day as on the jbb feeds: a Started's own, else HHMMSS in the id
    (realtime._start_minutes)."""
    out = []
    for item in trip_ids:
        if isinstance(item, Started):
            gid, minutes = item.gtfs_id, item.start
        else:
            gid, minutes = item, realtime._start_minutes(realtime._strip(item, prefix))
        if minutes is not None and minutes % 1440 == start % 1440:
            out.append(gid)
    return list(dict.fromkeys(out))


async def fetch(
    session: aiohttp.ClientSession,
    body: dict[str, Any],
    *,
    user_agent: str | None = None,
    timeout: aiohttp.ClientTimeout | None = None,
    cap: int = MAX_RESPONSE_BYTES,
    decode: Callable[[bytearray], Any] | None = None,
) -> Any:
    """POST body to the planner; the decoded JSON answer. ValueError on an
    HTTP error or a non-JSON answer, TooLarge (one) on an oversized one. user_agent and timeout
    default to realtime's (read per call: realtime imports this module).

    decode, when given, is awaited with the answer's bytes in place of
    decoding them here, and what it gives is the answer: the caller decodes
    (and may parse) a large one off the event loop (mavplusz_board's boards
    and trip details). What it raises is its caller's to handle; a
    RecursionError (nested too deep) is a ValueError here as well. It runs
    after aiohttp's timeout is over (the answer is in), so it gets what is
    left of timeout.total and no more: past it DecodeTimeout, the
    request's own failure (the planner did answer), and the caller's round
    goes on without it. Its answer is waited for DECODE_MIN less than
    timeout.total (half of one under twice that), and the decode has that
    at least whenever the answer came: one whose last bytes came just
    before the timeout had next to nothing left for its decode, a
    DecodeTimeout for a slow network. The whole takes timeout.total at
    most all the same (the BKK boards' answer() is timed by it). Only a
    timeout's total is read. An executor job it awaits runs to its end
    all the same; the request no longer waits for it."""
    timeout = timeout or realtime.FETCH_TIMEOUT
    loop = asyncio.get_running_loop()
    began = loop.time()
    floor = 0.0
    wait = timeout
    if decode is not None and timeout.total is not None:
        floor = min(DECODE_MIN, timeout.total / 2)
        wait = aiohttp.ClientTimeout(total=timeout.total - floor)
    headers = {
        "User-Agent": user_agent or realtime.USER_AGENT,
        "Content-Type": "application/json",
        "Accept": "application/json",
    }
    async with session.post(
        URL, data=json.dumps(body).encode(), headers=headers, timeout=wait, allow_redirects=False
    ) as resp:
        if resp.status != 200:
            raise ValueError(f"HTTP {resp.status}")
        length = getattr(resp, "content_length", None)
        if length is not None and length > cap:
            raise TooLarge(f"{length} bytes, over {cap}")
        # One buffer, not chunks joined into a second copy of the body.
        data = bytearray()
        async for chunk in resp.content.iter_chunked(65536):
            if len(data) + len(chunk) > cap:
                raise TooLarge(f"over {cap} bytes")
            data += chunk
    try:
        if decode is not None:
            left = None if timeout.total is None else max(timeout.total - (loop.time() - began), floor)
            cut = asyncio.timeout(left)
            try:
                async with cut:
                    return await decode(data)
            except TimeoutError:
                if not cut.expired():
                    raise
                raise DecodeTimeout(f"answer not decoded within {timeout.total} s") from None
        return jsonsafe.loads(data)
    except RecursionError:
        # Nested deeper than the decoder goes: not an answer, and the
        # caller's failure path is the one for ValueError.
        raise ValueError("answer nested too deep") from None


def _str(value: Any) -> str:
    return value if isinstance(value, str) and len(value) <= realtime.MAX_STRING else ""


def _int(value: Any) -> int | None:
    return value if isinstance(value, int) and not isinstance(value, bool) else None


def _num(value: Any) -> float | None:
    """A JSON number as a finite float, else None: not a bool, NaN or an
    infinity, nor an int no float holds. JSON allows any digits, and
    float(10 ** 400) raises OverflowError, which failed the hub's whole
    realtime service call every poll while such a vehicle was on a route
    (mavplusz_board reads its numbers by this one too)."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    try:
        out = float(value)
    except (OverflowError, ValueError):
        return None
    return out if out == out and abs(out) != float("inf") else None


def _gid(obj: Any) -> str:
    return _str(obj.get("gtfsId")) if isinstance(obj, dict) else ""


def _day(value: Any) -> int | None:
    """A serviceDay (DAY_MIN-DAY_MAX), else None; an epoch alike."""
    day = _int(value)
    return day if day is not None and DAY_MIN <= day <= DAY_MAX else None


def _seconds(value: Any) -> int | None:
    """Seconds after a serviceDay (SECONDS_MIN-SECONDS_MAX), else None."""
    seconds = _int(value)
    return seconds if seconds is not None and SECONDS_MIN <= seconds <= SECONDS_MAX else None


def _delay(value: Any) -> int | None:
    """A delay in seconds, two days either way at most, else None."""
    delay = _int(value)
    return delay if delay is not None and -SECONDS_MAX <= delay <= SECONDS_MAX else None


def _epoch(day: int | None, seconds: int | None) -> int | None:
    return day + seconds if day is not None and seconds is not None else None


def _stop_update(st: dict[str, Any], prefix: str) -> realtime.StopUpdate:
    stop_id = realtime._strip(_gid(st.get("stop")), prefix)
    if st.get("realtime") is not True:
        # A scheduled time with delay 0 is no prediction.
        return realtime.StopUpdate(stop_id, None, None, None, None, None, 0)
    if st.get("realtimeState") == "CANCELED":
        return realtime.StopUpdate(stop_id, None, None, None, None, None, 1)
    day = _day(st.get("serviceDay"))
    return realtime.StopUpdate(
        stop_id,
        None,
        _delay(st.get("arrivalDelay")),
        _epoch(day, _seconds(st.get("realtimeArrival"))),
        _delay(st.get("departureDelay")),
        _epoch(day, _seconds(st.get("realtimeDeparture"))),
        0,
    )


def _positions(trip: Any) -> list[dict[str, Any]]:
    """The raw vehicle positions on an alias's pattern."""
    pattern = trip.get("pattern") if isinstance(trip, dict) else None
    positions = pattern.get("vehiclePositions") if isinstance(pattern, dict) else None
    return [vp for vp in positions if isinstance(vp, dict)] if isinstance(positions, list) else []


def _route_positions(route: Any) -> list[dict[str, Any]]:
    """The raw vehicle positions on every pattern of a route alias."""
    patterns = route.get("patterns") if isinstance(route, dict) else None
    return [vp for pattern in patterns if isinstance(pattern, dict) for vp in _positions({"pattern": pattern})] if isinstance(patterns, list) else []


def _rt_pattern(trip: dict[str, Any]) -> bool:
    pattern = trip.get("pattern")
    return isinstance(pattern, dict) and _RT_PATTERN in _str(pattern.get("code"))


def _vehicle(
    positions: Sequence[dict[str, Any]], key: TripKey, route_id: str, now: float | None = None
) -> realtime.Vehicle | None:
    """The newest of the positions that name this very trip.

    Matched by trip id alone: OTP's VehiclePosition names its trip but not
    the trip's service date, so another day's run of the id cannot be told
    apart here. parse_trip only asks for one when the date's run has
    realtime calls, so a vehicle is attached only to a run that is live
    (and parse_response to one run of the id).

    A lastUpdated that is no epoch of DAY_MIN-DAY_MAX is no timestamp; with
    now (the request's epoch), a position stamped more than
    realtime.MAX_POSITION_AHEAD after it is none at all: it would never
    grow old (realtime._vehicle_json) and always be the newest here."""
    best: realtime.Vehicle | None = None
    for vp in positions:
        if _gid(vp.get("trip")) != key.gtfs_id:
            continue
        lat, lon = _num(vp.get("lat")), _num(vp.get("lon"))
        if lat is None or lon is None:
            continue
        if not (-90.0 <= lat <= 90.0 and -180.0 <= lon <= 180.0) or (lat == 0.0 and lon == 0.0):
            continue
        rel = vp.get("stopRelationship")
        rel = rel if isinstance(rel, dict) else {}
        ts = _day(vp.get("lastUpdated"))
        if ts is not None and now is not None and ts > now + realtime.MAX_POSITION_AHEAD:
            continue
        if best is not None and (ts is None or (best.timestamp is not None and ts <= best.timestamp)):
            continue
        best = realtime.Vehicle(
            realtime._strip(key.gtfs_id, key.prefix),
            key.date,
            route_id,
            lat,
            lon,
            _num(vp.get("heading")),
            _num(vp.get("speed")),
            ts,
            realtime._strip(_gid(rel.get("stop")), key.prefix),
            _STATUS.get(_str(rel.get("status"))),
        )
    return best


def parse_trip(
    trip: Any, key: TripKey, positions: Sequence[dict[str, Any]] | None = None, now: float | None = None
) -> TripResult:
    """One alias's answer. A trip with no realtime call on the date has no
    update and no vehicle: the pattern's vehicle on this trip id is then
    another day's run of it. Every call CANCELED: the trip is canceled
    (TripDescriptor relationship 3); one CANCELED call among updated ones
    is that stop skipped (StopTimeUpdate relationship 1). positions are
    the vehicles to look for the trip's among, by default its own alias's
    pattern's (parse_response gives those of every alias); now as for
    _vehicle."""
    if not isinstance(trip, dict):
        raise ValueError("trip is not an object")
    route_gid = _gid(trip.get("route"))
    route_id = realtime._strip(route_gid, key.prefix)
    more = {"route": route_gid, "rt_pattern": _rt_pattern(trip)}
    calls = trip.get("stoptimesForDate")
    calls = [c for c in calls if isinstance(c, dict)] if isinstance(calls, list) else []
    calls = calls[: realtime.MAX_STOP_UPDATES]
    ends, starts = _ends(calls), _starts(calls)
    more["starts"] = starts
    if not any(c.get("realtime") is True or c.get("realtimeState") == "CANCELED" for c in calls):
        return TripResult(None, None, ends, **more)
    trip_id = realtime._strip(key.gtfs_id, key.prefix)
    if all(c.get("realtimeState") == "CANCELED" for c in calls):
        tu = realtime.TripUpdate(trip_id, key.date, route_id, 3, None, [])
        return TripResult(tu, None, ends, **more)
    stops = [_stop_update(c, key.prefix) for c in calls]
    tu = realtime.TripUpdate(trip_id, key.date, route_id, 0, None, stops)
    found = _vehicle(_positions(trip) if positions is None else positions, key, route_id, now)
    return TripResult(tu, found, ends, **more)


def _times(calls: list[dict[str, Any]]) -> list[int]:
    """The calls' times: realtimeArrival and -Departure are the scheduled
    times on a call without realtime data."""
    times = [
        _epoch(_day(c.get("serviceDay")), _seconds(c.get(f)))
        for c in calls
        for f in ("realtimeArrival", "realtimeDeparture")
    ]
    return [t for t in times if t is not None]


def _ends(calls: list[dict[str, Any]]) -> int | None:
    """The latest time of the calls."""
    return max(_times(calls), default=None)


def _starts(calls: list[dict[str, Any]]) -> int | None:
    """The earliest time of the calls."""
    return min(_times(calls), default=None)


def _data(doc: Any) -> dict[str, Any]:
    """An answer's data; any GraphQL error is a ValueError."""
    return _alias_data(doc, ())[0]


def _alias_data(doc: Any, aliases: Sequence[str]) -> tuple[dict[str, Any], set[str]]:
    """An aliased answer's data, and the aliases its GraphQL errors name.

    OTP answers an error in one alias (a DataFetchingException for a trip
    or date it cannot serve) with that alias null and the error's path
    beginning with it: only that alias has no answer. An error whose path
    names none of aliases (a validation error has no path) leaves the
    whole answer untrusted: ValueError."""
    if not isinstance(doc, dict):
        raise ValueError("answer is not an object")
    failed: set[str] = set()
    errors = doc.get("errors")
    if errors:
        known = set(aliases)
        for err in errors if isinstance(errors, list) else [errors]:
            path = err.get("path") if isinstance(err, dict) else None
            head = path[0] if isinstance(path, list) and path else None
            if isinstance(head, str) and head in known:
                failed.add(head)
                continue
            msg = err.get("message") if isinstance(err, dict) else err
            raise ValueError(f"GraphQL error: {str(msg)[:200]}")
    data = doc.get("data")
    if not isinstance(data, dict):
        raise ValueError("answer without data")
    return data, failed


def parse_response(
    doc: Any,
    trips: Sequence[TripKey],
    now: float | None = None,
    failed: set[TripKey] | None = None,
    bugs: list[BaseException] | None = None,
) -> dict[TripKey, TripResult | None]:
    """Per trip of build_query(trips): its TripResult, or None when the
    planner does not know the trip (a null alias); a trip a GraphQL error
    names by its alias (_alias_data) or whose alias is of the wrong shape
    (parse_trip's ValueError) is not in the result, and goes into failed:
    that trip has no answer, the others are answered, as mavplusz_board's
    parse_trips does (one trip of the wrong shape failed the whole answer,
    and with it every trip asked along with it, again after every
    backoff). Any other GraphQL error or a missing alias is a ValueError:
    the whole answer is not trusted. With bugs, a bug of the code reading
    one trip (PARSE_BUGS: a KeyError, a TypeError and the like, met by the
    shape of that trip's data alone) is that trip's failure too, the error
    added to bugs for the caller to warn about, as mavplusz_board's
    parse_trips does: let up, it failed the whole request, every trip asked
    with it, and only halving the request found the trip again, every time
    its split ran out (none at all while the hub took a run of failures for
    an outage). Without bugs it goes up as it is.

    A vehicle is looked for on every alias's pattern, not only on its
    trip's own: a trip the realtime data changed has a realtime pattern
    without vehicles (today's run of 741 on 2026-11-18,
    tests/fixtures/realtime/mavplusz_trains.json, whose vehicle came under
    the alias of its scheduled run the day before). Each position names
    its trip, and goes to one live run of it (_one_run). A trip still
    without one there is on its route's scheduled patterns
    (mavplusz_rt_pattern.json): needs_route_vehicles, add_vehicles. now
    (the request's epoch) as for _vehicle."""
    data, errors = _alias_data(doc, [f"t{i}" for i in range(len(trips))])
    raw: list[tuple[TripKey, Any]] = []
    for i, key in enumerate(trips):
        alias = f"t{i}"
        if alias in errors:
            if failed is not None:
                failed.add(key)
            continue
        if alias not in data:
            raise ValueError(f"answer without {alias}")
        raw.append((key, data[alias]))
    positions = [vp for _key, trip in raw for vp in _positions(trip)]
    out: dict[TripKey, TripResult | None] = {}
    for key, trip in raw:
        try:
            out[key] = None if trip is None else parse_trip(trip, key, positions, now)
        except ValueError:
            # Of the wrong shape: this trip's answer alone.
            if failed is not None:
                failed.add(key)
        except PARSE_BUGS as err:
            # This code's, met by this trip's data: for the caller to say.
            if bugs is None:
                raise
            bugs.append(err)
            if failed is not None:
                failed.add(key)
    _one_run(out)
    return out


def _span(tu: realtime.TripUpdate | None) -> tuple[int, int] | None:
    times = [t for u in (tu.stops if tu else ()) for t in (u.arr_time, u.dep_time) if t is not None]
    return (min(times), max(times)) if times else None


def _one_run(out: dict[TripKey, TripResult | None]) -> None:
    """A trip id asked for two days that are both live (last night's run
    still on its way, today's begun) has its one vehicle on one of them:
    the run whose calls its timestamp falls among (MAX_POSITION_AGE either
    side), else the nearest one, the later day on a tie."""
    by_id: dict[str, list[TripKey]] = {}
    for key, res in out.items():
        if res is not None and res.vehicle is not None:
            by_id.setdefault(key.gtfs_id, []).append(key)
    for keys in by_id.values():
        if len(keys) < 2:
            continue

        def distance(key: TripKey) -> float:
            res = out[key]
            ts, span = res.vehicle.timestamp, _span(res.trip_update)
            if ts is None or span is None:
                return float("inf")
            first, last = span[0] - realtime.MAX_POSITION_AGE, span[1] + realtime.MAX_POSITION_AGE
            return 0.0 if first <= ts <= last else float(min(abs(ts - first), abs(ts - last)))

        best = min(sorted(keys, key=lambda k: k.date, reverse=True), key=distance)
        for key in keys:
            if key != best:
                out[key] = out[key]._replace(vehicle=None)


def to_feed(
    results: Sequence[TripResult | None], timestamp: int | None, *, route_learned: bool = False
) -> realtime.Feed:
    """A realtime.Feed of the trips the planner knows; timestamp is when it
    said so (the hub's wall clock at the request). route_learned marks the
    trip updates as the jbb feeds of a route_start feed have them (their
    route only from a vehicle), so a trip without its vehicle gets no
    current delay there either (realtime._answer, Miskolc)."""
    feed = realtime.Feed(timestamp=timestamp)
    for res in results:
        if res is None:
            continue
        if res.trip_update is not None:
            tu = res.trip_update
            if route_learned:
                tu = dataclasses.replace(tu, route_learned=True)
            feed.add_trip_update(tu)
        if res.vehicle is not None:
            feed.add_vehicle(res.vehicle)
    return feed
