"""The planner operators' boards from the timetables in www/, without internet."""

from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
import gzip
import io
import json
from pathlib import Path
import subprocess
import sys
import time
import zipfile

import pytest

from custom_components.hungarian_transport import fallback_departure as fb, mav_index, mav_timetable, timetable_departure
from custom_components.hungarian_transport.planner_board import Endpoint, by_name
from custom_components.hungarian_transport.responses import (
    PLANNER_NO_FEED,
    PLANNER_NO_STOP,
    PLANNER_RATE_LIMITED,
    PLANNER_UNAVAILABLE,
)
from custom_components.hungarian_transport.stop_names import CITY_INDEX, MAV_INDEX, VOLAN_INDEX

SZF, KEL = "005503269", "005501024"

MAV_FEED = {
    "feed_info.txt": "feed_publisher_name,feed_version\nMÁV,20261230.x\n",
    "routes.txt": (
        "route_id,route_short_name,route_long_name,route_type,route_color,route_text_color\n"
        "R1,G43,,2,00aa00,FFFFFF\nR2,,IC 856 TOPART,2,,\nB,VP,,3,,\n"
    ),
    "trips.txt": (
        "route_id,service_id,trip_id,shape_id,trip_short_name,trip_headsign\n"
        "R1,S1,T1,,4711 személyvonat,Budapest-Déli\nR2,S2,T2,,856 TÓPART InterCity,Budapest-Déli\n"
        "B,S1,T3,,3300 pótlóbusz,\nR1,NEVER,T4,,1 x,\n"
    ),
    "stops.txt": (
        "stop_id,stop_name,stop_lat,stop_lon\n"
        f"{SZF},Székesfehérvár,47.18,18.42\n{KEL}_5,Budapest-Kelenföld,47.46,19.02\n"
        "005501016,Budapest-Déli,47.5,19.02\n"
    ),
    "stop_times.txt": (
        "trip_id,arrival_time,departure_time,stop_id,stop_sequence,pickup_type,drop_off_type\n"
        f"T1,23:30:00,23:30:00,{SZF},1,0,1\nT1,24:20:00,24:22:00,{KEL}_5,2,0,0\nT1,24:30:00,24:30:00,005501016,3,1,0\n"
        f"T2,10:00:00,10:00:00,{SZF},1,0,0\nT2,10:35:00,10:36:00,{KEL}_5,2,1,0\nT2,10:45:00,10:45:00,005501016,3,0,0\n"
        f"T3,12:00:00,12:00:00,{SZF},1,,\nT3,13:00:00,13:00:00,{KEL}_5,2,,\n"
        f"T4,12:00:00,12:00:00,{SZF},1,,\nT4,13:00:00,13:00:00,{KEL}_5,2,,\n"
    ),
    # Weekdays, but not on 31 December; the InterCity on two days.
    "calendar.txt": (
        "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\n"
        "S1,1,1,1,1,1,0,0,20261201,20270131\n"
    ),
    "calendar_dates.txt": "service_id,date,exception_type\nS1,20261231,2\nS2,20261230,1\nS2,20270102,1\n",
}


def _mav(tmp_path: Path) -> dict:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        for name, text in MAV_FEED.items():
            z.writestr(name, text)
    feed = tmp_path / "feed.zip"
    feed.write_bytes(buf.getvalue())
    return mav_index.build(feed)


def _index(service: list, stops: list, trips: list, ops: list | None = None) -> dict:
    return {
        "s": stops, "c": [service], "a": [[]], "r": [[]], "t": trips,
        **({"o": ops} if ops is not None else {}),
    }


def _write(path: Path, index: dict) -> None:
    with gzip.open(path, "wt", encoding="utf-8") as fh:
        json.dump(index, fh)


