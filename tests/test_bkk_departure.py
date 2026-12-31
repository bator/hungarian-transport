"""BKK's next departure boards (bkk_departure.py): FUTÁR's stops by name,
its board, and the destination from each trip's stops."""
from __future__ import annotations

from typing import Any

import pytest

from custom_components.hungarian_transport import bkk_departure as bkk, departure
from custom_components.hungarian_transport.futar import FutarError, FutarRateLimited, FutarStatusError
from custom_components.hungarian_transport.responses import (
    FUTAR_RATE_LIMITED,
    FUTAR_UNAVAILABLE,
    PLANNER_NO_STOP,
)

NOW = 1_800_000_000
AREA = "BKK_CSF00940"
POLE = "BKK_F00941"

SEARCH_STOPS = {
    POLE: {"id": POLE, "name": "Móricz Zsigmond körtér M", "parentStationId": AREA, "type": "TRAM"},
    "BKK_F00942": {"id": "BKK_F00942", "name": "Móricz Zsigmond körtér M", "parentStationId": AREA, "type": "BUS"},
    "BKK_F09999": {"id": "BKK_F09999", "name": "Móricz Zsigmond körtér", "type": "BUS"},
    "BKK_005510": {"id": "BKK_005510", "name": "Móricz Zsigmond körtér M", "type": "RAIL"},
    "volan_1": {"id": "volan_1", "name": "Móricz Zsigmond körtér M", "type": "COACH"},
    "BKK_F01111": {"id": "BKK_F01111", "name": "Kosztolányi Dezső tér", "parentStationId": "BKK_CSF01110"},
}


def _st(trip: str, offset_min: float, delay_s: int | None = None, stop: str = POLE) -> dict[str, Any]:
    sched = NOW + int(offset_min * 60)
    st: dict[str, Any] = {"tripId": trip, "stopId": stop, "departureTime": sched, "stopHeadsign": "Head"}
    if delay_s is not None:
        st["predictedDepartureTime"] = sched + delay_s
    return st


def _board(*times: dict[str, Any]) -> dict[str, Any]:
    routes = {
        "BKK_3060": {"id": "BKK_3060", "shortName": "6", "type": "TRAM"},
        "BKK_0070": {"id": "BKK_0070", "shortName": "7", "type": "BUS"},
        "BKK_H5": {"id": "BKK_H5", "shortName": "S5", "type": "RAIL"},
    }
    trips = {
        "t6a": {"routeId": "BKK_3060", "tripHeadsign": "Széll Kálmán tér M"},
        "t6b": {"routeId": "BKK_3060", "tripHeadsign": "Széll Kálmán tér M"},
        "t7": {"routeId": "BKK_0070", "tripHeadsign": "Bosnyák tér"},
        "train": {"routeId": "BKK_H5", "tripHeadsign": "Szentendre"},
    }
    return {
        "data": {
            "entry": {"stopId": AREA, "stopTimes": list(times)},
            "references": {
                "routes": routes,
                "trips": trips,
                "stops": {POLE: {"id": POLE, "platformCode": "A"}},
            },
        }
    }


def _trip(*names: str, start_min: float = 0, origin: int = 0) -> dict[str, Any]:
    """A trip's details: its stops named names, 3 minutes apart, the one at
    index origin the board's pole, leaving start_min from NOW."""
    ids = [POLE if i == origin else f"s{i}" for i in range(len(names))]
    stops = {sid: {"id": sid, "name": name} for sid, name in zip(ids, names)}
    times = []
    for i, sid in enumerate(ids):
        at = NOW + int((start_min + 3 * (i - origin)) * 60)
        times.append({"stopId": sid, "arrivalTime": at, "departureTime": at})
    return {"data": {"entry": {"stopTimes": times}, "references": {"stops": stops}}}


class FakeProxy:
    def __init__(self, answers: dict[tuple[str, str], Any]) -> None:
        self.answers = answers
        self.calls: list[tuple[str, dict[str, Any]]] = []

    async def get(self, path: str, params: dict[str, Any]) -> dict:
        self.calls.append((path, dict(params)))
        key = (path, str(params.get("query") or params.get("stopId") or params.get("tripId")))
        answer = self.answers.get(key, {"data": {"references": {}}})
        if isinstance(answer, Exception):
            raise answer
        return answer


