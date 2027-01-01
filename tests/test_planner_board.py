"""The Volán, city and MÁV cards' departure boards from mavplusz.hu.

fixtures/realtime/planner_board.json holds real planner answers of
2026-12-06 ~14:10 CET to the module's own requests (each case's "wall" is
when its board was asked): Pécs, Árkád (three poles, found by their
coordinates) to Petőfi-akna (found by id), Miskolc, Népkert (index ids
miskolc:638643/4, the planner's mvkzrt:SP282/3) without a destination,
Székesfehérvár to Veszprém bus stations (Volán poles found by name, asked
as their stations) and Budapest-Keleti to Szolnok (MÁV codes).
"""
from __future__ import annotations

import asyncio
import copy
import json
import re
from pathlib import Path
from types import SimpleNamespace

import pytest
import voluptuous as vol
from pytest_homeassistant_custom_component.common import MockConfigEntry
from pytest_homeassistant_custom_component.test_util.aiohttp import AiohttpClientMockResponse

from homeassistant.setup import async_setup_component

import custom_components.hungarian_transport as integration
from custom_components.hungarian_transport import mavplusz, planner_board as pb
from custom_components.hungarian_transport.const import CONF_MAVPLUSZ, DOMAIN, SERVICE_PLANNER_BOARD
from custom_components.hungarian_transport.responses import (
    PLANNER_NO_FEED,
    PLANNER_NO_STOP,
    PLANNER_OFF,
    PLANNER_RATE_LIMITED,
    PLANNER_UNAVAILABLE,
)

from .test_cache import loop_errors
from .test_upstream import FakeClock

FIX = json.loads((Path(__file__).parent / "fixtures" / "realtime" / "planner_board.json").read_text(encoding="utf-8"))
CASES = FIX["cases"]


def _case(name: str) -> dict:
    return copy.deepcopy(CASES[name])


def _endpoints(case: dict) -> tuple[pb.Endpoint, pb.Endpoint | None]:
    return pb.endpoint(case["case"]["origin"]), pb.endpoint(case["case"].get("dest"))


class Planner:
    """A fake mavplusz.hu answering one fixture case: its stop lookup to a
    lookup (a request with e0… aliases), its board to a board, its order to
    a question of trips' calling order. Records every request body. down:
    every request fails with HTTP 502; order_down: a calling order's does."""

    def __init__(self, case: dict) -> None:
        self.case = case
        self.asked: list[dict] = []
        self.down = False
        self.order_down = False

    async def __call__(self, method, url, data):
        body = json.loads(data)
        self.asked.append(body)
        if self.down:
            return AiohttpClientMockResponse(method, url, status=502)
        if re.search(r"\be0[rsn]", body["query"]):
            return AiohttpClientMockResponse(method, url, json=copy.deepcopy(self.case["resolve"]))
        if "stoptimesForDate" in body["query"]:
            if self.order_down:
                return AiohttpClientMockResponse(method, url, status=502)
            return AiohttpClientMockResponse(method, url, json=copy.deepcopy(self.case["order"]))
        return AiohttpClientMockResponse(method, url, json=copy.deepcopy(self.case["board"]))


@pytest.fixture
async def make_departures(aioclient_mock):
    """make_departures(case, clock=None, **kwargs) -> (PlannerDepartures,
    Planner, clock), on a session closed after the test."""
    sessions = []

    def make(name: str, clock: FakeClock | None = None, **kwargs):
        case = _case(name)
        fake = Planner(case)
        aioclient_mock.post(mavplusz.URL, side_effect=fake)
        clock = clock or FakeClock()
        session = aioclient_mock.create_session(asyncio.get_running_loop())
        sessions.append(session)
        kwargs.setdefault("limiter", mavplusz.PlannerLimiter(monotonic=clock.monotonic))
        deps = pb.PlannerDepartures(session, monotonic=clock.monotonic, wall=lambda: case["wall"], **kwargs)
        return deps, fake, clock

    yield make
    for session in sessions:
        await session.close()


async def _query(deps: pb.PlannerDepartures, name: str, **kwargs) -> dict:
    case = CASES[name]["case"]
    origin, dest = pb.endpoint(case["origin"]), pb.endpoint(case.get("dest"))
    kwargs.setdefault("limit", case.get("limit", pb.DEFAULT_LIMIT))
    minutes = kwargs.pop("minutes", case.get("minutes", 60))
    return await deps.query(case["feed"], origin, dest, minutes, **kwargs)


# Feeds and names


def test_feeds_of_the_cards_operators() -> None:
    assert pb.planner_feed("volan") == "hkir"
    assert pb.planner_feed("volan-szekesfehervar") == "hkir"
    assert pb.planner_feed("volan-helykozi") == "hkir"
    assert pb.planner_feed("miskolc") == "mvkzrt"
    assert pb.planner_feed("veszprem") == "VBUSZ"
    assert pb.planner_feed("dkv") == "debrecen"
    assert pb.planner_feed("budapest-libego") == "BKK"
    assert pb.planner_feed("mav") == "1"
    assert pb.planner_feed("gysev") == "1"
    for gtfs_only in ("dombovar", "budaors", "kecskemet-kisvasut", "budapest-siklo", "szentendre-rev", ""):
        assert pb.planner_feed(gtfs_only) is None


def test_names_and_routes_as_text() -> None:
    assert pb.same_name("Pécs, Árkád", "Árkád")
    assert pb.same_name("Miskolc, Népkert", "Népkert")
    assert pb.same_name("Árkád", "Pécs, Árkád")
    assert not pb.same_name("Pécs, Árkád", "Árkád bevásárlóközpont")
    assert pb.route_name('<span class="MNR2007">&#542;</span> IR87') == "IR87"
    assert pb.route_name("44BA") == "44BA"
    assert pb.route_filter(["44ba", " ", "IR87"]) == frozenset({"44ba", "ir87"})


# What is asked: only the card's stops, window and row cap


def test_the_lookup_names_only_the_cards_stops() -> None:
    """Coordinates: a stopsByRadius around each of the card's points, no
    name search and no stop list; ids and coordinates as variables only."""
    origin, dest = _endpoints(CASES["pecs"])
    body = pb.build_resolve_query("pecs", [origin, dest])
    query, variables = body["query"], body["variables"]
    assert query.count("stopsByRadius(") == len(origin.points)
    assert f"radius: {pb.RESOLVE_RADIUS}" in query
    assert "stops(" not in query and "feeds" not in query and "routes" not in query
    # The destination has no coordinates: asked by its own id in the feed.
    assert variables["e1id0"] == "pecs:9201"
    assert sorted(v for k, v in variables.items() if k.startswith("e0la")) == sorted(p[0] for p in origin.points)
    assert "9201" not in query and "46.07" not in query
    # A Volán stop without coordinates: a name search of that one name.
    v_origin, _ = _endpoints(CASES["volan"])
    body = pb.build_resolve_query("hkir", [v_origin])
    assert body["query"].count("stops(name: $e0name)") == 1
    assert body["variables"] == {"e0name": "Székesfehérvár, autóbusz-állomás"}


