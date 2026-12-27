"""ELVIRA boards, planning and rows, without Home Assistant.

ElviraBoards is driven with a fake StationInfo request and a fixed clock;
the planner (plan_window, next_boards) and the rows (rows_from_stationinfo)
are pure. tests/test_init.py keeps the service's wiring end to end.
"""
from __future__ import annotations

import asyncio
from datetime import UTC, date, datetime, timedelta
import json
import logging
from pathlib import Path
import threading

import aiohttp
from aiohttp import web
from aiohttp.test_utils import TestServer
import pytest
import zoneinfo

from custom_components.hungarian_transport import elvira
from custom_components.hungarian_transport.elvira import (
    ELVIRA_CACHE_MAX,
    ELVIRA_CACHE_TTL,
    ELVIRA_CALL_BUDGET,
    ELVIRA_DOWN_MAX,
    ELVIRA_DOWN_TTL,
    ELVIRA_ROUNDS,
    ELVIRA_ROW_CAP,
    ELVIRA_TIMEOUT,
    ELVIRA_TIMEOUT_SEC,
    ELVIRA_URL,
    ELVIRA_WORST_CASE_SEC,
    STATIONINFO_MAX_COUNT,
    Board,
    ElviraBoards,
    ElviraError,
    ElviraRateLimited,
    OutageLog,
    fetch_station,
    longest_run,
    next_boards,
    parse_elvira_services,
    plan_window,
    rows_from_stationinfo,
    service_days,
    settle,
)

from .test_cache import loop_errors

TZ = zoneinfo.ZoneInfo("Europe/Budapest")
ORIGIN = "005510009"
DEST = "005501016"
# Midday: one service day, so every call asks for exactly two boards.
NOON = "2026-10-19T12:00:00+02:00"
FMT = "%Y-%m-%dT%H:%M:%S"


class Clock:
    """Wall time and the monotonic clock, moved together."""

    def __init__(self, when: str) -> None:
        self.wall = datetime.fromisoformat(when)
        self.mono = 1000.0

    def now(self) -> datetime:
        return self.wall

    def monotonic(self) -> float:
        return self.mono

    def tick(self, seconds: float) -> None:
        self.wall += timedelta(seconds=seconds)
        self.mono += seconds


class Upstream:
    """The StationInfo request behind ElviraBoards: the origin's
    `departures` and the destination's `arrivals` of the board's day, and
    HTTP 503 for the (station, day) boards in `failing` (a bare station code
    fails all its days). A board in `hold` waits for its event."""

    def __init__(self, departures=(), arrivals=(), failing=()) -> None:
        self.departures = list(departures)
        self.arrivals = list(arrivals)
        self.failing = set(failing)
        self.calls: list[tuple[str, str]] = []
        # The maxCount each (station, day) was last asked with.
        self.max_counts: dict[tuple[str, str], str] = {}
        self.hold: dict[tuple[str, str], asyncio.Event] = {}

    def answer(self, code: str, day: date):
        iso = day.isoformat()
        if code in self.failing or (code, iso) in self.failing:
            return ElviraError("HTTP 503")
        deps = [dep for dep in self.departures if code == ORIGIN and dep["start"][:10] == iso]
        arrs = [arr for arr in self.arrivals if code == DEST and arr["arrive"][:10] == iso]
        return deps, arrs

    async def __call__(self, code: str, day: date, max_count: str = STATIONINFO_MAX_COUNT):
        self.calls.append((code, day.isoformat()))
        self.max_counts[(code, day.isoformat())] = max_count
        gate = self.hold.get((code, day.isoformat()))
        if gate is not None:
            await gate.wait()
        board = self.answer(code, day)
        if isinstance(board, ElviraError):
            raise board
        return board


def _source(upstream: Upstream, clock: Clock, **kwargs) -> ElviraBoards:
    return ElviraBoards(upstream, now=clock.now, monotonic=clock.monotonic, **kwargs)


async def _between(source, minutes=15, origin=ORIGIN, dest=DEST, dest_name="", at=None):
    return await source.between(origin, dest, minutes, dest_name, at)


def _board(start, arrive=None, code="966"):
    dep = {
        "trainId": "t1",
        "code": code,
        "name": "GÖCSEJ",
        "start": start.strftime(FMT),
        "startTrack": "6",
        "services": [{"code": "3880"}],
    }
    arr = {"trainId": "t1", "code": code, "arrive": arrive.strftime(FMT)} if arrive else None
    return dep, arr


def _rounds(when, minutes, departures=(), arrivals=(), failing=(), at=None) -> list[list]:
    """The rounds next_boards asks for, each answered from these boards."""
    win = plan_window(datetime.fromisoformat(when), minutes, at)
    upstream = Upstream(departures, arrivals, failing)
    boards: dict = {}
    rounds = []
    while wanted := next_boards(win, ORIGIN, DEST, boards):
        assert len(rounds) < 3, rounds
        rounds.append([(code, day.isoformat()) for code, day in wanted])
        boards.update((key, upstream.answer(*key)) for key in wanted)
    return rounds


def _warnings(caplog) -> list[str]:
    return [
        r.getMessage()
        for r in caplog.records
        if r.name == elvira.__name__ and r.levelno == logging.WARNING
    ]


async def _settle_tasks() -> None:
    """Let the cache's request tasks (a held board's too) finish."""
    pending = [t for t in asyncio.all_tasks() if t is not asyncio.current_task()]
    await asyncio.gather(*pending, return_exceptions=True)


# --- Board planning (pure) ---


def test_midday_asks_both_stations_today_with_whole_boards() -> None:
    assert _rounds(NOON, 15) == [[(ORIGIN, "2026-10-19"), (DEST, "2026-10-19")]]
    # 500 cuts Kelenföld's boards (about 460 rows a day) at 22:30.
    assert STATIONINFO_MAX_COUNT == "2000"
    assert ELVIRA_ROW_CAP == 500 and ELVIRA_ROW_CAP <= int(STATIONINFO_MAX_COUNT)


def test_evening_asks_tomorrows_arrivals_with_the_others_and_last() -> None:
    """A train leaving by 23:00 arrives past midnight however short its run;
    tomorrow's arrival board is the one the rate limit refuses first."""
    assert _rounds("2026-11-06T22:30:00+01:00", 30) == [
        [(ORIGIN, "2026-11-06"), (DEST, "2026-11-06"), (DEST, "2026-11-07")]
    ]


# Budapest-Kelenföld's arrivals past midnight on Monday 2026-11-16 (the
# fields read of them and startDate), as ELVIRA answered with maxCount 2000.
# The first four trains started on Sunday: an answer cut short (maxCount 200)
# lists none of them.
KELENFOLD_PAST_MIDNIGHT = [
    {"trainId": "2890967", "code": "4241", "startDate": "2026-11-15T00:00:00+01:00",
     "start": "2026-11-16T00:02:00+01:00", "arrive": "2026-11-16T00:01:00+01:00"},
    {"trainId": "2824280", "code": "261", "startDate": "2026-11-15T00:00:00+01:00",
     "start": "2026-11-16T00:11:00+01:00", "arrive": "2026-11-16T00:02:00+01:00"},
    {"trainId": "2890744", "code": "1811", "startDate": "2026-11-15T00:00:00+01:00",
     "start": "2026-11-16T00:07:00+01:00", "arrive": "2026-11-16T00:05:00+01:00"},
    {"trainId": "2889494", "code": "4951", "startDate": "2026-11-15T00:00:00+01:00",
     "start": "2026-11-16T00:27:00+01:00", "arrive": "2026-11-16T00:24:00+01:00"},
    {"trainId": "2890698", "code": "4770", "startDate": "2026-11-16T00:00:00+01:00",
     "start": "2026-11-16T00:27:00+01:00", "arrive": "2026-11-16T00:26:00+01:00"},
    {"trainId": "2887552", "code": "4810", "startDate": "2026-11-16T00:00:00+01:00",
     "start": "2026-11-16T00:32:00+01:00", "arrive": "2026-11-16T00:31:00+01:00"},
]
# Kelenföld's arrivals that Monday, all of them.
KELENFOLD_DAY_ARRIVALS = 447


