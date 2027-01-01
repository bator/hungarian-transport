"""The next departure sensors (departure.py): their stops by name
(planner_board.by_name), the subentry flow and the sensor."""
from __future__ import annotations

import asyncio
import copy
import gzip
import json
from typing import Any

import pytest
from pytest_homeassistant_custom_component.common import MockConfigEntry, async_fire_time_changed

from homeassistant import config_entries
from homeassistant.const import STATE_UNAVAILABLE, STATE_UNKNOWN
from homeassistant.data_entry_flow import FlowResultType
from homeassistant.helpers import entity_registry as er
from homeassistant.setup import async_setup_component
from homeassistant.util import dt as dt_util

from custom_components.hungarian_transport import departure, planner_board as pb
from custom_components.hungarian_transport.const import CONF_MAVPLUSZ, DOMAIN
from custom_components.hungarian_transport.responses import (
    FUTAR_RATE_LIMITED,
    FUTAR_UNAVAILABLE,
    PLANNER_NO_STOP,
    PLANNER_OFF,
    PLANNER_RATE_LIMITED,
    PLANNER_UNAVAILABLE,
    error_answer,
)

from .test_planner_board import CASES, make_departures  # noqa: F401 - the fixture

HAS_SUBENTRIES = hasattr(config_entries, "ConfigSubentryFlow")
needs_subentries = pytest.mark.skipif(not HAS_SUBENTRIES, reason="config subentries arrived in Home Assistant 2025.3")

NOW = "2026-12-12 10:00:00+00:00"
DATA = {
    departure.CONF_FEED: "volan",
    departure.CONF_ORIGIN: "Székesfehérvár, autóbusz-állomás",
    departure.CONF_DESTINATION: "Veszprém, autóbusz-állomás",
    departure.CONF_MINUTES_AFTER: 90,
}
ENTITY_ID = "sensor.szekesfehervar_autobusz_allomas_veszprem_autobusz_allomas_next_departure"


def _epoch(offset_min: float) -> int:
    return int(dt_util.parse_datetime(NOW).timestamp() + offset_min * 60)


def _row(offset_min: float, route: str = "7311", delay_s: int = 0, **extra: Any) -> dict[str, Any]:
    sched = _epoch(offset_min)
    return {
        "trip_id": f"hkir:{route}-{offset_min}",
        "date": "20261212",
        "route": route,
        "route_type": 3,
        "color": None,
        "text_color": None,
        "headsign": "Veszprém",
        "trip_headsign": "Veszprém",
        "train": "",
        "stop": "hkir:hkir_665908_8",
        "platform": "8",
        "sched": sched,
        "dep": sched + delay_s,
        "delay": delay_s,
        "realtime": bool(delay_s),
        "arrival": sched + 50 * 60,
        "travel": 50,
        **extra,
    }


# Stops by name


def test_a_name_alone_is_looked_up_by_name() -> None:
    body = pb.build_resolve_query("hkir", [pb.by_name("  Veszprém,   autóbusz-állomás ")])
    assert body["query"].count("stops(name: $e0name)") == 1
    assert body["variables"] == {"e0name": "Veszprém, autóbusz-állomás"}
    # A card's endpoint with a name and nothing else still asks nothing:
    # its name alone names a stop in eleven towns.
    assert pb.build_resolve_query("pecs", [pb.Endpoint(name="Árkád")]) is None


def test_a_name_alone_keeps_only_that_name() -> None:
    doc = {"data": {"e0n": [
        {"gtfsId": "hkir:hkir_1_1", "name": "Aba, Fő utca", "parentStation": {"gtfsId": "hkir:hkir_1"}},
        {"gtfsId": "hkir:hkir_2_1", "name": "Abda, Fő utca", "parentStation": None},
        {"gtfsId": "VBUSZ:SP1", "name": "Aba, Fő utca", "parentStation": None},
    ]}}
    assert pb.parse_resolve(doc, "hkir", [pb.by_name("aba, fo utca")]) == [("hkir:hkir_1",)]
    # Country-wide feeds want the town too; a city feed's may leave it out.
    doc = {"data": {"e0n": [{"gtfsId": "hkir:hkir_1_1", "name": "Aba, Fő utca", "parentStation": None}]}}
    assert pb.parse_resolve(doc, "hkir", [pb.by_name("Fő utca")]) == [()]
    doc = {"data": {"e0n": [{"gtfsId": "pecs:27904", "name": "Pécs, Árkád", "parentStation": None}]}}
    assert pb.parse_resolve(doc, "pecs", [pb.by_name("Árkád")]) == [("pecs:27904",)]


