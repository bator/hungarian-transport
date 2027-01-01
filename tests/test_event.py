"""The events of the next departure sensors (event.py)."""
from __future__ import annotations

from datetime import timedelta
import json
from pathlib import Path
from typing import Any

import pytest
from pytest_homeassistant_custom_component.common import async_fire_time_changed

from homeassistant.const import STATE_UNKNOWN
from homeassistant.helpers import entity_registry as er
from homeassistant.util import dt as dt_util

from custom_components.hungarian_transport import departure, event
from custom_components.hungarian_transport.responses import FUTAR_UNAVAILABLE, PLANNER_UNAVAILABLE, error_answer

from .test_departure import DATA, NOW, _epoch, _row, _setup, board, needs_subentries  # noqa: F401 - the fixture

BASE = "szekesfehervar_autobusz_allomas_veszprem_autobusz_allomas"
DELAY = f"event.{BASE}_delay"
DISRUPTION = f"event.{BASE}_disruption"


def _subentry(**data: Any) -> dict[str, Any]:
    return {
        "data": {**DATA, **data},
        "subentry_type": departure.SUBENTRY_DEPARTURE,
        "title": departure.title(DATA),
        "unique_id": None,
    }


def _rows(*rows: dict[str, Any]) -> dict[str, Any]:
    return {"feed": "volan", "departures": list(rows)}


async def _next_poll(hass, freezer) -> None:
    freezer.tick(departure.SCAN_INTERVAL + timedelta(seconds=1))
    async_fire_time_changed(hass, dt_util.utcnow())
    await hass.async_block_till_done(wait_background_tasks=True)


def test_a_delay_is_told_at_each_step_and_once() -> None:
    delays = event.Delays()

    def told(minutes: float, now: float = _epoch(0)) -> bool:
        return bool(delays.check([_row(20, delay_s=int(minutes * 60))], now))

    # 0, 4: no event; 5 is; swinging about the step or less is not; 10 is.
    assert [told(m) for m in (0, 4, 5, 4, 5, 9, 10, 2, 14, 15)] == [
        False, False, True, False, False, False, True, False, False, True,
    ]
    # Another day's run of the trip is another departure.
    assert delays.check([{**_row(20, delay_s=360), "sched": _epoch(20 + 24 * 60)}], _epoch(0))
    # An hour after it left a departure is forgotten.
    delays.check([], _epoch(20 + 24 * 60 + 90))
    assert not delays._told


def test_a_trip_at_the_next_stand_is_the_departure_told_already() -> None:
    delays = event.Delays()
    first, second = (_row(at, delay_s=600, trip_id="hkir:34") for at in (20, 21))
    assert delays.check([first], _epoch(0)) == [first]
    # The bus left the first stand: the board goes on to its next one.
    assert delays.check([second], _epoch(31)) == []
    later = {**second, "delay": 900}
    assert delays.check([later], _epoch(32)) == [later]
    # A loop's visit after LOOP_GAP is another departure.
    loop = _row(35, delay_s=600, trip_id="hkir:34")
    assert delays.check([loop], _epoch(36)) == [loop]


def test_a_row_without_a_delay_is_passed_over() -> None:
    assert event.Delays().check([{**_row(5), "delay": None}, {**_row(6), "delay": True}], _epoch(0)) == []


def test_an_alert_is_told_once_though_an_answer_lacks_it() -> None:
    alerts = event.Alerts()
    row = _row(5, alerts=["Pótlóbusz"])
    assert [text for text, _row_ in alerts.check([row, _row(9, alerts=["Pótlóbusz", "Terelés"])], 0)] == [
        "Pótlóbusz", "Terelés",
    ]
    assert alerts.check([], 60) == []
    assert alerts.check([row], 120) == []
    assert alerts.check([row], 120 + event.FORGET_ALERT + 1) == []
    alerts.check([], 3 * event.FORGET_ALERT)
    assert len(alerts.check([row], 3 * event.FORGET_ALERT)) == 1
    # One a board still has, further down than its rows go, is not forgotten;
    # one it only has there is not known by that.
    late = 3 * event.FORGET_ALERT + 60
    alerts.in_force(["Pótlóbusz", "Terelés"], late)
    alerts.check([], late + event.FORGET_ALERT - 1)
    assert [text for text, _row_ in alerts.check([_row(5, alerts=["Pótlóbusz", "Terelés"])], late + event.FORGET_ALERT - 1)] == [
        "Terelés"
    ]


def test_an_alert_of_a_weekday_line_is_known_over_a_long_weekend() -> None:
    alerts = event.Alerts()
    row = _row(5, alerts=["A 9-es terelt útvonalon"])
    assert len(alerts.check([row], 0)) == 1
    day = 24 * 3600
    # Friday to Tuesday, and a Sunday line's week.
    for now in (4 * day, 11 * day):
        alerts.check([], now - 60)
        assert alerts.check([row], now) == []


