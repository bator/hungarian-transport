"""MOL Bubi's GBFS feed, read for the station sensors."""

import json
import threading

import aiohttp
from homeassistant.helpers.aiohttp_client import async_get_clientsession
import orjson
import pytest

from custom_components.hungarian_transport import bubi

DISCOVERY = {
    "data": {
        "hu": {
            "feeds": [
                {"name": "station_information", "url": "https://gbfs.urbansharing.com/molbubi.hu/station_information.json"},
                {"name": "station_status", "url": "https://gbfs.urbansharing.com/molbubi.hu/station_status.json"},
                {"name": "vehicle_types", "url": "https://gbfs.urbansharing.com/molbubi.hu/vehicle_types.json"},
                {"name": "bad", "url": "http://x.test/plain.json"},
            ]
        }
    }
}
INFO = {
    "data": {
        "stations": [
            {"station_id": "101", "name": "Széll Kálmán tér", "lat": 47.507, "lon": 19.025, "capacity": 30},
            {"station_id": "102", "name": "Deák Ferenc tér", "lat": 47.497, "lon": 19.054, "capacity": 24},
            {"station_id": "103", "name": "Deák Ferenc tér - Bajcsy", "lat": 47.498, "lon": 19.055},
        ]
    }
}
TYPES = {
    "data": {
        "vehicle_types": [
            {"vehicle_type_id": "bike", "propulsion_type": "human"},
            {"vehicle_type_id": "ebike", "propulsion_type": "electric_assist"},
        ]
    }
}
STATUS = {
    "data": {
        "stations": [
            {
                "station_id": "101",
                "num_bikes_available": 7,
                "num_docks_available": 23,
                "is_renting": True,
                "is_returning": True,
                "last_reported": 1797152000,
                "vehicle_types_available": [
                    {"vehicle_type_id": "bike", "count": 5},
                    {"vehicle_type_id": "ebike", "count": 2},
                ],
            }
        ]
    }
}


def test_the_feeds_are_read() -> None:
    urls = bubi.feed_urls(DISCOVERY)
    assert set(urls) == {"station_information", "station_status", "vehicle_types"}
    known = bubi.stations(INFO)
    assert known["101"] == {"name": "Széll Kálmán tér", "lat": 47.507, "lon": 19.025, "capacity": 30}
    electric = bubi.electric_types(TYPES)
    assert electric == {"ebike"}
    status = bubi.statuses(STATUS, electric)
    assert status["101"]["bikes"] == 7 and status["101"]["ebikes"] == 2 and status["101"]["docks"] == 23


@pytest.mark.parametrize(
    ("name", "sid"),
    [("101", "101"), ("széll kálmán TÉR", "101"), ("Széll", "101"), ("Deák Ferenc tér", "102"), ("Deák", None), ("Nincs", None)],
)
def test_a_station_is_found_by_id_name_or_a_unique_part(name, sid) -> None:
    assert bubi.find_station(bubi.stations(INFO), name) == sid


def test_no_station_feeds_is_an_error() -> None:
    with pytest.raises(bubi.GbfsError):
        bubi.feed_urls({"data": {"hu": {"feeds": []}}})


async def test_the_client_asks_the_status_once_for_every_sensor(monkeypatch) -> None:
    answers = {
        bubi.DISCOVERY_URL: DISCOVERY,
        "https://gbfs.urbansharing.com/molbubi.hu/station_information.json": INFO,
        "https://gbfs.urbansharing.com/molbubi.hu/vehicle_types.json": TYPES,
        "https://gbfs.urbansharing.com/molbubi.hu/station_status.json": STATUS,
    }
    asked: list[str] = []
    now = [1000.0]
    client = bubi.GbfsClient(None, clock=lambda: now[0])  # type: ignore[arg-type]

    async def get(url):
        asked.append(url)
        return answers[url]

    monkeypatch.setattr(client, "_get", get)
    got = await client.station("101")
    assert got["bikes"] == 7 and got["name"] == "Széll Kálmán tér" and got["station_id"] == "101"
    assert await client.station("102") is None
    assert asked.count("https://gbfs.urbansharing.com/molbubi.hu/station_status.json") == 1
    now[0] += bubi.STATUS_TTL
    await client.station("101")
    assert asked.count("https://gbfs.urbansharing.com/molbubi.hu/station_status.json") == 2
    assert asked.count("https://gbfs.urbansharing.com/molbubi.hu/station_information.json") == 1


