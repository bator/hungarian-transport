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

BKK's board is FUTÁR's instead (bkk_departure.py, through the integration's
FUTÁR proxy): offered only while a FUTÁR key is configured, its stops named
as FUTÁR names them ("Széll Kálmán tér M") or by FUTÁR id. It needs no
mavplusz.hu, but FUTÁR's mavplusz.hu fallback answers for it as for the
cards. The city networks the planner lacks (timetable_departure.FEEDS:
Székesfehérvár, Hódmezővásárhely, Budaörs and others) read the city
timetable index instead, stops named as the index names them; their rows
have no live times.

While mavplusz.hu (for BKK, FUTÁR) cannot be reached (no internet) its
operators' sensors go on from the timetables on this Home Assistant (fallback_departure.py): the
rows already known first, with their delays, then the scheduled ones after
them, marked timetable_only. Every refresh asks the planner first, so the
live board is back with its first answer.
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

from . import bkk_departure, planner_board, timetable_departure
from .const import CONF_MAVPLUSZ, DEFAULT_MAVPLUSZ, DOMAIN
from .responses import (
    FUTAR_AUTH,
    FUTAR_RATE_LIMITED,
    FUTAR_UNAVAILABLE,
    PLANNER_NO_STOP,
    PLANNER_RATE_LIMITED,
    PLANNER_UNAVAILABLE,
)

_LOGGER = logging.getLogger(__name__)

SUBENTRY_DEPARTURE = "departure"
# hass.data[DOMAIN][PLANNER]: the planner_board service's PlannerDepartures.
PLANNER = "planner_departures"
# hass.data[DOMAIN][BKK]: the BKK boards (bkk_departure.BkkDepartures), while
# a FUTÁR key is configured.
BKK = "bkk_departures"
# hass.data[DOMAIN][TIMETABLE]: the city timetable boards of the networks
# mavplusz.hu does not carry (timetable_departure.py).
TIMETABLE = "timetable_departures"
# hass.data[DOMAIN][FALLBACK]: the planner operators' boards from the
# timetables in www/ (fallback_departure.FallbackDepartures).
FALLBACK = "fallback_departures"
# hass.data[DOMAIN][STOP_NAMES]: the stop names the subentry flow offers
# (stop_names.StopNames).
STOP_NAMES = "stop_names"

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

# The operators a sensor may name: BKK (FUTÁR's), then the planner's
# (planner_board.FEEDS), one entry for MÁV and GYSEV (one planner feed) and
# none for the Volánbusz town networks (the Volán feed's).
FEED_BKK = bkk_departure.FEED
FEED_OPTIONS: tuple[str, ...] = (
    (FEED_BKK,)
    + tuple(feed for feed in planner_board.FEEDS if feed != "gysev")
    + timetable_departure.FEEDS
)
# A busy or failing source: the last board's rows stand in (STALE_FOR).
PASSING_ERRORS = frozenset({PLANNER_RATE_LIMITED, PLANNER_UNAVAILABLE, FUTAR_RATE_LIMITED, FUTAR_UNAVAILABLE})

SCAN_INTERVAL = timedelta(seconds=60)
# Rows asked: the next departure and the few after it.
LIMIT = 10
LISTED = 5
# While the planner is busy or down, the last board's rows still to come
# stand in for so long; then the sensor is unavailable.
STALE_FOR = 15 * 60
# An outage shorter than this is waited out with the rows known: reading a
# whole index (up to 200 MB of memory for a moment) is not worth a blip.
OUTAGE_AFTER = 3 * 60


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


def source(hass: HomeAssistant, entry: ConfigEntry, feed: str) -> tuple[Any, str | None]:
    """What answers a sensor of feed: the BKK boards or the planner, or
    None and why not (an abort reason of the subentry flow)."""
    data = hass.data.get(DOMAIN, {})
    if feed == FEED_BKK:
        bkk = data.get(BKK)
        return (bkk, None) if bkk is not None else (None, "no_futar_key")
    if feed in timetable_departure.FEEDS:
        board = data.get(TIMETABLE)
        return (board, None) if board is not None else (None, "not_loaded")
    if not bool(entry.options.get(CONF_MAVPLUSZ, DEFAULT_MAVPLUSZ)):
        return None, "mavplusz_off"
    planner = data.get(PLANNER)
    return (planner, None) if planner is not None else (None, "not_loaded")


