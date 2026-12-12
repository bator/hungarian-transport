"""Next departure sensors: the next departure between two stops, for automations.

Each sensor is a subentry of the integration's entry (Home Assistant
2025.3 or newer: Settings, Devices & services, Hungarian transport, "Add
next departure sensor"): an operator (FEEDS: Volán, MÁV or a city network
mavplusz.hu carries), an origin and optionally a destination, named as
mavplusz.hu names the stop ("Székesfehérvár, autóbusz-állomás",
"Budapest-Kelenföld", for a city network "Pécs, Árkád" or "Árkád"), a
look-ahead and optionally the lines to keep.

The board is the cards' own (planner_board.PlannerDepartures, the
planner_board service's): the same cache, the same limit, the same "Ask
mavplusz.hu" option; the stops are looked up by name (planner_board.by_name).
Asked every SCAN_INTERVAL while the sensor exists. The state is the next
departure's time (a timestamp: live when the planner has it), its line,
headsign, delay, platform and ride time are attributes, and so are the next
few after it (departures).

BKK (FUTÁR) and the operators the planner lacks (planner_board.FEEDS) have no
such sensor yet.
"""
from __future__ import annotations

from collections.abc import Mapping, Sequence
from datetime import datetime, timedelta
import logging
import time
from typing import Any

from homeassistant.components.sensor import SensorDeviceClass, SensorEntity
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant
from homeassistant.helpers.device_registry import DeviceEntryType, DeviceInfo
from homeassistant.helpers.update_coordinator import (
    CoordinatorEntity,
    DataUpdateCoordinator,
    UpdateFailed,
)
from homeassistant.util import dt as dt_util

from . import planner_board
from .const import CONF_MAVPLUSZ, DEFAULT_MAVPLUSZ, DOMAIN
from .responses import PLANNER_RATE_LIMITED, PLANNER_UNAVAILABLE

_LOGGER = logging.getLogger(__name__)

SUBENTRY_DEPARTURE = "departure"
# hass.data[DOMAIN][PLANNER]: the planner_board service's PlannerDepartures.
PLANNER = "planner_departures"

CONF_FEED = "feed"
CONF_ORIGIN = "origin"
CONF_DESTINATION = "destination"
CONF_MINUTES_AFTER = "minutes_after"
CONF_ROUTES = "routes"
DEFAULT_MINUTES_AFTER = 180
# The sensor's name and attributes (entity.sensor.next_departure).
TRANSLATION_KEY = "next_departure"
# The operator list's labels (selector.departure_feed in translations/).
FEED_SELECTOR = "departure_feed"

# The operators a sensor may name: the planner's (planner_board.FEEDS), one
# entry for MÁV and GYSEV (one planner feed) and none for the Volánbusz town
# networks (the Volán feed's).
FEED_OPTIONS: tuple[str, ...] = tuple(
    feed for feed in planner_board.FEEDS if feed != "gysev"
)

SCAN_INTERVAL = timedelta(seconds=60)
# Rows asked: the next departure and the few after it.
LIMIT = 10
LISTED = 5
# While the planner is busy or down, the last board's rows still to come
# stand in for so long; then the sensor is unavailable.
STALE_FOR = 15 * 60


def routes_list(value: Any) -> list[str]:
    """The lines to keep, from the form's comma-separated text (or a list)."""
    parts = value if isinstance(value, (list, tuple)) else str(value or "").split(",")
    out: list[str] = []
    for part in parts:
        text = " ".join(str(part).split())
        if text and text not in out:
            out.append(text[:32])
    return out[: planner_board.MAX_ROUTES]


def endpoints(
    data: Mapping[str, Any],
) -> tuple[planner_board.Endpoint, planner_board.Endpoint | None]:
    """The origin and destination (None for none) of a sensor's data."""
    origin = planner_board.by_name(data.get(CONF_ORIGIN, ""))
    dest_name = str(data.get(CONF_DESTINATION) or "").strip()
    return origin, planner_board.by_name(dest_name) if dest_name else None


async def async_board(planner: planner_board.PlannerDepartures, data: Mapping[str, Any]) -> dict[str, Any]:
    """The planner_board answer for a sensor's data (also the subentry
    flow's check): {"feed", "departures"}, or with "error" and "detail"."""
    origin, dest = endpoints(data)
    minutes = int(data.get(CONF_MINUTES_AFTER) or DEFAULT_MINUTES_AFTER)
    return await planner.query(
        str(data.get(CONF_FEED) or ""),
        origin,
        dest,
        minutes,
        limit=LIMIT,
        routes=routes_list(data.get(CONF_ROUTES)),
    )