@pytest.fixture
def boards(tmp_path):
    """FallbackDepartures of a www/ with the three indexes, at a given time."""
    www = tmp_path / "indexes"
    www.mkdir()
    index = _mav(tmp_path)
    mav_index.write(index, www / MAV_INDEX)
    daily = ["1111111", "20261201", "20270131"]
    _write(www / VOLAN_INDEX, _index(
        daily,
        [["hkir_1", "Székesfehérvár, autóbusz-állomás", "1"], ["hkir_2", "Veszprém, autóbusz-állomás", "2"]],
        [[0, "1808", [0, 1], [625, 680]], [0, "1808", [1, 0], [630, 690]]],
    ))
    _write(www / CITY_INDEX, _index(
        daily,
        [
            ["volan-szekesfehervar:1", "Székesfehérvár, autóbusz-állomás", "1", 0],
            ["volan-szekesfehervar:2", "Székesfehérvár, Halász utca", "2", 0],
            ["pecs:1", "Árkád", "1", 1],
            ["pecs:2", "48-as tér", "2", 1],
        ],
        [[0, "44", [0, 1], [615, 621]], [0, "4", [2, 3], [612, 615]]],
        [["volan-szekesfehervar", "Székesfehérvár"], ["pecs", "Pécs"]],
    ))

    async def run(func, *args):
        return func(*args)

    def at(*when: int) -> fb.FallbackDepartures:
        now = datetime(*when, tzinfo=fb.TZ).timestamp()
        return fb.FallbackDepartures(www, run, lambda: now)

    return at


def _hours(rows: list[dict]) -> list[tuple[str, str]]:
    return [(r["route"], datetime.fromtimestamp(r["dep"], fb.TZ).strftime("%d %H:%M")) for r in rows]


def test_the_index_carries_every_trip_that_runs(tmp_path) -> None:
    index = _mav(tmp_path)
    assert [t[2] for t in index["tt"]] == ["T1", "T2", "T3"]
    assert index["_stats"]["timetable_trips"] == 3
    assert ["G43", 2, "00AA00", "FFFFFF"] in index["tr"]
    weekdays = mav_timetable.service_days(index["tc"][0])
    assert mav_timetable.runs(weekdays, datetime(2026, 12, 30).date())
    assert not mav_timetable.runs(weekdays, datetime(2026, 12, 31).date())
    assert not mav_timetable.runs(weekdays, datetime(2026, 11, 30).date())


def test_a_train_without_a_number_of_its_own_takes_its_routes(tmp_path) -> None:
    """Without one a scheduled train would stand beside the live row of the
    same train."""
    def number(**route: str) -> str:
        timetable = mav_timetable.Collector()
        timetable.route({"route_id": "R", "route_type": "2", **route})
        timetable.trip({"route_id": "R", "service_id": "S", "trip_id": "T"})
        for seq, stop in enumerate("AB"):
            timetable.stop({"stop_id": stop, "stop_name": stop})
            timetable.call({"trip_id": "T", "stop_id": stop, "stop_sequence": str(seq), "departure_time": f"1{seq}:00:00"})
        timetable.calendar_date({"service_id": "S", "date": "20261230", "exception_type": "1"})
        return timetable.tables()["tt"][0][3]

    assert number(route_long_name="IC 905 BAKONY") == "905"
    assert number(route_short_name="rjx 62") == "62"
    assert number(route_short_name="G43") == ""
    # A replacement bus's line number is no train.
    assert number(route_short_name="1808", route_type="3") == ""


async def test_trains_by_code_and_by_name(boards) -> None:
    now = boards(2026, 12, 30, 9, 50)
    by_code = await now.query("mav", Endpoint(code=SZF), Endpoint(code=KEL), 180, limit=5)
    assert by_code["timetable"] is True and "error" not in by_code
    assert _hours(by_code["departures"]) == [("IC", "30 10:00"), ("VP", "30 12:00")]
    train = by_code["departures"][0]
    assert (train["trip_id"], train["date"], train["travel"]) == ("1:T2", "20261230", 35)
    assert train["realtime"] is False and train["delay"] == 0 and train["dep"] == train["sched"]
    named = await now.query("mav", by_name("Székesfehérvár"), by_name("Kelenföld vasútállomás"), 180, limit=5)
    assert named["departures"] == by_code["departures"]