class CutBoards(Upstream):
    """ELVIRA as it cuts a StationInfo answer: with a maxCount under the
    day's rows it leaves out the trains that started the day before."""

    async def __call__(self, code: str, day: date, max_count: str = STATIONINFO_MAX_COUNT):
        deps, arrs = await super().__call__(code, day, max_count)
        if int(max_count) < KELENFOLD_DAY_ARRIVALS:
            arrs = [arr for arr in arrs if arr["startDate"][:10] == day.isoformat()]
        return deps, arrs


async def test_a_train_arriving_past_midnight_keeps_its_arrival() -> None:
    """The S10 4951 leaves Győr at 22:38 on Sunday and gets to Kelenföld at
    00:24: tomorrow's arrival board is asked for it alone, so it is asked
    whole (a cut one lists none of the day before's trains), and it is the
    next day's board in the cache, not a second request."""
    clock = Clock("2026-11-15T22:30:00+01:00")
    dep = {"trainId": "2889494", "code": "4951", "start": "2026-11-15T22:38:00+01:00", "startTrack": "3"}
    upstream = CutBoards([dep], KELENFOLD_PAST_MIDNIGHT)
    source = _source(upstream, clock)
    rows, dest_failure = await _between(source, 30)
    assert [(row["trainNumber"], row["destHit"], row["travel"]) for row in rows] == [("4951", True, 106)]
    assert dest_failure is None
    assert upstream.max_counts == {
        (ORIGIN, "2026-11-15"): STATIONINFO_MAX_COUNT,
        (DEST, "2026-11-15"): STATIONINFO_MAX_COUNT,
        (DEST, "2026-11-16"): STATIONINFO_MAX_COUNT,
    }
    calls = len(upstream.calls)
    _deps, arrivals = await source.board(DEST, date(2026, 11, 16))
    assert len(upstream.calls) == calls and arrivals == KELENFOLD_PAST_MIDNIGHT
    source.close()


def test_after_midnight_todays_origin_board_comes_first() -> None:
    """With the rate limit's last token left it goes to the board the call
    cannot do without."""
    assert _rounds("2026-10-19T00:30:00+02:00", 15) == [
        [(ORIGIN, "2026-10-19"), (ORIGIN, "2026-10-18"), (DEST, "2026-10-18"), (DEST, "2026-10-19")]
    ]


@pytest.mark.parametrize(
    ("moment", "minutes", "run", "tomorrow", "rounds"),
    [
        # Today's 62-minute run says a train leaving by 18:00 is in by 19:02.
        ("2026-10-19T15:00:00+02:00", 180, True, False, 1),
        # Leaving by 23:00 it can arrive past midnight, however short the
        # run: asked for with the other boards, not after them.
        ("2026-10-19T22:30:00+02:00", 30, True, True, 1),
        # No run on today's boards to go by: ARRIVAL_WINDOW reaches midnight,
        # which only today's boards could have ruled out.
        ("2026-10-19T15:00:00+02:00", 180, False, True, 2),
    ],
)
def test_tomorrows_arrivals_only_when_a_train_can_arrive_by_then(
    moment, minutes, run, tomorrow, rounds
) -> None:
    """Tomorrow's destination board is several MB every ELVIRA_CACHE_TTL; it
    holds only the trains arriving past midnight."""
    start = datetime.fromisoformat(moment).replace(hour=12)
    dep, arr = _board(start, start + timedelta(minutes=62))
    asked = _rounds(moment, minutes, [dep], [arr] if run else [])
    expected = {(ORIGIN, "2026-10-19"), (DEST, "2026-10-19")}
    if tomorrow:
        expected.add((DEST, "2026-10-20"))
    assert {key for keys in asked for key in keys} == expected
    # Each round is one more ELVIRA round trip on a cold call.
    assert len(asked) == rounds


def test_no_second_round_without_todays_origin_board() -> None:
    """The call fails without it: no several-MB board for nothing."""
    assert _rounds("2026-10-19T15:00:00+02:00", 180, failing={(ORIGIN, "2026-10-19")}) == [
        [(ORIGIN, "2026-10-19"), (DEST, "2026-10-19")]
    ]


def test_at_moves_the_window_and_never_before_the_clock() -> None:
    clock = datetime.fromisoformat(NOON)
    at = (clock + timedelta(days=1)).replace(hour=7)
    win = plan_window(clock, 60, at.timestamp())
    assert (win.now, win.later, win.days) == (at, True, [at.date()])
    assert _rounds(NOON, 60, at=at.timestamp()) == [[(ORIGIN, "2026-10-20"), (DEST, "2026-10-20")]]
    # The card's clock may be behind: an hour ago is now.
    win = plan_window(clock, 60, (clock - timedelta(hours=1)).timestamp())
    assert (win.now, win.later) == (clock, False)


@pytest.mark.parametrize(
    ("days", "yesterday"),
    [
        # Tomorrow 01:30: a late train of today's can still be due then.
        (1, True),
        # Three days ahead nothing of the day before runs yet: no estimates,
        # and its board ends at its midnight.
        (3, False),
    ],
)
def test_later_start_after_midnight_asks_the_day_before_only_when_it_runs(days, yesterday) -> None:
    at = (datetime.fromisoformat(NOON) + timedelta(days=days)).replace(hour=1, minute=30)
    asked = {key for keys in _rounds(NOON, 60, at=at.timestamp()) for key in keys}
    expected = {(code, at.date().isoformat()) for code in (ORIGIN, DEST)}
    if yesterday:
        expected |= {(code, (at - timedelta(days=1)).date().isoformat()) for code in (ORIGIN, DEST)}
    assert asked == expected


def test_service_days() -> None:
    evening = datetime(2026, 9, 30, 22, 30, tzinfo=TZ)
    # The look-ahead past midnight also asks tomorrow's board.
    assert service_days(evening, evening + timedelta(minutes=180)) == [date(2026, 9, 30), date(2026, 10, 1)]
    night = datetime(2026, 10, 1, 0, 40, tzinfo=TZ)
    # After midnight yesterday's board still holds delayed trains.
    assert service_days(night, night + timedelta(minutes=60)) == [date(2026, 9, 30), date(2026, 10, 1)]
    # A later start after a later midnight asks no day before it: nothing of it runs yet.
    assert service_days(night, night + timedelta(minutes=60), night.date() - timedelta(days=2)) == [date(2026, 10, 1)]
    assert service_days(night, night + timedelta(minutes=60), night.date() - timedelta(days=1)) == [
        date(2026, 9, 30),
        date(2026, 10, 1),
    ]
    day = datetime(2026, 9, 30, 17, 20, tzinfo=TZ)
    assert service_days(day, day + timedelta(minutes=180)) == [date(2026, 9, 30)]


def test_rate_limit_leaves_room_for_cards() -> None:
    """Six MÁV cards on six different pairs, at the time of day with the
    most service days, every ELVIRA_CACHE_TTL, and all of them at once when
    a dashboard opens."""
    start = datetime(2026, 10, 21, tzinfo=TZ)
    # minutes_after is at most 480 (the service schema).
    days = max(
        len(service_days(now, now + timedelta(minutes=480)))
        for now in (start + timedelta(minutes=m) for m in range(0, 24 * 60, 5))
    )
    assert days == 2
    boards = 6 * 2 * days
    assert boards / ELVIRA_CACHE_TTL <= elvira.ELVIRA_RATE * 0.9
    assert boards <= elvira.ELVIRA_BURST


# --- The board source: between() over a fake StationInfo ---


async def test_rows_from_the_origin_and_destination_boards() -> None:
    clock = Clock(NOON)
    start = clock.wall + timedelta(minutes=30)
    dep, arr = _board(start, start + timedelta(minutes=62))
    dep["endStation"] = {"name": "Szombathely"}
    upstream = Upstream([dep], [arr])

    rows, dest_failure = await _between(_source(upstream, clock), 60, dest_name="Kelenföld")

    assert dest_failure is None
    assert [(r["head"], r["end"], r["booking"], r["platform"], r["travel"], r["dep"]) for r in rows] == [
        ("Kelenföld", "Szombathely", True, "6", 62, int(start.timestamp()))
    ]
    assert upstream.calls == [(ORIGIN, "2026-10-19"), (DEST, "2026-10-19")]


async def test_bad_codes_ask_nothing() -> None:
    upstream = Upstream()
    source = _source(upstream, Clock(NOON))
    for origin, dest in (("12345", DEST), (ORIGIN, ORIGIN)):
        assert await _between(source, origin=origin, dest=dest) == ([], None)
    assert upstream.calls == []