async def async_board(board: Any, data: Mapping[str, Any], *, action: bool = False) -> dict[str, Any]:
    """The board for a sensor's data (also the subentry flow's check), from
    the BKK boards or the planner (source): {"feed", "departures"}, or with
    "error" and "detail". action: asked once, by a service any user may call
    (get_departures): more of BKK's trips are looked at (ACTION_TRIPS), and
    the reads of a timetable are counted (timetable_departure.ReadLimit)."""
    minutes = int(data.get(CONF_MINUTES_AFTER) or DEFAULT_MINUTES_AFTER)
    if isinstance(board, bkk_departure.BkkDepartures):
        return await board.query(
            str(data.get(CONF_ORIGIN) or ""),
            str(data.get(CONF_DESTINATION) or "").strip() or None,
            minutes,
            limit=LIMIT,
            routes=routes_list(data.get(CONF_ROUTES)),
            new_trips=bkk_departure.ACTION_TRIPS if action else None,
        )
    if isinstance(board, timetable_departure.TimetableDepartures):
        return await board.query(
            str(data.get(CONF_FEED) or ""),
            str(data.get(CONF_ORIGIN) or ""),
            str(data.get(CONF_DESTINATION) or "").strip() or None,
            minutes,
            limit=LIMIT,
            routes=routes_list(data.get(CONF_ROUTES)),
            limited=action,
        )
    origin, dest = endpoints(data)
    return await board.query(
        str(data.get(CONF_FEED) or ""),
        origin,
        dest,
        minutes,
        limit=LIMIT,
        routes=routes_list(data.get(CONF_ROUTES)),
    )


async def async_timetable(
    hass: HomeAssistant, data: Mapping[str, Any], error: Any, *, limited: bool = False
) -> list[dict[str, Any]] | None:
    """The scheduled departures for a sensor's data while the planner (for
    BKK, FUTÁR) cannot be reached (error, its answer's code), each marked
    "timetable"; None when the error is another or no timetable here has
    them. limited: asked by an action (FallbackDepartures.query)."""
    fallback = hass.data.get(DOMAIN, {}).get(FALLBACK)
    feed = str(data.get(CONF_FEED) or "")
    down = FUTAR_UNAVAILABLE if feed == FEED_BKK else PLANNER_UNAVAILABLE
    if error != down or not (feed == FEED_BKK or feed in planner_board.FEEDS) or fallback is None:
        return None
    origin, dest = endpoints(data)
    answer = await fallback.query(
        feed,
        origin,
        dest,
        int(data.get(CONF_MINUTES_AFTER) or DEFAULT_MINUTES_AFTER),
        limit=LIMIT,
        routes=routes_list(data.get(CONF_ROUTES)),
        limited=limited,
    )
    if answer.get("error"):
        _LOGGER.debug("No timetable for %s: %s", title(data), answer.get("detail"))
        return None
    return [{**row, "timetable": True} for row in answer["departures"]]


def start_reauth_if_rejected(
    hass: HomeAssistant, entry: ConfigEntry, feed: str, board: Any, answer: Mapping[str, Any]
) -> None:
    """A refused FUTÁR key asks for a new one, as the futar action does,
    also when the fallback answered for it. Only for the board still in
    use: one a reload replaced (a new key) speaks of the old key. Home
    Assistant keeps one reauth open however often it is asked."""
    if (
        feed == FEED_BKK
        and hass.data.get(DOMAIN, {}).get(BKK) is board
        and (answer.get("error") == FUTAR_AUTH or getattr(board, "key_rejected", False))
    ):
        entry.async_start_reauth(hass)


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
        # BKK only: FUTÁR's disruptions of the departure or the stop.
        "alerts": list(row["alerts"]) if row.get("alerts") else None,
        # Only while the live source cannot be reached (async_timetable).
        "timetable_only": True if row.get("timetable") else None,
    }
    return {key: value for key, value in out.items() if value is not None}


def _to_come(rows: Sequence[Mapping[str, Any]], now: float) -> list[Mapping[str, Any]]:
    """The rows still to come at now (epoch seconds), in time order: what a
    sensor holds on to, a trip's later pole too."""
    return sorted(
        (row for row in rows if isinstance(row.get("dep"), (int, float)) and row["dep"] >= now),
        key=lambda row: row["dep"],
    )


def upcoming(rows: Sequence[Mapping[str, Any]], now: float) -> list[Mapping[str, Any]]:
    """The rows to show at now: those still to come, a trip at two poles of
    the stop once (planner_board.one_call)."""
    return planner_board.one_call(_to_come(rows, now))