async def test_trains_named_by_their_number(tmp_path, monkeypatch) -> None:
    """MÁV's feed names the route of many trains by the train's number."""
    named = {
        "367 HARGITA": ("367", "", "367 HARGITA"),
        "8140": ("8140 személyvonat", "Sz", "8140 személyvonat"),
        "968": ("968", "", "968"),
        "1": ("", "1", ""),
    }
    feed = dict(MAV_FEED)
    feed["routes.txt"] = "route_id,route_short_name,route_long_name,route_type,route_color,route_text_color\n" + "".join(
        f"N{i},{name},,2,,\n" for i, name in enumerate(named)
    ) + "IC,,IC 856 TOPART,2,,\nG,G43,,2,,\n"
    trains = [train for train, _line, _name in named.values()] + ["856 TÓPART InterCity", "4711"]
    routes = [f"N{i}" for i in range(len(named))] + ["IC", "G"]
    feed["trips.txt"] = "route_id,service_id,trip_id,shape_id,trip_short_name,trip_headsign\n" + "".join(
        f"{route},S1,T{i},,{train},Budapest-Déli\n" for i, (route, train) in enumerate(zip(routes, trains, strict=True))
    )
    feed["stop_times.txt"] = "trip_id,arrival_time,departure_time,stop_id,stop_sequence,pickup_type,drop_off_type\n" + "".join(
        f"T{i},10:0{i}:00,10:0{i}:00,{SZF},1,0,0\nT{i},10:40:00,10:40:00,{KEL}_5,2,0,0\n" for i in range(len(routes))
    )
    monkeypatch.setitem(globals(), "MAV_FEED", feed)
    www = tmp_path / "indexes"
    www.mkdir()
    mav_index.write(_mav(tmp_path), www / MAV_INDEX)

    async def run(func, *args):
        return func(*args)

    boards = fb.FallbackDepartures(www, run, lambda: datetime(2026, 12, 30, 9, 50, tzinfo=fb.TZ).timestamp())

    async def listed(*lines: str) -> list[tuple[str, str]]:
        answer = await boards.query("mav", Endpoint(code=SZF), Endpoint(code=KEL), 60, routes=lines, limit=10)
        return [(row["route"], row["train"]) for row in answer["departures"]]

    long_distance = [("", "367 HARGITA"), ("", "968")]
    assert await listed() == [
        ("", "367 HARGITA"), ("Sz", "8140 személyvonat"), ("", "968"), ("1", ""),
        ("IC", "856 TÓPART InterCity"), ("G43", "4711"),
    ]
    # A kind the feed does not say may be the one asked for; a suburban line
    # or a stopping train is not.
    assert await listed("IC") == [*long_distance, ("IC", "856 TÓPART InterCity")]
    assert await listed("IR") == long_distance
    assert await listed("Sz") == [("Sz", "8140 személyvonat")]
    assert await listed("G43", "1") == [("1", ""), ("G43", "4711")]


async def test_a_train_past_midnight_belongs_to_the_day_before(boards) -> None:
    rows = (await boards(2026, 12, 31, 0, 10).query("mav", Endpoint(code=KEL), None, 60, limit=5))["departures"]
    assert _hours(rows) == [("G43", "31 00:22")] and rows[0]["date"] == "20261230"
    # S1 does not run on 31 December: a day without trains is an answer.
    none = await boards(2026, 12, 31, 11, 0).query("mav", Endpoint(code=SZF), None, 180, limit=5)
    assert none == {"feed": "mav", "departures": [], "timetable": True}


