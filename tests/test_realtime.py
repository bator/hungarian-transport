"""GTFS-Realtime decoding, matching, caching and the realtime service.

The .pb fixtures are real feeds of 2026-11-02 07:49 UTC (jbb.ghsq.de),
trimmed to a few trips with their vehicle descriptors (plates) and entity
ids removed; mav-static.zip is three rows of that day's MÁV trips.txt plus
one made-up trip with a reused train number.

These are the jbb.ghsq.de paths: every test here reads the shipped feed
table without its "mavplusz" keys (_jbb_only), as a user who removed them
would. mavplusz.hu, the first source of the sources with the key, is
tests/test_mavplusz.py's.
"""
from __future__ import annotations

import asyncio
import dataclasses
import io
import json
import logging
from pathlib import Path
import re
import zipfile

import pytest
import voluptuous as vol

from homeassistant.core import HomeAssistant
from homeassistant.exceptions import ServiceValidationError
from pytest_homeassistant_custom_component.common import MockConfigEntry

import custom_components.hungarian_transport as integration
from custom_components.hungarian_transport import mavplusz, realtime
from custom_components.hungarian_transport.const import DOMAIN, SERVICE_REALTIME

from .test_upstream import FakeClock

FIX = Path(__file__).parent / "fixtures" / "realtime"
NOW = 1793605800  # 2026-11-02 07:50:00 UTC
FROZEN = "2026-11-02T07:50:00+00:00"
J = "https://jbb.ghsq.de/gtfs/hu/"
SZFV = J + "hkir_hkir_V-14827/"
MAV_STATIC = "https://jbb.ghsq.de/gtfs/hu-m%C3%A1v_szem%C3%A9lysz%C3%A1ll%C3%ADt%C3%A1si_zrt..gtfs.zip"
GYSEV_STATIC = "https://jbb.ghsq.de/gtfs/hu-gysev_zrt..gtfs.zip"


@pytest.fixture(autouse=True)
def _jbb_only(monkeypatch):
    real = realtime.load_feed_table

    def without_mavplusz(path=realtime.FEEDS_FILE):
        # One copy per config, so an alias stays the same object.
        copies: dict[int, realtime.FeedConfig] = {}
        out = {}
        for fid, cfg in real(path).items():
            if id(cfg) not in copies:
                copies[id(cfg)] = dataclasses.replace(
                    cfg, sources=tuple(dataclasses.replace(src, mavplusz=False) for src in cfg.sources)
                )
            out[fid] = copies[id(cfg)]
        return out

    monkeypatch.setattr(realtime, "load_feed_table", without_mavplusz)


def _pb(name: str) -> bytes:
    return (FIX / f"{name}.pb").read_bytes()


def _feed(name: str, prefix: str) -> realtime.Feed:
    return realtime.decode_feed(_pb(name), prefix)


# ---------------------------------------------------------------- decoding


def test_decodes_trip_updates_with_negative_delays() -> None:
    feed = _feed("volan-szekesfehervar-trip-updates", "hkir:")
    assert feed.timestamp == 1793605797
    tu = feed.trip_updates["hkir_H6192_619-1"]
    assert tu.start_date == "20261102"
    first = tu.stops[0]
    # Arrived five minutes early, leaves 8 s late: the ten-byte negative varint.
    assert (first.stop_id, first.seq, first.arr_delay, first.dep_delay) == ("hkir_665935_1", 2, -299, 8)
    assert len(tu.stops) == 12
    assert len(feed.trip_updates) == 3 and not feed.vehicles


def test_decodes_vehicle_positions() -> None:
    feed = _feed("volan-szekesfehervar-vehicle-positions", "hkir:")
    v = feed.vehicles["hkir_H6112_607-1"]
    assert v.route_id == "hkir_V-14827-H-3-12"
    assert v.lat == pytest.approx(47.19302, abs=1e-5) and v.lon == pytest.approx(18.40365, abs=1e-5)
    assert v.bearing == 327.0 and v.timestamp == 1793605748
    assert (v.stop_id, v.status) == ("hkir_665955_2", 1)


def test_fixtures_carry_no_vehicle_plates() -> None:
    for path in FIX.glob("*.pb"):
        assert not re.search(rb"[A-Z]{3}\d{3}", path.read_bytes()), path.name


@pytest.mark.parametrize(
    "data",
    [b"", b"\x0a\x05abc", b"\x12\xff\xff\xff\xff\x0f", b"\x0b", b"<html>not protobuf</html>", b"\x80" * 12],
)
def test_garbage_is_a_decode_error(data: bytes) -> None:
    with pytest.raises(realtime.RtDecodeError):
        realtime.decode_feed(data)


def test_truncated_feed_is_a_decode_error() -> None:
    data = _pb("volan-trip-updates")
    with pytest.raises(realtime.RtDecodeError):
        realtime.decode_feed(data[: len(data) - 7], "hkir:")


def _ld(num: int, body: bytes) -> bytes:
    return bytes([(num << 3) | 2]) + _varint(len(body)) + body


def test_alerts_are_read_and_deleted_entities_dropped() -> None:
    header = _ld(1, b"\x0a\x032.0")
    text = _ld(1, _ld(1, b"Detour") + _ld(2, b"en")) + _ld(1, _ld(1, "Terelés".encode()) + _ld(2, b"hu"))
    informed = _ld(5, _ld(2, b"hkir:R1") + _ld(5, b"hkir:S1"))
    alert = _ld(5, informed + _ld(10, text))
    deleted = _ld(2, _ld(1, b"x") + b"\x10\x01" + _ld(4, _ld(1, _ld(1, b"hkir:T")) + _ld(2, b"\x0d\x00\x00\x3c\x42\x15\x00\x00\x98\x41")))
    feed = realtime.decode_feed(header + _ld(2, _ld(1, b"a") + alert) + deleted, "hkir:")
    assert not feed.vehicles and not feed.trip_updates
    assert len(feed.alerts) == 1
    got = feed.alerts[0]
    assert got.alert_id == "a"
    assert got.header == {"en": "Detour", "hu": "Terelés"}
    assert got.selectors == (("", "R1", "S1"),)
    assert got.active(NOW)
    # Route R1 at stop S1: both must match, not either.
    assert got.concerns("T9", "R1", ["S1"])
    assert not got.concerns("", "R1", []) and not got.concerns("T9", "R2", ["S1"])


def test_an_alert_about_nothing_a_card_asks_for_or_out_of_its_period_is_left_out() -> None:
    header = _ld(1, b"\x0a\x032.0")
    text = _ld(10, _ld(1, _ld(1, b"Strike")))
    agency_only = _ld(5, _ld(5, _ld(1, b"hkir")) + text)
    over = _ld(5, _ld(1, b"\x08\x01\x10\x02") + _ld(5, _ld(2, b"hkir:R1")) + text)
    feed = realtime.decode_feed(header + _ld(2, _ld(1, b"a") + agency_only) + _ld(2, _ld(1, b"b") + over), "hkir:")
    assert [a.alert_id for a in feed.alerts] == ["b"]
    assert not feed.alerts[0].active(NOW)


def test_an_answer_carries_the_alerts_of_its_trip_route_or_stops() -> None:
    loaded = _loaded("volan-szekesfehervar", "hkir:")
    feed = loaded[0][1]
    texts = {"hu": "Terelés"}
    feed.alerts.extend([
        realtime.Alert("trip", texts, {}, "", [], (("hkir_H6112_607-1", "", ""),)),
        realtime.Alert("stop", texts, {}, "", [], (("", "", "hkir_666060_2"),)),
        realtime.Alert("other", texts, {}, "", [], (("hkir_X", "", ""), ("", "RX", ""), ("", "", "hkir_1"))),
    ])
    hit = _answer(_cfg("trip"), loaded, trip_id="hkir_H6112_607-1", stops=["hkir_666065", "hkir_666060"])
    assert [a["id"] for a in hit["alerts"]] == ["trip", "stop"]
    assert hit["alerts"][0] == {
        "id": "trip", "header": texts, "description": {}, "url": "", "start": 0, "end": 0, "trip": True,
    }
    # About a stop, not one trip alone: the card's banner shows it.
    assert "trip" not in hit["alerts"][1]


def test_a_trip_without_live_data_still_gets_its_stops_alerts() -> None:
    loaded = _loaded("volan-szekesfehervar", "hkir:")
    loaded[0][1].alerts.append(realtime.Alert("stop", {"hu": "Lezárás"}, {}, "", [], (("", "", "hkir_666060_2"),)))
    hit = _answer(_cfg("trip"), loaded, trip_id="hkir_NOPE", stops=["hkir_666060"])
    assert hit is not None and hit["alerts_only"] is True
    assert [a["id"] for a in hit["alerts"]] == ["stop"]
    assert _answer(_cfg("trip"), loaded, trip_id="hkir_NOPE", stops=["hkir_1"]) is None


def test_alerts_of_stops_passed_before_boarding_are_not_the_rows() -> None:
    """The card names up to 20 stops before its own, for the delays: four
    closures there also took the place of the boarding stop's own."""
    feed = realtime.Feed(timestamp=NOW)
    names = ["S1", "S2", "S3", "S4", "S5", "S6"]
    ups = [realtime.StopUpdate(s, None, 60, None, 60, None) for s in names]
    feed.add_trip_update(realtime.TripUpdate("T1", "20261102", "24", 0, None, ups))
    feed.alerts = [realtime.Alert(s, {"hu": "Lezárás"}, {}, "", [], (("", "24", s),)) for s in names]
    loaded = [(realtime.Source("tu", "vp", "", ""), feed, None, None)]
    for trip, live in (("T1", True), ("T2", False)):
        hit = _answer(_cfg("trip"), loaded, trip_id=trip, route="24", stops=names, **{"from": 4, "to": 5})
        assert hit.get("alerts_only", False) is not live
        assert [a["id"] for a in hit["alerts"]] == ["S5", "S6"], trip
    # By the feed's own stop ids the same.
    feed.alerts = [realtime.Alert(s, {"hu": "x"}, {}, "", [], (("", "", s),)) for s in names]
    hit = _answer(
        _cfg("trip"), loaded, trip_id="T1", stops=["P1", "P2", "P3"], first=1, calls=6, **{"from": 1, "to": 2}
    )
    assert [a["id"] for a in hit["alerts"]] == ["S3", "S4"]


def test_a_trip_without_live_data_gets_its_routes_alerts_by_the_feeds_route_id() -> None:
    loaded = _loaded("volan-szekesfehervar", "hkir:")
    loaded[0][1].alerts.append(realtime.Alert("route", {"hu": "Terelés"}, {}, "", [], (("", "R7", ""),)))
    # The index's route carries the feed prefix, the alert's does not.
    hit = _answer(_cfg("trip", "route_start"), loaded, trip_id="hkir_NOPE", route="hkir:R7", start=600)
    assert hit is not None and [a["id"] for a in hit["alerts"]] == ["route"]


def test_a_route_name_request_matches_route_alerts_by_the_planners_ids_not_its_name() -> None:
    loaded = _loaded("volan-szekesfehervar", "hkir:")
    src = realtime.Source("tu", "vp", "hkir:", "", True, ("hkir:hkir_V",))
    loaded = [(src, *loaded[0][1:])]
    loaded[0][1].alerts.append(realtime.Alert("named", {"hu": "x"}, {}, "", [], (("", "7", ""),)))
    loaded[0][1].alerts.append(realtime.Alert("found", {"hu": "y"}, {}, "", [], (("", "hkir_R7", ""),)))
    cfg = realtime.FeedConfig("t", (src,), frozenset({"route_name"}), 60, 60)
    hit = _answer(cfg, loaded, route="7", start=600)
    assert hit is None
    hit = _answer(cfg, loaded, route="7", start=600, **{realtime.ROUTES: ["hkir:hkir_R7"]})
    assert hit is not None and [a["id"] for a in hit["alerts"]] == ["found"]


