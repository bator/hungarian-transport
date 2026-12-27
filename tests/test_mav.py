"""MÁV route index: upload, build at startup, rebuild service, audit."""

import asyncio
import gzip
import io
import itertools
import json
import logging
import math
import os
import signal
import subprocess
import sys
import threading
import time
import zipfile
from datetime import date
from pathlib import Path
from types import SimpleNamespace

import pytest
import voluptuous as vol
from pytest_homeassistant_custom_component.common import (
    MockConfigEntry,
    async_get_persistent_notifications,
)

from homeassistant.components.http import KEY_HASS_USER
from homeassistant.core import Context, HomeAssistant, SupportsResponse
from homeassistant.exceptions import (
    HomeAssistantError,
    ServiceValidationError,
    Unauthorized,
    UnknownUser,
)
from homeassistant.helpers import issue_registry as ir
from homeassistant.helpers.http import KEY_HASS
from homeassistant.setup import async_setup_component

from custom_components.hungarian_transport import gtfs_feed, mav, mav_index, served_index
from custom_components.hungarian_transport.const import DOMAIN, SERVICE_REBUILD_MAV

SZF = (47.18361, 18.42472)
MID = (47.31570, 18.78800)
KEL = (47.46432, 19.02063)
SZOMBATHELY = (47.23510, 16.63160)


@pytest.fixture(autouse=True)
def small_feeds(monkeypatch):
    """The test feed has two trains; real ones have hundreds."""
    monkeypatch.setattr(mav, "MIN_TRAINS", 1)


def _rails(a, b, n=30):
    """A bending line between two stations, like a pfaedle shape."""
    out = []
    for i in range(n):
        t = i / (n - 1)
        bend = 0.01 * math.sin(t * math.pi)
        out.append((a[0] + (b[0] - a[0]) * t + bend, a[1] + (b[1] - a[1]) * t))
    return out


def _feed_zip(version: str = "test-feed", route_type: str = "2", start: str = "", end: str = "") -> bytes:
    """Train 905 runs Szombathely - Kelenföld on one day and Székesfehérvár -
    Kelenföld on another (two stop patterns); a third trip has a shape that
    misses its middle station and must fall back to the station line."""
    long_line = _rails(SZOMBATHELY, SZF) + _rails(SZF, MID)[1:] + _rails(MID, KEL)[1:]
    short_line = _rails(SZF, MID) + _rails(MID, KEL)[1:]
    files = {
        "agency.txt": "agency_id,agency_name\nMAV,MÁV\n",
        "feed_info.txt": (
            f"feed_publisher_name,feed_version,feed_start_date,feed_end_date\nMÁV,{version},{start},{end}\n"
        ),
        "routes.txt": (
            "route_id,route_short_name,route_long_name,route_type\n"
            f"R905,,IC 905 BAKONY,{route_type}\nR858,,IC 858,{route_type}\n"
        ),
        "trips.txt": "route_id,service_id,trip_id,shape_id\nR905,S1,T1,long\nR905,S2,T2,short\nR858,S1,T3,chord\n",
        "stops.txt": (
            "stop_id,stop_name,stop_lat,stop_lon\n"
            f"1,Szombathely,{SZOMBATHELY[0]},{SZOMBATHELY[1]}\n"
            f"2,Székesfehérvár,{SZF[0]},{SZF[1]}\n"
            f"3,Martonvásár,{MID[0]},{MID[1]}\n"
            f"4,Budapest-Kelenföld,{KEL[0]},{KEL[1]}\n"
        ),
        "stop_times.txt": (
            "trip_id,arrival_time,departure_time,stop_id,stop_sequence\n"
            "T1,06:00:00,06:00:00,1,1\nT1,07:30:00,07:30:00,2,2\nT1,07:50:00,07:50:00,3,3\nT1,08:10:00,08:10:00,4,4\n"
            "T2,07:30:00,07:30:00,2,1\nT2,07:50:00,07:50:00,3,2\nT2,08:10:00,08:10:00,4,3\n"
            "T3,09:00:00,09:00:00,2,1\nT3,09:20:00,09:20:00,3,2\nT3,09:40:00,09:40:00,4,3\n"
        ),
        "shapes.txt": "shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence\n"
        + "".join(f"long,{la:.6f},{lo:.6f},{i}\n" for i, (la, lo) in enumerate(long_line))
        + "".join(f"short,{la:.6f},{lo:.6f},{i}\n" for i, (la, lo) in enumerate(short_line))
        + f"chord,{SZF[0]},{SZF[1]},0\nchord,{KEL[0]},{KEL[1]},1\n",
        "calendar.txt": "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\n",
    }
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        for name, text in files.items():
            z.writestr(name, text)
    return buf.getvalue()


async def _setup(hass: HomeAssistant) -> None:
    assert await async_setup_component(hass, "http", {})
    entry = MockConfigEntry(domain=DOMAIN, unique_id=DOMAIN)
    entry.add_to_hass(hass)
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()


def test_index_keeps_every_stop_pattern_and_passes_its_audit(tmp_path: Path) -> None:
    feed = tmp_path / "mav.zip"
    feed.write_bytes(_feed_zip())
    index = mav_index.build(feed)
    variants = index["n"]["905"]
    names = [[index["st"][i][0] for i in v[1]] for v in variants]
    assert names == [
        ["Szombathely", "Székesfehérvár", "Martonvásár", "Budapest-Kelenföld"],
        ["Székesfehérvár", "Martonvásár", "Budapest-Kelenföld"],
    ]
    # The 858 chord misses Martonvásár by kilometres: station line instead.
    assert index["_stats"]["stop_lines"] == 1
    assert len(gtfs_feed.decode_polyline(index["p"][index["n"]["858"][0][0]])) == 3
    report = mav_index.audit(feed, index)
    assert report["trips"] == 3 and report["trips_bad"] == 0 and report["ok_ratio"] == 1.0


def test_index_names_lines_and_short_numbers_and_counts_what_has_neither(tmp_path: Path) -> None:
    """MÁV names routes IR87 AGRIA, S150 and rjx 62 too: each gets the key
    the card asks by. The Szeged tram-train's "1" has none, and is counted."""
    with zipfile.ZipFile(io.BytesIO(_feed_zip())) as z:
        files = {name: z.read(name) for name in z.namelist()}
    files["routes.txt"] = (
        "route_id,route_short_name,route_long_name,route_type\n"
        "A,IR87,AGRIA,2\nB,S150,,2\nC,,rjx 62,2\nD,1,,2\nE,7,Bus,3\n"
    ).encode()
    files["trips.txt"] = (
        "route_id,service_id,trip_id,shape_id\nA,S1,T1,long\nB,S2,T2,short\nC,S1,T3,chord\nD,S1,T4,\nD,S1,T5,\nE,S1,T6,\n"
    ).encode()
    feed = tmp_path / "mav.zip"
    with zipfile.ZipFile(feed, "w") as z:
        for name, data in files.items():
            z.writestr(name, data)
    index = mav_index.build(feed)
    assert sorted(index["l"]) == ["IR87", "S150"] and sorted(index["n"]) == ["62"]
    assert index["_stats"]["unkeyed_trips"] == 2 and index["_stats"]["unkeyed_routes"] == ["1"]


def test_index_orders_stops_by_a_float_sequence_or_file_order(tmp_path: Path) -> None:
    """A feed writing stop_sequence as 10.0 (or leaving it out) must not fall
    back to the stop ids' alphabet: sequence order, else file order. Both trips
    run Kelenföld -> Szombathely here, against the ids' order."""
    feed_bytes = _feed_zip()
    with zipfile.ZipFile(io.BytesIO(feed_bytes)) as z:
        files = {name: z.read(name) for name in z.namelist()}
    files["stop_times.txt"] = (
        "trip_id,arrival_time,departure_time,stop_id,stop_sequence\n"
        "T1,06:00:00,06:00:00,4,10.0\nT1,06:20:00,06:20:00,3,20.0\nT1,06:40:00,06:40:00,2,30.0\nT1,08:10:00,08:10:00,1,40.0\n"
        "T2,07:30:00,07:30:00,4,\nT2,07:50:00,07:50:00,3,\nT2,08:10:00,08:10:00,2,\n"
        "T3,09:00:00,09:00:00,2,1\nT3,09:20:00,09:20:00,3,2\nT3,09:40:00,09:40:00,4,3\n"
    ).encode()
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        for name, data in files.items():
            z.writestr(name, data)
    feed = tmp_path / "mav.zip"
    feed.write_bytes(buf.getvalue())
    index = mav_index.build(feed)
    names = sorted([index["st"][i][0] for i in v[1]] for v in index["n"]["905"])
    assert names == sorted([
        ["Budapest-Kelenföld", "Martonvásár", "Székesfehérvár", "Szombathely"],
        ["Budapest-Kelenföld", "Martonvásár", "Székesfehérvár"],
    ])


