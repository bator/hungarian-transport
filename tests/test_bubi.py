"""MOL Bubi's GBFS feed, read for the station sensors."""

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

    async def get(url, *_args):
        asked.append(url)
        if down and url.endswith("vehicle_types.json"):
            raise bubi.GbfsError("HTTP 503")
        return answers[url]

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

    async def get(url, *_args):
        if url not in answers:
            raise bubi.GbfsError("HTTP 503")
        return answers[url]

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


def test_a_station_as_the_map_card_gets_it(monkeypatch) -> None:
    monkeypatch.setattr(bubi.time, "time", lambda: 10_000.0)
    row = {"station_id": "7", "name": "Oktogon", "lat": 47.5, "lon": 19.06, "capacity": 20,
           "bikes": 3, "ebikes": 1, "docks": 17, "renting": True, "returning": True, "reported": 9_900}
    assert bubi.describe(row) == {"id": "7", "name": "Oktogon", "lat": 47.5, "lon": 19.06, "capacity": 20,
                                  "bikes": 3, "ebikes": 1, "docks": 17, "renting": True, "returning": True,
                                  "stale": False}
    assert bubi.describe({**row, "reported": 10_000 - bubi.STALE_FOR - 1})["stale"] is True