def test_a_train_without_live_data_gets_its_trips_alerts() -> None:
    """All the trips of the number that may run that day; not a run the
    planner's times showed to be another day's (OTHER_RUNS)."""
    feed = realtime.Feed(timestamp=NOW, alerts=[
        realtime.Alert(tid, {"hu": "A vonat nem közlekedik."}, {}, "", [], ((tid, "", ""),)) for tid in ("T1", "T2", "T3")
    ])
    loaded = [(realtime.Source("tu", "vp", "1:", ""), feed, None, _trains("822", "T1", "T2"))]
    hit = _answer(_cfg("train"), loaded, train="0822", stops=["S1"])
    assert hit["alerts_only"] and [a["id"] for a in hit["alerts"]] == ["T1", "T2"]
    others = frozenset({("T1", "20261102")})
    hit = _answer(_cfg("train"), loaded, train="822", sched=NOW, **{realtime.OTHER_RUNS: others})
    assert [a["id"] for a in hit["alerts"]] == ["T2"]
    # No such train, no numbers loaded, or a feed not matching by them.
    assert _answer(_cfg("train"), loaded, train="823") is None
    assert _answer(_cfg("train"), [(*loaded[0][:3], None)], train="822") is None
    assert _answer(_cfg("trip"), loaded, train="822") is None


def test_an_answer_with_a_failed_feed_is_partial() -> None:
    loaded = _loaded("volan-szekesfehervar", "hkir:")
    assert realtime._with_partial({}, loaded) == {}
    src, tu, _vp, trains = loaded[0]
    assert realtime._with_partial({}, [(src, tu, None, trains)]) == {"partial": True}
    bare = realtime.Source("tu", "", "hkir:", "")
    assert realtime._with_partial({}, [(bare, tu, None, trains)]) == {}


def test_an_open_start_stays_open_when_periods_are_joined() -> None:
    alert = realtime.Alert("a", {"hu": "x"}, {}, "", [(0, 200), (300, 0)], (("", "R", ""),))
    assert alert.active(100)
    # At 100 the first stretch, its end kept: the gap to 300 is no alert.
    assert alert.as_json(100)["start"] == 0 and alert.as_json(100)["end"] == 200
    assert alert.as_json(400)["start"] == 300 and alert.as_json(400)["end"] == 0
    joined = realtime.Alert("b", {"hu": "x"}, {}, "", [(0, 200), (150, 500)], (("", "R", ""),))
    assert joined.as_json(100)["end"] == 500


def test_an_alert_is_in_force_in_every_one_of_its_periods() -> None:
    """Night works announced once, a period a night: in force on the tenth
    night too, not only on the first eight."""
    nights = [(NOW + (n - 9) * 86400, NOW + (n - 9) * 86400 + 3600) for n in range(12)]
    periods = b"".join(_ld(1, b"\x08" + _varint(a) + b"\x10" + _varint(b)) for a, b in nights)
    alert = _ld(5, periods + _ld(5, _ld(2, b"hkir:R1")) + _ld(10, _ld(1, _ld(1, b"Works"))))
    feed = realtime.decode_feed(_ld(1, b"\x0a\x032.0") + _ld(2, _ld(1, b"a") + alert), "hkir:")
    assert feed.alerts[0].periods == nights
    (got,) = realtime.trip_alerts([(None, feed, None)], "", "R1", [], NOW + 60)
    assert (got["start"], got["end"]) == nights[9]
    # Between two nights, and after the last one, it is not.
    assert not feed.alerts[0].active(NOW + 7200) and not feed.alerts[0].active(nights[-1][1] + 1)


def test_train_numbers_from_static() -> None:
    trains = realtime.train_numbers_from_static((FIX / "mav-static.zip").read_bytes(), "1:")
    assert trains["822"] == ["35700507"]
    assert trains["4272"] == ["36016774", "99999999"]
    assert trains["9442"] == ["36166415"]


def test_train_numbers_read_as_every_builder_does() -> None:
    """trips.txt in a folder of the zip, a space after each comma, cp1250:
    the reading of the index builders (gtfs_feed)."""
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr("gtfs/Trips.txt", "route_id, trip_id, trip_short_name\nR, 1:7, Győr ".encode("cp1250") + b"SZ 4510\n")
    assert realtime.train_numbers_from_static(buf.getvalue(), "1:") == {"4510": ["7"]}


def _calendar_zip(calendar: str | None, dates: str | None, trips: str = "1:7,S1,SZ 4510\n1:8,S2,SZ 4510\n1:9,S3,SZ 4511\n") -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr("trips.txt", "trip_id,service_id,trip_short_name\n" + trips)
        if calendar is not None:
            head = "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\n"
            zf.writestr("calendar.txt", head + calendar)
        if dates is not None:
            zf.writestr("calendar_dates.txt", "service_id,date,exception_type\n" + dates)
    return buf.getvalue()


def test_train_numbers_know_the_days_their_trips_run() -> None:
    """S1 runs on weekdays in November but not on Wednesday the 18th, S2 on
    Sundays and the 18th: calendar.txt and calendar_dates.txt as GTFS has
    them. S3 is in neither: it does not run."""
    data = _calendar_zip(
        "S1,1,1,1,1,1,0,0,20261101,20261130\nS2,0,0,0,0,0,0,1,20261101,20261130\n",
        "S1,20261118,2\nS2,20261118,1\n",
    )
    trains = realtime.train_numbers_from_static(data, "1:")
    assert trains == {"4510": ["7", "8"], "4511": ["9"]}
    days = {d: (trains.runs("7", d), trains.runs("8", d), trains.runs("9", d)) for d in ("20261117", "20261118", "20261122", "20261201")}
    assert days == {
        "20261117": (True, False, False),
        "20261118": (False, True, False),
        "20261122": (False, True, False),
        # After the calendar's last day: it says nothing of it.
        "20261201": (None, None, None),
    }
    # A trip or a date it does not know: not known, so not left out.
    assert trains.runs("nope", "20261118") is None and trains.runs("7", "2026-11-18") is None


def test_train_numbers_know_the_hours_of_their_trips(monkeypatch, caplog) -> None:
    """The first and last call of each trip of a train, the rows in any
    order, a time missing or malformed left out."""
    buf = io.BytesIO(_calendar_zip(None, None))
    with zipfile.ZipFile(buf, "a") as zf:
        zf.writestr(
            "stop_times.txt",
            "trip_id,arrival_time,departure_time,stop_sequence\n"
            "1:7,25:10:00,,3\n1:7,,22:42:30,1\n1:7,23:59:00,24:01:00,2\n1:8,x,1:2,1\n1:55,08:00:00,08:00:00,1\n",
        )
    trains = realtime.train_numbers_from_static(buf.getvalue(), "1:")
    assert trains.times == {"7": (22 * 3600 + 42 * 60 + 30, 25 * 3600 + 600)}
    assert not caplog.records
    # Over MAX_STOP_TIMES_ROWS: the numbers alone, and the log says so.
    monkeypatch.setattr(realtime, "MAX_STOP_TIMES_ROWS", 4)
    trains = realtime.train_numbers_from_static(buf.getvalue(), "1:")
    assert trains.times == {} and trains["4510"] == ["7", "8"]
    assert "stop_times.txt is over 4 rows" in caplog.text


@pytest.mark.parametrize(
    "value", ["9" * 400 + ":00:00", "9" * 5000 + ":00:00", "1000:00:00", "08:60:00", "08:00", "-1:00:00", "٠٨:00:00", ""],
    ids=["400 digits", "5000 digits", "1000 h", "60 min", "no seconds", "negative", "arabic digits", "empty"],
)
def test_a_time_that_is_none_leaves_the_other_trains_theirs(value) -> None:
    """One trip's hour of 400 digits broke every alert request of its train,
    one of 5000 the whole static feed."""
    buf = io.BytesIO(_calendar_zip(None, None))
    with zipfile.ZipFile(buf, "a") as zf:
        zf.writestr(
            "stop_times.txt",
            f"trip_id,arrival_time,departure_time,stop_sequence\n1:7,{value},{value},1\n1:8,8:05:00,08:06:00,1\n",
        )
    trains = realtime.train_numbers_from_static(buf.getvalue(), "1:")
    assert trains.times == {"8": (8 * 3600 + 300, 8 * 3600 + 360)}


def test_a_date_outside_the_calendar_is_not_known() -> None:
    """A copy kept from an older download (its last day past) or a calendar
    that starts later says nothing of today: runs is None, so the train is
    asked and matched as without a calendar. Every service's rows span the
    calendar, the ones of no trip asked included."""
    stale = realtime.train_numbers_from_static(_calendar_zip("S1,1,1,1,1,1,1,1,20261001,20261031\n", "S2,20261103,1\n"), "1:")
    assert [stale.runs("7", d) for d in ("20260930", "20261015", "20261102", "20261103", "20261118")] == [
        None, True, False, False, None
    ]
    assert stale.runs("8", "20261103") is True and stale.runs("9", "20261103") is False
    later = realtime.train_numbers_from_static(_calendar_zip(None, "S9,20261201,1\nS1,20261125,1\n"), "1:")
    assert later.runs("7", "20261118") is None and later.runs("7", "20261125") is True
    assert later.runs("7", "20261130") is False


@pytest.mark.parametrize(
    ("calendar", "dates"), [(None, None), ("S1,1,1,1,1,1,1,1,20261101,20261130\n", None), (None, "S1,20261118,1\n")],
    ids=["none", "weekly-only", "dates-only"],
)
def test_a_static_feed_without_a_whole_calendar_reads_what_it_has(calendar, dates) -> None:
    trains = realtime.train_numbers_from_static(_calendar_zip(calendar, dates), "1:")
    expect = None if calendar is None and dates is None else True
    assert trains.runs("7", "20261118") is expect
    assert realtime.train_numbers_from_static((FIX / "mav-static.zip").read_bytes(), "1:").runs("35700507", "20261102") is None


def test_a_calendar_over_the_caps_is_not_read(monkeypatch) -> None:
    """Over MAX_CALENDAR_ROWS (or a member over MAX_STATIC_MEMBER): the
    trains are asked by every trip of their number, as without one."""
    data = _calendar_zip(None, "".join(f"S1,202611{d:02},1\n" for d in range(1, 21)))
    monkeypatch.setattr(realtime, "MAX_CALENDAR_ROWS", 10)
    trains = realtime.train_numbers_from_static(data, "1:")
    assert trains == {"4510": ["7", "8"], "4511": ["9"]} and trains.runs("7", "20261101") is None


# ---------------------------------------------------------------- feed table


def test_feed_table_covers_the_operators() -> None:
    table = realtime.load_feed_table()
    doc = json.loads(realtime.FEEDS_FILE.read_text(encoding="utf-8"))
    volan_local = [k for k in doc["feeds"] if k.startswith("volan-")]
    assert len(volan_local) == 59
    for fid in ("volan", "paks", "veszprem", "miskolc", "debrecen", "oroshaza", "mav", "gysev", "dkv"):
        assert fid in table, fid
    assert table["dkv"] is table["debrecen"]
    assert table["volan"].trip_updates_interval == 120
    for cfg in table.values():
        assert cfg.interval >= realtime.MIN_INTERVAL
        for src in cfg.sources:
            for url in (src.trip_updates, src.vehicle_positions, src.static):
                assert not url or url.startswith("https://")
    assert table["mav"].match == {"train"}
    assert {s.static for s in table["mav"].sources} == {MAV_STATIC, GYSEV_STATIC}


def test_bad_feed_table_entries_are_skipped(caplog) -> None:
    table = realtime.parse_feed_table(
        {
            "feeds": {
                "ok": {"sources": [{"trip_updates": "https://x/tu.pb", "prefix": "a:"}], "match": ["trip"], "interval": 5},
                "Bad Id": {"sources": [{"trip_updates": "https://x"}], "match": ["trip"]},
                "plain": {"sources": [{"trip_updates": "http://x/tu.pb"}], "match": ["trip"]},
                "nomatch": {"sources": [{"trip_updates": "https://x/tu.pb"}], "match": ["guess"]},
            },
            "aliases": {"alias": "ok", "dangling": "missing"},
        }
    )
    assert set(table) == {"ok", "alias"}
    # Never more often than MIN_INTERVAL, whatever the table says.
    assert table["ok"].interval == realtime.MIN_INTERVAL
    assert caplog.text.count("Skipping realtime feed") == 3