def test_restored_alerts_are_checked() -> None:
    alerts = event.Alerts()
    now = 100 * event.FORGET_ALERT
    alerts.restore({"Régi": now - 60, "Lejárt": now - event.FORGET_ALERT, "Jövő": now + 1e9, "Rossz": "x", "Igaz": True}, now)
    assert alerts.stored() == {"Régi": now - 60, "Jövő": now}
    for bad in (None, [], "x"):
        alerts.restore(bad, now)
    assert len(alerts.stored()) == 2


@needs_subentries
async def test_a_night_restart_tells_no_old_alert_in_the_morning(hass, freezer, board, monkeypatch) -> None:  # noqa: F811
    """Restarted when a line does not run: its alert, known before, is no
    news when its first departure comes up."""
    freezer.move_to(NOW)
    monkeypatch.setattr(departure, "source", lambda *_args: (object(), None))
    board["answers"] = [_rows(_row(20, alerts=["Régi"]))]
    entry = await _setup(hass, [_subentry(feed="bkk")])
    board["answers"] = [
        _rows(_row(30)),
        _rows(_row(30), _row(40, alerts=["Régi"])),
        _rows(_row(30), _row(40, alerts=["Régi", "Új"])),
    ]
    assert await hass.config_entries.async_reload(entry.entry_id)
    await hass.async_block_till_done(wait_background_tasks=True)
    await _next_poll(hass, freezer)
    assert hass.states.get(DISRUPTION).state == STATE_UNKNOWN
    await _next_poll(hass, freezer)
    state = hass.states.get(DISRUPTION)
    assert state.attributes["alerts"] == ["Új"]
    # Nor does the entity's own state get lost by it.
    assert await hass.config_entries.async_reload(entry.entry_id)
    await hass.async_block_till_done(wait_background_tasks=True)
    assert hass.states.get(DISRUPTION).state == state.state
    assert hass.states.get(DISRUPTION).attributes["alerts"] == ["Új"]


@needs_subentries
async def test_delay_event(hass, freezer, board) -> None:  # noqa: F811
    freezer.move_to(NOW)
    board["answers"] = [
        _rows(_row(20, delay_s=600), _row(40)),
        _rows(_row(20, delay_s=600), _row(40, delay_s=360), _row(50, delay_s=420)),
        error_answer({"feed": "volan", "departures": []}, PLANNER_UNAVAILABLE, "down"),
        _rows(_row(20, delay_s=600), _row(40, delay_s=360), _row(50, delay_s=420)),
        _rows(_row(40, delay_s=660)),
    ]
    await _setup(hass, [_subentry()])
    # Late already at the start: known, not told.
    assert hass.states.get(DELAY).state == STATE_UNKNOWN
    # The sensor and its event ask one board.
    assert len(board["calls"]) == 1

    await _next_poll(hass, freezer)
    assert len(board["calls"]) == 2
    state = hass.states.get(DELAY)
    assert state.state != STATE_UNKNOWN
    attrs = state.attributes
    assert attrs["event_type"] == event.EVENT_DELAYED
    assert (attrs["delay"], attrs["line"], attrs["origin"], attrs["destination"]) == (
        6, "7311", DATA[departure.CONF_ORIGIN], DATA[departure.CONF_DESTINATION],
    )
    assert [row["delay"] for row in attrs["departures"]] == [6, 7]

    # Neither a failed poll nor the same delays after it change the state.
    for _ in range(2):
        await _next_poll(hass, freezer)
        assert hass.states.get(DELAY) is state or hass.states.get(DELAY).last_updated == state.last_updated

    await _next_poll(hass, freezer)
    assert hass.states.get(DELAY).attributes["delay"] == 11
    assert hass.states.get(DELAY).state != state.state


@needs_subentries
async def test_a_timetable_standing_in_is_no_start(hass, freezer, board, monkeypatch) -> None:  # noqa: F811
    """The source is out of reach at the start: the delays of the first live
    board are what the restart found, not news."""
    freezer.move_to(NOW)

    async def scheduled(*_args, **_kwargs):
        return [{**_row(20), "timetable": True}]

    monkeypatch.setattr(departure, "async_timetable", scheduled)
    board["answers"] = [
        error_answer({"feed": "volan", "departures": []}, PLANNER_UNAVAILABLE, "down"),
        _rows(_row(20, delay_s=600)),
        _rows(_row(20, delay_s=900)),
    ]
    await _setup(hass, [_subentry()])
    await _next_poll(hass, freezer)
    assert hass.states.get(DELAY).state == STATE_UNKNOWN
    await _next_poll(hass, freezer)
    assert hass.states.get(DELAY).attributes["delay"] == 15