async def test_the_volan_board_by_name(make_departures) -> None:  # noqa: F811
    """The planner's own names find the stations the card finds by id."""
    deps, fake, _clock = make_departures("volan")
    origin, dest = departure.endpoints(DATA)
    answer = await deps.query("volan", origin, dest, 90, limit=36)
    assert "error" not in answer
    assert answer["departures"]
    lookup, board = fake.asked
    assert "stops(name: $e0name)" in lookup["query"]
    assert board["variables"]["o0"] == "hkir:hkir_665908"
    deps.close()


async def test_a_trip_at_two_stands_is_one_departure_of_a_sensor(make_departures) -> None:  # noqa: F811
    """The planner lists a trip at each stand it calls at, a minute apart: one
    departure, at the first. A later round, or another trip, is another one."""
    deps, fake, clock = make_departures("volan")
    origin, dest = departure.endpoints(DATA)
    want = (await deps.query("volan", origin, dest, 90, limit=36))["departures"]
    board = fake.case["board"] = copy.deepcopy(fake.case["board"])
    times = board["data"]["o0"]["stoptimesWithoutPatterns"]
    st = next(st for st in times if st["trip"]["gtfsId"] == want[0]["trip_id"])

    def again(seconds: int) -> None:
        other = copy.deepcopy(st)
        other["scheduledDeparture"] += seconds
        other["realtimeDeparture"] += seconds
        times.append(other)

    again(60)
    again(120)
    got = (await deps.query("volan", origin, None, 90, limit=36))["departures"]
    first = want[0]["sched"]

    def mine(rows: list[Any]) -> list[int]:
        return [r["sched"] - first for r in rows if r["trip_id"] == want[0]["trip_id"]]

    assert mine(departure.upcoming(got, want[0]["dep"] - 60)) == [0]
    # Gone from the first stand, it is still to leave the next one.
    assert mine(departure.upcoming(got, want[0]["dep"] + 30)) == [60]
    assert mine(departure.upcoming(got, want[0]["dep"] + 90)) == [120]
    # The cap counts departures, not stands.
    capped = (await deps.query("volan", origin, None, 90, limit=3))["departures"]
    assert len(pb.one_call(capped)) == 3
    # A card's query keeps them: it leaves out other poles' rows itself.
    card = pb.endpoint(CASES["volan"]["case"]["origin"])
    assert not card.named
    rows = (await deps.query("volan", card, None, 90, limit=36))["departures"]
    assert [r["sched"] - want[0]["sched"] for r in rows if r["trip_id"] == want[0]["trip_id"]] == [0, 60, 120]
    deps.close()

    base = _row(0)
    late = [base, {**base, "sched": base["sched"] + 42 * 60}, {**base, "trip_id": "hkir:other", "sched": base["sched"] + 60}]
    assert pb.one_call(late) == late
    # A row of another source has no date.
    bkk = [{"trip_id": "BKK_1", "dep": _epoch(1)}, {"trip_id": "BKK_1", "dep": _epoch(2)}]
    assert departure.upcoming(bkk, _epoch(0)) == bkk


async def test_a_mav_station_by_name_is_looked_up() -> None:
    """A MÁV station by code asks nothing; by name it is looked up."""

    class Deps(pb.PlannerDepartures):
        def __init__(self) -> None:
            self.resolved: list[Any] = []
            self._resolved = {}
            self._resolving = {}
            self._monotonic = lambda: 0.0
            self._task_factory = asyncio.ensure_future

        async def _resolve(self, prefix, endpoints):
            self.resolved.append((prefix, list(endpoints)))
            return {ep: ("1:005510017",) for ep in endpoints}

    deps = Deps()
    by_code = pb.Endpoint(code="005513748")
    origin, dest = await deps._stops("1", pb.by_name("Budapest-Keleti"), by_code)
    assert origin == ("1:005510017",) and dest == ("1:005513748",)
    assert deps.resolved == [("1", [pb.by_name("Budapest-Keleti")])]


# Attributes


def test_rows_as_attributes() -> None:
    row = _row(5, delay_s=120, train="")
    out = departure.describe(row)
    assert out["delay"] == 2 and out["realtime"] is True
    assert out["line"] == "7311" and out["platform"] == "8" and out["travel_time"] == 50
    assert "train" not in out
    assert out["departure"] == dt_util.utc_from_timestamp(row["dep"]).isoformat()
    rows = [_row(10), _row(-1), _row(3)]
    assert [r["sched"] for r in departure.upcoming(rows, _epoch(0))] == [_epoch(3), _epoch(10)]
    assert departure.routes_list(" 10, 26 ,,10") == ["10", "26"]
    assert departure.title(DATA) == "Székesfehérvár, autóbusz-állomás → Veszprém, autóbusz-állomás"


# The subentry flow and the sensor


async def _setup(hass, subentries: list[dict] | None = None, mavplusz_on: bool = True) -> MockConfigEntry:
    assert await async_setup_component(hass, "http", {})
    kwargs: dict[str, Any] = {}
    if subentries is not None:
        kwargs["subentries_data"] = subentries
    entry = MockConfigEntry(domain=DOMAIN, unique_id=DOMAIN, options={CONF_MAVPLUSZ: mavplusz_on}, **kwargs)
    entry.add_to_hass(hass)
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done(wait_background_tasks=True)
    return entry