def test_the_board_names_only_the_cards_stops_and_window() -> None:
    origin = ("hkir:hkir_665908",)
    dest = ("hkir:hkir_558455",)
    body = pb.build_board_query(origin, dest, 1_765_000_000, 90, 36)
    variables = body["variables"]
    stops = {k: v for k, v in variables.items() if re.fullmatch(r"[od]\d+", k)}
    assert stops == {"o0": "hkir:hkir_665908", "d0": "hkir:hkir_558455"}
    assert variables["start"] == 1_765_000_000
    assert variables["range"] == 90 * 60
    assert variables["n"] == 36
    assert variables["drange"] == (90 + pb.DEST_EXTRA_MIN) * 60
    assert variables["dn"] == 72
    query = body["query"]
    assert "hkir_" not in query
    for wide in ("feeds", "routes", "patterns", "vehicle", "stops {", "stopsByRadius", "trip(id"):
        assert wide not in query
    # The row cap bounds what a pattern answers; no destination, no d….
    body = pb.build_board_query(("pecs:1",), (), 0, 15, 500)
    assert body["variables"]["n"] == pb.MAX_LIMIT
    assert "d0" not in body["query"] and "drange" not in body["variables"]


async def test_a_card_asks_its_stops_once_and_its_board(make_departures) -> None:
    """Two requests for a card's first board (the lookup, the board), none
    for the next poll within BOARD_TTL, one (the board) after it; neither
    names a stop the card does not."""
    deps, fake, clock = make_departures("volan")
    answer = await _query(deps, "volan")
    assert len(answer["departures"]) == 2
    assert len(fake.asked) == 2
    lookup, board = fake.asked
    assert lookup["variables"] == {"e0name": "Székesfehérvár, autóbusz-állomás", "e1name": "Veszprém, autóbusz-állomás"}
    assert {k: v for k, v in board["variables"].items() if re.fullmatch(r"[od]\d+", k)} == {
        "o0": "hkir:hkir_665908", "d0": "hkir:hkir_558455"}
    assert board["variables"]["range"] == 90 * 60 and board["variables"]["n"] == 36
    await _query(deps, "volan")
    assert len(fake.asked) == 2
    clock.now += pb.BOARD_TTL + 1
    await _query(deps, "volan")
    assert len(fake.asked) == 3
    deps.close()


# Reading the answers


def test_stops_found_by_place_id_and_name() -> None:
    for name, prefix, want in (
        ("pecs", "pecs", [("pecs:27904", "pecs:27905", "pecs:27907"), ("pecs:9201",)]),
        ("miskolc", "mvkzrt", [("mvkzrt:SP282", "mvkzrt:SP283")]),
        # Every pole of a Volán bus station answers the station's board:
        # the station is asked once.
        ("volan", "hkir", [("hkir:hkir_665908",), ("hkir:hkir_558455",)]),
    ):
        case = CASES[name]
        origin, dest = _endpoints(case)
        eps = [origin] + ([dest] if dest else [])
        assert pb.parse_resolve(case["resolve"], prefix, eps) == want
        assert [list(ids) for ids in want] == case["ids"]


@pytest.mark.parametrize(("feed", "name", "around", "want"), [
    # Real lookups of 2026-12-27 (metres on foot from each of the card's
    # poles): the bus poles are named with a qualifier, one of them 98 m off.
    ("debrecen", "Honvéd utca", [
        [("ST1036", "Honvéd utca, busz", 33), ("ST1037", "Honvéd utca, busz", 129)],
        [("ST1037", "Honvéd utca, busz", 98)],
        [("ST1248", "Honvéd utca", 8), ("ST977", "Eötvös utca", 29)],
    ], {"ST1248", "ST1036", "ST1037"}),
    ("mvkzrt", "LÁEV (kisvasút)", [
        [("SP209", "LÁEV (kisvasút)", 0), ("SP548", "LÁEV VP", 133), ("SP514", "LÁEV", 133)],
        [("SP514", "LÁEV", 3), ("SP549", "LÁEV VP", 11), ("SP548", "LÁEV VP", 52), ("SP209", "LÁEV (kisvasút)", 136)],
        [("SP513", "LÁEV", 3), ("SP548", "LÁEV VP", 50)],
        [("SP548", "LÁEV VP", 1), ("SP514", "LÁEV", 48), ("SP209", "LÁEV (kisvasút)", 132)],
    ], {"SP209", "SP513", "SP514", "SP548", "SP549"}),
    ("debrecen", "Kálvin tér", [
        [("ST973", "Kálvin tér", 40), ("ST827", "Kálvin tér, busz", 73), ("ST974", "Kálvin tér", 68)],
        [("ST827", "Kálvin tér, busz", 1), ("ST973", "Kálvin tér", 95)],
    ], {"ST973", "ST974", "ST827"}),
    # Another stop near a pole the planner has elsewhere is not the card's.
    ("debrecen", "Szalók utca", [[("ST1308", "Tizedes utca", 24), ("ST1309", "Szalók utca", 109)]], {"ST1309"}),
    ("debrecen", "Vámospércsi út", [
        [("ST901", "Vámospércsi út", 3), ("ST897", "Vámospércsi út, forduló", 51)],
        [("ST901", "Vámospércsi út", 56), ("ST897", "Vámospércsi út, forduló", 58)],
    ], {"ST901"}),
    # No stop of the card's name or id at all: the planner lacks it.
    ("debrecen", "Honvéd utca", [[("ST977", "Eötvös utca", 3)]], set()),
    # A Volán stop's poles carry its id.
    ("hkir", "Kecel, posta", [
        [("hkir_1_1", "Kecel, posta", 0)], [("hkir_2_1", "Kecel, városháza", 5)],
    ], {"hkir_1_1"}),
])
def test_the_poles_of_a_stop_the_planner_names_otherwise(feed, name, around, want) -> None:
    town = {"debrecen": "Debrecen, ", "mvkzrt": "Miskolc, "}.get(feed, "")
    doc = {"data": {
        f"e0r{m}": {"edges": [
            {"node": {"distance": distance, "stop": {"gtfsId": f"{feed}:{gid}", "name": town + stop, "parentStation": None}}}
            for gid, stop, distance in stops
        ]}
        for m, stops in enumerate(around)
    }}
    ep = pb.Endpoint(("x:none",), tuple((47.0, 21.0 + m) for m in range(len(around))), name)
    own: list[set[str]] = [set()]
    assert set(pb.parse_resolve(doc, feed, [ep], own)[0]) == {f"{feed}:{gid}" for gid in want}
    # They are the card's own: their departures are at its origin (query).
    assert own[0] == {f"{feed}:{gid}" for gid in want}


def test_mav_board_rows() -> None:
    case = CASES["mav"]
    board = pb.parse_board(case["board"], *case["ids"])
    assert board.known
    rows = board.rows
    assert [r["train"].split(" ")[0] for r in rows] == ["746", "3316", "79", "3336", "568"]
    first = rows[0]
    assert first["trip_id"] == "1:36322592"
    assert first["platform"] == "3" and first["stop"] == "1:005510017_3"
    assert first["travel"] == 81 and first["arrival"] - first["sched"] == 81 * 60
    assert first["headsign"] == "Lőkösháza"
    assert first["train"] == "746 BÉKÉS InterCity"
    assert "<" not in first["route"]
    assert first["date"] == "20261206"
    # The TOKAJ InterCity reaches Szolnok by Debrecen: listed, with its ride.
    assert rows[-1]["travel"] == 294
    assert [r["dep"] for r in rows] == sorted(r["dep"] for r in rows)


def _icons_only(case: dict) -> dict:
    """The MÁV case as mavplusz.hu answers since the end of 2026: a route's
    short name only its line's icon, the line in the long name."""
    names = iter(("IC BÉKÉS", "G43", "S10", "Sz 5011"))
    for alias in case["board"]["data"].values():
        for call in alias["stoptimesWithoutPatterns"] or ():
            route = call["trip"].get("route")
            if route:
                route.update(shortName='<span class="MNR2007">&#474;</span>', longName=next(names, "IC TOKAJ"))
    return case