async def test_a_failed_vehicle_types_read_keeps_the_types_known(monkeypatch) -> None:
    """The hourly re-read failing once emptied the types for the next hour:
    no e-bike count at a station, 0 scooters among the free vehicles."""
    base = "https://gbfs.urbansharing.com/molbubi.hu/"
    feeds = DISCOVERY["data"]["hu"]["feeds"]
    answers = {
        bubi.DISCOVERY_URL: {"data": {"hu": {"feeds": [*feeds, {"name": "free_bike_status", "url": base + "free.json"}]}}},
        base + "station_information.json": INFO,
        base + "station_status.json": STATUS,
        base + "vehicle_types.json": {"data": {"vehicle_types": [
            *TYPES["data"]["vehicle_types"],
            {"vehicle_type_id": "sc", "form_factor": "scooter_standing", "propulsion_type": "electric"},
        ]}},
        base + "free.json": {"data": {"bikes": [{"lat": 47.5, "lon": 19.05, "vehicle_type_id": "sc"}]}},
    }
    down = False
    asked: list[str] = []
    now = [1000.0]
    client = bubi.GbfsClient(None, clock=lambda: now[0])  # type: ignore[arg-type]

    async def get(url, _cap=0, read=None):
        asked.append(url)
        if down and url.endswith("vehicle_types.json"):
            raise bubi.GbfsError("HTTP 503")
        return read(answers[url]) if read else answers[url]

    monkeypatch.setattr(client, "_get", get)

    async def counts():
        found = bubi.near(await client.free_vehicles(), 47.5, 19.05, 100)
        return found["count"], found["scooters"], (await client.station("101"))["ebikes"]

    assert await counts() == (1, 1, 2)
    now[0] += bubi.INFO_TTL
    down = True
    assert await counts() == (1, 1, 2)
    # Only that feed is asked again, and after FAIL_HOLD.
    asked.clear()
    now[0] += bubi.FAIL_HOLD - 1
    await client.known()
    assert asked == []
    now[0] += 1
    down = False
    await client.known()
    assert asked == [base + "vehicle_types.json"]
    now[0] += bubi.STATUS_TTL
    assert await counts() == (1, 1, 2)
    assert asked.count(base + "vehicle_types.json") == 1


async def test_a_hanging_vehicle_types_does_not_delay_every_refresh(monkeypatch) -> None:
    """FAIL_HOLD is shorter than the sensors' refresh: held only that long,
    a feed that times out made each refresh wait FETCH_TIMEOUT."""
    base = "https://gbfs.urbansharing.com/molbubi.hu/"
    answers = {
        bubi.DISCOVERY_URL: DISCOVERY,
        base + "station_information.json": INFO,
        base + "station_status.json": STATUS,
        base + "vehicle_types.json": TYPES,
    }
    down = True
    asked: list[float] = []
    now = [1000.0]
    client = bubi.GbfsClient(None, clock=lambda: now[0])  # type: ignore[arg-type]

    async def get(url, _cap=0, read=None):
        if url.endswith("vehicle_types.json"):
            asked.append(now[0])
            if down:
                now[0] += bubi.FETCH_TIMEOUT
                raise bubi.GbfsError("TimeoutError")
        return read(answers[url]) if read else answers[url]

    monkeypatch.setattr(client, "_get", get)

    async def refreshes(count):
        asked.clear()
        for _ in range(count):
            await client.station("101")
            now[0] += bubi.SCAN_INTERVAL.total_seconds()
        return len(asked)

    # The first retry comes at the next refresh, the later ones ever rarer.
    assert await refreshes(2) == 2
    assert await refreshes(28) <= 4
    # A long outage: about the once an hour of a feed that answers.
    await refreshes(120)
    assert await refreshes(240) <= 8
    # Read again, then failing again: the first retry is soon once more.
    down = False
    await refreshes(61)
    assert (await client.station("101"))["ebikes"] == 2
    down = True
    now[0] += bubi.INFO_TTL
    assert await refreshes(2) == 2