# ---------------------------------------------------------------- matching


def _loaded(name: str, prefix: str, trains: dict | None = None, static: str = ""):
    src = realtime.Source("tu", "vp", prefix, static)
    return [(src, _feed(f"{name}-trip-updates", prefix), _feed(f"{name}-vehicle-positions", prefix), trains)]


def _trains(number: str, *tids: str) -> realtime.TrainMap:
    """A static feed's train number and its trips, no calendar read."""
    trains = realtime.TrainMap()
    trains[number] = list(tids)
    return trains


def _cfg(*match: str) -> realtime.FeedConfig:
    return realtime.FeedConfig("t", (), frozenset(match), 60, 60)


def _answer(cfg, loaded, **req):
    req.setdefault("key", "k")
    return realtime._answer(cfg, loaded, req, NOW)


def test_trip_id_match_gives_the_delay_at_the_boarding_and_alighting_stops() -> None:
    loaded = _loaded("volan-szekesfehervar", "hkir:")
    # The card sends parent stop ids; the feed has their platforms (_1, _2, _19).
    hit = _answer(
        _cfg("trip"), loaded, trip_id="hkir_H6112_607-1",
        stops=["hkir_666065", "hkir_666007", "hkir_666083", "hkir_666060", "hkir_665955", "hkir_666225"],
        **{"from": 4, "to": 5},
    )
    assert hit["trip_id"] == "hkir_H6112_607-1"
    assert (hit["delay"], hit["dest_delay"], hit["approx"]) == (190, 181, False)
    assert hit["vehicle"]["lat"] == pytest.approx(47.19302, abs=1e-5)
    assert hit["vehicle"]["timestamp"] == 1793605748


def test_a_stop_without_its_own_update_takes_the_earlier_stops_delay() -> None:
    loaded = _loaded("volan-szekesfehervar", "hkir:")
    hit = _answer(
        _cfg("trip"), loaded, trip_id="hkir_H6112_607-1",
        stops=["hkir_666060", "hkir_999999"], **{"from": 1},
    )
    assert (hit["delay"], hit["approx"]) == (119, False)


def test_a_destination_without_its_own_update_takes_the_delay_the_vehicle_left_with() -> None:
    def ask(*ups: realtime.StopUpdate) -> tuple[int | None, int | None]:
        feed = realtime.Feed(timestamp=NOW)
        feed.add_trip_update(realtime.TripUpdate("T1", "20261102", "R", 0, None, list(ups)))
        loaded = [(realtime.Source("tu", "vp", "", ""), feed, None, None)]
        hit = _answer(_cfg("trip"), loaded, trip_id="T1", stops=["A", "B", "C"], **{"from": 0, "to": 2})
        return hit["delay"], hit["dest_delay"]

    # On time at the origin, leaving five minutes late.
    origin = realtime.StopUpdate("A", None, 0, None, 300, None)
    assert ask(origin) == (300, 300)
    # Held at B: the delay it left B with, not the one it came with.
    held = realtime.StopUpdate("B", None, 60, None, 480, None)
    assert ask(origin, held) == (300, 480)
    # Without a departure delay there, its arrival's; its own update first.
    assert ask(origin, realtime.StopUpdate("B", None, 60, None, None, None)) == (300, 60)
    assert ask(origin, held, realtime.StopUpdate("C", None, 420, None, 0, None)) == (300, 420)


def test_an_implausible_delay_is_dropped_but_the_position_stays() -> None:
    loaded = _loaded("volan-szekesfehervar", "hkir:")
    # 611-1 reports -5108 s (85 minutes early) everywhere: a vehicle on the
    # wrong trip, not a prediction.
    hit = _answer(_cfg("trip"), loaded, trip_id="hkir_H6112_611-1", stops=["hkir_666065"], **{"from": 0})
    assert hit["delay"] is None and hit["vehicle"] is not None


def test_prefixed_and_unknown_trip_ids() -> None:
    loaded = _loaded("volan", "hkir:")
    assert _answer(_cfg("trip"), loaded, trip_id="hkir:hkir_3624_6-2")["trip_id"] == "hkir_3624_6-2"
    assert _answer(_cfg("trip"), loaded, trip_id="hkir_0000_0-0") is None
    # Another service day is another run.
    assert _answer(_cfg("trip"), loaded, trip_id="hkir_3624_6-2", date="20261103") is None


def test_stale_position_is_not_live() -> None:
    loaded = _loaded("volan", "hkir:")
    hit = realtime._answer(_cfg("trip"), loaded, {"key": "k", "trip_id": "hkir_4194_7-2"}, NOW + 3600)
    assert hit["vehicle"] is None
    # Not the stale vehicle's stop either: the first update's delay.
    assert hit["delay"] == 775 and hit["approx"] is True


@pytest.mark.parametrize("when", [0, 1, NOW - realtime.MAX_TIME_SKEW - 1], ids=["epoch-0", "epoch-1", "past-the-skew"])
def test_a_predicted_time_long_past_is_no_prediction(when: int) -> None:
    """MAX_TIME_SKEW either way: a predicted time days before now (epoch 0,
    a feed's unset field) is no time of a run on its way, as one days ahead
    is not; the delay of the update stays."""
    src = realtime.Source("tu", "vp", "", "")
    feed = realtime.Feed(timestamp=NOW)
    feed.add_trip_update(
        realtime.TripUpdate("T1", "20261102", "R", 0, None, [realtime.StopUpdate("S1", None, 60, when, 60, when)])
    )
    hit = _answer(_cfg("trip"), [(src, feed, None, None)], trip_id="T1", stops=["S1"], **{"from": 0, "to": 0})
    assert (hit["delay"], hit["time"], hit["dest_delay"], hit["dest_time"]) == (60, None, 60, None)
    # Within the skew it is the answer's time.
    feed.add_trip_update(
        realtime.TripUpdate("T2", "20261102", "R", 0, None, [realtime.StopUpdate("S1", None, 60, NOW + 60, 60, NOW + 60)])
    )
    hit = _answer(_cfg("trip"), [(src, feed, None, None)], trip_id="T2", stops=["S1"], **{"from": 0, "to": 0})
    assert (hit["time"], hit["dest_time"]) == (NOW + 60, NOW + 60)


def test_route_and_start_match_for_feeds_with_other_trip_ids() -> None:
    loaded = _loaded("veszprem", "VBUSZ:")
    cfg = _cfg("trip", "route_start")
    hit = _answer(cfg, loaded, trip_id="1692150", route="5", start=525, date="20261102", stops=["SP1825"], **{"from": 0})
    assert hit["trip_id"] == "1140_1446_084500_A_HP" and hit["delay"] == 19
    # Two route 3 trips start at 08:43 from both ends: the card's stop picks one.
    hit = _answer(cfg, loaded, route="3", start=523, stops=["SP1724"], **{"from": 0})
    assert hit["trip_id"] == "1140_2058_084300_A_HP" and hit["delay"] == 111
    hit = _answer(cfg, loaded, route="3", start=523, stops=["SP1826"], **{"from": 0})
    assert hit["trip_id"] == "1140_1457_084300_A_HP"
    # Without a stop to tell them apart it is neither.
    assert _answer(cfg, loaded, route="3", start=523) is None
    # A trip past midnight (start 1963 = 08:43 next day) is the same clock time.
    assert _answer(cfg, loaded, route="3", start=523 + 1440, stops=["SP1826"], **{"from": 0}) is not None


def test_the_only_trip_at_that_minute_must_call_at_the_cards_stops() -> None:
    """Route 3 starts at 08:43 from both ends; the card's own trip is not in
    the feeds: the other way's bus, not calling at the card's stop, is not
    the card's, whatever the planner said of the minute."""
    ((src, tu, vp, _tr),) = loaded = _loaded("veszprem", "VBUSZ:")
    own, other = "1140_1457_084300_A_HP", "1140_2058_084300_A_HP"
    del tu.trip_updates[own], vp.vehicles[own]
    cfg = _cfg("trip", "route_start")
    assert _answer(cfg, loaded, route="3", start=523, stops=["SP1826"], **{"from": 0}) is None
    # Its own card's stop, or a card naming none, as ever.
    assert _answer(cfg, loaded, route="3", start=523, stops=["SP1724"], **{"from": 0})["trip_id"] == other
    assert _answer(cfg, loaded, route="3", start=523)["trip_id"] == other
    # One of the card's stops is enough: a stop the feed lacks beside it.
    hit = _answer(cfg, loaded, route="3", start=523, stops=["SP9999", "SP1724"], **{"from": 0})
    assert hit["trip_id"] == other


def test_feed_with_foreign_stop_ids_gives_the_current_delay() -> None:
    loaded = _loaded("miskolc", "mvkzrt:")
    hit = _answer(_cfg("route_start"), loaded, route="32", start=515, stops=["638481"], **{"from": 0})
    assert hit["trip_id"] == "10976_59_083500_B4O"
    # The update at the vehicle's current stop (SP375).
    assert hit["approx"] is True and hit["delay"] == -21
    assert hit["vehicle"]["lat"] == pytest.approx(48.08612, abs=1e-5)


def test_a_feed_with_the_cards_trip_ids_and_other_stop_ids_goes_by_position() -> None:
    """Debrecen: the trip ids are the card's, the stop ids are not (SP… in the
    timetable, ST… live). The card says where in the trip its stops are, so
    the delay is the one at its stop, not where the bus is now."""
    src = realtime.Source("tu", "vp", "debrecen:", "")

    def loaded(*ups: realtime.StopUpdate):
        feed = realtime.Feed(timestamp=NOW)
        feed.add_trip_update(realtime.TripUpdate("T1", "20261102", "24", 0, None, list(ups)))
        return [(src, feed, None, None)]

    def up(n: int, delay: int | None, relationship: int = 0) -> realtime.StopUpdate:
        return realtime.StopUpdate(f"ST{n}", None, delay, None, delay, None, relationship)

    cfg = _cfg("trip", "route_start")
    # The bus has served the first two stops (0 there) and is 5 minutes late.
    ups = [up(9, 0), up(8, 0), up(7, 300), up(6, 320), up(5, 340)]
    req = {"trip_id": "T1", "stops": ["SP2", "SP3", "SP4", "SP5"], "from": 1, "to": 3}
    at = {**req, "first": 1, "calls": 5}
    hit = _answer(cfg, loaded(*ups), **at)
    assert (hit["delay"], hit["dest_delay"], hit["approx"]) == (300, 340, False)
    # A prefixed trip id is the same trip.
    assert _answer(cfg, loaded(*ups), **{**at, "trip_id": "debrecen:T1"})["delay"] == 300
    # The feed skipping the card's stop is known too.
    hit = _answer(cfg, loaded(ups[0], ups[1], up(7, None, 1), *ups[3:]), **at)
    assert (hit["skipped"], hit["delay"]) == (True, None)
    # Another number of calls, or a card that does not say: no position to go
    # by, so the current delay as before.
    for data, ask in ((ups[1:], at), ([up(10, 0), *ups], at), (ups, req), (ups, {**at, "first": 2})):
        hit = _answer(cfg, loaded(*data), **ask)
        assert (hit["delay"], hit["dest_delay"], hit["approx"]) == (0, None, True)
    # A trip found by its line and start is not the card's own: no position.
    feed = realtime.Feed(timestamp=NOW)
    feed.add_trip_update(realtime.TripUpdate("1_2_080000_A", "20261102", "24", 0, None, ups))
    hit = _answer(cfg, [(src, feed, None, None)], **{**at, "route": "24", "start": 480})
    assert (hit["trip_id"], hit["delay"], hit["approx"]) == ("1_2_080000_A", 0, True)
    # Where the feed names the card's stops, those decide.
    named = [realtime.StopUpdate(f"SP{n}", None, d, None, d, None) for n, d in ((3, 60), (2, 0), (4, 90), (1, 0), (5, 120))]
    hit = _answer(cfg, loaded(*named), **at)
    assert (hit["delay"], hit["dest_delay"]) == (60, 120)