@needs_subentries
@pytest.mark.parametrize("cut", [{"incomplete": True}, {"partial": ["A"]}])
async def test_a_board_not_whole_is_no_start(hass, freezer, board, monkeypatch, cut) -> None:  # noqa: F811
    """What the first board had not come to yet, or its failed stop area has,
    is no news with the next one."""
    freezer.move_to(NOW)
    monkeypatch.setattr(departure, "source", lambda *_args: (object(), None))
    board["answers"] = [
        {**_rows(), **cut},
        _rows(_row(20, delay_s=600, alerts=["Régi"])),
        _rows(_row(20, delay_s=900, alerts=["Régi", "Új"])),
    ]
    await _setup(hass, [_subentry(feed="bkk")])
    await _next_poll(hass, freezer)
    assert [hass.states.get(e).state for e in (DELAY, DISRUPTION)] == [STATE_UNKNOWN] * 2
    await _next_poll(hass, freezer)
    assert hass.states.get(DELAY).attributes["delay"] == 15
    assert hass.states.get(DISRUPTION).attributes["alerts"] == ["Új"]


@needs_subentries
async def test_a_board_never_whole_does_not_silence_the_events(hass, freezer, board, monkeypatch) -> None:  # noqa: F811
    """A stop area that never answers is waited for START_WAIT."""
    freezer.move_to(NOW)
    monkeypatch.setattr(departure, "source", lambda *_args: (object(), None))
    late = {**_rows(_row(50, delay_s=600)), "partial": ["A"]}
    board["answers"] = [late]
    await _setup(hass, [_subentry(feed="bkk")])
    freezer.tick(event.START_WAIT)
    await _next_poll(hass, freezer)
    assert hass.states.get(DELAY).state == STATE_UNKNOWN
    board["answers"] = [{**_rows(_row(50, delay_s=900)), "partial": ["A"]}]
    await _next_poll(hass, freezer)
    assert hass.states.get(DELAY).attributes["delay"] == 15


@needs_subentries
async def test_disruption_event_of_a_bkk_sensor(hass, freezer, board, monkeypatch) -> None:  # noqa: F811
    freezer.move_to(NOW)
    monkeypatch.setattr(departure, "source", lambda *_args: (object(), None))
    board["answers"] = [
        _rows(_row(20, alerts=["Régi"])),
        _rows(_row(20, alerts=["Régi", "Új"]), _row(30, alerts=["Másik"])),
        _rows(_row(20, alerts=["Új"])),
    ]
    await _setup(hass, [_subentry(feed="bkk")])
    assert hass.states.get(DISRUPTION).state == STATE_UNKNOWN
    await _next_poll(hass, freezer)
    state = hass.states.get(DISRUPTION)
    assert state.attributes["event_type"] == event.EVENT_DISRUPTION
    assert state.attributes["alerts"] == ["Új", "Másik"]
    await _next_poll(hass, freezer)
    assert hass.states.get(DISRUPTION).state == state.state


@needs_subentries
async def test_an_alert_further_down_the_first_board_is_no_news(hass, freezer, board, monkeypatch) -> None:  # noqa: F811
    """A busy stop's first board lists its next departures only: the alert of
    a line further down was in force at the start."""
    freezer.move_to(NOW)
    monkeypatch.setattr(departure, "source", lambda *_args: (object(), None))
    board["answers"] = [
        {**_rows(_row(20)), "all_alerts": ["Régi"]},
        {**_rows(_row(20, alerts=["Régi"])), "all_alerts": ["Régi", "Új"]},
        {**_rows(_row(20, alerts=["Régi", "Új"])), "all_alerts": ["Régi", "Új"]},
    ]
    await _setup(hass, [_subentry(feed="bkk")])
    await _next_poll(hass, freezer)
    assert hass.states.get(DISRUPTION).state == STATE_UNKNOWN
    # One that came later is told once a listed departure has it.
    await _next_poll(hass, freezer)
    assert hass.states.get(DISRUPTION).attributes["alerts"] == ["Új"]


@needs_subentries
async def test_a_board_without_futars_alerts_starts_no_disruption_event(hass, freezer, board, monkeypatch) -> None:  # noqa: F811
    """Started during FUTÁR's outage, on mavplusz.hu's board: the alerts in
    force once FUTÁR is back are no news."""
    freezer.move_to(NOW)
    monkeypatch.setattr(departure, "source", lambda *_args: (object(), None))
    board["answers"] = [
        {**_rows(_row(20)), "no_alerts": True},
        _rows(_row(20, alerts=["Régi"])),
        # Another outage in between forgets nothing.
        {**_rows(_row(20)), "no_alerts": True},
        _rows(_row(20, alerts=["Régi"])),
        _rows(_row(20, alerts=["Régi", "Új"])),
    ]
    await _setup(hass, [_subentry(feed="bkk")])
    for _ in range(3):
        await _next_poll(hass, freezer)
        assert hass.states.get(DISRUPTION).state == STATE_UNKNOWN
    await _next_poll(hass, freezer)
    assert hass.states.get(DISRUPTION).attributes["alerts"] == ["Új"]