async def test_concurrent_calls_share_the_boards() -> None:
    clock = Clock(NOON)
    upstream = Upstream()
    source = _source(upstream, clock)

    await asyncio.gather(_between(source), _between(source), _between(source))
    assert len(upstream.calls) == 2
    # Within the cache TTL the boards are not fetched again; after it they are.
    await _between(source)
    assert len(upstream.calls) == 2
    clock.tick(ELVIRA_CACHE_TTL)
    await _between(source)
    assert len(upstream.calls) == 4


async def test_at_gets_that_time_s_trains() -> None:
    """A planner search for tomorrow 07:00 gets tomorrow's trains, not the
    next hour from now; a time already past starts from now."""
    clock = Clock(NOON)
    at = (clock.wall + timedelta(days=1)).replace(hour=7)
    dep, arr = _board(at + timedelta(minutes=20), at + timedelta(minutes=82))
    soon, _ = _board(clock.wall + timedelta(minutes=20), code="968")
    source = _source(Upstream([dep, soon], [arr]), clock)

    rows, _ = await _between(source, 60, at=int(at.timestamp()))
    assert [(r["trainNumber"], r["dep"], r["travel"]) for r in rows] == [
        ("966", int((at + timedelta(minutes=20)).timestamp()), 62)
    ]
    rows, _ = await _between(source, 60, at=int((clock.wall - timedelta(hours=1)).timestamp()))
    assert [r["trainNumber"] for r in rows] == ["968"]


async def test_later_start_leaves_out_trains_leaving_before_it() -> None:
    """Against the clock a train that left and arrives later is under way;
    before a later `at` it is one the search starts after."""
    clock = Clock(NOON)
    at = (clock.wall + timedelta(days=3)).replace(hour=10)
    early, early_arr = _board(at - timedelta(minutes=30), at + timedelta(minutes=20), code="900")
    soon, soon_arr = _board(at + timedelta(minutes=1), at + timedelta(minutes=61), code="901")
    later, later_arr = _board(at + timedelta(minutes=30), at + timedelta(minutes=90), code="902")
    for i, row in enumerate((early, early_arr, soon, soon_arr, later, later_arr)):
        row["trainId"] = f"t{i // 2}"
    source = _source(Upstream([early, soon, later], [early_arr, soon_arr, later_arr]), clock)

    rows, _ = await _between(source, 60, at=int(at.timestamp()))
    assert [(r["trainNumber"], r["destHit"]) for r in rows] == [("901", True), ("902", True)]


async def test_times_across_the_autumn_clock_change() -> None:
    """2026-10-25 03:00 CEST is 02:00 CET. A train leaving 01:50 CEST and
    arriving 03:20 CET travels 150 minutes; wall clocks say 90."""
    dep = {
        "trainId": "night",
        "code": "40400",
        "start": "2026-10-25T01:50:00",
        "actualOrEstimatedStart": "2026-10-25T01:58:00",
        "startTrack": "2",
        "services": [],
    }
    arr = {"trainId": "night", "code": "40400", "arrive": "2026-10-25T03:20:00"}
    source = _source(Upstream([dep], [arr]), Clock("2026-10-25T01:40:00+02:00"))

    (row,), _ = await _between(source, 180)
    assert row["travel"] == 142
    assert row["delay"] == 8 * 60
    assert row["dep"] == int(datetime(2026, 10, 24, 23, 58, tzinfo=UTC).timestamp())


async def test_answers_within_its_budget() -> None:
    """The second round (tomorrow's arrival board) gets what is left of the
    call budget: one past it is a destination board that did not arrive,
    and it still lands in the cache for the next poll."""
    clock = Clock("2026-10-19T15:00:00+02:00")
    dep, _arr = _board(clock.wall + timedelta(minutes=30))
    upstream = Upstream([dep])
    release = asyncio.Event()
    # Without a run on today's boards the second round asks for it, and
    # ELVIRA takes its time.
    upstream.hold[(DEST, "2026-10-20")] = release
    source = _source(upstream, clock, call_budget=0.05)

    rows, dest_failure = await _between(source, 180)
    assert [r["trainNumber"] for r in rows] == ["966"]
    assert isinstance(dest_failure, ElviraError) and str(dest_failure) == "TimeoutError"
    assert (DEST, "2026-10-20") in upstream.calls

    # The board's request went on without the answer.
    release.set()
    await _settle_tasks()
    calls = len(upstream.calls)
    assert (await _between(source, 180))[1] is None
    assert len(upstream.calls) == calls


class Rounds(Upstream):
    """The StationInfo request, counting a call's rounds: a board asked for
    while no other is under way starts a new one."""

    def __init__(self, *args, **kwargs) -> None:
        super().__init__(*args, **kwargs)
        self.rounds = 0
        self._busy = 0

    async def __call__(self, code: str, day: date, max_count: str = STATIONINFO_MAX_COUNT):
        if not self._busy:
            self.rounds += 1
        self._busy += 1
        try:
            await asyncio.sleep(0)
            return await super().__call__(code, day, max_count)
        finally:
            self._busy -= 1


def test_the_worst_case_the_cards_wait_for_is_every_round_at_its_timeout() -> None:
    """test-render.mjs reads ELVIRA_WORST_CASE_SEC: the card's own limit on
    an elvira_between call must be past it."""
    assert ELVIRA_TIMEOUT.total == ELVIRA_TIMEOUT_SEC
    assert ELVIRA_WORST_CASE_SEC == ELVIRA_ROUNDS * ELVIRA_TIMEOUT_SEC
    # The budget only cuts the last round short.
    assert ELVIRA_TIMEOUT_SEC <= ELVIRA_CALL_BUDGET <= ELVIRA_WORST_CASE_SEC


async def test_a_call_asks_at_most_elvira_rounds_rounds() -> None:
    """Around the clock, short and long windows, with and without a run on
    today's boards to go by: no call asks more rounds than ELVIRA_ROUNDS,
    and some need them all."""
    seen = set()
    for hour in range(24):
        for minute in (0, 30):
            when = datetime(2026, 10, 19, hour, minute, tzinfo=TZ)
            for minutes in (15, 180, 480):
                for run in (True, False):
                    dep, arr = _board(when + timedelta(minutes=10), when + timedelta(minutes=72))
                    upstream = Rounds([dep], [arr] if run else [])
                    source = _source(upstream, Clock(when.isoformat()))
                    await _between(source, minutes)
                    source.close()
                    seen.add(upstream.rounds)
    assert max(seen) == ELVIRA_ROUNDS
    assert min(seen) == 1


async def test_outage_is_an_error_logged_once_and_not_cached(caplog) -> None:
    """The shared cache must not hold a failed board for ELVIRA_CACHE_TTL as
    'no trains'; every card polls, but a station going down is one warning."""
    upstream = Upstream(failing={ORIGIN, DEST})
    source = _source(upstream, Clock(NOON))

    for polls in (1, 2, 3):
        with pytest.raises(ElviraError, match="HTTP 503") as err:
            await _between(source)
        assert type(err.value) is ElviraError
        assert len(upstream.calls) == 2 * polls
    assert len(_warnings(caplog)) == 2


async def test_failed_destination_board_counts_as_empty(caplog) -> None:
    """The origin board alone carries platform and booking; a destination
    outage only costs the travel time, and is logged once, not per poll."""
    caplog.set_level(logging.INFO, logger=elvira.__name__)
    clock = Clock(NOON)
    dep, _arr = _board(clock.wall + timedelta(minutes=10))
    upstream = Upstream([dep], failing={DEST})
    source = _source(upstream, clock)

    for _ in range(3):
        rows, dest_failure = await _between(source)
        assert [(r["platform"], r["booking"], r["travel"], r["destHit"]) for r in rows] == [
            ("6", True, None, False)
        ]
        # No destHit can be trusted: a MÁV card lists only those rows.
        assert type(dest_failure) is ElviraError
    warnings = _warnings(caplog)
    assert len(warnings) == 1 and DEST in warnings[0] and "HTTP 503" in warnings[0]

    upstream.failing.clear()
    caplog.clear()
    assert (await _between(source))[1] is None
    await _between(source)
    assert [r.getMessage() for r in caplog.records if "answers again" in r.getMessage()] == [
        f"ELVIRA StationInfo {DEST} answers again"
    ]


