"""Events of the next departure sensors, for automations.

- Delay: one of the sensor's next departures (departure.LISTED, the ones its
  "departures" attribute lists) got DELAY_STEP minutes late, or another
  DELAY_STEP later than when the event last told of it. Its attributes are
  the departure's (departure.describe), and "departures" lists them all when
  several got late at once. A delay that shrinks, or swings about a step,
  tells nothing new.
- Disruption (BKK only: the planner's boards carry no alerts): FUTÁR put out
  an alert about one of those departures or the stop that it did not have
  before. One about the stop is told with no departure on the board too,
  then without a departure's attributes.

One pair per subentry, on the sensor's own device and board (one
DepartureCoordinator: nothing more is asked). What is late or disrupted when
Home Assistant starts or the integration reloads is taken as known, and the
alerts known before are kept (_DisruptionStored: those of a line that does
not run just then), so a restart sends nothing twice. The timetable that stands in for a source out
of reach knows of neither.
"""
from __future__ import annotations

from collections.abc import Mapping, Sequence
import time
from typing import Any

from homeassistant.components.event import EventEntity
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers.device_registry import DeviceEntryType, DeviceInfo
from homeassistant.helpers.entity_platform import AddEntitiesCallback
from homeassistant.helpers.restore_state import ExtraStoredData
from homeassistant.helpers.update_coordinator import CoordinatorEntity

from . import departure, timetable_departure
from .const import DOMAIN
from .planner_board import LOOP_GAP

EVENT_DELAYED = "delayed"
EVENT_DISRUPTION = "disruption"
DELAY_STEP = 5
# A departure is forgotten so long after it left, an alert so long after a
# board last had it: FUTÁR drops one from some answers and brings it back.
FORGET_DEPARTURE = 3600
# A week and a day for an alert: a line that runs on weekdays, or on Sundays
# only, is off the board for days while its alert stays in force.
FORGET_ALERT = 8 * 24 * 3600
# The known alerts' key in the entity's stored data.
STORED_ALERTS = "alerts_seen"
# The first board is waited for so long to be a whole one (_can_start).
START_WAIT = 10 * 60


class Delays:
    """Which departures are late, and how late the last event said."""

    def __init__(self) -> None:
        # (trip, scheduled departure) -> (steps told, last departure time)
        self._told: dict[tuple[Any, Any], tuple[int, float]] = {}

    def _key(self, row: Mapping[str, Any]) -> tuple[Any, Any]:
        """The departure a row is. A trip leaving another stand of the stop
        within LOOP_GAP is the one told of at the first (the board goes on to
        that stand once the first has left: planner_board.one_call); later
        it is a loop's next visit."""
        trip, sched = row.get("trip_id"), row.get("sched")
        if trip and sched is not None:
            for key in self._told:
                if key[0] == trip and key[1] is not None and abs(key[1] - sched) < LOOP_GAP:
                    return key
        return (trip or row.get("route"), sched)

    def check(self, rows: Sequence[Mapping[str, Any]], now: float) -> list[Mapping[str, Any]]:
        """The rows that got a step later since the last check."""
        out = []
        for row in rows:
            delay = row.get("delay")
            if not isinstance(delay, (int, float)) or isinstance(delay, bool):
                continue
            key = self._key(row)
            # The minutes the sensor shows (departure.describe).
            step = max(0, round(delay / 60)) // DELAY_STEP
            told = self._told.get(key, (0, 0.0))[0]
            if step > told:
                out.append(row)
            self._told[key] = (max(step, told), row["dep"])
        self._told = {key: hit for key, hit in self._told.items() if now - hit[1] < FORGET_DEPARTURE}
        return out


class Alerts:
    """The alerts the boards have had."""

    def __init__(self) -> None:
        self._seen: dict[str, float] = {}

    def check(self, rows: Sequence[Mapping[str, Any]], now: float) -> list[tuple[str, Mapping[str, Any]]]:
        """The alerts new since the last check, each with its first departure."""
        out = []
        for row in rows:
            for text in row.get("alerts") or ():
                if text not in self._seen:
                    out.append((text, row))
                self._seen[text] = now
        self._seen = {text: at for text, at in self._seen.items() if now - at < FORGET_ALERT}
        return out

    def in_force(self, texts: Sequence[str], now: float) -> None:
        """Alerts a board has beyond its rows: the known ones are not forgotten."""
        self._seen.update({text: now for text in texts if text in self._seen})

    def stored(self) -> dict[str, float]:
        """What restore() takes: alert -> when a board last had it."""
        return dict(self._seen)

    def restore(self, stored: Any, now: float) -> None:
        """The alerts known before a restart, anything else passed over."""
        if not isinstance(stored, Mapping):
            return
        for text, at in stored.items():
            if (
                isinstance(text, str)
                and isinstance(at, (int, float))
                and not isinstance(at, bool)
                and now - FORGET_ALERT < at
                and text not in self._seen
            ):
                # A clock that was ahead must not keep one for longer.
                self._seen[text] = min(at, now)


class _DisruptionStored(ExtraStoredData):
    """What Home Assistant keeps of a disruption event across restarts: the
    event entity's own data, and the alerts known."""

    def __init__(self, event: ExtraStoredData, alerts: Mapping[str, float]) -> None:
        self._event = event
        self._alerts = dict(alerts)

    def as_dict(self) -> dict[str, Any]:
        return {**self._event.as_dict(), STORED_ALERTS: self._alerts}