def title(data: Mapping[str, Any]) -> str:
    origin = str(data.get(CONF_ORIGIN) or "").strip()
    dest = str(data.get(CONF_DESTINATION) or "").strip()
    return f"{origin} → {dest}" if dest else origin


def _at(epoch: Any) -> str | None:
    if not isinstance(epoch, (int, float)) or isinstance(epoch, bool):
        return None
    return dt_util.utc_from_timestamp(epoch).isoformat()


def describe(row: Mapping[str, Any]) -> dict[str, Any]:
    """A departure as the sensor's attributes show it."""
    delay = row.get("delay")
    out = {
        "departure": _at(row.get("dep")),
        "scheduled": _at(row.get("sched")),
        "delay": round(delay / 60) if isinstance(delay, (int, float)) and not isinstance(delay, bool) else None,
        "realtime": bool(row.get("realtime")),
        "line": row.get("route") or None,
        "train": row.get("train") or None,
        "headsign": row.get("headsign") or None,
        "platform": row.get("platform") or None,
        "arrival": _at(row.get("arrival")),
        "travel_time": row.get("travel"),
    }
    return {key: value for key, value in out.items() if value is not None}


def upcoming(rows: Sequence[Mapping[str, Any]], now: float) -> list[Mapping[str, Any]]:
    """The rows still to come at now (epoch seconds), in time order."""
    return sorted(
        (row for row in rows if isinstance(row.get("dep"), (int, float)) and row["dep"] >= now),
        key=lambda row: row["dep"],
    )


class DepartureCoordinator(DataUpdateCoordinator[list[dict[str, Any]]]):
    """One sensor's board, every SCAN_INTERVAL."""

    def __init__(self, hass: HomeAssistant, entry: ConfigEntry, data: Mapping[str, Any]) -> None:
        super().__init__(hass, _LOGGER, name=f"{DOMAIN} {title(data)}", update_interval=SCAN_INTERVAL)
        self._entry = entry
        self.settings = dict(data)
        self._good_at: float | None = None

    async def _async_update_data(self) -> list[dict[str, Any]]:
        if not bool(self._entry.options.get(CONF_MAVPLUSZ, DEFAULT_MAVPLUSZ)):
            raise UpdateFailed("the Ask mavplusz.hu option is off")
        planner = self.hass.data.get(DOMAIN, {}).get(PLANNER)
        if planner is None:
            raise UpdateFailed("Hungarian transport is starting or reloading")
        answer = await async_board(planner, self.settings)
        error = answer.get("error")
        now = time.time()
        if not error:
            self._good_at = now
            return list(answer.get("departures") or [])
        if (
            error in (PLANNER_RATE_LIMITED, PLANNER_UNAVAILABLE)
            and self.data
            and self._good_at is not None
            and now - self._good_at < STALE_FOR
        ):
            # A busy or failing planner: the rows already known stand in.
            return [dict(row) for row in upcoming(self.data, now)]
        raise UpdateFailed(f"{error}: {answer.get('detail') or ''}".rstrip(": "))


class NextDepartureSensor(CoordinatorEntity[DepartureCoordinator], SensorEntity):
    """The next departure between a subentry's stops."""

    _attr_has_entity_name = True
    _attr_translation_key = TRANSLATION_KEY
    _attr_device_class = SensorDeviceClass.TIMESTAMP

    def __init__(self, coordinator: DepartureCoordinator, entry: ConfigEntry, subentry_id: str, name: str) -> None:
        super().__init__(coordinator)
        self._attr_unique_id = f"{entry.entry_id}_{subentry_id}_next_departure"
        self._attr_device_info = DeviceInfo(
            identifiers={(DOMAIN, subentry_id)},
            name=name,
            entry_type=DeviceEntryType.SERVICE,
        )

    def _rows(self) -> list[Mapping[str, Any]]:
        return upcoming(self.coordinator.data or [], time.time())

    @property
    def native_value(self) -> datetime | None:
        rows = self._rows()
        return dt_util.utc_from_timestamp(rows[0]["dep"]) if rows else None

    @property
    def extra_state_attributes(self) -> dict[str, Any]:
        settings = self.coordinator.settings
        rows = self._rows()
        attrs: dict[str, Any] = {
            "feed": settings.get(CONF_FEED),
            "origin": settings.get(CONF_ORIGIN),
        }
        if settings.get(CONF_DESTINATION):
            attrs["destination"] = settings[CONF_DESTINATION]
        if rows:
            first = describe(rows[0])
            first.pop("departure", None)
            attrs.update(first)
        attrs["departures"] = [describe(row) for row in rows[:LISTED]]
        return attrs