async def test_failed_extra_day_board_counts_as_empty() -> None:
    """Just after midnight yesterday's board is asked for its late trains;
    when only that one fails, today's departures still arrive."""
    clock = Clock("2026-10-19T00:30:00+02:00")
    dep, _arr = _board(clock.wall + timedelta(minutes=10))
    source = _source(Upstream([dep], failing={(ORIGIN, "2026-10-18")}), clock)

    rows, dest_failure = await _between(source)
    assert [row["platform"] for row in rows] == ["6"]
    assert dest_failure is None


@pytest.mark.parametrize(
    ("late", "dest_error"),
    [
        # Yesterday's origin board has nothing left to leave: its arrivals
        # are no destHit of any row, so no dest_error for them.
        (False, False),
        # A train of yesterday's still to leave (23:50, 40 minutes late):
        # its arrival is on yesterday's destination board, which failed.
        (True, True),
    ],
)
async def test_failed_yesterdays_dest_board_matters_only_for_yesterdays_trains(late, dest_error) -> None:
    """A train on today's origin board arrives on today's or tomorrow's
    destination board, never yesterday's."""
    clock = Clock("2026-10-19T00:30:00+02:00")
    midnight = clock.wall.replace(hour=0, minute=0)
    dep, arr = _board(clock.wall + timedelta(minutes=10), clock.wall + timedelta(minutes=50))
    old_dep, _arr = _board(midnight - timedelta(minutes=10), code="955")
    old_dep["trainId"] = "t0"
    if late:
        old_dep["actualOrEstimatedStart"] = (midnight + timedelta(minutes=30)).strftime(FMT)
    source = _source(Upstream([old_dep, dep], [arr], failing={(DEST, "2026-10-18")}), clock)

    rows, dest_failure = await _between(source)
    assert [row["trainNumber"] for row in rows] == (["955", "966"] if late else ["966"])
    assert rows[-1]["destHit"] is True
    assert (dest_failure is not None) is dest_error


async def test_failed_extra_day_board_is_not_an_outage(caplog) -> None:
    """Between 00:00 and 03:00 yesterday's boards are asked for too. When
    only those fail, the stations answer: no "unavailable" warning (and no
    "answers again" later). Today's board failing is still one."""
    clock = Clock("2026-10-19T00:30:00+02:00")
    dep, _arr = _board(clock.wall + timedelta(minutes=10))
    upstream = Upstream([dep], failing={(ORIGIN, "2026-10-18"), (DEST, "2026-10-18")})
    source = _source(upstream, clock)

    rows, dest_failure = await _between(source)
    assert len(rows) == 1
    # Without yesterday's origin board no row is a train of yesterday's, so
    # yesterday's arrivals are nobody's destHit.
    assert dest_failure is None
    assert _warnings(caplog) == []

    upstream.failing = {DEST}
    clock.tick(ELVIRA_CACHE_TTL + 1)
    await _between(source)
    warnings = _warnings(caplog)
    assert len(warnings) == 1 and DEST in warnings[0]


async def test_error_when_no_origin_board_arrives() -> None:
    source = _source(Upstream(failing={ORIGIN}), Clock("2026-10-19T00:30:00+02:00"))
    with pytest.raises(ElviraError, match="HTTP 503"):
        await _between(source)


async def test_error_when_todays_origin_board_fails() -> None:
    """22:30 with three hours ahead asks today's and tomorrow's boards. When
    only tomorrow's arrives, its post-midnight trains are not the answer:
    every train of this evening would be missing without a word."""
    clock = Clock("2026-10-19T22:30:00+02:00")
    tonight, _ = _board(clock.wall + timedelta(minutes=20))
    after_midnight, _ = _board(clock.wall + timedelta(minutes=110), code="900")
    source = _source(Upstream([tonight, after_midnight], failing={(ORIGIN, "2026-10-19")}), clock)
    with pytest.raises(ElviraError, match="HTTP 503"):
        await _between(source, 180)


@pytest.mark.parametrize("error", [ElviraError("TimeoutError"), ElviraRateLimited("rate limited")])
def test_tomorrows_origin_board_failing_is_said(error) -> None:
    """23:50 with three hours ahead: tomorrow's origin board is most of the
    window. Its failure comes with tonight's rows; yesterday's, a few late
    trains, stays silent."""
    now = datetime(2026, 10, 19, 23, 50, tzinfo=TZ)
    tonight, tonight_arr = _board(now + timedelta(minutes=5), now + timedelta(minutes=70))
    after, after_arr = _board(now + timedelta(minutes=60), now + timedelta(minutes=120), code="900")
    after["trainId"] = after_arr["trainId"] = "t900"
    today, tomorrow = date(2026, 10, 19), date(2026, 10, 20)
    boards = {
        (ORIGIN, today): ([tonight], []),
        (ORIGIN, tomorrow): ([after], []),
        (DEST, today): ([], []),
        (DEST, tomorrow): ([], [tonight_arr, after_arr]),
    }
    win = plan_window(now, 180)
    whole = settle(win, ORIGIN, DEST, boards)
    assert [r["trainNumber"] for r in whole.rows] == ["966", "900"] and whole.late_failure is None
    part = settle(win, ORIGIN, DEST, {**boards, (ORIGIN, tomorrow): error})
    assert [r["trainNumber"] for r in part.rows] == ["966"]
    assert part.late_failure is error and part.dest_failure is None and part.origin_failure is None


async def test_a_call_says_when_tomorrows_origin_board_failed() -> None:
    clock = Clock("2026-10-19T23:50:00+02:00")
    dep, arr = _board(clock.wall + timedelta(minutes=5), clock.wall + timedelta(minutes=70))
    source = _source(Upstream([dep], [arr], failing={(ORIGIN, "2026-10-20")}), clock)
    rows, failure = await _between(source, 180)
    assert [r["trainNumber"] for r in rows] == ["966"]
    assert type(failure) is ElviraError and "HTTP 503" in str(failure)


async def test_requests_are_rate_limited(caplog) -> None:
    """Any logged-in user can call elvira_between and every new station pair
    is new boards: past the burst a board is refused (one log line, no
    request, not an outage), and the clock refills the bucket."""
    clock = Clock(NOON)
    upstream = Upstream()
    source = _source(upstream, clock)

    # One service day at noon: the first call takes the destination board
    # too, every further origin one board.
    for n in range(elvira.ELVIRA_BURST - 1):
        assert await _between(source, origin=f"0055{n:05d}") == ([], None)
    assert len(upstream.calls) == elvira.ELVIRA_BURST
    for n in range(100, 105):
        with pytest.raises(ElviraRateLimited, match="rate limited"):
            await _between(source, origin=f"0055{n:05d}")
    assert len(upstream.calls) == elvira.ELVIRA_BURST
    assert len([m for m in _warnings(caplog) if "rate limit" in m]) == 1
    assert not [m for m in _warnings(caplog) if "unavailable" in m]

    clock.mono += 1 / elvira.ELVIRA_RATE
    assert await _between(source, origin="005500200") == ([], None)
    assert len(upstream.calls) == elvira.ELVIRA_BURST + 1


async def test_station_answering_again_is_logged_despite_a_refused_board(caplog) -> None:
    """A station that was down and now answers some boards, while the rate
    limit refuses another, has answered: one "answers again" line, not
    silence until every board of a later call gets through."""
    caplog.set_level(logging.INFO, logger=elvira.__name__)
    # Two service days after midnight: four boards per call, fetched origin
    # today, origin yesterday, destination yesterday, destination today.
    upstream = Upstream(failing={ORIGIN, DEST})
    source = _source(upstream, Clock("2026-10-19T00:30:00+02:00"), burst=7)
    with pytest.raises(ElviraError):
        await _between(source)
    assert len([m for m in _warnings(caplog) if "unavailable" in m]) == 2

    upstream.failing.clear()
    rows, dest_failure = await _between(source)
    assert rows == [] and type(dest_failure) is ElviraRateLimited
    assert len(upstream.calls) == 4 + 3
    again = [r.getMessage() for r in caplog.records if "answers again" in r.getMessage()]
    assert sorted(again) == sorted(f"ELVIRA StationInfo {code} answers again" for code in (ORIGIN, DEST))