def test_an_alert_names_the_cards_stop_by_either_id() -> None:
    """A Debrecen stop by its timetable id or the live feed's own, with or
    without live data of the trip in the feed."""
    feed = realtime.Feed(timestamp=NOW)
    ups = [realtime.StopUpdate(f"ST{n}", None, 60, None, 60, None) for n in (9, 8)]
    feed.add_trip_update(realtime.TripUpdate("T1", "20261102", "24", 0, None, ups))
    feed.alerts = [
        realtime.Alert(stop, {"hu": "Lezárás"}, {}, "", [], (("", "", stop),)) for stop in ("SP1", "ST9", "SP7", "ST7")
    ]
    loaded = [(realtime.Source("tu", "vp", "debrecen:", ""), feed, None, None)]
    cfg = _cfg("trip", "route_start")
    hit = _answer(cfg, loaded, trip_id="T1", stops=["SP1", "SP2"], first=0, calls=2, **{"from": 0, "to": 1})
    assert hit["delay"] == 60 and [a["id"] for a in hit["alerts"]] == ["SP1", "ST9"]
    hit = _answer(cfg, loaded, trip_id="T2", stops=["SP1", "SP2"], first=0, calls=2, **{"from": 0, "to": 1})
    assert hit["alerts_only"] and [a["id"] for a in hit["alerts"]] == ["SP1"]


def test_trip_updates_take_the_route_their_pattern_had_in_a_vehicle() -> None:
    # The OTP city feeds put route_id only in the vehicle's descriptor.
    (src, tu, vp, _tr) = _loaded("miskolc", "mvkzrt:")[0]
    assert all(not t.route_id for t in tu.trip_updates.values())
    # 08:28's vehicle was never seen; 08:19's, of the same pattern, was.
    del vp.vehicles["10842_1943_082800_AZN"]
    known: dict[str, str] = {}
    realtime._learn_routes(known, vp)
    realtime._fill_routes(known, tu)
    loaded = [(src, tu, None, None)]
    # A stop of the feed's own: its update says the delay there.
    hit = _answer(_cfg("route_start"), loaded, route="1V", start=508, stops=["SP490"], **{"from": 0})
    assert hit["trip_id"] == "10842_1943_082800_AZN" and hit["vehicle"] is None
    assert (hit["delay"], hit["approx"]) == (12, False)
    assert _answer(_cfg("route_start"), loaded, route="1", start=508) is None
    # A pattern seen on two routes names neither.
    known = {}
    realtime._learn_routes(known, vp)
    vp.vehicles["10842_1943_081900_AZN"].route_id = "2"
    realtime._learn_routes(known, vp)
    assert realtime._route_of(known, "10842_1943_082800_AZN") == ""
    # An id without the OTP shape is its own key.
    assert realtime._route_key("hkir_3624_6-2") == "hkir_3624_6-2"


def test_a_learned_route_without_its_vehicle_gives_no_current_delay() -> None:
    """mvkzrt reports 0 for every stop the bus has already served and its
    delay from its current stop on: without the vehicle there is no telling
    which, so no live on-time over the card's remembered delay."""
    (src, tu, vp, _tr) = _loaded("miskolc", "mvkzrt:")[0]
    cfg = _cfg("route_start")
    known: dict[str, str] = {}
    realtime._learn_routes(known, vp)
    realtime._fill_routes(known, tu)
    req = {"route": "1V", "start": 508, "stops": ["638481"], "from": 0}
    # The vehicle at SP492, 12 s late; the stops before it say 0.
    hit = _answer(cfg, [(src, tu, vp, None)], **req)
    assert hit["trip_id"] == "10842_1943_082800_AZN" and (hit["delay"], hit["approx"]) == (12, True)
    # The positions feed down (or stale): the timetable, not a delay of 0.
    assert _answer(cfg, [(src, tu, None, None)], **req) is None
    # Its vehicle missing from a feed that still answers: the same.
    del vp.vehicles["10842_1943_082800_AZN"]
    assert _answer(cfg, [(src, tu, vp, None)], **req) is None
    # A cancellation needs no position.
    tu.trip_updates["10842_1943_082800_AZN"].relationship = 3
    assert _answer(cfg, [(src, tu, None, None)], **req)["canceled"] is True


def test_train_number_match() -> None:
    trains = realtime.train_numbers_from_static((FIX / "mav-static.zip").read_bytes(), "1:")
    loaded = _loaded("mav", "1:", trains)
    cfg = _cfg("train")
    # IC 822 from station 005501024 (its _7 platform), 10 minutes late at 005506189.
    hit = _answer(cfg, loaded, train="822", stops=["005501024", "005506189"], **{"from": 0, "to": 1})
    assert hit["trip_id"] == "35700507"
    assert (hit["delay"], hit["dest_delay"], hit["approx"]) == (0, 600, False)
    # The other 4272 (99999999) is not in the feed; leading zeros are no other train.
    hit = _answer(cfg, loaded, train="04272", stops=["005505868"], **{"from": 0})
    assert hit["trip_id"] == "36016774" and hit["delay"] == 60
    # A station the update list skips: the train's current delay.
    hit = _answer(cfg, loaded, train="4272", stops=["005599999"], **{"from": 0})
    assert hit["approx"] is True and hit["delay"] == 60
    assert _answer(cfg, loaded, train="1") is None


def test_canceled_trip() -> None:
    header = _ld(1, b"\x0a\x032.0")
    tu = _ld(3, _ld(1, _ld(1, b"T1") + b"\x20\x03") + _ld(2, b"\x08\x01" + _ld(3, b"\x08\x3c") + _ld(4, b"S1")))
    feed = realtime.decode_feed(header + _ld(2, _ld(1, b"e") + tu))
    loaded = [(realtime.Source("tu", "", "", ""), feed, None, None)]
    hit = _answer(_cfg("trip"), loaded, trip_id="T1", stops=["S1"], **{"from": 0})
    assert hit["canceled"] is True and hit["delay"] is None


def _stu(stop: bytes, seq: int, delay: int | None = None, rel: int = 0, when: int | None = None) -> bytes:
    """A StopTimeUpdate with its departure event (delay and time not negative)."""
    event = (b"\x08" + _varint(delay) if delay is not None else b"") + (
        b"\x10" + _varint(when) if when is not None else b""
    )
    return _ld(2, b"\x08" + bytes([seq]) + (_ld(3, event) if event else b"") + _ld(4, stop) + (
        b"\x28" + bytes([rel]) if rel else b""
    ))


def _varint(value: int) -> bytes:
    out = b""
    while True:
        byte = value & 0x7F
        value >>= 7
        if value:
            out += bytes([byte | 0x80])
        else:
            return out + bytes([byte])


def _one_trip(*updates: bytes, trip_rel: int = 0, timestamp: int = NOW) -> list:
    header = _ld(1, b"\x0a\x032.0" + b"\x18" + _varint(timestamp))
    desc = _ld(1, _ld(1, b"T1") + (b"\x20" + bytes([trip_rel]) if trip_rel else b""))
    feed = realtime.decode_feed(header + _ld(2, _ld(1, b"e") + _ld(3, desc + b"".join(updates))))
    return [(realtime.Source("tu", "", "", ""), feed, None, None)]


def test_a_skipped_boarding_stop_has_no_delay_and_says_so() -> None:
    # The bus is 10 minutes late at A but passes B by (a detour): B gets
    # neither A's delay nor the current-delay estimate.
    loaded = _one_trip(_stu(b"A", 1, 120), _stu(b"B", 2, rel=1), _stu(b"C", 3, 90))
    hit = _answer(_cfg("trip"), loaded, trip_id="T1", stops=["A", "B", "C"], **{"from": 1, "to": 2})
    assert (hit["delay"], hit["approx"], hit["skipped"]) == (None, False, True)
    assert hit["dest_delay"] == 90
    hit = _answer(_cfg("trip"), loaded, trip_id="T1", stops=["A", "B"], **{"from": 0, "to": 1})
    assert (hit["delay"], hit["dest_delay"], hit["skipped"]) == (120, None, True)
    # A skipped stop before a boarding stop the feed does not know is passed
    # over: the current delay, as before.
    hit = _answer(_cfg("trip"), loaded, trip_id="T1", stops=["B", "X"], **{"from": 1})
    assert (hit["delay"], hit["approx"], hit["skipped"]) == (120, True, False)


def test_no_data_at_the_boarding_stop_is_no_estimate_either() -> None:
    loaded = _one_trip(_stu(b"A", 1, 120), _stu(b"B", 2, rel=2))
    for stops, frm in ((["A", "B"], 1), (["A", "B", "X"], 2)):
        hit = _answer(_cfg("trip"), loaded, trip_id="T1", stops=stops, **{"from": frm})
        assert hit is None or (hit["delay"], hit["approx"]) == (None, False)


def test_feed_numbers_no_json_holds_never_reach_the_answer() -> None:
    """A varint is read up to 70 bits: a feed header's or a vehicle's
    timestamp past 64 bits failed Home Assistant's JSON of the whole
    service response (orjson), a position stamped years ahead never grew
    old, and a predicted time years away is no prediction. None of them is
    answered; the rest of the trip is."""
    from homeassistant.helpers.json import json_bytes

    (src, tu, _vp, trains), = _one_trip(
        _stu(b"A", 1, 60, when=NOW + 10 * 365 * 86400), _stu(b"B", 2, 90, when=NOW + 600), timestamp=2 ** 65
    )
    assert tu.timestamp == 2 ** 65
    for stamp in (2 ** 65, NOW + 10 * 365 * 86400, NOW + realtime.MAX_POSITION_AHEAD + 1):
        vp = realtime.Feed(timestamp=NOW)
        vp.add_vehicle(realtime.Vehicle("T1", "", "", 47.5, 19.0, None, None, stamp, "A", 2))
        loaded = [(src, tu, vp, trains)]
        hit = _answer(_cfg("trip"), loaded, trip_id="T1", stops=["A", "B"], **{"from": 0, "to": 1})
        assert (hit["delay"], hit["time"], hit["dest_delay"], hit["dest_time"], hit["vehicle"]) == (
            60, None, 90, NOW + 600, None
        )
        assert realtime._updated(loaded, NOW) == NOW
        json_bytes({"updated": realtime._updated(loaded, NOW), "trips": {"k": hit}})
    # A clock a minute fast is still a position.
    vp = realtime.Feed(timestamp=NOW)
    vp.add_vehicle(realtime.Vehicle("T1", "", "", 47.5, 19.0, None, None, NOW + 60, "A", 2))
    hit = _answer(_cfg("trip"), [(src, tu, vp, trains)], trip_id="T1", stops=["A", "B"], **{"from": 0})
    assert hit["vehicle"]["timestamp"] == NOW + 60


def test_an_alerts_times_and_a_vehicles_status_fit_64_bits() -> None:
    """The same for the other numbers an answer passes on from a feed: an
    alert's period and a vehicle's current_status."""
    from homeassistant.helpers.json import json_bytes

    position = _ld(2, b"\x0d\x00\x00\x3e\x42\x15\x00\x00\x98\x41")
    text = _ld(10, _ld(1, _ld(1, b"Works")))

    def feed(status: int, start: int, end: int) -> realtime.Feed:
        vehicle = _ld(4, _ld(1, _ld(1, b"T1")) + position + b"\x20" + _varint(status))
        period = _ld(1, b"\x08" + _varint(start) + b"\x10" + _varint(end))
        alert = _ld(5, period + _ld(5, _ld(5, b"S1")) + text)
        return realtime.decode_feed(
            _ld(1, b"\x0a\x032.0") + _ld(2, _ld(1, b"v") + vehicle) + _ld(2, _ld(1, b"a") + alert)
        )

    def answer(got: realtime.Feed) -> dict:
        hit = _answer(_cfg("trip"), [(realtime.Source("tu", "vp", "", ""), None, got, None)], trip_id="T1", stops=["S1"])
        json_bytes({"trips": {"k": hit}})
        return hit

    # "Until further notice", in 64 bits or past them, is an open end.
    for end in (2 ** 64 - 1, 2 ** 65):
        hit = answer(feed(2 ** 65, NOW - 60, end))
        assert hit["vehicle"]["lat"] == 47.5 and hit["vehicle"]["status"] is None
        assert [(a["start"], a["end"]) for a in hit["alerts"]] == [(NOW - 60, 0)]
    # A start as far ahead has not come: no alert in force, nor an open start.
    assert "alerts" not in answer(feed(2, 2 ** 65, 0))
    # What feeds do send is kept.
    for status in (0, 1, 2):
        hit = answer(feed(status, NOW - 60, NOW + 60))
        assert hit["vehicle"]["status"] == status
        assert [(a["start"], a["end"]) for a in hit["alerts"]] == [(NOW - 60, NOW + 60)]