@pytest.mark.parametrize("failing", ["station_information.json", "gbfs.json"])
async def test_a_failed_information_read_keeps_the_stations_known(monkeypatch, failing) -> None:
    """The hourly re-read of the names and places failing made every
    station sensor unavailable while station_status still answered."""
    base = "https://gbfs.urbansharing.com/molbubi.hu/"
    answers = {
        bubi.DISCOVERY_URL: DISCOVERY,
        base + "station_information.json": INFO,
        base + "station_status.json": STATUS,
        base + "vehicle_types.json": TYPES,
    }
    down = True
    asked: list[str] = []
    now = [1000.0]
    client = bubi.GbfsClient(None, clock=lambda: now[0])  # type: ignore[arg-type]

    async def get(url, _cap=0, read=None):
        asked.append(url)
        if down and url.endswith(failing):
            raise bubi.GbfsError("HTTP 503")
        return read(answers[url]) if read else answers[url]

    monkeypatch.setattr(client, "_get", get)
    # Nothing read yet: the failure is the answer.
    with pytest.raises(bubi.GbfsError, match="HTTP 503"):
        await client.station("101")
    down = False
    now[0] += bubi.FAIL_HOLD
    assert (await client.station("101"))["name"] == "Széll Kálmán tér"
    down = True
    now[0] += bubi.INFO_TTL
    asked.clear()
    for _ in range(90):
        got = await client.station("101")
        assert (got["name"], got["bikes"], got["ebikes"]) == ("Széll Kálmán tér", 7, 2)
        assert len(await client.all()) == 3
        now[0] += bubi.SCAN_INTERVAL.total_seconds()
    assert asked.count(base + "station_status.json") == 90
    assert sum(url.endswith(failing) for url in asked) <= 8
    # It answers again: the new names, and the next read an hour later.
    down = False
    answers[base + "station_information.json"] = {"data": {"stations": [{"station_id": "101", "name": "Új név"}]}}
    now[0] += bubi.INFO_TTL
    asked.clear()
    assert (await client.station("101"))["name"] == "Új név"
    now[0] += bubi.INFO_TTL - 1
    await client.known()
    assert asked.count(bubi.DISCOVERY_URL) == 1


async def test_the_kinds_are_unknown_until_the_types_are_read(monkeypatch) -> None:
    base = "https://gbfs.urbansharing.com/molbubi.hu/"
    answers = {
        bubi.DISCOVERY_URL: {"data": {"hu": {"feeds": [
            {"name": "vehicle_types", "url": base + "vehicle_types.json"},
            {"name": "free_bike_status", "url": base + "free.json"},
        ]}}},
        base + "free.json": {"data": {"bikes": [{"lat": 47.5, "lon": 19.05, "vehicle_type_id": "sc"}]}},
    }
    now = [1000.0]
    client = bubi.GbfsClient(None, clock=lambda: now[0])  # type: ignore[arg-type]

    async def get(url, _cap=0, read=None):
        if url not in answers:
            raise bubi.GbfsError("HTTP 503")
        return read(answers[url]) if read else answers[url]

    monkeypatch.setattr(client, "_get", get)
    found = bubi.near(await client.free_vehicles(), 47.5, 19.05, 100)
    assert found["count"] == 1 and found["scooters"] is None and found["bikes"] is None
    # Nothing near: none of either kind.
    assert bubi.near(await client.free_vehicles(), 46.0, 19.05, 100) == {"count": 0, "scooters": 0, "bikes": 0}
    answers[base + "vehicle_types.json"] = {"data": {"vehicle_types": [{"vehicle_type_id": "sc", "form_factor": "scooter"}]}}
    now[0] += 60
    found = bubi.near(await client.free_vehicles(), 47.5, 19.05, 100)
    assert (found["scooters"], found["bikes"], found["nearest_kind"]) == (1, 0, "scooter")


def test_feeds_on_another_host_are_not_asked() -> None:
    other = {"data": {"hu": {"feeds": [
        {"name": "station_information", "url": "https://evil.test/i.json"},
        {"name": "station_status", "url": "https://gbfs.urbansharing.com/molbubi.hu/station_status.json"},
    ]}}}
    with pytest.raises(bubi.GbfsError):
        bubi.feed_urls(other, "gbfs.urbansharing.com")
    assert "station_information" in bubi.feed_urls(other)


def test_stations_nearest_the_pin_first() -> None:
    known = {
        "far": {"name": "Széll Kálmán tér", "lat": 47.5076, "lon": 19.0237},
        "near": {"name": "Deák Ferenc tér", "lat": 47.4977, "lon": 19.0542},
        "nowhere": {"name": "Ismeretlen", "lat": None, "lon": None},
    }
    ranked = bubi.nearest(known, *bubi.CENTER)
    assert [sid for sid, _ in ranked] == ["near", "far", "nowhere"]
    assert ranked[0][1] < 100 and 2000 < ranked[1][1] < 3000 and ranked[2][1] is None