async def test_volan_reads_its_index_and_its_town_networks(boards) -> None:
    now = boards(2026, 12, 30, 10, 0)
    origin = by_name("Székesfehérvár, autóbusz-állomás")
    rows = (await now.query("volan", origin, None, 180, limit=5))["departures"]
    assert _hours(rows) == [("44", "30 10:15"), ("1808", "30 10:25")]
    to = (await now.query("volan", origin, by_name("Veszprém, autóbusz-állomás"), 180, limit=5))["departures"]
    assert [(r["route"], r["travel"]) for r in to] == [("1808", 55)]
    lines = (await now.query("volan", origin, None, 180, limit=5, routes=["44"]))["departures"]
    assert [r["route"] for r in lines] == ["44"]


async def test_a_city_network_and_what_has_no_answer(boards) -> None:
    now = boards(2026, 12, 30, 10, 0)
    rows = (await now.query("pecs", by_name("Pécs, Árkád"), by_name("48-as tér"), 180, limit=5))["departures"]
    assert _hours(rows) == [("4", "30 10:12")]

    async def error(when, feed: str, origin: Endpoint) -> str | None:
        return (await when.query(feed, origin, None, 180, limit=5)).get("error")

    assert await error(now, "pecs", by_name("Sehol")) == PLANNER_NO_STOP
    assert await error(now, "mav", by_name("Sehol")) == PLANNER_NO_STOP
    # Not in the city index, and not one of the planner's operators at all.
    assert await error(now, "szeged", by_name("Dugonics tér")) == PLANNER_UNAVAILABLE
    assert await error(now, "budaors", by_name("Városi uszoda")) == PLANNER_NO_FEED
    # Past the timetable's last day "no departures" would be untrue.
    later = boards(2027, 3, 1, 10, 0)
    assert await error(later, "mav", Endpoint(code=SZF)) == PLANNER_UNAVAILABLE
    assert await error(later, "pecs", by_name("Árkád")) == PLANNER_UNAVAILABLE


async def test_new_boards_of_the_service_are_limited(tmp_path) -> None:
    """Any user may call planner_board, and a new stop reads a whole index."""
    mav_index.write(_mav(tmp_path), tmp_path / MAV_INDEX)
    reads = 0

    async def run(func, *args):
        nonlocal reads
        reads += 1
        return func(*args)

    ticks = [0.0]
    now = datetime(2026, 12, 30, 9, 50, tzinfo=fb.TZ).timestamp()
    boards = fb.FallbackDepartures(tmp_path, run, lambda: now, lambda: ticks[0])

    async def ask(name: str, limited: bool = True) -> str | None:
        return (await boards.query("mav", by_name(name), None, 180, limit=5, limited=limited)).get("error")

    assert await ask("Székesfehérvár") is None
    for n in range(timetable_departure.READ_BURST - 1):
        assert await ask(f"Sehol {n}") == PLANNER_NO_STOP
    assert await ask("Máshol") == PLANNER_RATE_LIMITED
    assert reads == timetable_departure.READ_BURST
    # A board already extracted, and a sensor's, are not refused.
    assert await ask("Székesfehérvár") is None
    assert await ask("Máshol", limited=False) == PLANNER_NO_STOP
    ticks[0] += timetable_departure.READ_EVERY
    assert await ask("Harmadik") == PLANNER_NO_STOP
    assert await ask("Negyedik") == PLANNER_RATE_LIMITED


def test_one_index_is_read_at_a_time(tmp_path) -> None:
    """Two files, so two locks of their own: still one index in memory."""
    reading, most = 0, 0

    def extract(_index, _key):
        nonlocal reading, most
        reading += 1
        most = max(most, reading)
        time.sleep(0.05)
        reading -= 1
        return "board", None

    boards = []
    for name in "ab":
        _write(tmp_path / name, {})
        boards.append(timetable_departure.IndexBoards(tmp_path / name, None, extract))
    with ThreadPoolExecutor(2) as pool:
        got = list(pool.map(lambda b: b._load([("key",)]), boards))
    assert got == [{("key",): ("board", None)}] * 2
    assert most == 1