def test_audit_after_build_reads_the_feed_once(tmp_path: Path, monkeypatch) -> None:
    """build hands its parsed feed to audit; stop_times.txt (the big one) is
    streamed once, not twice, and an index read back from disk still audits."""
    feed = tmp_path / "mav.zip"
    feed.write_bytes(_feed_zip())
    reads: list[str] = []
    real_rows = gtfs_feed.Feed.rows

    def counting_rows(self, name):
        reads.append(name)
        return real_rows(self, name)

    monkeypatch.setattr(gtfs_feed.Feed, "rows", counting_rows)
    index = mav_index.build(feed)
    report = mav_index.audit(feed, index)
    assert report["ok_ratio"] == 1.0
    assert reads.count("stop_times.txt") == 1

    out = tmp_path / "mav-index.json.gz"
    mav_index.write(index, out)
    reads.clear()
    report = mav_index.audit(feed, mav_index.read(out))
    assert report["ok_ratio"] == 1.0 and reads.count("stop_times.txt") == 1


def test_build_runner_is_a_standalone_process(tmp_path: Path) -> None:
    """Home Assistant runs mav_index.py as its own interpreter: stdlib only,
    stats as JSON on stdout, a one-line reason on stderr when it fails."""
    feed = tmp_path / "mav.zip"
    feed.write_bytes(_feed_zip())
    out = tmp_path / "mav-index.json.gz"
    cmd = [sys.executable, "-I", str(mav.BUILD_RUNNER), str(feed), str(out), "--min-trains", "1"]
    done = subprocess.run(cmd, capture_output=True, text=True, timeout=60)
    assert done.returncode == 0, done.stderr
    stats = json.loads(done.stdout)
    assert stats["trains"] == 2 and stats["audit"]["ok_ratio"] == 1.0 and stats["written"]
    assert "_loaded" not in json.loads(gzip.decompress(out.read_bytes()))

    # The default guard wants a real feed's trains: nothing written, and
    # the stats say why.
    out.unlink()
    done = subprocess.run(cmd[:-2], capture_output=True, text=True, timeout=60)
    assert done.returncode == 0, done.stderr
    stats = json.loads(done.stdout)
    assert stats["written"] is False and "only 2 trains" in stats["rejected"]
    assert not out.exists()

    bad = tmp_path / "bad.zip"
    bad.write_bytes(b"not a zip")
    done = subprocess.run(cmd[:3] + [str(bad), str(out)], capture_output=True, text=True, timeout=60)
    assert done.returncode == 1
    assert "not a GTFS zip" in done.stderr


def test_card_choice_serves_both_stations(tmp_path: Path) -> None:
    feed = tmp_path / "mav.zip"
    feed.write_bytes(_feed_zip())
    index = mav_index.build(feed)
    var, b, a = mav_index.pick_variant(index, ("n", "905"), "Székesfehérvár", "Kelenföld vasútállomás")
    assert var is not None and b >= 0 and a > b
    var, b, a = mav_index.pick_variant(index, ("n", "905"), "Szombathely", "Budapest-Kelenföld")
    assert [index["st"][i][0] for i in var[1]][0] == "Szombathely" and a == 3


async def test_upload_builds_and_audits(hass: HomeAssistant, hass_client, card_assets, mav_source) -> None:
    await _setup(hass)
    client = await hass_client()
    resp = await client.post(mav.UPLOAD_URL, data=_feed_zip())
    assert resp.status == 200, await resp.text()
    body = await resp.json()
    assert body["trains"] == 2 and body["audit"]["ok_ratio"] == 1.0
    assert mav_source.is_file()
    index = json.loads(gzip.decompress((card_assets / "mav-index.json.gz").read_bytes()))
    assert index["v"] == mav_index.SCHEMA and "905" in index["n"]
    assert "_stats" not in index


async def test_upload_rejects_non_admins_and_bad_files(
    hass: HomeAssistant, hass_client, hass_read_only_access_token, mav_source
) -> None:
    await _setup(hass)
    reader = await hass_client(hass_read_only_access_token)
    resp = await reader.post(mav.UPLOAD_URL, data=_feed_zip())
    # Authenticated but not an admin: forbidden, not unauthorized.
    assert resp.status == 403
    admin = await hass_client()
    resp = await admin.post(mav.UPLOAD_URL, data=b"not a zip")
    assert resp.status == 400
    assert not mav_source.exists()


async def test_rebuild_service(hass: HomeAssistant, card_assets, mav_source, monkeypatch) -> None:
    await _setup(hass)
    with pytest.raises(ServiceValidationError):
        await hass.services.async_call(DOMAIN, SERVICE_REBUILD_MAV, {}, blocking=True, return_response=True)
    mav_source.parent.mkdir(parents=True, exist_ok=True)
    mav_source.write_bytes(_feed_zip())
    spawned: list[tuple] = []
    real_exec = asyncio.create_subprocess_exec

    async def spying_exec(*args, **kwargs):
        spawned.append(args)
        return await real_exec(*args, **kwargs)

    monkeypatch.setattr(mav.asyncio, "create_subprocess_exec", spying_exec)
    result = await hass.services.async_call(DOMAIN, SERVICE_REBUILD_MAV, {}, blocking=True, return_response=True)
    assert result["trains"] == 2 and result["audit"]["trains_ok"] == 2
    assert (card_assets / "mav-index.json.gz").is_file()
    # The build ran in its own process, not in Home Assistant's executor.
    assert len(spawned) == 1 and spawned[0][0] == sys.executable
    assert Path(spawned[0][2]) == mav.BUILD_RUNNER
    # It names its temp file, so a failed build removes that one only.
    suffix = spawned[0][spawned[0].index("--temp-suffix") + 1]
    assert mav.TEMP_INDEX_RE.fullmatch(f"{mav.INDEX_NAME}.{suffix}")


async def test_rebuild_service_reports_a_failed_build(hass: HomeAssistant, card_assets, mav_source) -> None:
    await _setup(hass)
    mav_source.parent.mkdir(parents=True, exist_ok=True)
    mav_source.write_bytes(b"PK not really a feed")
    with pytest.raises(HomeAssistantError) as err:
        await hass.services.async_call(DOMAIN, SERVICE_REBUILD_MAV, {}, blocking=True, return_response=True)
    assert err.value.translation_key == "mav_build_failed"
    assert "index build exited 1" in str(err.value)
    assert not (card_assets / "mav-index.json.gz").exists()


async def test_rebuild_service_is_admin_only(
    hass: HomeAssistant, hass_read_only_user, card_assets, mav_source
) -> None:
    await _setup(hass)
    mav_source.parent.mkdir(parents=True, exist_ok=True)
    mav_source.write_bytes(_feed_zip())
    with pytest.raises(Unauthorized):
        await hass.services.async_call(
            DOMAIN, SERVICE_REBUILD_MAV, {}, blocking=True, return_response=True,
            context=Context(user_id=hass_read_only_user.id),
        )
    assert not (card_assets / "mav-index.json.gz").exists()


async def test_rebuild_service_lets_admins_and_automations_through(
    hass: HomeAssistant, hass_admin_user, mav_source
) -> None:
    """Without a feed the handler answers mav_source_missing: the call got
    past the admin check."""
    await _setup(hass)
    for context in (Context(user_id=hass_admin_user.id), Context()):
        with pytest.raises(ServiceValidationError) as err:
            await hass.services.async_call(
                DOMAIN, SERVICE_REBUILD_MAV, {}, blocking=True, return_response=True, context=context
            )
        assert err.value.translation_key == "mav_source_missing"
    with pytest.raises(UnknownUser):
        await hass.services.async_call(
            DOMAIN, SERVICE_REBUILD_MAV, {}, blocking=True, return_response=True,
            context=Context(user_id="no-such-user"),
        )