def test_the_map_opens_at_home_near_budapest_else_the_centre() -> None:
    assert bubi.map_center(47.52, 19.08) == (47.52, 19.08)
    assert bubi.map_center(46.25, 20.15) == bubi.CENTER  # Szeged
    assert bubi.map_center(None, None) == bubi.CENTER


FREE_DISCOVERY = "https://bikes.test/gbfs.json"
FREE = "https://bikes.test/free.json"


def _free_client(hass, aioclient_mock, body: bytes) -> bubi.GbfsClient:
    aioclient_mock.get(FREE_DISCOVERY, json={"data": {"en": {"feeds": [{"name": "free_bike_status", "url": FREE}]}}})
    aioclient_mock.get(FREE, content=body)
    return bubi.GbfsClient(async_get_clientsession(hass), FREE_DISCOVERY)


@pytest.mark.parametrize(("rows", "large"), [(20, False), (12_000, True)])
async def test_a_large_vehicle_feed_is_read_off_the_event_loop(hass, aioclient_mock, monkeypatch, rows, large) -> None:
    """A country's free vehicles are megabytes, read again every minute:
    decoded, and the list made of them, in the executor."""
    body = json.dumps({"data": {"bikes": [
        {"bike_id": f"{i:036d}", "lat": 47.5, "lon": 19.05, "current_range_meters": i} for i in range(rows)
    ]}}).encode()
    assert (len(body) >= bubi.EXECUTOR_BYTES) is large
    threads: list[int] = []
    real = bubi.vehicles

    def spy(*args, **kwargs):
        threads.append(threading.get_ident())
        return real(*args, **kwargs)

    monkeypatch.setattr(bubi, "vehicles", spy)
    got = await _free_client(hass, aioclient_mock, body).free_vehicles()
    assert [row["range"] for row in got] == list(range(rows))
    assert len(threads) == 1 and (threads[0] != threading.get_ident()) is large


@pytest.mark.parametrize("size", [100_000, 600_000])
async def test_a_too_deep_answer_is_a_failed_read_and_held(hass, aioclient_mock, size) -> None:
    """Nested JSON raised RecursionError past the back-off: every refresh
    asked again."""
    assert (size >= bubi.EXECUTOR_BYTES) == (size == 600_000)
    client = _free_client(hass, aioclient_mock, b"[" * size)
    for _ in range(2):
        with pytest.raises(bubi.GbfsError, match="not JSON"):
            await client.free_vehicles()
    assert aioclient_mock.call_count == 2  # The discovery and the feed, once.


@pytest.mark.parametrize("broken", ["info.json", "free.json", "gbfs.json"])
async def test_a_broken_file_holds_only_the_sensors_it_is_for(monkeypatch, broken) -> None:
    """A system that names both files: the sensors of its stations and of its
    vehicles share the client, and one file's failure is not the other's. The
    discovery file's is both's, asked once."""
    base = "https://gbfs.example.test/"
    answers = {
        base + "gbfs.json": {"data": {"en": {"feeds": [
            {"name": "station_information", "url": base + "info.json"},
            {"name": "station_status", "url": base + "status.json"},
            {"name": "free_bike_status", "url": base + "free.json"},
        ]}}},
        base + "info.json": {"data": {"stations": [{"station_id": "1", "name": "A", "lat": 47.5, "lon": 19.05}]}},
        base + "status.json": {"data": {"stations": [{"station_id": "1", "num_bikes_available": 2}]}},
        base + "free.json": {"data": {"bikes": [{"bike_id": "a", "lat": 47.5, "lon": 19.05}]}},
    }
    del answers[base + broken]
    asked: list[str] = []
    now = [1000.0]
    client = bubi.GbfsClient(None, base + "gbfs.json", clock=lambda: now[0])  # type: ignore[arg-type]

    async def get(url, _cap=0, read=None):
        asked.append(url.removeprefix(base))
        if url not in answers:
            raise bubi.GbfsError("HTTP 500")
        return read(answers[url]) if read else answers[url]

    async def works(call) -> bool:
        try:
            return len(await call()) == 1
        except bubi.GbfsError:
            return False

    monkeypatch.setattr(client, "_get", get)
    # Each round the stations first, then the vehicles, right behind them.
    for _ in range(3):
        for _ in range(2):
            assert await works(client.all) is (broken == "free.json")
            assert await works(client.free_vehicles) is (broken == "info.json")
        # The failed file is left alone for a while, not asked by each sensor.
        assert asked.count(broken) == 1
        asked.clear()
        now[0] += bubi.STATUS_TTL