async def test_an_index_without_the_timetable_or_no_index(tmp_path) -> None:
    async def run(func, *args):
        return func(*args)

    now = datetime(2026, 12, 30, 10, 0, tzinfo=fb.TZ).timestamp()
    empty = fb.FallbackDepartures(tmp_path, run, lambda: now)
    assert (await empty.query("mav", Endpoint(code=SZF), None, 180, limit=5))["error"] == PLANNER_UNAVAILABLE
    old = {k: v for k, v in _mav(tmp_path).items() if k not in mav_timetable.KEYS}
    mav_index.write(old, tmp_path / MAV_INDEX)
    assert (await empty.query("mav", Endpoint(code=SZF), None, 180, limit=5))["error"] == PLANNER_UNAVAILABLE


# Tram 4: two alike trips a day and one past midnight; bus 7 on 30 December
# only, nobody boards it at the last stop but one. A1 waits at Oktogon.
BKK_FEED = {
    "feed_info.txt": "feed_publisher_name,feed_version\nBKK,2928.20261230\n",
    "routes.txt": (
        "route_id,route_short_name,route_type,route_color,route_text_color\n"
        "3040,4,0,ffd800,000000\n0070,7,3,009ee3,FFFFFF\n"
    ),
    "trips.txt": (
        "route_id,service_id,trip_id,trip_headsign\n"
        "3040,D,A1,Újbuda-központ M\n3040,D,A2,Újbuda-központ M\n3040,D,A3,Újbuda-központ M\n"
        "0070,X,B1,Bosnyák tér\n0070,NEVER,B2,Bosnyák tér\n"
    ),
    "stops.txt": (
        "stop_id,stop_name,parent_station\n"
        "F1,Széll Kálmán tér M,CSF1\nCSF1,Széll Kálmán tér M,\nF2,Oktogon M,CSF2\nF3,Újbuda-központ M,\n"
    ),
    "stop_times.txt": (
        "trip_id,arrival_time,departure_time,stop_id,stop_sequence,pickup_type,drop_off_type\n"
        "A1,10:00:00,10:00:00,F1,1,0,0\nA1,10:09:00,10:11:00,F2,2,0,0\nA1,10:30:00,10:30:00,F3,3,0,0\n"
        "A2,10:20:00,10:20:00,F1,1,0,0\nA2,10:31:00,10:31:00,F2,2,0,0\nA2,10:50:00,10:50:00,F3,3,0,0\n"
        "A3,24:05:00,24:05:00,F1,1,0,0\nA3,24:16:00,24:16:00,F2,2,0,0\nA3,24:35:00,24:35:00,F3,3,0,0\n"
        "B1,10:10:00,10:10:00,F1,1,0,0\nB1,10:15:00,10:15:00,F2,2,1,0\nB1,10:25:00,10:25:00,F3,3,0,0\n"
        "B2,10:12:00,10:12:00,F1,1,0,0\nB2,10:15:00,10:15:00,F2,2,0,0\n"
    ),
    "calendar_dates.txt": "service_id,date,exception_type\nD,20261230,1\nD,20261231,1\nX,20261230,1\n",
}
BUILD_BKK = """
import sys
from datetime import date
from pathlib import Path
sys.path.insert(0, sys.argv[1])
import build_bkk_index as b
feed, out = Path(sys.argv[2]), Path(sys.argv[3])
b.write(b.build(feed, min_trips=1, today=date(2026, 12, 30)), out)
for refused in ({"min_trips": 5, "today": date(2026, 12, 30)}, {"min_trips": 1, "today": date(2027, 1, 1)}):
    try:
        b.build(feed, **refused)
    except b.IndexGuardError as err:
        print(err)
"""


