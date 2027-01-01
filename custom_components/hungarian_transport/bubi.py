"""Bike and scooter sharing (GBFS) as sensors: MOL Bubi and Donkey
Republic stations, Dott's free-floating vehicles near a place.

Each sensor is a subentry of the integration's entry (Home Assistant 2025.3
or newer: Settings, Devices & services, Hungarian transport, "Add MOL Bubi
station"): one station, named as the MOL Bubi app names it or by its
station id. Its state is the bikes available there; the free docks, the
e-bikes among the bikes, the capacity and the station's place are
attributes.

The data is MOL Bubi's public GBFS feed (version 2.3, no key): the
discovery file names station_information (names, places; read once an
hour), station_status (bikes and docks; read every SCAN_INTERVAL while a
sensor exists) and vehicle_types (which bikes are electric). One client
answers every station sensor, so N stations cost one status request a
minute, not N. Only the feed's own URLs are asked, and nothing is sent but
the requests themselves.

Donkey Republic's Budapest stations (GBFS 3.0, no key) are sensors the
same way ("Add Donkey Republic station"); GBFS 3.0 names are lists by
language and its times ISO strings, read here as 2.3's. Dott's e-scooters
and e-bikes (GBFS 2, no key, Hungary's feed) have no stations: a sensor
counts the ones free within a radius of a pin ("Add Dott vehicles
nearby"), from free_bike_status (vehicle_status in GBFS 3).
"""
from __future__ import annotations

import asyncio
import hashlib
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from functools import partial
import logging
import math
import time
from typing import Any
from urllib.parse import urlsplit

import aiohttp
from homeassistant.components.sensor import SensorEntity, SensorStateClass
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant
from homeassistant.helpers.device_registry import DeviceEntryType, DeviceInfo
from homeassistant.helpers.update_coordinator import (
    CoordinatorEntity,
    DataUpdateCoordinator,
    UpdateFailed,
)

from . import jsonsafe
from .const import DOMAIN
from .planner_board import fold

_LOGGER = logging.getLogger(__name__)

SUBENTRY_BUBI = "bubi_station"
# hass.data[DOMAIN][CLIENT]: the shared GbfsClient.
CLIENT = "bubi_client"
CONF_STATION = "station"
# The station's id once found (the name may change, the id does not).
CONF_STATION_ID = "station_id"
TRANSLATION_KEY = "bubi_station"

DISCOVERY_URL = "https://gbfs.urbansharing.com/molbubi.hu/gbfs.json"
DONKEY_URL = "https://stables.donkey.bike/api/public/gbfs/3.0/donkey_budapest/gbfs.json"
DOTT_URL = "https://gbfs.api.ridedott.com/public/v2/countries/hu/gbfs.json"
# hass.data[DOMAIN][CLIENTS]: system id -> its GbfsClient (CLIENT is
# MOL Bubi's, the same object).
CLIENTS = "gbfs_clients"
CONF_SYSTEM = "system"
MOLBUBI = "molbubi"
DONKEY = "donkey"
DOTT = "dott"
SUBENTRY_DONKEY = "donkey_station"
SUBENTRY_DOTT = "dott_vehicles"
# Any other GBFS system, by the URL of its gbfs.json ("Add another GBFS
# system"): a station, or the free vehicles near a pin.
SUBENTRY_CUSTOM = "gbfs_custom"
CONF_GBFS_URL = "gbfs_url"
CONF_SYSTEM_NAME = "system_name"
MAX_URL = 400
TRANSLATION_KEY_VEHICLES = "shared_vehicles"
CONF_LATITUDE = "latitude"
CONF_LONGITUDE = "longitude"
CONF_RADIUS = "radius"
DEFAULT_RADIUS = 300
MAX_RADIUS = 5000


@dataclass(frozen=True, slots=True)
class System:
    """A sharing system: its name (titles, the device's maker), its GBFS
    discovery file, and for a station system its subentry type and the
    prefix of its sensors' unique ids."""

    system_id: str
    name: str
    discovery: str
    subentry_type: str
    unique: str
    stations: bool = True


SYSTEMS: dict[str, System] = {
    MOLBUBI: System(MOLBUBI, "MOL Bubi", DISCOVERY_URL, SUBENTRY_BUBI, "bubi"),
    DONKEY: System(DONKEY, "Donkey Republic", DONKEY_URL, SUBENTRY_DONKEY, "donkey"),
    DOTT: System(DOTT, "Dott", DOTT_URL, SUBENTRY_DOTT, "dott", stations=False),
}
# The station systems (their subentries, the map card's system option).
STATION_SYSTEMS = tuple(sid for sid, sy in SYSTEMS.items() if sy.stations)