async def test_setup_does_not_need_admin_service_responses(
    hass: HomeAssistant, monkeypatch
) -> None:
    """async_register_admin_service takes supports_response from Home
    Assistant 2025.6 only; hacs.json allows 2024.10, where setup raised
    TypeError half way through."""

    def admin_service_2025_5(hass, domain, service, service_func, schema=None):
        hass.services.async_register(domain, service, service_func, schema)

    monkeypatch.setattr(
        "homeassistant.helpers.service.async_register_admin_service", admin_service_2025_5
    )
    monkeypatch.setattr(
        "custom_components.hungarian_transport.async_register_admin_service",
        admin_service_2025_5,
        raising=False,
    )
    await _setup(hass)
    assert hass.services.supports_response(DOMAIN, SERVICE_REBUILD_MAV) is SupportsResponse.OPTIONAL
    with pytest.raises(vol.Invalid):
        await hass.services.async_call(
            DOMAIN, SERVICE_REBUILD_MAV, {"bogus": 1}, blocking=True, return_response=True
        )


async def test_concurrent_uploads_use_their_own_temp_files(
    hass: HomeAssistant, hass_client, card_assets, mav_source
) -> None:
    await _setup(hass)
    client = await hass_client()
    first, second = await asyncio.gather(
        client.post(mav.UPLOAD_URL, data=_feed_zip()),
        client.post(mav.UPLOAD_URL, data=_feed_zip()),
    )
    assert first.status == 200 and second.status == 200
    assert not list(mav_source.parent.glob("*.upload"))


async def test_startup_rebuilds_a_missing_index(hass: HomeAssistant, card_assets, mav_source) -> None:
    """A HACS update replaces www/; the index comes back from the feed."""
    mav_source.parent.mkdir(parents=True, exist_ok=True)
    mav_source.write_bytes(_feed_zip())
    await _setup(hass)
    await hass.async_block_till_done(wait_background_tasks=True)
    assert (card_assets / "mav-index.json.gz").is_file()
    assert served_index.read_feed(card_assets / mav.INDEX_NAME) == "test-feed"
    # Built from this very feed: the next start leaves it alone.
    assert await mav.async_build(hass, card_assets) is None


_FEED_STAMPS = itertools.count(1)


def _write_feed(path: Path, version: str = "test-feed", start: str = "", end: str = "") -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(_feed_zip(version, start=start, end=end))
    # Feeds written in a row can share their size and (coarse) mtime, which
    # would make them one feed to the state file.
    stamp = 10**18 + next(_FEED_STAMPS) * 10**9
    os.utime(path, ns=(stamp, stamp))


def test_staleness_follows_the_feed_not_the_clock(tmp_path: Path) -> None:
    """Which feed built the index is recorded by size and mtime, so an index
    finished after the next feed arrived (the startup build of the old feed
    held the lock while an upload replaced it) is still rebuilt."""
    src, out, state = tmp_path / "mav-gtfs.zip", tmp_path / "mav-index.json.gz", tmp_path / mav.STATE_NAME
    assert not mav._needs_build(src, out, state)
    _write_feed(src)
    assert mav._needs_build(src, out, state)

    out.write_bytes(b"index")
    mav._write_state(state, {"source": mav._fingerprint(src), "index": mav._fingerprint(out)})
    assert not mav._needs_build(src, out, state)

    # A new feed whose mtime is older than the index.
    _write_feed(src, "next-feed")
    before = out.stat().st_mtime_ns - 10**9
    os.utime(src, ns=(before, before))
    assert mav._needs_build(src, out, state)

    # A build that started and never finished is done again.
    mav._write_state(state, {"building": mav._fingerprint(src)})
    assert mav._needs_build(src, out, state)

    # An index this integration did not build (a release shipped it, the
    # update script restored it) is kept when it came from the same feed
    # version, whatever its mtime (HACS unpacks it after the feed arrived).
    state.unlink()
    mav_index.write({"v": mav_index.SCHEMA, "feed": "next-feed", "st": []}, out)
    os.utime(src, ns=(out.stat().st_mtime_ns + 10**9,) * 2)
    assert not mav._needs_build(src, out, state)
    mav_index.write({"v": mav_index.SCHEMA, "feed": "older-feed", "st": []}, out)
    os.utime(src, ns=(out.stat().st_mtime_ns - 10**9,) * 2)
    assert mav._needs_build(src, out, state)
    # The state's feed_version names this feed's version without opening the zip.
    mav._write_state(state, {"source": mav._fingerprint(src), "index": [0, 0], "feed_version": "older-feed"})
    assert not mav._needs_build(src, out, state)
    # Not an index at all, or one without a feed version: built again.
    out.write_bytes(b"index")
    assert mav._needs_build(src, out, state)


class _Upload(dict):
    """Just enough of an aiohttp request for MavGtfsUploadView.post."""

    def __init__(self, hass: HomeAssistant, body: bytes) -> None:
        super().__init__({KEY_HASS_USER: SimpleNamespace(is_admin=True)})
        self.app = {KEY_HASS: hass}

        async def chunks(_size):
            yield body

        self.content = SimpleNamespace(iter_chunked=chunks)


def _gate_builds(monkeypatch) -> tuple[asyncio.Event, asyncio.Event, list]:
    """Hold every build at its start until ``release`` is set."""
    started, release, calls = asyncio.Event(), asyncio.Event(), []
    real_build = mav._build

    async def gated_build(*args):
        calls.append(args)
        started.set()
        await release.wait()
        return await real_build(*args)

    monkeypatch.setattr(mav, "_build", gated_build)
    return started, release, calls


async def test_upload_build_outlives_a_client_that_gives_up(
    hass: HomeAssistant, card_assets, mav_source, monkeypatch
) -> None:
    """curl --max-time or a proxy timeout cancels the request handler after
    the new feed replaced the old one; the build must still finish."""
    await _setup(hass)
    started, release, _calls = _gate_builds(monkeypatch)
    view = mav.MavGtfsUploadView(card_assets, lambda _hass: True)
    handler = asyncio.ensure_future(view.post(_Upload(hass, _feed_zip())))
    await started.wait()
    handler.cancel()
    with pytest.raises(asyncio.CancelledError):
        await handler

    release.set()
    await hass.async_block_till_done(wait_background_tasks=True)
    assert (card_assets / mav.INDEX_NAME).is_file()
    assert mav._read_state(mav.state_path(hass))["feed_version"] == "test-feed"
    assert not mav._needs_build(mav_source, card_assets / mav.INDEX_NAME, mav.state_path(hass))


@pytest.mark.parametrize("fail", ["cancel", "error"])
async def test_upload_temp_file_goes_when_the_check_does_not_finish(
    hass: HomeAssistant, card_assets, mav_source, monkeypatch, fail
) -> None:
    """A client that disconnects during check_feed cancels the handler before
    async_build owns the temp file (up to MAX_UPLOAD bytes): it must go too."""
    await _setup(hass)
    entered, gate = threading.Event(), threading.Event()

    def slow_check(path):
        entered.set()
        gate.wait(5)
        if fail == "error":
            raise RuntimeError("check crashed")

    monkeypatch.setattr(mav.mav_index, "check_feed", slow_check)
    view = mav.MavGtfsUploadView(card_assets, lambda _hass: True)
    handler = asyncio.ensure_future(view.post(_Upload(hass, _feed_zip())))
    await hass.async_add_executor_job(entered.wait, 5)
    assert list(mav_source.parent.glob("*.upload"))
    if fail == "cancel":
        handler.cancel()
        gate.set()
        with pytest.raises(asyncio.CancelledError):
            await handler
    else:
        gate.set()
        with pytest.raises(RuntimeError):
            await handler
    await hass.async_block_till_done(wait_background_tasks=True)
    assert not list(mav_source.parent.glob("*.upload"))
    assert not mav_source.exists()


async def test_waiting_builds_are_shared(hass: HomeAssistant, card_assets, mav_source, monkeypatch) -> None:
    """Requests that arrive while a build runs share one follow-up build,
    which reads the feed as it is when it starts."""
    await _setup(hass)
    _write_feed(mav_source)
    started, release, calls = _gate_builds(monkeypatch)
    first = asyncio.ensure_future(mav.async_build(hass, card_assets, force=True))
    await started.wait()
    second = asyncio.ensure_future(mav.async_build(hass, card_assets, force=True))
    third = asyncio.ensure_future(mav.async_build(hass, card_assets, force=True))
    await asyncio.sleep(0)
    release.set()
    results = await asyncio.gather(first, second, third)
    assert len(calls) == 2
    assert results[1] is results[2] and results[0]["trains"] == 2


# The temp file a build runner writes: the suffix Home Assistant names
# (--temp-suffix), else one like mkstemp's.
RUNNER_TEMP = """import pathlib, sys
out = pathlib.Path(sys.argv[2])
suffix = sys.argv[sys.argv.index("--temp-suffix") + 1] if "--temp-suffix" in sys.argv else {fallback!r}
temp = out.parent / (out.name + "." + suffix)
"""