@pytest.mark.parametrize(
    ("name", "line"), [("S10", "S10"), ("G43", "G43"), ("IC TOKAJ", "IC"), ("Sz 5011", "Sz"), ("IC", "IC"), ("", "")]
)
def test_a_trains_line_is_its_routes_kind_or_number(name, line) -> None:
    assert pb.train_line(name) == line


async def test_a_mav_line_that_is_only_an_icon_is_read_from_the_long_name(make_departures) -> None:
    deps, fake, _clock = make_departures("mav")
    _icons_only(fake.case)
    lines = [r["route"] for r in (await _query(deps, "mav"))["departures"]]
    assert lines and all(lines) and {"IC", "S10"} <= set(lines)
    assert "longName" in fake.asked[-1]["query"]
    # The sensor's line filter finds them.
    only = (await _query(deps, "mav", routes=["s10"]))["departures"]
    assert [r["route"] for r in only] == ["S10"] * lines.count("S10")
    deps.close()


def test_volan_and_city_board_rows() -> None:
    volan = pb.parse_board(CASES["volan"]["board"], *CASES["volan"]["ids"]).rows
    assert [(r["route"], r["travel"], r["platform"]) for r in volan] == [("7315", 55, "12"), ("1626", 55, "12")]
    assert all(r["trip_id"].startswith("hkir:") for r in volan)
    pecs = pb.parse_board(CASES["pecs"]["board"], *CASES["pecs"]["ids"]).rows
    assert [(r["route"], r["travel"]) for r in pecs] == [("14", 31)]
    # Without a destination every departure, no ride time.
    miskolc = pb.parse_board(CASES["miskolc"]["board"], CASES["miskolc"]["ids"][0], ()).rows
    assert len(miskolc) == 13
    assert all(r["travel"] is None for r in miskolc)
    assert any(r["realtime"] and r["delay"] for r in miskolc)
    for row in miskolc:
        assert row["dep"] - row["sched"] == row["delay"]


def test_a_trip_not_reaching_the_destination_is_left_out() -> None:
    case = _case("mav")
    origin, dest = case["ids"]
    data = case["board"]["data"]
    gone = pb.parse_board(case["board"], origin, dest).rows[-1]["trip_id"]
    data["d0"]["stoptimesWithoutPatterns"] = [
        st for st in data["d0"]["stoptimesWithoutPatterns"] if st["trip"]["gtfsId"] != gone
    ]
    rows = pb.parse_board(case["board"], origin, dest).rows
    assert gone not in {r["trip_id"] for r in rows}
    assert len(rows) == 4


def test_a_ride_to_the_next_stop_within_one_minute() -> None:
    """Whole-minute times: 12:00 -> 12:00 is a ride when the line's other
    trips from that pole arrive a minute later; with none that does, the
    trip may have called at the destination first (its calling order is
    asked, below)."""

    def trip(tid: str, stop: str, headsign: str, dep: int, arr: int) -> tuple[dict, dict]:
        ref = {"gtfsId": f"pecs:{tid}", "route": {"shortName": "2"}}
        return (
            {"scheduledDeparture": dep, "serviceDay": 1_796_511_600, "headsign": headsign,
             "stop": {"gtfsId": stop}, "trip": ref},
            {"scheduledArrival": arr, "serviceDay": 1_796_511_600, "trip": ref},
        )

    def rows(*trips: tuple[dict, dict]) -> list[tuple[str, int]]:
        doc = {"data": {"o0": {"stoptimesWithoutPatterns": [t[0] for t in trips]},
                        "d0": {"stoptimesWithoutPatterns": [t[1] for t in trips]}}}
        return [(r["trip_id"], r["travel"]) for r in pb.parse_board(doc, ("pecs:1",), ("pecs:9",)).rows]

    there = trip("there", "pecs:1", "Kertváros", 43200, 43200)
    later = trip("later", "pecs:1", "Kertváros", 43800, 43860)
    back = trip("back", "pecs:2", "Főpályaudvar", 43200, 43200)
    round_trip = trip("round", "pecs:2", "Főpályaudvar", 44400, 46800)
    assert rows(there, later, back, round_trip) == [("pecs:there", 0), ("pecs:later", 1), ("pecs:round", 40)]
    assert rows(there, back) == []


def test_the_calling_order_of_two_calls_in_one_minute() -> None:
    def call(stop: str, at: int, station: str | None = None) -> dict:
        parent = {"gtfsId": station} if station else None
        return {"scheduledArrival": at, "scheduledDeparture": at, "stop": {"gtfsId": stop, "parentStation": parent}}

    def order(*calls: dict) -> bool | None:
        doc = {"data": {"t0": {"stoptimesForDate": list(calls)}}}
        return pb.parse_order(doc, ["pecs:1"], ("pecs:9", "pecs:CS7"))[0]

    assert order(call("pecs:1", 600), call("pecs:9", 600)) is True
    assert order(call("pecs:9", 600), call("pecs:1", 600)) is False
    # The destination asked as its station: a pole of it.
    assert order(call("pecs:1", 600), call("pecs:7", 600, "pecs:CS7")) is True
    # A loop line ending where it began: its last call is the one in the
    # destination's minute, whatever its first.
    assert order(call("pecs:1", 0), call("pecs:9", 600), call("pecs:1", 600)) is False
    # Not two calls in one minute, no trip, a trip the planner failed on.
    assert order(call("pecs:1", 600), call("pecs:9", 660)) is None
    failed = {"errors": [{"message": "no", "path": ["t1"]}], "data": {"t0": None, "t1": {}}}
    assert pb.parse_order(failed, ["pecs:1", "pecs:1"], ("pecs:9",)) == [None, None]
    with pytest.raises(ValueError):
        pb.parse_order({"errors": [{"message": "boom"}], "data": {}}, ["pecs:1"], ("pecs:9",))


def test_a_cancelled_departure_and_a_duplicate_train_are_left_out() -> None:
    case = _case("mav")
    times = case["board"]["data"]["o0"]["stoptimesWithoutPatterns"]
    rows = pb.parse_board(case["board"], *case["ids"]).rows

    def stop_time(trip_id: str) -> dict:
        return next(st for st in times if st["trip"]["gtfsId"] == trip_id)

    # A through coach's own trip: the same number at the same time.
    twin = copy.deepcopy(stop_time(rows[0]["trip_id"]))
    twin["trip"]["gtfsId"] = "1:twin"
    times.append(twin)
    calls = case["board"]["data"]["d0"]["stoptimesWithoutPatterns"]
    twin_call = copy.deepcopy(next(st for st in calls if st["trip"]["gtfsId"] == rows[0]["trip_id"]))
    twin_call["trip"]["gtfsId"] = "1:twin"
    calls.append(twin_call)
    stop_time(rows[1]["trip_id"])["realtimeState"] = "CANCELED"
    rows = pb.parse_board(case["board"], *case["ids"]).rows
    assert [r["train"].split(" ")[0] for r in rows] == ["746", "79", "3336", "568"]