@pytest.fixture
def board(monkeypatch):
    """The planner's answers, in turn (the last one repeats); the calls."""
    state: dict[str, Any] = {"answers": [], "calls": []}

    async def fake(planner, data, *, action=False):
        state["calls"].append(dict(data))
        answers = state["answers"]
        return answers.pop(0) if len(answers) > 1 else answers[0]

    monkeypatch.setattr(departure, "async_board", fake)
    return state


async def _pick_feed(hass, entry, feed: str = "volan"):
    """The flow opened and its operator picked: the stops form."""
    result = await hass.config_entries.subentries.async_init(
        (entry.entry_id, departure.SUBENTRY_DEPARTURE), context={"source": config_entries.SOURCE_USER}
    )
    assert result["type"] is FlowResultType.FORM
    assert result["step_id"] == "user"
    return await hass.config_entries.subentries.async_configure(result["flow_id"], {departure.CONF_FEED: feed})


def _stops(data: dict) -> dict:
    return {k: v for k, v in data.items() if k != departure.CONF_FEED}


@needs_subentries
async def test_flow_adds_a_sensor(hass, freezer, board) -> None:
    freezer.move_to(NOW)
    board["answers"] = [
        error_answer({"feed": "volan", "departures": []}, PLANNER_NO_STOP, "the destination is not a stop of mavplusz.hu"),
        {"feed": "volan", "departures": [_row(4)]},
    ]
    entry = await _setup(hass)
    result = await _pick_feed(hass, entry)
    assert result["type"] is FlowResultType.FORM
    assert result["step_id"] == "stops"
    user_input = {**_stops(DATA), departure.CONF_ROUTES: "7311, 7312"}
    result = await hass.config_entries.subentries.async_configure(result["flow_id"], user_input)
    assert result["type"] is FlowResultType.FORM
    assert result["errors"] == {departure.CONF_DESTINATION: "stop_not_found"}
    result = await hass.config_entries.subentries.async_configure(result["flow_id"], user_input)
    assert result["type"] is FlowResultType.CREATE_ENTRY
    assert result["title"] == departure.title(DATA)
    (sub,) = entry.subentries.values()
    assert sub.data == {**DATA, departure.CONF_ROUTES: ["7311", "7312"]}
    # The new subentry reloads the entry (its update listener).
    await hass.async_block_till_done(wait_background_tasks=True)

    # The same stops and lines again: one sensor is enough.
    result = await _pick_feed(hass, entry)
    result = await hass.config_entries.subentries.async_configure(
        result["flow_id"], {**user_input, departure.CONF_ROUTES: "7312,7311"}
    )
    assert result["type"] is FlowResultType.ABORT
    assert result["reason"] == "already_configured"


@needs_subentries
async def test_flow_changes_a_sensor_in_place(hass, freezer, board) -> None:
    freezer.move_to(NOW)
    board["answers"] = [{"feed": "volan", "departures": [_row(4)]}]
    other = {**DATA, departure.CONF_DESTINATION: "Pápa, autóbusz-állomás"}
    entry = await _setup(hass, [_subentry({**DATA, departure.CONF_ROUTES: ["7311"]}), _subentry(other)])
    sub_id = next(iter(entry.subentries))
    registry = er.async_get(hass)
    before = {e.entity_id for e in registry.entities.values() if e.config_subentry_id == sub_id}
    assert ENTITY_ID in before

    async def change(user_input: dict):
        result = await hass.config_entries.subentries.async_init(
            (entry.entry_id, departure.SUBENTRY_DEPARTURE),
            context={"source": config_entries.SOURCE_RECONFIGURE, "subentry_id": sub_id},
        )
        assert result["type"] is FlowResultType.FORM and result["step_id"] == "stops"
        shown = {
            str(key): (key.description or {}).get("suggested_value") or (key.default() if callable(key.default) else None)
            for key in result["data_schema"].schema
        }
        result = await hass.config_entries.subentries.async_configure(result["flow_id"], user_input)
        await hass.async_block_till_done(wait_background_tasks=True)
        return shown, result

    # Another sensor's stops and lines are refused, the sensor's own are not.
    shown, result = await change(_stops(other))
    assert shown == {**_stops(DATA), departure.CONF_ROUTES: "7311"}
    assert result["reason"] == "already_configured"
    longer = {**_stops(DATA), departure.CONF_ROUTES: "7311", departure.CONF_MINUTES_AFTER: 120}
    _shown, result = await change(longer)
    assert result["reason"] == "reconfigure_successful"
    assert entry.subentries[sub_id].data == {**DATA, departure.CONF_ROUTES: ["7311"], departure.CONF_MINUTES_AFTER: 120}

    # Other stops: the same entities go on, under the new name.
    _shown, result = await change({departure.CONF_ORIGIN: "Aba, Hősök tere", departure.CONF_MINUTES_AFTER: 60})
    assert result["reason"] == "reconfigure_successful"
    sub = entry.subentries[sub_id]
    assert sub.title == "Aba, Hősök tere"
    assert sub.data == {
        departure.CONF_FEED: "volan", departure.CONF_ORIGIN: "Aba, Hősök tere", departure.CONF_MINUTES_AFTER: 60,
    }
    assert {e.entity_id for e in registry.entities.values() if e.config_subentry_id == sub_id} == before
    assert hass.states.get(ENTITY_ID).attributes["origin"] == "Aba, Hősök tere"

    # A name the user gave stays.
    hass.config_entries.async_update_subentry(entry, sub, title="Munkába")
    await hass.async_block_till_done(wait_background_tasks=True)
    await change(longer)
    assert entry.subentries[sub_id].title == "Munkába"

    # Its source is off: the form could not check anything.
    hass.config_entries.async_update_entry(entry, options={CONF_MAVPLUSZ: False})
    await hass.async_block_till_done(wait_background_tasks=True)
    result = await hass.config_entries.subentries.async_init(
        (entry.entry_id, departure.SUBENTRY_DEPARTURE),
        context={"source": config_entries.SOURCE_RECONFIGURE, "subentry_id": sub_id},
    )
    assert result["type"] is FlowResultType.ABORT and result["reason"] == "mavplusz_off"