class DepartureCoordinator(DataUpdateCoordinator[list[dict[str, Any]]]):
    """One sensor's board, every SCAN_INTERVAL."""

    def __init__(self, hass: HomeAssistant, entry: ConfigEntry, data: Mapping[str, Any]) -> None:
        super().__init__(hass, _LOGGER, name=f"{DOMAIN} {title(data)}", update_interval=SCAN_INTERVAL)
        self._entry = entry
        self.settings = dict(data)
        # BKK only: the alerts about the stop itself, which an empty board has
        # no row for (event.py).
        self.stop_alerts: list[str] = []
        # And those of every departure of the last board that answered, the
        # ones past LIMIT too: in force already at a start (event.py).
        self.all_alerts: list[str] = []
        # Whether the last board that answered can tell of alerts: mavplusz.hu's,
        # standing in for FUTÁR's, has none, nor has the timetable of a start
        # without internet (event.py).
        self.alerts_known = False
        # Whether the last live board was all there is: no stop area of it
        # failed, no trip was left to look at (bkk_departure). None before
        # the first one (event.py).
        self.whole: bool | None = None
        # The last day (YYYY-MM-DD) of the timetable a network has here, for one
        # that only the timetable has (timetable_departure); "" else.
        self.timetable_until = ""
        # When a board last had every stop area of it (time.time()).
        self._areas_at: float | None = None
        # The timetable stood in at the last refresh.
        self._scheduled = False

    async def _async_update_data(self) -> list[dict[str, Any]]:
        feed = str(self.settings.get(CONF_FEED) or "")
        board, why = source(self.hass, self._entry, feed)
        if board is None:
            raise UpdateFailed(
                {
                    "mavplusz_off": "the Ask mavplusz.hu option is off",
                    "no_futar_key": "no FUTÁR key is configured (or Hungarian transport is starting)",
                }.get(str(why), "Hungarian transport is starting or reloading")
            )
        answer = await async_board(board, self.settings)
        # No card may be open to find a refused key.
        start_reauth_if_rejected(self.hass, self._entry, feed, board, answer)
        error = answer.get("error")
        now = time.time()
        # Each row has the time of the answer it is from ("read"): those of a
        # failed stop area get older while the other areas' are renewed.
        known = [row for row in self.data or () if now - row["read"] < STALE_FOR]
        if not error:
            self._scheduled = False
            self.stop_alerts = list(answer.get("stop_alerts") or [])
            self.all_alerts = list(answer.get("all_alerts") or [])
            self.alerts_known = not answer.get("no_alerts")
            self.timetable_until = str(answer.get("until") or "")
            self.whole = not (answer.get("partial") or answer.get("incomplete"))
            rows = [{**row, "read": now} for row in answer.get("departures") or []]
            failed = answer.get("partial")
            if not failed:
                self._areas_at = now
                return rows
            # Some of BKK's stop areas failed: the rows known of those stand
            # in. A trip that calls at two areas shows at its first call still
            # to come, as on a whole board (bkk_departure.board_rows).
            kept = [row for row in known if row.get("area") in failed]
            first: dict[Any, dict[str, Any]] = {}
            for row in _to_come([*kept, *rows], now):
                first.setdefault(row.get("trip_id"), dict(row))
            if first or (self._areas_at is not None and now - self._areas_at < STALE_FOR):
                return list(first.values())
            # Nothing at the areas that answered, and the failed ones not
            # heard of lately: "no departures" is not known. Nor do the rows
            # the last board had stand in, the answer does not have them.
            error, known = FUTAR_UNAVAILABLE, []
            answer = {"detail": "no answer for a part of the stop"}
        kept = [dict(row) for row in _to_come(known, now)]
        if self._scheduled:
            # Our own request limit in the middle of an outage (requests that
            # hang use it up) does not say the source is back.
            error = {PLANNER_RATE_LIMITED: PLANNER_UNAVAILABLE, FUTAR_RATE_LIMITED: FUTAR_UNAVAILABLE}.get(error, error)
        if not kept or now - max(row["read"] for row in kept) >= OUTAGE_AFTER:
            scheduled = await async_timetable(self.hass, self.settings, error)
            self._scheduled = scheduled is not None
            if scheduled is not None:
                # The last board told of everything up to its last row; the
                # timetable goes on from there. "read" 0: never a row known.
                told = max((row.get("sched") or row["dep"] for row in kept), default=0)
                return kept + [{**row, "read": 0} for row in scheduled if row["sched"] > told]
        if (error in PASSING_ERRORS and known) or (error == PLANNER_NO_STOP and kept):
            # A busy or failing planner: the rows already known stand in. So
            # do they for a stop it had a moment ago and does not know now: a
            # planner reloading its timetable answers so for a while.
            return kept
        raise UpdateFailed(f"{error}: {answer.get('detail') or ''}".rstrip(": "))


def shared_coordinator(
    hass: HomeAssistant, entry: ConfigEntry, subentry_id: str, data: Mapping[str, Any]
) -> DepartureCoordinator:
    """The one board of a subentry, for its sensor and its events (event.py),
    whichever platform is set up first. Kept with the entry's runtime data: a
    reload starts anew."""
    held = entry.runtime_data.departures
    if subentry_id not in held:
        held[subentry_id] = DepartureCoordinator(hass, entry, data)
    return held[subentry_id]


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
        if self.coordinator.timetable_until:
            attrs["timetable_until"] = self.coordinator.timetable_until
        attrs["departures"] = [describe(row) for row in rows[:LISTED]]
        return attrs