def _proxy(board: dict[str, Any], **trips: dict[str, Any]) -> FakeProxy:
    answers: dict[tuple[str, str], Any] = {
        (bkk.SEARCH, "Móricz Zsigmond körtér M"): {"data": {"references": {"stops": SEARCH_STOPS}}},
        (bkk.SEARCH, "Kosztolányi Dezső tér"): {"data": {"references": {"stops": SEARCH_STOPS}}},
        (bkk.BOARD, AREA): board,
    }
    answers.update({(bkk.TRIP, tid): details for tid, details in trips.items()})
    return FakeProxy(answers)


def test_a_name_keeps_bkk_stops_of_exactly_that_name_by_area() -> None:
    assert bkk.matching_stops(SEARCH_STOPS.values(), "móricz zsigmond KÖRTÉR m") == [AREA]
    # Without the " M": the exact one first, else the metro's.
    assert bkk.matching_stops(SEARCH_STOPS.values(), "Móricz Zsigmond körtér") == ["BKK_F09999"]
    stops = [s for s in SEARCH_STOPS.values() if s["id"] != "BKK_F09999"]
    assert bkk.matching_stops(stops, "Móricz Zsigmond körtér") == [AREA]
    assert bkk.matching_stops(SEARCH_STOPS.values(), "Móricz") == []


async def test_the_board_without_destination() -> None:
    proxy = _proxy(_board(_st("t6b", 9), _st("t6a", 3, 120), _st("t6a", 3), _st("train", 1), _st("t7", -5), _st("t7", 500)))
    boards = bkk.BkkDepartures(proxy, clock=lambda: NOW)
    answer = await boards.query("Móricz Zsigmond körtér M", None, 180, limit=10)
    assert [r["trip_id"] for r in answer["departures"]] == ["t6a", "t6b"]
    first = answer["departures"][0]
    assert first["route"] == "6" and first["headsign"] == "Széll Kálmán tér M"
    assert first["dep"] == NOW + 300 and first["sched"] == NOW + 180 and first["delay"] == 120
    assert first["realtime"] is True and first["platform"] == "A"
    assert answer["departures"][1]["realtime"] is False
    board_call = next(params for path, params in proxy.calls if path == bkk.BOARD)
    assert board_call["stopId"] == AREA and board_call["minutesAfter"] == "180"
    # The lines to keep.
    answer = await boards.query("Móricz Zsigmond körtér M", None, 180, limit=10, routes=["7"])
    assert answer["departures"] == []
    # The name is looked up once.
    assert sum(path == bkk.SEARCH for path, _ in proxy.calls) == 1


async def test_a_stop_id_is_asked_as_it_is() -> None:
    proxy = _proxy(_board(_st("t6a", 3)))
    proxy.answers[(bkk.BOARD, POLE)] = _board(_st("t6a", 3))
    answer = await bkk.BkkDepartures(proxy, clock=lambda: NOW).query(" bkk_f00941 ", None, 60, limit=5)
    assert [r["trip_id"] for r in answer["departures"]] == ["t6a"]
    assert [path for path, _ in proxy.calls] == [bkk.BOARD]


async def test_the_destination_keeps_trips_that_stop_there_later() -> None:
    proxy = _proxy(
        _board(_st("t6a", 3), _st("t6b", 9), _st("t7", 5)),
        t6a=_trip("Móricz Zsigmond körtér M", "Fehérvári út", "Kosztolányi Dezső tér", start_min=3),
        t6b=_trip("Móricz Zsigmond körtér M", "Kosztolányi Dezső tér", start_min=9),
        # It passes the destination before the origin only.
        t7=_trip("Kosztolányi Dezső tér", "Móricz Zsigmond körtér M", "Bosnyák tér", start_min=5, origin=1),
    )
    boards = bkk.BkkDepartures(proxy, clock=lambda: NOW)
    answer = await boards.query("Móricz Zsigmond körtér M", "Kosztolányi Dezső tér", 60, limit=10)
    rows = answer["departures"]
    assert [r["trip_id"] for r in rows] == ["t6a", "t6b"]
    assert rows[0]["travel"] == 6 and rows[0]["arrival"] == rows[0]["dep"] + 360
    assert rows[1]["travel"] == 3
    # The trips' stops are kept: a second refresh asks for the board only.
    before = len(proxy.calls)
    await boards.query("Móricz Zsigmond körtér M", "Kosztolányi Dezső tér", 60, limit=10)
    assert [path for path, _ in proxy.calls[before:]] == [bkk.BOARD]