async def test_todays_origin_board_gets_the_last_token() -> None:
    """After midnight a call needs yesterday's boards too; with one token
    left it goes to today's origin board, without which the call fails."""
    upstream = Upstream()
    source = _source(upstream, Clock("2026-10-21T00:30:00+02:00"), burst=1)

    rows, dest_failure = await _between(source)
    assert rows == [] and type(dest_failure) is ElviraRateLimited
    assert upstream.calls == [(ORIGIN, "2026-10-21")]


async def test_boards_leave_memory_by_the_cache_timer_and_close_stops_it() -> None:
    """Megabytes per board: the cache's expiry timer (call_later) drops them
    once nobody polls; close() (Home Assistant stopping) cancels it."""
    timers: list[tuple[float, object]] = []
    cancelled: list[bool] = []

    def call_later(delay, action):
        timers.append((delay, action))
        return lambda: cancelled.append(True)

    clock = Clock(NOON)
    upstream = Upstream()
    source = _source(upstream, clock, call_later=call_later)
    await _between(source)
    assert [delay for delay, _ in timers] == [ELVIRA_CACHE_TTL]

    clock.tick(ELVIRA_CACHE_TTL)
    timers[0][1]()
    # Dropped by the timer: the next call asks again.
    clock.tick(-ELVIRA_CACHE_TTL)
    await _between(source)
    assert len(upstream.calls) == 4

    source.close()
    assert cancelled == [True]