def test_an_international_trains_coach_groups_are_one_train() -> None:
    """Budapest-Keleti 20:30 and Kelenföld 14:55 on 2026-12-27: each coach
    group is a trip with a number of its own. ELVIRA lists 462 and 146."""
    case = _case("mav")
    one = copy.deepcopy(case["board"]["data"]["o0"]["stoptimesWithoutPatterns"][0])

    def trains(*names: str, platform: str | None = None) -> list[str]:
        times = []
        for n, name in enumerate(names):
            st = copy.deepcopy(one)
            st["trip"].update(gtfsId=f"1:{n}", tripShortName=name)
            st["stop"]["gtfsId"] = f"1:005510017_{platform or n}"
            times.append(st)
        doc = {"data": {"o0": {"stoptimesWithoutPatterns": times}}}
        return sorted(r["train"].split(" ")[0] for r in pb.parse_board(doc, ("1:005510017",), ()).rows)

    kalman = ("40462 KÁLMÁN IMRE EuroNight", "462 KÁLMÁN IMRE EuroNight", "50462 KÁLMÁN IMRE EuroNight")
    assert trains(*kalman, platform="7") == ["462"]
    assert trains("687 SZAMOS EuroCity", "146 TISZA - SZAMOS EuroCity", platform="15") == ["146"]
    # Other platforms, other names or none: trains of their own.
    assert trains(*kalman) == ["40462", "462", "50462"]
    assert trains("146 TISZA - SZAMOS EuroCity", "905 BAKONY gyorsvonat", platform="7") == ["146", "905"]
    assert trains("3316 személyvonat", "3336 személyvonat", "79 railjet xpress", platform="7") == ["3316", "3336", "79"]


def test_the_live_part_of_a_train_gives_it_its_times() -> None:
    """RUTHENIA at Záhony: only the coach group 40749 had live data, and the
    train was listed on time under 7. So with a twin of the very number."""
    case = _case("mav")
    one = case["board"]["data"]["o0"]["stoptimesWithoutPatterns"][0]
    leaves, day = one["scheduledDeparture"], one["serviceDay"]

    def row(*groups: tuple[str, int | None]) -> dict:
        times, calls = [], []
        for n, (name, late) in enumerate(groups):
            st = copy.deepcopy(one)
            st["trip"].update(gtfsId=f"1:{n}", tripShortName=name)
            st["stop"]["gtfsId"] = "1:005514175_1"
            st.update(realtime=late is not None, realtimeDeparture=leaves + (late or 0), realtimeState="SCHEDULED")
            times.append(st)
            calls.append({"scheduledArrival": leaves + 3600, "serviceDay": day, "trip": st["trip"]})
        data = {"o0": {"stoptimesWithoutPatterns": times}, "d0": {"stoptimesWithoutPatterns": calls}}
        (only,) = pb.parse_board({"data": data}, ("1:005514175",), ("1:005510017",)).rows
        return only

    for groups in (
        (("7 RUTHENIA EuroCity", None), ("40749 RUTHENIA EuroCity", 1200)),
        (("40749 RUTHENIA EuroCity", 1200), ("7 RUTHENIA EuroCity", None)),
        (("7 RUTHENIA EuroCity", None), ("7 RUTHENIA EuroCity", 1200)),
    ):
        got = row(*groups)
        assert got["train"].startswith("7 "), groups
        assert (got["dep"] - got["sched"], got["delay"], got["realtime"]) == (1200, 1200, True)
        assert (got["sched"], got["arrival"], got["travel"]) == (day + leaves, day + leaves + 3600, 60)
    # Live data of its own is not replaced.
    assert row(("7 RUTHENIA EuroCity", 60), ("40749 RUTHENIA EuroCity", 1200))["delay"] == 60


def test_two_trains_of_one_name_without_a_platform() -> None:
    """Zalaszentiván 16:00 on 2026-12-27 and Szolnok 13:08 the day after:
    without a platform the planner's stop is the whole station, where the
    GÖCSEJ trains of both directions meet. One headsign, one arrival at the
    destination or two even numbers still tell a train's coach groups."""
    case = _case("mav")
    one = copy.deepcopy(case["board"]["data"]["o0"]["stoptimesWithoutPatterns"][0])
    leaves = one["scheduledDeparture"]

    def trains(*groups: tuple[str, str, int], dest: bool = False) -> list[str]:
        times, calls = [], []
        for n, (name, headsign, ride) in enumerate(groups):
            st = copy.deepcopy(one)
            st["trip"].update(gtfsId=f"1:{n}", tripShortName=name, tripHeadsign=headsign)
            st["headsign"] = headsign
            st["stop"].update(gtfsId="1:005505371_0", platformCode=None)
            times.append(st)
            calls.append({"scheduledArrival": leaves + ride, "serviceDay": st["serviceDay"], "trip": st["trip"]})
        data = {"o0": {"stoptimesWithoutPatterns": times}}
        if dest:
            data["d0"] = {"stoptimesWithoutPatterns": calls}
        rows = pb.parse_board({"data": data}, ("1:005505371",), ("1:005501289",) if dest else ()).rows
        return sorted(r["train"].split(" ")[0] for r in rows)

    gocsej = ("964 GÖCSEJ InterCity", "Zalaegerszeg", 600), ("953 GÖCSEJ InterCity", "Budapest-Déli", 9000)
    assert trains(*gocsej) == ["953", "964"]
    szamos = ("687 SZAMOS EuroCity", "Wien Westbf", 5400), ("146 TISZA - SZAMOS EuroCity", "Wien Westbf", 5400)
    assert trains(*szamos) == ["146"]
    kalman = ("40462 KÁLMÁN IMRE EuroNight", "Zürich HB", 5400), ("462 KÁLMÁN IMRE EuroNight", "Salzburg Hbf", 5400)
    assert trains(*kalman, dest=True) == ["462"]
    assert trains(*kalman) == ["462"]
    # Hatvan 07:10 on 2026-12-28, listed twice.
    hernad = ("182 HERNÁD - ZEMPLÉN InterCity", "Kosice", 5400), ("520 HERNÁD - ZEMPLÉN InterCity", "Sátoraljaújhely", 5400)
    assert trains(*hernad) == ["182"]
    # The other direction's train beside both groups of this one.
    assert trains(*hernad, ("529 ZEMPLÉN InterCity", "Budapest-Keleti", 5400)) == ["182", "529"]


def test_two_trips_of_a_city_line_in_one_minute_are_both_listed() -> None:
    """Miskolc's tripShortName is the line's number, not the trip's: line 34
    both ways from Népkert's two poles in one minute is two departures."""
    case = _case("miskolc")
    times = case["board"]["data"]["o0"]["stoptimesWithoutPatterns"]
    one = copy.deepcopy(next(st for st in times if st["trip"]["tripShortName"] == "34"))
    other = copy.deepcopy(one)
    one["trip"]["gtfsId"], one["stop"]["gtfsId"], one["headsign"] = "mvkzrt:A", "mvkzrt:SP282", "Avas kilátó"
    other["trip"]["gtfsId"], other["stop"]["gtfsId"], other["headsign"] = "mvkzrt:B", "mvkzrt:SP283", "Bodótető"
    doc = {"data": {"o0": {"stoptimesWithoutPatterns": [one]}, "o1": {"stoptimesWithoutPatterns": [other]}}}
    rows = pb.parse_board(doc, case["ids"][0], ()).rows
    assert [(r["trip_id"], r["headsign"]) for r in rows] == [("mvkzrt:A", "Avas kilátó"), ("mvkzrt:B", "Bodótető")]