SLOW_RUNNER = RUNNER_TEMP.format(fallback="k1ll_me0") + """import time
temp.write_bytes(b"half an index")
time.sleep(120)
"""


async def test_build_timeout_kills_the_process_and_its_temp_file(
    hass: HomeAssistant, card_assets, mav_source, monkeypatch, tmp_path
) -> None:
    runner = tmp_path / "slow_runner.py"
    runner.write_text(SLOW_RUNNER, encoding="utf-8")
    monkeypatch.setattr(mav, "BUILD_RUNNER", runner)
    monkeypatch.setattr(mav, "BUILD_TIMEOUT", 1.5)
    procs = []
    real_exec = asyncio.create_subprocess_exec

    async def spying_exec(*args, **kwargs):
        procs.append(await real_exec(*args, **kwargs))
        return procs[-1]

    monkeypatch.setattr(mav.asyncio, "create_subprocess_exec", spying_exec)
    # The update script's own temp files are not ours to remove: neither its
    # .tmp nor a fresh mav_index.write temp file it is writing right now.
    (card_assets / "mav-index.json.gz.tmp").write_bytes(b"theirs")
    await _setup(hass)
    (card_assets / "mav-index.json.gz.wr1t1ng0").write_bytes(b"being written")
    _write_feed(mav_source)

    with pytest.raises(HomeAssistantError) as err:
        await hass.services.async_call(DOMAIN, SERVICE_REBUILD_MAV, {}, blocking=True, return_response=True)
    assert err.value.translation_key == "mav_build_failed"
    assert "timed out after 1.5s" in str(err.value)
    assert procs[0].returncode == -signal.SIGKILL
    assert sorted(p.name for p in card_assets.glob("mav-index*")) == [
        "mav-index.json.gz.tmp",
        "mav-index.json.gz.wr1t1ng0",
    ]
    # A timeout says nothing about the feed: no failed feed on record, no
    # Repairs issue, and the next start (no index on disk) builds again.
    assert "failed" not in mav._read_state(mav.state_path(hass))
    assert mav._needs_build(mav_source, card_assets / mav.INDEX_NAME, mav.state_path(hass))
    assert ir.async_get(hass).async_get_issue(DOMAIN, mav.ISSUE_BUILD_FAILED) is None


KILLED_RUNNER = """import os, signal
os.kill(os.getpid(), signal.SIGKILL)
"""


@pytest.mark.parametrize("runner_text", [SLOW_RUNNER, KILLED_RUNNER], ids=["timeout", "killed"])
async def test_interrupted_startup_build_is_tried_again_at_the_next_start(
    hass: HomeAssistant, card_assets, mav_source, monkeypatch, tmp_path, runner_text
) -> None:
    """A startup build that timed out or was killed (the OOM killer) used to
    be recorded as a failed feed, so no later start built the missing index."""
    _write_feed(mav_source)
    runner = tmp_path / "interrupted_runner.py"
    runner.write_text(runner_text, encoding="utf-8")
    monkeypatch.setattr(mav, "BUILD_RUNNER", runner)
    monkeypatch.setattr(mav, "BUILD_TIMEOUT", 1.5)
    await _setup(hass)
    await hass.async_block_till_done(wait_background_tasks=True)
    out = card_assets / mav.INDEX_NAME
    assert not out.exists()
    assert "failed" not in mav._read_state(mav.state_path(hass))
    assert ir.async_get(hass).async_get_issue(DOMAIN, mav.ISSUE_BUILD_FAILED) is None
    assert mav._needs_build(mav_source, out, mav.state_path(hass))

    # The next start, with the host back to normal, builds the index.
    monkeypatch.setattr(mav, "BUILD_RUNNER", Path(mav_index.__file__))
    await mav.async_build_if_needed(hass, card_assets)
    assert out.is_file()


@pytest.mark.parametrize("runner_text", [SLOW_RUNNER, KILLED_RUNNER], ids=["timeout", "killed"])
async def test_build_interrupted_again_and_again_stops_at_startup(
    hass: HomeAssistant, card_assets, mav_source, monkeypatch, tmp_path, runner_text
) -> None:
    """A build that the OOM killer (or the timeout) stops every time used to
    run again at every start, with no Repairs issue: 30 minutes of CPU or
    memory pressure per start. From the second interruption in a row of one
    feed, startup leaves it to the rebuild service and Repairs says so."""
    _write_feed(mav_source)
    runner = tmp_path / "interrupted_runner.py"
    runner.write_text(runner_text, encoding="utf-8")
    monkeypatch.setattr(mav, "BUILD_RUNNER", runner)
    monkeypatch.setattr(mav, "BUILD_TIMEOUT", 1.5)
    spawned: list[tuple] = []
    real_exec = asyncio.create_subprocess_exec

    async def spying_exec(*args, **kwargs):
        spawned.append(args)
        return await real_exec(*args, **kwargs)

    monkeypatch.setattr(mav.asyncio, "create_subprocess_exec", spying_exec)
    out = card_assets / mav.INDEX_NAME
    state_file = mav.state_path(hass)
    issues = ir.async_get(hass)
    await _setup(hass)
    await hass.async_block_till_done(wait_background_tasks=True)
    # The first interruption may be the host's state at the time.
    assert len(spawned) == 1
    assert mav._read_state(state_file)["interrupted"]["count"] == 1
    assert issues.async_get_issue(DOMAIN, mav.ISSUE_BUILD_FAILED) is None
    assert mav._needs_build(mav_source, out, state_file)

    # The second start: interrupted again, so not tried at later starts.
    await mav.async_build_if_needed(hass, card_assets)
    assert len(spawned) == 2
    state = mav._read_state(state_file)
    assert state["interrupted"]["count"] == 2 and "failed" not in state
    issue = issues.async_get_issue(DOMAIN, mav.ISSUE_BUILD_FAILED)
    assert issue is not None
    assert "interrupted 2 times in a row" in issue.translation_placeholders["error"]
    assert not mav._needs_build(mav_source, out, state_file)
    for _ in range(3):
        # Repairs issues do not outlive a restart: each start brings it back.
        ir.async_delete_issue(hass, DOMAIN, mav.ISSUE_BUILD_FAILED)
        await mav.async_build_if_needed(hass, card_assets)
        assert issues.async_get_issue(DOMAIN, mav.ISSUE_BUILD_FAILED) is not None
    assert len(spawned) == 2

    # The rebuild service still builds; once it succeeds, all is cleared.
    with pytest.raises(HomeAssistantError):
        await hass.services.async_call(DOMAIN, SERVICE_REBUILD_MAV, {}, blocking=True, return_response=True)
    assert len(spawned) == 3
    assert mav._read_state(state_file)["interrupted"]["count"] == 3
    monkeypatch.setattr(mav, "BUILD_RUNNER", Path(mav_index.__file__))
    await hass.services.async_call(DOMAIN, SERVICE_REBUILD_MAV, {}, blocking=True, return_response=True)
    assert len(spawned) == 4 and out.is_file()
    assert "interrupted" not in mav._read_state(state_file)
    assert issues.async_get_issue(DOMAIN, mav.ISSUE_BUILD_FAILED) is None


async def test_interruptions_count_per_feed_and_in_a_row(
    hass: HomeAssistant, card_assets, mav_source, monkeypatch, tmp_path
) -> None:
    """A new feed starts from no interruptions, and a build that fails for
    the feed ends the run of interruptions."""
    _write_feed(mav_source)
    runner = tmp_path / "killed_runner.py"
    runner.write_text(KILLED_RUNNER, encoding="utf-8")
    monkeypatch.setattr(mav, "BUILD_RUNNER", runner)
    out = card_assets / mav.INDEX_NAME
    state_file = mav.state_path(hass)
    await _setup(hass)
    await hass.async_block_till_done(wait_background_tasks=True)
    await mav.async_build_if_needed(hass, card_assets)
    assert not mav._needs_build(mav_source, out, state_file)

    # A new feed is built at the next start, its interruptions counted anew.
    _write_feed(mav_source, "newer-feed")
    assert mav._needs_build(mav_source, out, state_file)
    await mav.async_build_if_needed(hass, card_assets)
    state = mav._read_state(state_file)
    assert state["interrupted"] == {
        "source": mav._fingerprint(mav_source),
        "count": 1,
        "error": state["interrupted"]["error"],
    }
    assert "exited -9" in state["interrupted"]["error"]
    assert ir.async_get(hass).async_get_issue(DOMAIN, mav.ISSUE_BUILD_FAILED) is None

    # A failure of the feed itself is recorded as one, not as a run of interruptions.
    monkeypatch.setattr(mav, "BUILD_RUNNER", Path(mav_index.__file__))
    mav_source.write_bytes(b"PK not really a feed")
    await mav.async_build_if_needed(hass, card_assets)
    state = mav._read_state(state_file)
    assert state["failed"] == mav._fingerprint(mav_source) and "interrupted" not in state