def system_of(subentry_type: str) -> System | None:
    """The system whose subentries are of this type."""
    return next((sy for sy in SYSTEMS.values() if sy.subentry_type == subentry_type), None)


def check_url(url: Any) -> str | None:
    """A gbfs.json URL as typed, trimmed: https, a host, no user or port
    of its own; None for anything else."""
    url = str(url or "").strip()
    if len(url) > MAX_URL or not url.startswith("https://") or any(c.isspace() for c in url):
        return None
    try:
        parts = urlsplit(url)
        port = parts.port
    except ValueError:
        return None
    if not parts.hostname or parts.username or parts.password or port not in (None, 443):
        return None
    return url


def custom_system(url: str, name: str = "", stations: bool = True) -> System:
    """The System of a GBFS feed added by its URL: its id (and its sensors'
    unique id prefix) from the URL, so two subentries of one feed share a
    client and the map card names the system by that id."""
    sid = "gbfs_" + hashlib.sha1(url.encode()).hexdigest()[:10]
    return System(sid, name.strip()[:60] or _host(url) or "GBFS", url, SUBENTRY_CUSTOM, sid, stations)


def subentry_system(subentry_type: str, data: Mapping[str, Any]) -> System | None:
    """The system of a subentry: a built-in one, or the feed its data names."""
    if subentry_type != SUBENTRY_CUSTOM:
        return system_of(subentry_type)
    url = check_url(data.get(CONF_GBFS_URL))
    if url is None:
        return None
    return custom_system(url, str(data.get(CONF_SYSTEM_NAME) or ""), bool(data.get(CONF_STATION_ID)))


def probe_client(hass: HomeAssistant, system: System) -> GbfsClient | None:
    """A client of its own for trying a typed URL in the flow, kept
    nowhere: a typo or an unreachable host leaves nothing behind (the
    shared one is made by client_for once the URL works)."""
    clients = hass.data.get(DOMAIN, {}).get(CLIENTS)
    if clients is None:
        return None
    return GbfsClient(clients[MOLBUBI].session, system.discovery)


def client_for(hass: HomeAssistant, system: System) -> GbfsClient | None:
    """The shared GbfsClient of a system (made for a feed added by URL on
    first use), None before the entry is set up."""
    clients = hass.data.get(DOMAIN, {}).get(CLIENTS)
    if clients is None:
        return None
    client = clients.get(system.system_id)
    if client is None and system.subentry_type == SUBENTRY_CUSTOM:
        client = clients[system.system_id] = GbfsClient(clients[MOLBUBI].session, system.discovery)
    return client
SCAN_INTERVAL = timedelta(seconds=60)
# Station names and places, vehicle types: read again after so long.
INFO_TTL = 3600
STATUS_TTL = 45
# A failed request is not repeated for the other stations this long.
FAIL_HOLD = 30
# What a failed file is for (GbfsClient._failed).
DISCOVERY, STATIONS, VEHICLES = "discovery", "stations", "vehicles"
FETCH_TIMEOUT = 15
MAX_BYTES = 4 * 1024 * 1024
# Dott's whole country in one free_bike_status: thousands of vehicles.
MAX_VEHICLE_BYTES = 12 * 1024 * 1024
# An answer this large or larger is decoded in the executor (_decode), as
# FUTÁR's are (futar.FUTAR_EXECUTOR_BYTES says why).
EXECUTOR_BYTES = 512 * 1024
# A number of the feed beyond this is none: no count or time is that large,
# and the action's answer (orjson) refuses an integer over 64 bits. Up to
# here the card's JavaScript reads it exactly.
MAX_NUM = 2**53
MAX_STATIONS = 2000
MAX_VEHICLES = 20000
# A station whose last report is older than this is stale: unavailable.
STALE_FOR = 30 * 60
# What the propulsion of an e-bike is called in GBFS 2.3 vehicle_types.
ELECTRIC = frozenset({"electric_assist", "electric"})


class GbfsError(Exception):
    """The feed did not answer, or not with GBFS."""


def _num(value: Any) -> int | None:
    if isinstance(value, bool):
        return int(value)
    # The bound leaves out inf too, which json reads 1e999 as and int()
    # refuses, and nan.
    if isinstance(value, (int, float)) and -MAX_NUM <= value <= MAX_NUM:
        return int(value)
    return None


