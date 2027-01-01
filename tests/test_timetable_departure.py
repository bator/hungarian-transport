"""The next departure boards read from the city timetable index."""

import asyncio
from datetime import date, datetime
import gzip
import json
from pathlib import Path

import pytest

from custom_components.hungarian_transport import timetable_departure as td
from custom_components.hungarian_transport.responses import (
    PLANNER_NO_FEED,
    PLANNER_NO_STOP,
    PLANNER_RATE_LIMITED,
    PLANNER_UNAVAILABLE,
)

DAY = date(2026, 12, 14)  # a Monday
YMD = DAY.strftime("%Y%m%d")
BASE = td.day_base(DAY)


def _index() -> dict:
    return {
        "o": [["miskolc", "Miskolc — MVK"], ["budaors", "Budaörs — HOMM"]],
        "s": [
            ["budaors:1", "Városi uszoda", "1", 1],
            ["budaors:2", "Budaörs, Kálvária", "2", 1],
            ["budaors:3", "Budaörsi lakótelep", "3", 1],
            ["miskolc:9", "Városi uszoda", "9", 0],
        ],
        # Monday only; the second service runs on the added day alone.
        "c": [["1000000", "20260101", "20261231"], ["0000000", "20260101", "20261231"]],
        "a": [[], [YMD]],
        "r": [[], []],
        "t": [
            [0, "88", [0, 1, 2], [600, 610, 620]],
            [0, "88", [2, 1, 0], [630, 640, 650]],
            [1, "289", [0, 2], [700, 720]],
            [0, "1", [3], [600]],
        ],
    }


def test_a_board_keeps_the_trips_of_its_network_and_stop() -> None:
    board, missing = td.extract(_index(), "budaors", "Városi uszoda", None)
    assert missing is None
    rows = td.board_rows(board, BASE + 590 * 60, 180, 10)
    # The 88 that ends at the stop arrives there: no departure.
    assert [(r["route"], r["dep"]) for r in rows] == [("88", BASE + 600 * 60), ("289", BASE + 700 * 60)]
    assert rows[0]["headsign"] == "Budaörsi lakótelep" and rows[0]["realtime"] is False


def test_a_destination_keeps_the_trips_that_reach_it_with_the_ride_time() -> None:
    board, _ = td.extract(_index(), "budaors", "Városi uszoda", "Kálvária")
    rows = td.board_rows(board, BASE + 590 * 60, 180, 10)
    assert [(r["route"], r["travel"], r["headsign"]) for r in rows] == [("88", 10, "Budaörs, Kálvária")]


def test_lines_and_the_day_filter_the_rows() -> None:
    board, _ = td.extract(_index(), "budaors", "Városi uszoda", None)
    assert [r["route"] for r in td.board_rows(board, BASE + 590 * 60, 180, 10, ["289"])] == ["289"]
    sunday = td.day_base(date(2026, 12, 13))
    assert td.board_rows(board, sunday + 590 * 60, 180, 10) == []


@pytest.mark.parametrize(("origin", "dest", "missing"), [("Nincs ilyen", None, "origin"), ("Városi uszoda", "Sehol", "destination")])
def test_unknown_stops(origin, dest, missing) -> None:
    assert td.extract(_index(), "budaors", origin, dest) == (None, missing)


async def test_query_reads_the_index_once_per_change(tmp_path) -> None:
    path = tmp_path / td.INDEX_NAME
    with gzip.open(path, "wt", encoding="utf-8") as fh:
        json.dump(_index(), fh)
    reads = []

    async def run(func, *args):
        reads.append(args)
        return func(*args)

    now = datetime(2026, 12, 14, 9, 50, tzinfo=td.TZ).timestamp()
    boards = td.TimetableDepartures(tmp_path, run, clock=lambda: now)
    answer = await boards.query("budaors", "Városi uszoda", None, 180, limit=5)
    assert [r["route"] for r in answer["departures"]] == ["88", "289"]
    await boards.query("budaors", "Városi uszoda", None, 180, limit=5)
    assert boards._stamp is not None and len(boards._boards) == 1
    assert (await boards.query("pecs", "x", None, 180, limit=5))["error"] == PLANNER_NO_FEED
    assert (await boards.query("budaors", "Sehol", None, 180, limit=5))["error"] == PLANNER_NO_STOP


async def test_an_actions_index_reads_are_limited(tmp_path) -> None:
    """Any user may call get_departures with any stop, and each new one reads
    the whole index. The sensors' are neither counted nor pushed out."""
    with gzip.open(tmp_path / td.INDEX_NAME, "wt", encoding="utf-8") as fh:
        json.dump(_index(), fh)
    ticks = [0.0]

    async def run(func, *args):
        return func(*args)

    now = datetime(2026, 12, 14, 9, 50, tzinfo=td.TZ).timestamp()
    boards = td.TimetableDepartures(tmp_path, run, lambda: now, lambda: ticks[0])

    async def ask(name: str, limited: bool = True) -> str | None:
        return (await boards.query("budaors", name, None, 180, limit=5, limited=limited)).get("error")

    assert await ask("Városi uszoda", limited=False) is None
    assert {await ask(f"Sehol {n}") for n in range(td.READ_BURST)} == {PLANNER_NO_STOP}
    assert await ask("Máshol") == PLANNER_RATE_LIMITED
    assert await ask("Városi uszoda") is None
    ticks[0] += td.READ_EVERY
    assert await ask("Máshol") == PLANNER_NO_STOP
    for n in range(td.MAX_BOARDS):
        await ask(f"Ott {n}", limited=False)
    assert len(boards._boards) == td.MAX_BOARDS and boards.has(("budaors", "Városi uszoda", ""))