async def test_kill_tolerates_a_process_that_already_exited(
    hass: HomeAssistant, card_assets, mav_source, monkeypatch
) -> None:
    class ExitedProcess:
        returncode = None

        async def communicate(self):
            await asyncio.sleep(3600)

        def kill(self):
            raise ProcessLookupError

        async def wait(self):
            return 0

    async def fake_exec(*args, **kwargs):
        return ExitedProcess()

    monkeypatch.setattr(mav.asyncio, "create_subprocess_exec", fake_exec)
    monkeypatch.setattr(mav, "BUILD_TIMEOUT", 0.05)
    with pytest.raises(RuntimeError, match="timed out after 0.05s"):
        await mav._build(hass, mav_source, card_assets / mav.INDEX_NAME)


async def test_interpreter_that_does_not_start_is_not_a_missing_feed(
    hass: HomeAssistant, card_assets, mav_source, monkeypatch, caplog
) -> None:
    _write_feed(mav_source)

    async def no_exec(*args, **kwargs):
        raise FileNotFoundError(2, "No such file or directory", sys.executable)

    monkeypatch.setattr(mav.asyncio, "create_subprocess_exec", no_exec)
    await _setup(hass)
    await hass.async_block_till_done(wait_background_tasks=True)
    # The startup build says so instead of returning quietly.
    assert "MÁV index build failed: could not start the index build" in caplog.text

    with pytest.raises(HomeAssistantError) as err:
        await hass.services.async_call(DOMAIN, SERVICE_REBUILD_MAV, {}, blocking=True, return_response=True)
    assert err.value.translation_key == "mav_build_failed"
    assert "could not start the index build" in str(err.value)


def test_failed_audit_keeps_the_previous_index(tmp_path: Path, monkeypatch) -> None:
    work = tmp_path / "build"
    work.mkdir()
    feed = work / "mav.zip"
    feed.write_bytes(_feed_zip())
    out = work / "mav-index.json.gz"
    out.write_bytes(b"previous index")

    def broken_audit(*_args, **_kwargs):
        raise RuntimeError("audit broke")

    monkeypatch.setattr(mav_index, "audit", broken_audit)
    with pytest.raises(RuntimeError, match="audit broke"):
        mav_index.build_and_audit(feed, out, min_trains=1)
    assert out.read_bytes() == b"previous index"
    assert sorted(p.name for p in work.iterdir()) == ["mav-index.json.gz", "mav.zip"]


def test_runner_prints_ascii_stats(tmp_path: Path, monkeypatch, capsys) -> None:
    """The pipe's encoding follows Home Assistant's locale; ASCII JSON reads
    back the same under any of them."""
    feed = tmp_path / "mav.zip"
    feed.write_bytes(_feed_zip("MÁV 2026 ősz"))
    monkeypatch.setattr(mav_index.os, "nice", lambda _inc: 0)
    assert mav_index._main(["mav_index.py", str(feed), str(tmp_path / "mav-index.json.gz")]) == 0
    printed = capsys.readouterr().out
    assert printed.isascii()
    assert json.loads(printed)["feed_version"] == "MÁV 2026 ősz"


def _index_bytes(card_assets: Path) -> bytes:
    return (card_assets / mav.INDEX_NAME).read_bytes()


async def test_bus_only_upload_keeps_the_good_feed_and_index(
    hass: HomeAssistant, hass_client, card_assets, mav_source
) -> None:
    """A wrong feed that is still GTFS (buses only) passes check_feed; its
    empty index must not replace the good one, nor the feed the good one."""
    await _setup(hass)
    client = await hass_client()
    assert (await client.post(mav.UPLOAD_URL, data=_feed_zip())).status == 200
    good_index, good_feed = _index_bytes(card_assets), mav_source.read_bytes()

    resp = await client.post(mav.UPLOAD_URL, data=_feed_zip("bus-feed", route_type="3"))
    assert resp.status == 422, await resp.text()
    body = await resp.json()
    assert body["written"] is False and "only 0 trains" in body["rejected"]
    assert _index_bytes(card_assets) == good_index
    assert mav_source.read_bytes() == good_feed
    assert not list(mav_source.parent.glob("*.upload"))
    notification = async_get_persistent_notifications(hass)[mav.NOTIFICATION_ID]
    assert "bus-feed was not written: only 0 trains" in notification["message"]
    # The feed on disk is still the one the index was built from.
    assert not mav._needs_build(mav_source, card_assets / mav.INDEX_NAME, mav.state_path(hass))
    # An upload that failed is the uploader's to fix: no Repairs issue.
    assert ir.async_get(hass).async_get_issue(DOMAIN, mav.ISSUE_BUILD_FAILED) is None


async def test_index_failing_its_audit_is_not_written(
    hass: HomeAssistant, card_assets, mav_source, monkeypatch
) -> None:
    await _setup(hass)
    _write_feed(mav_source)
    await hass.services.async_call(DOMAIN, SERVICE_REBUILD_MAV, {}, blocking=True, return_response=True)
    good_index = _index_bytes(card_assets)

    _write_feed(mav_source, "strict-feed")
    monkeypatch.setattr(mav, "MIN_OK", 1.01)
    with pytest.raises(HomeAssistantError) as err:
        await hass.services.async_call(DOMAIN, SERVICE_REBUILD_MAV, {}, blocking=True, return_response=True)
    assert err.value.translation_key == "mav_build_failed"
    assert "2 of 2 trains pass the audit" in str(err.value)
    assert _index_bytes(card_assets) == good_index
    message = async_get_persistent_notifications(hass)[mav.NOTIFICATION_ID]["message"]
    assert "strict-feed was not written" in message and "previous index stays" in message


async def test_failed_feed_is_not_built_again_at_every_start(
    hass: HomeAssistant, card_assets, mav_source, monkeypatch
) -> None:
    mav_source.parent.mkdir(parents=True, exist_ok=True)
    mav_source.write_bytes(b"PK not really a feed")
    spawned: list[tuple] = []
    real_exec = asyncio.create_subprocess_exec

    async def spying_exec(*args, **kwargs):
        spawned.append(args)
        return await real_exec(*args, **kwargs)

    monkeypatch.setattr(mav.asyncio, "create_subprocess_exec", spying_exec)
    await _setup(hass)
    await hass.async_block_till_done(wait_background_tasks=True)
    assert len(spawned) == 1
    state = mav._read_state(mav.state_path(hass))
    assert state["failed"] == mav._fingerprint(mav_source) and "exited 1" in state["error"]
    issues = ir.async_get(hass)
    issue = issues.async_get_issue(DOMAIN, mav.ISSUE_BUILD_FAILED)
    assert issue is not None and issue.translation_placeholders["path"] == str(mav_source)

    # The next start: no build, and the Repairs issue (gone with the
    # restart) is back.
    ir.async_delete_issue(hass, DOMAIN, mav.ISSUE_BUILD_FAILED)
    await mav.async_build_if_needed(hass, card_assets)
    assert len(spawned) == 1
    assert issues.async_get_issue(DOMAIN, mav.ISSUE_BUILD_FAILED) is not None

    # The rebuild service still tries; a new feed builds and clears it all.
    with pytest.raises(HomeAssistantError):
        await hass.services.async_call(DOMAIN, SERVICE_REBUILD_MAV, {}, blocking=True, return_response=True)
    assert len(spawned) == 2
    _write_feed(mav_source)
    await mav.async_build_if_needed(hass, card_assets)
    assert len(spawned) == 3
    assert (card_assets / mav.INDEX_NAME).is_file()
    assert "failed" not in mav._read_state(mav.state_path(hass))
    assert issues.async_get_issue(DOMAIN, mav.ISSUE_BUILD_FAILED) is None


async def test_forced_request_upgrades_a_queued_build(
    hass: HomeAssistant, card_assets, mav_source, monkeypatch
) -> None:
    """A rebuild asked for while a plain build waits makes that build a
    forced one, instead of queueing a second full build behind it."""
    await _setup(hass)
    _write_feed(mav_source)
    started, release, calls = _gate_builds(monkeypatch)
    first = asyncio.ensure_future(mav.async_build(hass, card_assets, force=True))
    await started.wait()
    plain = asyncio.ensure_future(mav.async_build(hass, card_assets))
    forced = asyncio.ensure_future(mav.async_build(hass, card_assets, force=True))
    await asyncio.sleep(0)
    release.set()
    results = await asyncio.gather(first, plain, forced)
    # The first build made the index current: a plain build alone would
    # have returned None without building.
    assert len(calls) == 2
    assert results[1] is results[2] and results[1]["trains"] == 2


