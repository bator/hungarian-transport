"""MÁV ELVIRA timetable for the Hungarian transport Lovelace card.

CORS blocks jegy.mav.hu from the browser, so the card calls
`hungarian_transport.elvira_between` here. StationInfo rows carry `startTrack`
(vágány) and `services` (helyjegy kötelező).

ElviraBoards is the board source: the StationInfo fetch (fetch_station in
Home Assistant, a fake in tests), the shared board cache, the rate limit,
the outage log and the clock. Its between() is the service's answer: it
plans the boards a window needs (plan_window, next_boards), asks for them
and settles the answer (settle); all three are pure. Nothing here needs
Home Assistant.
"""
from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable, Mapping
import contextlib
from typing import Any
from dataclasses import dataclass
import heapq
import itertools
import json
import logging
import re
import sys
import unicodedata
from datetime import UTC, date, datetime, timedelta

import aiohttp
import zoneinfo

from . import jsonsafe, upstream
from .cache import CallLater, SharedTTLCache, TaskFactory

_LOGGER = logging.getLogger(__name__)

ELVIRA_URL = "https://jegy-a.mav.hu/IK_API_PROD/api/InformationApi/GetTimetable"
ELVIRA_CACHE_TTL = 45
ELVIRA_HEADERS = {
    "Content-Type": "application/json; charset=utf-8",
    "Accept": "application/json, text/plain, */*",
    "language": "hu",
    "Origin": "https://jegy.mav.hu",
    "Referer": "https://jegy.mav.hu/",
}
# MÁV timetables, service days and the naive times in StationInfo are Budapest
# wall-clock time, whatever time zone Home Assistant itself runs in.
MAV_TZ = zoneinfo.ZoneInfo("Europe/Budapest")
ELVIRA_CACHE_MAX = 64
# The boards' memory (Board.nbytes), whatever their number: the oldest go
# first past it. Kelenföld's whole day is about 0.45 MB as kept (7.4 MB of
# JSON on Monday 2026-11-16), so ELVIRA_CACHE_MAX of the busiest boards
# fit; it holds when an odd answer (any logged-in user can ask for any
# station and up to eight days ahead) keeps long strings.
ELVIRA_CACHE_BYTES = 32 * 1024 * 1024
# A station whose boards fail is remembered so the warning is not repeated
# every poll; the entry ends when it answers again, or after this long (a
# station nobody asks for any more would otherwise stay for good). Bounded
# like the board cache.
ELVIRA_DOWN_TTL = 6 * 3600
ELVIRA_DOWN_MAX = 64

# StationInfo with travelDate=now drops trains that already left the origin,
# including delayed ones FUTÁR still lists. Midnight keeps the day's rows
# (startTrack included) so Göcsej 967/955 still merge onto the hop.
ARRIVAL_GRACE = timedelta(minutes=2)
# StationInfo is per service day. Shortly after midnight, delayed trains of the
# previous day are still due; near midnight the look-ahead reaches tomorrow.
LATE_TRAIN_WINDOW = timedelta(hours=3)
# The longest a train can take from origin to destination and still be the
# same run. A Hungarian domestic run is under eight hours, delays included;
# the same train number a day later (the next run, or one in the opposite
# direction passing the destination first) is 24 hours on.
MAX_TRAVEL = timedelta(hours=12)
# The years an ELVIRA time can be in. One far outside is a placeholder or a
# glitch, and near 9999 adding MAX_TRAVEL to it would overflow datetime.
TIME_YEARS = range(2000, 2101)
# Far above a day of the busiest station: at 500 ELVIRA cuts Kelenföld's boards
# (about 450 departures and as many arrivals a day) at 22:30, and its evening
# trains went missing. A day's board is asked from midnight whatever the
# window: StationInfo from a later travelDate drops the trains that already
# left the origin, delayed ones still due included, and one board serves
# every card and window of that day (the cache).
# Tomorrow's arrival board (Window.tomorrow) is asked whole too, though only
# the trains that get in past midnight are read of it: when ELVIRA cuts a
# StationInfo answer short it leaves out every row whose train started the
# day before, and those are the very trains it is asked for (Kelenföld on
# Monday 2026-11-16: with maxCount 200 the five of Sunday's trains arriving
# after midnight, the S10 4951 from Győr at 00:24 among them, are gone, and
# moreResult stays false). Kept, its rows are as slim as any board's
# (_parse_board), and it is the next day's board in the cache.
STATIONINFO_MAX_COUNT = "2000"
ELVIRA_ROW_CAP = 500
# A train leaving by `latest` can arrive this much later: past midnight it is
# on tomorrow's arrival board (StationInfo is per calendar day at the station).
# The earliest a train leaves and still arrives past midnight is 5 h 10 min
# before it (Gyékényes 18:50 to Budapest-Keleti 00:24, MÁV GTFS of 2026-10-30,
# leaving out the IC round trip from Budapest-Keleti back to Nyugati).
ARRIVAL_WINDOW = timedelta(hours=6)
# Tomorrow's arrival board is asked for only when a train leaving by `latest`
# can get in past midnight: when it takes as long as the pair's longest run on
# today's boards, plus this much for a slower or late-running train. Without a
# run to go by, ARRIVAL_WINDOW.
LATE_RUN_MARGIN = timedelta(hours=1)
ELVIRA_TIMEOUT_SEC = 30
ELVIRA_TIMEOUT = aiohttp.ClientTimeout(total=ELVIRA_TIMEOUT_SEC)
# between() asks its boards in at most this many rounds, one after the other:
# today's boards, then tomorrow's arrival board when they say a train may
# arrive past midnight (next_boards).
ELVIRA_ROUNDS = 2
# The longest an elvira_between call takes, whatever ELVIRA does: every round
# one after the other, each waited for ELVIRA_TIMEOUT at most. The cards wait
# a little past it (src/lib/services.js; test-render.mjs reads this number),
# so a slow but whole answer is not cut off. tests/test_elvira.py checks it against the
# rounds a call really asks.
ELVIRA_WORST_CASE_SEC = 60
# between() answers within this many seconds, whatever ELVIRA does: a
# caller (the card) can time its wait by it. The first round of boards is
# waited for ELVIRA_TIMEOUT at most, the second round, tomorrow's arrival
# board alone, what is left. A board that does not make it counts as one
# that did not arrive (ElviraBusy when it was still waiting for its turn,
# or only got one late), and its request goes on into the cache for the
# next poll.
ELVIRA_CALL_BUDGET = 40
# StationInfo requests (cache misses only; shared requests count once) per
# second and the burst allowed on top. Any logged-in user can call
# elvira_between, and every new station pair is up to four POSTs to
# jegy-a.mav.hu (two stations, up to two service days): a loop over station
# codes must not get Home Assistant's address blocked. A card asks for its
# boards every ELVIRA_CACHE_TTL: six cards on six pairs around midnight are
# 24 boards (0.53/s), all of them at once when a dashboard opens.
ELVIRA_RATE = 1.0
ELVIRA_BURST = 60
# StationInfo requests (with their decoding) under way at once; the others
# wait for a turn, today's origin boards first (_priority). A busy
# station's board is its body and that decoded to a str (about three times
# its 7.4 MB at Kelenföld) until it is parsed, so twenty boards at once were
# half a gigabyte, and four decodings at once stalled the event loop for 100
# to 160 ms again (_parse_board). Three: eight Kelenföld boards at once peak
# at 61 MB traced (48 MB with two) and stall the loop 52 ms at the most (49
# ms), while ten cards on a slow ELVIRA (8 s a board) miss their
# destination board about half as often as with two. A board's
# ELVIRA_TIMEOUT runs from when it gets its turn, and the turn is held until
# its decoding ends, even past the timeout: the executor's thread decodes
# on whatever the request does.
ELVIRA_FETCHES = 3
# A refused board is logged at most this often, with the count since.
ELVIRA_RATE_LOG_EVERY = 300
# The largest StationInfo answer read: Kelenföld's day is 7.4 MB, and a
# body past this is not a board but something to stop reading.
MAX_BOARD_BYTES = 16 * 1024 * 1024