@needs_subentries
async def test_flow_refuses_the_same_stop_and_the_option_off(hass, board) -> None:
    board["answers"] = [{"feed": "volan", "departures": []}]
    entry = await _setup(hass)
    result = await _pick_feed(hass, entry)
    result = await hass.config_entries.subentries.async_configure(
        result["flow_id"], {**_stops(DATA), departure.CONF_DESTINATION: "székesfehérvár, AUTÓBUSZ-ÁLLOMÁS"}
    )
    assert result["errors"] == {departure.CONF_DESTINATION: "same_stop"}
    assert board["calls"] == []

    # With the option off the city timetable networks still have a board:
    # the form stays, and an operator of mavplusz.hu's is refused there.
    hass.config_entries.async_update_entry(entry, options={CONF_MAVPLUSZ: False})
    await hass.async_block_till_done()
    result = await hass.config_entries.subentries.async_init(
        (entry.entry_id, departure.SUBENTRY_DEPARTURE), context={"source": config_entries.SOURCE_USER}
    )
    assert result["type"] is FlowResultType.FORM
    result = await hass.config_entries.subentries.async_configure(result["flow_id"], {departure.CONF_FEED: "volan"})
    assert result["step_id"] == "user"
    assert result["errors"] == {departure.CONF_FEED: "mavplusz_off"}
    assert board["calls"] == []


@needs_subentries
async def test_flow_names_a_timetable_networks_own_trouble(hass, board) -> None:
    """A network of the timetable alone: mavplusz.hu, which the general
    messages name, has no part in its answer."""
    empty = {"feed": "budaors", "departures": []}
    board["answers"] = [
        error_answer(empty, PLANNER_UNAVAILABLE, "the timetable ended on 20261231"),
        error_answer(empty, PLANNER_NO_STOP, "the origin is not a stop"),
    ]
    entry = await _setup(hass)
    result = await _pick_feed(hass, entry, "budaors")
    user_input = {departure.CONF_ORIGIN: "Városi uszoda", departure.CONF_MINUTES_AFTER: 60}
    for errors in (
        {"base": "timetable_unavailable"}, {departure.CONF_ORIGIN: "timetable_stop_not_found"},
    ):
        result = await hass.config_entries.subentries.async_configure(result["flow_id"], user_input)
        assert result["errors"] == errors
    result = await hass.config_entries.subentries.async_configure(
        result["flow_id"], {**user_input, departure.CONF_ORIGIN: " "}
    )
    assert result["errors"] == {departure.CONF_ORIGIN: "timetable_stop_not_found"}


@needs_subentries
async def test_sensor_says_how_long_its_timetable_goes(hass, freezer, board) -> None:
    freezer.move_to(NOW)
    board["answers"] = [
        {"feed": "budaors", "departures": [_row(4)], "until": "2027-01-06"},
        {"feed": "budaors", "departures": [_row(4)]},
    ]
    await _setup(hass, [_subentry({**DATA, departure.CONF_FEED: "budaors"})])
    assert hass.states.get(ENTITY_ID).attributes["timetable_until"] == "2027-01-06"
    freezer.tick(departure.SCAN_INTERVAL.total_seconds() + 1)
    async_fire_time_changed(hass, dt_util.utcnow())
    await hass.async_block_till_done(wait_background_tasks=True)
    assert "timetable_until" not in hass.states.get(ENTITY_ID).attributes