async def test_bkk_from_the_index_its_builder_writes(tmp_path) -> None:
    feed = tmp_path / "bkk.zip"
    with zipfile.ZipFile(feed, "w") as z:
        for name, text in BKK_FEED.items():
            z.writestr(name, text)
    scripts = Path(__file__).resolve().parents[1] / "scripts"
    done = subprocess.run(
        [sys.executable, "-c", BUILD_BKK, str(scripts), str(feed), str(tmp_path / fb.BKK_INDEX)],
        capture_output=True, text=True, timeout=120, check=False,
    )
    assert done.returncode == 0, done.stderr
    # Too few trips, and a timetable that is over: no index.
    assert "4 trips, expected at least 5" in done.stdout and "the timetable has ended" in done.stdout
    index = json.loads(gzip.decompress((tmp_path / fb.BKK_INDEX).read_bytes()))
    assert index["feed"] == "bkk:2928.20261230"
    assert [group[5] for group in index["t"]] == [[600], [620, 1445], [610]]
    # The arrivals beside the departures only where a trip waits.
    assert index["m"] == [[[0, 11, 30], [0, 9, 30]], [[0, 11, 30]], [[0, 5, 15]]]

    async def run(func, *args):
        return func(*args)

    def at(*when: int) -> fb.FallbackDepartures:
        now = datetime(*when, tzinfo=fb.TZ).timestamp()
        return fb.FallbackDepartures(tmp_path, run, lambda: now)

    now = at(2026, 12, 30, 9, 55)
    both = [("4", "30 10:00"), ("7", "30 10:10"), ("4", "30 10:20")]
    # By name, by a pole's id, by the stop area's, and by an id typed as the name.
    for origin in (by_name("Széll Kálmán tér M"), Endpoint(stops=("BKK_F1",)), Endpoint(stops=("BKK_CSF1",)),
                   by_name("BKK_F1")):
        answer = await now.query("bkk", origin, None, 180, limit=5)
        assert answer["timetable"] is True and _hours(answer["departures"]) == both
    first = answer["departures"][0]
    assert (first["route_id"], first["stop"], first["color"], first["headsign"], first["realtime"]) == (
        "BKK_3040", "BKK_F1", "FFD800", "Újbuda-központ M", False)
    # A destination, a line by its name or its id; no boarding at Oktogon.
    to = await now.query("bkk", by_name("Széll Kálmán tér M"), by_name("Oktogon"), 180, limit=5, routes=["4"])
    assert [(r["route"], r["travel"]) for r in to["departures"]] == [("4", 9), ("4", 11)]
    lines = await now.query("bkk", by_name("Oktogon M"), None, 60, limit=5, routes=["BKK_0070", "BKK_3040"])
    assert _hours(lines["departures"]) == [("4", "30 10:11"), ("4", "30 10:31")]
    # Past midnight it is still the day before's trip.
    night = await at(2026, 12, 31, 0, 1).query("bkk", by_name("Széll Kálmán tér M"), None, 60, limit=5)
    assert _hours(night["departures"]) == [("4", "31 00:05")]
    # So it is after the timetable's last day.
    last = await at(2027, 1, 1, 0, 1).query("bkk", by_name("Széll Kálmán tér M"), None, 60, limit=5)
    assert _hours(last["departures"]) == [("4", "01 00:05")]
    assert (await now.query("bkk", by_name("Sehol"), None, 60, limit=5))["error"] == PLANNER_NO_STOP
    over = await at(2027, 1, 3, 10, 0).query("bkk", by_name("Oktogon M"), None, 60, limit=5)
    assert over["error"] == PLANNER_UNAVAILABLE


def test_a_combined_bkk_station_has_the_stops_of_both_its_names() -> None:
    """The station of a preset (BKK_CSF01131) is not in BKK's timetable: at
    Keleti the stops of exactly its name are the metro's alone."""
    stops = [
        ["CSF1", "Keleti pályaudvar", "CSF1"],
        ["F2", "Keleti pályaudvar M", "CSF2"],
        ["F3", "Keleti pályaudvar (Festetics utca)", "CSF3"],
    ]
    name = "Keleti pályaudvar"
    assert fb._bkk_stops(stops, ("BKK_CSF01131",), name) == {0, 1}
    # An id it has is that stop, a name alone is exactly it.
    assert fb._bkk_stops(stops, ("BKK_F2",), name) == {1}
    assert fb._bkk_stops(stops, (), name) == {0}