@needs_subentries
async def test_an_empty_timetable_starts_no_disruption_event(hass, freezer, board, monkeypatch) -> None:  # noqa: F811
    """Started without internet at an hour the stored timetable has nothing
    for: an empty board that says nothing of alerts."""
    freezer.move_to(NOW)
    monkeypatch.setattr(departure, "source", lambda *_args: (object(), None))

    async def empty(*_args):
        return []

    monkeypatch.setattr(departure, "async_timetable", empty)
    board["answers"] = [
        {**_rows(), "error": FUTAR_UNAVAILABLE},
        _rows(_row(20, alerts=["Régi"])),
        _rows(_row(20, alerts=["Régi", "Új"])),
    ]
    await _setup(hass, [_subentry(feed="bkk")])
    assert hass.states.get(DISRUPTION).state == STATE_UNKNOWN
    await _next_poll(hass, freezer)
    assert hass.states.get(DISRUPTION).state == STATE_UNKNOWN
    await _next_poll(hass, freezer)
    assert hass.states.get(DISRUPTION).attributes["alerts"] == ["Új"]


@needs_subentries
async def test_what_the_first_board_had_further_down_is_no_news(hass, freezer, board, monkeypatch) -> None:  # noqa: F811
    """The sixth departure is late and disrupted at the start: it is not told
    once it is among the listed ones."""
    freezer.move_to(NOW)
    monkeypatch.setattr(departure, "source", lambda *_args: (object(), None))
    sixth = _row(70, delay_s=600, alerts=["Régi"])
    board["answers"] = [
        _rows(*(_row(at) for at in range(20, 20 + departure.LISTED)), sixth),
        _rows(sixth),
    ]
    await _setup(hass, [_subentry(feed="bkk")])
    await _next_poll(hass, freezer)
    assert [hass.states.get(e).state for e in (DELAY, DISRUPTION)] == [STATE_UNKNOWN, STATE_UNKNOWN]


@needs_subentries
async def test_an_alert_about_the_stop_needs_no_departure(hass, freezer, board, monkeypatch) -> None:  # noqa: F811
    freezer.move_to(NOW)
    monkeypatch.setattr(departure, "source", lambda *_args: (object(), None))
    board["answers"] = [
        {**_rows(), "stop_alerts": ["Régi"]},
        {**_rows(), "stop_alerts": ["Régi", "A megálló nem üzemel"]},
        {**_rows(_row(20, alerts=["A megálló nem üzemel"])), "stop_alerts": ["Régi", "A megálló nem üzemel"]},
    ]
    await _setup(hass, [_subentry(feed="bkk")])
    assert hass.states.get(DISRUPTION).state == STATE_UNKNOWN
    await _next_poll(hass, freezer)
    state = hass.states.get(DISRUPTION)
    assert state.attributes["alerts"] == ["A megálló nem üzemel"]
    assert state.attributes["origin"] == DATA[departure.CONF_ORIGIN]
    assert "departure" not in state.attributes
    await _next_poll(hass, freezer)
    assert hass.states.get(DISRUPTION).state == state.state


@needs_subentries
@pytest.mark.parametrize(("feed", "events"), [("volan", ["departure_delay"]), ("mav", ["departure_delay"]),
                                              ("budaors", []), ("bkk", ["departure_delay", "departure_disruption"])])
async def test_which_events_an_operator_has(hass, freezer, board, feed, events) -> None:  # noqa: F811
    freezer.move_to(NOW)
    board["answers"] = [_rows()]
    await _setup(hass, [_subentry(feed=feed)])
    found = [e for e in er.async_get(hass).entities.values() if e.domain == "event"]
    assert sorted(e.translation_key for e in found) == events


def test_event_strings_and_icons() -> None:
    folder = Path(event.__file__).parent
    keys = {event.DelayEvent._key: event.EVENT_DELAYED, event.DisruptionEvent._key: event.EVENT_DISRUPTION}
    assert set(json.loads((folder / "icons.json").read_text(encoding="utf-8"))["entity"]["event"]) == set(keys)
    shown = {"origin", "destination", "alerts", "departures", *departure.describe(_row(5, delay_s=60, train="1"))}
    for lang in ("en", "hu"):
        strings = json.loads((folder / "translations" / f"{lang}.json").read_text(encoding="utf-8"))["entity"]["event"]
        assert set(strings) == set(keys)
        for key, kind in keys.items():
            attrs = strings[key]["state_attributes"]
            assert attrs["event_type"]["state"][kind]
            assert shown - set(attrs) <= {"alerts", "departures"}, (lang, key, shown - set(attrs))