def test_a_run_listed_three_times_is_one_departure() -> None:
    """Miskolc's line 14 (2026-12-27): three trips a departure, alike but for
    the id's suffix. The live one is the bus, wherever it is in the answer."""
    case = _case("miskolc")
    one = copy.deepcopy(case["board"]["data"]["o0"]["stoptimesWithoutPatterns"][0])

    def rows(*trips: tuple[str, int | None], reach: bool = False) -> list[tuple[str, int]]:
        times, calls = [], []
        for trip_id, delay in trips:
            st = copy.deepcopy(one)
            st["trip"]["gtfsId"] = trip_id
            st.update(realtime=delay is not None, realtimeState="SCHEDULED" if delay is None else "UPDATED",
                      realtimeDeparture=st["scheduledDeparture"] + (delay or 0))
            times.append(st)
            calls.append({"scheduledArrival": st["scheduledDeparture"] + 600, "serviceDay": st["serviceDay"],
                          "trip": {"gtfsId": trip_id}})
        doc = {"data": {"o0": {"stoptimesWithoutPatterns": times}, "d0": {"stoptimesWithoutPatterns": calls}}}
        board = pb.parse_board(doc, ("mvkzrt:SP374",), ("mvkzrt:SP1",) if reach else ())
        return [(r["trip_id"], r["delay"]) for r in board.rows]

    awd, b2f, b9p = (f"mvkzrt:10949_644_115000_{suffix}" for suffix in ("AWD", "B2F", "B9P"))
    for reach in (False, True):
        assert rows((awd, None), (b2f, None), (b9p, None), reach=reach) == [(awd, 0)]
        assert rows((awd, None), (b2f, None), (b9p, 62), reach=reach) == [(b9p, 62)]
        assert rows((awd, 62), (b2f, None), (b9p, None), reach=reach) == [(awd, 62)]
    # Two runs of the line in one minute, from one pole to one terminus, are
    # two buses, and so are two live trips; ids of another form say nothing.
    other = "mvkzrt:10949_645_115000_AWD"
    assert rows((awd, None), (other, None)) == [(awd, 0), (other, 0)]
    assert rows((awd, 62), (b2f, 0)) == [(b2f, 0), (awd, 62)]
    assert len(rows(("hkir:hkir_H2611_1101-1", None), ("hkir:hkir_H2611_1103-1", None))) == 2


def test_an_answer_of_the_wrong_shape_is_a_value_error() -> None:
    with pytest.raises(ValueError):
        pb.parse_board({"data": {"o0": []}}, ("x:1",), ())
    with pytest.raises(ValueError):
        pb.parse_board({"errors": [{"message": "boom"}], "data": {}}, ("x:1",), ())
    # An error naming a stop: that stop is unknown, and among the failed.
    error = {"message": "no", "path": ["o0"]}
    for errors in ([error], error):
        board = pb.parse_board({"errors": errors, "data": {"o0": {}}}, ("x:1",), ())
        assert board == pb.Board((), False, failed=("o0",))


# The service's answers


async def test_row_cap_and_route_filter(make_departures) -> None:
    deps, fake, _clock = make_departures("miskolc")
    answer = await _query(deps, "miskolc", limit=5)
    assert len(answer["departures"]) == 5
    assert fake.asked[-1]["variables"]["n"] == 5
    answer = await _query(deps, "miskolc", limit=5, routes=["20"])
    assert answer["departures"] and {r["route"] for r in answer["departures"]} == {"20"}
    deps.close()


async def test_a_filtered_line_after_a_busy_stops_first_departures(make_departures) -> None:
    """The route filter reads the whole answer: a line leaving after 300
    departures of others is listed."""
    deps, fake, _clock = make_departures("miskolc")
    node = fake.case["board"]["data"]["o0"]
    one = copy.deepcopy(node["stoptimesWithoutPatterns"][0])
    first = one["scheduledDeparture"]
    node["stoptimesWithoutPatterns"] = []
    for i in range(301):
        st = copy.deepcopy(one)
        st["trip"]["gtfsId"] = f"mvkzrt:{i}"
        st["trip"]["route"]["shortName"] = "20" if i < 300 else "8001"
        st["scheduledDeparture"] = st["realtimeDeparture"] = first + 60 * i
        node["stoptimesWithoutPatterns"].append(st)
    answer = await _query(deps, "miskolc", limit=10, routes=["8001"])
    assert [r["trip_id"] for r in answer["departures"]] == ["mvkzrt:300"]
    deps.close()


def _station(case: dict, lines: int, every: int) -> None:
    """case (Miskolc's) with its two poles at one station of `lines` poles,
    a line at each every `every` minutes for three hours: the card's own
    are mvkzrt:SP282 and :SP283, the others named otherwise."""
    for edge in [e for alias in case["resolve"]["data"].values() for e in alias["edges"]]:
        edge["node"]["stop"]["parentStation"] = {"gtfsId": "mvkzrt:CS1"}
    one = copy.deepcopy(case["board"]["data"]["o0"]["stoptimesWithoutPatterns"][0])
    first = case["wall"] - one["serviceDay"]
    times = []
    for minute in range(0, 180, every):
        for n in range(lines):
            st = copy.deepcopy(one)
            st["trip"]["gtfsId"], st["trip"]["route"]["shortName"] = f"mvkzrt:{n}_{minute}", str(n)
            st["stop"]["gtfsId"] = f"mvkzrt:SP{282 + n}"
            st["scheduledDeparture"] = st["realtimeDeparture"] = first + 60 * minute + n
            times.append(st)
    case["board"] = {"data": {"o0": {"gtfsId": "mvkzrt:CS1", "stoptimesWithoutPatterns": times}}}


async def test_the_row_cap_keeps_the_cards_own_poles_of_a_station(make_departures) -> None:
    """The planner answers a pole's whole station, and the card leaves out
    its other poles' departures: those give way first, so the card's own
    are listed over its whole window."""
    deps, fake, _clock = make_departures("miskolc")
    _station(fake.case, lines=8, every=10)
    answer = await _query(deps, "miskolc", limit=40)
    assert fake.asked[-1]["variables"]["o0"] == "mvkzrt:CS1" and "o1" not in fake.asked[-1]["variables"]
    rows = answer["departures"]
    assert len(rows) == 40
    own = [r for r in rows if r.get("at_origin")]
    assert {r["stop"] for r in own} == {"mvkzrt:SP282", "mvkzrt:SP283"}
    assert len(own) == 2 * 18
    assert [r["dep"] for r in rows] == sorted(r["dep"] for r in rows)
    # More of its own than the cap: the earliest of them, and no other.
    rows = (await _query(deps, "miskolc", limit=20))["departures"]
    assert len(rows) == 20 and all(r.get("at_origin") for r in rows)
    assert rows == own[:20]
    deps.close()


def _next_stop(case: dict) -> None:
    """case (Pécs's) with six trips of line 2 to the destination and six of
    line 2 from it, each arriving in the minute it leaves, and one of line 7
    riding there in a minute; "order" the calls of the first trip each way."""
    origin, dest = case["ids"]
    one = copy.deepcopy(case["board"]["data"]["o0"]["stoptimesWithoutPatterns"][0])
    day, first = one["serviceDay"], (case["wall"] - one["serviceDay"]) // 60 * 60 + 60
    leaves, arrives = [], []

    def add(trip: str, route: str, pole: str, headsign: str, dep: int, ride: int) -> None:
        st = copy.deepcopy(one)
        st["trip"].update(gtfsId=trip, route={"shortName": route})
        st.update(scheduledDeparture=dep, realtimeDeparture=dep, headsign=headsign, stop={"gtfsId": pole})
        leaves.append(st)
        arrives.append({"scheduledArrival": dep + ride, "serviceDay": day, "trip": {"gtfsId": trip}})

    for n in range(6):
        add(f"pecs:there{n}", "2", origin[0], "Kertváros", first + 300 * n, 0)
        add(f"pecs:back{n}", "2", origin[1], "Főpályaudvar", first + 300 * n + 60, 0)
    add("pecs:seven", "7", origin[0], "Uránváros", first + 120, 60)
    data = {k: {"gtfsId": "x", "stoptimesWithoutPatterns": []} for k in case["board"]["data"]}
    data["o0"]["stoptimesWithoutPatterns"], data["d0"]["stoptimesWithoutPatterns"] = leaves, arrives
    case["board"] = {"data": data}

    def calls(dep: int, *stops: str) -> dict:
        return {"stoptimesForDate": [
            {"scheduledArrival": dep, "scheduledDeparture": dep, "stop": {"gtfsId": s, "parentStation": None}}
            for s in stops
        ]}

    case["order"] = {"data": {"t0": calls(first, origin[0], dest[0]), "t1": calls(first + 60, dest[0], origin[1])}}