async def test_stopping_cancels_a_running_build(
    hass: HomeAssistant, card_assets, mav_source, monkeypatch, tmp_path
) -> None:
    """Home Assistant cancels background tasks when it stops: the process
    dies with its temp file, and the next start builds again (a stop is
    not a failed feed)."""
    runner = tmp_path / "slow_runner.py"
    runner.write_text(SLOW_RUNNER, encoding="utf-8")
    monkeypatch.setattr(mav, "BUILD_RUNNER", runner)
    procs = []
    real_exec = asyncio.create_subprocess_exec

    async def spying_exec(*args, **kwargs):
        procs.append(await real_exec(*args, **kwargs))
        return procs[-1]

    monkeypatch.setattr(mav.asyncio, "create_subprocess_exec", spying_exec)
    await _setup(hass)
    _write_feed(mav_source)
    task = mav._build_task(hass, card_assets, True)
    for _ in range(200):
        temps = list(card_assets.glob(mav.INDEX_NAME + ".*"))
        if temps:
            break
        await asyncio.sleep(0.05)
    assert len(temps) == 1 and mav.TEMP_INDEX_RE.fullmatch(temps[0].name)
    temp = temps[0]

    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert procs[0].returncode == -signal.SIGKILL
    assert not temp.exists()
    # Not an interruption either: no "building" left for the next start to
    # count as Home Assistant dying during the build.
    state = mav._read_state(mav.state_path(hass))
    assert "building" not in state and "failed" not in state and "interrupted" not in state
    assert mav._needs_build(mav_source, card_assets / mav.INDEX_NAME, mav.state_path(hass))
    assert ir.async_get(hass).async_get_issue(DOMAIN, mav.ISSUE_BUILD_FAILED) is None
    # The next start builds again, with the real builder (the slow runner
    # would only sleep out its 120 s and be taken for an interruption).
    monkeypatch.setattr(mav, "BUILD_RUNNER", Path(mav_index.__file__))
    await mav.async_build_if_needed(hass, card_assets)
    state = mav._read_state(mav.state_path(hass))
    assert "interrupted" not in state and "failed" not in state
    assert (card_assets / mav.INDEX_NAME).is_file()
    assert len(procs) == 2


async def test_stopping_cancels_a_queued_build(
    hass: HomeAssistant, card_assets, mav_source, monkeypatch
) -> None:
    """A queued build cancelled before it started is not handed to the next
    request, which gets a build of its own."""
    await _setup(hass)
    _write_feed(mav_source)
    started, release, calls = _gate_builds(monkeypatch)
    first = asyncio.ensure_future(mav.async_build(hass, card_assets, force=True))
    await started.wait()
    queued = mav._build_task(hass, card_assets, True)
    assert hass.data[DOMAIN]["mav_queued"].task is queued

    queued.cancel()
    with pytest.raises(asyncio.CancelledError):
        await queued
    assert "mav_queued" not in hass.data[DOMAIN]
    later = asyncio.ensure_future(mav.async_build(hass, card_assets, force=True))
    await asyncio.sleep(0)
    release.set()
    first_stats, later_stats = await asyncio.gather(first, later)
    assert len(calls) == 2 and later_stats["trains"] == 2


def test_index_write_uses_the_named_temp_file(tmp_path: Path, monkeypatch) -> None:
    out = tmp_path / mav.INDEX_NAME
    seen: list[str] = []
    real_replace = os.replace

    def spying_replace(src, dst):
        seen.append(Path(src).name)
        real_replace(src, dst)

    monkeypatch.setattr(mav_index.os, "replace", spying_replace)
    mav_index.write({"v": 7, "feed": "f"}, out, "ab12cd_9")
    assert seen == [f"{mav.INDEX_NAME}.ab12cd_9"]
    assert served_index.read_feed(out) == "f"
    assert out.stat().st_mode & 0o777 == 0o644
    with pytest.raises(ValueError):
        mav_index.write({"v": 7}, out, "../x/y/z")
    # Another writer's file of that name is never written over.
    (tmp_path / f"{mav.INDEX_NAME}.taken000").write_bytes(b"theirs")
    with pytest.raises(FileExistsError):
        mav_index.write({"v": 7}, out, "taken000")
    assert (tmp_path / f"{mav.INDEX_NAME}.taken000").read_bytes() == b"theirs"


def test_index_write_stamps_the_build_time_on_every_python(tmp_path: Path, monkeypatch) -> None:
    """served_index.built_at reads the gzip header: a copied index would
    else look built when it was copied."""
    real_compress = gzip.compress

    def compress(data, compresslevel=9, *, mtime=0):  # Python 3.14's default
        return real_compress(data, compresslevel, mtime=mtime)

    monkeypatch.setattr(mav_index.gzip, "compress", compress)
    out = tmp_path / mav.INDEX_NAME
    before = int(time.time())
    mav_index.write({"v": 7, "feed": "f"}, out)
    os.utime(out, (1, 1))
    assert before <= served_index.built_at(out) <= time.time()


FAILING_RUNNER = RUNNER_TEMP.format(fallback="f4iled00") + """
temp.write_bytes(b"half an index")
sys.exit("MemoryError")
"""


async def test_temp_indexes_go_before_a_build_and_after_a_failed_one(
    hass: HomeAssistant, card_assets, mav_source, monkeypatch, tmp_path
) -> None:
    """www/ is served: a killed Home Assistant's temp index goes before the
    next build, and a build process that dies leaves none behind. A fresh
    one of another writer (the index update script) stays, also after a
    failed build: that sweep removed every temp file at any age."""
    await _setup(hass)
    stale = card_assets / (mav.INDEX_NAME + ".0ld_k1ll")
    stale.write_bytes(b"from a killed build")
    os.utime(stale, (1_000_000_000, 1_000_000_000))
    # One young enough to be the update script's, being written: not ours.
    fresh = card_assets / (mav.INDEX_NAME + ".wr1t1ng0")
    fresh.write_bytes(b"being written")
    _write_feed(mav_source)
    await hass.services.async_call(DOMAIN, SERVICE_REBUILD_MAV, {}, blocking=True, return_response=True)
    assert sorted(p.name for p in card_assets.glob("mav-index*")) == [mav.INDEX_NAME, fresh.name]

    runner = tmp_path / "failing_runner.py"
    runner.write_text(FAILING_RUNNER, encoding="utf-8")
    monkeypatch.setattr(mav, "BUILD_RUNNER", runner)
    with pytest.raises(HomeAssistantError) as err:
        await hass.services.async_call(DOMAIN, SERVICE_REBUILD_MAV, {}, blocking=True, return_response=True)
    assert "exited 1: MemoryError" in str(err.value)
    assert sorted(p.name for p in card_assets.glob("mav-index*")) == [mav.INDEX_NAME, fresh.name]


async def test_setup_removes_uploads_left_behind(hass: HomeAssistant, mav_source) -> None:
    mav_source.parent.mkdir(parents=True, exist_ok=True)
    stale = mav_source.with_name(f"{mav_source.name}.{'ab' * 16}.upload")
    stale.write_bytes(b"half an upload")
    other = mav_source.with_name("notes.upload")
    other.write_bytes(b"not ours")
    await _setup(hass)
    assert not stale.exists()
    assert other.exists()


def test_state_temp_file_is_not_the_update_scripts_to_sweep(tmp_path: Path, monkeypatch) -> None:
    """scripts/update_volan_index.py deletes *.tmp next to the feed
    (sweep_temps); a state write caught between its write and its rename used
    to fail with FileNotFoundError. A temp file a stopped Home Assistant left
    behind goes at the next write."""
    folder = tmp_path / "hungarian-transport"
    folder.mkdir()
    state_file = folder / mav.STATE_NAME
    leftover = folder / f"{mav.STATE_NAME}.{'0' * 32}.writing"
    leftover.write_text("{}", encoding="utf-8")
    real_replace = os.replace

    def replace_after_a_sweep(src, dst):
        for path in folder.glob("*.tmp"):
            path.unlink()
        real_replace(src, dst)

    monkeypatch.setattr(mav.os, "replace", replace_after_a_sweep)
    mav._write_state(state_file, {"source": [1, 2]})
    assert mav._read_state(state_file) == {"source": [1, 2]}
    assert sorted(p.name for p in folder.iterdir()) == [mav.STATE_NAME]