def _subentry(data: dict = DATA) -> dict:
    return {
        "data": dict(data),
        "subentry_type": departure.SUBENTRY_DEPARTURE,
        "title": departure.title(data),
        "unique_id": "volan|x",
    }


@needs_subentries
async def test_sensor_shows_the_next_departure(hass, freezer, board) -> None:
    freezer.move_to(NOW)
    board["answers"] = [{"feed": "volan", "departures": [_row(-1), _row(4, delay_s=180), _row(20, route="7312")]}]
    await _setup(hass, [_subentry()])
    state = hass.states.get(ENTITY_ID)
    assert state is not None
    assert state.state == dt_util.utc_from_timestamp(_epoch(7)).isoformat()
    attrs = state.attributes
    assert attrs["device_class"] == "timestamp"
    assert attrs["line"] == "7311" and attrs["delay"] == 3 and attrs["realtime"] is True
    assert attrs["origin"] == DATA[departure.CONF_ORIGIN]
    assert attrs["destination"] == DATA[departure.CONF_DESTINATION]
    assert [d["line"] for d in attrs["departures"]] == ["7311", "7312"]

    # A busy planner: the rows still to come stand in.
    board["answers"] = [error_answer({"feed": "volan", "departures": []}, PLANNER_RATE_LIMITED)]
    freezer.tick(departure.SCAN_INTERVAL.total_seconds() * 8)
    async_fire_time_changed(hass)
    await hass.async_block_till_done(wait_background_tasks=True)
    state = hass.states.get(ENTITY_ID)
    assert state.state == dt_util.utc_from_timestamp(_epoch(20)).isoformat()

    # Down for longer than STALE_FOR: unavailable.
    board["answers"] = [error_answer({"feed": "volan", "departures": []}, PLANNER_UNAVAILABLE)]
    freezer.tick(departure.STALE_FOR + 1)
    async_fire_time_changed(hass)
    await hass.async_block_till_done(wait_background_tasks=True)
    assert hass.states.get(ENTITY_ID).state == STATE_UNAVAILABLE


@needs_subentries
async def test_sensor_keeps_both_stands_through_failed_polls(hass, freezer, board) -> None:
    """A failed poll holds on to the rows known: with the bus gone from the
    first stand, the second one's call is still there after two of them."""
    freezer.move_to(NOW)
    trip = {"trip_id": "hkir:34"}
    board["answers"] = [{"feed": "volan", "departures": [_row(2.5, "34", **trip), _row(3.5, "34", **trip)]}]
    await _setup(hass, [_subentry()])

    async def poll() -> Any:
        freezer.tick(departure.SCAN_INTERVAL.total_seconds() + 1)
        async_fire_time_changed(hass)
        await hass.async_block_till_done(wait_background_tasks=True)
        return hass.states.get(ENTITY_ID)

    board["answers"] = [error_answer({"feed": "volan", "departures": []}, PLANNER_RATE_LIMITED)]
    for _ in range(2):
        state = await poll()
        assert state.state == dt_util.utc_from_timestamp(_epoch(2.5)).isoformat()
        assert len(state.attributes["departures"]) == 1
    state = await poll()
    assert state.state == dt_util.utc_from_timestamp(_epoch(3.5)).isoformat()


def _volan_index(card_assets) -> None:
    """Volán's index in www/: 7311 to Veszprém at 11:04, 11:20, 12:20 and
    12:40 every day (NOW is 11:00 in Budapest), an hour's ride."""
    index = {
        "s": [["hkir_1", DATA[departure.CONF_ORIGIN], "1"], ["hkir_2", DATA[departure.CONF_DESTINATION], "2"]],
        "c": [["1111111", "20261201", "20261231"]],
        "a": [[]],
        "r": [[]],
        "t": [[0, "7311", [0, 1], [m, m + 60]] for m in (664, 680, 740, 760)],
    }
    with gzip.open(card_assets / "volan-index.json.gz", "wt", encoding="utf-8") as fh:
        json.dump(index, fh)