async def async_setup_entry(
    hass: HomeAssistant, entry: ConfigEntry, async_add_entities: AddEntitiesCallback
) -> None:
    # Home Assistant before 2025.3 has no subentries: none there.
    for subentry_id, subentry in getattr(entry, "subentries", {}).items():
        if subentry.subentry_type != departure.SUBENTRY_DEPARTURE:
            continue
        feed = subentry.data.get(departure.CONF_FEED)
        if feed in timetable_departure.FEEDS:
            # A timetable has no live times.
            continue
        coordinator = departure.shared_coordinator(hass, entry, subentry_id, subentry.data)
        entities: list[EventEntity] = [DelayEvent(coordinator, entry, subentry_id, subentry.title)]
        if feed == departure.FEED_BKK:
            entities.append(DisruptionEvent(coordinator, entry, subentry_id, subentry.title))
        async_add_entities(entities, config_subentry_id=subentry_id)


class _DepartureEvent(CoordinatorEntity[departure.DepartureCoordinator], EventEntity):
    """An event of a next departure sensor's board."""

    _attr_has_entity_name = True
    _key: str

    def __init__(
        self, coordinator: departure.DepartureCoordinator, entry: ConfigEntry, subentry_id: str, name: str
    ) -> None:
        super().__init__(coordinator)
        self._attr_translation_key = self._key
        self._attr_unique_id = f"{entry.entry_id}_{subentry_id}_{self._key}"
        self._attr_device_info = DeviceInfo(
            identifiers={(DOMAIN, subentry_id)},
            name=name,
            entry_type=DeviceEntryType.SERVICE,
        )
        # Whether a live board was seen: the first one is only taken note of,
        # all of it: a later row of it is no news once it is among the listed.
        self._started = False
        # When the first live board came that was not the whole one.
        self._waiting: float | None = None

    @property
    def available(self) -> bool:
        """Always: coming back from unavailable would look like an event to
        an automation on the entity's state."""
        return True

    async def async_added_to_hass(self) -> None:
        await super().async_added_to_hass()
        # The sensor's first board may be in already.
        self._look()

    @callback
    def _handle_coordinator_update(self) -> None:
        if self._look():
            self.async_write_ha_state()

    def _look(self) -> bool:
        """Read the board; whether it had an event to tell."""
        if self.coordinator.data is None or not self.coordinator.last_update_success:
            return False
        now = time.time()
        if not self._started and not self._can_start(now):
            return False
        shown = departure.upcoming(self.coordinator.data, now)
        if self._started:
            shown = shown[: departure.LISTED]
        rows = [row for row in shown if not row.get("timetable")]
        if shown and not rows:
            return False
        found = self._found(rows, now)
        started, self._started = self._started, True
        if not started or found is None:
            return False
        settings = self.coordinator.settings
        where = {key: settings.get(key) for key in (departure.CONF_ORIGIN, departure.CONF_DESTINATION)}
        self._trigger_event(self._attr_event_types[0], {**{k: v for k, v in where.items() if v}, **found})
        return True

    def _can_start(self, now: float) -> bool:
        """Whether the board tells all there is to take note of: not one with
        a failed stop area or trips still to look at, whose old delays and
        alerts would come as new with the next one. Waited for START_WAIT at
        most: an area that never answers must not silence the others'."""
        if self.coordinator.whole is None:
            return False
        if self.coordinator.whole:
            return True
        if self._waiting is None:
            self._waiting = now
        return now - self._waiting >= START_WAIT

    def _found(self, rows: Sequence[Mapping[str, Any]], now: float) -> dict[str, Any] | None:
        """The event's attributes, None for no event."""
        raise NotImplementedError


class DelayEvent(_DepartureEvent):
    """A departure got late, or later."""

    _key = "departure_delay"
    _attr_event_types = [EVENT_DELAYED]

    def __init__(self, *args: Any) -> None:
        super().__init__(*args)
        self._delays = Delays()

    def _found(self, rows: Sequence[Mapping[str, Any]], now: float) -> dict[str, Any] | None:
        late = [departure.describe(row) for row in self._delays.check(rows, now)]
        return {**late[0], "departures": late} if late else None


class DisruptionEvent(_DepartureEvent):
    """A new alert about the departures or the stop."""

    _key = "departure_disruption"
    _attr_event_types = [EVENT_DISRUPTION]

    def __init__(self, *args: Any) -> None:
        super().__init__(*args)
        self._alerts = Alerts()

    @property
    def extra_restore_state_data(self) -> ExtraStoredData:
        return _DisruptionStored(super().extra_restore_state_data, self._alerts.stored())

    async def async_added_to_hass(self) -> None:
        # Before the first board is looked at: at a restart in the night the
        # lines of the day are not on it, and their alerts are old ones.
        if (stored := await self.async_get_last_extra_data()) is not None:
            self._alerts.restore(stored.as_dict().get(STORED_ALERTS), time.time())
        await super().async_added_to_hass()

    def _can_start(self, now: float) -> bool:
        # mavplusz.hu's board, in FUTÁR's place, has no alerts: after it every
        # one in force would look new.
        return super()._can_start(now) and self.coordinator.alerts_known

    def _found(self, rows: Sequence[Mapping[str, Any]], now: float) -> dict[str, Any] | None:
        # The stop's own come last: one a departure has too is told with it.
        stop: dict[str, Any] = {"alerts": self.coordinator.stop_alerts}
        self._alerts.in_force(self.coordinator.all_alerts, now)
        if not self._started:
            # A line whose next departure is further down than the board goes
            # may have had its alert for days: no news when it comes up.
            rows = [*rows, {"alerts": self.coordinator.all_alerts}]
        new = self._alerts.check([*rows, stop], now)
        if not new:
            return None
        about = new[0][1]
        return {**({} if about is stop else departure.describe(about)), "alerts": [text for text, _row in new]}