def test_a_loop_trip_takes_each_stops_own_call() -> None:
    # A ... B ... A: the second A is the alighting stop, 7 minutes late.
    loaded = _one_trip(_stu(b"A", 1, 0, when=NOW + 1000), _stu(b"B", 2, 60), _stu(b"A", 3, 120, when=NOW + 2000))
    hit = _answer(_cfg("trip"), loaded, trip_id="T1", stops=["A", "B", "A"], repeat=[0, 2], **{"from": 1, "to": 2})
    assert (hit["delay"], hit["dest_delay"], hit["dest_time"]) == (60, 120, NOW + 2000)
    # Boarding at the loop's last call.
    hit = _answer(_cfg("trip"), loaded, trip_id="T1", stops=["A", "B", "A"], repeat=[0, 2], **{"from": 2})
    assert (hit["delay"], hit["time"]) == (120, NOW + 2000)
    # A feed that dropped the calls already served still finds B.
    loaded = _one_trip(_stu(b"B", 2, 60), _stu(b"A", 3, 120))
    hit = _answer(_cfg("trip"), loaded, trip_id="T1", stops=["A", "B", "A"], repeat=[0, 2], **{"from": 1, "to": 2})
    assert (hit["delay"], hit["dest_delay"]) == (60, 120)


def test_an_out_and_back_trip_takes_each_calls_own_update() -> None:
    # A B C B A: every stop but the turn (C) is called at twice.
    loaded = _one_trip(*(_stu(s, i, d) for i, (s, d) in enumerate(
        [(b"A", 0), (b"B", 10), (b"C", 20), (b"B", 30), (b"A", 40)], start=1)))
    cfg = _cfg("trip")
    hit = _answer(cfg, loaded, trip_id="T1", stops=["A", "B", "C", "B", "A"], repeat=[0, 1, 3, 4], **{"from": 3, "to": 4})
    assert (hit["delay"], hit["dest_delay"]) == (30, 40)
    # A slice of the return leg alone, without the turn: still the return calls.
    hit = _answer(cfg, loaded, trip_id="T1", stops=["B", "A"], repeat=[0, 1], **{"from": 0, "to": 1})
    assert (hit["delay"], hit["dest_delay"]) == (10, 40)
    # A stop called three times: A X A X A, boarding at the second X.
    loaded = _one_trip(*(_stu(s, i, d) for i, (s, d) in enumerate(
        [(b"A", 0), (b"X", 10), (b"A", 20), (b"X", 30), (b"A", 40)], start=1)))
    hit = _answer(cfg, loaded, trip_id="T1", stops=["A", "X", "A", "X", "A"], repeat=[0, 1, 2, 3, 4], **{"from": 3, "to": 4})
    assert (hit["delay"], hit["dest_delay"]) == (30, 40)


@pytest.mark.parametrize("timed", [False, True], ids=["delays", "delays-and-times"])
def test_a_stations_two_stands_are_left_from_the_last_and_reached_at_the_first(timed: bool) -> None:
    """The coach sets down at B_99 and takes on at B_5 six minutes later: one
    call of the card's index, at the later stand's minute. The wait takes up
    a delay of the arrival, so the first stand's is not the departure's."""
    plan = {"A_1": 0, "B_99": 1740, "B_5": 2100, "C_1": 3600}

    def up(stop: str, delay: int | None, rel: int = 0) -> realtime.StopUpdate:
        when = NOW + plan[stop] + delay if timed and delay is not None else None
        return realtime.StopUpdate(stop, None, delay, when, delay, when, rel)

    def ask(*ups: realtime.StopUpdate, **req):
        feed = realtime.Feed(timestamp=NOW)
        feed.add_trip_update(realtime.TripUpdate("T1", "20261102", "1010", 0, None, list(ups)))
        req = {"stops": ["A", "B", "C"], "from": 1, "to": 2, **req}
        return _answer(_cfg("trip"), [(realtime.Source("tu", "vp", "", ""), feed, None, None)], trip_id="T1", **req)

    def at(stop: str, delay: int) -> int | None:
        return NOW + plan[stop] + delay if timed else None

    late = (up("A_1", 600), up("B_99", 600), up("B_5", 240), up("C_1", 200))
    hit = ask(*late)
    assert (hit["delay"], hit["time"]) == (240, at("B_5", 240))
    assert (hit["dest_delay"], hit["dest_time"]) == (200, at("C_1", 200))
    # On time: no departure at the arrival stand's time.
    assert ask(up("A_1", 0), up("B_99", 0), up("B_5", 0), up("C_1", 0))["time"] == at("B_5", 0)
    # A ride to the station ends at the arrival stand.
    hit = ask(*late, **{"from": 0, "to": 1})
    assert (hit["delay"], hit["dest_delay"], hit["dest_time"]) == (600, 600, at("B_99", 600))
    # A stop after it without an update takes the delay the coach left with.
    assert ask(*late[:3])["dest_delay"] == 240
    # The boarding stand skipped, or without a prediction: so is the departure.
    hit = ask(late[0], late[1], up("B_5", None, 1), late[3])
    assert (hit["delay"], hit["skipped"]) == (None, True)
    hit = ask(late[0], late[1], up("B_5", None, 2), late[3])
    assert (hit["delay"], hit["time"], hit["approx"], hit["skipped"]) == (None, None, False, False)
    # Only the arrival stand skipped: the coach still leaves from the other.
    hit = ask(late[0], up("B_99", None, 1), late[2], late[3])
    assert (hit["delay"], hit["skipped"]) == (240, False)
    # An empty update there takes the arrival stand's delay, not its time.
    hit = ask(late[0], late[1], up("B_5", None), late[3])
    assert (hit["delay"], hit["time"]) == (600, None)


def test_a_later_call_or_a_far_platform_is_no_stand_of_the_same_call() -> None:
    cfg = _cfg("trip")
    # Out and back past a two-stand station: each call has its own two.
    loaded = _one_trip(*(_stu(s, i, d) for i, (s, d) in enumerate(
        [(b"B_9", 0), (b"B_5", 10), (b"C", 20), (b"B_9", 30), (b"B_5", 40), (b"D", 50)], start=1)))
    req = {"trip_id": "T1", "stops": ["B", "C", "B", "D"], "repeat": [0, 2]}
    hit = _answer(cfg, loaded, **req, **{"from": 0, "to": 2})
    assert (hit["delay"], hit["dest_delay"]) == (10, 30)
    assert _answer(cfg, loaded, **req, **{"from": 2, "to": 3})["delay"] == 40
    # A loop whose stops between the feed leaves out: the same stand again is
    # the later call.
    loaded = _one_trip(_stu(b"B_5", 1, 10), _stu(b"B_5", 9, 90), _stu(b"D", 10, 95))
    assert _answer(cfg, loaded, **req, **{"from": 0, "to": 3})["delay"] == 10
    # A platform the index split off its station (the card's next stop).
    loaded = _one_trip(_stu(b"B_9", 1, 10), _stu(b"B_5", 2, 90))
    hit = _answer(cfg, loaded, trip_id="T1", stops=["B", "B_5"], **{"from": 0, "to": 1})
    assert (hit["delay"], hit["dest_delay"]) == (10, 90)
    # The same for a card without a destination, which names it too.
    assert _answer(cfg, loaded, trip_id="T1", stops=["B", "B_5"], **{"from": 0})["delay"] == 10
    loaded = _one_trip(_stu(b"B_9", 1, 10), _stu(b"B_5", 2, rel=1))
    hit = _answer(cfg, loaded, trip_id="T1", stops=["B", "B_5"], **{"from": 0})
    assert (hit["delay"], hit["skipped"]) == (10, False)


def test_a_predicted_time_without_a_delay_is_answered() -> None:
    loaded = _one_trip(_stu(b"A", 1, 60), _stu(b"B", 2, when=NOW + 600))
    hit = _answer(_cfg("trip"), loaded, trip_id="T1", stops=["A", "B"], **{"from": 1})
    assert (hit["delay"], hit["time"], hit["approx"]) == (None, NOW + 600, False)
    # A glitch delay (seven hours) takes its time along.
    loaded = _one_trip(_stu(b"A", 1, 7 * 3600, when=NOW + 7 * 3600))
    hit = _answer(_cfg("trip"), loaded, trip_id="T1", stops=["A"], **{"from": 0})
    assert hit is None or hit["time"] is None


def test_deleted_trip_is_canceled() -> None:
    loaded = _one_trip(_stu(b"S1", 1, 60), trip_rel=7)
    hit = _answer(_cfg("trip"), loaded, trip_id="T1", stops=["S1"], **{"from": 0})
    assert hit["canceled"] is True and hit["delay"] is None


def _runs(*runs: tuple[bytes, int]) -> realtime.Feed:
    """Trip updates of trip T1 at stop S1, one per (start_date, delay)."""
    header = _ld(1, b"\x0a\x032.0" + b"\x18" + _varint(NOW))
    entities = b"".join(
        _ld(2, _ld(1, b"e%d" % n) + _ld(3, _ld(1, _ld(1, b"T1") + _ld(3, day)) + _stu(b"S1", 1, delay)))
        for n, (day, delay) in enumerate(runs)
    )
    return realtime.decode_feed(header + entities)


def test_two_service_days_of_a_trip_id_stay_apart() -> None:
    """Last night's run past midnight beside today's: the card's date picks
    its own, not whichever came last in the feed."""
    feed = _runs((b"20261101", 600), (b"20261102", 60))
    loaded = [(realtime.Source("tu", "", "", ""), feed, None, None)]
    req = {"trip_id": "T1", "stops": ["S1"], "from": 0}
    assert _answer(_cfg("trip"), loaded, date="20261102", **req)["delay"] == 60
    assert _answer(_cfg("trip"), loaded, date="20261101", **req)["delay"] == 600
    assert _answer(_cfg("trip"), loaded, date="20261103", **req) is None
    # Without a date, the first run seen; the same run twice is one.
    assert _answer(_cfg("trip"), loaded, **req)["delay"] == 600
    assert not _runs((b"20261102", 60), (b"20261102", 90)).trip_days
    # The planner's answer for two dates of one trip is kept the same way.
    tus = [realtime.TripUpdate("T1", day, "", 0, None, []) for day in ("20261101", "20261102")]
    planner = mavplusz.to_feed([mavplusz.TripResult(t, None) for t in tus], NOW)
    assert planner.trip_update("T1", "20261102") is tus[1] and planner.trip_update("T1", "20261101") is tus[0]


def _vehicle_on(day: str) -> realtime.Vehicle:
    return realtime.Vehicle("T1", day, "", 47.5, 19.0, None, None, NOW, "S1", 2)


def test_one_feeds_other_run_is_not_the_days_vehicle() -> None:
    """Both runs in the trip updates, only last night's in the positions:
    today's row gets today's delay without last night's vehicle."""
    tu = _runs((b"20261101", 600), (b"20261102", 60))
    vp = realtime.Feed(timestamp=NOW)
    vp.add_vehicle(_vehicle_on("20261101"))
    loaded = [(realtime.Source("tu", "vp", "", ""), tu, vp, _trains("822", "T1"))]
    req = {"trip_id": "T1", "stops": ["S1"], "from": 0}
    hit = _answer(_cfg("trip"), loaded, date="20261102", **req)
    assert (hit["delay"], hit["vehicle"]) == (60, None)
    hit = _answer(_cfg("trip"), loaded, date="20261101", **req)
    assert hit["delay"] == 600 and hit["vehicle"]["lat"] == 47.5
    # A train (no date: today's run first) the same way.
    hit = _answer(_cfg("train"), loaded, train="822", stops=["S1"], **{"from": 0})
    assert (hit["delay"], hit["vehicle"]) == (60, None)
    # The other way round: last night's update only, both vehicles.
    tu = _runs((b"20261101", 600))
    vp.add_vehicle(_vehicle_on("20261102"))
    loaded = [(realtime.Source("tu", "vp", "", ""), tu, vp, _trains("822", "T1"))]
    hit = _answer(_cfg("trip"), loaded, date="20261102", **req)
    assert hit["delay"] is None and hit["vehicle"] is not None
    assert vp.vehicle("T1", "20261102").start_date == "20261102"
    assert tu.trip_update("T1", "20261102") is None and tu.trip_update("T1", "20261101").start_date == "20261101"