class Board(tuple):
    """One StationInfo board: (departures, arrivals), each row with only the
    fields the rows are made of (_parse_board), and nbytes, about what it
    holds in memory (the board cache's budget)."""

    nbytes: int

    def __new__(cls, departures: list[dict], arrivals: list[dict], nbytes: int | None = None) -> Board:
        board = super().__new__(cls, (departures, arrivals))
        board.nbytes = _footprint(board) if nbytes is None else nbytes
        return board


# A board's (station code, service day).
BoardKey = tuple[str, date]
# The StationInfo request behind ElviraBoards: fetch(station code, service
# day, maxCount) is a board (a pair of row lists will do), or ElviraError.
FetchBoard = Callable[[str, date, str], Awaitable[tuple[list[dict], list[dict]]]]
# executor(func, *args): func(*args) off the event loop (Home Assistant's
# hass.async_add_executor_job); the loop's default executor without one.
Executor = Callable[..., Awaitable[Any]]


def _in_executor(executor: Executor | None, func: Callable[..., Any], *args: Any) -> Awaitable[Any]:
    if executor is not None:
        return executor(func, *args)
    return asyncio.get_running_loop().run_in_executor(None, func, *args)


class ElviraError(Exception):
    """ELVIRA could not be reached or answered with an HTTP error.

    A board fetch raises it instead of returning an empty board, so a result
    that never arrived does not sit in the shared cache for ELVIRA_CACHE_TTL
    seconds. elvira_between raises it only when today's origin board did not
    arrive.
    """


class ElviraRateLimited(ElviraError):
    """Over the integration's own limit; this board was not asked for. An
    ElviraError for the service response, but not an outage: it is logged on
    its own and does not touch the "unavailable / answers again" state."""


class ElviraBusy(ElviraRateLimited):
    """The call's wait for this board ended while the board was still
    waiting for its turn among ELVIRA_FETCHES, or had got one only after
    waiting: the integration is busy with other boards, ELVIRA is not down.
    The board is still asked for, and lands in the cache for the next poll.
    Like a refused board, no outage (elvira_rate_limited for the card)."""


# The order boards waiting for a turn get one (lowest first, then in the
# order asked): today's origin board, without which a call fails; the
# call's other boards of today and before, without which it lacks travel
# times or a few late trains; tomorrow's, for the few trains past midnight.
# A board shared by calls waits with the most urgent of them.
_PRIORITY_ORIGIN, _PRIORITY_OTHER, _PRIORITY_TOMORROW = 0, 1, 2


def _priority(key: BoardKey, origin: str, today: date) -> int:
    if key == (origin, today):
        return _PRIORITY_ORIGIN
    return _PRIORITY_TOMORROW if key[1] > today else _PRIORITY_OTHER


class _Turn:
    """A board's place among the fetches: `waited` once it had to wait for
    its turn (in the queue, or since), `future` its turn handed over."""

    __slots__ = ("priority", "seq", "waited", "future")

    def __init__(self, priority: int, seq: int) -> None:
        self.priority = priority
        self.seq = seq
        self.waited = False
        self.future: asyncio.Future | None = None

    def __lt__(self, other: _Turn) -> bool:
        return (self.priority, self.seq) < (other.priority, other.seq)

    @property
    def queued(self) -> bool:
        return self.future is not None and not self.future.done()


class OutageLog(upstream.OutageLog):
    """One warning when a station's boards start failing, one line when they
    answer again; every card polls every 45 s, so not one line per poll.

    A failing station is kept for `ttl` at most (then a still failing one
    is warned about again), and for at most `max_entries` stations, the
    oldest dropped first."""

    def __init__(
        self,
        monotonic: upstream.Monotonic = upstream.monotonic,
        ttl: float = ELVIRA_DOWN_TTL,
        max_entries: int = ELVIRA_DOWN_MAX,
    ) -> None:
        super().__init__(_LOGGER, monotonic=monotonic, ttl=ttl, max_entries=max_entries)
        self._hours = ttl // 3600

    def report(self, code: str, err: Exception | None) -> None:
        """What the station's boards said this call: err, or None when it answered."""
        if err is None:
            self.answered(code, "ELVIRA StationInfo %s answers again", code)
        else:
            self.failed(
                code,
                "ELVIRA StationInfo %s unavailable (%s); not logged again until it answers (or for %d h)",
                code,
                err,
                self._hours,
            )