@needs_subentries
async def test_sensor_without_internet_goes_on_from_the_timetable(hass, freezer, board, card_assets) -> None:
    """The rows known stand in for a blip and come first in a longer outage;
    the timetable goes on after them, and the live board is back at once."""
    _volan_index(card_assets)
    freezer.move_to(NOW)

    def rows() -> list[tuple[float, bool]]:
        listed = hass.states.get(ENTITY_ID).attributes["departures"]
        return [
            ((dt_util.parse_datetime(d["departure"]).timestamp() - _epoch(0)) / 60, d.get("timetable_only", False))
            for d in listed
        ]

    async def refresh(seconds: float) -> None:
        freezer.tick(seconds)
        async_fire_time_changed(hass)
        await hass.async_block_till_done(wait_background_tasks=True)

    live = {"feed": "volan", "departures": [_row(4, delay_s=360), _row(20, delay_s=120)]}
    board["answers"] = [live]
    await _setup(hass, [_subentry()])
    assert rows() == [(10, False), (22, False)]

    board["answers"] = [error_answer({"feed": "volan", "departures": []}, PLANNER_UNAVAILABLE)]
    await refresh(61)
    assert rows() == [(10, False), (22, False)]
    await refresh(departure.OUTAGE_AFTER)
    assert rows() == [(10, False), (22, False), (80, True)]
    assert "timetable_only" not in hass.states.get(ENTITY_ID).attributes
    # Longer than STALE_FOR: the timetable alone.
    await refresh(departure.STALE_FOR)
    assert rows() == [(20, True), (80, True), (100, True)]
    assert hass.states.get(ENTITY_ID).attributes["timetable_only"] is True
    # Our own request limit, used up by requests that hang, ends no outage.
    board["answers"] = [error_answer({"feed": "volan", "departures": []}, PLANNER_RATE_LIMITED)]
    await refresh(61)
    assert rows() == [(80, True), (100, True)]

    # A connection again: its board.
    board["answers"] = [{"feed": "volan", "departures": [_row(80, delay_s=60)]}]
    await refresh(61)
    assert rows() == [(81, False)]


async def test_get_departures_without_internet(hass, freezer, board, card_assets) -> None:
    _volan_index(card_assets)
    freezer.move_to(NOW)
    board["answers"] = [error_answer({"feed": "volan", "departures": []}, PLANNER_UNAVAILABLE)]
    await _setup(hass)
    data = {k: DATA[k] for k in (departure.CONF_FEED, departure.CONF_ORIGIN, departure.CONF_DESTINATION)}
    answer = await hass.services.async_call(
        DOMAIN, "get_departures", {**data, "limit": 2}, blocking=True, return_response=True
    )
    assert "error" not in answer
    assert [(d["line"], d["timetable_only"], d["realtime"]) for d in answer["departures"]] == [("7311", True, False)] * 2
    # A refusal that is no outage stays one.
    board["answers"] = [error_answer({"feed": "volan", "departures": []}, PLANNER_NO_STOP)]
    answer = await hass.services.async_call(DOMAIN, "get_departures", data, blocking=True, return_response=True)
    assert answer["error"] == PLANNER_NO_STOP


async def test_get_departures_of_a_board_cut_short(hass, freezer, board, monkeypatch) -> None:
    """None found among the departures looked at is not "no departures"."""
    freezer.move_to(NOW)
    monkeypatch.setattr(departure, "source", lambda *_args: (object(), None))
    await _setup(hass)
    data = {k: DATA[k] for k in (departure.CONF_ORIGIN, departure.CONF_DESTINATION)}
    answers = []
    for rows in ([], [_row(4)]):
        board["answers"] = [{"feed": "bkk", "departures": rows, "incomplete": True}]
        answers.append(await hass.services.async_call(
            DOMAIN, "get_departures", {**data, "feed": "bkk"}, blocking=True, return_response=True
        ))
    assert answers[0]["error"] == FUTAR_RATE_LIMITED and answers[0]["departures"] == []
    assert "error" not in answers[1] and len(answers[1]["departures"]) == 1


async def test_get_departures_of_a_stop_answered_in_part(hass, freezer, board, monkeypatch) -> None:
    """One of a BKK stop's areas failed: nothing at the others is not "no
    departures", and rows at them may not hold the next one."""
    freezer.move_to(NOW)
    monkeypatch.setattr(departure, "source", lambda *_args: (object(), None))
    await _setup(hass)
    asked = []

    async def timetable(_hass, _data, error, *, limited=False):
        asked.append((error, limited))
        return scheduled

    monkeypatch.setattr(departure, "async_timetable", timetable)

    async def ask(rows: list) -> dict:
        board["answers"] = [{"feed": "bkk", "departures": rows, "partial": ["BKK_F2"]}]
        data = {"feed": "bkk", "origin": "Kossuth Lajos utca"}
        return await hass.services.async_call(DOMAIN, "get_departures", data, blocking=True, return_response=True)

    scheduled = None
    answer = await ask([])
    assert answer["error"] == FUTAR_UNAVAILABLE and answer["departures"] == []
    scheduled = [{**_row(9), "timetable": True}]
    answer = await ask([])
    assert "error" not in answer and "partial" not in answer
    assert [d["timetable_only"] for d in answer["departures"]] == [True]
    # A departure that has just left stays on the board for a minute: no row.
    assert await ask([_row(-0.5)]) == answer
    assert asked == [(FUTAR_UNAVAILABLE, True)] * 3
    answer = await ask([_row(-0.5), _row(4)])
    assert answer["partial"] is True and len(answer["departures"]) == 1 and len(asked) == 3