THERE = [f"pecs:there{n}" for n in range(6)]


def _trips(answer: dict) -> list[str]:
    assert "error" not in answer
    return [r["trip_id"] for r in answer["departures"]]


async def test_a_line_whose_every_trip_rides_to_the_next_stop_within_a_minute(make_departures) -> None:
    """No trip of the line tells which of two calls in one minute is first:
    one trip each way is asked for its calls, once for hours."""
    deps, fake, clock = make_departures("pecs")
    _next_stop(fake.case)
    assert sorted(_trips(await _query(deps, "pecs"))) == ["pecs:seven", *THERE]
    asked = len(fake.asked)
    order = fake.asked[-1]
    assert order["variables"]["t0"] == "pecs:there0" and order["variables"]["t1"] == "pecs:back0"
    assert "t2" not in order["variables"] and "there0" not in order["query"]
    # The next boards ask no order again.
    for _ in range(3):
        clock.now += pb.BOARD_TTL + 1
        rows = (await _query(deps, "pecs"))["departures"]
        assert [r["travel"] for r in rows if r["trip_id"] in THERE] == [0] * 6
        assert [r["dep"] for r in rows] == sorted(r["dep"] for r in rows)
    assert len(fake.asked) == asked + 3
    clock.now += pb.RESOLVE_TTL
    # An answer known before holds while the planner does not tell again.
    fake.order_down = True
    assert sorted(_trips(await _query(deps, "pecs"))) == ["pecs:seven", *THERE]
    deps.close()


async def test_a_loop_line_calling_at_the_next_stop_again_later(make_departures) -> None:
    """Székesfehérvár's line 16 calls at the next stop in the minute it
    leaves and 79 minutes later again: the ride is the short one. The other
    way round, the destination called just before, it is the long one."""
    deps, fake, clock = make_departures("pecs")
    _next_stop(fake.case)
    calls = fake.case["board"]["data"]["d0"]["stoptimesWithoutPatterns"]
    for call in [c for c in calls if c["trip"]["gtfsId"] != "pecs:seven"]:
        calls.append({**call, "scheduledArrival": call["scheduledArrival"] + 79 * 60})

    async def rides() -> dict[str, set[int]]:
        rows = (await _query(deps, "pecs"))["departures"]
        assert all(r["arrival"] - r["sched"] == 60 * r["travel"] and "later" not in r for r in rows)
        assert len(rows) == 13
        return {way: {r["travel"] for r in rows if r["trip_id"].startswith(f"pecs:{way}")} for way in ("there", "back")}

    # Until the planner told the order, the call that is surely after.
    fake.order_down = True
    assert await rides() == {"there": {79}, "back": {79}}
    fake.order_down = False
    clock.now += pb.REQUEST_FAIL_TTL
    assert await rides() == {"there": {0}, "back": {79}}
    asked = len(fake.asked)
    clock.now += pb.BOARD_TTL + 1
    assert await rides() == {"there": {0}, "back": {79}}
    assert len(fake.asked) == asked + 1
    deps.close()


async def test_a_calling_order_without_an_answer_leaves_the_rest_of_the_board(make_departures) -> None:
    deps, fake, clock = make_departures("pecs")
    _next_stop(fake.case)
    fake.order_down = True
    assert _trips(await _query(deps, "pecs")) == ["pecs:seven"]
    asked = len(fake.asked)
    # No backoff for the boards, and no order asked again before its time.
    fake.order_down = False
    clock.now += pb.BOARD_TTL + 1
    assert _trips(await _query(deps, "pecs")) == ["pecs:seven"]
    assert len(fake.asked) == asked + 1
    clock.now += pb.REQUEST_FAIL_TTL
    assert sorted(_trips(await _query(deps, "pecs"))) == ["pecs:seven", *THERE]
    deps.close()


async def test_a_calling_order_over_the_boards_share_is_asked_with_the_next_board(make_departures) -> None:
    clock = FakeClock(stopped=True)
    limiter = mavplusz.PlannerLimiter(monotonic=clock.monotonic, board_rate=0.1, board_burst=2)
    deps, fake, _clock = make_departures("pecs", clock=clock, limiter=limiter)
    _next_stop(fake.case)
    assert _trips(await _query(deps, "pecs")) == ["pecs:seven"]
    assert len(fake.asked) == 2
    clock.now += pb.BOARD_TTL + 1
    assert sorted(_trips(await _query(deps, "pecs"))) == ["pecs:seven", *THERE]
    deps.close()


async def test_departures_gone_are_not_answered(make_departures) -> None:
    case = CASES["miskolc"]
    deps, _fake, _clock = make_departures("miskolc")
    deps._wall = lambda: case["wall"] + 3600
    answer = await _query(deps, "miskolc")
    assert answer["departures"] == []
    assert "error" not in answer
    deps.close()


async def test_an_operator_not_in_the_planner_asks_nothing(make_departures) -> None:
    deps, fake, _clock = make_departures("pecs")
    answer = await deps.query("dombovar", pb.Endpoint(("dombovar:1",)), None, 60)
    assert answer == {"feed": "dombovar", "departures": [], "error": PLANNER_NO_FEED,
                      "detail": answer["detail"]}
    assert fake.asked == []
    deps.close()


async def test_a_stop_the_planner_lacks(make_departures) -> None:
    deps, fake, clock = make_departures("pecs")
    fake.case["resolve"] = {"data": {k: {"edges": []} if "r" in k else None
                                     for k in fake.case["resolve"]["data"]}}
    answer = await _query(deps, "pecs")
    assert answer["error"] == PLANNER_NO_STOP
    asked = len(fake.asked)
    # Not looked up again on every poll.
    clock.now += pb.BOARD_TTL * 4
    assert (await _query(deps, "pecs"))["error"] == PLANNER_NO_STOP
    assert len(fake.asked) == asked
    clock.now += pb.UNRESOLVED_TTL
    await _query(deps, "pecs")
    assert len(fake.asked) > asked
    deps.close()