def station_code_digits(value: str) -> str:
    """The digits of a station code (BKK_005501016 -> 005501016); the caller
    checks there are nine, so a stray extra digit is refused, not dropped."""
    return re.sub(r"\D", "", str(value or ""))


def _iso_dt(value, tz):
    """An ELVIRA time as an aware UTC datetime; a naive one is tz wall time.

    UTC, because Python compares and subtracts two datetimes that share a
    tzinfo by their wall clocks: across the autumn change 01:50 CEST to
    03:20 CET would be 90 minutes instead of 150.
    """
    if not value:
        return None
    text = str(value).replace("Z", "+00:00")
    try:
        dt = datetime.fromisoformat(text)
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=tz)
    try:
        dt = dt.astimezone(UTC)
    except OverflowError:
        # 0001-01-01T00:00 in Budapest is before the year 1 in UTC.
        return None
    # No train runs in 9999: such a row is skipped, not the whole call
    # failed on an OverflowError when its run's time window is reckoned.
    return dt if dt.year in TIME_YEARS else None


def _fold_hu(text: str) -> str:
    norm = unicodedata.normalize("NFKD", str(text or ""))
    return norm.encode("ascii", "ignore").decode("ascii").lower()


# MÁV IK: 3880 = helyjegy kötelező (Å). 94345 = helyjegy váltható, not required.
_BOOKING_REQUIRED_RE = re.compile(
    r"(?:SZOLGALTATAS[#:]|#|\b)3880\b",
    re.IGNORECASE,
)
# 8163379 = Országbérlettel igénybe vehető.
_NATIONAL_PASS_RE = re.compile(r"(?:SZOLGALTATAS[#:]|#|\b)8163379\b", re.IGNORECASE)
# 8586013 = Belföldi utazásra a kijelölt viszonylaton helyjegy váltása nélkül
# igénybe vehető 2. kocsiosztályon (part of an IC run is open without one).
_RESERVATION_FREE_RE = re.compile(r"(?:SZOLGALTATAS[#:]|#|\b)8586013\b", re.IGNORECASE)


def parse_elvira_services(row: dict) -> dict:
    flags = {
        "booking": False,
        "bikesAllowed": False,
        "wheelchair": False,
        "nationalPass": False,
        "reservationFreeSection": False,
    }
    services = row.get("services")
    for svc in services if isinstance(services, list) else []:
        if not isinstance(svc, dict):
            continue
        blob = " ".join(
            str(svc.get(key) or "")
            for key in ("description", "name", "shortName", "code", "key", "id")
        )
        low = _fold_hu(blob)
        required = _BOOKING_REQUIRED_RE.search(blob) or (
            "helyjegy" in low and "kotelezo" in low
        )
        if required:
            flags["booking"] = True
        # "Kerékpár nem szállítható" is a service too; it must not light the bike icon.
        if "kerekpar" in low and "nem szallithato" not in low:
            flags["bikesAllowed"] = True
        if "kerekesszek" in low:
            flags["wheelchair"] = True
        if _NATIONAL_PASS_RE.search(blob) or (
            "orszagberlet" in low and "igenybe veheto" in low and "nem veheto" not in low
        ):
            flags["nationalPass"] = True
        if _RESERVATION_FREE_RE.search(blob) or (
            "helyjegy valtasa nelkul" in low and "igenybe veheto" in low
        ):
            flags["reservationFreeSection"] = True
    return flags


# The notice of a train that does not run at all, alone in its entry. The
# others are of a train that does ("A vonat étkezőkocsi nélkül közlekedik."),
# if only on a part of its way ("... csak Szombathelyig közlekedik").
_NOT_RUNNING_RE = re.compile(r"(?:a vonat )?nem kozlekedik[.!]?")


def _not_running(row: dict) -> bool:
    """Whether one of the row's disruption notices says the train does not run."""
    infos = row.get("havarianInfok")
    notices = infos.get("havariaInfo") if isinstance(infos, dict) else None
    return any(
        isinstance(notice, str) and _NOT_RUNNING_RE.fullmatch(" ".join(_fold_hu(notice).split()))
        for notice in (notices if isinstance(notices, list) else [notices])
    )


def track_from_elvira_row(row: dict) -> str:
    for key in ("startTrack", "endTrack"):
        raw = row.get(key)
        if raw is None or raw == "":
            continue
        text = str(raw).strip()
        if text and text.lower() != "none":
            return text
    return ""


def _end_station(row: dict) -> str:
    end = row.get("endStation")
    return str((end.get("name") if isinstance(end, dict) else "") or "")


def _label_from_row(row: dict) -> str:
    sign = row.get("viszonylatiJel")
    jel = str((sign.get("jel") if isinstance(sign, dict) else "") or "").strip()
    if jel:
        return jel
    name = str(row.get("name") or row.get("fullShortType") or "").strip()
    if name:
        return name
    return str(row.get("code") or "IC")


# ELVIRA's train kinds that come without a short name.
_KIND_LABELS = {"sebesvonat": "S", "szemelyvonat": "Sz", "gyorsvonat": "Gy"}


def _kind_from_row(row: dict) -> str:
    """The train's kind (IC, S, Sz), for a row whose label is only its number."""
    kind = row.get("kind")
    if not isinstance(kind, dict):
        return ""
    short = str(kind.get("sortName") or "").strip()
    return short or _KIND_LABELS.get(_fold_hu(str(kind.get("name") or "")), "")


def service_days(now: datetime, latest: datetime, today: date | None = None) -> list[date]:
    """Service days whose StationInfo can hold a departure in [now, latest].

    The day before now's holds one only for a late train of it, and only
    a day that already runs (today, or before: `today`, when now is a
    planner's later start) has a late train: a day ahead has no estimates,
    and its own board ends at its midnight (StationInfo is per calendar day
    at the station)."""
    days = []
    yesterday = now.date() - timedelta(days=1)
    if (now - LATE_TRAIN_WINDOW).date() < now.date() and (today is None or yesterday <= today):
        days.append(yesterday)
    day = now.date()
    while day <= latest.date():
        days.append(day)
        day += timedelta(days=1)
    return days