KEYED = "https://gbfs.example.test/gbfs.json?api_key=s3cret"


@pytest.mark.parametrize(("exc", "said"), [
    (aiohttp.InvalidURL(KEYED), "InvalidURL"),
    (aiohttp.InvalidURL("gbfs.json?api_key=s3cret"), "InvalidURL"),
    (aiohttp.ClientPayloadError(f"cut short: {KEYED}"), "ClientPayloadError"),
    (aiohttp.ServerDisconnectedError(), "Server disconnected"),
    (TimeoutError(), "TimeoutError"),
])
async def test_an_error_does_not_name_the_address_and_its_key(hass, aioclient_mock, exc, said) -> None:
    """An operator's address may carry its API key: the error text goes to
    the log, the config flow and the action's answer."""
    aioclient_mock.get(KEYED, exc=exc)
    with pytest.raises(bubi.GbfsError) as err:
        await bubi.GbfsClient(async_get_clientsession(hass), KEYED).free_vehicles()
    assert str(err.value) == said


@pytest.mark.parametrize("failing", ["gbfs.json", "types.json"])
async def test_the_log_names_a_feed_by_its_host_alone(monkeypatch, caplog, failing) -> None:
    """A failed re-read is logged at debug, which is what a user pastes into
    an issue: the address there may carry the key."""
    base = "https://gbfs.example.test/"
    answers = {
        KEYED: {"data": {"en": {"feeds": [
            {"name": "station_information", "url": base + "info.json"},
            {"name": "station_status", "url": base + "status.json"},
            {"name": "vehicle_types", "url": base + "types.json"},
        ]}}},
        base + "info.json": INFO,
        base + "status.json": STATUS,
        base + "types.json": TYPES,
    }
    now = [1000.0]
    down = False
    client = bubi.GbfsClient(None, KEYED, clock=lambda: now[0])  # type: ignore[arg-type]

    async def get(url, _cap=0, read=None):
        if down and failing in url:
            raise bubi.GbfsError("HTTP 503")
        return read(answers[url]) if read else answers[url]

    monkeypatch.setattr(client, "_get", get)
    await client.station("101")
    down = True
    now[0] += bubi.INFO_TTL
    with caplog.at_level("DEBUG", logger=bubi.__name__):
        await client.station("101")
    assert "of gbfs.example.test not read: HTTP 503" in caplog.text
    assert "s3cret" not in caplog.text


def test_a_number_no_count_can_be_is_none() -> None:
    row = {"station_id": "1", "num_bikes_available": 10**30, "num_docks_available": 1e300, "last_reported": float("inf"),
           "vehicle_types_available": [{"vehicle_type_id": "ebike", "count": 2**53}] * 2}
    status = bubi.statuses({"data": {"stations": [row]}}, frozenset({"ebike"}))
    assert [status["1"][key] for key in ("bikes", "docks", "reported", "ebikes")] == [None] * 4
    # What the bubi_stations action answers can be written as JSON.
    orjson.dumps(bubi.describe(status["1"]))
    assert bubi._num(12.7) == 12 and bubi._num(True) == 1 and bubi._num(float("nan")) is None


def test_a_station_as_the_map_card_gets_it(monkeypatch) -> None:
    monkeypatch.setattr(bubi.time, "time", lambda: 10_000.0)
    row = {"station_id": "7", "name": "Oktogon", "lat": 47.5, "lon": 19.06, "capacity": 20,
           "bikes": 3, "ebikes": 1, "docks": 17, "renting": True, "returning": True, "reported": 9_900}
    assert bubi.describe(row) == {"id": "7", "name": "Oktogon", "lat": 47.5, "lon": 19.06, "capacity": 20,
                                  "bikes": 3, "ebikes": 1, "docks": 17, "renting": True, "returning": True,
                                  "stale": False}
    assert bubi.describe({**row, "reported": 10_000 - bubi.STALE_FOR - 1})["stale"] is True