async def test_a_stop_the_planner_had_is_soon_asked_about_again(make_departures) -> None:
    """A planner reloading its timetable knows no stop for a minute or two:
    not "no such stop" for UNRESOLVED_TTL."""
    deps, fake, clock = make_departures("volan")
    assert (await _query(deps, "volan"))["departures"]
    lookup, known = fake.case["resolve"], fake.case["board"]["data"]["o0"]
    fake.case["board"]["data"]["o0"] = None
    fake.case["resolve"] = {"data": {"e0n": []}}
    for _ in range(2):
        clock.now += pb.BOARD_TTL + 1
        assert (await _query(deps, "volan"))["error"] == PLANNER_NO_STOP
    asked = len(fake.asked)
    clock.now += pb.BOARD_TTL + 1
    assert (await _query(deps, "volan"))["error"] == PLANNER_NO_STOP
    assert len(fake.asked) == asked
    fake.case["board"]["data"]["o0"] = known
    fake.case["resolve"] = {"data": {"e0n": lookup["data"]["e0n"]}}
    clock.now += pb.LOST_TTL
    assert (await _query(deps, "volan"))["departures"]
    # Gone for longer than UNRESOLVED_TTL: as a stop it never had.
    key = next(k for k in deps._lost if k[1].name.startswith("Székesfehérvár"))
    assert deps._resolve_ttl(key, False, clock.now) == pb.LOST_TTL
    assert deps._resolve_ttl(key, False, clock.now + pb.UNRESOLVED_TTL) == pb.UNRESOLVED_TTL
    deps.close()


async def test_a_trip_the_planner_did_not_have_is_asked_again(make_departures, monkeypatch) -> None:
    """Its shape is kept for hours, that there is none for NO_TRIP_TTL."""
    deps, _fake, clock = make_departures("volan")
    stop = {"stop": {"gtfsId": "1:2", "name": "A", "lat": 47.0, "lon": 19.0}}
    trip = {"tripGeometry": {"points": "_p~iF~ps|U", "length": 1}, "stoptimesForDate": [stop]}
    answers, asked = [None, trip], []

    async def post(body, parse, *_args, **_kwargs):
        asked.append(body)
        return parse({"data": {"trip": answers.pop(0)}})

    monkeypatch.setattr(deps, "_post", post)
    found = []
    for wait in (0, pb.NO_TRIP_TTL - 1, 1, pb.NO_TRIP_TTL):
        clock.now += wait
        found.append(len((await deps.trip_shape("1:12345", "20261212")).get("stops") or []))
    assert found == [0, 0, 1, 1] and len(asked) == 2
    deps.close()


async def test_a_destination_the_planner_no_longer_has(make_departures) -> None:
    """No board of the destination's stops: planner_no_stop, not an empty
    board, and the destination is looked up again."""
    deps, fake, clock = make_departures("volan")
    assert (await _query(deps, "volan"))["departures"]
    known = fake.case["board"]["data"]["d0"]
    fake.case["board"]["data"]["d0"] = None
    clock.now += pb.BOARD_TTL + 1
    answer = await _query(deps, "volan")
    assert answer["error"] == PLANNER_NO_STOP and "destination" in answer["detail"]
    assert answer["departures"] == []
    fake.case["board"]["data"]["d0"] = known
    # The fake answers the destination's lookup alone now.
    fake.case["resolve"] = {"data": {"e0n": fake.case["resolve"]["data"]["e1n"]}}
    clock.now += pb.BOARD_TTL + 1
    asked = len(fake.asked)
    answer = await _query(deps, "volan")
    assert answer["departures"] and "error" not in answer
    assert fake.asked[asked]["variables"] == {"e0name": "Veszprém, autóbusz-állomás"}
    assert len(fake.asked) == asked + 2
    # A destination no trip calls at is a stop all the same: an empty board.
    fake.case["board"]["data"]["d0"] = {"gtfsId": "hkir:hkir_558455", "stoptimesWithoutPatterns": []}
    clock.now += pb.BOARD_TTL + 1
    answer = await _query(deps, "volan")
    assert answer["departures"] == [] and "error" not in answer
    deps.close()


@pytest.mark.parametrize(("name", "alias", "which"), [
    ("volan", "o0", "origin"),
    ("volan", "d0", "destination"),
    # One of a stop's two poles: the other's departures are not the board.
    ("miskolc", "o0", "origin"),
    ("miskolc", "o1", "origin"),
])
async def test_an_error_in_place_of_a_stop_is_not_a_missing_stop(make_departures, name, alias, which) -> None:
    """The planner failed on the stop's part of the answer: unavailable for
    now (a sensor keeps its departures, a card asks at its next poll), and
    the stop is not looked up again."""
    deps, fake, clock = make_departures(name)
    assert (await _query(deps, name))["departures"]
    board = fake.case["board"]
    fake.case["board"] = {"data": {**board["data"], alias: None}, "errors": [{"message": "timeout", "path": [alias]}]}
    clock.now += pb.BOARD_TTL + 1
    answer = await _query(deps, name)
    assert answer["error"] == PLANNER_UNAVAILABLE and which in answer["detail"]
    assert answer["departures"] == []
    fake.case["board"] = board
    clock.now += pb.BOARD_TTL + 1
    asked = len(fake.asked)
    assert (await _query(deps, name))["departures"]
    assert len(fake.asked) == asked + 1
    deps.close()


async def test_a_lookup_with_a_failed_alias_is_not_kept_for_hours(make_departures) -> None:
    """A GraphQL error on one of a stop's poles: the poles found are used,
    and the stop is looked up again after REQUEST_FAIL_TTL."""
    deps, fake, clock = make_departures("miskolc")
    whole = fake.case["resolve"]
    failed = copy.deepcopy(whole)
    # Only the lookup around the second point answers, with that pole alone.
    failed["data"]["e0r0"] = None
    failed["data"]["e0r1"]["edges"] = [
        e for e in failed["data"]["e0r1"]["edges"] if e["node"]["stop"]["gtfsId"] == "mvkzrt:SP283"
    ]
    failed["errors"] = [{"message": "timeout", "path": ["e0r0"]}]
    fake.case["resolve"] = failed

    def origins() -> list[str]:
        return sorted(v for k, v in fake.asked[-1]["variables"].items() if re.fullmatch(r"o\d+", k))

    assert "error" not in await _query(deps, "miskolc")
    assert origins() == ["mvkzrt:SP283"]
    fake.case["resolve"] = whole
    clock.now += pb.BOARD_TTL + 1
    await _query(deps, "miskolc")
    assert len(fake.asked) == 3 and origins() == ["mvkzrt:SP283"]
    clock.now += pb.REQUEST_FAIL_TTL
    await _query(deps, "miskolc")
    assert len(fake.asked) == 5 and origins() == ["mvkzrt:SP282", "mvkzrt:SP283"]
    # The whole lookup is kept.
    clock.now += pb.UNRESOLVED_TTL
    await _query(deps, "miskolc")
    assert len(fake.asked) == 6
    deps.close()


async def test_a_caller_giving_up_leaves_the_others_their_lookup(make_departures, monkeypatch) -> None:
    """The first caller looks the stop up, the second waits for the same
    lookup: a script restarted (mode: restart) is no answer to the sensor."""
    deps, fake, _clock = make_departures("miskolc")
    asked, answered = asyncio.Event(), asyncio.Event()
    post = deps._post

    async def slow(body, parse, scope, **kwargs):
        if scope == "stop lookup":
            asked.set()
            await answered.wait()
        return await post(body, parse, scope, **kwargs)

    deps._post = slow
    first = asyncio.ensure_future(_query(deps, "miskolc"))
    await asked.wait()
    second = asyncio.ensure_future(_query(deps, "miskolc", limit=10))
    await asyncio.sleep(0)
    first.cancel()
    with pytest.raises(asyncio.CancelledError):
        await first
    answered.set()
    assert (await second)["departures"]
    assert len(fake.asked) == 2  # one lookup, one board
    # A lookup that fails tells every caller waiting for it.
    fake.down = True
    deps._resolved.clear()
    answers = await asyncio.gather(_query(deps, "miskolc", limit=11), _query(deps, "miskolc", limit=12))
    assert [answer["error"] for answer in answers] == [PLANNER_UNAVAILABLE] * 2
    assert len(fake.asked) == 3 and not deps._resolving
    # Nor is it logged by the event loop for a caller that gave up.
    errors = loop_errors(monkeypatch)
    asked.clear()
    answered.clear()
    gone = asyncio.ensure_future(_query(deps, "miskolc", limit=13))
    await asked.wait()
    gone.cancel()
    with pytest.raises(asyncio.CancelledError):
        await gone
    answered.set()
    while deps._resolving:
        await asyncio.sleep(0)
    await asyncio.sleep(0)
    assert errors == []
    deps.close()