async def test_planner_board_with_timetable_asks_nobody(hass, freezer, card_assets) -> None:
    """The scheduled board, also with the mavplusz.hu option off."""
    _volan_index(card_assets)
    freezer.move_to(NOW)
    await _setup(hass, mavplusz_on=False)
    data = {
        "feed": "volan",
        "origin": {"name": DATA[departure.CONF_ORIGIN]},
        "dest": {"name": DATA[departure.CONF_DESTINATION]},
    }
    answer = await hass.services.async_call(
        DOMAIN, "planner_board", {**data, "timetable": True}, blocking=True, return_response=True
    )
    assert answer["timetable"] is True
    assert [(r["dep"] - _epoch(0)) / 60 for r in answer["departures"]] == [4, 20, 80, 100]
    off = await hass.services.async_call(DOMAIN, "planner_board", data, blocking=True, return_response=True)
    assert off["error"] == PLANNER_OFF


@needs_subentries
async def test_sensor_keeps_the_rows_of_a_failed_stop_area(hass, freezer, board) -> None:
    """One of a BKK stop's areas fails: its known rows stand in, as a whole
    board's do, and not the other area's later departure alone."""
    freezer.move_to(NOW)

    def state_minutes() -> list[float]:
        attrs = hass.states.get(ENTITY_ID).attributes
        return [
            (dt_util.parse_datetime(d["departure"]).timestamp() - _epoch(0)) / 60 for d in attrs["departures"]
        ]

    async def refresh(seconds: float) -> None:
        freezer.tick(seconds)
        async_fire_time_changed(hass)
        await hass.async_block_till_done(wait_background_tasks=True)

    both = {"trip_id": "both"}
    whole = [_row(4, area="A"), _row(8, area="A", **both), _row(14, area="B"), _row(40, area="B")]
    board["answers"] = [{"feed": "volan", "departures": whole}]
    await _setup(hass, [_subentry()])
    assert state_minutes() == [4, 8, 14, 40]

    # A is down. B's rows are its new ones (the one at 14 is gone); a trip
    # that calls at both keeps its earlier call.
    partial = {"feed": "volan", "departures": [_row(10, area="B", **both), _row(41, area="B")], "partial": ["A"]}
    board["answers"] = [partial]
    await refresh(61)
    assert state_minutes() == [4, 8, 41]
    # Its rows leave when due.
    await refresh(5 * 60)
    assert state_minutes() == [8, 41]

    # A whole board again, then A down for longer than STALE_FOR: what is
    # known of it is too old, and B's rows are all there is.
    board["answers"] = [{"feed": "volan", "departures": [_row(35, area="A"), _row(41, area="B")]}]
    await refresh(61)
    assert state_minutes() == [35, 41]
    board["answers"] = [{**partial, "departures": [_row(41, area="B")]}]
    await refresh(61)
    assert state_minutes() == [35, 41]
    await refresh(departure.STALE_FOR)
    assert state_minutes() == [41]

    # B's trip calls at A too and is known of A alone. Then A is down and B
    # answers: the trip is at its earlier call there.
    board["answers"] = [{"feed": "volan", "departures": [_row(38, area="A", **both)], "partial": ["B"]}]
    await refresh(61)
    assert state_minutes() == [38, 41]
    board["answers"] = [{"feed": "volan", "departures": [_row(34, area="B", **both)], "partial": ["A"]}]
    await refresh(61)
    assert state_minutes() == [34]


@needs_subentries
async def test_sensor_does_not_take_a_failed_stop_area_for_no_departures(hass, freezer, board) -> None:
    freezer.move_to(NOW)

    async def refresh(seconds: float) -> str:
        freezer.tick(seconds)
        async_fire_time_changed(hass)
        await hass.async_block_till_done(wait_background_tasks=True)
        return hass.states.get(ENTITY_ID).state

    nothing = {"feed": "volan", "departures": [], "partial": ["A"]}
    board["answers"] = [nothing]
    await _setup(hass, [_subentry()])
    assert hass.states.get(ENTITY_ID).state == STATE_UNAVAILABLE
    board["answers"] = [{"feed": "volan", "departures": []}]
    assert await refresh(61) == STATE_UNKNOWN
    # A had nothing a moment ago: still none, for as long as rows would stand in.
    board["answers"] = [nothing]
    assert await refresh(61) == STATE_UNKNOWN
    assert await refresh(departure.STALE_FOR) == STATE_UNAVAILABLE