@pytest.mark.parametrize(("day", "found"), [(b"20261102", True), (b"20261101", True), (b"20261030", False), (b"", True)])
def test_a_train_is_todays_or_last_nights_run(day, found) -> None:
    """The cards send no date for a train: a run of its trip id on another
    day is not it."""
    loaded = [(realtime.Source("tu", "", "", ""), _runs((day, 120)), None, _trains("822", "T1"))]
    hit = _answer(_cfg("train"), loaded, train="822", stops=["S1"], **{"from": 0})
    assert (hit is not None) is found
    # A date the request names is matched as it is.
    assert (_answer(_cfg("train"), loaded, train="822", date="20261030") is not None) is (day in (b"20261030", b""))


def test_a_trains_sched_says_which_days_runs_it_can_be() -> None:
    """The run of the day the row leaves on, or the night before's: a row
    of 00:30 tomorrow is never last night's run, one of yesterday 23:50
    never today's."""
    midnight = NOW - NOW % 86400 - 3600  # 2026-11-02 in Budapest
    req = {"train": "822", "stops": ["S1"], "from": 0}
    for day, scheds in (
        (b"20261101", {midnight - 600: True, midnight + 600: True, midnight + 86400 + 1800: False}),
        (b"20261102", {midnight - 600: False, midnight + 600: True, midnight + 86400 + 1800: True}),
    ):
        loaded = [(realtime.Source("tu", "", "", ""), _runs((day, 120)), None, _trains("822", "T1"))]
        for sched, found in scheds.items():
            assert (_answer(_cfg("train"), loaded, sched=sched, **req) is not None) is found, (day, sched - midnight)
        # A date it names is the run, whatever the sched.
        assert _answer(_cfg("train"), loaded, date=day.decode(), sched=midnight + 9 * 86400, **req) is not None


def test_a_feed_with_too_many_stop_updates_is_refused(monkeypatch) -> None:
    monkeypatch.setattr(realtime, "MAX_FEED_STOP_UPDATES", 3)
    with pytest.raises(realtime.RtDecodeError):
        _one_trip(*(_stu(b"S", i, 0) for i in range(1, 5)))
    assert len(_one_trip(*(_stu(b"S", i, 0) for i in range(1, 4)))[0][1].trip_updates["T1"].stops) == 3


def test_a_stalled_feed_is_not_live() -> None:
    feed = _one_trip(_stu(b"S1", 1, 60), timestamp=NOW - realtime.MAX_FEED_AGE - 1)[0][1]
    assert realtime._fresh(feed, NOW) is None
    assert realtime._fresh(feed, NOW - 2) is feed
    feed.timestamp = None
    assert realtime._fresh(feed, NOW) is feed


# ---------------------------------------------------------------- the service


async def _setup(hass: HomeAssistant) -> MockConfigEntry:
    entry = MockConfigEntry(domain=DOMAIN, unique_id=DOMAIN)
    entry.add_to_hass(hass)
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()
    return entry


async def _call(hass: HomeAssistant, data: dict) -> dict:
    return await hass.services.async_call(DOMAIN, SERVICE_REALTIME, data, blocking=True, return_response=True)


def _mock_szfv(aioclient_mock, **kw) -> None:
    aioclient_mock.get(SZFV + "trip-updates.pb", content=_pb("volan-szekesfehervar-trip-updates"), **kw)
    aioclient_mock.get(SZFV + "vehicle-positions.pb", content=_pb("volan-szekesfehervar-vehicle-positions"), **kw)


SZFV_REQ = {
    "feed": "volan-szekesfehervar",
    "trips": [
        {
            "key": "a",
            "trip_id": "hkir_H6112_607-1",
            "date": "20261102",
            "stops": ["hkir_666060", "hkir_665955", "hkir_666225"],
            "repeat": [0],
            "from": 1,
            "to": 2,
        },
        {"key": "missing", "trip_id": "hkir_nope"},
    ],
}


@pytest.mark.parametrize("lang", ["en", "hu"])
def test_the_actions_description_names_every_field_of_a_trip(lang: str) -> None:
    path = Path(integration.__file__).parent / "translations" / f"{lang}.json"
    fields = json.loads(path.read_text(encoding="utf-8"))["services"][SERVICE_REALTIME]["fields"]
    words = set(re.findall(r"[a-z_]+", fields["trips"]["description"]))
    assert {str(k) for k in integration.REALTIME_TRIP_SCHEMA.schema} <= words


async def test_service_answers_and_shares_one_fetch_per_interval(hass, aioclient_mock, freezer) -> None:
    freezer.move_to(FROZEN)
    await _setup(hass)
    _mock_szfv(aioclient_mock)
    resp = await _call(hass, SZFV_REQ)
    assert resp["feed"] == "volan-szekesfehervar"
    assert resp["updated"] == 1793605797
    assert set(resp["trips"]) == {"a"}
    assert resp["trips"]["a"]["delay"] == 190
    assert resp["trips"]["a"]["dest_delay"] == 181
    assert aioclient_mock.call_count == 2
    for _method, _url, _data, headers in aioclient_mock.mock_calls:
        assert "github.com/bator/hungarian-transport" in headers["User-Agent"]
    # Every card asking within the interval shares the copy.
    await _call(hass, SZFV_REQ)
    freezer.tick(59)
    await _call(hass, SZFV_REQ)
    assert aioclient_mock.call_count == 2
    freezer.tick(2)
    await _call(hass, SZFV_REQ)
    assert aioclient_mock.call_count == 4


async def test_conditional_requests_keep_the_cached_feed(hass, aioclient_mock, freezer) -> None:
    freezer.move_to(FROZEN)
    await _setup(hass)
    _mock_szfv(aioclient_mock, headers={"ETag": '"abc"', "Last-Modified": "Mon, 02 Nov 2026 07:49:00 GMT"})
    await _call(hass, SZFV_REQ)
    aioclient_mock.clear_requests()
    aioclient_mock.get(SZFV + "trip-updates.pb", status=304)
    aioclient_mock.get(SZFV + "vehicle-positions.pb", status=304)
    freezer.tick(61)
    resp = await _call(hass, SZFV_REQ)
    assert resp["trips"]["a"]["delay"] == 190
    for _method, _url, _data, headers in aioclient_mock.mock_calls:
        assert headers["If-None-Match"] == '"abc"'
        assert headers["If-Modified-Since"] == "Mon, 02 Nov 2026 07:49:00 GMT"


async def test_outage_is_logged_once_and_backs_off(hass, aioclient_mock, freezer, caplog) -> None:
    freezer.move_to(FROZEN)
    await _setup(hass)
    aioclient_mock.get(SZFV + "trip-updates.pb", status=502)
    aioclient_mock.get(SZFV + "vehicle-positions.pb", status=502)
    resp = await _call(hass, SZFV_REQ)
    assert resp == {"feed": "volan-szekesfehervar", "trips": {}, "error": "rt_unavailable"}
    await _call(hass, SZFV_REQ)
    assert aioclient_mock.call_count == 2
    freezer.tick(realtime.FAIL_BACKOFF + 1)
    await _call(hass, SZFV_REQ)
    assert aioclient_mock.call_count == 4
    assert caplog.text.count("unavailable") == 2  # one line per feed URL
    aioclient_mock.clear_requests()
    _mock_szfv(aioclient_mock)
    freezer.tick(realtime.FAIL_BACKOFF + 1)
    with caplog.at_level(logging.INFO):
        resp = await _call(hass, SZFV_REQ)
    assert resp["trips"]["a"]["delay"] == 190
    assert caplog.text.count("answers again") == 2


async def test_route_start_matches_while_the_positions_feed_is_down(hass, aioclient_mock, freezer) -> None:
    freezer.move_to(FROZEN)
    await _setup(hass)
    vbusz = J + "VBUSZ/"
    aioclient_mock.get(vbusz + "trip-updates.pb", content=_pb("veszprem-trip-updates"))
    aioclient_mock.get(vbusz + "vehicle-positions.pb", content=_pb("veszprem-vehicle-positions"))
    req = {"feed": "veszprem", "trips": [{"key": "a", "route": "5", "start": 525, "stops": ["SP1825"], "from": 0}]}
    resp = await _call(hass, req)
    assert resp["trips"]["a"]["delay"] == 19 and resp["trips"]["a"]["vehicle"] is not None
    # The trip updates carry no route_id: the one the vehicle had still names it.
    aioclient_mock.clear_requests()
    aioclient_mock.get(vbusz + "trip-updates.pb", content=_pb("veszprem-trip-updates"))
    aioclient_mock.get(vbusz + "vehicle-positions.pb", status=503)
    freezer.tick(realtime.DEFAULT_INTERVAL + 1)
    resp = await _call(hass, req)
    assert aioclient_mock.call_count == 2
    hit = resp["trips"]["a"]
    assert (hit["trip_id"], hit["delay"], hit["vehicle"]) == ("1140_1446_084500_A_HP", 19, None)


async def test_garbage_and_oversized_feeds_are_outages(hass, aioclient_mock, freezer, monkeypatch) -> None:
    freezer.move_to(FROZEN)
    await _setup(hass)
    monkeypatch.setattr(realtime, "MAX_FEED_BYTES", 1000)
    aioclient_mock.get(SZFV + "trip-updates.pb", content=_pb("volan-szekesfehervar-trip-updates"))
    aioclient_mock.get(SZFV + "vehicle-positions.pb", content=b"<html>proxy error</html>")
    resp = await _call(hass, SZFV_REQ)
    assert resp["error"] == "rt_unavailable"


async def test_unknown_feed_is_no_feed_without_a_request(hass, aioclient_mock) -> None:
    await _setup(hass)
    resp = await _call(hass, {"feed": "kecskemet", "trips": [{"key": "a", "trip_id": "x"}]})
    assert resp == {"feed": "kecskemet", "trips": {}, "error": "rt_no_feed"}
    assert aioclient_mock.call_count == 0


async def test_mav_matches_by_train_number(hass, aioclient_mock, freezer) -> None:
    freezer.move_to(FROZEN)
    await _setup(hass)
    aioclient_mock.get(J + "1_198/trip-updates.pb", content=_pb("mav-trip-updates"))
    aioclient_mock.get(J + "1_198/vehicle-positions.pb", content=_pb("mav-vehicle-positions"))
    aioclient_mock.get(MAV_STATIC, content=(FIX / "mav-static.zip").read_bytes())
    # GYSEV down: MÁV still answers.
    aioclient_mock.get(J + "1_134/trip-updates.pb", status=503)
    aioclient_mock.get(J + "1_134/vehicle-positions.pb", status=503)
    aioclient_mock.get(GYSEV_STATIC, status=503)
    req = {"feed": "mav", "trips": [{"key": "ic", "train": "822", "stops": ["005501024", "005506189"], "from": 0, "to": 1}]}
    resp = await _call(hass, req)
    hit = resp["trips"]["ic"]
    assert (hit["trip_id"], hit["delay"], hit["dest_delay"]) == ("35700507", 0, 600)
    assert hit["vehicle"]["lat"] == pytest.approx(46.50523, abs=1e-5)
    # The static feed is asked again only after STATIC_INTERVAL.
    freezer.tick(120)
    await _call(hass, req)
    assert sum(1 for c in aioclient_mock.mock_calls if str(c[1]) == MAV_STATIC) == 1