def _object(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    """An object of the answer, the same dict json.loads makes of it: being
    Python, the call lets the event loop run while a large answer is decoded
    in the executor (json.loads holds the GIL while it runs in C)."""
    return dict(pairs)


def _decode(body: bytearray, read: Callable[[Any], Any] | None) -> Any:
    """A large answer, decoded and read, in the executor."""
    data = jsonsafe.loads(body, object_pairs_hook=_object)
    return data if read is None else read(data)


def _coord(value: Any) -> float | None:
    if isinstance(value, float) and math.isfinite(value):
        return value
    if isinstance(value, int) and not isinstance(value, bool) and -1000 < value < 1000:
        return float(value)
    return None


def _name(value: Any) -> str:
    """A GBFS name: 2.3's string, or 3.0's list of {text, language}, the
    Hungarian one first, then English, then the first."""
    if isinstance(value, list):
        texts = {
            str(v.get("language") or "").lower()[:2]: str(v.get("text") or "")
            for v in value
            if isinstance(v, Mapping) and v.get("text")
        }
        value = texts.get("hu") or texts.get("en") or next(iter(texts.values()), "")
    return " ".join(str(value or "").split())


def _reported(value: Any) -> int | None:
    """last_reported: 2.3's POSIX seconds, or 3.0's RFC 3339 time."""
    if isinstance(value, str) and value:
        try:
            when = datetime.fromisoformat(value.replace("Z", "+00:00"))
        except ValueError:
            return None
        # RFC 3339 has an offset; a feed that leaves it out means UTC, not
        # the Home Assistant host's own zone.
        if when.tzinfo is None:
            when = when.replace(tzinfo=UTC)
        return int(when.timestamp())
    return _num(value)


def _host(url: str) -> str:
    """The URL's host, lower case; "" for a malformed one (urlsplit raises)."""
    try:
        return (urlsplit(url).hostname or "").lower()
    except ValueError:
        return ""


def feed_urls(discovery: Any, host: str | None = None) -> dict[str, str]:
    """name -> https URL of a gbfs.json, its Hungarian feeds first, else
    the first language's. With host, only URLs on that host: the discovery
    file does not choose whom the Home Assistant host asks. Each is held to
    check_url as the typed one is (no user, password or port of its own),
    so a feed cannot point at another service of the same host."""
    data = discovery.get("data") if isinstance(discovery, Mapping) else None
    if not isinstance(data, Mapping) or not data:
        raise GbfsError("no data in gbfs.json")
    if isinstance(data.get("feeds"), list):
        # GBFS 3.0: one list of feeds, no language level.
        langs = [data]
    else:
        langs = [data[k] for k in ("hu", "en") if isinstance(data.get(k), Mapping)] or [
            v for v in data.values() if isinstance(v, Mapping)
        ]
    out: dict[str, str] = {}
    for lang in langs:
        feeds = lang.get("feeds")
        if not isinstance(feeds, list):
            continue
        for feed in feeds:
            if not isinstance(feed, Mapping):
                continue
            name, url = str(feed.get("name") or ""), str(feed.get("url") or "")
            if host is not None and _host(url) != host:
                continue
            if name and check_url(url) is not None and name not in out:
                out[name] = url
    if "vehicle_status" in out and "free_bike_status" not in out:
        out["free_bike_status"] = out["vehicle_status"]
    if ("station_information" not in out or "station_status" not in out) and "free_bike_status" not in out:
        raise GbfsError("gbfs.json lists no station or vehicle feeds")
    return out


def stations(info: Any) -> dict[str, dict[str, Any]]:
    """station_id -> name, lat, lon, capacity of station_information."""
    data = info.get("data") if isinstance(info, Mapping) else None
    rows = data.get("stations") if isinstance(data, Mapping) else None
    if not isinstance(rows, list):
        raise GbfsError("station_information has no stations")
    out: dict[str, dict[str, Any]] = {}
    for row in rows[:MAX_STATIONS]:
        if not isinstance(row, Mapping) or not row.get("station_id"):
            continue
        out[str(row["station_id"])] = {
            "name": _name(row.get("name")),
            "lat": _coord(row.get("lat")),
            "lon": _coord(row.get("lon")),
            "capacity": _num(row.get("capacity")),
        }
    return out


def _type_rows(types: Any) -> list[Mapping[str, Any]]:
    data = types.get("data") if isinstance(types, Mapping) else None
    rows = data.get("vehicle_types") if isinstance(data, Mapping) else None
    if not isinstance(rows, list):
        raise GbfsError("vehicle_types has no list")
    return [row for row in rows if isinstance(row, Mapping)]


def electric_types(types: Any) -> frozenset[str]:
    return frozenset(
        str(row.get("vehicle_type_id"))
        for row in _type_rows(types)
        if str(row.get("propulsion_type") or "") in ELECTRIC
    )


def form_factors(types: Any) -> dict[str, str]:
    """vehicle_type_id -> form_factor (scooter, scooter_standing, bicycle,
    ...), of vehicle_types."""
    return {
        str(row.get("vehicle_type_id")): str(row.get("form_factor") or "")
        for row in _type_rows(types)
        if row.get("vehicle_type_id") is not None
    }


def vehicles(status: Any, kinds: Mapping[str, str] | None) -> list[dict[str, Any]]:
    """The free vehicles of free_bike_status (vehicle_status): lat, lon,
    kind (scooter, bicycle or other; None while the types are not known,
    kinds None), range in metres. Reserved, disabled and docked ones are
    left out (a docked one is a station's)."""
    data = status.get("data") if isinstance(status, Mapping) else None
    rows = None
    if isinstance(data, Mapping):
        rows = data.get("bikes") if isinstance(data.get("bikes"), list) else data.get("vehicles")
    if not isinstance(rows, list):
        raise GbfsError("free_bike_status has no vehicles")
    out: list[dict[str, Any]] = []
    # The cap counts the free vehicles kept, not the rows read: reserved,
    # disabled and docked ones do not push free ones past it.
    for row in rows:
        if len(out) >= MAX_VEHICLES:
            _LOGGER.debug("free_bike_status: more than %d free vehicles, the rest left out", MAX_VEHICLES)
            break
        if not isinstance(row, Mapping) or row.get("is_reserved") or row.get("is_disabled") or row.get("station_id"):
            continue
        lat, lon = _coord(row.get("lat")), _coord(row.get("lon"))
        if lat is None or lon is None:
            continue
        kind = None
        if kinds is not None:
            form = kinds.get(str(row.get("vehicle_type_id")), "")
            kind = "scooter" if form.startswith("scooter") else "bicycle" if form in ("bicycle", "cargo_bicycle") else "other"
        out.append({"lat": lat, "lon": lon, "kind": kind, "range": _num(row.get("current_range_meters"))})
    return out


def near(rows: list[Mapping[str, Any]], lat: float, lon: float, radius: float) -> dict[str, Any]:
    """The vehicles within radius metres of (lat, lon): how many, of which
    kind (None, not 0, while the kinds are not known), and the nearest (its
    distance and place)."""
    # A box around the circle first (cheap), the distance only inside it,
    # and only what is inside the circle sorted: a country's feed has
    # thousands of vehicles, read on the event loop every minute.
    dlat = radius / 111_320 + 1e-6
    dlon = radius / (111_320 * max(math.cos(math.radians(lat)), 0.01)) + 1e-6
    found = []
    for row in rows:
        if abs(row["lat"] - lat) > dlat or abs(row["lon"] - lon) > dlon:
            continue
        d = distance_m(lat, lon, row["lat"], row["lon"])
        if d <= radius:
            found.append((d, row))
    found.sort(key=lambda pair: pair[0])
    split = all(r["kind"] is not None for _d, r in found)
    out: dict[str, Any] = {
        "count": len(found),
        "scooters": sum(1 for _d, r in found if r["kind"] == "scooter") if split else None,
        "bikes": sum(1 for _d, r in found if r["kind"] == "bicycle") if split else None,
    }
    if found:
        dist, first = found[0]
        out.update(nearest_m=round(dist), nearest_lat=first["lat"], nearest_lon=first["lon"],
                   nearest_kind=first["kind"], nearest_range=first["range"])
    return out


def statuses(status: Any, electric: frozenset[str]) -> dict[str, dict[str, Any]]:
    """station_id -> bikes, e-bikes, docks, renting, returning, reported."""
    data = status.get("data") if isinstance(status, Mapping) else None
    rows = data.get("stations") if isinstance(data, Mapping) else None
    if not isinstance(rows, list):
        raise GbfsError("station_status has no stations")
    out: dict[str, dict[str, Any]] = {}
    for row in rows[:MAX_STATIONS]:
        if not isinstance(row, Mapping) or not row.get("station_id"):
            continue
        ebikes = None
        kinds = row.get("vehicle_types_available")
        if electric and isinstance(kinds, list):
            ebikes = _num(sum(
                _num(k.get("count")) or 0
                for k in kinds
                if isinstance(k, Mapping) and str(k.get("vehicle_type_id")) in electric
            ))
        bikes = row.get("num_bikes_available")
        if bikes is None:
            # GBFS 3.0's name.
            bikes = row.get("num_vehicles_available")
        out[str(row["station_id"])] = {
            "bikes": _num(bikes),
            "ebikes": ebikes,
            "docks": _num(row.get("num_docks_available")),
            "renting": bool(row.get("is_renting", True)),
            "returning": bool(row.get("is_returning", True)),
            "reported": _reported(row.get("last_reported")),
        }
    return out


def find_station(known: Mapping[str, Mapping[str, Any]], name: str) -> str | None:
    """The station id of name: an id, the exact name (folded), or the only
    station whose name holds it."""
    text = " ".join(str(name or "").split())
    if text in known:
        return text
    want = fold(text)
    if not want:
        return None
    exact = [sid for sid, st in known.items() if fold(st.get("name")) == want]
    if len(exact) == 1:
        return exact[0]
    part = [sid for sid, st in known.items() if want in fold(st.get("name"))]
    return part[0] if len(part) == 1 else None


# Budapest's centre (Deák Ferenc tér): the map's pin when Home Assistant's
# home is far from MOL Bubi's area.
CENTER = (47.4979, 19.0540)
# Home farther than this from the centre: the map opens on the centre.
HOME_RADIUS_M = 30000


def distance_m(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    """Great-circle distance in metres."""
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp, dl = p2 - p1, math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * 6371000 * math.asin(min(1.0, math.sqrt(a)))


def map_center(home_lat: Any, home_lon: Any) -> tuple[float, float]:
    """Where the station map opens: Home Assistant's home when it is in or
    near Budapest, else the city centre."""
    lat, lon = _coord(home_lat), _coord(home_lon)
    if lat is not None and lon is not None and distance_m(lat, lon, *CENTER) <= HOME_RADIUS_M:
        return lat, lon
    return CENTER


def nearest(
    known: Mapping[str, Mapping[str, Any]], lat: float, lon: float
) -> list[tuple[str, float | None]]:
    """Every station id with its distance from (lat, lon), nearest first;
    stations without a place last, by name."""
    rows: list[tuple[float, str, str, float | None]] = []
    for sid, st in known.items():
        slat, slon = st.get("lat"), st.get("lon")
        dist = distance_m(lat, lon, slat, slon) if slat is not None and slon is not None else None
        rows.append((dist if dist is not None else math.inf, fold(st.get("name")), sid, dist))
    rows.sort()
    return [(sid, dist) for _d, _n, sid, dist in rows]


def describe(row: Mapping[str, Any]) -> dict[str, Any]:
    """A station as the bubi_stations action answers it (the map card)."""
    reported = row.get("reported")
    return {
        "id": row.get("station_id"),
        "name": row.get("name"),
        "lat": row.get("lat"),
        "lon": row.get("lon"),
        "capacity": row.get("capacity"),
        "bikes": row.get("bikes"),
        "ebikes": row.get("ebikes"),
        "docks": row.get("docks"),
        "renting": row.get("renting"),
        "returning": row.get("returning"),
        "stale": bool(reported and time.time() - reported > STALE_FOR),
    }


def _reason(err: Exception) -> str:
    """A failed request in words, without the feed's address: an operator's
    may carry its API key (?api_key=...), and the text reaches the log, the
    sensor's options and the action's answer. aiohttp names the address in
    some errors only (InvalidURL, a bad answer's ClientResponseError)."""
    text = str(err)
    if not text or isinstance(err, (aiohttp.InvalidURL, aiohttp.ClientResponseError)) or "://" in text:
        return type(err).__name__
    return text


class GbfsClient:
    """A system's GBFS feeds (MOL Bubi's by default), cached: one status
    request per STATUS_TTL for every sensor of the system."""

    def __init__(
        self,
        session: aiohttp.ClientSession,
        discovery: str = DISCOVERY_URL,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._session = session
        self.session = session
        self._discovery = discovery
        self._clock = clock
        self._lock = asyncio.Lock()
        self._urls: dict[str, str] = {}
        self._info: dict[str, dict[str, Any]] = {}
        self._electric: frozenset[str] = frozenset()
        # When vehicle_types is asked next; None: read, with the information.
        self._types_due: float | None = None
        # How long it is left alone after its next failure.
        self._types_hold = FAIL_HOLD
        # When the discovery file is asked next; None until it is read once.
        self._urls_due: float | None = None
        self._urls_hold = FAIL_HOLD
        # When the information is asked next; None until it is read once.
        self._info_due: float | None = None
        # How long it is left alone after its next failure.
        self._info_hold = FAIL_HOLD
        self._status: dict[str, dict[str, Any]] = {}
        self._status_at: float | None = None
        # None until vehicle_types is read once.
        self._kinds: dict[str, str] | None = None
        self._vehicles: list[dict[str, Any]] = []
        self._vehicles_at: float | None = None
        # After a failed request, until when every sensor it is for gets that
        # error again without asking (one outage, one request per FAIL_HOLD):
        # by STATIONS, VEHICLES, or DISCOVERY for both.
        self._failures: dict[str, tuple[float, GbfsError]] = {}

    async def _get(self, url: str, cap: int = MAX_BYTES, read: Callable[[Any], Any] | None = None) -> Any:
        """The feed's answer, decoded; read(answer) with a read, which runs
        where the answer is decoded (off the event loop for a large one)."""
        try:
            async with self._session.get(
                url,
                timeout=aiohttp.ClientTimeout(total=FETCH_TIMEOUT),
                headers={"Accept": "application/json"},
                # The feed's URLs come from its own discovery file: a redirect
                # is not followed (the other fetchers refuse them too).
                allow_redirects=False,
            ) as resp:
                if resp.status != 200:
                    raise GbfsError(f"HTTP {resp.status}")
                # read(n) may give a part: to the end, at most MAX_BYTES.
                body = bytearray()
                async for chunk in resp.content.iter_chunked(64 * 1024):
                    body += chunk
                    if len(body) > cap:
                        raise GbfsError("answer too large")
        except (aiohttp.ClientError, TimeoutError) as err:
            raise GbfsError(_reason(err)) from err
        try:
            if len(body) >= EXECUTOR_BYTES:
                return await asyncio.get_running_loop().run_in_executor(None, _decode, body, read)
            data = jsonsafe.loads(body)
        # RecursionError: nested deeper than jsonsafe decodes.
        except (ValueError, RecursionError) as err:
            raise GbfsError("not JSON") from err
        return data if read is None else read(data)

    async def _refresh_urls(self) -> None:
        """The feed's URLs, every INFO_TTL, and the vehicle types. Once
        read, a failed read keeps those known and is tried again as the
        vehicle types' is (_refresh_types)."""
        now = self._clock()
        if self._urls_due is None or now >= self._urls_due:
            try:
                urls = feed_urls(await self._get(self._discovery), _host(self._discovery))
            except GbfsError as err:
                if self._urls_due is None:
                    self._failed(DISCOVERY, err)
                    raise
                _LOGGER.debug("GBFS discovery file of %s not read: %s", _host(self._discovery), err)
                self._urls_due = self._clock() + self._urls_hold
                self._urls_hold = min(self._urls_hold * 2, INFO_TTL)
            else:
                self._urls, self._urls_hold = urls, FAIL_HOLD
                self._urls_due, self._types_due = now + INFO_TTL, now
        await self._refresh_types(now)

    async def _refresh_info(self) -> None:
        """The URLs (_refresh_urls) and the stations' names and places, every
        INFO_TTL. Once read, a failed read keeps those known (the status is
        asked all the same) and is tried again like the URLs', with them: the
        file may have moved."""
        await self._refresh_urls()
        now = self._clock()
        if self._info_due is not None and now < self._info_due:
            return
        try:
            info = stations(await self._get(self._urls["station_information"])) if "station_information" in self._urls else {}
        except GbfsError as err:
            if self._info_due is None:
                # With the next try; the vehicles go on with those known.
                self._urls_due = self._clock() + FAIL_HOLD
                raise
            _LOGGER.debug("GBFS station information of %s not read: %s", _host(self._discovery), err)
            self._info_due = self._urls_due = self._clock() + self._info_hold
            self._info_hold = min(self._info_hold * 2, INFO_TTL)
        else:
            self._info, self._info_due = info, now + INFO_TTL
            self._info_hold = FAIL_HOLD

    async def _refresh_types(self, now: float) -> None:
        """The vehicle types, read with the information. A failed read keeps
        those known (the e-bike and scooter counts are made with them) and
        is tried again after FAIL_HOLD, not at the next INFO_TTL; after each
        further failure twice as late, up to INFO_TTL: the status waits for
        this read, up to FETCH_TIMEOUT when the feed hangs."""
        if self._types_due is None or now < self._types_due:
            return
        electric: frozenset[str] = frozenset()
        kinds: dict[str, str] = {}
        if "vehicle_types" in self._urls:
            try:
                types = await self._get(self._urls["vehicle_types"])
                electric, kinds = electric_types(types), form_factors(types)
            except GbfsError as err:
                _LOGGER.debug("GBFS vehicle types of %s not read: %s", _host(self._discovery), err)
                self._types_due = self._clock() + self._types_hold
                self._types_hold = min(self._types_hold * 2, INFO_TTL)
                return
        self._electric, self._kinds, self._types_due = electric, kinds, None
        self._types_hold = FAIL_HOLD

    def _held(self, files: str) -> None:
        """Raises the failure of the files (STATIONS or VEHICLES), or of the
        discovery file they are found by, while it is left alone."""
        for key in (DISCOVERY, files):
            until, err = self._failures.get(key, (0.0, None))
            if err is not None and self._clock() < until:
                raise GbfsError(str(err))

    def _failed(self, files: str, err: GbfsError) -> None:
        self._failures[files] = (self._clock() + FAIL_HOLD, err)

    async def known(self) -> dict[str, dict[str, Any]]:
        """station_id -> its information (names, places)."""
        async with self._lock:
            self._held(STATIONS)
            try:
                await self._refresh_info()
            except GbfsError as err:
                self._failed(STATIONS, err)
                raise
            return self._info

    async def _refresh(self) -> None:
        """Information and status, each as fresh as its TTL wants (under
        the lock)."""
        self._held(STATIONS)
        try:
            await self._refresh_info()
            now = self._clock()
            if "station_status" not in self._urls:
                raise GbfsError("the system has no stations")
            if self._status_at is None or now - self._status_at >= STATUS_TTL:
                self._status = statuses(await self._get(self._urls["station_status"]), self._electric)
                self._status_at = now
        except GbfsError as err:
            self._failed(STATIONS, err)
            raise

    async def station(self, station_id: str) -> dict[str, Any] | None:
        """A station's information and status, or None when the feed has
        no such station now."""
        async with self._lock:
            await self._refresh()
            info = self._info.get(station_id)
            status = self._status.get(station_id)
        if info is None or status is None:
            return None
        return {**info, **status, "station_id": station_id}

    async def all(self) -> list[dict[str, Any]]:
        """Every station with its information and status (the map card's
        bubi_stations action), from the same cache as the sensors."""
        async with self._lock:
            await self._refresh()
            info, status = self._info, self._status
        return [
            {**st, **status.get(sid, {}), "station_id": sid}
            for sid, st in info.items()
        ]


    async def free_vehicles(self) -> list[dict[str, Any]]:
        """The system's free vehicles (free_bike_status), at most one
        request per STATUS_TTL for every sensor."""
        async with self._lock:
            self._held(VEHICLES)
            try:
                # Not the stations: a system may have both, and a broken
                # station file says nothing of its vehicles.
                await self._refresh_urls()
                if "free_bike_status" not in self._urls:
                    raise GbfsError("the system has no free-floating vehicles")
                now = self._clock()
                if self._vehicles_at is None or now - self._vehicles_at >= STATUS_TTL:
                    self._vehicles = await self._get(
                        self._urls["free_bike_status"], MAX_VEHICLE_BYTES, partial(vehicles, kinds=self._kinds)
                    )
                    self._vehicles_at = now
            except GbfsError as err:
                self._failed(VEHICLES, err)
                raise
            return self._vehicles


def clients(session: aiohttp.ClientSession) -> dict[str, GbfsClient]:
    """One GbfsClient per system."""
    return {sid: GbfsClient(session, sy.discovery) for sid, sy in SYSTEMS.items()}


class BubiCoordinator(DataUpdateCoordinator[dict[str, Any]]):
    """One station's status, every SCAN_INTERVAL."""

    def __init__(
        self, hass: HomeAssistant, client: GbfsClient, data: Mapping[str, Any], system: System = SYSTEMS[MOLBUBI]
    ) -> None:
        super().__init__(
            hass, _LOGGER, name=f"{DOMAIN} {system.name} {data.get(CONF_STATION)}", update_interval=SCAN_INTERVAL
        )
        self._client = client
        self.system = system
        self.settings = dict(data)

    async def _async_update_data(self) -> dict[str, Any]:
        sid = str(self.settings.get(CONF_STATION_ID) or "")
        try:
            got = await self._client.station(sid)
        except GbfsError as err:
            raise UpdateFailed(f"{self.system.name}: {err}") from err
        if got is None:
            raise UpdateFailed(f"{self.system.name} has no station {sid} now")
        return got


class BubiStationSensor(CoordinatorEntity[BubiCoordinator], SensorEntity):
    """The bikes available at one MOL Bubi or Donkey Republic station."""

    _attr_has_entity_name = True
    _attr_translation_key = TRANSLATION_KEY
    _attr_state_class = SensorStateClass.MEASUREMENT

    def __init__(
        self, coordinator: BubiCoordinator, entry: ConfigEntry, subentry_id: str, title: str
    ) -> None:
        super().__init__(coordinator)
        self._attr_unique_id = f"{entry.entry_id}_{subentry_id}_bubi"
        self._attr_device_info = DeviceInfo(
            identifiers={(DOMAIN, f"{entry.entry_id}_{subentry_id}")},
            name=title,
            manufacturer=coordinator.system.name,
            entry_type=DeviceEntryType.SERVICE,
        )

    @property
    def available(self) -> bool:
        data = self.coordinator.data or {}
        reported = data.get("reported")
        if reported and time.time() - reported > STALE_FOR:
            return False
        return super().available and data.get("bikes") is not None

    @property
    def native_value(self) -> int | None:
        return (self.coordinator.data or {}).get("bikes")

    @property
    def extra_state_attributes(self) -> dict[str, Any]:
        data = self.coordinator.data or {}
        out = {
            "station_id": data.get("station_id"),
            "station": data.get("name"),
            "ebikes": data.get("ebikes"),
            "docks": data.get("docks"),
            "capacity": data.get("capacity"),
            "renting": data.get("renting"),
            "returning": data.get("returning"),
            "latitude": data.get("lat"),
            "longitude": data.get("lon"),
        }
        return {key: value for key, value in out.items() if value is not None}


class VehiclesCoordinator(DataUpdateCoordinator[dict[str, Any]]):
    """The free vehicles near one place, every SCAN_INTERVAL."""

    def __init__(self, hass: HomeAssistant, client: GbfsClient, data: Mapping[str, Any], system: System) -> None:
        super().__init__(hass, _LOGGER, name=f"{DOMAIN} {system.name} near", update_interval=SCAN_INTERVAL)
        self._client = client
        self.system = system
        self.settings = dict(data)

    async def _async_update_data(self) -> dict[str, Any]:
        lat, lon = _coord(self.settings.get(CONF_LATITUDE)), _coord(self.settings.get(CONF_LONGITUDE))
        if lat is None or lon is None:
            raise UpdateFailed(f"{self.system.name}: no place set")
        radius = min(MAX_RADIUS, max(10, _num(self.settings.get(CONF_RADIUS)) or DEFAULT_RADIUS))
        try:
            rows = await self._client.free_vehicles()
        except GbfsError as err:
            raise UpdateFailed(f"{self.system.name}: {err}") from err
        return {**near(rows, lat, lon, radius), "radius": radius}


class SharedVehiclesSensor(CoordinatorEntity[VehiclesCoordinator], SensorEntity):
    """How many of a system's free vehicles (Dott's e-scooters and
    e-bikes) are within the radius of a place."""

    _attr_has_entity_name = True
    _attr_translation_key = TRANSLATION_KEY_VEHICLES
    _attr_state_class = SensorStateClass.MEASUREMENT

    def __init__(
        self, coordinator: VehiclesCoordinator, entry: ConfigEntry, subentry_id: str, title: str
    ) -> None:
        super().__init__(coordinator)
        self._attr_unique_id = f"{entry.entry_id}_{subentry_id}_{coordinator.system.unique}"
        self._attr_device_info = DeviceInfo(
            identifiers={(DOMAIN, f"{entry.entry_id}_{subentry_id}")},
            name=title,
            manufacturer=coordinator.system.name,
            entry_type=DeviceEntryType.SERVICE,
        )

    @property
    def native_value(self) -> int | None:
        return (self.coordinator.data or {}).get("count")

    @property
    def extra_state_attributes(self) -> dict[str, Any]:
        data = self.coordinator.data or {}
        keys = ("scooters", "bikes", "radius", "nearest_m", "nearest_kind", "nearest_range")
        out = {key: data.get(key) for key in keys}
        out["nearest_latitude"] = data.get("nearest_lat")
        out["nearest_longitude"] = data.get("nearest_lon")
        return {key: value for key, value in out.items() if value is not None}