async def test_over_the_boards_share(make_departures) -> None:
    clock = FakeClock(stopped=True)
    limiter = mavplusz.PlannerLimiter(monotonic=clock.monotonic, board_rate=0.001, board_burst=2)
    deps, fake, _clock = make_departures("mav", clock=clock, limiter=limiter)
    assert "error" not in await _query(deps, "mav")
    assert "error" not in await _query(deps, "mav", limit=10)
    answer = await _query(deps, "mav", limit=20)
    assert answer["error"] == PLANNER_RATE_LIMITED
    assert len(fake.asked) == 2
    # The delays' share is untouched: the total still has tokens.
    assert limiter.available()
    # A board answered before is told again for BOARD_STALE, and no longer.
    clock.now += pb.BOARD_TTL + 1
    first = await _query(deps, "mav")
    assert first["departures"] and "error" not in first
    clock.now += pb.BOARD_STALE - pb.BOARD_TTL
    assert (await _query(deps, "mav"))["error"] == PLANNER_RATE_LIMITED
    assert len(fake.asked) == 2
    deps.close()


@pytest.mark.parametrize(("boards", "every", "within"), [
    (12, 60, 1),  # as many as the share carries: each at every round
    (13, 60, 2),
    (15, 45, 2),
    (30, 60, 4),
])
async def test_boards_over_the_share_take_turns(make_departures, boards, every, within) -> None:
    """Sensors (every 60 s) and cards (45 s) that ask in the same order each
    round: none is refused every time, and no more requests go."""
    deps, fake, clock = make_departures("mav")
    start = clock.now
    told: dict[int, list[int]] = {n: [] for n in range(boards)}
    rounds = 40
    for turn in range(rounds):
        clock.now = start + turn * every
        for n in range(boards):
            asked = len(fake.asked)
            answer = await _query(deps, "mav", minutes=60 + n)
            if len(fake.asked) > asked:
                told[n].append(turn)
            elif boards <= 15 and turn >= 2:
                # Not its turn: its last board, not a refusal.
                assert answer["departures"] and "error" not in answer
    for turns in told.values():
        assert max(b - a for a, b in zip([0, *turns], [*turns, rounds])) <= within + 1
        assert max(b - a for a, b in zip(turns, turns[1:])) <= within
    assert len(fake.asked) <= mavplusz.BOARD_BURST + mavplusz.BOARD_RATE * rounds * every
    deps.close()


async def test_a_refused_board_nobody_asks_again_holds_no_other_back_for_long(make_departures) -> None:
    clock = FakeClock(stopped=True)
    limiter = mavplusz.PlannerLimiter(monotonic=clock.monotonic, board_rate=0.01, board_burst=2)
    deps, fake, _clock = make_departures("mav", clock=clock, limiter=limiter)

    async def asks(minutes: int) -> bool:
        asked = len(fake.asked)
        await _query(deps, "mav", minutes=minutes)
        return len(fake.asked) > asked

    assert [await asks(minutes) for minutes in (60, 61, 62)] == [True, True, False]
    clock.now += 100
    assert [await asks(minutes) for minutes in (60, 62)] == [True, False]
    # The next token is the refused board's, for as long as it may come back.
    clock.now += 100
    assert not await asks(60)
    clock.now += pb.BOARD_STALE - 100
    assert await asks(60)
    deps.close()


async def test_an_outage_backs_off(make_departures) -> None:
    deps, fake, clock = make_departures("mav")
    fake.down = True
    answer = await _query(deps, "mav")
    assert answer["error"] == PLANNER_UNAVAILABLE
    assert len(fake.asked) == 1
    answer = await _query(deps, "mav", limit=10)
    assert answer["error"] == PLANNER_UNAVAILABLE
    assert len(fake.asked) == 1
    fake.down = False
    clock.now += pb.FAIL_BACKOFF + 1
    assert "error" not in await _query(deps, "mav", limit=10)
    deps.close()


async def test_the_option_off_sends_nothing(make_departures) -> None:
    clock = FakeClock()
    on = [True]
    limiter = mavplusz.PlannerLimiter(monotonic=clock.monotonic, enabled=lambda: on[0])
    deps, fake, _clock = make_departures("mav", clock=clock, limiter=limiter)
    on[0] = False
    assert (await _query(deps, "mav"))["error"] == PLANNER_UNAVAILABLE
    assert fake.asked == []
    deps.close()


# The Home Assistant service


async def _setup(hass, mavplusz_on: bool = True) -> MockConfigEntry:
    assert await async_setup_component(hass, "http", {})
    entry = MockConfigEntry(domain=DOMAIN, unique_id=DOMAIN, options={CONF_MAVPLUSZ: mavplusz_on})
    entry.add_to_hass(hass)
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()
    return entry


def _call(hass, data: dict):
    return hass.services.async_call(DOMAIN, SERVICE_PLANNER_BOARD, data, blocking=True, return_response=True)


async def test_service_answers_the_board(hass, aioclient_mock, monkeypatch) -> None:
    case = _case("mav")
    monkeypatch.setattr(pb, "time", SimpleNamespace(time=lambda: case["wall"]))
    fake = Planner(case)
    aioclient_mock.post(mavplusz.URL, side_effect=fake)
    await _setup(hass)
    answer = await _call(hass, {"feed": "mav", "origin": {"code": "005510017"}, "dest": {"code": "005513748"},
                                "minutes_after": 120, "limit": 40})
    assert answer["feed"] == "mav"
    assert [r["trip_id"] for r in answer["departures"]][:2] == ["1:36322592", "1:36322760"]
    assert len(fake.asked) == 1
    assert fake.asked[0]["variables"]["o0"] == "1:005510017"


async def test_service_with_the_option_off(hass, aioclient_mock) -> None:
    await _setup(hass, mavplusz_on=False)
    answer = await _call(hass, {"feed": "volan", "origin": {"stops": ["hkir_665908"], "name": "X"}})
    assert answer["error"] == PLANNER_OFF
    assert answer["departures"] == []
    assert aioclient_mock.call_count == 0


def test_service_schema_bounds() -> None:
    schema = integration.PLANNER_SERVICE_SCHEMA
    ok = schema({"feed": "pecs", "origin": {"stops": ["pecs:1"], "points": [{"lat": 46.0, "lon": 18.2}]}})
    assert ok["minutes_after"] == 180 and ok["limit"] == pb.DEFAULT_LIMIT and ok["routes"] == []
    for bad in (
        {"feed": "pecs", "origin": {"stops": [f"pecs:{i}" for i in range(pb.MAX_CARD_STOPS + 1)]}},
        {"feed": "pecs", "origin": {"points": [{"lat": 91, "lon": 0}]}},
        {"feed": "mav", "origin": {"code": "12345"}},
        {"feed": "pecs", "origin": {}, "limit": 0},
        {"feed": "pecs", "origin": {}, "minutes_after": 5},
        {"feed": "../x", "origin": {}},
    ):
        with pytest.raises(vol.Invalid):
            schema(bad)