def _ship_index(www: Path, feed: str) -> bytes:
    """What a release unpacks into www/: a pfaedle-built index of feed."""
    mav_index.write({"v": mav_index.SCHEMA, "feed": feed, "st": [], "p": [], "n": {}, "l": {}}, www / mav.INDEX_NAME)
    return (www / mav.INDEX_NAME).read_bytes()


async def test_shipped_index_with_and_without_a_local_feed(
    hass: HomeAssistant, hass_client, card_assets, mav_source, monkeypatch, caplog
) -> None:
    """Releases ship www/mav-index.json.gz. Without a local feed it is used
    as it is (no build, no Repairs issue). With one, the newer feed wins at
    startup: an older local feed is not built over the shipped index, a newer
    one is, once after each update. An upload or the rebuild action builds
    the local feed whatever its age, and the starts after it keep that index
    until the next update ships a newer one."""
    spawned: list[tuple] = []
    real_exec = asyncio.create_subprocess_exec

    async def spying_exec(*args, **kwargs):
        spawned.append(args)
        return await real_exec(*args, **kwargs)

    monkeypatch.setattr(mav.asyncio, "create_subprocess_exec", spying_exec)
    monkeypatch.setattr(mav, "_today", lambda: date(2026, 10, 23))
    issues = ir.async_get(hass)
    shipped = _ship_index(card_assets, "20261023.release")

    await _setup(hass)
    await hass.async_block_till_done(wait_background_tasks=True)
    assert not spawned
    assert (card_assets / mav.INDEX_NAME).read_bytes() == shipped
    assert issues.async_get_issue(DOMAIN, mav.ISSUE_BUILD_FAILED) is None
    assert not async_get_persistent_notifications(hass)
    assert not mav.state_path(hass).exists()

    # A local feed older than the shipped index: kept, at every start, with
    # one line in the log and no Repairs issue.
    _write_feed(mav_source, "20260601.local", "20260601", "20261231")
    caplog.set_level(logging.INFO, logger=mav.__name__)
    for _ in range(2):
        await mav.async_build_if_needed(hass, card_assets)
    assert not spawned
    assert (card_assets / mav.INDEX_NAME).read_bytes() == shipped
    assert issues.async_get_issue(DOMAIN, mav.ISSUE_BUILD_FAILED) is None
    kept = [r for r in caplog.records if "Keeping the MÁV index" in r.getMessage()]
    assert len(kept) == 1 and kept[0].levelno == logging.INFO
    assert "20261023.release" in kept[0].getMessage() and "is older" in kept[0].getMessage()

    # A newer local feed is built at the next start, and it wins.
    _write_feed(mav_source, "20261101.local", "20261101", "20261231")
    await mav.async_build_if_needed(hass, card_assets)
    assert len(spawned) == 1
    assert served_index.read_feed(card_assets / mav.INDEX_NAME) == "20261101.local"
    await mav.async_build_if_needed(hass, card_assets)
    assert len(spawned) == 1

    # A HACS update unpacks an older release's index over it: one build
    # brings the local feed back, the starts after it build nothing.
    _ship_index(card_assets, "20261030.release")
    await mav.async_build_if_needed(hass, card_assets)
    assert len(spawned) == 2
    assert served_index.read_feed(card_assets / mav.INDEX_NAME) == "20261101.local"
    for _ in range(2):
        await mav.async_build_if_needed(hass, card_assets)
    assert len(spawned) == 2

    # A newer release's index is kept, at every start.
    newer = _ship_index(card_assets, "20261106.release")
    for _ in range(2):
        await mav.async_build_if_needed(hass, card_assets)
    assert len(spawned) == 2
    assert (card_assets / mav.INDEX_NAME).read_bytes() == newer

    # The rebuild action builds the older local feed anyway, and the starts
    # after it do not flip back to the release's index.
    await hass.services.async_call(DOMAIN, SERVICE_REBUILD_MAV, {}, blocking=True, return_response=True)
    assert len(spawned) == 3
    assert served_index.read_feed(card_assets / mav.INDEX_NAME) == "20261101.local"
    for _ in range(2):
        await mav.async_build_if_needed(hass, card_assets)
    assert len(spawned) == 3

    # So does an upload of an older feed; the next update's newer index wins again.
    client = await hass_client()
    resp = await client.post(mav.UPLOAD_URL, data=_feed_zip("20260901.upload", start="20260901", end="20261231"))
    assert resp.status == 200, await resp.text()
    assert len(spawned) == 4
    assert served_index.read_feed(card_assets / mav.INDEX_NAME) == "20260901.upload"
    await mav.async_build_if_needed(hass, card_assets)
    assert len(spawned) == 4
    newer = _ship_index(card_assets, "20261113.release")
    await mav.async_build_if_needed(hass, card_assets)
    assert len(spawned) == 4
    assert (card_assets / mav.INDEX_NAME).read_bytes() == newer

    # A release index of the local feed's own version (pfaedle-matched, where
    # the local zip may have MÁV's coarse shapes) is kept, at every start.
    _write_feed(mav_source, "20261120.local", "20261120", "20261231")
    same = _ship_index(card_assets, "20261120.local")
    for _ in range(2):
        await mav.async_build_if_needed(hass, card_assets)
    assert len(spawned) == 4
    assert (card_assets / mav.INDEX_NAME).read_bytes() == same
    assert issues.async_get_issue(DOMAIN, mav.ISSUE_BUILD_FAILED) is None


def test_newer_feed_wins_at_startup(tmp_path: Path) -> None:
    """The local feed is built at startup unless the index on disk beats it
    (served_index.superseded: a newer feed, or the local one expired;
    tests/test_served_index.py has the dates)."""
    src, out, state = tmp_path / "mav-gtfs.zip", tmp_path / mav.INDEX_NAME, tmp_path / mav.STATE_NAME
    today = date(2026, 10, 23)

    def decision() -> str | None:
        return mav._startup_decision(src, out, state, today)

    _ship_index(tmp_path, "20261023.M2ChangeID")
    # Shipped newer than local: not built.
    _write_feed(src, "20260601.M2ChangeID", "20260601", "20261231")
    assert decision() == mav.SUPERSEDED
    assert not mav._needs_build(src, out, state, today)
    # Local newer: built.
    _write_feed(src, "20261030.M2ChangeID", "20261030", "20261231")
    assert decision() == mav.BUILD
    # Local newer, but expired: never over a shipped index.
    _write_feed(src, "20261030.M2ChangeID", "20261001", "20261022")
    assert decision() == mav.SUPERSEDED
    # An index on disk that does not read names no feed: it never wins.
    out.write_bytes(b"index")
    _write_feed(src, "20260601.M2ChangeID", "20260101", "20260601")
    assert decision() == mav.BUILD
    # No index at all: an expired feed is still better than none.
    out.unlink()
    assert decision() == mav.BUILD

    # A feed whose build failed, or keeps being interrupted, says so only
    # while it would be used: a newer shipped index makes it moot.
    _ship_index(tmp_path, "20261023.M2ChangeID")
    _write_feed(src, "20260601.M2ChangeID", "20260601", "20261231")
    source = mav._fingerprint(src)
    mav._write_state(state, {"failed": source, "error": "boom"})
    assert decision() == mav.SUPERSEDED
    mav._write_state(state, {"interrupted": {"source": source, "count": mav.INTERRUPTED_LIMIT, "error": "x"}})
    assert decision() == mav.SUPERSEDED
    _write_feed(src, "20261030.M2ChangeID", "20261030", "20261231")
    source = mav._fingerprint(src)
    mav._write_state(state, {"failed": source, "error": "boom"})
    assert decision() == mav.FAILED
    mav._write_state(state, {"interrupted": {"source": source, "count": mav.INTERRUPTED_LIMIT, "error": "x"}})
    assert decision() == mav.INTERRUPTED


def test_stale_local_feed_does_not_replace_a_newer_shipped_index(tmp_path: Path) -> None:
    """The review's case: a feed built here months ago, then a HACS update
    unpacks a release's newer index. The old feed is not built over it."""
    src, out, state = tmp_path / "mav-gtfs.zip", tmp_path / mav.INDEX_NAME, tmp_path / mav.STATE_NAME
    today = date(2026, 10, 23)
    _write_feed(src, "20260601.OLD", "20260601", "20261231")
    _ship_index(tmp_path, "20260601.OLD")
    mav._write_state(
        state, {"source": mav._fingerprint(src), "index": mav._fingerprint(out), "feed_version": "20260601.OLD"}
    )
    assert mav._startup_decision(src, out, state, today) == mav.CURRENT
    _ship_index(tmp_path, "20261023.M2ChangeID")
    assert mav._startup_decision(src, out, state, today) == mav.SUPERSEDED
    # Without a feed there is nothing to decide.
    src.unlink()
    assert mav._startup_decision(src, out, state, today) is None