async def test_a_timetable_that_ended_is_no_empty_board(tmp_path) -> None:
    index = _index()
    # Another network's timetable goes on.
    index["c"].append(["1111111", "20260101", "20271231"])
    index["a"].append([])
    index["r"].append([])
    index["t"].append([2, "1", [3, 3], [700, 710]])
    with gzip.open(tmp_path / td.INDEX_NAME, "wt", encoding="utf-8") as fh:
        json.dump(index, fh)

    async def run(func, *args):
        return func(*args)

    async def ask(*when: int) -> dict:
        now = datetime(*when, 9, 50, tzinfo=td.TZ).timestamp()
        return await td.TimetableDepartures(tmp_path, run, clock=lambda: now).query(
            "budaors", "Városi uszoda", None, 180, limit=5
        )

    over = await ask(2027, 1, 4)
    assert over["error"] == PLANNER_UNAVAILABLE and "ended on 20261231" in over["detail"]
    # A day without a trip before the end is an empty board.
    quiet = await ask(2026, 12, 15)
    assert "error" not in quiet and quiet["departures"] == []
    # The answer says how long the network's timetable goes.
    assert quiet["until"] == "2026-12-31" and "until" not in over


async def test_a_damaged_index_is_an_answer(tmp_path) -> None:
    """Bytes changed inside the compressed data: zlib.error, no OSError."""
    path = tmp_path / "city-index.json.gz"
    path.write_bytes(gzip.compress(b"{}")[:10] + b"\xff" * 64)

    async def run(func, *args):
        return func(*args)

    answer = await td.TimetableDepartures(tmp_path, run).query("budaors", "Városi uszoda", None, 180, limit=5)
    assert answer["error"] == PLANNER_UNAVAILABLE


async def test_queries_waiting_together_share_one_read(tmp_path, monkeypatch) -> None:
    """Every sensor asks at a start: one read of the index for all, decoded
    row by row (the decoder keeps the GIL). A broken index is asked again."""
    path = tmp_path / td.INDEX_NAME
    index = _index()
    index["t"] = index["t"] * 200
    with gzip.open(path, "wt", encoding="utf-8") as fh:
        json.dump(index, fh)
    reads, spans = [], []
    opened, decode = gzip.open, json.JSONDecoder.raw_decode
    monkeypatch.setattr(gzip, "open", lambda *args, **kw: reads.append(args) or opened(*args, **kw))

    def raw_decode(self, text, idx=0):
        value, end = decode(self, text, idx)
        spans.append(end - idx)
        return value, end

    monkeypatch.setattr(json.JSONDecoder, "raw_decode", raw_decode)

    async def run(func, *args):
        await asyncio.sleep(0)
        return func(*args)

    boards = td.TimetableDepartures(tmp_path, run, clock=lambda: BASE + 590 * 60)
    ends = [("Városi uszoda", None), ("Városi uszoda", "Kálvária"), ("Kálvária", None), ("Sehol", None)]

    async def ask():
        return await asyncio.gather(*(boards.query("budaors", o, d, 180, limit=1) for o, d in ends))

    answers = await ask()
    assert [[r["headsign"] for r in a["departures"]] for a in answers] == [
        ["Budaörsi lakótelep"], ["Budaörs, Kálvária"], ["Budaörsi lakótelep"], []
    ]
    assert answers[3]["error"] == PLANNER_NO_STOP
    assert len(reads) == 1 and max(spans) < 200
    assert boards._wanted == set()

    path.write_bytes(b"no gzip")
    assert {a["error"] for a in await ask()} == {PLANNER_UNAVAILABLE}
    assert boards._wanted == set()


def test_a_board_reads_the_waits_and_the_calls_that_only_set_down_or_take_on() -> None:
    index = _index()
    index["t"] = [
        # Reaches the destination at 10:10, waits there until 10:25.
        [0, "88", [0, 1, 2], [600, 625, 640], 3, -1, "T1", [[1, 15]]],
        # Only sets down at the stop.
        [0, "289", [2, 0, 1], [600, 610, 620], 3, -1, "T2", [[], [1]]],
        # Only takes on at the destination.
        [0, "37", [0, 1, 2], [605, 615, 625], 3, -1, "T3", [[], [], [1]]],
    ]
    board, _ = td.extract(index, "budaors", "Városi uszoda", "Kálvária")
    rows = td.board_rows(board, BASE + 590 * 60, 180, 10)
    assert [(r["route"], r["travel"], r["arrival"]) for r in rows] == [("88", 10, BASE + 610 * 60)]
    board, _ = td.extract(index, "budaors", "Városi uszoda", None)
    assert [r["route"] for r in td.board_rows(board, BASE + 590 * 60, 180, 10)] == ["88", "37"]


