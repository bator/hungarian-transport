"""The planner operators' boards from the timetables in www/, without internet."""

from datetime import datetime
import gzip
import io
import json
from pathlib import Path
import zipfile

import pytest

from custom_components.hungarian_transport import fallback_departure as fb, mav_index, mav_timetable
from custom_components.hungarian_transport.planner_board import Endpoint, by_name
from custom_components.hungarian_transport.responses import PLANNER_NO_FEED, PLANNER_NO_STOP, PLANNER_UNAVAILABLE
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


async def test_trains_by_code_and_by_name(boards) -> None:
    now = boards(2026, 12, 30, 9, 50)
    by_code = await now.query("mav", Endpoint(code=SZF), Endpoint(code=KEL), 180, limit=5)
    assert by_code["timetable"] is True and "error" not in by_code
    assert _hours(by_code["departures"]) == [("IC 856 TOPART", "30 10:00"), ("VP", "30 12:00")]
    train = by_code["departures"][0]
    assert (train["trip_id"], train["date"], train["travel"]) == ("1:T2", "20261230", 35)
    assert train["realtime"] is False and train["delay"] == 0 and train["dep"] == train["sched"]
    named = await now.query("mav", by_name("Székesfehérvár"), by_name("Kelenföld vasútállomás"), 180, limit=5)
    assert named["departures"] == by_code["departures"]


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


async def test_an_index_without_the_timetable_or_no_index(tmp_path) -> None:
    async def run(func, *args):
        return func(*args)

    now = datetime(2026, 12, 30, 10, 0, tzinfo=fb.TZ).timestamp()
    empty = fb.FallbackDepartures(tmp_path, run, lambda: now)
    assert (await empty.query("mav", Endpoint(code=SZF), None, 180, limit=5))["error"] == PLANNER_UNAVAILABLE
    old = {k: v for k, v in _mav(tmp_path).items() if k not in mav_timetable.KEYS}
    mav_index.write(old, tmp_path / MAV_INDEX)
    assert (await empty.query("mav", Endpoint(code=SZF), None, 180, limit=5))["error"] == PLANNER_UNAVAILABLE