async def fetch_station(
    session: aiohttp.ClientSession,
    station_code: str,
    day: date,
    max_count: str = STATIONINFO_MAX_COUNT,
    *,
    executor: Executor | None = None,
) -> Board:
    """The StationInfo board of one station and service day, its first
    max_count rows from midnight (the POST ElviraBoards makes in Home
    Assistant, with its session). The body is read up to MAX_BOARD_BYTES
    and decoded in `executor` (_parse_board).

    A cancellation (ElviraBoards' timeout) during the decoding takes
    effect once the decoding ends: the executor's thread cannot be stopped,
    and until then it holds the board's memory, so the board's turn among
    ELVIRA_FETCHES is held as long."""
    payload = {
        "type": "StationInfo",
        "travelDate": f"{day.isoformat()}T00:00:00",
        "stationNumberCode": station_code,
        "minCount": "0",
        "maxCount": max_count,
    }
    try:
        async with session.post(
            ELVIRA_URL,
            json=payload,
            headers=ELVIRA_HEADERS,
            timeout=ELVIRA_TIMEOUT,
            # Not sent on to another address (one in the local network).
            allow_redirects=False,
        ) as resp:
            if resp.status // 100 != 2:
                raise ElviraError(f"HTTP {resp.status}")
            length = getattr(resp, "content_length", None)
            if length is not None and length > MAX_BOARD_BYTES:
                raise ElviraError(f"{length} bytes, over {MAX_BOARD_BYTES}")
            # One buffer, not chunks joined into a second copy of the body.
            body = bytearray()
            async for chunk in resp.content.iter_chunked(65536):
                body += chunk
                if len(body) > MAX_BOARD_BYTES:
                    raise ElviraError(f"over {MAX_BOARD_BYTES} bytes")
    except (aiohttp.ClientError, asyncio.TimeoutError, ValueError) as err:
        raise ElviraError(type(err).__name__) from None
    decoding = asyncio.ensure_future(_in_executor(executor, _parse_board, body))
    del body
    try:
        # Not shield(): the cache's reason (SharedTTLCache.get).
        await asyncio.wait([decoding])
        return decoding.result()
    except asyncio.CancelledError:
        while not decoding.done():
            with contextlib.suppress(asyncio.CancelledError):
                await asyncio.wait([decoding])
        if not decoding.cancelled():
            # Nobody waits for it any more; seen, so asyncio does not log it.
            decoding.exception()
        raise


# The fields of a StationInfo row the rows are made of (rows_from_stationinfo,
# longest_run, _dest_board_needed and the helpers they call), by board.
_DEPARTURE_KEYS = (
    "actualOrEstimatedStart", "start", "trainId", "code", "name", "fullShortType", "startTrack", "endTrack",
)
_ARRIVAL_KEYS = ("actualOrEstimatedArrive", "arrive", "start", "trainId", "code")
# A departure's objects, and the fields read of them.
_DEPARTURE_PARTS = {
    "viszonylatiJel": ("jel",), "kind": ("sortName", "name"), "endStation": ("name",), "havarianInfok": ("havariaInfo",),
}
_SERVICE_KEYS = ("description", "name", "shortName", "code", "key", "id")
# Every key read at any depth of an answer, the answer's own included.
_READ_KEYS = frozenset(
    {"stationSchedulerDetails", "departureScheduler", "arrivalScheduler", "services"}
    | set(_DEPARTURE_KEYS) | set(_ARRIVAL_KEYS) | set(_DEPARTURE_PARTS) | set(_SERVICE_KEYS)
    | {key for keys in _DEPARTURE_PARTS.values() for key in keys}
)