def test_a_minute_keeps_two_ends_and_a_loop_its_next_visit() -> None:
    index = _index()
    index["t"] = [
        [0, "288", [0, 2], [600, 620]],
        [0, "288", [0, 1], [600, 615]],
        # A loop at the stop at 10:00 and again at 11:05.
        [0, "37", [0, 2, 0, 1], [600, 630, 665, 680]],
    ]
    board, _ = td.extract(index, "budaors", "Városi uszoda", None)
    rows = td.board_rows(board, BASE + 600 * 60 + 30, 180, 10)
    assert [(r["route"], r["dep"]) for r in rows] == [("37", BASE + 665 * 60)]
    rows = td.board_rows(board, BASE + 590 * 60, 180, 10)
    assert sorted(r["headsign"] for r in rows if r["route"] == "288") == ["Budaörs, Kálvária", "Budaörsi lakótelep"]


def test_a_loop_trip_is_listed_at_each_of_its_departures() -> None:
    """Asked before its first call, a loop's later one is on the board too;
    one within LOOP_GAP (the other side of the street) is the same departure."""
    index = _index()
    loop = [0, "37", [0, 1, 0, 2, 0, 2, 1], [600, 604, 608, 630, 665, 670, 680]]
    index["t"] = [loop, [1, *loop[1:]]]  # the same ride filed under two services
    board, _ = td.extract(index, "budaors", "Városi uszoda", None)
    rows = td.board_rows(board, BASE + 590 * 60, 180, 10)
    assert [r["dep"] for r in rows] == [BASE + 600 * 60, BASE + 665 * 60]
    assert len({r["trip_id"] for r in rows}) == 2
    # The first call gone, the one after it is the next departure.
    rows = td.board_rows(board, BASE + 601 * 60, 180, 10)
    assert [r["dep"] for r in rows] == [BASE + 608 * 60, BASE + 665 * 60]
    # Each with its own ride to the destination, none that no longer gets there.
    board, _ = td.extract(index, "budaors", "Városi uszoda", "Kálvária")
    rows = td.board_rows(board, BASE + 590 * 60, 180, 10)
    assert [(r["dep"], r["travel"]) for r in rows] == [(BASE + 600 * 60, 4), (BASE + 665 * 60, 15)]
    board, _ = td.extract(index, "budaors", "Kálvária", "Budaörsi lakótelep")
    assert [r["travel"] for r in td.board_rows(board, BASE + 590 * 60, 180, 10)] == [26]


# How the docs' coverage lists name the networks mavplusz.hu lacks (English, Hungarian).
DOCUMENTED = {
    "hodmezovasarhely": ("Hódmezővásárhely", "Hódmezővásárhely"),
    "budaors": ("Budaörs", "Budaörs"),
    "dombovar": ("Dombóvár", "Dombóvár"),
    "kiskunhalas": ("Kiskunhalas", "Kiskunhalas"),
    "varpalota": ("Várpalota", "Várpalota"),
    "kecskemet-kisvasut": ("the Kecskemét narrow-gauge railway", "a kecskeméti kisvasút"),
    "oroshaza": ("Orosháza", "Orosháza"),
    "mor": ("Mór", "Mór"),
    "urom": ("Üröm", "Üröm"),
    "budapest-siklo": ("the Sikló", "a Sikló"),
    "dunakeszi-komp": ("the Dunakeszi", "a dunakeszi"),
    "szentendre-rev": ("Szentendre", "a szentendrei"),
    "balaton-komp": ("Szántód–Tihany ferries", "Szántód–Tihany komp"),
    "budapest-villamos-kiallas": ("BKV's tram", "a BKV villamosok be- és kiállásai"),
}


@pytest.mark.parametrize(
    ("doc", "start", "end", "lang"),
    [
        ("README.md", "| City networks |", "shipped with each release", 0),
        ("docs/realtime.md", "It lacks Dombóvár", "`planner_no_feed`", 0),
        ("docs/manual/README.md", "| City networks (", "| Stop search", 0),
        ("docs/manual/README.hu.md", "| Helyi hálózatok (", "| Megállókeresés", 1),
    ],
)
def test_the_docs_list_every_network_mavplusz_lacks(doc, start, end, lang) -> None:
    """The lists left out the Szántód–Tihany ferry and the tram depot trips."""
    assert set(DOCUMENTED) == set(td.FEEDS)
    text = " ".join((Path(__file__).parents[1] / doc).read_text(encoding="utf-8").split())
    at = text.index(start)
    listed = text[at : text.index(end, at)]
    assert [feed for feed, names in DOCUMENTED.items() if names[lang] not in listed] == []