PA, PB = POLE, "BKK_F00942"
DEST = "Kosztolányi Dezső tér"


def _loop(*calls: tuple[str, float]) -> dict[str, Any]:
    """A trip's details: its calls (stop id, minutes from NOW); D is DEST."""
    names = {PA: "Móricz Zsigmond körtér M", PB: "Móricz Zsigmond körtér M", "D": DEST}
    stops = {sid: {"id": sid, "name": names.get(sid, sid), **({"parentStationId": AREA} if sid in (PA, PB) else {})}
             for sid, _ in calls}
    times = [{"stopId": sid, "arrivalTime": NOW + int(at * 60), "departureTime": NOW + int(at * 60)} for sid, at in calls]
    return {"data": {"entry": {"stopTimes": times}, "references": {"stops": stops}}}


@pytest.mark.parametrize(
    ("board", "calls", "expected"),
    [
        # It has been at the destination, and calls at the other side after.
        ([(PB, 5)], [(PA, -15), ("D", -5), (PB, 5), ("E", 15)], []),
        # The destination after both calls: the ride is from the row's own.
        ([(PB, 5)], [(PA, -15), (PB, 5), ("D", 15)], [(5, 10)]),
        # Twice at the same pole: the call at the row's time.
        ([(PA, 5)], [(PA, -15), ("D", -5), (PA, 5), ("E", 15)], []),
        ([(PA, 5)], [(PA, -15), (PA, 5), ("D", 15)], [(5, 10)]),
        # Both calls still to come: the first one goes there, in whatever
        # order the board lists them.
        ([(PA, 5), (PB, 25)], [(PA, 5), ("D", 15), (PB, 25), ("E", 35)], [(5, 10)]),
        ([(PB, 25), (PA, 5)], [(PA, 5), ("D", 15), (PB, 25), ("E", 35)], [(5, 10)]),
        # A trip without the row's pole: a stop of the origin's area.
        ([("BKK_F00943", 5)], [(PA, 5), ("D", 15)], [(5, 10)]),
    ],
)
async def test_a_loop_trip_goes_on_from_the_row_s_own_call(board, calls, expected) -> None:
    proxy = _proxy(_board(*(_st("t7", at, stop=sid) for sid, at in board)), t7=_loop(*calls))
    boards = bkk.BkkDepartures(proxy, clock=lambda: NOW)
    answer = await boards.query("Móricz Zsigmond körtér M", DEST, 60, limit=10)
    assert "error" not in answer
    assert [((r["dep"] - NOW) // 60, r["travel"]) for r in answer["departures"]] == expected


async def test_a_loop_trip_s_later_call_is_checked_again() -> None:
    """What is kept of a trip is of one call: once the first has left, the
    same pole's next one does not go there."""
    now = NOW
    proxy = _proxy(_board(_st("t7", 5)), t7=_loop((PA, 5), ("D", 10), (PA, 20), ("E", 30)))
    boards = bkk.BkkDepartures(proxy, clock=lambda: now)
    answer = await boards.query("Móricz Zsigmond körtér M", DEST, 60, limit=10)
    assert [r["trip_id"] for r in answer["departures"]] == ["t7"]
    now = NOW + 11 * 60
    proxy.answers[(bkk.BOARD, AREA)] = _board(_st("t7", 20))
    answer = await boards.query("Móricz Zsigmond körtér M", DEST, 60, limit=10)
    assert answer["departures"] == []


AREA_2 = "BKK_CSF00950"


def _two_areas() -> FakeProxy:
    """The origin's name is two stop areas: t6a and t6b leave from the
    first, t7 from the second."""
    proxy = _proxy(_board(_st("t6a", 4), _st("t6b", 14)))
    second = {"id": "BKK_F00951", "name": "Móricz Zsigmond körtér M", "parentStationId": AREA_2, "type": "BUS"}
    stops = {**SEARCH_STOPS, second["id"]: second}
    proxy.answers[(bkk.SEARCH, "Móricz Zsigmond körtér M")] = {"data": {"references": {"stops": stops}}}
    proxy.answers[(bkk.BOARD, AREA_2)] = _board(_st("t7", 40, stop="BKK_F00951"))
    return proxy


async def test_a_failed_stop_area_marks_the_board_partial() -> None:
    proxy = _two_areas()
    boards = bkk.BkkDepartures(proxy, clock=lambda: NOW)
    answer = await boards.query("Móricz Zsigmond körtér M", None, 60, limit=10)
    assert "partial" not in answer
    assert [(r["trip_id"], r["area"]) for r in answer["departures"]] == [("t6a", AREA), ("t6b", AREA), ("t7", AREA_2)]
    proxy.answers[(bkk.BOARD, AREA)] = FutarError("timeout")
    answer = await boards.query("Móricz Zsigmond körtér M", None, 60, limit=10)
    assert "error" not in answer and answer["partial"] == [AREA]
    assert [r["trip_id"] for r in answer["departures"]] == ["t7"]
    proxy.answers[(bkk.BOARD, AREA_2)] = FutarRateLimited("busy")
    answer = await boards.query("Móricz Zsigmond körtér M", None, 60, limit=10)
    assert answer["error"] == FUTAR_UNAVAILABLE and answer["departures"] == []


async def test_a_stand_ins_board_says_it_has_no_alerts() -> None:
    board = _board(_st("t6a", 25))
    for answer, without in ((board, False), (dict(board, source="mavplusz"), True)):
        boards = bkk.BkkDepartures(_proxy(answer), clock=lambda: NOW)
        got = await boards.query("Móricz Zsigmond körtér M", None, 60, limit=10)
        assert got["departures"] and got.get("no_alerts", False) is without


async def test_a_stand_in_answers_no_is_not_kept_past_futars_outage() -> None:
    """mavplusz.hu's details do not name FUTÁR's station of the destination:
    the trip is asked again soon, not left out for half an hour."""
    now = [float(NOW)]
    details = _trip("Móricz Zsigmond körtér M", "Kosztolányi Dezső tér", start_min=25)
    proxy = _proxy(_board(_st("t6a", 25)), t6a=dict(details, source="mavplusz"))
    boards = bkk.BkkDepartures(proxy, clock=lambda: now[0])

    async def rows() -> list[str]:
        answer = await boards.query("Móricz Zsigmond körtér M", "BKK_CSF01110", 60, limit=10)
        return [r["trip_id"] for r in answer["departures"]]

    assert await rows() == []
    # FUTÁR is back, its details name the station.
    details["data"]["references"]["stops"]["s1"]["parentStationId"] = "BKK_CSF01110"
    proxy.answers[(bkk.TRIP, "t6a")] = details
    now[0] += 60
    asked = len(proxy.calls)
    assert await rows() == []
    assert [path for path, _ in proxy.calls[asked:]] == [bkk.BOARD]
    now[0] += 10 * 60
    assert await rows() == ["t6a"]


async def test_unknown_stops_and_failures() -> None:
    proxy = _proxy(_board())
    boards = bkk.BkkDepartures(proxy, clock=lambda: NOW)
    answer = await boards.query("Nincs ilyen", None, 60, limit=5)
    assert answer["error"] == PLANNER_NO_STOP and "origin" in answer["detail"]
    answer = await boards.query("Móricz Zsigmond körtér M", "Nincs ilyen", 60, limit=5)
    assert answer["error"] == PLANNER_NO_STOP and "destination" in answer["detail"]

    proxy.answers[(bkk.BOARD, AREA)] = FutarError("down")
    answer = await boards.query("Móricz Zsigmond körtér M", None, 60, limit=5)
    assert answer == {"feed": "bkk", "departures": [], "error": FUTAR_UNAVAILABLE, "detail": "down"}
    proxy.answers[(bkk.BOARD, AREA)] = FutarRateLimited("busy")
    answer = await boards.query("Móricz Zsigmond körtér M", None, 60, limit=5)
    assert answer["error"] == FUTAR_RATE_LIMITED


@pytest.mark.parametrize("error", [FUTAR_RATE_LIMITED, FUTAR_UNAVAILABLE])
def test_a_busy_futar_keeps_the_last_rows(error) -> None:
    assert error in departure.PASSING_ERRORS
    assert departure.FEED_BKK in departure.FEED_OPTIONS


async def test_a_failed_trip_before_the_first_match_is_an_error() -> None:
    proxy = _proxy(
        _board(_st("t6a", 3), _st("t6b", 9)),
        t6a=FutarError("timeout"),
        t6b=_trip("Móricz Zsigmond körtér M", "Kosztolányi Dezső tér", start_min=9),
    )
    boards = bkk.BkkDepartures(proxy, clock=lambda: NOW)
    answer = await boards.query("Móricz Zsigmond körtér M", "Kosztolányi Dezső tér", 60, limit=10)
    # Not t6b as the next one: t6a, earlier, may go there too.
    assert answer["error"] == FUTAR_UNAVAILABLE and answer["departures"] == []
    # One failing after a match only shortens the list.
    proxy.answers[(bkk.TRIP, "t6a")] = _trip("Móricz Zsigmond körtér M", "Kosztolányi Dezső tér", start_min=3)
    proxy.answers[(bkk.TRIP, "t6b")] = FutarError("timeout")
    boards = bkk.BkkDepartures(proxy, clock=lambda: NOW)
    answer = await boards.query("Móricz Zsigmond körtér M", "Kosztolányi Dezső tér", 60, limit=10)
    assert "error" not in answer and [r["trip_id"] for r in answer["departures"]] == ["t6a"]


def _every_six_minutes(now, *minutes: int) -> tuple[FakeProxy, bkk.BkkDepartures]:
    """Trips b3, b9, ... to the destination, one at each of `minutes`."""
    trips = {f"b{at}": _trip("Móricz Zsigmond körtér M", DEST, start_min=at) for at in minutes}
    proxy = _proxy(_board(*(_st(f"b{at}", at) for at in minutes)), **trips)
    return proxy, bkk.BkkDepartures(proxy, clock=now)


async def test_no_trip_is_listed_past_one_whose_details_failed() -> None:
    """The bus at 15 is not the next one while it is unknown whether the
    one at 9 goes there: the sensor would keep [15] once the first left."""
    now = [float(NOW)]
    proxy, boards = _every_six_minutes(lambda: now[0], 3, 9, 15)
    good = proxy.answers[(bkk.TRIP, "b9")]
    proxy.answers[(bkk.TRIP, "b9")] = FutarRateLimited("busy")

    async def query() -> dict[str, Any]:
        return await boards.query("Móricz Zsigmond körtér M", DEST, 60, limit=10)

    answer = await query()
    assert "error" not in answer and [r["trip_id"] for r in answer["departures"]] == ["b3"]
    now[0] += 5 * 60
    answer = await query()
    assert answer["error"] == FUTAR_RATE_LIMITED and answer["departures"] == []
    proxy.answers[(bkk.TRIP, "b9")] = good
    assert [r["trip_id"] for r in (await query())["departures"]] == ["b9", "b15"]


async def test_a_trip_that_cannot_be_checked_again_stays_as_it_was_known() -> None:
    now = [float(NOW)]
    proxy, boards = _every_six_minutes(lambda: now[0], 33, 39, 45)

    async def rows() -> list[tuple[str, int]]:
        answer = await boards.query("Móricz Zsigmond körtér M", DEST, 60, limit=10)
        return [(r["trip_id"], r["travel"]) for r in answer["departures"]]

    assert await rows() == [("b33", 3), ("b39", 3), ("b45", 3)]
    now[0] += bkk.TRIP_TTL + 60
    proxy.answers[(bkk.TRIP, "b39")] = FutarError("timeout")
    assert await rows() == [("b33", 3), ("b39", 3), ("b45", 3)]
    # First in line too, and asked again on every refresh.
    now[0] += 4 * 60
    asked = len(proxy.calls)
    assert await rows() == [("b39", 3), ("b45", 3)]
    assert (bkk.TRIP, {"tripId": "b39"}) in proxy.calls[asked:]


async def test_no_trip_is_listed_past_one_left_for_the_next_refresh(monkeypatch) -> None:
    monkeypatch.setattr(bkk, "NEW_TRIPS", 1)
    proxy, boards = _every_six_minutes(lambda: NOW, 15)

    async def rows() -> list[str]:
        answer = await boards.query("Móricz Zsigmond körtér M", DEST, 60, limit=10)
        assert "error" not in answer
        return [r["trip_id"] for r in answer["departures"]]

    assert await rows() == ["b15"]
    # Two trips new on the board, ahead of the one known.
    more, _ = _every_six_minutes(lambda: NOW, 3, 9, 15)
    proxy.answers.update(more.answers)
    assert await rows() == ["b3"]
    assert await rows() == ["b3", "b9", "b15"]


async def test_a_board_whose_trips_were_not_all_looked_at_says_so(monkeypatch) -> None:
    """The one trip looked at goes elsewhere: not "no departures". An action,
    which asks once, may look at more."""
    monkeypatch.setattr(bkk, "NEW_TRIPS", 1)
    proxy, _ = _every_six_minutes(lambda: NOW, 3, 9)
    proxy.answers[(bkk.TRIP, "b3")] = _trip("Móricz Zsigmond körtér M", "Máshol", start_min=3)

    async def ask(boards: bkk.BkkDepartures, **kwargs) -> tuple[list[str], bool]:
        answer = await boards.query("Móricz Zsigmond körtér M", DEST, 60, limit=10, **kwargs)
        assert "error" not in answer
        return [r["trip_id"] for r in answer["departures"]], bool(answer.get("incomplete"))

    boards = bkk.BkkDepartures(proxy, clock=lambda: NOW)
    assert await ask(boards) == ([], True)
    assert await ask(boards) == (["b9"], False)
    assert await ask(bkk.BkkDepartures(proxy, clock=lambda: NOW), new_trips=bkk.ACTION_TRIPS) == (["b9"], False)


async def test_trips_whose_time_ran_out_together_stay_until_each_is_asked_again(monkeypatch) -> None:
    """More of them than one refresh asks for: the rest stay as known."""
    now = [float(NOW)]
    proxy, boards = _every_six_minutes(lambda: now[0], 33, 39, 45)

    async def rows() -> list[str]:
        answer = await boards.query("Móricz Zsigmond körtér M", DEST, 60, limit=10)
        return [r["trip_id"] for r in answer["departures"]]

    assert await rows() == ["b33", "b39", "b45"]
    monkeypatch.setattr(bkk, "NEW_TRIPS", 1)
    now[0] += bkk.TRIP_TTL + 60
    asked = len(proxy.calls)
    assert await rows() == ["b33", "b39", "b45"]
    assert [call for call in proxy.calls[asked:] if call[0] == bkk.TRIP] == [(bkk.TRIP, {"tripId": "b33"})]


@pytest.mark.parametrize(
    ("failure", "asked_again"),
    [(FutarError("TimeoutError"), ["b33"]), (FutarStatusError("status NOT_FOUND"), ["b33", "b39", "b45"])],
)
async def test_no_more_trips_are_asked_once_futar_does_not_answer(failure, asked_again) -> None:
    """Each would wait for its timeout, one after the other, while the
    sensor's rows stay as they were. A status is about its own trip only."""
    now = [float(NOW)]
    proxy, boards = _every_six_minutes(lambda: now[0], 33, 39, 45)

    async def query() -> tuple[list[str], list[str]]:
        asked = len(proxy.calls)
        answer = await boards.query("Móricz Zsigmond körtér M", DEST, 60, limit=10)
        assert "error" not in answer
        return (
            [r["trip_id"] for r in answer["departures"]],
            [params["tripId"] for path, params in proxy.calls[asked:] if path == bkk.TRIP],
        )

    await query()
    now[0] += bkk.TRIP_TTL + 60
    for tid in ("b33", "b39", "b45"):
        proxy.answers[(bkk.TRIP, tid)] = failure
    assert await query() == (["b33", "b39", "b45"], asked_again)


async def test_a_failure_before_any_match_is_an_error_past_a_trip_known_not_to_go_there() -> None:
    """The first trip is known (it goes elsewhere) and cannot be asked again;
    the one after it is new and not asked: the sensor keeps its rows."""
    now = [float(NOW)]
    elsewhere = _trip("Móricz Zsigmond körtér M", "Kelenvölgy", start_min=33)
    proxy = _proxy(_board(_st("a33", 33)), a33=elsewhere)
    boards = bkk.BkkDepartures(proxy, clock=lambda: now[0])
    answer = await boards.query("Móricz Zsigmond körtér M", DEST, 60, limit=10)
    assert "error" not in answer and answer["departures"] == []
    now[0] += bkk.TRIP_TTL + 60
    proxy.answers[(bkk.BOARD, AREA)] = _board(_st("a33", 33), _st("b39", 39))
    proxy.answers[(bkk.TRIP, "a33")] = FutarRateLimited("busy")
    answer = await boards.query("Móricz Zsigmond körtér M", DEST, 60, limit=10)
    assert answer["error"] == FUTAR_RATE_LIMITED and answer["departures"] == []


async def test_the_stop_s_own_alerts_are_told_with_no_departure() -> None:
    board = _board()
    board["data"]["entry"]["alertIds"] = ["a1", "over", "gone"]
    board["data"]["references"]["alerts"] = {
        "a1": {"header": {"translations": {"hu": "A megálló nem üzemel"}}, "start": NOW - 60},
        "over": {"header": {"translations": {"hu": "Véget ért"}}, "end": NOW - 60},
    }
    boards = bkk.BkkDepartures(_proxy(board), clock=lambda: NOW)
    answer = await boards.query("Móricz Zsigmond körtér M", None, 60, limit=5)
    assert answer == {"feed": "bkk", "departures": [], "stop_alerts": ["A megálló nem üzemel"]}


async def test_a_query_waits_for_the_proxy() -> None:
    import asyncio

    boards = bkk.BkkDepartures(clock=lambda: NOW)
    task = asyncio.ensure_future(boards.query("Móricz Zsigmond körtér M", None, 60, limit=5))
    await asyncio.sleep(0)
    assert not task.done()
    boards.attach(_proxy(_board(_st("t6a", 3))))
    answer = await task
    assert [r["trip_id"] for r in answer["departures"]] == ["t6a"]

    closed = bkk.BkkDepartures(clock=lambda: NOW)
    task = asyncio.ensure_future(closed.query("Móricz Zsigmond körtér M", None, 60, limit=5))
    await asyncio.sleep(0)
    closed.close()
    assert (await task)["error"] == FUTAR_UNAVAILABLE


async def test_the_alerts_past_the_limit_are_told_apart() -> None:
    """The board is cut to its limit: what the departures after it have is
    in force already (the disruption event of a sensor just started)."""
    proxy = _proxy(_board(_st("t6a", 4), _st("t6b", 14)))
    board = proxy.answers[(bkk.BOARD, AREA)]
    board["data"]["entry"]["stopTimes"][1]["alertIds"] = ["a1"]
    board["data"]["references"]["alerts"] = {
        "a1": {"header": {"translations": {"hu": "Terelés"}}, "start": NOW - 60},
    }
    boards = bkk.BkkDepartures(proxy, clock=lambda: NOW)
    answer = await boards.query("Móricz Zsigmond körtér M", None, 60, limit=1)
    assert [(r["trip_id"], r.get("alerts")) for r in answer["departures"]] == [("t6a", None)]
    assert answer["all_alerts"] == ["Terelés"]