async def test_a_failed_static_refresh_keeps_the_train_numbers(hass, aioclient_mock, freezer, monkeypatch) -> None:
    freezer.move_to(FROZEN)
    # Short enough for the fixtures' headers to stay fresh.
    monkeypatch.setattr(realtime, "STATIC_INTERVAL", 200)
    monkeypatch.setattr(realtime, "STATIC_FAIL_BACKOFF", 300)
    await _setup(hass)

    def mock(static_status: int) -> None:
        aioclient_mock.clear_requests()
        aioclient_mock.get(J + "1_198/trip-updates.pb", content=_pb("mav-trip-updates"))
        aioclient_mock.get(J + "1_198/vehicle-positions.pb", content=_pb("mav-vehicle-positions"))
        if static_status == 200:
            aioclient_mock.get(MAV_STATIC, content=(FIX / "mav-static.zip").read_bytes(), headers={"ETag": '"z1"'})
        else:
            aioclient_mock.get(MAV_STATIC, status=static_status)
        for path in ("1_134/trip-updates.pb", "1_134/vehicle-positions.pb"):
            aioclient_mock.get(J + path, status=503)
        aioclient_mock.get(GYSEV_STATIC, status=503)

    def static_calls() -> list:
        return [c for c in aioclient_mock.mock_calls if str(c[1]) == MAV_STATIC]

    req = {"feed": "mav", "trips": [{"key": "ic", "train": "822", "stops": ["005501024", "005506189"], "from": 0, "to": 1}]}
    mock(200)
    assert (await _call(hass, req))["trips"]["ic"]["dest_delay"] == 600
    # The periodic refresh fails: the index from before still matches the
    # live feeds, which are fine.
    mock(503)
    freezer.tick(realtime.STATIC_INTERVAL + 1)
    assert (await _call(hass, req))["trips"]["ic"]["dest_delay"] == 600
    assert len(static_calls()) == 1
    # Asked again after STATIC_FAIL_BACKOFF, not every minute, and
    # conditionally: the copy kept is the one the ETag names.
    freezer.tick(realtime.DEFAULT_INTERVAL + 1)
    assert (await _call(hass, req))["trips"]["ic"]["dest_delay"] == 600
    assert len(static_calls()) == 1
    mock(304)
    freezer.tick(realtime.STATIC_FAIL_BACKOFF)
    assert (await _call(hass, req))["trips"]["ic"]["dest_delay"] == 600
    (call,) = static_calls()
    assert call[3]["If-None-Match"] == '"z1"'


async def test_a_bad_static_body_does_not_take_the_kept_copys_validators(
    hass, aioclient_mock, freezer, monkeypatch, caplog
) -> None:
    """A 200 whose body does not parse leaves the copy from before, and with
    it the validators that name that copy: the retry is not answered 304 for
    the bad body, nor logged as answering again."""
    freezer.move_to(FROZEN)
    monkeypatch.setattr(realtime, "STATIC_INTERVAL", 200)
    monkeypatch.setattr(realtime, "STATIC_FAIL_BACKOFF", 300)
    await _setup(hass)

    def mock(static: bytes, etag: str) -> None:
        aioclient_mock.clear_requests()
        aioclient_mock.get(J + "1_198/trip-updates.pb", content=_pb("mav-trip-updates"))
        aioclient_mock.get(J + "1_198/vehicle-positions.pb", content=_pb("mav-vehicle-positions"))
        aioclient_mock.get(MAV_STATIC, content=static, headers={"ETag": etag, "Last-Modified": etag})
        for path in ("1_134/trip-updates.pb", "1_134/vehicle-positions.pb"):
            aioclient_mock.get(J + path, status=503)
        aioclient_mock.get(GYSEV_STATIC, status=503)

    req = {"feed": "mav", "trips": [{"key": "ic", "train": "822", "stops": ["005501024", "005506189"], "from": 0, "to": 1}]}
    mock((FIX / "mav-static.zip").read_bytes(), '"z1"')
    assert (await _call(hass, req))["trips"]["ic"]["dest_delay"] == 600
    mock(_corrupt_deflate(), '"z2"')
    freezer.tick(realtime.STATIC_INTERVAL + 1)
    assert (await _call(hass, req))["trips"]["ic"]["dest_delay"] == 600

    mock(_corrupt_deflate(), '"z2"')
    freezer.tick(realtime.STATIC_FAIL_BACKOFF + 1)
    caplog.clear()
    assert (await _call(hass, req))["trips"]["ic"]["dest_delay"] == 600
    (call,) = [c for c in aioclient_mock.mock_calls if str(c[1]) == MAV_STATIC]
    assert call[3]["If-None-Match"] == '"z1"' and call[3]["If-Modified-Since"] == '"z1"'
    assert not [r for r in caplog.records if "answers again" in r.getMessage()]


@pytest.mark.parametrize(
    "data",
    [
        {"feed": "Volan", "trips": []},
        {"feed": "volan", "trips": [{"key": "a"}] * (realtime.MAX_TRIPS + 1)},
        {"feed": "volan", "trips": [{"trip_id": "x"}]},
        {"feed": "volan", "trips": [{"key": "a", "stops": ["s"] * (realtime.MAX_STOPS + 1)}]},
        {"feed": "volan", "trips": [{"key": "a", "start": 9999}]},
        {"feed": "volan", "trips": [{"key": "a", "date": "2026-11-02"}]},
        {"feed": "volan", "trips": [{"key": "a", "train": "IC 822"}]},
        {"feed": "volan", "trips": [{"key": "a", "trip_id": "x" * 200}]},
        {"feed": "volan", "trips": [{"key": "a", "from": realtime.MAX_STOPS}]},
        {"feed": "volan", "trips": [{"key": "a", "repeat": [realtime.MAX_STOPS]}]},
        {"feed": "volan", "trips": [{"key": "a", "repeat": ["x"]}]},
        {"feed": "volan", "trips": [{"key": "a", "first": -1}]},
        {"feed": "volan", "trips": [{"key": "a", "calls": 0}]},
        # A YAML .inf: invalid, not an OverflowError out of the schema.
        {"feed": "volan", "trips": [{"key": "a", "start": float("inf")}]},
        {"feed": "volan", "trips": [{"key": "a", "from": float("inf")}]},
        {"feed": "volan", "trips": [{"key": "a", "to": float("-inf")}]},
        {"feed": "volan", "trips": [{"key": "a", "repeat": [float("inf")]}]},
    ],
)
async def test_service_validates_input(hass, aioclient_mock, data) -> None:
    await _setup(hass)
    with pytest.raises(vol.Invalid):
        await _call(hass, data)
    assert aioclient_mock.call_count == 0


async def test_service_refuses_while_the_entry_is_unloaded(hass, aioclient_mock) -> None:
    entry = await _setup(hass)
    assert await hass.config_entries.async_unload(entry.entry_id)
    with pytest.raises(ServiceValidationError) as err:
        await _call(hass, SZFV_REQ)
    assert err.value.translation_key == "not_loaded"
    assert aioclient_mock.call_count == 0


async def test_fetches_are_rate_limited(aioclient_mock, caplog) -> None:
    """A loop over every feed id must not become a stream of requests: on a
    stopped clock nothing refills past the burst. (The wall clock at NOW
    keeps the feeds fresh.)"""
    feeds = {
        f"f{i}": realtime.FeedConfig(
            f"f{i}", (realtime.Source(f"https://x.test/{i}/tu.pb", "", "", ""),), frozenset({"trip"}), 60, 60
        )
        for i in range(realtime.FETCH_BURST + 5)
    }
    for i in range(realtime.FETCH_BURST + 5):
        aioclient_mock.get(f"https://x.test/{i}/tu.pb", content=_pb("volan-trip-updates"))
    session = aioclient_mock.create_session(asyncio.get_running_loop())
    hub = realtime.RealtimeHub(session, feeds=feeds, monotonic=FakeClock().monotonic, wall=lambda: NOW)
    answers = [await hub.query(fid, []) for fid in feeds]
    await session.close()
    assert aioclient_mock.call_count == realtime.FETCH_BURST
    assert sum(1 for a in answers if a.get("error") == "rt_unavailable") == 5
    assert "rate limit" in caplog.text


async def test_a_feed_ages_by_the_hubs_wall_clock(aioclient_mock) -> None:
    """The copy a fetch interval keeps is no answer once its header is
    MAX_FEED_AGE old by the hub's own wall clock, without a new request."""
    url = "https://x.test/age/tu.pb"
    feeds = {"f": realtime.FeedConfig("f", (realtime.Source(url, "", "", ""),), frozenset({"trip"}), 60, 60)}
    aioclient_mock.get(url, content=_pb("volan-trip-updates"))
    session = aioclient_mock.create_session(asyncio.get_running_loop())
    wall = [NOW]
    hub = realtime.RealtimeHub(session, feeds=feeds, monotonic=FakeClock().monotonic, wall=lambda: wall[0])
    fresh = await hub.query("f", [])
    wall[0] = NOW + realtime.MAX_FEED_AGE + 3600
    stale = await hub.query("f", [])
    await session.close()
    assert "error" not in fresh and fresh["updated"]
    assert stale.get("error") == "rt_unavailable"
    assert aioclient_mock.call_count == 1


async def test_a_feed_no_card_asks_for_leaves_memory(aioclient_mock) -> None:
    """A decoded feed is dropped once no card has asked for it in
    IDLE_INTERVALS of its interval; the static train numbers (keep) stay."""
    a, b, static = "https://x.test/a/tu.pb", "https://x.test/b/tu.pb", "https://x.test/static.zip"
    feeds = {
        "a": realtime.FeedConfig("a", (realtime.Source(a, "", "", static),), frozenset({"trip", "train"}), 60, 60),
        "b": realtime.FeedConfig("b", (realtime.Source(b, "", "", ""),), frozenset({"trip"}), 60, 60),
    }
    aioclient_mock.get(a, content=_pb("volan-trip-updates"))
    aioclient_mock.get(b, content=_pb("volan-trip-updates"))
    aioclient_mock.get(static, content=(FIX / "mav-static.zip").read_bytes())
    session = aioclient_mock.create_session(asyncio.get_running_loop())
    clock = FakeClock()
    hub = realtime.RealtimeHub(session, feeds=feeds, monotonic=clock.monotonic, wall=lambda: NOW)
    await hub.query("a", [])
    for _ in range(realtime.IDLE_INTERVALS + 1):
        clock.now += 60
        await hub.query("b", [])
    assert hub._entries[a].data is None and not hub._entries[a].etag
    assert hub._entries[static].data and hub._entries[b].data is not None
    # Asked for again: fetched anew, unconditionally.
    calls = aioclient_mock.call_count
    resp = await hub.query("a", [{"key": "k", "trip_id": "hkir:hkir_3624_6-2"}])
    await session.close()
    assert aioclient_mock.call_count == calls + 1 and "k" in resp["trips"]


class Timers:
    """call_later for the hub: the pending timers, fired by the test."""

    def __init__(self) -> None:
        self.pending: list[list] = []

    def __call__(self, delay, action):
        timer = [delay, action, False]
        self.pending.append(timer)

        def cancel() -> None:
            timer[2] = True

        return cancel

    def fire(self) -> None:
        live = [t for t in self.pending if not t[2]]
        self.pending = []
        for _delay, action, _cancelled in live:
            action()


async def test_a_feed_leaves_memory_after_the_last_card_stops_asking(aioclient_mock) -> None:
    """Without any call after it (the dashboards closed), a timer drops the
    copy once it is idle, and goes quiet with nothing left to drop; the
    static train numbers (keep) stay. close() cancels the pending one."""
    tu, static = "https://x.test/a/tu.pb", "https://x.test/static.zip"
    feeds = {"a": realtime.FeedConfig("a", (realtime.Source(tu, "", "", static),), frozenset({"trip", "train"}), 60, 60)}
    aioclient_mock.get(tu, content=_pb("volan-trip-updates"))
    aioclient_mock.get(static, content=(FIX / "mav-static.zip").read_bytes())
    session = aioclient_mock.create_session(asyncio.get_running_loop())
    clock = FakeClock()
    timers = Timers()
    hub = realtime.RealtimeHub(
        session, feeds=feeds, monotonic=clock.monotonic, wall=lambda: NOW, call_later=timers
    )
    await hub.query("a", [])
    await session.close()
    ((delay, _action, _c),) = timers.pending
    assert delay == realtime.IDLE_INTERVALS * 60
    clock.now += delay - 1
    timers.fire()  # early (an ask moved it on): not yet idle, set again
    assert hub._entries[tu].data is not None and len(timers.pending) == 1
    clock.now += realtime.MIN_INTERVAL
    timers.fire()
    assert hub._entries[tu].data is None and hub._entries[static].data
    assert not timers.pending
    # A new copy sets a timer again, which close() cancels for good.
    hub._entries[tu].data, hub._entries[tu].asked = object(), clock.now
    hub._schedule_drop()
    hub.close()
    assert all(t[2] for t in timers.pending)
    hub._schedule_drop()
    assert len(timers.pending) == 1