def _read_keys(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    """An object of the answer with only the keys something reads (a null
    one is as good as none: every field is read with .get)."""
    return {key: value for key, value in pairs if key in _READ_KEYS and value is not None}


def _parse_board(body: bytes | bytearray) -> Board:
    """A StationInfo answer's board; ElviraError when it is none. A
    bytearray body is emptied once it is decoded to text, before the text is
    decoded to objects: it is not needed past there.

    A row has some fifty fields, its stations, kinds and services objects
    of their own; the rows read a dozen. The answer is decoded with only the
    keys read at any depth (_read_keys), and the rows keep the fields read
    of them, an equal part (a service, a train kind, a terminus) shared by
    the rows that have it: Kelenföld's day is 7.4 MB of JSON, 23 MB decoded
    whole and about 0.45 MB as kept.

    json.loads holds the GIL while it runs in C, so running it in the
    executor alone does not keep the event loop going: Kelenföld's day
    stalled it for 110 to 180 ms. Called back for every object, the
    interpreter switches to the loop in between: its longest stall is 12 to
    22 ms then, for a decoding a fifth to a third longer (Python 3.12 and
    3.13).
    """
    try:
        # Its nesting first: a thread of Home Assistant's executor would
        # die nested some 9000 deep, not raise RecursionError (jsonsafe).
        jsonsafe.check_depth(body)
        # As json.loads decodes bytes, but with the bytes let go of first.
        text = body.decode(json.detect_encoding(body), "surrogatepass")
        if isinstance(body, bytearray):
            body.clear()
        data = json.loads(text, object_pairs_hook=_read_keys)
    except (ValueError, RecursionError) as err:
        # RecursionError: nested deeper than the decoder goes, no board either.
        raise ElviraError(type(err).__name__) from None
    details = data.get("stationSchedulerDetails") if isinstance(data, dict) else None
    if not isinstance(details, dict):
        # An error page or a changed API, not a day without trains.
        raise ElviraError("unexpected response")
    shared: dict[Any, Any] = {}
    departures = [_departure_row(row, shared) for row in _board_rows(details.get("departureScheduler"))]
    arrivals = [
        {key: row[key] for key in _ARRIVAL_KEYS if key in row} for row in _board_rows(details.get("arrivalScheduler"))
    ]
    return Board(departures, arrivals)


def _board_rows(rows) -> list[dict]:
    return [row for row in rows if isinstance(row, dict)] if isinstance(rows, list) else []


def _shared(shared: dict[Any, Any], key: Any, value: Any) -> Any:
    """The one value of this key on the board; value itself when the key
    cannot be one (an odd field that is no string)."""
    try:
        return shared.setdefault(key, value)
    except TypeError:
        return value


def _part(value: Any, keys: tuple[str, ...], shared: dict[Any, Any]) -> Any:
    if not isinstance(value, dict):
        # The rows skip what is no object.
        return value
    part = {key: value[key] for key in keys if key in value}
    return _shared(shared, tuple(part.items()), part)


def _departure_row(row: dict, shared: dict[Any, Any]) -> dict:
    out = {key: row[key] for key in _DEPARTURE_KEYS if key in row}
    for key, keys in _DEPARTURE_PARTS.items():
        # An object with none of them (most rows have no notice) is as good as none.
        if part := _part(row.get(key), keys, shared):
            out[key] = part
    services = row.get("services")
    if isinstance(services, list):
        parts = [_part(svc, _SERVICE_KEYS, shared) for svc in services]
        # The parts are shared already: equal lists are lists of the same ones.
        services = _shared(shared, ("services", *map(id, parts)), parts)
    if services is not None:
        out["services"] = services
    return out


def _footprint(board: Any) -> int:
    """About the memory a board holds: its containers and values, each
    shared one once (the keys are the module's own strings)."""
    seen: set[int] = set()
    total = 0
    stack = [board]
    while stack:
        obj = stack.pop()
        if id(obj) in seen:
            continue
        seen.add(id(obj))
        total += sys.getsizeof(obj)
        if isinstance(obj, dict):
            stack.extend(obj.values())
        elif isinstance(obj, (list, tuple)):
            stack.extend(obj)
    return total


def _dest_matcher(darr, tz):
    """dest_hit(trainId, code, start): this run's (arrival, row) on the
    destination's arrival boards, (None, None) without one."""
    dest_by_id: dict[str, list] = {}
    dest_by_code: dict[str, list] = {}
    for row in darr or []:
        arr = _iso_dt(
            row.get("actualOrEstimatedArrive") or row.get("arrive") or row.get("start"),
            tz,
        )
        if arr is None:
            continue
        tid = str(row.get("trainId") or "")
        code = str(row.get("code") or "").strip()
        if tid:
            dest_by_id.setdefault(tid, []).append((arr, row))
        if code:
            dest_by_code.setdefault(code, []).append((arr, row))

    def dest_hit(tid: str, code: str, start: datetime):
        # Train numbers repeat every day, and a truncated dest board
        # (Kelenföld ~11:36) can still list a morning run of the same `code`.
        # Only the first arrival after this departure, within MAX_TRAVEL,
        # belongs to this run: tomorrow's board lists the same number again,
        # and for a train that passes the destination before the origin
        # (the opposite direction) that is the only arrival after it.
        for cands in (dest_by_id.get(tid) or [], dest_by_code.get(code) or []):
            after = [c for c in cands if start <= c[0] <= start + MAX_TRAVEL]
            if after:
                return min(after, key=lambda c: c[0])
        return None, None

    return dest_hit


def longest_run(odep, darr, tz) -> timedelta | None:
    """The longest origin-to-destination run on these boards, whatever the
    time of day; None when no train of the origin's reaches the destination."""
    dest_hit = _dest_matcher(darr, tz)
    longest = None
    for row in odep or []:
        start = _iso_dt(row.get("actualOrEstimatedStart") or row.get("start"), tz)
        if start is None:
            continue
        arr, _hit = dest_hit(str(row.get("trainId") or ""), str(row.get("code") or "").strip(), start)
        if arr is not None and (longest is None or arr - start > longest):
            longest = arr - start
    return longest


def rows_from_stationinfo(odep, darr, tz, now, latest, dest_name="", later=False):
    """Origin departures with optional dest hit (travel time only).

    `later`: now is a planner's start ahead of the clock (elvira_between's
    `at`). A train leaving before it is then no row even when it arrives
    after it: not one under way, but one the search starts after.

    Booking and startTrack come from the origin StationInfo row. A MÁV card lists
    the rows with a dest hit; other cards overlay all of them onto their FUTÁR or
    MOTIS rows (a failed dest board arrives here empty and must not drop their
    booking flags) and must not append origin-only trains (GEMENC Baja, …). Times
    are compared and subtracted in UTC (see _iso_dt). `head` is dest_name when
    given, else the terminus; `end` is always the terminus. A train that does
    not run (_not_running) is a row too, `canceled`.
    """
    now = now.astimezone(UTC)
    latest = latest.astimezone(UTC)
    dest_hit = _dest_matcher(darr, tz)
    out = []
    seen = set()
    for row in odep or []:
        start = _iso_dt(row.get("actualOrEstimatedStart") or row.get("start"), tz)
        if start is None:
            continue
        tid = str(row.get("trainId") or "")
        code = str(row.get("code") or "").strip()
        raw_start = row.get("start")
        run = (tid or code, raw_start if isinstance(raw_start, str) and raw_start else start.isoformat())
        if run in seen:
            continue
        seen.add(run)
        arr, hit = dest_hit(tid, code, start)
        # An arrival that already happened is a stale match; keep the origin
        # row and its booking without travel time.
        if arr is not None and arr < now - ARRIVAL_GRACE:
            hit = None
            arr = None
        if start < now - ARRIVAL_GRACE and (arr is None or later):
            continue
        if start > latest and (arr is None or arr > latest):
            continue
        travel = None
        if arr is not None:
            travel = int((arr - start).total_seconds() / 60)
            if travel < 1:
                travel = None
        flags = parse_elvira_services(row)
        sched = _iso_dt(row.get("start"), tz) or start
        delay = int((start - sched).total_seconds()) if sched is not None else 0
        out.append({
            "tripId": "elvira:" + (tid or code or str(int(sched.timestamp()))),
            "label": _label_from_row(row),
            "railKind": _kind_from_row(row),
            "head": dest_name or _end_station(row),
            "end": _end_station(row),
            "dep": int(start.timestamp()),
            "sched": int(sched.timestamp()),
            "platform": track_from_elvira_row(row),
            "vehicle": "rail",
            "rawType": "RAIL",
            "trainNumber": code,
            "travel": travel,
            "destHit": bool(hit),
            "booking": bool(flags.get("booking")),
            "bikesAllowed": bool(flags.get("bikesAllowed")),
            "wheelchair": bool(flags.get("wheelchair")),
            "nationalPass": bool(flags.get("nationalPass")),
            "reservationFreeSection": bool(flags.get("reservationFreeSection")),
            "color": "#4477aa",
            "text": "#ffffff",
            "delay": delay,
            "canceled": _not_running(row),
        })
    out.sort(key=lambda item: item.get("dep") or 0)
    return out[:ELVIRA_ROW_CAP]


def _board_bytes(board: Any) -> int:
    return board.nbytes if isinstance(board, Board) else _footprint(board)


class _BoardCache(SharedTTLCache):
    """The board cache: SharedTTLCache, and its boards under max_bytes
    (Board.nbytes) too, the oldest dropped first; the newest stays even
    alone over it (a call is waiting for it). `done(key)` is called when a
    board's request has ended, however (one cancelled before it started
    too)."""

    def __init__(self, *args: Any, max_bytes: int, done: Callable[[Any], None], **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)
        self._max_bytes = max_bytes
        self._done = done

    def _store(self, key: Any, task: asyncio.Future) -> None:
        super()._store(key, task)
        self._done(key)
        data = self._data
        total = sum(_board_bytes(board) for _ts, board in data.values())
        while total > self._max_bytes and len(data) > 1:
            _ts, board = data.pop(next(iter(data)))
            total -= _board_bytes(board)


class ElviraBoards:
    """The elvira_between service's answer (between) and its boards, and what
    lives across calls.

    Every card on every open dashboard polls the service, so a board is
    cached for ELVIRA_CACHE_TTL (at most ELVIRA_CACHE_MAX of them, and
    ELVIRA_CACHE_BYTES) and concurrent calls for it share one request; a
    miss takes a rate limit token first, and waits for one of ELVIRA_FETCHES
    turns (`fetches`) to be asked and decoded. The outage log and the
    clock (`now`: wall time, any time zone; `monotonic`: the cache, the rate
    limit, the outage log and the call budget) are the source's too. A board
    asked for goes on into the cache whoever still waits for it.
    `fetch` is the StationInfo request (fetch_station with a session in
    Home Assistant). `task_factory` and `call_later` are the cache's
    (cache.SharedTTLCache); close() stops its expiry timer for good.
    `executor` runs the rows over the boards (settle, next_boards) off the
    event loop, as fetch_station does the decoding (which also lets the
    loop run in between, _parse_board).
    """

    def __init__(
        self,
        fetch: FetchBoard,
        *,
        task_factory: TaskFactory | None = None,
        call_later: CallLater | None = None,
        now: Callable[[], datetime] | None = None,
        monotonic: upstream.Monotonic = upstream.monotonic,
        burst: int = ELVIRA_BURST,
        call_budget: float = ELVIRA_CALL_BUDGET,
        executor: Executor | None = None,
        fetches: int = ELVIRA_FETCHES,
    ) -> None:
        self._fetch = fetch
        # The turns among `fetches` (_take_turn): the free ones, the boards
        # waiting for one (a heap of _Turn), and every board under way.
        self._free_turns = fetches
        self._waiting: list[_Turn] = []
        self._turns: dict[tuple[str, str, str], _Turn] = {}
        self._seq = itertools.count()
        self._executor = executor
        self._cache = _BoardCache(
            ELVIRA_CACHE_TTL,
            ELVIRA_CACHE_MAX,
            task_factory,
            call_later,
            monotonic,
            max_bytes=ELVIRA_CACHE_BYTES,
            done=lambda key: self._turns.pop(key, None),
        )
        # A refused board fails at once: the card polls again in
        # ELVIRA_CACHE_TTL seconds anyway.
        self._rate = upstream.TokenBucket(
            ELVIRA_RATE,
            burst,
            refused=lambda: ElviraRateLimited("rate limited"),
            log_refused=lambda count: _LOGGER.warning(
                "ELVIRA requests over the integration's rate limit (%.0f/s, burst %d): %d boards refused"
                " since the last such line; cards may miss MÁV rows",
                ELVIRA_RATE,
                burst,
                count,
            ),
            log_every=ELVIRA_RATE_LOG_EVERY,
            monotonic=monotonic,
        )
        self.outages = OutageLog(monotonic)
        self.now = now or (lambda: datetime.now(MAV_TZ))
        self.monotonic = monotonic
        self.call_budget = call_budget

    async def board(
        self,
        station_code: str,
        day: date,
        max_count: str = STATIONINFO_MAX_COUNT,
        priority: int = _PRIORITY_OTHER,
    ) -> Board:
        """StationInfo for one station and service day (its first max_count
        rows), cached and shared; `priority` its place in the wait for a
        turn (_PRIORITY)."""
        key = (station_code, day.isoformat(), max_count)
        turn = self._turns.get(key)
        if turn is not None and priority < turn.priority:
            # Shared with a call that needs it sooner.
            turn.priority = priority
            if turn.queued:
                heapq.heapify(self._waiting)

        def fetch():
            # The token goes on the miss itself, in the order the boards are
            # asked for (see between), not when the request task starts.
            self._rate.take()
            turn = self._turns[key] = _Turn(priority, next(self._seq))
            return self._fetch_in_turn(turn, station_code, day, max_count)

        return await self._cache.get(key, fetch)

    async def _fetch_in_turn(self, turn: _Turn, station_code: str, day: date, max_count: str) -> Board:
        """The request with its decoding, at most ELVIRA_FETCHES at once:
        within ELVIRA_TIMEOUT from when it gets its turn, which it holds
        until the decoding ends (fetch_station). Its entry in _turns goes
        when the request ends (the cache's done)."""
        await self._take_turn(turn)
        try:
            async with asyncio.timeout(ELVIRA_TIMEOUT_SEC):
                return await self._fetch(station_code, day, max_count)
        except TimeoutError:
            raise ElviraError("TimeoutError") from None
        finally:
            self._give_turn()

    async def _take_turn(self, turn: _Turn) -> None:
        if self._free_turns > 0:
            # Free turns and waiting boards never meet: a turn given back
            # goes to a waiting board first (_give_turn).
            self._free_turns -= 1
            return
        turn.waited = True
        turn.future = asyncio.get_running_loop().create_future()
        heapq.heappush(self._waiting, turn)
        try:
            await turn.future
        except asyncio.CancelledError:
            if turn.future.done() and not turn.future.cancelled():
                # Handed the turn just as it was cancelled: the next one's.
                self._give_turn()
            raise

    def _give_turn(self) -> None:
        while self._waiting:
            turn = heapq.heappop(self._waiting)
            # A board cancelled while it waited is skipped.
            if turn.future is not None and not turn.future.done():
                turn.future.set_result(None)
                return
        self._free_turns += 1

    def close(self) -> None:
        self._cache.close()

    async def between(self, origin_code, dest_code, minutes_after=180, dest_name="", at=None):
        """Origin departures towards dest: a MÁV card's rows, an overlay for others.

        Returns (rows, failure): the settle dest_failure, else late_failure;
        ElviraError when today's origin board did not arrive. `at` (epoch seconds) starts the window later
        (plan_window): a later start gets the trains leaving from it on
        (ARRIVAL_GRACE before it, as for now), not the ones leaving before it
        that arrive after it.

        Answers within self.call_budget seconds (ELVIRA_CALL_BUDGET), in at
        most ELVIRA_ROUNDS rounds of boards.
        """
        origin_code = station_code_digits(origin_code)
        dest_code = station_code_digits(dest_code)
        if len(origin_code) < 9 or len(dest_code) < 9 or origin_code == dest_code:
            return [], None
        deadline = self.monotonic() + self.call_budget
        win = plan_window(self.now(), minutes_after, at)
        today = win.now.date()
        boards: dict[BoardKey, Board | ElviraError] = {}
        wanted = next_boards(win, origin_code, dest_code, boards)
        # The first round is waited for ELVIRA_TIMEOUT at most (within the
        # budget), as long as a board asked at once could take.
        first = min(ELVIRA_TIMEOUT_SEC, self.call_budget)
        boards.update(await self._round(wanted, first, origin_code, today))
        # A second round, tomorrow's arrival board alone, gets what is left of
        # the budget. Deciding it reads every row of today's boards.
        wanted = await _in_executor(self._executor, next_boards, win, origin_code, dest_code, boards)
        if wanted:
            # Without it this answer says so in dest_error.
            boards.update(await self._round(wanted, deadline - self.monotonic(), origin_code, today))
        answer = await _in_executor(self._executor, settle, win, origin_code, dest_code, boards, dest_name)
        for code, outage in answer.stations:
            for day, err in ((day, err) for missed, day, err in answer.missed if missed == code):
                _LOGGER.debug("ELVIRA StationInfo %s for %s unavailable (%s)", code, day, err)
            self.outages.report(code, outage)
        if answer.origin_failure is not None:
            # A rate limit stays one for the service response.
            raise type(answer.origin_failure)(str(answer.origin_failure))
        return answer.rows, answer.late_failure if answer.dest_failure is None else answer.dest_failure

    async def _round(
        self, wanted: list[BoardKey], budget: float, origin: str, today: date
    ) -> dict[BoardKey, Board | ElviraError]:
        """One round: the boards for these (station, day) pairs at once, an
        ElviraError in place of each one that did not arrive, waited for
        `budget` seconds at most. A board not there by then goes on into the
        cache (shielded there) for the next poll; for this answer it is
        ElviraBusy when it waited for its turn (the integration is busy with
        other boards), else a TimeoutError (ELVIRA is slow)."""
        got: dict[BoardKey, Board | ElviraError] = {}

        async def one(key: BoardKey) -> None:
            code, day = key
            try:
                got[key] = await self.board(code, day, priority=_priority(key, origin, today))
            except ElviraError as err:
                got[key] = err

        tasks = [asyncio.ensure_future(one(key)) for key in wanted]
        try:
            await asyncio.wait(tasks, timeout=max(budget, 0.0))
        finally:
            for task in tasks:
                task.cancel()
        for task in tasks:
            # Only an unreachable board is an empty one; a bug is not.
            if task.done() and not task.cancelled() and task.exception() is not None:
                raise task.exception()
        for code, day in wanted:
            if (code, day) not in got:
                turn = self._turns.get((code, day.isoformat(), STATIONINFO_MAX_COUNT))
                if turn is None or turn.waited:
                    got[(code, day)] = ElviraBusy("busy: waiting for a turn among the integration's ELVIRA requests")
                else:
                    got[(code, day)] = ElviraError("TimeoutError")
        return {key: got[key] for key in wanted}


@dataclass(frozen=True)
class Window:
    """The departures a call asks for, from `now` to `latest` (Budapest time)."""

    now: datetime
    latest: datetime
    # now is a planner's start ahead of the clock (rows_from_stationinfo).
    later: bool
    # The origin's service days (service_days).
    days: list[date]

    @property
    def tomorrow(self) -> date:
        """The day after latest's: its arrival board holds only the trains
        that get in past midnight."""
        return self.latest.date() + timedelta(days=1)


def plan_window(clock: datetime, minutes_after: int = 180, at: float | None = None) -> Window:
    """The window of a call at `clock`. `at` (epoch seconds) starts it later,
    for a planner's timed search; never before the clock, since a train that
    left is gone."""
    tz = MAV_TZ
    now = clock = clock.astimezone(tz)
    if at is not None:
        now = max(now, datetime.fromtimestamp(at, tz))
    # Real minutes ahead, not wall-clock ones, on the night the clocks change.
    latest = (now.astimezone(UTC) + timedelta(minutes=int(minutes_after or 180))).astimezone(tz)
    return Window(now, latest, now > clock, service_days(now, latest, clock.date()))


def next_boards(
    win: Window, origin: str, dest: str, boards: Mapping[BoardKey, Board | ElviraError]
) -> list[BoardKey]:
    """The boards still to ask for, in the order to ask (the rate limit's
    tokens go in this order); [] once the answer can be settled. `boards`:
    the ones asked for so far, an ElviraError for each that did not arrive.

    The first round is every service day's board of both stations, today's
    origin board first: the call fails without it, so with the rate limit's
    last token left it is the board that gets it. Tomorrow's arrival board
    last, the board the rate limit refuses first.
    """
    today = win.now.date()
    tomorrow = win.tomorrow
    # Tomorrow's arrival board only holds trains that get in past midnight;
    # it is several MB every ELVIRA_CACHE_TTL. Even the shortest run gets a
    # train leaving by `latest` in past midnight when LATE_RUN_MARGIN does:
    # that board comes with the others. Otherwise today's boards say how long
    # this pair's trains take, and a second round asks for it if needed.
    dest_days = list(win.days)
    if (win.latest + LATE_RUN_MARGIN).date() >= tomorrow:
        dest_days.append(tomorrow)
    first = [(origin, today)] + [
        (code, day)
        for code, code_days in ((origin, win.days), (dest, dest_days))
        for day in code_days
        if (code, day) != (origin, today)
    ]
    missing = [key for key in first if key not in boards]
    if missing:
        return missing
    if (
        (dest, tomorrow) in boards
        or (win.latest + ARRIVAL_WINDOW).date() < tomorrow
        or isinstance(boards[(origin, today)], ElviraError)
    ):
        return []
    arrived = {key: board for key, board in boards.items() if not isinstance(board, ElviraError)}
    odep = [row for day in win.days for row in arrived.get((origin, day), ([], []))[0]]
    darr = [row for day in win.days for row in arrived.get((dest, day), ([], []))[1]]
    run = longest_run(odep, darr, MAV_TZ)
    reach = ARRIVAL_WINDOW if run is None else min(ARRIVAL_WINDOW, run + LATE_RUN_MARGIN)
    return [(dest, tomorrow)] if (win.latest + reach).date() >= tomorrow else []


def _dest_board_needed(day: date, now: datetime, origin: list, days: list[date], tz) -> bool:
    """Whether the destination's board of this day can hold the arrival of
    a row. One before today's only can for a train of an origin board of
    before today still to leave (a late one): a train of today's origin
    board arrives today or later, and one that already left is no row."""
    if day >= now.date():
        return True
    return any(
        start is not None and start >= now - ARRIVAL_GRACE
        for board, origin_day in zip(origin, days)
        if origin_day <= day and not isinstance(board, ElviraError)
        for row in board[0]
        for start in (_iso_dt(row.get("actualOrEstimatedStart") or row.get("start"), tz),)
    )


@dataclass(frozen=True)
class Answer:
    """What a call's boards add up to (settle)."""

    rows: list[dict]
    # The ElviraError of a destination board the window needed and did not
    # get (an outage before a refusal); None when every one arrived.
    dest_failure: ElviraError | None
    # Today's origin board did not arrive: the call fails with it, no rows.
    origin_failure: ElviraError | None
    # Per station heard from: its outage, or None when it answered
    # (OutageLog.report). A station whose boards were all refused is not here.
    stations: list[tuple[str, ElviraError | None]]
    # Boards of a station that answered which did not arrive anyway
    # (yesterday's, tomorrow's).
    missed: list[tuple[str, date, ElviraError]]
    # The ElviraError of an origin board of a day after today: the rows lack
    # the window's trains past midnight.
    late_failure: ElviraError | None = None


def settle(
    win: Window,
    origin: str,
    dest: str,
    boards: Mapping[BoardKey, Board | ElviraError],
    dest_name: str = "",
) -> Answer:
    """The rows come from the origin boards only: none, and origin_failure,
    when today's did not arrive, since without it every train of the day
    would be missing. A failed destination board, or a failed board of
    yesterday or tomorrow, counts as empty. The rows then lack a travel time
    or a few late trains, instead of every platform and booking flag. Only
    yesterday's origin board is a few late trains, though: late in the
    evening tomorrow's is most of the window, so its failure is said
    (late_failure).

    Yesterday's destination board is needed only while yesterday's origin
    board has a train still to leave (_dest_board_needed). Without a needed
    one the rows' destHit cannot be trusted, and a MÁV card lists only the
    destHit rows: dest_failure.
    """
    now = win.now
    days = win.days
    dest_days = [day for day in [*days, win.tomorrow] if (dest, day) in boards]
    origin_boards = [boards[(origin, day)] for day in days]
    dest_boards = [boards[(dest, day)] for day in dest_days]
    stations: list[tuple[str, ElviraError | None]] = []
    missed: list[tuple[str, date, ElviraError]] = []
    for code, part, part_days in ((origin, origin_boards, days), (dest, dest_boards, dest_days)):
        errors = [b for b in part if isinstance(b, ElviraError)]
        outages = [b for b in errors if not isinstance(b, ElviraRateLimited)]
        today_board = part[part_days.index(now.date())]
        if isinstance(today_board, ElviraError) and not isinstance(today_board, ElviraRateLimited):
            # Today's board is the one the rows need.
            outage = today_board
        elif len(errors) < len(part):
            # A board arrived: the station answers, even when yesterday's or
            # tomorrow's did not.
            outage = None
            missed += [
                (code, day, board)
                for board, day in zip(part, part_days)
                if isinstance(board, ElviraError) and not isinstance(board, ElviraRateLimited)
            ]
        elif outages:
            outage = outages[0]
        else:
            # Every board refused here, none asked: nothing heard from the
            # station either way.
            continue
        stations.append((code, outage))
    today = origin_boards[days.index(now.date())]
    dest_failed = [
        board
        for board, day in zip(dest_boards, dest_days)
        if isinstance(board, ElviraError) and _dest_board_needed(day, now, origin_boards, days, MAV_TZ)
    ]
    dest_failure = next(
        (b for b in dest_failed if not isinstance(b, ElviraRateLimited)),
        dest_failed[0] if dest_failed else None,
    )
    late_failure = next(
        (b for b, day in zip(origin_boards, days) if day > now.date() and isinstance(b, ElviraError)), None
    )
    if isinstance(today, ElviraError):
        return Answer([], dest_failure, today, stations, missed)
    odep = [row for board in origin_boards if not isinstance(board, ElviraError) for row in board[0]]
    darr = [row for board in dest_boards if not isinstance(board, ElviraError) for row in board[1]]
    rows = rows_from_stationinfo(odep, darr, MAV_TZ, now, win.latest, dest_name, win.later)
    return Answer(rows, dest_failure, None, stations, missed, late_failure)