async def test_the_board_cache_keeps_to_its_byte_budget(monkeypatch) -> None:
    """ELVIRA_CACHE_MAX boards are not a bound on memory: a station's board
    can hold long strings, and any logged-in user can ask for any station
    and day. Past ELVIRA_CACHE_BYTES the oldest board goes first."""
    monkeypatch.setattr(elvira, "ELVIRA_CACHE_BYTES", 1_000_000)
    calls: list[str] = []

    async def fetch(code, day, max_count=STATIONINFO_MAX_COUNT):
        calls.append(code)
        # Some 300 kB a board.
        return [{"code": code, "name": code * (300_000 // len(code))}], []

    source = ElviraBoards(fetch, now=Clock(NOON).now, monotonic=Clock(NOON).monotonic)
    day = date(2026, 10, 19)
    codes = [f"0055{n:05d}" for n in range(6)]
    for code in codes:
        await source.board(code, day)
    assert len(source._cache) == 3
    # The newest three are kept: asked again, only the oldest goes out.
    for code in [*codes[3:], codes[0]]:
        await source.board(code, day)
    assert calls == [*codes, codes[0]]
    assert len(source._cache) <= ELVIRA_CACHE_MAX


# --- The StationInfo request (fetch_station) ---


class _Content:
    def __init__(self, body: bytes) -> None:
        self._body = body

    async def iter_chunked(self, size: int):
        for start in range(0, len(self._body), size):
            yield self._body[start : start + size]


class _Response:
    """A StationInfo answer: body is JSON-encoded unless it is bytes
    already; content_length as a server would send it, or none."""

    def __init__(self, status=200, body=None, exc=None, content_length=None) -> None:
        self.status = status
        self._exc = exc
        raw = body if isinstance(body, bytes) else json.dumps(body).encode()
        self.content = _Content(raw)
        self.content_length = content_length

    async def __aenter__(self):
        if self._exc is not None:
            raise self._exc
        return self

    async def __aexit__(self, *_exc) -> bool:
        return False


class _Session:
    def __init__(self, response: _Response) -> None:
        self.response = response
        self.posts: list[tuple[str, dict]] = []

    def post(self, url, *, json, headers, timeout, allow_redirects):
        self.posts.append((url, json))
        return self.response


async def test_fetch_station_asks_for_a_whole_service_day() -> None:
    session = _Session(_Response(body={"stationSchedulerDetails": {}}))
    assert await fetch_station(session, ORIGIN, date(2026, 11, 6)) == ([], [])
    ((url, payload),) = session.posts
    assert url == ELVIRA_URL
    assert payload == {
        "type": "StationInfo",
        "travelDate": "2026-11-06T00:00:00",
        "stationNumberCode": ORIGIN,
        "minCount": "0",
        "maxCount": "2000",
    }


# Fields of a whole StationInfo row (2026-11-16) that no row is made of.
_STATION = {
    "id": 2216, "isAlias": False, "name": "Budapest-Déli", "code": "005501016", "baseCode": "3639",
    "isInternational": False, "country": "Magyarország", "coutryIso": "HU",
    "modalities": [{"code": 100, "name": None, "defaultColor": "#1C4281", "sign": {"fontName": "MNR2007"}}],
}
_UNREAD = {
    "aggregatedServiceIds": [], "seatReservationCode": "4770", "companyCode": None, "route": None,
    "startStation": _STATION, "startDate": "2026-11-16T00:00:00+01:00", "origStartStation": None,
    "virtualStart": False, "modality": _STATION["modalities"][0], "distance": 0, "fullName": "4770",
    "kinds": [{"name": "személyvonat", "sortName": "BEG", "code": "3038", "startStation": _STATION}],
    "kindsToDisplay": [{"name": "személyvonat", "sortName": "BEG", "endStation": _STATION}],
    "viszonylatObject": {"jel": "G44", "startStation": _STATION}, "havarianInfok": {"aktualis": []},
    "jeEszkozAlapId": 4.0, "startTimeZone": "+01:00", "actualStart": None, "estimatedStart": None,
}


def _whole(row: dict) -> dict:
    """A row as StationInfo sends it: the fields read, and the rest."""
    out = {**_UNREAD, **row}
    for key in ("endStation", "kind"):
        if isinstance(out.get(key), dict):
            out[key] = {**_STATION, "sign": {"character": "x"}, **out[key]}
    if isinstance(out.get("services"), list):
        out["services"] = [
            {"id": None, "sign": {"fontName": "MNR2007", "character": "y"}, "foreignNames": {"en": "x"}, **svc}
            for svc in out["services"]
        ]
    return out


async def _fetched(departures, arrivals) -> Board:
    body = {"stationSchedulerDetails": {
        "station": _STATION, "services": [], "moreResult": False, "havariaInfos": [],
        "departureScheduler": departures, "arrivalScheduler": arrivals,
    }, "trainSchedulerDetails": None, "maintenance": None}
    return await fetch_station(_Session(_Response(body=body)), ORIGIN, date(2026, 9, 30))


async def test_a_board_keeps_only_the_fields_its_rows_are_made_of() -> None:
    """A busy station's day is megabytes of JSON, several times that
    decoded: the cache keeps a dozen fields of a row, and one copy of a
    service, a kind or a terminus the rows share."""
    now = datetime.fromisoformat(NOON)
    dep, arr = _board(now + timedelta(minutes=10), now + timedelta(minutes=50))
    dep = dict(dep, viszonylatiJel={"jel": "G44", "sign": {"fontName": "x"}}, endStation={"name": "Szombathely"},
               kind={"name": "InterCity", "sortName": "IC"}, services=[{"code": "3880", "description": "Helyjegy"}],
               fullShortType="IC", endTrack="7", actualOrEstimatedStart=dep["start"])
    later = dict(dep, trainId="t2", code="968")
    departures, arrivals = board = await _fetched([_whole(dep), _whole(later)], [_whole(arr)])
    assert departures == [dict(dep, viszonylatiJel={"jel": "G44"}), dict(later, viszonylatiJel={"jel": "G44"})]
    assert arrivals == [arr]
    for key in ("services", "kind", "endStation", "viszonylatiJel"):
        assert departures[0][key] is departures[1][key]
    whole = len(json.dumps({"d": [_whole(dep), _whole(later)], "a": [_whole(arr)]}).encode())
    assert isinstance(board, Board) and 0 < board.nbytes < whole / 2


async def test_rows_from_a_kept_board_are_the_whole_board_s() -> None:
    """The shared ELVIRA case (tests/fixtures/elvira) from whole StationInfo
    rows: the same rows, and the same answer of between() (settle,
    next_boards) as from the rows themselves."""
    case = json.loads((Path(__file__).parent / "fixtures" / "elvira" / "between.json").read_text(encoding="utf-8"))
    now = datetime.fromisoformat(case["now"])
    odep, _ = await _fetched([_whole(row) for row in case["origin_departures"]], [])
    _, darr = await _fetched([], [_whole(row) for row in case["dest_arrivals"]])
    rows = rows_from_stationinfo(odep, darr, TZ, now, now + timedelta(minutes=case["minutes_after"]), case["dest_name"])
    assert json.dumps(rows, ensure_ascii=False) == json.dumps(case["rows"], ensure_ascii=False)

    class Boards(Upstream):
        def __init__(self, departures, arrivals) -> None:
            super().__init__()
            self.boards = departures, arrivals

        def answer(self, code: str, day: date):
            if day != now.date():
                return [], []
            return (self.boards[0], []) if code == ORIGIN else ([], self.boards[1])

    answers = []
    for departures, arrivals in ((case["origin_departures"], case["dest_arrivals"]), (odep, darr)):
        source = _source(Boards(departures, arrivals), Clock(case["now"]))
        answers.append(await _between(source, case["minutes_after"], dest_name=case["dest_name"]))
        source.close()
    assert answers[0][0] == answers[1][0] == case["rows"] and answers[0][1] is answers[1][1] is None


@pytest.mark.parametrize(
    ("response", "detail"),
    [
        (_Response(status=503), "HTTP 503"),
        (_Response(exc=asyncio.TimeoutError()), "TimeoutError"),
        (_Response(exc=aiohttp.ClientConnectionError()), "ClientConnectionError"),
        (_Response(body=b"<html>Karbantartas</html>"), "JSONDecodeError"),
        (_Response(body=b"\xff\xfe{"), "UnicodeDecodeError"),
        (_Response(body=[1, 2]), "unexpected response"),
        (_Response(body="nope"), "unexpected response"),
        # A 200 without stationSchedulerDetails is an error page or a
        # changed API, not a day without trains.
        (_Response(body={}), "unexpected response"),
        (_Response(body={"stationSchedulerDetails": None}), "unexpected response"),
        (_Response(body={"message": "Hiba"}), "unexpected response"),
        # Nested deeper than the decoder goes: RecursionError, not a ValueError.
        (_Response(body=b"[" * 100_000 + b"]" * 100_000), "RecursionError"),
    ],
)
async def test_fetch_station_failures_are_elvira_errors(response, detail) -> None:
    with pytest.raises(ElviraError) as err:
        await fetch_station(_Session(response), ORIGIN, date(2026, 10, 19))
    assert type(err.value) is ElviraError and str(err.value) == detail


@pytest.mark.parametrize("status", [302, 307])
async def test_a_redirect_is_a_failure_and_not_followed(socket_enabled, monkeypatch, status) -> None:
    """A real session follows one by default, to any address (a device's in
    the local network), after a 307 with the POST's body."""
    asked: list[str] = []

    async def handle(request: web.Request) -> web.Response:
        asked.append(request.path)
        if request.path == "/device":
            return web.json_response({"stationSchedulerDetails": {}})
        return web.Response(status=status, headers={"Location": "/device"})

    app = web.Application()
    app.router.add_route("*", "/{path:.*}", handle)
    async with TestServer(app) as server, aiohttp.ClientSession() as session:
        monkeypatch.setattr(elvira, "ELVIRA_URL", str(server.make_url("/api")))
        with pytest.raises(ElviraError, match=f"HTTP {status}"):
            await fetch_station(session, ORIGIN, date(2026, 10, 19))
    assert asked == ["/api"]


async def test_a_decoding_failing_after_its_timeout_is_not_logged(monkeypatch) -> None:
    errors = loop_errors(monkeypatch)
    decoding = asyncio.get_running_loop().create_future()
    session = _Session(_Response(body={"stationSchedulerDetails": {}}))
    task = asyncio.ensure_future(fetch_station(session, ORIGIN, date(2026, 10, 19), executor=lambda *_args: decoding))
    await asyncio.sleep(0.01)
    task.cancel()
    await asyncio.sleep(0.01)
    # It holds its turn until the decoding ends.
    assert not task.done()
    decoding.set_exception(ElviraError("JSONDecodeError"))
    with pytest.raises(asyncio.CancelledError):
        await task
    assert errors == []


async def test_an_oversized_board_is_an_elvira_error_and_not_read_whole(monkeypatch) -> None:
    monkeypatch.setattr(elvira, "MAX_BOARD_BYTES", 1000)
    body = json.dumps({"stationSchedulerDetails": {"departureScheduler": [{"code": "1" * 2000}]}}).encode()
    with pytest.raises(ElviraError) as err:
        await fetch_station(_Session(_Response(body=body)), ORIGIN, date(2026, 10, 19))
    assert str(err.value) == "over 1000 bytes"
    # A Content-Length over it is refused before the body is read.
    with pytest.raises(ElviraError) as err:
        await fetch_station(_Session(_Response(body=b"{}", content_length=5000)), ORIGIN, date(2026, 10, 19))
    assert str(err.value) == "5000 bytes, over 1000"


async def test_boards_are_asked_and_decoded_elvira_fetches_at_a_time() -> None:
    """A busy station's board is tens of MB until it is parsed: the misses
    of many calls at once wait for a turn, and every board still arrives."""
    clock = Clock(NOON)
    now = clock.now()
    under_way = []
    most = 0
    gate = asyncio.Event()

    async def fetch(code: str, day: date, max_count: str):
        nonlocal most
        under_way.append(code)
        most = max(most, len(under_way))
        await gate.wait()
        under_way.remove(code)
        dep, arr = _board(now + timedelta(minutes=10), now + timedelta(minutes=50), code=code[-3:])
        return [dep], [arr]

    source = ElviraBoards(fetch, now=clock.now, monotonic=clock.monotonic)
    codes = [f"005510{i:03d}" for i in range(6)]
    asked = asyncio.gather(*(source.board(code, now.date()) for code in codes))
    for _ in range(5):
        await asyncio.sleep(0)
    assert len(under_way) == elvira.ELVIRA_FETCHES
    gate.set()
    boards = await asked
    assert most == elvira.ELVIRA_FETCHES and not under_way
    assert [departures[0]["code"] for departures, _arrivals in boards] == [code[-3:] for code in codes]
    source.close()


async def test_a_board_s_body_is_let_go_of_before_it_is_decoded_to_objects() -> None:
    """Kelenföld's 7.4 MB body is 14.6 MB as text: the body is one buffer
    (not chunks and their join), emptied once it is text."""
    bodies = []
    sizes = []
    real_loads = json.loads

    async def executor(func, body):
        bodies.append(body)
        return func(body)

    def loads(text, *args, **kwargs):
        sizes.append(len(bodies[0]))
        return real_loads(text, *args, **kwargs)

    session = _Session(_Response(body={"stationSchedulerDetails": {"arrivalScheduler": [{"code": "4951"}]}}))
    with pytest.MonkeyPatch.context() as mp:
        mp.setattr(elvira.json, "loads", loads)
        board = await fetch_station(session, ORIGIN, date(2026, 11, 16), executor=executor)
    assert board == ([], [{"code": "4951"}])
    assert isinstance(bodies[0], bytearray) and sizes == [0]


async def test_a_board_is_decoded_off_the_event_loop() -> None:
    """A busy station's day is megabytes of JSON: json.loads and the rows
    run in the executor, not on the event loop."""
    loop_thread = threading.get_ident()
    seen: list[tuple[str, int]] = []
    real_loads = json.loads

    def loads(body, *args, **kwargs):
        seen.append(("loads", threading.get_ident()))
        return real_loads(body, *args, **kwargs)

    session = _Session(_Response(body={"stationSchedulerDetails": {}}))
    with pytest.MonkeyPatch.context() as mp:
        mp.setattr(elvira.json, "loads", loads)
        assert await fetch_station(session, ORIGIN, date(2026, 11, 6)) == ([], [])
    assert seen and all(thread != loop_thread for _what, thread in seen)

    # The executor given is the one used (Home Assistant's in production).
    used: list[str] = []

    async def executor(func, *args):
        used.append(func.__name__)
        return func(*args)

    await fetch_station(session, ORIGIN, date(2026, 11, 6), executor=executor)
    assert used == ["_parse_board"]


async def test_the_rows_over_the_boards_are_settled_off_the_event_loop(monkeypatch) -> None:
    """settle and the second round's next_boards read every row of the
    boards; the first next_boards (no board yet) is only a list of keys."""
    loop_thread = threading.get_ident()
    threads: dict[str, int] = {}
    for name in ("settle", "next_boards"):
        real = getattr(elvira, name)

        def spy(*args, _real=real, _name=name):
            # The last call's thread.
            threads[_name] = threading.get_ident()
            return _real(*args)

        monkeypatch.setattr(elvira, name, spy)
    clock = Clock(NOON)
    dep, arr = _board(clock.now() + timedelta(minutes=10), clock.now() + timedelta(minutes=50))
    source = _source(Upstream([dep], [arr]), clock)
    rows, dest_failure = await _between(source)
    assert [row["trainNumber"] for row in rows] == ["966"] and dest_failure is None
    assert set(threads) == {"settle", "next_boards"}
    assert loop_thread not in threads.values()


async def test_malformed_rows_are_skipped() -> None:
    now = datetime.fromisoformat(NOON)
    dep, _arr = _board(now + timedelta(minutes=10))
    odd = dict(dep, trainId="t2", code="968", viszonylatiJel="IC", endStation="x", services=["3880", None])
    details = {"departureScheduler": [1, "row", None, dep, odd], "arrivalScheduler": {"not": "a list"}}
    session = _Session(_Response(body={"stationSchedulerDetails": details}))

    odep, darr = await fetch_station(session, ORIGIN, now.date())
    assert darr == []
    rows = rows_from_stationinfo(odep, darr, TZ, now, now + timedelta(minutes=15))
    assert [(row["trainNumber"], row["booking"]) for row in rows] == [("966", True), ("968", False)]
    assert rows[1]["label"] == "GÖCSEJ" and rows[1]["head"] == "" and rows[1]["end"] == ""


@pytest.mark.parametrize("value", ["0001-01-01T00:00:00", "9999-12-31T23:59:59-05:00", "2026-13-01T00:00:00", "soon"])
def test_a_time_out_of_range_is_no_time(value) -> None:
    assert elvira._iso_dt(value, TZ) is None


# --- Rows and service flags (pure) ---


def _svc(**kwargs):
    return {"services": [kwargs]}


@pytest.mark.parametrize(
    ("row", "flag", "expected"),
    [
        (_svc(code="3880", description=""), "booking", True),
        (_svc(key="SZOLGALTATAS#3880"), "booking", True),
        (_svc(description="Helyjegy váltása kötelező"), "booking", True),
        # Helyjegy váltható, not required.
        (_svc(code="94345", description="Helyjegy váltható."), "booking", False),
        (_svc(code="13880"), "booking", False),
        (_svc(code="SZOLGALTATAS#8163379", description="Országbérlettel igénybe vehető"), "nationalPass", True),
        (_svc(code="SZOLGALTATAS#3880", description="Helyjegy váltása kötelező"), "nationalPass", False),
        (
            _svc(
                code="SZOLGALTATAS#8586013",
                description="Belföldi utazásra a kijelölt viszonylaton helyjegy váltása nélkül igénybe vehető 2. kocsiosztályon.",
            ),
            "reservationFreeSection",
            True,
        ),
        (_svc(code="SZOLGALTATAS#3857", description="Kerékpár nem szállítható"), "bikesAllowed", False),
        (_svc(code="SZOLGALTATAS#8595413", description="Kerékpár a megjelölt helyen szállítható."), "bikesAllowed", True),
    ],
)
def test_service_flags(row, flag, expected) -> None:
    assert parse_elvira_services(row)[flag] is expected


def test_train_kind_for_a_row_with_only_a_number() -> None:
    assert elvira._kind_from_row({"kind": {"name": "sebesvonat", "sortName": None}}) == "S"
    assert elvira._kind_from_row({"kind": {"name": "személyvonat", "sortName": "Sz"}}) == "Sz"
    assert elvira._kind_from_row({"kind": {"name": "InterCity", "sortName": "IC"}}) == "IC"
    assert elvira._kind_from_row({"kind": None}) == ""


EVENING = datetime(2026, 9, 30, 17, 20, tzinfo=TZ)
START = EVENING + timedelta(minutes=40)
GOCSEJ = {
    "trainId": "2975814",
    "code": "966",
    "name": "GÖCSEJ",
    "start": START.strftime(FMT),
    "actualOrEstimatedStart": START.strftime(FMT),
    "startTrack": "6",
    "endStation": {"name": "Szombathely"},
    "services": [{"code": "3880", "description": "Helyjegy váltása kötelező"}],
}
GEMENC = {
    "trainId": "1",
    "code": "800",
    "name": "GEMENC",
    "start": (EVENING + timedelta(minutes=50)).strftime(FMT),
    "startTrack": "3",
    "endStation": {"name": "Baja"},
    "services": [{"code": "3880"}],
}
G43 = {
    "trainId": "2",
    "code": "3511",
    "name": "G43",
    "start": (EVENING + timedelta(minutes=55)).strftime(FMT),
    "startTrack": "5",
    "endStation": {"name": "Budapest-Déli"},
    "services": [{"code": "94345", "description": "Helyjegy váltható."}],
}
GOCSEJ_ARR = [{"trainId": "2975814", "code": "966", "arrive": (START + timedelta(minutes=62)).strftime(FMT)}]


def _rows(odep, darr, now=EVENING, minutes=180, dest_name="", later=False):
    return rows_from_stationinfo(odep, darr, TZ, now, now + timedelta(minutes=minutes), dest_name, later)


def test_origin_rows_without_a_destination_board() -> None:
    by_num = {r["trainNumber"]: r for r in _rows([GOCSEJ, GEMENC, G43], [], dest_name="Kelenföld")}
    assert list(by_num) == ["966", "800", "3511"]
    gocsej = by_num["966"]
    assert (gocsej["booking"], gocsej["nationalPass"], gocsej["destHit"], gocsej["travel"], gocsej["platform"]) == (
        True,
        False,
        False,
        None,
        "6",
    )
    # Every row carries its train's terminus; head stays the card's destination.
    assert (gocsej["end"], gocsej["head"], by_num["3511"]["end"]) == ("Szombathely", "Kelenföld", "Budapest-Déli")
    assert by_num["3511"]["booking"] is False


def test_a_non_string_start_is_skipped_not_a_type_error() -> None:
    """The estimated start identifies the run instead."""
    odd = dict(G43, start={"x": 1}, actualOrEstimatedStart=G43["start"])
    assert [r["trainNumber"] for r in _rows([odd], [])] == ["3511"]


def test_destination_hit_fills_the_travel_time() -> None:
    (row,) = _rows([GOCSEJ], GOCSEJ_ARR, dest_name="Kelenföld")
    assert (row["destHit"], row["travel"], row["booking"]) == (True, 62, True)


@pytest.mark.parametrize(
    ("infos", "canceled"),
    [
        # Train 3522 on Kelenföld's board of 2026-12-27.
        ({"aktualisKeses": 0, "havariaInfo": ["Nem közlekedik."], "kesesInfo": ""}, True),
        ({"havariaInfo": ["A vonat étkezőkocsi nélkül közlekedik. ", " NEM  közlekedik "]}, True),
        ({"havariaInfo": ["A vonat nem közlekedik."]}, True),
        # Notices of a train that runs, or runs on a part of its way.
        ({"havariaInfo": ["A vonat 1-es számú 1. osztályú kocsi nélkül közlekedik. "]}, False),
        ({"havariaInfo": ["A vonat utolsó négy kocsija csak Szombathelyig közlekedik. "]}, False),
        ({"havariaInfo": ["Nem közlekedik Tárnok és Székesfehérvár között."]}, False),
        ({"havariaInfo": ["Tárnok és Székesfehérvár között nem közlekedik."]}, False),
        ({"havariaInfo": ["Tárnok és Székesfehérvár között pótlóbusz közlekedik."]}, False),
        ({"havariaInfo": None, "kesesInfo": "3 perc késés: "}, False),
        ({"havariaInfo": [None, 7, {"x": 1}]}, False),
        ([], False),
        (None, False),
    ],
)
async def test_a_train_that_does_not_run_is_a_cancelled_row(infos, canceled) -> None:
    """Also from the board as kept (_parse_board)."""
    marked = dict(GOCSEJ, havarianInfok=infos)
    odep, _ = await _fetched([_whole(marked)], [])
    for departures in ([marked], odep):
        (row,) = _rows(departures, GOCSEJ_ARR)
        assert (row["trainNumber"], row["destHit"], row["canceled"]) == ("966", True, canceled)


def test_a_train_under_way_stays_a_row_against_the_clock_not_before_a_later_start() -> None:
    gone = dict(GOCSEJ, start=(EVENING - timedelta(minutes=20)).strftime(FMT))
    gone["actualOrEstimatedStart"] = gone["start"]
    assert [r["trainNumber"] for r in _rows([gone], GOCSEJ_ARR)] == ["966"]
    assert _rows([gone], GOCSEJ_ARR, later=True) == []
    assert len(_rows([GOCSEJ], GOCSEJ_ARR, later=True)) == 1


def test_longest_run() -> None:
    assert longest_run([GOCSEJ, GEMENC], GOCSEJ_ARR, TZ) == timedelta(minutes=62)
    assert longest_run([GEMENC], GOCSEJ_ARR, TZ) is None


@pytest.mark.parametrize(("dep", "arr"), [
    ("9999-12-31T20:00:00", "9999-12-31T21:00:00"),
    ("1999-12-31T22:00:00", "1999-12-31T23:00:00"),
    ("2101-01-01T08:00:00", "2101-01-01T09:00:00"),
])
def test_a_run_in_an_impossible_year_is_skipped_not_an_overflow(dep, arr) -> None:
    """Near 9999, start + MAX_TRAVEL overflows: that run goes, the train's
    other run stays."""
    odd = dict(GOCSEJ, start=dep, actualOrEstimatedStart=dep)
    darr = [*GOCSEJ_ARR, dict(GOCSEJ_ARR[0], arrive=arr)]
    assert longest_run([odd, GOCSEJ], darr, TZ) == timedelta(minutes=62)
    assert [(r["trainNumber"], r["travel"]) for r in _rows([odd, GOCSEJ], darr)] == [("966", 62)]


def test_a_past_arrival_of_the_same_code_is_no_destination_hit() -> None:
    stale = [{"trainId": "morning-other", "code": "966", "arrive": EVENING.replace(hour=8, minute=10).strftime(FMT)}]
    (row,) = _rows([GOCSEJ], stale, dest_name="Kelenföld")
    assert (row["trainNumber"], row["destHit"], row["travel"], row["booking"], row["platform"]) == (
        "966",
        False,
        None,
        True,
        "6",
    )


def test_a_repeated_code_matches_the_run_arriving_after_midnight() -> None:
    evening = datetime(2026, 9, 30, 22, 30, tzinfo=TZ)
    late_start = (evening + timedelta(minutes=50)).strftime(FMT)
    late = dict(GOCSEJ, start=late_start, actualOrEstimatedStart=late_start)
    two_runs = [
        {"trainId": "morning-run", "code": "966", "arrive": evening.replace(hour=9).strftime(FMT)},
        {
            "trainId": "night-run",
            "code": "966",
            "arrive": (evening + timedelta(minutes=120)).strftime(FMT),
        },
    ]
    (row,) = _rows([late], two_runs, now=evening, dest_name="Szombathely")
    assert (row["destHit"], row["travel"]) == (True, 70)


def test_a_delayed_train_of_yesterday_is_listed_once_with_its_delay() -> None:
    night = datetime(2026, 10, 1, 0, 40, tzinfo=TZ)
    delayed = dict(
        GOCSEJ,
        trainId="",
        start=(night - timedelta(minutes=50)).strftime(FMT),
        actualOrEstimatedStart=(night + timedelta(minutes=5)).strftime(FMT),
    )
    rows = _rows([delayed, delayed], [], now=night, minutes=60)
    assert [row["delay"] for row in rows] == [55 * 60]


def test_rows_across_the_autumn_clock_change() -> None:
    """2026-10-25 03:00 CEST becomes 02:00 CET: travel and delay are real
    minutes, and a train before now in the repeated hour is gone."""
    night = datetime(2026, 10, 25, 1, 40, tzinfo=TZ)
    train = dict(
        GOCSEJ,
        trainId="dst-night",
        code="40400",
        start="2026-10-25T01:50:00",
        actualOrEstimatedStart="2026-10-25T01:55:00+02:00",
    )
    arrival = [{"trainId": "dst-night", "code": "40400", "arrive": "2026-10-25T03:20:00"}]
    (row,) = _rows([train], arrival, now=night, dest_name="Szeged")
    assert (row["travel"], row["delay"]) == (145, 5 * 60)
    assert row["dep"] == int(datetime(2026, 10, 24, 23, 55, tzinfo=UTC).timestamp())

    # 02:30 CET is after 02:40 CEST, although its wall clock is earlier.
    after_change = datetime(2026, 10, 25, 2, 30, fold=1, tzinfo=TZ)
    left = dict(GOCSEJ, trainId="left", code="40402", start="2026-10-25T02:40:00+02:00")
    left["actualOrEstimatedStart"] = left["start"]
    due = dict(GOCSEJ, trainId="due", code="40404", start="2026-10-25T02:40:00+01:00")
    due["actualOrEstimatedStart"] = due["start"]
    assert [r["trainNumber"] for r in _rows([left, due], [], now=after_change, minutes=60)] == ["40404"]


def test_the_same_train_number_tomorrow_is_not_this_run_s_arrival() -> None:
    """Train 2345 runs the other way: it passes the destination at 17:10 and
    the origin at 17:40. Tomorrow's 17:10 at the destination is not its
    arrival: no destHit, no 23.5-hour travel time."""
    eve = datetime(2026, 10, 21, 17, 0, tzinfo=TZ)
    back = _rows(
        [{"trainId": "T-today", "code": "2345", "start": eve.replace(minute=40).isoformat()}],
        [
            {"trainId": "T-today", "code": "2345", "arrive": eve.replace(minute=10).isoformat()},
            {"trainId": "T-tomorrow", "code": "2345", "arrive": (eve + timedelta(days=1)).replace(minute=10).isoformat()},
        ],
        now=eve,
        minutes=480,
    )
    assert [(r["destHit"], r["travel"]) for r in back] == [(False, None)]
    # The code fallback still pairs today's arrival (85 min), not tomorrow's.
    fwd = _rows(
        [{"trainId": "A", "code": "2346", "start": eve.replace(minute=40).isoformat()}],
        [
            {"trainId": "B", "code": "2346", "arrive": eve.replace(hour=19, minute=5).isoformat()},
            {"trainId": "C", "code": "2346", "arrive": (eve + timedelta(days=1)).replace(hour=19, minute=5).isoformat()},
        ],
        now=eve,
        minutes=480,
    )
    assert [(r["destHit"], r["travel"]) for r in fwd] == [(True, 85)]


# --- The outage log (pure) ---


def test_outage_log_is_bounded_in_time_and_size(caplog) -> None:
    caplog.set_level(logging.INFO, logger=elvira.__name__)
    clock = [0.0]
    log = OutageLog(lambda: clock[0])
    boom = RuntimeError("timeout")

    def report(code, err, at):
        clock[0] = at
        log.report(code, err)

    def unavailable():
        return [m for m in caplog.messages if "unavailable" in m]

    report("005510009", boom, 0.0)
    report("005510009", boom, 45.0)
    # A failing station is warned about once, not every poll.
    assert len(unavailable()) == 1 and list(log.down) == ["005510009"]
    # After ELVIRA_DOWN_TTL a station that never answered is forgotten and warned about again.
    report("005510009", boom, ELVIRA_DOWN_TTL + 1.0)
    assert len(unavailable()) == 2 and log.down["005510009"] == ELVIRA_DOWN_TTL + 1.0
    # An answer clears it with one line.
    report("005510009", None, ELVIRA_DOWN_TTL + 50.0)
    assert "005510009" not in log.down and "answers again" in caplog.messages[-1]
    # Stale entries go even when only other stations are polled.
    report("008000001", boom, 100.0)
    report("008000002", None, ELVIRA_DOWN_TTL + 100.0)
    assert "008000001" not in log.down
    # At most ELVIRA_DOWN_MAX stations are remembered, the oldest dropped first.
    for i in range(ELVIRA_DOWN_MAX + 10):
        report(f"0090{i:05d}", boom, 200_000.0 + i)
    assert len(log.down) == ELVIRA_DOWN_MAX
    assert "009000000" not in log.down and f"0090{ELVIRA_DOWN_MAX + 9:05d}" in log.down