def test_static_zip_member_cap(monkeypatch) -> None:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr("trips.txt", "trip_id,trip_short_name\n" + "1:1,SZ 1\n" * 100)
    monkeypatch.setattr(realtime, "MAX_STATIC_MEMBER", 50)
    with pytest.raises(ValueError):
        realtime.train_numbers_from_static(buf.getvalue(), "1:")


@pytest.mark.parametrize(
    ("header", "rows"),
    [("trip_id,trip_short_name" + "," * 200, 1), ("trip_id,trip_short_name", 21)],
    ids=["columns", "rows"],
)
def test_static_zip_cells_are_capped(monkeypatch, header: str, rows: int) -> None:
    """Both caps on trips.txt: a tiny zip can hold more cells than a thread
    reads in days."""
    monkeypatch.setattr(realtime, "MAX_TRIP_ROWS", 20)
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr("trips.txt", header + "\n" + "1:1,SZ 1\n" * rows)
    with pytest.raises(ValueError, match="columns|rows"):
        realtime.train_numbers_from_static(buf.getvalue(), "1:")


def _zip_with_method(method: int) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("trips.txt", "trip_id,trip_short_name\n" + "1:1,SZ 4510\n" * 50)
    data = bytearray(buf.getvalue())
    # Compression method in the central directory entry (offset 10).
    cd = data.rfind(b"PK\x01\x02")
    data[cd + 10 : cd + 12] = method.to_bytes(2, "little")
    return bytes(data)


def _corrupt_deflate() -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("trips.txt", "trip_id,trip_short_name\n" + "1:1,SZ 4510\n" * 50)
    data = bytearray(buf.getvalue())
    start = 30 + len("trips.txt")  # first local header, no extra field
    data[start : start + 8] = b"\xff" * 8
    return bytes(data)


@pytest.mark.parametrize(
    "data",
    [
        _corrupt_deflate(),
        _zip_with_method(9),  # deflate64: NotImplementedError
    ],
    ids=["corrupt-deflate", "deflate64"],
)
def test_unreadable_static_zip_is_a_value_error(data: bytes) -> None:
    with pytest.raises(ValueError, match="unreadable static GTFS"):
        realtime.train_numbers_from_static(data, "1:")


def test_static_csv_error_is_a_value_error() -> None:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr("trips.txt", "trip_id,trip_short_name\n1:1,\"" + "x" * 200_000 + "\"\n")
    with pytest.raises(ValueError, match="unreadable static GTFS"):
        realtime.train_numbers_from_static(buf.getvalue(), "1:")


async def test_unreadable_static_zip_is_an_outage_that_backs_off(hass, aioclient_mock, freezer) -> None:
    freezer.move_to(FROZEN)
    await _setup(hass)
    aioclient_mock.get(J + "1_198/trip-updates.pb", content=_pb("mav-trip-updates"))
    aioclient_mock.get(J + "1_198/vehicle-positions.pb", content=_pb("mav-vehicle-positions"))
    aioclient_mock.get(MAV_STATIC, content=_corrupt_deflate())
    aioclient_mock.get(J + "1_134/trip-updates.pb", status=503)
    aioclient_mock.get(J + "1_134/vehicle-positions.pb", status=503)
    aioclient_mock.get(GYSEV_STATIC, status=503)
    req = {"feed": "mav", "trips": [{"key": "ic", "train": "822", "stops": ["005501024", "005506189"], "from": 0, "to": 1}]}
    resp = await _call(hass, req)
    assert resp["feed"] == "mav"
    await _call(hass, req)
    assert sum(1 for c in aioclient_mock.mock_calls if str(c[1]) == MAV_STATIC) == 1


# ------------------------------------------------- the sources' alerts feeds


def _varint(n: int) -> bytes:
    out = b""
    while True:
        byte, n = n & 0x7F, n >> 7
        if n:
            out += bytes([byte | 0x80])
        else:
            return out + bytes([byte])


def _ld(num: int, payload: bytes | str) -> bytes:
    data = payload.encode() if isinstance(payload, str) else payload
    return _varint(num << 3 | 2) + _varint(len(data)) + data


def _alerts_pb(trip_id: str, text: str) -> bytes:
    """A FeedMessage with one Alert about one trip, its header in Hungarian."""
    alert = _ld(5, _ld(4, _ld(1, trip_id))) + _ld(10, _ld(1, _ld(1, text) + _ld(2, "hu")))
    return _ld(1, _ld(1, "2.0")) + _ld(2, _ld(1, "alert-1") + _ld(5, alert))


def test_the_shipped_table_names_the_sources_alerts_feeds() -> None:
    table = realtime.load_feed_table()
    assert table["volan-szekesfehervar"].sources[0].alerts == SZFV + "alerts.pb"
    assert any(src.alerts == J + "1_198/alerts.pb" for src in table["mav"].sources)
    assert table["oroshaza"].sources[0].alerts.endswith("/service_alerts.pb")
    # A source without one reads none.
    assert realtime.parse_feed_table(
        {"feeds": {"x": {"sources": [{"trip_updates": "https://a.example/t.pb"}], "match": ["trip"]}}}
    )["x"].sources[0].alerts == ""


def test_alerts_join_a_copy_of_the_trip_updates() -> None:
    src = realtime.Source("https://a.example/t.pb", "", "", "")
    tu = realtime.Feed()
    alert = object()
    (entry,) = realtime._with_alerts([(src, tu, None, None)], [[alert]])
    assert entry[1].alerts == [alert] and entry[1] is not tu and tu.alerts == []
    # Nothing to add (none, or the feed failed): the entry as it was.
    loaded = [(src, tu, None, None)]
    assert realtime._with_alerts(loaded, [[]]) == loaded
    assert realtime._with_alerts(loaded, [None]) == loaded
    # Both feeds down: the alerts alone.
    (entry,) = realtime._with_alerts([(src, None, None, None)], [[alert]])
    assert entry[1].alerts == [alert] and entry[2] is None


@pytest.mark.alerts_feeds
async def test_the_alerts_feed_adds_its_alerts_to_the_answer(hass, aioclient_mock, freezer) -> None:
    freezer.move_to(FROZEN)
    await _setup(hass)
    _mock_szfv(aioclient_mock)
    aioclient_mock.get(SZFV + "alerts.pb", content=_alerts_pb("hkir:hkir_H6112_607-1", "Pótlóbusz közlekedik"))
    resp = await _call(hass, SZFV_REQ)
    hit = resp["trips"]["a"]
    assert hit["delay"] == 190
    assert [a["header"] for a in hit["alerts"]] == [{"hu": "Pótlóbusz közlekedik"}]
    assert "partial" not in resp
    assert aioclient_mock.call_count == 3
    # Read at most every ALERTS_INTERVAL, not with the feeds' minute.
    freezer.tick(61)
    await _call(hass, SZFV_REQ)
    assert sum(1 for c in aioclient_mock.mock_calls if str(c[1]).endswith("alerts.pb")) == 1


@pytest.mark.alerts_feeds
async def test_a_failed_alerts_feed_makes_the_answer_partial(hass, aioclient_mock, freezer) -> None:
    freezer.move_to(FROZEN)
    await _setup(hass)
    _mock_szfv(aioclient_mock)
    aioclient_mock.get(SZFV + "alerts.pb", status=503)
    resp = await _call(hass, SZFV_REQ)
    assert resp["trips"]["a"]["delay"] == 190
    assert resp["partial"] is True


MOR_ALERTS = "https://helyi.morikozlekedes.hu/gtfs-rt/alerts.pb"
MOR_REQ = {
    "feed": "mor",
    "trips": [
        {"key": "a", "trip_id": "1_velegi_0750", "route": "1", "stops": ["M01", "M21"], "from": 0, "to": 1},
        {"key": "b", "trip_id": "1A_0810", "route": "1A", "stops": ["M21", "M01"], "from": 0, "to": 1},
    ],
}


def _mor_pb(*alerts: tuple[str, bytes], stamp: int) -> bytes:
    """Mór's alerts.pb: a header stamped when the file was last written, and
    per alert its id and its one informed entity."""
    out = _ld(1, _ld(1, "2.0") + b"\x18" + _varint(stamp))
    for name, informed in alerts:
        alert = _ld(5, informed) + _ld(10, _ld(1, _ld(1, name) + _ld(2, "hu")))
        out += _ld(2, _ld(1, name) + _ld(5, alert))
    return out


@pytest.mark.alerts_feeds
async def test_mor_has_alerts_alone_written_days_ago(hass, aioclient_mock, freezer) -> None:
    """No trip updates or positions, a header two days old, and a notice
    about the whole network naming its agency alone."""
    freezer.move_to(FROZEN)
    await _setup(hass)
    agency, line = ("network", _ld(1, "mhj")), ("line", _ld(1, "mhj") + _ld(2, "1A"))
    aioclient_mock.get(MOR_ALERTS, content=_mor_pb(agency, line, ("else", _ld(1, "xyz")), stamp=NOW - 2 * 86400))
    resp = await _call(hass, MOR_REQ)
    assert {k: [a["id"] for a in v["alerts"]] for k, v in resp["trips"].items()} == {
        "a": ["network"], "b": ["network", "line"],
    }
    assert all(v["alerts_only"] is True for v in resp["trips"].values())
    assert "partial" not in resp and "error" not in resp


@pytest.mark.alerts_feeds
async def test_mor_without_an_alert_is_no_outage(hass, aioclient_mock, freezer) -> None:
    freezer.move_to(FROZEN)
    await _setup(hass)
    aioclient_mock.get(MOR_ALERTS, content=_mor_pb(stamp=1))
    resp = await _call(hass, MOR_REQ)
    assert resp["trips"] == {} and "error" not in resp and "partial" not in resp


@pytest.mark.alerts_feeds
async def test_a_slow_alerts_feed_is_waited_for_when_it_is_all_there_is(hass, aioclient_mock, freezer, monkeypatch) -> None:
    """The short wait spares the trips' answer; Mór has none to spare."""
    freezer.move_to(FROZEN)
    await _setup(hass)
    monkeypatch.setattr(realtime, "ALERTS_WAIT", 0)
    aioclient_mock.get(MOR_ALERTS, content=_mor_pb(("network", _ld(1, "mhj")), stamp=1))
    resp = await _call(hass, MOR_REQ)
    assert [a["id"] for a in resp["trips"]["a"]["alerts"]] == ["network"] and "error" not in resp


@pytest.mark.alerts_feeds
async def test_mors_failed_alerts_feed_is_an_outage(hass, aioclient_mock, freezer) -> None:
    freezer.move_to(FROZEN)
    await _setup(hass)
    aioclient_mock.get(MOR_ALERTS, status=503)
    assert (await _call(hass, MOR_REQ))["error"] == "rt_unavailable"


def test_only_a_source_naming_its_agency_takes_alerts_about_it() -> None:
    data = _mor_pb(("network", _ld(1, "mhj")), stamp=1)
    assert realtime.decode_feed(data).alerts == []
    (alert,) = realtime.decode_feed(data, "", "mhj").alerts
    assert alert.concerns("any", "", [])
    # The agency's vehicles of one route type are not all of it.
    typed = _mor_pb(("typed", _ld(1, "mhj") + b"\x18\x03"), stamp=1)
    assert realtime.decode_feed(typed, "", "mhj").alerts == []