BAD_FEED_RUNNER = """import sys
sys.exit("ValueError: not a feed this build can read")
"""


async def test_index_of_a_failed_feed_is_kept_without_a_repairs_issue(
    hass: HomeAssistant, card_assets, mav_source, monkeypatch, tmp_path
) -> None:
    """A feed whose local build failed (or kept being interrupted) used to
    raise the mav_build_failed Repairs issue at every start, also once the
    index on disk was that very feed's: a HACS update shipping a working
    index of it, or an earlier build of it that a later rebuild could not
    repeat. The index is the feed's, so startup keeps it, quietly."""
    spawned: list[tuple] = []
    real_exec = asyncio.create_subprocess_exec

    async def spying_exec(*args, **kwargs):
        spawned.append(args)
        return await real_exec(*args, **kwargs)

    monkeypatch.setattr(mav.asyncio, "create_subprocess_exec", spying_exec)
    monkeypatch.setattr(mav, "_today", lambda: date(2026, 10, 31))
    issues = ir.async_get(hass)
    out, state_file = card_assets / mav.INDEX_NAME, mav.state_path(hass)
    _write_feed(mav_source, "20261030.M2ChangeID", "20261030", "20261231")
    mav._write_state(state_file, {"failed": mav._fingerprint(mav_source), "error": "boom"})
    shipped = _ship_index(card_assets, "20261030.M2ChangeID")
    assert mav._startup_decision(mav_source, out, state_file, date(2026, 10, 31)) == mav.CURRENT

    await _setup(hass)
    await hass.async_block_till_done(wait_background_tasks=True)
    assert not spawned
    assert out.read_bytes() == shipped
    assert issues.async_get_issue(DOMAIN, mav.ISSUE_BUILD_FAILED) is None
    # The same at a start that finds the issue up (a rebuild failed meanwhile).
    mav._create_failed_issue(hass, "boom")
    await mav.async_build_if_needed(hass, card_assets)
    assert not spawned
    assert issues.async_get_issue(DOMAIN, mav.ISSUE_BUILD_FAILED) is None

    # A shipped index of another feed does not hide the failure.
    _ship_index(card_assets, "20261001.M2ChangeID")
    assert mav._startup_decision(mav_source, out, state_file, date(2026, 10, 31)) == mav.FAILED

    # An index built here from the feed, then a rebuild of it that fails,
    # or is interrupted again and again: the index is still the feed's.
    await hass.services.async_call(DOMAIN, SERVICE_REBUILD_MAV, {}, blocking=True, return_response=True)
    assert len(spawned) == 1
    built = out.read_bytes()
    for runner_text, key in ((BAD_FEED_RUNNER, "failed"), (KILLED_RUNNER, "interrupted")):
        runner = tmp_path / "rebuild_runner.py"
        runner.write_text(runner_text, encoding="utf-8")
        monkeypatch.setattr(mav, "BUILD_RUNNER", runner)
        for _ in range(mav.INTERRUPTED_LIMIT):
            with pytest.raises(HomeAssistantError):
                await hass.services.async_call(DOMAIN, SERVICE_REBUILD_MAV, {}, blocking=True, return_response=True)
        assert key in mav._read_state(state_file)
        assert issues.async_get_issue(DOMAIN, mav.ISSUE_BUILD_FAILED) is not None
        spawned.clear()
        await mav.async_build_if_needed(hass, card_assets)
        assert not spawned
        assert out.read_bytes() == built
        assert issues.async_get_issue(DOMAIN, mav.ISSUE_BUILD_FAILED) is None


class _Died(BaseException):
    """Home Assistant killed mid-build (the OOM killer, the watchdog): no
    handler of the build runs, the state file keeps what it said then."""


async def test_home_assistant_dying_during_builds_stops_them_at_startup(
    hass: HomeAssistant, card_assets, mav_source, monkeypatch
) -> None:
    """When Home Assistant itself (not the build process) is killed during a
    build, the state keeps "building". Every start used to build again with
    no interruption counted, so INTERRUPTED_LIMIT never applied: a host the
    feed is too big for died at every start. Such a leftover now counts as
    one interruption of the feed, by the same rules as a killed build process."""
    spawned: list[tuple] = []

    async def dying_build(*args):
        spawned.append(args)
        raise _Died

    await _setup(hass)
    _write_feed(mav_source)
    real_build = mav._build
    monkeypatch.setattr(mav, "_build", dying_build)
    out, state_file = card_assets / mav.INDEX_NAME, mav.state_path(hass)
    issues = ir.async_get(hass)
    source = mav._fingerprint(mav_source)

    for start in range(1, mav.INTERRUPTED_LIMIT + 1):
        with pytest.raises(_Died):
            await mav._build_locked(hass, card_assets, mav._Job(False))
        assert len(spawned) == start
        state = mav._read_state(state_file)
        assert state["building"] == source
        assert _interruptions(state, source) == start - 1
        assert issues.async_get_issue(DOMAIN, mav.ISSUE_BUILD_FAILED) is None

    # The next start counts the last one too, and stops there.
    assert await mav._build_locked(hass, card_assets, mav._Job(False)) is None
    assert len(spawned) == mav.INTERRUPTED_LIMIT
    state = mav._read_state(state_file)
    assert "building" not in state
    assert state["interrupted"] == {
        "source": source, "count": mav.INTERRUPTED_LIMIT, "error": mav.DIED_DURING_BUILD,
    }
    issue = issues.async_get_issue(DOMAIN, mav.ISSUE_BUILD_FAILED)
    assert issue is not None
    assert f"interrupted {mav.INTERRUPTED_LIMIT} times in a row" in issue.translation_placeholders["error"]
    assert not mav._needs_build(mav_source, out, state_file)

    # The rebuild service still builds, and its success clears it all.
    monkeypatch.setattr(mav, "_build", real_build)
    await hass.services.async_call(DOMAIN, SERVICE_REBUILD_MAV, {}, blocking=True, return_response=True)
    assert out.is_file()
    state = mav._read_state(state_file)
    assert "interrupted" not in state and "building" not in state
    assert issues.async_get_issue(DOMAIN, mav.ISSUE_BUILD_FAILED) is None


async def test_dead_build_of_another_feed_or_an_upload_is_not_counted(
    hass: HomeAssistant, card_assets, mav_source
) -> None:
    """A leftover "building" of a feed that has changed since (or of an
    upload's temp file) says nothing about the feed there now."""
    await _setup(hass)
    _write_feed(mav_source)
    state_file = mav.state_path(hass)
    mav._write_state(state_file, {"building": [1, 2]})
    await mav.async_build_if_needed(hass, card_assets)
    state = mav._read_state(state_file)
    assert "interrupted" not in state and "building" not in state
    assert (card_assets / mav.INDEX_NAME).is_file()


def _interruptions(state: dict, source: list[int]) -> int:
    return mav._interruptions(state, source)[0]


async def test_startup_removes_stale_temp_indexes_even_without_a_build(
    hass: HomeAssistant, card_assets, mav_source
) -> None:
    """A SIGKILL during the index write leaves mav-index.json.gz.XXXXXXXX in
    www/, which is served. It used to go only before a build, so with an
    index that needs none it stayed for good. Setup removes it once it is
    old enough not to be another writer's (the update script's) in progress."""
    _ship_index(card_assets, "release-feed")
    old = 1_000_000_000
    stale = card_assets / (mav.INDEX_NAME + ".0ld_k1ll")
    stale.write_bytes(b"from a killed write")
    os.utime(stale, (old, old))
    fresh = card_assets / (mav.INDEX_NAME + ".wr1t1ng0")
    fresh.write_bytes(b"another writer's, right now")
    others = [card_assets / (mav.INDEX_NAME + ".tmp"), card_assets / (mav.INDEX_NAME + ".0ld_k1ll9")]
    for path in others:
        path.write_bytes(b"not ours")
        os.utime(path, (old, old))

    await _setup(hass)
    await hass.async_block_till_done(wait_background_tasks=True)
    assert not stale.exists()
    assert fresh.exists() and all(p.exists() for p in others)
    assert served_index.read_feed(card_assets / mav.INDEX_NAME) == "release-feed"