@needs_subentries
async def test_sensor_an_outage_after_a_failed_stop_area(hass, freezer, board) -> None:
    """Each row stands in for STALE_FOR from the answer it is from: a failed
    area's do not outlive that, and the other's are not cut short by it."""
    freezer.move_to(NOW)

    def lines() -> list[str]:
        return [d["line"] for d in hass.states.get(ENTITY_ID).attributes["departures"]]

    async def refresh(seconds: float) -> None:
        freezer.tick(seconds)
        async_fire_time_changed(hass)
        await hass.async_block_till_done(wait_background_tasks=True)

    a, b = _row(50, route="a", area="A"), _row(55, route="b", area="B")
    board["answers"] = [{"feed": "volan", "departures": [a, b]}]
    await _setup(hass, [_subentry()])
    board["answers"] = [{"feed": "volan", "departures": [b], "partial": ["A"]}]
    await refresh(departure.STALE_FOR - 120)
    assert lines() == ["a", "b"]

    # Everything is down: A's row is as old as the whole board, B's is new.
    board["answers"] = [error_answer({"feed": "volan", "departures": []}, PLANNER_UNAVAILABLE)]
    await refresh(61)
    assert lines() == ["a", "b"]
    await refresh(61)
    assert lines() == ["b"]
    await refresh(departure.STALE_FOR - 180)
    assert lines() == ["b"]
    await refresh(61)
    assert hass.states.get(ENTITY_ID).state == STATE_UNAVAILABLE


@needs_subentries
async def test_sensor_keeps_its_rows_while_the_planner_does_not_know_the_stop(hass, freezer, board) -> None:
    """A planner reloading its timetable knows none of its stops for a while:
    the departures known stay, for STALE_FOR."""
    freezer.move_to(NOW)
    board["answers"] = [{"feed": "volan", "departures": [_row(50)]}]
    await _setup(hass, [_subentry()])
    known = hass.states.get(ENTITY_ID).state
    board["answers"] = [error_answer({"feed": "volan", "departures": []}, PLANNER_NO_STOP)]
    for seconds, state in ((61, known), (departure.STALE_FOR, STATE_UNAVAILABLE)):
        freezer.tick(seconds)
        async_fire_time_changed(hass)
        await hass.async_block_till_done(wait_background_tasks=True)
        assert hass.states.get(ENTITY_ID).state == state


@needs_subentries
async def test_sensor_without_departures_is_unknown(hass, freezer, board) -> None:
    freezer.move_to(NOW)
    board["answers"] = [{"feed": "volan", "departures": []}]
    await _setup(hass, [_subentry()])
    state = hass.states.get(ENTITY_ID)
    assert state.state == STATE_UNKNOWN
    assert state.attributes["departures"] == []


@needs_subentries
async def test_sensor_with_the_option_off_asks_nothing(hass, board) -> None:
    board["answers"] = [{"feed": "volan", "departures": [_row(4)]}]
    await _setup(hass, [_subentry()], mavplusz_on=False)
    assert hass.states.get(ENTITY_ID).state == STATE_UNAVAILABLE
    assert board["calls"] == []


@pytest.mark.parametrize("lang", ["en", "hu"])
def test_departure_strings_are_translated(lang) -> None:
    import json
    from pathlib import Path

    import custom_components.hungarian_transport as integration

    data = json.loads(
        (Path(integration.__file__).parent / "translations" / f"{lang}.json").read_text(encoding="utf-8")
    )
    sub = data["config_subentries"][departure.SUBENTRY_DEPARTURE]
    assert sub["initiate_flow"]["user"] and sub["initiate_flow"]["reconfigure"]
    assert sub["step"]["user"]["data"][departure.CONF_FEED]
    for key in (departure.CONF_ORIGIN, departure.CONF_DESTINATION,
                departure.CONF_MINUTES_AFTER, departure.CONF_ROUTES):
        assert sub["step"]["stops"]["data"][key]
    assert {
        "stop_not_found", "same_stop", "cannot_connect", "unknown_feed",
        "timetable_stop_not_found", "timetable_unavailable",
    } <= set(sub["error"])
    assert {"not_loaded", "mavplusz_off", "no_futar_key", "already_configured", "reconfigure_successful"} <= set(
        sub["abort"]
    )
    assert set(data["selector"]["departure_feed"]["options"]) == set(departure.FEED_OPTIONS)
    assert data["entity"]["sensor"]["next_departure"]["name"]


async def test_bkk_goes_on_from_its_timetable_only_while_futar_is_down(hass) -> None:
    asked = []

    class Fallback:
        async def query(self, feed, origin, dest, minutes, **kwargs):
            asked.append((feed, origin.name, dest and dest.name))
            return {"feed": feed, "departures": [_row(4)], "timetable": True}

    hass.data.setdefault(DOMAIN, {})[departure.FALLBACK] = Fallback()
    data = {departure.CONF_FEED: departure.FEED_BKK, departure.CONF_ORIGIN: "Oktogon M"}
    rows = await departure.async_timetable(hass, data, FUTAR_UNAVAILABLE)
    assert [row["timetable"] for row in rows] == [True]
    assert asked == [("bkk", "Oktogon M", None)]
    for error in (PLANNER_UNAVAILABLE, FUTAR_RATE_LIMITED, None):
        assert await departure.async_timetable(hass, data, error) is None
